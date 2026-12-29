/**
 * Shared HTTP client for MVC wallet-data providers (Metalet wallet-api and
 * open-api-mvc).
 *
 * These hosts sit behind edge gateways that can answer JSON API calls with an
 * HTML verification/challenge page (HTTP 200/403/429/5xx, text/html). Parsing
 * that body with response.json() throws the unhelpful V8 error
 * `Unexpected token '<', "<!DOCTYPE "... is not valid JSON`, which hides the
 * real cause from tools/logs/users. This module always reads the body as text
 * first, detects HTML/non-JSON responses, retries bounded transient failures
 * (including HTML challenge pages), and throws a readable GatewayJsonError
 * with provider, HTTP status, content type, URL path, and a body preview.
 *
 * Every request also carries the IDBots client identity headers
 * (`User-Agent: IDBots/<version>/<channel>`, optional tenant header) so the
 * provider/edge can identify IDBots traffic instead of seeing bare `node`.
 */

import { buildIdbotsRequestHeaders } from './idbotsClientIdentity';

export const DEFAULT_METALET_HOST = 'https://www.metalet.space';
export const DEFAULT_OPEN_API_MVC_HOST = 'https://api.microvisionchain.com/open-api-mvc';

const DEFAULT_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAYS_MS = [500, 1000] as const;
const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_BROADCAST_MIN_TIMEOUT_MS = 60_000;
export const DEFAULT_BROADCAST_MAX_TIMEOUT_MS = 240_000;
export const DEFAULT_BROADCAST_RETRY_ATTEMPTS = 3;
export const DEFAULT_BROADCAST_RETRY_DELAYS_MS = [1_500, 3_500] as const;
const BROADCAST_TIMEOUT_STEP_BYTES = 262_144;
const BROADCAST_TIMEOUT_STEP_MS = 3_000;
const MAX_RETRY_AFTER_MS = 5_000;
const MAX_BODY_PREVIEW_CHARS = 96;
const HTML_BODY_RE = /^\s*<(?:!doctype\s+html|html[\s>]|head[\s>]|body[\s>]|script[\s>]|meta[\s>]|title[\s>]|\?xml[\s>])/i;
const RAW_HTML_PARSE_ERROR_RE = /Unexpected token\s*'<'|Unexpected token\s*"<"|<!DOCTYPE[^\n]*is not valid JSON/i;

export interface BroadcastDiagnostics {
  endpoint: string;
  status?: number;
  elapsedMs?: number;
  attempts?: number;
  timedOut?: boolean;
  code?: string;
}

export type GatewayJsonErrorCode =
  | 'GATEWAY_HTML_RESPONSE'
  | 'GATEWAY_INVALID_JSON'
  | 'GATEWAY_HTTP_ERROR'
  | 'GATEWAY_API_ERROR'
  | 'GATEWAY_NETWORK_ERROR';

export interface GatewayJsonErrorInput {
  code: GatewayJsonErrorCode;
  provider: string;
  url: string;
  endpoint?: string;
  message: string;
  status?: number;
  contentType?: string;
  bodyPreview?: string;
  retryable?: boolean;
  attempts?: number;
  elapsedMs?: number;
  timedOut?: boolean;
  retryAfterMs?: number;
  cause?: unknown;
}

export class GatewayJsonError extends Error {
  code: GatewayJsonErrorCode;
  provider: string;
  url: string;
  endpoint: string;
  status?: number;
  contentType?: string;
  bodyPreview?: string;
  retryable: boolean;
  attempts: number;
  elapsedMs?: number;
  timedOut?: boolean;
  retryAfterMs?: number;
  cause?: unknown;

