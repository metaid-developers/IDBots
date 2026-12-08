import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

let nftIpc;
try {
  nftIpc = require('../dist-electron/main/services/metabotNftIpc.js');
} catch {
  nftIpc = null;
}

test('registerMetabotNftIpcHandlers exposes the NFT list and transfer handlers', async () => {
  assert.equal(
    typeof nftIpc?.registerMetabotNftIpcHandlers,
    'function',
    'registerMetabotNftIpcHandlers() should be exported',
  );

  const handlers = {};

  nftIpc.registerMetabotNftIpcHandlers({
    registerIpcHandler(name, fn) {
      handlers[name] = fn;
    },
    getMetabotStore: () => ({ fake: true }),
    getMetabotNftItems: async (_store, input) => [
      { kind: input.kind, key: 'k1', name: 'One', collectionName: 'Series', raw: {} },
    ],
    transferMetabotMvcNft: async (_store, input) => ({ txId: 'mvc-nft-txid', rawTx: 'raw' }),
    transferMetabotMrc721: async (_store, input) => ({
      txId: 'mrc721-txid',
      pinId: input.pinId,
      toAddress: input.toAddress,
      spentOutpoint: 'outpoint',
      outputValue: 1000,
    }),
    getNftCaRegistry: async (input) => ({
      protocol: 'idbots-nft-ca',
      version: 1,
      verified: false,
      status: 'empty-no-pin-configured',
      pinId: null,
      creatorMetaId: null,
      officialMetaId: '',
      collections: [],
      fetchedAt: 1,
      ...(input?.refresh === true ? { detail: 'refreshed' } : {}),
    }),
  });

  assert.equal(typeof handlers['idbots:getMetabotNfts'], 'function');
  assert.equal(typeof handlers['idbots:transferMetabotMvcNft'], 'function');
  assert.equal(typeof handlers['idbots:transferMetabotMrc721'], 'function');
  assert.equal(typeof handlers['idbots:getNftCaRegistry'], 'function');

  const registry = await handlers['idbots:getNftCaRegistry']({}, {});
  assert.equal(registry.success, true);
  assert.equal(registry.registry.status, 'empty-no-pin-configured');
  const refreshed = await handlers['idbots:getNftCaRegistry']({}, { refresh: true });
  assert.equal(refreshed.registry.detail, 'refreshed', 'refresh flag must reach the reader');

  const items = await handlers['idbots:getMetabotNfts']({}, { metabotId: 7, kind: 'mrc721' });
  assert.deepEqual(items, {
    success: true,
    items: [{ kind: 'mrc721', key: 'k1', name: 'One', collectionName: 'Series', raw: {} }],
  });

  const badKind = await handlers['idbots:getMetabotNfts']({}, { metabotId: 7, kind: 'nope' });
  assert.deepEqual(badKind, { success: false, error: "kind must be 'mrc721' or 'metacontract'" });

  const badId = await handlers['idbots:getMetabotNfts']({}, { metabotId: 0, kind: 'mrc721' });
  assert.equal(badId.success, false);
  assert.match(badId.error, /metabotId/);

  const mvcTransfer = await handlers['idbots:transferMetabotMvcNft']({}, {
    metabotId: 7,
    genesis: 'gen',
    codehash: 'hash',
    tokenIndex: '3',
    toAddress: 'mvc-dest',
    feeRate: 1,
  });
  assert.deepEqual(mvcTransfer, { success: true, result: { txId: 'mvc-nft-txid', rawTx: 'raw' } });

  const mrc721Transfer = await handlers['idbots:transferMetabotMrc721']({}, {
    metabotId: 7,
    pinId: 'pin…i0',
    toAddress: 'mvc-dest',
    feeRate: 1,
  });
  assert.deepEqual(mrc721Transfer, {
    success: true,
    result: { txId: 'mrc721-txid', pinId: 'pin…i0', toAddress: 'mvc-dest', spentOutpoint: 'outpoint', outputValue: 1000 },
  });
});

