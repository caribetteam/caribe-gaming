import { Injectable, PLATFORM_ID, inject } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Observable, catchError, map, of, shareReplay, switchMap, timer } from 'rxjs';
import { environment } from '../../../environments/environment';

const INTERVALO_MS = 60_000;

/**
 * Estoque de chaves: o backend diz quais jogos têm chave disponível.
 * Jogo sem chave aparece como "Esgotado" e o cliente pode pedir aviso por e-mail.
 */
@Injectable({ providedIn: 'root' })
export class EstoqueService {
  private http = inject(HttpClient);
  private noNavegador = isPlatformBrowser(inject(PLATFORM_ID));

  /**
   * Appids com chave disponível. null = não deu para consultar: aí ninguém é marcado como
   * esgotado (o backend recusa a compra sem chave de qualquer jeito, com mensagem clara).
   */
  readonly comEstoque$: Observable<Set<number> | null> = this.noNavegador
    ? timer(0, INTERVALO_MS).pipe(
        switchMap(() =>
          this.http.get<{ in_stock: string[] }>(`${environment.backendUrl}/api/stock`).pipe(
            map(({ in_stock }) => new Set(in_stock.map(Number))),
            catchError(() => of(null)),
          ),
        ),
        shareReplay({ bufferSize: 1, refCount: true }),
      )
    : of(null);

  /** "Avise-me quando chegar". */
  pedirAviso(appid: number, email: string): Observable<void> {
    return this.http
      .post<unknown>(`${environment.backendUrl}/api/stock-alerts`, { product_id: String(appid), email })
      .pipe(map(() => undefined));
  }
}

/** Tem chave? (sem informação de estoque, considera que sim) */
export function temEstoque(estoque: Set<number> | null, appid: number): boolean {
  return estoque === null || estoque.has(appid);
}
