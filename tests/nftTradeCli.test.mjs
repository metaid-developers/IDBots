/**
 * The two nft-trade CLIs — the repo-level scripts/nft-trade-cli.mjs and the
 * skill package SKILLs/nft-trade/scripts/nft-trade-cli.mjs — drive the SAME
 * compiled Market V2 trade worker. Both are run here offline through their IO
 * seam (worker spawner + network replaced), so the worker payload, the output
 * contract and the two-stage broadcast policy are pinned without any chain.
 * The worker itself is covered end to end by mvcNftTradeWorkerE2E.test.mjs.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIS = {
  'repo CLI': path.join(REPO_ROOT, 'scripts/nft-trade-cli.mjs'),
  'skill CLI': path.join(REPO_ROOT, 'SKILLs/nft-trade/scripts/nft-trade-cli.mjs'),
};

const GENESIS = '951A8A7EF279D76462E89B8E911E7E55A4682ADB';
const GENESIS_LOWER = GENESIS.toLowerCase();
const CODEHASH = '6d21e1b3cfe22730b567489c003e96e22a23388b';
const LISTING_TXID = 'c'.repeat(64);
const SELLER = '14yePArZwFA26GuUn4anYxCUTJzgeFdyhT';

/** A capture of console.log for one CLI run. */
async function capture(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines;
}

const lastJson = (lines) => JSON.parse(lines[lines.length - 1]);

function workerResult(action, overrides = {}) {
  return {
    success: true,
    action,
    fundingTxHex: 'aa',
    fundingTxid: 'f'.repeat(64),
    txHex: 'bb',
    txid: 'd'.repeat(64),
    fundingSpentOutpoints: ['11'.repeat(32) + ':0'],
    spentOutpoints: ['11'.repeat(32) + ':0', '22'.repeat(32) + ':1'],
    listing: { txId: 'f'.repeat(64), outputIndex: 0 },
    listingKind: 'space',
    priceSats: '100000',
    feeSats: '0',
    ...overrides,
  };
}

/** Install an offline worker + network into one CLI module and return what they saw. */
function wire(cli, { result, results, broadcast } = {}) {
  const seen = { payloads: [], broadcasts: [] };
  cli.setCliIo({
    runWalletWorker: async (workerPath, payload) => {
      seen.payloads.push({ workerPath, payload });
      if (results) return results(payload, seen.payloads.length);
      if (result instanceof Error) throw result;
      return result ?? workerResult(payload.action);
    },
    fetch: async (url, init) => {
      seen.broadcasts.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
      if (broadcast) return broadcast(url, init, seen.broadcasts.length);
      return new Response(JSON.stringify({ code: 0, message: 'success', data: 'txid' }), { status: 200 });
    },
  });
  return seen;
}

const sellArgs = ['mode=sell', `genesis=${GENESIS}`, `codehash=${CODEHASH}`, 'token_index=4697', 'price_sats=100000', 'dry=1'];
const tupleArgs = [`sell_txid=${LISTING_TXID.toUpperCase()}`, 'sell_output_index=0', `seller_address=${SELLER}`, 'sell_price_sats=100000'];

