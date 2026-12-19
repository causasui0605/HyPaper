import { EventEmitter } from 'node:events';
import { config, extraDexList } from '../config.js';
import { redis } from '../store/redis.js';
import { KEYS } from '../store/keys.js';
import { logger } from '../utils/logger.js';
import { HlWebSocketClient } from './ws-client.js';
import { PriceUpdater } from './price-updater.js';
import { OrderMatcher } from './order-matcher.js';
import { FundingWorker } from './funding-worker.js';
import type { HlMeta, HlAssetCtx } from '../types/hl.js';
import {
  MAIN_DEX,
  armMetaRefreshGuard,
  getPinnedBuilderDexIndex,
  pinBuilderDexIndex,
  builderDexWireAsset,
  BUILDER_DEX_ASSET_SPAN,
  mainDexMarkSubscriptions,
  metaDexLabel,
  assetEntryProblem,
  planMetaUpdate,
  recordMetaRefreshFailure,
  recordMetaRefreshSuccess,
  type AssetMetadata,
  type MetaUpdatePlan,
} from '../engine/asset.js';
import { HL_MARKET_SEED_TIMEOUT_MS, postHlInfo } from './hl-upstream.js';

export const eventBus = new EventEmitter();

type ExecResults = Array<[Error | null, unknown]> | null;

/** Builder-dex ctx fields that must be non-empty decimal strings on a poll. */
const BUILDER_CTX_REQUIRED = [
  'markPx', 'oraclePx', 'funding', 'openInterest', 'prevDayPx', 'dayNtlVlm',
] as const;
/**
 * Fields HL sends as an explicit null for a market with an empty book. The key
 * must be present; null is accepted and stored as before ('' in ctx; mids fall
 * back to markPx); a string must be a decimal.
 */
const BUILDER_CTX_NULLABLE = ['midPx', 'premium'] as const;
const DECIMAL_STRING = /^-?[0-9]+(?:\.[0-9]+)?$/;
const CANONICAL_WIRE_KEY = /^(?:0|[1-9][0-9]*)$/;

/**
 * The stored registry baseline of a dex is missing or incomplete. Only the
 * startup seed creates a baseline, so a periodic refresh is refused (no
 * metadata, and for a builder dex no prices) until a restart reseeds it.
 */
export class MetaBaselineMissing extends Error {
  constructor(message: string) {
    super(`${message}; refusing to refresh; a restart reseeds it`);
    this.name = 'MetaBaselineMissing';
  }
}

function logRefreshFailure(err: unknown, dex: string, fallback: string): void {
  if (err instanceof MetaBaselineMissing) {
    logger.error({ err, dex: metaDexLabel(dex) },
      'Asset metadata baseline missing; refresh refused; a restart reseeds it');
  } else {
    logger.error({ err, dex: metaDexLabel(dex) }, fallback);
  }
}

/**
 * Why a polled builder-dex ctx cannot be written, or null when it is usable.
 */
export function builderCtxProblem(ctx: unknown): string | null {
  if (typeof ctx !== 'object' || ctx === null) return 'ctx is missing';
  const record = ctx as Record<string, unknown>;
  for (const field of BUILDER_CTX_REQUIRED) {
    const value = record[field];
    if (typeof value !== 'string' || !DECIMAL_STRING.test(value)) {
      return `${field} ${JSON.stringify(value ?? null)} is not a finite decimal string`;
    }
  }
  for (const field of BUILDER_CTX_NULLABLE) {
    if (!(field in record)) return `${field} is missing`;
    const value = record[field];
    if (value === null) continue;
    if (typeof value !== 'string' || !DECIMAL_STRING.test(value)) {
      return `${field} ${JSON.stringify(value)} is neither null nor a finite decimal string`;
    }
  }
  return null;
}

/**
 * Inspect an ioredis pipeline/MULTI exec() result. A null result (aborted
 * transaction) or any per-command error throws, so a failed write is never
 * reported as a success.
 */
export function assertExecOk(results: ExecResults, what: string): void {
  if (results === null) throw new Error(`${what}: redis transaction aborted`);
  const failed = results.filter(([err]) => err !== null);
  if (failed.length > 0) {
    throw new Error(`${what}: ${failed.length} of ${results.length} redis commands failed `
      + `(${failed.map(([err]) => (err as Error).message).join('; ')})`);
  }
}

