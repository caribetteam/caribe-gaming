# Caribe Gaming Backend

API Express em TypeScript. Concentra tudo o que não pode ficar no navegador: preço,
pedidos, pagamento, entrega de chaves, e-mail, avaliações, favoritos, painel admin,
logs e auditoria. Dados no Firestore e login pelo Firebase Auth (projeto
`caribe-gaming-58e09`), via `firebase-admin`.

## Desenvolvimento local

```bash
cp .env.example .env   # preencha FIREBASE_CLIENT_EMAIL e FIREBASE_PRIVATE_KEY
npm install
npm run dev            # http://localhost:3000
```

Verificação: `npm run typecheck`, `npm test`, `npm run build`.

Variáveis principais (ver `.env.example`):

| Variável | Para quê |
| --- | --- |
| `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` | Conta de serviço do Firebase. Obrigatórias com `APP_MODE=integrated`. |
| `PAYMENTS_MODE` | `demo` (padrão, pagamento simulado) ou `mercadopago` (cobrança real). |
| `MERCADOPAGO_ACCESS_TOKEN` | Obrigatório com `PAYMENTS_MODE=mercadopago`. **Só conta de teste:** token `TEST-...` ou de um usuário de teste (`APP_USR-...` com tag `test_user`); com token de conta real o backend recusa criar o pagamento. |
| `MERCADOPAGO_WEBHOOK_SECRET` | Obrigatório quando `BACKEND_PUBLIC_URL` estiver preenchida (o webhook não chega em localhost). |
| `MERCADOPAGO_TEST_PAYER_EMAIL` | Modo teste: e-mail do comprador de teste. Toda preferência sai com ele no lugar do e-mail/CPF do cliente (o Mercado Pago recusa contas reais com credenciais de teste). As chaves continuam indo para o e-mail real do cliente. |
| `PUBLIC_APP_URL` | Endereço do site (volta do Mercado Pago). |
| `BACKEND_PUBLIC_URL` | URL pública do backend; sem ela o Mercado Pago não recebe `notification_url`. |
| `EMAILJS_*` | E-mail com as chaves. Sem elas o pedido funciona, só não envia e-mail. |
| `CORS_ORIGINS` | Origens liberadas (separadas por vírgula). |
| `LOG_LEVEL`, `LOG_DIR`, `LOG_TO_FILE` | Logs (ver abaixo). |

## Rotas

Todas sob `/api`. Rotas com 🔒 exigem `Authorization: Bearer <ID token do Firebase>`;
🛡️ exigem também `profiles/{uid}.role = "admin"`.

| Rota | Descrição |
| --- | --- |
| `GET /health` e `GET /api/health` | Situação e modo de pagamento (`payments`). |
| `GET /steam/appdetails`, `/steam/appreviews/:appid`, `/steam/browse` | Proxy da Steam com cache. Aplica as regras do catálogo: jogo fora de venda vem sem preço e com `caribe_indisponivel`; preço próprio substitui o da Steam. |
| 🔒 `POST /orders` | Cria o pedido. Itens só com `productId` e `quantity`: o preço vem da Steam/regras, nunca do cliente. `idempotencyKey` repetida devolve o mesmo pedido. |
| 🔒 `GET /orders`, `GET /orders/:id?payment_id=` | Meus pedidos / um pedido (com `payment_id`, confere no Mercado Pago antes). Chaves só aparecem depois de pago. |
| 🔒 `POST /orders/:id/demo-pay` | Só com `PAYMENTS_MODE=demo`: marca como pago e entrega as chaves. |
| `POST /webhooks/mercado-pago` | Webhook com assinatura `x-signature` validada. |
| `GET /games/:appid/reviews`, 🔒 `PUT`/`DELETE /games/:appid/reviews/mine` | Avaliações (uma por conta em cada jogo; autor vem da conta). |
| 🔒 `GET`/`POST /favorites`, `DELETE /favorites/:productId` | Favoritos da conta. |
| 🛡️ `/admin/...` | Resumo, pedidos (+ ações), regras do catálogo, chaves, usuários, avaliações e auditoria. |

