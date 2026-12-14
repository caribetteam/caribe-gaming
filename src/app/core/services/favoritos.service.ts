import { Injectable, PLATFORM_ID, inject } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { BehaviorSubject, distinctUntilChanged, map } from 'rxjs';
import { CATALOGO, Produto } from '../models/jogo';
import { AuthService } from './auth';
import { environment } from '../../../environments/environment';
import { slugDoAppid } from '../utils/slug';

const CHAVE_STORAGE = 'caribes-gaming-favoritos';

interface FavoritoApi {
  product_id: string;
  created_at: string;
}

/**
 * Favoritos:
 *  - sem login, ficam só no navegador (localStorage);
 *  - com login, a lista da conta fica no backend (/api/favorites) e o navegador guarda
 *    apenas uma cópia para exibir rápido. Ao entrar, os favoritos feitos sem login
 *    são enviados para a conta; ao sair, a cópia local é apagada.
 */
@Injectable({ providedIn: 'root' })
export class FavoritosService {
  private platformId = inject(PLATFORM_ID);
  private http = inject(HttpClient);
  private authService = inject(AuthService);
  private isBrowser = isPlatformBrowser(this.platformId);
  private readonly apiUrl = `${environment.backendUrl}/api/favorites`;

  private favoritosSubject = new BehaviorSubject<Produto[]>([]);
  favoritos$ = this.favoritosSubject.asObservable();

  private usuarioId: string | null = null;

  constructor() {
    if (!this.isBrowser) return;
    this.favoritosSubject.next(this.carregarDoStorage());

    this.authService.usuarioAtual$
      .pipe(
        map((usuario) => usuario?.uid ?? null),
        distinctUntilChanged(),
      )
      .subscribe((uid) => {
        const saiu = this.usuarioId !== null && uid === null;
        this.usuarioId = uid;
        if (saiu) {
          this.definirLista([]);
        } else if (uid) {
          this.sincronizarComConta();
        }
      });
  }

  private carregarDoStorage(): Produto[] {
    if (!this.isBrowser) return [];
    try {
      const salvo = localStorage.getItem(CHAVE_STORAGE);
      return salvo ? JSON.parse(salvo) : [];
    } catch {
      return [];
    }
  }

  private definirLista(lista: Produto[]): void {
    this.favoritosSubject.next(lista);
    if (this.isBrowser) {
      try {
        localStorage.setItem(CHAVE_STORAGE, JSON.stringify(lista));
      } catch {}
    }
  }

  /** Junta os favoritos locais com os da conta (nenhum se perde). */
  private sincronizarComConta(): void {
    this.http.get<{ items: FavoritoApi[] }>(this.apiUrl).subscribe({
      next: ({ items }) => {
        const locais = this.favoritosSubject.value;
        const idsServidor = new Set(items.map((item) => item.product_id));
        const idsLocais = new Set(locais.map((p) => String(p.id)));

        // feitos sem login: sobem para a conta
        for (const produto of locais) {
          if (!idsServidor.has(String(produto.id))) this.enviar(String(produto.id));
        }

        // só na conta (outro aparelho): monta o cartão a partir do catálogo
        const daConta = items
          .filter((item) => !idsLocais.has(item.product_id))
          .map((item) => this.produtoDoCatalogo(item.product_id))
          .filter((p): p is Produto => p !== null);

        if (daConta.length) this.definirLista([...locais, ...daConta]);
      },
      error: (erro) => console.warn('[favoritos] não foi possível sincronizar com a conta', erro),
    });
  }

  private produtoDoCatalogo(id: string): Produto | null {
    const jogo = CATALOGO.find((j) => String(j.appid) === id);
    if (!jogo) return null;
    return {
      id,
      nome: jogo.nome,
      steamAppId: id,
      genero: jogo.generos[0] ?? '',
      plataforma: jogo.plataformas.join(', '),
      precoOriginal: '',
      precoPromocional: '',
      desconto: 0,
      categorias: jogo.categorias,
      slug: slugDoAppid(jogo.appid),
      imagem: `https://cdn.cloudflare.steamstatic.com/steam/apps/${id}/library_600x900.jpg`,
    };
  }

  private enviar(productId: string): void {
    if (!this.usuarioId) return;
    this.http.post(this.apiUrl, { productId }).subscribe({
      error: (erro) => console.warn('[favoritos] falha ao salvar na conta', erro),
    });
  }

  private apagar(productId: string): void {
    if (!this.usuarioId) return;
    this.http.delete(`${this.apiUrl}/${encodeURIComponent(productId)}`).subscribe({
      error: (erro) => console.warn('[favoritos] falha ao remover da conta', erro),
    });
  }

  ehFavorito(produtoId: string): boolean {
    return this.favoritosSubject.value.some((p) => p.id.toString() === produtoId.toString());
  }

  adicionarFavorito(produto: Produto): void {
    if (this.ehFavorito(produto.id)) return;
    this.definirLista([...this.favoritosSubject.value, produto]);
    this.enviar(String(produto.id));
  }

  removerFavorito(produtoId: string): void {
    const id = produtoId.toString();
    this.definirLista(this.favoritosSubject.value.filter((p) => p.id.toString() !== id));
    this.apagar(id);
  }

  toggleFavorito(produto: Produto): void {
    if (this.ehFavorito(produto.id)) {
      this.removerFavorito(produto.id);
    } else {
      this.adicionarFavorito(produto);
    }
  }

  limparTodosFavoritos(): void {
    const ids = this.favoritosSubject.value.map((p) => String(p.id));
    this.definirLista([]);
    ids.forEach((id) => this.apagar(id));
  }

  obterFavoritos(): Produto[] {
    return this.favoritosSubject.value;
  }
}
