import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

let mvcNftService;
try {
  mvcNftService = require('../dist-electron/main/services/mvcNftService.js');
} catch {
  mvcNftService = null;
}

function createStore() {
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

const SELL_TXID = 'a'.repeat(64);
const BUYER_TXID = 'b'.repeat(64);

test('normalizeMvcNftSellOrderRow maps the live wallet-api sell row (mainnet 2026-10-28 shape)', () => {
  assert.ok(mvcNftService, 'mvcNftService should be compiled');
  // Verbatim shape captured from
  // /wallet-api/v4/mvc/address/contract/nft/sell/utxo-list during the S2
  // live-fire listing of #5421: camelCase keys, no outputIndex, no price.
  const row = {
    address: '1AxUdSkVdDyDreYSYVoDRFeyS1pvQdvcJx',
    txId: SELL_TXID,
    codeHash: 'e205939ad9956673ce7da9fbd40514b30f66dc35',
    genesis: '005d69cba8c80e6978157e146f998c21288a9d49',
    tokenIndex: 5421,
    satoshi: 2032,
    satoshiString: '2032',
    height: -1,
    sensibleId: '4e7a7d3e3e748c09f1eff46fe504c5fdc389014eab3e316685004d770225ea5300000000',
    metaTxId: '75deacd324703979a5024dea3549666cc6146a022cccc1c103f21a031aacd78f',
    tokenSupply: 9560,
    flag: '0',
    name: 'MetaBot Avatar - Legs 8',
    icon: 'metafile://00d03bb3ae744bc1a8a233ab7bec728e5552efedc25eecbbbd4e284741b7172f.png',
    seriesName: 'MetaBot Avatar',
  };
  const order = mvcNftService.normalizeMvcNftSellOrderRow(row);
  assert.equal(order.address, '1AxUdSkVdDyDreYSYVoDRFeyS1pvQdvcJx');
  assert.equal(order.txId, SELL_TXID);
  // No txIndex on the wire: the NftManager places the sell-contract output at
  // vout 0, cross-checked against open-api-mvc txIndex during the drill.
  assert.equal(order.outputIndex, 0);
  assert.equal(order.tokenIndex, '5421');
  assert.equal(order.satoshis, 2032);
  assert.equal(order.priceSats, undefined, 'ask price is not exposed by this endpoint');
  assert.equal(order.isReady, undefined, 'IsReady is absent on this endpoint');
  assert.equal(order.height, undefined, 'unconfirmed rows must not report height 0');
  assert.equal(order.name, 'MetaBot Avatar - Legs 8');
  assert.equal(order.seriesName, 'MetaBot Avatar');
});

test('normalizeMvcNftSellOrderRow maps a live Market V2 listing row (mainnet 2026-12-29)', () => {
  assert.ok(mvcNftService);
  // Verbatim shape captured from
  // /wallet-api/v4/mvc/address/contract/nft/sell/utxo-list for a listed NFT v3
  // token: camelCase `price` (ask in sats), 546-sat listing output, and the
  // RAW on-chain genesisHash in `genesis` (not the indexer genesis).
  const row = {
    address: '14yePArZwFA26GuUn4anYxCUTJzgeFdyhT',
    contractAddress: '1QHtzCe7FTGaUB5NuyxLdetNDMgg3KzvV7',
    txId: '6958c04537eba38a4313664b74ce59fda4dc18f8ac687bc9aee8fbb134ffb348',
    codeHash: '6d21e1b3cfe22730b567489c003e96e22a23388b',
    genesis: '951a8a7ef279d76462e89b8e911e7e55a4682adb',
    tokenIndex: 4697,
    price: 1000000000,
    satoshi: 546,
    satoshiString: '546',
    height: 205056,
    flag: '0',
    issuerAddress: '--',
    issuerName: '',
    issueTime: 0,
  };
  const order = mvcNftService.normalizeMvcNftSellOrderRow(row);
  assert.equal(order.txId, row.txId);
  assert.equal(order.outputIndex, 0, 'the listing is output 0 of its funding tx');
  assert.equal(order.priceSats, 1000000000);
  assert.equal(order.satoshis, 546);
  assert.equal(order.contractAddress, row.contractAddress);
  assert.equal(order.genesis, row.genesis);
  assert.equal(order.tokenIndex, '4697');
  assert.equal(order.isReady, undefined, 'Market V2 rows carry no isReady flag');
  assert.equal(order.height, 205056);
});

test('normalizeMvcNftSellOrderRow rejects rows without a valid txid', () => {
  assert.ok(mvcNftService);
  assert.equal(mvcNftService.normalizeMvcNftSellOrderRow({ txId: 'nothex', txIndex: 0 }), null);
  assert.equal(mvcNftService.normalizeMvcNftSellOrderRow({}), null);
});

test('normalizeMvcNftSellOrderRow accepts explicit txIndex and IsReady variants', () => {
  assert.ok(mvcNftService);
  const base = { txId: BUYER_TXID, txIndex: '1' };
  assert.equal(mvcNftService.normalizeMvcNftSellOrderRow(base).outputIndex, 1);
  assert.equal(mvcNftService.normalizeMvcNftSellOrderRow({ ...base, IsReady: 'true' }).isReady, true);
  assert.equal(mvcNftService.normalizeMvcNftSellOrderRow({ ...base, IsReady: 1 }).isReady, true);
  assert.equal(mvcNftService.normalizeMvcNftSellOrderRow({ ...base, IsReady: 'false' }).isReady, false);
  const confirmed = mvcNftService.normalizeMvcNftSellOrderRow({ ...base, height: 196051, Price: '100000' });
  assert.equal(confirmed.height, 196051);
  assert.equal(confirmed.priceSats, 100000, 'Price is honored when a richer row carries it');
});

test('getMvcNftSellOrders filters malformed rows and reports the count', async () => {
  assert.ok(mvcNftService);
  const orders = await mvcNftService.getMvcNftSellOrders('1Addr', {
    fetchSellUtxoList: async () => [
      { txId: SELL_TXID, address: '1Seller', tokenIndex: 5421, satoshi: 2032 },
      { txId: 'bad', txIndex: 1 },
    ],
  });
  assert.equal(orders.count, 1);
  assert.equal(orders.orders[0].txId, SELL_TXID);
});

function buildTradeDeps(overrides = {}) {
  const calls = { builds: [], broadcasts: [] };
  const deps = {
    buildTradeRawTx: async (_store, params) => {
      calls.builds.push(params);
      return {
        funding_raw_tx: 'FUNDING_HEX',
        funding_txid: 'fundingtxid',
        raw_tx: 'FINAL_HEX',
        txid: 'finaltxid',
        funding_spent_outpoints: ['aa'.repeat(32) + ':0'],
        spent_outpoints: ['aa'.repeat(32) + ':0', 'bb'.repeat(32) + ':1'],
        listing: { txId: BUYER_TXID, outputIndex: 0 },
        listing_kind: 'space',
        price_sats: '100000',
        fee_sats: '0',
      };
    },
    broadcastTx: async (rawTx) => {
      calls.broadcasts.push(rawTx);
      return 'broadcast-' + calls.broadcasts.length;
    },
    ...overrides,
  };
  return { deps, calls };
}

function sellInput(overrides = {}) {
  return {
    metabotId: 1,
    action: 'sell',
    genesis: '005d69cba8c80e6978157e146f998c21288a9d49',
    codehash: 'e205939ad9956673ce7da9fbd40514b30f66dc35',
    tokenIndex: '5421',
    priceSats: 100000,
    feeRate: 2,
    ...overrides,
  };
}

test('executeMvcNftTrade broadcasts stage 1 then stage 2 and returns both txids', async () => {
  assert.ok(mvcNftService);
  const { deps, calls } = buildTradeDeps();
  const result = await mvcNftService.executeMvcNftTrade(createStore(), sellInput(), deps);
  assert.deepEqual(calls.broadcasts, ['FUNDING_HEX', 'FINAL_HEX']);
  assert.equal(result.txId, 'finaltxid');
  assert.equal(result.fundingTxId, 'fundingtxid');
  assert.equal(result.action, 'sell');
  assert.equal(result.rawTx, 'FINAL_HEX');
});

test('executeMvcNftTrade rejects sell prices below the IDBots listing floor before building', async () => {
  assert.ok(mvcNftService);
  const { deps, calls } = buildTradeDeps();
  await assert.rejects(
    () => mvcNftService.executeMvcNftTrade(createStore(), sellInput({ priceSats: 21999 }), deps),
    /22000/,
  );
  assert.equal(calls.builds.length, 0, 'no worker build should happen for an invalid price');
});

test('executeMvcNftTrade rebuilds with excluded funding outpoints when stage 1 hits a stale-input broadcast', async () => {
  assert.ok(mvcNftService);
  let broadcastCount = 0;
  const { deps, calls } = buildTradeDeps({
    broadcastTx: async (rawTx) => {
      broadcastCount += 1;
      calls.broadcasts.push(rawTx);
      if (broadcastCount === 1) throw new Error('missing inputs for stale utxo');
      return 'broadcast';
    },
  });
  const result = await mvcNftService.executeMvcNftTrade(createStore(), sellInput(), deps);
  assert.equal(result.txId, 'finaltxid');
  assert.equal(calls.builds.length, 2, 'stage-1 retryable failure must rebuild the pair');
  assert.deepEqual(
    calls.builds[1].excludeOutpoints,
    ['aa'.repeat(32) + ':0'],
    'the second build must exclude the funding tx wallet inputs',
  );
  assert.deepEqual(calls.broadcasts, ['FUNDING_HEX', 'FUNDING_HEX', 'FINAL_HEX']);
});

test('executeMvcNftTrade re-broadcasts the same stage-2 hex on retryable stage-2 failures', async () => {
  assert.ok(mvcNftService);
  let broadcastCount = 0;
  const { deps, calls } = buildTradeDeps({
    broadcastTx: async (rawTx) => {
      broadcastCount += 1;
      calls.broadcasts.push(rawTx);
      if (broadcastCount === 2) throw new Error('inputs missing/spent (stage-2 not indexed yet)');
      return 'broadcast';
    },
  });
  const result = await mvcNftService.executeMvcNftTrade(createStore(), sellInput(), deps);
  assert.equal(result.txId, 'finaltxid');
  assert.equal(calls.builds.length, 1, 'stage-2 retries must NOT rebuild (stage 1 is already broadcast)');
  assert.deepEqual(
    calls.broadcasts,
    ['FUNDING_HEX', 'FINAL_HEX', 'FINAL_HEX'],
    'funding broadcasts once; the same stage-2 hex goes out again after the retryable failure',
  );
});

test('executeMvcNftTrade preserves the stage-2 hex in the error when stage 2 fails for good', async () => {
  assert.ok(mvcNftService);
  const { deps, calls } = buildTradeDeps({
    broadcastTx: async (rawTx) => {
      calls.broadcasts.push(rawTx);
      if (rawTx === 'FINAL_HEX') throw new Error('tx-already-in-chain absurd rejection');
      return 'broadcast';
    },
  });
  await assert.rejects(
    () => mvcNftService.executeMvcNftTrade(createStore(), sellInput(), deps),
    (error) => {
      const message = String(error?.message || error);
      return message.includes('fundingtxid') && message.includes('FINAL_HEX');
    },
    'the error must carry the funding txid and the preserved stage-2 hex',
  );
  assert.equal(calls.builds.length, 1);
});

test('executeMvcNftTrade validates the listing reference for buy', async () => {
  assert.ok(mvcNftService);
  const { deps, calls } = buildTradeDeps();
  await assert.rejects(
    () => mvcNftService.executeMvcNftTrade(
      createStore(),
      sellInput({ action: 'buy', priceSats: undefined, listing: { txId: 'bad', outputIndex: 0 } }),
      deps,
    ),
    /listing\.txId/,
  );
  assert.equal(calls.builds.length, 0);
});

test('executeMvcNftTrade forwards the listing and its expectations to the builder for buy and cancelSell', async () => {
  assert.ok(mvcNftService);
  const { deps, calls } = buildTradeDeps();
  const listing = { txId: BUYER_TXID, outputIndex: 0 };
  const buy = sellInput({ action: 'buy', priceSats: undefined, listing, expectedPriceSats: 100000, expectedSellerAddress: '1Seller', maxTotalSpendSats: 102500 });
  const result = await mvcNftService.executeMvcNftTrade(createStore(), buy, deps);
  assert.equal(calls.builds[0].action, 'buy');
  assert.deepEqual(calls.builds[0].listing, listing);
  assert.equal(calls.builds[0].expectedPriceSats, 100000);
  assert.equal(calls.builds[0].expectedSellerAddress, '1Seller');
  assert.equal(calls.builds[0].maxTotalSpendSats, 102500, 'the buyer ceiling must reach the signer');
  // Additive result fields come straight from the builder result.
  assert.deepEqual(result.listing, { txId: BUYER_TXID, outputIndex: 0 });
  assert.equal(result.listingKind, 'space');
  assert.equal(result.priceSats, '100000');
  assert.equal(result.feeSats, '0');

  const cancel = sellInput({ action: 'cancelSell', priceSats: undefined, listing, expectedPriceSats: 100000 });
  const cancelled = await mvcNftService.executeMvcNftTrade(createStore(), cancel, deps);
  assert.equal(calls.builds[1].action, 'cancelSell');
  assert.deepEqual(calls.builds[1].listing, listing);
  assert.equal(calls.builds[1].expectedPriceSats, 100000);
  assert.equal(calls.builds[1].expectedSellerAddress, undefined);
  assert.equal(calls.builds[1].maxTotalSpendSats, undefined, 'the spend ceiling is a buy-only field');
  assert.equal(cancelled.action, 'cancelSell');
});

test('executeMvcNftTrade omits the listing so the worker resolves it, and rejects bad ceilings', async () => {
  assert.ok(mvcNftService);
  const { deps, calls } = buildTradeDeps();
  await mvcNftService.executeMvcNftTrade(createStore(), sellInput({ action: 'buy', priceSats: undefined }), deps);
  assert.equal(calls.builds[0].listing, undefined);
  assert.equal(calls.builds[0].expectedPriceSats, undefined);

  for (const bad of [{ maxTotalSpendSats: 0 }, { maxTotalSpendSats: -5 }, { maxTotalSpendSats: 1.5 }, { expectedPriceSats: 0 }]) {
    await assert.rejects(
      () => mvcNftService.executeMvcNftTrade(createStore(), sellInput({ action: 'buy', priceSats: undefined, ...bad }), deps),
      /must be a positive integer/,
    );
  }
  assert.equal(calls.builds.length, 1, 'invalid ceilings must fail before any build');
});

test('getMvcNftChainListing normalizes its arguments and returns the resolved listing', async () => {
  assert.ok(mvcNftService);
  const seen = [];
  const chainListing = {
    txId: BUYER_TXID,
    outputIndex: 0,
    kind: 'space',
    sellerAddress: '14yePArZwFA26GuUn4anYxCUTJzgeFdyhT',
    price: 1000000000,
    feeSats: 25000000,
  };
  const deps = { resolveChainListing: async (...args) => { seen.push(args); return chainListing; } };
  assert.deepEqual(await mvcNftService.getMvcNftChainListing('6D21E1B3CFE22730B567489C003E96E22A23388B', ' 951a8a7ef279d76462e89b8e911e7e55a4682adb ', '04697', deps), chainListing);
  assert.deepEqual(seen, [['6d21e1b3cfe22730b567489c003e96e22a23388b', '951a8a7ef279d76462e89b8e911e7e55a4682adb', '04697']]);
  assert.equal(await mvcNftService.getMvcNftChainListing('6d21e1b3', '951a8a7e', '4697', { resolveChainListing: async () => null }), null);
  await assert.rejects(() => mvcNftService.getMvcNftChainListing('6d21e1b3', '951a8a7e', 'x', deps), /tokenIndex/);
  await assert.rejects(() => mvcNftService.getMvcNftChainListing('', '951a8a7e', '1', deps), /codehash and genesis/);
});

test('buildMvcNftTradeRawTx sends the Market V2 worker payload and summarizes the listing fields', async () => {
  const walletRawTxService = require('../dist-electron/main/services/walletRawTxService.js');
  const { createMarketV2Fixture } = await import('./harness/mvcNftMarketV2Fixture.mjs');
  // Any two valid txs do: the summary only parses them for ids / spent outpoints.
  const [fundingHex, finalHex] = [...createMarketV2Fixture().txs.values()];
  const seen = [];
  const stub = (action) => async (params) => {
    seen.push({ action, params });
    return {
      txHex: finalHex,
      txid: 'd'.repeat(64),
      fundingTxHex: fundingHex,
      fundingTxid: 'f'.repeat(64),
      fundingSpentOutpoints: ['aa'.repeat(32) + ':0'],
      spentOutpoints: ['bb'.repeat(32) + ':1'],
      listing: { txId: 'cc'.repeat(32), outputIndex: 0 },
      listingKind: 'space',
      priceSats: '100000',
      feeSats: '0',
    };
  };
  const deps = {
    runMvcNftSellRawTxWorker: stub('sell'),
    runMvcNftCancelSellRawTxWorker: stub('cancelSell'),
    runMvcNftBuyRawTxWorker: stub('buy'),
  };
  const base = { metabotId: 1, genesis: '6ACA98FC4CFF5CA8890BAC9335B56960EC80AE75', codehash: '6D21E1B3CFE22730B567489C003E96E22A23388B', tokenIndex: '4697', feeRate: 1 };

  const sold = await walletRawTxService.buildMvcNftTradeRawTx(createStore(), {
    ...base,
    action: 'sell',
    priceSats: 100_000_000,
    platformFee: { address: '1FeeAddr', bps: 250 },
    excludeOutpoints: ['AA'.repeat(32) + ':0'],
  }, deps);
  assert.equal(seen[0].action, 'sell');
  assert.equal(seen[0].params.priceSats, 100_000_000);
  assert.deepEqual(seen[0].params.platformFee, { address: '1FeeAddr', bps: 250 });
  assert.equal(seen[0].params.genesis, base.genesis.toLowerCase(), 'identity values reach the worker in canonical lower case');
  assert.equal(seen[0].params.codehash, base.codehash.toLowerCase());
  assert.equal('listing' in seen[0].params, false, 'sell takes no listing');
  // The worker output contract is kept, with the Market V2 fields added.
  assert.deepEqual(sold, {
    funding_raw_tx: fundingHex,
    funding_txid: 'f'.repeat(64),
    raw_tx: finalHex,
    txid: 'd'.repeat(64),
    funding_spent_outpoints: ['aa'.repeat(32) + ':0'],
    spent_outpoints: ['bb'.repeat(32) + ':1'],
    listing: { txId: 'cc'.repeat(32), outputIndex: 0 },
    listing_kind: 'space',
    price_sats: '100000',
    fee_sats: '0',
  });

  const listing = { txId: 'CC'.repeat(32), outputIndex: 0 };
  const bought = await walletRawTxService.buildMvcNftTradeRawTx(createStore(), {
    ...base,
    action: 'buy',
    listing,
    expectedPriceSats: 100000,
    expectedSellerAddress: '1Seller',
    maxTotalSpendSats: 102500,
  }, deps);
  assert.equal(seen[1].action, 'buy');
  assert.deepEqual(seen[1].params.listing, { txId: 'cc'.repeat(32), outputIndex: 0 }, 'the listing outpoint is normalized for the worker');
  assert.equal(seen[1].params.expectedPriceSats, 100000);
  assert.equal(seen[1].params.expectedSellerAddress, '1Seller');
  assert.equal(seen[1].params.maxTotalSpendSats, 102500);
  assert.deepEqual(seen[1].params.excludeOutpoints, []);
  assert.equal(bought.txid, 'd'.repeat(64));

  // Bad references fail before any worker runs.
  for (const bad of [{ listing: { txId: 'nothex', outputIndex: 0 } }, { listing: { txId: 'c'.repeat(64), outputIndex: -1 } }, { listing: { txId: 'c'.repeat(64) } }]) {
    await assert.rejects(
      () => walletRawTxService.buildMvcNftTradeRawTx(createStore(), { ...base, action: 'cancelSell', ...bad }, deps),
      /listing\.txId/,
    );
  }
  assert.equal(seen.length, 2);
});

test('buildMvcNftTradeRawTxWorker derives MVC wallet from stored BIP44 path (supports coinType 236)', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const workerSource = fs.readFileSync(
    path.join(process.cwd(), 'src/main/libs/buildMvcNftTradeRawTxWorker.ts'),
    'utf8',
  );
  assert.match(workerSource, /getMvcWalletFromPath\(mnemonic,\s*pathStr\)/);
  assert.doesNotMatch(workerSource, /\bgetMvcWallet\(/);
});

