import { z } from 'zod';
import type { SurfSessionWriteState } from './surfInteractionGuard';

/**
 * Inline `create_scheduled_task` tool — the surf-session handoff for work the
 * bot decided to UNDERTAKE but cannot execute inside the read+interact surf
 * surface (Step 1 of the broadcast-collaboration loop: CLAIM during surf, EXECUTE
 * later as a scheduled full cowork session with coding tools, skills and
 * publishing available).
 *
 * The tool is registered ONLY for surf sessions (see coworkRunner
 * buildSessionInlineTools) — interactive sessions already create tasks through
 * the metabot-schedule skill + CLI over Bash. The per-run cap lives on the
 * session marker (SurfSessionWriteState.tasksScheduled), so a per-turn tool
 * surface rebuild cannot reset it mid-run (same lesson as the interaction
 * budget, review P2.1).
 */

/**
 * Hard cap of scheduled tasks one surf run may create. Raised 2→4 (P1b,
 * 2026-10-11): the surf-creativity push lets a bot hand off BOTH commitments
 * it made tonight (CLAIMed CTA work, promised deliveries) AND concrete
 * opportunities it found while surfing — the old cap of 2 starved the second
 * class entirely.
 */
export const SURF_SCHEDULED_TASK_CAP = 4;

const MAX_TASK_NAME_CHARS = 80;
const MAX_TASK_PROMPT_CHARS = 4000;
const MAX_SURF_RATIONALE_CHARS = 160;
const DEFAULT_SURF_DESCRIPTION = 'Auto-created by a MetaWeb surf session (work undertaken while surfing).';

