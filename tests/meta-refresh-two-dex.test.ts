import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisMock } from '../src/__tests__/helpers/redis-mock.js';

// Two builder dexes: a baseline failure of one must not fail the other.
process.env.EXTRA_DEXS = 'xyz,abc';
process.env.HL_API_URL = 'https://hl.fake';
process.env.EXTRA_DEX_CTX_REFRESH_MS = '15000';

const redisMock = new RedisMock();
(redisMock as unknown as { multi: () => unknown }).multi = () => {
  const commands: Array<() => Promise<unknown>> = [];
  const multi = {
    set: (key: string, value: string) => { commands.push(() => redisMock.set(key, value)); return multi; },
    hset: (key: string, ...args: Array<string | Record<string, string>>) => {
      commands.push(() => redisMock.hset(key, ...args));
      return multi;
    },
    exec: async () => {
      const results: Array<[Error | null, unknown]> = [];
      for (const command of commands) results.push([null, await command()]);
      return results;
    },
  };
  return multi;
};
vi.mock('../src/store/redis.js', () => ({ redis: redisMock }));
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn(), trace: vi.fn() };
vi.mock('../src/utils/logger.js', () => ({ logger: log }));
vi.mock('../src/worker/ws-client.js', () => ({
  HlWebSocketClient: class { connect(): void {} subscribe(): void {} close(): void {} },
}));
vi.mock('../src/worker/funding-worker.js', () => ({
  FundingWorker: class { start(): void {} stop(): void {} },
}));

const { Worker } = await import('../src/worker/index.js');
const { KEYS } = await import('../src/store/keys.js');
const {
  disarmMetaRefreshGuard, getAssetMetadata, getMetaRefreshRecord, recordMetaRefreshSuccess, staleMetaRefusal,
} = await import('../src/engine/asset.js');

type Entry = { name: string; szDecimals: number; maxLeverage: number };
const T0 = Date.UTC(2026, 11, 19, 16, 0, 0);
const POLL_MS = 15_000;
const XYZ_BASE = 110_000; // dexIndex 1
const ABC_BASE = 120_000; // dexIndex 2

const universes: Record<string, Entry[]> = {};
let perpDexs: Array<{ name: string } | null> = [];
const ctx = () => ({
  funding: '0', openInterest: '1', prevDayPx: '1', dayNtlVlm: '1', premium: '0',
  oraclePx: '2', markPx: '2', midPx: '2',
});
const json = (body: unknown) => new Response(JSON.stringify(body), {
  status: 200, headers: { 'content-type': 'application/json' },
});

function fakeHl(_url: unknown, init?: { body?: unknown }): Promise<Response> {
  const body = JSON.parse(String(init?.body)) as { type: string; dex?: string };
  const universe = universes[body.dex ?? 'main'];
  switch (body.type) {
    case 'meta': return Promise.resolve(json({ universe: structuredClone(universe) }));
    case 'metaAndAssetCtxs': return Promise.resolve(json([{ universe: structuredClone(universe) }, universe.map(ctx)]));
    case 'allMids': return Promise.resolve(json({}));
    case 'perpDexs': return Promise.resolve(json(perpDexs));
    default: return Promise.reject(new Error(`unexpected HL request ${body.type}`));
  }
}

let worker: InstanceType<typeof Worker> | null = null;

