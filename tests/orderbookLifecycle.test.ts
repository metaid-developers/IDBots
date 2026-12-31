import { USER_DATA_PATH_ENV, CHAIN_WRITES_ENABLE_ENV } from '../src/main/libs/runtimeDataPaths';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMvcOrderbookAgentTools } from '../src/main/libs/mvcOrderbookAgentTools';
import { projectOrderbookTurn, orderbookTurnCopy } from '../src/main/services/orderbookTurn';
import { orderbookHold, orderbookTask, pendingTradeCards } from '../src/main/services/orderbookLifecycle';
import { NotificationService } from '../src/main/services/notificationService';

const buy = { amount: '1', side: 'buy', pair: 'MC/SPACE' };
const quote = {
  side: 'buy', pair: {pairKey:'mc-key', symbol: 'MC', quoteSymbol:'SPACE', decimals:8, quoteDecimals:8},
  pairLabel: buy.pair, requestedAmount:'1', filledBase:'1', unfilledBase:'0',
  plan: { requestedToken:100000000, filledToken:100000000, avgPrice:'0.0223', totalSats:2230000, totalFeeSats:5575, estimatedMinerFee:55000 },
  avgPriceHuman:'0.0223', totalQuote:'0.0223', feeQuote:'0.00005575', feeSymbol:'SPACE',
  estimatedMinerFeeSats:55000, legsCount:1,
};

function harness(confirm: (info: any) => Promise<boolean>) {
  const ops = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  let writes = 0;
  buildMvcOrderbookAgentTools({
    sessionId:'studio', resolveMetabotId: () => 1,
    tool: (name,_d,_s,fn) => ops.set(name,fn),
    control: { quoteTake:async () => quote, executeMarketOrder: async () => { writes++; throw new Error('Unexpected submission'); } } as any,
    confirmAssetAction:confirm,
  });
  return { run: (action='take') => ops.get('orderbook_'+action)!(buy), writes: () => writes };
}

test('a 1 MC purchase displays a principal bound and separate fees, then expires before execution', async t => {
  t.mock.timers.enable({apis:['Date'],now:5000});
  let checked = false;
  const h = harness(async info => {
    assert.equal(info.details.totalQuote,'0.0223 SPACE');
    assert.equal(info.details.maxTotalQuote,'0.022969 SPACE');
    assert.equal(info.details.protocolFee,'0.00005575 SPACE');
    assert.match(info.details.estimatedNetworkFee,/55000 sats/);
    checked = true;
    t.mock.timers.tick(60001);
    return true;
  });
  const result = await h.run();
  assert.ok(checked);
  assert.match(result.content[0].text,/expired/);
  assert.equal(h.writes(),0);
});

test('only an actual owner approval is acknowledged on execution errors', async () => {
  const approvalTimeout = 'Orderbook approval timed out after 60 seconds.';
  const expired = harness(async () => { throw new Error(approvalTimeout); });
  const stopped = await expired.run();
  assert.equal(stopped.content[0].text, 'orderbook_take failed: ' + approvalTimeout);
  assert.equal(expired.writes(), 0);
  const authorized = harness(async () => true);
  const failed = await authorized.run();
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /^orderbook_take failed: Unexpected submission The owner approved this call before execution\./);
  assert.equal(authorized.writes(), 1);
  const refused = harness(async () => false);
  assert.doesNotMatch((await refused.run()).content[0].text, /owner approved/);
  assert.equal(refused.writes(), 0);
});

