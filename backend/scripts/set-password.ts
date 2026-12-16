/**
 * Define (ou troca) a senha de uma conta existente, pelo e-mail ou uid.
 * Se a conta só entrava pelo Google, ela passa a entrar também com e-mail/senha.
 * A senha é digitada no terminal sem aparecer na tela.
 *
 *   npm run set-password -- pessoa@exemplo.com
 *
 * Antes, ative o provedor "E-mail/senha" no Firebase Console (Authentication).
 */
import { createInterface } from 'node:readline';
import { getAdminAuth } from '../src/config/firebase.js';

const [alvo] = process.argv.slice(2);
if (!alvo) {
  console.error('Uso: npm run set-password -- <email-ou-uid>');
  process.exit(1);
}

function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    const write = (rl as unknown as { _writeToOutput: (s: string) => void });
    const original = write._writeToOutput.bind(rl);
    write._writeToOutput = (s: string) => {
      if (!muted) original(s);
      else if (s.includes('\n') || s.includes('\r')) original('\n');
    };
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
    muted = true;
  });
}

const auth = getAdminAuth();
const user = alvo.includes('@') ? await auth.getUserByEmail(alvo) : await auth.getUser(alvo);

const senha = await askHidden(`Nova senha para ${user.email ?? user.uid}: `);
const confirmacao = await askHidden('Repita a senha: ');

if (senha !== confirmacao) {
  console.error('As senhas não conferem. Nada foi alterado.');
  process.exit(1);
}
if (senha.length < 8) {
  console.error('Use pelo menos 8 caracteres. Nada foi alterado.');
  process.exit(1);
}

await auth.updateUser(user.uid, { password: senha });
console.log(`Senha definida para ${user.email ?? user.uid}. Ela já pode entrar com e-mail e senha.`);
process.exit(0);
