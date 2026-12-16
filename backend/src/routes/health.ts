import { Router } from 'express';
import { env } from '../config/env.js';

export const healthRouter = Router();

healthRouter.get('/health', (_request, response) => {
  response.json({
    status: 'ok',
    mode: env.appMode,
    payments: env.paymentsMode,
    // Public Key do Mercado Pago (pública por natureza): o site tokeniza o cartão com ela.
    ...(env.paymentsMode === 'mercadopago' ? { mercadoPagoPublicKey: env.mercadoPagoPublicKey ?? null } : {}),
    timestamp: new Date().toISOString(),
  });
});
