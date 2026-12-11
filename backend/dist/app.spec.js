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
function query(docs) {
    const chain = {};
    for (const method of ['where', 'orderBy', 'limit', 'doc']) {
        chain[method] = vi.fn(() => chain);
    }
    chain['get'] = vi.fn(() => Promise.resolve({ docs, empty: docs.length === 0 }));
    return chain;
}
describe('backend API', () => {
    let app;
    beforeAll(async () => {
        ({ app } = await import('./app.js'));
    });
    beforeEach(() => {
        vi.clearAllMocks();
        state.verifyIdToken.mockResolvedValue({ uid: 'firebase-user-1' });
    });
    it('returns 401 when a protected route has no token', async () => {
        const response = await request(app).get('/api/cart');
        expect(response.status).toBe(401);
        expect(response.body.error.code).toBe('authentication_required');
    });
    it('returns 401 when the Firebase token is invalid', async () => {
        state.verifyIdToken.mockRejectedValue(new Error('bad token'));
        const response = await request(app).get('/api/cart').set('Authorization', 'Bearer bad');
        expect(response.status).toBe(401);
        expect(response.body.error.code).toBe('invalid_token');
    });
    it('rejects invalid cart input with the Zod error contract', async () => {
        const response = await request(app)
            .post('/api/cart/items')
            .set('Authorization', 'Bearer test-token')
            .send({ productId: 'product-1', quantity: 0 });
        expect(response.status).toBe(400);
        expect(response.body.error.code).toBe('invalid_cart_item');
        expect(state.collection).not.toHaveBeenCalled();
    });
    it('ignores a repeated webhook status without updating the order', async () => {
        const orderRef = { id: 'order-1' };
        state.collection.mockReturnValue(query([{ ref: orderRef }]));
        const transaction = {
            get: vi.fn(() => Promise.resolve({ get: () => 'paid' })),
            update: vi.fn(),
        };
        state.runTransaction.mockImplementation((fn) => Promise.resolve(fn(transaction)));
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
        state.runTransaction.mockImplementation((fn) => Promise.resolve(fn(transaction)));
        const response = await request(app)
            .post('/api/webhooks/asaas')
            .set('asaas-access-token', 'test-webhook-token')
            .send({
            event: 'PAYMENT_CONFIRMED',
            payment: { id: 'pay_test', status: 'CONFIRMED' },
        });
        expect(response.status).toBe(204);
        expect(transaction.update).toHaveBeenCalledWith(orderRef, expect.objectContaining({ status: 'paid' }));
    });
});
