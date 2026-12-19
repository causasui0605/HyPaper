import { redis } from '../store/redis.js';
import { KEYS } from '../store/keys.js';
import type { HlMeta } from '../types/hl.js';

const BUILDER_DEX_ASSET_BASE = 100_000;

export interface AssetMetadata {
  coin: string;
  szDecimals: number;
  maxLeverage?: number;
  onlyIsolated?: boolean;
}

export function mainDexMarkSubscriptions(meta: HlMeta): Array<{
  type: 'activeAssetCtx';
  coin: string;
}> {
  const seen = new Set<string>();
  return meta.universe.map((entry, index) => {
    if (typeof entry.name !== 'string' || entry.name.length === 0) {
      throw new Error(`main-dex metadata entry ${index} has no valid coin name`);
    }
    if (seen.has(entry.name)) {
      throw new Error(`main-dex metadata contains duplicate coin ${entry.name}`);
    }
    seen.add(entry.name);
    return { type: 'activeAssetCtx', coin: entry.name };
  });
}

export async function getAssetMetadata(asset: number): Promise<AssetMetadata | null> {
  if (!Number.isSafeInteger(asset) || asset < 0) return null;

  if (asset >= BUILDER_DEX_ASSET_BASE) {
    const raw = await redis.hget(KEYS.MARKET_ASSET_MAP, String(asset));
    if (!raw) return null;
    return JSON.parse(raw) as AssetMetadata;
  }

  const metaRaw = await redis.get(KEYS.MARKET_META);
  if (!metaRaw) return null;
  const meta: HlMeta = JSON.parse(metaRaw);
  if (asset >= meta.universe.length) return null;
  const entry = meta.universe[asset];
  return {
    coin: entry.name,
    szDecimals: entry.szDecimals,
    maxLeverage: entry.maxLeverage,
    onlyIsolated: entry.onlyIsolated,
  };
}

/**
 * The wire asset index of `coin`, or null when HyPaper cannot resolve it uniquely.
 * Builder-dex coins (`dex:NAME`) resolve through `market:assetmap` (exactly one entry
 * whose `coin` equals `coin`); main-dex coins resolve to their position in the stored
 * main `meta` universe.
 */
export async function resolveCoinAsset(coin: string): Promise<number | null> {
  if (typeof coin !== 'string' || coin.length === 0) return null;

  if (coin.includes(':')) {
    const entries = await redis.hgetall(KEYS.MARKET_ASSET_MAP);
    const matches: number[] = [];
    for (const [asset, raw] of Object.entries(entries ?? {}) as Array<[string, unknown]>) {
      if (typeof raw !== 'string') continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (
        typeof parsed === 'object' && parsed !== null &&
        (parsed as { coin?: unknown }).coin === coin
      ) {
        const index = Number(asset);
        if (Number.isSafeInteger(index) && index >= BUILDER_DEX_ASSET_BASE) matches.push(index);
      }
    }
    return matches.length === 1 ? matches[0] : null;
  }

  const metaRaw = await redis.get(KEYS.MARKET_META);
  if (!metaRaw) return null;
  const meta: HlMeta = JSON.parse(metaRaw);
  const indexes = meta.universe
    .map((entry, index) => (entry.name === coin ? index : -1))
    .filter((index) => index >= 0);
  return indexes.length === 1 ? indexes[0] : null;
}

// === Periodic metadata refresh (HYPAPER-META-REFRESH) ===

/** Key of the main dex in the refresh registry; builder dexes use their name. */
export const MAIN_DEX = '';
/** Wire asset ids of builder dex `dexIndex` are BASE + dexIndex*SPAN + universe index. */
export const BUILDER_DEX_ASSET_SPAN = 10_000;

export function builderDexWireAsset(dexIndex: number, index: number): number {
  return BUILDER_DEX_ASSET_BASE + dexIndex * BUILDER_DEX_ASSET_SPAN + index;
}

export function metaDexLabel(dex: string): string {
  return dex === MAIN_DEX ? 'main' : dex;
}

/** A refresh payload that must not be written (invalid, or it would move an existing coin). */
export class MetaRefreshRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetaRefreshRefusal';
  }
}

export interface MetaFieldChange {
  index: number;
  coin: string;
  field: 'maxLeverage' | 'szDecimals' | 'onlyIsolated';
  old: number | boolean | undefined;
  new: number | boolean | undefined;
}

export interface MetaUpdatePlan {
  universe: HlMeta['universe'];
  changes: MetaFieldChange[];
  appended: Array<{ index: number; coin: string }>;
}

/**
 * Why `entry` (a universe entry, or a stored asset-map record when `nameField`
 * is 'coin') is not a usable asset description, or null. Any JSON may arrive
 * here: the shape is checked before any field is used.
 */
