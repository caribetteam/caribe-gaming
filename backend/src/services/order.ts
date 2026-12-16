import { createHash } from 'node:crypto';
import type { QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { z } from 'zod';
import { env } from '../config/env.js';
import { getDb } from '../config/firebase.js';
import { docIdPattern, nowIso } from '../config/firestore-utils.js';
import { recordAudit } from '../lib/audit.js';
import { logger, type Logger } from '../lib/logger.js';
import { HttpError } from '../middleware/error-handler.js';
import { gerarNumeroPedido } from '../utils/generator.js';
import { priceProduct } from './catalog.js';
import { isEmailConfigured, sendOrderEmail } from './email.js';
import { assertInStock, invalidateStock, prepareStockUpdate } from './stock.js';
import {
  MercadoPagoService,
  cardRejectionMessage,
  mapMpOrderStatus,
  mapPaymentStatus,
  orderPayment,
  paymentInstructions,
  type CardPaymentInput,
  type MercadoPagoOrder,
  type MercadoPagoPayment,
  type PaymentInstructions,
} from './mercadopago.js';

// Preços enviados pelo cliente são ignorados: o total é sempre recalculado no servidor.
export const createOrderSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().trim().min(1).max(160),
        quantity: z.number().int().positive().max(99),
      }),
    )
    .min(1)
    .max(50),
  paymentMethod: z.enum(['pix', 'cartao', 'boleto']),
  idempotencyKey: z.string().trim().min(1).max(200),
  customer: z.object({
    name: z.string().trim().min(3).max(160),
    email: z.string().email().max(320),
    cpfCnpj: z.string().regex(/^\d{11}(\d{3})?$/, 'CPF/CNPJ inválido'),
  }),
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;

export type OrderStatus = 'pending' | 'payment_pending' | 'paid' | 'failed' | 'cancelled' | 'completed';
export type PaymentMode = 'demo' | 'mercadopago' | 'free';

export const orderStatusRank: Record<OrderStatus, number> = {
  pending: 10,
  payment_pending: 20,
  failed: 30,
  cancelled: 30,
  paid: 40,
  completed: 50,
};

const PAID_STATUSES: OrderStatus[] = ['paid', 'completed'];

export interface OrderItem {
  product_id: string;
  name: string;
  image_url: string | null;
  quantity: number;
  unit_price_cents: number;
  /** Preenchidas só depois do pagamento. */
  activation_keys: string[];
  /** Pedidos antigos: chaves inventadas por falta de estoque (o sistema não gera mais). */
  demo_keys?: number;
  /** Chaves pagas que ainda faltam entregar (o estoque acabou entre o pedido e o pagamento). */
  pending_keys?: number;
}

export interface OrderDoc {
  order_number: string;
  user_id: string;
  idempotency_key: string;
  status: OrderStatus;
  total_cents: number;
  payment_method: CreateOrderInput['paymentMethod'];
  payment_mode: PaymentMode;
  customer_name: string;
  customer_email: string;
  items: OrderItem[];
  /** Checkout Pro (fluxo antigo, por redirecionamento). Pedidos novos não usam. */
  mp_preference_id: string | null;
  /** Order na API de Orders do Mercado Pago (Checkout Transparente). */
  mp_order_id?: string | null;
  mp_payment_id: string | null;
  mp_payment_status: string | null;
  payment_url: string | null;
  /** QR code do Pix / linha digitável do boleto, gerados pelo Mercado Pago. */
  payment_data?: PaymentInstructions | null;
  paid_at?: string;
  /** Todas as chaves entregues. Enquanto faltar alguma, fica vazio e keys_pending_products diz quais. */
  keys_assigned_at?: string;
  /** Jogos com chave paga e ainda não entregue; ao importar chaves, o pedido é completado. */
  keys_pending_products?: string[];
  email_sent_at?: string;
  email_error?: string | null;
  cancel_reason?: string;
  created_at: string;
  updated_at: string;
}

