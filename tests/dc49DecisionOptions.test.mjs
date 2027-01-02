import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { acceptJointDecision } = require('../dist-electron/main/services/studioJointAcceptance.js');
const { applyStudioRuling } = require('../dist-electron/main/services/studioRuling.js');
const { buildStudioChiefOfStaffAgentTools } = require('../dist-electron/main/libs/studioChiefOfStaffAgentTools.js');

test('DC-80: a missing top-level kind and bad scope get actionable errors before a notification can be emitted', async () => {
  const calls = [];
  let enqueue;
  buildStudioChiefOfStaffAgentTools({
    sessionId:'studio', control:{
      isTwinSession: () => true,
      enqueueDecision(sid, input) {
        calls.push([sid, input]);
        return {ok:true, item:{ ...input, id:'q', status:'queued' }};
      },
    },
    tool(name, _, schema, handler) {
      if (name === 'studio_decision_enqueue') enqueue = handler;
    },
  });
  const file = { kind:'file', uri:'/project/final.html', primaryDeliverable:true };
  const card = { title:'Review', longtermTaskId:'t', longtermSubtaskId:'final', options:[{label:'Accept'}], evidence:[file] };
  for (const [patch, fields] of [
    [{}, ['kind']],
    [{kind:'blocker'}, ['kind']],
    [{kind:'unknown', evidence:[]}, ['kind']],
    [{longtermTaskId:'', longtermSubtaskId:undefined, options:[{label:'Accept',acceptSubtaskIds:['final']}]},
      ['kind','longtermTaskId','longtermSubtaskId','options[].acceptSubtaskIds']],
    [{kind:'acceptance', evidence:[file,file]}, ['evidence']],
    [{kind:'acceptance', evidence:[{...file, kind:'dir'}]}, ['evidence']],
  ]) {
    const result = await enqueue({...card,...patch});
    assert.equal(result.isError, true);
    const err = JSON.parse(result.content[0].text);
    assert.equal(err.applied,false);
    assert.equal(err.mayAdvance,false);
    assert.deepEqual(err.fields,fields);
    assert.match(err.single,/top-level kind="acceptance"/);
    assert.doesNotMatch(result.content[0].text,/project\/final/);
  }
  assert.equal(calls.length,0);
  const fixed = await enqueue({...card,kind:'acceptance'});
  assert.equal(JSON.parse(fixed.content[0].text).ok,true);
  assert.equal(calls.length,1);
  assert.equal(calls[0][1].longtermSubtaskId,'final');
  assert.equal(calls[0][1].kind,'acceptance');
});

function resolver(control) {
  let resolve;
  buildStudioChiefOfStaffAgentTools({
    sessionId: 'studio',
    control: { isTwinSession: () => true, ...control },
    tool(name, _, schema, handler) {
      if (name === 'studio_decision_resolve') resolve = handler;
    },
  });
  return resolve;
}

test('DC-57: Twin gets scope repair instructions before any unexecutable approval can be posted', async () => {
  let enqueue;
  const calls = [];
  const control = {
    isTwinSession: () => true,
    enqueueDecision(_sid, input) {
      calls.push(input);
      if (input.title === 'No submission') return { ok: false, error: 'Error: INELIGIBLE_JOINT_SUBTASK: html' };
      return { ok: true, item: { ...input, id: 'q', status: 'queued' } };
    },
  };
  buildStudioChiefOfStaffAgentTools({
    sessionId: 'studio', control,
    tool(name, _, schema, handler) {
      if (name === 'studio_decision_enqueue') enqueue = handler;
    },
  });
  const card = { kind: 'acceptance', title: 'Review', longtermTaskId: 't', longtermSubtaskId: 'a' };
  const option = { label: 'A · 一并验收（推荐）', recommended: true, acceptSubtaskIds: ['a','b'] };
  const html = [{ kind: 'file', uri: '/final.html', primaryDeliverable: true }];
  for (const [patch, code] of [
    [{ options: [{ label: option.label }] }, 'UNBOUND_JOINT'],
    [{ options: [option], evidence: html }, 'SINGLE_TARGET_ONLY'],
    [{ options: [{ ...option, label: 'A' }] }, 'INVALID_JOINT_LABEL'],
    [{ options: [{ ...option, label: '验收通过' }] }, 'INVALID_JOINT_LABEL'],
    [{ options: [option, { label: 'B · Accept' }] }, 'INVALID_JOINT_LABEL'],
    [{ options: [{ ...option, label: 'Accept both', acceptSubtaskIds: ['a','b','c'] }] }, 'INVALID_JOINT_LABEL'],
    [{ options: [option, { label: 'A · 一并验收' }] }, 'UNBOUND_JOINT'],
    [{ options: [option], title: 'No submission' }, 'INELIGIBLE_JOINT_SUBTASK'],
  ]) {
    const result = await enqueue({ ...card, ...patch });
    assert.equal(result.isError, true);
    const guidance = JSON.parse(result.content[0].text);
    assert.equal(guidance.applied, false);
    assert.match(guidance.error, new RegExp(code));
    assert.match(guidance.single, /primaryDeliverable/);
    assert.match(guidance.joint, /acceptSubtaskIds/);
  }
  assert.equal(calls.length, 1);
  for (const patch of [
    { options: [option] },
    { options: [{ label: 'Accept' }], evidence: html },
    { kind: 'decision', question: 'Accept both design constraints?', options: [{ label: 'A' }] },
  ]) {
    const result = await enqueue({ ...card, ...patch });
    assert.equal(JSON.parse(result.content[0].text).ok, true);
  }
  assert.equal(calls.length, 4);
});