test('read-only mode rejects writes before an approval, even for a funded wallet',async () => {
  const orig = process.env[USER_DATA_PATH_ENV];
  const opt = process.env[CHAIN_WRITES_ENABLE_ENV];
  process.env[USER_DATA_PATH_ENV] = '/isolated/test-only';
  process.env[CHAIN_WRITES_ENABLE_ENV] = '0';
  try {
    let count = 0;
    const h = harness(async () => { count++; return true; });
    for (const name of ['place','take','cancel','refund']) {
      const result = await h.run(name);
      assert.equal(result.isError,true);
      assert.match(result.content[0].text,/read-only/i);
    }
    assert.equal(count + h.writes(),0);
  } finally {
    if (orig === undefined) delete process.env[USER_DATA_PATH_ENV]; else process.env[USER_DATA_PATH_ENV]=orig;
    if (opt === undefined) delete process.env[CHAIN_WRITES_ENABLE_ENV]; else process.env[CHAIN_WRITES_ENABLE_ENV]=opt;
  }
});

const messages: any[] = [
  {id:'buy',type:'user',content:'Buy one'},
  {type:'tool_use',metadata:{toolName:'orderbook_take',toolUseId:'op',toolInput:buy}},
  {type:'tool_result',content:'Error: orderbook_take failed: Real chain write refused: signing and broadcasting are disabled in isolated development.',metadata:{toolUseId:'op',isError:true}},
  {type:'tool_use',metadata:{toolName:'task_subtask_progress',toolUseId:'progress',toolInput:{subtaskId:'step'}}},
  {type:'tool_result',content:JSON.stringify({id:'step',taskId:'purchase',sessionId:'studio'}),metadata:{toolUseId:'progress'}},
  {type:'assistant',content:'Done!'},
];
const task: any = {id:'purchase',title:'Buy MC',stage:'active',taskKind:'quick',originSessionId:'studio',originMessageId:'previous',currentSubtaskId:'step',currentSubtaskStatus:'in_progress'};

test('late funding in the same Studio thread can bind a trade only by the exact step echo', () => {
  const other = {...task,id:'old',currentSubtaskId:'other'};
  assert.equal(orderbookTask(messages,[other,task],'studio')?.id,'purchase');
  assert.equal(orderbookTask(messages,[other],'studio'),undefined);
  assert.equal(orderbookTask(messages,[{...task,id:'mismatch'}],'studio'),undefined);
  assert.equal(orderbookTask([...messages,{type:'user',metadata:{interactionKind:'steer'}}],[task],'studio')?.id,'purchase');
  assert.equal(orderbookTask(messages,[task],'other'),undefined);
  assert.equal(orderbookTask([...messages,{type:'user',id:'next'}],[task],'studio'),undefined);
  assert.equal(orderbookTask([...messages,messages[1]],[task],'studio'),undefined);
  assert.equal(orderbookTask(messages,[{...other,originMessageId:'buy'},task],'studio'),undefined);
  const cards = pendingTradeCards([task,other],'purchase','zh');
  assert.equal(cards[0].managedState,'waiting_owner');
  assert.equal(cards[1],other);
  assert.equal(task.currentSubtaskStatus,'in_progress');
});

test('the failed purchase produces one task-linked non-success event, never a completed session', () => {
  const turn = projectOrderbookTurn(messages)!;
  assert.equal(turn.status,'not_submitted');
  assert.match(orderbookHold(turn,'zh')!,/未提交/);
  const events = new Map();
  const service = new NotificationService({record: (e: any) => {
    if (events.has(e.eventId)) return false;
    events.set(e.eventId,e);
    return true;
  }} as any,()=>{});
  const event = {sessionId:'studio',metabotId:1,taskId:task.id,attemptId:turn.toolUseId,
    status:turn.status,...orderbookTurnCopy(turn,'zh')};
  assert.equal(service.recordOrderbookOutcome(event),true);
  assert.equal(service.recordOrderbookOutcome(event),false);
  const [item] = events.values();
  assert.equal(item.type,'orderbook.not_submitted');
  assert.deepEqual(item.target,{kind:'task',taskId:task.id});
  assert.doesNotMatch(item.title+item.body,/完成|欢迎|0\.0223/);
  assert.equal(orderbookHold({...turn,status:'verified'},'zh'),null);
  assert.match(orderbookHold({...turn,status:'unknown'},'zh')!,/避免重复/);
});
