import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function database(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  return {
    run: (query, args = []) => args.length ? sql.prepare(query).run(...args) : sql.exec(query),
    exec(query, args = []) {
      const rows = sql.prepare(query).all(...args);
      return rows.length ? [{ columns: Object.keys(rows[0]), values: rows.map(Object.values) }] : [];
    },
  };
}

const { TwinTodoStore } = require('../dist-electron/main/twinTodoStore.js');

test('DC-47: do not retire a root reminder while a correction remains open', t => {
  const db = database(t);
  db.run(`CREATE TABLE long_term_tasks(id, parent_task_id, stage);
    INSERT INTO long_term_tasks VALUES ('root',NULL,'active'),('tue','root','active'),('fri','root','done')`);
  const store = new TwinTodoStore(db, () => {});
  const input = { metabotId: 1, title: 'Finish review', taskId: 'root', completeWithTask: true };
  const root = store.add(input).item;
  assert.equal(store.add(input).reused, true);
  const child = store.add({ ...input, taskId: 'tue' }).item;
  const manual = store.add({ ...input, completeWithTask: false }).item;
  const standalone = store.add({ metabotId: 1, title: 'Finish review' }).item;
  assert.throws(() => store.add({ ...input, taskId: null }), /OPEN_MANAGED_TASK/);
  db.run("UPDATE long_term_tasks SET stage='done' WHERE id='root'");
  assert.equal(store.list({ metabotId: 1 }).length, 4);
  db.run("UPDATE long_term_tasks SET stage='done' WHERE id='tue'");
  const restarted = new TwinTodoStore(db, () => {});
  assert.deepEqual(restarted.list({ metabotId: 1 }).map(x => x.id).sort(), [manual.id, standalone.id].sort());
  for (const id of [root.id, child.id]) assert.equal(restarted.getById(id).status, 'done');
  restarted.update(1, child.id, { status: 'pending' });
  restarted.reconcileTaskCompletions();
  assert.equal(restarted.getById(child.id).status, 'pending');
});

test('cancellation or reassignment cannot fulfill an opted-in reminder', t => {
  const db = database(t);
  db.run("CREATE TABLE long_term_tasks(id, parent_task_id, stage); INSERT INTO long_term_tasks VALUES ('x',NULL,'active')");
  const store = new TwinTodoStore(db, () => {});
  const input = { metabotId: 1, title: 'Check', taskId: 'x', completeWithTask: true };
  store.add(input);
  const moved = store.add({ ...input, title: 'Reassigned' }).item;
  store.update(1, moved.id, { taskId: 'y' });
  db.run("UPDATE long_term_tasks SET stage='cancelled'");
  assert.equal(store.list({ metabotId: 1 }).length, 2);
  db.run("UPDATE long_term_tasks SET stage='done'");
  assert.deepEqual(store.list({ metabotId: 1 }).map(x => x.id), [moved.id]);
});
