import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { HttpError } from '../middleware/error-handler.js';

const log = logger.child({ module: 'mercadopago' });

export type PaymentMethod = 'pix' | 'cartao' | 'boleto';

/** Dados do cartão já tokenizado no navegador (o número do cartão nunca passa pelo backend). */
export interface CardPaymentInput {
  token: string;
  /** Bandeira, como o Mercado Pago chama: master, visa, elo... */
  paymentMethodId: string;
  installments: number;
}

export interface CreateMpOrderInput {
  orderId: string;
  totalCents: number;
  paymentMethod: PaymentMethod;
  /** Obrigatório para cartão. */
  card?: CardPaymentInput;
}

export interface MercadoPagoOrderPayment {
  id: string;
  status: string;
  status_detail?: string;
  amount?: string;
  date_of_expiration?: string;
  payment_method?: {
    id?: string;
    type?: string;
    ticket_url?: string;
    qr_code?: string;
    qr_code_base64?: string;
    barcode_content?: string;
    digitable_line?: string;
  };
}

/** Order da API de Orders do Mercado Pago (POST/GET /v1/orders). */
export interface MercadoPagoOrder {
  id: string;
  status: string;
  status_detail?: string;
  external_reference?: string | null;
  total_amount: string;
  transactions?: { payments?: MercadoPagoOrderPayment[] };
}

export interface MercadoPagoPayment {
  id: number;
  status: string;
  status_detail?: string;
  external_reference?: string | null;
  transaction_amount: number;
  payment_type_id?: string;
}

/** O que o cliente precisa para pagar Pix ou boleto, gerado pelo Mercado Pago. */
export interface PaymentInstructions {
  qr_code: string | null;
  qr_code_base64: string | null;
  ticket_url: string | null;
  digitable_line: string | null;
  barcode: string | null;
  expires_at: string | null;
}

const PAYMENT_TYPES: Record<Exclude<PaymentMethod, 'cartao'>, { id: string; type: string }> = {
  pix: { id: 'pix', type: 'bank_transfer' },
  boleto: { id: 'boleto', type: 'ticket' },
};

/** Comprador de teste usado quando não há MERCADOPAGO_TEST_PAYER_EMAIL. */
export const DEFAULT_TEST_PAYER_EMAIL = 'test_payer@example.com';

/**
 * Pagador enviado ao Mercado Pago. Este projeto só cobra com a conta de teste, e o
 * Mercado Pago recusa misturar conta de teste com dados reais. Por isso o pagador é
 * SEMPRE o comprador de teste: nome, e-mail e CPF do cliente nunca vão para o Mercado Pago.
 * O pedido continua com o e-mail real do cliente, que é para onde vão as chaves.
 * `first_name: APRO` é o que a documentação de teste pede para o Pix ser aprovado.
 */
export function testPayer(method: PaymentMethod): Record<string, unknown> {
  return {
    email: env.mercadoPagoTestPayerEmail ?? DEFAULT_TEST_PAYER_EMAIL,
    first_name: 'APRO',
    last_name: 'Teste',
    identification: { type: 'CPF', number: '12345678909' },
    // O boleto exige endereço do pagador.
    ...(method === 'boleto'
      ? {
          address: {
            zip_code: '01310100',
            street_name: 'Avenida Paulista',
            street_number: '1000',
            neighborhood: 'Bela Vista',
            city: 'Sao Paulo',
            state: 'SP',
          },
        }
      : {}),
  };
}

/**
 * X-Idempotency-Key da cobrança. Fixa por tentativa: se a resposta se perder (timeout) e a
 * mesma tentativa for repetida, o Mercado Pago devolve a mesma order em vez de cobrar de novo.
 * - Cartão: pedido + token. O token do cartão é de uso único, então outro cartão (ou o
 *   mesmo cartão digitado de novo) gera outro token e uma tentativa nova.
 * - Pix/boleto: uma cobrança por pedido.
 */
