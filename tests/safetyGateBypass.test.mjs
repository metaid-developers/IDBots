/**
 * Regression: a free-form message in the chat composer must NOT approve a
 * pending safety gate (wallet_btc_broadcast / wallet_btc_sign_psbt and every
 * other gate). Before the fix, trySubmitSteer answered ANY pending
 * AskUserQuestion with `behavior: 'allow'`, and requestSafetyApproval treats a
 * bare `allow` as approval — so typing "不要广播" approved the broadcast.
 *
 * Runs against the compiled runner (dist-electron), like the other runner
 * tests. Run: pnpm run compile:electron && node --test tests/safetyGateBypass.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import Module from 'node:module';
import path from 'node:path';
import { getEventListeners } from 'node:events';

const require = Module.createRequire(import.meta.url);

function loadCompiledModule(modulePath) {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: {
          isPackaged: false,
          getAppPath: () => process.cwd(),
          getPath: () => path.join(process.cwd(), '.cowork-temp', 'safety-gate-bypass-test-user-data'),
        },
        session: { defaultSession: { resolveProxy: async () => 'DIRECT' } },
      };
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

const { CoworkRunner } = loadCompiledModule('../dist-electron/main/libs/coworkRunner.js');
const {
  claimManagedOrchestratorSession, resolveOrchestratorPermissionReply,
} = loadCompiledModule('../dist-electron/main/services/orchestratorPermissionRelay.js');

function gateRequest() {
  return {
    requestId: 'req-broadcast-1',
    toolName: 'AskUserQuestion',
    toolInput: {
      questions: [{
        header: '安全确认',
        question: '允许广播吗？',
        options: [{ label: '允许本次操作' }, { label: '拒绝本次操作' }],
      }],
      answers: {},
      context: { requestedToolName: 'wallet_btc_broadcast', requestedToolInput: {}, destructive: false },
    },
    timeoutDefault: 'deny',
  };
}

function runnerWithPendingGate() {
  const runner = Object.create(CoworkRunner.prototype);
  runner.activeSessions = new Map();
  runner.pendingPermissions = new Map();
  runner.sandboxPermissions = new Map();
  runner.dshActiveTurns = new Set();
  runner.emit = () => {};
  const session = {
    sessionId: 's1',
    executionMode: 'local',
    localTurnState: 'none',
    pendingPermission: gateRequest(),
    abortController: new AbortController(),
  };
  runner.activeSessions.set('s1', session);
  const resolved = { value: null };
  runner.pendingPermissions.set('req-broadcast-1', {
    sessionId: 's1',
    resolve: (result) => {
      resolved.value = result;
    },
    suspended: false,
  });
  return { runner, session, resolved };
}

test('free-form composer text leaves the broadcast gate pending', () => {
  const { runner, resolved } = runnerWithPendingGate();
  const outcome = runner.trySubmitSteer('s1', 'sub-1', '不要广播，等我确认');

  assert.equal(resolved.value, null, 'the gate must not resolve on free-form text');
  assert.equal(runner.pendingPermissions.has('req-broadcast-1'), true, 'the gate is still waiting for the owner');
  assert.equal(outcome.accepted, false);
});

test('the exact allow option still answers the gate from the composer', () => {
  const { runner, session, resolved } = runnerWithPendingGate();
  const outcome = runner.trySubmitSteer('s1', 'sub-2', '允许本次操作');

  assert.deepEqual(resolved.value, {
    behavior: 'allow',
    updatedInput: { answers: { '允许广播吗？': '允许本次操作' } },
  });
  assert.equal(session.pendingPermission, null);
  assert.equal(outcome.accepted, true);
});

test('the exact deny option denies the gate instead of approving it', () => {
  const { runner, resolved } = runnerWithPendingGate();
  runner.trySubmitSteer('s1', 'sub-3', '拒绝本次操作');
  assert.equal(resolved.value?.behavior, 'deny');
});

const order = {
  toolName: 'orderbook_take', summaryZh: 'Confirm this trade?', summaryEn: 'Confirm this trade?',
  details: { pair: 'SPACE/mBTC', side: 'buy' },
};

function orderbookHarness(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const row = {
    id: 'studio', sessionType: 'browser', assistantMode: true, metabotId: 7,
    messages: [{ type: 'user', id: 'human', content: 'Buy SPACE' }],
  };
  const store = {
    getSession: () => row,
    getLatestHumanMessageId: () => 'human',
    getConversationSourceContextBySession: () => ({ sourceChannel: 'cowork_ui' }),
    clearSessionFollowUp() {},
  };
  const runner = new CoworkRunner(store, {
    localTurnStallTimeoutMs: 0,
    getMetabotById: (id) => id === 7 ? { metabot_type: 'twin' } : null,
  });
  const session = {
    sessionId: row.id, executionMode: 'local', localTurnState: 'none', confirmationMode: 'modal',
    permissionMode: 'bypassPermissions', acknowledgeOwner: true,
    pendingPermission: null, abortController: new AbortController(),
  };
  runner.activeSessions.set(row.id, session);
  const requests = [];
  const resolved = [];
  runner.on('permissionRequest', (_, request) => requests.push(request));
  runner.on('permissionResolved', (sid, id) => {
    // Unknown-id acknowledgments for stale renderer copies have no session.
    if (sid === row.id) resolved.push(id);
  });
  const confirm = () => runner.confirmOrderbookAction(row.id, order);
  const assertCleared = () => {
    assert.equal(session.pendingPermission, null);
    assert.equal(runner.pendingPermissions.size, 0);
    assert.equal(getEventListeners(session.abortController.signal, 'abort').length, 0);
    assert.deepEqual(resolved, requests.map(request => request.requestId));
  };
  return { runner, row, store, session, requests, confirm, assertCleared };
}

function allowTrade(request) {
  const { question, options } = request.toolInput.questions[0];
  return { behavior: 'allow', updatedInput: { answers: { [question]: options[0].label } } };
}

test('Orderbook registers the owner gate before emission and a synchronous click settles once', async (t) => {
  const { runner, session, requests, confirm, assertCleared } = orderbookHarness(t);
  let live;
  runner.on('permissionRequest', (_, request) => {
    const id = request.requestId;
    live = runner.isPermissionPending(id) && runner.isPermissionOwnerOnly(id)
      && !runner.isPermissionSuspended(id) && session.pendingPermission === request;
    runner.respondToPermission(id, allowTrade(request));
  });
  assert.equal(await confirm(), true);
  assert.equal(live, true);
  const [request] = requests;
  assert.equal(request.toolName, 'AskUserQuestion');
  assert.equal(request.ownerOnly, true);
  assert.equal(request.timeoutDefault, 'deny');
  assert.equal(request.expiresAt, Date.now() + 60_000);
  assert.equal(request.toolInput.context.requestedToolName, order.toolName);
  assert.deepEqual(request.toolInput.context.requestedToolInput, order.details);
  assertCleared();
  runner.respondToPermission(request.requestId, { behavior: 'deny', message: 'Duplicate click' });
  t.mock.timers.tick(60_000);
  assertCleared();
});

test('Orderbook timeout cannot become a refusal or a late approval', async (t) => {
  const { runner, requests, confirm, assertCleared } = orderbookHarness(t);
  const pending = confirm();
  t.mock.timers.tick(59_999);
  assert.equal(runner.isPermissionPending(requests[0].requestId), true);
  t.mock.timers.tick(1);
  await assert.rejects(pending, /Orderbook approval timed out after 60 seconds\./);
  runner.respondToPermission(requests[0].requestId, allowTrade(requests[0]));
  assertCleared();

  // A suspended event loop can deliver the click before it runs the callback.
  const late = confirm();
  t.mock.timers.setTime(requests[1].expiresAt);
  runner.respondToPermission(requests[1].requestId, allowTrade(requests[1]));
  await assert.rejects(late, /timed out/);
  assertCleared();
});

test('Orderbook distinguishes owner refusal, session teardown, and delivery failure', async (t) => {
  const { runner, session, requests, confirm, assertCleared } = orderbookHarness(t);
  const denied = confirm();
  runner.respondToPermission(requests[0].requestId, { behavior: 'deny', message: 'Permission denied' });
  await assert.rejects(denied, /Orderbook approval was denied by the owner\./);
  assertCleared();
  const swept = confirm();
  runner.clearPendingPermissions(session.sessionId);
  await assert.rejects(swept, /aborted because the session ended/);
  assertCleared();
  runner.once('permissionRequest', () => { throw new Error('renderer failed'); });
  await assert.rejects(confirm(), /Orderbook approval request failed\./);
  assertCleared();
  runner.once('permissionRequest', () => session.abortController.abort());
  await assert.rejects(confirm(), /aborted because the session ended/);
  await assert.rejects(confirm(), /aborted because the session ended/);
  assert.equal(requests.length, 4, 'an aborted session cannot raise a new card');
  assertCleared();
});

test('Orderbook rejects bare, auto-filled, conflicting and unrelated replies', async (t) => {
  const { runner, requests, confirm, assertCleared } = orderbookHarness(t);
  for (const makeReply of [
    () => ({ behavior: 'allow' }),
    () => ({ behavior: 'allow', updatedInput: { answers: { other: 'Allow this operation' } } }),
    (request) => {
      const result = allowTrade(request);
      result.updatedInput.autoAnswered = [request.toolInput.questions[0].question];
      return result;
    },
    (request) => {
      const result = allowTrade(request);
      const { question, options } = request.toolInput.questions[0];
      result.updatedInput.answers[question] += '|||' + options[1].label;
      return result;
    },
  ]) {
    const pending = confirm();
    const request = requests.at(-1);
    runner.respondToPermission(request.requestId, makeReply(request));
    await assert.rejects(pending, /approval request failed/);
    assertCleared();
  }
});

test('A response cannot authorize a replacement session or clear a newer prompt', async (t) => {
  const { runner, session, requests, confirm, assertCleared } = orderbookHarness(t);
  const first = confirm();
  const second = confirm();
  runner.respondToPermission(requests[0].requestId, { behavior: 'deny', message: 'Permission denied' });
  await assert.rejects(first, /denied by the owner/);
  assert.equal(session.pendingPermission, requests[1]);
  runner.activeSessions.set(session.sessionId, { ...session, pendingPermission: { requestId: 'other' } });
  runner.respondToPermission(requests[1].requestId, allowTrade(requests[1]));
  await assert.rejects(second, /aborted because the session ended/);
  assert.equal(runner.activeSessions.get(session.sessionId).pendingPermission.requestId, 'other');
  assertCleared();
});

test('Orderbook ignores relay and machine replies but accepts an explicit local owner choice', async (t) => {
  const { runner, session, row, store, requests, confirm, assertCleared } = orderbookHarness(t);
  const relayed = [];
  claimManagedOrchestratorSession(runner, row.id, {
    ...store, addMessage: (_, message) => relayed.push(message),
  });
  const answer = confirm();
  assert.deepEqual(relayed, []);
  assert.equal(await resolveOrchestratorPermissionReply(runner, row.id, 'yes'), null);
  runner.trySubmitSteer(row.id, 'schedule', 'yes');
  runner.trySubmitSteer(row.id, 'human', 'yes', { crossUserLocked: true });
  assert.equal(runner.isPermissionPending(requests[0].requestId), true);
  const label = requests[0].toolInput.questions[0].options[0].label;
  assert.equal(runner.trySubmitSteer(row.id, 'human', label).accepted, true);
  assert.equal(await answer, true);
  assertCleared();
  runner.registerTextPermissionRelay(row.id);
  await assert.rejects(confirm(), /approval request failed/);
  runner.unregisterTextPermissionRelay(row.id);
  session.autoApprove = true;
  await assert.rejects(confirm(), /approval request failed/);
  assert.equal(requests.length, 1);
});

test('Orderbook Studio eligibility follows the current human turn and session profile', (t) => {
  const { runner, row, session } = orderbookHarness(t);
  const eligible = () => runner.isOrderbookStudioOwnerSession(row.id);
  assert.equal(eligible(), true);
  for (const [object, property, value] of [
    [session, 'acknowledgeOwner', false], [session, 'autoApprove', true],
    [session, 'crossUserLocked', true], [session, 'confirmationMode', 'text'],
    [row, 'metabotId', 9], [row, 'autoOrigin', 'scheduled'], [row, 'sessionType', 'a2a'],
    [row, 'assistantMode', false], [row, 'sessionType', 'standard'],
  ]) {
    const original = object[property];
    object[property] = value;
    assert.equal(eligible(), false, property);
    object[property] = original;
  }
  row.messages.push({ id: 'schedule', type: 'user', content: 'yes', metadata: { origin: 'schedule' } });
  assert.equal(eligible(), false);
  row.messages.pop();
  assert.equal(eligible(), true);
  session.abortController.abort();
  assert.equal(eligible(), false);
});

test('An operational safety gate retains the 60 second auto-allow default', async (t) => {
  const { runner, session, requests, assertCleared } = orderbookHarness(t);
  const pending = runner.requestSafetyApproval(
    session.sessionId, session.abortController.signal, session, 'Delete?', 'Delete', {}, 'allow',
  );
  assert.equal(requests[0].timeoutDefault, 'allow');
  t.mock.timers.tick(60_000);
  assert.equal(await pending, 'approved');
  assertCleared();
});

test('ownerOnly asset gates block crossUserLocked, autoApprove, imTrust, and non-human steer replies', async (t) => {
  const { runner, session, row, requests, assertCleared } = orderbookHarness(t);
  const pending = runner.confirmAssetAction(row.id, {
    toolName: 'mrc20_market_buy',
    summaryZh: '确认购买？',
    summaryEn: 'Confirm buy?',
    details: { token: 'METAID' },
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].ownerOnly, true);

  // Cross-user-locked and non-human submissions cannot answer an ownerOnly asset gate
  runner.trySubmitSteer(row.id, 'schedule', 'yes');
  runner.trySubmitSteer(row.id, 'human', 'yes', { crossUserLocked: true });
  assert.equal(runner.isPermissionPending(requests[0].requestId), true);

  // Real local human owner can still answer via exact option label
  const allowLabel = requests[0].toolInput.questions[0].options[0].label;
  assert.equal(runner.trySubmitSteer(row.id, 'human', allowLabel).accepted, true);
  assert.equal(await pending, true);
  assertCleared();

  // Unattended / IM / text-relayed sessions fail closed before raising a card
  session.autoApprove = true;
  assert.equal(await runner.confirmAssetAction(row.id, {
    toolName: 'mrc20_market_buy', summaryZh: '确认？', summaryEn: 'Confirm?', details: {},
  }), false);
  session.autoApprove = false;
  session.imTrust = { channel: 'weixin' };
  assert.equal(await runner.confirmAssetAction(row.id, {
    toolName: 'mrc20_market_buy', summaryZh: '确认？', summaryEn: 'Confirm?', details: {},
  }), false);
  session.imTrust = undefined;
  assert.equal(requests.length, 1);
});