/** O que o cliente vê do próprio pedido. Chaves só aparecem depois do pagamento. */
export interface OrderView {
  id: string;
  order_number: string;
  status: OrderStatus;
  total_cents: number;
  payment_method: OrderDoc['payment_method'];
  payment_mode: PaymentMode;
  payment_url: string | null;
  mp_payment_id: string | null;
  /** Pix/boleto do Mercado Pago enquanto o pagamento está pendente. */
  payment_data: PaymentInstructions | null;
  created_at: string;
  paid_at: string | null;
  email_sent: boolean;
  /** Pago, mas aguardando chave (o estoque acabou). As chaves chegam por e-mail. */
  keys_pending: boolean;
  items: {
    product_id: string;
    name: string;
    image_url: string | null;
    quantity: number;
    unit_price_cents: number;
    activation_keys: string[];
  }[];
}

export function toOrderView(id: string, order: OrderDoc): OrderView {
  const showKeys = PAID_STATUSES.includes(order.status) && Boolean(order.keys_assigned_at);
  return {
    id,
    order_number: order.order_number,
    status: order.status,
    total_cents: order.total_cents,
    payment_method: order.payment_method,
    payment_mode: order.payment_mode ?? 'mercadopago',
    payment_url: order.payment_url ?? null,
    mp_payment_id: order.mp_payment_id ?? null,
    payment_data: order.status === 'payment_pending' ? (order.payment_data ?? null) : null,
    created_at: order.created_at,
    paid_at: order.paid_at ?? null,
    email_sent: Boolean(order.email_sent_at),
    keys_pending: (order.keys_pending_products ?? []).length > 0,
    items: (order.items ?? []).map((item) => ({
      product_id: item.product_id,
      name: item.name,
      image_url: item.image_url ?? null,
      quantity: item.quantity,
      unit_price_cents: item.unit_price_cents,
      activation_keys: showKeys ? item.activation_keys : [],
    })),
  };
}

function ordersCollection() {
  return getDb().collection('orders');
}

function orderRank(status: string): number {
  return orderStatusRank[status as OrderStatus] ?? 0;
}

// ---------------------------------------------------------------------------
// Criação
// ---------------------------------------------------------------------------

