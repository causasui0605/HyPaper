import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FundingHistoryRedis, UserFundingDelta } from '../engine/funding-history.js';
import { KEYS } from '../store/keys.js';
import { pnlFundingEventSchema } from '../types/pnl.js';

vi.mock('../store/redis.js', () => ({ redis: {} }));
vi.mock('../config.js', () => ({ config: { LOG_LEVEL: 'silent' } }));
vi.mock('../worker/funding-worker.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../worker/funding-worker.js')>();
  return { ...actual, pnlFundingCorrectionId: vi.fn(actual.pnlFundingCorrectionId) };
});

const { pnlFundingCorrectionId, pnlFundingEventId } = await import('../worker/funding-worker.js');
const { getUserFunding } = await import('../engine/funding-history.js');

// Compile-time check: the real client is a FundingHistoryRedis without a cast.
const asFundingRedis = (client: Redis): FundingHistoryRedis => client;
void asFundingRedis;

const USER = '0xhistory';
const COINS = ['BTC', 'ETH', 'SOL'];
const FIRST_TIME = 1_800_000_000_000;
const HOUR = 3_600_000;

const eventKey = (id: string) => KEYS.PNL_FUNDING_EVENT(USER, id);
const correctionKey = (id: string) => KEYS.PNL_FUNDING_CORRECTION(USER, id);
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const nextMacrotask = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/** Canonical decimal text of an integer count of 0.0001 units. */
function fromUnits(units: number): string {
  const digits = Math.abs(units).toString().padStart(5, '0');
  const fraction = digits.slice(-4).replace(/0+$/, '');
  return `${units < 0 ? '-' : ''}${digits.slice(0, -4)}${fraction && `.${fraction}`}`;
}

/** Counts calls; a reply arrives in its own macrotask, as from a socket. */
class FakeRedis implements FundingHistoryRedis {
  eventIds: string[] = [];
  correctionIds: string[] = [];
  records = new Map<string, string>();
  mgetSizes: number[] = [];
  getCalls = 0;
  onAsk = () => {};
  onReply = () => {};
  reply = (records: Array<string | null>) => records;

  async lrange(key: string): Promise<string[]> {
    if (key === KEYS.PNL_FUNDING_EVENTS(USER)) return [...this.eventIds];
    if (key === KEYS.PNL_FUNDING_CORRECTIONS(USER)) return [...this.correctionIds];
    throw new Error(`unexpected list ${key}`);
  }

  async get(key: string): Promise<string | null> {
    this.getCalls += 1;
    return this.records.get(key) ?? null;
  }

  async mget(keys: string[]): Promise<Array<string | null>> {
    this.mgetSizes.push(keys.length);
    this.onAsk();
    await nextMacrotask();
    this.onReply();
    return this.reply(keys.map((key) => this.records.get(key) ?? null));
  }

  patch(key: string, fields: Record<string, unknown>): void {
    this.records.set(key, JSON.stringify({ ...JSON.parse(this.records.get(key)!), ...fields }));
  }
}

/**
 * `count` events and corrections for the first `corrected` of them. The expected
 * rows are built in answer order (time, then coin); the ledger holds the events
 * in a different order.
 */
function buildLedger(count: number, corrected = 0) {
  const redis = new FakeRedis();
  const expected: UserFundingDelta[] = [];
  const eventIds: string[] = [];
  const balances = {
    accountBalanceBefore: '0', accountBalanceAfter: '0',
    cumFundingBefore: '0', cumFundingAfter: '0',
    cumFundingSinceOpenBefore: '0', cumFundingSinceOpenAfter: '0',
    cumFundingSinceChangeBefore: '0', cumFundingSinceChangeAfter: '0',
  };
  for (let row = 0; row < count; row += 1) {
    const asset = row % COINS.length;
    const fundingTime = FIRST_TIME + Math.floor(row / COINS.length) * HOUR;
    const szi = row % 2 === 0 ? row + 1 : -(row + 1);
    const oraclePx = 100 + row;
    const units = szi * oraclePx * 3;
    const eventId = pnlFundingEventId(USER, asset, fundingTime);
    const common = {
      paper: true, asset, coin: COINS[asset], fundingTime, appliedAt: fundingTime + 1,
      szi: `${szi}`, ...balances,
    };
    const raw = JSON.stringify({
      ...common,
      schema: 'hypaper_pnl_funding_event_v2',
      kind: 'pnl_funding_event',
      eventId,
      oraclePx: `${oraclePx}`,
      fundingRate: '0.0003',
      fundingCharge: fromUnits(units),
      source: { kind: 'live_market_context' },
    });
    eventIds.push(eventId);
    redis.records.set(eventKey(eventId), raw);

    let hash = eventId;
    let fundingRate = '0.0003';
    let effectiveUnits = units;
    if (row < corrected) {
      hash = pnlFundingCorrectionId(USER, asset, fundingTime, eventId);
      fundingRate = '0.0007';
      effectiveUnits = szi * (oraclePx + 1) * 7;
      redis.correctionIds.push(hash);
      redis.records.set(correctionKey(hash), JSON.stringify({
        ...common,
        schema: 'hypaper_pnl_funding_correction_v1',
        kind: 'pnl_funding_correction',
        correctionId: hash,
        originalEventId: eventId,
        originalFundingCharge: fromUnits(units),
        correctedOraclePx: `${oraclePx + 1}`,
        correctedFundingRate: fundingRate,
        correctedFundingCharge: fromUnits(effectiveUnits),
        fundingChargeDelta: fromUnits(effectiveUnits - units),
        source: {
          kind: 'verified_correction',
          originalEventSha256: sha256(raw),
          oracleSourceSha256: 'a'.repeat(64),
          fundingSourceSha256: 'b'.repeat(64),
        },
      }));
    }
    expected.push({
      time: fundingTime,
      hash,
      delta: {
        type: 'funding', coin: COINS[asset], usdc: fromUnits(-effectiveUnits),
        szi: `${szi}`, fundingRate,
      },
    });
  }
  // 7 shares no factor with the counts used here, so this is a permutation.
  redis.eventIds = eventIds.map((_, index) => eventIds[(index * 7) % count]);
  return { redis, expected };
}

