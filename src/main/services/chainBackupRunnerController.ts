import { runChainBackup } from './chainBackupService';
import type { ChainBackupProgress, ChainBackupResult, RunChainBackupDeps } from './chainBackupService';
import { isChainBackupNetworkError } from './chainBackupPublication';
import { listActiveChainBackupRuns } from './chainBackupRunStore';
import type { SqliteDatabase } from '../sqliteTypes';
import type { MetabotStore } from '../metabotStore';

/**
 * Ownership of a chain backup run lives here, in the main process, instead of
 * in the renderer component that happened to click the button (the pre-fix
 * defect: `chainBackup:backup` awaited `runChainBackup` to completion and the
 * awaiting promise lived in `UserSettings` component state, so closing the
 * settings page annihilated the only "is running" signal and re-opening it
 * showed an idle UI with no way to observe or finish the run).
 *
 * The controller is deliberately Electron-free: it stores no window or
 * webContents reference, so renderer teardown (settings page unmount, window
 * close) cannot reach a run in flight, and plain-node tests can exercise the
 * whole state machine without spawning Electron.
 */

export type ChainBackupRunSource = 'manual' | 'auto-resume';

export interface ChainBackupRunnerStatus {
  running: boolean;
  source: ChainBackupRunSource | null;
  startedAt: number | null;
  /** Most recent progress payload of the active (or last) run. */
  lastProgress: ChainBackupProgress | null;
  lastResult: ChainBackupResult | null;
  lastError: string | null;
}

export interface ChainBackupStartOutcome {
  started: boolean;
  reason?: 'already-running' | 'no-deps';
  status: ChainBackupRunnerStatus;
}

export interface ChainBackupRunnerControllerDeps {
  /** Fresh RunChainBackupDeps per attempt; null while the store is not ready. */
  getRunDeps: () => Omit<RunChainBackupDeps, 'onProgress'> | null;
  /** Runs once before each backup attempt (identity funding gate). */
  beforeRun?: () => Promise<void>;
  onProgress?: (progress: ChainBackupProgress) => void;
  onSettled?: (status: ChainBackupRunnerStatus) => void;
  runImpl?: typeof runChainBackup;
  now?: () => number;
  log?: (message: string) => void;
}

const DEFAULT_RUN_IMPL = runChainBackup;

export function createChainBackupRunnerController(deps: ChainBackupRunnerControllerDeps) {
  const runImpl = deps.runImpl ?? DEFAULT_RUN_IMPL;
  const now = deps.now ?? Date.now;
  let running = false;
  let source: ChainBackupRunSource | null = null;
  let startedAt: number | null = null;
  let lastProgress: ChainBackupProgress | null = null;
  let lastResult: ChainBackupResult | null = null;
  let lastError: string | null = null;

  const getStatus = (): ChainBackupRunnerStatus => ({
    running,
    source,
    startedAt,
    lastProgress,
    lastResult,
    lastError,
  });

  const settle = (result: ChainBackupResult) => {
    lastResult = result;
    lastError = result.success ? null : (result.error ?? null);
    running = false;
    source = null;
    startedAt = null;
    deps.onSettled?.(getStatus());
  };

  /**
   * Fire-and-forget: returns before the backup finishes (usually before it
   * starts its first segment upload). A second start while a run is active is
   * refused, so the "close page, reopen, click again" path can never spawn a
   * concurrent duplicate run the way the pre-fix handler allowed.
   */
  const start = (runSource: ChainBackupRunSource): ChainBackupStartOutcome => {
    if (running) {
      return { started: false, reason: 'already-running', status: getStatus() };
    }
    const runDeps = deps.getRunDeps();
    if (!runDeps) {
      return { started: false, reason: 'no-deps', status: getStatus() };
    }
    running = true;
    source = runSource;
    startedAt = now();
    lastProgress = null;
    void (async () => {
      try {
        await deps.beforeRun?.();
        const result = await runImpl({ ...runDeps, onProgress: (progress) => {
          lastProgress = progress;
          deps.onProgress?.(progress);
        } });
        deps.log?.(`[ChainBackup] backup settled: success=${result.success} bots=${result.bots.length} costSats=${result.totalCostSats} error=${result.error ?? 'none'}`);
        settle(result);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        deps.log?.(`[ChainBackup] backup crashed: ${message}`);
        settle({ success: false, bots: [], totalBytes: 0, totalCostSats: 0, error: message });
      }
    })();
    return { started: true, status: getStatus() };
  };

  return { start, getStatus, isRunning: () => running };
}

export type ChainBackupRunnerController = ReturnType<typeof createChainBackupRunnerController>;

/** Default controller used by the main process (one singleton per boot). */
let defaultController: ChainBackupRunnerController | null = null;

export function getChainBackupRunnerController(
  deps: ChainBackupRunnerControllerDeps,
): ChainBackupRunnerController {
  if (!defaultController) defaultController = createChainBackupRunnerController(deps);
  return defaultController;
}

export function resetChainBackupRunnerControllerForTests(): void {
  defaultController = null;
}

/** `last_error` value `runChainBackup` records when a run gives up on network errors. */
const NETWORK_PAUSED_ERROR = 'BACKUP_NETWORK_PAUSED';

/**
 * Whether an 'active' run row was left unfinished by something the boot hook
 * may resume on its own: the process went away mid-run (`last_error` never
 * set), the run paused on network errors, or it died while retrying one. A run
 * that stopped on any other error (insufficient balance, missing identity, a
 * rejected pin) is waiting on something only the user can clear, so it stays
 * with the explicit click — as before the background runner existed — instead
 * of being retried, and eventually paid for, at every launch.
 */
export function isInterruptedChainBackupRunError(lastError: string | null): boolean {
  if (!lastError) return true;
  if (lastError === NETWORK_PAUSED_ERROR) return true;
  // The manifest step records each failed attempt's message before it retries,
  // so a crash inside that retry window leaves a raw network error here.
  return isChainBackupNetworkError(new Error(lastError));
}

/**
 * True when the run store still holds an 'active' run row for a bot that
 * still exists AND that run was interrupted rather than failed — the durable
 * signal that a previous backup was cut short (app quit mid-run, network
 * pause, crash). Drives the boot-time auto-resume; with no such row the app
 * never auto-starts a backup. Stale rows of deleted bots never count: resuming
 * them would mean a brand-new backup for unrelated bots, which the boot hook
 * must not do.
 */
export function hasResumableChainBackupRuns(db: SqliteDatabase, metabotStore: MetabotStore): boolean {
  const liveGids = new Set(
    metabotStore
      .listMetabots()
      .filter((bot) => bot.metabot_type !== 'welcome' && (bot.globalmetaid ?? '').trim())
      .map((bot) => (bot.globalmetaid ?? '').trim()),
  );
  if (liveGids.size === 0) return false;
  return listActiveChainBackupRuns(db).some(
    (run) => liveGids.has(run.bot_globalmetaid) && isInterruptedChainBackupRunError(run.last_error),
  );
}
