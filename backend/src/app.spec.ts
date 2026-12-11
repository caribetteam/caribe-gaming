import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

process.env['APP_MODE'] = 'integrated';
process.env['FIREBASE_PROJECT_ID'] = 'test-project';
process.env['FIREBASE_CLIENT_EMAIL'] = 'test@test-project.iam.gserviceaccount.com';
process.env['FIREBASE_PRIVATE_KEY'] = 'test-private-key';
process.env['ASAAS_API_KEY'] = 'test-asaas-key';
process.env['ASAAS_WEBHOOK_TOKEN'] = 'test-webhook-token';

const state = vi.hoisted(() => ({
  collection: vi.fn(),
  runTransaction: vi.fn(),
  verifyIdToken: vi.fn(),
}));

vi.mock('./config/firebase.js', () => ({
  getDb: () => ({
    collection: state.collection,
    runTransaction: state.runTransaction,
  }),
  getAdminAuth: () => ({ verifyIdToken: state.verifyIdToken }),
}));

const asaasState = vi.hoisted(() => ({
  createCustomer: vi.fn(),
  createPayment: vi.fn(),
}));

vi.mock('./services/asaas.js', () => ({
  AsaasService: class {
    ensureAvailable() {}
    createCustomer = asaasState.createCustomer;
    createPayment = asaasState.createPayment;
  },
  asaasBillingType: () => 'PIX',
}));

const orderBody = {
  items: [{ productId: '271590', quantity: 2 }],
  paymentMethod: 'pix',
  idempotencyKey: 'checkout-1',
  customer: { name: 'Cliente Teste', email: 'cliente@example.com', cpfCnpj: '12345678901' },
};

function query(docs: unknown[]) {
  const chain: Record<string, unknown> = {};
  for (const method of ['where', 'orderBy', 'limit', 'doc']) {
    chain[method] = vi.fn(() => chain);
  }
  chain['get'] = vi.fn(() => Promise.resolve({ docs, empty: docs.length === 0 }));
  return chain;
}

describe('backend API', () => {
  let app: typeof import('./app.js').app;

  beforeAll(async () => {
    ({ app } = await import('./app.js'));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    state.verifyIdToken.mockResolvedValue({ uid: 'firebase-user-1' });
  });

  it('returns 401 when a protected route has no token', async () => {
    const response = await request(app).get('/api/favorites');

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('authentication_required');
  });

  it('returns 401 when the Firebase token is invalid', async () => {
    state.verifyIdToken.mockRejectedValue(new Error('bad token'));

    const response = await request(app).get('/api/favorites').set('Authorization', 'Bearer bad');

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('invalid_token');
  });

  it('rejects invalid order input with the Zod error contract', async () => {
    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', 'Bearer test-token')
      .send({ items: [], paymentMethod: 'pix' });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('invalid_order_request');
    expect(state.collection).not.toHaveBeenCalled();
  });

  it('prices the order on the server, persists it and stores the Asaas payment', async () => {
    const orderRef = {
      get: vi.fn(() => Promise.resolve({ exists: false })),
      create: vi.fn(() => Promise.resolve()),
      update: vi.fn(() => Promise.resolve()),
    };
    const missingDoc = { get: () => Promise.resolve({ exists: false, data: () => undefined }) };
    const steamProduct = {
      id: 'grand-theft-auto-v',
      exists: true,
      data: () => ({ name: 'GTA V', price_cents: 7495, active: true }),
    };
    state.collection.mockImplementation((name: string) =>
      name === 'orders'
        ? { doc: () => orderRef }
        : {
            doc: () => missingDoc,
            where: () => ({ limit: () => ({ get: () => Promise.resolve({ docs: [steamProduct] }) }) }),
          },
    );
    asaasState.createCustomer.mockResolvedValue({ id: 'cus_1' });
    asaasState.createPayment.mockResolvedValue({ id: 'pay_1', status: 'PENDING', invoiceUrl: 'https://pay' });

    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', 'Bearer test-token')
      .send(orderBody);

    expect(response.status).toBe(201);
    expect(response.body.order).toMatchObject({
      status: 'payment_pending',
      total_cents: 14990,
      asaas_payment_id: 'pay_1',
      payment_url: 'https://pay',
    });
    expect(asaasState.createPayment).toHaveBeenCalledWith(expect.objectContaining({ valueCents: 14990 }));
    expect(orderRef.create).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 'firebase-user-1', status: 'pending', total_cents: 14990 }),
    );
    expect(orderRef.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'payment_pending', asaas_payment_id: 'pay_1' }),
    );
  });

  it('returns the existing order for a repeated idempotency key without charging again', async () => {
    const orderRef = {
      get: vi.fn(() =>
        Promise.resolve({
          exists: true,
          data: () => ({
            order_number: 'CG-1',
            status: 'payment_pending',
            total_cents: 14990,
            payment_method: 'pix',
            asaas_payment_id: 'pay_1',
            payment_url: null,
          }),
        }),
      ),
      create: vi.fn(),
    };
    state.collection.mockReturnValue({ doc: () => orderRef });

    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', 'Bearer test-token')
      .send(orderBody);

    expect(response.status).toBe(201);
    expect(response.body.order.asaas_payment_id).toBe('pay_1');
    expect(orderRef.create).not.toHaveBeenCalled();
    expect(asaasState.createPayment).not.toHaveBeenCalled();
  });

  it('ignores a repeated webhook status without updating the order', async () => {
    const orderRef = { id: 'order-1' };
    state.collection.mockReturnValue(query([{ ref: orderRef }]));
    const transaction = {
      get: vi.fn(() => Promise.resolve({ get: () => 'paid' })),
      update: vi.fn(),
    };
    state.runTransaction.mockImplementation((fn: (t: typeof transaction) => unknown) =>
      Promise.resolve(fn(transaction)),
    );

    const response = await request(app)
      .post('/api/webhooks/asaas')
      .set('asaas-access-token', 'test-webhook-token')
      .send({
        event: 'PAYMENT_CONFIRMED',
        payment: { id: 'pay_test', status: 'CONFIRMED' },
      });

    expect(response.status).toBe(204);
    expect(transaction.update).not.toHaveBeenCalled();
  });

  it('advances the order status when the webhook brings a newer one', async () => {
    const orderRef = { id: 'order-1' };
    state.collection.mockReturnValue(query([{ ref: orderRef }]));
    const transaction = {
      get: vi.fn(() => Promise.resolve({ get: () => 'payment_pending' })),
      update: vi.fn(),
    };
    state.runTransaction.mockImplementation((fn: (t: typeof transaction) => unknown) =>
      Promise.resolve(fn(transaction)),
    );

    const response = await request(app)
      .post('/api/webhooks/asaas')
      .set('asaas-access-token', 'test-webhook-token')
      .send({
        event: 'PAYMENT_CONFIRMED',
        payment: { id: 'pay_test', status: 'CONFIRMED' },
      });

    expect(response.status).toBe(204);
    expect(transaction.update).toHaveBeenCalledWith(
      orderRef,
      expect.objectContaining({ status: 'paid' }),
    );
  });
});
