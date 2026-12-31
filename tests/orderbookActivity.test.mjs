import {test} from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { attachOrderbookActivity } = require('../dist-electron/main/services/orderbookActivity.js');
const { createNativeSqliteDatabase } = require('../dist-electron/main/nativeSqliteDatabase.js');

function ledger(t) {
  const db = createNativeSqliteDatabase(':memory:');
  t.after(()=>db.close());
  db.run('CREATE TABLE notification_events(category, type, run_id, session_id, task_id, created_at)');
  db.run('CREATE TABLE cowork_messages(session_id, sequence, type, content, metadata, created_at)');
  db.run('CREATE TABLE long_term_tasks(id, task_kind, origin_session_id)');
  db.run('CREATE TABLE long_term_subtasks(id, task_id, session_id)');
  db.run("INSERT INTO long_term_tasks VALUES ('purchase','quick','studio')");
  db.run("INSERT INTO long_term_subtasks VALUES ('step','purchase','studio')");
  function message(seq, type, content, op, toolName, input) {
    db.run('INSERT INTO cowork_messages VALUES (?,?,?,?,?,?)', ['studio',seq,type,content,JSON.stringify({toolUseId:op,toolName,toolInput:input}),1000+seq]);
  }
  message(1,'tool_use','', 'buy','orderbook_take',{pair:'MC/SPACE',amount:'1',side:'buy'});
  message(2,'tool_result','Error: orderbook_take failed: Real chain write refused: signing and broadcasting are disabled in isolated development.','buy');
  message(4,'tool_use','', 'note','task_subtask_progress',{subtaskId:'step'});
  message(5,'tool_result',JSON.stringify({id:'step',taskId:'purchase'}),'note');
  const parent = {id:'task:purchase',state:'active',at:1006,logs:[],decisions:[]};
  const map = new Map([[parent.id,parent]]);
  return {db,message,map,parent};
}

test('two uncertain drafts with one verified progress echo retain both runs, replacing the old refusal in the task', t=>{
  const {db,message,parent,map}=ledger(t);
  message(7,'user','Buy 1 MC');
  for (const [n,op,prefix] of [[8,'tradeA','a'],[11,'tradeB','b']]) {
    message(n,'tool_use','',op,'orderbook_take',{amount:'1',pair:'MC/SPACE',side:'buy'});
    message(n+1,'tool_result','Error: orderbook_take failed: Broadcast status unconfirmed for orderbook take draft "'+
      prefix.repeat(32)+'". Do not resubmit.',op);
  }
  message(15,'tool_use','','progress','task_subtask_progress',{subtaskId:'step',note:'draft aaaaaaaa…/bbbbbbbb…'});
  message(16,'tool_result',JSON.stringify({id:'step',taskId:'purchase',sessionId:'studio'}),'progress');
  db.run("INSERT INTO notification_events VALUES ('work','orderbook.unknown','tradeA','studio',NULL,1020)");
  attachOrderbookActivity(db,map,true);
  assert.equal(parent.trade.status,'unknown');
  assert.deepEqual(parent.runs.map(r=>r.id),['order:tradeB','order:tradeA','order:buy']);
  assert.equal(map.size,1);
  assert.match(parent.trade.detail,/2 次/);
  assert.doesNotMatch(parent.trade.detail,/未下单|aaaa/);
  assert.equal(db.exec('SELECT task_id FROM notification_events')[0].values[0][0],null);
  message(17,'tool_use','','other','task_subtask_progress',{subtaskId:'other'});
  const unlinked=new Map();
  attachOrderbookActivity(db,unlinked,true);
  assert.equal(unlinked.has('order:tradeB'),false);
  assert.equal(unlinked.get('order:tradeA').trade.status,'unknown');
});

test('a submit error after a new quote is not a failed broadcast or a completed transaction',t=>{
  const {db,message,parent,map}=ledger(t);
  message(7,'user','Buy 1 MC');
  message(8,'tool_use','','tradeC','orderbook_take',{amount:'1',pair:'MC/SPACE',side:'buy'});
  message(9,'tool_result','Error: orderbook_take failed: Broadcast status unconfirmed for orderbook take draft "'+
    'c'.repeat(32)+'". Submit API error (HTTP 400, API code 400). Do not resubmit.','tradeC');
  db.run("INSERT INTO notification_events VALUES ('work','orderbook.unknown','tradeC','studio','purchase',1030)");
  attachOrderbookActivity(db,map,true);
  assert.equal(parent.trade.status,'unknown');
  assert.match(parent.trade.detail,/HTTP 400/);
  assert.doesNotMatch(parent.trade.detail,/未下单|重新核价|cccccccc/);
});

