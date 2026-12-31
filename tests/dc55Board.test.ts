import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ActivityDecision, ActivityProcess, ScheduleContext } from '../src/renderer/types/activityCenter';
import TaskBoard, { boardLanes } from '../src/renderer/components/activityCenter/TaskBoard';
import { buildRows } from '../src/renderer/components/activityCenter/model';

const at = Date.UTC(2026, 11, 18, 10);
function task(id: string, state: string, fields: Partial<ActivityProcess> = {}): ActivityProcess {
  return { id, state, title: id, actor: 'Atlas', kind: 'task', origin: 'Studio', reason: '', at,
    sessions: [], logs: [], decisions: [], reports: [], ...fields };
}
function list(processes: ActivityProcess[]) {
  return buildRows({ processes, digests: [] }, 'process');
}
function groups(...tasks: ActivityProcess[]) {
  return boardLanes(list(tasks)).map(g => [g.lane.key, ...g.tasks.map(p => p.id)]);
}
function render(tasks: ActivityProcess[], zh = false) {
  return renderToStaticMarkup(createElement(TaskBoard, { rows:list(tasks), zh, label:key => key,
    onSelect:() => assert.fail('Rendering is read only') }));
}
const question: ActivityDecision = { id: 'change', title: 'Change', question: 'Allow new scope?',
  background: '', progress: '', recommendation: '', next: '', at, report: '' };
const processing = { ...question, question: 'Already answered', replyState: 'processing' as const };

