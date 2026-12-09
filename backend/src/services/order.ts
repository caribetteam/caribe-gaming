import { z } from 'zod';
import { HttpError } from '../middleware/error-handler.js';
import { gerarChaveDemonstracao, gerarNumeroPedido } from '../utils/generator.js';
import { AsaasService, asaasBillingType } from './asaas.js';

export const createOrderSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        quantity: z.number().int().positive().max(99),
        unitPriceCents: z.number().int().nonnegative().optional(),
      }),
    )
    .min(1)
    .max(100),
  totalCents: z.number().int().positive().optional(),
  paymentMethod: z.enum(['pix', 'cartao', 'boleto']),
  idempotencyKey: z.string().trim().min(1).max(200),
  customer: z.object({
    name: z.string().trim().min(3).max(160),
    email: z.string().email().max(320),
    cpfCnpj: z.string().regex(/^\d{11}(\d{3})?$/, 'CPF/CNPJ inválido'),
  }),
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;

export interface GeneratedOrderResult {
  orderNumber: string;
  userId: string;
  customerEmail: string;
  totalCents: number;
  paymentMethod: 'pix' | 'cartao' | 'boleto';
  asaasCustomerId: string;
  asaasPaymentId: string;
  items: {
    productId: string;
    quantity: number;
    activationKey: string;
  }[];
}

export async function createOrder(
  userId: string,
  input: CreateOrderInput,
  totalCentsOverride?: number,
): Promise<GeneratedOrderResult> {
  const orderNumber = gerarNumeroPedido();

  const calculatedTotal =
    totalCentsOverride ??
    input.totalCents ??
    input.items.reduce((acc, item) => acc + (item.unitPriceCents ?? 0) * item.quantity, 0);

  if (calculatedTotal <= 0) {
    throw new HttpError(400, 'Valor total do pedido inválido.', 'invalid_order_total');
  }

  try {
    const asaas = new AsaasService();
    const customer = await asaas.createCustomer(input.customer);
    const payment = await asaas.createPayment({
      customerId: customer.id,
      billingType: asaasBillingType(input.paymentMethod),
      valueCents: calculatedTotal,
      description: `Pedido Caribe Gaming ${orderNumber}`,
    });

    const itemsWithKeys = input.items.map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
      activationKey: gerarChaveDemonstracao(),
    }));

    return {
      orderNumber,
      userId,
      customerEmail: input.customer.email,
      totalCents: calculatedTotal,
      paymentMethod: input.paymentMethod,
      asaasCustomerId: customer.id,
      asaasPaymentId: payment.id,
      items: itemsWithKeys,
    };
  } catch (error) {
    if (error instanceof HttpError) {
      throw error;
    }
    throw new HttpError(502, 'Não foi possível processar o pedido.', 'order_creation_failed');
  }
}
