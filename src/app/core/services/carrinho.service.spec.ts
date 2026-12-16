import { TestBed } from '@angular/core/testing';
import { CarrinhoService, MAXIMO_POR_JOGO, normalizarItens } from './carrinho.service';

describe('CarrinhoService', () => {
  let service: CarrinhoService;

  beforeEach(() => {
    localStorage.clear();
    TestBed.configureTestingModule({});
    service = TestBed.inject(CarrinhoService);
  });

  it('não passa do máximo por jogo ao adicionar ou aumentar', () => {
    service.adicionar({ id: 1, nome: 'Jogo', preco: 10, quantidade: MAXIMO_POR_JOGO - 1 });
    service.adicionar({ id: 1, nome: 'Jogo', preco: 10, quantidade: 5 });
    expect(service.itens()[0].quantidade).toBe(MAXIMO_POR_JOGO);

    service.aumentarQuantidade(0);
    expect(service.itens()[0].quantidade).toBe(MAXIMO_POR_JOGO);
  });

  it('corrige carrinhos salvos com quantidades exageradas ou inválidas', () => {
    const itens = normalizarItens([
      { id: 1, nome: 'Inflado', preco: 4.49, quantidade: 4194304 },
      { id: 2, nome: 'Zerado', preco: 1, quantidade: 0 },
      { id: 3, nome: 'Sem quantidade', preco: 1 },
    ]);
    expect(itens.map((i) => i.quantidade)).toEqual([MAXIMO_POR_JOGO, 1, 1]);
  });

  it('guarda e limpa o dono do carrinho salvo no navegador', () => {
    service.definirDono('uid-1');
    expect(service.obterDono()).toBe('uid-1');
    service.limpar();
    expect(service.obterDono()).toBeNull();
  });
});
