# Caribe Gaming Backend

API Express em TypeScript para centralizar regras de negócio e integrações.

## Desenvolvimento local

```bash
cp .env.example .env
npm install
npm run typecheck
npm run dev
```

O modo padrão é `APP_MODE=local`. Nesse modo a API inicia sem Mercado Pago ou
RAWG configurados. Login e dados funcionam sempre que as variáveis `FIREBASE_*`
estiverem preenchidas (projeto `caribe-gaming-58e09`). O modo `integrated`
também exige `MERCADOPAGO_ACCESS_TOKEN` e `MERCADOPAGO_WEBHOOK_SECRET` e libera
pagamentos.

Catálogo inicial no Firestore: `npm run seed:products`.

## Pagamentos (Mercado Pago — Checkout Pro)

1. `POST /api/orders` calcula o total a partir de `products`, grava o pedido e
   cria uma preferência no Mercado Pago. A resposta traz `payment_url`: o site
   redireciona o cliente para lá. Credenciais `TEST-...` usam o checkout sandbox.
2. O Mercado Pago devolve o cliente para
   `PUBLIC_APP_URL/checkout?status=...&order=<id>&payment_id=<id>`.
3. O status do pedido muda de duas formas (as duas consultam o pagamento direto
   na API do Mercado Pago e conferem o valor pago com o total do pedido):
   - webhook `POST /api/webhooks/mercado-pago` (assinatura `x-signature`
     validada com `MERCADOPAGO_WEBHOOK_SECRET`). Só é chamado se
     `BACKEND_PUBLIC_URL` for uma URL pública;
   - `GET /api/orders/:id?payment_id=<id>`, chamado pelo site na volta (é o que
     funciona em localhost).

No painel do Mercado Pago, cadastre o webhook em *Suas integrações → Webhooks*
com o evento **Pagamentos** e copie a assinatura secreta para
`MERCADOPAGO_WEBHOOK_SECRET`.

## Logs

- Console: `hora NÍVEL mensagem {contexto}`.
- Arquivo: `logs/backend-AAAA-MM-DD.log`, um JSON por linha (fora do git).
- Cada requisição recebe um `x-request-id` (devolvido no header e presente em
  todas as linhas dela) e gera uma linha `request` com método, rota, status,
  duração e usuário.
- Também são registrados: pedidos (criação, repetição idempotente, falhas),
  chamadas ao Mercado Pago e à RAWG, webhooks (recebidos, assinatura inválida,
  mudança de status, valor divergente), tokens inválidos, acesso admin negado e
  auditoria das ações de admin (produtos, status de pedido, roles).
- Tokens, segredos, senhas e CPF/CNPJ são mascarados (`[REDACTED]`).
- Variáveis: `LOG_LEVEL` (`debug`, `info`, `warn`, `error`; padrão `info`),
  `LOG_DIR` (padrão `logs`) e `LOG_TO_FILE=false` para desligar o arquivo.

Endpoint de verificação:

```text
GET http://localhost:3000/health
```
