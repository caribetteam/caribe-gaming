import { render, screen } from '@testing-library/angular';
import { NO_ERRORS_SCHEMA } from '@angular/core';
import { describe, it, expect, vi } from 'vitest';
import { BehaviorSubject, EMPTY, of } from 'rxjs';

import { Home, assinaturaCatalogo } from './home';
import { CarrinhoFacade } from '../../core/facades/carrinho.facade';
import { JogosApiService } from '../../core/services/jogos-api.service';
import { JogoCard } from '../../core/models/jogo';

// O banner principal é montado a partir do catálogo do backend:
// os jogos em promoção vêm primeiro, do maior desconto para o menor.
function jogo(id: number, nome: string, desconto: number, valor: number): JogoCard {
  return {
    id,
    nome,
    slug: nome.toLowerCase().replace(/\s+/g, '-'),
    capa: '',
    plataformas: ['PC'],
    generos: ['Ação'],
    categorias: ['action'],
    gratis: false,
    estoque: true,
    preco: {
      atual: `R$ ${valor.toFixed(2).replace('.', ',')}`,
      original: desconto > 0 ? 'R$ 199,90' : null,
      desconto,
      valor,
    },
  };
}

const catalogo: JogoCard[] = [
  jogo(1, 'Jogo Sem Desconto', 0, 99.9),
  jogo(2, 'Jogo Desconto Pequeno', 10, 179.9),
  jogo(3, 'Jogo Desconto Grande', 75, 49.9),
];

const jogosApiFalso = {
  listar: () => of(catalogo),
  obterJogo: () => EMPTY,
  obterDestaques: () => of({}),
  obterImagemHorizontal: () => of(null),
};

const carrinhoFalso = {
  adicionarProduto: () => {},
  quantidade: () => 0,
  itens: () => [],
};

async function renderizarHome() {
  return render(Home, {
    providers: [
      { provide: JogosApiService, useValue: jogosApiFalso },
      { provide: CarrinhoFacade, useValue: carrinhoFalso },
    ],
    schemas: [NO_ERRORS_SCHEMA],
  });
}

describe('Home - Banner de destaques', () => {
  it('coloca o jogo com maior desconto como primeiro destaque', async () => {
    const { fixture } = await renderizarHome();
    const home = fixture.componentInstance;

    expect(home.heroGames.map((h) => h.title)).toEqual([
      'Jogo Desconto Grande',
      'Jogo Desconto Pequeno',
      'Jogo Sem Desconto',
    ]);
  });

  it('mostra o título do destaque no banner', async () => {
    await renderizarHome();

    const titulos = screen.getAllByText('Jogo Desconto Grande');
    expect(titulos.length).toBeGreaterThan(0);
  });

  it('marca como DESTAQUE o jogo que não está em promoção', async () => {
    const { fixture } = await renderizarHome();
    const semDesconto = fixture.componentInstance.heroGames.find((h) => h.title === 'Jogo Sem Desconto');

    expect(semDesconto?.badge).toBe('DESTAQUE');
  });
});

describe('Home - textos dos destaques', () => {
  it('busca o texto e as imagens de todos os destaques numa requisição só (sem uma por jogo)', async () => {
    const obterDestaques = vi.fn(() =>
      of({ 3: { descricao: '<b>Texto</b> curto do destaque', header: 'h.jpg', screenshot: 's.jpg' } }),
    );
    const obterJogo = vi.fn(() => EMPTY);
    const { fixture } = await render(Home, {
      providers: [
        { provide: JogosApiService, useValue: { ...jogosApiFalso, obterDestaques, obterJogo } },
        { provide: CarrinhoFacade, useValue: carrinhoFalso },
      ],
      schemas: [NO_ERRORS_SCHEMA],
    });

    expect(obterDestaques).toHaveBeenCalledTimes(1);
    expect((obterDestaques.mock.calls[0] as unknown as [number[]])[0]).toEqual(expect.arrayContaining([1, 2, 3]));
    expect(obterJogo).not.toHaveBeenCalled();
    const destaque = fixture.componentInstance.heroGames.find((h) => h.title === 'Jogo Desconto Grande');
    expect(destaque?.subtitle).toBe('Texto curto do destaque');
  });
});

describe('Home - atualização da lista', () => {
  it('não remonta a home (nem os carrosséis) quando a lista chega igual de novo', async () => {
    const lista$ = new BehaviorSubject<JogoCard[]>(catalogo);
    const { fixture } = await render(Home, {
      providers: [
        { provide: JogosApiService, useValue: { ...jogosApiFalso, listar: () => lista$ } },
        { provide: CarrinhoFacade, useValue: carrinhoFalso },
      ],
      schemas: [NO_ERRORS_SCHEMA],
    });
    const montarHome = vi.spyOn(fixture.componentInstance as unknown as { montarHome: () => void }, 'montarHome');

    // o catálogo chega igual de novo (ex.: ao voltar para a home)
    lista$.next(catalogo.map((j) => ({ ...j })));
    expect(montarHome).not.toHaveBeenCalled();

    // o estoque mudou: aí sim remonta
    lista$.next(catalogo.map((j) => (j.id === 1 ? { ...j, estoque: false } : j)));
    expect(montarHome).toHaveBeenCalledTimes(1);
  });

  it('assinaturaCatalogo muda com estoque e preço, e não com a ordem dos objetos', () => {
    const base = assinaturaCatalogo(catalogo);
    expect(assinaturaCatalogo(catalogo.map((j) => ({ ...j })))).toBe(base);
    expect(assinaturaCatalogo(catalogo.map((j) => ({ ...j, estoque: false })))).not.toBe(base);
    expect(
      assinaturaCatalogo(catalogo.map((j) => ({ ...j, preco: j.preco && { ...j.preco, valor: 1 } }))),
    ).not.toBe(base);
  });
});
