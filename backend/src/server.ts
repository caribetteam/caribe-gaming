import { app } from './app.js';
import { env } from './config/env.js';
import { logger } from './lib/logger.js';

process.on('unhandledRejection', (reason) => {
  logger.error('unhandled promise rejection', { error: reason });
});
process.on('uncaughtException', (error) => {
  logger.error('uncaught exception, shutting down', { error });
  process.exit(1);
});

app.listen(env.port, () => {
  logger.info('backend listening', {
    port: env.port,
    mode: env.appMode,
    firebase: env.firebaseConfigured,
    mercadoPago: Boolean(env.mercadoPagoAccessToken),
  });
});