Limites: 300 req/min por IP na API, 20 pedidos a cada 10 min por usuário e 10
avaliações a cada 10 min.

## Fluxo do pedido

1. `POST /api/orders` busca o preço de cada jogo (`cc=br` na Steam, em BRL) e aplica
   as regras do painel (`products/{appid}`: `active=false` bloqueia a venda,
   `price_cents_override` fixa o preço).
2. Conforme o modo:
   - pedido de valor zero → pago na hora;
   - `demo` → `payment_pending`; o site simula o pagamento e chama `demo-pay`;
   - `mercadopago` → cria a preferência do Checkout Pro e devolve `payment_url`.
     O cliente volta em `PUBLIC_APP_URL/checkout?status=...&order=<id>&payment_id=<id>`.
     O status muda pelo webhook ou pela consulta na volta; nos dois casos o backend
     lê o pagamento na API do Mercado Pago e confere o valor com o total do pedido.
3. Pago → **entrega**: reserva chaves reais da coleção `key_stock`
   (`status: available` → `sold`) numa transação. Se faltar estoque, gera chaves de
   demonstração para o restante e anota quantas foram (`demo_keys`).
4. Envia o e-mail com as chaves pela API REST do EmailJS. Falhas ficam em
   `email_error` e podem ser reenviadas pelo painel.

No painel do Mercado Pago, cadastre o webhook em *Suas integrações → Webhooks* com o
evento **Pagamentos**, na URL `BACKEND_PUBLIC_URL/api/webhooks/mercado-pago`, e copie a
assinatura secreta para `MERCADOPAGO_WEBHOOK_SECRET`.

No EmailJS, em *Account → Security → API Settings*, escolha **Server-side** e salve.
Copie a *Private Key* (em *Account → General → API keys*) para `EMAILJS_PRIVATE_KEY`:
nesse modo, envio sem ela é recusado.

Mudanças no `.env` só valem depois de reiniciar o backend (o `npm run dev` recarrega
com mudanças no código, não no `.env`).

## Painel admin

- Ações em pedidos: cancelar e marcar como pago exigem motivo; também concluir,
  reenviar e-mail e conferir no Mercado Pago.
- Regras do catálogo: o documento `products/{appid}` é uma regra sobre um jogo da
  Steam, não um cadastro de produto.
- Chaves: importação em lote (`POST /api/admin/keys`, até 500, repetidas ignoradas).
- Usuários: dar/tirar admin (ninguém tira o próprio acesso).
- Toda ação de admin e todo pagamento geram um registro em `audit_logs` (quem, o quê,
  motivo, antes/depois).

## Logs

- Console: `hora NÍVEL mensagem {contexto}`.
- Arquivo: `logs/backend-AAAA-MM-DD.log`, um JSON por linha (fora do git).
- Cada requisição recebe um `x-request-id` (devolvido no header e presente em todas
  as linhas dela). O painel mostra esse código junto das mensagens de erro.
- Tokens, segredos, senhas e CPF/CNPJ são mascarados (`[REDACTED]`).
- `LOG_LEVEL` (`debug`, `info`, `warn`, `error`; padrão `info`), `LOG_DIR` (padrão
  `logs`) e `LOG_TO_FILE=false` para desligar o arquivo.

## Scripts

- `npm run seed:products`: grava as regras iniciais de `scripts/products.seed.json`.
- `npm run set-admin -- <email-ou-uid> [admin|customer]`: dá ou tira o acesso de admin. Grava
  `profiles/{uid}.role` e o custom claim `role` do token, que o site usa para mostrar o painel.
  A pessoa precisa sair e entrar de novo no site.
- `npm run set-password -- <email-ou-uid>`: define ou troca a senha de uma conta (a senha é
  digitada no terminal, sem aparecer). Uma conta que só entrava pelo Google passa a entrar
  também com e-mail e senha. Antes, ative o provedor *E-mail/senha* no Firebase
  (Authentication → Método de login).
