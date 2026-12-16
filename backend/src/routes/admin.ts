import { Router } from 'express';
import { AggregateField, FieldPath, type Query } from 'firebase-admin/firestore';
import { z } from 'zod';
import { env } from '../config/env.js';
import { getAdminAuth, getDb } from '../config/firebase.js';
import { docIdPattern, docsWithId, nowIso, runTransaction, withId } from '../config/firestore-utils.js';
import { recordAudit } from '../lib/audit.js';
import { logger } from '../lib/logger.js';
import { getAuthenticatedUserId, requireAuth } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/admin.js';
import { HttpError } from '../middleware/error-handler.js';
import { invalidateCatalogOverrides } from '../services/catalog.js';
import { invalidateProductsList } from './products.js';
import {
  cancelOrder,
  deliverOrderEmail,
  fulfillPendingOrders,
  getOrderDoc,
  markOrderPaid,
  reconcileOrder,
  type OrderDoc,
  type OrderStatus,
} from '../services/order.js';
import { toPublicReview, type ReviewDoc } from './reviews.js';
import { setUserRole } from '../services/roles.js';
import { adjustStock, invalidateStock, notifyStockAlerts, prepareStockUpdate, stockSummary, waitingAlertsByProduct } from '../services/stock.js';

const idSchema = z.string().regex(docIdPattern);
const roleSchema = z.enum(['customer', 'admin']);
const orderStatusSchema = z.enum(['pending', 'payment_pending', 'paid', 'failed', 'cancelled', 'completed']);
const reasonSchema = z.string().trim().min(5, 'Informe o motivo (mínimo 5 caracteres).').max(500);

const productSchema = z.object({
  steam_app_id: z.number().int().positive(),
  name: z.string().trim().min(1).max(240),
  slug: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(10000).nullable().optional(),
  image_url: z.string().url().nullable().optional(),
  platform: z.string().trim().max(80).nullable().optional(),
  category: z.string().trim().max(120).nullable().optional(),
  // null = usa o preço da Steam
  price_cents_override: z.number().int().min(0).nullable().optional(),
  active: z.boolean().default(true),
});
// Sem o default de `active`: no Zod 4 o default vale mesmo em .partial(), e mudar só o preço
// recolocaria à venda um jogo que o admin tirou.
const productPatchSchema = productSchema.extend({ active: z.boolean() }).partial();

const orderActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('cancel'), reason: reasonSchema }),
  z.object({ action: z.literal('mark_paid'), reason: reasonSchema }),
  z.object({ action: z.literal('complete'), reason: z.string().trim().max(500).optional() }),
  z.object({ action: z.literal('reconcile') }),
  z.object({ action: z.literal('resend_email') }),
]);

const keysImportSchema = z.object({
  product_id: z.string().regex(/^\d{1,10}$/),
  codes: z.array(z.string().trim().min(5).max(100)).min(1).max(500),
});

const productIdSchema = z.string().regex(/^\d{1,10}$/);

const paginationSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().regex(docIdPattern).optional(),
});

export const adminRouter = Router();
adminRouter.use('/admin', requireAuth, requireAdmin);

function zodMessage(error: z.ZodError): string {
  return error.issues[0]?.message ?? 'Dados inválidos.';
}

// ---------------------------------------------------------------------------
// Resumo
// ---------------------------------------------------------------------------

let usersCountCache: { expires: number; value: number } | undefined;

async function countUsers(): Promise<number> {
  if (usersCountCache && usersCountCache.expires > Date.now()) return usersCountCache.value;
  let total = 0;
  let pageToken: string | undefined;
  do {
    const page = await getAdminAuth().listUsers(1000, pageToken);
    total += page.users.length;
    pageToken = page.pageToken;
  } while (pageToken);
  usersCountCache = { expires: Date.now() + 5 * 60_000, value: total };
  return total;
}

