import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskNavigationContext } from '../src/renderer/components/activityCenter/TaskNavigation';
import { TaskCenterLinks } from '../src/renderer/components/longTermTasks/TaskCenterLinks';
import { handleTaskDetailEscape, runTaskDetailAction } from '../src/renderer/components/longTermTasks/LongTermTaskDetail';

const noop = () => undefined;
function links(bridge: boolean, processing = false) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { electron: { activityCenter: bridge ? {} : undefined } },
  });
  try {
    const element: React.ReactElement = <TaskNavigationContext.Provider value={{
      openStudio: noop, openProcess: noop, openDecision: noop, discussInStudio: noop,
    }}>
      <TaskCenterLinks taskId="task-1" decision={{ id: 'queue-1', stepId: 'step-1',
        replyState: processing ? 'processing' : 'unresolved' }} />
    </TaskNavigationContext.Provider>;
    return renderToStaticMarkup(element);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
}

test('old preloads only offer Studio for decisions, without looping to the same detail', () => {
  const legacy = links(false);
  assert.match(legacy, /Studio/);
  assert.doesNotMatch(legacy, /Task overview|任务概览|Notifications|通知中心/);
  assert.doesNotMatch(links(false, true), /<button/);
  const current = links(true);
  assert.match(current, /Task overview|任务概览/);
  assert.match(current, /Decide in Notifications|去通知中心决定/);
});

function escape({
  focus = 'button',
  nested = '',
  event = {},
}: { focus?: string; nested?: string; event?: Partial<KeyboardEvent> } = {}) {
  const log: string[] = [];
  const active = { matches: (selector: string) => selector.includes(focus) };
  const root = {
    ownerDocument: { activeElement: active, body: focus === 'body' ? active : {} },
    parentElement: focus === 'panel' ? active : {},
    contains: () => !['outside', 'panel', 'body'].includes(focus),
    querySelector: (selector: string) => nested && selector.includes(nested) ? {} : null,
  };
  handleTaskDetailEscape({
    key: 'Escape',
    preventDefault: () => log.push('prevent'),
    stopPropagation: () => log.push('stop'),
    ...event,
  } as KeyboardEvent, root as unknown as HTMLElement, () => log.push('back'));
  return log;
}

test('Escape returns exactly once from an embedded detail, including the initial panel focus', () => {
  for (const focus of ['button', 'body', 'panel']) {
    assert.deepEqual(escape({ focus }), ['prevent', 'stop', 'back']);
  }
  for (const event of [{ key: 'Enter' }, { isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }, { repeat: true }]) {
    assert.deepEqual(escape({ event }), []);
  }
});

test('Escape preserves edits and confirmations even after focus leaves the text field', () => {
  for (const focus of ['outside', 'textarea', 'input', 'select', 'contenteditable']) {
    assert.deepEqual(escape({ focus }), []);
  }
  for (const nested of ['data-task-editor', 'data-task-confirmation', 'role="dialog"', 'role="menu"']) {
    assert.deepEqual(escape({ nested }), []);
  }
});

function fakeView() {
  const log: (string | null | boolean)[] = [];
  const view = {
    pending: { current: null as symbol | null },
    setSubmitting: (busy: boolean) => log.push(busy),
    setError: (error: string | null) => log.push(error),
  };
  return { log, view, dismiss: () => log.push('dismiss') };
}

test('denied and interrupted actions preserve the editor and support an explicit retry', async () => {
  for (const action of [
    async () => ({ error: 'refused' }),
    async () => { throw new Error('refused'); },
  ]) {
    const { log, view, dismiss } = fakeView();
    await runTaskDetailAction(action, view, dismiss);
    assert.deepEqual(log, [true, null, false, 'refused']);
    await runTaskDetailAction(async () => ({ error: null }), view, dismiss);
    assert.deepEqual(log.slice(4), [true, null, false, 'dismiss']);
  }
});

test('a duplicate click cannot issue a second mutation or dismiss a later task', async () => {
  const { log, view, dismiss } = fakeView();
  let mutations = 0;
  const action = async () => { mutations++; return { error: null }; };
  const first = runTaskDetailAction(action, view, dismiss);
  const second = runTaskDetailAction(action, view, dismiss);
  view.pending.current = null; // The user switched to a different task before the reply.
  await Promise.all([first, second]);
  assert.equal(mutations, 1);
  assert.deepEqual(log, [true, null]);
});
