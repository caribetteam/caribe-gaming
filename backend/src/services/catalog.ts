import { getDb } from '../config/firebase.js';
import { HttpError } from '../middleware/error-handler.js';
import { logger } from '../lib/logger.js';
import { SteamError, steamPrice } from '../lib/steam.js';

/**
 * Regras de catálogo do admin sobre os jogos da Steam (coleção `products`):
 * - `active: false`  → jogo fora de venda
 * - `price_cents_override` → preço próprio no lugar do preço da Steam
 * Sem documento em `products`, vale o preço atual da Steam.
 */

export interface CatalogOverride {
  docId: string;
  appid: number;
  active: boolean;
  priceCentsOverride: number | null;
  name: string | null;
  imageUrl: string | null;
}

const log = logger.child({ module: 'catalog' });
const TTL_MS = 60_000;
let cache: { expires: number; value: Promise<Map<number, CatalogOverride>> } | undefined;

export function invalidateCatalogOverrides(): void {
  cache = undefined;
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

/** Preço que o cliente paga por um jogo (Steam AppID), ou null se não está à venda. */
export async function priceProduct(productId: string): Promise<PricedProduct | null> {
  if (!/^\d{1,10}$/.test(productId)) return null;
  const appid = Number(productId);

  const override = (await catalogOverrides()).get(appid);
  if (override && !override.active) return null;

  let steam;
  try {
    steam = await steamPrice(appid);
  } catch (error) {
    if (error instanceof SteamError) {
      throw new HttpError(502, 'Não foi possível consultar o preço na Steam. Tente novamente.', 'steam_unavailable');
    }
    throw error;
  }
  if (!steam && override?.priceCentsOverride == null) return null;

  return {
    productId,
    appid,
    name: override?.name ?? steam?.name ?? `App ${appid}`,
    imageUrl: override?.imageUrl ?? steamCover(appid),
    priceCents: override?.priceCentsOverride ?? steam!.priceCents,
  };
}
