/**
 * Chain-resolution layer of the NFT v3 Market V2 flow, fully offline: the
 * Metalet wallet-api and open-api-mvc endpoints are served from the
 * in-memory fixture chain and mirror the live mainnet behaviour observed on
 * 2026-12-29:
 *  - NFT UTXO lookups are keyed by the indexer genesis only;
 *  - the sell-utxo lookup is keyed by the RAW on-chain genesisHash only and
 *    carries neither a price nor an isReady flag;
 *  - Metalet NFT rows carry the indexer genesis + sensibleId, also for the
 *    NFT locked at a listing contract address.
 * Nothing here touches the network.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import {
  NFT_V3_CODE_HASH,
  createMarketV2Fixture,
  mc,
  registerPair,
} from './harness/mvcNftMarketV2Fixture.mjs';

const require = createRequire(import.meta.url);

let workerApi;
let resolver;
let mv2;
let mvcNftService;
try {
  workerApi = require('../dist-electron/main/libs/mvcNftWorkerApi.js');
  resolver = require('../dist-electron/main/libs/mvcNftMarketV2Resolver.js');
  mv2 = require('../dist-electron/main/libs/mvc-nft-market-v2/index.js');
  mvcNftService = require('../dist-electron/main/services/mvcNftService.js');
} catch {
  workerApi = null;
}

const METALET = 'https://www.metalet.space';
const OPENAPI = 'https://api.microvisionchain.com/open-api-mvc';
const SDK = mc.NftMarketV2Sdk;
const TOKEN_INDEX = '802';

function loaded() {
  assert.ok(workerApi, 'the Market V2 modules should be compiled (run pnpm compile:electron)');
}

/** Tx ids of the fixture chain, lower-case as the indexers report them. */
const txIdOf = (tx) => tx.id.toLowerCase();

/**
 * Metalet + open-api-mvc stand-ins over the fixture chain. Every endpoint is
 * derived from the registered txs, so "unspent" means no registered tx
 * spends the output — the same thing the real indexers report.
 */
