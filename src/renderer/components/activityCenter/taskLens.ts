import type { ActivityProcess } from '../../types/activityCenter';
import type { TaskCollaboration } from '../../types/taskCollaboration';
import type { LongTermTaskSummary } from '../../types/longTermTask';
import type { ActivityRow } from './model';
import { processStatus } from './processList';

export const scopes = ['mine', 'joined', 'background', 'records'] as const;
export type TaskScope = typeof scopes[number];
export const goalScopes = ['mine','joined'] as const;
export type TaskPage = 'overview' | 'execution';
export type TaskManager = (id: string, scope: 'local' | 'host' | 'guest' | 'meta') => void;

export const channelsFor = (p: ActivityProcess) => p.collaborations ?? (p.collaboration ? [p.collaboration] : []);

export function collaborationRoute(c: TaskCollaboration): Parameters<TaskManager> {
  return [String(c.target.id), c.target.kind === 'membership' ? 'guest' : c.target.kind === 'metaTask' ? 'meta'
    : c.source === 'local' ? 'local' : 'host'];
}

// The index is a projection of existing ledgers. Never join by title, bot name,
// the active persona or a conversation shared by several Studio requests.
export function taskAliases(p: ActivityProcess) {
  const refs = new Set<string>(p.aliases);
  for (const member of p.family ?? []) refs.add('task:' + member.taskId);
  for (const c of channelsFor(p)) {
    if (c.orchestrationId) refs.add('orchestration:' + c.orchestrationId);
    if (c.target.kind === 'metaTask') refs.add('metatask:' + c.target.id);
    if (c.target.kind === 'group') refs.add('group:' + c.target.id);
    if (c.target.kind === 'membership' && c.groupId) refs.add('openteam:' + c.groupId);
  }
  refs.delete(p.id);
  return refs;
}

export function taskScope(p: ActivityProcess): TaskScope {
  if (p.kind === 'collaboration') return p.collaboration?.role === 'participant' ? 'joined' : 'mine';
  if (p.kind === 'task') return p.responsibility?.automatic ? 'background' : 'mine';
  if (p.kind === 'schedule' && p.schedule) {
    return !p.schedule.autonomous && ['human','studio','chat'].includes(p.schedule.source) ? 'mine' : 'background';
  }
  if (p.kind === 'surf' || p.kind === 'dream') return 'background';
  if (p.kind === 'orchestration' && !p.id.startsWith('orchestration:session:')) return 'mine';
  return 'records';
}

export function taskTier(p: ActivityProcess, cards: Map<string, LongTermTaskSummary>) {
  if (p.kind !== 'task') return '';
  const task = cards.get(p.focusTaskId ?? p.id.slice(5));
  return task && typeof task.isLongTerm === 'boolean' ? task.isLongTerm ? 'long' : 'regular' : '';
}

export function hasTask(p: ActivityProcess) {
  const scope = taskScope(p);
  return scope === 'mine' || scope === 'joined';
}

export function groupTasks(rows: ActivityRow[]) {
  const groups: Record<TaskScope, ActivityRow[]> = { mine:[], joined:[], background:[], records:[] };
  for (const row of rows) if (row.process) groups[taskScope(row.process)].push(row);
  return groups;
}

// Responsibility for the next move is independent of the coordinator, a
// completed run and the authority to make a decision. This cannot grant access.
export function taskPhase(p: ActivityProcess) {
  if (p.blocker || p.decisions.length) return processStatus(p);
  if (p.kind === 'task' && p.state === 'active') {
    const r = p.responsibility;
    if (p.workers?.some(w => w.runState === 'running')) return 'working';
    if (p.workers?.some(w => w.runState === 'queued')) return 'queued';
    if (r?.pendingReview) return 'verifying';
    if (r?.focus?.status === 'waiting_external' && !r.active.length) return 'waiting_external';
    if (r?.focus?.status === 'rejected') return 'revising';
    if (r?.focus?.interrupted) {
      const id = p.focusTaskId ?? p.id.slice(5);
      return p.runs?.some(run => run.kind === 'supervision' && run.taskId === id && run.state === 'running')
        ? 'resuming' : 'interrupted';
    }
    if (r?.active.length) return 'assigned';
    // Earlier failed or interrupted attempts remain in the execution log.
    // They do not prevent an accepted input from reaching final assembly.
    if (p.localGrant === 'active' && p.steps && p.steps.accepted > 0 && p.steps.accepted + 1 === p.steps.total
        && r?.focus?.status === 'in_progress' && !r.focus.assignee && p.runs?.some(run =>
          run.kind === 'supervision' && run.taskId === (p.focusTaskId ?? p.id.slice(5)) && run.state === 'running')) {
      return 'consolidating';
    }
    if (p.workers?.length && p.workers.every(w => w.runState === 'completed')) return 'consolidating';
  }
  if (p.state === 'done' && p.unverifiedReport && !p.twinAcceptance) return 'unverified';
  if (p.kind === 'task' && p.state === 'done' && p.deliveryUnavailable) return 'unavailable';
  if (p.kind === 'collaboration' && p.collaboration?.role === 'participant' && p.state === 'review') return 'hostReview';
  return processStatus(p);
}

