// tests/mvcNftMarketClient.test.mjs — the metaid.market NFT market HTTP client
// (offline: every request is answered by a scripted fetch).
//
// Pins the wire contract the client relies on: envelope handling and error
// shapes, the NFT v3 / allowed-currency filtering the market frontend applies,
// the listing normalization, and the human-verification (PoW) handshake on the
// write routes.
//
// Run: node --test tests/mvcNftMarketClient.test.mjs   (after compile:electron)
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  ABANDONED_MVC_NFT_CANARY_GENESIS,
  DEFAULT_MVC_NFT_MARKET_API_BASE,
  MvcNftMarketApiError,
  MvcNftMarketClient,
  calcNftMarketBuyerFee,
  displayUnitsToRaw,
  formatNftMarketAmount,
  isAbandonedNftGenesis,
  isAllowedNftCurrency,
  isAllowedNftCurrencyKey,
  isMvcNftV3CodeHash,
  rawToDisplayUnits,
} = require('../dist-electron/main/services/mvcNftMarketClient.js');

const V3 = '6d21e1b3cfe22730b567489c003e96e22a23388b';
const LEGACY_V1 = 'e205939ad9956673ce7da9fbd40514b30f66dc35';
const FT_V3 = 'f3bf58064d4a814149df16fea71d3f69c30460ee';
const MBTC = `${FT_V3}:b1ce7fc93d7c291b8ac489057d7bfbd126ed2480`;
const GENESIS = '6aca98fc4cff5ca8890bac9335b56960ec80ae75';
const SELLER = '14yePArZwFA26GuUn4anYxCUTJzgeFdyhT';

const SPACE = { key: 'SPACE', symbol: 'SPACE', kind: 'space', codeHash: '', tokenId: '', decimals: 8, enabled: 1 };
const listing = (overrides = {}) => ({
  buyerFee: '25000000', codeHash: V3, confirmed: true, contractAddress: '1QHtzCe7FTGaUB5NuyxLdetNDMgg3KzvV7',
  currency: { decimals: 8, iconUrl: '', key: 'SPACE', symbol: 'SPACE' }, genesis: GENESIS, height: 205056,
  imageUrl: '', kind: 'space', listedAt: 1798563019768, locked: false, name: 'MetaBot Avatar - Legs 4',
  outpoint: '6958c04537eba38a4313664b74ce59fda4dc18f8ac687bc9aee8fbb134ffb348:0',
  price: '1000000000', seller: SELLER, tokenIndex: 4697, total: '1025000000',
  txid: '6958c04537eba38a4313664b74ce59fda4dc18f8ac687bc9aee8fbb134ffb348', vout: 0,
  ...overrides,
});

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (data) => json({ code: 0, message: 'ok', data });

/** A fetch stand-in that records every call and answers from a handler. */
function scriptedFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const call = { url: new URL(String(url)), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    const reply = await handler(call, calls.length);
    if (!(reply instanceof Response)) throw reply;
    return reply;
  };
  return { fetchImpl, calls };
}

test('base URL: the market default, an override with or without the suffix, and the challenge endpoint', () => {
  assert.equal(DEFAULT_MVC_NFT_MARKET_API_BASE, 'https://api.metaid.market/api-market/api/v1/nft');
  assert.equal(new MvcNftMarketClient().getBaseUrl(), DEFAULT_MVC_NFT_MARKET_API_BASE);
  const trimmed = new MvcNftMarketClient({ baseUrl: 'https://example.test/api-market/' });
  assert.equal(trimmed.getBaseUrl(), 'https://example.test/api-market/api/v1/nft');
  assert.equal(trimmed.getHumanChallengeUrl(), 'https://example.test/api-market/api/v1/auth/human-challenge');
  const full = new MvcNftMarketClient({ baseUrl: 'https://example.test/api/v1/nft' });
  assert.equal(full.getBaseUrl(), 'https://example.test/api/v1/nft');
  assert.equal(full.getHumanChallengeUrl(), 'https://example.test/api/v1/auth/human-challenge');
  const previous = process.env.IDBOTS_NFT_MARKET_API_BASE;
  try {
    process.env.IDBOTS_NFT_MARKET_API_BASE = 'https://env.test/nft';
    assert.equal(new MvcNftMarketClient().getBaseUrl(), 'https://env.test/nft/api/v1/nft');
  } finally {
    if (previous === undefined) delete process.env.IDBOTS_NFT_MARKET_API_BASE;
    else process.env.IDBOTS_NFT_MARKET_API_BASE = previous;
  }
});

