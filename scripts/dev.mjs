// Sobe o backend (porta 3000) e, quando ele estiver respondendo, o site (porta 4200): `npm run dev`.
// Ctrl+C encerra os dois.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const BACKEND_HEALTH = 'http://127.0.0.1:3000/health';
const ESPERA_MAX_MS = 90_000;

const AVISO = '\x1b[33m[dev]\x1b[0m ';
const ERRO = '\x1b[31m[dev]\x1b[0m ';

// ---------- conferências antes de subir ----------
// Não basta a pasta node_modules existir: trocar de branch (ou um npm install interrompido)
// pode deixar a pasta lá, mas sem pacotes. Por isso confere pacote por pacote.
function pacotesFaltando(pasta) {
  const pkg = JSON.parse(readFileSync(`${pasta}/package.json`, 'utf8'));
  const nomes = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  return nomes.filter((nome) => !existsSync(`${pasta}/node_modules/${nome}/package.json`));
}

const faltando = [];
for (const [pasta, nome, comando] of [
  ['backend', 'backend', 'cd backend && npm install'],
  ['.', 'site', 'npm install'],
]) {
  const ausentes = pacotesFaltando(pasta);
  if (ausentes.length === 0) continue;
  const lista = ausentes.slice(0, 5).join(', ') + (ausentes.length > 5 ? ` e mais ${ausentes.length - 5}` : '');
  faltando.push(`dependências do ${nome} incompletas (${lista}) → rode: ${comando}`);
}
if (faltando.length) {
  console.error(ERRO + 'Não dá para iniciar ainda:\n  - ' + faltando.join('\n  - '));
  process.exit(1);
}
if (!existsSync('backend/.env')) {
  console.warn(
    AVISO + 'backend/.env não existe: o backend sobe sem Firebase (login, pedidos e admin pelo backend não funcionam).\n' +
      '      Copie backend/.env.example para backend/.env e preencha as variáveis FIREBASE_*.',
  );
}

// ---------- processos ----------
const filhos = [];
let encerrando = false;

function iniciar(nome, cor, comando, cwd, aoSair) {
  const filho = spawn(comando, { cwd, shell: true, env: { ...process.env, FORCE_COLOR: '1' } });
  const prefixo = `${cor}[${nome}]\x1b[0m `;
  const repassar = (destino) => (dados) => {
    for (const linha of String(dados).split(/\r?\n/)) {
      if (linha) destino.write(prefixo + linha + '\n');
    }
  };
  filho.stdout.on('data', repassar(process.stdout));
  filho.stderr.on('data', repassar(process.stderr));
  filho.on('exit', (codigo) => aoSair(codigo ?? 0));
  filhos.push(filho);
  return filho;
}

function encerrar(codigo = 0) {
  if (encerrando) return;
  encerrando = true;
  for (const filho of filhos) {
    if (filho.exitCode !== null) continue;
    // no Windows, matar o shell não mata o node filho: taskkill /T derruba a árvore toda
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(filho.pid), '/T', '/F'], { stdio: 'ignore' });
    else filho.kill('SIGINT');
  }
  process.exit(codigo);
}

process.on('SIGINT', () => encerrar(0));
process.on('SIGTERM', () => encerrar(0));

async function backendNoAr() {
  try {
    const resposta = await fetch(BACKEND_HEALTH, { signal: AbortSignal.timeout(1500) });
    return resposta.ok;
  } catch {
    return false;
  }
}

// Se já houver um backend rodando na 3000 (outro terminal), usa esse.
const jaRodando = await backendNoAr();
let backendCaiu = false;

if (jaRodando) {
  console.log(AVISO + 'Já existe um backend na porta 3000: usando ele.');
} else {
  iniciar('backend', '\x1b[35m', 'npm run dev', 'backend', (codigo) => {
    backendCaiu = true;
    if (encerrando) return;
    console.error(
      ERRO + `O backend parou (código ${codigo}). Veja as linhas [backend] acima para o motivo.\n` +
        '      Sem ele, a vitrine usa a Steam direto, mas login no painel, pedidos e avaliações não funcionam.',
    );
  });

  console.log(AVISO + 'Esperando o backend responder em ' + BACKEND_HEALTH + ' ...');
  const inicio = Date.now();
  while (!(await backendNoAr())) {
    if (backendCaiu) {
      encerrar(1);
      break;
    }
    if (Date.now() - inicio > ESPERA_MAX_MS) {
      console.error(ERRO + 'O backend não respondeu em 90 s. Veja as linhas [backend] acima.');
      encerrar(1);
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

if (!encerrando) {
  console.log(AVISO + 'Backend no ar. Iniciando o site...');
  iniciar('site', '\x1b[36m', 'npx ng serve --proxy-config proxy.conf.json', '.', (codigo) => {
    console.log(AVISO + `site encerrado (código ${codigo}).`);
    encerrar(codigo);
  });
}
