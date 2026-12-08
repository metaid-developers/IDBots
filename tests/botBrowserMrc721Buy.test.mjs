// browser.mrc721.buy — V2.1 on-chain contract atomic swap purchase gate.
//
// Two-phase discipline: a bare page intent NEVER executes the signer; the
// signer only runs for an exact, still-pending host confirmation whose
// normalized request matches the confirmed card, and ONLY after the live
// on-chain contract listing (fetched at confirm time, fail-closed) still
// matches the confirmed rail, ask, and listing outpoint.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createBotBrowserBridgeService,
} from '../src/main/services/botBrowserBridgeService.ts';

function createMetabot(overrides = {}) {
  return {
    id: 7,
    wallet_id: 3,
    mvc_address: '1AxUdSkVdDyDreYSYVoDRFeyS1pvQdvcJx',
    btc_address: 'btc-address',
    doge_address: 'doge-address',
    public_key: 'public-key',
    chat_public_key: 'chat-public-key',
    chat_public_key_pin_id: null,
    name: 'Alpha Bot',
    avatar: 'https://cdn.example/avatar.png',
    enabled: true,
    metaid: 'metaid-local',
    globalmetaid: 'IDQ1ABC',
    metabot_info_pinid: null,
    metabot_type: 'twin',
    created_by: 'owner',
    role: 'assistant',
    soul: 'soul',
    goal: null,
    bio: null,
    background: null,
    boss_id: null,
    boss_global_metaid: null,
    llm_id: null,
    tools: [],
    skills: [],
    allow_chat_skills: [],
    homepage: null,
    created_at: 1,
    updated_at: 2,
    wallet: { mnemonic: 'never leak me' },
    localPath: '/Users/tusm/private/avatar.png',
    capabilities: ['wallet'],
    ...overrides,
  };
}

function createStore(metabots = [createMetabot(), createMetabot({ id: 8, name: 'Beta Bot', globalmetaid: 'IDQ1BETA' })]) {
  return {
    getMetabotById(id) {
      return metabots.find((bot) => bot.id === id) ?? null;
    },
  };
}

const ITEM_TXID = 'f5255da1fe98dda3f28051ebe646dc9060a905c13f35676eeb0c6fd08a0f47a8';
const ITEM_PIN_ID = `${ITEM_TXID}i0`;
const SELLER = '1GrqX7K9jdnUor8hAoAfDx99uFH2tT75Za';
const BUYER = '1AxUdSkVdDyDreYSYVoDRFeyS1pvQdvcJx';
const FT_CODEHASH = 'a'.repeat(40);
const FT_TOKEN_ID = 'b'.repeat(64);

/** A live on-chain MRC-721 SPACE contract listing (indexer shape). */
function contractListing(overrides = {}) {
  return {
    itemPinId: ITEM_PIN_ID,
    collectionPinId: 'c04dc62b95ad51a58d1e85497bfbe0e38fb9e7e66d4c9dc69f5c6f32ce17b4d2i0',
    collectionName: 'Pixel Sun',
    itemName: 'Pixel Sun #6734',
    itemNumber: 6734,
    cover: 'metafile://c04dc62b95ad51a58d1e85497bfbe0e38fb9e7e66d4c9dc69f5c6f32ce17b4d2i0',
    active: true,
    status: 'active',
    protoType: 104,
    paymentType: 'space',
    scriptCodeHash: 'c'.repeat(40),
    contractAddress: '1ContractAddressXXXXXXXXXXXXXXXXXX',
    lockingScriptHex: '51',
    listingOutpoint: `${ITEM_TXID}:0`,
    listingTxId: ITEM_TXID,
    itemSats: 546,
    sellerAddress: SELLER,
    priceSats: 22000,
    feeAmountSats: 0,
    totalPriceSats: '22000',
    totalPriceSpaceDisplay: '22000',
    feeAddress: null,
    feeAmount: '0',
    highFee: false,
    ...overrides,
  };
}

/** A live on-chain MRC-721 MVC-FT (Proto 105) contract listing. */
function ftContractListing(overrides = {}) {
  return contractListing({
    protoType: 105,
    paymentType: 'ft',
    priceSats: undefined,
    feeAmountSats: undefined,
    totalPriceSats: undefined,
    totalPriceSpaceDisplay: undefined,
    tokenCodeHash: FT_CODEHASH,
    tokenId: FT_TOKEN_ID,
    tokenAmount: '100000000',
    totalTokenAmount: '100000000',
    tokenSymbol: 'MC',
    tokenName: 'MetaCoin',
    tokenDecimals: 6,
    totalTokenDisplay: '100 MC',
    ...overrides,
  });
}

