import { getDb } from '../config/firebase.js';
import { getAuthenticatedUserId } from './auth.js';
import { HttpError } from './error-handler.js';
export async function requireAdmin(request, _response, next) {
    try {
        const userId = getAuthenticatedUserId(request);
        let role;
        try {
            const snapshot = await getDb().collection('profiles').doc(userId).get();
            role = snapshot.get('role');
        }
        catch {
            throw new HttpError(502, 'Não foi possível verificar a autorização.', 'admin_check_failed');
        }
        if (role !== 'admin') {
            throw new HttpError(403, 'Acesso administrativo obrigatório.', 'admin_required');
        }
        next();
    }
    catch (error) {
        next(error);
    }
}
