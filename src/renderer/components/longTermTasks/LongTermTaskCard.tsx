import React from 'react';
import { StudioTaskIcon } from '../icons/StudioIcons';
import { useTaskNavigation } from '../activityCenter/TaskNavigation';
import { taskProgressLabel } from './TaskCenterLinks';
import { i18nService } from '../../services/i18n';
import type { LongTermTaskSummary } from '../../types/longTermTask';
import ParticipantAvatars from './ParticipantAvatars';
import { COLUMN_BAR_CLASS, formatBudgetCompact } from './taskCanvasUi';

export function formatRelativeTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const diff = Date.now() - ms;
  if (diff < 60_000) return i18nService.t('longTermTask.justNow');
  if (diff < 3_600_000) return i18nService.t('longTermTask.minutesAgo').replace('{n}', String(Math.floor(diff / 60_000)));
  if (diff < 86_400_000) return i18nService.t('longTermTask.hoursAgo').replace('{n}', String(Math.floor(diff / 3_600_000)));
  return i18nService.t('longTermTask.daysAgo').replace('{n}', String(Math.floor(diff / 86_400_000)));
}

export function formatAbsDate(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Date(ms).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' });
  } catch {
    return iso;
  }
}

/** The "next step" line under the current stage (renderer composes, main supplies facts). */
export function nextActionText(card: LongTermTaskSummary): string {
  const note = card.currentWaitNote ?? '';
  switch (card.currentSubtaskStatus) {
    case 'waiting_owner':
      return i18nService.t('longTermTask.next.waitingOwner').replace('{note}', note);
    case 'waiting_external':
      return i18nService.t('longTermTask.next.waitingExternal').replace('{note}', note);
    case 'in_progress': {
      const base = i18nService.t('longTermTask.next.inProgress');
      return card.currentExpectedMinutes !== null
        ? `${base} · ${i18nService.t('longTermTask.next.budget').replace('{minutes}', formatBudgetCompact(card.currentExpectedMinutes))}`
        : base;
    }
    default:
      return card.stage === 'defining'
        ? i18nService.t('longTermTask.next.defining')
        : i18nService.t('longTermTask.next.inProgress');
  }
}

interface LongTermTaskCardProps {
  card: LongTermTaskSummary;
  /** Single-click handler (opens instant Peek Drawer on the Canvas board). */
  onSelect?: (taskId: string) => void;
  /** Double-click (or primary fallback) handler (opens full 3-zone Detail page). */
  onOpen: (taskId: string) => void;
  /** True when currently highlighted in the right-side Peek Drawer. */
  isSelected?: boolean;
  /** True when rendered directly underneath its parent card inside the same column. */
  indentedUnderParent?: boolean;
  /** Optional micro status tag shown in merged lanes (e.g. Defining / Paused). */
  laneSubtag?: string | null;
}

