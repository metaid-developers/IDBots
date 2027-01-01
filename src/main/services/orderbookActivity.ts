import type { SqliteDatabase } from '../sqliteTypes';
import type { ActivityProcess } from '../../renderer/types/activityCenter';
import { orderbookSubmitLabel } from './orderbookSubmitIssue';
import { isOrderbookWriteTool, orderbookTurnCopy, type OrderbookTurn } from './orderbookTurn';

type Row = Record<string, string>;
function read(db: SqliteDatabase, query: string, args: unknown[] = []): Row[] {
  try {
    const set = db.exec(query,args)[0];
    return set?.values.map(row => Object.fromEntries(set.columns.map((key,i) => [key,String(row[i] ?? '')]))) ?? [];
  } catch (error) {
    if (error instanceof Error && /no such (?:column|table)/i.test(error.message)) return [];
    throw error;
  }
}

// Before orderbook-specific events, Studio emitted a generic "completed"
// when the assistant finished explaining a refusal. Recover only positively
// identified pre-signing refusals with a linked step echo in the same turn.
// Scope the scan strictly to origin sessions of existing quick tasks so
// cowork_messages is queried via its session_id index (and skipped completely
// when no quick tasks exist) instead of full-table scanning every refresh.
// This projection never writes, unblocks, authorizes or replays old orders.
function readLegacyRefusals(db: SqliteDatabase): Row[] {
  const quickSessions = read(
    db,
    `SELECT DISTINCT origin_session_id AS sid
     FROM long_term_tasks
     WHERE task_kind='quick' AND origin_session_id IS NOT NULL AND origin_session_id != ''`,
  )
    .map((row) => row.sid)
    .filter(Boolean);
  if (quickSessions.length === 0) return [];
  const results: Row[] = [];
  const CHUNK_SIZE = 200;
  for (let offset = 0; offset < quickSessions.length; offset += CHUNK_SIZE) {
    const batch = quickSessions.slice(offset, offset + CHUNK_SIZE);
    const placeholders = batch.map(() => '?').join(',');
    const query = `
 WITH failures AS (
   SELECT session_id, sequence, created_at, json_extract(metadata,'$.toolUseId') AS op
   FROM cowork_messages
   WHERE session_id IN (${placeholders})
     AND type='tool_result' AND content LIKE 'Error: orderbook_take failed: Real chain write refused:%'
     AND json_valid(metadata)
   ORDER BY created_at DESC LIMIT 100
 )
 SELECT DISTINCT f.created_at AS at, f.op, t.id AS task, 'not_submitted' AS status,
   'orderbook_take' AS tool, 'isolated' AS cause
 FROM failures f
 JOIN cowork_messages u ON u.session_id=f.session_id AND u.type='tool_use'
   AND u.sequence < f.sequence AND json_valid(u.metadata)
   AND json_extract(u.metadata,'$.toolUseId')=f.op AND json_extract(u.metadata,'$.toolName')='orderbook_take'
 JOIN cowork_messages p ON p.session_id=f.session_id AND p.type='tool_use'
   AND p.sequence>f.sequence AND p.sequence<=f.sequence+12 AND json_valid(p.metadata)
   AND json_extract(p.metadata,'$.toolName') IN ('task_subtask_progress','longterm_subtask_progress')
 JOIN long_term_subtasks s ON s.id=json_extract(p.metadata,'$.toolInput.subtaskId') AND s.session_id=f.session_id
 JOIN long_term_tasks t ON s.task_id=t.id AND t.task_kind='quick' AND t.origin_session_id=f.session_id
 JOIN cowork_messages r ON r.session_id=f.session_id AND r.type='tool_result'
   AND r.sequence>p.sequence AND r.sequence<=p.sequence+6 AND json_valid(r.metadata)
   AND json_extract(r.metadata,'$.toolUseId')=json_extract(p.metadata,'$.toolUseId')
   AND json_valid(r.content) AND json_extract(r.content,'$.id')=s.id AND json_extract(r.content,'$.taskId')=t.id
 WHERE NOT EXISTS (SELECT 1 FROM cowork_messages m WHERE m.session_id=f.session_id
    AND m.sequence>u.sequence AND m.sequence<r.sequence AND m.type='user')
   AND NOT EXISTS (SELECT 1 FROM notification_events e WHERE e.session_id=f.session_id
    AND e.run_id=f.op AND e.type LIKE 'orderbook.%')`;
    results.push(...read(db, query, batch));
  }
  return results;
}

