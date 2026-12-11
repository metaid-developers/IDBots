import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTrustedProxyHops } from './clientIp.js';
import {
  PHONE_CHURN_MAX_DISTINCT_IPS,
  PHONE_CHURN_MAX_DISTINCT_NETWORKS,
  PHONE_CHURN_WINDOW_MS,
} from './rateLimit.js';

/**
 * Environment-driven configuration (REQ-B configuration table). `loadConfig`
 * is pure and testable: it takes a process-env-like object and returns a typed
 * config, throwing a ConfigError with a clear message on any violation.
 */

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export type SmsMode = 'aliyun' | 'fake' | 'disabled';
export type DeploymentEnvironment = 'staging' | 'production';

/** Upstream selection for the ASR voice gateway (voice channel doc). */
export type AsrUpstreamKind = 'stub' | 'doubao' | 'funasr';

export interface AsrConfig {
  upstream: AsrUpstreamKind;
  /** Per-user per-day free allowance, minutes (CP_ASR_DAILY_LIMIT_MINUTES). */
  dailyLimitMinutes: number;
  /** Hard cap on one streaming connection, seconds (CP_ASR_MAX_SESSION_SECONDS). */
  maxSessionSeconds: number;
  doubao: {
    endpoint: string;
    resourceId: string;
    /** API-key auth (current Volcengine mode). Secret: env only, never logged. */
    apiKey: string | null;
    /** Legacy app-id + access-token pair. Secret: env only, never logged. */
    appId: string | null;
    accessToken: string | null;
  };
  /** Reserved: FunASR self-deployed endpoint (CP_ASR_FUNASR_ENDPOINT). */
  funasrEndpoint: string | null;
  /** Stub fault-injection knobs for joint debugging (seconds/milliseconds). */
  stub: {
    delayMs: number;
    disconnectAfterMs: number;
    slowFinalMs: number;
  };
}


export interface ControlPlaneConfig {
  publicOrigin: string;
  publicOriginUrl: URL;
  listen: string;
  metricsListen: string;
  dbPath: string;
  environment: DeploymentEnvironment;
  hostId: string | null;
  hostCapacity: number;
  agent: { listen: string; tlsCertFile: string; tlsKeyFile: string; tlsCaFile: string } | null;
  masterKey: Buffer;
  dockerUrl: string;
  tenantImage: string;
  tenantNetwork: string;
  tenantMemoryMb: number;
  tenantCpus: number;
  /** Extra env passed to every tenant, from CP_TENANT_ENV_* (prefix stripped). */
  tenantEnv: Record<string, string>;
  smsMode: SmsMode;
  /**
   * Trusted reverse proxies in front of the control plane (CP_TRUSTED_PROXY_HOPS,
   * default 1 = the Caddy edge only). The client address is taken from the
   * `X-Forwarded-For` entry the last trusted hop appended, never from the
   * client-supplied head of the header. See clientIp.ts.
   */
  trustedProxyHops: number;
  /**
   * Per-phone network-churn guard: one phone number reaching the control plane
   * from more than `maxDistinctIps` addresses (or `maxDistinctNetworks`
   * /24-or-/48 networks) inside `windowMs` is refused and alerted.
   */
  networkChurn: {
    windowMs: number;
    maxDistinctIps: number;
    maxDistinctNetworks: number;
  };
  desktopBindSms: {
    enabled: boolean;
    hourlyCap: number;
    dailyCap: number;
  };
  signupSms: {
    enabled: boolean;
    hourlyCap: number;
    dailyCap: number;
  };
  sms: {
    accessKeyId: string | null;
    accessKeySecret: string | null;
    signName: string | null;
    templateLogin: string | null;
    templateReverify: string | null;
  };
  /**
   * Numbers from CP_FAKE_SMS_NUMBERS. In `fake` mode: the only numbers that
   * can receive the fixture code (send is recorded in memory). In real
   * provider modes (aliyun): listed numbers get the fixed 246810 code and
   * never trigger a real send. Either way a listed number is an account
   * anyone can sign into, so the list must be EMPTY on any internet-facing
   * origin — `loadConfig` refuses to start otherwise (staging incident).
   */
  fakeSmsNumbers: string[];
  alertWebhook: string | null;
  /**
   * Directory with the mobile login bundle (index.html + assets) served at
   * / and /login (REQ-B-19). Defaults to the WS-E build output
   * (`dist-mobile-login/` at the repo root) when present, else the
   * built-in placeholder under `static-login/`.
   */
  loginBundleDir: string;
  /**
   * Optional directory with the pre-built static mobile app bundle (`dist-mobile/`)
   * served at `/app/*` for Desktop nodes (and users without a cloud tenant) so
   * static assets are never proxied over residential upload links (CR-DESK-001).
   */
  mobileAppBundleDir: string | null;
  /**
   * Directory with static legal HTML documents (`terms.html`, `privacy.html`,
   * `custody.html`, `support.html`) served at `/terms`, `/privacy`, `/custody`,
   * `/support`, and `/disclosure` when reached directly at the control plane.
   */
  legalDir: string;
  /**
   * Optional upstream ABS invite service configuration (`CP_INVITE_SERVICE_URL`
   * + `CP_INVITE_API_TOKEN`). When `baseUrl` is unset, sign-up falls back to
   * the local SQLite `invites` table so existing standalone tests stay intact.
   */
  inviteService: {
    baseUrl: string | null;
    token: string | null;
    hibernateAfterMs: number;
    wakeGraceMs: number;
  };
  /**
   * Optional local daily cap on new user signups (Asia/Shanghai calendar day),
   * configured via `CP_DAILY_SIGNUP_CAP`. Null means no local daily cap.
   */
  dailySignupCap: number | null;
  /** ASR voice gateway (new capability; see docs/cloud-mobile/voice/asr-channel.md). */
  asr: AsrConfig;
  /**
   * Bearer token for the admin credit surface (CP_ADMIN_API_TOKEN, new
   * capability; no C2/C3 contract change). When unset/empty the
   * `/api/v1/admin/credit*` routes answer 404 — the surface is disabled and
   * the credit CLI (`credit grant`) remains the operator path. Mirror of the
   * tenant image's admin-console gate (admin.enabled/token): a configured
   * token is required, missing/wrong tokens get 401, and no user session can
   * reach the route.
   */
  adminApiToken: string | null;
  push: {
    providers: Array<'fake' | 'fcm' | 'apns' | 'jpush'>;
    /** Legacy primary-provider view: first enabled provider, or disabled. */
    provider: 'disabled' | 'fake' | 'fcm' | 'apns' | 'jpush';
    fcm: { projectId: string; clientEmail: string; privateKey: string } | null;
    apns: { teamId: string; keyId: string; privateKey: string; bundleId: string; production: boolean } | null;
    jpush: { appKey: string; masterSecret: string } | null;
  };
}

