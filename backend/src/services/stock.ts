import { createHash } from 'node:crypto';
import type { Transaction } from 'firebase-admin/firestore';
import { env } from '../config/env.js';
import { getDb } from '../config/firebase.js';
import { nowIso, runTransaction } from '../config/firestore-utils.js';
import { logger, type Logger } from '../lib/logger.js';
import { HttpError } from '../middleware/error-handler.js';
import { STOREFRONT_APPIDS } from '../data/storefront-appids.js';
import { productLabel } from './catalog.js';
import { isStockEmailConfigured, sendStockAlertEmail } from './email.js';

/**
 * Estoque de chaves (coleção `key_stock`) e avisos de "voltou ao estoque" (`stock_alerts`).
 * Jogo sem chave disponível não é vendido: o site mostra "Esgotado" e o cliente pode
 * pedir um aviso por e-mail, enviado quando o admin importar chaves.
 */

// ---------------------------------------------------------------------------
// Resumo do estoque: um documento só (`stock_summary/current`) com as contagens por jogo.
// Ler as chaves uma a uma custava ~1 leitura por chave a cada consulta e estourou a cota
// diária do Firestore (plano Spark: 50 mil leituras). O resumo custa 1 leitura.
// Ele é atualizado na venda (dentro da transação) e ao importar/apagar chaves.
// ---------------------------------------------------------------------------

export interface StockCounts {
  available: number;
  sold: number;
}

type StockSummary = Map<string, StockCounts>;

const STOCK_TTL_MS = 30_000;
let stockCache: { expires: number; value: Promise<StockSummary> } | undefined;

const summaryRef = () => getDb().collection('stock_summary').doc('current');

/** Quem guarda algo montado a partir do estoque (o catálogo da vitrine) e precisa esquecer. */
const stockListeners = new Set<() => void>();

export function onStockChange(listener: () => void): void {
  stockListeners.add(listener);
}

export function invalidateStock(): void {
  stockCache = undefined;
  for (const listener of stockListeners) listener();
}

function toSummary(data: Record<string, unknown> | undefined): StockSummary {
  const products = (data?.['products'] ?? {}) as Record<string, Partial<StockCounts>>;
  return new Map(
    Object.entries(products).map(([id, counts]) => [
      id,
      { available: Math.max(0, Number(counts.available) || 0), sold: Math.max(0, Number(counts.sold) || 0) },
    ]),
  );
}

function toDoc(summary: StockSummary) {
  return { products: Object.fromEntries(summary), updated_at: nowIso() };
}

/**
 * Monta o resumo do zero com contagens agregadas por jogo (~1 leitura a cada 1000 chaves,
 * por jogo), sem ler as chaves uma a uma. Usado quando o resumo ainda não existe.
 */
export async function rebuildStockSummary(log: Logger = logger): Promise<StockSummary> {
  const db = getDb();
  const products = await db.collection('products').select('steam_app_id').get();
  const ids = new Set<string>([
    ...STOREFRONT_APPIDS.map(String),
    ...products.docs.map((doc) => String(doc.get('steam_app_id'))).filter((id) => /^\d+$/.test(id)),
  ]);
  const summary: StockSummary = new Map();
  const keys = db.collection('key_stock');
  const list = [...ids];
  for (let index = 0; index < list.length; index += 25) {
    await Promise.all(
      list.slice(index, index + 25).map(async (id) => {
        const [available, sold] = await Promise.all([
          keys.where('product_id', '==', id).where('status', '==', 'available').count().get(),
          keys.where('product_id', '==', id).where('status', '==', 'sold').count().get(),
        ]);
        const counts = { available: available.data().count, sold: sold.data().count };
        if (counts.available || counts.sold) summary.set(id, counts);
      }),
    );
  }
  await summaryRef().set(toDoc(summary));
  // Só refaz a conta das mesmas chaves: o estoque não mudou, a vitrine montada continua certa.
  stockCache = undefined;
  log.info('stock summary rebuilt', { products: summary.size });
  return summary;
}

/** Contagens por jogo (do resumo; se ele não existir, monta). Cache de 30 s. */
export function stockSummary(): Promise<StockSummary> {
  if (stockCache && stockCache.expires > Date.now()) return stockCache.value;
  const value = summaryRef()
    .get()
    .then((snapshot) => (snapshot.exists ? toSummary(snapshot.data()) : rebuildStockSummary()))
    .catch((error) => {
      stockCache = undefined;
      throw error;
    });
  stockCache = { expires: Date.now() + STOCK_TTL_MS, value };
  return value;
}

