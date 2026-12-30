#!/usr/bin/env node
/**
 * nft-trade-cli.mjs — standalone MVC MetaContract NFT CLI (sell-order
 * queries, direct transfers, explicit-four-tuple buys).
 *
 * Five modes:
 *   mode=sell-orders  list one address's on-chain NFT sell orders
 *                     (reuses the compiled mvcNftService wire-shape parser).
 *   mode=transfer     transfer ONE held NFT (genesis/codehash/token_index)
 *                     to receiver_address. Builds the single transfer tx by
 *                     spawning the compiled buildMvcNftTransferRawTxWorker.js
 *                     (env mnemonic + stdin JSON + last-stdout-line JSON),
 *                     then broadcasts it via wallet-api /v3/tx/broadcast with
 *                     the same rebuild-excluding-spent-outpoints retry policy
 *                     as the host's executeMvcNftTransfer. Pass dry=1 to
 *                     build only (no broadcast).
 *   mode=sell         list ONE held NFT at price_sats (>= 22000, the
 *                     IDBots listing floor) for SPACE (NFT v3 Market V2); the
 *                     seller is the session wallet. Two chained txs via the
 *                     compiled buildMvcNftTradeRawTxWorker.js: stage 1 creates
 *                     the listing contract, stage 2 moves the NFT into it.
 *                     THE LISTING OUTPOINT IS STAGE-1 txid vout 0 — that is
 *                     what buyers quote (sell_txid + sell_output_index=0).
 *                     Broadcast stage 1 then stage 2. Pass dry=1 to build only.
 *   mode=cancel-sell  take down ONE of your own listings (SPACE- or
 *                     FT-priced) with the EXPLICIT four-tuple (sell_txid +
 *                     sell_output_index + seller_address + sell_price_sats)
 *                     plus genesis/codehash/token_index. Two chained txs
 *                     (unlock check, then NFT back to the seller), broadcast
 *                     stage 1 then stage 2. dry=1 builds only.
 *   mode=buy          take one SPACE listing with the EXPLICIT four-tuple
 *                     (sell_txid + sell_output_index + seller_address +
 *                     sell_price_sats) plus genesis/codehash/token_index. The
 *                     seller / ask are read from the listing script and must
 *                     match the tuple. Builds the two chained txs by spawning
 *                     the compiled buildMvcNftTradeRawTxWorker.js (env
 *                     mnemonic + stdin JSON + last-stdout-line JSON), then
 *                     broadcasts stage 1 and stage 2 via wallet-api
 *                     /v3/tx/broadcast. The wallet never pays more than
 *                     sell_price_sats: a listing that carries a platform fee is
 *                     refused unless platform_fee_sats=<fee> accepts it. Pass
 *                     dry=1 to build only (no broadcast).
 *
 * Market V2 facts the tuple relies on (mainnet, 2026-12-29): only NFT v3
 * collections are supported; `sell_txid` is the listing FUNDING tx and
 * `sell_output_index` is 0 for IDBots-built listings; `genesis` may be the
 * indexer genesis or the raw on-chain genesisHash (the form wallet-api sell
 * rows carry) — both resolve.
 *
 * Key discipline: the wallet mnemonic is read ONLY from the environment
 * variable IDBOTS_METABOT_MNEMONIC (passed to the worker through its env).
 * It is never accepted as an argument and never written anywhere.
 *
 * Usage:
 *   node scripts/nft-trade-cli.mjs mode=sell-orders address=<mvc-address>
 *   node scripts/nft-trade-cli.mjs mode=transfer \
 *     genesis=<40hex> codehash=<40hex> token_index=<digits> \
 *     receiver_address=<mvc-addr> [fee_rate=<n>] [dry=1]
 *   node scripts/nft-trade-cli.mjs mode=sell \
 *     genesis=<40hex> codehash=<40hex> token_index=<digits> \
 *     price_sats=<n> [fee_rate=<n>] [dry=1]
 *   node scripts/nft-trade-cli.mjs mode=cancel-sell \
 *     genesis=<40hex> codehash=<40hex> token_index=<digits> \
 *     sell_txid=<64hex> sell_output_index=<n> seller_address=<addr> \
 *     sell_price_sats=<n> [fee_rate=<n>] [dry=1]
 *   node scripts/nft-trade-cli.mjs mode=buy \
 *     genesis=<40hex> codehash=<40hex> token_index=<digits> \
 *     sell_txid=<64hex> sell_output_index=<n> seller_address=<addr> \
 *     sell_price_sats=<n> [platform_fee_sats=<n>] [fee_rate=<n>] [dry=1]
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/**
 * Process / network boundary of the CLI. Production uses the defaults; the
 * tests swap the worker spawner, the network and the sell-orders parser so
 * every mode can run offline.
 */
