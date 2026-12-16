import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { CATALOGO } from '../models/jogo';
import { CatalogoLoja, LojaService, VALIDADE_CATALOGO_MS, paraJogoCatalogo } from './loja.service';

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

describe('LojaService', () => {
  let http: HttpTestingController;
  let loja: LojaService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    http = TestBed.inject(HttpTestingController);
    loja = TestBed.inject(LojaService);
  });

  afterEach(() => {
    vi.useRealTimers();
    http.verify();
    TestBed.resetTestingModule();
  });

  it('makes ONE request no matter how many screens ask for the catalog', () => {
    const recebidos: (CatalogoLoja | null)[] = [];
    for (let i = 0; i < 5; i++) loja.catalogo().subscribe((c) => recebidos.push(c));

    const req = http.expectOne('/api/catalogo');
    expect(req.request.headers.has('Authorization')).toBe(false);
    req.flush(catalogoFalso());

    loja.catalogo().subscribe((c) => recebidos.push(c)); // depois de carregado: sem requisição
    http.expectNone('/api/catalogo');
    expect(recebidos).toHaveLength(6);
  });

  it('only asks again after 5 minutes, and only when a screen needs it (no polling)', () => {
    vi.useFakeTimers();
    loja.catalogo().subscribe();
    http.expectOne('/api/catalogo').flush(catalogoFalso());

    vi.advanceTimersByTime(VALIDADE_CATALOGO_MS * 3);
    http.expectNone('/api/catalogo'); // ninguém pediu: nada sai sozinho

    loja.catalogo().subscribe();
    http.expectOne('/api/catalogo').flush(catalogoFalso());
  });

  it('returns null when the backend is down and tries again on the next call', () => {
    let resultado: CatalogoLoja | null | undefined;
    loja.catalogo().subscribe((c) => (resultado = c));
    http.expectOne('/api/catalogo').flush({}, { status: 503, statusText: 'Unavailable' });
    expect(resultado).toBeNull();

    loja.catalogo().subscribe((c) => (resultado = c));
    http.expectOne('/api/catalogo').flush(catalogoFalso());
    expect(resultado).not.toBeNull();
  });

  it('adds the admin games to the storefront catalog', () => {
    const appid = 999_000_111;
    loja.catalogo().subscribe();
    http.expectOne('/api/catalogo').flush(
      catalogoFalso({
        admin_products: [{ steam_app_id: appid, name: 'Jogo do Admin', platform: 'PC / PS', category: 'Ação', image_url: null }],
      }),
    );
    const jogo = CATALOGO.find((g) => g.appid === appid);
    expect(jogo).toMatchObject({ nome: 'Jogo do Admin', plataformas: ['PC', 'PS'], generos: ['Ação'] });
    CATALOGO.splice(CATALOGO.indexOf(jogo!), 1);
  });

  it('paraJogoCatalogo defaults the platform to PC and keeps a manual cover', () => {
    expect(
      paraJogoCatalogo({ steam_app_id: 1, name: 'X', platform: null, category: null, image_url: 'https://img/x.jpg' }),
    ).toEqual({ appid: 1, nome: 'X', plataformas: ['PC'], generos: [], categorias: [], capa: 'https://img/x.jpg' });
  });
});
