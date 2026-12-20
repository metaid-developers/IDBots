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

const { auditStudioClosure: audit } = require('../dist-electron/main/services/studioClosureAudit.js');

test('DC-47: accepting Friday alone cannot establish family closure', (t) => {
  const db = database(t);
  db.run(`
    CREATE TABLE long_term_tasks(id, parent_task_id, stage);
    CREATE TABLE long_term_subtasks(id, task_id, status);
    CREATE TABLE orchestration_tasks(id, longterm_task_id, status);
    CREATE TABLE orchestration_steps(id, task_id, status);
    CREATE TABLE orchestration_attempts(id, step_id, status);
    CREATE TABLE studio_decision_queue(id, longterm_task_id, orchestration_task_id, status);
    INSERT INTO long_term_tasks VALUES ('root',NULL,'done'),('tue','root','active'),
      ('fri','root','done'),('other',NULL,'active');
    INSERT INTO long_term_subtasks VALUES ('draft','tue','in_progress');
    INSERT INTO orchestration_tasks VALUES ('job','tue','review');
    INSERT INTO orchestration_steps VALUES ('step','job','waiting_input');
    INSERT INTO orchestration_attempts VALUES ('run','step','completed');
    INSERT INTO studio_decision_queue VALUES ('A','fri',NULL,'resolved');
  `);
  const result = audit(db, 'fri');
  assert.equal(result.status, 'blocked');
  assert.deepEqual(result.blockers.map(b => b.id).sort(), ['draft','job','step','tue']);
  db.run(`
    UPDATE long_term_tasks SET stage='done' WHERE id='tue';
    UPDATE long_term_subtasks SET status='accepted';
    UPDATE orchestration_tasks SET status='completed';
    UPDATE orchestration_steps SET status='completed';
  `);
  assert.equal(audit(db, 'fri').status, 'clear');
  db.run("UPDATE orchestration_attempts SET status='running'; UPDATE studio_decision_queue SET status='queued'");
  assert.equal(audit(db, 'root').blockers.length, 2);
  db.run("UPDATE long_term_tasks SET parent_task_id='tue' WHERE id='root'");
  assert.equal(audit(db, 'fri').status, 'unknown');
  assert.equal(audit(db, 'missing').status, 'unknown');
});
