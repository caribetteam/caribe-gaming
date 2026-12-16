import type { Request } from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { HttpError } from './error-handler.js';

const isTest = Boolean(process.env['VITEST']);

function limitError(message: string) {
  return (request: Request, _response: unknown, next: (error: unknown) => void) => {
    request.log.warn('rate limit exceeded', { path: request.originalUrl.split('?')[0], userId: request.userId });
    next(new HttpError(429, message, 'rate_limited'));
  };
}

// Usuário logado conta pelo uid; anônimo, pelo IP.
const byUserOrIp = (request: Request) => request.userId ?? ipKeyGenerator(request.ip ?? '');

/** Limite geral da API, por IP. O webhook do Mercado Pago fica de fora. */
export const apiLimiter = rateLimit({
  windowMs: 60_000,
  limit: 300,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skip: (request) => isTest || request.path.startsWith('/webhooks/'),
  handler: limitError('Muitas requisições. Aguarde um pouco e tente de novo.'),
});

/** Criação de pedidos: evita abuso de cobranças e de consultas à Steam. */
export const orderCreationLimiter = rateLimit({
  windowMs: 10 * 60_000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skip: () => isTest,
  keyGenerator: byUserOrIp,
  handler: limitError('Muitos pedidos em pouco tempo. Aguarde alguns minutos.'),
});

/** "Avise-me quando chegar": evita encher a fila de avisos (e de e-mails). */
export const stockAlertLimiter = rateLimit({
  windowMs: 10 * 60_000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skip: () => isTest,
  keyGenerator: byUserOrIp,
  handler: limitError('Muitos pedidos de aviso em pouco tempo. Aguarde alguns minutos.'),
});

/** Avaliações: evita spam. */
export const reviewLimiter = rateLimit({
  windowMs: 10 * 60_000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skip: () => isTest,
  keyGenerator: byUserOrIp,
  handler: limitError('Muitas avaliações em pouco tempo. Aguarde alguns minutos.'),
});
