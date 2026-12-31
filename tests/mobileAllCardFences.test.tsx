import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import MarkdownContent from '../src/renderer/components/MarkdownContent';
import TokenSuiteSegmentCard from '../src/renderer/components/chat/TokenSuiteSegmentCard';
import { splitTokenCardMessageSegments } from '../src/renderer/components/chat/tokenCardSyntax';
import {
  formatFtActionCardFence,
  formatFtBridgeCardFence,
  formatFtFillCardFence,
  formatFtMyOrdersCardFence,
  formatFtOrderBookCardFence,
  formatFtOrderCardFence,
  formatFtPortfolioCardFence,
  formatFtQuoteCardFence,
  formatFtTradesCardFence,
  formatMrc20MarketListCardFence,
} from '../src/renderer/components/chat/ftCardSyntax';
import { serializeTokenCardFence } from '../src/renderer/components/chat/tokenCardSyntax';
import { serializeEscrowCardFence } from '../src/renderer/components/chat/escrowCardSyntax';
import {
  formatAssetBridgeAssetsCardFence,
  formatAssetBridgeCardFence,
  formatAssetBridgeHistoryCardFence,
  formatAssetBridgeNoticeFence,
} from '../src/renderer/components/chat/assetBridgeCardSyntax';
import {
  formatOrderbookDepthCardFence,
  formatOrderbookMyOrdersCardFence,
  formatOrderbookPairsCardFence,
  formatOrderbookQuoteCardFence,
  formatOrderbookReceiptCardFence,
} from '../src/renderer/components/chat/orderbookCardSyntax';
import {
  formatMarketTriggerCardFence,
  formatMarketTriggersCardFence,
} from '../src/renderer/components/chat/marketTriggerCardSyntax';
import {
  formatNftBlindboxDetailCardFence,
  formatNftBlindboxListCardFence,
  formatNftBlindboxOrdersCardFence,
  formatNftMarketActivityCardFence,
  formatNftMarketCollectionItemsCardFence,
  formatNftMarketCollectionsCardFence,
  formatNftMarketItemCardFence,
  formatNftMarketListingsCardFence,
  formatNftMarketReceiptCardFence,
  formatNftMarketWalletCardFence,
} from '../src/renderer/components/chat/nftMarketCardSyntax';
import { OrderbookApprovalCardView } from '../src/renderer/components/cowork/OrderbookApprovalCardView';
import { formatPaybuzzCardFence } from '../src/renderer/utils/paybuzzCardSyntax';
import {
  buildNftActionCardFence,
  buildNftCardFence,
  buildNftCollectionCardFence,
  buildNftFillCardFence,
  buildNftListingCardFence,
  buildNftMyListingsCardFence,
  buildNftNegotiateCardFence,
  buildNftPortfolioCardFence,
  buildNftSwapCardFence,
} from '../src/main/libs/nftCardMarkdown';
import { splitMediaCardSegments } from '../src/mobile/app/chat/mediaCardSegments';
import { MobileMediaCard } from '../src/mobile/app/components/media/MobileMediaCard';

const PIN = `${'a1'.repeat(32)}i0`;
const PIN2 = `${'b2'.repeat(32)}i0`;
const COLLECTION = `${'c3'.repeat(32)}i0`;
const INTENT = `${'d4'.repeat(32)}i0`;
const TX = 'e5'.repeat(32);
const MRC20 = `mrc20:${'4f'.repeat(32)}i0`;
const MVCFT = `mvc-ft:${'ab'.repeat(20)}:${'cd'.repeat(20)}`;
const ADDR = '1SyntheticAddress000000000000000';

function fence(tag: string, payload: unknown): string {
  return `\`\`\`${tag}\n${JSON.stringify(payload)}\n\`\`\``;
}

