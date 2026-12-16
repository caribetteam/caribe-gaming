import { getDb } from '../config/firebase.js';
import { nowIso } from '../config/firestore-utils.js';
import { logger, type Logger } from './logger.js';

export interface AuditEntry {
  /** uid de quem fez, ou 'system' / 'mercadopago' para eventos automáticos. */
  actor: string;
  action: string;
  target_type: 'order' | 'product' | 'user' | 'review' | 'key_stock';
  target_id: string;
  reason?: string | undefined;
  details?: Record<string, unknown> | undefined;
}

/**
 * Registra a ação no log e na coleção `audit_logs` (visível no painel admin).
 * Falha ao gravar não derruba a operação principal: só fica registrada no log.
 */
export async function recordAudit(entry: AuditEntry, log: Logger = logger): Promise<void> {
  const record = { ...entry, created_at: nowIso() };
  log.info(`audit: ${entry.action}`, {
    actor: entry.actor,
    target: `${entry.target_type}/${entry.target_id}`,
    reason: entry.reason,
    details: entry.details,
  });
  try {
    await getDb().collection('audit_logs').add(JSON.parse(JSON.stringify(record)));
  } catch (error) {
    log.error('audit persist failed', { action: entry.action, error });
  }
}
