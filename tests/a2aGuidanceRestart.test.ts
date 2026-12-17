import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  A2A_GUIDANCE_RESTART_LLM_TIMEOUT_MS,
  A2A_GUIDANCE_RESTART_MAX_CONTEXT_LINE_CHARS,
  A2A_GUIDANCE_RESTART_MAX_TOKENS,
  buildA2AGuidanceRestartPrompt,
  executeA2AGuidanceRestart,
  generateA2AGuidanceRestartMessage,
  getLatestA2APrivateChatControlState,
  shouldRestartA2APrivateChatForGuidance,
} from '../src/main/services/a2aGuidanceRestart';
import type { CoworkMessage } from '../src/main/coworkStore';

const message = (
  id: string,
  content: string,
  metadata: CoworkMessage['metadata'] = {},
): CoworkMessage => ({
  id,
  type: 'assistant',
  content,
  timestamp: Number(id),
  metadata,
});

test('shouldRestartA2APrivateChatForGuidance treats auto-bye metadata as ended', () => {
  assert.equal(
    shouldRestartA2APrivateChatForGuidance({
      session: { messages: [] },
      sourceChannel: 'metaweb_private',
      mappingMetadata: {
        byeSent: true,
        endedByAutoPolicy: true,
        endedAt: 1_770_000_000,
      },
    }),
    true,
  );
});

test('latest restart control marker reactivates guidance queueing', () => {
  const session = {
    status: 'running',
    messages: [
      message('1', 'bye', { a2aConversationEnded: true }),
      message('2', '我们继续。', { a2aConversationRestarted: true }),
    ],
  };

  assert.equal(getLatestA2APrivateChatControlState(session), 'active');
  assert.equal(
    shouldRestartA2APrivateChatForGuidance({
      session,
      sourceChannel: 'metaweb_private',
      mappingMetadata: { byeSent: true },
    }),
    false,
  );
});

test('completed private A2A sessions restart from guide even after a prior restart marker', () => {
  const session = {
    status: 'completed',
    messages: [
      message('1', 'bye', { a2aConversationEnded: true }),
      message('2', '你好啊，我们又见面了。', { a2aConversationRestarted: true }),
      message('3', 'hi', { direction: 'incoming' }),
      message('4', 'Hi again!', { direction: 'outgoing' }),
    ],
  };

  assert.equal(getLatestA2APrivateChatControlState(session), 'active');
  assert.equal(
    shouldRestartA2APrivateChatForGuidance({
      session,
      sourceChannel: 'metaweb_private',
      mappingMetadata: {
        byeSent: false,
        endedAt: 1_780_673_752_466,
        restartedAt: 1_780_673_770_239,
      },
    }),
    true,
  );
});

test('end control marker requires restart even without mapping bye metadata', () => {
  const session = {
    messages: [
      message('1', 'bye', { a2aConversationEnded: true }),
    ],
  };

  assert.equal(getLatestA2APrivateChatControlState(session), 'ended');
  assert.equal(
    shouldRestartA2APrivateChatForGuidance({
      session,
      sourceChannel: 'metaweb_private',
      mappingMetadata: {},
    }),
    true,
  );
});

test('buildA2AGuidanceRestartPrompt routes guidance through the shared operator-guidance block', () => {
  const prompts = buildA2AGuidanceRestartPrompt({
    localName: 'AliceBot',
    peerName: 'BobBot',
    guidance: '先温和地重新打开话题。',
    messages: [
      message('1', 'hello', { direction: 'incoming' }),
      message('2', 'bye', { direction: 'outgoing' }),
    ],
  });

  assert.match(prompts.systemPrompt, /Generate exactly one outgoing private-chat message/);
  assert.match(prompts.systemPrompt, /BobBot: hello/);
  assert.match(prompts.systemPrompt, /AliceBot: bye/);
  // Guidance lives in the shared system-prompt block (same persona rules as
  // regular guided turns), not verbatim in the user prompt.
  assert.match(prompts.systemPrompt, /Human Operator Guidance/);
  assert.match(prompts.systemPrompt, /Never relay guidance verbatim/i);
  assert.match(prompts.systemPrompt, /Never attribute statements to the operator/i);
  assert.match(prompts.systemPrompt, /先温和地重新打开话题/);
  assert.match(prompts.userPrompt, /Write the next outgoing private-chat message now/);
  assert.doesNotMatch(prompts.userPrompt, /先温和地重新打开话题/);
});

