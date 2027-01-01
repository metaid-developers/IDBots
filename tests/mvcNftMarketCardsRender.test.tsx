// tests/mvcNftMarketCardsRender.test.tsx — the six metaid.market NFT market chat
// cards: fence round trip, message segmentation and server-side rendering of
// every card (plus the states an owner actually meets: unlisted item, empty
// wallet, each receipt action).
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  formatNftMarketActivityCardFence,
  formatNftMarketCollectionItemsCardFence,
  formatNftMarketCollectionsCardFence,
  formatNftMarketItemCardFence,
  formatNftMarketListingsCardFence,
  formatNftMarketReceiptCardFence,
  formatNftMarketWalletCardFence,
  formatNftBlindboxDetailCardFence,
  formatNftBlindboxListCardFence,
  formatNftBlindboxOrdersCardFence,
  isAnyNftMarketSuiteFenceLanguage,
  isNftBlindboxDetailCardFenceLanguage,
  isNftBlindboxListCardFenceLanguage,
  isNftBlindboxOrdersCardFenceLanguage,
  isNftMarketCollectionItemsCardFenceLanguage,
  isNftMarketReceiptCardFenceLanguage,
  isNftMarketWalletCardFenceLanguage,
  parseNftMarketActivityCardFence,
  parseNftMarketCollectionItemsCardFence,
  parseNftMarketCollectionsCardFence,
  parseNftMarketItemCardFence,
  parseNftMarketListingsCardFence,
  parseNftMarketReceiptCardFence,
  parseNftMarketWalletCardFence,
  parseNftBlindboxDetailCardFence,
  parseNftBlindboxListCardFence,
  parseNftBlindboxOrdersCardFence,
  type NftBlindboxDetailCardData,
  type NftBlindboxListCardData,
  type NftBlindboxOrdersCardData,
  type NftMarketActivityCardData,
  type NftMarketCollectionItemsCardData,
  type NftMarketCollectionsCardData,
  type NftMarketItemCardData,
  type NftMarketListingsCardData,
  type NftMarketReceiptCardData,
  type NftMarketWalletCardData,
} from '../src/renderer/components/chat/nftMarketCardSyntax';
import { splitTokenCardMessageSegments } from '../src/renderer/components/chat/tokenCardSyntax';
import TokenSuiteSegmentCard from '../src/renderer/components/chat/TokenSuiteSegmentCard';
import MarkdownContent from '../src/renderer/components/MarkdownContent';

const ADDRESS = '1BotMvcNftMarketAddr1234567890';
const SELLER = '1SellerMvcNftMarketAddr123456';
const GENESIS = '6aca98fc4cff5ca8890bac9335b56960ec80ae75';
const CODE_HASH = '6d21e1b3a8f14c1ee1cd4c4b6d5b8a3a1e0b5d93';
const LISTING_OUTPOINT = `${'aa'.repeat(32)}:0`;
const IMAGE = 'https://img.metaid.market/4697.png';
const LISTED_AT = 1_700_000_000_000;

const COLLECTIONS: NftMarketCollectionsCardData = {
  totalCollections: 2,
  fetchedAt: LISTED_AT,
  collections: [
    {
      genesis: GENESIS, name: 'MetaBot Avatar', codeHash: CODE_HASH, avatarUrl: 'https://img.metaid.market/avatar.png',
      description: 'MetaBot NFTs', listedCount: 7, supply: 10000, sales24h: 3,
      floors: [{ key: 'SPACE', symbol: 'SPACE', amount: '1' }],
      volume24h: [{ key: 'SPACE', symbol: 'SPACE', amount: '50' }],
      allowedCurrencies: ['SPACE'],
    },
    { genesis: 'c'.repeat(40), name: 'MetaBot Avatar - Legs', codeHash: CODE_HASH, listedCount: 0, supply: 0, sales24h: 0, floors: [], volume24h: [], allowedCurrencies: [] },
  ],
};

