import { getDb } from '../config/firebase.js';
import { HttpError } from '../middleware/error-handler.js';
import { logger } from '../lib/logger.js';
import { SteamError, steamPrice, type SteamPrice } from '../lib/steam.js';
import { STOREFRONT_APPIDS } from '../data/storefront-appids.js';

/**
 * Regras de catálogo do admin sobre os jogos da Steam (coleção `products`):
 * - `active: false`  → jogo fora de venda
 * - `price_cents_override` → preço próprio no lugar do preço da Steam
 * Sem documento em `products`, vale o preço atual da Steam, mas só para jogos da vitrine
 * (CATALOGO do site, copiado em data/storefront-appids.ts). Outros jogos da Steam não são vendidos.
 */

const STOREFRONT = new Set(STOREFRONT_APPIDS);

export interface CatalogOverride {
  docId: string;
  appid: number;
  active: boolean;
  priceCentsOverride: number | null;
  name: string | null;
  imageUrl: string | null;
  platform: string | null;
  category: string | null;
}

const log = logger.child({ module: 'catalog' });
const TTL_MS = 60_000;
let cache: { expires: number; value: Promise<Map<number, CatalogOverride>> } | undefined;

/** Quem guarda algo montado a partir das regras do admin (o catálogo da vitrine) e precisa esquecer. */
const overridesListeners = new Set<() => void>();

export function onCatalogOverridesChange(listener: () => void): void {
  overridesListeners.add(listener);
}

export function invalidateCatalogOverrides(): void {
  cache = undefined;
  for (const listener of overridesListeners) listener();
}

export function catalogOverrides(): Promise<Map<number, CatalogOverride>> {
  if (cache && cache.expires > Date.now()) return cache.value;

  const value = getDb()
    .collection('products')
    .get()
    .then((snapshot) => {
      const map = new Map<number, CatalogOverride>();
      for (const doc of snapshot.docs) {
        const data = doc.data();
        const appid = Number(data['steam_app_id']);
        if (!Number.isInteger(appid) || appid <= 0) continue;
        map.set(appid, {
          docId: doc.id,
          appid,
          active: data['active'] !== false,
          priceCentsOverride:
            typeof data['price_cents_override'] === 'number' ? data['price_cents_override'] : null,
          name: typeof data['name'] === 'string' ? data['name'] : null,
          imageUrl: typeof data['image_url'] === 'string' ? data['image_url'] : null,
          platform: typeof data['platform'] === 'string' ? data['platform'] : null,
          category: typeof data['category'] === 'string' ? data['category'] : null,
        });
      }
      return map;
    })
    .catch((error) => {
      cache = undefined;
      log.error('catalog overrides load failed', { error });
      throw error;
    });

  cache = { expires: Date.now() + TTL_MS, value };
  return value;
}

export interface PricedProduct {
  productId: string;
  appid: number;
  name: string;
  imageUrl: string;
  priceCents: number;
}

export const steamCover = (appid: number) =>
  `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/library_600x900.jpg`;

/**
 * Último preço que a Steam confirmou, por jogo (coleção `steam_prices`, só o backend lê e grava).
 * Usado quando a Steam falha na hora da compra, para não bloquear o pedido.
 * O preço continua vindo do servidor: nunca do navegador.
 */
const LAST_KNOWN_COLLECTION = 'steam_prices';
/** Até quanto tempo um preço salvo ainda vale para cobrar. */
export const LAST_KNOWN_MAX_AGE_MS = 24 * 60 * 60_000;
/** Regrava o mesmo preço no máximo uma vez por hora (só para renovar a data). */
const LAST_KNOWN_REFRESH_MS = 60 * 60_000;
const lastSaved = new Map<number, { priceCents: number; name: string; at: number }>();

/** Só para testes. */
export function clearLastKnownPrices(): void {
  lastSaved.clear();
}

