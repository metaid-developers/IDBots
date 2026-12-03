import { useEffect, useRef, useState } from 'react';
import { ArrowPathIcon, ExclamationTriangleIcon, KeyIcon } from '@heroicons/react/24/outline';
import { t } from '../../i18n';
import { getMobileElectron } from '../appBridge';
import { formatDateTime } from '../format';
import { BottomSheet } from './BottomSheet';

type ChainBackupApi = Window['electron']['chainBackup'];
/** Accept receipt: fire-and-forget start, not the finished run result. */
type ChainBackupOutcome = Awaited<ReturnType<ChainBackupApi['backup']>>;
type ChainBackupRunnerStatus = NonNullable<Awaited<ReturnType<ChainBackupApi['status']>>['status']>;
type ChainBackupResult = NonNullable<ChainBackupRunnerStatus['lastResult']>;
type ChainRestoreResult = Awaited<ReturnType<ChainBackupApi['restore']>>;

interface ProgressPayload {
  phase: string;
  botName?: string;
  segmentsDone?: number;
  segmentsTotal?: number;
  resumedSegments?: number;
  retryAttempt?: number;
  retryDelayMs?: number;
  /** Present only on the terminal snapshot broadcast by the main-process run owner. */
  result?: ChainBackupResult;
}

export function formatChainBackupProgress(p: ProgressPayload): string {
  const bot = p.botName ?? 'Backup';
  if (p.retryAttempt && p.retryDelayMs) {
    return t('mobile.me.chainBackup.retryProgress', {
      bot,
      attempt: p.retryAttempt,
      seconds: Math.ceil(p.retryDelayMs / 1000),
    });
  }
  if ((p.resumedSegments ?? 0) > 0) {
    const seg =
      typeof p.segmentsDone === 'number' && typeof p.segmentsTotal === 'number'
        ? ` ${p.segmentsDone}/${p.segmentsTotal}`
        : '';
    return `${t('mobile.me.chainBackup.resumeProgress', { bot, resumed: p.resumedSegments ?? 0 })}${seg}`;
  }
  const seg =
    typeof p.segmentsDone === 'number' && typeof p.segmentsTotal === 'number'
      ? ` ${p.segmentsDone}/${p.segmentsTotal}`
      : '';
  return p.botName ? `${p.phase}: ${p.botName}${seg}` : p.phase;
}

/**
 * Mobile On-Chain Backup & Restore card inside User Profile.
 *
 * Mirrors desktop UserSettings chainBackup UX:
 * - Loads last backup time via `chainBackup.getState()`
 * - Streams live backup/restore progress via `onProgress` / `onRestoreProgress`
 * - Supports incremental backup, resumable continuation, stats, and manifest status
 * - Opens a post-backup mnemonic reminder sheet whenever new data was uploaded
 * - Uses a confirmation BottomSheet before restoring, then calls `onRestored`
 */
