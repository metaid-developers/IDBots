/**
 * Bounded transport-retry wrapper for the generic `api:fetch` IPC handler in
 * main.ts — the path renderer-initiated fetches take (preload.ts invokes
 * `api:fetch`), including the settings page's provider test-connection probe,
 * which reaches the network as renderer → IPC `api:fetch` →
 * `session.defaultSession.fetch` and NEVER through coworkOpenAICompatProxy.
 * PR #201's `ERR_FAILED` retry whitelist lives in the proxy's upstream sender
 * (`sendUpstreamRequestWithTransientRetry`), so it does not cover this path.
 *
 * This module closes that gap by REUSING the same transient table
 * (`isTransientUpstreamNetworkError`) instead of keeping a second copy, and
 * OR-ing the generic `net::ERR_FAILED` code in at this layer:
 *
 * `net::ERR_FAILED` is Chromium's GENERIC transport-failure code — what
 * `session.fetch` surfaces when a request dies without a more specific net
 * error. The 2026-12-14 live incident: one long-running app instance produced
 * ONLY this code from this path — instant (1-2 ms), deterministic, across
 * every upstream — and only an app restart recovered it. That is the
 * signature of a wedged Chromium network service, not of a socket flap.
 *
 * Retry safety: every api:fetch request arrives over IPC as plain
 * serializable args (a string body or none), so each retry is a fully
 * replayable request. Idempotent methods (GET/HEAD/OPTIONS) are retried
 * automatically; any other method is retried ONLY when the caller explicitly
 * opts in with `retryTransport: true` (a side-effectful renderer POST must
 * never be silently replayed on a transport error).
 *
 * Wedge self-heal: when `wedgeThreshold` consecutive runs ALL die instantly
 * with the generic ERR_FAILED code (no mixed error codes, no success in
 * between), the `onWedgeSuspected` hook fires so the host can run a
 * best-effort Chromium network-stack recovery (flush the host resolver cache,
 * clear the auth cache). The hook is intentionally side-effect-free here —
 * main.ts owns the actual session calls and their cooldown/dedup, and may
 * return `false` when skipped by cooldown so the next wedged run can retry.
 */

import { isTransientUpstreamNetworkError } from './coworkOpenAICompatProxy';

/**
 * Backoff between api:fetch transport retries: 3 retries after the initial
 * attempt (max 4 attempts total), exponential 1s/2s/4s. The proxy's ladder
 * ([500, 1500] ms) serves sub-second socket flaps behind an LLM call that has
 * its own 180s budget; this path additionally serves interactive probes with
 * no caller-side retry of its own, so a slightly longer — still bounded
 * (worst case ~7s before surfacing) — ladder is used here.
 */
export const API_FETCH_TRANSPORT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

/**
 * Consecutive fully-ERR_FAILED wedge runs before the self-heal hook fires.
 * Two is enough to be unambiguous: a real transient flap inside a run either
 * succeeds or produces a differently-coded error, and each wedged run is
 * instant, so two runs cost no user-visible extra latency budget.
 */
export const API_FETCH_WEDGE_THRESHOLD = 2;

/**
 * Chromium's generic transport-failure code (matched as a substring, like the
 * shared table matches its codes). No other net error code contains
 * `ERR_FAILED` as a substring, so this stays specific.
 */
const GENERIC_TRANSPORT_FAILURE_RE = /ERR_FAILED/;

/**
 * Whether a failure message is a transient transport error worth retrying:
 * the shared proxy table (PR #201 adds ERR_FAILED there) OR the generic
 * ERR_FAILED code at this layer. Until PR #201 merges, the OR-term keeps this
 * path covered; after the merge it is redundant but harmless — keeping it
 * avoids touching the shared table on this branch and re-introducing merge
 * conflicts with that PR.
 */
export function isTransientTransportFailure(message: string): boolean {
  return GENERIC_TRANSPORT_FAILURE_RE.test(message) || isTransientUpstreamNetworkError(message);
}

/**
 * Whether a request may be retried at all: idempotent methods always; any
 * other method (POST/PUT/DELETE/PATCH) ONLY when the caller explicitly opted
 * in with `retryTransport: true` AND the body is a rebuildable string (the
 * api:fetch IPC contract is a plain string body or none — the Settings probe
 * sends a JSON-string POST and opts in; a side-effectful renderer POST must
 * not be silently replayed on a transport error, per the 2026-12-16 review).
 * A non-rebuildable body (a stream/blob from a hypothetical future caller) is
 * never retried: replaying it would send an empty body.
 */
