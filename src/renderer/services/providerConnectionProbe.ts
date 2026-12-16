/**
 * Pure request builders + failure formatter for the Settings → 模型
 * 「测试连接」(test connection) probe.
 *
 * Extracted verbatim from Settings.tsx `handleTestConnection` (2026-12-14) so
 * the probe's URL / header / body assembly and its failure-message handling
 * are unit-testable without rendering the component. The DeepSeek incident
 * that prompted this: the URL builders were CORRECT for both API formats
 * (verified against the live endpoints — auth-error 401, not 404), while the
 * real failures were (a) the Electron transport layer and (b) the renderer
 * dropping `response.error`/`statusText`, which collapsed every transport
 * failure into an unactionable 「连接失败: 0」.
 *
 * Endpoint contract (DeepSeek official docs, api-docs.deepseek.com):
 *   - Anthropic compat: POST {baseUrl}/v1/messages with x-api-key +
 *     anthropic-version headers; baseUrl https://api.deepseek.com/anthropic.
 *   - OpenAI compat:    POST {baseUrl}/v1/chat/completions with
 *     Authorization: Bearer; baseUrl https://api.deepseek.com (the /v1 form
 *     is accepted by the live endpoint).
 */

import { buildOpenCodeGoSessionHeaders } from './opencodeGatewayHeaders';
import { buildOpenAIResponsesUrl } from './openaiResponsesUrl';

const CONNECTIVITY_TEST_TOKEN_BUDGET = 64;

const shouldUseOpenAIResponsesForProvider = (provider: string): boolean => (
  provider === 'openai'
);

const shouldUseMaxCompletionTokensForOpenAI = (provider: string, modelId?: string): boolean => {
  if (provider !== 'openai') {
    return false;
  }
  const normalizedModel = (modelId ?? '').toLowerCase();
  const resolvedModel = normalizedModel.includes('/')
    ? normalizedModel.slice(normalizedModel.lastIndexOf('/') + 1)
    : normalizedModel;
  return resolvedModel.startsWith('gpt-5')
    || resolvedModel.startsWith('o1')
    || resolvedModel.startsWith('o3')
    || resolvedModel.startsWith('o4');
};

export const buildOpenAICompatibleChatCompletionsUrl = (baseUrl: string, provider: string): string => {
  const normalized = baseUrl.trim().replace(/\/+$/, '');
  if (!normalized) {
    return '/v1/chat/completions';
  }
  if (normalized.endsWith('/chat/completions')) {
    return normalized;
  }

  const isGeminiLike = provider === 'gemini' || normalized.includes('generativelanguage.googleapis.com');
  if (isGeminiLike) {
    if (normalized.endsWith('/v1beta/openai') || normalized.endsWith('/v1/openai')) {
      return `${normalized}/chat/completions`;
    }
    if (normalized.endsWith('/v1beta') || normalized.endsWith('/v1')) {
      const betaBase = normalized.endsWith('/v1')
        ? `${normalized.slice(0, -3)}v1beta`
        : normalized;
      return `${betaBase}/openai/chat/completions`;
    }
    return `${normalized}/v1beta/openai/chat/completions`;
  }

  // Versioned bases (…/v1, …/v4 — e.g. Zhipu's /api/coding/paas/v4) mount
  // chat/completions directly; only unversioned hosts take the /v1 prefix.
  if (/\/v\d+$/.test(normalized)) {
    return `${normalized}/chat/completions`;
  }
  return `${normalized}/v1/chat/completions`;
};

export interface ConnectionProbeRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  /**
   * Transport-replay opt-in (2026-12-16 review): the probe POST carries a
   * rebuildable JSON string and has no side effects, so it is the canonical
   * caller allowed to ride the api:fetch transport retry ladder — the exact
   * path the 2026-12-14 ERR_FAILED wedge killed. Non-idempotent api:fetch
   * requests WITHOUT this flag are never retried.
   */
  retryTransport: true;
}

