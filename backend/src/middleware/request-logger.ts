import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { logger } from '../lib/logger.js';

const REQUEST_ID = /^[\w.-]{1,100}$/;

/** Dá um id a cada requisição (header x-request-id), expõe `request.log` e registra o resultado. */
export function requestLogger(request: Request, response: Response, next: NextFunction) {
  const incoming = request.header('x-request-id');
  const requestId = incoming && REQUEST_ID.test(incoming) ? incoming : randomUUID();
  const started = process.hrtime.bigint();

  request.requestId = requestId;
  request.log = logger.child({ requestId });
  response.setHeader('x-request-id', requestId);

  // originalUrl mantém o prefixo (/api); a query string fica de fora (pode carregar ids/tokens)
  const path = request.originalUrl.split('?')[0] ?? request.originalUrl;

  response.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
    const context = {
      method: request.method,
      path,
      status: response.statusCode,
      durationMs: Math.round(durationMs * 10) / 10,
      userId: request.userId,
      ip: request.ip,
    };
    if (path === '/health') {
      request.log.debug('request', context);
    } else if (response.statusCode >= 500) {
      request.log.error('request', context);
    } else if (response.statusCode >= 400) {
      request.log.warn('request', context);
    } else {
      request.log.info('request', context);
    }
  });

  next();
}
