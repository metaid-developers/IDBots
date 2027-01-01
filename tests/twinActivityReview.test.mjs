import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { TwinActivityReview } = require('../dist-electron/main/services/twinActivityReview.js');
const { readActivity, activityDecisionCount } = require('../dist-electron/main/services/activityCenter.js');
const { readBriefingWork } = require('../dist-electron/main/services/twinBriefing.js');
const { ProactiveWorldPerceptionService } = require('../dist-electron/main/services/proactiveWorldPerceptionService.js');

const guidance = JSON.stringify({disposition:'guidance',reason:'No active commission requires a change.',
  conclusion:'Use a hypothetical example. Preserve existing documents.'});
async function harness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'idbots-review-'));
  const store = await SqliteStore.create(dir);
  t.after(() => {
    store.close();
    try { fs.rmSync(dir, { force: true, recursive: true }); } catch { /* Best effort on Windows. */ }
  });
  const db = store.getDatabase();
  const stores = {};
  for (const name of ['CoworkStore','ScheduledTaskStore','StudioDecisionQueueStore','OrchestrationStore','LongTermTaskStore','ProactiveFollowUpStore']) {
    const key = name[0].toLowerCase()+name.slice(1);
    const Store = require('../dist-electron/main/'+key+'.js')[name];
    stores[key] = new Store(db,()=>{}, {deferHeavyStartupMaintenance:true});
  }
  const start = Date.now()-60_000;
  let now = start+30000;
  const one = sql => db.exec(sql)[0]?.values[0]?.[0];
  db.run("INSERT INTO metabot_wallets(id,mnemonic,created_at) VALUES(1,'nonfunctional test fixture',1)");
  for (const [id,kind,name] of [[1,'twin','Atlas'],[2,'worker','Echo']]) {
    db.run(`INSERT INTO metabots(id,wallet_id,mvc_address,btc_address,doge_address,public_key,chat_public_key,
      name,metaid,metabot_type,created_by,role,soul,created_at,updated_at)
      VALUES(?,1,?,?,?,?,?,?,?,?,'test','role','soul',1,1)`,[id,name,name,name,name,name,name,name,kind]);
  }
  db.run('INSERT INTO metabot_memory_policies (metabot_id,updated_at,practice_tasks_enabled) VALUES(2,?,1)',[start]);
  db.run(`INSERT INTO metabot_dream_runs(id,metabot_id,dream_date,status,started_at,completed_at,created_at,updated_at)
    VALUES ('dr',2,'2026-12-20','completed',?,?,?,?)`,[start-100,start,start,start]);
  const propose = (risk='interact_local') => db.run(`INSERT INTO dream_practice_proposals
      (metabot_id,dream_date,title,prompt,risk_class,rationale,expected_evidence,created_at,updated_at)
      VALUES (2,'2026-12-20','Document safety','private execution instructions',?,'Test only','Avoid overwrites',?,?)`,[risk,start,start]);
  const hint = (reply, source='cerebellum') => {
    db.run(`INSERT INTO scheduled_tasks(id,name,metabot_id,origin,origin_context,prompt,schedule_json,created_at,updated_at)
      VALUES ('job','Check',2,'agent','surf','do not expose','{"type":"at"}',1,1)`);
    db.run(`INSERT INTO cowork_sessions(id,title,cwd,auto_origin,metabot_id,status,follow_up_state,follow_up_source,follow_up_at,created_at,updated_at)
      VALUES('s','Check','','schedule',2,'completed','pending',?,?,?,?)`,[source,start+10,start,start+10]);
    db.run(`INSERT INTO scheduled_task_runs(id,task_id,session_id,status,started_at,finished_at)
      VALUES ('run','job','s','completed',?,?)`,[new Date(start).toISOString(),new Date(start+12).toISOString()]);
    db.run(`INSERT INTO cowork_messages(id,session_id,type,content,created_at,sequence)
      VALUES ('m','s','assistant',?,?,1)`,[reply,start+5]);
  };
  let calls=0;
  const deps = { db,save:()=>{}, now:()=>now, twin:()=>({id:1,name:'Atlas'}), zh:()=>false,
    perform:async (id,_system,data)=>{
      calls++;
      assert.equal(id,1);
      assert.doesNotMatch(data,/private execution|do not expose/);
      return guidance;
    }};
  const service = new TwinActivityReview(deps);
  t.after(()=>service.stop());
  return {db,stores,one,propose,hint,service,deps, calls:()=>calls, advance:ms=>now+=ms,
    read:()=>readActivity(db,dir,false), start};
}

