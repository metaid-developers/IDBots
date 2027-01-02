import { z } from 'zod';
import { hasInvalidJointLabel, hasUnboundJointOffer } from '../services/studioApproval';
import type {
  EnqueueStudioDecisionInput,
  StudioDecisionEvidence,
  StudioDecisionOption,
  StudioDecisionQueueItem,
} from '../studioDecisionQueueStore';
import {
  JEPA_ACTION_STRATEGIES,
  JEPA_DOMAINS,
  JEPA_OUTCOME_KINDS,
  type JepaPlanInput,
  type JepaPlanResult,
  type JepaReconcileInput,
  type JepaReconcileResult,
} from '../services/jepaWorldModel';

type ToolFactory = <Schema extends z.ZodRawShape>(
  name: string,
  description: string,
  inputSchema: Schema,
  handler: (args: z.infer<z.ZodObject<Schema>>, extra: unknown) => Promise<{
    content: Array<{ type: 'text'; text: string }>;
    isError?: boolean;
  }>,
) => unknown;

export interface TwinStampPublishItemInput {
  protocol: 'simplenote' | 'buzz';
  /** Verified Worker-produced Markdown/text file on disk (preferred for articles). */
  sourceFilePath?: string;
  title?: string;
  subtitle?: string;
  content?: string;
  tags?: string[];
  network?: 'mvc' | 'doge' | 'btc';
}

export interface StudioResolvedLinkedTaskSummary {
  id: string;
  title: string;
  stage: string;
  managedState: string | null;
  openSubtaskCount: number;
  openSubtaskIds: string[];
  reminder?: string;
}

export interface StudioUnifiedInboxToolItem {
  source: 'decision' | 'followup';
  id: string;
  status: 'presenting' | 'queued';
  priority: number;
  kindOrTier: string;
  sourceDomain?: string;
  title: string;
  summaryOrQuestion: string;
  recommendation?: string | null;
  actorLabel?: string | null;
  resolveToolHint: string;
  longtermTaskId?: string | null;
  orchestrationTaskId?: string | null;
  sourceSessionId?: string | null;
  workerSessionId?: string | null;
  reportHtmlPath?: string | null;
  createdAt: string;
}

export interface StudioUnifiedInboxToolSnapshot {
  presenting: StudioUnifiedInboxToolItem | null;
  queued: StudioUnifiedInboxToolItem[];
  counts: {
    presenting: number;
    queued: number;
    decisions: number;
    followUps: number;
    actionableFollowUps: number;
    informFollowUps: number;
  };
}