export class Worker {
  private wsClient: HlWebSocketClient | null = null;
  private priceUpdater: PriceUpdater;
  private orderMatcher: OrderMatcher;
  private fundingWorker: FundingWorker;

  constructor() {
    this.orderMatcher = new OrderMatcher(eventBus);
    this.fundingWorker = new FundingWorker();
    this.priceUpdater = new PriceUpdater(() => {
      // Fire-and-forget match on every price update
      this.orderMatcher.matchAll();
    }, eventBus);

    this.wsClient = new HlWebSocketClient((channel, data) => {
      this.priceUpdater.handleMessage(channel, data);
    });
  }

  async start(): Promise<void> {
    logger.info('Starting worker...');

    // Order placement refuses a dex whose metadata refresh is older than
    // META_MAX_AGE_MS; the startup seed below counts as the first refresh.
    armMetaRefreshGuard(extraDexList(config.EXTRA_DEXS), config.META_MAX_AGE_MS);

    // Fetch initial meta + prices from HL HTTP API
    const mainMeta = await this.seedMarketData();

    // Connect WebSocket and subscribe
    this.wsClient!.connect();
    this.wsClient!.subscribe({ type: 'allMids' });
    for (const subscription of mainDexMarkSubscriptions(mainMeta)) {
      this.wsClient!.subscribe(subscription);
    }
    for (const dex of extraDexList(config.EXTRA_DEXS)) {
      // Builder-deployed perp dex mids stream on the same channel, keyed by
      // the dex-prefixed coin names (e.g. "xyz:CL").
      this.wsClient!.subscribe({ type: 'allMids', dex });
    }

    this.fundingWorker.start();
    this.startExtraDexCtxRefresh();
    this.startMetaRefresh();

    logger.info('Worker started');
  }

  private extraDexTimer: ReturnType<typeof setInterval> | null = null;
  private extraDexPollsInFlight = new Set<string>();
  /**
   * Coin count of each dex's last successful seed or refresh. A stored
   * baseline with fewer entries was truncated and is refused.
   */
  private baselineCounts = new Map<string, number>();

  private assertBaselineCount(dex: string, storedCount: number): void {
    const expected = this.baselineCounts.get(dex);
    if (expected !== undefined && storedCount < expected) {
      throw new MetaBaselineMissing(`${dex === MAIN_DEX ? 'stored main-dex meta' : `builder dex ${dex} stored asset map`} `
        + `has ${storedCount} entries, fewer than the ${expected} of the last successful refresh`);
    }
  }

  /**
   * Poll metaAndAssetCtxs for each configured builder dex every
   * EXTRA_DEX_CTX_REFRESH_MS: refreshes mids, mark/oracle/funding ctx (the
   * funding worker reads MARKET_CTX) and, through the validated path, the
   * wire-asset registry. A polling belt in addition to the per-dex allMids WS
   * subscription; the main dex path is untouched. Each poll is that dex's
   * metadata refresh: its outcome is recorded for the stale-age order guard.
   */
  private startExtraDexCtxRefresh(): void {
    const dexs = extraDexList(config.EXTRA_DEXS);
    if (dexs.length === 0 || this.extraDexTimer) return;
    this.extraDexTimer = setInterval(() => {
      for (const dex of dexs) void this.pollExtraDex(dex);
    }, config.EXTRA_DEX_CTX_REFRESH_MS);
  }

  /** One validated poll of builder dex `dex`; a poll still in flight is not overlapped. */
  private async pollExtraDex(dex: string): Promise<void> {
    if (this.extraDexPollsInFlight.has(dex)) return;
    this.extraDexPollsInFlight.add(dex);
    try {
      await this.seedExtraDex(dex, false);
      recordMetaRefreshSuccess(dex, Date.now());
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      recordMetaRefreshFailure(dex, Date.now(), message);
      logRefreshFailure(err, dex, 'Extra-dex ctx refresh failed; stored copy kept');
    } finally {
      this.extraDexPollsInFlight.delete(dex);
    }
  }

