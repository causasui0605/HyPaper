# HYPAPER-META-REFRESH — the stored asset metadata follows the venue

- status: implemented, review NOT approved (2026-12-19; codex reviewed 8 cycles, each returned revise; by dylan's
  decision after cycle 7 the cycle-8 findings are recorded below as known issues and not fixed; build clean, 477 tests)
- known issues (codex cycle 8, all need Redis state HyPaper does not write itself):
  1. src/engine/asset.ts order guard: a builder-qualified name (e.g. xyz:CL) stored inside market:meta on a main-dex
     wire is accepted while main is fresh and xyz is stale.
  2. src/worker/index.ts main-dex refresh: no upper bound on the universe length; an appended listing at index
     >= BUILDER_DEX_ASSET_BASE (100000) would be accepted.
  3. src/worker/index.ts builder baseline read: an out-of-range stored record is parsed and validated before it is
     skipped; a deeply nested invalid value can make the diagnostic's JSON.stringify throw and fail every builder dex.
- found: on the AWS host the app ran from 2026-10-19 to 2026-12-19 without a restart. HL cut the main-dex `maxLeverage` of
  FARTCOIN and XPL from 10 to 5 in that time, and listed one new coin (235 against 234 stored). HyPaper's stored copy kept
  the old values. Every new position got `maxLeverage` 10, because `getAssetMetadata` reads it from `market:meta`.
  `/info meta` is proxied live and returned 5. A client that compares the two (the TI_ZS1 paper margin monitor)
  saw a cross-leg maintenance divergence of 348.61 USD and HALTed twice (2026-12-18 09:28Z and 17:27Z). A restart of
  `hypaper-app-1` on 2026-12-19 14:35Z reseeded the copy; stored and live were then identical on the main dex and on xyz.
- cause: `src/worker/index.ts` writes `market:meta` (`seedMarketData`) and the builder-dex `market:assetmap`
  (`seedExtraDex`) only once, at worker start. Nothing refreshes them.

## Acceptance

1. **Periodic refresh.** Every `META_REFRESH_MS` (config, default 600000), the worker re-reads main-dex `meta` and
   each configured extra dex's `meta`. It rewrites `market:meta` and that dex's `market:assetmap` entries only when the
   new value is valid. Valid means: a non-empty universe with unique names, a positive safe-integer
   `maxLeverage` and an integer `szDecimals` for every entry, and every coin that is already stored at the same index
   with the same name. A changed `maxLeverage` or `szDecimals` is logged per coin (coin, old, new). A new
   listing appended at the end is accepted and logged. A coin missing, renamed or moved to another index is refused:
   no metadata is written for that dex (`market:meta` / that dex's `market:assetmap` stay as stored), and an error is
   logged. Clarified 2026-12-19 after review cycle 1: "nothing is written" means the stored metadata. On a builder dex
   the same poll's prices (mark, oracle, mids, funding inputs) are still written for names already stored, each paired
   with its own name in that payload, so a refused metadata change does not freeze the dex's prices; an HTTP failure
   writes nothing. Clarified 2026-12-19 after review cycle 3: a builder-dex price context is valid when markPx,
   oraclePx, funding, openInterest, prevDayPx and dayNtlVlm are non-empty decimal strings; midPx and premium may be
   null (HL sends null for a market with an empty book: 25 of 158 xyz markets on 2026-12-19) and are then stored as
   before this milestone. The wire asset index of an existing coin must never change
   under open positions.
2. **Fail closed.** A refresh that fails (HTTP error, timeout, invalid payload, refused change) leaves the stored copy
   untouched and records the failure. After `META_MAX_AGE_MS` (default 3600000) without a successful refresh of a dex,
   order placement on that dex is refused with a clear error. Reads go on. The health endpoint shows the age of the
   last successful refresh and the last error per dex, next to the per-feed ages of HYPAPER-WS-WATCHDOG.
3. **Positions follow.** After a successful refresh, `clearinghouseState` reports a position's `maxLeverage` and its
   maintenance from the refreshed value, so stored and proxied `meta` agree within one refresh interval.
4. **Tests.**
   - A fake HL `/info` whose `maxLeverage` changes from 10 to 5 between refreshes is reflected in `getAssetMetadata`
     and in `clearinghouseState` after one interval.
   - A payload with a renamed or removed coin leaves the store unchanged and logs an error.
   - A run of failures longer than `META_MAX_AGE_MS` makes order placement on that dex refuse, and a later success
     clears the refusal.
   - An appended listing is accepted.
   - The startup seed is unchanged.
5. **Docs.** The README or the ops doc names the two new config keys and the health fields.

- allowed_paths: src/worker/index.ts, src/engine/asset.ts, src/config.ts, the order-placement guard where orders are
  accepted (src/api/routes/exchange* or the engine entry it calls), the health route, tests/**, README.md / docs/**.
- out of scope:
  - margin or valuation formulas;
  - order matching;
  - the WebSocket client;
  - any change to how `/info meta` is proxied;
  - alerting into Slack.
- deploy: a new image tag, swapped on the host in a HyPaper restart window (never 15:30–15:52 ET, never :15–:30, never
  mid-pair), after telling TI_Z*, TI_EOI* and revt. LI_REVT pairs bind the image digest, so revt must agree to the new image.
