import { Router } from 'express';
import { z } from 'zod';
import { getAdminAuth, getDb } from '../config/firebase.js';
import { nowIso, runTransaction } from '../config/firestore-utils.js';
import { getAuthenticatedUserId, requireAuth } from '../middleware/auth.js';
import { HttpError } from '../middleware/error-handler.js';
import { reviewLimiter } from '../middleware/rate-limit.js';

/**
 * Avaliações dos jogos (coleção `reviews`, uma por usuário por jogo: id `{appid}_{uid}`).
 * Leitura pública; escrita só logado; moderação no painel admin.
 */

export interface ReviewDoc {
  appid: string;
  user_id: string;
  author: string;
  rating: number;
  text: string;
  created_at: string;
  updated_at: string;
}

const appidSchema = z.string().regex(/^\d{1,10}$/);
const reviewSchema = z.object({
  rating: z.number().int().min(1).max(5),
  text: z.string().trim().min(3).max(1000),
});

export function toPublicReview(id: string, review: ReviewDoc) {
  return {
    id,
    appid: review.appid,
    author: review.author,
    rating: review.rating,
    text: review.text,
    created_at: review.created_at,
    updated_at: review.updated_at,
  };
}

export const reviewsRouter = Router();

reviewsRouter.get('/games/:appid/reviews', async (request, response, next) => {
  try {
    const appid = appidSchema.parse(request.params['appid']);
    const snapshot = await getDb().collection('reviews').where('appid', '==', appid).get();
    const reviews = snapshot.docs
      .map((doc) => toPublicReview(doc.id, doc.data() as ReviewDoc))
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, 100);
    const average = reviews.length
      ? Math.round((reviews.reduce((sum, review) => sum + review.rating, 0) / reviews.length) * 10) / 10
      : null;
    response.set('Cache-Control', 'no-store').json({ reviews, average, total: reviews.length });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Jogo inválido.', 'invalid_appid') : error);
  }
});

/** Cria ou edita a avaliação do usuário logado para o jogo. */
reviewsRouter.put('/games/:appid/reviews/mine', requireAuth, reviewLimiter, async (request, response, next) => {
  try {
    const appid = appidSchema.parse(request.params['appid']);
    const input = reviewSchema.parse(request.body);
    const userId = getAuthenticatedUserId(request);
    const user = await getAdminAuth().getUser(userId);
    const author = user.displayName?.trim() || user.email?.split('@')[0] || 'Jogador';

    const ref = getDb().collection('reviews').doc(`${appid}_${userId}`);
    const now = nowIso();
    const review = await runTransaction(async (transaction) => {
      const existing = await transaction.get(ref);
      const data: ReviewDoc = {
        appid,
        user_id: userId,
        author,
        rating: input.rating,
        text: input.text,
        created_at: existing.exists ? String(existing.get('created_at')) : now,
        updated_at: now,
      };
      transaction.set(ref, data);
      return data;
    });

    request.log.info('review saved', { appid, rating: input.rating });
    response.json({ review: toPublicReview(ref.id, review) });
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Avaliação inválida.', 'invalid_review') : error);
  }
});

reviewsRouter.delete('/games/:appid/reviews/mine', requireAuth, async (request, response, next) => {
  try {
    const appid = appidSchema.parse(request.params['appid']);
    const userId = getAuthenticatedUserId(request);
    await getDb().collection('reviews').doc(`${appid}_${userId}`).delete();
    request.log.info('review deleted by author', { appid });
    response.status(204).send();
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Jogo inválido.', 'invalid_appid') : error);
  }
});
