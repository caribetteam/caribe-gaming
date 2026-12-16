import { RenderMode, ServerRoute } from '@angular/ssr';

export const serverRoutes: ServerRoute[] = [
  { path: 'jogos', renderMode: RenderMode.Client },
  { path: 'produtos/:slug', renderMode: RenderMode.Server }, // 👈 Adicionada no plural e alterada para Server
  { path: 'produto/:slug', renderMode: RenderMode.Server },  // Mantida caso você também use no singular
  { path: '404', renderMode: RenderMode.Client },

  // Páginas que dependem de quem está logado: só no navegador.
  // Pré-renderizadas, os guards rodariam no build (sem usuário) e o redirecionamento
  // para a home/login ficaria gravado no HTML — /admin sempre voltaria para a home.
  { path: 'admin', renderMode: RenderMode.Client },
  { path: 'perfil', renderMode: RenderMode.Client },
  { path: 'checkout', renderMode: RenderMode.Client },
  { path: 'carrinho', renderMode: RenderMode.Client },
  { path: 'login', renderMode: RenderMode.Client },
  { path: 'registro', renderMode: RenderMode.Client },

  { path: '**', renderMode: RenderMode.Prerender }
];
