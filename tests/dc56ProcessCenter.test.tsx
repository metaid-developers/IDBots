import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ActivityProcess, ActivityRun, ActivitySnapshot } from '../src/renderer/types/activityCenter';
import { buildRows } from '../src/renderer/components/activityCenter/model';
import { taskPhase } from '../src/renderer/components/activityCenter/taskLens';
import { notificationEvent } from '../src/renderer/components/activityCenter/notificationEvent';
import { locateProcess, matchEntry, processLedger, processReadingTarget, ruleEntries, ruleOrigin, runPhase, workerTarget, type ProcessTarget } from '../src/renderer/components/activityCenter/processLedger';
import ProcessCenter, { duration } from '../src/renderer/components/activityCenter/ProcessCenter';

const at = Date.UTC(2026,11,20,9);
const one:ActivityRun = {id:'worker:1',sessionId:'same',kind:'worker',title:'Audit',actor:'Nova',state:'failed',at};
const two:ActivityRun = {...one,id:'worker:2',state:'completed',at:at+10};
const other:ActivityRun = {...one,id:'worker:3',title:'Copy',sessionId:'different',actor:'Echo',state:'queued',at:at+20};
const goal:ActivityProcess = {
  kind:'task',id:'task:55',title:'DC-55',actor:'Atlas',origin:'Twin',state:'completed',at,
  sessions:['same','different'],reason:'',decisions:[],logs:[],reports:[],runs:[one,two,other],aliases:['task:child'],
};
const rule:ActivityProcess = {
  ...goal,kind:'schedule',id:'schedule:a',title:'Weather',origin:'surf',sessions:[],aliases:[],state:'scheduled',
  schedule:{source:'surf',botId:3,autonomous:true,oneShot:false,purpose:'Forecast',result:'',lastStatus:'done',lastAt:at},
  runs:[{...one,id:'run:a',kind:'schedule',state:'success'},{...two,id:'run:b',kind:'schedule',state:'running'}],
};
const snapshot:ActivitySnapshot = {processes:[goal,rule],digests:[]};
const ledger = processLedger(snapshot);
test('an unverified historical delivery is visible without resurrecting a decision',()=>{
  const path = '/reports/DC-56.html';
  const task: ActivityProcess = {...goal,state:'done',unverifiedReport:path,reports:[{path,title:'DC-56',at,source:'accepted'}]};
  assert.equal(taskPhase(task),'unverified');
  const [row] = buildRows({processes:[task],digests:[]},'notification');
  const event = notificationEvent(row,true);
  assert.equal(event.source,'验收凭据不足');
  assert.equal(event.kind,'incomplete');
  assert.equal(event.file,'DC-56.html');
  assert.equal(event.urgent,false);
  assert.equal(event.report?.path,path);
});
function render(target:ProcessTarget|null, data:ActivitySnapshot=snapshot, zh = true) {
  const noop = () => assert.fail('Read-only view must not mutate anything on render');
  return renderToStaticMarkup(createElement(ProcessCenter,{
    snapshot:data,target,zh,label:(id:string) => id,onTask:noop,onSchedule:noop,onDecision:noop,
  }));
}
test('the task log names the current owner while the recorded execution retains its own outcome',()=>{
  const pending={id:'task-review:s', at,title:'Sheet',question:'Review',background:'',progress:'',
    recommendation:'',next:'',report:''};
  const task={...goal,state:'active',runs:[two],decisions:[pending],logs:[
    {at,actor:'system',text:'session bound: 9a12dfb7-f318-4fdd-8214-3c08d349c28b'},
    {at,actor:'twin',text:'acceptance proposed: Confirm the sheet'},
  ]};
  const status=(p:ActivityProcess)=>render({kind:'parent',key:p.id},{digests:[],processes:[{...p,runs:[]}]});
  const ui=status(task);
  assert.match(ui,/waiting_owner/);
  assert.match(ui,/Confirm the sheet/);
  assert.doesNotMatch(ui,/acceptance proposed:|session bound:|9a12dfb7/);
  assert.match(status({...task,decisions:[{...pending,replyState:'processing'}]}),/processingReply/);
  const run=render({kind:'run',key:two.id},{digests:[],processes:[task]});
  assert.match(run,/completed/);
});

