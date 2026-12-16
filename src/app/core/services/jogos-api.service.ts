import { Injectable, inject, PLATFORM_ID } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { Observable, EMPTY, forkJoin, of, map, catchError, shareReplay, switchMap } from 'rxjs';
import { CatalogoLoja, LojaService, VALIDADE_CATALOGO_MS } from './loja.service';
import { environment } from '../../../environments/environment';
import { DetalhesJogo, JogoCard, Dlc, CATALOGO } from '../models/jogo';

// A vitrine vem pronta do backend numa requisição só (/api/catalogo, via LojaService) e a
// página do jogo também (/api/jogos/:appid). O backend aplica as regras do admin (jogo fora
// de venda, preço próprio) e guarda tudo em cache. Se o backend falhar, cai no plano B: os
// rewrites /steam e /webapi (vercel.json, proxy.conf.json e src/server.ts) vão direto para a
// Steam, para a vitrine nunca ficar vazia. O preço cobrado é sempre recalculado no backend.
const STEAM = `${environment.backendUrl}/api/steam`;
const JOGOS = `${environment.backendUrl}/api/jogos`;
const RESERVA: Record<'appdetails' | 'appreviews' | 'browse', string> = {
  appdetails: '/steam/api/appdetails',
  appreviews: '/steam/appreviews',
  browse: '/webapi/IStoreBrowseService/GetItems/v1/',
};
/** Depois de uma falha do backend, vai direto ao plano B por este tempo (evita esperar duas vezes). */
const PAUSA_BACKEND_MS = 60 * 1000;
const TAMANHO_LOTE = 40;
const STEAM_ASSETS = 'https://shared.fastly.steamstatic.com/store_item_assets/';

// 1) capa manual do catálogo (se houver)  2) capa vertical padrão da Steam (cdn.cloudflare)
const capaSteam = (appid: number) =>
  `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/library_600x900.jpg`;

const capaDe = (g: { appid: number; capa?: string }) => g.capa ?? capaSteam(g.appid);


function formatarPreco(p: any) {
  if (!p) return null;
  return {
    atual: p.final_formatted as string,
    original: (p.discount_percent > 0 ? p.initial_formatted : null) as string | null,
    desconto: p.discount_percent as number,
    valor: p.final / 100, // a Steam manda em centavos
  };
}

// A Steam manda "<strong>Mínimos:</strong><br><ul>..." e o seu HTML já tem o título
function limparRequisitos(html?: string | null): string | null {
  if (!html) return null;
  return html.replace(/^\s*<strong>[^<]*<\/strong>\s*<br\s*\/?>/i, '').trim() || null;
}

function dividir<T>(lista: T[], tamanho: number): T[][] {
  const lotes: T[][] = [];
  for (let i = 0; i < lista.length; i += tamanho) lotes.push(lista.slice(i, i + tamanho));
  return lotes;
}

@Injectable({ providedIn: 'root' })
export class JogosApiService {
  private http = inject(HttpClient);

  // As chamadas à Steam só rodam no navegador. No servidor (SSR) elas não são feitas:
  // a tela sai do servidor em estado "carregando" e o navegador busca os dados.
  private noNavegador = isPlatformBrowser(inject(PLATFORM_ID));

  private detalheCache = new Map<number, { em: number; valor$: Observable<DetalhesJogo> }>();
  private dlcCache = new Map<number, Observable<Dlc[]>>();
  private capaCache = new Map<number, Observable<string | null>>();
  private horizontalCache = new Map<number, Observable<string | null>>();
  private backendFalhouEm = 0;
  private loja = inject(LojaService);

  /** GET na Steam: primeiro pelo backend; se ele falhar, pelo rewrite direto (plano B). */
  private steamGet<T = any>(
    tipo: 'appdetails' | 'appreviews' | 'browse',
    params: Record<string, string | number>,
    appid?: number,
  ): Observable<T> {
    const sufixo = tipo === 'appreviews' ? `/${appid}` : '';
    const httpParams = new HttpParams({ fromObject: params });
    const reserva$ = this.http.get<T>(`${RESERVA[tipo]}${sufixo}`, { params: httpParams });

    if (Date.now() - this.backendFalhouEm < PAUSA_BACKEND_MS) return reserva$;

    return this.http.get<T>(`${STEAM}/${tipo}${sufixo}`, { params: httpParams }).pipe(
      catchError((erro) => {
        // 4xx = consulta inválida: o plano B daria o mesmo resultado
        if (erro?.status >= 400 && erro?.status < 500 && erro?.status !== 404 && erro?.status !== 429) throw erro;
        this.backendFalhouEm = Date.now();
        return reserva$;
      }),
    );
  }
  