const io = {
  fetch: (...args) => fetch(...args),
  require: (id) => require(id),
  runWalletWorker: (workerPath, payload) => spawnWalletWorker(workerPath, payload),
};
export function setCliIo(overrides) {
  Object.assign(io, overrides);
}

const METALET_HOST = 'https://www.metalet.space';
const NET = 'livenet';
// Same retry policy as executeMvcNftTrade/executeMvcNftTransfer in
// src/main/services/mvcNftService.ts (3 attempts, 750ms delay).
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 750;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.resolve(SCRIPT_DIR, '../dist-electron/main/libs/buildMvcNftTradeRawTxWorker.js');
const TRANSFER_WORKER_PATH = path.resolve(SCRIPT_DIR, '../dist-electron/main/libs/buildMvcNftTransferRawTxWorker.js');
const NFT_SERVICE_PATH = path.resolve(SCRIPT_DIR, '../dist-electron/main/services/mvcNftService.js');

const KNOWN_KEYS = new Set([
  'mode',
  'address',
  'genesis',
  'codehash',
  'token_index',
  'receiver_address',
  'sell_txid',
  'sell_output_index',
  'seller_address',
  'sell_price_sats',
  'price_sats',
  'platform_fee_sats',
  'fee_rate',
  'dry',
]);

function usageAndExit(code = 1) {
  const lines = [
    'Usage:',
    '  node scripts/nft-trade-cli.mjs mode=sell-orders address=<mvc-address>',
    '  node scripts/nft-trade-cli.mjs mode=transfer \\',
    '      genesis=<40hex> codehash=<40hex> token_index=<digits> receiver_address=<mvc-addr> \\',
    '      [fee_rate=<n>] [dry=1]',
    '  node scripts/nft-trade-cli.mjs mode=sell \\',
    '      genesis=<40hex> codehash=<40hex> token_index=<digits> price_sats=<n> \\',
    '      [fee_rate=<n>] [dry=1]   (price_sats >= 22000; SPACE listing, NFT v3 only; the listing outpoint is <funding txid>:0)',
    '  node scripts/nft-trade-cli.mjs mode=cancel-sell \\',
    '      genesis=<40hex> codehash=<40hex> token_index=<digits> \\',
    '      sell_txid=<64hex> sell_output_index=<n> seller_address=<addr> sell_price_sats=<n> \\',
    '      [fee_rate=<n>] [dry=1]',
    '  node scripts/nft-trade-cli.mjs mode=buy \\',
    '      genesis=<40hex> codehash=<40hex> token_index=<digits> \\',
    '      sell_txid=<64hex> sell_output_index=<n> seller_address=<addr> sell_price_sats=<n> \\',
    '      [platform_fee_sats=<n>] [fee_rate=<n>] [dry=1]',
    '',
    '  platform_fee_sats (buy): the platform fee baked into the listing that you accept to pay on',
    '      top of the ask. Without it the wallet pays at most sell_price_sats and a fee-bearing',
    '      listing is refused with "exceeds buyer maxTotalSpend" (fee=<n> names the amount).',
    '',
    'Env: IDBOTS_METABOT_MNEMONIC (required for transfer/sell/cancel-sell/buy; never passed as an argument)',
    '     IDBOTS_METABOT_PATH (optional; worker default m/44\'/10001\'/0\'/0/0)',
  ];
  console.error(lines.join('\n'));
  process.exit(code);
}

function parseArgs(argv) {
  const args = { dry: false };
  for (const raw of argv) {
    const token = raw.startsWith('--') ? raw.slice(2) : raw;
    const eq = token.indexOf('=');
    if (eq >= 0) {
      const key = token.slice(0, eq);
      if (!KNOWN_KEYS.has(key)) {
        console.error(`Unknown argument: ${key} (allowed: ${Array.from(KNOWN_KEYS).join(', ')})`);
        usageAndExit();
      }
      args[key] = token.slice(eq + 1);
    } else if (KNOWN_KEYS.has(token)) {
      if (token === 'dry') args.dry = true;
      else { console.error(`Argument ${token} needs a value: ${token}=<value>`); usageAndExit(); }
    } else {
      console.error(`Unknown argument: ${raw}`);
      usageAndExit();
    }
  }
  if (String(args.dry) === '1' || String(args.dry) === 'true') args.dry = true;
  return args;
}

