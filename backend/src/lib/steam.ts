import { logger } from './logger.js';

/**
 * Cliente da Steam Store com cache em memória.
 * Usado pelo proxy /api/steam/* (o navegador não fala mais direto com a Steam)
 * e pelo cálculo de preço dos pedidos (o backend cobra o mesmo preço que o site mostra).
 */

const log = logger.child({ module: 'steam' });

const STORE_URL = 'https://store.steampowered.com';
const WEBAPI_URL = 'https://api.steampowered.com';
const TIMEOUT_MS = 10_000;
const MAX_ENTRIES = 2_000;

interface CacheEntry {
  expires: number;
  value: Promise<unknown>;
}

const cache = new Map<string, CacheEntry>();

function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expires > now) {
    return hit.value as Promise<T>;
  }
  if (cache.size >= MAX_ENTRIES) {
    // descarta os mais antigos (Map mantém a ordem de inserção)
    for (const oldKey of [...cache.keys()].slice(0, MAX_ENTRIES / 4)) cache.delete(oldKey);
  }
  const value = load().catch((error) => {
    cache.delete(key); // falha não fica em cache
    throw error;
  });
  cache.set(key, { expires: now + ttlMs, value });
  return value;
}

export class SteamError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'SteamError';
  }
}

/** Esperas antes de cada nova tentativa: os 5xx da Steam costumam ser passageiros. */
const RETRY_DELAYS_MS = [300, 1_000];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Uma tentativa. `retryable` diz se vale tentar de novo (5xx ou falha de rede que não seja timeout). */
async function attempt(url: URL): Promise<{ ok: true; json: unknown } | { ok: false; error: SteamError; retryable: boolean }> {
  const started = Date.now();
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    // Timeout não se repete: já esperamos TIMEOUT_MS e o cliente está aguardando.
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    log.error('steam unavailable', { path: url.pathname, timedOut, error });
    return { ok: false, error: new SteamError('Steam indisponível.'), retryable: !timedOut };
  }
  const durationMs = Date.now() - started;
  if (!response.ok) {
    log.warn('steam request failed', { path: url.pathname, status: response.status, durationMs });
    return {
      ok: false,
      error: new SteamError('A Steam recusou a consulta.', response.status),
      retryable: response.status >= 500,
    };
  }
  log.debug('steam request', { path: url.pathname, status: response.status, durationMs });
  try {
    return { ok: true, json: await response.json() };
  } catch {
    log.warn('steam returned invalid json', { path: url.pathname, durationMs });
    return { ok: false, error: new SteamError('A Steam respondeu algo inválido.', response.status), retryable: true };
  }
}

async function getJson(url: URL): Promise<unknown> {
  for (let i = 0; ; i++) {
    const result = await attempt(url);
    if (result.ok) return result.json;
    const delay = RETRY_DELAYS_MS[i];
    if (!result.retryable || delay === undefined) throw result.error;
    log.info('steam retry', { path: url.pathname, attempt: i + 2, delayMs: delay });
    await sleep(delay);
  }
}

function buildUrl(base: string, path: string, params: Record<string, string | undefined>): URL {
  const url = new URL(path, base);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') url.searchParams.set(key, value);
  }
  return url;
}

/** /api/appdetails — preços e detalhes. Preço muda pouco: 5 min; detalhes: 1 h. */
export function appDetails(params: {
  appids: string;
  cc?: string | undefined;
  l?: string | undefined;
  filters?: string | undefined;
}): Promise<unknown> {
  const url = buildUrl(STORE_URL, '/api/appdetails', params);
  const ttl = params.filters === 'price_overview' ? 5 * 60_000 : 60 * 60_000;
  return cached(url.toString(), ttl, () => getJson(url));
}

/** /appreviews/:appid — resumo das avaliações da Steam (1 h). */
export function appReviews(appid: string, params: Record<string, string | undefined>): Promise<unknown> {
  // Sem json=1 a Steam devolve uma página HTML em vez de JSON.
  const url = buildUrl(STORE_URL, `/appreviews/${appid}`, { ...params, json: '1' });
  return cached(url.toString(), 60 * 60_000, () => getJson(url));
}

/** IStoreBrowseService/GetItems — capas alternativas (24 h). */
export function storeBrowseItems(inputJson: string): Promise<unknown> {
  const url = buildUrl(WEBAPI_URL, '/IStoreBrowseService/GetItems/v1/', { input_json: inputJson });
  return cached(url.toString(), 24 * 60 * 60_000, () => getJson(url));
}

export interface SteamPrice {
  name: string;
  /** Preço final em centavos de real (0 = gratuito). */
  priceCents: number;
}

/**
 * Preço atual (BRL) de um app da Steam, ou null se o app não existe / não está à venda.
 * Usa a mesma consulta (cc=br) e o mesmo campo (`final`) que o site exibe.
 */
export async function steamPrice(appid: number): Promise<SteamPrice | null> {
  const id = String(appid);
  const json = (await appDetails({ appids: id, cc: 'br', l: 'portuguese', filters: 'basic,price_overview' })) as Record<
    string,
    { success?: boolean; data?: { name?: string; is_free?: boolean; price_overview?: { final?: number; currency?: string } } }
  >;
  const entry = json?.[id];
  if (!entry?.success || !entry.data?.name) return null;

  const { data } = entry;
  if (data.is_free) return { name: data.name!, priceCents: 0 };
  const price = data.price_overview;
  if (!price || price.currency !== 'BRL' || typeof price.final !== 'number') return null;
  return { name: data.name!, priceCents: price.final };
}

/** Só para testes. */
export function clearSteamCache(): void {
  cache.clear();
}
