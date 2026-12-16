import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { HttpError, errorHandler, isQuotaExceeded } from './error-handler.js';

/** App mínimo: a rota lança o erro dado e o errorHandler responde. */
function appThatThrows(error: unknown) {
  const app = express();
  app.get('/boom', () => {
    throw error;
  });
  app.use(errorHandler);
  return app;
}

/** Como o Firestore (gRPC) lança quando a cota diária acaba. */
function quotaError() {
  return Object.assign(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'), { code: 8 });
}

describe('errorHandler', () => {
  it('answers 503 with a clear message when the Firestore quota is exceeded', async () => {
    const response = await request(appThatThrows(quotaError())).get('/boom');

    expect(response.status).toBe(503);
    expect(response.body.error).toEqual({
      code: 'database_quota_exceeded',
      message: expect.stringContaining('limite diário'),
    });
  });

  it('keeps HttpError status and message', async () => {
    const response = await request(appThatThrows(new HttpError(409, 'Sem estoque.', 'order_out_of_stock'))).get('/boom');

    expect(response.status).toBe(409);
    expect(response.body.error).toEqual({ code: 'order_out_of_stock', message: 'Sem estoque.' });
  });

  it('hides the details of other unexpected errors', async () => {
    const response = await request(appThatThrows(new Error('segredo interno'))).get('/boom');

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('internal_error');
    expect(JSON.stringify(response.body)).not.toContain('segredo');
  });
});

describe('isQuotaExceeded', () => {
  it('recognizes the gRPC code, the client SDK code and the message', () => {
    expect(isQuotaExceeded(quotaError())).toBe(true);
    expect(isQuotaExceeded({ code: 'resource-exhausted' })).toBe(true);
    expect(isQuotaExceeded(new Error('RESOURCE_EXHAUSTED'))).toBe(true);
    expect(isQuotaExceeded(new Error('outra coisa'))).toBe(false);
    expect(isQuotaExceeded(undefined)).toBe(false);
  });
});
