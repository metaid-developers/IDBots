import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createMobileBootstrapSnapshotHandler,
  pickBootstrapSessionId,
} = require('../dist-electron/main/gateway/bootstrapSnapshot.js');

function makeFixtureInvokeHandler(overrides = {}) {
  const calls = [];
  const invoke = async (channel, clientId, args) => {
    calls.push({ channel, clientId, args });
    if (overrides[channel]) {
      return overrides[channel](clientId, args);
    }
    switch (channel) {
      case 'store:get':
        return {
          language: 'zh',
          theme: 'dark',
          providers: {
            deepseek: { enabled: true, apiKey: 'sk-super-secret-value', baseUrl: 'https://api.deepseek.com' },
          },
        };
      case 'metabot:list':
        return {
          success: true,
          list: [
            { id: 2, name: 'Worker', metabot_type: 'worker' },
            { id: 1, name: 'Twin', metabot_type: 'twin' },
          ],
        };
      case 'skills:list':
        return {
          success: true,
          skills: [{ id: 'web-search', name: 'Web Search', enabled: true }],
        };
      case 'cowork:config:get':
        return {
          success: true,
          config: { workingDirectory: '/data/workspace', systemPrompt: '' },
        };
      case 'cowork:session:list':
        return {
          success: true,
          sessions: [
            { id: 's-worker', metabotId: 2, status: 'completed', updatedAt: 999 },
            { id: 's-auto', metabotId: 1, status: 'running', autoOrigin: 'heartbeat', updatedAt: 500 },
            { id: 's-old', metabotId: 1, status: 'completed', updatedAt: 100 },
            { id: 's-running', metabotId: 1, status: 'running', updatedAt: 50 },
          ],
        };
      case 'cowork:session:get': {
        const [sessionId] = args;
        if (sessionId === 'missing-id') return { success: false, error: 'not found' };
        return {
          success: true,
          session: {
            id: sessionId,
            title: `Session ${sessionId}`,
            status: sessionId === 's-running' ? 'running' : 'completed',
            messages: [{ id: 'm1', type: 'assistant', content: `Hello from ${sessionId}`, timestamp: 1 }],
          },
        };
      }
      case 'mobile:permission:listPending':
        return [{ sessionId: 's-running', request: { requestId: 'p1', sessionId: 's-running', toolName: 'bash', toolInput: {} }, createdAt: 10 }];
      case 'notification:getUnreadCount':
        return { success: true, count: 4 };
      default:
        throw new Error(`Unexpected channel: ${channel}`);
    }
  };
  return { invoke, calls };
}

test('pickBootstrapSessionId prefers twin bot running standard non-auto session', () => {
  const metabots = [
    { id: 2, metabot_type: 'worker' },
    { id: 1, metabot_type: 'twin' },
  ];
  const sessions = [
    { id: 's-worker', metabotId: 2, status: 'running', updatedAt: 999 },
    { id: 's-auto', metabotId: 1, status: 'running', autoOrigin: 'scheduled', updatedAt: 900 },
    { id: 's-a2a', metabotId: 1, status: 'running', sessionType: 'a2a', updatedAt: 850 },
    { id: 's-latest', metabotId: 1, status: 'completed', updatedAt: 500 },
    { id: 's-running', metabotId: 1, status: 'running', updatedAt: 200 },
  ];
  assert.equal(pickBootstrapSessionId(sessions, metabots), 's-running');
});

test('pickBootstrapSessionId prefers the latest desktop Studio session over newer standard rows', () => {
  const metabots = [
    { id: 2, metabot_type: 'worker' },
    { id: 1, metabot_type: 'twin' },
  ];
  const sessions = [
    { id: 's-welcome-new', metabotId: 1, status: 'completed', updatedAt: 900, sessionType: 'standard' },
    { id: 's-studio-old', metabotId: 1, status: 'completed', updatedAt: 100, sessionType: 'browser', assistantMode: true },
    { id: 's-studio-latest', metabotId: 1, status: 'completed', updatedAt: 500, sessionType: 'browser', assistantMode: true },
    { id: 's-browser-unattended', metabotId: 1, status: 'running', updatedAt: 9999, sessionType: 'browser', assistantMode: false },
  ];
  assert.equal(pickBootstrapSessionId(sessions, metabots), 's-studio-latest');
});