test('reads: envelope unwrap, query string, and the v3 / allowed-currency filters the market frontend applies', async () => {
  const { fetchImpl, calls } = scriptedFetch((call) => {
    if (call.url.pathname.endsWith('/config')) return ok({ feeBps: 250, feeMinUnits: '0.00002' });
    if (call.url.pathname.endsWith('/currencies')) {
      return ok({
        currencies: [SPACE, { key: MBTC, symbol: 'mBTC', kind: 'ft', codeHash: FT_V3, tokenId: MBTC.split(':')[1], decimals: 8, enabled: 1 }, { key: 'LEGACY:abc', symbol: 'OLD', kind: 'ft', codeHash: '07e4c5a9f866164108de005be81d40ccbd2e964c', tokenId: 'abc', decimals: 8 }],
        feeBps: 250, feeMinUnits: '0.00002',
      });
    }
    if (call.url.pathname.endsWith('/listings')) {
      return ok({
        items: [
          listing(),
          listing({ codeHash: LEGACY_V1, outpoint: 'aa'.repeat(32) + ':0', txid: 'aa'.repeat(32) }),
          listing({ genesis: ABANDONED_MVC_NFT_CANARY_GENESIS, outpoint: 'bb'.repeat(32) + ':0', txid: 'bb'.repeat(32) }),
          listing({ kind: 'ft', currency: { key: 'LEGACY:abc', symbol: 'OLD', decimals: 8 }, outpoint: 'cc'.repeat(32) + ':0', txid: 'cc'.repeat(32) }),
          listing({ kind: 'ft', currency: { key: MBTC, symbol: 'mBTC', decimals: 8, kind: 'ft' }, outpoint: 'DD'.repeat(32) + ':0' }),
          // A row without an outpoint string gets one from txid:vout.
          listing({ outpoint: '', txid: 'EE'.repeat(32), vout: 3 }),
          { not: 'a listing' },
        ],
        total: 7, nextCursor: 2,
      });
    }
    return json({ code: 404, message: 'collection not found' }, 404);
  });
  const client = new MvcNftMarketClient({ fetchImpl });

  assert.deepEqual(await client.getConfig(), { feeBps: 250, feeMinUnits: '0.00002' });
  const currencies = await client.getCurrencies();
  assert.deepEqual(currencies.currencies.map((cur) => cur.symbol), ['SPACE', 'mBTC'], 'only SPACE and FT v3 currencies are kept');
  assert.equal(currencies.feeBps, 250);

  const page = await client.getListings({ genesis: GENESIS.toUpperCase(), currency: 'SPACE', size: 5000 });
  assert.equal(calls.at(-1).url.pathname, '/api-market/api/v1/nft/listings');
  const query = calls.at(-1).url.searchParams;
  assert.equal(query.get('genesis'), GENESIS, 'the genesis is lowercased');
  assert.equal(query.get('sort'), 'newest', 'newest is the default sort');
  assert.equal(query.get('size'), '200', 'size is capped at the market maximum');
  assert.equal(query.get('currency'), 'SPACE');
  // Kept: the SPACE listing, the FT listing priced in an allowed FT v3, and the synthesized outpoint.
  assert.deepEqual(page.items.map((item) => item.outpoint), [listing().outpoint, `${'dd'.repeat(32)}:0`, `${'ee'.repeat(32)}:3`], 'outpoints are lowercased');
  assert.equal(page.items[0].txid, listing().txid, 'the txid is normalized to lowercase');
  assert.equal(page.total, 3, 'total excludes the listings filtered out');
  assert.equal(page.nextCursor, '2');
  assert.equal(page.items[1].kind, 'ft');

  // A collection the market has not registered answers 404.
  await assert.rejects(() => client.getCollection('00'.repeat(20)), /collection not found/);
});