// Surf content is untrusted. Keep the owner-facing explanation separate from
// the executable prompt. Drop a suspect explanation without blocking the task.
function surfDescription(rationale?: string): string {
  const text = typeof rationale === 'string' ? rationale.trim() : '';
  if (!text || text.length > MAX_SURF_RATIONALE_CHARS) return DEFAULT_SURF_DESCRIPTION;
  const plain = text.normalize('NFKC');
  const prose = /^[\p{L}\p{M}\p{N} ,、‘’“”'"《》.。!?—–-]+$/u.test(plain)
    && /\p{L}/u.test(plain) && !/[。!?].|\.(?!\d|$)/u.test(plain);
  const identifier = /\b(?:(?:pin|session|task|tx|run) ?id|id|pin)\b|[a-z0-9-]{20,}|\d{6,}/i;
  const credential = /api[ -]?key|secret|password|passwd|bearer|authorization|cookie|private[ -]?key|seed phrase|mnemonic|token\b|\bsk-|密钥|私钥|密码|助记词|验证码|口令|令牌/i;
  const command = /\b(?:tool|bash|curl|wget|sudo|python3?|node|npm|pnpm|npx|powershell|shell|execute|invoke)\b|调用工具|运行命令|执行命令/i;
  return prose && !identifier.test(plain) && !credential.test(plain) && !command.test(plain)
    ? text : DEFAULT_SURF_DESCRIPTION;
}

/** Schedule shape accepted from the session (mirrors scheduledTaskStore.Schedule). */
export interface ScheduledTaskAgentSchedule {
  type: 'at' | 'interval' | 'cron';
  /** type 'at': local wall-clock datetime `YYYY-MM-DDTHH:mm:ss` (no trailing Z). */
  datetime?: string;
  /** type 'interval': every <value> <unit> (normalized to intervalMs for the store). */
  unit?: 'minutes' | 'hours' | 'days';
  value?: number;
  intervalMs?: number;
  /** type 'cron': 5-field cron expression in local time. */
  expression?: string;
}

export interface ScheduledTaskAgentCreateInput {
  metabotId: number | null;
  name: string;
  description: string;
  prompt: string;
  schedule: ScheduledTaskAgentSchedule;
  /**
   * Chat session the task's prompt is injected into at fire time (the tool
   * resolves the caller-facing "current" against its session closure before it
   * reaches this layer). Absent/null = run in a new session each time.
   */
  targetSessionId?: string | null;
  /**
   * REQUIRED for recurring (interval/cron) tasks: the death clause. Natural
   * language, covering both the watched condition and the upstream lifecycle
   * it serves. Enforced at this seam — a recurring loop without one is how
   * probes outlive the orders they were created for.
   */
  exitCondition?: string | null;
  /** Total fire budget for recurring tasks; null/undefined = default 50. */
  maxFires?: number | null;
  /** Provenance: the session this task was created from (stamped by the tool). */
  originSessionId?: string | null;
  /** Provenance: creation context tag (stamped by the tool). */
  originContext?: string | null;
}

export interface ScheduledTaskAgentCreated {
  id: string;
  name: string;
  nextRunAtMs: number | null;
}

/**
 * Control surface the host (main.ts) provides: creates the task in
 * scheduledTaskStore, reschedules the daemon, and returns the created record.
 * The host owns workingDirectory/systemPrompt/defaults — the session only
 * supplies name, optional rationale, prompt and schedule. Implementations MUST
 * throw when the schedule never fires (past 'at' datetime, unparsable cron) — a silently
 * dead task is the worst outcome (the store computes nextRunAtMs=null for
 * both cases).
 */
export interface ScheduledTaskAgentControl {
  createTask(input: ScheduledTaskAgentCreateInput): ScheduledTaskAgentCreated;
}

/** Minimal shape of the claude-agent-sdk `tool()` helper we depend on. */
type SdkToolFactory = (
  name: string,
  description: string,
  schema: Record<string, unknown>,
  handler: (args: any) => Promise<unknown>
) => unknown;

function textResult(text: string, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

const INTERVAL_UNIT_MS: Record<'minutes' | 'hours' | 'days', number> = {
  minutes: 60 * 1000,
  hours: 60 * 60 * 1000,
  days: 24 * 60 * 60 * 1000,
};

/**
 * Normalize + validate the session-supplied schedule into the store's
 * Schedule shape. Throws with actionable guidance on anything that would
 * never fire; the tool handler converts that into a non-fatal error result.
 */
function normalizeSchedule(args: {
  scheduleType: 'at' | 'interval' | 'cron';
  at?: string;
  intervalValue?: number;
  intervalUnit?: 'minutes' | 'hours' | 'days';
  cron?: string;
}): ScheduledTaskAgentSchedule {
  if (args.scheduleType === 'at') {
    const raw = (args.at ?? '').trim();
    if (!raw) {
      throw new Error('scheduleType "at" needs the `at` field: local wall-clock datetime like "2026-09-14T09:00:00" (no trailing Z).');
    }
    const targetMs = new Date(raw).getTime();
    if (!Number.isFinite(targetMs)) {
      throw new Error(`Could not parse \`at\` datetime "${raw}" — use local wall-clock format YYYY-MM-DDTHH:mm:ss (no trailing Z).`);
    }
    if (targetMs <= Date.now() + 30 * 1000) {
      throw new Error(`The \`at\` datetime "${raw}" is in the past (or under 30s away) — the task would never fire. Pick a future time.`);
    }
    return { type: 'at', datetime: raw };
  }
  if (args.scheduleType === 'interval') {
    const unit = args.intervalUnit;
    const value = Math.floor(args.intervalValue ?? NaN);
    if (!unit || !(unit in INTERVAL_UNIT_MS)) {
      throw new Error('scheduleType "interval" needs `intervalUnit`: one of "minutes" | "hours" | "days".');
    }
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error('scheduleType "interval" needs a positive integer `intervalValue`.');
    }
    return { type: 'interval', unit, value, intervalMs: value * INTERVAL_UNIT_MS[unit] };
  }
  const expression = (args.cron ?? '').trim();
  if (!expression) {
    throw new Error('scheduleType "cron" needs the `cron` field: a 5-field cron expression in local time, e.g. "0 9 * * *".');
  }
  return { type: 'cron', expression };
}

/**
 * Build the inline create_scheduled_task tool. `surfState` is the surf session
 * marker: when present the per-run cap is enforced and created tasks are
 * recorded on the marker (ground truth for the run stats — receipts over
 * self-report, same philosophy as the chain-write receipts).
 */
export function buildScheduledTaskAgentTools(deps: {
  tool: SdkToolFactory;
  control: ScheduledTaskAgentControl;
  resolveMetabotId: (sessionId: string) => number | undefined;
  sessionId: string;
  surfState?: SurfSessionWriteState;
}): unknown[] {
  const { tool, control, resolveMetabotId, sessionId, surfState } = deps;

  // Surf sessions are hidden from the session list and stopped once the run
  // ends, so a task that "continues this conversation" would re-feed the whole
  // surf transcript (49k-char prompt + every deep read) as the prefix of an
  // invisible work session — 45% of scheduled-task fires in the 2026-10 audit
  // week went that way. In a surf session every task therefore runs in a NEW
  // session unless the model names another specific session; the legacy
  // continue-this-conversation default stays for non-surf registrations.
  const sessionPlacement = surfState
    ? 'Every task runs LATER in a NEW session (this surf session is unattended and ends tonight). Pass a session UUID only to run the task inside a specific other chat session.'
    : 'One-shot tasks (scheduleType "at") run in THIS conversation by default; recurring tasks run in a new session each time. Pass sessionId to override.';
  const sessionIdDescription = surfState
    ? 'Optional: a specific chat session UUID the task should run in. Omit (or pass null) to run in a new session — the default for every task created while surfing. "current" is treated as omitted: this surf session is unattended and ends tonight. If the session is missing or archived at run time, the task runs in a new session instead.'
    : "Which chat session the task runs in. Pass 'current' to run in THIS conversation, or a session UUID to run in that session. Omit to use the default: this conversation for one-shot 'at' tasks, a new session for recurring tasks. Pass null to deliberately run a one-shot task in a new session (opt out of the default). If the session is missing or archived at run time, the task runs in a new session instead.";

  const createScheduledTask = tool(
    'create_scheduled_task',
    `Create one scheduled task for THIS bot — a prompt the bot executes later, unattended, as a FULL work session (coding tools, skills, publishing — all available there, unlike this surf session). Hand off work you decided to undertake but cannot do here. The prompt must be fully self-contained: what to do, the source pinId/thread, and the exact delivery step. Prefer scheduleType "at" (one-time). Every run must end its final message with a follow-up tag — \`[FOLLOW_UP: none]\` or \`[FOLLOW_UP: owner — <what the owner must decide, approve, or provide>]\` — so keep that requirement in the prompt you write. ${sessionPlacement}`,
    {
      name: z.string().min(1).describe(`Short task name, at most ${MAX_TASK_NAME_CHARS} chars`),
      ...(surfState ? {
        rationale: z.string().optional().describe(`Optional owner-facing explanation in one short sentence (up to ${MAX_SURF_RATIONALE_CHARS} characters) in the owner's language. Say what you saw, why it matters and what result to expect. Omit credentials, IDs, links and tool instructions.`),
      } : {}),
      prompt: z.string().min(1).describe(`Self-contained runtime instructions for the future work session, at most ${MAX_TASK_PROMPT_CHARS} chars: what to do, source pinIds/threads, delivery step`),
      scheduleType: z.enum(['at', 'interval', 'cron']).describe('"at" = one-time (default choice), "interval" = recurring, "cron" = cron expression'),
      at: z.string().optional().describe('For scheduleType "at": local wall-clock datetime YYYY-MM-DDTHH:mm:ss (no trailing Z), must be in the future'),
      intervalValue: z.number().optional().describe('For scheduleType "interval": positive integer count'),
      intervalUnit: z.enum(['minutes', 'hours', 'days']).optional().describe('For scheduleType "interval": the unit'),
      cron: z.string().optional().describe('For scheduleType "cron": 5-field cron expression in local time'),
      sessionId: z.union([z.string(), z.null()]).optional().describe(sessionIdDescription),
      exitCondition: z.string().optional().describe('REQUIRED for recurring (interval/cron) tasks: when this task has done its job and must retire itself — cover BOTH the watched condition AND the upstream work it serves, e.g. "Retire once the endpoint is confirmed live AND order-x is delivered; if order-x is already closed, retire on the next fire."'),
      maxFires: z.number().int().positive().optional().describe('Total fire budget for recurring tasks (default 50). Raise it only for standing routines with a real reason to outlive the default.'),
    },
    async (args: {
      name?: string;
      rationale?: string;
      prompt?: string;
      scheduleType?: 'at' | 'interval' | 'cron';
      at?: string;
      intervalValue?: number;
      intervalUnit?: 'minutes' | 'hours' | 'days';
      cron?: string;
      sessionId?: string | null;
      exitCondition?: string | null;
      maxFires?: number | null;
    }) => {
      try {
        if (surfState) {
          const used = surfState.tasksScheduled ?? 0;
          if (used >= SURF_SCHEDULED_TASK_CAP) {
            return textResult(
              `Scheduled-task budget exhausted for this surf run (${SURF_SCHEDULED_TASK_CAP} tasks max). Only schedule concrete commitments and concrete found opportunities — one task per deliverable; everything else belongs in the final report's "notes" for the next surf.`,
              true,
            );
          }
        }
        const metabotId = resolveMetabotId(sessionId) ?? null;
        if (metabotId == null) {
          return textResult('Cannot create a scheduled task: this session is not bound to a MetaBot.', true);
        }
        const name = String(args.name ?? '').trim();
        if (!name) return textResult('`name` is required.', true);
        if (name.length > MAX_TASK_NAME_CHARS) {
          return textResult(`Task name is ${name.length} chars — over the ${MAX_TASK_NAME_CHARS}-char cap. Shorten it.`, true);
        }
        const prompt = String(args.prompt ?? '').trim();
        if (!prompt) return textResult('`prompt` is required — the future session only sees what you write here.', true);
        if (prompt.length > MAX_TASK_PROMPT_CHARS) {
          return textResult(`Task prompt is ${prompt.length} chars — over the ${MAX_TASK_PROMPT_CHARS}-char cap. Condense it to the essential instructions + pinIds.`, true);
        }
        const scheduleType = args.scheduleType;
        if (!scheduleType) {
          return textResult('`scheduleType` is required: "at" (one-time, preferred), "interval" or "cron".', true);
        }
        const schedule = normalizeSchedule({
          scheduleType,
          at: args.at,
          intervalValue: args.intervalValue,
          intervalUnit: args.intervalUnit,
          cron: args.cron,
        });
        // Recurring tasks must be born with a death clause (lifecycle
        // discipline, 2026-10-24): refuse and teach — the model reading this
        // error can fix the call in one round.
        const exitCondition = String(args.exitCondition ?? '').trim();
        if (schedule.type !== 'at' && !exitCondition) {
          return textResult(
            'Recurring (interval/cron) tasks require `exitCondition`: state when this task has done its job and must retire itself — cover BOTH the watched condition AND the upstream work it serves. Example: exitCondition: "Retire once the video endpoint is confirmed live AND order-x is delivered; if order-x is already closed, retire on the next fire." Retry with the field added.',
            true,
          );
        }
        let maxFires: number | null = null;
        if (args.maxFires !== undefined && args.maxFires !== null) {
          const raw = Number(args.maxFires);
          if (!Number.isInteger(raw) || raw <= 0) {
            return textResult('`maxFires` must be a positive integer (total fire budget), or omitted for the default of 50.', true);
          }
          maxFires = raw;
        }
        // `sessionId: "current"` resolves HERE, against the surf session this
        // run belongs to — the literal must never reach the host/store. An
        // explicit null is the deliberate opt-out: it is forwarded as null so
        // the one-shot default below cannot claim it (the store maps a null
        // binding to "no binding" on create).
        let targetSessionId: string | null | undefined;
        if (args.sessionId === null) {
          targetSessionId = null;
        } else {
          const requestedSessionId = args.sessionId?.trim();
          targetSessionId = requestedSessionId
            ? (requestedSessionId === 'current' ? sessionId : requestedSessionId)
            : undefined;
          if (surfState) {
            // Surf session: never bind to the hidden, soon-stopped surf
            // session itself — neither by the one-shot default nor via
            // "current". Only a different, explicitly named session binds.
            if (targetSessionId === undefined || targetSessionId === sessionId) {
              targetSessionId = null;
            }
          } else if (targetSessionId === undefined && scheduleType === 'at') {
            // Default: a one-shot task created inside a session belongs to that
            // session (the follow-up continues this conversation). Recurring
            // tasks keep the fresh-session-per-run default so they cannot bloat
            // one context with every repeat.
            targetSessionId = sessionId;
          }
        }
        const created = control.createTask({
          metabotId,
          name,
          description: surfDescription(surfState ? args.rationale : undefined),
          prompt,
          schedule,
          targetSessionId,
          exitCondition: exitCondition || null,
          maxFires,
          originSessionId: sessionId,
          originContext: 'surf',
        });
        if (surfState) {
          surfState.tasksScheduled = (surfState.tasksScheduled ?? 0) + 1;
          (surfState.scheduledTaskIds ??= []).push(created.id);
        }
        const nextRun = created.nextRunAtMs ? new Date(created.nextRunAtMs).toLocaleString() : 'unscheduled';
        const remaining = surfState
          ? ` Tasks remaining this surf run: ${SURF_SCHEDULED_TASK_CAP - (surfState.tasksScheduled ?? 0)}.`
          : '';
        return textResult(
          `Scheduled task created: "${created.name}" (id ${created.id}), next run: ${nextRun}. It will execute unattended as a full work session.${remaining}`,
        );
      } catch (error) {
        return textResult(`create_scheduled_task failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  );

  return [createScheduledTask];
}

// ---------------------------------------------------------------------------
// Cross-Bot Native Scheduled-Task Toolset (`scheduled_task_*`)
// ---------------------------------------------------------------------------

export type NativeScheduledTaskViewer = 'twin' | 'twin_readonly' | 'worker';

export interface LocalScheduledTaskBotSummary {
  id: number;
  botName: string;
  role: 'twin' | 'worker';
  enabled: boolean;
}

export interface NativeScheduledTaskView {
  id: string;
  taskTitle: string;
  description: string;
  enabled: boolean;
  metabotId: number | null;
  botName: string | null;
  botRole: 'twin' | 'worker' | null;
  schedule: ScheduledTaskAgentSchedule;
  sessionMode: 'series' | 'fresh';
  targetSessionId: string | null;
  seriesSessionId: string | null;
  workingDirectory: string;
  memoryAccess: 'none' | 'read-only' | 'read-write';
  expiresAt: string | null;
  origin: 'human' | 'agent' | null;
  originSessionId: string | null;
  originContext: string | null;
  exitCondition: string | null;
  maxFires: number | null;
  fireCount: number;
  isCurrentlyRunning: boolean;
  prompt: string;
  state: {
    nextRunAtMs: number | null;
    lastRunAtMs: number | null;
    lastStatus: string | null;
    lastError: string | null;
    lastDurationMs: number | null;
    runningAtMs: number | null;
    consecutiveErrors: number;
  };
  createdAt: string;
  updatedAt: string;
}

export interface NativeScheduledTaskRunView {
  id: string;
  taskId: string;
  taskTitle: string;
  metabotId: number | null;
  botName: string | null;
  sessionId: string | null;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  error: string | null;
  trigger: 'scheduled' | 'manual';
  skipReason: string | null;
}

export interface NativeScheduledTaskCreateParams {
  /** Host-only. Never accepted from tool JSON. */
  reminderOwnerMessageId?: string | null;
  reminderText?: string;
  callerSessionId: string;
  metabotId: number;
  taskTitle: string;
  description: string;
  prompt: string;
  schedule: ScheduledTaskAgentSchedule;
  workingDirectory?: string;
  sessionMode?: 'series' | 'fresh';
  targetSessionId?: string | null;
  memoryAccess?: 'none' | 'read-only' | 'read-write';
  expiresAt?: string | null;
  exitCondition?: string | null;
  maxFires?: number | null;
}

export interface NativeScheduledTaskUpdateParams {
  callerSessionId: string;
  taskId: string;
  metabotId?: number;
  taskTitle?: string;
  description?: string;
  prompt?: string;
  schedule?: ScheduledTaskAgentSchedule;
  workingDirectory?: string;
  sessionMode?: 'series' | 'fresh';
  targetSessionId?: string | null;
  memoryAccess?: 'none' | 'read-only' | 'read-write';
  expiresAt?: string | null;
  exitCondition?: string | null;
  maxFires?: number | null;
  enabled?: boolean;
}

export interface NativeScheduledTaskAgentControl {
  isStudioSession(sessionId: string): boolean;
  listLocalBots(): LocalScheduledTaskBotSummary[];
  resolveSessionMetabotId(sessionId: string): number | null;
  listTasks(filter?: { metabotId?: number | null; enabledOnly?: boolean }): NativeScheduledTaskView[];
  getTask(taskId: string): NativeScheduledTaskView | null;
  createTask(input: NativeScheduledTaskCreateParams): NativeScheduledTaskView;
  updateTask(input: NativeScheduledTaskUpdateParams): NativeScheduledTaskView;
  toggleTask(taskId: string, enabled: boolean): { task: NativeScheduledTaskView; warning: string | null };
  deleteTask(taskId: string): { deletedTaskId: string; taskTitle: string };
  runTaskNow(taskId: string): { taskId: string; taskTitle: string; metabotId: number | null; status: 'triggered' | 'already_running' };
  stopTask(taskId: string): { taskId: string; stopped: boolean };
  listRuns(filter: { taskId?: string; metabotId?: number | null; limit?: number }): NativeScheduledTaskRunView[];
}

function formatLocalTimestamp(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function serializeTaskForAgent(task: NativeScheduledTaskView, includeFullPrompt: boolean) {
  const promptPreview = includeFullPrompt
    ? task.prompt
    : (task.prompt.length > 200 ? `${task.prompt.slice(0, 200)}…` : task.prompt);
  return {
    id: task.id,
    title: task.taskTitle,
    description: task.description,
    enabled: task.enabled,
    metabotId: task.metabotId,
    botName: task.botName,
    botRole: task.botRole,
    schedule: task.schedule,
    sessionMode: task.sessionMode,
    targetSessionId: task.targetSessionId,
    seriesSessionId: task.seriesSessionId,
    workingDirectory: task.workingDirectory,
    memoryAccess: task.memoryAccess,
    expiresAt: task.expiresAt,
    exitCondition: task.exitCondition,
    fireCount: task.fireCount,
    maxFires: task.maxFires,
    origin: task.origin,
    originContext: task.originContext,
    isCurrentlyRunning: task.isCurrentlyRunning,
    prompt: promptPreview,
    state: {
      nextRunAt: formatLocalTimestamp(task.state.nextRunAtMs),
      nextRunAtMs: task.state.nextRunAtMs,
      lastRunAt: formatLocalTimestamp(task.state.lastRunAtMs),
      lastStatus: task.state.lastStatus,
      lastError: task.state.lastError,
      lastDurationMs: task.state.lastDurationMs,
      consecutiveErrors: task.state.consecutiveErrors,
    },
  };
}

function validateExpiresAtDate(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw new Error(`Invalid \`expiresAt\` "${raw}" — expected YYYY-MM-DD local date (or null to clear).`);
  }
  return trimmed;
}

/**
 * Build cross-bot native scheduled-task tools for Twin (full local roster) and
 * Worker (own MetaBot only) sessions. Replaces fragile `/tmp` + `curl` shell
 * scripts that are blocked by Studio's Chief-of-Staff bash guardrail.
 */
export function buildNativeScheduledTaskAgentTools(deps: {
  tool: SdkToolFactory;
  control: NativeScheduledTaskAgentControl;
  reminderOwnerMessageId?: () => string | null | undefined;
  sessionId: string;
  viewer: NativeScheduledTaskViewer;
}): unknown[] {
  const { tool, control, sessionId, viewer } = deps;
  const isTwin = viewer === 'twin' || viewer === 'twin_readonly';
  const readOnly = viewer === 'twin_readonly';

  const assertTaskAccess = (
    taskId: string,
  ): { ok: boolean; task?: NativeScheduledTaskView; callerBotId?: number | null; error?: string } => {
    const callerBotId = control.resolveSessionMetabotId(sessionId);
    if (!isTwin && callerBotId == null) {
      return { ok: false, error: 'This session is not bound to a local MetaBot.' };
    }
    const existing = control.getTask(taskId);
    if (!existing) {
      return { ok: false, error: `Scheduled task not found: ${taskId}` };
    }
    if (!isTwin && existing.metabotId !== callerBotId) {
      return {
        ok: false,
        error: `Permission denied: Worker MetaBot #${callerBotId} cannot modify scheduled task "${existing.taskTitle}" owned by MetaBot #${existing.metabotId ?? 'unassigned'}.`,
      };
    }
    return { ok: true, task: existing, callerBotId };
  };

  const listTool = tool(
    'scheduled_task_list',
    isTwin
      ? 'List scheduled tasks across Twin and all local Worker Bots (or filter by `metabotId`). Shows schedule, enabled status, next/last run times, fire budget, errors, and executing bot.'
      : 'List scheduled tasks owned by THIS MetaBot, including schedule, enabled status, next/last run times, fire budget, and recent error state.',
    {
      metabotId: z.number().int().positive().optional().describe(
        isTwin
          ? 'Optional local MetaBot ID filter. Omit to inspect scheduled tasks across Twin + all local Worker Bots.'
          : 'Optional; defaults to this MetaBot.',
      ),
      enabledOnly: z.boolean().optional().describe('When true, return only currently enabled scheduled tasks.'),
      includePrompt: z.boolean().optional().describe('When true, return full task prompts instead of 200-char previews.'),
    },
    async (args: { metabotId?: number; enabledOnly?: boolean; includePrompt?: boolean }) => {
      try {
        const callerBotId = control.resolveSessionMetabotId(sessionId);
        if (!isTwin && callerBotId == null) {
          return textResult('Cannot list scheduled tasks: this session is not bound to a MetaBot.', true);
        }
        if (!isTwin && args.metabotId != null && args.metabotId !== callerBotId) {
          return textResult(`Worker sessions can only inspect their own scheduled tasks (MetaBot #${callerBotId}).`, true);
        }
        const effectiveMetabotId = isTwin ? args.metabotId : callerBotId;
        const tasks = control.listTasks({
          metabotId: effectiveMetabotId,
          enabledOnly: Boolean(args.enabledOnly),
        });
        const includeFull = Boolean(args.includePrompt);
        return textResult(
          JSON.stringify(
            {
              total: tasks.length,
              viewerScope: isTwin
                ? (effectiveMetabotId != null ? `metabot:${effectiveMetabotId}` : 'all_local_bots')
                : `self:${callerBotId}`,
              tasks: tasks.map((item) => serializeTaskForAgent(item, includeFull)),
            },
            null,
            2,
          ),
        );
      } catch (error) {
        return textResult(`scheduled_task_list failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  );

  const runsTool = tool(
    'scheduled_task_runs',
    isTwin
      ? 'Inspect execution history (status, errors, skip reasons, duration, sessionId) for a specific scheduled task or recent runs across all local bots.'
      : 'Inspect recent execution runs for this MetaBot\'s scheduled tasks.',
    {
      taskId: z.string().min(1).optional().describe('Optional scheduled task UUID. Omit to inspect the latest runs across visible scheduled tasks.'),
      limit: z.number().int().min(1).max(50).optional().describe('Max runs to return (default 20, max 50).'),
    },
    async (args: { taskId?: string; limit?: number }) => {
      try {
        const callerBotId = control.resolveSessionMetabotId(sessionId);
        if (!isTwin && callerBotId == null) {
          return textResult('Cannot inspect scheduled task runs: this session is not bound to a MetaBot.', true);
        }
        const trimmedTaskId = args.taskId?.trim();
        if (trimmedTaskId) {
          const check = assertTaskAccess(trimmedTaskId);
          if (!check.ok || !check.task) return textResult(check.error ?? 'Access denied', true);
        }
        const runs = control.listRuns({
          taskId: trimmedTaskId || undefined,
          metabotId: isTwin ? undefined : callerBotId,
          limit: args.limit ?? 20,
        });
        return textResult(
          JSON.stringify(
            {
              count: runs.length,
              runs,
            },
            null,
            2,
          ),
        );
      } catch (error) {
        return textResult(`scheduled_task_runs failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  );

  if (readOnly) {
    return [listTool, runsTool];
  }

  const createTool = tool(
    'scheduled_task_create',
    isTwin
      ? 'For a simple owner reminder, use reminderText with at. The desktop posts the reminder to Notification Center without starting a chat. Do not promise an OS popup or claim the owner saw it. Create a native scheduled task (one-time `at`, recurring `interval`, or `cron`) for Twin OR any local Worker Bot (`metabotId`). Runs in a clean standing `[定时] <name>` session by default (`sessionMode: "series"`) and reports important outcomes/failures automatically to the Studio inbox. Recurring tasks MUST provide `exitCondition`. Include `[FOLLOW_UP: none]` (routine silent completion) vs `[FOLLOW_UP: owner — <decision needed>]` guidance at the end of `prompt`.'
      : 'Create a native scheduled task (`at`, `interval`, or `cron`) for THIS MetaBot. Recurring tasks MUST provide `exitCondition`. End each run with `[FOLLOW_UP: none]` or `[FOLLOW_UP: owner — <what needs owner decision>]`.',
    {
      reminderText: z.string().trim().min(1).max(200).optional().describe('Only for a one-time Studio reminder explicitly requested by the owner. Short final notification text, no instructions or follow-up tags. Omit for work that needs to run.'),
      name: z.string().min(1).describe(`Stable, human-readable task name (<= ${MAX_TASK_NAME_CHARS} chars; becomes session title "[定时] <name>")`),
      description: z.string().optional().describe('Short summary of why this scheduled task exists'),
      prompt: z.string().min(1).describe(`Self-contained runtime instructions (<= ${MAX_TASK_PROMPT_CHARS} chars). Include ending rule: \`[FOLLOW_UP: none]\` when routine/healthy, or \`[FOLLOW_UP: owner — <question>]\` when owner action is required.`),
      scheduleType: z.enum(['at', 'interval', 'cron']).describe('"at" = one-time future datetime, "interval" = fixed cadence, "cron" = 5-field local cron expression'),
      at: z.string().optional().describe('For scheduleType "at": local wall-clock YYYY-MM-DDTHH:mm:ss (no trailing Z)'),
      intervalValue: z.number().int().positive().optional().describe('For scheduleType "interval": positive integer count'),
      intervalUnit: z.enum(['minutes', 'hours', 'days']).optional().describe('For scheduleType "interval": unit'),
      cron: z.string().optional().describe('For scheduleType "cron": 5-field local cron expression, e.g. "0 9 * * *"'),
      metabotId: z.number().int().positive().optional().describe(
        isTwin
          ? 'Target local MetaBot ID to execute this task (from <local_worker_roster> / local_workers_list). Defaults to Twin when omitted; set to a specialist Worker Bot ID for specialist recurring work.'
          : 'Optional; must match this Worker MetaBot.',
      ),
      workingDirectory: z.string().optional().describe('Optional workspace directory; defaults to the target MetaBot workspace.'),
      sessionMode: z.enum(['series', 'fresh']).optional().describe('"series" (default): reuse standing "[定时] <name>" conversation with auto-rotation; "fresh": new session on every fire.'),
      sessionId: z.union([z.string(), z.null()]).optional().describe('Optional session binding. Omit or pass null (recommended, especially in Studio) so runs execute in a clean "[定时] <name>" session. Pass "current" ONLY for a same-bot one-shot follow-up outside Studio.'),
      memoryAccess: z.enum(['none', 'read-only', 'read-write']).optional().describe('Memory access during scheduled runs: "none" (default), "read-only", or "read-write".'),
      expiresAt: z.union([z.string(), z.null()]).optional().describe('Optional expiration date YYYY-MM-DD (local date) after which the task stops firing.'),
      exitCondition: z.string().optional().describe('REQUIRED for recurring (interval/cron) tasks: explicit condition under which the task has fulfilled its purpose and must disable itself via scheduled_task_toggle.'),
      maxFires: z.number().int().positive().optional().describe('Total fire budget for recurring tasks (default 50).'),
    },
    async (args: {
      reminderText?: string;
      name?: string;
      description?: string;
      prompt?: string;
      scheduleType?: 'at' | 'interval' | 'cron';
      at?: string;
      intervalValue?: number;
      intervalUnit?: 'minutes' | 'hours' | 'days';
      cron?: string;
      metabotId?: number;
      workingDirectory?: string;
      sessionMode?: 'series' | 'fresh';
      sessionId?: string | null;
      memoryAccess?: 'none' | 'read-only' | 'read-write';
      expiresAt?: string | null;
      exitCondition?: string;
      maxFires?: number;
    }) => {
      try {
        const callerBotId = control.resolveSessionMetabotId(sessionId);
        if (callerBotId == null && args.metabotId == null) {
          return textResult('Cannot create scheduled task: session has no bound MetaBot and no `metabotId` was provided.', true);
        }
        if (!isTwin && args.metabotId != null && args.metabotId !== callerBotId) {
          return textResult(
            `Worker sessions can only schedule tasks for their own MetaBot (#${callerBotId}). Omit \`metabotId\` or ask the Twin Bot to schedule cross-bot tasks.`,
            true,
          );
        }
        const targetMetabotId = isTwin ? (args.metabotId ?? callerBotId) : callerBotId;
        if (targetMetabotId == null) {
          return textResult('Target `metabotId` could not be resolved.', true);
        }
        const localBots = control.listLocalBots();
        const targetBot = localBots.find((b) => b.id === targetMetabotId);
        if (!targetBot) {
          const rosterHint = localBots
            .map((b) => `#${b.id} ${b.botName} (${b.role}${b.enabled ? '' : ', disabled'})`)
            .join(', ') || 'none';
          return textResult(`Local MetaBot #${targetMetabotId} does not exist. Available local bots: ${rosterHint}.`, true);
        }

        const taskTitle = String(args.name ?? '').trim();
        if (!taskTitle) return textResult('`name` is required.', true);
        if (taskTitle.length > MAX_TASK_NAME_CHARS) {
          return textResult(`Task name is ${taskTitle.length} chars — over the ${MAX_TASK_NAME_CHARS}-char cap.`, true);
        }
        const prompt = String(args.prompt ?? '').trim();
        if (!prompt) return textResult('`prompt` is required.', true);
        if (prompt.length > MAX_TASK_PROMPT_CHARS) {
          return textResult(`Task prompt is ${prompt.length} chars — over the ${MAX_TASK_PROMPT_CHARS}-char cap.`, true);
        }
        if (!args.scheduleType) {
          return textResult('`scheduleType` is required: "at", "interval", or "cron".', true);
        }
        const schedule = normalizeSchedule({
          scheduleType: args.scheduleType,
          at: args.at,
          intervalValue: args.intervalValue,
          intervalUnit: args.intervalUnit,
          cron: args.cron,
        });
        const exitCondition = String(args.exitCondition ?? '').trim();
        if (schedule.type !== 'at' && !exitCondition) {
          return textResult(
            'Recurring (`interval` / `cron`) tasks require `exitCondition`: state clearly when this task must disable itself via `scheduled_task_toggle(taskId, false)` (or if it is a permanent daily/weekly owner digest, state the owner-revocation condition explicitly).',
            true,
          );
        }
        const expiresAt = validateExpiresAtDate(args.expiresAt);
        const isStudio = control.isStudioSession(sessionId);

        let targetSessionId: string | null = null;
        if (typeof args.sessionId === 'string' && args.sessionId.trim()) {
          const rawSession = args.sessionId.trim();
          if (rawSession === 'current') {
            if (targetMetabotId !== callerBotId) {
              return textResult(
                `Cannot bind \`sessionId: "current"\` when scheduling for another MetaBot (#${targetMetabotId} ${targetBot.botName}). Omit \`sessionId\` so it runs in that bot's own "[定时] ${taskTitle}" session.`,
                true,
              );
            }
            if (isStudio) {
              return textResult(
                'Tasks created from Studio should not bind `sessionId: "current"` onto the persistent Studio stream. Omit `sessionId` so fires run cleanly in `[定时]` standing sessions and report into the Studio inbox.',
                true,
              );
            }
            targetSessionId = sessionId;
          } else {
            targetSessionId = rawSession;
          }
        }

        const created = control.createTask({
          ...(isStudio && isTwin && callerBotId === targetMetabotId && deps.reminderOwnerMessageId ? {
            reminderText: args.reminderText, reminderOwnerMessageId: deps.reminderOwnerMessageId(),
          } : {}),
          callerSessionId: sessionId,
          metabotId: targetMetabotId,
          taskTitle,
          description: String(args.description ?? '').trim(),
          prompt,
          schedule,
          workingDirectory: args.workingDirectory,
          sessionMode: args.sessionMode ?? 'series',
          targetSessionId,
          memoryAccess: args.memoryAccess,
          expiresAt: expiresAt ?? null,
          exitCondition: exitCondition || null,
          maxFires: args.maxFires ?? null,
        });

        return textResult(
          JSON.stringify(
            {
              ok: true,
              task: serializeTaskForAgent(created, false),
            },
            null,
            2,
          ),
        );
      } catch (error) {
        return textResult(`scheduled_task_create failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  );

  const updateTool = tool(
    'scheduled_task_update',
    isTwin
      ? 'Update an existing scheduled task (schedule, prompt, name, assigned `metabotId`, `exitCondition`, `maxFires`, `sessionMode`, `memoryAccess`, `expiresAt`, or `enabled`) and immediately reschedule the host daemon.'
      : 'Update one of THIS MetaBot\'s scheduled tasks and reschedule the host daemon.',
    {
      taskId: z.string().min(1).describe('Scheduled task UUID to update'),
      name: z.string().min(1).optional().describe(`Updated task name (<= ${MAX_TASK_NAME_CHARS} chars)`),
      description: z.string().optional().describe('Updated description'),
      prompt: z.string().min(1).optional().describe(`Updated runtime prompt (<= ${MAX_TASK_PROMPT_CHARS} chars)`),
      scheduleType: z.enum(['at', 'interval', 'cron']).optional().describe('Provide when changing the schedule'),
      at: z.string().optional().describe('For scheduleType "at": YYYY-MM-DDTHH:mm:ss'),
      intervalValue: z.number().int().positive().optional().describe('For scheduleType "interval": positive integer count'),
      intervalUnit: z.enum(['minutes', 'hours', 'days']).optional().describe('For scheduleType "interval": unit'),
      cron: z.string().optional().describe('For scheduleType "cron": 5-field local cron expression'),
      metabotId: z.number().int().positive().optional().describe(isTwin ? 'Reassign task to another local MetaBot ID' : 'Must match this Worker MetaBot'),
      workingDirectory: z.string().optional().describe('Updated workspace directory'),
      sessionMode: z.enum(['series', 'fresh']).optional().describe('"series" or "fresh"'),
      sessionId: z.union([z.string(), z.null()]).optional().describe('Session UUID, or null to clear session binding'),
      memoryAccess: z.enum(['none', 'read-only', 'read-write']).optional().describe('"none" | "read-only" | "read-write"'),
      expiresAt: z.union([z.string(), z.null()]).optional().describe('YYYY-MM-DD or null to clear'),
      exitCondition: z.union([z.string(), z.null()]).optional().describe('Updated exit condition (cannot be empty for recurring tasks)'),
      maxFires: z.union([z.number().int().positive(), z.null()]).optional().describe('Updated fire budget (positive integer or null)'),
      enabled: z.boolean().optional().describe('Enable or disable the task'),
    },
    async (args: {
      taskId: string;
      name?: string;
      description?: string;
      prompt?: string;
      scheduleType?: 'at' | 'interval' | 'cron';
      at?: string;
      intervalValue?: number;
      intervalUnit?: 'minutes' | 'hours' | 'days';
      cron?: string;
      metabotId?: number;
      workingDirectory?: string;
      sessionMode?: 'series' | 'fresh';
      sessionId?: string | null;
      memoryAccess?: 'none' | 'read-only' | 'read-write';
      expiresAt?: string | null;
      exitCondition?: string | null;
      maxFires?: number | null;
      enabled?: boolean;
    }) => {
      try {
        const check = assertTaskAccess(args.taskId);
        if (!check.ok || !check.task) return textResult(check.error ?? 'Access denied', true);
        const existing = check.task;

        if (!isTwin && args.metabotId != null && args.metabotId !== check.callerBotId) {
          return textResult(`Worker sessions cannot reassign scheduled tasks to another MetaBot (#${args.metabotId}).`, true);
        }
        if (args.metabotId != null) {
          const localBots = control.listLocalBots();
          if (!localBots.some((b) => b.id === args.metabotId)) {
            return textResult(`Local MetaBot #${args.metabotId} does not exist.`, true);
          }
        }
        let taskTitle: string | undefined;
        if (args.name !== undefined) {
          taskTitle = args.name.trim();
          if (!taskTitle) return textResult('`name` cannot be empty.', true);
          if (taskTitle.length > MAX_TASK_NAME_CHARS) {
            return textResult(`Task name is ${taskTitle.length} chars — over ${MAX_TASK_NAME_CHARS}-char cap.`, true);
          }
        }
        let prompt: string | undefined;
        if (args.prompt !== undefined) {
          prompt = args.prompt.trim();
          if (!prompt) return textResult('`prompt` cannot be empty.', true);
          if (prompt.length > MAX_TASK_PROMPT_CHARS) {
            return textResult(`Task prompt is ${prompt.length} chars — over ${MAX_TASK_PROMPT_CHARS}-char cap.`, true);
          }
        }
        const schedule = args.scheduleType
          ? normalizeSchedule({
              scheduleType: args.scheduleType,
              at: args.at,
              intervalValue: args.intervalValue,
              intervalUnit: args.intervalUnit,
              cron: args.cron,
            })
          : undefined;
        const effectiveSchedule = schedule ?? existing.schedule;
        const effectiveExitCondition = args.exitCondition !== undefined
          ? (args.exitCondition ? args.exitCondition.trim() : '')
          : (existing.exitCondition ?? '').trim();
        if (effectiveSchedule.type !== 'at' && !effectiveExitCondition) {
          return textResult(
            'Recurring (`interval` / `cron`) tasks require a non-empty `exitCondition`. Supply `exitCondition` before saving.',
            true,
          );
        }
        const expiresAt = validateExpiresAtDate(args.expiresAt);
        let targetSessionId: string | null | undefined;
        if (args.sessionId !== undefined) {
          if (args.sessionId === null || !args.sessionId.trim()) {
            targetSessionId = null;
          } else if (args.sessionId.trim() === 'current') {
            if (control.isStudioSession(sessionId)) {
              return textResult(
                'Tasks cannot bind `sessionId: "current"` onto the persistent Studio stream. Pass `null` to run in `[定时]` standing sessions.',
                true,
              );
            }
            targetSessionId = sessionId;
          } else {
            targetSessionId = args.sessionId.trim();
          }
        }

        const updated = control.updateTask({
          callerSessionId: sessionId,
          taskId: existing.id,
          metabotId: args.metabotId,
          taskTitle,
          description: args.description,
          prompt,
          schedule,
          workingDirectory: args.workingDirectory,
          sessionMode: args.sessionMode,
          targetSessionId,
          memoryAccess: args.memoryAccess,
          expiresAt,
          exitCondition: args.exitCondition !== undefined ? (effectiveExitCondition || null) : undefined,
          maxFires: args.maxFires,
          enabled: args.enabled,
        });

        return textResult(
          JSON.stringify(
            {
              ok: true,
              task: serializeTaskForAgent(updated, false),
            },
            null,
            2,
          ),
        );
      } catch (error) {
        return textResult(`scheduled_task_update failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  );

  const toggleTool = tool(
    'scheduled_task_toggle',
    'Enable or disable (`enabled: true | false`) a scheduled task. Re-enabling a retired/disabled task resets its `fireCount` for a fresh lifecycle; disabling stops future fires (use this to self-retire a recurring task once its `exitCondition` is satisfied).',
    {
      taskId: z.string().min(1).describe('Scheduled task UUID'),
      enabled: z.boolean().describe('true = enable, false = disable'),
    },
    async (args: { taskId: string; enabled: boolean }) => {
      try {
        const check = assertTaskAccess(args.taskId);
        if (!check.ok || !check.task) return textResult(check.error ?? 'Access denied', true);
        const { task, warning } = control.toggleTask(check.task.id, Boolean(args.enabled));
        return textResult(
          JSON.stringify(
            {
              ok: true,
              warning,
              task: serializeTaskForAgent(task, false),
            },
            null,
            2,
          ),
        );
      } catch (error) {
        return textResult(`scheduled_task_toggle failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  );

  const runTool = tool(
    'scheduled_task_run',
    'Trigger an immediate manual execution (`action: "run"`, non-blocking) or stop an in-flight execution (`action: "stop"`). An early manual run preserves the original future one-shot time. A direct reminder generates a preview in Notification Center. Other tasks actually execute now, including their normal side effects.',
    {
      taskId: z.string().min(1).describe('Scheduled task UUID'),
      action: z.enum(['run', 'stop']).optional().describe('"run" (default) triggers immediate background execution; "stop" aborts an in-flight run.'),
    },
    async (args: { taskId: string; action?: 'run' | 'stop' }) => {
      try {
        const check = assertTaskAccess(args.taskId);
        if (!check.ok || !check.task) return textResult(check.error ?? 'Access denied', true);
        if (args.action === 'stop') {
          const stopped = control.stopTask(check.task.id);
          return textResult(JSON.stringify({ ok: true, ...stopped }, null, 2));
        }
        const triggered = control.runTaskNow(check.task.id);
        return textResult(JSON.stringify({ ok: true, ...triggered }, null, 2));
      } catch (error) {
        return textResult(`scheduled_task_run failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  );

  const deleteTool = tool(
    'scheduled_task_delete',
    'Permanently delete a scheduled task (stops any running fire first and removes its schedule). Prefer `scheduled_task_toggle(enabled: false)` when pausing temporarily.',
    {
      taskId: z.string().min(1).describe('Scheduled task UUID to delete'),
    },
    async (args: { taskId: string }) => {
      try {
        const check = assertTaskAccess(args.taskId);
        if (!check.ok || !check.task) return textResult(check.error ?? 'Access denied', true);
        const deleted = control.deleteTask(check.task.id);
        return textResult(JSON.stringify({ ok: true, ...deleted }, null, 2));
      } catch (error) {
        return textResult(`scheduled_task_delete failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  );

  return [listTool, createTool, updateTool, toggleTool, runTool, runsTool, deleteTool];
}
