import type { LongTermSubtask, LongTermTaskDetail, TaskWorkerSubmission } from '../../renderer/types/longTermTask';
import type { LongTermTaskStore } from '../longTermTaskStore';
import type { StudioDecisionQueueItem } from '../studioDecisionQueueStore';

export type DeliveryVerificationStatus =
  | 'not_submitted'
  | 'verified'
  | 'self_reported_pending_verification'
  | 'legacy_unbound_verification'
  | 'version_uncertain';

export type WorkContextUnblockOwner =
  | 'owner'
  | 'external'
  | 'twin'
  | 'worker'
  | 'none'
  | 'unknown';

export interface PersistedDeliveryVerificationEntry {
  id: string;
  deliveryId: string;
  deliveryRevision: number | null;
  metabotId: number;
  passed: boolean;
  evidenceIds: string[];
  note: string | null;
  reviewedAt: string;
}

export interface BoundDeliverySummary {
  deliveryId: string | null;
  revision: number | null;
  outcome: string;
  workerMetabotId: number;
  submittedAt: string;
  versionOrderTrusted: boolean;
  summary: string;
}

export interface VerifiedDeliveryReceipt {
  deliveryId: string | null;
  revision: number | null;
  evidenceIds: string[];
  reviewedAt: string;
  deliveryPresent: boolean;
  unboundLegacy?: boolean;
}

export interface SubtaskWorkContextItem {
  subtaskId: string;
  ordinal: number;
  title: string;
  status: LongTermSubtask['status'];
  currentDelivery: BoundDeliverySummary | null;
  verificationStatus: DeliveryVerificationStatus;
  currentVerifiedEvidenceIds: string[];
  priorVerifiedDeliveries: VerifiedDeliveryReceipt[];
  missingDeliveryVerifications: VerifiedDeliveryReceipt[];
  legacyUnboundVerifications: VerifiedDeliveryReceipt[];
  /** True only when version order is trusted across recorded deliveries. */
  currentVersionCertain: boolean;
  totalRecordedDeliveries: number;
}

export interface TaskWorkContextSnapshot {
  taskId: string;
  title: string;
  stage: LongTermTaskDetail['stage'];
  currentSubtaskId: string | null;
  stoppedAtStep: string | null;
  stopReason: string;
  unblockOwner: WorkContextUnblockOwner;
  unblockCondition: string | null;
  unblockEvidence: string | null;
  nextStep: string;
  acceptanceDelegated: boolean;
  hasOpenDecisionCard: boolean;
  hasDeferredDecisionCard: boolean;
  canTwinVerifyWithoutOwner: boolean;
  subtasks: SubtaskWorkContextItem[];
}

export interface StudioSessionWorkContext {
  sessionId: string;
  focusStatus: 'focused' | 'ambiguous' | 'none';
  focusedTaskId: string | null;
  focusedTask: TaskWorkContextSnapshot | null;
  candidateTasks: Array<{
    taskId: string;
    title: string;
    stoppedAtStep: string | null;
  }>;
  otherActiveTasks: TaskWorkContextSnapshot[];
}

export interface StudioWorkContextDeps {
  tasks: Pick<
    LongTermTaskStore,
    'listBoard' | 'getTask' | 'listSubtaskDeliveries' | 'listDeliveryVerifications'
  >;
  getFocusedTaskId: (sessionId: string) => string | null;
  listOpenDecisions?: () => StudioDecisionQueueItem[];
}

