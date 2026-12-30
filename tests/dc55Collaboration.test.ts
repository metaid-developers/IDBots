import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createNativeSqliteDatabase } from '../src/main/nativeSqliteDatabase';
import { LongTermTaskStore } from '../src/main/longTermTaskStore';
import { StudioDecisionQueueStore } from '../src/main/studioDecisionQueueStore';
import { OrchestrationStore } from '../src/main/orchestrationStore';
import { ProactiveFollowUpStore } from '../src/main/proactiveFollowUpStore';
import { activityDecisionCount, readActivity } from '../src/main/services/activityCenter';
import { attachCollaborations, collaborationMirrors, collaborationOwnerCount } from '../src/main/services/activityCollaborations';

function fixture(t: TestContext) {
  const db = createNativeSqliteDatabase(':memory:')!;
  t.after(() => db.close());
  new LongTermTaskStore(db, () => {});
  new StudioDecisionQueueStore(db, () => {});
  new OrchestrationStore(db, () => {});
  new ProactiveFollowUpStore(db, () => {});
  db.run(`
    CREATE TABLE kv(key,value);
    CREATE TABLE cowork_sessions(id,title,auto_origin,session_type,status,metabot_id,updated_at,hidden_from_session_list,last_turn_failed_at_ms);
    CREATE TABLE metabots(id INTEGER PRIMARY KEY,name,globalmetaid,metabot_type);
    INSERT INTO metabots VALUES (1,'Atlas','a','twin'),(2,'Nova','b','worker'),(3,'Echo','c','worker');
    CREATE TABLE group_tasks(id INTEGER PRIMARY KEY,title,status,chair_metabot_id,orchestration_task_id,group_id,
      mode DEFAULT 'task',archived_at,display_name,goal,created_at,updated_at,dispatch_paused_at);
    CREATE TABLE group_task_members(task_id,metabot_id,globalmetaid,removed_at);
    CREATE TABLE group_task_checkpoints(id INTEGER PRIMARY KEY, task_id,status,topic,created_at);
    CREATE TABLE group_task_status_events(id INTEGER PRIMARY KEY, task_id,from_status,to_status,actor_kind,actor_name,created_at);
    CREATE TABLE openteam_memberships(id INTEGER PRIMARY KEY,metabot_id,group_id,status,task_status,task_status_updated_at,
      group_mode DEFAULT 'task',task_title DEFAULT 'Copy',inviter_globalmetaid DEFAULT 'origin',globalmetaid);
    CREATE TABLE metatask_task_projections(root_pin_id PRIMARY KEY, projection_json);
  `);
  const read = () => {
    const { processes } = readActivity(db, '', false);
    assert.equal(processes.reduce((n,p) => n + p.decisions.length + Number(!!p.blocker),0), activityDecisionCount(db));
    return new Map(processes.map(p => [p.id,p]));
  };
  return {db,read};
}

test('one host record per group, with orchestration, timeline and aliases but no synthetic session', t => {
  const {db,read} = fixture(t);
  db.run(`
    INSERT INTO group_tasks(id,title,status,chair_metabot_id,orchestration_task_id,group_id) VALUES
      (1,'Copy','review',1,'bridge','one'),(2,'Copy','executing',1,null,'two'),
      (3,'Chat','review',1,null,'three'),(4,'Hidden','review',1,null,'four');
    UPDATE group_tasks SET mode='chat' WHERE id=3;
    UPDATE group_tasks SET archived_at=8 WHERE id=4;
    UPDATE group_tasks SET dispatch_paused_at=100 WHERE id=2;
    INSERT INTO group_task_members VALUES (1,2,'b',null),(1,null,'remote',null),(2,null,'old',3);
    INSERT INTO orchestration_tasks(id,owner_intent,twin_metabot_id,source_session_id,owner_global_meta_id,status,created_at,updated_at)
      VALUES ('bridge','Copy',1,'group-task:1','xyz','completed',30,50);
    INSERT INTO group_task_status_events VALUES (10,1,'executing','review','chair','Atlas','2026-12-20 14:50:00');
  `);
  const rows = read();
  assert.equal(rows.size,2);
  const one = rows.get('group:1')!;
  assert.deepEqual(one.sessions,[]);
  assert.deepEqual(one.aliases,['orchestration:bridge']);
  assert.equal(one.state,'review');
  assert.equal(one.logs.at(-1)?.at,Date.parse('2026-12-20T14:50:00Z'));
  assert.equal(one.collaboration?.source,'openTeam');
  assert.equal(one.collaboration?.coordinatorMetaId,'a');
  assert.deepEqual(one.collaboration?.localBots,['Atlas','Nova']);
  assert.deepEqual(one.decisions[0].collaboration?.target,{ kind:'group', id:1 });
  assert.equal(one.decisions[0].id,'group:1:review:10');
  assert.equal(rows.get('group:2')?.collaboration?.source,'local');
  assert.equal(rows.get('group:2')?.state,'paused');
});

