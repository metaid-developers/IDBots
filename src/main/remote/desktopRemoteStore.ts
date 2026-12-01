/**
 * Desktop Remote Access credential & configuration store (CR-DESK-001, M2).
 *
 * Storage model (Option B):
 * - `deviceToken` and `gatewaySecret` are stored directly in the local SQLite
 *   `kv` store (protected by `0600` POSIX database file permissions, OS disk
 *   encryption, and DSH/egress guards) instead of OS `safeStorage`, avoiding
 *   macOS Keychain password prompts on launch/reboot.
 * - Legacy `enc:v1:<base64>` credentials written by earlier builds are
 *   transparently decrypted once via `safeStorage.decryptString` and
 *   auto-migrated in place to plaintext so subsequent launches never touch
 *   OS Keychain again.
 * - Non-secret configuration (`enabled`, `nodeId`, `deviceName`, `phoneMasked`,
 *   `controlPlaneOrigin`, `preventSleep`, `allowedDirs`, `boundAt`) lives in
 *   the existing SQLite `kv` store so no schema migration is required.
 */

import os from 'node:os';

export const DESKTOP_REMOTE_CONFIG_KEY = 'desktop_remote_config';
export const DESKTOP_REMOTE_CREDENTIALS_KEY = 'desktop_remote_credentials';
export const DEFAULT_CONTROL_PLANE_ORIGIN = 'https://app.idbots.world';
export const REMOTE_SECRET_ENC_PREFIX = 'enc:v1:';

export interface KvStoreLike {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown): void;
}

export interface SafeStorageBackend {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface DesktopRemoteConfig {
  enabled: boolean;
  nodeId: string | null;
  deviceName: string;
  phoneMasked: string | null;
  controlPlaneOrigin: string;
  preventSleep: boolean;
  allowedDirs: string[];
  boundAt: number | null;
}

export interface DesktopRemoteCredentials {
  deviceToken: string;
  gatewaySecret: string;
}

interface StoredRemoteCredentials {
  deviceToken: string;
  gatewaySecret: string;
  updatedAt: number;
}

export class RemoteSafeStorageUnavailableError extends Error {
  readonly code = 'SAFE_STORAGE_UNAVAILABLE';
  constructor(message?: string) {
    super(
      message
        || 'OS credential encryption (Keychain / DPAPI / Secret Service) is unavailable. Remote access credentials cannot be stored securely.',
    );
    this.name = 'RemoteSafeStorageUnavailableError';
  }
}

export class RemoteCredentialDecryptError extends Error {
  readonly code = 'CREDENTIAL_DECRYPT_FAILED';
  constructor(message?: string) {
    super(
      message
        || 'Unable to decrypt legacy remote access credentials via OS Keychain. Please unbind and bind this computer again.',
    );
    this.name = 'RemoteCredentialDecryptError';
  }
}

let cachedElectronSafeStorage: SafeStorageBackend | null | undefined;

function getDefaultSafeStorageBackend(): SafeStorageBackend | null {
  if (cachedElectronSafeStorage !== undefined) {
    return cachedElectronSafeStorage;
  }
  try {
    const electron = require('electron') as { safeStorage?: SafeStorageBackend };
    const ss = electron?.safeStorage;
    if (
      ss
      && typeof ss.isEncryptionAvailable === 'function'
      && typeof ss.encryptString === 'function'
      && typeof ss.decryptString === 'function'
    ) {
      cachedElectronSafeStorage = ss;
      return ss;
    }
  } catch {
    // Plain Node environment (tests).
  }
  cachedElectronSafeStorage = null;
  return null;
}

function isLegacyEncryptedRemoteSecret(value: string): boolean {
  return value.startsWith(REMOTE_SECRET_ENC_PREFIX);
}

export function defaultDesktopDeviceName(): string {
  try {
    const host = os.hostname().trim();
    if (host) {
      return host.replace(/\.local$/i, '').slice(0, 64) || 'My Computer';
    }
  } catch {
    // Fall through.
  }
  return 'My Computer';
}

export function normalizeControlPlaneOrigin(raw: string | null | undefined, allowInsecureLocalhost = true): string {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return DEFAULT_CONTROL_PLANE_ORIGIN;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid control plane URL');
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp = allowInsecureLocalhost
    && parsed.protocol === 'http:'
    && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1');
  if (!isHttps && !isLocalHttp) {
    throw new Error('Control plane URL must use https:// (or http://localhost for local development)');
  }
  return parsed.origin;
}

export function resolveEffectiveControlPlaneOrigin(
  configuredOrigin: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const envOverride = String(env.IDBOTS_CONTROL_PLANE_URL ?? '').trim();
  if (envOverride) {
    try {
      return normalizeControlPlaneOrigin(envOverride, true);
    } catch {
      // Ignore malformed env override and fall back to configured/default origin.
    }
  }
  try {
    return normalizeControlPlaneOrigin(configuredOrigin, true);
  } catch {
    return DEFAULT_CONTROL_PLANE_ORIGIN;
  }
}

export class DesktopRemoteStore {
  private readonly kv: KvStoreLike;
  private readonly safeStorageProvider: () => SafeStorageBackend | null;