for (const [label, cliPath] of Object.entries(CLIS)) {
  const cli = await import(pathToFileURL(cliPath));

  test(`${label}: mode=sell sends the Market V2 payload and reports the listing outpoint (funding tx, vout 0)`, async () => {
    const seen = wire(cli);
    const lines = await capture(() => cli.runCli(sellArgs));
    assert.equal(seen.payloads.length, 1);
    assert.ok(seen.payloads[0].workerPath.endsWith(path.join('libs', 'buildMvcNftTradeRawTxWorker.js')), seen.payloads[0].workerPath);
    assert.deepEqual(seen.payloads[0].payload, {
      action: 'sell',
      genesis: GENESIS_LOWER,
      codehash: CODEHASH,
      tokenIndex: '4697',
      priceSats: 100000,
      feeRate: 1,
      excludeOutpoints: [],
    });
    assert.match(lines.join('\n'), /DRY sell built successfully \(nothing was broadcast; no listing exists yet\)/);
    // The listing UTXO is the FUNDING tx output 0; the stage-2 tx is the NFT lock-in.
    assert.ok(lines.includes(`- listing outpoint: ${'f'.repeat(64)}:0 (quote as sell_txid + sell_output_index=0 after the live run)`));
    assert.ok(lines.includes(`- lock txid: ${'d'.repeat(64)} (1 bytes; moves the NFT into the listing)`));
    assert.deepEqual(lastJson(lines), {
      mode: 'sell',
      dry: true,
      lockTxid: 'd'.repeat(64),
      fundingTxid: 'f'.repeat(64),
      listingOutpoint: `${'f'.repeat(64)}:0`,
      priceSats: 100000,
    });
    assert.equal(seen.broadcasts.length, 0, 'dry runs never broadcast');
  });

  test(`${label}: mode=sell live run quotes the funding tx as the listing and broadcasts stage 1 then stage 2`, async () => {
    const seen = wire(cli);
    const lines = await capture(() => cli.runCli(sellArgs.filter((arg) => arg !== 'dry=1')));
    assert.deepEqual(seen.broadcasts.map((call) => call.body.rawTx), ['aa', 'bb'], 'stage 1 (listing funding) first, then the lock-in');
    assert.ok(lines.includes('NFT sell listed on-chain.'));
    assert.ok(lines.includes(`- listing outpoint: ${'f'.repeat(64)}:0 (quote as sell_txid=${'f'.repeat(64)} sell_output_index=0)`));
    assert.equal(lastJson(lines).dry, false);
  });

  test(`${label}: mode=cancel-sell pins the listing and cross-checks seller + ask`, async () => {
    const seen = wire(cli);
    const lines = await capture(() => cli.runCli(['mode=cancel-sell', `genesis=${GENESIS}`, `codehash=${CODEHASH}`, 'token_index=4697', ...tupleArgs, 'dry=1', 'fee_rate=2']));
    assert.deepEqual(seen.payloads[0].payload, {
      action: 'cancelSell',
      genesis: GENESIS_LOWER,
      codehash: CODEHASH,
      tokenIndex: '4697',
      listing: { txId: LISTING_TXID, outputIndex: 0 },
      expectedPriceSats: 100000,
      expectedSellerAddress: SELLER,
      feeRate: 2,
      excludeOutpoints: [],
    });
    assert.match(lines.join('\n'), /DRY cancel-sell built successfully/);
    assert.equal(lastJson(lines).dry, true);
  });

  test(`${label}: mode=buy caps the spend at the quoted ask unless a platform fee is accepted explicitly`, async () => {
    const seen = wire(cli);
    await capture(() => cli.runCli(['mode=buy', `genesis=${GENESIS}`, `codehash=${CODEHASH}`, 'token_index=4697', ...tupleArgs, 'dry=1']));
    assert.equal(seen.payloads[0].payload.action, 'buy');
    assert.deepEqual(seen.payloads[0].payload.listing, { txId: LISTING_TXID, outputIndex: 0 });
    assert.equal(seen.payloads[0].payload.expectedPriceSats, 100000);
    assert.equal(seen.payloads[0].payload.expectedSellerAddress, SELLER);
    assert.equal(seen.payloads[0].payload.maxTotalSpendSats, 100000, 'no fee accepted: the wallet pays at most the quoted ask');

    const withFee = wire(cli, { result: workerResult('buy', { feeSats: '2500', priceSats: '100000' }) });
    const lines = await capture(() => cli.runCli(['mode=buy', `genesis=${GENESIS}`, `codehash=${CODEHASH}`, 'token_index=4697', ...tupleArgs, 'platform_fee_sats=2500', 'dry=1']));
    assert.equal(withFee.payloads[0].payload.maxTotalSpendSats, 102500, 'ask + the accepted fee is the hard ceiling');
    assert.ok(lines.includes('- platform fee:  2500 sats (paid on top of the ask, total 102500 sats)'));
    assert.deepEqual(lastJson(lines), {
      mode: 'buy',
      dry: true,
      purchaseTxid: 'd'.repeat(64),
      fundingTxid: 'f'.repeat(64),
      listingOutpoint: `${LISTING_TXID}:0`,
      priceSats: '100000',
      platformFeeSats: '2500',
    });
  });

  test(`${label}: a refused worker surfaces as the CLI error and nothing is broadcast`, async () => {
    const seen = wire(cli, { result: new Error('Listing price mismatch (expected 1 satoshis, on-chain ask is 100000)') });
    const lines = await capture(() => cli.runCli(['mode=buy', `genesis=${GENESIS}`, `codehash=${CODEHASH}`, 'token_index=4697', ...tupleArgs, 'sell_price_sats=1', 'dry=1']).catch((error) => error));
    assert.ok(!lines.join('\n').includes('DRY buy built successfully'), 'a refused worker never prints a success banner');
    assert.equal(seen.broadcasts.length, 0);
  });
}

