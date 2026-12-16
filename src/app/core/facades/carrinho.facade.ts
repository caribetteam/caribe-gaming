import { Injectable, inject, signal, PLATFORM_ID } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { Auth, user } from '@angular/fire/auth';
import { Firestore, doc, docData, setDoc } from '@angular/fire/firestore';
import { Subscription } from 'rxjs';
import { CarrinhoService, MAXIMO_POR_JOGO, normalizarItens } from '../services/carrinho.service';
import { ItemCarrinho } from '../models/item-carrinho';

/** Junta os itens da nuvem com os locais sem duplicar (somando quantidades). */
export function mesclarCarrinhos(nuvem: ItemCarrinho[], local: ItemCarrinho[]): ItemCarrinho[] {
  const mapa = new Map<string, ItemCarrinho>();
  const chaveDe = (item: ItemCarrinho) => (item.id !== undefined && item.id !== null ? String(item.id) : item.nome);

  nuvem.forEach((item) => mapa.set(chaveDe(item), { ...item, quantidade: item.quantidade || 1 }));
  local.forEach((item) => {
    const existente = mapa.get(chaveDe(item));
    if (existente) {
      existente.quantidade = (existente.quantidade || 1) + (item.quantidade || 1);
    } else {
      mapa.set(chaveDe(item), { ...item, quantidade: item.quantidade || 1 });
    }
  });
  return Array.from(mapa.values());
}

