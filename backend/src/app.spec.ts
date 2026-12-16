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
process.env['MERCADOPAGO_PUBLIC_KEY'] = 'TEST-public-key';
process.env['MERCADOPAGO_WEBHOOK_SECRET'] = 'test-webhook-secret';
// O dotenv não sobrescreve o que já está definido: estes vazios impedem que os testes usem
// as credenciais reais do backend/.env (e-mails de verdade, webhook público...).
for (const key of [
  'EMAILJS_SERVICE_ID',
  'EMAILJS_TEMPLATE_ID',
  'EMAILJS_PUBLIC_KEY',
  'EMAILJS_PRIVATE_KEY',
  'EMAILJS_STOCK_TEMPLATE_ID',
  'MERCADOPAGO_TEST_PAYER_EMAIL',
  'BACKEND_PUBLIC_URL',
  'ALLOW_SIMULATED_PAYMENTS',
  'RAWG_API_KEY',
]) {
  process.env[key] = '';
}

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

const steamState = vi.hoisted(() => ({ steamPrice: vi.fn(), appDetails: vi.fn(), appReviews: vi.fn() }));
vi.mock('./lib/steam.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/steam.js')>()),
  steamPrice: steamState.steamPrice,
  appDetails: steamState.appDetails,
  appReviews: steamState.appReviews,
}));

/** Resposta da Steam (/api/appdetails) para os appids pedidos: preço R$ 74,95 e detalhes básicos. */
function steamAppDetails(params: { appids: string; filters?: string }) {
  return Object.fromEntries(
    params.appids.split(',').map((id) => [
      id,
      {
        success: true,
        data: {
          price_overview: { currency: 'BRL', initial: 7495, final: 7495, discount_percent: 0, initial_formatted: '', final_formatted: 'R$ 74,95' },
          ...(params.filters === 'price_overview'
            ? {}
            : {
                name: `Jogo ${id}`,
                short_description: `Descrição do jogo ${id}`,
                header_image: `https://cdn/${id}/header.jpg`,
                screenshots: [{ path_full: `https://cdn/${id}/shot1.jpg` }],
              }),
        },
      },
    ]),
  );
}

const mpState = vi.hoisted(() => ({
  createOrder: vi.fn(),
  getOrder: vi.fn(),
  getPayment: vi.fn(),
  cancelOrder: vi.fn(),
}));

// Só as chamadas HTTP ao Mercado Pago são simuladas; a validação de assinatura é a real.
vi.mock('./services/mercadopago.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./services/mercadopago.js')>();
  class MercadoPagoService extends original.MercadoPagoService {
    override createOrder = mpState.createOrder;
    override getOrder = mpState.getOrder;
    override getPayment = mpState.getPayment;
    override cancelOrder = mpState.cancelOrder;
  }
  return { ...original, MercadoPagoService };
});

// E-mail simulado: nenhum teste manda e-mail de verdade.
const emailState = vi.hoisted(() => ({
  configured: true,
  sendOrderEmail: vi.fn(),
  sendStockAlertEmail: vi.fn(),
}));
vi.mock('./services/email.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./services/email.js')>()),
  isEmailConfigured: () => emailState.configured,
  isStockEmailConfigured: () => emailState.configured,
  sendOrderEmail: emailState.sendOrderEmail,
  sendStockAlertEmail: emailState.sendStockAlertEmail,
}));

/** Order da API de Orders do Mercado Pago, como ela responde. */
function mpOrder(orderId: string, overrides: { status?: string; detail?: string; total?: string; method?: Record<string, unknown> } = {}) {
  return {
    id: 'ORDTST01',
    status: overrides.status ?? 'action_required',
    status_detail: overrides.detail ?? 'waiting_transfer',
    external_reference: orderId,
    total_amount: overrides.total ?? '149.90',
    transactions: {
      payments: [
        {
          id: 'PAY01',
          status: overrides.status ?? 'action_required',
          status_detail: overrides.detail ?? 'waiting_transfer',
          payment_method: overrides.method ?? {
            id: 'pix',
            type: 'bank_transfer',
            qr_code: '00020126pix-copia-e-cola',
            qr_code_base64: 'iVBORw0KGgo=',
            ticket_url: 'https://mp/pix/ticket',
          },
        },
      ],
    },
  };
}

