/**
 * MVC Gas Subsidy Service
 * Requests MVC chain fee subsidy from the Metaso assist-open-api.
 *
 * Protocol note (2026-12-14 incident): the backend answers business failures
 * with HTTP 200 and an envelope of `{ code: 1, message: "address already
 * init" | "address already rewarded" | "reward ip rate limit exceeded" }`.
 * `res.ok` alone therefore reported every already-claimed address as a fresh
 * grant, and the private-chat rescue loop kept re-requesting the subsidy
 * forever. This module now judges by the response body and returns one of
 * three states: granted / already / failed. Once an address is known to be
 * already claimed, later calls are answered from process memory without any
 * network request.
 *
 * The endpoint follows the configured Metaso API base (`IDBOTS_METASO_API_BASE`
 * from the control plane's CP_TENANT_ENV_* injection, then the desktop
 * traffic.apiBase override, then the production default). Non-production
 * stacks can disable subsidy requests entirely with
 * `IDBOTS_MVC_GAS_SUBSIDY_ENABLED=0`.
 */

import {
  BtcWallet,
  AddressType,
  CoinType,
  type Net,
} from '@metalet/utxo-wallet-service';
import { buildIdbotsRequestHeaders } from '../libs/idbotsClientIdentity';
import { assertChainWriteAllowed } from '../libs/runtimeDataPaths';
import { getConfiguredTrafficApiBase } from './trafficAccountService';

const DEFAULT_PATH = "m/44'/10001'/0'/0/0";
export const DEFAULT_MVC_SUBSIDY_API_BASE_URL = 'https://www.metaso.network/assist-open-api';
export const MVC_SUBSIDY_API_BASE_ENV = 'IDBOTS_METASO_API_BASE';
export const MVC_SUBSIDY_ENABLED_ENV = 'IDBOTS_MVC_GAS_SUBSIDY_ENABLED';
export const MVC_SUBSIDY_DISABLED_ENV = 'IDBOTS_MVC_GAS_SUBSIDY_DISABLED';
const SUBSIDY_WAIT_MS = 5000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const CREDENTIAL_MESSAGE = 'metaso.network';
/**
 * Captured at module load so tests (and app code) that shim the global
 * setTimeout for the 5s subsidy wait cannot also disable request timeouts.
 */
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);

export type MvcGasSubsidyStatus = 'granted' | 'already' | 'failed';

export interface RequestMvcGasSubsidyOptions {
  mvcAddress: string;
  mnemonic?: string;
  path?: string;
  /** Explicit base override (mainly tests); otherwise env > kv > default. */
  baseUrl?: string;
  /** Per-request timeout, default 15s. */
  timeoutMs?: number;
  /** Test seam; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Test seam; overrides the env switch. */
  enabled?: boolean;
}

export interface RequestMvcGasSubsidyResult {
  /** True only for `status === 'granted'`; kept for older callers/UI types. */
  success: boolean;
  status: MvcGasSubsidyStatus;
  step1?: unknown;
  step2?: unknown;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value == null) return '';
  return String(value).trim();
}

function pickMessage(record: Record<string, unknown> | null): string {
  if (!record) return '';
  return readText(record.message)
    || readText(record.msg)
    || readText(record.error)
    || readText(record.errorMessage);
}

/** Parse addressIndex from BIP44 path (e.g. m/44'/10001'/0'/0/0 -> 0) */
function parseAddressIndexFromPath(path: string): number {
  if (!path || typeof path !== 'string') return 0;
  const m = path.match(/\/0\/(\d+)$/);
  return m ? parseInt(m[1], 10) : 0;
}

function getNet(): Net {
  return 'livenet' as Net;
}

async function getBtcWalletForCredential(mnemonic: string, addressIndex: number): Promise<BtcWallet> {
  const network = getNet();
  return new BtcWallet({
    coinType: CoinType.MVC,
    addressType: AddressType.SameAsMvc,
    addressIndex,
    network,
    mnemonic,
  });
}

/**
 * Get credential for signing (X-Signature, X-Public-Key, X-Timestamp).
 *
 * AuthSignMiddleware verifies "metaso.network:<unixSeconds>" whenever
 * X-Timestamp is present, and always once gasassist.auth_sign_require_timestamp
 * is on. The bare static message replays forever, so the timestamp is part of
 * the signed text — not just a header next to it.
 */
