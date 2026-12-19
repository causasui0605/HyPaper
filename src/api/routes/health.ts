import { Hono } from 'hono';
import { redis } from '../../store/redis.js';
import { config, extraDexList } from '../../config.js';
import { FEED_LAST_UPDATE_KEY, expectedFeedFamilies } from '../../worker/price-updater.js';
import { MAIN_DEX, getMetaRefreshRecord } from '../../engine/asset.js';

export interface MetaRefreshHealth {
  lastSuccessMs: number | null;
  ageMs: number | null;
  stale: boolean;
  lastErrorMs: number | null;
  lastError: string | null;
}

export interface FeedHealth {
  lastUpdateMs: number | null;
  ageMs: number | null;
  stale: boolean;
}

/**
 * Read-only WS feed freshness for the families the CURRENT config expects.
 * Every expected family is listed even if it has never updated (lastUpdateMs
 * null, stale). A family is stale when its last WS update is older than
 * WS_SILENCE_MS. Any stale expected family answers 503. Stored fields for
 * families no longer expected (e.g. a dex removed from EXTRA_DEXS) are listed
 * under `unexpected` and never affect `status`.
 *
 * `meta` lists, per configured dex (main dex plus each EXTRA_DEXS entry), the
 * age of the last successful asset-metadata refresh and the last refresh
 * error. A dex is stale when it has no success or its age exceeds
 * META_MAX_AGE_MS; order placement on it is then refused. `meta` is
 * informational and does not change `status` or the HTTP code.
 */
export const healthRouter = new Hono();

healthRouter.get('/feeds', async (c) => {
  const now = Date.now();
  const staleAfterMs = config.WS_SILENCE_MS;
  const stored = await redis.hgetall(FEED_LAST_UPDATE_KEY) as Record<string, string>;
  const expected = expectedFeedFamilies(extraDexList(config.EXTRA_DEXS));
  const describe = (raw: string | undefined): FeedHealth => {
    const lastUpdateMs = raw !== undefined && /^[0-9]+$/.test(raw) ? Number(raw) : null;
    const ageMs = lastUpdateMs === null ? null : now - lastUpdateMs;
    return { lastUpdateMs, ageMs, stale: ageMs === null || ageMs > staleAfterMs };
  };

  const feeds: Record<string, FeedHealth> = {};
  for (const family of expected) feeds[family] = describe(stored[family]);
  const unexpected: Record<string, FeedHealth> = {};
  for (const family of Object.keys(stored)) {
    if (!expected.includes(family)) unexpected[family] = describe(stored[family]);
  }

  const metaMaxAgeMs = config.META_MAX_AGE_MS;
  const describeMeta = (dex: string): MetaRefreshHealth => {
    const record = getMetaRefreshRecord(dex);
    const lastSuccessMs = record?.lastSuccessMs ?? null;
    const ageMs = lastSuccessMs === null ? null : now - lastSuccessMs;
    return {
      lastSuccessMs,
      ageMs,
      stale: ageMs === null || ageMs > metaMaxAgeMs,
      lastErrorMs: record?.lastErrorMs ?? null,
      lastError: record?.lastError ?? null,
    };
  };
  const extraDexs: Record<string, MetaRefreshHealth> = {};
  for (const dex of extraDexList(config.EXTRA_DEXS)) extraDexs[dex] = describeMeta(dex);
  const meta = { maxAgeMs: metaMaxAgeMs, main: describeMeta(MAIN_DEX), extraDexs };

  const anyStale = Object.values(feeds).some((feed) => feed.stale);
  return c.json(
    { status: anyStale ? 'stale' : 'ok', time: now, staleAfterMs, feeds, unexpected, meta },
    anyStale ? 503 : 200,
  );
});
