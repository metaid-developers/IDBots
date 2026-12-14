/**
 * Outbound request identity for IDBots service calls.
 *
 * Ops needs to tell real IDBots clients/tenants apart from scripts imitating
 * them. Every outbound request that used to rely on Node's bare `node` UA now
 * sends `IDBots/<app-version>/<channel>`; cloud tenants additionally send
 * `X-IDBots-Tenant: <IDBOTS_TENANT_ID>`.
 *
 * The version is installed by main at startup (`setIdbotsAppVersion`). Plain
 * node tests still get a useful version from the repository package.json.
 */

import fs from 'fs';
import path from 'path';

export const IDBOTS_APP_VERSION_ENV = 'IDBOTS_APP_VERSION';
export const IDBOTS_CHANNEL_ENV = 'IDBOTS_CHANNEL';
export const IDBOTS_TENANT_ID_ENV = 'IDBOTS_TENANT_ID';

let configuredVersion = '';

function sanitizeToken(value: unknown): string {
  return String(value ?? '').trim().replace(/[^A-Za-z0-9._-]/g, '');
}

function readPackageJsonVersion(): string {
  const candidates = [
    path.resolve(__dirname, '../../../package.json'),
    path.resolve(__dirname, '../../package.json'),
    path.resolve(process.cwd(), 'package.json'),
  ];
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: unknown };
      const version = sanitizeToken(parsed?.version);
      if (version) return version;
    } catch {
      // try the next candidate
    }
  }
  return '';
}

function readElectronAppVersion(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require('electron') as { app?: { getVersion?: () => string } };
    if (electron && typeof electron === 'object' && typeof electron.app?.getVersion === 'function') {
      return sanitizeToken(electron.app.getVersion());
    }
  } catch {
    // plain node (tests / worker): not running inside Electron
  }
  return '';
}

export function setIdbotsAppVersion(version: string): void {
  const normalized = sanitizeToken(version);
  if (normalized) configuredVersion = normalized;
}

export function resolveIdbotsAppVersion(env: NodeJS.ProcessEnv = process.env): string {
  return sanitizeToken(env[IDBOTS_APP_VERSION_ENV])
    || configuredVersion
    || readElectronAppVersion()
    || readPackageJsonVersion()
    || 'unknown';
}

/**
 * Distribution channel shown in the UA: an explicit `IDBOTS_CHANNEL` wins;
 * server-mode/tenant installs are `cloud`, the desktop app is `desktop`.
 */
export function resolveIdbotsClientChannel(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = sanitizeToken(env[IDBOTS_CHANNEL_ENV]);
  if (explicit) return explicit;
  if (env.IDBOTS_SERVER_MODE === '1' || sanitizeToken(env[IDBOTS_TENANT_ID_ENV])) {
    return 'cloud';
  }
  return 'desktop';
}

export function buildIdbotsUserAgent(input?: {
  version?: string;
  channel?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = input?.env ?? process.env;
  const version = sanitizeToken(input?.version) || resolveIdbotsAppVersion(env);
  const channel = sanitizeToken(input?.channel) || resolveIdbotsClientChannel(env);
  return `IDBots/${version}/${channel}`;
}

export function buildIdbotsRequestHeaders(input?: {
  userAgent?: string;
  version?: string;
  channel?: string;
  env?: NodeJS.ProcessEnv;
}): Record<string, string> {
  const env = input?.env ?? process.env;
  const headers: Record<string, string> = {
    'User-Agent': sanitizeToken(input?.userAgent)
      ? String(input!.userAgent).trim()
      : buildIdbotsUserAgent({ version: input?.version, channel: input?.channel, env }),
  };
  const tenant = sanitizeToken(env[IDBOTS_TENANT_ID_ENV]);
  if (tenant) {
    headers['X-IDBots-Tenant'] = tenant;
  }
  return headers;
}

/** Test seam: drop any process-installed version override. */
export function __resetIdbotsClientIdentityForTests(): void {
  configuredVersion = '';
}
