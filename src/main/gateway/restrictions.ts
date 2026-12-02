/**
 * Gateway argument restrictions — validates invoke args against the R-rules
 * of `02` ("Restrictions Used Below") and returns ARG_RESTRICTED on violation.
 *
 * A rule runs only when the channel's allowlist entry lists it (allowlist.ts
 * `restrictions` array); nothing here applies to channels without the rule.
 *
 * Injected roots (server mode layout, C1):
 *   dataRoot      /data
 *   workspaceRoot /data/workspace
 *   uploadsRoot   /data/workspace/uploads
 *
 * Pure module: node:fs / node:path only, loadable from plain node. The actual
 * store get/set and handler invocation happen in the server layer; this module
 * is the pure validation/transform core it composes.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AllowlistEntry } from './allowlist';
import { makeError, type GatewayError } from './protocol';
import { isBlockedDshFilePath } from '../security/dshSensitiveAccessGuard';

export interface GatewayPaths {
  dataRoot: string;
  /**
   * Additional roots accepted by R-path confinement. Server mode keeps the
   * single `/data` root; desktop mode adds userData plus configured/session
   * workspace roots.
   */
  dataRoots?: string[];
  workspaceRoot: string;
  /**
   * Additional workspace roots accepted by R-cwd confinement on Desktop nodes
   * (existing cowork session directories plus user-configured allowed folders).
   */
  workspaceRoots?: string[];
  uploadsRoot: string;
}

/** All roots R-path confinement accepts (dataRoot plus dataRoots extras). */
export function dataRootList(paths: GatewayPaths): string[] {
  return paths.dataRoots && paths.dataRoots.length > 0
    ? [paths.dataRoot, ...paths.dataRoots.filter((root) => root !== paths.dataRoot)]
    : [paths.dataRoot];
}

/** All workspace roots R-cwd confinement accepts (workspaceRoot plus workspaceRoots extras). */
export function workspaceRootList(paths: GatewayPaths): string[] {
  return paths.workspaceRoots && paths.workspaceRoots.length > 0
    ? [paths.workspaceRoot, ...paths.workspaceRoots.filter((root) => root !== paths.workspaceRoot)]
    : [paths.workspaceRoot];
}

// ---------------------------------------------------------------------------
// Path confinement helpers (shared with fileSign.ts)
// ---------------------------------------------------------------------------

/**
 * Resolve a user-supplied path for confinement checks: realpath when the path
 * exists (so symlinks cannot escape the root), otherwise walk up to the
 * nearest existing ancestor, resolve that ancestor with realpathSync, and
 * rejoin the remaining segments so symlinked parents cannot escape confinement.
 */
export function resolveConfinementPath(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    let current = resolved;
    const suffix: string[] = [];
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.normalize(resolved);
      }
      suffix.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = fs.realpathSync(current);
        return path.normalize(path.join(realAncestor, ...suffix));
      } catch {
        // Keep walking up to the nearest existing ancestor.
      }
    }
  }
}

