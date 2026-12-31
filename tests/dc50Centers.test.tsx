import React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { centerParent, escapeAction, tabBoundary } from '../src/renderer/components/activityCenter/centerWindow';
import taskReducer, { openTaskReview, selectTask } from '../src/renderer/store/slices/longTermTaskSlice';
import { ReviewEvidence } from '../src/renderer/components/activityCenter/TaskOverview';
import NotificationFeed from '../src/renderer/components/activityCenter/NotificationFeed';
import { ProcessRun, ProcessRowContent } from '../src/renderer/components/activityCenter/ProcessInspector';
import { processRows, processStatus, scheduleFilter } from '../src/renderer/components/activityCenter/processList';
import { buildRows, quoteForStudio, digestSummary, taskSummary } from '../src/renderer/components/activityCenter/model';
import { notificationDay, notificationEvent } from '../src/renderer/components/activityCenter/notificationEvent';
import type { ActivityProcess } from '../src/renderer/types/activityCenter';

// The tsx runner compiles imported desktop JSX with the classic transform.
Object.assign(globalThis, { React });
const file = '/test/real.html';
const process: ActivityProcess = {
  id:'task:a', kind:'task', actor:'Atlas', title:'Package update', origin:'Studio',
  at:Date.now(), state:'done', steps:{accepted:3,total:3,skipped:0}, reason:'Unabridged owner prompt',
  decisions:[], sessions:['session1'], logs:[{at:2,text:'Long execution record',actor:'worker'}],
  reports:[{path:'/old.html',label:'Draft',at:1},{path:file,at:2,label:'Final',source:'accepted'}],
  twinAcceptance:{path:file,verifiedSubtasks:2,verifiedCriteria:10},
  rulings:[{at:1,note:'Previous choice A'}],
};
const rows = (p:ActivityProcess) => buildRows({processes:[p],digests:[]}, 'notification');
function inbox(p: ActivityProcess, index = new Map<string,ActivityProcess>(), sessionOwners = new Map<string,string>()) {
  const noop = () => {};
  return renderToStaticMarkup(<NotificationFeed rows={rows(p)} zh target="" section="" filter="" limit={50}
    loading={false} error="" previewError={null} archiveView={false} index={index} sessionOwners={sessionOwners}
    history={()=>null} onArchive={noop} onArchiveView={noop} onFilter={noop} onSection={noop} onMore={noop}
    onReview={noop} onOpen={noop} onProcess={noop} onQuote={noop}/>);
}

