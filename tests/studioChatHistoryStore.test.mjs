import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { readStudioChatHistory } = require('../dist-electron/main/services/studioChatHistory.js');

function setup(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(`CREATE TABLE cowork_sessions (
      id TEXT PRIMARY KEY, metabot_id INTEGER, session_type TEXT, assistant_mode INTEGER,
      auto_origin TEXT, hidden_from_session_list INTEGER, archived_at INTEGER);
    CREATE TABLE cowork_messages (
      id TEXT PRIMARY KEY, session_id TEXT, type TEXT, created_at INTEGER,
      content TEXT, metadata TEXT, sequence INTEGER);
    CREATE INDEX transcript ON cowork_messages(session_id, created_at, sequence);
    INSERT INTO cowork_sessions VALUES
      ('current',1,'browser',1,NULL,0,NULL),
      ('legacy',1,'browser',NULL,NULL,0,NULL),
      ('foreign',2,'browser',1,NULL,0,NULL),
      ('orphan',NULL,'browser',1,NULL,0,NULL),
      ('direct',1,'standard',1,NULL,0,NULL),
      ('auto',1,'browser',1,'orchestration',0,NULL),
      ('hidden',1,'browser',1,NULL,1,NULL),
      ('unattended',1,'browser',0,NULL,0,NULL),
      ('archived',1,'browser',1,NULL,0,123);`);
  const insert = sql.prepare('INSERT INTO cowork_messages VALUES (?,?,?,?,?,?,?)');
  const add = (id, time, { session = 'current', type = 'user', body = id, meta = null, sequence = 1 } = {}) =>
    insert.run(id, session, type, time, body, typeof meta === 'string' ? meta : meta && JSON.stringify(meta), sequence);
  const db = {
    exec(statement, args) {
      const result = sql.prepare(statement).all(...args);
      return result.length ? [{ values: result.map(Object.values), columns: Object.keys(result[0]) }] : [];
    },
  };
  const query = params => readStudioChatHistory(db, { metabotId: 1, ...params });
  return { add, query, sql };
}

const ids = page => page.messages.map(m => m.id);

test('Studio history is read-only and only reads owner browser messages of the selected Bot', t => {
  const { add, query, sql } = setup(t);
  const sessions = ['legacy','current','foreign','orphan','direct','auto','hidden','unattended','archived'];
  for (const [index, session] of sessions.entries()) add(session, index + 1, { session });
  sql.exec('PRAGMA query_only=ON');
  assert.deepEqual(ids(query()), ['current', 'legacy']);
  assert.deepEqual(ids(query({metabotId:2})), ['foreign']);
  assert.deepEqual(ids(query({metabotId:3})), []);
  for (const id of sessions.slice(2)) {
    for (const mode of ['before','after','around']) {
      assert.throws(() => query({[mode]:id}), /unavailable/);
    }
  }
});

test('Studio history skips private turns, internal events, progress and generated quote metadata', t => {
  const { add, query } = setup(t);
  const at = new Date(2026, 11, 28, 9).getTime();
  const hidden = [
    {type:'system'}, {type:'tool_use'}, {type:'tool_result'}, {meta:{isDelegationInternal:true}},
    {meta:{sourceChannel:'idbots_cross_session'}}, {meta:'broken'},
    {meta:{origin:'studio_supervision'}}, {meta:{origin:'studio_briefing'}}, {meta:{origin:'heartbeat'}},
    {type:'assistant',meta:{origin:'daily_report'}}, {type:'assistant',meta:{isThinking:true}},
    {type:'assistant',meta:{turnAckReply:true}}, {type:'assistant',meta:{isStreaming:true}},
    {type:'assistant',meta:{narration:true}}, {type:'assistant',meta:{waitingReassurance:true}},
    {body:'来自 Iris 的信息：<cross_session_message>hidden</cross_session_message>'},
    {body:'[ORCH-NOTIFY] hidden'}, {body:'<twin_delegation>hidden</twin_delegation>'},
    {body:'<studio_proactive_briefing>hidden</studio_proactive_briefing>'},
  ];
  hidden.forEach((opts,i) => add('hidden'+i, at, opts));
  assert.throws(() => query({around:'hidden1'}), /unavailable/);
  add('real', at + 86400000, {body:'> 任务\n> [task:hidden-id]\n> [decision:hidden-card]\n> 详情\n\n确认验收'});
  add('quote', at + 86400001, {body:'> #3 助手消息：\n> hidden excerpt\n\n谢谢'});
  add('hand', at + 86400002, {body:'> My own note\n\nAnother paragraph'});
  add('report', at + 86400003, {type:'assistant',body:'[报告](file:///hidden-file.html)',meta:{trace:'hidden'}});
  const page = query({month:'2026-12'});
  assert.deepEqual(page.messages.map(m => m.content), ['报告','> My own note\n\nAnother paragraph','谢谢','确认验收']);
  assert.deepEqual(page.activeDays, ['2026-12-29']);
  assert.deepEqual(Object.keys(page.messages[0]).sort(), ['content','id','sessionId','timestamp','type']);
  assert.deepEqual(query({keyword:'hidden',month:'2026-12'}), {
    messages:[], hasOlder:false, hasNewer:false, activeDays:[],
  });
});

