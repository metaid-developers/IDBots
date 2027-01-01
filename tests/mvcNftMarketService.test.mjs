// tests/mvcNftMarketService.test.mjs — the metaid.market NFT market service
// (offline: the market API, the chain reads and the signer are all stand-ins).
//
// The service runs a trade as a market draft: the service builds, the host
// AUDITS the unsigned transactions, signs the wallet's own inputs, and the
// market finalizes. These tests pin the draft loop end to end — payloads sent
// to the market, "audit before sign" on every round, what is carried from one
// round to the next, and every refusal that must happen before a signature —
// plus the read-side helpers.
//
// Run: node --test tests/mvcNftMarketService.test.mjs   (after compile:electron)
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { NFT_V3_CODE_HASH } from './harness/mvcNftMarketV2Fixture.mjs';
import {
  buyFixture,
  blindboxFtFixture,
  blindboxSpaceFixture,
  cancelFixture,
  fxAddress,
  ftBuyFixture,
  listRequests,
  listedFixture,
  p2pkh,
  refundFixture,
  unsigned,
  withOutputScript,
} from './harness/mvcNftMarketDraftFixtures.mjs';

const require = createRequire(import.meta.url);
const {
  MvcNftMarketService,
  MvcNftMarketTradeFailure,
  formatNftMarketError,
  parseNftMarketOutpoint,
  parseNftMarketPriceToRaw,
} = require('../dist-electron/main/services/mvcNftMarketService.js');
const { MvcNftMarketApiError, calcNftMarketBuyerFee, displayUnitsToRaw } = require('../dist-electron/main/services/mvcNftMarketClient.js');

const PUBLIC_KEY = `02${'11'.repeat(32)}`;
const SPACE = { key: 'SPACE', symbol: 'SPACE', kind: 'space', codeHash: '', tokenId: '', decimals: 8, enabled: 1 };

const collectionOf = (fx, overrides = {}) => ({
  codeHash: NFT_V3_CODE_HASH, genesis: fx.queryGenesis, name: 'Fixture Collection', allowedCurrencies: [], ...overrides,
});

/**
 * A market API stand-in. `state.finalize` is the queue of finalize answers; `state.prepare[action]` the first draft.
 * Unless `state.collections` says otherwise the market knows exactly one collection — the fixture's.
 */
function stubMarket(state, fx) {
  const calls = { prepare: [], finalize: [], sign: [], read: [], cancel: [] };
  const collections = () => state.collections ?? [collectionOf(fx)];
  const market = {
    getHome: async () => ({ banners: [], collections: collections() }),
    getCurrencies: async () => ({ currencies: state.currencies ?? [SPACE], feeBps: state.config.feeBps, feeMinUnits: state.config.feeMinUnits }),
    getConfig: async () => state.config,
    getCollection: async (genesis) => {
      const collection = collections().find((col) => col.genesis === genesis);
      if (!collection) throw new MvcNftMarketApiError('collection not found', { code: 404, httpStatus: 404 });
      return collection;
    },
    getListings: async (params) => {
      calls.read.push(['getListings', params]);
      return state.listings ? state.listings(params) : { items: [], total: 0 };
    },
    getItem: async (genesis, tokenIndex) => {
      calls.read.push(['getItem', genesis, tokenIndex]);
      const item = typeof state.item === 'function' ? state.item(genesis, tokenIndex) : state.item;
      if (!item) throw new MvcNftMarketApiError('item not found', { code: 404, httpStatus: 404 });
      return item;
    },
    getWallet: async (params) => {
      calls.read.push(['getWallet', params]);
      return state.wallet ?? { owned: [], listings: [], deposits: [] };
    },
    finalize: async (payload) => {
      calls.finalize.push(payload);
      const next = state.finalize.shift();
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next() : next;
    },
    // ---- blind boxes ----
    getBlindboxList: async (params) => {
      calls.read.push(['getBlindboxList', params]);
      return { boxes: state.blindboxes ?? [], total: (state.blindboxes ?? []).length };
    },
    getBlindboxConfig: async () => ({ enabled: true, saleFeeBps: 500, platformFeeAddress: state.blindbox?.platform ?? '' }),
    getBlindboxDetail: async (boxId) => {
      calls.read.push(['getBlindboxDetail', boxId]);
      const box = (state.blindboxes ?? []).find((entry) => String(entry.id) === String(boxId));
      if (!box) throw new MvcNftMarketApiError('blindbox not found', { code: 404, httpStatus: 404 });
      return typeof box === 'function' ? box() : box;
    },
    getBlindboxActivity: async (boxId) => {
      calls.read.push(['getBlindboxActivity', boxId]);
      return state.blindbox?.activity ?? [];
    },
    getMyBlindboxOrders: async (params) => {
      calls.read.push(['getMyBlindboxOrders', params]);
      return { orders: state.blindbox?.orders ?? [], total: (state.blindbox?.orders ?? []).length };
    },
    prepareBlindboxDraw: async (payload) => {
      calls.prepare.push(['draw', payload]);
      return state.blindbox.prepare(payload);
    },
    finalizeBlindboxDraw: async (payload) => {
      calls.finalize.push(payload);
      const next = state.blindbox.finalize.shift();
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next() : next;
    },
    cancelBlindboxDraw: async (payload) => {
      calls.cancel.push(payload);
      return { canceled: true };
    },
  };
  for (const action of ['List', 'Buy', 'Cancel', 'Refund']) {
    market[`prepare${action}`] = async (payload) => {
      calls.prepare.push([action.toLowerCase(), payload]);
      const draft = state.prepare?.[action.toLowerCase()];
      if (draft instanceof Error) throw draft;
      return typeof draft === 'function' ? draft() : draft;
    };
  }
  return { market, calls };
}

function makeService(state, { seller, fx, listing, locked = { txId: '11'.repeat(32), outputIndex: 0 } } = {}) {
  const { market, calls } = stubMarket(state, fx);
  const store = {
    getMetabotById: (id) => (id === 7 ? { id, name: 'Seven', mvc_address: seller } : undefined),
  };
  const signInputs = async (_store, params) => {
    calls.sign.push(params);
    return {
      address: params.address,
      publicKey: PUBLIC_KEY,
      signatures: params.signRequests.map((r) => ({ txIndex: r.txIndex, inputIndex: r.inputIndex, sig: '00', publicKey: PUBLIC_KEY })),
    };
  };
  const readChainListing = async (outpoint) => {
    calls.read.push(['readChainListing', outpoint]);
    return state.chainListing ? state.chainListing(outpoint) : listing;
  };
  const locateLockedNft = async (target) => {
    calls.read.push(['locateLockedNft', target]);
    return state.locate ? state.locate(target) : locked;
  };
  const service = new MvcNftMarketService({ metabotStore: store, client: market, signInputs, readChainListing, locateLockedNft });
  return { service, calls, market };
}

const awaiting = (signRequests, step = 1, totalSteps = 2) => ({ draftId: 'draft-1', action: 'x', status: 'awaiting_signature', step, totalSteps, signRequests });
const completed = (result = {}) => ({ draftId: 'draft-1', action: 'x', status: 'completed', txids: ['ab'.repeat(32), 'cd'.repeat(32)], verified: true, broadcasted: true, result });

// ---------------------------------------------------------------------------
// reads
// ---------------------------------------------------------------------------

test('resolveCollection: a genesis goes straight through, a name is matched exactly then loosely', async () => {
  const genesis = '6aca98fc4cff5ca8890bac9335b56960ec80ae75';
  const { service, calls } = makeService({
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    collections: [
      { codeHash: NFT_V3_CODE_HASH, genesis, name: 'MetaBot Avatar' },
      { codeHash: NFT_V3_CODE_HASH, genesis: '22'.repeat(20), name: 'MetaBot Avatar - Legs' },
    ],
  });
  assert.equal((await service.resolveCollection(genesis)).genesis, genesis);
  assert.equal((await service.resolveCollection('  METABOT AVATAR  ')).genesis, genesis, 'exact name, case-insensitive');
  assert.equal((await service.resolveCollection('legs')).genesis, '22'.repeat(20), 'a partial name is followed when it names exactly one collection');
  await assert.rejects(
    () => service.resolveCollection('avatar'),
    /"avatar" matches 2 NFT collections \(MetaBot Avatar, MetaBot Avatar - Legs\); name one exactly/,
    'an ambiguous partial name is refused rather than guessed',
  );
  await assert.rejects(() => service.resolveCollection(''), /collection \(genesis or name\) is required/);
  assert.equal(calls.read.length, 0, 'none of this reaches the listings / item endpoints');
});

