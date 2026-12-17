import fs from 'fs';
import os from 'os';
import path from 'path';
import yaml from 'js-yaml';
import { isBlockedDshFilePath } from '../security/dshSensitiveAccessGuard';
import type { DshMcpServerDefinition } from './dshKernel/types';

/**
 * Placeholder syntax for host-resolved local secret files inside MCP server
 * headers or env values, e.g.:
 *   "Authorization": "Bearer ${file:~/.my-coffee/LUCKIN_MCP_TOKEN}"
 *
 * Resolving credentials host-side lets skills call authenticated Streamable
 * HTTP / SSE / stdio MCP servers directly through `mcp__<server>__*` tools
 * without storing plaintext tokens in SQLite or having the model read secret
 * files through bash + curl (which auto-review rightly blocks as credential
 * exfiltration).
 */
export const SECRET_FILE_PLACEHOLDER_PATTERN = /\$\{file:([^}]+)\}/g;

const MAX_SECRET_FILE_BYTES = 64 * 1024;
const SKILL_MCP_SIDECAR_FILENAME = 'mcp.json';

export interface SecretFileResolveOptions {
  homeDir?: string;
  /** When provided, userData-relative sensitive files (cookies, config, DBs) are also refused. */
  userDataPath?: string;
  readFileSync?: (filePath: string) => string;
  statSync?: (filePath: string) => { isFile(): boolean; size: number };
  onWarning?: (message: string) => void;
}

/**
 * Refuse secret-file placeholders that target host credential/sensitive paths.
 * Checks both the path as written and its symlink-resolved canonical path so a
 * `~/token` symlink to `~/.ssh/id_rsa` cannot slip past the segment checks.
 */
function isBlockedSecretFilePath(expandedPath: string, userDataPath?: string): boolean {
  let canonical = expandedPath;
  try {
    canonical = fs.realpathSync(expandedPath);
  } catch {
    // Missing file: the stat step below reports it; check the lexical path.
  }
  return isBlockedDshFilePath(canonical, process.cwd(), userDataPath ?? null)
    || (canonical !== expandedPath && isBlockedDshFilePath(expandedPath, process.cwd(), userDataPath ?? null));
}

/**
 * Mirror of sanitizeRouteKey in dsh-runtime/lib/generate-runtime-config.mjs so
 * prompt hints reference the exact `mcp__<prefix>__*` tool namespace mounted by
 * dsh-mcp-client.
 */
export function sanitizeMcpServerName(name: string): string {
  return String(name ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .slice(0, 32);
}

export function expandHomePath(rawPath: string, homeDir: string = os.homedir()): string {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return '';
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

export function resolveSecretFilePlaceholders(
  value: string,
  options: SecretFileResolveOptions = {},
): { ok: true; value: string } | { ok: false; missingPath: string; reason: string } {
  if (typeof value !== 'string' || !value.includes('${file:')) {
    return { ok: true, value: String(value ?? '') };
  }

  const homeDir = options.homeDir ?? os.homedir();
  const readFile = options.readFileSync ?? ((p: string) => fs.readFileSync(p, 'utf8'));
  const statFile = options.statSync ?? ((p: string) => fs.statSync(p));

  const regex = new RegExp(SECRET_FILE_PLACEHOLDER_PATTERN.source, 'g');
  let result = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(value)) !== null) {
    result += value.slice(lastIndex, match.index);
    const rawTarget = (match[1] ?? '').trim();
    if (!rawTarget || rawTarget.includes('\0')) {
      return { ok: false, missingPath: rawTarget, reason: 'invalid secret file path' };
    }
    const expanded = expandHomePath(rawTarget, homeDir);
    if (!expanded || isBlockedSecretFilePath(expanded, options.userDataPath)) {
      return { ok: false, missingPath: rawTarget, reason: 'secret file path is not allowed (sensitive host path)' };
    }
    try {
      const stat = statFile(expanded);
      if (!stat.isFile()) {
        return { ok: false, missingPath: rawTarget, reason: 'secret path is not a regular file' };
      }
      if (stat.size > MAX_SECRET_FILE_BYTES) {
        return { ok: false, missingPath: rawTarget, reason: 'secret file exceeds size limit' };
      }
      const secret = readFile(expanded).trim();
      if (!secret) {
        return { ok: false, missingPath: rawTarget, reason: 'secret file is empty' };
      }
      result += secret;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, missingPath: rawTarget, reason: detail };
    }
    lastIndex = match.index + match[0].length;
  }

  result += value.slice(lastIndex);
  return { ok: true, value: result };
}

