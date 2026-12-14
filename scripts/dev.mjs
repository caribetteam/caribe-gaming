// Sobe o backend (porta 3000) e o site (porta 4200) juntos: `npm run dev`.
// Ctrl+C encerra os dois.
import { spawn } from 'node:child_process';

const processos = [
  { nome: 'backend', cor: '\x1b[35m', comando: 'npm run dev', cwd: 'backend' },
  { nome: 'site', cor: '\x1b[36m', comando: 'npx ng serve --proxy-config proxy.conf.json', cwd: '.' },
];

const filhos = processos.map(({ nome, cor, comando, cwd }) => {
  const filho = spawn(comando, { cwd, shell: true, env: { ...process.env, FORCE_COLOR: '1' } });
  const prefixo = `${cor}[${nome}]\x1b[0m `;
  const repassar = (destino) => (dados) => {
    for (const linha of String(dados).split(/\r?\n/)) {
      if (linha) destino.write(prefixo + linha + '\n');
    }
  };
  filho.stdout.on('data', repassar(process.stdout));
  filho.stderr.on('data', repassar(process.stderr));
  filho.on('exit', (codigo) => {
    console.log(`${prefixo}encerrado (código ${codigo ?? 0})`);
    encerrar();
  });
  return filho;
});

let encerrando = false;
function encerrar() {
  if (encerrando) return;
  encerrando = true;
  for (const filho of filhos) {
    if (filho.exitCode !== null) continue;
    // no Windows, matar o shell não mata o node filho: taskkill /T derruba a árvore toda
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(filho.pid), '/T', '/F']);
    else filho.kill('SIGINT');
  }
}

process.on('SIGINT', encerrar);
process.on('SIGTERM', encerrar);
