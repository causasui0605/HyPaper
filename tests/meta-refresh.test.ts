import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisMock } from '../src/__tests__/helpers/redis-mock.js';

process.env.EXTRA_DEXS = 'xyz';
process.env.HL_API_URL = 'https://hl.fake';
process.env.META_REFRESH_MS = '600000';
process.env.META_MAX_AGE_MS = '3600000';
process.env.EXTRA_DEX_CTX_REFRESH_MS = '15000';

const redisMock = new RedisMock();

/**
 * MULTI double (the shared RedisMock has none). Like ioredis, exec() resolves
 * to per-command [err, result] pairs, or null when the transaction aborted.
 * A queued `multiFailures` entry makes the next exec() of a MULTI touching
 * that key apply nothing and report the error on every command ('abort'
 * resolves null).
 */
const multiFailures: Array<{ key: string; failure: string }> = [];
class MultiDouble {
  private commands: Array<() => Promise<unknown>> = [];
  private keys = new Set<string>();
  set(key: string, value: string): this {
    this.keys.add(key);
    this.commands.push(() => redisMock.set(key, value));
    return this;
  }
  hset(key: string, ...args: Array<string | Record<string, string>>): this {
    this.keys.add(key);
    this.commands.push(() => redisMock.hset(key, ...args));
    return this;
  }
  async exec(): Promise<Array<[Error | null, unknown]> | null> {
    const index = multiFailures.findIndex(({ key }) => this.keys.has(key));
    const failure = index < 0 ? undefined : multiFailures.splice(index, 1)[0].failure;
    if (failure === 'abort') return null;
    if (failure !== undefined) return this.commands.map(() => [new Error(failure), null]);
    const results: Array<[Error | null, unknown]> = [];
    for (const command of this.commands) results.push([null, await command()]);
    return results;
  }
}
(redisMock as unknown as { multi: () => MultiDouble }).multi = () => new MultiDouble();
vi.mock('../src/store/redis.js', () => ({ redis: redisMock }));

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn(), trace: vi.fn() };
vi.mock('../src/utils/logger.js', () => ({ logger: log }));

// The WebSocket client and the funding worker are out of scope here.
vi.mock('../src/worker/ws-client.js', () => ({
  HlWebSocketClient: class {
    connect(): void {}
    subscribe(): void {}
    close(): void {}
  },
}));
vi.mock('../src/worker/funding-worker.js', () => ({
  FundingWorker: class {
    start(): void {}
    stop(): void {}
  },
}));
vi.mock('../src/api/middleware/auth.js', () => ({ ensureAccount: vi.fn(async () => {}) }));
const placeOrders = vi.fn(async (_user: string, orders: unknown[]) => orders.map(() => ({ resting: { oid: 1 } })));
vi.mock('../src/engine/order.js', () => ({
  placeOrders,
  cancelOrders: vi.fn(async () => []),
  cancelByCloid: vi.fn(async () => []),
  updateLeverage: vi.fn(async () => {}),
}));

const { Worker } = await import('../src/worker/index.js');
const { app } = await import('../src/api/server.js');
const { KEYS } = await import('../src/store/keys.js');
const {
  disarmMetaRefreshGuard, getAssetMetadata, planMetaUpdate, MetaRefreshRefusal,
} = await import('../src/engine/asset.js');
const { getClearinghouseState } = await import('../src/engine/position.js');

type Entry = { name: string; szDecimals: number; maxLeverage: number; onlyIsolated?: boolean };

const REFRESH_MS = 600_000;
const POLL_MS = 15_000;
const MAX_AGE_MS = 3_600_000;
const T0 = Date.UTC(2026, 11, 19, 14, 35, 0);
const USER = `0x${'7'.repeat(40)}`;
const XYZ_BASE = 110_000; // dexIndex 1

const hl = {
  main: [] as Entry[],
  xyz: [] as Entry[],
  failMain: false,
  failXyz: false,
  marks: {} as Record<string, string>,
  // Rewrites the xyz ctx array of metaAndAssetCtxs (malformed-ctx tests).
  mutateXyzCtx: null as null | ((ctxs: Array<Record<string, string>>) => unknown[]),
};

function resetHl(): void {
  hl.main = [
    { name: 'BTC', szDecimals: 5, maxLeverage: 40 },
    { name: 'FARTCOIN', szDecimals: 1, maxLeverage: 10 },
    { name: 'XPL', szDecimals: 0, maxLeverage: 10 },
  ];
  hl.xyz = [
    { name: 'xyz:CL', szDecimals: 3, maxLeverage: 20 },
    { name: 'xyz:GOLD', szDecimals: 4, maxLeverage: 20, onlyIsolated: true },
  ];
  hl.failMain = false;
  hl.failXyz = false;
  hl.marks = {};
  hl.mutateXyzCtx = null;
}

const ctx = (entry: Entry) => {
  const px = hl.marks[entry.name] ?? '2';
  return {
    funding: '0', openInterest: '1', prevDayPx: '1', dayNtlVlm: '1', premium: '0',
    oraclePx: px, markPx: px, midPx: px,
  };
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function fakeHl(_url: unknown, init?: { body?: unknown }): Promise<Response> {
  const body = JSON.parse(String(init?.body)) as { type: string; dex?: string };
  const universe = body.dex === 'xyz' ? hl.xyz : hl.main;
  const failing = body.dex === 'xyz' ? hl.failXyz : hl.failMain;
  const bad = () => Promise.resolve(new Response('<html>502</html>', { status: 502 }));
  switch (body.type) {
    case 'meta':
      if (failing) return bad();
      return Promise.resolve(jsonResponse({ universe: structuredClone(universe) }));
    case 'metaAndAssetCtxs':
      // The main-dex metaAndAssetCtxs is only read by the startup seed.
      if (body.dex === 'xyz' && failing) return bad();
      {
        const ctxs = universe.map(ctx);
        const sent = body.dex === 'xyz' && hl.mutateXyzCtx ? hl.mutateXyzCtx(ctxs) : ctxs;
        return Promise.resolve(jsonResponse([{ universe: structuredClone(universe) }, sent]));
      }
    case 'allMids':
      return Promise.resolve(jsonResponse({}));
    case 'perpDexs':
      return Promise.resolve(jsonResponse([null, { name: 'xyz' }]));
    default:
      return Promise.reject(new Error(`unexpected HL request ${body.type}`));
  }
}

async function startWorker(): Promise<InstanceType<typeof Worker>> {
  const worker = new Worker();
  await worker.start();
  return worker;
}

async function order(asset: number): Promise<{ code: number; body: { status: string; response: unknown } }> {
  const res = await app.request('/exchange', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      wallet: USER,
      action: {
        type: 'order', grouping: 'na',
        orders: [{ a: asset, b: true, p: '2', s: '1', r: false, t: { limit: { tif: 'Gtc' } } }],
      },
    }),
  });
  return { code: res.status, body: await res.json() as { status: string; response: unknown } };
}