test('Echo: advisory answer closes only the optional proposal, never grants a tool or starts a run',async t=>{
  const {db,one,propose,service,calls,read,start,deps}=await harness(t);
  propose(); propose('read_only');
  const dream=()=>read().processes.find(p=>p.id==='dream:2');
  assert.equal(dream().reviews[0].disposition,'pending');
  await Promise.all([service.wake(),service.wake()]);
  await new TwinActivityReview(deps).wake();
  assert.equal(calls(),1);
  assert.equal(one('SELECT status FROM dream_practice_proposals WHERE id=1'),'rejected');
  assert.equal(one('SELECT status FROM dream_practice_proposals WHERE id=2'),'pending');
  assert.equal(one('SELECT count(*) FROM scheduled_tasks'),0);
  assert.equal(one('SELECT count(*) FROM cowork_sessions'),0);
  assert.equal(activityDecisionCount(db),0);
  const note=dream().reviews[0];
  assert.equal(note.reviewer,'Atlas');
  assert.equal(note.disposition,'guidance');
  assert.match(note.conclusion,/hypothetical/);
  const item = readBriefingWork(db,read(),0,start-1,start+60000,false).background[0];
  assert.equal(item.processId,'dream:2');
  assert.match(item.detail,/No action was run/);
  assert.equal(read().digests[0].groups[0].reviewed,1);
  assert.equal(read().digests[0].groups[0].runs,1);
});

