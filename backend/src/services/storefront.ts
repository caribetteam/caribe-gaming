import { env } from '../config/env.js';
import { STOREFRONT_APPIDS } from '../data/storefront-appids.js';
import { appDetails, appReviews } from '../lib/steam.js';
import { logger, type Logger } from '../lib/logger.js';
import { catalogOverrides, onCatalogOverridesChange, type CatalogOverride } from './catalog.js';
import { availableKeysByProduct, onStockChange } from './stock.js';

/**
 * Tudo o que a vitrine precisa, montado no backend e servido igual para todos os visitantes
 * (com cache na CDN). Antes, cada visita fazia ~13 requisições (preços em 11 lotes, jogos do
 * admin, estoque, modo de pagamento) e repetia a cada minuto/5 minutos.
 *
 * Se o Firestore (cota) ou a Steam falharem, usa a última versão boa: a vitrine continua no ar.
 */

const log = logger.child({ module: 'storefront' });

/** Preço como a Steam manda (price_overview), já com o preço próprio do admin aplicado. */
export interface PriceOverview {
  currency: string;
  initial: number;
  final: number;
  discount_percent: number;
  initial_formatted: string;
  final_formatted: string;
}

export interface StorefrontAdminProduct {
  steam_app_id: number;
  name: string;
  platform: string | null;
  category: string | null;
  image_url: string | null;
}

export interface StorefrontCatalog {
  generated_at: string;
  /** Alguma parte veio da cópia anterior ou ficou de fora (Firestore/Steam com problema). */
  degraded: boolean;
  /** Preço por appid. Sem entrada = sem preço na Steam (gratuito ou fora de venda). */
  prices: Record<string, PriceOverview>;
  /** Jogos desativados pelo admin. */
  unavailable: number[];
  /** Jogos com chave em estoque. null = não deu para consultar (ninguém aparece esgotado). */
  in_stock: number[] | null;
  /** Jogos ativos cadastrados no admin (somam à vitrine fixa do site). */
  admin_products: StorefrontAdminProduct[];
  payments: {
    mode: 'demo' | 'mercadopago';
    simulated: boolean;
    mercado_pago_public_key: string | null;
  };
}

const brl = (cents: number) =>
  (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/ /g, ' ');

/** price_overview de um preço próprio do admin. */
export function overridePriceOverview(cents: number): PriceOverview {
  return {
    currency: 'BRL',
    initial: cents,
    final: cents,
    discount_percent: 0,
    initial_formatted: '',
    final_formatted: brl(cents),
  };
}

type AppDetailsResponse = Record<string, { success?: boolean; data?: Record<string, unknown> | unknown[] }>;

/**
 * Aplica as regras do admin sobre uma resposta de /api/appdetails da Steam: preço próprio
 * substitui o da Steam; jogo desativado fica sem preço e marcado `caribe_indisponivel`.
 */
export function applyOverrides(data: unknown, overrides: Map<number, CatalogOverride>): unknown {
  if (overrides.size === 0 || !data || typeof data !== 'object') return data;
  const copy = structuredClone(data as AppDetailsResponse);
  for (const [appid, entry] of Object.entries(copy)) {
    const override = overrides.get(Number(appid));
    if (!override || !entry?.data || Array.isArray(entry.data)) continue;
    if (!override.active) {
      delete entry.data['price_overview'];
      entry.data['caribe_indisponivel'] = true;
    } else if (override.priceCentsOverride != null) {
      entry.data['price_overview'] = overridePriceOverview(override.priceCentsOverride);
      if (override.priceCentsOverride === 0) entry.data['is_free'] = true;
    }
  }
  return copy;
}

// ---------------------------------------------------------------------------
// Peças com reserva: guardam a última versão boa para quando a fonte falhar.
// ---------------------------------------------------------------------------

let lastOverrides: Map<number, CatalogOverride> | undefined;
let lastStock: Set<string> | undefined;
const lastPrices = new Map<number, PriceOverview>();

/** Regras do admin; se o Firestore falhar, as últimas lidas. */
async function overridesWithFallback(): Promise<{ value: Map<number, CatalogOverride>; fresh: boolean }> {
  try {
    lastOverrides = await catalogOverrides();
    return { value: lastOverrides, fresh: true };
  } catch (error) {
    log.warn('storefront using previous catalog rules', { error: String((error as Error)?.message ?? error) });
    return { value: lastOverrides ?? new Map(), fresh: false };
  }
}

