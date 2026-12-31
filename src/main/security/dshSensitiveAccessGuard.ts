/**
 * DSH Sensitive Host Access Guard.
 *
 * Enforced unconditionally inside CoworkRunner.evaluateDshToolPolicy BEFORE
 * permissionMode ('acceptEdits' / 'bypassPermissions') or autoApprove skips,
 * so even an unattended or bypassPermissions session cannot use fs/bash tools
 * to read IDBots wallet databases, master RPC tokens, other sessions' BASH_ENV
 * files, or OS credential stores.
 */

import fs from 'node:fs';
import path from 'node:path';
import { isSensitiveHostFilePath } from './secretEgressGuard';

export interface DshSensitiveAccessResult {
  blocked: boolean;
  reason?: string;
  category?: 'sensitive_file_path' | 'sensitive_bash_command';
}

const FILE_TOOL_NAMES = new Set([
  'read',
  'read_image',
  'write',
  'edit',
  'multi_edit',
  'glob',
  'grep',
  'list_dir',
  'view',
  'delete',
  'rm',
]);

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'pwsh',
  'powershell',
  'shell',
  'execute',
  'run_command',
]);

const PATH_ARG_KEYS = [
  'file_path',
  'filePath',
  'path',
  'target_path',
  'targetPath',
  'directory',
  'dir',
  'cwd',
] as const;

function normalizePathForCheck(rawPath: string): string {
  return path.resolve(rawPath).replace(/\\/g, '/').toLowerCase();
}

function isInsideDir(candidateNorm: string, dirNorm: string): boolean {
  if (!dirNorm) return false;
  const cleanDir = dirNorm.endsWith('/') ? dirNorm.slice(0, -1) : dirNorm;
  return candidateNorm === cleanDir || candidateNorm.startsWith(`${cleanDir}/`);
}

/**
 * Check whether an absolute or relative path points to a sensitive IDBots
 * credential/storage target (SQLite wallet DBs, master RPC token, dsh-skill-env
 * session env/token files, or OS keystores).
 */
export function isBlockedDshFilePath(
  rawPath: string,
  cwd: string,
  userDataPath?: string | null,
): boolean {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return false;
  const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(cwd, trimmed);

  if (isSensitiveHostFilePath(resolved)) {
    return true;
  }

  const norm = normalizePathForCheck(resolved);
  const base = path.basename(norm);

  // Always block wallet/config databases and RPC token mirrors regardless of directory.
  if (
    base === 'idbots.sqlite'
    || base === 'idbots.sqlite-wal'
    || base === 'idbots.sqlite-shm'
    || base === 'idbots.sqlite-journal'
    || base === 'cowork.sqlite'
    || base === 'cowork.sqlite-wal'
    || base === 'cowork.sqlite-shm'
    || base === 'metaid-rpc-token'
    || base === 'orderbook-v3.key'
    || base === 'orderbook-v3.json'
  ) {
    return true;
  }

  // Always block direct access to dsh-skill-env session files and persisted FT mandate keys/tokens.
  if (
    norm.includes('/dsh-skill-env/')
    || norm.endsWith('/dsh-skill-env')
    || norm.includes('/ft-mandates/')
    || norm.endsWith('/ft-mandates')
  ) {
    return true;
  }

  // Block sensitive userData files and credential directories when userDataPath is known.
  if (userDataPath && userDataPath.trim()) {
    const udNorm = normalizePathForCheck(userDataPath);
    if (
      isInsideDir(norm, `${udNorm}/dsh-skill-env`)
      || isInsideDir(norm, `${udNorm}/ft-mandates`)
      || isInsideDir(norm, `${udNorm}/qq`)
      || isInsideDir(norm, `${udNorm}/weixin`)
      || isInsideDir(norm, `${udNorm}/backups`)
      || isInsideDir(norm, `${udNorm}/local storage`)
      || isInsideDir(norm, `${udNorm}/session storage`)
      || isInsideDir(norm, `${udNorm}/indexeddb`)
      || norm === `${udNorm}/metaid-rpc-token`
      || norm === `${udNorm}/config.json`
      || norm === `${udNorm}/cookies`
      || norm === `${udNorm}/cookies-journal`
      || norm === `${udNorm}/network/cookies`
      || norm === `${udNorm}/network/cookies-journal`
      || norm === `${udNorm}/network/transportsecurity`
      || norm.startsWith(`${udNorm}/idbots.sqlite`)
      || norm.startsWith(`${udNorm}/cowork.sqlite`)
    ) {
      return true;
    }
  }

  // Block OS credential directories & local metabot keystore files.
  if (
    norm.includes('/.ssh/')
    || norm.endsWith('/.ssh')
    || norm.includes('/.aws/')
    || norm.endsWith('/.aws')
    || norm.includes('/.gnupg/')
    || norm.endsWith('/.gnupg')
    || norm.includes('/.metabot/')
    || norm.endsWith('/.metabot')
  ) {
    return true;
  }

  return false;
}