test('the pre-upgrade 1 MC refusal projects to one existing task, with a unique execution and no data mutation',t=>{
  const {db,map,parent} = ledger(t);
  attachOrderbookActivity(db,map,true);
  assert.equal(map.size,1);
  assert.equal(parent.state,'waiting_external');
  assert.equal(parent.trade.status,'not_submitted');
  assert.equal(parent.trade.runId,parent.runs[0].id);
  assert.match(parent.trade.detail,/未下单/);
  assert.equal(parent.decisions.length,0);
  assert.equal(db.exec('SELECT count(*) FROM notification_events')[0].values[0][0],0);
});

test('different owner turns and stale execution identifiers never attach to the same task',t=>{
  const {db,message,map,parent}=ledger(t);
  message(3,'user','new instruction');
  db.run("INSERT INTO notification_events VALUES ('work','orderbook.verified','missing','studio','purchase',2000)");
  attachOrderbookActivity(db,map,true);
  assert.equal(parent.trade,undefined);
});
test('only the latest attempt appears in the inbox while history survives retry',t=>{
  const {db,message,map,parent}=ledger(t);
  message(6,'tool_use','','next','orderbook_take');
  db.run("INSERT INTO notification_events VALUES ('work','orderbook.unknown','next','studio','purchase',2000)");
  attachOrderbookActivity(db,map,false);
  assert.equal(parent.runs.length,2);
  assert.equal(parent.trade.status,'unknown');
  assert.match(parent.trade.detail,/before submitting/);
});
test('orders without a managed task get their own execution and never mutate another task',t=>{
  const {db,message,map,parent}=ledger(t);
  message(3,'user','different task');
  db.run("INSERT INTO notification_events VALUES ('work','orderbook.expired','buy','studio',NULL,2000)");
  attachOrderbookActivity(db,map,false);
  assert.equal(map.size,2);
  assert.equal(map.get('order:buy').runs[0].state,'cancelled');
  assert.equal(parent.trade,undefined);
});

const taskRef = 'ltt_00000000-1111-4222-a333-444444444444';
const buy = {amount:'1',pair:'MC/SPACE',side:'buy'};
const card = [
  '> 引用内容', '>', '> 选中的对话', '> 通过 Orderbook 买入 1 MC', '> [task:' + taskRef + ']',
  '> 交易结果待核实', '> 3 次提交待核实。请先核对订单和钱包记录，避免重复提交。',
  '> 请只核对已有订单和钱包记录。不要重新提交交易或发起新交易。',
].join('\n');
const reply = card + '\n\n继续尝试，购买 1MC';

function quotedLedger(t, {prompt = reply, input = buy, status = 'unknown', meta = {}} = {}) {
  const {db,message,parent} = ledger(t);
  // Isolate this synthetic Studio history from the older refusal fixture.
  db.run('DELETE FROM cowork_messages');
  db.run('ALTER TABLE notification_events ADD COLUMN metabot_id');
  db.run('CREATE TABLE cowork_sessions(id,session_type,auto_origin,metabot_id)');
  db.run("INSERT INTO cowork_sessions VALUES ('studio','browser',NULL,5)");
  db.run('UPDATE long_term_tasks SET id=?',[taskRef]);
  db.run('UPDATE long_term_subtasks SET task_id=?',[taskRef]);
  parent.id = 'task:' + taskRef;
  const map = new Map([[parent.id,parent]]);
  function attempt(seq, op, prefix, args = buy, resultStatus = 'unknown') {
    message(seq,'tool_use','',op,'orderbook_take',args);
    message(seq+1,'tool_result',resultStatus !== 'unknown' ? 'separate outcome' :
      'Error: orderbook_take failed: Broadcast status unconfirmed for orderbook take draft "' +
      prefix.repeat(32) + '". Submit API error (HTTP 400, API code 400). Do not resubmit.',op);
  }
  function event(seq, op, task, outcome = 'unknown') {
    db.run("INSERT INTO notification_events VALUES ('work',?,?,'studio',?,?,5)",['orderbook.'+outcome,op,task,1000+seq]);
  }
  message(1,'user','买入 1 MC');
  attempt(2,'first','a');
  attempt(4,'second','b');
  message(6,'tool_use','','progress','task_subtask_progress',{subtaskId:'step',note:'draft aaaaaaaa…/bbbbbbbb…'});
  message(7,'tool_result',JSON.stringify({id:'step',taskId:taskRef,sessionId:'studio'}),'progress');
  event(8,'first',null);
  message(9,'user','继续购买');
  attempt(10,'third','c');
  event(12,'third',taskRef);
  db.run("INSERT INTO cowork_messages VALUES ('studio',13,'user',?,?,1013)",[prompt,JSON.stringify({
    submissionId:'fresh',submissionMode:'continue',submissionResult:'completed',...meta,
  })]);
  attempt(14,'fourth','d',input,status);
  event(17,'fourth',null,status);
  return {db,message,parent,map,attempt,event};
}