export function responsibilityText(p: ActivityProcess, zh: boolean) {
  const t = (en: string, cn: string) => zh ? cn : en;
  const r = p.responsibility;
  const coordinator = r?.coordinator?.name || p.collaboration?.coordinator || p.actor;
  const who = r?.conflicting ? t('Multiple coordinators','多位协调者') : coordinator ||
    (r?.channel === 'studio' || p.origin === 'Twin' ? 'Twin' : t('Unrecorded','未记录'));
  const phase = taskPhase(p);
  const names = (people: { name: string }[] = []) =>
    [...new Set(people.map(person => person.name).filter(Boolean))].join(zh ? '、' : ', ');
  // The first unaccepted step may already be on the reviewer's desk.
  // Take the current title and its actors from the same live attempts.
  if (p.kind === 'task' && p.state === 'active' && (phase === 'working' || phase === 'queued')
      && !p.decisions.length && !p.blocker) {
    const live = p.workers?.filter(w => w.runState === 'running' || w.runState === 'queued') ?? [];
    const running = names(live.filter(w => w.runState === 'running'));
    const queued = names(live.filter(w => w.runState === 'queued'));
    const activity = [
      running && t('Working', '执行中') + ' · ' + running,
      queued && t('Queued', '已排队') + ' · ' + queued,
    ].filter(Boolean).join(' / ');
    return { who, next: names(live), focus: live.length === 1 ? live[0].title : undefined, activity };
  }
  let next = '';
  const choice = p.decisions.find(d => d.replyState !== 'processing');
  if (choice) next = choice.collaboration ? t('You · review in the group', '你 · 前往群任务审核')
    : choice.id.startsWith('task-review:') ? t('You · review this step', '你 · 核对当前步骤')
    : t('You · see Notifications', '你 · 去通知中心决定');
  else if (p.trade && (phase === 'waiting_external' || p.blocker) && p.trade.status !== 'verified') {
    next = ['expired','denied','not_submitted'].includes(p.trade.status)
      ? t('A new request requires a fresh quote and approval.', '如需继续，须重新核价并授权。')
      : t('Check the order and wallet records. Do not resubmit.', '等待核对订单和钱包记录，请勿重复提交。');
  }
  else if (p.blocker) next = t('You · help resume in Studio', '你 · 在 Studio 恢复任务');
  else if (phase === 'processingReply') next = t('Twin is processing your reply','Twin 正在处理回复');
  else if (phase === 'hostReview') next = t('The host reviews the submission','由主办方验收');
  else if (phase === 'waiting_external') next = t('Waiting for an external update','等待外部进展');
  else if (phase === 'verifying') next = zh ? who + ' 复核 ' + r?.pendingReview + ' 份提交' : who + ' · review ' + r?.pendingReview + ' submissions';
  else if (phase === 'resuming') next = zh ? who + ' 正在核对退出前的进度' : who + ' is checking progress before restart';
  else if (phase === 'interrupted') next = zh ? '应用退出，等待 ' + who + ' 接续' : 'Desktop closed · awaiting ' + who;
  else if (phase === 'assigned' || phase === 'working') next = names(r?.active) || who;
  else if (phase === 'consolidating' && p.localGrant === 'active') next = zh ? who + ' 正在汇总终稿' : who + ' is preparing the final report';
  else if (phase === 'consolidating') next = t('Follow up on the remaining steps','继续核对剩余步骤') + ' · ' + who;
  else if (phase === 'reconciling') next = t('Related work is still open','关联工作仍在进行');
  else if (phase === 'paused') next = t('Paused until resumed','已暂停，等待恢复');
  else if (p.kind === 'task' && p.state === 'active') next = r?.focus?.assignee?.name || who;
  let focus = p.kind === 'task' && !['done','cancelled'].includes(p.state) && !p.decisions.length && !p.blocker
    ? r?.focus?.title : undefined;
  if (r?.focus?.status === 'waiting_external' && ['verifying','assigned'].includes(phase)) focus = undefined;
  return { who, next, focus };
}