/** Duas listas iguais? (evita gravações redundantes) */
export function saoIguais(a: ItemCarrinho[], b: ItemCarrinho[]): boolean {
  return a.length === b.length && JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Primeira leitura do carrinho na nuvem depois do login: qual carrinho vale e se precisa salvar.
 * - Carrinho montado SEM login neste navegador: junta com o da nuvem.
 * - Carrinho desta conta alterado enquanto a nuvem carregava: a cópia local é a mais nova.
 * - Senão vale a nuvem (somar duplicaria tudo a cada recarga da página).
 * Salva se juntou, se mudou algo durante a carga ou se corrigiu quantidades exageradas.
 */
export function carrinhoAposPrimeiraLeitura(estado: {
  uid: string;
  itensNuvem: ItemCarrinho[];
  itensLocais: ItemCarrinho[];
  donoLocal: string | null;
  alteradoDuranteCarga: boolean;
}): { itens: ItemCarrinho[]; salvar: boolean } {
  const { uid, itensNuvem, itensLocais, donoLocal, alteradoDuranteCarga } = estado;
  const carrinhoDeVisitante = itensLocais.length > 0 && donoLocal !== uid;
  const alteradoAqui = alteradoDuranteCarga && !carrinhoDeVisitante;
  const itens = carrinhoDeVisitante
    ? normalizarItens(mesclarCarrinhos(itensNuvem, itensLocais))
    : normalizarItens(alteradoAqui ? itensLocais : itensNuvem);
  return { itens, salvar: carrinhoDeVisitante || alteradoAqui || !saoIguais(itens, itensNuvem) };
}

@Injectable({
  providedIn: 'root',
})
export class CarrinhoFacade {
  private carrinhoService = inject(CarrinhoService);
  private auth = inject(Auth);
  private firestore = inject(Firestore);
  private platformId = inject(PLATFORM_ID);

  private user$ = user(this.auth);
  private firestoreSub?: Subscription;
  private userId = signal<string | null>(null);
  private isCarregandoNuvem = false;
  /** O cliente mexeu no carrinho enquanto a nuvem ainda carregava: a mudança não pode se perder. */
  private alteradoDuranteCarga = false;

  // Exposição das propriedades reativas para todo o resto do app
  itens = this.carrinhoService.itens;
  quantidade = this.carrinhoService.quantidade;
  total = this.carrinhoService.total;
  carrinhoVazio = this.carrinhoService.carrinhoVazio;
  readonly maximoPorJogo = MAXIMO_POR_JOGO;

  constructor() {
    if (isPlatformBrowser(this.platformId)) {
      this.iniciarMonitoramentoAuth();
    }
  }

  // 1. Escuta Login / Logout
  private iniciarMonitoramentoAuth(): void {
    this.user$.subscribe((usr) => {
      if (usr) {
        const uidAnterior = this.userId();
        this.userId.set(usr.uid);

        // Se logou ou trocou de usuário, busca os itens da nuvem
        if (uidAnterior !== usr.uid) {
          this.sincronizarComFirestore(usr.uid);
        }
      } else {
        const estavaLogado = !!this.userId();
        this.userId.set(null);

        if (this.firestoreSub) {
          this.firestoreSub.unsubscribe();
          this.firestoreSub = undefined;
        }

        // Ao deslogar, limpa o carrinho local para segurança
        if (estavaLogado) {
          this.carrinhoService.limpar();
        }
      }
    });
  }

  adicionarProduto(produto: ItemCarrinho): void {
    this.carrinhoService.adicionar(produto);
    this.salvarSeLogado();
  }

  aumentarQuantidade(indice: number): void {
    this.carrinhoService.aumentarQuantidade(indice);
    this.salvarSeLogado();
  }

  diminuirQuantidade(indice: number): void {
    this.carrinhoService.diminuirQuantidade(indice);
    this.salvarSeLogado();
  }

  removerItem(indice: number): void {
    this.carrinhoService.removerPorIndice(indice);
    this.salvarSeLogado();
  }

  // Limpa carrinho: limpa LocalStorage e atualiza a Nuvem (se logado)
  limparCarrinho(): void {
    this.carrinhoService.limpar();
    this.salvarSeLogado();
  }

  private salvarSeLogado(): void {
    const uid = this.userId();
    if (!uid) return;
    if (this.isCarregandoNuvem) {
      // Salva quando a nuvem terminar de carregar (ver sincronizarComFirestore).
      this.alteradoDuranteCarga = true;
      return;
    }
    this.salvarNoFirestore(uid, this.itens());
  }

  // 2. Busca na nuvem (Firestore) e preenche a máquina atual
  private sincronizarComFirestore(uid: string): void {
    if (this.firestoreSub) {
      this.firestoreSub.unsubscribe();
    }

    const docRef = doc(this.firestore, `carrinhos/${uid}`);
    let primeiraLeitura = true;
    this.isCarregandoNuvem = true;
    this.alteradoDuranteCarga = false;

    this.firestoreSub = docData(docRef).subscribe({
      next: (dadosNuvem: any) => {
        const itensNuvem: ItemCarrinho[] = dadosNuvem?.itens || [];
        const itensLocais = this.itens();

        if (primeiraLeitura) {
          primeiraLeitura = false;
          this.isCarregandoNuvem = false;

          // Só junta com a nuvem o carrinho montado SEM login neste navegador. Se o carrinho
          // salvo aqui já é a cópia desta conta, somar duplicaria tudo a cada recarga da página.
          const { itens, salvar } = carrinhoAposPrimeiraLeitura({
            uid,
            itensNuvem,
            itensLocais,
            donoLocal: this.carrinhoService.obterDono(),
            alteradoDuranteCarga: this.alteradoDuranteCarga,
          });
          this.alteradoDuranteCarga = false;
          this.carrinhoService.definirItens(itens);
          this.carrinhoService.definirDono(uid);
          if (salvar) {
            this.salvarNoFirestore(uid, itens);
          }
        } else {
          // Atualização em tempo real caso o carrinho seja modificado em outro dispositivo aberto
          const itens = normalizarItens(itensNuvem);
          if (!saoIguais(itens, itensLocais)) {
            this.carrinhoService.definirItens(itens);
          }
        }
      },
      error: (err) => {
        console.error('Erro ao sincronizar carrinho com Firestore:', err);
        this.isCarregandoNuvem = false;
        if (this.alteradoDuranteCarga) {
          this.alteradoDuranteCarga = false;
          this.salvarNoFirestore(uid, this.itens());
        }
      },
    });
  }

  // 3. Salva na nuvem no documento carrinhos/{uid}
  private async salvarNoFirestore(uid: string, itens: ItemCarrinho[]): Promise<void> {
    try {
      const docRef = doc(this.firestore, `carrinhos/${uid}`);
      await setDoc(docRef, {
        itens,
        atualizadoEm: new Date().toISOString(),
      });
    } catch (err) {
      console.error('Erro ao salvar carrinho no Firestore:', err);
    }
  }
}
