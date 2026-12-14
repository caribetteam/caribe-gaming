import { Router } from 'express';
import { z } from 'zod';
import { docIdPattern } from '../config/firestore-utils.js';
import { createOrder, createOrderSchema, getOrderForUser, reconcilePayment } from '../services/order.js';
import { getAuthenticatedUserId, requireAuth } from '../middleware/auth.js';
import { HttpError } from '../middleware/error-handler.js';

export const ordersRouter = Router();

ordersRouter.post('/orders', requireAuth, async (request, response, next) => {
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

/**
 * Consulta um pedido do usuário. Na volta do Mercado Pago o site manda o `payment_id`
 * recebido na URL: o backend confere esse pagamento na API do Mercado Pago antes de
 * responder (necessário em localhost, onde o webhook não chega).
 */
ordersRouter.get('/orders/:id', requireAuth, async (request, response, next) => {
  try {
    const userId = getAuthenticatedUserId(request);
    const orderId = z.string().regex(docIdPattern).parse(request.params['id']);
    const paymentId = z
      .string()
      .regex(/^\d{1,30}$/)
      .optional()
      .parse(request.query['payment_id'] || undefined);

    const order = await getOrderForUser(userId, orderId);
    if (!order) {
      throw new HttpError(404, 'Pedido não encontrado.', 'order_not_found');
    }

    if (paymentId) {
      const result = await reconcilePayment(paymentId, request.log.child({ userId }));
      if (result && result.orderId !== orderId) {
        request.log.warn('payment belongs to another order', { orderId, paymentId });
        throw new HttpError(409, 'Este pagamento não pertence ao pedido.', 'payment_order_mismatch');
      }
    }

    response.json({ order: paymentId ? await getOrderForUser(userId, orderId) : order });
  } catch (error) {
    next(
      error instanceof z.ZodError
        ? new HttpError(400, 'Pedido ou pagamento inválido.', 'invalid_order_query')
        : error,
    );
  }
});