test('listings / item / activity rows carry display amounts next to the raw ones', async () => {
  const genesis = '6aca98fc4cff5ca8890bac9335b56960ec80ae75';
  const { service } = makeService({
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    collections: [{ codeHash: NFT_V3_CODE_HASH, genesis, name: 'MetaBot Avatar', stats: { listedCount: 7, floors: { SPACE: '1000000000' }, sales24h: { SPACE: 2 } } }],
    listings: () => ({
      items: [{ outpoint: 'aa'.repeat(32) + ':0', txid: 'aa'.repeat(32), vout: 0, kind: 'space', codeHash: NFT_V3_CODE_HASH, genesis, tokenIndex: 4697, seller: fxAddress('s'), price: '1000000000', buyerFee: '25000000', total: '1025000000', currency: SPACE, name: 'Legs 4' }],
      total: 1,
    }),
    item: { name: 'Legs 4', listing: { outpoint: 'aa'.repeat(32) + ':0', txid: 'aa'.repeat(32), vout: 0, kind: 'space', codeHash: NFT_V3_CODE_HASH, genesis, tokenIndex: 4697, seller: fxAddress('s'), price: '1000000000', buyerFee: '25000000', total: '1025000000', currency: SPACE }, trades: [{ kind: 'sale', codeHash: NFT_V3_CODE_HASH, genesis, tokenIndex: 4697, currencyKey: 'SPACE', price: '900000000', fee: '22500000', seller: fxAddress('s'), buyer: fxAddress('b') }] },
  });
  const page = await service.getListings({ collection: 'MetaBot Avatar' });
  assert.equal(page.listings[0].price, '10');
  assert.equal(page.listings[0].buyerFee, '0.25');
  assert.equal(page.listings[0].total, '10.25');
  const item = await service.getItem(genesis, 4697);
  assert.equal(item.listing.totalRaw, '1025000000');
  assert.equal(item.trades[0].price, '9');
  assert.equal(item.trades[0].fee, '0.225');
  const home = await service.getHome();
  assert.equal(home.collections[0].listedCount, 7);
  assert.equal(home.collections[0].floors[0].amount, '10');
});

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

test('list: a one-step SPACE listing runs prepare → audit → sign → finalize and reports the listing outpoint', async () => {
  const { fx, listed, sellerUtxos } = await listedFixture();
  const { service, calls } = makeService({
    config: { feeBps: 0, feeMinUnits: '0' },
    prepare: { list: awaiting(listRequests(fx, listed, sellerUtxos), 1, 1) },
    finalize: [completed({ listing: { txid: listed.fundingTx.id, vout: 0 } })],
  }, { seller: fx.addresses.seller, fx, listing: listed.listing });

  const receipt = await service.listNft({ metabotId: 7, collection: 'Fixture Collection', tokenIndex: '802', price: '0.001' });

  assert.deepEqual(calls.prepare[0][1], {
    kind: 'space', sellerAddress: fx.addresses.seller, codeHash: NFT_V3_CODE_HASH, genesis: fx.queryGenesis, tokenIndex: 802, price: '100000',
  });
  assert.equal(calls.sign.length, 1);
  assert.equal(calls.sign[0].address, fx.addresses.seller);
  assert.equal(calls.sign[0].metabotId, 7);
  assert.equal(calls.finalize.length, 1);
  assert.equal(calls.finalize[0].draftId, 'draft-1');
  assert.equal(calls.finalize[0].signatures.length, calls.sign[0].signRequests.length);
  assert.equal(calls.finalize[0].signatures[0].publicKey, PUBLIC_KEY);
  assert.equal(receipt.action, 'list');
  assert.equal(receipt.botName, 'Seven');
  assert.equal(receipt.price, '0.001');
  assert.equal(receipt.buyerFee, '0');
  assert.equal(receipt.total, '0.001');
  assert.equal(receipt.listingOutpoint, `${listed.fundingTx.id}:0`);
  assert.deepEqual(receipt.txids, ['ab'.repeat(32), 'cd'.repeat(32)]);
  assert.equal(receipt.broadcasted, true);
  assert.equal(receipt.collection.name, 'Fixture Collection');
});

test('list: the platform fee follows the market rule and its address is learned from a live listing; a two-step draft carries the listing hash', async () => {
  const platformAddress = fxAddress('idbots-market-platform');
  const { fx, listed, sellerUtxos } = await listedFixture({
    priceSats: 10_000_000_000n,
    platformFee: { address: platformAddress, bps: 250, minSats: 2000n },
  });
  const all = listRequests(fx, listed, sellerUtxos);
  const fundRound = all.filter((r) => r.txIndex === 0);
  const transferRound = all.filter((r) => r.txIndex === 1);
  const { service, calls } = makeService({
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    listings: () => ({ items: [{ outpoint: `${'77'.repeat(32)}:0` }], total: 1 }),
    prepare: { list: awaiting(fundRound) },
    finalize: [awaiting(transferRound, 2, 2), completed({ listing: { txid: listed.fundingTx.id, vout: 0 } })],
  }, { seller: fx.addresses.seller, fx, listing: listed.listing });

  const receipt = await service.listNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: 802, price: '100' });

  // 2.5% of the 100 SPACE ask, floored at the 0.00002 minimum.
  assert.equal(calcNftMarketBuyerFee(10_000_000_000n, 250, displayUnitsToRaw('0.00002', 8)), 250_000_000n);
  assert.equal(receipt.buyerFee, '2.5');
  assert.equal(receipt.total, '102.5');
  assert.equal(calls.sign.length, 2, 'each round is signed after its own audit');
  assert.ok(calls.read.some(([name]) => name === 'getListings') && calls.read.some(([name]) => name === 'readChainListing'), 'the fee address is read from a live listing on chain');
  assert.equal(receipt.note, undefined);
});

test('list: when no live listing can vouch for the fee address the amount is still pinned and the receipt says so', async () => {
  const platformAddress = fxAddress('idbots-market-platform');
  const { fx, listed, sellerUtxos } = await listedFixture({
    priceSats: 10_000_000_000n,
    platformFee: { address: platformAddress, bps: 250, minSats: 2000n },
  });
  const { service, calls } = makeService({
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    listings: () => ({ items: [], total: 0 }),
    prepare: { list: awaiting(listRequests(fx, listed, sellerUtxos), 1, 1) },
    finalize: [completed()],
  }, { seller: fx.addresses.seller, fx, listing: listed.listing });

  const receipt = await service.listNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: 802, price: '100' });
  assert.equal(receipt.buyerFee, '2.5');
  assert.match(receipt.note, /platform fee address could not be verified/);
  assert.equal(calls.sign.length, 1);
});

test('list refuses before anything is signed: dust price, unknown or disallowed currency, a tampered draft', async () => {
  const { fx, listed, sellerUtxos } = await listedFixture({ priceSats: 10_000_000_000n });
  const base = {
    config: { feeBps: 0, feeMinUnits: '0' },
    collections: [collectionOf(fx, { allowedCurrencies: ['SPACE'] })],
    currencies: [SPACE, { key: `f3bf58064d4a814149df16fea71d3f69c30460ee:${'ab'.repeat(20)}`, symbol: 'mBTC', kind: 'ft', codeHash: 'f3bf58064d4a814149df16fea71d3f69c30460ee', tokenId: 'ab'.repeat(20), decimals: 8 }],
  };
  const { service, calls } = makeService({ ...base, prepare: { list: awaiting(listRequests(fx, listed, sellerUtxos), 1, 1) }, finalize: [completed()] }, { seller: fx.addresses.seller, fx, listing: listed.listing });

  await assert.rejects(
    () => service.listNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: 802, price: '0.000005' }),
    /at least 546 sats/,
  );
  await assert.rejects(
    () => service.listNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: 802, price: '1', currency: 'DOGE' }),
    /not a currency the metaid.market NFT market trades in/,
  );
  await assert.rejects(
    () => service.listNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: 802, price: '1', currency: 'mBTC' }),
    /is not traded in mBTC/,
  );
  await assert.rejects(
    () => service.listNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: 802, price: '1.000000001' }),
    /more precise than this currency's 8 decimals/,
  );
  await assert.rejects(() => service.listNft({ metabotId: 8, collection: fx.queryGenesis, tokenIndex: 802, price: '1' }), /does not have an MVC wallet address/);
  assert.equal(calls.prepare.length, 0, 'nothing reaches the market');
  assert.equal(calls.sign.length, 0);

  // The market hands back a fund tx that pays the change to a stranger.
  const strangerPaid = listRequests(fx, listed, sellerUtxos).map((r) => (r.txIndex === 0
    ? { ...r, txHex: unsigned(withOutputScript(listed.fundingTx, 1, p2pkh(fxAddress('stranger')))) }
    : r));
  const tampered = makeService(
    { ...base, prepare: { list: awaiting(strangerPaid, 1, 1) }, finalize: [completed()] },
    { seller: fx.addresses.seller, fx, listing: listed.listing },
  );
  await assert.rejects(
    () => tampered.service.listNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: 802, price: '100' }),
    (err) => /refused to sign: list fund tx pays output 1 to someone other than the wallet/.test(err.message),
  );
  assert.equal(tampered.calls.prepare.length, 1);
  assert.equal(tampered.calls.sign.length, 0, 'a rejected draft never produces a signature');
  assert.equal(tampered.calls.finalize.length, 0);
});

