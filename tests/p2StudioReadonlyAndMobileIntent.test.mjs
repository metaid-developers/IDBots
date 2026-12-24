import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const require = Module.createRequire(import.meta.url);

const toolRegistry = require('../dist-electron/main/libs/toolCapabilityRegistry.js');
const studioGuard = require('../dist-electron/main/libs/studioToolGuard.js');
const metataskAgentTools = require('../dist-electron/main/libs/metataskAgentTools.js');
const escrowAgentTools = require('../dist-electron/main/libs/escrowAgentTools.js');
const mobileToolIntent = require('../dist-electron/main/cerebellum/mobileToolIntent.js');
const turnDecisionBundle = require('../dist-electron/main/cerebellum/turnDecisionBundle.js');

function loadWithMockedElectron(modulePath, language = 'en') {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: {
          getAppPath: () => repoRoot,
          getPath: () => repoRoot,
          getPreferredSystemLanguages: () => [language === 'zh' ? 'zh-CN' : 'en-US'],
          getLocale: () => (language === 'zh' ? 'zh-CN' : 'en-US'),
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module._load = originalLoad;
  }
}

function makeFakeToolFactory() {
  return (name, description, _schema, handler) => ({ name, description, handler });
}

test('P2-1: resolveReadOnlyToolMountPolicy opens socialRead & economyRead for Studio Twin while worker-economy writes stay closed', () => {
  const studioProfile = { isStudioOwnerChat: true, isMobileOwnerChat: false };
  assert.deepEqual(
    toolRegistry.resolveReadOnlyToolMountPolicy(studioProfile, []),
    { economyRead: true, socialRead: true },
  );
  // 2026-12-15 owner ruling: the social write domain mounts on Studio
  // owner-chat (workerEconomy stays slimmed there).
  assert.deepEqual(
    toolRegistry.resolveToolMountPolicy(studioProfile, []),
    {
      workerEconomy: false,
      financial: false,
      social: true,
      metaweb: true,
      orchestration: true,
      memoryAdvanced: true,
      automation: true,
    },
  );
  assert.equal(toolRegistry.resolveToolMountPolicy(studioProfile, ['financial']).financial, true);

  // Mobile remains fail-closed until workerEconomy / social / metaweb expand.
  const mobileProfile = { isStudioOwnerChat: false, isMobileOwnerChat: true };
  assert.deepEqual(
    toolRegistry.resolveReadOnlyToolMountPolicy(mobileProfile, []),
    { economyRead: false, socialRead: false },
  );
  assert.deepEqual(
    toolRegistry.resolveReadOnlyToolMountPolicy(mobileProfile, ['workerEconomy']),
    { economyRead: true, socialRead: false },
  );
  assert.deepEqual(
    toolRegistry.resolveReadOnlyToolMountPolicy(mobileProfile, ['metaweb']),
    { economyRead: false, socialRead: true },
  );
});

