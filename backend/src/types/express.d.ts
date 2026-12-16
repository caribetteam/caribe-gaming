import type { Logger } from '../lib/logger.js';

declare global {
  namespace Express {
    interface Request {
      userId?: string;
      requestId?: string;
      log: Logger;
    }
  }
}

export {};
