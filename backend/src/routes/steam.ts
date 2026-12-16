import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../middleware/error-handler.js';
import { appDetails, appReviews, SteamError, storeBrowseItems } from '../lib/steam.js';
import { catalogOverrides } from '../services/catalog.js';
import { applyOverrides } from '../services/storefront.js';

/** Regras do admin sobre a resposta da Steam (o site mostra o mesmo preço que o backend cobra). */
async function withOverrides(data: unknown): Promise<unknown> {
  const overrides = await catalogOverrides().catch(() => new Map());
  return applyOverrides(data, overrides);
}

/**
 * Proxy da Steam para o site (substitui o proxy de desenvolvimento /steam e /webapi,
 * que não existia em produção). Só repassa parâmetros conhecidos e guarda em cache.
 */
export const steamRouter = Router();

const appidList = z.string().regex(/^\d{1,10}(,\d{1,10}){0,99}$/);
const shortParam = z.string().regex(/^[\w,]{1,60}$/).optional();

function sendSteamError(error: unknown): never {
  if (error instanceof SteamError) {
    throw new HttpError(502, 'Não foi possível consultar a Steam.', 'steam_unavailable');
  }
  throw error;
}

steamRouter.get('/steam/appdetails', async (request, response, next) => {
  try {
    const params = z
      .object({ appids: appidList, cc: shortParam, l: shortParam, filters: shortParam })
      .parse(request.query);
    const data = await appDetails(params).catch(sendSteamError);
    response.set('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=3600').json(await withOverrides(data));
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Consulta inválida.', 'invalid_steam_query') : error);
  }
});

steamRouter.get('/steam/appreviews/:appid', async (request, response, next) => {
  try {
    const appid = z.string().regex(/^\d{1,10}$/).parse(request.params['appid']);
    const params = z
      .object({
        json: shortParam,
        language: shortParam,
        purchase_type: shortParam,
        num_per_page: shortParam,
      })
      .parse(request.query);
    const data = await appReviews(appid, params).catch(sendSteamError);
    response.set('Cache-Control', 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400').json(data);
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Consulta inválida.', 'invalid_steam_query') : error);
  }
});

steamRouter.get('/steam/browse', async (request, response, next) => {
  try {
    const inputJson = z.string().min(2).max(2000).parse(request.query['input_json']);
    JSON.parse(inputJson); // rejeita lixo antes de chamar a Steam
    const data = await storeBrowseItems(inputJson).catch(sendSteamError);
    response.set('Cache-Control', 'public, max-age=86400, s-maxage=86400').json(data);
  } catch (error) {
    next(
      error instanceof z.ZodError || error instanceof SyntaxError
        ? new HttpError(400, 'Consulta inválida.', 'invalid_steam_query')
        : error,
    );
  }
});
