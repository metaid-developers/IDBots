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

/**
 * Server-mode (C1) volume layout defaults (2026-12-16 review): the single
 * source for the values applyServerModeEnvDefaults() writes into process.env
 * for every server-mode launch (src/main/server/serverMode.ts imports and
 * re-exports them). They live here — the leaf module — so the gate below can
 * recognize the app's OWN defaults without importing serverMode (which
 * already imports this module).
 */
export const SERVER_MODE_ENV = 'IDBOTS_SERVER_MODE';
export const SERVER_USER_DATA_DEFAULT = '/data/userdata';
export const SERVER_APP_DATA_DEFAULT = '/data/appdata';

/** True when this instance runs on an overridden (isolated) data directory. */
export function hasIsolatedDataDirOverride(env: NodeJS.ProcessEnv = process.env): boolean {
  // Same blank-is-not-an-override semantics as normalizeOverridePath and
  // singleInstanceLock.shouldRefuseSharedUserData.
  const userOverride = env[USER_DATA_PATH_ENV]?.trim();
  const appOverride = env[APP_DATA_PATH_ENV]?.trim();
  if (!userOverride && !appOverride) {
    return false;
  }
  // Server-mode C1 defaults are the APP's own values, not operator isolation
  // (2026-12-16 review): applyServerModeEnvDefaults() writes exactly these two
  // paths into process.env for every server-mode launch, so a plain cloud
  // tenant (provisioning sets no isolation override) must not be gated out of
  // real chain writes — including the server bootstrap's Twin-identity step.
  // A server instance genuinely meant to be isolated carries a CUSTOM path,
  // which still classifies as an override. Any path set in desktop mode keeps
  // the original (pre-review) semantics.
  if (env[SERVER_MODE_ENV] === '1'
    && (!userOverride || userOverride === SERVER_USER_DATA_DEFAULT)
    && (!appOverride || appOverride === SERVER_APP_DATA_DEFAULT)) {
    return false;
  }
  return true;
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