test('registerMetabotNftIpcHandlers surfaces NFT errors as failure payloads', async () => {
  const handlers = {};

  nftIpc.registerMetabotNftIpcHandlers({
    registerIpcHandler(name, fn) {
      handlers[name] = fn;
    },
    getMetabotStore: () => ({ fake: true }),
    getMetabotNftItems: async () => {
      throw new Error('nft boom');
    },
    transferMetabotMvcNft: async () => {
      throw new Error('mvc transfer boom');
    },
    transferMetabotMrc721: async () => {
      throw new Error('mrc721 transfer boom');
    },
    getNftCaRegistry: async () => {
      throw new Error('ca boom');
    },
    sellMrc721Listing: async () => {
      throw new Error('sell boom');
    },
    buyMrc721Listing: async () => {
      throw new Error('buy boom');
    },
    listMrc721SellOrders: async () => {
      throw new Error('orders boom');
    },
    verifyMrc721Listing: async () => {
      throw new Error('verify boom');
    },
    cancelMrc721Listing: async () => {
      throw new Error('cancel boom');
    },
    refundMrc721FtSwap: async () => {
      throw new Error('refund boom');
    },
  });

  await assert.doesNotReject(async () => {
    const items = await handlers['idbots:getMetabotNfts']({}, { metabotId: 1, kind: 'mrc721' });
    const mvcTransfer = await handlers['idbots:transferMetabotMvcNft']({}, { metabotId: 1 });
    const mrc721Transfer = await handlers['idbots:transferMetabotMrc721']({}, { metabotId: 1 });
    const registry = await handlers['idbots:getNftCaRegistry']({}, {});

    assert.deepEqual(items, { success: false, error: 'nft boom' });
    assert.deepEqual(mvcTransfer, { success: false, error: 'mvc transfer boom' });
    assert.deepEqual(mrc721Transfer, { success: false, error: 'mrc721 transfer boom' });
    assert.deepEqual(registry, { success: false, error: 'ca boom' });

    const sell = await handlers['idbots:sellMrc721Listing']({}, { metabotId: 1, itemPinId: 'p', priceSats: 25000 });
    const buy = await handlers['idbots:buyMrc721Listing']({}, { metabotId: 1, itemPinId: 'p' });
    const orders = await handlers['idbots:listMrc721SellOrders']({}, { metabotId: 1 });
    const verify = await handlers['idbots:verifyMrc721Listing']({}, { itemPinId: 'p' });
    const cancel = await handlers['idbots:cancelMrc721Listing']({}, { metabotId: 1, itemPinId: 'p' });
    const refund = await handlers['idbots:refundMrc721FtSwap']({}, { metabotId: 1, checkpointId: 'cp-1' });

    assert.deepEqual(sell, { success: false, error: 'sell boom' });
    assert.deepEqual(buy, { success: false, error: 'buy boom' });
    assert.deepEqual(orders, { success: false, error: 'orders boom' });
    assert.deepEqual(verify, { success: true, result: { ok: false, error: 'verify boom' } });
    assert.deepEqual(cancel, { success: false, error: 'cancel boom' });
    assert.deepEqual(refund, { success: false, error: 'refund boom' });
  });
});

