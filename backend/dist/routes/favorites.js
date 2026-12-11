import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../config/firebase.js';
import { docIdPattern, loadProductSummaries, nowIso } from '../config/firestore-utils.js';
import { requireAuth, getAuthenticatedUserId } from '../middleware/auth.js';
import { HttpError } from '../middleware/error-handler.js';
const productIdSchema = z.string().regex(docIdPattern);
function favorites() {
    return getDb().collection('favorites');
}
export const favoritesRouter = Router();
favoritesRouter.use(requireAuth);
favoritesRouter.get('/favorites', async (request, response, next) => {
    try {
        const userId = getAuthenticatedUserId(request);
        let items;
        try {
            const snapshot = await favorites().where('user_id', '==', userId).get();
            const docs = snapshot.docs.map((doc) => doc.data());
            const products = await loadProductSummaries(getDb(), docs.map((item) => item.product_id));
            items = docs
                .sort((a, b) => b.created_at.localeCompare(a.created_at))
                .map((item) => ({
                product_id: item.product_id,
                created_at: item.created_at,
                products: products.get(item.product_id) ?? null,
            }));
        }
        catch {
            throw new HttpError(502, 'Não foi possível carregar os favoritos.', 'favorites_read_failed');
        }
        response.json({ items });
    }
    catch (error) {
        next(error);
    }
});
favoritesRouter.post('/favorites', async (request, response, next) => {
    try {
        const userId = getAuthenticatedUserId(request);
        const productId = productIdSchema.parse(request.body?.productId);
        const ref = favorites().doc(`${userId}_${productId}`);
        let item;
        try {
            item = await getDb().runTransaction(async (transaction) => {
                const snapshot = await transaction.get(ref);
                if (snapshot.exists) {
                    return snapshot.data();
                }
                const created = { user_id: userId, product_id: productId, created_at: nowIso() };
                transaction.set(ref, created);
                return created;
            });
        }
        catch {
            throw new HttpError(400, 'Não foi possível adicionar o favorito.', 'favorite_create_failed');
        }
        response.status(201).json({ item: { product_id: item.product_id, created_at: item.created_at } });
    }
    catch (error) {
        next(error instanceof z.ZodError
            ? new HttpError(400, 'Produto inválido.', 'invalid_product_id')
            : error);
    }
});
favoritesRouter.delete('/favorites/:productId', async (request, response, next) => {
    try {
        const userId = getAuthenticatedUserId(request);
        const productId = productIdSchema.parse(request.params['productId']);
        try {
            await favorites().doc(`${userId}_${productId}`).delete();
        }
        catch {
            throw new HttpError(400, 'Não foi possível remover o favorito.', 'favorite_delete_failed');
        }
        response.status(204).send();
    }
    catch (error) {
        next(error instanceof z.ZodError
            ? new HttpError(400, 'Produto inválido.', 'invalid_product_id')
            : error);
    }
});
