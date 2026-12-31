import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AssistantActivityIndicator } from '../src/renderer/components/cowork/AssistantActivityIndicator';
import { i18nService } from '../src/renderer/services/i18n';
import type { CoworkMessage } from '../src/renderer/types/cowork';

const message = (id: string, type: CoworkMessage['type'], metadata: CoworkMessage['metadata'] = {}, content = ''): CoworkMessage => ({
  id,
  type,
  content,
  timestamp: 1,
  metadata,
});

test('an inferred goal cannot claim execution or inherit events from a previous Studio request', () => {
  const language = i18nService.getLanguage();
  const render = (messages: CoworkMessage[]) => renderToStaticMarkup(
    <AssistantActivityIndicator inline messages={messages} sessionId="intent" />,
  );
  const request = message('next', 'user', { origin: 'user' });
  const headline = message('prediction', 'system', {
    sdkRuntimeStatus: 'turnGoal', turnGoalPhrase: '正在并行核算路线包底稿',
  });
  try {
    i18nService.setLanguage('zh', { persist: false });
    const markup = render([
      message('old', 'user'),
      message('old-call', 'tool_use', { toolName: 'bash', toolUseId: 'old', toolInput: { command: 'ls' } }),
      message('old-worker', 'system', { subagentEvent: { event: 'task_started', taskId: 'job' } }),
      message('old-stream', 'assistant', { isStreaming: true }, 'Previous reply'),
      request, headline,
    ]);
    assert.match(markup, /本轮目标 · 并行核算路线包底稿/);
    assert.doesNotMatch(markup, /正在并行核算|正在执行/);
    const running = render([request, message('current-call', 'tool_use', {
      toolName: 'bash', toolUseId: 'cmd', toolInput: { command: 'pwd' },
    }), headline]);
    assert.match(running, /正在执行：pwd/);
    assert.doesNotMatch(running, /本轮目标/);
    const ack = message('prediction-ack', 'system', { sdkRuntimeStatus: 'turnAck', turnAckTier: 'moderate', turnAckActivity: 'verify_delivery' });
    assert.match(render([request, ack]), /准备核对交付成果/);
    assert.doesNotMatch(render([ack, request, message('wait', 'system', { sdkRuntimeStatus: 'requesting' })]), /交付成果/);
    i18nService.setLanguage('en', { persist: false });
    assert.match(render([request, message('intent', 'system', {
      sdkRuntimeStatus: 'turnGoal', turnGoalPhrase: 'Checking materials',
    })]), /Goal · Checking materials/);
  } finally {
    i18nService.setLanguage(language, { persist: false });
  }
});

test('a silent first stream keeps the current goal until a visible reply or real action', () => {
  const language = i18nService.getLanguage();
  const request = message('request', 'user');
  const goal = message('goal', 'system', { sdkRuntimeStatus: 'turnGoal', turnGoalPhrase: '正在复核轮班单' });
  const silent = message('stream', 'assistant', { isStreaming: true, isThinking: true });
  const retry = message('retry', 'system', { sdkRuntimeStatus: 'api_retry', retryAttempt: 2, retryMax: 4 });
  const render = (...items: CoworkMessage[]) => renderToStaticMarkup(
    <AssistantActivityIndicator inline messages={[request, goal, ...items]} sessionId="silent" />,
  );
  try {
    i18nService.setLanguage('zh', { persist: false });
    for (const stream of [
      silent, { ...silent, content: 'hidden text' },
      message('empty', 'assistant', { isStreaming: true }, '  '),
      message('tags', 'assistant', { isStreaming: true }, '<think>hidden text'),
    ]) {
      assert.match(render(stream), /本轮目标 · 复核轮班单/);
      assert.doesNotMatch(render(stream), /正在复核|hidden text/);
    }
    assert.match(render(retry, silent), /本轮目标 · 复核轮班单/);
    assert.doesNotMatch(render(silent, retry), /本轮目标/);
    assert.doesNotMatch(render(silent, message('new', 'user'), silent), /本轮目标/);
    assert.doesNotMatch(render(message('visible', 'assistant', { isStreaming: true }, '<think>hidden text</think>Ready')), /本轮目标/);
    assert.doesNotMatch(render(message('answered', 'assistant', {}, 'Ready'), silent), /本轮目标/);
    assert.doesNotMatch(render(message('finished', 'tool_result'), silent), /本轮目标/);
    assert.match(render(silent, message('cmd', 'tool_use', {
      toolName: 'bash', toolUseId: 'cmd', toolInput: { command: 'pwd' },
    })), /正在执行：pwd/);
  } finally {
    i18nService.setLanguage(language, { persist: false });
  }
});

test('owner wait outranks stale projection, streaming, and tool activity', () => {
  const previousLanguage = i18nService.getLanguage();
  i18nService.setLanguage('zh', { persist: false });
  try {
    const messages = [
      message('old-user', 'user', { origin: 'user' }),
      message('old-project', 'tool_use', { toolName: 'bot_browser_preview_local', toolUseId: 'old-project' }),
      message('old-result', 'tool_result', { toolUseId: 'old-project', isError: false }),
      message('current-user', 'user', { origin: 'user' }),
      message('stream', 'assistant', { isStreaming: true }, 'A visible response is still streaming'),
      message('ask', 'tool_use', { toolName: 'AskUserQuestion', toolUseId: 'ask-1', toolInput: { questions: [] } }),
    ];
    const markup = renderToStaticMarkup(
      <AssistantActivityIndicator inline messages={messages} sessionId="session-1" waitingForOwner />,
    );
    assert.match(markup, /等待你的选择，回答后我会继续/);
    assert.match(markup, /data-activity="waiting-owner"/);
    assert.match(markup, /is-waiting/);
    assert.doesNotMatch(markup, /成品已投屏|正在继续完善|正在输出中|正在动手处理/);
    assert.doesNotMatch(markup, /assistant-status-shimmer/);
  } finally {
    i18nService.setLanguage(previousLanguage, { persist: false });
  }
});

test('pending owner_update and projection_begin tool calls never drive the status line', () => {
  const previousLanguage = i18nService.getLanguage();
  i18nService.setLanguage('zh', { persist: false });
  try {
    const bookkeepingOnly = [
      message('user-1', 'user', { origin: 'user' }),
      message('ou', 'tool_use', { toolName: 'owner_update', toolUseId: 'ou-1', toolInput: { message: '进展更新' } }),
      message('pb', 'tool_use', { toolName: 'projection_begin', toolUseId: 'pb-1' }),
    ];
    const markup = renderToStaticMarkup(
      <AssistantActivityIndicator inline messages={bookkeepingOnly} sessionId="session-1" />,
    );
    assert.doesNotMatch(markup, /汇报进展|投屏到大屏/, 'bookkeeping tools produce no tool-status phrase');
    assert.match(markup, /正在继续处理|正在推进/, 'the neutral continue fallback covers the gap');

    // A real pending tool still surfaces behind the skipped bookkeeping rows.
    const withRealTool = [
      ...bookkeepingOnly,
      message('bash', 'tool_use', { toolName: 'bash', toolUseId: 'b-1', toolInput: { command: 'ls -la' } }),
    ];
    const toolMarkup = renderToStaticMarkup(
      <AssistantActivityIndicator inline messages={withRealTool} sessionId="session-1" />,
    );
    assert.match(toolMarkup, /正在执行：ls -la/, 'the newest REAL pending tool wins');
  } finally {
    i18nService.setLanguage(previousLanguage, { persist: false });
  }
});
