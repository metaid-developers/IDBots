import test from 'node:test';
import assert from 'node:assert/strict';
import { visibleTaskEvents } from '../src/renderer/utils/taskEventHistory';
import type { LongTermEvent } from '../src/renderer/types/longTermTask';

test('collapse only matching submissions within a minute before applying the display limit', () => {
  const event = (id: number, changes: Partial<LongTermEvent> = {}): LongTermEvent => ({
    id, taskId: 't', subtaskId: 's', actor: 'worker:2', kind: 'submitted',
    detail: 'Report', createdAt: new Date(id * 1000).toISOString(), ...changes,
  });
  const rows = [event(100), event(99, { kind: 'note' }), event(98, { actor: 'worker:3' }),
    event(97, { subtaskId: 'other' }), event(96, { detail: 'Revised' }), event(64),
    event(60, { createdAt: 'unknown' }), event(40)];
  assert.deepEqual(visibleTaskEvents(rows).map(e => e.id), [100,99,98,97,96,60,40]);
  assert.equal(rows.length, 8);
});