test('reads: home / collection / item / wallet keep only v3 collections in traded currencies', async () => {
  const { fetchImpl } = scriptedFetch((call) => {
    const path = call.url.pathname;
    if (path.endsWith('/home')) {
      return ok({
        banners: [],
        collections: [
          { codeHash: V3, genesis: GENESIS, name: 'MetaBot Avatar', stats: { listedCount: 7, floors: { SPACE: '1000000000', LEGACY: '5' }, volume24h: { [MBTC]: '12' }, sales24h: { SPACE: 3, OLD: 9 } } },
          { codeHash: LEGACY_V1, genesis: '11'.repeat(20), name: 'Legacy Pins' },
          { codeHash: V3, genesis: ABANDONED_MVC_NFT_CANARY_GENESIS, name: 'Canary' },
        ],
      });
    }
    if (path.endsWith(`/collections/${GENESIS}`)) return ok({ codeHash: V3.toUpperCase(), genesis: GENESIS, name: 'MetaBot Avatar' });
    if (path.endsWith(`/collections/${'22'.repeat(20)}`)) return ok({ codeHash: LEGACY_V1, genesis: '22'.repeat(20), name: 'Legacy' });
    if (path.includes('/items/')) {
      return ok({
        genesis: GENESIS, codeHash: V3, tokenIndex: 4697, name: 'Legs 4', owner: { address: SELLER },
        listing: listing({ codeHash: LEGACY_V1 }),
        trades: [
          { kind: 'sale', codeHash: V3, genesis: GENESIS, tokenIndex: 4697, currencyKey: 'SPACE', price: '100', seller: SELLER, buyer: '1Buyer' },
          { kind: 'sale', codeHash: LEGACY_V1, genesis: GENESIS, tokenIndex: 1, currencyKey: 'SPACE', price: '1', seller: SELLER },
          { kind: 'sale', codeHash: V3, genesis: GENESIS, tokenIndex: 2, currencyKey: 'LEGACY:abc', price: '1', seller: SELLER },
        ],
      });
    }
    if (path.endsWith('/wallet')) {
      return ok({
        owned: [{ codeHash: V3, genesis: GENESIS, tokenIndex: 3 }, { codeHash: LEGACY_V1, genesis: '33'.repeat(20), tokenIndex: 4 }],
        listings: [{ outpoint: 'ee'.repeat(32) + ':0', genesis: GENESIS, tokenIndex: 3, kind: 'space', currencyKey: 'SPACE', price: '5' }, { outpoint: 'ff'.repeat(32) + ':0', genesis: GENESIS, tokenIndex: 5, kind: 'ft', currencyKey: 'LEGACY:abc', price: '5' }],
        deposits: [{ contractTxid: 'a0'.repeat(32), contractVout: 1, tokenTxid: 'b0'.repeat(32), tokenVout: 0, currencyKey: MBTC, amount: '10', status: 'refundable' }, { contractTxid: 'c0'.repeat(32), contractVout: 1, tokenTxid: 'd0'.repeat(32), tokenVout: 0, currencyKey: 'OLD:1', amount: '1' }],
      });
    }
    if (path.endsWith('/activity')) return ok({ trades: [{ kind: 'cancel', codeHash: V3, genesis: GENESIS, tokenIndex: 9, currencyKey: 'SPACE', price: '7', seller: SELLER }, { kind: 'cancel', codeHash: LEGACY_V1, genesis: GENESIS, tokenIndex: 9, currencyKey: 'SPACE', price: '7', seller: SELLER }] });
    throw new Error(`unexpected ${path}`);
  });
  const client = new MvcNftMarketClient({ fetchImpl });

  const home = await client.getHome();
  assert.deepEqual(home.collections.map((col) => col.name), ['MetaBot Avatar']);
  assert.deepEqual(home.collections[0].stats.floors, { SPACE: '1000000000' });
  assert.deepEqual(home.collections[0].stats.volume24h, { [MBTC]: '12' });
  assert.deepEqual(home.collections[0].stats.sales24h, { SPACE: 3 });

  assert.equal((await client.getCollection(GENESIS)).codeHash, V3, 'the collection codehash is normalized to lowercase');
  await assert.rejects(() => client.getCollection(ABANDONED_MVC_NFT_CANARY_GENESIS), /retired/);
  await assert.rejects(() => client.getCollection('22'.repeat(20)), /Only MCP01 NFT v3 collections/);

  const item = await client.getItem(GENESIS, 4697);
  assert.equal(item.listing, null, 'a listing that is not v3 is dropped');
  assert.deepEqual(item.trades.map((trade) => trade.tokenIndex), [4697]);

  const wallet = await client.getWallet({ address: SELLER, genesis: GENESIS });
  assert.deepEqual(wallet.owned.map((o) => o.tokenIndex), [3]);
  assert.deepEqual(wallet.listings.map((l) => l.tokenIndex), [3]);
  assert.deepEqual(wallet.deposits.map((d) => d.currencyKey), [MBTC]);

  assert.deepEqual((await client.getActivity({ genesis: GENESIS, size: 5 })).map((trade) => trade.tokenIndex), [9]);
});