export interface StudioChiefOfStaffToolsControl {
  isTwinSession(sessionId: string): boolean;
  resolveTwinMetabotId(sessionId: string): number | null;
  enqueueDecision(
    sessionId: string,
    input: Omit<EnqueueStudioDecisionInput, 'twinMetabotId'>,
  ): { ok: true; item: StudioDecisionQueueItem; reused: boolean } | { ok: false; error: string };
  auditClosure?(taskId: string): import('../services/studioClosureAudit').ClosureAudit;
  listOpenDecisions(sessionId: string): StudioDecisionQueueItem[];
  listInbox?(
    sessionId: string,
    options?: { limit?: number },
  ): StudioUnifiedInboxToolSnapshot;
  acceptJointDecision?(
    sid: string, id: string, label: string, note: string,
  ): { ok: true; item: StudioDecisionQueueItem; acceptedTaskIds: string[] } | { ok: false; error: string };
  resolveDecision(
    sessionId: string,
    queueItemId: string,
    resolutionNote: string,
    action?: 'accept' | 'rework' | 'continue' | 'cancel',
  ): { ok: true; item: StudioDecisionQueueItem; linkedTask?: StudioResolvedLinkedTaskSummary | null } | { ok: false; error: string };
  deferDecision(
    sessionId: string,
    queueItemId?: string,
  ): { ok: true; item: StudioDecisionQueueItem } | { ok: false; error: string };
  markPresence(
    sessionId: string,
    mode: 'shaping' | 'idle',
    reason?: string,
  ): { ok: true } | { ok: false; error: string };
  focusTask?(
    sessionId: string,
    longtermTaskId: string,
  ): { ok: true; taskId: string } | { ok: false; error: string };
  readWorkContext?(
    sessionId: string,
    longtermTaskId?: string,
  ): { ok: true; context: unknown } | { ok: false; error: string };
  mintWorldlineAnchor?(
    sessionId: string,
    input: {
      kind: 'identity' | 'understanding' | 'work';
      topicKey: string;
      statement: string;
      rationale?: string;
      taskId?: string;
    },
  ): { ok: true; anchor: unknown; spentPriorIds: string[] } | { ok: false; error: string };
  recallWorldlineAnchors?(
    sessionId: string,
    input: {
      query?: string;
      topicKey?: string;
      taskId?: string;
      localDate?: string;
      traceAnchorId?: string;
      includeSpent?: boolean;
      limit?: number;
    },
  ): { ok: true; result: unknown } | { ok: false; error: string };
  dispatchTwinStampPublish?(
    sessionId: string,
    input: {
      items: TwinStampPublishItemInput[];
      approvalNote: string;
      decisionQueueId?: string;
      longtermTaskId?: string;
      longtermSubtaskId?: string;
    },
  ): Promise<{ ok: true; jobId: string; count: number } | { ok: false; error: string }>;
  jepaPlanAction?(
    sessionId: string,
    input: Omit<JepaPlanInput, 'metabotId' | 'sessionId'>,
  ): { ok: true; result: JepaPlanResult } | { ok: false; error: string };
  jepaReconcileOutcome?(
    sessionId: string,
    input: Omit<JepaReconcileInput, 'metabotId'>,
  ): { ok: true; result: JepaReconcileResult } | { ok: false; error: string };
}

