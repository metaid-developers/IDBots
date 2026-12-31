import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Bars3Icon, PlusIcon, PaperClipIcon, FaceSmileIcon, StopIcon, EllipsisHorizontalIcon, MagnifyingGlassIcon, PencilSquareIcon, TrashIcon, XMarkIcon, ArrowDownIcon } from '@heroicons/react/24/outline';
import MarkdownContent from '@/components/MarkdownContent';
import {
  hasStandaloneTokenCardSegment,
  splitTokenCardMessageSegments,
  type TokenCardMessageSegment,
} from '@/components/chat/tokenCardSyntax';
import { MobileMediaCard, MediaCardStreamingPlaceholder } from '../components/media/MobileMediaCard';
import { hasMediaCardSegment, splitMediaCardSegments } from '../chat/mediaCardSegments';
import CoworkPermissionPanel from '@/components/cowork/CoworkPermissionPanel';
import { isOrderbookApproval } from '@/components/cowork/orderbookApproval';
import { OrderbookApprovalCardView } from '@/components/cowork/OrderbookApprovalCardView';
import { AssistantActivityIndicator } from '@/components/cowork/AssistantActivityIndicator';
import { composerPrefillConflict } from '@/components/cowork/coworkComposerPrefill';
import { coworkAttachmentAdmission } from '@/components/cowork/coworkComposerAttachments';
import ChatComposerAttachments from '../components/ChatComposerAttachments';
import { rememberRecentEmoji } from '../components/emojiRecents';

const TokenSuiteSegmentCard = lazy(() => import('@/components/chat/TokenSuiteSegmentCard'));
const MobileArtifactPreview = lazy(() => import('../components/MobileArtifactPreview'));
const EmojiPickerPanel = lazy(() =>
  import('../components/EmojiPickerPanel').then((mod) => ({ default: mod.EmojiPickerPanel })),
);
import { insertEmojiAtCaret } from '../chat/emojiTextInsert';
import { isNearBottom } from '../chat/autoScroll';
import {
  computePrependScrollTop,
  createInitialMessageWindow,
  expandMessageWindow,
  resolveMessageWindow,
  shouldAutoExpandOlderWindow,
  type MessageWindowState,
} from '../chat/messageWindow';
import { useSmoothStreamingText } from '../chat/smoothStreaming';
import { mapWechatBracketCodesForDisplay } from '../chat/wechatEmojiDisplay';
import TwemojiText from '@/components/chat/TwemojiText';
import { mobileI18n, t } from '../../i18n';
import { i18nService } from '@/services/i18n';
import type { CoworkSessionSummary, MockMetabot } from '../../bridge/types';
import type { useChat } from '../hooks/useChat';
import { formatDiagnosticCopy, type ChatMessageView } from '../chatProjection';
import { copyTextToClipboard } from '../../login/inAppBrowser';
import { useKeyboardInset } from '../hooks/useKeyboardInset';
import { useNativeBackHandler } from '../hooks/useNativeBackHandler';
import { getNativeAdapter } from '../../native/nativeAdapter';
import { BottomSheet } from '../components/BottomSheet';
import { BotAvatar } from '../components/BotAvatar';
import { filterSessionsByTitle, groupSessionsByDay, resolveSessionBot } from '../sessionList';
import { sortBotsForList } from '../botList';
import { useVoiceInput } from '../voice/useVoiceInput';
import { VoiceButton, VoiceErrorBanner } from '../voice/VoiceButton';
import { sendVoiceMessage, type HoldCancelReason } from '../voice/holdToSend';
import { artifactBrowserUri } from '../artifacts';
import { dismissErrorMessage, filterDismissedErrorMessages } from '../dismissedErrors';
import { NotificationBell } from '../components/NotificationBell';
import {
  isMeExpiredInviteTrial,
  meTrialDaysUntilHibernation,
  useMeStore,
} from '../me/mePointsStore';

type Chat = ReturnType<typeof useChat>;

const GROUP_LABEL_KEYS = {
  today: 'mobile.chat.group.today',
  yesterday: 'mobile.chat.group.yesterday',
  earlier: 'mobile.chat.group.earlier',
} as const;

function KeyboardIcon(props: { className?: string; 'aria-hidden'?: boolean }): JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={props.className}
      aria-hidden={props['aria-hidden']}
    >
      <rect x="2.75" y="5.25" width="18.5" height="13.5" rx="2" />
      <path d="M6 9h.01M9 9h.01M12 9h.01M15 9h.01M18 9h.01M6 12h.01M9 12h.01M12 12h.01M15 12h.01M18 12h.01M7.5 15h9" />
    </svg>
  );
}

/**
 * Chat drawer (UE rework 2026-10-29, A4; search/rename/delete 2026-11-02).
 *
 * Rows keep their day-grouped, tap-to-open behavior unchanged. New affordances:
 *   - a title search (sync filter — the session list is a small client-side
 *     summary array, so per-keystroke filtering is cheap by construction);
 *   - a per-row "…" actions button opening a bottom sheet with Rename/Delete;
 *   - Delete is gated behind its own confirm sheet and calls the ARCHIVE
 *     channel (cowork.archiveSession): the allowlist has no hard-delete
 *     session channel by design (desktop cowork.ts: "Hard delete is
 *     intentionally not exposed to users"), so the row leaves the list while
 *     the record survives — restorable via the desktop Archived Chats UI.
 * Closing the drawer resets the search query and any open sub-sheet.
 */
