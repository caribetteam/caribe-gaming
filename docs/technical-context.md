# Caribe Gaming — contexto técnico

Documento de referência para agentes e colaboradores. Descreve o estado real
do repositório em 2026-12-14. Autenticação e dados usam Firebase (Auth + Firestore)
no frontend e Firebase Admin no backend. Pagamento: Mercado Pago (Checkout Pro) ou
modo demonstração.

## 1. Resumo executivo

O Caribe Gaming é uma aplicação de e-commerce demonstrativa de jogos digitais.
O frontend é Angular standalone com SSR. O backend Express/TypeScript concentra
tudo o que precisa ser confiável: preço, pedidos, pagamento, entrega de chaves,
e-mail, avaliações, favoritos, painel admin, logs e auditoria.

```text
Angular standalone + SSR  ──/api──►  Express + TypeScript (backend/)
   │  Firebase ID token no header          │
   ▼                                       ├─► Firestore / Auth (firebase-admin)
Firebase Auth                              ├─► Steam Store API (catálogo e preço BRL)
Firestore: carrinhos/{uid}, profiles/{uid} ├─► Mercado Pago (Checkout Pro + webhook)
                                           └─► EmailJS (REST, e-mail com as chaves)
```

O site chama sempre o caminho relativo `/api`: em desenvolvimento o
`proxy.conf.json` manda para `127.0.0.1:3000`; no SSR, `src/server.ts` encaminha
para `BACKEND_URL`; na Vercel, `vercel.json` publica site e backend como dois
serviços. Se `/api/steam` falhar, o site usa os rewrites `/steam` e `/webapi`
(direto na Steam) como plano B, para a vitrine não ficar vazia.

Não considerar o projeto pronto para produção apenas porque o build passa.

## 2. Decisões e regras importantes

- Implementar em etapas pequenas, independentes e com commits descritivos.
- Não colocar segredos no Angular ou no Git.
- A configuração web do Firebase (`environment.firebase`) pode estar no frontend.
- `FIREBASE_PRIVATE_KEY` (service account), `MERCADOPAGO_ACCESS_TOKEN`,
  `MERCADOPAGO_WEBHOOK_SECRET`, `RAWG_API_KEY` e equivalentes ficam somente no backend.
- Não confiar em preço ou total enviados pelo frontend.
- Não usar e-mail fixo para identificar administradores.
- Não usar sincronização destrutiva de carrinho (`delete` global seguido de
  `insert`).
- Não conectar Mercado Pago (produção), RAWG ou outros serviços reais antes de validar o modo
  local, autenticação, regras do Firestore e pedidos.
- O endereço de cobrança não deve ser solicitado no checkout inicial, salvo
  quando o fluxo de pagamento exigir.
- A Steam é a fonte do catálogo e do preço; o Firestore `products` guarda apenas
  regras do admin por appid (tirar de venda, preço próprio). O preço mostrado e o
  cobrado passam pela mesma regra no backend.
- Chaves de ativação só existem/aparecem depois que o backend confirma o pagamento.
- Toda ação de admin sobre pedido, produto, usuário ou avaliação grava `audit_logs`;
  cancelar, marcar como pago e remover avaliação exigem motivo.

## 3. Estrutura relevante

```text
src/
  app/
    core/
      facades/
      guards/
      models/
      services/
    features/
      admin/
      carrinho/
      checkout/
      login/
      perfil/
      produtos/
      sobrenos/
    home/
    shared/
  environments/
backend/
  src/
    config/       (env, firebase, firestore-utils)
    lib/          (logger, steam, audit)
    middleware/   (auth, admin, rate-limit, request-logger, error-handler)
    routes/
    services/     (order, catalog, mercadopago, email)
    testing/      (fake-firestore)
    types/
  scripts/        (seed do Firestore)
docs/
```

Arquivos principais:

