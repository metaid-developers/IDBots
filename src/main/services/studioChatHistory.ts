import { splitTokenCardMessageSegments } from '../../renderer/components/chat/tokenCardSyntax';
import type { StudioChatHistoryMessage, StudioChatHistoryPage, StudioChatHistoryQuery } from '../../shared/studioChatHistory';
import type { SqliteDatabase } from '../sqliteTypes';

type Range = { start: number; end: number };
type Entry = { message: StudioChatHistoryMessage; sequence: number; rowId: number };

function dayKey(date: Date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}

function calendarRange(key: string, month: boolean): Range {
  if (typeof key !== 'string') throw new Error('Invalid calendar key');
  const day = month ? key + '-01' : key;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Invalid calendar key');
  const [y, m, d] = day.split('-').map(Number);
  const start = new Date(y, m - 1, d);
  if (dayKey(start) !== day) throw new Error('Invalid calendar date');
  // Local dates can be 23 or 25 hours long.
  const end = month ? new Date(y, m, 1) : new Date(y, m - 1, d + 1);
  return { start: start.getTime(), end: end.getTime() };
}

// A reply can include a full decision card or a machine-generated selection.
// Search only the actual response. Preserve ordinary hand-written blockquotes.
function replyBody(content: string) {
  if (!content.startsWith('>')) return content;
  const lines = content.split(/\r?\n/);
  let n = 0;
  while (lines[n]?.startsWith('>')) n++;
  if (lines[n]?.trim()) return content;
  const generated = lines.slice(0, n).some(line =>
    /^>\s*\[(?:decision|followup|task|task-review|schedule|briefing|session|process):[^\]]+\]/.test(line))
    || (n > 1 && /^> #\d+ .+[：:]\s*$/.test(lines[0]))
    || (n > 2 && lines[1] === '>' && /^> (?:从对话中引用的片段（请针对这些片段回答）：|Quoted excerpts from the conversation \(reply to these\):|回复以下消息：|Replying to the following messages:)$/.test(lines[0]));
  return generated ? lines.slice(n).join('\n').trim() : content;
}

// Cards are snapshots in history. Keep the prose and visible label, never
// offer the original action again or include its data in a new quotation.
function historyReply(raw: string, zh: boolean): string {
  const card = zh ? '互动卡片' : 'Interactive card';
  const labels = splitTokenCardMessageSegments(raw).map(segment => {
    if (segment.kind === 'markdown') return segment.content;
    if (segment.kind === 'token-card') return '[' + segment.data.symbol + (zh ? ' 行情快照' : ' price snapshot') + ']';
    if (segment.kind.startsWith('orderbook-')) return zh ? '[订单簿快照]' : '[Order book snapshot]';
    return '[' + card + ']';
  });
  return labels.join('\n\n')
    .replace(/^[ \t]{0,3}\x60{3}[ \t]*(?:pay-?card|mobile-page(?:-card)?|[\w-]+-card(?:-group)?)[ \t]*\r?\n[\s\S]*?(?:^[ \t]{0,3}\x60{3}[ \t]*\r?$|(?![\s\S]))/gmi, '[' + card + ']')
    .replace(/!?\[([^\[\]\n]+)\]\([^\n)]*\)/g, '$1');
}

// Keep the search projection separate from the transcript. Neither private
// model context nor routing metadata is returned to the history drawer.
function visibleContent(type: string, raw: string, metadata: unknown, zh: boolean): string {
  let meta: Record<string, unknown> = {};
  if (metadata != null) {
    try { meta = JSON.parse(String(metadata)); } catch { return ''; }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return '';
  }
  if (meta.isDelegationInternal || meta.isThinking || meta.isStreaming || meta.turnAckReply
    || meta.waitingReassurance || meta.narration || meta.sessionChapterDivider
    || (meta.origin && meta.origin !== 'user' && meta.origin !== 'quick_action')
    || (meta.sourceChannel && meta.sourceChannel !== 'cowork_ui')) return '';

  let content = raw.trim();
  if (/^(?:来自[^\n<>]{1,120}的信息：)?<(?:studio_proactive_briefing|studio_back_office_supervision|active_studio_briefing|cross_session_message|twin_delegation|longterm_heartbeat)\b|\[ORCH-NOTIFY\]/i.test(content)) return '';
  if (type === 'user') {
    const envelope = /^<owner_message>([\s\S]*)<\/owner_message>$/.exec(content);
    if (envelope) content = envelope[1].trim().replace(/^This turn was opened by the human OWNER[^\n]*\r?\n\r?\n/, '');
    return replyBody(content);
  }
  return historyReply(content, zh);
}

const columns = 'id, session_id, type, created_at, content, metadata, COALESCE(sequence,0), ROWID';
const ownerSessions = `SELECT id FROM cowork_sessions
  WHERE metabot_id=? AND session_type='browser' AND COALESCE(assistant_mode,1)=1
    AND COALESCE(auto_origin,'')='' AND COALESCE(hidden_from_session_list,0)=0
    AND archived_at IS NULL`;

function entry(row: unknown[], keyword: string, zh: boolean): Entry | null {
  const [id, sessionId, type, timestamp, raw, metadata, sequence, rowId] = row;
  if ((type !== 'user' && type !== 'assistant') || typeof raw !== 'string') return null;
  const content = visibleContent(type, raw, metadata, zh);
  if (!content || (keyword && !content.toLowerCase().includes(keyword))) return null;
  return {
    message: { id: String(id), sessionId: String(sessionId), type, timestamp: Number(timestamp), content },
    sequence: Number(sequence), rowId: Number(rowId),
  };
}