/** Build the anthropic-format probe request ({baseUrl}/v1/messages). */
export function buildAnthropicProbeRequest(
  providerKey: string,
  normalizedBaseUrl: string,
  apiKey: string,
  modelId: string
): ConnectionProbeRequest {
  const anthropicUrl = normalizedBaseUrl.endsWith('/v1')
    ? `${normalizedBaseUrl}/messages`
    : `${normalizedBaseUrl}/v1/messages`;
  return {
    url: anthropicUrl,
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json',
      ...buildOpenCodeGoSessionHeaders(providerKey, normalizedBaseUrl),
    },
    body: JSON.stringify({
      model: modelId,
      max_tokens: CONNECTIVITY_TEST_TOKEN_BUDGET,
      messages: [{ role: 'user', content: 'Hi' }],
    }),
    retryTransport: true,
  };
}

/**
 * Build the OpenAI-compatible probe request. `apiFormatSelection` is the
 * RAW stored format ('responses' drives the Responses endpoint); the
 * chat-completions vs Responses decision mirrors the component's rule so the
 * probe hits the exact URL the data paths build.
 */
export function buildOpenAICompatProbeRequest(
  providerKey: string,
  normalizedBaseUrl: string,
  apiKey: string,
  apiFormatSelection: 'anthropic' | 'openai' | 'responses' | undefined,
  modelId: string
): ConnectionProbeRequest {
  // A user-selected 'responses' apiFormat must drive the test through the
  // Responses endpoint too. Zhipu's /api/v1 only serves Responses for
  // coding-plan keys — a chat/completions probe there fails with
  // model_access_denied while real traffic (api.ts honors apiFormat) works.
  const useResponsesApi = apiFormatSelection === 'responses'
    || shouldUseOpenAIResponsesForProvider(providerKey);
  const openaiUrl = useResponsesApi
    ? buildOpenAIResponsesUrl(normalizedBaseUrl, providerKey)
    : buildOpenAICompatibleChatCompletionsUrl(normalizedBaseUrl, providerKey);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  Object.assign(headers, buildOpenCodeGoSessionHeaders(providerKey, normalizedBaseUrl));
  const openAIRequestBody: Record<string, unknown> = useResponsesApi
    ? {
        model: modelId,
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }],
        max_output_tokens: CONNECTIVITY_TEST_TOKEN_BUDGET,
      }
    : {
        model: modelId,
        messages: [{ role: 'user', content: 'Hi' }],
      };
  if (!useResponsesApi && shouldUseMaxCompletionTokensForOpenAI(providerKey, modelId)) {
    openAIRequestBody.max_completion_tokens = CONNECTIVITY_TEST_TOKEN_BUDGET;
  } else {
    if (!useResponsesApi) {
      openAIRequestBody.max_tokens = CONNECTIVITY_TEST_TOKEN_BUDGET;
    }
  }
  return {
    url: openaiUrl,
    method: 'POST',
    headers,
    body: JSON.stringify(openAIRequestBody),
    retryTransport: true,
  };
}

export interface ConnectionProbeResponseShape {
  ok?: boolean;
  status?: number;
  statusText?: string;
  error?: string;
  data?: { error?: { message?: string }; message?: string } | null;
}

/**
 * Failure message for a probe response. The `api:fetch` handler wraps real
 * HTTP errors with the parsed body in `data`, but wraps TRANSPORT failures
 * (Electron `session.defaultSession.fetch` throwing, e.g. `net::ERR_FAILED`)
 * in a synthetic response: ok=false, status=0, data=null, and the true cause
 * carried in `error`/`statusText`. Before 2026-12-14 this formatter's inline
 * predecessor dropped those two fields, so every transport failure displayed
 * as a bare 「连接失败: 0」 with zero diagnostic value.
 */
export function formatConnectionTestFailure(
  response: ConnectionProbeResponseShape,
  connectionFailedLabel: string
): string {
  const data = response.data ?? {};
  const detail = (response.error || response.statusText || '').trim();
  return data.error?.message || data.message
    || `${connectionFailedLabel}: ${response.status}${detail ? ` — ${detail}` : ''}`;
}
