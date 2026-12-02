import assert from 'node:assert/strict';
import test from 'node:test';
import { setAppBridge } from '../src/mobile/app/appBridge';
import { getCachedSkills, loadSkillsCached, subscribeSkills } from '../src/mobile/app/hooks/useSkills';
import type { MockSkill } from '../src/mobile/bridge/types';

test('loadSkillsCached deduplicates concurrent calls, reuses fresh cache, and respects force refresh', async () => {
  let listCalls = 0;
  let nextSkills: MockSkill[] = [
    { id: 'skill-a', name: 'Skill A', description: 'First', enabled: true, isOfficial: true, isBuiltIn: true, updatedAt: 1, prompt: '' },
  ];
  let resolveFetch: (() => void) | null = null;

  const fakeElectron = {
    skills: {
      list: async () => {
        listCalls += 1;
        await new Promise<void>((resolve) => {
          resolveFetch = resolve;
        });
        return { success: true, skills: nextSkills };
      },
      setEnabled: async () => ({ success: true }),
      onChanged: () => () => undefined,
    },
  };

  const fakeBridge = {
    connection: {
      getState: () => 'online' as const,
      onChange: () => () => undefined,
    },
    electron: fakeElectron,
  };

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { electron: fakeElectron };
  setAppBridge(fakeBridge as never);
  let notifications = 0;
  const unsubscribe = subscribeSkills(() => {
    notifications += 1;
  });

  try {
    // Two concurrent callers share a single in-flight RPC.
    const first = loadSkillsCached();
    const second = loadSkillsCached();
    assert.equal(listCalls, 1, 'concurrent loads must deduplicate into one skills.list call');
    resolveFetch!();
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1?.length, 1);
    assert.equal(r2?.length, 1);
    assert.equal(getCachedSkills().length, 1);
    assert.equal(notifications, 1);

    // Immediate follow-up within the freshness window hits the shared cache without firing an RPC.
    const cached = await loadSkillsCached();
    assert.equal(listCalls, 1, 'fresh cache must satisfy subsequent reads without extra RPCs');
    assert.equal(cached?.[0]?.id, 'skill-a');

    // Explicit force refresh bypasses the TTL and notifies subscribers.
    nextSkills = [
      ...nextSkills,
      { id: 'skill-b', name: 'Skill B', description: 'Second', enabled: false, isOfficial: false, isBuiltIn: false, updatedAt: 2, prompt: '' },
    ];
    const forced = loadSkillsCached({ force: true });
    assert.equal(listCalls, 2);
    resolveFetch!();
    const refreshed = await forced;
    assert.equal(refreshed?.length, 2);
    assert.equal(getCachedSkills().length, 2);
    assert.equal(notifications, 2);
  } finally {
    unsubscribe();
    setAppBridge(null);
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
});
