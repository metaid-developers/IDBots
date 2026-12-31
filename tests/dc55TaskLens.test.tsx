import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ActivityDecision, ActivityProcess, ScheduleContext, TaskResponsibility } from '../src/renderer/types/activityCenter';
import type { TaskCollaboration } from '../src/renderer/types/taskCollaboration';
import type { LongTermTaskSummary } from '../src/renderer/types/longTermTask';
import { buildRows } from '../src/renderer/components/activityCenter/model';
import { groupTasks, responsibilityText, taskAliases, taskPhase, taskScope, taskTier } from '../src/renderer/components/activityCenter/taskLens';
import { TaskOverview, TaskReferences, TaskReport } from '../src/renderer/components/activityCenter/TaskOverview';
import { notificationEvent } from '../src/renderer/components/activityCenter/notificationEvent';
import { findTaskTarget } from '../src/renderer/components/activityCenter/TaskNavigation';

const atlas = { botId:1, name:'Atlas', twin:true, globalMetaId:'global-atlas' };
const nova = { botId:2, name:'Nova', twin:false };
const responsibility: TaskResponsibility = { channel:'studio', coordinator:atlas, pendingReview:0, active:[] };
const question: ActivityDecision = { id:'decision:7', title:'Gate', question:'Ready?', background:'',
  progress:'', recommendation:'', next:'', at:1, report:'' };
const local: TaskCollaboration = { source:'local', role:'host', target:{kind:'group', id:31},
  status:'running', localBots:['Nova'], orchestrationId:'orch-A' };
const host: TaskCollaboration = { source:'openTeam', role:'host', target:{kind:'group', id:73},
  groupId:'network-host', status:'review', coordinator:'Atlas', coordinatorMetaId:'global-atlas', localBots:['Nova'] };
const guest: TaskCollaboration = { source:'openTeam', role:'participant', target:{kind:'membership', id:73},
  groupId:'network-guest', status:'review', coordinator:'Host', localBots:['Echo'] };
const meta: TaskCollaboration = { source:'metaTask', role:'participant', target:{kind:'metaTask',id:'root-7i0'},
  status:'running', localBots:['Echo'] };

function task(id:string, fields:Partial<ActivityProcess> = {}): ActivityProcess {
  return { id, kind:'task', title:'Same title', state:'active', actor:'Atlas', origin:'Studio', at:1, reason:'',
    decisions:[], reports:[], sessions:['shared-session'], logs:[], ...fields };
}
test('DC-80 attribution follows the interrupted assignment, then the supervising Twin and live retry', () => {
  const focus = { id:'s', title:'Count', status:'in_progress', assignee:nova, interrupted:true };
  const p = task('task:class',{state:'active',responsibility:{...responsibility,active:[nova],focus}});
  assert.equal(taskPhase(p),'interrupted');
  assert.match(responsibilityText(p,true).next,/等待 Atlas/);
  p.runs = [{id:'supervision:old',kind:'supervision',taskId:'other',state:'running',title:'',actor:'Atlas',at:1}];
  assert.equal(taskPhase(p),'interrupted');
  p.runs[0].taskId='class';
  assert.equal(taskPhase(p),'resuming');
  assert.match(responsibilityText(p,true).next,/Atlas 正在核对/);
  p.workers=[{taskId:'class',name:'Nova',title:'Count',runState:'running',state:'running',at:2}];
  assert.equal(taskPhase(p),'working');
  assert.equal(responsibilityText(p,true).next,'Nova');
  p.workers=[{taskId:'class',name:'Nova',title:'Count',runState:'interrupted',state:'interrupted',at:2}];
  p.localGrant='active';
  p.steps={total:3,accepted:2,skipped:0};
  p.responsibility={...responsibility,focus:{id:'summary',status:'in_progress',title:'Final'}};
  assert.equal(taskPhase(p),'consolidating');
  assert.equal(responsibilityText(p,true).next,'Atlas 正在汇总终稿');
  p.state='done';
  assert.equal(taskPhase(p),'done');
});