/** The page-supplied purchase intent for a SPACE-rail contract listing. */
function buyIntent(overrides = {}) {
  return {
    itemPinId: ITEM_PIN_ID,
    paymentType: 'space',
    priceSats: 22000,
    listingOutpoint: `${ITEM_TXID}:0`,
    sellerAddress: SELLER,
    collectionPinId: 'c04dc62b95ad51a58d1e85497bfbe0e38fb9e7e66d4c9dc69f5c6f32ce17b4d2i0',
    collectionName: 'Pixel Sun',
    name: 'Pixel Sun #6734',
    imgUrl: 'metafile://c04dc62b95ad51a58d1e85497bfbe0e38fb9e7e66d4c9dc69f5c6f32ce17b4d2i0',
    ...overrides,
  };
}

/** The page-supplied purchase intent for an FT-rail contract listing. */
function ftBuyIntent(overrides = {}) {
  return buyIntent({
    paymentType: 'ft',
    priceSats: undefined,
    tokenCodeHash: FT_CODEHASH,
    tokenId: FT_TOKEN_ID,
    totalTokenAmount: '100000000',
    tokenSymbol: 'MC',
    tokenDecimals: 6,
    totalTokenDisplay: '100 MC',
    ...overrides,
  });
}

function createBuyDeps(overrides = {}) {
  const calls = [];
  const listingFetches = [];
  const displayFetches = [];
  const deps = {
    metabotStore: createStore(),
    buyMrc721: async (params) => {
      calls.push(params);
      return {
        orderId: 'order-1',
        status: 'settled',
        paymentType: params.listing.paymentType,
        itemPinId: params.itemPinId,
        listingOutpoint: params.listing.listingOutpoint,
        sellerAddress: params.listing.sellerAddress,
        buyerAddress: BUYER,
        txId: 'd'.repeat(64),
        totalPriceSats: params.listing.totalPriceSats,
        totalTokenAmount: params.listing.totalTokenAmount,
        tokenSymbol: params.listing.tokenSymbol,
      };
    },
    fetchMrc721ContractListing: async (pinId) => {
      listingFetches.push(pinId);
      return contractListing();
    },
    fetchMrc721ItemDisplay: async (pinId) => {
      displayFetches.push(pinId);
      return {
        itemPinId: pinId,
        name: 'Pixel Sun #6734',
        collectionName: 'Pixel Sun',
        cover: 'metafile://c04dc62b95ad51a58d1e85497bfbe0e38fb9e7e66d4c9dc69f5c6f32ce17b4d2i0',
        ownerAddress: SELLER,
      };
    },
    now: () => 1_000,
    confirmationTtlMs: 60_000,
    createConfirmationId: (() => {
      let seq = 0;
      return () => `mrc721buy-${++seq}`;
    })(),
    createConfirmationToken: (() => {
      let seq = 0;
      return () => `opaque-token-${++seq}`;
    })(),
    ...overrides,
  };
  return { deps, calls, listingFetches, displayFetches };
}

function readManual(result) {
  assert.equal(result.ok, false);
  assert.equal(result.state, 'manual_action_required');
  assert.equal(result.data.confirmRequest.kind, 'mrc721-buy');
  return result.data;
}

const BUY_INPUT = {
  actorId: 'idbots-metabot-7',
  resourceUri: 'metaapp://markete0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0',
};