export function parsePushConfig(env: NodeJS.ProcessEnv): ControlPlaneConfig['push'] {
  const enabledValues = new Set(['fake', 'fcm', 'apns', 'jpush']);
  const rawList = env.CP_PUSH_PROVIDERS?.trim();
  const rawLegacy = env.CP_PUSH_PROVIDER?.trim();
  const names = env.CP_PUSH_PROVIDERS !== undefined
    ? rawList!.split(',').map((part) => part.trim()).filter(Boolean)
    : rawLegacy && rawLegacy !== 'disabled'
      ? [rawLegacy]
      : [];
  const unknown = names.find((name) => !enabledValues.has(name));
  if (unknown) {
    throw new ConfigError('CP_PUSH_PROVIDERS may contain only "fake", "fcm", "apns", and "jpush"');
  }
  const providers = Array.from(new Set(names)) as Array<'fake' | 'fcm' | 'apns' | 'jpush'>;
  if (providers.includes('fake')) {
    const hostname = new URL(env.CP_PUBLIC_ORIGIN!).hostname;
    if (!FAKE_SMS_ALLOWED_HOSTNAMES.has(hostname) && hostname.split('.')[0] !== 'staging') {
      throw new ConfigError('CP_PUSH_PROVIDER=fake is only allowed on localhost or staging origins');
    }
  }

  let fcm: ControlPlaneConfig['push']['fcm'] = null;
  if (providers.includes('fcm')) {
    const raw = env.CP_FCM_SERVICE_ACCOUNT_JSON;
    if (!raw) throw new ConfigError('CP_FCM_SERVICE_ACCOUNT_JSON is required when CP_PUSH_PROVIDER=fcm');
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new ConfigError('CP_FCM_SERVICE_ACCOUNT_JSON must contain a valid service account');
    }
    if (typeof value.project_id !== 'string' || typeof value.client_email !== 'string' || typeof value.private_key !== 'string') {
      throw new ConfigError('CP_FCM_SERVICE_ACCOUNT_JSON must contain project_id, client_email, and private_key');
    }
    fcm = { projectId: value.project_id, clientEmail: value.client_email, privateKey: value.private_key };
  }

  let apns: ControlPlaneConfig['push']['apns'] = null;
  if (providers.includes('apns')) {
    const teamId = env.CP_APNS_TEAM_ID?.trim();
    const keyId = env.CP_APNS_KEY_ID?.trim();
    let privateKey = env.CP_APNS_PRIVATE_KEY?.trim();
    const privateKeyFile = env.CP_APNS_PRIVATE_KEY_FILE?.trim();
    if (privateKeyFile) {
      try {
        privateKey = fs.readFileSync(privateKeyFile, 'utf8').trim();
      } catch {
        throw new ConfigError('CP_APNS_PRIVATE_KEY_FILE must be readable when the apns push provider is enabled');
      }
    }
    if (!teamId || !keyId || !privateKey) {
      throw new ConfigError('CP_APNS_TEAM_ID, CP_APNS_KEY_ID, and CP_APNS_PRIVATE_KEY or CP_APNS_PRIVATE_KEY_FILE are required when the apns push provider is enabled');
    }
    const apnsEnv = env.CP_APNS_ENV?.trim() || 'production';
    if (apnsEnv !== 'production' && apnsEnv !== 'sandbox') {
      throw new ConfigError('CP_APNS_ENV must be "production" or "sandbox"');
    }
    apns = {
      teamId,
      keyId,
      privateKey,
      bundleId: env.CP_APNS_BUNDLE_ID?.trim() || 'com.idbots.world',
      production: apnsEnv === 'production',
    };
  }

  let jpush: ControlPlaneConfig['push']['jpush'] = null;
  if (providers.includes('jpush')) {
    const appKey = env.CP_JPUSH_APP_KEY?.trim();
    const masterSecret = env.CP_JPUSH_MASTER_SECRET?.trim();
    if (!appKey || !masterSecret) {
      throw new ConfigError('CP_JPUSH_APP_KEY and CP_JPUSH_MASTER_SECRET are required when the jpush push provider is enabled');
    }
    jpush = { appKey, masterSecret };
  }

  return {
    providers,
    provider: providers[0] ?? 'disabled',
    fcm,
    apns,
    jpush,
  };
}

