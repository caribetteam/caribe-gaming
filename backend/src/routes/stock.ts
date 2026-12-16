import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../middleware/error-handler.js';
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
    response.set('Cache-Control', 'public, max-age=30').json({ in_stock: inStock });
  } catch (error) {
    next(error);
  }
});

const alertSchema = z.object({
  product_id: z.string().regex(/^\d{1,10}$/),
  email: z.string().trim().email('Informe um e-mail válido.').max(320),
});

/** "Avise-me quando chegar": guarda o e-mail; o aviso sai quando o admin importar chaves. */
stockRouter.post('/stock-alerts', async (request, response, next) => {
  try {
    const input = alertSchema.parse(request.body);
    if (!(await isSellable(input.product_id))) {
      throw new HttpError(404, 'Este jogo não está na loja.', 'product_not_found');
    }
    try {
      await createStockAlert(input.product_id, input.email);
    } catch {
      throw new HttpError(502, 'Não foi possível registrar o aviso. Tente novamente.', 'stock_alert_failed');
    }
    response.status(201).json({ ok: true });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message ?? 'Dados inválidos.', 'invalid_stock_alert') : error);
  }
});
