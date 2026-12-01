import React, { useEffect, useMemo, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { MagnifyingGlassIcon, PlusIcon } from '@heroicons/react/24/outline';
import { RootState } from '../../store';
import { selectTask } from '../../store/slices/longTermTaskSlice';
import { longTermTaskService } from '../../services/longTermTask';
import { i18nService } from '../../services/i18n';
import { selectTrackedTasksNeedingAttention } from '../../utils/trackedTaskAttention';
import {
  filterTaskBoardCards,
  partitionDoneArchiveCards,
  sortColumnCards,
  type TaskBoardTierFilter,
} from '../../utils/taskBoardOrganization';
import {
  LONG_TERM_COLUMN_LABEL_KEYS,
  type LongTermColumn,
  type LongTermTaskSummary,
} from '../../types/longTermTask';
import LongTermTaskCard from './LongTermTaskCard';
import LongTermTaskDetail from './LongTermTaskDetail';
import LongTermTaskPeekDrawer from './LongTermTaskPeekDrawer';
import { COLUMN_DOT_CLASS } from './taskCanvasUi';

type CanvasLaneKey = 'waiting_owner' | 'in_progress' | 'waiting_external' | 'defining_paused' | 'done';

const CANVAS_LANES: Array<{
  key: CanvasLaneKey;
  columns: LongTermColumn[];
  labelKey: string;
  dotClass: string;
  frameClass: string;
}> = [
  {
    key: 'waiting_owner',
    columns: ['waiting_owner'],
    labelKey: LONG_TERM_COLUMN_LABEL_KEYS.waiting_owner,
    dotClass: COLUMN_DOT_CLASS.waiting_owner,
    frameClass: 'border-amber-400/40 dark:border-amber-500/30',
  },
  {
    key: 'in_progress',
    columns: ['in_progress'],
    labelKey: LONG_TERM_COLUMN_LABEL_KEYS.in_progress,
    dotClass: COLUMN_DOT_CLASS.in_progress,
    frameClass: 'border-[#e2e8f0] dark:border-[#1e2d42]',
  },
  {
    key: 'waiting_external',
    columns: ['waiting_external'],
    labelKey: LONG_TERM_COLUMN_LABEL_KEYS.waiting_external,
    dotClass: COLUMN_DOT_CLASS.waiting_external,
    frameClass: 'border-[#e2e8f0] dark:border-[#1e2d42]',
  },
  {
    key: 'defining_paused',
    columns: ['defining', 'paused'],
    labelKey: 'longTermTask.column.definingAndPaused',
    dotClass: 'bg-slate-400',
    frameClass: 'border-dashed border-[#d8e0ec] dark:border-[#24344c]',
  },
  {
    key: 'done',
    columns: ['done'],
    labelKey: LONG_TERM_COLUMN_LABEL_KEYS.done,
    dotClass: COLUMN_DOT_CLASS.done,
    frameClass: 'border-[#e2e8f0] dark:border-[#1e2d42]',
  },
];

interface LongTermTasksBoardProps {
  onReturnToStudioChat?: () => void;
}

const LongTermTasksBoard: React.FC<LongTermTasksBoardProps> = ({ onReturnToStudioChat }) => {
  const dispatch = useDispatch();
  const { available, bridgeMissingReason, board, loading, selectedTaskId } = useSelector(
    (state: RootState) => state.longTermTask,
  );
  const longTermBoard = useSelector((state: RootState) => state.longTermTask.board);
  const longTermNeedsDecisionCount = useMemo(
    () => selectTrackedTasksNeedingAttention({ longTermTask: { board: longTermBoard } }).longTerm,
    [longTermBoard],
  );

  const [tierFilter, setTierFilter] = useState<TaskBoardTierFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [showOlderArchived, setShowOlderArchived] = useState(false);
  const [peekTaskId, setPeekTaskId] = useState<string | null>(null);
  const [peekDismissed, setPeekDismissed] = useState(false);

  const threeStateSummary = useMemo(() => {
    const counts = { waiting_owner: 0, in_progress: 0, waiting_external: 0 };
    for (const card of board?.cards ?? []) {
      if (card.stage === 'done' || card.stage === 'cancelled') continue;
      const state = card.managedState
        ?? (card.stage === 'defining' || card.stage === 'paused' || card.column === 'waiting_owner'
          ? 'waiting_owner'
          : card.column === 'waiting_external'
            ? 'waiting_external'
            : 'in_progress');
      counts[state] += 1;
    }
    return counts;
  }, [board]);

  const allCards = useMemo(() => board?.cards ?? [], [board]);
  const filteredCards = useMemo(
    () => filterTaskBoardCards(allCards, { tier: tierFilter, query: searchQuery }),
    [allCards, tierFilter, searchQuery],
  );
  const filteredById = useMemo(
    () => new Map<string, LongTermTaskSummary>(filteredCards.map((card) => [card.id, card])),
    [filteredCards],
  );
  const allCardsById = useMemo(
    () => new Map<string, LongTermTaskSummary>(allCards.map((card) => [card.id, card])),
    [allCards],
  );

  useEffect(() => {
    void longTermTaskService.init();
  }, []);

  // Auto-select the top priority card for the right-side Peek Drawer on first data arrival
  useEffect(() => {
    if (peekDismissed) return;
    if (peekTaskId && allCardsById.has(peekTaskId)) return;
    if (filteredCards.length === 0) {
      setPeekTaskId(null);
      return;
    }
    const waiting = filteredCards.filter((c) => c.column === 'waiting_owner');
    const inProg = filteredCards.filter((c) => c.column === 'in_progress');
    const first =
      sortColumnCards('waiting_owner', waiting)[0]
      ?? sortColumnCards('in_progress', inProg)[0]
      ?? filteredCards[0]
      ?? null;
    if (first) setPeekTaskId(first.id);
  }, [allCardsById, filteredCards, peekDismissed, peekTaskId]);

  const openCreationSession = () => {
    if (onReturnToStudioChat) {
      onReturnToStudioChat();
      return;
    }
    window.dispatchEvent(
      new CustomEvent('cowork:newChatWithDraft', { detail: { text: i18nService.t('longTermTask.newTaskDraft') } }),
    );
  };

  const openFullDetail = (taskId: string) => {
    dispatch(selectTask(taskId));
    void longTermTaskService.loadTask(taskId);
  };

  const selectForPeek = (taskId: string) => {
    setPeekDismissed(false);
    setPeekTaskId(taskId);
  };

  if (selectedTaskId) {
    return <LongTermTaskDetail taskId={selectedTaskId} />;
  }

  const isEmpty = allCards.length === 0;
  const hasActiveSearch = searchQuery.trim().length > 0;
  const peekCard = peekTaskId ? allCardsById.get(peekTaskId) ?? null : null;

  return (
    <div className="flex h-full flex-col bg-[#f5f7fa] dark:bg-[#0f1724]">
      {/* Studio Canvas Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-[#e2e8f0] bg-white/85 px-4 py-2.5 dark:border-[#1e2d42] dark:bg-[#121c2b]/95">
        <div className="flex flex-wrap items-center gap-2.5">
          <div
            data-slot="task-board-tier-filter"
            className="inline-flex items-center rounded-[7px] border border-[#dce3ed] bg-[#f1f5f9] p-0.5 text-[11.5px] dark:border-[#24344c] dark:bg-[#0f1724]"
          >
            {(['all', 'long_term', 'standard'] as const).map((mode) => {
              const labelKey =
                mode === 'all'
                  ? 'longTermTask.filter.all'
                  : mode === 'long_term'
                    ? 'longTermTask.filter.longTerm'
                    : 'longTermTask.filter.standard';
              const active = tierFilter === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setTierFilter(mode)}
                  className={`rounded-[5px] px-2.5 py-1 font-medium transition ${
                    active
                      ? 'bg-white text-[#181d25] shadow-xs dark:bg-[#1e2e45] dark:text-[#f3f5f8]'
                      : 'text-[#64748b] hover:text-[#181d25] dark:text-[#8fa3bc] dark:hover:text-[#e2e8f0]'
                  }`}
                >
                  {i18nService.t(labelKey)}
                </button>
              );
            })}
          </div>

          <div className="relative">
            <MagnifyingGlassIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#94a3b8] dark:text-[#6f849f]" />
            <input
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={i18nService.t('longTermTask.searchPlaceholder')}
              className="h-8 w-52 rounded-[7px] border border-[#dce3ed] bg-white pl-8 pr-2.5 text-[12px] text-[#181d25] outline-none transition placeholder:text-[#94a3b8] focus:border-[#94a3b8] dark:border-[#24344c] dark:bg-[#0f1724] dark:text-[#f1f5f9] dark:placeholder:text-[#647a96] dark:focus:border-[#3d5678]"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div
            data-slot="studio-managed-task-summary"
            className="flex items-center gap-1.5 text-[11.5px]"
          >
            <span className="inline-flex items-center gap-1.5 rounded-[7px] border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-amber-700 dark:text-amber-300">
              {longTermNeedsDecisionCount > 0 ? (
                <span
                  data-testid="long-term-tab-decision-indicator"
                  title={i18nService.t('trackedTaskNeedsDecision').replace('{count}', String(longTermNeedsDecisionCount))}
                  aria-label={i18nService.t('trackedTaskNeedsDecision').replace('{count}', String(longTermNeedsDecisionCount))}
                  role="img"
                  className="tracked-task-decision-indicator shrink-0"
                />
              ) : (
                <span className="h-2 w-2 rounded-full bg-amber-400" />
              )}
              <span>{i18nService.t('longTermTask.column.waitingOwner')}</span>
              <span className="tabular-nums font-semibold">{threeStateSummary.waiting_owner}</span>
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-[7px] border border-[#dce3ed] bg-white px-2.5 py-1 text-[#475569] dark:border-[#24344c] dark:bg-[#162234] dark:text-[#9cb0c9]">
              <span className="h-2 w-2 rounded-full bg-sky-400" />
              <span>{i18nService.t('longTermTask.column.inProgress')}</span>
              <span className="tabular-nums font-semibold text-[#181d25] dark:text-[#e2e8f0]">{threeStateSummary.in_progress}</span>
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-[7px] border border-[#dce3ed] bg-white px-2.5 py-1 text-[#475569] dark:border-[#24344c] dark:bg-[#162234] dark:text-[#9cb0c9]">
              <span className="h-2 w-2 rounded-full bg-violet-400" />
              <span>{i18nService.t('longTermTask.column.waitingExternal')}</span>
              <span className="tabular-nums font-semibold text-[#181d25] dark:text-[#e2e8f0]">{threeStateSummary.waiting_external}</span>
            </span>
          </div>

          <button
            type="button"
            onClick={openCreationSession}
            className="inline-flex h-8 items-center gap-1 rounded-[7px] bg-[#FFDC51] px-3 text-[12px] font-semibold text-[#24210c] transition hover:bg-[#f7d23c]"
          >
            <PlusIcon className="h-3.5 w-3.5 stroke-[2.2]" />
            <span>{i18nService.t('longTermTask.newTask')}</span>
          </button>
        </div>
      </div>

      {!available && (
        <div className="mx-4 mt-4 rounded-[10px] border border-[#dce3ed] bg-white p-4 dark:border-[#233349] dark:bg-[#182538]">
          <div className="text-sm font-semibold text-[#181d25] dark:text-[#f1f5f9]">
            {i18nService.t('longTermTask.bridgeMissingTitle')}
          </div>
          <div className="mt-1 text-xs text-[#64748b] dark:text-[#8fa3bc]">
            {bridgeMissingReason ?? i18nService.t('longTermTask.bridgeMissingHint')}
          </div>
        </div>
      )}

      {available && isEmpty && !loading && (
        <div className="mx-4 mt-6 rounded-[10px] border border-dashed border-[#d4dce8] bg-white/70 p-8 text-center dark:border-[#24344c] dark:bg-[#121c2b]/70">
          <div className="text-[13px] text-[#64748b] dark:text-[#94a3b8]">
            {i18nService.t('longTermTask.empty')}
          </div>
          <div className="mt-1.5 text-[11.5px] text-[#94a3b8] dark:text-[#6f849f]">
            {i18nService.t('longTermTask.newTaskHint')}
          </div>
        </div>
      )}

      {available && !isEmpty && (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Kanban Lanes Canvas */}
          <div className="min-w-0 flex-1 overflow-x-auto overflow-y-hidden">
            <div className="flex h-full gap-3 px-4 py-3" style={{ minWidth: 'max-content' }}>
              {CANVAS_LANES.map((lane) => {
                const rawCards: LongTermTaskSummary[] = [];
                for (const col of lane.columns) {
                  const colDef = board?.columns.find((entry) => entry.column === col);
                  const colCards = (colDef?.cardIds ?? [])
                    .map((id) => filteredById.get(id))
                    .filter((card): card is LongTermTaskSummary => Boolean(card));
                  rawCards.push(...sortColumnCards(col, colCards));
                }
                const isDoneLane = lane.key === 'done';
                const { recentDone, archivedDone } = isDoneLane
                  ? partitionDoneArchiveCards(rawCards)
                  : { recentDone: rawCards, archivedDone: [] as LongTermTaskSummary[] };
                const visibleCards = isDoneLane && !hasActiveSearch ? recentDone : rawCards;
                const visibleIds = new Set(visibleCards.map((c) => c.id));
                const archivedIds = new Set(archivedDone.map((c) => c.id));

                return (
                  <section
                    key={lane.key}
                    data-lane={lane.key}
                    className={`flex w-[264px] shrink-0 flex-col rounded-[10px] border bg-[#eef2f7]/75 dark:bg-[#121c2b]/85 ${lane.frameClass}`}
                  >
                    <header className="flex items-center justify-between border-b border-[#e2e8f0]/80 px-3 py-2.5 dark:border-[#1e2d42]">
                      <div className="flex items-center gap-2">
                        <span className={`h-2 w-2 rounded-full ${lane.dotClass}`} />
                        <span className="text-[12px] font-semibold text-[#181d25] dark:text-[#e2e8f0]">
                          {i18nService.t(lane.labelKey)}
                        </span>
                      </div>
                      <span className="rounded-[5px] bg-white/80 px-1.5 py-0.5 text-[10.5px] font-semibold tabular-nums text-[#64748b] dark:bg-[#1a273b] dark:text-[#8fa3bc]">
                        {rawCards.length}
                      </span>
                    </header>

                    <div className="flex-1 space-y-2 overflow-y-auto p-2">
                      {visibleCards.map((card) => (
                        <LongTermTaskCard
                          key={card.id}
                          card={card}
                          isSelected={peekCard?.id === card.id}
                          indentedUnderParent={Boolean(card.parentTaskId && visibleIds.has(card.parentTaskId))}
                          laneSubtag={
                            lane.key === 'defining_paused'
                              ? i18nService.t(LONG_TERM_COLUMN_LABEL_KEYS[card.column])
                              : null
                          }
                          onSelect={selectForPeek}
                          onOpen={openFullDetail}
                        />
                      ))}

                      {isDoneLane && !hasActiveSearch && archivedDone.length > 0 && (
                        <div className="pt-1">
                          <button
                            type="button"
                            data-slot="done-archive-fold-toggle"
                            onClick={() => setShowOlderArchived((prev) => !prev)}
                            className="w-full rounded-[7px] border border-dashed border-[#cbd5e1] px-2.5 py-1.5 text-left text-[11px] font-medium text-[#64748b] transition hover:border-[#94a3b8] hover:text-[#181d25] dark:border-[#2a3b52] dark:text-[#8fa3bc] dark:hover:border-[#3d5678] dark:hover:text-[#e2e8f0]"
                          >
                            {i18nService
                              .t(
                                showOlderArchived
                                  ? 'longTermTask.archive.olderToggleHide'
                                  : 'longTermTask.archive.olderToggleShow',
                              )
                              .replace('{count}', String(archivedDone.length))}
                          </button>
                          {showOlderArchived && (
                            <div className="mt-2 space-y-2">
                              {archivedDone.map((card) => (
                                <LongTermTaskCard
                                  key={card.id}
                                  card={card}
                                  isSelected={peekCard?.id === card.id}
                                  indentedUnderParent={Boolean(card.parentTaskId && archivedIds.has(card.parentTaskId))}
                                  onSelect={selectForPeek}
                                  onOpen={openFullDetail}
                                />
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </section>
                );
              })}
            </div>
          </div>

          {/* Instant Right Peek Drawer */}
          {peekCard && (
            <LongTermTaskPeekDrawer
              card={peekCard}
              onExpandDetail={openFullDetail}
              onClose={() => {
                setPeekDismissed(true);
                setPeekTaskId(null);
              }}
            />
          )}
        </div>
      )}
    </div>
  );
};

export default LongTermTasksBoard;
