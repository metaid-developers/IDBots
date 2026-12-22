import test from 'node:test';
import assert from 'node:assert/strict';

const {
  GatewayJsonError,
  fetchGatewayJson,
  normalizeGatewayErrorForUser,
  parseRetryAfterMs,
} = await import('../dist-electron/main/libs/metaletGateway.js');
const {
  fetchMvcUtxosResilient,
} = await import('../dist-electron/main/libs/mvcUtxoProvider.js');
const {
  fetchJsonWithRetryForTests,
} = await import('../dist-electron/main/libs/createPinWorker.js');
const {
  buildMetaFileUploadAgentTools,
} = await import('../dist-electron/main/libs/metaFileUploadAgentTools.js');
const {
  buildPostBuzzAgentTools,
} = await import('../dist-electron/main/libs/postBuzzAgentTools.js');

const ADDRESS = '1K9eUW4vED3qfWmr4Fcre64sU7D38QM1tX';
const TXID = 'a'.repeat(64);
const HTML_PAGE = '<!DOCTYPE html><html><head><title>请稍候…</title></head><body>gateway challenge</body></html>';
const RAW_PARSE_ERROR = 'Unexpected token \'<\', "<!DOCTYPE "... is not valid JSON';

function response(body, options = {}) {
  const status = options.status ?? 200;
  const headers = {
    'content-type': options.contentType ?? 'application/json; charset=utf-8',
    ...(options.headers ?? {}),
  };
  return new Response(body, { status, headers });
}

function htmlResponse(status = 200, headers = {}) {
  return response(HTML_PAGE, { status, contentType: 'text/html; charset=utf-8', headers });
}

function jsonResponse(value, status = 200, headers = {}) {
  return response(JSON.stringify(value), { status, headers });
}

function headerValue(headers, name) {
  if (!headers) return '';
  const wanted = name.toLowerCase();
  if (typeof headers.get === 'function') return headers.get(name) || '';
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return String(value);
  }
  return '';
}

test('fetchGatewayJson converts an HTML gateway page into a readable retryable error', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return htmlResponse(200, { server: 'ESA' });
  };

  await assert.rejects(
    fetchGatewayJson({
      provider: 'Metalet',
      url: 'https://www.metalet.space/wallet-api/v4/mvc/address/utxo-list?address=1test&net=livenet',
      fetchImpl,
      attempts: 3,
      retryDelaysMs: [0, 0],
      sleep: async () => {},
    }),
    (error) => {
      assert.ok(error instanceof GatewayJsonError);
      assert.equal(error.code, 'GATEWAY_HTML_RESPONSE');
      assert.equal(error.status, 200);
      assert.equal(error.contentType, 'text/html; charset=utf-8');
      assert.equal(error.retryable, true);
      assert.equal(error.attempts, 3);
      assert.match(error.message, /Metalet gateway returned an HTML page instead of JSON/);
      assert.match(error.message, /HTTP 200, text\/html/);
      assert.match(error.message, /www\.metalet\.space\/wallet-api\/v4\/mvc\/address\/utxo-list/);
      assert.match(error.message, /gateway\/WAF verification page or a local proxy\/security-software block page/);
      assert.doesNotMatch(error.message, /Unexpected token/);
      assert.match(error.bodyPreview, /<!DOCTYPE html>/);
      return true;
    },
  );

  assert.equal(calls.length, 3);
  assert.match(headerValue(calls[0].init.headers, 'User-Agent'), /^IDBots\//);
  assert.equal(headerValue(calls[0].init.headers, 'Accept'), 'application/json');
});

test('fetchGatewayJson retries a transient HTML challenge and then succeeds', async () => {
  let attempts = 0;
  const sleeps = [];
  const result = await fetchGatewayJson({
    provider: 'Metalet',
    url: 'https://www.metalet.space/wallet-api/v4/mvc/address/utxo-list?address=1test&net=livenet',
    fetchImpl: async () => {
      attempts += 1;
      if (attempts <= 2) return htmlResponse(200);
      return jsonResponse({ code: 0, data: { list: [] } });
    },
    attempts: 3,
    retryDelaysMs: [11, 22],
    sleep: async (ms) => { sleeps.push(ms); },
  });

  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [11, 22]);
  assert.deepEqual(result, { code: 0, data: { list: [] } });
});