  constructor(input: GatewayJsonErrorInput) {
    super(input.message);
    this.name = 'GatewayJsonError';
    Object.setPrototypeOf(this, new.target.prototype);
    this.code = input.code;
    this.provider = input.provider;
    this.url = input.url;
    this.endpoint = input.endpoint || describeUrl(input.url);
    this.status = input.status;
    this.contentType = input.contentType;
    this.bodyPreview = input.bodyPreview;
    this.retryable = input.retryable === true;
    this.attempts = input.attempts ?? 1;
    this.elapsedMs = typeof input.elapsedMs === 'number' && Number.isFinite(input.elapsedMs)
      ? Math.max(0, Math.round(input.elapsedMs))
      : undefined;
    this.timedOut = input.timedOut === true ? true : undefined;
    this.retryAfterMs = input.retryAfterMs;
    if (input.cause !== undefined) this.cause = input.cause;
  }
}

export interface FetchGatewayJsonOptions {
  provider?: string;
  url: string;
  init?: RequestInit;
  fetchImpl?: typeof fetch;
  attempts?: number;
  retryDelaysMs?: readonly number[];
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: { attempt: number; delayMs: number; error: GatewayJsonError }) => void;
}

export function isGatewayJsonError(error: unknown): error is GatewayJsonError {
  return error instanceof GatewayJsonError
    || Boolean(
      error
      && typeof error === 'object'
      && typeof (error as { code?: unknown }).code === 'string'
      && String((error as { code: string }).code).startsWith('GATEWAY_'),
    );
}

