import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSelector } from 'react-redux';
import type { RootState } from '../../store';
import { i18nService } from '../../services/i18n';
import { coworkSurface, type CoworkSurface } from '../../../shared/coworkSurface';
import { coworkService } from '../../services/cowork';
import type { CoworkPermissionRequest, CoworkPermissionResult, CoworkSessionSummary } from '../../types/cowork';
import { parseQuestions, parseSafetyContext, summarizeToolInput } from './CoworkPermissionPanel';
import CoworkQuestionDialog from './CoworkQuestionDialog';
import { PermissionCountdownLabel, usePermissionCountdown } from './permissionCountdown';
import { a2aApprovalOf, packPermissionColumns } from './permissionPromptLayout';
import { OrderbookApprovalReminder, useOrderbookApprovalSeats } from './OrderbookApprovalCard';
import { isOrderbookApproval } from './orderbookApproval';
import { ArrowRightIcon, ExclamationTriangleIcon } from '@heroicons/react/24/outline';

interface CoworkPermissionOverlayProps {
  /**
   * Session whose permission prompt is already rendered inline by
   * CoworkSessionDetail (the open chat), or null when no inline seat is
   * mounted. Prompts for any OTHER session surface in this overlay. A2A
   * sensitive owner approvals are seated at the bottom of that conversation,
   * so they leave the overlay while that chat is open. Other A2A prompts keep
   * surfacing here because the A2A view has no composer takeover.
   */
  inlineSessionId: string | null;
  /**
   * Session whose Studio Live Stage is on screen with its browser pane
   * visible. Prompts whose stage card is actually showing (per
   * stagePresentedRequestIds, mirrored from main) are suppressed here while
   * this session is in view — switching away nulls the seat and the corner
   * card returns (2026-11-12 spec defect 2).
   */
  stageSessionId?: string | null;
  processLabel?: (sessionId: string) => string | null;
  onOpenProcess?: (sessionId: string) => void;
  onOpenStudio?: (sessionId: string) => void;
}

const OVERLAY_TOP_PX = 56;
const OVERLAY_BOTTOM_PX = 16;

const isManualQuestion = (permission: CoworkPermissionRequest) => (
  permission.toolName === 'AskUserQuestion'
  && !isOrderbookApproval(permission)
  && !parseSafetyContext(permission)
  && !a2aApprovalOf(permission)
);

/** Only explicit approval buttons may send the host's named allow option.
 * Never infer consent from an option's position, or from an ordinary question.
 */
export const buildAllowResult = (permission: CoworkPermissionRequest): CoworkPermissionResult | null => {
  if (permission.toolName !== 'AskUserQuestion') {
    return { behavior: 'allow', updatedInput: permission.toolInput };
  }
  if (isOrderbookApproval(permission) || isManualQuestion(permission)) return null;
  const questions = parseQuestions(permission);
  if (questions.length !== 1 || questions[0].multiSelect) return null;
  const [question] = questions;
  // The host emits fixed bilingual choices. Damaged gates stay deny-only.
  const allow = question.options.find(({ label }) => label === '允许本次操作' || label === 'Allow this operation');
  const deny = question.options.find(({ label }) => label === '拒绝本次操作' || label === 'Deny this operation');
  if (!allow || !deny || question.options.length !== 2) return null;
  return {
    behavior: 'allow',
    updatedInput: { ...permission.toolInput, answers: { [question.question]: allow.label } },
  };
};

const sessionTypeOf = (
  sessionId: string,
  sessionsById: Map<string, CoworkSessionSummary>,
  currentSession: { id: string; sessionType?: string } | null,
): string | undefined => (
  sessionsById.get(sessionId)?.sessionType
  ?? (currentSession && currentSession.id === sessionId ? currentSession.sessionType : undefined)
);

/**
 * Prompts that already have a seat in the open view stay out of the corner.
 * The open non-A2A chat's composer takes the first prompt for that session.
 * An open A2A chat takes its sensitive owner approvals at the bottom of the
 * transcript. Anything else stays here, including later prompts for the open chat.
 */
