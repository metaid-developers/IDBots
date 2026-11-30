import fs from 'fs';
import os from 'os';
import path from 'path';
import { writeFileAtomicSync } from './atomicFile';
import { isServerMode, resolveServerWorkspacePath } from '../server/serverMode';

export const DEFAULT_STARTUP_PROXY_TIMEOUT_MS = 3_000;
export const DEFAULT_SQLITE_OPEN_MAX_RETRIES = 2;
export const DEFAULT_SQLITE_OPEN_RETRY_DELAY_MS = 200;
export const STARTUP_GPU_FALLBACK_FILENAME = 'startup-gpu-fallback.json';
export const STARTUP_FALLBACK_CLI_FLAG = '--idbots-startup-fallback';
export const READY_TO_SHOW_FALLBACK_AFTER_LOAD_MS = 5_000;

let activeDefaultWorkspaceOverride: string | null = null;

export interface EnsureDefaultWorkspaceOptions {
  homeDir?: string;
  userDataPath: string;
  env?: NodeJS.ProcessEnv;
  fsImpl?: Pick<typeof fs, 'existsSync' | 'mkdirSync'>;
  log?: (message: string) => void;
  warn?: (message: string, error?: unknown) => void;
}

export interface EnsureDefaultWorkspaceResult {
  directory: string;
  usedFallback: boolean;
}

/**
 * Resolve the active default workspace directory. Healthy desktop installs
 * always return ~/idbots/project; only when startup hit a blocked home folder
 * (e.g. Windows Controlled Folder Access or broken profile path) does this
 * return the fallback directory under userData.
 */
export function getActiveDefaultWorkspaceDir(options?: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = options?.env ?? process.env;
  if (!isServerMode(env) && activeDefaultWorkspaceOverride) {
    return activeDefaultWorkspaceOverride;
  }
  const homeDir = options?.homeDir ?? os.homedir();
  return resolveServerWorkspacePath(path.join(homeDir, 'idbots', 'project'), env);
}

export function resetActiveDefaultWorkspaceDirForTests(): void {
  activeDefaultWorkspaceOverride = null;
}

export function ensureResilientDefaultWorkspaceDir(
  options: EnsureDefaultWorkspaceOptions,
): EnsureDefaultWorkspaceResult {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const fsImpl = options.fsImpl ?? fs;
  const log = options.log ?? (() => {});
  const warn = options.warn ?? (() => {});

  const primaryDir = resolveServerWorkspacePath(path.join(homeDir, 'idbots', 'project'), env);
  try {
    if (!fsImpl.existsSync(primaryDir)) {
      fsImpl.mkdirSync(primaryDir, { recursive: true });
      log(`Created default project directory: ${primaryDir}`);
    }
    if (!isServerMode(env)) {
      activeDefaultWorkspaceOverride = null;
    }
    return { directory: primaryDir, usedFallback: false };
  } catch (primaryError) {
    if (isServerMode(env)) {
      throw primaryError;
    }
    const fallbackDir = path.join(options.userDataPath, 'workspace', 'project');
    warn(
      `[Startup] Failed to create default project directory at "${primaryDir}"; falling back to "${fallbackDir}".`,
      primaryError,
    );
    try {
      if (!fsImpl.existsSync(fallbackDir)) {
        fsImpl.mkdirSync(fallbackDir, { recursive: true });
        log(`Created fallback project directory: ${fallbackDir}`);
      }
      activeDefaultWorkspaceOverride = fallbackDir;
      return { directory: fallbackDir, usedFallback: true };
    } catch (fallbackError) {
      warn(
        `[Startup] Failed to create fallback project directory at "${fallbackDir}"; continuing startup with userData directory.`,
        fallbackError,
      );
      activeDefaultWorkspaceOverride = options.userDataPath;
      return { directory: options.userDataPath, usedFallback: true };
    }
  }
}

export interface RunBoundedStartupStepOptions {
  label: string;
  timeoutMs?: number;
  run: () => Promise<void>;
  warn?: (message: string, error?: unknown) => void;
}

/**
 * Run a non-fatal async pre-window startup step (such as WinINET/system proxy
 * resolution) with a hard ceiling so a wedged OS subsystem never prevents the
 * desktop window from opening.
 */