function schedule(source: ScheduleContext['source'], autonomous: boolean) {
  return task('schedule:rule:' + source, {kind:'schedule', state:'scheduled',
    schedule:{source, autonomous, purpose:'Check', result:'', oneShot:false, lastAt:0, lastStatus:''}});
}
function team(id:string, collaboration:TaskCollaboration) {
  return task(id, {kind:'collaboration', state:collaboration.status, collaboration});
}
function list(...processes: ActivityProcess[]) {
  return buildRows({ processes, digests:[] }, 'process');
}
function overview(process:ActivityProcess, zh = false) {
  const actions: string[][] = [];
  const props:React.ComponentProps<typeof TaskOverview> = {
    process, zh, label:key => key, onManageGroup:(id,role) => actions.push([role,id]),
    onManageSchedule:id => actions.push(['schedule',id]),
  };
  const html = renderToStaticMarkup(React.createElement(TaskOverview,props));
  assert.deepEqual(actions, []);
  return {html, actions, props};
}

// Static markup drops handlers. Traverse this pure view's returned tree so a
// test can also check exactly which ledger a rendered control would open.
function activateButtons(tree:React.ReactNode) {
  React.Children.forEach(tree, node => {
    if (!React.isValidElement<{ children?:React.ReactNode; onClick?:() => void }>(node)) return;
    if (node.type === 'button') node.props.onClick?.();
    else activateButtons(node.props.children);
  });
}

test('one task can be reached through family, delegation and multiple distinct collaboration keys', () => {
  const parent = task('task:original', {
    family:[{taskId:'original', title:'Root', state:'done', hasDelivery:true},
      {taskId:'revision', title:'Revision', state:'active', hasDelivery:false}],
    aliases:['orchestration:orch-A','orchestration:orch-B'],
    collaboration:local, collaborations:[local,host],
  });
  const rows = list(parent, team('openteam:network-guest',guest), team('metatask:root-7i0',meta));
  const expected = ['task:revision','orchestration:orch-A','orchestration:orch-B','group:31','group:73'];
  assert.deepEqual([...taskAliases(parent)].sort(), expected.sort());
  for (const key of [parent.id, ...expected]) assert.equal(findTaskTarget(rows,key)?.process, parent);
  assert.equal(findTaskTarget(rows,'openteam:network-guest')?.process?.collaboration, guest);
  assert.equal(findTaskTarget(rows,'metatask:root-7i0')?.process?.collaboration, meta);
  for (const key of ['group:network-guest','openteam:73','group:073','shared-session','Same title','Atlas']) {
    assert.equal(findTaskTarget(rows,key), undefined);
  }
});

test('aliases fail closed on collision, independent of sort order, while exact ledger keys win', () => {
  const a = task('task:a',{aliases:['task:old','studio:shared-session','schedule:old'], collaboration:local});
  const b = task('task:b',{aliases:['task:old','orchestration:orch-A','group:31']});
  for (const rows of [list(a,b),list(b,a)]) {
    for (const key of ['task:old','orchestration:orch-A','group:31','studio:shared-session','schedule:old']) {
      assert.equal(findTaskTarget(rows,key), undefined);
    }
    const exact = list(task('task:old'))[0];
    assert.equal(findTaskTarget([...rows,exact],exact.key), exact);
  }
});

test('scope follows recorded creation and participation, independent of actor or shared Studio session', () => {
  for (const origin of ['human','studio','chat'] as const) assert.equal(taskScope(schedule(origin,false)), 'mine');
  for (const origin of ['a2a','other','unknown'] as const) assert.equal(taskScope(schedule(origin,false)), 'background');
  const rows = list(task('task:asked'), team('group:31',local),team('group:73',host),
    task('orchestration:explicit',{kind:'orchestration'}),
    team('openteam:network-guest',guest),team('metatask:root-7i0',meta),
    task('task:auto',{responsibility:{...responsibility, automatic:true}}),
    schedule('surf',true), schedule('dream',true),task('surf:2',{kind:'surf'}),task('dream:2',{kind:'dream'}),
    task('orchestration:session:old',{kind:'orchestration'}),task('studio:session:log',{kind:'studio'}),
    task('schedule:session:legacy',{kind:'schedule'}));
  const groups = groupTasks(rows);
  assert.deepEqual(groups.mine.map(r => r.key), ['task:asked','group:31','group:73','orchestration:explicit']);
  assert.deepEqual(groups.joined.map(r => r.key), ['openteam:network-guest','metatask:root-7i0']);
  assert.deepEqual(groups.background.map(r => r.key).sort(),
    ['task:auto','schedule:rule:surf','schedule:rule:dream','surf:2','dream:2'].sort());
  assert.deepEqual(groups.records.map(r => r.key).sort(),
    ['orchestration:session:old','studio:session:log','schedule:session:legacy'].sort());
  assert.equal(Object.values(groups).flat().length, rows.length);
});