export const permissionsForOverlay = (
  pendingPermissions: CoworkPermissionRequest[],
  inlineSessionId: string | null,
  sessionsById: Map<string, CoworkSessionSummary>,
  currentSession: { id: string; sessionType?: string } | null,
  stageSessionId: string | null = null,
  stagePresentedRequestIds: ReadonlySet<string> = new Set<string>(),
  studioRequestId: string | null = null,
  dialogRequestId: string | null = null,
): CoworkPermissionRequest[] => {
  const inlineType = inlineSessionId
    ? sessionTypeOf(inlineSessionId, sessionsById, currentSession)
    : undefined;
  let composerTaken = false;
  const visible: CoworkPermissionRequest[] = [];
  for (const entry of pendingPermissions) {
    // The Studio stage card is the seat for prompts it is actually showing;
    // the corner duplicate only returns when the user leaves that view (the
    // stage seat nulls) or main reports the prompt as not presented (stage
    // off, queued, A2A/delete-safety declined — those never present).
    const trade = isOrderbookApproval(entry);
    if (!trade && stageSessionId != null
      && entry.sessionId === stageSessionId
      && stagePresentedRequestIds.has(entry.requestId)) {
      continue;
    }
    if (entry.sessionId === inlineSessionId && inlineType === 'a2a' && a2aApprovalOf(entry)) {
      continue;
    }
    // Unknown session type is treated as a normal chat: the composer owns the
    // first prompt. A2A is recognized from the session list or currentSession.
    if (entry.sessionId === inlineSessionId && inlineType !== 'a2a' && !composerTaken) {
      composerTaken = true;
      continue;
    }
    // Studio owns exactly one visible order. Its other prompts keep their normal route.
    if (trade && (entry.requestId === studioRequestId || entry.requestId === dialogRequestId)) continue;
    visible.push(entry);
  }
  return visible;
};

interface OverlayCardProps {
  permission: CoworkPermissionRequest;
  surface: CoworkSurface;
  onOpenProcess?: (sessionId: string) => void;
  onOpenStudio?: (sessionId: string) => void;
  sessionTitle: string | null;
  onAnswer: (requestId: string) => void;
  registerCard: (requestId: string, node: HTMLDivElement | null) => void;
}

const PermissionOverlayCard: React.FC<OverlayCardProps> = (props) => {
  const { permission, sessionTitle, registerCard } = props;
  return (
    <div
      ref={(node) => registerCard(permission.requestId, node)}
      className="pointer-events-auto w-[min(24rem,calc(100vw-2rem))] shrink-0 overflow-hidden rounded-xl border border-claude-border bg-claude-surface shadow-elevated animate-slide-up dark:border-claude-darkBorder dark:bg-claude-darkSurface"
      data-cowork-permission-card={permission.requestId}
    >
      {isOrderbookApproval(permission) ? (
        <OrderbookApprovalReminder permission={permission} sessionTitle={sessionTitle} />
      ) : (
        <GenericPermissionActions {...props} />
      )}
    </div>
  );
};