test('host gates and passive reminders never duplicate a Studio ruling or hide unrelated failures', t => {
  const {db,read} = fixture(t);
  db.run(`
    INSERT INTO group_tasks(id,title,status,chair_metabot_id,orchestration_task_id) VALUES (1,'Copy','executing',1,'bridge');
    INSERT INTO group_task_checkpoints VALUES (4,1,'open','Choose a version',23);
    INSERT INTO orchestration_tasks(id,owner_intent,twin_metabot_id,owner_global_meta_id,status,created_at,updated_at)
      VALUES ('bridge','Copy',1,'xyz','running',1,3);
  `);
  for (const marker of ['gt_checkpoint:1:4','gt_report_fail:1:4','gt_report_fail:1:53','gt_failed:1','gt_checkpoint:2:4']) {
    db.run(`INSERT INTO proactive_follow_ups(id,canonical_key,twin_metabot_id,tier,source_domain,title,created_at,updated_at,source_marker)
      VALUES (?,'group_task:1',1,'light_decision','group_task','copy',1,2,?)`,[marker,marker]);
  }
  assert.deepEqual([...collaborationMirrors(db)].sort(),['gt_checkpoint:1:4','gt_report_fail:1:4']);
  assert.equal(read().get('group:1')?.decisions[0].question,'Choose a version');
  assert.equal(activityDecisionCount(db),4);
  db.run(`INSERT INTO studio_decision_queue(id,dedupe_key,twin_metabot_id,orchestration_task_id,title,created_at,updated_at)
    VALUES ('q','d',1,'bridge','Existing decision',1,3)`);
  assert.equal(collaborationOwnerCount(db),0);
  assert.deepEqual(read().get('group:1')?.decisions.map(r => r.id),['decision:q']);
  assert.equal(activityDecisionCount(db),4);
  db.run("UPDATE group_task_checkpoints SET status='resolved'; UPDATE studio_decision_queue SET status='resolved'");
  assert.deepEqual(read().get('group:1')?.decisions,[]);
  assert.equal(activityDecisionCount(db),3);
  db.run("UPDATE group_tasks SET status='review'; UPDATE proactive_follow_ups SET source_marker='gt_review:1' WHERE id='gt_failed:1'");
  assert.equal(read().get('group:1')?.decisions[0].id,'group:1:review:current');
  assert.equal(activityDecisionCount(db),3);
  db.run("UPDATE group_tasks SET status='done'");
  assert.deepEqual(read().get('group:1')?.decisions,[]);
  assert.equal(activityDecisionCount(db),2);
});

test('several guest seats show one host-controlled status. Leaving never means accepting a team delivery', t => {
  const {db,read} = fixture(t);
  db.run(`
    INSERT INTO openteam_memberships(id,metabot_id,group_id,status,task_status,task_status_updated_at) VALUES
      (1,3,'External','active','executing',1),(2,2,'External','active','review',2),
      (3,2,'Different','active',null,0),(4,1,'Different','left','done',5),
      (5,1,'Chat','active','executing',5),(6,1,'','active','review',5);
    UPDATE openteam_memberships SET group_mode='chat' WHERE id=5;
    UPDATE openteam_memberships SET globalmetaid='replaced' WHERE id=3;
  `);
  const rows = read();
  assert.equal(rows.size,2);
  const guest = rows.get('openteam:External')!;
  assert.equal(guest.state,'review');
  assert.deepEqual(guest.decisions,[]);
  assert.equal(guest.collaboration?.role,'participant');
  assert.equal(guest.collaboration?.coordinatorMetaId,'origin');
  assert.deepEqual(guest.collaboration?.localBots,['Nova','Echo']);
  assert.deepEqual(guest.collaboration?.target,{kind:'membership',id:2});
  assert.equal(rows.get('openteam:Different')?.state,'waiting_external');
  assert.deepEqual(rows.get('openteam:Different')?.collaboration?.localBots,['Bot #2']);
  db.run("UPDATE openteam_memberships SET status='left' WHERE group_id='External'");
  assert.equal(read().get('openteam:External')?.state,'stopped');
  assert.equal(activityDecisionCount(db),0);
});

