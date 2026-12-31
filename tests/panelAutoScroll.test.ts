import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildPanelAutoScrollFollowSignal,
  hasPanelReplyAfter,
  panelReadingTail,
  resolvePanelScrollInteraction,
  shouldPinPanelToBottomOnUpdate,
} from '../src/renderer/features/botBrowser/panelAutoScroll';

const repoRoot = path.resolve(import.meta.dirname, '..');
const panelSource = fs.readFileSync(
  path.join(repoRoot, 'src/renderer/features/botBrowser/BotBrowserCoworkPanel.tsx'),
  'utf8',
);

test('buildPanelAutoScrollFollowSignal tracks in-place streaming delta growth even when message count stays fixed', () => {
  const s1 = buildPanelAutoScrollFollowSignal([
    { id: 'u1', content: 'hi' },
    { id: 'a1', content: 'First line', metadata: { isStreaming: true } },
  ], true);
  const s2 = buildPanelAutoScrollFollowSignal([
    { id: 'u1', content: 'hi' },
    { id: 'a1', content: 'First line\nSecond line\n' + 'x'.repeat(800), metadata: { isStreaming: true } },
  ], true);
  const s3 = buildPanelAutoScrollFollowSignal([
    { id: 'u1', content: 'hi' },
    { id: 'a1', content: 'First line\nSecond line\n' + 'x'.repeat(1600), metadata: { isStreaming: true } },
  ], true);

  assert.notEqual(s1, s2, 'streaming chunk growth must advance follow signal');
  assert.notEqual(s2, s3, 'continued long-message streaming must advance follow signal');
});

test('buildPanelAutoScrollFollowSignal ignores prepended earlier history when idle, but catches tail updates and completion', () => {
  const tail = { id: 'a1', content: 'final answer', metadata: { isStreaming: false } };
  const beforePrepend = buildPanelAutoScrollFollowSignal([
    { id: 'u1', content: 'question' },
    tail,
  ], false);
  const afterPrepend = buildPanelAutoScrollFollowSignal([
    { id: 'u0', content: 'older user' },
    { id: 'a0', content: 'older answer' },
    { id: 'u1', content: 'question' },
    tail,
  ], false);
  assert.equal(afterPrepend, beforePrepend, 'loading earlier messages must not change idle follow signal');

  const whileStreaming = buildPanelAutoScrollFollowSignal([
    { id: 'u1', content: 'question' },
    { id: 'a1', content: 'final answer', metadata: { isStreaming: true } },
  ], true);
  assert.notEqual(whileStreaming, beforePrepend, 'stream completion changes follow signal');
});

test('a resize cannot undo an upward scroll before its event or before React commits', () => {
  const viewport = { scrollTop: 1050, scrollHeight: 2100, clientHeight: 300 };
  const update = { viewport, prevScrollTop: 1800, shouldAutoScroll: true, isLoadingEarlier: false, sessionChanged: false };
  // The browser has moved, but the scroll event is still queued.
  assert.equal(shouldPinPanelToBottomOnUpdate(update), false);
  const interaction = resolvePanelScrollInteraction({ ...viewport, prevScrollTop: update.prevScrollTop, prevShouldAutoScroll: true });
  // The event ran, but an observer installed by the previous render fires.
  const reading = { ...update, prevScrollTop: interaction.nextScrollTop, shouldAutoScroll: interaction.nextShouldAutoScroll };
  assert.equal(shouldPinPanelToBottomOnUpdate(reading), false);
  assert.equal(shouldPinPanelToBottomOnUpdate({ ...reading, viewport: { ...viewport, scrollHeight: 2800 } }), false);
  assert.equal(shouldPinPanelToBottomOnUpdate({ ...reading, sessionChanged: true }), true);
});

test('a pinned reader follows growth, viewport changes and completion, except during history loads', () => {
  const viewport = { scrollTop: 1800, scrollHeight: 2400, clientHeight: 250 };
  const update = { viewport, prevScrollTop: 1800, shouldAutoScroll: true, isLoadingEarlier: false, sessionChanged: false };
  assert.equal(shouldPinPanelToBottomOnUpdate(update), true);
  assert.equal(shouldPinPanelToBottomOnUpdate({ ...update, isLoadingEarlier: true }), false);
  assert.equal(shouldPinPanelToBottomOnUpdate({ ...update, viewport: { ...viewport, scrollHeight: 2010, scrollTop: 1760 } }), true);
  assert.equal(shouldPinPanelToBottomOnUpdate({ ...update, isLoadingEarlier: true, sessionChanged: true }), true);
});

