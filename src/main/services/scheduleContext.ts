import { CEREBELLUM_SESSION_FOLLOW_UP_TAG_PATTERN, hasForceFollowUpSignal } from '../cerebellum/sessionFollowUpGate';
import type { SqliteDatabase } from '../sqliteTypes';
import type { ScheduleContext } from '../../renderer/types/activityCenter';

type Row = Record<string, string>;

const query = (db: SqliteDatabase, sql: string): Row[] => {
  const block = db.exec(sql)[0];
  return block?.values.map(values => Object.fromEntries(
    block.columns.map((key, i) => [key, String(values[i] ?? '')]),
  )) ?? [];
};

// A schedule prompt is executable input. Surface one short piece of prose,
// never the tool recipe, links, credentials or raw dispatch identifiers.
const contextHeading = /^(?:背景|目的|目标|任务背景|任务摘要|任务目标|任务目的|摘要|任务|原因|动机|background|purpose|goal|objective|task summary|summary|task|reason)(?:[】\]：:\s]+|$)/i;
const sensitive = /(?:api[ _-]?key|secret|password|passwd|private[ _-]?key|authorization|bearer|access[ _-]?token|cookie|seed phrase|mnemonic|token\s*[:=]|密钥|私钥|口令|密码|验证码|助记词|取件码|sk-[\w-]{6,})/i;
const operational = /(?:[<>{}\x60]|(?:[\w.-]+:\/\/|www\.)|(?:^|\s)(?:[/~]\S+|[a-z]:\\)|\b(?:bash|curl|wget|chmod|sudo|python3?|node|npm|pnpm|npx|powershell|shell|tool_use|tool_result|create_scheduled_task|post_buzz)\b|(?:use|call) (?:the )?tool|调用工具|运行命令|执行命令|^\s*(?:system|assistant|user|tool|pin\s*id)\s*[:：])/i;
export function excerpt(value: string, zh: boolean): string {
  const line = value.replace(/^[\s#>*•-]+/,'').replace(/\*\*/g,'').replace(/\s+/g,' ').trim();
  if (!line || sensitive.test(line) || operational.test(line)) return '';
  const plain = line
    .replace(/(?:\b(?:pin|task|session)[ _-]?id\s*[:=：]?\s*)?[a-z0-9_.-]{24,}/gi,'')
    .replace(/\s+/g,' ').trim();
  if (!/[\p{L}\p{N}]/u.test(plain)) return '';
  const limit = zh ? 120 : 220;
  return plain.length > limit ? plain.slice(0,limit) + '…' : plain;
}

function promptSummary(prompt: string, zh: boolean): string {
  // Surf can put role, task and links in a single paragraph. Keep only
  // the explicit purpose sentence, never the role or the execution recipe.
  const purpose = prompt.split(/(?:\x60\x60\x60|\n---|Practice run contract)/,1)[0]
    .match(/(?:^|[。！？\n]|\.\s+)\s*(?:任务目标|任务目的|任务|目的|目标|task|goal|objective|purpose)\s*[:：]\s*([^。！？；;\n]+?)(?:[。！？；;\n]|\.(?=\s|$)|$)/i);
  if (purpose) return excerpt(purpose[1],zh);
  const lines = prompt.split(/(?:\x60\x60\x60|\n---|Practice run contract)/,1)[0]
    .split(/\r?\n|[；;]/).map(line => line.replace(/^[\s#*•\[【-]+/,'').replace(/\*\*/g,'')).filter(Boolean);
  for (const [index, line] of lines.entries()) {
    if (contextHeading.test(line)) {
      const summary = excerpt(line.replace(contextHeading,'') || lines[index + 1] || '', zh);
      if (summary) return summary;
    }
  }
  return excerpt((lines[0] ?? '').replace(contextHeading, ''), zh);
}

function sourceOf(r: Row): ScheduleContext['source'] {
  if (r.origin === 'human' || r.context === 'ui') return 'human';
  if (r.context === 'studio') return 'studio';
  if (r.context === 'chat' || r.context === 'cowork') return 'chat';
  if (r.context === 'a2a') return 'a2a';
  if (r.origin === 'agent' && r.context === 'surf') return 'surf';
  if ((r.origin === 'agent' && r.context === 'dream-practice') || r.proposal) return 'dream';
  return r.context ? 'other' : 'unknown';
}

const asMs = (value: string) => /^\d+$/.test(value) ? Number(value) : Date.parse(value) || 0;

// Run stamps are ISO strings, message stamps are epoch milliseconds. Keep
// conversions on the run side so the message range uses the session/time index.
const stamp = (column: string) =>
  `CASE WHEN instr(${column},'-')>0 THEN round((julianday(${column})-2440587.5)*86400000)
    WHEN ${column}<>'' AND ${column} NOT GLOB '*[^0-9]*' THEN CAST(${column} AS INTEGER) END`;

const visibleMessage = `AND CASE
      WHEN m.metadata IS NULL OR m.metadata='' THEN 1
      WHEN json_valid(m.metadata) THEN
        coalesce(json_extract(m.metadata,'$.isThinking'),0)=0
        AND coalesce(json_extract(m.metadata,'$.isStreaming'),0)=0
        AND coalesce(json_extract(m.metadata,'$.isDelegationInternal'),0)=0
        AND coalesce(json_extract(m.metadata,'$.privateChatNoReply'),0)=0
      ELSE 0 END`;

// The scheduler may have finished a different turn on this conversation by
// the time notification delivery completes. Only read this fire's own reply.
export function readScheduledReply(db: SqliteDatabase, run: {
  sessionId: string | null; startedAt: string; finishedAt: string | null;
}): string {
  const start = asMs(run.startedAt);
  const end = asMs(run.finishedAt || '');
  if (!run.sessionId || !start || end < start) return '';
  const entry = db.exec(`SELECT m.type, m.content FROM cowork_messages m
    WHERE m.session_id=? AND m.created_at BETWEEN ? AND ? ${visibleMessage}
    ORDER BY m.created_at DESC, m.sequence DESC, m.rowid DESC LIMIT 1`,
    [run.sessionId,start,end])[0]?.values[0];
  return entry?.[0] === 'assistant' ? String(entry[1] ?? '') : '';
}

// A historical request is a question to verify, never a grant. Only the
// last declaration counts, including an explicit withdrawal ("none").
export function historicalRequest(reply: string, zh: boolean): string {
  const tag = Array.from(reply.matchAll(CEREBELLUM_SESSION_FOLLOW_UP_TAG_PATTERN)).at(-1);
  const body = reply.replace(CEREBELLUM_SESSION_FOLLOW_UP_TAG_PATTERN,'').trim();
  const owner = tag?.[1].toLowerCase() === 'owner';
  // A completed historical note can quote the follow-up contract or an
  // earlier question. Never revive an explicit 'none' from that prose.
  if (tag && !owner) return '';
  if (!owner && !hasForceFollowUpSignal(body)) return '';
  const question = owner ? tag?.[2]?.replace(/^[\s—–\-:：]+/,'') : body.split(/\r?\n/).find(hasForceFollowUpSignal);
  return excerpt(question || '',zh) || (zh ? '该轮记录提到了人工处理，具体内容请查看执行日志。' : 'The run mentioned owner action. Review its log for details.');
}

/** Read-only projection. A source session, a standing execution session and
 * a particular run's output have different lifetimes. Never use a previous
 * run's session or an unbounded "latest message" as a result. */
export function readScheduleContexts(db: SqliteDatabase, zh: boolean): Map<string,ScheduleContext> {
  const contexts = new Map<string,ScheduleContext>();
  const tables = {t:'scheduled_tasks', r:'scheduled_task_runs', p:'dream_practice_proposals', m:'cowork_messages'};
  const columns = new Set(query(db, Object.entries(tables).map(([alias, table]) =>
    `SELECT '${alias}.' || name AS key FROM pragma_table_info('${table}')`).join(' UNION ALL ')).map(r => r.key));
  const has = (...keys: string[]) => keys.every(k => columns.has(k));
  if (!has('t.id')) return contexts;
  const runs = has('r.id','r.task_id','r.status','r.started_at');
  const practice = has('p.scheduled_task_id','p.metabot_id','t.metabot_id');
  const messages = runs && has('r.session_id','r.finished_at','m.session_id','m.type','m.content','m.created_at');
  const field = (key: string) => has(key) &&
    (!key.startsWith('p.') || practice) && (!key.startsWith('r.') || runs) ? key : 'NULL';
  const outcome = practice && runs && has('p.run_id','p.outcome_summary')
    ? 'CASE WHEN p.run_id=r.id THEN NULLIF(trim(substr(p.outcome_summary,1,600)),\'\') END' : 'NULL';
  const visible = has('m.metadata') ? visibleMessage : '';
  // Inspect just the last visible event. A trailing user/tool event cannot
  // turn an intermediate assistant comment into a completed deliverable.
  const reply = messages ? `(SELECT CASE WHEN m.type='assistant' THEN substr(m.content,1,600) END
    FROM cowork_messages m WHERE m.session_id=r.session_id
      AND m.created_at BETWEEN ${stamp('r.started_at')} AND ${stamp('r.finished_at')}
      ${visible}
    ORDER BY m.created_at DESC, ${has('m.sequence') ? 'm.sequence DESC,' : ''} m.rowid DESC LIMIT 1)` : 'NULL';

  const data = query(db, `SELECT t.id, ${field('t.origin')} AS origin, ${field('t.origin_context')} AS context,
      substr(${field('t.description')},1,600) AS description, substr(${field('t.prompt')},1,1600) AS prompt,
      ${field('t.schedule_json')} AS schedule, ${field('r.status')} AS status,
      ${field('r.started_at')} AS started, ${field('r.finished_at')} AS finished,
      ${field('p.scheduled_task_id')} AS proposal, ${field('p.dream_date')} AS dream_date,
      substr(${field('p.rationale')},1,600) AS rationale, substr(${field('p.expected_evidence')},1,600) AS expected,
      CASE WHEN ${field('r.status')} IN ('completed','success')
        THEN coalesce(${outcome},${reply})
        WHEN ${field('r.status')} IN ('failed','error','crashed','timeout','timed_out')
        THEN coalesce(substr(${field('r.error')},1,600),${outcome}) END AS result
    FROM scheduled_tasks t
    ${runs ? `LEFT JOIN scheduled_task_runs r ON r.rowid=(
      SELECT rr.rowid FROM scheduled_task_runs rr WHERE rr.task_id=t.id
      ORDER BY rr.started_at DESC,rr.rowid DESC LIMIT 1)` : ''}
    ${practice ? `LEFT JOIN (
      SELECT metabot_id,scheduled_task_id,max(rowid) AS proposal_row FROM dream_practice_proposals
      WHERE scheduled_task_id IS NOT NULL GROUP BY metabot_id,scheduled_task_id HAVING count(*)=1
    ) lookup ON lookup.scheduled_task_id=t.id AND lookup.metabot_id=t.metabot_id
      AND coalesce(${field('t.origin')},'agent')='agent'
      AND coalesce(${field('t.origin_context')},'') IN ('','dream-practice')
    LEFT JOIN dream_practice_proposals p ON p.rowid=lookup.proposal_row` : ''}`);
  for (const r of data) {
    const source = sourceOf(r);
    const dream = source === 'dream';
    const desc = /^Auto-created by a MetaWeb surf session/i.test(r.description.trim()) ? '' : excerpt(r.description,zh);
    const purpose = (dream && excerpt(r.rationale,zh)) || desc || promptSummary(r.prompt,zh);
    let oneShot = false;
    try { oneShot = JSON.parse(r.schedule)?.type === 'at'; } catch { /* Unknown legacy schedule. */ }
    const expected = dream && excerpt(r.expected,zh);
    contexts.set(r.id, {
      source, autonomous: source === 'surf' || dream, purpose, oneShot,
      result: excerpt(r.result.replace(CEREBELLUM_SESSION_FOLLOW_UP_TAG_PATTERN,'').trim().split(/\r?\n/,1)[0],zh),
      lastStatus:r.status, lastAt:asMs(r.finished) || asMs(r.started),
      ...(dream && /^\d{4}-\d{2}-\d{2}$/.test(r.dream_date) && { dreamDate:r.dream_date }),
      ...(expected && { expected }),
    });
  }
  return contexts;
}