export function assetEntryProblem(entry: unknown, nameField: 'name' | 'coin'): string | null {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return `is ${entry === null ? 'null' : Array.isArray(entry) ? 'an array' : `a ${typeof entry}`}, not an object`;
  }
  const record = entry as Record<string, unknown>;
  const name = record[nameField];
  if (typeof name !== 'string' || name.length === 0) return `has no valid coin ${nameField}`;
  const maxLeverage = record.maxLeverage;
  if (typeof maxLeverage !== 'number' || !Number.isSafeInteger(maxLeverage) || maxLeverage < 1) {
    return `(${name}) has invalid maxLeverage ${JSON.stringify(maxLeverage ?? null)}`;
  }
  const szDecimals = record.szDecimals;
  if (typeof szDecimals !== 'number' || !Number.isSafeInteger(szDecimals) || szDecimals < 0) {
    return `(${name}) has invalid szDecimals ${JSON.stringify(szDecimals ?? null)}`;
  }
  if (record.onlyIsolated !== undefined && typeof record.onlyIsolated !== 'boolean') {
    return `(${name}) has invalid onlyIsolated ${JSON.stringify(record.onlyIsolated)}`;
  }
  return null;
}

/**
 * Validate a fresh `meta` payload against the stored copy of one dex.
 *
 * `stored` maps universe index -> stored entry. The payload is accepted only
 * if its universe is non-empty, every entry passes assetEntryProblem, every
 * name is unique, carries `namePrefix` with a non-empty rest (builder dex) or
 * contains no ':' (`unqualifiedNames`, main dex), and every stored coin is
 * still at its stored index under the same name. Anything else throws
 * `MetaRefreshRefusal`; the caller then writes nothing for that dex.
 */
export function planMetaUpdate(
  stored: ReadonlyMap<number, AssetMetadata>,
  payload: unknown,
  options: { namePrefix?: string; unqualifiedNames?: boolean; maxLength?: number } = {},
): MetaUpdatePlan {
  const isObject = typeof payload === 'object' && payload !== null && !Array.isArray(payload);
  const universe = isObject ? (payload as { universe?: unknown }).universe : undefined;
  if (!isObject || !Array.isArray(universe) || universe.length === 0) {
    throw new MetaRefreshRefusal('meta payload has no non-empty universe');
  }
  if (options.maxLength !== undefined && universe.length > options.maxLength) {
    throw new MetaRefreshRefusal(`meta universe has ${universe.length} entries, above the ${options.maxLength} limit`);
  }
  const names = new Map<string, number>();
  universe.forEach((raw: unknown, index) => {
    const problem = assetEntryProblem(raw, 'name');
    if (problem) throw new MetaRefreshRefusal(`meta universe entry ${index} ${problem}`);
    const name = (raw as { name: string }).name;
    if (options.namePrefix !== undefined
      && (!name.startsWith(options.namePrefix) || name.length === options.namePrefix.length)) {
      throw new MetaRefreshRefusal(`meta universe entry ${index} (${name}) lacks the ${options.namePrefix} prefix`);
    }
    if (options.unqualifiedNames && name.includes(':')) {
      throw new MetaRefreshRefusal(`meta universe entry ${index} (${name}) is a builder-qualified name; `
        + 'it belongs only to a builder registry');
    }
    if (names.has(name)) {
      throw new MetaRefreshRefusal(`meta universe contains duplicate coin ${name}`);
    }
    names.set(name, index);
  });
  const fresh = universe as HlMeta['universe'];

  const problems: string[] = [];
  const changes: MetaFieldChange[] = [];
  for (const [index, old] of [...stored.entries()].sort((a, b) => a[0] - b[0])) {
    const entry = fresh[index];
    if (entry === undefined || entry.name !== old.coin) {
      const movedTo = names.get(old.coin);
      problems.push(movedTo === undefined
        ? `${old.coin} (index ${index}) is missing or renamed${entry ? ` to ${entry.name}` : ''}`
        : `${old.coin} moved from index ${index} to ${movedTo}`);
      continue;
    }
    if (entry.maxLeverage !== old.maxLeverage) {
      changes.push({ index, coin: old.coin, field: 'maxLeverage', old: old.maxLeverage, new: entry.maxLeverage });
    }
    if (entry.szDecimals !== old.szDecimals) {
      changes.push({ index, coin: old.coin, field: 'szDecimals', old: old.szDecimals, new: entry.szDecimals });
    }
    if ((entry.onlyIsolated === true) !== (old.onlyIsolated === true)) {
      changes.push({ index, coin: old.coin, field: 'onlyIsolated', old: old.onlyIsolated, new: entry.onlyIsolated });
    }
  }
  if (problems.length > 0) {
    throw new MetaRefreshRefusal(`meta refresh would change the asset index of stored coins: ${problems.join('; ')}`);
  }
  const appended = fresh
    .map((entry, index) => ({ index, coin: entry.name }))
    .filter(({ index }) => !stored.has(index));
  return { universe: fresh, changes, appended };
}

export interface MetaRefreshRecord {
  lastSuccessMs: number | null;
  lastErrorMs: number | null;
  lastError: string | null;
}

