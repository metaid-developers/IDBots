import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const db = {
    run(query, args = []) { return args.length ? sql.prepare(query).run(...args) : sql.exec(query); },
    exec(query, args = []) {
      const rows = sql.prepare(query).all(...args);
      return rows.length ? [{ columns: Object.keys(rows[0]), values: rows.map(Object.values) }] : [];
    },
  };
  const queue = new StudioDecisionQueueStore(db, () => {});
  const card = {
    dedupeKey: 'DC-56', kind: 'acceptance', twinMetabotId: 1,
    longtermTaskId: 'task', longtermSubtaskId: 'nova', orchestrationTaskId: 'job',
    title: 'First edition', backgroundSummary: 'Review both drafts', progressSummary: 'Checked',
    question: 'Accept v1?', recommendation: 'Approve', nextStep: 'Close',
    options: [{ label: 'Accept', recommended: true }, { label: 'Rework' }],
    reportHtmlPath: '/brief-v1.html', evidence: [{ kind: 'other', uri: 'v1' }],
  };
  return { queue, card };
}

test('DC-56: an in-flight approval cannot be redirected by replacing the presented review', t => {
  const { queue, card } = fixture(t);
  queue.enqueue(card);
  const shown = queue.claimNextForPresentation(1, 'studio');
  const events = [];
  queue.onChange(event => events.push(event));
  for (const change of [
    { kind: 'decision' }, { longtermTaskId: 'other' }, { longtermSubtaskId: 'echo' },
    { orchestrationTaskId: 'different' }, { title: 'Second edition' }, { question: 'Accept v2?' },
    { backgroundSummary: 'New scope' }, { progressSummary: 'Incomplete' },
    { recommendation: 'Rework' }, { nextStep: 'Publish' }, { options: [...card.options].reverse() },
    { reportHtmlPath: '/brief-v2.html' }, { evidence: [{ kind: 'other', uri: 'v2' }] }, { evidence: [] },
  ]) {
    assert.throws(() => queue.enqueue({ ...card, ...change }), /STUDIO_PRESENTED_REVIEW_CHANGED/);
  }
  const retry = queue.enqueue({
    ...card, title: ' First edition ', reportHtmlPath: undefined,
    options: [{ recommended: true, label: 'Accept' }, { label: 'Rework' }],
    evidence: [{ uri: 'v1', kind: 'other', note: undefined }],
  });
  assert.deepEqual(retry, { item: shown, reused: true });
  assert.deepEqual(queue.listOpen(1), [shown]);
  assert.deepEqual(events, []);
});

test('DC-56: joint submissions and marked deliveries keep their original review context', t => {
  const { queue, card } = fixture(t);
  const option = { label: 'Accept both', acceptSubtaskIds: ['nova', 'echo'], submissionKeys: ['v1', 'v2'] };
  const joint = { ...card, options: [option] };
  queue.enqueue(joint);
  const shown = queue.claimNextForPresentation(1, 'studio');
  assert.deepEqual(queue.enqueue(joint), { item: shown, reused: true });
  assert.throws(() => queue.enqueue({ ...joint, recommendation: 'Other' }), /JOINT_ACCEPTANCE_SCOPE_CHANGED/);
  assert.throws(() => queue.enqueue({ ...joint, options: [{ ...option, submissionKeys: ['v1', 'v3'] }] }),
    /JOINT_ACCEPTANCE_SCOPE_CHANGED/);
  assert.deepEqual(queue.getById(shown.id), shown);
  queue.cancel(shown.id, 'Rework');

  const dir = mkdtempSync(join(tmpdir(), 'studio-revision-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const uri = join(dir, 'final.html');
  writeFileSync(uri, '<p>v1</p>');
  const marked = { ...card, kind: 'decision', evidence: [{ kind: 'file', uri, primaryDeliverable: true }] };
  queue.enqueue(marked);
  const delivery = queue.claimNextForPresentation(1, 'studio');
  assert.deepEqual(queue.enqueue(marked), { item: delivery, reused: true });
  assert.throws(() => queue.enqueue({ ...marked, question: 'Publish?' }), /STUDIO_PRESENTED_REVIEW_CHANGED/);
  writeFileSync(uri, '<p>v2</p>');
  assert.throws(() => queue.enqueue(marked), /STUDIO_DELIVERY_TARGET_CHANGED/);
  assert.deepEqual(queue.getById(delivery.id), delivery);
});

test('DC-56: queued reviews and ordinary product decisions can still be updated', t => {
  const { queue, card } = fixture(t);
  const { item } = queue.enqueue(card);
  const updated = queue.enqueue({ ...card, question: 'Accept v2?' });
  assert.equal(updated.item.id, item.id);
  assert.equal(updated.item.question, 'Accept v2?');
  queue.cancel(item.id, 'Rework');
  const choice = { ...card, kind: 'decision' };
  queue.enqueue(choice);
  const shown = queue.claimNextForPresentation(1, 'studio');
  const refreshed = queue.enqueue({ ...choice, question: 'Choose A or B?' });
  assert.equal(refreshed.item.id, shown.id);
  assert.equal(refreshed.item.question, 'Choose A or B?');
  assert.equal(refreshed.item.status, 'presenting');
});
