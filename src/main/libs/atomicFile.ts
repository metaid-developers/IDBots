import fs from 'fs';

const WINDOWS_TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WINDOWS_RENAME_RETRY_DELAYS_MS = [25, 50, 100, 150, 200] as const;

export interface AtomicFileWriteDeps {
  writeFileSync?: typeof fs.writeFileSync;
  renameSync?: typeof fs.renameSync;
  unlinkSync?: typeof fs.unlinkSync;
  existsSync?: typeof fs.existsSync;
  mode?: number;
  platform?: NodeJS.Platform;
  sleep?: (ms: number) => void;
}

function defaultSleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // Fallback only if SharedArrayBuffer is unavailable.
    }
  }
}

function isWindowsTransientRenameError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';
  return WINDOWS_TRANSIENT_RENAME_CODES.has(code);
}

export function writeFileAtomicSync(
  filePath: string,
  data: NodeJS.ArrayBufferView,
  deps: AtomicFileWriteDeps = {},
): void {
  const writeFileSync = deps.writeFileSync ?? fs.writeFileSync;
  const renameSync = deps.renameSync ?? fs.renameSync;
  const unlinkSync = deps.unlinkSync ?? fs.unlinkSync;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const platform = deps.platform ?? process.platform;
  const sleep = deps.sleep ?? defaultSleepSync;
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let renamed = false;

  try {
    if (deps.mode !== undefined && platform !== 'win32') {
      writeFileSync(tempPath, data, { mode: deps.mode });
    } else {
      writeFileSync(tempPath, data);
    }

    // On Windows, Defender real-time scanning or Search Indexer can briefly
    // hold a handle on the target file, causing renameSync to fail with
    // EPERM/EBUSY/EACCES. Retry transiently before giving up and unlinking.
    const maxRetries = platform === 'win32' ? WINDOWS_RENAME_RETRY_DELAYS_MS.length : 0;
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tempPath, filePath);
        renamed = true;
        break;
      } catch (error) {
        if (attempt >= maxRetries || !isWindowsTransientRenameError(error)) {
          throw error;
        }
        sleep(WINDOWS_RENAME_RETRY_DELAYS_MS[attempt]);
      }
    }
  } finally {
    if (!renamed && existsSync(tempPath)) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Best effort cleanup; preserving the original target is the important part.
      }
    }
  }
}