for (const [label, cliPath] of Object.entries(CLIS)) {
  const cli = await import(pathToFileURL(cliPath));

  test(`${label}: two-stage broadcast policy — rebuild after a stale stage 1, re-send the same stage 2, keep the hex on a hard failure`, async () => {
    // The broadcast endpoint answers from a per-run script; anything not scripted succeeds.
    const script = { queue: [] };
    const failure = (message) => new Response(JSON.stringify({ code: 400, message }), { status: 200 });
    const ok = () => new Response(JSON.stringify({ code: 0, message: 'success', data: 'txid' }), { status: 200 });
    const seen = wire(cli, {
      // The rebuilt pair (second build) carries a different stage-2 tx, so the hex can be told apart.
      results: (_payload, index) => workerResult('sell', { txHex: index === 1 ? 'bb' : 'cc', txid: index === 1 ? 'd'.repeat(64) : 'e'.repeat(64) }),
      broadcast: async () => (script.queue.length ? script.queue.shift() : ok()),
    });
    const liveSell = sellArgs.filter((arg) => arg !== 'dry=1');

    // Run 1: stage 1 fails retryably -> the pair is rebuilt excluding the spent wallet inputs -> both stages land.
    script.queue = [failure('missing inputs for stale utxo')];
    const lines = await capture(() => cli.runCli(liveSell));
    assert.equal(seen.payloads.length, 2, 'a retryable stage-1 failure rebuilds the pair');
    assert.deepEqual(seen.payloads[1].payload.excludeOutpoints, ['11'.repeat(32) + ':0'], 'the rebuilt pair excludes the funding tx wallet inputs');
    assert.deepEqual(seen.broadcasts.map((call) => call.body.rawTx), ['aa', 'aa', 'cc']);
    assert.ok(lines.includes('NFT sell listed on-chain.'));

    // Run 2: stage 2 fails once retryably -> the SAME stage-2 hex goes out again (stage 1 is already broadcast).
    script.queue = [];
    seen.payloads.length = 0;
    seen.broadcasts.length = 0;
    script.queue.push(ok(), failure('inputs missing/spent (stage-2 not indexed yet)'));
    await capture(() => cli.runCli(liveSell));
    assert.equal(seen.payloads.length, 1, 'stage-2 retries must NOT rebuild');
    assert.deepEqual(seen.broadcasts.map((call) => call.body.rawTx), ['aa', 'bb', 'bb']);

    // Run 3: stage 2 fails for good -> the error carries the funding txid and the preserved hex.
    seen.payloads.length = 0;
    seen.broadcasts.length = 0;
    script.queue.push(ok(), failure('mandatory-script-verify-flag-failed'), failure('mandatory-script-verify-flag-failed'), failure('mandatory-script-verify-flag-failed'));
    await assert.rejects(
      () => cli.runCli(liveSell),
      (error) => {
        const message = String(error?.message || error);
        return message.includes(`stage-1 tx ${'f'.repeat(64)} is already broadcast`) && message.includes('stage-2 raw tx preserved for manual recovery: bb');
      },
    );
    assert.equal(seen.payloads.length, 1, 'a failing stage 2 never triggers a rebuild that would orphan stage 1');
  });

  test(`${label}: invalid arguments stop before any worker or network use`, async () => {
    const seen = wire(cli);
    const cases = [
      [['mode=sell', `genesis=${GENESIS}`, `codehash=${CODEHASH}`, 'token_index=4697', 'price_sats=21999', 'dry=1'], /price_sats \(integer >= 22000; the IDBots listing floor/],
      [['mode=buy', `genesis=${GENESIS}`, `codehash=${CODEHASH}`, 'token_index=4697', ...tupleArgs, 'platform_fee_sats=-1', 'dry=1'], /platform_fee_sats must be a non-negative integer/],
      [['mode=buy', `genesis=${GENESIS}`, `codehash=${CODEHASH}`, 'token_index=4697', ...tupleArgs, 'sell_price_sats=1.5', 'dry=1'], /explicit four-tuple/],
    ];
    // usageAndExit() ends the process; stub it so the cases can run in-process.
    const originalExit = process.exit;
    process.exit = (code) => { throw new Error(`process.exit(${code})`); };
    try {
      for (const [argv, expected] of cases) {
        const stderr = await captureStderr(() => cli.runCli(argv).catch((error) => error));
        assert.match(stderr, expected);
      }
    } finally {
      process.exit = originalExit;
    }
    assert.equal(seen.payloads.length, 0);
    assert.equal(seen.broadcasts.length, 0);
  });
}

async function captureStderr(fn) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// read mode + worker discovery
// ---------------------------------------------------------------------------

const skillCli = await import(pathToFileURL(CLIS['skill CLI']).href);

test('skill CLI: mode=sell-orders reads the live {code, data:{list}} shape and the legacy {list} shape, with camelCase prices', async () => {
  const cli = await import(pathToFileURL(CLIS['skill CLI']));
  const row = {
    address: SELLER,
    contractAddress: '1QHtzCe7FTGaUB5NuyxLdetNDMgg3KzvV7',
    txId: '6958c04537eba38a4313664b74ce59fda4dc18f8ac687bc9aee8fbb134ffb348',
    codeHash: CODEHASH,
    genesis: GENESIS_LOWER,
    tokenIndex: 4697,
    price: 1000000000,
    satoshi: 546,
    satoshiString: '546',
    height: 205056,
    flag: '0',
  };
  for (const body of [{ code: 0, message: 'success', data: { list: [row] } }, { list: [row] }]) {
    cli.setCliIo({ fetch: async () => new Response(JSON.stringify(body), { status: 200 }) });
    const lines = await capture(() => cli.runCli(['mode=sell-orders', `address=${SELLER}`]));
    assert.ok(lines.includes(`address: ${SELLER}`));
    assert.ok(lines.includes('open sell orders: 1'));
    assert.ok(lines.some((line) => line.includes(`outpoint ${row.txId}:0`) && line.includes('ask 1000000000 sats')));
    assert.deepEqual(lastJson(lines), {
      mode: 'sell-orders',
      address: SELLER,
      count: 1,
      orders: [{ txId: row.txId, outputIndex: 0, codehash: CODEHASH, genesis: GENESIS_LOWER, tokenIndex: 4697, priceSats: 1000000000 }],
    });
  }
  // A legacy row without a price still lists, with the ask resolved on-chain.
  cli.setCliIo({ fetch: async () => new Response(JSON.stringify({ data: { list: [{ txId: row.txId, tokenIndex: 1, satoshi: 2032 }] } }), { status: 200 }) });
  const lines = await capture(() => cli.runCli(['mode=sell-orders', `address=${SELLER}`]));
  assert.ok(lines.some((line) => line.includes('ask on-chain (not exposed by this endpoint)')));
});

test('skill CLI: the trade worker is discovered through the environment or the checkout next to the skill', () => {
  const distMain = path.join(REPO_ROOT, 'dist-electron', 'main');
  assert.equal(skillCli.resolveDistMainPath({ IDBOTS_DIST_MAIN_PATH: path.join(REPO_ROOT, 'dist-electron') + '/main' }), distMain);
  assert.equal(skillCli.resolveDistMainPath({ IDBOTS_APP_PATH: REPO_ROOT }), distMain);
  // No env: the checkout layout (SKILLs/nft-trade/scripts -> repo root) is used.
  assert.equal(skillCli.resolveDistMainPath({}), distMain);

  // An env path that holds the worker wins over the checkout.
  const dir = mkdtempSync(path.join(tmpdir(), 'idbots-cli-dist-'));
  try {
    const libs = path.join(dir, 'dist-electron', 'main', 'libs');
    mkdirSync(libs, { recursive: true });
    writeFileSync(path.join(libs, 'buildMvcNftTradeRawTxWorker.js'), '');
    assert.equal(skillCli.resolveDistMainPath({ IDBOTS_DIST_MAIN_PATH: path.join(dir, 'dist-electron', 'main') }), path.join(dir, 'dist-electron', 'main'));
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  // An env path without the worker is skipped in favour of a checkout that has it.
  assert.equal(skillCli.resolveDistMainPath({ IDBOTS_DIST_MAIN_PATH: '/nonexistent/dist-electron/main' }), distMain);
});

test('skill CLI: without an IDBots build the trade modes explain what is missing instead of failing obscurely', async () => {
  skillCli.setCliIo({ distMainPath: () => '/nonexistent/dist-electron/main' });
  const previous = {
    mnemonic: process.env.IDBOTS_METABOT_MNEMONIC,
    dist: process.env.IDBOTS_DIST_MAIN_PATH,
    app: process.env.IDBOTS_APP_PATH,
  };
  process.env.IDBOTS_METABOT_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
  process.env.IDBOTS_DIST_MAIN_PATH = '/nonexistent/dist-electron/main';
  delete process.env.IDBOTS_APP_PATH;
  try {
    // The default spawner is in play here, so the run must stop before any process or network use.
    await assert.rejects(() => skillCli.runCli(sellArgs), /IDBots trade worker not found at .*buildMvcNftTradeRawTxWorker\.js.*\$IDBOTS_DIST_MAIN_PATH/s);
    delete process.env.IDBOTS_METABOT_MNEMONIC;
    await assert.rejects(() => skillCli.runCli(sellArgs), /IDBOTS_METABOT_MNEMONIC is required/);
  } finally {
    skillCli.setCliIo(null);
    for (const [key, value] of Object.entries({ IDBOTS_METABOT_MNEMONIC: previous.mnemonic, IDBOTS_DIST_MAIN_PATH: previous.dist, IDBOTS_APP_PATH: previous.app })) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('both CLIs print usage and exit 1 when run as a process with bad arguments', async () => {
  for (const cliPath of Object.values(CLIS)) {
    for (const argv of [['mode=buy', 'genesis=x'], ['mode=sell', `genesis=${GENESIS}`, `codehash=${CODEHASH}`, 'token_index=1', 'price_sats=1'], ['mode=teleport']]) {
      const { code, stderr } = await runProcess(process.execPath, [cliPath, ...argv]);
      assert.equal(code, 1, `${cliPath} ${argv.join(' ')}`);
      assert.match(stderr, /Usage:/);
    }
    // The module only auto-runs when executed directly.
    const { code, stdout } = await runProcess(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(cliPath))}); console.log('imported-only')`]);
    assert.equal(code, 0);
    assert.equal(stdout.trim(), 'imported-only');
  }
});

test('P1-7: skill CLI resolves packaged app.asar Electron runtime and routes mode=transfer via compiled worker', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nft-cli-asar-'));
  try {
    // Simulate macOS packaged bundle layout: <app>/Contents/MacOS/IDBots + <app>/Contents/Resources/app.asar
    const macOsBin = path.join(dir, 'Contents', 'MacOS', 'IDBots');
    const resourcesDir = path.join(dir, 'Contents', 'Resources');
    const asarFile = path.join(resourcesDir, 'app.asar');
    mkdirSync(path.dirname(macOsBin), { recursive: true });
    mkdirSync(resourcesDir, { recursive: true });
    writeFileSync(macOsBin, '#!/bin/sh\n');
    writeFileSync(asarFile, 'asar-placeholder');

    const workerInsideAsar = path.join(asarFile, 'dist-electron', 'main', 'libs', 'buildMvcNftTradeRawTxWorker.js');
    assert.equal(
      skillCli.resolveElectronBinaryForAsar(workerInsideAsar, {}),
      macOsBin,
      'must locate packaged macOS Electron binary next to Resources/app.asar',
    );
    assert.equal(
      skillCli.resolveDistMainPath({ IDBOTS_APP_PATH: asarFile }),
      path.join(asarFile, 'dist-electron', 'main'),
      'resolveDistMainPath must accept packaged app.asar when Electron binary is present',
    );

    // mode=transfer routes through buildMvcNftTransferRawTxWorker.js without requiring SKILLs/nft-trade/node_modules
    const seen = wire(skillCli, {
      result: { success: true, txHex: 'aabbcc', txid: 'e'.repeat(64), spentOutpoints: ['11'.repeat(32) + ':0'] },
    });
    const lines = await capture(() => skillCli.runCli([
      'mode=transfer',
      `genesis=${GENESIS}`,
      `codehash=${CODEHASH}`,
      'token_index=4697',
      `receiver_address=${SELLER}`,
      'dry=1',
    ]));
    assert.equal(seen.payloads.length, 1);
    assert.ok(seen.payloads[0].workerPath.endsWith(path.join('libs', 'buildMvcNftTransferRawTxWorker.js')));
    assert.equal(seen.payloads[0].payload.toAddress, SELLER);
    assert.equal(lastJson(lines).mode, 'transfer');
    assert.equal(lastJson(lines).txid, 'e'.repeat(64));
  } finally {
    skillCli.setCliIo(null);
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('P2-3: fetchMvcFundingUtxos stops on terminal flag "0" or repeated cursor and passes a timeout signal', async () => {
  let calls = 0;
  let sawSignal = false;
  skillCli.setCliIo({
    fetch: async (_url, init) => {
      calls += 1;
      if (init?.signal) sawSignal = true;
      return {
        json: async () => ({
          data: {
            list: [{ txid: 'a'.repeat(64), outIndex: 0, value: 5000, height: 100, flag: '0' }],
          },
        }),
      };
    },
  });
  try {
    const utxos = await skillCli.fetchMvcFundingUtxos(SELLER);
    assert.equal(calls, 1, 'terminal flag "0" must stop pagination immediately instead of looping 50 pages');
    assert.equal(sawSignal, true, 'network calls must carry a timeout AbortSignal');
    assert.equal(utxos.length, 1);

    // Repeated cursor across pages must also stop immediately.
    calls = 0;
    skillCli.setCliIo({
      fetch: async () => {
        calls += 1;
        return {
          json: async () => ({
            data: {
              list: [{ txid: 'b'.repeat(64), outIndex: 0, value: 5000, height: 100, flag: 'cursor-1' }],
            },
          }),
        };
      },
    });
    await skillCli.fetchMvcFundingUtxos(SELLER);
    assert.equal(calls, 2, 'repeated cursor "cursor-1" must terminate pagination instead of looping 50 pages');
  } finally {
    skillCli.setCliIo(null);
  }
});

function runProcess(command, args) {
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.IDBOTS_METABOT_MNEMONIC;
  delete env.NODE_PATH;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}
