import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { readActivity, activityTranscript, activityDecisionCount, dailyReportSessionIds, isDailyReportSession } = require('../dist-electron/main/services/activityCenter.js');

async function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-activity-'));
  const store = await SqliteStore.create(directory);
  t.after(() => {
    store.close();
    try { fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
    catch { /* Windows may retain the file briefly after close. */ }
  });
  const db = store.getDatabase();
  for (const name of ['CoworkStore', 'ScheduledTaskStore', 'StudioDecisionQueueStore', 'OrchestrationStore', 'LongTermTaskStore', 'ProactiveFollowUpStore']) {
    const module = name[0].toLowerCase() + name.slice(1);
    const Store = require('../dist-electron/main/' + module + '.js')[name];
    new Store(db, () => {}, { deferHeavyStartupMaintenance: true });
  }
  return { db, directory, read: () => readActivity(db, directory, false) };
}

test('DC-56: a legacy chat claim retains the file but cannot attest to local Twin review', async t => {
  const { db, directory, read } = await setup(t);
  const uri = path.join(directory,'legacy.html');
  fs.writeFileSync(uri, '<p>Local report</p>');
  db.run("INSERT INTO cowork_sessions(id,title,cwd,created_at,updated_at) VALUES ('studio','Studio','',1,2)");
  db.run("INSERT INTO cowork_messages(id,session_id,type,content,created_at) VALUES ('request','studio','user',?,1)",
    ['[本次由 Twin 验收 · 仅本地静态 HTML]\n请核对']);
  db.run("INSERT INTO long_term_tasks(id,title,goal,stage,definition_session_id,origin_message_id,created_at,updated_at) VALUES ('t','DC-56','Report','done','studio','request',1,2)");
  db.run(`INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,accepted_by,accepted_at,evidence_json,created_at,updated_at)
    VALUES ('s','t',1,'Final','accepted','twin',4,?,1,4)`, [JSON.stringify([{ kind:'file',uri,acceptedReport:true }])]);
  const task = () => read().processes.find(p => p.id === 'task:t');
  assert.equal(task().unverifiedReport,uri);
  db.run("INSERT INTO long_term_events(task_id,kind,actor,detail,created_at) VALUES ('t','completed','twin','done','2026-12-19T01:12:00.000Z')");
  const {readBriefingWork} = require('../dist-electron/main/services/twinBriefing.js');
  const [item] = readBriefingWork(db,read(),0,Date.parse('2026-12-19T01:00Z'),Date.parse('2026-12-19T02:00Z'),true).completed;
  assert.equal(item.unverified,true);
  assert.equal(item.criteria,0);
  assert.equal(task().reports[0].path,uri);
  assert.equal(task().twinAcceptance,undefined);
  assert.equal(activityDecisionCount(db),0);
  db.run("UPDATE long_term_subtasks SET accepted_by='owner'");
  assert.equal(task().unverifiedReport,undefined);
});

test('DC-50: local Twin acceptance requires a matching grant, verdict and unchanged file, without an owner decision', async t => {
  const { db, directory, read } = await setup(t);
  const uri = path.join(directory,'final.html');
  fs.writeFileSync(uri, '<p>Local report</p>');
  const twinLocalReceipt = {
    sha256: createHash('sha256').update(fs.readFileSync(uri)).digest('hex'),
    verifiedSubtasks: 2, verifiedCriteria: 5, previewSessionId: 'private-review', previewResultId: 'private-result',
  };
  const task = () => read().processes.find(p => p.id === 'task:t');
  db.run("INSERT INTO long_term_tasks(id,title,goal,stage,origin_message_id,created_at,updated_at) VALUES ('t','DC-50','Report','active','m',1,2)");
  assert.equal(task().localGrant, undefined);
  db.run("INSERT INTO long_term_local_grants(task_id,origin_message_id,twin_metabot_id,final_subtask_id) VALUES ('t','m',1,'s')");
  assert.equal(task().localGrant, 'active');
  db.run("UPDATE long_term_local_grants SET revoked_at='3'");
  assert.equal(task().localGrant, 'revoked');
  db.run("UPDATE long_term_local_grants SET revoked_at=NULL");
  db.run("UPDATE long_term_tasks SET stage='done'");
  db.run(`INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,accepted_by,accepted_at,evidence_json,created_at,updated_at)
    VALUES ('s','t',1,'Final','accepted','twin',4,?,1,4)`, [JSON.stringify([{ kind:'file',uri,acceptedReport:true,twinLocalReceipt }])]);
  db.run("INSERT INTO long_term_events(task_id,kind,actor,detail,created_at) VALUES ('t','completed','twin','done','2026-12-19T01:12:00.000Z')");
  const {readBriefingWork, composeTwinBriefing} = require('../dist-electron/main/services/twinBriefing.js');
  const work = () => readBriefingWork(db,read(),0,Date.parse('2026-12-19T01:00Z'),Date.parse('2026-12-19T02:00Z'),true);
  const daily = () => work().completed[0];
  assert.equal(daily().criteria,5);
  const accepted = task();
  assert.equal(accepted.localGrant, undefined);
  assert.deepEqual(accepted.twinAcceptance, { path:uri, verifiedSubtasks:2, verifiedCriteria:5 });
  assert.equal(accepted.reports[0].source,'accepted');
  assert.doesNotMatch(JSON.stringify(accepted), /private-review|private-result|sha256/);
  assert.equal(activityDecisionCount(db), 0);
  assert.deepEqual(accepted.decisions, []);
  assert.equal(accepted.rulings?.length ?? 0, 0);
  function unverified(issue) {
    assert.equal(daily().criteria,0);
    assert.equal(daily().unavailable,true);
    const p = task();
    assert.equal(p.deliveryUnavailable, true);
    assert.equal(p.deliveryIssue, issue);
    assert.equal(daily().deliveryIssue, issue);
    assert.equal(p.twinAcceptance, undefined);
    assert.equal(p.reports.length, 0);
    assert.doesNotMatch(JSON.stringify(p), /private-review|private-result|sha256/);
  }
  db.run("UPDATE long_term_subtasks SET accepted_by='owner'");
  unverified('evidence');
  db.run("UPDATE long_term_subtasks SET accepted_by='twin'");
  db.run("UPDATE long_term_tasks SET origin_message_id='other'");
  unverified('authorization');
  const briefing = await composeTwinBriefing(work(), {pendingFollowUps:[]}, 'Twin', true, null, () => assert.fail());
  assert.match(briefing.markdown, /无法核实验收授权/);
  assert.doesNotMatch(briefing.markdown, /已变更|无法读取|原件与验收记录一致/);
  db.run("UPDATE long_term_tasks SET origin_message_id='m'");
  db.run("UPDATE long_term_local_grants SET final_subtask_id='another'");
  unverified('authorization');
  db.run("UPDATE long_term_local_grants SET final_subtask_id='s'");
  db.run("UPDATE long_term_local_grants SET revoked_at='4'");
  unverified('authorization');
  db.run("UPDATE long_term_local_grants SET revoked_at=NULL");
  assert.deepEqual(task().twinAcceptance, accepted.twinAcceptance);
  assert.equal(task().deliveryIssue, undefined);
  db.run("UPDATE long_term_subtasks SET evidence_json=? WHERE id='s'", [
    JSON.stringify([{kind:'file', uri, acceptedReport:true, twinLocalReceipt:{...twinLocalReceipt,sha256:''}}]),
  ]);
  unverified('evidence');
  // Earlier receipts omitted the marked outcome when the author emphasized figures.
  const html = '<h1>Book 10 seats</h1><p id="delivery-summary">Quote ready for <b>10</b> seats at <b>$25</b> each. No booking made.</p>';
  fs.writeFileSync(uri, html);
  twinLocalReceipt.sha256 = createHash('sha256').update(html).digest('hex');
  const evidence = JSON.stringify([{ kind:'file',uri,acceptedReport:true,twinLocalReceipt }]);
  db.run("UPDATE long_term_subtasks SET evidence_json=? WHERE id='s'", [evidence]);
  const recovered = task();
  assert.deepEqual(recovered.twinAcceptance, { path:uri, verifiedSubtasks:2, verifiedCriteria:5,
    outcome:'Quote ready for 10 seats at $25 each. No booking made.' });
  assert.doesNotMatch(JSON.stringify(recovered), /private-review|private-result|sha256|<b>|Book 10 seats/);
  assert.equal(db.exec("SELECT evidence_json FROM long_term_subtasks WHERE id='s'")[0].values[0][0], evidence);
  fs.writeFileSync(uri, html.replace('No booking made.', 'Booking complete.'));
  unverified('changed');
  fs.unlinkSync(uri);
  unverified('missing');
  fs.mkdirSync(uri);
  unverified('unreadable');
  fs.rmdirSync(uri);
  fs.writeFileSync(uri, html);
  assert.deepEqual(task().twinAcceptance, recovered.twinAcceptance);
  assert.equal(task().deliveryUnavailable, undefined);
});

test('daily report history keeps repeats and owner replies without taking over same-title chats', async t => {
  const {db,read} = await setup(t);
  for (const id of ['first','second','ordinary']) {
    db.run("INSERT INTO cowork_sessions(id,title,cwd,created_at,updated_at) VALUES (?,'每日汇报 2026-12-18','',1,2)",[id]);
    db.run("INSERT INTO cowork_messages(id,session_id,type,content,metadata,created_at) VALUES (?,?,'assistant',?,?,1)",
      [id,id,id,id==='ordinary' ? null : JSON.stringify({origin:'daily_report'})]);
  }
  db.run("INSERT INTO cowork_messages(id,session_id,type,content,created_at) VALUES ('reply','first','user','ack',3)");
  db.run("INSERT INTO daily_report_runs(report_date,session_id,status,trigger_kind,created_at,completed_at) VALUES ('2026-12-18','second','completed','manual',1,2)");
  const {processes} = read();
  assert.equal(processes.length,1);
  assert.deepEqual(processes[0].sessions,['second','first']);
  assert.equal(processes[0].briefing.markdown,'second');
  assert.equal(processes[0].briefing.hasReplies,true);
  assert.equal(activityTranscript(db,'first')[0].text,'ack');
  assert.deepEqual(activityTranscript(db,'ordinary'),[]);
  assert.equal(isDailyReportSession(db,'ordinary'),false);
  assert.equal(isDailyReportSession(db,'first'),true);
  assert.equal(isDailyReportSession(db,'second'),true);
  assert.deepEqual([...dailyReportSessionIds(db)].sort(),['first','second']);

  // A same-title chat must still be searchable on page one even when both
  // older report entries would have sorted ahead of it.
  db.run("UPDATE cowork_sessions SET archived_at=CASE WHEN id='ordinary' THEN 1 ELSE 2 END");
  const { CoworkStore } = require('../dist-electron/main/coworkStore.js');
  const chats = new CoworkStore(db, () => {}, { deferHeavyStartupMaintenance:true });
  const page = await chats.listArchivedSessionsPageAsync({query:'每日汇报',limit:1,excludedIds:[...dailyReportSessionIds(db)]});
  assert.equal(page.total,1);
  assert.equal(page.sessions[0].id,'ordinary');
  assert.equal((await chats.listArchivedSessionsPageAsync({limit:1})).total,3);
});

