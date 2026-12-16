import { Router } from 'express';
import { z } from 'zod';
import { docIdPattern } from '../config/firestore-utils.js';
import {
  cancelOrderByUser,
  createOrder,
  createOrderSchema,
  getOrderForUser,
  listOrdersForUser,
  payOrderDemo,
  payOrderWithCard,
  reconcilePayment,
  refreshPendingPayment,
  retryOrderEmailIfDue,
  simulateTestPayment,
} from '../services/order.js';
import { getAuthenticatedUserId, requireAuth } from '../middleware/auth.js';
import { HttpError } from '../middleware/error-handler.js';
import { orderCreationLimiter } from '../middleware/rate-limit.js';

export const ordersRouter = Router();

const orderIdSchema = z.string().regex(docIdPattern);

ordersRouter.post('/orders', requireAuth, orderCreationLimiter, async (request, response, next) => {
  try {
    const input = createOrderSchema.parse(request.body);
    const order = await createOrder(getAuthenticatedUserId(request), input, request.log);
    response.status(201).json({ order });
  } catch (error) {
    next(
      error instanceof z.ZodError
        ? new HttpError(400, 'Dados do pedido inválidos.', 'invalid_order_request')
        : error,
    );
  }
});

/** "Meus pedidos" (perfil). */
ordersRouter.get('/orders', requireAuth, async (request, response, next) => {
  try {
    const orders = await listOrdersForUser(getAuthenticatedUserId(request));
    response.json({ orders });
  } catch (error) {
    next(error);
  }
});

/**
 * Consulta um pedido do usuário. Na volta do Mercado Pago o site manda o `payment_id`
 * recebido na URL: o backend confere esse pagamento na API do Mercado Pago antes de
 * responder (necessário em localhost, onde o webhook não chega).
 */
ordersRouter.get('/orders/:id', requireAuth, async (request, response, next) => {
  try {
    const userId = getAuthenticatedUserId(request);
    const orderId = orderIdSchema.parse(request.params['id']);
    const paymentId = z
      .string()
      .regex(/^\d{1,30}$/)
      .optional()
      .parse(request.query['payment_id'] || undefined);

    let order = await getOrderForUser(userId, orderId);
    if (!order) {
      throw new HttpError(404, 'Pedido não encontrado.', 'order_not_found');
    }

    // Pix/boleto pendente: o site consulta aqui de tempos em tempos; o backend pergunta ao Mercado Pago.
    if (order.status === 'payment_pending' && order.payment_mode === 'mercadopago') {
      try {
        await refreshPendingPayment(orderId, request.log.child({ userId }));
        order = (await getOrderForUser(userId, orderId)) ?? order;
      } catch (error) {
        request.log.warn('pending payment refresh failed', { orderId, error });
      }
    }

    let changed = false;
    if (paymentId) {
      const result = await reconcilePayment(paymentId, request.log.child({ userId }));
      if (result && result.orderId !== orderId) {
        request.log.warn('payment belongs to another order', { orderId, paymentId });
        throw new HttpError(409, 'Este pagamento não pertence ao pedido.', 'payment_order_mismatch');
      }
      changed = true;
    }

    // Pago, com as chaves, mas o e-mail falhou: tenta de novo (com intervalo entre tentativas).
    if ((order.status === 'paid' || order.status === 'completed') && !order.email_sent && !order.keys_pending) {
      try {
        changed = (await retryOrderEmailIfDue(orderId, request.log.child({ userId }))) || changed;
      } catch (error) {
        request.log.warn('order email retry failed', { orderId, error });
      }
    }

    response.json({ order: changed ? await getOrderForUser(userId, orderId) : order });
  } catch (error) {
    next(
      error instanceof z.ZodError
        ? new HttpError(400, 'Pedido ou pagamento inválido.', 'invalid_order_query')
        : error,
    );
  }
});

const cardPaymentSchema = z.object({
  token: z.string().trim().regex(/^[A-Za-z0-9-]{16,64}$/),
  paymentMethodId: z.string().trim().regex(/^[a-z0-9_]{2,30}$/),
  installments: z.number().int().min(1).max(12),
});

/** Cartão: o site tokeniza o cartão com o Mercado Pago e manda só o token para cá. */
ordersRouter.post('/orders/:id/card-payment', requireAuth, async (request, response, next) => {
  try {
    const orderId = orderIdSchema.parse(request.params['id']);
    const card = cardPaymentSchema.parse(request.body);
    const order = await payOrderWithCard(getAuthenticatedUserId(request), orderId, card, request.log);
    response.json({ order });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Dados do cartão inválidos.', 'invalid_card_payment') : error);
  }
});

/** Conta de teste do Mercado Pago: confirma um Pix/boleto de teste (que não tem como ser pago). */
ordersRouter.post('/orders/:id/simulate-payment', requireAuth, async (request, response, next) => {
  try {
    const orderId = orderIdSchema.parse(request.params['id']);
    const order = await simulateTestPayment(getAuthenticatedUserId(request), orderId, request.log);
    response.json({ order });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Pedido inválido.', 'invalid_order_id') : error);
  }
});

/** O cliente desistiu (voltou no checkout): cancela o pedido e a cobrança do Pix/boleto. */
ordersRouter.post('/orders/:id/cancel', requireAuth, async (request, response, next) => {
  try {
    const orderId = orderIdSchema.parse(request.params['id']);
    const order = await cancelOrderByUser(getAuthenticatedUserId(request), orderId, request.log);
    response.json({ order });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Pedido inválido.', 'invalid_order_id') : error);
  }
});

/** Pagamento simulado: só existe com PAYMENTS_MODE=demo. */
ordersRouter.post('/orders/:id/demo-pay', requireAuth, async (request, response, next) => {
  try {
    const orderId = orderIdSchema.parse(request.params['id']);
    const order = await payOrderDemo(getAuthenticatedUserId(request), orderId, request.log);
    response.json({ order });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Pedido inválido.', 'invalid_order_id') : error);
  }
});
