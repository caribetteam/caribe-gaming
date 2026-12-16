import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';
import { environment } from '../../../environments/environment';
import { StatusPedido } from './checkout-api.service';

export interface AdminSummary {
  orders: Record<StatusPedido, number>;
  pendingOrders: number;
  revenueCents: number;
  revenueLast30DaysCents: number;
  paidOrdersLast30Days: number;
  users: number;
  products: number;
  inactiveProducts: number;
  availableKeys: number;
  reviews: number;
  /** Pedidos pagos esperando chave (o estoque acabou durante a compra). */
  ordersWaitingKeys: number;
  paymentsMode: 'demo' | 'mercadopago';
}

/** Regra do catálogo sobre um jogo da Steam. */
export interface AdminProduct {
  id: string;
  steam_app_id: number;
  name: string;
  slug?: string;
  description?: string | null;
  image_url?: string | null;
  platform?: string | null;
  category?: string | null;
  /** null = usa o preço atual da Steam */
  price_cents_override: number | null;
  active: boolean;
  updated_at?: string;
}

export type AdminProductInput = Omit<AdminProduct, 'id' | 'updated_at'>;

export interface AdminOrder {
  id: string;
  order_number: string;
  user_id: string;
  customer_name: string | null;
  customer_email: string;
  status: StatusPedido;
  total_cents: number;
  payment_method: string;
  payment_mode: string;
  mp_payment_id: string | null;
  items_count: number;
  email_sent: boolean;
  /** Pago, mas faltam chaves: são entregues ao importar chaves do jogo. */
  keys_pending: boolean;
  created_at: string;
  updated_at: string;
  paid_at: string | null;
}

export interface AdminOrderItem {
  product_id: string;
  name: string;
  image_url: string | null;
  quantity: number;
  unit_price_cents: number;
  activation_keys: string[];
  /** Pedidos antigos: chaves inventadas (o sistema não gera mais). */
  demo_keys?: number;
  /** Chaves pagas que ainda faltam entregar. */
  pending_keys?: number;
}

export interface AdminOrderDetail extends AdminOrder {
  items: AdminOrderItem[];
  payment_url: string | null;
  mp_preference_id: string | null;
  mp_payment_status: string | null;
  keys_assigned_at: string | null;
  email_sent_at: string | null;
  email_error: string | null;
  cancel_reason: string | null;
}

export interface AuditEntry {
  id: string;
  actor: string;
  action: string;
  target_type: string;
  target_id: string;
  reason?: string;
  details?: Record<string, unknown>;
  created_at: string;
}

export type AdminOrderAction =
  | { action: 'cancel'; reason: string }
  | { action: 'mark_paid'; reason: string }
  | { action: 'complete'; reason?: string }
  | { action: 'reconcile' }
  | { action: 'resend_email' };

export interface AdminUser {
  id: string;
  display_name: string | null;
  email: string | null;
  role: 'customer' | 'admin';
  disabled: boolean;
  created_at: string;
  last_sign_in: string | null;
}

export interface KeyStock {
  product_id: string;
  available: number;
  sold: number;
  /** Pessoas esperando o aviso "voltou ao estoque". */
  waiting: number;
}

export interface ResultadoImportacao {
  imported: number;
  duplicates: number;
  /** Pedidos pagos que esperavam chave e foram completados. */
  ordersCompleted: number;
  /** Avisos "voltou ao estoque" enviados. */
  alertsSent: number;
}

