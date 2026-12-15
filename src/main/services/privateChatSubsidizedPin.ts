import {
  isMvcSubsidyGranted,
  requestMvcGasSubsidy,
  type RequestMvcGasSubsidyResult,
} from './mvcSubsidyService';
import {
  attachMvcFundingUserMessage,
  mvcFundingRetryDelayMs,
  resolveMvcFundingMaxAttempts,
  sleepMs,
} from './mvcFundingRetry';

type WalletLike = {
  mnemonic?: string | null;
  path?: string | null;
};

type MetabotLike = {
  name?: string | null;
  mvc_address?: string | null;
};

export interface CreatePinWithMvcSubsidyRetryParams<T> {
  metabot: MetabotLike;
  wallet: WalletLike | null | undefined;
  createPin: () => Promise<T>;
  requestMvcGasSubsidy?: (options: {
    mvcAddress: string;
    mnemonic?: string;
    path?: string;
  }) => Promise<RequestMvcGasSubsidyResult>;
  /** Retry ceiling (default 5 total attempts). */
  maxAttempts?: number;
  /** First backoff delay (default 1s); doubles per retry. */
  retryBaseDelayMs?: number;
  /** Test seam for the backoff wait. */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_PATH = "m/44'/10001'/0'/0/0";

const toSafeString = (value: unknown): string => {
  if (typeof value === 'string') return value.trim();
  if (value == null) return '';
  return String(value).trim();
};

export function isMvcInsufficientBalanceError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /not enough balance|余额不足/i.test(message);
}

export async function createPinWithMvcSubsidyRetry<T>(
  params: CreatePinWithMvcSubsidyRetryParams<T>,
): Promise<T> {
  const maxAttempts = resolveMvcFundingMaxAttempts(params.maxAttempts);
  const sleep = params.sleep ?? sleepMs;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await params.createPin();
    } catch (error) {
      if (!isMvcInsufficientBalanceError(error)) {
        throw error;
      }
      lastError = error;
      if (attempt >= maxAttempts) {
        throw attachMvcFundingUserMessage(error, attempt);
      }

      const mvcAddress = toSafeString(params.metabot?.mvc_address);
      const mnemonic = toSafeString(params.wallet?.mnemonic);
      if (!mvcAddress || !mnemonic) {
        throw attachMvcFundingUserMessage(error, attempt);
      }

      const subsidy = await (params.requestMvcGasSubsidy ?? requestMvcGasSubsidy)({
        mvcAddress,
        mnemonic,
        path: toSafeString(params.wallet?.path) || DEFAULT_PATH,
      });

      if (!isMvcSubsidyGranted(subsidy)) {
        // "already" is terminal for this call: there will be no fresh funds,
        // so surface the original wallet error instead of the subsidy
        // envelope, and let the caller's own retry/backoff layer decide.
        if (subsidy?.status === 'already') {
          throw attachMvcFundingUserMessage(error, attempt);
        }
        // Transient failure (HTTP 403/429/timeout/5xx): back off and try the
        // whole createPin + subsidy cycle again, bounded by maxAttempts.
        const delayMs = mvcFundingRetryDelayMs(attempt, { baseDelayMs: params.retryBaseDelayMs });
        if (delayMs > 0) await sleep(delayMs);
        continue;
      }

      const delayMs = mvcFundingRetryDelayMs(attempt, { baseDelayMs: params.retryBaseDelayMs });
      if (delayMs > 0) await sleep(delayMs);
    }
  }

  throw attachMvcFundingUserMessage(lastError, maxAttempts);
}
