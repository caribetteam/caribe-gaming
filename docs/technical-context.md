# Caribe Gaming — contexto técnico

Documento de referência para agentes e colaboradores. Descreve o estado real
do repositório em 2026-12-11. O Supabase foi removido do projeto: autenticação
e dados usam Firebase (Auth + Firestore) no frontend e Firebase Admin no backend.

## 1. Resumo executivo

O Caribe Gaming é uma aplicação de e-commerce demonstrativa de jogos digitais.
O frontend é Angular standalone com SSR/prerendering. O backend é uma API
Express/TypeScript recém-criada para centralizar autenticação de negócio,
carrinho, favoritos, catálogo administrativo, pedidos e integrações externas.

Arquitetura:

```text
Angular standalone + SSR
        ↓  (Firebase ID token no header Authorization)
Express + TypeScript
        ↓
Firebase Auth + Firestore (via firebase-admin)
        ↓
Mercado Pago (Checkout Pro) / RAWG / Steam
```

Estado atual:

```text
Frontend → Firebase Auth
Frontend → Firestore (carrinho em carrinhos/{uid})
Frontend → Backend → Firestore (admin, pedidos)
Frontend → localStorage (favoritos)
Frontend → fixtures locais / Steam (catálogo)
```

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
- Componentes antigos de produto podem permanecer por compatibilidade, mas não
  devem receber novas regras enquanto o detalhe genérico não for validado.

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
    config/
    middleware/
    routes/
    types/
  scripts/        (seed do Firestore)