test('DC-58: same-name retries show attempt numbers in the ledger and inspector without claiming a new delivery',()=>{
  const target: ProcessTarget = {kind:'run',key:two.id};
  const sample = {digests:[],processes:[{...goal,runs:[
    {...one,attemptNumber:1}, {...two,attemptNumber:2,state:'running'}, other,
  ]}]};
  const html = render(target,sample);
  assert.match(html,/<small>编排执行 · 第 1 次<\/small>/);
  assert.match(html,/<small>编排执行 · 第 2 次<\/small>/);
  assert.match(html,/class="pc-caption"><span>编排执行 · 第 2 次<\/span>/);
  assert.match(html,/<small>编排执行<\/small>/);
  assert.doesNotMatch(html,/已交付|修订稿|第 2 版/);
  assert.match(render(target,sample,false),/Worker · Attempt 2/);
  assert.doesNotMatch(render(target),/编排执行 · 第/);
});
test('a single goal owns independent attempts, a rule owns its fires, neither creates notification decisions',()=>{
  assert.deepEqual(buildRows(snapshot,'task').map(r=>r.key),[goal.id]);
  assert.equal(buildRows(snapshot,'notification').filter(r=>r.decision || r.process?.blocker).length,0);
  assert.deepEqual(ledger.runs.map(e=>e.id),['run:b','worker:3','worker:2','run:a','worker:1']);
  assert.deepEqual(ruleEntries(ledger,'').map(e=>e.id),['schedule:a']);
  assert.equal(runPhase('terminal-failed'),'failed');
  assert.ok(matchEntry(ledger.runs[0],'forecast'));
  assert.equal(locateProcess(ledger,{kind:'parent',key:'task:child'}).owner,goal.id);
});
test('attempt IDs take priority, a reused session or removed attempt cannot select another execution',()=>{
  assert.equal(locateProcess(ledger,{kind:'run',key:'worker:1'}).id,one.id);
  assert.equal(locateProcess(ledger,{kind:'session',key:'different'}).id,other.id);
  assert.ok(locateProcess(ledger,{kind:'session',key:'same'}).missing);
  assert.ok(locateProcess(ledger,{kind:'run',key:'worker:missing'}).missing);
  assert.equal(locateProcess(ledger,{kind:'parent',key:rule.id}).tab,'rules');
  assert.equal(locateProcess(ledger,{kind:'run',key:'run:b'}).id,'run:b');
});
test('Studio locates queued and verification attempts without needing a live session',()=>{
  assert.equal(locateProcess(ledger,workerTarget('', '3')).id,other.id);
  assert.equal(locateProcess(ledger,workerTarget('same','verify:1')).id,one.id);
  assert.ok(locateProcess(ledger,workerTarget('same','verify:absent')).missing);
  assert.equal(locateProcess(ledger,workerTarget('different')).id,other.id);
});
test('live Twin presence is independent of execution count and never assigned to a historical goal',()=>{
  const live = {...snapshot,activeStudio:[{botId:1,actor:'Atlas'}]};
  assert.equal(processLedger(live).runs.length,ledger.runs.length);
  assert.match(render(null,live),/Atlas 正在处理 Studio 工作/);
  assert.doesNotMatch(render({kind:'parent',key:goal.id},live),/正在处理 Studio/);
  assert.doesNotMatch(render(null,snapshot),/正在处理 Studio/);
});
test('verification follows only the same original task’s unique live supervisor',()=>{
  const inspector:ActivityRun = {kind:'supervision',taskId:'child',id:'supervision:review',actor:'Atlas',title:'Supervision',state:'running',at};
  const worker = {...two,taskId:'child'};
  const sibling = {...inspector,taskId:'sibling',id:'supervision:sibling'};
  const sample = (...runs:ActivityRun[]) => ({processes:[{...goal,runs:[worker,...runs]}],digests:[]});
  assert.deepEqual(locateProcess(processLedger(sample(inspector, sibling)), workerTarget('review')),
    {tab:'runs',id:inspector.id,owner:goal.id}, 'a direct permission opens the exact supervisor');
  assert.deepEqual(locateProcess(processLedger(sample(inspector, sibling)), workerTarget('sibling')),
    {tab:'runs',id:sibling.id,owner:goal.id});
  const target = workerTarget('same','verify:2');
  const find = (...runs:ActivityRun[]) => locateProcess(processLedger(sample(...runs)),target);
  assert.equal(find(inspector,sibling).id,inspector.id);
  assert.equal(find(sibling).id,worker.id);
  assert.equal(find({...inspector,state:'completed'}).id,worker.id);
  assert.equal(find(inspector,{...inspector,id:'supervision:ambiguous'}).id,worker.id);
  assert.equal(locateProcess(processLedger(sample(inspector)),workerTarget('same','2')).id,worker.id);
  const html = render(target,sample(inspector));
  assert.match(html,/只显示最新状态/);
  assert.doesNotMatch(html,/耗时|工具事件/);
});
test('a continued run is reachable only by exact ID on the same original task',()=>{
  const interrupted:ActivityRun = {...one,state:'interrupted',taskId:'t82',attemptNumber:1,
    continuedByRunId:two.id,detail:'Historic reason'};
  const continued:ActivityRun = {...two,taskId:'t82',attemptNumber:2};
  const show = (next:ActivityRun,zh=true) => render(workerTarget('same','1'),
    {processes:[{...goal,runs:[interrupted,next]}],digests:[]},zh);
  assert.match(show(continued),/应用退出，查看第 2 次执行 · Nova · completed/);
  assert.match(show(continued,false),/Desktop closed. View attempt 2/);
  for (const unrelated of [{...continued,taskId:'child'}, {...continued,id:'worker:sibling'},
    {...continued,attemptNumber:3},{...continued,kind:'supervision' as const}]) {
    assert.match(show(unrelated),/Historic reason/);
    assert.doesNotMatch(show(unrelated),/查看第 2 次/);
  }
});

