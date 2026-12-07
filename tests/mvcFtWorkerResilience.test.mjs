import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const ftWorkerApi = require('../dist-electron/main/libs/mvcFtWorkerApi.js');
const nftWorkerApi = require('../dist-electron/main/libs/mvcNftWorkerApi.js');
const mvcFtService = require('../dist-electron/main/services/mvcFtService.js');
const walletRawTxService = require('../dist-electron/main/services/walletRawTxService.js');

const CODEHASH = 'c9cc7bbd1010b44873959a8b1a2bcedeb62302b7';
const GENESIS = '713c3aee57d846c26f16a76f8f671487b8356445';
const HOLDER_ADDRESS = '1ETKK8KTo9toxqv5CEiyRDNhBdSxwXRffH';
const RECIPIENT_ADDRESS = '1GrqX7K9jdnUor8hAoAfDx99uFH2tT75Za';
const FT_TXID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const PRE_TXID = '9f08a1112233445566778899aabbccddeeff00112233445566778899aabbccdd';
const SAMPLE_HEX = '01000000000000000000';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function textResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain' },
  });
}

function createFakeStore() {
  return {
    getMetabotWalletByMetabotId(id) {
      if (id !== 1) return null;
      return {
        mnemonic: 'test mnemonic',
        path: "m/44'/10001'/0'/0/0",
      };
    },
  };
}

test('fetchFtUnspentsViaOpenApi retries connection-phase and mid-body ECONNRESET errors and normalizes FT UTXOs', async () => {
  const seenUrls = [];
  let attempt = 0;

  const utxos = await ftWorkerApi.fetchFtUnspentsViaOpenApi(
    { codehash: CODEHASH, genesis: GENESIS, address: HOLDER_ADDRESS, size: 20 },
    {
      maxAttempts: 3,
      retryDelayMs: 0,
      fetchImpl: async (url) => {
        seenUrls.push(url);
        attempt += 1;
        if (attempt === 1) {
          const resetErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
          throw new TypeError('fetch failed', { cause: resetErr });
        }
        if (attempt === 2) {
          // Simulate HTTP 200 headers received, then socket reset mid-body.
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () => {
              throw new Error('SocketError: other side closed (UND_ERR_SOCKET)');
            },
          };
        }
        return jsonResponse([
          {
            codeHash: CODEHASH,
            genesis: GENESIS,
            address: HOLDER_ADDRESS,
            txid: FT_TXID,
            txIndex: 1,
            valueString: '500000000',
          },
          {
            // Malformed row should be ignored without crashing.
            txid: 'not-a-txid',
            txIndex: 0,
            valueString: '100',
          },
        ]);
      },
    },
  );

  assert.equal(attempt, 3, 'should retry both fetch-phase ECONNRESET and mid-body UND_ERR_SOCKET');
  assert.equal(
    seenUrls[0],
    `https://api.microvisionchain.com/open-api-mvc/contract/ft/address/${HOLDER_ADDRESS}/utxo?codeHash=${CODEHASH}&genesis=${GENESIS}`,
  );
  assert.deepEqual(utxos, [
    {
      txId: FT_TXID,
      outputIndex: 1,
      tokenAddress: HOLDER_ADDRESS,
      tokenAmount: '500000000',
    },
  ]);
});

test('fetchFtUnspentsViaOpenApi retries HTTP 503, fails fast on HTTP 404, and handles empty lists', async () => {
  let retryCalls = 0;
  const recovered = await ftWorkerApi.fetchFtUnspentsViaOpenApi(
    { codehash: CODEHASH, genesis: GENESIS, address: HOLDER_ADDRESS },
    {
      maxAttempts: 3,
      retryDelayMs: 0,
      fetchImpl: async () => {
        retryCalls += 1;
        if (retryCalls === 1) {
          return jsonResponse({ message: 'temporarily unavailable' }, 503);
        }
        return jsonResponse([]);
      },
    },
  );
  assert.equal(retryCalls, 2);
  assert.deepEqual(recovered, []);

  let notFoundCalls = 0;
  await assert.rejects(
    () => ftWorkerApi.fetchFtUnspentsViaOpenApi(
      { codehash: CODEHASH, genesis: GENESIS, address: HOLDER_ADDRESS },
      {
        maxAttempts: 3,
        retryDelayMs: 0,
        fetchImpl: async () => {
          notFoundCalls += 1;
          return textResponse('404 page not found', 404);
        },
      },
    ),
    /HTTP 404/,
  );
  assert.equal(notFoundCalls, 1, 'HTTP 404 must not retry');
});