test('a quoted Studio retry adds the fourth uncertain submission without altering stored ownership',t=>{
  const {db,map,parent} = quotedLedger(t);
  const before = db.exec('SELECT total_changes()');
  attachOrderbookActivity(db,map,true);
  assert.equal(map.size,1);
  assert.deepEqual(parent.runs.map(r=>r.id),['order:fourth','order:third','order:second','order:first']);
  assert.equal(parent.trade.runId,'order:fourth');
  assert.equal(parent.trade.status,'unknown');
  assert.match(parent.trade.detail,/4 次.*HTTP 400/);
  assert.doesNotMatch(JSON.stringify(parent),/dddddddd|继续尝试|submissionId/);
  assert.deepEqual(db.exec('SELECT total_changes()'),before);
});

test('only the latest server hint is localized, without leaking response text or resolving prior attempts', t => {
  for (const [issue, zh, expected] of [
    ['input_conflict', true, /最近一次，订单簿返回 HTTP 400 · 交易输入冲突或缺失/],
    ['draft_expired', false, /Latest attempt .*HTTP 400 · Draft expired/],
    ['private', true, /HTTP 400。请先核对/],
  ]) {
    const {db,map,parent} = quotedLedger(t);
    db.run("UPDATE cowork_messages SET content=replace(content,'). Do',? ) WHERE sequence=15",
      ['); server hint: '+issue+'; round 2. Do']);
    attachOrderbookActivity(db,map,zh);
    assert.equal(parent.trade.status,'unknown');
    assert.match(parent.trade.detail,expected);
    assert.doesNotMatch(JSON.stringify(parent), /private|server hint|round 2/);
    assert.doesNotMatch(parent.runs[1].detail, /交易输入冲突|Draft expired/);
  }
});

test('a quote does not associate unrelated, untrusted or confirmed orders',t=>{
  for (const options of [
    {prompt:card}, {prompt:card+'\n\n只核对，不要继续尝试，购买 1MC'},
    {prompt:reply.replace('继续尝试','另外下单')}, {prompt:reply.replace('1MC','2MC')},
    {prompt:reply.replace('交易结果待核实','成交已核实')},
    {prompt:reply.replace('\n\n','\n> [task:other]\n\n')}, {prompt:'正文\n\n'+reply},
    {input:{...buy,amount:'2'}}, {input:{...buy,pair:'OTHER/SPACE'}}, {input:{...buy,side:'sell'}},
    {input:{...buy,limit_price:'0.1'}}, {meta:{submissionResult:'failed'}},
    {meta:{submissionMode:'steer'}}, {meta:{sourceChannel:'idbots_cross_session'}},
    {status:'verified'}, {status:'partial'},
  ]) {
    const {db,map,parent} = quotedLedger(t,options);
    attachOrderbookActivity(db,map,true);
    assert.equal(map.get('order:fourth')?.trade.status, options.status || 'unknown', JSON.stringify(options));
    assert.equal(parent.trade.runId,'order:third');
    assert.match(parent.trade.detail,/3 次/);
  }
});

