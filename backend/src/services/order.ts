import { createHash } from 'node:crypto';
import { z } from 'zod';
import { getDb } from '../config/firebase.js';
import { docIdPattern, nowIso } from '../config/firestore-utils.js';
import { logger, type Logger } from '../lib/logger.js';
import { HttpError } from '../middleware/error-handler.js';
import { gerarChaveDemonstracao, gerarNumeroPedido } from '../utils/generator.js';
import { MercadoPagoService, mapPaymentStatus } from './mercadopago.js';

// Preços enviados pelo cliente são ignorados: o total é sempre recalculado a partir de `products`.
export const createOrderSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().trim().min(1).max(160),
        quantity: z.number().int().positive().max(99),
      }),
    )
    .min(1)
    .max(100),
  paymentMethod: z.enum(['pix', 'cartao', 'boleto']),
  idempotencyKey: z.string().trim().min(1).max(200),
  customer: z.object({
    name: z.string().trim().min(3).max(160),
    email: z.string().email().max(320),
    cpfCnpj: z.string().regex(/^\d{11}(\d{3})?$/, 'CPF/CNPJ inválido'),
  }),
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;

export interface OrderItem {
  product_id: string;
  name: string;
  quantity: number;
  unit_price_cents: number;
  activation_keys: string[];
}

export type OrderStatus = 'pending' | 'payment_pending' | 'paid' | 'failed' | 'cancelled' | 'completed';

export const orderStatusRank: Record<OrderStatus, number> = {
  pending: 10,
  payment_pending: 20,
  failed: 30,
  cancelled: 30,
  paid: 40,
  completed: 50,
};

export interface OrderDoc {
  order_number: string;
  user_id: string;
  idempotency_key: string;
  status: OrderStatus;
  total_cents: number;
  payment_method: CreateOrderInput['paymentMethod'];
  payment_provider: 'mercadopago';
  customer_email: string;
  items: OrderItem[];
  mp_preference_id: string | null;
  mp_payment_id: string | null;
  mp_payment_status: string | null;
  payment_url: string | null;
  paid_at?: string;
  created_at: string;
  updated_at: string;
}

export interface CreatedOrder {
  id: string;
  order_number: string;
  status: OrderStatus;
  total_cents: number;
  payment_method: OrderDoc['payment_method'];
  mp_payment_id: string | null;
  payment_url: string | null;
}

function toCreatedOrder(id: string, order: OrderDoc): CreatedOrder {
  return {
    id,
    order_number: order.order_number,
    status: order.status,
    total_cents: order.total_cents,
    payment_method: order.payment_method,
    mp_payment_id: order.mp_payment_id ?? null,
    payment_url: order.payment_url,
  };
}

interface ResolvedProduct {
  id: string;
  name: string;
  price_cents: number;
}

/** Aceita o id do documento em `products` ou o Steam App ID (o que o frontend envia hoje). */
async function resolveProduct(productId: string): Promise<ResolvedProduct | null> {
  const products = getDb().collection('products');
  let snapshot = await products.doc(productId).get();
  if (!snapshot.exists && /^\d+$/.test(productId)) {
    const bySteamId = await products.where('steam_app_id', '==', Number(productId)).limit(1).get();
    snapshot = bySteamId.docs[0] ?? snapshot;
  }
  const data = snapshot.data();
  if (!snapshot.exists || !data || data['active'] !== true) {
    return null;
  }
  return { id: snapshot.id, name: data['name'], price_cents: data['price_cents'] };
}