const LongTermTaskCard: React.FC<LongTermTaskCardProps> = ({
  card,
  onSelect,
  onOpen,
  isSelected = false,
  indentedUnderParent = false,
  laneSubtag = null,
}) => {
  const isWaitingOwner = card.column === 'waiting_owner';
  const isPausedOrDone = card.column === 'paused' || card.column === 'done';
  const { openProcess } = useTaskNavigation();
  const zh = i18nService.getLanguage() === 'zh';
  const decision = card.studioDecisions?.find(d => d.stepId === card.currentSubtaskId);

  const focusLine = (() => {
    if (decision?.replyState === 'processing') return zh ? 'Twin 正在处理回复' : 'Twin is processing your reply';
    if (decision) return zh ? '请前往通知中心决定' : 'Decide in Notifications';
    if (card.blockage) return i18nService.t('longTermTask.blocked') + ' · ' + (card.currentSubtaskTitle || card.title);
    if (card.currentProgressNote && card.currentSubtaskStatus === 'in_progress') {
      return taskProgressLabel(card.currentProgressNote);
    }
    if (card.currentSubtaskTitle) {
      return card.currentSubtaskTitle;
    }
    return card.goal;
  })();

  const handleClick = () => {
    if (onSelect) {
      onSelect(card.id);
    } else {
      onOpen(card.id);
    }
  };

  return (
    <div
      role="button"
      tabIndex={0}
      data-slot={card.parentTaskId ? 'task-child-card' : 'task-card'}
      data-selected={isSelected ? 'true' : 'false'}
      onClick={handleClick}
      onDoubleClick={() => onOpen(card.id)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          onOpen(card.id);
        } else if (event.key === ' ') {
          event.preventDefault();
          handleClick();
        }
      }}
      className={`group relative cursor-pointer rounded-[8px] border px-3 py-2.5 text-left transition-colors ${
        indentedUnderParent ? 'ml-3 border-l-2 border-l-amber-400/70' : 'w-full'
      } ${
        isSelected
          ? 'border-[#FFDC51] bg-[#fffdf3] ring-1 ring-[#FFDC51]/45 dark:border-[#FFDC51]/90 dark:bg-[#1e2e45] dark:ring-[#FFDC51]/35'
          : isWaitingOwner
            ? 'border-amber-400/45 bg-white hover:border-amber-400/80 dark:border-amber-500/35 dark:bg-[#182538] dark:hover:border-amber-400/65'
            : 'border-[#e2e8f0] bg-white hover:border-[#cbd5e1] dark:border-[#233349] dark:bg-[#182538] dark:hover:border-[#344b69]'
      } ${card.column === 'defining' ? 'border-dashed' : ''} ${isPausedOrDone && !isSelected ? 'opacity-80 hover:opacity-100' : ''}`}
    >
      {/* Parent breadcrumb or merged-lane micro status tag */}
      {((card.parentTaskId && !indentedUnderParent && card.parentTaskTitle) || laneSubtag) && (
        <div className="mb-1 flex items-center justify-between gap-2">
          {card.parentTaskId && !indentedUnderParent && card.parentTaskTitle ? (
            <div
              data-slot="task-parent-breadcrumb"
              className="truncate text-[10px] font-medium text-[#64748b] dark:text-[#8fa3bc]"
            >
              ↳ {i18nService.t('longTermTask.parentPrefix').replace('{title}', card.parentTaskTitle)}
            </div>
          ) : (
            <span />
          )}
          {laneSubtag && (
            <span className="inline-flex shrink-0 items-center rounded-[4px] border border-[#dce3ed] bg-[#f1f5f9] px-1.5 py-0.5 text-[9.5px] font-medium leading-none text-[#64748b] dark:border-[#2a3b52] dark:bg-[#131e2f] dark:text-[#8fa3bc]">
              {laneSubtag}
            </span>
          )}
        </div>
      )}

      {/* Title + Long-Term badge */}
      <div className="flex items-start justify-between gap-2">
        <h3 className="line-clamp-2 text-[13px] font-semibold leading-[1.35] text-[#181d25] dark:text-[#f1f5f9]">
          {indentedUnderParent ? `↳ ${card.title}` : card.title}
        </h3>
        {card.isLongTerm && (
          <span
            data-slot="task-longterm-badge"
            className={`inline-flex shrink-0 items-center rounded-[5px] border px-1.5 py-0.5 text-[10px] font-semibold leading-none ${
              isWaitingOwner
                ? 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                : 'border-indigo-500/35 bg-indigo-500/10 text-indigo-600 dark:text-indigo-300'
            }`}
          >
            {i18nService.t('longTermTask.badge.longTerm')}
          </span>
        )}
      </div>

      {/* Single-line focus / progress / waiting summary */}
      {focusLine && focusLine !== card.title && (
        <p
          className={`mt-1.5 truncate text-[11.5px] leading-snug ${
            isWaitingOwner || card.blockage
              ? 'text-amber-700 dark:text-amber-300/95'
              : card.currentProgressNote && card.currentSubtaskStatus === 'in_progress'
                ? 'text-sky-700 dark:text-sky-300/95'
                : 'text-[#64748b] dark:text-[#94a3b8]'
          }`}
        >
          {focusLine}
        </p>
      )}

      {/* Smooth progress rail + tabular ratio */}
      <div className="mt-2.5 flex items-center gap-2">
        <div className="h-[4px] flex-1 overflow-hidden rounded-full bg-[#e8edf5] dark:bg-[#111a28]">
          <div
            className={`h-full rounded-full transition-all duration-300 ${COLUMN_BAR_CLASS[card.column]}`}
            style={{ width: `${Math.max(card.progress.percent, card.progress.total > 0 && card.stage === 'active' ? 6 : 0)}%` }}
          />
        </div>
        <span className="shrink-0 text-[10.5px] font-medium tabular-nums text-[#64748b] dark:text-[#8fa3bc]">
          {card.progress.accepted}/{card.progress.total}
        </span>
      </div>

      {/* Footer hairline: participating Bots + task process + relative time */}
      <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[#eef2f7] pt-2 dark:border-[#213147]">
        <div className="flex min-w-0 items-center gap-1.5">
          {card.participants.length > 0 && (
            <ParticipantAvatars participants={card.participants} size="sm" maxVisible={3} />
          )}
          <button
            type="button"
            onClick={event => { event.stopPropagation(); openProcess(card.id); }}
            onDoubleClick={event => event.stopPropagation()}
            title={zh ? '任务概览' : 'Task overview'}
            className="inline-flex items-center gap-1 rounded-[5px] border border-slate-200 px-1.5 py-0.5 text-[11px] text-slate-600 hover:border-slate-400 dark:border-slate-700 dark:text-slate-300"
          >
            <StudioTaskIcon className="h-3 w-3 shrink-0" />
            {zh ? '任务概览' : 'Task overview'}
          </button>
        </div>
        <span className="shrink-0 text-[10px] tabular-nums text-[#94a3b8] dark:text-[#6f849f]">
          {formatRelativeTime(card.updatedAt)}
        </span>
      </div>
    </div>
  );
};

export default LongTermTaskCard;