adminRouter.get('/admin/summary', async (_request, response, next) => {
  try {
    const db = getDb();
    const orders = db.collection('orders');
    const statuses: OrderStatus[] = ['pending', 'payment_pending', 'paid', 'failed', 'cancelled', 'completed'];
    const last30 = new Date(Date.now() - 30 * 24 * 3600_000).toISOString();

    let result;
    try {
      const [statusCounts, revenue, revenue30, users, products, inactive, keys, reviews, waitingKeys] = await Promise.all([
        Promise.all(statuses.map((status) => orders.where('status', '==', status).count().get())),
        orders
          .where('status', 'in', ['paid', 'completed'])
          .aggregate({ total: AggregateField.sum('total_cents') })
          .get(),
        orders
          .where('paid_at', '>=', last30)
          .aggregate({ total: AggregateField.sum('total_cents'), count: AggregateField.count() })
          .get(),
        countUsers(),
        db.collection('products').count().get(),
        db.collection('products').where('active', '==', false).count().get(),
        db.collection('key_stock').where('status', '==', 'available').count().get(),
        db.collection('reviews').count().get(),
        orders.where('keys_pending_products', '!=', []).count().get(),
      ]);
      const byStatus = Object.fromEntries(statuses.map((status, index) => [status, statusCounts[index]!.data().count]));
      result = {
        orders: byStatus,
        pendingOrders: (byStatus['pending'] ?? 0) + (byStatus['payment_pending'] ?? 0),
        revenueCents: revenue.data().total ?? 0,
        revenueLast30DaysCents: revenue30.data().total ?? 0,
        paidOrdersLast30Days: revenue30.data().count,
        users,
        products: products.data().count,
        inactiveProducts: inactive.data().count,
        availableKeys: keys.data().count,
        reviews: reviews.data().count,
        ordersWaitingKeys: waitingKeys.data().count,
        paymentsMode: env.paymentsMode,
      };
    } catch (cause) {
      (_request.log ?? logger).error('admin summary query failed', { error: cause });
      throw new HttpError(502, 'Não foi possível carregar o resumo administrativo.', 'admin_summary_failed');
    }
    response.json(result);
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Produtos (regras do catálogo sobre os jogos da Steam)
// ---------------------------------------------------------------------------

adminRouter.get('/admin/products', async (request, response, next) => {
  try {
    const q = String(request.query['q'] ?? '').trim().toLowerCase();
    let products;
    try {
      products = docsWithId<Record<string, unknown>>(await getDb().collection('products').get());
    } catch {
      throw new HttpError(502, 'Não foi possível carregar os produtos.', 'admin_products_read_failed');
    }
    products = products
      .filter(
        (product) =>
          !q ||
          String(product['name'] ?? '').toLowerCase().includes(q) ||
          String(product['steam_app_id'] ?? '') === q,
      )
      .sort((a, b) => String(a['name'] ?? '').localeCompare(String(b['name'] ?? ''), 'pt-BR'));
    response.json({ products });
  } catch (error) {
    next(error);
  }
});

adminRouter.post('/admin/products', async (request, response, next) => {
  try {
    const input = productSchema.parse(request.body);
    const db = getDb();
    const id = String(input.steam_app_id);
    const now = nowIso();
    const data = { ...input, slug: input.slug ?? id, created_at: now, updated_at: now };

    await runTransaction(async (transaction) => {
      const existing = await transaction.get(
        db.collection('products').where('steam_app_id', '==', input.steam_app_id).limit(1),
      );
      if (!existing.empty) {
        throw new HttpError(409, 'Este jogo já tem uma regra cadastrada.', 'product_conflict');
      }
      transaction.create(db.collection('products').doc(id), data);
    });

    invalidateCatalogOverrides();
    invalidateProductsList();
    await recordAudit(
      {
        actor: getAuthenticatedUserId(request),
        action: 'product.created',
        target_type: 'product',
        target_id: id,
        details: { name: input.name, active: input.active, priceCentsOverride: input.price_cents_override ?? null },
      },
      request.log,
    );
    response.status(201).json({ product: { id, ...data } });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, zodMessage(error), 'invalid_product_request') : error);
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
    const product = await runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) {
        throw new HttpError(404, 'Produto não encontrado.', 'product_not_found');
      }
      const changes = { ...input, updated_at: nowIso() };
      transaction.update(ref, changes);
      return {
        before: snapshot.data()!,
        after: { ...withId<Record<string, unknown>>(snapshot), ...changes } as Record<string, unknown>,
      };
    });

    invalidateCatalogOverrides();
    invalidateProductsList();
    await recordAudit(
      {
        actor: getAuthenticatedUserId(request),
        action: 'product.updated',
        target_type: 'product',
        target_id: id,
        details: Object.fromEntries(
          Object.keys(input).map((key) => [key, { from: product.before[key] ?? null, to: product.after[key] ?? null }]),
        ),
      },
      request.log,
    );
    response.json({ product: product.after });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, zodMessage(error), 'invalid_product_request') : error);
  }
});