test('mobile:bootstrap:snapshot falls back to the latest Studio session on a desktop node', async () => {
  const { invoke } = makeFixtureInvokeHandler({
    'cowork:session:list': async () => ({
      success: true,
      sessions: [
        {
          id: 's-studio', metabotId: 1, status: 'completed', updatedAt: 300,
          sessionType: 'browser', assistantMode: true,
        },
      ],
    }),
  });
  const handler = createMobileBootstrapSnapshotHandler(invoke);
  const snapshot = await handler({}, {});
  assert.equal(snapshot.session.id, 's-studio');
});

test('mobile:bootstrap:snapshot aggregates all cold-start reads and redacts appConfig secrets', async () => {
  const { invoke, calls } = makeFixtureInvokeHandler();
  const handler = createMobileBootstrapSnapshotHandler(invoke);

  const snapshot = await handler({ gateway: { clientId: 'c1' } }, {});
  assert.equal(snapshot.success, true);
  assert.equal(snapshot.appConfig.language, 'zh');
  assert.equal(snapshot.appConfig.theme, 'dark');
  assert.equal(snapshot.appConfig.providers.deepseek.apiKey, '__redacted__');
  assert.equal(snapshot.metabots.length, 2);
  assert.equal(snapshot.skills.length, 1);
  assert.equal(snapshot.coworkConfig.workingDirectory, '/data/workspace');
  assert.equal(snapshot.sessions.length, 4);
  assert.equal(snapshot.session.id, 's-running');
  assert.equal(snapshot.pendingPermissions.length, 1);
  assert.equal(snapshot.unreadNotificationCount, 4);
  assert.ok(calls.every((c) => c.clientId === 'c1'));
});

test('mobile:bootstrap:snapshot loads requested openSessionId in the first parallel wave and falls back if missing', async () => {
  const { invoke, calls } = makeFixtureInvokeHandler();
  const handler = createMobileBootstrapSnapshotHandler(invoke);

  const hit = await handler({}, { openSessionId: 's-old', messageLimit: 50 });
  assert.equal(hit.session.id, 's-old');
  const getCalls = calls.filter((c) => c.channel === 'cowork:session:get');
  assert.equal(getCalls.length, 1);
  assert.deepEqual(getCalls[0].args, ['s-old', { messageLimit: 50 }]);

  // Missing saved session falls back cleanly to default twin session.
  const fallback = await handler({}, { openSessionId: 'missing-id' });
  assert.equal(fallback.session.id, 's-running');
});

test('mobile:bootstrap:snapshot honors explicitNew=true without fetching any session', async () => {
  const { invoke, calls } = makeFixtureInvokeHandler();
  const handler = createMobileBootstrapSnapshotHandler(invoke);

  const snapshot = await handler({}, { openSessionId: 's-old', explicitNew: true });
  assert.equal(snapshot.session, null);
  assert.equal(calls.filter((c) => c.channel === 'cowork:session:get').length, 0);
});

test('mobile:bootstrap:snapshot tolerates individual handler failures and omits oversized session payloads', async () => {
  const { invoke } = makeFixtureInvokeHandler({
    'notification:getUnreadCount': async () => { throw new Error('db busy'); },
    'cowork:session:get': async () => ({
      success: true,
      session: {
        id: 's-running',
        title: 'Huge',
        messages: [{ id: 'm1', type: 'assistant', content: 'x'.repeat(20_000), timestamp: 1 }],
      },
    }),
  });
  const handler = createMobileBootstrapSnapshotHandler(invoke, { maxSnapshotBytes: 4096 });

  const snapshot = await handler({}, {});
  assert.equal(snapshot.success, true);
  assert.equal(snapshot.unreadNotificationCount, null);
  assert.equal(snapshot.session, null);
  assert.equal(snapshot.sessionOmitted, true);
  assert.equal(snapshot.metabots.length, 2);
});