test('an invisible assistant placeholder is unread until text arrives under its existing ID', () => {
  const user = { id: 'u', type: 'user', content: 'Check the result' };
  const placeholder = { id: 'a', type: 'assistant', content: '  ' };
  const reply = { ...placeholder, content: 'Ready' };
  const tail = panelReadingTail([user, placeholder]);
  assert.equal(tail, user.id);
  assert.equal(hasPanelReplyAfter([user, placeholder], tail), false);
  assert.equal(hasPanelReplyAfter([user, reply], tail), true);
  const seen = panelReadingTail([user, reply]);
  assert.equal(hasPanelReplyAfter([user, { ...reply, content: 'Ready now' }], seen), false);
});

test('resolvePanelScrollInteraction keeps auto-scroll armed when content grows downward, and only disengages on real upward scroll', () => {
  // Content grew by 600px while scrollTop stayed at 1000 (did not scroll up):
  // must NOT kill auto-scroll!
  const onGrowth = resolvePanelScrollInteraction({
    scrollTop: 1000,
    scrollHeight: 2000,
    clientHeight: 400,
    prevScrollTop: 1000,
    prevShouldAutoScroll: true,
  });
  assert.equal(onGrowth.nextShouldAutoScroll, true);

  // User genuinely scrolls upward away from bottom: disengages auto-scroll.
  const onScrollUp = resolvePanelScrollInteraction({
    scrollTop: 850,
    scrollHeight: 2000,
    clientHeight: 400,
    prevScrollTop: 1000,
    prevShouldAutoScroll: true,
  });
  assert.equal(onScrollUp.nextShouldAutoScroll, false);
  assert.equal(onScrollUp.nextShowScrollToBottom, true);

  // User scrolls back within 96px of bottom: re-engages auto-scroll.
  const onBackToBottom = resolvePanelScrollInteraction({
    scrollTop: 1550,
    scrollHeight: 2000,
    clientHeight: 400,
    prevScrollTop: 850,
    prevShouldAutoScroll: false,
  });
  assert.equal(onBackToBottom.nextShouldAutoScroll, true);
  assert.equal(onBackToBottom.nextShowScrollToBottom, false);
});

test('a single unsolicited full-page jump during a reply does not clear reading or the cue', () => {
  const jump = { scrollTop: 1800, prevScrollTop: 1050, clientHeight: 300, scrollHeight: 2100,
    prevShouldAutoScroll: false, protectReading: true };
  assert.deepEqual(resolvePanelScrollInteraction(jump), {
    distanceToBottom: 750, nextShouldAutoScroll: false, nextShowScrollToBottom: true, nextScrollTop: 1050,
  });
  // Allow an explicit return or a gradual approach, even during streaming.
  for (const change of [{ protectReading: false }, { prevScrollTop: 1650 }, { prevShouldAutoScroll: true }]) {
    const next = resolvePanelScrollInteraction({ ...jump, ...change });
    assert.equal(next.nextShouldAutoScroll, true);
    assert.equal(next.nextScrollTop, 1800);
  }
  const partway = resolvePanelScrollInteraction({ ...jump, scrollTop: 1460 });
  assert.equal(partway.nextScrollTop, 1460);
  assert.equal(partway.nextShouldAutoScroll, false);
});

test('BotBrowserCoworkPanel mounts bottom activity/delegation status outside the scroll container so it is always visible', () => {
  const scrollerStart = panelSource.indexOf('ref={listRef}');
  const scrollToBottomSlot = panelSource.indexOf('data-slot="panel-scroll-to-bottom"');
  const bottomStatusSlot = panelSource.indexOf('data-slot="panel-bottom-status"');
  const activityIndicator = panelSource.indexOf('<AssistantActivityIndicator');
  const delegationRow = panelSource.indexOf('<PanelDelegations');
  const delegationSlot = panelSource.indexOf('data-slot="panel-delegations"');
  const component = panelSource.slice(panelSource.indexOf('const PanelDelegations ='), panelSource.indexOf('export function renderStreamingDelegations'));
  assert.ok(delegationSlot > bottomStatusSlot && delegationRow > delegationSlot);
  assert.match(component, /<PanelDelegationStatusRow\b/);
  assert.match(component, /renderStreamingDelegations\(items, openProcess\)/);
  assert.match(panelSource.slice(delegationRow, delegationRow + 240), /key=\{delegationSessionId\}/);

  assert.ok(scrollerStart !== -1, 'listRef scroller exists');
  assert.ok(scrollToBottomSlot > scrollerStart, 'scroll-to-bottom button follows scroller');
  assert.ok(bottomStatusSlot > scrollToBottomSlot, 'panel-bottom-status is mounted outside the scroller wrapper');
  assert.match(panelSource.slice(scrollToBottomSlot, bottomStatusSlot), /<\/button>[\s\S]*?<\/div>/);
  assert.ok(activityIndicator > bottomStatusSlot, 'AssistantActivityIndicator renders inside pinned bottom status');
  assert.ok(delegationRow > bottomStatusSlot, 'PanelDelegationStatusRow renders inside pinned bottom status');
});