  // Preços de vários jogos, em lotes. Devolve null se todos os lotes falharem.
  // direto = plano B (backend fora): vai direto na Steam, sem tentar o backend antes.
  private buscarPrecos(ids: number[], direto = false): Observable<any | null> {
    const requisicoes = dividir(ids, TAMANHO_LOTE).map((lote) => {
      const params = { appids: lote.join(','), cc: 'br', filters: 'price_overview' };
      const consulta$ = direto
        ? this.http.get<any>(RESERVA.appdetails, { params: new HttpParams({ fromObject: params }) })
        : this.steamGet('appdetails', params);
      return consulta$.pipe(catchError(() => of(null)));
    });

    return forkJoin(requisicoes).pipe(
      map((respostas) => {
        const validas = respostas.filter(Boolean);
        return validas.length ? Object.assign({}, ...validas) : null;
      })
    );
  }

  /**
   * Vitrine: sai do catálogo da loja (1 requisição, compartilhada). Se o backend estiver fora,
   * plano B: preços direto da Steam, sem informação de estoque (ninguém aparece esgotado).
   */
  listar(opts: { q?: string; plataforma?: 'pc' | 'ps'; pagina?: number } = {}): Observable<JogoCard[]> {
    if (!this.noNavegador) return EMPTY;
    return this.loja.catalogo().pipe(
      switchMap((catalogo) => (catalogo ? of(vitrineDoCatalogo(catalogo)) : this.vitrineReserva())),
      map((vitrine) =>
        CATALOGO.map((g) => ({
          id: g.appid,
          nome: g.nome,
          slug: String(g.appid),
          capa: capaDe(g),
          plataformas: g.plataformas,
          generos: g.generos,
          categorias: g.categorias,
          gratis: g.gratis === true,
          // sem chave no estoque: esgotado (com "Avise-me")
          estoque: g.estoque !== false && vitrine.temChave(g.appid),
          preco: formatarPreco(vitrine.precos[g.appid]),
        })).filter((j) => {
          // fora de venda pelo admin: some da loja
          if (vitrine.indisponiveis.has(j.id)) return false;
          const okQ = !opts.q || j.nome.toLowerCase().includes(opts.q.toLowerCase());
          const okP =
            !opts.plataforma ||
            j.plataformas.includes(opts.plataforma === 'pc' ? 'PC' : 'PS');
          return okQ && okP;
        })
      )
    );
  }

  // Só roda quando a capa principal (cdn.cloudflare ou a manual) falhou.
  // 1º tenta a capa vertical com o endereço certo vindo da API da Steam; 2º a imagem horizontal.
  obterCapaAlternativa(appid: number): Observable<string | null> {
    if (!this.noNavegador) return of(null);

    let cached = this.capaCache.get(appid);
    if (!cached) {
      const input = JSON.stringify({
        ids: [{ appid }],
        context: { language: 'portuguese', country_code: 'BR' },
        data_request: { include_assets: true },
      });

      const vertical$ = this.steamGet('browse', { input_json: input })
        .pipe(
          map((r) => {
            const a = r?.response?.store_items?.[0]?.assets;
            const arquivo = a?.library_capsule_2x ?? a?.library_capsule;
            if (!a?.asset_url_format || !arquivo) return null;
            return STEAM_ASSETS + (a.asset_url_format as string).replace('${FILENAME}', arquivo);
          }),
          catchError(() => of(null))
        );

      const horizontal$ = this.steamGet('appdetails', { appids: appid, cc: 'br', filters: 'basic' })
        .pipe(
          map((r) => (r?.[appid]?.data?.header_image as string | undefined) ?? null),
          catchError(() => of(null))
        );

      cached = vertical$.pipe(
        switchMap((url) => (url ? of(url) : horizontal$)),
        shareReplay(1)
      );
      this.capaCache.set(appid, cached);
    }
    return cached;
  }