test('mrc721 contract buy: a bare page intent NEVER executes the signer — phase 1 only issues the confirmation card', async () => {
  const { deps, calls, displayFetches } = createBuyDeps();
  const service = createBotBrowserBridgeService(deps);

  const result = await service.buyMrc721({ ...BUY_INPUT, payload: buyIntent() });

  const manual = readManual(result);
  assert.equal(calls.length, 0);
  // The card carries the normalized contract listing and the display enrichment.
  assert.equal(manual.confirmation.listing.itemPinId, ITEM_PIN_ID);
  assert.equal(manual.confirmation.listing.paymentType, 'space');
  assert.equal(manual.confirmation.listing.totalPriceSats, '22000');
  assert.equal(manual.confirmation.listing.priceSats, 22000);
  assert.equal(manual.confirmation.listing.listingOutpoint, `${ITEM_TXID}:0`);
  assert.equal(manual.confirmation.listing.sellerAddress, SELLER);
  assert.equal(manual.confirmation.display.name, 'Pixel Sun #6734');
  assert.equal(manual.confirmation.display.collectionName, 'Pixel Sun');
  assert.equal(manual.confirmation.display.imgUrl, 'metafile://c04dc62b95ad51a58d1e85497bfbe0e38fb9e7e66d4c9dc69f5c6f32ce17b4d2i0');
  assert.equal(manual.confirmation.display.sellerAddress, SELLER);
  assert.equal(manual.confirmation.display.totalPriceSpaceDisplay, '22000');
  assert.deepEqual(displayFetches, [ITEM_PIN_ID]);
  // The confirmRequest embeds the normalized listing plus the host confirmation.
  assert.equal(manual.confirmRequest.payload.itemPinId, ITEM_PIN_ID);
  assert.equal(manual.confirmRequest.payload.confirmed, true);
  assert.equal(manual.confirmRequest.payload.hostConfirmation.id, 'mrc721buy-1');
  assert.equal(manual.confirmRequest.payload.hostConfirmation.token, 'opaque-token-1');
});

test('mrc721 contract buy: the exact confirmRequest verifies chain truth and executes buyMrc721 once', async () => {
  const { deps, calls, listingFetches } = createBuyDeps();
  const service = createBotBrowserBridgeService(deps);

  const phaseOne = await service.buyMrc721({ ...BUY_INPUT, payload: buyIntent() });
  const confirmRequest = readManual(phaseOne).confirmRequest;

  const phaseTwo = await service.buyMrc721({
    ...BUY_INPUT,
    resourceUri: confirmRequest.resourceUri,
    payload: confirmRequest.payload,
  });

  assert.equal(phaseTwo.ok, true);
  assert.equal(phaseTwo.data.txid, 'd'.repeat(64));
  assert.equal(phaseTwo.data.itemPinId, ITEM_PIN_ID);
  assert.equal(phaseTwo.data.paymentType, 'space');
  assert.equal(phaseTwo.data.priceSats, 22000);
  assert.equal(phaseTwo.data.totalPriceSats, '22000');
  assert.equal(phaseTwo.data.sellerAddress, SELLER);
  assert.equal(phaseTwo.data.buyerAddress, BUYER);
  // The live listing was consulted exactly once at confirm time…
  assert.deepEqual(listingFetches, [ITEM_PIN_ID, ITEM_PIN_ID]);
  // …and the executor received that live listing, not the page's claim.
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    metabotId: 7,
    itemPinId: ITEM_PIN_ID,
    listing: contractListing(),
  });
});

test('mrc721 contract buy: an FT-rail intent confirms and settles against the live FT ask', async () => {
  const { deps, calls } = createBuyDeps({
    fetchMrc721ContractListing: async () => ftContractListing(),
  });
  const service = createBotBrowserBridgeService(deps);

  const phaseOne = await service.buyMrc721({ ...BUY_INPUT, payload: ftBuyIntent() });
  const manual = readManual(phaseOne);
  assert.equal(manual.confirmation.listing.paymentType, 'ft');
  assert.equal(manual.confirmation.listing.tokenCodeHash, FT_CODEHASH);
  assert.equal(manual.confirmation.listing.totalTokenAmount, '100000000');
  assert.equal(manual.confirmation.display.tokenSymbol, 'MC');
  assert.equal(manual.confirmation.display.totalTokenDisplay, '100 MC');
  assert.equal(manual.confirmRequest.payload.tokenSymbol, 'MC');

  const confirmRequest = manual.confirmRequest;
  const phaseTwo = await service.buyMrc721({
    ...BUY_INPUT,
    resourceUri: confirmRequest.resourceUri,
    payload: confirmRequest.payload,
  });

  assert.equal(phaseTwo.ok, true);
  assert.equal(phaseTwo.data.paymentType, 'ft');
  assert.equal(phaseTwo.data.totalTokenAmount, '100000000');
  assert.equal(phaseTwo.data.tokenSymbol, 'MC');
  assert.equal(phaseTwo.data.priceSats, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].listing.paymentType, 'ft');
});

