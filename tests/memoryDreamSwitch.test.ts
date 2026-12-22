import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { loadDreamDiary, watchDreamStatus } from '../src/renderer/components/settings/MemorySettings';

test('Echo finishing cannot clear Nova or be resurrected by an earlier status snapshot', async () => {
  const initial = Promise.withResolvers<{ success: boolean; dreamingBotIds: number[] }>();
  let emit!: (status: { metabotId: number; dreaming: boolean }) => void;
  let unsubscribed = false;
  const running = new Set<number>();
  const unsubscribe = watchDreamStatus({
    getStatus: () => initial.promise,
    onStatusChanged: handler => {
      emit = handler;
      return () => { unsubscribed = true; };
    },
  }, (id, patch) => patch.dreaming ? running.add(id) : running.delete(id));
  emit({ metabotId: 3, dreaming: true });
  assert.deepEqual([...running], [3]);
  emit({ metabotId: 3, dreaming: false });
  emit({ metabotId: 2, dreaming: true });
  initial.resolve({ success: true, dreamingBotIds: [3] });
  await setImmediate();
  assert.deepEqual([...running], [2]);
  unsubscribe();
  assert.ok(unsubscribed);
  emit({ metabotId: 2, dreaming: false });
  assert.deepEqual([...running], [2]);
});

test('a stale diary success or failure never replaces the newly selected Bot', async () => {
  const late = Promise.withResolvers<{ success: boolean }>();
  const stale = Promise.withResolvers<{ success: boolean }>();
  const api = {
    listDailySummaries: async () => ({ success: true }),
    listRuns: async ({ metabotId }: { metabotId: number }) => metabotId === 3 ? late.promise : { success: true },
    listCapabilityDrafts: async () => ({ success: true }),
  };
  const published: string[] = [];
  const echo = loadDreamDiary(api, 3, () => published.push('Echo'));
  echo();
  const first = loadDreamDiary({ ...api, listRuns: () => stale.promise }, 2, () => published.push('Nova stale'));
  first();
  const latest = loadDreamDiary(api, 2, () => published.push('Nova'));
  await setImmediate();
  late.resolve({ success: true });
  stale.reject(new Error('timed out'));
  await setImmediate();
  assert.deepEqual(published, ['Nova']);
  latest();
});
