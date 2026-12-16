import { Router } from 'express';
import { env } from '../config/env.js';
import { HttpError } from '../middleware/error-handler.js';
import { MercadoPagoService } from '../services/mercadopago.js';
import { reconcileMpOrder, reconcilePayment } from '../services/order.js';

export const webhooksRouter = Router();

/**
 * Notificações do Mercado Pago (Webhooks). Formato:
 *   POST /api/webhooks/mercado-pago?data.id=<paymentId>&type=payment
 *   headers: x-signature: ts=...,v1=...   x-request-id: ...
 * Respostas 2xx encerram as tentativas do Mercado Pago; 5xx fazem ele tentar de novo.
 */
webhooksRouter.post('/webhooks/mercado-pago', async (request, response, next) => {
  const log = request.log.child({ module: 'webhook', provider: 'mercadopago' });
  try {
    if (env.paymentsMode !== 'mercadopago' || !env.mercadoPagoWebhookSecret) {
      throw new HttpError(
        503,
        'Webhook do Mercado Pago não está configurado neste ambiente.',
        'webhook_unavailable',
      );
    }

    const body = (request.body ?? {}) as { type?: unknown; action?: unknown; data?: { id?: unknown } };
    const dataId = String(request.query['data.id'] ?? body.data?.id ?? '');
    const type = String(request.query['type'] ?? body.type ?? request.query['topic'] ?? '');

    if (!dataId) {
      log.warn('webhook without data.id', { type });
      throw new HttpError(400, 'Notificação inválida.', 'invalid_webhook_payload');
    }

    const mercadoPago = new MercadoPagoService();
    const valid = mercadoPago.isValidWebhookSignature({
      dataId,
      requestId: request.header('x-request-id'),
      signature: request.header('x-signature'),
    });
    if (!valid) {
      log.warn('webhook signature rejected', { dataId, type });
      throw new HttpError(401, 'Assinatura de webhook inválida.', 'invalid_webhook_signature');
    }

    log.info('webhook received', { dataId, type, action: body.action });
    // `order`: API de Orders (Checkout Transparente); `payment`: pagamentos avulsos/antigos.
    if (type !== 'payment' && type !== 'order') {
      response.status(200).json({ received: true, ignored: true });
      return;
    }

    // A API /v1/payments só conhece ids numéricos. Pagamentos da API de Orders (PAY...) chegam
    // também pela notificação `order`; consultar /v1/payments daria erro e o Mercado Pago
    // reenviaria a notificação para sempre.
    if (type === 'payment' && !/^\d{1,30}$/.test(dataId)) {
      log.info('webhook payment of the Orders API ignored (handled by the order notification)', { dataId });
      response.status(200).json({ received: true, ignored: true });
      return;
    }

    const result = type === 'order' ? await reconcileMpOrder(dataId, log) : await reconcilePayment(dataId, log);
    response.status(200).json({ received: true, orderStatus: result?.status ?? null });
  } catch (error) {
    next(error);
  }
});
