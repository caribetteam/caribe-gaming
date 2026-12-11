import { createHash } from 'node:crypto';
import { z } from 'zod';
import { getDb } from '../config/firebase.js';
import { nowIso } from '../config/firestore-utils.js';
import { HttpError } from '../middleware/error-handler.js';
import { gerarChaveDemonstracao, gerarNumeroPedido } from '../utils/generator.js';
import { AsaasService, asaasBillingType } from './asaas.js';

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

export interface OrderDoc {
  order_number: string;
  user_id: string;
  idempotency_key: string;
  status: 'pending' | 'payment_pending' | 'paid' | 'failed' | 'cancelled' | 'completed';
  total_cents: number;
  payment_method: CreateOrderInput['paymentMethod'];
  customer_email: string;
  items: OrderItem[];
  asaas_customer_id: string | null;
  asaas_payment_id: string | null;
  payment_url: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreatedOrder {
  id: string;
  order_number: string;
  status: OrderDoc['status'];
  total_cents: number;
  payment_method: OrderDoc['payment_method'];
  asaas_payment_id: string | null;
  payment_url: string | null;
}

function toCreatedOrder(id: string, order: OrderDoc): CreatedOrder {
  return {
    id,
    order_number: order.order_number,
    status: order.status,
    total_cents: order.total_cents,
    payment_method: order.payment_method,
    asaas_payment_id: order.asaas_payment_id,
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

export async function createOrder(userId: string, input: CreateOrderInput): Promise<CreatedOrder> {
  const asaas = new AsaasService();
  asaas.ensureAvailable();

  const db = getDb();
  // Mesmo usuário + mesma chave = mesmo pedido (repetir o POST não gera cobrança nova).
  const orderId = createHash('sha256').update(`${userId}:${input.idempotencyKey}`).digest('hex').slice(0, 40);
  const orderRef = db.collection('orders').doc(orderId);

  const existing = await orderRef.get();
  if (existing.exists) {
    return toCreatedOrder(orderId, existing.data() as OrderDoc);
  }

  const items: OrderItem[] = [];
  for (const item of input.items) {
    const product = await resolveProduct(item.productId);
    if (!product) {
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
    customer_email: input.customer.email,
    items,
    asaas_customer_id: null,
    asaas_payment_id: null,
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
      return toCreatedOrder(orderId, concurrent.data() as OrderDoc);
    }
    throw new HttpError(502, 'Não foi possível registrar o pedido.', 'order_persist_failed');
  }

  try {
    const customer = await asaas.createCustomer(input.customer);
    const payment = await asaas.createPayment({
      customerId: customer.id,
      billingType: asaasBillingType(input.paymentMethod),
      valueCents: totalCents,
      description: `Pedido Caribe Gaming ${order.order_number}`,
    });

    const changes = {
      status: 'payment_pending' as const,
      asaas_customer_id: customer.id,
      asaas_payment_id: payment.id,
      payment_url: payment.invoiceUrl ?? payment.bankSlipUrl ?? null,
      updated_at: nowIso(),
    };
    await orderRef.update(changes);
    return toCreatedOrder(orderId, { ...order, ...changes });
  } catch (error) {
    await orderRef.update({ status: 'failed', updated_at: nowIso() }).catch(() => undefined);
    if (error instanceof HttpError) {
      throw error;
    }
    throw new HttpError(502, 'Não foi possível processar o pedido.', 'order_creation_failed');
  }
}
