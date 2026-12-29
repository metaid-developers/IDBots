/**
 * The compiled trade worker (dist-electron/main/libs/
 * buildMvcNftTradeRawTxWorker.js) run as a REAL subprocess through the whole
 * offline Market V2 life cycle: list → buy → cancel, plus the refusals. The
 * child process gets its `fetch` replaced by the mock chain through a
 * `--import` preload, so chain reads are served from the in-memory fixture
 * and nothing can reach the network — any broadcast would fail the run.
 *
 * The fixture parties are derived from public BIP39 test-vector mnemonics the
 * same way the host derives wallet keys, so the worker signs for them.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  NFT_V3_CODE_HASH,
  createMarketV2Fixture,
  deriveFixtureKey,
  mc,
} from './harness/mvcNftMarketV2Fixture.mjs';
import { snapshotOf } from './harness/mvcMarketV2MockChain.mjs';

const require = createRequire(import.meta.url);
let workerPath;
try {
  workerPath = require.resolve('../dist-electron/main/libs/buildMvcNftTradeRawTxWorker.js');
} catch {
  workerPath = null;
}

// Public BIP39 test vectors (Trezor); never funded.
const SELLER_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const BUYER_MNEMONIC = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const LEGACY_CODEHASH = 'e205939ad9956673ce7da9fbd40514b30f66dc35';
const TOKEN_INDEX = '802';
const PRICE_SATS = 100_000_000;

const PRELOAD = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'harness/mvcMarketV2FetchPreload.mjs')).href;

function loaded() {
  assert.ok(workerPath, 'the trade worker should be compiled (run pnpm compile:electron)');
}

/** Run the real worker once against a snapshot of `fx`; returns its JSON result, stderr and requested URLs. */
async function runWorker(fx, payload, mnemonic) {
  const dir = mkdtempSync(path.join(tmpdir(), 'idbots-mv2-e2e-'));
  const snapshotPath = path.join(dir, 'chain.json');
  const requestLog = path.join(dir, 'requests.log');
  writeFileSync(snapshotPath, JSON.stringify(snapshotOf(fx)));
  const env = {
    ...process.env,
    NO_COLOR: '1',
    IDBOTS_METABOT_MNEMONIC: mnemonic,
    IDBOTS_METABOT_PATH: "m/44'/10001'/0'/0/0",
    IDBOTS_TEST_CHAIN_SNAPSHOT: snapshotPath,
    IDBOTS_TEST_CHAIN_LOG: requestLog,
  };
  delete env.NODE_PATH;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  try {
    const { stdout, stderr, code } = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', PRELOAD, workerPath], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => { out += chunk.toString(); });
      child.stderr.on('data', (chunk) => { err += chunk.toString(); });
      child.once('error', reject);
      child.once('close', (exitCode) => resolve({ stdout: out, stderr: err, code: exitCode }));
      child.stdin.write(JSON.stringify(payload), () => child.stdin.end());
    });
    const lines = stdout.trim().split('\n').filter(Boolean);
    let result;
    try {
      result = JSON.parse(lines[lines.length - 1] ?? '');
    } catch {
      result = { success: false, error: `no JSON result (exit ${code}): ${stdout.slice(-400)} ${stderr.slice(-600)}` };
    }
    let urls = [];
    try {
      urls = readFileSync(requestLog, 'utf8').split('\n').filter(Boolean);
    } catch {
      urls = [];
    }
    return { result, urls, stderr };
  } finally {
    // Leftover temp dirs are harmless; never let cleanup fail a test.
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function registerRawTxs(fx, result) {
  for (const hex of [result.fundingTxHex, result.txHex]) {
    fx.register(new mc.mvc.Transaction(hex));
  }
}

async function freshMarket() {
  const seller = await deriveFixtureKey(SELLER_MNEMONIC);
  const buyer = await deriveFixtureKey(BUYER_MNEMONIC);
  const fx = createMarketV2Fixture({ seller, buyer });
  fx.giveSpace(seller.address, 3, 400_000_000);
  fx.giveSpace(buyer.address, 2, 400_000_000);
  return { fx, seller, buyer };
}

const identity = (fx, form = 'raw') => ({
  codehash: NFT_V3_CODE_HASH,
  genesis: form === 'raw' ? fx.genesisHash.toString('hex') : fx.queryGenesis,
  tokenIndex: TOKEN_INDEX,
});

test('trade worker subprocess: list, refuse, buy, cancel — the full Market V2 life cycle offline', async () => {
  loaded();
  const { fx, seller, buyer } = await freshMarket();

  // --- sell, addressed by the RAW on-chain genesisHash (Metalet sell-row form)
  const sold = await runWorker(fx, { action: 'sell', ...identity(fx, 'raw'), priceSats: PRICE_SATS, feeRate: 1 }, SELLER_MNEMONIC);
  assert.equal(sold.result.success, true, JSON.stringify(sold.result));
  assert.equal(sold.result.action, 'sell');
  assert.match(sold.result.fundingTxHex, /^[0-9a-f]+$/);
  assert.match(sold.result.txHex, /^[0-9a-f]+$/);
  // The listing UTXO is output 0 of the funding tx; stage 2 is the NFT lock-in.
  assert.deepEqual(sold.result.listing, { txId: sold.result.fundingTxid, outputIndex: 0 });
  assert.equal(sold.result.listingKind, 'space');
  assert.equal(sold.result.priceSats, String(PRICE_SATS));
  assert.equal(sold.result.feeSats, '0');
  assert.equal(sold.result.fundingSpentOutpoints.length, 1, 'one wallet input funds the listing');
  assert.deepEqual(sold.result.spentOutpoints.slice(0, 1), sold.result.fundingSpentOutpoints);
  assert.ok(sold.result.spentOutpoints.includes(`${String(fx.nftUtxo.txId).toLowerCase()}:${fx.nftUtxo.outputIndex}`), 'the NFT UTXO is spent by the lock-in');
  // A held token is located at the holder through Metalet; its lineage is read from raw txs.
  assert.ok(sold.urls.some((url) => url.includes('/wallet-api/v4/mvc/address/contract/nft/utxo-list?net=livenet&address=' + seller.address)), 'the NFT is looked up at the seller address');
  assert.ok(!sold.urls.some((url) => url.includes('/contract/nft/sell/genesis/')), 'listing does not consult the sell index');
  registerRawTxs(fx, sold.result);
  const listing = mv2ParseListing(fx, sold.result.listing);
  assert.equal(listing.priceSats, BigInt(PRICE_SATS));
  assert.equal(listing.sellerAddr.toString('hex'), seller.key.toAddress('livenet').hashBuffer.toString('hex'));
  assert.equal(fx.nftScriptOwnerOf().toString('hex'), listing.contractHash.toString('hex'), 'the NFT is locked inside the listing contract');

  // --- the token is locked now, so it cannot be listed twice
  const relisted = await runWorker(fx, { action: 'sell', ...identity(fx), priceSats: PRICE_SATS, feeRate: 1 }, SELLER_MNEMONIC);
  assert.equal(relisted.result.success, false);
  assert.match(relisted.result.error, /is not held by this wallet/);

  // --- buy: the ceiling is enforced before anything is signed
  const tooLow = await runWorker(fx, { action: 'buy', ...identity(fx, 'indexer'), maxTotalSpendSats: 1, feeRate: 1 }, BUYER_MNEMONIC);
  assert.equal(tooLow.result.success, false);
  assert.match(tooLow.result.error, /exceeds buyer maxTotalSpend/);

  // --- buy by the buyer, addressed by the INDEXER genesis and with no listing
  //     outpoint: the worker resolves the live listing from chain data.
  const bought = await runWorker(fx, {
    action: 'buy',
    ...identity(fx, 'indexer'),
    expectedPriceSats: PRICE_SATS,
    expectedSellerAddress: seller.address,
    maxTotalSpendSats: PRICE_SATS,
    feeRate: 1,
  }, BUYER_MNEMONIC);
  assert.equal(bought.result.success, true, JSON.stringify(bought.result));
  assert.deepEqual(bought.result.listing, sold.result.listing);
  assert.equal(bought.result.priceSats, String(PRICE_SATS));
  assert.equal(bought.result.feeSats, '0');
  const urls = bought.urls.map((url) => url.replace(/[0-9a-f]{40,64}/g, '<hash>'));
  assert.ok(urls.includes(`https://api.microvisionchain.com/open-api-mvc/contract/nft/sell/genesis/<hash>/<hash>/utxo?tokenIndex=${TOKEN_INDEX}`));
  assert.ok(urls.some((url) => url.includes('/contract/nft/genesis/')), 'the locked NFT is located through the indexer');
  assert.ok(urls.some((url) => url.includes('/wallet-api/v4/mvc/tx/raw')), 'listing / NFT scripts are read from raw txs');
  registerRawTxs(fx, bought.result);
  assert.equal(fx.nftScriptOwnerOf().toString('hex'), buyer.key.toAddress('livenet').hashBuffer.toString('hex'), 'the NFT is with the buyer');

  // --- nothing is listed any more
  const gone = await runWorker(fx, { action: 'cancelSell', ...identity(fx), feeRate: 1 }, SELLER_MNEMONIC);
  assert.equal(gone.result.success, false);
  assert.match(gone.result.error, /No live sell order on chain/);

  // No run ever reached a broadcast endpoint.
  for (const run of [sold, relisted, tooLow, bought, gone]) {
    assert.ok(!run.urls.some((url) => url.includes('/tx/broadcast')), 'the worker must never broadcast');
  }
});

function mv2ParseListing(fx, outpoint) {
  const mv2 = require('../dist-electron/main/libs/mvc-nft-market-v2/index.js');
  const tx = new mc.mvc.Transaction(fx.txs.get(outpoint.txId) ?? fx.txs.get(String(outpoint.txId).toLowerCase()));
  return mv2.parseMarketV2ListingOutput(tx, outpoint.outputIndex, outpoint.txId);
}

test('trade worker subprocess: cancel — only the seller, only with matching expectations', async () => {
  loaded();
  const { fx, seller, buyer } = await freshMarket();

  const sold = await runWorker(fx, { action: 'sell', ...identity(fx, 'indexer'), priceSats: PRICE_SATS, feeRate: 1 }, SELLER_MNEMONIC);
  assert.equal(sold.result.success, true, JSON.stringify(sold.result));
  registerRawTxs(fx, sold.result);
  const listing = sold.result.listing;

  // Another wallet cannot take the listing down.
  const foreign = await runWorker(fx, { action: 'cancelSell', ...identity(fx), listing, expectedPriceSats: PRICE_SATS, expectedSellerAddress: seller.address, feeRate: 1 }, BUYER_MNEMONIC);
  assert.equal(foreign.result.success, false);
  assert.match(foreign.result.error, /Only the listing seller can cancel it/);

  // A stale ask is refused before signing.
  const stale = await runWorker(fx, { action: 'cancelSell', ...identity(fx), listing, expectedPriceSats: PRICE_SATS - 1, feeRate: 1 }, SELLER_MNEMONIC);
  assert.equal(stale.result.success, false);
  assert.match(stale.result.error, /Listing price mismatch/);

  // The outpoint is checked: something that is not a listing is refused.
  const notAListing = await runWorker(fx, { action: 'cancelSell', ...identity(fx), listing: { txId: sold.result.txid, outputIndex: 1 }, feeRate: 1 }, SELLER_MNEMONIC);
  assert.equal(notAListing.result.success, false);
  assert.match(notAListing.result.error, /neither a NftSellForSpaceV2|is out of range/);

  // With no outpoint at all the worker resolves the live listing by the raw
  // genesisHash (the form Metalet sell rows carry).
  const autoResolved = await runWorker(fx, { action: 'cancelSell', ...identity(fx, 'raw'), expectedPriceSats: PRICE_SATS, feeRate: 1 }, SELLER_MNEMONIC);
  assert.equal(autoResolved.result.success, true, JSON.stringify(autoResolved.result));
  assert.deepEqual(autoResolved.result.listing, listing);
  assert.equal(autoResolved.result.priceSats, String(PRICE_SATS));
  registerRawTxs(fx, autoResolved.result);
  assert.equal(fx.nftScriptOwnerOf().toString('hex'), seller.key.toAddress('livenet').hashBuffer.toString('hex'), 'the NFT is back with the seller');

  // And the buyer, who never held it, cannot list it under either genesis
  // form: by the raw form nothing is found at the buyer; by the indexer form
  // the token is found at the seller and the builder refuses the non-owner.
  const notHolderRaw = await runWorker(fx, { action: 'sell', ...identity(fx, 'raw'), priceSats: PRICE_SATS, feeRate: 1 }, BUYER_MNEMONIC);
  assert.equal(notHolderRaw.result.success, false);
  assert.match(notHolderRaw.result.error, /is not held by this wallet/);
  const notHolderIndexer = await runWorker(fx, { action: 'sell', ...identity(fx, 'indexer'), priceSats: PRICE_SATS, feeRate: 1 }, BUYER_MNEMONIC);
  assert.equal(notHolderIndexer.result.success, false);
  assert.match(notHolderIndexer.result.error, /Only the current owner can list an NFT/);

  for (const run of [sold, foreign, stale, notAListing, autoResolved, notHolderRaw, notHolderIndexer]) {
    assert.ok(!run.urls.some((url) => url.includes('/tx/broadcast')), 'the worker must never broadcast');
  }
});

test('trade worker subprocess: malformed requests fail before any chain read', async () => {
  loaded();
  const { fx } = await freshMarket();
  const cases = [
    [{ action: 'sell', ...identity(fx), priceSats: 21999, feeRate: 1 }, /22000/],
    [{ action: 'sell', ...identity(fx), feeRate: 1 }, /22000/],
    [{ action: 'sell', ...identity(fx), priceSats: PRICE_SATS, feeRate: 0 }, /Invalid payload/],
    [{ action: 'sell', codehash: 'nothex', genesis: fx.queryGenesis, tokenIndex: TOKEN_INDEX, priceSats: PRICE_SATS, feeRate: 1 }, /Invalid payload/],
    [{ action: 'buy', ...identity(fx), listing: { txId: 'short', outputIndex: 0 }, feeRate: 1 }, /listing\.txId/],
    [{ action: 'explode', ...identity(fx), feeRate: 1 }, /action must be/],
  ];
  for (const [payload, expected] of cases) {
    const run = await runWorker(fx, payload, BUYER_MNEMONIC);
    assert.equal(run.result.success, false, JSON.stringify(run.result));
    assert.match(run.result.error, expected);
  }
  const missingMnemonic = await runWorker(fx, { action: 'buy', ...identity(fx), feeRate: 1 }, '');
  assert.match(missingMnemonic.result.error, /IDBOTS_METABOT_MNEMONIC required/);
});

test('trade worker subprocess: a legacy (pre-v3) collection is refused, not silently mishandled', async () => {
  loaded();
  const { fx } = await freshMarket();
  const run = await runWorker(fx, { action: 'sell', codehash: LEGACY_CODEHASH, genesis: fx.queryGenesis, tokenIndex: TOKEN_INDEX, priceSats: PRICE_SATS, feeRate: 1 }, BUYER_MNEMONIC);
  assert.equal(run.result.success, false);
  assert.match(run.result.error, /Unsupported NFT codehash|is not held by this wallet/);
});