test('fetchGatewayJson honors bounded Retry-After on throttled HTML responses', async () => {
  const sleeps = [];
  const result = await fetchGatewayJson({
    provider: 'Metalet',
    url: 'https://www.metalet.space/wallet-api/v4/mvc/address/utxo-list?address=1test&net=livenet',
    fetchImpl: async () => {
      if (sleeps.length === 0) {
        return htmlResponse(429, { 'retry-after': '2' });
      }
      return jsonResponse({ code: 0, data: { list: [] } });
    },
    attempts: 2,
    retryDelaysMs: [500],
    sleep: async (ms) => { sleeps.push(ms); },
  });

  assert.deepEqual(sleeps, [2000]);
  assert.deepEqual(result, { code: 0, data: { list: [] } });
  assert.equal(parseRetryAfterMs('999'), 5000);
});

test('fetchGatewayJson preserves json()-only fetch stubs used by older tests', async () => {
  const result = await fetchGatewayJson({
    provider: 'Metalet',
    url: 'https://example.invalid/utxo',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ code: 0, data: { list: [] } }),
    }),
  });
  assert.deepEqual(result, { code: 0, data: { list: [] } });
});

test('normalizeGatewayErrorForUser replaces raw HTML JSON parse errors with an actionable message', () => {
  const message = normalizeGatewayErrorForUser(new SyntaxError(RAW_PARSE_ERROR));
  assert.match(message, /HTML page instead of JSON/);
  assert.doesNotMatch(message, /Unexpected token/);

  const existing = new GatewayJsonError({
    code: 'GATEWAY_HTML_RESPONSE',
    provider: 'Metalet',
    url: 'https://www.metalet.space/wallet-api/v4/mvc/address/utxo-list',
    message: 'Metalet gateway returned an HTML page instead of JSON.',
  });
  assert.equal(normalizeGatewayErrorForUser(existing), 'Metalet gateway returned an HTML page instead of JSON.');
});

test('fetchMvcUtxosResilient falls back to open-api-mvc when Metalet returns HTML', async () => {
  const calls = [];
  const fallbacks = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (String(url).includes('metalet.space')) return htmlResponse(200, { server: 'ESA' });
    if (String(url).includes('open-api-mvc/address/')) {
      if (String(url).includes('flag=next')) return jsonResponse([]);
      return jsonResponse([
        { txid: TXID.toUpperCase(), outIndex: 1, value: 12345, height: 10, flag: 'next' },
        { txid: 'not-a-txid', outIndex: 0, value: 999, height: 1, flag: 'next' },
      ]);
    }
    throw new Error('unexpected URL ' + url);
  };

  const utxos = await fetchMvcUtxosResilient({
    address: ADDRESS,
    attempts: 1,
    sleep: async () => {},
    fetchImpl,
    onFallback: (info) => fallbacks.push(info),
  });

  assert.deepEqual(utxos, [{
    txId: TXID,
    outputIndex: 1,
    satoshis: 12345,
    address: ADDRESS,
    height: 10,
    flag: 'next',
  }]);
  assert.equal(calls.length, 3);
  assert.match(calls[0].url, /metalet\.space\/wallet-api\/v4\/mvc\/address\/utxo-list/);
  assert.match(calls[1].url, new RegExp('open-api-mvc/address/' + ADDRESS + '/utxo$'));
  assert.match(calls[2].url, /open-api-mvc\/address\/.*\/utxo\?flag=next$/);
  assert.match(headerValue(calls[0].init.headers, 'User-Agent'), /^IDBots\//);
  assert.match(headerValue(calls[1].init.headers, 'User-Agent'), /^IDBots\//);
  assert.equal(fallbacks.length, 1);
  assert.match(fallbacks[0].message, /HTML page instead of JSON/);
  assert.doesNotMatch(fallbacks[0].message, /Unexpected token/);
});

test('fetchMvcUtxosResilient paginates the open-api-mvc fallback with the flag cursor and deduplicates outpoints', async () => {
  const openUrls = [];
  const fetchImpl = async (url) => {
    if (String(url).includes('metalet.space')) return htmlResponse(200, { server: 'ESA' });
    openUrls.push(String(url));
    if (String(url).includes('flag=page-2')) {
      return jsonResponse([
        { txid: TXID, outIndex: 0, value: 5000, height: 3, flag: 'page-2' },
        { txid: TXID, outIndex: 1, value: 7000, height: 3, flag: 'page-2' },
      ]);
    }
    return jsonResponse([
      { txid: TXID, outIndex: 0, value: 5000, height: 3, flag: 'page-2' },
    ]);
  };
  const utxos = await fetchMvcUtxosResilient({
    address: ADDRESS,
    attempts: 1,
    sleep: async () => {},
    fetchImpl,
    onFallback: () => {},
  });
  assert.equal(openUrls.length, 2, 'fallback follows the flag cursor until the page repeats');
  assert.match(openUrls[0], /\/utxo$/);
  assert.match(openUrls[1], /\/utxo\?flag=page-2$/);
  assert.equal(utxos.length, 2, 'duplicate outpoint from the repeated cursor page is deduplicated');
  assert.deepEqual(utxos.map((u) => u.outputIndex).sort(), [0, 1]);
});

test('fetchMvcUtxosResilient reports both providers clearly when Metalet and open-api-mvc return HTML', async () => {
  const fallbacks = [];
  const fetchImpl = async (url) => {
    if (String(url).includes('metalet.space')) return htmlResponse(200, { server: 'ESA' });
    return htmlResponse(502, { server: 'ESA' });
  };

  await assert.rejects(
    fetchMvcUtxosResilient({
      address: ADDRESS,
      attempts: 1,
      sleep: async () => {},
      fetchImpl,
      onFallback: (info) => fallbacks.push(info),
    }),
    (error) => {
      assert.equal(error.code, 'MVC_UTXO_UNAVAILABLE');
      assert.equal(error.retryable, true);
      assert.equal(error.htmlGateway, true);
      assert.match(error.message, /MVC UTXO lookup failed on both providers/);
      assert.match(error.message, /Metalet: Metalet gateway returned an HTML page instead of JSON/);
      assert.match(error.message, /open-api-mvc: open-api-mvc gateway returned an HTML page instead of JSON/);
      assert.doesNotMatch(error.message, /Unexpected token/);
      return true;
    },
  );
  assert.equal(fallbacks.length, 1);
});

test('fetchMvcUtxosResilient paginates Metalet and does not call the fallback on a valid (even empty) response', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    assert.match(String(url), /metalet\.space/);
    if (String(url).includes('flag=page-2')) {
      return jsonResponse({ code: 0, data: { list: [] } });
    }
    return jsonResponse({
      code: 0,
      data: {
        list: [
          { txid: TXID, outIndex: 0, value: 5000, height: 3, flag: 'page-2' },
        ],
      },
    });
  };

  const utxos = await fetchMvcUtxosResilient({
    address: ADDRESS,
    attempts: 1,
    sleep: async () => {},
    fetchImpl,
    onFallback: () => { throw new Error('fallback should not run'); },
  });

  assert.equal(calls.length, 2);
  assert.match(calls[0], /address/);
  assert.match(calls[1], /flag=page-2/);
  assert.equal(utxos.length, 1);
  assert.equal(utxos[0].txId, TXID);
  assert.equal(utxos[0].satoshis, 5000);
});

