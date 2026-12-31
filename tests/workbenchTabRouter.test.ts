import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbenchRouter } from '../src/renderer/features/botBrowser/workbenchTabRouter';

const scope = { sessionId: 'chat-a', metabotId: 2 };
const cmd = { action: 'get-tabs' as const, workbench: scope };
const response = { action: cmd.action, tabs: [], activeTab: null };

test('BotWorks binds both the session and Bot, and never takes ownership of a Studio stage', async () => {
  const { route, register } = createWorkbenchRouter();
  let calls = 0;
  await assert.rejects(route(cmd));
  const off = register(scope, async () => { calls++; return response; });
  for (const workbench of [undefined, { ...scope, sessionId: 'chat-b' }, { ...scope, metabotId: 1 }]) {
    await assert.rejects(route({ ...cmd, workbench }));
  }
  await assert.rejects(route({ ...cmd, role: 'stage' }));
  await assert.rejects(route({ ...cmd, sessionId: 'different' }));
  assert.deepEqual(await route(cmd), response);
  off();
  await assert.rejects(route(cmd));
  assert.equal(calls, 1);
});

test('same URI and numeric id cannot return a result to the next mounted conversation', async () => {
  const { route, register } = createWorkbenchRouter();
  const off = register(scope, async () => response);
  const pending = route(cmd);
  register(scope, async () => response);
  off();
  await assert.rejects(pending);
  assert.deepEqual(await route(cmd), response);
});
