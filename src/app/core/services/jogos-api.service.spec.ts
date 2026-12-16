import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { firstValueFrom } from 'rxjs';
import { JogoCard, DetalhesJogo } from '../models/jogo';
import { JogoForaDeVendaError, JogosApiService } from './jogos-api.service';
import { CatalogoLoja } from './loja.service';

function catalogoFalso(parcial: Partial<CatalogoLoja> = {}): CatalogoLoja {
  return {
    generated_at: '2026-12-15T00:00:00Z',
    degraded: false,
    prices: {},
    unavailable: [],
    in_stock: null,
    admin_products: [],
    payments: { mode: 'demo', simulated: true, mercado_pago_public_key: null },
    ...parcial,
  };
}

const AOE = 221380; // à venda no CATALOGO
const XCOM = 268500;
const TLOU = 1888930;

const preco = (centavos: number, desconto = 0) => ({
  currency: 'BRL',
  initial: centavos,
  final: centavos,
  discount_percent: desconto,
  initial_formatted: `R$ ${centavos / 100}`,
  final_formatted: `R$ ${centavos / 100}`,
});

describe('JogosApiService', () => {
  let http: HttpTestingController;
  let api: JogosApiService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    http = TestBed.inject(HttpTestingController);
    api = TestBed.inject(JogosApiService);
  });

  afterEach(() => {
    http.verify();
    TestBed.resetTestingModule();
  });

  describe('listar', () => {
    it('builds the storefront from the single catalog request (no Steam, no /api/stock)', () => {
      let lista: JogoCard[] = [];
      api.listar().subscribe((l) => (lista = l));

      http.expectOne('/api/catalogo').flush(
        catalogoFalso({ prices: { [AOE]: preco(4999) }, unavailable: [XCOM], in_stock: [AOE, TLOU] }),
      );
      http.expectNone((req) => req.url.includes('steam') || req.url.includes('/api/stock'));

      const porId = (id: number) => lista.find((j) => j.id === id)!;
      expect(porId(AOE)).toMatchObject({ estoque: true, preco: { atual: 'R$ 49.99', valor: 49.99 } });
      expect(lista.some((j) => j.id === XCOM)).toBe(false); // desativado no admin: some da loja
      expect(porId(TLOU).estoque).toBe(true); // com chave: à venda (o estoque vem só do painel)
      expect(porId(933110).estoque).toBe(false); // sem chave
    });

    it('shows nobody as sold out when the stock is unknown', () => {
      let lista: JogoCard[] = [];
      api.listar().subscribe((l) => (lista = l));
      http.expectOne('/api/catalogo').flush(catalogoFalso({ in_stock: null }));
      expect(lista.find((j) => j.id === AOE)!.estoque).toBe(true);
    });

    it('several screens share the same catalog request', () => {
      api.listar().subscribe();
      api.listar({ plataforma: 'ps' }).subscribe();
      http.expectOne('/api/catalogo').flush(catalogoFalso());
    });

    it('falls back to Steam directly when the backend is down', () => {
      let lista: JogoCard[] = [];
      api.listar({ q: 'age of empires' }).subscribe((l) => (lista = l));
      http.expectOne('/api/catalogo').flush({}, { status: 503, statusText: 'Unavailable' });

      const lotes = http.match((req) => req.url === '/steam/api/appdetails');
      expect(lotes.length).toBeGreaterThan(0);
      for (const lote of lotes) {
        lote.flush(lote.request.params.get('appids')!.includes(String(AOE)) ? { [AOE]: { success: true, data: { price_overview: preco(1000) } } } : {});
      }
      expect(lista).toHaveLength(1);
      expect(lista[0]).toMatchObject({ id: AOE, estoque: true, preco: { valor: 10 } });
    });
  });

  describe('obterJogo', () => {
    const detalhes = {
      name: 'Age of Empires II',
      short_description: 'Estratégia',
      header_image: 'https://img/header.jpg',
      screenshots: [{ path_full: 'https://img/s1.jpg' }],
      developers: ['Forgotten Empires'],
      price_overview: preco(4999),
    };

    it('loads the game page with ONE request (details + rating + stock)', async () => {
      const jogo$ = firstValueFrom(api.obterJogo(String(AOE)));
      const req = http.expectOne(`/api/jogos/${AOE}`);
      expect(req.request.headers.has('Authorization')).toBe(false);
      req.flush({ details: detalhes, steam_reviews: { total_reviews: 100, total_positive: 90 }, in_stock: true });

      const jogo: DetalhesJogo = await jogo$;
      expect(jogo).toMatchObject({
        nome: 'Age of Empires II',
        estoque: true,
        semChave: false,
        avaliacao: { nota: '4.5', total: 100 },
        imagens: [expect.any(String), 'https://img/s1.jpg'],
        preco: { valor: 49.99 },
      });
      http.expectNone((r) => r.url.includes('appreviews') || r.url.includes('/api/stock'));
    });

    it('marks a game on sale without keys as "sem chave" (alert by e-mail)', async () => {
      const jogo$ = firstValueFrom(api.obterJogo(String(AOE)));
      http.expectOne(`/api/jogos/${AOE}`).flush({ details: detalhes, steam_reviews: null, in_stock: false });
      expect(await jogo$).toMatchObject({ estoque: false, semChave: true, avaliacao: null });
    });

    it('does not show a game the admin took off sale', async () => {
      const jogo$ = firstValueFrom(api.obterJogo(String(AOE)));
      http.expectOne(`/api/jogos/${AOE}`).flush({
        details: { ...detalhes, price_overview: undefined, caribe_indisponivel: true },
        steam_reviews: null,
        in_stock: true,
      });
      await expect(jogo$).rejects.toBeInstanceOf(JogoForaDeVendaError);
    });

    it('reuses the page already loaded', () => {
      api.obterJogo(String(AOE)).subscribe();
      api.obterJogo(String(AOE)).subscribe();
      http.expectOne(`/api/jogos/${AOE}`).flush({ details: detalhes, steam_reviews: null, in_stock: true });
    });

    it('falls back to Steam directly when the backend fails', async () => {
      const jogo$ = firstValueFrom(api.obterJogo(String(AOE)));
      http.expectOne(`/api/jogos/${AOE}`).flush({}, { status: 502, statusText: 'Bad Gateway' });
      http.expectOne((r) => r.url === '/steam/api/appdetails').flush({ [AOE]: { success: true, data: detalhes } });
      expect(await jogo$).toMatchObject({ nome: 'Age of Empires II', estoque: true, semChave: false });
    });

    it('does not try the fallback for a game that does not exist', async () => {
      const jogo$ = firstValueFrom(api.obterJogo(String(AOE)));
      http.expectOne(`/api/jogos/${AOE}`).flush({}, { status: 404, statusText: 'Not Found' });
      await expect(jogo$).rejects.toBeTruthy();
      http.expectNone((r) => r.url.includes('steam'));
    });

    it('rejects a game outside the catalog without any request', async () => {
      await expect(firstValueFrom(api.obterJogo('1'))).rejects.toThrow('jogo não encontrado');
    });
  });

  describe('obterDestaques', () => {
    it('loads every home highlight with ONE request', async () => {
      const destaques$ = firstValueFrom(api.obterDestaques([AOE, XCOM]));
      const req = http.expectOne((r) => r.url === '/api/jogos/destaques');
      expect(req.request.params.get('ids')).toBe(`${AOE},${XCOM}`);
      req.flush({
        highlights: { [AOE]: { short_description: 'Texto', header_image: 'h.jpg', screenshot: 's.jpg' } },
      });
      expect(await destaques$).toEqual({ [AOE]: { descricao: 'Texto', header: 'h.jpg', screenshot: 's.jpg' } });
    });

    it('returns nothing (and the home keeps what it has) when the request fails', async () => {
      const destaques$ = firstValueFrom(api.obterDestaques([AOE]));
      http.expectOne((r) => r.url === '/api/jogos/destaques').flush({}, { status: 500, statusText: 'Erro' });
      expect(await destaques$).toEqual({});
    });

    it('makes no request for an empty list', async () => {
      expect(await firstValueFrom(api.obterDestaques([]))).toEqual({});
    });
  });
});