/** Jogos com chave; se o Firestore falhar, a última leitura (ou null = desconhecido). */
async function stockWithFallback(): Promise<{ value: Set<string> | null; fresh: boolean }> {
  try {
    lastStock = new Set((await availableKeysByProduct()).keys());
    return { value: lastStock, fresh: true };
  } catch (error) {
    log.warn('storefront using previous stock', { error: String((error as Error)?.message ?? error) });
    return { value: lastStock ?? null, fresh: false };
  }
}

const PRICE_BATCH = 40;

/** Preços da Steam em lotes (cache de 5 min no cliente da Steam). Lote que falha: preços anteriores. */
async function steamPrices(appids: number[]): Promise<{ value: Map<number, PriceOverview>; fresh: boolean }> {
  const batches: number[][] = [];
  for (let index = 0; index < appids.length; index += PRICE_BATCH) batches.push(appids.slice(index, index + PRICE_BATCH));

  let fresh = true;
  const prices = new Map<number, PriceOverview>();
  await Promise.all(
    batches.map(async (batch) => {
      try {
        const json = (await appDetails({ appids: batch.join(','), cc: 'br', filters: 'price_overview' })) as AppDetailsResponse;
        for (const appid of batch) {
          const data = json?.[appid]?.data;
          const price = data && !Array.isArray(data) ? (data['price_overview'] as PriceOverview | undefined) : undefined;
          if (price && typeof price.final === 'number') {
            prices.set(appid, price);
            lastPrices.set(appid, price);
          }
        }
      } catch (error) {
        fresh = false;
        log.warn('storefront price batch failed, using previous prices', { size: batch.length, error: String((error as Error)?.message ?? error) });
        for (const appid of batch) {
          const previous = lastPrices.get(appid);
          if (previous) prices.set(appid, previous);
        }
      }
    }),
  );
  return { value: prices, fresh };
}

// ---------------------------------------------------------------------------
// Catálogo da vitrine
// ---------------------------------------------------------------------------

export async function buildStorefrontCatalog(): Promise<StorefrontCatalog> {
  const [overrides, stock] = await Promise.all([overridesWithFallback(), stockWithFallback()]);

  const adminProducts = [...overrides.value.values()]
    .filter((override) => override.active)
    .map((override) => ({
      steam_app_id: override.appid,
      name: override.name ?? `Jogo ${override.appid}`,
      platform: override.platform,
      category: override.category,
      image_url: override.imageUrl,
    }));
  const appids = [...new Set([...STOREFRONT_APPIDS, ...adminProducts.map((product) => product.steam_app_id)])];
  const steam = await steamPrices(appids);

  const prices: Record<string, PriceOverview> = {};
  for (const appid of appids) {
    const override = overrides.value.get(appid);
    if (override && !override.active) continue;
    if (override?.priceCentsOverride != null) {
      if (override.priceCentsOverride > 0) prices[appid] = overridePriceOverview(override.priceCentsOverride);
      continue;
    }
    const price = steam.value.get(appid);
    if (price) prices[appid] = price;
  }

  return {
    generated_at: new Date().toISOString(),
    degraded: !overrides.fresh || !stock.fresh || !steam.fresh,
    prices,
    unavailable: [...overrides.value.values()].filter((override) => !override.active).map((override) => override.appid),
    in_stock: stock.value ? [...stock.value].map(Number).filter(Number.isInteger) : null,
    admin_products: adminProducts.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')),
    payments: {
      mode: env.paymentsMode,
      simulated: env.simulatedPayments,
      mercado_pago_public_key: env.paymentsMode === 'mercadopago' ? (env.mercadoPagoPublicKey ?? null) : null,
    },
  };
}

/** Quanto tempo o catálogo montado vale neste processo (a CDN guarda por mais tempo). */
export const CATALOG_TTL_MS = 60_000;
let catalogCache: { expires: number; value: Promise<StorefrontCatalog> } | undefined;

// Mudou o estoque (venda, chaves adicionadas ou zeradas) ou uma regra do admin: a próxima
// vitrine já sai certa, sem esperar o minuto do cache.
onStockChange(() => (catalogCache = undefined));
onCatalogOverridesChange(() => (catalogCache = undefined));

