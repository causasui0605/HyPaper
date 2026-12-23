# HYPAPER-FUNDING-READ — userFunding reads the funding ledger in batches

- status: implemented+reviewed 2026-12-23 (codex cycle 1 approve 5/5, no findings, patch 85dd4e37...; build clean, 502
  tests). Merged and pushed as 2096fc8. Deployed on the AWS host 2026-12-23 23:33:02Z as hypaper-app:im-2096fc8 (dylan's
  approval of the same day); app back at 23:33:05Z.
- numeric: false
- found: `getUserFunding` (`src/engine/funding-history.ts`) loads every funding event of the wallet with one Redis GET
  per event, awaited one after another, and applies `startTime` / `endTime` only at the end. The cost follows the size
  of the ledger, not the window. Measured on the AWS host 2026-12-23 19:33Z, image im-fbe33e0:
  - 48,246 events: one-hour window 3.12 s; 12-05 to now (12,697 rows) 2.87 s.
  - 78,200 events: one-hour window 5.39 s.
  A client with a 10 s read timeout has failed on this read in its daily run on most days since 2026-12-05; why the
  read is slower at that hour is not established. The ledger grows with every settlement, so the read gets slower.
- cause: the round trips. A local benchmark of JSON.parse, schema, id hash and charge arithmetic took about 0.3 s for
  48,000 synthetic records.

## Change

`getUserFunding` reads the event records, and the correction records, with `MGET` in consecutive batches of at most
500 keys, in ledger order. Batches are awaited one at a time. Every existing check stays, on every event and every
correction of the ledger, whatever the window.

## Acceptance

1. **Same answer.** For any ledger and window the result (rows, order, values, hashes) is what the current code returns.
2. **Same refusals.** Every current error is still raised with the same message: duplicate ids, missing event, identity
   conflict, charge conflict, missing correction, correction identity and arithmetic conflicts, multiple corrections. An
   invalid event OUTSIDE the requested window still fails the read. With several defects, the first in ledger order is
   the one reported. Clarified 2026-12-23 before review: a record key that holds a non-string Redis type made GET raise
   WRONGTYPE; MGET returns null for it, so the read now fails as "is missing". It is still refused; HyPaper never writes
   such a key.
3. **Batches.** No per-event GET is left on this path. No `MGET` has more than 500 keys, and an empty list sends none. A
   reply whose length differs from the number of keys asked is refused.
4. **Other requests keep running.** Validation of one batch is the longest synchronous step added; a test shows that
   another queued task runs between two batches.
5. **Tests**, with a fake Redis that counts calls: 0, 1, 500, 501 and 1,201 events; corrections in a later batch than
   the first; each refusal of item 2 placed in a later batch; an invalid event outside the window. The existing funding
   tests pass; their Redis mock may gain `mget`, but their expected values do not change. "Multiple
   corrections" cannot arise from real ids (the correction id hashes the original event id, so the pair is refused as a
   duplicate first); its test stubs the id function.

After the deploy (its own approval): the same two host reads are timed again and the numbers are recorded here.

Measured after the deploy, 23:33Z, single reads on the same two wallets (before, at 19:33Z -> after):
- one-hour window: 3.12 s (48,246 events) -> 1.10 s (48,355 events).
- 12-05 to now: 2.87 s (12,697 rows) -> 1.15 s (12,806 rows).
- one-hour window: 5.39 s (78,200 events) -> 1.93 s (78,378 events).
The cost still grows with the ledger, at about 24 microseconds per event.

## Not in scope

- The other readers of the ledger (`src/engine/pnl.ts`, `src/engine/cash-ledger-evidence.ts`), any write path, any key or
  stored record, the response shape, paging or a row cap, and any cache.

allowed_paths:
  - src/engine/funding-history.ts
  - src/__tests__/funding.test.ts
  - src/__tests__/funding-history.test.ts
  - plans/HYPAPER-FUNDING-READ.md
