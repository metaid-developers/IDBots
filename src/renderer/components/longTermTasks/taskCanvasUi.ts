import { i18nService } from '../../services/i18n';
import type {
  LongTermActor,
  LongTermColumn,
  LongTermEventKind,
  LongTermParticipant,
  LongTermSubtask,
  LongTermSubtaskStatus,
  LongTermTaskSummary,
  TaskSessionLinkRole,
} from '../../types/longTermTask';

export const COLUMN_DOT_CLASS: Record<LongTermColumn, string> = {
  waiting_owner: 'bg-amber-400',
  in_progress: 'bg-sky-400',
  waiting_external: 'bg-violet-400',
  defining: 'bg-slate-400 dark:bg-slate-400',
  paused: 'bg-zinc-400 dark:bg-zinc-500',
  done: 'bg-emerald-400',
};

export const COLUMN_BAR_CLASS: Record<LongTermColumn, string> = {
  waiting_owner: 'bg-amber-400',
  in_progress: 'bg-sky-400',
  waiting_external: 'bg-violet-400',
  defining: 'bg-slate-400',
  paused: 'bg-zinc-400 dark:bg-zinc-500',
  done: 'bg-emerald-400',
};

export const COLUMN_BADGE_CLASS: Record<LongTermColumn, string> = {
  waiting_owner: 'border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300',
  in_progress: 'border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300',
  waiting_external: 'border-violet-500/35 bg-violet-500/12 text-violet-700 dark:text-violet-300',
  defining: 'border-slate-400/35 bg-slate-500/10 text-slate-600 dark:text-slate-300',
  paused: 'border-zinc-400/35 bg-zinc-500/10 text-zinc-600 dark:text-zinc-400',
  done: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
};

export const SUBTASK_STATUS_CHIP_CLASS: Record<LongTermSubtaskStatus, string> = {
  accepted: 'border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  in_progress: 'border-sky-500/30 bg-sky-500/12 text-sky-700 dark:text-sky-300',
  waiting_owner: 'border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-300',
  waiting_external: 'border-violet-500/30 bg-violet-500/12 text-violet-700 dark:text-violet-300',
  pending: 'border-[#dde3ec] bg-[#f1f5f9] text-[#64748b] dark:border-[#2a3b52] dark:bg-[#1b293d] dark:text-[#94a3b8]',
  rejected: 'border-red-500/35 bg-red-500/12 text-red-600 dark:text-red-400',
  skipped: 'border-[#dde3ec] bg-[#f1f5f9] text-[#94a3b8] line-through dark:border-[#2a3b52] dark:bg-[#1b293d] dark:text-[#64748b]',
};

export const SUBTASK_NODE_CLASS: Record<LongTermSubtaskStatus, string> = {
  accepted: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
  in_progress: 'border-sky-500/50 bg-sky-500/15 text-sky-600 dark:text-sky-400',
  waiting_owner: 'border-amber-500/60 bg-amber-500/20 text-amber-700 dark:text-amber-300',
  waiting_external: 'border-violet-500/45 bg-violet-500/15 text-violet-600 dark:text-violet-300',
  pending: 'border-[#d5dde8] bg-white text-[#64748b] dark:border-[#2c3e58] dark:bg-[#131e2f] dark:text-[#7c90aa]',
  rejected: 'border-red-500/50 bg-red-500/15 text-red-600 dark:text-red-400',
  skipped: 'border-[#d5dde8] bg-[#f1f5f9] text-[#94a3b8] dark:border-[#27364d] dark:bg-[#131e2f] dark:text-[#5c708a]',
};

export const SESSION_ROLE_CLASS: Record<TaskSessionLinkRole, string> = {
  origin: 'border-[#ffdc51]/45 bg-[#ffdc51]/15 text-[#7a5d00] dark:text-[#ffdc51]',
  discussion: 'border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300',
  worker_exec: 'border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300',
  supervision: 'border-violet-500/35 bg-violet-500/12 text-violet-700 dark:text-violet-300',
  channel_bridge: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
};

export function sessionRoleLabel(role: TaskSessionLinkRole): string {
  return i18nService.t(`longTermTask.sessions.role.${role}`);
}

export function formatBudgetCompact(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const hours = minutes / 60;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)}h`;
}

// The host stores the proposal marker in the wait note, outside the owner's brief.
export function taskWaitBrief(note?: string | null) {
  const raw = note?.trim() ?? '';
  const text = raw.replace(/^acceptance proposed:\s*/i, '');
  return { text, proposal: raw !== text };
}

export function formatShortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

export function resolveParticipant(
  participants: LongTermParticipant[],
  metabotId: number | null | undefined,
): LongTermParticipant | null {
  if (typeof metabotId !== 'number') return null;
  return participants.find((p) => p.id === metabotId) ?? null;
}

export function formatActorLabel(actor: LongTermActor, participants: LongTermParticipant[]): string {
  if (actor === 'owner') return 'Owner';
  if (actor === 'twin') return 'TwinBot';
  if (actor === 'system') return 'System';
  if (actor.startsWith('worker:')) {
    const id = Number(actor.slice('worker:'.length));
    const found = Number.isFinite(id) ? participants.find((p) => p.id === id) : null;
    return found ? found.name : `Bot #${actor.slice('worker:'.length)}`;
  }
  return actor;
}

export function formatEventKindBadge(kind: LongTermEventKind): { label: string; dotClass: string } {
  switch (kind) {
    case 'accepted':
    case 'completed':
      return { label: kind, dotClass: 'bg-emerald-400' };
    case 'waiting':
    case 'proposed':
      return { label: kind, dotClass: 'bg-amber-400' };
    case 'rejected':
      return { label: kind, dotClass: 'bg-red-400' };
    case 'began':
    case 'progress':
    case 'submitted':
    case 'assigned':
      return { label: kind, dotClass: 'bg-sky-400' };
    case 'late_submission':
      return { label: i18nService.t('longTermTask.lateSubmission'), dotClass: 'bg-slate-400' };
    case 'paused':
    case 'skipped':
      return { label: kind, dotClass: 'bg-zinc-400' };
    default:
      return { label: kind, dotClass: 'bg-slate-400' };
  }
}

export function jumpToCoworkSession(sessionId: string): void {
  if (!sessionId) return;
  window.dispatchEvent(new CustomEvent('cowork:viewSession', { detail: { sessionId } }));
}

export function openTaskDiscussionDraft(
  task: Pick<LongTermTaskSummary, 'id' | 'title'>,
  subtask: Pick<LongTermSubtask, 'id' | 'title'> | null,
  edit = false,
): void {
  const key = edit ? 'longTermTask.editDraft' : 'longTermTask.openSessionDraft';
  const text = i18nService
    .t(key)
    .replace('{title}', task.title)
    .replace('{subtask}', subtask?.title ?? '')
    .replace('{taskId}', task.id)
    .replace('{subtaskId}', subtask?.id ?? '');
  window.dispatchEvent(new CustomEvent('cowork:newChatWithDraft', { detail: { text } }));
}

export function openEvidenceUri(uri: string): void {
  if (/^(pin|metaapp|metafile):\/\//.test(uri)) {
    window.dispatchEvent(new CustomEvent('botBrowser:openUri', { detail: { uri } }));
    return;
  }
  if (/^https?:\/\//i.test(uri)) {
    window.open(uri, '_blank', 'noopener,noreferrer');
  }
}