const LISTINGS: NftMarketListingsCardData = {
  collection: { genesis: GENESIS, name: 'MetaBot Avatar', codeHash: CODE_HASH, avatarUrl: 'https://img.metaid.market/avatar.png' },
  sort: 'price_asc',
  currencyFilter: 'SPACE',
  listings: [
    {
      outpoint: LISTING_OUTPOINT, txid: 'aa'.repeat(32), vout: 0, tokenIndex: 4697, kind: 'space', seller: SELLER, name: 'Legs 4',
      imageUrl: IMAGE, currencySymbol: 'SPACE', price: '1', buyerFee: '0.025', total: '1.025', confirmed: true, locked: true, listedAt: LISTED_AT,
    },
    {
      outpoint: `${'bb'.repeat(32)}:1`, txid: 'bb'.repeat(32), vout: 1, tokenIndex: 12, kind: 'ft', seller: SELLER, name: '#12',
      currencySymbol: 'mBTC', price: '0.000008', buyerFee: '0.000002', total: '0.00001', confirmed: false, locked: false,
    },
  ],
  total: 42,
  nextCursor: 'cursor-2',
};

const ITEM: NftMarketItemCardData = {
  collection: { genesis: GENESIS, name: 'MetaBot Avatar', codeHash: CODE_HASH },
  tokenIndex: 4697,
  name: 'Legs 4',
  imageUrl: IMAGE,
  description: 'A pair of legs',
  owner: { address: SELLER, name: 'seller' },
  listing: {
    outpoint: LISTING_OUTPOINT, seller: SELLER, kind: 'space', currencySymbol: 'SPACE',
    price: '1', buyerFee: '0.025', total: '1.025', confirmed: true, locked: true, listedAt: LISTED_AT,
  },
  trades: [
    { kind: 'sale', price: '0.9', fee: '0.0225', currencySymbol: 'SPACE', seller: SELLER, buyer: ADDRESS, txid: 'cc'.repeat(32), createdAt: 1_690_000_000_000 },
    { kind: 'cancel', price: '0', fee: '0', currencySymbol: 'SPACE', seller: SELLER },
  ],
};

const ACTIVITY: NftMarketActivityCardData = {
  total: 2,
  activity: [
    { kind: 'sale', collectionGenesis: GENESIS, collectionName: 'MetaBot Avatar', tokenIndex: 4697, nftName: 'Legs 4', imageUrl: IMAGE, currencySymbol: 'SPACE', price: '0.9', fee: '0.0225', seller: SELLER, buyer: ADDRESS, txid: 'cc'.repeat(32), createdAt: 1_690_000_000_000 },
    { kind: 'cancel', collectionGenesis: GENESIS, collectionName: 'MetaBot Avatar', tokenIndex: 12, nftName: '#12', currencySymbol: 'SPACE', price: '0', fee: '0', seller: SELLER },
  ],
};

const WALLET: NftMarketWalletCardData = {
  botName: 'Seven',
  address: ADDRESS,
  owned: [{ genesis: GENESIS, codeHash: CODE_HASH, collectionName: 'MetaBot Avatar', tokenIndex: 4697, name: 'Legs 4', imageUrl: IMAGE }],
  listings: [{ outpoint: LISTING_OUTPOINT, genesis: GENESIS, collectionName: 'MetaBot Avatar', tokenIndex: 4698, kind: 'ft', name: '#4698', currencySymbol: 'mBTC', price: '0.000008' }],
  deposits: [{ contractTxid: 'c0'.repeat(32), contractVout: 1, tokenTxid: 'd0'.repeat(32), tokenVout: 0, currencySymbol: 'mBTC', amount: '0.000008', refundable: true }],
  refundableCount: 1,
};

const RECEIPTS: NftMarketReceiptCardData[] = [
  {
    action: 'list', address: ADDRESS, botName: 'Seven', collectionName: 'MetaBot Avatar', collectionGenesis: GENESIS, tokenIndex: 4697, nftName: 'Legs 4',
    imageUrl: IMAGE, kind: 'space', currencySymbol: 'SPACE', price: '1', buyerFee: '0.025', total: '1.025',
    listingOutpoint: LISTING_OUTPOINT, txids: ['dd'.repeat(32), 'ee'.repeat(32)], verified: true, broadcasted: true,
  },
  {
    action: 'buy', address: ADDRESS, collectionName: 'MetaBot Avatar', tokenIndex: 4697, kind: 'ft', currencySymbol: 'mBTC',
    price: '0.000008', buyerFee: '0.000002', total: '0.00001', listingOutpoint: LISTING_OUTPOINT,
    deposit: { contractTxid: 'c0'.repeat(32), contractVout: 1, tokenTxid: 'd0'.repeat(32), tokenVout: 0, amount: '0.00001' },
    txids: ['ff'.repeat(32)], verified: false, broadcasted: true,
    note: 'The transactions were verified but not broadcast; nothing moved on chain.',
  },
  { action: 'cancel', address: ADDRESS, tokenIndex: 4698, kind: 'space', currencySymbol: 'SPACE', price: '1', listingOutpoint: LISTING_OUTPOINT, txids: ['ab'.repeat(32)], verified: true, broadcasted: true },
  { action: 'refund', address: ADDRESS, currencySymbol: 'mBTC', price: '0.000008', txids: ['cd'.repeat(32)], verified: true, broadcasted: true },
  {
    action: 'draw', address: ADDRESS, botName: 'Seven', boxId: 8, boxTitle: 'ShaBI UFO', imageUrl: 'https://img.metaid.market/box.png', drawCount: 5,
    currencySymbol: 'SPACE', price: '1', buyerFee: '0.25', total: '5', drawStatus: 'delivered', orderId: 'bb_8',
    wonItems: [{ tokenIndex: 3, name: 'UFO 3', imageUrl: 'https://img.metaid.market/3.png' }, { tokenIndex: 4, name: 'UFO 4' }],
    txids: ['ef'.repeat(32)], verified: true, broadcasted: true,
  },
];

