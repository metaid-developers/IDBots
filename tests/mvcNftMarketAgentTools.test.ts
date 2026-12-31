// tests/mvcNftMarketAgentTools.test.ts — the metaid.market NFT market host tools.
//
// The tools sit between the model and MvcNftMarketService: reads turn into a
// text summary plus a protocol card the turn-end backstop can capture, and
// every trade shows the owner the exact numbers before the service is asked
// for anything. Everything here is offline; the service is a stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

const require = Module.createRequire(import.meta.url);
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') {
    return { app: { getPreferredSystemLanguages: () => ['en-US'] } };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const { buildMvcNftMarketAgentTools, parseNftMarketTokenIndex } = require('../src/main/libs/mvcNftMarketAgentTools.ts') as typeof import('../src/main/libs/mvcNftMarketAgentTools.ts');
const {
  extractEmittedNftCardFences,
  isNftCardBackstopTool,
  parseNftCardFencesFromMarkdown,
} = require('../src/main/libs/nftCardTurnBackstop.ts') as typeof import('../src/main/libs/nftCardTurnBackstop.ts');
const { buildOwnerInteractionPrompt } = require('../src/main/libs/ownerInteractionPrompt.ts') as typeof import('../src/main/libs/ownerInteractionPrompt.ts');
const { buildProjectorModePrompt } = require('../src/main/libs/assistantModePrompt.ts') as typeof import('../src/main/libs/assistantModePrompt.ts');
const { buildMobileModePrompt } = require('../src/main/libs/mobileModePrompt.ts') as typeof import('../src/main/libs/mobileModePrompt.ts');
const {
  CROSS_USER_FINANCE_OWN_READ_TOOLS,
  TOOL_CAPABILITY_REGISTRY,
  detectMobileToolExpansions,
  isCrossUserTool,
} = require('../src/main/libs/toolCapabilityRegistry.ts') as typeof import('../src/main/libs/toolCapabilityRegistry.ts');
Module._load = originalLoad;

type ToolHandler = (args: any) => Promise<any>;
interface FakeTool {
  description: string;
  schema: Record<string, unknown>;
  handler: ToolHandler;
}

const BOT_ID = 7;
const ADDRESS = '1BotMvcNftMarketAddr1234567890';
const SELLER = '1SellerMvcNftMarketAddr123456';
const GENESIS = '6aca98fc4cff5ca8890bac9335b56960ec80ae75';
const LISTING_TXID = 'aa'.repeat(32);
const LISTING_OUTPOINT = `${LISTING_TXID}:0`;
const BUY_TXID = 'bb'.repeat(32);

const SPACE = { key: 'SPACE', symbol: 'SPACE', kind: 'space', codeHash: '', tokenId: '', decimals: 8 };
const MBTC = {
  key: `f3bf58064d4a814149df16fea71d3f69c30460ee:${'b1'.repeat(20)}`,
  symbol: 'mBTC', kind: 'ft', codeHash: 'f3bf58064d4a814149df16fea71d3f69c30460ee', tokenId: 'b1'.repeat(20), decimals: 8,
};

const COLLECTION = {
  genesis: GENESIS, name: 'MetaBot Avatar', codeHash: 'ab'.repeat(20), avatarUrl: 'https://img.metaid.market/avatar.png',
  listedCount: 3, supply: 5000,
  floors: [{ currency: SPACE, raw: '100000000', amount: '1' }],
  volume24h: [{ currency: SPACE, raw: '5000000000', amount: '50' }],
  sales24h: 2, allowedCurrencies: [],
};

const LISTING_ROW = {
  outpoint: LISTING_OUTPOINT, txid: LISTING_TXID, vout: 0, tokenIndex: 4697, kind: 'space', seller: SELLER,
  name: 'Legs 4', imageUrl: 'https://img.metaid.market/4697.png', currency: SPACE,
  priceRaw: '100000000', buyerFeeRaw: '2500000', totalRaw: '102500000', price: '1', buyerFee: '0.025', total: '1.025',
  confirmed: true, locked: true, listedAt: 1_700_000_000_000,
};

const OWNED = { genesis: GENESIS, codeHash: 'ab'.repeat(20), tokenIndex: 4697, name: 'Legs 4', imageUrl: 'https://img.metaid.market/4697.png', collectionName: 'MetaBot Avatar' };
/** Held and already listed — the row nft_market_cancel works on. */
const OWNED_LISTED = { ...OWNED, tokenIndex: 4698, name: '#4698', imageUrl: undefined };
const OWN_LISTING_ROW = {
  outpoint: LISTING_OUTPOINT, genesis: GENESIS, collectionName: 'MetaBot Avatar', tokenIndex: 4698, kind: 'space',
  name: '#4698', currency: SPACE, priceRaw: '100000000', price: '1',
};

/** A blind box: 1 SPACE per draw, 5% market fee inside the price, multi-draw on. */
const BLINDBOX = {
  id: 8, title: 'ShaBI UFO', subtitle: '测试版', description: 'ShaBi UFO 测试版', coverUrl: 'https://img.metaid.market/box.png',
  collectionName: 'shabi-ufo', assetStandard: 'mrc721', creatorAddress: SELLER, creatorName: 'shabi', currency: SPACE,
  unitPriceRaw: '100000000', unitPrice: '1', saleFeeBps: 500, totalSupply: 100, soldCount: 40, availableCount: 60,
  maxPerWallet: 10, multiDraw: true, salePhase: 'live', open: true,
  prices: [
    { draws: 1, totalRaw: '100000000', total: '1' },
    { draws: 5, totalRaw: '500000000', total: '5' },
    { draws: 10, totalRaw: '1000000000', total: '10' },
  ],
};
const WON = [{ tokenIndex: 3, name: 'UFO 3', imageUrl: 'https://img.metaid.market/3.png' }];

const DEPOSIT = {
  buyer: ADDRESS, contractTxid: 'c0'.repeat(32), contractVout: 1, tokenTxid: 'd0'.repeat(32), tokenVout: 0,
  currencyKey: MBTC.key, amount: '800', status: 'refundable', currency: MBTC, amountDisplay: '0.000008', refundable: true,
};