/**
 * In-process record of the last successful metadata refresh and last error per
 * dex. The worker arms it at start (src/index.ts runs worker and API in one
 * process); once armed, order placement on a dex whose last success is older
 * than `maxAgeMs`, or that has none, is refused.
 */
const metaRefreshRecords = new Map<string, MetaRefreshRecord>();
let metaRefreshMaxAgeMs: number | null = null;
/** dexIndex of each builder dex as pinned by its startup seed. */
const pinnedBuilderDexIndexes = new Map<string, number>();

/** Pin `dex` to the dexIndex (and so the wire range) its startup seed used. */
export function pinBuilderDexIndex(dex: string, dexIndex: number): void {
  pinnedBuilderDexIndexes.set(dex, dexIndex);
}

export function getPinnedBuilderDexIndex(dex: string): number | null {
  return pinnedBuilderDexIndexes.get(dex) ?? null;
}

/** The builder dex whose pinned wire range holds `asset`, else the main dex. */
export function owningDexOfWire(asset: number): string {
  for (const [dex, dexIndex] of pinnedBuilderDexIndexes) {
    const first = builderDexWireAsset(dexIndex, 0);
    if (asset >= first && asset < first + BUILDER_DEX_ASSET_SPAN) return dex;
  }
  return MAIN_DEX;
}

export function armMetaRefreshGuard(dexs: readonly string[], maxAgeMs: number): void {
  metaRefreshRecords.clear();
  pinnedBuilderDexIndexes.clear();
  for (const dex of [MAIN_DEX, ...dexs]) {
    metaRefreshRecords.set(dex, { lastSuccessMs: null, lastErrorMs: null, lastError: null });
  }
  metaRefreshMaxAgeMs = maxAgeMs;
}

export function disarmMetaRefreshGuard(): void {
  metaRefreshRecords.clear();
  pinnedBuilderDexIndexes.clear();
  metaRefreshMaxAgeMs = null;
}

export function recordMetaRefreshSuccess(dex: string, atMs: number): void {
  const record = metaRefreshRecords.get(dex);
  if (record) record.lastSuccessMs = atMs;
}

export function recordMetaRefreshFailure(dex: string, atMs: number, message: string): void {
  const record = metaRefreshRecords.get(dex);
  if (record) {
    record.lastErrorMs = atMs;
    record.lastError = message;
  }
}

export function getMetaRefreshRecord(dex: string): MetaRefreshRecord | null {
  const record = metaRefreshRecords.get(dex);
  return record ? { ...record } : null;
}

/**
 * The refusal message for an order batch touching a dex whose metadata is
 * stale, or null when every asset's dex is fresh (or the guard is not armed).
 * The owning dex of a wire comes from the pinned seeded ranges, never from the
 * stored coin name; a stored name whose prefix does not match the owning dex
 * is refused. Unknown assets are left to the order engine.
 */
export async function staleMetaRefusal(assets: readonly number[], nowMs: number): Promise<string | null> {
  if (metaRefreshMaxAgeMs === null) return null;
  const maxAgeMs = metaRefreshMaxAgeMs;
  const dexs = new Set<string>();
  for (const asset of assets) {
    if (!Number.isSafeInteger(asset) || asset < 0) continue;
    if (asset < BUILDER_DEX_ASSET_BASE) {
      dexs.add(MAIN_DEX);
      continue;
    }
    const owner = owningDexOfWire(asset);
    dexs.add(owner);
    let metadata: AssetMetadata | null;
    try {
      metadata = await getAssetMetadata(asset);
    } catch {
      return `asset ${asset} has unreadable stored metadata; order refused`;
    }
    if (metadata === null || metadata === undefined) continue;
    if (assetEntryProblem(metadata, 'coin') !== null) {
      return `asset ${asset} has malformed stored metadata; order refused`;
    }
    const separator = metadata.coin.indexOf(':');
    const storedDex = separator < 0 ? MAIN_DEX : metadata.coin.slice(0, separator);
    if (storedDex !== owner) {
      return `asset ${asset} is stored as ${metadata.coin} but its wire belongs to dex ${metaDexLabel(owner)}; order refused`;
    }
  }
  for (const dex of dexs) {
    const label = metaDexLabel(dex);
    const record = metaRefreshRecords.get(dex);
    if (!record) return `asset metadata for dex ${label} is not refreshed by this server; order refused`;
    const lastError = record.lastError === null ? '' : `; last error: ${record.lastError}`;
    if (record.lastSuccessMs === null) {
      return `asset metadata for dex ${label} has never been refreshed${lastError}; order refused`;
    }
    const ageMs = nowMs - record.lastSuccessMs;
    if (ageMs > maxAgeMs) {
      return `asset metadata for dex ${label} is stale: last successful refresh ${ageMs} ms ago `
        + `(limit ${maxAgeMs} ms)${lastError}; order refused`;
    }
  }
  return null;
}
