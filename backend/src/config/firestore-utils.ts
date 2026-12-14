import type { DocumentSnapshot, QuerySnapshot } from 'firebase-admin/firestore';

export type WithId<T> = T & { id: string };

export function withId<T>(snapshot: DocumentSnapshot): WithId<T> {
  return { id: snapshot.id, ...(snapshot.data() as T) };
}

export function docsWithId<T>(snapshot: QuerySnapshot): WithId<T>[] {
  return snapshot.docs.map((doc) => withId<T>(doc));
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Firestore document ids: non-empty and without '/'. */
export const docIdPattern = /^[^/]{1,1500}$/;

export interface ProductSummary {
  slug: string;
  name: string;
  image_url: string | null;
  price_cents_override: number | null;
}

/** Busca slug/nome/imagem/preço dos produtos referenciados (equivalente ao join `products(...)`). */
export async function loadProductSummaries(
  db: import('firebase-admin/firestore').Firestore,
  productIds: string[],
): Promise<Map<string, ProductSummary | null>> {
  const unique = [...new Set(productIds)];
  const result = new Map<string, ProductSummary | null>();
  if (unique.length === 0) {
    return result;
  }
  const snapshots = await db.getAll(...unique.map((id) => db.collection('products').doc(id)));
  for (const snapshot of snapshots) {
    const data = snapshot.data();
    result.set(
      snapshot.id,
      data
        ? {
            slug: data['slug'],
            name: data['name'],
            image_url: data['image_url'] ?? null,
            price_cents_override: data['price_cents_override'] ?? null,
          }
        : null,
    );
  }
  return result;
}