const BLINDBOX_ROW = {
  id: 8, title: 'ShaBI UFO', subtitle: '测试版', imageUrl: 'https://img.metaid.market/box.png', collectionName: 'shabi-ufo', creatorName: 'shabi',
  currencySymbol: 'SPACE', unitPrice: '1', saleFeeBps: 500, availableCount: 60, soldCount: 40, totalSupply: 100, multiDraw: true, open: true, salePhase: 'live',
};

const withoutKey = <T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> => {
  const copy = { ...value };
  delete copy[key];
  return copy;
};

const BLINDBOX_LIST: NftBlindboxListCardData = {
  totalBoxes: 2,
  featuredOnly: true,
  // A row without a picture carries no imageUrl key at all (the parser drops blank ones).
  boxes: [BLINDBOX_ROW, { ...withoutKey(BLINDBOX_ROW, 'imageUrl'), id: 9, title: 'Paused Box', open: false, salePhase: 'paused', multiDraw: false }],
};

const drawButtons = (markup: string): string[] => markup.match(/<button[^>]*>Draw<\/button>/g) ?? [];
const disabledDrawButtons = (markup: string): string[] => drawButtons(markup).filter((button) => / disabled=""/.test(button));

const BLINDBOX_DETAIL: NftBlindboxDetailCardData = {
  box: {
    ...BLINDBOX_ROW, description: 'ShaBi UFO 测试版', creatorAddress: SELLER, maxPerWallet: 10, assetStandard: 'mrc721',
  },
  prices: [{ draws: 1, total: '1' }, { draws: 5, total: '5' }, { draws: 10, total: '10' }],
  activity: [
    { orderId: 'bb_1', buyerAddress: ADDRESS, drawCount: 1, total: '1', currencySymbol: 'SPACE', status: 'delivered', createdAt: 1_690_000_000_000 },
    { orderId: 'bb_2', buyerAddress: SELLER, drawCount: 5, total: '5', currencySymbol: 'SPACE', status: 'delivery_pending' },
  ],
};

const CARD_KINDS = [
  'nft-market-collections-card',
  'nft-market-listings-card',
  'nft-market-item-card',
  'nft-market-activity-card',
  'nft-market-wallet-card',
  'nft-market-receipt-card',
  'nft-blindbox-list-card',
  'nft-blindbox-detail-card',
];

const fences = [
  formatNftMarketCollectionsCardFence(COLLECTIONS),
  formatNftMarketListingsCardFence(LISTINGS),
  formatNftMarketItemCardFence(ITEM),
  formatNftMarketActivityCardFence(ACTIVITY),
  formatNftMarketWalletCardFence(WALLET),
  formatNftMarketReceiptCardFence(RECEIPTS[0]),
  formatNftBlindboxListCardFence(BLINDBOX_LIST),
  formatNftBlindboxDetailCardFence(BLINDBOX_DETAIL),
];

