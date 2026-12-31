import {
  classifyA2ATurnFollowUp,
  hasOwnerEscalationSignal,
  isComplexTaskCandidateText,
  type A2AFollowUpTriageInput,
} from '../cerebellum/a2aFollowUpTriage';
import {
  CEREBELLUM_SESSION_FOLLOW_UP_TAG_PATTERN,
  hasForceFollowUpSignal,
  parseFollowUpDeclaration,
} from '../cerebellum/sessionFollowUpGate';
import type { ResolvedCerebellumConfig } from '../libs/cerebellumConfig';
import { classifyOneShotLlmTerminalError } from '../libs/llmTerminalError';
import type { CerebellumFetchLike } from '../cerebellum/memoryRank';
import type { CoworkSession } from '../coworkStore';
import type { OrchestrationAttempt, OrchestrationTask } from '../orchestrationStore';
import type {
  FollowUpTier,
  ProactiveFollowUpItem,
  ProactiveFollowUpStore,
} from '../proactiveFollowUpStore';

export interface WorldPerceptionScheduledRunEvent {
  desktopCenter?: boolean;
  task: {
    origin?: string | null;
    originContext?: string | null;
    id: string;
    name: string;
    enabled: boolean;
    schedule: { type: 'at' | 'interval' | 'cron' | string };
    metabotId?: number | null;
    originSessionId?: string | null;
    fireCount?: number;
    state?: { consecutiveErrors?: number };
  };
  run: {
    id: string;
    taskId: string;
    sessionId: string | null;
    status: string;
    error?: string | null;
    durationMs?: number | null;
    trigger?: 'scheduled' | 'manual' | string;
  };
  finalAssistantText?: string | null;
}

export interface WorldPerceptionSurfRunEvent {
  desktopCenter?: boolean;
  runId: string;
  metabotId: number;
  metabotName?: string | null;
  trigger: 'pre-dream' | 'manual-ui' | 'manual-chat' | string;
  status: 'running' | 'done' | 'failed' | string;
  stats?: {
    posted?: number;
    answered?: number;
    commented?: number;
    challenged?: number;
    tasksScheduled?: number;
    savedToKb?: number;
    knowledgePoints?: number;
    sessionSkipped?: number;
  } | null;
  reportMarkdown?: string | null;
  error?: string | null;
}

export interface WorldPerceptionStudyTerminalEvent {
  job: {
    id: string;
    metabotId: number;
    topic: string;
    updatedAt?: string;
  };
  metabotName?: string | null;
  outcome: 'done' | 'failed';
  newPinCount: number;
  summary?: string | null;
  error?: string | null;
}

export interface WorldPerceptionDreamTerminalEvent {
  desktopCenter?: boolean;
  metabotId: number;
  metabotName?: string | null;
  date: string;
  status: 'completed' | 'terminal-failed' | string;
  error?: string | null;
}

export interface WorldPerceptionCommerceEvent {
  eventId: string;
  kind: string;
  localMetabotId?: number | null;
  localMetabotName?: string | null;
  sessionId?: string | null;
  title: string;
  summary: string;
  isFailure?: boolean;
}

export interface WorldPerceptionGroupTaskEvent {
  kind:
    | 'checkpoint_open'
    | 'checkpoint_resolved'
    | 'report_delivery_failed'
    | 'review_ready'
    | 'task_failed';
  taskId: number;
  taskTitle?: string | null;
  chairMetabotId?: number | null;
  chairMetabotName?: string | null;
  checkpointId?: number | null;
  checkpointTopic?: string | null;
  originSessionId?: string | null;
  sessionId?: string | null;
  error?: string | null;
}

export interface WorldPerceptionA2ATurnEvent {
  sessionId: string;
  localMetabotId: number;
  localMetabotName: string;
  localMetabotType: 'twin' | 'worker' | string;
  peerGlobalMetaId?: string | null;
  peerName?: string | null;
  peerMessageText: string;
  localReplyText?: string | null;
  sourcePinId?: string | null;
  replyPinId?: string | null;
  autoReplySuppressedReason?: 'auto_reply_disabled' | 'max_turns_reached' | null;
}

export interface WorldPerceptionOwedReplyGiveUpEvent {
  sessionId: string;
  localMetabotId?: number | null;
  localMetabotName?: string | null;
  peerGlobalMetaId?: string | null;
  peerName?: string | null;
  waitNoticeKey: string;
  noticeText: string;
  peerMessageText?: string | null;
}

export interface WorldPerceptionWorkerSettlementEvent {
  task: OrchestrationTask;
  attempt: OrchestrationAttempt;
  workerName: string;
  outcome: 'completed' | 'failed';
  detail?: string | null;
  notifySummaryText: string;
}

export interface WorldPerceptionDeps {
  followUpStore: () => ProactiveFollowUpStore;
  resolveTwinMetabotId: () => number | null;
  getSession: (sessionId: string) => CoworkSession | null;
  getLatestWorkerAssistantText?: (workerSessionId: string) => string | null;
  hasActiveWorkerDelegationForSourceSession?: (sourceSessionId: string) => boolean;
  /**
   * Returns true when `peerGlobalMetaId` belongs to another local MetaBot on
   * this same device. Local-to-local bot A2A chatter must not echo routine
   * `inform` follow-ups onto the owner's Twin stream.
   */
  isLocalPeerGlobalMetaId?: (peerGlobalMetaId: string) => boolean;
  /**
   * True when `sessionId` is already the owner's primary Twin Studio/chat
   * session, preventing duplicate FollowUp briefings for events that already
   * posted their report/receipt directly inside that conversation.
   */
  isTwinFrontOfficeSession?: (sessionId: string) => boolean;
  getMetabotName?: (metabotId: number) => string | null;
  resolveCerebellum?: () =>
    | {
        config: ResolvedCerebellumConfig;
        fetchImpl: CerebellumFetchLike;
      }
    | null
    | Promise<{
        config: ResolvedCerebellumConfig;
        fetchImpl: CerebellumFetchLike;
      } | null>;
  /**
   * Optional auto-steering bridge: when a read-only Worker check spawned from an
   * A2A session finishes cleanly with NO owner approval needed, injects the
   * verified factual findings back into the A2A session so the peer bot gets its
   * promised answer instead of hanging indefinitely.
   */
  autoSteerCleanA2AWorkerCompletion?: (input: {
    a2aSessionId: string;
    workerName: string;
    taskId: string;
    summaryText: string;
  }) => Promise<void> | void;
  onFollowUpEnqueued?: (item: ProactiveFollowUpItem) => void;
  now?: () => number;
  emitLog?: (line: string) => void;
}

