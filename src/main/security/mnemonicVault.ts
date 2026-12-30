/**
 * Storage codec & legacy migration for wallet mnemonics stored in SQLite
 * (`metabot_wallets` and `user_identity`).
 *
 * Security & recovery model (Option B):
 * - New writes are stored as plaintext inside `idbots.sqlite`, which is
 *   protected by `0600` owner-only POSIX file permissions, OS full-disk
 *   encryption (FileVault / BitLocker), DSH sensitive-access file guards,
 *   and outbound secret-egress DLP.
 * - We intentionally do NOT encrypt new rows with Electron's OS `safeStorage`
 *   (macOS Keychain / Windows DPAPI): on macOS it triggers recurring system
 *   Keychain password prompts, and on both macOS and Windows it binds
 *   `idbots.sqlite` to a single OS keychain/account so backups cannot be
 *   restored on another machine or fresh OS install.
 * - Legacy v1.1.3 rows tagged with `enc:v1:<base64>` remain transparently
 *   readable via `decryptMnemonicAtRest` and are decrypted back to plaintext
 *   in a one-time idempotent startup migration (`migrateEncryptedMnemonicsToPlaintext`).
 *   Once no `enc:v1:` rows remain, `safeStorage` (macOS Keychain) is never
 *   touched again.
 */

import type { SqliteDatabase as Database } from '../sqliteTypes';

export const MNEMONIC_ENC_PREFIX = 'enc:v1:';

export interface MnemonicVaultBackend {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

let customBackendForTests: MnemonicVaultBackend | null = null;
let cachedElectronSafeStorage: MnemonicVaultBackend | null | undefined = undefined;
/**
 * Process-local negative cache for legacy `enc:v1:` ciphertexts whose
 * decryption failed during startup migration or best-effort background scans
 * (e.g. outbound DLP). Prevents repeated `safeStorage.decryptString` calls
 * from triggering recurring macOS Keychain prompts on every outbound check.
 */
const undecryptableLegacyCiphertexts = new Set<string>();

function getElectronSafeStorage(): MnemonicVaultBackend | null {
  if (customBackendForTests) {
    return customBackendForTests;
  }
  if (cachedElectronSafeStorage !== undefined) {
    return cachedElectronSafeStorage;
  }
  try {
    const electron = require('electron') as { safeStorage?: MnemonicVaultBackend };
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
    // Running outside Electron (e.g. plain Node tests or headless CLI).
  }
  cachedElectronSafeStorage = null;
  return null;
}

/** Override safeStorage backend in unit tests; pass `null` to restore default. */
export function setMnemonicVaultBackendForTests(backend: MnemonicVaultBackend | null): void {
  customBackendForTests = backend;
  undecryptableLegacyCiphertexts.clear();
}

export function isEncryptedMnemonic(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(MNEMONIC_ENC_PREFIX);
}

export function isMnemonicEncryptionAvailable(): boolean {
  const ss = getElectronSafeStorage();
  if (!ss) return false;
  try {
    return ss.isEncryptionAvailable() === true;
  } catch {
    return false;
  }
}

/**
 * Normalize a mnemonic for SQLite persistence without invoking OS `safeStorage`.
 * Kept as a stable helper for callers (`MetabotStore`, `UserIdentityStore`).
 */
export function encryptMnemonicAtRest(mnemonic: string): string {
  return String(mnemonic ?? '');
}

function formatSafeStorageDecryptUnavailableError(cause?: string): Error {
  const detail = cause && cause.trim() ? cause.trim() : 'Decryption is not available.';
  return new Error(
    `Cannot decrypt legacy at-rest mnemonic via safeStorage.decryptString: ${detail} `
    + 'Check OS Keychain / Safe Storage access for this app build (or switch back to the build/signature that created the Keychain item).'
  );
}

/**
 * Read a stored mnemonic value. Plaintext rows return immediately without
 * touching OS `safeStorage`. Legacy v1.1.3 `enc:v1:` rows are transparently
 * decrypted via `safeStorage.decryptString`.
 */
export function decryptMnemonicAtRest(stored: string): string {
  const value = String(stored ?? '');
  if (!isEncryptedMnemonic(value)) {
    return value;
  }
  const ss = getElectronSafeStorage();
  if (!ss) {
    throw new Error('Cannot decrypt legacy at-rest mnemonic: OS safeStorage backend is unavailable');
  }
  let available = false;
  try {
    available = ss.isEncryptionAvailable() === true;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw formatSafeStorageDecryptUnavailableError(msg);
  }
  if (!available) {
    throw formatSafeStorageDecryptUnavailableError('Decryption is not available.');
  }
  const payload = value.slice(MNEMONIC_ENC_PREFIX.length);
  const buffer = Buffer.from(payload, 'base64');
  try {
    const decrypted = ss.decryptString(buffer);
    undecryptableLegacyCiphertexts.delete(value);
    return decrypted;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/decryption is not available/i.test(msg)) {
      throw formatSafeStorageDecryptUnavailableError(msg);
    }
    throw error;
  }
}