test('quoted attempts require an earlier direct, matching anchor without conflicting steps or outcomes',t=>{
  for (const conflict of [
    "UPDATE notification_events SET task_id=NULL WHERE run_id='third'",
    "UPDATE notification_events SET type='orderbook.verified' WHERE run_id='third'",
    "UPDATE notification_events SET metabot_id=9 WHERE run_id='third'",
    "UPDATE cowork_sessions SET auto_origin='schedule'",
    "UPDATE long_term_tasks SET origin_session_id='different'",
    "UPDATE cowork_messages SET content=replace(content,'dddddddd','cccccccc') WHERE sequence=15",
    "INSERT INTO cowork_messages SELECT * FROM cowork_messages WHERE sequence=15",
    "INSERT INTO cowork_messages SELECT session_id,16,type,content,metadata,1016 FROM cowork_messages WHERE sequence=6",
  ]) {
    const {db,map} = quotedLedger(t);
    db.run(conflict);
    attachOrderbookActivity(db,map,false);
    assert.ok(map.has('order:fourth'),conflict);
  }
});

const draft = 'e'.repeat(32);
function notedLedger(t, {text = '本次 draft '+draft+'。待核对。', taskId = taskRef, extra = {}} = {}) {
  const base = quotedLedger(t);
  const {db,message,attempt,event} = base;
  db.run("INSERT INTO cowork_messages VALUES ('studio',18,'user',?,?,1018)",['本轮请求', JSON.stringify({
    submissionId:'note-owner',submissionMode:'continue',submissionResult:'completed',
  })]);
  attempt(19,'fifth','e');
  db.run("UPDATE cowork_messages SET content=replace(content,'). Do',?) WHERE sequence=20",
    ['); server hint: signature; round 1. Do']);
  message(21,'tool_use','','memo','longterm_event_note',{taskId,text,...extra});
  message(22,'tool_result','Noted.','memo');
  db.run("UPDATE cowork_messages SET metadata=json_set(metadata,'$.isError',0) WHERE sequence=22");
  event(23,'fifth',null);
  db.run('CREATE TABLE long_term_events(task_id,subtask_id,kind,actor,detail)');
  db.run("INSERT INTO long_term_events VALUES (?,NULL,'note','twin',?)",[taskId,text.trim().slice(0,2000)]);
  return base;
}

test('a successful same-turn task note links only the full draft to the pending history, read-only',t=>{
  const {db,map,parent} = notedLedger(t);
  const before = db.exec('SELECT total_changes()');
  attachOrderbookActivity(db,map,true);
  assert.equal(map.size,1);
  assert.deepEqual(parent.runs.map(r=>r.id),['order:fifth','order:fourth','order:third','order:second','order:first']);
  assert.equal(parent.trade.runId,'order:fifth');
  assert.equal(parent.trade.status,'unknown');
  assert.match(parent.trade.detail,/5 次.*HTTP 400 · 签名缺失或未通过校验/);
  assert.doesNotMatch(JSON.stringify(parent),/eeeeeeee|本次 draft|note-owner/);
  assert.deepEqual(parent.decisions,[]);
  assert.deepEqual(db.exec('SELECT total_changes()'),before);
  assert.equal(db.exec("SELECT task_id FROM notification_events WHERE run_id='fifth'")[0].values[0][0],null);
});

test('a note never links an abbreviated, wrong, ambiguous or unrelated draft',t=>{
  for (const options of [
    {text:'draft '+draft.slice(0,8)}, {text:'draft '+draft+'0'}, {text:'draft '+'d'.repeat(32)},
    {text:'draft '+draft+' / draft '+'c'.repeat(32)}, {text:draft}, {extra:{subtaskId:'step'}},
    {taskId:taskRef.replace('00000000','eeeeeeee')},
  ]) {
    const {db,map,parent} = notedLedger(t,options);
    attachOrderbookActivity(db,map,true);
    assert.ok(map.has('order:fifth'),JSON.stringify(options));
    assert.equal(parent.trade.runId,'order:fourth');
  }
});