const suiteFixtures: Array<{ kind: string; fence: string; marker: RegExp }> = [
  {
    kind: 'token-card',
    fence: serializeTokenCardFence({
      mode: 'simple', symbol: 'METAID', chain: 'btc', standard: 'idcoin', assetKey: MRC20,
      caVerified: true, priceMain: '1,389', priceUnit: 'sat', botBalanceText: '0 METAID',
    }),
    marker: /data-token-card=/,
  },
  {
    kind: 'nft-card',
    fence: buildNftCardFence({ format: 'mrc721', pinId: PIN, collectionId: COLLECTION, name: 'Synthetic #1', series: 'Synthetic', number: 1 }),
    marker: /data-nft-card="true"/,
  },
  {
    kind: 'nft-collection-card',
    fence: buildNftCollectionCardFence({ collectionId: COLLECTION, collectionName: 'synthetic', name: 'Synthetic', totalSupply: 10, minted: 2, listedCount: 1, previewItems: [{ pinId: PIN, name: 'Synthetic #1', number: 1 }] }),
    marker: /data-nft-collection-card|data-nft-card="true"/,
  },
  {
    kind: 'ft-quote-card',
    fence: formatFtQuoteCardFence({ assetKey: MRC20, symbol: 'METAID', caVerified: true, quotes: [{ rail: 'btc-psbt', label: 'BTC market', floorUnit: '1,389 sat', depthDisplay: '500', recommended: true }] }),
    marker: /data-ft-card="quote"/,
  },
  {
    kind: 'ft-orderbook-card',
    fence: formatFtOrderBookCardFence({ assetKey: MRC20, symbol: 'METAID', chain: 'btc', standard: 'idcoin', rail: 'btc-psbt', caVerified: true, totalOrdersCount: 1, pageSize: 6, totalCurrencyUnit: 'BTC', orders: [{ rank: 1, orderId: 'ord_syn_1', rail: 'btc-psbt', amountDisplay: '100', unitPricePrimary: '1,389 sat', totalPriceLabel: '0.001389 BTC' }] }),
    marker: /data-ft-card="orderbook"/,
  },
  {
    kind: 'escrow-card',
    fence: serializeEscrowCardFence({ orderId: 'esc-syn-1', title: 'Synthetic item', kind: 'mrc721', amountCents: 100, state: 'ITEM_ESCROWED', stateEnteredAt: Date.now(), timerHours: 24, next: { actor: 'buyer', text: 'pay' }, parties: { seller: 'seller', buyer: 'buyer', agent: 'agent' }, custodyProof: PIN, disputeOpen: false }),
    marker: /data-escrow-card="true"/,
  },
  {
    kind: 'ft-my-orders-card',
    fence: formatFtMyOrdersCardFence({ botName: 'Twin', metabotId: 1, totalOrdersCount: 1, orders: [{ id: 'ord_syn_1', assetKey: MRC20, symbol: 'METAID', rail: 'btc-psbt', unitPriceLabel: '1,389 sat', lotSummaryText: '100 × 1', filledLots: 0, totalLots: 1 }] }),
    marker: /data-ft-card="my-orders"/,
  },
  {
    kind: 'ft-portfolio-card',
    fence: formatFtPortfolioCardFence({ botName: 'Twin', metabotId: 1, btcHoldings: [{ assetKey: MRC20, symbol: 'METAID', chain: 'btc', standard: 'idcoin', caVerified: true, totalDisplay: '10' }], mvcHoldings: [] }),
    marker: /data-ft-card="portfolio"/,
  },
  {
    kind: 'nft-swap-card',
    fence: buildNftSwapCardFence({ requestId: 'swap-syn-1', status: 'completed', collectionSlug: 'synthetic', collectionName: 'Synthetic', targetCollectionPinId: COLLECTION, stationGlobalMetaId: 'idq1syntheticstation000000000000000', stationName: 'Station', totalCount: 1, completedCount: 1, items: [{ tokenIndex: '1', name: 'Synthetic #1', status: 'completed', depositTxId: TX, newItemPinId: PIN }] }),
    marker: /data-nft-swap-card|data-nft-card="true"/,
  },
  {
    kind: 'nft-portfolio-card',
    fence: buildNftPortfolioCardFence({ ownerName: 'Twin', ownerAddress: ADDR, isThirdParty: false, totalCount: 1, mrc721Count: 1, legacyCount: 0, mrc721Collections: [{ collectionId: COLLECTION, name: 'Synthetic', collectionName: 'synthetic', count: 1 }], previewItems: [{ format: 'mrc721', pinId: PIN, name: 'Synthetic #1', number: 1 }], legacySeries: [] }),
    marker: /data-nft-portfolio-card|data-nft-card="true"/,
  },
  {
    kind: 'nft-negotiate-card',
    fence: buildNftNegotiateCardFence({ kind: 'quote_accepted', pinId: PIN, name: 'Synthetic #1', series: 'Synthetic', originalPriceMeMilli: 2000, agreedPriceMeMilli: 1000, quoteExpiresAt: Math.floor(Date.now() / 1000) + 600, sellerName: 'Seller', buyerName: 'Buyer', inquiryId: 'inq-syn-1' }),
    marker: /data-nft-negotiate-card|data-nft-card="true"/,
  },
  {
    kind: 'nft-my-listings-card',
    fence: buildNftMyListingsCardFence({ metabotId: 1, sellerName: 'Twin', items: [{ format: 'mrc721', pinId: PIN, name: 'Synthetic #1', series: 'Synthetic', rail: 'multi-intent', intentPinId: INTENT, priceMeMilli: 1000 }] }),
    marker: /data-nft-my-listings-card|data-nft-card="true"/,
  },
  {
    kind: 'nft-listing-card',
    fence: buildNftListingCardFence({ status: 'active', rail: 'multi-intent', format: 'mrc721', pinId: PIN, name: 'Synthetic #1', series: 'Synthetic', intentPinId: INTENT, priceMeMilli: 1000 }),
    marker: /data-nft-listing-card|data-nft-card="true"/,
  },
  {
    kind: 'nft-fill-card',
    fence: buildNftFillCardFence({ side: 'bought', rail: 'me', format: 'mrc721', pinId: PIN, name: 'Synthetic #1', series: 'Synthetic', txId: TX, counterpartyName: 'Seller' }),
    marker: /data-nft-fill-card|data-nft-card="true"/,
  },
  {
    kind: 'nft-action-card',
    fence: buildNftActionCardFence({ kind: 'avatar', format: 'mrc721', pinId: PIN, name: 'Synthetic #1', series: 'Synthetic', senderLabel: 'Twin', avatarPath: '/info/nftAvatar' }),
    marker: /data-nft-action-card|data-nft-card="true"/,
  },
  {
    kind: 'ft-order-card',
    fence: formatFtOrderCardFence({ batchGroupId: 'batch_syn_1', assetKey: MRC20, symbol: 'METAID', caVerified: true, rail: 'btc-psbt', lotAmountDisplay: '100', totalLots: 1, filledLots: 0, unitPriceLabel: '1,389 sat', autoFulfill: true, orderRefs: ['ord_syn_1'] }),
    marker: /data-ft-card="order"/,
  },
  {
    kind: 'ft-fill-card',
    fence: formatFtFillCardFence({ side: 'buy', assetKey: MRC20, symbol: 'METAID', totalTokenDisplay: '100', filledOrderCount: 1, totalPaidLabel: '0.001389 BTC', txids: [TX], nextActions: [] }),
    marker: /data-ft-card="fill"/,
  },
  {
    kind: 'ft-action-card',
    fence: formatFtActionCardFence({ action: 'transfer', symbol: 'METAID', chain: 'btc', standard: 'idcoin', assetKey: MRC20, amountDisplay: '10', receiverAddress: ADDR, txid: TX }),
    marker: /data-ft-card="action"/,
  },
  {
    kind: 'asset-bridge-card',
    fence: formatAssetBridgeCardFence({ v: 1, jobId: 'ab_123e4567-e89b-42d3-a456-426614174000', scenario: 'mrc20_mint', symbol: 'METAID', targetSymbol: 'METAID', amountDisplay: '1,000', state: 'quote' }),
    marker: /data-asset-bridge-card="true"/,
  },
  {
    kind: 'asset-bridge-notice',
    fence: formatAssetBridgeNoticeFence({ v: 1, jobId: 'ab_123e4567-e89b-42d3-a456-426614174000', status: 'completed', scenario: 'btc_redeem', symbol: 'mBTC', targetSymbol: 'BTC', amountDisplay: '0.01', targetChain: 'btc', durationSec: 180, targetTxid: TX }),
    marker: /data-asset-bridge-notice="true"/,
  },
  {
    kind: 'asset-bridge-assets-card',
    fence: formatAssetBridgeAssetsCardFence({
      net: 'livenet',
      feeBtc: 3,
      feeMvc: 1,
      amountLimitMinimum: '1000',
      amountLimitMaximum: '5000000',
      assets: [{
        network: 'BTC',
        originSymbol: 'BTC',
        originTokenId: 'BTC',
        targetSymbol: 'mBTC',
        targetTokenGenesis: 'b1ce7fc93d7c291b8ac489057d7bfbd126ed2480',
        decimals: 8,
        isEnableMint: true,
        isEnableRedeem: true,
      }],
    }),
    marker: /data-asset-bridge-card="assets"/,
  },
  {
    kind: 'asset-bridge-history-card',
    fence: formatAssetBridgeHistoryCardFence({
      metabotId: 1,
      total: 1,
      jobs: [{
        jobId: 'ab_123e4567-e89b-42d3-a456-426614174000',
        scenario: 'btc_redeem',
        sourceChain: 'mvc',
        targetChain: 'btc',
        symbol: 'mBTC',
        targetSymbol: 'BTC',
        amountDisplay: '0.01',
        state: 'completed',
        updatedAt: Date.now(),
      }],
    }),
    marker: /data-asset-bridge-card="history"/,
  },
  {
    kind: 'orderbook-pairs-card',
    fence: formatOrderbookPairsCardFence({
      fetchedAt: Date.now(),
      totalPairs: 1,
      pairs: [{
        pairKey: 'f3bf58064d4a814149df16fea71d3f69c30460ee:871ce05289f5dc9f701bd3d4008c487a6d3e5008',
        pairLabel: 'MC/SPACE', baseSymbol: 'MC', quoteSymbol: 'SPACE',
        lastPrice: '0.021', bestBid: '0.02', bestAsk: '0.022',
        change24hPct: '+1.20%', changeDir: 'up', volume24hBase: '100', volume24hQuote: '2.1',
        askCount: 1, bidCount: 1,
      }],
    }),
    marker: /data-orderbook-card="pairs"/,
  },
  {
    kind: 'orderbook-depth-card',
    fence: formatOrderbookDepthCardFence({
      pairKey: 'f3bf58064d4a814149df16fea71d3f69c30460ee:871ce05289f5dc9f701bd3d4008c487a6d3e5008',
      pairLabel: 'MC/SPACE', baseSymbol: 'MC', quoteSymbol: 'SPACE',
      lastPrice: '0.021', bestBid: '0.020', bestAsk: '0.022', spreadPct: '9.52%',
      change24hPct: '+1.20%', changeDir: 'up', askCount: 1, bidCount: 1, updatedAt: Date.now(),
      asks: [{ price: '0.022', baseAmount: '100', quoteTotal: '2.2', orderCount: 1, depthPct: 100 }],
      bids: [{ price: '0.020', baseAmount: '150', quoteTotal: '3.0', orderCount: 1, depthPct: 100 }],
      trades: [],
    }),
    marker: /data-orderbook-card="depth"/,
  },
  {
    kind: 'orderbook-quote-card',
    fence: formatOrderbookQuoteCardFence({
      pairLabel: 'MC/SPACE', side: 'buy', baseSymbol: 'MC', quoteSymbol: 'SPACE',
      requestedAmount: '10', filledBase: '10', unfilledBase: '0',
      avgPrice: '0.022', totalQuote: '0.22', feeQuote: '0.001', feeSymbol: 'SPACE',
      legsCount: 1, fetchedAt: Date.now(),
    }),
    marker: /data-orderbook-card="quote"/,
  },
  {
    kind: 'orderbook-my-orders-card',
    fence: formatOrderbookMyOrdersCardFence({
      address: ADDR, totalOpenCount: 1, totalRefundableCount: 0,
      orders: [{
        outpoint: `${TX}:0`, txid: TX, vout: 0, pairKey: 'k', pairLabel: 'MC/SPACE',
        side: 'buy', contractSide: 'bid', baseSymbol: 'MC', quoteSymbol: 'SPACE',
        price: '0.02', remainBase: '50', remainQuote: '1.0', status: 'open',
      }],
      refundableFillers: [],
    }),
    marker: /data-orderbook-card="my-orders"/,
  },
  {
    kind: 'orderbook-receipt-card',
    fence: formatOrderbookReceiptCardFence({
      action: 'take', side: 'buy', pairLabel: 'MC/SPACE', baseSymbol: 'MC', quoteSymbol: 'SPACE',
      requestedAmount: '10', matchedAmount: '10', avgPrice: '0.022', totalQuote: '0.22',
      txids: [TX], verified: true, broadcasted: true, address: ADDR,
    }),
    marker: /data-orderbook-card="receipt"/,
  },
  {
    kind: 'market-trigger-card',
    fence: formatMarketTriggerCardFence({
      trigger: {
        id: 'trg_syn_1',
        metabotId: 1,
        pairKey: 'space:57344f46:b1ce7fc9',
        pairLabel: 'SPACE/mBTC',
        baseSymbol: 'SPACE',
        quoteSymbol: 'mBTC',
        mode: 'orderbook_take',
        side: 'buy',
        metric: 'last',
        direction: 'lte',
        targetPrice: '0.00000038',
        amount: '500',
        maxSlippageBps: 300,
        status: 'active',
        expiresAt: Date.now() + 3600_000,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    }),
    marker: /data-market-trigger-card="single"/,
  },
  {
    kind: 'market-triggers-card',
    fence: formatMarketTriggersCardFence({
      metabotId: 1,
      activeCount: 1,
      totalCount: 1,
      triggers: [{
        id: 'trg_syn_1',
        metabotId: 1,
        pairKey: 'space:57344f46:b1ce7fc9',
        pairLabel: 'SPACE/mBTC',
        baseSymbol: 'SPACE',
        quoteSymbol: 'mBTC',
        mode: 'alert',
        metric: 'last',
        direction: 'gte',
        targetPrice: '0.0000005',
        status: 'active',
        expiresAt: Date.now() + 3600_000,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }],
    }),
    marker: /data-market-trigger-card="list"/,
  },
  {
    kind: 'nft-market-collections-card',
    fence: formatNftMarketCollectionsCardFence({
      totalCollections: 1,
      collections: [{
        genesis: '6aca98fc4cff5ca8890bac9335b56960ec80ae75',
        codeHash: '6d21e1b3cfe22730b567489c003e96e22a23388b',
        name: 'MetaBot Avatar', listedCount: 16, supply: 9560, sales24h: 2,
        floors: [{ key: 'SPACE', symbol: 'SPACE', amount: '100' }],
        volume24h: [], allowedCurrencies: ['SPACE'],
      }],
    }),
    marker: /data-nft-market-card="collections"/,
  },
  {
    kind: 'nft-market-listings-card',
    fence: formatNftMarketListingsCardFence({
      collection: { genesis: '6aca98fc4cff5ca8890bac9335b56960ec80ae75', name: 'MetaBot Avatar', codeHash: '6d21e1b3cfe22730b567489c003e96e22a23388b' },
      total: 1,
      listings: [{
        outpoint: `${TX}:0`, txid: TX, vout: 0, tokenIndex: 4541, kind: 'ft', seller: ADDR,
        name: 'MetaBot Avatar #4541', currencySymbol: 'METAID',
        price: '50', buyerFee: '1.25', total: '51.25', confirmed: true, locked: false,
      }],
    }),
    marker: /data-nft-market-card="listings"/,
  },
  {
    kind: 'nft-market-collection-items-card',
    fence: formatNftMarketCollectionItemsCardFence({
      collection: { genesis: '6aca98fc4cff5ca8890bac9335b56960ec80ae75', name: 'MetaBot Avatar', codeHash: '6d21e1b3cfe22730b567489c003e96e22a23388b' },
      startIndex: 0,
      count: 12,
      totalSupply: 9560,
      nextStartIndex: 12,
      items: [{
        tokenIndex: 1,
        name: 'MetaBot Avatar #1',
        owner: { address: ADDR },
        listed: false,
        listing: null,
      }],
    }),
    marker: /data-nft-market-card="collection-items"/,
  },
  {
    kind: 'nft-market-item-card',
    fence: formatNftMarketItemCardFence({
      collection: { genesis: '6aca98fc4cff5ca8890bac9335b56960ec80ae75', name: 'MetaBot Avatar', codeHash: '6d21e1b3cfe22730b567489c003e96e22a23388b' },
      tokenIndex: 4541, name: 'MetaBot Avatar #4541', owner: { address: ADDR },
      listing: {
        outpoint: `${TX}:0`, seller: ADDR, kind: 'ft', currencySymbol: 'METAID',
        price: '50', buyerFee: '1.25', total: '51.25', confirmed: true, locked: false,
      },
      trades: [],
    }),
    marker: /data-nft-market-card="item"/,
  },
  {
    kind: 'nft-market-activity-card',
    fence: formatNftMarketActivityCardFence({
      total: 1,
      activity: [{
        kind: 'sale', collectionGenesis: '6aca98fc4cff5ca8890bac9335b56960ec80ae75',
        collectionName: 'MetaBot Avatar', tokenIndex: 4541, nftName: 'MetaBot Avatar #4541',
        currencySymbol: 'METAID', price: '50', fee: '1.25', seller: ADDR, buyer: ADDR, txid: TX,
      }],
    }),
    marker: /data-nft-market-card="activity"/,
  },
  {
    kind: 'nft-market-wallet-card',
    fence: formatNftMarketWalletCardFence({
      address: ADDR, refundableCount: 0,
      owned: [{ genesis: '6aca98fc4cff5ca8890bac9335b56960ec80ae75', codeHash: '6d21e1b3cfe22730b567489c003e96e22a23388b', tokenIndex: 1, name: 'MetaBot Avatar #1', collectionName: 'MetaBot Avatar' }],
      listings: [],
      deposits: [],
    }),
    marker: /data-nft-market-card="wallet"/,
  },
  {
    kind: 'nft-market-receipt-card',
    fence: formatNftMarketReceiptCardFence({
      action: 'buy', address: ADDR, collectionGenesis: '6aca98fc4cff5ca8890bac9335b56960ec80ae75',
      collectionName: 'MetaBot Avatar', tokenIndex: 4541,
      nftName: 'MetaBot Avatar #4541', total: '51.25', currencySymbol: 'METAID', txids: [TX],
    }),
    marker: /data-nft-market-card="receipt"/,
  },
  {
    kind: 'nft-blindbox-list-card',
    fence: formatNftBlindboxListCardFence({
      totalBoxes: 1,
      boxes: [{
        id: 1, title: 'Demo Box', collectionName: 'Demo', unitPrice: '10',
        currencySymbol: 'MC', saleFeeBps: 250, totalSupply: 100, soldCount: 5,
        availableCount: 95, multiDraw: true, open: true, salePhase: 'live',
      }],
    }),
    marker: /data-nft-market-card="blindbox-list"/,
  },
  {
    kind: 'nft-blindbox-detail-card',
    fence: formatNftBlindboxDetailCardFence({
      box: {
        id: 1, title: 'Demo Box', collectionName: 'Demo', unitPrice: '10',
        currencySymbol: 'MC', saleFeeBps: 250, totalSupply: 100, soldCount: 5,
        availableCount: 95, multiDraw: true, open: true, salePhase: 'live',
        creatorAddress: ADDR, maxPerWallet: 10, assetStandard: 'mcp01-v3',
      },
      prices: [{ draws: 1, total: '10' }],
      activity: [],
    }),
    marker: /data-nft-market-card="blindbox-detail"/,
  },
  {
    kind: 'nft-blindbox-orders-card',
    fence: formatNftBlindboxOrdersCardFence({
      address: ADDR,
      botName: 'Twin',
      total: 1,
      orders: [{
        orderId: 'bb_syn_1',
        boxId: 1,
        boxTitle: 'Demo Box',
        drawCount: 1,
        currencySymbol: 'MC',
        total: '10',
        fee: '0.25',
        status: 'delivered',
        wonItems: [{ tokenIndex: 1, name: 'Demo #1' }],
      }],
    }),
    marker: /data-nft-market-card="blindbox-orders"/,
  },
  {
    kind: 'ft-bridge-card',
    fence: formatFtBridgeCardFence({ symbol: 'METAID', assetKey: MVCFT, direction: 'mvc-to-btc', status: 'bridging', sendAmountDisplay: '10', receiveAmountDisplay: '10', stepCurrent: 1, txid: TX }),
    marker: /data-ft-card="bridge"/,
  },
  {
    kind: 'mrc20-market-list-card',
    fence: formatMrc20MarketListCardFence({
      category: 'idcoin',
      total: 1,
      items: [{ mrc20Id: `${'4f'.repeat(32)}i0`, tick: 'METAID', kind: 'idcoin', priceSats: '1,389 sat', change24h: '+5.20%', holders: 4128, mintable: true }],
    }),
    marker: /data-ft-card="mrc20-market-list"/,
  },
  {
    kind: 'ft-trades-card',
    fence: formatFtTradesCardFence({
      symbol: 'METAID',
      assetKey: MRC20,
      scope: 'market',
      rail: 'btc-psbt',
      total: 1,
      trades: [{ txid: TX, side: 'buy', amountDisplay: '100', unitPriceLabel: '1,389 sat', totalPriceLabel: '0.001389 BTC', timestamp: 1735689600 }],
    }),
    marker: /data-ft-card="trades"/,
  },
];

test('mobile token-suite path renders every suite fence as a card, never markdown code', () => {
  for (const item of suiteFixtures) {
    const segments = splitTokenCardMessageSegments(`before\n\n${item.fence}\n\nafter`);
    const card = segments.find((segment) => segment.kind !== 'markdown');
    assert.equal(card?.kind, item.kind, `${item.kind} must split out of the mobile assistant message`);
    assert.ok(card && card.kind !== 'markdown');
    const html = renderToStaticMarkup(React.createElement(TokenSuiteSegmentCard, { segment: card }));
    assert.match(html, item.marker, `${item.kind} must render its card markup`);
    assert.doesNotMatch(html, /language-/, `${item.kind} must not degrade to a code block`);
  }
});

test('mobile markdown renderer covers payment, PayBuzz, and mobile page fences', (t) => {
  const previousWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { idbotsMobile: { isMobile: true } };
  t.after(() => {
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = previousWindow;
  });

  const cases = [
    {
      name: 'pay-card',
      content: fence('pay-card', { orderId: 'SYN-1', amountCents: 100, currency: 'CNY', payee: { alipayPid: '2088000000000001' } }),
      marker: /data-pay-card|data-payment-card/,
    },
    {
      name: 'paybuzz-card',
      content: formatPaybuzzCardFence({ paybuzzPinId: PIN, title: 'Synthetic report', preview: 'Preview', wordCount: 100, authorMetaId: 'idq1syntheticauthor000000000000000', authorName: 'Author', unlockRules: { tokenPrices: [{ assetKey: MRC20, chain: 'btc', symbol: 'METAID', decimals: 8, amountBase: '1000000000', amountDisplay: '10', receiveAddress: ADDR }], vipMrc721Collections: [] } }),
      marker: /data-paybuzz-card="true"/,
    },
    {
      name: 'mobile-page-card',
      content: fence('mobile-page-card', { url: '/pages/eyJwIjoiL3N5biJ9.c2ln/', title: 'Synthetic page', description: 'Hosted page', expiresAt: Date.now() + 60_000 }),
      marker: /data-mobile-page-card/,
    },
  ];
  for (const item of cases) {
    const html = renderToStaticMarkup(React.createElement(MarkdownContent, { content: item.content, chatExperienceMode: 'assistant', compact: true }));
    assert.match(html, item.marker, `${item.name} must render its card markup`);
    assert.doesNotMatch(html, new RegExp(`language-${item.name}`), `${item.name} must not remain a code block`);
  }
});

test('mobile media fence uses the real mobile media card renderer', () => {
  const content = fence('mobile-media-card', { v: 1, title: 'Synthetic media', items: [{ kind: 'image', path: '/data/workspace/media/synthetic.jpg', name: 'synthetic.jpg', mime: 'image/jpeg', width: 10, height: 10 }] });
  const segments = splitMediaCardSegments(content);
  const media = segments.find((segment) => segment.kind === 'media');
  assert.ok(media && media.kind === 'media');
  const html = renderToStaticMarkup(React.createElement(MobileMediaCard, { data: media.data }));
  assert.match(html, /data-mobile-media-card="true"/);
  assert.doesNotMatch(html, /language-mobile-media-card/);
});


test('streaming partial ft-orderbook fences never expose partial JSON as markdown', () => {
  for (const partial of [
    'Intro\n\n```ft-orderbook-car\n{"assetKey":"mrc20:',
    'Intro\n\n```ft-orderbook-card\n{"assetKey":"mrc20:',
  ]) {
    const segments = splitTokenCardMessageSegments(partial, { isStreaming: true });
    assert.equal(segments.at(-1)?.kind, 'token-card-streaming');
    assert.equal(segments.some((segment) => segment.kind === 'markdown' && segment.content.includes('{"assetKey"')), false);
  }
});

test('production ft-orderbook sample shape parses with the producer icon field', () => {
  const productionShaped = fence('ft-orderbook-card', {
    assetKey: MRC20,
    symbol: 'METAID',
    chain: 'btc',
    standard: 'idcoin',
    rail: 'btc-psbt',
    caVerified: true,
    iconUrl: `metafile://${PIN}`,
    totalOrdersCount: 1,
    orders: [{ rank: 1, orderId: 'ord_syn_1', amountDisplay: '100', unitPricePrimary: '1,389 sat', totalPriceLabel: '0.001389 BTC' }],
  });
  const card = splitTokenCardMessageSegments(productionShaped).find((segment) => segment.kind !== 'markdown');
  assert.equal(card?.kind, 'ft-orderbook-card');
  assert.ok(card && card.kind !== 'markdown');
  assert.equal(card.data.icon, `metafile://${PIN}`);
});


test('a malformed structured card fence degrades to an honest mobile card notice, not raw code', (t) => {
  const previousWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { idbotsMobile: { isMobile: true } };
  t.after(() => {
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = previousWindow;
  });
  const html = renderToStaticMarkup(React.createElement(MarkdownContent, {
    content: '```ft-orderbook-card\n{not-valid-json}\n```',
    chatExperienceMode: 'assistant',
    compact: true,
  }));
  assert.match(html, /data-mobile-card-unavailable="true"/);
  assert.match(html, /data-mobile-card-fence="ft-orderbook-card"/);
  assert.doesNotMatch(html, /language-ft-orderbook-card/);
});

test('OrderbookApprovalCardView renders on mobile without Redux Provider', () => {
  const html = renderToStaticMarkup(
    React.createElement(OrderbookApprovalCardView, {
      permission: {
        requestId: 'mob-ob-1',
        sessionId: 'sess-mob',
        toolName: 'AskUserQuestion',
        expiresAt: Date.now() + 60_000,
        timeoutDefault: 'deny',
        toolInput: {
          questions: [{ question: 'Buy 10 MC on MC/SPACE?', options: [{ label: 'Allow this operation' }, { label: 'Deny this operation' }] }],
          context: {
            requestedToolName: 'orderbook_take',
            requestedToolInput: {
              side: 'buy', pair: 'MC/SPACE', requestedAmount: '10 MC', estimatedFill: '10 MC',
              approvedAmount: '10 MC', avgPrice: '0.022 SPACE/MC', totalQuote: '0.22 SPACE',
              maxTotalQuote: '0.2266 SPACE', priceGuard: 'slippage ±3%',
            },
          },
          answers: {},
        },
      },
      onRespond: async () => true,
    }),
  );
  assert.match(html, /data-orderbook-approval="mob-ob-1"/);
  assert.match(html, /MC\/SPACE/);
});