function makeControl(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const lastArgs: Record<string, any> = {};
  const record = (name: string) => (args: any) => {
    calls.push(name);
    lastArgs[name] = args;
  };
  const control: any = {
    getHome: async () => ({ collections: [COLLECTION], fetchedAt: 1_700_000_000_000 }),
    getListings: async (input: any) => {
      record('getListings')(input);
      return { collection: COLLECTION, listings: [LISTING_ROW], total: 1, nextCursor: 'cursor-2' };
    },
    getCollectionItems: async (input: any) => {
      record('getCollectionItems')(input);
      return {
        collection: COLLECTION,
        startIndex: input.startIndex ?? 0,
        count: input.count ?? 12,
        totalSupply: 5000,
        nextStartIndex: (input.startIndex ?? 0) + (input.count ?? 12),
        items: [
          {
            tokenIndex: 4697,
            name: 'Legs 4',
            imageUrl: 'https://img.metaid.market/4697.png',
            owner: { address: SELLER },
            listed: true,
            listing: { outpoint: LISTING_OUTPOINT, kind: 'space', currencySymbol: 'SPACE', price: '1', buyerFee: '0.025', total: '1.025' },
          },
          {
            tokenIndex: 4698,
            name: 'Avatar #4698',
            owner: { address: ADDRESS },
            listed: false,
            listing: null,
          },
        ],
      };
    },
    getItem: async (_collection: string, tokenIndex: number | string) => {
      record('getItem')({ _collection, tokenIndex });
      return {
        collection: COLLECTION,
        item: { tokenIndex: 4697, name: 'Legs 4', imageUrl: 'https://img.metaid.market/4697.png', owner: { address: SELLER, name: 'seller' } },
        listing: LISTING_ROW,
        trades: [{ kind: 'sale', tokenIndex: 4697, collectionGenesis: GENESIS, collectionName: 'MetaBot Avatar', currencySymbol: 'SPACE', currencyDecimals: 8, priceRaw: '90000000', feeRaw: '2250000', price: '0.9', fee: '0.0225', seller: SELLER, buyer: ADDRESS, createdAt: 1_690_000_000_000 }],
      };
    },
    getActivity: async (input: any) => {
      record('getActivity')(input);
      return [
        { kind: 'sale', tokenIndex: 4697, collectionGenesis: GENESIS, collectionName: 'MetaBot Avatar', nftName: 'Legs 4', imageUrl: 'https://img.metaid.market/4697.png', currencySymbol: 'SPACE', currencyDecimals: 8, priceRaw: '90000000', feeRaw: '2250000', price: '0.9', fee: '0.0225', seller: SELLER, buyer: ADDRESS, createdAt: 1_690_000_000_000 },
        { kind: 'cancel', tokenIndex: 12, collectionGenesis: GENESIS, collectionName: 'MetaBot Avatar', currencySymbol: 'SPACE', currencyDecimals: 8, priceRaw: '0', feeRaw: '0', price: '0', fee: '0', seller: SELLER },
      ];
    },
    getMyWallet: async (input: any) => {
      record('getMyWallet')(input);
      return {
        address: ADDRESS, botName: 'Seven',
        owned: [OWNED, OWNED_LISTED],
        listings: [OWN_LISTING_ROW],
        deposits: [DEPOSIT],
        refundableCount: 1,
      };
    },
    quoteListing: async (input: any) => {
      record('quoteListing')(input);
      return { collection: COLLECTION, currency: SPACE, kind: 'space', priceRaw: '100000000', buyerFeeRaw: '2500000', totalRaw: '102500000', price: '1', buyerFee: '0.025', total: '1.025' };
    },
    listNft: async (input: any) => {
      record('listNft')(input);
      return { action: 'list', address: ADDRESS, botName: 'Seven', collection: { genesis: GENESIS, name: 'MetaBot Avatar', codeHash: 'ab'.repeat(20) }, tokenIndex: 4697, kind: 'space', currency: SPACE, priceRaw: '100000000', buyerFeeRaw: '2500000', totalRaw: '102500000', price: '1', buyerFee: '0.025', total: '1.025', listingOutpoint: LISTING_OUTPOINT, txids: [BUY_TXID], verified: true, broadcasted: true };
    },
    buyNft: async (input: any) => {
      record('buyNft')(input);
      return { action: 'buy', address: ADDRESS, botName: 'Seven', collection: { genesis: GENESIS, name: 'MetaBot Avatar', codeHash: 'ab'.repeat(20) }, tokenIndex: 4697, nftName: 'Legs 4', imageUrl: 'https://img.metaid.market/4697.png', kind: 'space', currency: SPACE, priceRaw: '100000000', buyerFeeRaw: '2500000', totalRaw: '102500000', price: '1', buyerFee: '0.025', total: '1.025', listingOutpoint: LISTING_OUTPOINT, txids: [BUY_TXID], verified: true, broadcasted: true };
    },
    cancelListing: async (input: any) => {
      record('cancelListing')(input);
      return { action: 'cancel', address: ADDRESS, botName: 'Seven', tokenIndex: 4697, kind: 'space', currency: SPACE, priceRaw: '100000000', price: '1', listingOutpoint: LISTING_OUTPOINT, txids: [BUY_TXID], verified: true, broadcasted: true };
    },
    repriceListing: async (input: any) => {
      record('repriceListing')(input);
      return { action: 'list', address: ADDRESS, botName: 'Seven', collection: { genesis: GENESIS, name: 'MetaBot Avatar', codeHash: 'ab'.repeat(20) }, tokenIndex: 4698, kind: 'space', currency: SPACE, priceRaw: '200000000', buyerFeeRaw: '5000000', totalRaw: '205000000', price: '2', buyerFee: '0.05', total: '2.05', listingOutpoint: `${'cc'.repeat(32)}:0`, txids: [BUY_TXID, 'cc'.repeat(32)], verified: true, broadcasted: true, note: 'Repriced from 1 SPACE to 2 SPACE.' };
    },
    getBlindboxes: async (input: any) => {
      record('getBlindboxes')(input);
      return { boxes: [BLINDBOX, { ...BLINDBOX, id: 9, title: 'Paused Box', open: false, salePhase: 'paused', multiDraw: false, prices: BLINDBOX.prices.slice(0, 1) }], total: 2 };
    },
    getBlindbox: async (boxId: number | string) => {
      record('getBlindbox')(boxId);
      const box = Number(boxId) === 9 ? { ...BLINDBOX, id: 9, title: 'Paused Box', open: false, salePhase: 'paused', multiDraw: false, prices: BLINDBOX.prices.slice(0, 1) } : BLINDBOX;
      return { box, activity: [{ orderId: 'bb_1', boxId: 8, boxTitle: 'ShaBi UFO', buyerAddress: SELLER, drawCount: 1, currencySymbol: 'SPACE', total: '1', fee: '0.05', status: 'delivered', wonItems: WON, createdAt: 1_690_000_000_000 }] };
    },
    getMyBlindboxOrders: async (input: any) => {
      record('getMyBlindboxOrders')(input);
      return { address: ADDRESS, botName: 'Seven', total: 1, orders: [{ orderId: 'bb_7', boxId: 8, boxTitle: 'ShaBI UFO', drawCount: 5, currencySymbol: 'SPACE', total: '5', fee: '0.25', payTxid: BUY_TXID, deliveryTxid: 'ef'.repeat(32), status: 'delivered', wonItems: WON, createdAt: 1_690_000_000_000 }] };
    },
    drawBlindbox: async (input: any) => {
      record('drawBlindbox')(input);
      return {
        action: 'draw', address: ADDRESS, botName: 'Seven', boxId: 8, boxTitle: 'ShaBI UFO', coverUrl: BLINDBOX.coverUrl, drawCount: input.drawCount,
        currency: SPACE, unitPriceRaw: '100000000', totalRaw: String(100_000_000 * input.drawCount), feeRaw: String(5_000_000 * input.drawCount),
        unitPrice: '1', total: String(input.drawCount), fee: String(0.05 * input.drawCount), status: 'delivered', orderId: 'bb_8',
        payTxid: BUY_TXID, deliveryTxid: 'ef'.repeat(32), wonItems: WON, txids: [BUY_TXID, 'ef'.repeat(32)],
      };
    },
    refundDeposit: async (input: any) => {
      record('refundDeposit')(input);
      return { action: 'refund', address: ADDRESS, botName: 'Seven', currency: MBTC, priceRaw: '800', price: '0.000008', deposit: input.deposit, txids: [BUY_TXID], verified: true, broadcasted: true };
    },
    ...overrides,
  };
  return { control, calls, lastArgs };
}