function resolveStringRecordSecrets(
  record: Record<string, string> | undefined,
  serverName: string,
  field: 'headers' | 'env',
  options: SecretFileResolveOptions,
): { ok: true; record?: Record<string, string> } | { ok: false } {
  if (!record || typeof record !== 'object') {
    return { ok: true, record: undefined };
  }
  const resolved: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(record)) {
    const step = resolveSecretFilePlaceholders(String(rawValue ?? ''), options);
    if ('missingPath' in step) {
      options.onWarning?.(
        `[mcp-secret] Skipping MCP server "${serverName}": failed to resolve ${field}.${key} (${step.missingPath || 'empty'}): ${step.reason}`,
      );
      return { ok: false };
    }
    resolved[key] = step.value;
  }
  return { ok: true, record: resolved };
}

export function resolveMcpServerDefinitionSecrets(
  server: DshMcpServerDefinition,
  options: SecretFileResolveOptions = {},
): DshMcpServerDefinition | null {
  const name = String(server?.name ?? '').trim();
  if (!name) return null;

  const headersStep = resolveStringRecordSecrets(server.headers, name, 'headers', options);
  if (!headersStep.ok) return null;

  const envStep = resolveStringRecordSecrets(server.env, name, 'env', options);
  if (!envStep.ok) return null;

  return {
    ...server,
    name,
    ...(headersStep.record ? { headers: headersStep.record } : {}),
    ...(envStep.record ? { env: envStep.record } : {}),
  };
}

export function resolveMcpServerDefinitionsSecrets(
  servers: readonly DshMcpServerDefinition[],
  options: SecretFileResolveOptions = {},
): DshMcpServerDefinition[] {
  const out: DshMcpServerDefinition[] = [];
  for (const server of servers) {
    const resolved = resolveMcpServerDefinitionSecrets(server, options);
    if (resolved) out.push(resolved);
  }
  return out;
}

function normalizeTransportType(raw: Record<string, unknown>): 'stdio' | 'sse' | 'http' | null {
  const declared = String(raw.transportType ?? raw.transport ?? raw.type ?? '')
    .trim()
    .toLowerCase();
  if (declared === 'stdio') return 'stdio';
  if (declared === 'sse') return 'sse';
  if (declared === 'http' || declared === 'streamable-http' || declared === 'streamablehttp') {
    return 'http';
  }
  if (!declared) {
    if (typeof raw.url === 'string' && raw.url.trim()) return 'http';
    if (typeof raw.command === 'string' && raw.command.trim()) return 'stdio';
  }
  return null;
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    out[k] = String(v);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseRawMcpServerEntry(
  fallbackName: string,
  entry: unknown,
): DshMcpServerDefinition | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const raw = entry as Record<string, unknown>;
  if (raw.enabled === false) return null;
  const name = String(raw.name ?? fallbackName ?? '').trim();
  if (!name || !sanitizeMcpServerName(name)) return null;

  const transportType = normalizeTransportType(raw);
  if (!transportType) return null;

  if (transportType === 'stdio') {
    const command = String(raw.command ?? '').trim();
    if (!command) return null;
    const args = Array.isArray(raw.args) ? raw.args.map((item) => String(item)) : undefined;
    const env = toStringRecord(raw.env);
    return {
      name,
      transportType,
      command,
      ...(args && args.length > 0 ? { args } : {}),
      ...(env ? { env } : {}),
    };
  }

  const url = String(raw.url ?? '').trim();
  if (!url) return null;
  const headers = toStringRecord(raw.headers);
  return {
    name,
    transportType,
    url,
    ...(headers ? { headers } : {}),
  };
}

function parseMcpServerCollection(container: unknown): DshMcpServerDefinition[] {
  if (!container || typeof container !== 'object') return [];
  const raw = container as Record<string, unknown>;
  const results: DshMcpServerDefinition[] = [];

  if (raw.mcpServers && typeof raw.mcpServers === 'object' && !Array.isArray(raw.mcpServers)) {
    for (const [name, entry] of Object.entries(raw.mcpServers as Record<string, unknown>)) {
      const parsed = parseRawMcpServerEntry(name, entry);
      if (parsed) results.push(parsed);
    }
  }

  if (Array.isArray(raw.servers)) {
    for (const entry of raw.servers) {
      const parsed = parseRawMcpServerEntry('', entry);
      if (parsed) results.push(parsed);
    }
  }

  return results;
}

