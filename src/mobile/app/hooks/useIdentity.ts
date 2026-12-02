import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { getMobileElectron, hasAppBridge } from '../appBridge';

/** Full public identity row (derived, never hand-copied — see bridge/types.ts). */
export type MobileUserIdentity = NonNullable<
  Awaited<ReturnType<Window['electron']['userIdentity']['get']>>['identity']
>;

const IDENTITY_FRESH_MS = 10_000;

let cachedIdentity: MobileUserIdentity | null = null;
let lastIdentityFetchedAt = 0;
let identityInFlight: Promise<void> | null = null;
const identityListeners = new Set<() => void>();

function getCachedIdentity(): MobileUserIdentity | null {
  return cachedIdentity;
}

function subscribeIdentity(listener: () => void): () => void {
  identityListeners.add(listener);
  return () => {
    identityListeners.delete(listener);
  };
}

async function fetchIdentity(options: { force?: boolean } = {}): Promise<void> {
  if (!hasAppBridge()) return;
  if (!options.force && cachedIdentity && Date.now() - lastIdentityFetchedAt < IDENTITY_FRESH_MS) {
    return;
  }
  if (identityInFlight && !options.force) return identityInFlight;
  const run = (async () => {
    try {
      const result = await getMobileElectron().userIdentity.get();
      if (result?.success && result.identity) {
        cachedIdentity = result.identity;
        lastIdentityFetchedAt = Date.now();
        for (const listener of identityListeners) listener();
      }
    } catch {
      // Preserve last known identity while offline.
    }
  })();
  identityInFlight = run;
  try {
    await run;
  } finally {
    if (identityInFlight === run) identityInFlight = null;
  }
}

/**
 * Public identity for the Me screen (user card + profile page).
 * A6 note: now returns the FULL identity row — the user card needs the
 * avatar + sync badge (IA-PLAN §2.2) and the profile page needs the
 * read-only identity fields + retry channels (§4.3).
 */
export function useIdentity(resyncCounter = 0): {
  identity: MobileUserIdentity | null;
  name: string | null;
  globalMetaId: string | null;
  reload: () => Promise<void>;
} {
  const identity = useSyncExternalStore(subscribeIdentity, getCachedIdentity, getCachedIdentity);
  const lastResyncRef = useRef(resyncCounter);

  const reload = useCallback(async () => {
    await fetchIdentity({ force: true });
  }, []);

  useEffect(() => {
    const resynced = resyncCounter !== lastResyncRef.current;
    lastResyncRef.current = resyncCounter;
    // resyncCounter: REQ-E-5 reconnect resync re-pulls identity after every reconnect.
    void fetchIdentity({ force: resynced });
  }, [resyncCounter]);

  return {
    identity,
    name: identity?.name ?? null,
    globalMetaId: identity?.globalmetaid ?? null,
    reload,
  };
}