function isHex(value, length) {
  return typeof value === 'string' && new RegExp(`^[0-9a-fA-F]{${length}}$`).test(value);
}

function isRetryableBroadcastError(message) {
  const normalized = String(message || '').toLowerCase();
  return (
    normalized.includes('missing inputs')
    || normalized.includes('missingorspent')
    || normalized.includes('inputs missing/spent')
    || normalized.includes('inputs missing or spent')
    || normalized.includes('txn-mempool-conflict')
  );
}

function isTxnAlreadyKnown(message) {
  const normalized = String(message || '').toLowerCase();
  return normalized.includes('txn-already-known') || normalized.includes('already known');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Broadcast one raw tx; returns the txid (code 0 → data, already-known → the id the worker computed). */
async function broadcastTx(rawTx, expectedTxid) {
  const response = await io.fetch(`${METALET_HOST}/wallet-api/v3/tx/broadcast`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chain: 'mvc', net: NET, rawTx }),
  });
  const json = await response.json();
  if (json?.code === 0) return json.data ?? expectedTxid;
  if (isTxnAlreadyKnown(json?.message || '')) return expectedTxid;
  throw new Error(json?.message || 'Broadcast failed');
}

/**
 * Spawn one compiled wallet worker exactly the way the Electron host does
 * (env mnemonic + stdin JSON payload), except under the plain node binary
 * (the compiled workers' require graphs have no electron dependency; the
 * subprocess isolation that matters is the separate process).
 * Returns the worker's last stdout line parsed as JSON (success objects only).
 */
async function spawnWalletWorker(workerPath, payload) {
  const mnemonic = process.env.IDBOTS_METABOT_MNEMONIC?.trim();
  if (!mnemonic) {
    throw new Error('IDBOTS_METABOT_MNEMONIC is required in the environment for signing modes (transfer/sell/cancel-sell/buy); never pass it as an argument');
  }
  if (!existsSync(workerPath)) {
    throw new Error(`Worker not found (run the electron build first): ${workerPath}`);
  }

  const env = { ...process.env };
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  delete env.NODE_PATH;
  env.IDBOTS_METABOT_MNEMONIC = mnemonic;
  if (process.env.IDBOTS_METABOT_PATH?.trim()) {
    env.IDBOTS_METABOT_PATH = process.env.IDBOTS_METABOT_PATH.trim();
  }
  // Under an Electron-as-node CLI process the child must stay a plain node.
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerPath], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('error', (err) => reject(err instanceof Error ? err : new Error(String(err))));
    child.once('close', () => {
      const output = stdout.trim() || stderr.trim();
      if (!output) {
        reject(new Error(`Worker returned empty output (stderr: ${stderr.trim() || 'none'})`));
        return;
      }
      const lines = output.split('\n').map((line) => line.trim()).filter(Boolean);
      let parsed;
      try {
        parsed = JSON.parse(lines[lines.length - 1]);
      } catch {
        reject(new Error(output));
        return;
      }
      if (!parsed.success) {
        reject(new Error(parsed.error || 'Worker failed'));
        return;
      }
      resolve(parsed);
    });
    child.stdin.write(JSON.stringify(payload), () => child.stdin.end());
  });
}

/** Trade worker (sell/cancelSell/buy): must return the two chained tx hex blobs. */
async function runTradeWorker(payload) {
  const parsed = await io.runWalletWorker(WORKER_PATH, payload);
  if (!parsed.fundingTxHex || typeof parsed.fundingTxHex !== 'string' || !parsed.txHex || typeof parsed.txHex !== 'string') {
    throw new Error('Worker did not return both tx hex blobs');
  }
  return parsed;
}

/** Transfer worker: one tx, returns its hex + the worker-computed txid. */
async function runTransferWorker(payload) {
  const parsed = await io.runWalletWorker(TRANSFER_WORKER_PATH, payload);
  if (!parsed.txHex || typeof parsed.txHex !== 'string' || !parsed.txid || typeof parsed.txid !== 'string') {
    throw new Error('Worker did not return the transfer tx hex + txid');
  }
  return parsed;
}

