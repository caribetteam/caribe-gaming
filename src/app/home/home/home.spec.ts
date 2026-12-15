import { render, screen } from '@testing-library/angular';
import { NO_ERRORS_SCHEMA } from '@angular/core';
import { describe, it, expect } from 'vitest';
import { EMPTY, of } from 'rxjs';

import { Home } from './home';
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
