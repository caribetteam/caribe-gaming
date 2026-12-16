import { createHash } from 'node:crypto';
import type { QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { z } from 'zod';
import { env } from '../config/env.js';
import { getDb } from '../config/firebase.js';
import { docIdPattern, nowIso, runTransaction } from '../config/firestore-utils.js';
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
  /** Última tentativa de enviar o e-mail das chaves (para reenviar sozinho, com intervalo). */
  email_last_attempt_at?: string;
  email_attempts?: number;
  /** Cobrança no cartão em andamento: impede duas cobranças ao mesmo tempo para o pedido. */
  card_payment_started_at?: string | null;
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
  // Modo demo sem simulação permitida: o pedido nunca poderia ser pago, então nem é criado.
  if (paymentMode === 'demo' && !env.simulatedPayments) {
    orderLog.warn('order rejected: demo payments without simulation allowed');
    throw new HttpError(503, 'Pagamentos não estão configurados neste ambiente.', 'payments_unavailable');
  }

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
  const ref = ordersCollection().doc(orderId);

  const result = await runTransaction(async (transaction) => {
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

  const assigned = await runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const order = snapshot.data() as OrderDoc | undefined;
    if (!order || !PAID_STATUSES.includes(order.status)) {
      return null;
    }
    if (order.keys_assigned_at) {
      return { alreadyDelivered: true as const };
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
    return { alreadyDelivered: false as const, order: { ...order, items }, complete, pendingProducts };
  });

  if (!assigned) return;
  if (assigned.alreadyDelivered) {
    // Chaves já entregues: se o e-mail falhou antes, tenta de novo (com intervalo).
    await retryOrderEmailIfDue(orderId, fulfillLog);
    return;
  }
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

/** Intervalo mínimo entre reenvios automáticos do e-mail das chaves. */
export const EMAIL_RETRY_INTERVAL_MS = 10 * 60_000;
/** Depois disso, só o admin reenvia (botão "reenviar e-mail"). */
export const EMAIL_MAX_AUTO_ATTEMPTS = 5;

/**
 * Pedido pago, com todas as chaves, mas o e-mail não saiu: reenvia, no máximo uma vez a cada
 * EMAIL_RETRY_INTERVAL_MS e até EMAIL_MAX_AUTO_ATTEMPTS tentativas. A tentativa é reservada numa
 * transação, para duas requisições ao mesmo tempo não mandarem o e-mail duas vezes.
 */
export async function retryOrderEmailIfDue(orderId: string, log: Logger = logger): Promise<boolean> {
  const ref = ordersCollection().doc(orderId);
  const claimed = await runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const order = snapshot.data() as OrderDoc | undefined;
    if (!order || !PAID_STATUSES.includes(order.status) || !order.keys_assigned_at || order.email_sent_at) {
      return null;
    }
    const attempts = order.email_attempts ?? 0;
    const last = Date.parse(order.email_last_attempt_at ?? '');
    if (attempts >= EMAIL_MAX_AUTO_ATTEMPTS || (Number.isFinite(last) && Date.now() - last < EMAIL_RETRY_INTERVAL_MS)) {
      return null;
    }
    const now = nowIso();
    transaction.update(ref, { email_last_attempt_at: now, email_attempts: attempts + 1 });
    return { ...order, email_last_attempt_at: now, email_attempts: attempts + 1 };
  });
  if (!claimed) return false;
  log.info('retrying order email', { orderId, attempt: claimed.email_attempts });
  return deliverOrderEmail(orderId, claimed, log, { countAttempt: false });
}

/** Envia (ou reenvia) o e-mail com as chaves e registra o resultado no pedido. */
export async function deliverOrderEmail(
  orderId: string,
  order: OrderDoc,
  log: Logger = logger,
  options: { countAttempt?: boolean } = {},
): Promise<boolean> {
  const ref = ordersCollection().doc(orderId);
  const attempt =
    options.countAttempt === false
      ? {}
      : { email_last_attempt_at: nowIso(), email_attempts: (order.email_attempts ?? 0) + 1 };
  if (!isEmailConfigured()) {
    log.warn('order email skipped: EMAILJS_* not configured', { orderId });
    await ref.update({ ...attempt, email_error: 'Envio de e-mail não configurado.' }).catch(() => undefined);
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
    await ref.update({ ...attempt, email_sent_at: nowIso(), email_error: null });
    return true;
  } catch (error) {
    await ref
      .update({ ...attempt, email_error: error instanceof Error ? error.message : 'Falha no envio.' })
      .catch(() => undefined);
    return false;
  }
}

