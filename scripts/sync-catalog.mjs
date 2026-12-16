// Copia os appids da vitrine (CATALOGO em src/app/core/models/jogo.ts) para o backend,
// que só vende jogos dessa lista ou cadastrados no admin.
// Rode depois de mexer no CATALOGO:  node scripts/sync-catalog.mjs
// (o teste do backend falha se os dois ficarem diferentes)
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const raiz = fileURLToPath(new URL('..', import.meta.url));
const origem = readFileSync(`${raiz}src/app/core/models/jogo.ts`, 'utf8');
const inicio = origem.indexOf('export const CATALOGO');
if (inicio < 0) throw new Error('CATALOGO não encontrado em jogo.ts');

const appids = [...new Set([...origem.slice(inicio).matchAll(/appid:\s*(\d+)/g)].map((m) => Number(m[1])))].sort(
  (a, b) => a - b,
);

const destino = `${raiz}backend/src/data/storefront-appids.ts`;
writeFileSync(
  destino,
  `// Gerado por scripts/sync-catalog.mjs a partir do CATALOGO do site. Não edite à mão.\n` +
    `export const STOREFRONT_APPIDS: readonly number[] = [\n` +
    appids.map((id) => `  ${id},`).join('\n') +
    `\n];\n`,
);
console.log(`${appids.length} jogos copiados para backend/src/data/storefront-appids.ts`);
