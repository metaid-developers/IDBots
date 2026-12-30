import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ActivityDecision, ActivityProcess, ScheduleContext, TwinActivityNote } from '../src/renderer/types/activityCenter';
import type { ActivityRow } from '../src/renderer/components/activityCenter/model';
import BackgroundSummary, { filterBackground, validBackgroundFilter } from '../src/renderer/components/activityCenter/BackgroundSummary';

const at = Date.UTC(2026, 11, 19, 11);
function row(id: string, botId: number | undefined, state: string, schedule: Partial<ScheduleContext> = {},
    props: Partial<ActivityProcess> = {}): ActivityRow {
  const p: ActivityProcess = {
    id, state, title:id, actor:'Nova', kind:'schedule', origin:'Bot', reason:'', at,
    sessions:[], logs:[], decisions:[], reports:[],
    schedule:{ botId, source:'surf', autonomous:true, oneShot:false, purpose:'Check', result:'',
      lastStatus:'completed', lastAt:at, ...schedule }, ...props,
  };
  return { key:id, process:p, section:'automatic', at };
}
function keys(rows: ActivityRow[], value = '') {
  return filterBackground(rows, value).map(r => r.key);
}
function render(rows: ActivityRow[], value = '', zh = false) {
  return renderToStaticMarkup(createElement(BackgroundSummary, {
    rows, value, zh, onChange:() => assert.fail('Rendering must not select filters'),
  }));
}

test('the displayed capacity counts only live autonomous rules and never hides an over-limit backlog', () => {
  const rows = [row('a',2,'scheduled'),row('b',2,'running',{source:'dream'}),
    row('done',2,'stopped'),row('c',2,'scheduled',{autonomous:false,source:'human'})];
  const view = (ruleLimit:number) => renderToStaticMarkup(createElement(BackgroundSummary, {
    rows, ruleLimit, value:'', zh:true, onChange:() => assert.fail(),
  }));
  assert.match(view(2),/生效 2 \/ 2.*暂缓新增/);
  assert.match(view(1),/生效 2 \/ 1.*暂缓新增/);
  assert.doesNotMatch(view(3),/暂缓新增/);
});

test('separate rule state from the last run and retain non-autonomous and unknown background records', () => {
  const rows = [
    row('expired', 7, 'scheduled', {live:false}),
    row('recurring', 7, 'scheduled', {live:true, lastStatus:'failed'}),
    row('running', 7, 'running', {live:false}),
    row('oldOnce', 7, 'stopped', {oneShot:true}),
    row('legacy', 7, 'scheduled'),
    row('explicit', 7, 'stopped', {autonomous:false, source:'studio'}),
    row('unknown', undefined, 'unknown'),
    row('other', undefined, 'done', {}, {kind:'task',schedule:undefined}),
    row('missing', undefined, 'stopped', {}, {schedule:undefined}),
  ];
  assert.deepEqual(keys(rows), ['recurring', 'running', 'legacy', 'explicit', 'unknown', 'other', 'missing']);
  assert.deepEqual(keys(rows, 'past'), ['expired', 'oldOnce']);
  assert.deepEqual(keys(rows, 'bot:7'), ['recurring', 'running', 'legacy', 'explicit']);
  assert.deepEqual(keys(rows, 'past:7'), ['expired', 'oldOnce']);
  assert.deepEqual([...keys(rows),...keys(rows,'past')].sort(), rows.map(r => r.key).sort());
});