async function getCredential(
  mnemonic: string,
  path: string
): Promise<{ signature: string; publicKey: string; timestamp: number }> {
  const addressIndex = parseAddressIndexFromPath(path);
  const wallet = await getBtcWalletForCredential(mnemonic, addressIndex);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = wallet.signMessage(`${CREDENTIAL_MESSAGE}:${timestamp}`, 'base64');
  const publicKey = wallet.getPublicKey().toString('hex');
  return { signature, publicKey, timestamp };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSubsidyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const enabled = (env[MVC_SUBSIDY_ENABLED_ENV] ?? '').trim().toLowerCase();
  if (enabled && ['0', 'false', 'off', 'no', 'disabled'].includes(enabled)) return false;
  const disabled = (env[MVC_SUBSIDY_DISABLED_ENV] ?? '').trim().toLowerCase();
  if (disabled && ['1', 'true', 'on', 'yes'].includes(disabled)) return false;
  return true;
}

function normalizeBaseUrl(value: unknown): string {
  return readText(value).replace(/\/+$/, '');
}

/**
 * Precedence: explicit option, cloud/tenant env, desktop kv traffic.apiBase,
 * production default. The old hardcoded URL was the root of the staging /
 * production environment mix-up.
 */
export function resolveMvcGasSubsidyBaseUrl(
  options?: { baseUrl?: string; env?: NodeJS.ProcessEnv },
): string {
  const env = options?.env ?? process.env;
  const explicit = normalizeBaseUrl(options?.baseUrl);
  if (explicit) return explicit;
  const envBase = normalizeBaseUrl(env[MVC_SUBSIDY_API_BASE_ENV]);
  if (envBase) return envBase;
  const configured = normalizeBaseUrl(getConfiguredTrafficApiBase());
  if (configured) return configured;
  return DEFAULT_MVC_SUBSIDY_API_BASE_URL;
}

function isHttpBaseUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isAlreadyClaimedMessage(message: string): boolean {
  const text = String(message || '').trim();
  if (!text) return false;
  return (
    /address\s+already\s+(?:init(?:ialized)?|registered|rewarded|claimed)/i.test(text)
    || /already\s+(?:init(?:ialized)?|registered|rewarded|claimed|received)/i.test(text)
    || /already\s+been\s+(?:init(?:ialized)?|rewarded|claimed)/i.test(text)
    || /已(?:经)?(?:初始化|领取|奖励)/.test(text)
  );
}

async function readResponseBody(response: Response): Promise<unknown> {
  try {
    if (typeof (response as { json?: unknown }).json === 'function') {
      return await response.json();
    }
  } catch {
    // fall through to text() for gateway HTML/plain responses
  }
  try {
    if (typeof (response as { text?: unknown }).text === 'function') {
      const text = await response.text();
      return text ? text.trim() : null;
    }
  } catch {
    // ignore unreadable body
  }
  return null;
}

interface ParsedSubsidyStep {
  status: MvcGasSubsidyStatus;
  message: string;
  data: unknown;
}

function parseSubsidyStepResponse(
  step: 'address-init' | 'address-reward',
  response: Response,
  data: unknown,
): ParsedSubsidyStep {
  const record = isRecord(data) ? data : null;
  const message = pickMessage(record) || (typeof data === 'string' ? data.trim() : '');

  // HTTP non-2xx always fails, including gateway 403/429 and 5xx.
  if (!response.ok) {
    const statusText = readText((response as { statusText?: unknown }).statusText);
    return {
      status: 'failed',
      message: message || `HTTP ${response.status}${statusText ? ` ${statusText}` : ''}`,
      data,
    };
  }

  if (!record) {
    return {
      status: 'failed',
      message: message || `${step} returned an invalid JSON envelope`,
      data,
    };
  }

  const rawCode = record.code;
  if (rawCode === undefined || rawCode === null || rawCode === '') {
    return {
      status: 'failed',
      message: message || `${step} response has no code`,
      data,
    };
  }
  const codeText = readText(rawCode).toLowerCase();
  const numericCode = Number(rawCode);
  const success = codeText === '0' || (Number.isFinite(numericCode) && numericCode === 0);
  if (success) {
    return { status: 'granted', message, data };
  }
  if (isAlreadyClaimedMessage(message)) {
    return { status: 'already', message, data };
  }
  return {
    status: 'failed',
    message: message || `code ${codeText || 'unknown'}`,
    data,
  };
}

