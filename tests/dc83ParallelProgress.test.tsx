import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ActivityProcess } from '../src/renderer/types/activityCenter';
import TaskBoard, { boardLanes } from '../src/renderer/components/activityCenter/TaskBoard';
import { TaskOverview } from '../src/renderer/components/activityCenter/TaskOverview';
import { ProcessRowContent } from '../src/renderer/components/activityCenter/ProcessInspector';
import { buildRows } from '../src/renderer/components/activityCenter/model';
import { taskPhase } from '../src/renderer/components/activityCenter/taskLens';

type Worker = NonNullable<ActivityProcess['workers']>[number];
const first: Worker = { taskId:'expo', name:'Mark V', title:'Badge count', state:'running', runState:'running', at:1 };
const second: Worker = { ...first, name:'Mark VI', title:'Floor timing' };
function task(workers: Worker[], pendingReview=0): ActivityProcess {
  return { id:'task:expo', kind:'task', title:'Opening checklist', state:'active', actor:'Mark IV', origin:'Studio',
    at:1, reason:'', decisions:[], reports:[], sessions:[], logs:[], workers,
    steps:{ accepted:0, total:3, skipped:0 },
    responsibility:{ channel:'studio', pendingReview, active:[],
      focus:{ id:'a', status:'in_progress', title:'Badge count' } } };
}
function views(process:ActivityProcess, zh=true) {
  const label = (key:string) => key;
  const rows = buildRows({ processes:[process], digests:[] }, 'process');
  const noop = () => assert.fail('Unexpected action');
  return {
    lane:boardLanes(rows)[0].lane.key,
    board:renderToStaticMarkup(<TaskBoard rows={rows} zh={zh} label={label} onSelect={noop}/>),
    process:renderToStaticMarkup(<ProcessRowContent process={process} label={label} zh={zh}/>),
    detail:renderToStaticMarkup(<TaskOverview process={process} label={label} zh={zh} onManageGroup={noop} onManageSchedule={noop}/>),
  };
}

test('DC-83: parallel work never inherits one unfinished title or promises already active work next', () => {
  const { board, detail, process, lane } = views(task([first,second]));
  assert.equal(lane,'running');
  for (const html of [board, detail, process]) {
    assert.match(html,/执行中 · Mark V、Mark VI/);
    assert.doesNotMatch(html,/接下来|Badge count|Floor timing/);
  }
  assert.match(detail,/已验收.*0.*3/);
});

test('a submitted first step cannot describe the other worker in the board, details or process list', () => {
  const submitted: Worker = {...first, state:'review', runState:'completed', submission:'submitted'};
  const { board, detail, process } = views(task([submitted,second],1));
  for (const html of [board, detail, process]) {
    assert.match(html,/Floor timing/);
    assert.doesNotMatch(html,/接下来|Badge count|Mark V(?!I)/);
  }
  assert.match(detail,/执行中 · Mark VI/);
  assert.match(detail,/已交稿.*1/);
  assert.doesNotMatch(views(task([submitted,{...second,title:''}],1)).detail,/Badge count/);
  const review = task([submitted],1);
  assert.equal(taskPhase(review),'verifying');
  assert.match(views(review).detail,/Mark IV 复核 1 份提交/);
  assert.doesNotMatch(views(review).detail,/接下来|执行中/);
});

test('queued work and live work remain distinct, even during a retry by the same bot', () => {
  const queued = {...second,runState:'queued'};
  const only = task([queued]);
  assert.equal(taskPhase(only),'queued');
  assert.equal(views(only).lane,'running');
  assert.match(views(only).detail,/已排队 · Mark VI/);
  const mixed = task([first,queued,{...first,runState:'completed', title:'Earlier attempt'}]);
  const {board, detail, process} = views(mixed,false);
  for (const html of [board,detail,process]) {
    assert.match(html,/Working · Mark V \/ Queued · Mark VI/);
    assert.doesNotMatch(html,/Earlier attempt|Next ·/);
  }
  mixed.blocker={step:'Floor',stepId:'b',reason:'Needs approval',at:2,next:''};
  assert.equal(views(mixed).lane,'owner');
  assert.doesNotMatch(views(mixed).detail,/执行中|已排队/);
});
