import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { processStatus } from '../src/renderer/components/activityCenter/processList.ts';

const require = createRequire(import.meta.url);
const { createNativeSqliteDatabase } = require('../dist-electron/main/nativeSqliteDatabase.js');
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { readActivity } = require('../dist-electron/main/services/activityCenter.js');
const { decisionReplyState } = require('../dist-electron/main/services/studioDecisionReply.js');

function fixture(t) {
  const db = createNativeSqliteDatabase(':memory:');
  t.after(() => db.close());
  const queue = new StudioDecisionQueueStore(db, () => {});
  db.run(`CREATE TABLE cowork_sessions(id TEXT PRIMARY KEY, metabot_id, title, auto_origin, session_type, status, updated_at,
    hidden_from_session_list, follow_up_at, follow_up_state, follow_up_source, archived_at, last_turn_completed_at_ms, last_turn_failed_at_ms)`);
  db.run('CREATE TABLE cowork_messages(session_id,type,content,metadata,created_at,sequence)');
  db.run("INSERT INTO cowork_sessions(id,metabot_id,session_type,status) VALUES ('studio',1,'browser','running')");
  const options = [{label:'Rule two',description:'Remind once',recommended:true},{label:'Rule one'}];
  queue.enqueue({kind:'decision',twinMetabotId:1,title:'Pick a rule',question:'Which rule?',options});
  const now = Date.now();
  const item = queue.claimNextForPresentation(1,'studio',new Date(now).toISOString());
  const quote = '> Quote\n>\n> [decision:' + item.id + ']';
  const answer = quote + '\n\nRule two';
  const add = (content = answer, meta = {}, at = now + 1, type = 'user', sid = 'studio') => db.run(
    'INSERT INTO cowork_messages VALUES (?,?,?,?,?,0)',
    [sid,type,content,JSON.stringify({submissionId:'turn',submissionMode:'continue',submissionResult:'completed',...meta}),at]);
  const read = () => readActivity(db,'',true).processes.find(p => p.decisions.length);
  return {db,queue,now,options,item,quote,answer,add,read,state:() => decisionReplyState(db,item)};
}

test('DC-53: receipt and assistant acknowledgement preserve the open decision until native resolution', t => {
  const {queue,now,options,item,add,read,state} = fixture(t);
  assert.equal(state(),undefined);
  assert.deepEqual(read().decisions[0].choiceDetails,options);
  assert.equal(processStatus(read()),'waiting_owner');
  add();
  add('Understood',{turnAckReply:true,isFinal:true},now + 2,'assistant');
  assert.equal(state(),'processing');
  assert.equal(processStatus(read()),'processingReply');
  assert.equal(processStatus({...read(),decisions:[...read().decisions,{}]}),'waiting_owner');
  assert.equal(queue.listOpen(1).length,1);
  queue.resolve(item.id,'Rule two');
  assert.equal(read(),undefined);
});

test('Only the current user reply with one matching quoted decision gets feedback', t => {
  const {db,now,add,quote,answer,state} = fixture(t);
  add(answer,{},now);
  add(answer,{},now + 1,'user','elsewhere');
  assert.equal(state(),undefined);
  for (const content of [quote,quote + '\n\n ',answer.replaceAll('> ',''),answer.replace('sdq_', 'sdq_other'),
    quote + '\n> [decision:other]\n\nGo']) {
    add(content);
    assert.equal(state(),undefined);
  }
  for (const meta of [{origin:'schedule'},{sourceChannel:'orchestrator'},{isDelegationInternal:true},{submissionId:''}]) {
    add(answer,meta);
    assert.equal(state(),undefined);
  }
  add();
  db.run("UPDATE cowork_sessions SET metabot_id=2");
  assert.equal(state(),undefined);
  db.run("UPDATE cowork_sessions SET metabot_id=1,auto_origin='schedule'");
  assert.equal(state(),undefined);
  db.run("UPDATE cowork_sessions SET auto_origin=NULL");
  assert.equal(state(),'processing');
  add('Unrelated new turn');
  assert.equal(state(),undefined);
});

test('Terminal turns without a ruling keep the decision actionable, including after restart and retry', t => {
  const {db,queue,now,add,state} = fixture(t);
  add(undefined,{submissionResult:'failed'});
  assert.equal(state(),'unresolved');
  add();
  db.run("UPDATE cowork_sessions SET status='error'");
  assert.equal(state(),'unresolved');
  db.run("UPDATE cowork_sessions SET status='running', last_turn_failed_at_ms=?",[now + 2]);
  assert.equal(state(),'unresolved');
  add(undefined,{submissionMode:'steer'},now + 3);
  assert.equal(state(),'processing');
  db.run('UPDATE cowork_sessions SET last_turn_completed_at_ms=?',[now + 4]);
  assert.equal(state(),'unresolved');
  assert.equal(queue.listOpen(1).length,1);
});