export function mpIdempotencyKey(input: Pick<CreateMpOrderInput, 'orderId' | 'paymentMethod' | 'card'>): string {
  const base =
    input.paymentMethod === 'cartao'
      ? `card:${input.orderId}:${input.card?.token ?? ''}`
      : `${input.paymentMethod}:${input.orderId}`;
  return createHash('sha256').update(base).digest('hex');
}

/** Primeiro pagamento da order (a integração cria sempre um só). */
export function orderPayment(order: MercadoPagoOrder): MercadoPagoOrderPayment | undefined {
  return order.transactions?.payments?.[0];
}

/** QR code do Pix ou dados do boleto, do jeito que o site mostra. */
export function paymentInstructions(order: MercadoPagoOrder): PaymentInstructions | null {
  const payment = orderPayment(order);
  const method = payment?.payment_method;
  if (!method || (!method.qr_code && !method.digitable_line && !method.ticket_url)) return null;
  return {
    qr_code: method.qr_code ?? null,
    qr_code_base64: method.qr_code_base64 ?? null,
    ticket_url: method.ticket_url ?? null,
    digitable_line: method.digitable_line ?? null,
    barcode: method.barcode_content ?? null,
    expires_at: payment?.date_of_expiration ?? null,
  };
}

/** Motivo de recusa do cartão (status_detail) → mensagem para o cliente. */
export function cardRejectionMessage(statusDetail: string | undefined): string {
  switch (statusDetail) {
    case 'insufficient_amount':
      return 'Cartão recusado: saldo ou limite insuficiente.';
    case 'invalid_security_code':
    case 'bad_filled_security_code':
      return 'Cartão recusado: código de segurança inválido.';
    case 'invalid_expiration_date':
    case 'bad_filled_date':
      return 'Cartão recusado: data de validade inválida.';
    case 'bad_filled_other':
    case 'bad_filled_card_data':
      return 'Cartão recusado: confira os dados do cartão.';
    case 'call_for_authorize':
      return 'Cartão recusado: autorize o pagamento com o banco emissor e tente de novo.';
    case 'duplicated_payment':
      return 'Pagamento duplicado: este pagamento já foi feito.';
    case 'high_risk':
      return 'Pagamento recusado pela análise de segurança. Tente outro cartão.';
    default:
      return 'Cartão recusado pelo banco emissor. Confira os dados ou tente outro cartão.';
  }
}

/** Resultado da checagem da conta do token (feita uma vez por processo). */
let testAccountCheck: Promise<boolean> | undefined;

/** Só para os testes automatizados. */
export function resetTestAccountCheck(): void {
  testAccountCheck = undefined;
}

/** Erro do Mercado Pago com o corpo da resposta (ex.: 402 de cartão recusado traz a order). */
export class MercadoPagoApiError extends HttpError {
  constructor(
    public readonly httpStatus: number,
    public readonly body: unknown,
  ) {
    super(502, 'O Mercado Pago recusou a operação de pagamento.', 'mercadopago_request_failed');
  }
}

export class MercadoPagoService {
  /**
   * Este projeto só cobra com conta de teste. Token TEST-... é sempre sandbox; um token
   * APP_USR-... só é aceito se a conta dele for um usuário de teste (tag `test_user`).
   * Com token de conta real, nenhum pagamento é criado.
   */
  async ensureTestAccount(): Promise<void> {
    if (env.mercadoPagoAccessToken?.startsWith('TEST-')) return;
    testAccountCheck ??= this.request<{ id?: number; tags?: string[] }>('/users/me', { method: 'GET' })
      .then((user) => {
        const isTest = Array.isArray(user.tags) && user.tags.includes('test_user');
        log.info('mercadopago account checked', { accountId: user.id, isTest });
        return isTest;
      })
      .catch((error: unknown) => {
        testAccountCheck = undefined; // tenta de novo na próxima compra
        throw error;
      });
    if (!(await testAccountCheck)) {
      log.error('MERCADOPAGO_ACCESS_TOKEN is not from a test account: payment refused');
      throw new HttpError(
        503,
        'Pagamentos só funcionam com a conta de teste do Mercado Pago.',
        'payments_test_account_required',
      );
    }
  }