function rememberSteamPrice(appid: number, steam: SteamPrice): void {
  const now = Date.now();
  const prev = lastSaved.get(appid);
  if (prev && prev.priceCents === steam.priceCents && prev.name === steam.name && now - prev.at < LAST_KNOWN_REFRESH_MS) {
    return;
  }
  lastSaved.set(appid, { priceCents: steam.priceCents, name: steam.name, at: now });
  getDb()
    .collection(LAST_KNOWN_COLLECTION)
    .doc(String(appid))
    .set({ appid, name: steam.name, price_cents: steam.priceCents, updated_at: new Date(now).toISOString() })
    .catch((error) => {
      lastSaved.delete(appid);
      log.warn('last known steam price save failed', { appid, error });
    });
}

async function lastKnownSteamPrice(appid: number): Promise<SteamPrice | null> {
  try {
    const snapshot = await getDb().collection(LAST_KNOWN_COLLECTION).doc(String(appid)).get();
    const data = snapshot.data();
    if (!data) return null;
    const priceCents = data['price_cents'];
    const name = data['name'];
    const updatedAt = Date.parse(String(data['updated_at']));
    if (typeof priceCents !== 'number' || typeof name !== 'string' || !Number.isFinite(updatedAt)) return null;
    const ageMs = Date.now() - updatedAt;
    if (ageMs > LAST_KNOWN_MAX_AGE_MS) {
      log.warn('last known steam price too old', { appid, ageMs });
      return null;
    }
    return { name, priceCents };
  } catch (error) {
    log.error('last known steam price load failed', { appid, error });
    return null;
  }
}

/** Preço atual da Steam; se ela falhar, o último preço confirmado (até 24 h). */
async function steamPriceWithFallback(appid: number): Promise<SteamPrice | null> {
  try {
    const steam = await steamPrice(appid);
    if (steam) rememberSteamPrice(appid, steam);
    return steam;
  } catch (error) {
    if (!(error instanceof SteamError)) throw error;
    const saved = await lastKnownSteamPrice(appid);
    if (saved) {
      log.warn('steam unavailable, using last known price', { appid, status: error.status, priceCents: saved.priceCents });
      return saved;
    }
    throw new HttpError(502, 'Não foi possível consultar o preço na Steam. Tente novamente.', 'steam_unavailable');
  }
}

/** O jogo está na loja (vitrine ou admin) e à venda? Não consulta a Steam. */
export async function isSellable(productId: string): Promise<boolean> {
  if (!/^\d{1,10}$/.test(productId)) return false;
  const appid = Number(productId);
  const override = (await catalogOverrides()).get(appid);
  return override ? override.active : STOREFRONT.has(appid);
}

/** Nome e capa de um jogo, sem consultar a Steam (para e-mails e listas). */
export async function productLabel(productId: string): Promise<{ name: string; imageUrl: string }> {
  const appid = Number(productId);
  const override = (await catalogOverrides().catch(() => new Map<number, CatalogOverride>())).get(appid);
  const name = override?.name ?? (await steamPrice(appid).catch(() => null))?.name ?? `Jogo ${productId}`;
  return { name, imageUrl: override?.imageUrl ?? steamCover(appid) };
}

/** Preço que o cliente paga por um jogo (Steam AppID), ou null se não está à venda. */
export async function priceProduct(productId: string): Promise<PricedProduct | null> {
  if (!/^\d{1,10}$/.test(productId)) return null;
  const appid = Number(productId);

  const override = (await catalogOverrides()).get(appid);
  if (override ? !override.active : !STOREFRONT.has(appid)) return null;

  // Com preço próprio do admin, a Steam só serve para o nome (e só se o admin não deu um).
  if (override?.priceCentsOverride != null) {
    let steamName: string | undefined;
    if (!override.name) {
      steamName = (await steamPrice(appid).catch(() => null))?.name;
    }
    return {
      productId,
      appid,
      name: override.name ?? steamName ?? `App ${appid}`,
      imageUrl: override.imageUrl ?? steamCover(appid),
      priceCents: override.priceCentsOverride,
    };
  }

  const steam = await steamPriceWithFallback(appid);
  if (!steam) return null;

  return {
    productId,
    appid,
    name: override?.name ?? steam.name,
    imageUrl: override?.imageUrl ?? steamCover(appid),
    priceCents: steam.priceCents,
  };
}