- `src/app/app.routes.ts`: rotas públicas, checkout/perfil protegidos e admin.
- `src/app/core/services/auth.ts`: autenticação Firebase; `ehAdmin$` lê `profiles/{uid}`.
- `src/app/core/interceptors/backend-auth.interceptor.ts`: põe o ID token nas chamadas `/api/`.
- `src/app/core/facades/carrinho.facade.ts`: carrinho local + `carrinhos/{uid}`.
- `src/app/core/services/jogos-api.service.ts`: catálogo via `/api/steam/*`.
- `src/app/core/services/checkout-api.service.ts`: pedidos, pagamento demo, meus pedidos.
- `src/app/core/services/avaliacoes.service.ts`: avaliações dos jogos.
- `src/app/core/services/favoritos.service.ts`: favoritos (localStorage + conta).
- `src/app/core/services/admin-data.service.ts`: todas as chamadas `/api/admin/*`.
- `src/server.ts`: SSR + proxy de `/api` para o backend.
- `backend/src/config/env.ts`: validação de ambiente (`APP_MODE`, `PAYMENTS_MODE`).
- `backend/src/lib/steam.ts`, `services/catalog.ts`: Steam com cache e regras do catálogo.
- `backend/src/services/order.ts`: pedidos, pagamento, entrega de chaves, conciliação.
- `backend/src/services/mercadopago.ts`, `services/email.ts`, `lib/audit.ts`.
- `backend/src/routes/*`: steam, orders, webhooks, reviews, favorites, admin, health.
- `backend/src/middleware/rate-limit.ts`: limites por IP/usuário.
- `backend/src/testing/fake-firestore.ts`: Firestore em memória para os testes.

## 4. Frontend atual

### 4.1 Ambiente e Firebase

O projeto Firebase é `caribe-gaming-58e09` (frontend e backend no mesmo projeto). A configuração web pública está em
[src/environments/environment.ts](../src/environments/environment.ts)
(`environment.firebase`) e é registrada em `app.config.ts`
(`provideFirebaseApp`, `provideAuth`, `provideFirestore`).

Não copiar valores de ambiente para documentação externa. Nunca adicionar a
chave privada da service account nesse arquivo.

### 4.2 Autenticação

Implementada em `src/app/core/services/auth.ts`:

- login por e-mail/senha;
- Google OAuth;
- recuperação de senha;
- cadastro com `displayName`;
- logout;
- atualização do nome;
- leitura de sessão;
- obtenção do Firebase ID token para chamadas ao backend
  (`backend-auth.interceptor.ts`).

`AuthFacade` expõe o usuário atual e considera admin somente quando
`profiles/{uid}.role === 'admin'` (lido do Firestore por `AuthService.ehAdmin$`,
também usado pelo `adminGuard`). Os guards usam `AuthService`; não devem voltar a consultar
um e-mail fixo.

Observação: o role real deve ser confiável no perfil (`profiles/{uid}` no
Firestore, gravado só pelo backend). Metadata de usuário
no token não deve ser a única fonte de autorização para operações administrativas.

### 4.3 Carrinho

`CarrinhoService` mantém estado reativo e `localStorage` para UX local.
`CarrinhoFacade` sincroniza o carrinho do usuário logado diretamente com o
documento `carrinhos/{uid}` do Firestore (mescla local + nuvem ao logar).

O carrinho tem uma única fonte de verdade: `carrinhos/{uid}` no Firestore,
gravado pelo frontend. O backend não tem rota de carrinho; o preço cobrado é
sempre recalculado em `POST /api/orders`.

### 4.4 Favoritos

`FavoritosService`: sem login, só `localStorage` (`caribes-gaming-favoritos`).
Com login, sincroniza com `/api/favorites`: ao entrar, sobe os favoritos locais e
traz os da conta (o cartão é montado a partir de `CATALOGO`); adicionar/remover
chamam `POST`/`DELETE` individuais. Ao sair, a cópia local é apagada.

### 4.5 Catálogo e produtos

A lista de jogos é `CATALOGO` (`src/app/core/models/jogo.ts`, ~426 appids). Dados
e preços vêm da Steam pelo proxy do backend (`/api/steam/*`), que já aplica as
regras do admin (`caribe_indisponivel` = fora de venda). A página genérica
`/produto/:slug` (`detalhe-jogo`) atende todos os jogos.

Avaliações: reais vêm de `/api/games/:appid/reviews` (uma por conta, autor = nome
da conta, login obrigatório para escrever). Os comentários de demonstração de
`features/produtos/comentarios.ts` aparecem marcados como "exemplo" e só entram na
média quando não há avaliações reais. Votos 👍/👎 continuam locais.

### 4.6 Checkout, perfil e admin

