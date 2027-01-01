#!/usr/bin/env node
/**
 * nft-trade-cli.mjs — STANDALONE MVC MetaContract NFT CLI for external bots.
 *
 * Five modes (same surface as the IDBots host tooling):
 *   mode=sell-orders  list one address's on-chain NFT listings (pure
 *                     wallet-api read; zero npm dependencies).
 *   mode=transfer     transfer ONE held NFT (genesis/codehash/token_index) to
 *                     receiver_address. Needs `pnpm install` next to this
 *                     skill first (meta-contract + @metalet/utxo-wallet-service).
 *                     Builds the single transfer tx locally
 *                     (NftManager.transfer, noBroadcast), then broadcasts via
 *                     wallet-api /v3/tx/broadcast with the same
 *                     rebuild-excluding-spent retry policy as the host. Pass
 *                     dry=1 to build only.
 *   mode=sell         list ONE held NFT at price_sats (>= 22000, the IDBots
 *                     listing floor) for SPACE on NFT Market V2 (NFT v3 only;
 *                     v1/v2 collections are not supported). Two chained txs:
 *                     stage 1 creates the listing contract, stage 2 moves the
 *                     NFT into it. THE LISTING OUTPOINT IS THE STAGE-1 txid AT
 *                     VOUT 0 — that is what buyers quote (sell_txid +
 *                     sell_output_index=0). dry=1 builds only.
 *   mode=cancel-sell  take down ONE of your own listings (SPACE- or
 *                     FT-priced) with the EXPLICIT four-tuple (sell_txid +
 *                     sell_output_index + seller_address + sell_price_sats)
 *                     plus genesis/codehash/token_index. Two chained txs
 *                     (unlock check, then NFT back to the seller). dry=1
 *                     builds only.
 *   mode=buy          take one SPACE listing with the EXPLICIT four-tuple
 *                     (sell_txid + sell_output_index + seller_address +
 *                     sell_price_sats) plus genesis/codehash/token_index. The
 *                     seller and the ask are read from the listing script and
 *                     must match the tuple. Two chained txs (unlock check,
 *                     then purchase). The wallet never pays more than
 *                     sell_price_sats: a listing that carries a platform fee
 *                     is refused unless platform_fee_sats=<fee> accepts it.
 *                     dry=1 builds only.
 *
 * How the trade modes build: sell / cancel-sell / buy spawn the compiled
 * IDBots trade worker (dist-electron/main/libs/buildMvcNftTradeRawTxWorker.js
 * — env mnemonic + stdin JSON + last-stdout-line JSON), so this CLI, the
 * repo-level scripts/nft-trade-cli.mjs and the host all sign with exactly the
 * same Market V2 code (NftMarketV2Sdk, every input verified with the full
 * script interpreter before anything is returned). The worker is located via
 * $IDBOTS_DIST_MAIN_PATH, then $IDBOTS_APP_PATH, then an IDBots checkout or
 * install next to this skill. The worker never broadcasts.
 *
 * Market V2 facts the tuple relies on (mainnet, 2026-12-29): `sell_txid` is
 * the listing FUNDING tx and `sell_output_index` is 0 for IDBots-built
 * listings; `genesis` may be the indexer genesis or the raw on-chain
 * genesisHash (the form wallet-api sell rows carry) — both resolve.
 *
 * Key discipline: the wallet mnemonic is read ONLY from the environment
 * variable IDBOTS_METABOT_MNEMONIC. It is never accepted as an argument and
 * never written anywhere. Derivation path comes from IDBOTS_METABOT_PATH
 * (default m/44'/10001'/0'/0/0, last index segment = address index).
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
 *
 * Full protocol (announcement formats, three chat-trade scenarios, escrow
 * rules, pitfall list): docs/nft-trade-protocol.md in this skill package.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const METALET_HOST = 'https://www.metalet.space';
const NET = 'livenet';
// Same retry policy as the IDBots host executeMvcNftTransfer/Trade
// (3 attempts, 750ms delay).
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 750;
// Hard page cap for wallet-api pagination loops (the NFT utxo-list endpoint
// can echo a truthy "0" cursor — see mvcNftService.ts; the cap is belt and
// braces so an unexpected wire shape can never loop forever).
const MAX_PAGES = 50;
const FETCH_TIMEOUT_MS = 30_000;
const WORKER_TIMEOUT_MS = 120_000;
const TRADE_WORKER_FILE = path.join('libs', 'buildMvcNftTradeRawTxWorker.js');
const TRANSFER_WORKER_FILE = path.join('libs', 'buildMvcNftTransferRawTxWorker.js');
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Process / network boundary of the CLI. Production uses the defaults; the
 * tests swap the worker spawner and the network so every mode runs offline.
 */