export async function createOrder(
  userId: string,
  input: CreateOrderInput,
  log: Logger = logger,
): Promise<OrderView> {
  const mercadoPago = new MercadoPagoService();
  if (env.paymentsMode === 'mercadopago') {
    mercadoPago.ensureAvailable();
  }

  // Mesmo usuário + mesma chave = mesmo pedido (repetir o POST não gera cobrança nova).
  const orderId = createHash('sha256').update(`${userId}:${input.idempotencyKey}`).digest('hex').slice(0, 40);
  const orderRef = ordersCollection().doc(orderId);
  const orderLog = log.child({ orderId, userId });

  const existing = await orderRef.get();
  if (existing.exists) {
    orderLog.info('order idempotent replay');
    return toOrderView(orderId, existing.data() as OrderDoc);
  }

  // Mesmo produto repetido no carrinho vira uma linha só.
  const quantities = new Map<string, number>();
  for (const item of input.items) {
    quantities.set(item.productId, Math.min(99, (quantities.get(item.productId) ?? 0) + item.quantity));
  }

  const items: OrderItem[] = [];
  for (const [productId, quantity] of quantities) {
    const product = await priceProduct(productId);
    if (!product) {
      orderLog.warn('order rejected: product unavailable', { productId });
      throw new HttpError(400, `Produto indisponível: ${productId}.`, 'order_product_unavailable');
    }
    items.push({
      product_id: product.productId,
      name: product.name,
      image_url: product.imageUrl,
      quantity,
      unit_price_cents: product.priceCents,
      activation_keys: [],
    });
  }

  // Sem chave em estoque, o jogo não é vendido (o site mostra "Esgotado").
  await assertInStock(items);

  const totalCents = items.reduce((sum, item) => sum + item.unit_price_cents * item.quantity, 0);
  const paymentMode: PaymentMode = totalCents === 0 ? 'free' : env.paymentsMode;

  const now = nowIso();
  const order: OrderDoc = {
    order_number: gerarNumeroPedido(),
    user_id: userId,
    idempotency_key: input.idempotencyKey,
    status: 'pending',
    total_cents: totalCents,
    payment_method: input.paymentMethod,
    payment_mode: paymentMode,
    customer_name: input.customer.name,
    customer_email: input.customer.email.toLowerCase(),
    items,
    mp_preference_id: null,
    mp_payment_id: null,
    mp_payment_status: null,
    payment_url: null,
    created_at: now,
    updated_at: now,
  };

  try {
    // `create` falha se outra requisição com a mesma chave já gravou o pedido.
    await orderRef.create(order);
  } catch {
    const concurrent = await orderRef.get();
    if (concurrent.exists) {
      orderLog.info('order idempotent replay (concurrent)');
      return toOrderView(orderId, concurrent.data() as OrderDoc);
    }
    orderLog.error('order persist failed');
    throw new HttpError(502, 'Não foi possível registrar o pedido.', 'order_persist_failed');
  }
  orderLog.info('order created', {
    orderNumber: order.order_number,
    totalCents,
    paymentMode,
    paymentMethod: input.paymentMethod,
    items: items.map((item) => ({ productId: item.product_id, quantity: item.quantity })),
  });

  // Só itens gratuitos: não há o que cobrar.
  if (paymentMode === 'free') {
    await markOrderPaid(orderId, { actor: 'system', reason: 'Pedido gratuito' }, orderLog);
    return (await getOrderView(orderId))!;
  }

  if (paymentMode === 'demo') {
    const changes = { status: 'payment_pending' as const, updated_at: nowIso() };
    await orderRef.update(changes);
    return toOrderView(orderId, { ...order, ...changes });
  }

  // Cartão: o site tokeniza o cartão e chama POST /orders/:id/card-payment em seguida.
  if (input.paymentMethod === 'cartao') {
    const changes = { status: 'payment_pending' as const, updated_at: nowIso() };
    await orderRef.update(changes);
    orderLog.info('order awaiting card payment');
    return toOrderView(orderId, { ...order, ...changes });
  }

  // Pix e boleto: o Mercado Pago gera o QR code / boleto agora.
  try {
    const mpOrder = await mercadoPago.createOrder({
      orderId,
      totalCents,
      paymentMethod: input.paymentMethod,
    });
    const instructions = paymentInstructions(mpOrder);
    const payment = orderPayment(mpOrder);
    const changes = {
      status: 'payment_pending' as const,
      mp_order_id: mpOrder.id,
      mp_payment_id: payment?.id ?? null,
      mp_payment_status: payment?.status_detail ?? mpOrder.status,
      payment_data: instructions,
      payment_url: instructions?.ticket_url ?? null,
      updated_at: nowIso(),
    };
    await orderRef.update(changes);
    orderLog.info('order awaiting payment', { mpOrderId: mpOrder.id, mpStatus: mpOrder.status });
    return toOrderView(orderId, { ...order, ...changes });
  } catch (error) {
    await orderRef.update({ status: 'failed', updated_at: nowIso() }).catch(() => undefined);
    orderLog.error('order payment setup failed', { error });
    if (error instanceof HttpError) {
      throw error;
    }
    throw new HttpError(502, 'Não foi possível processar o pedido.', 'order_creation_failed');
  }
}

// ---------------------------------------------------------------------------
// Pagamento → entrega
// ---------------------------------------------------------------------------

/**
 * Marca o pedido como pago (demo, gratuito, ou manual pelo admin) e entrega as chaves.
 * Não faz nada se o pedido já estiver pago.
 */
export async function markOrderPaid(
  orderId: string,
  options: { actor: string; reason?: string; paymentId?: string },
  log: Logger = logger,
): Promise<OrderStatus> {
  const db = getDb();
  const ref = ordersCollection().doc(orderId);

  const result = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) {
      throw new HttpError(404, 'Pedido não encontrado.', 'order_not_found');
    }
    const order = snapshot.data() as OrderDoc;
    if (PAID_STATUSES.includes(order.status)) {
      return { changed: false, from: order.status };
    }
    const now = nowIso();
    transaction.update(ref, {
      status: 'paid',
      paid_at: now,
      updated_at: now,
      ...(options.paymentId ? { mp_payment_id: options.paymentId } : {}),
    });
    return { changed: true, from: order.status };
  });

  if (result.changed) {
    await recordAudit(
      {
        actor: options.actor,
        action: 'order.paid',
        target_type: 'order',
        target_id: orderId,
        reason: options.reason,
        details: { from: result.from },
      },
      log,
    );
  }
  await fulfillOrder(orderId, log);
  return 'paid';
}

/**
 * Atribui as chaves do estoque (`key_stock`) e envia o e-mail. Nunca inventa chave: se o
 * estoque acabou entre o pedido e o pagamento, entrega o que tem, marca o que falta em
 * `pending_keys` e completa o pedido quando o admin importar chaves (ver fulfillPendingOrders).
 * Idempotente: pode ser chamada de novo, só preenche o que ainda falta.
 */
