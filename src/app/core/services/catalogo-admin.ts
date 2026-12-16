import { PLATFORM_ID, inject } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { catchError, firstValueFrom, of, timeout } from 'rxjs';
import { LojaService } from './loja.service';

/** Quanto o site espera pelo catálogo antes de abrir só com a lista fixa. */
const ESPERA_MS = 2500;

/**
 * Roda uma vez ao abrir o site (provideAppInitializer): carrega o catálogo da loja, que coloca
 * os jogos do admin na vitrine, na busca e nos links. É a MESMA requisição que a vitrine usa
 * depois (LojaService guarda a resposta). Se o backend demorar, o site abre com a lista fixa
 * do CATALOGO e o catálogo continua chegando em segundo plano.
 */
export async function carregarJogosDoAdmin(): Promise<void> {
  if (!isPlatformBrowser(inject(PLATFORM_ID))) return;
  const loja = inject(LojaService);
  await firstValueFrom(
    loja.catalogo().pipe(
      timeout({ first: ESPERA_MS }),
      catchError(() => of(null)),
    ),
  );
}
