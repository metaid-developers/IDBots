/**
 * Runtime tests for the api:fetch transport-retry wrapper
 * (src/main/libs/sessionFetchTransportRetry.ts).
 *
 * The settings page's provider test-connection probe reaches the network through
 * the api:fetch IPC handler (preload.ts invoke) → session.defaultSession.fetch,
 * never through coworkOpenAICompatProxy — so PR #201's ERR_FAILED retry
 * whitelist in the proxy's upstream sender does not cover it. This wrapper
 * reuses the proxy's shared transient table, adds the generic net::ERR_FAILED
 * code at this layer, drives a bounded 1s/2s/4s ladder, and feeds the wedge
 * accounting that triggers the session self-heal pass wired in main.ts.
 * Requires `pnpm run compile:electron` (import path is the compiled
 * dist-electron output, same convention as tests/coworkProxyTransientRetry
 * on the PR #201 branch).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const {
  createApiFetchTransportRetry,
  isTransientTransportFailure,
  isTransportRetryEligibleRequest,
  API_FETCH_TRANSPORT_RETRY_DELAYS_MS,
  API_FETCH_WEDGE_THRESHOLD,
} = await import('../dist-electron/main/libs/sessionFetchTransportRetry.js');

const PROBE_URL = 'https://api.deepseek.com/v1/models';

function errFailed() {
  return new Error('net::ERR_FAILED');
}

function makeResponse(status) {
  return new Response('{"ok":true}', { status });
}

function scriptedFetch(script) {
  let calls = 0;
  const seen = [];
  const impl = async (url, init) => {
    calls += 1;
    seen.push({ url, init });
    const step = script[Math.min(calls - 1, script.length - 1)];
    if (step instanceof Error) {
      throw step;
    }
    return step;
  };
  return {
    impl,
    calls: () => calls,
    seen: () => seen,
  };
}

function queuedFetch(steps) {
  let calls = 0;
  const impl = async (url, init) => {
    calls += 1;
    const step = steps[Math.min(calls - 1, steps.length - 1)];
    if (step instanceof Error) {
      throw step;
    }
    return step;
  };
  return {
    impl,
    calls: () => calls,
  };
}

test('retries the generic net::ERR_FAILED transport failure and succeeds on a later attempt', async () => {
  const f = scriptedFetch([errFailed(), errFailed(), errFailed(), makeResponse(200)]);
  const retry = createApiFetchTransportRetry(f.impl, { delaysMs: [1, 1, 1] });
  const response = await retry(PROBE_URL, { method: 'GET' });
  assert.equal(f.calls(), 4, 'initial attempt + 3 retries');
  assert.equal(response.status, 200);
  // Every retry replays the exact same request args (body is a rebuildable string or none).
  assert.deepEqual(f.seen()[1].init, f.seen()[0].init);
  assert.deepEqual(f.seen()[3].init, f.seen()[0].init);
});

test('default backoff ladder is 3 retries of 1s/2s/4s and wedge threshold is 2', () => {
  assert.deepEqual([...API_FETCH_TRANSPORT_RETRY_DELAYS_MS], [1000, 2000, 4000]);
  assert.equal(API_FETCH_WEDGE_THRESHOLD, 2);
});

test('non-transient ERR_ABORTED is not retried', async () => {
  const f = scriptedFetch([new Error('net::ERR_ABORTED')]);
  const retry = createApiFetchTransportRetry(f.impl, { delaysMs: [1, 1, 1] });
  await assert.rejects(retry(PROBE_URL, { method: 'GET' }), /net::ERR_ABORTED/);
  assert.equal(f.calls(), 1);
});

test('non-transport failures are not retried', async () => {
  const f = scriptedFetch([new Error('some permanent failure')]);
  const retry = createApiFetchTransportRetry(f.impl, { delaysMs: [1, 1, 1] });
  await assert.rejects(retry(PROBE_URL, { method: 'GET' }), /some permanent failure/);
  assert.equal(f.calls(), 1);
});

test('HTTP error statuses pass through without transport retry (401)', async () => {
  const f = scriptedFetch([makeResponse(401)]);
  const retry = createApiFetchTransportRetry(f.impl, { delaysMs: [1, 1, 1] });
  const response = await retry(PROBE_URL, { method: 'GET' });
  assert.equal(response.status, 401);
  assert.equal(f.calls(), 1);
});

test('reuses the shared transient table: ERR_CONNECTION_CLOSED is retried', async () => {
  const f = scriptedFetch([new Error('net::ERR_CONNECTION_CLOSED'), makeResponse(200)]);
  const retry = createApiFetchTransportRetry(f.impl, { delaysMs: [1] });
  const response = await retry(PROBE_URL, { method: 'GET' });
  assert.equal(f.calls(), 2);
  assert.equal(response.status, 200);
});

test('non-rebuildable bodies are never retried even on ERR_FAILED', async () => {
  const f = scriptedFetch([errFailed()]);
  const retry = createApiFetchTransportRetry(f.impl, { delaysMs: [1, 1, 1] });
  await assert.rejects(retry(PROBE_URL, { method: 'POST', body: { unrebuildable: true } }), /net::ERR_FAILED/);
  assert.equal(f.calls(), 1, 'a body the caller cannot rebuild byte-for-byte is not replayed');
});

test('eligibility: idempotent methods always; non-idempotent only with explicit opt-in', () => {
  assert.equal(isTransportRetryEligibleRequest('GET', undefined), true);
  assert.equal(isTransportRetryEligibleRequest('HEAD', undefined), true);
  assert.equal(isTransportRetryEligibleRequest('OPTIONS', undefined), true);
  assert.equal(isTransportRetryEligibleRequest(undefined, undefined), true);
  // 2026-12-16 review: a side-effectful renderer POST must NOT be silently
  // replayed on a transport error — non-idempotent methods require the
  // explicit retryTransport opt-in, and even then only with a rebuildable
  // string body.
  assert.equal(isTransportRetryEligibleRequest('POST', '{"model":"deepseek-chat","max_tokens":1}'), false);
  assert.equal(isTransportRetryEligibleRequest('POST', undefined), false);
  assert.equal(isTransportRetryEligibleRequest('POST', '{"model":"deepseek-chat"}', true), true);
  assert.equal(isTransportRetryEligibleRequest('POST', undefined, true), true);
  assert.equal(isTransportRetryEligibleRequest('POST', { stream: true }, true), false);
  // The opt-in is the caller's explicit safety judgment: with it, any
  // rebuildable request rides the ladder; without it, nothing non-idempotent does.
  assert.equal(isTransportRetryEligibleRequest('DELETE', undefined, true), true);
  assert.equal(isTransportRetryEligibleRequest('DELETE', undefined), false);
});

test('a POST without the opt-in is never replayed, even on ERR_FAILED', async () => {
  const f = scriptedFetch([errFailed()]);
  const retry = createApiFetchTransportRetry(f.impl, { delaysMs: [1, 1, 1] });
  await assert.rejects(retry(PROBE_URL, { method: 'POST', body: '{"model":"m"}' }), /net::ERR_FAILED/);
  assert.equal(f.calls(), 1, 'no opt-in means no replay for non-idempotent methods');
});

test('an opted-in string-body POST (the Settings probe shape) retries and succeeds', async () => {
  const f = scriptedFetch([errFailed(), makeResponse(200)]);
  const retry = createApiFetchTransportRetry(f.impl, { delaysMs: [1, 1, 1] });
  const response = await retry(PROBE_URL, { method: 'POST', body: '{"model":"m"}', retryTransport: true });
  assert.equal(f.calls(), 2, 'the opted-in probe POST rides the ladder');
  assert.equal(response.status, 200);
});

test('isTransientTransportFailure covers the shared table plus ERR_FAILED', () => {
  assert.equal(isTransientTransportFailure('net::ERR_FAILED'), true);
  assert.equal(isTransientTransportFailure('net::ERR_CONNECTION_RESET'), true);
  assert.equal(isTransientTransportFailure('net::ERR_SSL_PROTOCOL_ERROR'), true);
  assert.equal(isTransientTransportFailure('net::ERR_NAME_NOT_RESOLVED'), true);
  assert.equal(isTransientTransportFailure('net::ERR_ABORTED'), false);
  assert.equal(isTransientTransportFailure('some permanent failure'), false);
});

test('two consecutive fully-ERR_FAILED wedge runs trigger the self-heal hook once', async () => {
  // Wedge accounting lives in ONE wrapper instance across calls — exactly how
  // main.ts wires it for the api:fetch handler — so these runs share a factory.
  const hooks = { suspected: [] };
  const f = queuedFetch([errFailed()]);
  const retry = createApiFetchTransportRetry(f.impl, {
    delaysMs: [1, 1, 1],
    wedgeThreshold: 2,
    onWedgeSuspected: (info) => hooks.suspected.push(info),
  });

  await assert.rejects(retry(PROBE_URL, { method: 'GET' }), /net::ERR_FAILED/);
  assert.equal(f.calls(), 4, 'a wedged run still exhausts the retry ladder');
  assert.equal(hooks.suspected.length, 0, 'the first wedged run alone does not fire');

  await assert.rejects(retry(PROBE_URL, { method: 'GET' }), /net::ERR_FAILED/);
  assert.equal(f.calls(), 8);
  assert.equal(hooks.suspected.length, 1, 'the second consecutive wedged run fires the hook');
  assert.equal(hooks.suspected[0].consecutiveRuns, 2);
  assert.equal(hooks.suspected[0].url, PROBE_URL);
  assert.match(hooks.suspected[0].lastError, /net::ERR_FAILED/);

  await assert.rejects(retry(PROBE_URL, { method: 'GET' }), /net::ERR_FAILED/);
  assert.equal(f.calls(), 12);
  assert.equal(hooks.suspected.length, 1, 'a sustained wedge does not re-fire the hook');
});

test('a success or a differently-coded failure resets wedge accounting', async () => {
  const hooks = { suspected: [] };
  const steps = [
    errFailed(), errFailed(), errFailed(), errFailed(), // run 1: wedged (counter 1)
    new Error('net::ERR_ABORTED'),                      // run 2: non-wedge failure (resets)
    errFailed(), errFailed(), errFailed(), errFailed(), // run 3: wedged (counter 1)
    makeResponse(200),                                  // run 4: success (resets)
    errFailed(), errFailed(), errFailed(), errFailed(), // run 5: wedged (counter 1)
    errFailed(), errFailed(), errFailed(), errFailed(), // run 6: wedged (counter 2 → fires)
  ];
  const f = queuedFetch(steps);
  const retry = createApiFetchTransportRetry(f.impl, {
    delaysMs: [1, 1, 1],
    wedgeThreshold: 2,
    onWedgeSuspected: (info) => hooks.suspected.push(info),
  });

  await assert.rejects(retry(PROBE_URL, { method: 'GET' }), /net::ERR_FAILED/);
  assert.equal(f.calls(), 4);
  await assert.rejects(retry(PROBE_URL, { method: 'GET' }), /net::ERR_ABORTED/);
  assert.equal(f.calls(), 5);
  await assert.rejects(retry(PROBE_URL, { method: 'GET' }), /net::ERR_FAILED/);
  assert.equal(f.calls(), 9);
  assert.equal(hooks.suspected.length, 0, 'the non-wedge failure reset the counter');

  await retry(PROBE_URL, { method: 'GET' });
  assert.equal(f.calls(), 10, 'a success passes straight through');

  await assert.rejects(retry(PROBE_URL, { method: 'GET' }), /net::ERR_FAILED/);
  assert.equal(f.calls(), 14);
  await assert.rejects(retry(PROBE_URL, { method: 'GET' }), /net::ERR_FAILED/);
  assert.equal(f.calls(), 18);
  assert.equal(hooks.suspected.length, 1, 'after a success, the next wedge pair fires again');
  assert.equal(hooks.suspected[0].consecutiveRuns, 2);
});

test('cooldown-rejected onWedgeSuspected retries on later wedged runs until accepted', async () => {
  const attempts = [];
  let allowHeal = false;
  const f = queuedFetch([errFailed()]);
  const retry = createApiFetchTransportRetry(f.impl, {
    delaysMs: [1],
    wedgeThreshold: 2,
    onWedgeSuspected: (info) => {
      attempts.push({ ...info, accepted: allowHeal });
      return allowHeal;
    },
  });

  // Run 1: below threshold.
  await assert.rejects(retry(PROBE_URL, { method: 'GET' }), /net::ERR_FAILED/);
  assert.equal(attempts.length, 0);

  // Run 2: threshold reached while host cooldown is active -> returns false.
  await assert.rejects(retry(PROBE_URL, { method: 'GET' }), /net::ERR_FAILED/);
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempts[0], {
    consecutiveRuns: 2,
    url: PROBE_URL,
    lastError: 'net::ERR_FAILED',
    accepted: false,
  });

  // Run 3: still in cooldown -> still fires with consecutiveRuns = 3.
  await assert.rejects(retry(PROBE_URL, { method: 'GET' }), /net::ERR_FAILED/);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].consecutiveRuns, 3);
  assert.equal(attempts[1].accepted, false);

  // Run 4: cooldown expired -> accepted!
  allowHeal = true;
  await assert.rejects(retry(PROBE_URL, { method: 'GET' }), /net::ERR_FAILED/);
  assert.equal(attempts.length, 3);
  assert.equal(attempts[2].consecutiveRuns, 4);
  assert.equal(attempts[2].accepted, true);

  // Run 5: once accepted, sustained wedge stops re-firing for this episode.
  await assert.rejects(retry(PROBE_URL, { method: 'GET' }), /net::ERR_FAILED/);
  assert.equal(attempts.length, 3);
});