async function metaHealth(): Promise<any> {
  const res = await app.request('/health/feeds');
  return (await res.json() as { meta: unknown }).meta;
}

async function assetMap(): Promise<Record<string, unknown>> {
  const raw = await redisMock.hgetall(KEYS.MARKET_ASSET_MAP) as Record<string, string>;
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, JSON.parse(v)]));
}

function errorMessages(): string[] {
  return log.error.mock.calls.map((call) => String((call[0] as { err?: Error }).err?.message ?? ''));
}

let worker: InstanceType<typeof Worker> | null = null;

describe('periodic asset metadata refresh', () => {
  beforeEach(() => {
    redisMock.flushall();
    multiFailures.length = 0;
    resetHl();
    vi.clearAllMocks();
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

  it('leaves the startup seed unchanged', async () => {
    // A stale copy from an earlier run is overwritten by the seed, as before.
    await redisMock.set(KEYS.MARKET_META, JSON.stringify({ universe: [{ name: 'OLD', szDecimals: 0, maxLeverage: 3 }] }));
    worker = await startWorker();

    expect(await redisMock.get(KEYS.MARKET_META)).toBe(JSON.stringify({ universe: hl.main }));
    expect(await assetMap()).toEqual({
      [XYZ_BASE]: { coin: 'xyz:CL', szDecimals: 3, maxLeverage: 20, onlyIsolated: false },
      [XYZ_BASE + 1]: { coin: 'xyz:GOLD', szDecimals: 4, maxLeverage: 20, onlyIsolated: true },
    });
    expect(await redisMock.hget(KEYS.MARKET_CTX('FARTCOIN'), 'markPx')).toBe('2');
    expect(await redisMock.hget(KEYS.MARKET_CTX('xyz:CL'), 'markPx')).toBe('2');
    // The seed counts as the first successful refresh of every dex.
    const meta = await metaHealth();
    expect(meta.main).toMatchObject({ lastSuccessMs: T0, ageMs: 0, stale: false, lastError: null });
    expect(meta.extraDexs.xyz).toMatchObject({ lastSuccessMs: T0, ageMs: 0, stale: false, lastError: null });
  });

  it('follows a maxLeverage cut from 10 to 5 within one interval, into clearinghouseState', async () => {
    worker = await startWorker();
    await redisMock.hset(KEYS.USER_ACCOUNT(USER), 'balance', '10000');
    await redisMock.sadd(KEYS.USER_POSITIONS(USER), '1');
    await redisMock.hset(KEYS.USER_POS(USER, 1), 'coin', 'FARTCOIN', 'szi', '1000', 'entryPx', '2');
    await redisMock.hset(KEYS.USER_LEV(USER, 1), 'leverage', '3', 'isCross', 'true');
    await redisMock.sadd(KEYS.USER_POSITIONS(USER), String(XYZ_BASE));
    await redisMock.hset(KEYS.USER_POS(USER, XYZ_BASE), 'coin', 'xyz:CL', 'szi', '-10', 'entryPx', '2');
    await redisMock.hset(KEYS.USER_LEV(USER, XYZ_BASE), 'leverage', '3', 'isCross', 'true');

    const before = await getClearinghouseState(USER);
    expect(before.assetPositions.map((p) => p.position.maxLeverage)).toEqual([10, 20]);
    // 2000/(2*10) + 20/(2*20)
    expect(before.crossMaintenanceMarginUsed).toBe('100.5');

    hl.main[1].maxLeverage = 5;
    hl.main[2].maxLeverage = 5;
    await vi.advanceTimersByTimeAsync(REFRESH_MS - 1);
    expect((await getAssetMetadata(1))?.maxLeverage).toBe(10);

    await vi.advanceTimersByTimeAsync(1);
    expect(await getAssetMetadata(1)).toEqual({ coin: 'FARTCOIN', szDecimals: 1, maxLeverage: 5, onlyIsolated: undefined });
    expect((await getAssetMetadata(2))?.maxLeverage).toBe(5);

    const after = await getClearinghouseState(USER);
    expect(after.assetPositions.map((p) => p.position.maxLeverage)).toEqual([5, 20]);
    // 2000/(2*5) + 20/(2*20)
    expect(after.crossMaintenanceMarginUsed).toBe('200.5');

    expect(log.warn).toHaveBeenCalledWith(
      { dex: 'main', coin: 'FARTCOIN', field: 'maxLeverage', old: 10, new: 5 }, 'Asset metadata changed');
    expect(log.warn).toHaveBeenCalledWith(
      { dex: 'main', coin: 'XPL', field: 'maxLeverage', old: 10, new: 5 }, 'Asset metadata changed');
    expect(log.error).not.toHaveBeenCalled();
  });

  it('follows an xyz maxLeverage cut from 10 to 5 after one 15 s poll, into clearinghouseState', async () => {
    hl.xyz[0].maxLeverage = 10;
    worker = await startWorker();
    await redisMock.hset(KEYS.USER_ACCOUNT(USER), 'balance', '10000');
    await redisMock.sadd(KEYS.USER_POSITIONS(USER), String(XYZ_BASE));
    await redisMock.hset(KEYS.USER_POS(USER, XYZ_BASE), 'coin', 'xyz:CL', 'szi', '-100', 'entryPx', '2');
    await redisMock.hset(KEYS.USER_LEV(USER, XYZ_BASE), 'leverage', '3', 'isCross', 'true');
    const before = await getClearinghouseState(USER);
    expect(before.assetPositions[0].position.maxLeverage).toBe(10);
    expect(before.crossMaintenanceMarginUsed).toBe('10'); // 200/(2*10)

    hl.xyz[0].maxLeverage = 5;
    await vi.advanceTimersByTimeAsync(POLL_MS - 1);
    expect((await getAssetMetadata(XYZ_BASE))?.maxLeverage).toBe(10);
    await vi.advanceTimersByTimeAsync(1);
    expect(await getAssetMetadata(XYZ_BASE)).toEqual({ coin: 'xyz:CL', szDecimals: 3, maxLeverage: 5, onlyIsolated: false });

    const after = await getClearinghouseState(USER);
    expect(after.assetPositions[0].position.maxLeverage).toBe(5);
    expect(after.crossMaintenanceMarginUsed).toBe('20'); // 200/(2*5)
    expect(log.warn).toHaveBeenCalledWith(
      { dex: 'xyz', coin: 'xyz:CL', field: 'maxLeverage', old: 10, new: 5 }, 'Asset metadata changed');
    // The poll is the dex's refresh: its success is recorded.
    expect((await metaHealth()).extraDexs.xyz).toMatchObject({ lastSuccessMs: T0 + POLL_MS, ageMs: 0, lastError: null });
    expect(log.error).not.toHaveBeenCalled();
  });

  it('logs a changed szDecimals per coin', async () => {
    worker = await startWorker();
    hl.main[0].szDecimals = 4;
    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    expect(log.warn).toHaveBeenCalledWith(
      { dex: 'main', coin: 'BTC', field: 'szDecimals', old: 5, new: 4 }, 'Asset metadata changed');
    expect((await getAssetMetadata(0))?.szDecimals).toBe(4);
  });

  it('accepts an appended listing on the main dex and on a builder dex', async () => {
    worker = await startWorker();
    hl.main.push({ name: 'NEWCOIN', szDecimals: 0, maxLeverage: 3 });
    hl.xyz.push({ name: 'xyz:NEW', szDecimals: 2, maxLeverage: 5 });
    await vi.advanceTimersByTimeAsync(REFRESH_MS);

    expect(await redisMock.get(KEYS.MARKET_META)).toBe(JSON.stringify({ universe: hl.main }));
    expect(await getAssetMetadata(3)).toMatchObject({ coin: 'NEWCOIN', maxLeverage: 3 });
    expect(await getAssetMetadata(XYZ_BASE + 2)).toEqual({ coin: 'xyz:NEW', szDecimals: 2, maxLeverage: 5, onlyIsolated: false });
    expect(log.warn).toHaveBeenCalledWith({ dex: 'main', coin: 'NEWCOIN', index: 3 }, 'New asset listed');
    expect(log.warn).toHaveBeenCalledWith({ dex: 'xyz', coin: 'xyz:NEW', index: 2 }, 'New asset listed');
    expect(log.error).not.toHaveBeenCalled();
  });

  it.each([
    ['renamed', (u: Entry[]) => { u[1].name = 'FART2'; }, /FARTCOIN \(index 1\) is missing or renamed to FART2/],
    ['removed', (u: Entry[]) => { u.splice(2, 1); }, /XPL \(index 2\) is missing or renamed/],
    ['moved', (u: Entry[]) => { [u[1], u[2]] = [u[2], u[1]]; }, /FARTCOIN moved from index 1 to 2/],
  ])('refuses a %s main-dex coin and leaves the store unchanged', async (_label, mutate, message) => {
    worker = await startWorker();
    const stored = await redisMock.get(KEYS.MARKET_META);
    mutate(hl.main);
    hl.main[0].maxLeverage = 25; // a valid change in the same payload is not written either
    await vi.advanceTimersByTimeAsync(REFRESH_MS);

    expect(await redisMock.get(KEYS.MARKET_META)).toBe(stored);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ dex: 'main' }), 'Asset metadata refresh failed; stored copy kept');
    expect(errorMessages().some((m) => message.test(m))).toBe(true);
    expect(log.warn).not.toHaveBeenCalledWith(expect.objectContaining({ coin: 'BTC' }), 'Asset metadata changed');
    const meta = await metaHealth();
    expect(meta.main).toMatchObject({ lastSuccessMs: T0, ageMs: REFRESH_MS, lastErrorMs: T0 + REFRESH_MS });
    expect(meta.main.lastError).toMatch(message);
    // The builder dex is refreshed independently by its own poll.
    expect(meta.extraDexs.xyz).toMatchObject({ lastSuccessMs: T0 + REFRESH_MS, lastError: null });
  });

  it('refuses a renamed, removed or moved builder-dex coin at the 15 s poll and leaves the store unchanged', async () => {
    worker = await startWorker();
    const stored = await assetMap();
    hl.xyz[0].name = 'xyz:WTI';
    hl.xyz[1].maxLeverage = 3; // a valid change in the same payload is not written either
    hl.marks = { 'xyz:GOLD': '3' };
    await vi.advanceTimersByTimeAsync(POLL_MS);
    // Stored metadata unchanged; known-name prices written (clarified spec).
    expect(await assetMap()).toEqual(stored);
    expect(await redisMock.hgetall(KEYS.MARKET_CTX('xyz:WTI'))).toEqual({});
    expect(await redisMock.hget(KEYS.MARKET_CTX('xyz:GOLD'), 'markPx')).toBe('3');
    expect(await redisMock.hget(KEYS.MARKET_CTX('xyz:GOLD'), 'observedAt')).toBe(String(T0 + POLL_MS));
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ dex: 'xyz' }), 'Extra-dex ctx refresh failed; stored copy kept');
    expect(errorMessages().some((m) => /xyz:CL \(index 0\) is missing or renamed to xyz:WTI/.test(m))).toBe(true);
    expect(log.warn).not.toHaveBeenCalledWith(expect.objectContaining({ coin: 'xyz:GOLD' }), 'Asset metadata changed');
    const meta = await metaHealth();
    expect(meta.extraDexs.xyz).toMatchObject({ lastSuccessMs: T0, lastErrorMs: T0 + POLL_MS });
    expect(meta.extraDexs.xyz.lastError).toMatch(/xyz:CL \(index 0\) is missing or renamed to xyz:WTI/);

    resetHl();
    hl.xyz = [hl.xyz[1]];
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await assetMap()).toEqual(stored);

    resetHl();
    hl.xyz.reverse();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await assetMap()).toEqual(stored);
    expect(errorMessages().some((m) => /xyz:CL moved from index 0 to 1/.test(m))).toBe(true);
    expect((await metaHealth()).extraDexs.xyz.lastSuccessMs).toBe(T0);

    // A valid payload again is accepted at the next poll.
    resetHl();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect((await metaHealth()).extraDexs.xyz).toMatchObject({ lastSuccessMs: T0 + 4 * POLL_MS, stale: false });
  });

  it('refuses a failed refresh for longer than META_MAX_AGE_MS on that dex only, until a refresh succeeds', async () => {
    worker = await startWorker();
    expect((await order(1)).body.status).toBe('ok');

    hl.failMain = true;
    await vi.advanceTimersByTimeAsync(MAX_AGE_MS);
    // Six failed refreshes, but the last success is exactly META_MAX_AGE_MS old: still accepted.
    expect(log.error).toHaveBeenCalledTimes(6);
    expect((await order(1)).body.status).toBe('ok');

    vi.setSystemTime(T0 + MAX_AGE_MS + 1);
    placeOrders.mockClear();
    const refused = await order(1);
    expect(refused.code).toBe(503);
    expect(refused.body.status).toBe('err');
    expect(refused.body.response).toMatch(
      /^asset metadata for dex main is stale: last successful refresh 3600001 ms ago \(limit 3600000 ms\); last error: upstream HL meta answered HTTP 502; order refused$/,
    );
    expect(placeOrders).not.toHaveBeenCalled();
    // A batch mixing a fresh and a stale dex is refused as a whole.
    expect((await order(XYZ_BASE)).body.status).toBe('ok');
    const mixed = await app.request('/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        wallet: USER,
        action: {
          type: 'order', grouping: 'na',
          orders: [XYZ_BASE, 0].map((a) => ({ a, b: true, p: '2', s: '1', r: false, t: { limit: { tif: 'Gtc' } } })),
        },
      }),
    });
    expect(mixed.status).toBe(503);

    // Reads go on.
    const read = await app.request('/info', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'clearinghouseState', user: USER }),
    });
    expect(read.status).toBe(200);

    const meta = await metaHealth();
    expect(meta.main).toEqual({
      lastSuccessMs: T0, ageMs: MAX_AGE_MS + 1, stale: true,
      lastErrorMs: T0 + MAX_AGE_MS, lastError: 'upstream HL meta answered HTTP 502',
    });
    expect(meta.extraDexs.xyz.stale).toBe(false);

    // The next successful refresh clears the refusal.
    hl.failMain = false;
    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    const cleared = await order(1);
    expect(cleared.code).toBe(200);
    expect(cleared.body.status).toBe('ok');
    expect(placeOrders).toHaveBeenCalled();
    expect((await metaHealth()).main).toMatchObject({ stale: false, ageMs: 0 });
  });

  it('keeps prices of existing coins flowing on a refused xyz poll, paired by the payload name', async () => {
    worker = await startWorker();
    const stored = await assetMap();

    // Renamed coin: no assetmap write, no price for the new name, but the
    // untouched existing coin's mark still updates on that poll.
    hl.xyz[0].name = 'xyz:WTI';
    hl.marks = { 'xyz:WTI': '70', 'xyz:GOLD': '3' };
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await assetMap()).toEqual(stored);
    expect(await redisMock.hgetall(KEYS.MARKET_CTX('xyz:WTI'))).toEqual({});
    expect(await redisMock.hget(KEYS.MARKET_MIDS, 'xyz:WTI')).toBeNull();
    expect(await redisMock.hget(KEYS.MARKET_CTX('xyz:GOLD'), 'markPx')).toBe('3');
    expect(await redisMock.hget(KEYS.MARKET_CTX('xyz:GOLD'), 'oraclePx')).toBe('3');
    expect(await redisMock.hget(KEYS.MARKET_CTX('xyz:GOLD'), 'observedAt')).toBe(String(T0 + POLL_MS));
    expect(await redisMock.hget(KEYS.MARKET_MIDS, 'xyz:GOLD')).toBe('3');
    expect(await redisMock.hget(KEYS.MARKET_CTX('xyz:CL'), 'markPx')).toBe('2');
    // Recorded as a metadata failure.
    expect((await metaHealth()).extraDexs.xyz).toMatchObject({ lastSuccessMs: T0, lastErrorMs: T0 + POLL_MS });

    // Moved coins: each price follows its own name, never the stored index.
    resetHl();
    hl.xyz.reverse();
    hl.marks = { 'xyz:CL': '61', 'xyz:GOLD': '4' };
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await assetMap()).toEqual(stored);
    expect(await redisMock.hget(KEYS.MARKET_CTX('xyz:CL'), 'markPx')).toBe('61');
    expect(await redisMock.hget(KEYS.MARKET_CTX('xyz:GOLD'), 'markPx')).toBe('4');
    expect(await redisMock.hget(KEYS.MARKET_MIDS, 'xyz:CL')).toBe('61');

    // An invalid payload (duplicate name) writes no price for the ambiguous name.
    resetHl();
    hl.xyz = [hl.xyz[0], { ...hl.xyz[0] }, hl.xyz[1]];
    hl.marks = { 'xyz:CL': '99', 'xyz:GOLD': '5' };
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await assetMap()).toEqual(stored);
    expect(await redisMock.hget(KEYS.MARKET_CTX('xyz:CL'), 'markPx')).toBe('61');
    expect(await redisMock.hget(KEYS.MARKET_CTX('xyz:GOLD'), 'markPx')).toBe('5');

    // The refusal still ages out: orders on xyz are refused after META_MAX_AGE_MS.
    hl.xyz = [hl.xyz[0], hl.xyz[2]];
    hl.xyz[0].name = 'xyz:WTI';
    await vi.advanceTimersByTimeAsync(MAX_AGE_MS);
    const refused = await order(XYZ_BASE + 1);
    expect(refused.code).toBe(503);
    expect(refused.body.response).toMatch(/^asset metadata for dex xyz is stale/);
  });

  it('records a builder registry write with a per-command error as a failure and keeps the age', async () => {
    worker = await startWorker();
    const stored = await assetMap();
    hl.xyz[0].maxLeverage = 5;
    multiFailures.push({
      key: KEYS.MARKET_ASSET_MAP, failure: 'WRONGTYPE Operation against a key holding the wrong kind of value',
    });
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(await assetMap()).toEqual(stored);
    const xyz = (await metaHealth()).extraDexs.xyz;
    expect(xyz).toMatchObject({ lastSuccessMs: T0, ageMs: POLL_MS, lastErrorMs: T0 + POLL_MS });
    expect(xyz.lastError).toBe('builder dex xyz asset map write: 1 of 1 redis commands failed '
      + '(WRONGTYPE Operation against a key holding the wrong kind of value)');
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ dex: 'xyz' }), 'Extra-dex ctx refresh failed; stored copy kept');
    expect(log.warn).not.toHaveBeenCalledWith(expect.anything(), 'Asset metadata changed');

    // The next clean poll writes it and resets the age.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect((await getAssetMetadata(XYZ_BASE))?.maxLeverage).toBe(5);
    expect((await metaHealth()).extraDexs.xyz).toMatchObject({ lastSuccessMs: T0 + 2 * POLL_MS, ageMs: 0 });
  });

  it('records an aborted main-dex meta write as a failure and keeps the age', async () => {
    worker = await startWorker();
    const stored = await redisMock.get(KEYS.MARKET_META);
    hl.main[1].maxLeverage = 5;
    multiFailures.push({ key: KEYS.MARKET_META, failure: 'abort' });
    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    expect(await redisMock.get(KEYS.MARKET_META)).toBe(stored);
    expect((await metaHealth()).main).toMatchObject({
      lastSuccessMs: T0, ageMs: REFRESH_MS, lastError: 'main-dex meta write: redis transaction aborted',
    });
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ dex: 'main' }), 'Asset metadata refresh failed; stored copy kept');
  });

  it('records a builder price write with a per-command error as a failure', async () => {
    worker = await startWorker();
    vi.spyOn(redisMock, 'pipeline').mockImplementation(() => {
      const failing = { hset: () => failing, exec: async () => [[new Error('OOM command not allowed'), null]] };
      return failing as never;
    });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect((await metaHealth()).extraDexs.xyz).toMatchObject({
      lastSuccessMs: T0,
      lastError: 'builder dex xyz price write: 1 of 1 redis commands failed (OOM command not allowed)',
    });
  });

  async function expectPriceFailureThenSingleApply(inject: (w: InstanceType<typeof Worker>) => void, error: RegExp) {
    worker = await startWorker();
    const stored = await assetMap();
    hl.xyz[0].maxLeverage = 5;
    hl.xyz.push({ name: 'xyz:NEW', szDecimals: 2, maxLeverage: 3 });
    inject(worker);
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(await assetMap()).toEqual(stored);
    const failed = (await metaHealth()).extraDexs.xyz;
    expect(failed).toMatchObject({ lastSuccessMs: T0, ageMs: POLL_MS, lastErrorMs: T0 + POLL_MS });
    expect(failed.lastError).toMatch(error);
    const changed = () => log.warn.mock.calls.filter((call) => call[1] === 'Asset metadata changed');
    const listed = () => log.warn.mock.calls.filter((call) => call[1] === 'New asset listed');
    expect(changed()).toEqual([]);
    expect(listed()).toEqual([]);

    // The next clean poll applies both changes and logs each exactly once.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect((await getAssetMetadata(XYZ_BASE))?.maxLeverage).toBe(5);
    expect(await getAssetMetadata(XYZ_BASE + 2)).toEqual({ coin: 'xyz:NEW', szDecimals: 2, maxLeverage: 3, onlyIsolated: false });
    expect((await metaHealth()).extraDexs.xyz).toMatchObject({ lastSuccessMs: T0 + 2 * POLL_MS, ageMs: 0 });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(changed()).toEqual([
      [{ dex: 'xyz', coin: 'xyz:CL', field: 'maxLeverage', old: 20, new: 5 }, 'Asset metadata changed'],
    ]);
    expect(listed()).toEqual([[{ dex: 'xyz', coin: 'xyz:NEW', index: 2 }, 'New asset listed']]);
  }

  it('commits no asset map change when the price write fails; the next poll applies and logs it once', async () => {
    await expectPriceFailureThenSingleApply(() => {
      vi.spyOn(redisMock, 'pipeline').mockImplementationOnce(() => {
        const failing = { hset: () => failing, exec: async () => [[null, 1], [new Error('OOM command not allowed'), null]] };
        return failing as never;
      });
    }, /^builder dex xyz price write: 1 of 2 redis commands failed \(OOM command not allowed\)$/);
  });

  it('commits no asset map change when seedMids fails; the next poll applies and logs it once', async () => {
    await expectPriceFailureThenSingleApply((w) => {
      const updater = (w as unknown as { priceUpdater: { seedMids: (m: Record<string, string>) => Promise<void> } }).priceUpdater;
      vi.spyOn(updater, 'seedMids').mockRejectedValueOnce(new Error('mids write failed'));
    }, /^mids write failed$/);
  });

  // Each malformation targets the ctx of the LAST universe entry.
  const malformations: Array<[string, (ctxs: Array<Record<string, string>>) => unknown[], RegExp]> = [
    ['a short ctx array', (ctxs) => ctxs.slice(0, -1), /ctx array has \d+ entries for \d+ coins; nothing written/],
    ['an empty markPx', (ctxs) => { ctxs[ctxs.length - 1].markPx = ''; return ctxs; }, /markPx "" is not a finite decimal string/],
    ['a non-numeric oraclePx', (ctxs) => { ctxs[ctxs.length - 1].oraclePx = 'NaN'; return ctxs; },
      /oraclePx "NaN" is not a finite decimal string/],
  ];

  async function priceState(coin: string) {
    return {
      markPx: await redisMock.hget(KEYS.MARKET_CTX(coin), 'markPx'),
      oraclePx: await redisMock.hget(KEYS.MARKET_CTX(coin), 'oraclePx'),
      observedAt: await redisMock.hget(KEYS.MARKET_CTX(coin), 'observedAt'),
      mid: await redisMock.hget(KEYS.MARKET_MIDS, coin),
    };
  }
  const unchangedPrice = { markPx: '2', oraclePx: '2', observedAt: String(T0), mid: '2' };

  it.each(malformations)('fails an accepted-metadata xyz poll with %s and writes nothing', async (_label, mutate, error) => {
    worker = await startWorker();
    const stored = await assetMap();
    hl.xyz[1].maxLeverage = 5; // an otherwise acceptable metadata change
    hl.marks = { 'xyz:CL': '61', 'xyz:GOLD': '3' };
    hl.mutateXyzCtx = mutate;
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(await assetMap()).toEqual(stored);
    expect(await priceState('xyz:CL')).toEqual(unchangedPrice);
    expect(await priceState('xyz:GOLD')).toEqual(unchangedPrice);
    const xyz = (await metaHealth()).extraDexs.xyz;
    expect(xyz).toMatchObject({ lastSuccessMs: T0, ageMs: POLL_MS, lastErrorMs: T0 + POLL_MS });
    expect(xyz.lastError).toMatch(error);
    expect(log.warn).not.toHaveBeenCalledWith(expect.anything(), 'Asset metadata changed');
  });

  it.each(malformations)('on a refused xyz poll with %s writes only valid known coins', async (label, mutate) => {
    worker = await startWorker();
    const stored = await assetMap();
    // Refused: CL renamed at index 0 and CL moved to index 2. Known names
    // GOLD (index 1) and CL (index 2); the malformed ctx is CL's.
    hl.xyz = [{ ...hl.xyz[0], name: 'xyz:WTI' }, hl.xyz[1], hl.xyz[0]];
    hl.marks = { 'xyz:CL': '61', 'xyz:GOLD': '3', 'xyz:WTI': '70' };
    hl.mutateXyzCtx = mutate;
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(await assetMap()).toEqual(stored);
    expect(await redisMock.hgetall(KEYS.MARKET_CTX('xyz:WTI'))).toEqual({});
    expect(await priceState('xyz:CL')).toEqual(unchangedPrice);
    if (label === 'a short ctx array') {
      // A ctx array that does not match the universe cannot be paired: nothing written.
      expect(await priceState('xyz:GOLD')).toEqual(unchangedPrice);
    } else {
      expect(await priceState('xyz:GOLD')).toEqual({
        markPx: '3', oraclePx: '3', observedAt: String(T0 + POLL_MS), mid: '3',
      });
    }
    const xyz = (await metaHealth()).extraDexs.xyz;
    expect(xyz).toMatchObject({ lastSuccessMs: T0, lastErrorMs: T0 + POLL_MS });
    expect(xyz.lastError).toMatch(/xyz:CL moved from index 0 to 2/);
  });

  it('accepts a poll where a coin has midPx and premium null, storing them as before', async () => {
    worker = await startWorker();
    hl.xyz[1].maxLeverage = 5;
    hl.marks = { 'xyz:CL': '61', 'xyz:GOLD': '3' };
    hl.mutateXyzCtx = (ctxs) => {
      (ctxs[1] as Record<string, unknown>).midPx = null;
      (ctxs[1] as Record<string, unknown>).premium = null;
      return ctxs;
    };
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect((await getAssetMetadata(XYZ_BASE + 1))?.maxLeverage).toBe(5);
    expect((await metaHealth()).extraDexs.xyz).toMatchObject({ lastSuccessMs: T0 + POLL_MS, ageMs: 0, lastError: null });
    // Stored exactly as before this milestone: '' for the null fields, mid from markPx.
    expect(await redisMock.hgetall(KEYS.MARKET_CTX('xyz:GOLD'))).toEqual({
      markPx: '3', midPx: '', oraclePx: '3', funding: '0', openInterest: '1', prevDayPx: '1',
      dayNtlVlm: '1', premium: '', observedAt: String(T0 + POLL_MS), coin: 'xyz:GOLD',
    });
    expect(await redisMock.hget(KEYS.MARKET_MIDS, 'xyz:GOLD')).toBe('3');
    expect(await redisMock.hget(KEYS.MARKET_CTX('xyz:CL'), 'markPx')).toBe('61');
  });

  it.each([
    ['midPx', ''], ['midPx', 'abc'], ['premium', ''], ['premium', 'abc'],
  ])('fails an accepted poll whose %s is %j', async (field, value) => {
    worker = await startWorker();
    const stored = await assetMap();
    hl.xyz[1].maxLeverage = 5;
    hl.marks = { 'xyz:GOLD': '3' };
    hl.mutateXyzCtx = (ctxs) => { ctxs[1][field] = value; return ctxs; };
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(await assetMap()).toEqual(stored);
    expect(await priceState('xyz:GOLD')).toEqual(unchangedPrice);
    const xyz = (await metaHealth()).extraDexs.xyz;
    expect(xyz).toMatchObject({ lastSuccessMs: T0, lastErrorMs: T0 + POLL_MS });
    expect(xyz.lastError).toContain(`${field} ${JSON.stringify(value)} is neither null nor a finite decimal string`);
  });

  it.each(['midPx', 'premium'])('fails an accepted poll whose %s key is missing', async (field) => {
    worker = await startWorker();
    const stored = await assetMap();
    hl.xyz[1].maxLeverage = 5;
    hl.marks = { 'xyz:GOLD': '3' };
    hl.mutateXyzCtx = (ctxs) => { delete ctxs[1][field]; return ctxs; };
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(await assetMap()).toEqual(stored);
    expect(await priceState('xyz:GOLD')).toEqual(unchangedPrice);
    const xyz = (await metaHealth()).extraDexs.xyz;
    expect(xyz).toMatchObject({ lastSuccessMs: T0, lastErrorMs: T0 + POLL_MS });
    expect(xyz.lastError).toBe(`builder dex xyz ctx for xyz:GOLD: ${field} is missing; nothing written`);
  });

  it.each(['midPx', 'premium'])('on a refused poll skips only the coin whose %s key is missing', async (field) => {
    worker = await startWorker();
    const stored = await assetMap();
    // Refused (CL renamed at 0, CL moved to 2); GOLD's ctx lacks the key.
    hl.xyz = [{ ...hl.xyz[0], name: 'xyz:WTI' }, hl.xyz[1], hl.xyz[0]];
    hl.marks = { 'xyz:CL': '61', 'xyz:GOLD': '3' };
    hl.mutateXyzCtx = (ctxs) => { delete ctxs[1][field]; return ctxs; };
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(await assetMap()).toEqual(stored);
    expect(await priceState('xyz:GOLD')).toEqual(unchangedPrice);
    expect(await priceState('xyz:CL')).toEqual({
      markPx: '61', oraclePx: '61', observedAt: String(T0 + POLL_MS), mid: '61',
    });
    expect((await metaHealth()).extraDexs.xyz).toMatchObject({ lastSuccessMs: T0, lastErrorMs: T0 + POLL_MS });
  });

  it('refuses an xyz poll when the stored registry is lost, writing nothing', async () => {
    worker = await startWorker();
    await redisMock.del(KEYS.MARKET_ASSET_MAP);
    hl.xyz.reverse(); // a reordered payload that would otherwise be "accepted" as new
    hl.marks = { 'xyz:CL': '61', 'xyz:GOLD': '3' };
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(await assetMap()).toEqual({});
    expect(await priceState('xyz:CL')).toEqual(unchangedPrice);
    expect(await priceState('xyz:GOLD')).toEqual(unchangedPrice);
    const xyz = (await metaHealth()).extraDexs.xyz;
    expect(xyz).toMatchObject({ lastSuccessMs: T0, ageMs: POLL_MS, lastErrorMs: T0 + POLL_MS });
    expect(xyz.lastError).toBe('builder dex xyz has no stored asset map entries; refusing to refresh; a restart reseeds it');
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ dex: 'xyz' }), 'Asset metadata baseline missing; refresh refused; a restart reseeds it');
    expect(log.warn).not.toHaveBeenCalledWith(expect.anything(), 'New asset listed');
  });

  it('refuses an xyz poll when the stored range is incomplete, writing nothing', async () => {
    worker = await startWorker();
    const gold = await redisMock.hget(KEYS.MARKET_ASSET_MAP, String(XYZ_BASE + 1));
    await redisMock.del(KEYS.MARKET_ASSET_MAP);
    await redisMock.hset(KEYS.MARKET_ASSET_MAP, String(XYZ_BASE + 1), gold!);
    hl.marks = { 'xyz:CL': '61', 'xyz:GOLD': '3' };
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(Object.keys(await assetMap())).toEqual([String(XYZ_BASE + 1)]);
    expect(await priceState('xyz:GOLD')).toEqual(unchangedPrice);
    expect((await metaHealth()).extraDexs.xyz.lastError)
      .toBe('builder dex xyz stored asset map range is incomplete (index 0 missing); refusing to refresh; a restart reseeds it');
  });

  it('refuses a main-dex refresh when market:meta is missing, writing nothing', async () => {
    worker = await startWorker();
    await redisMock.del(KEYS.MARKET_META);
    hl.main.reverse();
    await vi.advanceTimersByTimeAsync(REFRESH_MS);

    expect(await redisMock.get(KEYS.MARKET_META)).toBeNull();
    const main = (await metaHealth()).main;
    expect(main).toMatchObject({ lastSuccessMs: T0, ageMs: REFRESH_MS, lastErrorMs: T0 + REFRESH_MS });
    expect(main.lastError).toBe('stored main-dex meta is missing or malformed; refusing to refresh; a restart reseeds it');
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ dex: 'main' }), 'Asset metadata baseline missing; refresh refused; a restart reseeds it');
  });

  it('refuses an xyz poll against a truncated stored range, writing nothing', async () => {
    worker = await startWorker();
    const cl = await redisMock.hget(KEYS.MARKET_ASSET_MAP, String(XYZ_BASE));
    await redisMock.del(KEYS.MARKET_ASSET_MAP);
    await redisMock.hset(KEYS.MARKET_ASSET_MAP, String(XYZ_BASE), cl!); // last entry (GOLD) lost
    hl.xyz[1].name = 'xyz:SILVER'; // would otherwise pass as an appended listing
    hl.marks = { 'xyz:CL': '61', 'xyz:SILVER': '9' };
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(Object.keys(await assetMap())).toEqual([String(XYZ_BASE)]);
    expect(await priceState('xyz:CL')).toEqual(unchangedPrice);
    expect(await redisMock.hgetall(KEYS.MARKET_CTX('xyz:SILVER'))).toEqual({});
    const xyz = (await metaHealth()).extraDexs.xyz;
    expect(xyz).toMatchObject({ lastSuccessMs: T0, ageMs: POLL_MS, lastErrorMs: T0 + POLL_MS });
    expect(xyz.lastError).toBe('builder dex xyz stored asset map has 1 entries, fewer than the 2 of the last '
      + 'successful refresh; refusing to refresh; a restart reseeds it');
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ dex: 'xyz' }), 'Asset metadata baseline missing; refresh refused; a restart reseeds it');
    expect(log.warn).not.toHaveBeenCalledWith(expect.anything(), 'New asset listed');
  });

  it('refuses a main-dex refresh against a truncated market:meta, writing nothing', async () => {
    worker = await startWorker();
    const truncated = JSON.stringify({ universe: hl.main.slice(0, 2) });
    await redisMock.set(KEYS.MARKET_META, truncated); // last coin (XPL) lost
    hl.main[2].name = 'NEWX';
    await vi.advanceTimersByTimeAsync(REFRESH_MS);

    expect(await redisMock.get(KEYS.MARKET_META)).toBe(truncated);
    const main = (await metaHealth()).main;
    expect(main).toMatchObject({ lastSuccessMs: T0, ageMs: REFRESH_MS, lastErrorMs: T0 + REFRESH_MS });
    expect(main.lastError).toBe('stored main-dex meta has 2 entries, fewer than the 3 of the last '
      + 'successful refresh; refusing to refresh; a restart reseeds it');
    expect(log.warn).not.toHaveBeenCalledWith(expect.anything(), 'New asset listed');
  });

  it('refuses a builder-qualified name appended on the main dex', async () => {
    worker = await startWorker();
    const stored = await redisMock.get(KEYS.MARKET_META);
    hl.main.push({ name: 'xyz:CL', szDecimals: 3, maxLeverage: 20 });
    await vi.advanceTimersByTimeAsync(REFRESH_MS);

    expect(await redisMock.get(KEYS.MARKET_META)).toBe(stored);
    const main = (await metaHealth()).main;
    expect(main).toMatchObject({ lastSuccessMs: T0, ageMs: REFRESH_MS, lastErrorMs: T0 + REFRESH_MS });
    expect(main.lastError).toBe('meta universe entry 3 (xyz:CL) is a builder-qualified name; it belongs only to a builder registry');
    expect(log.warn).not.toHaveBeenCalledWith(expect.anything(), 'New asset listed');
  });

  it.each([
    ['null', null], ['a number', 7], ['an array', ['BTC']], ['wrong field types', { name: 'BTC', szDecimals: '5', maxLeverage: 40 }],
  ])('refuses a main-dex refresh whose stored universe entry is %s', async (_label, bad) => {
    worker = await startWorker();
    const corrupt = JSON.stringify({ universe: [bad, ...hl.main.slice(1)] });
    await redisMock.set(KEYS.MARKET_META, corrupt);
    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    expect(await redisMock.get(KEYS.MARKET_META)).toBe(corrupt);
    const main = (await metaHealth()).main;
    expect(main).toMatchObject({ lastSuccessMs: T0 });
    expect(main.lastError).toMatch(/^stored main-dex meta entry 0 .*a restart reseeds it$/);
  });

  it.each([['null', 'null'], ['a JSON number', '42'], ['an array', '[]']])(
    'refuses a main-dex refresh whose stored market:meta is %s', async (_label, raw) => {
      worker = await startWorker();
      await redisMock.set(KEYS.MARKET_META, raw);
      await vi.advanceTimersByTimeAsync(REFRESH_MS);
      expect(await redisMock.get(KEYS.MARKET_META)).toBe(raw);
      expect((await metaHealth()).main.lastError)
        .toBe('stored main-dex meta is missing or malformed; refusing to refresh; a restart reseeds it');
    });

  it('fails an xyz poll whose metaAndAssetCtxs is not a [meta, ctxs] pair, writing nothing', async () => {
    worker = await startWorker();
    const stored = await assetMap();
    vi.mocked(globalThis.fetch).mockImplementation(((url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body)) as { type: string; dex?: string };
      if (body.type === 'metaAndAssetCtxs' && body.dex === 'xyz') return Promise.resolve(jsonResponse({ universe: hl.xyz }));
      return fakeHl(url, init);
    }) as typeof fetch);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await assetMap()).toEqual(stored);
    expect(await priceState('xyz:CL')).toEqual(unchangedPrice);
    expect((await metaHealth()).extraDexs.xyz).toMatchObject({
      lastSuccessMs: T0, lastError: 'builder dex xyz metaAndAssetCtxs is not a [meta, ctxs] pair; nothing written',
    });
  });

  it('refuses an order on an asset with a corrupt stored entry instead of failing the request', async () => {
    worker = await startWorker();
    await redisMock.hset(KEYS.MARKET_ASSET_MAP, String(XYZ_BASE + 1), '{not json');
    await redisMock.hset(KEYS.MARKET_ASSET_MAP, String(XYZ_BASE + 2), 'null');
    await redisMock.hset(KEYS.MARKET_ASSET_MAP, String(XYZ_BASE + 3), '{"coin":5}');
    expect(await order(XYZ_BASE + 1)).toEqual({
      code: 503, body: { status: 'err', response: `asset ${XYZ_BASE + 1} has unreadable stored metadata; order refused` },
    });
    expect((await order(XYZ_BASE + 2)).body.status).toBe('ok'); // null metadata: left to the engine as unknown asset
    expect(await order(XYZ_BASE + 3)).toEqual({
      code: 503, body: { status: 'err', response: `asset ${XYZ_BASE + 3} has malformed stored metadata; order refused` },
    });
    expect((await order(XYZ_BASE)).body.status).toBe('ok');
  });

  it('refuses a main-dex refresh when market:meta is unparseable', async () => {
    worker = await startWorker();
    await redisMock.set(KEYS.MARKET_META, '{not json');
    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    expect(await redisMock.get(KEYS.MARKET_META)).toBe('{not json');
    expect((await metaHealth()).main).toMatchObject({ lastSuccessMs: T0 });
  });

  it('writes nothing for xyz on an HTTP failure', async () => {
    worker = await startWorker();
    hl.failXyz = true;
    hl.marks = { 'xyz:CL': '61' };
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await redisMock.hget(KEYS.MARKET_CTX('xyz:CL'), 'markPx')).toBe('2');
    expect(await redisMock.hget(KEYS.MARKET_CTX('xyz:CL'), 'observedAt')).toBe(String(T0));
  });

  it('refuses orders on a builder dex whose poll keeps failing, until a poll succeeds', async () => {
    worker = await startWorker();
    hl.failXyz = true;
    await vi.advanceTimersByTimeAsync(MAX_AGE_MS);
    expect((await order(XYZ_BASE + 1)).body.status).toBe('ok');
    vi.setSystemTime(T0 + MAX_AGE_MS + 1);
    const refused = await order(XYZ_BASE + 1);
    expect(refused.code).toBe(503);
    expect(refused.body.response).toMatch(
      /^asset metadata for dex xyz is stale: last successful refresh 3600001 ms ago \(limit 3600000 ms\); last error: upstream HL metaAndAssetCtxs answered HTTP 502; order refused$/,
    );
    expect((await order(0)).body.status).toBe('ok');

    hl.failXyz = false;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect((await order(XYZ_BASE + 1)).body.status).toBe('ok');
  });
});