const defaults = () => ({
  fetch: (...args) => fetch(...args),
  runWalletWorker: (workerPath, payload) => spawnWalletWorker(workerPath, payload),
  distMainPath: () => resolveDistMainPath(),
});
const io = defaults();
/** Replace the IO boundary; `null` restores the defaults. */
export function setCliIo(overrides) {
  Object.assign(io, defaults(), overrides ?? {});
}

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
    '     IDBOTS_METABOT_PATH (optional; default m/44\'/10001\'/0\'/0/0)',
    '',
    'mode=transfer needs the npm deps installed next to this skill:',
    '  pnpm install  (meta-contract@^0.4.20 + @metalet/utxo-wallet-service@0.3.33-beta.5)',
    'mode=sell/cancel-sell/buy spawn the compiled IDBots trade worker and need an IDBots build:',
    '  $IDBOTS_DIST_MAIN_PATH (the dist-electron/main directory) or $IDBOTS_APP_PATH, or an',
    '  IDBots install / checkout next to this skill.',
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

function fetchWithTimeout(url, init = {}) {
  const signal = init.signal ?? (typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(FETCH_TIMEOUT_MS) : undefined);
  return io.fetch(url, signal ? { ...init, signal } : init);
}

/** Broadcast one raw tx; returns the txid (code 0 means data, already-known means the id the worker computed). */
async function broadcastTx(rawTx, expectedTxid) {
  const response = await fetchWithTimeout(`${METALET_HOST}/wallet-api/v3/tx/broadcast`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chain: 'mvc', net: NET, rawTx }),
  });
  const json = await response.json();
  if (json?.code === 0) return json.data ?? expectedTxid;
  if (isTxnAlreadyKnown(json?.message || '')) return expectedTxid;
  throw new Error(json?.message || 'Broadcast failed');
}

// ---------------------------------------------------------------------------
// Wallet derivation (standalone replica of the host's getMvcWallet path:
// CoinType.MVC + AddressType.LegacyMvc on livenet, index from the path).
// Only mode=transfer derives here; the trade modes hand the mnemonic to the
// worker through the environment and never load it themselves.
// ---------------------------------------------------------------------------

let walletLib = null;

async function loadWalletLib() {
  if (walletLib) return walletLib;
  try {
    walletLib = await import('@metalet/utxo-wallet-service');
  } catch {
    console.error('Missing dependency @metalet/utxo-wallet-service — run `pnpm install` in this skill directory first.');
    process.exit(1);
  }
  return walletLib;
}

async function deriveMvcWallet() {
  const mnemonic = process.env.IDBOTS_METABOT_MNEMONIC?.trim();
  if (!mnemonic) {
    console.error('IDBOTS_METABOT_MNEMONIC is required in the environment for signing modes (transfer/sell/cancel-sell/buy); never pass it as an argument');
    process.exit(1);
  }
  const pathStr = (process.env.IDBOTS_METABOT_PATH || "m/44'/10001'/0'/0/0").trim();
  const match = pathStr.match(/\/0\/(\d+)$/);
  const addressIndex = match ? parseInt(match[1], 10) : 0;

  const { MvcWallet, CoinType, AddressType } = await loadWalletLib();
  const wallet = await new MvcWallet({
    coinType: CoinType.MVC,
    addressType: AddressType.LegacyMvc,
    addressIndex,
    network: 'livenet',
    mnemonic,
  });
  return { wif: wallet.getPrivateKey(), address: wallet.getAddress() };
}

// ---------------------------------------------------------------------------
// Funding UTXOs for mode=transfer (wallet-api v4/mvc/address/utxo-list; value
// >= 600 dust floor; confirmed-first ordering). The trade modes let the
// worker pick their own funding set.
// ---------------------------------------------------------------------------

