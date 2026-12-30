import test from 'node:test';
import assert from 'node:assert/strict';
import { findTaskTarget } from '../src/renderer/components/activityCenter/TaskNavigation';
import type { ActivityRow } from '../src/renderer/components/activityCenter/model';
import { countLongTermTasksAwaitingOwner } from '../src/renderer/utils/trackedTaskAttention';
import type { LongTermBoard } from '../src/renderer/types/longTermTask';

test('A pending reply quiets only the corresponding badge, never parallel owner work', () => {
  const board = {cards:[{stage:'active',column:'waiting_owner',currentSubtaskId:'step',currentSubtaskStatus:'waiting_owner',
    counts:{waiting_owner:1},studioDecisions:[{id:'id',stepId:'step',replyState:'processing'}]}]} as LongTermBoard;
  assert.equal(countLongTermTasksAwaitingOwner(board),0);
  board.cards[0].counts.waiting_owner = 2;
  assert.equal(countLongTermTasksAwaitingOwner(board),1);
  board.cards[0].counts.waiting_owner = 1;
  board.cards[0].studioDecisions![0].replyState = 'unresolved';
  assert.equal(countLongTermTasksAwaitingOwner(board),1);
});

test('Task navigation prefers the exact task and locates rework under its parent when folded', () => {
  const root = {key:'task:root',process:{family:[{taskId:'child'}]}} as ActivityRow;
  const child = {key:'task:child'} as ActivityRow;
  assert.equal(findTaskTarget([root,child],child.key),child);
  assert.equal(findTaskTarget([root],child.key),root);
  assert.equal(findTaskTarget([root],'task:chil'),undefined);
});

test('A missing decision must not be replaced by another decision from the same task', () => {
  const rows = [{key:'decision:a'},{key:'decision:b'}] as ActivityRow[];
  assert.equal(findTaskTarget(rows,'decision:b'),rows[1]);
  assert.equal(findTaskTarget(rows,'decision:c'),undefined);
});