test('task tier comes from the focused task card and cannot be inferred from a missing card or schedule', () => {
  const cards = new Map<string,LongTermTaskSummary>([
    ['root',{id:'root',isLongTerm:true} as LongTermTaskSummary],
    ['revision',{id:'revision',isLongTerm:false} as LongTermTaskSummary],
  ]);
  assert.equal(taskTier(task('task:root'),cards),'long');
  assert.equal(taskTier(task('task:root',{focusTaskId:'revision'}),cards),'regular');
  assert.equal(taskTier(task('task:root',{focusTaskId:'missing'}),cards),'');
  assert.equal(taskTier(task('schedule:root',{kind:'schedule'}),cards),'');
});

test('source controls use raw schedule, host, guest membership and chain IDs without conferring approval', () => {
  const sources = [local,host,guest,meta];
  for (const [i,target] of [['local','31'],['host','73'],['guest','73'],['meta','root-7i0']].entries()) {
    const {html, actions, props} = overview(team('team:' + i,sources[i]));
    assert.match(html, /Open collaboration|View MetaTask/);
    assert.doesNotMatch(html, /<textarea|<input|<form|Approve|Accept submission/);
    activateButtons(TaskOverview(props));
    assert.deepEqual(actions, [target]);
  }
  const combined = overview(task('task:owner',{collaboration:local,collaborations:[local,host]}));
  activateButtons(TaskOverview(combined.props));
  assert.deepEqual(combined.actions,[['local','31'],['host','73']]);
  const rule = overview(schedule('human',false), true);
  assert.match(rule.html,/管理定时规则与运行记录/);
  activateButtons(TaskOverview(rule.props));
  assert.deepEqual(rule.actions, [['schedule','rule:human']]);
  assert.doesNotMatch(overview(task('schedule:session:old',{kind:'schedule'})).html,/<button/);
});

test('a guest submission awaits host review while only an explicit host request invites owner action', () => {
  const participant = team('openteam:network-guest',guest);
  const hosting = team('group:73',host);
  assert.equal(taskPhase(participant),'hostReview');
  assert.equal(responsibilityText(participant,true).next,'由主办方验收');
  assert.match(overview(participant).html,/Acceptance remains with the host/);
  assert.match(overview(team('metatask:root-7i0',meta),true).html,/最近一次本地同步/);
  assert.equal(taskPhase(hosting),'review');
  assert.doesNotMatch(responsibilityText(hosting,false).next,/You/);
  const requested = {...hosting, decisions:[{...question, collaboration:host}]};
  assert.equal(taskPhase(requested),'waiting_owner');
  assert.match(responsibilityText(requested,false).next,/review in the group/);
  const refs = renderToStaticMarkup(React.createElement(TaskReferences, {
    process:task('task:root',{responsibility,collaboration:host,aliases:['orchestration:orch-B']}), zh:true,
  }));
  for (const text of ['task:root','Bot #1','GlobalMetaID global-atlas','network-host','orchestration:orch-B']) {
    assert.ok(refs.includes(text),text);
  }
});