test('MetaTask projection requires a local publisher or an actual contribution, not a public or malformed record', t => {
  const {db,read} = fixture(t);
  for (const [root,publisher,participants] of [
    ['public','unknown',[{metaId:'a',effectiveClaims:0},{metaId:'outsider',submissions:1}]],
    ['owner','a',[]], ['guest','unknown',[{metaId:'c',reviewVotes:2}]],
    ['forged','unknown',[{metaId:'a',submissions:'2'}]],
  ]) db.run('INSERT INTO metatask_task_projections VALUES (?,?)', [root,JSON.stringify({
    rootPinId:root,title:'Test',publisher,participants,lastActivityMs:22,taskComplete:root==='owner',
  })]);
  db.run("INSERT INTO metatask_task_projections VALUES ('corrupt','{');");
  const rows = read();
  assert.equal(rows.size,2);
  assert.equal(rows.get('metatask:owner')?.state,'done');
  assert.equal(rows.get('metatask:owner')?.collaboration?.role,'host');
  assert.equal(rows.get('metatask:guest')?.collaboration?.role,'participant');
  assert.deepEqual(rows.get('metatask:guest')?.collaboration?.target,{kind:'metaTask',id:'guest'});
  assert.deepEqual(rows.get('metatask:guest')?.collaboration?.localBots,['Echo']);
  assert.equal(activityDecisionCount(db),0);
});

test('a revision can use several channels while all execution references lead to the same task family', t => {
  const {db,read} = fixture(t);
  db.run(`
    INSERT INTO long_term_tasks(id,title,goal,stage,origin_message_id,created_at,updated_at,parent_task_id)
      VALUES ('p','Parent','Publish','done','request',1,2,null),('c','Child','Revise','done','reply',2,4,'p');
    INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,metatask_root,created_at,updated_at)
      VALUES ('s','c',1,'Publish','accepted','pin',2,3);
    INSERT INTO metatask_task_projections VALUES ('pin','{"rootPinId":"pin","publisher":"a","participants":[],"taskComplete":false}');
    INSERT INTO group_tasks(id,title,status,chair_metabot_id,orchestration_task_id) VALUES (1,'Copy','review',1,'o');
    INSERT INTO orchestration_tasks(id,owner_intent,twin_metabot_id,owner_global_meta_id,status,created_at,updated_at,longterm_task_id)
      VALUES ('o','Copy',1,'a','completed',1,2,'c');
  `);
  const rows = read();
  assert.equal(rows.size,1);
  const parent = rows.get('task:p')!;
  assert.equal(parent.state,'reconciling');
  assert.deepEqual(parent.collaborations?.map(c => c.target.kind),['group','metaTask']);
  assert.deepEqual(parent.aliases?.sort(),['group:1','metatask:pin','orchestration:o','task:c']);
  assert.deepEqual(parent.decisions[0].collaboration?.target,{kind:'group',id:1});
  db.run("UPDATE group_tasks SET status='done'");
  assert.equal(read().get('task:p')?.state,'done');
});

test('legacy partial ledgers remain read-only and do not invent intent or ownership', t => {
  const db = createNativeSqliteDatabase(':memory:')!;
  t.after(() => db.close());
  db.run(`CREATE TABLE group_tasks(id, source_session_id);
    INSERT INTO group_tasks VALUES(24,'a');
    CREATE TABLE openteam_memberships(id, group_id);
    CREATE TABLE metatask_task_projections(root_pin_id);
    PRAGMA query_only=ON;`);
  const processes = new Map();
  attachCollaborations(db,processes);
  assert.equal(processes.size,0);
  assert.equal(collaborationOwnerCount(db),0);
  assert.equal(collaborationMirrors(db).size,0);
});
