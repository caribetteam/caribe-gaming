import { getAdminAuth } from '../src/config/firebase.js';
try {
  const r = await getAdminAuth().listUsers(1);
  console.log('FIREBASE OK — credencial aceita pelo Google (usuarios lidos:', r.users.length, ')');
  process.exit(0);
} catch (e) {
  console.log('FIREBASE FALHOU:', (e as Error).message.slice(0, 200));
  process.exit(1);
}
