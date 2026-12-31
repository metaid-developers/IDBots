import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createSqliteStore } from './memoryTestUtils.mjs';

const require = createRequire(import.meta.url);
const { ScheduledTaskStore } = require('../dist-electron/main/scheduledTaskStore.js');
const { AUTONOMOUS_SCHEDULE_LIMIT } = require('../dist-electron/main/services/autonomousSchedule.js');
const { readActivity } = require('../dist-electron/main/services/activityCenter.js');

async function fixture(t) {
  const { db, cleanup } = await createSqliteStore();
  t.after(cleanup);
  const store = new ScheduledTaskStore(db, () => {});
  const put = (values = {}) => store.createTask({
    name:'Daily', description:'', enabled:true, schedule:{type:'interval', intervalMs:3600000},
    prompt:'Gather\nnotes', workingDirectory:'/tmp', systemPrompt:'', executionMode:'local',
    metabotId:2, expiresAt:null, notifyPlatforms:[], origin:'agent', originContext:'surf',
    originSessionId:'surf-1', exitCondition:'Finish',maxFires:3, ...values,
  });
  return { db, store, put };
}

test('duplicate detection follows execution intent across surf sessions without claiming unrelated rules', async t => {
  const {store,put} = await fixture(t);
  const first = put();
  assert.throws(() => put({name:'New name',prompt:' Gather\r\nnotes ',originSessionId:'surf-2'}),
    e => e.message.includes(first.id) && !e.message.includes('Gather'));
  assert.equal(store.listTasks().length,1);
  assert.equal(store.getTask(first.id).originSessionId,'surf-1');
  for (const delta of [{metabotId:3}, {prompt:'gather\nnotes'}, {workingDirectory:'/tmp/b'},
    {targetSessionId:'s2'}, {schedule:{type:'interval',intervalMs:30000}}, {exitCondition:'Different'},
    {maxFires:1}, {originContext:'dream-practice'}]) assert.ok(put(delta).id);
});

test('backlog is per bot, shared between nights and sources, excludes human and unidentified work', async t => {
  const {store,put} = await fixture(t);
  const tasks = Array.from({length:AUTONOMOUS_SCHEDULE_LIMIT},(_,i) =>
    put({prompt:'task-'+i,originContext:i%2 ? 'dream-practice' : 'surf',originSessionId:'night-'+i}));
  assert.equal(store.hasAutonomousCapacity(2),false);
  assert.throws(() => put(),/outstanding autonomous rules/);
  for (const control of [{metabotId:3},{origin:'human'}, {originContext:null},
    {originContext:'studio'}, {originContext:'cowork'}, {originContext:'chat'}]) assert.ok(put(control).id);
  store.updateTask(tasks[0].id,{enabled:false});
  assert.equal(store.hasAutonomousCapacity(2),true);
  assert.ok(put().id);
  assert.equal(store.getTask(tasks[0].id).enabled,false);
  assert.equal(store.listTasks().length,tasks.length+7);
  assert.throws(() => store.toggleTask(tasks[0].id,true),/outstanding autonomous rules/);
  assert.equal(store.getTask(tasks[0].id).enabled,false);
  assert.equal(store.toggleTask(tasks[0].id,true,'human').task.enabled,true);
  assert.equal(store.updateTask(tasks[0].id,{name:'Rename'}).enabled,true);
  assert.equal(store.toggleTask(tasks[0].id,false).task.enabled,false);
  const other = put({metabotId:4, prompt:'separate'});
  assert.throws(() => store.updateTask(other.id,{metabotId:2}),/outstanding autonomous rules/);
  assert.equal(store.getTask(other.id).metabotId,4);
});

test('running, expired, exhausted and ended rules use the same lifecycle in storage and the task window', async t => {
  const {store,db,put} = await fixture(t);
  for (const name of ['CoworkStore','StudioDecisionQueueStore','OrchestrationStore','LongTermTaskStore','ProactiveFollowUpStore']) {
    const mod = name[0].toLowerCase()+name.slice(1);
    const Store = require('../dist-electron/main/'+mod+'.js')[name];
    new Store(db, () => {}, {deferHeavyStartupMaintenance:true});
  }
  const exp = put({expiresAt:'2000-01-01'});
  const later = put({schedule:{type:'at',datetime:'2099-01-03T12:00:00Z'},expiresAt:'2099-01-03'});
  const exhausted = put({maxFires:1});
  store.markTaskCompleted(exhausted.id,true,50,null,exhausted.schedule);
  const once = put({schedule:{type:'at', datetime:new Date(Date.now()+60000).toISOString()}});
  db.run('UPDATE scheduled_tasks SET next_run_at_ms=NULL,fire_count=1 WHERE id=?',[once.id]);
  const inFlight = put();
  store.markTaskRunning(inFlight.id,Date.now());
  store.updateTask(inFlight.id,{enabled:false});
  assert.throws(() => put(),/already scheduled/);
  const projections = readActivity(db,process.cwd(),true).processes;
  for (const rule of [exp,later,exhausted,once,inFlight]) {
    const p = projections.find(item => item.id === 'schedule:'+rule.id);
    assert.equal(p.schedule.live,rule===inFlight);
    assert.equal(p.schedule.botId,2);
    assert.equal(p.state,rule===inFlight ? 'running':'stopped');
    assert.equal(p.next,0);
  }
  store.markTaskCompleted(inFlight.id,true,10,null,inFlight.schedule);
  assert.ok(put().id);
});

test('a live autonomous run cannot recursively create via the ordinary chat tool', async t => {
  const {store,put} = await fixture(t);
  const rule = put();
  store.markTaskRunning(rule.id,Date.now());
  const run = store.createRun(rule.id,'scheduled');
  store.bindRunSession(run.id,rule.id,'dedicated');
  const child = {originContext:'cowork',originSessionId:'dedicated',metabotId:3};
  assert.throws(() => put(child),/cannot spawn/);
  assert.ok(put({...child,origin:'human'}).id);
  store.releaseStuckRunningTask(rule.id);
  assert.ok(put(child).id);
  store.markTaskRunning(rule.id,Date.now());
  store.createRun(rule.id,'manual');
  assert.ok(put(child).id);
  const requested = put({targetSessionId:'user-chat'});
  store.markTaskRunning(requested.id,Date.now());
  const injection = store.createRun(requested.id,'scheduled');
  store.bindRunSession(injection.id,requested.id,'user-chat');
  assert.ok(put({...child,originSessionId:'user-chat'}).id);
});