test('closed autonomous rules keep real decisions and Twin reviews visible without reviving archived hints', () => {
  const decision: ActivityDecision = {at, id:'a', question:'Approve?', title:'Question', background:'',
    progress:'', recommendation:'', next:'', report:''};
  const review: TwinActivityNote = {at, title:'note', reviewer:'Atlas', risk:'hint', disposition:'pending',
    reason:'', conclusion:''};
  const rows = [
    row('owner', 7, 'stopped', {}, {decisions:[decision]}),
    row('processing', 7, 'stopped', {}, {decisions:[{...decision, replyState:'processing'}]}),
    row('blocked', 7, 'stopped', {}, {blocker:{step:'a', stepId:'a', at, reason:'', next:''}}),
    row('pending', 7, 'stopped', {}, {reviews:[review]}),
    row('retry', 7, 'stopped', {}, {reviews:[{...review, disposition:'retry'}]}),
    row('unresolved', 7, 'stopped', {}, {reviews:[{...review, disposition:'unresolved'}]}),
    row('archive', 7, 'stopped', {}, {reviews:[{...review, disposition:'archive'}]}),
    row('guidance', 7, 'stopped', {}, {reviews:[{...review, disposition:'guidance'}]}),
    row('historical', 7, 'stopped', {historicalRequest:'Old request'}, {followUps:[{at,summary:'Past hint'}]}),
  ];
  assert.deepEqual(keys(rows), ['owner', 'processing', 'blocked', 'pending', 'retry', 'unresolved']);
  assert.deepEqual(keys(rows, 'past'), ['archive', 'guidance', 'historical']);
  const html = render(rows);
  assert.match(html, /Live 0/);
  assert.doesNotMatch(html, /Old request|Past hint|Approve/);
});

test('two bots sharing a name filter by numeric identity only, including proven surf and dream identities', () => {
  const rows = [
    row('a', 7, 'scheduled'), row('b', 8, 'scheduled'), row('unknown', undefined, 'scheduled'),
    row('surf:7', undefined, 'done', {}, {kind:'surf',schedule:undefined}),
    row('dream:8', undefined, 'done', {}, {kind:'dream',schedule:undefined}),
    row('dream:0x8', undefined, 'done', {}, {kind:'dream',schedule:undefined}),
    row('a-past', 7, 'stopped'), row('b-past', 8, 'stopped'),
  ];
  assert.deepEqual(keys(rows, 'bot:7'), ['a', 'surf:7']);
  assert.deepEqual(keys(rows, 'bot:8'), ['b', 'dream:8']);
  assert.deepEqual(keys(rows, 'past:8'), ['b-past']);
  for (const bad of ['bot:Nova','bot:0','bot:07','past:12','bot:1.1']) {
    assert.equal(validBackgroundFilter(rows, bad), false);
    assert.deepEqual(keys(rows,bad), keys(rows));
  }
  const html = render(rows,'bot:7');
  assert.match(html, /Nova #7/);
  assert.match(html, /Nova #8/);
  assert.equal(html.match(/aria-pressed="true"/g)?.length, 2);
});

test('source totals and nearest run exclude dormant and already running timers', () => {
  const rows = [
    row('a', 7, 'scheduled', {}, {next:at + 3600000}),
    row('b', 7, 'scheduled', {source:'dream'}, {next:at}),
    row('c', 7, 'running', {}, {next:at - 100000}),
    row('d', 7, 'stopped', {source:'dream'}, {next:at - 3600000}),
  ];
  const html = render(rows, '', true);
  const next = new Intl.DateTimeFormat('zh-CN', {month:'numeric', day:'numeric',
    hour:'2-digit', minute:'2-digit', hour12:false}).format(at);
  assert.ok(html.includes('冲浪 2 · 梦境 1 · 下次 ' + next));
  assert.match(html, /生效 3/);
  assert.match(html, /历史 1/);
  const past = render(rows, 'past');
  assert.match(past, /Dream 1/);
  assert.doesNotMatch(past, /Surf 2|Next /);
});

test('all-dormant unknown bots remain accessible, and deleted filters recover on refresh', () => {
  const rows = [row('old', undefined, 'completed')];
  assert.deepEqual(keys(rows), []);
  assert.match(render(rows), /Past rules/);
  assert.deepEqual(keys(rows, 'past'), ['old']);
  const current = [row('only', 6, 'scheduled')];
  assert.equal(validBackgroundFilter(current,'past'), false);
  assert.deepEqual(keys(current,'past'), ['only']);
  assert.equal(render([]), '');
});