test('errors: market error envelopes, funding shortfalls, non-JSON bodies and network failures', async () => {
  let reply = () => json({ code: 409, message: 'listing is being purchased by someone else' }, 409);
  const { fetchImpl } = scriptedFetch(() => reply());
  const client = new MvcNftMarketClient({ fetchImpl });

  reply = () => json({ code: 409, message: 'listing is being purchased by someone else' }, 409);
  await assert.rejects(() => client.getListings({ genesis: GENESIS }), (err) => err instanceof MvcNftMarketApiError && err.code === 409 && err.httpStatus === 409 && /someone else/.test(err.message));

  reply = () => json({ code: 400, message: 'insufficient SPACE for fund tx', data: null, fundingShortfall: { need: 60000, have: 500 } });
  await assert.rejects(
    () => client.prepareList({ kind: 'space', sellerAddress: SELLER, codeHash: V3, genesis: GENESIS, tokenIndex: 1, price: '546' }),
    (err) => err instanceof MvcNftMarketApiError && err.code === 400 && err.fundingShortfall?.need === 60000 && err.fundingShortfall?.have === 500,
  );

  reply = () => new Response('<html>bad gateway</html>', { status: 502 });
  await assert.rejects(() => client.getConfig(), /non-JSON response \(HTTP 502\)/);

  reply = () => new Response('null', { status: 200 });
  await assert.rejects(() => client.getConfig(), /Invalid NFT market API response/);

  const broken = new MvcNftMarketClient({ fetchImpl: async () => { throw new Error('ECONNRESET'); } });
  await assert.rejects(() => broken.getConfig(), /ECONNRESET/);
  const aborted = new MvcNftMarketClient({ fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))) , timeoutMs: 20 });
  await assert.rejects(() => aborted.getConfig(), /timed out after 20ms/);
});

