import { createHmac } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { FakeFirestore } from './testing/fake-firestore.js';

process.env['APP_MODE'] = 'integrated';
process.env['FIREBASE_PROJECT_ID'] = 'test-project';
process.env['FIREBASE_CLIENT_EMAIL'] = 'test@test-project.iam.gserviceaccount.com';
process.env['FIREBASE_PRIVATE_KEY'] = 'test-private-key';
process.env['PAYMENTS_MODE'] = 'mercadopago';
process.env['MERCADOPAGO_ACCESS_TOKEN'] = 'TEST-access-token';
process.env['MERCADOPAGO_WEBHOOK_SECRET'] = 'test-webhook-secret';

const db = vi.hoisted(() => ({ current: undefined as unknown as FakeFirestore }));
const authState = vi.hoisted(() => ({
  verifyIdToken: vi.fn(),
  getUser: vi.fn(),
  setCustomUserClaims: vi.fn(),
}));

vi.mock('./config/firebase.js', () => ({
  getDb: () => db.current,
  getAdminAuth: () => ({
    verifyIdToken: authState.verifyIdToken,
    getUser: authState.getUser,
    setCustomUserClaims: authState.setCustomUserClaims,
  }),
}));

const steamState = vi.hoisted(() => ({ steamPrice: vi.fn() }));
vi.mock('./lib/steam.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/steam.js')>()),
  steamPrice: steamState.steamPrice,
}));

const mpState = vi.hoisted(() => ({
  createPreference: vi.fn(),
  getPayment: vi.fn(),
}));

// Só as chamadas HTTP ao Mercado Pago são simuladas; a validação de assinatura é a real.
vi.mock('./services/mercadopago.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./services/mercadopago.js')>();
  class MercadoPagoService extends original.MercadoPagoService {
    override createPreference = mpState.createPreference;
    override getPayment = mpState.getPayment;
  }
  return { ...original, MercadoPagoService };
});

const USER = 'firebase-user-1';
const ADMIN = 'firebase-admin-1';
const GTA = '271590';

const orderBody = {
  items: [{ productId: GTA, quantity: 2 }],
  paymentMethod: 'pix',
  idempotencyKey: 'checkout-1',
  customer: { name: 'Cliente Teste', email: 'Cliente@Example.com', cpfCnpj: '12345678901' },
};

