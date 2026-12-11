import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../config/firebase.js';
import { docIdPattern, loadProductSummaries, nowIso } from '../config/firestore-utils.js';
import { requireAuth, getAuthenticatedUserId } from '../middleware/auth.js';
import { HttpError } from '../middleware/error-handler.js';
const productIdSchema = z.string().regex(docIdPattern);
const itemSchema = z.object({
    productId: productIdSchema,
    quantity: z.number().int().positive().max(99),
});
function cartItems() {
    return getDb().collection('cart_items');
}
function cartItemRef(userId, productId) {
    return cartItems().doc(`${userId}_${productId}`);
}
function toResponse(item) {
    return { product_id: item.product_id, quantity: item.quantity, updated_at: item.updated_at };
}
export const cartRouter = Router();
cartRouter.use(requireAuth);
cartRouter.get('/cart', async (request, response, next) => {
    try {
        const userId = getAuthenticatedUserId(request);
        let items;
        try {
            const db = getDb();
            const snapshot = await cartItems().where('user_id', '==', userId).get();
            const docs = snapshot.docs.map((doc) => doc.data());
            const products = await loadProductSummaries(db, docs.map((item) => item.product_id));
            items = docs
                .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
                .map((item) => ({ ...toResponse(item), products: products.get(item.product_id) ?? null }));
        }
        catch {
            throw new HttpError(502, 'Não foi possível carregar o carrinho.', 'cart_read_failed');
        }
        response.json({ items });
    }
    catch (error) {
        next(error);
    }
});
cartRouter.post('/cart/items', async (request, response, next) => {
    try {
        const userId = getAuthenticatedUserId(request);
        const item = itemSchema.parse(request.body);
        const data = {
            user_id: userId,
            product_id: item.productId,
            quantity: item.quantity,
            updated_at: nowIso(),
        };
        try {
            await cartItemRef(userId, item.productId).set(data);
        }
        catch {
            throw new HttpError(400, 'Não foi possível adicionar o item.', 'cart_item_upsert_failed');
        }
        response.status(201).json({ item: toResponse(data) });
    }
    catch (error) {
        next(error instanceof z.ZodError ? new HttpError(400, 'Item de carrinho inválido.', 'invalid_cart_item') : error);
    }
});
cartRouter.patch('/cart/items/:productId', async (request, response, next) => {
    try {
        const userId = getAuthenticatedUserId(request);
        const productId = productIdSchema.parse(request.params['productId']);
        const { quantity } = z.object({ quantity: z.number().int().positive().max(99) }).parse(request.body);
        const ref = cartItemRef(userId, productId);
        let updated;
        try {
            updated = await getDb().runTransaction(async (transaction) => {
                const snapshot = await transaction.get(ref);
                if (!snapshot.exists) {
                    return null;
                }
                const next = { ...snapshot.data(), quantity, updated_at: nowIso() };
                transaction.set(ref, next);
                return next;
            });
        }
        catch {
            throw new HttpError(400, 'Não foi possível atualizar o item.', 'cart_item_update_failed');
        }
        if (!updated) {
            throw new HttpError(404, 'Item não encontrado no carrinho.', 'cart_item_not_found');
        }
        response.json({ item: toResponse(updated) });
    }
    catch (error) {
        next(error instanceof z.ZodError ? new HttpError(400, 'Item de carrinho inválido.', 'invalid_cart_item') : error);
    }
});
cartRouter.delete('/cart/items/:productId', async (request, response, next) => {
    try {
        const userId = getAuthenticatedUserId(request);
        const productId = productIdSchema.parse(request.params['productId']);
        try {
            await cartItemRef(userId, productId).delete();
        }
        catch {
            throw new HttpError(400, 'Não foi possível remover o item.', 'cart_item_delete_failed');
        }
        response.status(204).send();
    }
    catch (error) {
        next(error instanceof z.ZodError ? new HttpError(400, 'Produto inválido.', 'invalid_product_id') : error);
    }
});
cartRouter.delete('/cart', async (request, response, next) => {
    try {
        const userId = getAuthenticatedUserId(request);
        try {
            const db = getDb();
            const snapshot = await cartItems().where('user_id', '==', userId).get();
            const batch = db.batch();
            snapshot.docs.forEach((doc) => batch.delete(doc.ref));
            await batch.commit();
        }
        catch {
            throw new HttpError(400, 'Não foi possível limpar o carrinho.', 'cart_clear_failed');
        }
        response.status(204).send();
    }
    catch (error) {
        next(error);
    }
});
