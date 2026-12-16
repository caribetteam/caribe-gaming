import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { env } from './config/env.js';
import { errorHandler } from './middleware/error-handler.js';
import { apiLimiter } from './middleware/rate-limit.js';
import { requestLogger } from './middleware/request-logger.js';
import { adminRouter } from './routes/admin.js';
import { favoritesRouter } from './routes/favorites.js';
import { healthRouter } from './routes/health.js';
import { ordersRouter } from './routes/orders.js';
import { productsRouter } from './routes/products.js';
import { stockRouter } from './routes/stock.js';
import { storefrontRouter } from './routes/storefront.js';
import { rawgRouter } from './routes/rawg.js';
import { reviewsRouter } from './routes/reviews.js';
import { steamRouter } from './routes/steam.js';
import { webhooksRouter } from './routes/webhooks.js';

export const app = express();

app.disable('x-powered-by');
// Atrás do proxy do site (SSR) / do proxy de desenvolvimento: confia só em proxies locais.
// Na Vercel o IP real do visitante vem no x-forwarded-for (a Vercel sobrescreve esse header).
// Sem isso, o rate limit trataria todos os visitantes como um só IP.
app.set('trust proxy', process.env['VERCEL'] ? true : 'loopback');
app.use(requestLogger);
// API JSON: sem HTML, então a CSP mais restrita possível.
app.use(
  helmet({
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  }),
);
app.use(
  cors({
    origin: env.corsOrigins,
    credentials: true,
    exposedHeaders: ['x-request-id'],
  }),
);
app.use(express.json({ limit: '100kb' }));
app.use(healthRouter);
// Também em /api/health: o front (proxy /api) lê daqui o modo de pagamento.
app.use('/api', healthRouter);
app.use('/api', apiLimiter);
app.use('/api', storefrontRouter);
app.use('/api', steamRouter);
app.use('/api', productsRouter);
app.use('/api', stockRouter);
app.use('/api', ordersRouter);
app.use('/api', webhooksRouter);
app.use('/api', adminRouter);
app.use('/api', rawgRouter);
app.use('/api', reviewsRouter);
app.use('/api', favoritesRouter);
app.use('/api', (_request, response) => {
  response.status(404).json({
    error: {
      code: 'route_not_found',
      message: 'Rota não encontrada.',
    },
  });
});
app.use(errorHandler);

// A Vercel usa src/app.ts como função: precisa do app como export default.
export default app;