const SENSITIVE_COMMAND_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\bidbots\.sqlite(?:-wal|-shm|-journal)?\b/i, label: 'IDBots SQLite database' },
  { re: /\bcowork\.sqlite(?:-wal|-shm|-journal)?\b/i, label: 'CoWork SQLite database' },
  { re: /\bmetaid-rpc-token\b/i, label: 'master MetaID RPC token file' },
  { re: /\bdsh-skill-env\b/i, label: 'DSH skill session env directory' },
  { re: /\bft-mandates\b/i, label: 'FT mandate persistence directory' },
  { re: /\borderbook-v3\.(?:key|json)\b/i, label: 'Orderbook V3 mandate keystore/state file' },
  { re: /\bIDBOTS_METABOT_MNEMONIC\b/i, label: 'wallet mnemonic environment variable' },
  { re: /\bmetabot_wallets\b/i, label: 'metabot_wallets table' },
  { re: /\buser_identity\b/i, label: 'user_identity table' },
  { re: /(?:\$|%\{?|\bprintenv\b[^\n;|&]*)\bIDBOTS_RPC_(?:TOKEN|AUTHFILE)\b/i, label: 'RPC auth token/file inspection' },
  { re: /\b(?:cat|head|tail|less|more|sed|awk|grep|rg|strings|xxd|od|hexdump|base64|cp|mv|tar|zip|scp|curl)\b[^\n;|&]*(?:\/\.ssh\/|~\/\.ssh\/|\/\.aws\/credentials|~\/\.aws\/credentials|\/\.gnupg\/|~\/\.gnupg\/)/i, label: 'OS credential store' },
  { re: /\bsecurity\s+(?:find-generic-password|find-internet-password|dump-keychain)\b/i, label: 'macOS Keychain dump' },
  { re: /\/proc\/(?:self|\d+)\/environ\b/i, label: 'process environ inspection' },
];

const A2A_ENV_DUMP_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /(?:^|[;&|]\s*)(?:printenv|env)\s*(?:$|[;&|>])/m, label: 'full environment dump in A2A session' },
  { re: /(?:^|[;&|]\s*)export\s+-p\b/m, label: 'exported environment dump in A2A session' },
];

// --- Script-content layer -------------------------------------------------
//
// A shell command whose TEXT is clean can still execute a script file whose
// CONTENT references sensitive paths (`bash x.sh`, `sh x.sh`, `source x.sh`,
// `. x.sh`, `node x.js`, `python3 x.py`, ...). For such script-file operands
// we read the file when it qualifies (inside the workspace root, regular
// file, size-capped, non-binary, symlink-dereferenced) and run the SAME
// SENSITIVE_COMMAND_PATTERNS over its content. Files that are missing,
// directories, over the size cap, outside the workspace root (lexically OR
// through an inside-root symlink), or binary are skipped silently — never
// read, never blocked on their behalf.
//
// Operand recovery is best-effort tokenizing:
// - `source X` / `. X` count only at the command word position (env
//   assignments and shell prefix keywords are skipped), so `rg -n source
//   x.ts` is not misread as the source builtin.
// - Relative operands resolve against a tracked effective directory: a
//   `cd <relative>` shifts it for the following segments (only when the
//   target directory exists — a failed `cd` leaves the shell in place); a
//   `cd <absolute>` (or any unresolvable `cd` form) stops the tracking.
// - Eval-style options are interpreter-family-specific (`-c` for shells and
//   python; `-e`/`--eval`/`-p` for the node family; `-m`/`--module` for
//   python), so `bash -e evil.sh` still scans `evil.sh` as a script file.
// - Shell `-c` payloads are re-scanned recursively (depth-capped), so
//   `bash -c 'bash evil.sh'` does not hide the inner operand.