// ---------------------------------------------------------------------------
// buy
// ---------------------------------------------------------------------------

const listingRow = (fx, parsed, currency, overrides = {}) => {
  const price = parsed.kind === 'space' ? parsed.priceSats : parsed.tokenAmount;
  return {
    outpoint: `${parsed.txId}:${parsed.outputIndex}`, txid: parsed.txId, vout: parsed.outputIndex, kind: parsed.kind,
    codeHash: NFT_V3_CODE_HASH, genesis: fx.queryGenesis, tokenIndex: Number(parsed.tokenIndex), seller: fx.addresses.seller,
    price: price.toString(), buyerFee: parsed.feeAmount.toString(), total: (price + parsed.feeAmount).toString(), currency,
    ...overrides,
  };
};

test('SPACE buy: the listing is re-read on chain, the purchase is audited, and the receipt shows ask + fee', async () => {
  const { fx, listing, prepRequests, purchaseRequests, platformAddress } = await buyFixture({ platformFee: true });
  const { service, calls } = makeService({
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    item: { name: 'NFT #802', imageUrl: 'https://img', listing: listingRow(fx, listing, SPACE) },
    prepare: { buy: awaiting(prepRequests) },
    finalize: [awaiting(purchaseRequests, 2, 2), completed({ kind: 'space', price: '100000000', fee: '2500000' })],
  }, { seller: fx.addresses.buyer, fx, listing });

  const receipt = await service.buyNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: '802', maxTotal: '1.025' });

  assert.deepEqual(calls.prepare[0][1], {
    buyerAddress: fx.addresses.buyer,
    listing: { txid: listing.txId, vout: 0, genesis: fx.queryGenesis },
    maxTotalSpend: '102500000',
  });
  assert.ok(calls.read.some(([name]) => name === 'readChainListing'), 'the listing script is read from chain');
  assert.ok(calls.read.some(([name]) => name === 'locateLockedNft'), 'the locked NFT is proven to be the collection\'s');
  assert.equal(calls.sign.length, 2);
  assert.equal(calls.finalize.length, 2);
  assert.equal(receipt.action, 'buy');
  assert.equal(receipt.nftName, 'NFT #802');
  assert.equal(receipt.kind, 'space');
  assert.equal(receipt.price, '1');
  assert.equal(receipt.buyerFee, '0.025');
  assert.equal(receipt.total, '1.025');
  assert.equal(receipt.tokenIndex, 802);
  assert.equal(platformAddress.slice(0, 1), '1');
});

test('SPACE buy refuses before signing: unlisted item, a listing that changed, an NFT that is not the listed one, a cost above the approved total', async () => {
  const { fx, listing, prepRequests, purchaseRequests } = await buyFixture({ platformFee: true });
  const base = { config: { feeBps: 250, feeMinUnits: '0.00002' }, prepare: { buy: awaiting(prepRequests) }, finalize: [awaiting(purchaseRequests, 2, 2), completed()] };

  const unlisted = makeService({ ...base, item: { name: 'x', listing: null } }, { seller: fx.addresses.buyer, fx, listing });
  await assert.rejects(() => unlisted.service.buyNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: 802 }), /has no live listing/);
  assert.equal(unlisted.calls.prepare.length, 0);

  const changed = makeService({ ...base, item: { listing: listingRow(fx, listing, SPACE, { price: '100000001', total: '102500001' }) } }, { seller: fx.addresses.buyer, fx, listing });
  await assert.rejects(() => changed.service.buyNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: 802 }), /listing changed since the market page was loaded/);
  assert.equal(changed.calls.prepare.length, 0, 'a stale page never starts a draft');

  const wrongNft = makeService({ ...base, item: { listing: listingRow(fx, listing, SPACE) }, locate: async () => null }, { seller: fx.addresses.buyer, fx, listing });
  await assert.rejects(() => wrongNft.service.buyNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: 802 }), /does not lock #802 .* refusing to buy it/);
  assert.equal(wrongNft.calls.prepare.length, 0);

  const overCap = makeService({ ...base, item: { listing: listingRow(fx, listing, SPACE) } }, { seller: fx.addresses.buyer, fx, listing });
  await assert.rejects(
    () => overCap.service.buyNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: 802, maxTotal: '1.02' }),
    /costs 1.025 SPACE \(ask \+ platform fee\), above the approved 1.02/,
  );
  assert.equal(overCap.calls.prepare.length, 0);
});

test('SPACE buy: a tampered purchase round is refused after the prep round was signed, and nothing is finalized for it', async () => {
  const { fx, listing, prepRequests, purchaseRequests } = await buyFixture({ platformFee: true });
  const { service, calls } = makeService({
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    item: { listing: listingRow(fx, listing, SPACE) },
    prepare: { buy: awaiting(prepRequests) },
    finalize: [awaiting(purchaseRequests.map((r) => ({ ...r, scriptHex: '00' })), 2, 2)],
  }, { seller: fx.addresses.buyer, fx, listing });
  await assert.rejects(() => service.buyNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: 802 }), /refused to sign/);
  assert.equal(calls.sign.length, 1, 'only the prep round was signed');
  assert.equal(calls.finalize.length, 1);
});

test('FT buy: three rounds — the escrow hash from the prep round is carried into the deposit round', async () => {
  const m = await ftBuyFixture();
  const { service, calls } = makeService({
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    collections: [collectionOf(m.fx, { allowedCurrencies: [m.currency.key] })],
    currencies: [m.currency],
    item: { name: 'NFT #802', listing: listingRow(m.fx, m.listing, m.currency) },
    prepare: { buy: awaiting(m.prepRequests(), 1, 3) },
    finalize: [
      awaiting(m.depositRequests(), 2, 3),
      awaiting(m.settleRequests(), 3, 3),
      completed({ kind: 'ft', price: '800', fee: '200', deposit: { contractTxid: 'c0'.repeat(32), contractVout: 1, tokenTxid: 'd0'.repeat(32), tokenVout: 0 }, refundable: false }),
    ],
  }, { seller: m.buyer, fx: m.fx, listing: m.listing });

  const receipt = await service.buyNft({ metabotId: 7, collection: m.fx.queryGenesis, tokenIndex: 802 });
  assert.equal(calls.prepare[0][1].maxTotalSpend, '1000');
  assert.equal(calls.sign.length, 3);
  assert.deepEqual(calls.sign.map((params) => params.signRequests.map((r) => r.kind).sort().join(',')), ['p2pkh', 'p2pkh,token_transfer,token_transfer', 'p2pkh']);
  assert.equal(receipt.kind, 'ft');
  assert.equal(receipt.currency.symbol, 'MFT');
  assert.equal(receipt.price, '0.000008');
  assert.equal(receipt.total, '0.00001');
  assert.equal(receipt.deposit.tokenTxid, 'd0'.repeat(32));

  // Without the prep round the deposit has no escrow to check against.
  const orphan = makeService({
    config: { feeBps: 250, feeMinUnits: '0.00002' }, collections: [collectionOf(m.fx)], currencies: [m.currency],
    item: { listing: listingRow(m.fx, m.listing, m.currency) },
    prepare: { buy: awaiting(m.depositRequests(), 2, 3) },
  }, { seller: m.buyer, fx: m.fx, listing: m.listing });
  await assert.rejects(() => orphan.service.buyNft({ metabotId: 7, collection: m.fx.queryGenesis, tokenIndex: 802 }), /refused to sign: FT deposit tx arrived without the escrow/);
  assert.equal(orphan.calls.sign.length, 0);
});

// ---------------------------------------------------------------------------
// cancel / refund
// ---------------------------------------------------------------------------

test('cancel: two rounds signed after audit; only the seller may cancel', async () => {
  const { fx, listing, prepRequests, cancelRequests } = await cancelFixture();
  const state = {
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    prepare: { cancel: awaiting(prepRequests) },
    finalize: [awaiting(cancelRequests, 2, 2), completed({ kind: 'space' })],
  };
  const { service, calls } = makeService(state, { seller: fx.addresses.seller, fx, listing });
  const receipt = await service.cancelListing({ metabotId: 7, outpoint: `${listing.txId}:0` });
  assert.deepEqual(calls.prepare[0][1], { sellerAddress: fx.addresses.seller, listing: { txid: listing.txId, vout: 0 } });
  assert.equal(calls.sign.length, 2);
  assert.equal(receipt.action, 'cancel');
  assert.equal(receipt.tokenIndex, 802);
  assert.equal(receipt.price, '0.001');

  const stranger = makeService(state, { seller: fxAddress('someone-else'), fx, listing });
  await assert.rejects(() => stranger.service.cancelListing({ metabotId: 7, outpoint: `${listing.txId}:0` }), /Only the seller can cancel/);
  assert.equal(stranger.calls.prepare.length, 0);
  await assert.rejects(() => service.cancelListing({ metabotId: 7, outpoint: 'not-an-outpoint' }), /must look like <txid>:<vout>/);
});