docs/
```

Arquivos principais:

- `src/app/app.config.ts`: configuração standalone; fornece router, hydration
  e `HttpClient`.
- `src/app/app.routes.ts`: rotas públicas, checkout/perfil protegidos e admin.
- `src/app/core/services/auth.ts`: autenticação Firebase.
- `src/app/core/facades/carrinho.facade.ts`: estado local do carrinho e
  sincronização com o Firestore (`carrinhos/{uid}`).
- `src/app/core/services/favoritos.service.ts`: ainda baseado em
  `localStorage`.
- `src/app/core/services/produtos.service.ts`: catálogo temporário estático.
- `backend/src/config/env.ts`: validação de ambiente e modos `local`/`integrated`.
- `backend/src/config/firebase.ts`: Firebase Admin (Auth + Firestore) no
  backend, inicializado apenas quando configurado.
- `backend/src/middleware/auth.ts`: validação do Firebase ID token
  (`verifyIdToken`).
- `backend/src/middleware/admin.ts`: exige `profiles/{uid}.role === 'admin'`.
- `backend/src/services/order.ts`: cria e grava pedidos (`orders`) com preço
  calculado no servidor e preferência no Mercado Pago; concilia pagamentos.
- `backend/src/services/mercadopago.ts`: cliente da API do Mercado Pago e
  validação da assinatura do webhook.
- `backend/src/lib/logger.ts` e `middleware/request-logger.ts`: logs estruturados
  (console + `logs/backend-AAAA-MM-DD.log`), ver `backend/README.md`.
- `backend/src/routes/favorites.ts`: API de favoritos (coleção `favorites`).
- `backend/scripts/seed-products.ts`: popula `products` com o catálogo inicial.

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

`FavoritosService` ainda usa somente:

```text
localStorage → caribes-gaming-favoritos
```

Os endpoints backend já existem, mas o serviço frontend ainda não os consome.
A migração deve preservar a UX atual e sincronizar por usuário após login,
preferencialmente com operações individuais:

```text
GET    /api/favorites
POST   /api/favorites
DELETE /api/favorites/:productId
```

### 4.5 Catálogo e produtos

`ProdutosService` mantém aproximadamente 20 jogos em fixture local, com preços
formatados como strings em reais, Steam App IDs, slugs, categorias e imagens.
Esse catálogo não é fonte confiável para cobrança.

Existem componentes antigos específicos por jogo e uma estrutura de detalhe
genérico planejada/introduzida parcialmente. Não duplicar regras de produto nos
componentes antigos.

### 4.6 Checkout e admin

Rotas existentes:

- `/checkout`: protegido por `authGuard`;
- `/perfil`: protegido por `authGuard`;
- `/admin`: protegido por `adminGuard`.

O checkout ainda precisa ser alinhado completamente à API de pedidos,
idempotência, validação server-side e status de pagamento.

O painel administrativo consome `/api/admin/*`. O role é resolvido pelo
backend a partir de `profiles/{uid}`, nunca por e-mail hardcoded.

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
npm run dev       tsx watch src/server.ts
npm run build     tsc -p tsconfig.json
npm run start     node dist/server.js
npm run typecheck tsc -p tsconfig.json --noEmit
npm run test      vitest run
npm run seed:products  grava o catálogo inicial no Firestore
```

`APP_MODE=local` é o padrão e permite iniciar sem credenciais externas.
`APP_MODE=integrated` exige:

```text
FIREBASE_PROJECT_ID
FIREBASE_CLIENT_EMAIL
FIREBASE_PRIVATE_KEY   (da service account; "\n" escapado é aceito)
MERCADOPAGO_ACCESS_TOKEN
MERCADOPAGO_WEBHOOK_SECRET
```

`backend/.env` nunca deve ser commitado.

### 5.2 Endpoints implementados

```text
GET    /health

GET    /api/favorites
POST   /api/favorites
DELETE /api/favorites/:productId

GET    /api/products
GET    /api/products/:slug
POST   /api/orders
GET    /api/orders/:id[?payment_id=]
POST   /api/webhooks/mercado-pago
/api/admin/*   (summary, products, orders, users)
```

Rotas protegidas exigem:

```http
Authorization: Bearer <firebase-id-token>
```

O middleware valida com `getAuth().verifyIdToken(token)`. Sem token, a resposta é
`401 authentication_required`; token inválido resulta em `401 invalid_token`.

`POST /api/orders`:

- `productId` pode ser o id do documento em `products` ou o Steam App ID;
- o total vem de `products.price_cents`, nunca do cliente;
- o pedido é gravado como `pending`, depois vira `payment_pending` com a
  preferência do Mercado Pago e o `payment_url` (ou `failed` se ela falhar);
- o id do pedido deriva de `uid + idempotencyKey`: repetir o POST devolve o
  mesmo pedido sem nova cobrança;
- o webhook do Mercado Pago (ou `GET /api/orders/:id?payment_id=`) consulta o
  pagamento na API, acha o pedido pelo `external_reference` (= id do pedido),
  confere o valor e avança o status; o `mp_payment_id` é gravado no pedido.

`quantity` é inteiro positivo com máximo 99. Payloads inválidos retornam erro
controlado por Zod. O backend não deve retornar sucesso falso em falhas de
integração.

### 5.3 Erros e segurança

`error-handler.ts`:

- retorna códigos e mensagens controladas;
- não expõe stack trace ao cliente;
- registra erros não tratados no servidor.

O backend desabilita `x-powered-by`, limita JSON a 100 KB e configura CORS a
partir de `CORS_ORIGINS`.

## 6. Firestore

Coleções usadas pelo backend:

```text
profiles      {uid} → role ('customer' | 'admin'), updated_at
products      slug, name, price_cents, currency, active, steam_app_id, ...
favorites     {uid}_{productId} → user_id, product_id, created_at
orders        user_id, order_number, status, total_cents, payment_method,
              items[{product_id, quantity, unit_price_cents, activation_keys}],
              payment_provider, mp_preference_id, mp_payment_id,
              mp_payment_status, payment_url, idempotency_key, paid_at, ...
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

## 8. Validações conhecidas

Passaram após a migração:

```bash
npm run build
cd backend && npm run typecheck
cd backend && npm run build
git diff --check
```

O endpoint local `/health` respondeu com `status: "ok"` e `mode: "local"`.
`GET /api/cart` sem token respondeu `401`.

A suíte completa do Vitest possui falhas legadas, principalmente testes que
assumem a configuração Firebase anterior, templates/seletores antigos e
dependência de artefatos `dist`. Um teste focado do carrinho falha porque não
encontra o seletor `.btn-acao.btn-principal`; isso é uma pendência de teste/UI,
não uma validação de integração com o banco.

Não declarar a suíte estável até corrigir os testes e remover dependências
legadas.

## 9. Backlog recomendado

### Prioridade alta

1. Corrigir testes legados do frontend.
2. Garantir que o catálogo do frontend use os ids de `products` no Firestore.
3. Migrar `FavoritosService` para a API por usuário.
5. Implementar catálogo backend/repository em vez de depender só de fixtures.

### Pedidos e pagamentos

1. Revelar as chaves de ativação ao cliente só depois de `paid`.
2. Persistir o histórico de eventos de pagamento.

### Integrações futuras

- RAWG deve ser acessado somente pelo backend.
- Steam deve ser tratado como fonte/adapter de catálogo, não como fonte de
  preço confiável sem validação.
- Adicionar retries, timeout, circuit breaker e logs estruturados para serviços
  externos.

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

