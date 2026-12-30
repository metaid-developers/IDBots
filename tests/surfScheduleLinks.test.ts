import assert from 'node:assert/strict';
import test from 'node:test';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildRows } from '../src/renderer/components/activityCenter/model';
import { DerivedSchedules } from '../src/renderer/components/activityCenter/TaskOverview';

test('a surf links only its own schedules, including future tasks without runs', t => {
  const before = globalThis.React;
  Object.assign(globalThis,{React});
  t.after(() => { Object.assign(globalThis,{React:before}); });
  const surf = { id:'surf:3', kind:'surf' as const, actor:'Echo', title:'Surf', at:200, state:'done',
    logs:[], decisions:[], sessions:['new','old'], reports:[], origin:'Surf', reason:'' };
  const planned = (title: string, sourceSessionId: string, hour: number) => ({
    ...surf, at:100, kind:'schedule' as const, id:'schedule:' + title, title, sessions:[], state:'scheduled',
    sourceId:surf.sessions.includes(sourceSessionId) ? surf.id : undefined, next:new Date(2026,11,23,hour,30).getTime(),
    schedule:{source:'surf' as const, sourceSessionId, autonomous:true, oneShot:true,
      lastStatus:'', lastAt:0, result:'', purpose:''},
  });
  const snapshot = {digests:[], processes:[surf,planned('Later','new',17),planned('Sooner','old',10),
    planned('Same Bot name','different',9),planned('Missing source','',8)]};
  const article = renderToStaticMarkup(createElement(DerivedSchedules, {
    source:surf, all:snapshot.processes, zh:true, label:id => id, onSelect:() => assert.fail(),
  }));
  assert.match(article,/Sooner.*10:30.*Later.*17:30/s);
  assert.doesNotMatch(article,/Same Bot name|Missing source/);
  assert.deepEqual(buildRows(snapshot,'notification'),[]);
});