function clip(value: string | null | undefined, max = 140): string {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function extractEvidenceIdsFromReport(submission: TaskWorkerSubmission): string[] {
  const report = submission.twinVerification;
  if (!report) return [];
  const ids = report.checks
    .flatMap((c) => (Array.isArray(c.evidence) && c.evidence.length > 0 ? c.evidence : [c]))
    .map((e) => String(e?.resultId ?? '').trim())
    .filter(Boolean);
  return [...new Set(ids)];
}

function toBoundDeliverySummary(submission: TaskWorkerSubmission): BoundDeliverySummary {
  return {
    deliveryId: submission.deliveryId ?? null,
    revision: typeof submission.revision === 'number' ? submission.revision : null,
    outcome: submission.outcome,
    workerMetabotId: submission.workerMetabotId,
    submittedAt: submission.submittedAt,
    versionOrderTrusted: submission.versionOrderTrusted !== false,
    summary: clip(submission.summary, 160),
  };
}

/**
 * Pure delivery-to-verification matcher.
 *
 * Hard invariants:
 * 1. Never report an unverified delivery as verified because an earlier revision passed.
 * 2. Never attach a verification bound to `deliveryId=D11` onto `D12` (even when `D11`
 *    has not arrived locally yet or after cold restart).
 * 3. Never guess version order from arrival time when `versionOrderTrusted === false`.
 * 4. Preserve legacy verification rows lacking delivery binding as `legacy_unbound_verification`
 *    instead of promoting them to verified on the current delivery.
 */
export function evaluateSubtaskDeliveryContext(
  subtask: LongTermSubtask,
  deliveries: { current: TaskWorkerSubmission | null; archived: TaskWorkerSubmission[] },
  persistedVerifications: PersistedDeliveryVerificationEntry[],
): SubtaskWorkContextItem {
  const current = deliveries.current ?? subtask.submission ?? null;
  const archived = deliveries.archived ?? [];
  const allDeliveries: TaskWorkerSubmission[] = current ? [current, ...archived] : [...archived];
  const presentDeliveryIds = new Set(
    allDeliveries.map((d) => d.deliveryId).filter((id): id is string => Boolean(id)),
  );

  const anyUntrustedOrder = allDeliveries.some((d) => d.versionOrderTrusted === false);
  const currentVersionCertain = !anyUntrustedOrder && Boolean(current);

  const currentVerifiedEvidenceIds: string[] = [];
  const priorVerifiedDeliveries: VerifiedDeliveryReceipt[] = [];
  const missingDeliveryVerifications: VerifiedDeliveryReceipt[] = [];
  const legacyUnboundVerifications: VerifiedDeliveryReceipt[] = [];

  const seenReceipts = new Set<string>();
  const addUnique = (
    target: VerifiedDeliveryReceipt[],
    entry: VerifiedDeliveryReceipt,
  ) => {
    const key = `${entry.deliveryId ?? 'none'}|${entry.revision ?? 'none'}|${entry.evidenceIds.join(',')}|${entry.deliveryPresent}|${Boolean(entry.unboundLegacy)}`;
    if (seenReceipts.has(key)) return;
    seenReceipts.add(key);
    target.push(entry);
  };

  // 1. Inspect persisted delivery-bound verification ledger first (survives out-of-order & cold start).
  for (const row of persistedVerifications) {
    if (!row.passed) continue;
    const isCurrent = Boolean(current?.deliveryId && row.deliveryId === current.deliveryId);
    if (isCurrent) {
      for (const eid of row.evidenceIds) {
        if (!currentVerifiedEvidenceIds.includes(eid)) currentVerifiedEvidenceIds.push(eid);
      }
      continue;
    }
    const deliveryPresent = presentDeliveryIds.has(row.deliveryId);
    const receipt: VerifiedDeliveryReceipt = {
      deliveryId: row.deliveryId,
      revision: row.deliveryRevision,
      evidenceIds: [...row.evidenceIds],
      reviewedAt: row.reviewedAt,
      deliveryPresent,
    };
    if (deliveryPresent) {
      addUnique(priorVerifiedDeliveries, receipt);
    } else {
      addUnique(missingDeliveryVerifications, receipt);
    }
  }

  // 2. Inspect embedded `twinVerification` on current & archived deliveries.
  if (current?.twinVerification && current.twinVerification.passed && !current.twinVerification.invalidatedAt) {
    const tv = current.twinVerification;
    const evidenceIds = extractEvidenceIdsFromReport(current);
    const hasBinding = Boolean(tv.deliveryId || typeof tv.deliveryRevision === 'number');
    const bindingMatches =
      (!tv.deliveryId || tv.deliveryId === current.deliveryId)
      && (typeof tv.deliveryRevision !== 'number' || tv.deliveryRevision === current.revision);
    if (hasBinding && bindingMatches) {
      for (const eid of evidenceIds) {
        if (!currentVerifiedEvidenceIds.includes(eid)) currentVerifiedEvidenceIds.push(eid);
      }
    } else if (!hasBinding && current.deliveryId) {
      // Legacy record with no delivery binding: preserve history, never promote to verified!
      addUnique(legacyUnboundVerifications, {
        deliveryId: null,
        revision: null,
        evidenceIds,
        reviewedAt: tv.reviewedAt,
        deliveryPresent: false,
        unboundLegacy: true,
      });
    } else if (!hasBinding && !current.deliveryId) {
      // Pre-upgrade legacy row where neither submission nor verification carried deliveryId:
      // still report honestly as legacy unbound so consumers never conflate versions.
      addUnique(legacyUnboundVerifications, {
        deliveryId: null,
        revision: null,
        evidenceIds,
        reviewedAt: tv.reviewedAt,
        deliveryPresent: false,
        unboundLegacy: true,
      });
    } else if (!bindingMatches) {
      const boundPresent = Boolean(tv.deliveryId && presentDeliveryIds.has(tv.deliveryId));
      const receipt: VerifiedDeliveryReceipt = {
        deliveryId: tv.deliveryId ?? null,
        revision: tv.deliveryRevision ?? null,
        evidenceIds,
        reviewedAt: tv.reviewedAt,
        deliveryPresent: boundPresent,
      };
      if (boundPresent) addUnique(priorVerifiedDeliveries, receipt);
      else addUnique(missingDeliveryVerifications, receipt);
    }
  }

  for (const old of archived) {
    const tv = old.twinVerification;
    if (!tv || !tv.passed || tv.invalidatedAt) continue;
    const evidenceIds = extractEvidenceIdsFromReport(old);
    const hasBinding = Boolean(tv.deliveryId || typeof tv.deliveryRevision === 'number');
    if (hasBinding) {
      addUnique(priorVerifiedDeliveries, {
        deliveryId: tv.deliveryId ?? old.deliveryId ?? null,
        revision: tv.deliveryRevision ?? old.revision ?? null,
        evidenceIds,
        reviewedAt: tv.reviewedAt,
        deliveryPresent: true,
      });
    } else {
      addUnique(legacyUnboundVerifications, {
        deliveryId: old.deliveryId ?? null,
        revision: old.revision ?? null,
        evidenceIds,
        reviewedAt: tv.reviewedAt,
        deliveryPresent: true,
        unboundLegacy: true,
      });
    }
  }

  let verificationStatus: DeliveryVerificationStatus;
  if (!current) {
    verificationStatus = 'not_submitted';
  } else if (!currentVersionCertain) {
    verificationStatus = 'version_uncertain';
  } else if (currentVerifiedEvidenceIds.length > 0 || (
    current.twinVerification?.passed
    && !current.twinVerification.invalidatedAt
    && Boolean(current.twinVerification.deliveryId && current.twinVerification.deliveryId === current.deliveryId)
  )) {
    verificationStatus = 'verified';
  } else if (legacyUnboundVerifications.length > 0) {
    verificationStatus = 'legacy_unbound_verification';
  } else {
    verificationStatus = 'self_reported_pending_verification';
  }

  return {
    subtaskId: subtask.id,
    ordinal: subtask.ordinal,
    title: subtask.title,
    status: subtask.status,
    currentDelivery: current ? toBoundDeliverySummary(current) : null,
    verificationStatus,
    currentVerifiedEvidenceIds,
    priorVerifiedDeliveries,
    missingDeliveryVerifications,
    legacyUnboundVerifications,
    currentVersionCertain,
    totalRecordedDeliveries: allDeliveries.length,
  };
}

function buildTaskSnapshotFromDetail(
  deps: StudioWorkContextDeps,
  detail: LongTermTaskDetail,
  openDecisions: StudioDecisionQueueItem[],
): TaskWorkContextSnapshot {
  const taskDecisions = openDecisions.filter((d) => d.longtermTaskId === detail.id);
  const hasOpenDecisionCard = taskDecisions.length > 0;
  const hasDeferredDecisionCard = taskDecisions.some(
    (d) => d.status === 'queued' && Boolean(d.presentedAt),
  );

  const subtasks = detail.subtasks.map((sub) =>
    evaluateSubtaskDeliveryContext(
      sub,
      deps.tasks.listSubtaskDeliveries(sub.id),
      deps.tasks.listDeliveryVerifications(sub.id),
    ),
  );

  const currentSub =
    detail.subtasks.find((s) => s.id === detail.currentSubtaskId)
    ?? detail.subtasks.find((s) => s.status !== 'accepted' && s.status !== 'skipped')
    ?? null;
  const currentSubCtx = currentSub
    ? subtasks.find((s) => s.subtaskId === currentSub.id) ?? null
    : null;

  let stopReason = 'in_progress';
  let unblockOwner: WorkContextUnblockOwner = 'none';
  let unblockCondition: string | null = null;
  let unblockEvidence: string | null = null;
  let nextStep = currentSub
    ? (clip(currentSub.progressNote, 120) || `Continue step #${currentSub.ordinal}: ${currentSub.title}`)
    : 'Review task completion';
  let canTwinVerifyWithoutOwner = false;

  if (detail.stage === 'paused') {
    stopReason = 'task_paused_by_owner';
    unblockOwner = 'owner';
    unblockCondition = 'Owner resumes the task';
    nextStep = 'Await owner instruction to resume';
  } else if (detail.stage === 'defining') {
    stopReason = 'awaiting_owner_plan_confirmation';
    unblockOwner = 'owner';
    unblockCondition = 'Owner confirms the task plan';
    nextStep = 'Confirm plan with owner before starting execution';
  } else if (currentSub) {
    if (currentSub.status === 'waiting_external') {
      stopReason = 'waiting_external';
      unblockOwner = 'external';
      unblockCondition = clip(currentSub.waitNote, 140) || 'External prerequisite not yet satisfied (unknown detail)';
      unblockEvidence = currentSub.waitUntil ? `waitUntil=${currentSub.waitUntil}` : null;
      nextStep = `Waiting on external condition: ${unblockCondition}`;
      // Non-blocked sibling deliveries may still be verifiable independently if any exist.
      canTwinVerifyWithoutOwner = subtasks.some(
        (s) =>
          s.subtaskId !== currentSub.id
          && s.status === 'in_progress'
          && s.verificationStatus === 'self_reported_pending_verification',
      );
    } else if (currentSub.status === 'waiting_owner' || hasOpenDecisionCard) {
      stopReason = hasDeferredDecisionCard ? 'deferred_owner_decision_open' : 'waiting_owner_ruling';
      unblockOwner = 'owner';
      unblockCondition = clip(currentSub.waitNote, 140) || 'Explicit owner ruling/acceptance required';
      unblockEvidence = currentSubCtx?.currentVerifiedEvidenceIds.length
        ? `verifiedEvidence=${currentSubCtx.currentVerifiedEvidenceIds.join(',')}`
        : null;
      if (currentSubCtx?.verificationStatus === 'verified') {
        nextStep = 'Already independently verified; awaiting owner ruling (do not re-run verification or auto-accept)';
      } else if (currentSubCtx?.verificationStatus === 'self_reported_pending_verification') {
        nextStep = 'Latest delivery is Worker self-reported only; can verify within permission, then await owner ruling';
        canTwinVerifyWithoutOwner = true;
      } else if (currentSubCtx?.verificationStatus === 'version_uncertain') {
        nextStep = 'Multiple deliveries lack trusted version order; confirm current version before verifying or ruling';
      } else {
        nextStep = 'Awaiting owner ruling (do not auto-reproject deferred cards on bare "continue")';
      }
    } else if (currentSub.leaseAttemptId) {
      stopReason = 'worker_running';
      unblockOwner = 'worker';
      unblockCondition = `Worker attempt ${currentSub.leaseAttemptId} completes`;
      nextStep = 'Wait for active Worker attempt to finish';
    } else if (currentSubCtx?.verificationStatus === 'self_reported_pending_verification') {
      stopReason = 'delivery_pending_twin_verification';
      unblockOwner = 'twin';
      unblockCondition = `Independent Twin verification of delivery ${currentSubCtx.currentDelivery?.deliveryId ?? '(latest)'}`;
      nextStep = `Independently verify Worker delivery for "${currentSub.title}" (only after checking current permission; do not auto-execute on mere context resume)`;
      canTwinVerifyWithoutOwner = true;
    } else if (currentSubCtx?.verificationStatus === 'version_uncertain') {
      stopReason = 'delivery_version_uncertain';
      unblockOwner = 'unknown';
      unblockCondition = 'Trusted version order between recorded deliveries';
      nextStep = 'Report that multiple deliveries arrived without trusted version order; do not guess from arrival time';
    } else if (currentSubCtx?.verificationStatus === 'legacy_unbound_verification') {
      stopReason = 'legacy_verification_unbound_to_current_delivery';
      unblockOwner = 'twin';
      unblockCondition = 'Fresh verification bound to the current delivery';
      nextStep = 'Treat prior verification as unbound history; verify current delivery before claiming verified';
      canTwinVerifyWithoutOwner = true;
    } else {
      stopReason = 'ready_to_continue';
      unblockOwner = 'none';
      nextStep = clip(currentSub.progressNote, 120) || `Proceed with "${currentSub.title}"`;
    }
  }

  return {
    taskId: detail.id,
    title: detail.title,
    stage: detail.stage,
    currentSubtaskId: detail.currentSubtaskId ?? null,
    stoppedAtStep: currentSub ? `#${currentSub.ordinal} ${currentSub.title}` : null,
    stopReason,
    unblockOwner,
    unblockCondition,
    unblockEvidence,
    nextStep,
    acceptanceDelegated: detail.acceptanceDelegate !== false,
    hasOpenDecisionCard,
    hasDeferredDecisionCard,
    canTwinVerifyWithoutOwner,
    subtasks,
  };
}

/**
 * Pure read-only snapshot for a single task (NEVER mutates the session focus
 * pointer and NEVER starts verification).
 */
export function buildTaskWorkContext(
  deps: StudioWorkContextDeps,
  taskId: string,
): TaskWorkContextSnapshot | null {
  const detail = deps.tasks.getTask(taskId);
  if (!detail) return null;
  const openDecisions = deps.listOpenDecisions?.() ?? [];
  return buildTaskSnapshotFromDetail(deps, detail, openDecisions);
}

/**
 * Build the session's host-owned Resumable Work Context directly from SQLite.
 *
 * Focus invariant:
 * - If a persisted `focusedTaskId` points to an active task -> `focusStatus = 'focused'`.
 * - If no persisted focus exists (or it points to a closed/missing task) and >=2
 *   active tasks exist for this session -> `focusStatus = 'ambiguous'` (NEVER guess
 *   by `created_at`, `updated_at`, or latest Worker delivery!).
 * - Overnight deliveries on non-focused tasks are exposed only under
 *   `otherActiveTasks` without moving focus or re-popping deferred cards.
 */
export function buildStudioWorkContext(
  deps: StudioWorkContextDeps,
  sessionId: string,
): StudioSessionWorkContext {
  const sid = sessionId.trim();
  const openDecisions = deps.listOpenDecisions?.() ?? [];
  const rawTasks = deps.tasks
    .listBoard()
    .cards.filter((card) => card.stage === 'active' || card.stage === 'paused' || card.stage === 'defining');
  const activeDetails: LongTermTaskDetail[] = [];
  for (const summary of rawTasks) {
    const detail = deps.tasks.getTask(summary.id);
    if (!detail) continue;
    const belongsToSession =
      !sid
      || detail.definitionSessionId === sid
      || (Array.isArray(detail.sessionLinks) && detail.sessionLinks.some((link) => link.sessionId === sid));
    if (belongsToSession) {
      activeDetails.push(detail);
    }
  }

  const persistedFocusId = sid ? deps.getFocusedTaskId(sid) : null;
  let focusedDetail = persistedFocusId
    ? activeDetails.find((t) => t.id === persistedFocusId) ?? null
    : null;
  if (!focusedDetail && persistedFocusId) {
    const direct = deps.tasks.getTask(persistedFocusId);
    if (direct && (direct.stage === 'active' || direct.stage === 'paused' || direct.stage === 'defining')) {
      focusedDetail = direct;
    }
  }

  if (focusedDetail) {
    const focusedTask = buildTaskSnapshotFromDetail(deps, focusedDetail, openDecisions);
    const otherActiveTasks = activeDetails
      .filter((t) => t.id !== focusedDetail!.id)
      .map((t) => buildTaskSnapshotFromDetail(deps, t, openDecisions));
    return {
      sessionId: sid,
      focusStatus: 'focused',
      focusedTaskId: focusedDetail.id,
      focusedTask,
      candidateTasks: [],
      otherActiveTasks,
    };
  }

  if (activeDetails.length >= 2) {
    const snapshots = activeDetails.map((t) => buildTaskSnapshotFromDetail(deps, t, openDecisions));
    return {
      sessionId: sid,
      focusStatus: 'ambiguous',
      focusedTaskId: null,
      focusedTask: null,
      candidateTasks: snapshots.map((s) => ({
        taskId: s.taskId,
        title: s.title,
        stoppedAtStep: s.stoppedAtStep,
      })),
      otherActiveTasks: snapshots,
    };
  }

  if (activeDetails.length === 1) {
    const sole = buildTaskSnapshotFromDetail(deps, activeDetails[0], openDecisions);
    return {
      sessionId: sid,
      focusStatus: 'none',
      focusedTaskId: null,
      focusedTask: null,
      candidateTasks: [{ taskId: sole.taskId, title: sole.title, stoppedAtStep: sole.stoppedAtStep }],
      otherActiveTasks: [sole],
    };
  }

  return {
    sessionId: sid,
    focusStatus: 'none',
    focusedTaskId: null,
    focusedTask: null,
    candidateTasks: [],
    otherActiveTasks: [],
  };
}

function formatTaskLines(task: TaskWorkContextSnapshot, label: string): string[] {
  const lines: string[] = [
    `${label}: [${task.taskId}] "${clip(task.title, 72)}" (stage=${task.stage}, stoppedAt=${task.stoppedAtStep ?? 'none'})`,
    `  stopReason=${task.stopReason} | unblockOwner=${task.unblockOwner}${task.unblockCondition ? ` | condition=${clip(task.unblockCondition, 100)}` : ''}${task.unblockEvidence ? ` | ${task.unblockEvidence}` : ''}`,
    `  nextStep=${clip(task.nextStep, 140)} | deferredCard=${task.hasDeferredDecisionCard ? 'yes' : 'no'} | canTwinVerifyWithoutOwner=${task.canTwinVerifyWithoutOwner ? 'yes' : 'no'}`,
  ];
  for (const sub of task.subtasks) {
    if (!sub.currentDelivery && sub.missingDeliveryVerifications.length === 0 && sub.priorVerifiedDeliveries.length === 0) {
      continue;
    }
    const curLabel = sub.currentDelivery
      ? `current=${sub.currentDelivery.deliveryId ?? 'legacy'}${sub.currentVersionCertain && sub.currentDelivery.revision ? `(rev ${sub.currentDelivery.revision})` : '(version_uncertain)'}`
      : 'current=none';
    const parts = [`step #${sub.ordinal} [${sub.subtaskId}] ${curLabel} status=${sub.verificationStatus}`];
    if (sub.currentVerifiedEvidenceIds.length > 0) {
      parts.push(`verifiedEvidence=[${sub.currentVerifiedEvidenceIds.join(',')}]`);
    }
    if (sub.priorVerifiedDeliveries.length > 0) {
      parts.push(
        `priorVerified=[${sub.priorVerifiedDeliveries.map((p) => `${p.deliveryId ?? 'legacy'}(ev:${p.evidenceIds.join(',') || 'none'})`).join('; ')}]`,
      );
    }
    if (sub.missingDeliveryVerifications.length > 0) {
      parts.push(
        `missingDeliveryVerifications=[${sub.missingDeliveryVerifications.map((m) => `${m.deliveryId ?? 'unknown'}(ev:${m.evidenceIds.join(',') || 'none'}, delivery_not_arrived)`).join('; ')}]`,
      );
    }
    if (sub.legacyUnboundVerifications.length > 0) {
      parts.push(`legacyUnboundCount=${sub.legacyUnboundVerifications.length}`);
    }
    lines.push(`  - ${parts.join(' | ')}`);
  }
  return lines;
}

export function formatStudioWorkContextBlock(ctx: StudioSessionWorkContext): string {
  if (ctx.focusStatus === 'none' && ctx.otherActiveTasks.length === 0) return '';
  const lines: string[] = [
    `<studio_work_context focusStatus="${ctx.focusStatus}" focusedTaskId="${ctx.focusedTaskId ?? ''}">`,
    'Host-persisted Resumable Work Context (authoritative over chat transcript guessing):',
  ];
  if (ctx.focusedTask) {
    lines.push(...formatTaskLines(ctx.focusedTask, 'Focused Task'));
  } else if (ctx.focusStatus === 'ambiguous') {
    lines.push(
      `No persisted focus pointer; ${ctx.candidateTasks.length} active tasks exist: `
      + ctx.candidateTasks.map((c) => `[${c.taskId}] "${clip(c.title, 48)}"`).join(' vs '),
      'AMBIGUOUS FOCUS RULE: If the owner says "接着来 / continue", ASK which task they want to resume — NEVER guess by created_at, updated_at, or latest delivery.',
    );
  }
  if (ctx.otherActiveTasks.length > 0) {
    lines.push('Other Active Tasks (read-only background state — do NOT auto-switch focus or auto-reproject deferred cards):');
    for (const other of ctx.otherActiveTasks.slice(0, 4)) {
      lines.push(...formatTaskLines(other, '  Other'));
    }
  }
  lines.push(
    'Resumption Rules:',
    '- Focus follows explicit owner selection (`studio_task_focus`), NEVER overnight Worker deliveries or background events.',
    '- Resuming context reports where work stopped, verified vs self-reported deliveries, blockers/unblock owner, and next step — it does NOT auto-execute or auto-verify without current authorization.',
    '- Never describe `self_reported_pending_verification`, `legacy_unbound_verification`, or `version_uncertain` deliveries as verified; keep prior verified evidence bound strictly to its own deliveryId.',
    '- Use `studio_work_context_get` for read-only inspection of another task without changing the session focus pointer; use `studio_task_focus` only when the owner explicitly switches focus (e.g. "不是这条，是 A").',
    '</studio_work_context>',
  );
  return lines.join('\n');
}
