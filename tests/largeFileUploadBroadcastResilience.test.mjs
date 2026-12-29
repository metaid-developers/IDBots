import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mvc } = require('meta-contract');

const {
  DEFAULT_BROADCAST_MAX_TIMEOUT_MS,
  DEFAULT_BROADCAST_MIN_TIMEOUT_MS,
  DEFAULT_BROADCAST_RETRY_ATTEMPTS,
  DEFAULT_BROADCAST_RETRY_DELAYS_MS,
  GatewayJsonError,
  extractBroadcastDiagnostics,
  resolveBroadcastRetryConfig,
  resolveBroadcastTimeoutMs,
} = await import('../dist-electron/main/libs/metaletGateway.js');
const {
  broadcastTxForTests,
  computeMvcTxidFromRawTx,
  isTxnAlreadyKnownError,
} = await import('../dist-electron/main/libs/createPinWorker.js');
const {
  parseCreatePinWorkerResultForTests,
} = await import('../dist-electron/main/services/metaidCore.js');
const {
  buildMvcFileInscriptionDraft,
  uploadMvcSponsorDirectFile,
} = await import('../dist-electron/main/services/mvcSponsorUpload.js');
const {
  resolveSponsorRequestTimeoutMs,
} = await import('../dist-electron/main/services/mvcSponsorClient.js');
const {
  resetSponsorCircuitBreakerForTests,
} = await import('../dist-electron/main/services/mvcSponsorCircuitBreaker.js');
const {
  buildMetaFileUploadAgentTools,
  formatUploadResult,
} = await import('../dist-electron/main/libs/metaFileUploadAgentTools.js');
const {
  chainWriteFailureDetail,
} = await import('../dist-electron/main/libs/chainFeeAssistReceipt.js');
const {
  DEFAULT_CHUNK_THRESHOLD_BYTES,
  normalizeRpcUploadResult,
  selectUploadMode,
} = await import('../dist-electron/main/services/metaFileUploadShared.js');

const MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const WALLET_PATH = "m/44'/10001'/0'/0/0";
const MVC_ADDRESS = '1K9eUW4vED3qfWmr4Fcre64sU7D38QM1tX';
const TEST_TXID = '11'.repeat(32);
const COMMIT_TXID = 'cc'.repeat(32);
const WAV_SAMPLE_BYTES = 4_796_400; // 4.57 MiB WAV from incident report
const MIDI_SAMPLE_BYTES = 2_567;    // 2.5 KiB MIDI control sample

const pendingDirs = [];
afterEach(async () => {
  resetSponsorCircuitBreakerForTests();
  for (const dir of pendingDirs.splice(0)) {
    try {
      await fs.rm(dir, { recursive: true, force: true });
    } catch {
      /* best-effort Windows cleanup */
    }
  }
});

async function makeTempFile(fileName, contentBuffer) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'idbots-large-upload-test-'));
  pendingDirs.push(dir);
  const filePath = path.join(dir, fileName);
  await fs.writeFile(filePath, contentBuffer);
  return { dir, filePath };
}