export function isTransportRetryEligibleRequest(
  method: string | undefined,
  body: unknown,
  retryTransportOptIn = false,
): boolean {
  const upper = (method || 'GET').toUpperCase();
  if (upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS') {
    return true;
  }
  if (!retryTransportOptIn) {
    return false;
  }
  return body === undefined || body === null || typeof body === 'string';
}

/** Init shape the api:fetch handler passes down (a strict subset of RequestInit). */
export interface ApiFetchRetryInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /**
   * Explicit caller opt-in to transport replay for non-idempotent methods.
   * Only requests known to be side-effect-free may set it (the Settings
   * test-connection probe is the canonical one).
   */
  retryTransport?: boolean;
}

export type ApiFetchLike = (url: string, init?: ApiFetchRetryInit) => Promise<Response>;

export interface WedgeSuspectedInfo {
  /** How many consecutive fully-ERR_FAILED runs completed (>= wedgeThreshold when fired). */
  consecutiveRuns: number;
  /** URL of the last failing request. */
  url: string;
  /** Last failure message (e.g. 'net::ERR_FAILED'). */
  lastError: string;
}

export interface ApiFetchTransportRetryOptions {
  /** Backoff between retries; length N means at most N retries + the initial attempt. */
  delaysMs?: readonly number[];
  /** Consecutive fully-ERR_FAILED wedge runs before `onWedgeSuspected` fires. */
  wedgeThreshold?: number;
  /**
   * Wedge self-heal hook (sync, fire-and-forget; the host owns the real session calls).
   * Returning `false` signals the heal was skipped (e.g. cooldown or already in flight)
   * so subsequent consecutive wedged runs can re-trigger the hook.
   */
  onWedgeSuspected?: (info: WedgeSuspectedInfo) => boolean | void;
}

/**
 * Build a retrying fetch for the api:fetch handler. Wedge accounting lives
 * across calls in the returned closure: only runs in which EVERY attempt
 * failed with the generic ERR_FAILED code count toward the threshold; any
 * success or any differently-coded failure resets the counter. The hook fires
 * once per wedge episode once accepted (returning anything other than `false`);
 * if skipped by host cooldown (`false`), subsequent wedged runs re-trigger it
 * until accepted, while a sustained wedge after an accepted pass is NOT
 * re-healed by this layer to avoid thrashing.
 */
export function createApiFetchTransportRetry(
  fetchImpl: ApiFetchLike,
  options: ApiFetchTransportRetryOptions = {}
): ApiFetchLike {
  const delaysMs = options.delaysMs ?? API_FETCH_TRANSPORT_RETRY_DELAYS_MS;
  const wedgeThreshold = options.wedgeThreshold ?? API_FETCH_WEDGE_THRESHOLD;
  const maxAttempts = delaysMs.length + 1;
  let consecutiveWedgeRuns = 0;
  let healTriggeredForEpisode = false;

  return async (url, init) => {
    const retryEligible = isTransportRetryEligibleRequest(init?.method, init?.body, init?.retryTransport === true);
    let allFailuresWereGenericWedge = true;

    for (let attempt = 0; ; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt - 1]));
      }
      let response: Response;
      try {
        response = await fetchImpl(url, init);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!GENERIC_TRANSPORT_FAILURE_RE.test(message)) {
          allFailuresWereGenericWedge = false;
        }
        const transient = isTransientTransportFailure(message);
        if (attempt >= maxAttempts - 1 || !transient || !retryEligible) {
          if (allFailuresWereGenericWedge && GENERIC_TRANSPORT_FAILURE_RE.test(message)) {
            consecutiveWedgeRuns += 1;
            if (
              consecutiveWedgeRuns >= wedgeThreshold
              && !healTriggeredForEpisode
              && options.onWedgeSuspected
            ) {
              const accepted = options.onWedgeSuspected({
                consecutiveRuns: consecutiveWedgeRuns,
                url,
                lastError: message,
              });
              if (accepted !== false) {
                healTriggeredForEpisode = true;
              }
            }
          } else {
            consecutiveWedgeRuns = 0;
            healTriggeredForEpisode = false;
          }
          throw error;
        }
        console.warn(
          `[api:fetch] transient transport error on attempt ${attempt + 1}/${maxAttempts}; retrying in ${delaysMs[attempt]}ms:`,
          message
        );
        continue;
      }
      consecutiveWedgeRuns = 0;
      healTriggeredForEpisode = false;
      return response;
    }
  };
}
