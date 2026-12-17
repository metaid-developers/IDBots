export const DISABLE_SINGLE_INSTANCE_LOCK_ENV = 'IDBOTS_DISABLE_SINGLE_INSTANCE_LOCK';
export const ALLOW_SHARED_USER_DATA_ENV = 'IDBOTS_ALLOW_SHARED_USERDATA';
export const UPDATED_LAUNCH_ARG = '--updated';
export const STARTUP_FALLBACK_LAUNCH_ARG = '--idbots-startup-fallback';
export const DEFAULT_RELAUNCH_LOCK_RETRY_MAX_MS = 15_000;
export const DEFAULT_RELAUNCH_LOCK_RETRY_INTERVAL_MS = 250;

function isTruthy(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

export function shouldAcquireSingleInstanceLock(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isTruthy(env[DISABLE_SINGLE_INSTANCE_LOCK_ENV]);
}

/**
 * Lock-disabled + non-isolated userData is a two-instance hazard: both
 * instances run the same bot identity and daemons over one data directory,
 * colliding on the DSH session write locks (every turn for a session owned
 * by the other instance fails with 'session "…" is already owned by an
 * active write handle') and resetting each other's in-flight worker attempts
 * during startup recovery. Refuse to boot unless the operator explicitly
 * opts into the unsafe mode.
 */
export function shouldRefuseSharedUserData(env: NodeJS.ProcessEnv = process.env): boolean {
  if (shouldAcquireSingleInstanceLock(env)) {
    return false;
  }
  // Either override isolates this instance's userData: resolveRuntimeDataPaths
  // derives userData from the app-data override when no explicit one is set.
  if (env.IDBOTS_USER_DATA_PATH?.trim() || env.IDBOTS_APP_DATA_PATH?.trim()) {
    return false;
  }
  return !isTruthy(env[ALLOW_SHARED_USER_DATA_ENV]);
}

export function shouldRetrySingleInstanceLock(argv: readonly string[] = process.argv): boolean {
  return argv.includes(UPDATED_LAUNCH_ARG) || argv.includes(STARTUP_FALLBACK_LAUNCH_ARG);
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // Fallback only if SharedArrayBuffer is unavailable in a custom test harness.
    }
  }
}

export interface AcquireSingleInstanceLockOptions {
  requestLock: () => boolean;
  argv?: readonly string[];
  maxWaitMs?: number;
  retryIntervalMs?: number;
  sleep?: (ms: number) => void;
  now?: () => number;
  onRetry?: (attempt: number, elapsedMs: number) => void;
}

export interface AcquireSingleInstanceLockResult {
  acquired: boolean;
  attempts: number;
}

/**
 * Acquire Electron's single-instance lock, retrying for up to ~15s when the
 * process was relaunched by the Windows NSIS updater (`--updated`) or by
 * pre-show GPU fallback recovery (`--idbots-startup-fallback`).
 *
 * After an update, the newly launched `IDBots.exe --updated` can start while
 * the exiting old instance is still finishing its `before-quit` cleanup
 * (up to UPDATE_CLEANUP_TIMEOUT_MS = 15s) or while Windows finishes tearing
 * down Chromium's ProcessSingleton handle. Without bounded retries, the new
 * instance loses the lock immediately and exits silently, leaving no running
 * app. Normal user launches never retry (zero delay for focusing an existing
 * window).
 */
export function acquireSingleInstanceLockWithRetry(
  options: AcquireSingleInstanceLockOptions,
): AcquireSingleInstanceLockResult {
  if (options.requestLock()) {
    return { acquired: true, attempts: 1 };
  }
  const argv = options.argv ?? process.argv;
  if (!shouldRetrySingleInstanceLock(argv)) {
    return { acquired: false, attempts: 1 };
  }

  const maxWaitMs = Math.max(0, options.maxWaitMs ?? DEFAULT_RELAUNCH_LOCK_RETRY_MAX_MS);
  const retryIntervalMs = Math.max(1, options.retryIntervalMs ?? DEFAULT_RELAUNCH_LOCK_RETRY_INTERVAL_MS);
  const sleep = options.sleep ?? sleepSync;
  const now = options.now ?? Date.now;
  const startedAt = now();
  let attempts = 1;

  while (true) {
    const elapsedMs = now() - startedAt;
    const remainingMs = maxWaitMs - elapsedMs;
    if (remainingMs <= 0) {
      return { acquired: false, attempts };
    }
    const waitMs = Math.min(retryIntervalMs, remainingMs);
    options.onRetry?.(attempts, elapsedMs);
    sleep(waitMs);
    attempts += 1;
    if (options.requestLock()) {
      return { acquired: true, attempts };
    }
  }
}
