import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../config/firebase.js';
import { docsWithId, withId } from '../config/firestore-utils.js';
import { HttpError } from '../middleware/error-handler.js';

const slugSchema = z.string().trim().min(1).max(160);

export interface ProductDoc {
  slug: string;
  name: string;
  description?: string | null;
  steam_app_id?: number | null;
  price_cents_override?: number | null;
  category?: string | null;
  platform?: string | null;
  image_url?: string | null;
  active: boolean;
  created_at?: string;
  updated_at?: string;
}

function publicProduct(product: ProductDoc & { id: string }) {
  return {
    id: product.id,
    slug: product.slug,
    name: product.name,
    steam_app_id: product.steam_app_id ?? null,
    // null = vale o preço atual da Steam (ver /api/steam/appdetails)
    price_cents_override: product.price_cents_override ?? null,
    category: product.category ?? null,
    platform: product.platform ?? null,
    image_url: product.image_url ?? null,
    active: product.active,
  };
}

export const productsRouter = Router();

// O site busca esta lista a cada visita: sem cache, cada visita custaria uma leitura por jogo
// na cota diária do Firestore. Mudanças do admin aparecem em até 1 minuto.
const LIST_TTL_MS = 60_000;
let listCache: { expires: number; value: ReturnType<typeof publicProduct>[] } | undefined;

export function invalidateProductsList(): void {
  listCache = undefined;
}

productsRouter.get('/products', async (_request, response, next) => {
  try {
    if (listCache && listCache.expires > Date.now()) {
      response.set('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=600').json({ products: listCache.value });
      return;
    }
    let products;
    try {
      const snapshot = await getDb().collection('products').where('active', '==', true).get();
      products = docsWithId<ProductDoc>(snapshot);
    } catch {
      throw new HttpError(502, 'Não foi possível carregar os produtos.', 'products_read_failed');
    }

    products.sort((a, b) => a.name.localeCompare(b.name));
    const list = products.map(publicProduct);
    listCache = { expires: Date.now() + LIST_TTL_MS, value: list };
    response.set('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=600').json({ products: list });
  } catch (error) {
    next(error);
  }
});

productsRouter.get('/products/:slug', async (request, response, next) => {
  try {
    const slug = slugSchema.parse(request.params['slug']);
    let snapshot;
    try {
      snapshot = await getDb()
        .collection('products')
        .where('slug', '==', slug)
        .where('active', '==', true)
        .limit(1)
        .get();
    } catch {
      throw new HttpError(502, 'Não foi possível carregar o produto.', 'product_read_failed');
    }
    const doc = snapshot.docs[0];
    if (!doc) {
      throw new HttpError(404, 'Produto não encontrado.', 'product_not_found');
    }

    response.json({ product: publicProduct(withId<ProductDoc>(doc)) });
  } catch (error) {
    next(
      error instanceof z.ZodError
        ? new HttpError(400, 'Slug de produto inválido.', 'invalid_product_slug')
        : error,
    );
  }
});
