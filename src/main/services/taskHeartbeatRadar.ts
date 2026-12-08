import type { TaskActiveRadarEntry } from '../../renderer/types/longTermTask';

export const DEFAULT_WORKER_LIVENESS_THROTTLE_MS = 5_000;

export interface RadarWorkerDelegationEntry {
  stepId: string;
  orchestrationTaskId: string;
  attemptId?: string | null;
  title: string;
  stepStatus: string;
  attemptStatus?: string | null;
  workerMetabotId: number | null;
  workerName?: string | null;
  sourceSessionId?: string | null;
  longtermTaskId?: string | null;
  updatedAt: string;
}

export interface RadarScheduledTaskEntry {
  id: string;
  taskName: string;
  enabled: boolean;
  isRunning: boolean;
  scheduleSummary: string;
  metabotId: number | null;
  botName?: string | null;
  nextRunAtMs: number | null;
  lastRunAtMs: number | null;
  lastStatus: string | null;
  lastError?: string | null;
  consecutiveErrors: number;
  fireCount: number;
  maxFires: number | null;
  originSessionId?: string | null;
}

export interface RadarGroupTaskEntry {
  id: number;
  title: string;
  status: 'planning' | 'executing' | 'review';
  chairMetabotId: number;
  chairBotName?: string | null;
  orchestrationTaskId?: string | null;
  checkpointTopic?: string | null;
  sourceSessionId?: string | null;
  updatedAt?: string | null;
}

export interface PanoramicTaskRadarSlices {
  activeDelegations?: readonly RadarWorkerDelegationEntry[];
  scheduledTasks?: readonly RadarScheduledTaskEntry[];
  groupTasks?: readonly RadarGroupTaskEntry[];
}

export interface FormatActiveTasksRadarOptions extends PanoramicTaskRadarSlices {
  currentSessionId?: string | null;
  maxItems?: number;
  maxDelegations?: number;
  maxScheduled?: number;
  maxGroupTasks?: number;
}

/**
 * Format an epoch-ms timestamp as deterministic local `YYYY-MM-DD HH:mm`.
 * Deliberately avoids relative countdowns (`"in 14m"`) so the volatile radar
 * block stays 100% byte-identical between turns when underlying SQLite state
 * has not changed (preserving DSH KV prompt cache and `coworkVolatileDedup`).
 */
