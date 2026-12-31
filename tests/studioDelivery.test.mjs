import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { StudioDecisionQueueStore, studioDeliveryPath, reviewStudioDelivery } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { buildStudioChiefOfStaffAgentTools } = require('../dist-electron/main/libs/studioChiefOfStaffAgentTools.js');

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-delivery-'));
  let sqlite;
  t.after(() => {
    try { sqlite?.close?.(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  sqlite = await SqliteStore.create(dir);
  const stores = [sqlite.getDatabase(), sqlite.getSaveFunction()];
  const queue = new StudioDecisionQueueStore(...stores);
  const tasks = new LongTermTaskStore(...stores);
  const task = tasks.createQuickTask({
    title: 'Return summary', goal: 'Deliver a verified page', definitionSessionId: 'studio',
    acceptanceCriteria: ['HTML preview checked'],
  }, 'twin').value;
  const sub = task.subtasks[0];
  const files = ['part.html', 'brief.html', 'result.html', 'preview.html'].map(name => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, name);
    return file;
  });
  const card = {
    twinMetabotId: 1, longtermTaskId: task.id, longtermSubtaskId: sub.id, kind: 'decision',
    title: 'Review delivery', question: 'Approve?', backgroundSummary: 'Two drafts reviewed',
    progressSummary: 'Checked', recommendation: 'Approve', nextStep: 'Close',
    reportHtmlPath: files[1],
    evidence: files.map((uri, i) => ({ kind: 'file', uri, ...(i === 2 ? { primaryDeliverable: true } : {}) })),
  };
  return { tasks, task, sub, card, queue, files, db: stores[0], save: stores[1] };
}

test('DC-49: the marked HTML survives the tool schema and owner acceptance separately from the briefing', async t => {
  const { tasks, task, sub, card, queue, files } = await fixture(t);
  let schema;
  buildStudioChiefOfStaffAgentTools({
    tool: (name, _, shape) => { if (name === 'studio_decision_enqueue') schema = shape; },
    control: { isTwinSession: () => true }, sessionId: 'studio',
  });
  const evidence = schema.evidence.parse(card.evidence);
  assert.equal(evidence[2].primaryDeliverable, true);
  const { item } = queue.enqueue({ ...card, evidence });
  assert.equal(tasks.proposeSubtask(sub.id, { summary: 'Review', evidence: [evidence[0]] }, 'twin').ok, true);
  assert.equal(tasks.getSubtask(sub.id).evidence.some(e => e.acceptedReport), false);
  const shown = queue.claimNextForPresentation(1, 'studio');
  assert.equal(shown.id, item.id);
  const delivered = reviewStudioDelivery(shown, 'studio', 'accept', tasks);
  assert.equal(delivered, files[2]);
  assert.equal(tasks.acceptSubtask(sub.id, 'owner', 'Approved', delivered).ok, true);
  const saved = tasks.getTask(task.id);
  assert.equal(saved.stage, 'done');
  assert.deepEqual(saved.subtasks[0].evidence, [
    { kind: 'file', uri: files[2], acceptedReport: true }, evidence[0],
  ]);
});

test('unmarked evidence, ambiguous choices and stale files cannot become the accepted report', async t => {
  const { card, queue, files } = await fixture(t);
  const marked = card.evidence[2];
  const regular = { ...card, evidence: card.evidence.map(({ kind, uri }) => ({ kind, uri })) };
  assert.equal(studioDeliveryPath(queue.enqueue(regular).item), undefined);
  for (const patch of [
    { evidence: [marked, marked] }, { longtermSubtaskId: null }, { kind: 'hiring' },
    { evidence: [{ ...marked, uri: 'relative.html' }] }, { evidence: [{ ...marked, kind: 'url' }] },
    { evidence: [{ ...marked, uri: files[1] }] }, { evidence: [{ ...marked, uri: 'https://example.org/index.html' }] },
  ]) assert.throws(() => queue.enqueue({ ...card, ...patch }), /STUDIO_DELIVERY/);
  const item = queue.enqueue(card).item;
  assert.throws(() => queue.enqueue({ ...card, longtermSubtaskId: 'different', dedupeKey: item.dedupeKey }), /STUDIO_DELIVERY/);
  fs.renameSync(files[2], files[2] + '.moved');
  assert.throws(() => studioDeliveryPath(queue.getById(item.id)), /STUDIO_DELIVERY/);
  assert.equal(queue.getById(item.id).status, 'queued');
});

test('a reviewed version cannot be replaced in place or swapped through a dedupe refresh', async t => {
  const { queue, card, files } = await fixture(t);
  const { item } = queue.enqueue(card);
  queue.claimNextForPresentation(1, 'studio');
  const presented = queue.getById(item.id);
  assert.match(presented.evidence[2].deliverySha256, /^[a-f0-9]{64}$/);
  fs.writeFileSync(files[2], 'replacement');
  assert.throws(() => studioDeliveryPath(presented), /STUDIO_DELIVERY_CHANGED/);
  assert.throws(() => queue.enqueue(card), /STUDIO_DELIVERY_TARGET_CHANGED/);
  assert.deepEqual(queue.getById(item.id), presented);
});

test('only an explicit acceptance of the exact waiting step in the presenting session may pin a report', async t => {
  const { queue, card, tasks, sub, files } = await fixture(t);
  const item = queue.enqueue({ ...card, kind: 'acceptance' }).item;
  assert.throws(() => reviewStudioDelivery(item, 'studio', 'accept', tasks), /NOT_PRESENTED/);
  const shown = queue.claimNextForPresentation(1, 'studio');
  assert.throws(() => reviewStudioDelivery(shown, 'other', 'accept', tasks), /NOT_PRESENTED/);
  assert.throws(() => reviewStudioDelivery(shown, 'studio', undefined, tasks), /EXPLICIT_ACTION/);
  assert.throws(() => reviewStudioDelivery(shown, 'studio', 'accept', tasks), /NOT_WAITING/);
  assert.equal(tasks.waitSubtask(sub.id, { kind: 'owner', note: 'Review' }, 'twin').ok, true);
  assert.throws(() => reviewStudioDelivery({ ...shown, longtermSubtaskId: 'other' }, 'studio', 'accept', tasks), /NOT_WAITING/);
  fs.renameSync(files[2], files[2] + '.moved');
  assert.throws(() => reviewStudioDelivery(shown, 'studio', 'accept', tasks), /STUDIO_DELIVERY/);
  for (const action of ['rework', 'cancel', 'continue']) {
    assert.equal(reviewStudioDelivery(shown, 'studio', action, tasks), undefined);
  }
  assert.equal(queue.getById(item.id).status, 'presenting');
  assert.equal(tasks.getSubtask(sub.id).status, 'waiting_owner');
});

test('DC-49 integrated ruling rolls back both sides and pins the approved version exactly once', async t => {
  const { applyStudioRuling } = require('../dist-electron/main/services/studioRuling.js');
  const { queue, tasks, task, sub, card, files, db, save } = await fixture(t);
  assert.equal(tasks.waitSubtask(sub.id, { kind: 'owner', note: 'Review' }, 'twin').ok, true);
  const { item } = queue.enqueue(card);
  queue.claimNextForPresentation(1, 'studio');
  const signOff = () => applyStudioRuling(db, save, queue, tasks, item.id, 'Accepted', 'accept', 'studio');
  fs.writeFileSync(files[2], 'unreviewed');
  assert.throws(signOff, /DELIVERY_CHANGED/);
  fs.writeFileSync(files[2], path.basename(files[2]));
  const resolve = queue.resolve;
  queue.resolve = () => null;
  assert.throws(signOff, /QUEUE_RESOLUTION_FAILED/);
  queue.resolve = resolve;
  assert.equal(queue.getById(item.id).status, 'presenting');
  assert.equal(tasks.getSubtask(sub.id).status, 'waiting_owner');
  assert.equal(tasks.getSubtask(sub.id).evidence.length, 0);
  assert.equal(signOff().item.status, 'resolved');
  assert.equal(signOff().replay, true);
  assert.equal(tasks.getTask(task.id).stage, 'done');
  assert.equal(tasks.listEvents(task.id).filter(e => e.kind === 'completed').length, 1);
  assert.deepEqual(tasks.getSubtask(sub.id).evidence, [
    { kind: 'file', uri: files[2], acceptedReport: true, acceptedDecisionId: item.id },
  ]);
});

test('DC-49: an unresolved layout choice prevents a separate Twin call from advancing the exact step', async t => {
  const { applyStudioRuling } = require('../dist-electron/main/services/studioRuling.js');
  const { queue, tasks, sub, card, db, save } = await fixture(t);
  const { item } = queue.enqueue({ ...card, evidence: [], question: 'Summary first?' });
  queue.claimNextForPresentation(1, 'studio');
  assert.ok(tasks.waitSubtask(sub.id, { kind: 'owner', note: 'Layout' }, 'twin').ok);
  const premature = tasks.acceptSubtask(sub.id, 'twin', 'Choice recorded');
  assert.equal(premature.ok, false);
  assert.match(premature.error, /STUDIO_DECISION_PENDING/);
  assert.equal(tasks.getSubtask(sub.id).status, 'waiting_owner');
  assert.equal(queue.getById(item.id).status, 'presenting');
  applyStudioRuling(db, save, queue, tasks, item.id, 'B', 'continue', 'studio');
  assert.equal(tasks.getSubtask(sub.id).status, 'in_progress');
  assert.ok(tasks.acceptSubtask(sub.id, 'twin', 'Layout applied').ok);
});