test('desktop editions survive a failed rerun with a single report process and no conversation', async t => {
  const {db,read,directory} = await setup(t);
  const { DailyReportStore } = require('../dist-electron/main/dailyReportStore.js');
  const store = new DailyReportStore(db, () => {});
  const reportDate = '2026-12-18';
  const claim = {reportDate,triggerKind:'manual',windowStartMs:0,windowEndMs:1};
  const first = store.claimRun(claim,1);
  assert.ok(store.completeCenterDelivery(first,'First','{}',2));
  const second = store.resetRunForManual(claim,3);
  assert.ok(store.completeCenterDelivery(second,'Second','{}',4));
  const failed = store.resetRunForManual(claim,5);
  store.markFailed(failed.id,'retry failed',6);
  const {processes} = read();
  assert.equal(processes.length,1);
  const [p] = processes;
  assert.equal(p.id,'report:daily:' + reportDate);
  assert.equal(p.at,4);
  assert.equal(p.briefing.markdown,'Second');
  assert.equal(p.briefing.versions,2);
  assert.equal(p.briefing.earlierEditions,true);
  assert.deepEqual(p.sessions,[]);
  assert.equal(p.reports[0].path,path.join(directory,'daily-reports',reportDate,'v2',reportDate+'.html'));
  assert.equal(p.logs[0].text,'retry failed');
  assert.equal(activityTranscript(db,'briefing:' + reportDate)[0].text,'First');
  assert.equal(dailyReportSessionIds(db).size,0);
  // The pre-upgrade edition remains available with its owner's reply.
  db.run("INSERT INTO cowork_sessions(id,title,cwd,created_at,updated_at) VALUES ('old','每日汇报 2026-12-18','',1,2)");
  db.run("INSERT INTO cowork_messages(id,session_id,type,content,metadata,created_at) VALUES ('original','old','assistant','Legacy',?,1)",[JSON.stringify({origin:'daily_report'})]);
  db.run("INSERT INTO cowork_messages(id,session_id,type,content,created_at) VALUES ('reply','old','user','Keep this',2)");
  const mixed = read().processes;
  assert.equal(mixed.length,1);
  assert.deepEqual(mixed[0].sessions,['old']);
  assert.equal(mixed[0].briefing.versions,3);
  assert.equal(mixed[0].briefing.hasReplies,true);
  assert.equal(mixed[0].briefing.markdown,'Second');
  assert.equal(activityTranscript(db,'old')[0].text,'Keep this');
});

test('badge and list include active owner waits once, ignoring stale cancelled children', async t => {
  const { db, read } = await setup(t);
  for (const stage of ['defining','active','cancelled','done']) {
    db.run("INSERT INTO long_term_tasks(id,title,goal,stage,current_subtask_id,created_at,updated_at) VALUES (?,?,'Draft',?,?,1,2)",[stage,stage,stage,stage]);
    db.run("INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,created_at,updated_at) VALUES (?,?,1,'Review','waiting_owner',1,2)",[stage,stage]);
  }
  assert.equal(activityDecisionCount(db),2);
  db.run("INSERT INTO studio_decision_queue(id,dedupe_key,twin_metabot_id,longterm_task_id,title,question,created_at,updated_at) VALUES ('q','q',1,'active','Review','Which?',1,2)");
  assert.equal(activityDecisionCount(db),2);
  assert.equal(read().processes.flatMap(p=>p.decisions).length,2);
});

test('DC-55: two requests in one Studio keep separate identity, ownership and explicit execution aliases', async t => {
  const {db,read}=await setup(t);
  db.run("INSERT INTO cowork_sessions(id,title,cwd,metabot_id,session_type,created_at,updated_at) VALUES ('same','Earlier chapter','',1,'browser',1,2)");
  for (const id of ['first','second']) {
    db.run("INSERT INTO long_term_tasks(id,title,goal,stage,origin_channel,origin_session_id,definition_session_id,created_at,updated_at) VALUES (?,'Same title','Check','active','studio','same','same',1,2)",[id]);
    db.run("INSERT INTO orchestration_tasks(id,owner_intent,twin_metabot_id,owner_global_meta_id,longterm_task_id,source_session_id,created_at,updated_at) VALUES (?,'Same title',1,'local',?,'same',1,2)",['o-'+id,id]);
  }
  db.run("INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,created_at,updated_at) VALUES ('s1','second',1,'First','accepted',1,2),('s2','second',2,'Waiting','waiting_external',2,3)");
  const first=read().processes;
  assert.equal(first.length,2);
  assert.deepEqual(first.find(p=>p.id==='task:first').aliases,['orchestration:o-first']);
  const second=first.find(p=>p.id==='task:second');
  assert.equal(second.responsibility.focus.id,'s2');
  assert.equal(second.responsibility.channel,'studio');
  assert.deepEqual(second.aliases,['orchestration:o-second']);
  db.run("UPDATE long_term_tasks SET parent_task_id='first' WHERE id='second'");
  db.run("UPDATE long_term_tasks SET stage='done' WHERE id='first'");
  const family=read().processes;
  assert.equal(family.length,1);
  assert.equal(family[0].state,'reconciling');
  assert.equal(family[0].focusTaskId,'second');
  assert.equal(family[0].responsibility.focus.id,'s2');
  assert.deepEqual(new Set(family[0].aliases),new Set(['task:second','orchestration:o-first','orchestration:o-second']));
});

test('DC-55: deliberate pause does not manufacture an owner action or hide a real question', async t=>{
  const {db,read}=await setup(t);
  db.run("INSERT INTO long_term_tasks(id,title,goal,stage,created_at,updated_at) VALUES ('paused','Weekly','Draft','paused',1,2)");
  assert.equal(read().processes[0].decisions.length,0);
  assert.equal(activityDecisionCount(db),0);
  db.run("INSERT INTO studio_decision_queue(id,dedupe_key,twin_metabot_id,longterm_task_id,title,question,created_at,updated_at) VALUES ('d','k',1,'paused','Choose','What?',1,2)");
  assert.equal(read().processes[0].decisions[0].id,'decision:d');
  assert.equal(activityDecisionCount(db),1);
});

test('group by linked task, not by worker or conversation, and retain reports after resolution', async t => {
  const { db, read } = await setup(t);
  db.run("INSERT INTO long_term_tasks(id,title,goal,stage,created_at,updated_at) VALUES ('p','Weekly','Draft','active',1,2)");
  db.run("INSERT INTO orchestration_tasks(id,owner_intent,twin_metabot_id,owner_global_meta_id,longterm_task_id,created_at,updated_at) VALUES ('o','Verify',1,'local','p',1,2)");
  const file = path.resolve('v1.html');
  db.run("INSERT INTO studio_decision_queue(id,dedupe_key,twin_metabot_id,orchestration_task_id,title,question,report_html_path,evidence_json,created_at,updated_at) VALUES ('d','k',1,'o','Review','Which?',?,?,1,2)", [file, JSON.stringify([{uri:file},{uri:path.resolve('v2.html')}])]);
  const first = read().processes;
  assert.equal(first.length, 1);
  assert.equal(first[0].id, 'task:p');
  assert.equal(first[0].decisions[0].question, 'Which?');
  db.run("UPDATE studio_decision_queue SET status='resolved',resolution_note='OK'");
  const updated = read().processes[0];
  assert.equal(updated.decisions.length, 0);
  assert.equal(updated.reports.length, 2);
  assert.ok(updated.reports.every(r => r.source === 'pastDecision'));
  db.run("INSERT INTO studio_decision_queue(id,dedupe_key,twin_metabot_id,orchestration_task_id,title,question,report_html_path,created_at,updated_at) VALUES ('d2','next',1,'o','Review again','Which?',?,3,4)",[file]);
  assert.equal(read().processes[0].reports.find(r => r.path === file).source,'decision');
  assert.ok(updated.logs.some(log => log.text === 'OK'));
});

test('one digest per local date, only autonomous schedules, read events never clear a decision', async t => {
  const { db, read } = await setup(t);
  for (const origin of ['agent','human',null]) {
    const id = String(origin);
    db.run("INSERT INTO scheduled_tasks(id,name,schedule_json,prompt,origin,created_at,updated_at) VALUES (?,?,'{}','',?,1,2)", [id,id,origin]);
    for (let i=0;i<6;i++) {
      db.run("INSERT INTO scheduled_task_runs(id,task_id,status,started_at) VALUES (?,?,?,?)", [id+i,id,i?'success':'error',new Date(2026,1,1,9,i).toISOString()]);
    }
  }
  db.run("INSERT INTO proactive_follow_ups(id,canonical_key,twin_metabot_id,title,tier,created_at,updated_at) VALUES ('a','a',1,'Note','inform',1,1),('b','b',1,'Help','light_decision',2,2)");
  const result = read();
  assert.equal(result.digests.length, 1);
  assert.deepEqual(result.digests[0].groups,[{id:'schedule:agent',runs:6,failures:1,latest:'success'}]);
  assert.equal(result.processes.flatMap(p => p.decisions).length,1);
  assert.equal(result.processes.filter(p => p.kind==='schedule').length,3);
});

