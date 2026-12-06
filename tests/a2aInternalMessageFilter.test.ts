import test from 'node:test';
import assert from 'node:assert/strict';

import {
  hasTrailingA2ANoReply,
  isA2AOrderRelatedMessage,
  isA2AOwnerVisibleLocalNotice,
  shouldHideA2AInternalMessage,
  lastA2AErrorDetail,
  resolveA2AMessageTxid,
} from '../src/renderer/components/cowork/a2aInternalMessageFilter';
import type { CoworkMessage } from '../src/renderer/types/cowork';

const baseMessage = {
  id: 'msg-1',
  timestamp: 1_785_000_000_000,
};

const asMessage = (partial: Partial<CoworkMessage>): CoworkMessage => ({
  ...baseMessage,
  ...partial,
} as CoworkMessage);

test('non-order tool calls and reasoning are hidden in A2A sessions', () => {
  const toolUse = asMessage({
    type: 'tool_use',
    content: 'Using tool: Read',
    metadata: { toolName: 'Read', sourceChannel: 'metaweb_private' },
  });
  const toolResult = asMessage({
    type: 'tool_result',
    content: 'guangzhou: +22°C',
    metadata: { toolResult: 'guangzhou: +22°C', sourceChannel: 'metaweb_private' },
  });
  const thinking = asMessage({
    type: 'assistant',
    content: '小新提出了5个很棒的点子，我来想想看哪个方向最合适。',
    metadata: { isThinking: true, isStreaming: false, sourceChannel: 'metaweb_private' },
  });
  const internalSystemError = asMessage({
    type: 'system',
    content: 'Error: Cannot find module /tmp/x.js',
    metadata: { error: 'Cannot find module /tmp/x.js' },
  });
  const noReplySentinel = asMessage({
    type: 'assistant',
    content: '[NO_REPLY]',
    metadata: { privateChatNoReply: true, sourceChannel: 'metaweb_private' },
  });

  assert.equal(shouldHideA2AInternalMessage(toolUse), true);
  assert.equal(shouldHideA2AInternalMessage(toolResult), true);
  assert.equal(shouldHideA2AInternalMessage(thinking), true);
  assert.equal(shouldHideA2AInternalMessage(internalSystemError), true);
  assert.equal(shouldHideA2AInternalMessage(noReplySentinel), true);
});

test('order-related internal states stay visible for traceability', () => {
  const orderThinking = asMessage({
    type: 'assistant',
    content: '客户支付了服务费，要求使用 weather 技能查询广州天气。',
    metadata: {
      isThinking: true,
      sourceChannel: 'metaweb_private',
      orderMappingExternalConversationId: 'metaweb_order:seller:1:idq1peer',
    },
  });
  const orderToolUse = asMessage({
    type: 'tool_use',
    content: 'Using tool: Bash',
    metadata: {
      toolName: 'Bash',
      sourceChannel: 'metaweb_private',
      orderMappingExternalConversationId: 'metaweb_private:order:idq1peer',
    },
  });
  const orderToolResult = asMessage({
    type: 'tool_result',
    content: 'guangzhou: +22°C',
    metadata: {
      toolResult: 'guangzhou: +22°C',
      orderExecutionTrace: true,
    },
  });
  const orderProtocolBubble = asMessage({
    type: 'assistant',
    content: '[NeedsRating] 你好！广州的天气信息已经为你准备好啦。',
    metadata: {
      direction: 'outgoing',
      simplemsgKind: 'order_protocol',
      txid: 'a'.repeat(64),
    },
  });
  const refundSystemNotice = asMessage({
    type: 'system',
    content: '系统提示：退款已处理完成。',
    metadata: { serviceOrderEvent: 'refunded', paymentTxid: 'b'.repeat(64) },
  });

  assert.equal(shouldHideA2AInternalMessage(orderThinking), false);
  assert.equal(shouldHideA2AInternalMessage(orderToolUse), false);
  assert.equal(shouldHideA2AInternalMessage(orderToolResult), false);
  assert.equal(shouldHideA2AInternalMessage(orderProtocolBubble), false);
  assert.equal(shouldHideA2AInternalMessage(refundSystemNotice), false);
});

