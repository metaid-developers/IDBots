import fs from 'node:fs';
import path from 'node:path';
import type { SqliteDatabase } from '../sqliteTypes';
import { localFilesystemPathFromArtifactRef } from '../libs/localPreviewUri';

const MAX_HTML = 256 * 1024;
const local = (ref: unknown) => typeof ref === 'string' ? localFilesystemPathFromArtifactRef(ref) : null;

type Receipt = { name: string; input: Record<string, unknown>; start: number; end: number; result: string };

// Fetch only two short, session-indexed windows. Never infer uniqueness from
// a truncated set or pull large tool results into the activity snapshot.
function receipts(db: SqliteDatabase, session: string, from: number, until: number): Receipt[] {
  const rows = db.exec(`WITH windowed AS (
    SELECT rowid AS rid, length(CAST(metadata AS BLOB)) AS bytes FROM cowork_messages
    WHERE session_id=? AND created_at BETWEEN ? AND ? AND type IN ('tool_use','tool_result')
    LIMIT 129
  ) SELECT type,created_at,metadata,
      CASE WHEN type='tool_result' AND length(CAST(content AS BLOB))<=8192 THEN content END
    FROM cowork_messages WHERE rowid IN (SELECT rid FROM windowed)
      AND (SELECT count(*)<=128 AND sum(bytes)<=1048576 FROM windowed)
    ORDER BY created_at,rowid`, [session, from, until])[0]?.values ?? [];
  const calls = new Map<string, Receipt>();
  const complete: Receipt[] = [];
  for (const [type, at, metadata, result] of rows) {
    const m = JSON.parse(String(metadata));
    const key = m.toolUseId;
    if (!key || typeof key !== 'string') continue;
    if (type === 'tool_use') {
      if (calls.has(key)) return [];
      calls.set(key, { name: m.toolName, input: m.toolInput, start: Number(at), end: 0, result: '' });
    } else {
      const call = calls.get(key);
      if (!call) continue;
      if (call.end) return [];
      call.end = Number(at);
      if (m.isError === false) complete.push({ ...call, result: String(result ?? '') });
    }
  }
  return complete;
}

function inside(dir: string, file: string): boolean {
  const rel = path.relative(dir, file);
  return Boolean(rel) && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

// Pre-pinning builds could close the final step directly via a Studio ruling.
// Recover only the exact bytes the supervisor wrote and opened for that ruling.
// The returned path is display evidence only. This never amends the ledger.
export function legacyStudioDelivery(db: SqliteDatabase, taskId: string, decisionId: string): string | undefined {
  try {
    const row = db.exec(`SELECT q.longterm_subtask_id,q.created_at,q.resolved_at,q.evidence_json,q.report_html_path,
        owner.id AS owner_session,sup.id AS supervisor_session,sup.cwd,(SELECT max(e.created_at) FROM long_term_events e
          WHERE e.task_id=t.id AND e.subtask_id=s.id AND e.kind='began')
      FROM studio_decision_queue q
      JOIN long_term_tasks t ON t.id=q.longterm_task_id AND t.stage='done' AND t.done_at=q.resolved_at
      JOIN long_term_subtasks s ON s.task_id=t.id AND s.id=q.longterm_subtask_id AND s.status='accepted'
        AND s.accepted_by='owner' AND s.accepted_at=q.resolved_at
      JOIN cowork_sessions owner ON owner.id=q.presented_session_id AND owner.metabot_id=q.twin_metabot_id
      JOIN kv k ON k.key='studio_supervision_session:ltt:'||t.id
      JOIN cowork_sessions sup ON sup.id=json_extract(k.value,'$') AND sup.metabot_id=q.twin_metabot_id
      WHERE t.id=? AND q.id=? AND q.status='resolved' AND q.origin_studio_session_id=owner.id
        AND length(CAST(q.evidence_json AS BLOB))<=65536 LIMIT 1`, [taskId, decisionId])[0]?.values[0];
    if (!row) return;
    const [step, created, resolved, evidence, report, owner, supervisor, dir, began] = row.map(String);
    const at = Date.parse(created), end = Date.parse(resolved), start = Date.parse(began);
    if (!(start < at && at <= end) || !path.isAbsolute(dir) || /^[\\/]{2}/.test(dir)) return;

    // The transition itself falls between the invocation and its receipt.
    const accepted = receipts(db, owner, end - 5000, end + 5000).some(r => {
      if (r.name !== 'studio_decision_resolve' || r.input.queueItemId !== decisionId ||
          r.input.action !== 'accept' || r.start > end || r.end < end) return false;
      const result = JSON.parse(r.result);
      return result.ok === true && result.id === decisionId && result.status === 'resolved' &&
        result.linkedTask?.id === taskId && result.linkedTask.stage === 'done' && result.linkedTask.openSubtaskCount === 0;
    });
    if (!accepted) return;
    const history = receipts(db, supervisor, start, at + 5000);
    const enqueue = history.find(r => {
      if (r.name !== 'studio_decision_enqueue' || r.input.longtermTaskId !== taskId ||
          r.input.longtermSubtaskId !== step || r.start > at || r.end < at) return false;
      const result = JSON.parse(r.result);
      return result.ok === true && result.reused === false && result.queueItem?.id === decisionId;
    });
    if (!enqueue || !Array.isArray(enqueue.input.evidence)) return;
    const summary = local(report);
    if (!summary || summary !== local(enqueue.input.reportHtmlPath)) return;
    const files = new Set<string>();
    for (const entry of JSON.parse(evidence)) {
      const file = local(entry?.uri);
      if (entry?.kind === 'file' && file && /\.html?$/i.test(file) && file !== summary) files.add(file);
    }
    const matches = history.filter(w => w.name === 'write' && w.result && files.has(local(w.input.file_path) ?? '') &&
      history.some(p => p.name === 'bot_browser_screenshot' && p.result && p.start >= w.end && p.end <= enqueue.start &&
        /^preview-(file|metaapp):\/\//i.test(String(p.input.uri)) && local(p.input.uri) === local(w.input.file_path)));
    if (matches.length !== 1) return;
    const file = local(matches[0].input.file_path);
    const content = matches[0].input.content;
    if (!file || !path.isAbsolute(file) || /^[\\/]{2}/.test(file) || !inside(dir, file) ||
        typeof content !== 'string' || !content || Buffer.byteLength(content) > MAX_HTML) return;
    if (!enqueue.input.evidence.some(e => e?.kind === 'file' && local(e.uri) === file)) return;
    if (!inside(fs.realpathSync(dir), fs.realpathSync(file)) || !fs.lstatSync(file).isFile()) return;
    // Read at most one byte beyond the expected content even if the file changes mid-check.
    const expected = Buffer.from(content);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size !== expected.length) return;
      const bytes = Buffer.alloc(expected.length + 1);
      if (fs.readSync(fd, bytes) === expected.length && bytes.subarray(0, expected.length).equals(expected)) return file;
    } finally { fs.closeSync(fd); }
  } catch { /* Legacy schemas, malformed receipts and missing files are not proof of a delivery. */ }
}