test('one classifier hint per session, attached to its latest run with traceable origin', async t => {
  const { db,read } = await setup(t);
  db.run("INSERT INTO cowork_sessions(id,title,cwd,session_type,created_at,updated_at) VALUES ('source','Studio','','browser',1,2)");
  db.run("INSERT INTO cowork_sessions(id,title,cwd,auto_origin,follow_up_state,follow_up_source,created_at,updated_at) VALUES ('run','Check','','schedule','pending','cerebellum',1,2)");
  const second = new Date(2026,1,2,12).getTime();
  db.run("UPDATE cowork_sessions SET follow_up_at=? WHERE id='run'",[new Date(second+1100).toISOString()]);
  db.run("INSERT INTO cowork_messages(id,session_id,type,content,created_at) VALUES ('r','run','assistant','Review later',?)",[second+500]);
  db.run("INSERT INTO scheduled_tasks(id,name,schedule_json,prompt,origin,origin_session_id,created_at,updated_at) VALUES ('t','Check','{}','','agent','source',1,2)");
  for (const day of [1,2]) {
    const start = new Date(2026,1,day,12).getTime();
    db.run("INSERT INTO scheduled_task_runs(id,task_id,session_id,status,started_at,finished_at) VALUES (?,'t','run','success',?,?)",
      [String(day),new Date(start).toISOString(),new Date(start+1000).toISOString()]);
  }
  const {processes,digests} = read();
  const p = processes.find(p => p.kind==='schedule');
  assert.equal(p.sourceId,'studio:session:source');
  assert.equal(p.followUps[0].summary,'Review later');
  assert.equal(p.decisions.length,0);
  assert.deepEqual(digests.map(d=>d.groups[0].followUps),[1,undefined]);
});

test('a session flag is not an approval and direct chats stay out of process logs', async t => {
  const { db, read } = await setup(t);
  for (const type of ['standard','browser']) {
    db.run("INSERT INTO cowork_sessions(id,title,cwd,session_type,follow_up_state,created_at,updated_at) VALUES (?,?,'',?,'pending',1,2)",[type,type,type]);
    db.run("INSERT INTO cowork_messages(id,session_id,type,content,created_at) VALUES (?,?,'user','Hello',1)",[type,type]);
  }
  assert.equal(read().processes.length,1);
  assert.equal(read().processes[0].decisions.length,0);
  assert.equal(activityTranscript(db,'standard').length,0);
  assert.equal(activityTranscript(db,'browser')[0].text,'Hello');
  assert.deepEqual(activityTranscript(db,"' OR 1=1 --"),[]);
});

test('supervision joins its task before session binding and submission retries collapse only within the same step', async t => {
  const {db,read} = await setup(t);
  db.run("INSERT INTO long_term_tasks(id,title,goal,stage,created_at,updated_at) VALUES ('t','Research','Draft','active',1,2)");
  db.run("INSERT INTO cowork_sessions(id,title,cwd,created_at,updated_at,auto_origin) VALUES ('sup','Review','',1,2,'orchestration')");
  db.run("INSERT INTO kv(key,value,updated_at) VALUES ('studio_supervision_session:ltt:t',?,1)",[JSON.stringify('sup')]);
  const body = 'x'.repeat(750);
  for (const [step,time,suffix] of [['a',1000,'1'],['a',80000,'1'],['a',115000,'1'],['b',116000,'1'],['a',117000,'2']]) {
    db.run("INSERT INTO long_term_events(task_id,subtask_id,kind,actor,detail,created_at) VALUES ('t',?,'submitted','worker:2',?,?)",[step,body+suffix,String(time)]);
  }
  const {processes} = read();
  assert.equal(processes.length,1);
  assert.deepEqual(processes[0].sessions,['sup']);
  assert.deepEqual(processes[0].logs.map(l=>l.at),[117000,116000,115000,1000]);
});

test('only a failed current worker followed by failed supervision needs intervention', async t => {
  const {db,read} = await setup(t);
  db.run("INSERT INTO long_term_tasks(id,title,goal,stage,current_subtask_id,created_at,updated_at) VALUES ('t','Research','Draft','active','s',1,2)");
  db.run("INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,created_at,updated_at) VALUES ('s','t',1,'Prototype','in_progress',1,2)");
  db.run("INSERT INTO cowork_sessions(id,title,cwd,created_at,updated_at,auto_origin,status,last_turn_failed_at_ms) VALUES ('sup','Review','',1,2,'orchestration','error',5)");
  db.run("INSERT INTO kv(key,value,updated_at) VALUES ('studio_supervision_session:ltt:t',?,1)",[JSON.stringify('sup')]);
  db.run("INSERT INTO orchestration_tasks(id,owner_intent,twin_metabot_id,owner_global_meta_id,longterm_task_id,longterm_subtask_id,created_at,updated_at) VALUES ('o','Verify',1,'local','t','s',1,2)");
  db.run("INSERT INTO orchestration_steps(id,task_id,ordinal,title,objective,created_at,updated_at) VALUES ('step','o',1,'Verify','Review',1,2)");
  db.run("INSERT INTO orchestration_attempts(id,step_id,idempotency_key,worker_metabot_id,prompt,queued_at,finished_at,status,error) VALUES ('a','step','a',2,'Draft',1,10,'failed','ME_ADMISSION_MISMATCH')");
  const check = n => {
    assert.equal(activityDecisionCount(db),n);
    const p = read().processes.find(p => p.id === 'task:t');
    assert.equal(Number(!!p.blocker),n);
    assert.equal(p.decisions.length,0);
    return p;
  };
  check(0);
  db.run("UPDATE cowork_sessions SET last_turn_failed_at_ms=12");
  assert.match(check(1).blocker.reason,/ME_ADMISSION_MISMATCH/);
  db.run("UPDATE cowork_sessions SET status='running'");
  check(0);
  db.run("UPDATE cowork_sessions SET status='error'");
  db.run("INSERT INTO orchestration_attempts(id,step_id,idempotency_key,worker_metabot_id,prompt,queued_at,status) VALUES ('b','step','b',2,'Retry',13,'running')");
  check(0);
  db.run("UPDATE orchestration_attempts SET status='completed' WHERE id='b'");
  check(0);
  db.run("UPDATE long_term_tasks SET stage='done'");
  check(0);
});

test('review and replacement share one managed delivery without creating extra owner decisions', async t => {
  const { db, read } = await setup(t);
  const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
  const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
  const tasks = new LongTermTaskStore(db, () => {});
  const queue = new StudioDecisionQueueStore(db, () => {});
  const task = tasks.createUnifiedTask({ title: 'Report', goal: 'Check', subtasks: [
    { title: 'Page', acceptanceCriteria: ['Visible'] },
  ] }, 'twin').value;
  const sub = task.subtasks[0].id;
  const submit = summary => tasks.submitSubtaskWork(sub, {
    workerMetabotId: 2, summary, outcome: 'ready_for_review',
    artifacts: [{ kind: 'file', uri: '/report.html' }],
  }, 'worker:2');
  assert.ok(submit('first').ok);
  const process = () => read().processes.find(p => p.deliveryTaskId === task.id);
  const { assessDelivery } = require('../dist-electron/main/services/twinVerification.js');
  const { token, sub: target } = tasks.verificationTarget(sub);
  const verify = verdict => tasks.recordTwinVerification(sub, token, assessDelivery(target,
    { sessionId: 'studio', metabotId: 1 },
    [{ resultId: 'r', tool: 'bot_browser_read_page', checkedAt: Date.now(), output: 'Visible', error: false }],
    [{ criterion: 1, resultId: 'r', expectedText: 'Visible', observation: 'Title visible', verdict }],
  ));
  verify('fail');
  assert.equal(process().decisions.length, 0);
  verify('pass');
  assert.equal(process().decisions.length, 0);
  assert.equal(tasks.getSubtask(sub).submission.revision, 1);
  queue.enqueue({ twinMetabotId: 1, kind: 'acceptance', dedupeKey: 'pick', title: 'Review', question: 'Approve?',
    longtermTaskId: task.id, longtermSubtaskId: sub });
  assert.deepEqual(process().decisions.map(d => d.stepId), [sub]);
  queue.resolve(process().decisions[0].id.slice('decision:'.length), 'revise');
  assert.ok(submit('second').ok);
  assert.equal(tasks.getSubtask(sub).submission.revision, 2);
  assert.equal(tasks.getSubtask(sub).submission.twinVerification, undefined);
  assert.equal(tasks.deliveryHistory(sub, 2).revisions[0].twinVerification.passed, true);
  assert.equal(process().decisions.length, 0);
});

test('DC-57: an old joint promise with no bindings keeps the uncovered wait and cannot invite partial approval', async t => {
  const { db, read } = await setup(t);
  db.run(`INSERT INTO long_term_tasks(id,title,goal,stage,parent_task_id,current_subtask_id,created_at,updated_at)
    VALUES ('root','DC-57','Replay','active',NULL,'s1',1,2), ('rev','Echo','Revise','active','root','s2',1,3)`);
  for (const [id,task] of [['s1','root'],['s2','rev']]) {
    db.run("INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,created_at,updated_at) VALUES (?,?,1,'Revised','waiting_owner',1,4)",[id,task]);
  }
  db.run(`INSERT INTO studio_decision_queue(id,dedupe_key,twin_metabot_id,longterm_task_id,longterm_subtask_id,kind,title,question,options_json,status,created_at,updated_at)
    VALUES ('v2','final',1,'root','s1','acceptance','Final','Accept both?',
      '[{"label":"A · 一并验收（推荐）","recommended":true}]','presenting',5,6)`);
  const [p] = read().processes;
  assert.equal(activityDecisionCount(db), 2);
  assert.equal(p.decisions.length, 2);
  const decision = p.decisions.find(d => d.id === 'decision:v2');
  assert.deepEqual(decision.targets, [{ taskId:'root', stepId:'s1' }]);
  assert.deepEqual(decision.choices, []);
  assert.match(decision.question, /one delivery/);
  assert.doesNotMatch(JSON.stringify(decision), /一并验收|Accept both/);
  assert.match(db.exec("SELECT options_json FROM studio_decision_queue WHERE id='v2'")[0].values[0][0], /一并验收/);
});

