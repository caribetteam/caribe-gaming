import { createHmac } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

process.env['APP_MODE'] = 'integrated';
process.env['FIREBASE_PROJECT_ID'] = 'test-project';
process.env['FIREBASE_CLIENT_EMAIL'] = 'test@test-project.iam.gserviceaccount.com';
process.env['FIREBASE_PRIVATE_KEY'] = 'test-private-key';
process.env['MERCADOPAGO_ACCESS_TOKEN'] = 'TEST-access-token';
process.env['MERCADOPAGO_WEBHOOK_SECRET'] = 'test-webhook-secret';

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

const orderBody = {
  items: [{ productId: '271590', quantity: 2 }],
  paymentMethod: 'pix',
  idempotencyKey: 'checkout-1',
  customer: { name: 'Cliente Teste', email: 'cliente@example.com', cpfCnpj: '12345678901' },
};

function signedWebhook(dataId: string, secret = 'test-webhook-secret') {
  const ts = '1700000000';
  const requestId = 'req-1';
  const v1 = createHmac('sha256', secret)
    .update(`id:${dataId};request-id:${requestId};ts:${ts};`)
    .digest('hex');
  return { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': requestId };
}

function mockOrderTransaction(order: Record<string, unknown>) {
  const transaction = {
    get: vi.fn(() => Promise.resolve({ exists: true, data: () => order })),
    update: vi.fn(),
  };
  state.collection.mockReturnValue({ doc: () => ({ id: 'order-1' }) });
  state.runTransaction.mockImplementation((fn: (t: typeof transaction) => unknown) =>
    Promise.resolve(fn(transaction)),
  );
  return transaction;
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
    expect(response.headers['x-request-id']).toBeTruthy();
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

  it('prices the order on the server, persists it and creates a Mercado Pago preference', async () => {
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
    mpState.createPreference.mockResolvedValue({
      id: 'pref_1',
      init_point: 'https://mp/checkout',
      sandbox_init_point: 'https://sandbox.mp/checkout',
    });

    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', 'Bearer test-token')
      .send(orderBody);

    expect(response.status).toBe(201);
    expect(response.body.order).toMatchObject({
      status: 'payment_pending',
      total_cents: 14990,
      mp_payment_id: null,
      // credencial TEST- usa o checkout sandbox
      payment_url: 'https://sandbox.mp/checkout',
    });
    const preference = mpState.createPreference.mock.calls[0]![0];
    expect(preference.items).toEqual([
      { id: 'grand-theft-auto-v', title: 'GTA V', quantity: 2, unitPriceCents: 7495 },
    ]);
    expect(preference.orderId).toBe(response.body.order.id);
    expect(orderRef.create).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 'firebase-user-1', status: 'pending', total_cents: 14990 }),
    );
    expect(orderRef.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'payment_pending', mp_preference_id: 'pref_1' }),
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
            mp_payment_id: null,
            payment_url: 'https://mp/checkout',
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
    expect(response.body.order.payment_url).toBe('https://mp/checkout');
    expect(orderRef.create).not.toHaveBeenCalled();
    expect(mpState.createPreference).not.toHaveBeenCalled();
  });

  it('rejects a webhook with an invalid signature', async () => {
    const response = await request(app)
      .post('/api/webhooks/mercado-pago?data.id=123&type=payment')
      .set(signedWebhook('123', 'wrong-secret'))
      .send({ type: 'payment', data: { id: '123' } });

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('invalid_webhook_signature');
    expect(mpState.getPayment).not.toHaveBeenCalled();
  });

  it('marks the order as paid when Mercado Pago approves the payment', async () => {
    const transaction = mockOrderTransaction({ status: 'payment_pending', total_cents: 14990 });
    mpState.getPayment.mockResolvedValue({
      id: 123,
      status: 'approved',
      external_reference: 'order-1',
      transaction_amount: 149.9,
    });

    const response = await request(app)
      .post('/api/webhooks/mercado-pago?data.id=123&type=payment')
      .set(signedWebhook('123'))
      .send({ type: 'payment', action: 'payment.updated', data: { id: '123' } });

    expect(response.status).toBe(200);
    expect(response.body.orderStatus).toBe('paid');
    expect(mpState.getPayment).toHaveBeenCalledWith('123');
    expect(transaction.update).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'paid', mp_payment_id: '123', mp_payment_status: 'approved' }),
    );
  });

  it('ignores a repeated webhook status without updating the order', async () => {
    const transaction = mockOrderTransaction({ status: 'paid', total_cents: 14990 });
    mpState.getPayment.mockResolvedValue({
      id: 123,
      status: 'approved',
      external_reference: 'order-1',
      transaction_amount: 149.9,
    });

    const response = await request(app)
      .post('/api/webhooks/mercado-pago?data.id=123&type=payment')
      .set(signedWebhook('123'))
      .send({ type: 'payment', data: { id: '123' } });

    expect(response.status).toBe(200);
    expect(transaction.update).not.toHaveBeenCalled();
  });

  it('does not mark as paid when the paid amount differs from the order total', async () => {
    const transaction = mockOrderTransaction({ status: 'payment_pending', total_cents: 14990 });
    mpState.getPayment.mockResolvedValue({
      id: 123,
      status: 'approved',
      external_reference: 'order-1',
      transaction_amount: 1,
    });

    const response = await request(app)
      .post('/api/webhooks/mercado-pago?data.id=123&type=payment')
      .set(signedWebhook('123'))
      .send({ type: 'payment', data: { id: '123' } });

    expect(response.status).toBe(200);
    expect(response.body.orderStatus).toBeNull();
    expect(transaction.update).not.toHaveBeenCalled();
  });
});