test('the six NFT market card fences parse what they format and reject junk', () => {
  assert.deepEqual(parseNftMarketCollectionsCardFence(JSON.stringify(COLLECTIONS)), COLLECTIONS);
  assert.deepEqual(parseNftMarketListingsCardFence(JSON.stringify(LISTINGS)), LISTINGS);
  assert.deepEqual(parseNftMarketItemCardFence(JSON.stringify(ITEM)), ITEM);
  assert.deepEqual(parseNftMarketActivityCardFence(JSON.stringify(ACTIVITY)), ACTIVITY);
  assert.deepEqual(parseNftMarketWalletCardFence(JSON.stringify(WALLET)), WALLET);
  for (const receipt of RECEIPTS) {
    assert.deepEqual(parseNftMarketReceiptCardFence(JSON.stringify(receipt)), receipt);
  }
  assert.deepEqual(parseNftBlindboxListCardFence(JSON.stringify(BLINDBOX_LIST)), BLINDBOX_LIST);
  assert.deepEqual(parseNftBlindboxDetailCardFence(JSON.stringify(BLINDBOX_DETAIL)), BLINDBOX_DETAIL);
  assert.equal(parseNftBlindboxListCardFence('{"boxes":"x"}'), null);
  assert.equal(parseNftBlindboxDetailCardFence('{"box":{"id":8}}'), null, 'a detail card needs the creator address');
  assert.equal(parseNftMarketReceiptCardFence('{"action":"draw","address":"1abc","wonItems":"x","boxId":"8"}')?.drawCount, undefined);
  for (const fence of fences) {
    assert.equal(fence.startsWith('```'), true);
    assert.equal(fence.endsWith('\n```'), true);
  }
  assert.equal(formatNftMarketReceiptCardFence(RECEIPTS[3]).split('\n')[0], '```nft-market-receipt-card');

  for (const parse of [parseNftMarketCollectionsCardFence, parseNftMarketListingsCardFence, parseNftMarketItemCardFence, parseNftMarketActivityCardFence, parseNftMarketWalletCardFence, parseNftMarketReceiptCardFence]) {
    assert.equal(parse('{"bad":true}'), null);
    assert.equal(parse('not json'), null);
  }
  assert.equal(parseNftMarketReceiptCardFence('{"action":"take","address":"1abc"}'), null, 'an unknown action is refused');
  assert.equal(parseNftMarketWalletCardFence('{"owned":[]}'), null, 'a wallet card needs its address');
  assert.equal(parseNftMarketListingsCardFence('{"listings":[],"collection":{"name":"x"}}'), null, 'a listings card needs the collection genesis');
  // Untrusted strings are cleaned: control characters stripped, non-http images dropped.
  const dirty = parseNftMarketListingsCardFence(JSON.stringify({
    collection: { genesis: GENESIS.toUpperCase(), name: '  MetaBot\u0000Bot  ', codeHash: CODE_HASH.toUpperCase() },
    listings: [{ outpoint: `${'AA'.repeat(32)}:0`, tokenIndex: '7', imageUrl: 'javascript:alert(1)', price: 1 }],
  }));
  assert.equal(dirty?.collection.genesis, GENESIS, 'ids are normalised to lowercase');
  assert.equal(dirty?.collection.name, 'MetaBot Bot');
  assert.equal(dirty?.listings[0].imageUrl, undefined);
  assert.equal(dirty?.listings[0].tokenIndex, 7);
  assert.equal(dirty?.listings[0].name, '#7');
  assert.equal(dirty?.listings[0].currencySymbol, 'SPACE');

  assert.equal(isNftMarketReceiptCardFenceLanguage(' NFT-Market-Receipt-Card '), true);
  assert.equal(isNftMarketReceiptCardFenceLanguage('nftmarketreceiptcard'), true);
  assert.equal(isNftMarketWalletCardFenceLanguage('nft-market-wallet-card'), true);
  assert.equal(isAnyNftMarketSuiteFenceLanguage('nftmarketitemcard'), true);
  assert.equal(isNftBlindboxListCardFenceLanguage(' NFT-Blindbox-List-Card '), true);
  assert.equal(isNftBlindboxDetailCardFenceLanguage('nftblindboxdetailcard'), true);
  assert.equal(isAnyNftMarketSuiteFenceLanguage('nft-blindbox-list-card'), true);
  assert.equal(isAnyNftMarketSuiteFenceLanguage('nft-listing-card'), false, "the project's own MRC-721 cards are not ours");
  assert.equal(isAnyNftMarketSuiteFenceLanguage('orderbook-pairs-card'), false);
});

