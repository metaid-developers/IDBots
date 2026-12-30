// Studio tool-schema slimming (2026-12-24 P0-4): the 87-tool financial
// family is deferred on Studio owner chat until explicit financial intent,
// then stays sticky for the current owner turn + next five via the shared
// mobile expansion lifecycle. Non-Studio desktops and mobile keep their rules.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Module from 'node:module';

const require = Module.createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const toolRegistry = require('../dist-electron/main/libs/toolCapabilityRegistry.js');
const lifecycle = require('../dist-electron/main/libs/mobileToolExpansionLifecycle.js');
const runnerSource = readFileSync(join(here, '../src/main/libs/coworkRunner.ts'), 'utf8');
const registrySource = readFileSync(join(here, '../src/main/libs/toolCapabilityRegistry.ts'), 'utf8');

test('Studio defers the financial tool family until financial intent expands it', () => {
  const studio = { isStudioOwnerChat: true, isMobileOwnerChat: false };
  assert.equal(toolRegistry.resolveToolMountPolicy(studio, []).financial, false);
  assert.equal(toolRegistry.resolveToolMountPolicy(studio, ['financial']).financial, true);
  // Unrelated families keep their existing Studio values.
  const policy = toolRegistry.resolveToolMountPolicy(studio, []);
  assert.equal(policy.workerEconomy, false);
  assert.equal(policy.social, true);
  assert.equal(policy.metaweb, true);
  assert.equal(policy.orchestration, true);
  assert.equal(policy.memoryAdvanced, true);
  assert.equal(policy.automation, true);

  // Mobile keeps its all-7-slimmed rule; plain desktop keeps everything.
  assert.equal(toolRegistry.resolveToolMountPolicy({ isStudioOwnerChat: false, isMobileOwnerChat: true }, []).financial, false);
  assert.equal(toolRegistry.resolveToolMountPolicy({ isStudioOwnerChat: false, isMobileOwnerChat: true }, ['financial']).financial, true);
  assert.equal(toolRegistry.resolveToolMountPolicy({ isStudioOwnerChat: false, isMobileOwnerChat: false }, []).financial, true);
  assert.ok(
    registrySource.includes('financial: (!profile.isMobileOwnerChat && !effectiveStudioOwnerChat) || expansions.includes(\'financial\'),'),
    'resolveToolMountPolicy carries the Studio financial deferral',
  );
});

test('detectStudioFinancialIntent matches financial wording without firing on ordinary Studio errands', () => {
  for (const prompt of [
    '帮我查一下钱包余额和资产',
    '把这笔订单取消',
    '买入 100 METAID',
    '看看交易记录',
    'withdraw funds from my account',
    '$SPACE 现价多少？',
    '把 0.01 BTC 跨到 MVC',
  ]) {
    assert.equal(toolRegistry.detectStudioFinancialIntent(prompt), true, `expected financial intent: ${prompt}`);
  }
  for (const prompt of [
    '你好',
    '帮我把周报的标题改短一点',
    '看看这个网页的布局',
    '给小峰发一条私信问问进度',
    '帮我写一个自动化脚本',
    '现在几点了',
    '',
  ]) {
    assert.equal(toolRegistry.detectStudioFinancialIntent(prompt), false, `expected no financial intent: ${prompt}`);
  }
});

test('Studio recognizes quantified MC orders on the first turn without expanding mobile or matching other MC terms', () => {
  const { buildOwnerTurnInputPrompt } = require('../dist-electron/main/libs/coworkPromptStrategy.js');
  for (const prompt of [
    '买 1 MC',
    '帮我买一个MC',
    '买1MC',
    '帮我买 1 个 MC 吧',
    '买一枚 MC。',
    '帮我买 0.5 枚 mc 试试',
    '买 1 MC，完成后告诉我',
    '卖两枚 MC',
  ]) {
    assert.equal(toolRegistry.detectStudioFinancialIntent(prompt), true, prompt);
    assert.equal(toolRegistry.detectStudioFinancialIntent(buildOwnerTurnInputPrompt(prompt)), true, prompt);
    assert.equal(toolRegistry.detectMobileToolExpansions(prompt).includes('financial'), false, prompt);
  }
  for (const prompt of [
    '帮我买一个麦克风',
    '帮我买一杯 McCafe',
    '买一个MC账号',
    '买 1 MC 服务器',
    '买1个MC联名款',
    '买 1 MCD',
    'MC 里怎么买一个方块？',
    '帮我解释一下 MC 模拟',
    '买一台 Mac',
  ]) {
    assert.equal(toolRegistry.detectStudioFinancialIntent(prompt), false, prompt);
  }
});

test('Studio financial expansion rides the sticky 6-turn lifecycle and is wired in the runner', () => {
  let state = lifecycle.advanceMobileToolExpansionActivity(null, ['financial']);
  assert.ok(lifecycle.resolveActiveMobileToolExpansions(state).includes('financial'), 'active on the intent turn');
  for (let turn = 0; turn < 5; turn += 1) {
    state = lifecycle.advanceMobileToolExpansionActivity(state, []);
    assert.ok(
      lifecycle.resolveActiveMobileToolExpansions(state).includes('financial'),
      `still active on idle owner turn ${turn + 2}`,
    );
  }
  state = lifecycle.advanceMobileToolExpansionActivity(state, []);
  assert.equal(
    lifecycle.resolveActiveMobileToolExpansions(state).includes('financial'),
    false,
    'retired after six owner turns without intent (current + five)',
  );

  const studioBranchStart = runnerSource.indexOf('private updateMobileToolExpansions(');
  const studioBranchEnd = runnerSource.indexOf('if (settled && settled.prompt === currentUserText)', studioBranchStart);
  const studioBranch = runnerSource.slice(studioBranchStart, studioBranchEnd);
  assert.ok(studioBranch.includes('if (!this.isAssistantModeOwnerChatSession(sessionId)) return [];'), 'Studio branch only runs for owner chat');
  assert.ok(studioBranch.includes("const intentExpansions: MobileToolExpansion[] = detectStudioFinancialIntent(prompt) ? ['financial'] : [];"));
  assert.ok(studioBranch.includes('const expansions = this.settleMobileToolExpansionTurn(sessionId, intentExpansions, crossUserLocked)'));
  assert.ok(studioBranch.includes(".filter((expansion) => expansion === 'financial');"), 'Studio only carries the financial expansion');
  assert.ok(studioBranch.includes('this.settledMobileExpansionBySession.set(sessionId, { prompt, expansions, source: \'regex\' });'));
  assert.ok(studioBranch.includes('return settled.expansions.filter((expansion) => expansion === \'financial\');'), 'same-prompt rebuilds reuse the cached expansion without advancing the sticky counter');
  assert.ok(
    runnerSource.includes('this.settledMobileExpansionBySession.delete(sessionId);')
      && runnerSource.includes('if (!this.isMobileOwnerChatSession(sessionId) && this.isAssistantModeOwnerChatSession(sessionId)) {'),
    'the per-turn cache is cleared before settling a Studio turn so repeated prompts still advance the sticky counter',
  );
});
