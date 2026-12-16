import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpTestingController, TestRequest } from '@angular/common/http/testing';

import { Checkout } from './checkout';
import { CarrinhoService } from '../../../core/services/carrinho.service';
import { Pedido } from '../../../core/services/checkout-api.service';

function pedido(parcial: Partial<Pedido> = {}): Pedido {
  return {
    id: 'a'.repeat(40),
    order_number: 'CG-1',
    status: 'payment_pending',
    total_cents: 7495,
    payment_method: 'pix',
    payment_mode: 'mercadopago',
    payment_url: null,
    mp_payment_id: null,
    payment_data: {
      qr_code: '00020126pix',
      qr_code_base64: 'iVBORw0KGgo=',
      ticket_url: null,
      digitable_line: null,
      barcode: null,
      expires_at: null,
    },
    created_at: '2026-12-15T00:00:00Z',
    paid_at: null,
    email_sent: false,
    items: [{ product_id: '3240220', name: 'GTA V', image_url: null, quantity: 1, unit_price_cents: 7495, activation_keys: [] }],
    ...parcial,
  };
}

describe('Checkout', () => {
  let component: Checkout;
  let fixture: ComponentFixture<Checkout>;
  let http: HttpTestingController;

  async function criar(config: { payments: string; simulatedPayments: boolean }) {
    sessionStorage.clear();
    localStorage.clear();
    await TestBed.configureTestingModule({ imports: [Checkout] }).compileComponents();
    TestBed.inject(CarrinhoService).adicionar({
      id: 3240220,
      nome: 'GTA V',
      preco: 74.95,
      quantidade: 1,
      imagemUrl: '',
      plataforma: 'PC',
      categoria: 'Ação',
    });
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(Checkout);
    component = fixture.componentInstance;
    fixture.detectChanges();
    // o modo de pagamento vem no catálogo da loja (sem requisição própria)
    http.expectOne('/api/catalogo').flush(catalogoCom(config));
    fixture.detectChanges();
  }

  function catalogoCom(config: { payments: string; simulatedPayments: boolean }) {
    return {
      generated_at: new Date().toISOString(),
      degraded: false,
      prices: {},
      unavailable: [],
      in_stock: null,
      admin_products: [],
      payments: {
        mode: config.payments,
        simulated: config.simulatedPayments,
        mercado_pago_public_key: config.payments === 'mercadopago' ? 'TEST-pk' : null,
      },
    };
  }

  function preencherDados() {
    component.formulario.patchValue({ nome: 'Cliente Teste', email: 'cliente@example.com', documento: '529.982.247-25' });
  }

  function pedidoCriado(): TestRequest {
    return http.expectOne((req) => req.method === 'POST' && req.url === '/api/orders');
  }

  afterEach(() => {
    http.verify();
    TestBed.resetTestingModule();
  });

  it('should create', async () => {
    await criar({ payments: 'demo', simulatedPayments: true });
    expect(component).toBeTruthy();
  });

  describe('nova tentativa depois de erro', () => {
    beforeEach(() => criar({ payments: 'mercadopago', simulatedPayments: true }));

    it('uses a new idempotency key after the backend answers with an error', () => {
      preencherDados();
      component.finalizar();
      const primeira = pedidoCriado();
      const chave1 = primeira.request.body.idempotencyKey;
      primeira.flush({ error: { message: 'Não foi possível processar o pedido.' } }, { status: 502, statusText: 'Bad Gateway' });
      expect(component.erroPagamento()).toBe('Não foi possível processar o pedido.');

      component.finalizar();
      const segunda = pedidoCriado();
      expect(segunda.request.body.idempotencyKey).not.toBe(chave1);
      segunda.flush({ order: pedido() });
      expect(component.etapa()).toBe('pix');
    });

    it('keeps the same key when there was no answer (the order may exist)', () => {
      preencherDados();
      component.finalizar();
      const primeira = pedidoCriado();
      const chave1 = primeira.request.body.idempotencyKey;
      primeira.error(new ProgressEvent('error'), { status: 0 });

      component.finalizar();
      const segunda = pedidoCriado();
      expect(segunda.request.body.idempotencyKey).toBe(chave1);
      segunda.flush({ order: pedido() });
    });

    it('starts over with a new key when the backend returns an order that already failed', () => {
      preencherDados();
      component.finalizar();
      const primeira = pedidoCriado();
      const chave1 = primeira.request.body.idempotencyKey;
      primeira.flush({ order: pedido({ status: 'failed', payment_data: null }) });

      expect(component.erroPagamento()).toContain('Tente novamente');
      expect(component.etapa()).toBe('dados');
      expect(component.processandoPagamento()).toBe(false);

      component.finalizar();
      const segunda = pedidoCriado();
      expect(segunda.request.body.idempotencyKey).not.toBe(chave1);
      segunda.flush({ order: pedido() });
    });
  });

  describe('trocar a forma de pagamento', () => {
    beforeEach(() => criar({ payments: 'mercadopago', simulatedPayments: true }));

    it('cancels the pending Pix so it cannot be paid anymore', () => {
      preencherDados();
      component.finalizar();
      pedidoCriado().flush({ order: pedido() });
      expect(component.etapa()).toBe('pix');

      component.voltarParaDados();

      const cancelamento = http.expectOne(`/api/orders/${'a'.repeat(40)}/cancel`);
      expect(cancelamento.request.method).toBe('POST');
      cancelamento.flush({ order: pedido({ status: 'cancelled' }) });
      expect(component.etapa()).toBe('dados');
      expect(component.pedido()).toBeNull();
    });

    it('does not try to cancel when there is no pending order', () => {
      component.voltarParaDados();
      http.expectNone((req) => req.url.endsWith('/cancel'));
    });
  });

  describe('botão de simular pagamento', () => {
    async function telaDoPix(simulatedPayments: boolean) {
      await criar({ payments: 'mercadopago', simulatedPayments });
      preencherDados();
      component.finalizar();
      pedidoCriado().flush({ order: pedido() });
      fixture.detectChanges();
      return fixture.nativeElement as HTMLElement;
    }

    it('shows the simulate button when the backend allows simulation', async () => {
      const tela = await telaDoPix(true);
      expect(tela.querySelector('.btn-simular')).not.toBeNull();
    });

    it('hides the simulate button when simulation is off (production)', async () => {
      const tela = await telaDoPix(false);
      expect(tela.querySelector('.btn-simular')).toBeNull();
      expect(tela.querySelector('.aviso-simulacao')?.textContent).toContain('Assim que o Mercado Pago confirmar');
    });
  });
});