/** Simular pagamento entrega chaves sem dinheiro: só onde ALLOW_SIMULATED_PAYMENTS permite. */
function assertSimulationAllowed(): void {
  if (!env.simulatedPayments) {
    throw new HttpError(403, 'Pagamento simulado desativado neste ambiente.', 'simulated_payments_disabled');
  }
}

/** Pagamento simulado (PAYMENTS_MODE=demo). */
export async function payOrderDemo(userId: string, orderId: string, log: Logger = logger): Promise<OrderView> {
  if (env.paymentsMode !== 'demo') {
    throw new HttpError(403, 'Pagamento simulado desativado neste ambiente.', 'demo_payments_disabled');
  }
  assertSimulationAllowed();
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

  const orderRef = ordersCollection().doc(orderId);

  const result = await runTransaction(async (transaction) => {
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
  const result = await runTransaction(async (transaction) => {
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
  const ref = ordersCollection().doc(orderId);

  // Reserva o pedido para esta cobrança (transação): duas chamadas ao mesmo tempo (clique
  // duplo, duas abas, nova tentativa) não podem cobrar o cartão duas vezes.
  const claim = await runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const order = snapshot.data() as OrderDoc | undefined;
    if (!order || order.user_id !== userId) {
      throw new HttpError(404, 'Pedido não encontrado.', 'order_not_found');
    }
    if (PAID_STATUSES.includes(order.status)) {
      return { alreadyPaid: true as const, order };
    }
    if (order.payment_mode !== 'mercadopago' || order.payment_method !== 'cartao') {
      throw new HttpError(409, 'Este pedido não é pago com cartão.', 'order_not_card');
    }
    if (order.status !== 'payment_pending') {
      throw new HttpError(409, 'Este pedido não pode mais ser pago.', 'order_not_payable');
    }
    if (isCardPaymentInProgress(order)) {
      throw new HttpError(
        409,
        'Já existe um pagamento com cartão em andamento para este pedido. Aguarde alguns segundos.',
        'card_payment_in_progress',
      );
    }
    const now = nowIso();
    transaction.update(ref, { card_payment_started_at: now, updated_at: now });
    return { alreadyPaid: false as const, order };
  });
  if (claim.alreadyPaid) {
    return toOrderView(orderId, claim.order);
  }
  const { order } = claim;
  const cardLog = log.child({ orderId, userId });

  try {
    // O estoque pode ter acabado desde que o pedido foi criado: não cobra sem chave.
    await assertInStock(order.items);

    const mpOrder = await new MercadoPagoService().createOrder({
      orderId,
      totalCents: order.total_cents,
      paymentMethod: 'cartao',
      card,
    });
    const payment = orderPayment(mpOrder);

    if (mapMpOrderStatus(mpOrder.status) === 'failed') {
      // Recusado: registra o motivo, mas deixa o pedido pendente para tentar outro cartão.
      await ref.update({ mp_payment_status: payment?.status_detail ?? mpOrder.status, updated_at: nowIso() });
      cardLog.warn('card payment rejected', { mpOrderId: mpOrder.id, statusDetail: payment?.status_detail });
      throw new HttpError(402, cardRejectionMessage(payment?.status_detail), 'card_rejected');
    }

    await applyMpOrder(mpOrder, cardLog);
  } finally {
    await ref.update({ card_payment_started_at: null }).catch(() => undefined);
  }
  return (await getOrderView(orderId))!;
}

/** Quanto tempo uma cobrança no cartão segura o pedido (bem mais que o timeout de 20 s do Mercado Pago). */
export const CARD_PAYMENT_LOCK_MS = 90_000;

function isCardPaymentInProgress(order: OrderDoc): boolean {
  const started = Date.parse(order.card_payment_started_at ?? '');
  return Number.isFinite(started) && Date.now() - started < CARD_PAYMENT_LOCK_MS;
}

// ---------------------------------------------------------------------------
// Cancelamento
// ---------------------------------------------------------------------------

/**
 * Cancela um pedido não pago, pelo cliente ("voltar" no checkout) ou pelo admin.
 * Também cancela a cobrança no Mercado Pago, para o QR code / boleto antigo deixar de valer.
 * Se o Mercado Pago disser que já foi pago, o pedido segue como pago e nada é cancelado.
 */
export async function cancelOrder(
  orderId: string,
  options: { actor: string; reason: string; userId?: string; allowFailed?: boolean },
  log: Logger = logger,
): Promise<OrderDoc> {
  const cancelLog = log.child({ orderId, actor: options.actor });
  const order = await getOrderDoc(orderId);
  if (!order || (options.userId && order.user_id !== options.userId)) {
    throw new HttpError(404, 'Pedido não encontrado.', 'order_not_found');
  }
  if (order.status === 'cancelled' && options.userId) {
    return order; // o cliente repetiu o pedido de cancelamento
  }
  const cancellable: OrderStatus[] = ['pending', 'payment_pending', ...(options.allowFailed ? ['failed' as const] : [])];
  assertCancellable(order, cancellable);

  if (order.mp_order_id && order.status === 'payment_pending' && env.paymentsMode === 'mercadopago') {
    const mercadoPago = new MercadoPagoService();
    try {
      await mercadoPago.cancelOrder(order.mp_order_id);
      cancelLog.info('mercadopago order cancelled', { mpOrderId: order.mp_order_id });
    } catch (error) {
      // Pode ter sido pago agora mesmo: confere antes de cancelar aqui.
      cancelLog.warn('mercadopago order cancel failed', { mpOrderId: order.mp_order_id, error });
      await reconcileMpOrder(order.mp_order_id, cancelLog).catch(() => null);
    }
  }

  const ref = ordersCollection().doc(orderId);
  const result = await runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const current = snapshot.data() as OrderDoc;
    assertCancellable(current, cancellable);
    transaction.update(ref, { status: 'cancelled', cancel_reason: options.reason, updated_at: nowIso() });
    return { from: current.status };
  });

  await recordAudit(
    {
      actor: options.actor,
      action: 'order.cancelled',
      target_type: 'order',
      target_id: orderId,
      reason: options.reason,
      details: { from: result.from },
    },
    cancelLog,
  );
  return (await getOrderDoc(orderId))!;
}