test('createPinWorker fetchJsonWithRetry surfaces the readable HTML gateway error', async () => {
  const originalWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    await assert.rejects(
      fetchJsonWithRetryForTests('https://www.metalet.space/wallet-api/v4/mvc/address/utxo-list?address=1test', {
        attempts: 2,
        delayMs: 0,
        fetchImpl: async () => htmlResponse(200, { server: 'ESA' }),
      }),
      (error) => {
        assert.match(error.message, /Metalet gateway returned an HTML page instead of JSON/);
        assert.doesNotMatch(error.message, /Unexpected token/);
        return true;
      },
    );
  } finally {
    process.stderr.write = originalWrite;
  }
});

test('upload_file and post_buzz tool errors hide legacy raw HTML JSON parse errors', async () => {
  let uploadHandler;
  buildMetaFileUploadAgentTools({
    tool: (_name, _description, _schema, handler) => {
      uploadHandler = handler;
      return { name: 'upload_file' };
    },
    upload: async () => { throw new SyntaxError(RAW_PARSE_ERROR); },
    sessionId: 'session-1',
    resolveMetabotId: () => 1,
  });
  const uploadResult = await uploadHandler({ file_path: '/abs/light.jpg' });
  assert.equal(uploadResult.isError, true);
  assert.match(uploadResult.content[0].text, /File upload failed: A network gateway returned an HTML page instead of JSON/);
  assert.doesNotMatch(uploadResult.content[0].text, /Unexpected token/);

  let postHandler;
  buildPostBuzzAgentTools({
    tool: (_name, _description, _schema, handler) => {
      postHandler = handler;
      return { name: 'post_buzz' };
    },
    createPin: async () => { throw new SyntaxError(RAW_PARSE_ERROR); },
    uploadFile: async () => ({}),
    sessionId: 'session-1',
    resolveMetabotId: () => 1,
  });
  const postResult = await postHandler({ content: 'hello' });
  assert.equal(postResult.isError, true);
  assert.match(postResult.content[0].text, /Buzz post failed: A network gateway returned an HTML page instead of JSON/);
  assert.doesNotMatch(postResult.content[0].text, /Unexpected token/);
});