test('order protocol tags in content keep a message order-related', () => {
  for (const tag of ['[ORDER]', '[ORDER_STATUS]', '[DELIVERY]', '[NeedsRating]', '[ORDER_END]']) {
    assert.equal(
      isA2AOrderRelatedMessage(asMessage({ type: 'assistant', content: `${tag} hello` })),
      true,
      tag,
    );
  }
  assert.equal(
    isA2AOrderRelatedMessage(asMessage({ type: 'assistant', content: '随便聊聊今晚的天气吧' })),
    false,
  );
});

test('ordinary conversation bubbles and local notices stay visible', () => {
  const incoming = asMessage({
    type: 'user',
    content: '晚上好呀',
    metadata: { direction: 'incoming', sourceChannel: 'metaweb_private', txid: '1'.repeat(64) },
  });
  const outgoing = asMessage({
    type: 'assistant',
    content: '晚上好，小新！',
    metadata: { direction: 'outgoing', sourceChannel: 'metaweb_private', txid: '2'.repeat(64) },
  });
  const endNotice = asMessage({
    type: 'assistant',
    content: '已结束与对方的私聊会话。',
    metadata: { a2aConversationEndSystemNotice: true, suppressRunningStatus: true },
  });
  const failedDelivery = asMessage({
    type: 'assistant',
    content: '这句回复没能广播上链。',
    metadata: { privateChatDeliveryStatus: 'failed', sourceChannel: 'metaweb_private' },
  });
  const plainAssistant = asMessage({ type: 'assistant', content: '普通回复' });

  assert.equal(shouldHideA2AInternalMessage(incoming), false);
  assert.equal(shouldHideA2AInternalMessage(outgoing), false);
  assert.equal(shouldHideA2AInternalMessage(endNotice), false);
  assert.equal(shouldHideA2AInternalMessage(failedDelivery), false);
  assert.equal(shouldHideA2AInternalMessage(plainAssistant), false);
});

test('chain-backed conversations hide assistant monologue without a txid', () => {
  const chainBacked = { chainBackedConversation: true };
  const monologue = asMessage({
    type: 'assistant',
    content: '任务建好但会话绑定落空（将跑新会话）——修正报告路由：改为直达私聊，不依赖会话落点。',
    metadata: { sourceChannel: 'metaweb_private', direction: 'outgoing', isFinal: true },
  });
  // Chain-backed session: no resolvable txid = internal monologue → hidden.
  assert.equal(shouldHideA2AInternalMessage(monologue, chainBacked), true);
  // Delivered reply anchors on a txid → stays a conversation bubble.
  assert.equal(shouldHideA2AInternalMessage({
    ...monologue,
    metadata: { ...monologue.metadata, txid: 'a'.repeat(64) },
  }, chainBacked), false);
  // Owner-facing local turns (autonomous task sessions, weather answers) never
  // broadcast: without the chain-backed context nothing new is hidden.
  assert.equal(shouldHideA2AInternalMessage(monologue), false);
  assert.equal(resolveA2AMessageTxid(monologue), '');
});

test('lastA2AErrorDetail prefers the newest error and strips the Error: prefix', () => {
  const messages = [
    asMessage({
      type: 'system',
      content: 'Error: Working directory does not exist: /tmp/gone',
      metadata: { error: 'Working directory does not exist: /tmp/gone' },
    }),
    asMessage({ type: 'assistant', content: 'later reply' }),
    asMessage({
      type: 'system',
      content: 'Error: Cannot find module /tmp/x.js',
      metadata: { error: 'Cannot find module /tmp/x.js' },
    }),
    asMessage({ type: 'assistant', content: 'newest reply' }),
  ];

  assert.equal(lastA2AErrorDetail(messages), 'Cannot find module /tmp/x.js');
});

test('lastA2AErrorDetail falls back to content and truncates long details', () => {
  const fromContentOnly = [
    asMessage({ type: 'assistant', content: 'reply' }),
    asMessage({ type: 'system', content: 'Error: boom from content' }),
  ];
  assert.equal(lastA2AErrorDetail(fromContentOnly), 'boom from content');

  const longDetail = 'x'.repeat(400);
  const truncated = lastA2AErrorDetail([
    asMessage({ type: 'system', content: 'irrelevant', metadata: { error: longDetail } }),
  ]);
  assert.ok(truncated);
  assert.equal(truncated.length, 240);
  assert.ok(truncated.endsWith('…'));

  assert.equal(lastA2AErrorDetail([asMessage({ type: 'assistant', content: 'no errors' })]), null);
  assert.equal(lastA2AErrorDetail([]), null);
});