const read = (redis: FakeRedis, start = 0, end?: number) => getUserFunding(USER, start, end, redis);

afterEach(() => {
  vi.mocked(pnlFundingCorrectionId).mockReset();
});

describe('getUserFunding batched reads', () => {
  it.each([
    [0, []],
    [1, [1]],
    [500, [500]],
    [501, [500, 1]],
    [1201, [500, 500, 201]],
  ])('returns every row of %i events in batches %j', async (count, sizes) => {
    const { redis, expected } = buildLedger(count);

    const rows = await read(redis);

    expect(rows).toHaveLength(count);
    expect(rows).toEqual(expected);
    expect(redis.mgetSizes).toEqual(sizes);
    expect(redis.getCalls).toBe(0);
  });

  it('applies the inclusive window after reading the whole ledger', async () => {
    const { redis, expected } = buildLedger(1201);

    await expect(read(redis, FIRST_TIME + 100 * HOUR, FIRST_TIME + 299 * HOUR))
      .resolves.toEqual(expected.slice(300, 900));
    expect(redis.mgetSizes).toEqual([500, 500, 201]);
  });

  it('applies corrections read in a later batch', async () => {
    const { redis, expected } = buildLedger(1201, 501);

    await expect(read(redis)).resolves.toEqual(expected);
    expect(redis.mgetSizes).toEqual([500, 500, 201, 500, 1]);
    expect(redis.getCalls).toBe(0);
  });

  it('lets another queued task run between two batches', async () => {
    const { redis, expected } = buildLedger(1201);
    const order: string[] = [];
    redis.onAsk = () => { order.push('ask'); };
    redis.onReply = () => {
      order.push('reply');
      if (order.length === 2) setImmediate(() => { order.push('other task'); });
    };

    await expect(read(redis)).resolves.toEqual(expected);
    expect(order).toEqual(['ask', 'reply', 'ask', 'other task', 'reply', 'ask', 'reply']);
  });

  it.each([
    ['short', (records: Array<string | null>) => records.slice(1), 499],
    ['long', (records: Array<string | null>) => [...records, null], 501],
  ])('refuses a %s reply', async (_label, reply, length) => {
    const { redis } = buildLedger(501);
    redis.reply = reply;

    await expect(read(redis)).rejects.toThrow(
      new Error(`funding MGET returned ${length} records for 500 keys`),
    );
  });
});

