// Studio chapter close flow (Phase 1 slice 2, owner ruling 方案 B): the
// close path end-to-end — preload channel → main handler → runner
// closeSessionChapter (idle-time LLM card with deterministic fallback →
// durable chapter row → native compactNow → next chapter → divider message)
// → composer tool-row button is HIDDEN (owner ruling 2026-11-19): chapters close
// automatically (budget / task boundary), and the plumbing stays because the
// auto path and the frozen mobile contract ride the same channel.
// Pure-module behavior is unit-tested; the
// plumbing is pinned with static wiring checks (house style for this area).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  buildStudioChapterCardFallback,
  buildStudioChapterCardSystemPrompt,
  buildStudioChapterCardUserPrompt,
  formatStudioChapterRecallBlock,
  formatStudioChaptersPromptBlock,
  generateStudioChapterCard,
  parseStudioChapterCardResponse,
  parseStudioChapterContentJson,
  splitStudioChapterMessagesIntoSegments,
  studioChapterCardToJson,
  STUDIO_CHAPTER_CARD_TITLE_MAX_CHARS,
  STUDIO_CHAPTER_CARD_SUMMARY_MAX_CHARS,
} from '../src/main/libs/studioChapterCard';

const here = dirname(fileURLToPath(import.meta.url));
const readSource = (relative: string): string => readFileSync(join(here, relative), 'utf8');
const runnerSource = readSource('../src/main/libs/coworkRunner.ts');
const preloadSource = readSource('../src/main/preload.ts');
const mainSource = readSource('../src/main/main.ts');
const allowlistSource = readSource('../src/main/gateway/allowlist.ts');
const contractSource = readSource('../src/mobile/generated/ipc-contract.json');
const panelSource = readSource('../src/renderer/features/botBrowser/BotBrowserCoworkPanel.tsx');
const i18nSource = readSource('../src/renderer/services/i18n.ts');

const msg = (type: 'user' | 'assistant', content: string, timestamp = Date.now()) =>
  ({ id: `${type}-${Math.random()}`, type, content, timestamp }) as never;

test('parseStudioChapterCardResponse accepts bare and fenced JSON, rejects garbage', () => {
  const card = parseStudioChapterCardResponse(
    '{"title":"NFT 封面修复","summary":"定位到铸造代码未传封面参数。","decisions":["修转换程序"],"artifacts":["pin://abc"],"open_loops":["等主人验收"]}',
  );
  assert.ok(card);
  assert.equal(card.title, 'NFT 封面修复');
  assert.equal(card.openLoops[0], '等主人验收');

  const fenced = parseStudioChapterCardResponse('```json\n{"title":"t","summary":"s"}\n```');
  assert.ok(fenced, 'fenced JSON parses');

  const proseWrapped = parseStudioChapterCardResponse('Here is the card:\n{"title":"t","summary":"s"}\nDone.');
  assert.ok(proseWrapped, 'JSON embedded in prose parses');

  assert.equal(parseStudioChapterCardResponse('not json at all'), null);
  assert.equal(parseStudioChapterCardResponse('{"title":"","summary":""}'), null, 'empty title AND summary is not a card');
  assert.equal(parseStudioChapterCardResponse('{"decisions":["only decisions"]}'), null);
  assert.equal(parseStudioChapterCardResponse(null), null);
});

test('parseStudioChapterCardResponse enforces the field caps', () => {
  const card = parseStudioChapterCardResponse(JSON.stringify({
    title: '长'.repeat(500),
    summary: 'x'.repeat(5_000),
    decisions: Array.from({ length: 25 }, (_, i) => `d${i}`).concat(['y'.repeat(400)]),
    artifacts: [],
    open_loops: [],
  }));
  assert.ok(card);
  assert.equal(card.title.length, STUDIO_CHAPTER_CARD_TITLE_MAX_CHARS);
  assert.equal(card.summaryMarkdown.length, STUDIO_CHAPTER_CARD_SUMMARY_MAX_CHARS);
  assert.equal(card.decisions.length, 10, 'item count capped at 10');
  assert.ok(card.decisions[0] === 'd0');
  assert.ok(card.decisions[9].endsWith('…') || card.decisions[9].length <= 400);
});

test('the deterministic fallback digest always produces a card', () => {
  const empty = buildStudioChapterCardFallback([]);
  assert.ok(empty.summaryMarkdown.includes('fallback'));
  const messages = [
    msg('user', '你能查一下钱包里的 NFT 吗'),
    msg('assistant', '查到了三枚,列表已发。'),
    msg('user', '好的,那第 2 枚的封面修一下'),
  ];
  const card = buildStudioChapterCardFallback(messages);
  assert.ok(card.title.includes('NFT') || card.title.length > 0, 'title derives from the opening user message');
  assert.ok(card.summaryMarkdown.includes('Latest exchanges'));
  assert.ok(card.summaryMarkdown.includes('封面'));
});

