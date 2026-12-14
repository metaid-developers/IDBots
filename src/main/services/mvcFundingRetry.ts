/**
 * Shared retry policy for MVC wallet-funding recovery (2026-12-14).
 *
 * The 2026-12-12/13 cloud incident looped a failing private-chat reply every
 * ~26 seconds with no backoff and no ceiling. Every "wallet failed → try
 * again" loop now shares this policy: bounded attempts, exponential backoff,
 * and an explicit user-facing message when recovery is exhausted.
 */

/** Total attempts (the initial attempt plus retries) before giving up. */
export const MVC_FUNDING_RETRY_MAX_ATTEMPTS = 5;
export const MVC_FUNDING_RETRY_BASE_DELAY_MS = 1_000;
export const MVC_FUNDING_RETRY_MAX_DELAY_MS = 30_000;

/** Owner-facing wording required by the incident ticket (Chinese) + English mirror. */
export const MVC_FUNDING_USER_MESSAGE_ZH = '钱包余额不足，请先领取补贴或充值';
export const MVC_FUNDING_USER_MESSAGE_EN = 'Wallet balance is insufficient; claim the gas subsidy or top up first.';

export interface MvcFundingRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export function resolveMvcFundingMaxAttempts(value?: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 1) return MVC_FUNDING_RETRY_MAX_ATTEMPTS;
  return Math.max(1, Math.floor(numeric));
}

export function resolveMvcFundingBaseDelayMs(value?: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return MVC_FUNDING_RETRY_BASE_DELAY_MS;
  return Math.floor(numeric);
}

/**
 * Delay before retry number `retryNumber` (1-based): base, 2×base, 4×base…,
 * capped at maxDelayMs.
 */
export function mvcFundingRetryDelayMs(
  retryNumber: number,
  options?: { baseDelayMs?: number; maxDelayMs?: number },
): number {
  const numeric = Number(retryNumber);
  const attempt = Number.isFinite(numeric) ? Math.max(1, Math.floor(numeric)) : 1;
  const base = resolveMvcFundingBaseDelayMs(options?.baseDelayMs);
  const max = Number.isFinite(Number(options?.maxDelayMs))
    ? Math.max(0, Math.floor(Number(options?.maxDelayMs)))
    : MVC_FUNDING_RETRY_MAX_DELAY_MS;
  return Math.min(max, base * (2 ** (attempt - 1)));
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.floor(ms))));
}

export function formatMvcFundingUserMessage(): string {
  return `${MVC_FUNDING_USER_MESSAGE_ZH} (${MVC_FUNDING_USER_MESSAGE_EN})`;
}

/**
 * Add the owner-facing funding hint to the original failure while preserving
 * its message and enumerable fields (staleOutpoints, reason, etc.) so callers
 * that classify errors keep working.
 */
export function attachMvcFundingUserMessage(error: unknown, attempts: number): Error {
  const originalMessage = error instanceof Error
    ? error.message
    : (error == null ? '' : String(error));
  const normalizedAttempts = Number.isFinite(Number(attempts)) ? Math.max(1, Math.floor(Number(attempts))) : 1;
  const hint = formatMvcFundingUserMessage();
  if (originalMessage.includes(MVC_FUNDING_USER_MESSAGE_ZH)) {
    return error instanceof Error ? error : new Error(originalMessage || hint);
  }
  const message = originalMessage
    ? `${originalMessage}; ${hint} (attempts ${normalizedAttempts})`
    : `${hint} (attempts ${normalizedAttempts})`;
  const wrapped = new Error(message) as Error & Record<string, unknown>;
  if (error && typeof error === 'object') {
    for (const key of Object.keys(error as Record<string, unknown>)) {
      if (key === 'message' || key === 'stack' || key === 'name') continue;
      try {
        wrapped[key] = (error as Record<string, unknown>)[key];
      } catch {
        // ignore non-copyable fields
      }
    }
  }
  wrapped.cause = error;
  wrapped.attempts = normalizedAttempts;
  wrapped.walletBalanceHint = MVC_FUNDING_USER_MESSAGE_ZH;
  return wrapped;
}