export function isGatewayHtmlResponseError(error: unknown): boolean {
  if (isGatewayJsonError(error)) return (error as GatewayJsonError).code === 'GATEWAY_HTML_RESPONSE';
  const message = error instanceof Error ? error.message : String(error ?? '');
  return RAW_HTML_PARSE_ERROR_RE.test(message);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getErrorMessage(error: unknown, fallback = 'unknown error'): string {
  if (error instanceof Error && error.message) return error.message;
  const text = error == null ? '' : String(error);
  return text || fallback;
}

export function describeGatewayEndpoint(url: string): string {
  return describeUrl(url);
}

function describeUrl(url: string): string {
  try {
    const parsed = new URL(String(url || ''));
    return `${parsed.host}${parsed.pathname || '/'}`;
  } catch {
    return String(url || '').replace(/[?#].*$/, '').slice(0, 140);
  }
}

/**
 * Resolve the per-attempt HTTP timeout for MVC raw transaction broadcasts.
 * Defaults to a payload-size-adaptive budget (>= 60s, up to 240s) so multi-MB
 * direct uploads do not abort at the 15s read-API timeout, while still honoring
 * explicit overrides or IDBOTS_BROADCAST_TIMEOUT_MS for testing and ops tuning.
 */
export function resolveBroadcastTimeoutMs(
  payloadBytes: number,
  options: { env?: NodeJS.ProcessEnv; overrideTimeoutMs?: number } = {},
): number {
  if (typeof options.overrideTimeoutMs === 'number' && Number.isFinite(options.overrideTimeoutMs) && options.overrideTimeoutMs > 0) {
    return Math.trunc(options.overrideTimeoutMs);
  }
  const env = options.env ?? process.env;
  const rawEnv = String(env?.IDBOTS_BROADCAST_TIMEOUT_MS ?? '').trim();
  if (rawEnv) {
    const parsed = Number(rawEnv);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.trunc(parsed);
    }
  }
  const safeBytes = Number.isFinite(payloadBytes) && payloadBytes > 0 ? payloadBytes : 0;
  const scaled = DEFAULT_BROADCAST_MIN_TIMEOUT_MS
    + Math.ceil(safeBytes / BROADCAST_TIMEOUT_STEP_BYTES) * BROADCAST_TIMEOUT_STEP_MS;
  return Math.min(DEFAULT_BROADCAST_MAX_TIMEOUT_MS, Math.max(DEFAULT_BROADCAST_MIN_TIMEOUT_MS, scaled));
}

/**
 * Resolve bounded backoff retry settings for MVC raw transaction broadcasts.
 * Retrying the identical signed rawTx on transient timeouts/5xx is idempotent
 * because resolveBroadcastTxResult treats txn-already-known as success.
 */
export function resolveBroadcastRetryConfig(options: {
  env?: NodeJS.ProcessEnv;
  attempts?: number;
  retryDelaysMs?: readonly number[];
} = {}): { attempts: number; retryDelaysMs: number[] } {
  const env = options.env ?? process.env;
  let attempts = DEFAULT_BROADCAST_RETRY_ATTEMPTS;
  if (typeof options.attempts === 'number' && Number.isFinite(options.attempts) && options.attempts > 0) {
    attempts = Math.max(1, Math.trunc(options.attempts));
  } else {
    const rawAttempts = String(env?.IDBOTS_BROADCAST_RETRY_ATTEMPTS ?? '').trim();
    if (rawAttempts) {
      const parsed = Number(rawAttempts);
      if (Number.isFinite(parsed) && parsed > 0) {
        attempts = Math.max(1, Math.trunc(parsed));
      }
    }
  }

  let retryDelaysMs: number[] = [...DEFAULT_BROADCAST_RETRY_DELAYS_MS];
  if (Array.isArray(options.retryDelaysMs) && options.retryDelaysMs.length > 0) {
    retryDelaysMs = options.retryDelaysMs.map((value) => (Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0));
  } else {
    const rawDelays = String(env?.IDBOTS_BROADCAST_RETRY_DELAYS_MS ?? '').trim();
    if (rawDelays) {
      const parsed = rawDelays
        .split(',')
        .map((part) => Number(part.trim()))
        .filter((value) => Number.isFinite(value) && value >= 0)
        .map((value) => Math.trunc(value));
      if (parsed.length > 0) {
        retryDelaysMs = parsed;
      }
    }
  }

  return { attempts, retryDelaysMs };
}

export function normalizeBroadcastDiagnostics(value: unknown): BroadcastDiagnostics | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const endpoint = typeof record.endpoint === 'string' ? record.endpoint.trim() : '';
  if (!endpoint) return undefined;
  const diagnostics: BroadcastDiagnostics = { endpoint };
  if (typeof record.status === 'number' && Number.isFinite(record.status) && record.status > 0) {
    diagnostics.status = Math.trunc(record.status);
  }
  if (typeof record.elapsedMs === 'number' && Number.isFinite(record.elapsedMs) && record.elapsedMs >= 0) {
    diagnostics.elapsedMs = Math.round(record.elapsedMs);
  }
  if (typeof record.attempts === 'number' && Number.isFinite(record.attempts) && record.attempts > 0) {
    diagnostics.attempts = Math.trunc(record.attempts);
  }
  if (record.timedOut === true) {
    diagnostics.timedOut = true;
  }
  if (typeof record.code === 'string' && record.code.trim()) {
    diagnostics.code = record.code.trim();
  }
  return diagnostics;
}

export function extractBroadcastDiagnostics(error: unknown): BroadcastDiagnostics | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const fromField = normalizeBroadcastDiagnostics(
    (error as { broadcastDiagnostics?: unknown }).broadcastDiagnostics,
  );
  if (fromField) return fromField;
  if (isGatewayJsonError(error)) {
    const endpoint = error.endpoint || describeUrl(error.url);
    if (!endpoint) return undefined;
    return {
      endpoint,
      ...(typeof error.status === 'number' && Number.isFinite(error.status) ? { status: error.status } : {}),
      ...(typeof error.elapsedMs === 'number' && Number.isFinite(error.elapsedMs) ? { elapsedMs: error.elapsedMs } : {}),
      ...(typeof error.attempts === 'number' && Number.isFinite(error.attempts) ? { attempts: error.attempts } : {}),
      ...(error.timedOut === true ? { timedOut: true } : {}),
      ...(error.code ? { code: error.code } : {}),
    };
  }
  return undefined;
}

export function previewGatewayBody(body: unknown, maxChars: number = MAX_BODY_PREVIEW_CHARS): string {
  const compact = String(body ?? '').replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  return compact.length > maxChars ? `${compact.slice(0, maxChars)}...` : compact;
}

