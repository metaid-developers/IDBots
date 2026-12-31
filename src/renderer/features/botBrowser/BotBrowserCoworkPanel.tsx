import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDispatch, useSelector } from 'react-redux';
import { StudioFolderIcon, studioChatActionClass } from '../../components/icons/StudioIcons';
import { ChevronDownIcon, ChevronUpIcon } from '@heroicons/react/24/outline';
import { BookOpenIcon } from '@heroicons/react/24/outline';
import MarkdownContent from '../../components/MarkdownContent';
import TokenSuiteSegmentCard from '../../components/chat/TokenSuiteSegmentCard';
import {
  hasStandaloneTokenCardSegment,
  splitTokenCardMessageSegments,
} from '../../components/chat/tokenCardSyntax';
import CoworkPromptInput, { type CoworkPromptInputRef } from '../../components/cowork/CoworkPromptInput';
import { UserMessageBody } from '../../components/cowork/UserAttachmentBody';
import { resolveLocalPathAgainstCwd, type LocalFilePathResolver } from '../../utils/localPath';
import { buildLocalPreviewUri } from './localPreviewUri';
import { buildSessionComposerCommands } from '../../components/cowork/composerCommandCatalog';
import FolderSelectorPopover from '../../components/cowork/FolderSelectorPopover';
import type { MetaBotForSelector } from '../../components/cowork/MetaBotSelector';
import ModelEffortPicker, { type ModelEffortValue } from '../../components/ModelEffortPicker';
import {
  LLM_EFFORT_DEFAULT_SENTINEL,
  convertLegacyEffortLevel,
  effortDisplayForPick,
  effortForSessionStart,
  isLlmEffortLevel,
  type ComposerModelEffortPick,
} from '../../services/modelCatalog';
import { ActiveSkillBadge } from '../../components/skills';
import { RootState, store } from '../../store';
import { quoteLocalAcceptanceMarker, requestLocalAcceptance } from '../../../main/shared/studioLocalAcceptance';
import { StudioComposerTools } from './StudioComposerTools';
import { clearActiveSkills } from '../../store/slices/skillSlice';
import { updateBrowserSessionModel } from '../../store/slices/browserCoworkSlice';
import { browserCoworkService } from '../../services/browserCowork';
import { coworkService } from '../../services/cowork';
import { sessionTabBinding } from '../../services/sessionTabBinding';
import { useChatExperienceMode } from '../../hooks/useChatExperienceMode';
import { isAssistantModeOwnerChatSession } from '../../components/cowork/assistantModeSessionGate';
import { AssistantActivityIndicator } from '../../components/cowork/AssistantActivityIndicator';
import { OrderbookApprovalCard, useStudioOrderbookApproval } from '../../components/cowork/OrderbookApprovalCard';
import { projectsService } from '../../services/projects';
import { i18nService } from '../../services/i18n';
import { subscribeMetabotsChanged } from '../../services/metabotEvents';
import { getCompactFolderName } from '../../utils/path';
import type { CoworkMessage, CoworkWorkspaceSelection } from '../../types/cowork';
import CoworkSurfaceIdentityBadge from './CoworkSurfaceIdentityBadge';
import { resolveTwinOnlyMetabotId, studioInvitation } from '../../services/coworkSessionStart';
import { elementSelectionsStore } from './elementSelectionsStore';
import CoworkHistoryPanel from './CoworkHistoryPanel';
import { formatPanelMessageTimestamp, isPanelMessageGroupEnd } from './panelMessageTimestamp';
import { delegatedOpenings, StudioOpeningRecap } from './studioOpeningRecap';
import {
  applyPanelReactionToggle,
  getPanelReactionsStorage,
  readPanelReactionsForSession,
  writePanelReaction,
  type PanelReactionRating,
} from './panelMessageReactions';
import {
  isPointerOutsideContextMenu,
  resolveContextMenuPlacement,
} from './panelContextMenuGeometry';
import PanelMessageContextMenu from './PanelMessageContextMenu';
import { describePanelTurnFailure, isPanelTurnFailureMessage, panelTurnFailureKind } from './panelTurnFailure';
import { ActivityQuote, OpenWorkerProcess } from '../../components/activityCenter/activityNavigation';
import { PanelDelegationStatusRow } from './PanelDelegationStatusRow';
import { usePanelDelegations } from './usePanelDelegations';
import { delegationStatusLabel, type PanelOpenDelegation } from './panelDelegationStatus';
import { createMessageQuotedSelection, parseSentQuoteBlock, parseSentSelectionQuoteBlock } from '../../components/cowork/coworkQuotedSelections';
import { buildSentQuoteDisplaySources, buildSentSelectionQuoteLabelSets } from '../../components/cowork/CoworkSessionDetail';
import { resolveBubbleSelectedText } from './panelBubbleSelection';
import { createQuotedSelection } from '../../components/cowork/coworkQuotedSelections';
import {
  buildPanelAutoScrollFollowSignal,
  hasPanelReplyAfter,
  panelReadingTail,
  resolvePanelScrollInteraction,
  shouldPinPanelToBottomOnUpdate,
} from './panelAutoScroll';
import { createStudioSweep, studioSweepIndex, type StudioSweep } from './studioSweep';

type PanelMetabot = MetaBotForSelector & { llm_id?: string | null; llm_provider?: string | null; llm_effort?: string | null };

/**
 * Minimal rendering contract for the side panel: user messages and final
 * agent answers only. Tool calls, tool results, system messages, thinking
 * blocks, and delegation-internal chatter are intentionally hidden.
 */
export function filterVisiblePanelMessages(messages: CoworkMessage[]): CoworkMessage[] {
  const visible = messages.filter((message) => {
    if (message.metadata?.isDelegationInternal) return false;
    if (message.type === 'user') {
      const meta = message.metadata as Record<string, unknown> | undefined;
      if (meta?.sourceChannel === 'idbots_cross_session') return false;
      if (
        meta?.origin === 'heartbeat'
        || meta?.origin === 'studio_briefing'
        || meta?.origin === 'studio_supervision'
      ) {
        return false;
      }
      if (/^(?:来自\S+\s*的信息：)?<cross_session_message\b|\[ORCH-NOTIFY\]/i.test(message.content ?? '')) {
        return false;
      }
      return true;
    }
    if (message.type === 'assistant') return !message.metadata?.isThinking;
    // Turn-level failures (final turn error + the three turn-death flags)
    // render as an assistant-side card; Studio chapter dividers render as
    // their own centered card (Phase 2 slice 5); every other system row —
    // compaction checkpoints, SDK notices, fallback banners — stays hidden.
    if (message.type === 'system') {
      return isPanelTurnFailureMessage(message)
        || Boolean((message.metadata as Record<string, unknown> | undefined)?.sessionChapterDivider);
    }
    return false;
  });
  // The host appends the card after the turn. Show it before the actual
  // first message of the new topic without changing persisted sequences.
  for (const message of visible) {
    if (message.type !== 'system') continue;
    const divider = (message.metadata as Record<string, unknown> | undefined)?.sessionChapterDivider as { beforeSequence?: number } | undefined;
    if (divider?.beforeSequence == null) continue;
    const index = visible.indexOf(message);
    const start = visible.findIndex(m => m.type === 'user' && m.sequence === divider.beforeSequence);
    if (start >= 0 && start < index) {
      visible.splice(index, 1);
      visible.splice(start, 0, message);
    }
  }
  return visible;
}

/**
 * Draft-state identity for the assistant-mode gate: the next session started
 * from this panel is a Bot Internet projector session (browserCoworkService
 * stamps the per-session assistantMode marker), so the empty chat already
 * renders assistant-side before any session exists.
 */
const PROJECTOR_DRAFT_SESSION_IDENTITY = {
  sessionType: 'browser' as const,
  autoOrigin: null,
  assistantMode: true,
};

function renderPanelAssistantMarkdown(
  message: { content: string },
  options: {
    isStreaming: boolean;
    onOpenUri: (uri: string) => void;
    resolveLocalFilePath?: LocalFilePathResolver;
    onOpenLocalFile?: (filePath: string, event: React.MouseEvent) => boolean | void;
  },
): React.ReactElement {
  return (
    <MarkdownContent
      content={message.content}
      isStreaming={options.isStreaming}
      compact
      onOpenBotBrowserUri={options.onOpenUri}
      resolveLocalFilePath={options.resolveLocalFilePath}
      onOpenLocalFile={options.onOpenLocalFile}
      emojiImages
    />
  );
}