async function modeSellOrders(address) {
  if (!address) {
    console.error('mode=sell-orders requires address=<mvc-address>');
    usageAndExit();
  }
  const mvcNftService = io.require(NFT_SERVICE_PATH);
  const result = await mvcNftService.getMvcNftSellOrders(address);
  console.log(`address: ${result.address}`);
  console.log(`open sell orders: ${result.count}`);
  for (const order of result.orders) {
    const facts = [
      `#${order.tokenIndex ?? '?'}`,
      order.name || 'unnamed',
      order.seriesName ? `(${order.seriesName})` : '',
      `outpoint ${order.txId}:${order.outputIndex}`,
      order.priceSats ? `ask ${order.priceSats} sats` : 'ask on-chain (not exposed by this endpoint)',
    ].filter(Boolean);
    console.log(`- ${facts.join(' · ')}`);
    console.log(`    genesis=${order.genesis ?? ''} codehash=${order.codeHash ?? ''}${order.height ? ` height=${order.height}` : ' (unconfirmed)'}`);
  }
  console.log(JSON.stringify({ mode: 'sell-orders', address: result.address, count: result.count }));
}

// Two-stage broadcast driver (shared by sell / cancel-sell / buy): stage-1
// retryable failure → rebuild excluding the spent wallet utxos; stage-2
// retryable failure → re-send the SAME hex (its inputs are the
// already-broadcast stage-1 outputs); stage-2 hard failure → surface the
// funding txid + preserved stage-2 hex for manual recovery.
async function broadcastTwoStageTrade(mode, buildTrade) {
  const excludedOutpoints = new Set();
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const built = await buildTrade(Array.from(excludedOutpoints));
    try {
      await broadcastTx(built.fundingTxHex, built.fundingTxid);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt < MAX_ATTEMPTS && isRetryableBroadcastError(message)) {
        for (const outpoint of built.fundingSpentOutpoints || []) {
          excludedOutpoints.add(String(outpoint).toLowerCase());
        }
        await sleep(RETRY_DELAY_MS);
        continue;
      }
      throw error;
    }

    for (let stage2Attempt = 1; stage2Attempt <= MAX_ATTEMPTS; stage2Attempt += 1) {
      try {
        await broadcastTx(built.txHex, built.txid);
        return built;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (stage2Attempt < MAX_ATTEMPTS && isRetryableBroadcastError(message)) {
          await sleep(RETRY_DELAY_MS);
          continue;
        }
        throw new Error(
          `${message} [stage-1 tx ${built.fundingTxid} is already broadcast; stage-2 raw tx preserved for manual recovery: ${built.txHex}]`,
        );
      }
    }
  }
  throw new Error(`MVC NFT ${mode} failed after retries`);
}

