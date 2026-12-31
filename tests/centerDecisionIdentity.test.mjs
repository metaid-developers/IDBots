import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ProactiveFollowUpStore } = require('../dist-electron/main/proactiveFollowUpStore.js');
const { ProactiveWorldPerceptionService } = require('../dist-electron/main/services/proactiveWorldPerceptionService.js');
const sql = require('sql.js')();

async function harness(t) {
  const SQL = await sql;
  const db = new SQL.Database();
  t.after(() => db.close());
  const store = new ProactiveFollowUpStore(db, () => {});
  const notices = [];
  const world = new ProactiveWorldPerceptionService({
    followUpStore: () => store, resolveTwinMetabotId: () => 1, getSession: () => null,
    onFollowUpEnqueued: item => notices.push(item.id),
  });
  const fire = (id, text, overrides = {}) => world.observeScheduledRun({
    desktopCenter: true,
    task: { id: 'watch', name: 'Watch', enabled: true, schedule: { type: 'interval' },
      origin: 'agent', originContext: 'surf', metabotId: 2, ...overrides.task },
    run: { id, taskId: 'watch', sessionId: 'log-' + id, status: 'completed',
      trigger: 'scheduled', ...overrides.run },
    finalAssistantText: text,
  });
  return { store, fire, notices };
}

test('separate decisions on a recurring schedule keep their own IDs, evidence and settlements', async t => {
  const { store, fire, notices } = await harness(t);
  const first = fire('a', 'Draft 1.\n[FOLLOW_UP: owner — Publish it?]');
  const second = fire('b', 'Draft 2.\n[FOLLOW_UP: owner — Replace the source?]');
  assert.notEqual(first.id, second.id);
  assert.equal(fire('a', '[FOLLOW_UP: owner — A changed replay?]'), null);
  const repeat = fire('c', 'Draft 1.\n[FOLLOW_UP: owner — Publish it?]');
  assert.deepEqual(repeat, { ...first, coalescedCount: 2 });
  assert.equal(fire('c', '', { run: { status: 'error', error: 'CRITICAL' } }), null);
  assert.deepEqual(notices, [first.id, second.id]);
  assert.equal(store.claimNextForPresentation(1, 'studio'), null);
  store.resolve(first.id, 'No publication.');
  assert.equal(fire('a', '[FOLLOW_UP: owner — Publish it?]'), null);
  assert.equal(fire('c', '[FOLLOW_UP: owner — Publish it?]'), null);
  assert.deepEqual(store.listOpen(1), [second]);
  assert.notEqual(fire('d', '[FOLLOW_UP: owner — Publish it?]').id, first.id);
});

test('the same question about another deliverable cannot inherit its approval', async t => {
  const { store, fire } = await harness(t);
  const first = fire('first','First draft.\n[FOLLOW_UP: owner — Publish it?]');
  const second = fire('second','Revised draft.\n[FOLLOW_UP: owner — Publish it?]');
  assert.notEqual(first.id,second.id);
  store.resolve(first.id,'Declined');
  assert.deepEqual(store.listOpen(1),[second]);
});

test('auto-disable and manual runs cannot repurpose a waiting autonomous decision', async t => {
  const { store, fire } = await harness(t);
  const pending = fire('a', '[FOLLOW_UP: owner — Publish it?]');
  const stopped = fire('b', '', { task: { enabled: false, state: { consecutiveErrors: 5 } },
    run: { status: 'error', error: '503' } });
  const manual = fire('c', '[FOLLOW_UP: owner — Replace it?]', { run: { trigger: 'manual' } });
  assert.equal(manual.reportingGranularity, 'immediate');
  assert.equal(store.listOpen(1).length, 3);
  assert.deepEqual(store.getById(pending.id), pending);
  assert.deepEqual(store.getById(stopped.id), stopped);
});

test('only directed approval questions escalate without a tag, preserving the actual question', async t => {
  const { fire, notices } = await harness(t);
  assert.equal(fire('a', '已完成对账。\n您是否同意付款？').question, '您是否同意付款？');
  assert.equal(fire('b', 'Invoice ready. Do you approve payment?', {
    task: { originContext: 'dream-practice' },
  }).question, 'Do you approve payment?');
  for (const [index, text] of [
    '今天的价格是多少？', 'Do you know the answer?', '她问：“您是否同意付款？”',
    '无需人工确认。\n[FOLLOW_UP: none]', 'No action required.\n[FOLLOW_UP: none]',
  ].entries()) assert.equal(fire('quiet-' + index, text), null);
  assert.equal(notices.length, 2);
  assert.equal(fire('critical', 'CRITICAL. No action required.\n[FOLLOW_UP: none]').tier, 'light_decision');
});