test('DC-82 keeps an opened supervisor selected across the retry, not the interrupted first attempt',()=>{
  const target = workerTarget('old','verify:1');
  const stopped = {...one,sessionId:'old',taskId:'t82',state:'interrupted'};
  const retry = {...two,sessionId:'new',taskId:'t82',state:'running'};
  const sup:ActivityRun = {kind:'supervision',taskId:'t82',id:'supervision:82',actor:'Twin',title:'Review',state:'running',at:at+5};
  const sample = (...runs:ActivityRun[]) => processLedger({processes:[{...goal,runs:[stopped,...runs]}],digests:[]});
  const early = locateProcess(sample(),target);
  assert.equal(early.id,stopped.id);
  assert.equal(processReadingTarget(target,early),null);
  const opened = processReadingTarget(target,locateProcess(sample(sup),target));
  assert.deepEqual(opened,{tab:'runs',id:sup.id,owner:goal.id});
  const next = sample({...sup,state:'completed'},retry);
  assert.equal(locateProcess(next,target).id,stopped.id, 'a fresh link still resolves by its original attempt');
  const row = next.runs.find(e=>e.id===opened?.id && e.owner.id===opened.owner);
  assert.equal(row?.run?.state,'completed', 'the same inspector reflects fresh data');
  assert.equal(sample(retry).runs.some(e=>e.id===opened?.id),false, 'removal must show missing, not a sibling');
  const parent:ProcessTarget = {kind:'parent',key:goal.id};
  assert.equal(processReadingTarget(parent,locateProcess(next,parent))?.id,retry.id);
  assert.equal(processReadingTarget(parent,{tab:'events',id:goal.id}),null);
  assert.equal(processReadingTarget(target,{tab:'runs',missing:true}),null);
  assert.equal(processReadingTarget(workerTarget('old','1'),early),null);
  assert.equal(processReadingTarget(null,early),null);
});

test('a personal recurring rule appears once on the board. Only executions enter the run count',()=>{
  const personal:ActivityProcess = {...rule,schedule:{...rule.schedule!,source:'studio',autonomous:false}};
  const sample = {digests:[],processes:[personal]};
  assert.equal(ruleOrigin(personal),'personal');
  assert.equal(ruleOrigin(rule),'viaSurf');
  assert.equal(buildRows(sample,'task').length,1);
  assert.equal(processLedger(sample).runs.length,2);
});
test('duplicates collapse within the same goal, ambiguous ownership is withheld',()=>{
  const dup = {...goal,runs:[one,{...one,at:at+1,state:'completed'}]};
  const dedup = processLedger({processes:[dup],digests:[]});
  assert.equal(dedup.runs.length,1);
  assert.equal(dedup.runs[0].run?.state,'completed');
  const ambiguous = processLedger({processes:[dup,{...goal,id:'task:other'}],digests:[]});
  assert.ok(locateProcess(ambiguous,{kind:'run',key:one.id}).missing);
});
test('an unpublished daily report can be running without any owner goal',()=>{
  const pending:ActivitySnapshot = {processes:[{...goal,kind:'system',id:'system:daily:today',runs:[
    {...one,id:'report:1:2',kind:'report',state:'running'},
  ]}],digests:[]};
  assert.equal(buildRows(pending,'task').length,0);
  assert.equal(processLedger(pending).runs.length,1);
});
test('process inspector is read only and limits a task jump to the requested goal',()=>{
  const html = render({kind:'run',key:one.id});
  assert.match(html,/Nova/);
  assert.match(html,/Echo/);
  assert.match(html,/查看任务/);
  assert.match(html,/worker:1/);
  assert.doesNotMatch(html,/Weather|创建任务|新建任务|<textarea|去任务中心管理规则/);
  const missing = render({kind:'run',key:'worker:missing'});
  assert.match(missing,/未能定位/);
  assert.doesNotMatch(missing,/查看任务|记录编号/);
  const rules = render({kind:'parent',key:'schedule:a'});
  assert.match(rules,/去任务中心管理规则/);
  assert.match(rules,/相关执行/);
  assert.doesNotMatch(rules,/查看任务/);
});
test('no invented duration for an ongoing or invalid interval',()=>{
  assert.equal(duration(at,undefined,true),'—');
  assert.equal(duration(at,at-1,true),'—');
  assert.equal(duration(at,at+61000,true),'1 分 1 秒');
});