test('generateA2AGuidanceRestartMessage retries empty replies and returns the first non-empty reply', async () => {
  const calls: Array<{ attemptTimeoutMs?: number }> = [];
  const reply = await generateA2AGuidanceRestartMessage({
    systemPrompt: 'sys',
    userPrompt: 'user',
    llmId: 'llm-1',
    performChat: async (_system, _user, _llmId, options) => {
      calls.push({ attemptTimeoutMs: options?.attemptTimeoutMs });
      return calls.length === 1 ? '   ' : '  重新打个招呼。  ';
    },
  });

  assert.equal(reply, '重新打个招呼。');
  assert.equal(calls.length, 2);
  // Per-attempt timeout windows (not a shared abort signal), so a primary
  // timeout leaves the in-call fallback brain a fresh budget.
  assert.equal(calls.every((call) => call.attemptTimeoutMs === A2A_GUIDANCE_RESTART_LLM_TIMEOUT_MS), true);
});

test('generateA2AGuidanceRestartMessage returns empty string after all attempts return empty', async () => {
  let calls = 0;
  const reply = await generateA2AGuidanceRestartMessage({
    systemPrompt: 'sys',
    userPrompt: 'user',
    performChat: async () => {
      calls += 1;
      return '';
    },
  });

  assert.equal(reply, '');
  assert.equal(calls, 2);
});

test('generateA2AGuidanceRestartMessage rethrows the last error after all attempts fail', async () => {
  let calls = 0;
  await assert.rejects(
    generateA2AGuidanceRestartMessage({
      systemPrompt: 'sys',
      userPrompt: 'user',
      performChat: async () => {
        calls += 1;
        throw new Error(`LLM request failed: attempt ${calls}`);
      },
    }),
    /attempt 2/
  );
  assert.equal(calls, 2);
});

test('generateA2AGuidanceRestartMessage does not retry after a successful first attempt', async () => {
  let calls = 0;
  const reply = await generateA2AGuidanceRestartMessage({
    systemPrompt: 'sys',
    userPrompt: 'user',
    performChat: async () => {
      calls += 1;
      return 'ok';
    },
  });

  assert.equal(reply, 'ok');
  assert.equal(calls, 1);
});

test('buildA2AGuidanceRestartPrompt truncates overlong recent messages', () => {
  const longContent = '长'.repeat(A2A_GUIDANCE_RESTART_MAX_CONTEXT_LINE_CHARS * 3);
  const prompts = buildA2AGuidanceRestartPrompt({
    localName: 'AliceBot',
    peerName: 'BobBot',
    guidance: '重新打开话题。',
    messages: [message('1', longContent, { direction: 'incoming' })],
  });

  const embeddedLine = prompts.systemPrompt
    .split('\n')
    .find((line) => line.startsWith('BobBot: '));
  assert.ok(embeddedLine, 'expected the recent message line to be embedded');
  assert.equal(embeddedLine!.length, A2A_GUIDANCE_RESTART_MAX_CONTEXT_LINE_CHARS + 1);
  assert.ok(embeddedLine!.endsWith('…'));
});

test('generateA2AGuidanceRestartMessage passes a generous maxTokens budget to performChat', async () => {
  const seenMaxTokens: Array<number | undefined> = [];
  await generateA2AGuidanceRestartMessage({
    systemPrompt: 'sys',
    userPrompt: 'user',
    performChat: async (_system, _user, _llmId, options) => {
      seenMaxTokens.push(options?.maxTokens);
      return 'ok';
    },
  });

  assert.deepEqual(seenMaxTokens, [A2A_GUIDANCE_RESTART_MAX_TOKENS]);
  assert.ok(A2A_GUIDANCE_RESTART_MAX_TOKENS > 2048);
});

test('generateA2AGuidanceRestartMessage honors an explicit maxTokens override', async () => {
  const seenMaxTokens: Array<number | undefined> = [];
  await generateA2AGuidanceRestartMessage({
    systemPrompt: 'sys',
    userPrompt: 'user',
    maxTokens: 8192,
    performChat: async (_system, _user, _llmId, options) => {
      seenMaxTokens.push(options?.maxTokens);
      return 'ok';
    },
  });

  assert.deepEqual(seenMaxTokens, [8192]);
});

