import { MOCK_LOGIN_API } from '../../buildFlags';

/**
 * Sensitive operations API seam (C3 control-plane endpoints per REQ-B-16 / REQ-E-17).
 *
 * Wraps the SMS re-verification and mnemonic reveal HTTP flow:
 *   - `POST /api/v1/reverify/send` (`{ purpose: 'reveal-mnemonic' }`)
 *   - `POST /api/v1/reverify/verify` (`{ purpose: 'reveal-mnemonic', code }`)
 *   - `POST /api/v1/sensitive/reveal-mnemonic` (`{ reverifyId, target: 'user' | 'metabot', metabotId? }`)
 *
 * Mnemonics and SMS verification codes are NEVER logged, NEVER stored in
 * persistent storage, and kept only in transient caller memory.
 */

export const REVERIFY_PURPOSE_REVEAL_MNEMONIC = 'reveal-mnemonic' as const;

export interface ReverifySendResult {
  resendAfterSec: number;
}

export interface ReverifyVerifyResult {
  reverifyId: number;
  expiresAt: number;
}

export type RevealMnemonicRequest =
  | { reverifyId: number; target: 'user' }
  | { reverifyId: number; target: 'metabot'; metabotId: number };

export interface RevealMnemonicResult {
  mnemonic: string;
}

export interface SensitiveApiClient {
  sendMnemonicReverifyCode: () => Promise<ReverifySendResult>;
  verifyMnemonicReverifyCode: (code: string) => Promise<ReverifyVerifyResult>;
  revealMnemonic: (params: RevealMnemonicRequest) => Promise<RevealMnemonicResult>;
}

interface ApiErrorBody {
  error?: { code?: string; message?: string };
}

export type SensitiveApiError = Error & { code: string };

function errorWithCode(code: string): SensitiveApiError {
  const error = new Error(`sensitiveApi: ${code}`) as SensitiveApiError;
  error.code = code;
  return error;
}

async function responseError(response: Response): Promise<SensitiveApiError> {
  let code = '';
  try {
    const body = (await response.json()) as ApiErrorBody;
    if (typeof body?.error?.code === 'string' && body.error.code) {
      code = body.error.code;
    }
  } catch {
    // Non-JSON error body: fall back to status-derived code.
  }
  if (!code && response.status === 401) {
    code = 'UNAUTHORIZED';
  }
  if (!code) {
    code = `HTTP_${response.status}`;
  }
  return errorWithCode(code);
}

/**
 * Factory for testing and real C3 requests. Production callers use the
 * module-level helpers below.
 */
export function createSensitiveApi(fetchImpl: typeof fetch = fetch): SensitiveApiClient {
  async function postJson<T>(path: string, jsonBody: unknown): Promise<T> {
    const response = await fetchImpl(path, {
      credentials: 'same-origin',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(jsonBody),
    });
    if (!response.ok) {
      throw await responseError(response);
    }
    return (await response.json()) as T;
  }

  return {
    sendMnemonicReverifyCode: async () => {
      return postJson<ReverifySendResult>('/api/v1/reverify/send', {
        purpose: REVERIFY_PURPOSE_REVEAL_MNEMONIC,
      });
    },
    verifyMnemonicReverifyCode: async (code: string) => {
      const normalized = code.trim();
      if (!normalized) {
        throw errorWithCode('CODE_INVALID');
      }
      return postJson<ReverifyVerifyResult>('/api/v1/reverify/verify', {
        purpose: REVERIFY_PURPOSE_REVEAL_MNEMONIC,
        code: normalized,
      });
    },
    revealMnemonic: async (params: RevealMnemonicRequest) => {
      const body =
        params.target === 'user'
          ? { reverifyId: params.reverifyId, target: 'user' as const }
          : { reverifyId: params.reverifyId, target: 'metabot' as const, metabotId: params.metabotId };
      const result = await postJson<RevealMnemonicResult>('/api/v1/sensitive/reveal-mnemonic', body);
      if (typeof result?.mnemonic !== 'string' || !result.mnemonic.trim()) {
        throw errorWithCode('EMPTY_MNEMONIC');
      }
      return { mnemonic: result.mnemonic.trim() };
    },
  };
}

// ---------------------------------------------------------------------------
// REQ-E-8 demo mocks, active only under VITE_MOBILE_MOCK=1.
// ---------------------------------------------------------------------------

const MOCK_LATENCY_MS = 220;
const MOCK_REVERIFY_TTL_MS = 120_000;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const MOCK_USER_MNEMONIC =
  'abandon ability able about above absent absorb abstract absurd abuse access accident';
const MOCK_METABOT_MNEMONIC =
  'acoustic acquire across act action actor actress actual adapt add addict address';

let mockReverifySeq = 100;
const mockActiveReverify = new Map<number, number>();

const mockClient: SensitiveApiClient = {
  sendMnemonicReverifyCode: async () => {
    await wait(MOCK_LATENCY_MS);
    return { resendAfterSec: 60 };
  },
  verifyMnemonicReverifyCode: async (code: string) => {
    await wait(MOCK_LATENCY_MS);
    const normalized = code.trim();
    if (!normalized || normalized === '999999' || !/^\d{6}$/.test(normalized)) {
      throw errorWithCode('CODE_INVALID');
    }
    if (normalized === '000000') {
      throw errorWithCode('CODE_EXPIRED');
    }
    mockReverifySeq += 1;
    const expiresAt = Date.now() + MOCK_REVERIFY_TTL_MS;
    mockActiveReverify.set(mockReverifySeq, expiresAt);
    return { reverifyId: mockReverifySeq, expiresAt };
  },
  revealMnemonic: async (params: RevealMnemonicRequest) => {
    await wait(MOCK_LATENCY_MS);
    const expiresAt = mockActiveReverify.get(params.reverifyId);
    if (!expiresAt || expiresAt <= Date.now()) {
      mockActiveReverify.delete(params.reverifyId);
      throw errorWithCode('REVERIFY_REQUIRED');
    }
    // Single use, matching C3 server semantics.
    mockActiveReverify.delete(params.reverifyId);
    return {
      mnemonic: params.target === 'user' ? MOCK_USER_MNEMONIC : MOCK_METABOT_MNEMONIC,
    };
  },
};

const defaultRealClient = createSensitiveApi();

function activeClient(): SensitiveApiClient {
  return MOCK_LOGIN_API ? mockClient : defaultRealClient;
}

export function sendMnemonicReverifyCode(): Promise<ReverifySendResult> {
  return activeClient().sendMnemonicReverifyCode();
}

export function verifyMnemonicReverifyCode(code: string): Promise<ReverifyVerifyResult> {
  return activeClient().verifyMnemonicReverifyCode(code);
}

export function revealMnemonic(params: RevealMnemonicRequest): Promise<RevealMnemonicResult> {
  return activeClient().revealMnemonic(params);
}