test('worker completion, submitted files, verification, acceptance and skipped steps retain different counts', () => {
  const worker = {taskId:'a', name:'Nova', title:'Research', runState:'completed', state:'review', at:2};
  const work = task('task:a',{responsibility:{...responsibility,pendingReview:1},
    workers:([ 'submitted','verified','superseded','discarded','missing','late' ] as const)
      .map(submission => ({...worker,submission})), steps:{accepted:0,total:3,skipped:1}});
  const html = overview(work,true).html;
  assert.equal(taskPhase(work),'verifying');
  assert.match(html,/已交稿<\/span><strong>2<\/strong>/);
  assert.match(html,/复验通过<\/span><strong>1<\/strong>/);
  assert.match(html,/已验收<\/span><strong>0 \/ 3<\/strong>/);
  assert.match(html,/跳过 1 步/);
  assert.match(html,/Atlas 复核 1 份提交/);
  assert.equal(taskPhase({...work,responsibility}),'consolidating');
  assert.equal(taskPhase({...work,state:'reconciling'}),'reconciling');
  const blocked = {...work,state:'done',deliveryUnavailable:true};
  assert.equal(taskPhase(blocked),'unavailable');
  assert.equal(taskPhase({...blocked,unverifiedReport:'/old/draft.html'}),'unavailable');
  assert.match(overview(blocked,true).html,/步骤<\/span><strong>0 \/ 3<\/strong>/);
  assert.doesNotMatch(overview(blocked).html,/Completed/);
  assert.match(overview({...work,state:'done'}).html,/execution record for evidence/);
});

function taskReport(process: ActivityProcess, page: 'overview' | 'execution', zh = true) {
  const opened: string[] = [];
  const tree = TaskReport({ process, zh, page, label:key => key,
    renderFile: file => <button onClick={() => opened.push(file.path)}>{file.path.split('/').pop()}</button>,
  });
  const html = renderToStaticMarkup(tree);
  assert.deepEqual(opened, []);
  activateButtons(tree);
  return { html, opened };
}