export const PanelMessage: React.FC<{
  message: CoworkMessage;
  onOpenUri: (uri: string) => void;
  isAssistantMode?: boolean;
  resolveLocalFilePath?: LocalFilePathResolver;
  /** Intercepts local file opens; a true return means the click was handled. */
  onOpenLocalFile?: (filePath: string, event: React.MouseEvent) => boolean | void;
  /** Meta-line stamp, pre-formatted (`HH:mm` / `MM-DD HH:mm`, '' = omit). */
  timestampLabel?: string;
  /**
   * Contract-stability flag (owner rulings 2026-11-11: fix ② unified, the
   * 14:07 rework narrowed again). The gate is retired TWICE over: the stamp
   * decision now lives entirely in `timestampLabel`, which the parent computes
   * with the same assistant&&group-end expression this flag carries. Kept in
   * the component contract (the parent still passes it verbatim and the wiring
   * guards pin the formula); do not read it for stamp decisions.
   */
  showTimestamp?: boolean;
  /**
   * The session bot's name: names the speaker on the pending reply card and
   * in a sent quote's inline display label (main-transcript mapping). Null
   * falls back to the i18n placeholder.
   */
  botName?: string | null;
  /** This bubble's stored reaction (local MVP; null = none). */
  currentReaction?: PanelReactionRating | null;
  /** Right-click on the bubble chrome opens the panel context menu. */
  onContextMenu?: (event: React.MouseEvent, message: CoworkMessage) => void;
  /** Chip click toggles the reaction (re-click on the active side cancels). */
  onToggleReaction?: (message: CoworkMessage, current: PanelReactionRating | null) => void;
  /**
   * Turn-failure card only: the parent shows Continue solely on the newest
   * card when it is the last visible message and the session is not running.
   */
  showTurnFailureContinue?: boolean;
  onTurnFailureContinue?: () => void;
}> = ({
  message,
  onOpenUri,
  isAssistantMode = false,
  resolveLocalFilePath,
  onOpenLocalFile,
  timestampLabel,
  // showTimestamp stays in the contract but is deliberately NOT destructured:
  // stamp decisions ride timestampLabel alone (the parent gates it with the
  // assistant&&group-end formula; see the prop doc above).
  botName = null,
  currentReaction = null,
  onContextMenu,
  onToggleReaction,
  showTurnFailureContinue = false,
  onTurnFailureContinue,
}) => {
  const isUser = message.type === 'user';
  const handleBubbleContextMenu = (event: React.MouseEvent) => {
    if (!onContextMenu) return;
    // Own menu replaces the browser's; stopPropagation keeps ancestor
    // surfaces (iframe hosts, transcript chrome) from also opening theirs.
    event.preventDefault();
    event.stopPropagation();
    onContextMenu(event, message);
  };
  // In-bubble stamp (owner rulings 2026-11-11: fix ② moved it INSIDE the
  // bubble's bottom-right corner, superseding pass #5 ③④'s external meta
  // line; the 14:07 rework narrowed WHO carries it — only the last bubble
  // of a consecutive assistant group, user rows never). Which bubble
  // qualifies is the parent's call: it hands down a pre-gated
  // `timestampLabel`, so an absent label means no stamp at all.
  // Sixth item (owner ruling 2026-11-11 14:45): the reaction chip moved
  // INSIDE the bubble too — one in-bubble footer row hugging the bubble's
  // bottom-right corner, chip LEFT of the stamp; the old external chip row
  // (the former meta row) is gone for good. The chip's own interactions
  // (click toggle, hover fade, toggle params) are byte-identical.
  const hasReactionChip = Boolean(currentReaction && onToggleReaction);
  // The stamp itself: same `HH:mm` / `MM-DD HH:mm` formatting as before,
  // right-aligned by the footer row so long content wraps ABOVE it and the
  // stamp never overlays text. An empty label (non-finite/pre-epoch clock)
  // renders no stamp at all.
  const bubbleStamp = timestampLabel ? (
    <span
      data-panel-message-timestamp="true"
      className="select-none text-[10px] leading-3 dark:text-claude-darkTextSecondary text-claude-textSecondary"
    >
      {timestampLabel}
    </span>
  ) : null;
  // The in-bubble footer: chip left, stamp right, the pair flush with the
  // bubble's bottom-right corner (`justify-end`; with no chip the stamp
  // alone keeps the exact pre-sixth-item right-aligned geometry). Mounts
  // only while at least one of the two exists — no reserved slot.
  const bubbleFooter = hasReactionChip || bubbleStamp ? (
    <div data-slot="panel-bubble-footer" className="mt-1 flex items-center justify-end gap-1.5">
      {/* The inline conditional keeps the reaction wiring literal the
          reactions guards pin (PurityWiring ③). */}
      {currentReaction && onToggleReaction ? (
        <button
          type="button"
          data-panel-reaction-chip={currentReaction}
          onClick={() => onToggleReaction(message, currentReaction)}
          className="rounded-[var(--shape-radius-md)] border border-current/20 px-1.5 py-px text-[10px] leading-3 transition-opacity hover:opacity-70 dark:text-claude-darkTextSecondary text-claude-textSecondary"
        >
          {currentReaction === 'up' ? '👍' : '👎'}
        </button>
      ) : null}
      {bubbleStamp}
    </div>
  ) : null;
  if (isUser) {
    // Sent quotes keep the ORIGINAL inline style — one bubble, quote flowing
    // above the reply (owner ruling 2026-11-11, after the Telegram card read
    // as a separate block) — but the label line shows the REAL speaker via
    // the main transcript's WeChat-style mapping (`你：` / `Monday：`),
    // not the machine label ("#152 助手消息："). Display-only: the stored
    // body stays verbatim for the model; hand-written blockquotes never
    // match the generated form and render untouched.
    const sentQuote = parseSentQuoteBlock(message.content, buildSentQuoteDisplaySources(botName));
    const sentSelectionQuote = sentQuote
      ? null
      : parseSentSelectionQuoteBlock(message.content, buildSentSelectionQuoteLabelSets(botName));
    const sentQuoteBlock = sentQuote?.block ?? sentSelectionQuote?.block ?? null;
    const sentQuoteRest = sentQuote?.rest ?? sentSelectionQuote?.rest ?? null;
    const displayContent = sentQuoteBlock
      ? [sentQuoteBlock, sentQuoteRest].filter(Boolean).join('\n\n')
      : message.content;
    const bubbleClassName = "studio-user-bubble max-w-[90%] min-w-0 whitespace-pre-wrap break-words rounded-2xl px-3 py-2 text-[13px] dark:bg-claude-darkSurface dark:text-claude-darkText text-claude-text";
    const userSegments = splitTokenCardMessageSegments(displayContent);
    if (hasStandaloneTokenCardSegment(userSegments)) {
      return (
        <div data-panel-message-id={message.id} className="flex w-full min-w-0 flex-col items-end gap-1.5">
          {userSegments.map((seg, segIdx) => {
            const isLastSeg = segIdx === userSegments.length - 1;
            if (seg.kind !== 'markdown') {
              return (
                <div
                  key={`usr-ts-${seg.kind}-${segIdx}`}
                  data-standalone-token-bubble="true"
                  data-standalone-card-kind={seg.kind}
                  data-standalone-user-side="true"
                  onContextMenu={handleBubbleContextMenu}
                  className={seg.kind === 'nft-card-group' ? 'flex w-full max-w-full justify-end' : 'flex w-full max-w-[364px] justify-end'}
                >
                  <div className="flex flex-col items-end">
                    <TokenSuiteSegmentCard segment={seg} userSide />
                    {isLastSeg ? bubbleFooter : null}
                  </div>
                </div>
              );
            }
            return (
              <div key={`usr-md-${segIdx}`} onContextMenu={handleBubbleContextMenu} className={bubbleClassName}>
                <UserMessageBody content={seg.content} resolveLocalFilePath={resolveLocalFilePath} />
                {isLastSeg ? bubbleFooter : null}
              </div>
            );
          })}
        </div>
      );
    }
    return (
      <div data-panel-message-id={message.id} className="flex flex-col items-end">
        <div onContextMenu={handleBubbleContextMenu} className={bubbleClassName}>
          <UserMessageBody content={displayContent} resolveLocalFilePath={resolveLocalFilePath} />
          {bubbleFooter}
        </div>
      </div>
    );
  }
  // Studio chapter divider (Phase 2 slice 5): a centered full-width strip —
  // book icon, 第 N 章 + title, close-reason chip, and the stored bilingual
  // close note as the body. It is a boundary marker, not quotable
  // conversation: no context menu, no reaction chip, no bubble chrome.
  const chapterDivider = message.type === 'system'
    ? (message.metadata as Record<string, unknown> | undefined)?.sessionChapterDivider as
      | { index?: number; title?: string; closeReason?: string }
      | undefined
    : undefined;
  if (message.type === 'system' && chapterDivider && typeof chapterDivider === 'object') {
    const reasonKey = chapterDivider.closeReason === 'semantic_boundary'
      ? 'studioChapterReasonSemantic'
      : chapterDivider.closeReason === 'task_boundary'
      ? 'studioChapterReasonTaskBoundary'
      : chapterDivider.closeReason === 'budget'
        ? 'studioChapterReasonBudget'
        : 'studioChapterReasonManual';
    return (
      <div data-panel-message-id={message.id} className="flex min-w-0 flex-col items-stretch py-1">
        <div className="flex items-center gap-3">
          <div className="h-px flex-1 dark:bg-claude-darkBorder bg-claude-border" />
          <div className="flex shrink-0 items-center gap-1.5 rounded-full border dark:border-claude-darkBorder border-claude-border dark:bg-claude-darkSurface bg-claude-surface px-3 py-1 text-[11px] font-medium dark:text-claude-darkTextSecondary text-claude-textSecondary">
            <BookOpenIcon className="h-3.5 w-3.5" />
            <span>
              {i18nService.t('studioChapterDividerLabel')
                .replace('{index}', String(chapterDivider.index ?? ''))
                .replace('{title}', chapterDivider.title || i18nService.t('studioChapterUntitled'))}
            </span>
            <span className="rounded-full px-1.5 py-px text-[10px] dark:bg-claude-darkBg bg-white/70">
              {i18nService.t(reasonKey)}
            </span>
          </div>
          <div className="h-px flex-1 dark:bg-claude-darkBorder bg-claude-border" />
        </div>
        <div className="mt-1 px-6 text-center text-[11px] leading-4 dark:text-claude-darkTextSecondary text-claude-textSecondary">
          {message.content}
        </div>
      </div>
    );
  }
  // Turn-level failure rows render as an assistant-side card: muted amber
  // accent, plain-language reason + hint, raw error behind a Details
  // disclosure, and a Continue shortcut on the newest card only. The card
  // deliberately carries no context menu or reaction chip — it is a status
  // surface, not quotable conversation.
  if (panelTurnFailureKind(message)) {
    const copy = describePanelTurnFailure(message, i18nService.getLanguage());
    return (
      <div data-panel-message-id={message.id} className="flex min-w-0 flex-col items-start">
        <div className="w-fit max-w-[92%] rounded-[22px] border dark:border-amber-500/30 border-amber-500/40 dark:bg-amber-500/5 bg-amber-50 px-[16px] py-[10px] text-[13px] leading-5 dark:text-claude-darkText text-claude-text shadow-subtle">
          <div className="font-medium dark:text-amber-600 text-amber-700">{copy.title}</div>
          <div className="mt-1 dark:text-claude-darkTextSecondary text-claude-textSecondary">{copy.body}</div>
          {copy.details ? (
            <details className="mt-2">
              <summary className="cursor-pointer select-none text-[11px] dark:text-claude-darkTextSecondary text-claude-textSecondary hover:underline">
                {i18nService.t('panelTurnFailureDetails')}
              </summary>
              <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md dark:bg-black/20 bg-black/5 p-2 font-mono text-[11px] leading-4 dark:text-claude-darkTextSecondary text-claude-textSecondary">
                {copy.details}
              </pre>
            </details>
          ) : null}
          {showTurnFailureContinue && onTurnFailureContinue ? (
            <button
              type="button"
              onClick={onTurnFailureContinue}
              className="mt-2 rounded-[8px] px-2.5 py-1 text-xs font-medium dark:bg-claude-accent/15 dark:text-claude-accent text-claude-accent bg-claude-accent/10 hover:bg-claude-accent/20 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-claude-accent/40"
            >
              {i18nService.t('panelTurnFailureContinue')}
            </button>
          ) : null}
        </div>
      </div>
    );
  }
  if (message.type !== 'assistant' || !message.content.trim()) return null;
  if (isAssistantMode) {
    // Assistant mode aligns the panel with the main cowork chat: bot answers
    // (narration and final alike) sit in the neutral-gray .assistant-bubble
    // instead of bare full-width text, while `token-card` segments split out
    // into their own standalone card bubbles (never wrapped inside the gray
    // prose bubble).
    const isMsgStreaming = Boolean(message.metadata?.isStreaming);
    const tokenSegments = splitTokenCardMessageSegments(message.content, {
      isStreaming: isMsgStreaming,
    });
    const standaloneTokenCards = hasStandaloneTokenCardSegment(tokenSegments);
    const renderSegmentFooter = (isLastSeg: boolean) => (isLastSeg ? <>{bubbleFooter}</> : null);
    const proseBubbleClassName =
      'assistant-bubble w-fit max-w-[92%] rounded-[22px] px-[16px] py-[10px] text-[13px] leading-5 dark:text-claude-darkText text-claude-text shadow-subtle [&_h1]:text-sm [&_h1]:mt-3 [&_h1]:mb-1.5 [&_h2]:text-[13px] [&_h2]:mt-2.5 [&_h2]:mb-1 [&_h3]:text-[13px] [&_h3]:mt-2 [&_h3]:mb-1 [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_pre]:text-xs [&_code]:break-all [&_a]:break-all';

    return (
      <div
        data-panel-message-id={message.id}
        className={
          standaloneTokenCards
            ? 'flex w-full min-w-0 flex-col items-start gap-1.5'
            : 'flex min-w-0 flex-col items-start'
        }
      >
        {tokenSegments.map((seg, segIdx) => {
          const isLastSeg = segIdx === tokenSegments.length - 1;
          if (seg.kind !== 'markdown') {
            return (
              <div
                key={`ts-${seg.kind}-${segIdx}`}
                data-standalone-token-bubble="true"
                data-standalone-card-kind={seg.kind}
                onContextMenu={
                  seg.kind === 'token-card-streaming' ? undefined : handleBubbleContextMenu
                }
                className={seg.kind === 'nft-card-group' ? 'w-full max-w-full' : 'w-full max-w-[364px]'}
              >
                <TokenSuiteSegmentCard segment={seg} />
                {renderSegmentFooter(isLastSeg)}
              </div>
            );
          }
          return (
            <div
              key={`md-${segIdx}`}
              onContextMenu={handleBubbleContextMenu}
              className={proseBubbleClassName}
            >
              {renderPanelAssistantMarkdown(
                { content: seg.content },
                {
                  isStreaming: isMsgStreaming && isLastSeg,
                  onOpenUri,
                  resolveLocalFilePath,
                  onOpenLocalFile,
                },
              )}
              {renderSegmentFooter(isLastSeg)}
            </div>
          );
        })}
      </div>
    );
  }
  return (
    <div data-panel-message-id={message.id} className="flex min-w-0 flex-col items-start text-[13px] leading-5 dark:text-claude-darkText text-claude-text [&_h1]:text-sm [&_h1]:mt-3 [&_h1]:mb-1.5 [&_h2]:text-[13px] [&_h2]:mt-2.5 [&_h2]:mb-1 [&_h3]:text-[13px] [&_h3]:mt-2 [&_h3]:mb-1 [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_pre]:text-xs [&_code]:break-all [&_a]:break-all">
      <div onContextMenu={handleBubbleContextMenu} className="min-w-0">
        <MarkdownContent
          content={message.content}
          isStreaming={Boolean(message.metadata?.isStreaming)}
          compact
          onOpenBotBrowserUri={onOpenUri}
          resolveLocalFilePath={resolveLocalFilePath}
          onOpenLocalFile={onOpenLocalFile}
          emojiImages
        />
        {bubbleFooter}
      </div>
    </div>
  );
};