adminRouter.delete('/admin/products/:id', async (request, response, next) => {
  try {
    const id = idSchema.parse(request.params['id']);
    const ref = getDb().collection('products').doc(id);
    const snapshot = await ref.get();
    if (!snapshot.exists) {
      throw new HttpError(404, 'Produto não encontrado.', 'product_not_found');
    }
    await ref.update({ active: false, updated_at: nowIso() });
    invalidateCatalogOverrides();
    invalidateProductsList();
    await recordAudit(
      { actor: getAuthenticatedUserId(request), action: 'product.deactivated', target_type: 'product', target_id: id },
      request.log,
    );
    response.json({ product: { id, active: false } });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Produto inválido.', 'invalid_product_id') : error);
  }
});

// ---------------------------------------------------------------------------
// Pedidos
// ---------------------------------------------------------------------------

function orderSummary(id: string, order: OrderDoc) {
  return {
    id,
    order_number: order.order_number,
    user_id: order.user_id,
    customer_name: order.customer_name ?? null,
    customer_email: order.customer_email,
    status: order.status,
    total_cents: order.total_cents,
    payment_method: order.payment_method,
    payment_mode: order.payment_mode ?? 'mercadopago',
    mp_payment_id: order.mp_payment_id ?? null,
    items_count: (order.items ?? []).reduce((sum, item) => sum + item.quantity, 0),
    email_sent: Boolean(order.email_sent_at),
    keys_pending: (order.keys_pending_products ?? []).length > 0,
    created_at: order.created_at,
    updated_at: order.updated_at,
    paid_at: order.paid_at ?? null,
  };
}

adminRouter.get('/admin/orders', async (request, response, next) => {
  try {
    const { limit, cursor } = paginationSchema.parse(request.query);
    const status = request.query['status'] ? orderStatusSchema.parse(request.query['status']) : undefined;
    const q = String(request.query['q'] ?? '').trim();
    const orders = getDb().collection('orders');

    let docs;
    let nextCursor: string | null = null;
    if (q) {
      // Busca exata por número do pedido ou e-mail do cliente.
      const [byNumber, byEmail] = await Promise.all([
        orders.where('order_number', '==', q.toUpperCase()).limit(limit).get(),
        orders.where('customer_email', '==', q.toLowerCase()).limit(limit).get(),
      ]);
      const seen = new Set<string>();
      docs = [...byNumber.docs, ...byEmail.docs].filter((doc) => !seen.has(doc.id) && seen.add(doc.id));
    } else if (status) {
      // Filtro + ordenação no Firestore exigiria índice composto: ordena em memória (até 500).
      const snapshot = await orders.where('status', '==', status).limit(500).get();
      docs = snapshot.docs;
    } else {
      let query: Query = orders.orderBy('created_at', 'desc').orderBy(FieldPath.documentId(), 'desc');
      if (cursor) {
        const after = await orders.doc(cursor).get();
        if (after.exists) query = query.startAfter(after.get('created_at'), after.id);
      }
      const snapshot = await query.limit(limit + 1).get();
      docs = snapshot.docs.slice(0, limit);
      nextCursor = snapshot.docs.length > limit ? docs[docs.length - 1]!.id : null;
    }

    const list = docs
      .map((doc) => orderSummary(doc.id, doc.data() as OrderDoc))
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, status || q ? 500 : limit);
    response.json({ orders: list, nextCursor });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Filtro inválido.', 'invalid_order_filter') : error);
  }
});

async function auditFor(targetId: string) {
  const snapshot = await getDb().collection('audit_logs').where('target_id', '==', targetId).get();
  return docsWithId<Record<string, unknown>>(snapshot).sort((a, b) =>
    String(b['created_at']).localeCompare(String(a['created_at'])),
  );
}

