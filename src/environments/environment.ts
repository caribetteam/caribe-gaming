export const environment = {
  production: false,
  // API relativa: em dev o proxy.conf.json repassa /api para o backend (porta 3000);
  // em produção o servidor do site (src/server.ts) ou a Vercel fazem o repasse.
  backendUrl: '',
  firebase: {
    apiKey: 'AIzaSyAIzcG_Vjc8QivpYHp4JkmAJLZ1X3W3X8k',
    authDomain: 'caribe-gaming-58e09.firebaseapp.com',
    projectId: 'caribe-gaming-58e09',
    storageBucket: 'caribe-gaming-58e09.firebasestorage.app',
    messagingSenderId: '791761137554',
    appId: '1:791761137554:web:e57e43d23d29e46af49b4b',
  },
};