export function formatDeterministicRadarLocalTimestamp(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatRadarScheduleSummary(schedule: {
  type: 'at' | 'interval' | 'cron';
  datetime?: string;
  intervalMs?: number;
  unit?: string;
  value?: number;
  expression?: string;
}): string {
  if (schedule.type === 'cron') {
    return `cron:"${String(schedule.expression ?? '').trim()}"`;
  }
  if (schedule.type === 'interval') {
    if (schedule.value != null && schedule.unit) {
      return `every ${schedule.value} ${schedule.unit}`;
    }
    const mins = Math.max(1, Math.round(Number(schedule.intervalMs ?? 60_000) / 60_000));
    return `every ${mins}m`;
  }
  const atMs = Date.parse(String(schedule.datetime ?? ''));
  const formatted = Number.isFinite(atMs) ? formatDeterministicRadarLocalTimestamp(atMs) : '';
  return `at ${formatted || String(schedule.datetime ?? '').trim()}`;
}

function cleanSingleLine(value: string | null | undefined, maxChars: number): string {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function filterStandaloneRadarDelegations(
  entries: readonly TaskActiveRadarEntry[],
  delegations: readonly RadarWorkerDelegationEntry[] | undefined,
  groupTasks?: readonly RadarGroupTaskEntry[],
): RadarWorkerDelegationEntry[] {
  if (!delegations || delegations.length === 0) return [];
  const managedIds = new Set(entries.map((e) => e.id));
  const groupOrchIds = new Set(
    (groupTasks ?? [])
      .map((g) => String(g.orchestrationTaskId ?? '').trim())
      .filter(Boolean),
  );
  return delegations.filter((d) => {
    const ltId = String(d.longtermTaskId ?? '').trim();
    if (ltId && managedIds.has(ltId)) return false;
    const orchId = String(d.orchestrationTaskId ?? '').trim();
    if (orchId && groupOrchIds.has(orchId)) return false;
    return true;
  });
}

/**
 * Deterministic fingerprint of all active tasks, delegations, schedules, and
 * group collaborations on this machine. Used by the 5-second Chief-of-Staff
 * heartbeat tick to detect background Worker/Scheduler/GroupTask SQLite writes
 * with zero LLM cost.
 */
export function computeActiveTaskWatermark(
  entries: readonly TaskActiveRadarEntry[],
  panoramic?: PanoramicTaskRadarSlices,
): string {
  const delegations = panoramic?.activeDelegations ?? [];
  const scheduled = panoramic?.scheduledTasks ?? [];
  const groups = panoramic?.groupTasks ?? [];

  if (
    entries.length === 0 &&
    delegations.length === 0 &&
    scheduled.length === 0 &&
    groups.length === 0
  ) {
    return 'empty';
  }

  const managedSig = entries
    .map(
      (e) =>
        `${e.id}:${e.stage}:${e.managedState}:${e.progress.accepted}/${e.progress.total}:` +
        `${e.currentSubtaskId ?? ''}:${e.currentSubtaskStatus ?? ''}:` +
        `${e.assigneeMetabotId ?? ''}:${e.progressNote ?? ''}:${e.updatedAt}`,
    )
    .join('|');

  if (delegations.length === 0 && scheduled.length === 0 && groups.length === 0) {
    return managedSig;
  }

  const delSig = delegations
    .map(
      (d) =>
        `del:${d.stepId}:${d.stepStatus}:${d.attemptId ?? ''}:${d.attemptStatus ?? ''}:${d.workerMetabotId ?? ''}:${d.updatedAt}`,
    )
    .join('|');
  const schedSig = scheduled
    .map(
      (s) =>
        `sched:${s.id}:${s.enabled ? 1 : 0}:${s.isRunning ? 1 : 0}:${s.nextRunAtMs ?? ''}:${s.lastRunAtMs ?? ''}:${s.lastStatus ?? ''}:${s.consecutiveErrors}:${s.fireCount}`,
    )
    .join('|');
  const groupSig = groups
    .map(
      (g) =>
        `grp:${g.id}:${g.status}:${g.checkpointTopic ?? ''}:${g.updatedAt ?? ''}`,
    )
    .join('|');

  return [managedSig, delSig, schedSig, groupSig].filter(Boolean).join('||');
}

/**
 * Render the machine-wide `<active_tasks_radar>` volatile prompt block injected
 * into Twin Bot turns across ALL channels (Studio, BotWorks, Mobile, Telegram/IM).
 * Keeps total size compact while giving Twin panoramic awareness of Managed Tasks,
 * standalone/cross-session Worker delegations, scheduled automation pulse, and
 * active Group Collaborations across all local bots.
 */
export function formatActiveTasksRadarPromptBlock(
  entries: readonly TaskActiveRadarEntry[],
  options?: FormatActiveTasksRadarOptions,
): string {
  const maxItems = Math.max(1, Math.min(25, Math.trunc(options?.maxItems ?? 16)));
  const maxDelegations = Math.max(1, Math.min(16, Math.trunc(options?.maxDelegations ?? 8)));
  const maxScheduled = Math.max(1, Math.min(16, Math.trunc(options?.maxScheduled ?? 8)));
  const maxGroupTasks = Math.max(1, Math.min(12, Math.trunc(options?.maxGroupTasks ?? 6)));

  const standaloneDelegations = filterStandaloneRadarDelegations(
    entries,
    options?.activeDelegations,
    options?.groupTasks,
  );
  const allScheduled = options?.scheduledTasks ?? [];
  const allGroups = options?.groupTasks ?? [];

  const shown = entries.slice(0, maxItems);
  const shownDelegations = standaloneDelegations.slice(0, maxDelegations);
  const shownScheduled = allScheduled.slice(0, maxScheduled);
  const shownGroups = allGroups.slice(0, maxGroupTasks);

  const totalCount =
    entries.length + standaloneDelegations.length + allScheduled.length + allGroups.length;

  if (totalCount === 0) {
    return [
      '<active_tasks_radar count="0">',
      'No open tasks, active delegations, enabled schedules, or group collaborations are currently active on this machine.',
      'Sessions are stateless interaction channels: if the owner initiates a deliverable request, create a tracked Task card via `task_create`; for recurring/timed automation use `scheduled_task_create`; for archived history use `task_search`.',
      '</active_tasks_radar>',
    ].join('\n');
  }

  const curSid = String(options?.currentSessionId ?? '').trim();
  const lines: string[] = [];

  for (const entry of shown) {
    const badge = entry.isLongTerm ? '[长期]' : '[常规]';
    const originTag = curSid && entry.originSessionId === curSid ? ' (this session)' : '';
    const parentPart = entry.parentTaskId
      ? ` · parent="${entry.parentTaskTitle ?? entry.parentTaskId}" (${entry.parentTaskId})`
      : '';
    const subPart =
      entry.currentSubtaskTitle && entry.currentSubtaskTitle !== entry.title
        ? ` · current="${entry.currentSubtaskTitle}" (${entry.currentSubtaskId ?? 'sub'})`
        : entry.currentSubtaskId
          ? ` (${entry.currentSubtaskId})`
          : '';
    const assigneePart = entry.assigneeName
      ? ` · bot=${entry.assigneeName}`
      : entry.assigneeMetabotId != null
        ? ` · bot=#${entry.assigneeMetabotId}`
        : '';
    const detailPart =
      entry.managedState === 'waiting_owner' && entry.waitNote
        ? ` · waiting="${cleanSingleLine(entry.waitNote, 90)}"`
        : entry.progressNote
          ? ` · live="${cleanSingleLine(entry.progressNote, 90)}"`
          : '';
    lines.push(
      `- ${badge} [${entry.managedState}] "${entry.title}" (taskId=${entry.id}, ${entry.progress.accepted}/${entry.progress.total})${originTag}${parentPart}${subPart}${assigneePart}${detailPart}`,
    );
  }
  const omittedManaged = entries.length - shown.length;
  if (omittedManaged > 0) {
    lines.push(`- (+${omittedManaged} more open tasks; call task_list_active or task_search)`);
  }

  for (const del of shownDelegations) {
    const statusTag = del.attemptStatus || del.stepStatus;
    const originTag = curSid && del.sourceSessionId === curSid ? ' (this session)' : '';
    const workerPart = del.workerName
      ? ` · bot=${del.workerName}${del.workerMetabotId != null ? ` (#${del.workerMetabotId})` : ''}`
      : del.workerMetabotId != null
        ? ` · bot=#${del.workerMetabotId}`
        : '';
    lines.push(
      `- [委派] [${statusTag}] "${cleanSingleLine(del.title, 72)}" (orchTaskId=${del.orchestrationTaskId}, stepId=${del.stepId})${originTag}${workerPart}`,
    );
  }
  const omittedDelegations = standaloneDelegations.length - shownDelegations.length;
  if (omittedDelegations > 0) {
    lines.push(`- (+${omittedDelegations} more active worker delegations)`);
  }

  for (const sched of shownScheduled) {
    const stateTag = sched.isRunning
      ? 'running'
      : sched.enabled
        ? 'enabled'
        : sched.lastStatus || 'disabled';
    const originTag = curSid && sched.originSessionId === curSid ? ' (this session)' : '';
    const botPart = sched.botName
      ? ` · bot=${sched.botName}${sched.metabotId != null ? ` (#${sched.metabotId})` : ''}`
      : sched.metabotId != null
        ? ` · bot=#${sched.metabotId}`
        : '';
    const nextStamp = formatDeterministicRadarLocalTimestamp(sched.nextRunAtMs);
    const nextPart = sched.enabled && nextStamp ? ` · next=${nextStamp}` : '';
    const budgetPart =
      sched.maxFires != null ? ` · fires=${sched.fireCount}/${sched.maxFires}` : sched.fireCount > 0 ? ` · fires=${sched.fireCount}` : '';
    const errPart =
      sched.consecutiveErrors > 0 || sched.lastStatus === 'error'
        ? ` · [ERR×${Math.max(1, sched.consecutiveErrors)}${sched.lastError ? `: ${cleanSingleLine(sched.lastError, 60)}` : ''}]`
        : sched.lastStatus === 'max_fires_reached'
          ? ' · [MAX_FIRES_REACHED]'
          : '';
    lines.push(
      `- [定时] [${stateTag}] "${cleanSingleLine(sched.taskName, 64)}" (scheduledTaskId=${sched.id}) · ${sched.scheduleSummary}${originTag}${botPart}${nextPart}${budgetPart}${errPart}`,
    );
  }
  const omittedScheduled = allScheduled.length - shownScheduled.length;
  if (omittedScheduled > 0) {
    lines.push(`- (+${omittedScheduled} more scheduled tasks; call scheduled_task_list)`);
  }

  for (const grp of shownGroups) {
    const originTag = curSid && grp.sourceSessionId === curSid ? ' (this session)' : '';
    const chairPart = grp.chairBotName
      ? ` · chair=${grp.chairBotName} (#${grp.chairMetabotId})`
      : ` · chair=#${grp.chairMetabotId}`;
    const checkpointPart = grp.checkpointTopic
      ? ` · checkpoint="${cleanSingleLine(grp.checkpointTopic, 72)}"`
      : '';
    lines.push(
      `- [群协作] [${grp.status}] "${cleanSingleLine(grp.title, 72)}" (groupTaskId=${grp.id})${originTag}${chairPart}${checkpointPart}`,
    );
  }
  const omittedGroups = allGroups.length - shownGroups.length;
  if (omittedGroups > 0) {
    lines.push(`- (+${omittedGroups} more active group collaborations)`);
  }

  return [
    `<active_tasks_radar count="${totalCount}">`,
    'Machine-wide active tasks, worker delegations, scheduled automations, and group collaborations shared across ALL sessions and local bots (Sessions are interaction channels, Tasks are first-class):',
    ...lines,
    'Routing rules: If the owner asks what is in flight or scheduled across any bot, answer straight from this radar; for full schedule inspection/creation/toggle/manual-run/deletion across Twin or Worker bots call `scheduled_task_*`; if they reference an older/completed topic not listed here, call `task_search`; when spawning a rework, companion asset, or follow-up revision for an existing task above, pass `parentTaskId: "<existing taskId>"` to `task_create` / `local_worker_delegate` so it nests under that parent. Closure discipline: whenever a task above is genuinely finished, accepted by the owner, or abandoned/superseded, close it in the SAME turn (`task_subtask_accept`, `longterm_task_complete`, or `longterm_task_update(action="cancel")`) so it never hangs open on the Live Stage HUD.',
    '</active_tasks_radar>',
  ].join('\n');
}

export interface WorkerLivenessPulseDeps {
  /** Return active subtask ids currently executed by `sessionId` (empty if not a Worker task session). */
  resolveSubtaskIdsForSession: (sessionId: string) => string[];
  /** Persist `last_activity_at` (and optional fallback tool pulse) onto the subtask row. */
  touchSubtask: (subtaskId: string, activityIso: string, fallbackToolNote?: string) => boolean;
  /** Throttled UI/HUD broadcast callback when liveness updates land. */
  onBroadcast?: (subtaskIds: string[]) => void;
  throttleMs?: number;
  now?: () => number;
}

/**
 * Zero-token runtime liveness tracker: observes streaming chunks and tool calls
 * from active Worker sessions and refreshes `last_activity_at` in SQLite on a
 * bounded throttle so Twin Bot supervision and the Studio HUD know whether a
 * background Worker is actively working vs genuinely wedged.
 */
export class WorkerLivenessPulseTracker {
  private readonly lastPulseBySession = new Map<string, { atMs: number; lastTool: string }>();
  private readonly throttleMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: WorkerLivenessPulseDeps) {
    this.throttleMs = Math.max(500, Math.trunc(deps.throttleMs ?? DEFAULT_WORKER_LIVENESS_THROTTLE_MS));
    this.now = deps.now ?? Date.now;
  }

  observeActivity(sessionId: string, info?: { toolName?: string | null }): boolean {
    const sid = String(sessionId ?? '').trim();
    if (!sid) return false;
    const nowMs = this.now();
    const toolName = String(info?.toolName ?? '').trim();
    const prev = this.lastPulseBySession.get(sid);
    const isNewTool = Boolean(toolName && toolName !== prev?.lastTool);
    if (prev && !isNewTool && nowMs - prev.atMs < this.throttleMs) {
      return false;
    }

    const subtaskIds = this.deps.resolveSubtaskIdsForSession(sid);
    if (subtaskIds.length === 0) {
      return false;
    }

    this.lastPulseBySession.set(sid, { atMs: nowMs, lastTool: toolName || prev?.lastTool || '' });
    if (this.lastPulseBySession.size > 200) {
      const firstKey = this.lastPulseBySession.keys().next();
      if (!firstKey.done) this.lastPulseBySession.delete(firstKey.value);
    }

    const iso = new Date(nowMs).toISOString();
    const touched: string[] = [];
    for (const subId of subtaskIds) {
      if (this.deps.touchSubtask(subId, iso)) {
        touched.push(subId);
      }
    }
    if (touched.length > 0) {
      this.deps.onBroadcast?.(touched);
      return true;
    }
    return false;
  }

  clearSession(sessionId: string): void {
    this.lastPulseBySession.delete(String(sessionId ?? '').trim());
  }
}
