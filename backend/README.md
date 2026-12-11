# Caribe Gaming Backend

API Express em TypeScript para centralizar regras de negócio e integrações.

## Desenvolvimento local

```bash
cp .env.example .env
npm install
npm run typecheck
npm run dev
```

O modo padrão é `APP_MODE=local`. Nesse modo a API inicia sem Asaas ou RAWG
configurados. Login e dados funcionam sempre que as variáveis `FIREBASE_*`
estiverem preenchidas (projeto `caribe-gaming-58e09`). O modo `integrated`
também exige as credenciais do Asaas e libera pagamentos.

Catálogo inicial no Firestore: `npm run seed:products`.

Endpoint de verificação:

```text
GET http://localhost:3000/health
```