test('refund: the FT deposit comes back; deposits of another wallet or in SPACE are refused', async () => {
  const m = await refundFixture();
  const state = {
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    currencies: [m.currency],
    prepare: { refund: awaiting(m.prepRequests()) },
    finalize: [awaiting(m.refundRequests(), 2, 2), completed()],
  };
  const { service, calls } = makeService(state, { seller: m.buyer, fx: m.fx, listing: m.listing });
  const receipt = await service.refundDeposit({ metabotId: 7, deposit: m.deposit });
  assert.deepEqual(calls.prepare[0][1], { buyerAddress: m.buyer, deposit: { contractTxid: 'c0'.repeat(32), contractVout: 1, tokenTxid: 'd0'.repeat(32), tokenVout: 0 } });
  assert.equal(calls.sign.length, 2);
  assert.equal(receipt.action, 'refund');
  assert.equal(receipt.price, '0.00001');
  assert.equal(receipt.currency.symbol, 'MFT');

  await assert.rejects(
    () => service.refundDeposit({ metabotId: 7, deposit: { ...m.deposit, buyer: fxAddress('someone-else') } }),
    /belongs to another wallet/,
  );
  await assert.rejects(
    () => service.refundDeposit({ metabotId: 7, deposit: { ...m.deposit, currencyKey: 'SPACE' } }),
    /not in a supported FT v3 currency/,
  );
  await assert.rejects(
    () => service.refundDeposit({ metabotId: 7, deposit: { ...m.deposit, tokenTxid: '' } }),
    /missing its contract \/ token outpoint/,
  );
  // A refund for a different amount than the deposit records is refused before signing.
  const skimmed = makeService({ ...state, finalize: [awaiting(m.refundRequests(), 2, 2), completed()] }, { seller: m.buyer, fx: m.fx, listing: m.listing });
  await skimmed.service.refundDeposit({ metabotId: 7, deposit: { ...m.deposit, amount: '1001' } }).then(
    () => assert.fail('a wrong expected amount must be refused'),
    (err) => assert.match(err.message, /returns 1000 FT units, expected 1001/),
  );
  assert.equal(skimmed.calls.sign.length, 1, 'only the dust prep round was signed');
  assert.equal(skimmed.calls.finalize.length, 1);
});

test('getMyWallet decorates the bare wallet rows with names, images and display amounts', async () => {
  const m = await refundFixture();
  const { service, calls } = makeService({
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    currencies: [SPACE, m.currency],
    wallet: {
      owned: [{ codeHash: NFT_V3_CODE_HASH, genesis: m.fx.queryGenesis.toUpperCase(), tokenIndex: 802 }],
      listings: [
        // The wallet row carries no currency; the item page's live listing does.
        { outpoint: `${'AA'.repeat(32)}:0`, genesis: m.fx.queryGenesis, tokenIndex: 802, kind: 'ft', price: '800' },
        { outpoint: `${'bb'.repeat(32)}:0`, genesis: m.fx.queryGenesis, tokenIndex: 7, kind: 'space', price: '100000' },
      ],
      deposits: [m.deposit, { ...m.deposit, status: 'settled', contractTxid: 'e1'.repeat(32) }],
    },
    item: (genesis, tokenIndex) => ({
      name: `NFT #${tokenIndex}`, imageUrl: `https://img/${tokenIndex}.png`,
      ...(tokenIndex === 802 ? { listing: { outpoint: `${'aa'.repeat(32)}:0`, currency: m.currency, price: '800' } } : {}),
    }),
  }, { seller: m.buyer, fx: m.fx, listing: m.listing });

  const view = await service.getMyWallet({ metabotId: 7 });
  assert.equal(view.address, m.buyer);
  assert.equal(view.botName, 'Seven');
  assert.deepEqual(view.owned, [{
    codeHash: NFT_V3_CODE_HASH, genesis: m.fx.queryGenesis, tokenIndex: 802,
    collectionName: 'Fixture Collection', name: 'NFT #802', imageUrl: 'https://img/802.png',
  }], 'ids are normalised and the name / image come from the item page');
  assert.equal(view.listings.length, 2);
  assert.equal(view.listings[0].outpoint, `${'aa'.repeat(32)}:0`);
  assert.equal(view.listings[0].currency.symbol, 'MFT', 'the currency is read from the key, else from the live listing');
  assert.deepEqual([view.listings[0].priceRaw, view.listings[0].price], ['800', '0.000008']);
  assert.equal(view.listings[0].name, 'NFT #802');
  assert.equal(view.listings[1].currency.symbol, 'SPACE', 'a SPACE listing without a currency key is SPACE');
  assert.equal(view.listings[1].price, '0.001');
  assert.deepEqual(
    view.deposits.map((deposit) => [deposit.refundable, deposit.amountDisplay ?? null, deposit.currency.symbol]),
    [[true, '0.00001', 'MFT'], [false, '0.00001', 'MFT']],
  );
  assert.equal(view.refundableCount, 1);
  assert.ok(calls.read.some(([name, params]) => name === 'getWallet' && params.address === m.buyer && params.genesis === undefined));

  // Scoped to one collection the wallet is asked for that collection only.
  const scoped = makeService({
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    wallet: { owned: [], listings: [], deposits: [] },
  }, { seller: m.buyer, fx: m.fx, listing: m.listing });
  await scoped.service.getMyWallet({ metabotId: 7, collection: m.fx.queryGenesis });
  assert.ok(scoped.calls.read.some(([name, params]) => name === 'getWallet' && params.genesis === m.fx.queryGenesis));
  assert.equal(scoped.calls.read.filter(([name]) => name === 'getItem').length, 0, 'nothing to decorate');

  // Another wallet can be read without a session bot; no address at all is refused.
  const other = await service.getMyWallet({ address: fxAddress('someone-else') });
  assert.equal(other.botName, undefined);
  await assert.rejects(() => service.getMyWallet({}), /An MVC address or an active MetaBot wallet is required/);
});

test('quoteListing states the ask and the buyer platform fee the owner will approve', async () => {
  const { fx } = await listedFixture();
  const { service } = makeService({
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    collections: [collectionOf(fx, { allowedCurrencies: ['SPACE', `f3bf58064d4a814149df16fea71d3f69c30460ee:${'ab'.repeat(20)}`] })],
    currencies: [SPACE, { key: `f3bf58064d4a814149df16fea71d3f69c30460ee:${'ab'.repeat(20)}`, symbol: 'mBTC', kind: 'ft', codeHash: 'f3bf58064d4a814149df16fea71d3f69c30460ee', tokenId: 'ab'.repeat(20), decimals: 8 }],
  }, { seller: fx.addresses.seller, fx, listing: undefined });

  const space = await service.quoteListing({ collection: fx.queryGenesis, price: '100' });
  assert.equal(space.currency.symbol, 'SPACE');
  assert.equal(space.kind, 'space');
  assert.deepEqual([space.priceRaw, space.buyerFeeRaw, space.totalRaw], ['10000000000', '250000000', '10250000000']);
  assert.deepEqual([space.price, space.buyerFee, space.total], ['100', '2.5', '102.5']);

  // A tiny ask still pays the market's minimum fee (0.00002 SPACE = 2000 sats).
  const tiny = await service.quoteListing({ collection: fx.queryGenesis, price: '0.00000546' });
  assert.deepEqual([tiny.priceRaw, tiny.buyerFeeRaw], ['546', '2000']);

  const ft = await service.quoteListing({ collection: fx.queryGenesis, price: '1', currency: 'mBTC' });
  assert.equal(ft.kind, 'ft');
  assert.equal(ft.currency.symbol, 'mBTC');
  assert.deepEqual([ft.price, ft.buyerFee, ft.total], ['1', '0.025', '1.025']);

  // The same refusals as the trade, before any draft is requested.
  await assert.rejects(() => service.quoteListing({ collection: fx.queryGenesis, price: '0.000005' }), /at least 546 sats/);
  await assert.rejects(() => service.quoteListing({ collection: fx.queryGenesis, price: '1', currency: 'DOGE' }), /not a currency the metaid.market NFT market trades in/);
});

// ---------------------------------------------------------------------------
// failures and helpers
// ---------------------------------------------------------------------------

