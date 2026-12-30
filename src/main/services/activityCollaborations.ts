import type { SqliteDatabase } from '../sqliteTypes';
import type { ActivityDecision, ActivityProcess } from '../../renderer/types/activityCenter';
import type { TaskCollaboration } from '../../renderer/types/taskCollaboration';
import { excerpt } from './scheduleContext';

type Row = Record<string, string>;
type Status = TaskCollaboration['status'];
type Gate = NonNullable<TaskCollaboration['ownerRequest']>;

function query(db: SqliteDatabase, sql: string): Row[] {
  const result = db.exec(sql)[0];
  return result?.values.map(row => Object.fromEntries(result.columns.map((key, i) => [key, String(row[i] ?? '')]))) ?? [];
}

// Read a whitelist of columns, including on installations predating the optional
// ledgers. Identifiers and predicates come exclusively from the calls below.
function read(db: SqliteDatabase, table: string, required: string, optional = '', where = ''): Row[] {
  const columns = new Set(query(db, 'PRAGMA table_info(' + table + ')').map(r => r.name));
  if (!required.split(',').every(column => columns.has(column))) return [];
  const extra = optional.split(',').filter(column => columns.has(column));
  return query(db, 'SELECT ' + [required, ...extra].join(',') + ' FROM ' + table + (where && ' WHERE ' + where));
}

function at(value?: string) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number.isSafeInteger(Number(value)) ? Number(value) : 0;
  // Group ledgers use SQLite datetime('now'), in UTC without a timezone suffix.
  return Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(value)
    ? value.replace(' ', 'T') + 'Z' : value) || 0;
}

const validId = (id: string) => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));
const visible = (row: Row) => validId(row.id) && !row.archived_at && (!row.mode || row.mode === 'task');
const closed = (status: string) => status === 'done' || status === 'cancelled';

function hostGates(db: SqliteDatabase, zh = false) {
  const requests = new Map<string, Gate>();
  const groups = read(db, 'group_tasks', 'id,title,status', 'mode,archived_at,orchestration_task_id,updated_at,created_at',
    "status IN ('planning','executing','review')").filter(visible);
  if (!groups.length) return requests;
  const owned = new Set(read(db, 'studio_decision_queue', 'orchestration_task_id,status', '',
    "status IN ('queued','presenting') AND orchestration_task_id IS NOT NULL").map(row => row.orchestration_task_id));
  const checkpoints = read(db, 'group_task_checkpoints', 'id,task_id,status', 'topic,created_at', "status='open' ORDER BY id");
  const open = new Map(checkpoints.map(c => [c.task_id, c]));
  const reviews = groups.some(group => group.status === 'review')
    ? read(db, 'group_task_status_events', 'id,task_id,to_status', 'created_at',
      "to_status='review' AND task_id IN (SELECT id FROM group_tasks WHERE status='review') ORDER BY id") : [];
  const latest = new Map(reviews.map(e => [e.task_id, e]));
  for (const row of groups) {
    if (row.orchestration_task_id && owned.has(row.orchestration_task_id)) continue;
    const checkpoint = open.get(row.id);
    const event = checkpoint ?? latest.get(row.id);
    if (!checkpoint && row.status !== 'review') continue;
    const kind = checkpoint ? 'checkpoint' : 'review';
    requests.set(row.id, {
      kind, id: ['group', row.id, kind, event?.id || 'current'].join(':'),
      at: at(event?.created_at || row.updated_at || row.created_at),
      topic: checkpoint?.topic ? excerpt(checkpoint.topic, zh) || undefined : undefined,
    });
  }
  return requests;
}

export function collaborationOwnerCount(db: SqliteDatabase) {
  return hostGates(db).size;
}

