/**
 * Chaves de TESTE no estoque (`key_stock`), para testar a loja sem chaves reais.
 * Toda chave criada aqui começa com "TESTE-" e tem `test: true`: NÃO funciona na Steam.
 *
 *   npm run test-keys:add       coloca entre 10 e 40 chaves em cada jogo da loja
 *   npm run test-keys:remove    apaga as chaves de teste que ainda não foram vendidas
 *   npm run stock:rebuild       remonta o resumo do estoque (stock_summary) contando as chaves
 *
 * Plano gratuito do Firebase (Spark): 20 mil gravações por dia. O "add" faz ~11 mil.
 * Rodar o "add" de novo soma mais chaves: confira o estoque no admin antes.
 */
import { randomInt } from 'node:crypto';
import { getDb } from '../src/config/firebase.js';
import { STOREFRONT_APPIDS } from '../src/data/storefront-appids.js';
import { adjustStock, rebuildStockSummary } from '../src/services/stock.js';

const MIN = 10;
const MAX = 40;
const LOTE = 400;
const LETRAS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const bloco = () => Array.from({ length: 5 }, () => LETRAS[randomInt(LETRAS.length)]).join('');
const codigoTeste = () => `TESTE-${bloco()}-${bloco()}-${bloco()}`;

async function adicionar(): Promise<void> {
  const db = getDb();
  const doAdmin = await db.collection('products').select('steam_app_id').get();
  const jogos = new Set<string>([
    ...STOREFRONT_APPIDS.map(String),
    ...doAdmin.docs.map((doc) => String(doc.get('steam_app_id'))).filter((id) => /^\d+$/.test(id)),
  ]);

  const agora = new Date().toISOString();
  let lote = db.batch();
  let noLote = 0;
  let total = 0;
  const porJogo: { productId: string; available: number }[] = [];
  for (const productId of jogos) {
    const quantidade = randomInt(MIN, MAX + 1);
    porJogo.push({ productId, available: quantidade });
    for (let i = 0; i < quantidade; i++) {
      lote.create(db.collection('key_stock').doc(), {
        product_id: productId,
        code: codigoTeste(),
        status: 'available',
        test: true,
        created_at: agora,
        created_by: 'script:test-keys',
      });
      noLote++;
      total++;
      if (noLote === LOTE) {
        await lote.commit();
        lote = db.batch();
        noLote = 0;
        process.stdout.write(`\r${total} chaves gravadas...`);
      }
    }
  }
  if (noLote) await lote.commit();
  await adjustStock(porJogo);
  console.log(`\r${total} chaves de teste em ${jogos.size} jogos.`);
}

async function remover(): Promise<void> {
  const db = getDb();
  const snapshot = await db.collection('key_stock').where('test', '==', true).where('status', '==', 'available').get();
  for (let i = 0; i < snapshot.docs.length; i += LOTE) {
    const lote = db.batch();
    snapshot.docs.slice(i, i + LOTE).forEach((doc) => lote.delete(doc.ref));
    await lote.commit();
  }
  const porJogo = new Map<string, number>();
  for (const doc of snapshot.docs) {
    const id = String(doc.get('product_id'));
    porJogo.set(id, (porJogo.get(id) ?? 0) + 1);
  }
  await adjustStock([...porJogo].map(([productId, n]) => ({ productId, available: -n })));
  console.log(`${snapshot.size} chaves de teste (não vendidas) apagadas.`);
}

const comando = process.argv[2];
if (comando === 'add') await adicionar();
else if (comando === 'remove') await remover();
else if (comando === 'rebuild') {
  const resumo = await rebuildStockSummary();
  console.log(`Resumo do estoque remontado: ${resumo.size} jogos com chaves.`);
}
else {
  console.error('Use: npm run test-keys:add  ou  npm run test-keys:remove');
  process.exitCode = 1;
}
process.exit();