const FAKE_SMS_ALLOWED_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export function resolveDefaultLoginBundleDir(packageRoot: string = PACKAGE_ROOT): string {
  const packagedBundle = path.join(packageRoot, 'dist-mobile-login');
  if (fs.existsSync(packagedBundle)) {
    return packagedBundle;
  }
  const repoRootBundle = path.resolve(packageRoot, '..', '..', 'dist-mobile-login');
  if (fs.existsSync(repoRootBundle)) {
    return repoRootBundle;
  }
  return path.join(packageRoot, 'static-login');
}

function defaultLoginBundleDir(): string {
  return resolveDefaultLoginBundleDir(PACKAGE_ROOT);
}

function hasMobileBundleIndex(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'index.html'));
}

export function resolveDefaultMobileAppBundleDir(packageRoot: string = PACKAGE_ROOT): string | null {
  const packagedBundle = path.join(packageRoot, 'dist-mobile');
  if (hasMobileBundleIndex(packagedBundle)) {
    return packagedBundle;
  }
  const repoRootBundle = path.resolve(packageRoot, '..', '..', 'dist-mobile');
  if (hasMobileBundleIndex(repoRootBundle)) {
    return repoRootBundle;
  }
  return null;
}

export function resolveMobileAppBundleDir(
  configuredDir: string | undefined,
  packageRoot: string = PACKAGE_ROOT,
): string | null {
  const trimmed = configuredDir?.trim();
  if (trimmed) {
    if (hasMobileBundleIndex(trimmed)) {
      return trimmed;
    }
    return resolveDefaultMobileAppBundleDir(packageRoot) ?? trimmed;
  }
  return resolveDefaultMobileAppBundleDir(packageRoot);
}

function defaultLegalDir(): string {
  return path.resolve(PACKAGE_ROOT, '..', '..', 'deploy', 'legal');
}