function createUpstream(fx, { failMetalet = false, mixedUpIndex = false } = {}) {
  const calls = [];
  const rawGenesis = fx.genesisHash.toString('hex');
  const parsed = new Map();
  const spent = new Set();
  /** Registered txs by lower-case txid, as the indexers report them. */
  const chain = () => [...fx.txs].map(([txid, hex]) => [txid.toLowerCase(), hex]);
  const txOf = (txid, hex) => {
    if (!parsed.has(txid)) parsed.set(txid, new mc.mvc.Transaction(hex));
    return parsed.get(txid);
  };
  const refreshSpent = () => {
    for (const [txid, hex] of chain()) {
      for (const input of txOf(txid, hex).inputs) {
        spent.add(`${Buffer.from(input.prevTxId).toString('hex')}:${Number(input.outputIndex)}`);
      }
    }
  };
  const nftRows = () => {
    refreshSpent();
    const rows = [];
    for (const [txid, hex] of chain()) {
      const tx = txOf(txid, hex);
      tx.outputs.forEach((output, txIndex) => {
        const script = output.script.toBuffer();
        if (!mv2.isNftScript(script) || spent.has(`${txid}:${txIndex}`)) return;
        const data = mv2.parseNftDataPart(script);
        rows.push({
          address: mv2.addressFromHash160(Buffer.from(data.nftAddress)),
          txId: txid,
          txIndex,
          codeHash: mv2.getNftScriptCodeHash(script).toString('hex'),
          genesis: mv2.getNftQueryGenesis(script),
          sensibleId: data.sensibleID.toString('hex'),
          tokenIndex: Number(data.tokenIndex),
          satoshi: Number(output.satoshis),
        });
      });
    }
    return rows;
  };
  const listingRows = () => {
    refreshSpent();
    const rows = [];
    for (const [txid, hex] of chain()) {
      const tx = txOf(txid, hex);
      tx.outputs.forEach((output, txIndex) => {
        const script = output.script.toBuffer();
        const listing = mv2.parseMarketV2ListingScript(script);
        if (!listing || spent.has(`${txid}:${txIndex}`)) return;
        rows.push({
          txid,
          txIndex,
          codeHash: listing.nftCodeHash.toString('hex'),
          genesis: listing.nftGenesis.toString('hex'),
          tokenIndex: Number(listing.tokenIndex),
          // Live rows carry neither a price nor an isReady flag.
          satoshiString: String(output.satoshis),
          satoshi: Number(output.satoshis),
          address: mv2.addressFromHash160(Buffer.from(listing.sellerAddr)),
        });
      });
    }
    return rows;
  };

  const fetchImpl = async (url) => {
    calls.push(String(url));
    const target = new URL(url);
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

    if (target.href.startsWith(`${METALET}/wallet-api/v4/mvc/tx/raw`)) {
      const wanted = target.searchParams.get('txId').toLowerCase();
      const hex = chain().find(([txid]) => txid === wanted)?.[1];
      return hex ? json({ code: 0, message: 'success', data: hex }) : json({ code: 404, message: 'tx not found' });
    }
    if (target.href.startsWith(`${METALET}/wallet-api/v4/mvc/address/contract/nft/utxo-list`)) {
      if (failMetalet) throw new Error('ECONNRESET');
      const address = target.searchParams.get('address');
      return json({ code: 0, message: 'success', data: { list: nftRows().filter((row) => row.address === address) } });
    }
    const nftMatch = target.pathname.match(/\/contract\/nft\/genesis\/([0-9a-f]+)\/([0-9a-f]+)\/utxo$/);
    if (nftMatch && target.href.startsWith(OPENAPI)) {
      const [, codehash, genesis] = nftMatch;
      const tokenIndex = target.searchParams.get('tokenIndex');
      // Only the indexer genesis is known here; the raw form returns an empty list.
      if (genesis !== fx.queryGenesis) return json([]);
      const rows = nftRows().filter((row) => row.codeHash === codehash
        && row.genesis === genesis
        && (mixedUpIndex || String(row.tokenIndex) === tokenIndex));
      return json(rows.map((row) => ({
        txid: row.txId,
        txIndex: row.txIndex,
        codeHash: row.codeHash,
        genesis: row.genesis,
        sensibleId: row.sensibleId,
        tokenIndex: row.tokenIndex,
        satoshi: row.satoshi,
        address: row.address,
      })));
    }
    const sellMatch = target.pathname.match(/\/contract\/nft\/sell\/genesis\/([0-9a-f]+)\/([0-9a-f]+)\/utxo$/);
    if (sellMatch && target.href.startsWith(OPENAPI)) {
      const [, codehash, genesisHash] = sellMatch;
      const tokenIndex = target.searchParams.get('tokenIndex');
      // Only the RAW on-chain genesisHash is known here; the indexer form returns an empty list.
      if (genesisHash !== rawGenesis) return json([]);
      return json(listingRows().filter((row) => row.codeHash === codehash
        && row.genesis === genesisHash
        && String(row.tokenIndex) === tokenIndex));
    }
    throw new Error(`mock upstream: unexpected request ${url}`);
  };

  const options = { fetchImpl, maxAttempts: 1, retryDelayMs: 0, maxPages: 5 };
  return { calls, options, rawGenesis, fetchImpl };
}

/** List the fixture NFT for `priceSats` (optionally with a platform fee) on a fresh chain. */
async function listedFixture({ priceSats = 100_000_000n, bps = 0 } = {}) {
  const fx = createMarketV2Fixture();
  const sellerUtxos = fx.giveSpace(fx.addresses.seller, 3, 400_000_000);
  const listed = await mv2.buildMarketV2ListTxs({
    reader: fx.reader,
    sellerKey: fx.keys.seller,
    sellerAddress: fx.addresses.seller,
    nftUtxo: fx.nftUtxo,
    priceSats,
    feeRate: fx.feeRate,
    fundingUtxos: sellerUtxos,
    expected: { codehash: NFT_V3_CODE_HASH, genesis: fx.queryGenesis, tokenIndex: TOKEN_INDEX },
    salt: Buffer.alloc(8, 7),
    ...(bps ? { platformFee: { address: fx.addresses.buyer, bps } } : {}),
  });
  registerPair(fx, listed);
  return { fx, listed, sellerUtxos };
}

