import path from 'path';

export const APP_DATA_PATH_ENV = 'IDBOTS_APP_DATA_PATH';
export const USER_DATA_PATH_ENV = 'IDBOTS_USER_DATA_PATH';

type RuntimeDataPathOptions = {
  appDataPath: string;
  currentUserDataPath: string;
  appName: string;
  env?: NodeJS.ProcessEnv;
};

function normalizeOverridePath(value?: string | null): string | undefined {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return undefined;
  return path.resolve(trimmed);
}

export function resolveRuntimeDataPaths(options: RuntimeDataPathOptions): { appDataPath: string; userDataPath: string } {
  const env = options.env ?? process.env;
  const appDataOverride = normalizeOverridePath(env[APP_DATA_PATH_ENV]);
  const userDataOverride = normalizeOverridePath(env[USER_DATA_PATH_ENV]);

  const appDataPath = appDataOverride ?? options.appDataPath;
  const userDataPath = userDataOverride ?? path.join(appDataPath, options.appName);

  return {
    appDataPath,
    userDataPath,
  };
}

/**
 * Isolated-data-dir chain-write gate (WTL batch 3, H6).
 *
 * A 2026-12-01 incident: a verification instance launched with an isolated
 * data directory used its funded wallet to broadcast real transactions (a
 * full Twin identity, six pins) from what is by construction a verification
 * sandbox. Real chain writes are therefore opt-in for isolated instances:
 * every real signing exit — every transaction-broadcast POST site, enumerated
 * fail-closed by tests/chainWriteGate.test.mjs — passes assertChainWriteAllowed
 * before broadcasting. Instances on the default data directory are completely
 * unaffected, read-only chain access is never gated, and draft pin builds
 * (mode: 'draft', no broadcast) stay available for fee/sponsor preflight.
 */
export const CHAIN_WRITES_ENABLE_ENV = 'IDBOTS_ALLOW_CHAIN_WRITES';

function isEnvTruthy(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

/** True when this instance runs on an overridden (isolated) data directory. */
export function hasIsolatedDataDirOverride(env: NodeJS.ProcessEnv = process.env): boolean {
  // Same blank-is-not-an-override semantics as normalizeOverridePath and
  // singleInstanceLock.shouldRefuseSharedUserData.
  return Boolean(env[USER_DATA_PATH_ENV]?.trim() || env[APP_DATA_PATH_ENV]?.trim());
}

export function isChainWriteAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!hasIsolatedDataDirOverride(env)) {
    return true;
  }
  return isEnvTruthy(env[CHAIN_WRITES_ENABLE_ENV]);
}

export function chainWriteGateDenialMessage(): string {
  return (
    'Real chain write refused: this instance runs with an isolated data directory ' +
    `(an ${USER_DATA_PATH_ENV} / ${APP_DATA_PATH_ENV} override), so signing and broadcasting real transactions is disabled by default. ` +
    `Set ${CHAIN_WRITES_ENABLE_ENV}=1 in the environment to explicitly enable chain writes for this isolated instance. ` +
    'Read-only chain access (balances, quotes, indexer reads) is unaffected; no transaction was signed or broadcast.'
  );
}

/** Fail-closed gate for every real signing exit; throws an operator-readable refusal. */
export function assertChainWriteAllowed(env: NodeJS.ProcessEnv = process.env): void {
  if (isChainWriteAllowed(env)) {
    return;
  }
  throw new Error(chainWriteGateDenialMessage());
}
