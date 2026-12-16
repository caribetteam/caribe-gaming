import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map, of, switchMap, take } from 'rxjs';
import { environment } from '../../../environments/environment';
import { ItemCarrinho } from '../models/item-carrinho';
import { LojaService } from './loja.service';

export type MetodoPagamento = 'pix' | 'cartao' | 'boleto';
export type ModoPagamento = 'demo' | 'mercadopago';
export type StatusPedido = 'pending' | 'payment_pending' | 'paid' | 'failed' | 'cancelled' | 'completed';

export interface CreateOrderRequest {
  items: Array<{
    productId: string;
    quantity: number;
  }>;
  paymentMethod: MetodoPagamento;
  idempotencyKey: string;
  customer: {
    name: string;
    email: string;
    cpfCnpj: string;
  };
}

export interface ItemPedido {
  product_id: string;
  name: string;
  image_url: string | null;
  quantity: number;
  unit_price_cents: number;
  /** Só vem preenchido depois que o pagamento é confirmado. */
  activation_keys: string[];
}

/** QR code do Pix ou dados do boleto, gerados pelo Mercado Pago. */
export interface DadosPagamento {
  qr_code: string | null;
  qr_code_base64: string | null;
  ticket_url: string | null;
  digitable_line: string | null;
  barcode: string | null;
  expires_at: string | null;
}

/** Cartão tokenizado no navegador pelo Mercado Pago (o número do cartão não passa pelo backend). */
export interface PagamentoCartao {
  token: string;
  paymentMethodId: string;
  installments: number;
}

export interface ConfigPagamento {
  modo: ModoPagamento;
  /** Public Key do Mercado Pago, para o formulário de cartão. */
  publicKey: string | null;
  /** O backend aceita "simular pagamento"? (desligado em produção) */
  simulacao: boolean;
}

export interface Pedido {
  id: string;
  order_number: string;
  status: StatusPedido;
  total_cents: number;
  payment_method: MetodoPagamento;
  /** demo: pagamento simulado; mercadopago: Mercado Pago dentro do site; free: sem cobrança. */
  payment_mode: 'demo' | 'mercadopago' | 'free';
  payment_url: string | null;
  mp_payment_id: string | null;
  /** Pix/boleto do Mercado Pago enquanto o pagamento está pendente. */
  payment_data?: DadosPagamento | null;
  created_at: string;
  paid_at: string | null;
  email_sent: boolean;
  /** Pago, mas a chave ainda não chegou (o estoque acabou durante a compra). Vai por e-mail. */
  keys_pending?: boolean;
  items: ItemPedido[];
}

/** Mantido para quem já importava o nome antigo. */
export type CreatedOrder = Pedido;

export const PEDIDO_PAGO: StatusPedido[] = ['paid', 'completed'];

/** Mensagem amigável a partir do erro do backend ({ error: { message } }). */
export function mensagemDeErro(erro: unknown, padrao = 'Algo deu errado. Tente novamente.'): string {
  if (erro instanceof HttpErrorResponse) {
    if (erro.status === 0) return 'Sem conexão com o servidor. Verifique sua internet.';
    const mensagem = erro.error?.error?.message;
    if (typeof mensagem === 'string' && mensagem) return mensagem;
  }
  return padrao;
}

/** Pedidos e pagamento: tudo é decidido no backend (preço, status, chaves). */
@Injectable({ providedIn: 'root' })
export class CheckoutApiService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.backendUrl}/api/orders`;
  private readonly loja = inject(LojaService);

  criarPedido(
    itens: ItemCarrinho[],
    paymentMethod: MetodoPagamento,
    customer: CreateOrderRequest['customer'],
    idempotencyKey: string,
  ): Observable<Pedido> {
    const items = itens.map((item) => ({
      productId: String(item.id),
      quantity: item.quantidade ?? 1,
    }));

    return this.http
      .post<{ order: Pedido }>(this.baseUrl, {
        items,
        paymentMethod,
        idempotencyKey,
        customer,
      } satisfies CreateOrderRequest)
      .pipe(map((resposta) => resposta.order));
  }

  /** Consulta o pedido. Com paymentId (volta do Mercado Pago), o backend confere o pagamento antes. */
  obterPedido(id: string, paymentId?: string): Observable<Pedido> {
    const params: Record<string, string> = paymentId ? { payment_id: paymentId } : {};
    return this.http
      .get<{ order: Pedido }>(`${this.baseUrl}/${encodeURIComponent(id)}`, { params })
      .pipe(map((resposta) => resposta.order));
  }

  /** Só funciona com o backend em modo demo (PAYMENTS_MODE=demo). */
  pagarDemo(id: string): Observable<Pedido> {
    return this.http
      .post<{ order: Pedido }>(`${this.baseUrl}/${encodeURIComponent(id)}/demo-pay`, {})
      .pipe(map((resposta) => resposta.order));
  }

  /** Cartão (Mercado Pago): manda só o token do cartão. Recusado = erro 402 com o motivo. */
  pagarComCartao(id: string, cartao: PagamentoCartao): Observable<Pedido> {
    return this.http
      .post<{ order: Pedido }>(`${this.baseUrl}/${encodeURIComponent(id)}/card-payment`, cartao)
      .pipe(map((resposta) => resposta.order));
  }

  /** Conta de teste do Mercado Pago: confirma um Pix/boleto de teste (que não tem como ser pago). */
  simularPagamento(id: string): Observable<Pedido> {
    return this.http
      .post<{ order: Pedido }>(`${this.baseUrl}/${encodeURIComponent(id)}/simulate-payment`, {})
      .pipe(map((resposta) => resposta.order));
  }

  /** Desistiu do pagamento: cancela o pedido (e o Pix/boleto dele no Mercado Pago). */
  cancelarPedido(id: string): Observable<Pedido> {
    return this.http
      .post<{ order: Pedido }>(`${this.baseUrl}/${encodeURIComponent(id)}/cancel`, {})
      .pipe(map((resposta) => resposta.order));
  }

  /**
   * Como o backend cobra: 'demo' (pagamento simulado) ou 'mercadopago' (Checkout Transparente).
   * Vem no catálogo, que a loja já carregou (sem requisição extra); /api/health só se ele falhar.
   */
  configPagamento(): Observable<ConfigPagamento> {
    return this.loja.catalogo().pipe(
      take(1),
      switchMap((catalogo) => {
        if (catalogo) {
          const p = catalogo.payments;
          return of<ConfigPagamento>({
            modo: p.mode === 'mercadopago' ? 'mercadopago' : 'demo',
            publicKey: p.mercado_pago_public_key ?? null,
            simulacao: p.simulated === true,
          });
        }
        return this.http
          .get<{ payments?: string; mercadoPagoPublicKey?: string | null; simulatedPayments?: boolean }>(
            `${environment.backendUrl}/api/health`,
          )
          .pipe(
            map((resposta): ConfigPagamento => ({
              modo: resposta.payments === 'mercadopago' ? 'mercadopago' : 'demo',
              publicKey: resposta.mercadoPagoPublicKey ?? null,
              simulacao: resposta.simulatedPayments === true,
            })),
          );
      }),
    );
  }

  modoPagamento(): Observable<ModoPagamento> {
    return this.configPagamento().pipe(map((config) => config.modo));
  }

  meusPedidos(): Observable<Pedido[]> {
    return this.http.get<{ orders: Pedido[] }>(this.baseUrl).pipe(map((resposta) => resposta.orders));
  }
}