test('the chapter-card prompts carry the open-loops emphasis and a transcript budget', () => {
  const system = buildStudioChapterCardSystemPrompt();
  assert.ok(system.includes('open_loops'), 'the schema field is named');
  assert.ok(system.includes('losing an open loop re-creates a deadlock'), 'open loops are called out as the most important field');
  assert.ok(system.includes('JSON'));
  const small = buildStudioChapterCardUserPrompt([
    msg('user', '你好'),
    msg('system', 'hidden from the card'),
    msg('assistant', '在的'),
  ]);
  assert.ok(small.includes('Owner: 你好'));
  assert.ok(small.includes('Assistant: 在的'));
  assert.ok(!small.includes('hidden from the card'), 'system rows never reach the card');
  // Tail budget: with a huge chapter the OPENING drops out of the window and
  // the transcript is capped — the card LLM sees the newest 24K chars.
  const huge = buildStudioChapterCardUserPrompt([
    msg('user', '你好'),
    ...Array.from({ length: 900 }, () => msg('user', '很长的一段对话内容'.repeat(40))),
  ]);
  assert.ok(huge.length <= 24_050, `transcript is capped (got ${huge.length})`);
  assert.ok(!huge.includes('你好'), 'the opening fell out of the tail window');
});

test('studioChapterCardToJson serializes exactly the structured fields', () => {
  const json = JSON.parse(studioChapterCardToJson({ title: 't', summaryMarkdown: 's', decisions: ['d'], artifacts: ['pin://x'], openLoops: ['o'] }));
  assert.deepEqual(json, { decisions: ['d'], artifacts: ['pin://x'], open_loops: ['o'] });
});

test('the runner close flow guards, closes, compacts, and opens the next chapter', () => {
  assert.ok(runnerSource.includes('async closeSessionChapter('), 'the runner exposes closeSessionChapter');
  assert.ok(
    /studioChapterCloseInFlight\.has\(sessionId\)/.test(runnerSource),
    'double-click guard: an in-flight close rejects a second request',
  );
  assert.ok(
    /localTurnState !== 'none'/.test(runnerSource.slice(runnerSource.indexOf('async closeSessionChapter('), runnerSource.indexOf('async closeSessionChapter(') + 2500)),
    'busy-turn guard before closing',
  );
  const flow = runnerSource.slice(runnerSource.indexOf('async closeSessionChapter('));
  assert.ok(flow.includes('message.sequence < options.boundaryBeforeSequence'), 'new topic and response are excluded from the old chapter card');
  const compactionAt = flow.indexOf('this.requestManualCompaction');
  assert.ok(flow.indexOf('this.store.closeStudioChapter') < compactionAt, 'the card is durable BEFORE compaction runs');
  assert.ok(flow.includes('sessionChapterDivider'), 'a divider system message marks the boundary');
  assert.ok(flow.includes('message.sequence < options.boundaryBeforeSequence'), 'semantic boundary messages stay in the next chapter');
  assert.ok(
    flow.indexOf('this.store.ensureActiveStudioChapter(', compactionAt) > compactionAt,
    'the next chapter opens after compaction (the early ensure is the get-or-create of the CURRENT chapter)',
  );
  assert.ok(flow.includes('buildStudioChapterCardFallback'), 'the deterministic digest backs the LLM card');
});

test('the IPC channel is plumbed end to end and allowlisted', () => {
  assert.ok(preloadSource.includes("ipcRenderer.invoke('cowork:session:closeChapter', sessionId)"));
  assert.ok(mainSource.includes("registerIpcHandler('cowork:session:closeChapter'"));
  assert.ok(
    allowlistSource.includes("'cowork:session:closeChapter': { tier: 'P1'"),
    'gateway allowlist carries the channel at the compact tier',
  );
  assert.ok(contractSource.includes('closeChapter'), 'the regenerated IPC contract includes the channel');
});

test('the manual chapter close button stays out of the composer tool row (owner ruling: chapters close automatically)', () => {
  assert.ok(!panelSource.includes('<StudioChapterCloseButton'), 'the button is NOT mounted in the panel');
  assert.ok(!panelSource.includes('StudioChapterCloseButton'), 'no dangling import or reference either');
  // The divider chips still render the manual close reason (an explicit
  // close can still arrive over the IPC/mobile path), so the i18n block
  // keeps its keys in both languages.
  const zhBlock = i18nSource.slice(i18nSource.indexOf('coworkManualCompact: \'手动压缩\''), i18nSource.indexOf('coworkManualCompact: \'手动压缩\'') + 500);
  const enBlock = i18nSource.slice(i18nSource.indexOf("coworkManualCompact: 'Compact now'"), i18nSource.indexOf("coworkManualCompact: 'Compact now'") + 500);
  assert.ok(zhBlock.includes('studioChapterClose:'));
  assert.ok(enBlock.includes('studioChapterClose:'));
  assert.ok(zhBlock.includes('studioChapterReasonManual:'));
  assert.ok(enBlock.includes('studioChapterReasonManual:'));
});

