import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { TaskHubLink } from '../src/renderer/components/TaskHubLink';
import TaskSources from '../src/renderer/components/activityCenter/TaskSources';
import DeleteConfirmModal from '../src/renderer/components/scheduledTasks/DeleteConfirmModal';
import { collaborationRoute } from '../src/renderer/components/activityCenter/taskLens';
import { findTaskTarget } from '../src/renderer/components/activityCenter/TaskNavigation';
import { locateProcess, processLedger } from '../src/renderer/components/activityCenter/processLedger';
import type { ActivityRow } from '../src/renderer/components/activityCenter/model';
import type { TaskCollaboration } from '../src/renderer/types/taskCollaboration';
import scheduledTask, { removeTask, selectTask } from '../src/renderer/store/slices/scheduledTaskSlice';
import { groupManagementRoute } from '../src/renderer/components/groupTasks/manageTarget';
import GroupTasksView from '../src/renderer/components/groupTasks/GroupTasksView';
import { groupMenuPosition } from '../src/renderer/components/groupTasks/GroupTaskItemMenu';
import GroupTaskDetailView from '../src/renderer/components/groupTasks/GroupTaskDetailView';
import GroupTaskInfoModal from '../src/renderer/components/groupTasks/GroupTaskInfoModal';
import OpenTeamCollabDetailView from '../src/renderer/components/groupTasks/OpenTeamCollabDetailView';
import ScheduledTasksView from '../src/renderer/components/scheduledTasks/ScheduledTasksView';
import TaskRunHistory from '../src/renderer/components/scheduledTasks/TaskRunHistory';
import AllRunsHistory from '../src/renderer/components/scheduledTasks/AllRunsHistory';
import MetaTaskBoard from '../src/renderer/components/metatask/MetaTaskBoard';
import { i18nService } from '../src/renderer/services/i18n';
import type { GroupTaskDetail } from '../src/renderer/types/groupTask';
import type { OpenTeamCollabSummary } from '../src/renderer/types/openTeamCollab';
import type { ScheduledTaskRun } from '../src/renderer/types/scheduledTask';

Object.assign(globalThis, { window: { electron: { platform: 'darwin' } } });
const noop = () => {};
const view = /View task|查看任务/;
function render(element: React.ReactElement, state: object) {
  const store = configureStore({ reducer: () => state });
  return renderToStaticMarkup(<Provider store={store}>{element}</Provider>);
}

test('Group IDs, guest membership IDs and chain roots never borrow a different role on a miss', () => {
  const target = { request: 1, id: '7' };
  for (const scope of ['local','host'] as const) {
    assert.deepEqual(groupManagementRoute({...target, scope}), { kind:'group', id:7, scope });
  }
  assert.deepEqual(groupManagementRoute({...target, scope:'guest'}), { kind:'guest', id:7 });
  const pin = 'a'.repeat(64) + 'i0';
  assert.deepEqual(groupManagementRoute({...target, scope:'meta', id:pin}), { kind:'meta', id:pin });
  for (const id of ['7x', '7.0', '07', ' 7', '7e1', '0', '-7', '9007199254740993', pin]) {
    for (const scope of ['local', 'host', 'guest'] as const) {
      assert.equal(groupManagementRoute({...target,scope,id}), null);
    }
  }
  for (const id of ['', ' x', 'a'.repeat(257), 'constructor','__proto__','x\0']) {
    assert.equal(groupManagementRoute({...target,scope:'meta',id}), null);
  }
});

test('A new source target never flashes stale management controls before selection', () => {
  const target = {request:8, id:'7'};
  const schedule = render(<ScheduledTasksView manageTarget={target} />, {
    scheduledTask:{tasks:[{id:'other',name:'stale task'}],selectedTaskId:'other',viewMode:'detail'},
  });
  const group = render(<GroupTasksView manageTarget={{...target,scope:'guest'}} />, {
    groupTasks:{tasks:[], selectedTaskId:7,selectedCollabId:null},
  });
  for (const markup of [schedule,group]) {
    assert.ok(markup.includes(i18nService.t('loading')));
    assert.doesNotMatch(markup,/stale task|<button/);
  }
});

