import type { ActivityProcess, ActivityRun, ActivitySnapshot } from '../../types/activityCenter';
import { buildRows, workerProcess } from './model';
import { findTaskTarget } from './TaskNavigation';
import { scheduleFilter } from './processList';
import { filterBackground } from './BackgroundSummary';

export type ProcessTarget = { kind:'parent'|'session'|'run'; key:string; verifying?:boolean }
  | { kind:'trade'; key:string; runId?:string };
export function tradeTarget(ownerId:string, runId?:string):ProcessTarget {
  return {kind:'trade',key:ownerId,runId};
}
// Studio prefixes the same attempt during Twin verification. Queued jobs
// can already have an attempt ID before the worker session is assigned.
export function workerTarget(sessionId:string, attemptId?:string):ProcessTarget {
  if (!attemptId) return {kind:'session',key:sessionId};
  if (attemptId.startsWith('verify:')) return {kind:'run',key:'worker:'+attemptId.slice(7),verifying:true};
  return {kind:'run',key:'worker:'+attemptId};
}

export type LedgerTab = 'runs'|'rules'|'events';
export type RunPhase = 'live'|'queued'|'waiting'|'interrupted'|'failed'|'finished'|'skipped'|'other';
export type Entry = { id:string; owner:ActivityProcess; run?:ActivityRun };

export function runPhase(state:string): RunPhase {
  switch (state) {
    case 'running': case 'in_progress': case 'recovering': return 'live';
    case 'queued': case 'pending': return 'queued';
    case 'waiting_owner': case 'waiting_external': return 'waiting';
    case 'terminal-failed': case 'failed': case 'error': case 'timeout': case 'timed_out': case 'crashed': case 'error_retried': return 'failed';
    case 'interrupted': return 'interrupted';
    case 'skipped': return 'skipped';
    case 'done': case 'success': case 'completed': case 'completed_empty': case 'cancelled': case 'canceled': case 'stopped': return 'finished';
    default: return 'other';
  }
}

// Each execution appears once, regardless of the number of task aliases or
// notifications referencing it. A waiting goal or armed timer isn't a run.
export function processLedger(snapshot:ActivitySnapshot) {
  const parents = buildRows(snapshot,'process');
  const rules = parents.filter(r => r.process?.kind === 'schedule' && r.process.schedule);
  const events = parents.flatMap(({process:p}) => p && (p.trade || p.runs?.length || (p.kind !== 'system' && p.kind !== 'order'))
    ? [{id:p.id,owner:p}] : []).sort((a,b) => b.owner.at - a.owner.at);
  const seen = new Map<string,Entry>();
  const conflicts = new Set<string>();
  for (const {owner} of events) for (const run of owner.runs ?? []) {
    if (!run.id) continue;
    const previous = seen.get(run.id);
    if (previous && previous.owner.id !== owner.id) conflicts.add(run.id);
    if (!previous || run.at > previous.run!.at) seen.set(run.id,{id:run.id,owner,run});
  }
  for (const key of conflicts) seen.delete(key);
  const rank = {live:0,queued:1,waiting:2,interrupted:2,failed:2,finished:2,skipped:2,other:2};
  const runs = [...seen.values()].sort((a,b) => rank[runPhase(a.run!.state)] - rank[runPhase(b.run!.state)]
    || b.run!.at - a.run!.at || a.id.localeCompare(b.id));
  return {parents,rules,events,runs};
}

type Ledger = ReturnType<typeof processLedger>;
export function ruleEntries(ledger:Ledger, period:string) {
  return filterBackground(ledger.rules,period).flatMap(r => r.process ? [{id:r.key,owner:r.process}] : [])
    .sort((a,b) => Number(b.owner.state === 'running') - Number(a.owner.state === 'running')
      || (a.owner.next || Infinity) - (b.owner.next || Infinity) || b.owner.at - a.owner.at);
}

export type Located = { tab: LedgerTab; id?:string; owner?:string; period?:string; missing?:boolean };
export function matchesProcessSession(run: ActivityRun | undefined, id: string): boolean {
  return Boolean(id) && ((run?.kind === 'worker' && run.sessionId === id)
    || (run?.kind === 'supervision' && run.id === 'supervision:' + id));
}

export function processPermissionLabel(processes: ActivityProcess[], id: string): string | null {
  const matches = processes.flatMap(owner => (owner.runs ?? [])
    .filter(run => matchesProcessSession(run, id)).map(run => ({owner,run})));
  if (matches.length !== 1) return null;
  const {owner,run} = matches[0];
  return [run.actor, owner.family?.find(member => member.taskId === run.taskId)?.title || owner.title]
    .filter(Boolean).join(' · ');
}