const targetFor = (fx, form, tokenIndex = TOKEN_INDEX) => ({
  codehash: NFT_V3_CODE_HASH,
  genesis: form === 'raw' ? fx.genesisHash.toString('hex') : fx.queryGenesis,
  tokenIndex,
});

test('a raw-genesisHash target (what Metalet sell rows carry) resolves without locating the NFT', async () => {
  loaded();
  const { fx, listed } = await listedFixture();
  const upstream = createUpstream(fx);

  const resolved = await resolver.resolveMarketV2ListingForToken(upstream.options, targetFor(fx, 'raw'));

  assert.deepEqual(resolved.listing, { txId: txIdOf(listed.fundingTx), outputIndex: 0 });
  assert.equal(resolved.rawGenesisHash, fx.genesisHash.toString('hex'));
  assert.deepEqual(upstream.calls, [`${OPENAPI}/contract/nft/sell/genesis/${NFT_V3_CODE_HASH}/${fx.genesisHash.toString('hex')}/utxo?tokenIndex=${TOKEN_INDEX}`]);
});

test('an indexer-genesis target locates the NFT first and keys the listing by the raw form read from its script', async () => {
  loaded();
  const { fx, listed } = await listedFixture();
  const upstream = createUpstream(fx);

  const resolved = await resolver.resolveMarketV2ListingForToken(upstream.options, targetFor(fx, 'indexer'));

  assert.deepEqual(resolved.listing, { txId: txIdOf(listed.fundingTx), outputIndex: 0 });
  const urls = upstream.calls.map((url) => url.replace(/[0-9a-f]{64}/g, '<txid>'));
  assert.deepEqual(urls, [
    // 1. the sell lookup by the indexer form is empty,
    `${OPENAPI}/contract/nft/sell/genesis/${NFT_V3_CODE_HASH}/${fx.queryGenesis}/utxo?tokenIndex=${TOKEN_INDEX}`,
    // 2. the locked NFT is located by token at the listing contract address,
    `${OPENAPI}/contract/nft/genesis/${NFT_V3_CODE_HASH}/${fx.queryGenesis}/utxo?tokenIndex=${TOKEN_INDEX}`,
    // 3. its creating tx is read and the raw genesisHash taken from the script,
    `${METALET}/wallet-api/v4/mvc/tx/raw?net=livenet&txId=<txid>`,
    // 4. the listing is looked up by that raw form.
    `${OPENAPI}/contract/nft/sell/genesis/${NFT_V3_CODE_HASH}/${fx.genesisHash.toString('hex')}/utxo?tokenIndex=${TOKEN_INDEX}`,
  ]);
});

for (const form of ['indexer', 'raw']) {
  test(`list → resolve → cancelSell through the production locator with a ${form}-form genesis`, async () => {
    loaded();
    const { fx, listed } = await listedFixture();
    const upstream = createUpstream(fx);
    const target = targetFor(fx, form);

    const resolved = await resolver.resolveMarketV2ListingForToken(upstream.options, target);
    assert.deepEqual(resolved.listing, { txId: txIdOf(listed.fundingTx), outputIndex: 0 });

    const cancelled = await mv2.buildMarketV2CancelTxs({
      reader: resolver.createMarketV2ChainReader(upstream.options),
      sellerKey: fx.keys.seller,
      sellerAddress: fx.addresses.seller,
      listing: resolved.listing,
      feeRate: fx.feeRate,
      fundingUtxos: fx.giveSpace(fx.addresses.seller, 2, 400_000_000),
      locateLockedNft: resolver.createLockedNftLocator(upstream.options),
      expected: target,
    });
    registerPair(fx, cancelled);

    // The NFT is back with the seller and the listing is spent.
    assert.equal(fx.nftScriptOwnerOf().toString('hex'), hash160Of(fx.addresses.seller));
    assert.equal(await resolver.resolveMarketV2ListingForToken(upstream.options, target), null);
  });
}