export async function fulfillOrder(orderId: string, log: Logger = logger): Promise<void> {
  const db = getDb();
  const ref = ordersCollection().doc(orderId);
  const fulfillLog = log.child({ orderId });

  const assigned = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const order = snapshot.data() as OrderDoc | undefined;
    if (!order || !PAID_STATUSES.includes(order.status) || order.keys_assigned_at) {
      return null;
    }

    // Leituras primeiro (regra das transações do Firestore), depois as escritas.
    const stockPerItem: QueryDocumentSnapshot[][] = [];
    for (const item of order.items) {
      const missing = item.quantity - (item.activation_keys ?? []).length;
      if (missing <= 0) {
        stockPerItem.push([]);
        continue;
      }
      const stock = await transaction.get(
        db
          .collection('key_stock')
          .where('product_id', '==', item.product_id)
          .where('status', '==', 'available')
          .limit(missing),
      );
      stockPerItem.push(stock.docs);
    }
    const updateStock = await prepareStockUpdate(transaction);

    const now = nowIso();
    updateStock(
      order.items
        .map((item, index) => ({ productId: item.product_id, sold: stockPerItem[index]?.length ?? 0 }))
        .filter((delta) => delta.sold > 0)
        .map((delta) => ({ ...delta, available: -delta.sold })),
    );
    const items: OrderItem[] = order.items.map((item, index) => {
      const docs = stockPerItem[index] ?? [];
      for (const doc of docs) {
        transaction.update(doc.ref, { status: 'sold', order_id: orderId, sold_at: now });
      }
      const keys = [...(item.activation_keys ?? []), ...docs.map((doc) => String(doc.get('code')))];
      const { pending_keys: _old, ...rest } = item;
      const pending = item.quantity - keys.length;
      return { ...rest, activation_keys: keys, ...(pending > 0 ? { pending_keys: pending } : {}) };
    });

    const pendingProducts = items.filter((item) => (item.pending_keys ?? 0) > 0).map((item) => item.product_id);
    const complete = pendingProducts.length === 0;
    transaction.update(ref, {
      items,
      keys_pending_products: pendingProducts,
      ...(complete ? { keys_assigned_at: now } : {}),
      updated_at: now,
    });
    return { order: { ...order, items }, complete, pendingProducts };
  });

  if (!assigned) return;
  invalidateStock();

  if (!assigned.complete) {
    fulfillLog.warn('order paid without enough keys: waiting for stock', { products: assigned.pendingProducts });
    return;
  }
  fulfillLog.info('order keys assigned', {
    keys: assigned.order.items.reduce((sum, item) => sum + item.quantity, 0),
  });
  await deliverOrderEmail(orderId, assigned.order, fulfillLog);
}

/** Depois de importar chaves de um jogo: completa os pedidos pagos que esperavam por elas. */
export async function fulfillPendingOrders(productId: string, log: Logger = logger): Promise<number> {
  const snapshot = await ordersCollection().where('keys_pending_products', 'array-contains', productId).get();
  const waiting = snapshot.docs.sort((a, b) => String(a.get('paid_at')).localeCompare(String(b.get('paid_at'))));
  let completed = 0;
  for (const doc of waiting) {
    await fulfillOrder(doc.id, log);
    if ((await getOrderDoc(doc.id))?.keys_assigned_at) completed++;
  }
  return completed;
}

/** Envia (ou reenvia) o e-mail com as chaves e registra o resultado no pedido. */
export async function deliverOrderEmail(
  orderId: string,
  order: OrderDoc,
  log: Logger = logger,
): Promise<boolean> {
  const ref = ordersCollection().doc(orderId);
  if (!isEmailConfigured()) {
    log.warn('order email skipped: EMAILJS_* not configured', { orderId });
    await ref.update({ email_error: 'Envio de e-mail não configurado.' }).catch(() => undefined);
    return false;
  }
  try {
    await sendOrderEmail(
      {
        to: order.customer_email,
        orderNumber: order.order_number,
        totalCents: order.total_cents,
        items: order.items,
      },
      log,
    );
    await ref.update({ email_sent_at: nowIso(), email_error: null });
    return true;
  } catch (error) {
    await ref
      .update({ email_error: error instanceof Error ? error.message : 'Falha no envio.' })
      .catch(() => undefined);
    return false;
  }
}

