import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const lifecycle = require('../dist-electron/main/libs/mobileToolExpansionLifecycle.js');
const registry = require('../dist-electron/main/libs/toolCapabilityRegistry.js');

const {
  advanceMobileToolExpansionActivity,
  refreshMobileToolExpansionActivityForTool,
  resolveActiveMobileToolExpansions,
} = lifecycle;

test('mobile expansions decay after six fully idle owner turns', () => {
  let state = advanceMobileToolExpansionActivity(null, ['financial']);
  assert.deepEqual(resolveActiveMobileToolExpansions(state), ['financial']);
  for (let i = 0; i < 5; i += 1) {
    state = advanceMobileToolExpansionActivity(state, []);
    assert.deepEqual(resolveActiveMobileToolExpansions(state), ['financial'], `still active on idle turn ${i + 1}`);
  }
  state = advanceMobileToolExpansionActivity(state, []);
  assert.deepEqual(resolveActiveMobileToolExpansions(state), [], 'the sixth fully idle owner turn retires it');
});

test('mobile expansion activity refreshes by intent and by tool use', () => {
  let state = advanceMobileToolExpansionActivity(null, ['financial']);
  state = advanceMobileToolExpansionActivity(state, []);
  state = advanceMobileToolExpansionActivity(state, []);
  state = refreshMobileToolExpansionActivityForTool(state, 'wallet_token_card');
  for (let i = 0; i < 5; i += 1) {
    state = advanceMobileToolExpansionActivity(state, []);
    assert.deepEqual(resolveActiveMobileToolExpansions(state), ['financial'], `tool use keeps it mounted on idle turn ${i + 1}`);
  }
  state = advanceMobileToolExpansionActivity(state, []);
  assert.deepEqual(resolveActiveMobileToolExpansions(state), [], 'tool-use activity also decays after six idle turns');

  state = advanceMobileToolExpansionActivity(state, ['metaweb']);
  assert.deepEqual(resolveActiveMobileToolExpansions(state), ['metaweb'], 'fresh intent remounts a retired family');
  state = advanceMobileToolExpansionActivity(state, ['financial']);
  assert.deepEqual(resolveActiveMobileToolExpansions(state), ['financial', 'metaweb'], 'a second intent family mounts beside the first');
});

test('cross-user expansion exclusions stay intact while finance own/public reads remain visible', () => {
  assert.deepEqual(registry.excludeCrossUserExpansions(['social', 'workerEconomy', 'financial']), ['financial']);
  for (const tool of ['wallet_token_card', 'wallet_token_quote', 'wallet_token_orders', 'asset_bridge_quote', 'goods_market_summary', 'mrc721_sell_orders', 'wallet_token_buy', 'wallet_transfer', 'orderbook_take', 'nft_market_buy']) {
    assert.equal(registry.isCrossUserTool(tool), false, `${tool} is open on iOS TestFlight under CR-MARKET-001`);
    assert.equal(registry.isMobileToolVisible(tool, ['financial'], { crossUserLocked: true }), true, `${tool} remains visible on iOS`);
  }
  for (const tool of ['payment_card_emit', 'goods_buy_with_me', 'goods_buy_with_token', 'me_charge']) {
    assert.equal(registry.isCrossUserTool(tool), true, `${tool} stays locked`);
    assert.equal(registry.isMobileToolVisible(tool, ['financial'], { crossUserLocked: true }), false, `${tool} stays hidden on iOS`);
  }
});


test('coworkRunner records financial tool executions and resolves expansion activity once per owner turn', () => {
  const source = fs.readFileSync('src/main/libs/coworkRunner.ts', 'utf8');
  assert.match(source, /refreshMobileToolExpansionActivityForTool\(\s*this\.mobileToolExpansionActivity\.get\(coworkSessionId\),\s*name/s);
  assert.match(source, /settleMobileToolExpansionTurn\(sessionId, intentExpansions, crossUserLocked\)/s);
  assert.match(source, /settledMobileExpansionBySession\.get\(sessionId\)[\s\S]*?settled\.prompt === currentUserText[\s\S]*?return settled\.expansions/s);
  assert.equal((source.match(/advanceMobileToolExpansionActivity\(/g) ?? []).length, 1, 'resolution advances once in the shared settle path');
});
