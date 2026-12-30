import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import RunLog, { readRunLog } from '../src/renderer/components/activityCenter/RunLog';
import type { ActivityLog, ActivityRun } from '../src/renderer/types/activityCenter';

const start = Date.UTC(2026, 11, 20, 13, 1, 30);
const run: ActivityRun = {
  id:'run:one', kind:'schedule', state:'success', actor:'Nova', title:'Example',
  at:start + 5000, startedAt:start, endedAt:start + 5000, sessionId:'shared-session',
};
const log = (offset:number, actor:string): ActivityLog => ({
  at:start + offset, actor,
  get text(): string { throw new Error('The transcript text must never be read'); },
});
const render = (item:ActivityRun, zh = false) => renderToStaticMarkup(<RunLog run={item} zh={zh}/>);

test('initial view is collapsed and never fetches or renders a chat session', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis,'window');
  let reads = 0;
  Object.defineProperty(globalThis,'window',{configurable:true,
    value:{electron:{activityCenter:{log(){ reads++; }}}}});
  t.after(() => {
    if (previous) Object.defineProperty(globalThis,'window',previous);
    else Reflect.deleteProperty(globalThis,'window');
  });
  const html = render(run);
  assert.match(html,/<details><summary>Tool events for this run<\/summary><\/details>/);
  assert.doesNotMatch(html,/shared-session|textarea|input|button|run:one/);
  assert.match(render(run,true),/本次执行的工具事件/);
  assert.equal(reads,0);
});

test('a shared session reveals only the selected run’s tool times, including tied entries in chronological order', async () => {
  const value = await readRunLog(run, async session => {
    assert.equal(session,'shared-session');
    return {success:true,data:[
      log(5001,'tool_use'), log(5000,'tool_result'), log(4000,'tool_use'),
      log(4000,'tool_result'), log(3000,'assistant'), log(2000,'user'),
      log(1800,'thinking'), log(900,'system'), log(200,'unrecognized'),
      log(0,'tool_use'), log(-1,'tool_result'), log(NaN,'tool_use'),
    ]};
  });
  assert.deepEqual(value, {events:[
    {at:start,actor:'tool_use'}, {at:start + 4000,actor:'tool_result'},
    {at:start + 4000,actor:'tool_use'}, {at:start + 5000,actor:'tool_result'},
  ], limited:false});
});

test('invalid or incomplete windows never read a session or fall back to task times', async () => {
  let reads = 0;
  for (const delta of [
    {startedAt:undefined}, {startedAt:0}, {endedAt:undefined}, {endedAt:start}, {endedAt:start-1},
    {endedAt:Number.MAX_SAFE_INTEGER}, {startedAt:NaN}, {sessionId:''}, {sessionId:'   '},
    {sessionId:undefined}, {sessionId:'briefing:2026-12-20'},
  ]) {
    const item = {...run,...delta};
    assert.equal(await readRunLog(item,async () => { reads++; return {success:true,data:[]}; }),null);
    assert.doesNotMatch(render(item),/<details>/);
  }
  assert.equal(reads,0);
  assert.match(render({...run,endedAt:undefined,state:'running'},true),/执行尚未结束/);
});

test('a full transcript page can miss part or all of an earlier run, even when there are no tool events', async () => {
  const page = Array.from({length:80},(_,i) => log(6000-i,'user'));
  assert.deepEqual(await readRunLog(run,async () => ({success:true,data:page})),
    {events:[],limited:true});
  page[79] = log(-1,'user');
  assert.deepEqual(await readRunLog(run,async () => ({success:true,data:page})),
    {events:[],limited:false});
});

test('IPC errors never propagate their raw message to the view', async () => {
  assert.equal(await readRunLog(run,async () => ({success:false,error:'private runtime error'})),null);
  assert.equal(await readRunLog(run,async () => { throw new Error('private runtime error'); }),null);
});