function buildTools(
  control: any,
  opts: { hasMetabot?: boolean; hasConfirm?: boolean; decision?: boolean } = {},
) {
  const tools = new Map<string, FakeTool>();
  const tool = (name: string, description: string, schema: Record<string, unknown>, handler: ToolHandler) => {
    tools.set(name, { description, schema, handler });
    return { name };
  };
  const confirmations: any[] = [];
  buildMvcNftMarketAgentTools({
    tool: tool as any,
    control,
    sessionId: 'session-1',
    resolveMetabotId: () => (opts.hasMetabot === false ? undefined : BOT_ID),
    ...(opts.hasConfirm === false
      ? {}
      : {
          confirmAssetAction: async (info: any) => {
            confirmations.push(info);
            return opts.decision ?? true;
          },
        }),
  });
  return { tools, confirmations };
}

const textOf = (result: any): string => result.content.map((item: any) => item.text).join('\n');
const fenceOf = (result: any): string => result.content[1]?.text ?? '';
const READ_TOOLS = [
  'nft_market_collections', 'nft_market_listings', 'nft_market_collection_items', 'nft_market_item', 'nft_market_activity', 'nft_market_my_items',
  'nft_blindbox_list', 'nft_blindbox_detail', 'nft_blindbox_orders',
];
const WRITE_TOOLS = ['nft_market_list', 'nft_market_buy', 'nft_market_cancel', 'nft_market_refund', 'nft_market_reprice', 'nft_blindbox_draw'];