test('a draft that fails after signing surfaces what the market reported; market errors are humanized', async () => {
  const { fx, listed, sellerUtxos } = await listedFixture();
  const state = {
    config: { feeBps: 0, feeMinUnits: '0' },
    prepare: { list: awaiting(listRequests(fx, listed, sellerUtxos), 1, 1) },
    finalize: [() => ({
      draftId: 'draft-1', action: 'buy', status: 'failed', verified: true, broadcasted: true, error: 'deposit accepted but settle rejected',
      txids: ['ab'.repeat(32)],
      result: { contractTxid: 'c0'.repeat(32), contractVout: 1, tokenTxid: 'd0'.repeat(32), tokenVout: 0, refundable: true },
    })],
  };
  const { service, calls } = makeService(state, { seller: fx.addresses.seller, fx, listing: listed.listing });
  await assert.rejects(
    () => service.listNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: 802, price: '0.001' }),
    (err) => err instanceof MvcNftMarketTradeFailure
      && /deposit accepted but settle rejected/.test(err.message) && /refundable/.test(err.message)
      && err.result.refundable === true && err.txids[0] === 'ab'.repeat(32),
  );
  assert.equal(calls.sign.length, 1);

  const locked = makeService({
    config: { feeBps: 0, feeMinUnits: '0' },
    prepare: { list: new MvcNftMarketApiError('listing is being purchased by someone else', { code: 409, httpStatus: 409 }) },
  }, { seller: fx.addresses.seller, fx, listing: listed.listing });
  await assert.rejects(() => locked.service.listNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: 802, price: '0.001' }), /Someone else is buying it right now/);
  assert.equal(locked.calls.sign.length, 0);

  // A draft that replays an already-audited phase is refused immediately before re-signing (P0-B5).
  const looped = makeService({
    config: { feeBps: 0, feeMinUnits: '0' },
    prepare: { list: awaiting(listRequests(fx, listed, sellerUtxos), 1, 1) },
    finalize: Array.from({ length: 10 }, () => awaiting(listRequests(fx, listed, sellerUtxos), 1, 2)),
  }, { seller: fx.addresses.seller, fx, listing: listed.listing });
  await assert.rejects(() => looped.service.listNft({ metabotId: 7, collection: fx.queryGenesis, tokenIndex: 802, price: '0.001' }), /repeats phase "list_fund"/);
  assert.equal(looped.calls.sign.length, 1, 'never signs a replayed phase');
});

test('helpers: strict price parsing, outpoint parsing and error humanizing', () => {
  assert.equal(parseNftMarketPriceToRaw('10', 8), 1_000_000_000n);
  assert.equal(parseNftMarketPriceToRaw('1,000.5', 8), 100_050_000_000n);
  assert.equal(parseNftMarketPriceToRaw('.5', 8), 50_000_000n);
  assert.equal(parseNftMarketPriceToRaw('0.00000001', 8), 1n);
  assert.throws(() => parseNftMarketPriceToRaw('0.000000001', 8), /more precise/);
  assert.throws(() => parseNftMarketPriceToRaw('-1', 8), /not a plain decimal amount/);
  assert.throws(() => parseNftMarketPriceToRaw('1e3', 8), /not a plain decimal amount/);
  assert.throws(() => parseNftMarketPriceToRaw('', 8), /not a plain decimal amount/);
  assert.throws(() => parseNftMarketPriceToRaw('  ', 8), /not a plain decimal amount/);

  assert.deepEqual(parseNftMarketOutpoint(`${'AB'.repeat(32)}:3`), { txid: 'ab'.repeat(32), vout: 3 });
  assert.equal(parseNftMarketOutpoint('ab:1'), null);
  assert.equal(parseNftMarketOutpoint(''), null);

  assert.match(formatNftMarketError(new MvcNftMarketApiError('x', { code: 404, httpStatus: 404 })), /not registered on the metaid.market NFT market/);
  assert.match(formatNftMarketError(new MvcNftMarketApiError('x', { code: 409 })), /Someone else is buying it right now/);
  assert.match(formatNftMarketError(new MvcNftMarketApiError('x', { code: 429 })), /Wait a minute/);
  assert.match(formatNftMarketError(new MvcNftMarketApiError('x', { code: 503 })), /cannot run this trade right now/);
  assert.match(
    formatNftMarketError(new MvcNftMarketApiError('short', { code: 400, fundingShortfall: { need: 1000, have: 10, limit: 3 } })),
    /Insufficient funds for this NFT market trade \(need 1000, have 10; at most 3 token UTXOs per purchase\)/,
  );
  assert.equal(formatNftMarketError(new Error('plain')), 'plain');
  assert.equal(formatNftMarketError('text'), 'text');
});

// ---------------------------------------------------------------------------
// blind boxes
// ---------------------------------------------------------------------------

const spaceBox = (m, overrides = {}) => ({
  id: 8, title: 'ShaBI UFO', collectionName: 'shabi-ufo', assetStandard: 'mrc721', coverUrl: 'https://img/box.png',
  creatorAddress: m.creator, payoutAddress: m.creator,
  currencyKey: 'SPACE', currencySymbol: 'SPACE', currencyKind: 'space', currencyDecimals: 8,
  unitPrice: m.total.toString(), saleFeeBps: 500, totalSupply: 100, soldCount: 40, maxPerWallet: 10, allowMultiDraw: 1,
  startAt: 0, endAt: 0, status: 'active', salePhase: 'live', availableCount: 60,
  ...overrides,
});

test('blind box reads carry the price of 1 / 5 / 10 draws and whether the box is open', async () => {
  const m = blindboxSpaceFixture();
  const { service, calls } = makeService({
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    blindboxes: [
      spaceBox(m),
      spaceBox(m, { id: 9, status: 'paused', salePhase: 'paused' }),
      spaceBox(m, { id: 10, endAt: Date.now() - 1_000 }),
      spaceBox(m, { id: 11, availableCount: 0 }),
    ],
    blindbox: {
      orders: [{ orderId: 'bb_1', boxId: 8, drawCount: 5, currencySymbol: 'SPACE', currencyDecimals: 8, totalAmount: '5000000', feeAmount: '250000', payTxid: 'ab'.repeat(32), deliveryTxid: 'cd'.repeat(32), status: 'delivered', wonItems: [{ tokenIndex: 3, name: 'UFO 3', imageUrl: 'javascript:alert(1)' }], createdAt: 1_700_000_000_000 }],
      activity: [{ orderId: 'bb_0', boxId: 8, drawCount: 1, currencySymbol: 'SPACE', currencyDecimals: 8, totalAmount: '1000000', status: 'delivered' }],
    },
  }, { seller: m.buyer, fx: m.fx, listing: undefined });

  const { boxes, total } = await service.getBlindboxes({ featured: true });
  assert.equal(total, 4);
  assert.deepEqual(calls.read[0], ['getBlindboxList', { featured: true, page: 1, size: 20 }]);
  assert.deepEqual(boxes[0].prices, [
    { draws: 1, totalRaw: '1000000', total: '0.01' },
    { draws: 5, totalRaw: '5000000', total: '0.05' },
    { draws: 10, totalRaw: '10000000', total: '0.1' },
  ]);
  assert.equal(boxes[0].open, true);
  assert.equal(boxes[0].multiDraw, true);
  assert.equal(boxes[0].saleFeeBps, 500, 'the fee is inside the price');
  assert.equal(boxes[0].unitPrice, '0.01');
  assert.equal(boxes[0].coverUrl, 'https://img/box.png');
  assert.deepEqual(boxes.slice(1).map((box) => box.open), [false, false, false], 'paused, ended and sold-out boxes are closed');

  const detail = await service.getBlindbox(8);
  assert.equal(detail.box.title, 'ShaBI UFO');
  assert.deepEqual(calls.read.find(([name]) => name === 'getBlindboxDetail'), ['getBlindboxDetail', 8]);
  assert.deepEqual(detail.activity, [{ orderId: 'bb_0', boxId: 8, boxTitle: 'ShaBI UFO', drawCount: 1, currencySymbol: 'SPACE', total: '0.01', fee: '0', status: 'delivered', wonItems: [] }]);

  const mine = await service.getMyBlindboxOrders({ metabotId: 7 });
  assert.equal(mine.address, m.buyer);
  assert.equal(mine.botName, 'Seven');
  assert.equal(mine.orders[0].total, '0.05');
  assert.equal(mine.orders[0].fee, '0.0025');
  assert.equal(mine.orders[0].wonItems[0].imageUrl, undefined, 'a non-http image never reaches a card');
  assert.equal(mine.orders[0].wonItems[0].name, 'UFO 3');
  await assert.rejects(() => service.getMyBlindboxOrders({}), /An MVC address or an active MetaBot wallet is required/);
  await assert.rejects(() => service.getBlindbox(999), /blindbox not found/, 'raw market errors; the host tools humanize them');
});

