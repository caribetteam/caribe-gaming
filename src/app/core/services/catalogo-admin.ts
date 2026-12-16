import { PLATFORM_ID, inject } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { environment } from '../../../environments/environment';
import { adicionarAoCatalogo, type JogoCatalogo } from '../models/jogo';

interface ProdutoPublico {
  steam_app_id: number | null;
  name: string;
  platform: string | null;
  category: string | null;
  image_url: string | null;
}

/** Quanto o site espera pelos jogos do admin antes de abrir só com a lista fixa. */
const ESPERA_MS = 2500;

/**
 * Roda uma vez ao abrir o site (provideAppInitializer): busca os jogos ativos do admin
 * em /api/products e coloca na vitrine, na busca e nos links. Se o backend demorar ou
 * falhar, o site abre normalmente só com a lista fixa do CATALOGO.
 */
export async function carregarJogosDoAdmin(): Promise<void> {
  if (!isPlatformBrowser(inject(PLATFORM_ID))) return;
  try {
    // fetch direto (sem HttpClient): a lista é pública e não precisa esperar o login do Firebase
    const resposta = await fetch(`${environment.backendUrl}/api/products`, { signal: AbortSignal.timeout(ESPERA_MS) });
    if (!resposta.ok) return;
    const { products } = (await resposta.json()) as { products: ProdutoPublico[] };
    adicionarAoCatalogo(products.filter((p) => p.steam_app_id).map(paraJogoCatalogo));
  } catch {
    // sem os jogos do admin: a vitrine continua com o CATALOGO
  }
}

function paraJogoCatalogo(p: ProdutoPublico): JogoCatalogo {
  const plataformas = (p.platform ?? '')
    .split(/[\/,]/)
    .map((x) => x.trim())
    .filter(Boolean);
  return {
    appid: p.steam_app_id!,
    nome: p.name,
    plataformas: plataformas.length ? plataformas : ['PC'],
    generos: p.category ? [p.category] : [],
    categorias: [],
    ...(p.image_url ? { capa: p.image_url } : {}),
  };
}