const SCRIPT_FILE_MAX_BYTES = 256 * 1024;

// Maximum `-c` payload recursion depth: `bash -c 'bash -c "..."'` nests
// payloads inside payloads; each level is re-scanned for script-file
// operands, and this cap bounds that work.
const MAX_EVAL_PAYLOAD_DEPTH = 3;

type ScriptInterpreterFamily = 'shell' | 'python' | 'js';

/**
 * Interpreter spelling normalized for recognition: basename (after `/` or
 * `\` separators) with a trailing `.exe` stripped, so `/bin/bash`,
 * `bash.exe`, and `python3.exe` are recognized the same as `bash`.
 */
function normalizeInterpreterToken(token: string): string {
  let base = token;
  const sep = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'));
  if (sep >= 0) base = base.slice(sep + 1);
  if (base.length > 4 && base.toLowerCase().endsWith('.exe')) base = base.slice(0, -4);
  return base;
}

function scriptInterpreterFamily(token: string): ScriptInterpreterFamily | null {
  const base = normalizeInterpreterToken(token);
  if (base === 'bash' || base === 'sh' || base === 'zsh' || base === 'dash') return 'shell';
  // Versioned python binaries, e.g. python2 / python3 / python3.12.
  if (/^python(?:\d+(?:\.\d+)*)?$/.test(base)) return 'python';
  if (base === 'node' || base === 'tsx' || base === 'ts-node' || base === 'deno' || base === 'bun') return 'js';
  // Versioned node binaries, e.g. node20.
  if (/^node(?:\d+(?:\.\d+)*)$/.test(base)) return 'js';
  return null;
}

/**
 * Eval-style interpreter options, per interpreter FAMILY:
 * their payload is command text, already covered by the command-text layer,
 * so an interpreter segment carrying one is not treated as a script file.
 * Family matters: `-e`/`-m` are ordinary shell flags (errexit / job control),
 * NOT eval markers, and `-c` is not an eval marker for the node family.
 */
function isEvalStyleOptionToken(token: string, family: ScriptInterpreterFamily): boolean {
  if (family === 'shell' || family === 'python') {
    // `-c` and clustered short flags ending in c (`-lc`, `-ic`, `-ec`, ...).
    return /^-[a-zA-Z]*c$/.test(token)
      || (family === 'python'
        && (token === '-m'
          || token === '--module'
          || token.startsWith('-m=')
          || token.startsWith('--module=')));
  }
  // js family: node / bun / deno / tsx / ts-node.
  return token === '-e'
    || token === '--eval'
    || token.startsWith('-e=')
    || token.startsWith('--eval=')
    || token === '-p';
}