/** Pagamento simulado (PAYMENTS_MODE=demo). */
export async function payOrderDemo(userId: string, orderId: string, log: Logger = logger): Promise<OrderView> {
  if (env.paymentsMode !== 'demo') {
    throw new HttpError(403, 'Pagamento simulado desativado neste ambiente.', 'demo_payments_disabled');
  }
  const snapshot = await ordersCollection().doc(orderId).get();
  const order = snapshot.data() as OrderDoc | undefined;
  if (!snapshot.exists || !order || order.user_id !== userId) {
    throw new HttpError(404, 'Pedido não encontrado.', 'order_not_found');
  }
  if (order.status === 'cancelled' || order.status === 'failed') {
    throw new HttpError(409, 'Este pedido não pode mais ser pago.', 'order_not_payable');
  }
  await markOrderPaid(orderId, { actor: userId, reason: 'Pagamento simulado (demo)', paymentId: `demo-${Date.now()}` }, log);
  return (await getOrderView(orderId))!;
}

// ---------------------------------------------------------------------------
// Conciliação com o Mercado Pago
// ---------------------------------------------------------------------------

export interface ReconcileResult {
  orderId: string;
  status: OrderStatus;
  changed: boolean;
}

/**
 * Consulta o pagamento NA FONTE (API do Mercado Pago) e avança o pedido ligado a ele
 * pelo external_reference. Idempotente: repetir não muda nada.
 * Retorna null quando o pagamento não pertence a nenhum pedido válido.
 */
export async function reconcilePayment(
  paymentId: string,
  log: Logger = logger,
): Promise<ReconcileResult | null> {
  const payment = await new MercadoPagoService().getPayment(paymentId);
  return applyPayment(payment, log);
}

async function applyPayment(payment: MercadoPagoPayment, log: Logger): Promise<ReconcileResult | null> {
  const orderId = String(payment.external_reference ?? '');
  const payLog = log.child({ paymentId: String(payment.id), orderId, mpStatus: payment.status });

  if (!docIdPattern.test(orderId)) {
    payLog.warn('payment without order reference ignored');
    return null;
  }

  const db = getDb();
  const orderRef = ordersCollection().doc(orderId);

  const result = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) {
      return { kind: 'not_found' as const };
    }
    const order = snapshot.data() as OrderDoc;

    if (Math.round(Number(payment.transaction_amount) * 100) !== order.total_cents) {
      return { kind: 'amount_mismatch' as const, expected: order.total_cents };
    }

    const nextStatus = mapPaymentStatus(payment.status);
    if (!nextStatus || orderRank(nextStatus) <= orderRank(order.status)) {
      return { kind: 'unchanged' as const, status: order.status };
    }

    const now = nowIso();
    transaction.update(orderRef, {
      status: nextStatus,
      mp_payment_id: String(payment.id),
      mp_payment_status: payment.status,
      updated_at: now,
      ...(nextStatus === 'paid' ? { paid_at: now } : {}),
    });
    return { kind: 'updated' as const, from: order.status, status: nextStatus };
  });

  switch (result.kind) {
    case 'not_found':
      payLog.warn('payment references unknown order');
      return null;
    case 'amount_mismatch':
      payLog.error('payment amount does not match order total', {
        paidCents: Math.round(Number(payment.transaction_amount) * 100),
        expectedCents: result.expected,
      });
      return null;
    case 'unchanged':
      payLog.info('payment reconciled, order unchanged', { status: result.status });
      if (PAID_STATUSES.includes(result.status)) {
        await fulfillOrder(orderId, payLog); // garante a entrega se ela falhou antes
      }
      return { orderId, status: result.status, changed: false };
    case 'updated':
      payLog.info('order status updated from payment', { from: result.from, to: result.status });
      await recordAudit(
        {
          actor: 'mercadopago',
          action: `order.${result.status}`,
          target_type: 'order',
          target_id: orderId,
          details: { from: result.from, paymentId: String(payment.id), mpStatus: payment.status },
        },
        payLog,
      );
      if (result.status === 'paid') {
        await fulfillOrder(orderId, payLog);
      }
      return { orderId, status: result.status, changed: true };
  }
}

/**
 * Aplica uma order do Mercado Pago (API de Orders) ao pedido ligado a ela pelo
 * external_reference. Idempotente: repetir não muda nada.
 */