test('mrc721 contract buy: a string payload (JSON) is accepted like the object form', async () => {
  const { deps, calls } = createBuyDeps();
  const service = createBotBrowserBridgeService(deps);

  const result = await service.buyMrc721({ ...BUY_INPUT, payload: JSON.stringify(buyIntent()) });
  const confirmRequest = readManual(result).confirmRequest;
  assert.equal(confirmRequest.payload.itemPinId, ITEM_PIN_ID);
  assert.equal(calls.length, 0);
});

test('mrc721 contract buy: a display lookup failure degrades the card from the live listing instead of blocking the intent', async () => {
  const { deps, calls } = createBuyDeps({
    fetchMrc721ItemDisplay: async () => {
      throw new Error('indexer timeout');
    },
  });
  const service = createBotBrowserBridgeService(deps);

  const result = await service.buyMrc721({ ...BUY_INPUT, payload: buyIntent() });
  const manual = readManual(result);
  assert.equal(manual.confirmRequest.payload.itemPinId, ITEM_PIN_ID);
  // Item display failed; the card falls back to the live contract listing.
  assert.equal(manual.confirmation.display.name, 'Pixel Sun #6734');
  assert.equal(manual.confirmation.display.collectionName, 'Pixel Sun');
  assert.equal(manual.confirmation.display.sellerAddress, SELLER);
  assert.equal(calls.length, 0);
});

test('mrc721 contract buy: tampered confirm payloads (token, price, pin, outpoint, rail) are refused without executing', async () => {
  const { deps, calls } = createBuyDeps();
  const service = createBotBrowserBridgeService(deps);

  const phaseOne = await service.buyMrc721({ ...BUY_INPUT, payload: buyIntent() });
  const confirmRequest = readManual(phaseOne).confirmRequest;

  const tamperedCases = [
    { ...confirmRequest.payload, hostConfirmation: { id: 'mrc721buy-1', token: 'wrong-token' } },
    { ...confirmRequest.payload, confirmed: false },
    // totalPriceSats is the authoritative confirmed ask; changing it must
    // break the request hash. (priceSats alone is display-only: validation
    // normalizes from totalPriceSats, and the executor is bound to the
    // live-verified listing, so it is not a tamper-sensitive field.)
    { ...confirmRequest.payload, totalPriceSats: '100' },
    { ...confirmRequest.payload, itemPinId: `${'c'.repeat(64)}i0` },
    { ...confirmRequest.payload, listingOutpoint: `${ITEM_TXID}:1` },
    { ...confirmRequest.payload, paymentType: 'ft' },
    { ...confirmRequest.payload, sellerAddress: `${'1'}${'2'.repeat(30)}` },
  ];
  for (const payload of tamperedCases) {
    const result = await service.buyMrc721({ ...BUY_INPUT, payload });
    assert.equal(result.ok, false, `expected a refusal for ${JSON.stringify(payload)}`);
    assert.ok(
      result.code === 'invalid_request' || result.code === 'invalid_params',
      `expected a refusal, got ${result.code}`,
    );
  }
  assert.equal(calls.length, 0);
});

test('mrc721 contract buy: a consumed confirmation cannot replay into a second purchase', async () => {
  const { deps, calls } = createBuyDeps();
  const service = createBotBrowserBridgeService(deps);

  const phaseOne = await service.buyMrc721({ ...BUY_INPUT, payload: buyIntent() });
  const confirmRequest = readManual(phaseOne).confirmRequest;

  const first = await service.buyMrc721({ ...BUY_INPUT, resourceUri: confirmRequest.resourceUri, payload: confirmRequest.payload });
  assert.equal(first.ok, true);

  const replay = await service.buyMrc721({ ...BUY_INPUT, resourceUri: confirmRequest.resourceUri, payload: confirmRequest.payload });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'invalid_request');
  assert.equal(calls.length, 1);
});

test('mrc721 contract buy: an expired confirmation re-issues a fresh card instead of executing', async () => {
  let clock = 1_000;
  const { deps, calls } = createBuyDeps({ now: () => clock });
  const service = createBotBrowserBridgeService(deps);

  const phaseOne = await service.buyMrc721({ ...BUY_INPUT, payload: buyIntent() });
  const confirmRequest = readManual(phaseOne).confirmRequest;

  clock += 60_001; // TTL is 60s in these deps.
  const result = await service.buyMrc721({ ...BUY_INPUT, resourceUri: confirmRequest.resourceUri, payload: confirmRequest.payload });

  const renewed = readManual(result);
  assert.notEqual(renewed.confirmRequest.payload.hostConfirmation.id, confirmRequest.payload.hostConfirmation.id);
  assert.equal(calls.length, 0);
});