export function ChainBackupSection(props: {
  onOpenMnemonicBackup?: () => void;
  onRestored?: () => Promise<void> | void;
}): JSX.Element {
  const [lastRun, setLastRun] = useState<number | null>(null);
  const [backupRunning, setBackupRunning] = useState(false);
  const [restoreRunning, setRestoreRunning] = useState(false);
  const [progressText, setProgressText] = useState('');
  const [backupResult, setBackupResult] = useState<ChainBackupResult | null>(null);
  const [restoreResult, setRestoreResult] = useState<ChainRestoreResult | null>(null);
  const [statusNotice, setStatusNotice] = useState<{ ok: boolean; message: string } | null>(null);
  const [confirmRestoreOpen, setConfirmRestoreOpen] = useState(false);
  const [mnemonicReminderOpen, setMnemonicReminderOpen] = useState(false);
  // True while this card witnessed a run being accepted/adopted; gates the
  // completion notice to runs the user actually saw on this device surface.
  const backupObservedRef = useRef(false);

  const applySettled = (result: ChainBackupResult, announce: boolean) => {
    setBackupRunning(false);
    setBackupResult(result);
    setProgressText('');
    if (result.success) {
      setLastRun(Date.now());
      if (!announce) return;
      setStatusNotice({ ok: true, message: t('mobile.me.chainBackup.backupSuccess') });
      const uploadedNow = result.bots.reduce((sum, bot) => sum + bot.uploadedObjects, 0);
      const segmentsNow = result.bots.reduce((sum, bot) => sum + bot.segments, 0);
      if (uploadedNow > 0 || segmentsNow > 0) {
        setMnemonicReminderOpen(true);
      }
    } else if (!announce) {
      return;
    } else if (result.resumable) {
      setStatusNotice({ ok: false, message: t('mobile.me.chainBackup.paused') });
    } else {
      const errText = result.error ?? result.bots.find((bot) => bot.error)?.error ?? '';
      setStatusNotice({
        ok: false,
        message: errText ? `${t('mobile.me.chainBackup.backupFailed')}: ${errText}` : t('mobile.me.chainBackup.backupFailed'),
      });
    }
  };

  useEffect(() => {
    let active = true;
    let unsubBackup: (() => void) | undefined;
    let unsubRestore: (() => void) | undefined;
    try {
      const chainBackup = getMobileElectron().chainBackup;
      if (chainBackup?.onProgress) {
        unsubBackup = chainBackup.onProgress((payload) => {
          if (!active) return;
          if (payload && typeof payload === 'object' && 'result' in payload && payload.result) {
            applySettled(payload.result, backupObservedRef.current);
            backupObservedRef.current = false;
            return;
          }
          setProgressText(formatChainBackupProgress(payload));
        });
      }
      if (chainBackup?.onRestoreProgress) {
        unsubRestore = chainBackup.onRestoreProgress((payload) => {
          if (active) setProgressText(formatChainBackupProgress(payload));
        });
      }
      if (chainBackup?.getState) {
        void chainBackup
          .getState()
          .then((res) => {
            if (!active || !res?.success || !Array.isArray(res.states)) return;
            const latest = res.states.reduce((acc, item) => Math.max(acc, item.last_backup_at ?? 0), 0);
            if (latest > 0) setLastRun(latest);
          })
          .catch(() => undefined);
      }
      // Adopt the main-process run owner state: an in-flight run (started on
      // desktop or auto-resumed at boot) keeps this card in the running state
      // instead of offering a duplicate start; a result that landed while the
      // card was closed renders inline.
      if (chainBackup?.status) {
        void chainBackup
          .status()
          .then((res) => {
            if (!active || !res?.success || !res.status) return;
            if (res.status.running) {
              backupObservedRef.current = true;
              setBackupRunning(true);
              if (res.status.lastProgress) {
                setProgressText(formatChainBackupProgress(res.status.lastProgress));
              }
            } else if (res.status.lastResult) {
              applySettled(res.status.lastResult, false);
            }
          })
          .catch(() => undefined);
      }
    } catch {
      // Bridge unavailable during minimal test harnesses.
    }
    return () => {
      active = false;
      unsubBackup?.();
      unsubRestore?.();
    };
  }, []);

  const runBackup = async () => {
    if (backupRunning || restoreRunning) return;
    setBackupResult(null);
    setStatusNotice(null);
    setProgressText('');
    try {
      // Fire-and-forget: the main process owns the run from here on, so this
      // card can close (or the app can be suspended) without affecting the
      // backup. Progress and the final result arrive via chainBackup:progress.
      const outcome: ChainBackupOutcome = await getMobileElectron().chainBackup.backup();
      if (outcome.accepted || outcome.reason === 'already-running') {
        backupObservedRef.current = true;
        setBackupRunning(true);
      } else {
        setStatusNotice({
          ok: false,
          message: outcome.reason === 'no-deps'
            ? t('mobile.me.chainBackup.backupFailed')
            : `${t('mobile.me.chainBackup.backupFailed')}: ${outcome.reason ?? ''}`,
        });
      }
    } catch (error) {
      const errText = error instanceof Error ? error.message : String(error);
      setStatusNotice({
        ok: false,
        message: errText ? `${t('mobile.me.chainBackup.backupFailed')}: ${errText}` : t('mobile.me.chainBackup.backupFailed'),
      });
    }
  };

  const runRestore = async () => {
    if (backupRunning || restoreRunning) return;
    setConfirmRestoreOpen(false);
    setRestoreRunning(true);
    setRestoreResult(null);
    setStatusNotice(null);
    setProgressText('');
    try {
      const result = await getMobileElectron().chainBackup.restore();
      setRestoreResult(result);
      if (result.success) {
        setStatusNotice({ ok: true, message: t('mobile.me.chainBackup.restoreSuccess') });
        await props.onRestored?.();
      } else {
        const errText = result.error ?? result.bots.find((bot) => bot.error)?.error ?? '';
        setStatusNotice({
          ok: false,
          message: errText ? `${t('mobile.me.chainBackup.restoreFailed')}: ${errText}` : t('mobile.me.chainBackup.restoreFailed'),
        });
      }
    } catch (error) {
      const errText = error instanceof Error ? error.message : String(error);
      setStatusNotice({
        ok: false,
        message: errText ? `${t('mobile.me.chainBackup.restoreFailed')}: ${errText}` : t('mobile.me.chainBackup.restoreFailed'),
      });
    } finally {
      setRestoreRunning(false);
      setProgressText('');
    }
  };

  const busy = backupRunning || restoreRunning;
  const hasResumeOrRetry =
    backupResult !== null &&
    (backupResult.bots.some((bot) => bot.resumedSegments > 0 || bot.networkRetries > 0) ||
      (backupResult.discoveryNetworkRetries ?? 0) > 0);
  const partialRestoreWarnings =
    restoreResult?.success
      ? restoreResult.bots
          .flatMap((bot) => (bot.warnings ?? []).map((warning) => `${bot.name}: ${warning}`))
          .join('; ')
          .slice(0, 400)
      : '';

  return (
    <div className="twin-panel twin-panel-padded space-y-2.5" data-testid="profile-chain-backup-section">
      <div>
        <p className="text-sm font-semibold text-[var(--text-primary)]">{t('mobile.me.chainBackup.title')}</p>
        <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
          {t('mobile.me.chainBackup.description')}
        </p>
        <p className="mt-1.5 text-xs text-[var(--text-secondary)]" data-testid="chain-backup-last-run">
          {lastRun
            ? t('mobile.me.chainBackup.lastRun', { time: formatDateTime(lastRun) })
            : t('mobile.me.chainBackup.never')}
        </p>
      </div>

      {progressText ? (
        <p aria-live="polite" data-testid="chain-backup-progress" className="break-words text-xs text-[var(--text-secondary)]">
          {progressText}
        </p>
      ) : null}

      {statusNotice ? (
        <p
          aria-live="polite"
          data-testid="chain-backup-status"
          className={`break-words text-xs font-medium ${statusNotice.ok ? 'text-emerald-600' : 'text-red-600'}`}
        >
          {statusNotice.message}
        </p>
      ) : null}

      {backupResult ? (
        <p className="break-words text-xs text-[var(--text-secondary)]" data-testid="chain-backup-result">
          {backupResult.success
            ? t('mobile.me.chainBackup.stats', {
                uploaded: backupResult.bots.reduce((sum, bot) => sum + bot.uploadedObjects, 0),
                skipped: backupResult.bots.reduce((sum, bot) => sum + bot.skippedObjects, 0),
                segments: backupResult.bots.reduce((sum, bot) => sum + bot.segments, 0),
                cost: backupResult.totalCostSats,
              })
            : backupResult.resumable
              ? t('mobile.me.chainBackup.paused')
              : backupResult.error ?? backupResult.bots.find((bot) => bot.error)?.error ?? ''}
        </p>
      ) : null}

      {hasResumeOrRetry && backupResult ? (
        <p className="text-xs text-[var(--text-secondary)]" data-testid="chain-backup-resume-stats">
          {t('mobile.me.chainBackup.resumeStats', {
            resumed: backupResult.bots.reduce((sum, bot) => sum + bot.resumedSegments, 0),
            retries:
              backupResult.bots.reduce((sum, bot) => sum + bot.networkRetries, 0) +
              (backupResult.discoveryNetworkRetries ?? 0),
          })}
        </p>
      ) : null}

      {backupResult?.botsManifestError ? (
        <p className="break-words text-xs text-amber-600 dark:text-amber-400" data-testid="chain-backup-manifest-error">
          {t('mobile.me.chainBackup.manifestFailed', { error: backupResult.botsManifestError })}
        </p>
      ) : null}

      {backupResult?.success && backupResult.botsManifestSynced ? (
        <p className="text-xs text-[var(--text-secondary)]" data-testid="chain-backup-manifest-synced">
          {t('mobile.me.chainBackup.manifestSynced')}
        </p>
      ) : null}

      {restoreResult ? (
        <p className="break-words text-xs text-[var(--text-secondary)]" data-testid="chain-restore-result">
          {restoreResult.success
            ? t('mobile.me.chainBackup.restoreStats', {
                restored: restoreResult.bots.filter((bot) => bot.restored).length,
                imported: restoreResult.bots.reduce((sum, bot) => sum + bot.imported, 0),
              })
            : restoreResult.error ?? restoreResult.bots.find((bot) => bot.error)?.error ?? ''}
        </p>
      ) : null}

      {partialRestoreWarnings ? (
        <p className="break-words text-xs text-amber-600 dark:text-amber-400" data-testid="chain-restore-partial-warning">
          {t('mobile.me.chainBackup.restorePartial', { details: partialRestoreWarnings })}
        </p>
      ) : null}

      <div className="flex gap-2 pt-1">
        <button
          type="button"
          data-testid="chain-backup-btn"
          disabled={busy}
          onClick={() => void runBackup()}
          className="twin-button twin-button-primary flex-1"
        >
          <ArrowPathIcon className={`h-4 w-4 ${backupRunning ? 'animate-spin' : ''}`} aria-hidden />
          <span>
            {backupRunning
              ? t('mobile.me.chainBackup.backupRunning')
              : backupResult?.resumable
                ? t('mobile.me.chainBackup.continueButton')
                : t('mobile.me.chainBackup.backupButton')}
          </span>
        </button>

        <button
          type="button"
          data-testid="chain-restore-btn"
          disabled={busy}
          onClick={() => setConfirmRestoreOpen(true)}
          className="twin-button twin-button-secondary flex-1"
        >
          <ArrowPathIcon className={`h-4 w-4 ${restoreRunning ? 'animate-spin' : ''}`} aria-hidden />
          <span>
            {restoreRunning
              ? t('mobile.me.chainBackup.restoreRunning')
              : t('mobile.me.chainBackup.restoreButton')}
          </span>
        </button>
      </div>

      {confirmRestoreOpen ? (
        <BottomSheet title={t('mobile.me.chainBackup.restoreConfirmTitle')} onClose={() => setConfirmRestoreOpen(false)}>
          <div className="space-y-4" data-testid="chain-restore-confirm-sheet">
            <p className="text-sm leading-relaxed text-[var(--text-secondary)]">
              {t('mobile.me.chainBackup.restoreConfirmBody')}
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                data-testid="chain-restore-cancel"
                onClick={() => setConfirmRestoreOpen(false)}
                className="twin-button twin-button-secondary flex-1"
              >
                {t('mobile.me.chainBackup.cancel')}
              </button>
              <button
                type="button"
                data-testid="chain-restore-confirm"
                onClick={() => void runRestore()}
                className="twin-button twin-button-primary flex-1"
              >
                {t('mobile.me.chainBackup.restoreConfirmAction')}
              </button>
            </div>
          </div>
        </BottomSheet>
      ) : null}

      {mnemonicReminderOpen ? (
        <BottomSheet title={t('mobile.me.chainBackup.reminderTitle')} onClose={() => setMnemonicReminderOpen(false)}>
          <div className="space-y-3" data-testid="chain-backup-mnemonic-reminder">
            <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-800 dark:text-amber-300">
              <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
              <span>{t('mobile.me.chainBackup.reminderWarning')}</span>
            </div>
            <p className="text-sm leading-relaxed text-[var(--text-secondary)]">
              {t('mobile.me.chainBackup.reminderBody')}
            </p>
            {!props.onOpenMnemonicBackup ? (
              <p
                className="text-xs leading-relaxed text-[var(--text-secondary)]"
                data-testid="chain-backup-reminder-desktop-disabled"
              >
                {t('mobile.me.mnemonic.desktopDisabled')}
              </p>
            ) : null}
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                data-testid="chain-backup-reminder-dismiss"
                onClick={() => setMnemonicReminderOpen(false)}
                className="twin-button twin-button-secondary flex-1"
              >
                {t('mobile.me.chainBackup.reminderDismiss')}
              </button>
              {props.onOpenMnemonicBackup ? (
                <button
                  type="button"
                  data-testid="chain-backup-reminder-view"
                  onClick={() => {
                    setMnemonicReminderOpen(false);
                    props.onOpenMnemonicBackup?.();
                  }}
                  className="twin-button twin-button-primary flex-1"
                >
                  <KeyIcon className="h-4 w-4" aria-hidden />
                  <span>{t('mobile.me.chainBackup.reminderView')}</span>
                </button>
              ) : null}
            </div>
          </div>
        </BottomSheet>
      ) : null}
    </div>
  );
}
