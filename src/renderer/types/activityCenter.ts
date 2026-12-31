import type { TaskCollaboration } from './taskCollaboration';
import type { DeliveryIssue } from '../../shared/deliveryIssue';

export type CenterMode = 'task' | 'process' | 'notification';
/** An observed execution, independent of its parent goal and any review. */
export interface ActivityRun {
  id: string;
  kind: 'worker' | 'schedule' | 'supervision' | 'surf' | 'dream' | 'report' | 'orderbook';
  /** Exact result of this orderbook execution, independent of later trades on its task. */
  tradeStatus?: string;
  title: string;
  actor: string;
  state: string;
  at: number;
  startedAt?: number;
  endedAt?: number;
  sessionId?: string;
  botId?: number;
  stepId?: string;
  /** Queue position among repeated attempts on one managed subtask, never a delivery version. */
  attemptNumber?: number;
  /** Exact next Worker run in a validated sequence, if this one was interrupted. */
  continuedByRunId?: string;
  revisesVersion?: number;
  /** Original task before its revisions are grouped for display. */
  taskId?: string;
  detail?: string;
}
export type ActivityKind = 'task' | 'orchestration' | 'schedule' | 'surf' | 'dream' | 'studio' | 'supervision' | 'report' | 'system' | 'order' | 'collaboration';

export interface TaskAgent {
  botId: number;
  name: string;
  globalMetaId?: string;
  twin: boolean;
}

/** Read-only attribution. Local IDs are meaningful only inside this instance. */
export interface TaskResponsibility {
  channel: string;
  coordinator?: TaskAgent;
  conflicting?: boolean;
  automatic?: boolean;
  focus?: { id: string; title: string; status: string; assignee?: TaskAgent; interrupted?: boolean };
  active: TaskAgent[];
  pendingReview: number;
}
export interface ActivityLog {
  at: number;
  actor: string;
  text: string;
  status?: string;
}

export interface ActivityDecision {
  collaboration?: TaskCollaboration;
  targets?: { taskId: string; stepId: string }[];
  choices?: string[];
  choiceDetails?: { label: string; description?: string; recommended?: boolean }[];
  replyState?: 'processing' | 'unresolved';
  stepId?: string;
  id: string;
  title: string;
  question: string;
  background: string;
  progress: string;
  recommendation: string;
  next: string;
  at: number;
  report: string;
  /** Preview only. Never treat an unmarked attachment as an acceptance target. */
  previewOnly?: string;
  /** A direct step handoff, not an approval or a verified receipt. */
  reviewRequested?: boolean;
  delivery?: string;
  deliveryUnavailable?: boolean;
  deliveryIssue?: DeliveryIssue;
}

export interface ScheduleContext {
  botId?: number;
  live?: boolean;
  source: 'surf' | 'dream' | 'studio' | 'chat' | 'a2a' | 'human' | 'other' | 'unknown';
  autonomous: boolean;
  purpose: string;
  result: string;
  lastStatus: string;
  lastAt: number;
  sourceSessionId?: string;
  historicalRequest?: string;
  dreamDate?: string;
  expected?: string;
  oneShot: boolean;
}

export interface TwinActivityNote {
  at: number;
  reviewer: string;
  title: string;
  risk: 'interact_local' | 'chain_write' | 'hint';
  disposition: 'pending' | 'retry' | 'unresolved' | 'guidance' | 'archive';
  reason: string;
  conclusion: string;
}

export interface ActivityProcess {
  runs?: ActivityRun[];
  /** Latest orderbook result only. The parent task has an independent lifecycle. */
  trade?: { status: string; headline: string; detail: string; at: number; runId?: string };
  responsibility?: TaskResponsibility;
  aliases?: string[];
  collaboration?: TaskCollaboration;
  collaborations?: TaskCollaboration[];
  reviews?: TwinActivityNote[];
  schedule?: ScheduleContext;
  localGrant?: 'active' | 'revoked';
  unverifiedReport?: string;
  studioChapter?: number;
  twinAcceptance?: { outcome?: string; path: string; verifiedSubtasks: number; verifiedCriteria: number };
  deliveryTaskId?: string;
  focusTaskId?: string;
  family?: { taskId: string; title: string; state: string; hasDelivery: boolean }[];
  workers?: { taskId: string; botId?: number; submission?: 'verified' | 'submitted' | 'missing' | 'late' | 'superseded' | 'discarded'; runState: string; name: string; title: string; state: string; at: number }[];
  steps?: { total: number; accepted: number; skipped: number };
  deliveryUnavailable?: boolean;
  deliveryIssue?: DeliveryIssue;
  rulings?: { at: number; note: string; title?: string }[];
  pendingTodos?: number;
  id: string;
  title: string;
  kind: ActivityKind;
  actor: string;
  at: number;
  state: string;
  origin: string;
  reason: string;
  next?: number;
  stop?: string;
  sourceId?: string;
  blocker?: { kind?: 'owner_review_gap'; step: string; stepId: string; at: number; reason: string; next: string };
  briefing?: { day: string; markdown: string; versions: number; hasReplies: boolean; earlierEditions?: boolean };
  followUps?: { at: number; summary: string }[];
  sessions: string[];
  logs: ActivityLog[];
  decisions: ActivityDecision[];
  reports: { path: string; at: number; label: string; source?: 'accepted' | 'restored' | 'reviewed' | 'decision' | 'pastDecision' }[];
}

export interface ActivityDigest {
  day: string;
  at: number;
  groups: { id: string; runs: number; failures: number; latest: string; followUps?: number; historicalRequest?: string; afterBriefing?: number; reviewed?: number }[];
}

export interface ActivityReminder {
  eventId: string;
  taskId: string;
  at: number;
  text: string;
  preview: boolean;
  unread: boolean;
}

export interface ActivitySnapshot {
  reminders?: ActivityReminder[];
  /** Live Studio presence only. A Twin can handle several turns without owning an execution record. */
  activeStudio?: { botId: number; actor: string }[];
  autonomousRuleLimit?: number;
  processes: ActivityProcess[];
  digests: ActivityDigest[];
}

export type ActivityResult<T> = { success: true; data: T } | { success: false; error: string };
