import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createSqliteStore } from './memoryTestUtils.mjs';

const require = createRequire(import.meta.url);
const { readActivity, activityDecisionCount } = require('../dist-electron/main/services/activityCenter.js');

async function fixture(t) {
  const { db, cleanup, userDataPath } = await createSqliteStore();
  t.after(cleanup);
  for (const name of ['CoworkStore','ScheduledTaskStore','StudioDecisionQueueStore','OrchestrationStore',
    'LongTermTaskStore','ProactiveFollowUpStore','DreamStore','MetawebSurfStore','DailyReportStore']) {
    const module = name[0].toLowerCase() + name.slice(1);
    const Store = require('../dist-electron/main/' + module + '.js')[name];
    new Store(db, () => {}, {deferHeavyStartupMaintenance:true});
  }
  const session = (id,bot,origin,type='standard') => db.run(`INSERT INTO cowork_sessions
    (id,title,metabot_id,cwd,auto_origin,session_type,hidden_from_session_list,status,created_at,updated_at)
    VALUES (?,'Same title',?,'',?,?,1,'completed',1,2)`,[id,bot,origin,type]);
  return {db,session,read:() => readActivity(db,userDataPath,false)};
}

test('DC-80 graceful desktop exit is an interruption, with a separate retry on the same step', async t => {
  const { db, session, read } = await fixture(t);
  session('worker',2,'orchestration');
  db.run(`INSERT INTO metabots(id,wallet_id,mvc_address,btc_address,doge_address,public_key,chat_public_key,name,
      enabled,metaid,globalmetaid,metabot_type,created_by,role,soul,boss_global_metaid,allow_chat_skills,created_at,updated_at)
    VALUES(2,2,'m','b','d','p','c','Nova',1,'identity','b','worker','0','r','s','o','[]',1,1);
    INSERT INTO long_term_tasks(id,title,goal,stage,created_at,updated_at)
    VALUES ('t','Class','Draft','active',1,2);
    INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,assignee_metabot_id,created_at,updated_at)
    VALUES ('s','t',1,'Supplies','in_progress',2,1,2);
    INSERT INTO orchestration_tasks(id,owner_intent,twin_metabot_id,owner_global_meta_id,longterm_task_id,longterm_subtask_id,status,created_at,updated_at)
    VALUES ('o','Verify',1,'local','t','s','failed',1,2);
    INSERT INTO orchestration_steps(id,task_id,ordinal,title,objective,status,created_at,updated_at)
    VALUES ('step','o',1,'Verify','Review','failed',1,2);
    INSERT INTO orchestration_attempts(id,step_id,idempotency_key,worker_metabot_id,worker_session_id,prompt,queued_at,started_at,finished_at,status,error)
    VALUES ('a','step','a',2,'worker','review',10,11,20,'failed','WORKER_SESSION_STOPPED: app shutdown')`);
  const get = () => read().processes.find(p => p.id === 'task:t');
  assert.equal(get().runs[0].state, 'interrupted');
  assert.equal(get().workers[0].runState, 'interrupted');
  assert.equal(get().responsibility.focus.interrupted, true);
  assert.doesNotMatch(JSON.stringify(get()), /WORKER_SESSION_STOPPED/);
  db.run("UPDATE orchestration_attempts SET error='WORKER_SESSION_STOPPED: user stop'");
  assert.equal(get().runs[0].state, 'failed');
  db.run("UPDATE orchestration_attempts SET error='RECOVERED_AFTER_RESTART'");
  assert.equal(get().runs[0].state, 'interrupted');
  db.run(`INSERT INTO orchestration_attempts(id,step_id,idempotency_key,worker_metabot_id,prompt,queued_at,started_at,status)
    VALUES ('b','step','b',2,'review',21,22,'running')`);
  assert.match(get().runs.find(r => r.id==='worker:a').detail, /attempt 2/);
  assert.equal(get().runs.find(r => r.id==='worker:a').continuedByRunId, 'worker:b');
  assert.equal(get().runs.find(r => r.id==='worker:b').continuedByRunId, undefined);
  assert.equal(get().runs.find(r => r.id==='worker:b').state, 'running');
  assert.equal(get().responsibility.focus.interrupted, undefined);
  db.run("UPDATE orchestration_attempts SET queued_at=10 WHERE id='b'");
  assert.equal(get().runs.find(r => r.id==='worker:a').continuedByRunId, undefined, 'no guesses on tied queue times');
  assert.equal(db.exec("SELECT status FROM orchestration_attempts WHERE id='a'")[0].values[0][0], 'failed');
});