async function modeSell(args) {
  // Canonical lower-case hex, as the indexers report it.
  const genesis = String(args.genesis || '').trim().toLowerCase();
  const codehash = String(args.codehash || '').trim().toLowerCase();
  const tokenIndex = String(args.token_index || '').trim();
  const price = Number(args.price_sats);
  const feeRate = args.fee_rate != null ? Number(args.fee_rate) : 1;

  // MVC MetaContract genesis/codehash are 20-byte script hashes → 40 hex.
  if (!isHex(genesis, 40) || !isHex(codehash, 40) || !/^\d+$/.test(tokenIndex)) {
    console.error('sell requires genesis (40 hex), codehash (40 hex) and token_index (digits)');
    usageAndExit();
  }
  // Same floor as the trade worker and the host wallet_nft_sell tool (an
  // IDBots product floor; the Market V2 contract only requires 546 sats).
  if (!Number.isSafeInteger(price) || price < 22000) {
    console.error('sell requires price_sats (integer >= 22000; the IDBots listing floor. 0.001 SPACE = 100000 sats)');
    usageAndExit();
  }
  if (!Number.isFinite(feeRate) || feeRate <= 0) {
    console.error('fee_rate must be a positive number');
    usageAndExit();
  }

  const buildSell = (excludeOutpoints) => runTradeWorker({
    action: 'sell',
    genesis,
    codehash,
    tokenIndex,
    priceSats: price,
    feeRate,
    excludeOutpoints,
  });
  const outpointOf = (built) => (built.listing ? `${built.listing.txId}:${built.listing.outputIndex}` : `${built.fundingTxid}:0`);

  // Dry mode: build both txs, report, never touch the broadcast endpoint —
  // a dry run creates NO listing. The worker proves the session wallet holds
  // the token (and that it is an NFT v3 token) before signing.
  if (args.dry) {
    const built = await buildSell([]);
    console.log('DRY sell built successfully (nothing was broadcast; no listing exists yet):');
    console.log(`- lock txid: ${built.txid} (${built.txHex.length / 2} bytes; moves the NFT into the listing)`);
    console.log(`- listing funding txid: ${built.fundingTxid} (${built.fundingTxHex.length / 2} bytes; creates the listing)`);
    console.log(`- listing outpoint: ${outpointOf(built)} (quote as sell_txid + sell_output_index=0 after the live run)`);
    console.log(JSON.stringify({ mode: 'sell', dry: true, lockTxid: built.txid, fundingTxid: built.fundingTxid, listingOutpoint: outpointOf(built), priceSats: price }));
    return;
  }

  // Stage 1 creates the listing contract (output 0 = the listing UTXO);
  // stage 2 moves the NFT into it. Buyers quote the stage-1 outpoint.
  const built = await broadcastTwoStageTrade('sell', buildSell);
  const [listingTxid, listingVout] = outpointOf(built).split(':');
  console.log('NFT sell listed on-chain.');
  console.log(`- lock txid: ${built.txid} (moves the NFT into the listing)`);
  console.log(`- listing funding txid: ${built.fundingTxid}`);
  console.log(`- listing outpoint: ${outpointOf(built)} (quote as sell_txid=${listingTxid} sell_output_index=${listingVout})`);
  console.log(JSON.stringify({ mode: 'sell', dry: false, lockTxid: built.txid, fundingTxid: built.fundingTxid, listingOutpoint: outpointOf(built), priceSats: price }));
}

async function modeCancelSell(args) {
  // Canonical lower-case hex, as the indexers report it.
  const genesis = String(args.genesis || '').trim().toLowerCase();
  const codehash = String(args.codehash || '').trim().toLowerCase();
  const tokenIndex = String(args.token_index || '').trim();
  const sellTxid = String(args.sell_txid || '').trim();
  const outputIndex = Number(args.sell_output_index);
  const sellerAddress = String(args.seller_address || '').trim();
  const price = Number(args.sell_price_sats);
  const feeRate = args.fee_rate != null ? Number(args.fee_rate) : 1;

  if (!isHex(genesis, 40) || !isHex(codehash, 40) || !/^\d+$/.test(tokenIndex)) {
    console.error('cancel-sell requires genesis (40 hex), codehash (40 hex) and token_index (digits)');
    usageAndExit();
  }
  // Explicit four-tuple, same discipline as buy: the listing outpoint pins
  // the order and seller_address / sell_price_sats are cross-checked against
  // the listing script (a mismatch refuses to sign). Only the original seller
  // can take an order down — seller_address is your own address.
  if (!isHex(sellTxid, 64) || !Number.isInteger(outputIndex) || outputIndex < 0 || !sellerAddress || !Number.isSafeInteger(price) || price <= 0) {
    console.error('cancel-sell requires the explicit four-tuple: sell_txid (64 hex), sell_output_index (int >= 0), seller_address, sell_price_sats (int > 0)');
    usageAndExit();
  }
  if (!Number.isFinite(feeRate) || feeRate <= 0) {
    console.error('fee_rate must be a positive number');
    usageAndExit();
  }

  const buildCancel = (excludeOutpoints) => runTradeWorker({
    action: 'cancelSell',
    genesis,
    codehash,
    tokenIndex,
    listing: { txId: sellTxid.toLowerCase(), outputIndex },
    expectedPriceSats: price,
    expectedSellerAddress: sellerAddress,
    feeRate,
    excludeOutpoints,
  });

  // Dry mode: build both txs, report, never touch the broadcast endpoint —
  // the order stays open until the real run.
  if (args.dry) {
    const built = await buildCancel([]);
    console.log('DRY cancel-sell built successfully (nothing was broadcast; the order stays open):');
    console.log(`- cancel txid: ${built.txid} (${built.txHex.length / 2} bytes)`);
    console.log(`- check txid:  ${built.fundingTxid} (${built.fundingTxHex.length / 2} bytes)`);
    console.log(`- order: #${tokenIndex} ${sellTxid}:${outputIndex} ask ${price} sats from ${sellerAddress}`);
    console.log(JSON.stringify({ mode: 'cancel-sell', dry: true, cancelTxid: built.txid, checkTxid: built.fundingTxid }));
    return;
  }

  // Stage 1 is the unlock check; stage 2 cancels the listing (NFT back to
  // the seller).
  const built = await broadcastTwoStageTrade('cancel-sell', buildCancel);
  console.log('NFT sell cancelled on-chain.');
  console.log(`- cancel txid: ${built.txid}`);
  console.log(`- check txid:  ${built.fundingTxid}`);
  console.log(`- order: #${tokenIndex} ${sellTxid}:${outputIndex} ask ${price} sats from ${sellerAddress}`);
  console.log(JSON.stringify({ mode: 'cancel-sell', dry: false, cancelTxid: built.txid, checkTxid: built.fundingTxid }));
}