// The perception service can separately mention the same checkpoint/review
// and a failed attempt to send it. Prefer the native action. Preserve failures
// with no matching gate or resolution, and never consume promoted work.
export function collaborationMirrors(db: SqliteDatabase): Set<string> {
  const mirrors = new Set<string>();
  const notices = read(db, 'proactive_follow_ups', 'id,tier,status,source_domain,canonical_key,source_marker',
    'promoted_task_id,local_metabot_id',
    "status IN ('queued','presenting') AND tier='light_decision' AND source_domain='group_task'");
  if (!notices.length) return mirrors;
  const groups = new Map(read(db, 'group_tasks', 'id,title,status', 'mode,archived_at,chair_metabot_id')
    .filter(visible).map(row => ['group_task:' + row.id, row]));
  const checkpoints = new Set(read(db, 'group_task_checkpoints', 'id,task_id,status', '',
    "status IN ('open','resolved','cancelled')").map(row => row.task_id + ':' + row.id));
  for (const notice of notices) {
    const group = groups.get(notice.canonical_key);
    if (!group || notice.promoted_task_id ||
        (notice.local_metabot_id && group.chair_metabot_id && notice.local_metabot_id !== group.chair_metabot_id)) continue;
    const match = /^gt_(review|checkpoint|report_fail):(\d+)(?::(review|\d+))?$/.exec(notice.source_marker);
    if (!match || match[2] !== group.id) continue;
    const [, kind, taskId, target] = match;
    if ((kind === 'review' && !target) || (kind === 'report_fail' && target === 'review' &&
        (group.status === 'review' || closed(group.status))) ||
        ((kind === 'checkpoint' || kind === 'report_fail') && checkpoints.has(taskId + ':' + target))) {
      mirrors.add(notice.id);
    }
  }
  return mirrors;
}

function decision(c: TaskCollaboration, title: string, goal: string, zh: boolean): ActivityDecision {
  const gate = c.ownerRequest!;
  const checkpoint = gate.kind === 'checkpoint';
  return {
    id: gate.id, at: gate.at, title, collaboration: c,
    question: checkpoint ? gate.topic || (zh ? '协作进行到检查点，请确认下一步。' : 'Decide how the team should proceed.')
      : zh ? '核对交付物后，验收还是退回修改？' : 'Review the delivery and decide whether to accept it or request changes.',
    background: goal.slice(0, 360),
    progress: checkpoint ? (zh ? '团队正等待你的决定。' : 'The team is waiting for your decision.')
      : zh ? '主持人已提交验收。' : 'The chair has requested your review.',
    next: zh ? '前往协作详情核对记录并处理。' : 'Open the collaboration to check the record and respond.',
    recommendation: '', report: '',
  };
}

function attach(p: ActivityProcess, collaboration: TaskCollaboration) {
  if (!p.collaboration) p.collaboration = collaboration;
  else (p.collaborations ??= [p.collaboration]).push(collaboration);
}

function status(value: string): Status {
  switch (value) {
    case 'planning': case 'review': case 'done': case 'cancelled': return value;
    case 'executing': return 'running';
    default: return 'waiting_external';
  }
}