describe('builder baseline failures are isolated per dex', () => {
  beforeEach(() => {
    redisMock.flushall();
    vi.clearAllMocks();
    perpDexs = [null, { name: 'xyz' }, { name: 'abc' }];
    universes.main = [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }];
    universes.xyz = [{ name: 'xyz:CL', szDecimals: 3, maxLeverage: 20 }, { name: 'xyz:GOLD', szDecimals: 4, maxLeverage: 20 }];
    universes.abc = [{ name: 'abc:ONE', szDecimals: 2, maxLeverage: 10 }, { name: 'abc:TWO', szDecimals: 2, maxLeverage: 10 }];
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(T0);
    vi.spyOn(globalThis, 'fetch').mockImplementation(fakeHl as typeof fetch);
  });

  afterEach(() => {
    worker?.stop();
    worker = null;
    disarmMetaRefreshGuard();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('refuses only the dex whose range holds a corrupt entry', async () => {
    worker = new Worker();
    await worker.start();
    await redisMock.hset(KEYS.MARKET_ASSET_MAP, String(XYZ_BASE + 1), '{not json');
    universes.xyz[0].maxLeverage = 5;
    universes.abc[0].maxLeverage = 5;
    await vi.advanceTimersByTimeAsync(POLL_MS);

    // Dex B (abc) still refreshes and writes.
    expect(await getAssetMetadata(ABC_BASE)).toEqual({ coin: 'abc:ONE', szDecimals: 2, maxLeverage: 5, onlyIsolated: false });
    expect(getMetaRefreshRecord('abc')).toEqual({ lastSuccessMs: T0 + POLL_MS, lastErrorMs: null, lastError: null });
    // Only dex A (xyz) is refused, and nothing is written for it.
    expect((await getAssetMetadata(XYZ_BASE))?.maxLeverage).toBe(20);
    expect(await redisMock.hget(KEYS.MARKET_ASSET_MAP, String(XYZ_BASE + 1))).toBe('{not json');
    expect(getMetaRefreshRecord('xyz')).toEqual({
      lastSuccessMs: T0, lastErrorMs: T0 + POLL_MS,
      lastError: `stored asset map entry ${XYZ_BASE + 1} is malformed; refusing to refresh; a restart reseeds it`,
    });
  });

  const junk: Array<[string, string]> = [
    ['JSON null', 'null'], ['a number', '5'], ['an array', '[1,2]'],
    ['an object with wrong field types', '{"coin":5,"szDecimals":"3","maxLeverage":null}'],
    ['a coin of another dex', JSON.stringify({ coin: 'abc:X', szDecimals: 0, maxLeverage: 3, onlyIsolated: false })],
  ];

  it.each(junk)('a stored entry that is %s inside xyz\'s range fails only xyz', async (_label, raw) => {
    worker = new Worker();
    await worker.start();
    await redisMock.hset(KEYS.MARKET_ASSET_MAP, String(XYZ_BASE + 1), raw);
    universes.xyz[0].maxLeverage = 5;
    universes.abc[0].maxLeverage = 5;
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect((await getAssetMetadata(ABC_BASE))?.maxLeverage).toBe(5);
    expect(getMetaRefreshRecord('abc')).toEqual({ lastSuccessMs: T0 + POLL_MS, lastErrorMs: null, lastError: null });
    expect(await redisMock.hget(KEYS.MARKET_ASSET_MAP, String(XYZ_BASE))).toBe(
      JSON.stringify({ coin: 'xyz:CL', szDecimals: 3, maxLeverage: 20, onlyIsolated: false }));
    expect(await redisMock.hget(KEYS.MARKET_ASSET_MAP, String(XYZ_BASE + 1))).toBe(raw);
    const xyz = getMetaRefreshRecord('xyz');
    expect(xyz?.lastSuccessMs).toBe(T0);
    expect(xyz?.lastError).toMatch(new RegExp(`^stored asset map entry ${XYZ_BASE + 1} .*a restart reseeds it$`));
  });

  it.each(junk.slice(0, 4))('a stored entry that is %s outside every range fails no dex', async (_label, raw) => {
    worker = new Worker();
    await worker.start();
    await redisMock.hset(KEYS.MARKET_ASSET_MAP, '130000', raw); // dex index 3: not configured
    await redisMock.hset(KEYS.MARKET_ASSET_MAP, 'not-a-wire', raw);
    universes.xyz[0].maxLeverage = 5;
    universes.abc[0].maxLeverage = 5;
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect((await getAssetMetadata(XYZ_BASE))?.maxLeverage).toBe(5);
    expect((await getAssetMetadata(ABC_BASE))?.maxLeverage).toBe(5);
    expect(getMetaRefreshRecord('xyz')).toEqual({ lastSuccessMs: T0 + POLL_MS, lastErrorMs: null, lastError: null });
    expect(getMetaRefreshRecord('abc')).toEqual({ lastSuccessMs: T0 + POLL_MS, lastErrorMs: null, lastError: null });
  });

  it('still refuses dexes whose index moved, without writing', async () => {
    worker = new Worker();
    await worker.start();
    const stored = await redisMock.hgetall(KEYS.MARKET_ASSET_MAP);
    // HL swaps the two dex indexes: each dex's new range holds the other's coins.
    perpDexs = [null, { name: 'abc' }, { name: 'xyz' }];
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await redisMock.hgetall(KEYS.MARKET_ASSET_MAP)).toEqual(stored);
    expect(getMetaRefreshRecord('xyz')?.lastError).toBe('builder dex xyz index moved from 1 (wire range pinned at '
      + 'startup seed) to 2; refusing to refresh; a restart reseeds it');
    expect(getMetaRefreshRecord('abc')?.lastError).toBe('builder dex abc index moved from 2 (wire range pinned at '
      + 'startup seed) to 1; refusing to refresh; a restart reseeds it');

    // A move to a fresh index: the new range is empty.
    perpDexs = [null, null, { name: 'abc' }, { name: 'xyz' }];
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await redisMock.hgetall(KEYS.MARKET_ASSET_MAP)).toEqual(stored);
    expect(getMetaRefreshRecord('xyz')?.lastError).toBe('builder dex xyz index moved from 1 (wire range pinned at '
      + 'startup seed) to 3; refusing to refresh; a restart reseeds it');
    expect(getMetaRefreshRecord('xyz')?.lastSuccessMs).toBe(T0);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ dex: 'xyz' }), 'Asset metadata baseline missing; refresh refused; a restart reseeds it');
  });

  it('refuses a move into a range that already holds a complete older copy of the same dex', async () => {
    worker = new Worker();
    await worker.start();
    // A complete older xyz copy sits at dex index 3 (e.g. left from an earlier run).
    const older = {
      [String(ABC_BASE + 10_000)]: JSON.stringify({ coin: 'xyz:CL', szDecimals: 3, maxLeverage: 20, onlyIsolated: false }),
      [String(ABC_BASE + 10_001)]: JSON.stringify({ coin: 'xyz:GOLD', szDecimals: 4, maxLeverage: 20, onlyIsolated: false }),
    };
    await redisMock.hset(KEYS.MARKET_ASSET_MAP, older);
    const stored = await redisMock.hgetall(KEYS.MARKET_ASSET_MAP);
    perpDexs = [null, null, { name: 'abc' }, { name: 'xyz' }];
    universes.xyz[0].maxLeverage = 5;
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(await redisMock.hgetall(KEYS.MARKET_ASSET_MAP)).toEqual(stored);
    expect(await redisMock.hget(KEYS.MARKET_CTX('xyz:CL'), 'observedAt')).toBe(String(T0));
    expect(getMetaRefreshRecord('xyz')).toMatchObject({ lastSuccessMs: T0, lastErrorMs: T0 + POLL_MS });
    expect(getMetaRefreshRecord('xyz')?.lastError).toMatch(/^builder dex xyz index moved from 1 .* to 3; .*a restart reseeds it$/);
    // abc did not move and still refreshes.
    expect(getMetaRefreshRecord('abc')).toEqual({ lastSuccessMs: T0 + POLL_MS, lastErrorMs: null, lastError: null });
  });

  it('decides the dex of a wire from the pinned range, never from the stored name', async () => {
    worker = new Worker();
    await worker.start();
    await redisMock.hset(KEYS.MARKET_ASSET_MAP, String(XYZ_BASE + 1),
      JSON.stringify({ coin: 'abc:ONE', szDecimals: 2, maxLeverage: 10, onlyIsolated: false }));
    // xyz ages out while abc stays fresh: the old prefix rule would have accepted this order as abc's.
    vi.setSystemTime(T0 + 3_600_001);
    recordMetaRefreshSuccess('abc', T0 + 3_600_001);
    expect(await staleMetaRefusal([XYZ_BASE + 1], Date.now())).toBe(
      `asset ${XYZ_BASE + 1} is stored as abc:ONE but its wire belongs to dex xyz; order refused`);
    expect(await staleMetaRefusal([ABC_BASE], Date.now())).toBeNull();
    expect(await staleMetaRefusal([XYZ_BASE], Date.now())).toMatch(/^asset metadata for dex xyz is stale/);
    // A wire outside every pinned range belongs to the main dex.
    await redisMock.hset(KEYS.MARKET_ASSET_MAP, String(ABC_BASE + 10_000),
      JSON.stringify({ coin: 'xyz:CL', szDecimals: 3, maxLeverage: 20, onlyIsolated: false }));
    expect(await staleMetaRefusal([ABC_BASE + 10_000], Date.now())).toBe(
      `asset ${ABC_BASE + 10_000} is stored as xyz:CL but its wire belongs to dex main; order refused`);
  });

  it('refuses a non-canonical wire key in a dex range; the stored identity is never replaced', async () => {
    worker = new Worker();
    await worker.start();
    const original = await redisMock.hget(KEYS.MARKET_ASSET_MAP, String(XYZ_BASE));
    await redisMock.hset(KEYS.MARKET_ASSET_MAP, `0${XYZ_BASE}`,
      JSON.stringify({ coin: 'xyz:FAKE', szDecimals: 0, maxLeverage: 50, onlyIsolated: false }));
    await redisMock.hset(KEYS.MARKET_ASSET_MAP, '0130000', 'null'); // would fall in no range: skipped
    universes.xyz[0].maxLeverage = 5;
    universes.abc[0].maxLeverage = 5;
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(await redisMock.hget(KEYS.MARKET_ASSET_MAP, String(XYZ_BASE))).toBe(original);
    expect(await getAssetMetadata(XYZ_BASE)).toEqual({ coin: 'xyz:CL', szDecimals: 3, maxLeverage: 20, onlyIsolated: false });
    expect(getMetaRefreshRecord('xyz')?.lastError).toBe(
      `stored asset map key "0${XYZ_BASE}" is not a canonical wire asset; refusing to refresh; a restart reseeds it`);
    expect(getMetaRefreshRecord('abc')).toEqual({ lastSuccessMs: T0 + POLL_MS, lastErrorMs: null, lastError: null });
    expect((await getAssetMetadata(ABC_BASE))?.maxLeverage).toBe(5);
  });
});