/**
 * Best-effort variant for non-fatal background scanning (e.g. secret egress
 * fingerprint registration). An empty string is a watch-only identity.
 * Returns null if the value is missing or a row cannot be decrypted.
 * Caches undecryptable legacy `enc:v1:` ciphertexts in-memory so subsequent
 * background scans do not re-invoke OS `safeStorage` / Keychain prompts.
 */
export function tryDecryptMnemonicAtRest(stored: string | null | undefined): string | null {
  if (stored === '') return '';
  const value = String(stored ?? '').trim();
  if (!value) return null;
  if (isEncryptedMnemonic(value) && undecryptableLegacyCiphertexts.has(value)) {
    return null;
  }
  try {
    const plain = decryptMnemonicAtRest(value).trim();
    return plain || null;
  } catch {
    if (isEncryptedMnemonic(value)) {
      undecryptableLegacyCiphertexts.add(value);
    }
    return null;
  }
}

export interface MnemonicDecryptMigrationResult {
  decryptedWallets: number;
  decryptedUserIdentity: number;
  failedWallets: number;
  failedUserIdentity: number;
  skipped: boolean;
  hadEncryptedRows: boolean;
}

/**
 * Safe, idempotent upgrade migration for users coming from v1.1.3:
 * - Scans `metabot_wallets` and `user_identity` for legacy `enc:v1:` rows.
 * - If none exist (fresh installs, <=v1.1.2 upgrades, or already-migrated DBs),
 *   returns immediately WITHOUT touching OS `safeStorage` / Keychain.
 * - Otherwise decrypts each `enc:v1:` row once and persists plaintext back to
 *   SQLite so subsequent launches never need OS Keychain access and backups
 *   remain portable across machines.
 * - Any row that fails to decrypt is left untouched (never corrupted or lost).
 */
