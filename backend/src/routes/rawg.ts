import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { HttpError } from '../middleware/error-handler.js';

const log = logger.child({ module: 'rawg' });

const gameIdSchema = z.union([
  z.coerce.number().int().positive(),
  z.string().trim().min(1).max(160),
]);

export const rawgRouter = Router();

const RAWG_TIMEOUT_MS = 10_000;

async function proxyRawg(path: string, response: Parameters<NonNullable<Parameters<Router['get']>[1]>>[1]) {
  if (!env.rawgApiKey) {
    throw new HttpError(503, 'Detalhes externos de jogos indisponíveis.', 'rawg_unavailable');
  }

  const url = new URL(`${env.rawgApiUrl.replace(/\/$/, '')}${path}`);
  url.searchParams.set('key', env.rawgApiKey);
  const started = Date.now();
  let upstream: Response;
  try {
    // Sem limite, um RAWG travado deixaria a requisição pendurada.
    upstream = await fetch(url, { signal: AbortSignal.timeout(RAWG_TIMEOUT_MS) });
  } catch (error) {
    log.error('rawg unavailable', { path, durationMs: Date.now() - started, error });
    throw new HttpError(502, 'Não foi possível carregar os dados externos do jogo.', 'rawg_unavailable');
  }
  const context = { path, status: upstream.status, durationMs: Date.now() - started };

  if (!upstream.ok) {
    log.error('rawg request failed', context);
    throw new HttpError(502, 'Não foi possível carregar os dados externos do jogo.', 'rawg_request_failed');
  }

  log.debug('rawg request', context);
  response.json(await upstream.json());
}

rawgRouter.get('/rawg/games/:id', async (request, response, next) => {
  try {
    const id = gameIdSchema.parse(request.params['id']);
    await proxyRawg(`/games/${encodeURIComponent(String(id))}`, response);
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, 'Identificador de jogo inválido.', 'invalid_rawg_game')
      : error);
  }
});

rawgRouter.get('/rawg/games/:id/screenshots', async (request, response, next) => {
  try {
    const id = gameIdSchema.parse(request.params['id']);
    await proxyRawg(`/games/${encodeURIComponent(String(id))}/screenshots`, response);
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, 'Identificador de jogo inválido.', 'invalid_rawg_game')
      : error);
  }
});