test('Studio history uses local message dates and combines literal keyword, sender and date filters', t => {
  const { add, query } = setup(t);
  const start = new Date(2026, 11, 29).getTime();
  add('m1',start-1,{session:'legacy',body:'DC-62 100%_Ready'});
  add('m2',start,{body:'DC-62 100XXReady'});
  add('m3',start+1,{type:'assistant',body:'DC-62 100%_ready'});
  add('m4',new Date(2026,11,30).getTime(),{body:'DC-62 100%_READY'});
  add('m5',new Date(2027,0,1).getTime(),{body:'DC-62 100%_ready'});
  const params = {month:'2026-12',keyword:' 100%_ready '};
  const page = query({...params,day:'2026-12-29'});
  assert.deepEqual(ids(page), ['m3']);
  assert.deepEqual(page.activeDays, ['2026-12-28','2026-12-29','2026-12-30']);
  assert.deepEqual(ids(query({day:'2026-12-29'})), ['m3','m2']);
  const owner = query({...params,sender:'user'});
  assert.deepEqual(owner.activeDays, ['2026-12-28','2026-12-30']);
  assert.deepEqual(ids(owner), ['m5','m4','m1']);
  assert.deepEqual(ids(query({...params,sender:'assistant'})), ['m3']);
  assert.deepEqual(ids(query({keyword:"' OR 1=1 --"})), []);
});

test('Studio history paginates both ways across transcripts and includes the exact context anchor', t => {
  const { add, query } = setup(t);
  for (let i=0; i<8; i++) add('m'+i,100,{session:i%2?'legacy':'current',sequence:Math.floor(i/2)});
  const latest = query({limit:3});
  assert.deepEqual(ids(latest), ['m7','m6','m5']);
  assert.equal(latest.hasNewer,false);
  assert.equal(latest.hasOlder,true);
  add('new',101);
  assert.deepEqual(ids(query({before:'m5',limit:3})), ['m4','m3','m2']);
  assert.deepEqual(ids(query({after:'m2',limit:3})), ['m5','m4','m3']);
  const around = query({around:'m3',limit:5});
  assert.deepEqual(ids(around), ['m5','m4','m3','m2','m1']);
  assert.equal(around.hasOlder,true);
  assert.equal(around.hasNewer,true);
  const first = query({around:'m0',limit:4});
  assert.deepEqual(ids(first), ['m3','m2','m1','m0']);
  assert.equal(first.hasOlder,false);
  const last = query({around:'new',limit:4});
  assert.deepEqual(ids(last), ['new','m7','m6','m5']);
  assert.equal(last.hasNewer,false);
  assert.deepEqual(ids(query({around:'m3',limit:1})), ['m3']);
});

test('Studio history looks beyond a whole chunk of nonmatching chat and calendar days', t => {
  const { add, query } = setup(t);
  const start = new Date(2026,11,29).getTime();
  add('first',start-1,{body:'A match'});
  for(let i=0;i<187;i++) add('noise'+i,start+i,{body:'no'});
  for(let i=0;i<138;i++) add('private'+i,start+i,{type:'assistant',body:'match',meta:{isThinking:true}});
  add('last',start+200,{body:'A match'});
  const page = query({keyword:'match',month:'2026-12'});
  assert.deepEqual(ids(page), ['last','first']);
  assert.deepEqual(page.activeDays,['2026-12-28','2026-12-29']);
  assert.equal(query({limit:500}).messages.length,100);
  assert.equal(query({before:'first'}).hasOlder,false);
  assert.equal(query({after:'last'}).hasNewer,false);
});

test('Studio day ranges follow civil midnight across both DST changes', t => {
  const { add, query } = setup(t);
  for (const [month, day, key] of [[2,8,'2026-03-08'], [10,1,'2026-11-01']]) {
    const start = new Date(2026,month,day).getTime();
    const end = new Date(2026,month,day+1).getTime();
    add(key+'-before',start-1);
    add(key+'-first',start);
    add(key+'-last',end-1);
    add(key+'-next',end);
    assert.deepEqual(ids(query({day:key})), [key+'-last',key+'-first']);
  }
});

test('Studio history rejects invalid scopes, cursor combinations and impossible local dates', t => {
  const { query } = setup(t);
  for (const params of [{metabotId:0},{metabotId:'1'},{sender:'tool_use'},{limit:-1},{before:'a',after:'b'},
    {month:'2026-13'},{day:'2026-02-29'},{day:'2026-2-1'},{keyword:'a'.repeat(513)}]) {
    assert.throws(() => query(params));
  }
});

test('history indexes the caption of a card without payload or action data and retains normal code', t => {
  const { add, query } = setup(t);
  const token = { symbol:'DEMO',chain:'mvc',standard:'native',assetKey:'native:mvc',priceMain:'1',botBalanceText:'unlisted-payload' };
  const fence = '\x60\x60\x60';
  add('card', 10, { type:'assistant', body:'Sample\n'+fence+'token-card\n'+JSON.stringify(token)+'\n'+fence });
  add('plain', 11, { type:'assistant', body:fence+'ts\nconst demo = 1;\n'+fence });
  add('pay', 12, { type:'assistant', body:fence+'pay-card\n{"id":"unlisted-payload"}\n'+fence });
  assert.deepEqual(ids(query({keyword:'price snapshot'})), ['card']);
  assert.deepEqual(ids(query({keyword:'unlisted-payload'})), []);
  assert.deepEqual(ids(query({keyword:'const demo'})), ['plain']);
  assert.deepEqual(query().messages.map(m => m.content), ['[Interactive card]',fence+'ts\nconst demo = 1;\n'+fence,'Sample\n\n[DEMO price snapshot]']);
});

test('the private Studio history channel is explicitly unavailable over the gateway', () => {
  const { lookupInvokeChannelWithSource } = require('../dist-electron/main/gateway/allowlist.js');
  const rule = lookupInvokeChannelWithSource('cowork:studio:getChatHistory');
  assert.notEqual(rule.matched, 'default');
  assert.equal(rule.entry.tier, 'N');
});