adminRouter.get('/admin/orders/:id', async (request, response, next) => {
  try {
    const id = idSchema.parse(request.params['id']);
    const order = await getOrderDoc(id);
    if (!order) {
      throw new HttpError(404, 'Pedido não encontrado.', 'order_not_found');
    }
    response.json({
      order: {
        ...orderSummary(id, order),
        items: order.items,
        payment_url: order.payment_url ?? null,
        mp_preference_id: order.mp_preference_id ?? null,
        mp_payment_status: order.mp_payment_status ?? null,
        keys_assigned_at: order.keys_assigned_at ?? null,
        email_sent_at: order.email_sent_at ?? null,
        email_error: order.email_error ?? null,
        cancel_reason: order.cancel_reason ?? null,
      },
      history: await auditFor(id),
    });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Pedido inválido.', 'invalid_order_id') : error);
  }
});

adminRouter.post('/admin/orders/:id/actions', async (request, response, next) => {
  try {
    const id = idSchema.parse(request.params['id']);
    const input = orderActionSchema.parse(request.body);
    const adminId = getAuthenticatedUserId(request);
    const log = request.log.child({ orderId: id, adminId, action: input.action });
    const ref = getDb().collection('orders').doc(id);

    const order = await getOrderDoc(id);
    if (!order) {
      throw new HttpError(404, 'Pedido não encontrado.', 'order_not_found');
    }

    switch (input.action) {
      case 'cancel': {
        // Também cancela a cobrança no Mercado Pago (o Pix/boleto antigo deixa de valer).
        await cancelOrder(id, { actor: adminId, reason: input.reason, allowFailed: true }, log);
        break;
      }
      case 'mark_paid': {
        if (order.status === 'cancelled') {
          throw new HttpError(409, 'Pedido cancelado não pode ser marcado como pago.', 'order_cancelled');
        }
        await markOrderPaid(id, { actor: adminId, reason: `Manual: ${input.reason}` }, log);
        break;
      }
      case 'complete': {
        if (order.status !== 'paid') {
          throw new HttpError(409, 'Só pedidos pagos podem ser concluídos.', 'order_not_paid');
        }
        await ref.update({ status: 'completed', updated_at: nowIso() });
        await recordAudit(
          { actor: adminId, action: 'order.completed', target_type: 'order', target_id: id, reason: input.reason },
          log,
        );
        break;
      }
      case 'reconcile': {
        if (env.paymentsMode !== 'mercadopago') {
          throw new HttpError(409, 'Pagamentos estão em modo demo: não há o que consultar.', 'reconcile_unavailable');
        }
        const result = await reconcileOrder(id, log);
        await recordAudit(
          { actor: adminId, action: 'order.reconciled', target_type: 'order', target_id: id, details: { result: result?.status ?? 'no_payment' } },
          log,
        );
        break;
      }
      case 'resend_email': {
        if (!order.keys_assigned_at) {
          throw new HttpError(409, 'O pedido ainda não tem chaves para enviar.', 'order_without_keys');
        }
        const sent = await deliverOrderEmail(id, order, log);
        await recordAudit(
          { actor: adminId, action: 'order.email_resent', target_type: 'order', target_id: id, details: { sent } },
          log,
        );
        if (!sent) {
          throw new HttpError(502, 'Não foi possível enviar o e-mail. Veja o erro no pedido.', 'order_email_failed');
        }
        break;
      }
    }

    const updated = await getOrderDoc(id);
    response.json({ order: orderSummary(id, updated!) });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, zodMessage(error), 'invalid_order_action') : error);
  }
});

// ---------------------------------------------------------------------------
// Estoque de chaves
// ---------------------------------------------------------------------------