function signedWebhook(dataId: string, secret = 'test-webhook-secret') {
  const ts = '1700000000';
  const requestId = 'req-1';
  const v1 = createHmac('sha256', secret)
    .update(`id:${dataId};request-id:${requestId};ts:${ts};`)
    .digest('hex');
  return { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': requestId };
}

function asUser(uid = USER) {
  authState.verifyIdToken.mockResolvedValue({ uid });
  return { Authorization: 'Bearer test-token' };
}

describe('backend API', () => {
  let app: typeof import('./app.js').app;
  let env: typeof import('./config/env.js').env;
  let invalidateCatalogOverrides: typeof import('./services/catalog.js').invalidateCatalogOverrides;

  beforeAll(async () => {
    ({ app } = await import('./app.js'));
    ({ env } = await import('./config/env.js'));
    ({ invalidateCatalogOverrides } = await import('./services/catalog.js'));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    db.current = new FakeFirestore();
    db.current.seed('profiles', ADMIN, { role: 'admin' });
    invalidateCatalogOverrides();
    (env as { paymentsMode: string }).paymentsMode = 'mercadopago';
    steamState.steamPrice.mockResolvedValue({ name: 'Grand Theft Auto V', priceCents: 7495 });
    mpState.createPreference.mockResolvedValue({
      id: 'pref_1',
      init_point: 'https://mp/checkout',
      sandbox_init_point: 'https://sandbox.mp/checkout',
    });
    authState.getUser.mockResolvedValue({ uid: USER, displayName: 'Jogador Teste', email: 'j@example.com' });
  });

  async function createOrder(body = orderBody) {
    return request(app).post('/api/orders').set(asUser()).send(body);
  }

  it('exposes the payments mode on /api/health for the site', async () => {
    const response = await request(app).get('/api/health');
    expect(response.status).toBe(200);
    expect(response.body.payments).toBe('mercadopago');
  });

  describe('autenticação', () => {
    it('returns 401 when a protected route has no token', async () => {
      const response = await request(app).get('/api/orders');

      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('authentication_required');
      expect(response.headers['x-request-id']).toBeTruthy();
    });

    it('returns 401 when the Firebase token is invalid', async () => {
      authState.verifyIdToken.mockRejectedValue(new Error('bad token'));

      const response = await request(app).get('/api/orders').set('Authorization', 'Bearer bad');

      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('invalid_token');
    });

    it('blocks admin routes for customers', async () => {
      const response = await request(app).get('/api/admin/products').set(asUser(USER));

      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('admin_required');
    });
  });

  describe('pedidos', () => {
    it('rejects invalid order input', async () => {
      const response = await request(app)
        .post('/api/orders')
        .set(asUser())
        .send({ items: [], paymentMethod: 'pix' });

      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('invalid_order_request');
    });

    it('prices the order with the Steam price and creates a Mercado Pago preference', async () => {
      const response = await createOrder();

      expect(response.status).toBe(201);
      expect(response.body.order).toMatchObject({
        status: 'payment_pending',
        payment_mode: 'mercadopago',
        total_cents: 14990,
        payment_url: 'https://sandbox.mp/checkout', // credencial TEST- usa o sandbox
      });
      expect(steamState.steamPrice).toHaveBeenCalledWith(271590);
      const preference = mpState.createPreference.mock.calls[0]![0];
      expect(preference.items).toEqual([
        { id: GTA, title: 'Grand Theft Auto V', quantity: 2, unitPriceCents: 7495 },
      ]);

      const stored = db.current.read('orders', response.body.order.id)!;
      expect(stored).toMatchObject({ user_id: USER, customer_email: 'cliente@example.com', mp_preference_id: 'pref_1' });
      // Chaves só depois do pagamento
      expect(response.body.order.items[0].activation_keys).toEqual([]);
    });

    describe('pagador no modo teste do Mercado Pago', () => {
      const realCustomer = { name: 'Cliente Real', email: 'real@gmail.com', cpfCnpj: '12345678901' };
      const mutableEnv = () =>
        env as { mercadoPagoAccessToken: string | undefined; mercadoPagoTestPayerEmail: string | undefined };

      afterEach(() => {
        mutableEnv().mercadoPagoAccessToken = 'TEST-access-token';
        mutableEnv().mercadoPagoTestPayerEmail = undefined;
      });

      it('replaces any customer with the configured test buyer', async () => {
        const { preferencePayer } = await import('./services/mercadopago.js');
        mutableEnv().mercadoPagoTestPayerEmail = 'test_user_123@testuser.com';

        expect(preferencePayer(realCustomer)).toEqual({ email: 'test_user_123@testuser.com' });
      });

      it('also uses the test buyer with test-user credentials (APP_USR-)', async () => {
        const { preferencePayer } = await import('./services/mercadopago.js');
        mutableEnv().mercadoPagoAccessToken = 'APP_USR-seller-test-user';
        mutableEnv().mercadoPagoTestPayerEmail = 'test_user_123@testuser.com';

        expect(preferencePayer(realCustomer)).toEqual({ email: 'test_user_123@testuser.com' });
      });

      it('never sends the real customer with TEST- credentials, even without a test buyer', async () => {
        const { preferencePayer } = await import('./services/mercadopago.js');

        expect(preferencePayer(realCustomer)).toBeUndefined();
      });

      it('sends the real customer with production credentials', async () => {
        const { preferencePayer } = await import('./services/mercadopago.js');
        mutableEnv().mercadoPagoAccessToken = 'APP_USR-production';

        expect(preferencePayer(realCustomer)).toEqual({
          name: 'Cliente Real',
          email: 'real@gmail.com',
          identification: { type: 'CPF', number: '12345678901' },
        });
      });

      describe('trava de conta de teste', () => {
        afterEach(async () => {
          vi.unstubAllGlobals();
          (await import('./services/mercadopago.js')).resetTestAccountCheck();
        });

        function stubAccount(tags: string[]) {
          const fetchMock = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({ id: 1, tags }), { status: 200 }),
          );
          vi.stubGlobal('fetch', fetchMock);
          return fetchMock;
        }

        it('accepts TEST- credentials without asking the Mercado Pago', async () => {
          const { MercadoPagoService } = await import('./services/mercadopago.js');
          const fetchMock = stubAccount([]);

          await expect(new MercadoPagoService().ensureTestAccount()).resolves.toBeUndefined();
          expect(fetchMock).not.toHaveBeenCalled();
        });

        it('accepts an APP_USR- token of a test user', async () => {
          const { MercadoPagoService } = await import('./services/mercadopago.js');
          mutableEnv().mercadoPagoAccessToken = 'APP_USR-seller-test-user';
          stubAccount(['test_user', 'normal']);

          await expect(new MercadoPagoService().ensureTestAccount()).resolves.toBeUndefined();
        });

        it('refuses an APP_USR- token of a real account', async () => {
          const { MercadoPagoService } = await import('./services/mercadopago.js');
          mutableEnv().mercadoPagoAccessToken = 'APP_USR-real-account';
          stubAccount(['normal']);

          await expect(new MercadoPagoService().ensureTestAccount()).rejects.toMatchObject({
            code: 'payments_test_account_required',
          });
        });
      });

      it('keeps the real customer e-mail on the order, for delivering the keys', async () => {
        mutableEnv().mercadoPagoTestPayerEmail = 'test_user_123@testuser.com';
        const response = await createOrder();

        expect(response.status).toBe(201);
        expect(db.current.read('orders', response.body.order.id)).toMatchObject({
          customer_email: 'cliente@example.com',
        });
      });
    });

    it('uses the admin price override and refuses deactivated games', async () => {
      db.current.seed('products', 'gta', { steam_app_id: 271590, name: 'GTA V Promo', active: true, price_cents_override: 5000 });
      const priced = await createOrder();
      expect(priced.body.order.total_cents).toBe(10000);

      db.current.seed('products', 'gta', { steam_app_id: 271590, name: 'GTA V', active: false });
      invalidateCatalogOverrides();
      const refused = await createOrder({ ...orderBody, idempotencyKey: 'checkout-2' });
      expect(refused.status).toBe(400);
      expect(refused.body.error.code).toBe('order_product_unavailable');
    });

    it('returns the existing order for a repeated idempotency key without charging again', async () => {
      const first = await createOrder();
      const second = await createOrder();

      expect(second.status).toBe(201);
      expect(second.body.order.id).toBe(first.body.order.id);
      expect(mpState.createPreference).toHaveBeenCalledTimes(1);
    });

    it('completes free orders immediately and delivers the keys', async () => {
      steamState.steamPrice.mockResolvedValue({ name: 'Marvel Rivals', priceCents: 0 });

      const response = await createOrder({ ...orderBody, items: [{ productId: '2767030', quantity: 1 }] });

      expect(response.body.order).toMatchObject({ status: 'paid', payment_mode: 'free', total_cents: 0 });
      expect(response.body.order.items[0].activation_keys).toHaveLength(1);
      expect(mpState.createPreference).not.toHaveBeenCalled();
    });

    it('lists only the orders of the logged user', async () => {
      await createOrder();
      db.current.seed('orders', 'other', { user_id: 'someone-else', created_at: '2026-01-01', items: [] });

      const response = await request(app).get('/api/orders').set(asUser());

      expect(response.status).toBe(200);
      expect(response.body.orders).toHaveLength(1);
    });
  });

  describe('pagamento demo', () => {
    it('pays in demo mode, assigning keys from stock first', async () => {
      (env as { paymentsMode: string }).paymentsMode = 'demo';
      db.current.seed('key_stock', 'k1', { product_id: GTA, code: 'REAL-KEY-1', status: 'available' });

      const created = await createOrder();
      expect(created.body.order).toMatchObject({ status: 'payment_pending', payment_mode: 'demo', payment_url: null });

      const paid = await request(app).post(`/api/orders/${created.body.order.id}/demo-pay`).set(asUser());

      expect(paid.status).toBe(200);
      expect(paid.body.order.status).toBe('paid');
      const keys = paid.body.order.items[0].activation_keys;
      expect(keys).toHaveLength(2);
      expect(keys[0]).toBe('REAL-KEY-1'); // estoque primeiro, depois chave de demonstração
      expect(db.current.read('key_stock', 'k1')).toMatchObject({ status: 'sold', order_id: created.body.order.id });
      expect(db.current.all('audit_logs').some(([, entry]) => entry['action'] === 'order.paid')).toBe(true);
    });

    it('refuses demo payment when payments are real', async () => {
      const created = await createOrder();

      const response = await request(app).post(`/api/orders/${created.body.order.id}/demo-pay`).set(asUser());

      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('demo_payments_disabled');
    });
  });

  describe('webhook do Mercado Pago', () => {
    it('rejects a webhook with an invalid signature', async () => {
      const response = await request(app)
        .post('/api/webhooks/mercado-pago?data.id=123&type=payment')
        .set(signedWebhook('123', 'wrong-secret'))
        .send({ type: 'payment', data: { id: '123' } });

      expect(response.status).toBe(401);
      expect(mpState.getPayment).not.toHaveBeenCalled();
    });

    it('marks the order as paid and delivers the keys when the payment is approved', async () => {
      const created = await createOrder();
      mpState.getPayment.mockResolvedValue({
        id: 123,
        status: 'approved',
        external_reference: created.body.order.id,
        transaction_amount: 149.9,
      });

      const response = await request(app)
        .post('/api/webhooks/mercado-pago?data.id=123&type=payment')
        .set(signedWebhook('123'))
        .send({ type: 'payment', data: { id: '123' } });

      expect(response.status).toBe(200);
      expect(response.body.orderStatus).toBe('paid');
      const stored = db.current.read('orders', created.body.order.id)!;
      expect(stored).toMatchObject({ status: 'paid', mp_payment_id: '123' });
      expect((stored['items'] as { activation_keys: string[] }[])[0]!.activation_keys).toHaveLength(2);
    });

    it('does not mark as paid when the paid amount differs from the order total', async () => {
      const created = await createOrder();
      mpState.getPayment.mockResolvedValue({
        id: 123,
        status: 'approved',
        external_reference: created.body.order.id,
        transaction_amount: 1,
      });

      const response = await request(app)
        .post('/api/webhooks/mercado-pago?data.id=123&type=payment')
        .set(signedWebhook('123'))
        .send({ type: 'payment', data: { id: '123' } });

      expect(response.body.orderStatus).toBeNull();
      expect(db.current.read('orders', created.body.order.id)!['status']).toBe('payment_pending');
    });
  });

  describe('avaliações', () => {
    it('lets a logged user review a game once and lists it publicly', async () => {
      const save = await request(app)
        .put(`/api/games/${GTA}/reviews/mine`)
        .set(asUser())
        .send({ rating: 5, text: 'Muito bom!' });
      await request(app)
        .put(`/api/games/${GTA}/reviews/mine`)
        .set(asUser())
        .send({ rating: 4, text: 'Mudei de ideia, é bom.' });

      const list = await request(app).get(`/api/games/${GTA}/reviews`);

      expect(save.status).toBe(200);
      expect(list.body.total).toBe(1);
      expect(list.body.reviews[0]).toMatchObject({ author: 'Jogador Teste', rating: 4 });
    });
  });

  describe('admin', () => {
    it('requires a reason to cancel an order and records it in the audit log', async () => {
      const created = await createOrder();
      const id = created.body.order.id;

      const withoutReason = await request(app)
        .post(`/api/admin/orders/${id}/actions`)
        .set(asUser(ADMIN))
        .send({ action: 'cancel', reason: '' });
      const cancelled = await request(app)
        .post(`/api/admin/orders/${id}/actions`)
        .set(asUser(ADMIN))
        .send({ action: 'cancel', reason: 'Cliente desistiu da compra' });

      expect(withoutReason.status).toBe(400);
      expect(cancelled.status).toBe(200);
      expect(cancelled.body.order.status).toBe('cancelled');

      const detail = await request(app).get(`/api/admin/orders/${id}`).set(asUser(ADMIN));
      expect(detail.body.history[0]).toMatchObject({
        action: 'order.cancelled',
        actor: ADMIN,
        reason: 'Cliente desistiu da compra',
      });
    });

    it('imports keys without duplicates', async () => {
      const first = await request(app)
        .post('/api/admin/keys')
        .set(asUser(ADMIN))
        .send({ product_id: GTA, codes: ['aaaaa-11111', 'BBBBB-22222', 'AAAAA-11111'] });
      const second = await request(app)
        .post('/api/admin/keys')
        .set(asUser(ADMIN))
        .send({ product_id: GTA, codes: ['AAAAA-11111', 'CCCCC-33333'] });
      const stock = await request(app).get('/api/admin/keys').set(asUser(ADMIN));

      expect(first.body.imported).toBe(2);
      expect(second.body).toMatchObject({ imported: 1, duplicates: 1 });
      expect(stock.body.stock).toEqual([{ product_id: GTA, available: 3, sold: 0 }]);
    });

    it('creates a catalog rule and applies the price to new orders', async () => {
      const created = await request(app)
        .post('/api/admin/products')
        .set(asUser(ADMIN))
        .send({ steam_app_id: 271590, name: 'GTA V', price_cents_override: 1000, active: true });

      const order = await createOrder();

      expect(created.status).toBe(201);
      expect(order.body.order.total_cents).toBe(2000);
    });
  });
});