function textResult(text: string, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

function reviewScopeError(error: string) {
  return textResult(JSON.stringify({
    ok: false, error, applied: false, mayAdvance: false,
    message: 'No approval was requested. Never drop the scope IDs and keep the joint promise. Check each task and pending revision first. Finish internal revisions within existing authority before escalating.',
    single: 'For one final HTML, use primaryDeliverable on that file alone. Ask only about that one step. Use “验收通过” or “Accept” as the approval label. Do not promise other approvals or closure.',
    joint: 'Only for 2–12 independently reviewed Worker submissions in one task family. Include the anchor and every covered subtask in acceptSubtaskIds. Use “Accept both” for two or “Accept all”, or “A · 验收通过《稿一》和《稿二》” with real names. No primaryDeliverable. Require the full label, never a letter.',
  }), true);
}

function jointInputError(queueItemId: string, code: 'NO_JOINT_OPTIONS' | 'JOINT_ACTION_MISMATCH') {
  return textResult(JSON.stringify({
    ok: false, code, queueItemId, applied: false, mayAdvance: false,
    message: code === 'NO_JOINT_OPTIONS'
      ? 'This card has no joint delivery option. Omit acceptedOptionLabel and use the owner ruling.'
      : 'A joint delivery requires explicit owner sign-off, action="accept" and an exact jointOptions label from studio_decision_list.',
    ordinaryChoice: { action: 'continue', omit: ['acceptedOptionLabel'], recordChoiceIn: 'resolutionNote' },
    nextStep: 'Check the owner response and retry the same decision only if clear. Wait for ok=true and status="resolved" before recording success, accepting a step or dispatching dependent work.',
  }), true);
}

const DECISION_KIND = z.enum(['decision', 'acceptance', 'hiring', 'stamp_publish', 'blocker'])
  .describe('Required top-level kind. Use acceptance for final sign-off, independently of evidence[].kind=file.');

// Some runtimes invoke the handler directly without validating the published
// schema. Report every missing scope field before reaching the durable queue.
function decisionContractError(
  kind: unknown, evidence: StudioDecisionEvidence[], task?: string, step?: string, joint?: boolean,
) {
  const primary = evidence.filter(e => e?.primaryDeliverable === true);
  const issues: string[] = [];
  if (!DECISION_KIND.safeParse(kind).success || (primary.length && kind !== 'decision' && kind !== 'acceptance')) {
    issues.push('kind');
  }
  if (primary.length) {
    if (primary.length !== 1 || primary[0].kind !== 'file') issues.push('evidence');
    if (typeof task !== 'string' || !task.trim()) issues.push('longtermTaskId');
    if (typeof step !== 'string' || !step.trim()) issues.push('longtermSubtaskId');
    if (joint) issues.push('options[].acceptSubtaskIds');
  }
  if (!issues.length) return null;
  return textResult(JSON.stringify({
    ok: false, applied: false, mayAdvance: false,
    error: joint && primary.length ? 'STUDIO_DELIVERY_SINGLE_TARGET_ONLY' : 'STUDIO_DECISION_INVALID_FIELDS',
    fields: issues,
    message: 'Nothing was queued. Correct the listed fields before retrying. Set top-level kind explicitly: acceptance for owner sign-off, decision for a choice, hiring, stamp_publish or blocker. evidence[].kind is separate. Never remove task IDs or a delivery marker to bypass validation.',
    single: 'For one final HTML set top-level kind="acceptance", longtermTaskId and longtermSubtaskId for the final step. Mark only that file as kind="file", primaryDeliverable=true in evidence. Omit options[].acceptSubtaskIds. Keep reportHtmlPath separate.',
    joint: 'Only for multiple independent deliveries: bind all reviewed steps in acceptSubtaskIds. Never combine joint approval with a primaryDeliverable.',
  }), true);
}

const OPTION_SCHEMA = z.object({
  label: z.string().min(1),
  description: z.string().optional(),
  recommended: z.boolean().optional(),
  acceptSubtaskIds: z.array(z.string().min(1)).min(2).max(12).optional().describe(
    'For a single owner sign-off covering multiple reviewed deliveries, list every covered managed subtask ID including the primary one on the acceptance option only. Name each deliverable once in the exact format “A · 验收通过《配送稿》和《取件稿》” (use actual titles, one per covered subtask). For English use “Accept both” or “Accept all” and name each deliverable in the description. Set recommended separately. Never include unrelated or unfinished work.',
  ),
});

const EVIDENCE_SCHEMA = z.object({
  primaryDeliverable: z.boolean().optional().describe('One verified local HTML for single-step owner approval only. Supply longtermTaskId and longtermSubtaskId. Never combine with joint approval or mark a decision brief, draft, or fragment.'),
  kind: z.enum(['dir', 'file', 'metaapp', 'pin', 'url', 'other']),
  uri: z.string().min(1),
  note: z.string().optional(),
});

const STAMP_ITEM_SCHEMA = z.object({
  protocol: z.enum(['simplenote', 'buzz']),
  sourceFilePath: z.string().optional().describe('Absolute path to the Worker-produced Markdown/text file to sign and publish under the Twin identity.'),
  title: z.string().optional().describe('Required for simplenote (if omitted, extracted from leading `# Title` of sourceFilePath).'),
  subtitle: z.string().optional(),
  content: z.string().optional().describe('Inline body only for short buzz posts; for simplenote articles prefer sourceFilePath produced by a Worker.'),
  tags: z.array(z.string()).optional(),
  network: z.enum(['mvc', 'doge', 'btc']).optional(),
});

export function buildStudioChiefOfStaffAgentTools(params: {
  tool: ToolFactory;
  control: StudioChiefOfStaffToolsControl;
  sessionId: string;
}): unknown[] {
  const { tool, control, sessionId } = params;
  if (!control.isTwinSession(sessionId)) {
    return [];
  }

  const enqueueTool = tool(
    'studio_decision_enqueue',
    'Enqueue ONE owner-facing decision, hiring proposal, stamp-publish sign-off, or final task acceptance into the Studio Owner Decision Queue. Twin Bot only. Use from back-office supervision (or after asynchronous checks) when a task genuinely needs the owner to rule or accept — NEVER interrupt an active Studio conversation directly. Always supply a top-level kind ("acceptance" for owner sign-off) and title. Provide all six decision-brief fields (backgroundSummary, progressSummary, question, options with recommended first, recommendation, nextStep) and optionally reportHtmlPath (a self-contained HTML briefing page under reports/*.html to project on the right screen when this item pops). Idempotent by dedupeKey.',
    {
      kind: DECISION_KIND,
      title: z.string().min(1),
      backgroundSummary: z.string().min(1),
      progressSummary: z.string().min(1),
      question: z.string().min(1),
      options: z.array(OPTION_SCHEMA).optional(),
      recommendation: z.string().min(1),
      nextStep: z.string().min(1),
      reportHtmlPath: z.string().optional(),
      evidence: z.array(EVIDENCE_SCHEMA).optional().describe('All verified deliverable paths (especially generated images .png/.jpg/.webp, reports, drafts, and pin:// IDs) so the projector renders inline visual thumbnails and chat links them directly.'),
      orchestrationTaskId: z.string().optional(),
      longtermTaskId: z.string().optional(),
      longtermSubtaskId: z.string().optional(),
      originStudioSessionId: z.string().optional(),
      dedupeKey: z.string().optional(),
      priority: z.number().int().optional(),
    },
    async (args) => {
      const error = decisionContractError(args.kind, args.evidence ?? [], args.longtermTaskId, args.longtermSubtaskId,
        args.options?.some(o => Boolean(o.acceptSubtaskIds)));
      if (error) return error;
      const input: Omit<EnqueueStudioDecisionInput, 'twinMetabotId'> = {
        kind: args.kind,
        title: args.title,
        backgroundSummary: args.backgroundSummary,
        progressSummary: args.progressSummary,
        question: args.question,
        options: (args.options ?? []) as StudioDecisionOption[],
        recommendation: args.recommendation,
        nextStep: args.nextStep,
        reportHtmlPath: args.reportHtmlPath ?? null,
        evidence: (args.evidence ?? []) as StudioDecisionEvidence[],
        orchestrationTaskId: args.orchestrationTaskId ?? null,
        longtermTaskId: args.longtermTaskId ?? null,
        longtermSubtaskId: args.longtermSubtaskId ?? null,
        originStudioSessionId: args.originStudioSessionId ?? null,
        dedupeKey: args.dedupeKey ?? null,
        priority: args.priority,
      };
      const primary = input.evidence?.some(e => e.primaryDeliverable);
      if ((primary || input.kind === 'acceptance') && hasUnboundJointOffer(input)) return reviewScopeError('STUDIO_UNBOUND_JOINT_OFFER');
      if (hasInvalidJointLabel(input.options)) return reviewScopeError('INVALID_JOINT_LABEL');
      const res = control.enqueueDecision(sessionId, input);
      if ('error' in res) {
        if (/^(?:Error: )?(?:INELIGIBLE_JOINT_SUBTASK|INVALID_JOINT_SCOPE|STUDIO_DELIVERY_SINGLE_TARGET_ONLY)/.test(res.error)) {
          return reviewScopeError(res.error);
        }
        return textResult(`studio_decision_enqueue refused: ${res.error}`, true);
      }
      return textResult(JSON.stringify({
        ok: true,
        reused: res.reused,
        queueItem: {
          id: res.item.id,
          kind: res.item.kind,
          status: res.item.status,
          title: res.item.title,
        },
      }));
    },
  );

  const listTool = tool(
    'studio_decision_list',
    'List open items in the Studio Owner Decision Queue (`presenting` + `queued`). Twin Bot only. Call when checking task-specific decision/acceptance cards before enqueuing; for the full cross-queue Studio inbox (Decisions + Proactive Follow-Ups together), prefer `studio_inbox_list`.',
    {},
    async () => {
      const items = control.listOpenDecisions(sessionId);
      return textResult(JSON.stringify({
        ok: true,
        count: items.length,
        items: items.map((item) => ({
          id: item.id,
          status: item.status,
          kind: item.kind,
          title: item.title,
          question: item.question,
          jointOptions: item.options?.filter(o => o.acceptSubtaskIds)
            .map(({ label, acceptSubtaskIds }) => ({ label, acceptSubtaskIds })),
          recommendation: item.recommendation,
          longtermTaskId: item.longtermTaskId,
          orchestrationTaskId: item.orchestrationTaskId,
          reportHtmlPath: item.reportHtmlPath,
          createdAt: item.createdAt,
        })),
      }, null, 2));
    },
  );

  const inboxListTool = tool(
    'studio_inbox_list',
    'Inspect the unified Studio Chief-of-Staff Inbox across BOTH the Owner Decision Queue (`studio_decision_*`) and Proactive Follow-Up Queue (`followup_*`: A2A chats, scheduled task alerts, autonomous runs, group collaborations, commerce). Twin Bot only. Returns the single active `presenting` item (at most 1 across both queues) plus priority-ordered `queued` items with exact resolution tool hints.',
    {
      limit: z.number().int().min(1).max(50).optional().describe('Maximum queued items to return (default 20).'),
    },
    async (args) => {
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(50, Math.trunc(args.limit))) : 20;
      if (control.listInbox) {
        const snapshot = control.listInbox(sessionId, { limit });
        return textResult(JSON.stringify({
          ok: true,
          ...snapshot,
        }, null, 2));
      }
      const decisions = control.listOpenDecisions(sessionId);
      const mapped: StudioUnifiedInboxToolItem[] = decisions.map((item) => ({
        source: 'decision',
        id: item.id,
        status: item.status === 'presenting' ? 'presenting' : 'queued',
        priority: item.priority,
        kindOrTier: item.kind,
        title: item.title,
        summaryOrQuestion: item.question || item.progressSummary,
        recommendation: item.recommendation,
        resolveToolHint: 'studio_decision_resolve',
        longtermTaskId: item.longtermTaskId,
        orchestrationTaskId: item.orchestrationTaskId,
        reportHtmlPath: item.reportHtmlPath,
        createdAt: item.createdAt,
      }));
      const presenting = mapped.find((entry) => entry.status === 'presenting') ?? null;
      const allQueued = mapped.filter((entry) => entry.status === 'queued');
      return textResult(JSON.stringify({
        ok: true,
        presenting,
        queued: allQueued.slice(0, limit),
        counts: {
          presenting: presenting ? 1 : 0,
          queued: allQueued.length,
          decisions: allQueued.length + (presenting ? 1 : 0),
          followUps: 0,
          actionableFollowUps: 0,
          informFollowUps: 0,
        },
      }, null, 2));
    },
  );

  const resolveTool = tool(
    'studio_decision_resolve',
    'Resolve the specific Studio decision the owner answered in chat. Twin Bot only. For an ordinary A/B choice such as a layout, use action="continue", record the selection in resolutionNote and omit acceptedOptionLabel. Wait for ok=true and status="resolved" before logging success, accepting a step or dispatching dependent work. Dispatch alone leaves pending decisions open. Check closureAudit and linkedTask before reporting completion. If linkedTask.stage is done, do not repeat acceptance or completion. If blocked or unknown, distinguish this ruling from outstanding work.',
    {
      queueItemId: z.string().min(1),
      action: z.enum(['accept', 'rework', 'continue', 'cancel']).optional().describe(
        'Always specify the owner ruling for a linked task. accept = final sign-off, rework = revise and resubmit, continue = proceed without acceptance, cancel = explicitly stop the whole task. Never infer from the option letter alone.',
      ),
      acceptedOptionLabel: z.string().min(1).optional().describe(
        'Only with action="accept" after the owner explicitly accepts multiple deliveries together. Require the owner to reply with the complete joint approval option, never a letter alone. Copy the exact label from studio_decision_list jointOptions. Omit for ordinary choices, single deliveries, revisions and partial approvals.',
      ),
      resolutionNote: z.string().min(1).describe('Concise record of what the owner decided.'),
    },
    async (args) => {
      if (args.acceptedOptionLabel) {
        if (args.action !== 'accept') return jointInputError(args.queueItemId, 'JOINT_ACTION_MISMATCH');
        const joint = control.acceptJointDecision?.(sessionId, args.queueItemId, args.acceptedOptionLabel, args.resolutionNote);
        if (!joint) return textResult('Joint acceptance unavailable', true);
        if ('error' in joint) {
          // The desktop adapter serializes thrown errors with String(error).
          if (joint.error.replace(/^Error: /, '') === 'NO_JOINT_OPTIONS') {
            return jointInputError(args.queueItemId, 'NO_JOINT_OPTIONS');
          }
          return textResult(joint.error, true);
        }
        return textResult(JSON.stringify({
          ok: true, id: joint.item.id, status: joint.item.status, acceptedTaskIds: joint.acceptedTaskIds,
          closureAudit: control.auditClosure?.(joint.acceptedTaskIds[0]),
        }));
      }
      const res = control.resolveDecision(sessionId, args.queueItemId, args.resolutionNote, args.action);
      if ('error' in res) {
        const code = res.error.replace(/^Error: /, '');
        const hint = code === 'STUDIO_EXPLICIT_OWNER_REVIEW_REQUIRED'
          ? ' The decision is still open. Do not retry another acceptance tool, change the action, or record success. Ask for one explicit reply on this card: for a single report use 验收通过 or Approve; for a joint review use the full selected label. Stop and wait.'
          : code === 'STUDIO_DELIVERY_SUPERSEDED'
            ? ' This card was enqueued for an older delivery that a newer delivery has superseded. Do not retry accept on this card and do not report it as accepted. Call studio_decision_defer to park it, then enqueue a fresh acceptance card for the current delivery. Use rework or cancel only when the owner rejects the work.'
            : '';
        return textResult(`studio_decision_resolve refused: ${res.error}${hint}`, true);
      }
      return textResult(JSON.stringify({
        ok: true,
        id: res.item.id,
        status: res.item.status,
        resolutionNote: res.item.resolutionNote,
        ...(res.item.longtermTaskId && control.auditClosure
          ? { closureAudit: control.auditClosure(res.item.longtermTaskId) }
          : {}),
        ...(res.linkedTask ? { linkedTask: res.linkedTask } : {}),
      }));
    },
  );

  const deferTool = tool(
    'studio_decision_defer',
    'Park the currently presenting Studio briefing back in the Notification Center with a cooldown when the owner changes topic or asks to discuss a new request first. Twin Bot only. The deferred card stays manually openable from the Notification Center and will not auto-reproject onto the right screen while unchanged.',
    {
      queueItemId: z.string().optional(),
    },
    async (args) => {
      const res = control.deferDecision(sessionId, args.queueItemId);
      if ('error' in res) return textResult(`studio_decision_defer refused: ${res.error}`, true);
      return textResult(JSON.stringify({
        ok: true,
        id: res.item.id,
        status: res.item.status,
        ...(res.item.deferredAt ? { deferredAt: res.item.deferredAt } : {}),
        ...(res.item.deferUntil ? { deferUntil: res.item.deferUntil } : {}),
      }));
    },
  );

  const presenceTool = tool(
    'studio_presence_mark',
    'Explicitly set the Twin Studio front-office presence lock (`shaping` while waiting for the owner to clarify a half-formed requirement before creating/dispatching a task; `idle` once the task card is created/dispatched or during casual chat). Twin Bot only. While `shaping` is active, background task reports stay queued and will not interrupt the requirement discussion.',
    {
      mode: z.enum(['shaping', 'idle']),
      reason: z.string().optional(),
    },
    async (args) => {
      const res = control.markPresence(sessionId, args.mode, args.reason);
      if ('error' in res) return textResult(`studio_presence_mark refused: ${res.error}`, true);
      return textResult(JSON.stringify({ ok: true, mode: args.mode }));
    },
  );

  const tools: unknown[] = [enqueueTool, listTool, inboxListTool, resolveTool, deferTool, presenceTool];

  if (control.focusTask) {
    tools.push(
      tool(
        'studio_task_focus',
        'Switch the persisted Studio work-context focus pointer to a specific Managed Task (`ltt_...`) ONLY when the owner explicitly selects or switches to that task (e.g. "不是这条，是 A" / "切到 A"). Switches the pointer only — never modifies other tasks or auto-starts verification. Twin Bot only.',
        {
          longtermTaskId: z.string().min(1).describe('Task ID (ltt_...) the owner explicitly chose to focus on.'),
        },
        async (args) => {
          const res = control.focusTask!(sessionId, args.longtermTaskId);
          if ('error' in res) return textResult(`studio_task_focus refused: ${res.error}`, true);
          return textResult(JSON.stringify({ ok: true, focusedTaskId: res.taskId }));
        },
      ),
    );
  }

  if (control.readWorkContext) {
    tools.push(
      tool(
        'studio_work_context_get',
        'Read-only inspection of the host-persisted Resumable Work Context for this Studio session (or one specific `longtermTaskId`). Shows where work stopped, exact version-bound verified vs self-reported deliveries, blockers/unblock owner, and next step WITHOUT changing the session focus pointer and WITHOUT starting verification. Twin Bot only.',
        {
          longtermTaskId: z.string().optional().describe('Optional task ID (ltt_...) to inspect read-only without moving the session focus pointer.'),
        },
        async (args) => {
          const res = control.readWorkContext!(sessionId, args.longtermTaskId);
          if ('error' in res) return textResult(`studio_work_context_get refused: ${res.error}`, true);
          return textResult(JSON.stringify(res.context, null, 2));
        },
      ),
    );
  }

  if (control.mintWorldlineAnchor) {
    tools.push(
      tool(
        'worldline_anchor_mint',
        'Mint a new unspent UTXO Worldline Anchor (automatically spending any prior live anchor on the same topicKey) when the owner establishes a lasting preference, consensus, principle, or work milestone in natural conversation. Twin Bot only.',
        {
          kind: z.enum(['identity', 'understanding', 'work']).default('understanding'),
          topicKey: z.string().min(1).describe('Stable topic key (e.g. "style:communication", "design:product_tone", "task:ltt_...").'),
          statement: z.string().min(1).describe('Concise single-sentence consensus or anchor statement.'),
          rationale: z.string().optional().describe('Context or conversation moment where this consensus was established.'),
          taskId: z.string().optional().describe('Optional linked Managed Task ID (ltt_...).'),
        },
        async (args) => {
          const res = control.mintWorldlineAnchor!(sessionId, args);
          if ('error' in res) return textResult(`worldline_anchor_mint refused: ${res.error}`, true);
          return textResult(JSON.stringify(res, null, 2));
        },
      ),
    );
  }

  if (control.recallWorldlineAnchors) {
    tools.push(
      tool(
        'worldline_anchor_recall',
        'Recall active (unspent) or historical (spent) UTXO Worldline Anchors and earned trust summaries by natural-language query, topicKey, date, or taskId — or trace the supersedes lineage of a specific anchorId. Read-only. Twin Bot only.',
        {
          query: z.string().optional(),
          topicKey: z.string().optional(),
          taskId: z.string().optional(),
          localDate: z.string().optional().describe('Optional YYYY-MM-DD local calendar date filter.'),
          traceAnchorId: z.string().optional().describe('Optional anchor ID to walk its full UTXO supersedes lineage.'),
          includeSpent: z.boolean().optional(),
          limit: z.number().int().min(1).max(30).optional(),
        },
        async (args) => {
          const res = control.recallWorldlineAnchors!(sessionId, args);
          if ('error' in res) return textResult(`worldline_anchor_recall refused: ${res.error}`, true);
          return textResult(JSON.stringify(res.result, null, 2));
        },
      ),
    );
  }

  if (control.dispatchTwinStampPublish) {
    tools.push(
      tool(
        'twin_stamp_publish',
        'Executive Stamp Publish ("总裁办盖章上链"): asynchronously sign and publish verified Worker-produced deliverable(s) on-chain under the Twin Bot\'s own MetaID identity in the background, without blocking the Studio chat turn. Twin Bot only. Use ONLY after: (1) a Worker Bot produced and verified the content file on disk, and (2) the owner explicitly approved on-chain publication in Studio. Dispatches immediately and delivers verified pin:// links back through the Studio queue once confirmed.',
        {
          items: z.array(STAMP_ITEM_SCHEMA).min(1).max(20),
          approvalNote: z.string().min(1).describe('Record of the owner\'s explicit go-ahead.'),
          decisionQueueId: z.string().optional().describe('Optional queue item id to auto-resolve as part of this stamp.'),
          longtermTaskId: z.string().optional(),
          longtermSubtaskId: z.string().optional(),
        },
        async (args) => {
          const res = await control.dispatchTwinStampPublish!(sessionId, {
            items: args.items as TwinStampPublishItemInput[],
            approvalNote: args.approvalNote,
            decisionQueueId: args.decisionQueueId,
            longtermTaskId: args.longtermTaskId,
            longtermSubtaskId: args.longtermSubtaskId,
          });
          if ('error' in res) return textResult(`twin_stamp_publish refused: ${res.error}`, true);
          return textResult(JSON.stringify({
            ok: true,
            jobId: res.jobId,
            count: res.count,
            message: `Queued ${res.count} item(s) for background Twin-signed publication. The Studio chat remains free; verified pin:// links will be reported automatically once broadcast completes.`,
          }));
        },
      ),
    );
  }

  if (control.jepaPlanAction) {
    tools.push(
      tool(
        'jepa_plan_action',
        'Run the MetaBot JEPA World Model MPC planner in abstract latent space before taking a non-trivial, risky, or uncertain move. Evaluates immutable intrinsic safety redlines, latent unknowns z (unknown owner preference, unverified deliverable, multi-task ambiguity, stale state), and EMA learned critic priors to pick the minimum-energy strategy (`execute_directly`, `verify_first`, `preview_small_sample`, `ask_owner_clarification`, `defer_quietly`, or `require_explicit_owner_gate`) at zero extra LLM cost.',
        {
          actionSummary: z.string().min(1).describe('Short description of the candidate action being planned.'),
          domain: z.enum(JEPA_DOMAINS).optional(),
          intent: z.enum(['execute_work', 'accept_or_ship', 'proactive_interrupt', 'external_reply', 'decision_proposal']).optional(),
          reversibility: z.enum(['reversible', 'semi_reversible', 'irreversible']).optional(),
          trustLevel: z.number().min(0).max(1).optional(),
          verificationState: z.enum(['verified', 'partial', 'unverified']).optional(),
          activeTaskCount: z.number().int().min(0).optional(),
          ownerSessionFocused: z.boolean().optional(),
          touchesOnchainOrFunds: z.boolean().optional(),
          touchesProtectedBranchOrProd: z.boolean().optional(),
          touchesExternalAudience: z.boolean().optional(),
          ownerPreferenceKnown: z.boolean().optional(),
          externalDependencyPending: z.boolean().optional(),
          crossHostStateStale: z.boolean().optional(),
          taskId: z.string().optional(),
          decisionQueueId: z.string().optional(),
        },
        async (args) => {
          const res = control.jepaPlanAction!(sessionId, args);
          if ('error' in res) return textResult(`jepa_plan_action refused: ${res.error}`, true);
          return textResult(JSON.stringify({ ok: true, ...res.result }));
        },
      ),
    );
  }

  if (control.jepaReconcileOutcome) {
    tools.push(
      tool(
        'jepa_reconcile_outcome',
        'Reconcile a previously predicted JEPA World Model action against observed reality. Computes scalar Surprise Energy E in [0, 1], updates the anti-collapse EMA critic (alpha=0.25), stays silent on quiet matches (E < 0.25), and flags `shouldMintWorldlineAnchor` / `shouldEscalateRsi` only on genuine high surprises (E >= 0.55).',
        {
          actualOutcome: z.enum(JEPA_OUTCOME_KINDS),
          predictionId: z.string().optional(),
          decisionQueueId: z.string().optional(),
          taskId: z.string().optional(),
          domain: z.enum(JEPA_DOMAINS).optional(),
          chosenStrategy: z.enum(JEPA_ACTION_STRATEGIES).optional(),
          note: z.string().optional(),
          harnessDefectSuspected: z.boolean().optional(),
        },
        async (args) => {
          const res = control.jepaReconcileOutcome!(sessionId, args);
          if ('error' in res) return textResult(`jepa_reconcile_outcome refused: ${res.error}`, true);
          return textResult(JSON.stringify({ ok: true, ...res.result }));
        },
      ),
    );
  }

  return tools;
}
