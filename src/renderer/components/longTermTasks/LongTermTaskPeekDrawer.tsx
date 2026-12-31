import React, { useEffect, useMemo, useState } from 'react';
import { useSelector } from 'react-redux';
import {
  ArrowTopRightOnSquareIcon,
  CheckIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline';
import type { RootState } from '../../store';
import { longTermTaskService } from '../../services/longTermTask';
import { i18nService } from '../../services/i18n';
import {
  LONG_TERM_COLUMN_LABEL_KEYS,
  type LongTermTaskSummary,
} from '../../types/longTermTask';
import { discussionLinks, TaskCenterLinks, taskProgressLabel, useTaskConversation } from './TaskCenterLinks';
import CopyIdChip from './CopyIdChip';
import NftAvatarFrame from '../metabots/NftAvatarFrame';
import { formatRelativeTime } from './LongTermTaskCard';
import {
  COLUMN_BADGE_CLASS,
  COLUMN_BAR_CLASS,
  COLUMN_DOT_CLASS,
  SESSION_ROLE_CLASS,
  formatShortId,
  resolveParticipant,
  sessionRoleLabel,
  taskWaitBrief,
} from './taskCanvasUi';

interface LongTermTaskPeekDrawerProps {
  card: LongTermTaskSummary;
  onExpandDetail: (taskId: string) => void;
  onClose: () => void;
}

const LongTermTaskPeekDrawer: React.FC<LongTermTaskPeekDrawerProps> = ({
  card: summary,
  onExpandDetail,
  onClose,
}) => {
  const detail = useSelector((state: RootState) => state.longTermTask.details[summary.id]);
  // Only a matching detail can supply both the displayed proposal and its version.
  const reviewed = detail && detail.id === summary.id && detail.updatedAt === summary.updatedAt
    && detail.currentSubtaskId === summary.currentSubtaskId && detail.currentSubtaskStatus === summary.currentSubtaskStatus
    && detail.stage === summary.stage ? detail : null;
  const card = reviewed ?? summary;
  const conversation = useTaskConversation(card);
  const [rejection, setRejection] = useState<{ stepId: string; version: string } | null>(null);
  const [rejectText, setRejectText] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = React.useRef<symbol | null>(null);
  const focusSubtaskId = card.currentSubtaskId;
  const linked = summary.studioDecisions?.find(d => d.stepId === focusSubtaskId);

  React.useLayoutEffect(() => {
    setRejection(null);
    setRejectText('');
    setActionError(null);
    setBusy(false);
    return () => { pending.current = null; };
  }, [card.id, focusSubtaskId]);

  useEffect(() => {
    void longTermTaskService.loadTask(card.id);
  }, [card.id, card.updatedAt, focusSubtaskId, linked?.id]);

  const currentSubtask = reviewed?.subtasks.find(s => s.id === focusSubtaskId) ?? null;
  const decision = linked ?? reviewed?.studioDecisions?.find(d => d.stepId === focusSubtaskId);
  const sessionLinks = discussionLinks(detail?.sessionLinks);
  const decisionSet = useMemo(() => new Set(card.decisionSessionIds ?? []), [card.decisionSessionIds]);
  const isWaitingOwner = card.currentSubtaskStatus === 'waiting_owner' && card.stage !== 'done' && card.stage !== 'cancelled';
  const waitBrief = taskWaitBrief(currentSubtask?.waitNote).text || currentSubtask?.submission?.summary?.trim()
    || taskWaitBrief(card.currentWaitNote).text;
  const version = !decision && isWaitingOwner && currentSubtask?.status === 'waiting_owner' && reviewed?.decisionVersion?.trim()
    ? reviewed.decisionVersion : null;
  const stale = !!rejection && (rejection.stepId !== focusSubtaskId || rejection.version !== version);
  useEffect(() => {
    if (!stale || busy) return;
    setRejection(null);
    setActionError(i18nService.t('longTermTask.decisionChanged'));
  }, [stale, busy]);
  const assignee = resolveParticipant(card.participants, currentSubtask?.assigneeMetabotId ?? card.currentAssigneeMetabotId);

  const runVerdict = async (action: () => Promise<{ error: string | null }>) => {
    if (pending.current || !version || stale) return;
    const request = Symbol();
    pending.current = request;
    setBusy(true);
    setActionError(null);
    try {
      const { error } = await action();
      if (pending.current !== request) return;
      if (error) setActionError(error);
      else setRejection(null);
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setBusy(false);
      }
    }
  };

  return (
    <aside
      data-slot="task-peek-drawer"
      className="flex h-full w-[384px] xl:w-[404px] shrink-0 flex-col border-l border-[#e2e8f0] bg-white dark:border-[#1e2d42] dark:bg-[#121c2b]"
    >
      {/* Top sticky action bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[#e8edf5] px-4 py-3 dark:border-[#1e2d42]">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={`inline-flex items-center gap-1.5 rounded-[6px] border px-2 py-0.5 text-[11px] font-medium ${COLUMN_BADGE_CLASS[card.column]}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${COLUMN_DOT_CLASS[card.column]}`} />
            {i18nService.t(LONG_TERM_COLUMN_LABEL_KEYS[card.column])}
          </span>
          <CopyIdChip id={card.id} />
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => onExpandDetail(card.id)}
            className="inline-flex h-7 items-center gap-1 rounded-[7px] bg-[#FFDC51] px-2.5 text-[11.5px] font-semibold text-[#24210c] transition hover:bg-[#f7d23c]"
          >
            <span>{i18nService.t('longTermTask.peek.expandDetail')}</span>
            <ArrowTopRightOnSquareIcon className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            title={i18nService.t('longTermTask.peek.close')}
            aria-label={i18nService.t('longTermTask.peek.close')}
            className="inline-flex h-7 w-7 items-center justify-center rounded-[7px] text-[#64748b] transition hover:bg-[#f1f5f9] hover:text-[#181d25] dark:text-[#8fa3bc] dark:hover:bg-[#1b293d] dark:hover:text-[#f1f5f9]"
          >
            <XMarkIcon className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Scrollable peek content */}
      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
        {/* Identity & goal */}
        <div>
          <div className="flex items-start gap-2">
            <h2 className="text-[15px] font-semibold leading-snug text-[#181d25] dark:text-[#f3f5f8]">
              {card.title}
            </h2>
            {card.isLongTerm && (
              <span className="mt-0.5 inline-flex shrink-0 items-center rounded-[5px] border border-indigo-500/35 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-indigo-600 dark:text-indigo-300">
                {i18nService.t('longTermTask.badge.longTerm')}
              </span>
            )}
          </div>
          {card.goal && card.goal !== card.title && (
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-[#475569] dark:text-[#9cb0c9]">
              {card.goal}
            </p>
          )}
        </div>

        {/* Progress strip + participating bots */}
        <div className="rounded-[8px] border border-[#e6ebf2] bg-[#f8fafc] p-3 dark:border-[#213147] dark:bg-[#162234]">
          <div className="flex items-center justify-between text-[11px]">
            <span className="font-medium text-[#475569] dark:text-[#9cb0c9]">
              {i18nService
                .t('longTermTask.progress')
                .replace('{accepted}', String(card.progress.accepted))
                .replace('{total}', String(card.progress.total))}
            </span>
            <span className="font-semibold tabular-nums text-[#181d25] dark:text-[#e2e8f0]">
              {card.progress.percent}%
            </span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#e2e8f0] dark:bg-[#0f1724]">
            <div
              className={`h-full rounded-full transition-all duration-300 ${COLUMN_BAR_CLASS[card.column]}`}
              style={{ width: `${card.progress.percent}%` }}
            />
          </div>

          {card.participants.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-[#e8edf5] pt-2.5 dark:border-[#213147]">
              {card.participants.map((bot) => (
                <span
                  key={bot.id}
                  className="inline-flex items-center gap-1.5 rounded-[6px] border border-[#e2e8f0] bg-white px-2 py-0.5 text-[11px] font-medium text-[#334155] dark:border-[#273850] dark:bg-[#121c2b] dark:text-[#cbd5e1]"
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
                  <span className="max-w-[100px] truncate">{bot.name}</span>
                </span>
              ))}
            </div>
          )}
        </div>

        {/* Decision / Focus Subtask Panel */}
        {(isWaitingOwner || card.currentSubtaskTitle || decision) ? (
          <div
            className={`rounded-[8px] border p-3 ${
              isWaitingOwner
                ? 'border-amber-400/50 bg-amber-50/70 dark:border-amber-500/40 dark:bg-amber-500/[0.08]'
                : 'border-[#e6ebf2] bg-[#f8fafc] dark:border-[#213147] dark:bg-[#162234]'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span
                className={`text-[10.5px] font-semibold uppercase tracking-wide ${
                  isWaitingOwner
                    ? 'text-amber-700 dark:text-amber-300'
                    : 'text-[#64748b] dark:text-[#8fa3bc]'
                }`}
              >
                {isWaitingOwner
                  ? i18nService.t('longTermTask.peek.decisionCardTitle')
                  : i18nService.t('longTermTask.peek.focusSubtask')}
              </span>
              {assignee && (
                <span className="text-[11px] font-medium text-[#475569] dark:text-[#9cb0c9]">
                  {assignee.name}
                </span>
              )}
            </div>

            {card.currentSubtaskTitle && card.currentSubtaskTitle !== card.title && (
              <div className="mt-1 text-[13px] font-semibold text-[#181d25] dark:text-[#f1f5f9]">
                {card.currentSubtaskTitle}
              </div>
            )}

            {!decision && waitBrief ? (
              <div className="mt-2 max-h-44 overflow-y-auto whitespace-pre-line [overflow-wrap:anywhere] text-[12px] leading-relaxed text-[#334155] dark:text-[#cbd5e1]">
                {waitBrief}
              </div>
            ) : !decision && card.currentProgressNote ? (
              <div className="mt-1.5 text-[12px] leading-relaxed text-sky-700 dark:text-sky-300">
                {taskProgressLabel(card.currentProgressNote)}
              </div>
            ) : null}

            {/* Inline Quick Triage Actions */}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {isWaitingOwner && focusSubtaskId && !decision && (
                <>
                  <button
                    type="button"
                    key={focusSubtaskId + ':' + version}
                    disabled={busy || !version || stale}
                    onClick={() => version && void runVerdict(() => longTermTaskService.acceptSubtask(card.id, version, focusSubtaskId))}
                    className="inline-flex h-7 items-center gap-1 rounded-[7px] bg-[#FFDC51] px-2.5 text-[11.5px] font-semibold text-[#24210c] transition hover:bg-[#f7d23c] disabled:opacity-50"
                  >
                    <CheckIcon className="h-3.5 w-3.5" />
                    {i18nService.t('longTermTask.action.accept')}
                  </button>
                  <button
                    type="button"
                    disabled={busy || !version}
                    onClick={() => {
                      setRejectText('');
                      if (version) setRejection(rejection ? null : { stepId: focusSubtaskId, version });
                    }}
                    className="inline-flex h-7 items-center rounded-[7px] border border-red-500/40 px-2.5 text-[11.5px] font-medium text-red-600 transition hover:bg-red-500/10 dark:text-red-400"
                  >
                    {i18nService.t('longTermTask.action.reject')}
                  </button>
                  {!version && <button type="button" className="text-xs underline" disabled={busy}
                    onClick={() => onExpandDetail(card.id)}>{i18nService.t('longTermTask.refreshDecision')}</button>}
                </>
              )}
              <TaskCenterLinks taskId={card.id} decision={decision}/>
            </div>

            {isWaitingOwner && !decision && rejection && !stale && (
              <div className="mt-2.5 space-y-2 rounded-[7px] border border-red-500/35 bg-white/80 p-2.5 dark:bg-[#121c2b]/90">
                <textarea
                  disabled={busy}
                  value={rejectText}
                  onChange={(event) => setRejectText(event.target.value)}
                  placeholder={i18nService.t('longTermTask.rejectPlaceholder')}
                  rows={2}
                  className="w-full rounded-[6px] border border-[#dce3ed] bg-[#f8fafc] px-2 py-1.5 text-[11.5px] text-[#181d25] outline-none focus:border-red-400 dark:border-[#273850] dark:bg-[#0f1724] dark:text-[#f1f5f9]"
                />
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy || !rejectText.trim()}
                    onClick={() =>
                      void runVerdict(() =>
                        longTermTaskService.rejectSubtask(card.id, rejection.version, rejection.stepId, rejectText.trim()),
                      )
                    }
                    className="rounded-[6px] bg-red-500 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-red-600 disabled:opacity-50"
                  >
                    {i18nService.t('longTermTask.rejectConfirm')}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setRejection(null)}
                    className="rounded-[6px] border border-[#d6deea] px-2.5 py-1 text-[11px] text-[#64748b] dark:border-[#2a3b52] dark:text-[#94a3b8]"
                  >
                    {i18nService.t('cancel')}
                  </button>
                </div>
              </div>
            )}

            {actionError && <div className="mt-2 text-[11px] text-red-500">{actionError}</div>}
          </div>
        ) : <TaskCenterLinks taskId={card.id}/>}

        {/* Linked Sessions Hub */}
        <div>
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-[11.5px] font-semibold text-[#475569] dark:text-[#9cb0c9]">
              {i18nService.t('longTermTask.sessions.title')}
              <span className="ml-1.5 tabular-nums text-[#94a3b8] dark:text-[#6f849f]">
                {sessionLinks.length}
              </span>
            </h3>
            <button
              type="button"
              onClick={() => conversation.discuss(currentSubtask)}
              className="text-[11px] font-medium text-sky-600 hover:underline dark:text-sky-400"
            >
              {conversation.label}
            </button>
          </div>

          {sessionLinks.length === 0 ? (
            <div className="rounded-[8px] border border-dashed border-[#dce3ed] px-3 py-3 text-[11.5px] text-[#94a3b8] dark:border-[#233349] dark:text-[#6f849f]">
              {i18nService.t('longTermTask.sessions.empty')}
            </div>
          ) : (
            <div className="space-y-1.5">
              {sessionLinks.map((link) => {
                const isUrgent = decisionSet.has(link.sessionId);
                const bot = resolveParticipant(card.participants, link.sessionMetabotId);
                return (
                  <button
                    key={link.sessionId}
                    type="button"
                    onClick={() => conversation.open(link)}
                    className={`flex w-full items-start justify-between gap-2 rounded-[8px] border px-2.5 py-2 text-left transition ${
                      isUrgent
                        ? 'border-amber-400/50 bg-amber-50/60 hover:border-amber-400 dark:border-amber-500/40 dark:bg-amber-500/[0.08] dark:hover:border-amber-400/70'
                        : 'border-[#e6ebf2] bg-[#f8fafc] hover:border-[#cbd5e1] hover:bg-white dark:border-[#213147] dark:bg-[#162234] dark:hover:border-[#344b69] dark:hover:bg-[#1b293f]'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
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
                        {conversation.title(link) || `${i18nService.t('longTermTask.sessions.untitled')} · ${formatShortId(link.sessionId)}`}
                      </div>
                      <div className="mt-0.5 flex items-center gap-2 text-[10.5px] text-[#94a3b8] dark:text-[#6f849f]">
                        {bot && <span className="truncate">{bot.name}</span>}
                        <span className="tabular-nums">{formatRelativeTime(link.updatedAt)}</span>
                      </div>
                    </div>
                    <ArrowTopRightOnSquareIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#94a3b8] dark:text-[#6f849f]" />
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Subtle footer hint */}
      <div className="shrink-0 border-t border-[#e8edf5] px-4 py-2 text-[10.5px] text-[#94a3b8] dark:border-[#1e2d42] dark:text-[#6f849f]">
        {i18nService.t('longTermTask.detail.doubleClickHint')}
      </div>
    </aside>
  );
};

export default LongTermTaskPeekDrawer;