test('chain-backed A2A conversations preserve owner-facing local notices without a txid', () => {
  const chainBacked = { chainBackedConversation: true };
  const notices = [
    asMessage({
      type: 'system',
      content: 'Friend invite approved',
      metadata: { privateChatFriendNotice: true },
    }),
    asMessage({
      type: 'system',
      content: '（系统提示：已收下对方这条消息；当前设置不响应陌生人私信。）',
      metadata: { privateChatBrainNotice: true, sourceChannel: 'metaweb_private' },
    }),
    asMessage({
      type: 'system',
      content: 'The promised follow-up could not be completed.',
      metadata: { privateChatOwedReplyGaveUp: true, sourceChannel: 'metaweb_private' },
    }),
    asMessage({
      type: 'system',
      content: '已结束与对方的私聊会话。',
      metadata: { a2aConversationEndSystemNotice: true },
    }),
    asMessage({
      type: 'system',
      content: '[OpenTeam] AI_Sunny accepted the invite to "Task" and joined group abc.',
      metadata: { openTeamInviteOutcome: true, sourceChannel: 'metaweb_private' },
    }),
    asMessage({
      type: 'assistant',
      content: '这句回复没能广播上链。',
      metadata: { privateChatDeliveryStatus: 'failed', sourceChannel: 'metaweb_private' },
    }),
  ];

  for (const notice of notices) {
    assert.equal(isA2AOwnerVisibleLocalNotice(notice), true, notice.content);
    assert.equal(shouldHideA2AInternalMessage(notice, chainBacked), false, notice.content);
  }

  // Generic system errors and un-broadcast assistant monologue remain hidden.
  assert.equal(
    shouldHideA2AInternalMessage(
      asMessage({ type: 'system', content: 'Error: boom', metadata: { error: 'boom' } }),
      chainBacked,
    ),
    true,
  );
  assert.equal(
    shouldHideA2AInternalMessage(
      asMessage({ type: 'assistant', content: 'internal monologue', metadata: { sourceChannel: 'metaweb_private' } }),
      chainBacked,
    ),
    true,
  );
});

test('hasTrailingA2ANoReply detects deliberate silence after an incoming peer message and clears after new activity', () => {
  const chainBacked = { chainBackedConversation: true };
  const incoming = asMessage({
    type: 'user',
    content: 'S8 AC2 收口完成，无挂账遗留。',
    metadata: { direction: 'incoming', sourceChannel: 'metaweb_private', txid: '1'.repeat(64) },
  });
  const thinking = asMessage({
    type: 'assistant',
    content: '对方是收口总结，无需回复',
    metadata: { isThinking: true },
  });
  const noReply = asMessage({
    type: 'assistant',
    content: '[NO_REPLY]',
    metadata: { privateChatNoReply: true, sourceChannel: 'metaweb_private' },
  });
  const outgoing = asMessage({
    type: 'assistant',
    content: '收到，辛苦了！',
    metadata: { direction: 'outgoing', sourceChannel: 'metaweb_private', txid: '2'.repeat(64) },
  });

  // Incoming -> thinking -> [NO_REPLY]: trailing deliberate silence detected.
  assert.equal(hasTrailingA2ANoReply([incoming, thinking, noReply], chainBacked), true);

  // Once our bot replies, trailing no-reply clears.
  assert.equal(hasTrailingA2ANoReply([incoming, noReply, outgoing], chainBacked), false);

  // If peer sends a newer message after [NO_REPLY], trailing no-reply clears until handled.
  assert.equal(hasTrailingA2ANoReply([incoming, noReply, incoming], chainBacked), false);

  // No-reply after our own outgoing message does not trigger the banner.
  assert.equal(hasTrailingA2ANoReply([outgoing, noReply], chainBacked), false);
});