  // Imagem horizontal oficial (header) com o endereço certo vindo da API da Steam.
  // Reserva dos cards da Home, para jogos cujo endereço padrão não existe.
  obterImagemHorizontal(appid: number): Observable<string | null> {
    if (!this.noNavegador) return of(null);

    let cached = this.horizontalCache.get(appid);
    if (!cached) {
      cached = this.steamGet('appdetails', { appids: appid, cc: 'br', filters: 'basic' })
        .pipe(
          map((r) => (r?.[appid]?.data?.header_image as string | undefined) ?? null),
          catchError(() => of(null)),
          shareReplay(1)
        );
      this.horizontalCache.set(appid, cached);
    }
    return cached;
  }


  /** Plano B da vitrine (backend fora): preços direto da Steam, em lotes. */
  private vitrineReserva(): Observable<Vitrine> {
    return this.buscarPrecos(CATALOGO.map((g) => g.appid), true).pipe(
      map((json: any) => ({
        precos: Object.fromEntries(
          Object.entries(json ?? {}).map(([appid, r]: [string, any]) => [appid, r?.data?.price_overview]),
        ),
        indisponiveis: new Set<number>(),
        temChave: () => true,
      })),
    );
  }

  /**
   * Texto curto e imagens dos banners da home, todos numa requisição.
   * Jogo sem resposta fica de fora (a home usa o que já tem do catálogo).
   */
  obterDestaques(ids: number[]): Observable<Record<number, DestaqueJogo>> {
    if (!this.noNavegador || ids.length === 0) return of({});
    const params = new HttpParams({ fromObject: { ids: ids.slice(0, 12).join(',') } });
    return this.http
      .get<{ highlights: Record<string, { short_description: string; header_image: string | null; screenshot: string | null }> }>(
        `${JOGOS}/destaques`,
        { params },
      )
      .pipe(
        map(({ highlights }) =>
          Object.fromEntries(
            Object.entries(highlights).map(([appid, h]) => [
              Number(appid),
              { descricao: h.short_description, header: h.header_image, screenshot: h.screenshot },
            ]),
          ),
        ),
        catchError(() => of({})),
      );
  }

  obterJogo(id: string): Observable<DetalhesJogo> {
    if (!this.noNavegador) return EMPTY;

    const appid = Number(id);
    // Vale 30 s: a página traz o estoque, que muda pelo painel do admin.
    let cached = this.detalheCache.get(appid);
    if (!cached || Date.now() - cached.em > VALIDADE_CATALOGO_MS) {
      cached = { em: Date.now(), valor$: this.buscarDetalhe(appid).pipe(shareReplay(1)) };
      this.detalheCache.set(appid, cached);
    }
    return cached.valor$;
  }

  // Expansões e DLCs: pega os preços de todos, fica com os mais caros (as expansões)
  // e só busca nome e imagem desses, para não estourar o limite de consultas da Steam.
  obterDlcs(appid: number, ids: number[], limite = 8): Observable<Dlc[]> {
    if (!this.noNavegador) return EMPTY;

    let cached = this.dlcCache.get(appid);
    if (!cached) {
      cached = this.buscarDlcs(ids, limite).pipe(shareReplay(1));
      this.dlcCache.set(appid, cached);
    }
    return cached;
  }

  private buscarDlcs(ids: number[], limite: number): Observable<Dlc[]> {
    if (!ids?.length) return of([] as Dlc[]);

    return this.buscarPrecos(ids).pipe(
      map((json: any) =>
        ids
          .map((id) => ({ id, p: json?.[id]?.data?.price_overview }))
          .filter((x) => !!x.p)
          .sort((a, b) => b.p.final - a.p.final)
          .slice(0, limite)
      ),
      switchMap((top): Observable<(Dlc | null)[]> =>
        top.length
          ? forkJoin(
              top.map((x) =>
                this.steamGet('appdetails', { appids: x.id, cc: 'br', l: 'portuguese', filters: 'basic,price_overview' })
                  .pipe(
                    map((r) => this.paraDlc(x.id, r?.[x.id]?.data)),
                    catchError(() => of(null))
                  )
              )
            )
          : of([] as (Dlc | null)[])
      ),
      map((lista) => lista.filter((d): d is Dlc => d !== null))
    );
  }

  private paraDlc(id: number, d: any): Dlc | null {
    if (!d || d.type !== 'dlc') return null;
    return {
      id,
      nome: d.name,
      imagem: d.header_image,
      gratis: d.is_free === true,
      preco: formatarPreco(d.price_overview),
    };
  }

