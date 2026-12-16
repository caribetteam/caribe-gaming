// Ativa os hooks da pasta .githooks (roda sozinho no `npm install`).
// Fora de um repositório git (ex.: build na Vercel) não faz nada.
import { execSync } from 'node:child_process';

try {
  execSync('git rev-parse --is-inside-work-tree', { stdio: 'ignore' });
  execSync('git config core.hooksPath .githooks', { stdio: 'ignore' });
} catch {
  // sem git: ignora
}
