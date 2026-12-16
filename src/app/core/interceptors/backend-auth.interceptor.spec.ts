import { ehConsultaPublica } from './backend-auth.interceptor';

describe('ehConsultaPublica', () => {
  it('lets the storefront GETs go without a token (CDN can cache them)', () => {
    for (const url of ['/api/catalogo', '/api/jogos/221380', '/api/jogos/destaques?ids=1', '/api/steam/appdetails', '/api/health']) {
      expect(ehConsultaPublica('GET', url)).toBe(true);
    }
  });

  it('keeps the token on everything personal or that changes data', () => {
    expect(ehConsultaPublica('GET', '/api/orders')).toBe(false);
    expect(ehConsultaPublica('GET', '/api/favorites')).toBe(false);
    expect(ehConsultaPublica('GET', '/api/admin/products')).toBe(false);
    expect(ehConsultaPublica('POST', '/api/catalogo')).toBe(false);
    expect(ehConsultaPublica('POST', '/api/stock-alerts')).toBe(false);
  });
});