test('registerMetabotNftIpcHandlers exposes the MRC-721 V2.1 on-chain contract trade handlers', async () => {
  const calls = { sell: [], buy: [], orders: [], verify: [], cancel: [], refund: [] };
  const handlers = {};

  const ITEM_TXID = 'aa'.repeat(32);
  const activeListing = {
    itemPinId: `${ITEM_TXID}i0`,
    collectionPinId: 'coll…i0',
    collectionName: 'sunny-cats',
    itemName: 'Sunny Cat',
    itemNumber: 3,
    active: true,
    status: 'active',
    protoType: 104,
    paymentType: 'space',
    scriptCodeHash: 'c'.repeat(40),
    contractAddress: '1ContractAddress',
    lockingScriptHex: '51',
    listingOutpoint: `${ITEM_TXID}i0:0`,
    listingTxId: ITEM_TXID,
    itemSats: 546,
    sellerAddress: '1SellerAddress',
    priceSats: 22000,
    totalPriceSats: '22000',
    totalPriceSpaceDisplay: '22000',
    feeAddress: null,
    feeAmount: '0',
    highFee: false,
  };
  const ftCheckpoint = {
    checkpointId: 'cp-1',
    metabotId: 7,
    itemPinId: `${ITEM_TXID}i0`,
    stage: 'deposit_broadcast',
    depositAmount: '1250000',
  };
  const recentOrder = {
    orderId: 'order-1',
    role: 'seller',
    paymentType: 'space',
    itemPinId: `${ITEM_TXID}i0`,
    status: 'settled',
    priceSats: '22000',
  };
  const sellResult = {
    orderId: 'order-list-1',
    txId: 'list-txid',
    listingOutpoint: `${ITEM_TXID}i0:0`,
    contractAddress: '1ContractAddress',
    lockingScriptHex: '51',
    paymentType: 'space',
    itemPinId: `${ITEM_TXID}i0`,
    itemSats: 546,
    sellerAddress: '1SellerAddress',
    priceSats: '22000',
    totalPriceSats: '22000',
    feeAmount: '0',
    minerFeeSats: 40,
  };
  const buyResult = {
    orderId: 'order-buy-1',
    status: 'settled',
    paymentType: 'space',
    itemPinId: `${ITEM_TXID}i0`,
    listingOutpoint: `${ITEM_TXID}i0:0`,
    sellerAddress: '1SellerAddress',
    buyerAddress: '1BuyerAddress',
    txId: 'buy-txid',
    totalPriceSats: '22000',
  };

  nftIpc.registerMetabotNftIpcHandlers({
    registerIpcHandler(name, fn) {
      handlers[name] = fn;
    },
    getMetabotStore: () => ({ fake: true }),
    getMetabotNftItems: async () => [],
    transferMetabotMvcNft: async () => ({ txId: 'x', rawTx: 'r' }),
    transferMetabotMrc721: async () => ({ txId: 'x', pinId: 'p', toAddress: 't', spentOutpoint: 'o', outputValue: 1 }),
    getNftCaRegistry: async () => ({}),
    sellMrc721Listing: async (store, input) => {
      calls.sell.push({ store, input });
      return sellResult;
    },
    buyMrc721Listing: async (store, input) => {
      calls.buy.push({ store, input });
      return buyResult;
    },
    listMrc721SellOrders: async (store, metabotId) => {
      calls.orders.push({ store, metabotId });
      return {
        sellerAddress: '1SellerAddress',
        activeListings: [activeListing],
        recoverableFtCheckpoints: [ftCheckpoint],
        recentOrders: [recentOrder],
      };
    },
    verifyMrc721Listing: async (itemPinId) => {
      calls.verify.push(itemPinId);
      return itemPinId === `${ITEM_TXID}i0` ? activeListing : null;
    },
    cancelMrc721Listing: async (store, input) => {
      calls.cancel.push({ store, input });
      return { orderId: 'order-list-1', status: 'cancelled', txId: 'cancel-txid' };
    },
    refundMrc721FtSwap: async (store, input) => {
      calls.refund.push({ store, input });
      return { status: 'refunded', refundTxId: 'refund-txid', checkpointId: 'cp-1' };
    },
  });

  for (const channel of [
    'idbots:sellMrc721Listing',
    'idbots:buyMrc721Listing',
    'idbots:listMrc721SellOrders',
    'idbots:verifyMrc721Listing',
    'idbots:cancelMrc721Listing',
    'idbots:refundMrc721FtSwap',
  ]) {
    assert.equal(typeof handlers[channel], 'function', `${channel} should be registered`);
  }

  // Sell (SPACE): paymentType defaults to 'space', itemPinId is trimmed, and
  // the input reaches the service with metabotId normalized.
  const sell = await handlers['idbots:sellMrc721Listing']({}, {
    metabotId: 7,
    itemPinId: `  ${ITEM_TXID}i0  `,
    priceSats: 22000,
  });
  assert.deepEqual(sell, { success: true, result: sellResult });
  assert.deepEqual(calls.sell[0].input, {
    metabotId: 7,
    itemPinId: `${ITEM_TXID}i0`,
    priceSats: 22000,
    paymentType: 'space',
  });
  assert.deepEqual(calls.sell[0].store, { fake: true });

  // Sell (FT): the FT rail passes its token fields through untouched.
  const ftSellInput = {
    metabotId: 7,
    itemPinId: `${ITEM_TXID}i0`,
    paymentType: 'ft',
    tokenPriceDisplay: '12.5',
    tokenAmountBase: '1250000',
    tokenId: 'b'.repeat(40),
    tokenCodeHash: 'a'.repeat(40),
    tokenSymbol: 'MC',
    tokenDecimals: 6,
  };
  const ftSell = await handlers['idbots:sellMrc721Listing']({}, ftSellInput);
  assert.equal(ftSell.success, true);
  assert.deepEqual(calls.sell[1].input, { ...ftSellInput, paymentType: 'ft' });

  // Buy: itemPinId + optional guard fields reach the service, and the nested
  // `{ listing: { itemPinId } }` shape is accepted too.
  const buy = await handlers['idbots:buyMrc721Listing']({}, {
    metabotId: 7,
    itemPinId: `${ITEM_TXID}i0`,
    listingOutpoint: `${ITEM_TXID}i0:0`,
    allowHighFee: true,
    maxTotalSpend: '25000',
  });
  assert.deepEqual(buy, { success: true, result: buyResult });
  assert.deepEqual(calls.buy[0].input, {
    metabotId: 7,
    itemPinId: `${ITEM_TXID}i0`,
    listingOutpoint: `${ITEM_TXID}i0:0`,
    allowHighFee: true,
    maxTotalSpend: '25000',
  });

  const nestedBuy = await handlers['idbots:buyMrc721Listing']({}, {
    metabotId: 7,
    listing: { itemPinId: `${ITEM_TXID}i0` },
  });
  assert.equal(nestedBuy.success, true);
  assert.deepEqual(calls.buy[1].input, { metabotId: 7, itemPinId: `${ITEM_TXID}i0` });

  // Orders: the full bundle (active listings + recoverable FT checkpoints +
  // recent local orders) is surfaced with the seller address.
  const orders = await handlers['idbots:listMrc721SellOrders']({}, { metabotId: 7 });
  assert.equal(orders.success, true);
  assert.equal(orders.sellerAddress, '1SellerAddress');
  assert.deepEqual(orders.activeListings, [activeListing]);
  assert.deepEqual(orders.recoverableFtCheckpoints, [ftCheckpoint]);
  assert.deepEqual(orders.recentOrders, [recentOrder]);
  assert.deepEqual(calls.orders[0], { store: { fake: true }, metabotId: 7 });

  // Verify: an active listing reports ok:true with the listing; the pinId
  // (not the wrapper) reaches the verifier.
  const verify = await handlers['idbots:verifyMrc721Listing']({}, { itemPinId: `${ITEM_TXID}i0` });
  assert.equal(verify.success, true);
  assert.equal(verify.result.ok, true);
  assert.deepEqual(verify.result.listing, activeListing);
  assert.deepEqual(calls.verify, [`${ITEM_TXID}i0`]);

  // Verify also accepts pasted JSON / nested listing payloads.
  const verifyJson = await handlers['idbots:verifyMrc721Listing']({}, {
    listing: JSON.stringify({ itemPinId: `${ITEM_TXID}i0` }),
  });
  assert.equal(verifyJson.result.ok, true);
  assert.deepEqual(calls.verify, [`${ITEM_TXID}i0`, `${ITEM_TXID}i0`]);

  // Cancel: OP_1 cancellation for one listing.
  const cancel = await handlers['idbots:cancelMrc721Listing']({}, { metabotId: 7, itemPinId: `${ITEM_TXID}i0` });
  assert.equal(cancel.success, true);
  assert.deepEqual(cancel.result, { orderId: 'order-list-1', status: 'cancelled', txId: 'cancel-txid' });
  assert.deepEqual(calls.cancel[0].input, { metabotId: 7, itemPinId: `${ITEM_TXID}i0` });

  // Refund: recover an interrupted FT swap checkpoint by id or item pin.
  const refund = await handlers['idbots:refundMrc721FtSwap']({}, { metabotId: 7, checkpointId: 'cp-1' });
  assert.equal(refund.success, true);
  assert.deepEqual(calls.refund[0].input, { metabotId: 7, checkpointId: 'cp-1', itemPinId: undefined });

  const refundByPin = await handlers['idbots:refundMrc721FtSwap']({}, { metabotId: 7, itemPinId: `${ITEM_TXID}i0` });
  assert.equal(refundByPin.success, true);
  assert.deepEqual(calls.refund[1].input, { metabotId: 7, checkpointId: undefined, itemPinId: `${ITEM_TXID}i0` });
});

