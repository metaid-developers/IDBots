import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INITIAL_RENDERED_MESSAGE_COUNT,
  LOAD_OLDER_SCROLL_TOP_PX,
  MESSAGE_WINDOW_STEP,
  computePrependScrollTop,
  createInitialMessageWindow,
  expandMessageWindow,
  resolveMessageWindow,
  shouldAutoExpandOlderWindow,
} from '../src/mobile/app/chat/messageWindow.ts';

function makeMessages(count: number, prefix = 'm') {
  return Array.from({ length: count }, (_, idx) => ({ id: `${prefix}-${idx}` }));
}

test('short transcripts render without slicing or copying', () => {
  const msgs = makeMessages(25);
  const state = createInitialMessageWindow('s1');
  const resolved = resolveMessageWindow(msgs, state);
  assert.equal(resolved.rendered, msgs);
  assert.equal(resolved.hiddenCount, 0);
  assert.equal(resolved.startIndex, 0);
});

test('long transcripts initially render the latest INITIAL_RENDERED_MESSAGE_COUNT messages', () => {
  const msgs = makeMessages(120);
  const state = createInitialMessageWindow('s1');
  const resolved = resolveMessageWindow(msgs, state);
  assert.equal(resolved.rendered.length, INITIAL_RENDERED_MESSAGE_COUNT);
  assert.equal(resolved.hiddenCount, 120 - INITIAL_RENDERED_MESSAGE_COUNT);
  assert.equal(resolved.rendered[0].id, `m-${120 - INITIAL_RENDERED_MESSAGE_COUNT}`);
  assert.equal(resolved.rendered.at(-1)?.id, 'm-119');
});

test('expandMessageWindow reveals older batches and anchors top message against bottom appends', () => {
  const msgs = makeMessages(120);
  let state = createInitialMessageWindow('s1');

  state = expandMessageWindow(msgs, state);
  let resolved = resolveMessageWindow(msgs, state);
  assert.equal(resolved.rendered.length, INITIAL_RENDERED_MESSAGE_COUNT + MESSAGE_WINDOW_STEP);
  assert.equal(resolved.startIndex, 40);
  assert.equal(resolved.rendered[0].id, 'm-40');

  // New message arrives at bottom while user is scrolled up reading older history:
  // anchorId keeps m-40 at the top so no older message unmounts above the viewport.
  const withAppended = [...msgs, { id: 'm-120' }, { id: 'm-121' }];
  resolved = resolveMessageWindow(withAppended, state);
  assert.equal(resolved.startIndex, 40);
  assert.equal(resolved.rendered[0].id, 'm-40');
  assert.equal(resolved.rendered.at(-1)?.id, 'm-121');

  // Expanding again reaches the very start of the transcript.
  state = expandMessageWindow(withAppended, state);
  resolved = resolveMessageWindow(withAppended, state);
  assert.equal(resolved.hiddenCount, 0);
  assert.equal(resolved.rendered[0].id, 'm-0');
});

test('expanding after server-side older page prepend reveals one step above the previous top', () => {
  const initial = makeMessages(80, 'new');
  let state = createInitialMessageWindow('s1');
  state = expandMessageWindow(initial, state); // reaches index 0 -> anchorId = 'new-0'
  assert.equal(resolveMessageWindow(initial, state).hiddenCount, 0);

  // Server prepends 100 older messages.
  const combined = [...makeMessages(100, 'old'), ...initial];
  // Before expanding, anchorId ('new-0') is at index 100, so expanding moves up by MESSAGE_WINDOW_STEP.
  state = expandMessageWindow(combined, state);
  const resolved = resolveMessageWindow(combined, state);
  assert.equal(resolved.startIndex, 100 - MESSAGE_WINDOW_STEP);
  assert.equal(resolved.rendered[0].id, `old-${100 - MESSAGE_WINDOW_STEP}`);
  assert.equal(resolved.hiddenCount, 100 - MESSAGE_WINDOW_STEP);
});

test('shouldAutoExpandOlderWindow and computePrependScrollTop guard boundaries', () => {
  assert.equal(shouldAutoExpandOlderWindow(0, 10), true);
  assert.equal(shouldAutoExpandOlderWindow(LOAD_OLDER_SCROLL_TOP_PX, 10), true);
  assert.equal(shouldAutoExpandOlderWindow(LOAD_OLDER_SCROLL_TOP_PX + 1, 10), false);
  assert.equal(shouldAutoExpandOlderWindow(0, 0), false);

  assert.equal(computePrependScrollTop(40, 2000, 3500), 1540);
  assert.equal(computePrependScrollTop(40, 2000, 1800), 40);
});