async function postSubsidyRequest(params: {
  fetchImpl: typeof fetch;
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}): Promise<Response> {
  const controller = new AbortController();
  return await new Promise<Response>((resolve, reject) => {
    let settled = false;
    const timer = nativeSetTimeout(() => {
      if (settled) return;
      settled = true;
      controller.abort();
      reject(new Error(`request timed out after ${params.timeoutMs}ms`));
    }, params.timeoutMs);
    let request: Promise<Response>;
    try {
      request = Promise.resolve(params.fetchImpl(params.url, {
        method: 'POST',
        headers: params.headers,
        body: params.body,
        signal: controller.signal,
      }));
    } catch (error) {
      settled = true;
      clearTimeout(timer);
      reject(error);
      return;
    }
    request.then(
      (response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(response);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(controller.signal.aborted
          ? new Error(`request timed out after ${params.timeoutMs}ms`)
          : error);
      },
    );
  });
}

function stepFailureMessage(step: 'address-init' | 'address-reward', parsed: ParsedSubsidyStep): string {
  return parsed.message
    ? `${step} ${parsed.status}: ${parsed.message}`
    : `${step} ${parsed.status}`;
}

/**
 * Process-lifetime memory of addresses the backend already reported as
 * claimed. Once present, no init/reward network request is sent again —
 * this is what stops the 2026-12-13 infinite address-init/address-reward loop
 * even if an outer retry loop still calls us.
 */
const alreadySubsidyByAddress = new Map<string, {
  step1?: unknown;
  step2?: unknown;
  error?: string;
}>();

function subsidyMemoryKey(_baseUrl: string, mvcAddress: string): string {
  // Keyed by address only: the subsidy is an address-lifetime property, and
  // changing the configured base must never re-open the request loop for an
  // address already known to be claimed.
  return mvcAddress;
}

/** Test seam: clear the in-process "already" memory. */
export function __resetMvcSubsidyStateForTests(): void {
  alreadySubsidyByAddress.clear();
}

/**
 * True only when the subsidy was actually granted. Accepts older injected
 * results that only carry `success` (status-less test doubles); real results
 * always carry the tri-state `status`.
 */
export function isMvcSubsidyGranted(
  result: { status?: unknown; success?: unknown } | null | undefined,
): boolean {
  if (!result) return false;
  if (typeof result.status === 'string') {
    return result.status === 'granted';
  }
  return result.success === true;
}

/**
 * Request MVC gas subsidy for an address.
 * Step 1: address-init, signed whenever a mnemonic is available.
 * Step 2 (if mnemonic provided): wait 5s, then address-reward with the same signature.
 *
 * @returns tri-state result: granted (fresh funds), already (claimed before),
 *          or failed (HTTP/network/timeout/business error/disabled).
 */