/** Chaves disponíveis por jogo (só jogos com pelo menos uma). */
export async function availableKeysByProduct(): Promise<Map<string, number>> {
  const summary = await stockSummary();
  return new Map([...summary].filter(([, counts]) => counts.available > 0).map(([id, counts]) => [id, counts.available]));
}

type StockDelta = { productId: string; available?: number; sold?: number };

/**
 * Dentro de uma transação: lê o resumo (fazer antes de qualquer escrita) e devolve a
 * função que grava as mudanças. Sem resumo ainda, não grava: ele será montado do zero.
 */
export async function prepareStockUpdate(transaction: Transaction): Promise<(deltas: StockDelta[]) => void> {
  const snapshot = await transaction.get(summaryRef());
  return (deltas) => {
    if (!snapshot.exists || deltas.length === 0) return;
    const summary = toSummary(snapshot.data());
    for (const delta of deltas) {
      const current = summary.get(delta.productId) ?? { available: 0, sold: 0 };
      summary.set(delta.productId, {
        available: Math.max(0, current.available + (delta.available ?? 0)),
        sold: Math.max(0, current.sold + (delta.sold ?? 0)),
      });
    }
    transaction.set(summaryRef(), toDoc(summary));
  };
}

/** Atualiza o resumo fora de uma venda (chaves importadas ou apagadas). */
export async function adjustStock(deltas: StockDelta[]): Promise<void> {
  if (deltas.length === 0) return;
  await runTransaction(async (transaction) => {
    const apply = await prepareStockUpdate(transaction as Transaction);
    apply(deltas);
  });
  invalidateStock();
}

/** Contagem exata (sem cache) das chaves disponíveis de um jogo. */
export async function availableKeys(productId: string): Promise<number> {
  const snapshot = await getDb()
    .collection('key_stock')
    .where('product_id', '==', productId)
    .where('status', '==', 'available')
    .count()
    .get();
  return snapshot.data().count;
}

/** Recusa o pedido se faltar chave para algum item. */
export async function assertInStock(items: { product_id: string; name: string; quantity: number }[]): Promise<void> {
  for (const item of items) {
    const available = await availableKeys(item.product_id);
    if (available < item.quantity) {
      throw new HttpError(
        409,
        available === 0
          ? `${item.name} está sem estoque no momento.`
          : `${item.name}: só temos ${available} chave(s) em estoque.`,
        'order_out_of_stock',
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Avisos "voltou ao estoque"
// ---------------------------------------------------------------------------

interface StockAlertDoc {
  product_id: string;
  email: string;
  created_at: string;
  notified_at: string | null;
}

const alerts = () => getDb().collection('stock_alerts');

/** Guarda o pedido de aviso. Repetir o mesmo e-mail para o mesmo jogo não duplica. */
export async function createStockAlert(productId: string, email: string): Promise<void> {
  const normalized = email.trim().toLowerCase();
  const id = createHash('sha256').update(`${productId}:${normalized}`).digest('hex').slice(0, 40);
  const doc: StockAlertDoc = { product_id: productId, email: normalized, created_at: nowIso(), notified_at: null };
  await alerts().doc(id).set(doc);
}

/** Quantas pessoas esperam aviso, por jogo. */
export async function waitingAlertsByProduct(): Promise<Map<string, number>> {
  const snapshot = await alerts().where('notified_at', '==', null).select('product_id').get();
  const counts = new Map<string, number>();
  for (const doc of snapshot.docs) {
    const id = String(doc.get('product_id'));
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/**
 * Manda o aviso para quem pediu, se o jogo tem chave disponível.
 * Sem o modelo de e-mail configurado, os avisos continuam guardados para depois.
 */
export async function notifyStockAlerts(productId: string, log: Logger = logger): Promise<number> {
  if (!isStockEmailConfigured()) {
    log.warn('stock alerts kept: EMAILJS_STOCK_TEMPLATE_ID not configured', { productId });
    return 0;
  }
  if ((await availableKeys(productId)) === 0) return 0;

  const pending = await alerts().where('product_id', '==', productId).where('notified_at', '==', null).get();
  if (pending.empty) return 0;

  const label = await productLabel(productId);
  const gameUrl = `${env.publicAppUrl}/produto/${productId}`;
  let sent = 0;
  for (const doc of pending.docs) {
    try {
      await sendStockAlertEmail(
        { to: String(doc.get('email')), gameName: label.name, gameUrl, imageUrl: label.imageUrl },
        log,
      );
      await doc.ref.update({ notified_at: nowIso() });
      sent++;
    } catch {
      // fica pendente e é tentado de novo na próxima importação
    }
  }
  log.info('stock alerts sent', { productId, sent, pending: pending.size });
  return sent;
}
