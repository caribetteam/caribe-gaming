import { Router } from 'express';
import { env } from '../config/env.js';

export const healthRouter = Router();

healthRouter.get('/health', (_request, response) => {
  response.json({
    status: 'ok',
    mode: env.appMode,
    payments: env.paymentsMode,
    // O site só mostra os botões de "simular pagamento" quando o backend aceita a simulação.
    simulatedPayments: env.simulatedPayments,
    // Public Key do Mercado Pago (pública por natureza): o site tokeniza o cartão com ela.
    ...(env.paymentsMode === 'mercadopago' ? { mercadoPagoPublicKey: env.mercadoPagoPublicKey ?? null } : {}),
    timestamp: new Date().toISOString(),
  });
});
