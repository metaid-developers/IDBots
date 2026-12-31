/**
 * Desktop Remote Access Service (CR-DESK-001, M2).
 *
 * Orchestrates Desktop phone binding, encrypted credential lifecycle, outbound
 * C5 reverse tunnel (`DesktopTunnelClient`), dynamic filesystem confinement,
 * OS wake reconnect (`powerMonitor`), and sleep prevention (`powerSaveBlocker`).
 *
 * Strictly desktop-only: never started in Server Mode (`IDBOTS_SERVER_MODE=1`).
 */

import * as os from 'node:os';
import {
  DesktopRemoteStore,
  normalizeControlPlaneOrigin,
  resolveEffectiveControlPlaneOrigin,
  type DesktopRemoteConfig,
  type DesktopRemoteCredentials,
  type KvStoreLike,
  type SafeStorageBackend,
} from './desktopRemoteStore';
import {
  computeDesktopGatewayPaths,
  validateAllowedDirectoryCandidate,
  type DirectoryValidationResult,
} from './desktopPathPolicy';
import {
  DesktopTunnelClient,
  resolveDesktopPlatform,
  type DesktopTunnelClientSnapshot,
  type DesktopTunnelState,
} from './desktopTunnelClient';
import type { GatewayCoreOptions } from '../gateway/core';
import type { GatewayPaths } from '../gateway/restrictions';
import type { ReadinessState } from '../gateway/readiness';
import type { ActiveGatewayContext } from '../gateway/wiring';
import { GATEWAY_CONTRACT_VERSION } from '../gateway/protocol';

export interface DesktopRemoteStatus {
  state: DesktopTunnelState;
  bound: boolean;
  enabled: boolean;
  nodeId: string | null;
  deviceName: string;
  phoneMasked: string | null;
  controlPlaneOrigin: string;
  preventSleep: boolean;
  allowedDirs: string[];
  defaultWorkspaceDir: string;
  sessionWorkspaceCount: number;
  connectedMobileClients: number;
  lastConnectedAt: number | null;
  lastError: string | null;
  retryInMs: number | null;
  encryptionAvailable: boolean;
  boundAt: number | null;
}