const USER = 'firebase-user-1';
const ADMIN = 'firebase-admin-1';
const GTA = '3240220';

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
  let clearLastKnownPrices: typeof import('./services/catalog.js').clearLastKnownPrices;
  let invalidateStock: typeof import('./services/stock.js').invalidateStock;
  let invalidateProductsList: typeof import('./routes/products.js').invalidateProductsList;
  let resetStorefront: typeof import('./services/storefront.js').resetStorefront;

  /** Chaves disponíveis no estoque falso. */
  function seedKeys(productId: string, count: number, prefix = 'KEY') {
    for (let index = 1; index <= count; index++) {
      db.current.seed('key_stock', `${prefix}-${productId}-${index}`, {
        product_id: productId,
        code: `${prefix}-${productId}-${index}`,
        status: 'available',
      });
    }
  }
  function emptyStock() {
    db.current.collectionStore('key_stock').clear();
  }

  beforeAll(async () => {
    ({ app } = await import('./app.js'));
    ({ env } = await import('./config/env.js'));
    ({ invalidateCatalogOverrides, clearLastKnownPrices } = await import('./services/catalog.js'));
    ({ invalidateStock } = await import('./services/stock.js'));
    ({ invalidateProductsList } = await import('./routes/products.js'));
    ({ resetStorefront } = await import('./services/storefront.js'));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    db.current = new FakeFirestore();
    db.current.seed('profiles', ADMIN, { role: 'admin' });
    invalidateCatalogOverrides();
    clearLastKnownPrices();
    invalidateStock();
    invalidateProductsList();
    resetStorefront();
    steamState.appDetails.mockImplementation(async (params: { appids: string; filters?: string }) => steamAppDetails(params));
    steamState.appReviews.mockResolvedValue({ query_summary: { total_reviews: 200, total_positive: 180 } });
    seedKeys(GTA, 4);
    (env as { paymentsMode: string }).paymentsMode = 'mercadopago';
    (env as { simulatedPayments: boolean }).simulatedPayments = true;
    emailState.configured = true;
    emailState.sendOrderEmail.mockResolvedValue(undefined);
    emailState.sendStockAlertEmail.mockResolvedValue(undefined);
    mpState.cancelOrder.mockResolvedValue({ id: 'ORDTST01', status: 'canceled' });
    // Nenhuma chamada de rede escapa dos testes (cada teste que precisa simula o fetch).
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('rede desligada nos testes')));
    steamState.steamPrice.mockResolvedValue({ name: 'Grand Theft Auto V', priceCents: 7495 });
    mpState.createOrder.mockImplementation(async (input: { orderId: string }) => mpOrder(input.orderId));
    authState.getUser.mockResolvedValue({ uid: USER, displayName: 'Jogador Teste', email: 'j@example.com' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function createOrder(body = orderBody) {
    return request(app).post('/api/orders').set(asUser()).send(body);
  }

  it('exposes the payments mode on /api/health for the site', async () => {
    const response = await request(app).get('/api/health');
    expect(response.status).toBe(200);
    expect(response.body.payments).toBe('mercadopago');
    expect(response.body.mercadoPagoPublicKey).toBe('TEST-public-key');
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

    it('prices the order with the Steam price and creates the Pix charge on Mercado Pago', async () => {
      const response = await createOrder();

      expect(response.status).toBe(201);
      expect(response.body.order).toMatchObject({
        status: 'payment_pending',
        payment_mode: 'mercadopago',
        total_cents: 14990,
        payment_data: { qr_code: '00020126pix-copia-e-cola', qr_code_base64: 'iVBORw0KGgo=' },
      });
      expect(steamState.steamPrice).toHaveBeenCalledWith(3240220);
      expect(mpState.createOrder).toHaveBeenCalledWith({
        orderId: response.body.order.id,
        totalCents: 14990,
        paymentMethod: 'pix',
      });

      const stored = db.current.read('orders', response.body.order.id)!;
      expect(stored).toMatchObject({ user_id: USER, customer_email: 'cliente@example.com', mp_order_id: 'ORDTST01' });
      // Chaves só depois do pagamento
      expect(response.body.order.items[0].activation_keys).toEqual([]);
    });

    describe('cartão (Checkout Transparente)', () => {
      const card = { token: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4', paymentMethodId: 'master', installments: 1 };
      const cardOrder = () => createOrder({ ...orderBody, paymentMethod: 'cartao' });

      it('waits for the card token before calling the Mercado Pago', async () => {
        const created = await cardOrder();

        expect(created.body.order).toMatchObject({ status: 'payment_pending', payment_data: null });
        expect(mpState.createOrder).not.toHaveBeenCalled();
      });

      it('pays with the tokenized card and delivers the keys', async () => {
        const created = await cardOrder();
        const id = created.body.order.id;
        mpState.createOrder.mockResolvedValue(
          mpOrder(id, { status: 'processed', detail: 'accredited', method: { id: 'master', type: 'credit_card' } }),
        );

        const paid = await request(app).post(`/api/orders/${id}/card-payment`).set(asUser()).send(card);

        expect(paid.status).toBe(200);
        expect(paid.body.order.status).toBe('paid');
        expect(paid.body.order.items[0].activation_keys).toHaveLength(2);
        expect(mpState.createOrder).toHaveBeenCalledWith({ orderId: id, totalCents: 14990, paymentMethod: 'cartao', card });
      });

      it('keeps the order payable when the card is rejected', async () => {
        const created = await cardOrder();
        const id = created.body.order.id;
        mpState.createOrder.mockResolvedValue(mpOrder(id, { status: 'failed', detail: 'insufficient_amount' }));

        const rejected = await request(app).post(`/api/orders/${id}/card-payment`).set(asUser()).send(card);

        expect(rejected.status).toBe(402);
        expect(rejected.body.error).toMatchObject({ code: 'card_rejected', message: expect.stringContaining('insuficiente') });
        expect(db.current.read('orders', id)!['status']).toBe('payment_pending');
      });

      it('refuses a card payment for another user order', async () => {
        const created = await cardOrder();

        const response = await request(app)
          .post(`/api/orders/${created.body.order.id}/card-payment`)
          .set(asUser('someone-else'))
          .send(card);

        expect(response.status).toBe(404);
        expect(mpState.createOrder).not.toHaveBeenCalled();
      });
    });

    describe('Pix e boleto na conta de teste', () => {
      it('creates the boleto on Mercado Pago and shows its digitable line', async () => {
        const created = await createOrder({ ...orderBody, paymentMethod: 'boleto' });
        const id = created.body.order.id;

        expect(mpState.createOrder).toHaveBeenCalledWith({ orderId: id, totalCents: 14990, paymentMethod: 'boleto' });
        expect(created.body.order.status).toBe('payment_pending');
      });

      it('updates the order when the site polls and the Mercado Pago confirms the payment', async () => {
        const created = await createOrder();
        const id = created.body.order.id;
        mpState.getOrder.mockResolvedValue(mpOrder(id, { status: 'processed', detail: 'accredited' }));

        const polled = await request(app).get(`/api/orders/${id}`).set(asUser());

        expect(mpState.getOrder).toHaveBeenCalledWith('ORDTST01');
        expect(polled.body.order.status).toBe('paid');
        expect(polled.body.order.payment_data).toBeNull();
      });

      it('confirms a test Pix with the simulate button', async () => {
        const created = await createOrder();

        const paid = await request(app).post(`/api/orders/${created.body.order.id}/simulate-payment`).set(asUser());

        expect(paid.status).toBe(200);
        expect(paid.body.order.status).toBe('paid');
        expect(paid.body.order.items[0].activation_keys).toHaveLength(2);
      });

      it('does not simulate card payments', async () => {
        const created = await createOrder({ ...orderBody, paymentMethod: 'cartao' });

        const response = await request(app).post(`/api/orders/${created.body.order.id}/simulate-payment`).set(asUser());

        expect(response.status).toBe(409);
        expect(response.body.error.code).toBe('simulation_not_allowed');
      });
    });

    describe('pagador no modo teste do Mercado Pago', () => {
      const mutableEnv = () =>
        env as { mercadoPagoAccessToken: string | undefined; mercadoPagoTestPayerEmail: string | undefined };

      afterEach(() => {
        mutableEnv().mercadoPagoAccessToken = 'TEST-access-token';
        mutableEnv().mercadoPagoTestPayerEmail = undefined;
      });

      it('always pays as the configured test buyer, never with the customer data', async () => {
        const { testPayer } = await import('./services/mercadopago.js');
        mutableEnv().mercadoPagoTestPayerEmail = 'test_user_123@testuser.com';

        expect(testPayer('cartao')).toEqual({
          email: 'test_user_123@testuser.com',
          first_name: 'APRO',
          last_name: 'Teste',
          identification: { type: 'CPF', number: '12345678909' },
        });
      });

      it('uses a default test buyer and adds the address the boleto needs', async () => {
        const { testPayer, DEFAULT_TEST_PAYER_EMAIL } = await import('./services/mercadopago.js');

        const payer = testPayer('boleto');
        expect(payer['email']).toBe(DEFAULT_TEST_PAYER_EMAIL);
        expect(payer['address']).toMatchObject({ zip_code: '01310100', state: 'SP' });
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

    it('refuses Steam games that are not in the storefront nor registered by the admin', async () => {
      const response = await createOrder({ ...orderBody, items: [{ productId: '271590', quantity: 1 }] });
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('order_product_unavailable');
      expect(steamState.steamPrice).not.toHaveBeenCalled();
    });

    it('sells a game outside the storefront once the admin registers it as active', async () => {
      db.current.seed('products', '271590', { steam_app_id: 271590, name: 'GTA V Legacy', active: true });
      seedKeys('271590', 1);
      const response = await createOrder({ ...orderBody, items: [{ productId: '271590', quantity: 1 }] });
      expect(response.status).toBe(201);
      expect(response.body.order.total_cents).toBe(7495);
    });

    it('refuses the order when the game has no keys in stock, without inventing keys', async () => {
      emptyStock();
      const response = await createOrder();
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('order_out_of_stock');
      expect(mpState.createOrder).not.toHaveBeenCalled();
    });

    it('refuses the order when there are fewer keys than the quantity', async () => {
      emptyStock();
      seedKeys(GTA, 1);
      const response = await createOrder(); // pede 2
      expect(response.status).toBe(409);
      expect(response.body.error.message).toContain('só temos 1');
    });

    it('uses the admin price override and refuses deactivated games', async () => {
      db.current.seed('products', 'gta', { steam_app_id: 3240220, name: 'GTA V Promo', active: true, price_cents_override: 5000 });
      const priced = await createOrder();
      expect(priced.body.order.total_cents).toBe(10000);

      db.current.seed('products', 'gta', { steam_app_id: 3240220, name: 'GTA V', active: false });
      invalidateCatalogOverrides();
      const refused = await createOrder({ ...orderBody, idempotencyKey: 'checkout-2' });
      expect(refused.status).toBe(400);
      expect(refused.body.error.code).toBe('order_product_unavailable');
    });

    describe('quando a Steam falha', () => {
      const steamDown = async () => {
        const { SteamError } = await import('./lib/steam.js');
        steamState.steamPrice.mockRejectedValue(new SteamError('A Steam recusou a consulta.', 500));
      };
      const hoursAgo = (h: number) => new Date(Date.now() - h * 60 * 60_000).toISOString();

      it('saves the confirmed Steam price for later', async () => {
        await createOrder();
        await new Promise((resolve) => setImmediate(resolve));

        expect(db.current.read('steam_prices', GTA)).toMatchObject({
          appid: 3240220,
          name: 'Grand Theft Auto V',
          price_cents: 7495,
        });
      });

      it('charges the last known price when it is recent', async () => {
        db.current.seed('steam_prices', GTA, { name: 'Grand Theft Auto V', price_cents: 7000, updated_at: hoursAgo(2) });
        await steamDown();

        const response = await createOrder();

        expect(response.status).toBe(201);
        expect(response.body.order.total_cents).toBe(14000);
      });

      it('refuses the order when there is no recent saved price', async () => {
        db.current.seed('steam_prices', GTA, { name: 'Grand Theft Auto V', price_cents: 7000, updated_at: hoursAgo(25) });
        await steamDown();

        const response = await createOrder();

        expect(response.status).toBe(502);
        expect(response.body.error.code).toBe('steam_unavailable');
      });

      it('does not need Steam for a game with an admin price', async () => {
        db.current.seed('products', 'gta', { steam_app_id: 3240220, name: 'GTA V Promo', active: true, price_cents_override: 5000 });
        await steamDown();

        const response = await createOrder();

        expect(response.status).toBe(201);
        expect(response.body.order.total_cents).toBe(10000);
        expect(steamState.steamPrice).not.toHaveBeenCalled();
      });
    });

    it('returns the existing order for a repeated idempotency key without charging again', async () => {
      const first = await createOrder();
      const second = await createOrder();

      expect(second.status).toBe(201);
      expect(second.body.order.id).toBe(first.body.order.id);
      expect(mpState.createOrder).toHaveBeenCalledTimes(1);
    });

    it('completes free orders immediately and delivers the keys', async () => {
      steamState.steamPrice.mockResolvedValue({ name: 'Grand Theft Auto V', priceCents: 0 });

      const response = await createOrder({ ...orderBody, items: [{ productId: GTA, quantity: 1 }] });

      expect(response.body.order).toMatchObject({ status: 'paid', payment_mode: 'free', total_cents: 0 });
      expect(response.body.order.items[0].activation_keys).toHaveLength(1);
      expect(mpState.createOrder).not.toHaveBeenCalled();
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
    it('pays in demo mode, delivering keys from stock', async () => {
      (env as { paymentsMode: string }).paymentsMode = 'demo';
      emptyStock();
      db.current.seed('key_stock', 'k1', { product_id: GTA, code: 'REAL-KEY-1', status: 'available' });
      db.current.seed('key_stock', 'k2', { product_id: GTA, code: 'REAL-KEY-2', status: 'available' });

      const created = await createOrder();
      expect(created.body.order).toMatchObject({ status: 'payment_pending', payment_mode: 'demo', payment_url: null });

      const paid = await request(app).post(`/api/orders/${created.body.order.id}/demo-pay`).set(asUser());

      expect(paid.status).toBe(200);
      expect(paid.body.order.status).toBe('paid');
      const keys = paid.body.order.items[0].activation_keys;
      expect([...keys].sort()).toEqual(['REAL-KEY-1', 'REAL-KEY-2']);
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

    it('handles the `order` notification of the Orders API', async () => {
      const created = await createOrder();
      mpState.getOrder.mockResolvedValue(mpOrder(created.body.order.id, { status: 'processed', detail: 'accredited' }));

      const response = await request(app)
        .post('/api/webhooks/mercado-pago?data.id=ORDTST01&type=order')
        .set(signedWebhook('ordtst01')) // o Mercado Pago assina ids alfanuméricos em minúsculas
        .send({ type: 'order', data: { id: 'ORDTST01' } });

      expect(response.status).toBe(200);
      expect(response.body.orderStatus).toBe('paid');
      expect(mpState.getOrder).toHaveBeenCalledWith('ORDTST01');
    });
  });

  describe('estoque', () => {
    it('lists the games with keys in stock for the site', async () => {
      const response = await request(app).get('/api/stock');
      expect(response.status).toBe(200);
      expect(response.body.in_stock).toEqual([GTA]);
    });

    it('keeps the stock summary in step with sales and imports, without reading every key', async () => {
      // primeira consulta: monta o resumo contando as chaves
      expect((await request(app).get('/api/stock')).body.in_stock).toEqual([GTA]);
      expect(db.current.read('stock_summary', 'current')).toMatchObject({ products: { [GTA]: { available: 4, sold: 0 } } });

      (env as { paymentsMode: string }).paymentsMode = 'demo';
      const created = await createOrder(); // 2 chaves
      await request(app).post(`/api/orders/${created.body.order.id}/demo-pay`).set(asUser());
      expect(db.current.read('stock_summary', 'current')).toMatchObject({ products: { [GTA]: { available: 2, sold: 2 } } });

      await request(app).post('/api/admin/keys').set(asUser(ADMIN)).send({ product_id: GTA, codes: ['NOVA1-11111'] });
      const stock = await request(app).get('/api/admin/keys').set(asUser(ADMIN));
      expect(stock.body.stock).toEqual([{ product_id: GTA, available: 3, sold: 2, waiting: 0 }]);
    });

    it('lets the admin zero a game stock without deleting the keys (the game stays on sale)', async () => {
      const response = await request(app).delete(`/api/admin/keys/${GTA}`).set(asUser(ADMIN));
      expect(response.status).toBe(200);
      expect(response.body.removed).toBe(4);
      const keys = db.current.all('key_stock');
      expect(keys).toHaveLength(4);
      expect(keys.every(([, key]) => key['status'] === 'removed')).toBe(true);
      expect((await request(app).get('/api/stock')).body.in_stock).toEqual([]);

      const stock = await request(app).get('/api/admin/keys').set(asUser(ADMIN));
      expect(stock.body.stock).toEqual([]);
      // ainda à venda: dá para pedir aviso
      authState.getUser.mockResolvedValue({ uid: USER, email: 'fulano@example.com' });
      expect((await request(app).post('/api/stock-alerts').set(asUser()).send({ product_id: GTA })).status).toBe(201);
    });

    it('only admins can zero the stock', async () => {
      expect((await request(app).delete(`/api/admin/keys/${GTA}`).set(asUser())).status).toBe(403);
      expect(db.current.all('key_stock').every(([, key]) => key['status'] === 'available')).toBe(true);
    });

    it('stores a back-in-stock alert once per account and game, on the account e-mail', async () => {
      emptyStock();
      authState.getUser.mockResolvedValue({ uid: USER, email: 'Fulano@Example.com' });
      // o e-mail do corpo é ignorado: o aviso vai para o e-mail da conta logada
      const send = () =>
        request(app).post('/api/stock-alerts').set(asUser()).send({ product_id: GTA, email: 'vitima@example.com' });
      const first = await send();
      expect(first.status).toBe(201);
      expect(first.body.email).toBe('fulano@example.com');
      expect((await send()).status).toBe(201);
      const alerts = db.current.all('stock_alerts');
      expect(alerts).toHaveLength(1);
      expect(alerts[0]![1]).toMatchObject({ product_id: GTA, email: 'fulano@example.com', notified_at: null });

      const stock = await request(app).get('/api/admin/keys').set(asUser(ADMIN));
      expect(stock.body.stock).toEqual([{ product_id: GTA, available: 0, sold: 0, waiting: 1 }]);
    });

    it('requires login to ask for a back-in-stock alert (no registering other people e-mails)', async () => {
      const response = await request(app).post('/api/stock-alerts').send({ product_id: GTA, email: 'vitima@example.com' });
      expect(response.status).toBe(401);
      expect(db.current.all('stock_alerts')).toHaveLength(0);
    });

    it('refuses an alert when the account has no e-mail', async () => {
      authState.getUser.mockResolvedValue({ uid: USER, email: undefined });
      const response = await request(app).post('/api/stock-alerts').set(asUser()).send({ product_id: GTA });
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('account_without_email');
    });

    it('refuses alerts for games that are not in the store', async () => {
      const response = await request(app).post('/api/stock-alerts').set(asUser()).send({ product_id: '271590' });
      expect(response.status).toBe(404);
    });

    it('e-mails the people waiting when the admin imports keys', async () => {
      emptyStock();
      authState.getUser.mockResolvedValue({ uid: USER, email: 'fulano@example.com' });
      await request(app).post('/api/stock-alerts').set(asUser()).send({ product_id: GTA });

      const imported = await request(app).post('/api/admin/keys').set(asUser(ADMIN)).send({ product_id: GTA, codes: ['NOVA1-11111'] });

      expect(imported.body.alertsSent).toBe(1);
      expect(emailState.sendStockAlertEmail).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'fulano@example.com' }),
        expect.anything(),
      );
      expect(db.current.all('stock_alerts')[0]![1]['notified_at']).toBeTruthy();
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
      // o Pix antigo também deixa de valer no Mercado Pago
      expect(mpState.cancelOrder).toHaveBeenCalledWith('ORDTST01');

      const detail = await request(app).get(`/api/admin/orders/${id}`).set(asUser(ADMIN));
      expect(detail.body.history[0]).toMatchObject({
        action: 'order.cancelled',
        actor: ADMIN,
        reason: 'Cliente desistiu da compra',
      });
    });

    it('imports keys without duplicates', async () => {
      emptyStock();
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
      expect(stock.body.stock).toEqual([{ product_id: GTA, available: 3, sold: 0, waiting: 0 }]);
    });

    it('completes paid orders that were waiting for keys when the admin imports them', async () => {
      (env as { paymentsMode: string }).paymentsMode = 'demo';
      const created = await createOrder(); // 2 chaves, há 4 em estoque
      // o estoque acaba antes do pagamento (outra compra levou as chaves)
      emptyStock();
      seedKeys(GTA, 1, 'LAST');
      invalidateStock();

      const paid = await request(app).post(`/api/orders/${created.body.order.id}/demo-pay`).set(asUser());
      expect(paid.body.order).toMatchObject({ status: 'paid', keys_pending: true });
      expect(paid.body.order.items[0].activation_keys).toEqual([]); // nada aparece até completar
      const waiting = db.current.read('orders', created.body.order.id)!;
      expect(waiting['keys_pending_products']).toEqual([GTA]);
      expect((waiting['items'] as { activation_keys: string[]; pending_keys: number }[])[0]).toMatchObject({
        activation_keys: [`LAST-${GTA}-1`],
        pending_keys: 1,
      });

      const imported = await request(app)
        .post('/api/admin/keys')
        .set(asUser(ADMIN))
        .send({ product_id: GTA, codes: ['NOVA1-11111'] });
      expect(imported.body).toMatchObject({ imported: 1, ordersCompleted: 1 });

      const done = await request(app).get(`/api/orders/${created.body.order.id}`).set(asUser());
      expect(done.body.order).toMatchObject({ keys_pending: false });
      expect([...done.body.order.items[0].activation_keys].sort()).toEqual([`LAST-${GTA}-1`, 'NOVA1-11111']);
    });

    it('changing only the price keeps a deactivated game out of sale', async () => {
      db.current.seed('products', GTA, { steam_app_id: 3240220, name: 'GTA V', active: false, price_cents_override: null });
      const response = await request(app)
        .patch(`/api/admin/products/${GTA}`)
        .set(asUser(ADMIN))
        .send({ price_cents_override: 1000 });
      expect(response.status).toBe(200);
      expect(db.current.read('products', GTA)).toMatchObject({ active: false, price_cents_override: 1000 });
    });

    it('creates a catalog rule and applies the price to new orders', async () => {
      const created = await request(app)
        .post('/api/admin/products')
        .set(asUser(ADMIN))
        .send({ steam_app_id: 3240220, name: 'GTA V', price_cents_override: 1000, active: true });

      const order = await createOrder();

      expect(created.status).toBe(201);
      expect(order.body.order.total_cents).toBe(2000);
    });
  });

  // -------------------------------------------------------------------------
  // Correções da revisão
  // -------------------------------------------------------------------------

  describe('pagamento simulado desligado (produção)', () => {
    beforeEach(() => {
      (env as { simulatedPayments: boolean }).simulatedPayments = false;
    });

    it('tells the site that simulation is off', async () => {
      const response = await request(app).get('/api/health');
      expect(response.body.simulatedPayments).toBe(false);
    });

    it('does not confirm a test Pix with the simulate button, and delivers no key', async () => {
      const created = await createOrder();
      const id = created.body.order.id;

      const response = await request(app).post(`/api/orders/${id}/simulate-payment`).set(asUser());

      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('simulated_payments_disabled');
      expect(db.current.read('orders', id)!['status']).toBe('payment_pending');
      expect(db.current.all('key_stock').every(([, key]) => key['status'] === 'available')).toBe(true);
    });

    it('does not create demo orders (they could never be paid) nor accept demo-pay', async () => {
      (env as { paymentsMode: string }).paymentsMode = 'demo';

      const created = await createOrder();
      expect(created.status).toBe(503);
      expect(created.body.error.code).toBe('payments_unavailable');
      expect(db.current.all('orders')).toHaveLength(0);

      db.current.seed('orders', 'a'.repeat(40), {
        user_id: USER,
        status: 'payment_pending',
        payment_mode: 'demo',
        payment_method: 'pix',
        total_cents: 7495,
        items: [{ product_id: GTA, name: 'GTA', quantity: 1, unit_price_cents: 7495, activation_keys: [] }],
        created_at: '2026-01-01',
      });
      const paid = await request(app).post(`/api/orders/${'a'.repeat(40)}/demo-pay`).set(asUser());
      expect(paid.status).toBe(403);
      expect(paid.body.error.code).toBe('simulated_payments_disabled');
    });

    it('still completes free orders (nothing to pay)', async () => {
      (env as { paymentsMode: string }).paymentsMode = 'demo';
      steamState.steamPrice.mockResolvedValue({ name: 'Grand Theft Auto V', priceCents: 0 });

      const response = await createOrder({ ...orderBody, items: [{ productId: GTA, quantity: 1 }] });

      expect(response.body.order).toMatchObject({ status: 'paid', payment_mode: 'free' });
    });
  });

  describe('cartão: sem cobrança em dobro', () => {
    const card = { token: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4', paymentMethodId: 'master', installments: 1 };
    const approved = (id: string) =>
      mpOrder(id, { status: 'processed', detail: 'accredited', method: { id: 'master', type: 'credit_card' } });
    const pay = (id: string, body = card) => request(app).post(`/api/orders/${id}/card-payment`).set(asUser()).send(body);

    it('charges only once when the card payment is sent twice at the same time', async () => {
      const created = await createOrder({ ...orderBody, paymentMethod: 'cartao' });
      const id = created.body.order.id;
      mpState.createOrder.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50)); // Mercado Pago demorando
        return approved(id);
      });

      const [first, second] = await Promise.all([pay(id), pay(id)]);

      expect([first.status, second.status].sort()).toEqual([200, 409]);
      expect([first, second].find((r) => r.status === 409)!.body.error.code).toBe('card_payment_in_progress');
      expect(mpState.createOrder).toHaveBeenCalledTimes(1);
      expect(db.current.all('key_stock').filter(([, key]) => key['status'] === 'sold')).toHaveLength(2);
      expect(db.current.read('orders', id)).toMatchObject({ status: 'paid', card_payment_started_at: null });
    });

    it('returns the paid order (without charging) when the card is sent again after approval', async () => {
      const created = await createOrder({ ...orderBody, paymentMethod: 'cartao' });
      const id = created.body.order.id;
      mpState.createOrder.mockResolvedValue(approved(id));

      await pay(id);
      const again = await pay(id);

      expect(again.status).toBe(200);
      expect(again.body.order.status).toBe('paid');
      expect(mpState.createOrder).toHaveBeenCalledTimes(1);
    });

    it('frees the order after a rejected card, so another card can be tried', async () => {
      const created = await createOrder({ ...orderBody, paymentMethod: 'cartao' });
      const id = created.body.order.id;
      mpState.createOrder.mockResolvedValueOnce(mpOrder(id, { status: 'failed', detail: 'insufficient_amount' }));
      mpState.createOrder.mockResolvedValueOnce(approved(id));

      const rejected = await pay(id);
      const retried = await pay(id, { ...card, token: 'f1f2f3f4f5f6f1f2f3f4f5f6f1f2f3f4' });

      expect(rejected.status).toBe(402);
      expect(retried.status).toBe(200);
      expect(retried.body.order.status).toBe('paid');
    });

    it('frees the order when the Mercado Pago is unreachable', async () => {
      const { HttpError } = await import('./middleware/error-handler.js');
      const created = await createOrder({ ...orderBody, paymentMethod: 'cartao' });
      const id = created.body.order.id;
      mpState.createOrder.mockRejectedValueOnce(new HttpError(502, 'fora do ar', 'mercadopago_unavailable'));

      const failed = await pay(id);

      expect(failed.status).toBe(502);
      expect(db.current.read('orders', id)).toMatchObject({ status: 'payment_pending', card_payment_started_at: null });
    });

    it('ignores a stale lock left by a crashed request', async () => {
      const created = await createOrder({ ...orderBody, paymentMethod: 'cartao' });
      const id = created.body.order.id;
      const stored = db.current.read('orders', id)!;
      db.current.seed('orders', id, { ...stored, card_payment_started_at: new Date(Date.now() - 5 * 60_000).toISOString() });
      mpState.createOrder.mockResolvedValue(approved(id));

      const paid = await pay(id);

      expect(paid.status).toBe(200);
      expect(paid.body.order.status).toBe('paid');
    });

    it('sends a fixed idempotency key per attempt to the Mercado Pago', async () => {
      const actual = await vi.importActual<typeof import('./services/mercadopago.js')>('./services/mercadopago.js');
      const fetchMock = vi.fn().mockImplementation(
        async () => new Response(JSON.stringify(approved('x'.repeat(40))), { status: 201 }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const input = { orderId: 'x'.repeat(40), totalCents: 7495, paymentMethod: 'cartao' as const, card };

      await new actual.MercadoPagoService().createOrder(input);
      await new actual.MercadoPagoService().createOrder(input);
      await new actual.MercadoPagoService().createOrder({ ...input, card: { ...card, token: 'outro-token-0000000000' } });

      const keys = fetchMock.mock.calls.map(([, init]) => (init as RequestInit & { headers: Record<string, string> }).headers['X-Idempotency-Key']);
      expect(keys[0]).toBe(keys[1]); // mesma tentativa repetida = mesma cobrança
      expect(keys[2]).not.toBe(keys[0]); // outro cartão = tentativa nova
      expect(actual.mpIdempotencyKey({ orderId: 'a', paymentMethod: 'pix' })).toBe(
        actual.mpIdempotencyKey({ orderId: 'a', paymentMethod: 'pix' }),
      );
      expect(actual.mpIdempotencyKey({ orderId: 'a', paymentMethod: 'pix' })).not.toBe(
        actual.mpIdempotencyKey({ orderId: 'b', paymentMethod: 'pix' }),
      );
    });
  });

  describe('cancelamento pelo cliente', () => {
    const cancel = (id: string, uid = USER) => request(app).post(`/api/orders/${id}/cancel`).set(asUser(uid));

    it('cancels the pending Pix on the site and on the Mercado Pago', async () => {
      const created = await createOrder();
      const id = created.body.order.id;

      const response = await cancel(id);

      expect(response.status).toBe(200);
      expect(response.body.order.status).toBe('cancelled');
      expect(response.body.order.payment_data).toBeNull();
      expect(mpState.cancelOrder).toHaveBeenCalledWith('ORDTST01');
      expect(db.current.read('orders', id)!['cancel_reason']).toBeTruthy();
      // o pedido cancelado não pode mais ser "pago" pelo botão de simulação
      const simulated = await request(app).post(`/api/orders/${id}/simulate-payment`).set(asUser());
      expect(simulated.status).toBe(409);
    });

    it('is idempotent and only works for the owner', async () => {
      const created = await createOrder();
      const id = created.body.order.id;

      expect((await cancel(id, 'someone-else')).status).toBe(404);
      expect((await cancel(id)).status).toBe(200);
      expect((await cancel(id)).status).toBe(200);
      expect(mpState.cancelOrder).toHaveBeenCalledTimes(1);
    });

    it('does not cancel a paid order', async () => {
      const created = await createOrder();
      const id = created.body.order.id;
      await request(app).post(`/api/orders/${id}/simulate-payment`).set(asUser());

      const response = await cancel(id);

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('order_already_paid');
      expect(db.current.read('orders', id)!['status']).toBe('paid');
    });

    it('keeps the order paid when the Pix was paid just before the cancel', async () => {
      const created = await createOrder();
      const id = created.body.order.id;
      mpState.cancelOrder.mockRejectedValue(new Error('order already processed'));
      mpState.getOrder.mockResolvedValue(mpOrder(id, { status: 'processed', detail: 'accredited' }));

      const response = await cancel(id);

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('order_already_paid');
      const stored = db.current.read('orders', id)!;
      expect(stored['status']).toBe('paid');
      expect((stored['items'] as { activation_keys: string[] }[])[0]!.activation_keys).toHaveLength(2);
    });

    it('does not cancel while a card charge is in progress', async () => {
      const created = await createOrder({ ...orderBody, paymentMethod: 'cartao' });
      const id = created.body.order.id;
      const stored = db.current.read('orders', id)!;
      db.current.seed('orders', id, { ...stored, card_payment_started_at: new Date().toISOString() });

      const response = await cancel(id);

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('card_payment_in_progress');
    });

    it('still delivers the keys if a cancelled Pix gets paid anyway (the money arrived)', async () => {
      const created = await createOrder();
      const id = created.body.order.id;
      await cancel(id);
      mpState.getOrder.mockResolvedValue(mpOrder(id, { status: 'processed', detail: 'accredited' }));

      const response = await request(app)
        .post('/api/webhooks/mercado-pago?data.id=ORDTST01&type=order')
        .set(signedWebhook('ordtst01'))
        .send({ type: 'order', data: { id: 'ORDTST01' } });

      expect(response.body.orderStatus).toBe('paid');
      expect(db.current.read('orders', id)!['keys_assigned_at']).toBeTruthy();
    });
  });

  describe('e-mail das chaves', () => {
    async function paidOrderWithFailedEmail() {
      emailState.sendOrderEmail.mockRejectedValueOnce(new Error('EmailJS recusou o envio (500).'));
      const created = await createOrder();
      const id = created.body.order.id;
      await request(app).post(`/api/orders/${id}/simulate-payment`).set(asUser());
      return id;
    }

    it('records the failure of the first e-mail', async () => {
      const id = await paidOrderWithFailedEmail();

      expect(emailState.sendOrderEmail).toHaveBeenCalledTimes(1);
      expect(db.current.read('orders', id)).toMatchObject({ email_error: 'EmailJS recusou o envio (500).', email_attempts: 1 });
    });

    it('does not retry right away (waits between attempts)', async () => {
      const id = await paidOrderWithFailedEmail();

      const response = await request(app).get(`/api/orders/${id}`).set(asUser());

      expect(response.body.order.email_sent).toBe(false);
      expect(emailState.sendOrderEmail).toHaveBeenCalledTimes(1);
    });

    it('retries by itself once the interval has passed', async () => {
      const id = await paidOrderWithFailedEmail();
      const stored = db.current.read('orders', id)!;
      db.current.seed('orders', id, { ...stored, email_last_attempt_at: new Date(Date.now() - 11 * 60_000).toISOString() });

      const response = await request(app).get(`/api/orders/${id}`).set(asUser());

      expect(response.body.order.email_sent).toBe(true);
      expect(emailState.sendOrderEmail).toHaveBeenCalledTimes(2);
      expect(db.current.read('orders', id)).toMatchObject({ email_attempts: 2, email_error: null });
    });

    it('also retries when the Mercado Pago notifies the payment again', async () => {
      const id = await paidOrderWithFailedEmail();
      const stored = db.current.read('orders', id)!;
      db.current.seed('orders', id, { ...stored, email_last_attempt_at: new Date(Date.now() - 11 * 60_000).toISOString() });
      mpState.getOrder.mockResolvedValue(mpOrder(id, { status: 'processed', detail: 'accredited' }));

      await request(app)
        .post('/api/webhooks/mercado-pago?data.id=ORDTST01&type=order')
        .set(signedWebhook('ordtst01'))
        .send({ type: 'order', data: { id: 'ORDTST01' } });

      expect(emailState.sendOrderEmail).toHaveBeenCalledTimes(2);
      expect(db.current.read('orders', id)!['email_sent_at']).toBeTruthy();
    });

    it('stops retrying by itself after the maximum attempts (the admin can still resend)', async () => {
      const id = await paidOrderWithFailedEmail();
      const stored = db.current.read('orders', id)!;
      db.current.seed('orders', id, {
        ...stored,
        email_attempts: 5,
        email_last_attempt_at: new Date(Date.now() - 60 * 60_000).toISOString(),
      });

      await request(app).get(`/api/orders/${id}`).set(asUser());
      expect(emailState.sendOrderEmail).toHaveBeenCalledTimes(1);

      const resent = await request(app).post(`/api/admin/orders/${id}/actions`).set(asUser(ADMIN)).send({ action: 'resend_email' });
      expect(resent.status).toBe(200);
      expect(resent.body.order.email_sent).toBe(true);
    });

    it('does not send twice when two requests retry at the same time', async () => {
      const id = await paidOrderWithFailedEmail();
      const stored = db.current.read('orders', id)!;
      db.current.seed('orders', id, { ...stored, email_last_attempt_at: new Date(Date.now() - 11 * 60_000).toISOString() });

      await Promise.all([
        request(app).get(`/api/orders/${id}`).set(asUser()),
        request(app).get(`/api/orders/${id}`).set(asUser()),
      ]);

      expect(emailState.sendOrderEmail).toHaveBeenCalledTimes(2); // 1ª falhou + 1 reenvio só
    });
  });

  describe('webhook: pagamentos da API de Orders', () => {
    it('acknowledges `payment` notifications with Orders API ids instead of failing forever', async () => {
      const response = await request(app)
        .post('/api/webhooks/mercado-pago?data.id=PAY01J5ABC&type=payment')
        .set(signedWebhook('pay01j5abc'))
        .send({ type: 'payment', data: { id: 'PAY01J5ABC' } });

      expect(response.status).toBe(200);
      expect(response.body.ignored).toBe(true);
      expect(mpState.getPayment).not.toHaveBeenCalled();
    });
  });

  describe('vitrine numa requisição (/api/catalogo)', () => {
    const quotaError = () => Object.assign(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'), { code: 8 });
    const STOREFRONT_GAME = '3240220'; // GTA, da vitrine fixa

    afterEach(() => {
      vi.useRealTimers();
    });

    it('returns prices, stock, admin games and payment mode in one public, CDN-cacheable response', async () => {
      db.current.seed('products', 'promo', { steam_app_id: Number(STOREFRONT_GAME), name: 'GTA V', active: true, price_cents_override: 5000 });
      db.current.seed('products', 'off', { steam_app_id: 1245620, name: 'Elden Ring', active: false });
      db.current.seed('products', 'novo', { steam_app_id: 271590, name: 'GTA V Legacy', active: true, platform: 'PC', category: 'Ação' });

      const response = await request(app).get('/api/catalogo'); // sem login

      expect(response.status).toBe(200);
      expect(response.headers['cache-control']).toBe('no-cache');
      expect(response.headers['cdn-cache-control']).toContain('s-maxage=');
      expect(response.body.degraded).toBe(false);
      expect(response.body.prices[STOREFRONT_GAME]).toMatchObject({ final: 5000, final_formatted: expect.stringContaining('50,00') });
      expect(response.body.prices['1245620']).toBeUndefined();
      expect(response.body.unavailable).toEqual([1245620]);
      expect(response.body.prices['271590']).toMatchObject({ final: 7495 });
      expect(response.body.in_stock).toEqual([Number(GTA)]);
      expect(response.body.admin_products).toEqual(
        expect.arrayContaining([
          { steam_app_id: 271590, name: 'GTA V Legacy', platform: 'PC', category: 'Ação', image_url: null },
        ]),
      );
      expect(response.body.payments).toEqual({ mode: 'mercadopago', simulated: true, mercado_pago_public_key: 'TEST-public-key' });
      // todos os ~425 jogos da vitrine, em lotes de 40 (e não um pedido por jogo)
      expect(steamState.appDetails.mock.calls.length).toBeLessThanOrEqual(12);
      expect(Object.keys(response.body.prices).length).toBeGreaterThan(400);
    });

    it('builds the catalog at most once a minute, whatever the number of visits', async () => {
      // 1ª visita: monta o catálogo (e, nesta base nova, o resumo do estoque)
      expect((await request(app).get('/api/catalogo')).status).toBe(200);
      const steamCallsAfterFirst = steamState.appDetails.mock.calls.length;
      const collection = vi.spyOn(db.current, 'collection');

      // mais 50 visitas no mesmo minuto: nenhuma leitura no Firestore, nenhuma consulta à Steam
      for (let visit = 0; visit < 50; visit++) {
        expect((await request(app).get('/api/catalogo')).status).toBe(200);
      }

      expect(collection).not.toHaveBeenCalled();
      expect(steamState.appDetails.mock.calls.length).toBe(steamCallsAfterFirst);
    });

    it('shows a stock change from the admin panel right away, without waiting for the cache', async () => {
      const before = (await request(app).get('/api/catalogo')).body;
      expect(before.in_stock).toContain(Number(GTA));

      expect((await request(app).delete(`/api/admin/keys/${GTA}`).set(asUser(ADMIN))).status).toBe(200);

      const after = (await request(app).get('/api/catalogo')).body;
      expect(after.in_stock).not.toContain(Number(GTA));
    });

    it('keeps the store browsable with the last good data when the Firestore quota is exceeded', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      db.current.seed('products', 'off', { steam_app_id: 1245620, name: 'Elden Ring', active: false });
      const before = (await request(app).get('/api/catalogo')).body;

      vi.setSystemTime(Date.now() + 10 * 60_000); // caches vencidos
      vi.spyOn(db.current, 'collection').mockImplementation(() => {
        throw quotaError();
      });
      const response = await request(app).get('/api/catalogo');

      expect(response.status).toBe(200);
      expect(response.body.degraded).toBe(true);
      expect(response.body.in_stock).toEqual(before.in_stock);
      expect(response.body.unavailable).toEqual([1245620]);
      expect(response.body.prices[STOREFRONT_GAME]).toEqual(before.prices[STOREFRONT_GAME]);
      expect(response.headers['cdn-cache-control']).toContain('s-maxage=10');
    });

    it('still opens (nobody marked as sold out) when the quota is exceeded on a fresh server', async () => {
      vi.spyOn(db.current, 'collection').mockImplementation(() => {
        throw quotaError();
      });

      const response = await request(app).get('/api/catalogo');

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ degraded: true, in_stock: null });
      expect(response.body.prices[STOREFRONT_GAME]).toMatchObject({ final: 7495 });
    });

    it('keeps the previous prices when the Steam fails', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      await request(app).get('/api/catalogo');

      vi.setSystemTime(Date.now() + 10 * 60_000);
      const { SteamError } = await import('./lib/steam.js');
      steamState.appDetails.mockRejectedValue(new SteamError('Steam indisponível.', 503));
      const response = await request(app).get('/api/catalogo');

      expect(response.status).toBe(200);
      expect(response.body.degraded).toBe(true);
      expect(response.body.prices[STOREFRONT_GAME]).toMatchObject({ final: 7495 });
    });
  });

  describe('página do jogo numa requisição (/api/jogos/:appid)', () => {
    it('returns Steam details with the admin price, the Steam rating and the stock', async () => {
      db.current.seed('products', 'promo', { steam_app_id: Number(GTA), name: 'GTA V', active: true, price_cents_override: 5000 });

      const response = await request(app).get(`/api/jogos/${GTA}`);

      expect(response.status).toBe(200);
      expect(response.headers['cache-control']).toBe('no-cache');
      expect(response.headers['cdn-cache-control']).toContain('s-maxage=');
      expect(response.body.details).toMatchObject({ name: `Jogo ${GTA}`, price_overview: { final: 5000 } });
      expect(response.body.steam_reviews).toEqual({ total_reviews: 200, total_positive: 180 });
      expect(response.body.in_stock).toBe(true);
    });

    it('says when the game has no keys, and marks games turned off by the admin', async () => {
      db.current.seed('products', 'off', { steam_app_id: 1245620, name: 'Elden Ring', active: false });

      const response = await request(app).get('/api/jogos/1245620');

      expect(response.body.in_stock).toBe(false);
      expect(response.body.details).toMatchObject({ caribe_indisponivel: true });
      expect(response.body.details.price_overview).toBeUndefined();
    });

    it('still opens without the Steam rating', async () => {
      steamState.appReviews.mockRejectedValue(new Error('fora do ar'));
      const response = await request(app).get(`/api/jogos/${GTA}`);
      expect(response.status).toBe(200);
      expect(response.body.steam_reviews).toBeNull();
    });

    it('answers 404 for an unknown game and 502 when the Steam is down', async () => {
      steamState.appDetails.mockResolvedValueOnce({ '999': { success: false } });
      expect((await request(app).get('/api/jogos/999')).status).toBe(404);

      const { SteamError } = await import('./lib/steam.js');
      steamState.appDetails.mockRejectedValueOnce(new SteamError('Steam indisponível.', 503));
      const down = await request(app).get('/api/jogos/998');
      expect(down.status).toBe(502);
      expect(down.body.error.code).toBe('steam_unavailable');
    });

    it('rejects an invalid appid', async () => {
      expect((await request(app).get('/api/jogos/abc')).status).toBe(400);
    });
  });

  describe('destaques da home numa requisição (/api/jogos/destaques)', () => {
    it('returns the short text and images of all requested games', async () => {
      const response = await request(app).get('/api/jogos/destaques?ids=10,20,30');

      expect(response.status).toBe(200);
      expect(response.headers['cache-control']).toContain('s-maxage=');
      expect(Object.keys(response.body.highlights)).toEqual(expect.arrayContaining(['10', '20', '30']));
      expect(response.body.highlights['10']).toEqual({
        short_description: 'Descrição do jogo 10',
        header_image: 'https://cdn/10/header.jpg',
        screenshot: 'https://cdn/10/shot1.jpg',
      });
    });

    it('leaves out a game the Steam does not return, without failing the others', async () => {
      steamState.appDetails.mockImplementation(async (params: { appids: string }) => {
        if (params.appids === '20') throw new Error('falhou');
        return steamAppDetails(params);
      });

      const response = await request(app).get('/api/jogos/destaques?ids=10,20');

      expect(response.status).toBe(200);
      expect(Object.keys(response.body.highlights)).toEqual(['10']);
    });

    it('limits the list (no fetching the whole Steam through it)', async () => {
      const ids = Array.from({ length: 13 }, (_, index) => index + 1).join(',');
      expect((await request(app).get(`/api/jogos/destaques?ids=${ids}`)).status).toBe(400);
      expect((await request(app).get('/api/jogos/destaques?ids=1,x')).status).toBe(400);
    });
  });

  describe('cota do Firestore esgotada', () => {
    it('explains the problem instead of "erro interno" when creating an order', async () => {
      vi.spyOn(db.current, 'collection').mockImplementation(() => {
        throw Object.assign(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'), { code: 8 });
      });

      const response = await createOrder();

      expect(response.status).toBe(503);
      expect(response.body.error.code).toBe('database_quota_exceeded');
      expect(response.body.error.message).toContain('limite diário');
      expect(mpState.createOrder).not.toHaveBeenCalled();
    });

    it('answers right away (no endless "Publicando...") when the quota runs out inside a transaction', async () => {
      // como o SDK de verdade: com várias tentativas ele fica repetindo RESOURCE_EXHAUSTED por minutos
      vi.spyOn(db.current, 'runTransaction').mockImplementation(((_fn: unknown, options?: { maxAttempts?: number }) =>
        options?.maxAttempts === 1
          ? Promise.reject(Object.assign(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'), { code: 8 }))
          : new Promise(() => {})) as never);

      const response = await request(app)
        .put(`/api/games/${GTA}/reviews/mine`)
        .set(asUser())
        .send({ rating: 3, text: 'Bom jogo' });

      expect(response.status).toBe(503);
      expect(response.body.error.code).toBe('database_quota_exceeded');
    }, 3000);
  });

  describe('RAWG', () => {
    afterEach(() => {
      (env as { rawgApiKey: string | undefined }).rawgApiKey = undefined;
    });

    it('answers 502 instead of hanging when the RAWG does not respond', async () => {
      (env as { rawgApiKey: string | undefined }).rawgApiKey = 'rawg-key';
      const fetchMock = vi.fn().mockRejectedValue(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
      vi.stubGlobal('fetch', fetchMock);

      const response = await request(app).get('/api/rawg/games/3498');

      expect(response.status).toBe(502);
      expect(response.body.error.code).toBe('rawg_unavailable');
      expect(fetchMock.mock.calls[0]![1]).toMatchObject({ signal: expect.any(AbortSignal) });
    });
  });
});