test('DC-47: one process survives a closed parent, two revisions and one joint ruling', async t => {
  const { db, read } = await setup(t);
  db.run(`INSERT INTO long_term_tasks(id,title,goal,stage,parent_task_id,current_subtask_id,created_at,updated_at)
    VALUES ('root','DC-47','Replay','done',NULL,NULL,1,2),
      ('tue','Process','Fix','active','root','s1',1,3), ('fri','Notifications','Fix','active','root','s2',1,4)`);
  for (const [id,task] of [['s1','tue'],['s2','fri']]) {
    db.run("INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,submission_json,created_at,updated_at) VALUES (?,?,1,'Revised','waiting_owner','{}',1,4)",[id,task]);
  }
  db.run(`INSERT INTO studio_decision_queue(id,dedupe_key,twin_metabot_id,longterm_task_id,longterm_subtask_id,kind,title,question,options_json,status,created_at,updated_at)
    VALUES ('v2','final',1,'fri','s2','acceptance','Final','Accept both?',
      '[{"label":"Approve both","acceptSubtaskIds":["s1","s2"]}]','presenting',5,6)`);
  const [p] = read().processes;
  assert.equal(read().processes.length,1);
  assert.equal(p.id,'task:root');
  assert.equal(p.family.length,3);
  assert.equal(activityDecisionCount(db),1);
  assert.equal(p.decisions.length,1);
  assert.deepEqual(p.decisions[0].targets,[{ taskId:'tue',stepId:'s1' },{ taskId:'fri',stepId:'s2' }]);
  db.run("UPDATE studio_decision_queue SET status='resolved',resolution_note='Accept both'");
  db.run("UPDATE long_term_subtasks SET status=CASE WHEN id='s1' THEN 'in_progress' ELSE 'accepted' END");
  db.run("UPDATE long_term_tasks SET stage='done' WHERE id='fri'");
  db.run(`INSERT INTO orchestration_tasks(id,owner_intent,twin_metabot_id,owner_global_meta_id,longterm_task_id,status,created_at,updated_at)
    VALUES ('review','Confirm',1,'owner','tue','review',1,5)`);
  db.run(`INSERT INTO orchestration_steps(id,task_id,ordinal,title,objective,status,created_at,updated_at)
    VALUES ('step','review',1,'Correction','Verify','waiting_input',1,5)`);
  db.run(`INSERT INTO orchestration_attempts(id,step_id,idempotency_key,worker_metabot_id,status,prompt,queued_at,finished_at)
    VALUES ('run','step','key',3,'completed','Review',1,4)`);
  const [partial] = read().processes;
  assert.equal(partial.workers[0].runState,'completed');
  assert.equal(partial.workers[0].state,'waiting_input');
  assert.equal(partial.state,'reconciling');
  assert.equal(partial.rulings[0].note,'Accept both');
  assert.equal(activityDecisionCount(db),0);
  db.run("UPDATE long_term_subtasks SET status='accepted'");
  db.run("UPDATE long_term_tasks SET stage='done'");
  assert.equal(read().processes[0].state,'reconciling');
  db.run("UPDATE orchestration_tasks SET status='completed'");
  db.run("UPDATE orchestration_steps SET status='completed'");
  assert.equal(read().processes[0].state,'done');
});

async function dc48(t) {
  const {db,read} = await setup(t);
  const draft = path.resolve('decision.html');
  const final = path.resolve('final.html');
  const review = { sessionId:'studio', passed:true, reviewedAt:new Date(700).toISOString(),
    checks:[{tool:'read',passed:true,matched:true,resultId:'read-result'}] };
  const submission = { workerMetabotId:3, workerSessionId:'worker3', outcome:'ready_for_review',
    submittedAt:new Date(100).toISOString(), twinVerification:review };
  db.run("INSERT INTO long_term_tasks(id,title,goal,stage,created_at,updated_at) VALUES ('t','DC-48','Compare','done',1,900)");
  db.run(`INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,submission_json,evidence_json,created_at,updated_at)
    VALUES ('s','t',1,'Final','accepted',?,'[]',1,800)`,[JSON.stringify(submission)]);
  db.run(`INSERT INTO studio_decision_queue(id,dedupe_key,twin_metabot_id,longterm_task_id,longterm_subtask_id,title,question,status,report_html_path,resolution_note,created_at,updated_at)
    VALUES ('decision','k',1,'t','s','Decide','A or B?','resolved',?,'B',901,902)`,[draft]);
  db.run("INSERT INTO cowork_sessions(id,title,cwd,created_at,updated_at) VALUES ('studio','Studio','',1,2)");
  const receipt = (key, tool, file, failed=false) => {
    const input = tool === 'read' ? {file_path:file} : {path:file};
    for (const [type,id,meta,at] of [
      ['tool_use',key,{toolName:tool,toolInput:input},200],
      ['tool_result',key+'-result',{isError:failed},300],
    ]) db.run("INSERT INTO cowork_messages(id,session_id,type,content,metadata,created_at) VALUES (?,'studio',?,'',?,?)",
      [id,type,JSON.stringify({...meta,toolUseId:key}),at]);
  };
  const save = () => db.run("UPDATE long_term_subtasks SET submission_json=? WHERE id='s'",[JSON.stringify(submission)]);
  return {db, draft, final, receipt, review, save, task:()=>read().processes.find(p => p.id==='task:t')};
}

test('DC-48: restore only a unique preview and read from this verification, without rewriting history', async t => {
  const {db, draft, final, receipt, review, save, task} = await dc48(t);
  db.run("INSERT INTO cowork_messages(id,session_id,type,content,created_at) VALUES ('chat','studio','assistant',?,201)",[final]);
  receipt('preview','bot_browser_preview_local',final);
  receipt('unrelated','read',final);
  assert.deepEqual(task().reports.map(r=>r.path),[draft]);
  receipt('read','read',final);
  const before = db.exec('SELECT total_changes()');
  const p = task();
  assert.deepEqual(p.reports.map(r=>[r.path,r.source]),[[final,'reviewed'],[draft,'pastDecision']]);
  assert.equal(p.rulings[0].note,'B');
  assert.equal(p.decisions.length,0);
  assert.equal(activityDecisionCount(db),0);
  assert.deepEqual(db.exec('SELECT total_changes()'),before);
  review.invalidatedAt = new Date(701).toISOString();
  save();
  assert.deepEqual(task().reports.map(r=>r.path),[draft]);
  delete review.invalidatedAt;
  review.sessionId = 'other';
  save();
  assert.deepEqual(task().reports.map(r=>r.path),[draft]);
  review.sessionId = 'studio';
  receipt('second-preview','bot_browser_preview_local',draft);
  receipt('second','read',draft);
  review.checks.push({...review.checks[0],resultId:'second-result'});
  save();
  assert.deepEqual(task().reports.map(r=>r.source),['pastDecision']);
});

test('DC-48: failed previews and out-of-window reads cannot displace the explicit accepted report', async t => {
  const {db, draft, final, receipt, task} = await dc48(t);
  receipt('preview','bot_browser_preview_local',final,true);
  receipt('read','read',final);
  assert.deepEqual(task().reports.map(r=>r.path),[draft]);
  receipt('retry','bot_browser_preview_local',final);
  db.run("UPDATE cowork_messages SET created_at=800 WHERE id='read-result'");
  assert.deepEqual(task().reports.map(r=>r.path),[draft]);
  db.run("UPDATE cowork_messages SET created_at=300 WHERE id='read-result'");
  const selected = path.resolve('accepted.html');
  db.run("UPDATE long_term_subtasks SET evidence_json=?", [JSON.stringify([{kind:'file',acceptedReport:true,uri:selected}])]);
  assert.deepEqual(task().reports.map(r=>[r.path,r.source]),[[selected,'accepted'],[draft,'pastDecision']]);
});