  /**
   * Seed (`seed` true, at startup) or poll (`seed` false) one builder dex:
   * wire-asset registry (asset id = 100000 + dexIndex*10000 + universe index,
   * dexIndex from the perpDexs listing) plus per-coin ctx and mids. Fails
   * loud: an unknown dex name aborts startup. The startup seed writes the
   * registry unconditionally, as before. A poll first validates the payload
   * against the stored registry (planMetaUpdate). A refused or invalid payload
   * never writes the registry; prices still flow for coins already in the
   * stored registry, each ctx paired with the payload's own name for it (never
   * by stored index), and the refusal is then thrown so the poll is recorded
   * as a metadata failure. An HTTP failure writes nothing.
   */
  private async seedExtraDex(dex: string, seed = true): Promise<void> {
    const perpDexs = await postHlInfo(
      { type: 'perpDexs' }, HL_MARKET_SEED_TIMEOUT_MS,
    ) as Array<{ name?: string } | null>;
    const dexIndex = Array.isArray(perpDexs) ? perpDexs.findIndex((d) => d?.name === dex) : -1;
    if (dexIndex < 1) {
      throw new Error(`builder dex ${dex} not present in perpDexs listing`);
    }
    if (seed) {
      pinBuilderDexIndex(dex, dexIndex);
    } else if (dexIndex !== getPinnedBuilderDexIndex(dex)) {
      // The wire range of every stored coin was fixed by the startup seed.
      throw new MetaBaselineMissing(`builder dex ${dex} index moved from ${getPinnedBuilderDexIndex(dex)} `
        + `(wire range pinned at startup seed) to ${dexIndex}`);
    }

    const response = await postHlInfo({ type: 'metaAndAssetCtxs', dex }, HL_MARKET_SEED_TIMEOUT_MS);
    if (!seed && (!Array.isArray(response) || response.length !== 2)) {
      throw new Error(`builder dex ${dex} metaAndAssetCtxs is not a [meta, ctxs] pair; nothing written`);
    }
    const [dexMeta, assetCtxs] = response as [HlMeta, HlAssetCtx[]];

    let plan: MetaUpdatePlan | null = null;
    if (!seed) {
      // A missing baseline throws here: no set of known names, no prices.
      const stored = await this.readExtraDexBaseline(dex, dexIndex);
      try {
        plan = planMetaUpdate(stored, dexMeta, { namePrefix: `${dex}:`, maxLength: BUILDER_DEX_ASSET_SPAN });
      } catch (refusal) {
        try {
          await this.writeKnownExtraDexPrices(dex, stored, dexMeta, assetCtxs);
        } catch (err) {
          logger.error({ err, dex }, 'Extra-dex price write on a refused metadata poll failed');
        }
        throw refusal;
      }
    }
    const universe = plan ? plan.universe : dexMeta.universe;
    if (plan) {
      // An accepted-metadata poll writes nothing unless every ctx is usable:
      // one ctx per universe entry, each with every stored field valid.
      if (!Array.isArray(assetCtxs) || assetCtxs.length !== universe.length) {
        throw new Error(`builder dex ${dex} ctx array has ${Array.isArray(assetCtxs) ? assetCtxs.length : 'no'} `
          + `entries for ${universe.length} coins; nothing written`);
      }
      universe.forEach((entry, i) => {
        const problem = builderCtxProblem(assetCtxs[i]);
        if (problem) throw new Error(`builder dex ${dex} ctx for ${entry.name}: ${problem}; nothing written`);
      });
    }

    const mids: Record<string, string> = {};
    const registry = redis.pipeline();
    const records: Record<string, string> = {};
    for (let i = 0; i < universe.length; i++) {
      const entry = universe[i];
      const wireAsset = builderDexWireAsset(dexIndex, i);
      const record = JSON.stringify({
        coin: entry.name,
        szDecimals: entry.szDecimals,
        maxLeverage: entry.maxLeverage,
        onlyIsolated: entry.onlyIsolated === true,
      });
      // The startup seed writes the registry in its pipeline, as before; a
      // poll writes it below as one HSET inside a MULTI.
      if (plan) records[String(wireAsset)] = record;
      else registry.hset(KEYS.MARKET_ASSET_MAP, String(wireAsset), record);
      const ctx = assetCtxs[i];
      if (!ctx) continue;
      const livePx = ctx.midPx ?? ctx.markPx;
      if (livePx) mids[entry.name] = livePx;
      registry.hset(KEYS.MARKET_CTX(entry.name),
        'markPx', ctx.markPx ?? '',
        'midPx', ctx.midPx ?? '',
        'oraclePx', ctx.oraclePx ?? '',
        'funding', ctx.funding ?? '',
        'openInterest', ctx.openInterest ?? '',
        'prevDayPx', ctx.prevDayPx ?? '',
        'dayNtlVlm', ctx.dayNtlVlm ?? '',
        'premium', ctx.premium ?? '',
        'observedAt', Date.now().toString(),
        'coin', entry.name,
      );
    }
    // Prices (ctx pipeline, then mids) first; on a poll the validated asset
    // map is committed only after both succeed, so a failed price write leaves
    // the stored metadata untouched and the next clean poll applies (and logs)
    // the change exactly once. A price key for a coin appended in this payload
    // may exist before its asset map entry; nothing resolves an asset from it.
    assertExecOk(await registry.exec(), seed ? `builder dex ${dex} seed write` : `builder dex ${dex} price write`);
    await this.priceUpdater.seedMids(mids);
    if (plan) {
      // All of this dex's entries in one HSET in a MULTI: Redis applies it
      // whole or not at all.
      assertExecOk(await redis.multi().hset(KEYS.MARKET_ASSET_MAP, records).exec(),
        `builder dex ${dex} asset map write`);
    }
    this.baselineCounts.set(dex, universe.length);
    if (plan) {
      this.logMetaPlan(dex, plan);
    } else {
      recordMetaRefreshSuccess(dex, Date.now());
      logger.info({ dex, dexIndex, assets: dexMeta.universe.length }, 'Seeded builder dex');
    }
  }