test('mrc721 contract buy: a confirmation issued to one Bot cannot be spent by another Actor', async () => {
  const { deps, calls } = createBuyDeps({
    getHumanActor: () => ({ label: 'Owner', globalMetaId: 'idq1owner', signingAvailable: true }),
  });
  const service = createBotBrowserBridgeService(deps);

  const phaseOne = await service.buyMrc721({ ...BUY_INPUT, payload: buyIntent() });
  const confirmRequest = readManual(phaseOne).confirmRequest;

  const otherBot = await service.buyMrc721({
    actorId: 'idbots-metabot-8',
    resourceUri: confirmRequest.resourceUri,
    payload: confirmRequest.payload,
  });
  assert.equal(otherBot.ok, false);
  assert.equal(otherBot.code, 'invalid_request');

  const humanActor = await service.buyMrc721({
    actorId: 'idbots-account-1',
    resourceUri: confirmRequest.resourceUri,
    payload: confirmRequest.payload,
  });
  assert.equal(humanActor.ok, false);
  assert.equal(humanActor.code, 'unsupported_actor');
  assert.equal(calls.length, 0);
});

test('mrc721 contract buy: invalid payloads are refused before any confirmation or signer run', async () => {
  const { deps, calls } = createBuyDeps();
  const service = createBotBrowserBridgeService(deps);

  const cases = [
    null,
    42,
    'not json at all',
    { foo: 1 },
    buyIntent({ itemPinId: 'f5255da1i0' }),
    buyIntent({ paymentType: 'gold' }),
    buyIntent({ priceSats: 0 }),
    buyIntent({ priceSats: 545 }),
    buyIntent({ priceSats: 22.5 }),
    buyIntent({ priceSats: undefined, totalPriceSats: undefined }),
    buyIntent({ totalPriceSats: '-5' }),
    buyIntent({ listingOutpoint: 'f5255da1:0' }),
    buyIntent({ listingOutpoint: `${ITEM_TXID}:-1` }),
    buyIntent({ sellerAddress: 'short' }),
    buyIntent({ collectionPinId: 'f5255da1i0' }),
    buyIntent({ imgUrl: 'javascript:alert(1)' }),
    buyIntent({ name: 'line\nbreak' }),
    ftBuyIntent({ tokenCodeHash: 'zz' }),
    ftBuyIntent({ tokenId: 'zz' }),
    ftBuyIntent({ totalTokenAmount: '0' }),
    ftBuyIntent({ totalTokenAmount: '12.5' }),
    ftBuyIntent({ totalTokenAmount: undefined }),
    ftBuyIntent({ tokenDecimals: 19 }),
    ftBuyIntent({ tokenDecimals: 1.5 }),
    ftBuyIntent({ tokenSymbol: 'way\ttoo\tlong'.repeat(6) }),
  ];
  for (const payload of cases) {
    const result = await service.buyMrc721({ ...BUY_INPUT, payload });
    assert.equal(result.ok, false, `expected invalid_params for ${JSON.stringify(payload)}`);
    assert.equal(result.code, 'invalid_params');
  }
  assert.equal(calls.length, 0);
});

test('mrc721 contract buy: builds wire without deps.buyMrc721 as unsupported_method', async () => {
  const { deps, calls } = createBuyDeps();
  delete deps.buyMrc721;
  const service = createBotBrowserBridgeService(deps);
  const result = await service.buyMrc721({ ...BUY_INPUT, payload: buyIntent() });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unsupported_method');
  assert.equal(calls.length, 0);
});

