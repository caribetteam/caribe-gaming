import type { DocumentSnapshot, QuerySnapshot, Transaction } from 'firebase-admin/firestore';
import { getDb } from './firebase.js';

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

/** Cota diária do Firestore esgotada (plano Spark: zera à meia-noite do Pacífico, ~05:00 BRT). */
export function isQuotaExceeded(error: unknown): boolean {
  const candidate = error as { code?: unknown; message?: unknown } | null | undefined;
  return (
    candidate?.code === 8 ||
    candidate?.code === 'resource-exhausted' ||
    String(candidate?.message ?? '').includes('RESOURCE_EXHAUSTED')
  );
}

const TRANSACTION_ATTEMPTS = 5;
const ABORTED = 10;

/**
 * Transação do Firestore que falha RÁPIDO quando a cota acaba. O runTransaction padrão
 * repete erros RESOURCE_EXHAUSTED com espera crescente por minutos, e a tela fica parada em
 * "Publicando..."/"Processando...". Aqui só repete conflito entre transações (ABORTED); cota
 * esgotada vai direto para o error handler (503 com mensagem clara).
 */
export async function runTransaction<T>(fn: (transaction: Transaction) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let thrownByFn: unknown;
    try {
      return await getDb().runTransaction(
        async (transaction) => {
          try {
            return await fn(transaction);
          } catch (error) {
            thrownByFn = error;
            throw error;
          }
        },
        { maxAttempts: 1 },
      );
    } catch (error) {
      // o erro de dentro (ex.: HttpError 409, cota) vale mais que o do rollback
      const cause = thrownByFn ?? error;
      const code = (cause as { code?: unknown } | null)?.code;
      if (!isQuotaExceeded(cause) && code === ABORTED && attempt < TRANSACTION_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** attempt + Math.random() * 25));
        continue;
      }
      throw cause;
    }
  }
}