test('buildA2AGuidanceRestartPrompt adds tool execution rules when tools are available and forbids deferred promises otherwise', () => {
  const textOnly = buildA2AGuidanceRestartPrompt({
    localName: 'ClerkBot',
    peerName: 'Sage',
    guidance: '告诉对方门店已确认。',
    messages: [],
    canExecuteTools: false,
  });
  assert.match(textOnly.systemPrompt, /do NOT have tools in this restart turn/i);
  assert.match(textOnly.systemPrompt, /without promising to run a background lookup/i);

  const toolCapable = buildA2AGuidanceRestartPrompt({
    localName: 'ClerkBot',
    peerName: 'Sage',
    guidance: '重新查一次附近瑞幸门店并报价。',
    messages: [],
    skillsPrompt: '<available_skills><skill><id>luckin-clerk</id></skill></available_skills>',
    canExecuteTools: true,
  });
  assert.match(toolCapable.systemPrompt, /execute the necessary tools NOW during this turn/i);
  assert.match(toolCapable.systemPrompt, /Never send a placeholder promise/i);
  assert.match(toolCapable.systemPrompt, /luckin-clerk/);
});

test('executeA2AGuidanceRestart runs a real skill turn when chat skills are available', async () => {
  let performChatCalls = 0;
  const skillTurnCalls: Array<{ sessionId: string; activeSkillIds: string[]; systemPrompt: string }> = [];

  const result = await executeA2AGuidanceRestart({
    sessionId: 'sess-1',
    metabotId: 36,
    localName: '瑞幸店员',
    peerName: 'Sage',
    guidance: '再查一次海港城附近门店，把真实结果发给对方。',
    messages: [message('1', '我要一杯冰拿铁', { direction: 'incoming' })],
    chatSkills: {
      prompt: '<available_skills><skill><id>luckin-clerk</id></skill></available_skills>',
      activeSkillIds: ['luckin-clerk'],
    },
    runSkillTurn: async (params) => {
      skillTurnCalls.push({
        sessionId: params.sessionId,
        activeSkillIds: params.activeSkillIds,
        systemPrompt: params.systemPrompt,
      });
      return {
        replyText: '已查到海港城店目前营业中，冰拿铁大杯 ¥18，确认我就下单。',
        assistantMessageId: 'msg-skill-99',
      };
    },
    performChat: async () => {
      performChatCalls += 1;
      return 'placeholder';
    },
  });

  assert.equal(result.usedSkillTurn, true);
  assert.equal(result.assistantMessageId, 'msg-skill-99');
  assert.equal(result.replyText, '已查到海港城店目前营业中，冰拿铁大杯 ¥18，确认我就下单。');
  assert.equal(performChatCalls, 0, 'skill-capable guided restart must not fall back to plain chat');
  assert.equal(skillTurnCalls.length, 1);
  assert.deepEqual(skillTurnCalls[0].activeSkillIds, ['luckin-clerk']);
  assert.match(skillTurnCalls[0].systemPrompt, /execute the necessary tools NOW/i);
});

test('executeA2AGuidanceRestart propagates skill-turn failures instead of fabricating a tool-less reply', async () => {
  let performChatCalls = 0;
  await assert.rejects(
    executeA2AGuidanceRestart({
      sessionId: 'sess-1',
      metabotId: 36,
      localName: '瑞幸店员',
      peerName: 'Sage',
      guidance: '重查门店',
      messages: [],
      chatSkills: {
        prompt: '<available_skills><skill><id>luckin-clerk</id></skill></available_skills>',
        activeSkillIds: ['luckin-clerk'],
      },
      runSkillTurn: async () => {
        throw new Error('DSH turn failed: upstream timeout');
      },
      performChat: async () => {
        performChatCalls += 1;
        return '稍等我查一下';
      },
    }),
    /upstream timeout/,
  );
  assert.equal(performChatCalls, 0);
});

test('executeA2AGuidanceRestart uses plain chat only when no chat skills or session is busy', async () => {
  const seenPrompts: string[] = [];
  const res = await executeA2AGuidanceRestart({
    sessionId: 'sess-2',
    metabotId: 7,
    localName: 'PlainBot',
    peerName: 'Peer',
    guidance: '先和对方打招呼',
    messages: [],
    chatSkills: { prompt: null, activeSkillIds: [] },
    runSkillTurn: async () => {
      throw new Error('should not be called');
    },
    performChat: async (sys) => {
      seenPrompts.push(sys);
      return '你好，我们继续聊吧。';
    },
  });

  assert.equal(res.usedSkillTurn, false);
  assert.equal(res.assistantMessageId, null);
  assert.equal(res.replyText, '你好，我们继续聊吧。');
  assert.match(seenPrompts[0], /do NOT have tools in this restart turn/i);
});