test('DC-48: separate finished runs, late work, old revisions and verified submissions on one step', async t => {
  const {db,task} = await dc48(t);
  db.run(`INSERT INTO orchestration_tasks(id,owner_intent,twin_metabot_id,owner_global_meta_id,longterm_task_id,longterm_subtask_id,status,created_at,updated_at)
    VALUES ('o','Review',1,'owner','t','s','completed',1,5)`);
  db.run(`INSERT INTO orchestration_steps(id,task_id,ordinal,title,objective,status,created_at,updated_at)
    VALUES ('step','o',1,'Delegate','Verify','completed',1,5)`);
  for (const [id,bot,sid] of [['current',3,'worker3'],['late',2,'worker2'],['missing',4,'worker3'],['older',5,'worker5'],['other-bot',6,'worker5']]) {
    db.run(`INSERT INTO orchestration_attempts(id,step_id,idempotency_key,worker_metabot_id,worker_session_id,status,prompt,queued_at,finished_at)
      VALUES (?,'step',?,?,?,'completed','Review',1,4)`,[id,id,bot,sid]);
  }
  db.run("INSERT INTO long_term_events(task_id,subtask_id,kind,actor,detail,created_at) VALUES ('t','s','late_submission','Twin','[late] expired',5)");
  db.run(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<1501)
    INSERT INTO long_term_events(task_id,kind,actor,created_at) SELECT 'other','updated','Twin',i FROM seq`);
  db.run("INSERT INTO long_term_delivery_history(subtask_id,revision,submission_json) VALUES ('s',1,?)",
    [JSON.stringify({workerMetabotId:5,workerSessionId:'worker5'})]);
  const p = task();
  assert.equal(p.state,'done');
  assert.ok(p.workers.every(w=>w.title==='Final' && w.runState==='completed'));
  assert.deepEqual(Object.fromEntries(p.workers.map(w=>[w.botId,w.submission])),
    {2:'late',3:'verified',4:'missing',5:'superseded',6:'missing'});
});

test('DC-58: execution order follows the bound assignment across retries, independent of delivery and completion order', async t => {
  const {db,read} = await setup(t);
  db.run("INSERT INTO long_term_tasks(id,title,goal,stage,created_at,updated_at) VALUES ('t','Desk','Brief','active',1,2)");
  db.run(`INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,created_at,updated_at)
    VALUES ('s','t',1,'Notice','in_progress',1,2), ('other','t',2,'Notice','in_progress',1,2)`);
  for (const [job,step] of [['original','s'],['revision','s'],['parallel','other'],['unbound','missing']]) {
    db.run(`INSERT INTO orchestration_tasks(id,owner_intent,twin_metabot_id,owner_global_meta_id,longterm_task_id,longterm_subtask_id,created_at,updated_at)
      VALUES (?,'Notice',1,'local','t',?,1,2)`,[job,step]);
    db.run(`INSERT INTO orchestration_steps(id,task_id,ordinal,title,objective,created_at,updated_at)
      VALUES (?,?,1,'Notice','Review',1,2)`,[job,job]);
  }
  const iso = time => new Date(time).toISOString();
  const attempt = (id,job,queued,finished,status) =>
    db.run(`INSERT INTO orchestration_attempts(id,step_id,idempotency_key,worker_metabot_id,prompt,queued_at,finished_at,status)
      VALUES (?,?,?,3,'Notice',?,?,?)`,[id,job,id,iso(queued),finished && iso(finished),status]);
  const task = () => read().processes.find(p => p.id === 'task:t');
  const numbers = () => Object.fromEntries(task().runs.map(r => [r.id,r.attemptNumber]));
  attempt('z','original',100,400,'failed');
  attempt('parallel','parallel',120,180,'completed');
  attempt('unbound','unbound',140,190,'completed');
  assert.ok(Object.values(numbers()).every(n => n === undefined));
  attempt('a','original',200,300,'completed');
  attempt('new','revision',350,null,'running');
  db.run("INSERT INTO long_term_events(task_id,subtask_id,kind,actor,detail,created_at) VALUES ('t','s','assigned','twin','revising v1 · assigned to bot #3 (attempt new)',350)");
  assert.equal(task().runs.find(r=>r.id==='worker:new').revisesVersion,1);
  assert.equal(task().runs.find(r=>r.id==='worker:a').revisesVersion,undefined);
  assert.deepEqual(numbers(), {
    'worker:z':1,'worker:a':2,'worker:new':3,'worker:parallel':undefined,'worker:unbound':undefined,
  });
  assert.equal(task().workers.find(w => w.runState === 'running').submission, undefined);
  for (const queued of ['invalid',iso(200)]) {
    db.run("UPDATE orchestration_attempts SET queued_at=? WHERE id='new'", [queued]);
    assert.ok(Object.values(numbers()).every(n => n === undefined));
  }
});

test('DC-48: truncated review receipts cannot establish a unique report', async t => {
  const {db, draft, final, receipt, task} = await dc48(t);
  receipt('preview','bot_browser_preview_local',final);
  receipt('read','read',final);
  db.run(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<256)
    INSERT INTO cowork_messages(id,session_id,type,content,metadata,created_at)
    SELECT 'prior-'||i,'studio','tool_result','','{}',110 FROM seq`);
  assert.deepEqual(task().reports.map(r=>r.path),[draft]);
});

test('DC-51: a waiting step stays visible while the Twin focuses on another worker', async t => {
  const {db, read} = await setup(t);
  db.run(`INSERT INTO long_term_tasks(id,title,goal,stage,current_subtask_id,created_at,updated_at)
    VALUES ('task','DC-51','Review','active','four',1,2)`);
  for (const [id,status] of [['three','waiting_owner'],['four','in_progress']]) {
    db.run(`INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,wait_note,created_at,updated_at)
      VALUES (?,'task',?, 'Local review',?,'Review original',1,2)`,[id,id==='three' ? 3 : 4,status]);
  }
  const decisions = () => read().processes.flatMap(p => p.decisions);
  assert.equal(activityDecisionCount(db),1);
  assert.equal(decisions()[0].stepId,'three');
  assert.equal(decisions()[0].progress,'Review original');
  db.run("UPDATE long_term_subtasks SET status='waiting_owner' WHERE id='four'");
  assert.equal(activityDecisionCount(db),1);
  assert.deepEqual(decisions().map(d => d.stepId),['four']);
  db.run("UPDATE long_term_subtasks SET status='accepted' WHERE id='four'");
  db.run("UPDATE long_term_tasks SET current_subtask_id=NULL");
  assert.deepEqual(decisions().map(d => d.stepId),['three']);
  db.run("UPDATE long_term_subtasks SET status='accepted'");
  assert.equal(activityDecisionCount(db),0);
  assert.deepEqual(decisions(),[]);
});

async function discardedVariant(t) {
  const {db,read} = await setup(t);
  const {OrchestrationStore} = require('../dist-electron/main/orchestrationStore.js');
  const {auditStudioClosure} = require('../dist-electron/main/services/studioClosureAudit.js');
  const store = new OrchestrationStore(db, () => {});
  db.run(`INSERT INTO long_term_tasks(id,title,goal,stage,origin_channel,created_at,updated_at)
    VALUES ('p','DC-51','Choose one','done','studio',1,6)`);
  db.run(`INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,created_at,updated_at)
    VALUES ('variant','p',4,'Extra draft','skipped',1,6)`);
  db.run(`INSERT INTO long_term_events(task_id,subtask_id,kind,actor,detail,created_at)
    VALUES ('p','variant','skipped','owner','Use original',6)`);
  db.run(`INSERT INTO orchestration_tasks(id,owner_intent,twin_metabot_id,owner_global_meta_id,longterm_task_id,longterm_subtask_id,status,origin,created_at,updated_at)
    VALUES ('job','Extra',1,'owner','p','variant','review','twin_delegate',1,5)`);
  db.run(`INSERT INTO orchestration_steps(id,task_id,ordinal,title,objective,status,created_at,updated_at)
    VALUES ('step','job',1,'Draft','Draft','completed',1,5)`);
  db.run(`INSERT INTO orchestration_attempts(id,step_id,idempotency_key,worker_metabot_id,status,prompt,queued_at,finished_at)
    VALUES ('attempt','step','draft',3,'completed','Draft',1,4)`);
  return {db,read,store,audit:()=>auditStudioClosure(db,'p')};
}

test('DC-51: an explicitly discarded alternative leaves no open review or fabricated verdict',async t=>{
  const {store,read,audit} = await discardedVariant(t);
  assert.equal(audit().status,'blocked');
  assert.equal(read().processes[0].state,'reconciling');
  assert.deepEqual(store.retireSkippedReviews('another'),[]);
  assert.deepEqual(store.retireSkippedReviews('p'),['job']);
  assert.deepEqual(store.retireSkippedReviews(),[]);
  assert.equal(audit().status,'clear');
  assert.equal(read().processes[0].state,'done');
  assert.equal(store.getTask('job').status,'cancelled');
  assert.equal(store.getAttempt('attempt').status,'completed');
  const process = read().processes[0];
  assert.equal(process.workers[0].submission,'discarded');
  assert.equal(process.at,6,'maintenance must not promote an old notification');
  assert.ok(process.logs.some(log=>log.text==='Use original'));
  assert.ok(process.logs.every(log=>log.status!=='cancelled'));
  assert.equal(store.getStep('step').status,'completed');
  assert.deepEqual(store.listStepAcceptances('step'),[]);
});

for (const [reason, change] of Object.entries({
  'a live parent': "UPDATE long_term_tasks SET stage='active'",
  'a Twin skip': "UPDATE long_term_events SET actor='twin'",
  'a different step': "UPDATE orchestration_tasks SET longterm_subtask_id='another'",
  'an active lease': "UPDATE long_term_subtasks SET lease_attempt_id='new'",
  'a pending decision': "INSERT INTO studio_decision_queue(id,dedupe_key,twin_metabot_id,longterm_task_id,title,question,created_at,updated_at) VALUES ('q','q',1,'p','Which','Choose',2,2)",
  'a running attempt': "UPDATE orchestration_attempts SET status='running'",
  'a waiting step': "UPDATE orchestration_steps SET status='waiting_input'",
  'a prior verdict': "INSERT INTO orchestration_step_acceptances(id,step_id,task_id,created_at) VALUES ('v','step','job',5)",
  'a closure record': "UPDATE orchestration_tasks SET closure_at=5",
})) test('DC-51: retain a review with '+reason, async t=>{
  const {store,db} = await discardedVariant(t);
  db.run(change);
  assert.deepEqual(store.retireSkippedReviews(),[]);
  assert.equal(store.getTask('job').status,'review');
});

test('daily Twin summary uses actual completion dates, receipt checks, handoffs and current decisions', async t => {
  const {readBriefingWork} = require('../dist-electron/main/services/twinBriefing.js');
  const {db,read} = await setup(t);
  const start=Date.parse('2026-12-18T00:00:00Z'), end=start+3600000;
  const iso=ms=>new Date(ms).toISOString();
  for(const [id,stage,acceptedBy,closedAt] of [['owner','done','owner',start],['unverified','done','twin',start+1],
    ['later','done','twin',end],['old','done','twin',start-1],['reopened','active','owner',start+2]]) {
    db.run("INSERT INTO long_term_tasks(id,title,goal,stage,created_at,updated_at) VALUES (?,?,'Draft',?,?,?)",[id,id,stage,iso(start),iso(start+300)]);
    db.run("INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,accepted_by,created_at,updated_at) VALUES (?,?,1,'Review','accepted',?,?,?)",[id+'-step',id,acceptedBy,iso(start),iso(start+10)]);
    db.run("INSERT INTO long_term_events(task_id,kind,actor,detail,created_at) VALUES (?,'completed',?,'done',?)",[id,acceptedBy,iso(closedAt)]);
  }
  const work=()=>readBriefingWork(db,read(),activityDecisionCount(db),start,end,false);
  assert.equal(work().completed.length,2);
  assert.equal(work().completed.find(item=>item.id==='task:owner').owner,true);
  assert.equal(work().completed.find(item=>item.id==='task:unverified').criteria,0);
  assert.equal(work().count,0);
  assert.ok(work().ongoing.some(row=>row.processId==='task:reopened'));
  db.run("INSERT INTO studio_decision_queue(id,dedupe_key,twin_metabot_id,longterm_task_id,title,question,created_at,updated_at) VALUES ('pending','pending',1,'reopened','Review','Proceed?',1,2)");
  assert.equal(work().count,1);
  assert.equal(work().attention[0].detail,'Proceed?');
  assert.equal(work().ongoing.length,0);
  assert.throws(()=>readBriefingWork(db,read(),NaN,start,end,false),/unavailable/);
});

