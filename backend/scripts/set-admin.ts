/**
 * Dá (ou tira) o acesso de administrador de uma conta, pelo e-mail ou uid.
 * Grava profiles/{uid}.role e o custom claim "role" do token.
 *
 *   npm run set-admin -- pessoa@exemplo.com
 *   npm run set-admin -- pessoa@exemplo.com customer   (tira o admin)
 *
 * Depois, a pessoa precisa sair e entrar de novo no site (ou esperar até 1 h)
 * para o token novo chegar ao navegador.
 */
import { getAdminAuth } from '../src/config/firebase.js';
import { setUserRole, type Role } from '../src/services/roles.js';

const [alvo, papel = 'admin'] = process.argv.slice(2);
if (!alvo || (papel !== 'admin' && papel !== 'customer')) {
  console.error('Uso: npm run set-admin -- <email-ou-uid> [admin|customer]');
  process.exit(1);
}

const auth = getAdminAuth();
const user = alvo.includes('@') ? await auth.getUserByEmail(alvo) : await auth.getUser(alvo);
const { previous } = await setUserRole(user.uid, papel as Role);
console.log(`${user.email ?? user.uid}: ${previous} → ${papel}`);
process.exit(0);
