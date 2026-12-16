import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { EstoqueService } from './estoque.service';

describe('EstoqueService', () => {
  let http: HttpTestingController;
  let service: EstoqueService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    http = TestBed.inject(HttpTestingController);
    service = TestBed.inject(EstoqueService);
  });

  afterEach(() => {
    http.verify();
    TestBed.resetTestingModule();
  });

  it('does not query the stock on its own (it comes with the catalog)', () => {
    http.expectNone('/api/stock');
  });

  it('asks for the alert without sending any e-mail (the backend uses the account e-mail)', () => {
    let recebido: string | null | undefined;
    service.pedirAviso(3240220).subscribe((email) => (recebido = email));

    const req = http.expectOne('/api/stock-alerts');
    expect(req.request.body).toEqual({ product_id: '3240220' });
    req.flush({ ok: true, email: 'conta@example.com' });
    expect(recebido).toBe('conta@example.com');
  });
});
