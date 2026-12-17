import test from 'node:test';
import assert from 'node:assert/strict';

import { buildOpenAIResponsesUrl, testProviderConnection } from './llmConnection';

test('testProviderConnection: Anthropic and OpenAI POST probes opt into retryTransport', async () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const captured: Array<{ url: string; method: string; retryTransport?: boolean }> = [];
  (globalThis as { window?: unknown }).window = {
    electron: {
      api: {
        fetch: async (options: { url: string; method: string; retryTransport?: boolean }) => {
          captured.push({ url: options.url, method: options.method, retryTransport: options.retryTransport });
          return { ok: true, status: 200, statusText: 'OK', headers: {}, data: {} };
        },
      },
    },
  };
  try {
    const anthropicResult = await testProviderConnection(
      'deepseek',
      {
        apiKey: 'sk-test',
        baseUrl: 'https://api.deepseek.com/anthropic',
        apiFormat: 'anthropic',
        models: [{ id: 'deepseek-chat' }],
      },
      { t: (k) => k },
    );
    assert.equal(anthropicResult.success, true);

    const openaiResult = await testProviderConnection(
      'deepseek',
      {
        apiKey: 'sk-test',
        baseUrl: 'https://api.deepseek.com',
        apiFormat: 'openai',
        models: [{ id: 'deepseek-chat' }],
      },
      { t: (k) => k },
    );
    assert.equal(openaiResult.success, true);

    assert.equal(captured.length, 2);
    assert.deepEqual(captured, [
      { url: 'https://api.deepseek.com/anthropic/v1/messages', method: 'POST', retryTransport: true },
      { url: 'https://api.deepseek.com/v1/chat/completions', method: 'POST', retryTransport: true },
    ]);
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});

test('buildOpenAIResponsesUrl: regular host appends /v1/responses', () => {
  assert.equal(
    buildOpenAIResponsesUrl('https://opencode.ai/zen/go/v1'),
    'https://opencode.ai/zen/go/v1/responses',
  );
});

test('buildOpenAIResponsesUrl: opencode host already ending in /v1 gains /responses', () => {
  assert.equal(
    buildOpenAIResponsesUrl('https://opencode.ai/zen/go/v1', 'opencode'),
    'https://opencode.ai/zen/go/v1/responses',
  );
});

test('buildOpenAIResponsesUrl: deepseek host resolves to root /responses', () => {
  assert.equal(
    buildOpenAIResponsesUrl('https://api.deepseek.com', 'deepseek'),
    'https://api.deepseek.com/responses',
  );
});

test('buildOpenAIResponsesUrl: deepseek host with /anthropic base strips suffix', () => {
  assert.equal(
    buildOpenAIResponsesUrl('https://api.deepseek.com/anthropic', 'deepseek'),
    'https://api.deepseek.com/responses',
  );
});

test('buildOpenAIResponsesUrl: deepseek host with /v1 base strips suffix', () => {
  assert.equal(
    buildOpenAIResponsesUrl('https://api.deepseek.com/v1', 'deepseek'),
    'https://api.deepseek.com/responses',
  );
});

test('buildOpenAIResponsesUrl: deepseek host detected by base URL even without provider flag', () => {
  assert.equal(
    buildOpenAIResponsesUrl('https://api.deepseek.com'),
    'https://api.deepseek.com/responses',
  );
});