function isEnvAssignmentToken(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

/**
 * Words that may precede the command word at the start of a simple command
 * without changing what is executed: env-style prefix commands and shell
 * grammar keywords that open a command position in one-liner forms
 * (`if true; then bash x.sh`, `do bash x.sh; done`, ...).
 */
const SHELL_PREFIX_KEYWORDS = new Set([
  'exec',
  'command',
  'builtin',
  'time',
  'nohup',
  'if',
  'then',
  'while',
  'until',
  'do',
  'else',
  'elif',
]);

/**
 * Strip leading grouping/negation symbols from a command word candidate:
 * `( bash x.sh )`, `{ bash x.sh; }`, `! bash x.sh`. Returns null when the
 * token consists only of such symbols (pure `(` / `{` / `!` token).
 */
function stripLeadingCommandSymbols(token: string): string | null {
  const stripped = token.replace(/^[(\{!]+/, '');
  return stripped.length ? stripped : null;
}

/**
 * Resolve the command word of one simple-command token list: the first token
 * that is not an environment assignment, not a shell prefix keyword, and not
 * pure grouping/negation punctuation. `word` is the symbol-stripped spelling
 * used for classification; `openedSubshell` records whether a leading `(` was
 * stripped so a trailing `)` attached to the operand (e.g. `(bash x.sh)`) can
 * be trimmed without disturbing unrelated filenames.
 */
function resolveCommandWord(tokens: string[]): { index: number; word: string; openedSubshell: boolean } | null {
  let i = 0;
  let openedSubshell = false;
  while (i < tokens.length) {
    const t = tokens[i];
    if (isEnvAssignmentToken(t) || SHELL_PREFIX_KEYWORDS.has(t)) {
      i += 1;
      continue;
    }
    if (t.startsWith('(')) openedSubshell = true;
    const stripped = stripLeadingCommandSymbols(t);
    if (stripped === null) {
      i += 1;
      continue;
    }
    return { index: i, word: stripped, openedSubshell };
  }
  return null;
}

/**
 * Split a shell command into per-simple-command token arrays.
 * Quote-aware ('…' / "…" / backslash escapes); segments split on `;`, `|`,
 * `&`, and newlines. Deliberately NOT a shell parser — this is only precise
 * enough to recover script-file operands; anything it cannot resolve simply
 * yields no candidate, and the command-text layer still applies.
 */
function tokenizeShellCommand(command: string): string[][] {
  const segments: string[][] = [];
  let current: string[] = [];
  let token = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        token += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < command.length && '"$`\\'.includes(command[i + 1])) {
        token += command[++i];
      } else {
        token += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      token += command[++i];
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        current.push(token);
        token = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '\r') {
      if (hasToken) {
        current.push(token);
        token = '';
        hasToken = false;
      }
      if (current.length) segments.push(current);
      current = [];
      continue;
    }
    token += ch;
    hasToken = true;
  }
  if (hasToken) current.push(token);
  if (current.length) segments.push(current);
  return segments;
}

/**
 * One recovered script-file operand, plus the absolute directory it must be
 * resolved against (the effective directory after any tracked relative `cd`).
 */
interface ScriptFileCandidate {
  operand: string;
  baseDir: string;
}

/**
 * Collect script-file path candidates from a command, segment by segment:
 * - the first non-option operand after an interpreter (skipping `deno run` /
 *   `bun run` subcommand words and ordinary flags),
 * - the operand of a `source X` / `. X` builtin, but ONLY at the command
 *   word position (`rg -n source x.ts` is not a source builtin),
 * - relative operands resolve against a `cd`-tracked effective directory;
 *   a `cd <absolute>` stops the tracking (operands after it contribute
 *   nothing), and a `cd <relative>` whose target directory does not exist
 *   is not followed (the shell stays in the current directory),
 * - shell `-c` payloads are re-scanned recursively (depth-capped), so a
 *   nested `bash evil.sh` inside a payload is still recovered.
 * Unresolvable shapes simply contribute nothing.
 */
function extractScriptFileCandidates(
  command: string,
  baseDir: string,
  depth = 0,
): ScriptFileCandidate[] {
  const candidates: ScriptFileCandidate[] = [];
  // Absolute effective directory for relative operands; null = untracked.
  let effectiveDir: string | null = path.resolve(baseDir);
  for (const tokens of tokenizeShellCommand(command)) {
    const cmdWord = resolveCommandWord(tokens);
    if (!cmdWord) continue;

    if (cmdWord.word === 'cd') {
      // Track `cd <relative>` across segments; an absolute target (or an
      // unresolvable form: missing / flag / `cd -`) stops the tracking.
      // A relative target is followed only when the directory exists —
      // a failed `cd` leaves the shell in the current directory, so the
      // effective directory stays unchanged (never nulled) and the next
      // segment still resolves against where the shell actually is.
      const target = tokens[cmdWord.index + 1];
      if (effectiveDir === null || !target || target.startsWith('-') || path.isAbsolute(target)) {
        effectiveDir = null;
        continue;
      }
      const nextDir = path.resolve(effectiveDir, target);
      try {
        if (fs.statSync(nextDir).isDirectory()) effectiveDir = nextDir;
      } catch {
        // Target missing/unreadable: keep the current effective directory.
      }
      continue;
    }

    const family = scriptInterpreterFamily(cmdWord.word);
    if (family) {
      const interpBase = normalizeInterpreterToken(cmdWord.word);
      let operand: string | null = null;
      let evalPayload: string | null = null;
      let evalOptionIsDashC = false;
      let j = cmdWord.index + 1;
      for (; j < tokens.length; j++) {
        const t = tokens[j];
        if (isEvalStyleOptionToken(t, family)) {
          const eq = t.indexOf('=');
          if (eq > 1 && t[0] === '-') {
            evalPayload = t.slice(eq + 1);
          } else if (j + 1 < tokens.length) {
            evalPayload = tokens[j + 1];
          }
          evalOptionIsDashC = /^-[a-zA-Z]*c$/.test(t);
          break;
        }
        // `deno run x.ts` / `bun run x.ts`: `run` is a subcommand word, not
        // the operand — but only for those two interpreters (`bash run`
        // really executes a script named `run`).
        if (t === 'run' && j === cmdWord.index + 1 && (interpBase === 'deno' || interpBase === 'bun')) continue;
        if (t.startsWith('-')) continue;
        operand = t;
        break;
      }
      if (operand && effectiveDir !== null) {
        const cleanedOperand = cmdWord.openedSubshell ? operand.replace(/\)+$/, '') : operand;
        if (cleanedOperand) candidates.push({ operand: cleanedOperand, baseDir: effectiveDir });
      }
      // Recursively scan shell `-c` payloads for nested script-file operands.
      if (family === 'shell' && evalPayload && evalOptionIsDashC && effectiveDir !== null && depth < MAX_EVAL_PAYLOAD_DEPTH) {
        candidates.push(...extractScriptFileCandidates(evalPayload, effectiveDir, depth + 1));
      }
      continue;
    }

    if (cmdWord.word === 'source' || cmdWord.word === '.') {
      const next = tokens[cmdWord.index + 1];
      if (next && !next.startsWith('-') && effectiveDir !== null) {
        const cleanedNext = cmdWord.openedSubshell ? next.replace(/\)+$/, '') : next;
        if (cleanedNext) candidates.push({ operand: cleanedNext, baseDir: effectiveDir });
      }
    }
  }
  return candidates;
}

