import { Router } from 'express';
import { z } from 'zod';
import { getAdminAuth } from '../config/firebase.js';
import { getAuthenticatedUserId, requireAuth } from '../middleware/auth.js';
import { HttpError } from '../middleware/error-handler.js';
import { stockAlertLimiter } from '../middleware/rate-limit.js';
import { isSellable } from '../services/catalog.js';
import { availableKeysByProduct, createStockAlert } from '../services/stock.js';

export const stockRouter = Router();

/** Jogos com chave disponível. O site marca os outros como "Esgotado". */
stockRouter.get('/stock', async (_request, response, next) => {
  try {
    let inStock: string[];
    try {
      inStock = [...(await availableKeysByProduct()).keys()];
    } catch {
      throw new HttpError(502, 'Não foi possível consultar o estoque.', 'stock_read_failed');
    }
    response.set('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=300').json({ in_stock: inStock });
  } catch (error) {
    next(error);
  }
});

const alertSchema = z.object({
  product_id: z.string().regex(/^\d{1,10}$/),
});

/**
 * "Avise-me quando chegar": só logado, e o aviso vai para o e-mail da própria conta.
 * Assim ninguém cadastra o e-mail de outra pessoa para receber avisos.
 */
stockRouter.post('/stock-alerts', requireAuth, stockAlertLimiter, async (request, response, next) => {
  try {
    const input = alertSchema.parse(request.body);
    if (!(await isSellable(input.product_id))) {
      throw new HttpError(404, 'Este jogo não está na loja.', 'product_not_found');
    }
    let email: string | undefined;
    try {
      email = (await getAdminAuth().getUser(getAuthenticatedUserId(request))).email ?? undefined;
    } catch {
      throw new HttpError(502, 'Não foi possível registrar o aviso. Tente novamente.', 'stock_alert_failed');
    }
    if (!email) {
      throw new HttpError(400, 'Sua conta não tem e-mail para receber o aviso.', 'account_without_email');
    }
    try {
      await createStockAlert(input.product_id, email);
    } catch {
      throw new HttpError(502, 'Não foi possível registrar o aviso. Tente novamente.', 'stock_alert_failed');
    }
    response.status(201).json({ ok: true, email: email.toLowerCase() });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Jogo inválido.', 'invalid_stock_alert') : error);
  }
});