function createSponsorFetchStub(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const text = String(url);
    calls.push({ url: text, init });
    for (const [suffix, responder] of routes) {
      if (text.includes(suffix)) {
        const result = typeof responder === 'function' ? await responder(init) : responder;
        if (result && typeof result === 'object' && typeof result.__httpStatus === 'number') {
          return {
            ok: false,
            status: result.__httpStatus,
            json: async () => result.__body ?? { code: result.__httpStatus, msg: `HTTP ${result.__httpStatus}` },
          };
        }
        const body = result && typeof result === 'object' && 'code' in result
          ? result
          : { code: 0, data: result };
        return {
          ok: true,
          status: 200,
          json: async () => body,
        };
      }
    }
    return { ok: false, status: 404, json: async () => ({ code: 404, msg: 'not found' }) };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function buildDummyRawTx() {
  const tx = new mvc.Transaction();
  tx.version = 10;
  return tx.toString();
}

test('R2: broadcast timeout scales adaptively >= 60s and honors env/explicit overrides', () => {
  assert.equal(DEFAULT_BROADCAST_MIN_TIMEOUT_MS, 60_000);
  assert.equal(DEFAULT_BROADCAST_MAX_TIMEOUT_MS, 240_000);
  assert.equal(DEFAULT_BROADCAST_RETRY_ATTEMPTS, 3);
  assert.deepEqual([...DEFAULT_BROADCAST_RETRY_DELAYS_MS], [1_500, 3_500]);

  const smallTimeout = resolveBroadcastTimeoutMs(512, { env: {} });
  assert.ok(smallTimeout >= 60_000, `small broadcast timeout must be >= 60s, got ${smallTimeout}`);

  // 4.57 MiB WAV serializes to ~9.59 MB JSON hex body.
  const wavBodyBytes = WAV_SAMPLE_BYTES * 2 + 640;
  const wavTimeout = resolveBroadcastTimeoutMs(wavBodyBytes, { env: {} });
  assert.ok(wavTimeout >= 170_000 && wavTimeout <= 240_000, `expected 170s-240s adaptive budget, got ${wavTimeout}`);

  // Environment override and explicit override both take effect.
  assert.equal(resolveBroadcastTimeoutMs(wavBodyBytes, { env: { IDBOTS_BROADCAST_TIMEOUT_MS: '90000' } }), 90_000);
  assert.equal(resolveBroadcastTimeoutMs(wavBodyBytes, { env: { IDBOTS_BROADCAST_TIMEOUT_MS: '90000' }, overrideTimeoutMs: 75_000 }), 75_000);

  // Retry configuration defaults to 3 attempts (1 initial + 2 retries) and honors env overrides.
  assert.deepEqual(resolveBroadcastRetryConfig({ env: {} }), {
    attempts: 3,
    retryDelaysMs: [1_500, 3_500],
  });
  assert.deepEqual(
    resolveBroadcastRetryConfig({
      env: { IDBOTS_BROADCAST_RETRY_ATTEMPTS: '4', IDBOTS_BROADCAST_RETRY_DELAYS_MS: '250,500,1000' },
    }),
    { attempts: 4, retryDelaysMs: [250, 500, 1000] },
  );
});

test('R2: shrinking broadcast timeout reproduces timeout after >=2 backoff retries; enlarging timeout succeeds', async () => {
  const rawTx = buildDummyRawTx();
  const expectedTxid = computeMvcTxidFromRawTx(rawTx);
  const originalWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    // Slow gateway taking 60ms to accept a large broadcast.
    const makeDelayedBroadcastFetch = () => {
      let calls = 0;
      const fn = async (_url, init) => {
        calls += 1;
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 60);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new DOMException('The operation was aborted', 'AbortError'));
          }, { once: true });
        });
        return new Response(JSON.stringify({ code: 0, data: expectedTxid }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };
      fn.getCalls = () => calls;
      return fn;
    };

    // 1. Shrinking timeout to 20ms reproduces timeout after 3 total attempts (2 backoff retries).
    const shortFetch = makeDelayedBroadcastFetch();
    const sleeps = [];
    await assert.rejects(
      broadcastTxForTests(rawTx, {
        fetchImpl: shortFetch,
        env: { IDBOTS_BROADCAST_TIMEOUT_MS: '20', IDBOTS_BROADCAST_RETRY_DELAYS_MS: '5,10' },
        sleep: async (ms) => { sleeps.push(ms); },
      }),
      (error) => {
        assert.ok(error instanceof GatewayJsonError);
        assert.equal(error.code, 'GATEWAY_NETWORK_ERROR');
        assert.equal(error.timedOut, true);
        assert.equal(error.attempts, 3);
        assert.equal(error.endpoint, 'www.metalet.space/wallet-api/v3/tx/broadcast');
        assert.ok(typeof error.elapsedMs === 'number' && error.elapsedMs >= 20);
        assert.match(error.message, /Metalet API request timed out after 20ms for www\.metalet\.space\/wallet-api\/v3\/tx\/broadcast/);
        return true;
      },
    );
    assert.equal(shortFetch.getCalls(), 3, 'must perform 1 initial + 2 backoff retries');
    assert.deepEqual(sleeps, [5, 10]);

    // 2. Enlarging timeout to 500ms succeeds on the first attempt.
    const longFetch = makeDelayedBroadcastFetch();
    const txid = await broadcastTxForTests(rawTx, {
      fetchImpl: longFetch,
      env: { IDBOTS_BROADCAST_TIMEOUT_MS: '500' },
      sleep: async () => {},
    });
    assert.equal(txid, expectedTxid);
    assert.equal(longFetch.getCalls(), 1);
  } finally {
    process.stderr.write = originalWrite;
  }
});