interface BotBrowserCoworkPanelProps {
  onShowSkills?: () => void;
  /** Open Settings > Projects > New Project (from the workspace popover). */
  onOpenNewProject?: () => void;
  /** Switch the sidebar back to BotWorks (no-Twin bootstrap guidance). */
  onOpenBotHome?: () => void;
  /**
   * Switch the Studio right pane back to Bot Browser when a prompt is
   * submitted while the user is viewing another Studio catalog (e.g. Tasks,
   * MetaApps, My Bots). Returns true when Bot Browser was already visible.
   */
  onRevealBrowser?: () => boolean | void;
  /** Studio search and the header open the same read-only message history. */
  historyOpen?: boolean;
  sweepRef?: React.Ref<() => void>;
  onHistoryOpenChange?: (open: boolean) => void;
}

// The panel receives every streaming delta. Keep the delegation subscription
// independent of those renders, and discard the previous snapshot on session
// changes via the session key above.
const PanelDelegations = React.memo(function PanelDelegations({
  sessionId, isAssistantMode, isStreaming, twinName, onOpenWorkerSession,
}: {
  sessionId: string;
  isAssistantMode: boolean;
  isStreaming: boolean;
  twinName: string | null;
  onOpenWorkerSession: (sessionId: string, attemptId?: string) => void;
}) {
  const { items, openProcess } = usePanelDelegations(sessionId, isAssistantMode);
  if (!items.length) return null;
  if (!isStreaming) return (
    <PanelDelegationStatusRow
      delegations={items}
      twinName={twinName}
      onOpenWorkerSession={openProcess ?? onOpenWorkerSession}
    />
  );
  return isAssistantMode ? renderStreamingDelegations(items, openProcess) : null;
});

/** One short line below the assistant status, without repeating the idle avatar or review promise. */
export function renderStreamingDelegations(
  items: readonly PanelOpenDelegation[],
  openProcess: ((workerSessionId: string, attemptId?: string) => void) | null,
) {
  const zh = i18nService.getLanguage() === 'zh';
  return (
    <div data-activity="delegation-streaming" className="flex gap-2 overflow-x-auto pb-1 pl-10 text-xs">
      {items.map((item) => {
        const name = item.workerName?.trim() || `Bot #${item.workerMetabotId}`;
        const phase = delegationStatusLabel(item, zh);
        const sessionId = item.workerSessionId;
        const label = `${name} · ${phase} · ${item.title}`;
        const body = <><span className="truncate font-medium">{name}</span><span>{phase}</span></>;
        const style = 'inline-flex max-w-full shrink-0 items-center gap-1 whitespace-nowrap rounded px-1 py-0.5';
        if ((!sessionId && !item.attemptId) || !openProcess) {
          return <span key={item.attemptId} className={style} title={label}>{body}</span>;
        }
        const action = zh ? '查看执行记录' : 'View execution';
        return (
          <button key={item.attemptId} type="button" title={label} aria-label={`${action} · ${label}`}
            className={`${style} text-sky-700 hover:bg-sky-500/10 dark:text-sky-300`}
            onClick={() => openProcess(sessionId ?? '',item.attemptId)}>
            {body}<span aria-hidden="true">↗</span>
          </button>
        );
      })}
    </div>
  );
}

export { watchPanelDelegations } from './usePanelDelegations';

const WORKSPACE_SELECTION_STORAGE_KEY = 'idbots.botBrowser.workspaceSelection';
const PENDING_MODEL_EFFORT_STORAGE_KEY = 'idbots.botBrowser.pendingModelEffort';

const parsePersistedPendingModelEffort = (raw: string | null): ComposerModelEffortPick | null => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      modelId?: unknown;
      providerKey?: unknown;
      effort?: unknown;
    };
    const modelId = typeof parsed?.modelId === 'string' && parsed.modelId.trim()
      ? parsed.modelId.trim()
      : null;
    if (!modelId) return null;
    const providerKey = typeof parsed?.providerKey === 'string' && parsed.providerKey.trim()
      ? parsed.providerKey.trim()
      : null;
    const effort = parsed?.effort == null
      ? null
      : (isLlmEffortLevel(parsed.effort) ? parsed.effort : convertLegacyEffortLevel(parsed.effort));
    return { modelId, providerKey, effort };
  } catch {
    return null;
  }
};

function loadPersistedPendingModelEffort(): ComposerModelEffortPick | null {
  try {
    return parsePersistedPendingModelEffort(window.localStorage.getItem(PENDING_MODEL_EFFORT_STORAGE_KEY));
  } catch {
    return null;
  }
}

function savePersistedPendingModelEffort(pick: ComposerModelEffortPick | null): void {
  try {
    if (pick && pick.modelId) {
      window.localStorage.setItem(PENDING_MODEL_EFFORT_STORAGE_KEY, JSON.stringify(pick));
    } else {
      window.localStorage.removeItem(PENDING_MODEL_EFFORT_STORAGE_KEY);
    }
  } catch {
    // Storage unavailable: keep pick in memory only.
  }
}

const parsePersistedWorkspaceSelection = (raw: string | null): CoworkWorkspaceSelection | null => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CoworkWorkspaceSelection>;
    if (parsed.kind === 'botWorkspace') return { kind: 'botWorkspace' };
    if (parsed.kind === 'folder' && typeof parsed.cwd === 'string' && parsed.cwd.trim()) {
      return { kind: 'folder', cwd: parsed.cwd };
    }
    if (parsed.kind === 'project'
      && typeof parsed.projectId === 'string' && parsed.projectId.trim()
      && typeof parsed.name === 'string') {
      return {
        kind: 'project',
        projectId: parsed.projectId,
        name: parsed.name,
        cwd: typeof parsed.cwd === 'string' ? parsed.cwd : '',
      };
    }
  } catch {
    // Malformed stored value: fall through to no selection.
  }
  return null;
};

function loadPersistedWorkspaceSelection(): CoworkWorkspaceSelection | null {
  try {
    return parsePersistedWorkspaceSelection(window.localStorage.getItem(WORKSPACE_SELECTION_STORAGE_KEY));
  } catch {
    return null;
  }
}

/**
 * Co-Work chat panel embedded in the Bot Internet sidebar. Stays mounted for
 * Bot Browser, Bot Hub, and Meta Apps so the same panel can drive those pages.
 * Talks to the local Agent through
 * `browserCoworkService`; the Agent controls the browser via bot_browser_*
 * tools. Rendering is intentionally minimal: user messages and final agent
 * answers only — tool calls, thinking, and system noise stay out of view.
 * History is read-only and never rebinds the live browser tab.
 */
