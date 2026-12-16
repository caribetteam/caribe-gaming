import { Router } from 'express';
import { z } from 'zod';
import { SteamError } from '../lib/steam.js';
import { HttpError } from '../middleware/error-handler.js';
import { MAX_HIGHLIGHTS, storefrontCatalog, storefrontGame, storefrontHighlights } from '../services/storefront.js';

/**
 * Rotas públicas da vitrine, iguais para todos os visitantes: a CDN (Vercel) guarda a resposta
 * (s-maxage) e serve sem chamar o backend. Muitas visitas = poucas leituras no Firestore.
 */
export const storefrontRouter = Router();

/** Catálogo inteiro: preços, jogos desativados/esgotados, jogos do admin e modo de pagamento. */
storefrontRouter.get('/catalogo', async (_request, response, next) => {
  try {
    const catalog = await storefrontCatalog();
    // O navegador sempre confere (estoque e "fora de venda" mudam pelo painel e têm de aparecer
    // logo); a CDN da Vercel guarda por pouco tempo para aguentar o tráfego.
    response
      .set('Cache-Control', 'no-cache')
      .set('CDN-Cache-Control', catalog.degraded ? 'public, s-maxage=10' : 'public, s-maxage=15, stale-while-revalidate=30')
      .json(catalog);
  } catch (error) {
    next(error);
  }
});

const highlightIds = z
  .string()
  .regex(new RegExp(`^\\d{1,10}(,\\d{1,10}){0,${MAX_HIGHLIGHTS - 1}}$`))
  .transform((value) => [...new Set(value.split(',').map(Number))]);

/** Texto curto e imagens dos banners da home, todos numa requisição. */
storefrontRouter.get('/jogos/destaques', async (request, response, next) => {
  try {
    const ids = highlightIds.parse(request.query['ids']);
    const highlights = await storefrontHighlights(ids);
    response.set('Cache-Control', 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400').json({ highlights });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Lista de jogos inválida.', 'invalid_highlights_query') : error);
  }
});

/** Página de um jogo: detalhes da Steam (com as regras do admin), nota da Steam e estoque. */
storefrontRouter.get('/jogos/:appid', async (request, response, next) => {
  try {
    const appid = Number(z.string().regex(/^\d{1,10}$/).parse(request.params['appid']));
    let game;
    try {
      game = await storefrontGame(appid, request.log);
    } catch (error) {
      if (error instanceof SteamError) {
        throw new HttpError(502, 'Não foi possível consultar a Steam.', 'steam_unavailable');
      }
      throw error;
    }
    if (!game) {
      throw new HttpError(404, 'Jogo não encontrado.', 'game_not_found');
    }
    // Traz o estoque do jogo: mesmo cuidado do catálogo (o navegador sempre confere).
    response
      .set('Cache-Control', 'no-cache')
      .set('CDN-Cache-Control', 'public, s-maxage=15, stale-while-revalidate=30')
      .json(game);
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Jogo inválido.', 'invalid_appid') : error);
  }
});