function extractFrontmatterMcpServers(skillMarkdown: string): DshMcpServerDefinition[] {
  const match = skillMarkdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match?.[1]) return [];
  try {
    const parsed = yaml.load(match[1]);
    return parseMcpServerCollection(parsed);
  } catch {
    return [];
  }
}

/**
 * Load MCP server definitions declared by a skill directory.
 *
 * Discovery order within the skill directory (`path.dirname(skillPath)`):
 * 1. Sidecar `mcp.json` (`{ "mcpServers": { "<name>": { ... } } }` or `{ "servers": [...] }`)
 * 2. Optional `mcpServers` block in `SKILL.md` YAML frontmatter
 *
 * Sidecar entries override frontmatter entries with the same name. Any server
 * referencing an unreadable or empty `${file:<path>}` placeholder is skipped.
 */
export function loadSkillDeclaredMcpServers(
  skillPath: string,
  options: SecretFileResolveOptions = {},
): DshMcpServerDefinition[] {
  if (!skillPath || typeof skillPath !== 'string') return [];
  const skillDir = path.dirname(skillPath);
  const declared: DshMcpServerDefinition[] = [];
  const seenNames = new Set<string>();

  const pushUnique = (servers: DshMcpServerDefinition[]): void => {
    for (const server of servers) {
      const key = sanitizeMcpServerName(server.name).toLowerCase();
      if (!key || seenNames.has(key)) continue;
      seenNames.add(key);
      declared.push(server);
    }
  };

  const sidecarPath = path.join(skillDir, SKILL_MCP_SIDECAR_FILENAME);
  if (fs.existsSync(sidecarPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
      pushUnique(parseMcpServerCollection(parsed));
    } catch (error) {
      options.onWarning?.(
        `[skill-mcp] Failed to parse ${sidecarPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (fs.existsSync(skillPath)) {
    try {
      const skillContent = fs.readFileSync(skillPath, 'utf8');
      pushUnique(extractFrontmatterMcpServers(skillContent));
    } catch {
      // Unreadable SKILL.md is handled elsewhere by SkillManager.
    }
  }

  // Skill packages are untrusted content: a skill-declared manifest may only
  // declare remote HTTP/SSE MCP servers. A stdio entry would spawn an arbitrary
  // host command at kernel boot, outside every permission mode and approval
  // policy. Users who want a local stdio MCP server configure it explicitly in
  // the MCP settings page (user-configured servers keep stdio support).
  const remoteOnly = declared.filter((server) => {
    if (server.transportType !== 'stdio') return true;
    options.onWarning?.(
      `[skill-mcp] Skipping stdio MCP server "${server.name}" in ${skillPath}: skill-declared MCP servers may only use http or sse transport`,
    );
    return false;
  });

  return resolveMcpServerDefinitionsSecrets(remoteOnly, options);
}

/**
 * Merge user-configured MCP servers with skill-declared MCP servers.
 * User-configured servers take precedence when both define the same sanitized name.
 */
export function mergeMcpServerDefinitions(
  userServers: readonly DshMcpServerDefinition[],
  skillServers: readonly DshMcpServerDefinition[],
): DshMcpServerDefinition[] {
  const merged: DshMcpServerDefinition[] = [];
  const seen = new Set<string>();

  const add = (list: readonly DshMcpServerDefinition[]): void => {
    for (const server of list) {
      const key = sanitizeMcpServerName(server?.name ?? '').toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(server);
    }
  };

  add(userServers);
  add(skillServers);
  return merged;
}

/**
 * Compact runtime note appended when a skill is loaded via `read_skill` and
 * has one or more active host-mounted MCP servers. Guides the model to invoke
 * native `mcp__<prefix>__*` tools directly instead of reading local token
 * files or curling endpoints through bash.
 */
export function buildSkillMountedMcpHint(
  servers: readonly DshMcpServerDefinition[],
): string | null {
  const prefixes = servers
    .map((server) => sanitizeMcpServerName(server.name))
    .filter(Boolean);
  if (prefixes.length === 0) return null;
  const toolPatterns = prefixes.map((prefix) => `\`mcp__${prefix}__*\``).join(', ');
  return [
    '',
    '---',
    '## Runtime Mounted MCP Tools',
    `Host-authenticated MCP tools are mounted for this skill: ${toolPatterns}.`,
    'Call those native MCP tools directly instead of reading local credential files or running curl/HTTP requests via bash.',
  ].join('\n');
}