test('list → resolve → buy through the production locator; ask + platform fee come from the script', async () => {
  loaded();
  const { fx, listed } = await listedFixture({ bps: 250 });
  const upstream = createUpstream(fx);

  const resolved = await resolver.resolveMarketV2ListingForToken(upstream.options, targetFor(fx, 'raw'));
  const bought = await mv2.buildMarketV2SpaceBuyTxs({
    reader: resolver.createMarketV2ChainReader(upstream.options),
    buyerKey: fx.keys.buyer,
    buyerAddress: fx.addresses.buyer,
    listing: resolved.listing,
    feeRate: fx.feeRate,
    fundingUtxos: fx.giveSpace(fx.addresses.buyer, 2, 400_000_000),
    locateLockedNft: resolver.createLockedNftLocator(upstream.options),
    expected: { ...targetFor(fx, 'raw'), sellerAddress: fx.addresses.seller, priceSats: 100_000_000n },
    maxTotalSpendSats: 102_500_000n,
  });
  registerPair(fx, bought);

  // The NFT is with the buyer (findable at the buyer's address) and the
  // listing is gone under either genesis form.
  assert.deepEqual(
    await resolver.locateNftV3Utxo(upstream.options, targetFor(fx, 'indexer'), fx.addresses.buyer),
    await fx.findNftUtxo(),
  );
  assert.equal(fx.nftScriptOwnerOf().toString('hex'), hash160Of(fx.addresses.buyer));
  assert.equal(await resolver.resolveMarketV2ListingForToken(upstream.options, targetFor(fx, 'indexer')), null);
  assert.equal(await resolver.resolveMarketV2ListingForToken(upstream.options, targetFor(fx, 'raw')), null);
});

function hash160Of(address) {
  return Buffer.from(mc.mvc.Address.fromString(address).hashBuffer).toString('hex');
}

test('an unlisted token resolves to null and the sell lookup is never keyed by a different collection', async () => {
  loaded();
  const { fx } = await listedFixture();
  const upstream = createUpstream(fx);

  // Another token of the same collection has no listing. The resolver cannot
  // tell which form a 40-hex genesis is in, so it also tries it as the indexer
  // form; nothing is found and no script is ever read.
  const raw = fx.genesisHash.toString('hex');
  assert.equal(await resolver.resolveMarketV2ListingForToken(upstream.options, targetFor(fx, 'raw', '803')), null);
  assert.deepEqual(upstream.calls, [
    `${OPENAPI}/contract/nft/sell/genesis/${NFT_V3_CODE_HASH}/${raw}/utxo?tokenIndex=803`,
    `${OPENAPI}/contract/nft/genesis/${NFT_V3_CODE_HASH}/${raw}/utxo?tokenIndex=803`,
  ]);

  // A genesis that belongs to no collection resolves nothing either.
  const other = 'ab'.repeat(20);
  upstream.calls.length = 0;
  assert.equal(await resolver.resolveMarketV2ListingForToken(upstream.options, { codehash: NFT_V3_CODE_HASH, genesis: other, tokenIndex: TOKEN_INDEX }), null);
  assert.deepEqual(upstream.calls, [
    `${OPENAPI}/contract/nft/sell/genesis/${NFT_V3_CODE_HASH}/${other}/utxo?tokenIndex=${TOKEN_INDEX}`,
    `${OPENAPI}/contract/nft/genesis/${NFT_V3_CODE_HASH}/${other}/utxo?tokenIndex=${TOKEN_INDEX}`,
  ]);
});