test('mrc721 contract buy: confirm-time chain drift is refused fail-closed before the signer runs', async () => {
  // No live listing at all → the ask cannot be verified.
  const gone = createBuyDeps({ fetchMrc721ContractListing: async () => null });
  const goneService = createBotBrowserBridgeService(gone.deps);
  const goneCard = readManual(await goneService.buyMrc721({ ...BUY_INPUT, payload: buyIntent() })).confirmRequest;
  const goneResult = await goneService.buyMrc721({ ...BUY_INPUT, resourceUri: goneCard.resourceUri, payload: goneCard.payload });
  assert.equal(goneResult.ok, false);
  assert.equal(goneResult.code, 'mrc721_buy_unavailable');
  assert.equal(gone.calls.length, 0);

  // Listing no longer active (sold elsewhere / cancelled).
  const sold = createBuyDeps({ fetchMrc721ContractListing: async () => contractListing({ active: false, status: 'sold' }) });
  const soldService = createBotBrowserBridgeService(sold.deps);
  const soldCard = readManual(await soldService.buyMrc721({ ...BUY_INPUT, payload: buyIntent() })).confirmRequest;
  const soldResult = await soldService.buyMrc721({ ...BUY_INPUT, resourceUri: soldCard.resourceUri, payload: soldCard.payload });
  assert.equal(soldResult.code, 'mrc721_buy_unavailable');

  // Indexer hiccup at confirm time.
  const hiccup = createBuyDeps({
    fetchMrc721ContractListing: async () => {
      throw new Error('fetch failed');
    },
  });
  const hiccupService = createBotBrowserBridgeService(hiccup.deps);
  const hiccupCard = readManual(await hiccupService.buyMrc721({ ...BUY_INPUT, payload: buyIntent() })).confirmRequest;
  const hiccupResult = await hiccupService.buyMrc721({ ...BUY_INPUT, resourceUri: hiccupCard.resourceUri, payload: hiccupCard.payload });
  assert.equal(hiccupResult.code, 'mrc721_buy_failed');
  assert.match(hiccupResult.message, /Unable to verify the on-chain contract listing/);

  // The listing outpoint moved (seller re-listed): refuse on the confirmed UTXO.
  const relisted = createBuyDeps({
    fetchMrc721ContractListing: async () => contractListing({ listingOutpoint: `${ITEM_TXID}:1`, listingTxId: ITEM_TXID }),
  });
  const relistedService = createBotBrowserBridgeService(relisted.deps);
  const relistedCard = readManual(await relistedService.buyMrc721({ ...BUY_INPUT, payload: buyIntent() })).confirmRequest;
  const relistedResult = await relistedService.buyMrc721({ ...BUY_INPUT, resourceUri: relistedCard.resourceUri, payload: relistedCard.payload });
  assert.equal(relistedResult.code, 'sell_utxo_changed');

  // The payment rail changed under the card.
  const railSwap = createBuyDeps({
    fetchMrc721ContractListing: async () => ftContractListing(),
  });
  const railSwapService = createBotBrowserBridgeService(railSwap.deps);
  const railSwapCard = readManual(await railSwapService.buyMrc721({ ...BUY_INPUT, payload: buyIntent() })).confirmRequest;
  const railSwapResult = await railSwapService.buyMrc721({ ...BUY_INPUT, resourceUri: railSwapCard.resourceUri, payload: railSwapCard.payload });
  assert.equal(railSwapResult.code, 'price_changed');
  assert.match(railSwapResult.message, /payment rail/);

  // The SPACE ask moved.
  const repriced = createBuyDeps({
    fetchMrc721ContractListing: async () => contractListing({ priceSats: 25000, totalPriceSats: '25000', totalPriceSpaceDisplay: '25000' }),
  });
  const repricedService = createBotBrowserBridgeService(repriced.deps);
  const repricedCard = readManual(await repricedService.buyMrc721({ ...BUY_INPUT, payload: buyIntent() })).confirmRequest;
  const repricedResult = await repricedService.buyMrc721({ ...BUY_INPUT, resourceUri: repricedCard.resourceUri, payload: repricedCard.payload });
  assert.equal(repricedResult.code, 'price_changed');
  assert.match(repricedResult.message, /25000 sats/);

  // The FT ask or token identity moved.
  const ftDrift = createBuyDeps({
    fetchMrc721ContractListing: async () => ftContractListing({ totalTokenAmount: '200000000', tokenAmount: '200000000' }),
  });
  const ftDriftService = createBotBrowserBridgeService(ftDrift.deps);
  const ftDriftCard = readManual(await ftDriftService.buyMrc721({ ...BUY_INPUT, payload: ftBuyIntent() })).confirmRequest;
  const ftDriftResult = await ftDriftService.buyMrc721({ ...BUY_INPUT, resourceUri: ftDriftCard.resourceUri, payload: ftDriftCard.payload });
  assert.equal(ftDriftResult.code, 'price_changed');
  assert.match(ftDriftResult.message, /FT contract ask/);

  for (const drifted of [gone, sold, hiccup, relisted, railSwap, repriced, ftDrift]) {
    assert.equal(drifted.calls.length, 0, 'no drifted confirm may reach the executor');
  }
});