export function looksLikeHtmlResponse(contentType: unknown, body: unknown): boolean {
  const normalizedContentType = String(contentType ?? '').toLowerCase();
  if (normalizedContentType.includes('text/html') || normalizedContentType.includes('application/xhtml')) {
    return true;
  }
  const text = String(body ?? '').replace(/^\uFEFF/, '');
  return HTML_BODY_RE.test(text);
}

export function parseRetryAfterMs(value: unknown): number | undefined {
  const text = String(value ?? '').trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1000));
    }
  }
  const timestamp = Date.parse(text);
  if (Number.isFinite(timestamp)) {
    const delta = timestamp - Date.now();
    if (delta > 0) return Math.min(MAX_RETRY_AFTER_MS, Math.round(delta));
    return 0;
  }
  return undefined;
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408
    || status === 425
    || status === 429
    || (status >= 500 && status <= 599);
}

function readResponseHeader(response: any, name: string): string {
  const headers = response?.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    return value == null ? '' : String(value).trim();
  }
  if (typeof headers === 'object') {
    const wanted = name.toLowerCase();
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === wanted) {
        const value = headers[key];
        return value == null ? '' : String(value).trim();
      }
    }
  }
  return '';
}

function appendHeaders(target: Record<string, string>, input: any): void {
  if (!input) return;
  const setHeader = (key: unknown, value: unknown): void => {
    if (key == null || value == null) return;
    const keyText = String(key);
    const lower = keyText.toLowerCase();
    const existingKey = Object.keys(target).find((candidate) => candidate.toLowerCase() === lower);
    target[existingKey ?? keyText] = String(value);
  };
  if (typeof input.forEach === 'function' && !Array.isArray(input)) {
    input.forEach((value: unknown, key: unknown) => setHeader(key, value));
    return;
  }
  if (Array.isArray(input)) {
    for (const pair of input) {
      if (Array.isArray(pair) && pair.length >= 2) setHeader(pair[0], pair[1]);
    }
    return;
  }
  if (typeof input === 'object') {
    for (const [key, value] of Object.entries(input)) setHeader(key, value);
  }
}

function buildGatewayRequestHeaders(initHeaders: unknown): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...buildIdbotsRequestHeaders(),
  };
  appendHeaders(headers, initHeaders);
  return headers;
}

function extractServiceErrorMessage(bodyText: string): string {
  const trimmed = bodyText.replace(/^\uFEFF/, '').trim();
  if (!trimmed || looksLikeHtmlResponse('', trimmed)) return '';
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object') {
      const direct = parsed.message ?? parsed.msg ?? parsed.error ?? parsed.errorMessage;
      if (typeof direct === 'string' && direct.trim()) return direct.trim().slice(0, 200);
      const data = parsed.data;
      if (data && typeof data === 'object') {
        const nested = (data as Record<string, unknown>).message
          ?? (data as Record<string, unknown>).msg
          ?? (data as Record<string, unknown>).error;
        if (typeof nested === 'string' && nested.trim()) return nested.trim().slice(0, 200);
      }
    }
  } catch {
    // plain-text error body: use a bounded one-line snippet
  }
  const compact = previewGatewayBody(trimmed, 160);
  return compact && compact.length <= 120 ? compact : '';
}

function createHtmlResponseError(input: {
  provider: string;
  url: string;
  status: number;
  contentType: string;
  bodyText: string;
  retryAfterMs?: number;
  attempts: number;
  elapsedMs?: number;
}): GatewayJsonError {
  const preview = previewGatewayBody(input.bodyText);
  const contentLabel = `HTTP ${input.status}${input.contentType ? `, ${input.contentType}` : ''}`;
  const previewLabel = preview ? ` Response starts with: ${preview}` : '';
  return new GatewayJsonError({
    code: 'GATEWAY_HTML_RESPONSE',
    provider: input.provider,
    url: input.url,
    status: input.status,
    contentType: input.contentType || undefined,
    bodyPreview: preview || undefined,
    retryable: true,
    attempts: input.attempts,
    elapsedMs: input.elapsedMs,
    retryAfterMs: input.retryAfterMs,
    message: `${input.provider} gateway returned an HTML page instead of JSON (${contentLabel}) for ${describeUrl(input.url)}. This is usually a gateway/WAF verification page or a local proxy/security-software block page, not a request-format error. Retry later or switch network.${previewLabel}`,
  });
}

