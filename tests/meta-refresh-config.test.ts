import { afterEach, describe, expect, it, vi } from 'vitest';

// Config is parsed at module load, so each case re-imports it under its own env.
const KEYS = ['EXTRA_DEXS', 'EXTRA_DEX_CTX_REFRESH_MS', 'META_REFRESH_MS', 'META_MAX_AGE_MS'] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

async function loadConfig(env: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const key of KEYS) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  vi.resetModules();
  return (await import('../src/config.js')).config;
}

describe('metadata refresh config', () => {
  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    vi.resetModules();
  });

  it('refuses to start when EXTRA_DEXS is set and the builder poll is slower than META_REFRESH_MS', async () => {
    await expect(loadConfig({
      EXTRA_DEXS: 'xyz', EXTRA_DEX_CTX_REFRESH_MS: '600001', META_REFRESH_MS: '600000',
    })).rejects.toThrow(/EXTRA_DEX_CTX_REFRESH_MS must not exceed META_REFRESH_MS when EXTRA_DEXS is set/);
  });

  it('refuses to start when EXTRA_DEXS is set and the builder poll is not below META_MAX_AGE_MS', async () => {
    await expect(loadConfig({
      EXTRA_DEXS: 'xyz', EXTRA_DEX_CTX_REFRESH_MS: '3600000', META_REFRESH_MS: '3500000', META_MAX_AGE_MS: '3600000',
    })).rejects.toThrow(/EXTRA_DEX_CTX_REFRESH_MS must be below META_MAX_AGE_MS when EXTRA_DEXS is set/);
  });

  it.each(['0', '-1', '1500.5'])('refuses a builder poll of %s ms when EXTRA_DEXS is set', async (value) => {
    await expect(loadConfig({ EXTRA_DEXS: 'xyz', EXTRA_DEX_CTX_REFRESH_MS: value }))
      .rejects.toThrow(/EXTRA_DEX_CTX_REFRESH_MS must be a positive integer when EXTRA_DEXS is set/);
  });

  it('accepts META_REFRESH_MS at 2147483647 and refuses 2147483648', async () => {
    const config = await loadConfig({ META_REFRESH_MS: '2147483647', META_MAX_AGE_MS: '2147483648' });
    expect(config.META_REFRESH_MS).toBe(2_147_483_647);
    await expect(loadConfig({ META_REFRESH_MS: '2147483648', META_MAX_AGE_MS: '2147483649' }))
      .rejects.toThrow(/META_REFRESH_MS/);
  });

  it('accepts EXTRA_DEX_CTX_REFRESH_MS at 2147483647 and refuses 2147483648 when EXTRA_DEXS is set', async () => {
    const config = await loadConfig({
      EXTRA_DEXS: 'xyz', EXTRA_DEX_CTX_REFRESH_MS: '2147483647', META_REFRESH_MS: '2147483647',
      META_MAX_AGE_MS: '2147483648',
    });
    expect(config.EXTRA_DEX_CTX_REFRESH_MS).toBe(2_147_483_647);
    // META_REFRESH_MS stays at the bound, so only the builder bound can refuse this one.
    await expect(loadConfig({
      EXTRA_DEXS: 'xyz', EXTRA_DEX_CTX_REFRESH_MS: '2147483648', META_REFRESH_MS: '2147483647',
      META_MAX_AGE_MS: '2147483649',
    })).rejects.toThrow(/EXTRA_DEX_CTX_REFRESH_MS must be at most 2147483647 when EXTRA_DEXS is set/);
  });

  it('accepts a builder poll equal to META_REFRESH_MS', async () => {
    const config = await loadConfig({ EXTRA_DEXS: 'xyz', EXTRA_DEX_CTX_REFRESH_MS: '600000', META_REFRESH_MS: '600000' });
    expect(config.EXTRA_DEX_CTX_REFRESH_MS).toBe(600_000);
  });

  it('starts a main-only deployment with large builder settings', async () => {
    const config = await loadConfig({ EXTRA_DEXS: '', EXTRA_DEX_CTX_REFRESH_MS: '999999999' });
    expect(config.EXTRA_DEX_CTX_REFRESH_MS).toBe(999_999_999);
    expect(config.META_REFRESH_MS).toBe(600_000);
    expect(config.META_MAX_AGE_MS).toBe(3_600_000);
  });

  it('still refuses META_REFRESH_MS at or above META_MAX_AGE_MS', async () => {
    await expect(loadConfig({ META_REFRESH_MS: '3600000', META_MAX_AGE_MS: '3600000' }))
      .rejects.toThrow(/META_REFRESH_MS must be below META_MAX_AGE_MS/);
  });
});