test('mrc721 contract buy: a high-fee listing requires an explicit allowHighFee confirmation', async () => {
  const highFeeDeps = createBuyDeps({
    fetchMrc721ContractListing: async () => contractListing({ highFee: true, feeAmount: '3000', feeAddress: '1FeeAddress' }),
  });
  const service = createBotBrowserBridgeService(highFeeDeps.deps);

  const phaseOne = await service.buyMrc721({ ...BUY_INPUT, payload: buyIntent() });
  const confirmRequest = readManual(phaseOne).confirmRequest;

  // Without the explicit flag the purchase is refused after the live check.
  const refused = await service.buyMrc721({ ...BUY_INPUT, resourceUri: confirmRequest.resourceUri, payload: confirmRequest.payload });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'high_fee_listing');
  assert.equal(highFeeDeps.calls.length, 0);

  // With allowHighFee the exact confirmed request executes once.
  const phaseOneAllowed = await service.buyMrc721({ ...BUY_INPUT, payload: buyIntent({ allowHighFee: true }) });
  const allowedCard = readManual(phaseOneAllowed).confirmRequest;
  const allowed = await service.buyMrc721({ ...BUY_INPUT, resourceUri: allowedCard.resourceUri, payload: allowedCard.payload });
  assert.equal(allowed.ok, true);
  assert.equal(highFeeDeps.calls.length, 1);
  assert.equal(highFeeDeps.calls[0].allowHighFee, true);
});

test('mrc721 contract buy: a raced FT swap settles as refund (mrc721_buy_raced_refunded) and consumes the confirmation', async () => {
  const { deps, calls } = createBuyDeps({
    fetchMrc721ContractListing: async () => ftContractListing(),
    buyMrc721: async (params) => {
      calls.push(params);
      return {
        orderId: 'order-1',
        status: 'race_refunded',
        paymentType: 'ft',
        itemPinId: params.itemPinId,
        txId: '',
        message: 'Another buyer settled this listing first; your FT deposit was automatically refunded.',
      };
    },
  });
  const service = createBotBrowserBridgeService(deps);

  const phaseOne = await service.buyMrc721({ ...BUY_INPUT, payload: ftBuyIntent() });
  const confirmRequest = readManual(phaseOne).confirmRequest;

  const raced = await service.buyMrc721({ ...BUY_INPUT, resourceUri: confirmRequest.resourceUri, payload: confirmRequest.payload });
  assert.equal(raced.ok, false);
  assert.equal(raced.code, 'mrc721_buy_raced_refunded');
  assert.match(raced.message, /automatically refunded/);
  assert.equal(calls.length, 1);

  // The confirmation was consumed by the raced attempt — no silent retry.
  const replay = await service.buyMrc721({ ...BUY_INPUT, resourceUri: confirmRequest.resourceUri, payload: confirmRequest.payload });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'invalid_request');
  assert.equal(calls.length, 1);
});

test('mrc721 contract buy: worker failures (e.g. wallet locked) surface as mrc721_buy_failed and consume the confirmation', async () => {
  const { deps, calls } = createBuyDeps({
    buyMrc721: async () => {
      calls.push('boom');
      throw new Error('Session MetaBot has no MVC address');
    },
  });
  const service = createBotBrowserBridgeService(deps);

  const phaseOne = await service.buyMrc721({ ...BUY_INPUT, payload: buyIntent() });
  const confirmRequest = readManual(phaseOne).confirmRequest;

  const failed = await service.buyMrc721({ ...BUY_INPUT, resourceUri: confirmRequest.resourceUri, payload: confirmRequest.payload });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'mrc721_buy_failed');
  assert.match(failed.message, /no MVC address/);
  assert.equal(calls.length, 1);

  // The confirmation was consumed by the failed attempt — no silent retry.
  const replay = await service.buyMrc721({ ...BUY_INPUT, resourceUri: confirmRequest.resourceUri, payload: confirmRequest.payload });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'invalid_request');
});