/**
 * Size-capped script read. Returns null (skip — never block) for missing
 * files, directories, files over the size cap (checked at stat time AND
 * at read time against TOCTOU growth), unreadable files, and binary content.
 */
function readScriptFileCapped(filePath: string): string | null {
  let fd: number | null = null;
  try {
    const stats = fs.statSync(filePath);
    if (!stats.isFile()) return null;
    if (stats.size > SCRIPT_FILE_MAX_BYTES) return null;
    fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(SCRIPT_FILE_MAX_BYTES + 1);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytesRead > SCRIPT_FILE_MAX_BYTES) return null;
    const content = buffer.subarray(0, bytesRead).toString('utf8');
    if (content.includes('\u0000')) return null;
    return content;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failures; the read already succeeded or was skipped.
      }
    }
  }
}

function detectSensitiveAccessInScriptContent(
  command: string,
  workspaceRoot: string | null | undefined,
): { matched: boolean; label?: string; scriptPath?: string } {
  if (!workspaceRoot || !String(workspaceRoot).trim()) return { matched: false };
  const rootNorm = normalizePathForCheck(workspaceRoot);
  // Realpath the workspace root alongside the candidate so symlinked roots
  // (e.g. macOS `/var` -> `/private/var` or `/tmp` -> `/private/tmp`) compare
  // in the same canonical space while still rejecting inside-root symlinks
  // whose targets escape outside the workspace.
  let realRootNorm = rootNorm;
  try {
    realRootNorm = normalizePathForCheck(fs.realpathSync(workspaceRoot));
  } catch {
    // Workspace root does not exist or cannot be realpathed; fall back to lexical rootNorm.
  }
  for (const { operand, baseDir } of extractScriptFileCandidates(command, workspaceRoot)) {
    // Resolve relative candidates against the cd-tracked effective directory,
    // then verify the result stays INSIDE the root (blocks `../` escapes and
    // any path pointing outside the workspace).
    const resolved = path.resolve(baseDir, operand);
    const resolvedNorm = normalizePathForCheck(resolved);
    if (!isInsideDir(resolvedNorm, rootNorm) && !isInsideDir(resolvedNorm, realRootNorm)) continue;
    // Dereference symlinks BEFORE the final inside-root decision and re-check:
    // a link sitting inside the workspace must never cause a file that lives
    // outside it to be read.
    let realPath: string;
    try {
      realPath = fs.realpathSync(resolved);
    } catch {
      continue; // missing / unreadable → skip, never block on its behalf
    }
    if (!isInsideDir(normalizePathForCheck(realPath), realRootNorm)) continue;
    const content = readScriptFileCapped(realPath);
    if (content === null) continue;
    for (const { re, label } of SENSITIVE_COMMAND_PATTERNS) {
      if (re.test(content)) {
        return { matched: true, label, scriptPath: resolved };
      }
    }
  }
  return { matched: false };
}

