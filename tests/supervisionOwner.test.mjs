import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-task-'));
  const sqlite = await SqliteStore.create(dir);
  t.after(() => {
    sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const db = sqlite.getDatabase();
  const store = new LongTermTaskStore(db, sqlite.getSaveFunction());
  const task = store.createTask({ title: 'Study', goal: 'Compare', subtasks: [
    { title: 'Review', acceptanceCriteria: ['Report'] },
  ] }, 'owner').value;
  store.activateTask(task.id, 'owner');
  store.beginSubtask(task.subtasks[0].id, 'twin');
  return { db, store, id: task.id, step: task.subtasks[0].id };
}

test('task-scoped supervision resolves before any binding without exposing a new chat', async t => {
  const { db, store, id } = await fixture(t);
  db.run('INSERT INTO kv(key,value,updated_at) VALUES (?,?,1)', ['studio_supervision_session:ltt:' + id, JSON.stringify('sup')]);
  db.run('INSERT INTO kv(key,value,updated_at) VALUES (?,?,1)', ['studio_supervision_session:studio:x', JSON.stringify('studio')]);
  assert.equal(store.findBySessionId('sup')?.task.id, id);
  assert.equal(store.findBySessionId('sup')?.subtask, null);
  assert.deepEqual(store.listTasksForSession('sup').map(task => task.id), [id]);
  assert.equal(store.findBySessionId('su'), null);
  assert.equal(store.findBySessionId('studio'), null);
  assert.ok(!store.listSessionLinks(id).some(link => link.sessionId === 'sup'));
});