test('createResilientMvcFtApiMethods caches FT UTXOs per worker run and routes getRawTxData via Metalet v4 primary with fallback', async () => {
  let utxoFetchCalls = 0;
  let rawTxFetchCalls = 0;

  const methods = ftWorkerApi.createResilientMvcFtApiMethods({
    maxAttempts: 2,
    retryDelayMs: 0,
    fetchImpl: async (url) => {
      if (url.includes('/contract/ft/address/')) {
        utxoFetchCalls += 1;
        return jsonResponse([
          {
            txid: FT_TXID,
            txIndex: 0,
            address: HOLDER_ADDRESS,
            valueString: '123456',
          },
        ]);
      }
      if (url.includes('metalet.space/wallet-api/v4/mvc/tx/raw') && url.includes(FT_TXID)) {
        rawTxFetchCalls += 1;
        return jsonResponse({ code: 0, data: { hex: SAMPLE_HEX } });
      }
      if (url.includes('metalet.space/wallet-api/v4/mvc/tx/raw') && url.includes(PRE_TXID)) {
        rawTxFetchCalls += 1;
        return jsonResponse({ message: 'gateway error' }, 502);
      }
      if (url.includes(`open-api-mvc/tx/${PRE_TXID}/raw`)) {
        rawTxFetchCalls += 1;
        return textResponse('02000000000000000000');
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  const firstList = await methods.getFungibleTokenUnspents(CODEHASH, GENESIS, HOLDER_ADDRESS, 20);
  firstList[0].tokenAmount = '0';
  const secondList = await methods.getFungibleTokenUnspents(CODEHASH.toUpperCase(), GENESIS.toUpperCase(), HOLDER_ADDRESS, 20);
  assert.equal(utxoFetchCalls, 1, 'repeated FT UTXO lookups in the same worker run must hit cache');
  assert.equal(secondList[0].tokenAmount, '123456', 'cache must return defensive clones');

  const raw1 = await methods.getRawTxData(FT_TXID);
  const raw2 = await methods.getRawTxData(FT_TXID.toUpperCase());
  assert.equal(raw1, SAMPLE_HEX);
  assert.equal(raw2, SAMPLE_HEX);
  assert.equal(rawTxFetchCalls, 1, 'Metalet v4 primary raw-tx lookup should be cached');

  const fallbackRaw = await methods.getRawTxData(PRE_TXID);
  assert.equal(fallbackRaw, '02000000000000000000');
  assert.equal(rawTxFetchCalls, 4, '1 cached Metalet hit + 2 Metalet 502 attempts + 1 open-api-mvc fallback');
});

test('attachResilientMvcFtApi replaces both getFungibleTokenUnspents and getRawTxData on FtManager', async () => {
  const originalGetUtxos = () => {
    throw new Error('default APIMVC getFungibleTokenUnspents must not be called');
  };
  const originalGetRawTx = () => {
    throw new Error('default APIMVC getRawTxData must not be called');
  };
  const fakeFtManager = {
    api: {
      getFungibleTokenUnspents: originalGetUtxos,
      getRawTxData: originalGetRawTx,
    },
  };

  ftWorkerApi.attachResilientMvcFtApi(fakeFtManager, {
    maxAttempts: 1,
    retryDelayMs: 0,
    fetchImpl: async (url) => {
      if (url.includes('/contract/ft/address/')) {
        return jsonResponse([{ txid: FT_TXID, txIndex: 0, address: HOLDER_ADDRESS, valueString: '100' }]);
      }
      if (url.includes('metalet.space/wallet-api/v4/mvc/tx/raw')) {
        return jsonResponse({ code: 0, data: { hex: SAMPLE_HEX } });
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  assert.notEqual(fakeFtManager.api.getFungibleTokenUnspents, originalGetUtxos);
  assert.notEqual(fakeFtManager.api.getRawTxData, originalGetRawTx);

  const utxos = await fakeFtManager.api.getFungibleTokenUnspents(CODEHASH, GENESIS, HOLDER_ADDRESS, 20);
  const rawHex = await fakeFtManager.api.getRawTxData(FT_TXID);
  assert.equal(utxos.length, 1);
  assert.equal(utxos[0].txId, FT_TXID);
  assert.equal(rawHex, SAMPLE_HEX);
});

test('isRetryableMvcUpstreamError classifies ECONNRESET/socket resets as retryable and FT balance errors as non-retryable', () => {
  assert.equal(
    nftWorkerApi.isRetryableMvcUpstreamError(
      `request to https://api.microvisionchain.com/open-api-mvc/contract/ft/address/${HOLDER_ADDRESS}/utxo?codeHash=${CODEHASH}&genesis=${GENESIS} failed, reason: read ECONNRESET`,
    ),
    true,
  );
  assert.equal(nftWorkerApi.isRetryableMvcUpstreamError('fetch failed (other side closed)'), true);
  assert.equal(nftWorkerApi.isRetryableMvcUpstreamError('UND_ERR_SOCKET'), true);
  assert.equal(nftWorkerApi.isRetryableMvcUpstreamError('HTTP 502 Bad Gateway'), true);

  assert.equal(nftWorkerApi.isRetryableMvcUpstreamError('Insufficient token.'), false);
  assert.equal(nftWorkerApi.isRetryableMvcUpstreamError('Insufficient balance'), false);
  assert.equal(nftWorkerApi.isRetryableMvcUpstreamError('No spendable MVC UTXOs after exclusions'), false);
  assert.equal(nftWorkerApi.isRetryableMvcUpstreamError('Invalid payload for MVC FT transfer raw tx worker'), false);
});

test('executeMvcFtTransfer retries transient buildRawTx ECONNRESET failures and fails fast on permanent FT errors', async () => {
  assert.equal(typeof mvcFtService?.executeMvcFtTransfer, 'function');

  let buildAttempts = 0;
  const broadcastCalls = [];

  const result = await mvcFtService.executeMvcFtTransfer(
    createFakeStore(),
    {
      metabotId: 1,
      asset: {
        symbol: 'SS',
        genesis: GENESIS,
        codeHash: CODEHASH,
        decimal: 8,
        address: HOLDER_ADDRESS,
      },
      toAddress: RECIPIENT_ADDRESS,
      amount: '1.5',
      feeRate: 1,
    },
    {
      retryDelayMs: 0,
      buildRawTx: async () => {
        buildAttempts += 1;
        if (buildAttempts < 3) {
          throw new Error(
            `MVC upstream request failed (https://api.microvisionchain.com/open-api-mvc/contract/ft/address/${HOLDER_ADDRESS}/utxo): fetch failed (read ECONNRESET)`,
          );
        }
        return {
          raw_tx: 'ft-raw-ok',
          txid: FT_TXID,
          output_index: 0,
          amount_check_raw_tx: 'amount-check-ok',
          spent_outpoints: [`${PRE_TXID}:0`],
          change_outpoint: null,
        };
      },
      broadcastTx: async (rawTx) => {
        broadcastCalls.push(rawTx);
        return rawTx === 'amount-check-ok' ? 'amount-check-txid' : FT_TXID;
      },
    },
  );

  assert.equal(buildAttempts, 3, 'transient buildRawTx ECONNRESET must be retried up to 3 attempts');
  assert.deepEqual(broadcastCalls, ['amount-check-ok', 'ft-raw-ok']);
  assert.equal(result.txId, FT_TXID);

  let nonRetryableAttempts = 0;
  await assert.rejects(
    () => mvcFtService.executeMvcFtTransfer(
      createFakeStore(),
      {
        metabotId: 1,
        asset: {
          symbol: 'SS',
          genesis: GENESIS,
          codeHash: CODEHASH,
          decimal: 8,
          address: HOLDER_ADDRESS,
        },
        toAddress: RECIPIENT_ADDRESS,
        amount: '1.5',
        feeRate: 1,
      },
      {
        retryDelayMs: 0,
        buildRawTx: async () => {
          nonRetryableAttempts += 1;
          throw new Error('Insufficient token.');
        },
        broadcastTx: async () => FT_TXID,
      },
    ),
    /Insufficient token/,
  );
  assert.equal(nonRetryableAttempts, 1, 'permanent Insufficient token errors must not retry');
});

test('buildMvcFtTransferRawTxWorker wires attachResilientMvcFtApi, shared fetchMvcFundingUtxos, and stdout+stderr error payloads', () => {
  const workerSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/main/libs/buildMvcFtTransferRawTxWorker.ts'),
    'utf8',
  );
  assert.match(workerSource, /import\s*\{[\s\S]*attachResilientMvcFtApi[\s\S]*fetchMvcFundingUtxos[\s\S]*\}\s*from\s*'\.\/mvcFtWorkerApi'/);
  assert.match(workerSource, /attachResilientMvcFtApi\(ftManager,\s*\{\s*logStep\s*\}\)/);
  assert.match(workerSource, /fetchMvcFundingUtxos\(senderAddress,\s*\{\s*logStep\s*\}\)/);
  assert.doesNotMatch(workerSource, /\bawait\s+fetch\(/, 'worker must not call unguarded global fetch directly');
  assert.match(workerSource, /console\.log\(errorPayload\);[\s\S]*console\.error\(errorPayload\);/);
});

test('buildWalletWorkerEnv propagates resolved OS proxy and enables NODE_USE_ENV_PROXY for ELECTRON_RUN_AS_NODE workers', () => {
  assert.equal(typeof walletRawTxService?.buildWalletWorkerEnv, 'function');

  // Direct network (no proxy): does not inject proxy vars or NODE_USE_ENV_PROXY.
  const directEnv = walletRawTxService.buildWalletWorkerEnv(
    { PATH: '/usr/bin', NODE_PATH: '/stale', ELECTRON_NO_ATTACH_CONSOLE: '1' },
    { IDBOTS_METABOT_PATH: "m/44'/10001'/0'/0/0" },
    null,
  );
  assert.equal(directEnv.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(directEnv.NODE_PATH, undefined);
  assert.equal(directEnv.ELECTRON_NO_ATTACH_CONSOLE, undefined);
  assert.equal(directEnv.HTTPS_PROXY, undefined);
  assert.equal(directEnv.NODE_USE_ENV_PROXY, undefined);

  // Resolved Electron system proxy: injects HTTP(S)_PROXY and turns on NODE_USE_ENV_PROXY=1.
  const systemProxyEnv = walletRawTxService.buildWalletWorkerEnv(
    { PATH: '/usr/bin' },
    { IDBOTS_METABOT_PATH: "m/44'/10001'/0'/0/0" },
    'http://127.0.0.1:7890',
  );
  assert.equal(systemProxyEnv.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(systemProxyEnv.https_proxy, 'http://127.0.0.1:7890');
  assert.equal(systemProxyEnv.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(systemProxyEnv.http_proxy, 'http://127.0.0.1:7890');
  assert.equal(systemProxyEnv.NODE_USE_ENV_PROXY, '1');

  // Existing user proxy env: preserves it and enables NODE_USE_ENV_PROXY=1.
  const existingProxyEnv = walletRawTxService.buildWalletWorkerEnv(
    { HTTPS_PROXY: 'socks5://127.0.0.1:1080' },
    {},
    'http://127.0.0.1:7890',
  );
  assert.equal(existingProxyEnv.HTTPS_PROXY, 'socks5://127.0.0.1:1080');
  assert.equal(existingProxyEnv.NODE_USE_ENV_PROXY, '1');
});
