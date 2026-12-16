import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../environments/environment';

/**
 * Estoque de chaves. Quais jogos têm chave já vem no catálogo (/api/catalogo) e na página
 * do jogo (/api/jogos/:appid), sem consulta própria. Aqui fica só o "Avise-me quando chegar".
 */
@Injectable({ providedIn: 'root' })
export class EstoqueService {
  private http = inject(HttpClient);

  /** "Avise-me quando chegar" (precisa estar logado). Devolve o e-mail da conta que vai receber. */
  pedirAviso(appid: number): Observable<string | null> {
    return this.http
      .post<{ email?: string }>(`${environment.backendUrl}/api/stock-alerts`, { product_id: String(appid) })
      .pipe(map((resposta) => resposta?.email ?? null));
  }
}

