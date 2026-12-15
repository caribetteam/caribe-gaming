import { Component } from '@angular/core';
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