test('P2-1 rev: Studio mounts the social domain — workerEconomy stays off and the social mount blocks stay reachable', () => {
  // Policy level: Studio owner-chat opens social (posting / notes / Q&A /
  // simplelog / omni_cast / comment / like / group chat / 1:1 private chat)
  // while keeping workerEconomy slimmed; an unexpanded mobile owner chat keeps
  // social=false (mobile behavior unchanged).
  const studioProfile = { isStudioOwnerChat: true, isMobileOwnerChat: false };
  const studioPolicy = toolRegistry.resolveToolMountPolicy(studioProfile, []);
  assert.equal(studioPolicy.social, true);
  assert.equal(studioPolicy.workerEconomy, false);

  const mobileProfile = { isStudioOwnerChat: false, isMobileOwnerChat: true };
  assert.equal(toolRegistry.resolveToolMountPolicy(mobileProfile, []).social, false);
  assert.equal(toolRegistry.resolveToolMountPolicy(mobileProfile, ['social']).social, true);

  // Source level: the same policy value feeds coworkRunner's mountSocialTools,
  // and every social write family sits behind an `if (... mountSocialTools)`
  // gate — so social=true makes the whole family reachable on Studio.
  const runnerSrc = fs.readFileSync(path.join(repoRoot, 'src/main/libs/coworkRunner.ts'), 'utf8');
  assert.match(
    runnerSrc,
    /const \{\s*workerEconomy: mountWorkerEconomyTools,\s*financial: mountFinancialTools,\s*social: mountSocialTools,\s*\} = resolveToolMountPolicy\(conversationProfile, mobileExpansions\)/,
    'mountSocialTools must derive from resolveToolMountPolicy',
  );
  assert.equal((runnerSrc.match(/if \(mountSocialTools\) \{/g) || []).length, 4, 'four social family gates');
  assert.match(runnerSrc, /if \(this\.privateChat && mountSocialTools\) \{/, 'send_private_chat gate');
  assert.match(runnerSrc, /if \(this\.groupChat && mountSocialTools\) \{/, 'group_chat gate');
  for (const family of [
    '...buildPostBuzzAgentTools(',
    '...buildPostSimpleNoteAgentTools(',
    '...buildPostSimpleQaAgentTools(',
    '...buildPostSimpleLogAgentTools(',
    '...buildOmniCasterAgentTools(',
    '...buildLikePinAgentTools(',
    '...buildCommentPinAgentTools(',
  ]) {
    assert.ok(runnerSrc.includes(family), `social family builder present: ${family}`);
  }
});

test('P2-1: metatask and escrow readOnly tool builders mount only read-only lookup tools', () => {
  const fakeTool = makeFakeToolFactory();
  const metataskReadTools = metataskAgentTools.buildMetataskAgentTools({
    tool: fakeTool,
    control: {},
    sessionId: 'studio-1',
    readOnly: true,
  });
  assert.deepEqual(
    metataskReadTools.map((t) => t.name),
    ['metatask_list', 'metatask_get', 'metatask_replay'],
  );
  for (const t of metataskReadTools) {
    assert.equal(toolRegistry.getToolCapabilitySpec(t.name)?.readOnly, true);
  }

  const escrowReadTools = escrowAgentTools.buildEscrowAgentTools({
    tool: fakeTool,
    control: {},
    orders: {},
    sessionId: 'studio-1',
    readOnly: true,
  });
  assert.deepEqual(
    escrowReadTools.map((t) => t.name),
    ['escrow_order_list', 'escrow_order_info'],
  );
  for (const t of escrowReadTools) {
    assert.equal(toolRegistry.getToolCapabilitySpec(t.name)?.readOnly, true);
  }
});

test('P2-1: evaluateStudioTwinToolGuard allows read-only bash verification and blocks mutating/production bash', () => {
  const ws = path.join(repoRoot, 'tmp-workspace');

  const allowedCommands = [
    'git status --short',
    'git diff HEAD~1',
    'git log --oneline -5',
    'ls -la src/main',
    'rg "resolveReadOnlyToolMountPolicy" src/main',
    'pnpm exec tsc --noEmit',
    'pnpm test',
    'node --test tests/p1ConversationProfileGovernance.test.mjs',
    'curl -s https://example.com/health',
    'mkdir -p reports',
    'rm -rf .cowork-temp/scratch-1',
  ];
  for (const cmd of allowedCommands) {
    const verdict = studioGuard.evaluateStudioTwinToolGuard({
      isStudioTwinFrontOffice: true,
      toolName: 'bash',
      toolInput: { command: cmd },
      workspaceRoot: ws,
    });
    assert.deepEqual(verdict, { action: 'allow' }, `expected bash to allow: ${cmd}`);
  }

  const deniedCommands = [
    'echo "hack" > src/main/libs/foo.ts',
    'cat <<EOF > docs/note.md\nhi\nEOF',
    "sed -i '' 's/a/b/' src/main/libs/foo.ts",
    'rm -rf reports',
    'rm src/main/libs/foo.ts',
    'git commit -m "sneaky"',
    'git checkout -b tmp',
    'pnpm install lodash',
    'npm run build',
    'python3 -c "open(\'out.txt\', \'w\').write(\'hi\')"',
    'node -e "fs.writeFileSync(\'a.txt\', \'b\')"',
    'curl -O https://example.com/file.zip',
    'git status && echo bad > src/a.ts',
  ];
  for (const cmd of deniedCommands) {
    const verdict = studioGuard.evaluateStudioTwinToolGuard({
      isStudioTwinFrontOffice: true,
      toolName: 'bash',
      toolInput: { command: cmd },
      workspaceRoot: ws,
    });
    assert.equal(verdict.action, 'deny', `expected bash to deny: ${cmd}`);
    assert.match(verdict.reason, /Chief-of-Staff guardrail|local_worker_delegate/);
  }

  // Non-Studio Twin sessions (Workers / standard desktop) stay unblocked.
  assert.deepEqual(
    studioGuard.evaluateStudioTwinToolGuard({
      isStudioTwinFrontOffice: false,
      toolName: 'bash',
      toolInput: { command: 'pnpm install' },
      workspaceRoot: ws,
    }),
    { action: 'allow' },
  );
});

test('P2-1: Studio prompts and coworkRunner align on read-only verification and bash Chief-of-Staff boundary', () => {
  const ownerPromptMod = loadWithMockedElectron('../dist-electron/main/libs/ownerInteractionPrompt.js', 'en');
  const studioPrompt = ownerPromptMod.buildOwnerInteractionPrompt({
    surface: 'desktop_studio',
    presentation: 'projector_right_pane',
    hasOwnerUpdate: true,
    hasProjector: true,
    hasDesktopBrowser: true,
    hasWebSearch: true,
  });
  assert.match(studioPrompt, /metatask_list/);
  assert.match(studioPrompt, /escrow_order_list/);
  assert.match(studioPrompt, /mutating\/build `bash` commands/);
  assert.match(studioPrompt, /local_worker_delegate/);

  const runnerSrc = fs.readFileSync(path.join(repoRoot, 'src/main/libs/coworkRunner.ts'), 'utf8');
  assert.match(runnerSrc, /resolveReadOnlyToolMountPolicy\(conversationProfile, mobileExpansions\)/);
  assert.match(runnerSrc, /else if \(this\.metataskTools && mountWorkerEconomyReadTools\)/);
  assert.match(runnerSrc, /else if \(this\.escrowTools && mountWorkerEconomyReadTools\)/);
  assert.match(runnerSrc, /readOnly: true/);
  assert.match(runnerSrc, /keep `bash` strictly to read-only inspection and verification/);
});

test('P2-2: mobileToolIntent skips sticky-active domains, parses noul verdicts, and fails closed on low coverage', () => {
  assert.deepEqual(
    mobileToolIntent.selectPendingMobileToolExpansions(['financial', 'automation']),
    ['workerEconomy', 'social', 'metaweb', 'orchestration', 'memoryAdvanced'],
  );
  assert.deepEqual(
    mobileToolIntent.selectPendingMobileToolExpansions(mobileToolIntent.MOBILE_TOOL_INTENT_KEYS),
    [],
  );

  const pending = mobileToolIntent.MOBILE_TOOL_INTENT_KEYS;
  const questions = mobileToolIntent.buildMobileToolIntentQuestions(pending);
  assert.equal(Object.keys(questions).length, 7);
  assert.ok(questions.mob_exp_financial);

  const parsed = mobileToolIntent.parseMobileToolIntentAnswers(
    {
      answers: {
        mob_exp_workerEconomy: { noul: 0.1 },
        mob_exp_financial: { noul: 0.92 },
        mob_exp_social: { noul: 0.2 },
        mob_exp_metaweb: { noul: 0.1 },
        mob_exp_orchestration: { noul: 0.3 },
        mob_exp_memoryAdvanced: { noul: 0.15 },
        mob_exp_automation: { noul: 0.05 },
      },
    },
    pending,
  );
  assert.deepEqual(parsed, ['financial']);

  // Casual chat with false-positive regex keywords produces [] when Cerebellum answers low across all domains.
  const casualParsed = mobileToolIntent.parseMobileToolIntentAnswers(
    {
      answers: {
        mob_exp_workerEconomy: { noul: 0.05 },
        mob_exp_financial: { noul: 0.05 },
        mob_exp_social: { noul: 0.12 },
        mob_exp_metaweb: { noul: 0.1 },
        mob_exp_orchestration: { noul: 0.2 },
        mob_exp_memoryAdvanced: { noul: 0.05 },
        mob_exp_automation: { noul: 0.1 },
      },
    },
    pending,
  );
  assert.deepEqual(casualParsed, []);

  // Below 70% answer coverage -> returns null so caller falls back to regex.
  const lowCoverage = mobileToolIntent.parseMobileToolIntentAnswers(
    {
      answers: {
        mob_exp_financial: { noul: 0.9 },
        mob_exp_social: { noul: 0.1 },
      },
    },
    pending,
  );
  assert.equal(lowCoverage, null);
});

test('P2-2: applyMobileToolExpansionVerdict prevents regex false positives, preserves sticky domains, and degrades cleanly', () => {
  const noisyCasualPrompt = '我今天任务好多，先发个链接看看行业动态，明天再说';
  // Regex alone would falsely trigger orchestration + automation + social + metaweb.
  const regexOnly = toolRegistry.resolveMobileToolExpansions([], noisyCasualPrompt);
  assert.ok(regexOnly.length >= 3);

  // Cerebellum semantic verdict [] suppresses those false expansions completely.
  assert.deepEqual(
    toolRegistry.applyMobileToolExpansionVerdict([], noisyCasualPrompt, []),
    [],
  );

  // Sticky prior expansions remain intact on follow-up turns.
  assert.deepEqual(
    toolRegistry.applyMobileToolExpansionVerdict(['financial'], '继续', []),
    ['financial'],
  );

  // Null/undefined cerebellum verdict degrades cleanly to regex fallback.
  assert.deepEqual(
    toolRegistry.applyMobileToolExpansionVerdict(['financial'], '看看今天的 buzz 动态', null),
    toolRegistry.resolveMobileToolExpansions(['financial'], '看看今天的 buzz 动态'),
  );
});

test('P2-2: runCerebellumTurnDecisions bundles mobileToolExpansions into one /v1/systemone call', async () => {
  let requests = 0;
  let capturedBody = null;
  const fetchImpl = async (_url, init) => {
    requests += 1;
    capturedBody = JSON.parse(String(init.body));
    return {
      ok: true,
      async json() {
        return {
          answers: {
            experience: { noul: 0.1 },
            'twin-impression': { noul: 0.1 },
            'knowledge-bases': { noul: 0.1 },
            'remote-services': { noul: 0.1 },
            'team-culture': { noul: 0.1 },
            mob_exp_workerEconomy: { noul: 0.05 },
            mob_exp_financial: { noul: 0.91 },
            mob_exp_social: { noul: 0.08 },
            mob_exp_metaweb: { noul: 0.1 },
            mob_exp_orchestration: { noul: 0.12 },
            mob_exp_memoryAdvanced: { noul: 0.04 },
            mob_exp_automation: { noul: 0.06 },
          },
        };
      },
    };
  };

  const result = await turnDecisionBundle.runCerebellumTurnDecisions({
    config: {
      provider: 'deepseek',
      baseUrl: 'https://example.invalid',
      apiKey: 'test-key',
      model: 'test-model',
    },
    fetchImpl,
    decisions: {
      currentUserText: '帮我查下我的钱包余额',
      memories: [],
      knowledge: [],
      skills: [],
      services: [],
      includeGate: true,
      includeMobileToolExpansions: true,
      currentMobileExpansions: [],
    },
  });

  assert.equal(requests, 1);
  assert.ok(capturedBody.questions.mob_exp_financial);
  assert.deepEqual(result?.mobileToolExpansions, ['financial']);

  // Already-expanded domains are omitted from questions on follow-up turns.
  let followUpBody = null;
  await turnDecisionBundle.runCerebellumTurnDecisions({
    config: {
      provider: 'deepseek',
      baseUrl: 'https://example.invalid',
      apiKey: 'test-key',
      model: 'test-model',
    },
    fetchImpl: async (_url, init) => {
      followUpBody = JSON.parse(String(init.body));
      return { ok: false };
    },
    decisions: {
      currentUserText: '继续',
      memories: [],
      knowledge: [],
      skills: [],
      services: [],
      includeGate: false,
      includeMobileToolExpansions: true,
      currentMobileExpansions: ['financial', 'automation'],
    },
  });
  assert.equal(followUpBody.questions.mob_exp_financial, undefined);
  assert.equal(followUpBody.questions.mob_exp_automation, undefined);
  assert.ok(followUpBody.questions.mob_exp_social);
});

test('P2-2: coworkRunner and main wire prepareMobileTurnDecisions with single-bundle reuse', () => {
  const runnerSrc = fs.readFileSync(path.join(repoRoot, 'src/main/libs/coworkRunner.ts'), 'utf8');
  assert.match(runnerSrc, /await this\.prepareMobileTurnDecisions\(sessionId, activeSession, prompt\)/);
  assert.match(runnerSrc, /includeMobileToolExpansions:\s*true/);
  assert.match(runnerSrc, /activeForDecisions\?\.pendingTurnDecisions\?\.prompt === prompt/);
  // Supersession (2026-12-15): upstream moved the verdict application inline —
  // the old direct call `applyMobileToolExpansionVerdict(previous, prompt,
  // cerebellumExpanded)` was replaced by the equivalent verdict-preferred /
  // regex-fallback shape feeding settleMobileToolExpansionTurn (sticky via the
  // activity state). Same intent, re-anchored to the current source; the
  // helper itself still lives in toolCapabilityRegistry.ts.
  assert.match(
    runnerSrc,
    /const baseExpansions = cerebellumExpanded !== null\s*\?\s*cerebellumExpanded\s*:\s*detectMobileToolExpansions\(prompt\);/,
    'verdict preferred, regex fallback',
  );
  assert.match(runnerSrc, /this\.settleMobileToolExpansionTurn\(sessionId, intentExpansions, crossUserLocked\)/, 'sticky settle application');

  const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main/main.ts'), 'utf8');
  assert.match(mainSrc, /includeMobileToolExpansions:\s*input\.includeMobileToolExpansions === true/);
  assert.match(mainSrc, /mobileToolExpansions:\s*outcome\.mobileToolExpansions \?\? null/);
});

test('Option 3: <browser_guide> and motion-video guidance are gated by turn intent and active browser URI', () => {
  const runnerMod = loadWithMockedElectron('../dist-electron/main/libs/coworkRunner.js');
  assert.equal(runnerMod.shouldInjectBrowserGuideForTurn('GM', null), false);
  assert.equal(runnerMod.shouldInjectBrowserGuideForTurn('你好，帮我查一下今天待办', 'preview-metaapp://localhost/tmp/live-stage/index.html'), false);
  assert.equal(runnerMod.shouldInjectBrowserGuideForTurn('帮我看看上一轮结果', 'preview-metaapp://localhost/tmp/reports/digest.html'), false);
  assert.equal(runnerMod.shouldInjectBrowserGuideForTurn('打开一个好玩的 MetaApp 看看', null), true);
  assert.equal(runnerMod.shouldInjectBrowserGuideForTurn('当前页面显示了什么？', null), true);
  assert.equal(runnerMod.shouldInjectBrowserGuideForTurn('继续', 'metaapp://abcd1234i0'), true);

  const sampleGuide = [
    '<browser_guide>',
    'How to FIND apps for the user:',
    '- search_metaapps',
    'Building Motion Videos (motion-video tag) with shared preference evidence:',
    '<motion_video_guide>',
    '- search_preference_comparisons',
    '</motion_video_guide>',
    'How to FIND people and bots for the user:',
    '</browser_guide>',
  ].join('\n');
  const filtered = runnerMod.filterBrowserGuideForTurn(sampleGuide, '帮我找一个好用的 MetaApp');
  assert.ok(!filtered.includes('search_preference_comparisons'), 'non-video browser turn drops motion-video preference block');
  assert.ok(filtered.includes('search_metaapps'));

  const videoFiltered = runnerMod.filterBrowserGuideForTurn(sampleGuide, '帮我制作一个 motion-video 短片');
  assert.ok(videoFiltered.includes('search_preference_comparisons'), 'video turn keeps motion-video preference block');
  assert.ok(!videoFiltered.includes('<motion_video_guide>'), 'wrapper tags are stripped before prompt injection');
});

test('Mobile financial intent expands on bare-ticker prices, NFTs/goods, and asset bridges without breaking MetaWeb-only queries', () => {
  const financialPositivePrompts = [
    '再帮我查一下MetaID的价格。',
    'ETH现在多少钱？',
    '把 0.01 BTC 跨到 MVC',
    '查一下 ab_demo_123 进度',
    '看看 MetaBot Avatar 官方系列有什么在卖',
    '查一下我的数字藏品',
    '帮我看看 MetaID 的盘口和买单',
  ];
  for (const prompt of financialPositivePrompts) {
    const expanded = toolRegistry.resolveMobileToolExpansions([], prompt);
    assert.ok(
      expanded.includes('financial'),
      `expected mobile regex fallback to expand financial for "${prompt}", got [${expanded.join(', ')}]`,
    );
  }

  for (const metawebOnlyPrompt of ['什么是 MetaID 协议？', '搜索 MetaWeb 上的一个协议']) {
    const expanded = toolRegistry.resolveMobileToolExpansions([], metawebOnlyPrompt);
    assert.equal(
      expanded.includes('financial'),
      false,
      `expected "${metawebOnlyPrompt}" NOT to expand financial, got [${expanded.join(', ')}]`,
    );
  }

  assert.match(mobileToolIntent.CEREBELLUM_MOBILE_EXPANSION_INSTRUCTIONS.financial, /with or without `\$/);
  assert.match(mobileToolIntent.CEREBELLUM_MOBILE_EXPANSION_INSTRUCTIONS.financial, /asset bridge/i);
  assert.match(mobileToolIntent.CEREBELLUM_MOBILE_EXPANSION_INSTRUCTIONS.metaweb, /MetaID的价格/);
});

test('Mobile service-ordering intent expands AI-Internet discovery (metaweb) and private chat (social) together', () => {
  const orderingPrompts = [
    '我想点一杯瑞幸咖啡',
    '我想喝一杯瑞幸',
    '看看你能不能帮我点一杯咖啡',
    '帮我点一杯生椰拿铁，少冰',
    '来杯冰美式',
    '我想点单，来一份拿铁',
    'Can you get me a coffee?',
    'Order me a latte please',
    'I want a coffee pickup order',
  ];
  for (const prompt of orderingPrompts) {
    const expanded = toolRegistry.resolveMobileToolExpansions([], prompt);
    for (const family of ['social', 'metaweb']) {
      assert.ok(
        expanded.includes(family),
        `expected "${prompt}" to expand ${family}, got [${expanded.join(', ')}]`,
      );
    }
  }
  // Naming the clerk Bot in a plain "send it a message" request must NOT force
  // the broader ordering-intent expansion (serverMode.test pins ['social']).
  assert.deepEqual(toolRegistry.detectMobileServiceOrderingExpansions('我让你给一个名字叫做瑞幸店员的 bot 发消息'), []);
  assert.deepEqual(toolRegistry.detectMobileServiceOrderingExpansions('那你现在能够给这个叫瑞幸店员的 bot 发消息吗？'), []);
  // Casual mentions that are not ordering requests stay slim.
  for (const casual of ['今天天气怎么样', '这个电影好看吗', '刚才那杯咖啡太好喝了']) {
    const expanded = toolRegistry.resolveMobileToolExpansions([], casual);
    assert.equal(expanded.includes('social'), false, `"${casual}" must not expand social`);
  }
  assert.match(mobileToolIntent.CEREBELLUM_MOBILE_EXPANSION_INSTRUCTIONS.social, /pickup coffee/i);
  assert.match(mobileToolIntent.CEREBELLUM_MOBILE_EXPANSION_INSTRUCTIONS.metaweb, /Luckin coffee/i);
});

test('Explicit service-ordering intent survives an empty cerebellum verdict and sticky expansions survive turn settle', () => {
  // Deterministic helper ignores the semantic verdict.
  assert.deepEqual(toolRegistry.detectMobileServiceOrderingExpansions('我想点一杯瑞幸咖啡'), ['social', 'metaweb']);
  assert.deepEqual(toolRegistry.detectMobileServiceOrderingExpansions('just chatting'), []);
  assert.deepEqual(
    toolRegistry.applyMobileToolExpansionVerdict([], '我想点一杯瑞幸咖啡', []),
    ['social', 'metaweb'],
  );
  assert.deepEqual(
    toolRegistry.applyMobileToolExpansionVerdict(['financial'], '帮我点一杯咖啡', ['financial']),
    ['financial', 'social', 'metaweb'],
  );

  const runnerSrc = fs.readFileSync(path.join(repoRoot, 'src/main/libs/coworkRunner.ts'), 'utf8');
  // removeActiveSession must not wipe the multi-turn sticky expansion state.
  const removeStart = runnerSrc.indexOf('private removeActiveSession(');
  const removeEnd = runnerSrc.indexOf('private ', removeStart + 10);
  const removeBody = runnerSrc.slice(removeStart, removeEnd > removeStart ? removeEnd : removeStart + 2000);
  assert.doesNotMatch(removeBody, /this\.mobileToolExpansions\.delete\(sessionId\)/, 'sticky expansions must survive turn settle');
  assert.doesNotMatch(removeBody, /this\.mobileToolExpansionActivity\.delete\(sessionId\)/, 'sticky activity must survive turn settle');
  // prepareMobileTurnDecisions merges explicit ordering expansions with the cerebellum verdict.
  assert.match(runnerSrc, /detectMobileServiceOrderingExpansions\(prompt\)/);
  assert.match(runnerSrc, /Array\.from\(new Set\(\[\.\.\.baseExpansions, \.\.\.forcedExpansions\]\)\)/);
  assert.match(runnerSrc, /isMobilePeerRelayActive\?\.\(sessionId\)/);
});
