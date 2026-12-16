// A Vercel usa a pasta dist como raiz da função do backend e não leva o
// backend/package.json junto (vercel/vercel#17651). Sem um package.json com
// "type": "module" ao lado do dist/app.js, o Node lê os imports como CommonJS e
// a função cai com "Cannot use import statement outside a module".
import { writeFileSync } from 'node:fs';

writeFileSync(new URL('../dist/package.json', import.meta.url), '{ "type": "module" }\n');