  ensureAvailable(): void {
    if (env.paymentsMode !== 'mercadopago' || !env.mercadoPagoAccessToken) {
      throw new HttpError(
        503,
        'Pagamentos via Mercado Pago não estão configurados neste ambiente.',
        'payments_unavailable',
      );
    }
  }

  /**
   * Cria a cobrança na API de Orders (Checkout Transparente): o cliente paga no próprio
   * site, sem ir para a página do Mercado Pago e sem login.
   * Cartão recusado não lança erro: volta a order com status `failed` para o site mostrar o motivo.
   */
  async createOrder(input: CreateMpOrderInput): Promise<MercadoPagoOrder> {
    this.ensureAvailable();
    await this.ensureTestAccount();

    const amount = (input.totalCents / 100).toFixed(2);
    let paymentMethod: Record<string, unknown>;
    if (input.paymentMethod === 'cartao') {
      if (!input.card) {
        throw new HttpError(400, 'Dados do cartão ausentes.', 'card_data_required');
      }
      paymentMethod = {
        id: input.card.paymentMethodId,
        type: 'credit_card',
        token: input.card.token,
        installments: input.card.installments,
      };
    } else {
      paymentMethod = { ...PAYMENT_TYPES[input.paymentMethod] };
    }

    const notificationUrl = env.backendPublicUrl
      ? `${env.backendPublicUrl}/api/webhooks/mercado-pago`
      : undefined;

    try {
      return await this.request<MercadoPagoOrder>('/v1/orders', {
        method: 'POST',
        headers: { 'X-Idempotency-Key': mpIdempotencyKey(input) },
        body: JSON.stringify({
          type: 'online',
          processing_mode: 'automatic',
          total_amount: amount,
          external_reference: input.orderId,
          payer: testPayer(input.paymentMethod),
          transactions: { payments: [{ amount, payment_method: paymentMethod }] },
          ...(notificationUrl ? { notification_url: notificationUrl } : {}),
        }),
      });
    } catch (error) {
      // 402 = pagamento recusado; o corpo traz a order em `data`.
      if (error instanceof MercadoPagoApiError && error.httpStatus === 402) {
        const data = (error.body as { data?: MercadoPagoOrder } | undefined)?.data;
        if (data?.id) return data;
      }
      throw error;
    }
  }

  async getOrder(mpOrderId: string): Promise<MercadoPagoOrder> {
    this.ensureAvailable();
    return this.request<MercadoPagoOrder>(`/v1/orders/${encodeURIComponent(mpOrderId)}`, { method: 'GET' });
  }

  /** Cancela uma order ainda não paga (o QR code do Pix / boleto deixa de valer). */
  async cancelOrder(mpOrderId: string): Promise<MercadoPagoOrder> {
    this.ensureAvailable();
    return this.request<MercadoPagoOrder>(`/v1/orders/${encodeURIComponent(mpOrderId)}/cancel`, {
      method: 'POST',
      headers: { 'X-Idempotency-Key': createHash('sha256').update(`cancel:${mpOrderId}`).digest('hex') },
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
        signal: AbortSignal.timeout(20_000),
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
        if (response.status === 402) {
          // 402 = pagamento recusado (ex.: cartão): é um resultado normal, não uma falha da integração.
          log.warn('mercadopago payment refused', { method, path, durationMs, errors: (body as { errors?: unknown })?.errors });
        } else {
          log.error('mercadopago request failed', { method, path, status: response.status, durationMs, body });
        }
        throw new MercadoPagoApiError(response.status, body);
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

/** Status de um pagamento (/v1/payments) → status do pedido. */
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

/** Status de uma order (/v1/orders) → status do pedido. */
export function mapMpOrderStatus(status: string): 'payment_pending' | 'paid' | 'failed' | null {
  switch (status) {
    case 'created':
    case 'processing':
    case 'action_required':
      return 'payment_pending';
    case 'processed':
      return 'paid';
    case 'failed':
    case 'canceled':
    case 'cancelled':
    case 'expired':
    case 'refunded':
    case 'charged_back':
      return 'failed';
    default:
      return null;
  }
}