test('revision families keep each exact attempt even when task and review states disagree', async t => {
  const { db, session, read } = await fixture(t);
  session('one',2,'orchestration');
  session('two',2,'orchestration');
  session('twin',1,'orchestration');
  session('studio',1,null,'browser');
  db.run(`INSERT INTO long_term_tasks(id,title,goal,stage,parent_task_id,created_at,updated_at)
    VALUES ('t','Goal','Draft','done',NULL,1,2),('c','Revision','Fix','active','t',1,3);
    INSERT INTO orchestration_tasks(id,owner_intent,twin_metabot_id,owner_global_meta_id,longterm_task_id,status,created_at,updated_at)
    VALUES ('o','Verify',1,'local','c','review',1,2),('standalone','Verify',1,'local',NULL,'running',1,2);
    INSERT INTO orchestration_steps(id,task_id,ordinal,title,objective,status,created_at,updated_at)
    VALUES ('step','o',1,'Verify','Review','waiting_input',1,2),('planned','o',2,'Draft','Draft','ready',1,2),
           ('outside','standalone',1,'Verify','Test','running',1,2);
    INSERT INTO orchestration_attempts(id,step_id,idempotency_key,worker_metabot_id,worker_session_id,prompt,queued_at,started_at,finished_at,status,error)
    VALUES ('a','step','a',2,'one','private input',10,11,20,'failed','password=private'),
           ('b','step','b',2,'two','private input',20,21,30,'completed',NULL),
           ('c','outside','c',1,'studio','private input',31,32,NULL,'running',NULL);
    INSERT INTO kv(key,value,updated_at) VALUES ('studio_supervision_session:ltt:c','"twin"',1)`);
  const { processes } = read();
  const p = processes.find(p => p.id === 'task:t');
  assert.equal(p.state,'reconciling');
  assert.equal(processes.some(p => p.id === 'task:c'),false);
  assert.equal(p.workers[0].state,'waiting_input');
  assert.deepEqual(p.runs.map(r => [r.id,r.state,r.sessionId,r.startedAt,r.endedAt]),[
    ['worker:b','completed','two',21,30],
    ['worker:a','failed','one',11,20],
    ['supervision:twin','completed','twin',undefined,undefined],
  ]);
  assert.equal(p.runs[0].stepId,'step');
  assert.equal(p.runs[0].botId,2);
  assert.doesNotMatch(JSON.stringify(p.runs),/private/);
  assert.deepEqual(processes.find(p => p.id === 'orchestration:standalone').runs.map(r => [r.id,r.state,r.sessionId]),
    [['worker:c','running',undefined]]);
  assert.equal(activityDecisionCount(db),0);
});

