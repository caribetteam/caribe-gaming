/**
 * Popula a coleção `products` do Firestore com os jogos em destaque.
 * O preço vem da Steam; para fixar um preço próprio use `price_cents_override` no admin.
 * Idempotente: usa o slug como id do documento e faz merge.
 *
 *   npm run seed:products
 */
import { readFile } from 'node:fs/promises';
import { getDb } from '../src/config/firebase.js';

interface SeedProduct {
  slug: string;
  name: string;
  steam_app_id: number;
  category: string;
  platform: string;
  image_url: string;
  active: boolean;
}

const products = JSON.parse(
  await readFile(new URL('./products.seed.json', import.meta.url), 'utf-8'),
) as SeedProduct[];

const db = getDb();
const now = new Date().toISOString();
const batch = db.batch();

for (const product of products) {
  const ref = db.collection('products').doc(product.slug);
  const existing = await ref.get();
  batch.set(
    ref,
    {
      ...product,
      synced_at: now,
      updated_at: now,
      ...(existing.exists ? {} : { created_at: now }),
    },
    { merge: true },
  );
}

await batch.commit();
console.log(`${products.length} produtos gravados no Firestore.`);