function parseInviteServiceConfig(env: NodeJS.ProcessEnv): ControlPlaneConfig['inviteService'] {
  const rawBase = env.CP_INVITE_SERVICE_URL?.trim() ?? '';
  const rawToken = env.CP_INVITE_API_TOKEN?.trim() ?? '';
  const hibernateDays = parsePositiveInt(env, 'CP_INVITE_HIBERNATE_AFTER_DAYS', 7);
  const hibernateAfterMs = parsePositiveInt(
    env,
    'CP_INVITE_HIBERNATE_AFTER_MS',
    hibernateDays * 24 * 60 * 60 * 1000,
  );
  const wakeGraceMs = parsePositiveInt(
    env,
    'CP_INVITE_WAKE_GRACE_MS',
    24 * 60 * 60 * 1000,
  );
  if (!rawBase) {
    return { baseUrl: null, token: null, hibernateAfterMs, wakeGraceMs };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    throw new ConfigError(`CP_INVITE_SERVICE_URL must be a valid URL, got "${rawBase}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`CP_INVITE_SERVICE_URL must use http or https, got "${rawBase}"`);
  }
  if (!rawToken) {
    throw new ConfigError('CP_INVITE_API_TOKEN is required when CP_INVITE_SERVICE_URL is set');
  }
  return {
    baseUrl: rawBase.replace(/\/+$/, ''),
    token: rawToken,
    hibernateAfterMs,
    wakeGraceMs,
  };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new ConfigError(`${name} is required`);
  }
  return value;
}

function parseListen(env: NodeJS.ProcessEnv, name: string, defaultValue: string): string {
  const raw = env[name] ?? defaultValue;
  const match = /^([^:]+):(\d+)$/.exec(raw);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) {
    throw new ConfigError(`${name} must look like "host:port", got "${raw}"`);
  }
  return raw;
}

function parsePositiveInt(env: NodeJS.ProcessEnv, name: string, defaultValue: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    return defaultValue;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

function parseMasterKey(env: NodeJS.ProcessEnv): Buffer {
  const raw = required(env, 'CP_MASTER_KEY');
  let key: Buffer;
  try {
    key = Buffer.from(raw, 'base64');
  } catch {
    throw new ConfigError('CP_MASTER_KEY must be base64-encoded 32 bytes');
  }
  if (key.length !== 32) {
    throw new ConfigError(`CP_MASTER_KEY must decode to 32 bytes, got ${key.length}`);
  }
  return key;
}

function parseEnvironment(env: NodeJS.ProcessEnv): DeploymentEnvironment {
  const raw = env.CP_ENVIRONMENT ?? 'production';
  if (raw !== 'staging' && raw !== 'production') {
    throw new ConfigError(`CP_ENVIRONMENT must be "staging" or "production", got "${raw}"`);
  }
  return raw;
}

function parseEnabledFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === '') {
    return true;
  }
  if (raw === '1' || raw === 'true') {
    return true;
  }
  if (raw === '0' || raw === 'false') {
    return false;
  }
  throw new ConfigError(`${name} must be "1", "true", "0", or "false", got "${env[name]}"`);
}

function parseSmsMode(env: NodeJS.ProcessEnv): SmsMode {
  const raw = env.CP_SMS_MODE ?? 'aliyun';
  if (raw !== 'aliyun' && raw !== 'fake' && raw !== 'disabled') {
    throw new ConfigError(`CP_SMS_MODE must be "aliyun", "fake", or "disabled", got "${raw}"`);
  }
  return raw;
}

/** Host suffixes that can never resolve on the public internet. */
const NON_PUBLIC_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.test', '.invalid', '.home.arpa'];

function isAllDigits(value: string): boolean {
  return value.length > 0 && [...value].every((ch) => ch >= '0' && ch <= '9');
}

function isIpv4Literal(host: string): boolean {
  const parts = host.split('.');
  return parts.length === 4 && parts.every((part) => part.length > 0 && part.length <= 3 && isAllDigits(part));
}

function isPrivateIpv4(host: string): boolean {
  const octets = host.split('.').map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return false;
  }
  const a = octets[0] ?? -1;
  const b = octets[1] ?? -1;
  if (a === 127) return true; // loopback
  if (a === 10) return true; // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 169 && b === 254) return true; // link-local, including cloud metadata
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC6598 carrier NAT
  return false;
}

function isPrivateIpv6(host: string): boolean {
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true; // loopback
  if (host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) {
    return true; // fe80::/10 link-local
  }
  if (host.startsWith('fc') || host.startsWith('fd')) return true; // fc00::/7 unique-local
  return false;
}

/**
 * True when the control plane's public origin cannot be reached from the
 * internet: loopback, a private or link-local IP literal, a single-label
 * intranet name (a Docker service name, an /etc/hosts entry), or a reserved
 * special-use suffix. Everything else counts as public, `staging.*` included.
 */
export function isIsolatedTestOrigin(publicOriginUrl: URL): boolean {
  const hostname = publicOriginUrl.hostname.toLowerCase();
  const bare = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
  if (bare === 'localhost') return true;
  if (bare.includes(':')) return isPrivateIpv6(bare);
  if (isIpv4Literal(bare)) return isPrivateIpv4(bare);
  if (NON_PUBLIC_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) return true;
  return !hostname.includes('.');
}

/**
 * The 139-0000-xxxx block the incident used, plus any number ending in a run
 * of six or more identical digits: both are trivially guessable.
 */
export function isPredictableTestNumber(phone: string): boolean {
  const trimmed = phone.trim();
  if (trimmed.length === 14 && trimmed.startsWith('+861390000') && isAllDigits(trimmed.slice(1))) {
    return true;
  }
  const digits = [...trimmed].filter((ch) => ch >= '0' && ch <= '9').join('');
  let run = 1;
  for (let index = digits.length - 1; index > 0; index -= 1) {
    if (digits[index] === digits[index - 1]) {
      run += 1;
      if (run >= 6) return true;
    } else {
      run = 1;
    }
  }
  return false;
}

/**
 * Fake SMS delivers the fixed code 246810, so anyone who knows a listed
 * number can sign in to that account. It is an isolated-test fixture only:
 * on any internet-facing origin the control plane refuses to start, and
 * there is no override (staging fake-account incident).
 */
export function assertFakeSmsOriginAllowed(publicOriginUrl: URL, smsMode: SmsMode): void {
  if (smsMode !== 'fake') {
    return;
  }
  if (isIsolatedTestOrigin(publicOriginUrl)) {
    return;
  }
  throw new ConfigError(
    `CP_SMS_MODE=fake is refused on a public origin (CP_PUBLIC_ORIGIN=${publicOriginUrl.toString()}): ` +
      'fake SMS delivers a fixed verification code, so anyone who knows a listed number can sign in. ' +
      'Use CP_SMS_MODE=aliyun on an internet-facing origin; fake SMS is only allowed behind a loopback, ' +
      'private, or single-label origin.',
  );
}

/**
 * CP_FAKE_SMS_NUMBERS means a listed number gets the fixed code 246810 in
 * every mode (the fake provider, or the demo path under aliyun). On a public
 * origin the list must therefore be empty.
 */
export function assertFixedCodeNumbersAllowed(publicOriginUrl: URL, fakeSmsNumbers: string[]): void {
  if (fakeSmsNumbers.length === 0 || isIsolatedTestOrigin(publicOriginUrl)) {
    return;
  }
  const predictable = fakeSmsNumbers.filter(isPredictableTestNumber).length;
  const hint =
    predictable > 0
      ? ` ${predictable} of them are predictable test numbers (the 139-0000-xxxx block or a run of repeated digits).`
      : '';
  throw new ConfigError(
    `CP_FAKE_SMS_NUMBERS is refused on a public origin (CP_PUBLIC_ORIGIN=${publicOriginUrl.toString()}): ` +
      'a listed number receives the fixed verification code 246810 instead of a real SMS, so anyone who ' +
      `knows the number can sign in to that account.${hint} Remove the variable on any internet-facing deployment.`,
  );
}

/** The old bypass is gone: leaving it set must fail loudly, not silently. */
function assertNoFakeSmsOriginOverride(env: NodeJS.ProcessEnv): void {
  const raw = env.CP_SMS_FAKE_ORIGIN_EXPLICIT;
  if (raw === undefined || raw === '') {
    return;
  }
  throw new ConfigError(
    'CP_SMS_FAKE_ORIGIN_EXPLICIT is no longer supported: fake SMS and fixed verification codes are ' +
      'refused on every public origin. Remove the variable from the control-plane environment.',
  );
}

/** Upstream hosts that carry production quota: invite seats, LLM and billing credits. */
const PRODUCTION_UPSTREAM_HOST_SUFFIXES = ['metaso.network'];

function isProductionUpstreamHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return PRODUCTION_UPSTREAM_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function parseStagingAllowedUpstreamHosts(env: NodeJS.ProcessEnv): string[] {
  return (env.CP_STAGING_ALLOWED_UPSTREAM_HOSTS ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

/**
 * Staging must never reach a production quota upstream (staging fake-account
 * incident: seeded accounts pulled real trial quota through the production
 * invite service). On CP_ENVIRONMENT=staging every upstream URL —
 * CP_INVITE_SERVICE_URL plus any CP_TENANT_ENV_* URL — must be an internal
 * address (loopback, private IP, single-label or reserved suffix) or a host
 * listed in CP_STAGING_ALLOWED_UPSTREAM_HOSTS. A production upstream host is
 * refused with no override.
 */
export function assertStagingUpstreamIsolation(
  environment: DeploymentEnvironment,
  inviteServiceBaseUrl: string | null,
  tenantEnv: Record<string, string>,
  allowedHosts: string[],
): void {
  if (environment !== 'staging') {
    return;
  }
  const upstreams: Array<{ name: string; value: string }> = [];
  if (inviteServiceBaseUrl) {
    upstreams.push({ name: 'CP_INVITE_SERVICE_URL', value: inviteServiceBaseUrl });
  }
  for (const [name, value] of Object.entries(tenantEnv)) {
    upstreams.push({ name: `CP_TENANT_ENV_${name}`, value });
  }
  for (const upstream of upstreams) {
    let parsed: URL;
    try {
      parsed = new URL(upstream.value);
    } catch {
      continue; // not a URL: nothing to isolate
    }
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
      continue;
    }
    const hostname = parsed.hostname.toLowerCase();
    if (isProductionUpstreamHost(hostname)) {
      throw new ConfigError(
        `${upstream.name} points at the production upstream ${hostname} while CP_ENVIRONMENT=staging: ` +
          'staging must not reach production invite seats or LLM and billing quota. Point it at an ' +
          'internal stub or a zero-quota sandbox, and list a public sandbox host in ' +
          'CP_STAGING_ALLOWED_UPSTREAM_HOSTS.',
      );
    }
    if (isIsolatedTestOrigin(parsed) || allowedHosts.includes(hostname)) {
      continue;
    }
    throw new ConfigError(
      `${upstream.name} points at the public host ${hostname} while CP_ENVIRONMENT=staging: only ` +
        'internal addresses and hosts listed in CP_STAGING_ALLOWED_UPSTREAM_HOSTS are allowed, so ' +
        'staging cannot consume real quota. Use an internal stub, or add the sandbox host to that list.',
    );
  }
}

function parseTrustedProxyHopsConfig(env: NodeJS.ProcessEnv): number {
  try {
    return parseTrustedProxyHops(env.CP_TRUSTED_PROXY_HOPS);
  } catch (err) {
    throw new ConfigError(err instanceof Error ? err.message : String(err));
  }
}

export function loadConfig(env: NodeJS.ProcessEnv): ControlPlaneConfig {
  const publicOrigin = required(env, 'CP_PUBLIC_ORIGIN');
  let publicOriginUrl: URL;
  try {
    publicOriginUrl = new URL(publicOrigin);
  } catch {
    throw new ConfigError(`CP_PUBLIC_ORIGIN must be a valid URL, got "${publicOrigin}"`);
  }

  assertNoFakeSmsOriginOverride(env);
  const smsMode = parseSmsMode(env);
  assertFakeSmsOriginAllowed(publicOriginUrl, smsMode);

  const tenantEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith('CP_TENANT_ENV_') && value !== undefined) {
      tenantEnv[name.slice('CP_TENANT_ENV_'.length)] = value;
    }
  }

  const fakeSmsNumbers = (env.CP_FAKE_SMS_NUMBERS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  assertFixedCodeNumbersAllowed(publicOriginUrl, fakeSmsNumbers);

  if (smsMode === 'fake' && fakeSmsNumbers.length === 0) {
    throw new ConfigError('CP_SMS_MODE=fake but CP_FAKE_SMS_NUMBERS is empty');
  }
  if (smsMode === 'disabled' && fakeSmsNumbers.length > 0) {
    throw new ConfigError('CP_FAKE_SMS_NUMBERS is not allowed with CP_SMS_MODE=disabled');
  }

  const sms = {
    accessKeyId: env.CP_SMS_ACCESS_KEY_ID?.trim() || null,
    accessKeySecret: env.CP_SMS_ACCESS_KEY_SECRET?.trim() || null,
    signName: env.CP_SMS_SIGN_NAME?.trim() || null,
    templateLogin: env.CP_SMS_TEMPLATE_LOGIN?.trim() || null,
    templateReverify: env.CP_SMS_TEMPLATE_REVERIFY?.trim() || null,
  };
  if (smsMode === 'aliyun') {
    if (!sms.accessKeyId || !sms.accessKeySecret || !sms.signName || !sms.templateLogin) {
      throw new ConfigError(
        'CP_SMS_MODE=aliyun requires CP_SMS_ACCESS_KEY_ID, CP_SMS_ACCESS_KEY_SECRET, ' +
          'CP_SMS_SIGN_NAME, and CP_SMS_TEMPLATE_LOGIN',
      );
    }
  }

  const inviteService = parseInviteServiceConfig(env);
  const dailySignupCap = parseOptionalNonNegativeInt(env, 'CP_DAILY_SIGNUP_CAP');
  const asr = parseAsrConfig(env);
  const environment = parseEnvironment(env);
  assertStagingUpstreamIsolation(
    environment,
    inviteService.baseUrl,
    tenantEnv,
    parseStagingAllowedUpstreamHosts(env),
  );
  const agentListen = env.CP_AGENT_LISTEN?.trim() || null;
  if (agentListen) {
    parseListen(env, 'CP_AGENT_LISTEN', agentListen);
    required(env, 'CP_AGENT_TLS_CERT_FILE');
    required(env, 'CP_AGENT_TLS_KEY_FILE');
    required(env, 'CP_AGENT_TLS_CA_FILE');
  }

  return {
    publicOrigin,
    publicOriginUrl,
    listen: parseListen(env, 'CP_LISTEN', '0.0.0.0:8080'),
    metricsListen: parseListen(env, 'CP_METRICS_LISTEN', '0.0.0.0:9100'),
    dbPath: required(env, 'CP_DB_PATH'),
    environment,
    hostId: env.CP_HOST_ID?.trim() || null,
    hostCapacity: parsePositiveInt(env, 'CP_HOST_CAPACITY', environment === 'staging' ? 27 : 58),
    agent: agentListen ? {
      listen: agentListen,
      tlsCertFile: env.CP_AGENT_TLS_CERT_FILE!,
      tlsKeyFile: env.CP_AGENT_TLS_KEY_FILE!,
      tlsCaFile: env.CP_AGENT_TLS_CA_FILE!,
    } : null,
    masterKey: parseMasterKey(env),
    dockerUrl: required(env, 'CP_DOCKER_URL'),
    tenantImage: required(env, 'CP_TENANT_IMAGE'),
    tenantNetwork: required(env, 'CP_TENANT_NETWORK'),
    tenantMemoryMb: parsePositiveInt(env, 'CP_TENANT_MEMORY_MB', 2304),
    tenantCpus: parsePositiveInt(env, 'CP_TENANT_CPUS', 2),
    tenantEnv,
    smsMode,
    trustedProxyHops: parseTrustedProxyHopsConfig(env),
    networkChurn: {
      windowMs: parsePositiveInt(env, 'CP_PHONE_CHURN_WINDOW_SEC', Math.round(PHONE_CHURN_WINDOW_MS / 1000)) * 1000,
      maxDistinctIps: parsePositiveInt(env, 'CP_PHONE_CHURN_MAX_IPS', PHONE_CHURN_MAX_DISTINCT_IPS),
      maxDistinctNetworks: parsePositiveInt(env, 'CP_PHONE_CHURN_MAX_NETWORKS', PHONE_CHURN_MAX_DISTINCT_NETWORKS),
    },
    desktopBindSms: {
      enabled: parseEnabledFlag(env, 'CP_DESKTOP_BIND_SMS_ENABLED'),
      hourlyCap: parsePositiveInt(env, 'CP_SMS_DESKTOP_BIND_HOURLY_CAP', 20),
      dailyCap: parsePositiveInt(env, 'CP_SMS_DESKTOP_BIND_DAILY_CAP', 100),
    },
    signupSms: {
      enabled: parseEnabledFlag(env, 'CP_SIGNUP_SMS_ENABLED'),
      hourlyCap: parsePositiveInt(env, 'CP_SMS_SIGNUP_HOURLY_CAP', 60),
      dailyCap: parsePositiveInt(env, 'CP_SMS_SIGNUP_DAILY_CAP', 300),
    },
    sms,
    fakeSmsNumbers,
    alertWebhook: env.CP_ALERT_WEBHOOK ?? null,
    loginBundleDir: env.CP_LOGIN_BUNDLE_DIR ?? defaultLoginBundleDir(),
    mobileAppBundleDir: resolveMobileAppBundleDir(env.CP_MOBILE_APP_BUNDLE_DIR),
    legalDir: env.CP_LEGAL_DIR ?? defaultLegalDir(),
    inviteService,
    dailySignupCap,
    asr,
    adminApiToken: env.CP_ADMIN_API_TOKEN ? env.CP_ADMIN_API_TOKEN : null,
    push: parsePushConfig(env),
  };
}

const DEFAULT_DOUBAO_ENDPOINT = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async';
const DEFAULT_DOUBAO_RESOURCE_ID = 'volc.seedasr.sauc.duration';

function parseOptionalNonNegativeInt(env: NodeJS.ProcessEnv, name: string): number | null {
  const raw = env[name]?.trim();
  if (!raw) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new ConfigError(`${name} must be a non-negative integer, got "${env[name]}"`);
  }
  return value;
}

function parseNonNegativeInt(env: NodeJS.ProcessEnv, name: string, defaultValue: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    return defaultValue;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new ConfigError(`${name} must be a non-negative integer, got "${raw}"`);
  }
  return value;
}

/**
 * ASR voice-gateway configuration (voice channel doc). Volcano credentials
 * arrive ONLY through the environment and must never be logged or committed;
 * selecting `doubao` without either credential form is a startup error.
 */
function parseAsrConfig(env: NodeJS.ProcessEnv): AsrConfig {
  const rawUpstream = env.CP_ASR_UPSTREAM ?? 'stub';
  if (rawUpstream !== 'stub' && rawUpstream !== 'doubao' && rawUpstream !== 'funasr') {
    throw new ConfigError(`CP_ASR_UPSTREAM must be "stub", "doubao", or "funasr", got "${rawUpstream}"`);
  }
  const upstream = rawUpstream as AsrUpstreamKind;

  const doubao = {
    endpoint: env.CP_ASR_DOUBAO_ENDPOINT ?? DEFAULT_DOUBAO_ENDPOINT,
    resourceId: env.CP_ASR_DOUBAO_RESOURCE_ID ?? DEFAULT_DOUBAO_RESOURCE_ID,
    apiKey: env.CP_ASR_DOUBAO_API_KEY ?? null,
    appId: env.CP_ASR_DOUBAO_APP_ID ?? null,
    accessToken: env.CP_ASR_DOUBAO_ACCESS_TOKEN ?? null,
  };
  const funasrEndpoint = env.CP_ASR_FUNASR_ENDPOINT ?? null;

  if (upstream === 'doubao') {
    const hasApiKey = doubao.apiKey !== null && doubao.apiKey !== '';
    const hasLegacyPair =
      (doubao.appId !== null && doubao.appId !== '') &&
      (doubao.accessToken !== null && doubao.accessToken !== '');
    if (!hasApiKey && !hasLegacyPair) {
      throw new ConfigError(
        'CP_ASR_UPSTREAM=doubao requires CP_ASR_DOUBAO_API_KEY (or the legacy ' +
          'CP_ASR_DOUBAO_APP_ID + CP_ASR_DOUBAO_ACCESS_TOKEN pair); credentials are env-only',
      );
    }
  }
  if (upstream === 'funasr' && (funasrEndpoint === null || funasrEndpoint === '')) {
    throw new ConfigError('CP_ASR_UPSTREAM=funasr requires CP_ASR_FUNASR_ENDPOINT (reserved, not yet implemented)');
  }

  return {
    upstream,
    dailyLimitMinutes: parsePositiveInt(env, 'CP_ASR_DAILY_LIMIT_MINUTES', 60),
    maxSessionSeconds: parsePositiveInt(env, 'CP_ASR_MAX_SESSION_SECONDS', 600),
    doubao,
    funasrEndpoint,
    stub: {
      delayMs: parseNonNegativeInt(env, 'CP_ASR_STUB_DELAY_MS', 0),
      disconnectAfterMs: parseNonNegativeInt(env, 'CP_ASR_STUB_DISCONNECT_AFTER_MS', 0),
      slowFinalMs: parseNonNegativeInt(env, 'CP_ASR_STUB_SLOW_FINAL_MS', 0),
    },
  };
}