const GenericPermissionActions: React.FC<OverlayCardProps> = ({
  permission, sessionTitle, surface, onOpenProcess, onOpenStudio, onAnswer,
}) => {
  const openProcess = surface === 'process' && onOpenProcess;
  const openStudio = surface === 'studio' && onOpenStudio;
  const manual = isManualQuestion(permission);
  const allowResult = useMemo(() => buildAllowResult(permission), [permission]);
  const [responding, setResponding] = useState(false);
  const seconds = usePermissionCountdown(permission.expiresAt);
  const summary = useMemo(() => {
    if (permission.toolName !== 'AskUserQuestion') {
      const inputSummary = summarizeToolInput(permission.toolName, permission.toolInput ?? {});
      return inputSummary ? `${permission.toolName}: ${inputSummary}` : permission.toolName;
    }
    const questions = permission.toolInput?.questions;
    if (!Array.isArray(questions)) return permission.toolName;
    const first = questions.find((item) => item && typeof item === 'object' && typeof (item as Record<string, unknown>).question === 'string');
    return first ? String((first as Record<string, unknown>).question) : permission.toolName;
  }, [permission]);
  // Red "允许删除" chrome only for delete-class gates (host-stamped
  // context.destructive). Non-destructive safety approvals (chain upload,
  // wallet transfer, skill install, precise location) keep the plain
  // allow-once look — 2026-11-13 aaee4df7: every safety approval used to
  // render as deletion, so owners declined plain on-chain uploads. The
  // parseQuestions check is unnecessary here: a safety approval always
  // carries usable options, and one that somehow doesn't still renders the
  // plain allow button rather than a bogus red one.
  const safety = useMemo(() => parseSafetyContext(permission), [permission]);
  const isDestructiveSafetyApproval = safety?.destructive === true;
  const actionInput = safety?.requestedToolInput ?? permission.toolInput;
  const actionName = safety?.requestedToolName ?? permission.toolName;
  const command = typeof actionInput?.command === 'string' ? actionInput.command : null;
  const a2aApproval = a2aApprovalOf(permission);
  const friendAction = a2aApproval?.friendAction ?? null;
  const a2aCardTitle = useMemo(() => {
    if (!a2aApproval) return null;
    return parseQuestions(permission)[0]?.header?.trim() || i18nService.t('a2aApprovalRequestTitle');
  }, [a2aApproval, permission]);

  const handleOpenSession = useCallback(() => {
    if (openProcess) return openProcess(permission.sessionId);
    if (openStudio) return openStudio(permission.sessionId);
    window.dispatchEvent(new CustomEvent('cowork:viewSession', { detail: { sessionId: permission.sessionId } }));
  }, [permission.sessionId, openProcess, openStudio]);

  const handleRespond = useCallback((result: CoworkPermissionResult) => {
    if (responding) return;
    setResponding(true);
    void coworkService.respondToPermission(permission.requestId, result).finally(() => {
      setResponding(false);
    });
  }, [permission.requestId, responding]);

  const countdownFor = (action: 'allow' | 'deny'): number | null => (
    permission.timeoutDefault === action ? seconds : null
  );

  return (
    <>
      <div className="flex items-start gap-3 p-3">
        <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-yellow-500/10 text-yellow-600 dark:text-yellow-400">
          <ExclamationTriangleIcon className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-claude-text dark:text-claude-darkText">
            {a2aCardTitle ?? i18nService.t(manual ? 'coworkQuestionWaiting'
              : openProcess ? 'coworkProcessPermissionTitle' : openStudio ? 'coworkStudioPermissionTitle' : 'coworkGlobalPermissionTitle')}
          </p>
          {sessionTitle && <p className="mt-0.5 truncate text-xs text-claude-textSecondary dark:text-claude-darkTextSecondary">{sessionTitle}</p>}
          <p className="mt-1 line-clamp-2 text-xs text-claude-textSecondary dark:text-claude-darkTextSecondary">{summary}</p>
        </div>
        <button
          type="button"
          onClick={handleOpenSession}
          data-permission-surface={surface}
          className="inline-flex shrink-0 items-center gap-1 rounded-[8px] px-2.5 py-1.5 text-xs font-medium text-claude-accent transition-colors hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover"
        >
          {i18nService.t(openProcess ? 'coworkPermissionOpenProcess'
            : openStudio ? 'coworkPermissionOpenStudio' : 'coworkGlobalPermissionOpenSession')}
          <ArrowRightIcon className="h-3.5 w-3.5" />
        </button>
      </div>
      {(openProcess || openStudio) && !manual && !a2aApproval && (
        <details className="mx-3 mb-2 text-xs text-claude-textSecondary dark:text-claude-darkTextSecondary">
          <summary className="cursor-pointer">{i18nService.t('coworkPermissionDetails')} · {actionName}</summary>
          <pre className="mt-1 max-h-[min(10rem,30vh)] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-claude-bg p-2 font-mono text-[11px] dark:bg-claude-darkBg">
            {command ?? JSON.stringify(actionInput, null, 2)}
          </pre>
        </details>
      )}
      <div
        className="flex items-center justify-end gap-2 border-t border-claude-border/70 px-3 py-2.5 dark:border-claude-darkBorder/70"
        data-a2a-approval-card={a2aApproval?.category}
        data-friend-action-card={friendAction ?? undefined}
      >
        <button
          type="button"
          disabled={responding}
          onClick={() => handleRespond({ behavior: 'deny', message: 'Permission denied' })}
          className={
            a2aApproval
              ? 'rounded-lg border border-red-300 bg-red-50 px-4 py-1.5 text-xs font-semibold text-red-600 transition-colors hover:border-red-400 hover:bg-red-100 hover:text-red-700 disabled:cursor-not-allowed disabled:opacity-60 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300 dark:hover:bg-red-900/40 dark:hover:text-red-200'
              : 'rounded-lg border border-claude-border px-3 py-1.5 text-xs font-medium text-claude-textSecondary transition-colors hover:border-red-200 hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-60 dark:border-claude-darkBorder dark:text-claude-darkTextSecondary dark:hover:bg-red-900/20 dark:hover:text-red-300'
          }
        >
          <PermissionCountdownLabel label={i18nService.t('coworkDeny')} seconds={countdownFor('deny')} />
        </button>
        <button
          type="button"
          disabled={responding || (!manual && !allowResult)}
          aria-haspopup={manual ? 'dialog' : undefined}
          onClick={() => {
            if (manual) onAnswer(permission.requestId);
            else if (allowResult) handleRespond(allowResult);
          }}
          className={`rounded-lg ${a2aApproval ? 'px-4 py-1.5 text-xs font-semibold' : 'px-3 py-1.5 text-xs font-medium'} transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
            isDestructiveSafetyApproval
              ? 'border border-red-700 bg-red-600 text-white hover:bg-red-700'
              : 'btn-idchat-primary-filled'
          }`}
        >
          <PermissionCountdownLabel
            label={responding
              ? i18nService.t('processing')
              : manual
                ? i18nService.t('coworkQuestionViewAndAnswer')
                : isDestructiveSafetyApproval
                  ? i18nService.t('coworkApprovalAllowDelete')
                  : i18nService.t('coworkApprovalAllowOnce')}
            seconds={responding || manual ? null : countdownFor('allow')}
          />
        </button>
      </div>
    </>
  );
};