export function locateProcess(ledger:Ledger,target:ProcessTarget|null):Located {
  if (!target) return {tab:'runs'};
  const missing:Located = {tab:'runs',missing:true};
  if (!target.key) return missing;
  // A task can have many worker executions. An order links to its own run
  // only, never the first live worker or a different trade on the same task.
  if (target.kind === 'trade') {
    if (!target.runId) return ledger.events.some(e => e.id === target.key && e.owner.trade)
      ? {tab:'events',id:target.key} : missing;
    const entry = ledger.runs.find(e => e.owner.id === target.key && e.id === target.runId && e.run?.kind === 'orderbook');
    return entry ? {tab:'runs',owner:entry.owner.id,id:entry.id} : missing;
  }
  const specific = target.kind === 'session'
    ? ledger.runs.filter(e => matchesProcessSession(e.run, target.key))
    : target.kind === 'run' ? ledger.runs.filter(e => e.id === target.key) : [];
  if (specific.length === 1) {
    const attempt = specific[0];
    const owner = attempt.owner.id;
    if (target.verifying && attempt.run?.kind === 'worker' && attempt.owner.kind === 'task') {
      // A board card can collect multiple revisions with separate supervisors.
      const supervisors = ledger.runs.filter(e => e.owner.id === owner && e.run?.kind === 'supervision'
        && e.run.taskId === attempt.run?.taskId && runPhase(e.run.state) === 'live');
      if (supervisors.length === 1) return {tab:'runs',id:supervisors[0].id,owner};
    }
    return {tab:'runs',id:attempt.id,owner};
  }
  // Never silently fall back to a different attempt. Older links containing
  // just a session may open its unique activity record, never a guessed run.
  if (target.kind === 'run' || specific.length > 1) return missing;
  const p = (target.kind === 'session' ? workerProcess(ledger.parents,target.key)
    : findTaskTarget(ledger.parents,target.key))?.process;
  if (!p) return missing;
  if (p.kind === 'schedule' && p.schedule) {
    return {tab:'rules',id:p.id,period:filterBackground(ledger.rules,'past').some(r => r.key === p.id) ? 'past' : ''};
  }
  const related = ledger.runs.find(e => e.owner.id === p.id);
  if (target.kind === 'parent' && related) return {tab:'runs',owner:p.id,id:related.id};
  return ledger.events.some(e => e.id === p.id) ? {tab:'events',id:p.id} : missing;
}

// A link from Studio names the Worker whose settlement woke the Twin. Once
// the matching supervisor has actually been displayed, its record remains
// the reading target across retries. A stale first snapshot may only contain
// the Worker, so keep resolving that fallback until the supervisor arrives.
// ProcessCenter remounts on a new route. Pin identifiers only, not row data.
export function processReadingTarget(target:ProcessTarget|null, located:Located): Located | null {
  if (!target || located.tab !== 'runs' || !located.owner || !located.id || located.missing) return null;
  if (target.kind === 'parent' || (target.kind === 'run' && target.verifying && target.key !== located.id)) {
    return located;
  }
  return null;
}

// The renderer cannot reconstruct attempt sequences from timestamps or
// titles. Follow only the exact successor computed by the managed subtask.
export function continuationEntry(ledger:Ledger, entry?:Entry): Entry | undefined {
  const previous = entry?.run;
  if (!entry || previous?.kind !== 'worker' || previous.state !== 'interrupted'
      || !previous.taskId || !previous.continuedByRunId || !previous.attemptNumber) return;
  const ordinal = previous.attemptNumber + 1;
  return ledger.runs.find(next => next.id === previous.continuedByRunId && next.owner.id === entry.owner.id
    && next.run?.kind === 'worker' && next.run.taskId === previous.taskId
    && next.run.attemptNumber === ordinal);
}

export function ruleOrigin(p: ActivityProcess) {
  if (p.schedule?.autonomous) return scheduleFilter(p) || 'autonomous';
  return p.schedule && ['studio','chat','human'].includes(p.schedule.source) ? 'personal' : 'otherRules';
}

export function matchEntry({owner:p,run}:Entry, query:string) {
  const q = query.trim().toLowerCase();
  return !q || [p.title,p.origin,p.actor,p.id,run?.actor,run?.title,run?.id,run?.detail,
    !run ? p.trade?.headline : undefined, !run ? p.trade?.detail : undefined,
    p.schedule?.purpose,p.schedule?.result,p.schedule?.expected,p.schedule?.historicalRequest,
    ...p.followUps?.map(h => h.summary) ?? [],...p.aliases ?? []].some(text => text?.toLowerCase().includes(q));
}
