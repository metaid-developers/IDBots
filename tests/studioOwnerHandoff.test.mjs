import assert from 'node:assert/strict';
import test from 'node:test';
import { ownerHandoffCandidate, readOwnerHandoff } from '../src/main/services/studioOwnerHandoff.ts';

function fixture() {
  const worker = (id, bot, acceptedAt) => ({
    id, taskId: 'task', status: 'accepted', acceptedBy: 'owner', acceptedAt,
    preferredChannel: 'delegate_bot', assigneeMetabotId: bot,
    submission: {
      workerMetabotId: bot, workerSessionId: 'worker-' + bot, outcome: 'ready_for_review',
      artifacts: [{ kind: 'file', uri: '/workspace/' + id + '.html' }], blockers: [],
      twinVerification: { metabotId: 1, passed: true },
    },
  });
  return {
    id: 'task', stage: 'active', originChannel: 'studio', originSessionId: 'origin',
    definitionSessionId: 'different', acceptanceDelegate: false, parentTaskId: null, events: [],
    subtasks: [
      worker('one', 2, '2026-12-20T12:01:00.000Z'),
      worker('two', 3, '2026-12-20T12:00:00.000Z'),
      { id: 'last', taskId: 'task', status: 'pending', preferredChannel: 'owner_together',
        assigneeMetabotId: null, submission: null, dependsOn: ['one','two'] },
    ],
  };
}

test('owner handoff uses the supplied dependency or most recent owner acceptance, preserving the original Studio', () => {
  const task = fixture();
  const original = structuredClone(task);
  const expected = { taskId: 'task', finalStepId: 'last', approvedStepId: 'one', studioSessionId: 'origin' };
  assert.deepEqual(ownerHandoffCandidate(task), expected);
  assert.deepEqual(ownerHandoffCandidate(task, 'two'), { ...expected, approvedStepId: 'two' });
  assert.deepEqual(task, original);
  assert.equal(ownerHandoffCandidate(task, 'last'), null);
  assert.equal(ownerHandoffCandidate(task, 'unknown'), null);
  assert.equal(ownerHandoffCandidate(task, ''), null);
  task.subtasks[1].acceptedAt = task.subtasks[0].acceptedAt;
  assert.equal(ownerHandoffCandidate(task), null);
  task.events = ['two','one'].map(subtaskId => ({ subtaskId, taskId:'task', kind:'accepted', actor:'owner' }));
  assert.equal(ownerHandoffCandidate(task)?.approvedStepId, 'two');
  task.subtasks[0].acceptedAt = null;
  assert.equal(ownerHandoffCandidate(task), null);
});

test('only a root Studio task with one unclaimed owner-together step can resume', () => {
  assert.equal(ownerHandoffCandidate(null), null);
  for (const override of [
    { stage: 'paused' }, { stage: 'done' }, { stage: 'cancelled' }, { originChannel: 'botworks' },
    { originSessionId: ' ' }, { originSessionId: null }, { parentTaskId: 'other' },
    { acceptanceDelegate: true }, { acceptanceDelegate: undefined }, { finalAcceptance: 'twin_local' },
  ]) assert.equal(ownerHandoffCandidate({ ...fixture(), ...override }), null, JSON.stringify(override));
  for (const override of [
    { status: 'in_progress' }, { status: 'waiting_owner' }, { status: 'accepted' },
    { preferredChannel: 'delegate_bot' }, { preferredChannel: 'owner_external' },
    { assigneeMetabotId: 2 }, { leaseAttemptId: 'running' }, { submission: {} }, { metataskRoot: 'remote' },
    { dependsOn: ['one'] }, { dependsOn: ['one','one'] }, { dependsOn: ['one','two','missing'] },
  ]) {
    const task = fixture();
    Object.assign(task.subtasks[2], override);
    assert.equal(ownerHandoffCandidate(task, 'one'), null, JSON.stringify(override));
  }
  const task = fixture();
  task.subtasks.push({ id:'extra', taskId:'task', status:'waiting_external' });
  assert.equal(ownerHandoffCandidate(task), null);
});

test('every dependency must independently carry a verified Worker submission and an owner verdict', () => {
  for (const edit of [
    s => { s.taskId = 'other'; }, s => { s.status = 'skipped'; }, s => { s.acceptedBy = 'twin'; },
    s => { s.leaseAttemptId = 'retry'; }, s => { s.submission = null; }, s => { s.submission.outcome = 'failed'; },
    s => { s.submission.blockers = ['blocked']; }, s => { s.submission.workerMetabotId = 4; },
    s => { s.submission.twinVerification = null; }, s => { s.submission.twinVerification.passed = false; },
    s => { s.submission.twinVerification.invalidatedAt = 'later'; }, s => { s.submission.twinVerification.metabotId = 3; },
  ]) {
    const task = fixture();
    edit(task.subtasks[1]);
    assert.equal(ownerHandoffCandidate(task, 'one'), null, String(edit));
  }
});

test('recovery requires the same Studio, Twin, and exactly one pending step across the whole family', () => {
  const task = { ...fixture(), originMessageId: 'request', definitionSessionId: 'origin' };
  const blockers = [{ kind:'task', id:task.id, status:'active' }, { kind:'subtask', id:'last', status:'pending' }];
  const audit = () => ({ status: 'blocked', blockers });
  const fresh = readOwnerHandoff(task, 'one', audit);
  assert.equal(fresh.twinMetabotId, 1);
  assert.equal(readOwnerHandoff(task, undefined, audit).stamp, fresh.stamp);
  for (const change of [
    { status:'unknown' }, { truncated:true }, { blockers:[blockers[0]] },
    { blockers:[...blockers, {kind:'decision',id:'other',status:'queued'}] },
    { blockers:[blockers[0], {kind:'subtask',id:'other',status:'pending'}] },
  ]) assert.equal(readOwnerHandoff(task, 'one', () => ({...audit(), ...change})), null);
  for (const change of [{definitionSessionId:'other'}, {originMessageId:null}]) {
    assert.equal(readOwnerHandoff({...task,...change}, 'one', audit), null);
  }
  task.subtasks[1].submission.twinVerification.metabotId=8;
  assert.equal(readOwnerHandoff(task, 'one', audit), null);
});