/**
 * Global fallback seat for cowork permission prompts that are not already
 * drawn in the open chat. Cards stack top to bottom in the rightmost column
 * and open a new column to the left when the column is full. Each timed card
 * shows the remaining seconds on the button the watchdog will press.
 */
const CoworkPermissionOverlay: React.FC<CoworkPermissionOverlayProps> = (props) => {
  const [answerId, setAnswerId] = useState<string | null>(null);
  return <PermissionOverlayContent {...props} answerId={answerId} setAnswerId={setAnswerId} />;
};

export const PermissionOverlayContent = ({
  inlineSessionId, stageSessionId = null, answerId, setAnswerId, onOpenProcess, onOpenStudio, processLabel,
}: CoworkPermissionOverlayProps & {
  answerId: string | null;
  setAnswerId: (id: string | null) => void;
}) => {
  const { studioRequestId, dialogRequestId } = useOrderbookApprovalSeats();
  const pendingPermissions = useSelector((state: RootState) => state.cowork.pendingPermissions);
  const sessions = useSelector((state: RootState) => state.cowork.sessions);
  const currentSession = useSelector((state: RootState) => state.cowork.currentSession);
  const stagePresentedRequestIds = useSelector((state: RootState) => state.cowork.stagePresentedRequestIds);
  const cardNodes = useRef(new Map<string, HTMLDivElement>());
  const [heights, setHeights] = useState<Record<string, number>>({});
  const [viewportHeight, setViewportHeight] = useState(() => (
    typeof window === 'undefined' ? 900 : window.innerHeight
  ));
  const sessionsById = useMemo(
    () => new Map(sessions.map((session) => [session.id, session])),
    [sessions],
  );
  const ownerSurface = (entry: CoworkPermissionRequest) => entry.permissionSurface ?? coworkSurface(
    sessionsById.get(entry.sessionId) ?? (currentSession?.id === entry.sessionId ? currentSession : null));
  // Never use a private transcript title as the user's description of a task.
  const ownerTitle = (entry: CoworkPermissionRequest) => ownerSurface(entry) === 'process' && onOpenProcess
    ? processLabel?.(entry.sessionId) ?? null
    : sessionsById.get(entry.sessionId)?.title ?? null;
  const stagePresentedSet = useMemo(() => new Set(stagePresentedRequestIds), [stagePresentedRequestIds]);
  const permissions = useMemo(
    () => permissionsForOverlay(
      pendingPermissions, inlineSessionId, sessionsById, currentSession, stageSessionId, stagePresentedSet,
      studioRequestId, dialogRequestId,
    ),
    [pendingPermissions, inlineSessionId, sessionsById, currentSession, stageSessionId, stagePresentedSet, studioRequestId, dialogRequestId],
  );
  // A queued question can move to the composer or stage as an earlier
  // prompt resolves. Keep the same dialog and draft until its own request ends.
  const question = pendingPermissions.find(entry => entry.requestId === answerId && isManualQuestion(entry));
  React.useEffect(() => {
    if (answerId && !question) setAnswerId(null);
  }, [answerId, question, setAnswerId]);
  const heightMap = useMemo(() => new Map(Object.entries(heights)), [heights]);
  const availableHeight = Math.max(120, viewportHeight - OVERLAY_TOP_PX - OVERLAY_BOTTOM_PX);
  const columns = useMemo(
    () => packPermissionColumns(permissions, heightMap, availableHeight),
    [permissions, heightMap, availableHeight],
  );

  useLayoutEffect(() => {
    // A user can expand details while another timed decision is waiting.
    const measure = () => {
      const next: Record<string, number> = {};
      for (const [id, node] of cardNodes.current) {
        if (node.offsetHeight > 0) next[id] = node.offsetHeight;
      }
      setHeights(previous => Object.keys(previous).length === Object.keys(next).length
        && Object.keys(next).every(id => next[id] === previous[id]) ? previous : next);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    for (const node of cardNodes.current.values()) observer.observe(node);
    return () => observer.disconnect();
  }, [columns]);

  useLayoutEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onResize = () => setViewportHeight(window.innerHeight);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  if (!question && permissions.length === 0) return null;

  return (
    <div
      className="pointer-events-none fixed right-4 top-14 z-[90] flex flex-row-reverse items-start gap-3"
      data-cowork-permission-overlay="true"
    >
      {question && (
        <CoworkQuestionDialog
          key={question.requestId}
          permission={question}
          sessionTitle={ownerTitle(question)}
          onClose={() => setAnswerId(null)}
        />
      )}
      {columns.map((column) => (
        <div key={column[0]?.requestId ?? 'column'} className="flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-3">
          {column.map((permission) => (
            <PermissionOverlayCard
              key={permission.requestId}
              permission={permission}
              surface={ownerSurface(permission)}
              onOpenProcess={onOpenProcess}
              onOpenStudio={onOpenStudio}
              sessionTitle={ownerTitle(permission)}
              onAnswer={setAnswerId}
              registerCard={(requestId, node) => {
                if (node) cardNodes.current.set(requestId, node);
                else cardNodes.current.delete(requestId);
              }}
            />
          ))}
        </div>
      ))}
    </div>
  );
};

export default CoworkPermissionOverlay;
