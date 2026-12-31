// Cross-feature contract. Run pnpm run test:studio-integration on the combined desktop checkout.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SqliteStore } = require('../../dist-electron/main/sqliteStore.js');
const { LongTermTaskStore } = require('../../dist-electron/main/longTermTaskStore.js');
const { StudioDecisionQueueStore, studioDeliveryPath, reviewStudioDelivery } = require('../../dist-electron/main/studioDecisionQueueStore.js');
const { buildStudioChiefOfStaffAgentTools } = require('../../dist-electron/main/libs/studioChiefOfStaffAgentTools.js');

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

test('both centers distinguish a pending delivery, its briefing and the exact accepted bytes', async t => {
  const { applyStudioRuling } = require('../../dist-electron/main/services/studioRuling.js');
  const { readActivity } = require('../../dist-electron/main/services/activityCenter.js');
  const { queue, tasks, task, sub, card, files, db, save } = await fixture(t);
  for (const name of ['CoworkStore', 'ScheduledTaskStore', 'OrchestrationStore', 'ProactiveFollowUpStore']) {
    const Store = require('../../dist-electron/main/' + name[0].toLowerCase() + name.slice(1) + '.js')[name];
    new Store(db,save,{ deferHeavyStartupMaintenance: true });
  }
  const current = () => readActivity(db, path.dirname(files[0]), true).processes.find(p => p.id === 'task:' + task.id);
  tasks.waitSubtask(sub.id, { kind: 'owner', note: 'Review' }, 'twin');
  const {item} = queue.enqueue(card);
  queue.claimNextForPresentation(1, 'studio');
  const waiting = current();
  assert.equal(waiting.decisions.length,1);
  assert.equal(waiting.decisions[0].delivery, files[2]);
  assert.equal(waiting.decisions[0].report, files[1]);
  assert.equal(waiting.steps.accepted, 0);
  fs.renameSync(files[2],files[2]+'.moved');
  const lost = current().decisions[0];
  assert.equal(lost.deliveryIssue,'missing');
  assert.equal(lost.deliveryUnavailable,true);
  assert.equal(lost.delivery,undefined);
  fs.renameSync(files[2]+'.moved',files[2]);
  assert.equal(current().decisions[0].delivery,files[2]);
  assert.equal(current().decisions[0].deliveryIssue,undefined);
  applyStudioRuling(db, save, queue, tasks, item.id, 'Accepted', 'accept', 'studio');
  const result = current();
  assert.equal(result.decisions.length, 0);
  assert.equal(result.steps.accepted, 1);
  assert.deepEqual(result.reports.map(f => f.source), ['accepted','pastDecision','pastDecision','pastDecision']);
  assert.equal(result.reports[0].path, files[2]);
  assert.equal(result.rulings.length,1);
  fs.writeFileSync(files[2], 'replacement');
  assert.equal(current().deliveryUnavailable,true);
  assert.equal(current().deliveryIssue,'changed');
  assert.equal(current().decisions.length,0);
});