export async function requestMvcGasSubsidy(
  options: RequestMvcGasSubsidyOptions,
): Promise<RequestMvcGasSubsidyResult> {
  const { mvcAddress, mnemonic, path = DEFAULT_PATH } = options;

  if (!mvcAddress || typeof mvcAddress !== 'string') {
    return { success: false, status: 'failed', error: 'mvcAddress is required' };
  }

  if (options.enabled === false || (options.enabled !== true && !isSubsidyEnabled())) {
    return {
      success: false,
      status: 'failed',
      error: `MVC gas subsidy is disabled (${MVC_SUBSIDY_ENABLED_ENV}=0)`,
    };
  }

  const baseUrl = resolveMvcGasSubsidyBaseUrl({ baseUrl: options.baseUrl });
  if (!isHttpBaseUrl(baseUrl)) {
    return {
      success: false,
      status: 'failed',
      error: `MVC gas subsidy base URL is invalid: ${baseUrl || '(empty)'}`,
    };
  }

  // Isolated-data-dir chain-write gate: gas subsidy requests trigger real
  // on-chain faucet funding (address-init / address-reward). Fail closed
  // before consulting memoized state or issuing network calls, and outside the
  // try/catch so callers observe the refusal loudly.
  assertChainWriteAllowed();

  const memoryKey = subsidyMemoryKey(baseUrl, mvcAddress);
  const remembered = alreadySubsidyByAddress.get(memoryKey);
  if (remembered) {
    return {
      success: false,
      status: 'already',
      ...(remembered.step1 !== undefined ? { step1: remembered.step1 } : {}),
      ...(remembered.step2 !== undefined ? { step2: remembered.step2 } : {}),
      error: remembered.error || 'address already claimed the MVC gas subsidy',
    };
  }

  const initUrl = `${baseUrl}/v1/assist/gas/mvc/address-init`;
  const rewardUrl = `${baseUrl}/v1/assist/gas/mvc/address-reward`;
  const body = { address: mvcAddress, gasChain: 'mvc' as const };
  const initBody = JSON.stringify(body);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Number.isFinite(Number(options.timeoutMs))
    ? Math.max(1, Math.floor(Number(options.timeoutMs)))
    : DEFAULT_REQUEST_TIMEOUT_MS;
  const identityHeaders = buildIdbotsRequestHeaders();
  const trimmedMnemonic = typeof mnemonic === 'string' ? mnemonic.trim() : '';

  try {
    // Both faucet steps take the same credential: a timestamped signature over
    // "metaso.network:<unixSeconds>" by the key that owns mvcAddress.
    // address-init started requiring it when the backend turned on
    // gasassist.init_signature_required, so it is sent on step 1 as well as
    // step 2 (with X-Timestamp, which makes AuthSignMiddleware verify the
    // timestamped message). Extra headers are ignored while the backend has
    // enforcement off, which keeps this safe to ship first.
    const credential = trimmedMnemonic !== '' ? await getCredential(trimmedMnemonic, path) : null;
    const authHeaders: Record<string, string> = credential
      ? {
          'X-Signature': credential.signature,
          'X-Public-Key': credential.publicKey,
          'X-Timestamp': String(credential.timestamp),
        }
      : {};

    // Step 1: address-init
    const step1Res = await postSubsidyRequest({
      fetchImpl,
      url: initUrl,
      headers: {
        'Content-Type': 'application/json',
        ...identityHeaders,
        ...authHeaders,
      },
      body: initBody,
      timeoutMs,
    });
    const step1Data = await readResponseBody(step1Res);
    const step1 = parseSubsidyStepResponse('address-init', step1Res, step1Data);

    if (step1.status === 'already') {
      const error = stepFailureMessage('address-init', step1);
      alreadySubsidyByAddress.set(memoryKey, { step1: step1Data, error });
      return { success: false, status: 'already', step1: step1Data, error };
    }
    if (step1.status === 'failed') {
      return {
        success: false,
        status: 'failed',
        step1: step1Data,
        error: stepFailureMessage('address-init', step1),
      };
    }

    if (!credential) {
      return { success: true, status: 'granted', step1: step1Data };
    }

    // Wait for subsidy processing
    await sleep(SUBSIDY_WAIT_MS);

    // Step 2: address-reward with the same credential
    const step2Res = await postSubsidyRequest({
      fetchImpl,
      url: rewardUrl,
      headers: {
        'Content-Type': 'application/json',
        ...identityHeaders,
        'X-Signature': credential.signature,
        'X-Public-Key': credential.publicKey,
        'X-Timestamp': String(credential.timestamp),
      },
      body: initBody,
      timeoutMs,
    });
    const step2Data = await readResponseBody(step2Res);
    const step2 = parseSubsidyStepResponse('address-reward', step2Res, step2Data);

    if (step2.status === 'already') {
      const error = stepFailureMessage('address-reward', step2);
      alreadySubsidyByAddress.set(memoryKey, { step1: step1Data, step2: step2Data, error });
      return {
        success: false,
        status: 'already',
        step1: step1Data,
        step2: step2Data,
        error,
      };
    }
    if (step2.status === 'failed') {
      return {
        success: false,
        status: 'failed',
        step1: step1Data,
        step2: step2Data,
        error: stepFailureMessage('address-reward', step2),
      };
    }

    return {
      success: true,
      status: 'granted',
      step1: step1Data,
      step2: step2Data,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, status: 'failed', error: message };
  }
}