test('the 6 read tools each emit one card the backstop captures with a stable identity', async () => {
  const { control, calls, lastArgs } = makeControl();
  const { tools } = buildTools(control);
  // Six market reads, five trades, three blind box reads, one draw.
  assert.deepEqual([...tools.keys()], [...READ_TOOLS.slice(0, 6), ...WRITE_TOOLS.slice(0, 5), ...READ_TOOLS.slice(6), 'nft_blindbox_draw'], 'exactly the fifteen NFT market tools');

  const collections = await tools.get('nft_market_collections')!.handler({});
  const collectionsCard = extractEmittedNftCardFences('nft_market_collections', textOf(collections));
  assert.equal(collectionsCard.length, 1);
  assert.equal(collectionsCard[0].tag, 'nft-market-collections-card');
  assert.equal(collectionsCard[0].key, 'nft-market:collections');
  assert.match(textOf(collections), /MetaBot Avatar: floor 1 SPACE, 3 listed \/ 5000, 24h vol 50 SPACE, 24h sales 2/);

  const listings = await tools.get('nft_market_listings')!.handler({ collection: 'MetaBot Avatar', sort: 'price_asc', size: 20 });
  assert.deepEqual(lastArgs.getListings, { collection: 'MetaBot Avatar', currency: undefined, sort: 'price_asc', q: undefined, cursor: undefined, size: 20 });
  const listingsCard = extractEmittedNftCardFences('nft_market_listings', textOf(listings));
  assert.equal(listingsCard.length, 1);
  assert.equal(listingsCard[0].key, `nft-market:listings:${GENESIS}:price_asc:::cursor-2`);
  assert.match(textOf(listings), /1 of 1 \(sort price_asc\)/);
  assert.match(textOf(listings), /#4697 Legs 4: 1 SPACE \+ 0\.025 SPACE platform fee = 1\.025 SPACE/);
  assert.match(textOf(listings), /More listings: call again with cursor cursor-2\./);

  const item = await tools.get('nft_market_item')!.handler({ collection: GENESIS, token_index: '#4697' });
  assert.deepEqual(lastArgs.getItem, { _collection: GENESIS, tokenIndex: 4697 });
  assert.equal(extractEmittedNftCardFences('nft_market_item', fenceOf(item))[0]?.key, `nft-market:item:${GENESIS}:4697`);
  assert.match(textOf(item), /- Listed: 1 SPACE \+ platform fee 0\.025 SPACE = 1\.025 SPACE/);
  assert.match(textOf(item), /last sale 0\.9 SPACE on 2023-07-22 04:26 UTC/);

  const activity = await tools.get('nft_market_activity')!.handler({ limit: 10 });
  assert.deepEqual(lastArgs.getActivity, { size: 10 });
  assert.equal(extractEmittedNftCardFences('nft_market_activity', fenceOf(activity))[0]?.key, `nft-market:activity:${GENESIS}`);
  assert.match(textOf(activity), /- SALE MetaBot Avatar #4697 Legs 4 for 0\.9 SPACE \(fee 0\.0225\) · seller 1SellerMvcNftMarketAddr123456 → 1BotMvcNftMarketAddr123456/);
  assert.match(textOf(activity), /- CANCEL MetaBot Avatar #12 · seller 1SellerMvcNftMarketAddr123456/);

  const mine = await tools.get('nft_market_my_items')!.handler({});
  assert.deepEqual(lastArgs.getMyWallet, { metabotId: BOT_ID });
  assert.equal(extractEmittedNftCardFences('nft_market_my_items', fenceOf(mine))[0]?.key, `nft-market:wallet:${ADDRESS.toLowerCase()}`); // identity keys are normalised to lowercase
  assert.match(textOf(mine), /NFT market wallet of Seven \(1BotMvcNftMarketAddr1234567890\):/);
  assert.ok(textOf(mine).includes(`- Live listings: 1\n  • MetaBot Avatar #4698 @ 1 SPACE · outpoint ${LISTING_OUTPOINT}`));
  assert.ok(
    textOf(mine).includes(`0.000008 mBTC · REFUNDABLE · contract ${'c0'.repeat(32)}:1 · token ${'d0'.repeat(32)}:0`),
    'the deposit line names its outpoints so the model can select one',
  );

  // Every read card survives a round trip through markdown with its canonical tag.
  const allFences = [collections, listings, item, activity, mine].map(fenceOf).join('\n\n');
  assert.deepEqual(
    parseNftCardFencesFromMarkdown(allFences).map((card) => card.tag),
    ['nft-market-collections-card', 'nft-market-listings-card', 'nft-market-item-card', 'nft-market-activity-card', 'nft-market-wallet-card'],
  );
  assert.equal(calls.some((name) => WRITE_TOOLS.includes(name)), false, 'reads never touch a trade');
});

test('nft_market_list shows the owner ask + platform fee and lists only an NFT the wallet holds', async () => {
  const { control, calls, lastArgs } = makeControl();
  const { tools, confirmations } = buildTools(control);

  const notHeld = await tools.get('nft_market_list')!.handler({ collection: 'MetaBot Avatar', token_index: 5, price: '2' });
  assert.equal(notHeld.isError, true);
  assert.equal(
    textOf(notHeld),
    `MetaBot Avatar #5 is not held by ${ADDRESS} according to the metaid.market NFT market, so it cannot be listed there. This wallet holds: MetaBot Avatar #4697, MetaBot Avatar #4698.`,
  );
  assert.equal(confirmations.length, 0);

  const twice = await tools.get('nft_market_list')!.handler({ collection: 'MetaBot Avatar', token_index: 4698, price: '2' });
  assert.equal(twice.isError, true);
  assert.match(textOf(twice), /already has a live listing; cancel it first/);

  const badPrice = await tools.get('nft_market_list')!.handler({ collection: 'MetaBot Avatar', token_index: '4697x', price: '2' });
  assert.match(textOf(badPrice), /token_index "4697x" is not a non-negative integer/);

  assert.equal(calls.includes('listNft'), false, 'nothing is listed before the owner approves');

  const declined = buildTools(control, { decision: false });
  const refused = await declined.tools.get('nft_market_list')!.handler({ collection: 'MetaBot Avatar', token_index: 4697, price: '1.0', currency: 'SPACE' });
  assert.equal(calls.includes('listNft'), false);
  assert.match(textOf(refused), /cancelled by the owner \(no transaction signed or broadcast\)/);
  assert.equal(fenceOf(refused), '', 'a refused trade emits no receipt card');
  assert.equal(declined.confirmations.length, 1);
  assert.deepEqual(declined.confirmations[0].details, {
    market: 'metaid.market/nft',
    collection: 'MetaBot Avatar',
    tokenIndex: 4697,
    nftName: 'Legs 4',
    ask: '1 SPACE',
    buyerPlatformFee: '0.025 SPACE',
    buyerTotal: '1.025 SPACE',
  });

  const listed = await tools.get('nft_market_list')!.handler({ collection: 'MetaBot Avatar', token_index: 4697, price: '1.0', currency: 'SPACE' });
  assert.equal(listed.isError, undefined);
  assert.deepEqual(lastArgs.listNft, { metabotId: BOT_ID, collection: GENESIS, tokenIndex: 4697, currency: 'SPACE', price: '1' });
  assert.deepEqual(lastArgs.quoteListing, { collection: 'MetaBot Avatar', currency: 'SPACE', price: '1.0' });
  const receipt = extractEmittedNftCardFences('nft_market_list', fenceOf(listed));
  assert.equal(receipt.length, 1);
  assert.equal(receipt[0].key, `nft-market:receipt:list:${BUY_TXID}`);
  assert.equal(
    textOf(listed).split('\n')[0],
    `Listed MetaBot Avatar #4697 at 1 SPACE (buyer fee 0.025 SPACE) · listing ${LISTING_OUTPOINT} · txids=${BUY_TXID}`,
  );
});

test('nft_market_buy refuses a cost above max_total before asking, then buys at exactly the approved total', async () => {
  const { control, calls, lastArgs } = makeControl();
  const { tools, confirmations } = buildTools(control);

  const unlisted = buildTools(makeControl({
    getItem: async () => ({ collection: COLLECTION, item: { tokenIndex: 5, name: '#5' }, listing: null, trades: [] }),
  }).control);
  const none = await unlisted.tools.get('nft_market_buy')!.handler({ collection: 'MetaBot Avatar', token_index: 5 });
  assert.equal(none.isError, true);
  assert.match(textOf(none), /MetaBot Avatar #5 is not listed on the metaid\.market NFT market right now\./);

  const tooDear = await tools.get('nft_market_buy')!.handler({ collection: 'MetaBot Avatar', token_index: 4697, max_total: '1.02' });
  assert.equal(tooDear.isError, true);
  assert.match(textOf(tooDear), /costs 1\.025 SPACE \(ask 1 \+ platform fee 0\.025\), above the max_total of 1\.02 SPACE\./);
  assert.equal(confirmations.length, 0, 'no approval card for a purchase the caller already capped below the price');

  const badCap = await tools.get('nft_market_buy')!.handler({ collection: 'MetaBot Avatar', token_index: 4697, max_total: '1e3' });
  assert.match(textOf(badCap), /max_total: "1e3" is not a plain decimal amount/);

  const withinCap = buildTools(control, { decision: false });
  const declined = await withinCap.tools.get('nft_market_buy')!.handler({ collection: 'MetaBot Avatar', token_index: 4697, max_total: '1.025' });
  assert.equal(calls.includes('buyNft'), false);
  assert.match(textOf(declined), /cancelled by the owner/);
  assert.equal(withinCap.confirmations[0].toolName, 'nft_market_buy');
  assert.match(withinCap.confirmations[0].summaryZh, /确认在 metaid\.market NFT 市场购买 MetaBot Avatar #4697 Legs 4：要价 1 \+ 平台费 0\.025 = 合计 1\.025 SPACE（矿工费另计）/);
  assert.equal('note' in withinCap.confirmations[0].details, false, 'a SPACE purchase has no FT-deposit note');

  const bought = await tools.get('nft_market_buy')!.handler({ collection: 'MetaBot Avatar', token_index: 4697 });
  // The listing outpoint, currency, kind and total the owner saw are pinned into buyNft.
  assert.deepEqual(lastArgs.buyNft, {
    metabotId: BOT_ID,
    collection: GENESIS,
    tokenIndex: 4697,
    maxTotal: '1.025',
    expectedOutpoint: LISTING_OUTPOINT,
    expectedCurrencyKey: 'SPACE',
    expectedKind: 'space',
  });
  assert.deepEqual(confirmations[0].details, {
    market: 'metaid.market/nft',
    collection: 'MetaBot Avatar',
    tokenIndex: 4697,
    nftName: 'Legs 4',
    ask: '1 SPACE',
    platformFee: '0.025 SPACE',
    total: '1.025 SPACE',
    seller: SELLER,
    listingOutpoint: LISTING_OUTPOINT,
  });
  assert.equal(extractEmittedNftCardFences('nft_market_buy', fenceOf(bought))[0]?.key, `nft-market:receipt:buy:${BUY_TXID}`);
  assert.match(textOf(bought), /Bought MetaBot Avatar #4697 for 1\.025 SPACE \(ask 1 \+ platform fee 0\.025\)/);

  // An FT-priced purchase tells the owner the deposit is refundable if the last round fails.
  const ft = buildTools(makeControl({
    getItem: async () => ({
      collection: COLLECTION,
      item: { tokenIndex: 4697, name: 'Legs 4' },
      listing: { ...LISTING_ROW, kind: 'ft', currency: MBTC, priceRaw: '800', buyerFeeRaw: '200', totalRaw: '1000', price: '0.000008', buyerFee: '0.000002', total: '0.00001' },
      trades: [],
    }),
  }).control);
  await ft.tools.get('nft_market_buy')!.handler({ collection: 'MetaBot Avatar', token_index: 4697 });
  assert.match(String(ft.confirmations[0].details.note), /FT deposit is refundable with nft_market_refund/);
});

test('nft_market_cancel and nft_market_refund act only on rows the market attributes to this wallet', async () => {
  const { control, calls, lastArgs } = makeControl();
  const { tools, confirmations } = buildTools(control);

  const stranger = await tools.get('nft_market_cancel')!.handler({ outpoint: `${'ff'.repeat(32)}:0` });
  assert.equal(stranger.isError, true);
  assert.equal(
    textOf(stranger),
    `"${'ff'.repeat(32)}:0" is not a live listing of ${ADDRESS}. Open listings of this wallet: MetaBot Avatar #4698 @ 1 SPACE (${LISTING_OUTPOINT}).`,
  );
  assert.equal(confirmations.length, 0);

  const cancelled = await tools.get('nft_market_cancel')!.handler({ outpoint: LISTING_TXID });
  assert.deepEqual(lastArgs.cancelListing, { metabotId: BOT_ID, outpoint: LISTING_OUTPOINT });
  assert.equal(
    confirmations[0].summaryEn,
    `Confirm cancelling the metaid.market NFT market listing of MetaBot Avatar #4698 at 1 SPACE (outpoint ${LISTING_OUTPOINT})? The NFT returns to the wallet.`,
  );
  assert.equal(textOf(cancelled).split('\n')[0], `Cancelled listing ${LISTING_OUTPOINT} of #4697 (ask 1 SPACE) · txids=${BUY_TXID}`); // the stub receipt names #4697
  assert.equal(extractEmittedNftCardFences('nft_market_cancel', fenceOf(cancelled))[0]?.key, `nft-market:receipt:cancel:${BUY_TXID}`);

  const none = buildTools(makeControl({
    getMyWallet: async () => ({ address: ADDRESS, owned: [], listings: [], deposits: [{ ...DEPOSIT, status: 'settled', refundable: false }], refundableCount: 0 }),
  }).control);
  const nothing = await none.tools.get('nft_market_refund')!.handler({});
  assert.equal(nothing.isError, true);
  assert.equal(
    textOf(nothing),
    `${ADDRESS} has no refundable FT deposit on the metaid.market NFT market. Deposits of this wallet: 0.000008 mBTC · contract ${'c0'.repeat(32)}:1 · token ${'d0'.repeat(32)}:0 · settled.`,
  );

  const severalSource = makeControl({
    getMyWallet: async () => ({ address: ADDRESS, owned: [], listings: [], deposits: [DEPOSIT, { ...DEPOSIT, contractTxid: 'c1'.repeat(32), tokenTxid: 'd1'.repeat(32) }], refundableCount: 2 }),
  });
  const several = buildTools(severalSource.control);
  const ambiguous = await several.tools.get('nft_market_refund')!.handler({});
  assert.equal(ambiguous.isError, true);
  assert.match(textOf(ambiguous), /has 2 refundable deposits; name one with contract_txid\./);

  const picked = await several.tools.get('nft_market_refund')!.handler({ contract_txid: 'c1'.repeat(32) });
  // The service gets the row the market reported, never facts typed by the caller.
  assert.equal(severalSource.lastArgs.refundDeposit.metabotId, BOT_ID);
  assert.equal(severalSource.lastArgs.refundDeposit.deposit.contractTxid, 'c1'.repeat(32));
  assert.equal(severalSource.lastArgs.refundDeposit.deposit.refundable, true);
  assert.equal(severalSource.lastArgs.refundDeposit.deposit.amount, '800');
  assert.equal(
    several.confirmations[0].summaryZh,
    `确认取回滞留在 metaid.market NFT 市场的 FT 托管存款 0.000008 mBTC（合约 ${'c1'.repeat(32)}:1）并退回钱包 ${ADDRESS}？`,
  );
  assert.equal(extractEmittedNftCardFences('nft_market_refund', fenceOf(picked))[0]?.key, `nft-market:receipt:refund:${BUY_TXID}`);
  assert.equal(textOf(picked).split('\n')[0], `Reclaimed the FT deposit of 0.000008 mBTC · txids=${BUY_TXID}`);
});

test('a trade needs a session wallet and an owner confirmation hook; otherwise nothing reaches the service', async () => {
  const { control, calls } = makeControl();
  const noWallet = buildTools(control, { hasMetabot: false });
  for (const name of WRITE_TOOLS) {
    const result = await noWallet.tools.get(name)!.handler({ collection: 'MetaBot Avatar', token_index: 4697, price: '1', outpoint: LISTING_OUTPOINT });
    assert.equal(result.isError, true, `${name} without a wallet`);
    assert.match(textOf(result), /No active MetaBot wallet is bound to this session\./);
  }
  const noMyItems = await noWallet.tools.get('nft_market_my_items')!.handler({});
  assert.match(textOf(noMyItems), /No active MetaBot wallet is bound to this session\./);

  const noConfirm = buildTools(control, { hasConfirm: false });
  for (const name of WRITE_TOOLS) {
    const result = await noConfirm.tools.get(name)!.handler({ collection: 'MetaBot Avatar', token_index: 4697, price: '1', outpoint: LISTING_OUTPOINT });
    assert.equal(result.isError, true, `${name} without a confirmation hook`);
    assert.match(textOf(result), /Owner confirmation is unavailable in this session/);
  }
  assert.equal(calls.length, 0, 'no read and no trade is issued on the refusal paths');

  // An address override reads that wallet without needing a session bot.
  const other = await noWallet.tools.get('nft_market_my_items')!.handler({ address: SELLER, collection: 'MetaBot Avatar' });
  assert.equal(other.isError, undefined);
  const { control: spyControl, lastArgs: spyArgs } = makeControl();
  const spy = buildTools(spyControl, { hasMetabot: false });
  await spy.tools.get('nft_market_my_items')!.handler({ address: SELLER, collection: 'MetaBot Avatar' });
  assert.deepEqual(spyArgs.getMyWallet, { address: SELLER, collection: 'MetaBot Avatar' });
});

test('market errors are humanized and a failed trade emits no receipt card', async () => {
  const { control } = makeControl({
    getListings: async () => { throw new (require('../src/main/services/mvcNftMarketClient.ts')).MvcNftMarketApiError('nope', { code: 404, httpStatus: 404 }); },
    buyNft: async () => {
      const { MvcNftMarketTradeFailure } = require('../src/main/services/mvcNftMarketService.ts') as typeof import('../src/main/services/mvcNftMarketService.ts');
      // The message the service composes when the market reports a failed draft.
      throw new MvcNftMarketTradeFailure(
        `settle rejected The FT deposit is refundable: run the deposit refund to get it back. Broadcast: ${'ab'.repeat(32)}.`,
        { refundable: true },
        ['ab'.repeat(32)],
      );
    },
  });
  const { tools, confirmations } = buildTools(control);
  const missing = await tools.get('nft_market_listings')!.handler({ collection: 'Unknown Collection' });
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /nft_market_listings failed: nope The collection is not registered on the metaid\.market NFT market, or the item is not listed there\./);

  const failed = await tools.get('nft_market_buy')!.handler({ collection: 'MetaBot Avatar', token_index: 4697 });
  assert.equal(failed.isError, true);
  assert.equal(fenceOf(failed), '');
  assert.match(textOf(failed), /nft_market_buy failed: settle rejected The FT deposit is refundable/);
  assert.equal(confirmations.length, 1, 'the owner did approve; the market failed afterwards');
});

test('registry, prompts and the backstop register the whole NFT market suite', () => {
  for (const name of [...READ_TOOLS, ...WRITE_TOOLS]) {
    assert.equal(TOOL_CAPABILITY_REGISTRY.get(name)?.domain, 'financial', `${name} must live in financial domain`);
    assert.equal(isNftCardBackstopTool(name), true, `${name} announces cards`);
  }
  for (const name of READ_TOOLS) {
    assert.equal(CROSS_USER_FINANCE_OWN_READ_TOOLS.has(name), true, `${name} stays a personal read`);
    assert.equal(isCrossUserTool(name), false, `${name} is not cross-user`);
  }
  for (const name of WRITE_TOOLS) {
    assert.equal(CROSS_USER_FINANCE_OWN_READ_TOOLS.has(name), false, `${name} write is not an own-read`);
    assert.equal(isCrossUserTool(name), false, `${name} write is open on iOS TestFlight under CR-MARKET-001`);
  }
  assert.ok(detectMobileToolExpansions('看看 metaid.market 的 NFT 市场').includes('financial'));
  assert.ok(detectMobileToolExpansions('把我的 NFT 挂单卖掉').includes('financial'));
  assert.ok(detectMobileToolExpansions('帮我看看有什么盲盒可以抽').includes('financial'));
  assert.ok(detectMobileToolExpansions('查看 MetaBot 专辑下的头像').includes('financial'));

  const desktopOwner = buildOwnerInteractionPrompt({
    surface: 'desktop_studio',
    presentation: 'projector_right_pane',
    hasOwnerUpdate: true,
    hasProjector: true,
    hasDesktopBrowser: true,
    hasWebSearch: true,
  });
  assert.match(desktopOwner, /nft_market_collections/);
  assert.match(desktopOwner, /nft-market-receipt-card/);
  assert.match(desktopOwner, /MRC-721 pins the `mrc721_\*` suite handles/);

  const slimMobileOwner = buildOwnerInteractionPrompt({
    surface: 'mobile_cloud',
    presentation: 'mobile_phone',
    hasOwnerUpdate: true,
    hasProjector: false,
    hasDesktopBrowser: false,
    hasWebSearch: true,
    mobileExpansions: [],
  });
  assert.doesNotMatch(slimMobileOwner, /nft_market_collections/);

  assert.match(buildProjectorModePrompt(), /```nft-market-receipt-card/);
  assert.match(buildMobileModePrompt({ includeSharedOwnerRules: false }), /```nft-\*-card/);

  // The compact alias a model might type still lands on the canonical card.
  const alias = parseNftCardFencesFromMarkdown(
    `\`\`\`nftmarketreceiptcard\n${JSON.stringify({ action: 'buy', address: ADDRESS, txids: [BUY_TXID] })}\n\`\`\``,
  );
  assert.equal(alias.length, 1);
  assert.equal(alias[0].tag, 'nft-market-receipt-card');
  assert.equal(alias[0].key, `nft-market:receipt:buy:${BUY_TXID}`);
  assert.equal(parseNftCardFencesFromMarkdown('```nft-market-listing-card\n{}\n```').length, 0, 'an unknown tag is not one of ours');

  assert.equal(parseNftMarketTokenIndex(802), 802);
  assert.equal(parseNftMarketTokenIndex('#802'), 802);
  assert.equal(parseNftMarketTokenIndex(' 802 '), 802);
  assert.equal(parseNftMarketTokenIndex('802.0'), null);
  assert.equal(parseNftMarketTokenIndex('-1'), null);
  assert.equal(parseNftMarketTokenIndex(''), null);
});

test('blind box tools: list and detail carry cards, orders stay text, a draw confirms the exact price first', async () => {
  const { control, calls, lastArgs } = makeControl();
  const { tools, confirmations } = buildTools(control);

  const list = await tools.get('nft_blindbox_list')!.handler({ featured: true });
  assert.deepEqual(lastArgs.getBlindboxes, { featured: true, page: undefined, size: 20 });
  const listCard = extractEmittedNftCardFences('nft_blindbox_list', textOf(list));
  assert.equal(listCard.length, 1);
  assert.equal(listCard[0].tag, 'nft-blindbox-list-card');
  assert.equal(listCard[0].key, 'nft-blindbox:list:featured:8');
  assert.match(textOf(list), /- ShaBI UFO \(id 8\): 1 SPACE per draw, 60 left, 40 sold · open/);
  assert.match(textOf(list), /- Paused Box \(id 9\): 1 SPACE per draw, 60 left, 40 sold · closed \(paused\) · single draws only/);

  const detail = await tools.get('nft_blindbox_detail')!.handler({ box_id: 8 });
  assert.deepEqual(lastArgs.getBlindbox, 8);
  assert.equal(extractEmittedNftCardFences('nft_blindbox_detail', textOf(detail))[0]?.key, 'nft-blindbox:detail:8');
  assert.match(textOf(detail), /ShaBI UFO \(blind box #8\) · open · 60 left, 40 sold/);
  assert.match(textOf(detail), /- Per draw: 1 SPACE \(market fee 5% inside the price\)/);
  assert.match(textOf(detail), /- Prices: 1 draw = 1 SPACE · 5 draws = 5 SPACE · 10 draws = 10 SPACE/);
  assert.match(textOf(detail), /- Draw sizes: 1, 5 or 10 · at most 10 per wallet/);
  assert.match(textOf(detail), /- Recent draws: 1 \(last: 1SellerM… drew 1 for 1 SPACE\)/);

  const orders = await tools.get('nft_blindbox_orders')!.handler({});
  assert.deepEqual(lastArgs.getMyBlindboxOrders, { metabotId: BOT_ID });
  const ordersCard = extractEmittedNftCardFences('nft_blindbox_orders', fenceOf(orders));
  assert.equal(ordersCard.length, 1, 'orders now emit an nft-blindbox-orders-card fence');
  assert.equal(ordersCard[0].tag, 'nft-blindbox-orders-card');
  assert.match(textOf(orders), /Blind box draws of Seven \(1BotMvcNftMarketAddr1234567890\) — 1:/);
  assert.match(textOf(orders), new RegExp(`- ShaBI UFO · 5 draws for 5 SPACE · delivered · pay ${BUY_TXID} · delivery ${'ef'.repeat(32)} · won: UFO 3`));

  // Refused from the box page alone: nothing is asked of the owner.
  const badCount = await tools.get('nft_blindbox_draw')!.handler({ box_id: 8, draw_count: 3 });
  assert.match(textOf(badCount), /takes 1, 5, or 10 draws at a time/);
  const closed = await tools.get('nft_blindbox_draw')!.handler({ box_id: 9, draw_count: 1 });
  assert.match(textOf(closed), /"Paused Box" is not open for draws right now \(paused\)/);
  const single = await tools.get('nft_blindbox_draw')!.handler({ box_id: 9, draw_count: 5 });
  assert.match(textOf(single), /"Paused Box" is not open for draws right now \(paused\)/);
  const tooDear = await tools.get('nft_blindbox_draw')!.handler({ box_id: 8, draw_count: 5, max_total: '4' });
  assert.match(textOf(tooDear), /Drawing 5 from "ShaBI UFO" costs 5 SPACE, above the max_total of 4 SPACE/);
  const badId = await tools.get('nft_blindbox_draw')!.handler({ box_id: 'eight', draw_count: 1 });
  assert.match(textOf(badId), /box_id "eight" is not a blind box id/);
  assert.equal(confirmations.length, 0);
  assert.equal(calls.includes('drawBlindbox'), false);

  const declined = buildTools(control, { decision: false });
  const refused = await declined.tools.get('nft_blindbox_draw')!.handler({ box_id: 8, draw_count: 5 });
  assert.match(textOf(refused), /The draw was cancelled by the owner \(no transaction signed or broadcast\)/);
  assert.equal(calls.includes('drawBlindbox'), false);
  assert.equal(declined.confirmations[0].toolName, 'nft_blindbox_draw');
  assert.deepEqual(declined.confirmations[0].details, {
    market: 'metaid.market/nft',
    blindBoxId: 8,
    blindBoxTitle: 'ShaBI UFO',
    drawCount: 5,
    unitPrice: '1 SPACE',
    platformFeeIncluded: '5%',
    total: '5 SPACE',
  });
  assert.match(declined.confirmations[0].summaryZh, /确认在 metaid\.market NFT 市场抽取盲盒「ShaBI UFO」5 抽：每抽 1 SPACE，合计 5 SPACE（已含 5% 平台费，矿工费另计）/);

  const drawn = await tools.get('nft_blindbox_draw')!.handler({ box_id: 8, draw_count: 5, max_total: '5' });
  // The currency, fee rate and total the owner saw are pinned into drawBlindbox.
  assert.deepEqual(lastArgs.drawBlindbox, {
    metabotId: BOT_ID,
    boxId: 8,
    drawCount: 5,
    maxTotal: '5',
    expectedCurrencyKey: 'SPACE',
    expectedSaleFeeBps: 500,
  });
  const receipt = extractEmittedNftCardFences('nft_blindbox_draw', fenceOf(drawn));
  assert.equal(receipt.length, 1);
  assert.equal(receipt[0].tag, 'nft-market-receipt-card');
  assert.equal(receipt[0].key, `nft-market:receipt:draw:${BUY_TXID}`);
  assert.equal(textOf(drawn).split('\n')[0], `Drew 5 from "ShaBI UFO" for 5 SPACE · delivered · won: UFO 3 · txids=${BUY_TXID}, ${'ef'.repeat(32)}`);

  // Without an order id the receipt is still identified.
  const noTx = parseNftCardFencesFromMarkdown(`\`\`\`nft-market-receipt-card\n${JSON.stringify({ action: 'draw', address: ADDRESS, orderId: 'bb_x', txids: [] })}\n\`\`\``);
  assert.equal(noTx[0]?.key, 'nft-market:receipt:draw:bb_x');
  const compact = parseNftCardFencesFromMarkdown(`\`\`\`nftblindboxlistcard\n${JSON.stringify({ boxes: [{ id: 3, title: 'B' }], totalBoxes: 1 })}\n\`\`\``);
  assert.equal(compact[0]?.tag, 'nft-blindbox-list-card');
  assert.equal(compact[0]?.key, 'nft-blindbox:list:all:3');
});

test('Phase 5 tools: nft_market_collection_items browses all avatars and nft_market_reprice confirms old->new price', async () => {
  const { control, lastArgs } = makeControl();
  const { tools, confirmations } = buildTools(control);

  const gallery = await tools.get('nft_market_collection_items')!.handler({ collection: 'MetaBot Avatar', start_index: 4697, count: 12 });
  assert.equal(gallery.isError, undefined);
  assert.deepEqual(lastArgs.getCollectionItems, { collection: 'MetaBot Avatar', startIndex: 4697, count: 12, tokenIndices: undefined });
  const galleryCard = extractEmittedNftCardFences('nft_market_collection_items', fenceOf(gallery));
  assert.equal(galleryCard.length, 1);
  assert.equal(galleryCard[0].tag, 'nft-market-collection-items-card');
  assert.equal(galleryCard[0].key, `nft-market:collection-items:${GENESIS}:4697`);
  assert.match(textOf(gallery), /LISTED @ 1 SPACE/);
  assert.match(textOf(gallery), /unlisted/);

  const repriced = await tools.get('nft_market_reprice')!.handler({ outpoint: LISTING_OUTPOINT, price: '2' });
  assert.equal(repriced.isError, undefined);
  assert.equal(confirmations.length, 1);
  assert.equal(confirmations[0].toolName, 'nft_market_reprice');
  assert.equal(confirmations[0].details.oldAsk, '1 SPACE');
  assert.deepEqual(lastArgs.repriceListing, { metabotId: BOT_ID, outpoint: LISTING_OUTPOINT, collection: GENESIS, price: '1', currency: 'SPACE' });
  const receiptCard = extractEmittedNftCardFences('nft_market_reprice', fenceOf(repriced));
  assert.equal(receiptCard.length, 1);
  assert.equal(receiptCard[0].tag, 'nft-market-receipt-card');
});