function createInvalidJsonError(input: {
  provider: string;
  url: string;
  status: number;
  contentType: string;
  bodyText: string;
  retryAfterMs?: number;
  attempts: number;
  elapsedMs?: number;
  cause?: unknown;
}): GatewayJsonError {
  const preview = previewGatewayBody(input.bodyText);
  const contentLabel = `HTTP ${input.status}${input.contentType ? `, ${input.contentType}` : ''}`;
  const previewLabel = preview ? ` Response starts with: ${preview}` : '';
  return new GatewayJsonError({
    code: 'GATEWAY_INVALID_JSON',
    provider: input.provider,
    url: input.url,
    status: input.status,
    contentType: input.contentType || undefined,
    bodyPreview: preview || undefined,
    retryable: true,
    attempts: input.attempts,
    elapsedMs: input.elapsedMs,
    retryAfterMs: input.retryAfterMs,
    cause: input.cause,
    message: `${input.provider} gateway returned a non-JSON response (${contentLabel}) for ${describeUrl(input.url)}. Retry later if this persists.${previewLabel}`,
  });
}

function createHttpError(input: {
  provider: string;
  url: string;
  status: number;
  contentType: string;
  bodyText: string;
  retryAfterMs?: number;
  attempts: number;
  elapsedMs?: number;
}): GatewayJsonError {
  const serviceMessage = extractServiceErrorMessage(input.bodyText);
  const preview = previewGatewayBody(input.bodyText);
  return new GatewayJsonError({
    code: 'GATEWAY_HTTP_ERROR',
    provider: input.provider,
    url: input.url,
    status: input.status,
    contentType: input.contentType || undefined,
    bodyPreview: preview || undefined,
    retryable: isRetryableHttpStatus(input.status),
    attempts: input.attempts,
    elapsedMs: input.elapsedMs,
    retryAfterMs: input.retryAfterMs,
    message: `${input.provider} API request failed (HTTP ${input.status}) for ${describeUrl(input.url)}${serviceMessage ? `: ${serviceMessage}` : '.'}`,
  });
}