export function SessionDrawer(props: { chat: Chat; bots: MockMetabot[]; open: boolean; onPickBot: () => void; onClose: () => void }): JSX.Element | null {
  const { chat, bots } = props;
  const [searchQuery, setSearchQuery] = useState('');
  const [actionsFor, setActionsFor] = useState<{ id: string; title: string } | null>(null);
  const [renameFor, setRenameFor] = useState<{ id: string; title: string } | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [deleteFor, setDeleteFor] = useState<{ id: string; title: string } | null>(null);
  // CM5: archived restore, lazy-expand.
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [archivedSessions, setArchivedSessions] = useState<CoworkSessionSummary[] | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const loadArchived = useCallback(async (): Promise<void> => {
    const rows = await chat.listArchivedSessions();
    setArchivedSessions(rows);
  }, [chat]);
  useEffect(() => {
    if (archivedOpen && archivedSessions === null) void loadArchived();
  }, [archivedOpen, archivedSessions, loadArchived]);
  const restoreArchived = async (id: string): Promise<void> => {
    setRestoringId(id);
    const ok = await chat.unarchiveSession(id);
    setRestoringId(null);
    if (ok) {
      setArchivedSessions((rows) => rows?.filter((row) => row.id !== id) ?? null);
    }
  };
  useNativeBackHandler(() => {
    props.onClose();
    return true;
  }, props.open, 100);
  // Reset transient drawer state on close so reopening starts clean (no
  // stale search text, no orphaned sheets).
  useEffect(() => {
    if (props.open) return;
    setSearchQuery('');
    setActionsFor(null);
    setRenameFor(null);
    setRenameDraft('');
    setDeleteFor(null);
    setArchivedOpen(false);
    setArchivedSessions(null);
    setRestoringId(null);
  }, [props.open]);
  if (!props.open) return null;
  const visibleSessions = filterSessionsByTitle(chat.sessions, searchQuery);
  const groups = groupSessionsByDay(visibleSessions);
  const trimmedQuery = searchQuery.trim();
  const submitRename = async (): Promise<void> => {
    if (!renameFor) return;
    const ok = await chat.renameSession(renameFor.id, renameDraft);
    if (ok) setRenameFor(null);
  };
  const confirmDelete = async (): Promise<void> => {
    if (!deleteFor) return;
    const ok = await chat.archiveSession(deleteFor.id);
    if (ok) setDeleteFor(null);
  };
  return (
    <div className="fixed inset-0 z-30">
      <button type="button" aria-label={t('mobile.common.close')} className="twin-sheet-backdrop absolute inset-0" onClick={props.onClose} tabIndex={-1} />
      <div className="twin-drawer absolute bottom-0 left-0 top-0 flex w-[85%] max-w-[320px] flex-col">
        <div className="flex items-center justify-between border-b border-[var(--border-color)] px-4 py-3">
          <h2 className="twin-title-small">{t('mobile.chat.drawerTitle')}</h2>
          <button
            type="button"
            onClick={() => {
              props.onPickBot();
            }}
            data-testid="session-new-chat"
            className="twin-button twin-button-ghost"
          >
            <PlusIcon className="h-4 w-4" aria-hidden />
            {t('mobile.chat.newChat')}
          </button>
        </div>
        <div className="border-b border-[var(--border-color)] px-4 py-2">
          <div className="twin-input flex items-center gap-2">
            <MagnifyingGlassIcon className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" aria-hidden />
            <input
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={t('mobile.chat.searchSessions')}
              aria-label={t('mobile.chat.searchSessions')}
              data-testid="session-search-input"
              className="min-w-0 flex-1 bg-transparent text-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-secondary)]"
            />
            {searchQuery !== '' ? (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label={t('mobile.chat.searchClear')}
                data-testid="session-search-clear"
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] active:text-[var(--text-primary)]"
              >
                <XMarkIcon className="h-4 w-4" aria-hidden />
              </button>
            ) : null}
          </div>
        </div>
        {chat.listArchivedSessions ? (
          <div className="border-b border-[var(--border-color)] px-4 py-2">
            <button
              type="button"
              onClick={() => setArchivedOpen((open) => !open)}
              aria-expanded={archivedOpen}
              data-testid="session-archived-toggle"
              className="flex min-h-[44px] w-full items-center justify-between text-sm text-[var(--text-secondary)] active:text-[var(--text-primary)]"
            >
              {t('mobile.chat.archivedToggle')}
              <span className="text-xs">
                {archivedSessions !== null && archivedSessions.length > 0
                  ? String(archivedSessions.length)
                  : archivedOpen
                    ? ''
                    : '›'}
              </span>
            </button>
            {archivedOpen ? (
              <div data-testid="session-archived-list">
                {archivedSessions === null ? (
                  <p className="py-2 text-xs text-[var(--text-secondary)]">{t('mobile.common.loading')}</p>
                ) : archivedSessions.length === 0 ? (
                  <p className="py-2 text-xs text-[var(--text-secondary)]">{t('mobile.chat.archivedEmpty')}</p>
                ) : (
                  archivedSessions.map((session) => (
                    <div
                      key={session.id}
                      className="flex items-center gap-2 border-b border-[var(--border-color)] py-1 last:border-b-0"
                    >
                      <span className="min-w-0 flex-1 truncate text-sm text-[var(--text-secondary)]">
                        {session.title}
                      </span>
                      <button
                        type="button"
                        disabled={restoringId === session.id}
                        onClick={() => {
                          void restoreArchived(session.id);
                        }}
                        data-testid={`session-restore-${session.id}`}
                        className="min-h-[36px] shrink-0 rounded-lg border border-[var(--border-color)] px-3 text-xs text-[var(--text-primary)] active:bg-[var(--bg-hover)] disabled:opacity-40"
                      >
                        {t('mobile.chat.archivedRestore')}
                      </button>
                    </div>
                  ))
                )}
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="flex-1 overflow-y-auto" data-testid="session-drawer-list">
          {groups.length === 0 ? (
            <p
              className="px-4 py-6 text-sm text-[var(--text-secondary)]"
              data-testid={trimmedQuery !== '' ? 'session-search-empty' : undefined}
            >
              {trimmedQuery !== '' ? t('mobile.chat.searchEmpty') : t('mobile.chat.drawerEmpty')}
            </p>
          ) : (
            groups.map((group) => (
              <section key={group.key}>
                <p
                  className="twin-section-label sticky top-0 bg-[var(--bg-panel)]"
                  data-testid={`session-group-${group.key}`}
                >
                  {t(GROUP_LABEL_KEYS[group.key])}
                </p>
                {group.sessions.map((session) => {
                  const bot = resolveSessionBot(chat.sessions, session.id, null, bots);
                  return (
                    <div
                      key={session.id}
                      className={`flex items-stretch border-b border-[var(--border-color)] ${
                        session.id === chat.sessionId ? 'bg-[var(--bg-hover)]' : ''
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          void chat.openSession(session.id);
                          props.onClose();
                        }}
                        className="twin-list-row min-w-0 flex-1"
                      >
                        <BotAvatar name={bot.name} avatar={bot.avatar} size={32} testId={`session-bot-avatar-${session.id}`} />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-2">
                            {session.status === 'running' ? <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--color-primary)]" aria-hidden /> : null}
                            <span className="truncate text-[var(--text-primary)]">{session.title}</span>
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setActionsFor({ id: session.id, title: session.title })}
                        aria-label={t('mobile.chat.sessionActions')}
                        data-testid={`session-actions-${session.id}`}
                        className="twin-icon-button shrink-0"
                      >
                        <EllipsisHorizontalIcon className="h-5 w-5" aria-hidden />
                      </button>
                    </div>
                  );
                })}
              </section>
            ))
          )}
        </div>
      </div>
      {actionsFor ? (
        <BottomSheet title={t('mobile.chat.sessionActionsTitle')} onClose={() => setActionsFor(null)}>
          <div className="flex flex-col" data-testid="session-action-menu">
            <button
              type="button"
              data-testid="session-action-rename"
              onClick={() => {
                setRenameFor(actionsFor);
                setRenameDraft(actionsFor.title);
                setActionsFor(null);
              }}
              className="flex min-h-[52px] items-center gap-3 border-b border-[var(--border-color)] px-1 py-2 text-left text-[15px] text-[var(--text-primary)] active:bg-[var(--bg-hover)]"
            >
              <PencilSquareIcon className="h-5 w-5 text-[var(--text-secondary)]" aria-hidden />
              {t('mobile.chat.rename')}
            </button>
            <button
              type="button"
              data-testid="session-action-delete"
              onClick={() => {
                setDeleteFor(actionsFor);
                setActionsFor(null);
              }}
              className="flex min-h-[52px] items-center gap-3 px-1 py-2 text-left text-[15px] text-red-600 active:bg-[var(--bg-hover)]"
            >
              <TrashIcon className="h-5 w-5" aria-hidden />
              {t('mobile.chat.delete')}
            </button>
          </div>
        </BottomSheet>
      ) : null}
      {renameFor ? (
        <BottomSheet title={t('mobile.chat.renameTitle')} onClose={() => setRenameFor(null)}>
          <input
            type="text"
            value={renameDraft}
            onChange={(event) => setRenameDraft(event.target.value)}
            placeholder={t('mobile.chat.renamePlaceholder')}
            aria-label={t('mobile.chat.renamePlaceholder')}
            data-testid="session-rename-input"
            className="min-h-[44px] w-full rounded-xl border border-[var(--border-color)] bg-[var(--bg-main)] px-3 py-2.5 text-[15px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-secondary)]"
          />
          <div className="mt-3 flex justify-end gap-2">
            <button
              type="button"
              data-testid="session-rename-cancel"
              onClick={() => setRenameFor(null)}
              className="flex min-h-[44px] items-center rounded-xl border border-[var(--border-color)] px-4 text-sm text-[var(--text-primary)] active:bg-[var(--bg-hover)]"
            >
              {t('mobile.common.cancel')}
            </button>
            <button
              type="button"
              data-testid="session-rename-confirm"
              disabled={renameDraft.trim() === ''}
              onClick={() => {
                void submitRename();
              }}
              className="flex min-h-[44px] items-center rounded-xl bg-[var(--color-primary)] px-4 text-sm text-black active:opacity-80 disabled:opacity-40"
            >
              {t('mobile.chat.renameSave')}
            </button>
          </div>
        </BottomSheet>
      ) : null}
      {deleteFor ? (
        <BottomSheet title={t('mobile.chat.deleteTitle')} onClose={() => setDeleteFor(null)}>
          <p data-testid="session-delete-body" className="text-sm leading-relaxed text-[var(--text-secondary)]">
            {t('mobile.chat.deleteBody')}
          </p>
          <div className="mt-3 flex justify-end gap-2">
            <button
              type="button"
              data-testid="session-delete-cancel"
              onClick={() => setDeleteFor(null)}
              className="flex min-h-[44px] items-center rounded-xl border border-[var(--border-color)] px-4 text-sm text-[var(--text-primary)] active:bg-[var(--bg-hover)]"
            >
              {t('mobile.common.cancel')}
            </button>
            <button
              type="button"
              data-testid="session-delete-confirm"
              onClick={() => {
                void confirmDelete();
              }}
              className="flex min-h-[44px] items-center rounded-xl bg-red-100 px-4 text-sm text-red-700 active:bg-red-200"
            >
              {t('mobile.chat.deleteConfirm')}
            </button>
          </div>
        </BottomSheet>
      ) : null}
    </div>
  );
}

/**
 * New-chat Bot picker (UE rework 2026-10-29, A3): a conversation is started
 * FOR a specific MetaBot, so the picker is the only place a Bot is chosen —
 * aligned with the desktop "start a conversation" flow. Rows carry the Bot
 * avatar; the Twin ranks first (shared sortBotsForList order).
 */
function BotPickerSheet(props: { chat: Chat; bots: MockMetabot[]; open: boolean; onClose: () => void }): JSX.Element | null {
  const { chat } = props;
  if (!props.open) return null;
  const sorted = sortBotsForList(props.bots);
  return (
    <BottomSheet title={t('mobile.chat.pickBotTitle')} onClose={props.onClose}>
      <p className="text-xs text-[var(--text-secondary)]">{t('mobile.chat.pickBotHint')}</p>
      <div className="mt-2 flex flex-col" data-testid="bot-picker-list">
        {sorted.map((bot) => (
          <button
            key={bot.id}
            type="button"
            data-testid={`bot-picker-option-${bot.id}`}
            onClick={() => {
              chat.setMetabotId(bot.id);
              chat.newChat();
              props.onClose();
            }}
            className="flex min-h-[56px] items-center gap-3 border-b border-[var(--border-color)] px-1 py-2 text-left last:border-b-0 active:bg-[var(--bg-hover)]"
          >
            <BotAvatar name={bot.name} avatar={bot.avatar} testId={`bot-picker-avatar-${bot.id}`} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[15px] text-[var(--text-primary)]">{bot.name}</span>
              {bot.role ? <span className="block truncate text-xs text-[var(--text-secondary)]">{bot.role}</span> : null}
            </span>
            {bot.metabot_type === 'twin' ? (
              <span className="shrink-0 text-xs text-[var(--color-primary)]">{t('mobile.me.botType.twin')}</span>
            ) : null}
          </button>
        ))}
      </div>
    </BottomSheet>
  );
}

function PermissionSheet({ chat }: { chat: Chat }): JSX.Element | null {
  const permission = chat.permission;
  if (!permission) return null;
  if (isOrderbookApproval(permission.request)) {
    return (
      <BottomSheet title={t('mobile.chat.permissionTitle')} onClose={chat.dismissPermission}>
        <OrderbookApprovalCardView
          permission={permission.request}
          onRespond={async (_requestId, result) => {
            const res = await chat.respondPermission(result);
            return res.status !== 'failed';
          }}
        />
      </BottomSheet>
    );
  }
  return (
    <BottomSheet title={t('mobile.chat.permissionTitle')} onClose={chat.dismissPermission}>
      <CoworkPermissionPanel
        permission={permission.request}
        responding={permission.responding}
        onRespond={(result) => {
          void chat.respondPermission(result);
        }}
      />
    </BottomSheet>
  );
}

function ToolCallList({ chat }: { chat: Chat }): JSX.Element | null {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  if (chat.toolCalls.length === 0) return null;
  return (
    <div className="border-t border-[var(--border-color)] px-4 py-2" data-testid="tool-call-list">
      {chat.toolCalls.map((call) => {
        const expanded = expandedId === call.requestId;
        return (
          <div key={call.requestId} className="py-1">
            <button
              type="button"
              onClick={() => setExpandedId(expanded ? null : call.requestId)}
              className="flex min-h-[44px] w-full items-center justify-between gap-2 text-left text-xs text-[var(--text-secondary)] active:text-[var(--text-primary)]"
            >
              <span className="truncate">{t('mobile.chat.toolCallSummary', { name: call.toolName })}</span>
              <span aria-hidden>{expanded ? '▾' : '▸'}</span>
            </button>
            {expanded ? (
              <div className="mb-1 rounded-lg bg-[var(--bg-main)] p-2">
                <p className="mb-1 text-[11px] font-medium uppercase text-[var(--text-secondary)]">
                  {t('mobile.chat.toolCallInputTitle')}
                </p>
                <pre className="overflow-x-auto text-[11px] text-[var(--text-secondary)]">
                  {JSON.stringify(call.input, null, 2)}
                </pre>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function messageText(message: ChatMessageView): string {
  return message.diagnostic ? t(`mobile.chat.diagnostic.${message.diagnostic}`) : message.text;
}

/**
 * "Copy diagnostics" for a turnFailed bubble: puts timestamp, session id (when
 * known), the diagnostic kind and the FULL raw error text on the clipboard so
 * the owner can paste a self-describing report. When the clipboard is
 * unavailable (insecure context / webview) the button says so and the reason
 * line stays selectable — long-press to copy manually.
 */
function DiagnosticCopyButton({ message, sessionId }: { message: ChatMessageView; sessionId: string | null }): JSX.Element {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);
  const copy = async (): Promise<void> => {
    const copied = await copyTextToClipboard(formatDiagnosticCopy(message, sessionId));
    setCopyState(copied ? 'copied' : 'failed');
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopyState('idle'), 1600);
  };
  const labelKey = copyState === 'idle'
    ? 'mobile.chat.diagnostic.copy'
    : copyState === 'copied'
      ? 'mobile.chat.diagnostic.copied'
      : 'mobile.chat.diagnostic.copyFailed';
  return (
    <button
      type="button"
      data-testid="chat-diagnostic-copy"
      onClick={() => void copy()}
      className="mt-1 min-h-[36px] select-none text-[11px] font-normal underline opacity-80 active:opacity-100"
    >
      {t(labelKey)}
    </button>
  );
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

interface MessageRowProps {
  message: ChatMessageView;
  sessionId: string | null;
  onOpenFile: (filePath: string) => boolean;
  onOpenUri?: (uri: string) => void;
  onDismissError: (id: string) => void;
  onStreamingAdvance?: () => void;
}

function areMessageRowsEqual(prev: MessageRowProps, next: MessageRowProps): boolean {
  return (
    prev.message.id === next.message.id
    && prev.message.role === next.message.role
    && prev.message.text === next.message.text
    && prev.message.streaming === next.message.streaming
    && prev.message.diagnostic === next.message.diagnostic
    && prev.message.diagnosticReason === next.message.diagnosticReason
    && prev.sessionId === next.sessionId
    && prev.onOpenFile === next.onOpenFile
    && prev.onOpenUri === next.onOpenUri
    && prev.onDismissError === next.onDismissError
    && prev.onStreamingAdvance === next.onStreamingAdvance
  );
}

function AssistantMessageRow({ message, onOpenFile, onOpenUri, onStreamingAdvance }: {
  message: ChatMessageView;
  onOpenFile: (filePath: string) => boolean;
  onOpenUri?: (uri: string) => void;
  onStreamingAdvance?: () => void;
}): JSX.Element {
  const displayedText = useSmoothStreamingText(message.text, message.streaming, message.id);
  useIsomorphicLayoutEffect(() => {
    if (message.streaming) {
      onStreamingAdvance?.();
    }
  }, [displayedText, message.streaming, onStreamingAdvance]);
  const mediaSegments = splitMediaCardSegments(displayedText, {
    isStreaming: Boolean(message.streaming),
  });
  if (hasMediaCardSegment(mediaSegments)) {
    // Media fences split FIRST; each markdown chunk then goes through the
    // token-card splitting so text bubbles, token cards and media bubbles
    // interleave in order.
    type Unit =
      | { unit: 'markdown'; content: string }
      | { unit: 'token'; seg: Exclude<TokenCardMessageSegment, { kind: 'markdown' }> }
      | { unit: 'media'; seg: Extract<(typeof mediaSegments)[number], { kind: 'media' }> }
      | { unit: 'media-streaming' };
    const units: Unit[] = [];
    for (const mediaSeg of mediaSegments) {
      if (mediaSeg.kind === 'media') {
        units.push({ unit: 'media', seg: mediaSeg });
      } else if (mediaSeg.kind === 'media-streaming') {
        units.push({ unit: 'media-streaming' });
      } else {
        for (const tokenSeg of splitTokenCardMessageSegments(mediaSeg.content, { isStreaming: Boolean(message.streaming) })) {
          if (tokenSeg.kind === 'markdown') units.push({ unit: 'markdown', content: tokenSeg.content });
          else units.push({ unit: 'token', seg: tokenSeg });
        }
      }
    }
    let lastMarkdownIdx = -1;
    units.forEach((entry, idx) => {
      if (entry.unit === 'markdown') lastMarkdownIdx = idx;
    });
    return (
      <div className="flex flex-col items-start gap-2">
        {units.map((entry, unitIdx) => {
          if (entry.unit === 'media') {
            return (
              <div key={`mm-${unitIdx}`} className="twin-message flex w-full justify-start" data-standalone-media-bubble="true">
                <MobileMediaCard data={entry.seg.data} />
              </div>
            );
          }
          if (entry.unit === 'media-streaming') {
            return (
              <div key={`mms-${unitIdx}`} className="twin-message flex w-full justify-start" data-standalone-media-bubble="true">
                <MediaCardStreamingPlaceholder />
              </div>
            );
          }
          if (entry.unit === 'token') {
            return (
              <div
                key={`ts-${entry.seg.kind}-${unitIdx}`}
                data-standalone-token-bubble="true"
                data-standalone-card-kind={entry.seg.kind}
                className={
                  entry.seg.kind === 'nft-card-group'
                    ? 'twin-message flex w-full max-w-full justify-start'
                    : 'twin-message flex w-full max-w-[364px] justify-start'
                }
              >
                <Suspense fallback={null}>
                  <TokenSuiteSegmentCard segment={entry.seg} />
                </Suspense>
              </div>
            );
          }
          const cursorHere = Boolean(message.streaming) && unitIdx === lastMarkdownIdx;
          return (
            <div key={`md-${unitIdx}`} className="twin-message flex justify-start">
              <div className="twin-message-assistant">
                <MarkdownContent
                  content={mapWechatBracketCodesForDisplay(entry.content)}
                  chatExperienceMode="assistant"
                  compact
                  isStreaming={cursorHere}
                  onOpenLocalFile={onOpenFile}
                  onOpenBotBrowserUri={onOpenUri}
                  emojiImages
                />
                {cursorHere ? (
                  <span
                    className="mt-1 inline-block h-4 w-2 animate-pulse bg-[var(--color-primary)]"
                    aria-hidden
                  />
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    );
  }
  const tokenSegments = splitTokenCardMessageSegments(displayedText, {
    isStreaming: Boolean(message.streaming),
  });
  if (hasStandaloneTokenCardSegment(tokenSegments)) {
    return (
      <div className="flex flex-col items-start gap-2">
        {tokenSegments.map((seg, segIdx) => {
          const isLastSeg = segIdx === tokenSegments.length - 1;
          if (seg.kind !== 'markdown') {
            return (
              <div
                key={`ts-${seg.kind}-${segIdx}`}
                data-standalone-token-bubble="true"
                data-standalone-card-kind={seg.kind}
                className={
                  seg.kind === 'nft-card-group'
                    ? 'twin-message flex w-full max-w-full justify-start'
                    : 'twin-message flex w-full max-w-[364px] justify-start'
                }
              >
                <Suspense fallback={null}>
                  <TokenSuiteSegmentCard segment={seg} />
                </Suspense>
              </div>
            );
          }
          return (
            <div key={`md-${segIdx}`} className="twin-message flex justify-start">
              <div className="twin-message-assistant">
                <MarkdownContent
                  content={mapWechatBracketCodesForDisplay(seg.content)}
                  chatExperienceMode="assistant"
                  compact
                  isStreaming={message.streaming && isLastSeg}
                  onOpenLocalFile={onOpenFile}
                  onOpenBotBrowserUri={onOpenUri}
                  emojiImages
                />
                {message.streaming && isLastSeg ? (
                  <span
                    className="mt-1 inline-block h-4 w-2 animate-pulse bg-[var(--color-primary)]"
                    aria-hidden
                  />
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    );
  }
  return (
    <div className="twin-message flex justify-start">
      <div className="twin-message-assistant">
        {/* Display-only mapping (wechatEmojiDisplay.ts); emojiImages renders
            catalog emoji as bundled Twemoji artwork inside the markdown. */}
        <MarkdownContent content={mapWechatBracketCodesForDisplay(displayedText)} chatExperienceMode="assistant" compact isStreaming={message.streaming} onOpenLocalFile={onOpenFile} onOpenBotBrowserUri={onOpenUri} emojiImages />
        {message.streaming ? <span className="mt-1 inline-block h-4 w-2 animate-pulse bg-[var(--color-primary)]" aria-hidden /> : null}
      </div>
    </div>
  );
}

const MessageRow = memo(function MessageRow({ message, sessionId, onOpenFile, onOpenUri, onDismissError, onStreamingAdvance }: MessageRowProps): JSX.Element {
  if (message.role === 'user') {
    const userSegments = splitTokenCardMessageSegments(message.text);
    if (hasStandaloneTokenCardSegment(userSegments)) {
      return (
        <div className="flex flex-col items-end gap-2">
          {userSegments.map((seg, segIdx) => {
            if (seg.kind !== 'markdown') {
              return (
                <div
                  key={`usr-ts-${seg.kind}-${segIdx}`}
                  data-standalone-token-bubble="true"
                  data-standalone-card-kind={seg.kind}
                  data-standalone-user-side="true"
                  className={
                    seg.kind === 'nft-card-group'
                      ? 'twin-message flex w-full max-w-full justify-end'
                      : 'twin-message flex w-full max-w-[364px] justify-end'
                  }
                >
                  <Suspense fallback={null}>
                    <TokenSuiteSegmentCard segment={seg} userSide />
                  </Suspense>
                </div>
              );
            }
            return (
              <div key={`usr-md-${segIdx}`} className="twin-message flex justify-end">
                <div className="twin-message-user whitespace-pre-wrap break-words" data-testid="chat-user-message">
                  <TwemojiText text={mapWechatBracketCodesForDisplay(seg.content)} />
                </div>
              </div>
            );
          })}
        </div>
      );
    }
    return (
      <div className="twin-message flex justify-end">
        <div className="twin-message-user whitespace-pre-wrap break-words" data-testid="chat-user-message">
          {/* Display-only mapping (wechatEmojiDisplay.ts); catalog emoji
              render as bundled Twemoji images (alt = codepoint). */}
          <TwemojiText text={mapWechatBracketCodesForDisplay(message.text)} />
        </div>
      </div>
    );
  }
  if (message.role === 'error') {
    return (
      <div className="twin-message flex justify-start">
        {/* select-text keeps the reason long-pressable on phones where the
            clipboard API is unavailable (copy button's documented fallback). */}
        <div className="twin-message-error relative select-text whitespace-pre-wrap break-words" data-testid="error-bubble">
          <button
            type="button"
            onClick={() => onDismissError(message.id)}
            className="absolute right-0 top-0 flex min-h-[36px] min-w-[36px] items-center justify-center rounded-full opacity-70 active:opacity-100"
            aria-label={t('mobile.chat.dismissError')}
            title={t('mobile.chat.dismissError')}
            data-testid="chat-error-dismiss"
          >
            <XMarkIcon className="h-4 w-4" aria-hidden />
          </button>
          <div className="pr-7">
            {/* Display-only mapping (wechatEmojiDisplay.ts); catalog emoji
                render as bundled Twemoji images (alt = codepoint). Same
                display convention as the user/assistant bubbles. */}
            <TwemojiText text={mapWechatBracketCodesForDisplay(messageText(message))} />
            {message.diagnosticReason ? (
              <p className="mt-1 break-words text-[11px] font-normal opacity-80" data-testid="chat-diagnostic-reason">
                {`${t('mobile.chat.diagnostic.reasonLabel')}: ${message.diagnosticReason}`}
              </p>
            ) : null}
            {message.diagnostic === 'turnFailed' ? (
              <DiagnosticCopyButton message={message} sessionId={sessionId} />
            ) : null}
          </div>
        </div>
      </div>
    );
  }
  if (message.role === 'system') {
    return (
      <div className="twin-message flex justify-start">
        <div className="twin-message-system whitespace-pre-wrap break-words" data-testid="system-notice">
          {/* Display-only mapping (wechatEmojiDisplay.ts); catalog emoji
              render as bundled Twemoji images (alt = codepoint). Same
              display convention as the user/assistant bubbles. */}
          <TwemojiText text={mapWechatBracketCodesForDisplay(messageText(message))} />
        </div>
      </div>
    );
  }
  return (
    <AssistantMessageRow
      message={message}
      onOpenFile={onOpenFile}
      onOpenUri={onOpenUri}
      onStreamingAdvance={onStreamingAdvance}
    />
  );
}, areMessageRowsEqual);

function SubmissionStatus({ chat }: { chat: Chat }): JSX.Element | null {
  const attempts = (chat.attempts ?? []).filter((attempt) => attempt.status !== 'sending' && attempt.status !== 'verified');
  if (attempts.length === 0 && !chat.actionError) return null;
  return (
    <div className="mx-3 mb-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-panel)] p-3" data-testid="chat-action-status">
      {chat.actionError ? <p className="mb-2 whitespace-pre-wrap break-words text-xs text-red-600">{chat.actionError}</p> : null}
      {attempts.map((attempt) => (
        <div key={attempt.submissionId} className="flex flex-wrap items-center gap-2 py-1" data-attempt-status={attempt.status}>
          <button type="button" onClick={() => void chat.reconcileSubmission(attempt.submissionId)} disabled={attempt.status === 'reconciling'} className="min-h-[36px] px-2 text-xs text-[var(--text-primary)] disabled:opacity-40">
            {t('mobile.chat.reconcile')}
          </button>
          {attempt.kind === 'submit' || attempt.status === 'failed' ? (
            <button type="button" onClick={() => void chat.retrySubmission(attempt.submissionId)} disabled={attempt.status === 'reconciling'} className="min-h-[36px] px-2 text-xs text-[var(--text-primary)] disabled:opacity-40">
              {t('mobile.common.retry')}
            </button>
          ) : null}
          <button type="button" onClick={() => chat.discardSubmission(attempt.submissionId)} disabled={attempt.status === 'reconciling'} className="min-h-[36px] px-2 text-xs text-[var(--text-secondary)] disabled:opacity-40">
            {t('mobile.chat.discard')}
          </button>
        </div>
      ))}
    </div>
  );
}

function isIosMobileRuntime(): boolean {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('mobile-os-ios');
}

export default function ChatScreen(props: {
  chat: Chat;
  bots: MockMetabot[];
  botsError?: string | null;
  onReloadBots?: () => void;
  onOpenRecharge: () => void;
  onOpenSubscribe?: () => void;
  onOpenUri?: (uri: string) => void;
  rechargeAllowed?: boolean;
  notificationUnreadCount?: number;
  onOpenNotifications?: () => void;
}): JSX.Element {
  const { chat, bots } = props;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [attachmentSourceOpen, setAttachmentSourceOpen] = useState(false);
  const [composerMenuOpen, setComposerMenuOpen] = useState(false);
  const [emojiPanelOpen, setEmojiPanelOpen] = useState(false);
  const [voiceComposerMode, setVoiceComposerMode] = useState<'text' | 'voice'>('text');
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [dismissedVersion, refreshDismissedErrors] = useState(0);
  const visibleMessages = useMemo(
    () => filterDismissedErrorMessages(chat.messages),
    // dismissedVersion invalidates the memo when a user dismisses an error bubble.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chat.messages, dismissedVersion],
  );
  const sessionWindowKey = chat.sessionId ?? '__new__';
  const [windowState, setWindowState] = useState<MessageWindowState>(() => createInitialMessageWindow(sessionWindowKey));
  const activeWindowState = windowState.sessionKey === sessionWindowKey
    ? windowState
    : createInitialMessageWindow(sessionWindowKey);
  const { rendered: renderedMessages, hiddenCount: hiddenWindowCount } = useMemo(
    () => resolveMessageWindow(visibleMessages, activeWindowState),
    [visibleMessages, activeWindowState],
  );
  const hideError = useCallback((id: string) => {
    dismissErrorMessage(id);
    refreshDismissedErrors((version) => version + 1);
  }, []);
  // Refs (caret notes: emojiTextInsert.ts).
  const listRef = useRef<HTMLDivElement | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  // Scroll guard (autoScroll.ts): follow new content only while the
  // viewport hugs the transcript bottom; reading history keeps the scroll
  // position frozen and shows the "new messages" pill instead.
  const stickToBottomRef = useRef(true);
  const pinningScrollRef = useRef(false);
  const pinningResetFrameRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef(0);
  const prependAnchorRef = useRef<{ scrollTop: number; scrollHeight: number } | null>(null);
  const expandingWindowRef = useRef(false);
  const pendingServerPrependRef = useRef<{ anchorId: string; sessionKey: string } | null>(null);
  const hiddenWindowCountRef = useRef(hiddenWindowCount);
  hiddenWindowCountRef.current = hiddenWindowCount;
  const [showNewMessages, setShowNewMessages] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingCaretRef = useRef<number | null>(null);
  const keyboardInset = useKeyboardInset();
  const headerBot = resolveSessionBot(chat.sessions, chat.sessionId, chat.metabotId, bots);
  const draft = chat.draft ?? '';
  const attachments = chat.attachments ?? [];
  const nativeCapabilities = typeof window === 'undefined' ? null : getNativeAdapter().getCapabilities();
  const hasNativeAttachmentPicker = nativeCapabilities !== null
    && (nativeCapabilities.camera || nativeCapabilities.photos || nativeCapabilities.files);
  const openPreview = useCallback((filePath: string): boolean => {
    const browserUri = artifactBrowserUri(filePath);
    if (browserUri && props.onOpenUri) {
      props.onOpenUri(browserUri);
      return true;
    }
    setPreviewPath(filePath);
    return true;
  }, [props.onOpenUri]);
  const me = useMeStore();
  const trialExpired = isMeExpiredInviteTrial(me.subscription);
  const hibernationDays = meTrialDaysUntilHibernation(me.subscription);
  const trialExpiredSubtitle = hibernationDays !== null && hibernationDays > 0
    ? t('mobile.trial.expiredChatSubCountdown', { days: hibernationDays })
    : hibernationDays === 0
      ? t('mobile.trial.expiredChatSubHibernating')
      : t('mobile.trial.expiredChatSub');
  const turnPhase = chat.turnPhase ?? (chat.isStreaming ? 'running' : 'idle');
  const composerBlocked = trialExpired
    || chat.isSending
    || chat.restoring
    || chat.pendingPermissionCount > 0
    || turnPhase === 'stopping'
    || (!chat.sessionId && chat.metabotId === null);
  const canSubmit = Boolean(draft.trim() || attachments.length > 0)
    && !composerBlocked
    && !chat.isUploading;
  const canAttach = coworkAttachmentAdmission({
    disabled: trialExpired || chat.isSending || chat.restoring || (!chat.sessionId && chat.metabotId === null),
    isStreaming: chat.isStreaming,
    steerDisabled: chat.pendingPermissionCount > 0 || turnPhase === 'stopping',
  }) && !chat.isUploading;

  // Voice input: a short mic press switches between the text field and the
  // wide "hold to talk" surface. Holding either press surface records; release
  // sends the transcript as a NEW message without touching the existing draft.
  // The wide surface keeps click/keyboard recording as the accessibility path.
  const [voiceHint, setVoiceHint] = useState<string | null>(null);
  const voiceHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showVoiceHint = useCallback((copy: string) => {
    setVoiceHint(copy);
    if (voiceHintTimerRef.current !== null) clearTimeout(voiceHintTimerRef.current);
    voiceHintTimerRef.current = setTimeout(() => setVoiceHint(null), 2200);
  }, []);
  useEffect(
    () => () => {
      if (voiceHintTimerRef.current !== null) clearTimeout(voiceHintTimerRef.current);
    },
    [],
  );
  const dismissComposerKeyboard = useCallback(() => {
    textareaRef.current?.blur();
  }, []);
  const voice = useVoiceInput({
    getDraftAndCaret: () => {
      const textarea = textareaRef.current;
      const caret =
        textarea && typeof textarea.selectionStart === 'number' && document.activeElement === textarea
          ? textarea.selectionStart
          : pendingCaretRef.current;
      return { draft: chat.draft ?? '', caret };
    },
    onDraftReplace: (text, caret) => {
      pendingCaretRef.current = caret;
      chat.setDraft(text);
    },
    // Release-to-send: the transcript bypasses the composer entirely. An empty
    // transcript is an accidental press (hint only); a busy composer keeps the
    // words in the draft instead of dropping them.
    onFinalText: (text) => {
      const outcome = sendVoiceMessage(chat, text, { blocked: composerBlocked });
      if (outcome === 'sent') dismissComposerKeyboard();
      if (outcome === 'empty') showVoiceHint(t('mobile.chat.voice.hintNoSpeech'));
      else if (outcome === 'kept_in_draft') showVoiceHint(t('mobile.chat.voice.hintKeptInDraft'));
    },
  });
  const handleVoiceHoldCancelled = (reason: HoldCancelReason) => {
    if (reason === 'too_short' && voiceComposerMode === 'voice') {
      showVoiceHint(t('mobile.chat.voice.hintTooShort'));
    }
  };
  const toggleVoiceComposer = () => {
    textareaRef.current?.blur();
    setEmojiPanelOpen(false);
    setComposerMenuOpen(false);
    setVoiceComposerMode((current) => {
      const next = current === 'text' ? 'voice' : 'text';
      if (next === 'voice') voice.warmup({ resume: false });
      return next;
    });
  };
  const voiceButtonProps = {
    state: voice.state,
    elapsedSec: voice.elapsedSec,
    recognizedText: voice.recognizedText,
    levelRef: voice.levelRef,
    bottomInset: keyboardInset,
    onWarmup: voice.warmup,
    onStart: voice.start,
    onStop: voice.stop,
    onStartHold: voice.startHold,
    onEndHold: voice.endHold,
    onCancelHold: voice.cancelHold,
    onSalvage: voice.commitToDraft,
    onDismissError: voice.dismissError,
    onHoldCancelled: handleVoiceHoldCancelled,
    onToggleMode: toggleVoiceComposer,
  };

  useEffect(() => {
    const syncLanguage = () => i18nService.setLanguage(mobileI18n.getLanguage(), { persist: false });
    syncLanguage();
    return mobileI18n.subscribe(syncLanguage);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleFocusInput = (event: Event) => {
      const detail = (event as CustomEvent<{ text?: string; clear?: boolean; onlyIfEmpty?: boolean }>).detail;
      if (typeof detail?.text === 'string') {
        if (detail.onlyIfEmpty) {
          const conflict = composerPrefillConflict({ text: draft, attachments, uploading: chat.isUploading });
          if (conflict) {
            showVoiceHint(conflict);
            return;
          }
        }
        setVoiceHint(null);
        setVoiceComposerMode('text');
        chat.setDraft(detail.text);
      } else if (detail?.clear) {
        setVoiceHint(null);
        chat.setDraft('');
      }
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
    };
    window.addEventListener('cowork:focus-input', handleFocusInput);
    return () => window.removeEventListener('cowork:focus-input', handleFocusInput);
  }, [chat, draft, attachments, showVoiceHint]);

  const pinToBottomIfSticky = useCallback(() => {
    const list = listRef.current;
    if (!list || !stickToBottomRef.current) return;
    const maxScrollTop = Math.max(0, list.scrollHeight - list.clientHeight);
    if (list.scrollTop >= maxScrollTop - 0.5) return;
    pinningScrollRef.current = true;
    list.scrollTop = list.scrollHeight;
    lastScrollTopRef.current = list.scrollTop;
    if (typeof requestAnimationFrame === 'function') {
      if (pinningResetFrameRef.current !== null) {
        cancelAnimationFrame(pinningResetFrameRef.current);
      }
      pinningResetFrameRef.current = requestAnimationFrame(() => {
        pinningResetFrameRef.current = null;
        pinningScrollRef.current = false;
      });
    } else {
      pinningScrollRef.current = false;
    }
  }, []);

  const visibleMessagesRef = useRef(visibleMessages);
  visibleMessagesRef.current = visibleMessages;
  const sessionWindowKeyRef = useRef(sessionWindowKey);
  sessionWindowKeyRef.current = sessionWindowKey;

  const expandRenderedWindow = useCallback(() => {
    if (expandingWindowRef.current || hiddenWindowCountRef.current <= 0) return;
    const list = listRef.current;
    if (list) {
      prependAnchorRef.current = { scrollTop: list.scrollTop, scrollHeight: list.scrollHeight };
    }
    expandingWindowRef.current = true;
    stickToBottomRef.current = false;
    const key = sessionWindowKeyRef.current;
    const msgs = visibleMessagesRef.current;
    setWindowState((prev) => {
      const base = prev.sessionKey === key ? prev : createInitialMessageWindow(key);
      return expandMessageWindow(msgs, base);
    });
  }, []);

  const loadEarlierHistory = useCallback(async () => {
    const list = listRef.current;
    if (list) {
      prependAnchorRef.current = { scrollTop: list.scrollTop, scrollHeight: list.scrollHeight };
    }
    stickToBottomRef.current = false;
    const previousTopId = visibleMessagesRef.current[0]?.id ?? null;
    const key = sessionWindowKeyRef.current;
    if (previousTopId) {
      pendingServerPrependRef.current = { anchorId: previousTopId, sessionKey: key };
      setWindowState((prev) => {
        const base = prev.sessionKey === key ? prev : createInitialMessageWindow(key);
        return { ...base, anchorId: previousTopId };
      });
    }
    try {
      const loaded = await chat.loadEarlierMessages();
      if (!loaded) {
        pendingServerPrependRef.current = null;
        prependAnchorRef.current = null;
      }
    } catch {
      pendingServerPrependRef.current = null;
      prependAnchorRef.current = null;
    }
  }, [chat]);

  // Track stickiness on user scroll: leaving the near-bottom zone releases
  // auto-follow; returning to it re-arms follow and dismisses the pill.
  // Synthetic scroll events fired by programmatic bottom-pinning are ignored
  // unless the user actively scrolled upward.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    lastScrollTopRef.current = list.scrollTop;
    const onScroll = () => {
      const currentTop = list.scrollTop;
      const scrolledUp = currentTop < lastScrollTopRef.current - 2;
      lastScrollTopRef.current = currentTop;
      if (pinningScrollRef.current && !scrolledUp) return;
      const near = isNearBottom(list);
      stickToBottomRef.current = near;
      if (near) setShowNewMessages(false);
      if (shouldAutoExpandOlderWindow(currentTop, hiddenWindowCountRef.current)) {
        expandRenderedWindow();
      }
    };
    list.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      list.removeEventListener('scroll', onScroll);
      if (pinningResetFrameRef.current !== null) {
        cancelAnimationFrame(pinningResetFrameRef.current);
        pinningResetFrameRef.current = null;
      }
      pinningScrollRef.current = false;
    };
  }, [expandRenderedWindow]);

  // Keep the bottom pinned across async layout changes (e.g. keyboard resize,
  // markdown image load, or activity indicator wrapping) while sticky.
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return undefined;
    const list = listRef.current;
    const transcript = transcriptRef.current;
    if (!list && !transcript) return undefined;
    const observer = new ResizeObserver(() => {
      pinToBottomIfSticky();
    });
    if (list) observer.observe(list);
    if (transcript) observer.observe(transcript);
    return () => observer.disconnect();
  }, [pinToBottomIfSticky]);

  // When a server-side "Load earlier" page lands, reveal one window step above
  // the previously pinned top message without flashing all newly fetched rows.
  useIsomorphicLayoutEffect(() => {
    const pending = pendingServerPrependRef.current;
    if (!pending || pending.sessionKey !== sessionWindowKey) return;
    const anchorIndex = visibleMessages.findIndex((msg) => msg.id === pending.anchorId);
    if (anchorIndex <= 0) return;
    pendingServerPrependRef.current = null;
    setWindowState((prev) => {
      const base = prev.sessionKey === sessionWindowKey ? prev : createInitialMessageWindow(sessionWindowKey);
      return expandMessageWindow(visibleMessages, { ...base, anchorId: pending.anchorId });
    });
  }, [visibleMessages, sessionWindowKey]);

  // Preserve visual scroll position synchronously before paint when older
  // messages are prepended into the rendered window.
  useIsomorphicLayoutEffect(() => {
    expandingWindowRef.current = false;
    if (pendingServerPrependRef.current) return;
    const anchor = prependAnchorRef.current;
    const list = listRef.current;
    if (!anchor || !list) return;
    prependAnchorRef.current = null;
    const nextTop = computePrependScrollTop(anchor.scrollTop, anchor.scrollHeight, list.scrollHeight);
    list.scrollTop = nextTop;
    lastScrollTopRef.current = nextTop;
  }, [renderedMessages.length, sessionWindowKey]);

  // Auto-scroll on message/streaming updates before paint (useLayoutEffect)
  // so newly revealed lines never flash downward for a frame before snapping.
  useIsomorphicLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (pendingServerPrependRef.current || prependAnchorRef.current) return;
    if (stickToBottomRef.current) {
      pinToBottomIfSticky();
    } else {
      setShowNewMessages(true);
    }
  }, [chat.sessionId, chat.messages, chat.isStreaming, pinToBottomIfSticky]);

  const scrollToLatest = () => {
    const list = listRef.current;
    if (!list) return;
    stickToBottomRef.current = true;
    setShowNewMessages(false);
    setWindowState(createInitialMessageWindow(sessionWindowKey));
    list.scrollTo({ top: list.scrollHeight, behavior: 'smooth' });
  };
  useEffect(() => {
    setPreviewPath(null);
    stickToBottomRef.current = true;
    prependAnchorRef.current = null;
    expandingWindowRef.current = false;
    pendingServerPrependRef.current = null;
    setWindowState(createInitialMessageWindow(sessionWindowKey));
    setShowNewMessages(false);
  }, [chat.sessionId, sessionWindowKey]);

  // Insertion point: DOM selection (focused) / pending caret / end.
  const currentEmojiSelection = (): { start: number; end: number } | null => {
    const textarea = textareaRef.current;
    if (
      textarea
      && typeof document !== 'undefined'
      && document.activeElement === textarea
      && typeof textarea.selectionStart === 'number'
    ) {
      return { start: textarea.selectionStart, end: textarea.selectionEnd };
    }
    const pending = pendingCaretRef.current;
    return pending == null ? null : { start: pending, end: pending };
  };

  const insertEmoji = (emoji: string) => {
    rememberRecentEmoji(emoji);
    const insertion = insertEmojiAtCaret(draft, emoji, currentEmojiSelection());
    pendingCaretRef.current = insertion.caret;
    chat.setDraft(insertion.text);
    // No refocus (WeChat-style flow).
  };

  // Caret restore (post-render).
  useEffect(() => {
    const caret = pendingCaretRef.current;
    const textarea = textareaRef.current;
    if (caret == null || !textarea) return;
    pendingCaretRef.current = null;
    textarea.setSelectionRange(caret, caret);
  }, [draft]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 128)}px`;
  }, [draft]);

  const submit = () => {
    if (!canSubmit) return;
    dismissComposerKeyboard();
    setEmojiPanelOpen(false);
    setComposerMenuOpen(false);
    void chat.send(draft, attachments);
  };

  return (
    <div className="twin-page">
      <div className="twin-topbar" style={{ gridTemplateColumns: '64px minmax(0, 1fr) auto' }}>
        <button type="button" onClick={() => setDrawerOpen(true)} aria-label={t('mobile.chat.drawerTitle')} className="twin-icon-button">
          <Bars3Icon className="h-6 w-6" aria-hidden />
        </button>
        <div className="twin-chat-identity">
          <BotAvatar name={headerBot.name} avatar={headerBot.avatar} size={34} testId="chat-header-avatar" />
          <div className="twin-chat-identity-copy">
            <span className="twin-chat-bot-name">{headerBot.name ?? t('mobile.chat.title')}</span>
            <h1 className="twin-chat-session-name" data-testid="chat-header-title">
              {chat.sessionTitle ?? t('mobile.chat.title')}
            </h1>
          </div>
        </div>
        <div className="flex items-center">
          {props.onOpenNotifications ? <NotificationBell count={props.notificationUnreadCount ?? 0} onClick={props.onOpenNotifications} /> : null}
          <button
            type="button"
            onClick={() => {
              setPickerOpen(true);
              props.onReloadBots?.();
            }}
            aria-label={t('mobile.chat.newChat')}
            className="twin-icon-button"
          >
            <PlusIcon className="h-6 w-6" aria-hidden />
          </button>
        </div>
      </div>

      {props.botsError ? (
        <div className="flex items-center gap-2 border-b border-[var(--border-color)] px-3 py-2" role="alert" data-testid="bots-error">
          <p className="min-w-0 flex-1 text-xs text-red-600">{props.botsError}</p>
          {props.onReloadBots ? (
            <button type="button" onClick={props.onReloadBots} className="min-h-[36px] px-2 text-xs text-[var(--text-primary)]">
              {t('mobile.common.retry')}
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Relative wrapper anchors the floating new-messages pill to the
          transcript's bottom edge (just above the composer). */}
      <div className="relative min-h-0 flex-1">
        <div ref={listRef} className="twin-scroll overflow-anchor-none h-full px-4 py-4">
          <div ref={transcriptRef} className={visibleMessages.length === 0 ? 'h-full' : undefined}>
            {hiddenWindowCount > 0 ? (
              <button
                type="button"
                data-testid="chat-show-older-window"
                onClick={expandRenderedWindow}
                className="twin-button twin-button-secondary twin-button-full mb-3"
              >
                {t('mobile.chat.loadEarlier')}
              </button>
            ) : chat.hasMoreHistory ? (
              <button type="button" onClick={() => void loadEarlierHistory()} className="twin-button twin-button-secondary twin-button-full mb-3">
                {t('mobile.chat.loadEarlier')}
              </button>
            ) : null}
            {renderedMessages.length === 0 ? (
              <div className="twin-empty h-full">
                <p className="twin-empty-title">
                  {chat.restoring ? t('mobile.common.loading') : t('mobile.chat.emptyTitle')}
                </p>
                {!chat.restoring ? <p className="twin-empty-copy">{t('mobile.chat.emptyBody')}</p> : null}
              </div>
            ) : (
              renderedMessages.map((message) => (
                <MessageRow
                  key={message.id}
                  message={message}
                  sessionId={chat.sessionId ?? null}
                  onOpenFile={openPreview}
                  onOpenUri={props.onOpenUri}
                  onDismissError={hideError}
                  onStreamingAdvance={pinToBottomIfSticky}
                />
              ))
            )}
            {['starting', 'running', 'steering', 'stopping', 'waiting_permission', 'offline_unknown'].includes(turnPhase) ? (
              <div className="px-2" data-testid="turn-phase">
                <AssistantActivityIndicator
                  messages={chat.activityMessages}
                  avatar={headerBot.avatar}
                  fallbackText={turnPhase === 'stopping' || turnPhase === 'offline_unknown'
                    ? t(`mobile.chat.phase.${turnPhase}`)
                    : undefined}
                  inline
                  sessionId={chat.sessionId}
                  waitingForOwner={turnPhase === 'waiting_permission'}
                />
              </div>
            ) : null}
          </div>
        </div>
        {showNewMessages ? (
          <button
            type="button"
            onClick={scrollToLatest}
            aria-label={t('mobile.chat.newMessages')}
            data-testid="chat-new-messages-pill"
            className="twin-chip absolute bottom-3 left-1/2 z-10 -translate-x-1/2 gap-1.5 px-4 shadow-lg"
          >
            <ArrowDownIcon className="h-4 w-4" aria-hidden />
            {t('mobile.chat.newMessages')}
          </button>
        ) : null}
      </div>

      {chat.pendingPermissionCount > 0 && !chat.permission ? (
        <button type="button" onClick={chat.reopenPermissions} className="twin-button twin-button-secondary mx-3 mb-2">
          {t('mobile.chat.actionRequired', { count: chat.pendingPermissionCount })}
        </button>
      ) : null}

      <ToolCallList chat={chat} />

      {chat.quotaExhausted ? (
        <div className="twin-notice twin-notice-warning mx-3 mb-2" data-testid="quota-card">
          <p className="text-sm font-semibold">
            {t(chat.quotaKind === 'relay_mismatch' ? 'mobile.chat.quotaServiceTitle' : 'mobile.chat.quotaTitleMe')}
          </p>
          <p className="mb-2 text-sm">
            {t(chat.quotaKind === 'relay_mismatch' ? 'mobile.chat.quotaServiceBody' : 'mobile.chat.quotaBodyMe')}
          </p>
          <div className="flex gap-2">
            {props.rechargeAllowed !== false && chat.quotaKind !== 'relay_mismatch' ? (
              <button type="button" onClick={props.onOpenRecharge} className="twin-button twin-button-primary flex-1">
                {t('mobile.chat.quotaMeAction')}
              </button>
            ) : null}
            <button type="button" onClick={chat.dismissQuota} className="twin-button twin-button-secondary">
              {t('mobile.chat.quotaDismiss')}
            </button>
          </div>
        </div>
      ) : null}

      <SubmissionStatus chat={chat} />

      <div
        className="twin-composer-zone"
        style={{
          paddingBottom: isIosMobileRuntime()
            ? keyboardInset > 0
              ? `calc(${keyboardInset}px + 8px)`
              : '8px'
            : `calc(max(env(safe-area-inset-bottom), ${keyboardInset}px) + 8px)`,
        }}
      >
        {trialExpired ? (
          <div
            data-testid="chat-trial-expired-bar"
            className="mx-3 flex items-center justify-between gap-3 rounded-2xl border border-[var(--border-color)] bg-[var(--bg-panel)] px-3.5 py-2.5 shadow-sm"
          >
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-bold text-[var(--text-primary)]">
                {t('mobile.trial.expiredTitle')}
              </p>
              <p className="mt-0.5 truncate text-xs text-[var(--text-secondary)]">
                {trialExpiredSubtitle}
              </p>
            </div>
            <button
              type="button"
              data-testid="chat-trial-subscribe-cta"
              onClick={() => (props.onOpenSubscribe ?? props.onOpenRecharge)()}
              className="twin-button twin-button-primary twin-button-small shrink-0 rounded-full px-3.5"
            >
              {t('mobile.trial.subscribeCta')}
            </button>
          </div>
        ) : (
          <>
            {emojiPanelOpen ? (
              <Suspense fallback={null}>
                <EmojiPickerPanel onSelect={insertEmoji} onClose={() => setEmojiPanelOpen(false)} />
              </Suspense>
            ) : null}
            <ChatComposerAttachments chat={chat} />
            <VoiceErrorBanner state={voice.state} onDismiss={voice.dismissError} />
            {voiceHint ? (
              <div className="twin-voice-hint" role="status" data-testid="voice-hint">
                {voiceHint}
              </div>
            ) : null}
            <div className="twin-composer">
              <button
                type="button"
                onClick={() => {
                  setEmojiPanelOpen(false);
                  setComposerMenuOpen(true);
                }}
                aria-label={t('mobile.chat.composerActions')}
                aria-expanded={composerMenuOpen}
                aria-haspopup="dialog"
                className="twin-icon-button twin-composer-accessory twin-composer-plus"
                data-testid="composer-plus"
              >
                <PlusIcon className="h-6 w-6" aria-hidden />
              </button>
              {voiceComposerMode === 'text' ? (
                <textarea
                  ref={textareaRef}
                  value={draft}
                  onChange={(event) => chat.setDraft(event.target.value)}
                  onFocus={() => {
                    setEmojiPanelOpen(false);
                    setComposerMenuOpen(false);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
                    event.preventDefault();
                    if (canSubmit) submit();
                  }}
                  enterKeyHint="send"
                  placeholder={t('mobile.chat.composerPlaceholder')}
                  aria-label={t('mobile.chat.composerPlaceholder')}
                  rows={1}
                  className="twin-composer-input max-h-32 resize-none"
                  data-testid="chat-composer-input"
                />
              ) : (
                <VoiceButton variant="hold" {...voiceButtonProps} />
              )}
              {chat.isStreaming ? (
                <button
                  type="button"
                  onClick={() => void chat.stop()}
                  disabled={turnPhase === 'stopping' || !chat.stopArmed}
                  aria-label={t('mobile.chat.stop')}
                  className="twin-icon-button twin-icon-button-danger twin-composer-tail"
                >
                  <StopIcon className="h-5 w-5" aria-hidden />
                </button>
              ) : voiceComposerMode === 'text' ? (
                <div className="twin-composer-tail">
                  <VoiceButton variant="icon" {...voiceButtonProps} />
                </div>
              ) : (
                <button
                  type="button"
                  onClick={toggleVoiceComposer}
                  aria-label={t('mobile.chat.voice.keyboard')}
                  className="twin-icon-button twin-composer-accessory twin-composer-tail"
                  data-testid="voice-keyboard-button"
                >
                  <KeyboardIcon className="h-5 w-5" aria-hidden />
                </button>
              )}
            </div>
          </>
        )}
      </div>

      <SessionDrawer
        chat={chat}
        bots={bots}
        open={drawerOpen}
        onPickBot={() => {
          setDrawerOpen(false);
          setPickerOpen(true);
        }}
        onClose={() => setDrawerOpen(false)}
      />
      <BotPickerSheet
        chat={chat}
        bots={bots}
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
      />
      {composerMenuOpen ? (
        <BottomSheet title={t('mobile.chat.composerActions')} onClose={() => setComposerMenuOpen(false)}>
          <div className="flex flex-col" data-testid="composer-action-sheet">
            <button
              type="button"
              data-testid="composer-action-emoji"
              onClick={() => {
                setComposerMenuOpen(false);
                setEmojiPanelOpen(true);
              }}
              className="flex min-h-[52px] items-center gap-3 border-b border-[var(--border-color)] px-1 text-left text-[15px] text-[var(--text-primary)] active:bg-[var(--bg-hover)]"
            >
              <FaceSmileIcon className="h-5 w-5 text-[var(--text-secondary)]" aria-hidden />
              {t('mobile.chat.emojiPicker')}
            </button>
            <button
              type="button"
              data-testid="composer-action-attachment"
              disabled={!canAttach}
              onClick={() => {
                setComposerMenuOpen(false);
                if (hasNativeAttachmentPicker) {
                  setAttachmentSourceOpen(true);
                } else {
                  void chat.pickAttachments('files');
                }
              }}
              className="flex min-h-[52px] items-center gap-3 px-1 text-left text-[15px] text-[var(--text-primary)] active:bg-[var(--bg-hover)] disabled:opacity-40"
            >
              <PaperClipIcon className="h-5 w-5 text-[var(--text-secondary)]" aria-hidden />
              {t('mobile.chat.addAttachment')}
            </button>
          </div>
        </BottomSheet>
      ) : null}
      {attachmentSourceOpen ? (
        <BottomSheet title={t('mobile.chat.attachmentSourceTitle')} onClose={() => setAttachmentSourceOpen(false)}>
          <div className="flex flex-col" data-testid="attachment-source-sheet">
            {nativeCapabilities?.camera ? (
              <button
                type="button"
                data-testid="attachment-source-camera"
                onClick={() => {
                  setAttachmentSourceOpen(false);
                  void chat.pickAttachments('camera');
                }}
                className="min-h-[52px] border-b border-[var(--border-color)] px-1 text-left text-[15px] text-[var(--text-primary)] active:bg-[var(--bg-hover)]"
              >
                {t('mobile.chat.attachmentSourceCamera')}
              </button>
            ) : null}
            {nativeCapabilities?.photos ? (
              <button
                type="button"
                data-testid="attachment-source-photos"
                onClick={() => {
                  setAttachmentSourceOpen(false);
                  void chat.pickAttachments('photos');
                }}
                className="min-h-[52px] border-b border-[var(--border-color)] px-1 text-left text-[15px] text-[var(--text-primary)] active:bg-[var(--bg-hover)]"
              >
                {t('mobile.chat.attachmentSourcePhotos')}
              </button>
            ) : null}
            {nativeCapabilities?.files ? (
              <button
                type="button"
                data-testid="attachment-source-files"
                onClick={() => {
                  setAttachmentSourceOpen(false);
                  void chat.pickAttachments('files');
                }}
                className="min-h-[52px] px-1 text-left text-[15px] text-[var(--text-primary)] active:bg-[var(--bg-hover)]"
              >
                {t('mobile.chat.attachmentSourceFiles')}
              </button>
            ) : null}
          </div>
        </BottomSheet>
      ) : null}
      {previewPath ? (
        <Suspense fallback={null}>
          <MobileArtifactPreview key={previewPath} path={previewPath} onClose={() => setPreviewPath(null)} />
        </Suspense>
      ) : null}
      <PermissionSheet chat={chat} />
    </div>
  );
}
