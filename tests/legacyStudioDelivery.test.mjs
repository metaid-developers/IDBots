import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { legacyStudioDelivery } = require(path.resolve('dist-electron', 'main/services/legacyStudioDelivery.js'));

async function fixture(t) {
  const SQL = await require('sql.js')();
  const db = new SQL.Database();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-delivery-'));
  t.after(() => {
    db.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Best effort. */ }
  });
  const html = '<p>verified</p>';
  const file = path.join(dir, '稿件 2.html');
  const other = path.join(dir, 'final.html');
  const report = path.join(dir, 'approval.html');
  const evidence = [other, file, report].map(uri => ({ kind: 'file', uri }));
  const iso = t => new Date(t).toISOString();
  db.run(`
    CREATE TABLE long_term_tasks(id,stage,done_at);
    CREATE TABLE long_term_subtasks(id,task_id,status,accepted_by,accepted_at,evidence_json);
    CREATE TABLE long_term_events(task_id,subtask_id,kind,created_at);
    CREATE TABLE studio_decision_queue(id,longterm_task_id,longterm_subtask_id,twin_metabot_id,status,
      created_at,resolved_at,presented_session_id,origin_studio_session_id,evidence_json,report_html_path);
    CREATE TABLE kv(key,value);
    CREATE TABLE cowork_sessions(id,metabot_id,cwd);
    CREATE TABLE cowork_messages(session_id,type,created_at,metadata,content);
    INSERT INTO kv VALUES ('studio_supervision_session:ltt:t','"sup"');
  `);
  db.run("INSERT INTO cowork_sessions VALUES ('sup',1,?),('studio',1,?)", [dir,dir]);
  db.run("INSERT INTO long_term_tasks VALUES ('t','done',?)", [iso(900)]);
  db.run("INSERT INTO long_term_subtasks VALUES ('s','t','accepted','owner',?,'[]')", [iso(900)]);
  db.run("INSERT INTO long_term_events VALUES ('t','s','began',?)", [iso(100)]);
  db.run("INSERT INTO studio_decision_queue VALUES ('q','t','s',1,'resolved',?,?,'studio','studio',?,?)",
    [iso(500),iso(900),JSON.stringify(evidence),report]);
  function receipt(toolName, toolInput, at, result = 'ok', session = 'sup') {
    const toolUseId = 'call-' + at;
    db.run("INSERT INTO cowork_messages VALUES (?,'tool_use',?,?,'')",
      [session, at - 1, JSON.stringify({toolUseId,toolName,toolInput})]);
    db.run("INSERT INTO cowork_messages VALUES (?,'tool_result',?,?,?)",
      [session, at + 1, JSON.stringify({toolUseId,isError:false}), result]);
  }
  function deliver(target, at) {
    fs.writeFileSync(target, html);
    receipt('write',{file_path:target,content:html}, at);
    receipt('bot_browser_screenshot',{uri:pathToFileURL(target).href.replace('file:', 'preview-file:')}, at + 20);
  }
  deliver(file, 200);
  deliver(report, 400);
  receipt('studio_decision_enqueue',{longtermTaskId:'t',longtermSubtaskId:'s',evidence,reportHtmlPath:report},
    500, JSON.stringify({ok:true,reused:false,queueItem:{id:'q'}}));
  receipt('studio_decision_resolve',{queueItemId:'q',action:'accept'},900,
    JSON.stringify({ok:true,id:'q',status:'resolved',linkedTask:{id:'t',stage:'done',openSubtaskCount:0}}),'studio');
  return { db, file, other, deliver, get: () => legacyStudioDelivery(db, 't', 'q') };
}

test('DC-49: restore the unique written and previewed owner delivery, never the decision report', async t => {
  const {db, file, get} = await fixture(t);
  db.run('PRAGMA query_only=ON');
  assert.equal(get(), file);
  const stat = fs.statSync(file);
  fs.writeFileSync(file, '<p>tampered</p>');
  fs.utimesSync(file, stat.atime, stat.mtime);
  assert.equal(get(), undefined, 'recheck bytes even when length and timestamps match');
});

test('an ambiguous delivery cannot fall back to the first or the surviving path', async t => {
  const {other, deliver, get} = await fixture(t);
  deliver(other, 300);
  assert.equal(get(), undefined);
  fs.unlinkSync(other);
  assert.equal(get(), undefined);
});

test('owner, step, ruling, receipt and preview must belong to this exact handoff', async t => {
  const {db, get, file} = await fixture(t);
  for (const mutation of [
    "UPDATE long_term_subtasks SET accepted_by='twin'",
    "UPDATE long_term_subtasks SET accepted_at=1",
    "UPDATE studio_decision_queue SET longterm_subtask_id='other'",
    "UPDATE long_term_events SET created_at='1970-01-01T00:00:00.300Z'",
    "UPDATE cowork_messages SET metadata=replace(metadata,'accept','continue') WHERE created_at=899",
    "UPDATE cowork_messages SET content='{}' WHERE created_at=901",
    "UPDATE cowork_messages SET content='{}' WHERE created_at=501",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.toolInput.evidence',json('[]')) WHERE created_at=499",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.toolInput.uri','https://example.test/x.html') WHERE created_at=219",
    "UPDATE cowork_messages SET content='' WHERE created_at=221",
    "UPDATE cowork_messages SET session_id='foreign' WHERE created_at=219",
    "UPDATE cowork_messages SET metadata=replace(metadata,'false','true') WHERE created_at=221",
    "UPDATE cowork_messages SET metadata=replace(metadata,'call-200','wrong') WHERE created_at=201",
    "UPDATE cowork_messages SET metadata='{' WHERE created_at=199",
    "UPDATE cowork_sessions SET cwd='/foreign' WHERE id='sup'",
  ]) {
    db.run('SAVEPOINT mutation');
    db.run(mutation);
    assert.equal(get(), undefined, mutation);
    db.run('ROLLBACK TO mutation; RELEASE mutation');
  }
  assert.equal(get(), file);
});

test('an oversized write cannot supply a local primary delivery', async t => {
  const {db, file, get} = await fixture(t);
  const content = 'x'.repeat(256 * 1024 + 1);
  fs.writeFileSync(file, content);
  db.run("UPDATE cowork_messages SET metadata=json_set(metadata,'$.toolInput.content',?) WHERE created_at=199", [content]);
  assert.equal(get(), undefined);
});

test('an oversized receipt window cannot establish uniqueness', async t => {
  const {db, get} = await fixture(t);
  for (let i = 0; i < 150; i++) {
    db.run("INSERT INTO cowork_messages VALUES ('sup','tool_result',101,?,'')", [JSON.stringify({toolUseId:'extra'+i,isError:false})]);
  }
  assert.equal(get(), undefined);
});