test('the final Twin report stays separate from worker submissions and uses the complete notification outcome', () => {
  const path = '/reports/final.html';
  const outcome = 'The shipment covers 52 places. Six extra sets are still needed before all guests can be seated.';
  const p = task('task:delivery',{state:'done',steps:{accepted:3,total:3,skipped:0},
    reports:[{path:'/draft.html',label:'Earlier draft',at:1},{path,label:'Final',at:2,source:'accepted'}],
    twinAcceptance:{path,verifiedSubtasks:2,verifiedCriteria:7,outcome}});
  const [row] = buildRows({processes:[p],digests:[]},'notification');
  assert.equal(notificationEvent(row,true).message,outcome);
  assert.match(overview(p,true).html,/3 \/ 3/);
  for (const page of ['overview','execution'] as const) {
    const {html,opened} = taskReport(p,page);
    assert.deepEqual(opened,[path]);
    assert.equal(html.split(outcome).length,2);
    assert.match(html,/本地终稿 · Twin 自主验收/);
    assert.match(html,/复验了 2 份分工提交，共 7 项标准。当前文件与验收版本一致/);
    assert.doesNotMatch(html,/draft\.html|Same title|\/reports\//);
    assert.match(taskReport(p,page,false).html,/7 criteria across 2 worker submissions\. The file matches the accepted version/);
    for (const duplicate of [undefined,p.title,' final.html ']) {
      const current = {...p,twinAcceptance:{...p.twinAcceptance!,outcome:duplicate}};
      const result = taskReport(current,page);
      assert.deepEqual(result.opened,[path]);
      assert.doesNotMatch(result.html,/<strong>|Same title/);
      assert.equal(result.html.split('final.html').length,2);
    }
  }
});

test('a stale, unavailable or unverified receipt never lends its conclusion to a different file or open task', () => {
  const path = '/reports/current.html';
  const p = task('task:report',{state:'done',reports:[{path,label:'Current',at:2,source:'accepted'}],
    twinAcceptance:{path,verifiedSubtasks:1,verifiedCriteria:1,outcome:'Old conclusion'}});
  const changes: Partial<ActivityProcess>[] = [
    {state:'active'}, {state:'reconciling'}, {decisions:[question]}, {deliveryUnavailable:true},
    {blocker:{step:'Review',stepId:'r',reason:'Review pending',next:'',at:3}},
    {reports:[{...p.reports[0],path:'/other/current.html'}]}, {reports:[{...p.reports[0],source:'reviewed'}]},
    {unverifiedReport:path}, {twinAcceptance:undefined}, {localGrant:'revoked'},
  ];
  for (const change of changes) {
    const current = {...p,...change};
    const evidence = taskReport(current,'execution');
    assert.deepEqual(evidence.opened,[]);
    assert.doesNotMatch(evidence.html,/Old conclusion|Twin 自主验收|验收版本一致/);
    const result = taskReport(current,'overview');
    assert.doesNotMatch(result.html,/Old conclusion|验收版本一致/);
    if (current.twinAcceptance) assert.deepEqual(result.opened,[]);
  }
  assert.match(taskReport({...p,deliveryUnavailable:true,deliveryIssue:'changed'},'execution').html,/原件已变更/);
  const missingGrant = taskReport({...p,deliveryUnavailable:true,deliveryIssue:'authorization'},'overview');
  assert.deepEqual(missingGrant.opened, []);
  assert.match(missingGrant.html,/无法核实验收授权/);
  assert.doesNotMatch(missingGrant.html,/原件已变更|无法读取/);
  const legacy = taskReport({...p,twinAcceptance:undefined,unverifiedReport:path},'overview');
  assert.deepEqual(legacy.opened,[path]);
  assert.match(legacy.html,/未找到可核验/);
});

test('owner decisions override active work and a pending reply does not demand a second answer', () => {
  const active = task('task:a',{responsibility:{...responsibility, active:[nova],
    focus:{id:'a',title:'Focus step',status:'in_progress',assignee:nova}}});
  assert.equal(taskPhase(active),'assigned');
  assert.deepEqual(responsibilityText(active,false),{who:'Atlas',next:'Nova',focus:'Focus step'});
  const processing = {...question,replyState:'processing' as const};
  const replied = {...active,decisions:[processing]};
  assert.equal(taskPhase(replied),'processingReply');
  assert.doesNotMatch(overview(replied).html,/Focus step/);
  assert.match(responsibilityText(replied,false).next,/processing your reply/);
  const review = {...active,decisions:[processing,{...question,id:'task-review:a'}]};
  assert.equal(taskPhase(review),'waiting_owner');
  assert.match(responsibilityText(review,false).next,/review this step/);
  assert.match(responsibilityText({...active,decisions:[question]},false).next,/Notifications/);
  assert.equal(responsibilityText({...active,responsibility:{...responsibility,conflicting:true}},true).who,'多位协调者');
});

test('a parallel external dependency is never presented as the active worker assignment or the submission under review', () => {
  const external = {...responsibility,focus:{id:'wait',title:'Wait for carrier', status:'waiting_external'}};
  const waiting = task('task:parcel',{responsibility:external});
  const worker = {taskId:'draft',name:'Nova',title:'Draft timeline',runState:'running',state:'running',at:2};
  const live = {...waiting,workers:[{...worker,title:'Old attempt',runState:'completed'},worker]};
  const parallel = {...live,workers:[...live.workers,{...worker,name:'Echo',title:'Check labels',runState:'queued'}]};
  const reviewing = {...waiting,responsibility:{...external,pendingReview:1}};
  const assigned = {...waiting,responsibility:{...external,active:[nova]}};
  assert.equal(taskPhase(waiting),'waiting_external');
  assert.match(overview(waiting).html,/Wait for carrier/);
  assert.equal(taskPhase(live),'working');
  assert.match(overview(live).html,/Draft timeline/);
  assert.equal(taskPhase(reviewing),'verifying');
  assert.equal(taskPhase(assigned),'assigned');
  for (const p of [live,parallel,reviewing,assigned]) {
    assert.doesNotMatch(overview(p).html,/Wait for carrier|Old attempt/);
  }
  assert.equal(responsibilityText(parallel,false).next,'Nova, Echo');
  assert.doesNotMatch(overview(parallel).html,/Draft timeline|Check labels/);
});
