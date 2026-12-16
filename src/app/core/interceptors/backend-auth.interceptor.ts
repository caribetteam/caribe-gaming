import { HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { from, switchMap } from 'rxjs';
import { environment } from '../../../environments/environment';
import { AuthService } from '../services/auth';

/**
 * Consultas públicas da vitrine: iguais para todos, sem login. Sem o token elas saem na hora
 * (sem esperar o Firebase) e a CDN pode guardar a resposta para todos os visitantes.
 */
const ROTAS_PUBLICAS = ['/api/catalogo', '/api/jogos/', '/api/steam/', '/api/health'];

export function ehConsultaPublica(method: string, url: string): boolean {
  const caminho = url.slice(environment.backendUrl.length);
  return method === 'GET' && ROTAS_PUBLICAS.some((rota) => caminho.startsWith(rota));
}

export const backendAuthInterceptor: HttpInterceptorFn = (request, next) => {
  if (!request.url.startsWith(`${environment.backendUrl}/api/`) || ehConsultaPublica(request.method, request.url)) {
    return next(request);
  }

  const authService = inject(AuthService);

  return from(authService.obterAccessToken()).pipe(
    switchMap((token) => {
      if (!token) {
        return next(request);
      }

      return next(
        request.clone({
          setHeaders: {
            Authorization: `Bearer ${token}`,
          },
        }),
      );
    }),
  );
};