describe('planMetaUpdate payload validation', () => {
  const stored = new Map([[0, { coin: 'BTC', szDecimals: 5, maxLeverage: 40 }]]);
  const btc = { name: 'BTC', szDecimals: 5, maxLeverage: 40 };

  it.each([
    ['no universe', {}],
    ['an empty universe', { universe: [] }],
    ['a duplicate name', { universe: [btc, { ...btc }] }],
    ['an empty name', { universe: [btc, { name: '', szDecimals: 0, maxLeverage: 3 }] }],
    ['a zero maxLeverage', { universe: [{ ...btc, maxLeverage: 0 }] }],
    ['a fractional maxLeverage', { universe: [{ ...btc, maxLeverage: 2.5 }] }],
    ['a string maxLeverage', { universe: [{ ...btc, maxLeverage: '40' }] }],
    ['a fractional szDecimals', { universe: [{ ...btc, szDecimals: 1.5 }] }],
    ['a missing szDecimals', { universe: [{ name: 'BTC', maxLeverage: 40 }] }],
    ['a null entry', { universe: [null] }],
    ['a number entry', { universe: [5] }],
    ['an array entry', { universe: [[btc]] }],
    ['a string onlyIsolated', { universe: [{ ...btc, onlyIsolated: 'yes' }] }],
    ['an array payload', [btc]],
    ['a null payload', null],
  ])('refuses %s', (_label, payload) => {
    expect(() => planMetaUpdate(stored, payload)).toThrow(MetaRefreshRefusal);
  });

  it('refuses a builder-dex name that is only the prefix, and a qualified main-dex name', () => {
    expect(() => planMetaUpdate(new Map(), { universe: [{ name: 'xyz:', szDecimals: 3, maxLeverage: 20 }] },
      { namePrefix: 'xyz:' })).toThrow(/lacks the xyz: prefix/);
    expect(() => planMetaUpdate(stored, { universe: [btc, { name: 'abc:X', szDecimals: 0, maxLeverage: 3 }] },
      { unqualifiedNames: true })).toThrow(/builder-qualified name/);
  });

  it('refuses a builder-dex name without the dex prefix', () => {
    expect(() => planMetaUpdate(new Map(), { universe: [{ name: 'CL', szDecimals: 3, maxLeverage: 20 }] },
      { namePrefix: 'xyz:' })).toThrow(/lacks the xyz: prefix/);
  });
});
