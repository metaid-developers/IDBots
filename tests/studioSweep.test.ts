import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { hasPanelReplyAfter, resolvePanelScrollInteraction, shouldPinPanelToBottomOnUpdate } from '../src/renderer/features/botBrowser/panelAutoScroll';
import { createStudioSweep, studioSweepIndex } from '../src/renderer/features/botBrowser/studioSweep';

const row = (id: string, isStreaming = false) => ({ id, content: id, metadata: { isStreaming } });

test('a sweep is a local boundary and never mutates the transcript', () => {
  const rows = Object.freeze([row('question'), row('reply')]);
  const fold = createStudioSweep('nova', rows, false);
  assert.deepEqual(fold, { sessionId: 'nova', afterId: 'reply' });
  assert.equal(studioSweepIndex(fold, 'nova', rows), 2);
  assert.deepEqual(rows, [row('question'), row('reply')]);
  assert.equal(createStudioSweep('nova', [], false), null);
  assert.equal(createStudioSweep(null, rows, false), null);
});

test('paging, chapter inserts and a repeat sweep keep the newest messages below a single fold', () => {
  const rows = [row('question'), row('reply')];
  const fold = createStudioSweep('nova', rows, false);
  const expanded = [row('older'), rows[0], row('divider'), rows[1], row('new')];
  assert.deepEqual(expanded.slice(studioSweepIndex(fold, 'nova', expanded)), [row('new')]);
  const moved = createStudioSweep('nova', expanded, false);
  assert.equal(studioSweepIndex(moved, 'nova', expanded), expanded.length);
  assert.deepEqual(createStudioSweep('nova', expanded, false), moved);
});

test('streaming in place, including the final delta, stays on the fresh page', () => {
  const rows = [row('earlier'), row('reply', true)];
  const fold = createStudioSweep('nova', rows, true);
  assert.equal(studioSweepIndex(fold, 'nova', rows), 1);
  const completed = [rows[0], { ...row('reply'), content: 'final answer' }];
  assert.equal(studioSweepIndex(fold, 'nova', completed), 1);
  assert.equal(createStudioSweep('nova', [row('reply', true)], true), null);
  assert.equal(createStudioSweep('nova', rows, false)?.afterId, 'reply');
});

test('a missing anchor or another conversation cannot hide messages', () => {
  const rows = [row('shared-id')];
  const fold = createStudioSweep('nova', rows, false);
  assert.equal(studioSweepIndex(fold, 'iris', rows), 0);
  assert.equal(studioSweepIndex(fold, null, rows), 0);
  assert.equal(studioSweepIndex(fold, 'nova', [row('replacement')]), 0);
  assert.equal(studioSweepIndex(null, 'nova', rows), 0);
});

test('Studio header uses a viewport-only action to the left of history', () => {
  const root = '../src/renderer/';
  const sidebar = readFileSync(new URL(root + 'components/Sidebar.tsx', import.meta.url), 'utf8');
  const panel = readFileSync(new URL(root + 'features/botBrowser/BotBrowserCoworkPanel.tsx', import.meta.url), 'utf8');
  assert.match(sidebar, /data-slot="studio-sweep"[\s\S]*?<StudioSweepIcon [\s\S]*?data-slot="cowork-toggle-history"[\s\S]*?<StudioHistoryIcon /);
  const action = panel.match(/useImperativeHandle\(sweepRef,([\s\S]*?)\}, \[/)?.[1];
  assert.ok(action);
  assert.match(action, /setSweep\(createStudioSweep/);
  assert.doesNotMatch(action, /Service\.|dispatch\(|localStorage|sessionStorage|\.reset\(|\.clear\(/);
  assert.match(panel, /visibleMessages\.map\(renderMessage\)/);
  assert.match(panel, /data-slot="studio-sweep-boundary"/);
});

test('reading above a swept page survives streaming, layout changes and completion until returning to the bottom', () => {
  const viewport = { prevScrollTop: 900, scrollHeight: 1600, clientHeight: 700, prevShouldAutoScroll: true };
  const up = resolvePanelScrollInteraction({ ...viewport, scrollTop: 300 });
  const policy = { viewport: { ...viewport, scrollTop: up.nextScrollTop }, prevScrollTop: up.nextScrollTop,
    shouldAutoScroll: up.nextShouldAutoScroll, sessionChanged: false, isLoadingEarlier: false };
  assert.equal(shouldPinPanelToBottomOnUpdate(policy), false);
  for (const scrollHeight of [1800, 2400, 2350]) {
    assert.equal(shouldPinPanelToBottomOnUpdate({ ...policy, viewport: { ...policy.viewport, scrollHeight } }), false);
  }
  assert.equal(shouldPinPanelToBottomOnUpdate({ ...policy, sessionChanged: true }), true);
  const back = resolvePanelScrollInteraction({ ...viewport, prevScrollTop: 300, scrollTop: 900, prevShouldAutoScroll: false });
  assert.equal(shouldPinPanelToBottomOnUpdate({ ...policy, shouldAutoScroll: back.nextShouldAutoScroll }), true);
});

test('return control appears only after scrolling back more than the current viewport', () => {
  for (const clientHeight of [225, 500, 900]) {
    const viewport = { scrollHeight: 3000, clientHeight, prevScrollTop: 3000 - clientHeight, prevShouldAutoScroll: true };
    const atPage = viewport.prevScrollTop - clientHeight;
    assert.equal(resolvePanelScrollInteraction({ ...viewport, scrollTop: atPage }).nextShowScrollToBottom, false);
    assert.equal(resolvePanelScrollInteraction({ ...viewport, scrollTop: atPage - 1 }).nextShowScrollToBottom, true);
    assert.equal(resolvePanelScrollInteraction({ ...viewport, scrollTop: 400, prevScrollTop: 400 }).nextShowScrollToBottom, false);
  }
});

test('only a new Twin reply earns a new-message cue while reading older text', () => {
  const old = { ...row('one'), type: 'assistant' };
  const earlier = { ...row('prepend'), type: 'assistant' };
  const added = { ...row('two'), type: 'assistant' };
  const divider = { ...row('chapter'), type: 'system' };
  assert.equal(hasPanelReplyAfter([earlier, old, divider], old.id), false);
  assert.equal(hasPanelReplyAfter([old, { ...added, type: 'user' }], old.id), false);
  assert.equal(hasPanelReplyAfter([old, { ...added, content: '' }], old.id), false);
  assert.equal(hasPanelReplyAfter([{ ...old, content: 'updated' }], old.id), false);
  assert.equal(hasPanelReplyAfter([old, added, divider], old.id), true);
  assert.equal(hasPanelReplyAfter([old, added], undefined), false);
  assert.equal(hasPanelReplyAfter([added], old.id), false);
});