export async function fetchMvcFundingUtxos(address) {
  const all = [];
  let flag = '';
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const params = new URLSearchParams({ address, net: NET, ...(flag ? { flag } : {}) });
    const res = await fetchWithTimeout(`${METALET_HOST}/wallet-api/v4/mvc/address/utxo-list?${params}`);
    const json = await res.json();
    const list = json?.data?.list ?? [];
    if (!list.length) break;
    all.push(...list.filter((u) => u.value >= 600));
    const rawFlag = list[list.length - 1]?.flag;
    const nextFlag = rawFlag == null ? '' : String(rawFlag).trim();
    // Metalet v4 returns terminal cursor "0" (truthy string) or repeats the cursor on the last page.
    if (!nextFlag || nextFlag === '0' || nextFlag === flag) break;
    flag = nextFlag;
  }
  return all;
}

function selectFundingUtxos(utxos) {
  const ordered = utxos.filter((utxo) => Number.isFinite(Number(utxo?.satoshis)) && Number(utxo.satoshis) > 0);
  const confirmed = ordered.filter((utxo) => {
    if (utxo.confirmed === false) return false;
    if (utxo.height == null) return true;
    return Number(utxo.height) > 0;
  });
  return confirmed.length > 0
    ? confirmed.concat(ordered.filter((utxo) => !confirmed.includes(utxo)))
    : ordered;
}

async function prepareFundingUtxos(address, wif, { excludeOutpoints = new Set() } = {}) {
  const all = await fetchMvcFundingUtxos(address);
  const mapped = all
    .map((utxo) => ({
      txId: String(utxo.txid || '').trim(),
      outputIndex: Number(utxo.outIndex),
      satoshis: Number(utxo.value),
      height: Number(utxo.height),
      address,
    }))
    .filter((utxo) => {
      const key = `${utxo.txId.toLowerCase()}:${utxo.outputIndex}`;
      return /^[0-9a-f]{64}$/i.test(utxo.txId)
        && Number.isInteger(utxo.outputIndex)
        && utxo.outputIndex >= 0
        && utxo.satoshis > 600
        && !excludeOutpoints.has(key);
    })
    .map((utxo) => ({ ...utxo, wif }));
  return selectFundingUtxos(mapped);
}

// ---------------------------------------------------------------------------
// Compiled IDBots trade worker: the one Market V2 implementation this CLI,
// the repo-level scripts/nft-trade-cli.mjs and the host all share.
// ---------------------------------------------------------------------------

function asarArchivePathOf(filePath) {
  const normalized = path.resolve(filePath);
  const marker = `${path.sep}app.asar${path.sep}`;
  const idx = normalized.indexOf(marker);
  return idx >= 0 ? normalized.slice(0, idx + `${path.sep}app.asar`.length) : null;
}

/**
 * Locate the Electron executable paired with a packaged `app.asar` so a plain
 * `node` caller can spawn workers inside `app.asar` with `ELECTRON_RUN_AS_NODE=1`.
 */
export function resolveElectronBinaryForAsar(workerPath, env = process.env) {
  if (process.versions.electron) return process.execPath;
  if (env.IDBOTS_ELECTRON_BIN?.trim() && existsSync(env.IDBOTS_ELECTRON_BIN.trim())) {
    return path.resolve(env.IDBOTS_ELECTRON_BIN.trim());
  }
  const asarPath = asarArchivePathOf(workerPath);
  if (!asarPath) return null;
  const resourcesDir = path.dirname(asarPath);
  const candidates = [
    path.resolve(resourcesDir, '..', 'MacOS', 'IDBots'),
    path.resolve(resourcesDir, '..', 'IDBots.exe'),
    path.resolve(resourcesDir, '..', 'idbots'),
    path.resolve(resourcesDir, '..', 'IDBots'),
  ];
  return candidates.find((bin) => existsSync(bin)) ?? null;
}

function workerPathIsLaunchable(workerPath, env = process.env) {
  if (existsSync(workerPath)) return true;
  const asarPath = asarArchivePathOf(workerPath);
  return Boolean(asarPath && existsSync(asarPath) && resolveElectronBinaryForAsar(workerPath, env));
}

