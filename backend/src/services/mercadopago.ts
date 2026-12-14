import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { HttpError } from '../middleware/error-handler.js';

const log = logger.child({ module: 'mercadopago' });

export type PaymentMethod = 'pix' | 'cartao' | 'boleto';

export interface PreferenceItem {
  id: string;
  title: string;
  quantity: number;
  unitPriceCents: number;
}

export interface CreatePreferenceInput {
  orderId: string;
  orderNumber: string;
  items: PreferenceItem[];
  paymentMethod: PaymentMethod;
  payer: { name: string; email: string; cpfCnpj: string };
}

export interface MercadoPagoPreference {
  id: string;
  init_point: string;
  sandbox_init_point?: string;
}

export interface MercadoPagoPayment {
  id: number;
  status: string;
  status_detail?: string;
  external_reference?: string | null;
  transaction_amount: number;
  payment_type_id?: string;
}

// Tipos que o Checkout Pro deixa de oferecer, para respeitar o método escolhido no site.
const EXCLUDED_TYPES: Record<PaymentMethod, string[]> = {
  pix: ['credit_card', 'debit_card', 'ticket', 'prepaid_card'],
  cartao: ['ticket', 'bank_transfer', 'atm'],
  boleto: ['credit_card', 'debit_card', 'bank_transfer', 'prepaid_card'],
};

export class MercadoPagoService {
  ensureAvailable(): void {
    if (env.paymentsMode !== 'mercadopago' || !env.mercadoPagoAccessToken) {
      throw new HttpError(
        503,
        'Pagamentos via Mercado Pago não estão configurados neste ambiente.',
        'payments_unavailable',
      );
    }
  }

  /** Credenciais de teste (TEST-...) usam o checkout sandbox. */
  checkoutUrl(preference: MercadoPagoPreference): string {
    const isTest = env.mercadoPagoAccessToken?.startsWith('TEST-');
    return (isTest ? preference.sandbox_init_point : undefined) ?? preference.init_point;
  }

  async createPreference(input: CreatePreferenceInput): Promise<MercadoPagoPreference> {
    this.ensureAvailable();
    const document = input.payer.cpfCnpj;
    const notificationUrl = env.backendPublicUrl
      ? `${env.backendPublicUrl}/api/webhooks/mercado-pago`
      : undefined;
    if (!notificationUrl) {
      log.warn('BACKEND_PUBLIC_URL not set: webhook will not be called, status depends on the return page', {
        orderId: input.orderId,
      });
    }

    return this.request<MercadoPagoPreference>('/checkout/preferences', {
      method: 'POST',
      // Mesma chave = mesma preferência, caso a requisição seja repetida.
      headers: { 'X-Idempotency-Key': input.orderId },
      body: JSON.stringify({
        items: input.items.map((item) => ({
          id: item.id,
          title: item.title,
          quantity: item.quantity,
          unit_price: item.unitPriceCents / 100,
          currency_id: 'BRL',
        })),
        payer: {
          name: input.payer.name,
          email: input.payer.email,
          identification: { type: document.length === 14 ? 'CNPJ' : 'CPF', number: document },
        },
        payment_methods: {
          excluded_payment_types: EXCLUDED_TYPES[input.paymentMethod].map((id) => ({ id })),
        },
        external_reference: input.orderId,
        statement_descriptor: 'CARIBE GAMING',
        back_urls: {
          success: `${env.publicAppUrl}/checkout?status=approved&order=${input.orderId}`,
          pending: `${env.publicAppUrl}/checkout?status=pending&order=${input.orderId}`,
          failure: `${env.publicAppUrl}/checkout?status=failure&order=${input.orderId}`,
        },
        // auto_return exige back_url https pública
        ...(env.publicAppUrl.startsWith('https://') ? { auto_return: 'approved' } : {}),
        ...(notificationUrl ? { notification_url: notificationUrl } : {}),
        metadata: { order_number: input.orderNumber },
      }),
    });
  }

  async getPayment(paymentId: string): Promise<MercadoPagoPayment> {
    this.ensureAvailable();
    return this.request<MercadoPagoPayment>(`/v1/payments/${encodeURIComponent(paymentId)}`, {
      method: 'GET',
    });
  }

  /** Pagamentos ligados a um pedido (external_reference), do mais recente ao mais antigo. */
  async searchPaymentsByOrder(orderId: string): Promise<MercadoPagoPayment[]> {
    this.ensureAvailable();
    const query = new URLSearchParams({
      external_reference: orderId,
      sort: 'date_created',
      criteria: 'desc',
    });
    const result = await this.request<{ results?: MercadoPagoPayment[] }>(
      `/v1/payments/search?${query.toString()}`,
      { method: 'GET' },
    );
    return result.results ?? [];
  }

  /**
   * Valida o header x-signature do webhook (HMAC-SHA256 do manifesto
   * `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`).
   */
  isValidWebhookSignature(params: {
    dataId: string;
    requestId: string | undefined;
    signature: string | undefined;
  }): boolean {
    const secret = env.mercadoPagoWebhookSecret;
    if (!secret || !params.signature) return false;

    const parts = Object.fromEntries(
      params.signature.split(',').map((part) => {
        const [key, ...rest] = part.trim().split('=');
        return [key, rest.join('=')];
      }),
    );
    if (!parts['ts'] || !parts['v1']) return false;

    let manifest = `id:${params.dataId.toLowerCase()};`;
    if (params.requestId) manifest += `request-id:${params.requestId};`;
    manifest += `ts:${parts['ts']};`;

    const expected = createHmac('sha256', secret).update(manifest).digest('hex');
    const received = String(parts['v1']);
    return (
      expected.length === received.length &&
      timingSafeEqual(Buffer.from(expected), Buffer.from(received))
    );
  }

  private async request<T>(path: string, init: RequestInit): Promise<T> {
    const started = Date.now();
    const method = init.method ?? 'GET';
    try {
      const response = await fetch(`${env.mercadoPagoApiUrl}${path}`, {
        ...init,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${env.mercadoPagoAccessToken}`,
          ...init.headers,
        },
      });

      const body: unknown = await response.json().catch(() => undefined);
      const durationMs = Date.now() - started;
      if (!response.ok) {
        log.error('mercadopago request failed', { method, path, status: response.status, durationMs, body });
        throw new HttpError(
          502,
          'O Mercado Pago recusou a operação de pagamento.',
          'mercadopago_request_failed',
        );
      }

      log.info('mercadopago request', { method, path, status: response.status, durationMs });
      return body as T;
    } catch (error) {
      if (error instanceof HttpError) {
        throw error;
      }
      log.error('mercadopago unavailable', { method, path, durationMs: Date.now() - started, error });
      throw new HttpError(502, 'Não foi possível conectar ao Mercado Pago.', 'mercadopago_unavailable');
    }
  }
}

/** Status do Mercado Pago → status do pedido. */
export function mapPaymentStatus(status: string): 'payment_pending' | 'paid' | 'failed' | null {
  switch (status) {
    case 'pending':
    case 'in_process':
    case 'authorized':
      return 'payment_pending';
    case 'approved':
      return 'paid';
    case 'rejected':
    case 'cancelled':
    case 'refunded':
    case 'charged_back':
      return 'failed';
    default:
      return null;
  }
}