test('a step sharing its task name shows the actual review file once, while separate step names survive',()=>{
  const item = task('Paper class','active',{
    reports:[{path:'/work/LS73.html',label:'Sheet',at}],
    decisions:[{...question, id:'task-review:s',stepId:'s',targets:[{taskId:'t',stepId:'s'}],
      title:'Paper class',question:'待你验收 · Paper class',reviewRequested:true,previewOnly:'/work/LS73.html'}]});
  const ui=render([item],true);
  assert.match(ui,/待你验收 · LS73.html/);
  assert.doesNotMatch(ui,/待你验收 · Paper class|\/work\//);
  item.decisions[0].question='待你验收 · Materials';
  assert.match(render([item],true),/待你验收 · Materials/);
});

test('only current owner choices and explicit blockers require me, even after replies or closure', () => {
  const tasks = [
    task('reply', 'waiting_owner', {decisions: [processing]}),
    task('ask', 'done', {decisions: [processing, {...question, replyState:'unresolved'}]}),
    task('error', 'failed', {blocker:{step: 'Plan', stepId: 'x', reason: 'Quota exhausted', next: '', at}}),
    task('history', 'done', {followUps:[{at, summary: 'Check old file'}]}),
  ];
  assert.deepEqual(groups(...tasks), [['owner', 'ask', 'error'], ['waiting', 'reply'], ['closed', 'history']]);
  const markup = render(tasks);
  assert.match(markup, /Allow new scope/);
  assert.match(markup, /Quota exhausted/);
  assert.doesNotMatch(markup, /Already answered|Check old file/);
  assert.match(markup, /Needs me/);
});

test('an active worker outranks a parallel external dependency and a host review stays with the host', () => {
  const focus = {id: 'a', status:'waiting_external', title: 'Waiting for a quote'};
  const responsibility = { channel:'studio', pendingReview:0, focus, active:[] };
  const work = task('building', 'active', {responsibility,
    workers:[{taskId: 'b', name:'Nova', title:'Build', state:'active', runState:'running', at}]});
  const guest = task('guest', 'review', {kind:'collaboration', collaboration: {
    target: {kind:'membership',id:7}, role:'participant', source:'openTeam', status:'review', localBots:['Echo'],
  }});
  const review = task('review', 'active', {responsibility:{...responsibility, pendingReview:1}});
  const wait = task('quote','active',{responsibility});
  assert.deepEqual(groups(work, guest, review, wait), [['running', 'building'], ['waiting', 'guest', 'review', 'quote']]);
  assert.match(render([guest], true), /由主办方验收/);
  assert.match(render([guest]), /OpenTeam/);
  assert.match(render([guest]), /Echo/);
  assert.match(render([work]), /Nova/);
  assert.doesNotMatch(render([work]), /Waiting for a quote/);
  assert.match(render([work]), /Build/);
  assert.match(render([review]), /Atlas · review/);
  assert.doesNotMatch(render([guest, review, wait]), /Needs me/);
});

test('background schedules retain their rule state, historical hints and retries never become owner actions', () => {
  const schedule: ScheduleContext = {source:'surf', autonomous:true, oneShot:false, purpose:'Watch for parcels',
    historicalRequest:'Old request', result:'Old run', lastStatus:'completed', lastAt:at};
  const daily = task('daily','scheduled',{kind:'schedule',schedule,next:at + 60000});
  const run = task('running','running',{kind:'schedule',schedule});
  const once = task('once','stopped',{kind:'schedule',at:at+1,schedule:{...schedule,oneShot:true}});
  const dream = task('proposal','completed',{kind:'dream',reviews:[{at,title:'Practice',reviewer:'Atlas',
    disposition:'retry',risk:'hint',reason:'',conclusion:''}]});
  const closed = task('archived','completed',{kind:'dream',reviews: [{...dream.reviews![0], disposition:'archive'}]});
  assert.deepEqual(groups(daily, run, once, dream, closed),
    [['running', 'running'], ['waiting', 'proposal', 'daily'], ['closed', 'once', 'archived']]);
  const html = render([daily, run, once, dream], true);
  assert.match(html, /下次运行/);
  assert.match(html, /尚待复核/);
  assert.doesNotMatch(html, /Old request|等我处理/);
});

test('a single closed lane keeps all seven cards, verified file names and skipped steps separate', () => {
  const path = '/private/work/accepted.html';
  const first = task('DC-54', 'done', { at:at+1, reports:[
    {path:'/private/draft.html',at,label:'draft',source:'pastDecision'}, {path,at,label:'file',source:'accepted'}],
    steps:{accepted:3, skipped:1, total:4}, twinAcceptance:{path,verifiedCriteria:2,verifiedSubtasks:3} });
  const archive = [...Array.from({length:6},(_,i) => task('Older ' + i, 'done')), first];
  const html = render(archive);
  assert.match(html, /data-lanes="1"/);
  assert.equal(html.match(/class="tb-card"/g)?.length,7);
  assert.ok(html.indexOf('DC-54') < html.indexOf('Older 0'));
  assert.match(html, /Accepted by Twin/);
  assert.match(html, /accepted.html/);
  assert.match(html, /accepted 3\/4 · skipped 1/);
  assert.doesNotMatch(html, /draft|private|draggable/);
  const unavailable = render([{...first, deliveryUnavailable:true, deliveryIssue:'missing'}]);
  assert.doesNotMatch(unavailable, /accepted.html|Accepted by Twin/);
  assert.match(unavailable, /Original file not found/);
  const noGrant = render([{...first, deliveryUnavailable:true, deliveryIssue:'authorization'}]);
  assert.match(noGrant, /Could not verify acceptance authorization/);
  assert.doesNotMatch(noGrant, /accepted.html|Accepted by Twin|accepted 3\/4|file changed/i);
});

test('history is paged independently and never obscures an owner task or silently changes the count', () => {
  const html = render([task('urgent', 'waiting_owner',{decisions:[question]}),
    ...Array.from({length:46},(_,i) => task('Record ' + i,'completed',{kind:'studio'}))]);
  assert.equal(html.match(/class="tb-card"/g)?.length,25);
  assert.match(html, /<span>46<\/span>/);
  assert.match(html, /22 left/);
  assert.match(html, /urgent/);
  assert.doesNotMatch(render([]), /<button/);
});