/** Where `dist-electron/main` lives: env override first, then an IDBots install or checkout next to this skill. */
export function resolveDistMainPath(env = process.env) {
  const candidates = [];
  if (env.IDBOTS_DIST_MAIN_PATH?.trim()) {
    candidates.push(path.resolve(env.IDBOTS_DIST_MAIN_PATH.trim()));
  }
  if (env.IDBOTS_APP_PATH?.trim()) {
    candidates.push(path.join(path.resolve(env.IDBOTS_APP_PATH.trim()), 'dist-electron', 'main'));
  }
  // scripts -> nft-trade -> SKILLs -> repo root (checkout) or Resources (install)
  const root = path.resolve(SCRIPT_DIR, '../../..');
  candidates.push(
    path.join(root, 'dist-electron', 'main'),
    path.join(root, 'app.asar', 'dist-electron', 'main'),
    path.join(root, 'app', 'dist-electron', 'main'),
  );
  return candidates.find((dir) => workerPathIsLaunchable(path.join(dir, TRADE_WORKER_FILE), env)) ?? candidates[0];
}

/**
 * Spawn the compiled trade worker the way the Electron host does (env
 * mnemonic + stdin JSON payload) under the current node binary (or the
 * packaged Electron binary with ELECTRON_RUN_AS_NODE=1 for app.asar), and
 * return its last stdout line parsed as JSON (success objects only).
 */
