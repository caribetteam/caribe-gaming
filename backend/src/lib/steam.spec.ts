import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSteamCache, SteamError, steamPrice } from './steam.js';

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const gta = { '271590': { success: true, data: { name: 'GTA V', price_overview: { final: 7495, currency: 'BRL' } } } };

describe('steamPrice', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearSteamCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('retries a Steam 5xx and returns the price', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockResolvedValueOnce(new Response('', { status: 502 }))
      .mockResolvedValueOnce(ok(gta));
    vi.stubGlobal('fetch', fetchMock);

    const result = steamPrice(271590);
    await vi.runAllTimersAsync();

    await expect(result).resolves.toEqual({ name: 'GTA V', priceCents: 7495 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('gives up after the retries', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response('', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = steamPrice(271590);
    const assertion = expect(result).rejects.toBeInstanceOf(SteamError);
    await vi.runAllTimersAsync();

    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not retry a 429 (rate limit)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 429 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(steamPrice(271590)).rejects.toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
