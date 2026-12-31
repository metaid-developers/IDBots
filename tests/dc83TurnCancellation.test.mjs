import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
const require = Module.createRequire(import.meta.url);

test('DC-83: the two auxiliary turns accept cancellation quietly but keep real failures visible',async t=>{
  const load = Module._load;
  const originalError = console.error;
  const originalInfo = console.info;
  let respond, attempts=0;
  const errors=[], info=[];
  t.after(()=>{Module._load=load;console.error=originalError;console.info=originalInfo;});
  Module._load = function(request,...rest) {
    if (request==='electron') return {app:{getAppPath:()=>process.cwd(),getPath:()=>process.cwd(),isPackaged:false},
      BrowserWindow:{getAllWindows:()=>[]},session:{}};
    if (request.endsWith('/claudeSettings')) return {
      resolveApiConfigForModel:()=>({config:{baseURL:'https://local.invalid/v1',model:'test',apiType:'openai'}}),
      resolveSystemRescueBrain:()=>null,
    };
    if (request.endsWith('/llmFetch')) return {fetchLlmPost:async(...args)=>{attempts++;return respond(args.at(-1));}};
    return load.call(this,request,...rest);
  };
  const {generateTurnAckReply,generateTurnStatusGoal}=require('../dist-electron/main/libs/coworkUtil.js');
  const {callerCancelledCompletion,chatCompletionWithTools}=require('../dist-electron/main/services/cognitiveChatCompletion.js');
  Module._load=load;
  console.error=(...words)=>errors.push(words.join(' '));
  console.info=(...words)=>info.push(words.join(' '));
  for(const generate of [generateTurnAckReply,generateTurnStatusGoal]){
    const ctrl=new AbortController();
    respond=signal=>{ctrl.abort();throw signal.reason;};
    assert.equal(await generate('Check the local draft',null,ctrl.signal),'');
    assert.equal(callerCancelledCompletion(ctrl.signal,new Error('quota exceeded')),false);
    assert.equal(callerCancelledCompletion(ctrl.signal,new DOMException('stalled','TimeoutError')),false);
    assert.equal(callerCancelledCompletion(undefined,ctrl.signal.reason),false);
  }
  assert.deepEqual(errors,[]);
  assert.equal(attempts,2);
  assert.equal(info.filter(s=>s.includes('cancelled by caller')).length,2);
  const ctrl=new AbortController();
  respond=signal=>{ctrl.abort();throw signal.reason;};
  await assert.rejects(chatCompletionWithTools([],{signal:ctrl.signal}),{name:'AbortError'});
  assert.deepEqual(errors,[]);
  const signal=new AbortController().signal;
  respond=()=>{throw new DOMException('provider stopped','AbortError');};
  assert.equal(await generateTurnAckReply('Review',null,signal),'');
  assert.ok(errors.some(x=>x.includes('chatCompletionWithTools failed: provider stopped')));
  assert.ok(errors.some(x=>x.includes('Failed to generate turn ack reply')));
  const timeout=AbortSignal.abort(new DOMException('deadline','TimeoutError'));
  respond=()=>{throw timeout.reason;};
  assert.equal(await generateTurnStatusGoal('Review',null,timeout),'');
  assert.ok(errors.some(x=>x.includes('Failed to generate turn status goal')));
});