// Project only local roles. Source detail views retain their own access checks,
// commands and full event history. Never join by session, title or display name.
export function attachCollaborations(db: SqliteDatabase, processes: Map<string, ActivityProcess>, zh = false) {
  const bots = new Map(read(db, 'metabots', 'id,name', 'globalmetaid').map(bot => [bot.id, bot]));
  const name = (id: string) => bots.get(id)?.name || (validId(id) ? 'Bot #' + id : '');
  const roots = new Map<string, ActivityProcess>();
  for (const p of processes.values()) {
    if (p.kind !== 'task') continue;
    roots.set(p.id.slice(5), p);
    for (const member of p.family ?? []) roots.set(member.taskId, p);
  }
  const put = (id: string, c: TaskCollaboration, title: string, time: number, actor: string, reason: string,
    parent?: ActivityProcess, run?: ActivityProcess) => {
    const origin = c.source === 'local' ? zh ? '本地群任务' : 'Local team' : c.source === 'openTeam' ? 'OpenTeam' : 'MetaTask';
    const p: ActivityProcess = parent ?? {
      sessions: [], decisions: [], logs: [], reports: [], ...run,
      kind: 'collaboration', id, actor, title, reason, origin, state: c.status, at: Math.max(time, run?.at ?? 0),
    };
    attach(p, c);
    if (parent) (p.aliases ??= []).push(id);
    if (run) (p.aliases ??= []).push(run.id);
    if (c.ownerRequest) {
      p.decisions.push(decision(c, title, reason, zh));
      p.at = Math.max(p.at, c.ownerRequest.at);
    }
    if (!parent) processes.set(id, p);
    return p;
  };

  const links = new Map(read(db, 'orchestration_tasks', 'id,longterm_task_id', '', 'longterm_task_id IS NOT NULL')
    .map(row => [row.id, roots.get(row.longterm_task_id)]));
  const groupMembers = new Map<string, Row[]>();
  for (const member of read(db, 'group_task_members', 'task_id,metabot_id', 'globalmetaid,removed_at')) {
    if (member.removed_at) continue;
    const list = groupMembers.get(member.task_id) ?? [];
    list.push(member);
    groupMembers.set(member.task_id, list);
  }
  const gates = hostGates(db, zh);
  const aliases = new Map<string, string>();
  const hostProcesses = new Map<string, ActivityProcess>();
  for (const g of read(db, 'group_tasks', 'id,title,status',
    'mode,archived_at,orchestration_task_id,group_id,display_name,goal,chair_metabot_id,created_at,updated_at,dispatch_paused_at')) {
    const key = 'orchestration:' + g.orchestration_task_id;
    const run = g.orchestration_task_id ? processes.get(key) : undefined;
    if (!visible(g)) {
      // Hiding an archived or chat group must not hide a pending Studio action.
      if (run && !run.decisions.length && !run.blocker && !run.reports.length) processes.delete(key);
      continue;
    }
    const members = groupMembers.get(g.id) ?? [];
    const chair = name(g.chair_metabot_id);
    const c: TaskCollaboration = {
      source: members.some(m => !m.metabot_id && m.globalmetaid?.trim()) ? 'openTeam' : 'local',
      role: 'host', target: { kind: 'group', id: Number(g.id) },
      status: g.dispatch_paused_at && g.status === 'executing' ? 'paused' : status(g.status),
      localBots: [...new Set([chair, ...members.map(m => name(m.metabot_id))].filter(Boolean))],
      coordinator: chair || undefined, coordinatorMetaId: bots.get(g.chair_metabot_id)?.globalmetaid || undefined,
      orchestrationId: g.orchestration_task_id || undefined, groupId: g.group_id || undefined,
      ownerRequest: gates.get(g.id),
    };
    const title = excerpt(g.display_name?.trim() || g.title, zh) || (zh ? '协作任务 ' : 'Team task ') + g.id;
    const p = put('group:' + g.id, c, title, at(g.updated_at || g.created_at),
      chair, excerpt(g.goal || '', zh), links.get(g.orchestration_task_id), run);
    hostProcesses.set(g.id, p);
    // This is a synthetic key, not an inspectable transcript.
    p.sessions = p.sessions.filter(id => id !== 'group-task:' + g.id);
    if (run) {
      processes.delete(key);
      aliases.set(key, p.id);
    }
  }
  if (aliases.size) for (const p of processes.values()) {
    if (p.sourceId) p.sourceId = aliases.get(p.sourceId) ?? p.sourceId;
  }
  const words: Record<string, string> = zh ? { owner: '你', chair: '主持人', system: '系统',
    planning: '规划中', executing: '执行中', review: '待验收', done: '已完成', cancelled: '已取消' } : {};
  for (const event of read(db, 'group_task_status_events', 'task_id,from_status,to_status,created_at',
    'actor_name,actor_kind', '1 ORDER BY created_at DESC LIMIT 1000')) {
    const p = hostProcesses.get(event.task_id);
    if (!p) continue;
    p.logs.push({ at: at(event.created_at), actor: event.actor_name || words[event.actor_kind] || event.actor_kind || p.actor,
      text: (words[event.from_status] || event.from_status) + ' → ' + (words[event.to_status] || event.to_status),
      status: status(event.to_status) });
  }

  // One guest row represents a local seat rather than a task. Prefer an active
  // seat and the latest chair-supplied status, even if a different seat left.
  const memberships = new Map<string, Row[]>();
  for (const m of read(db, 'openteam_memberships', 'id,metabot_id,group_id,status',
    'group_mode,task_title,inviter_globalmetaid,globalmetaid,created_at,left_at,activated_at,task_status,task_status_updated_at')) {
    if (!validId(m.id) || !validId(m.metabot_id) || !m.group_id.trim() ||
      (m.status !== 'active' && m.status !== 'left') || (m.group_mode && m.group_mode !== 'task')) continue;
    const list = memberships.get(m.group_id) ?? [];
    list.push(m);
    memberships.set(m.group_id, list);
  }
  for (const [groupId, seats] of memberships) {
    const active = seats.filter(m => m.status === 'active');
    const live = active.length > 0;
    const latest = (m: Row) => at(live ? m.task_status_updated_at || m.activated_at || m.created_at : m.left_at || m.created_at);
    const current = (live ? active : seats).sort((a,b) => latest(b) - latest(a) || Number(a.id) - Number(b.id));
    const m = current[0];
    const names = current.map(seat => {
      const bot = bots.get(seat.metabot_id);
      // Do not reassign a historical membership to a different local identity.
      return bot?.globalmetaid && seat.globalmetaid && bot.globalmetaid !== seat.globalmetaid
        ? 'Bot #' + seat.metabot_id : name(seat.metabot_id);
    });
    const coordinator = zh ? '主办方' : 'Host';
    const c: TaskCollaboration = {
      source: 'openTeam', role: 'participant', target: { kind: 'membership', id: Number(m.id) },
      groupId, localBots: names, coordinator, coordinatorMetaId: m.inviter_globalmetaid || undefined,
      status: live ? status(m.task_status) : 'stopped',
    };
    const title = excerpt(m.task_title || '', zh) || 'OpenTeam · ' + groupId.slice(0, 12);
    const reason = !live ? (zh ? '已退出协作' : 'Left this collaboration')
      : !m.task_status ? (zh ? '尚未收到主办方的进度' : 'Awaiting a host update')
        : zh ? '进度由主办方同步' : 'Status reported by the host';
    put('openteam:' + groupId, c, title, latest(m), names.join(zh ? '、' : ', '), reason);
  }

  // Same local-role predicate as MetaTaskProjectionStore.board. Read only a
  // small status projection from the existing cache, never run a chain sweep.
  const roster = new Map([...bots.values()].filter(b => b.globalmetaid?.trim()).map(b => [b.globalmetaid, name(b.id)]));
  if (!roster.size) return;
  const columns = new Set(query(db, 'PRAGMA table_info(metatask_task_projections)').map(row => row.name));
  if (!['root_pin_id','projection_json'].every(key => columns.has(key))) return;
  const parents = new Map<string, ActivityProcess | null>();
  for (const s of read(db, 'long_term_subtasks', 'task_id,metatask_root', '', 'metatask_root IS NOT NULL')) {
    const parent = roots.get(s.task_id);
    if (!parent) continue;
    // A shared remote dependency does not merge two distinct commissions.
    parents.set(s.metatask_root, parents.has(s.metatask_root) && parents.get(s.metatask_root) !== parent ? null : parent);
  }
  const projections = query(db, `SELECT root_pin_id, json_extract(projection_json,'$.publisher') AS publisher,
    json_extract(projection_json,'$.title') AS title, json_extract(projection_json,'$.participants') AS participants,
    json_type(projection_json,'$.taskComplete') AS completed, json_extract(projection_json,'$.lastActivityMs') AS time
    FROM metatask_task_projections WHERE CASE WHEN json_valid(projection_json)
      THEN json_extract(projection_json,'$.rootPinId') = root_pin_id ELSE 0 END`);
  for (const row of projections) {
    const root = row.root_pin_id;
    if (!root || root.length > 256 || /[\s\p{Cc}]/u.test(root) || Object.hasOwn(Object.prototype, root)
      || !row.publisher || !['true','false'].includes(row.completed)) continue;
    const host = roster.get(row.publisher);
    const names = new Set<string>(host ? [host] : []);
    try {
      const participants = JSON.parse(row.participants);
      if (!Array.isArray(participants)) continue;
      for (const participant of participants) {
        const local = roster.get(participant?.metaId);
        if (!local) continue;
        const contributions = [participant.effectiveClaims, participant.submissions, participant.verifiedContrib, participant.reviewVotes];
        if (contributions.some(n => Number.isSafeInteger(n) && n > 0)) names.add(local);
      }
    } catch { continue; }
    if (!names.size) continue;
    const c: TaskCollaboration = {
      source: 'metaTask', role: host ? 'host' : 'participant', target: { kind: 'metaTask', id: root },
      localBots: [...names], coordinator: host || (zh ? '发布方' : 'Publisher'), coordinatorMetaId: row.publisher,
      status: row.completed === 'true' ? 'done' : 'running',
    };
    put('metatask:' + root, c, excerpt(row.title, zh) || 'MetaTask · ' + root.slice(0, 12), at(row.time),
      host || c.localBots.join(zh ? '、' : ', '), zh ? '来自本地缓存的链上记录' : 'From cached chain records',
      parents.get(root) ?? undefined);
  }
}