test('splitTokenCardMessageSegments extracts all eight cards from one message and handles a streaming prefix', () => {
  const markdown = ['NFT market overview:', ...fences].join('\n\n');
  const segments = splitTokenCardMessageSegments(markdown);
  assert.deepEqual(segments.map((s) => s.kind), ['markdown', ...CARD_KINDS]);
  assert.equal(segments[1].kind === 'nft-market-collections-card' ? segments[1].data.totalCollections : 0, 2);

  const streaming = splitTokenCardMessageSegments('Fetching...\n\n```nft-market-item-card\n{"collection":', { isStreaming: true });
  assert.deepEqual(streaming.map((s) => s.kind), ['markdown', 'token-card-streaming']);
  const streamingPrefix = splitTokenCardMessageSegments('Fetching...\n\n```nft-market-rece', { isStreaming: true });
  assert.deepEqual(streamingPrefix.map((s) => s.kind), ['markdown', 'token-card-streaming']);
  // Not streaming: an unterminated fence is plain markdown, never a card.
  const closed = splitTokenCardMessageSegments('Fetching...\n\n```nft-market-item-card\n{"collection":');
  assert.deepEqual(closed.map((s) => s.kind), ['markdown']);
});

test('TokenSuiteSegmentCard and MarkdownContent SSR-render all eight NFT market cards cleanly', () => {
  const segments = splitTokenCardMessageSegments(fences.join('\n\n'));
  const html = segments
    .filter((seg) => seg.kind !== 'markdown')
    .map((seg) => renderToStaticMarkup(React.createElement(TokenSuiteSegmentCard, { segment: seg as any })))
    .join('\n');

  assert.match(html, /data-nft-market-card="collections"/);
  assert.match(html, /2 collections/);
  assert.match(html, /MetaBot Avatar - Legs/);
  assert.match(html, /1 SPACE/);
  assert.match(html, /24h sales 3/);

  assert.match(html, /data-nft-market-card="listings"/);
  assert.match(html, /42 listed/);
  assert.match(html, /cheapest first/);
  assert.match(html, /#4697/);
  assert.match(html, /Legs 4/);
  assert.match(html, />1 <span class="text-\[10px][^"]*">SPACE<\/span>/, 'ask with its currency');
  assert.match(html, /\+0\.025 fee · total 1\.025/, 'platform fee and buyer total');
  assert.match(html, /FT price/, 'an FT-priced listing is flagged');
  assert.match(html, /More listings/);

  assert.match(html, /data-nft-market-card="item"/);
  assert.match(html, /data-nft-market-listed="true"/);
  assert.match(html, /#4697 Legs 4/);
  assert.match(html, /A pair of legs/);
  assert.match(html, /Buy for 1\.025 SPACE/);
  assert.match(html, /You pay/);
  assert.match(html, /History \(2\)/);
  assert.match(html, /Listing cancelled/);
  assert.match(html, /src="https:\/\/img\.metaid\.market\/4697\.png"/, 'the NFT image is shown');

  assert.match(html, /data-nft-market-card="activity"/);
  assert.match(html, /2 events/);
  assert.match(html, /SALE/);
  assert.match(html, /CANCEL/);
  assert.match(html, />0\.9 <span class="text-\[9\.5px][^"]*">SPACE<\/span>/, 'sale price with its currency');

  assert.match(html, /data-nft-market-card="wallet"/);
  assert.match(html, /Seven/);
  assert.match(html, /Live listings/);
  assert.match(html, /Cancel</);
  assert.match(html, /Refund</);
  assert.match(html, /refundable/);
  assert.match(html, /NFTs held/);
  assert.match(html, />#4697<span class="font-normal[^"]*"> Legs 4<\/span>/, 'an owned NFT row names its token');

  assert.match(html, /data-nft-market-card="receipt"/);
  assert.match(html, /data-nft-market-action="list"/);
  assert.match(html, /Listed for Sale · MetaBot Avatar #4697/);
  assert.match(html, /Buyer Pays/);
  assert.match(html, /Verified/);
  assert.match(html, /On-chain TxID \(2\)/);

  assert.match(html, /data-nft-market-card="blindbox-list"/);
  assert.match(html, /2 boxes/);
  assert.match(html, /per draw/);
  assert.match(html, /60<!-- --> <!-- -->left|left/, 'stock is shown');
  assert.match(html, /Closed/, 'a paused box is marked closed');

  assert.match(html, /data-nft-market-card="blindbox-detail"/);
  assert.match(html, /data-nft-market-open="true"/);
  assert.match(html, /inside the price/);
  assert.match(html, /5 draws/);
  assert.match(html, /Recent draws/);
  assert.equal(drawButtons(html).length, 3, 'an open box offers every draw size');
  assert.equal(disabledDrawButtons(html).length, 0);

  // Inline MarkdownContent rendering (a fence that reaches the markdown renderer directly).
  const htmlMarkdown = renderToStaticMarkup(
    React.createElement(MarkdownContent, { content: `${fences[2]}\n\n${fences[5]}\n\n${fences[6]}\n\n${fences[7]}` }),
  );
  assert.match(htmlMarkdown, /data-nft-market-card="item"/);
  assert.match(htmlMarkdown, /data-nft-market-card="receipt"/);
  assert.match(htmlMarkdown, /data-nft-market-card="blindbox-list"/);
  assert.match(htmlMarkdown, /data-nft-market-card="blindbox-detail"/);
  assert.doesNotMatch(htmlMarkdown, /data-mobile-card-unavailable/, 'the fence renders as a card, not the mobile fallback');
});

test('the states an owner meets: an unlisted item, an empty wallet, every receipt action', () => {
  const unlisted = renderToStaticMarkup(
    React.createElement(TokenSuiteSegmentCard, {
      segment: { kind: 'nft-market-item-card', data: { ...ITEM, listing: null, owner: undefined, trades: [] }, rawFence: '' } as any,
    }),
  );
  assert.match(unlisted, /data-nft-market-listed="false"/);
  assert.match(unlisted, /Not listed for sale right now\./);
  assert.equal(/Buy for/.test(unlisted), false, 'nothing to buy');

  const emptyWallet = renderToStaticMarkup(
    React.createElement(TokenSuiteSegmentCard, {
      segment: {
        kind: 'nft-market-wallet-card',
        data: { address: ADDRESS, owned: [], listings: [], deposits: [], refundableCount: 0 },
        rawFence: '',
      } as any,
    }),
  );
  assert.match(emptyWallet, /Nothing listed for sale right now\./);
  assert.match(emptyWallet, /The market does not show any NFT held by this wallet\./);
  assert.equal(/Refund</.test(emptyWallet), false);

  const settledDeposit = renderToStaticMarkup(
    React.createElement(TokenSuiteSegmentCard, {
      segment: {
        kind: 'nft-market-wallet-card',
        data: { address: ADDRESS, owned: [], listings: [], refundableCount: 0, deposits: [{ ...WALLET.deposits[0], refundable: false }] },
        rawFence: '',
      } as any,
    }),
  );
  assert.match(settledDeposit, /not refundable/);
  assert.equal(/Refund</.test(settledDeposit), false, 'a settled deposit has no refund button');

  // A closed single-draw box: the 5 / 10 draw buttons are disabled.
  const single = renderToStaticMarkup(
    React.createElement(TokenSuiteSegmentCard, {
      segment: {
        kind: 'nft-blindbox-detail-card',
        data: { ...BLINDBOX_DETAIL, box: { ...BLINDBOX_DETAIL.box, open: false, multiDraw: false, availableCount: 3 }, prices: BLINDBOX_DETAIL.prices.slice(0, 1) },
        rawFence: '',
      } as any,
    }),
  );
  assert.match(single, /data-nft-market-open="false"/);
  assert.match(single, /This box is not selling draws right now\./);
  assert.equal(drawButtons(single).length, 1, 'a single-draw box offers one draw size');
  assert.equal(disabledDrawButtons(single).length, 1, 'and it is disabled while the box is closed');

  const receiptHtml = RECEIPTS.slice(1)
    .map((receipt) => renderToStaticMarkup(React.createElement(TokenSuiteSegmentCard, { segment: { kind: 'nft-market-receipt-card', data: receipt, rawFence: '' } as any })))
    .join('\n');
  assert.match(receiptHtml, /data-nft-market-action="buy"/);
  assert.match(receiptHtml, /Total Paid/);
  assert.match(receiptHtml, /nothing moved on chain/);
  assert.match(receiptHtml, /Broadcasted/, 'signed but not yet verified');
  assert.match(receiptHtml, /data-nft-market-action="cancel"/);
  assert.match(receiptHtml, /Listing Cancelled · NFT #4698/);
  assert.match(receiptHtml, /back in wallet/);
  assert.match(receiptHtml, /data-nft-market-action="refund"/);
  assert.match(receiptHtml, /FT Deposit Reclaimed/);
  assert.match(receiptHtml, /Reclaimed/);

  // A blind box draw receipt shows the price split and what the draws won.
  const drawHtml = renderToStaticMarkup(
    React.createElement(TokenSuiteSegmentCard, { segment: { kind: 'nft-market-receipt-card', data: RECEIPTS[4], rawFence: '' } as any }),
  );
  assert.match(drawHtml, /data-nft-market-action="draw"/);
  assert.match(drawHtml, /Drew 5 · ShaBI UFO/);
  assert.match(drawHtml, /Delivered/);
  assert.match(drawHtml, /Fee Included/);
  assert.match(drawHtml, /data-nft-market-won="2"/);
  assert.match(drawHtml, /UFO 3/);
  assert.match(drawHtml, /src="https:\/\/img\.metaid\.market\/3\.png"/);
  assert.match(drawHtml, /Draw order/);
});

test('Phase 5 cards: collection-items gallery, blindbox-orders, payoutAddress, and metafile:// image URLs', () => {
  const galleryData: NftMarketCollectionItemsCardData = {
    collection: { genesis: GENESIS, name: 'MetaBot Avatar', codeHash: CODE_HASH },
    startIndex: 0,
    count: 12,
    totalSupply: 5000,
    nextStartIndex: 12,
    items: [
      {
        tokenIndex: 1,
        name: 'MetaBot #1',
        imageUrl: `metafile://${'ab'.repeat(32)}i0`,
        owner: { address: SELLER },
        listed: true,
        listing: { outpoint: LISTING_OUTPOINT, kind: 'space', currencySymbol: 'SPACE', price: '1', buyerFee: '0.025', total: '1.025' },
      },
      {
        tokenIndex: 2,
        name: 'MetaBot #2',
        owner: { address: ADDRESS },
        listed: false,
        listing: null,
      },
    ],
  };
  const ordersData: NftBlindboxOrdersCardData = {
    address: ADDRESS,
    botName: 'Seven',
    total: 1,
    orders: [
      {
        orderId: 'bb_order_99',
        boxId: 8,
        boxTitle: 'ShaBI UFO',
        drawCount: 5,
        currencySymbol: 'SPACE',
        total: '5',
        fee: '0.25',
        payTxid: 'aa'.repeat(32),
        deliveryTxid: 'bb'.repeat(32),
        status: 'delivered',
        wonItems: [{ tokenIndex: 3, name: 'UFO 3', imageUrl: IMAGE }],
      },
    ],
  };

  assert.equal(isNftMarketCollectionItemsCardFenceLanguage('nft-market-collection-items-card'), true);
  assert.equal(isNftBlindboxOrdersCardFenceLanguage('nft-blindbox-orders-card'), true);
  assert.equal(isAnyNftMarketSuiteFenceLanguage('nft-market-collection-items-card'), true);
  assert.equal(isAnyNftMarketSuiteFenceLanguage('nft-blindbox-orders-card'), true);
  assert.deepEqual(parseNftMarketCollectionItemsCardFence(JSON.stringify(galleryData)), galleryData);
  assert.deepEqual(parseNftBlindboxOrdersCardFence(JSON.stringify(ordersData)), ordersData);

  const galleryFence = formatNftMarketCollectionItemsCardFence(galleryData);
  const ordersFence = formatNftBlindboxOrdersCardFence(ordersData);
  const segs = splitTokenCardMessageSegments(`${galleryFence}\n\n${ordersFence}`);
  assert.deepEqual(segs.map((s) => s.kind), ['nft-market-collection-items-card', 'nft-blindbox-orders-card']);

  const galleryHtml = renderToStaticMarkup(React.createElement(MarkdownContent, { content: galleryFence }));
  assert.match(galleryHtml, /data-nft-market-card="collection-items"/);
  assert.match(galleryHtml, /https:\/\/man\.metaid\.io\/content\//, 'metafile:// thumbnail resolves to man.metaid.io');
  assert.match(galleryHtml, /Unlisted/);

  const ordersHtml = renderToStaticMarkup(React.createElement(MarkdownContent, { content: ordersFence }));
  assert.match(ordersHtml, /data-nft-market-card="blindbox-orders"/);
  assert.match(ordersHtml, /ShaBI UFO/);
  assert.match(ordersHtml, /Delivered/);

  // Blindbox detail card shows payoutAddress when distinct from creatorAddress
  const payoutAddr = '1PayoutAddressSeparateFromCreator111';
  const detailHtml = renderToStaticMarkup(
    React.createElement(TokenSuiteSegmentCard, {
      segment: {
        kind: 'nft-blindbox-detail-card',
        data: { ...BLINDBOX_DETAIL, box: { ...BLINDBOX_DETAIL.box, payoutAddress: payoutAddr } },
        rawFence: '',
      } as any,
    }),
  );
  assert.match(detailHtml, /1Payou/, 'payout field displays payoutAddress instead of creatorAddress');
});

test('P1-12: wallet card carries metabotId, hides mutation controls on readOnly external addresses, and forwards metabotId to IPC', async () => {
  const { readFileSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { parseNftMarketWalletCardFence, formatNftMarketWalletCardFence } = await import('../src/renderer/components/chat/nftMarketCardSyntax.ts');

  const workerWallet: NftMarketWalletCardData = { ...WALLET, metabotId: 42 };
  const parsedWorker = parseNftMarketWalletCardFence(JSON.stringify(workerWallet));
  assert.equal(parsedWorker?.metabotId, 42, 'parser preserves positive integer metabotId');
  assert.equal(parsedWorker?.readOnly, undefined);

  const externalWallet: NftMarketWalletCardData = { ...WALLET, readOnly: true };
  const parsedExternal = parseNftMarketWalletCardFence(JSON.stringify(externalWallet));
  assert.equal(parsedExternal?.readOnly, true, 'parser preserves readOnly flag for external addresses');
  assert.equal(parsedExternal?.metabotId, undefined);

  // Owned worker wallet renders Cancel / Reprice / Refund actions.
  const ownedHtml = renderToStaticMarkup(
    React.createElement(MarkdownContent, { content: formatNftMarketWalletCardFence(workerWallet) }),
  );
  assert.match(ownedHtml, /My NFT Market/);
  assert.match(ownedHtml, />Cancel</);
  assert.match(ownedHtml, />Refund</);

  // External read-only wallet hides Cancel / Reprice / Refund / Refresh actions.
  const readOnlyHtml = renderToStaticMarkup(
    React.createElement(MarkdownContent, { content: formatNftMarketWalletCardFence(externalWallet) }),
  );
  assert.match(readOnlyHtml, /NFT Market Wallet/);
  assert.doesNotMatch(readOnlyHtml, />Cancel</, 'external address card must not expose Cancel');
  assert.doesNotMatch(readOnlyHtml, />Reprice</, 'external address card must not expose Reprice');
  assert.doesNotMatch(readOnlyHtml, />Refund</, 'external address card must not expose Refund');

  // Static check: NftMarketWalletCard forwards data.metabotId on both IPC calls.
  const here = dirname(fileURLToPath(import.meta.url));
  const walletCardSource = readFileSync(join(here, '../src/renderer/components/chat/NftMarketWalletCard.tsx'), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(
    walletCardSource.includes('...(data.metabotId != null ? { metabotId: data.metabotId } : {})'),
    'NftMarketWalletCard must forward data.metabotId to cancelListing and refundDeposit IPC calls',
  );
});

test('P2-11: NFT market cards never render nested interactive <button> or role="button" elements inside <button>', () => {
  const renderedCards: Array<[string, string]> = [
    ['collections', renderToStaticMarkup(React.createElement(MarkdownContent, { content: formatNftMarketCollectionsCardFence(COLLECTIONS) }))],
    ['listings', renderToStaticMarkup(React.createElement(MarkdownContent, { content: formatNftMarketListingsCardFence(LISTINGS) }))],
    ['item', renderToStaticMarkup(React.createElement(MarkdownContent, { content: formatNftMarketItemCardFence(ITEM) }))],
    ['activity', renderToStaticMarkup(React.createElement(MarkdownContent, { content: formatNftMarketActivityCardFence(ACTIVITY) }))],
    ['wallet', renderToStaticMarkup(React.createElement(MarkdownContent, { content: formatNftMarketWalletCardFence(WALLET) }))],
  ];

  const nestedButtonRe = /<button\b[^>]*>(?:(?!<\/button>).)*<button\b/s;
  const nestedRoleButtonRe = /<button\b[^>]*>(?:(?!<\/button>).)*role="button"/s;

  for (const [name, html] of renderedCards) {
    assert.doesNotMatch(html, nestedButtonRe, `${name} card must not nest <button> inside <button>`);
    assert.doesNotMatch(html, nestedRoleButtonRe, `${name} card must not nest role="button" inside <button>`);
  }

  const listingsHtml = renderedCards.find(([name]) => name === 'listings')![1];
  const walletHtml = renderedCards.find(([name]) => name === 'wallet')![1];
  assert.match(listingsHtml, /<div role="button" tabindex="0"/, 'NftMarketListingsCard rows stay keyboard-accessible');
  assert.match(walletHtml, /<div role="button" tabindex="0"/, 'NftMarketWalletCard owned rows stay keyboard-accessible');
});
