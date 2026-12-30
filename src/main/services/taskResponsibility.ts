import type { SqliteDatabase } from '../sqliteTypes';
import type { ActivityProcess, TaskAgent, TaskResponsibility } from '../../renderer/types/activityCenter';
import type { LongTermSubtaskStatus } from '../../renderer/types/longTermTask';
import { deriveCurrentSubtask } from '../longTermTaskStore';

type Step = {
  id: string; ordinal: number; title: string; status: LongTermSubtaskStatus; dependsOn: string[];
  assignee?: TaskAgent; submitted: boolean;
};

// Origin, not the currently selected Twin or the last chat message, determines
// who received a request. These observations grant no permission to sign off.
export function taskResponsibility(db: SqliteDatabase) {
  const columns = new Set<string>();
  const tables = ['metabots','long_term_tasks','long_term_subtasks','cowork_sessions'];
  const schema = db.exec(tables.map(t => `SELECT '${t}.'||name FROM pragma_table_info('${t}')`).join(' UNION ALL '));
  for (const [key] of schema[0]?.values ?? []) columns.add(String(key));
  const has = (key: string) => columns.has(key);
  const agents = new Map<string, TaskAgent>();
  if (has('metabots.id')) {
    const result = db.exec(`SELECT id, name, ${has('metabots.globalmetaid') ? 'globalmetaid' : 'NULL'},
      ${has('metabots.metabot_type') ? 'metabot_type' : 'NULL'} FROM metabots`);
    for (const [id, name, global, type] of result[0]?.values ?? []) {
      agents.set(String(id), { botId:Number(id), name:String(name || 'Bot #' + id),
        globalMetaId: global ? String(global) : undefined, twin:type === 'twin' });
    }
  }
  const coordinators = new Map<string, Set<string>>();
  const origins = new Map<string, { channel:string; automatic:boolean; pinned:string | null; actor?:TaskAgent }>();
  const steps = new Map<string,Step[]>();
  function delegate(key: string, botId: string) {
    if (!botId || botId === '0') return;
    const ids = coordinators.get(key) ?? new Set<string>();
    ids.add(botId);
    coordinators.set(key, ids);
  }
  if (has('long_term_tasks.id')) {
    const channel = has('long_term_tasks.origin_channel') ? 't.origin_channel' : 'NULL';
    const pinned = has('long_term_tasks.current_subtask_id') ? 't.current_subtask_id' : 'NULL';
    const session = has('long_term_tasks.origin_session_id')
      ? 'COALESCE(NULLIF(t.origin_session_id,\'\'),t.definition_session_id)' : 't.definition_session_id';
    const join = has('cowork_sessions.metabot_id') && has('cowork_sessions.auto_origin');
    const data = db.exec(`SELECT t.id, ${channel}, ${pinned}, ${join ? 's.metabot_id,s.auto_origin' : 'NULL,NULL'}
      FROM long_term_tasks t ${join ? 'LEFT JOIN cowork_sessions s ON s.id='+session : ''}`);
    for (const [id, source, pin, actor, origin] of data[0]?.values ?? []) {
      const key = 'task:' + id;
      const bot = agents.get(String(actor));
      origins.set(key, { channel: String(source || 'other'), pinned: pin ? String(pin) : null, actor:bot,
        automatic: source === 'schedule' || ['schedule','surf','dream'].includes(String(origin)) });
      if (bot?.twin) delegate(key,String(actor));
    }
  }
  const fields = ['ordinal','assignee_metabot_id','depends_on_json'].map(name =>
    has('long_term_subtasks.'+name) ? name : 'NULL AS '+name).join(',');
  function step(key:string, row:Record<string,string>) {
    const list = steps.get(key) ?? [];
    let dependsOn: string[] = [];
    try {
      const ids = JSON.parse(row.depends_on_json || '[]');
      if (Array.isArray(ids)) dependsOn = ids.filter(id => typeof id === 'string');
    } catch { /* Keep the ordinal fallback for a legacy plan. */ }
    list.push({ id:row.id, status:row.status as LongTermSubtaskStatus, ordinal:Number(row.ordinal), title:row.title,
      dependsOn, assignee:agents.get(row.assignee_metabot_id), submitted:!!row.submission_json });
    steps.set(key,list);
  }
  function describe(p: ActivityProcess): TaskResponsibility {
    const source = origins.get(p.id);
    const team = coordinators.get(p.id);
    const list = steps.get(p.id) ?? [];
    const current = deriveCurrentSubtask(source?.pinned ?? null, list);
    const active = new Map<number,TaskAgent>();
    let pendingReview = 0;
    for (const s of list) {
      if (s.status !== 'in_progress') continue;
      if (s.submitted) pendingReview++;
      else if (s.assignee) active.set(s.assignee.botId,s.assignee);
    }
    const coordinator = team?.size ? team.size === 1 ? agents.get([...team][0]) : undefined : source?.actor;
    return {
      channel: source?.channel ?? p.origin, automatic:source?.automatic, coordinator, conflicting:(team?.size ?? 0) > 1,
      focus: current ? { id:current.id, title:current.title, status:current.status, assignee:current.assignee } : undefined,
      active:[...active.values()], pendingReview,
    };
  }
  return { fields, step, delegate, describe, agents };
}