test('rules do not imply executions, and shared seats require disjoint, attributable windows', async t => {
  const { db, session, read } = await fixture(t);
  session('seat',2,'schedule');
  session('foreign',3,'schedule');
  session('injected',2,'schedule');
  db.run(`INSERT INTO scheduled_tasks(id,name,metabot_id,schedule_json,prompt,origin,target_session_id,created_at,updated_at)
    VALUES ('check','Check',2,'{}','private input','human',NULL,1,1),
           ('target','Target',2,'{}','private input','human','injected',1,1),
           ('unused','Later',2,'{}','private input','human',NULL,1,1);
    INSERT INTO scheduled_task_runs(id,task_id,session_id,status,started_at,finished_at)
    VALUES ('first','check','seat','error',10,20),('retry','check','seat','success',21,30),
           ('overlap','check','seat','error',41,55),('overwritten','check','seat','success',54,56),
           ('skip','check','seat','skipped',60,61),('bad','check','foreign','success',62,63),
           ('targeted','target','injected','success',64,65),('busy','check','injected','error',64,66),
           ('active','check','seat','running',70,NULL)`);
  const { processes } = read();
  const find = id => processes.find(p => p.id === 'schedule:' + id);
  assert.equal(find('unused').runs,undefined);
  assert.equal(find('target').runs[0].sessionId,undefined);
  assert.deepEqual(find('check').runs.map(r => [r.id,r.sessionId,r.state]),[
    ['run:active','seat','running'],['run:busy',undefined,'error'],['run:bad',undefined,'success'],['run:skip',undefined,'skipped'],
    ['run:overwritten',undefined,'success'],['run:overlap',undefined,'error'],
    ['run:retry','seat','success'],['run:first','seat','error'],
  ]);
  assert.doesNotMatch(JSON.stringify(find('check').runs),/private/);
  assert.equal(activityDecisionCount(db),0);
});

test('history limits preserve older live work without certifying a partial shared seat', async t => {
  const { db, session, read } = await fixture(t);
  session('seat',2,'schedule');
  db.run(`INSERT INTO scheduled_tasks(id,name,metabot_id,schedule_json,prompt,origin,created_at,updated_at)
    VALUES ('history','History',2,'{}','Check','human',1,1);
    INSERT INTO scheduled_task_runs(id,task_id,session_id,status,started_at,finished_at)
    VALUES ('hidden','history','seat','error',10000,25000),('live','history',NULL,'running',10001,NULL),
      ('visible','history','seat','success',20000,25001);
    WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<4999)
    INSERT INTO scheduled_task_runs(id,task_id,status,started_at,finished_at)
    SELECT 'old-'||n,'history','success',11000+n,11001+n FROM seq`);
  const {runs,logs} = read().processes.find(p => p.id === 'schedule:history');
  assert.equal(runs.length,5001);
  assert.equal(logs.length,60);
  assert.equal(runs[0].id,'run:visible');
  assert.equal(runs[0].sessionId,undefined);
  assert.equal(runs.at(-1).id,'run:live');
});

test('background retries survive independently of the daily delivery and its notification time', async t => {
  const { db, session, read } = await fixture(t);
  session('surf-log',2,'orchestration');
  db.run(`INSERT INTO metabot_dream_runs(id,metabot_id,dream_date,status,started_at,completed_at,created_at,updated_at,prior_attempts)
    VALUES ('night',2,'2026-12-20','completed',30,40,1,40,'[{"start":10,"end":20,"status":"failed"}]');
    INSERT INTO metaweb_surf_runs(id,metabot_id,status,session_id,started_at,finished_at,created_at,updated_at,briefing_markdown)
    VALUES ('morning',2,'done','surf-log','2026-12-20T00:00:00Z','2026-12-20T00:01:00Z',1,2,'private briefing');
    INSERT INTO daily_report_deliveries(report_date,attempt,delivered_at,markdown)
    VALUES ('2026-12-20',1,70,'private edition');
    INSERT INTO daily_report_runs(id,report_date,trigger_kind,status,attempt_count,created_at,completed_at)
    VALUES (17,'2026-12-20','retry','failed',3,80,90)`);
  const { processes } = read();
  const find = id => processes.find(p => p.id === id);
  assert.deepEqual(find('dream:2').runs.map(r => [r.id,r.state]),[
    ['dream:night:30','completed'],['dream:night:10','failed'],
  ]);
  const [surf] = find('surf:2').runs;
  assert.equal(surf.id,'surf:morning');
  assert.equal(surf.endedAt - surf.startedAt,60000);
  assert.equal(surf.sessionId,'surf-log');
  const report = find('report:daily:2026-12-20');
  assert.equal(report.state,'completed');
  assert.equal(report.at,70);
  assert.deepEqual(report.runs.map(r => [r.id,r.kind,r.state,r.at]),[['report:17:3','report','failed',90]]);
  assert.doesNotMatch(JSON.stringify(processes.flatMap(p => p.runs ?? [])),/private/);
});
