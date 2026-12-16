import { getAdminAuth, getDb } from '../config/firebase.js';
import { nowIso } from '../config/firestore-utils.js';

export type Role = 'customer' | 'admin';

/**
 * Grava o papel do usuário nos dois lugares:
 *  - profiles/{uid}.role  → fonte da verdade (o backend confere aqui em toda rota /admin);
 *  - custom claim "role" no token do Firebase → o site sabe na hora se mostra o painel,
 *    sem depender de ler o Firestore pelo navegador (que redes com inspeção HTTPS podem cortar).
 * O claim chega ao navegador quando o token é renovado (o site força isso ao entrar).
 */
export async function setUserRole(uid: string, role: Role): Promise<{ previous: Role }> {
  const ref = getDb().collection('profiles').doc(uid);
  const previous = ((await ref.get()).get('role') as Role | undefined) ?? 'customer';
  await ref.set({ role, updated_at: nowIso() }, { merge: true });

  const auth = getAdminAuth();
  const user = await auth.getUser(uid);
  await auth.setCustomUserClaims(uid, { ...(user.customClaims ?? {}), role });
  return { previous };
}