test('schedule context distinguishes who initiated the task and keeps only safe purpose text', async t => {
  const { readScheduleContexts } = require('../dist-electron/main/services/scheduleContext.js');
  const { db } = await setup(t);
  const surfDescription = 'Auto-created by a MetaWeb surf session (work undertaken while surfing).';
  for (const [id,origin,context,prompt,description] of [
    ['surf','agent','surf','Source pinId: ' + 'a'.repeat(64) + '\n**目的**：核对公开资料的发布日期\n使用工具：curl https://example.test',surfDescription],
    ['unsafe','agent','surf','curl -H "Authorization: Bearer test" https://example.test',surfDescription],
    ['heading','agent','surf','## 任务背景\n核对不同来源的时间差\n执行命令：curl ...',surfDescription],
    ['inline','agent','surf','你是复核员（只读）。任务：核对两次公开统计结果。背景：pin://internal。执行命令：curl ...',surfDescription],
    ['unsafeInline','agent','surf','你是复核员。任务：运行命令 curl ...。背景：仅测试。',surfDescription],
    ['studio','agent','studio','A reminder','Requested from Studio'],
    ['cowork','agent','cowork','A reminder',''],
    ['a2a','agent','a2a','A reminder',''],
    ['misc','agent','group-task:12','A reminder',''],
    ['mystery','agent',null,'A reminder',''],
    ['legacy',null,null,'A reminder',''],
    ['ui','human','ui','A reminder',''],
  ]) {
    db.run(`INSERT INTO scheduled_tasks(id,name,metabot_id,origin,origin_context,prompt,description,schedule_json,created_at,updated_at)
      VALUES (?, 'Task',1,?,?,?,?,?,1,1)`,[id,origin,context,prompt,description,JSON.stringify({type:id==='surf'?'at':'cron'})]);
  }
  const map = readScheduleContexts(db,true);
  assert.equal(map.get('surf').purpose,'核对公开资料的发布日期');
  assert.equal(map.get('surf').oneShot,true);
  assert.equal(map.get('unsafe').purpose,'');
  assert.equal(map.get('heading').purpose,'核对不同来源的时间差');
  assert.equal(map.get('inline').purpose,'核对两次公开统计结果');
  assert.equal(map.get('unsafeInline').purpose,'');
  assert.equal(map.get('studio').purpose,'Requested from Studio');
  assert.equal(map.get('studio').oneShot,false);
  for (const [id,source] of Object.entries({surf:'surf',studio:'studio',cowork:'chat',a2a:'a2a',ui:'human',misc:'other',mystery:'unknown',legacy:'unknown'})) {
    assert.equal(map.get(id).source,source);
    assert.equal(map.get(id).autonomous,id==='surf');
    assert.equal(map.get(id).result,'');
  }
});

test('schedule context reads only the latest run window, keeps dream evidence bound to its Bot and run, and never scans messages', async t => {
  const { readScheduleContexts } = require('../dist-electron/main/services/scheduleContext.js');
  const { db } = await setup(t);
  const start = Date.parse('2026-12-18T11:22:33.456Z');
  const iso = ms => new Date(ms).toISOString();
  db.run(`INSERT INTO scheduled_tasks(id,name,metabot_id,origin,origin_context,prompt,schedule_json,created_at,updated_at)
    VALUES ('task','Practice',7,'agent','dream-practice','Inspect local data','{"type":"at"}',1,1)`);
  db.run(`INSERT INTO cowork_sessions(id,title,cwd,created_at,updated_at) VALUES ('standing','Practice','',1,1)`);
  const run = (id,startMs) => db.run(`INSERT INTO scheduled_task_runs(id,task_id,session_id,started_at,finished_at,status)
    VALUES (?,'task','standing',?,?,'completed')`,[id,iso(startMs),iso(startMs+100)]);
  run('old',start-200);
  run('new',start);
  const proposal = bot => db.run(`INSERT INTO dream_practice_proposals
    (metabot_id,dream_date,title,prompt,rationale,expected_evidence,status,scheduled_task_id,run_id,outcome_summary,created_at,updated_at)
    VALUES (?,'2026-12-17','Practice','Inspect','Compare local copies','Matching totals','completed','task','old','Previous run',1,1)`,[bot]);
  const message = (seq,at,text,metadata=null,type='assistant') => db.run(`INSERT INTO cowork_messages
    (id,session_id,type,content,metadata,created_at,sequence) VALUES (?,'standing',?,?,?,?,?)`,
    ['m'+seq,type,text,metadata && JSON.stringify(metadata),at,seq]);
  let reads = 0;
  const checked = { exec(sql) {
    ++reads;
    if (sql.includes('FROM cowork_messages m')) {
      const plan = db.exec('EXPLAIN QUERY PLAN '+sql)[0].values.map(r=>r.at(-1)).join('\n');
      assert.match(plan,/SEARCH m USING INDEX .*session.*created/i);
      assert.doesNotMatch(plan,/\bSCAN m\b/);
    }
    return db.exec(sql);
  }};
  const get = () => readScheduleContexts(checked,false).get('task');
  proposal(8);
  message(1,start-1,'Previous answer');
  message(2,start+101,'Next answer');
  assert.deepEqual(get(),{source:'dream',autonomous:true,oneShot:true,purpose:'Inspect local data',
    result:'',lastStatus:'completed',lastAt:start+100});
  assert.equal(reads,2);
  proposal(7);
  const context = get();
  assert.equal(context.dreamDate,'2026-12-17');
  assert.equal(context.purpose,'Compare local copies');
  assert.equal(context.expected,'Matching totals');
  assert.equal(context.result,'');
  message(3,start,'Start');
  message(4,start+99,'Checked both copies');
  message(5,start+100,'Hidden',{isThinking:true});
  message(6,start+100,'Draft',{isStreaming:true});
  assert.equal(get().result,'Checked both copies');
  message(7,start+100,'Unfinished',null,'tool_use');
  assert.equal(get().result,'');
  message(8,start+100,'API_KEY=secret');
  assert.equal(get().result,'');
  db.run("UPDATE dream_practice_proposals SET run_id='new',outcome_summary='Totals agree' WHERE metabot_id=7");
  assert.equal(get().result,'Totals agree');
  db.run("UPDATE scheduled_tasks SET origin_context='studio' WHERE id='task'");
  assert.equal(get().result,'');
  assert.equal(get().purpose,'Inspect local data');
  assert.equal(get().autonomous,false);
  db.run("UPDATE scheduled_tasks SET origin_context='dream-practice' WHERE id='task'");
  run('later',start);
  db.run("UPDATE scheduled_task_runs SET status='crashed',error='Connection interrupted' WHERE id='later'");
  assert.equal(get().result,'Connection interrupted');
  db.run("UPDATE scheduled_task_runs SET status='running',finished_at=NULL WHERE id='later'");
  assert.equal(get().result,'');
  assert.equal(get().lastAt,start);
});

test('schedule context tolerates missing and partial tables without inventing a run', () => {
  const { readScheduleContexts } = require('../dist-electron/main/services/scheduleContext.js');
  const { createNativeSqliteDatabase } = require('../dist-electron/main/nativeSqliteDatabase.js');
  const db = createNativeSqliteDatabase(':memory:');
  try {
    assert.equal(readScheduleContexts(db,true).size,0);
    db.run('CREATE TABLE scheduled_tasks(id TEXT PRIMARY KEY,description TEXT)');
    db.run('CREATE TABLE scheduled_task_runs(task_id TEXT)');
    db.run('CREATE TABLE cowork_messages(content TEXT)');
    db.run("INSERT INTO scheduled_tasks VALUES ('legacy','Check progress')");
    assert.deepEqual(readScheduleContexts(db,false).get('legacy'),{
      source:'unknown',autonomous:false,purpose:'Check progress',result:'',oneShot:false,lastAt:0,lastStatus:'',
    });
  } finally { db.close(); }
});

test('same-day dream retries preserve the previous terminal state without counting a running attempt', async t => {
  const { db, read } = await setup(t);
  const { DreamStore } = require('../dist-electron/main/dreamStore.js');
  const store = new DreamStore(db,()=>{});
  const day = '2026-12-20';
  const digest = () => read().digests[0].groups.find(g=>g.id==='dream:7');
  store.beginRun(7,day,null,1);
  db.run(`INSERT INTO scheduled_tasks(id,name,metabot_id,origin,origin_context,prompt,schedule_json,created_at,updated_at)
    VALUES ('p','Practice',7,'agent','dream-practice','Confirm dates','{}',1,1)`);
  db.run(`INSERT INTO dream_practice_proposals(metabot_id,dream_date,title,prompt,scheduled_task_id,status,created_at,updated_at)
    VALUES(7,'2026-12-19','Practice','Test','p','scheduled',1,1)`);
  const plan = () => read().processes.find(p=>p.id==='schedule:p');
  assert.equal(plan().sourceId,undefined);
  db.run('UPDATE dream_practice_proposals SET dream_date=?',[day]);
  assert.equal(plan().sourceId,'dream:7');
  store.finishRun(7,day,'terminal-failed','failed');
  assert.equal(digest().failures,1);
  store.beginRun(7,day,null,1);
  assert.equal(digest().runs,1);
  assert.equal(read().processes.find(p=>p.id==='dream:7').state,'running');
  store.finishRun(7,day,'completed');
  assert.equal(digest().runs,2);
  assert.equal(digest().latest,'completed');
  assert.equal(digest().failures,1);
  assert.equal(store.getRun(7,day).attemptCount,2);
});