export interface PowerSaveBlockerLike {
  start(type: 'prevent-app-suspension' | 'prevent-display-sleep'): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

export interface PowerMonitorLike {
  on(event: 'resume' | 'unlock-screen', listener: () => void): unknown;
  removeListener(event: 'resume' | 'unlock-screen', listener: () => void): unknown;
}

export interface DesktopRemoteServiceOptions {
  kv: KvStoreLike;
  userDataPath: string;
  appVersion: string;
  commit?: string;
  getDefaultWorkspaceDir: () => string;
  getSessionCwds: () => string[];
  invokeHandler: GatewayCoreOptions['invokeHandler'];
  hasHandler: GatewayCoreOptions['hasHandler'];
  addBroadcastListener: GatewayCoreOptions['addBroadcastListener'];
  storeGet: GatewayCoreOptions['storeGet'];
  getReadiness?: () => ReadinessState;
  registerGatewayContextProvider?: (provider: (() => ActiveGatewayContext | null) | null) => void;
  onStatusChange?: (status: DesktopRemoteStatus) => void;
  logger?: GatewayCoreOptions['logger'];
  safeStorage?: SafeStorageBackend | null;
  powerSaveBlocker?: PowerSaveBlockerLike | null;
  powerMonitor?: PowerMonitorLike | null;
  fetchImpl?: typeof fetch;
  /** Per-request HTTP timeout (ms) for binding endpoints; defaults to 15 000 ms. */
  requestTimeoutMs?: number;
  homeDir?: string;
  backoffScheduleMs?: number[];
  jitterFraction?: number;
}

export interface BindSmsChallenge {
  challengeId: string;
  imageDataUrl: string;
  expiresInSec: number;
}

export interface HumanVerificationInput {
  challengeId: string;
  captchaAnswer: string;
}

export interface SendBindSmsResult {
  success: boolean;
  resendAfterSec?: number;
  /** Present on a successful requestBindSmsCaptcha call. */
  challenge?: BindSmsChallenge;
  error?: string;
  code?: string;
}

export interface SendBindSmsIpcPayload {
  phone?: unknown;
  challengeId?: unknown;
  captchaAnswer?: unknown;
}

/**
 * Normalizes the `remoteAccess:sendBindSms` IPC payload sent by the preload:
 * `{ phone, challengeId, captchaAnswer }`. Keeping this parser shared between
 * main.ts and tests prevents a field-name mismatch from silently dropping the
 * human-verification answer before the control-plane request.
 */
export function parseSendBindSmsIpcPayload(
  payload: SendBindSmsIpcPayload | null | undefined,
): { phone: string; humanVerification?: HumanVerificationInput } {
  const phone = typeof payload?.phone === 'string' ? payload.phone : '';
  const challengeId = typeof payload?.challengeId === 'string' ? payload.challengeId : '';
  const captchaAnswer = typeof payload?.captchaAnswer === 'string' ? payload.captchaAnswer : '';
  return {
    phone,
    ...(challengeId.length > 0 && captchaAnswer.length > 0
      ? { humanVerification: { challengeId, captchaAnswer } }
      : {}),
  };
}

export interface VerifyBindSmsInput {
  phone: string;
  code: string;
  deviceName?: string;
}

export interface RemoteActionResult {
  success: boolean;
  status?: DesktopRemoteStatus;
  error?: string;
  code?: string;
}

function defaultDesktopReadiness(appVersion: string, commit: string): ReadinessState {
  return {
    phase: 'ready',
    version: appVersion,
    commit,
    contractVersion: GATEWAY_CONTRACT_VERSION,
    onboarding: {
      identity: 'done',
      llmProvider: 'done',
      twinMetabot: 'done',
      workspace: 'done',
      trafficAccount: 'done',
      redeemCode: 'skipped',
      globalMetaId: null,
      twinMetabotId: null,
    },
    error: null,
  };
}

/**
 * Normalize a user-entered phone number before calling the control plane.
 * Matches the mobile login form: strips spaces/hyphens and prepends `+86` for
 * bare 11-digit mainland China mobile numbers (or `+` for `861xxxxxxxxxx`).
 */
export function normalizeDesktopBindPhone(raw: string): string {
  const compact = String(raw ?? '').trim().replace(/[\s-]+/g, '');
  if (/^1\d{10}$/.test(compact)) {
    return `+86${compact}`;
  }
  if (/^86(1\d{10})$/.test(compact)) {
    return `+${compact}`;
  }
  return compact;
}

function parseControlPlaneError(
  status: number,
  body: unknown,
  fallback: string,
): { code?: string; message: string } {
  if (body && typeof body === 'object') {
    const err = (body as { error?: { code?: unknown; message?: unknown } }).error;
    if (err && typeof err === 'object') {
      const code = typeof err.code === 'string' ? err.code : undefined;
      const message = typeof err.message === 'string' && err.message.trim()
        ? err.message.trim()
        : fallback;
      return { code, message };
    }
  }
  return { message: `${fallback} (HTTP ${status})` };
}

const DEFAULT_BIND_REQUEST_TIMEOUT_MS = 15_000;

export class DesktopRemoteService {
  private readonly opts: DesktopRemoteServiceOptions;
  private readonly store: DesktopRemoteStore;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly commit: string;
  private readonly homeDir: string;

  private client: DesktopTunnelClient | null = null;
  private activeCreds: DesktopRemoteCredentials | null = null;
  private lastError: string | null = null;
  private sleepBlockerId: number | null = null;
  private powerMonitorAttached = false;
  private disposed = false;

  private readonly onResumeOrUnlock = () => {
    this.client?.triggerImmediateReconnect('power_resume');
  };

