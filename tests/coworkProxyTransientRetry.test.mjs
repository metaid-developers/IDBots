/**
 * Runtime tests for the cowork OpenAI-compat proxy's transient upstream retry.
 *
 * The proxy's only upstream transport is Electron's `session.defaultSession.fetch`
 * (Chromium network stack). Before 2026-09-20 any single transport exception —
 * `net::ERR_CONNECTION_CLOSED` from a server/LB dropping a keep-alive socket
 * mid-request, a network flap, a relay teardown — was wrapped straight into a
 * 502 and killed the caller's whole attempt (three nightly dream runs died on
 * one zhipu gateway flap). sendUpstreamRequestWithTransientRetry now retries
 * transient network errors and 502/503/504 gateway statuses a bounded number
 * of times on a fresh connection. Requires `pnpm run compile:electron`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

let proxy;
try {
  proxy = await import('../dist-electron/main/libs/coworkOpenAICompatProxy.js');
} catch {
  proxy = await import('../dist-electron/main/libs/coworkOpenAICompatProxy.js');
}

const { isTransientUpstreamNetworkError, sendUpstreamRequestWithTransientRetry } = proxy;

const TARGET_URL = 'https://upstream.example.com/v1/messages';

function makeResponse(status) {
  return new Response(status === 200 ? '{"ok":true}' : '{"error":"boom"}', { status });
}

test('isTransientUpstreamNetworkError matches Chromium net error codes', () => {
  assert.equal(isTransientUpstreamNetworkError('net::ERR_CONNECTION_CLOSED'), true);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_CONNECTION_RESET'), true);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_EMPTY_RESPONSE'), true);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_TIMED_OUT'), true);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_NETWORK_CHANGED'), true);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_NAME_NOT_RESOLVED'), true);
  assert.equal(isTransientUpstreamNetworkError('fetch failed'), false);
  assert.equal(isTransientUpstreamNetworkError('LLM request failed: 429 free_quota_exhausted'), false);
  assert.equal(isTransientUpstreamNetworkError(''), false);
});

test('isTransientUpstreamNetworkError matches relay/proxy TLS and protocol-session flap codes', () => {
  // The 2026-09-28 nightly dream failure: one TLS handshake jitter through the
  // system proxy surfaced as ERR_SSL_PROTOCOL_ERROR, matched nothing, and
  // failed a 45-minute run at its last fragment. These codes are one-dead-
  // connection events a fresh socket usually clears.
  assert.equal(isTransientUpstreamNetworkError('net::ERR_SSL_PROTOCOL_ERROR'), true);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH'), true);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_CONNECTION_ABORTED'), true);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_CONNECTION_FAILED'), true);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_NETWORK_IO_SUSPENDED'), true);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_QUIC_PROTOCOL_ERROR'), true);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_QUIC_HANDSHAKE_FAILED'), true);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_HTTP2_PROTOCOL_ERROR'), true);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_HTTP2_PING_FAILED'), true);
});

test('isTransientUpstreamNetworkError matches the generic net::ERR_FAILED code', () => {
  // The 2026-12-14 live diagnosis: one long-running app instance's
  // session.defaultSession.fetch transport wedged and produced ONLY
  // `net::ERR_FAILED` — instant (1-2ms), deterministic, across every
  // upstream. It matched nothing, so every proxy-routed LLM call died as a
  // raw 502 with zero retries (334 upstream-transport-error events on
  // 2026-12-14 alone). ERR_FAILED is Chromium's generic catch-all for
  // "transport failed without a specific code", so it belongs with the
  // other fresh-connection retryables; programmatic aborts never carry it
  // (they surface as ERR_ABORTED/AbortError).
  assert.equal(isTransientUpstreamNetworkError('net::ERR_FAILED'), true);
  // The exact production failure shape wrapped into the 502 body.
  assert.equal(
    isTransientUpstreamNetworkError('502 {"type":"error","error":{"type":"api_error","message":"net::ERR_FAILED"}}'),
    true
  );
  // Neighboring codes must not be swallowed by the ERR_FAILED alternative.
  assert.equal(isTransientUpstreamNetworkError('net::ERR_ABORTED'), false);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_CERT_AUTHORITY_INVALID'), false);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_INVALID_URL'), false);
});

test('programmatic aborts and deterministic certificate errors are never transient', () => {
  // ERR_ABORTED is our own caller-disconnect propagation aborting the upstream
  // fetch — retrying it would fight the caller's cancellation.
  assert.equal(isTransientUpstreamNetworkError('net::ERR_ABORTED'), false);
  assert.equal(isTransientUpstreamNetworkError('AbortError: This operation was aborted'), false);
  // Certificate validity errors reproduce on every fresh connection.
  assert.equal(isTransientUpstreamNetworkError('net::ERR_CERT_AUTHORITY_INVALID'), false);
  assert.equal(isTransientUpstreamNetworkError('net::ERR_CERT_DATE_INVALID'), false);
});

test('an SSL protocol flap is retried and the retry answer is returned', async () => {
  let sends = 0;
  const response = await sendUpstreamRequestWithTransientRetry(
    async () => {
      sends += 1;
      if (sends === 1) {
        throw new Error('net::ERR_SSL_PROTOCOL_ERROR');
      }
      return makeResponse(200);
    },
    { model: 'm' },
    TARGET_URL
  );
  assert.equal(sends, 2);
  assert.equal(response.status, 200);
});

test('a transient network error is retried and the retry answer is returned', async () => {
  let sends = 0;
  const response = await sendUpstreamRequestWithTransientRetry(
    async () => {
      sends += 1;
      if (sends === 1) {
        throw new Error('net::ERR_CONNECTION_CLOSED');
      }
      return makeResponse(200);
    },
    { model: 'm' },
    TARGET_URL
  );
  assert.equal(sends, 2);
  assert.equal(response.status, 200);
});

test('a generic net::ERR_FAILED wedge is retried and the retry answer is returned', async () => {
  // Mirrors the 2026-12-14 wedge: the first send dies instantly with the
  // generic Chromium code; the fresh-connection retry must absorb it instead
  // of surfacing the raw 502 to the caller.
  let sends = 0;
  const response = await sendUpstreamRequestWithTransientRetry(
    async () => {
      sends += 1;
      if (sends === 1) {
        throw new Error('net::ERR_FAILED');
      }
      return makeResponse(200);
    },
    { model: 'm' },
    TARGET_URL
  );
  assert.equal(sends, 2);
  assert.equal(response.status, 200);
});

test('two transient network errors still recover on the third attempt', async () => {
  let sends = 0;
  const response = await sendUpstreamRequestWithTransientRetry(
    async () => {
      sends += 1;
      if (sends <= 2) {
        throw new Error(sends === 1 ? 'net::ERR_CONNECTION_CLOSED' : 'net::ERR_CONNECTION_RESET');
      }
      return makeResponse(200);
    },
    { model: 'm' },
    TARGET_URL
  );
  assert.equal(sends, 3);
  assert.equal(response.status, 200);
});

test('a persistent transient error exhausts the retries and throws the last error', async () => {
  let sends = 0;
  await assert.rejects(
    sendUpstreamRequestWithTransientRetry(
      async () => {
        sends += 1;
        throw new Error('net::ERR_CONNECTION_CLOSED');
      },
      { model: 'm' },
      TARGET_URL
    ),
    /net::ERR_CONNECTION_CLOSED/
  );
  assert.equal(sends, 3);
});

test('non-transient errors surface immediately without retry', async () => {
  let sends = 0;
  await assert.rejects(
    sendUpstreamRequestWithTransientRetry(
      async () => {
        sends += 1;
        throw new Error('some permanent failure');
      },
      { model: 'm' },
      TARGET_URL
    ),
    /some permanent failure/
  );
  assert.equal(sends, 1);
});

test('a 502/503 gateway status is retried on a fresh connection', async () => {
  let sends = 0;
  const response = await sendUpstreamRequestWithTransientRetry(
    async () => {
      sends += 1;
      return makeResponse(sends <= 2 ? 503 : 200);
    },
    { model: 'm' },
    TARGET_URL
  );
  assert.equal(sends, 3);
  assert.equal(response.status, 200);
});

test('a 502 gateway status that persists surfaces the last response', async () => {
  let sends = 0;
  const response = await sendUpstreamRequestWithTransientRetry(
    async () => {
      sends += 1;
      return makeResponse(502);
    },
    { model: 'm' },
    TARGET_URL
  );
  assert.equal(sends, 3);
  assert.equal(response.status, 502);
});

test('a 408 upstream request-timeout status is retried on a fresh connection', async () => {
  // 2026-11-26 → 12-10 journal deaths (12 turns / 24 entries): the gateway
  // answered HTTP 408 with no body — it timed out reading OUR request, which
  // RFC 9110 §15.5.9 explicitly allows replaying as-is on a fresh connection
  // (the body is rebuilt per attempt, so every retry is a replayable POST).
  // Same transient gateway class as the 502/503/504 statuses above.
  let sends = 0;
  const response = await sendUpstreamRequestWithTransientRetry(
    async () => {
      sends += 1;
      return makeResponse(sends === 1 ? 408 : 200);
    },
    { model: 'm' },
    TARGET_URL
  );
  assert.equal(sends, 2, 'the 408 must be retried once on a fresh connection');
  assert.equal(response.status, 200);
});

test('a 408 status that persists surfaces the last response', async () => {
  let sends = 0;
  const response = await sendUpstreamRequestWithTransientRetry(
    async () => {
      sends += 1;
      return makeResponse(408);
    },
    { model: 'm' },
    TARGET_URL
  );
  assert.equal(sends, 3, 'a persistent 408 exhausts the bounded retries (3 attempts)');
  assert.equal(response.status, 408);
});

test('429 and other non-retryable statuses pass through untouched on the first attempt', async () => {
  for (const status of [429, 401, 400, 500]) {
    let sends = 0;
    const response = await sendUpstreamRequestWithTransientRetry(
      async () => {
        sends += 1;
        return makeResponse(status);
      },
      { model: 'm' },
      TARGET_URL
    );
    assert.equal(sends, 1, `status ${status} must not be retried`);
    assert.equal(response.status, status);
  }
});

test('every retry re-sends the payload to the same target URL', async () => {
  const seen = [];
  await sendUpstreamRequestWithTransientRetry(
    async (payload, targetURL) => {
      seen.push({ payload, targetURL });
      if (seen.length < 3) {
        throw new Error('net::ERR_CONNECTION_CLOSED');
      }
      return makeResponse(200);
    },
    { model: 'replay-me' },
    TARGET_URL
  );
  assert.equal(seen.length, 3);
  for (const send of seen) {
    assert.deepEqual(send.payload, { model: 'replay-me' });
    assert.equal(send.targetURL, TARGET_URL);
  }
});