test('notes require an unambiguous success after the attempt and a matching direct task anchor',t=>{
  for (const conflict of [
    "UPDATE cowork_messages SET content='Failed to note' WHERE sequence=22",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.isError',1) WHERE sequence=22",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.error','failed') WHERE sequence=22",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.toolUseId','other') WHERE sequence=22",
    "INSERT INTO cowork_messages SELECT * FROM cowork_messages WHERE sequence IN (21,22)",
    "INSERT INTO cowork_messages SELECT * FROM cowork_messages WHERE sequence=22",
    "UPDATE cowork_messages SET sequence=23 WHERE sequence=20",
    "INSERT INTO cowork_messages SELECT session_id,20.5,type,content,metadata,1020 FROM cowork_messages WHERE sequence=18",
    "INSERT INTO cowork_messages SELECT session_id,23,type,content,metadata,1023 FROM cowork_messages WHERE sequence IN (6,7)",
    "INSERT INTO cowork_messages SELECT session_id,23,type,content,metadata,1023 FROM cowork_messages WHERE sequence=14",
    "UPDATE long_term_events SET detail='unrelated'",
    "UPDATE long_term_events SET actor='system'",
    "INSERT INTO long_term_events SELECT * FROM long_term_events",
    "DELETE FROM long_term_events",
    "UPDATE cowork_messages SET content='[task:other]' WHERE sequence=18",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.sourceChannel','other') WHERE sequence=18",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.toolInput.amount','2') WHERE sequence=19",
    "UPDATE notification_events SET metabot_id=2 WHERE run_id='fifth'",
    "UPDATE notification_events SET task_id=NULL WHERE run_id='third'",
    "UPDATE notification_events SET type='orderbook.verified' WHERE run_id='third'",
    "UPDATE notification_events SET type='orderbook.verified' WHERE run_id='fifth'",
  ]) {
    const {db,map,parent} = notedLedger(t);
    db.run(conflict);
    attachOrderbookActivity(db,map,true);
    assert.ok(map.has('order:fifth'),conflict);
    assert.ok(!parent.runs?.some(r=>r.id==='order:fifth'),conflict);
  }
});

const timeout = 'Orderbook approval timed out after 60 seconds.';
function timeoutLedger(t, text = '本次 orderbook_take(MC/SPACE buy 1) 返回 ' + timeout) {
  const base = notedLedger(t);
  const {db,message,event} = base;
  db.run("INSERT INTO cowork_messages VALUES ('studio',24,'user',?,?,1024)",['再次买入',JSON.stringify({
    submissionId:'timeout-owner',submissionMode:'continue',submissionResult:'completed',
  })]);
  message(25,'tool_use','','sixth','orderbook_take',buy);
  message(26,'tool_result','Error: orderbook_take failed: ' + timeout,'sixth');
  message(27,'tool_use','','timeout-note','longterm_event_note',{taskId:taskRef,text});
  message(28,'tool_result','Noted.','timeout-note');
  db.run("INSERT INTO long_term_events VALUES (?,NULL,'note','twin',?)",[taskRef,text]);
  event(29,'sixth',null,'expired');
  return base;
}

test('one exactly journaled approval timeout adds a cancelled run without replacing five pending submissions',t=>{
  const {db,map,parent} = timeoutLedger(t);
  const before = db.exec('SELECT total_changes()');
  attachOrderbookActivity(db,map,true);
  assert.equal(map.size,1);
  assert.deepEqual(parent.runs.map(r=>r.id),['order:sixth','order:fifth','order:fourth','order:third','order:second','order:first']);
  assert.equal(parent.runs[0].tradeStatus,'expired');
  assert.equal(parent.runs[0].state,'cancelled');
  assert.equal(parent.runs[0].detail,'交易未提交。');
  assert.equal(parent.trade.status,'unknown');
  assert.equal(parent.trade.runId,'order:fifth');
  assert.match(parent.trade.detail,/5 次提交待核实.*HTTP 400 · 签名缺失或未通过校验/);
  assert.equal(parent.state,'waiting_external');
  assert.doesNotMatch(JSON.stringify(parent),/timeout-owner|orderbook_take|eeeeeeee/);
  assert.deepEqual(db.exec('SELECT total_changes()'),before);
});

test('only the journal echo can omit the period before a localized explanation',t=>{
  const text = 'orderbook_take(MC/SPACE buy 1) Orderbook approval timed out after 60 seconds——60秒内未获批准';
  const {db,map,parent} = timeoutLedger(t,text);
  attachOrderbookActivity(db,map,true);
  assert.equal(map.size,1);
  assert.equal(parent.runs[0].tradeStatus,'expired');
  assert.match(parent.trade.detail,/5 次提交待核实/);
});