test('R2: broadcast retries transient timeout + HTTP 500 and treats ambiguous txn-already-known as idempotent success', async () => {
  const rawTx = buildDummyRawTx();
  const expectedTxid = computeMvcTxidFromRawTx(rawTx);
  const originalWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    // Transient timeout -> HTTP 500 -> HTTP 200 success on attempt 3.
    let attempt = 0;
    const sleeps = [];
    const txid = await broadcastTxForTests(rawTx, {
      timeoutMs: 25,
      attempts: 3,
      retryDelaysMs: [15, 35],
      sleep: async (ms) => { sleeps.push(ms); },
      fetchImpl: async (_url, init) => {
        attempt += 1;
        if (attempt === 1) {
          return await new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('aborted', 'AbortError'));
            }, { once: true });
          });
        }
        if (attempt === 2) {
          return new Response(JSON.stringify({ code: 500, message: 'internal server error' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ code: 0, data: expectedTxid }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    assert.equal(txid, expectedTxid);
    assert.equal(attempt, 3);
    assert.deepEqual(sleeps, [15, 35]);

    // Ambiguous timeout where mvcd accepted the tx -> retry returns "already in block chain" -> resolved as success!
    let idemAttempt = 0;
    const idemTxid = await broadcastTxForTests(rawTx, {
      timeoutMs: 25,
      attempts: 3,
      retryDelaysMs: [5, 10],
      sleep: async () => {},
      fetchImpl: async (_url, init) => {
        idemAttempt += 1;
        if (idemAttempt === 1) {
          return await new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('aborted', 'AbortError'));
            }, { once: true });
          });
        }
        return new Response(JSON.stringify({ code: -27, message: '[-27] transaction already in block chain' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    assert.equal(idemTxid, expectedTxid);
    assert.equal(idemAttempt, 2);
    assert.equal(isTxnAlreadyKnownError('[-27] transaction already in block chain'), true);
    assert.equal(isTxnAlreadyKnownError('txn-already-in-mempool'), true);
    assert.equal(isTxnAlreadyKnownError('transaction already exists'), true);
  } finally {
    process.stderr.write = originalWrite;
  }
});

test('R1 + R4: 4.57 MiB WAV direct upload degrades from service_unavailable@pre to self-paid with full receipt annotation', async () => {
  const wavPayload = Buffer.alloc(WAV_SAMPLE_BYTES, 0x42);
  wavPayload.write('RIFF', 0, 'ascii');
  const expectedSha256 = crypto.createHash('sha256').update(wavPayload).digest('hex');
  const { filePath } = await makeTempFile('demo.wav', wavPayload);

  // Threshold invariant (§6): < 5 MiB stays on direct mode; >= 5 MiB switches to chunked.
  assert.equal(DEFAULT_CHUNK_THRESHOLD_BYTES, 5 * 1024 * 1024);
  assert.equal(selectUploadMode({ sizeBytes: WAV_SAMPLE_BYTES }), 'direct');
  assert.equal(selectUploadMode({ sizeBytes: 5 * 1024 * 1024 - 1 }), 'direct');
  assert.equal(selectUploadMode({ sizeBytes: 5 * 1024 * 1024 }), 'chunked');

  const sponsorFetch = createSponsorFetchStub([
    ['/v2/assist/gas/address/info', {
      exists: true,
      balance: 20_000_000,
      grantedAmount: 20_000_000,
      reservedAmount: 0,
      spentAmount: 0,
      availableAmount: 20_000_000,
      status: 'active',
    }],
    ['/v2/assist/gas/mvc/challenge', { challengeId: 'chal-wav-1', message: 'sign wav challenge' }],
    ['/v2/assist/gas/mvc/pre', { __httpStatus: 503, __body: { code: 503, msg: 'sponsor upstream overloaded' } }],
  ]);

  let broadcastPayloadBytes = 0;
  let selfPaidFeeAssist = null;
  const uploadResult = await uploadMvcSponsorDirectFile({
    filePath,
    fileName: 'demo.wav',
    contentType: 'audio/wav;binary',
    bytes: WAV_SAMPLE_BYTES,
    extension: '.wav',
    mnemonic: MNEMONIC,
    walletPath: WALLET_PATH,
    mvcAddress: MVC_ADDRESS,
    globalMetaId: 'idq1wavbot',
    baseUrl: 'https://sponsor.test',
    fetchImpl: sponsorFetch,
    fetchUtxos: async () => [
      { txId: TEST_TXID, outputIndex: 0, satoshis: 10_000_000, address: MVC_ADDRESS, height: 1 },
    ],
    selfPaidUpload: async (feeAssist) => {
      selfPaidFeeAssist = feeAssist;
      const draft = await buildMvcFileInscriptionDraft({
        mnemonic: MNEMONIC,
        walletPath: WALLET_PATH,
        mvcAddress: MVC_ADDRESS,
        request: {
          operation: 'create',
          path: '/file',
          encryption: '0',
          version: '1.0',
          contentType: 'audio/wav;binary',
          payload: wavPayload,
        },
        utxos: [{ txId: TEST_TXID, outputIndex: 0, satoshis: 10_000_000, address: MVC_ADDRESS, height: 1 }],
        feeRate: 1,
        deductMinerFeeFromChange: true,
      });
      const txid = await broadcastTxForTests(draft.unsignedTxHex, {
        fetchImpl: async (_url, init) => {
          broadcastPayloadBytes = Buffer.byteLength(String(init?.body ?? ''), 'utf8');
          return new Response(JSON.stringify({ code: 0, data: COMMIT_TXID }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      const normalized = normalizeRpcUploadResult({
        pinId: `${txid}i0`,
        fileName: 'demo.wav',
        size: WAV_SAMPLE_BYTES,
        contentType: 'audio/wav;binary',
        uploadMode: 'direct',
        network: 'mvc',
        txids: [txid],
        totalCost: 4_800_000,
        globalMetaId: 'idq1wavbot',
      });
      normalized.contentHash = expectedSha256;
      normalized.feeAssist = feeAssist;
      return normalized;
    },
  });

  assert.ok(broadcastPayloadBytes > WAV_SAMPLE_BYTES * 2, `expected > 9.5 MB JSON body, got ${broadcastPayloadBytes}`);
  assert.equal(uploadResult.pinId, `${COMMIT_TXID}i0`);
  assert.equal(uploadResult.metafileUri, `metafile://${COMMIT_TXID}i0.wav`);
  assert.equal(uploadResult.contentHash, expectedSha256);
  assert.equal(uploadResult.uploadMode, 'direct');
  assert.equal(selfPaidFeeAssist.reason, 'service_unavailable');
  assert.equal(selfPaidFeeAssist.stage, 'pre');
  assert.equal(selfPaidFeeAssist.sponsorEndpoint, 'sponsor.test/v2/assist/gas/mvc/pre');
  assert.equal(selfPaidFeeAssist.sponsorStatus, 503);
  assert.ok(typeof selfPaidFeeAssist.sponsorElapsedMs === 'number' && selfPaidFeeAssist.sponsorElapsedMs >= 0);

  const receipt = formatUploadResult(uploadResult);
  assert.match(receipt, /metafile URI: metafile:\/\/[0-9a-f]{64}i0\.wav/);
  assert.match(
    receipt,
    /WARN sponsor_fallback: true \(reason=service_unavailable stage=pre endpoint=sponsor\.test\/v2\/assist\/gas\/mvc\/pre status=503 elapsed_ms=\d+\)/,
  );
  assert.match(receipt, /sponsor: unavailable, fell back to the bot's own wallet \(reason: service_unavailable at pre\)/);
});

test('R4: unresponsive sponsor health probe fails fast in a single probe timeout and degrades to self-paid', async () => {
  const { filePath } = await makeTempFile('probe-test.bin', Buffer.from('probe-payload'));
  const prevProbeTimeout = process.env.IDBOTS_SPONSOR_PROBE_TIMEOUT_MS;
  process.env.IDBOTS_SPONSOR_PROBE_TIMEOUT_MS = '40';
  try {
    assert.equal(resolveSponsorRequestTimeoutMs('address_info'), 40);
    let probeCalls = 0;
    const hangingFetch = async (_url, init) => {
      probeCalls += 1;
      return await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
    };

    const startedAt = Date.now();
    let selfPaidFeeAssist = null;
    const result = await uploadMvcSponsorDirectFile({
      filePath,
      fileName: 'probe-test.bin',
      contentType: 'application/octet-stream;binary',
      bytes: 13,
      extension: '.bin',
      mnemonic: MNEMONIC,
      walletPath: WALLET_PATH,
      mvcAddress: MVC_ADDRESS,
      baseUrl: 'https://sponsor.test',
      fetchImpl: hangingFetch,
      selfPaidUpload: async (feeAssist) => {
        selfPaidFeeAssist = feeAssist;
        return { success: true, pinId: `${COMMIT_TXID}i0` };
      },
    });
    const elapsed = Date.now() - startedAt;

    assert.equal(result.pinId, `${COMMIT_TXID}i0`);
    assert.equal(probeCalls, 1, 'timed-out probe must fail fast without retrying 3x');
    assert.ok(elapsed < 1000, `probe degradation should be non-blocking, took ${elapsed}ms`);
    assert.equal(selfPaidFeeAssist.reason, 'service_unavailable');
    assert.equal(selfPaidFeeAssist.stage, 'address_info');
    assert.equal(selfPaidFeeAssist.sponsorEndpoint, 'sponsor.test/v2/assist/gas/address/info');
    assert.ok(typeof selfPaidFeeAssist.sponsorElapsedMs === 'number' && selfPaidFeeAssist.sponsorElapsedMs >= 30);
  } finally {
    if (prevProbeTimeout === undefined) delete process.env.IDBOTS_SPONSOR_PROBE_TIMEOUT_MS;
    else process.env.IDBOTS_SPONSOR_PROBE_TIMEOUT_MS = prevProbeTimeout;
  }
});

test('R3: 3-stage observability separates Sponsor, Fallback, and Broadcast diagnostics for timeout and HTTP 500', async () => {
  const { filePath } = await makeTempFile('fault-inject.wav', Buffer.alloc(1024, 0x11));

  const runInjectedUploadTool = async (workerFailurePayload) => {
    const sponsorFetch = createSponsorFetchStub([
      ['/v2/assist/gas/address/info', {
        exists: true,
        balance: 5000,
        grantedAmount: 5000,
        reservedAmount: 0,
        spentAmount: 0,
        availableAmount: 5000,
        status: 'active',
      }],
      ['/v2/assist/gas/mvc/challenge', { challengeId: 'chal-r3', message: 'sign r3' }],
      ['/v2/assist/gas/mvc/pre', { __httpStatus: 503, __body: { code: 503, msg: 'sponsor unavailable' } }],
    ]);

    let uploadHandler;
    buildMetaFileUploadAgentTools({
      tool: (_name, _desc, _schema, handler) => {
        uploadHandler = handler;
        return { name: 'upload_file' };
      },
      sessionId: 'sess-r3',
      resolveMetabotId: () => 5,
      upload: async () => uploadMvcSponsorDirectFile({
        filePath,
        fileName: 'fault-inject.wav',
        contentType: 'audio/wav;binary',
        bytes: 1024,
        extension: '.wav',
        mnemonic: MNEMONIC,
        walletPath: WALLET_PATH,
        mvcAddress: MVC_ADDRESS,
        baseUrl: 'https://sponsor.test',
        fetchImpl: sponsorFetch,
        fetchUtxos: async () => [
          { txId: TEST_TXID, outputIndex: 0, satoshis: 50_000, address: MVC_ADDRESS, height: 1 },
        ],
        selfPaidUpload: async () => {
          // Simulate subprocess worker boundary parsing through parseCreatePinWorkerResultForTests.
          parseCreatePinWorkerResultForTests({
            stdout: JSON.stringify(workerFailurePayload),
            stderr: '',
            exitCode: 1,
          });
          return {};
        },
      }),
    });

    return uploadHandler({ file_path: filePath });
  };

  // Scenario A: Sponsor 503 @ pre + Self-paid broadcast timeout.
  const timeoutResult = await runInjectedUploadTool({
    success: false,
    error: 'Metalet API request timed out after 171000ms for www.metalet.space/wallet-api/v3/tx/broadcast',
    broadcastDiagnostics: {
      endpoint: 'www.metalet.space/wallet-api/v3/tx/broadcast',
      elapsedMs: 171_042,
      attempts: 3,
      timedOut: true,
      code: 'GATEWAY_NETWORK_ERROR',
    },
  });
  assert.equal(timeoutResult.isError, true);
  const timeoutText = timeoutResult.content[0].text;
  assert.match(timeoutText, /sponsor=service_unavailable@pre/);
  assert.match(timeoutText, /sponsor_endpoint=sponsor\.test\/v2\/assist\/gas\/mvc\/pre/);
  assert.match(timeoutText, /sponsor_status=503/);
  assert.match(timeoutText, /sponsor_elapsed_ms=\d+/);
  assert.match(timeoutText, /fallback=self_paid/);
  assert.match(timeoutText, /broadcast_endpoint=www\.metalet\.space\/wallet-api\/v3\/tx\/broadcast/);
  assert.match(timeoutText, /broadcast_status=timeout/);
  assert.match(timeoutText, /broadcast_elapsed_ms=171042/);
  assert.match(timeoutText, /broadcast_attempts=3/);

  // Scenario B: Sponsor 503 @ pre + Self-paid broadcast HTTP 500.
  const http500Result = await runInjectedUploadTool({
    success: false,
    error: 'Metalet API request failed (HTTP 500) for www.metalet.space/wallet-api/v3/tx/broadcast: internal server error',
    broadcastDiagnostics: {
      endpoint: 'www.metalet.space/wallet-api/v3/tx/broadcast',
      status: 500,
      elapsedMs: 19_450,
      attempts: 3,
      code: 'GATEWAY_HTTP_ERROR',
    },
  });
  assert.equal(http500Result.isError, true);
  const http500Text = http500Result.content[0].text;
  assert.match(http500Text, /sponsor=service_unavailable@pre/);
  assert.match(http500Text, /sponsor_endpoint=sponsor\.test\/v2\/assist\/gas\/mvc\/pre/);
  assert.match(http500Text, /sponsor_status=503/);
  assert.match(http500Text, /fallback=self_paid/);
  assert.match(http500Text, /broadcast_endpoint=www\.metalet\.space\/wallet-api\/v3\/tx\/broadcast/);
  assert.match(http500Text, /broadcast_status=500/);
  assert.match(http500Text, /broadcast_elapsed_ms=19450/);
  assert.match(http500Text, /broadcast_attempts=3/);

  // Scenario C: Plain self-paid broadcast error (no feeAssist) still exposes broadcast telemetry.
  const plainGatewayErr = new GatewayJsonError({
    code: 'GATEWAY_HTTP_ERROR',
    provider: 'Metalet',
    url: 'https://www.metalet.space/wallet-api/v3/tx/broadcast',
    status: 500,
    elapsedMs: 320,
    attempts: 3,
    message: 'Metalet API request failed (HTTP 500) for www.metalet.space/wallet-api/v3/tx/broadcast: internal server error',
  });
  assert.deepEqual(extractBroadcastDiagnostics(plainGatewayErr), {
    endpoint: 'www.metalet.space/wallet-api/v3/tx/broadcast',
    status: 500,
    elapsedMs: 320,
    attempts: 3,
    code: 'GATEWAY_HTTP_ERROR',
  });
  assert.equal(
    chainWriteFailureDetail(plainGatewayErr),
    ' [broadcast: endpoint=www.metalet.space/wallet-api/v3/tx/broadcast; status=500; elapsed_ms=320; attempts=3]',
  );
});

test('R5: 2.5 KiB small file direct upload preserves sponsor-first priority and receipt shape', async () => {
  const midiPayload = Buffer.alloc(MIDI_SAMPLE_BYTES, 0x7f);
  const { filePath } = await makeTempFile('control.mid', midiPayload);
  const draft = await buildMvcFileInscriptionDraft({
    mnemonic: MNEMONIC,
    walletPath: WALLET_PATH,
    mvcAddress: MVC_ADDRESS,
    request: {
      operation: 'create',
      path: '/file',
      encryption: '0',
      version: '1.0',
      contentType: 'audio/midi;binary',
      payload: midiPayload,
    },
    utxos: [{ txId: TEST_TXID, outputIndex: 0, satoshis: 50_000, address: MVC_ADDRESS, height: 1 }],
    feeRate: 1,
    deductMinerFeeFromChange: false,
  });

  const healthySponsor = createSponsorFetchStub([
    ['/v2/assist/gas/address/info', {
      exists: true,
      balance: 5000,
      grantedAmount: 5000,
      reservedAmount: 0,
      spentAmount: 0,
      availableAmount: 5000,
      status: 'active',
    }],
    ['/v2/assist/gas/mvc/challenge', { challengeId: 'chal-midi-1', message: 'sign midi' }],
    ['/v2/assist/gas/mvc/pre', {
      preparedTxHex: draft.unsignedTxHex,
      orderId: 'order-midi-1',
      minerFee: 2800,
      userInputIndexes: [0],
    }],
    ['/v2/assist/gas/mvc/commit', { txId: COMMIT_TXID, minerFee: 2800, txSize: 2800 }],
  ]);

  let selfPaidCalls = 0;
  const result = await uploadMvcSponsorDirectFile({
    filePath,
    fileName: 'control.mid',
    contentType: 'audio/midi;binary',
    bytes: MIDI_SAMPLE_BYTES,
    extension: '.mid',
    mnemonic: MNEMONIC,
    walletPath: WALLET_PATH,
    mvcAddress: MVC_ADDRESS,
    baseUrl: 'https://sponsor.test',
    fetchImpl: healthySponsor,
    fetchUtxos: async () => [
      { txId: TEST_TXID, outputIndex: 0, satoshis: 50_000, address: MVC_ADDRESS, height: 1 },
    ],
    selfPaidUpload: async () => {
      selfPaidCalls += 1;
      return { success: true, pinId: 'unused' };
    },
  });

  assert.equal(selfPaidCalls, 0);
  assert.equal(result.pinId, `${COMMIT_TXID}i0`);
  assert.equal(result.feeAssist.used, true);
  assert.equal(result.feeAssist.mode, 'mvc_sponsor_v2');
  const receipt = formatUploadResult({
    ...normalizeRpcUploadResult({
      pinId: result.pinId,
      fileName: 'control.mid',
      size: MIDI_SAMPLE_BYTES,
      contentType: 'audio/midi;binary',
      uploadMode: 'direct',
      network: 'mvc',
      txids: result.txids,
      totalCost: result.totalCost,
    }),
    feeAssist: result.feeAssist,
  });
  assert.match(receipt, /- SPONSOR paid: order=order-midi-1/);
  assert.match(receipt, /- sponsor: applied \(MVC fee sponsor covered this write, order order-midi-1\)/);
});