  constructor(options: DesktopRemoteServiceOptions) {
    this.opts = options;
    this.store = new DesktopRemoteStore(options.kv, options.safeStorage);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_BIND_REQUEST_TIMEOUT_MS;
    this.commit = options.commit || 'desktop';
    this.homeDir = options.homeDir ?? os.homedir();
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    if (!(this.requestTimeoutMs > 0)) {
      return this.fetchImpl(url, init);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private getEffectiveOrigin(config?: DesktopRemoteConfig): string {
    const cfg = config ?? this.store.getConfig();
    return resolveEffectiveControlPlaneOrigin(cfg.controlPlaneOrigin);
  }

  private computePaths(): GatewayPaths {
    const cfg = this.store.getConfig();
    const defaultWorkspaceDir = this.opts.getDefaultWorkspaceDir();
    let sessionCwds: string[] = [];
    try {
      sessionCwds = this.opts.getSessionCwds();
    } catch {
      sessionCwds = [];
    }
    return computeDesktopGatewayPaths({
      userDataPath: this.opts.userDataPath,
      defaultWorkspaceDir,
      sessionCwds,
      userAllowedDirs: cfg.allowedDirs,
      homeDir: this.homeDir,
    });
  }

  private getActiveGatewayContext(): ActiveGatewayContext | null {
    const cfg = this.store.getConfig();
    if (!cfg.enabled || !cfg.nodeId || !this.activeCreds || !this.client) {
      return null;
    }
    const snap = this.client.getSnapshot();
    if (snap.state !== 'online') {
      return null;
    }
    return {
      secret: this.activeCreds.gatewaySecret,
      tenantId: cfg.nodeId,
      paths: this.computePaths(),
    };
  }

  /**
   * Initialize the remote service after app ready & stores initialized.
   * Automatically reconnects if the user previously bound and enabled remote access.
   */
  start(): void {
    if (this.disposed) return;

    this.opts.registerGatewayContextProvider?.(() => this.getActiveGatewayContext());
    this.attachPowerMonitor();

    const cfg = this.store.getConfig();
    if (!cfg.nodeId || !cfg.enabled) {
      this.emitStatus();
      return;
    }

    try {
      const creds = this.store.loadCredentials();
      if (!creds) {
        this.lastError = 'Stored remote access credentials are missing. Please bind this computer again.';
        this.emitStatus();
        return;
      }
      this.activeCreds = creds;
      this.startTunnelWith(cfg, creds);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.opts.logger?.('error', 'desktop-remote', 'failed to load encrypted credentials on boot', {
        error: this.lastError,
      });
      this.emitStatus();
    }
  }

  private attachPowerMonitor(): void {
    if (this.powerMonitorAttached || !this.opts.powerMonitor) return;
    try {
      this.opts.powerMonitor.on('resume', this.onResumeOrUnlock);
      this.opts.powerMonitor.on('unlock-screen', this.onResumeOrUnlock);
      this.powerMonitorAttached = true;
    } catch {
      // Ignore in headless/test environments.
    }
  }

  private detachPowerMonitor(): void {
    if (!this.powerMonitorAttached || !this.opts.powerMonitor) return;
    try {
      this.opts.powerMonitor.removeListener('resume', this.onResumeOrUnlock);
      this.opts.powerMonitor.removeListener('unlock-screen', this.onResumeOrUnlock);
    } catch {
      // Ignore.
    }
    this.powerMonitorAttached = false;
  }

  private syncSleepBlocker(snap?: DesktopTunnelClientSnapshot): void {
    const blocker = this.opts.powerSaveBlocker;
    if (!blocker) return;
    const cfg = this.store.getConfig();
    const current = snap ?? this.client?.getSnapshot();
    const shouldBlock =
      !this.disposed
      && cfg.enabled
      && cfg.preventSleep
      && current?.state === 'online'
      && (current.connectedMobileClients ?? 0) > 0;

    if (shouldBlock) {
      if (this.sleepBlockerId === null || !blocker.isStarted(this.sleepBlockerId)) {
        try {
          this.sleepBlockerId = blocker.start('prevent-app-suspension');
        } catch {
          this.sleepBlockerId = null;
        }
      }
    } else if (this.sleepBlockerId !== null) {
      try {
        if (blocker.isStarted(this.sleepBlockerId)) {
          blocker.stop(this.sleepBlockerId);
        }
      } catch {
        // Ignore.
      }
      this.sleepBlockerId = null;
    }
  }

  private startTunnelWith(cfg: DesktopRemoteConfig, creds: DesktopRemoteCredentials): void {
    if (!cfg.nodeId) return;
    this.stopTunnel('restarting');
    this.lastError = null;
    this.activeCreds = creds;

    const readiness = this.opts.getReadiness ?? (() => defaultDesktopReadiness(this.opts.appVersion, this.commit));
    const client = new DesktopTunnelClient({
      nodeId: cfg.nodeId,
      deviceToken: creds.deviceToken,
      gatewaySecret: creds.gatewaySecret,
      deviceName: cfg.deviceName,
      controlPlaneOrigin: this.getEffectiveOrigin(cfg),
      appVersion: this.opts.appVersion,
      commit: this.commit,
      contractVersion: GATEWAY_CONTRACT_VERSION,
      platform: resolveDesktopPlatform(),
      tier: 'P2',
      getPaths: () => this.computePaths(),
      readiness,
      invokeHandler: this.opts.invokeHandler,
      hasHandler: this.opts.hasHandler,
      addBroadcastListener: this.opts.addBroadcastListener,
      storeGet: this.opts.storeGet,
      logger: this.opts.logger,
      capabilities: { revealMnemonic: false },
      backoffScheduleMs: this.opts.backoffScheduleMs,
      jitterFraction: this.opts.jitterFraction,
      fetchImpl: this.fetchImpl,
      onSnapshotChange: (snap) => {
        if (snap.lastError) {
          this.lastError = snap.lastError;
        } else if (snap.state === 'online') {
          this.lastError = null;
        }
        this.syncSleepBlocker(snap);
        this.emitStatus();
      },
    });
    this.client = client;
    client.start();
    this.emitStatus();
  }

  private stopTunnel(reason: string): void {
    if (this.client) {
      this.client.dispose(reason);
      this.client = null;
    }
    this.syncSleepBlocker();
  }

  getStatus(): DesktopRemoteStatus {
    const cfg = this.store.getConfig();
    const defaultWorkspaceDir = this.opts.getDefaultWorkspaceDir();
    let sessionWorkspaceCount = 0;
    try {
      const unique = new Set(
        this.opts.getSessionCwds()
          .map((c) => String(c ?? '').trim())
          .filter(Boolean),
      );
      sessionWorkspaceCount = unique.size;
    } catch {
      sessionWorkspaceCount = 0;
    }

    const bound = Boolean(cfg.nodeId);
    const snap = this.client?.getSnapshot();
    let state: DesktopTunnelState;
    if (!bound) {
      state = 'unbound';
    } else if (!cfg.enabled) {
      state = 'paused';
    } else if (snap) {
      state = snap.state;
    } else if (this.lastError) {
      state = 'error';
    } else {
      state = 'paused';
    }

    return {
      state,
      bound,
      enabled: cfg.enabled,
      nodeId: cfg.nodeId,
      deviceName: cfg.deviceName,
      phoneMasked: cfg.phoneMasked,
      controlPlaneOrigin: this.getEffectiveOrigin(cfg),
      preventSleep: cfg.preventSleep,
      allowedDirs: cfg.allowedDirs,
      defaultWorkspaceDir,
      sessionWorkspaceCount,
      connectedMobileClients: snap?.connectedMobileClients ?? 0,
      lastConnectedAt: snap?.lastConnectedAt ?? null,
      lastError: snap?.lastError ?? this.lastError,
      retryInMs: snap?.retryInMs ?? null,
      encryptionAvailable: this.store.isEncryptionAvailable(),
      boundAt: cfg.boundAt,
    };
  }

  private emitStatus(): void {
    try {
      this.opts.onStatusChange?.(this.getStatus());
    } catch {
      // Never let UI broadcast failure disrupt remote service.
    }
  }

  /**
   * Fetch a fresh one-time graphical human-verification challenge from the
   * control plane. The returned PNG data URL is shown in the binding form and
   * its answer is submitted together with sendBindSms.
   */
  async requestBindSmsCaptcha(phone: string): Promise<SendBindSmsResult> {
    const trimmedPhone = normalizeDesktopBindPhone(phone);
    if (!trimmedPhone) {
      return { success: false, code: 'INVALID_PHONE', error: 'Phone number is required.' };
    }

    const origin = this.getEffectiveOrigin();
    try {
      const res = await this.fetchWithTimeout(`${origin}/api/v1/desktop/bind/sms/captcha`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone: trimmedPhone }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        const parsed = parseControlPlaneError(res.status, json, 'Failed to load human verification');
        return { success: false, code: parsed.code, error: parsed.message };
      }
      const payload = json as {
        challengeId?: unknown;
        imageDataUrl?: unknown;
        expiresInSec?: unknown;
      };
      if (
        typeof payload?.challengeId !== 'string'
        || payload.challengeId.length === 0
        || typeof payload?.imageDataUrl !== 'string'
        || !payload.imageDataUrl.startsWith('data:image/png;base64,')
      ) {
        return {
          success: false,
          code: 'MALFORMED_RESPONSE',
          error: 'Unexpected response from control plane.',
        };
      }
      const expiresInSec =
        typeof payload.expiresInSec === 'number' && payload.expiresInSec > 0
          ? payload.expiresInSec
          : 300;
      return {
        success: true,
        challenge: {
          challengeId: payload.challengeId,
          imageDataUrl: payload.imageDataUrl,
          expiresInSec,
        },
      };
    } catch (err) {
      return {
        success: false,
        code: 'NETWORK_ERROR',
        error: `Unable to reach control plane: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async sendBindSms(phone: string, humanVerification?: HumanVerificationInput): Promise<SendBindSmsResult> {
    const trimmedPhone = normalizeDesktopBindPhone(phone);
    if (!trimmedPhone) {
      return { success: false, code: 'INVALID_PHONE', error: 'Phone number is required.' };
    }
    if (!this.store.isEncryptionAvailable()) {
      return {
        success: false,
        code: 'SAFE_STORAGE_UNAVAILABLE',
        error: 'OS credential encryption (Keychain / DPAPI / Secret Service) is unavailable on this machine.',
      };
    }

    const origin = this.getEffectiveOrigin();
    try {
      const res = await this.fetchWithTimeout(`${origin}/api/v1/desktop/bind/sms/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          phone: trimmedPhone,
          ...(humanVerification
            ? {
                captchaId: humanVerification.challengeId,
                captchaAnswer: humanVerification.captchaAnswer,
              }
            : {}),
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        const parsed = parseControlPlaneError(res.status, json, 'Failed to send verification code');
        return { success: false, code: parsed.code, error: parsed.message };
      }
      const resendAfterSec = typeof (json as { resendAfterSec?: unknown })?.resendAfterSec === 'number'
        ? (json as { resendAfterSec: number }).resendAfterSec
        : 60;
      return { success: true, resendAfterSec };
    } catch (err) {
      return {
        success: false,
        code: 'NETWORK_ERROR',
        error: `Unable to reach control plane: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async verifyBindSms(input: VerifyBindSmsInput): Promise<RemoteActionResult> {
    const phone = normalizeDesktopBindPhone(input.phone);
    const code = String(input.code ?? '').trim();
    if (!phone || !code) {
      return { success: false, code: 'INVALID_ARGS', error: 'Phone number and verification code are required.' };
    }
    if (!this.store.isEncryptionAvailable()) {
      return {
        success: false,
        code: 'SAFE_STORAGE_UNAVAILABLE',
        error: 'OS credential encryption (Keychain / DPAPI / Secret Service) is unavailable on this machine.',
      };
    }

    const cfgBefore = this.store.getConfig();
    const deviceName = (input.deviceName ?? cfgBefore.deviceName).trim().slice(0, 64) || cfgBefore.deviceName;
    const origin = this.getEffectiveOrigin(cfgBefore);

    let res: Response;
    try {
      res = await this.fetchWithTimeout(`${origin}/api/v1/desktop/bind/sms/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          phone,
          code,
          deviceName,
          platform: resolveDesktopPlatform(),
          appVersion: this.opts.appVersion,
          contractVersion: GATEWAY_CONTRACT_VERSION,
        }),
      });
    } catch (err) {
      return {
        success: false,
        code: 'NETWORK_ERROR',
        error: `Unable to reach control plane: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const json = await res.json().catch(() => null);
    if (!res.ok) {
      const parsed = parseControlPlaneError(res.status, json, 'Verification failed');
      return { success: false, code: parsed.code, error: parsed.message };
    }

    const payload = json as {
      nodeId?: unknown;
      deviceToken?: unknown;
      gatewaySecret?: unknown;
      user?: { phoneMasked?: unknown };
    };
    if (
      typeof payload?.nodeId !== 'string'
      || typeof payload?.deviceToken !== 'string'
      || typeof payload?.gatewaySecret !== 'string'
    ) {
      return { success: false, code: 'MALFORMED_RESPONSE', error: 'Unexpected response from control plane.' };
    }

    const creds: DesktopRemoteCredentials = {
      deviceToken: payload.deviceToken,
      gatewaySecret: payload.gatewaySecret,
    };
    try {
      this.store.saveCredentials(creds);
    } catch (err) {
      return {
        success: false,
        code: 'SAFE_STORAGE_UNAVAILABLE',
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const phoneMasked = typeof payload.user?.phoneMasked === 'string'
      ? payload.user.phoneMasked
      : null;

    const nextCfg = this.store.saveConfig({
      enabled: true,
      nodeId: payload.nodeId,
      deviceName,
      phoneMasked,
      boundAt: Date.now(),
    });
    this.startTunnelWith(nextCfg, creds);
    return { success: true, status: this.getStatus() };
  }

  async unbind(): Promise<RemoteActionResult> {
    const cfg = this.store.getConfig();
    const origin = this.getEffectiveOrigin(cfg);
    let token = this.activeCreds?.deviceToken ?? null;
    if (!token) {
      try {
        token = this.store.loadCredentials()?.deviceToken ?? null;
      } catch {
        token = null;
      }
    }

    this.stopTunnel('desktop_unbound');
    this.activeCreds = null;
    this.lastError = null;

    if (token) {
      try {
        await this.fetchImpl(`${origin}/api/v1/desktop/unbind`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
        });
      } catch {
        // Best-effort remote revoke; local credentials are always cleared.
      }
    }

    this.store.clearBinding();
    this.emitStatus();
    return { success: true, status: this.getStatus() };
  }

  setEnabled(enabled: boolean): RemoteActionResult {
    const cfg = this.store.getConfig();
    if (!cfg.nodeId) {
      return { success: false, code: 'NOT_BOUND', error: 'Bind a phone number before enabling remote access.' };
    }

    if (!enabled) {
      this.store.saveConfig({ enabled: false });
      this.stopTunnel('desktop_paused');
      this.emitStatus();
      return { success: true, status: this.getStatus() };
    }

    try {
      const creds = this.activeCreds ?? this.store.loadCredentials();
      if (!creds) {
        return {
          success: false,
          code: 'CREDENTIALS_MISSING',
          error: 'Stored remote credentials are missing. Please bind this computer again.',
        };
      }
      const nextCfg = this.store.saveConfig({ enabled: true });
      this.startTunnelWith(nextCfg, creds);
      return { success: true, status: this.getStatus() };
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.emitStatus();
      return { success: false, code: 'CREDENTIAL_DECRYPT_FAILED', error: this.lastError };
    }
  }

  reconnectNow(): RemoteActionResult {
    const cfg = this.store.getConfig();
    if (!cfg.nodeId || !cfg.enabled) {
      return { success: false, code: 'NOT_ENABLED', error: 'Remote access is not enabled.' };
    }
    if (!this.client) {
      return this.setEnabled(true);
    }
    this.client.triggerImmediateReconnect('manual');
    return { success: true, status: this.getStatus() };
  }

  async renameDevice(deviceName: string): Promise<RemoteActionResult> {
    const trimmed = String(deviceName ?? '').trim();
    if (trimmed.length === 0 || trimmed.length > 64) {
      return { success: false, code: 'INVALID_ARGS', error: 'Device name must be 1–64 characters.' };
    }

    const nextCfg = this.store.saveConfig({ deviceName: trimmed });
    this.client?.setDeviceName(trimmed);

    // Sync updated deviceName to Control Plane if bound (tunnel-ticket persists deviceName).
    const token = this.activeCreds?.deviceToken;
    if (nextCfg.nodeId && token) {
      const origin = this.getEffectiveOrigin(nextCfg);
      try {
        await this.fetchImpl(`${origin}/api/v1/desktop/tunnel-ticket`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            deviceName: trimmed,
            appVersion: this.opts.appVersion,
            contractVersion: GATEWAY_CONTRACT_VERSION,
          }),
        });
      } catch {
        // Non-fatal: will sync automatically on next reconnect as well.
      }
    }

    this.emitStatus();
    return { success: true, status: this.getStatus() };
  }

  setPreventSleep(preventSleep: boolean): RemoteActionResult {
    this.store.saveConfig({ preventSleep: Boolean(preventSleep) });
    this.syncSleepBlocker();
    this.emitStatus();
    return { success: true, status: this.getStatus() };
  }

  addAllowedDir(rawPath: string): RemoteActionResult {
    const validation: DirectoryValidationResult = validateAllowedDirectoryCandidate(rawPath, {
      homeDir: this.homeDir,
      userDataPath: this.opts.userDataPath,
    });
    if (!validation.ok || !validation.resolvedPath) {
      return {
        success: false,
        code: validation.code ?? 'INVALID_DIR',
        error: validation.error ?? 'Directory cannot be shared.',
      };
    }

    const cfg = this.store.getConfig();
    if (!cfg.allowedDirs.includes(validation.resolvedPath)) {
      this.store.saveConfig({
        allowedDirs: [...cfg.allowedDirs, validation.resolvedPath],
      });
    }
    this.emitStatus();
    return { success: true, status: this.getStatus() };
  }

  removeAllowedDir(dirPath: string): RemoteActionResult {
    const target = String(dirPath ?? '').trim();
    const cfg = this.store.getConfig();
    this.store.saveConfig({
      allowedDirs: cfg.allowedDirs.filter((d) => d !== target),
    });
    this.emitStatus();
    return { success: true, status: this.getStatus() };
  }

  setControlPlaneOrigin(rawOrigin: string): RemoteActionResult {
    let normalized: string;
    try {
      normalized = normalizeControlPlaneOrigin(rawOrigin, true);
    } catch (err) {
      return {
        success: false,
        code: 'INVALID_URL',
        error: err instanceof Error ? err.message : 'Invalid control plane URL.',
      };
    }

    const cfg = this.store.getConfig();
    if (cfg.nodeId) {
      return {
        success: false,
        code: 'MUST_UNBIND_FIRST',
        error: 'Unbind this computer before changing the control plane URL.',
      };
    }

    this.store.saveConfig({ controlPlaneOrigin: normalized });
    this.emitStatus();
    return { success: true, status: this.getStatus() };
  }

  dispose(reason = 'app_shutdown'): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachPowerMonitor();
    this.stopTunnel(reason);
    this.opts.registerGatewayContextProvider?.(null);
    this.activeCreds = null;
  }
}
