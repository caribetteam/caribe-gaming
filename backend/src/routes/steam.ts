import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../middleware/error-handler.js';
import { appDetails, appReviews, SteamError, storeBrowseItems } from '../lib/steam.js';
import { catalogOverrides } from '../services/catalog.js';

const brl = (cents: number) =>
  (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\u00a0/g, ' ');

type AppDetailsResponse = Record<string, { success?: boolean; data?: Record<string, unknown> }>;

/**
 * Aplica as regras do admin sobre a resposta da Steam, para o site mostrar exatamente
 * o preço que o backend cobra: preço próprio substitui o da Steam; jogo desativado
 * fica sem preço e marcado como fora de estoque.
 */
async function applyOverrides(data: unknown): Promise<unknown> {
  const overrides = await catalogOverrides().catch(() => new Map());
  if (overrides.size === 0 || !data || typeof data !== 'object') return data;

  const copy: AppDetailsResponse = structuredClone(data as AppDetailsResponse);
  for (const [appid, entry] of Object.entries(copy)) {
    const override = overrides.get(Number(appid));
    if (!override || !entry?.data) continue;
    if (!override.active) {
      delete entry.data['price_overview'];
      entry.data['caribe_indisponivel'] = true;
    } else if (override.priceCentsOverride != null) {
      entry.data['price_overview'] = {
        currency: 'BRL',
        initial: override.priceCentsOverride,
        final: override.priceCentsOverride,
        discount_percent: 0,
        initial_formatted: '',
        final_formatted: brl(override.priceCentsOverride),
      };
      if (override.priceCentsOverride === 0) entry.data['is_free'] = true;
    }
  }
  return copy;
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
    response.set('Cache-Control', 'public, max-age=60').json(await applyOverrides(data));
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
    response.set('Cache-Control', 'public, max-age=3600').json(data);
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Consulta inválida.', 'invalid_steam_query') : error);
  }
});

steamRouter.get('/steam/browse', async (request, response, next) => {
  try {
    const inputJson = z.string().min(2).max(2000).parse(request.query['input_json']);
    JSON.parse(inputJson); // rejeita lixo antes de chamar a Steam
    const data = await storeBrowseItems(inputJson).catch(sendSteamError);
    response.set('Cache-Control', 'public, max-age=86400').json(data);
  } catch (error) {
    next(
      error instanceof z.ZodError || error instanceof SyntaxError
        ? new HttpError(400, 'Consulta inválida.', 'invalid_steam_query')
        : error,
    );
  }
});