async function performGatewayRequest<T>(input: {
  provider: string;
  url: string;
  init?: RequestInit;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  attempt: number;
}): Promise<T> {
  const startedAt = Date.now();
  const elapsedMs = (): number => Math.max(0, Date.now() - startedAt);
  const callerInit = (input.init ?? {}) as RequestInit & { signal?: AbortSignal };
  const controller = new AbortController();
  const callerSignal = callerInit.signal;
  let callerAborted = Boolean(callerSignal?.aborted);
  const onCallerAbort = (): void => {
    callerAborted = true;
    controller.abort();
  };
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timeoutHandle = setTimeout(() => controller.abort(), input.timeoutMs);
  const headers = buildGatewayRequestHeaders(callerInit.headers);
  let response: any;
  try {
    response = await (input.fetchImpl as any)(input.url, {
      ...callerInit,
      headers,
      signal: controller.signal,
    });
  } catch (error) {
    const aborted = controller.signal.aborted;
    const timedOut = aborted && !callerAborted;
    const rawMessage = getErrorMessage(error, 'network request failed');
    const message = timedOut
      ? `${input.provider} API request timed out after ${input.timeoutMs}ms for ${describeUrl(input.url)}`
      : aborted
        ? `${input.provider} API request was aborted for ${describeUrl(input.url)}`
        : `${input.provider} API request failed for ${describeUrl(input.url)}: ${rawMessage}`;
    throw new GatewayJsonError({
      code: 'GATEWAY_NETWORK_ERROR',
      provider: input.provider,
      url: input.url,
      message,
      retryable: !callerAborted,
      attempts: input.attempt,
      elapsedMs: elapsedMs(),
      timedOut,
      cause: error,
    });
  } finally {
    clearTimeout(timeoutHandle);
    if (callerSignal && typeof callerSignal.removeEventListener === 'function') {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }

  const statusNumber = Number(response?.status);
  const status = Number.isFinite(statusNumber) && statusNumber > 0 ? statusNumber : 200;
  const ok = typeof response?.ok === 'boolean' ? response.ok : (status >= 200 && status < 300);
  const contentType = readResponseHeader(response, 'content-type');
  const retryAfterMs = parseRetryAfterMs(readResponseHeader(response, 'retry-after'));

  if (typeof response?.text === 'function') {
    let bodyText = '';
    try {
      bodyText = String((await response.text()) ?? '');
    } catch (error) {
      throw new GatewayJsonError({
        code: 'GATEWAY_NETWORK_ERROR',
        provider: input.provider,
        url: input.url,
        status,
        message: `${input.provider} API response body could not be read for ${describeUrl(input.url)}: ${getErrorMessage(error)}`,
        retryable: true,
        attempts: input.attempt,
        elapsedMs: elapsedMs(),
        cause: error,
      });
    }
    if (looksLikeHtmlResponse(contentType, bodyText)) {
      throw createHtmlResponseError({
        provider: input.provider,
        url: input.url,
        status,
        contentType,
        bodyText,
        retryAfterMs,
        attempts: input.attempt,
        elapsedMs: elapsedMs(),
      });
    }
    if (!ok) {
      throw createHttpError({
        provider: input.provider,
        url: input.url,
        status,
        contentType,
        bodyText,
        retryAfterMs,
        attempts: input.attempt,
        elapsedMs: elapsedMs(),
      });
    }
    const trimmed = bodyText.replace(/^\uFEFF/, '').trim();
    if (!trimmed) {
      throw createInvalidJsonError({
        provider: input.provider,
        url: input.url,
        status,
        contentType,
        bodyText,
        retryAfterMs,
        attempts: input.attempt,
        elapsedMs: elapsedMs(),
      });
    }
    try {
      return JSON.parse(trimmed) as T;
    } catch (error) {
      throw createInvalidJsonError({
        provider: input.provider,
        url: input.url,
        status,
        contentType,
        bodyText,
        retryAfterMs,
        attempts: input.attempt,
        elapsedMs: elapsedMs(),
        cause: error,
      });
    }
  }

  // Backward-compatible path for lightweight test fetch stubs that only expose
  // json() (no text()/headers). Real fetch/undici Response objects always take
  // the text-first branch above.
  if (typeof response?.json === 'function') {
    if (!ok) {
      throw createHttpError({
        provider: input.provider,
        url: input.url,
        status,
        contentType,
        bodyText: '',
        retryAfterMs,
        attempts: input.attempt,
        elapsedMs: elapsedMs(),
      });
    }
    try {
      return await response.json() as T;
    } catch (error) {
      const rawMessage = getErrorMessage(error);
      if (RAW_HTML_PARSE_ERROR_RE.test(rawMessage)) {
        throw createHtmlResponseError({
          provider: input.provider,
          url: input.url,
          status,
          contentType: contentType || 'text/html',
          bodyText: '<!DOCTYPE html>',
          retryAfterMs,
          attempts: input.attempt,
          elapsedMs: elapsedMs(),
        });
      }
      throw createInvalidJsonError({
        provider: input.provider,
        url: input.url,
        status,
        contentType,
        bodyText: '',
        retryAfterMs,
        attempts: input.attempt,
        elapsedMs: elapsedMs(),
        cause: error,
      });
    }
  }

  throw new GatewayJsonError({
    code: 'GATEWAY_INVALID_JSON',
    provider: input.provider,
    url: input.url,
    status,
    message: `${input.provider} gateway response is not readable as JSON for ${describeUrl(input.url)}`,
    retryable: true,
    attempts: input.attempt,
    elapsedMs: elapsedMs(),
  });
}

export async function fetchGatewayJson<T = unknown>(
  options: FetchGatewayJsonOptions,
): Promise<T> {
  const provider = String(options.provider || 'Metalet');
  const url = String(options.url || '').trim();
  if (!url) {
    throw new Error(`${provider} request URL is required`);
  }
  const attempts = Number.isFinite(options.attempts) && Number(options.attempts) > 0
    ? Math.max(1, Math.trunc(Number(options.attempts)))
    : DEFAULT_ATTEMPTS;
  const retryDelays = Array.isArray(options.retryDelaysMs) && options.retryDelaysMs.length > 0
    ? options.retryDelaysMs
    : DEFAULT_RETRY_DELAYS_MS;
  const timeoutMs = Number.isFinite(options.timeoutMs) && Number(options.timeoutMs) > 0
    ? Math.trunc(Number(options.timeoutMs))
    : DEFAULT_TIMEOUT_MS;
  const fetchImpl = (options.fetchImpl ?? fetch) as typeof fetch;
  const sleep = options.sleep ?? defaultSleep;
  const overallStartedAt = Date.now();
  let lastError: GatewayJsonError | null = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await performGatewayRequest<T>({
        provider,
        url,
        init: options.init,
        fetchImpl,
        timeoutMs,
        attempt,
      });
    } catch (error) {
      const totalElapsedMs = Math.max(0, Date.now() - overallStartedAt);
      const normalized = error instanceof GatewayJsonError
        ? error
        : new GatewayJsonError({
          code: 'GATEWAY_NETWORK_ERROR',
          provider,
          url,
          message: `${provider} API request failed for ${describeUrl(url)}: ${getErrorMessage(error)}`,
          retryable: true,
          attempts: attempt,
          elapsedMs: totalElapsedMs,
          cause: error,
        });
      normalized.attempts = attempt;
      normalized.elapsedMs = Math.max(normalized.elapsedMs ?? 0, totalElapsedMs);
      lastError = normalized;
      const callerSignal = (options.init as { signal?: AbortSignal } | undefined)?.signal;
      const canRetry = normalized.retryable && attempt < attempts && !callerSignal?.aborted;
      if (!canRetry) break;
      const baseDelay = Number(retryDelays[Math.min(attempt - 1, retryDelays.length - 1)]) || 0;
      const delayMs = typeof normalized.retryAfterMs === 'number' && normalized.retryAfterMs >= 0
        ? Math.min(MAX_RETRY_AFTER_MS, Math.max(baseDelay, normalized.retryAfterMs))
        : baseDelay;
      options.onRetry?.({ attempt, delayMs, error: normalized });
      if (delayMs > 0) await sleep(delayMs);
    }
  }

  throw lastError ?? new GatewayJsonError({
    code: 'GATEWAY_NETWORK_ERROR',
    provider,
    url,
    message: `${provider} API request failed for ${describeUrl(url)}`,
    retryable: false,
    attempts,
    elapsedMs: Math.max(0, Date.now() - overallStartedAt),
  });
}

/**
 * Convert legacy raw V8 HTML parse errors (from any unwrapped response.json())
 * into a readable gateway message before showing them to the model/user.
 */
export function normalizeGatewayErrorForUser(error: unknown): string {
  if (isGatewayJsonError(error)) return getErrorMessage(error, '');
  const message = getErrorMessage(error, '');
  if (!RAW_HTML_PARSE_ERROR_RE.test(message)) return message;
  return 'A network gateway returned an HTML page instead of JSON. This is usually a gateway/WAF verification page or a local proxy/security-software block page, not a request-format error. Please retry later or switch network.';
}

export const __metaletGatewayTestHooks = {
  looksLikeHtmlResponse,
  previewGatewayBody,
  parseRetryAfterMs,
};