function assertCancellable(order: OrderDoc, cancellable: OrderStatus[]): void {
  if (PAID_STATUSES.includes(order.status)) {
    throw new HttpError(409, 'O pagamento deste pedido já foi confirmado.', 'order_already_paid');
  }
  if (!cancellable.includes(order.status)) {
    throw new HttpError(409, 'Só pedidos não pagos podem ser cancelados.', 'order_not_cancellable');
  }
  if (isCardPaymentInProgress(order)) {
    throw new HttpError(409, 'Há um pagamento com cartão em andamento para este pedido.', 'card_payment_in_progress');
  }
}

/** Cliente desistiu (voltou no checkout): cancela o próprio pedido não pago. */
export async function cancelOrderByUser(userId: string, orderId: string, log: Logger = logger): Promise<OrderView> {
  const order = await cancelOrder(orderId, { actor: userId, userId, reason: 'Cancelado pelo cliente no checkout' }, log);
  return toOrderView(orderId, order);
}

/**
 * Conta de teste do Mercado Pago: o Pix e o boleto de teste não têm como ser pagos de
 * verdade. Este botão do site faz o papel do banco e confirma o pagamento.
 */
export async function simulateTestPayment(userId: string, orderId: string, log: Logger = logger): Promise<OrderView> {
  if (env.paymentsMode !== 'mercadopago') {
    throw new HttpError(409, 'Pagamentos estão em modo demo.', 'simulation_unavailable');
  }
  assertSimulationAllowed();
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