export function migrateEncryptedMnemonicsToPlaintext(
  db: Database,
  saveDb: () => void,
): MnemonicDecryptMigrationResult {
  const encryptedWalletRows: Array<{ id: number; raw: string }> = [];
  const encryptedIdentityRows: Array<{ id: number; raw: string }> = [];

  try {
    const walletRows = db.exec('SELECT id, mnemonic FROM metabot_wallets');
    for (const row of walletRows[0]?.values ?? []) {
      const id = Number(row[0]);
      const raw = typeof row[1] === 'string' ? row[1] : '';
      if (isEncryptedMnemonic(raw)) {
        encryptedWalletRows.push({ id, raw });
      }
    }
  } catch {
    // Table may not exist yet in partial test DBs.
  }

  try {
    const identityRows = db.exec('SELECT id, mnemonic FROM user_identity');
    for (const row of identityRows[0]?.values ?? []) {
      const id = Number(row[0]);
      const raw = typeof row[1] === 'string' ? row[1] : '';
      if (isEncryptedMnemonic(raw)) {
        encryptedIdentityRows.push({ id, raw });
      }
    }
  } catch {
    // Table may not exist yet in partial test DBs.
  }

  const hadEncryptedRows = encryptedWalletRows.length > 0 || encryptedIdentityRows.length > 0;
  if (!hadEncryptedRows) {
    return {
      decryptedWallets: 0,
      decryptedUserIdentity: 0,
      failedWallets: 0,
      failedUserIdentity: 0,
      skipped: false,
      hadEncryptedRows: false,
    };
  }

  if (!isMnemonicEncryptionAvailable()) {
    for (const item of encryptedWalletRows) {
      undecryptableLegacyCiphertexts.add(item.raw.trim());
    }
    for (const item of encryptedIdentityRows) {
      undecryptableLegacyCiphertexts.add(item.raw.trim());
    }
    return {
      decryptedWallets: 0,
      decryptedUserIdentity: 0,
      failedWallets: encryptedWalletRows.length,
      failedUserIdentity: encryptedIdentityRows.length,
      skipped: true,
      hadEncryptedRows: true,
    };
  }

  let decryptedWallets = 0;
  let decryptedUserIdentity = 0;
  let failedWallets = 0;
  let failedUserIdentity = 0;

  if (encryptedWalletRows.length > 0) {
    const pendingWalletUpdates: Array<{ id: number; plain: string }> = [];
    for (const item of encryptedWalletRows) {
      try {
        const plain = decryptMnemonicAtRest(item.raw);
        if (plain && !isEncryptedMnemonic(plain)) {
          pendingWalletUpdates.push({ id: item.id, plain });
        } else {
          undecryptableLegacyCiphertexts.add(item.raw.trim());
          failedWallets += 1;
        }
      } catch {
        undecryptableLegacyCiphertexts.add(item.raw.trim());
        failedWallets += 1;
      }
    }

    if (pendingWalletUpdates.length > 0) {
      // metabot_wallets carries an append-only BEFORE UPDATE trigger; drop it
      // only for this one-shot ciphertext->plaintext migration and restore it
      // unconditionally in finally so the append-only invariant remains intact.
      const triggerExists =
        (db.exec(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'prevent_metabot_wallets_update'"
        )[0]?.values?.length ?? 0) > 0;
      if (triggerExists) {
        db.run('DROP TRIGGER IF EXISTS prevent_metabot_wallets_update');
      }
      try {
        for (const item of pendingWalletUpdates) {
          try {
            db.run('UPDATE metabot_wallets SET mnemonic = ? WHERE id = ?', [item.plain, item.id]);
            decryptedWallets += 1;
          } catch {
            // Preserve the row untouched if an unexpected constraint (e.g. UNIQUE) occurs.
            failedWallets += 1;
          }
        }
      } finally {
        if (triggerExists) {
          db.run(`
            CREATE TRIGGER IF NOT EXISTS prevent_metabot_wallets_update
            BEFORE UPDATE ON metabot_wallets
            BEGIN
              SELECT RAISE(ABORT, 'Security Error: metabot_wallets table is append-only. Updates are strictly prohibited.');
            END;
          `);
        }
      }
    }
  }

  for (const item of encryptedIdentityRows) {
    try {
      const plain = decryptMnemonicAtRest(item.raw);
      if (plain && !isEncryptedMnemonic(plain)) {
        db.run('UPDATE user_identity SET mnemonic = ? WHERE id = ?', [plain, item.id]);
        decryptedUserIdentity += 1;
      } else {
        undecryptableLegacyCiphertexts.add(item.raw.trim());
        failedUserIdentity += 1;
      }
    } catch {
      undecryptableLegacyCiphertexts.add(item.raw.trim());
      failedUserIdentity += 1;
    }
  }

  if (decryptedWallets > 0 || decryptedUserIdentity > 0) {
    saveDb();
  }

  return {
    decryptedWallets,
    decryptedUserIdentity,
    failedWallets,
    failedUserIdentity,
    skipped: false,
    hadEncryptedRows: true,
  };
}