@Injectable({ providedIn: 'root' })
export class AdminDataService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.backendUrl}/api/admin`;

  obterResumo(): Observable<AdminSummary> {
    return this.http.get<AdminSummary>(`${this.baseUrl}/summary`);
  }

  // Produtos
  obterProdutos(busca = ''): Observable<{ products: AdminProduct[] }> {
    return this.http.get<{ products: AdminProduct[] }>(`${this.baseUrl}/products`, {
      params: busca ? { q: busca } : {},
    });
  }

  criarProduto(product: AdminProductInput): Observable<{ product: AdminProduct }> {
    return this.http.post<{ product: AdminProduct }>(`${this.baseUrl}/products`, product);
  }

  atualizarProduto(id: string, product: Partial<AdminProductInput>): Observable<{ product: AdminProduct }> {
    return this.http.patch<{ product: AdminProduct }>(`${this.baseUrl}/products/${encodeURIComponent(id)}`, product);
  }

  desativarProduto(id: string): Observable<{ product: Pick<AdminProduct, 'id' | 'active'> }> {
    return this.http.delete<{ product: Pick<AdminProduct, 'id' | 'active'> }>(
      `${this.baseUrl}/products/${encodeURIComponent(id)}`,
    );
  }

  // Pedidos
  obterPedidos(filtro: { status?: string; busca?: string; cursor?: string | null; limite?: number } = {}): Observable<{
    orders: AdminOrder[];
    nextCursor: string | null;
  }> {
    const params: Record<string, string> = { limit: String(filtro.limite ?? 25) };
    if (filtro.status) params['status'] = filtro.status;
    if (filtro.busca) params['q'] = filtro.busca;
    if (filtro.cursor) params['cursor'] = filtro.cursor;
    return this.http.get<{ orders: AdminOrder[]; nextCursor: string | null }>(`${this.baseUrl}/orders`, { params });
  }

  obterPedido(id: string): Observable<{ order: AdminOrderDetail; history: AuditEntry[] }> {
    return this.http.get<{ order: AdminOrderDetail; history: AuditEntry[] }>(
      `${this.baseUrl}/orders/${encodeURIComponent(id)}`,
    );
  }

  executarAcaoPedido(id: string, acao: AdminOrderAction): Observable<{ order: AdminOrder }> {
    return this.http.post<{ order: AdminOrder }>(`${this.baseUrl}/orders/${encodeURIComponent(id)}/actions`, acao);
  }

  // Chaves
  obterEstoqueChaves(): Observable<{ stock: KeyStock[] }> {
    return this.http.get<{ stock: KeyStock[] }>(`${this.baseUrl}/keys`);
  }

  importarChaves(productId: string, codes: string[]): Observable<ResultadoImportacao> {
    return this.http.post<ResultadoImportacao>(`${this.baseUrl}/keys`, {
      product_id: productId,
      codes,
    });
  }

  /** Zera o estoque: as chaves disponíveis saem de venda (o jogo continua na loja, esgotado). */
  zerarEstoque(productId: string): Observable<{ removed: number }> {
    return this.http.delete<{ removed: number }>(`${this.baseUrl}/keys/${productId}`);
  }

  // Usuários
  obterUsuarios(pageToken?: string | null): Observable<{ users: AdminUser[]; nextPageToken: string | null }> {
    return this.http.get<{ users: AdminUser[]; nextPageToken: string | null }>(`${this.baseUrl}/users`, {
      params: pageToken ? { pageToken } : {},
    });
  }

  atualizarRoleUsuario(id: string, role: AdminUser['role']): Observable<{ user: AdminUser }> {
    return this.http.patch<{ user: AdminUser }>(`${this.baseUrl}/users/${encodeURIComponent(id)}/role`, { role });
  }

  // Auditoria
  obterAuditoria(limite = 100): Observable<{ entries: AuditEntry[] }> {
    return this.http.get<{ entries: AuditEntry[] }>(`${this.baseUrl}/audit`, { params: { limit: String(limite) } });
  }

  /** Nome e capa de um jogo na Steam (para cadastrar pelo link). null se não existir. */
  buscarJogoSteam(appid: number): Observable<{ nome: string; capa: string } | null> {
    return this.http
      .get<Record<string, { success?: boolean; data?: { name?: string; header_image?: string } }>>(
        `${environment.backendUrl}/api/steam/appdetails`,
        { params: { appids: String(appid), cc: 'br', l: 'portuguese', filters: 'basic' } },
      )
      .pipe(
        map((json) => {
          const data = json?.[appid]?.success ? json[appid].data : undefined;
          return data?.name ? { nome: data.name, capa: data.header_image ?? '' } : null;
        }),
      );
  }
}