test('draw a SPACE blind box: the box page is checked, the payment audited, signed and finalized', async () => {
  const m = blindboxSpaceFixture();
  const delivered = {
    orderId: 'bb_space_1', boxId: 8, status: 'delivered', payTxid: 'ab'.repeat(32), deliveryTxid: 'cd'.repeat(32),
    wonItems: [{ tokenIndex: 3, name: 'UFO 3', imageUrl: 'https://img/3.png' }],
  };
  const state = {
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    blindboxes: [spaceBox(m)],
    blindbox: { platform: m.platform, prepare: () => m.draft(), finalize: [delivered] },
  };
  const { service, calls } = makeService(state, { seller: m.buyer, fx: m.fx, listing: undefined });

  const receipt = await service.drawBlindbox({ metabotId: 7, boxId: 8, drawCount: 1, maxTotal: '0.01' });

  assert.deepEqual(calls.prepare[0], ['draw', { boxId: 8, buyerAddress: m.buyer, drawCount: 1 }]);
  assert.equal(calls.sign.length, 1);
  assert.equal(calls.sign[0].address, m.buyer);
  assert.equal(calls.sign[0].signRequests[0].sigtype, 65, 'the vault request reaches the signer with a sigtype');
  assert.deepEqual(calls.finalize[0], {
    orderId: 'bb_space_1', buyerAddress: m.buyer, draftId: 'draft-bb-space',
    signatures: [{ txIndex: 0, inputIndex: 0, sigHex: '00', pubKeyHex: PUBLIC_KEY }],
  });
  assert.equal(receipt.action, 'draw');
  assert.equal(receipt.status, 'delivered');
  assert.equal(receipt.boxTitle, 'ShaBI UFO');
  assert.equal(receipt.total, '0.01');
  assert.equal(receipt.fee, '0.0005');
  assert.equal(receipt.currency.symbol, 'SPACE');
  assert.equal(receipt.orderId, 'bb_space_1');
  assert.deepEqual(receipt.txids, ['ab'.repeat(32), 'cd'.repeat(32)]);
  assert.deepEqual(receipt.wonItems, [{ tokenIndex: 3, name: 'UFO 3', imageUrl: 'https://img/3.png' }]);
  assert.equal(calls.cancel.length, 0);

  // Refused from the box page alone: no draft is ever requested.
  const before = calls.prepare.length;
  await assert.rejects(() => service.drawBlindbox({ metabotId: 7, boxId: 8, drawCount: 3 }), /takes 1, 5, or 10 draws at a time/);
  await assert.rejects(() => service.drawBlindbox({ metabotId: 7, boxId: 8, drawCount: 1, maxTotal: '0.009' }), /costs 0\.01 SPACE, above the approved 0\.009 SPACE/);
  const closed = makeService({
    ...state,
    blindboxes: [
      spaceBox(m, { id: 21, status: 'paused', salePhase: 'paused' }),
      spaceBox(m, { id: 22, allowMultiDraw: 0 }),
      spaceBox(m, { id: 23, availableCount: 2 }),
      spaceBox(m, { id: 24, maxPerWallet: 1 }),
    ],
  }, { seller: m.buyer, fx: m.fx, listing: undefined });
  await assert.rejects(() => closed.service.drawBlindbox({ metabotId: 7, boxId: 21, drawCount: 1 }), /"ShaBI UFO" is not open for draws right now \(paused\)/);
  await assert.rejects(() => closed.service.drawBlindbox({ metabotId: 7, boxId: 22, drawCount: 5 }), /sells one draw at a time/);
  await assert.rejects(() => closed.service.drawBlindbox({ metabotId: 7, boxId: 23, drawCount: 5 }), /has only 2 draws left/);
  await assert.rejects(() => closed.service.drawBlindbox({ metabotId: 7, boxId: 24, drawCount: 5 }), /allows at most 1 draws per wallet/);
  await assert.rejects(() => closed.service.drawBlindbox({ metabotId: 7, boxId: 99, drawCount: 1 }), /blindbox not found/);
  assert.equal(closed.calls.prepare.length, 0);
  assert.equal(calls.prepare.length, before);

  // A payment that pays someone else is refused before signing and the reserved draws go back.
  const strangerPaid = withOutputScript(m.pay, 0, p2pkh(fxAddress('stranger')));
  const tampered = makeService({
    ...state,
    blindbox: {
      platform: m.platform,
      prepare: () => ({ ...m.draft(), signRequests: m.draft().signRequests.map((r) => ({ ...r, txHex: unsigned(strangerPaid) })) }),
      finalize: [delivered],
    },
  }, { seller: m.buyer, fx: m.fx, listing: undefined });
  await assert.rejects(() => tampered.service.drawBlindbox({ metabotId: 7, boxId: 8, drawCount: 1 }), /refused to sign: blind box draw payment: must pay the creator exactly 950000 sats once/);
  assert.equal(tampered.calls.sign.length, 0, 'nothing signed');
  assert.equal(tampered.calls.finalize.length, 0);
  assert.deepEqual(tampered.calls.cancel, [{ orderId: 'bb_space_1', buyerAddress: m.buyer }], 'the reservation is released');

  // A draft that asks for more than the box page advertises is refused the same way.
  const inflated = makeService({
    ...state,
    blindbox: { platform: m.platform, prepare: () => m.draft(5), finalize: [delivered] },
  }, { seller: m.buyer, fx: m.fx, listing: undefined });
  await assert.rejects(() => inflated.service.drawBlindbox({ metabotId: 7, boxId: 8, drawCount: 1 }), /does not match the "ShaBI UFO" page \(0\.05 SPACE\)/);
  assert.equal(inflated.calls.sign.length, 0);
  assert.equal(inflated.calls.cancel.length, 1);

  // A fee the market cannot name a recipient for.
  const noFeeAddress = makeService({ ...state, blindbox: { platform: '', prepare: () => m.draft(), finalize: [delivered] } }, { seller: m.buyer, fx: m.fx, listing: undefined });
  await assert.rejects(() => noFeeAddress.service.drawBlindbox({ metabotId: 7, boxId: 8, drawCount: 1 }), /does not match the "ShaBI UFO" page/);
  assert.equal(noFeeAddress.calls.sign.length, 0);

  // Delivery can lag the payment.
  const pending = makeService({
    ...state,
    blindbox: { platform: m.platform, prepare: () => m.draft(), finalize: [{ orderId: 'bb_space_1', boxId: 8, status: 'delivery_pending', payTxid: 'ab'.repeat(32) }] },
  }, { seller: m.buyer, fx: m.fx, listing: undefined });
  const later = await pending.service.drawBlindbox({ metabotId: 7, boxId: 8, drawCount: 1 });
  assert.equal(later.status, 'delivery_pending');
  assert.match(later.note, /check nft_blindbox_orders in a minute/);
  assert.deepEqual(later.txids, ['ab'.repeat(32)]);
});

test('draw an FT blind box: two rounds — the transfer check created by the prep is carried into the transfer', async () => {
  const m = await blindboxFtFixture();
  const box = {
    id: 9, title: 'MFT Box', collectionName: 'ft-box', payoutAddress: m.creator,
    currencyKey: m.currency.key, currencySymbol: 'MFT', currencyKind: 'ft', currencyDecimals: 8,
    ftCodeHash: m.currency.codeHash, ftTokenId: m.currency.tokenId, unitPrice: m.total.toString(), saleFeeBps: 500,
    allowMultiDraw: 1, status: 'active', salePhase: 'live', availableCount: 5,
  };
  const state = {
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    currencies: [m.currency],
    blindboxes: [box],
    blindbox: { platform: m.platform, prepare: () => m.draft(), finalize: [m.awaitingTransfer(), { orderId: 'bb_ft_1', boxId: 9, status: 'delivered', payTxid: 'ab'.repeat(32), wonItems: [] }] },
  };
  const { service, calls } = makeService(state, { seller: m.buyer, fx: m.fx, listing: m.listing });

  const receipt = await service.drawBlindbox({ metabotId: 7, boxId: 9, drawCount: 1 });

  assert.equal(calls.sign.length, 2, 'prep, then the transfer');
  assert.deepEqual(calls.sign.map((params) => params.signRequests.map((r) => r.kind).join(',')), ['p2pkh', 'token_transfer,token_transfer,p2pkh']);
  assert.equal(calls.finalize.length, 2);
  assert.ok(calls.finalize.every((payload) => payload.orderId === 'bb_ft_1' && payload.buyerAddress === m.buyer));
  assert.equal(receipt.status, 'delivered');
  assert.equal(receipt.currency.symbol, 'MFT');
  assert.equal(receipt.total, '0.0001');
  assert.equal(receipt.fee, '0.000005');
  assert.equal(calls.cancel.length, 0);

  // Without the prep round there is no transfer check to check against.
  const orphan = makeService({
    ...state,
    blindbox: { platform: m.platform, prepare: () => ({ ...m.draft(), signRequests: m.awaitingTransfer().signRequests }), finalize: [] },
  }, { seller: m.buyer, fx: m.fx, listing: m.listing });
  await assert.rejects(() => orphan.service.drawBlindbox({ metabotId: 7, boxId: 9, drawCount: 1 }), /refused to sign: blind box draw payment: the FT transfer round arrived without the transfer check its prep created/);
  assert.equal(orphan.calls.sign.length, 0);
  assert.equal(orphan.calls.cancel.length, 1);
});