test('writes: the first call goes without a proof of work; a 403 / 4031 answer triggers a solved challenge and a retry', async () => {
  let enforce = true;
  const { fetchImpl, calls } = scriptedFetch((call) => {
    if (call.url.pathname.endsWith('/auth/human-challenge')) return ok({ challenge: 'v1.1700000000.8.ip.rand.hmac', difficulty: 8 });
    if (call.method === 'POST' && enforce && !call.headers['X-PoW-Nonce']) {
      return json({ code: 4031, message: 'human verification required' }, 403);
    }
    if (call.url.pathname.endsWith('/list/prepare')) return ok({ draftId: 'd1', action: 'list', status: 'awaiting_signature', step: 1, totalSteps: 1, signRequests: [] });
    return ok({ draftId: 'd1', action: 'list', status: 'completed', txids: ['ab'.repeat(32)], verified: true, broadcasted: true });
  });
  const client = new MvcNftMarketClient({ fetchImpl });

  const draft = await client.prepareList({ kind: 'space', sellerAddress: SELLER, codeHash: V3, genesis: GENESIS, tokenIndex: 1, price: '546' });
  assert.equal(draft.draftId, 'd1');
  const writes = calls.filter((call) => call.method === 'POST');
  assert.equal(writes.length, 3, 'prepare without PoW, the challenge, prepare again with PoW');
  assert.equal(writes[0].headers['X-PoW-Nonce'], undefined);
  assert.equal(writes[1].url.pathname, '/api-market/api/v1/auth/human-challenge');
  assert.ok(writes[2].headers['X-PoW-Challenge'] && writes[2].headers['X-PoW-Nonce'], 'the retry carries the solved challenge');
  assert.equal(writes[2].headers['X-Client-Type'], 'web');
  assert.equal(writes[0].body.price, '546');
  assert.equal(writes[0].body.kind, 'space');

  // Once the gateway has asked for a proof, later writes attach one up front.
  const done = await client.finalize({ draftId: 'd1', signatures: [{ txIndex: 0, inputIndex: 0, sig: '00', publicKey: '02' + '11'.repeat(32) }] });
  assert.equal(done.status, 'completed');
  const tail = calls.slice(-2);
  assert.equal(tail[0].url.pathname, '/api-market/api/v1/auth/human-challenge');
  assert.ok(tail[1].headers['X-PoW-Nonce'], 'finalize carries the solved challenge up front');
  assert.deepEqual(Object.keys(tail[1].body).sort(), ['draftId', 'signatures']);

  // With the gateway relaxed the same sequence still succeeds.
  enforce = false;
  const relaxed = new MvcNftMarketClient({ fetchImpl });
  await relaxed.prepareCancel({ sellerAddress: SELLER, listing: { txid: 'ab'.repeat(32), vout: 0 } });
  assert.equal(calls.at(-1).headers['X-PoW-Nonce'], undefined);
});

test('helpers: buyer fee rule, display-unit conversion and currency / collection predicates', () => {
  // ceil(price * bps / 10000), floored at the minimum.
  assert.equal(calcNftMarketBuyerFee(100_000_000_000n, 250, 2000n), 2_500_000_000n);
  assert.equal(calcNftMarketBuyerFee(10_000_000_001n, 250, 2000n), 250_000_001n, 'rounds up');
  assert.equal(calcNftMarketBuyerFee(546n, 250, 2000n), 2000n, 'never below the minimum');
  assert.equal(calcNftMarketBuyerFee(546n, 0, 0n), 0n);

  assert.equal(displayUnitsToRaw('0.00002', 8), 2000n);
  assert.equal(displayUnitsToRaw('1', 8), 100_000_000n);
  assert.equal(displayUnitsToRaw('0.000000001', 8), 1n, 'rounds up when more precise than the currency');
  assert.equal(displayUnitsToRaw('12.5', 0), 13n);
  assert.equal(displayUnitsToRaw('0', 8), 0n);
  assert.equal(displayUnitsToRaw('', 8), 1n, 'the service treats a malformed minimum as 1 raw unit');
  assert.equal(displayUnitsToRaw('-1', 8), 1n);
  assert.equal(displayUnitsToRaw('abc', 8), 1n);
  assert.equal(rawToDisplayUnits(2000n, 8), '0.00002000');
  assert.equal(formatNftMarketAmount('1000000000', 8), '10');
  assert.equal(formatNftMarketAmount('25000000', 8), '0.25');
  assert.equal(formatNftMarketAmount(undefined, 8), '0');
  assert.equal(formatNftMarketAmount('not-a-number', 8), '0');

  assert.equal(isMvcNftV3CodeHash(V3.toUpperCase()), true);
  assert.equal(isMvcNftV3CodeHash(LEGACY_V1), false);
  assert.equal(isAbandonedNftGenesis(ABANDONED_MVC_NFT_CANARY_GENESIS), true);
  assert.equal(isAllowedNftCurrencyKey('SPACE'), true);
  assert.equal(isAllowedNftCurrencyKey(MBTC), true);
  assert.equal(isAllowedNftCurrencyKey('space'), true, 'the currency key is case-insensitive');
  assert.equal(isAllowedNftCurrencyKey('LEGACY:abc'), false);
  assert.equal(isAllowedNftCurrencyKey('SPACE:x'), false);
  assert.equal(isAllowedNftCurrency({ key: 'SPACE', symbol: 'SPACE' }, 'space'), true);
  assert.equal(isAllowedNftCurrency({ key: MBTC, kind: 'ft' }, 'ft'), true);
  assert.equal(isAllowedNftCurrency({ key: 'LEGACY:abc', kind: 'ft' }, 'ft'), false);
  assert.equal(isAllowedNftCurrency(null, 'ft'), false);
});