test('splitStudioChapterMessagesIntoSegments preserves early, middle, and closing dialogue across >24K chapters', () => {
  const messages = [
    msg('user', 'OPENING_DECISION_ALPHA: 确定采用蓝金配色与双栏布局'),
    msg('assistant', '已记录蓝金配色方案，产出初稿 reports/alpha-spec.html。'),
    ...Array.from({ length: 120 }, (_, i) =>
      msg(i % 2 === 0 ? 'user' : 'assistant', `第 ${i} 轮讨论细节 `.repeat(35)),
    ),
    msg('user', 'MIDDLE_RULING_BETA: 接口统一走 pin://beta-contract-001'),
    ...Array.from({ length: 120 }, (_, i) =>
      msg(i % 2 === 0 ? 'user' : 'assistant', `后续推进内容 ${i} `.repeat(35)),
    ),
    msg('assistant', 'CLOSING_STATE_GAMMA: 后端已合并，等待主人确认是否发链。'),
  ];
  const segments = splitStudioChapterMessagesIntoSegments(messages, 24_000, 10);
  assert.ok(segments.length >= 3, `expected multi-segment split, got ${segments.length}`);
  const combined = segments.join('\n');
  assert.ok(combined.includes('OPENING_DECISION_ALPHA'), 'early opening decision survives segmentation');
  assert.ok(combined.includes('MIDDLE_RULING_BETA'), 'middle ruling survives segmentation');
  assert.ok(combined.includes('CLOSING_STATE_GAMMA'), 'closing state survives segmentation');
});

test('generateStudioChapterCard synthesizes multi-segment chapters and carries/prunes open loops', async () => {
  const messages = [
    msg('user', '早期拍板：统一使用 SQLite WAL 模式'),
    ...Array.from({ length: 140 }, (_, i) =>
      msg(i % 2 === 0 ? 'user' : 'assistant', `中间长对话段落 ${i} `.repeat(32)),
    ),
    msg('assistant', '已交付 reports/wal-benchmark.html 与 pin://wal999，之前欠的旧账单核对也已完成；下一步等主人确认压测参数。'),
  ];
  const seenPrompts: Array<{ sys: string; usr: string }> = [];
  const result = await generateStudioChapterCard({
    messages,
    previousOpenLoops: ['核对旧账单', '确认 Q4 预算上限'],
    callLlm: async (sys, usr) => {
      seenPrompts.push({ sys, usr });
      if (usr.startsWith('prior_open_loops:\n') || usr.startsWith('Segment #')) {
        const isFirst = usr.includes('Segment #1 ');
        return JSON.stringify({
          summary: isFirst ? '拍板使用 SQLite WAL 模式' : '交付压测报告并完成旧账单核对',
          decisions: isFirst ? ['统一使用 SQLite WAL 模式'] : [],
          artifacts: isFirst ? [] : ['reports/wal-benchmark.html', 'pin://wal999'],
          open_loops: isFirst ? [] : ['等主人确认压测参数'],
          resolved_loops: isFirst ? [] : ['核对旧账单'],
        });
      }
      // Synthesis call
      return JSON.stringify({
        title: 'SQLite WAL 升级与压测交付',
        summary: '完成 SQLite WAL 模式拍板与压测报告交付，旧账单已核销。',
        decisions: ['统一使用 SQLite WAL 模式'],
        artifacts: ['reports/wal-benchmark.html', 'pin://wal999'],
        open_loops: ['确认 Q4 预算上限', '等主人确认压测参数'],
      });
    },
  });

  assert.equal(result.source, 'llm');
  assert.ok(result.segmentCount >= 2, 'multi-segment path ran');
  assert.ok(seenPrompts.length >= 3, 'ran segment digest calls + 1 synthesis call');
  assert.deepEqual(result.card.decisions, ['统一使用 SQLite WAL 模式']);
  assert.deepEqual(result.card.artifacts, ['reports/wal-benchmark.html', 'pin://wal999']);
  assert.deepEqual(result.card.openLoops, ['确认 Q4 预算上限', '等主人确认压测参数']);
});