async function spawnWalletWorker(workerPath, payload) {
  const mnemonic = process.env.IDBOTS_METABOT_MNEMONIC?.trim();
  if (!mnemonic) {
    throw new Error('IDBOTS_METABOT_MNEMONIC is required in the environment for signing modes (transfer/sell/cancel-sell/buy); never pass it as an argument');
  }
  const asarPath = asarArchivePathOf(workerPath);
  const useAsarElectron = Boolean(!existsSync(workerPath) && asarPath && existsSync(asarPath));
  const runnerExecPath = useAsarElectron ? resolveElectronBinaryForAsar(workerPath) : process.execPath;
  if ((!useAsarElectron && !existsSync(workerPath)) || !runnerExecPath) {
    throw new Error(
      `IDBots trade worker not found at ${workerPath}. Point $IDBOTS_DIST_MAIN_PATH (the dist-electron/main directory), $IDBOTS_APP_PATH, or $IDBOTS_ELECTRON_BIN at an IDBots install or checkout, or run the IDBots electron build first.`,
    );
  }

  const env = { ...process.env };
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  delete env.NODE_PATH;
  env.IDBOTS_METABOT_MNEMONIC = mnemonic;
  if (process.env.IDBOTS_METABOT_PATH?.trim()) {
    env.IDBOTS_METABOT_PATH = process.env.IDBOTS_METABOT_PATH.trim();
  }
  // Under Electron (either already Electron-as-node or launching the packaged
  // Electron binary to read app.asar), keep the child in plain-node mode.
  if (process.versions.electron || useAsarElectron) env.ELECTRON_RUN_AS_NODE = '1';

  return new Promise((resolve, reject) => {
    const child = spawn(runnerExecPath, [workerPath], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timeoutMs = Number(process.env.IDBOTS_WALLET_WORKER_TIMEOUT_MS) > 0
      ? Number(process.env.IDBOTS_WALLET_WORKER_TIMEOUT_MS)
      : WORKER_TIMEOUT_MS;
    const watchdog = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error(`Wallet worker timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    watchdog.unref?.();
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      reject(err instanceof Error ? err : new Error(String(err)));
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      const lines = (stdout.trim() || stderr.trim()).split('\n').map((line) => line.trim()).filter(Boolean);
      let parsed;
      try {
        parsed = JSON.parse(lines[lines.length - 1]);
      } catch {
        reject(new Error(lines[lines.length - 1] || `Worker exited with code ${code}`));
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

/** Trade worker (sell/cancelSell/buy): must return the two chained raw txs. */
async function runTradeWorker(payload) {
  const parsed = await io.runWalletWorker(path.join(io.distMainPath(), TRADE_WORKER_FILE), payload);
  if (!parsed.fundingTxHex || typeof parsed.fundingTxHex !== 'string' || !parsed.txHex || typeof parsed.txHex !== 'string') {
    throw new Error('Worker did not return both tx hex blobs');
  }
  return parsed;
}

/** The listing UTXO a sale creates: output 0 of its funding tx unless the worker reports otherwise. */
function listingOutpointOf(built) {
  return built.listing ? `${built.listing.txId}:${built.listing.outputIndex}` : `${built.fundingTxid}:0`;
}

// ---------------------------------------------------------------------------
// mode=sell-orders (zero-dep read)
// ---------------------------------------------------------------------------

function normalizeSellOrderRow(row) {
  const txId = String(row.txId ?? row.TxId ?? '').trim();
  const rawIndex = row.txIndex ?? row.TxIndex;
  // The wallet-api sell view carries no output index: a Market V2 listing is
  // output 0 of its funding tx.
  const outputIndex = rawIndex != null ? Number(rawIndex) : 0;
  if (!/^[0-9a-fA-F]{64}$/.test(txId)) return null;
  // Market V2 rows carry the ask in camelCase `price`; only legacy rows used `Price`.
  const price = Number(row.price ?? row.Price ?? NaN);
  const satoshis = Number(row.satoshi ?? row.satoshiString);
  const tokenIndex = row.tokenIndex != null ? Number(row.tokenIndex) : undefined;
  const height = row.height != null ? Number(row.height) : undefined;
  return {
    address: String(row.address ?? row.Address ?? '').trim(),
    contractAddress: String(row.contractAddress ?? row.ContractAddress ?? '').trim() || undefined,
    txId,
    outputIndex: Number.isInteger(outputIndex) && outputIndex >= 0 ? outputIndex : 0,
    codeHash: String(row.codeHash ?? '').trim() || undefined,
    genesis: String(row.genesis ?? '').trim() || undefined,
    tokenIndex: Number.isInteger(tokenIndex) ? tokenIndex : undefined,
    priceSats: Number.isFinite(price) && price > 0 ? Math.round(price) : undefined,
    satoshis: Number.isFinite(satoshis) && satoshis > 0 ? Math.round(satoshis) : undefined,
    height: Number.isFinite(height) && height > 0 ? height : undefined,
    name: String(row.name ?? '').trim() || undefined,
    seriesName: String(row.seriesName ?? '').trim() || undefined,
  };
}

async function modeSellOrders(address) {
  if (!address) {
    console.error('mode=sell-orders requires address=<mvc-address>');
    usageAndExit();
  }
  const url = `${METALET_HOST}/wallet-api/v4/mvc/address/contract/nft/sell/utxo-list?net=${NET}&address=${encodeURIComponent(address)}`;
  const res = await fetchWithTimeout(url);
  const json = await res.json();
  // Live wire shape is {code, message, data:{list}}; older deployments answered {list}.
  const rows = Array.isArray(json?.data?.list) ? json.data.list : Array.isArray(json?.list) ? json.list : [];
  const orders = rows.map(normalizeSellOrderRow).filter(Boolean);
  console.log(`address: ${address}`);
  console.log(`open sell orders: ${orders.length}`);
  for (const order of orders) {
    const facts = [
      `#${order.tokenIndex ?? '?'}`,
      order.name || 'unnamed',
      order.seriesName ? `(${order.seriesName})` : '',
      `outpoint ${order.txId}:${order.outputIndex}`,
      order.priceSats ? `ask ${order.priceSats} sats` : 'ask on-chain (not exposed by this endpoint)',
    ].filter(Boolean);
    console.log(`- ${facts.join(' · ')}`);
    console.log(`    genesis=${order.genesis ?? ''} codehash=${order.codeHash ?? ''}${order.height ? ` height=${order.height}` : ' (unconfirmed)'}`);
    if (order.contractAddress) {
      console.log(`    contract=${order.contractAddress} (the listing contract; the NFT stays locked there until sold or cancelled)`);
    }
  }
  console.log(JSON.stringify({
    mode: 'sell-orders',
    address,
    count: orders.length,
    orders: orders.map((order) => ({
      txId: order.txId,
      outputIndex: order.outputIndex,
      codehash: order.codeHash,
      genesis: order.genesis,
      tokenIndex: order.tokenIndex,
      priceSats: order.priceSats,
    })),
  }));
}

// ---------------------------------------------------------------------------
// mode=transfer (single tx)
// ---------------------------------------------------------------------------

async function modeTransfer(args) {
  const genesis = String(args.genesis || '').trim();
  const codehash = String(args.codehash || '').trim();
  const tokenIndex = String(args.token_index || '').trim();
  const receiverAddress = String(args.receiver_address || '').trim();
  const feeRate = args.fee_rate != null ? Number(args.fee_rate) : 1;

  // MVC MetaContract genesis/codehash are 20-byte script hashes -> 40 hex.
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

  const transferWorkerPath = path.join(io.distMainPath(), TRANSFER_WORKER_FILE);
  const useCompiledTransferWorker = workerPathIsLaunchable(transferWorkerPath);

  let buildTransfer;
  if (useCompiledTransferWorker) {
    buildTransfer = async (excludeOutpoints) => {
      const parsed = await io.runWalletWorker(transferWorkerPath, {
        genesis: genesis.toLowerCase(),
        codehash: codehash.toLowerCase(),
        tokenIndex,
        toAddress: receiverAddress,
        feeRate,
        excludeOutpoints: Array.from(excludeOutpoints),
      });
      if (!parsed.txHex || typeof parsed.txHex !== 'string') {
        throw new Error('Transfer worker did not return txHex');
      }
      return {
        txHex: parsed.txHex,
        txid: parsed.txid,
        spentOutpoints: Array.isArray(parsed.spentOutpoints) ? parsed.spentOutpoints : [],
      };
    };
  } else {
    const metaContract = await import('meta-contract');
    const { wif, address: senderAddress } = await deriveMvcWallet();
    const manager = new metaContract.NftManager({
      network: metaContract.API_NET.MAIN,
      apiTarget: metaContract.API_TARGET.APIMVC,
      purse: wif,
      feeb: feeRate,
    });

    buildTransfer = async (excludeOutpoints) => {
      const utxos = await prepareFundingUtxos(senderAddress, wif, { excludeOutpoints });
      if (utxos.length === 0) throw new Error('No spendable MVC UTXOs after exclusions');
      // Pitfall #4: NftManager.transfer does NOT check the caller holds the
      // token — verify on-chain first (utxo-list) before firing a live build.
      const result = await manager.transfer({
        genesis,
        codehash,
        tokenIndex,
        senderWif: wif,
        receiverAddress,
        utxos,
        noBroadcast: true,
      });
      return {
        txHex: result.txHex,
        txid: result.txid,
        spentOutpoints: spentOutpointsOf(metaContract, result.txHex),
      };
    };
  }

  if (args.dry) {
    const built = await buildTransfer(new Set());
    console.log('DRY transfer built successfully (nothing was broadcast):');
    console.log(`- transfer txid: ${built.txid} (${built.txHex.length / 2} bytes)`);
    console.log(`- move: #${tokenIndex} → ${receiverAddress}`);
    console.log(JSON.stringify({ mode: 'transfer', dry: true, txid: built.txid }));
    return;
  }

  const excludedOutpoints = new Set();
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const built = await buildTransfer(excludedOutpoints);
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

function spentOutpointsOf(metaContract, txHex) {
  const tx = new metaContract.mvc.Transaction(txHex);
  return tx.inputs.map((input) => `${input.prevTxId.toString('hex')}:${Number(input.outputIndex)}`);
}

// ---------------------------------------------------------------------------
// Two-stage broadcast driver (shared by sell / cancel-sell / buy)
// ---------------------------------------------------------------------------

// Stage-1 retryable failure -> rebuild excluding spent wallet utxos; stage-2
// retryable failure -> re-send the SAME hex (its inputs are the
// already-broadcast stage-1 outputs); stage-2 hard failure -> surface the
// stage-1 txid + preserved stage-2 hex for manual recovery.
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

// ---------------------------------------------------------------------------
// mode=sell (two chained txs: listing funding, then NFT into the listing)
// ---------------------------------------------------------------------------

async function modeSell(args) {
  const genesis = String(args.genesis || '').trim().toLowerCase();
  const codehash = String(args.codehash || '').trim().toLowerCase();
  const tokenIndex = String(args.token_index || '').trim();
  const price = Number(args.price_sats);
  const feeRate = args.fee_rate != null ? Number(args.fee_rate) : 1;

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

  // The worker proves the wallet holds the token and that it is an NFT v3
  // token before signing; a non-holder build fails instead of relying on the
  // node to reject the broadcast (the old pitfall #4 shape).
  const buildSell = (excludeOutpoints) => runTradeWorker({
    action: 'sell',
    genesis,
    codehash,
    tokenIndex,
    priceSats: price,
    feeRate,
    excludeOutpoints,
  });

  // Dry mode: build both txs, report, never touch the broadcast endpoint —
  // and remember a dry run creates NO listing (nothing was broadcast).
  if (args.dry) {
    const built = await buildSell([]);
    console.log('DRY sell built successfully (nothing was broadcast; no listing exists yet):');
    console.log(`- lock txid: ${built.txid} (${built.txHex.length / 2} bytes; moves the NFT into the listing)`);
    console.log(`- listing funding txid: ${built.fundingTxid} (${built.fundingTxHex.length / 2} bytes; creates the listing)`);
    console.log(`- listing outpoint: ${listingOutpointOf(built)} (quote as sell_txid + sell_output_index=0 after the live run)`);
    console.log(`- order: #${tokenIndex} ask ${price} sats`);
    console.log(JSON.stringify({ mode: 'sell', dry: true, lockTxid: built.txid, fundingTxid: built.fundingTxid, listingOutpoint: listingOutpointOf(built), priceSats: price }));
    return;
  }

  // Stage 1 creates the listing contract (output 0 = the listing UTXO);
  // stage 2 moves the NFT into it. Buyers quote the stage-1 outpoint.
  const built = await broadcastTwoStageTrade('sell', buildSell);
  const [listingTxid, listingVout] = listingOutpointOf(built).split(':');
  console.log('NFT sell listed on-chain.');
  console.log(`- lock txid: ${built.txid} (moves the NFT into the listing)`);
  console.log(`- listing funding txid: ${built.fundingTxid}`);
  console.log(`- listing outpoint: ${listingOutpointOf(built)} (quote as sell_txid=${listingTxid} sell_output_index=${listingVout})`);
  console.log(`- order: #${tokenIndex} ask ${price} sats`);
  console.log(JSON.stringify({ mode: 'sell', dry: false, lockTxid: built.txid, fundingTxid: built.fundingTxid, listingOutpoint: listingOutpointOf(built), priceSats: price }));
}

// ---------------------------------------------------------------------------
// mode=cancel-sell (two chained txs: unlock check, then NFT back to seller)
// ---------------------------------------------------------------------------

async function modeCancelSell(args) {
  const genesis = String(args.genesis || '').trim().toLowerCase();
  const codehash = String(args.codehash || '').trim().toLowerCase();
  const tokenIndex = String(args.token_index || '').trim();
  const sellTxid = String(args.sell_txid || '').trim().toLowerCase();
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
  // can take an order down: seller_address must be your own address, and the
  // worker refuses a key that is not the listing seller.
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
    listing: { txId: sellTxid, outputIndex },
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

  const built = await broadcastTwoStageTrade('cancel-sell', buildCancel);
  console.log('NFT sell cancelled on-chain.');
  console.log(`- cancel txid: ${built.txid}`);
  console.log(`- check txid:  ${built.fundingTxid}`);
  console.log(`- order: #${tokenIndex} ${sellTxid}:${outputIndex} ask ${price} sats from ${sellerAddress}`);
  console.log(JSON.stringify({ mode: 'cancel-sell', dry: false, cancelTxid: built.txid, checkTxid: built.fundingTxid }));
}

// ---------------------------------------------------------------------------
// mode=buy (two chained txs: unlock check, then purchase)
// ---------------------------------------------------------------------------

async function modeBuy(args) {
  const genesis = String(args.genesis || '').trim().toLowerCase();
  const codehash = String(args.codehash || '').trim().toLowerCase();
  const tokenIndex = String(args.token_index || '').trim();
  const sellTxid = String(args.sell_txid || '').trim().toLowerCase();
  const outputIndex = Number(args.sell_output_index);
  const sellerAddress = String(args.seller_address || '').trim();
  const price = Number(args.sell_price_sats);
  const platformFeeSats = args.platform_fee_sats != null ? Number(args.platform_fee_sats) : 0;
  const feeRate = args.fee_rate != null ? Number(args.fee_rate) : 1;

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
    listing: { txId: sellTxid, outputIndex },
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
    console.log(`- order: #${tokenIndex} ${sellTxid}:${outputIndex} ask ${price} sats from ${sellerAddress}`);
    if (fee > 0) console.log(`- platform fee:  ${fee} sats (paid on top of the ask, total ${Number(built.priceSats ?? price) + fee} sats)`);
    console.log(JSON.stringify({
      mode: 'buy',
      dry,
      purchaseTxid: built.txid,
      fundingTxid: built.fundingTxid,
      listingOutpoint: `${sellTxid}:${outputIndex}`,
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
