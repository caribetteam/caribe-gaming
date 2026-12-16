# Caribe's Gaming

E-commerce voltado para o mercado de jogos desenvolvido como projeto prático no curso FullStack Developer (parceria Petrobras e Firjan SENAI).

**Acesse o site:** [https://caribesgaming.vercel.app](https://caribesgaming.vercel.app)

## Equipe de Desenvolvimento (Caribe Team)

O projeto foi totalmente planejado e programado por:

- Agatha Nunes
- Cawã Santos
- Kassya Brito
- Kauany Vitória Moreira
- Maria Clara Gonçalves
- Maria Eduarda Martins
- Nicole Santos
- Tayssa Freire

This project was generated using [Angular CLI](https://github.com/angular/angular-cli) version 22.1.3.

## Arquitetura

| Parte | Onde | O que faz |
| --- | --- | --- |
| Site (Angular 22 + SSR) | `src/` | Telas, carrinho (Firestore `carrinhos/{uid}`), login (Firebase Auth). Chama o backend sempre por `/api`. |
| Backend (Express) | `backend/` | Preços (Steam + regras do admin), pedidos, pagamento, entrega de chaves, e-mail, avaliações, favoritos, painel admin, logs e auditoria. Ver [backend/README.md](backend/README.md). |
| Firebase | projeto `caribe-gaming-58e09` | Auth, Firestore e regras (`firestore.rules`). |

O navegador **nunca** decide preço, status de pagamento ou chave: o backend calcula o total a
partir da Steam (com as regras do painel), confirma o pagamento e só então libera as chaves.

## Rodando localmente

Precisa de Node 24.15+ (o Angular CLI recusa versões anteriores).

Tudo de uma vez (backend na 3000 + site na 4200):

```bash
npm run dev
```

Ou separado, em dois terminais:

```bash
# 1. backend (porta 3000) — veja backend/README.md para o .env
cd backend
npm install
npm run dev

# 2. site (porta 4200), em outro terminal
npm install
npm start
```

`npm start` usa `proxy.conf.json`, que encaminha `/api` para `http://127.0.0.1:3000`.
No SSR de produção (`npm run serve:ssr:caribe-gaming`) o próprio `src/server.ts` faz esse
encaminhamento para `BACKEND_URL` (padrão `http://127.0.0.1:3000`). Na Vercel, `vercel.json`
publica o site e o backend como dois serviços e manda `/api/*` para o backend.

Vitrine: os preços vêm de `/api/steam` (backend, com as regras do painel). Se o backend falhar,
o site usa o plano B `/steam` e `/webapi`, rewrites que vão direto para a Steam (em `vercel.json`,
`proxy.conf.json` e `src/server.ts`), para a home nunca ficar vazia. O valor cobrado é sempre
recalculado pelo backend ao criar o pedido.

Na Vercel, cadastre as variáveis do `backend/.env` no projeto (Settings → Environment Variables).

## Pagamentos

O backend decide o modo com `PAYMENTS_MODE`:

- `demo` (padrão): o checkout mostra as telas simuladas de PIX, boleto e cartão. Ao "pagar", o
  site chama `POST /api/orders/:id/demo-pay` e o backend marca o pedido como pago e libera as chaves.
  Nada é cobrado. Cartão `4000 0000 0000 0002` simula recusa.
- `mercadopago`: o pedido gera uma preferência do **Checkout Pro** e o cliente paga no site do
  Mercado Pago (PIX, cartão ou boleto). Na volta (`/checkout?order=...&payment_id=...`) e pelo
  webhook, o backend confere o pagamento na API do Mercado Pago antes de liberar as chaves.

Depois de pago, as chaves aparecem na tela de confirmação, em **Meu perfil → Meus pedidos** e
são enviadas por e-mail pelo backend.

## Painel admin

Rota `/admin`, liberada para quem tem `profiles/{uid}.role = "admin"` no Firestore (o backend
confere o mesmo campo). Seções: resumo, pedidos (filtros, detalhe, histórico e ações com motivo),
regras do catálogo (tirar de venda / preço próprio), estoque e importação de chaves, usuários
(dar/tirar admin), moderação de avaliações e auditoria.

## Code scaffolding

Angular CLI includes powerful code scaffolding tools. To generate a new component, run:

```bash
ng generate component component-name
```

For a complete list of available schematics (such as `components`, `directives`, or `pipes`), run:

```bash
ng generate --help
```

## Building

```bash
npm run build
```

This will compile your project and store the build artifacts in the `dist/` directory. By default, the production build optimizes your application for performance and speed.

## Running unit tests

Front: `npm test` (roda `ng test`, com Vitest por baixo; exige Node 24.15+). Backend: `cd backend && npm test`.

Os providers comuns a todos os testes do front (Firebase falso, roteador e HTTP) ficam em
`src/test-providers.ts`.

## Running end-to-end tests

For end-to-end (e2e) testing, run:

```bash
ng e2e
```

Angular CLI does not come with an end-to-end testing framework by default. You can choose one that suits your needs.

## Additional Resources

For more information on using the Angular CLI, including detailed command references, visit the [Angular CLI Overview and Command Reference](https://angular.dev/tools/cli) page.