  /**
   * Prices from a poll whose metadata was refused: ctx and mids for each
   * payload entry whose own name is a coin already in the stored registry of
   * this dex and occurs once in the payload, and whose ctx is valid
   * (builderCtxProblem). Pairing is by the payload's own index (ctx[i] belongs
   * to universe[i]), so a moved coin keeps its price. A ctx array whose length
   * differs from the universe cannot be paired and writes nothing.
   */
  private async writeKnownExtraDexPrices(
    dex: string, stored: ReadonlyMap<number, AssetMetadata>, dexMeta: unknown, assetCtxs: unknown,
  ): Promise<void> {
    const universe = (dexMeta as { universe?: unknown } | null)?.universe;
    if (!Array.isArray(universe) || !Array.isArray(assetCtxs) || assetCtxs.length !== universe.length) return;
    // Known names: the well-formed stored entries in this dex's own range,
    // as validated by readExtraDexBaseline just before this refusal.
    const known = new Set<string>([...stored.values()].map((entry) => entry.coin));
    const nameCounts = new Map<string, number>();
    for (const entry of universe) {
      const name = (entry as { name?: unknown } | null)?.name;
      if (typeof name === 'string') nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    }
    const mids: Record<string, string> = {};
    const writes = redis.pipeline();
    universe.forEach((entry: unknown, i) => {
      const name = (entry as { name?: unknown } | null)?.name;
      if (typeof name !== 'string' || !known.has(name) || nameCounts.get(name) !== 1) return;
      if (builderCtxProblem(assetCtxs[i]) !== null) return;
      const ctx = assetCtxs[i] as HlAssetCtx;
      const livePx = ctx.midPx ?? ctx.markPx;
      if (livePx) mids[name] = livePx;
      writes.hset(KEYS.MARKET_CTX(name),
        'markPx', ctx.markPx ?? '',
        'midPx', ctx.midPx ?? '',
        'oraclePx', ctx.oraclePx ?? '',
        'funding', ctx.funding ?? '',
        'openInterest', ctx.openInterest ?? '',
        'prevDayPx', ctx.prevDayPx ?? '',
        'dayNtlVlm', ctx.dayNtlVlm ?? '',
        'premium', ctx.premium ?? '',
        'observedAt', Date.now().toString(),
        'coin', name,
      );
    });
    assertExecOk(await writes.exec(), `builder dex ${dex} price write`);
    await this.priceUpdater.seedMids(mids);
  }