test('The task window opens each source independently of BotWorks, including create and discovery', () => {
  const state = {
    scheduledTask:{tasks:[{id:'other',name:'stale task'}],selectedTaskId:'other',viewMode:'edit'},
    groupTasks:{tasks:[],selectedTaskId:7,selectedCollabId:null},
    metatask:{selectedRootPinId:'stale root'},
  };
  const open = (target:React.ComponentProps<typeof TaskSources>['target'], fromProcess?: boolean, fromFeed?:boolean) =>
    render(<TaskSources target={target} fromProcess={fromProcess} fromFeed={fromFeed} onBack={noop} onClose={noop} onViewTask={noop}/>,state);
  for (const scope of ['schedule','local','host','guest','meta'] as const) {
    if (scope !== 'schedule') {
      assert.deepEqual(groupManagementRoute({scope,request:1}), {kind:'list',scope});
    }
    for (const id of [undefined,'7']) {
      const markup = open({scope,request:3,id});
      assert.match(markup,/Back to tasks|返回任务/);
      const fromProcess = open({scope,request:4,id},true);
      assert.match(fromProcess,/Back to processes|返回进程/);
      assert.doesNotMatch(fromProcess,/Back to tasks|返回任务/);
      assert.match(open({scope,request:5,id},false,true),/Back to notifications|返回通知/);
      assert.ok(markup.includes(i18nService.t('close')));
      assert.doesNotMatch(markup,/stale task|stale root|role="dialog"|class="draggable /);
    }
  }
  const create = open({scope:'local',request:4,action:'create'});
  assert.match(create,/role="dialog" aria-modal="true"/);
  assert.ok(create.includes(i18nService.t('groupTasksManualEntry')));
  for (const target of [
    {scope:'local',id:'7'}, {scope:'local',id:''}, {scope:'schedule'}, {scope:'meta'}, {scope:'guest'},
  ] as const) {
    assert.doesNotMatch(open({...target,request:5,action:'create'}),/role="dialog"/);
  }
});

test('DC-80: scheduling distinguishes a persistent rule from an individual run in both languages', () => {
  for (const [key, zh, en] of [
    ['trackedTask.tab.scheduled','定时规则','Scheduled rules'],
    ['scheduledTasksNewTask','新建规则','New rule'],
    ['scheduledTasksTabTasks','规则','Rules'],
    ['scheduledTasksTabHistory','运行记录','Run history'],
    ['scheduledTasksFormCreate','创建规则','Create rule'],
    ['scheduledTasksFormUpdate','更新规则','Update rule'],
    ['scheduledTasksDetail','规则详情','Rule details'],
    ['scheduledTasksRun','立即运行','Run Now'],
  ] as const) {
    assert.equal(i18nService.tIn('zh',key),zh);
    assert.equal(i18nService.tIn('en',key),en);
  }
  for (const lang of ['zh','en'] as const) {
    assert.match(i18nService.tIn(lang,'scheduledTasksDeleteConfirm'),/\{name\}/);
  }
});

test('Embedded source lists keep native controls without window chrome or a chat action', () => {
  const group = render(<GroupTasksView embedded onNewGroupTask={noop}/>, {
    groupTasks:{tasks:[{id:7,title:'Review',status:'review',createdAt:1,members:[]}],selectedTaskId:null},
  });
  for (const key of ['groupTasksModeLocal','groupTasksModeOpenTeam','groupTasksModeMetaTask','groupTasksNewTask','coworkSessionActions']) {
    assert.ok(group.includes(i18nService.t(key)),key);
  }
  const schedule = render(<ScheduledTasksView embedded/>,{
    scheduledTask:{tasks:[],viewMode:'list',selectedTaskId:null},
  });
  for (const key of ['scheduledTasksTabTasks','scheduledTasksTabHistory','scheduledTasksNewTask']) {
    assert.ok(schedule.includes(i18nService.t(key)),key);
  }
  assert.doesNotMatch(schedule+group,/class="draggable /);
  const edit = render(<ScheduledTasksView embedded/>,{
    scheduledTask:{tasks:[],viewMode:'create',selectedTaskId:null},cowork:{},
  });
  assert.match(edit,/data-task-editor=""/);
  const deletion = renderToStaticMarkup(<DeleteConfirmModal taskName="Daily" onConfirm={noop} onCancel={noop}/>);
  assert.match(deletion,/role="dialog" aria-modal="true"/);
  assert.ok(deletion.includes(i18nService.t('cancel')));
});

test('Group actions stay inside the task window when a row sits by the right or bottom edge', () => {
  const frame = {left:220,top:70,width:900,height:600};
  assert.deepEqual(groupMenuPosition(300,130,160,frame), {x:80,y:60});
  assert.deepEqual(groupMenuPosition(1100,650,160,frame), {x:712,y:432});
});

test('Native links round-trip through a merged parent by reference even across overlapping numeric IDs', () => {
  const collaborations = [
    {source:'local', role:'host', target:{kind:'group',id:7}},
    {source:'openTeam', role:'host', target:{kind:'group',id:18}},
    {source:'openTeam', role:'participant', groupId:'remote', target:{kind:'membership',id:7}},
    {source:'metaTask', role:'participant', target:{kind:'metaTask',id:'root'}},
  ] as TaskCollaboration[];
  const row = {key:'task:dc55',process:{id:'task:dc55',collaborations}} as ActivityRow;
  for (const [index,key] of ['group:7','group:18','openteam:remote','metatask:root'].entries()) {
    const [id,scope] = collaborationRoute(collaborations[index]);
    const route = groupManagementRoute({id,scope,request:index+1});
    assert.equal(route?.kind,['group','group','guest','meta'][index]);
    assert.equal(route?.kind !== 'list' && route?.id,collaborations[index].target.id);
    assert.equal(findTaskTarget([row],key),row);
  }
  assert.equal(findTaskTarget([row],'group:8'),undefined);
  assert.equal(findTaskTarget([row],'openteam:7'),undefined);
});

test('A delayed schedule deletion cannot dismiss the newly selected rule', () => {
  let state = scheduledTask(undefined,selectTask('old'));
  state = scheduledTask(state,selectTask('current'));
  state = scheduledTask(state,removeTask('old'));
  assert.equal(state.viewMode,'detail');
  assert.equal(state.selectedTaskId,'current');
  assert.equal(scheduledTask(state,removeTask('current')).viewMode,'list');
});

test('Local review controls stay with hosts, not OpenTeam guests or chat-only rooms', () => {
  function host(mode:'task'|'chat', id=7) {
    const initialDetail = { id,mode,status:'review',title:'Design',members:[],deliverables:[],checkpoints:[] } as GroupTaskDetail;
    return renderToStaticMarkup(<GroupTaskDetailView embedded taskId={7} initialDetail={initialDetail} onBack={noop} onViewTask={noop}/>);
  }
  function guest(groupMode:'task'|'chat') {
    const collab = {id:7,groupId:'teamA',groupMode,taskTitle:'Design',taskStatus:'review',status:'active'} as OpenTeamCollabSummary;
    return renderToStaticMarkup(<OpenTeamCollabDetailView embedded collab={collab} onBack={noop} onViewTask={noop}/>);
  }
  const approve = i18nService.t('groupTasksAcceptClose').replaceAll('&','&amp;');
  const hosting = host('task');
  const participating = guest('task');
  assert.doesNotMatch(hosting+participating,/class="draggable /);
  assert.match(hosting,view);
  assert.ok(hosting.includes(approve));
  assert.match(participating,view);
  assert.ok(!participating.includes(approve));
  assert.doesNotMatch(host('chat'),view);
  assert.doesNotMatch(guest('chat'),view);
  assert.doesNotMatch(host('task',8),/Design|查看任务|View task/);
});

test('A stale MetaTask root cannot render an unrelated cached detail', () => {
  const state = {metatask:{ selectedRootPinId:'wanted',details:{wanted:{rootPinId:'other',title:'wrong title'}}}};
  const html = render(<MetaTaskBoard onViewTask={noop} />,state);
  assert.doesNotMatch(html,/wrong title|查看任务|View task/);
});

test('A long group goal keeps both review actions reachable in the header and the collapsed info card', () => {
  const detail = {
    id:7,mode:'task',status:'review',title:'Review',members:[],deliverables:[],checkpoints:[],
    goal:'x'.repeat(2528),
    acceptanceSummary:{version:1,deliverables:[],conclusion:'Ready to inspect'},
  } as GroupTaskDetail;
  const show = (goal:string, actions:boolean) => renderToStaticMarkup(
    <GroupTaskInfoModal detail={{...detail,goal}} onClose={noop}
      onAccept={actions ? noop : undefined} onRework={actions ? noop : undefined}/>,
  );
  const header = renderToStaticMarkup(
    <GroupTaskDetailView embedded taskId={detail.id} initialDetail={detail} onBack={noop} onViewTask={noop}/>,
  );
  const modal = show(detail.goal!,true);
  const short = show('Short goal',false);
  const multi = show('First paragraph\r\nSecond paragraph',true);
  assert.ok(!header.includes('x'.repeat(160)));
  assert.ok(modal.includes('x'.repeat(160)+'…'));
  assert.ok(!modal.includes('x'.repeat(161)));
  assert.equal(modal.match(/aria-expanded="false"/g)?.length,2);
  assert.ok(modal.includes('Ready to inspect'));
  assert.match(multi,/First paragraph…/);
  assert.doesNotMatch(multi,/Second paragraph/);
  assert.match(short,/Short goal/);
  assert.doesNotMatch(short,/aria-expanded="false"/);
  for (const key of ['groupTasksAcceptClose','groupTasksBackToWork']) {
    const label = i18nService.t(key).replaceAll('&','&amp;');
    assert.ok(header.includes(label),key);
    assert.ok(modal.includes(label),key);
    assert.ok(!short.includes(label),key);
  }
});

test('Both history lists link to the individual execution, even without a session, and preserve the legacy fallback', () => {
  const run = {id:'run',taskId:'day-1',sessionId:'generated',status:'running',startedAt:'2026-12-20T08:01:00Z',durationMs:null} as ScheduledTaskRun;
  const history = (link?: (key:string)=>void, sessionId:string|null=run.sessionId) =>
    renderToStaticMarkup(<TaskRunHistory taskId={run.taskId} runs={[{...run,sessionId}]} hasMore={false} onViewTask={link}/>);
  const all = (link?: (key:string)=>void) => render(<AllRunsHistory onViewTask={link}/>,{
    scheduledTask:{allRuns:[{...run,taskName:'Daily',sessionId:null,status:'skipped'}]},
  });
  for (const markup of [history(noop),history(noop,null),all(noop)]) {
    assert.match(markup,/View this run|查看本次执行/);
    assert.doesNotMatch(markup,/View task|查看任务|View process|查看进程|disabled=""/);
  }
  assert.match(all(),/disabled=""/);
  assert.ok(!history(noop).includes(i18nService.t('scheduledTasksViewSession')));
  assert.ok(history().includes(i18nService.t('scheduledTasksViewSession')));
});

test('Rule and execution links have distinct labels and resolve the exact run within a shared session', () => {
  const owner = 'schedule:day-1';
  const ledger = processLedger({digests:[],processes:[{
    id:owner,kind:'schedule',title:'Daily',state:'scheduled',actor:'Nova',at:3,origin:'',reason:'',
    sessions:['shared'],logs:[],decisions:[],reports:[],
    schedule:{source:'surf',autonomous:true,live:true,oneShot:false,purpose:'',result:'',lastStatus:'completed',lastAt:3},
    runs:[1,2].map(at=>({id:'run:attempt-'+at,kind:'schedule',title:'Daily',state:'completed',actor:'Nova',at,sessionId:'shared'})),
  }]});
  const visited:string[] = [];
  for (const taskKey of [owner,'run:attempt-1','run:attempt-2','group:7','openteam:teamA','metatask:root']) {
    const link = TaskHubLink({taskKey,onViewTask:key=>visited.push(key)})!;
    assert.match(renderToStaticMarkup(link),taskKey === owner ? /View process|查看进程/
      : taskKey.startsWith('run:') ? /View this run|查看本次执行/ : view);
    link.props.onClick();
    assert.equal(visited.at(-1), taskKey);
  }
  assert.equal(locateProcess(ledger,{kind:'parent',key:visited[0]}).tab,'rules');
  for (const key of visited.slice(1,3)) {
    assert.deepEqual(locateProcess(ledger,{kind:'run',key}),{tab:'runs',id:key,owner});
  }
  assert.equal(locateProcess(ledger,{kind:'run',key:'run:missing'}).missing,true);
  assert.equal(TaskHubLink({taskKey:'schedule:day-1'}),null);
});