/**
 * Inspect a bash/shell command string for attempts to access IDBots wallet DBs,
 * master RPC tokens, session env directories, or OS credential stores.
 *
 * Two layers: (1) the command text itself; (2) when a workspace root is
 * supplied via options.cwd, the content of script files the command executes
 * (interpreter file operands, `source X` / `. X` at the command position, and
 * shell `-c` payload operands, with `cd`-tracked relative resolution), with
 * the same patterns, under the read-cap/inside-root conditions documented
 * above.
 */
export function detectSensitiveHostAccessInCommand(
  command: string,
  options?: { userDataPath?: string | null; sessionType?: string | null; cwd?: string | null },
): { matched: boolean; label?: string; scriptPath?: string } {
  const text = String(command ?? '');
  if (!text.trim()) return { matched: false };

  for (const { re, label } of SENSITIVE_COMMAND_PATTERNS) {
    if (re.test(text)) {
      return { matched: true, label };
    }
  }

  const scriptHit = detectSensitiveAccessInScriptContent(text, options?.cwd);
  if (scriptHit.matched) {
    return scriptHit;
  }

  if (options?.sessionType === 'a2a') {
    for (const { re, label } of A2A_ENV_DUMP_PATTERNS) {
      if (re.test(text)) {
        return { matched: true, label };
      }
    }
  }

  return { matched: false };
}

function extractCommandText(toolInput: Record<string, unknown>): string {
  for (const key of ['command', 'cmd', 'script']) {
    const val = toolInput[key];
    if (typeof val === 'string' && val.trim()) return val;
  }
  return '';
}

/**
 * Central guard invoked from CoworkRunner.evaluateDshToolPolicy.
 */
export function evaluateDshSensitiveAccess(params: {
  toolName: string;
  toolInput: Record<string, unknown> | undefined | null;
  cwd: string;
  userDataPath?: string | null;
  sessionType?: string | null;
}): DshSensitiveAccessResult {
  const normalized = String(params.toolName ?? '').trim().toLowerCase();
  const input = params.toolInput ?? {};

  if (FILE_TOOL_NAMES.has(normalized)) {
    for (const key of PATH_ARG_KEYS) {
      const raw = input[key];
      if (typeof raw === 'string' && raw.trim()) {
        if (isBlockedDshFilePath(raw, params.cwd, params.userDataPath)) {
          return {
            blocked: true,
            category: 'sensitive_file_path',
            reason: `Security policy: direct ${normalized} access to sensitive IDBots wallet/credential storage ("${path.basename(raw)}") is blocked.`,
          };
        }
      }
    }
    // Also inspect glob/grep pattern if it explicitly targets sqlite/token files.
    const pattern = typeof input.pattern === 'string' ? input.pattern : '';
    if (
      pattern
      && /(?:idbots\.sqlite|cowork\.sqlite|metaid-rpc-token|dsh-skill-env|ft-mandates|orderbook-v3\.(?:key|json))/i.test(pattern)
    ) {
      return {
        blocked: true,
        category: 'sensitive_file_path',
        reason: `Security policy: searching sensitive IDBots credential/storage files via ${normalized} is blocked.`,
      };
    }
    return { blocked: false };
  }

  if (SHELL_TOOL_NAMES.has(normalized)) {
    const command = extractCommandText(input);
    const hit = detectSensitiveHostAccessInCommand(command, {
      userDataPath: params.userDataPath,
      sessionType: params.sessionType,
      cwd: params.cwd,
    });
    if (hit.matched) {
      return {
        blocked: true,
        category: 'sensitive_bash_command',
        reason: hit.scriptPath
          ? `Security policy: shell command accessing ${hit.label ?? 'sensitive IDBots storage/credentials'} via script file content (${hit.scriptPath}) is blocked.`
          : `Security policy: shell command accessing ${hit.label ?? 'sensitive IDBots storage/credentials'} is blocked.`,
      };
    }
  }

  return { blocked: false };
}