  /**
   * This dex's stored registry baseline: index -> entry for its own wire
   * range. Any stored value may be any JSON or fail to parse; it is
   * shape-checked before use. A bad entry inside this dex's range is a
   * missing baseline (this dex only); every entry outside the range, good or
   * bad, is another dex's concern and is skipped, so no dex can be refused
   * over another dex's range. A dex-index move shifts the whole dex: its new
   * range is then empty, holds another dex's coins, or is shorter than the
   * last refresh, and each of those is refused below.
   */
  private async readExtraDexBaseline(dex: string, dexIndex: number): Promise<Map<number, AssetMetadata>> {
    const firstWire = builderDexWireAsset(dexIndex, 0);
    const stored = new Map<number, AssetMetadata>();
    const entries = await redis.hgetall(KEYS.MARKET_ASSET_MAP) as Record<string, unknown>;
    for (const [wire, raw] of Object.entries(entries ?? {})) {
      const wireAsset = Number(wire);
      const inRange = Number.isFinite(wireAsset)
        && wireAsset >= firstWire && wireAsset < firstWire + BUILDER_DEX_ASSET_SPAN;
      // Only canonical decimal keys are identities; an alias such as
      // "0110000" could otherwise shadow the stored "110000".
      if (!CANONICAL_WIRE_KEY.test(wire)) {
        if (!inRange) continue;
        throw new MetaBaselineMissing(`stored asset map key ${JSON.stringify(wire)} is not a canonical wire asset`);
      }
      let parsed: unknown;
      try {
        if (typeof raw !== 'string') throw new Error('not a string');
        parsed = JSON.parse(raw);
      } catch {
        if (!inRange) continue;
        throw new MetaBaselineMissing(`stored asset map entry ${wire} is malformed`);
      }
      const problem = assetEntryProblem(parsed, 'coin');
      if (problem) {
        if (!inRange) continue;
        throw new MetaBaselineMissing(`stored asset map entry ${wire} ${problem}`);
      }
      const entry = parsed as AssetMetadata;
      if (!inRange) continue;
      if (!entry.coin.startsWith(`${dex}:`)) {
        throw new MetaBaselineMissing(`stored asset map entry ${wire} (${entry.coin}) is not a ${dex} coin`);
      }
      stored.set(wireAsset - firstWire, entry);
    }
    // The seed writes this dex's range as indexes 0..n-1; an empty or gapped
    // range is not a baseline to validate against.
    if (stored.size === 0) {
      throw new MetaBaselineMissing(`builder dex ${dex} has no stored asset map entries`);
    }
    for (let index = 0; index < stored.size; index++) {
      if (!stored.has(index)) {
        throw new MetaBaselineMissing(`builder dex ${dex} stored asset map range is incomplete (index ${index} missing)`);
      }
    }
    this.assertBaselineCount(dex, stored.size);
    return stored;
  }

  private metaRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private metaRefreshInFlight: Promise<void> | null = null;

  private startMetaRefresh(): void {
    if (this.metaRefreshTimer) return;
    this.metaRefreshTimer = setInterval(() => {
      void this.refreshAssetMetadata();
    }, config.META_REFRESH_MS);
  }

  /**
   * One validated metadata refresh of the main dex (builder dexes are
   * refreshed by their EXTRA_DEX_CTX_REFRESH_MS poll). A run still in flight
   * when the next tick fires is not overlapped. A failure is recorded and
   * logged and leaves the stored copy untouched.
   */
  async refreshAssetMetadata(): Promise<void> {
    if (this.metaRefreshInFlight) return this.metaRefreshInFlight;
    this.metaRefreshInFlight = (async () => {
      try {
        await this.refreshMainDexMeta();
        recordMetaRefreshSuccess(MAIN_DEX, Date.now());
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        recordMetaRefreshFailure(MAIN_DEX, Date.now(), message);
        logRefreshFailure(err, MAIN_DEX, 'Asset metadata refresh failed; stored copy kept');
      }
    })().finally(() => {
      this.metaRefreshInFlight = null;
    });
    return this.metaRefreshInFlight;
  }

  private logMetaPlan(dex: string, plan: MetaUpdatePlan): void {
    const label = metaDexLabel(dex);
    for (const change of plan.changes) {
      logger.warn({ dex: label, coin: change.coin, field: change.field, old: change.old, new: change.new },
        'Asset metadata changed');
    }
    for (const listing of plan.appended) {
      logger.warn({ dex: label, coin: listing.coin, index: listing.index }, 'New asset listed');
    }
  }

