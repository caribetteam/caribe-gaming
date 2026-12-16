import type { ErrorRequestHandler } from 'express';
import { isQuotaExceeded } from '../config/firestore-utils.js';
import { logger } from '../lib/logger.js';

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code = 'request_error',
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/** Erro de cota do Firestore/gRPC (código 8 = RESOURCE_EXHAUSTED). */
export { isQuotaExceeded };

export const errorHandler: ErrorRequestHandler = (error, request, response, _next) => {
  const log = request.log ?? logger;
  if (error instanceof HttpError) {
    // 4xx já aparece no log da requisição; 5xx merece o motivo detalhado.
    if (error.statusCode >= 500) {
      log.error('request failed', { code: error.code, message: error.message });
    } else {
      log.debug('request rejected', { code: error.code, message: error.message });
    }
    response.status(error.statusCode).json({
      error: {
        code: error.code,
        message: error.message,
      },
    });
    return;
  }

  if (isQuotaExceeded(error)) {
    // Plano gratuito do Firestore (Spark): a cota diária zera à meia-noite do horário do Pacífico.
    log.error('firestore quota exceeded', { message: String((error as Error)?.message ?? error) });
    response.status(503).json({
      error: {
        code: 'database_quota_exceeded',
        message: 'A loja atingiu o limite diário de uso do banco de dados. Tente novamente mais tarde.',
      },
    });
    return;
  }

  log.error('unhandled backend error', { error });
  response.status(500).json({
    error: {
      code: 'internal_error',
      message: 'Ocorreu um erro interno. Tente novamente.',
    },
  });
};
