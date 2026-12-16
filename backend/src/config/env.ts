import 'dotenv/config';
import { z } from 'zod';

const optionalSecret = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().min(1).optional(),
);

const optionalUrl = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().url().optional(),
);

const envSchema = z.object({
  APP_MODE: z.enum(['local', 'integrated']).default('local'),
  PORT: z.coerce.number().int().positive().default(3000),
  CORS_ORIGINS: z.string().default('http://localhost:4200'),
  FIREBASE_PROJECT_ID: optionalSecret,
  FIREBASE_CLIENT_EMAIL: optionalSecret,
  FIREBASE_PRIVATE_KEY: optionalSecret,
  // demo: pagamento simulado (só para apresentação/testes); mercadopago: cobrança real
  PAYMENTS_MODE: z.enum(['demo', 'mercadopago']).default('demo'),
  MERCADOPAGO_API_URL: z.string().url().default('https://api.mercadopago.com'),
  MERCADOPAGO_ACCESS_TOKEN: optionalSecret,
  // Public Key da mesma aplicação: vai para o site, que a usa para tokenizar o cartão.
  MERCADOPAGO_PUBLIC_KEY: optionalSecret,
  MERCADOPAGO_WEBHOOK_SECRET: optionalSecret,
  // Comprador de teste enviado em todo pagamento (ex.: test_user_123@testuser.com), no lugar do
  // e-mail/CPF do cliente. O Mercado Pago recusa misturar conta de teste com dados reais.
  MERCADOPAGO_TEST_PAYER_EMAIL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().email().optional(),
  ),
  // Pagamento simulado (/demo-pay e o botão "simular" do Pix/boleto de teste): entrega chaves
  // sem dinheiro de verdade. Padrão: ligado em desenvolvimento, DESLIGADO em produção
  // (NODE_ENV=production ou Vercel). Para uma apresentação em produção, ligue explicitamente.
  ALLOW_SIMULATED_PAYMENTS: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.enum(['true', 'false']).optional(),
  ),
  // URL pública desta API, usada como notification_url do webhook (opcional em localhost).
  BACKEND_PUBLIC_URL: optionalUrl,
  // URL pública do site, para onde o Mercado Pago devolve o cliente.
  PUBLIC_APP_URL: z.string().url().default('http://localhost:4200'),
  // E-mail com as chaves, enviado pelo backend (API REST do EmailJS)
  EMAILJS_SERVICE_ID: optionalSecret,
  EMAILJS_TEMPLATE_ID: optionalSecret,
  EMAILJS_PUBLIC_KEY: optionalSecret,
  EMAILJS_PRIVATE_KEY: optionalSecret,
  // Modelo do e-mail "o jogo voltou ao estoque" (sem ele, os avisos ficam guardados e não saem)
  EMAILJS_STOCK_TEMPLATE_ID: optionalSecret,
  RAWG_API_KEY: optionalSecret,
  RAWG_API_URL: z.string().url().default('https://api.rawg.io/api'),
});

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  throw new Error(`Invalid environment configuration: ${parsedEnv.error.message}`);
}

const values = parsedEnv.data;

const required: string[] = [];
if (values.APP_MODE === 'integrated') {
  required.push('FIREBASE_PROJECT_ID', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY');
}
if (values.PAYMENTS_MODE === 'mercadopago') {
  required.push('MERCADOPAGO_ACCESS_TOKEN', 'MERCADOPAGO_PUBLIC_KEY');
  // O webhook só é chamado com URL pública; em localhost ele não chega, e a volta do
  // Mercado Pago confere o pagamento. Sem o segredo, a rota do webhook responde 503.
  if (values.BACKEND_PUBLIC_URL) {
    required.push('MERCADOPAGO_WEBHOOK_SECRET');
  }
}
const missing = required.filter((key) => !values[key as keyof typeof values]);
if (missing.length > 0) {
  throw new Error(`Missing required configuration: ${missing.join(', ')}`);
}

const isProduction = process.env['NODE_ENV'] === 'production' || Boolean(process.env['VERCEL']);

export const env = {
  appMode: values.APP_MODE,
  port: values.PORT,
  corsOrigins: values.CORS_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  firebaseConfigured: Boolean(
    values.FIREBASE_PROJECT_ID && values.FIREBASE_CLIENT_EMAIL && values.FIREBASE_PRIVATE_KEY,
  ),
  firebaseProjectId: values.FIREBASE_PROJECT_ID,
  firebaseClientEmail: values.FIREBASE_CLIENT_EMAIL,
  // .env files usually store the PEM key with escaped newlines.
  firebasePrivateKey: values.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
  paymentsMode: values.PAYMENTS_MODE,
  /** Pode confirmar pagamento sem dinheiro (demo-pay / simular Pix e boleto de teste)? */
  simulatedPayments: values.ALLOW_SIMULATED_PAYMENTS
    ? values.ALLOW_SIMULATED_PAYMENTS === 'true'
    : !isProduction,
  mercadoPagoApiUrl: values.MERCADOPAGO_API_URL,
  mercadoPagoAccessToken: values.MERCADOPAGO_ACCESS_TOKEN,
  mercadoPagoPublicKey: values.MERCADOPAGO_PUBLIC_KEY,
  mercadoPagoWebhookSecret: values.MERCADOPAGO_WEBHOOK_SECRET,
  mercadoPagoTestPayerEmail: values.MERCADOPAGO_TEST_PAYER_EMAIL,
  backendPublicUrl: values.BACKEND_PUBLIC_URL?.replace(/\/$/, ''),
  publicAppUrl: values.PUBLIC_APP_URL.replace(/\/$/, ''),
  emailjs: {
    serviceId: values.EMAILJS_SERVICE_ID,
    templateId: values.EMAILJS_TEMPLATE_ID,
    publicKey: values.EMAILJS_PUBLIC_KEY,
    privateKey: values.EMAILJS_PRIVATE_KEY,
    stockTemplateId: values.EMAILJS_STOCK_TEMPLATE_ID,
  },
  rawgApiKey: values.RAWG_API_KEY,
  rawgApiUrl: values.RAWG_API_URL,
} as const;