  constructor(kv: KvStoreLike, safeStorage?: SafeStorageBackend | null) {
    this.kv = kv;
    this.safeStorageProvider = safeStorage !== undefined
      ? () => safeStorage
      : getDefaultSafeStorageBackend;
  }

  /**
   * Local SQLite credential storage (`0600` file permissions) does not depend
   * on OS Keychain / `safeStorage`, so credential storage is always available.
   */
  isEncryptionAvailable(): boolean {
    return true;
  }

  private isLegacySafeStorageAvailable(): boolean {
    const ss = this.safeStorageProvider();
    if (!ss) return false;
    try {
      return ss.isEncryptionAvailable() === true;
    } catch {
      return false;
    }
  }

  getConfig(): DesktopRemoteConfig {
    const raw = this.kv.get<Partial<DesktopRemoteConfig>>(DESKTOP_REMOTE_CONFIG_KEY);
    const defaultName = defaultDesktopDeviceName();
    const allowedDirs = Array.isArray(raw?.allowedDirs)
      ? raw.allowedDirs.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
      : [];
    let controlPlaneOrigin = DEFAULT_CONTROL_PLANE_ORIGIN;
    if (typeof raw?.controlPlaneOrigin === 'string' && raw.controlPlaneOrigin.trim()) {
      try {
        controlPlaneOrigin = normalizeControlPlaneOrigin(raw.controlPlaneOrigin, true);
      } catch {
        controlPlaneOrigin = DEFAULT_CONTROL_PLANE_ORIGIN;
      }
    }
    return {
      enabled: raw?.enabled === true,
      nodeId: typeof raw?.nodeId === 'string' && raw.nodeId.trim() ? raw.nodeId.trim() : null,
      deviceName: typeof raw?.deviceName === 'string' && raw.deviceName.trim()
        ? raw.deviceName.trim().slice(0, 64)
        : defaultName,
      phoneMasked: typeof raw?.phoneMasked === 'string' && raw.phoneMasked.trim()
        ? raw.phoneMasked.trim()
        : null,
      controlPlaneOrigin,
      preventSleep: raw?.preventSleep !== false,
      allowedDirs,
      boundAt: typeof raw?.boundAt === 'number' && Number.isFinite(raw.boundAt) ? raw.boundAt : null,
    };
  }

