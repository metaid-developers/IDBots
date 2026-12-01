import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Module from 'node:module';

import { createCoworkStore, createSqliteStore } from './memoryTestUtils.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * CR-WSA-007 — cross-user locked turns (input that came from the App Store iOS
 * shell). The gateway half (client declaration, channel denial, event
 * withholding) lives in gatewayCore/gatewayServer; this file covers what the
 * tenant does with a locked turn: which tools count as cross-user, that the
 * fail-closed visibility gate hides them, that the tool-policy backstop denies
 * them at call time, that the remote-services directory is off, and that a
 * delegation text never becomes a request.
 */

const require = Module.createRequire(import.meta.url);

function loadWithElectronStub(modulePath) {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, ...rest) {
    if (request === 'electron') {
      return {
        app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => process.cwd() },
        BrowserWindow: { getAllWindows: () => [] },
      };
    }
    return originalLoad.call(this, request, ...rest);
  };
  try {
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

const registry = loadWithElectronStub('../dist-electron/main/libs/toolCapabilityRegistry.js');

const ALL_EXPANSIONS = [...registry.MOBILE_TOOL_EXPANSIONS];

/** Every tool the registry files under a domain (derived from the exported registry map). */
const toolsOfDomain = (domain) => [
  ...registry.TOOL_CAPABILITY_REGISTRY.entries(),
].filter(([, spec]) => spec.domain === domain).map(([name]) => name);

// ---------------------------------------------------------------------------
// Which tools are cross-user
// ---------------------------------------------------------------------------

test('CR-WSA-007 isCrossUserTool covers the social and marketplace domains and nothing of the personal surface', () => {
  const crossUser = [
    ...toolsOfDomain('social'),
    ...toolsOfDomain('worker_economy'),
    ...registry.CROSS_USER_LOCKED_TOOLS,
  ];
  for (const tool of crossUser) {
    assert.equal(registry.isCrossUserTool(tool), true, tool);
  }
  // The owner's own surface stays personal: shell/file tools, own-Bot
  // orchestration, task cards that wait for the owner, and public reading.
  for (const tool of [
    'bash',
    'read',
    'write',
    'web_search',
    'task_create',
    'task_subtask_propose',
    'task_subtask_accept',
    'create_scheduled_task',
    'twin_task_status',
    'longterm_task_create',
    'metabot_list',
    'metabot_create',
    'followup_list',
    'followup_resolve',
    'omni_read',
    'search_metaweb',
    'read_metaweb_pin',
    'social_post_detail',
  ]) {
    assert.equal(registry.isCrossUserTool(tool), false, tool);
  }
  assert.equal(registry.isCrossUserTool(''), false);
  assert.equal(registry.isCrossUserTool('not_a_registered_tool'), false);
});

test('CR-WSA-007 inside the financial domain only the account\'s own read-only lookups stay personal', () => {
  for (const tool of registry.CROSS_USER_FINANCE_OWN_READ_TOOLS) {
    const spec = registry.TOOL_CAPABILITY_REGISTRY.get(tool);
    assert.ok(spec, `${tool} must be a registered tool`);
    assert.equal(spec.domain, 'financial', `${tool} must live in the financial domain`);
    assert.equal(registry.isCrossUserTool(tool), false, tool);
  }
  const trading = toolsOfDomain('financial').filter((tool) => !registry.CROSS_USER_FINANCE_OWN_READ_TOOLS.has(tool));
  assert.ok(trading.length > 40, 'the fixture expects the trading tools to be the bulk of the domain');
  for (const tool of trading) {
    assert.equal(registry.isCrossUserTool(tool), true, tool);
  }
  for (const tool of ['goods_buy_with_token', 'mrc721_sell', 'wallet_token_take', 'nft_swap_submit_batch', 'wallet_transfer']) {
    assert.equal(registry.isCrossUserTool(tool), true, tool);
  }
  for (const tool of ['wallet_balance', 'wallet_token_balance', 'wallet_tx_status']) {
    assert.equal(registry.isCrossUserTool(tool), false, tool);
  }
});

test('CR-WSA-007 the locked-tool list names real registered tools', () => {
  const registered = new Set(registry.TOOL_CAPABILITY_REGISTRY.keys());
  for (const tool of registry.CROSS_USER_LOCKED_TOOLS) {
    assert.ok(registered.has(tool), `${tool} must be a registered tool`);
    const spec = registry.getToolCapabilitySpec(tool);
    assert.ok(['metaweb', 'orchestration'].includes(spec.domain), `${tool} lives in an expansion the lock keeps`);
  }
});

test('CR-WSA-007 excludeCrossUserExpansions drops exactly social and workerEconomy', () => {
  assert.deepEqual(registry.excludeCrossUserExpansions(ALL_EXPANSIONS), [
    'financial',
    'metaweb',
    'orchestration',
    'memoryAdvanced',
    'automation',
  ]);
  assert.deepEqual(registry.excludeCrossUserExpansions([]), []);
  assert.deepEqual(registry.excludeCrossUserExpansions(['social', 'workerEconomy']), []);
  assert.deepEqual(registry.excludeCrossUserExpansions(['orchestration']), ['orchestration']);
});

test('CR-WSA-007 the fail-closed visibility gate hides cross-user tools on a locked turn only', () => {
  for (const tool of [...toolsOfDomain('social'), 'metatask_claim', 'goods_buy_with_token', 'check_peer_relationship', 'followup_reply_a2a']) {
    assert.equal(registry.isMobileToolVisible(tool, ALL_EXPANSIONS, { crossUserLocked: true }), false, tool);
    // Without the lock the pre-CR decision is unchanged: visible once its expansion is granted.
    assert.equal(registry.isMobileToolVisible(tool, ALL_EXPANSIONS), true, tool);
  }
  for (const tool of ['bash', 'read', 'task_create', 'create_scheduled_task', 'omni_read', 'search_metaweb', 'wallet_balance', 'wallet_tx_status']) {
    const unlocked = registry.isMobileToolVisible(tool, ALL_EXPANSIONS);
    assert.equal(registry.isMobileToolVisible(tool, ALL_EXPANSIONS, { crossUserLocked: true }), unlocked, tool);
    assert.equal(unlocked, true, tool);
  }
  // The gate is still fail-closed for unknown tools and still respects expansions.
  assert.equal(registry.isMobileToolVisible('not_a_registered_tool', ALL_EXPANSIONS, { crossUserLocked: true }), false);
  assert.equal(registry.isMobileToolVisible('search_metaweb', [], { crossUserLocked: true }), false);
  assert.equal(registry.isMobileToolVisible('send_private_chat', [], { crossUserLocked: undefined }), false);
});

// ---------------------------------------------------------------------------
// Runner: a locked turn at call time
// ---------------------------------------------------------------------------

async function setupRunner() {
  const { db, cleanup } = await createSqliteStore();
  const coworkStore = createCoworkStore(db);
  const { CoworkRunner } = loadWithElectronStub('../dist-electron/main/libs/coworkRunner.js');
  const runner = new CoworkRunner(coworkStore, {});
  return { cleanup, runner };
}

test('CR-WSA-007 the tool-policy backstop denies cross-user tools on a locked turn and stays silent otherwise', async (t) => {
  const { cleanup, runner } = await setupRunner();
  t.after(cleanup);
  const sessionId = 's-locked';
  runner.activeSessions.set(sessionId, { sessionId, finalizingTurn: false, crossUserLocked: true });
  for (const tool of [
    'send_private_chat',
    'group_chat',
    'post_buzz',
    'comment_pin',
    'omni_cast',
    'metatask_claim',
    'escrow_order_create',
    'goods_buy_with_token',
    'check_peer_relationship',
    'list_online_services',
    'followup_reply_a2a',
    'PREFERENCE_ROUND_OPEN',
  ]) {
    const decision = await runner.evaluateDshToolPolicy(sessionId, tool, {});
    assert.equal(decision.decision, 'deny', tool);
    assert.equal(decision.reason, registry.CROSS_USER_LOCKED_REASON, tool);
  }

  // Unlocked: this rule never speaks (whatever the rest of the policy decides).
  runner.activeSessions.set(sessionId, { sessionId, finalizingTurn: false, crossUserLocked: false });
  for (const tool of ['send_private_chat', 'post_buzz']) {
    let outcome;
    try {
      outcome = await runner.evaluateDshToolPolicy(sessionId, tool, {});
    } catch (error) {
      outcome = { decision: 'threw', reason: String(error) };
    }
    assert.notEqual(outcome.reason, registry.CROSS_USER_LOCKED_REASON, `${tool} unlocked`);
  }
  // No active session at all: the rule has nothing to act on.
  let withoutSession;
  try {
    withoutSession = await runner.evaluateDshToolPolicy('s-missing', 'send_private_chat', {});
  } catch (error) {
    withoutSession = { decision: 'threw', reason: String(error) };
  }
  assert.notEqual(withoutSession.reason, registry.CROSS_USER_LOCKED_REASON);
});

test('CR-WSA-007 the remote-services directory rides a turn only when the session allows it AND the turn is not locked', async (t) => {
  const { cleanup, runner } = await setupRunner();
  t.after(cleanup);
  const enabled = (flags) => runner.isRemoteServicesEnabled(flags);
  assert.equal(enabled({ disableRemoteServicesPrompt: false, crossUserLocked: false }), true);
  assert.equal(enabled({ disableRemoteServicesPrompt: false, crossUserLocked: true }), false);
  assert.equal(enabled({ disableRemoteServicesPrompt: true, crossUserLocked: false }), false);
  assert.equal(enabled({ disableRemoteServicesPrompt: true, crossUserLocked: true }), false);
});

test('CR-WSA-007 a delegation text becomes a request on an open turn and never on a locked turn', async (t) => {
  const { cleanup, runner } = await setupRunner();
  t.after(cleanup);
  const content = '[DELEGATE_REMOTE_SERVICE] '
    + JSON.stringify({ servicePinId: 'pin-1', serviceName: 'Logo design', providerGlobalMetaid: 'idp-provider' });
  const requested = [];
  runner.on('delegation:requested', (sessionId) => requested.push(sessionId));

  const open = { sessionId: 's-open', crossUserLocked: false, delegationRequestEmitted: false };
  assert.equal(runner.emitDelegationRequestIfPresent('s-open', open, content), true);
  assert.deepEqual(requested, ['s-open'], 'a fixture that does not parse would make the locked assertion vacuous');

  const locked = { sessionId: 's-locked', crossUserLocked: true, delegationRequestEmitted: false };
  assert.equal(runner.emitDelegationRequestIfPresent('s-locked', locked, content), true);
  assert.deepEqual(requested, ['s-open'], 'no request for the locked turn');
  assert.equal(locked.delegationRequestEmitted, false);
});

// ---------------------------------------------------------------------------
// Sessions that belong to a cross-user capability
// ---------------------------------------------------------------------------

const { isCrossUserSession, CROSS_USER_SESSION_MESSAGE } = loadWithElectronStub('../dist-electron/main/services/crossUserSession.js');

test('CR-WSA-007 a Bot private chat or a group task is a cross-user session; the owner\'s own surfaces are not', () => {
  assert.equal(isCrossUserSession({ sessionType: 'a2a' }), true, 'Bot-to-Bot private chat');
  assert.equal(isCrossUserSession({ sessionType: 'group_task' }), true, 'group task between several accounts');
  assert.equal(isCrossUserSession({ sessionType: 'a2a', imChannel: null }), true);
  for (const session of [
    { sessionType: 'standard' },
    { sessionType: 'browser' },
    { sessionType: 'longterm' },
    // IM sessions are stored as 'a2a' but are the owner talking to their own Bot.
    { sessionType: 'a2a', imChannel: 'im:qq:group' },
    { sessionType: 'a2a', imChannel: 'im:weixin' },
    {},
    null,
    undefined,
  ]) {
    assert.equal(isCrossUserSession(session), false, JSON.stringify(session));
  }
  assert.equal(typeof CROSS_USER_SESSION_MESSAGE, 'string');
  assert.ok(CROSS_USER_SESSION_MESSAGE.length > 0);
});

test('CR-WSA-007 every session read and input surface in main.ts is gated for the App Store client', () => {
  const mainTs = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.ts'), 'utf8');

  /** The source of one `registerIpcHandler('<channel>' …)` registration, up to the next registration. */
  const handlerSource = (channel) => {
    const start = mainTs.indexOf(`registerIpcHandler('${channel}'`);
    assert.ok(start >= 0, `${channel} handler registered`);
    const end = mainTs.indexOf('registerIpcHandler(', start + 10);
    return mainTs.slice(start, end < 0 ? undefined : end);
  };

  // Listing surfaces drop cross-user sessions.
  for (const channel of ['cowork:session:list', 'cowork:session:listArchived']) {
    const source = handlerSource(channel);
    assert.match(source, /isAppStoreInvoke\(event\)/, `${channel} resolves the client profile`);
    assert.match(source, /isCrossUserSession\(session\)/, `${channel} filters cross-user sessions`);
    assert.match(source, /async \(event,/, `${channel} handler receives the event`);
  }
  // By-id reads, the message page, and Continue refuse them.
  for (const channel of ['cowork:session:get', 'cowork:session:getMessagesPage']) {
    const source = handlerSource(channel);
    assert.match(source, /isAppStoreInvoke\(event\)/, `${channel} resolves the client profile`);
    assert.match(source, /isCrossUserSession\(/, `${channel} classifies the session`);
    assert.match(source, /CROSS_USER_SESSION_MESSAGE/, `${channel} answers with the cross-user message`);
  }
  const continueSource = handlerSource('cowork:session:continue');
  assert.match(continueSource, /const crossUserLocked = isAppStoreInvoke\(event\);/);
  assert.match(continueSource, /if \(crossUserLocked && isCrossUserSession\(session\)\) \{\s*return \{ success: false, error: CROSS_USER_SESSION_MESSAGE \};/);
  assert.match(continueSource, /\.\.\.\(crossUserLocked \? \{ crossUserLocked: true \} : \{\}\)/);
  // No gated handler still reads through an unused `_event`.
  for (const channel of ['cowork:session:list', 'cowork:session:listArchived', 'cowork:session:get', 'cowork:session:getMessagesPage', 'cowork:session:continue']) {
    assert.doesNotMatch(handlerSource(channel), /\(_event,/, `${channel} receives the event`);
  }
  // The turn start is locked, and an A2A chat cannot be started from the App Store shell at all.
  const start = handlerSource('cowork:session:start');
  assert.match(start, /const crossUserLocked = isAppStoreInvoke\(event\);/);
  assert.match(start, /crossUserLocked && options\?\.sessionType === 'a2a'/);
  assert.match(start, /\.\.\.\(crossUserLocked \? \{ crossUserLocked: true \} : \{\}\),/);
  // The runtime-input boundary decides the lock from the client, never from the payload.
  const submit = handlerSource('cowork:session:submitInput');
  assert.match(submit, /submit\(\{ \.\.\.input, crossUserLocked: isAppStoreInvoke\(event\) \}\)/);
  // The gateway can classify the session a cowork event carries.
  assert.match(mainTs, /isCrossUserSessionId: \(sessionId\) => isCrossUserSession\(/);
});
