/**
 * Dynamic filesystem confinement policy for Desktop Remote Access (CR-DESK-001 §7.2).
 *
 * Computes the allowed `GatewayPaths` roots dynamically on every remote request:
 * - Default cowork workspace directory
 * - Working directories of existing cowork sessions
 * - Explicit user-configured allowed folders in Desktop Remote Access settings
 * - `userData` (as `dataRoot` for attachment/upload metadata, still guarded by
 *   `dshSensitiveAccessGuard` so SQLite DBs, RPC tokens, and env files stay blocked)
 *
 * Sensitive host directories (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`,
 * OS Keychains, browser cookie/profile stores, filesystem root, and the raw
 * home directory itself) are strictly refused both when adding allowed folders
 * and when resolving dynamic roots.
 *
 * Pure Node module: no Electron imports so plain-node unit tests verify every rule.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { GatewayPaths } from '../gateway/restrictions';
import { isBlockedDshFilePath } from '../security/dshSensitiveAccessGuard';

export interface DesktopPathPolicyInput {
  userDataPath: string;
  defaultWorkspaceDir: string;
  sessionCwds?: string[];
  userAllowedDirs?: string[];
  homeDir?: string;
}

export interface DirectoryValidationResult {
  ok: boolean;
  resolvedPath?: string;
  error?: string;
  code?: 'EMPTY_PATH' | 'NOT_FOUND' | 'NOT_DIRECTORY' | 'TOO_BROAD' | 'SENSITIVE_PATH';
}

const SENSITIVE_RELATIVE_DIRS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.gpg',
  '.kube',
  '.docker',
  '.npm',
  '.pypirc',
  '.config/gcloud',
  '.config/gh',
  '.config/op',
  '.azure',
  '.password-store',
  'Library/Keychains',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Chromium',
  'Library/Application Support/Microsoft Edge',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Firefox',
  'Library/Safari',
  'AppData/Local/Google/Chrome',
  'AppData/Local/Microsoft/Edge',
  'AppData/Roaming/Mozilla/Firefox',
  'AppData/Roaming/Microsoft/Protect',
  'AppData/Roaming/Microsoft/Credentials',
  'AppData/Local/Microsoft/Credentials',
];

const SENSITIVE_SEGMENT_NAMES = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.gpg',
  '.kube',
  '.password-store',
  'keychains',
]);

function normalizeForward(p: string): string {
  return path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isSameOrChild(candidateNorm: string, rootNorm: string): boolean {
  if (!rootNorm) return false;
  return candidateNorm === rootNorm || candidateNorm.startsWith(`${rootNorm}/`);
}

const SYSTEM_SENSITIVE_ROOTS = [
  '/etc',
  '/private/etc',
  '/var/db',
  '/private/var/db',
  '/system',
  '/root',
  '/proc',
  '/sys',
  '/dev',
];

const WINDOWS_SYSTEM_SENSITIVE_RE = /^[a-z]:\/(windows|programdata)(\/|$)/;

function isFilesystemRoot(resolved: string): boolean {
  const parsed = path.parse(resolved);
  return path.resolve(resolved) === path.resolve(parsed.root);
}

export function isSensitiveDirectoryPath(
  resolvedPath: string,
  homeDir: string = os.homedir(),
  userDataPath?: string | null,
): boolean {
  if (isBlockedDshFilePath(resolvedPath, resolvedPath, userDataPath)) {
    return true;
  }

  const norm = normalizeForward(resolvedPath);
  if (WINDOWS_SYSTEM_SENSITIVE_RE.test(norm)) {
    return true;
  }
  for (const sysRoot of SYSTEM_SENSITIVE_ROOTS) {
    if (isSameOrChild(norm, sysRoot)) {
      return true;
    }
  }

  if (userDataPath) {
    let realUserData = userDataPath;
    try {
      realUserData = fs.realpathSync(userDataPath);
    } catch {
      realUserData = path.resolve(userDataPath);
    }
    const userDataNorm = normalizeForward(realUserData);
    if (isSameOrChild(norm, userDataNorm) || isSameOrChild(norm, normalizeForward(userDataPath))) {
      return true;
    }
  }

  const segments = norm.split('/').filter(Boolean);
  for (const seg of segments) {
    if (SENSITIVE_SEGMENT_NAMES.has(seg)) {
      return true;
    }
  }

  const homeNorm = normalizeForward(homeDir);
  if (homeNorm) {
    for (const rel of SENSITIVE_RELATIVE_DIRS) {
      const sensitiveTarget = normalizeForward(path.join(homeDir, rel));
      // Block both the sensitive directory itself/children AND any ancestor
      // directory that encompasses it (e.g. ~/Library, ~/AppData, ~/.config).
      if (isSameOrChild(norm, sensitiveTarget) || isSameOrChild(sensitiveTarget, norm)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Validate a user-selected directory before adding it to `allowedDirs`.
 * Resolves symlinks via `realpathSync` so symlinked sensitive folders are caught.
 */