export async function runBoundedStartupStep(
  options: RunBoundedStartupStepOptions,
): Promise<'completed' | 'timed-out' | 'failed'> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_STARTUP_PROXY_TIMEOUT_MS;
  const warn = options.warn ?? (() => {});
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearStepTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  let runPromise: Promise<'completed' | 'failed'>;
  try {
    runPromise = Promise.resolve(options.run())
      .then((): 'completed' => {
        clearStepTimer();
        return 'completed';
      })
      .catch((error: unknown): 'failed' => {
        clearStepTimer();
        warn(
          timedOut
            ? `[Startup] ${options.label} rejected after timeout; startup already continued.`
            : `[Startup] ${options.label} failed; continuing startup.`,
          error,
        );
        return 'failed';
      });
  } catch (syncError) {
    warn(`[Startup] ${options.label} threw synchronously; continuing startup.`, syncError);
    return 'failed';
  }

  const timeoutPromise = new Promise<'timed-out'>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      timer = null;
      warn(`[Startup] ${options.label} did not settle within ${timeoutMs}ms; continuing startup in background.`);
      resolve('timed-out');
    }, timeoutMs);
    timer.unref?.();
  });

  return Promise.race([runPromise, timeoutPromise]);
}

function getFileSizeOrZero(
  fsImpl: Pick<typeof fs, 'existsSync' | 'statSync'>,
  targetPath: string,
): number {
  try {
    if (!fsImpl.existsSync(targetPath)) {
      return 0;
    }
    return fsImpl.statSync(targetPath).size;
  } catch {
    return 0;
  }
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

export interface OpenNativeSqliteWithRetryOptions<T> {
  dbPath: string;
  openNative: (dbPath: string) => T | null;
  fsImpl?: Pick<typeof fs, 'existsSync' | 'statSync'>;
  maxRetries?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  warn?: (message: string, error?: unknown) => void;
}

/**
 * Open the native SQLite database with brief bounded retries for transient
 * antivirus/Defender file-scan locks on Windows.
 *
 * Safety rule for user data:
 * - If the database file already held user data (>0 bytes) or has a non-empty
 *   `-wal` journal, NEVER fall back to sql.js on open failure (sql.js ignores
 *   `-wal` and would risk losing uncheckpointed data or clobbering a locked DB).
 *   Rethrow so the startup fatal handler reports the error cleanly.
 * - Only when no pre-existing database data and no `-wal` journal exist (fresh
 *   install) do we return `null` after retries so SqliteStore falls through to
 *   the sql.js WASM backend.
 */
export async function openNativeSqliteWithRetry<T>(
  options: OpenNativeSqliteWithRetryOptions<T>,
): Promise<T | null> {
  const fsImpl = options.fsImpl ?? fs;
  const maxRetries = options.maxRetries ?? DEFAULT_SQLITE_OPEN_MAX_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_SQLITE_OPEN_RETRY_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;
  const warn = options.warn ?? (() => {});

  const isMemoryDb = options.dbPath === ':memory:';
  const hadPreExistingDb = !isMemoryDb && getFileSizeOrZero(fsImpl, options.dbPath) > 0;
  const hadPreExistingWal = !isMemoryDb && getFileSizeOrZero(fsImpl, `${options.dbPath}-wal`) > 0;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return options.openNative(options.dbPath);
    } catch (error) {
      lastError = error;
      if (attempt < maxRetries) {
        warn(
          `[SqliteStore] Native SQLite open failed on attempt ${attempt + 1}/${maxRetries + 1} for "${options.dbPath}"; retrying in ${retryDelayMs}ms.`,
          error,
        );
        await sleep(retryDelayMs);
      }
    }
  }

  const hasUnmergedWal = hadPreExistingWal || (!isMemoryDb && getFileSizeOrZero(fsImpl, `${options.dbPath}-wal`) > 0);
  if (!hadPreExistingDb && !hasUnmergedWal) {
    warn(
      `[SqliteStore] Native SQLite open failed on fresh database "${options.dbPath}"; falling back to sql.js backend.`,
      lastError,
    );
    return null;
  }

  throw lastError;
}