- `/checkout` (`authGuard`): pede nome, e-mail e CPF/CNPJ (validado). Cria o
  pedido em `POST /api/orders` com chave de idempotência. Lê o modo em
  `/api/health`:
  - `demo`: telas simuladas de PIX/boleto/cartão e depois `demo-pay`;
  - `mercadopago`: redireciona para `payment_url`; na volta
    (`?order=&payment_id=`) confere o pedido no backend.
  Ao pagar, mostra as chaves devolvidas pelo backend e esvazia o carrinho.
- `/perfil` (`authGuard`): nome de exibição e **Meus pedidos** com as chaves.
- `/admin` (`adminGuard`): abas resumo, pedidos (filtros, paginação, detalhe,
  ações com motivo, histórico), catálogo (regras), chaves (estoque/importação),
  usuários (role, paginado), avaliações (remover com motivo) e auditoria. Erros
  mostram o `x-request-id` para achar a linha no log.

## 5. Backend atual

### 5.1 Execução

O backend usa Express 5, TypeScript strict, Zod, CORS e firebase-admin.

```bash
cd backend
cp .env.example .env
npm install
npm run typecheck
npm run dev
```

Scripts:

```text
npm run dev            tsx watch src/server.ts
npm run build          tsc -p tsconfig.json
npm run start          node dist/server.js
npm run typecheck      tsc (código) + tsc -p tsconfig.test.json (testes)
npm run test           vitest run (Firestore em memória, Steam e Mercado Pago simulados)
npm run seed:products  grava as regras iniciais do catálogo
npm run set-admin      dá ou tira o acesso de admin de uma conta
npm run set-password   define a senha de uma conta (pede a senha no terminal)
```

`APP_MODE=integrated` exige `FIREBASE_*`. `PAYMENTS_MODE=mercadopago` exige
`MERCADOPAGO_ACCESS_TOKEN` e `MERCADOPAGO_WEBHOOK_SECRET`. `backend/.env` nunca
deve ser commitado.

### 5.2 Endpoints

Lista completa e fluxo do pedido em [backend/README.md](../backend/README.md).
Resumo do pedido:

- itens levam só `productId` (appid) e `quantity`; o preço vem da Steam (`cc=br`)
  com as regras do admin; jogo fora de venda ou sem preço → erro;
- id do pedido = hash de `uid + idempotencyKey` (repetir devolve o mesmo pedido);
- pago (demo-pay, webhook ou consulta na volta, sempre conferindo valor no
  Mercado Pago) → transação reserva chaves de `key_stock`; sem estoque, gera chave
  de demonstração (`demo_keys`) → e-mail pelo EmailJS;
- status nunca regride; tudo em transação; cada passo vai para `audit_logs`.

### 5.3 Erros e segurança

`error-handler.ts`:

- retorna códigos e mensagens controladas;
- não expõe stack trace ao cliente;
- registra erros não tratados no servidor.

O backend usa `helmet`, limita JSON a 100 KB, configura CORS a partir de
`CORS_ORIGINS` e aplica rate limit (API, criação de pedido, avaliações).

## 6. Firestore

Coleções usadas pelo backend:

```text
profiles      {uid} → role ('customer' | 'admin'), updated_at
products      {appid} → regra: steam_app_id, name, active, price_cents_override
favorites     {uid}_{productId} → user_id, product_id, created_at
orders        user_id, order_number, status, total_cents, payment_method,
              payment_mode, customer_*, items[{product_id, name, quantity,
              unit_price_cents, activation_keys, demo_keys}], mp_*, payment_url,
              paid_at, keys_assigned_at, email_sent_at, email_error, cancel_reason
key_stock     product_id, code, status ('available' | 'sold'), order_id
reviews       {appid}_{uid} → appid, user_id, author, rating, text, created_at
audit_logs    actor, action, target_type, target_id, reason, details, created_at
```

Usada pelo frontend: `carrinhos/{uid}`.

Status de pedido:
`pending | payment_pending | paid | failed | cancelled | completed`
(o backend nunca regride o status; atualizações usam transação).

Regras principais:

- preços em centavos;
- slug de produto único (checado em transação na criação pelo admin);
- consultas evitam índices compostos: filtram no Firestore e ordenam em memória
  (exceto `orders` ordenado por `created_at`);