test('generateStudioChapterCard deterministically merges segment digests when synthesis LLM call fails', async () => {
  const messages = [
    msg('user', '第一阶段：决定启用缓存前缀优化'),
    ...Array.from({ length: 120 }, (_, i) =>
      msg(i % 2 === 0 ? 'user' : 'assistant', `填充长段落 ${i} `.repeat(32)),
    ),
    msg('assistant', '最后阶段：产出 reports/cache-audit.html'),
  ];
  const result = await generateStudioChapterCard({
    messages,
    previousOpenLoops: ['旧待办A', '旧待办B'],
    callLlm: async (_sys, usr) => {
      if (usr.includes('Chronological segment digests')) {
        throw new Error('synthesis timeout');
      }
      const isSeg1 = usr.includes('Segment #1 ');
      return JSON.stringify({
        summary: isSeg1 ? '决定启用缓存前缀优化' : '产出缓存审计报告并完成旧待办A',
        decisions: isSeg1 ? ['启用缓存前缀优化'] : [],
        artifacts: isSeg1 ? [] : ['reports/cache-audit.html'],
        open_loops: isSeg1 ? [] : ['等主人审阅缓存报告'],
        resolved_loops: isSeg1 ? [] : ['旧待办A'],
      });
    },
  });

  assert.equal(result.source, 'llm', 'segment digests still count as structured LLM extraction');
  assert.deepEqual(result.card.decisions, ['启用缓存前缀优化']);
  assert.ok(result.card.artifacts.includes('reports/cache-audit.html'));
  assert.deepEqual(result.card.openLoops, ['旧待办B', '等主人审阅缓存报告']);
});

test('formatStudioChaptersPromptBlock and formatStudioChapterRecallBlock surface structured decisions, artifacts, and open loops', () => {
  const block = formatStudioChaptersPromptBlock([
    {
      chapterIndex: 1,
      title: '品牌视觉定稿',
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_600_000,
      closeReason: 'task_boundary',
      summaryMarkdown: '确定主视觉配色并交付品牌手册。',
      contentJson: JSON.stringify({
        decisions: ['主色调采用深海蓝'],
        artifacts: ['reports/brand-guide.html'],
        open_loops: ['补齐移动端图标规范'],
      }),
      llmId: 'glm-5.3-flash',
    },
    {
      chapterIndex: 2,
      title: '链上合约部署',
      startedAt: 1_700_000_700_000,
      endedAt: 1_700_001_200_000,
      closeReason: 'budget',
      summaryMarkdown: '完成测试网部署并验证签名流程。\n包含多轮回归验证细节。',
      contentJson: JSON.stringify({
        decisions: ['手续费上限设为 2000 sat'],
        artifacts: ['pin://contract-v2-pin', 'ltt_deploy_01'],
        open_loops: ['补齐移动端图标规范', '等主人拍板主网发布时间'],
      }),
      llmId: 'glm-5.3-flash',
    },
    {
      chapterIndex: 3,
      title: '',
      startedAt: 1_700_001_200_000,
      endedAt: null,
      closeReason: null,
      summaryMarkdown: '',
      contentJson: '{}',
    },
  ]);

  assert.ok(block.includes('[open_loop] 补齐移动端图标规范'), 'carried open loop is pinned');
  assert.ok(block.includes('The current owner message and latest exchange define the live focus'), 'old chapter context must not displace the live request');
  assert.ok(block.includes('[open_loop] 等主人拍板主网发布时间'), 'latest open loop is pinned');
  assert.ok(block.includes('Latest closed chapter handoff — #2 "链上合约部署"'), 'latest closed chapter handoff is pinned');
  assert.ok(block.includes('手续费上限设为 2000 sat'), 'latest chapter decisions are injected');
  assert.ok(block.includes('pin://contract-v2-pin'), 'latest chapter artifacts are injected');
  assert.ok(block.includes('- #1 "品牌视觉定稿"'), 'earlier chapter appears in compact index');
  assert.ok(block.includes('[1 decision(s), 1 artifact(s)]'), 'earlier chapter index shows structured counts');

  const parsed = parseStudioChapterContentJson('{"decisions":["d1"],"artifacts":["pin://a1"],"open_loops":["loop1"]}');
  assert.deepEqual(parsed, { decisions: ['d1'], artifacts: ['pin://a1'], openLoops: ['loop1'] });

  const recallText = formatStudioChapterRecallBlock(
    {
      chapterIndex: 2,
      title: '链上合约部署',
      startedAt: 1_700_000_700_000,
      endedAt: 1_700_001_200_000,
      closeReason: 'budget',
      summaryMarkdown: '完成测试网部署',
      contentJson: JSON.stringify({
        decisions: ['手续费上限设为 2000 sat'],
        artifacts: ['pin://contract-v2-pin'],
        open_loops: ['等主人拍板主网发布时间'],
      }),
    },
    (s) => s,
  );
  assert.ok(recallText.includes('Decisions: 手续费上限设为 2000 sat'));
  assert.ok(recallText.includes('Artifacts: pin://contract-v2-pin'));
  assert.ok(recallText.includes('Open loops: 等主人拍板主网发布时间'));
});