test('timeouts require the exact receipt, single task echo, owner source and direct same-Twin anchor',t=>{
  for (const conflict of [
    "UPDATE cowork_messages SET content=content||' extra' WHERE sequence=26",
    "UPDATE cowork_messages SET content=substr(content,1,length(content)-1) WHERE sequence=26",
    "INSERT INTO cowork_messages SELECT * FROM cowork_messages WHERE sequence=26",
    "INSERT INTO cowork_messages SELECT * FROM cowork_messages WHERE sequence=28",
    "UPDATE cowork_messages SET content='Failed' WHERE sequence=28",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.isError',1) WHERE sequence=28",
    "UPDATE cowork_messages SET sequence=25.5 WHERE sequence=27",
    "DELETE FROM cowork_messages WHERE sequence IN (27,28)",
    "INSERT INTO cowork_messages SELECT session_id,26.5,type,content,metadata,1026 FROM cowork_messages WHERE sequence=24",
    "INSERT INTO cowork_messages SELECT session_id,29,type,content,metadata,1029 FROM cowork_messages WHERE sequence IN (6,7)",
    "INSERT INTO cowork_messages SELECT session_id,29,type,content,metadata,1029 FROM cowork_messages WHERE sequence=14",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.sourceChannel','other') WHERE sequence=24",
    "UPDATE cowork_messages SET content='[task:other]' WHERE sequence=24",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.toolInput.amount','2') WHERE sequence=25",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.toolInput.side','sell') WHERE sequence=25",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.toolInput.pair','OTHER/SPACE') WHERE sequence=25",
    "UPDATE long_term_events SET actor='system'",
    "DELETE FROM long_term_events",
    "UPDATE notification_events SET metabot_id=8 WHERE run_id='sixth'",
    "UPDATE notification_events SET task_id=NULL WHERE run_id='third'",
    "UPDATE notification_events SET type='orderbook.verified' WHERE run_id='third'",
    "UPDATE long_term_tasks SET origin_session_id='other'",
    "UPDATE cowork_sessions SET auto_origin='schedule'",
  ]) {
    const {db,map,parent} = timeoutLedger(t);
    db.run(conflict);
    attachOrderbookActivity(db,map,false);
    assert.equal(map.get('order:sixth')?.trade.status,'expired',conflict);
    assert.ok(!parent.runs?.some(r=>r.id==='order:sixth'),conflict);
  }
  for (const text of [
    timeout, 'orderbook_take(MC/SPACE buy 1) timed out', 'other_orderbook_take(MC/SPACE buy 1) '+timeout,
    'orderbook_take(MC/SPACE buy 10) '+timeout, 'orderbook_take(MC/SPACE sell 1) '+timeout,
    'orderbook_take(MC/mBTC buy 1) '+timeout, 'orderbook_take(MC/SPACE buy 1) '+timeout+' '+draft,
    'orderbook_take(MC/SPACE buy 1) orderbook_take(MC/SPACE buy 2) '+timeout,
    'orderbook_take(MC/SPACE buy 1) '+timeout+' '+timeout.slice(0,-1),
    'orderbook_take(MC/SPACE buy 1) '+timeout.slice(0,-1)+'extra',
  ]) {
    const {db,map} = timeoutLedger(t,text);
    attachOrderbookActivity(db,map,true);
    assert.ok(map.has('order:sixth'),text);
  }
});

const mismatch = 'Orderbook draft action mismatch. No order was submitted. The owner approved this call before execution. Approval alone does not establish a fill.';
function mismatchLedger(t, text = '本次 orderbook_take(MC/SPACE buy 1) 返回 ' + mismatch) {
  const base = timeoutLedger(t);
  const {db,message,event} = base;
  db.run("INSERT INTO cowork_messages VALUES ('studio',30,'user',?,?,1030)",['请求买入',JSON.stringify({
    submissionId:'mismatch-owner',submissionMode:'continue',submissionResult:'completed',
  })]);
  message(31,'tool_use','','seventh','orderbook_take',buy);
  message(32,'tool_result','Error: orderbook_take failed: ' + mismatch,'seventh');
  message(33,'tool_use','','mismatch-note','longterm_event_note',{taskId:taskRef,text});
  message(34,'tool_result','Noted.','mismatch-note');
  db.run("INSERT INTO long_term_events VALUES (?,NULL,'note','twin',?)",[taskRef,text]);
  event(35,'seventh',null,'execution_error');
  return base;
}