async function applyMpOrder(mpOrder: MercadoPagoOrder, log: Logger): Promise<ReconcileResult | null> {
  const orderId = String(mpOrder.external_reference ?? '');
  const payment = orderPayment(mpOrder);
  const payLog = log.child({ mpOrderId: mpOrder.id, orderId, mpStatus: mpOrder.status });

  if (!docIdPattern.test(orderId)) {
    payLog.warn('mercadopago order without order reference ignored');
    return null;
  }

  const orderRef = ordersCollection().doc(orderId);
  const result = await getDb().runTransaction(async (transaction) => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) {
      return { kind: 'not_found' as const };
    }
    const order = snapshot.data() as OrderDoc;

    if (Math.round(Number(mpOrder.total_amount) * 100) !== order.total_cents) {
      return { kind: 'amount_mismatch' as const, expected: order.total_cents };
    }

    const nextStatus = mapMpOrderStatus(mpOrder.status);
    if (!nextStatus || orderRank(nextStatus) <= orderRank(order.status)) {
      return { kind: 'unchanged' as const, status: order.status };
    }

    const now = nowIso();
    transaction.update(orderRef, {
      status: nextStatus,
      mp_order_id: mpOrder.id,
      mp_payment_id: payment?.id ?? order.mp_payment_id ?? null,
      mp_payment_status: payment?.status_detail ?? mpOrder.status,
      updated_at: now,
      ...(nextStatus === 'paid' ? { paid_at: now } : {}),
    });
    return { kind: 'updated' as const, from: order.status, status: nextStatus };
  });

  switch (result.kind) {
    case 'not_found':
      payLog.warn('mercadopago order references unknown order');
      return null;
    case 'amount_mismatch':
      payLog.error('mercadopago order amount does not match order total', {
        paidCents: Math.round(Number(mpOrder.total_amount) * 100),
        expectedCents: result.expected,
      });
      return null;
    case 'unchanged':
      if (PAID_STATUSES.includes(result.status)) {
        await fulfillOrder(orderId, payLog); // garante a entrega se ela falhou antes
      }
      return { orderId, status: result.status, changed: false };
    case 'updated':
      payLog.info('order status updated from mercadopago order', { from: result.from, to: result.status });
      await recordAudit(
        {
          actor: 'mercadopago',
          action: `order.${result.status}`,
          target_type: 'order',
          target_id: orderId,
          details: { from: result.from, mpOrderId: mpOrder.id, mpStatus: mpOrder.status },
        },
        payLog,
      );
      if (result.status === 'paid') {
        await fulfillOrder(orderId, payLog);
      }
      return { orderId, status: result.status, changed: true };
  }
}

/** Consulta uma order do Mercado Pago pelo id dela (webhook `order`) e aplica ao pedido. */
export async function reconcileMpOrder(mpOrderId: string, log: Logger = logger): Promise<ReconcileResult | null> {
  return applyMpOrder(await new MercadoPagoService().getOrder(mpOrderId), log);
}

/**
 * Pedido ainda pendente com cobrança no Mercado Pago: consulta a order lá e atualiza.
 * É o que o site usa para saber se o Pix/boleto foi pago (o webhook não chega em localhost).
 */
export async function refreshPendingPayment(orderId: string, log: Logger = logger): Promise<void> {
  const order = await getOrderDoc(orderId);
  if (!order?.mp_order_id || order.status !== 'payment_pending' || env.paymentsMode !== 'mercadopago') {
    return;
  }
  await reconcileMpOrder(order.mp_order_id, log);
}