const events = `
 SELECT e.session_id AS session, m.sequence AS seq, e.created_at AS at, e.run_id AS op, e.task_id AS task, substr(e.type,11) AS status,
   json_extract(m.metadata,'$.toolName') AS tool
 FROM notification_events e
 JOIN cowork_messages m ON m.session_id=e.session_id AND m.type='tool_use'
   AND json_valid(m.metadata) AND json_extract(m.metadata,'$.toolUseId')=e.run_id
   AND json_extract(m.metadata,'$.toolName') IN ('orderbook_take','orderbook_place','orderbook_cancel','orderbook_cancel_all','orderbook_refund')
 WHERE e.category='work' AND e.type IN ('orderbook.not_submitted','orderbook.denied','orderbook.expired',
    'orderbook.execution_error','orderbook.unknown','orderbook.partial','orderbook.verified')
 ORDER BY e.created_at DESC LIMIT 200`;

const approvalTimeout = 'Orderbook approval timed out after 60 seconds';
const notedTimeout = new RegExp('\\b' + approvalTimeout + '\\b', 'g');
const actionMismatch = 'Orderbook draft action mismatch. No order was submitted. The owner approved this call before execution. Approval alone does not establish a fill.';

// The event and exact tool result determine the outcome. A task note can
// establish an association only after both have been checked.
function preSubmitError(status: string): string | undefined {
  if (status === 'expired') return approvalTimeout + '.';
  if (status === 'execution_error') return actionMismatch;
}

// Require both a successful tool receipt and the corresponding task journal
// entry. Without a submitted draft, require an exact buy and failure echo.
function notedTask(db: SqliteDatabase, note: Row, receipt: Row | undefined, attempt: Row): string | undefined {
  if (note.tool !== 'longterm_event_note' || !note.op || Number(note.seq) <= Number(attempt.seq)
    || !receipt || receipt.content.trim() !== 'Noted.' || receipt.hasError === '1'
    || (receipt.failed && receipt.failed !== '0') || (receipt.tool && receipt.tool !== note.tool)) return;
  let input;
  try { input = JSON.parse(note.input); } catch { return; }
  if (typeof input?.taskId !== 'string' || input.subtaskId != null || typeof input.text !== 'string') return;
  const text = input.text.trim();
  if (text.length > 2000) return;
  if (preSubmitError(attempt.status)) {
    let buy;
    try { buy = JSON.parse(attempt.retryInput); } catch { return; }
    const timeouts = text.match(notedTimeout)?.length ?? 0;
    const mismatches = text.split(actionMismatch).length - 1;
    if (timeouts + mismatches !== 1 || (attempt.status === 'expired' ? !timeouts : !mismatches)) return;
    if (buy?.side !== 'buy' || typeof buy.pair !== 'string'
      || !/^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(buy.pair)
      || !['string','number'].includes(typeof buy.amount) || !/^\d+(?:\.\d+)?$/.test(String(buy.amount))
      || !(Number(buy.amount) > 0) || !Number.isFinite(Number(buy.amount))
      || text.match(/orderbook_take/gi)?.length !== 1
      || text.match(/\borderbook_take\([^)]*\)/)?.[0] !== 'orderbook_take(' + buy.pair + ' buy ' + buy.amount + ')'
      || /\b[a-f0-9]{32,}\b/i.test(text)) return;
  } else if (text.match(/\bdraft\b/gi)?.length !== 1
    || text.match(/\b[a-f0-9]{32,}\b/gi)?.length !== 1
    || text.match(/\bdraft\s+([a-f0-9]{32})\b/i)?.[1].toLowerCase() !== attempt.fullDraft) return;
  const stored = read(db, `SELECT task_id FROM long_term_events
    WHERE task_id=? AND subtask_id IS NULL AND kind='note' AND actor='twin' AND detail=? LIMIT 2`,
    [input.taskId,text]);
  if (stored.length === 1) return input.taskId;
}

