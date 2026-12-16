import { Component, signal } from '@angular/core';
import { HttpTestingController } from '@angular/common/http/testing';
import { AuthFacade } from '../../../core/facades/auth.facade';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { DetalheJogo } from './detalhe-jogo';

// Sem jogo no endereço, a página manda para /404: o teste precisa dessa rota.
@Component({ standalone: true, template: '' })
class PaginaFalsa {}

describe('DetalheJogo', () => {
  let component: DetalheJogo;
  let fixture: ComponentFixture<DetalheJogo>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [DetalheJogo],
      providers: [provideRouter([{ path: '404', component: PaginaFalsa }])],
    }).compileComponents();

    fixture = TestBed.createComponent(DetalheJogo);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});

describe('DetalheJogo - Avise-me quando chegar', () => {
  async function criar(email: string | null) {
    const usuario = signal(email ? { email } : null);
    await TestBed.configureTestingModule({
      imports: [DetalheJogo],
      providers: [
        provideRouter([{ path: '404', component: PaginaFalsa }]),
        { provide: AuthFacade, useValue: { usuarioAtual: usuario, estaLogado: () => !!usuario(), ehAdmin: () => false } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(DetalheJogo);
    await fixture.whenStable();
    return { component: fixture.componentInstance, http: TestBed.inject(HttpTestingController) };
  }

  afterEach(() => TestBed.resetTestingModule());

  it('asks to log in when nobody is logged (no typing someone else e-mail)', async () => {
    const { component, http } = await criar(null);
    component.jogo = { id: 3240220 } as never;

    expect(component.emailConta).toBeNull();
    component.pedirAviso();
    http.expectNone('/api/stock-alerts');
  });

  it('sends the alert for the logged account and shows its e-mail', async () => {
    const { component, http } = await criar('conta@example.com');
    component.jogo = { id: 3240220 } as never;

    expect(component.emailConta).toBe('conta@example.com');
    component.pedirAviso();
    const req = http.expectOne('/api/stock-alerts');
    expect(req.request.body).toEqual({ product_id: '3240220' });
    req.flush({ ok: true, email: 'conta@example.com' });

    expect(component.avisoPedido).toBe(true);
    expect(component.emailAviso).toBe('conta@example.com');
  });

  it('shows the backend error', async () => {
    const { component, http } = await criar('conta@example.com');
    component.jogo = { id: 3240220 } as never;

    component.pedirAviso();
    http
      .expectOne('/api/stock-alerts')
      .flush({ error: { message: 'Muitos pedidos de aviso em pouco tempo.' } }, { status: 429, statusText: 'Too Many' });

    expect(component.avisoPedido).toBe(false);
    expect(component.erroAviso).toBe('Muitos pedidos de aviso em pouco tempo.');
  });
});
