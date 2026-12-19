import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

const envPath = resolve(process.cwd(), '.env');
if (existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envPath);
}

const envSchema = z.object({
  DATABASE_URL: z.string(),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  HL_WS_URL: z.string().default('wss://api.hyperliquid.xyz/ws'),
  HL_API_URL: z.string().default('https://api.hyperliquid.xyz'),
  PORT: z.coerce.number().default(3000),
  DEFAULT_BALANCE: z.coerce.number().default(100_000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  WS_RECONNECT_MIN_MS: z.coerce.number().default(1000),
  WS_RECONNECT_MAX_MS: z.coerce.number().default(30000),
  // Watchdog: a socket with no inbound message (data or pong) for this long
  // is treated as half-open, terminated and reconnected.
  WS_SILENCE_MS: z.coerce.number().int().positive().default(30_000),
  // Interval of the application-level {"method":"ping"} heartbeat.
  WS_PING_MS: z.coerce.number().int().positive().default(20_000),
  RATE_LIMIT_MAX: z.coerce.number().default(120),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().default(60_000),
  FEES_ENABLED: z.coerce.boolean().default(true),
  FEE_RATE_TAKER: z.string().default('0.00035'),
  FEE_RATE_MAKER: z.string().default('0.0001'),
  // Sterile programme replay is deliberately unavailable unless the host opts in.
  // Do not use z.coerce.boolean here: the string "false" is truthy in JavaScript.
  HISTORICAL_REPLAY_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  // Read-only programme PnL snapshots are unavailable unless the paper host opts in.
  PNL_SNAPSHOT_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  // Settled-USDC/oracle-funding evidence is unavailable unless the paper host opts in.
  CASH_LEDGER_EVIDENCE_ENABLED: z.enum(['true', 'false']).default('false')
    .transform((value) => value === 'true'),
  // Complete source-inventory receipts are unavailable unless explicitly
  // enabled. The byte cap is deliberately separate from the V1 row cap.
  CASH_LEDGER_EVIDENCE_V2_ENABLED: z.enum(['true', 'false']).default('false')
    .transform((value) => value === 'true'),
  CASH_LEDGER_EVIDENCE_V2_MAX_BYTES: z.string()
    .regex(/^(?:0|[1-9][0-9]*)$/)
    .transform(Number)
    .refine((value) => Number.isSafeInteger(value) && value > 0)
    .optional(),
  HYPAPER_SOURCE_REVISION: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  HYPAPER_IMAGE_DIGEST: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
  HYPAPER_COMPOSE_CONFIG_DIGEST: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  CASH_LEDGER_EVIDENCE_CORRECTION_FINALITY_MS: z.string()
    .regex(/^(?:0|[1-9][0-9]*)$/)
    .transform(Number)
    .refine((value) => Number.isSafeInteger(value) && value > 0)
    .optional(),
  CASH_LEDGER_EVIDENCE_MAX_ROWS: z.string()
    .regex(/^(?:0|[1-9][0-9]*)$/)
    .transform(Number)
    .refine((value) => Number.isSafeInteger(value) && value > 0)
    .optional(),
  FUNDING_ENABLED: z.enum(['true', 'false']).default('true').transform((value) => value === 'true'),
  FUNDING_INTERVAL_MS: z.coerce.number().default(3_600_000),
  FUNDING_APPLY_DELAY_MS: z.coerce.number().default(30_000),
  FUNDING_MAX_LATE_MS: z.coerce.number().default(55_000),
  FUNDING_RETRY_MS: z.coerce.number().default(5_000),
  // Comma-separated builder-deployed perp dex names to mirror (e.g. "xyz").
  // Empty = main dex only (upstream behavior unchanged).
  EXTRA_DEXS: z.string().default(''),
  // Poll interval for extra-dex metaAndAssetCtxs (mids/mark/funding refresh
  // belt in addition to the per-dex allMids WS subscription).
  EXTRA_DEX_CTX_REFRESH_MS: z.coerce.number().default(15_000),
  // Interval of the validated re-read of main-dex `meta` into market:meta.
  // Builder dexes are refreshed (validated) by their EXTRA_DEX_CTX_REFRESH_MS poll.
  // A setInterval delay above 2^31-1 ms overflows to 1 ms in Node.
  META_REFRESH_MS: z.coerce.number().int().positive().max(2_147_483_647).default(600_000),
  // A dex whose last successful metadata refresh is older than this refuses
  // order placement until a refresh succeeds again.
  META_MAX_AGE_MS: z.coerce.number().int().positive().default(3_600_000),
}).superRefine((value, ctx) => {
  if (value.WS_PING_MS >= value.WS_SILENCE_MS) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['WS_PING_MS'], message: 'WS_PING_MS must be below WS_SILENCE_MS' });
  }
  if (value.META_REFRESH_MS >= value.META_MAX_AGE_MS) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['META_REFRESH_MS'], message: 'META_REFRESH_MS must be below META_MAX_AGE_MS' });
  }
  // Builder dexes refresh their metadata on the ctx poll: never less often
  // than META_REFRESH_MS. Checked only when a builder dex is configured.
  if (extraDexList(value.EXTRA_DEXS).length > 0) {
    if (!Number.isSafeInteger(value.EXTRA_DEX_CTX_REFRESH_MS) || value.EXTRA_DEX_CTX_REFRESH_MS < 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['EXTRA_DEX_CTX_REFRESH_MS'], message: 'EXTRA_DEX_CTX_REFRESH_MS must be a positive integer when EXTRA_DEXS is set' });
    }
    if (value.EXTRA_DEX_CTX_REFRESH_MS > 2_147_483_647) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['EXTRA_DEX_CTX_REFRESH_MS'], message: 'EXTRA_DEX_CTX_REFRESH_MS must be at most 2147483647 when EXTRA_DEXS is set' });
    }
    if (value.EXTRA_DEX_CTX_REFRESH_MS > value.META_REFRESH_MS) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['EXTRA_DEX_CTX_REFRESH_MS'], message: 'EXTRA_DEX_CTX_REFRESH_MS must not exceed META_REFRESH_MS when EXTRA_DEXS is set' });
    }
    if (value.EXTRA_DEX_CTX_REFRESH_MS >= value.META_MAX_AGE_MS) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['EXTRA_DEX_CTX_REFRESH_MS'], message: 'EXTRA_DEX_CTX_REFRESH_MS must be below META_MAX_AGE_MS when EXTRA_DEXS is set' });
    }
  }
  if (!value.CASH_LEDGER_EVIDENCE_ENABLED && !value.CASH_LEDGER_EVIDENCE_V2_ENABLED) return;
  const required: Array<keyof typeof value> = [
    'HYPAPER_SOURCE_REVISION',
    'HYPAPER_IMAGE_DIGEST',
    'HYPAPER_COMPOSE_CONFIG_DIGEST',
    'CASH_LEDGER_EVIDENCE_CORRECTION_FINALITY_MS',
    'CASH_LEDGER_EVIDENCE_MAX_ROWS',
  ];
  if (value.CASH_LEDGER_EVIDENCE_V2_ENABLED) required.push('CASH_LEDGER_EVIDENCE_V2_MAX_BYTES');
  for (const key of required) {
    if (value[key] === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: `${key} is required when cash ledger evidence is enabled` });
    }
  }
});

export const extraDexList = (raw: string): string[] =>
  raw.split(',').map((d) => d.trim()).filter((d) => d.length > 0);

export const config = envSchema.parse(process.env);
export type Config = z.infer<typeof envSchema>;