// These associations are for activity display only, outside the task
// lifecycle, approval and execution paths.
function linkRetry(db: SqliteDatabase, attempt: Row, history: Row[]): Row {
  if (attempt.task || !attempt.retryInput) return attempt;
  const [owner] = read(db, `SELECT m.sequence AS seq, m.content, m.metadata
    FROM cowork_messages m WHERE m.session_id=? AND m.type='user' AND m.sequence<?
    ORDER BY m.sequence DESC LIMIT 1`, [attempt.session, Number(attempt.seq)]);
  if (!owner) return attempt;
  let meta, input;
  try {
    meta = JSON.parse(owner.metadata);
    input = JSON.parse(attempt.retryInput);
  } catch { return attempt; }
  if (typeof meta?.submissionId !== 'string' || !meta.submissionId.trim() || meta.submissionMode !== 'continue'
    || meta.submissionResult !== 'completed' || meta.source || meta.sourceChannel || meta.isDelegationInternal
    || meta.liveStageAskAnswer || meta.interactionKind === 'steer' || (meta.origin && meta.origin !== 'user')) return attempt;

  let task = attempt.notedTask;
  if (task) {
    const refs = owner.content.split('[task:');
    if (refs.length > 2 || (refs.length === 2 && !refs[1].startsWith(task + ']'))) return attempt;
  } else {
    const [quote, body, ...extra] = owner.content.trim().split(/\r?\n\r?\n/);
    if (!body || extra.length || !quote.split(/\r?\n/).every(line => line.startsWith('>'))
      || owner.content.split('[task:').length !== 2) return attempt;
    task = quote.match(/^> \[task:(ltt_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\]\r?\n> (?:交易结果待核实|Order status unconfirmed)\r?$/m)?.[1];
    // The card itself says to check existing orders only. Require an explicit
    // continuation outside that quote, matching the actual buy and quantity.
    const buy = body.trim().match(/^(?:请?(?:继续尝试|再试一次)[，, ]*(?:购买|买入|买)|(?:please )?try again[, ]+buy)\s*(\d+(?:\.\d+)?)\s*([a-z0-9]+)[。.!！]?$/i);
    if (!task || !buy || input?.side !== 'buy' || String(input.amount) !== buy[1]
      || typeof input.pair !== 'string' || input.pair.split('/')[0].toUpperCase() !== buy[2].toUpperCase()) return attempt;
  }

  // Only the last directly linked, unconfirmed submission can anchor a
  // reply. Never use an inferred association to link another turn.
  const prior = history.find(r => r.task === task && Number(r.at) < Number(attempt.at));
  if (!prior || prior.session !== attempt.session || Number(prior.seq) >= Number(owner.seq)
    || prior.anchorInput !== attempt.retryInput || prior.op === attempt.op
    || history.some(r => r !== attempt && (r.op === attempt.op || (attempt.fullDraft && r.fullDraft === attempt.fullDraft)))) return attempt;
  const owners = read(db, `SELECT t.id FROM long_term_tasks t
    JOIN cowork_sessions s ON s.id=t.origin_session_id AND s.session_type='browser' AND s.auto_origin IS NULL
    JOIN notification_events e ON e.session_id=s.id AND e.metabot_id=s.metabot_id
    WHERE t.id=? AND t.task_kind='quick' AND s.id=? AND e.category='work'
      AND ((e.run_id=? AND e.task_id=t.id AND e.type='orderbook.unknown')
        OR (e.run_id=? AND e.task_id IS NULL AND e.type=?))
    GROUP BY t.id HAVING count(*)=2 AND count(DISTINCT e.run_id)=2`,
    [task,attempt.session,prior.op,attempt.op,'orderbook.'+attempt.status]);
  return owners.length === 1 ? {...attempt,task} : attempt;
}

// A single "unknown" notification used to cover all attempts in a turn.
// Rebuild the individual attempts for display only. Do not attach them by
// session, by recency, or by the assistant's claim that an order succeeded.
function recoverAttempts(db: SqliteDatabase, event: Row): Row[] {
  const expectedError = !event.task && preSubmitError(event.status);
  if ((!expectedError && event.status !== 'unknown') || event.tool !== 'orderbook_take') return [event];
  const items = read(db, `
    SELECT m.sequence AS seq, m.type, m.created_at AS at,
      json_extract(m.metadata,'$.toolUseId') AS op, json_extract(m.metadata,'$.toolName') AS tool,
      json_extract(m.metadata,'$.toolInput') AS input, json_extract(m.metadata,'$.isError') AS failed,
      json_extract(m.metadata,'$.error') IS NOT NULL AS hasError, substr(m.content,1,2048) AS content,
      CASE WHEN json_valid(m.content) THEN json_extract(m.content,'$.id') END AS step,
      CASE WHEN json_valid(m.content) THEN json_extract(m.content,'$.taskId') END AS task,
      CASE WHEN json_valid(m.content) THEN json_extract(m.content,'$.sessionId') END AS origin
    FROM cowork_messages m
    WHERE m.session_id=? AND m.type IN ('tool_use','tool_result') AND json_valid(m.metadata)
      AND m.sequence > COALESCE((SELECT max(sequence) FROM cowork_messages
        WHERE session_id=? AND type='user' AND sequence<?),-1)
      AND m.sequence < COALESCE((SELECT min(sequence) FROM cowork_messages
        WHERE session_id=? AND type='user' AND sequence>?), 9223372036854775807)
    ORDER BY m.sequence LIMIT 129`, [event.session,event.session,Number(event.seq),event.session,Number(event.seq)]);
  if (!items.length || items.length > 128) return [event];
  const writes = items.filter(m => m.type === 'tool_use' && isOrderbookWriteTool(m.tool));
  const attempts: Row[] = [];
  const uniqueResult = (call: Row) => {
    const found = items.filter(r => r.type === 'tool_result' && r.op === call.op && Number(r.seq) > Number(call.seq));
    return found.length === 1 ? found[0] : undefined;
  };
  if (!writes.some(w => w.op === event.op)) return [event];
  for (const w of writes) {
    if (!w.op || w.tool !== event.tool || w.input !== writes[0].input || !w.input) return [event];
    const result = uniqueResult(w);
    if (expectedError) {
      if (writes.length !== 1 || items.filter(m => m.op === w.op).length !== 2
        || !result || result.content !== 'Error: orderbook_take failed: ' + expectedError
        || (result.tool && result.tool !== w.tool)) return [event];
      attempts.push({...event, seq:result.seq, retryInput:w.input});
      continue;
    }
    const match = result?.content.match(/^Error: orderbook_take failed: Broadcast status unconfirmed for orderbook take draft "([a-f0-9]{32,64})"\./i);
    if (!result || !match) return [event];
    const http = result.content.match(/Submit API error \(HTTP ([45]\d{2})[,)]/)?.[1] ?? '';
    const issue = result.content.match(/\); server hint: ([a-z_]{1,40}); round [1-8]\./)?.[1] ?? '';
    attempts.push({...event, issue, op:w.op, at:result.at, fullDraft:match[1].toLowerCase(), draft:match[1].slice(0,8), http, seq:result.seq});
  }
  if (attempts.length === 1) {
    const { http, issue, fullDraft } = attempts[0];
    const single = {...event, http, issue, fullDraft};
    if (event.task) return [{...single, anchorInput:writes[0].input}];
    // A competing task or step update makes ownership ambiguous.
    const updates = items.filter(m => m.type === 'tool_use' && /^(task|longterm)_/.test(m.tool));
    const retryInput = writes[0].input;
    if (!updates.length) return expectedError ? [event] : [{...single,retryInput}];
    const [note] = updates;
    if (updates.length !== 1 || items.filter(m => m.op === note.op).length !== 2) return [single];
    const task = notedTask(db,note,uniqueResult(note),attempts[0]);
    return task ? [{...single,retryInput,notedTask:task}] : [single];
  }
  if (event.task || new Set(attempts.map(a => a.draft)).size !== attempts.length) return [event];
  const progress = items.filter(m => m.type === 'tool_use' && /^(task|longterm)_subtask_progress$/.test(m.tool));
  if (progress.length !== 1) return [event];
  const update = progress[0];
  if (attempts.some(a => Number(a.seq) >= Number(update.seq))) return [event];
  const result = uniqueResult(update);
  if (!result?.task || !result.step || result.origin !== event.session || result.failed === '1') return [event];
  let input;
  try { input = JSON.parse(update.input); } catch { return [event]; }
  if (input?.subtaskId !== result.step || typeof input.note !== 'string'
    || !attempts.every(a => input.note.includes(a.draft))) return [event];
  const owners = read(db, `SELECT t.id FROM long_term_tasks t JOIN long_term_subtasks s ON t.id=s.task_id
    WHERE t.id=? AND t.task_kind='quick' AND t.origin_session_id=? AND s.id=? AND s.session_id=?`,
    [result.task,event.session,result.step,event.session]);
  return owners.length === 1 ? attempts.map(a => ({...a,task:result.task})) : [event];
}