/** Catálogo da vitrine, montado no máximo uma vez por minuto por processo. */
export function storefrontCatalog(): Promise<StorefrontCatalog> {
  if (catalogCache && catalogCache.expires > Date.now()) return catalogCache.value;
  const value = buildStorefrontCatalog();
  // Montagem com problema vale menos tempo: tenta de novo antes.
  catalogCache = { expires: Date.now() + CATALOG_TTL_MS, value };
  value
    .then((catalog) => {
      if (catalog.degraded && catalogCache?.value === value) catalogCache.expires = Date.now() + 15_000;
    })
    .catch(() => {
      if (catalogCache?.value === value) catalogCache = undefined;
    });
  return value;
}

/** Só para os testes: esquece catálogo, regras, estoque e preços guardados. */
export function resetStorefront(): void {
  catalogCache = undefined;
  lastOverrides = undefined;
  lastStock = undefined;
  lastPrices.clear();
}

// ---------------------------------------------------------------------------
// Página de um jogo (uma requisição: detalhes + nota da Steam + estoque)
// ---------------------------------------------------------------------------

export interface StorefrontGame {
  /** `data` de /api/appdetails da Steam, com as regras do admin aplicadas. */
  details: Record<string, unknown>;
  steam_reviews: { total_reviews: number; total_positive: number } | null;
  in_stock: boolean | null;
}

/** Mesmos parâmetros em todo lugar: a página do jogo e os destaques da home dividem o cache da Steam. */
const detailParams = (appid: number) => ({ appids: String(appid), cc: 'br', l: 'portuguese' });

async function steamDetails(appid: number, overrides: Map<number, CatalogOverride>): Promise<Record<string, unknown> | null> {
  const json = applyOverrides(await appDetails(detailParams(appid)), overrides) as AppDetailsResponse;
  const entry = json?.[appid];
  return entry?.success && entry.data && !Array.isArray(entry.data) ? entry.data : null;
}

/** Detalhes de um jogo; null se a Steam não conhece o appid. SteamError se a Steam falhar. */
export async function storefrontGame(appid: number, log: Logger = logger): Promise<StorefrontGame | null> {
  const [overrides, stock] = await Promise.all([overridesWithFallback(), stockWithFallback()]);
  const details = await steamDetails(appid, overrides.value);
  if (!details) return null;

  let steamReviews: StorefrontGame['steam_reviews'] = null;
  try {
    const reviews = (await appReviews(String(appid), {
      json: '1',
      language: 'all',
      purchase_type: 'all',
      num_per_page: '0',
    })) as { query_summary?: { total_reviews?: number; total_positive?: number } };
    const summary = reviews?.query_summary;
    if (summary?.total_reviews) {
      steamReviews = { total_reviews: summary.total_reviews, total_positive: summary.total_positive ?? 0 };
    }
  } catch (error) {
    log.debug('steam reviews unavailable', { appid, error: String((error as Error)?.message ?? error) });
  }

  return {
    details,
    steam_reviews: steamReviews,
    in_stock: stock.value ? stock.value.has(String(appid)) : null,
  };
}

// ---------------------------------------------------------------------------
// Destaques da home (uma requisição para todos os banners)
// ---------------------------------------------------------------------------

export interface StorefrontHighlight {
  short_description: string;
  header_image: string | null;
  screenshot: string | null;
}

export const MAX_HIGHLIGHTS = 12;

/** Texto curto e imagens dos jogos em destaque. Jogo que a Steam não devolve fica de fora. */
export async function storefrontHighlights(appids: number[]): Promise<Record<string, StorefrontHighlight>> {
  const result: Record<string, StorefrontHighlight> = {};
  await Promise.all(
    appids.slice(0, MAX_HIGHLIGHTS).map(async (appid) => {
      try {
        const json = (await appDetails(detailParams(appid))) as AppDetailsResponse;
        const data = json?.[appid]?.data;
        if (!data || Array.isArray(data)) return;
        const screenshots = (data['screenshots'] as { path_full?: string }[] | undefined) ?? [];
        result[appid] = {
          short_description: String(data['short_description'] ?? ''),
          header_image: typeof data['header_image'] === 'string' ? data['header_image'] : null,
          screenshot: screenshots[0]?.path_full ?? null,
        };
      } catch {
        // sem destaque para este jogo: a home usa o que já tem do catálogo
      }
    }),
  );
  return result;
}