test('the feed is one actionable event, without process evidence, prior rulings or hidden payloads',()=>{
  const ui = inbox(process);
  assert.equal(ui.match(/<article/g)?.length,1);
  assert.match(ui,/Twin 自主验收/);
  assert.match(ui,/打开成果/);
  assert.match(ui,/查看任务/);
  assert.match(ui,/real.html/);
  assert.doesNotMatch(ui,/Previous choice|Long execution|Unabridged|old.html|3\/3|复验通过|去 Studio 决定|\/test\//);
});
test('without a distinct outcome, only the local report is confirmed, never the requested action', () => {
  const title = 'Publish the announcement';
  for (const outcome of [undefined,title,'real.html']) {
    const p = {...process,title,twinAcceptance:{path:file,verifiedSubtasks:1,verifiedCriteria:1,outcome}};
    const { message, source } = notificationEvent(rows(p)[0], false);
    assert.equal(source,'Accepted by Twin · 1 submission check');
    assert.match(message,/local HTML file matches the accepted version/);
    assert.doesNotMatch(message,/passed|publish|real\.html|Unabridged|Long execution/i);
    const ui = inbox(p);
    assert.match(ui,/分工核验 1 项/);
    assert.match(ui,/本地 HTML 文件与验收版本一致/);
    assert.doesNotMatch(ui,/报告已通过|已发布/);
  }
});
test('the inspector retains execution state, progress and a readable log',()=>{
  const props = {process,zh:true,label:(id:string)=>id};
  const ui = renderToStaticMarkup(<><ProcessRowContent {...props}/><ProcessRun {...props}/></>);
  assert.match(ui,/role="meter"/);
  assert.match(ui,/aria-valuenow="3"/);
  assert.match(ui,/最近动作/);
  assert.match(ui,/Long execution record/);
  assert.doesNotMatch(ui,/打开成果|收起通知/);
});
test('owner questions stay pinned, show context, can never be dismissed and are not accepted by reading',()=>{
  const p = {...process,state:'waiting_owner', decisions:[{id:'decision1',title:'Choice',question:'A or B?',at:1,
    background:'Brief details',progress:'Working',recommendation:'Plan A',choices:['Plan A','Plan B'], next:'Sign off',report:''}]};
  const ui = inbox(p);
  assert.match(ui,/待你处理/);
  assert.match(ui,/去 Studio 决定/);
  assert.match(ui,/Brief details/);
  assert.doesNotMatch(ui,/收起通知|打开成果|Twin 自主验收/);
  assert.equal(rows(p).length,1);
});
test('changed reports cannot be opened or mistaken for an older good result',()=>{
  const ui = inbox({...process,deliveryUnavailable:true,deliveryIssue:'changed'});
  assert.match(ui,/原件已变更/);
  assert.doesNotMatch(ui,/real.html|old.html|打开成果|Twin 自主验收/);
});
test('an unavailable delivery names only the problem that was verified', () => {
  for (const [deliveryIssue, expected] of [
    ['authorization', '无法核实验收授权'], ['evidence', '验收凭据不完整'],
    ['missing', '未找到交付原件'], ['unreadable', '无法读取交付原件'], [undefined, '交付待复核'],
  ] as const) {
    const p = {...process, deliveryUnavailable:true, deliveryIssue};
    for (const text of [inbox(p), taskSummary(p, true), quoteForStudio(p)]) {
      assert.ok(text.includes(expected), text);
      assert.doesNotMatch(text, /原件已变更|real.html|old.html|打开成果|Twin 自主验收/);
    }
  }
});
test('in-flight work has no notification and ordinary events group by the local calendar',()=>{
  assert.equal(rows({...process,state:'active',reports:[],twinAcceptance:undefined}).length,0);
  const row = rows(process)[0];
  assert.equal(notificationDay({...row,at:new Date(2025,11,31,22).getTime()},true,new Date(2026,0,1,1)),'昨天');
  assert.equal(notificationEvent(row,false).source,'Accepted by Twin · 10 submission checks');
});
test('one daily summary holds automated runs, without loading raw logs into the inbox',()=>{
  const p = {...process, id:'report:daily',kind:'report' as const,briefing:{day:'2026-01-01',markdown:'Morning notes',versions:1,hasReplies:false},
    reports:[],twinAcceptance:undefined};
  const result = buildRows({processes:[p],digests:[{day:'2026-01-01',at:1,groups:[{id:'r',runs:2,failures:1,latest:'success'}]}]},'notification');
  assert.equal(result.length,1);
  assert.match(notificationEvent(result[0],true).message,/已自行恢复/);
  const singleLine = inbox(p);
  assert.match(singleLine,/Morning notes/);
  assert.doesNotMatch(singleLine,/阅读简报/); // No empty disclosure for an already complete headline.
  const withDetails = inbox({...p,briefing:{...p.briefing,markdown:'Morning notes\n\nMore here'}});
  assert.match(withDetails,/阅读简报/);
  assert.match(withDetails,/More here/);
  assert.equal(withDetails.match(/Morning notes/g)?.length,1);
});

test('the folded briefing links only known tasks and previously supported sessions in the process inspector', () => {
  const task = {...process,id:'task:ltt_abc-123'};
  const other = {...process,id:'task:ltt_not_a_task',kind:'studio' as const};
  const index = new Map([[task.id,task],[other.id,other]]);
  const markdown = [
    '**No decision needed**','Atlas verified two deliveries.','### Completed',
    '- [Venue](idbots://process/task:ltt_abc-123)',
    '- [Prior session](idbots://session/s-123)',
    '- [Missing](idbots://process/task:ltt_abc-12)',
    '- [Not a task](idbots://process/task:ltt_not_a_task)',
    '- [Other route](idbots://process/studio:session:s-123)',
    '- [Unknown session](idbots://session/s-12)',
    '- [Nested](idbots://process/task:ltt_abc-123/extra)',
    '- [Query](idbots://process/task:ltt_abc-123?open=1)',
    '- [External](https://example.test/)',
  ].join('\n\n');
  const p = {...process,kind:'report' as const,id:'report:daily',reports:[],twinAcceptance:undefined,
    briefing:{day:'2026-01-01',markdown,versions:1,hasReplies:false}};
  const ui = inbox(p,index,new Map([['s-123',task.id]]));
  assert.match(ui,/class="nf-message">No decision needed<\/p>/);
  assert.match(ui,/<details class="nf-brief"><summary>阅读简报<\/summary>.*Atlas verified two deliveries\./s);
  assert.equal(ui.match(/class="ac-reference"/g)?.length,2);
  assert.match(ui,/<button[^>]*class="ac-reference"[^>]*>Venue</);
  assert.match(ui,/<button[^>]*class="ac-reference"[^>]*>Prior session</);
  for (const label of ['Missing','Not a task','Other route','Unknown session','Nested','Query','External']) {
    assert.ok(ui.includes(label));
  }
  assert.doesNotMatch(ui,/idbots:|example\.test|<a href=/);
});

test('an incomplete history carries a warning and a briefing retains its own original',()=>{
  const partial = {...process, reports:[],twinAcceptance:undefined,
    workers:[{taskId:'a',name:'Nova',runState:'completed',state:'review',title:'A',at:12,submission:'missing' as const}]};
  assert.match(inbox(partial),/有交付记录未能核对/);
  const legacy=inbox({...partial, reports:process.reports});
  assert.match(legacy,/交付记录不完整/);
  assert.match(legacy,/data-kind="incomplete"/);
  assert.match(legacy,/终稿可查看，部分提交未能单独核对/);
  assert.match(legacy,/打开成果/);
  assert.doesNotMatch(legacy,/Twin 自主验收|已交付/);
  const brief = {...process,kind:'report' as const,briefing:{markdown:'Digest',day:'2026-02-01',versions:1,hasReplies:false},
    reports:[{path:'/daily.html',label:'Daily',at:1}],twinAcceptance:undefined};
  const event=notificationEvent(rows(brief)[0],true);
  assert.equal(event.report.path,'/daily.html');
  assert.match(inbox(brief),/打开日报/);
});

test('the inspector translates lifecycle events, leaving the actual review note intact',()=>{
  const logs=[
    {at:3,actor:'twin',text:'all sub-projects accepted — task complete'},
    {at:2,actor:'twin',text:'Actual review note'},
    {at:1,actor:'twin',text:'assigned to bot #2 (attempt 34655f90-9a12-4a49-951b-cecb49e78977)' },
  ];
  const ui=renderToStaticMarkup(<ProcessRun process={{...process,logs}} label={id=>id} zh/>);
  assert.match(ui,/全部步骤已验收，任务完成/);
  assert.match(ui,/Actual review note/);
  assert.match(ui,/已派给 Bot #2/);
  assert.doesNotMatch(ui,/all sub-projects|34655f90/);
});

test('Returning from process inspection visits the task before the notification', () => {
  assert.equal(centerParent('process',true,true),'task');
  assert.equal(centerParent('process',true,false),'task');
  assert.equal(centerParent('process',false,true),'notification');
  assert.equal(centerParent('task',false,true),'notification');
  assert.equal(centerParent('task',false,false),null);
  assert.equal(centerParent('process',false,false),null);
  assert.equal(centerParent('notification',true,true),null);
});

test('DC-51: Escape unwinds one layer at a time, and a rail visit has no back destination', () => {
  assert.equal(escapeAction('process',false,true,true),'restore');
  assert.equal(escapeAction('process',false,false,true),'back');
  assert.equal(escapeAction('notification',true,false,false),'hide-settings');
  assert.equal(escapeAction('notification',false,false,true),'close');
  assert.equal(escapeAction('process',false,false,false),'close');
});

test('DC-51: keyboard navigation stays in the floating panel, preserving native order inside', () => {
  const controls = ['refresh','search','review'];
  assert.equal(tabBoundary('panel','panel',controls,false),'refresh');
  assert.equal(tabBoundary('refresh','panel',controls,true),'review');
  assert.equal(tabBoundary('review','panel',controls,false),'refresh');
  assert.equal(tabBoundary('search','panel',controls,false),null);
  assert.equal(tabBoundary('panel','panel',[],false),'panel');
});

test('one native review presents the original and does not ask the owner to read a duplicate title',()=>{
  const item:ActivityProcess={...process,state:'active',title:'Paper class',twinAcceptance:undefined,
    reports:[{path:file,label:'Current',at:2}],
    decisions:[{id:'task-review:s',targets:[{taskId:'a',stepId:'s'}],stepId:'s',at:2,title:'Paper class',
      question:'Review · Paper class',background:'Original',progress:'Check the numbers',recommendation:'',next:'',
      report:'',reviewRequested:true,previewOnly:file}]};
  const event=notificationEvent(rows(item)[0],true);
  assert.equal(event.subject,'');
  assert.equal(event.report?.path,file);
  const evidence = renderToStaticMarkup(<ReviewEvidence process={item} zh renderFile={r=><div>{r.path}</div>} hasDeliveries={false}/>);
  assert.match(evidence,/待你验收/);
  assert.match(evidence,/Check the numbers/);
  assert.match(evidence,/real.html/);
  assert.match(event.message,/核对/);
  assert.match(inbox(item),/查看原件/);
  assert.match(inbox(item),/去验收/);
  assert.doesNotMatch(inbox(item),/自主验收|已验收/);
  const wrong={...item,reports:[{path:'/other.html',label:'Not this step',at:3}]};
  assert.equal(notificationEvent(rows(wrong)[0],true).report,undefined);
});

test('DC-51: only a fallback wait opens a specific Studio step, without applying a verdict', () => {
  const target = { taskId:'a', stepId:'three' };
  const decision = {id:'task-review:three', title:'Review', question:'Check the document', at:1,
    background:'Draft',progress:'Submitted',recommendation:'',next:'',report:'',stepId:'three',targets:[target]};
  const ui = inbox({...process,state:'active',decisions:[decision]});
  assert.match(ui,/查看任务步骤/);
  assert.doesNotMatch(ui,/收起通知|去 Studio 决定/);
  assert.match(inbox({...process,decisions:[{...decision,id:'decision:123'}]}),/去 Studio 决定/);
  const state = taskReducer(undefined,openTaskReview(target));
  assert.equal(state.selectedTaskId,'a');
  assert.equal(state.reviewStepId,'three');
  assert.deepEqual(state.details,{});
  assert.equal(taskReducer(state,selectTask('other')).reviewStepId,null);
});

test('DC-51: a discarded variant remains auditable and does not count toward current submissions', () => {
  const draft = {taskId:'p',runState:'completed',state:'completed',name:'Echo',title:'Alternative',at:1,submission:'discarded' as const};
  const ui = renderToStaticMarkup(<ProcessRun process={{...process,workers:[draft]}} label={id=>id} zh/>);
  assert.match(ui,/未采用 · 步骤已跳过/);
  assert.match(ui,/<b>0<\/b>有效提交/);
  assert.match(ui,/<b>0<\/b>复验通过/);
});

test('DC-51: an owner skip is terminal but does not imply every step or attachment was accepted', () => {
  const p = {...process, steps:{accepted:3,total:4,skipped:1},twinAcceptance:undefined,
    reports:[{path:'/draft.html',label:'Original',at:2}],
    logs:[{at:3,actor:'owner',text:'all sub-projects accepted — task complete'}]};
  const props = {process:p,zh:true,label:(id:string)=>id};
  const ui = renderToStaticMarkup(<><ProcessRowContent {...props}/><ProcessRun {...props}/></>);
  assert.match(ui,/验收 3 · 跳过 1/);
  assert.match(ui,/主人/);
  assert.doesNotMatch(ui,/全部步骤已验收/);
  const feed = inbox(p);
  assert.match(feed,/已完成/);
  assert.match(feed,/已验收 3 步，跳过 1 步/);
  assert.doesNotMatch(feed,/打开成果|Twin 自主验收|draft.html/);
});

test('the collapsed card keeps the final qualification of an accepted summary', () => {
  const outcome = '已交付本地核对单，包含参考单价、计划数量、预估总额、手续费与余额核对结果。'
    + '所有数值均为演示数据，报价变化后需重新核算。下一步仍需确认价格与数量，未向外部服务提交订单，本次未执行买入。';
  assert.ok(outcome.length > 84 && outcome.length <= 100);
  const ui = inbox({...process, twinAcceptance:{path:file,verifiedSubtasks:2,verifiedCriteria:25,outcome}});
  assert.equal(ui.split(outcome).length - 1, 1);
  assert.match(ui,/分工核验 25 项/);
  assert.doesNotMatch(ui,/报告已通过|结论见原件/);
});

test('a compact delivery links the exact file once and retains both follow-up actions', () => {
  const name = 'Warehouse-' + '2026-'.repeat(10) + 'revised-v3.html';
  const path = '/private/demo/' + name;
  const p = {...process, reports:[{path,label:'Approved file',at:2,source:'accepted' as const}],
    twinAcceptance:{path,verifiedSubtasks:2,verifiedCriteria:10,outcome:'共 60 株，备 6 盘。'}};
  const ui = inbox(p);
  assert.equal(notificationEvent(rows(p)[0],false).file,name);
  assert.ok(ui.includes('aria-label="打开成果 · ' + name + '"'));
  assert.equal(ui.split('>' + name + '<').length-1,1);
  assert.doesNotMatch(ui,/\/private\/demo\//);
  assert.equal(ui.split('共 60 株，备 6 盘。').length-1,1);
  assert.match(ui,/分工核验 10 项/);
  assert.match(notificationEvent(rows(p)[0],false).source,/10 submission checks/);
  assert.match(ui,/查看任务/);
  assert.match(ui,/和 Twin 讨论/);
  assert.match(ui,/收起通知/);
});

test('a file awaiting a decision keeps the question, options and review action separate', () => {
  const d = {id:'request',title:'Review',question:'Which version?',background:'Context',at:3,
    progress:'Draft delivered',recommendation:'Version A',choices:['Version A','Version B'],next:'Confirm',report:file};
  const p = {...process, decisions:[d],state:'waiting_owner',twinAcceptance:undefined};
  const ui = inbox(p);
  assert.equal(notificationEvent(rows(p)[0],true).file,undefined);
  for (const text of ['Which version?','Version A','Version B','查看原件','去 Studio 决定','为什么需要我决定']) {
    assert.ok(ui.includes(text),text);
  }
  assert.doesNotMatch(ui,/打开成果|收起通知|nf-note|real.html/);
});

test('a large schedule history keeps live work, explicit questions and direct targets reachable', () => {
  const schedules = Array.from({length:981}, (_,i): ActivityProcess => ({
    id:'schedule:' + i, kind:'schedule', state:'stopped', at:i+1, origin:i<336?'冲浪':'梦境练习',
    title:'Check ' + i,actor:'Bot',reason:'Check again',reports:[],sessions:[],logs:[],decisions:[],
    schedule:{source:i<336?'surf':'dream',autonomous:true,oneShot:true,purpose:'Check again',
      result:'Saved evidence', lastStatus:'success', lastAt:i+1},
  }));
  schedules[1].state = 'scheduled';
  schedules[1].schedule!.lastStatus = '';
  schedules[2].decisions.push({id:'request',title:'Review',question:'Send?',at:3,report:'',
    background:'Source',progress:'Ready',recommendation:'Wait',next:'Confirm'});
  schedules[3].followUps = [{at:4,summary:'No decision'}];
  const matches = buildRows({processes:schedules,digests:[]},'process');
  const preview = processRows(matches,'','','schedule:0');
  assert.equal(preview.length,7);
  assert.deepEqual(preview.slice(0,2).map(r=>r.key),['schedule:2','schedule:1']);
  assert.ok(preview.some(r=>r.key === 'schedule:0'));
  assert.equal(processRows(matches,'viaSurf','','').length,336);
  assert.equal(processRows(matches,'viaDream','','').length,645);
  assert.equal(processRows(matches,'','Check','').length,981);
  assert.equal(processRows(matches,'hints','','')[0].key,'schedule:3');
  assert.equal(processRows(matches,'inactive','','').length,979);
  assert.equal(scheduleFilter({...schedules[1],schedule:undefined}),'');
  assert.deepEqual(schedules.slice(0,3).map(processStatus),['success','scheduledOnce','waiting_owner']);
  const p = schedules[400];
  p.schedule!.dreamDate='2026-12-18';
  p.schedule!.expected='Comparison table';
  const props = {process:p,zh:true,label:(value:string)=>value};
  const ui = renderToStaticMarkup(<><ProcessRowContent {...props}/><ProcessRun {...props}/></>);
  assert.match(ui,/2026-12-18.*Check again.*Comparison table.*最近执行.*Saved evidence.*没有后续安排.*无需你决定/s);
  assert.doesNotMatch(ui,/stopped/);
  assert.doesNotMatch(renderToStaticMarkup(<ProcessRun {...props} process={schedules[2]}/>),/无需你决定/);
  assert.match(inbox(schedules[2]),/Send\?.*为什么需要我决定.*Source.*Ready.*Wait.*Confirm/s);
  assert.equal(rows(schedules[3]).length,0);
  p.schedule!.historicalRequest='May I contact them?';
  assert.deepEqual(processRows(matches,'requests','','').map(r=>r.key),[p.id]);
  assert.match(quoteForStudio(p),/May I contact them[\s\S]*先核实.*不授权/);
  assert.match(digestSummary({day:'2026-12-18',at:1,groups:[{
    id:p.id,runs:1,failures:0,latest:'completed',historicalRequest:p.schedule!.historicalRequest,
  }]},true),/1 条历史请求待核实/);
  assert.doesNotMatch(renderToStaticMarkup(<ProcessRun {...props}/>),/无需你决定/);
  const ref = '[Check](idbots://process/schedule:400)';
  const d: ActivityProcess = {...process,kind:'report',id:'report:daily',reports:[],
    briefing:{day:'2026-01-01',markdown:ref,versions:1,hasReplies:false}};
  assert.match(inbox(d,new Map([[p.id,p]])),/class="ac-reference"/);
  assert.doesNotMatch(inbox(d,new Map([[p.id,process]])),/class="ac-reference"/);
});