  private async refreshMainDexMeta(): Promise<void> {
    const payload = await postHlInfo({ type: 'meta' }, HL_MARKET_SEED_TIMEOUT_MS);
    const storedRaw = await redis.get(KEYS.MARKET_META);
    let storedUniverse: unknown;
    try {
      const parsed: unknown = JSON.parse(storedRaw ?? '');
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
      storedUniverse = (parsed as { universe?: unknown }).universe;
      if (!Array.isArray(storedUniverse) || storedUniverse.length === 0) throw new Error('no universe');
    } catch {
      throw new MetaBaselineMissing('stored main-dex meta is missing or malformed');
    }
    const stored = new Map<number, AssetMetadata>();
    (storedUniverse as unknown[]).forEach((raw, index) => {
      const problem = assetEntryProblem(raw, 'name');
      if (problem) throw new MetaBaselineMissing(`stored main-dex meta entry ${index} ${problem}`);
      const entry = raw as HlMeta['universe'][number];
      stored.set(index, {
        coin: entry.name,
        szDecimals: entry.szDecimals,
        maxLeverage: entry.maxLeverage,
        onlyIsolated: entry.onlyIsolated,
      });
    });
    this.assertBaselineCount(MAIN_DEX, stored.size);
    const plan = planMetaUpdate(stored, payload, { unqualifiedNames: true });
    assertExecOk(await redis.multi().set(KEYS.MARKET_META, JSON.stringify(payload)).exec(), 'main-dex meta write');
    this.baselineCounts.set(MAIN_DEX, plan.universe.length);
    this.logMetaPlan(MAIN_DEX, plan);
  }

  private async seedMarketData(): Promise<HlMeta> {
    try {
      // Fetch meta (universe info)
      const meta: HlMeta = await postHlInfo({ type: 'meta' }, HL_MARKET_SEED_TIMEOUT_MS) as HlMeta;
      await redis.set(KEYS.MARKET_META, JSON.stringify(meta));
      logger.info({ assets: meta.universe.length }, 'Seeded market meta');

      // Fetch metaAndAssetCtxs for initial prices
      const ctxData = await postHlInfo(
        { type: 'metaAndAssetCtxs' }, HL_MARKET_SEED_TIMEOUT_MS,
      ) as [HlMeta, HlAssetCtx[]];
      const assetCtxs = ctxData[1];

      // Build initial mids from the best live price available.
      const mids: Record<string, string> = {};
      for (let i = 0; i < meta.universe.length && i < assetCtxs.length; i++) {
        const coin = meta.universe[i].name;
        const ctx = assetCtxs[i];
        const livePx = ctx.midPx ?? ctx.markPx;
        if (livePx) {
          mids[coin] = livePx;
        }
        // Store asset context
        await redis.hset(KEYS.MARKET_CTX(coin),
          'markPx', ctx.markPx ?? '',
          'midPx', ctx.midPx ?? '',
          'oraclePx', ctx.oraclePx ?? '',
          'funding', ctx.funding ?? '',
          'openInterest', ctx.openInterest ?? '',
          'prevDayPx', ctx.prevDayPx ?? '',
          'dayNtlVlm', ctx.dayNtlVlm ?? '',
          'premium', ctx.premium ?? '',
          'observedAt', Date.now().toString(),
        );
      }

      await this.priceUpdater.seedMids(mids);

      // Fetch allMids for current mid prices
      const allMids = await postHlInfo({ type: 'allMids' }, HL_MARKET_SEED_TIMEOUT_MS) as Record<string, string>;
      await this.priceUpdater.seedMids(allMids);
      this.baselineCounts.set(MAIN_DEX, meta.universe.length);
      recordMetaRefreshSuccess(MAIN_DEX, Date.now());

      for (const dex of extraDexList(config.EXTRA_DEXS)) {
        await this.seedExtraDex(dex);
      }
      return meta;
    } catch (err) {
      logger.error({ err }, 'Failed to seed market data');
      throw err;
    }
  }

  stop(): void {
    if (this.metaRefreshTimer) {
      clearInterval(this.metaRefreshTimer);
      this.metaRefreshTimer = null;
    }
    if (this.extraDexTimer) {
      clearInterval(this.extraDexTimer);
      this.extraDexTimer = null;
    }
    this.fundingWorker.stop();
    this.wsClient?.close();
    logger.info('Worker stopped');
  }
}
