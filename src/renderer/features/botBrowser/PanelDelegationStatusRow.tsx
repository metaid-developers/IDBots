import React, { useEffect, useState } from 'react';
import { OpenWorkerProcess } from '../../components/activityCenter/activityNavigation';
import { i18nService } from '../../services/i18n';
import { getDefaultMetabotAvatarUrl } from '../../utils/rendererAssetPaths';
import { toRenderableAvatarSource } from '../../utils/avatarSource';
import NftAvatarFrame from '../../components/metabots/NftAvatarFrame';
import { parseNftAvatarReference } from '../../components/metabots/nftAvatarPresentation.js';
import {
  buildPanelDelegationStatusCopy,
  delegationStatusLabel,
  formatPanelDelegationElapsed,
  type PanelOpenDelegation,
} from './panelDelegationStatus';

const DEFAULT_BOT_AVATAR = getDefaultMetabotAvatarUrl();

/** Elapsed label refresh cadence — minute-granularity copy needs no more. */
const TICK_INTERVAL_MS = 30_000;

/**
 * Idle-session worker status row (C2): sits at the reply position where the
 * streaming indicator would be, reusing its visual language — the session
 * bot-avatar ring slot now carries the WORKER's avatar, line 1 names the
 * work in progress, line 2 promises the twin's review on return. When the
 * process is available, the row links to its execution in Studio.
 */
export const PanelDelegationStatusRow: React.FC<{
  delegations: readonly PanelOpenDelegation[];
  /** Session bot name for the "will check it and report" second line. */
  twinName?: string | null;
  /** Opens the worker session in BotWorks; absent = the row is not clickable. */
  onOpenWorkerSession?: (workerSessionId: string, attemptId?: string) => void;
}> = ({ delegations, twinName = null, onOpenWorkerSession }) => {
  const openProcess = React.useContext(OpenWorkerProcess);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), TICK_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, []);

  const copy = buildPanelDelegationStatusCopy(delegations, twinName, i18nService.getLanguage(), now);
  if (!copy) return null;

  const rawRef = copy.primary.workerAvatarRef ?? null;
  const rawAvatar = copy.primary.workerAvatar ?? null;
  const fallbackImgSrc = toRenderableAvatarSource(rawAvatar) ?? DEFAULT_BOT_AVATAR;
  const avatarSrc = parseNftAvatarReference(rawRef)
    ? rawRef
    : parseNftAvatarReference(rawAvatar)
      ? rawAvatar
      : fallbackImgSrc;
  const workerSessionId = copy.primary.workerSessionId || '';
  const canOpen = (item: PanelOpenDelegation) => Boolean(item.workerSessionId || (openProcess && item.attemptId));
  const clickable = Boolean(canOpen(copy.primary) && onOpenWorkerSession);

  const body = (
    <>
      <span className="assistant-activity-avatar-ring relative h-8 w-8 shrink-0">
        <NftAvatarFrame
          avatar={avatarSrc}
          frameClassName="h-8 w-8 rounded-full"
          fallback={<img src={fallbackImgSrc} alt="" className="h-8 w-8 rounded-full object-cover" />}
        />
      </span>
      <span className="min-w-0">
        <span className="assistant-status-shimmer dark:text-claude-darkText text-claude-text block truncate text-sm">
          {copy.line1}
        </span>
        <span className="mt-0.5 block truncate text-xs dark:text-claude-darkTextSecondary text-claude-textSecondary">
          {copy.line2}
        </span>
      </span>
    </>
  );

  const rowClassName = `flex items-start gap-2.5 pt-2 pb-1 ${clickable ? 'w-full cursor-pointer rounded-lg text-left hover:bg-claude-surfaceHover/60 dark:hover:bg-claude-darkSurfaceHover/60' : ''}`;
  if (delegations.length > 1) {
    const language = i18nService.getLanguage();
    const zh = language === 'zh';
    return (
      <details className="min-w-0" data-activity="delegation-waiting">
        <summary className="flex cursor-pointer items-center gap-2 rounded-lg hover:bg-claude-surfaceHover/60 dark:hover:bg-claude-darkSurfaceHover/60">
          <span className="flex min-w-0 flex-1 items-start gap-2.5 py-2">{body}</span>
          <span className="shrink-0 text-xs opacity-70">{zh ? '分工' : 'Details'} ⌄</span>
        </summary>
        <ul className="max-h-44 space-y-2 overflow-y-auto pb-2 pl-10 text-xs">
          {delegations.map(item => (
            <li key={item.attemptId}>
              {canOpen(item) && onOpenWorkerSession && (
                <button type="button" className="float-right ml-2 text-sky-600 hover:underline"
                  onClick={() => onOpenWorkerSession(item.workerSessionId ?? '',item.attemptId)}>
                  {zh ? '查看执行记录' : 'View execution'}
                </button>
              )}
              <strong>{item.workerName || 'Bot #' + item.workerMetabotId}</strong>
              {' · '}{delegationStatusLabel(item, zh)}
              {' · '}{formatPanelDelegationElapsed(now - item.startedAt, language)}
              <p className="break-words opacity-75">{item.title}</p>
            </li>
          ))}
        </ul>
      </details>
    );
  }
  if (clickable && onOpenWorkerSession) {
    return (
      <button
        type="button"
        onClick={() => onOpenWorkerSession(workerSessionId, copy.primary.attemptId)}
        className={rowClassName}
        title={i18nService.getLanguage() === 'zh' ? '查看任务执行记录' : 'View task execution'}
        data-activity="delegation-waiting"
      >
        {body}
      </button>
    );
  }
  return (
    <div className={rowClassName} role="status" aria-live="polite" data-activity="delegation-waiting">
      {body}
    </div>
  );
};