test('the resolver refuses an indexer that answers with another token than the one asked for', async () => {
  loaded();
  const { fx } = await listedFixture();
  const upstream = createUpstream(fx, { mixedUpIndex: true });

  await assert.rejects(
    () => resolver.resolveMarketV2ListingForToken(upstream.options, targetFor(fx, 'indexer', '999')),
    /token index mismatch \(expected 999, on-chain token is 802\)/,
  );
});

test('findHeldNftUtxoViaMetalet accepts the raw genesisHash through sensibleId and rejects other collections', async () => {
  loaded();
  const { fx, listed } = await listedFixture();
  const upstream = createUpstream(fx);
  // The NFT sits at the listing contract address, which Metalet reports as the row address.
  const locked = await fx.findNftUtxo();
  const contractAddress = listed.listing.contractAddress;

  for (const genesis of [fx.queryGenesis, fx.genesisHash.toString('hex'), '']) {
    const found = await workerApi.findHeldNftUtxoViaMetalet(contractAddress, { codehash: NFT_V3_CODE_HASH, genesis, tokenIndex: TOKEN_INDEX }, upstream.options);
    assert.deepEqual({ txId: found.txId, outputIndex: found.outputIndex }, locked, `genesis "${genesis}" must match`);
  }
  assert.equal(await workerApi.findHeldNftUtxoViaMetalet(contractAddress, { codehash: NFT_V3_CODE_HASH, genesis: 'ab'.repeat(20), tokenIndex: TOKEN_INDEX }, upstream.options), null);
  assert.equal(await workerApi.findHeldNftUtxoViaMetalet(contractAddress, { codehash: NFT_V3_CODE_HASH, genesis: fx.genesisHash.toString('hex'), tokenIndex: '999' }, upstream.options), null);
});

test('createLockedNftLocator uses open-api-mvc as a fallback for the indexer genesis only', async () => {
  loaded();
  const { fx, listed } = await listedFixture();
  const locked = await fx.findNftUtxo();
  const base = {
    contractAddress: listed.listing.contractAddress,
    contractHash: listed.listing.contractHash,
    codehash: NFT_V3_CODE_HASH,
    genesisHash: fx.genesisHash.toString('hex'),
    tokenIndex: TOKEN_INDEX,
  };

  // Metalet down, indexer genesis: the open-api fallback finds the locked NFT.
  const degraded = createUpstream(fx, { failMetalet: true });
  assert.deepEqual(
    await resolver.createLockedNftLocator(degraded.options)({ ...base, queryGenesis: fx.queryGenesis }),
    locked,
  );
  // Metalet down, raw genesis: there is no fallback, so the failure is reported instead of "not found".
  await assert.rejects(
    () => resolver.createLockedNftLocator(degraded.options)({ ...base, queryGenesis: '' }),
    /ECONNRESET|MVC upstream request failed/,
  );

  // Metalet up: both forms resolve at the contract address.
  const healthy = createUpstream(fx);
  const locator = resolver.createLockedNftLocator(healthy.options);
  assert.deepEqual(await locator({ ...base, queryGenesis: fx.queryGenesis }), locked);
  assert.deepEqual(await locator({ ...base, queryGenesis: '' }), locked);
  // The NFT is not at some other address.
  assert.equal(await locator({ ...base, contractAddress: fx.addresses.buyer, queryGenesis: '' }), null);
});