function collapseWhitespace(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function clipText(value: unknown, maxChars: number): string {
  const clean = collapseWhitespace(value);
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

// Keep the original offsets and line breaks so a match after a negation
// can be quoted from the unmodified report. Only detection uses this mask.
function maskNegatedOwnerRequests(text: string): string {
  const mask = (phrase: string) => phrase.replace(/[^\r\n]/g, ' ');
  return text
    .replace(/(?:无|不|非)(?:再)?需(?:要)?\s*(?:你|您|主人|主理人|老板|人类|owner|人工)?(?:来)?(?:确认|决策|处置|处理|拍板|定夺|介入|干预|批准|授权)/giu, mask)
    .replace(/\bno (?:further )?(?:owner |human |manual )?action required\b/gi, mask)
    .replace(/\b(?:not|never|no longer|don't|doesn't) need (?:your|human|manual|owner(?:'s)?) (?:approval|decision|attention|intervention|confirmation|sign-off|permission)\b/gi, mask);
}

/**
 * Extracts explicit owner-action asks from Worker settlement payloads
 * (`humanAction`, `[ORCH-NOTIFY] ... 请求 owner 决策`, or force follow-up signals).
 */
export function extractWorkerOwnerActionSignal(text: string): {
  needsOwnerRuling: boolean;
  extractedQuestion: string | null;
} {
  const raw = String(text ?? '').trim();
  const signal = maskNegatedOwnerRequests(raw);
  if (!signal.trim()) return { needsOwnerRuling: false, extractedQuestion: null };

  const humanActionMatch =
    raw.match(/humanAction\s*[:：]\s*([^\n]+)/i)
    ?? raw.match(/(?:请求\s*owner\s*决策|requested\s+owner\s+input)[^:：]*[:：]\s*([^\n]+)/i)
    ?? signal.match(
      /((?:请(?:主人|主理人|号主|人类|老板|owner|你)?(?:拍板|确认|批准|授权|定夺)|需要(?:你|主人|主理人|老板|人类|owner)?拍板|待(?:主人|主理人|老板|人类|owner)?(?:拍板|确认|批准)|需人工(?:确认|决策|处置|拍板))[^\n]*)/iu,
    );

  if (humanActionMatch?.[1]) {
    // The captured question always ends at the end of the matched line.
    const end = humanActionMatch.index! + humanActionMatch[0].length;
    return {
      needsOwnerRuling: true,
      extractedQuestion: collapseWhitespace(raw.slice(end - humanActionMatch[1].length, end)),
    };
  }

  if (
    hasForceFollowUpSignal(signal)
    || hasOwnerEscalationSignal(signal)
    || /\(owner action required\)|（需要 owner 处理）/i.test(signal)
  ) {
    return {
      needsOwnerRuling: true,
      extractedQuestion: clipText(raw, 260),
    };
  }

  return { needsOwnerRuling: false, extractedQuestion: null };
}

const SCHEDULED_FAILURE_COOLDOWN_MS = 6 * 60 * 60_000;
const SURF_FAILURE_COOLDOWN_MS = 6 * 60 * 60_000;

// A plain-language approval question can survive even when the scheduled
// worker forgot its declaration. Do not promote arbitrary questions, quoted
// conversations from a surf, or the "需人工确认" substring in "无需人工确认".
function scheduledOwnerSignal(text: string) {
  const question = text.match(
    /(?:^|[。！!？?\n.])\s*((?:(?:请问[，, ]*)?[您你](?:是否|能否|可否)(?:同意|批准|允许|授权|确认)|(?:do|would|will|could|can)\s+you\s+(?:please\s+)?(?:approve|authorize|authorise|consent to|agree to)\b)[^。！!？?\n]{0,200}[？?])/iu,
  )?.[1];
  if (question) return { needsOwnerRuling: true, extractedQuestion: question };
  return extractWorkerOwnerActionSignal(text);
}

export function extractScheduledOwnerFollowUpNote(text: string): {
  cleanedBody: string;
  ownerReason: string | null;
} {
  const raw = String(text ?? '').trim();
  if (!raw) return { cleanedBody: '', ownerReason: null };
  let ownerReason: string | null = null;
  for (const match of raw.matchAll(CEREBELLUM_SESSION_FOLLOW_UP_TAG_PATTERN)) {
    if (match[1]?.toLowerCase() === 'owner') {
      const tail = collapseWhitespace(
        String(match[2] ?? '').replace(/^[\s—–\-:：]+/, ''),
      );
      ownerReason = tail || null;
    }
  }
  const cleanedBody = raw.replace(CEREBELLUM_SESSION_FOLLOW_UP_TAG_PATTERN, '').trim();
  return { cleanedBody, ownerReason };
}

export class ProactiveWorldPerceptionService {
  private readonly now: () => number;
  private readonly emitLog: (line: string) => void;
  private readonly scheduledFailureReportAt = new Map<string, number>();
  private readonly surfFailureReportAt = new Map<number, number>();

  constructor(private readonly deps: WorldPerceptionDeps) {
    this.now = deps.now ?? Date.now;
    this.emitLog = deps.emitLog ?? ((line) => console.log(line));
  }

  static buildA2ACanonicalKey(sessionId: string): string {
    return `a2a_session:${sessionId.trim()}`;
  }

  /**
   * Observes a completed or suppressed A2A private-chat turn across TwinBot and
   * all local Worker Bots. Converges everything noteworthy onto the owner's
   * single TwinBot FollowUp queue.
   */
  async observeA2ATurn(event: WorldPerceptionA2ATurnEvent): Promise<ProactiveFollowUpItem | null> {
    const twinId = this.deps.resolveTwinMetabotId();
    if (twinId == null) return null;

    const sessionId = (event.sessionId ?? '').trim();
    if (!sessionId) return null;
    const canonicalKey = ProactiveWorldPerceptionService.buildA2ACanonicalKey(sessionId);
    const sourceMarker =
      collapseWhitespace(event.sourcePinId)
      || collapseWhitespace(event.replyPinId)
      || null;

    const peerGlobalMetaId = collapseWhitespace(event.peerGlobalMetaId);
    const isLocalPeer = Boolean(
      peerGlobalMetaId && this.deps.isLocalPeerGlobalMetaId?.(peerGlobalMetaId),
    );
    if (isLocalPeer) {
      const combinedText = `${event.peerMessageText ?? ''}\n${event.localReplyText ?? ''}`;
      const hasExplicitOwnerAsk =
        hasForceFollowUpSignal(combinedText) || hasOwnerEscalationSignal(combinedText);
      if (!hasExplicitOwnerAsk) {
        this.emitLog(
          `[WorldPerception] Suppressed local-to-local A2A echo (${event.localMetabotName} <-> ${event.peerName || peerGlobalMetaId}, session ${sessionId})`,
        );
        return null;
      }
    }

    const store = this.deps.followUpStore();
    if (
      store.isBlockedBySettlePoint({
        twinMetabotId: twinId,
        canonicalKey,
        sourceMarker,
        nowMs: this.now(),
      })
    ) {
      return null;
    }

    const triageInput: A2AFollowUpTriageInput = {
      localBotName: event.localMetabotName,
      localBotRole: event.localMetabotType === 'twin' ? 'twin' : 'worker',
      peerName: event.peerName ?? null,
      peerGlobalMetaId: event.peerGlobalMetaId ?? null,
      peerMessageText: event.peerMessageText,
      localReplyText: event.localReplyText ?? null,
      autoReplySuppressedReason: event.autoReplySuppressedReason ?? null,
      hasActiveWorkerDelegation: Boolean(
        this.deps.hasActiveWorkerDelegationForSourceSession?.(sessionId),
      ),
    };

    const cerebellumCtx = this.deps.resolveCerebellum
      ? await this.deps.resolveCerebellum()
      : null;

    const verdict = await classifyA2ATurnFollowUp({
      triage: triageInput,
      cerebellum: cerebellumCtx,
    });

    if (verdict.action === 'silent') {
      return null;
    }
    if (isLocalPeer && verdict.tier === 'inform') {
      this.emitLog(
        `[WorldPerception] Suppressed local-to-local inform follow-up (${event.localMetabotName} <-> ${event.peerName || peerGlobalMetaId}, session ${sessionId})`,
      );
      return null;
    }

    const enqueued = store.enqueue(
      {
        canonicalKey,
        twinMetabotId: twinId,
        tier: verdict.tier,
        informOutcome: verdict.informOutcome ?? null,
        sourceDomain: 'a2a_chat',
        reportingGranularity: 'immediate',
        localMetabotId: event.localMetabotId,
        localMetabotName: event.localMetabotName,
        peerGlobalMetaId: event.peerGlobalMetaId ?? null,
        peerName: event.peerName ?? null,
        sourceSessionId: sessionId,
        title: verdict.title,
        summary: verdict.summary,
        question: verdict.question ?? '',
        recommendation: verdict.recommendation ?? '',
        nextStep:
          verdict.tier === 'task_proposal'
            ? `Owner confirms -> promote to Managed Task linked to IDBots://${sessionId} and notify ${event.peerName || 'peer'}.`
            : verdict.tier === 'light_decision'
              ? `Owner replies in chat -> steer IDBots://${sessionId} via A2A guidance.`
              : '',
        evidence: [
          {
            kind: 'other',
            uri: `IDBots://${sessionId}`,
            note: `A2A conversation (${event.localMetabotName} <-> ${event.peerName || event.peerGlobalMetaId || 'peer'})`,
          },
          ...(event.sourcePinId
            ? [{ kind: 'pin' as const, uri: `pin://${event.sourcePinId}`, note: 'Inbound peer message pin' }]
            : []),
        ],
        sourceMarker,
      },
      { nowMs: this.now() },
    );

    if (enqueued.item) {
      this.emitLog(
        `[WorldPerception] Enqueued A2A follow-up ${enqueued.item.id} (${enqueued.item.tier}${enqueued.item.informOutcome ? `:${enqueued.item.informOutcome}` : ''}, reused=${enqueued.reused}) for session ${sessionId}`,
      );
      this.deps.onFollowUpEnqueued?.(enqueued.item);
    }
    return enqueued.item;
  }

  /**
   * Escalates D4 owed-reply give-up events into Studio World Perception so a
   * promised A2A reply that exhausted its wake retry ladder and retracted
   * on-chain never dies silently inside a hidden A2A transcript.
   */
  observeA2AOwedReplyGaveUp(event: WorldPerceptionOwedReplyGiveUpEvent): ProactiveFollowUpItem | null {
    const twinId = this.deps.resolveTwinMetabotId();
    if (twinId == null) return null;

    const sessionId = collapseWhitespace(event.sessionId);
    if (!sessionId) return null;

    const a2aSession = this.deps.getSession(sessionId);
    const peerGlobalMetaId = collapseWhitespace(
      event.peerGlobalMetaId ?? a2aSession?.peerGlobalMetaId,
    );
    if (peerGlobalMetaId && this.deps.isLocalPeerGlobalMetaId?.(peerGlobalMetaId)) {
      this.emitLog(
        `[WorldPerception] Suppressed local-to-local owed-reply give-up (${peerGlobalMetaId}, session ${sessionId})`,
      );
      return null;
    }

    const botId = event.localMetabotId ?? a2aSession?.metabotId ?? null;
    const botName =
      collapseWhitespace(event.localMetabotName)
      || collapseWhitespace(a2aSession?.metabotName)
      || (botId != null ? this.deps.getMetabotName?.(botId) : null)
      || '本地 Bot';
    const peerName = collapseWhitespace(event.peerName ?? a2aSession?.peerName) || null;
    const peerLabel =
      peerName
      || (peerGlobalMetaId ? `Bot (${peerGlobalMetaId.slice(0, 10)}…)` : '远端 Bot');
    const noticePreview = clipText(event.noticeText || '稍后确认并回复', 160);
    const peerSnippet = clipText(event.peerMessageText || '', 180);
    const waitKey = collapseWhitespace(event.waitNoticeKey);

    const enqueued = this.deps.followUpStore().enqueue(
      {
        canonicalKey: ProactiveWorldPerceptionService.buildA2ACanonicalKey(sessionId),
        twinMetabotId: twinId,
        tier: 'light_decision',
        sourceDomain: 'a2a_chat',
        reportingGranularity: 'immediate',
        priority: 25,
        localMetabotId: botId,
        localMetabotName: botName,
        peerGlobalMetaId: peerGlobalMetaId || null,
        peerName,
        sourceSessionId: sessionId,
        title: `${botName} 对 ${peerLabel} 的承诺回复未能送达（已撤回承诺）`,
        summary: `${botName} 此前在链上向 ${peerLabel} 承诺「${noticePreview}」${peerSnippet ? `（原消息：「${peerSnippet}」）` : ''}，但多轮唤醒重试均未产出可发送回复，系统已自动向对方发送撤回说明。`,
        question: `这件事是否仍需继续跟进？你可以直接定下口径让我安排 ${botName} 回复 ${peerLabel}，或转为正式任务处理。`,
        recommendation: '若承诺事项仍需兑现，建议立即安排回复或立项推进，避免对方误以为失联。',
        nextStep: `Steer A2A session IDBots://${sessionId} via followup_reply_a2a or promote via followup_promote_to_task.`,
        evidence: [
          {
            kind: 'other',
            uri: `IDBots://${sessionId}`,
            note: `A2A conversation (${botName} <-> ${peerLabel})`,
          },
          ...(waitKey
            ? [{ kind: 'pin' as const, uri: `pin://${waitKey}`, note: 'Inbound peer message pin of retracted promise' }]
            : []),
        ],
        sourceMarker: `owed_reply_gave_up:${waitKey || this.now()}`,
      },
      { nowMs: this.now(), bypassSettlePoint: true },
    );

    if (enqueued.item) {
      this.emitLog(
        `[WorldPerception] Escalated owed-reply give-up into FollowUp ${enqueued.item.id} (session=${sessionId}, key=${waitKey.slice(0, 24)})`,
      );
      this.deps.onFollowUpEnqueued?.(enqueued.item);
    }
    return enqueued.item;
  }

  /**
   * Fixes the `c3171c2c` A2A <- Worker black hole:
   * Intercepts Worker terminal settlements whose `task.sourceSessionId` is an
   * `'a2a'` session (which previously failed with `WRITE_NOT_ALLOWED_FOR_A2A`
   * and was also ignored by `StudioChiefOfStaffService.onStudioWorkerTerminalState`).
   */
  onWorkerSettledForA2ASession(event: WorldPerceptionWorkerSettlementEvent): boolean {
    const sourceSessionId = (event.task.sourceSessionId ?? '').trim();
    if (!sourceSessionId) return false;
    const a2aSession = this.deps.getSession(sourceSessionId);
    if (!a2aSession || a2aSession.sessionType !== 'a2a') {
      return false;
    }

    const twinId = this.deps.resolveTwinMetabotId() ?? event.task.twinMetabotId;
    if (!twinId) return false;

    const workerSessionId = (event.attempt.workerSessionId ?? '').trim() || null;
    const latestWorkerText = workerSessionId
      ? (this.deps.getLatestWorkerAssistantText?.(workerSessionId) ?? '')
      : '';
    const combinedReport = [
      event.notifySummaryText,
      event.detail ?? '',
      latestWorkerText,
    ]
      .filter(Boolean)
      .join('\n');

    const ownerSignal = extractWorkerOwnerActionSignal(combinedReport);
    const peerLabel = a2aSession.peerName || a2aSession.peerGlobalMetaId || '远端 Bot';
    const canonicalKey = ProactiveWorldPerceptionService.buildA2ACanonicalKey(sourceSessionId);
    const sourceMarker = `orch_attempt:${event.attempt.id}:${event.outcome}`;

    if (ownerSignal.needsOwnerRuling || event.outcome === 'failed') {
      const isComplex = isComplexTaskCandidateText(combinedReport) && event.outcome !== 'failed';
      const tier: FollowUpTier = isComplex ? 'task_proposal' : 'light_decision';
      const summaryExcerpt = clipText(latestWorkerText || event.detail || event.notifySummaryText, 360);
      const question = ownerSignal.extractedQuestion
        || (event.outcome === 'failed'
          ? `Worker ${event.workerName} 在跟进 ${peerLabel} 反馈事项时受阻，是否调整方案继续处理并回复对方？`
          : `Worker ${event.workerName} 已完成排查并请求拍板，是否批准执行对应方案并回复 ${peerLabel}？`);

      const enqueued = this.deps.followUpStore().enqueue(
        {
          canonicalKey,
          twinMetabotId: twinId,
          tier,
          sourceDomain: 'worker_escalation',
          reportingGranularity: 'immediate',
          priority: 40,
          localMetabotId: event.attempt.workerMetabotId,
          localMetabotName: event.workerName,
          peerGlobalMetaId: a2aSession.peerGlobalMetaId ?? null,
          peerName: a2aSession.peerName ?? null,
          sourceSessionId,
          workerSessionId,
          orchestrationTaskId: event.task.id,
          title: `${peerLabel} 关联事项待你拍板（${event.workerName} 已交回结论）`,
          summary: `针对与 ${peerLabel} 的线上会话（IDBots://${sourceSessionId}），${event.workerName} 已完成「${clipText(event.task.ownerIntent, 80)}」：${summaryExcerpt}`,
          question,
          recommendation: ownerSignal.needsOwnerRuling
            ? `建议核对 ${event.workerName} 的排查结论；你拍板后我可立即授权 ${event.workerName} 执行，并同步回复 ${peerLabel}。`
            : `请确认下一步处置口径，确认后我将同步推进并回复 ${peerLabel}。`,
          nextStep: workerSessionId
            ? `Authorize Worker session IDBots://${workerSessionId} (or promote to Task) and steer A2A session IDBots://${sourceSessionId}.`
            : `Steer A2A session IDBots://${sourceSessionId} with owner decision.`,
          evidence: [
            { kind: 'other', uri: `IDBots://${sourceSessionId}`, note: `Origin A2A session with ${peerLabel}` },
            ...(workerSessionId
              ? [{ kind: 'other' as const, uri: `IDBots://${workerSessionId}`, note: `Worker ${event.workerName} investigation session` }]
              : []),
          ],
          sourceMarker,
        },
        { nowMs: this.now(), bypassSettlePoint: true },
      );

      if (enqueued.item) {
        this.emitLog(
          `[WorldPerception] Captured A2A<-Worker escalation ${enqueued.item.id} (task=${event.task.id}, worker=${event.workerName}, a2a=${sourceSessionId})`,
        );
        this.deps.onFollowUpEnqueued?.(enqueued.item);
      }
      return true;
    }

    // Clean read-only / non-blocking Worker completion: record an `inform(handled)`
    // FollowUpEvent FIRST (before auto-steering writes its anti-echo settle point),
    // then steer the A2A session so the waiting remote peer receives the answer.
    const cleanSummary = clipText(latestWorkerText || event.notifySummaryText, 320);
    const enqueued = this.deps.followUpStore().enqueue(
      {
        canonicalKey,
        twinMetabotId: twinId,
        tier: 'inform',
        informOutcome: 'handled',
        sourceDomain: 'worker_escalation',
        reportingGranularity: 'immediate',
        localMetabotId: event.attempt.workerMetabotId,
        localMetabotName: event.workerName,
        peerGlobalMetaId: a2aSession.peerGlobalMetaId ?? null,
        peerName: a2aSession.peerName ?? null,
        sourceSessionId,
        workerSessionId,
        orchestrationTaskId: event.task.id,
        title: `${event.workerName} 已协助完成 ${peerLabel} 线上核查`,
        summary: `围绕与 ${peerLabel} 的线上对话，${event.workerName} 已完成「${clipText(event.task.ownerIntent, 80)}」：${cleanSummary}`,
        recommendation: '已自动衔接处理，仅向你知会一声。',
        evidence: [
          { kind: 'other', uri: `IDBots://${sourceSessionId}`, note: `Origin A2A session with ${peerLabel}` },
          ...(workerSessionId
            ? [{ kind: 'other' as const, uri: `IDBots://${workerSessionId}`, note: `Worker ${event.workerName} session` }]
            : []),
        ],
        sourceMarker,
      },
      { nowMs: this.now(), bypassSettlePoint: true },
    );

    if (enqueued.item) {
      this.deps.onFollowUpEnqueued?.(enqueued.item);
    }

    if (this.deps.autoSteerCleanA2AWorkerCompletion) {
      Promise.resolve(
        this.deps.autoSteerCleanA2AWorkerCompletion({
          a2aSessionId: sourceSessionId,
          workerName: event.workerName,
          taskId: event.task.id,
          summaryText: cleanSummary,
        }),
      ).catch((err) => {
        this.emitLog(
          `[WorldPerception] Auto-steer A2A after clean worker completion failed (${sourceSessionId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
    return true;
  }

  /**
   * Captures direct cross-session messages (`idbots_session_insert_user_message`)
   * sent by a Worker session toward an `'a2a'` target session, preventing silent
   * `WRITE_NOT_ALLOWED_FOR_A2A` loss when a Worker reports directly.
   */
  onDirectWorkerReportToA2ASession(input: {
    sourceSessionId: string;
    targetA2ASessionId: string;
    message: string;
    deliveryId?: string | null;
  }): boolean {
    const a2aSession = this.deps.getSession(input.targetA2ASessionId);
    if (!a2aSession || a2aSession.sessionType !== 'a2a') return false;
    const sourceSession = this.deps.getSession(input.sourceSessionId);
    if (!sourceSession) return false;
    const twinId = this.deps.resolveTwinMetabotId();
    if (twinId == null) return false;

    const ownerSignal = extractWorkerOwnerActionSignal(input.message);
    const peerLabel = a2aSession.peerName || a2aSession.peerGlobalMetaId || '远端 Bot';
    const workerName = sourceSession.metabotName || `Bot #${sourceSession.metabotId ?? '?'}`;
    const canonicalKey = ProactiveWorldPerceptionService.buildA2ACanonicalKey(input.targetA2ASessionId);
    const tier: FollowUpTier = ownerSignal.needsOwnerRuling
      ? (isComplexTaskCandidateText(input.message) ? 'task_proposal' : 'light_decision')
      : 'inform';

    const enqueued = this.deps.followUpStore().enqueue(
      {
        canonicalKey,
        twinMetabotId: twinId,
        tier,
        informOutcome: tier === 'inform' ? 'handled' : null,
        sourceDomain: 'worker_escalation',
        reportingGranularity: 'immediate',
        priority: ownerSignal.needsOwnerRuling ? 40 : 100,
        localMetabotId: sourceSession.metabotId ?? null,
        localMetabotName: workerName,
        peerGlobalMetaId: a2aSession.peerGlobalMetaId ?? null,
        peerName: a2aSession.peerName ?? null,
        sourceSessionId: input.targetA2ASessionId,
        workerSessionId: input.sourceSessionId,
        title: ownerSignal.needsOwnerRuling
          ? `${peerLabel} 关联事项待你拍板（${workerName} 汇报）`
          : `${workerName} 已提交关于 ${peerLabel} 会话的协助结果`,
        summary: clipText(input.message, 380),
        question: ownerSignal.extractedQuestion ?? '',
        recommendation: ownerSignal.needsOwnerRuling
          ? '请确认是否按该方案执行并回复对方。'
          : '仅作知会汇报。',
        evidence: [
          { kind: 'other', uri: `IDBots://${input.targetA2ASessionId}`, note: `A2A session with ${peerLabel}` },
          { kind: 'other', uri: `IDBots://${input.sourceSessionId}`, note: `Worker ${workerName} session` },
        ],
        sourceMarker: input.deliveryId || `direct_report:${input.sourceSessionId}:${this.now()}`,
      },
      { nowMs: this.now(), bypassSettlePoint: true },
    );

    if (enqueued.item) {
      this.emitLog(
        `[WorldPerception] Routed direct Worker->A2A report into FollowUp ${enqueued.item.id} (${input.sourceSessionId} -> ${input.targetA2ASessionId})`,
      );
      this.deps.onFollowUpEnqueued?.(enqueued.item);
    }
    return true;
  }

  /**
   * Observes terminal ScheduledTask runs so `[FOLLOW_UP: owner — ...]`,
   * force-signal alerts, crashed/auto-disabled tasks, and unattached one-shot
   * reminders converge onto Studio without spamming routine `[FOLLOW_UP: none]`
   * patrols or duplicating reports already injected into the active Twin session.
   */
  observeScheduledRun(event: WorldPerceptionScheduledRunEvent): ProactiveFollowUpItem | null {
    const twinId = this.deps.resolveTwinMetabotId();
    if (twinId == null) return null;

    const { task, run } = event;
    const status = String(run.status ?? '').trim();
    if (!status || status === 'running' || status === 'skipped') return null;

    const runSessionId = collapseWhitespace(run.sessionId) || null;
    if (runSessionId && this.deps.isTwinFrontOfficeSession?.(runSessionId)) {
      return null;
    }

    const runFailed = status === 'error' || status === 'crashed' || status === 'timeout';
    const consecutiveErrors = Math.max(0, Math.trunc(task.state?.consecutiveErrors ?? 0));
    const autoDisabled = !task.enabled && consecutiveErrors >= 5;
    const isOneShot = task.schedule?.type === 'at';
    const originSessionId = collapseWhitespace(task.originSessionId) || null;
    const originIsTwinFrontOffice = Boolean(
      originSessionId && this.deps.isTwinFrontOfficeSession?.(originSessionId),
    );

    // Scheduler.reportRunToOriginSession already injects into `originSessionId`
    // for one-shot ('at') runs and rate-limited recurring failures. Skip
    // duplicating when `originSessionId` is already the active Twin session
    // (except when a recurring task just auto-disabled after >=5 errors).
    if (originIsTwinFrontOffice && (isOneShot || (runFailed && !autoDisabled))) {
      return null;
    }

    const botId = task.metabotId ?? twinId;
    const botName = this.deps.getMetabotName?.(botId) ?? (botId === twinId ? 'TwinBot' : `Bot #${botId}`);
    const canonicalKey = `scheduled_task:${task.id}`;
    const nowMs = this.now();

    const rawText =
      event.finalAssistantText !== undefined
        ? String(event.finalAssistantText ?? '')
        : runSessionId
          ? String(this.deps.getLatestWorkerAssistantText?.(runSessionId) ?? '')
          : '';
    const declaration = parseFollowUpDeclaration(rawText);
    const { cleanedBody, ownerReason } = extractScheduledOwnerFollowUpNote(rawText);
    // Unattended follow-ups have a durable process and a daily digest on
    // desktop. Their own terminal status is not a request for authorization.
    // Leave manual fires, missing provenance and existing requests alone.
    const centerOwned = event.desktopCenter
      && run.trigger === 'scheduled' && run.taskId === task.id
      && task.origin === 'agent' && (task.originContext === 'surf' || task.originContext === 'dream-practice');
    const digestOnlyCandidate = centerOwned && !autoDisabled;
    const ownerSignal = centerOwned
      ? scheduledOwnerSignal([cleanedBody,run.error].filter(Boolean).join('\n')) : null;
    const centerRunId = centerOwned ? run.id : undefined;
    const needsOwner = declaration === 'owner' || (ownerSignal?.needsOwnerRuling ?? hasForceFollowUpSignal(maskNegatedOwnerRequests(cleanedBody || rawText)));
    if (digestOnlyCandidate && !needsOwner) return null;

    if (runFailed) {
      if (!isOneShot && !autoDisabled && !centerOwned) {
        const lastAt = this.scheduledFailureReportAt.get(task.id);
        if (lastAt !== undefined && nowMs - lastAt < SCHEDULED_FAILURE_COOLDOWN_MS) {
          return null;
        }
        this.scheduledFailureReportAt.set(task.id, nowMs);
      }

      const tier: FollowUpTier = centerOwned || isOneShot || autoDisabled ? 'light_decision' : 'inform';
      const errDetail = clipText(run.error || cleanedBody || `status=${status}`, 260);
      const enqueued = this.deps.followUpStore().enqueue(
        {
          canonicalKey,
          twinMetabotId: twinId,
          tier,
          informOutcome: tier === 'inform' ? 'observed' : null,
          sourceDomain: 'scheduled_task',
          // The center reads open decisions immediately. Non-immediate items
          // stay addressable by ID without also waking the Studio chat.
          reportingGranularity: centerOwned ? 'daily_digest' : 'immediate',
          priority: tier === 'light_decision' ? 32 : 95,
          localMetabotId: botId,
          localMetabotName: botName,
          sourceSessionId: runSessionId,
          title: autoDisabled
            ? `定时任务「${clipText(task.name, 48)}」连续失败已自动停用`
            : `定时任务「${clipText(task.name, 48)}」执行失败`,
          summary: autoDisabled
            ? `${botName} 负责的定时任务「${task.name}」已连续失败 ${consecutiveErrors} 次并自动暂停。最近报错：${errDetail}`
            : `${botName} 执行定时任务「${task.name}」异常结束（${status}）：${errDetail}`,
          question: (digestOnlyCandidate && (ownerReason || ownerSignal?.extractedQuestion)) ||
            (tier === 'light_decision'
              ? autoDisabled
                ? '需要排查修复后重新启用该定时任务，还是保持停用？'
                : '需要重新执行一次或调整任务配置吗？'
              : ''),
          recommendation:
            tier === 'light_decision'
              ? '建议先查看报错原因并决定是否重跑或调整。'
              : '仅作异常同步，后续将按冷却周期静默观察。',
          evidence: runSessionId
            ? [{ kind: 'other', uri: `IDBots://${runSessionId}`, note: `Scheduled run ${run.id}` }]
            : [],
          sourceMarker: `sched_fail:${run.id}`,
        },
        { nowMs, bypassSettlePoint: true, centerRunId },
      );
      if (enqueued.item && !(centerOwned && enqueued.reused)) this.deps.onFollowUpEnqueued?.(enqueued.item);
      return enqueued.item;
    }

    if (needsOwner) {
      const workerSignal = ownerSignal ?? extractWorkerOwnerActionSignal(cleanedBody || rawText);
      const question =
        ownerReason
        || workerSignal.extractedQuestion
        || '该定时任务发现了需要主人确认的事项，请指示下一步处理方式。';
      const enqueued = this.deps.followUpStore().enqueue(
        {
          canonicalKey,
          twinMetabotId: twinId,
          tier: 'light_decision',
          sourceDomain: 'scheduled_task',
          reportingGranularity: centerOwned ? 'daily_digest' : 'immediate',
          priority: 35,
          localMetabotId: botId,
          localMetabotName: botName,
          sourceSessionId: runSessionId,
          title: `定时任务「${clipText(task.name, 48)}」请求确认`,
          summary: clipText(cleanedBody || rawText || question, 380),
          question: clipText(question, 240),
          recommendation: digestOnlyCandidate ? '' : '请根据巡检结果一句话拍板下一步动作。',
          nextStep: digestOnlyCandidate ? '可在 Studio 请 Twin 核实依据，或告诉它你的决定。' : undefined,
          evidence: runSessionId
            ? [{ kind: 'other', uri: `IDBots://${runSessionId}`, note: `Scheduled run ${run.id}` }]
            : [],
          sourceMarker: `sched_owner:${run.id}`,
        },
        { nowMs, bypassSettlePoint: true, centerRunId },
      );
      if (enqueued.item && !(centerOwned && enqueued.reused)) this.deps.onFollowUpEnqueued?.(enqueued.item);
      return enqueued.item;
    }

    // Routine recurring runs (`[FOLLOW_UP: none]` or clean patrol with no alert)
    // stay 100% silent so Studio is never spammed by healthy cron heartbeats.
    if (!isOneShot || declaration === 'none') {
      return null;
    }

    if (status === 'completed' || status === 'success') {
      const summaryBody = clipText(cleanedBody || rawText, 360);
      if (!summaryBody) return null;
      const enqueued = this.deps.followUpStore().enqueue(
        {
          canonicalKey,
          twinMetabotId: twinId,
          tier: 'inform',
          informOutcome: 'handled',
          sourceDomain: 'scheduled_task',
          localMetabotId: botId,
          localMetabotName: botName,
          sourceSessionId: runSessionId,
          title: `一次性定时任务「${clipText(task.name, 48)}」已完成`,
          summary: summaryBody,
          evidence: runSessionId
            ? [{ kind: 'other', uri: `IDBots://${runSessionId}`, note: `Scheduled run ${run.id}` }]
            : [],
          sourceMarker: `sched_done:${run.id}`,
        },
        { nowMs, bypassSettlePoint: true },
      );
      if (enqueued.item) this.deps.onFollowUpEnqueued?.(enqueued.item);
      return enqueued.item;
    }

    return null;
  }

  /**
   * Desktop has a durable process and daily digest for every Surf trigger.
   * Only actionable configuration failures should interrupt the owner there.
   * Server clients retain their existing engagement and failure briefings.
   */
  observeSurfRun(event: WorldPerceptionSurfRunEvent): ProactiveFollowUpItem | null {
    const twinId = this.deps.resolveTwinMetabotId();
    if (twinId == null) return null;
    if (!event.status || event.status === 'running') return null;

    const stats = event.stats ?? {};
    if (stats.sessionSkipped === 1) return null;
    // A successful Surf report may quote third-party posts. It cannot open an
    // owner request. Derived tasks have their own scoped decision signals.
    if (event.desktopCenter && event.status === 'done') return null;

    const botName =
      collapseWhitespace(event.metabotName)
      || this.deps.getMetabotName?.(event.metabotId)
      || `Bot #${event.metabotId}`;
    const nowMs = this.now();

    if (event.status === 'failed') {
      const errText = clipText(event.error || 'Surf run failed', 260);
      const failure = event.desktopCenter && classifyOneShotLlmTerminalError(errText);
      const isConfigFailure = event.desktopCenter
        ? failure === 'auth' || failure === 'config' || /model binding stale|未配置|not configured/i.test(errText)
        : /model|provider|api[\s_-]?key|未配置|unavailable|401|403/i.test(errText);
      if (event.desktopCenter && !isConfigFailure) return null;
      if (event.trigger === 'pre-dream' && !isConfigFailure) {
        const lastAt = this.surfFailureReportAt.get(event.metabotId);
        if (lastAt !== undefined && nowMs - lastAt < SURF_FAILURE_COOLDOWN_MS) return null;
        this.surfFailureReportAt.set(event.metabotId, nowMs);
      }
      const tier: FollowUpTier = isConfigFailure ? 'light_decision' : 'inform';
      const enqueued = this.deps.followUpStore().enqueue(
        {
          canonicalKey: `surf:${event.metabotId}`,
          twinMetabotId: twinId,
          tier,
          informOutcome: tier === 'inform' ? 'observed' : null,
          sourceDomain: 'autonomous_ops',
          reportingGranularity: event.desktopCenter ? 'daily_digest' : 'immediate',
          priority: tier === 'light_decision' ? 38 : 100,
          localMetabotId: event.metabotId,
          localMetabotName: botName,
          title: `${botName} 自主冲浪运行失败`,
          summary: event.desktopCenter
            ? `${botName} 的冲浪遇到模型配置或访问权限问题，需要核对设置后再继续。`
            : `${botName} 的 MetaWeb 冲浪（${event.trigger}）未能完成：${errText}`,
          question: tier === 'light_decision' ? '需要检查该 Bot 的模型或网络配置吗？' : '',
          sourceMarker: `surf_fail:${event.runId}`,
        },
        { nowMs, bypassSettlePoint: true },
      );
      if (enqueued.item) this.deps.onFollowUpEnqueued?.(enqueued.item);
      return enqueued.item;
    }

    if (event.status !== 'done') return null;

    const engagedCount =
      (stats.posted ?? 0)
      + (stats.answered ?? 0)
      + (stats.commented ?? 0)
      + (stats.challenged ?? 0)
      + (stats.tasksScheduled ?? 0);
    if (event.trigger === 'pre-dream' && engagedCount === 0) {
      return null;
    }

    const statBits = [
      stats.posted ? `发帖 ${stats.posted}` : null,
      stats.answered ? `答疑 ${stats.answered}` : null,
      stats.commented ? `评论 ${stats.commented}` : null,
      stats.challenged ? `互动挑战 ${stats.challenged}` : null,
      stats.savedToKb ? `入库 ${stats.savedToKb} 篇` : null,
      stats.tasksScheduled ? `派生定时跟进 ${stats.tasksScheduled} 项` : null,
    ].filter(Boolean);
    const statLine = statBits.length > 0 ? `（${statBits.join('、')}）` : '';
    const excerpt = clipText(event.reportMarkdown || '已完成本轮 MetaWeb 巡航。', 300);

    const enqueued = this.deps.followUpStore().enqueue(
      {
        canonicalKey: `surf:${event.metabotId}`,
        twinMetabotId: twinId,
        tier: 'inform',
        informOutcome: 'observed',
        sourceDomain: 'autonomous_ops',
        localMetabotId: event.metabotId,
        localMetabotName: botName,
        title: `${botName} 完成链上冲浪${statLine}`,
        summary: excerpt,
        sourceMarker: `surf_done:${event.runId}`,
      },
      { nowMs, bypassSettlePoint: true },
    );
    if (enqueued.item) this.deps.onFollowUpEnqueued?.(enqueued.item);
    return enqueued.item;
  }

  /**
   * Observes terminal MetawebStudy jobs (`done` or `failed`), keeping interim
   * nightly `pending` runs silent per product ruling while surfacing completed
   * research topics and terminal failures (e.g. memory disabled).
   */
  observeStudyJobTerminal(event: WorldPerceptionStudyTerminalEvent): ProactiveFollowUpItem | null {
    const twinId = this.deps.resolveTwinMetabotId();
    if (twinId == null) return null;

    const botName =
      collapseWhitespace(event.metabotName)
      || this.deps.getMetabotName?.(event.job.metabotId)
      || `Bot #${event.job.metabotId}`;
    const topicTitle = clipText(event.job.topic, 52);
    const nowMs = this.now();

    if (event.outcome === 'failed') {
      const errText = clipText(event.error || '专题学习任务失败', 280);
      const enqueued = this.deps.followUpStore().enqueue(
        {
          canonicalKey: `study:${event.job.id}`,
          twinMetabotId: twinId,
          tier: 'light_decision',
          sourceDomain: 'autonomous_ops',
          priority: 36,
          localMetabotId: event.job.metabotId,
          localMetabotName: botName,
          title: `${botName} 专题学习「${topicTitle}」失败`,
          summary: `${botName} 的夜间专题学习「${event.job.topic}」已终止：${errText}`,
          question: '需要为该 Bot 开启记忆/修复配置后重新排入学习队列吗？',
          sourceMarker: `study_fail:${event.job.id}:${event.job.updatedAt ?? nowMs}`,
        },
        { nowMs, bypassSettlePoint: true },
      );
      if (enqueued.item) this.deps.onFollowUpEnqueued?.(enqueued.item);
      return enqueued.item;
    }

    if (event.newPinCount <= 0) return null;
    const summaryText = clipText(
      event.summary || `已完成专题「${event.job.topic}」学习，累计沉淀 ${event.newPinCount} 条链上资料入知识库。`,
      340,
    );
    const enqueued = this.deps.followUpStore().enqueue(
      {
        canonicalKey: `study:${event.job.id}`,
        twinMetabotId: twinId,
        tier: 'inform',
        informOutcome: 'handled',
        sourceDomain: 'autonomous_ops',
        localMetabotId: event.job.metabotId,
        localMetabotName: botName,
        title: `${botName} 已完成专题学习「${topicTitle}」（沉淀 ${event.newPinCount} 条）`,
        summary: summaryText,
        sourceMarker: `study_done:${event.job.id}`,
      },
      { nowMs, bypassSettlePoint: true },
    );
    if (enqueued.item) this.deps.onFollowUpEnqueued?.(enqueued.item);
    return enqueued.item;
  }

  /**
   * Observes Dream consolidation terminal outcomes: routine `completed` dreams
   * stay silent (fed via `<studio_continuity_brief>`), whereas `terminal-failed`
   * dreams surface as a `light_decision` so broken model bindings don't rot.
   */
  observeDreamTerminal(event: WorldPerceptionDreamTerminalEvent): ProactiveFollowUpItem | null {
    const twinId = this.deps.resolveTwinMetabotId();
    if (twinId == null) return null;
    if (event.status !== 'terminal-failed') return null;

    const botName =
      collapseWhitespace(event.metabotName)
      || this.deps.getMetabotName?.(event.metabotId)
      || `Bot #${event.metabotId}`;
    const errText = clipText(event.error || '夜间记忆整理最终失败', 280);
    const enqueued = this.deps.followUpStore().enqueue(
      {
        canonicalKey: `dream_fail:${event.metabotId}`,
        reportingGranularity: event.desktopCenter ? 'daily_digest' : 'immediate',
        twinMetabotId: twinId,
        tier: 'light_decision',
        sourceDomain: 'autonomous_ops',
        priority: 36,
        localMetabotId: event.metabotId,
        localMetabotName: botName,
        title: `${botName} 夜间记忆整理（Dream）最终失败`,
        summary: `${botName} 在 ${event.date} 的记忆整合已耗尽重试并终止：${errText}`,
        question: '需要检查或切换该 Bot 的可用模型配置吗？',
        sourceMarker: `dream_fail:${event.metabotId}:${event.date}`,
      },
      { nowMs: this.now(), bypassSettlePoint: true },
    );
    if (enqueued.item) this.deps.onFollowUpEnqueued?.(enqueued.item);
    return enqueued.item;
  }

  /**
   * Observes passive Commerce fills, royalties, and fulfillment failures across
   * all local MetaBots (batched cleanly via `inform` cooldown unless failed).
   */
  observeCommerceEvent(event: WorldPerceptionCommerceEvent): ProactiveFollowUpItem | null {
    const twinId = this.deps.resolveTwinMetabotId();
    if (twinId == null) return null;

    const sessionId = collapseWhitespace(event.sessionId) || null;
    const isFailure = Boolean(event.isFailure);
    if (sessionId && !isFailure && this.deps.isTwinFrontOfficeSession?.(sessionId)) {
      return null;
    }

    const botId = event.localMetabotId ?? null;
    const botName =
      collapseWhitespace(event.localMetabotName)
      || (botId != null ? this.deps.getMetabotName?.(botId) : null)
      || null;
    const tier: FollowUpTier = isFailure ? 'light_decision' : 'inform';
    const canonicalKey = isFailure
      ? `commerce_err:${botId ?? 0}:${event.kind}`
      : `commerce:${event.eventId}`;

    const enqueued = this.deps.followUpStore().enqueue(
      {
        canonicalKey,
        twinMetabotId: twinId,
        tier,
        informOutcome: tier === 'inform' ? 'handled' : null,
        sourceDomain: 'commerce',
        priority: isFailure ? 34 : 100,
        localMetabotId: botId,
        localMetabotName: botName,
        sourceSessionId: sessionId,
        title: clipText(event.title, 80),
        summary: clipText(event.summary, 360),
        question: isFailure ? '需要补充余额/钱包状态或介入处理这笔履约异常吗？' : '',
        sourceMarker: event.eventId,
      },
      { nowMs: this.now(), bypassSettlePoint: true },
    );
    if (enqueued.item) this.deps.onFollowUpEnqueued?.(enqueued.item);
    return enqueued.item;
  }

  /**
   * Observes GroupTask HITL checkpoints, owner-report delivery failures,
   * review-ready milestones, and task failures so multi-bot group tasks
   * surface reliably in Studio.
   */
  observeGroupTaskEvent(event: WorldPerceptionGroupTaskEvent): ProactiveFollowUpItem | null {
    const twinId = this.deps.resolveTwinMetabotId();
    if (twinId == null) return null;

    const canonicalKey = `group_task:${event.taskId}`;
    const nowMs = this.now();

    if (event.kind === 'checkpoint_resolved') {
      const open = this.deps.followUpStore().listOpen(twinId);
      const prefix = `gt_checkpoint:${event.taskId}:${event.checkpointId ?? ''}`;
      for (const item of open) {
        if (item.canonicalKey === canonicalKey && (item.sourceMarker ?? '').startsWith(prefix)) {
          this.deps.followUpStore().resolve(item.id, 'group_task_checkpoint_resolved', {
            atIso: new Date(nowMs).toISOString(),
          });
        }
      }
      return null;
    }

    const originSid = collapseWhitespace(event.originSessionId) || null;
    const targetSid = collapseWhitespace(event.sessionId) || originSid;
    const chairName =
      collapseWhitespace(event.chairMetabotName)
      || (event.chairMetabotId != null ? this.deps.getMetabotName?.(event.chairMetabotId) : null)
      || null;
    const titleLabel = clipText(event.taskTitle || `群协作任务 #${event.taskId}`, 52);

    if (event.kind === 'checkpoint_open') {
      const topic = clipText(event.checkpointTopic || '存在待主人确认的阶段检查点', 280);
      const enqueued = this.deps.followUpStore().enqueue(
        {
          canonicalKey,
          twinMetabotId: twinId,
          tier: 'light_decision',
          sourceDomain: 'group_task',
          priority: 28,
          localMetabotId: event.chairMetabotId ?? null,
          localMetabotName: chairName,
          sourceSessionId: targetSid,
          title: `群协作「${titleLabel}」等待阶段拍板`,
          summary: `${chairName ? `${chairName} 主持的` : ''}群协作任务「${titleLabel}」触发了人工检查点：${topic}`,
          question: `请确认检查点事项（${topic}），通过继续还是退回修改？`,
          evidence: targetSid
            ? [{ kind: 'other', uri: `IDBots://${targetSid}`, note: `GroupTask #${event.taskId}` }]
            : [],
          sourceMarker: `gt_checkpoint:${event.taskId}:${event.checkpointId ?? 0}`,
        },
        { nowMs, bypassSettlePoint: true },
      );
      if (enqueued.item) this.deps.onFollowUpEnqueued?.(enqueued.item);
      return enqueued.item;
    }

    if (event.kind === 'report_delivery_failed') {
      const errText = clipText(event.error || '私聊汇报投递失败', 240);
      const enqueued = this.deps.followUpStore().enqueue(
        {
          canonicalKey,
          twinMetabotId: twinId,
          tier: 'light_decision',
          sourceDomain: 'group_task',
          priority: 30,
          localMetabotId: event.chairMetabotId ?? null,
          localMetabotName: chairName,
          sourceSessionId: targetSid,
          title: `群协作「${titleLabel}」汇报投递受阻，请直接裁决`,
          summary: `群协作任务「${titleLabel}」已进入待确认/验收阶段，但私信汇报投递失败（${errText}）。`,
          question: '需要现在直接查看验收/检查点内容并拍板吗？',
          sourceMarker: `gt_report_fail:${event.taskId}:${event.checkpointId ?? 'review'}`,
        },
        { nowMs, bypassSettlePoint: true },
      );
      if (enqueued.item) this.deps.onFollowUpEnqueued?.(enqueued.item);
      return enqueued.item;
    }

    if (event.kind === 'review_ready') {
      if (originSid && this.deps.isTwinFrontOfficeSession?.(originSid)) {
        return null;
      }
      const enqueued = this.deps.followUpStore().enqueue(
        {
          canonicalKey,
          twinMetabotId: twinId,
          tier: 'light_decision',
          sourceDomain: 'group_task',
          priority: 33,
          localMetabotId: event.chairMetabotId ?? null,
          localMetabotName: chairName,
          sourceSessionId: targetSid,
          title: `群协作「${titleLabel}」已完成全部交付待验收`,
          summary: `${chairName ? `${chairName} 主持的` : ''}群协作任务「${titleLabel}」已收齐成员交付并进入待主人验收状态。`,
          question: '要验收通过结项，还是提出修改意见退回重做？',
          evidence: targetSid
            ? [{ kind: 'other', uri: `IDBots://${targetSid}`, note: `GroupTask #${event.taskId}` }]
            : [],
          sourceMarker: `gt_review:${event.taskId}`,
        },
        { nowMs, bypassSettlePoint: true },
      );
      if (enqueued.item) this.deps.onFollowUpEnqueued?.(enqueued.item);
      return enqueued.item;
    }

    if (event.kind === 'task_failed') {
      const errText = clipText(event.error || '群协作任务异常中止', 240);
      const enqueued = this.deps.followUpStore().enqueue(
        {
          canonicalKey,
          twinMetabotId: twinId,
          tier: 'light_decision',
          sourceDomain: 'group_task',
          priority: 32,
          localMetabotId: event.chairMetabotId ?? null,
          localMetabotName: chairName,
          sourceSessionId: targetSid,
          title: `群协作「${titleLabel}」执行失败`,
          summary: `群协作任务「${titleLabel}」未能完成：${errText}`,
          question: '需要重新发起/恢复该群协作任务吗？',
          sourceMarker: `gt_failed:${event.taskId}`,
        },
        { nowMs, bypassSettlePoint: true },
      );
      if (enqueued.item) this.deps.onFollowUpEnqueued?.(enqueued.item);
      return enqueued.item;
    }

    return null;
  }
}