- `firestore.rules` (publicado no projeto) libera ao cliente só o próprio
  `carrinhos/{uid}`, a leitura do próprio `profiles/{uid}` e a leitura de
  produtos ativos; o resto é exclusivo do
  backend, que usa o Admin SDK.

Para promover o primeiro admin, criar manualmente no console o documento
`profiles/{uid}` com `role: "admin"`.

## 7. Histórico das decisões

1. O handoff inicial descrevia uma arquitetura Supabase/backend, mas a
   inspeção encontrou o repositório real ainda baseado em Firebase/Firestore,
   sem `backend/` e sem migrations.
2. Foi escolhida migração total e incremental, mantendo primeiro um modo local
   funcional.
3. Foi criada a fundação Express com configuração validada por Zod e health
   check.
4. Foi criada a migration inicial de schema/RLS.
5. Foram criadas APIs atômicas de carrinho e favoritos.
6. A autenticação frontend foi migrada de Firebase para Supabase.
7. O facade do carrinho deixou de usar Firestore e passou a usar a API.
8. A configuração pública do projeto Supabase foi adicionada ao ambiente
   frontend.
9. Os commits criados foram:

```text
2e8fc4e feat: add supabase backend foundation
d55836b chore: ignore backend build artifacts
caa4199 chore: configure supabase frontend project
```

O primeiro commit incluiu artefatos gerados por engano; o commit seguinte os
removeu do índice e adicionou `backend/.gitignore`.

10. Em 2026-12-11 o Supabase foi removido de todo o projeto: o frontend já
    tinha voltado para Firebase Auth/Firestore, e o backend passou a usar
    firebase-admin (verificação de ID token + Firestore). As migrations SQL
    foram removidas; o catálogo do seed virou `backend/scripts/products.seed.json`.
11. Em 2026-12-14 o backend passou a ser o único servidor de API: o Mercado Pago
    do `src/server.ts` e o `server/mp-backend` legado foram removidos; Steam via
    proxy do backend; preço = Steam + regras do admin; entrega de chaves e e-mail
    no backend; avaliações e favoritos por conta; painel admin completo com
    auditoria; modo `PAYMENTS_MODE=demo` para apresentação.

## 8. Validações conhecidas

Backend: `npm run typecheck`, `npm test` (19 testes) e `npm run build` passam.
O primeiro `vitest run` logo depois de um build às vezes falha com
"Cannot read properties of undefined (reading 'config')"; rodar de novo passa.

Frontend: `npx tsc -p tsconfig.app.json --noEmit`, `ng build` e `npm test`
(`ng test`, 24 testes) passam. `ng build`/`ng test` exigem Node 24.15+; com um Node
mais antigo dá para rodar sem instalar nada:
`npx -p node@24.15 node node_modules/@angular/cli/bin/ng.js test --watch=false`.
O app não usa `zone.js`: estado mostrado na tela que muda depois de uma resposta
assíncrona precisa ser `signal` ou chamar `ChangeDetectorRef.markForCheck()`.
Mudanças no `backend/.env` só valem depois de reiniciar o backend.

## 9. Backlog recomendado

1. Atualizar o Node das máquinas de desenvolvimento para 24.15+.
2. Confirmar o deploy do backend na Vercel (serviço Express em `vercel.json`).
   No servidor do site (SSR), liberar o domínio público: `allowedHosts` em
   `angular.json` está vazio, então o SSR responde 400 para qualquer host até
   receber `NG_ALLOWED_HOSTS=seu-dominio.com` (variável de ambiente) ou o domínio
   na lista.
3. Mercado Pago real: credenciais de produção, webhook cadastrado e
   `BACKEND_PUBLIC_URL` público.
4. Importar chaves reais pelo painel antes de vender de verdade.
5. Votos 👍/👎 das avaliações ainda são só locais.

## 10. Checklist para o próximo agente

Antes de editar:

- verificar `git status`;
- não tocar nos diretórios não relacionados criados por ferramentas locais;
- ler este documento e os arquivos reais;
- não assumir que o handoff histórico representa o estado atual.

Ao alterar:

- fazer uma etapa funcional por vez;
- manter segredos fora do frontend e do Git;
- preservar validação explícita e mensagens de erro;
- atualizar este documento somente quando uma decisão/arquitetura mudar;
- executar build, typecheck e testes focados.