test('a pre-signing action mismatch only adds a failed run alongside the timeout and five pending submissions',t=>{
  for (const zh of [true,false]) {
    const {db,map,parent} = mismatchLedger(t);
    const before = db.exec('SELECT total_changes()');
    const previous = timeoutLedger(t);
    attachOrderbookActivity(previous.db,previous.map,zh);
    attachOrderbookActivity(db,map,zh);
    assert.equal(map.size,1);
    assert.deepEqual(parent.trade,previous.parent.trade);
    assert.deepEqual(parent.runs.slice(1),previous.parent.runs);
    assert.equal(parent.runs[0].id,'order:seventh');
    assert.equal(parent.runs[0].tradeStatus,'execution_error');
    assert.equal(parent.runs[0].state,'failed');
    assert.match(parent.runs[0].detail,zh ? /草稿操作.*交易未提交/ : /draft action.*No order was submitted/);
    assert.equal(parent.state,'waiting_external');
    assert.doesNotMatch(JSON.stringify(parent),/mismatch-owner|orderbook_take|The owner approved/);
    assert.deepEqual(db.exec('SELECT total_changes()'),before);
  }
});

test('an action mismatch note cannot override a different result, event, input, source or task',t=>{
  for (const conflict of [
    "UPDATE cowork_messages SET content='Error: orderbook_take failed: Orderbook draft action mismatch.' WHERE sequence=32",
    "UPDATE cowork_messages SET content=content||' extra' WHERE sequence=32",
    "UPDATE cowork_messages SET content=(SELECT content FROM cowork_messages WHERE sequence=26) WHERE sequence=32",
    "INSERT INTO cowork_messages SELECT * FROM cowork_messages WHERE sequence=32",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.toolName','orderbook_place') WHERE sequence=31",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.toolInput.amount','2') WHERE sequence=31",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.toolInput.side','sell') WHERE sequence=31",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.toolInput.pair','OTHER/SPACE') WHERE sequence=31",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.sourceChannel','other') WHERE sequence=30",
    "UPDATE cowork_messages SET content='[task:other]' WHERE sequence=30",
    "UPDATE cowork_messages SET metadata=json_set(metadata,'$.isError',1) WHERE sequence=34",
    "INSERT INTO cowork_messages SELECT * FROM cowork_messages WHERE sequence=34",
    "UPDATE cowork_messages SET sequence=31.5 WHERE sequence=33",
    "INSERT INTO cowork_messages SELECT session_id,32.5,type,content,metadata,1032 FROM cowork_messages WHERE sequence=30",
    "DELETE FROM cowork_messages WHERE sequence IN (33,34)",
    "UPDATE long_term_events SET actor='system' WHERE detail LIKE '%action mismatch%'",
    "UPDATE notification_events SET type='orderbook.expired' WHERE run_id='seventh'",
    "UPDATE notification_events SET type='orderbook.unknown' WHERE run_id='seventh'",
    "UPDATE notification_events SET metabot_id=8 WHERE run_id='seventh'",
    "UPDATE notification_events SET task_id=NULL WHERE run_id='third'",
    "UPDATE notification_events SET type='orderbook.verified' WHERE run_id='third'",
    "UPDATE long_term_tasks SET origin_session_id='other'",
  ]) {
    const {db,map,parent} = mismatchLedger(t);
    db.run(conflict);
    attachOrderbookActivity(db,map,true);
    assert.ok(map.has('order:seventh'),conflict);
    assert.ok(!parent.runs?.some(r=>r.id==='order:seventh'),conflict);
  }
  for (const text of [
    mismatch, 'orderbook_take(MC/SPACE buy 1) Orderbook draft action mismatch.',
    'orderbook_take(MC/SPACE buy 1) '+mismatch.slice(0,-1),
    'orderbook_take(MC/SPACE buy 1) '+mismatch+' '+mismatch,
    'orderbook_take(MC/SPACE buy 1) '+mismatch+' '+timeout,
    'orderbook_take(MC/SPACE buy 2) '+mismatch,
    'orderbook_take(MC/SPACE buy 1) '+mismatch+' '+draft,
  ]) {
    const {db,map} = mismatchLedger(t,text);
    attachOrderbookActivity(db,map,false);
    assert.ok(map.has('order:seventh'),text);
  }
});