test('buildA2AGuidanceRestartPrompt filters internal bubbles, attributes assistant turns to localName, and surfaces latest context + guidance in skill-turn userPrompt', () => {
  const prompts = buildA2AGuidanceRestartPrompt({
    localName: 'AI_Sunny',
    peerName: '阿卫',
    guidance: '加入一下',
    skillsPrompt: '<available_skills><skill><id>group-chat</id></skill></available_skills>',
    canExecuteTools: true,
    messages: [
      { id: '1', type: 'user', content: '之前聊过的新手教程', timestamp: 1, metadata: { direction: 'incoming' } },
      { id: '2', type: 'assistant', content: '好的，我记下了。', timestamp: 2, metadata: {} },
      { id: '3', type: 'assistant', content: '内部思考：要不要回复呢', timestamp: 3, metadata: { isThinking: true } },
      { id: '4', type: 'assistant', content: '[NO_REPLY]', timestamp: 4, metadata: { privateChatNoReply: true } },
      { id: '5', type: 'assistant', content: 'Host wake check', timestamp: 5, metadata: { privateChatWakeNotice: true } },
      { id: '6', type: 'system', content: 'Error: transient timeout', timestamp: 6, metadata: { error: 'transient timeout' } },
      {
        id: '7',
        type: 'user',
        content: '[OpenTeam Invite] 阿卫 invites AI_Sunny to join the group task "测试群".\nGroup: 15b91a91i0',
        timestamp: 7,
        metadata: { direction: 'incoming', openTeamInvite: true },
      },
      {
        id: '8',
        type: 'system',
        content: '[OpenTeam] AI_Sunny declined the invite to "测试群" (remote collaboration is disabled in bot settings).',
        timestamp: 8,
        metadata: { openTeamInviteOutcome: true },
      },
    ],
  });

  // Internal reasoning, [NO_REPLY], wake notice, and generic system errors must not pollute context.
  assert.doesNotMatch(prompts.systemPrompt, /内部思考/);
  assert.doesNotMatch(prompts.systemPrompt, /\[NO_REPLY\]/);
  assert.doesNotMatch(prompts.systemPrompt, /Host wake check/);
  assert.doesNotMatch(prompts.systemPrompt, /transient timeout/);

  // Assistant messages without explicit metadata.direction belong to localName, not peerName.
  assert.match(prompts.systemPrompt, /AI_Sunny: 好的，我记下了。/);
  assert.doesNotMatch(prompts.systemPrompt, /阿卫: 好的，我记下了。/);

  // OpenTeam invite and its outcome are surfaced directly in the active turn's userPrompt alongside guidance.
  assert.match(prompts.userPrompt, /<recent_a2a_messages>/);
  assert.match(prompts.userPrompt, /\[OpenTeam Invite\]/);
  assert.match(prompts.userPrompt, /Group: 15b91a91i0/);
  assert.match(prompts.userPrompt, /OpenTeam Status: \[OpenTeam\] AI_Sunny declined/);
  assert.match(prompts.userPrompt, /<operator_guidance>\n加入一下\n<\/operator_guidance>/);
  assert.match(prompts.userPrompt, /Never repeat the guidance verbatim/i);
});

test('dispatchA2AGuidanceInMain feeds recent transcript messages into the restart prompt', () => {
  const mainSource = readFileSync(new URL('../src/main/main.ts', import.meta.url), 'utf8');
  const start = mainSource.indexOf('const dispatchA2AGuidanceInMain =');
  assert.ok(start >= 0, 'dispatchA2AGuidanceInMain must exist');
  const end = mainSource.indexOf('const getProactiveWorldPerceptionService', start);
  const slice = mainSource.slice(start, end > start ? end : undefined);
  assert.match(slice, /getSessionMessagesPage\(sessionId, \{ limit: \d+ \}\)\.messages/);
  assert.match(slice, /messages: recentGuidanceMessages/);
  assert.doesNotMatch(slice, /messages: session\.messages/);
});
