import { isPlatformBrowser } from '@angular/common';
import { Injectable, signal, computed, effect, inject, PLATFORM_ID } from '@angular/core';
import { ItemCarrinho } from '../models/item-carrinho';

/** Máximo de unidades do mesmo jogo no carrinho. */
export const MAXIMO_POR_JOGO = 10;

const limitar = (quantidade: number | undefined) =>
  Math.min(MAXIMO_POR_JOGO, Math.max(1, Math.floor(Number(quantidade) || 1)));

/** Corrige quantidades inválidas ou exageradas (ex.: carrinhos salvos antes do limite). */
export function normalizarItens(itens: ItemCarrinho[]): ItemCarrinho[] {
  return (Array.isArray(itens) ? itens : []).map((item) => ({ ...item, quantidade: limitar(item.quantidade) }));
}

@Injectable({
  providedIn: 'root',
})
export class CarrinhoService {
  private platformId = inject(PLATFORM_ID);
  private readonly chaveStorage = 'caribe-gaming-carrinho';
  /** De quem é o carrinho salvo neste navegador (uid). Sem dono = montado sem login. */
  private readonly chaveDono = 'caribe-gaming-carrinho-dono';
  private carrinho = signal<ItemCarrinho[]>(this.carregarCarrinhoSalvo());

  // Propriedades reativas computadas para os componentes
  itens = computed(() => this.carrinho());
  quantidade = computed(() =>
    this.carrinho().reduce((acc, item) => acc + (item.quantidade || 1), 0),
  );
  total = computed(() =>
    this.carrinho().reduce((total, item) => total + item.preco * (item.quantidade || 1), 0),
  );
  carrinhoVazio = computed(() => this.carrinho().length === 0);

  constructor() {
    // Garante que qualquer alteração seja sempre salva no LocalStorage do dispositivo atual
    effect(() => {
      this.salvarCarrinho(this.carrinho());
    });
  }

  // Define os itens do carrinho (usado quando a nuvem carrega ou sincroniza)
  definirItens(itens: ItemCarrinho[]) {
    this.carrinho.set(normalizarItens(itens));
  }

  /** uid da conta dona do carrinho salvo neste navegador (null = carrinho de visitante). */
  obterDono(): string | null {
    return this.estaNoNavegador() ? localStorage.getItem(this.chaveDono) : null;
  }

  definirDono(uid: string | null) {
    if (!this.estaNoNavegador()) return;
    if (uid) localStorage.setItem(this.chaveDono, uid);
    else localStorage.removeItem(this.chaveDono);
  }

  // Adiciona o produto ou aumenta a quantidade se já estiver no carrinho
  adicionar(produto: ItemCarrinho) {
    this.carrinho.update((lista) => {
      const id = produto.id;
      const indexExistente =
        id !== undefined && id !== null
          ? lista.findIndex((item) => String(item.id) === String(id))
          : lista.findIndex((item) => item.nome === produto.nome);

      if (indexExistente > -1) {
        const novaLista = [...lista];
        const itemExistente = novaLista[indexExistente];
        novaLista[indexExistente] = {
          ...itemExistente,
          quantidade: limitar((itemExistente.quantidade || 1) + (produto.quantidade || 1)),
        };
        return novaLista;
      }

      return [...lista, { ...produto, quantidade: limitar(produto.quantidade) }];
    });
  }

  aumentarQuantidade(indice: number) {
  this.carrinho.update((lista) => {
    const novaLista = [...lista];

    novaLista[indice] = {
      ...novaLista[indice],
      quantidade: limitar((novaLista[indice].quantidade || 1) + 1),
    };

    return novaLista;
  });
}

diminuirQuantidade(indice: number) {
  this.carrinho.update((lista) => {
    const novaLista = [...lista];
    const quantidadeAtual = novaLista[indice].quantidade || 1;

    if (quantidadeAtual <= 1) {
      return lista;
    }

    novaLista[indice] = {
      ...novaLista[indice],
      quantidade: quantidadeAtual - 1,
    };

    return novaLista;
  });
}

  // Remove um produto pelo índice
  removerPorIndice(indice: number) {
    this.carrinho.update((listaAtual) => listaAtual.filter((_, index) => index !== indice));
  }

  // Limpa o carrinho e remove a chave do LocalStorage
  limpar() {
    this.carrinho.set([]);
    if (this.estaNoNavegador()) {
      localStorage.removeItem(this.chaveStorage);
      localStorage.removeItem(this.chaveDono);
    }
  }

  private estaNoNavegador(): boolean {
    return isPlatformBrowser(this.platformId);
  }

  private carregarCarrinhoSalvo(): ItemCarrinho[] {
    if (!this.estaNoNavegador()) return [];
    const dadosSalvos = localStorage.getItem(this.chaveStorage);
    if (!dadosSalvos) return [];
    try {
      return normalizarItens(JSON.parse(dadosSalvos) as ItemCarrinho[]);
    } catch {
      return [];
    }
  }

  private salvarCarrinho(itens: ItemCarrinho[]) {
    if (!this.estaNoNavegador()) return;
    localStorage.setItem(this.chaveStorage, JSON.stringify(itens));
  }
}