const BotBrowserCoworkPanel: React.FC<BotBrowserCoworkPanelProps> = ({
  onShowSkills,
  onOpenNewProject,
  onOpenBotHome,
  onRevealBrowser,
  historyOpen,
  sweepRef,
  onHistoryOpenChange,
}) => {
  const dispatch = useDispatch();
  const currentSession = useSelector((state: RootState) => state.browserCowork.currentSession);
  const isStreaming = useSelector((state: RootState) => state.browserCowork.isStreaming);
  const waitingForOwner = useSelector((state: RootState) => Boolean(
    currentSession && state.cowork.pendingPermissions.some((permission) => permission.sessionId === currentSession.id),
  ));
  const activeSkillIds = useSelector((state: RootState) => state.skill.activeSkillIds);
  // Controlled by the shared surface header bar when the parent passes it; a
  // standalone mount (tests, future hosts) falls back to an internal toggle.
  const [internalShowHistory, setInternalShowHistory] = useState(false);
  const showHistory = historyOpen ?? internalShowHistory;
  const trade = useStudioOrderbookApproval(currentSession?.id ?? null, showHistory);
  const setShowHistory = useCallback(
    (next: boolean) => {
      if (onHistoryOpenChange) onHistoryOpenChange(next);
      else setInternalShowHistory(next);
    },
    [onHistoryOpenChange],
  );
  const [metabots, setMetabots] = useState<PanelMetabot[]>([]);
  const [metabotsLoaded, setMetabotsLoaded] = useState(false);
  // Workspace choice for the next browser session, same selection model as the
  // cowork home composer (project / folder / bot workspace); the popover is
  // the shared project-mode FolderSelectorPopover. The last choice is
  // remembered per surface (own localStorage key — deliberately NOT the
  // cowork config's lastWorkspaceSelection, which belongs to the home
  // composer).
  const [workspaceSelection, setWorkspaceSelection] = useState<CoworkWorkspaceSelection | null>(() =>
    loadPersistedWorkspaceSelection()
  );
  const [showFolderMenu, setShowFolderMenu] = useState(false);
  // Only live identity uses the header portal; standalone mounts omit it.
  const [identityAnchorEl, setIdentityAnchorEl] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setIdentityAnchorEl(document.querySelector<HTMLElement>('[data-slot="cowork-header-identity-anchor"]'));
  }, []);
  const listRef = useRef<HTMLDivElement>(null);
  const listContentRef = useRef<HTMLDivElement>(null);
  const promptInputRef = useRef<CoworkPromptInputRef>(null);
  const folderButtonRef = useRef<HTMLButtonElement>(null);

  // ── Bubble context menu + reactions (purity pass #1, 2026-11-10) ─────────
  // The chat surface stays clean: no persistent furniture. Everything a bubble
  // can do lives behind its right-click menu (react up/down, quote reply,
  // copy text), mounted only while open. Reactions are a localStorage MVP —
  // no backend model exists yet; the upgrade path is documented in
  // panelMessageReactions.ts.
  interface PanelContextMenuState {
    message: CoworkMessage;
    x: number;
    y: number;
    /**
     * Non-empty text selected INSIDE this bubble at open time (pass #4), else
     * null. When set, quote-reply and copy act on the fragment; 👍👎 ignore it.
     */
    selectedText: string | null;
    /** The bubble element that opened the menu (kept open on re-clicks there). */
    opener: HTMLElement | null;
  }
  const [contextMenu, setContextMenu] = useState<PanelContextMenuState | null>(null);
  const [panelReactions, setPanelReactions] = useState<Record<string, PanelReactionRating>>({});
  const panelMenuRef = useRef<HTMLDivElement>(null);
  // Latest-menu mirror for the capture-phase listeners (they close over the
  // ref, not the state, so re-opening with a new message cannot pin a stale one).
  const contextMenuRef = useRef<PanelContextMenuState | null>(null);
  useEffect(() => {
    contextMenuRef.current = contextMenu;
  }, [contextMenu]);

  const sessionId = currentSession?.id ?? null;
  // Sweep the session's stored ratings when the session (or the mount) changes;
  // runtime menu/chip updates go through setPanelReactions directly.
  useEffect(() => {
    if (!sessionId) {
      setPanelReactions({});
      return;
    }
    setPanelReactions(readPanelReactionsForSession(getPanelReactionsStorage(), sessionId));
  }, [sessionId]);

  const handlePanelContextMenu = useCallback((event: React.MouseEvent, message: CoworkMessage) => {
    // Capture the live selection FIRST (pass #4): at contextmenu time Chromium
    // still holds it (select-then-right-click), and this handler is the only
    // reliable moment. A selection spanning another bubble, or living outside
    // this one, resolves to null — the menu then treats the WHOLE message.
    const bubble = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    const selection = typeof window !== 'undefined' ? window.getSelection() : null;
    const selectedText = resolveBubbleSelectedText(
      selection?.anchorNode ?? null,
      selection?.focusNode ?? null,
      selection ? selection.toString() : '',
      bubble,
    );
    const placement = resolveContextMenuPlacement(event.clientX, event.clientY, {
      width: typeof window !== 'undefined' ? window.innerWidth : 0,
      height: typeof window !== 'undefined' ? window.innerHeight : 0,
    });
    setContextMenu({
      message,
      x: placement.x,
      y: placement.y,
      selectedText,
      opener: bubble,
    });
  }, []);

  // Menu react row (chips share the toggle): re-picking the active side
  // cancels; picking the other side switches. Single-choice, local-only.
  const handleMenuReact = useCallback((rating: PanelReactionRating) => {
    const menu = contextMenuRef.current;
    if (!menu || !sessionId) return;
    const { id: messageId } = menu.message;
    setPanelReactions((prev) => {
      const nextRating = applyPanelReactionToggle(prev[messageId] ?? null, rating);
      const next = { ...prev };
      if (nextRating === null) delete next[messageId];
      else next[messageId] = nextRating;
      writePanelReaction(getPanelReactionsStorage(), sessionId, messageId, nextRating);
      return next;
    });
  }, [sessionId]);

  // Chip click: the chip only renders while a rating is active, so clicking it
  // always cancels.
  const handleToggleReaction = useCallback((message: CoworkMessage) => {
    if (!sessionId) return;
    setPanelReactions((prev) => {
      if (!prev[message.id]) return prev;
      const next = { ...prev };
      delete next[message.id];
      writePanelReaction(getPanelReactionsStorage(), sessionId, message.id, null);
      return next;
    });
  }, [sessionId]);

  // Copy the selected fragment VERBATIM when the menu opened on one (pass #4),
  // else the RAW message text (the stored markdown, not the rendered prose).
  const handleMenuCopyText = useCallback(() => {
    const menu = contextMenuRef.current;
    if (!menu) return;
    const raw = menu.selectedText ?? menu.message.content;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(raw);
      }
    } catch {
      // Clipboard unavailable (permissions): menu still closes; nothing to show.
    }
  }, []);

  // Close channels while the menu is open (capture phase, bound only while
  // open): a pointerdown outside the menu, Escape, and any scroll (the
  // scroll listener catches the panel list and ancestor scrollers).
  //
  // Opener-bubble demotion (owner ruling 2026-11-11, four-item fix ④): the
  // geometry helper's contract keeps the OPENING BUBBLE alive on pointerdown;
  // the ruling demotes it — a plain click anywhere inside the bubble now
  // dismisses too, while clicks inside the MENU box still keep it alive (the
  // menu rows dismiss via their own onDismiss after acting). Re-right-clicking
  // the bubble re-opens/re-positions through the contextmenu channel: button
  // 2 never reaches the dismiss path, so there is no dismiss-then-open flash.
  useEffect(() => {
    if (!contextMenu) return undefined;
    const dismiss = () => setContextMenu(null);
    const handlePointerDown = (event: PointerEvent) => {
      const menu = contextMenuRef.current;
      if (!menu) return;
      if (event.button === 2) return;
      if (!isPointerOutsideContextMenu(panelMenuRef.current, menu.opener, event.target)) {
        if (menu.opener?.contains(event.target as Node)) dismiss();
        return;
      }
      dismiss();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('scroll', dismiss, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('scroll', dismiss, true);
    };
  }, [contextMenu]);

  // Twin welcome page (owner rulings 2026-11-09: the Studio face is the
  // twin's office — its landing invites like a friend, not a feature tour;
  // the copy set is finalized in i18n and mirrored zh/en). The 缩略态定稿
  // same-day ruling retires the width-derived expanded variant: the welcome
  // renders ONE fixed compact form (name row + invitation + sub line), with
  // no width state that could disagree with the seam.

  const messages = currentSession?.messages ?? [];
  const visibleMessages = useMemo(
    () => filterVisiblePanelMessages(messages),
    [messages]
  );

  // Quote reply goes through the exact CoworkSessionDetail path: a whole-message
  // quoted fragment into the composer's single-target slot — the chip above the
  // composer, the remove affordance and the send composition are all the shared
  // CoworkPromptInput machinery. The ordinal is the panel's own rendered
  // position (filterVisiblePanelMessages order, 1-based), matching what the
  // panel actually displayed at capture time. NOTE (MVP boundary): the
  // quotedMessageIds jump anchor is NOT persisted on this panel's sends —
  // browserCoworkService.send sits outside this delegation's writable paths;
  // the quoted TEXT still travels inside the composed prompt exactly as on the
  // BotWorks side. (Future IPC upgrade: pass quotedMessageIds through send.)
  const handleMenuQuoteReply = useCallback(() => {
    const menu = contextMenuRef.current;
    if (!menu) return;
    const { message } = menu;
    // Selection-aware (pass #4): a fragment captured inside this bubble quotes
    // the FRAGMENT through the same factory (createQuotedSelection trims and
    // caps it at QUOTED_SELECTION_MAX_CHARS); no selection quotes the whole
    // message, as before. The messageRef jump anchor stays the bubble either way.
    const content = menu.selectedText ?? message.content;
    const ordinal = visibleMessages.findIndex((candidate) => candidate.id === message.id) + 1;
    const fragment = createMessageQuotedSelection({
      content,
      role: message.type === 'user' ? 'user' : message.type === 'assistant' ? 'assistant' : 'other',
      messageId: message.id,
      ordinal,
      streaming: message.metadata?.isStreaming === true,
    });
    if (!fragment) return;
    promptInputRef.current?.addQuotedSelection(fragment);
    promptInputRef.current?.focus();
  }, [visibleMessages]);

  const loadMetabots = useCallback(async () => {
    const result = await window.electron?.metabot?.list?.();
    setMetabotsLoaded(true);
    if (!result?.success || !result.list) return;
    // The picker is a roster-level control (owner ruling 2026-11-11): it lists
    // every local bot, so any bot can be picked to run the next conversation.
    setMetabots([...result.list].sort((a, b) => a.id - b.id));
  }, []);

  useEffect(() => {
    void loadMetabots();
  }, [loadMetabots]);

  // Cross-view roster freshness: the My Bots editor and the chain-restore
  // flow can move the same system-wide facts this panel renders (above all
  // `metabot_type`). Re-read the roster when another surface announces a
  // change, so an already-open panel never shows a stale Twin badge.
  useEffect(() => subscribeMetabotsChanged(() => {
    void loadMetabots();
  }), [loadMetabots]);

  // Remember the workspace choice across panel remounts / app restarts.
  useEffect(() => {
    try {
      window.localStorage.setItem(WORKSPACE_SELECTION_STORAGE_KEY, JSON.stringify(workspaceSelection));
    } catch {
      // Storage unavailable: the choice stays session-local.
    }
  }, [workspaceSelection]);

  // A persisted project binding survives only while the project still exists
  // (best-effort check; load failures keep the selection).
  const selectedProjectId = workspaceSelection?.kind === 'project' ? workspaceSelection.projectId : null;
  useEffect(() => {
    if (!selectedProjectId) return;
    let cancelled = false;
    void (async () => {
      try {
        const projects = await projectsService.loadProjects();
        if (!cancelled && !projects.some((project) => project.id === selectedProjectId)) {
          setWorkspaceSelection(null);
        }
      } catch {
        // Best-effort validation; keep the selection on load failure.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedProjectId]);

  // Which bot runs the next conversation (owner ruling 2026-11-11): the draft
  // state follows the picker — an explicit pick wins, else the Twin, else the
  // first bot (the SAME resolution the BotWorks new-task composer uses, via
  // the shared resolveDefaultMetabotId). Machines without any bot get
  // bootstrap guidance instead of a composer. Live sessions always show and
  // scope to the bot they were started with, so old transcripts read the same
  // as before.
  // Studio Chief-of-Staff single-stream rule: Studio always binds to the
  // machine's Twin Bot (to speak directly with a Worker Bot, use BotWorks).
  const selectedMetabotId = resolveTwinOnlyMetabotId(metabots);
  const selectedMetabot = selectedMetabotId != null
    ? metabots.find((m) => m.id === selectedMetabotId) ?? null
    : null;
  const needsBootstrap = metabotsLoaded && metabots.length === 0 && !currentSession;
  const liveSessionMetabot = currentSession?.metabotId != null
    ? metabots.find((m) => m.id === currentSession.metabotId) ?? null
    : null;
  const chipMetabot = currentSession ? (liveSessionMetabot ?? selectedMetabot) : selectedMetabot;
  const invitation = studioInvitation(chipMetabot, currentSession?.metabotId);
  const effectiveMetabotId = selectedMetabotId;
  const twinReady = chipMetabot?.metabot_type === 'twin' &&
    (currentSession?.metabotId == null || currentSession.metabotId === chipMetabot.id);

  // First-send prewarm (2026-11-12): a draft with no session still owns the
  // Bot Browser draft tab — point it at the persistent stage entry once per
  // draft so the first projection only patches. The ref guards re-renders;
  // it resets when a real session exists so the NEXT draft prewarms again.
  // The same pass stamps the draft's bot identity (name/avatar on the idle
  // family) and repeats when the draft's bot selection changes.
  const draftPrewarmRef = useRef(false);
  const draftIdentityRef = useRef<number | null | undefined>(undefined);
  const canRequestLocalAcceptance = twinReady && !isStreaming && (!currentSession || (
    currentSession.sessionType === 'browser' && currentSession.assistantMode && !currentSession.autoOrigin
    && currentSession.metabotId != null && !currentSession.id.startsWith('optimistic-browser-')
  ));
  const [localAcceptance, setLocalAcceptance] = useState(false);
  useLayoutEffect(() => {
    setLocalAcceptance(false);
  }, [sessionId, chipMetabot?.id, canRequestLocalAcceptance]);
  const language = i18nService.getLanguage() === 'zh' ? 'zh' : 'en';
  useEffect(() => {
    if (currentSession) {
      draftPrewarmRef.current = false;
      draftIdentityRef.current = undefined;
      return;
    }
    if (!draftPrewarmRef.current) {
      draftPrewarmRef.current = true;
      void sessionTabBinding.prepareDraftTab(effectiveMetabotId)
        .then((tabId) => {
          if (tabId == null) draftPrewarmRef.current = false;
        })
        .catch(() => {
          draftPrewarmRef.current = false;
        });
    }
    if (draftIdentityRef.current !== effectiveMetabotId) {
      draftIdentityRef.current = effectiveMetabotId;
      void sessionTabBinding.prepareDraftIdentity(effectiveMetabotId)
        .catch(() => {
          draftIdentityRef.current = undefined;
        });
    }
  }, [currentSession, effectiveMetabotId]);
  const centerQuote = React.useContext(ActivityQuote);
  const quoteHeading = centerQuote?.text.split(/\r?\n/, 1)[0];
  useEffect(() => {
    if (!centerQuote || centerQuote.preview || !twinReady || !promptInputRef.current) return;
    const fragment = createQuotedSelection(centerQuote.text, 'other');
    if (!fragment) return;
    promptInputRef.current.addQuotedSelection({ ...fragment, previewText: quoteHeading });
    promptInputRef.current.focus();
    centerQuote.clear();
  }, [centerQuote, quoteHeading, twinReady]);

  // Pending model+effort for the session about to start from this panel. The
  // whole state being null = follow the selected bot's brain (its model and
  // effort); inside a pick, effort null is an EXPLICIT "Default" choice.
  const [pendingModelEffort, setPendingModelEffort] = useState<ComposerModelEffortPick | null>(
    loadPersistedPendingModelEffort,
  );
  // Live-session model+effort override (persisted via cowork:session:setModel
  // on SQLite, mirroring CoworkSessionDetail in BotWorks so restarts and
  // session switches restore the chosen model instead of reverting to the
  // bot's primary LLM).
  const [sessionModelOverride, setSessionModelOverride] = useState<{
    modelId: string | null;
    providerKey: string | null;
  } | null>(null);
  const [sessionEffortOverride, setSessionEffortOverride] = useState<string | null>(null);
  useEffect(() => {
    setSessionModelOverride(null);
    setSessionEffortOverride(null);
  }, [currentSession?.id]);
  // Chat experience mode is overridden in this surface (owner ruling
  // 2026-11-07): every session started here carries the per-session
  // assistantMode marker, so the panel resolves assistant-side for live
  // sessions through the shared gate (isAssistantModeOwnerChatSession —
  // mirrors the backend rule in src/main/libs/coworkRunner.ts) and for the
  // draft state through the projector draft identity. Legacy (pre-marker)
  // browser sessions keep the professional presentation. See
  // useChatExperienceMode for the cross-window reactivity contract.
  const chatExperienceMode = useChatExperienceMode();
  const isAssistantMode = isAssistantModeOwnerChatSession(chatExperienceMode, currentSession ?? PROJECTOR_DRAFT_SESSION_IDENTITY);

  // Slash commands for the '+' menu: browser sessions are regular cowork
  // sessions, so once one is live the full session command set applies; in
  // the draft state the menu simply hides the command item.
  const browserComposerCommands = useMemo(
    () => (currentSession
      ? buildSessionComposerCommands({ sessionId: currentSession.id, goal: currentSession.goal ?? null })
      : []),
    [currentSession],
  );

  const shouldAutoScrollRef = useRef(true);
  const pinningScrollRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const lastAutoScrollSessionIdRef = useRef<string | null>(null);
  const followedTailRef = useRef<string>();
  const scrollRevision = useRef(0);
  const isLoadingEarlierRef = useRef(false);
  // Remember the visible tail once per scroll away, never a copy of the text.
  const [reading, setReading] = useState<{ tailId: string; pastPage: boolean } | null>(null);
  const tailId = panelReadingTail(visibleMessages);
  // Keep pinListToBottom stable: changing the tail must not retrigger a sweep.
  const renderedTailRef = useRef(tailId);
  useLayoutEffect(() => { renderedTailRef.current = tailId; }, [tailId]);
  const hasNewReply = hasPanelReplyAfter(visibleMessages, reading?.tailId);
  const showScrollToBottom = reading?.pastPage || hasNewReply;

  const pinListToBottom = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    pinningScrollRef.current = true;
    list.scrollTop = list.scrollHeight;
    lastScrollTopRef.current = list.scrollTop;
    pinningScrollRef.current = false;
    shouldAutoScrollRef.current = true;
    followedTailRef.current = renderedTailRef.current;
    setReading(null);
  }, []);

  const [sweep, setSweep] = useState<StudioSweep | null>(null);
  const sweepIndex = studioSweepIndex(sweep, sessionId, visibleMessages);
  const sweepActive = sweepIndex > 0;

  React.useImperativeHandle(sweepRef, () => () => {
    scrollRevision.current++;
    setShowHistory(false);
    setSweep(createStudioSweep(sessionId, visibleMessages, isStreaming));
    promptInputRef.current?.focus();
  }, [sessionId, visibleMessages, isStreaming, setShowHistory]);

  useLayoutEffect(() => {
    if (!sweep) return;
    if (sweepActive) pinListToBottom();
    else setSweep(null);
  }, [sweep, sweepActive, pinListToBottom]);

  const autoScrollFollowSignal = useMemo(
    () => buildPanelAutoScrollFollowSignal(visibleMessages, isStreaming),
    [visibleMessages, isStreaming],
  );

  // An incoming delta and a layout resize must honor the same reading
  // position, including when the owner scrolls back after clearing the view.
  const followPanelUpdates = useCallback((sessionChanged = false) => {
    const viewport = listRef.current;
    if (!viewport) return;
    const shouldPin = shouldPinPanelToBottomOnUpdate({
      viewport,
      prevScrollTop: lastScrollTopRef.current,
      shouldAutoScroll: shouldAutoScrollRef.current,
      isLoadingEarlier: isLoadingEarlierRef.current,
      sessionChanged,
    });
    if (shouldPin) {
      pinListToBottom();
    }
  }, [pinListToBottom]);

  useLayoutEffect(() => {
    const nextSessionId = currentSession?.id ?? null;
    const sessionChanged = lastAutoScrollSessionIdRef.current !== nextSessionId;
    lastAutoScrollSessionIdRef.current = nextSessionId;
    if (sessionChanged) {
      scrollRevision.current++;
      lastScrollTopRef.current = 0;
      shouldAutoScrollRef.current = true;
      setReading(null);
    }
    followPanelUpdates(sessionChanged);
  }, [currentSession?.id, autoScrollFollowSignal, isStreaming, followPanelUpdates]);

  // Keep the bottom pinned whenever async content (images, markdown tables,
  // token cards) grows the transcript or the fixed bottom status row changes
  // the scroller's viewport height while streaming or tail-pinned.
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return undefined;
    const list = listRef.current;
    const content = listContentRef.current;
    if (!list && !content) return undefined;
    const observer = new ResizeObserver(() => followPanelUpdates());
    if (list) observer.observe(list);
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, [followPanelUpdates]);

  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);

  const handleLoadEarlierMessages = useCallback(async () => {
    if (isLoadingEarlier || !currentSession?.messageHistory?.hasMoreBefore) return;
    const scroller = listRef.current;
    const revision = scrollRevision.current;
    const prevScrollHeight = scroller?.scrollHeight ?? 0;
    const prevScrollTop = scroller?.scrollTop ?? 0;
    isLoadingEarlierRef.current = true;
    shouldAutoScrollRef.current = false;
    setIsLoadingEarlier(true);
    try {
      const count = await browserCoworkService.loadEarlierMessages();
      if (count > 0 && scroller) {
        window.requestAnimationFrame(() => {
          // A sweep, chat switch or explicit return supersedes this restore.
          if (revision !== scrollRevision.current) return;
          const addedHeight = scroller.scrollHeight - prevScrollHeight;
          pinningScrollRef.current = true;
          scroller.scrollTop = Math.max(0, prevScrollTop + addedHeight);
          lastScrollTopRef.current = scroller.scrollTop;
          pinningScrollRef.current = false;
        });
      }
    } finally {
      isLoadingEarlierRef.current = false;
      setIsLoadingEarlier(false);
    }
  }, [currentSession?.messageHistory?.hasMoreBefore, isLoadingEarlier]);

  // Scroll events alone cannot distinguish a focus jump from a wheel,
  // scrollbar drag, touch or keyboard navigation. Remember the last input
  // for the next scroll, expiring it if the gesture did not move the list.
  const returnInputAt = useRef(-Infinity);
  const markReturnInput = () => { returnInputAt.current = performance.now(); };
  const handleListScroll = useCallback(() => {
    if (pinningScrollRef.current) return;
    const scroller = listRef.current;
    if (!scroller) return;
    const returning = performance.now() - returnInputAt.current < 500;
    returnInputAt.current = -Infinity;
    const interaction = resolvePanelScrollInteraction({
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
      prevScrollTop: lastScrollTopRef.current,
      prevShouldAutoScroll: shouldAutoScrollRef.current,
      protectReading: isStreaming && !returning && !isLoadingEarlierRef.current,
    });
    if (interaction.nextScrollTop !== scroller.scrollTop) {
      scroller.scrollTop = interaction.nextScrollTop;
      return;
    }
    lastScrollTopRef.current = interaction.nextScrollTop;
    shouldAutoScrollRef.current = interaction.nextShouldAutoScroll;
    if (interaction.nextShouldAutoScroll) {
      followedTailRef.current = tailId;
      if (isLoadingEarlierRef.current) scrollRevision.current++;
    }
    // A reply may have rendered between the physical scroll and this event.
    const anchor = followedTailRef.current ?? tailId;
    const pastPage = interaction.nextShowScrollToBottom;
    setReading(previous => {
      if (interaction.nextShouldAutoScroll || !anchor) return null;
      if (previous?.pastPage === pastPage) return previous;
      return { tailId: previous?.tailId ?? anchor, pastPage };
    });
    if (interaction.distanceToBottom > 0 && scroller.scrollTop <= 96 && currentSession?.messageHistory?.hasMoreBefore && !isLoadingEarlier) {
      void handleLoadEarlierMessages();
    }
  }, [currentSession?.messageHistory?.hasMoreBefore, handleLoadEarlierMessages, isLoadingEarlier, tailId, isStreaming]);

  const handleScrollToBottomClick = useCallback(() => {
    scrollRevision.current++;
    pinListToBottom();
  }, [pinListToBottom]);

  const delegationSessionId = currentSession?.id ?? null;

  // Prefer the exact attempt. Older bridges can still open the worker session.
  const openProcess = React.useContext(OpenWorkerProcess);
  const handleOpenWorkerSession = useCallback(async (workerSessionId: string) => {
    try {
      await coworkService.loadSession(workerSessionId);
      onOpenBotHome?.();
    } catch {
      // A failed open leaves the row in place; nothing else to surface here.
    }
  }, [onOpenBotHome]);

  const handleSubmit = async (prompt: string, skillPrompt?: string) => {
    if (!currentSession && selectedMetabotId == null) return; // botless machines never start sessions here
    const requestReview = canRequestLocalAcceptance && localAcceptance;
    setLocalAcceptance(false);
    setShowHistory(false);
    handleScrollToBottomClick();
    const wasBrowserVisible = onRevealBrowser?.() === true;
    if (currentSession && !currentSession.id.startsWith('optimistic-browser-')) {
      void sessionTabBinding.revealSessionTab(currentSession.id, {
        preserveActiveInteractiveTab: wasBrowserVisible,
      });
    } else if (!currentSession) {
      void sessionTabBinding.prepareDraftTab(effectiveMetabotId, {
        preserveActiveInteractiveTab: wasBrowserVisible,
      });
    }
    const captureOutgoingPrompt = async () => {
      // A hidden browser keeps its selection cache for when the owner returns.
      if (!wasBrowserVisible) return prompt;
      // Element-picker capture (ABC v0.10.0): live marks first, then the
      // pre-navigation cache. First sends pass this preparation into start so
      // the optimistic bubble does not wait for the bridge read.
      const markedElementsBlock = await elementSelectionsStore.capturePromptBlock();
      return markedElementsBlock ? `${markedElementsBlock}\n\n${prompt}` : prompt;
    };
    const prepareReviewPrompt = async () => {
      const text = await captureOutgoingPrompt();
      return requestReview ? requestLocalAcceptance(text, language) : quoteLocalAcceptanceMarker(text);
    };
    // Pinned-skill snapshot, same contract as the home composer: the ids ride
    // the submitted turn (persisted main-side for the session, driving
    // per-skill env overrides), and the inlined `## Skill:` blocks embed into
    // the system prompt sent WITH that turn. Turns without pins never rewrite
    // the session's persisted prompt, and clearing the pins does not strip
    // blocks embedded by earlier turns. Steer turns carry no skills (the
    // composer already drops the prompt while streaming).
    const skillIds = isStreaming ? [] : [...activeSkillIds];
    const skills = skillIds.length > 0
      ? { prompt: skillPrompt, activeSkillIds: skillIds }
      : undefined;
    if (currentSession) {
      const outgoingPrompt = await prepareReviewPrompt();
      // The selection bridge can settle after the owner switches sessions.
      if (store.getState().browserCowork.currentSession?.id !== currentSession.id) return;
      await browserCoworkService.send(outgoingPrompt, skills);
    } else {
      // Only project/folder selections carry a concrete cwd; bot workspace
      // (and no selection) start in the default bot workspace chain. The
      // projectId binding matters even when cwd is empty: main-side it pins
      // the session to the project (its dir used as-is, no per-bot redirect).
      const startCwd = workspaceSelection
        && (workspaceSelection.kind === 'folder' || workspaceSelection.kind === 'project')
        && workspaceSelection.cwd.trim()
        ? workspaceSelection.cwd.trim()
        : undefined;
      const startProjectId = workspaceSelection?.kind === 'project' ? workspaceSelection.projectId : undefined;
      const started = await browserCoworkService.start(prompt, effectiveMetabotId, startCwd, {
        model: pendingModelEffort?.modelId ?? undefined,
        modelProvider: pendingModelEffort?.providerKey ?? undefined,
        effort: effortForSessionStart(pendingModelEffort),
      }, skills, startProjectId, prompt, prepareReviewPrompt);
      if (started) {
        setPendingModelEffort(null);
        savePersistedPendingModelEffort(null);
      }
    }
    if (skillIds.length > 0) {
      dispatch(clearActiveSkills());
    }
  };

  const handleOpenUri = useCallback((uri: string) => {
    window.dispatchEvent(new CustomEvent('botBrowser:openUri', { detail: { uri } }));
  }, []);

  // Studio panel only: local file links the bot produces open inside the
  // right-side Bot Browser tab instead of a system download/external app —
  // preview-metaapp for app folders and HTML pages, preview-file for every
  // other previewable document. Unpreviewable types return false so the
  // shared markdown link keeps its shell.openPath fallback.
  const handleOpenLocalFile = useCallback((filePath: string) => {
    const uri = buildLocalPreviewUri(filePath);
    if (!uri) return false;
    window.dispatchEvent(new CustomEvent('botBrowser:openUri', { detail: { uri, newTab: true } }));
    return true;
  }, []);

  // Attachment paths in the panel resolve exactly like the main transcript's:
  // against the session cwd, with sandbox guest paths mapped back to it. No
  // session cwd = no resolver — the splitter's own absolute-path fallback still
  // renders temp-file images, and nothing relative is guessed.
  const resolveLocalFilePath = useMemo<LocalFilePathResolver | undefined>(() => {
    const cwd = currentSession?.cwd?.trim();
    if (!cwd) return undefined;
    const executionMode = currentSession?.executionMode;
    return (href: string, text: string) => resolveLocalPathAgainstCwd(href, text, { cwd, executionMode });
  }, [currentSession?.cwd, currentSession?.executionMode]);

  // (message, index) rides Array.map. Stamp semantics (owner ruling
  // 2026-11-11 14:07, rework narrowing fix ②'s unify-all-bubbles scope): the
  // in-bubble stamp rides ONLY the last bubble of a consecutive assistant
  // group — user bubbles never carry one, and neither does a non-final row
  // inside a group. The assistant&&group-end expression therefore drives the
  // stamp label itself; it stays on showTimestamp verbatim too so the wiring
  // guards keep pinning the same parent formula.
  const openings = useMemo(() => isAssistantMode ? delegatedOpenings(messages) : null, [isAssistantMode, messages]);
  const renderMessage = (message: CoworkMessage, index: number) => {
    const bubble = (
      <PanelMessage
        key={message.id}
        message={message}
        onOpenUri={handleOpenUri}
        isAssistantMode={isAssistantMode}
        resolveLocalFilePath={resolveLocalFilePath}
        onOpenLocalFile={handleOpenLocalFile}
        // Same-day `HH:mm`, older days `MM-DD HH:mm` (computed at render,
        // local time) — inside the bubble's bottom-right corner, assistant
        // group-end rows only (owner ruling 2026-11-11 14:07). An empty or
        // withheld label means no stamp at all, so user rows and non-final
        // rows inside a group stay clean.
        timestampLabel={
          message.type === 'assistant' && isPanelMessageGroupEnd(visibleMessages, index)
            ? formatPanelMessageTimestamp(message.timestamp, Date.now())
            : undefined
        }
        showTimestamp={message.type === 'assistant' && isPanelMessageGroupEnd(visibleMessages, index)}
        // The real speaker for the pending card and sent-quote labels (pass
        // #5 ① + the inline label mapping).
        botName={chipMetabot?.name ?? null}
        currentReaction={panelReactions[message.id] ?? null}
        onContextMenu={handlePanelContextMenu}
        onToggleReaction={handleToggleReaction}
        // Continue rides ONLY the last visible row while the session is idle —
        // an older failure card or a streaming turn never offers it.
        showTurnFailureContinue={!isStreaming && index === visibleMessages.length - 1}
        onTurnFailureContinue={() => { void handleSubmit(i18nService.t('panelTurnFailureContinue')); }}
      />
    );
    if (!openings?.has(message.id) || panelReactions[message.id]) return bubble;
    return (
      <StudioOpeningRecap key={message.id} reading={lastAutoScrollSessionIdRef.current === sessionId && !shouldAutoScrollRef.current}
        label={i18nService.getLanguage() === 'zh' ? '开工说明' : 'Initial plan'}>
        {bubble}
      </StudioOpeningRecap>
    );
  };

  const workspaceLabel = workspaceSelection
    ? (workspaceSelection.kind === 'project'
        ? workspaceSelection.name
        : workspaceSelection.kind === 'folder'
          ? getCompactFolderName(workspaceSelection.cwd, 40)
          : i18nService.t('coworkBotWorkspace'))
    : '';
  const workspaceTooltip = workspaceSelection
    ? (workspaceSelection.kind === 'project'
        ? `${workspaceSelection.name} (${getCompactFolderName(workspaceSelection.cwd, 120)})`
        : workspaceSelection.kind === 'folder'
          ? getCompactFolderName(workspaceSelection.cwd, 120)
          : i18nService.t('coworkBotWorkspace'))
    : i18nService.t('coworkSelectFolderFirst');
  const selectedWorkspaceCwd = workspaceSelection
    && (workspaceSelection.kind === 'folder' || workspaceSelection.kind === 'project')
    ? workspaceSelection.cwd
    : '';

  const messageRows = visibleMessages.map(renderMessage);
  if (sweepActive) {
    // Keep the same keyed bubbles in one list. The absolute spacer extends
    // scrollable overflow by one chat viewport without occupying flow: new
    // replies use that space immediately, and repeated sweeps move one fold.
    messageRows.splice(sweepIndex, 0, (
      <div key="studio-sweep" data-slot="studio-sweep-boundary" className="relative h-0">
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-[100cqh]" />
        {sweepIndex === visibleMessages.length && (
          <button
            type="button"
            className="absolute left-1/2 top-2 inline-flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1 text-[11px] text-claude-textSecondary hover:bg-claude-surfaceHover dark:text-claude-darkTextSecondary dark:hover:bg-claude-darkSurfaceHover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-claude-accent/40"
            onClick={() => {
              setSweep(null);
              pinListToBottom();
            }}
          >
            <ChevronUpIcon aria-hidden="true" className="h-3.5 w-3.5" />
            {i18nService.t('studioShowPrevious')}
          </button>
        )}
      </div>
    ));
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div className="relative min-h-0 flex-1">
        <div
          style={sweepActive ? { containerType: 'size' } : undefined}
          onWheelCapture={event => { if (event.deltaY > 0) markReturnInput(); }}
          onPointerDownCapture={markReturnInput}
          onTouchMoveCapture={markReturnInput}
          onKeyDownCapture={event => {
            if (['End', 'PageDown', 'ArrowDown', ' '].includes(event.key)) markReturnInput();
          }}
          ref={listRef}
          onScroll={handleListScroll}
          className="studio-transcript h-full space-y-2.5 overflow-y-auto overflow-x-hidden px-1 pb-2"
        >
        <div ref={listContentRef} className={visibleMessages.length === 0 ? 'h-full' : 'space-y-2.5'}>
        {visibleMessages.length === 0 ? (
          needsBootstrap ? (
            // No bot at all on this machine: block the chat with bootstrap
            // guidance instead of the ordinary empty state. A blocked chat is
            // a real call to action, so it keeps a container — but a solid
            // hairline card, not the dashed "drop something here" frame the
            // aesthetic pass retired.
            <div
              data-slot="cowork-needs-bot"
              className="rounded-xl border dark:border-claude-darkBorder/80 border-claude-border/80 dark:bg-claude-darkSurface/50 bg-claude-surface/50 px-3.5 py-4 text-xs leading-5 dark:text-claude-darkTextSecondary text-claude-textSecondary"
            >
              <p>{i18nService.t('botInternetNeedsBot')}</p>
              <button
                type="button"
                onClick={onOpenBotHome}
                className="mt-3 inline-flex items-center rounded-[8px] px-2 py-1 -ml-1 text-xs font-medium dark:text-claude-accent text-claude-accent hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-claude-accent/40"
              >
                {i18nService.t('botInternetGoBotWorks')}
              </button>
            </div>
          ) : (
            // The draft bot picker is the welcome page's primary identity
            // control, directly beside the invitation and composer.
            <div
              data-slot="cowork-empty"
              data-welcome-state="compact"
              className="flex h-full min-h-[180px] flex-col items-center justify-center gap-2.5 px-6 text-center"
            >
              {currentSession ? (
                <CoworkSurfaceIdentityBadge
                  metabotId={currentSession.metabotId ?? null}
                  fallbackName={currentSession.metabotName ?? null}
                  fallbackAvatar={currentSession.metabotAvatar ?? null}
                />
              ) : chipMetabot ? (
                <div data-slot="cowork-draft-twin-identity" className="relative z-20 flex justify-center">
                  <CoworkSurfaceIdentityBadge
                    metabotId={chipMetabot.id}
                    fallbackName={chipMetabot.name ?? null}
                    fallbackAvatar={chipMetabot.avatar ?? null}
                  />
                </div>
              ) : null}
              <p className="text-base font-semibold tracking-tight dark:text-claude-darkText text-claude-text">
                {i18nService.t('botBrowserCoworkEmpty')}
              </p>
              <p className="max-w-[16rem] text-xs leading-5 dark:text-claude-darkTextSecondary text-claude-textSecondary">
                {i18nService.t(invitation.subtitle)}
              </p>
            </div>
          )
        ) : (
          <>
            {currentSession?.messageHistory?.hasMoreBefore ? (
              <div className="flex justify-center pt-1 pb-0.5">
                {isLoadingEarlier ? (
                  <span
                    data-slot="panel-load-earlier"
                    className="px-2.5 py-0.5 text-[11px] dark:text-claude-darkTextSecondary text-claude-textSecondary"
                  >
                    {i18nService.t('loading')}
                  </span>
                ) : (
                  <button
                    type="button"
                    data-slot="panel-load-earlier"
                    onClick={() => { void handleLoadEarlierMessages(); }}
                    className="px-2 py-0.5 text-[11px] opacity-60 hover:opacity-100 dark:text-claude-darkTextSecondary text-claude-textSecondary transition-opacity"
                  >
                    {i18nService.t('coworkTurnNavigatorLoadEarlier')}
                  </button>
                )}
              </div>
            ) : null}
            {messageRows}
          </>
        )}
        </div>
        </div>
        {showScrollToBottom && visibleMessages.length > 0 ? (
          <button
            type="button"
            data-slot="panel-scroll-to-bottom"
            onClick={handleScrollToBottomClick}
            title={i18nService.t('coworkScrollToBottom')}
            aria-label={hasNewReply
              ? [i18nService.t('studioNewMessages'), i18nService.t('coworkScrollToBottom')].join(' · ')
              : i18nService.t('coworkScrollToBottom')}
            className="absolute bottom-2 right-3 z-20 inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-full bg-claude-surface/95 text-claude-textSecondary ring-1 ring-inset ring-claude-border/60 transition-colors hover:bg-claude-surfaceHover hover:text-claude-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-claude-accent/50 dark:bg-claude-darkSurface/95 dark:text-claude-darkTextSecondary dark:ring-claude-darkBorder dark:hover:bg-claude-darkSurfaceHover dark:hover:text-claude-darkText"
          >
            {hasNewReply && <span className="pl-2.5 text-[11px]">{i18nService.t('studioNewMessages')}</span>}
            <ChevronDownIcon aria-hidden="true" className={hasNewReply ? 'mr-2 h-3 w-3' : 'h-3.5 w-3.5'} />
          </button>
        ) : null}
      </div>

      {/* Pinned bottom activity / delegation status row: mounted outside the
          transcript scroller so status text stays visible at the bottom even
          during long streaming turns or while reviewing earlier history. */}
      {trade ? (
        <OrderbookApprovalCard key={trade.requestId} permission={trade} />
      ) : isStreaming ? (
        <div data-slot="panel-bottom-status" className="shrink-0 pl-1 pr-2">
          {isAssistantMode ? (
            <AssistantActivityIndicator
              inline
              messages={messages}
              avatar={currentSession?.metabotAvatar ?? selectedMetabot?.avatar ?? null}
              sessionId={currentSession?.id ?? null}
              waitingForOwner={waitingForOwner}
            />
          ) : (
            <div className="flex items-center gap-1 px-1 py-1.5 text-[11px] dark:text-claude-darkTextSecondary text-claude-textSecondary">
              <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
              <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-current [animation-delay:150ms]" />
              <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-current [animation-delay:300ms]" />
            </div>
          )}
        </div>
      ) : null}
      {delegationSessionId ? (
        <div data-slot="panel-delegations" className="shrink-0 pl-1 pr-2 empty:hidden">
          <PanelDelegations
            key={delegationSessionId}
            sessionId={delegationSessionId}
            isAssistantMode={isAssistantMode}
            isStreaming={isStreaming}
            twinName={chipMetabot?.name ?? null}
            onOpenWorkerSession={openProcess ?? handleOpenWorkerSession}
          />
        </div>
      ) : null}

      {/* Keep the draft mounted while a trade temporarily takes the composer slot. */}
      <div className={trade ? 'hidden' : 'contents'}>
      {/* Live sessions keep their read-only identity in the header. The draft
          picker lives directly in the welcome page above. */}
      {identityAnchorEl && currentSession ? (
        createPortal(
          <CoworkSurfaceIdentityBadge
            metabotId={currentSession.metabotId ?? null}
            fallbackName={currentSession.metabotName ?? null}
            fallbackAvatar={currentSession.metabotAvatar ?? null}
          />,
          identityAnchorEl,
        )
      ) : null}

      {/* Local report review is a one-send choice, never a saved chat preference. */}
      <StudioComposerTools
        language={language}
        localAcceptance={canRequestLocalAcceptance ? localAcceptance : null}
        onToggle={() => setLocalAcceptance(value => !value)}
      >
          {/* Manual chapter close is gone from the composer (owner ruling
              2026-11-19): chapters close automatically at the turn-end
              evaluation (budget / task boundary), and a user-facing button
              read as a required chore. The IPC channel stays for the system
              path and the mobile contract. */}
          <ModelEffortPicker
            dropdownDirection="up"
            compact
            useFixedDropdown
            value={(() => {
              if (currentSession) {
                const sessionModelId = sessionModelOverride
                  ? sessionModelOverride.modelId
                  : (currentSession.model ?? null);
                const sessionModelProvider = sessionModelOverride
                  ? sessionModelOverride.providerKey
                  : (currentSession.modelProvider ?? null);
                const sessionUsesBrainModel = sessionModelId == null && Boolean(chipMetabot?.llm_id);
                return {
                  modelId: sessionModelId ?? chipMetabot?.llm_id ?? null,
                  providerKey: sessionUsesBrainModel
                    ? (chipMetabot?.llm_provider ?? null)
                    : sessionModelProvider,
                  effort: (() => {
                    if (sessionEffortOverride != null) return convertLegacyEffortLevel(sessionEffortOverride);
                    if (currentSession.effort) return convertLegacyEffortLevel(currentSession.effort);
                    if (isAssistantMode) return null;
                    return convertLegacyEffortLevel(chipMetabot?.llm_effort ?? null);
                  })(),
                };
              }
              return {
                modelId: pendingModelEffort?.modelId ?? selectedMetabot?.llm_id ?? null,
                providerKey: pendingModelEffort?.modelId == null
                  ? (selectedMetabot?.llm_provider ?? null)
                  : (pendingModelEffort?.providerKey ?? null),
                // An explicit pick sticks as chosen (null = Auto); only a
                // missing pick resolves the bot brain fallback. Assistant mode
                // displays the Auto rung for a missing pick: the session
                // resolves per turn (cerebellum auto when configured, else the
                // default chain).
                effort: effortDisplayForPick(pendingModelEffort, [selectedMetabot?.llm_effort ?? null], { assistantMode: isAssistantMode }),
              };
            })()}
            onChange={(value: ModelEffortValue) => {
              if (currentSession) {
                const nextEffortSentinel = value.effort ?? LLM_EFFORT_DEFAULT_SENTINEL;
                const nextProviderKey = value.providerKey ?? null;
                setSessionModelOverride({
                  modelId: value.modelId,
                  providerKey: nextProviderKey,
                });
                setSessionEffortOverride(nextEffortSentinel);
                if (currentSession.id.startsWith('optimistic-browser-')) {
                  return;
                }
                const targetSessionId = currentSession.id;
                void (async () => {
                  try {
                    await window.electron?.cowork?.setSessionModel?.({
                      sessionId: targetSessionId,
                      model: value.modelId,
                      modelProvider: nextProviderKey,
                      effort: nextEffortSentinel,
                    });
                    dispatch(updateBrowserSessionModel({
                      sessionId: targetSessionId,
                      model: value.modelId,
                      modelProvider: nextProviderKey,
                      effort: nextEffortSentinel,
                    }));
                  } catch (modelError) {
                    console.error('Failed to set Studio session model:', modelError);
                    setSessionModelOverride(null);
                    setSessionEffortOverride(null);
                  }
                })();
                return;
              }
              const nextPick: ComposerModelEffortPick = {
                modelId: value.modelId,
                providerKey: value.providerKey ?? null,
                effort: value.effort,
              };
              setPendingModelEffort(nextPick);
              savePersistedPendingModelEffort(nextPick);
            }}
          />
          <ActiveSkillBadge />
          <button
            ref={folderButtonRef}
            type="button"
            onClick={() => setShowFolderMenu((value) => !value)}
            className={studioChatActionClass(showFolderMenu)}
            aria-expanded={showFolderMenu}
            title={[i18nService.t('studioWorkspace'), workspaceTooltip].filter(Boolean).join(' · ')}
            aria-label={[i18nService.t('studioWorkspace'), workspaceLabel].filter(Boolean).join(' · ')}
          >
            <StudioFolderIcon />
          </button>
          <FolderSelectorPopover
            isOpen={showFolderMenu}
            onClose={() => setShowFolderMenu(false)}
            onSelectFolder={(folderPath) => {
              setWorkspaceSelection({ kind: 'folder', cwd: folderPath });
              setShowFolderMenu(false);
            }}
            onSelectProject={(project) => {
              setWorkspaceSelection({
                kind: 'project',
                projectId: project.id,
                name: project.name,
                cwd: project.sourceDir?.trim() || '',
              });
            }}
            onOpenNewProject={onOpenNewProject}
            onSelectBotWorkspace={() => setWorkspaceSelection({ kind: 'botWorkspace' })}
            anchorRef={folderButtonRef as React.RefObject<HTMLElement>}
            currentFolder={selectedWorkspaceCwd}
          />
      </StudioComposerTools>

      {centerQuote?.preview && <div className="mx-3 mb-3 flex items-center gap-2 rounded-xl border border-claude-border p-3 text-xs dark:border-claude-darkBorder">
        <span className="min-w-0 flex-1 truncate" title={centerQuote.preview}>{centerQuote.preview}</span>
        <button type="button" className="rounded-lg bg-[#ffdd55] px-2 py-1.5 font-medium text-slate-950" onClick={centerQuote.insert}>
          {i18nService.getLanguage() === 'zh' ? '引用到 Studio' : 'Quote in Studio'}
        </button>
        <button type="button" className="px-1" aria-label={i18nService.getLanguage() === 'zh' ? '关闭' : 'Close'} onClick={centerQuote.clear}>×</button>
      </div>}
      {centerQuote && !centerQuote.preview && !twinReady && <div className="mx-3 mb-3 rounded-xl border border-claude-border p-3 text-xs dark:border-claude-darkBorder">
        <p className="mb-2 font-semibold">{i18nService.getLanguage() === 'zh' ? '待引用 · 请先进入 Twin 会话' : 'Pending quote · Open a Twin conversation'}</p>
        <p className="max-h-40 select-text overflow-auto whitespace-pre-wrap break-words">{quoteHeading}</p>
        <button type="button" className="mt-2 underline" onClick={centerQuote.clear}>{i18nService.getLanguage() === 'zh' ? '取消引用' : 'Cancel quote'}</button>
      </div>}
      {needsBootstrap ? null : (
        <CoworkPromptInput
          ref={promptInputRef}
          onSubmit={handleSubmit}
          onStop={() => void browserCoworkService.stop()}
          isStreaming={isStreaming}
          placeholder={i18nService.t(invitation.placeholder)}
          size="normal"
          scopeKey="botBrowser"
          showFolderSelector={false}
          showModelSelector={false}
          onManageSkills={() => onShowSkills?.()}
          commands={browserComposerCommands}
          // Scope the skills picker to the session's bot (live session wins,
          // draft follows the picker) so pins stay inside that bot's view.
          sessionMetabotId={currentSession?.metabotId ?? effectiveMetabotId}
          // The pending reply card names the real speaker (pass #5 ①): the
          // session bot's own name — 「回复 Monday」 instead of 「回复 Bot」.
          botName={chipMetabot?.name ?? null}
        />
      )}

      </div>

      {showHistory ? (
        <CoworkHistoryPanel
          key={chipMetabot?.id ?? 'no-twin'}
          twin={twinReady ? chipMetabot : null}
          latestId={isStreaming ? undefined : visibleMessages[visibleMessages.length - 1]?.id}
          onQuote={(message) => {
            // Quote the visible text only. An old task or decision must not
            // bring a hidden routing marker into today's conversation.
            const quote = createQuotedSelection(message.content, message.type);
            if (!quote || !promptInputRef.current || !twinReady) return;
            promptInputRef.current.addQuotedSelection(quote);
            setShowHistory(false);
            promptInputRef.current.focus();
          }}
          onClose={() => setShowHistory(false)}
        />
      ) : null}

      {contextMenu ? (
        // Bubble context menu — mounted only while open (no persistent
        // furniture). Placement was viewport-flipped at open time; the three
        // close channels live in the effect above.
        <PanelMessageContextMenu
          ref={panelMenuRef}
          x={contextMenu.x}
          y={contextMenu.y}
          currentReaction={panelReactions[contextMenu.message.id] ?? null}
          selectionActive={Boolean(contextMenu.selectedText)}
          onReact={handleMenuReact}
          onQuoteReply={handleMenuQuoteReply}
          onCopyText={handleMenuCopyText}
          onDismiss={() => setContextMenu(null)}
        />
      ) : null}
    </div>
  );
};

export default BotBrowserCoworkPanel;