adminRouter.get('/admin/keys', async (_request, response, next) => {
  try {
    // Resumo do estoque: 1 leitura, em vez de ler as chaves uma a uma.
    const [summary, waiting] = await Promise.all([stockSummary(), waitingAlertsByProduct()]);
    type Entry = { product_id: string; available: number; sold: number; waiting: number };
    const byProduct = new Map<string, Entry>();
    const entry = (productId: string) =>
      byProduct.get(productId) ?? byProduct.set(productId, { product_id: productId, available: 0, sold: 0, waiting: 0 }).get(productId)!;
    for (const [productId, counts] of summary) {
      if (counts.available || counts.sold) Object.assign(entry(productId), counts);
    }
    for (const [productId, count] of waiting) entry(productId).waiting = count;
    response.json({ stock: [...byProduct.values()].sort((a, b) => a.available - b.available) });
  } catch (error) {
    next(error);
  }
});

adminRouter.post('/admin/keys', async (request, response, next) => {
  try {
    const input = keysImportSchema.parse(request.body);
    const db = getDb();
    const codes = [...new Set(input.codes.map((code) => code.toUpperCase()))];

    // Descarta chaves já cadastradas para o produto.
    const existing = new Set<string>();
    for (let index = 0; index < codes.length; index += 30) {
      const chunk = codes.slice(index, index + 30);
      const snapshot = await db
        .collection('key_stock')
        .where('product_id', '==', input.product_id)
        .where('code', 'in', chunk)
        .get();
      snapshot.docs.forEach((doc) => existing.add(String(doc.get('code'))));
    }
    const fresh = codes.filter((code) => !existing.has(code));

    const now = nowIso();
    const adminId = getAuthenticatedUserId(request);
    for (let index = 0; index < fresh.length; index += 400) {
      const batch = db.batch();
      for (const code of fresh.slice(index, index + 400)) {
        batch.create(db.collection('key_stock').doc(), {
          product_id: input.product_id,
          code,
          status: 'available',
          created_at: now,
          created_by: adminId,
        });
      }
      await batch.commit();
    }

    await recordAudit(
      {
        actor: adminId,
        action: 'keys.imported',
        target_type: 'key_stock',
        target_id: input.product_id,
        details: { imported: fresh.length, duplicates: codes.length - fresh.length },
      },
      request.log,
    );
    if (fresh.length > 0) await adjustStock([{ productId: input.product_id, available: fresh.length }]);

    // Com chave nova: primeiro completa quem já pagou e esperava, depois avisa quem pediu aviso.
    let ordersCompleted = 0;
    let alertsSent = 0;
    if (fresh.length > 0) {
      ordersCompleted = await fulfillPendingOrders(input.product_id, request.log);
      alertsSent = await notifyStockAlerts(input.product_id, request.log);
    }
    response.status(201).json({
      imported: fresh.length,
      duplicates: input.codes.length - fresh.length,
      ordersCompleted,
      alertsSent,
    });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, zodMessage(error), 'invalid_keys_import') : error);
  }
});

/**
 * Zera o estoque de um jogo: as chaves disponíveis viram `removed` (não são apagadas, para não
 * perder códigos comprados). O jogo continua na loja, como "Esgotado" e com o "Avise-me".
 * Em transações, para não disputar a mesma chave com uma venda acontecendo ao mesmo tempo.
 */
adminRouter.delete('/admin/keys/:productId', async (request, response, next) => {
  try {
    const productId = productIdSchema.parse(request.params['productId']);
    const db = getDb();
    const adminId = getAuthenticatedUserId(request);
    let removed = 0;
    for (;;) {
      const count = await runTransaction(async (transaction) => {
        const snapshot = await transaction.get(
          db.collection('key_stock').where('product_id', '==', productId).where('status', '==', 'available').limit(400),
        );
        const updateStock = await prepareStockUpdate(transaction);
        const now = nowIso();
        for (const doc of snapshot.docs) {
          transaction.update(doc.ref, { status: 'removed', removed_at: now, removed_by: adminId });
        }
        updateStock(snapshot.size ? [{ productId, available: -snapshot.size }] : []);
        return snapshot.size;
      });
      removed += count;
      if (count < 400) break;
    }
    if (removed > 0) {
      invalidateStock();
      await recordAudit(
        { actor: adminId, action: 'keys.removed', target_type: 'key_stock', target_id: productId, details: { removed } },
        request.log,
      );
    }
    response.json({ removed });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Jogo inválido.', 'invalid_product_id') : error);
  }
});

// ---------------------------------------------------------------------------
// Usuários
// ---------------------------------------------------------------------------

