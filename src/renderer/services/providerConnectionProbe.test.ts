import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildAnthropicProbeRequest,
  buildOpenAICompatProbeRequest,
  buildOpenAICompatibleChatCompletionsUrl,
  formatConnectionTestFailure,
} from './providerConnectionProbe';

/**
 * Tests for the Settings → 模型 「测试连接」 probe request builders and its
 * failure formatter (src/renderer/services/providerConnectionProbe.ts).
 *
 * Extracted verbatim from Settings.tsx handleTestConnection on 2026-12-14.
 * These tests pin the endpoint assembly against the official DeepSeek
 * endpoints for BOTH API formats — the live diagnosis showed the builders
 * were correct while the real failures were transport-layer (net::ERR_FAILED
 * wrapped as a status-0 synthetic response) plus the renderer dropping
 * response.error/statusText — and pin that the formatter now surfaces the
 * real transport cause instead of a bare 「连接失败: 0」.
 *
 * DeepSeek official endpoints (api-docs.deepseek.com):
 *   - Anthropic compat base: https://api.deepseek.com/anthropic
 *     → POST https://api.deepseek.com/anthropic/v1/messages
 *   - OpenAI compat base:    https://api.deepseek.com
 *     → POST https://api.deepseek.com/v1/chat/completions
 */

const CONNECTION_FAILED_LABEL = '连接失败';

test('anthropic-format probe targets the DeepSeek anthropic compat endpoint with x-api-key', () => {
  const probe = buildAnthropicProbeRequest(
    'my-deepseek',
    'https://api.deepseek.com/anthropic',
    'sk-test-key',
    'deepseek-flash'
  );
  assert.equal(probe.method, 'POST');
  assert.equal(probe.retryTransport, true);
  assert.equal(probe.url, 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(probe.headers['x-api-key'], 'sk-test-key');
  assert.equal(probe.headers['anthropic-version'], '2023-06-01');
  assert.equal(probe.headers['Content-Type'], 'application/json');
  const body = JSON.parse(probe.body);
  assert.equal(body.model, 'deepseek-flash');
  assert.deepEqual(body.messages, [{ role: 'user', content: 'Hi' }]);
  assert.equal(body.max_tokens, 64);
});

test('anthropic-format probe keeps a base URL that already ends in /v1 un-doubled', () => {
  const probe = buildAnthropicProbeRequest(
    'my-relay',
    'https://relay.example.com/anthropic/v1',
    'sk-test-key',
    'deepseek-flash'
  );
  assert.equal(probe.url, 'https://relay.example.com/anthropic/v1/messages');
});

test('openai-format probe targets the DeepSeek chat completions endpoint with Bearer auth', () => {
  const probe = buildOpenAICompatProbeRequest(
    'my-deepseek',
    'https://api.deepseek.com',
    'sk-test-key',
    'openai',
    'deepseek-flash'
  );
  assert.equal(probe.method, 'POST');
  assert.equal(probe.retryTransport, true);
  // https://api.deepseek.com/v1/chat/completions — verified live on
  // 2026-12-14: the endpoint answers a well-formed auth error (401), not 404.
  assert.equal(probe.url, 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(probe.headers.Authorization, 'Bearer sk-test-key');
  assert.equal(probe.headers['Content-Type'], 'application/json');
  const body = JSON.parse(probe.body);
  assert.equal(body.model, 'deepseek-flash');
  assert.deepEqual(body.messages, [{ role: 'user', content: 'Hi' }]);
  assert.equal(body.max_tokens, 64);
  assert.equal(body.max_completion_tokens, undefined);
});

test('openai-format probe with a versioned base mounts chat/completions directly', () => {
  const probe = buildOpenAICompatProbeRequest(
    'zhipu',
    'https://open.bigmodel.cn/api/coding/paas/v4',
    'sk-test-key',
    'openai',
    'glm-5.3-flash'
  );
  assert.equal(probe.url, 'https://open.bigmodel.cn/api/coding/paas/v4/chat/completions');
});

test('responses-format probe drives the Responses endpoint', () => {
  const probe = buildOpenAICompatProbeRequest(
    'openai',
    'https://api.openai.com',
    'sk-test-key',
    'responses',
    'gpt-5'
  );
  assert.equal(probe.url, 'https://api.openai.com/v1/responses');
  const body = JSON.parse(probe.body);
  assert.equal(body.max_output_tokens, 64);
  assert.equal(body.max_tokens, undefined);
});

test('chat-completions URL builder pins the versioned/unversioned split', () => {
  assert.equal(
    buildOpenAICompatibleChatCompletionsUrl('https://api.deepseek.com', 'my-deepseek'),
    'https://api.deepseek.com/v1/chat/completions'
  );
  assert.equal(
    buildOpenAICompatibleChatCompletionsUrl('https://api.deepseek.com/anthropic', 'my-deepseek'),
    'https://api.deepseek.com/anthropic/v1/chat/completions'
  );
  assert.equal(
    buildOpenAICompatibleChatCompletionsUrl('https://api.deepseek.com/v1', 'my-deepseek'),
    'https://api.deepseek.com/v1/chat/completions'
  );
});

test('formatter keeps upstream body error messages first', () => {
  const message = formatConnectionTestFailure(
    { ok: false, status: 401, statusText: 'Unauthorized', data: { error: { message: 'Authentication Fails' } } },
    CONNECTION_FAILED_LABEL
  );
  assert.equal(message, 'Authentication Fails');
});

test('formatter surfaces the transport cause instead of a bare status-0 failure', () => {
  // The api:fetch synthetic response for a thrown session.fetch error:
  // status 0, data null, the real cause in error/statusText.
  const message = formatConnectionTestFailure(
    { ok: false, status: 0, statusText: 'net::ERR_FAILED', data: null, error: 'net::ERR_FAILED' },
    CONNECTION_FAILED_LABEL
  );
  assert.equal(message, '连接失败: 0 — net::ERR_FAILED');
});

test('formatter falls back to statusText when error is absent', () => {
  const message = formatConnectionTestFailure(
    { ok: false, status: 502, statusText: 'Bad Gateway', data: {} },
    CONNECTION_FAILED_LABEL
  );
  assert.equal(message, '连接失败: 502 — Bad Gateway');
});

test('formatter without any detail keeps the legacy bare message', () => {
  const message = formatConnectionTestFailure(
    { ok: false, status: 0, statusText: '', data: null },
    CONNECTION_FAILED_LABEL
  );
  assert.equal(message, '连接失败: 0');
});