function compare(a: Entry, b: Entry) {
  return a.message.timestamp - b.message.timestamp || a.sequence - b.sequence || a.rowId - b.rowId;
}

export function readStudioChatHistory(db: SqliteDatabase, input: StudioChatHistoryQuery, zh = false): StudioChatHistoryPage {
  const cursors = [input?.before, input?.after, input?.around].filter(id => id !== undefined);
  if (!Number.isSafeInteger(input?.metabotId) || input.metabotId <= 0
    || (input.sender !== undefined && input.sender !== 'user' && input.sender !== 'assistant')
    || (input.keyword !== undefined && (typeof input.keyword !== 'string' || input.keyword.length > 512))
    || (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit <= 0))
    || cursors.length > 1 || cursors.some(id => typeof id !== 'string' || !id || id.length > 256)) {
    throw new Error('Invalid Studio history query');
  }
  const keyword = input.keyword?.trim().toLowerCase() || '';
  // SQLite's built-in lower() folds ASCII only. Narrow common searches before
  // crossing the SQLite/JS boundary, then always match the displayed text.
  // Keep Markdown links: projecting their labels can join adjacent words.
  const prefilter = keyword && /^[\x20-\x7e\u3400-\u9fff]+$/.test(keyword);
  const limit = Math.min(input.limit ?? 40, 100);
  const day = input.day === undefined ? undefined : calendarRange(input.day, false);
  const month = input.month === undefined ? undefined : calendarRange(input.month, true);

  // Match isStudioOwnerSessionSummary. An absent legacy marker is distinct
  // from an explicit non-assistant browser row. Never infer missing ownership.
  const sessions = db.exec(ownerSessions, [input.metabotId])[0]?.values.map(row => String(row[0])) ?? [];

  let anchor: Entry | null = null;
  if (cursors.length) {
    const row = db.exec(`SELECT ${columns} FROM cowork_messages
      WHERE id=? AND session_id IN (${ownerSessions})`, [cursors[0], input.metabotId])[0]?.values[0];
    if (row) anchor = entry(row, keyword, zh);
    if (!anchor || (input.sender && anchor.message.type !== input.sender)
      || (day && (anchor.message.timestamp < day.start || anchor.message.timestamp >= day.end))) {
      throw new Error('Studio history message unavailable');
    }
  }

  // Walk each existing (session_id, created_at, sequence, ROWID) index in
  // bounded chunks. Merge only the nearest page, never whole transcripts.
  function scan(session: string, range: Range | undefined, newer: boolean, from: Entry | null,
    count: number, days?: Set<string>) {
    const order = newer ? 'ASC' : 'DESC';
    const found: Entry[] = [];
    let boundary = from && [from.message.timestamp, from.sequence, from.rowId];
    let end = range?.end;
    while (found.length < count) {
      const where = ['session_id=?', input.sender ? 'type=?' : "type IN ('assistant','user')"];
      const args: unknown[] = [session];
      if (input.sender) args.push(input.sender);
      if (prefilter) {
        const text = /[a-z]/.test(keyword) ? 'lower(content)' : 'content';
        where.push(`(instr(${text},?)>0 OR (type='assistant' AND (instr(content,'](')>0 OR instr(content,char(96,96,96))>0)))`);
        args.push(keyword);
      }
      if (range) {
        where.push('created_at >= ? AND created_at < ?');
        args.push(range.start, end);
      }
      if (boundary) {
        where.push(`(created_at,COALESCE(sequence,0),ROWID) ${newer ? '>' : '<'} (?,?,?)`);
        args.push(...boundary);
      }
      const rows = db.exec(`SELECT ${columns} FROM cowork_messages WHERE ${where.join(' AND ')}
        ORDER BY created_at ${order}, COALESCE(sequence,0) ${order}, ROWID ${order} LIMIT 64`, args)[0]?.values;
      if (!rows?.length) break;
      const last = rows[rows.length - 1];
      boundary = [Number(last[3]), Number(last[6]), Number(last[7])];
      for (const row of rows) {
        if (days && Number(row[3]) >= end) continue;
        const candidate = entry(row, keyword, zh);
        if (!candidate) continue;
        if (days) {
          // Skip the rest of a day once a single matching message proves it.
          const date = new Date(candidate.message.timestamp);
          days.add(dayKey(date));
          end = date.setHours(0, 0, 0, 0);
        } else {
          found.push(candidate);
          if (found.length === count) break;
        }
      }
      if (rows.length < 64) break;
    }
    return found;
  }

  function nearest(newer: boolean) {
    const best: Entry[] = [];
    for (const session of sessions) {
      best.push(...scan(session, day, newer, anchor, limit + 1));
      best.sort(newer ? compare : (a, b) => compare(b, a));
      if (best.length > limit + 1) best.length = limit + 1;
    }
    return best;
  }

  const days = new Set<string>();
  if (month) for (const session of sessions) scan(session, month, false, null, 1, days);
  const activeDays = [...days].sort();
  const older = input.after ? [] : nearest(false);
  const newer = input.before || !anchor ? [] : nearest(true);
  const focus = input.around ? [anchor.message] : [];
  const capacity = limit - focus.length;
  const takeOlder = Math.min(older.length, Math.max(Math.ceil(capacity / 2), capacity - newer.length));
  const takeNewer = Math.min(newer.length, capacity - takeOlder);
  return {
    messages: [
      ...newer.slice(0, takeNewer).reverse().map(e => e.message),
      ...focus,
      ...older.slice(0, takeOlder).map(e => e.message),
    ],
    hasOlder: !!input.after || older.length > takeOlder,
    hasNewer: !!input.before || newer.length > takeNewer,
    activeDays,
  };
}
