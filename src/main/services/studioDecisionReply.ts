import type { SqliteDatabase } from '../sqliteTypes';
import type { StudioDecisionQueueItem } from '../studioDecisionQueueStore';

type PresentedDecision = Pick<StudioDecisionQueueItem, 'id' | 'presentedSessionId' | 'presentedAt' | 'twinMetabotId'>;

// Display feedback only. A submission receipt acknowledges transport, never
// consent. Only the native ruling transaction can close a decision.
export function decisionReplyState(db: SqliteDatabase, item: PresentedDecision): 'processing' | 'unresolved' | undefined {
  const since = Date.parse(item.presentedAt ?? '');
  if (!item.presentedSessionId || !item.id || !Number.isFinite(since)) return;
  const row = db.exec(`SELECT m.content, m.metadata, s.status, m.created_at,
      s.last_turn_completed_at_ms, s.last_turn_failed_at_ms
    FROM cowork_sessions s JOIN cowork_messages m ON m.session_id=s.id
    WHERE s.id=? AND s.session_type='browser' AND s.metabot_id=? AND s.auto_origin IS NULL
      AND s.archived_at IS NULL AND m.type='user' AND m.created_at>?
    ORDER BY m.created_at DESC, m.sequence DESC, m.rowid DESC LIMIT 1`,
  [item.presentedSessionId, item.twinMetabotId, since])[0]?.values[0];
  if (!row) return;
  const [content, metadata, status, submitted, completed, failed] = row;
  let meta;
  try { meta = JSON.parse(String(metadata)); } catch { return; }
  if (typeof meta?.submissionId !== 'string' || !meta.submissionId.trim()
      || !['continue', 'steer'].includes(meta.submissionMode)
      || meta.sourceChannel || meta.isDelegationInternal || (meta.origin && meta.origin !== 'user')) return;

  // Match the leading composer quote only. Neither a quoted card with no
  // answer nor a mention in a different conversation links to this turn.
  const [quote, ...body] = String(content).split(/\r?\n\r?\n/);
  const lines = quote.split(/\r?\n/);
  if (!body.join('').trim() || !lines.every(line => line.startsWith('>'))) return;
  const ids = lines.map(line => line.slice(1).trim()).filter(line => line.startsWith('[decision:'));
  if (!ids.length || ids.some(id => id !== '[decision:' + item.id + ']')) return;
  return status === 'running' && meta.submissionResult !== 'failed'
    && Math.max(Number(completed), Number(failed)) < Number(submitted) ? 'processing' : 'unresolved';
}