describe('getUserFunding refusals in a later batch', () => {
  const LATE_EVENT = 700;
  const LATE_CORRECTION = 500;

  it('refuses duplicate event ids', async () => {
    const { redis } = buildLedger(1201);
    redis.eventIds[LATE_EVENT] = redis.eventIds[0];

    await expect(read(redis)).rejects.toThrow(
      new Error('funding ledger contains duplicate event ids'),
    );
  });

  it('refuses a missing event', async () => {
    const { redis } = buildLedger(1201);
    const id = redis.eventIds[LATE_EVENT];
    redis.records.delete(eventKey(id));

    await expect(read(redis)).rejects.toThrow(new Error(`funding event ${id} is missing`));
  });

  it('refuses an event that fails the schema', async () => {
    const { redis } = buildLedger(1201);
    const key = eventKey(redis.eventIds[LATE_EVENT]);
    redis.patch(key, { paper: false });
    const { error } = pnlFundingEventSchema.safeParse(JSON.parse(redis.records.get(key)!));

    await expect(read(redis)).rejects.toMatchObject({ name: 'ZodError', message: error!.message });
  });

  it('refuses an event identity conflict', async () => {
    const { redis } = buildLedger(1201);
    const id = redis.eventIds[LATE_EVENT];
    redis.patch(eventKey(id), { asset: 9 });

    await expect(read(redis)).rejects.toThrow(new Error(`funding event ${id} identity conflicts`));
  });

  it('refuses an event charge conflict', async () => {
    const { redis } = buildLedger(1201);
    const id = redis.eventIds[LATE_EVENT];
    redis.patch(eventKey(id), { fundingCharge: '1' });

    await expect(read(redis)).rejects.toThrow(new Error(`funding event ${id} charge conflicts`));
  });

  it('refuses an invalid event outside the window', async () => {
    const { redis, expected } = buildLedger(1201);
    const id = redis.eventIds[LATE_EVENT];
    const { fundingTime } = JSON.parse(redis.records.get(eventKey(id))!);
    expect(fundingTime).toBeGreaterThan(FIRST_TIME);
    await expect(read(redis, FIRST_TIME, FIRST_TIME)).resolves.toEqual(expected.slice(0, 3));

    redis.patch(eventKey(id), { fundingCharge: '1' });

    await expect(read(redis, FIRST_TIME, FIRST_TIME)).rejects.toThrow(
      new Error(`funding event ${id} charge conflicts`),
    );
  });

  it.each([
    ['a charge conflict before a missing event', 705, 710, 'charge conflicts'],
    ['a missing event before a charge conflict', 710, 705, 'is missing'],
    ['a charge conflict a batch before a missing event', 705, 1100, 'charge conflicts'],
  ])('reports %s', async (_label, conflictAt, missingAt, message) => {
    const { redis } = buildLedger(1201);
    redis.patch(eventKey(redis.eventIds[conflictAt]), { fundingCharge: '1' });
    redis.records.delete(eventKey(redis.eventIds[missingAt]));
    const first = redis.eventIds[Math.min(conflictAt, missingAt)];

    await expect(read(redis)).rejects.toThrow(new Error(`funding event ${first} ${message}`));
  });

  it('reports an event defect before any correction is read', async () => {
    const { redis } = buildLedger(1201, 501);
    const id = redis.eventIds[1200];
    redis.records.delete(eventKey(id));
    redis.records.delete(correctionKey(redis.correctionIds[0]));

    await expect(read(redis)).rejects.toThrow(new Error(`funding event ${id} is missing`));
    expect(redis.mgetSizes).toEqual([500, 500, 201]);
  });

  it('refuses duplicate correction ids', async () => {
    const { redis } = buildLedger(501, 501);
    redis.correctionIds[LATE_CORRECTION] = redis.correctionIds[0];

    await expect(read(redis)).rejects.toThrow(
      new Error('funding correction ledger contains duplicate ids'),
    );
  });

  it('refuses a missing correction', async () => {
    const { redis } = buildLedger(501, 501);
    const id = redis.correctionIds[LATE_CORRECTION];
    redis.records.delete(correctionKey(id));

    await expect(read(redis)).rejects.toThrow(new Error(`funding correction ${id} is missing`));
  });

  it('refuses a correction not bound to the original event bytes', async () => {
    const { redis } = buildLedger(501, 501);
    const id = redis.correctionIds[LATE_CORRECTION];
    const { originalEventId } = JSON.parse(redis.records.get(correctionKey(id))!);
    redis.records.set(
      eventKey(originalEventId), `${redis.records.get(eventKey(originalEventId))!} `,
    );

    await expect(read(redis)).rejects.toThrow(
      new Error(`funding correction ${id} identity conflicts`),
    );
  });

  it('refuses a correction arithmetic conflict', async () => {
    const { redis } = buildLedger(501, 501);
    const id = redis.correctionIds[LATE_CORRECTION];
    redis.patch(correctionKey(id), { fundingChargeDelta: '1' });

    await expect(read(redis)).rejects.toThrow(
      new Error(`funding correction ${id} arithmetic conflicts`),
    );
  });

  it('refuses multiple corrections of one event', async () => {
    const { redis } = buildLedger(501, 500);
    const firstId = redis.correctionIds[0];
    const secondId = `hpfc${'0'.repeat(64)}`;
    const first = JSON.parse(redis.records.get(correctionKey(firstId))!);
    redis.correctionIds.push(secondId);
    redis.records.set(correctionKey(secondId), JSON.stringify({ ...first, correctionId: secondId }));
    // The id is a hash of the original event, so two valid ids for one event need a stubbed hash.
    const validIds = [...redis.correctionIds];
    vi.mocked(pnlFundingCorrectionId).mockImplementation(() => validIds.shift()!);

    await expect(read(redis)).rejects.toThrow(
      new Error(`funding event ${first.originalEventId} has multiple corrections`),
    );
  });
});