test('a draw that fails after signing names its order; a draw that never completes is bounded', async () => {
  const m = blindboxSpaceFixture();
  const state = {
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    blindboxes: [spaceBox(m)],
  };
  const failed = makeService({ ...state, blindbox: { platform: m.platform, prepare: () => m.draft(), finalize: [new Error('payment rejected')] } }, { seller: m.buyer, fx: m.fx, listing: undefined });
  await assert.rejects(
    () => failed.service.drawBlindbox({ metabotId: 7, boxId: 8, drawCount: 1 }),
    (err) => err instanceof MvcNftMarketTradeFailure
      && /payment rejected \(draw order bb_space_1: check nft_blindbox_orders before retrying\)/.test(err.message)
      && err.result.orderId === 'bb_space_1',
  );
  assert.equal(failed.calls.sign.length, 1, 'the payment was signed before the market failed');
  assert.equal(failed.calls.cancel.length, 0, 'a signed payment is not cancelled behind the owner\'s back');

  const stuck = makeService({
    ...state,
    blindbox: {
      platform: m.platform, prepare: () => m.draft(),
      finalize: Array.from({ length: 10 }, () => ({ orderId: 'bb_space_1', boxId: 8, status: 'awaiting_signature', draftId: 'draft-bb-space', signRequests: m.draft().signRequests })),
    },
  }, { seller: m.buyer, fx: m.fx, listing: undefined });
  await assert.rejects(() => stuck.service.drawBlindbox({ metabotId: 7, boxId: 8, drawCount: 1 }), /needed more than 1 signing round \(draw order bb_space_1\)/);
  assert.equal(stuck.calls.sign.length, 1, 'a SPACE draw never signs more than 1 payment round');
});

test('P0-B1..B3: FT blindbox signed prep txid matching, replay refusal, and buy/blindbox TOCTOU pinning', async () => {
  const { signMvcInputsWithPrivateKey } = require('../dist-electron/main/services/mvcInputSigner.js');
  const { mvc, Common, DUST, hex, vaultRequests } = await import('./harness/mvcNftMarketDraftFixtures.mjs');

  // P0-B1: with real P2PKH signatures, Round 2 MUST spend the SIGNED prep txid (not unsigned).
  const m = await blindboxFtFixture();
  const realPrivKey = m.fx.keys.buyer;
  const realBuyerWif = realPrivKey.toWIF();
  // Pre-compute the exact signed prep txid using the real local signer.
  const round1Reqs = m.draft().signRequests;
  const realRound1Sig = signMvcInputsWithPrivateKey({
    privateKeyWif: realBuyerWif,
    walletAddress: m.buyer,
    signRequests: round1Reqs.map((r) => ({
      txIndex: r.txIndex, inputIndex: r.inputIndex, txHex: r.txHex, scriptHex: r.scriptHex,
      satoshis: r.satoshis, sigtype: r.sighashType, address: r.address,
    })),
    expectedAddress: m.buyer,
  });
  const signedPrep = new mvc.Transaction(round1Reqs[0].txHex);
  signedPrep.inputs[0].setScript(
    new mvc.Script()
      .add(Buffer.from(realRound1Sig.signatures[0].sig, 'hex'))
      .add(Buffer.from(realRound1Sig.signatures[0].publicKey, 'hex')),
  );
  assert.notEqual(signedPrep.id, m.prep.id, 'signed MVC prep txid differs from unsigned txid');

  // Build Round 2 pay tx spending the SIGNED prep txid (matching real mainnet behavior).
  const signedPay = new mvc.Transaction(unsigned(m.pay));
  signedPay.inputs[2].prevTxId = Buffer.from(signedPrep.id, 'hex');
  signedPay.inputs[3].prevTxId = Buffer.from(signedPrep.id, 'hex');
  const signedPrepChange = { txId: signedPrep.id, outputIndex: 1, satoshis: 995_000 };
  const realRound2 = {
    orderId: 'bb_ft_real', boxId: 9, status: 'awaiting_signature', step: 2, totalSteps: 2, draftId: 'draft-bb-ft',
    signRequests: [
      { txIndex: 0, inputIndex: 0, txHex: unsigned(signedPay), scriptHex: hex(m.tokenInA), satoshis: DUST, sighashType: 65, address: m.buyer, kind: 'token_transfer' },
      { txIndex: 0, inputIndex: 1, txHex: unsigned(signedPay), scriptHex: hex(m.tokenInB), satoshis: DUST, sighashType: 65, address: m.buyer, kind: 'token_transfer' },
      ...vaultRequests(signedPay, [signedPrepChange], m.buyer, 'Step 2/2: Pay blind box draw'),
    ],
  };
  const ftBox = {
    id: 9, title: 'MFT Box', collectionName: 'ft-box', payoutAddress: m.creator,
    currencyKey: m.currency.key, currencySymbol: 'MFT', currencyKind: 'ft', currencyDecimals: 8,
    ftCodeHash: m.currency.codeHash, ftTokenId: m.currency.tokenId, unitPrice: m.total.toString(), saleFeeBps: 500,
    allowMultiDraw: 1, status: 'active', salePhase: 'live', availableCount: 5,
  };
  const realState = {
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    currencies: [m.currency],
    blindboxes: [ftBox],
    blindbox: {
      platform: m.platform,
      prepare: () => ({ ...m.draft(), orderId: 'bb_ft_real' }),
      finalize: [realRound2, { orderId: 'bb_ft_real', boxId: 9, status: 'delivered', payTxid: 'ab'.repeat(32), wonItems: [] }],
    },
  };
  const { market, calls: realCalls } = stubMarket(realState, m.fx);
  const realStore = { getMetabotById: (id) => (id === 7 ? { id, name: 'Seven', mvc_address: m.buyer } : undefined) };
  const realSignInputs = async (_store, params) => {
    realCalls.sign.push(params);
    return signMvcInputsWithPrivateKey({
      privateKeyWif: realBuyerWif,
      walletAddress: m.buyer,
      signRequests: params.signRequests,
      expectedAddress: params.address,
    });
  };
  const realService = new MvcNftMarketService({ metabotStore: realStore, client: market, signInputs: realSignInputs });
  const realReceipt = await realService.drawBlindbox({
    metabotId: 7, boxId: 9, drawCount: 1,
    expectedCurrencyKey: m.currency.key, expectedPayoutAddress: m.creator, expectedSaleFeeBps: 500,
  });
  assert.equal(realReceipt.status, 'delivered');
  assert.equal(realCalls.sign.length, 2);

  // P0-B2: FT blindbox refuses a 3rd signing round and refuses a replayed prep in round 2.
  const ftReplayPrep = makeService({
    ...realState,
    blindbox: {
      platform: m.platform,
      prepare: () => m.draft(),
      finalize: [{ orderId: 'bb_ft_1', boxId: 9, status: 'awaiting_signature', draftId: 'draft-bb-ft', signRequests: m.draft().signRequests }],
    },
  }, { seller: m.buyer, fx: m.fx, listing: m.listing });
  await assert.rejects(
    () => ftReplayPrep.service.drawBlindbox({ metabotId: 7, boxId: 9, drawCount: 1 }),
    /expected the FT transfer tx in round 2, got a prep tx instead/,
  );
  assert.equal(ftReplayPrep.calls.sign.length, 1);

  const ftThirdRound = makeService({
    ...realState,
    blindbox: {
      platform: m.platform,
      prepare: () => m.draft(),
      finalize: [m.awaitingTransfer(), m.awaitingTransfer()],
    },
  }, { seller: m.buyer, fx: m.fx, listing: m.listing });
  await assert.rejects(
    () => ftThirdRound.service.drawBlindbox({ metabotId: 7, boxId: 9, drawCount: 1 }),
    /needed more than 2 signing rounds/,
  );
  assert.equal(ftThirdRound.calls.sign.length, 2);

  // P0-B3: drawBlindbox refuses currency, payoutAddress, or saleFeeBps TOCTOU swap before preparing draft.
  const { service: pinBlindboxSvc, calls: pinBlindboxCalls } = makeService(realState, { seller: m.buyer, fx: m.fx, listing: m.listing });
  await assert.rejects(
    () => pinBlindboxSvc.drawBlindbox({ metabotId: 7, boxId: 9, drawCount: 1, expectedCurrencyKey: 'SPACE' }),
    /blind box currency changed since approval/,
  );
  await assert.rejects(
    () => pinBlindboxSvc.drawBlindbox({ metabotId: 7, boxId: 9, drawCount: 1, expectedPayoutAddress: fxAddress('other-creator') }),
    /blind box payout address changed since approval/,
  );
  await assert.rejects(
    () => pinBlindboxSvc.drawBlindbox({ metabotId: 7, boxId: 9, drawCount: 1, expectedSaleFeeBps: 250 }),
    /blind box platform fee rate changed since approval/,
  );
  assert.equal(pinBlindboxCalls.prepare.length, 0);

  // P0-B3: buyNft refuses outpoint / currency / kind swap between approval and execution.
  const ftBuyState = {
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    collections: [collectionOf(m.fx, { allowedCurrencies: [m.currency.key] })],
    currencies: [m.currency],
    item: { name: 'NFT #802', listing: listingRow(m.fx, m.listing, m.currency) },
    prepare: { buy: awaiting(m.prepRequests(), 1, 3) },
    finalize: [],
  };
  const { service: pinBuySvc, calls: pinBuyCalls } = makeService(ftBuyState, { seller: m.buyer, fx: m.fx, listing: m.listing });
  await assert.rejects(
    () => pinBuySvc.buyNft({ metabotId: 7, collection: m.fx.queryGenesis, tokenIndex: 802, maxTotal: '1', expectedCurrencyKey: 'SPACE' }),
    /listing currency changed since approval/,
  );
  await assert.rejects(
    () => pinBuySvc.buyNft({ metabotId: 7, collection: m.fx.queryGenesis, tokenIndex: 802, maxTotal: '1', expectedKind: 'space' }),
    /listing currency kind changed since approval/,
  );
  await assert.rejects(
    () => pinBuySvc.buyNft({ metabotId: 7, collection: m.fx.queryGenesis, tokenIndex: 802, maxTotal: '1', expectedOutpoint: `${'00'.repeat(32)}:0` }),
    /listing changed since approval/,
  );
  assert.equal(pinBuyCalls.prepare.length, 0);
  void Common;
});

