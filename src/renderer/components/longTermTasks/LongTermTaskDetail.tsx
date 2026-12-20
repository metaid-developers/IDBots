import React, { useEffect, useMemo, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import {
  ArrowLeftIcon,
  ArrowTopRightOnSquareIcon,
  ChatBubbleLeftRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  DocumentTextIcon,
  LinkIcon,
  LockClosedIcon,
  PauseIcon,
  PlayIcon,
  SparklesIcon,
} from '@heroicons/react/24/outline';
import { RootState } from '../../store';
import { selectTask } from '../../store/slices/longTermTaskSlice';
import { longTermTaskService } from '../../services/longTermTask';
import { i18nService } from '../../services/i18n';
import {
  LONG_TERM_COLUMN_LABEL_KEYS,
  LONG_TERM_SUBTASK_STATUS_LABEL_KEYS,
  type LongTermSubtask,
  type LongTermSubtaskStatus,
} from '../../types/longTermTask';
import { formatRelativeTime } from './LongTermTaskCard';
import { visibleTaskEvents } from '../../utils/taskEventHistory';
import { taskHtmlOpenHandler } from './taskHtmlPreview';
import TwinReview from './TwinReview';
import CopyIdChip from './CopyIdChip';
import DeliveryHistory from './DeliveryHistory';
import LocalFileLink from '../ui/LocalFileLink';
import NftAvatarFrame from '../metabots/NftAvatarFrame';
import {
  COLUMN_BADGE_CLASS,
  COLUMN_BAR_CLASS,
  COLUMN_DOT_CLASS,
  SESSION_ROLE_CLASS,
  SUBTASK_NODE_CLASS,
  SUBTASK_STATUS_CHIP_CLASS,
  formatActorLabel,
  formatBudgetCompact,
  formatEventKindBadge,
  formatShortId,
  jumpToCoworkSession,
  openEvidenceUri,
  openTaskDiscussionDraft,
  resolveParticipant,
  sessionRoleLabel,
} from './taskCanvasUi';

const SUBTASK_GLYPH: Record<LongTermSubtaskStatus, string> = {
  accepted: '✓',
  in_progress: '●',
  waiting_owner: '!',
  waiting_external: '◷',
  pending: '',
  rejected: '✕',
  skipped: '—',
};

// Keep the live feed separate from the paged audit trail so polling cannot
// shift the page while the owner is reading older events.
function TaskHistory({ taskId, participants }: {
  taskId: string;
  participants: import('../../types/longTermTask').LongTermParticipant[];
}) {
  const [cursors, setCursors] = useState<number[]>([]);
  const [page, setPage] = useState<Awaited<ReturnType<typeof window.electron.longtermTask.eventPage>>>();
  const [retry, setRetry] = useState(0);
  const beforeId = cursors[cursors.length - 1];
  useEffect(() => {
    let active = true;
    setPage(undefined);
    window.electron.longtermTask.eventPage({ taskId, beforeId })
      .then(result => { if (active) setPage(result); })
      .catch(() => { if (active) setPage({ success: false }); });
    return () => { active = false; };
  }, [taskId, beforeId, retry]);

  if (!page) return <p role="status">{i18nService.t('loading')}</p>;
  if (!page.success) return <button type="button" onClick={() => setRetry(n => n + 1)}>{i18nService.t('retry')}</button>;
  return (
    <div className="text-xs">
      <div className="mb-3 flex items-center justify-between text-sky-600 dark:text-sky-400">
        <button type="button" className="disabled:opacity-40" disabled={!cursors.length}
          onClick={() => setCursors(ids => ids.slice(0, -1))}>{i18nService.t('longTermTask.history.newer')}</button>
        <span>{cursors.length + 1}</span>
        <button type="button" className="disabled:opacity-40" disabled={!page.hasMore}
          onClick={() => setCursors(ids => [...ids, page.events[page.events.length - 1].id])}>
          {i18nService.t('longTermTask.history.older')}
        </button>
      </div>
      <ol className="space-y-3">
        {page.events.map(event => (
          <li key={event.id}>
            <time className="block text-[11px] opacity-70" dateTime={event.createdAt}>
              {new Date(event.createdAt).toLocaleString()}
            </time>
            <strong>{formatActorLabel(event.actor, participants)} · {formatEventKindBadge(event.kind).label}</strong>
            <p className="whitespace-pre-wrap break-words">{event.detail}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}

const LongTermTaskDetail: React.FC<{ taskId: string }> = ({ taskId }) => {
  const dispatch = useDispatch();
  const detail = useSelector((state: RootState) => state.longTermTask.details[taskId]);
  const boardCards = useSelector((state: RootState) => state.longTermTask.board?.cards ?? []);

  const [browseHistory, setBrowseHistory] = useState(false);
  const [selectedSubtaskId, setSelectedSubtaskId] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectText, setRejectText] = useState('');
  const [skippingId, setSkippingId] = useState<string | null>(null);
  const [skipReason, setSkipReason] = useState('');
  const [confirming, setConfirming] = useState<'complete' | 'cancelTask' | 'acceptAll' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setBrowseHistory(false);
    setSelectedSubtaskId(null);
    setRejectingId(null);
    setSkippingId(null);
    setConfirming(null);
    setActionError(null);
    void longTermTaskService.loadTask(taskId);
  }, [taskId]);

  const selectedSubtask: LongTermSubtask | null = useMemo(() => {
    if (!detail) return null;
    const wanted = selectedSubtaskId ?? detail.currentSubtaskId;
    return detail.subtasks.find((sub) => sub.id === wanted) ?? detail.subtasks[0] ?? null;
  }, [detail, selectedSubtaskId]);

  const selectedMetataskRoot = selectedSubtask?.metataskRoot ?? null;
  const selectedMetataskProgress = useSelector((state: RootState) => {
    if (!selectedMetataskRoot) return '—';
    const summary = state.metatask.board?.tasks.find((task) => task.rootPinId === selectedMetataskRoot);
    if (!summary) return '—';
    return `${summary.progress.verified}/${summary.progress.total}`;
  });

  const linkedIds = useMemo(() => {
    const linked = new Set<string>();
    for (const sub of detail?.subtasks ?? []) {
      if (sub.dependsOn.length > 0) linked.add(sub.id);
      for (const dep of sub.dependsOn) linked.add(dep);
    }
    return linked;
  }, [detail?.subtasks]);

  const waitingOwnerIds = useMemo(
    () => (detail?.subtasks ?? []).filter((sub) => sub.status === 'waiting_owner').map((sub) => sub.id),
    [detail?.subtasks],
  );

  const childTasks = useMemo(
    () => boardCards.filter((card) => card.parentTaskId === taskId),
    [boardCards, taskId],
  );

  const decisionSessionSet = useMemo(
    () => new Set(detail?.decisionSessionIds ?? []),
    [detail?.decisionSessionIds],
  );

  if (!detail) {
    return (
      <div className="flex h-full items-center justify-center bg-[#f5f7fa] text-[13px] text-[#64748b] dark:bg-[#0f1724] dark:text-[#8fa3bc]">
        {i18nService.t('longTermTask.loading')}
      </div>
    );
  }

  const backToBoard = () => dispatch(selectTask(null));
  const switchToTask = (nextId: string) => {
    dispatch(selectTask(nextId));
    void longTermTaskService.loadTask(nextId);
  };

  const runAction = async (action: () => Promise<{ error: string | null }>) => {
    setActionError(null);
    const { error } = await action();
    if (error) setActionError(error);
  };

  const isClosed = detail.stage === 'done' || detail.stage === 'cancelled';
  const remainingOpenCount = detail.subtasks.filter(
    (s) => s.status !== 'accepted' && s.status !== 'skipped',
  ).length;
  const sessionLinks = detail.sessionLinks ?? [];
  const selectedAssignee = resolveParticipant(detail.participants, selectedSubtask?.assigneeMetabotId);

  return (
    <div className="flex h-full flex-col bg-[#f5f7fa] dark:bg-[#0f1724]">
      {/* Sticky Identity Header */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[#e2e8f0] bg-white px-4 py-2.5 dark:border-[#1e2d42] dark:bg-[#121c2b]">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={backToBoard}
            className="inline-flex h-8 items-center gap-1.5 rounded-[7px] border border-[#dce3ed] bg-[#f8fafc] px-2.5 text-[12px] font-medium text-[#334155] transition hover:border-[#cbd5e1] hover:bg-white hover:text-[#181d25] dark:border-[#24344c] dark:bg-[#162234] dark:text-[#cbd5e1] dark:hover:border-[#374f70] dark:hover:text-white"
          >
            <ArrowLeftIcon className="h-3.5 w-3.5" />
            <span>{i18nService.t('longTermTask.back')}</span>
          </button>

          <div className="h-4 w-px bg-[#e2e8f0] dark:bg-[#233349]" />

          <h1 className="max-w-[360px] truncate text-[14.5px] font-semibold text-[#181d25] dark:text-[#f3f5f8]">
            {detail.title}
          </h1>

          {detail.isLongTerm && (
            <span
              data-slot="task-detail-longterm-badge"
              className="inline-flex shrink-0 items-center rounded-[5px] border border-indigo-500/35 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-indigo-600 dark:text-indigo-300"
            >
              {i18nService.t('longTermTask.badge.longTerm')}
            </span>
          )}

          <span
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-[6px] border px-2 py-0.5 text-[11px] font-medium ${COLUMN_BADGE_CLASS[detail.column]}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${COLUMN_DOT_CLASS[detail.column]}`} />
            {i18nService.t(LONG_TERM_COLUMN_LABEL_KEYS[detail.column])}
          </span>

          <CopyIdChip id={detail.id} />
        </div>

        {/* Right Controls: Studio Linear Delegate Toggle + Lifecycle Controls */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            role="switch"
            aria-checked={detail.acceptanceDelegate}
            title={i18nService.t('longTermTask.delegateAcceptanceHint')}
            onClick={() =>
              void runAction(() =>
                longTermTaskService.updateTask({
                  taskId: detail.id,
                  acceptanceDelegate: !detail.acceptanceDelegate,
                }),
              )
            }
            className="inline-flex h-8 items-center gap-2 rounded-[7px] border border-[#dce3ed] bg-[#f8fafc] px-2.5 text-[11.5px] font-medium text-[#475569] transition hover:border-[#cbd5e1] dark:border-[#24344c] dark:bg-[#162234] dark:text-[#cbd5e1] dark:hover:border-[#364d6d]"
          >
            <span>{i18nService.t('longTermTask.delegateAcceptance')}</span>
            <span
              className={`relative inline-flex h-[18px] w-[32px] shrink-0 items-center rounded-full transition-colors ${
                detail.acceptanceDelegate
                  ? 'bg-[#FFDC51]'
                  : 'bg-[#cbd5e1] dark:bg-[#2a3b52]'
              }`}
            >
              <span
                className={`inline-block h-[14px] w-[14px] rounded-full shadow-xs transition-transform ${
                  detail.acceptanceDelegate
                    ? 'translate-x-[16px] bg-[#24210c]'
                    : 'translate-x-[2px] bg-white dark:bg-[#94a3b8]'
                }`}
              />
            </span>
          </button>

          {!isClosed && (
            <>
              {detail.stage === 'paused' ? (
                <button
                  type="button"
                  onClick={() => void runAction(() => longTermTaskService.setStage({ taskId: detail.id, action: 'resume' }))}
                  className="inline-flex h-8 items-center gap-1 rounded-[7px] border border-[#dce3ed] bg-white px-2.5 text-[11.5px] font-medium text-[#181d25] transition hover:border-[#cbd5e1] dark:border-[#2a3b52] dark:bg-[#182538] dark:text-[#e2e8f0]"
                >
                  <PlayIcon className="h-3.5 w-3.5" />
                  {i18nService.t('longTermTask.action.resume')}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void runAction(() => longTermTaskService.setStage({ taskId: detail.id, action: 'pause' }))}
                  className="inline-flex h-8 items-center gap-1 rounded-[7px] border border-[#dce3ed] bg-white px-2.5 text-[11.5px] font-medium text-[#475569] transition hover:border-[#cbd5e1] hover:text-[#181d25] dark:border-[#2a3b52] dark:bg-[#182538] dark:text-[#cbd5e1]"
                >
                  <PauseIcon className="h-3.5 w-3.5" />
                  {i18nService.t('longTermTask.action.pause')}
                </button>
              )}

              <button
                type="button"
                title={i18nService.t('longTermTask.action.completeHint')}
                onClick={() => setConfirming('complete')}
                className="inline-flex h-8 items-center gap-1 rounded-[7px] bg-[#FFDC51] px-2.5 text-[11.5px] font-semibold text-[#24210c] transition hover:bg-[#f7d23c]"
              >
                <CheckIcon className="h-3.5 w-3.5 stroke-[2.2]" />
                {i18nService.t('longTermTask.action.complete')}
              </button>

              <button
                type="button"
                onClick={() => setConfirming('cancelTask')}
                className="inline-flex h-8 items-center rounded-[7px] border border-red-500/35 px-2.5 text-[11.5px] font-medium text-red-600 transition hover:bg-red-500/10 dark:text-red-400"
              >
                {i18nService.t('longTermTask.action.cancelTask')}
              </button>
            </>
          )}
        </div>
      </header>

      {/* Inline confirmation / error bar */}
      {(confirming || actionError) && (
        <div className="shrink-0 space-y-2 border-b border-[#e2e8f0] bg-white/90 px-4 py-2.5 dark:border-[#1e2d42] dark:bg-[#152133]">
          {confirming && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-[8px] border border-amber-400/45 bg-amber-50/75 px-3 py-2 text-[12px] dark:border-amber-500/35 dark:bg-amber-500/[0.08]">
              <span className="text-[#181d25] dark:text-[#f1f5f9]">
                {confirming === 'complete'
                  ? i18nService.t('longTermTask.completeConfirmBody').replace('{count}', String(remainingOpenCount))
                  : confirming === 'cancelTask'
                    ? i18nService.t('longTermTask.cancelConfirmBody')
                    : i18nService.t('longTermTask.acceptAllConfirmBody').replace('{count}', String(waitingOwnerIds.length))}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const mode = confirming;
                    setConfirming(null);
                    if (mode === 'complete') {
                      void runAction(() => longTermTaskService.completeTask(detail.id));
                    } else if (mode === 'cancelTask') {
                      void runAction(() => longTermTaskService.setStage({ taskId: detail.id, action: 'cancel' })).then(backToBoard);
                    } else {
                      void runAction(() => longTermTaskService.acceptAllProposals(detail.id, waitingOwnerIds));
                    }
                  }}
                  className={`rounded-[6px] px-2.5 py-1 text-[11.5px] font-semibold ${
                    confirming === 'cancelTask'
                      ? 'bg-red-500 text-white hover:bg-red-600'
                      : 'bg-[#FFDC51] text-[#24210c] hover:bg-[#f7d23c]'
                  }`}
                >
                  {confirming === 'complete'
                    ? i18nService.t('longTermTask.completeConfirmOk')
                    : confirming === 'cancelTask'
                      ? i18nService.t('longTermTask.cancelConfirmOk')
                      : i18nService.t('longTermTask.acceptAllConfirmOk')}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirming(null)}
                  className="rounded-[6px] border border-[#dce3ed] px-2.5 py-1 text-[11.5px] text-[#64748b] dark:border-[#2a3b52] dark:text-[#94a3b8]"
                >
                  {i18nService.t('cancel')}
                </button>
              </div>
            </div>
          )}
          {actionError && (
            <div className="rounded-[7px] border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-[12px] text-red-600 dark:text-red-400">
              {actionError}
            </div>
          )}
        </div>
      )}

      {/* 3-Zone Studio Task Hub Body */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* ZONE 1 · Left Milestone Outline (~268px) */}
        <aside className="flex w-[268px] shrink-0 flex-col border-r border-[#e2e8f0] bg-white/85 dark:border-[#1e2d42] dark:bg-[#121c2b]/95">
          {/* Progress summary header */}
          <div className="shrink-0 border-b border-[#e8edf5] p-3.5 dark:border-[#1e2d42]">
            <div className="flex items-center justify-between text-[11.5px]">
              <span className="font-semibold text-[#475569] dark:text-[#9cb0c9]">
                {i18nService.t('longTermTask.detail.milestones')}
              </span>
              <span className="font-semibold tabular-nums text-[#181d25] dark:text-[#e2e8f0]">
                {detail.progress.accepted}/{detail.progress.total} · {detail.progress.percent}%
              </span>
            </div>
            <div className="mt-2 h-[5px] w-full overflow-hidden rounded-full bg-[#e6ebf2] dark:bg-[#0f1724]">
              <div
                className={`h-full rounded-full transition-all duration-300 ${COLUMN_BAR_CLASS[detail.column]}`}
                style={{ width: `${detail.progress.percent}%` }}
              />
            </div>

            {waitingOwnerIds.length >= 2 && (
              <button
                type="button"
                title={i18nService.t('longTermTask.acceptAllHint')}
                onClick={() => setConfirming('acceptAll')}
                className="mt-2.5 inline-flex w-full items-center justify-center gap-1 rounded-[7px] bg-[#FFDC51] px-2.5 py-1.5 text-[11.5px] font-semibold text-[#24210c] transition hover:bg-[#f7d23c]"
              >
                <SparklesIcon className="h-3.5 w-3.5" />
                {i18nService.t('longTermTask.action.acceptAll').replace('{count}', String(waitingOwnerIds.length))}
              </button>
            )}
          </div>

          {/* Subtasks list */}
          <div className="flex-1 space-y-1 overflow-y-auto p-2.5">
            {detail.subtasks.map((sub, idx) => {
              const isSelected = selectedSubtask?.id === sub.id;
              const isCurrent = detail.currentSubtaskId === sub.id;
              const isLocked = linkedIds.has(sub.id);
              const bot = resolveParticipant(detail.participants, sub.assigneeMetabotId);
              const glyph = SUBTASK_GLYPH[sub.status] || String(sub.ordinal);

              return (
                <div
                  key={sub.id}
                  onClick={() => setSelectedSubtaskId(sub.id)}
                  className={`group flex cursor-pointer items-start gap-2 rounded-[8px] border px-2.5 py-2 transition ${
                    isSelected
                      ? 'border-[#FFDC51] bg-[#fffdf3] dark:border-[#FFDC51]/80 dark:bg-[#1c2b41]'
                      : 'border-transparent hover:border-[#e2e8f0] hover:bg-[#f8fafc] dark:hover:border-[#223248] dark:hover:bg-[#162234]'
                  }`}
                >
                  <span
                    className={`mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[10px] font-semibold tabular-nums ${SUBTASK_NODE_CLASS[sub.status]}`}
                  >
                    {glyph}
                  </span>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`truncate text-[12.5px] font-medium leading-snug ${
                          sub.status === 'skipped'
                            ? 'text-[#94a3b8] line-through dark:text-[#64748b]'
                            : 'text-[#181d25] dark:text-[#e2e8f0]'
                        }`}
                      >
                        {sub.title}
                      </span>
                      {isCurrent && (
                        <span className="shrink-0 rounded-[4px] bg-[#FFDC51]/25 px-1 py-0.5 text-[9px] font-semibold text-[#7a5d00] dark:text-[#ffdc51]">
                          {i18nService.t('longTermTask.subtask.current')}
                        </span>
                      )}
                    </div>

                    <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-[#64748b] dark:text-[#8fa3bc]">
                      <span>{i18nService.t(LONG_TERM_SUBTASK_STATUS_LABEL_KEYS[sub.status])}</span>
                      {bot && (
                        <>
                          <span>·</span>
                          <span className="truncate">{bot.name}</span>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Lock or Reorder controls */}
                  <div
                    className="flex shrink-0 flex-col items-center gap-0.5"
                    onClick={(event) => event.stopPropagation()}
                  >
                    {isLocked ? (
                      <span
                        title={i18nService.t('longTermTask.reorderLocked')}
                        className="p-0.5 text-[#94a3b8] dark:text-[#5c708a]"
                      >
                        <LockClosedIcon className="h-3 w-3" />
                      </span>
                    ) : (
                      <div className="flex flex-col opacity-0 transition-opacity group-hover:opacity-100">
                        <button
                          type="button"
                          disabled={idx === 0}
                          title={i18nService.t('longTermTask.moveUp')}
                          onClick={() => void runAction(() => longTermTaskService.moveSubtask(detail.id, sub.id, 'up'))}
                          className="rounded p-0.5 text-[#64748b] hover:bg-[#e2e8f0] disabled:opacity-30 dark:text-[#8fa3bc] dark:hover:bg-[#24344c]"
                        >
                          <ChevronUpIcon className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === detail.subtasks.length - 1}
                          title={i18nService.t('longTermTask.moveDown')}
                          onClick={() => void runAction(() => longTermTaskService.moveSubtask(detail.id, sub.id, 'down'))}
                          className="rounded p-0.5 text-[#64748b] hover:bg-[#e2e8f0] disabled:opacity-30 dark:text-[#8fa3bc] dark:hover:bg-[#24344c]"
                        >
                          <ChevronDownIcon className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Parent / Child Lineage Footer */}
          {(detail.parentTaskId || childTasks.length > 0) && (
            <div className="shrink-0 space-y-2 border-t border-[#e8edf5] p-3 dark:border-[#1e2d42]">
              <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[#94a3b8] dark:text-[#6f849f]">
                {i18nService.t('longTermTask.detail.lineage')}
              </div>
              {detail.parentTaskId && (
                <button
                  type="button"
                  onClick={() => switchToTask(detail.parentTaskId!)}
                  className="flex w-full items-center justify-between gap-2 rounded-[7px] border border-[#e6ebf2] bg-[#f8fafc] px-2.5 py-1.5 text-left text-[11.5px] transition hover:border-[#cbd5e1] dark:border-[#233349] dark:bg-[#162234] dark:hover:border-[#364d6d]"
                >
                  <span className="truncate font-medium text-[#334155] dark:text-[#cbd5e1]">
                    ↑ {detail.parentTaskTitle || formatShortId(detail.parentTaskId)}
                  </span>
                  <span className="shrink-0 text-[10px] text-[#94a3b8]">
                    {i18nService.t('longTermTask.detail.parentTask')}
                  </span>
                </button>
              )}
              {childTasks.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10px] text-[#94a3b8] dark:text-[#6f849f]">
                    {i18nService.t('longTermTask.detail.childTasks')} ({childTasks.length})
                  </div>
                  {childTasks.map((child) => (
                    <button
                      key={child.id}
                      type="button"
                      onClick={() => switchToTask(child.id)}
                      className="flex w-full items-center justify-between gap-2 rounded-[7px] border border-[#e6ebf2] bg-[#f8fafc] px-2.5 py-1.5 text-left text-[11.5px] transition hover:border-[#cbd5e1] dark:border-[#233349] dark:bg-[#162234] dark:hover:border-[#364d6d]"
                    >
                      <span className="truncate font-medium text-[#334155] dark:text-[#cbd5e1]">
                        ↳ {child.title}
                      </span>
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${COLUMN_DOT_CLASS[child.column]}`} />
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </aside>

        {/* ZONE 2 · Center Subtask Deep Canvas */}
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <div className="flex-1 overflow-y-auto px-5 py-4">
            <div className="mx-auto max-w-[780px] space-y-4">
            {/* Goal & Plan Banner */}
            <section className="rounded-[10px] border border-[#e2e8f0] bg-white px-4 py-3 dark:border-[#223248] dark:bg-[#162234]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[10.5px] font-semibold uppercase tracking-wide text-[#94a3b8] dark:text-[#6f849f]">
                  {i18nService.t('longTermTask.goal')}
                </span>
                {detail.planArtifactUri && (
                  <div className="inline-flex items-center gap-1.5 text-[11.5px]">
                    <DocumentTextIcon className="h-3.5 w-3.5 text-sky-500" />
                    <span className="text-[#64748b] dark:text-[#8fa3bc]">
                      {i18nService.t('longTermTask.planPage')}:
                    </span>
                    {/^(pin|metaapp|metafile|https?):\/\//i.test(detail.planArtifactUri) ? (
                      <button
                        type="button"
                        onClick={() => openEvidenceUri(detail.planArtifactUri!)}
                        className="truncate text-sky-600 hover:underline dark:text-sky-400"
                      >
                        {detail.planArtifactUri.split('/').pop() || detail.planArtifactUri}
                      </button>
                    ) : (
                      <LocalFileLink
                        filePath={detail.planArtifactUri}
                        onOpen={taskHtmlOpenHandler(detail.planArtifactUri)}
                        className="inline-flex items-center gap-1 text-sky-600 hover:underline dark:text-sky-400"
                      >
                        <span>{detail.planArtifactUri.split('/').pop() || detail.planArtifactUri}</span>
                      </LocalFileLink>
                    )}
                  </div>
                )}
              </div>
              <p className="mt-1.5 whitespace-pre-line text-[13px] leading-relaxed text-[#334155] dark:text-[#cbd5e1]">
                {detail.goal || detail.title}
              </p>
            </section>

            {detail.blockage && (
              <section role="status" className="rounded-lg bg-amber-500/10 p-3 text-sm text-amber-800 dark:text-amber-200">
                <strong>{i18nService.t('longTermTask.blocked')} · {detail.currentSubtaskTitle}</strong>
                <p>{i18nService.t(detail.blockage === 'model_quota'
                  ? 'longTermTask.blockedQuota' : 'longTermTask.blockedSupervisor')}</p>
              </section>
            )}

            {/* Selected Subtask Deep Canvas Card */}
            {!selectedSubtask ? (
              <div className="rounded-[10px] border border-dashed border-[#d5dde8] bg-white/70 p-8 text-center text-[13px] text-[#64748b] dark:border-[#233349] dark:bg-[#162234]/60 dark:text-[#8fa3bc]">
                {i18nService.t('longTermTask.detail.selectSubtaskHint')}
              </div>
            ) : (
              <section className="rounded-[10px] border border-[#e2e8f0] bg-white dark:border-[#223248] dark:bg-[#162234]">
                {/* Subtask Header */}
                <div className="border-b border-[#eef2f7] px-5 py-4 dark:border-[#213147]">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span
                        className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-[11px] font-semibold tabular-nums ${SUBTASK_NODE_CLASS[selectedSubtask.status]}`}
                      >
                        {SUBTASK_GLYPH[selectedSubtask.status] || selectedSubtask.ordinal}
                      </span>
                      <h2 className="text-[15.5px] font-semibold leading-snug text-[#181d25] dark:text-[#f3f5f8]">
                        {selectedSubtask.title}
                      </h2>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`inline-flex items-center rounded-[6px] border px-2 py-0.5 text-[11px] font-medium ${SUBTASK_STATUS_CHIP_CLASS[selectedSubtask.status]}`}
                      >
                        {i18nService.t(LONG_TERM_SUBTASK_STATUS_LABEL_KEYS[selectedSubtask.status])}
                      </span>
                      <CopyIdChip id={selectedSubtask.id} />
                    </div>
                  </div>

                  {/* Metadata row: Assignee + Expected Budget + MetaTask link + Dependencies */}
                  <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11.5px] text-[#64748b] dark:text-[#8fa3bc]">
                    <span className="inline-flex items-center gap-1.5 rounded-[6px] border border-[#e6ebf2] bg-[#f8fafc] px-2 py-0.5 dark:border-[#24344c] dark:bg-[#121c2b]">
                      <span>{i18nService.t('longTermTask.detail.assigneeLabel')}:</span>
                      <span className="font-medium text-[#181d25] dark:text-[#e2e8f0]">
                        {selectedAssignee ? selectedAssignee.name : i18nService.t('longTermTask.detail.noAssignee')}
                      </span>
                    </span>

                    {selectedSubtask.expectedMinutes !== null && (
                      <span className="inline-flex items-center rounded-[6px] border border-[#e6ebf2] bg-[#f8fafc] px-2 py-0.5 tabular-nums dark:border-[#24344c] dark:bg-[#121c2b]">
                        {i18nService
                          .t('longTermTask.detail.budgetMinutes')
                          .replace('{minutes}', formatBudgetCompact(selectedSubtask.expectedMinutes))}
                      </span>
                    )}

                    {selectedSubtask.metataskRoot && (
                      <button
                        type="button"
                        onClick={() => openEvidenceUri(`pin://${selectedSubtask.metataskRoot}`)}
                        className="inline-flex items-center gap-1 rounded-[6px] border border-indigo-500/35 bg-indigo-500/10 px-2 py-0.5 text-[11px] font-medium text-indigo-600 transition hover:bg-indigo-500/15 dark:text-indigo-300"
                      >
                        <LinkIcon className="h-3 w-3" />
                        {i18nService
                          .t('longTermTask.subtask.metataskChip')
                          .replace('{progress}', selectedMetataskProgress)}
                      </button>
                    )}

                    {selectedSubtask.dependsOn.length > 0 && (
                      <span className="inline-flex items-center rounded-[6px] border border-[#e6ebf2] bg-[#f8fafc] px-2 py-0.5 text-[11px] dark:border-[#24344c] dark:bg-[#121c2b]">
                        {i18nService
                          .t('longTermTask.dependsOn')
                          .replace('{ids}', String(selectedSubtask.dependsOn.length))}
                      </span>
                    )}
                  </div>

                  {selectedSubtask.description && (
                    <p className="mt-3 whitespace-pre-line text-[13px] leading-relaxed text-[#475569] dark:text-[#a6b8cf]">
                      {selectedSubtask.description}
                    </p>
                  )}
                </div>

                {/* Body Sections */}
                <div className="space-y-4 px-5 py-4">
                  {/* Structured Wait Note / Decision Brief (preserves whitespace-pre-line + waitingOn contract) */}
                  {(selectedSubtask.status === 'waiting_owner' || selectedSubtask.status === 'waiting_external') &&
                    selectedSubtask.waitNote && (
                      <div
                        className={`rounded-[8px] border p-3.5 ${
                          selectedSubtask.status === 'waiting_owner'
                            ? 'border-amber-400/50 bg-amber-50/75 dark:border-amber-500/40 dark:bg-amber-500/[0.08]'
                            : 'border-violet-400/45 bg-violet-50/65 dark:border-violet-500/35 dark:bg-violet-500/[0.08]'
                        }`}
                      >
                        <div className="whitespace-pre-line text-[12.5px] leading-relaxed text-[#181d25] dark:text-[#f1f5f9]">
                          {i18nService
                            .t('longTermTask.subtask.waitingOn')
                            .replace('{note}', selectedSubtask.waitNote)}
                        </div>
                      </div>
                    )}

                  {/* Live progress pulse when in_progress */}
                  {selectedSubtask.status === 'in_progress' && selectedSubtask.progressNote && (
                    <div className="rounded-[8px] border border-sky-400/40 bg-sky-50/70 px-3.5 py-2.5 text-[12.5px] text-sky-800 dark:border-sky-500/35 dark:bg-sky-500/[0.08] dark:text-sky-200">
                      {i18nService
                        .t('longTermTask.liveProgressPrefix')
                        .replace('{note}', selectedSubtask.progressNote)}
                    </div>
                  )}

                  {/* Worker Submission Card (when a Worker Bot submitted structured output) */}
                  {selectedSubtask.submission && (
                    <div className="rounded-[8px] border border-emerald-500/30 bg-emerald-50/50 p-3.5 dark:border-emerald-500/25 dark:bg-emerald-500/[0.06]">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                          {i18nService.t('longTermTask.detail.submissionTitle')} · v{selectedSubtask.submission.revision ?? 1}
                          {' · '}
                          {resolveParticipant(detail.participants, selectedSubtask.submission.workerMetabotId)?.name
                            ?? `Bot #${selectedSubtask.submission.workerMetabotId}`}
                        </span>
                        <span className="tabular-nums text-[#64748b] dark:text-[#8fa3bc]">
                          {formatRelativeTime(selectedSubtask.submission.submittedAt)}
                        </span>
                      </div>
                      {selectedSubtask.submission.summary && (
                        <p className="mt-1.5 whitespace-pre-line text-[12.5px] leading-relaxed text-[#181d25] dark:text-[#e2e8f0]">
                          {selectedSubtask.submission.summary}
                        </p>
                      )}
                      {selectedSubtask.submission.artifacts.length > 0 && (
                        <div className="mt-2.5 space-y-1">
                          <div className="text-[10.5px] font-semibold text-[#64748b] dark:text-[#8fa3bc]">
                            {i18nService.t('longTermTask.detail.submissionArtifacts')}
                          </div>
                          {selectedSubtask.submission.artifacts.map((art, i) => (
                            <div
                              key={`${art.uri}-${i}`}
                              className="flex items-center gap-2 rounded-[6px] border border-[#e2e8f0] bg-white px-2.5 py-1.5 text-[11.5px] dark:border-[#24344c] dark:bg-[#121c2b]"
                            >
                              <span className="rounded bg-[#f1f5f9] px-1.5 py-0.5 font-mono text-[10px] text-[#64748b] dark:bg-[#1c2b41] dark:text-[#94a3b8]">
                                {art.kind}
                              </span>
                              {art.kind === 'dir' || art.kind === 'file' ? (
                                <LocalFileLink
                                  filePath={art.uri}
                                  onOpen={taskHtmlOpenHandler(art.uri, art.kind === 'dir')}
                                  isDirectory={art.kind === 'dir'}
                                  className="inline-flex items-center gap-1 truncate text-sky-600 hover:underline dark:text-sky-400"
                                >
                                  <span className="truncate">{art.label || art.uri}</span>
                                </LocalFileLink>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => openEvidenceUri(art.uri)}
                                  className="truncate text-sky-600 hover:underline dark:text-sky-400"
                                >
                                  {art.label || art.uri}
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                      {(selectedSubtask.submission.revision ?? 1) > 1 && (
                        <DeliveryHistory key={`${selectedSubtask.id}-${selectedSubtask.submission.revision}`}
                          subtaskId={selectedSubtask.id} current={selectedSubtask.submission} />
                      )}
                      {selectedSubtask.submission.blockers.length > 0 && (
                        <div className="mt-2.5 space-y-1">
                          <div className="text-[10.5px] font-semibold text-amber-700 dark:text-amber-300">
                            {i18nService.t('longTermTask.detail.submissionBlockers')}
                          </div>
                          <ul className="list-disc space-y-0.5 pl-4 text-[12px] text-[#475569] dark:text-[#cbd5e1]">
                            {selectedSubtask.submission.blockers.map((b, i) => (
                              <li key={i}>{b}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}

                  {selectedSubtask.submission && selectedSubtask.acceptanceCriteria.length > 0 && (
                    <TwinReview submission={selectedSubtask.submission} />
                  )}

                  {/* Acceptance Criteria Checklist */}
                  {selectedSubtask.acceptanceCriteria.length > 0 && (
                    <div>
                      <h3 className="mb-2 text-[11.5px] font-semibold text-[#475569] dark:text-[#9cb0c9]">
                        {i18nService.t('longTermTask.subtask.acceptance')}
                      </h3>
                      <ul className="space-y-1.5">
                        {selectedSubtask.acceptanceCriteria.map((criterion, idx) => {
                          const checked = selectedSubtask.status === 'accepted';
                          return (
                            <li
                              key={idx}
                              className="flex items-start gap-2.5 rounded-[7px] border border-[#eef2f7] bg-[#f8fafc] px-3 py-2 text-[12.5px] dark:border-[#213147] dark:bg-[#121c2b]"
                            >
                              <span
                                className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border text-[10px] font-bold ${
                                  checked
                                    ? 'border-emerald-500 bg-emerald-500 text-white'
                                    : 'border-[#cbd5e1] bg-white dark:border-[#334866] dark:bg-[#162234]'
                                }`}
                              >
                                {checked ? '✓' : ''}
                              </span>
                              <span className="leading-snug text-[#334155] dark:text-[#d5e0ee]">
                                {criterion}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}

                  {/* Evidence & Deliverables */}
                  <div>
                    <h3 className="mb-2 text-[11.5px] font-semibold text-[#475569] dark:text-[#9cb0c9]">
                      {i18nService.t('longTermTask.subtask.evidence')}
                    </h3>
                    {selectedSubtask.evidence.length === 0 ? (
                      <div className="rounded-[7px] border border-dashed border-[#dce3ed] px-3 py-2.5 text-[11.5px] text-[#94a3b8] dark:border-[#24344c] dark:text-[#6f849f]">
                        {i18nService.t('longTermTask.subtask.evidenceEmpty')}
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {selectedSubtask.evidence.map((item, idx) => {
                          const isLocal = item.kind === 'dir' || item.kind === 'file' || item.uri.startsWith('/');
                          return (
                            <div
                              key={`${item.uri}-${idx}`}
                              className="flex items-center justify-between gap-2 rounded-[7px] border border-[#e6ebf2] bg-[#f8fafc] px-3 py-2 text-[12px] dark:border-[#233349] dark:bg-[#121c2b]"
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                <span className="shrink-0 rounded-[4px] bg-[#e8edf5] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#475569] dark:bg-[#1e2e45] dark:text-[#94a3b8]">
                                  {item.kind}
                                </span>
                                {isLocal ? (
                                  <LocalFileLink
                                    filePath={item.uri}
                                    onOpen={taskHtmlOpenHandler(item.uri, item.kind === 'dir')}
                                    isDirectory={item.kind === 'dir'}
                                    className="inline-flex items-center gap-1 truncate text-sky-600 hover:underline dark:text-sky-400"
                                  >
                                    <span className="truncate">{item.note || item.uri}</span>
                                  </LocalFileLink>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => openEvidenceUri(item.uri)}
                                    className="truncate text-left text-sky-600 hover:underline dark:text-sky-400"
                                  >
                                    {item.note || item.uri}
                                  </button>
                                )}
                              </div>
                              {!isLocal && (
                                <ArrowTopRightOnSquareIcon className="h-3.5 w-3.5 shrink-0 text-[#94a3b8]" />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Notes */}
                  {selectedSubtask.notes && (
                    <div>
                      <h3 className="mb-1.5 text-[11.5px] font-semibold text-[#475569] dark:text-[#9cb0c9]">
                        {i18nService.t('longTermTask.subtask.notes')}
                      </h3>
                      <p className="whitespace-pre-line rounded-[7px] border border-[#eef2f7] bg-[#f8fafc] px-3 py-2 text-[12px] leading-relaxed text-[#475569] dark:border-[#213147] dark:bg-[#121c2b] dark:text-[#a6b8cf]">
                        {selectedSubtask.notes}
                      </p>
                    </div>
                  )}
                </div>

              </section>
            )}
            </div>
          </div>

          {/* Pinned Bottom Owner Action Dock */}
          {selectedSubtask && (
            <div className="shrink-0 border-t border-[#e2e8f0] bg-white/95 px-5 py-3 dark:border-[#1e2d42] dark:bg-[#121c2b]/95">
              <div className="mx-auto max-w-[780px]">
                <div className="flex flex-wrap items-center gap-2">
                  {selectedSubtask.status === 'waiting_owner' && (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          void runAction(() => longTermTaskService.acceptSubtask(detail.id, selectedSubtask.id))
                        }
                        className="inline-flex h-8 items-center gap-1 rounded-[7px] bg-[#FFDC51] px-3 text-[12px] font-semibold text-[#24210c] transition hover:bg-[#f7d23c]"
                      >
                        <CheckIcon className="h-3.5 w-3.5 stroke-[2.2]" />
                        {i18nService.t('longTermTask.action.accept')}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setRejectText('');
                          setRejectingId((curr) => (curr === selectedSubtask.id ? null : selectedSubtask.id));
                        }}
                        className="inline-flex h-8 items-center rounded-[7px] border border-red-500/40 px-3 text-[12px] font-medium text-red-600 transition hover:bg-red-500/10 dark:text-red-400"
                      >
                        {i18nService.t('longTermTask.action.reject')}
                      </button>
                    </>
                  )}

                  {(selectedSubtask.status === 'pending' || selectedSubtask.status === 'rejected') && !isClosed && (
                    <button
                      type="button"
                      onClick={() =>
                        void runAction(() => longTermTaskService.beginSubtask(detail.id, selectedSubtask.id))
                      }
                      className="inline-flex h-8 items-center rounded-[7px] bg-[#FFDC51] px-3 text-[12px] font-semibold text-[#24210c] transition hover:bg-[#f7d23c]"
                    >
                      {i18nService.t('longTermTask.action.begin')}
                    </button>
                  )}

                  {selectedSubtask.status === 'waiting_external' && !isClosed && (
                    <button
                      type="button"
                      onClick={() =>
                        void runAction(() => longTermTaskService.unblockSubtask(detail.id, selectedSubtask.id))
                      }
                      className="inline-flex h-8 items-center rounded-[7px] bg-[#FFDC51] px-3 text-[12px] font-semibold text-[#24210c] transition hover:bg-[#f7d23c]"
                    >
                      {i18nService.t('longTermTask.action.unblock')}
                    </button>
                  )}

                  {selectedSubtask.sessionId ? (
                    <button
                      type="button"
                      onClick={() => jumpToCoworkSession(selectedSubtask.sessionId!)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-[7px] border border-[#dce3ed] bg-white px-3 text-[12px] font-medium text-[#334155] transition hover:border-[#cbd5e1] hover:text-[#181d25] dark:border-[#2a3b52] dark:bg-[#182538] dark:text-[#cbd5e1] dark:hover:border-[#3e5779] dark:hover:text-white"
                    >
                      <ChatBubbleLeftRightIcon className="h-3.5 w-3.5" />
                      {i18nService.t('longTermTask.openBoundSession')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => openTaskDiscussionDraft(detail, selectedSubtask, false)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-[7px] border border-[#dce3ed] bg-white px-3 text-[12px] font-medium text-[#334155] transition hover:border-[#cbd5e1] hover:text-[#181d25] dark:border-[#2a3b52] dark:bg-[#182538] dark:text-[#cbd5e1] dark:hover:border-[#3e5779] dark:hover:text-white"
                    >
                      <ChatBubbleLeftRightIcon className="h-3.5 w-3.5" />
                      {i18nService.t('longTermTask.action.openSession')}
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => openTaskDiscussionDraft(detail, selectedSubtask, true)}
                    className="inline-flex h-8 items-center rounded-[7px] border border-[#dce3ed] bg-white px-2.5 text-[11.5px] font-medium text-[#64748b] transition hover:border-[#cbd5e1] hover:text-[#181d25] dark:border-[#2a3b52] dark:bg-[#182538] dark:text-[#94a3b8] dark:hover:text-[#e2e8f0]"
                  >
                    {i18nService.t('longTermTask.action.editViaChat')}
                  </button>

                  {!isClosed && selectedSubtask.status !== 'accepted' && selectedSubtask.status !== 'skipped' && (
                    <button
                      type="button"
                      title={i18nService.t('longTermTask.action.skipHint')}
                      onClick={() => {
                        setSkipReason('');
                        setSkippingId((curr) => (curr === selectedSubtask.id ? null : selectedSubtask.id));
                      }}
                      className="ml-auto inline-flex h-8 items-center rounded-[7px] px-2.5 text-[11.5px] font-medium text-[#94a3b8] transition hover:bg-[#e8edf5] hover:text-[#475569] dark:text-[#6f849f] dark:hover:bg-[#1e2e45] dark:hover:text-[#cbd5e1]"
                    >
                      {i18nService.t('longTermTask.action.skip')}
                    </button>
                  )}
                </div>

                {/* Inline Reject Feedback Form */}
                {rejectingId === selectedSubtask.id && (
                  <div className="mt-2.5 space-y-2 rounded-[8px] border border-red-500/35 bg-[#fafbfd] p-3 dark:bg-[#162234]">
                    <textarea
                      value={rejectText}
                      onChange={(event) => setRejectText(event.target.value)}
                      placeholder={i18nService.t('longTermTask.rejectPlaceholder')}
                      rows={2}
                      className="w-full rounded-[6px] border border-[#dce3ed] bg-white px-2.5 py-2 text-[12px] text-[#181d25] outline-none focus:border-red-400 dark:border-[#273850] dark:bg-[#0f1724] dark:text-[#f1f5f9]"
                    />
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={!rejectText.trim()}
                        onClick={() =>
                          void runAction(() =>
                            longTermTaskService.rejectSubtask(detail.id, selectedSubtask.id, rejectText.trim()),
                          ).then(() => setRejectingId(null))
                        }
                        className="rounded-[6px] bg-red-500 px-3 py-1 text-[11.5px] font-medium text-white hover:bg-red-600 disabled:opacity-50"
                      >
                        {i18nService.t('longTermTask.rejectConfirm')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setRejectingId(null)}
                        className="rounded-[6px] border border-[#dce3ed] px-3 py-1 text-[11.5px] text-[#64748b] dark:border-[#2a3b52] dark:text-[#94a3b8]"
                      >
                        {i18nService.t('cancel')}
                      </button>
                    </div>
                  </div>
                )}

                {/* Inline Skip Confirmation Form */}
                {skippingId === selectedSubtask.id && (
                  <div className="mt-2.5 space-y-2 rounded-[8px] border border-[#dce3ed] bg-[#fafbfd] p-3 dark:border-[#2a3b52] dark:bg-[#162234]">
                    <div className="text-[11.5px] text-[#475569] dark:text-[#9cb0c9]">
                      {i18nService.t('longTermTask.skipConfirmBody')}
                    </div>
                    <input
                      type="text"
                      value={skipReason}
                      onChange={(event) => setSkipReason(event.target.value)}
                      placeholder={i18nService.t('longTermTask.skipPlaceholder')}
                      className="w-full rounded-[6px] border border-[#dce3ed] bg-white px-2.5 py-1.5 text-[12px] text-[#181d25] outline-none dark:border-[#273850] dark:bg-[#0f1724] dark:text-[#f1f5f9]"
                    />
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          void runAction(() =>
                            longTermTaskService.skipSubtask(
                              detail.id,
                              selectedSubtask.id,
                              skipReason.trim() || undefined,
                            ),
                          ).then(() => setSkippingId(null))
                        }
                        className="rounded-[6px] bg-[#181d25] px-3 py-1 text-[11.5px] font-medium text-white dark:bg-[#e2e8f0] dark:text-[#0f1724]"
                      >
                        {i18nService.t('longTermTask.skipConfirm')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setSkippingId(null)}
                        className="rounded-[6px] border border-[#dce3ed] px-3 py-1 text-[11.5px] text-[#64748b] dark:border-[#2a3b52] dark:text-[#94a3b8]"
                      >
                        {i18nService.t('cancel')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </main>

        {/* ZONE 3 · Right Sessions & Live Activity Dock (~308px) */}
        <aside className="flex w-[308px] shrink-0 flex-col border-l border-[#e2e8f0] bg-white/85 dark:border-[#1e2d42] dark:bg-[#121c2b]/95">
          <div className="flex-1 space-y-5 overflow-y-auto p-3.5">
            {/* Section A · Sessions around this task */}
            <section>
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-[11.5px] font-semibold text-[#475569] dark:text-[#9cb0c9]">
                  {i18nService.t('longTermTask.sessions.title')}
                  <span className="ml-1.5 tabular-nums text-[#94a3b8] dark:text-[#6f849f]">
                    {sessionLinks.length}
                  </span>
                </h3>
                <button
                  type="button"
                  onClick={() => openTaskDiscussionDraft(detail, selectedSubtask, false)}
                  className="text-[11px] font-medium text-sky-600 hover:underline dark:text-sky-400"
                >
                  + {i18nService.t('longTermTask.sessions.newDiscussion')}
                </button>
              </div>

              {sessionLinks.length === 0 ? (
                <div className="rounded-[8px] border border-dashed border-[#dce3ed] px-3 py-3 text-[11.5px] text-[#94a3b8] dark:border-[#24344c] dark:text-[#6f849f]">
                  {i18nService.t('longTermTask.sessions.empty')}
                </div>
              ) : (
                <div className="space-y-1.5">
                  {sessionLinks.map((link) => {
                    const isUrgent = decisionSessionSet.has(link.sessionId);
                    const bot = resolveParticipant(detail.participants, link.sessionMetabotId);
                    const isSubtaskActive = selectedSubtask?.sessionId === link.sessionId;
                    return (
                      <button
                        key={link.sessionId}
                        type="button"
                        onClick={() => jumpToCoworkSession(link.sessionId)}
                        className={`flex w-full items-start justify-between gap-2 rounded-[8px] border px-2.5 py-2 text-left transition ${
                          isUrgent
                            ? 'border-amber-400/50 bg-amber-50/65 hover:border-amber-400 dark:border-amber-500/40 dark:bg-amber-500/[0.08]'
                            : isSubtaskActive
                              ? 'border-sky-400/50 bg-sky-50/55 dark:border-sky-500/40 dark:bg-sky-500/[0.08]'
                              : 'border-[#e6ebf2] bg-[#f8fafc] hover:border-[#cbd5e1] hover:bg-white dark:border-[#213147] dark:bg-[#162234] dark:hover:border-[#344b69]'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1">
                            <span
                              className={`inline-flex shrink-0 items-center rounded-[4px] border px-1.5 py-0.5 text-[9.5px] font-semibold leading-none ${SESSION_ROLE_CLASS[link.role]}`}
                            >
                              {sessionRoleLabel(link.role)}
                            </span>
                            {isUrgent && (
                              <span className="inline-flex shrink-0 items-center rounded-[4px] bg-amber-500/20 px-1.5 py-0.5 text-[9.5px] font-semibold leading-none text-amber-700 dark:text-amber-300">
                                {i18nService.t('longTermTask.sessions.needsCall')}
                              </span>
                            )}
                          </div>
                          <div className="mt-1 truncate text-[12px] font-medium text-[#181d25] dark:text-[#e2e8f0]">
                            {link.sessionTitle || `${i18nService.t('longTermTask.sessions.untitled')} · ${formatShortId(link.sessionId)}`}
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-[#94a3b8] dark:text-[#6f849f]">
                            {bot && <span className="truncate">{bot.name}</span>}
                            {bot && <span>·</span>}
                            <span className="tabular-nums">{formatRelativeTime(link.updatedAt)}</span>
                          </div>
                        </div>
                        <ArrowTopRightOnSquareIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#94a3b8] dark:text-[#6f849f]" />
                      </button>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Section B · Participating Bots */}
            {detail.participants.length > 0 && (
              <section>
                <h3 className="mb-2 text-[11.5px] font-semibold text-[#475569] dark:text-[#9cb0c9]">
                  {i18nService.t('longTermTask.participants')}
                  <span className="ml-1.5 tabular-nums text-[#94a3b8] dark:text-[#6f849f]">
                    {detail.participants.length}
                  </span>
                </h3>
                <div className="flex flex-wrap gap-1.5">
                  {detail.participants.map((bot) => (
                    <span
                      key={bot.id}
                      className="inline-flex items-center gap-1.5 rounded-[7px] border border-[#e6ebf2] bg-[#f8fafc] px-2 py-1 text-[11.5px] font-medium text-[#334155] dark:border-[#233349] dark:bg-[#162234] dark:text-[#cbd5e1]"
                    >
                      <span className="inline-flex h-4 w-4 shrink-0">
                        <NftAvatarFrame
                          avatar={bot.avatar}
                          frameClassName="h-full w-full rounded-full"
                          fallback={(
                            <span className="inline-flex h-full w-full items-center justify-center rounded-full bg-sky-500/20 text-[9px] font-semibold text-sky-700 dark:text-sky-300">
                              {bot.name.slice(0, 1)}
                            </span>
                          )}
                          alt={bot.name}
                        />
                      </span>
                      <span className="max-w-[110px] truncate">{bot.name}</span>
                    </span>
                  ))}
                </div>
              </section>
            )}

            {/* Section C · Live Activity Stream */}
            <section>
              <h3 className="mb-2 text-[11.5px] font-semibold text-[#475569] dark:text-[#9cb0c9]">
                {i18nService.t('longTermTask.detail.liveActivity')}
              </h3>
              {detail.events.length > 40 && (
                <button type="button" className="mb-2 text-xs text-sky-600 dark:text-sky-400"
                  onClick={() => setBrowseHistory(value => !value)}>
                  {i18nService.t(browseHistory ? 'longTermTask.history.live' : 'longTermTask.history.all')}
                </button>
              )}
              {browseHistory && detail.events.length > 40 ? (
                <TaskHistory key={taskId} taskId={taskId} participants={detail.participants} />
              ) : detail.events.length === 0 ? (
                <div className="text-[11.5px] text-[#94a3b8] dark:text-[#6f849f]">
                  {i18nService.t('longTermTask.detail.eventsEmpty')}
                </div>
              ) : (
                <ol className="space-y-2.5 border-l border-[#e2e8f0] pl-3 dark:border-[#223248]">
                  {visibleTaskEvents(detail.events).slice(0, 40).map((ev) => {
                    const badge = formatEventKindBadge(ev.kind);
                    const actorName = formatActorLabel(ev.actor, detail.participants);
                    return (
                      <li key={ev.id} className="relative text-[11.5px]">
                        <span
                          className={`absolute -left-[16.5px] top-1.5 h-2 w-2 rounded-full ring-2 ring-white dark:ring-[#121c2b] ${badge.dotClass}`}
                        />
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-semibold text-[#334155] dark:text-[#d5e0ee]">
                            {actorName}
                          </span>
                          <span className="shrink-0 text-[10px] tabular-nums text-[#94a3b8] dark:text-[#6f849f]">
                            {formatRelativeTime(ev.createdAt)}
                          </span>
                        </div>
                        <p className="mt-0.5 break-words text-[11.5px] leading-snug text-[#64748b] dark:text-[#8fa3bc]">
                          {ev.detail || badge.label}
                        </p>
                      </li>
                    );
                  })}
                </ol>
              )}
            </section>
          </div>
        </aside>
      </div>
    </div>
  );
};

export default LongTermTaskDetail;