test('hidden surf work is a source log, not a second assignment; a desktop edition summarizes only this window', async t => {
  const {db,read} = await setup(t);
  const {readBriefingWork,composeTwinBriefing} = require('../dist-electron/main/services/twinBriefing.js');
  db.run("INSERT INTO cowork_sessions(id,metabot_id,title,cwd,hidden_from_session_list,auto_origin,created_at,updated_at) VALUES ('surf-log',7,'Hidden','','1','orchestration',1,2)");
  const clock=Date.parse('2026-12-18T12:00:00Z');
  for(const [id,offset,context,bot] of [['surf',0,'surf',7],['wrong',200,'surf',8],['other',0,'chat',7],['dream',1,'dream-practice',7]]) {
    const start = clock + offset;
    db.run("INSERT INTO cowork_sessions(id,metabot_id,title,cwd,auto_origin,created_at,updated_at) VALUES (?,?,'Run','','schedule',1,2)",[id,bot]);
    db.run("INSERT INTO scheduled_tasks(id,name,metabot_id,schedule_json,description,prompt,origin,origin_context,origin_session_id,created_at,updated_at) VALUES (?, 'Task',?, '{}','New public evidence','Internal prompt','agent',?,?,1,1)",
      [id,bot,context,context==='surf'?'surf-log':null]);
    db.run("INSERT INTO scheduled_task_runs(id,task_id,status,started_at,finished_at,session_id) VALUES (?,?,?,?,?,?)",
      ['r'+id,id,id==='dream'?'timeout':'success',new Date(start).toISOString(),new Date(start+100).toISOString(),id]);
    db.run("INSERT INTO cowork_messages(id,session_id,type,content,created_at) VALUES (?,?,'assistant',?,?)",['m'+id,id,id+' note',start+40]);
  }
  const snapshot=read();
  const schedule=id=>snapshot.processes.find(p=>p.id==='schedule:'+id);
  assert.equal(schedule('surf').schedule.sourceSessionId,'surf-log');
  assert.equal(schedule('surf').reason,'New public evidence');
  assert.equal(schedule('wrong').schedule.sourceSessionId,undefined);
  assert.ok(!snapshot.processes.some(p=>p.sessions.includes('surf-log')));
  const work=readBriefingWork(db,snapshot,0,clock,clock+300,true);
  const report=await composeTwinBriefing(work,{pendingFollowUps:[]},'Twin',true,{llmId:'unused'},()=>assert.fail());
  assert.match(report.markdown,/冲浪衍生.*schedule:surf.*共 1 项.*surf note/);
  assert.match(report.markdown,/梦境练习.*共 1 项，0 项执行成功/);
  assert.doesNotMatch(report.markdown,/wrong note|other note|Internal prompt/);
  assert.equal(work.count,0);
});

test('an active surf owns its hidden log even before a handoff and cannot adopt a namesake', async t => {
  const { db,read } = await setup(t);
  const { MetawebSurfStore,emptySurfRunStats } = require('../dist-electron/main/metawebSurfStore.js');
  const store = new MetawebSurfStore(db, () => {});
  const nowIso = '2026-12-20T00:00:00.000Z';
  for (const [sid,bot,hidden] of [['real',7,1],['other',7,1],['visible',7,0],['foreign',8,1]]) {
    db.run(`INSERT INTO cowork_sessions (id,metabot_id,title,cwd,hidden_from_session_list,auto_origin,created_at,updated_at)
      VALUES (?,?,'Same title','',?,'orchestration',1,2)`,[sid,bot,hidden]);
  }
  for (const id of ['run','foreign','visible']) {
    store.createRun({ id,metabotId:7,trigger:'manual-ui',nowIso });
    store.bindRunSession(id,8,'other');
    store.bindRunSession(id,7,id === 'run' ? 'real' : id);
    store.bindRunSession(id,7,'other');
  }
  const check = () => {
    const { processes } = read();
    assert.deepEqual(processes.find(p=>p.id==='surf:7').sessions,['real']);
    assert.equal(processes.find(p=>p.id==='schedule:planned').sourceId,'surf:7');
    assert.deepEqual(processes.filter(p=>p.kind==='orchestration').flatMap(p=>p.sessions).sort(),['foreign','other','visible']);
  };
  db.run(`INSERT INTO scheduled_tasks(id,name,metabot_id,origin,origin_context,origin_session_id,prompt,schedule_json,created_at,updated_at)
    VALUES ('planned','Plan',7,'agent','surf','real','Review later','{}',1,1)`);
  check();
  store.finishRun('run',{status:'done', stats:emptySurfRunStats(),finishedAtIso:'2026-12-20T00:01:00.000Z'});
  store.bindRunSession('run',7,'other');
  check();
});

test('old surf logs require a unique host-started hidden session within a completed run', async t => {
  const { db,read } = await setup(t);
  const { buildSurfSessionPrompt } = require('../dist-electron/main/libs/surfPrompt.js');
  const first = buildSurfSessionPrompt({ briefing:{ protocols:[],items:[],interactionBudget:0 } });
  const start = Date.parse('2026-12-20T05:31:36Z');
  const addRun = id => db.run(`INSERT INTO metaweb_surf_runs (id,metabot_id,status,started_at,finished_at,created_at,updated_at)
    VALUES (?,7,'done',?,?,1,2)`,[id,new Date(start).toISOString(),new Date(start+60000).toISOString()]);
  const addLog = (sid,body,channel='orchestrator',time=start+5000) => {
    db.run(`INSERT INTO cowork_sessions (id,metabot_id,title,cwd,hidden_from_session_list,auto_origin,created_at,updated_at)
      VALUES (?,7,'[编排任务] MetaWeb Surf 2026-12-20','',1,'orchestration',?,?)`,[sid,time,time+100]);
    db.run(`INSERT INTO cowork_messages (id,session_id,type,content,metadata,created_at)
      VALUES (?,?,'user',?,?,?)`,[sid,sid,body,JSON.stringify({sourceChannel:channel,externalConversationId:'orchestrator:'+time}),time]);
  };
  addLog('valid',first);
  addLog('different','Unrelated study');
  addLog('other-channel',first,'studio');
  addLog('too-late',first,'orchestrator',start+60001);
  db.run('ALTER TABLE metaweb_surf_runs DROP COLUMN session_id');
  addRun('one');
  const logs = () => read().processes.find(p=>p.id==='surf:7').sessions;
  assert.deepEqual(logs(),[]);
  const { ensureMetawebSurfSchema } = require('../dist-electron/main/metawebSurfStore.js');
  ensureMetawebSurfSchema(db);
  ensureMetawebSurfSchema(db);
  assert.deepEqual(logs(),['valid']);
  assert.equal(db.exec('SELECT session_id FROM metaweb_surf_runs')[0].values[0][0],null);
  addRun('overlap');
  assert.deepEqual(logs(),[]);
  db.run("DELETE FROM metaweb_surf_runs WHERE id='overlap'");
  addLog('second',first);
  assert.deepEqual(logs(),[]);
});

test('a live dream practice shows one process and links the actual running log, not the standing seat', async t => {
  const { db,read } = await setup(t);
  const { ScheduledTaskStore } = require('../dist-electron/main/scheduledTaskStore.js');
  const store = new ScheduledTaskStore(db, () => {});
  db.run(`INSERT INTO scheduled_tasks (id,name,metabot_id,schedule_json,prompt,origin,origin_context,running_at_ms,series_session_id,created_at,updated_at)
    VALUES ('practice','Check registration',7,'{}','test','agent','dream-practice',1,'standing',1,1)`);
  const previous = store.createRun('practice','scheduled');
  store.completeRun(previous.id,'completed','standing',10,null);
  const fire = store.createRun('practice','scheduled');
  db.run(`INSERT INTO cowork_sessions (id,metabot_id,title,cwd,status,auto_origin,created_at,updated_at)
    VALUES ('live',7,'[定时] Check registration','','running','schedule',1,2)`);
  store.bindRunSession(fire.id,'wrong-task','wrong');
  store.bindRunSession(fire.id,'practice','live');
  store.bindRunSession(fire.id,'practice','wrong');
  assert.equal(store.getLatestRunSessionId('practice'),'standing');
  const active = read().processes.filter(p=>p.kind==='schedule');
  assert.equal(active.length,1);
  assert.equal(active[0].state,'running');
  assert.equal(active[0].schedule.source,'dream');
  assert.deepEqual(active[0].sessions,['live','standing']);
  store.completeRun(fire.id,'crashed',null,100,'Runner failed');
  store.bindRunSession(fire.id,'practice','wrong');
  assert.equal(store.getLatestRunSessionId('practice'),'live');
  assert.equal(read().processes.filter(p=>p.kind==='schedule').length,1);
});

test('submitted replies stay with Twin in the briefing until native resolution',async t=>{
  const {db}=await setup(t);
  const {readBriefingWork}=require('../dist-electron/main/services/twinBriefing.js');
  const reply={id:'decision:1',title:'Sheet',question:'Choose',replyState:'processing'};
  const task={id:'task:t',title:'Sheet',kind:'task',state:'active',decisions:[reply]};
  const work=(decisions,n)=>readBriefingWork(db,{processes:[{...task,decisions}],digests:[]},n,1,1000,true);
  const handling=work([reply],1);
  assert.equal(handling.count,0);
  assert.deepEqual(handling.attention,[]);
  assert.equal(handling.ongoing.length,1);
  const again=work([reply,{...reply,id:'decision:2',replyState:'unresolved'}],2);
  assert.equal(again.count,1);
  assert.equal(again.attention.length,1);
  assert.equal(again.ongoing.length,0);
  assert.equal(work([reply],3).count,2,'retain unseen decisions from the authoritative count');
});