test('only the same worker can reflect on the Twin note, never as proof of a run',async t=>{
  const {db,one,propose,service,deps}=await harness(t);
  const { buildDreamPrompt } = require('../dist-electron/main/libs/dreamPrompt.js');
  propose();
  await service.wake();
  const end = deps.now()+1;
  const practiceReviews=service.notesForDream(2,end);
  assert.equal(practiceReviews.length,1);
  assert.deepEqual(service.notesForDream(3,end),[]);
  assert.deepEqual(service.notesForDream(2,end-1),[]);
  assert.deepEqual(service.notesForDream(2,end+3*86400000),[]);
  const base={practiceReviews,botName:'Echo',date:'2026-12-20',activity:{sessions:[],taskRuns:[],orderCount:0,groupTasks:[]}};
  assert.match(buildDreamPrompt(base).user,/未执行.*\n.*授权.*\n\[.*hypothetical/);
  assert.doesNotMatch(buildDreamPrompt(base).user,/当天执行的针对性练习结果|private execution instructions/);
  assert.doesNotMatch(buildDreamPrompt({...base,practiceEnabled:false}).user,/hypothetical/);
  assert.doesNotMatch(buildDreamPrompt({...base,sourceMode:'fragment'}).user,/hypothetical/);
  deps.twin=()=>({id:10,name:'Another Twin'});
  assert.deepEqual(service.notesForDream(2,end),[]);
  db.run('DELETE FROM dream_practice_proposals');
  assert.equal(one('SELECT count(*) FROM twin_activity_reviews'),0);
});

test('untrusted output cannot authorize a write or expose secrets; retry is bounded and restart-safe',async t=>{
  const {one,propose,service,deps,advance,read}=await harness(t);
  propose('chain_write');
  let calls=0;
  deps.perform=async()=>{ calls++; return calls===1 ? '{"disposition":"approve"}' :
    '{"disposition":"guidance","reason":"ok","conclusion":"api_key=hidden"}'; };
  await service.wake(); await new TwinActivityReview(deps).wake();
  assert.equal(calls,1);
  assert.equal(read().processes.find(p=>p.reviews).reviews[0].disposition,'retry');
  for (let i=0;i<6;i++){ advance(4*60*60_000); await service.wake(); }
  assert.equal(calls,4);
  assert.equal(one('SELECT status FROM dream_practice_proposals'),'pending');
  assert.doesNotMatch(JSON.stringify(read()),/hidden/);
  assert.equal(one('SELECT count(*) FROM scheduled_tasks'),0);
});

test('human edits, disabled practice, expired records and a changed Twin always take precedence',async t=>{
  const {db,one,propose,service,deps,calls}=await harness(t);
  propose();
  db.run('UPDATE metabot_memory_policies SET practice_tasks_enabled=0');
  await service.wake();
  db.run('UPDATE metabot_memory_policies SET practice_tasks_enabled=1');
  db.run('UPDATE dream_practice_proposals SET created_at=1');
  await service.wake();
  assert.equal(calls(),0);
  propose();
  deps.perform=async()=>{ db.run("UPDATE dream_practice_proposals SET status='approved' WHERE id=2");return guidance; };
  await service.wake();
  assert.equal(one('SELECT status FROM dream_practice_proposals WHERE id=2'),'approved');
  propose();
  deps.perform=async()=>{ deps.twin=()=>null;return guidance; };
  await service.wake();
  assert.equal(one('SELECT count(*) FROM twin_activity_reviews'),0);
});

test('a terminal dream configuration alert belongs to the affected Bot, even with no Studio session',async t=>{
  const {db,stores,read}=await harness(t);
  db.run("UPDATE metabot_dream_runs SET status='terminal-failed'");
  const world=new ProactiveWorldPerceptionService({followUpStore:()=>stores.proactiveFollowUpStore,
    resolveTwinMetabotId:()=>1,getSession:()=>null});
  world.observeDreamTerminal({desktopCenter:true,metabotId:2,metabotName:'Echo',date:'2026-12-20',status:'terminal-failed',error:'Model not configured'});
  assert.deepEqual(read().processes.filter(p=>p.decisions.length).map(p=>p.id),['dream:2']);
  assert.equal(activityDecisionCount(db),1);
});

test('a standalone automatic hint can be retired without changing the execution history',async t=>{
  const {one,hint,service,read}=await harness(t);
  hint('A procedural lesson, no owner action.');
  await service.wake();
  assert.equal(one('SELECT follow_up_state FROM cowork_sessions'),null);
  assert.equal(one('SELECT status FROM scheduled_task_runs'),'completed');
  assert.equal(read().processes.find(p=>p.id==='schedule:job').reviews[0].risk,'hint');
});

test('real owner request survives review and maps to exactly one live notification',async t=>{
  const {db,hint,service,stores,calls,read}=await harness(t);
  const reply='[FOLLOW_UP: owner — May I publish?]';
  hint(reply);
  await service.wake();
  assert.equal(calls(),0);
  const world=new ProactiveWorldPerceptionService({followUpStore:()=>stores.proactiveFollowUpStore,
    resolveTwinMetabotId:()=>1,getSession:()=>null});
  const fire={desktopCenter:true,task:{id:'job',name:'Check',origin:'agent',originContext:'surf',enabled:false,
    metabotId:2,schedule:{type:'at'}},run:{id:'run',taskId:'job',trigger:'scheduled',status:'completed',sessionId:'s'},finalAssistantText:reply};
  const item=world.observeScheduledRun(fire);
  assert.equal(item.reportingGranularity,'daily_digest');
  world.observeScheduledRun(fire);
  await service.wake();
  assert.equal(activityDecisionCount(db),1);
  assert.equal(read().processes.find(p=>p.id==='schedule:job').decisions[0].question,'May I publish?');
  stores.proactiveFollowUpStore.resolve(item.id,'Declined');
  await service.wake();
  assert.equal(activityDecisionCount(db),0);
});

test('a recurring background check is quiet on transient errors and visible when blocked',async t=>{
  const {db,stores}=await harness(t);
  const world=new ProactiveWorldPerceptionService({followUpStore:()=>stores.proactiveFollowUpStore,
    resolveTwinMetabotId:()=>1,getSession:()=>null});
  const task={id:'job',name:'Check',origin:'agent',originContext:'surf',enabled:true,metabotId:2,schedule:{type:'interval'}};
  const run={id:'r',taskId:'job',trigger:'scheduled',status:'timeout',sessionId:null,error:'503'};
  assert.equal(world.observeScheduledRun({desktopCenter:true,task,run}),null);
  assert.equal(activityDecisionCount(db),0);
  const alert=world.observeScheduledRun({desktopCenter:true,task,run:{...run,id:'r2',error:'CRITICAL: action required'}});
  assert.equal(alert.tier,'light_decision');
  assert.equal(alert.reportingGranularity,'daily_digest');
  assert.equal(activityDecisionCount(db),1);
});

test('the whole same-fire reply must be safe, available and unchanged before clearing an automatic hint',async t=>{
  const {db,hint,service,calls,one,deps}=await harness(t);
  hint('Routine check.');
  for (const tail of ['您是否同意付款？','Approval needed?','api_key=redacted','x '.repeat(236),'https://example.org']) {
    db.run('UPDATE cowork_messages SET content=?',['Routine check.\n'+tail]);
    await service.wake();
  }
  assert.equal(calls(),0);
  db.run("UPDATE cowork_messages SET content='Routine check.' || char(10) || 'No unresolved work.'");
  let evidence;
  deps.perform=async (_id,_system,input)=>{
    evidence=JSON.parse(input).evidence;
    db.run("UPDATE cowork_messages SET content='Routine check.' || char(10) || 'Pending.'");
    return guidance;
  };
  await service.wake();
  assert.equal(evidence,'Routine check. No unresolved work.');
  assert.equal(one('SELECT follow_up_state FROM cowork_sessions'),'pending');
  db.run("INSERT INTO scheduled_task_runs(id,task_id,status,started_at) VALUES('later','job','running','2099-01-01T00:00:00Z')");
  deps.perform=async()=>guidance;
  await service.wake();
  assert.equal(one('SELECT count(*) FROM twin_activity_reviews'),0);
});

test('manual flags, a later message and a replaced marker are not consumed',async t=>{
  const {db,one,hint,service,calls,deps}=await harness(t);
  hint('A routine result.','manual');
  await service.wake();
  db.run("UPDATE cowork_sessions SET follow_up_source='cerebellum'");
  db.run("UPDATE cowork_messages SET created_at=created_at+200");
  await service.wake();
  assert.equal(calls(),0);
  db.run("UPDATE cowork_messages SET created_at=created_at-200");
  deps.perform=async()=>{db.run("UPDATE cowork_sessions SET follow_up_source='ask_user'");return guidance;};
  await service.wake();
  assert.equal(one('SELECT follow_up_source FROM cowork_sessions'),'ask_user');
  assert.equal(one('SELECT count(*) FROM twin_activity_reviews'),0);
});

test('P1-10: ISO-8601 follow_up_at strings (production format) are reviewed and cleared with optimistic lock',async t=>{
  const {db,one,hint,service,calls,deps,start}=await harness(t);
  hint('A procedural lesson with ISO follow_up_at.');
  // Overwrite follow_up_at with production ISO-8601 TEXT timestamp.
  const isoStamp = new Date(start + 10).toISOString();
  db.run("UPDATE cowork_sessions SET follow_up_at=? WHERE id='s'",[isoStamp]);
  await service.wake();
  assert.equal(calls(),1,'ISO-8601 follow_up_at must be discovered and reviewed');
  assert.equal(one("SELECT follow_up_state FROM cowork_sessions WHERE id='s'"),null,'ISO-8601 follow_up_at must match optimistic lock and clear');
  assert.equal(one("SELECT follow_up_at FROM cowork_sessions WHERE id='s'"),null);

  // An expired ISO timestamp older than TTL must be skipped cleanly.
  const expiredIso = new Date(start - 30 * 86_400_000).toISOString();
  db.run("DELETE FROM twin_activity_reviews");
  db.run("UPDATE cowork_sessions SET follow_up_state='pending', follow_up_source='cerebellum', follow_up_at=? WHERE id='s'",[expiredIso]);
  db.run("UPDATE scheduled_task_runs SET started_at=?, finished_at=? WHERE id='run'",[expiredIso, expiredIso]);
  await service.wake();
  assert.equal(calls(),1,'expired ISO-8601 follow_up_at must not be reviewed');

  // Mid-review optimistic lock change on ISO string must prevent clobbering.
  const freshStart = deps.now() - 5000;
  const freshIso = new Date(freshStart + 10).toISOString();
  db.run("UPDATE cowork_sessions SET follow_up_state='pending', follow_up_source='cerebellum', follow_up_at=? WHERE id='s'",[freshIso]);
  db.run("UPDATE scheduled_task_runs SET started_at=?, finished_at=? WHERE id='run'",[new Date(freshStart).toISOString(), new Date(freshStart + 12).toISOString()]);
  db.run("UPDATE cowork_messages SET created_at=? WHERE id='m'",[freshStart + 5]);
  deps.perform = async () => {
    db.run("UPDATE cowork_sessions SET follow_up_at=? WHERE id='s'",[new Date(freshStart + 11).toISOString()]);
    return guidance;
  };
  await service.wake();
  assert.equal(one("SELECT follow_up_state FROM cowork_sessions WHERE id='s'"),'pending','optimistic lock must preserve row modified mid-review');
});