export async function createOrder(
  userId: string,
  input: CreateOrderInput,
  log: Logger = logger,
): Promise<CreatedOrder> {
  const mercadoPago = new MercadoPagoService();
  mercadoPago.ensureAvailable();

  const db = getDb();
  // Mesmo usuário + mesma chave = mesmo pedido (repetir o POST não gera cobrança nova).
  const orderId = createHash('sha256').update(`${userId}:${input.idempotencyKey}`).digest('hex').slice(0, 40);
  const orderRef = db.collection('orders').doc(orderId);
  const orderLog = log.child({ orderId, userId });

  const existing = await orderRef.get();
  if (existing.exists) {
    orderLog.info('order idempotent replay');
    return toCreatedOrder(orderId, existing.data() as OrderDoc);
  }

  const items: OrderItem[] = [];
  for (const item of input.items) {
    const product = await resolveProduct(item.productId);
    if (!product) {
      orderLog.warn('order rejected: product unavailable', { productId: item.productId });
      throw new HttpError(400, `Produto indisponível: ${item.productId}.`, 'order_product_unavailable');
    }
    items.push({
      product_id: product.id,
      name: product.name,
      quantity: item.quantity,
      unit_price_cents: product.price_cents,
      activation_keys: Array.from({ length: item.quantity }, () => gerarChaveDemonstracao()),
    });
  }

  const totalCents = items.reduce((sum, item) => sum + item.unit_price_cents * item.quantity, 0);
  if (totalCents <= 0) {
    throw new HttpError(400, 'Valor total do pedido inválido.', 'invalid_order_total');
  }

  const now = nowIso();
  const order: OrderDoc = {
    order_number: gerarNumeroPedido(),
    user_id: userId,
    idempotency_key: input.idempotencyKey,
    status: 'pending',
    total_cents: totalCents,
    payment_method: input.paymentMethod,
    payment_provider: 'mercadopago',
    customer_email: input.customer.email,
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
      return toCreatedOrder(orderId, concurrent.data() as OrderDoc);
    }
    orderLog.error('order persist failed');
    throw new HttpError(502, 'Não foi possível registrar o pedido.', 'order_persist_failed');
  }
  orderLog.info('order created', {
    orderNumber: order.order_number,
    totalCents,
    paymentMethod: input.paymentMethod,
    items: items.map((item) => ({ productId: item.product_id, quantity: item.quantity })),
  });

  try {
    const preference = await mercadoPago.createPreference({
      orderId,
      orderNumber: order.order_number,
      paymentMethod: input.paymentMethod,
      payer: input.customer,
      // Itens gratuitos não passam pelo gateway (o Mercado Pago recusa preço 0).
      items: items
        .filter((item) => item.unit_price_cents > 0)
        .map((item) => ({
          id: item.product_id,
          title: item.name,
          quantity: item.quantity,
          unitPriceCents: item.unit_price_cents,
        })),
    });

    const changes = {
      status: 'payment_pending' as const,
      mp_preference_id: preference.id,
      payment_url: mercadoPago.checkoutUrl(preference),
      updated_at: nowIso(),
    };
    await orderRef.update(changes);
    orderLog.info('order awaiting payment', { preferenceId: preference.id });
    return toCreatedOrder(orderId, { ...order, ...changes });
  } catch (error) {
    await orderRef.update({ status: 'failed', updated_at: nowIso() }).catch(() => undefined);
    orderLog.error('order payment setup failed', { error });
    if (error instanceof HttpError) {
      throw error;
    }
    throw new HttpError(502, 'Não foi possível processar o pedido.', 'order_creation_failed');
  }
}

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
  const orderId = String(payment.external_reference ?? '');
  const payLog = log.child({ paymentId, orderId, mpStatus: payment.status });

  if (!docIdPattern.test(orderId)) {
    payLog.warn('payment without order reference ignored');
    return null;
  }

  const db = getDb();
  const orderRef = db.collection('orders').doc(orderId);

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
      return { orderId, status: result.status, changed: false };
    case 'updated':
      payLog.info('order status updated from payment', { from: result.from, to: result.status });
      return { orderId, status: result.status, changed: true };
  }
}

function orderRank(status: string): number {
  return orderStatusRank[status as OrderStatus] ?? 0;
}

export async function getOrderForUser(userId: string, orderId: string): Promise<CreatedOrder | null> {
  const snapshot = await getDb().collection('orders').doc(orderId).get();
  const order = snapshot.data() as OrderDoc | undefined;
  if (!snapshot.exists || !order || order.user_id !== userId) {
    return null;
  }
  return toCreatedOrder(orderId, order);
}