test('A native one-step review shows exactly its own preview and preserves the owner gate', async t => {
  const {db,directory,read}=await setup(t);
  const file=path.join(directory,'sheet.html');
  const stale=path.join(directory,'other.html');
  db.run("INSERT INTO long_term_tasks(id,title,goal,stage,created_at,updated_at) VALUES ('t','Sheet','Check','active',1,2)");
  for (const [id, ordinal, state, uri] of [['s',1,'waiting_owner',file],['other',2,'accepted',stale]]) {
    db.run("INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,wait_note,evidence_json,created_at,updated_at) VALUES (?,'t',?,'Sheet',?,?,?,1,2)",
      [id,ordinal,state,'acceptance proposed: Check quantities',JSON.stringify([{kind:'file',uri}])]);
  }
  const pending=()=>read().processes.find(p=>p.id==='task:t').decisions;
  assert.equal(pending().length,1);
  assert.equal(pending()[0].previewOnly,file);
  assert.equal(pending()[0].delivery,undefined);
  assert.equal(pending()[0].progress,'Check quantities');
  for (const at of [1,2]) db.run("INSERT INTO long_term_events(task_id,subtask_id,kind,actor,detail,created_at) VALUES ('t','s','proposed','twin','Check quantities',?)",[at]);
  const history=read().processes.find(p=>p.id==='task:t').logs.filter(l=>l.actor==='twin');
  assert.equal(history.filter(l=>l.text==='Check quantities').length,1,'keep earlier rounds');
  assert.equal(history.filter(l=>['Submitted for review','已提交验收'].includes(l.text)).length,1);
  assert.equal(pending()[0].reviewRequested,true);
  db.run("UPDATE long_term_subtasks SET evidence_json=? WHERE id='s'",[JSON.stringify([{uri:file},{uri:stale}])]);
  assert.equal(pending()[0].previewOnly,undefined);
  for (const other of [{kind:'file',uri:stale},{kind:'file',uri:'main.pdf'},{kind:'url',uri:'https://example.org/'}]) {
    db.run("UPDATE long_term_subtasks SET evidence_json=? WHERE id='s'",[JSON.stringify([{kind:'file',uri:file},other])]);
    assert.equal(pending()[0].previewOnly,undefined);
  }
  db.run("UPDATE long_term_subtasks SET wait_note='Which option?' WHERE id='s'");
  assert.equal(pending()[0].reviewRequested,undefined);
  db.run("UPDATE long_term_tasks SET stage='cancelled' WHERE id='t'");
  assert.deepEqual(pending(),[]);
});

test('DC-59: retain full explanation but keep a single preview distinct from approval', async t=>{
  const {db,directory,read}=await setup(t);
  const file=path.join(directory,'sheet.html');
  fs.writeFileSync(file,'<p>Sheet</p>');
  db.run("INSERT INTO long_term_tasks(id,title,goal,stage,created_at,updated_at) VALUES ('t','Desk','Brief','active',1,2)");
  db.run("INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,created_at,updated_at) VALUES ('s','t',1,'Sheet','waiting_owner',1,2)");
  const explanation='full detail '.repeat(70);
  db.run("INSERT INTO studio_decision_queue(id,dedupe_key,twin_metabot_id,longterm_task_id,longterm_subtask_id,kind,title,question,evidence_json,created_at,updated_at) VALUES ('q','q',1,'t','s','acceptance','Check',?,?,1,2)",
    ['acceptance proposed: '+explanation,JSON.stringify([{kind:'file',uri:file}])]);
  const d=read().processes.find(p=>p.id==='task:t').decisions[0];
  assert.equal(d.question,'Review the submitted work');
  assert.ok(d.progress.includes(explanation.trim()));
  assert.equal(d.previewOnly,file);
  assert.equal(d.delivery,undefined);
});

test('DC-61: the same Studio session can finish old and new work in the new chapter',async t => {
  const {db,read}=await setup(t);
  db.run("INSERT INTO cowork_sessions(id,title,cwd,metabot_id,session_type,created_at,updated_at) VALUES ('same','Studio','',1,'browser',1,55)");
  for(const i of [1,2]){
    db.run("INSERT INTO cowork_session_chapters(id,session_id,chapter_index,started_at,ended_at,updated_at) VALUES (?,'same',?,?,?,55)",['c'+i,i,10*i,i===1?20:null]);
    db.run("INSERT INTO cowork_messages(id,session_id,type,content,created_at,sequence) VALUES (?,'same','user','Do it',?,?)",['m'+i,i*10,i]);
    db.run("INSERT INTO long_term_tasks(id,title,goal,stage,origin_channel,origin_session_id,origin_message_id,definition_session_id,created_at,updated_at) VALUES (?,'Same','Do it','done','studio','same',?,'same',24,55)",['t'+i,'m'+i]);
  }
  const all=read().processes;
  for(const i of [1,2]) assert.equal(all.find(p=>p.id==='task:t'+i).studioChapter,i);
  const duringClose = () => readActivity(db, '', false, undefined, sid => sid === 'same' ? 20 : undefined)
    .processes.filter(p => p.id.startsWith('task:')).sort((a,b) => a.id.localeCompare(b.id)).map(p => p.studioChapter);
  assert.deepEqual(duringClose(), [1,2], 'labels available even while native compaction finishes');
  db.run("DELETE FROM cowork_session_chapters WHERE id='c2'");
  db.run("UPDATE cowork_session_chapters SET ended_at=NULL WHERE id='c1'");
  assert.deepEqual(duringClose(), [1,undefined], 'the old chapter must not claim a new dispatch during summarization');
});

test('P0-D1: stat-validated delivery cache detects tampering immediately and skips legacy cowork_messages scan without quick tasks', async t => {
  const { createHash } = await import('node:crypto');
  const { db, directory, read } = await setup(t);
  const file = path.join(directory, 'verified-report.html');
  const body = '<html><body><h1>Final Report</h1></body></html>';
  fs.writeFileSync(file, body);
  // Backdate mtime past the 2s freshness guard so the stat-validated cache engages on the second poll.
  const past = new Date(Date.now() - 10_000);
  fs.utimesSync(file, past, past);
  const sha = createHash('sha256').update(body).digest('hex');

  db.run("INSERT INTO long_term_tasks(id,title,goal,stage,created_at,updated_at) VALUES ('t_cache','Report','Goal','done',1,2)");
  db.run("INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,accepted_by,evidence_json,created_at,updated_at) VALUES ('s_cache','t_cache',1,'Deliver','accepted','owner',?,1,2)",
    [JSON.stringify([{ kind: 'file', uri: file, acceptedReport: true, acceptedDecisionId: 'q_cache' }])]);
  db.run("INSERT INTO studio_decision_queue(id,dedupe_key,twin_metabot_id,longterm_task_id,longterm_subtask_id,kind,title,question,status,evidence_json,created_at,updated_at) VALUES ('q_cache','q_cache',1,'t_cache','s_cache','acceptance','Check','Review','resolved',?,1,2)",
    [JSON.stringify([{ kind: 'file', uri: file, primaryDeliverable: true, deliverySha256: sha }])]);

  // First and second reads both pass cleanly without deliveryUnavailable.
  assert.equal(read().processes.find(p => p.id === 'task:t_cache').deliveryUnavailable, undefined);
  assert.equal(read().processes.find(p => p.id === 'task:t_cache').deliveryUnavailable, undefined);

  // Tampering with the file on disk must invalidate the stat cache immediately.
  fs.writeFileSync(file, '<html><body><h1>Tampered!</h1></body></html>');
  const afterTamper = read().processes.find(p => p.id === 'task:t_cache');
  assert.equal(afterTamper.deliveryUnavailable, true);
  assert.equal(afterTamper.deliveryIssue, 'changed');

  // Deleting the file must immediately report missing.
  fs.unlinkSync(file);
  const afterDelete = read().processes.find(p => p.id === 'task:t_cache');
  assert.equal(afterDelete.deliveryUnavailable, true);
  assert.equal(afterDelete.deliveryIssue, 'missing');

  // When no quick long_term_tasks exist, attachOrderbookActivity never queries cowork_messages for legacy refusals.
  let scannedMessages = false;
  const origExec = db.exec.bind(db);
  db.exec = (sql, args) => {
    if (typeof sql === 'string' && sql.includes('Real chain write refused')) scannedMessages = true;
    return origExec(sql, args);
  };
  read();
  assert.equal(scannedMessages, false, 'legacy refusal scan must be skipped when no quick tasks exist');
});

test('P2-5 & P2-9: unreadReminderCount counts beyond 200 newer rows without body scans, and daily report readWork initializes lazy stores', async t => {
  const { db } = await setup(t);
  const { unreadReminderCount } = require('../dist-electron/main/services/activityCenter.js');
  // Seed 3 older unread reminders, then 210 newer read/preview rows that would
  // push the unread rows past the old LIMIT 200 cutoff.
  db.run(`CREATE TABLE IF NOT EXISTS notification_events (
    event_id TEXT PRIMARY KEY,
    task_id TEXT,
    type TEXT,
    body TEXT,
    created_at INTEGER,
    read_at INTEGER
  )`);
  const base = 1_700_000_000_000;
  for (let i = 0; i < 3; i += 1) {
    db.run(
      `INSERT INTO notification_events (event_id, task_id, type, body, created_at, read_at) VALUES (?, ?, 'scheduled.reminder', ?, ?, NULL)`,
      [`old-unread-${i}`, 'task-1', `Old unread ${i}`, base + i],
    );
  }
  for (let i = 0; i < 210; i += 1) {
    const type = i % 2 === 0 ? 'scheduled.reminder_preview' : 'scheduled.reminder';
    const readAt = type === 'scheduled.reminder' ? base + 10_000 + i : null;
    db.run(
      `INSERT INTO notification_events (event_id, task_id, type, body, created_at, read_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [`newer-${i}`, 'task-1', type, `Newer ${i}`, base + 1_000 + i, readAt],
    );
  }
  assert.equal(unreadReminderCount(db), 3, 'unreadReminderCount must not be truncated by LIMIT 200');

  // P2-5 static check: startDailyReportService.readWork must initialize lazy stores before querying activity tables.
  const mainSource = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/main.ts'), 'utf8').replace(/\r\n/g, '\n');
  const readWorkMatch = mainSource.match(/readWork:\s*\(start,\s*end,\s*zh\)\s*=>\s*\{[\s\S]*?return readBriefingWork/);
  assert.ok(readWorkMatch, 'startDailyReportService.readWork must exist in main.ts');
  for (const initCall of [
    'getCoworkStore();',
    'getScheduledTaskStore();',
    'getStudioDecisionQueueStore();',
    'getProactiveFollowUpStore();',
    'getLongTermTaskStore();',
    'getOrchestrationStore();',
  ]) {
    assert.ok(readWorkMatch[0].includes(initCall), `startDailyReportService.readWork must initialize ${initCall}`);
  }
});