  /**
   * Página do jogo: uma requisição (detalhes + nota da Steam + estoque). Se o backend estiver
   * fora, plano B direto na Steam (sem nota e sem estoque: ninguém aparece esgotado).
   */
  private buscarDetalhe(appid: number): Observable<DetalhesJogo> {
    const meta = CATALOGO.find((g) => g.appid === appid);
    if (!meta) return new Observable<DetalhesJogo>((s) => s.error(new Error('jogo não encontrado')));

    const reserva$ = this.http
      .get<any>(RESERVA.appdetails, { params: new HttpParams({ fromObject: { appids: appid, cc: 'br', l: 'portuguese' } }) })
      .pipe(map((json) => ({ details: json?.[appid]?.data, steam_reviews: null, in_stock: null }) as JogoDaLoja));

    return this.http.get<JogoDaLoja>(`${JOGOS}/${appid}`).pipe(
      catchError((erro: HttpErrorResponse) => {
        if (erro.status === 404 || erro.status === 400) throw erro; // não existe: o plano B daria o mesmo
        return reserva$;
      }),
      map((jogo) => paraDetalhes(appid, meta, jogo)),
    );
  }
}

/** O admin tirou o jogo de venda: a página mostra "jogo não está na loja". */
export class JogoForaDeVendaError extends Error {
  constructor() {
    super('jogo fora de venda');
    this.name = 'JogoForaDeVendaError';
  }
}

/** Resposta de GET /api/jogos/:appid. */
interface JogoDaLoja {
  details: any;
  steam_reviews: { total_reviews: number; total_positive: number } | null;
  in_stock: boolean | null;
}

/** Texto curto e imagens de um jogo em destaque na home. */
export interface DestaqueJogo {
  descricao: string;
  header: string | null;
  screenshot: string | null;
}

/** O que a vitrine usa do catálogo. */
interface Vitrine {
  precos: Record<string | number, any>;
  indisponiveis: Set<number>;
  temChave: (appid: number) => boolean;
}

function vitrineDoCatalogo(catalogo: CatalogoLoja): Vitrine {
  const comChave = catalogo.in_stock === null ? null : new Set(catalogo.in_stock);
  return {
    precos: catalogo.prices,
    indisponiveis: new Set(catalogo.unavailable),
    // sem informação de estoque, ninguém aparece esgotado (o backend confere na compra)
    temChave: (appid) => comChave === null || comChave.has(appid),
  };
}

function paraDetalhes(appid: number, meta: (typeof CATALOGO)[number], jogo: JogoDaLoja): DetalhesJogo {
  const d = jogo?.details;
  if (!d) throw new Error('jogo não encontrado');

  const q = jogo.steam_reviews;
  const avaliacao = q?.total_reviews
    ? { nota: ((q.total_positive / q.total_reviews) * 5).toFixed(1), total: q.total_reviews }
    : null;

  // Fora de venda pelo admin: a página não mostra o jogo para o comprador.
  if (d.caribe_indisponivel) throw new JogoForaDeVendaError();

  const screenshots: string[] = (d.screenshots ?? []).map((s: any) => s.path_full);
  const urlCapa = capaDe(meta);
  // Marcado esgotado no catálogo (estoque: false) ou sem chave: dá para pedir aviso por e-mail.
  const temChave = meta.estoque !== false && jogo.in_stock !== false;

  return {
    id: appid,
    nome: d.name,
    background_image: d.header_image,
    descricao: d.short_description,
    plataformas: meta.plataformas.join(' / '),
    desenvolvedoras: (d.developers ?? []).join(', '),
    distribuidoras: (d.publishers ?? []).join(', '),
    dataLancamento: d.release_date?.date ?? '',
    classificacaoEtaria: d.ratings?.dejus?.rating ?? String(d.required_age ?? 0),
    generos: (d.genres ?? []).map((g: any) => g.description).join(', '),
    caracteristicas: (d.categories ?? []).map((c: any) => c.description as string),
    dlcIds: (d.dlc ?? []) as number[],
    capa: urlCapa,
    imagens: [urlCapa, ...screenshots], // a capa fica na posição 0 da galeria
    requisitos: {
      minimos: limparRequisitos(d.pc_requirements?.minimum),
      recomendados: limparRequisitos(d.pc_requirements?.recommended),
    },
    gratis: meta.gratis === true || d.is_free === true,
    // in_stock null = estoque desconhecido: não marca como esgotado
    estoque: temChave,
    semChave: !temChave,
    preco: formatarPreco(d.price_overview),
    avaliacao,
  } as DetalhesJogo;
}