export function extractStartupErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name || 'Unknown startup error';
  }
  if (typeof error === 'string' && error.trim()) {
    return error.trim();
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function isIntentionalStartupExitError(
  error: unknown,
  options?: { isQuitting?: boolean },
): boolean {
  if (options?.isQuitting) {
    return true;
  }
  const message = extractStartupErrorMessage(error);
  return message.includes('data-guard: quit');
}

const MAX_DIALOG_ERROR_CHARS = 600;

export function formatFatalStartupErrorDialog(options: {
  error: unknown;
  logFilePath?: string | null;
}): { title: string; message: string } {
  const rawReason = extractStartupErrorMessage(options.error).trim();
  const reason = rawReason.length > MAX_DIALOG_ERROR_CHARS
    ? `${rawReason.slice(0, MAX_DIALOG_ERROR_CHARS)}...`
    : (rawReason || 'Unknown initialization error');

  const lines = [
    'IDBots encountered an unexpected error during startup and had to close.',
    '',
    `Reason: ${reason}`,
  ];
  const logPath = options.logFilePath?.trim();
  if (logPath) {
    lines.push('', `Log file: ${logPath}`);
  }
  return {
    title: 'IDBots Failed to Start',
    message: lines.join('\n'),
  };
}

export interface HandleFatalStartupErrorOptions {
  error: unknown;
  isQuitting?: boolean;
  isServerMode?: boolean;
  logFilePath?: string | null;
  logError?: (message: string, error: unknown) => void;
  diagLog?: (event: string, payload: Record<string, unknown>) => void;
  showErrorBox?: (title: string, content: string) => void;
  exitApp: (code: number) => void;
}

export function handleFatalStartupError(
  options: HandleFatalStartupErrorOptions,
): 'ignored' | 'exited' {
  if (isIntentionalStartupExitError(options.error, { isQuitting: options.isQuitting })) {
    return 'ignored';
  }

  const reason = extractStartupErrorMessage(options.error);
  const stack = options.error instanceof Error ? options.error.stack : undefined;
  options.logError?.('[Startup] Fatal initialization error:', options.error);
  options.diagLog?.('startup-fatal', {
    reason,
    stack: stack ?? null,
  });

  if (!options.isServerMode) {
    const dialogCopy = formatFatalStartupErrorDialog({
      error: options.error,
      logFilePath: options.logFilePath,
    });
    try {
      options.showErrorBox?.(dialogCopy.title, dialogCopy.message);
    } catch {
      // Never let a dialog failure block clean process exit and lock release.
    }
  }

  options.exitApp(1);
  return 'exited';
}

export interface SecondInstanceState {
  isServerMode: boolean;
  hasLiveMainWindow: boolean;
  hasOtherLiveWindow: boolean;
  didPassInitialWindowCreation: boolean;
  isStoreReady: boolean;
}

export type SecondInstanceAction =
  | 'ignore'
  | 'focus-existing'
  | 'adopt-and-focus-existing'
  | 'create-window'
  | 'defer-show-until-ready';

export function resolveSecondInstanceAction(state: SecondInstanceState): SecondInstanceAction {
  if (state.isServerMode) {
    return 'ignore';
  }
  if (state.hasLiveMainWindow) {
    return 'focus-existing';
  }
  if (state.hasOtherLiveWindow) {
    return 'adopt-and-focus-existing';
  }
  if (state.didPassInitialWindowCreation && state.isStoreReady) {
    return 'create-window';
  }
  return 'defer-show-until-ready';
}

export interface StartupGpuFallbackMarker {
  version: 1;
  electronVersion: string;
  reason: string;
  createdAt: string;
}

export function resolveStartupGpuFallbackMarkerPath(userDataPath: string): string {
  return path.join(userDataPath, STARTUP_GPU_FALLBACK_FILENAME);
}

export function readStartupGpuFallbackMarker(
  userDataPath: string,
  currentElectronVersion: string,
  fsImpl: Pick<typeof fs, 'existsSync' | 'readFileSync'> = fs,
): StartupGpuFallbackMarker | null {
  try {
    const markerPath = resolveStartupGpuFallbackMarkerPath(userDataPath);
    if (!fsImpl.existsSync(markerPath)) {
      return null;
    }
    const parsed = JSON.parse(fsImpl.readFileSync(markerPath, 'utf8')) as Partial<StartupGpuFallbackMarker> | null;
    if (
      !parsed ||
      parsed.version !== 1 ||
      typeof parsed.electronVersion !== 'string' ||
      parsed.electronVersion !== currentElectronVersion ||
      typeof parsed.reason !== 'string' ||
      !parsed.reason.trim()
    ) {
      return null;
    }
    return {
      version: 1,
      electronVersion: parsed.electronVersion,
      reason: parsed.reason.trim(),
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
    };
  } catch {
    return null;
  }
}

export function writeStartupGpuFallbackMarker(
  userDataPath: string,
  input: { electronVersion: string; reason: string; createdAt?: string },
  fsImpl: Pick<typeof fs, 'mkdirSync' | 'writeFileSync' | 'renameSync' | 'unlinkSync' | 'existsSync'> = fs,
): boolean {
  try {
    fsImpl.mkdirSync(userDataPath, { recursive: true });
    const markerPath = resolveStartupGpuFallbackMarkerPath(userDataPath);
    const payload: StartupGpuFallbackMarker = {
      version: 1,
      electronVersion: input.electronVersion,
      reason: input.reason.trim() || 'crashed',
      createdAt: input.createdAt ?? new Date().toISOString(),
    };
    writeFileAtomicSync(
      markerPath,
      Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8'),
      {
        writeFileSync: fsImpl.writeFileSync,
        renameSync: fsImpl.renameSync,
        unlinkSync: fsImpl.unlinkSync,
        existsSync: fsImpl.existsSync,
      },
    );
    return true;
  } catch {
    return false;
  }
}

export interface EarlyStartupFallbackDecision {
  active: boolean;
  reason: string | null;
  disableHardwareAcceleration: boolean;
  disableRendererCodeIntegrity: boolean;
  disableSandbox: boolean;
}

export function resolveEarlyStartupRenderingFallback(options: {
  userDataPath: string;
  electronVersion: string;
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fsImpl?: Pick<typeof fs, 'existsSync' | 'readFileSync'>;
}): EarlyStartupFallbackDecision {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv;
  const platform = options.platform ?? process.platform;

  if (
    isServerMode(env) ||
    env.IDBOTS_FORCE_GPU === '1' ||
    env.IDBOTS_FORCE_GPU === 'true'
  ) {
    return {
      active: false,
      reason: null,
      disableHardwareAcceleration: false,
      disableRendererCodeIntegrity: false,
      disableSandbox: false,
    };
  }

  const marker = readStartupGpuFallbackMarker(options.userDataPath, options.electronVersion, options.fsImpl);
  const hasCliFlag = argv.includes(STARTUP_FALLBACK_CLI_FLAG);
  if (!marker && !hasCliFlag) {
    return {
      active: false,
      reason: null,
      disableHardwareAcceleration: false,
      disableRendererCodeIntegrity: false,
      disableSandbox: false,
    };
  }

  const reason = marker?.reason ?? 'cli-fallback';
  const isWindows = platform === 'win32';
  const disableRendererCodeIntegrity =
    isWindows && (reason === 'integrity-failure' || reason === 'launch-failed');
  const disableSandbox = isWindows && reason === 'launch-failed';

  return {
    active: true,
    reason,
    disableHardwareAcceleration: true,
    disableRendererCodeIntegrity,
    disableSandbox,
  };
}

export function buildSafeFallbackRelaunchArgs(argvWithoutExec: string[]): string[] {
  const filtered = argvWithoutExec.filter((arg) => arg !== STARTUP_FALLBACK_CLI_FLAG);
  filtered.push(STARTUP_FALLBACK_CLI_FLAG);
  return filtered;
}

const FATAL_PRE_SHOW_RENDERER_REASONS = new Set([
  'crashed',
  'launch-failed',
  'integrity-failure',
  'oom',
  'gpu-dead',
  'abnormal-exit',
]);

export type PreShowCrashDecision =
  | { type: 'ignore' }
  | { type: 'reload-once'; reason: string }
  | { type: 'relaunch-with-fallback'; reason: string; exitCode?: number }
  | { type: 'fatal-exit'; reason: string; exitCode?: number };

export class PreShowCrashRecoveryController {
  private readonly enabled: boolean;
  private readonly fallbackAlreadyActive: boolean;
  private hasShownAnyWindow = false;
  private preShowCrashCount = 0;
  private recoveryTriggered = false;

  constructor(options: { enabled: boolean; fallbackAlreadyActive: boolean }) {
    this.enabled = options.enabled;
    this.fallbackAlreadyActive = options.fallbackAlreadyActive;
  }

  markWindowReadyToShow(): void {
    this.hasShownAnyWindow = true;
  }

  isRecoveryTriggered(): boolean {
    return this.recoveryTriggered;
  }

  recordPreShowRendererGone(
    details: { reason?: string; exitCode?: number },
    context?: { isQuitting?: boolean },
  ): PreShowCrashDecision {
    if (!this.enabled || this.hasShownAnyWindow || this.recoveryTriggered || context?.isQuitting) {
      return { type: 'ignore' };
    }
    const reason = String(details.reason ?? '').trim();
    if (!FATAL_PRE_SHOW_RENDERER_REASONS.has(reason)) {
      return { type: 'ignore' };
    }

    this.preShowCrashCount += 1;
    if (this.preShowCrashCount === 1) {
      return { type: 'reload-once', reason };
    }

    this.recoveryTriggered = true;
    if (!this.fallbackAlreadyActive) {
      return {
        type: 'relaunch-with-fallback',
        reason,
        exitCode: details.exitCode,
      };
    }

    return {
      type: 'fatal-exit',
      reason,
      exitCode: details.exitCode,
    };
  }
}

export function formatPreShowRendererCrashDialog(options: {
  reason: string;
  exitCode?: number;
  logFilePath?: string | null;
}): { title: string; message: string } {
  const codeSuffix = typeof options.exitCode === 'number' ? ` (exit code: ${options.exitCode})` : '';
  const lines = [
    'IDBots could not open its main window because the renderer process terminated repeatedly during startup.',
    '',
    `Reason: ${options.reason}${codeSuffix}`,
    '',
    'If antivirus, endpoint protection, or graphics hook software is running, try adding IDBots to its exclusions and launch IDBots again.',
  ];
  const logPath = options.logFilePath?.trim();
  if (logPath) {
    lines.push('', `Log file: ${logPath}`);
  }
  return {
    title: 'IDBots Failed to Start',
    message: lines.join('\n'),
  };
}