async function modeBuy(args) {
  // Canonical lower-case hex, as the indexers report it.
  const genesis = String(args.genesis || '').trim().toLowerCase();
  const codehash = String(args.codehash || '').trim().toLowerCase();
  const tokenIndex = String(args.token_index || '').trim();
  const sellTxid = String(args.sell_txid || '').trim();
  const outputIndex = Number(args.sell_output_index);
  const sellerAddress = String(args.seller_address || '').trim();
  const price = Number(args.sell_price_sats);
  const platformFeeSats = args.platform_fee_sats != null ? Number(args.platform_fee_sats) : 0;
  const feeRate = args.fee_rate != null ? Number(args.fee_rate) : 1;

  // MVC MetaContract genesis/codehash are 20-byte script hashes → 40 hex.
  if (!isHex(genesis, 40) || !isHex(codehash, 40) || !/^\d+$/.test(tokenIndex)) {
    console.error('buy requires genesis (40 hex), codehash (40 hex) and token_index (digits)');
    usageAndExit();
  }
  // The four-tuple is mandatory: the listing outpoint pins the order and
  // seller_address / sell_price_sats are cross-checked against the listing
  // script, so a changed order is refused before anything is signed.
  if (!isHex(sellTxid, 64) || !Number.isInteger(outputIndex) || outputIndex < 0 || !sellerAddress || !Number.isSafeInteger(price) || price <= 0) {
    console.error('buy requires the explicit four-tuple: sell_txid (64 hex), sell_output_index (int >= 0), seller_address, sell_price_sats (int > 0)');
    usageAndExit();
  }
  if (!Number.isSafeInteger(platformFeeSats) || platformFeeSats < 0) {
    console.error('platform_fee_sats must be a non-negative integer (the listing fee you accept on top of the ask)');
    usageAndExit();
  }
  if (!Number.isFinite(feeRate) || feeRate <= 0) {
    console.error('fee_rate must be a positive number');
    usageAndExit();
  }

  const buildTrade = (excludeOutpoints) => runTradeWorker({
    action: 'buy',
    genesis,
    codehash,
    tokenIndex,
    listing: { txId: sellTxid.toLowerCase(), outputIndex },
    expectedPriceSats: price,
    expectedSellerAddress: sellerAddress,
    // Hard ceiling: the wallet pays at most the quoted ask plus the fee the
    // caller explicitly accepted (a fee-bearing listing otherwise fails).
    maxTotalSpendSats: price + platformFeeSats,
    feeRate,
    excludeOutpoints,
  });
  const report = (dry, built) => {
    const fee = Number(built.feeSats ?? platformFeeSats);
    const bytes = dry ? (hex) => ` (${hex.length / 2} bytes)` : () => '';
    console.log(`- purchase txid: ${built.txid}${bytes(built.txHex)}`);
    console.log(`- check txid:    ${built.fundingTxid}${bytes(built.fundingTxHex)}`);
    console.log(`- order: #${tokenIndex} ${sellTxid.toLowerCase()}:${outputIndex} ask ${price} sats from ${sellerAddress}`);
    if (fee > 0) console.log(`- platform fee:  ${fee} sats (paid on top of the ask, total ${Number(built.priceSats ?? price) + fee} sats)`);
    console.log(JSON.stringify({
      mode: 'buy',
      dry,
      purchaseTxid: built.txid,
      fundingTxid: built.fundingTxid,
      listingOutpoint: `${sellTxid.toLowerCase()}:${outputIndex}`,
      priceSats: String(built.priceSats ?? price),
      platformFeeSats: String(fee),
    }));
  };

  // Dry mode: build both txs, report, never touch the broadcast endpoint.
  if (args.dry) {
    const built = await buildTrade([]);
    console.log('DRY buy built successfully (nothing was broadcast):');
    report(true, built);
    return;
  }

  // Two-stage broadcast via the shared driver (see broadcastTwoStageTrade).
  const built = await broadcastTwoStageTrade('buy', buildTrade);
  console.log('NFT purchase broadcast on-chain.');
  report(false, built);
}

