# HyPaper

Open-source paper trading backend for [HyperLiquid](https://hyperliquid.xyz). Swap `api.hyperliquid.xyz` for your HyPaper URL in your existing HL bot and it just works — same request/response shapes, same WebSocket protocol, no wallet signing required.

## How it works

```
HL WebSocket Feed ──> Worker Process ──> Redis (all hot state)
                       - price updates        |
                       - order matching        | reads
                       - fill execution        v
                                          Hono API Server
                                          POST /exchange
                                          POST /info
                                          POST /hypaper
                                               |
                       EventBus <──────────────+
                         |
                         v
                    WebSocket Server (/ws)
                    - allMids, l2Book
                    - orderUpdates, userFills
```

- **Worker** streams live market data from HyperLiquid via WebSocket and fills paper orders on every price tick
- **Redis** holds all state: prices, positions, orders, fills, balances
- **API** mirrors HL's endpoints so existing bots need minimal code changes
- **WebSocket** pushes real-time updates to connected clients using HL's subscribe/unsubscribe protocol

## Quick start

```bash
git clone https://github.com/GigabrainGG/HyPaper.git
cd hypaper-backend
npm install
docker compose up -d   # starts Redis
npm run dev            # starts server with hot reload
```

Server runs on `http://localhost:3000`. WebSocket at `ws://localhost:3000/ws`.

## Configuration

Copy `.env.example` to `.env` and edit as needed:

```env
DATABASE_URL=postgresql://localhost:5432/hypaper
REDIS_URL=redis://localhost:6379
HL_WS_URL=wss://api.hyperliquid.xyz/ws
HL_API_URL=https://api.hyperliquid.xyz
PORT=3000
DEFAULT_BALANCE=100000
LOG_LEVEL=info
FEES_ENABLED=true
FEE_RATE_TAKER=0.00035
FEE_RATE_MAKER=0.0001
FUNDING_ENABLED=true
FUNDING_INTERVAL_MS=28800000
WS_SILENCE_MS=30000
WS_PING_MS=20000
META_REFRESH_MS=600000
META_MAX_AGE_MS=3600000
```

`WS_SILENCE_MS` (default `30000`) is the HL WebSocket silence watchdog: if no
message of any kind (data, subscription ack or `pong`) arrives for that long, the
socket is treated as half-open, logged at `warn` (`HL WebSocket silent for N ms`),
terminated, and reconnected through the normal backoff, re-sending every
subscription. `WS_PING_MS` (default `20000`) is the interval of HL's
application-level `{"method":"ping"}` heartbeat; it must be below
`WS_SILENCE_MS` or startup fails.

`META_REFRESH_MS` (default `600000`) is the interval at which the worker
re-reads HL `meta` for the main dex into `market:meta`. Each `EXTRA_DEXS` entry
is refreshed by its existing `EXTRA_DEX_CTX_REFRESH_MS` poll (default `15000`),
which now writes that dex's `market:assetmap` entries through the same check.
`clearinghouseState` and order handling read `maxLeverage` / `szDecimals` from
these stored copies. A new value is written only if it is valid: a non-empty
universe with unique names, a positive integer `maxLeverage` and an integer
`szDecimals` per coin, and every stored coin still at its stored index under the
same name. A changed `maxLeverage`, `szDecimals` or `onlyIsolated` is logged per
coin (`Asset metadata changed`); a listing appended at the end is accepted and
logged (`New asset listed`). A missing, renamed or moved coin is refused:
the stored metadata of that dex is not written and the refresh is logged and
recorded as an error, because the wire asset index of an existing coin must
never change under open positions. On a refused builder-dex poll, prices (mark,
oracle, mid, funding ctx) still update for coins already in `market:assetmap`,
each paired with the payload's own name for it, never by stored index; a new
or ambiguous name gets no price. An HTTP failure writes nothing. Every metadata
write of a periodic refresh is a MULTI whose per-command results are checked
(main dex: one `SET` of `market:meta`; builder dex: one `HSET` of all its
`market:assetmap` entries); the startup seed is unchanged and writes with a
plain `SET` and a pipeline (whose results are checked);
a failed write, like a failed price write, is logged and recorded as a refresh
failure and never resets the age. On an accepted builder-dex poll the prices are written
first and the asset map is committed only after they succeed, so a failed price
write leaves the stored metadata as it was and the next clean poll applies and
logs the change once. A builder-dex poll also checks every price context it would
write: one per universe entry, each with `markPx`, `oraclePx`, `funding`,
`openInterest`, `prevDayPx` and `dayNtlVlm` as non-empty finite decimal strings,
and `midPx` / `premium` present as either an explicit null (HL sends null for
a market with an empty book; stored as before) or a finite decimal string. If any is wrong, an accepted-metadata poll writes
nothing and is recorded as a failure; a refused-metadata poll writes prices
only for known coins with a valid context (none if the context array does not
match the universe). A periodic refresh needs the stored baseline written by
the startup seed: if `market:meta` is absent or unparseable, or a builder dex's
`market:assetmap` range is empty or has a gap, or the stored baseline has fewer
coins than the last successful seed or refresh (kept in memory), the refresh is refused, logged as
an error (`Asset metadata baseline missing; refresh refused; a restart reseeds
it`) and recorded as a failure; nothing is written, not even builder prices. Only
the startup seed creates a baseline. Every stored and upstream value is shape-checked before
use. A malformed stored entry fails only the builder dex whose wire range it
sits in; entries outside every configured range are ignored. A main-dex refresh
refuses any coin name containing `:` (builder-qualified names belong only to
builder registries). Each builder dex's dex index (and so its wire range) is
pinned by its startup seed: a poll that finds the dex at another index is
refused (`a restart reseeds it`), and the order check decides which dex owns a
wire from these pinned ranges, never from the stored coin name. Only canonical
decimal wire keys (`0` or digits without a leading zero) are accepted. The startup seed is unchanged and
counts as the first successful refresh.

`META_REFRESH_MS` and, when `EXTRA_DEXS` is set, `EXTRA_DEX_CTX_REFRESH_MS` must be at most `2147483647` (the Node timer limit).

`META_MAX_AGE_MS` (default `3600000`, must be above `META_REFRESH_MS`; when `EXTRA_DEXS` is set, `EXTRA_DEX_CTX_REFRESH_MS` must also be below it and must not exceed `META_REFRESH_MS`, or startup fails): when a
dex has had no successful refresh for longer than this, `POST /exchange`
`order` actions touching an asset of that dex are refused with HTTP 503 and
`{"status":"err","response":"asset metadata for dex <dex> is stale: ..."}`.
Reads and other actions go on. The next successful refresh clears the refusal.

Bring your own Redis — any Redis 7+ works (local, Docker, Upstash, Redis Cloud, etc.).

## Realtime smoke test

Once the backend is running and connected to Redis/Postgres, you can exercise the live HTTP + WebSocket surface with a paper wallet:

```bash
npm run test:realtime
```

Useful options:

```bash
npm run test:realtime -- --base-url http://localhost:3000 --wallet 0xpaperbot --coin BTC
```

The script:

- checks `GET /health`
- tests supported `POST /hypaper` actions
- tests supported `POST /exchange` actions (`order`, `cancel`, `cancelByCloid`, `updateLeverage`)
- verifies `POST /info` local paper-state queries and proxied live-market queries
- connects to `WebSocket /ws` and verifies `allMids`, `l2Book`, `orderUpdates`, and `userFills`
- uses only paper balances and resets the test account at the end by default

## Authentication

HyPaper has **no authentication**. This mirrors HL's public info API and simplifies integration.

- `/info` is fully public. User-specific queries pass `user` (wallet address) in the request body, just like HL.
- `/exchange` requires a `wallet` field in the request body to identify the user. Accounts are auto-created on first use with the configured default balance.
- `/hypaper` uses `user` in the request body.

Any string works as a wallet address — use your real `0x...` address, a test address, or any identifier you like.

## API reference

### `GET /health`

Health check (process liveness only; it does not look at market data).

### `GET /health/feeds`

Read-only freshness of the HL WebSocket feeds. The worker writes the arrival
time (epoch ms) of the latest WS update per subscription family into the redis
hash `market:feeds:lastUpdate`; HTTP seeding and the builder-dex HTTP poll never
write it. Families: `allMids` (main dex), `allMids:<dex>` (each `EXTRA_DEXS`
entry), `activeAssetCtx` (main-dex mark subscriptions).

```json
{
  "status": "ok",
  "time": 1792060320000,
  "staleAfterMs": 30000,
  "feeds": {
    "allMids": { "lastUpdateMs": 1792060319000, "ageMs": 1000, "stale": false },
    "allMids:xyz": { "lastUpdateMs": 1792060318000, "ageMs": 2000, "stale": false },
    "activeAssetCtx": { "lastUpdateMs": 1792060320000, "ageMs": 0, "stale": false }
  },
  "unexpected": {},
  "meta": {
    "maxAgeMs": 3600000,
    "main": { "lastSuccessMs": 1792060200000, "ageMs": 120000, "stale": false, "lastErrorMs": null, "lastError": null },
    "extraDexs": {
      "xyz": { "lastSuccessMs": 1792060200000, "ageMs": 120000, "stale": false, "lastErrorMs": null, "lastError": null }
    }
  }
}
```

A family is `stale` when `ageMs > staleAfterMs` (= `WS_SILENCE_MS`) or when it
has never updated (`lastUpdateMs` and `ageMs` are `null`). If any family is
stale, `status` is `"stale"` and the response is HTTP 503; otherwise 200.
Nothing is synthesized for a stale feed. `feeds` holds exactly the families the
current config expects; any other stored family (for example a dex since removed
from `EXTRA_DEXS`) is listed under `unexpected` in the same shape and never
affects `status` or the HTTP code.

`meta` reports the asset-metadata refresh per dex (`main` and each `EXTRA_DEXS`
entry under `extraDexs`): `lastSuccessMs` / `ageMs` of the last successful
refresh (the startup seed counts), and `lastErrorMs` / `lastError` of the most
recent failed one (kept after a later success). A dex is `stale` when it has no
success or `ageMs > maxAgeMs` (= `META_MAX_AGE_MS`); orders on it are then
refused. `meta` is informational and does not change `status` or the HTTP code.

### `POST /info`

Mirrors [HL's info endpoint](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint). Send `{"type": "..."}` in the body.

**Served from Redis (paper state):**

| type | body | description |
|------|------|-------------|
| `allMids` | — | Mid prices for all assets |
| `clearinghouseState` | `{"user": "0x..."}` | Positions, margin summary, account value |
| `openOrders` | `{"user": "0x..."}` | Open orders |
| `frontendOpenOrders` | `{"user": "0x..."}` | Open orders with extra fields (tif, trigger, etc.) |
| `userFills` | `{"user": "0x..."}` | Recent fills |
| `userFillsByTime` | `{"user": "0x...", "startTime": ..., "endTime": ...}` | Fills filtered by time |
| `orderStatus` | `{"oid": 123}` | Status of a specific order |
| `activeAssetCtx` | `{"coin": "BTC"}` | Asset context (funding, OI, mark price) |
| `activeAssetData` | `{"user": "0x...", "coin": "xyz:TSM"}` | Upstream HL answer with `leverage` replaced by the paper setting stored by `updateLeverage` (`{"type":"cross","value":N}` or `{"type":"isolated","value":N,"rawUsd":R}`). Other fields (`maxTradeSzs`, `availableToTrade`, `markPx`) are the upstream values for the mainnet account. With no stored setting, or a coin HyPaper cannot resolve, the upstream answer is returned unchanged |

**Proxied to real HL (live market data):**

| type | description |
|------|-------------|
| `meta` | Universe metadata (asset names, decimals, max leverage) |
| `metaAndAssetCtxs` | Meta + all asset contexts |
| `candleSnapshot` | OHLCV candles |
| `fundingHistory` | Historical funding rates |
| `l2Book` | L2 order book |

Any unrecognized type is also proxied to HL.

### `POST /exchange`

Mirrors [HL's exchange endpoint](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint). Send `{"wallet": "0x...", "action": {...}}` in the body.

| action.type | description |
|-------------|-------------|
| `order` | Place orders (limit, IOC, ALO, trigger/TP-SL) |
| `cancel` | Cancel orders by asset + oid |
| `cancelByCloid` | Cancel orders by client order ID |
| `updateLeverage` | Set leverage + cross/isolated for an asset |
| `topUpIsolatedOnlyMargin` | Add isolated-only margin to a target effective leverage |

**Example — place a limit buy:**

```bash
curl -s http://localhost:3000/exchange \
  -H 'Content-Type: application/json' \
  -d '{
    "wallet": "0xYourAddress",
    "action": {
      "type": "order",
      "grouping": "na",
      "orders": [{
        "a": 0, "b": true, "p": "90000", "s": "0.01",
        "r": false, "t": {"limit": {"tif": "Gtc"}}
      }]
    }
  }'
```

**Example — cancel an order:**

```bash
curl -s http://localhost:3000/exchange \
  -H 'Content-Type: application/json' \
  -d '{
    "wallet": "0xYourAddress",
    "action": {"type": "cancel", "cancels": [{"a": 0, "o": 1}]}
  }'
```

### `POST /hypaper`

Paper-trading-specific endpoints (not part of HL's API).

| type | body | description |
|------|------|-------------|
| `resetAccount` | `{"user": "0x..."}` | Wipe all positions, orders, fills. Reset balance. |
| `setBalance` | `{"user": "0x...", "balance": 500000}` | Set account balance |
| `getAccountInfo` | `{"user": "0x..."}` | Get userId, balance, creation time |

### `WebSocket /ws`

Mirrors [HL's WebSocket API](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/websocket). Connect to `ws://localhost:3000/ws`.

**Subscribe to channels:**

```json
{"method": "subscribe", "subscription": {"type": "allMids"}}
{"method": "subscribe", "subscription": {"type": "l2Book", "coin": "BTC"}}
{"method": "subscribe", "subscription": {"type": "orderUpdates", "user": "0x..."}}
{"method": "subscribe", "subscription": {"type": "userFills", "user": "0x..."}}
```

**Unsubscribe:**

```json
{"method": "unsubscribe", "subscription": {"type": "allMids"}}
```

**Server pushes:**

```json
{"channel": "allMids", "data": {"mids": {"BTC": "42500", ...}}}
{"channel": "l2Book", "data": {"coin": "BTC", "levels": [...], "time": ...}}
{"channel": "orderUpdates", "data": [{"order": {...}, "status": "filled", ...}]}
{"channel": "userFills", "data": {"isSnapshot": false, "user": "0x...", "fills": [...]}}
```

All channels are open — no authentication required.

## Using with existing HL bots

Point your bot's base URL at HyPaper and pass the wallet address:

```python
# Before (real HL — uses wallet signing)
exchange = HyperliquidExchange(base_url="https://api.hyperliquid.xyz")

# After (HyPaper — pass wallet in body)
exchange = HyperliquidExchange(base_url="http://localhost:3000")
```

If your SDK sends `nonce`/`signature`/`vaultAddress`, that's fine — HyPaper ignores them. You only need to add a `wallet` field to `/exchange` requests.

## Order matching

Orders are matched against live mid prices from HyperLiquid on every WebSocket tick:

- **Limit buy** fills when `midPx <= limitPx`
- **Limit sell** fills when `midPx >= limitPx`
- **Stop loss (sell/close long)** triggers when `midPx <= triggerPx`
- **Stop loss (buy/close short)** triggers when `midPx >= triggerPx`
- **Take profit (sell/close long)** triggers when `midPx >= triggerPx`
- **Take profit (buy/close short)** triggers when `midPx <= triggerPx`

Time-in-force behavior:

- **GTC** — fills immediately if price crosses, otherwise rests on book
- **IOC** — fills immediately or rejects
- **ALO** — rejects if it would fill immediately (post-only)

## Fees & Funding

**Maker/Taker fees** are enabled by default and match HyperLiquid's fee schedule:

- **Taker** (IOC, GTC immediate fill, triggers): 3.5 bps (`0.00035`)
- **Maker** (rested limit orders filled by price movement): 1 bp (`0.0001`)
- `crossed: true` in fills indicates a taker fill, `false` for maker
- Disable with `FEES_ENABLED=false`

**Funding rates** are applied every 8 hours (matching HL's schedule):

- Funding rates are sourced from live HyperLiquid market data
- Longs pay when the funding rate is positive, shorts receive
- Tracked per-position via `cumFunding`, `cumFundingSinceOpen`, `cumFundingSinceChange`
- Disable with `FUNDING_ENABLED=false`

## Deployment

### Docker Compose (simplest)

```bash
docker compose --profile prod up -d
```

### Any Docker host

The Dockerfile produces a production image. Provide `REDIS_URL` and you're set:

```bash
docker build -t hypaper .
docker run -p 3000:3000 -e REDIS_URL=redis://your-redis:6379 hypaper
```

### Platform recommendations

| Platform | Notes |
|----------|-------|
| **Railway** | Managed Redis add-on, WebSocket support, auto-detects Dockerfile |
| **Fly.io** | Native WS support, Upstash Redis add-on |
| **VPS (Hetzner, DO)** | `docker compose --profile prod up -d`, full control |

WebSocket support is required — platforms like Vercel/Cloudflare Workers won't work.

## Project structure

```
src/
├── api/
│   ├── middleware/auth.ts   # Auto-create accounts on first use
│   ├── middleware/rate-limit.ts
│   ├── routes/exchange.ts   # POST /exchange
│   ├── routes/info.ts       # POST /info
│   ├── routes/hypaper.ts    # POST /hypaper
│   └── server.ts            # Hono app setup
├── engine/
│   ├── fill.ts              # Fill history queries
│   ├── margin.ts            # Margin checks + PnL calculations
│   ├── order.ts             # Order validation + placement
│   └── position.ts          # Clearinghouse state builder
├── store/
│   ├── keys.ts              # Redis key schema
│   └── redis.ts             # Redis connection
├── types/
│   ├── hl.ts                # HyperLiquid API type mirrors
│   ├── order.ts             # Internal order types
│   └── position.ts          # Internal position types
├── utils/
│   ├── id.ts                # Sequence ID generation
│   ├── logger.ts            # Pino logger
│   └── math.ts              # decimal.js wrappers
├── worker/
│   ├── index.ts             # Worker startup, eventBus, market data seeding
│   ├── funding-worker.ts    # Periodic funding fee application
│   ├── order-matcher.ts     # Core matching engine
│   ├── price-updater.ts     # WS message → Redis + eventBus
│   └── ws-client.ts         # HL WebSocket with reconnect
├── ws/
│   ├── server.ts            # Outbound WebSocket server (/ws)
│   └── types.ts             # WS message + event bus types
├── config.ts                # Zod-validated env config
└── index.ts                 # Entry point
```

## Tech stack

- **Runtime:** Node.js + TypeScript
- **HTTP:** [Hono](https://hono.dev) + @hono/node-server
- **WebSocket:** [ws](https://github.com/websockets/ws)
- **State:** [Redis](https://redis.io) via ioredis
- **Math:** [decimal.js](https://github.com/MikeMcl/decimal.js) (no floating point)
- **Validation:** zod
- **Logging:** pino

## Contributing

Contributions welcome. Please open an issue first for large changes.

## License

MIT