export function validateAllowedDirectoryCandidate(
  rawPath: string,
  options?: { homeDir?: string; userDataPath?: string | null },
): DirectoryValidationResult {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) {
    return { ok: false, code: 'EMPTY_PATH', error: 'Directory path is required.' };
  }

  const homeDir = options?.homeDir ?? os.homedir();
  const absolute = path.resolve(trimmed);

  let real: string;
  try {
    real = fs.realpathSync(absolute);
  } catch {
    return { ok: false, code: 'NOT_FOUND', error: 'Directory does not exist.' };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch {
    return { ok: false, code: 'NOT_FOUND', error: 'Directory cannot be accessed.' };
  }
  if (!stat.isDirectory()) {
    return { ok: false, code: 'NOT_DIRECTORY', error: 'Selected path is not a folder.' };
  }

  if (isFilesystemRoot(real)) {
    return {
      ok: false,
      code: 'TOO_BROAD',
      error: 'The filesystem root cannot be shared for remote access. Choose a specific project folder.',
    };
  }

  let realHome = homeDir;
  try {
    realHome = fs.realpathSync(homeDir);
  } catch {
    realHome = path.resolve(homeDir);
  }
  if (isSameOrChild(normalizeForward(realHome), normalizeForward(real))) {
    return {
      ok: false,
      code: 'TOO_BROAD',
      error: 'Your home folder or its parent directory cannot be shared. Choose specific project folders instead.',
    };
  }

  if (isSensitiveDirectoryPath(real, realHome, options?.userDataPath)) {
    return {
      ok: false,
      code: 'SENSITIVE_PATH',
      error: 'Sensitive system or credential directories cannot be shared for remote access.',
    };
  }

  return { ok: true, resolvedPath: real };
}

function canonicalExistingDirectory(
  rawPath: string,
  homeDir: string,
  userDataPath: string,
): string | null {
  const result = validateAllowedDirectoryCandidate(rawPath, { homeDir, userDataPath });
  return result.ok && result.resolvedPath ? result.resolvedPath : null;
}

/**
 * Compute dynamic `GatewayPaths` for Desktop `GatewayCore`.
 * Safe to call per-request (cheap `realpathSync` over the bounded list of roots).
 */
export function computeDesktopGatewayPaths(input: DesktopPathPolicyInput): GatewayPaths {
  const homeDir = input.homeDir ?? os.homedir();
  const userDataPath = path.resolve(input.userDataPath);
  const rawDefaultWorkspace = path.resolve(input.defaultWorkspaceDir);

  let workspaceRoot = rawDefaultWorkspace;
  try {
    workspaceRoot = fs.realpathSync(rawDefaultWorkspace);
  } catch {
    workspaceRoot = rawDefaultWorkspace;
  }

  const seen = new Set<string>();
  const workspaceRoots: string[] = [];

  const pushRoot = (candidate: string | null) => {
    if (!candidate) return;
    const key = normalizeForward(candidate);
    if (seen.has(key)) return;
    seen.add(key);
    workspaceRoots.push(candidate);
  };

  pushRoot(workspaceRoot);

  for (const cwd of input.sessionCwds ?? []) {
    pushRoot(canonicalExistingDirectory(cwd, homeDir, userDataPath));
  }

  for (const dir of input.userAllowedDirs ?? []) {
    pushRoot(canonicalExistingDirectory(dir, homeDir, userDataPath));
  }

  const uploadsRoot = path.join(workspaceRoot, 'uploads');

  return {
    dataRoot: userDataPath,
    dataRoots: workspaceRoots,
    workspaceRoot,
    workspaceRoots,
    uploadsRoot,
  };
}