test('getMvcNftChainListing reads ask, platform fee and seller from the listing script (default deps, mocked network)', async () => {
  loaded();
  const { fx, listed } = await listedFixture({ bps: 250 });
  const upstream = createUpstream(fx);
  const originalFetch = global.fetch;
  global.fetch = upstream.fetchImpl;
  try {
    // 2.5% of a 100 SPACE ask, as baked into the listing.
    const expected = {
      txId: txIdOf(listed.fundingTx),
      outputIndex: 0,
      kind: 'space',
      sellerAddress: fx.addresses.seller,
      price: 100_000_000,
      feeSats: 2_500_000,
    };
    assert.deepEqual(await mvcNftService.getMvcNftChainListing(NFT_V3_CODE_HASH, fx.genesisHash.toString('hex'), TOKEN_INDEX), expected);
    assert.deepEqual(await mvcNftService.getMvcNftChainListing(NFT_V3_CODE_HASH, fx.queryGenesis, TOKEN_INDEX), expected);

    // The listing output is the only thing a read-only caller needs; an
    // FT-priced listing reports the SPACE ask as 0.
    const cancelled = await mv2.buildMarketV2CancelTxs({
      reader: resolver.createMarketV2ChainReader(upstream.options),
      sellerKey: fx.keys.seller,
      sellerAddress: fx.addresses.seller,
      listing: { txId: txIdOf(listed.fundingTx), outputIndex: 0 },
      feeRate: fx.feeRate,
      fundingUtxos: fx.giveSpace(fx.addresses.seller, 2, 400_000_000),
      locateLockedNft: resolver.createLockedNftLocator(upstream.options),
      expected: targetFor(fx, 'raw'),
    });
    registerPair(fx, cancelled);
    assert.equal(await mvcNftService.getMvcNftChainListing(NFT_V3_CODE_HASH, fx.queryGenesis, TOKEN_INDEX), null);
  } finally {
    global.fetch = originalFetch;
  }
});

test('getMvcNftChainListing reports an FT-priced listing as kind "ft" with a 0 SPACE ask', async () => {
  loaded();
  const fx = createMarketV2Fixture();
  const sellerHash = Buffer.from(mc.mvc.Address.fromString(fx.addresses.seller).hashBuffer);
  const nftData = mv2.parseNftDataPart(fx.nftScript);
  const ftListing = SDK.createNftSellForTokenV2Instance({
    salt: Buffer.alloc(8, 11),
    feeAmount: 5_000_000n,
    feeAddr: sellerHash,
    tokenAmount: 50_000_000n,
    tokenID: Buffer.alloc(20, 0xbb),
    tokenCodeHash: Buffer.from(SDK.FT_V3_CODE_HASH, 'hex'),
    sellerAddr: sellerHash,
    tokenIndex: nftData.tokenIndex,
    nftGenesis: Buffer.from(nftData.genesisHash),
    nftID: mv2.getNftID(fx.nftScript),
    nftCodeHash: Buffer.from(NFT_V3_CODE_HASH, 'hex'),
  });
  // Only the listing output matters to a read-only caller; the NFT is not moved.
  const fundTx = mv2.newMarketV2Tx();
  const fundInputs = [mv2.addP2pkhInput(fundTx, fx.giveSpace(fx.addresses.seller, 1, 100_000)[0])];
  mv2.addTxOutput(fundTx, ftListing.lockingScript.toBuffer(), 546);
  mv2.addTxOutput(fundTx, mv2.p2pkhScriptFromAddress(fx.addresses.seller).toBuffer(), 0);
  mv2.finalizeTxFee({
    tx: fundTx,
    changeOutputIndex: 1,
    feeRate: fx.feeRate,
    minChange: 546,
    reapplyUnlocking: () => mv2.signP2pkhInputs(fundTx, fundInputs, fx.keys.seller),
  });
  fx.register(fundTx);
  const upstream = createUpstream(fx);
  const originalFetch = global.fetch;
  global.fetch = upstream.fetchImpl;
  try {
    assert.deepEqual(await mvcNftService.getMvcNftChainListing(NFT_V3_CODE_HASH, fx.genesisHash.toString('hex'), TOKEN_INDEX), {
      txId: txIdOf(fundTx),
      outputIndex: 0,
      kind: 'ft',
      sellerAddress: fx.addresses.seller,
      price: 0,
      feeSats: 5_000_000,
    });
  } finally {
    global.fetch = originalFetch;
  }
});
