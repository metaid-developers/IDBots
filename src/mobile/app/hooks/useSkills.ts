import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { MockSkill } from '../../bridge/types';
import { getMobileElectron, hasAppBridge } from '../appBridge';
import {
  awaitInitialBootstrapSnapshot,
  getFreshBootstrapSnapshotSync,
  hasPendingOrFreshBootstrapSnapshot,
} from '../services/bootstrapSnapshot';

const SKILLS_FRESH_MS = 10_000;

let cachedSkills: MockSkill[] = [];
let hasLoadedSkills = false;
let lastSkillsFetchedAt = 0;
let skillsInFlight: Promise<MockSkill[] | null> | null = null;
const skillsListeners = new Set<() => void>();

function emitSkills(): void {
  for (const listener of skillsListeners) listener();
}

export function getCachedSkills(): MockSkill[] {
  return cachedSkills;
}

export function subscribeSkills(listener: () => void): () => void {
  skillsListeners.add(listener);
  return () => {
    skillsListeners.delete(listener);
  };
}

export function resetSkillsCacheForTests(): void {
  cachedSkills = [];
  hasLoadedSkills = false;
  lastSkillsFetchedAt = 0;
  skillsInFlight = null;
}

export async function loadSkillsCached(options: { force?: boolean } = {}): Promise<MockSkill[] | null> {
  if (!hasAppBridge()) return null;
  if (!options.force && hasLoadedSkills && Date.now() - lastSkillsFetchedAt < SKILLS_FRESH_MS) {
    return cachedSkills;
  }
  if (!options.force && !hasLoadedSkills) {
    const syncBootstrap = getFreshBootstrapSnapshotSync();
    if (Array.isArray(syncBootstrap?.skills)) {
      cachedSkills = syncBootstrap.skills;
      hasLoadedSkills = true;
      lastSkillsFetchedAt = Date.now();
      emitSkills();
      return cachedSkills;
    }
  }
  if (skillsInFlight) return skillsInFlight;
  skillsInFlight = (async () => {
    try {
      if (!options.force && !hasLoadedSkills && hasPendingOrFreshBootstrapSnapshot()) {
        const bootstrap = await awaitInitialBootstrapSnapshot();
        if (Array.isArray(bootstrap?.skills)) {
          cachedSkills = bootstrap.skills;
          hasLoadedSkills = true;
          lastSkillsFetchedAt = Date.now();
          emitSkills();
          return cachedSkills;
        }
      }
      const result = await getMobileElectron().skills.list();
      if (result?.success && Array.isArray(result.skills)) {
        cachedSkills = result.skills;
        hasLoadedSkills = true;
        lastSkillsFetchedAt = Date.now();
        emitSkills();
        return cachedSkills;
      }
      return null;
    } catch {
      return null;
    } finally {
      skillsInFlight = null;
    }
  })();
  return skillsInFlight;
}

/** Skill roster with enable/disable; refreshes on the bridge's changed event. */
export function useSkills(): {
  skills: MockSkill[];
  setEnabled: (id: string, enabled: boolean) => Promise<boolean>;
} {
  const skills = useSyncExternalStore(subscribeSkills, getCachedSkills, getCachedSkills);

  useEffect(() => {
    if (!hasAppBridge()) return undefined;
    void loadSkillsCached();
    const off = getMobileElectron().skills.onChanged(() => {
      void loadSkillsCached({ force: true });
    });
    return off;
  }, []);

  const setEnabled = useCallback(async (id: string, enabled: boolean) => {
    const result = await getMobileElectron().skills.setEnabled({ id, enabled });
    if (!result?.success) return false;
    await loadSkillsCached({ force: true });
    return true;
  }, []);

  return { skills, setEnabled };
}
