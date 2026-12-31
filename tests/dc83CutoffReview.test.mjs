import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { inspectionResults } = require('../dist-electron/main/services/twinVerification.js');
const { cutoffChecks, missingCutoffChecks } = require('../dist-electron/main/services/twinCutoffReview.js');
const { buildLongTermTaskAgentTools } = require('../dist-electron/main/libs/longTermTaskAgentTools.js');

const file = '/private/flow.md';
const sub = { id: 'flow', taskId: 'plan', acceptanceCriteria: ['Include the switch rule'],
  submission: { workerSessionId: 'field', workerMetabotId: 3, artifacts: [{ kind:'file', uri:file }] } };
const rule1 = '开工 ≤ 13:17 用原方案';
const rule2 = '开工 ≤ 13:12 用原方案';
const note = '开工早于原方案最晚开工（2 包 13:17 / 3 包 13:12）就用原方案';
const brief = '69: - 2 包 ' + rule1 + '；迟了用 B\n70: - 3 包 ' + rule2 + '；迟了用 A\n125: ' + note + '；再迟则超时';
function pair(key, text = brief, path = file, toolName = 'read', isError = false) {
  return [
    {id:key+'-call', type:'tool_use', timestamp:21, metadata:{toolUseId:key,toolName,toolInput:{file_path:path}}},
    {id:key, type:'tool_result', timestamp:22, content:text, metadata:{toolUseId:key,isError}},
  ];
}
const probes = (messages,after=20) => cutoffChecks(sub, messages, inspectionResults(messages,after));
const check = (expectedText, criterion=1, resultId='here') =>
  ({criterion, expectedText, resultId, observation:'Checked equality',verdict:'pass'});

test('DC-83B only a current submitted file can create a paired cutoff check', () => {
  const items = probes([...pair('old'),...pair('here')]);
  assert.deepEqual(items,[
    { resultId:'here', at:'13:17', inclusiveLine:69, strictLine:125 },
    { resultId:'here', at:'13:12', inclusiveLine:70, strictLine:125 },
  ]);
  assert.doesNotMatch(JSON.stringify(items), /private|flow[.]md|用原方案/);
  const receipts = inspectionResults(pair('here', brief+'\n130: other case ≤ 13:12 delayed'), 20);
  assert.equal(missingCutoffChecks(items,[check(rule1),check(note)],receipts).length,1);
  assert.equal(missingCutoffChecks(items,[check(rule1),check(rule2),check(note,2,'old')],receipts).length,2);
  assert.equal(missingCutoffChecks(items,[check(rule1),check('other case ≤ 13:12 delayed'),check(note)],receipts).length,1);
  assert.deepEqual(missingCutoffChecks(items,[check(rule1),check(rule2),check(note,2)],receipts),[]);
  for (const messages of [
    pair('other',brief,'/other/file.md'), pair('bash',brief,file,'bash'),pair('failed',brief,file,'read',true),
    pair('only',brief.replace('早于','不晚于')),pair('quote',brief.replace('125: ','125: > ')),
    pair('same','开工早于或等于 13:12\n开工 ≤ 13:12'),pair('different','开工早于 13:13\n开工 ≤ 13:12'),
    pair('not-start','结束早于 13:12\n开工 ≤ 13:12'),
    [...pair('a',rule1),...pair('b',note)],
  ]) assert.deepEqual(probes(messages),[]);
  assert.deepEqual(probes(pair('stale'),21),[]);
  assert.deepEqual(probes(pair('en','Start no later than 8:30\nStart before 08:30')),
    [{resultId:'en',at:'08:30',inclusiveLine:1,strictLine:2}]);
});

test('DC-83B an incomplete pass requires review, explicit defects reach the Worker revision path',async()=>{
  const saved=[];
  let invoke;
  let local = true;
  const store = {
    getTask:()=>({finalAcceptance:local?'twin_local':'owner'}),
    verificationTarget:()=>({sub,token:'v1',after:20}),
    localReviewRequest:()=>local?{messageId:'owner',content:'Compare plans'}:null,
    revisionTarget:()=>({stepId:'original'}),
    recordTwinVerification:(id,token,report)=>{assert.equal(id,sub.id);assert.equal(token,'v1');saved.push(report);},
  };
  buildLongTermTaskAgentTools({sessionId:'review',tool(name,_,schema,handle){if(name==='task_subtask_verify')invoke=handle;},
    control:{store:()=>store,resolveSessionIdentity:()=>({actor:'twin',metabotId:1,isTwin:true}),
      readInspectionMessages:()=>pair('here')}});
  const ask=async checks=>{
    const out=await invoke({subtaskId:sub.id,...(checks && {checks,token:'v1'})});
    assert.ok(!out.isError,out.content[0].text);
    return JSON.parse(out.content[0].text);
  };
  const discovery=await ask();
  assert.equal(discovery.cutoffReview.probes.length,2);
  assert.equal(discovery.criterionCount,2);
  assert.equal(saved.length,0);
  const partial = [check(rule1),check(rule2,2)];
  const review=await ask(partial);
  assert.equal(review.next,'correct_evidence');
  assert.equal(review.cutoffReview.probes.length,2);
  assert.equal(review.report.passed,false);
  assert.equal(review.report.failure,'correct_evidence');
  assert.equal(review.report.checks[1].passed,false);
  assert.equal(review.revision,undefined);
  assert.equal((await ask([...partial,check(note,2)])).next,'eligible_for_twin_step_acceptance');
  assert.equal((await ask([...partial,{...check(note,2),verdict:'fail'}])).next,'rework');
  assert.deepEqual(saved.map(r=>r.passed),[false,true,false]);
  local=false;
  assert.equal((await ask()).cutoffReview,undefined);
  assert.equal((await ask([check(rule1)])).next,'eligible_for_owner_review');
});
