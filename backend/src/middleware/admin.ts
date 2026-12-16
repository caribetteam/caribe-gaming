
import type { NextFunction, Request, Response } from 'express';
import { getDb } from '../config/firebase.js';
import { getAuthenticatedUserId } from './auth.js';
import { HttpError } from './error-handler.js';

export async function requireAdmin(
  request: Request,
  _response: Response,
  next: NextFunction
) {
  try {
    const userId = getAuthenticatedUserId(request);
    let role: unknown;

    try {
      const snapshot = await getDb()
        .collection('profiles')
        .doc(userId)
        .get();

      role = snapshot.get('role');

    } catch (error) {
      request.log.error(
        `Falha ao consultar perfil do administrador no Firestore (userId: ${userId}): ${error instanceof Error ? error.message : String(error)}`
      );

      throw new HttpError(
        502,
        'Não foi possível verificar a autorização.',
        'admin_check_failed'
      );
    }

    if (role !== 'admin') {
      request.log.warn('admin access denied', {
        userId,
        path: request.originalUrl.split('?')[0]
      });

      throw new HttpError(
        403,
        'Acesso administrativo obrigatório.',
        'admin_required'
      );
    }

    next();

  } catch (error) {
    next(error);
  }
}
