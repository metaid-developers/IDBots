import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mvc } = require('meta-contract');
const {
  computeMvcTxidFromRawTx,
  fetchJsonWithRetryForTests,
  isTxnAlreadyKnownError,
  isRetryableMvcBroadcastError,
  pickUtxo,
  resolveBroadcastTxResult,
} = await import('../dist-electron/main/libs/createPinWorker.js');
const {
  DEFAULT_CREATE_PIN_WORKER_MIN_TIMEOUT_MS,
  resolveCreatePinWorkerTimeoutMs,
} = await import('../dist-electron/main/services/metaidCore.js');

test('resolveBroadcastTxResult treats txn-already-known as success using the raw txid', () => {
  const rawTx = new mvc.Transaction().toString();
  const expectedTxid = new mvc.Transaction(rawTx).id;

  const txid = resolveBroadcastTxResult(rawTx, {
    code: -26,
    message: '[-26]257: txn-already-known',
  });

  assert.equal(txid, expectedTxid);
  assert.equal(computeMvcTxidFromRawTx(rawTx), expectedTxid);
  assert.equal(isTxnAlreadyKnownError('[-26]257: txn-already-known'), true);
});

test('resolveBroadcastTxResult preserves explicit txids on normal success', () => {
  const txid = resolveBroadcastTxResult('00', {
    code: 0,
    data: 'abc123',
  });

  assert.equal(txid, 'abc123');
});

test('isRetryableMvcBroadcastError detects stale-input broadcast failures', () => {
  assert.equal(isRetryableMvcBroadcastError('[-25]Missing inputs'), true);
  assert.equal(isRetryableMvcBroadcastError('bad-txns-inputs-missingorspent'), true);
  assert.equal(isRetryableMvcBroadcastError('258: txn-mempool-conflict'), true);
  assert.equal(isRetryableMvcBroadcastError('txn-already-known'), false);
  assert.equal(isRetryableMvcBroadcastError('MetaBot 余额不足'), false);
});

test('fetchJsonWithRetryForTests retries transient fetch failures', async () => {
  assert.equal(typeof fetchJsonWithRetryForTests, 'function');
  let attempts = 0;

  const json = await fetchJsonWithRetryForTests('https://example.invalid/utxo', {
    attempts: 3,
    delayMs: 1,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('fetch failed');
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ code: 0, data: { list: [] } }),
      };
    },
  });

  assert.equal(attempts, 2);
  assert.deepEqual(json, { code: 0, data: { list: [] } });
});

test('pickUtxo preserves provider order instead of preferring confirmed utxos', () => {
  const picked = pickUtxo(
    [
      { txId: 'new-change', outputIndex: 2, satoshis: 1200, address: 'addr', height: -1 },
      { txId: 'old-confirmed', outputIndex: 0, satoshis: 100000, address: 'addr', height: 123 },
    ],
    1,
    1,
    62,
  );

  assert.deepEqual(
    picked.map((utxo) => `${utxo.txId}:${utxo.outputIndex}`),
    ['new-change:2'],
  );
});

test('pickUtxo skips excluded outpoints on retryable retry attempts', () => {
  const picked = pickUtxo(
    [
      { txId: 'stale-confirmed', outputIndex: 0, satoshis: 1200, address: 'addr', height: 123 },
      { txId: 'fresh-change', outputIndex: 2, satoshis: 1400, address: 'addr', height: -1 },
    ],
    1,
    1,
    62,
    new Set(['stale-confirmed:0']),
  );

  assert.deepEqual(
    picked.map((utxo) => `${utxo.txId}:${utxo.outputIndex}`),
    ['fresh-change:2'],
  );
});

test('isTxnAlreadyKnownError rejects generic already-exists errors while accepting tx-specific duplicates', () => {
  assert.equal(isTxnAlreadyKnownError('transaction already exists'), true);
  assert.equal(isTxnAlreadyKnownError('tx already exists'), true);
  assert.equal(isTxnAlreadyKnownError('already exists in mempool'), true);
  assert.equal(isTxnAlreadyKnownError('already exists in block'), true);
  assert.equal(isTxnAlreadyKnownError('[-27] transaction already in block chain'), true);
  assert.equal(isTxnAlreadyKnownError('txn-already-in-mempool'), true);

  assert.equal(isTxnAlreadyKnownError('file already exists'), false);
  assert.equal(isTxnAlreadyKnownError('wallet already exists'), false);
  assert.equal(isTxnAlreadyKnownError('Order 42 already exists'), false);
  assert.equal(isTxnAlreadyKnownError('User identity already exists'), false);
});

test('resolveCreatePinWorkerTimeoutMs scales above broadcast budget and honors env overrides', () => {
  const smallDefault = resolveCreatePinWorkerTimeoutMs(1024, {});
  assert.ok(smallDefault >= DEFAULT_CREATE_PIN_WORKER_MIN_TIMEOUT_MS);

  const largePayload = resolveCreatePinWorkerTimeoutMs(5 * 1024 * 1024, {});
  assert.ok(
    largePayload > smallDefault && largePayload >= 600_000,
    `expected 5 MiB payload watchdog (${largePayload}ms) to exceed 3x adaptive broadcast budget`,
  );
  const maxPayload = resolveCreatePinWorkerTimeoutMs(10 * 1024 * 1024, {});
  assert.ok(
    maxPayload >= 780_000,
    `expected max-scaled payload watchdog (${maxPayload}ms) to exceed 3x max broadcast timeout`,
  );

  assert.equal(
    resolveCreatePinWorkerTimeoutMs(1024, { IDBOTS_WALLET_WORKER_TIMEOUT_MS: '15000' }),
    15000,
  );
  assert.equal(
    resolveCreatePinWorkerTimeoutMs(1024, {
      IDBOTS_WALLET_WORKER_TIMEOUT_MS: '15000',
      IDBOTS_CREATE_PIN_WORKER_TIMEOUT_MS: '9500',
    }),
    9500,
  );

  const metaidCoreSrc = fs
    .readFileSync(path.resolve('src/main/services/metaidCore.ts'), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.match(metaidCoreSrc, /createPinWorker timed out after \$\{timeoutMs\}ms/);
  assert.match(metaidCoreSrc, /child\.kill\('SIGKILL'\)/);
  assert.match(metaidCoreSrc, /cleanupTimers\(\)/);
});