adminRouter.get('/admin/users', async (request, response, next) => {
  try {
    const pageToken = z.string().max(500).optional().parse(request.query['pageToken'] || undefined);
    let result;
    try {
      const page = await getAdminAuth().listUsers(50, pageToken);
      const refs = page.users.map((user) => getDb().collection('profiles').doc(user.uid));
      const profiles = refs.length ? await getDb().getAll(...refs) : [];
      const profilesById = new Map(profiles.map((doc) => [doc.id, doc.data() ?? {}]));
      result = {
        users: page.users.map((user) => {
          const profile = profilesById.get(user.uid) ?? {};
          return {
            id: user.uid,
            display_name: user.displayName ?? null,
            email: user.email ?? null,
            role: (profile['role'] as 'customer' | 'admin' | undefined) ?? 'customer',
            disabled: user.disabled,
            created_at: new Date(user.metadata.creationTime).toISOString(),
            last_sign_in: user.metadata.lastSignInTime ? new Date(user.metadata.lastSignInTime).toISOString() : null,
          };
        }),
        nextPageToken: page.pageToken ?? null,
      };
    } catch {
      throw new HttpError(502, 'Não foi possível carregar os usuários.', 'admin_users_read_failed');
    }
    response.json(result);
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Página inválida.', 'invalid_page_token') : error);
  }
});

adminRouter.patch('/admin/users/:id/role', async (request, response, next) => {
  try {
    const id = idSchema.parse(request.params['id']);
    const role = roleSchema.parse(request.body?.role);
    const adminId = getAuthenticatedUserId(request);
    if (id === adminId && role !== 'admin') {
      throw new HttpError(409, 'Você não pode remover a própria autorização administrativa.', 'self_demotion_forbidden');
    }

    let authUser;
    try {
      authUser = await getAdminAuth().getUser(id);
    } catch {
      throw new HttpError(404, 'Usuário não encontrado.', 'user_not_found');
    }

    const { previous } = await setUserRole(id, role);
    await recordAudit(
      { actor: adminId, action: 'user.role_changed', target_type: 'user', target_id: id, details: { from: previous, to: role } },
      request.log,
    );
    response.json({ user: { id, display_name: authUser.displayName ?? null, email: authUser.email ?? null, role } });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Perfil inválido.', 'invalid_user_role') : error);
  }
});

// ---------------------------------------------------------------------------
// Avaliações (moderação)
// ---------------------------------------------------------------------------

adminRouter.get('/admin/reviews', async (_request, response, next) => {
  try {
    const snapshot = await getDb().collection('reviews').orderBy('created_at', 'desc').limit(100).get();
    response.json({
      reviews: snapshot.docs.map((doc) => ({
        ...toPublicReview(doc.id, doc.data() as ReviewDoc),
        user_id: doc.get('user_id'),
      })),
    });
  } catch (error) {
    next(error);
  }
});

adminRouter.delete('/admin/reviews/:id', async (request, response, next) => {
  try {
    const id = idSchema.parse(request.params['id']);
    const reason = reasonSchema.parse(request.body?.reason);
    const ref = getDb().collection('reviews').doc(id);
    const snapshot = await ref.get();
    if (!snapshot.exists) {
      throw new HttpError(404, 'Avaliação não encontrada.', 'review_not_found');
    }
    await ref.delete();
    await recordAudit(
      {
        actor: getAuthenticatedUserId(request),
        action: 'review.removed',
        target_type: 'review',
        target_id: id,
        reason,
        details: { author: snapshot.get('author'), text: snapshot.get('text') },
      },
      request.log,
    );
    response.status(204).send();
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, zodMessage(error), 'invalid_review_removal') : error);
  }
});

// ---------------------------------------------------------------------------
// Auditoria
// ---------------------------------------------------------------------------

adminRouter.get('/admin/audit', async (request, response, next) => {
  try {
    const limit = z.coerce.number().int().min(1).max(200).default(100).parse(request.query['limit']);
    const snapshot = await getDb().collection('audit_logs').orderBy('created_at', 'desc').limit(limit).get();
    response.json({ entries: docsWithId<Record<string, unknown>>(snapshot) });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Limite inválido.', 'invalid_limit') : error);
  }
});