test('Phase 5 service upgrades: symbol currency resolution, full-album gallery, untruncated wallet, and blindbox payoutAddress', async () => {
  const genesis = '6aca98fc4cff5ca8890bac9335b56960ec80ae75';
  const mbtcKey = `f3bf58064d4a814149df16fea71d3f69c30460ee:${'b1'.repeat(20)}`;
  const mbtc = { key: mbtcKey, symbol: 'mBTC', kind: 'ft', codeHash: 'f3bf58064d4a814149df16fea71d3f69c30460ee', tokenId: 'b1'.repeat(20), decimals: 8, enabled: 1 };
  const owned45 = Array.from({ length: 45 }, (_, idx) => ({ codeHash: NFT_V3_CODE_HASH, genesis, tokenIndex: idx + 1 }));
  const { service, calls } = makeService({
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    currencies: [SPACE, mbtc],
    collections: [{ codeHash: NFT_V3_CODE_HASH, genesis, name: 'MetaBot Avatar', stats: { supply: 100 } }],
    item: (_gen, idx) => {
      if (Number(idx) === 1) {
        return {
          tokenIndex: 1,
          name: 'Avatar #1',
          owner: { address: fxAddress('owner1') },
          listing: { outpoint: `${'aa'.repeat(32)}:0`, txid: 'aa'.repeat(32), vout: 0, kind: 'space', codeHash: NFT_V3_CODE_HASH, genesis, tokenIndex: 1, seller: fxAddress('owner1'), price: '100000000', buyerFee: '2500000', total: '102500000', currency: SPACE },
        };
      }
      if (Number(idx) === 2) {
        return { tokenIndex: 2, name: 'Avatar #2', owner: { address: fxAddress('owner2') }, listing: null };
      }
      return null;
    },
    wallet: { owned: owned45, listings: [], deposits: [] },
    blindboxes: [{
      id: 21, title: 'Payout Box', collectionName: 'MetaBot Avatar',
      creatorAddress: fxAddress('creator'), payoutAddress: fxAddress('payout'),
      currencyKey: 'SPACE', currencySymbol: 'SPACE', currencyKind: 'space', currencyDecimals: 8,
      unitPrice: '100000000', saleFeeBps: 500, allowMultiDraw: 1, status: 'active', salePhase: 'live', availableCount: 10,
    }],
  }, { seller: fxAddress('bot') });

  // Symbol "mBTC" resolves to its canonical codeHash:tokenId key before hitting /listings
  await service.getListings({ collection: 'MetaBot Avatar', currency: 'mBTC' });
  const listingsCall = calls.read.find(([name]) => name === 'getListings');
  assert.equal(listingsCall?.[1]?.currency, mbtcKey);

  // getCollectionItems loads both listed and unlisted items and computes nextStartIndex
  const gallery = await service.getCollectionItems({ collection: 'MetaBot Avatar', startIndex: 0, count: 5 });
  assert.equal(gallery.items.length, 2);
  assert.equal(gallery.items[0].listed, true);
  assert.equal(gallery.items[0].listing?.price, '1');
  assert.equal(gallery.items[1].listed, false);
  assert.equal(gallery.items[1].owner?.address, fxAddress('owner2'));
  assert.equal(gallery.nextStartIndex, 5);

  // getMyWallet never truncates past 30 owned items
  const wallet = await service.getMyWallet({ metabotId: 7 });
  assert.equal(wallet.owned.length, 45);
  assert.equal(wallet.owned[44].tokenIndex, 45);

  // Blindbox view exposes payoutAddress distinct from creatorAddress
  const detail = await service.getBlindbox(21);
  assert.equal(detail.box.payoutAddress, fxAddress('payout'));
  assert.notEqual(detail.box.payoutAddress, detail.box.creatorAddress);
});

test('P2-4: repriceListing pins collection genesis from active listing and refuses ambiguous tokenIndex across collections', async () => {
  const { fx, listing, prepRequests, cancelRequests } = await cancelFixture();
  const genesisA = 'aa'.repeat(20);
  const genesisB = 'bb'.repeat(20);
  const outpoint = `${listing.txId}:0`;

  // 1) Wallet owns #802 in BOTH genesisA and genesisB; active listing is for genesisB.
  //    repriceListing without `collection` must pin genesisB (from active listing), NOT genesisA!
  const listedCalls = [];
  const state = {
    config: { feeBps: 250, feeMinUnits: '0.00002' },
    collections: [
      { genesis: genesisA, name: 'Collection A', codeHash: NFT_V3_CODE_HASH, allowedCurrencies: ['SPACE'] },
      { genesis: genesisB, name: 'Collection B', codeHash: NFT_V3_CODE_HASH, allowedCurrencies: ['SPACE'] },
    ],
    wallet: {
      owned: [
        { genesis: genesisA, codeHash: NFT_V3_CODE_HASH, tokenIndex: 802, name: 'A #802' },
        { genesis: genesisB, codeHash: NFT_V3_CODE_HASH, tokenIndex: 802, name: 'B #802' },
      ],
      listings: [
        { outpoint, txid: listing.txId, vout: 0, kind: 'space', codeHash: NFT_V3_CODE_HASH, genesis: genesisB, tokenIndex: 802, price: '100000', currencyKey: 'SPACE' },
      ],
      deposits: [],
    },
    prepare: { cancel: awaiting(prepRequests) },
    finalize: [awaiting(cancelRequests, 2, 2), completed({ kind: 'space' })],
  };
  const { service } = makeService(state, { seller: fx.addresses.seller, fx, listing });
  service.listNft = async (params) => {
    listedCalls.push(params);
    return {
      action: 'list',
      address: fx.addresses.seller,
      collectionGenesis: params.collection,
      tokenIndex: params.tokenIndex,
      kind: 'space',
      currency: SPACE,
      priceRaw: '200000',
      price: '0.002',
      txids: ['cc'.repeat(32)],
      verified: true,
      broadcasted: true,
    };
  };
  const repriced = await service.repriceListing({ metabotId: 7, outpoint, price: '0.002' });
  assert.equal(listedCalls.length, 1);
  assert.equal(listedCalls[0].collection, genesisB, 'repriceListing must pin genesisB from the active listing rather than picking genesisA');
  assert.equal(repriced.price, '0.002');

  // 2) If active listing metadata is absent and wallet holds #802 in 2 collections (neither matching raw nftGenesis),
  //    repriceListing must refuse instead of silently re-listing the wrong collection.
  const ambiguousState = {
    ...state,
    wallet: {
      owned: [
        { genesis: genesisA, codeHash: NFT_V3_CODE_HASH, tokenIndex: 802, name: 'A #802' },
        { genesis: genesisB, codeHash: NFT_V3_CODE_HASH, tokenIndex: 802, name: 'B #802' },
      ],
      listings: [],
      deposits: [],
    },
    finalize: [awaiting(cancelRequests, 2, 2), completed({ kind: 'space' })],
  };
  const { service: ambiguousService } = makeService(ambiguousState, { seller: fx.addresses.seller, fx, listing });
  let ambiguousListCalled = false;
  ambiguousService.listNft = async () => {
    ambiguousListCalled = true;
    throw new Error('must not be called');
  };
  await assert.rejects(
    () => ambiguousService.repriceListing({ metabotId: 7, outpoint, price: '0.002' }),
    /multiple collections in this wallet hold #802/i,
  );
  assert.equal(ambiguousListCalled, false);
});