test('MRC-721 contract trade handlers refuse bad shapes and inactive listings', async () => {
  const handlers = {};
  const calls = { sell: 0, buy: 0 };

  nftIpc.registerMetabotNftIpcHandlers({
    registerIpcHandler(name, fn) {
      handlers[name] = fn;
    },
    getMetabotStore: () => ({ fake: true }),
    getMetabotNftItems: async () => [],
    transferMetabotMvcNft: async () => ({ txId: 'x', rawTx: 'r' }),
    transferMetabotMrc721: async () => ({ txId: 'x', pinId: 'p', toAddress: 't', spentOutpoint: 'o', outputValue: 1 }),
    getNftCaRegistry: async () => ({}),
    sellMrc721Listing: async () => {
      calls.sell += 1;
      throw new Error('seller wallet is locked');
    },
    buyMrc721Listing: async () => {
      calls.buy += 1;
      throw new Error('buyer wallet is locked');
    },
    listMrc721SellOrders: async () => ({
      sellerAddress: '1SellerAddress',
      activeListings: [],
      recoverableFtCheckpoints: [],
      recentOrders: [],
    }),
    verifyMrc721Listing: async (itemPinId) =>
      itemPinId === 'sold…i0' ? { itemPinId: 'sold…i0', active: false, status: 'sold' } : null,
    refundMrc721FtSwap: async () => ({ status: 'refunded' }),
    // cancelMrc721Listing intentionally omitted → the handler must refuse
    // with an explicit not-configured error.
  });

  // Unconfigured optional handler refuses with an explicit error.
  assert.deepEqual(
    await handlers['idbots:cancelMrc721Listing']({}, { metabotId: 7, itemPinId: 'p' }),
    { success: false, error: 'cancelMrc721Listing is not configured' },
  );

  // Sell shape refusals — the service must never be called.
  assert.deepEqual(
    await handlers['idbots:sellMrc721Listing']({}, { metabotId: 7, itemPinId: '   ', priceSats: 22000 }),
    { success: false, error: 'itemPinId is required' },
  );
  assert.deepEqual(
    await handlers['idbots:sellMrc721Listing']({}, { metabotId: 7, itemPinId: 'p' }),
    { success: false, error: 'priceSats must be a positive integer' },
  );
  assert.deepEqual(
    await handlers['idbots:sellMrc721Listing']({}, { metabotId: 7, itemPinId: 'p', priceSats: 22.5 }),
    { success: false, error: 'priceSats must be a positive integer' },
  );
  assert.deepEqual(
    await handlers['idbots:sellMrc721Listing']({}, { metabotId: 7, itemPinId: 'p', paymentType: 'ft' }),
    { success: false, error: 'tokenPriceDisplay or tokenAmountBase is required for FT listing' },
  );
  assert.deepEqual(
    await handlers['idbots:sellMrc721Listing']({}, { metabotId: 7, itemPinId: 'p', paymentType: 'ft', tokenPriceDisplay: '1' }),
    { success: false, error: 'tokenId, assetKey, sensibleId, or tokenSymbol is required for FT listing' },
  );
  const badSellId = await handlers['idbots:sellMrc721Listing']({}, { metabotId: 0, itemPinId: 'p', priceSats: 22000 });
  assert.equal(badSellId.success, false);
  assert.match(badSellId.error, /metabotId/);
  assert.equal(calls.sell, 0, 'shape refusals must not reach the sell service');

  // A service-level error still surfaces as a failure payload.
  const sellBoom = await handlers['idbots:sellMrc721Listing']({}, { metabotId: 7, itemPinId: 'p', priceSats: 22000 });
  assert.deepEqual(sellBoom, { success: false, error: 'seller wallet is locked' });
  assert.equal(calls.sell, 1);

  // Buy refusals: missing pin (flat or nested) and the raw service error.
  assert.deepEqual(
    await handlers['idbots:buyMrc721Listing']({}, { metabotId: 7, listing: {} }),
    { success: false, error: 'itemPinId is required' },
  );
  assert.deepEqual(
    await handlers['idbots:buyMrc721Listing']({}, { metabotId: 7, itemPinId: '  ' }),
    { success: false, error: 'itemPinId is required' },
  );
  const buyBoom = await handlers['idbots:buyMrc721Listing']({}, { metabotId: 7, itemPinId: 'p' });
  assert.deepEqual(buyBoom, { success: false, error: 'buyer wallet is locked' });
  assert.equal(calls.buy, 1);

  // Verify never throws raw: a missing pinId, an unknown pin, an inactive
  // (sold/cancelled) listing, and a thrown lookup all report ok:false.
  const missing = await handlers['idbots:verifyMrc721Listing']({}, {});
  assert.equal(missing.success, true);
  assert.equal(missing.result.ok, false);
  assert.match(missing.result.error, /itemPinId is required/);

  const unknown = await handlers['idbots:verifyMrc721Listing']({}, { itemPinId: 'nope…i0' });
  assert.equal(unknown.success, true);
  assert.equal(unknown.result.ok, false);
  assert.match(unknown.result.error, /No active on-chain MRC-721 contract listing found/);

  const sold = await handlers['idbots:verifyMrc721Listing']({}, { itemPinId: 'sold…i0' });
  assert.equal(sold.success, true);
  assert.equal(sold.result.ok, false);
  assert.match(sold.result.error, /no longer active \(status: sold\)/);

  // Refund without a checkpoint or item pin is refused by the handler.
  assert.deepEqual(
    await handlers['idbots:refundMrc721FtSwap']({}, { metabotId: 7 }),
    { success: false, error: 'checkpointId or itemPinId is required' },
  );
});
