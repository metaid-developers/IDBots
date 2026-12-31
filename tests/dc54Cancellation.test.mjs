import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createNativeSqliteDatabase } = require('../dist-electron/main/nativeSqliteDatabase.js');
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { applyStudioRuling } = require('../dist-electron/main/services/studioRuling.js');

function setup(t) {
  const db = createNativeSqliteDatabase(':memory:');
  t.after(() => db.close());
  const tasks = new LongTermTaskStore(db, () => {});
  const queue = new StudioDecisionQueueStore(db, () => {});
  const { id, subtasks: [step, other] } = tasks.createUnifiedTask({
    title: 'DC-53', subtasks: [{ title: 'Choose a rule' }, { title: 'Verify the result' }],
  }, 'twin').value;
  return { db, tasks, queue, id, step, other };
}

test('direct cancellation clears only invalid reviews, never unrelated decisions or history',t=>{
  const {tasks,queue,id,step,other}=setup(t);
  const {observeCancelledTaskReviews}=require('../dist-electron/main/studioDecisionQueueStore.js');
  const stop=observeCancelledTaskReviews(tasks,()=>queue);
  t.after(stop);
  const add=(key,overrides={})=>queue.enqueue({kind:'acceptance',twinMetabotId:1,title:key,question:key,
    longtermTaskId:id,longtermSubtaskId:step.id,dedupeKey:key,...overrides}).item.id;
  const held=add('held');
  queue.claimNextForPresentation(1,'studio');
  assert.equal(queue.getById(held).status,'presenting');
  const mirror=add('ltt_wait_owner:test',{kind:'decision',longtermSubtaskId:other.id});
  const independent=add('independent',{kind:'decision'});
  const external=add('external',{longtermTaskId:'elsewhere',longtermSubtaskId:'elsewhere'});
  const historical=add('resolved');
  queue.resolve(historical,'already answered');
  assert.ok(tasks.cancelTask(id,'owner').ok);
  assert.equal(queue.getById(held).status,'cancelled');
  assert.equal(queue.getById(mirror).status,'cancelled');
  assert.equal(queue.getById(historical).status,'resolved');
  assert.deepEqual(queue.listOpen().map(x=>x.id).sort(),[independent,external].sort());
});

test('a Studio cancellation records the actual ruling before withdrawing sibling reviews',t=>{
  const {db,tasks,queue,id,step}=setup(t);
  const {observeCancelledTaskReviews}=require('../dist-electron/main/studioDecisionQueueStore.js');
  t.after(observeCancelledTaskReviews(tasks,()=>queue));
  const add=key=>queue.enqueue({kind:'acceptance',twinMetabotId:1,title:key,question:key,
    longtermTaskId:id,longtermSubtaskId:step.id,dedupeKey:key}).item.id;
  const current=add('current'), sibling=add('sibling');
  applyStudioRuling(db,()=>{},queue,tasks,current,'Cancel the task','cancel');
  assert.equal(tasks.getTask(id).stage,'cancelled');
  assert.equal(queue.getById(current).status,'resolved');
  assert.equal(queue.getById(current).resolutionNote,'Cancel the task');
  assert.equal(queue.getById(sibling).status,'cancelled');
});
