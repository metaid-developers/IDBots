import type { CoworkConfig, CoworkSession } from '@/types/cowork';
import {
  MOBILE_OPEN_SESSION_STORAGE_KEY,
  type CoworkBootstrapPreload,
  type PendingPermissionEntry,
} from '@/services/coworkSessionController';
import type { CoworkSessionSummary, MobileMetabot, MockSkill } from '../../bridge/types';
import { getMobileElectron, hasAppBridge } from '../appBridge';
import { createNodeScopedStorage, getActiveNodeId } from '../nodeContext';

export interface MobileBootstrapSnapshotPayload {
  success: true;
  appConfig: Record<string, unknown> | null;
  metabots: MobileMetabot[] | null;
  skills: MockSkill[] | null;
  coworkConfig: Pick<CoworkConfig, 'workingDirectory' | 'systemPrompt'> | Record<string, unknown> | null;
  sessions: CoworkSessionSummary[] | null;
  session: CoworkSession | null;
  pendingPermissions: PendingPermissionEntry[] | null;
  unreadNotificationCount: number | null;
  sessionOmitted?: boolean;
}

const BOOTSTRAP_SNAPSHOT_TTL_MS = 10_000;

let inFlightPromise: Promise<MobileBootstrapSnapshotPayload | null> | null = null;
let resolvedSnapshot: MobileBootstrapSnapshotPayload | null = null;
let resolvedAt = 0;
let chatPreloadConsumed = false;

function readSavedOpenSessionForBootstrap(): { openSessionId: string | null; explicitNew: boolean } {
  try {
    const rawStorage = typeof window === 'undefined' ? null : window.localStorage;
    const storage = createNodeScopedStorage(rawStorage, getActiveNodeId());
    const raw = storage?.getItem(MOBILE_OPEN_SESSION_STORAGE_KEY);
    if (raw === null || raw === undefined) return { openSessionId: null, explicitNew: false };
    const id = raw.trim();
    return { openSessionId: id || null, explicitNew: id.length === 0 };
  } catch {
    return { openSessionId: null, explicitNew: false };
  }
}

function isFreshSnapshot(): boolean {
  return resolvedSnapshot !== null && Date.now() - resolvedAt < BOOTSTRAP_SNAPSHOT_TTL_MS;
}

/**
 * Starts the single-RTT cold-start snapshot RPC (`mobile:bootstrap:snapshot`)
 * without blocking first paint. Falls back cleanly to `null` on older nodes
 * that do not implement the channel (e.g. `CHANNEL_NOT_ALLOWED` /
 * `CHANNEL_NOT_FOUND`), allowing every hook to run its individual RPCs.
 */
export function startMobileBootstrapSnapshot(): Promise<MobileBootstrapSnapshotPayload | null> {
  if (inFlightPromise) return inFlightPromise;
  if (isFreshSnapshot()) return Promise.resolve(resolvedSnapshot);
  if (!hasAppBridge()) return Promise.resolve(null);
  const mobileApi = getMobileElectron().mobile;
  if (typeof mobileApi?.getBootstrapSnapshot !== 'function') {
    return Promise.resolve(null);
  }
  const { openSessionId, explicitNew } = readSavedOpenSessionForBootstrap();
  chatPreloadConsumed = false;

  const run = (async (): Promise<MobileBootstrapSnapshotPayload | null> => {
    try {
      const result = await mobileApi.getBootstrapSnapshot!({
        openSessionId,
        explicitNew,
        messageLimit: 200,
      });
      if (!result || typeof result !== 'object' || (result as { success?: unknown }).success !== true) {
        return null;
      }
      const snapshot = result as MobileBootstrapSnapshotPayload;
      resolvedSnapshot = snapshot;
      resolvedAt = Date.now();
      return snapshot;
    } catch {
      return null;
    } finally {
      if (inFlightPromise === run) {
        inFlightPromise = null;
      }
    }
  })();

  inFlightPromise = run;
  return run;
}

/** True only when a cold-start snapshot is in flight or freshly cached. */
export function hasPendingOrFreshBootstrapSnapshot(): boolean {
  return inFlightPromise !== null || isFreshSnapshot();
}

/** Synchronous read of a freshly resolved cold-start snapshot, if available. */
export function getFreshBootstrapSnapshotSync(): MobileBootstrapSnapshotPayload | null {
  return isFreshSnapshot() ? resolvedSnapshot : null;
}

/**
 * Awaits the in-flight cold-start snapshot if one was started by `bootstrap.tsx`,
 * or returns `null` immediately when no snapshot is active (e.g. isolated unit
 * tests or after TTL expiry).
 */
export function awaitInitialBootstrapSnapshot(): Promise<MobileBootstrapSnapshotPayload | null> {
  if (inFlightPromise) return inFlightPromise;
  if (isFreshSnapshot()) return Promise.resolve(resolvedSnapshot);
  return Promise.resolve(null);
}

/**
 * Consumes the chat restore preload (`sessions`, `session`, `pendingPermissions`)
 * at most once so subsequent controller restores always read fresh server state.
 */
export function consumeBootstrapChatPreload(): CoworkBootstrapPreload | null {
  if (chatPreloadConsumed || !isFreshSnapshot() || !resolvedSnapshot) return null;
  chatPreloadConsumed = true;
  return {
    sessions: resolvedSnapshot.sessions,
    session: resolvedSnapshot.session,
    pendingPermissions: resolvedSnapshot.pendingPermissions,
  };
}

export function resetBootstrapSnapshotForTests(): void {
  inFlightPromise = null;
  resolvedSnapshot = null;
  resolvedAt = 0;
  chatPreloadConsumed = false;
}