test('DC-49: a layout choice cannot sign off a delivery or advance before the corrected ruling', async t => {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const db = {
    run: (query, args = []) => args.length ? sql.prepare(query).run(...args) : sql.exec(query),
    exec(query, args = []) {
      const rows = sql.prepare(query).all(...args);
      return rows.length ? [{ columns: Object.keys(rows[0]), values: rows.map(Object.values) }] : [];
    },
  };
  const save = () => {};
  const tasks = new LongTermTaskStore(db, save);
  const queue = new StudioDecisionQueueStore(db, save);
  const { id: taskId, subtasks: [layout, next] } = tasks.createUnifiedTask({
    title: 'Return summary',
    subtasks: [{ title: 'Choose layout' }, { title: 'Revise copy', dependsOnOrdinals: [1] }],
  }, 'twin').value;
  assert.ok(tasks.waitSubtask(layout.id, { kind: 'owner', note: 'A or B?' }, 'twin').ok);
  const { item } = queue.enqueue({
    kind: 'decision', twinMetabotId: 1, title: 'Pick layout', question: 'A or B?',
    longtermTaskId: taskId, longtermSubtaskId: layout.id, options: [{ label: 'A' }, { label: 'B' }],
  });
  queue.claimNextForPresentation(1, 'studio');
  for (const scope of [{ sid: 'another-session', twin: 1 }, { sid: 'studio', twin: 2 }]) {
    assert.throws(() => acceptJointDecision({ db, save, tasks, queue }, {
      ...scope, id: item.id, label: 'B', note: 'B',
    }), /JOINT_OPTION_NOT_PRESENTED/);
  }
  const resolve = resolver({
    acceptJointDecision(sid, id, label, note) {
      try {
        return { ok: true, ...acceptJointDecision({ db, save, tasks, queue }, { sid, twin: 1, id, label, note }) };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    },
    resolveDecision(_sid, id, note, action) {
      return { ok: true, ...applyStudioRuling(db, save, queue, tasks, id, note, action) };
    },
  });
  const choice = { queueItemId: item.id, resolutionNote: 'B, show summary first' };
  const before = tasks.listEvents(taskId);
  const result = await resolve({ ...choice, action: 'accept', acceptedOptionLabel: 'B' });
  assert.equal(result.isError, true);
  const error = JSON.parse(result.content[0].text);
  assert.equal(error.code, 'NO_JOINT_OPTIONS');
  assert.equal(error.queueItemId, item.id);
  assert.equal(error.mayAdvance, false);
  assert.deepEqual(error.ordinaryChoice.omit, ['acceptedOptionLabel']);
  assert.equal(error.ordinaryChoice.action, 'continue');
  assert.equal(queue.getById(item.id).status, 'presenting');
  assert.deepEqual(tasks.listEvents(taskId), before);
  assert.equal(tasks.getSubtask(layout.id).status, 'waiting_owner');
  assert.equal(tasks.getSubtask(next.id).status, 'pending');

  const corrected = await resolve({ ...choice, action: error.ordinaryChoice.action });
  assert.equal(JSON.parse(corrected.content[0].text).status, 'resolved');
  assert.equal(queue.getById(item.id).resolutionNote, choice.resolutionNote);
  assert.equal(tasks.getSubtask(layout.id).status, 'in_progress');
  assert.equal(tasks.getSubtask(next.id).status, 'pending');
  assert.equal(tasks.getTask(taskId).stage, 'active');
  const stale = await resolve({ ...choice, action: 'accept', acceptedOptionLabel: 'B' });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /JOINT_OPTION_NOT_PRESENTED/);
});

test('a joint label requires explicit acceptance and never silently selects another action', async () => {
  const calls = [];
  const resolve = resolver({
    acceptJointDecision(...args) {
      calls.push(args);
      return { ok: true, item: { id: 'q', status: 'resolved' }, acceptedTaskIds: ['one', 'two'] };
    },
    resolveDecision() { assert.fail('a joint label cannot fall through to a plain decision'); },
  });
  const args = { queueItemId: 'q', resolutionNote: 'A', acceptedOptionLabel: 'Accept both' };
  for (const action of [undefined, 'continue', 'rework', 'cancel']) {
    const rejected = await resolve({ ...args, action });
    assert.equal(rejected.isError, true);
    const error = JSON.parse(rejected.content[0].text);
    assert.equal(error.code, 'JOINT_ACTION_MISMATCH');
    assert.equal(error.mayAdvance, false);
  }
  assert.equal(calls.length, 0);
  const accepted = await resolve({ ...args, action: 'accept', resolutionNote: 'Owner accepted both drafts' });
  assert.deepEqual(JSON.parse(accepted.content[0].text).acceptedTaskIds, ['one', 'two']);
  assert.deepEqual(calls, [['studio', 'q', 'Accept both', 'Owner accepted both drafts']]);
});

test('DC-62: a refused approval gives Twin one recovery path instead of a second signing tool', async () => {
  const resolve = resolver({resolveDecision: () => ({ok:false,error:'STUDIO_EXPLICIT_OWNER_REVIEW_REQUIRED'})});
  const response = await resolve({queueItemId:'single',action:'accept',resolutionNote:'确定'});
  assert.equal(response.isError,true);
  assert.match(response.content[0].text,/still open.*Do not retry.*验收通过/);
});

test('DC-62: a superseded delivery tells Twin to park the stale card and enqueue a fresh acceptance card', async () => {
  const resolve = resolver({resolveDecision: () => ({ok:false,error:'Error: STUDIO_DELIVERY_SUPERSEDED'})});
  const response = await resolve({queueItemId:'single',action:'accept',resolutionNote:'验收通过'});
  assert.equal(response.isError,true);
  assert.match(response.content[0].text,/STUDIO_DELIVERY_SUPERSEDED.*superseded.*Do not retry accept.*studio_decision_defer.*fresh acceptance card/);
});