export function attachOrderbookActivity(db: SqliteDatabase, all: Map<string,ActivityProcess>, zh: boolean) {
  const recorded = read(db, events);
  const ids = new Set(recorded.map(r => r.op));
  const expanded = recorded.flatMap(r => {
    const group = recoverAttempts(db,r);
    return group.some(a => a.op !== r.op && ids.has(a.op)) ? [r] : group;
  });
  const linked = expanded.map(attempt => linkRetry(db,attempt,expanded));
  const rows = [...linked, ...readLegacyRefusals(db)].sort((a,b) => Number(b.at) - Number(a.at));
  const seen = new Set<string>();
  for (const r of rows) {
    const at = Number(r.at);
    if (!r.op || !at || seen.has(r.op)) continue;
    seen.add(r.op);
    const status = r.status as OrderbookTurn['status'];
    const parent = r.task && all.get('task:' + r.task);
    const linkedPreSubmit = parent && r.notedTask && preSubmitError(status);
    const {headline,caption} = orderbookTurnCopy({status,toolName:r.tool},zh ? 'zh':'en');
    const hint = orderbookSubmitLabel(r.issue, zh);
    const response = r.http ? 'HTTP ' + r.http : '';
    const summary = [response, hint].filter(Boolean).join(' · ');
    const detail = r.cause === 'isolated'
      ? zh ? '当时的开发环境未开放签名。未下单，如需继续请重新核价并授权。'
        : 'Signing was unavailable in that Dev run. No order was submitted. A fresh quote and approval are required.'
      : linkedPreSubmit === actionMismatch
      ? zh ? '草稿操作与买单不匹配，交易未提交。' : 'The draft action did not match the buy order. No order was submitted.'
      : summary ? (zh ? '订单簿返回 ' + summary + '。' : 'Orderbook returned ' + summary + '. ') + caption
      : caption;
    const actor = 'MVC Orderbook';
    const state = status === 'verified' ? 'completed' : status === 'unknown' ? 'waiting_external'
      : status === 'denied' || status === 'expired' ? 'cancelled' : 'failed';
    const id = 'order:' + r.op;
    const p: ActivityProcess = parent || {id,kind:'order',title:headline,actor,origin:actor,at,state,
      reason:detail,sessions:[],reports:[],decisions:[],logs:[]};
    if (!parent) all.set(id,p);
    p.logs.push({actor,at,text:headline + ' · ' + detail,status:state});
    (p.runs ??= []).push({id,kind:'orderbook',title:headline,actor,at,endedAt:at,state,detail,tradeStatus:status,
      ...(parent ? {taskId:r.task} : {})});
    // A pre-submit stop adds a run only. Keep the most recent
    // actual submission, its unresolved count and its status in the inbox.
    if (linkedPreSubmit) continue;
    if (p.trade) {
      if (p.trade.status === 'unknown' && status === 'unknown') {
        const n = p.runs.filter(run => run.tradeStatus === 'unknown').length;
        const latest = p.runs.find(run => run.id === p.trade?.runId);
        const prefix = zh ? n + ' 次提交待核实。' : n + ' submissions need verification. ';
        const recent = latest?.detail ?? caption;
        const label = recent === caption ? '' : zh ? '最近一次，' : 'Latest attempt · ';
        p.trade.detail = prefix + label + recent;
      }
      continue;
    }
    p.trade = {headline,detail,status,at,runId:id};
    if (parent && !p.decisions.length && !p.blocker && p.state === 'active' && status !== 'verified'
      && (at >= p.at - 30_000 || p.responsibility?.focus?.status === 'waiting_external')) {
      p.state = 'waiting_external';
    }
    p.at = Math.max(at,p.at);
  }
}
