import { buildOwnerTurnInputPrompt } from './coworkPromptStrategy';
import { hasLocalAcceptanceMarker } from '../shared/studioLocalAcceptance';

// Studio chapter auto-close triggers (Phase 1 slice 3): context budget, kernel
// compaction sync, and manual close. Pure decision logic — the
// runner feeds it the turn-end state and acts on the verdict, so the policy
// is unit-testable without a live session.
//
// Budget trigger: a Studio working set that outgrows the budget compacts at
// the NEXT turn boundary without changing the conversational chapter — the 2026-11-18
// post-mortem session ran a full day to 530K tokens with zero compaction and
// degraded on every flash-tier axis. The budget is the SMALLER of a fixed
// working-set cap and a fraction of the route's real context window, so a
// 128K-window model triggers proportionally earlier instead of never.
//
// Task completion is not itself a conversational boundary. Several tasks may
// belong to one ongoing Studio conversation, so tasks and context pressure do
// not create visible chapters. High-confidence semantic boundaries or an
// explicit user action close a chapter.

/**
 * Fixed working-set cap for Studio compaction maintenance. Chosen from the incident
 * forensics: flash-tier attention degrades well before provider compaction
 * thresholds fire (0.8 × 1M), and the ME-billed relay prices each turn by
 * input size — ~260K keeps per-turn cost bounded and quality in the
 * comfortable zone. It no longer creates a user-visible chapter.
 */
export const STUDIO_CHAPTER_BUDGET_TOKENS = 260_000;

/** Budget as a fraction of the route's declared context window for smaller windows. */
export const STUDIO_CHAPTER_BUDGET_WINDOW_RATIO = 0.55;

/**
 * Minimum auto-close interval per session: when a close (or its compaction)
 * fails, the usage can stay above budget and every subsequent turn would
 * re-trigger — the interval bounds the retry storm and the divider spam.
 */
export const STUDIO_CHAPTER_AUTOCLOSE_MIN_INTERVAL_MS = 30 * 60 * 1000;

/** Avoid turning brief conversational detours into their own chapters. */
export const STUDIO_SEMANTIC_BOUNDARY_MIN_MESSAGES = 6;

/** Windows below this are too small to benefit from chaptering (kernel compaction owns them). */
const MIN_CHAPTERABLE_WINDOW_TOKENS = 48_000;

/**
 * The budget threshold for one route's context window: the smaller of the
 * fixed cap and the window ratio. Null when the window is unknown or too
 * small to chapter.
 */
export function studioChapterBudgetThreshold(contextWindow: number | null | undefined): number | null {
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow < MIN_CHAPTERABLE_WINDOW_TOKENS) {
    return null;
  }
  return Math.min(STUDIO_CHAPTER_BUDGET_TOKENS, Math.floor(contextWindow * STUDIO_CHAPTER_BUDGET_WINDOW_RATIO));
}

// A Worker card closing only ends the conversation's task if that card
// stands alone. Managed tasks own their boundary via onTaskCompleted.
export function delegationChapterBoundary(
  task: { id?: string; longtermTaskId?: string | null; longtermReportSessionId?: string | null; sourceSessionId?: string | null } | null | undefined,
  caller: string,
) {
  if (!task?.id || task.longtermTaskId) return null;
  return { sessionId: task.longtermReportSessionId || task.sourceSessionId || caller, taskId: task.id };
}

export interface StudioChapterAutoCloseInput {
  isStudioOwnerSession: boolean;
  /** Real per-session context usage as the host measured it last turn; estimator values must pass isRealUsage=false. */
  usage: { usedTokens: number; contextWindow: number; isRealUsage: boolean } | null;
  /** A task completed to done in this conversation since the last evaluation. */
  pendingTaskBoundary: boolean;
  /** A high-confidence, model-classified independent owner topic at turn end. */
  pendingSemanticBoundary?: boolean;
  /**
   * True when DSH kernel auto-compacted the session mid-turn or during an idle
   * kernel wake without a Studio chapter close having initiated it. In that
   * state the JSONL working set has ALREADY compacted, so we must synthesize a
   * durable Studio chapter card from SQLite and advance the chapter boundary
   * (without firing a second manual compaction).
   */
  pendingKernelCompaction?: boolean;
  /** Substantive user/assistant messages in the ACTIVE chapter so far. */
  chapterMessageCount: number;
  /** Epoch ms of this session's last AUTO chapter close, or null. */
  lastAutoCloseAt: number | null;
  now: number;
}

export type StudioChapterAutoCloseDecision =
  | { reason: 'semantic_boundary' }
  | { reason: 'task_boundary' }
  | { reason: 'compaction' }
  | { reason: 'budget'; usedTokens: number; threshold: number }
  | null;

/**
 * The turn-end verdict.
 * 1. Kernel compaction sync runs even inside the rate-limit window because DSH
 *    already compacted the underlying transcript — writing the chapter card
 *    preserves continuity without triggering another compaction.
 * 2. Task boundary wins over budget when both fire (the close reason names the
 *    sharper boundary); a boundary on an insubstantial chapter falls through to
 *    the budget check instead of forcing a compaction.
 */
export function resolveStudioChapterAutoClose(input: StudioChapterAutoCloseInput): StudioChapterAutoCloseDecision {
  if (!input.isStudioOwnerSession) return null;
  if (input.pendingSemanticBoundary && input.chapterMessageCount >= STUDIO_SEMANTIC_BOUNDARY_MIN_MESSAGES) {
    return { reason: 'semantic_boundary' };
  }
  if (input.pendingKernelCompaction && input.chapterMessageCount >= 2) {
    return { reason: 'compaction' };
  }
  if (input.lastAutoCloseAt != null && input.now - input.lastAutoCloseAt < STUDIO_CHAPTER_AUTOCLOSE_MIN_INTERVAL_MS) {
    return null;
  }
  if (input.usage && input.usage.isRealUsage) {
    const threshold = studioChapterBudgetThreshold(input.usage.contextWindow);
    if (threshold != null && input.usage.usedTokens >= threshold) {
      return { reason: 'budget', usedTokens: input.usage.usedTokens, threshold };
    }
  }
  return null;
}

// Owner intent only. Quoted text, bare questions and task completion are not
// evidence of a change of topic. Use the same turn-end guard as the classifier.
export function explicitlyStartsStudioTopic(text: string): boolean {
  const body = hasLocalAcceptanceMarker(text) ? text.slice(text.indexOf('\n') + 1) : text;
  return /^(?:换个话题|另起一章|新话题|new topic|start a new chapter)(?:[。.:：，,]|\r?\n)\s*\S/i.test(body.trim());
}

/** Match the controller's exact envelope against the persisted owner row.
 * Do not infer ownership from XML fragments in an arbitrary tool response. */
export function matchesStudioOwnerPrompt(prompt: string, text: string): boolean {
  return !!text.trim() && (prompt === text || prompt === buildOwnerTurnInputPrompt(text));
}
