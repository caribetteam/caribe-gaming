import { Injectable, PLATFORM_ID, inject } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Observable, catchError, of, shareReplay, tap } from 'rxjs';
import { environment } from '../../../environments/environment';
import { adicionarAoCatalogo, type JogoCatalogo } from '../models/jogo';

/** Preço como a Steam manda (já com o preço próprio do admin aplicado pelo backend). */
export interface PrecoSteam {
  currency: string;
  initial: number;
  final: number;
  discount_percent: number;
  initial_formatted: string;
  final_formatted: string;
}

export interface JogoDoAdmin {
  steam_app_id: number;
  name: string;
  platform: string | null;
  category: string | null;
  image_url: string | null;
}

/** Tudo o que a vitrine precisa, numa resposta só (GET /api/catalogo). */
export interface CatalogoLoja {
  generated_at: string;
  /** O backend usou dados guardados (Firestore ou Steam com problema). */
  degraded: boolean;
  prices: Record<string, PrecoSteam>;
  unavailable: number[];
  /** null = estoque desconhecido: ninguém aparece esgotado (o backend confere na compra). */
  in_stock: number[] | null;
  admin_products: JogoDoAdmin[];
  payments: { mode: 'demo' | 'mercadopago'; simulated: boolean; mercado_pago_public_key: string | null };
}

/** Por quanto tempo o catálogo carregado vale nesta aba antes de buscar de novo (ao navegar). */
export const VALIDADE_CATALOGO_MS = 30_000;

/**
 * Catálogo da loja: UMA requisição para preços, estoque, jogos do admin e modo de pagamento,
 * reaproveitada por todas as telas. Sem consultas repetidas em segundo plano: só busca de novo
 * quando alguém pede e a cópia tem mais de 5 minutos.
 */
@Injectable({ providedIn: 'root' })
export class LojaService {
  private http = inject(HttpClient);
  private noNavegador = isPlatformBrowser(inject(PLATFORM_ID));
  private cache?: { em: number; valor$: Observable<CatalogoLoja | null> };
  /** Jogos que o admin tirou de venda (do último catálogo carregado): somem da loja. */
  private foraDeVenda = new Set<number>();

  /** Para a busca do menu, que é síncrona: jogo fora de venda não aparece. */
  estaForaDeVenda(appid: number): boolean {
    return this.foraDeVenda.has(appid);
  }

  /** O catálogo (null = backend fora do ar; as telas usam o plano B). */
  catalogo(): Observable<CatalogoLoja | null> {
    if (!this.noNavegador) return of(null);
    if (this.cache && Date.now() - this.cache.em < VALIDADE_CATALOGO_MS) return this.cache.valor$;

    const valor$ = this.http.get<CatalogoLoja>(`${environment.backendUrl}/api/catalogo`).pipe(
      // jogos cadastrados no admin entram na vitrine, na busca e nos links
      tap((catalogo) => {
        adicionarAoCatalogo(catalogo.admin_products.map(paraJogoCatalogo));
        this.foraDeVenda = new Set(catalogo.unavailable);
      }),
      catchError(() => {
        // não guarda a falha: a próxima tela tenta de novo
        if (this.cache?.valor$ === valor$) this.cache = undefined;
        return of(null);
      }),
      // refCount false: quem desistir de esperar (ex.: tempo limite ao abrir o site) não cancela a busca
      shareReplay({ bufferSize: 1, refCount: false }),
    );
    this.cache = { em: Date.now(), valor$ };
    return valor$;
  }
}

export function paraJogoCatalogo(p: JogoDoAdmin): JogoCatalogo {
  const plataformas = (p.platform ?? '')
    .split(/[\/,]/)
    .map((x) => x.trim())
    .filter(Boolean);
  return {
    appid: p.steam_app_id,
    nome: p.name,
    plataformas: plataformas.length ? plataformas : ['PC'],
    generos: p.category ? [p.category] : [],
    categorias: [],
    ...(p.image_url ? { capa: p.image_url } : {}),
  };
}
