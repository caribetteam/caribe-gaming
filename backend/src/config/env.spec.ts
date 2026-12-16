import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Lê o env.ts de novo com as variáveis dadas (ele é calculado ao ser importado). */
async function loadEnv(vars: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return (await import('./env.js')).env;
}

describe('ALLOW_SIMULATED_PAYMENTS', () => {
  const saved = { ...process.env };

  beforeEach(() => {
    // base mínima válida, sem depender do backend/.env
    process.env['APP_MODE'] = 'local';
    process.env['PAYMENTS_MODE'] = 'demo';
  });

  afterEach(() => {
    process.env = { ...saved };
    vi.resetModules();
  });

  it('is on by default in development', async () => {
    const env = await loadEnv({ NODE_ENV: 'development', VERCEL: undefined, ALLOW_SIMULATED_PAYMENTS: '' });
    expect(env.simulatedPayments).toBe(true);
  });

  it('is off by default in production', async () => {
    const env = await loadEnv({ NODE_ENV: 'production', VERCEL: undefined, ALLOW_SIMULATED_PAYMENTS: '' });
    expect(env.simulatedPayments).toBe(false);
  });

  it('is off by default on Vercel', async () => {
    const env = await loadEnv({ NODE_ENV: undefined, VERCEL: '1', ALLOW_SIMULATED_PAYMENTS: '' });
    expect(env.simulatedPayments).toBe(false);
  });

  it('can be turned on explicitly in production (presentation)', async () => {
    const env = await loadEnv({ NODE_ENV: 'production', ALLOW_SIMULATED_PAYMENTS: 'true' });
    expect(env.simulatedPayments).toBe(true);
  });

  it('can be turned off explicitly in development', async () => {
    const env = await loadEnv({ NODE_ENV: 'development', VERCEL: undefined, ALLOW_SIMULATED_PAYMENTS: 'false' });
    expect(env.simulatedPayments).toBe(false);
  });

  it('rejects an invalid value', async () => {
    await expect(loadEnv({ ALLOW_SIMULATED_PAYMENTS: 'yes' })).rejects.toThrow(/Invalid environment configuration/);
  });
});
