import { Router } from 'express';
import { z } from 'zod';
import { getAdminAuth, getDb } from '../config/firebase.js';
import { docIdPattern, docsWithId, nowIso, withId } from '../config/firestore-utils.js';
import { getAuthenticatedUserId, requireAuth } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/admin.js';
import { HttpError } from '../middleware/error-handler.js';
const idSchema = z.string().regex(docIdPattern);
const roleSchema = z.enum(['customer', 'admin']);
const orderStatusSchema = z.enum([
    'pending',
    'payment_pending',
    'paid',
    'failed',
    'cancelled',
    'completed',
]);
const productSchema = z.object({
    slug: z.string().trim().min(1).max(160),
    name: z.string().trim().min(1).max(240),
    description: z.string().max(10000).nullable().optional(),
    image_url: z.string().url().nullable().optional(),
    platform: z.string().trim().min(1).max(80),
    category: z.string().trim().max(120).nullable().optional(),
    steam_app_id: z.number().int().positive().nullable().optional(),
    price_cents: z.number().int().min(0),
    currency: z.string().regex(/^[A-Z]{3}$/),
    active: z.boolean().default(true),
});
const productPatchSchema = productSchema.partial();
const statusRank = {
    pending: 0,
    payment_pending: 1,
    failed: 2,
    cancelled: 2,
    paid: 3,
    completed: 4,
};
export const adminRouter = Router();
adminRouter.use('/admin', requireAuth, requireAdmin);
async function countUsers() {
    let total = 0;
    let pageToken;
    do {
        const page = await getAdminAuth().listUsers(1000, pageToken);
        total += page.users.length;
        pageToken = page.pageToken;
    } while (pageToken);
    return total;
}
adminRouter.get('/admin/summary', async (_request, response, next) => {
    try {
        const db = getDb();
        let products, pendingOrders, users;
        try {
            [products, pendingOrders, users] = await Promise.all([
                db.collection('products').where('active', '==', true).count().get(),
                db.collection('orders').where('status', 'in', ['pending', 'payment_pending']).count().get(),
                countUsers(),
            ]);
        }
        catch {
            throw new HttpError(502, 'Não foi possível carregar o resumo administrativo.', 'admin_summary_failed');
        }
        response.json({
            products: products.data().count,
            pendingOrders: pendingOrders.data().count,
            users,
        });
    }
    catch (error) {
        next(error);
    }
});
adminRouter.get('/admin/products', async (_request, response, next) => {
    try {
        let products;
        try {
            products = docsWithId(await getDb().collection('products').get());
        }
        catch {
            throw new HttpError(502, 'Não foi possível carregar os produtos.', 'admin_products_read_failed');
        }
        products.sort((a, b) => String(b['created_at'] ?? '').localeCompare(String(a['created_at'] ?? '')));
        response.json({ products });
    }
    catch (error) {
        next(error);
    }
});
adminRouter.post('/admin/products', async (request, response, next) => {
    try {
        const input = productSchema.parse(request.body);
        const now = nowIso();
        const data = { ...input, created_at: now, updated_at: now };
        let id;
        try {
            const db = getDb();
            // Mantém o slug único, como a constraint do banco anterior.
            id = await db.runTransaction(async (transaction) => {
                const existing = await transaction.get(db.collection('products').where('slug', '==', input.slug).limit(1));
                if (!existing.empty) {
                    throw new HttpError(409, 'Já existe um produto com este slug.', 'product_slug_conflict');
                }
                const ref = db.collection('products').doc();
                transaction.set(ref, data);
                return ref.id;
            });
        }
        catch (error) {
            throw error instanceof HttpError
                ? error
                : new HttpError(400, 'Não foi possível criar o produto.', 'admin_product_create_failed');
        }
        response.status(201).json({ product: { id, ...data } });
    }
    catch (error) {
        next(error instanceof z.ZodError
            ? new HttpError(400, 'Dados do produto inválidos.', 'invalid_product_request')
            : error);
    }
});
adminRouter.patch('/admin/products/:id', async (request, response, next) => {
    try {
        const id = idSchema.parse(request.params['id']);
        const input = productPatchSchema.parse(request.body);
        if (Object.keys(input).length === 0) {
            throw new HttpError(400, 'Informe ao menos um campo para atualizar.', 'empty_product_update');
        }
        const ref = getDb().collection('products').doc(id);
        let product;
        try {
            product = await getDb().runTransaction(async (transaction) => {
                const snapshot = await transaction.get(ref);
                if (!snapshot.exists) {
                    return null;
                }
                const changes = { ...input, updated_at: nowIso() };
                transaction.update(ref, changes);
                return { ...withId(snapshot), ...changes };
            });
        }
        catch {
            throw new HttpError(400, 'Não foi possível atualizar o produto.', 'admin_product_update_failed');
        }
        if (!product) {
            throw new HttpError(404, 'Produto não encontrado.', 'product_not_found');
        }
        response.json({ product });
    }
    catch (error) {
        next(error instanceof z.ZodError
            ? new HttpError(400, 'Dados do produto inválidos.', 'invalid_product_request')
            : error);
    }
});
adminRouter.delete('/admin/products/:id', async (request, response, next) => {
    try {
        const id = idSchema.parse(request.params['id']);
        const ref = getDb().collection('products').doc(id);
        let found;
        try {
            found = await getDb().runTransaction(async (transaction) => {
                const snapshot = await transaction.get(ref);
                if (!snapshot.exists) {
                    return false;
                }
                transaction.update(ref, { active: false, updated_at: nowIso() });
                return true;
            });
        }
        catch {
            throw new HttpError(400, 'Não foi possível desativar o produto.', 'admin_product_delete_failed');
        }
        if (!found) {
            throw new HttpError(404, 'Produto não encontrado.', 'product_not_found');
        }
        response.json({ product: { id, active: false } });
    }
    catch (error) {
        next(error instanceof z.ZodError
            ? new HttpError(400, 'Produto inválido.', 'invalid_product_id')
            : error);
    }
});
adminRouter.get('/admin/orders', async (_request, response, next) => {
    try {
        let orders;
        try {
            orders = docsWithId(await getDb().collection('orders').orderBy('created_at', 'desc').get()).map((order) => ({
                id: order.id,
                user_id: order['user_id'],
                status: order['status'],
                total_cents: order['total_cents'],
                payment_method: order['payment_method'],
                asaas_payment_id: order['asaas_payment_id'] ?? null,
                created_at: order['created_at'],
                updated_at: order['updated_at'],
            }));
        }
        catch {
            throw new HttpError(502, 'Não foi possível carregar os pedidos.', 'admin_orders_read_failed');
        }
        response.json({ orders });
    }
    catch (error) {
        next(error);
    }
});
adminRouter.patch('/admin/orders/:id/status', async (request, response, next) => {
    try {
        const id = idSchema.parse(request.params['id']);
        const status = orderStatusSchema.parse(request.body?.status);
        const ref = getDb().collection('orders').doc(id);
        let order;
        try {
            order = await getDb().runTransaction(async (transaction) => {
                const snapshot = await transaction.get(ref);
                if (!snapshot.exists) {
                    throw new HttpError(404, 'Pedido não encontrado.', 'order_not_found');
                }
                const currentStatus = snapshot.get('status');
                if (statusRank[status] < statusRank[currentStatus]) {
                    throw new HttpError(409, 'Não é permitido regredir o status do pedido.', 'order_status_regression');
                }
                const changes = { status, updated_at: nowIso() };
                transaction.update(ref, changes);
                return { ...withId(snapshot), ...changes };
            });
        }
        catch (error) {
            throw error instanceof HttpError
                ? error
                : new HttpError(502, 'Não foi possível atualizar o pedido.', 'admin_order_update_failed');
        }
        response.json({ order });
    }
    catch (error) {
        next(error instanceof z.ZodError
            ? new HttpError(400, 'Status ou pedido inválido.', 'invalid_order_status')
            : error);
    }
});
adminRouter.get('/admin/users', async (_request, response, next) => {
    try {
        let users;
        try {
            const [authUsers, profiles] = await Promise.all([
                getAdminAuth().listUsers(1000),
                getDb().collection('profiles').get(),
            ]);
            const profilesById = new Map(profiles.docs.map((doc) => [doc.id, doc.data()]));
            users = authUsers.users
                .map((user) => {
                const profile = profilesById.get(user.uid) ?? {};
                return {
                    id: user.uid,
                    display_name: user.displayName ?? profile['display_name'] ?? null,
                    email: user.email ?? null,
                    role: profile['role'] ?? 'customer',
                    created_at: new Date(user.metadata.creationTime).toISOString(),
                    updated_at: profile['updated_at'] ?? new Date(user.metadata.creationTime).toISOString(),
                };
            })
                .sort((a, b) => b.created_at.localeCompare(a.created_at));
        }
        catch {
            throw new HttpError(502, 'Não foi possível carregar os usuários.', 'admin_users_read_failed');
        }
        response.json({ users });
    }
    catch (error) {
        next(error);
    }
});
adminRouter.patch('/admin/users/:id/role', async (request, response, next) => {
    try {
        const id = idSchema.parse(request.params['id']);
        const role = roleSchema.parse(request.body?.role);
        if (id === getAuthenticatedUserId(request) && role !== 'admin') {
            throw new HttpError(409, 'Você não pode remover a própria autorização administrativa.', 'self_demotion_forbidden');
        }
        let authUser;
        try {
            authUser = await getAdminAuth().getUser(id);
        }
        catch {
            throw new HttpError(404, 'Usuário não encontrado.', 'user_not_found');
        }
        const updated_at = nowIso();
        try {
            await getDb().collection('profiles').doc(id).set({ role, updated_at }, { merge: true });
        }
        catch {
            throw new HttpError(400, 'Não foi possível atualizar o perfil.', 'admin_user_role_update_failed');
        }
        response.json({
            user: { id, display_name: authUser.displayName ?? null, role, updated_at },
        });
    }
    catch (error) {
        next(error instanceof z.ZodError
            ? new HttpError(400, 'Perfil inválido.', 'invalid_user_role')
            : error);
    }
});