test('blind boxes: reads hit the public routes; a draw goes prepare → finalize in the vault\'s signature shape and can be released', async () => {
  const BOX = {
    id: 8, assetStandard: 'mrc721', collectionName: 'shabi-ufo', title: 'ShaBI UFO', creatorAddress: SELLER, payoutAddress: SELLER,
    currencyKey: 'SPACE', currencySymbol: 'SPACE', currencyKind: 'space', currencyDecimals: 8,
    unitPrice: '100000000', saleFeeBps: 500, totalSupply: 100, soldCount: 40, maxPerWallet: 10, allowMultiDraw: 1,
    startAt: 0, endAt: 0, status: 'active', salePhase: 'live', availableCount: 60, remainingCount: 60,
  };
  const ORDER = {
    orderId: 'bb_1', boxId: 8, buyerAddress: SELLER, drawCount: 1, currencyKey: 'SPACE', currencySymbol: 'SPACE', currencyDecimals: 8,
    totalAmount: '100000000', creatorAmount: '95000000', feeAmount: '5000000', payTxid: 'ab'.repeat(32), deliveryTxid: 'cd'.repeat(32),
    status: 'delivered', wonItems: [{ itemId: 1, pinId: `${'x'.repeat(64)}i0`, tokenIndex: 3, name: 'UFO 3', imageUrl: 'https://img/3.png', deliveryVout: 1 }],
    createdAt: 1_700_000_000_000,
  };
  const DRAFT = {
    orderId: 'bb_2', boxId: 8, drawCount: 5, currencyKey: 'SPACE', currencyKind: 'space', currencySymbol: 'SPACE', currencyDecimals: 8,
    unitPrice: '100000000', totalAmount: '500000000', creatorAmount: '475000000', feeAmount: '25000000', saleFeeBps: 500,
    draftId: 'd-1', step: 1, totalSteps: 1, leaseUntil: 1_700_000_090_000,
    signRequests: [{ txIndex: 0, inputIndex: 0, txHex: '00', scriptHex: '76a9140088ac', satoshis: 1000, address: SELLER, sighashType: 65, kind: 'p2pkh', description: 'Pay blind box draw' }],
  };
  const { fetchImpl, calls } = scriptedFetch((call) => {
    const path = call.url.pathname;
    if (path.endsWith('/auth/human-challenge')) return ok({ challenge: 'v1.1700000000.8.ip.rand.hmac', difficulty: 8 });
    if (path.endsWith('/blindbox/list')) return ok({ list: [BOX], total: 1, page: 2, size: 5 });
    if (path.endsWith('/blindbox/config')) return ok({ enabled: true, saleFeeBps: 500, platformFeeAddress: SELLER });
    if (path.endsWith('/blindbox/8')) return ok(BOX);
    if (path.endsWith('/blindbox/8/activity')) return ok({ list: [ORDER] });
    if (path.endsWith('/blindbox/orders/mine')) return ok({ list: [ORDER], total: 1, page: 1, size: 20 });
    if (path.endsWith('/blindbox/8/draw/prepare')) return ok(DRAFT);
    if (path.endsWith('/blindbox/draw/finalize')) return ok({ orderId: 'bb_2', boxId: 8, status: 'delivered', step: 1, totalSteps: 1, payTxid: 'ab'.repeat(32), deliveryTxid: 'cd'.repeat(32), wonItems: ORDER.wonItems });
    if (path.endsWith('/blindbox/draw/cancel')) return ok({ canceled: true });
    throw new Error(`unexpected ${path}`);
  });
  const client = new MvcNftMarketClient({ fetchImpl });
  const pathOf = (call) => call.url.pathname.replace('/api-market/api/v1/nft', '');

  const listed = await client.getBlindboxList({ featured: true, page: 2, size: 5 });
  assert.equal(pathOf(calls[0]), '/blindbox/list');
  assert.equal(calls[0].url.searchParams.get('featured'), 'true');
  assert.equal(calls[0].url.searchParams.get('page'), '2');
  assert.equal(calls[0].url.searchParams.get('size'), '5');
  assert.equal(listed.total, 1);
  assert.equal(listed.boxes[0].title, 'ShaBI UFO');
  await client.getBlindboxList();
  assert.equal(calls[1].url.searchParams.has('featured'), false);

  assert.equal((await client.getBlindboxConfig()).platformFeeAddress, SELLER);
  assert.equal((await client.getBlindboxDetail(8)).payoutAddress, SELLER);
  assert.equal(pathOf(calls.at(-1)), '/blindbox/8');
  const activity = await client.getBlindboxActivity('8', 99);
  assert.equal(pathOf(calls.at(-1)), '/blindbox/8/activity');
  assert.equal(calls.at(-1).url.searchParams.get('limit'), '50', 'the activity limit is clamped to what the route accepts');
  assert.equal(activity[0].wonItems[0].name, 'UFO 3');
  const mine = await client.getMyBlindboxOrders({ address: SELLER, boxId: 8 });
  assert.equal(pathOf(calls.at(-1)), '/blindbox/orders/mine');
  assert.equal(calls.at(-1).url.searchParams.get('buyerAddress'), SELLER);
  assert.equal(calls.at(-1).url.searchParams.get('boxId'), '8');
  assert.equal(mine.total, 1);

  const draft = await client.prepareBlindboxDraw({ boxId: 8, buyerAddress: SELLER, drawCount: 5 });
  const prepareCall = calls.filter((call) => call.method === 'POST').at(-1);
  assert.equal(pathOf(prepareCall), '/blindbox/8/draw/prepare');
  assert.deepEqual(prepareCall.body, { buyerAddress: SELLER, drawCount: 5 });
  assert.equal(draft.orderId, 'bb_2');
  assert.equal(draft.signRequests[0].sighashType, 65, 'the vault shape is passed through untouched');

  const signatures = [{ txIndex: 0, inputIndex: 0, sigHex: 'aa', pubKeyHex: '02bb' }];
  const done = await client.finalizeBlindboxDraw({ orderId: 'bb_2', buyerAddress: SELLER, draftId: 'd-1', signatures });
  const finalizeCall = calls.filter((call) => call.method === 'POST').at(-1);
  assert.equal(pathOf(finalizeCall), '/blindbox/draw/finalize');
  assert.deepEqual(finalizeCall.body, { orderId: 'bb_2', buyerAddress: SELLER, draftId: 'd-1', signatures });
  assert.equal(done.status, 'delivered');
  assert.equal(done.wonItems.length, 1);

  const released = await client.cancelBlindboxDraw({ orderId: 'bb_2', buyerAddress: SELLER });
  assert.equal(released.canceled, true);
  assert.deepEqual(calls.filter((call) => call.method === 'POST').at(-1).body, { orderId: 'bb_2', buyerAddress: SELLER });

  // Market errors keep their status; a list without rows is simply empty.
  const missing = new MvcNftMarketClient({
    fetchImpl: scriptedFetch(() => json({ code: 404, message: 'blindbox not found' }, 404)).fetchImpl,
  });
  await assert.rejects(() => missing.getBlindboxDetail(999), (err) => err instanceof MvcNftMarketApiError && err.httpStatus === 404);
  const sparse = new MvcNftMarketClient({ fetchImpl: scriptedFetch(() => ok({})).fetchImpl });
  assert.deepEqual(await sparse.getBlindboxList(), { boxes: [], total: 0 });
  assert.deepEqual(await sparse.getBlindboxActivity(8), []);
});
