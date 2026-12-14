import type { ErrorRequestHandler } from 'express';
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

  log.error('unhandled backend error', { error });
  response.status(500).json({
    error: {
      code: 'internal_error',
      message: 'Ocorreu um erro interno. Tente novamente.',
    },
  });
};