/** True when `resolvedPath` equals `root` or lives strictly inside it. */
export function isPathInside(resolvedPath: string, root: string): boolean {
  const normalize = (value: string): string => {
    let normalized = path.normalize(value);
    const parsedRoot = path.parse(normalized).root;
    while (normalized.length > parsedRoot.length && normalized.endsWith(path.sep)) {
      normalized = normalized.slice(0, -1);
    }
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const normalizedRoot = normalize(root);
  const normalizedPath = normalize(resolvedPath);
  if (normalizedPath === normalizedRoot) return true;
  const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : normalizedRoot + path.sep;
  return normalizedPath.startsWith(prefix);
}

/** Canonicalize an injected root the same way (roots exist in practice). */
function canonicalRoot(root: string): string {
  return resolveConfinementPath(root);
}

function isDisallowedPathForm(trimmed: string): boolean {
  // Reject file:// URIs (handlers such as normalizeWindowsShellPath rewrite
  // them to local OS paths) and Windows drive-less rooted paths like /c/...
  if (/^file:\/\//i.test(trimmed)) return true;
  if (!path.isAbsolute(trimmed)) return true;
  if (process.platform === 'win32' && /^[\\/][^\\/]/.test(trimmed)) return true;
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function argRestricted(message: string): GatewayError {
  return makeError('ARG_RESTRICTED', message);
}

// ---------------------------------------------------------------------------
// R-cwd — cwd / workingDirectory must resolve inside workspaceRoot
// ---------------------------------------------------------------------------

const CWD_KEYS = ['cwd', 'workingDirectory'] as const;

function checkCwd(
  args: unknown[],
  workspaceRoots: string[],
  channel: string,
  userDataRoot?: string,
): GatewayError | null {
  const canonicals = workspaceRoots.map(canonicalRoot);
  const canonicalUserData = userDataRoot ? canonicalRoot(userDataRoot) : undefined;
  for (const [index, arg] of args.entries()) {
    // The first scheduledTask:update argument is an opaque task ID, not a path.
    if (channel === 'scheduledTask:update' && index === 0) continue;
    const candidates: Array<{ raw: unknown; source: string }> = [];
    if (typeof arg === 'string') {
      // A bare positional string on an R-cwd channel is treated as a cwd.
      candidates.push({ raw: arg, source: `arg[${index}]` });
    } else if (isPlainRecord(arg)) {
      // Nested one level inside an object arg (cowork:session:start options,
      // scheduledTask:create/update input, cowork:config:set config).
      for (const key of CWD_KEYS) {
        if (key in arg) candidates.push({ raw: arg[key], source: `arg[${index}].${key}` });
      }
      if ('lastWorkspaceSelection' in arg && arg.lastWorkspaceSelection !== undefined && arg.lastWorkspaceSelection !== null) {
        if (!isPlainRecord(arg.lastWorkspaceSelection)) {
          return argRestricted(`arg[${index}].lastWorkspaceSelection must be an object or null`);
        }
        const selection = arg.lastWorkspaceSelection;
        for (const key of CWD_KEYS) {
          if (key in selection) {
            candidates.push({
              raw: selection[key],
              source: `arg[${index}].lastWorkspaceSelection.${key}`,
            });
          }
        }
      }
    }
    for (const { raw, source } of candidates) {
      // Missing (or explicitly null/undefined) means the workspace root.
      if (raw === undefined || raw === null) continue;
      if (typeof raw !== 'string') {
        return argRestricted(`${source} must be a string path`);
      }
      // Empty / whitespace-only means the workspace root.
      const trimmed = raw.trim();
      if (trimmed.length === 0) continue;
      if (isDisallowedPathForm(trimmed)) {
        return argRestricted(`${source} must be an absolute path inside the workspace root`);
      }
      const resolved = resolveConfinementPath(trimmed);
      const matchedRoot = canonicals.find((root) => isPathInside(resolved, root));
      if (!matchedRoot) {
        return argRestricted(`${source} resolves outside the workspace root`);
      }
      if (isBlockedDshFilePath(resolved, matchedRoot, canonicalUserData)) {
        return argRestricted(`${source} points to a protected host credential/database path`);
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// R-path / R-upload — path args must be absolute and resolve inside the root
// ---------------------------------------------------------------------------

const PATH_OBJECT_KEYS = new Set(['filePath', 'file_path', 'path', 'targetPath', 'target_path']);

function checkFilePaths(
  channel: string,
  args: unknown[],
  roots: string[],
  userDataRoot?: string,
): GatewayError | null {
  const canonicals = roots.map(canonicalRoot);
  const canonicalUserData = userDataRoot ? canonicalRoot(userDataRoot) : undefined;

  const validateSinglePath = (raw: unknown, source: string): GatewayError | null => {
    if (typeof raw !== 'string') {
      return argRestricted(`${source} must be a string path`);
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return argRestricted(`${source} must be a non-empty absolute path`);
    }
    if (isDisallowedPathForm(trimmed)) {
      return argRestricted(`${source} must be an absolute path inside the allowed root`);
    }
    const resolved = resolveConfinementPath(trimmed);
    const matchedRoot = canonicals.find((canonical) => isPathInside(resolved, canonical));
    if (!matchedRoot) {
      return argRestricted(`${source} path resolves outside the allowed root`);
    }
    if (isBlockedDshFilePath(resolved, matchedRoot, canonicalUserData)) {
      return argRestricted(`${source} path targets a protected host credential/database file`);
    }
    return null;
  };

  for (const [index, arg] of args.entries()) {
    // knowledgeBase:importFiles(metabotId: number, kbId: string, filePaths: string[])
    if (channel === 'knowledgeBase:importFiles') {
      if (index < 2) continue;
      if (!Array.isArray(arg)) {
        return argRestricted(`arg[${index}] must be an array of file paths`);
      }
      for (const [entryIndex, entry] of arg.entries()) {
        const error = validateSinglePath(entry, `arg[${index}][${entryIndex}]`);
        if (error) return error;
      }
      continue;
    }

    if (typeof arg === 'string') {
      const error = validateSinglePath(arg, `arg[${index}]`);
      if (error) return error;
      continue;
    }

    if (Array.isArray(arg)) {
      for (const [entryIndex, entry] of arg.entries()) {
        const error = validateSinglePath(entry, `arg[${index}][${entryIndex}]`);
        if (error) return error;
      }
      continue;
    }

    if (isPlainRecord(arg)) {
      for (const [key, value] of Object.entries(arg)) {
        if (PATH_OBJECT_KEYS.has(key)) {
          const error = validateSinglePath(value, `arg[${index}].${key}`);
          if (error) return error;
        } else if (typeof value === 'string') {
          // Defense in depth: if an unexpected string field looks like an
          // absolute path or file:// URI, enforce confinement on it too while
          // allowing known metadata strings like disposition/scope.
          const trimmed = value.trim();
          if (path.isAbsolute(trimmed) || /^file:\/\//i.test(trimmed)) {
            const error = validateSinglePath(value, `arg[${index}].${key}`);
            if (error) return error;
          }
        }
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// R-exec — executionMode may only be 'auto' or 'local'
// ---------------------------------------------------------------------------

function checkExecMode(args: unknown[]): GatewayError | null {
  for (const [index, arg] of args.entries()) {
    if (!isPlainRecord(arg) || !('executionMode' in arg)) continue;
    const mode = arg.executionMode;
    if (mode === 'auto' || mode === 'local') continue;
    return argRestricted(`arg[${index}].executionMode must be 'auto' or 'local'`);
  }
  return null;
}

// ---------------------------------------------------------------------------
// R-cfg — cowork:config:set accepts only the keys listed in `02`
// ---------------------------------------------------------------------------

const CONFIG_SET_ALLOWED_KEYS = new Set([
  'memoryEnabled',
  'memoryImplicitUpdateEnabled',
  'memoryLlmJudgeEnabled',
  'memoryGuardLevel',
  'memoryUserMemoriesMaxItems',
  // The two below are additionally checked under R-cwd / R-exec.
  'workingDirectory',
  'executionMode',
]);

function checkConfigKeys(args: unknown[], paths: GatewayPaths): GatewayError | null {
  for (const arg of args) {
    if (!isPlainRecord(arg)) continue;
    for (const key of Object.keys(arg)) {
      if (!CONFIG_SET_ALLOWED_KEYS.has(key)) {
        return argRestricted(`cowork:config:set key '${key}' is not allowed`);
      }
    }
  }
  const cwdError = checkCwd(args, workspaceRootList(paths), 'cowork:config:set', paths.dataRoot);
  if (cwdError) return cwdError;
  return checkExecMode(args);
}

// ---------------------------------------------------------------------------
// R-store — store:* accepts only key 'app_config'; remove is always rejected
// ---------------------------------------------------------------------------

function checkStore(channel: string, args: unknown[]): GatewayError | null {
  if (channel === 'store:remove') {
    return argRestricted('store:remove is rejected by R-store');
  }
  if (channel === 'store:get' || channel === 'store:set') {
    if (args[0] !== 'app_config') {
      return argRestricted(`${channel} accepts only key 'app_config'`);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Validate invoke args against the restrictions of the channel's allowlist
 * entry. Returns the first ARG_RESTRICTED error, or null when every listed
 * rule passes (including when the entry lists no restrictions).
 */
export function validateInvokeRestrictions(
  channel: string,
  args: unknown[],
  entry: AllowlistEntry,
  paths: GatewayPaths,
): GatewayError | null {
  const restrictions = entry.restrictions ?? [];
  for (const rule of restrictions) {
    switch (rule) {
      case 'R-cwd': {
        const error = checkCwd(args, workspaceRootList(paths), channel, paths.dataRoot);
        if (error) return error;
        break;
      }
      case 'R-path': {
        const error = checkFilePaths(channel, args, dataRootList(paths), paths.dataRoot);
        if (error) return error;
        break;
      }
      case 'R-upload': {
        const error = checkFilePaths(channel, args, [paths.uploadsRoot], paths.dataRoot);
        if (error) return error;
        break;
      }
      case 'R-exec': {
        const error = checkExecMode(args);
        if (error) return error;
        break;
      }
      case 'R-cfg': {
        const error = checkConfigKeys(args, paths);
        if (error) return error;
        break;
      }
      case 'R-store': {
        const error = checkStore(channel, args);
        if (error) return error;
        break;
      }
      case 'R-size':
        // Marker only: base64 payloads are limited by the 1 MiB inbound frame
        // limit (protocol.ts INBOUND_FRAME_MAX_BYTES); larger files must go
        // through the upload route. Nothing to validate per-invoke here.
        break;
      default: {
        const exhaustive: never = rule;
        void exhaustive;
        break;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// R-store value transforms — pure helpers the server layer composes with the
// actual store get/set (which never leaves the main process).
// ---------------------------------------------------------------------------

const REDACTED = '__redacted__';

/** Deep clone of plain JSON data (objects/arrays/scalars); returns scalars as-is. */
function deepClonePlain(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((entry) => deepClonePlain(entry));
  }
  if (isPlainRecord(node)) {
    const clone: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(node)) {
      clone[key] = deepClonePlain(entry);
    }
    return clone;
  }
  return node;
}

/**
 * Deep-clone `value` with every `providers.*.apiKey` replaced by
 * "__redacted__" — the shape store:get returns over the gateway (`02` R-store:
 * "On `get`, every `providers.*.apiKey` is replaced").
 */
export function redactAppConfig(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => redactAppConfigNode(entry));
  }
  if (isPlainRecord(value)) {
    const clone: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      clone[key] = key === 'providers' ? redactProvidersMap(entry) : redactAppConfigNode(entry);
    }
    return clone;
  }
  return value;
}

/** Clone a plain JSON subtree, redacting `providers.*.apiKey` along the way. */
function redactAppConfigNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((entry) => redactAppConfigNode(entry));
  }
  if (isPlainRecord(node)) {
    const clone: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(node)) {
      clone[key] = key === 'providers' ? redactProvidersMap(entry) : redactAppConfigNode(entry);
    }
    return clone;
  }
  return node;
}

/** The `providers` map: each entry is one provider record. */
function redactProvidersMap(node: unknown): unknown {
  if (!isPlainRecord(node)) return redactAppConfigNode(node);
  const clone: Record<string, unknown> = {};
  for (const [providerName, providerEntry] of Object.entries(node)) {
    clone[providerName] = redactProviderEntry(providerEntry);
  }
  return clone;
}

/** One provider record: its `apiKey` never leaves the main process. */
function redactProviderEntry(node: unknown): unknown {
  if (!isPlainRecord(node)) return redactAppConfigNode(node);
  const clone: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(node)) {
    clone[key] = key === 'apiKey' ? REDACTED : redactAppConfigNode(entry);
  }
  return clone;
}

const RELAY_PROVIDER_KEYS = new Set(['idbots', 'metaid-free']);
const PROVIDER_API_FORMATS = new Set(['anthropic', 'openai', 'responses']);
const NEW_PROVIDER_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

function mergeProviderEntry(key: string, incoming: unknown, stored: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(incoming)) return null;
  if (stored !== undefined && !isPlainRecord(stored)) return null;
  const storedEntry = isPlainRecord(stored) ? stored : null;
  const relayManaged = RELAY_PROVIDER_KEYS.has(key.trim().toLowerCase());
  if (!storedEntry) {
    if (relayManaged || !NEW_PROVIDER_KEY_PATTERN.test(key)) return null;
  }

  const merged = {
    ...(storedEntry ? deepClonePlain(storedEntry) as Record<string, unknown> : {}),
    ...deepClonePlain(incoming) as Record<string, unknown>,
  };
  if (storedEntry) {
    if (relayManaged || incoming.apiKey === undefined || incoming.apiKey === REDACTED) {
      merged.apiKey = storedEntry.apiKey;
    }
    if (relayManaged || incoming.baseUrl === undefined) merged.baseUrl = storedEntry.baseUrl;
    if (relayManaged || incoming.apiFormat === undefined) merged.apiFormat = storedEntry.apiFormat;
  }

  if (merged.apiKey !== undefined && typeof merged.apiKey !== 'string') return null;
  if (typeof merged.baseUrl !== 'string') return null;
  if (merged.apiFormat !== undefined && !PROVIDER_API_FORMATS.has(String(merged.apiFormat))) return null;
  if (merged.enabled !== undefined && typeof merged.enabled !== 'boolean') return null;
  if (merged.models !== undefined && !Array.isArray(merged.models)) return null;
  if (!storedEntry && (!merged.baseUrl.trim() || !PROVIDER_API_FORMATS.has(String(merged.apiFormat)))) return null;
  return merged;
}

/**
 * Merge an incoming `app_config` set (`02` R-store) into the latest stored
 * value. Existing providers may be edited and new user-owned providers may be
 * added, but removal stays rejected. "__redacted__" always preserves the
 * stored credential, and the relay-managed provider's route and credential
 * remain server-owned. Returns null for an invalid shape.
 */
export function mergeAppConfigSet(stored: unknown, incoming: unknown): unknown | null {
  if (!isPlainRecord(incoming)) return null;
  const storedRecord = isPlainRecord(stored) ? stored : {};
  const storedProviders = isPlainRecord(storedRecord.providers) ? storedRecord.providers : null;

  const merged = deepClonePlain(storedRecord) as Record<string, unknown>;
  for (const [key, value] of Object.entries(incoming)) {
    if (key === 'providers') continue;
    merged[key] = deepClonePlain(value);
  }

  if ('providers' in incoming) {
    const incomingProviders = incoming.providers;
    if (!isPlainRecord(incomingProviders)) return null;
    const storedKeys = storedProviders ? Object.keys(storedProviders) : [];
    if (!storedKeys.every((key) => key in incomingProviders)) return null;
    const mergedProviders: Record<string, unknown> = {};
    for (const [key, incomingEntry] of Object.entries(incomingProviders)) {
      const mergedEntry = mergeProviderEntry(key, incomingEntry, storedProviders?.[key]);
      if (mergedEntry === null) return null;
      mergedProviders[key] = mergedEntry;
    }
    merged.providers = mergedProviders;
  } else if (storedProviders) {
    merged.providers = deepClonePlain(storedProviders);
  }
  return merged;
}