async function modeTransfer(args) {
  // Canonical lower-case hex, as the indexers report it.
  const genesis = String(args.genesis || '').trim().toLowerCase();
  const codehash = String(args.codehash || '').trim().toLowerCase();
  const tokenIndex = String(args.token_index || '').trim();
  const receiverAddress = String(args.receiver_address || '').trim();
  const feeRate = args.fee_rate != null ? Number(args.fee_rate) : 1;

  // MVC MetaContract genesis/codehash are 20-byte script hashes → 40 hex
  // (verified against the live MetaBot Avatar series and wallet-api rows).
  if (!isHex(genesis, 40) || !isHex(codehash, 40) || !/^\d+$/.test(tokenIndex)) {
    console.error('transfer requires genesis (40 hex), codehash (40 hex) and token_index (digits)');
    usageAndExit();
  }
  // Mainnet MVC pay-to-pubkey-hash addresses (base58, no 0/O/I/l).
  if (!/^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(receiverAddress)) {
    console.error('transfer requires receiver_address (mainnet MVC base58 address)');
    usageAndExit();
  }
  if (!Number.isFinite(feeRate) || feeRate <= 0) {
    console.error('fee_rate must be a positive number');
    usageAndExit();
  }

  const buildTransfer = (excludeOutpoints) => runTransferWorker({
    genesis,
    codehash,
    tokenIndex,
    toAddress: receiverAddress,
    feeRate,
    excludeOutpoints,
  });

  // Dry mode: build the tx, report, never touch the broadcast endpoint.
  if (args.dry) {
    const built = await buildTransfer([]);
    console.log('DRY transfer built successfully (nothing was broadcast):');
    console.log(`- transfer txid: ${built.txid} (${built.txHex.length / 2} bytes)`);
    console.log(`- move: #${tokenIndex} → ${receiverAddress}`);
    console.log(JSON.stringify({ mode: 'transfer', dry: true, txid: built.txid }));
    return;
  }

  // Single-stage broadcast with the same retry policy as executeMvcNftTransfer:
  // a retryable (stale-input) failure rebuilds the tx excluding the wallet
  // utxos the previous build tried to spend.
  const excludedOutpoints = new Set();
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const built = await buildTransfer(Array.from(excludedOutpoints));
    try {
      await broadcastTx(built.txHex, built.txid);
      console.log('NFT transfer broadcast on-chain.');
      console.log(`- transfer txid: ${built.txid}`);
      console.log(`- move: #${tokenIndex} → ${receiverAddress}`);
      console.log(JSON.stringify({ mode: 'transfer', dry: false, txid: built.txid }));
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt < MAX_ATTEMPTS && isRetryableBroadcastError(message)) {
        for (const outpoint of built.spentOutpoints || []) {
          excludedOutpoints.add(String(outpoint).toLowerCase());
        }
        await sleep(RETRY_DELAY_MS);
        continue;
      }
      throw error;
    }
  }
  throw new Error('MVC NFT transfer failed after retries');
}

/** Run one CLI invocation (same entry for the CLI process and the tests). */
export async function runCli(argv) {
  const args = parseArgs(argv);
  const mode = String(args.mode || '');
  if (mode === 'sell-orders') {
    await modeSellOrders(String(args.address || '').trim());
  } else if (mode === 'transfer') {
    await modeTransfer(args);
  } else if (mode === 'sell') {
    await modeSell(args);
  } else if (mode === 'cancel-sell') {
    await modeCancelSell(args);
  } else if (mode === 'buy') {
    await modeBuy(args);
  } else {
    console.error('mode must be sell-orders, transfer, sell, cancel-sell or buy');
    usageAndExit();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error(`nft-trade-cli failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
