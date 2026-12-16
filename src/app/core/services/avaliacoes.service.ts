import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';
import { environment } from '../../../environments/environment';

export interface Avaliacao {
  id: string;
  appid: number;
  author: string;
  rating: number;
  text: string;
  created_at: string;
  updated_at: string;
}

export interface AvaliacoesDoJogo {
  reviews: Avaliacao[];
  average: number | null;
  total: number;
}

/** Avaliações dos jogadores, guardadas no backend (uma por conta em cada jogo). */
@Injectable({ providedIn: 'root' })
export class AvaliacoesService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.backendUrl}/api/games`;

  listar(appid: number | string): Observable<AvaliacoesDoJogo> {
    return this.http.get<AvaliacoesDoJogo>(`${this.baseUrl}/${appid}/reviews`);
  }

  /** Cria ou atualiza a avaliação de quem está logado. */
  salvarMinha(appid: number | string, rating: number, text: string): Observable<Avaliacao> {
    return this.http
      .put<{ review: Avaliacao }>(`${this.baseUrl}/${appid}/reviews/mine`, { rating, text })
      .pipe(map((resposta) => resposta.review));
  }

  removerMinha(appid: number | string): Observable<void> {
    return this.http.delete<void>(`${this.baseUrl}/${appid}/reviews/mine`);
  }
}