  saveConfig(patch: Partial<DesktopRemoteConfig>): DesktopRemoteConfig {
    const current = this.getConfig();
    const next: DesktopRemoteConfig = {
      ...current,
      ...patch,
      deviceName: (patch.deviceName !== undefined ? patch.deviceName : current.deviceName).trim().slice(0, 64)
        || defaultDesktopDeviceName(),
      allowedDirs: patch.allowedDirs !== undefined
        ? [...new Set(patch.allowedDirs.filter((d) => typeof d === 'string' && d.trim().length > 0))]
        : current.allowedDirs,
    };
    if (patch.controlPlaneOrigin !== undefined) {
      next.controlPlaneOrigin = normalizeControlPlaneOrigin(patch.controlPlaneOrigin, true);
    }
    this.kv.set(DESKTOP_REMOTE_CONFIG_KEY, next);
    return next;
  }

  private decryptLegacySecret(stored: string): string {
    const ss = this.safeStorageProvider();
    if (!ss || !this.isLegacySafeStorageAvailable()) {
      throw new RemoteCredentialDecryptError(
        'OS credential decryption (safeStorage) is currently unavailable. Please unbind and bind this computer again.',
      );
    }
    try {
      const payload = Buffer.from(stored.slice(REMOTE_SECRET_ENC_PREFIX.length), 'base64');
      const plain = ss.decryptString(payload).trim();
      if (!plain) {
        throw new Error('empty decrypted secret');
      }
      return plain;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new RemoteCredentialDecryptError(`Failed to decrypt stored remote credential: ${detail}`);
    }
  }

  saveCredentials(creds: DesktopRemoteCredentials): void {
    const deviceToken = String(creds.deviceToken ?? '').trim();
    const gatewaySecret = String(creds.gatewaySecret ?? '').trim();
    if (!deviceToken || !gatewaySecret) {
      throw new Error('deviceToken and gatewaySecret are required');
    }
    const stored: StoredRemoteCredentials = {
      deviceToken,
      gatewaySecret,
      updatedAt: Date.now(),
    };
    this.kv.set(DESKTOP_REMOTE_CREDENTIALS_KEY, stored);
  }

  loadCredentials(): DesktopRemoteCredentials | null {
    const raw = this.kv.get<Partial<StoredRemoteCredentials> | null>(DESKTOP_REMOTE_CREDENTIALS_KEY);
    if (!raw || typeof raw !== 'object') return null;
    if (!raw.deviceToken && !raw.gatewaySecret) return null;
    if (typeof raw.deviceToken !== 'string' || typeof raw.gatewaySecret !== 'string') {
      throw new RemoteCredentialDecryptError('Stored remote credentials are corrupted.');
    }

    const tokenEncrypted = isLegacyEncryptedRemoteSecret(raw.deviceToken);
    const secretEncrypted = isLegacyEncryptedRemoteSecret(raw.gatewaySecret);
    if (!tokenEncrypted && !secretEncrypted) {
      const deviceToken = raw.deviceToken.trim();
      const gatewaySecret = raw.gatewaySecret.trim();
      if (!deviceToken || !gatewaySecret) {
        throw new RemoteCredentialDecryptError('Stored remote credentials are corrupted.');
      }
      return { deviceToken, gatewaySecret };
    }

    const deviceToken = tokenEncrypted
      ? this.decryptLegacySecret(raw.deviceToken)
      : raw.deviceToken.trim();
    const gatewaySecret = secretEncrypted
      ? this.decryptLegacySecret(raw.gatewaySecret)
      : raw.gatewaySecret.trim();
    if (!deviceToken || !gatewaySecret) {
      throw new RemoteCredentialDecryptError('Stored remote credentials are corrupted.');
    }

    // One-time auto-migration: rewrite decrypted legacy enc:v1: credentials as
    // plaintext so subsequent boots never invoke OS Keychain / safeStorage.
    this.saveCredentials({ deviceToken, gatewaySecret });
    return { deviceToken, gatewaySecret };
  }

  clearBinding(): DesktopRemoteConfig {
    this.kv.set(DESKTOP_REMOTE_CREDENTIALS_KEY, null);
    return this.saveConfig({
      enabled: false,
      nodeId: null,
      phoneMasked: null,
      boundAt: null,
    });
  }
}