/** Paga o pedido com o cartão tokenizado no site. Cartão recusado: o pedido continua pendente. */
export async function payOrderWithCard(
  userId: string,
  orderId: string,
  card: CardPaymentInput,
  log: Logger = logger,
): Promise<OrderView> {
  const order = await getOrderDoc(orderId);
  if (!order || order.user_id !== userId) {
    throw new HttpError(404, 'Pedido não encontrado.', 'order_not_found');
  }
  if (PAID_STATUSES.includes(order.status)) {
    return toOrderView(orderId, order);
  }
  if (order.payment_mode !== 'mercadopago' || order.payment_method !== 'cartao') {
    throw new HttpError(409, 'Este pedido não é pago com cartão.', 'order_not_card');
  }
  if (order.status !== 'payment_pending') {
    throw new HttpError(409, 'Este pedido não pode mais ser pago.', 'order_not_payable');
  }

  // O estoque pode ter acabado desde que o pedido foi criado: não cobra sem chave.
  await assertInStock(order.items);

  const cardLog = log.child({ orderId, userId });
  const mpOrder = await new MercadoPagoService().createOrder({
    orderId,
    totalCents: order.total_cents,
    paymentMethod: 'cartao',
    card,
  });
  const payment = orderPayment(mpOrder);

  if (mapMpOrderStatus(mpOrder.status) === 'failed') {
    // Recusado: registra o motivo, mas deixa o pedido pendente para tentar outro cartão.
    await ordersCollection()
      .doc(orderId)
      .update({ mp_payment_status: payment?.status_detail ?? mpOrder.status, updated_at: nowIso() });
    cardLog.warn('card payment rejected', { mpOrderId: mpOrder.id, statusDetail: payment?.status_detail });
    throw new HttpError(402, cardRejectionMessage(payment?.status_detail), 'card_rejected');
  }

  await applyMpOrder(mpOrder, cardLog);
  return (await getOrderView(orderId))!;
}

/**
 * Conta de teste do Mercado Pago: o Pix e o boleto de teste não têm como ser pagos de
 * verdade. Este botão do site faz o papel do banco e confirma o pagamento.
 */
export async function simulateTestPayment(userId: string, orderId: string, log: Logger = logger): Promise<OrderView> {
  if (env.paymentsMode !== 'mercadopago') {
    throw new HttpError(409, 'Pagamentos estão em modo demo.', 'simulation_unavailable');
  }
  const order = await getOrderDoc(orderId);
  if (!order || order.user_id !== userId) {
    throw new HttpError(404, 'Pedido não encontrado.', 'order_not_found');
  }
  if (PAID_STATUSES.includes(order.status)) {
    return toOrderView(orderId, order);
  }
  if (order.payment_method === 'cartao' || !order.mp_order_id) {
    throw new HttpError(409, 'Só Pix e boleto do Mercado Pago podem ser simulados.', 'simulation_not_allowed');
  }
  if (order.status !== 'payment_pending') {
    throw new HttpError(409, 'Este pedido não pode mais ser pago.', 'order_not_payable');
  }
  // Só com a conta de teste: com uma conta real, o pagamento tem que ser de verdade.
  await new MercadoPagoService().ensureTestAccount();

  await markOrderPaid(
    orderId,
    {
      actor: userId,
      reason: 'Pagamento simulado (Mercado Pago, conta de teste)',
      ...(order.mp_payment_id ? { paymentId: order.mp_payment_id } : {}),
    },
    log,
  );
  return (await getOrderView(orderId))!;
}

/** Busca no Mercado Pago a cobrança do pedido e aplica o status (botão do admin). */
export async function reconcileOrder(orderId: string, log: Logger = logger): Promise<ReconcileResult | null> {
  const doc = await getOrderDoc(orderId);
  if (doc?.mp_order_id) {
    return reconcileMpOrder(doc.mp_order_id, log);
  }
  const payments = await new MercadoPagoService().searchPaymentsByOrder(orderId);
  const best = payments.find((payment) => payment.status === 'approved') ?? payments[0];
  if (!best) {
    log.info('no payments found for order', { orderId });
    return null;
  }
  return applyPayment(best, log);
}

// ---------------------------------------------------------------------------
// Consultas
// ---------------------------------------------------------------------------

export async function getOrderDoc(orderId: string): Promise<OrderDoc | null> {
  const snapshot = await ordersCollection().doc(orderId).get();
  return snapshot.exists ? (snapshot.data() as OrderDoc) : null;
}

async function getOrderView(orderId: string): Promise<OrderView | null> {
  const order = await getOrderDoc(orderId);
  return order ? toOrderView(orderId, order) : null;
}

export async function getOrderForUser(userId: string, orderId: string): Promise<OrderView | null> {
  const order = await getOrderDoc(orderId);
  if (!order || order.user_id !== userId) {
    return null;
  }
  return toOrderView(orderId, order);
}

export async function listOrdersForUser(userId: string): Promise<OrderView[]> {
  const snapshot = await ordersCollection().where('user_id', '==', userId).get();
  return snapshot.docs
    .map((doc) => toOrderView(doc.id, doc.data() as OrderDoc))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 100);
}
