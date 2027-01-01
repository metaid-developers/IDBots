import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  formatOrderbookDepthCardFence,
  formatOrderbookMyOrdersCardFence,
  formatOrderbookPairsCardFence,
  formatOrderbookReceiptCardFence,
  parseOrderbookDepthCardFence,
  parseOrderbookMyOrdersCardFence,
  parseOrderbookPairsCardFence,
  parseOrderbookReceiptCardFence,
  type OrderbookDepthCardData,
  type OrderbookMyOrdersCardData,
  type OrderbookPairsCardData,
  type OrderbookReceiptCardData,
} from '../src/renderer/components/chat/orderbookCardSyntax';
import { splitTokenCardMessageSegments } from '../src/renderer/components/chat/tokenCardSyntax';
import TokenSuiteSegmentCard from '../src/renderer/components/chat/TokenSuiteSegmentCard';
import MarkdownContent from '../src/renderer/components/MarkdownContent';

const PAIRS_SAMPLE: OrderbookPairsCardData = {
  totalPairs: 3,
  fetchedAt: 1_700_000_000_000,
  pairs: [
    {
      pairKey: 'space:57344f46:b1ce7fc9',
      pairLabel: 'SPACE/mBTC',
      baseSymbol: 'SPACE',
      quoteSymbol: 'mBTC',
      lastPrice: '0.0000004',
      bestBid: '0.00000038',
      bestAsk: '0.00000042',
      change24hPct: '+4.20%',
      changeDir: 'up',
      volume24hBase: '12500',
      volume24hQuote: '0.005',
      askCount: 4,
      bidCount: 6,
      isSpaceBase: true,
    },
    {
      pairKey: '57344f46:dfbc332b/57344f46:b1ce7fc9',
      pairLabel: 'METAID/mBTC',
      baseSymbol: 'METAID',
      quoteSymbol: 'mBTC',
      lastPrice: '0.0000012',
      bestBid: '0.0000011',
      bestAsk: '0.0000013',
      change24hPct: '-2.10%',
      changeDir: 'down',
      volume24hBase: '3000',
      volume24hQuote: '0.0036',
      askCount: 2,
      bidCount: 3,
      isTokenPair: true,
    },
  ],
};

const DEPTH_SAMPLE: OrderbookDepthCardData = {
  pairKey: 'space:57344f46:b1ce7fc9',
  pairLabel: 'SPACE/mBTC',
  baseSymbol: 'SPACE',
  quoteSymbol: 'mBTC',
  lastPrice: '0.0000004',
  bestBid: '0.00000038',
  bestAsk: '0.00000042',
  spreadPct: '10.53%',
  change24hPct: '+4.20%',
  changeDir: 'up',
  high24h: '0.00000045',
  low24h: '0.00000036',
  volume24hBase: '12500',
  volume24hQuote: '0.005',
  askCount: 4,
  bidCount: 6,
  asks: [
    { price: '0.00000042', baseAmount: '500', quoteTotal: '0.00021', orderCount: 1, depthPct: 45 },
    { price: '0.00000044', baseAmount: '800', quoteTotal: '0.000352', orderCount: 2, depthPct: 100 },
  ],
  bids: [
    { price: '0.00000038', baseAmount: '600', quoteTotal: '0.000228', orderCount: 1, depthPct: 60 },
  ],
  trades: [
    { txid: 'a'.repeat(64), side: 'buy', price: '0.0000004', baseAmount: '250', quoteAmount: '0.0001', tradeTime: 1_700_000_000, isMempool: true },
  ],
};

const MY_ORDERS_SAMPLE: OrderbookMyOrdersCardData = {
  botName: 'DexBot',
  address: '1BotMvcOrderbookAddr1234567890',
  totalOpenCount: 1,
  totalRefundableCount: 1,
  orders: [
    {
      outpoint: `${'b'.repeat(64)}:0`,
      txid: 'b'.repeat(64),
      vout: 0,
      pairKey: '57344f46:871ce052',
      pairLabel: 'MC/SPACE',
      baseSymbol: 'MC',
      quoteSymbol: 'SPACE',
      side: 'buy',
      contractSide: 'bid',
      price: '0.0095',
      remainBase: '100',
      remainQuote: '0.95',
      status: 'open',
      isMempool: true,
    },
  ],
  refundableFillers: [
    {
      kind: 'bid_filler',
      fillerOutpoint: `${'c'.repeat(64)}:0`,
      tokenSymbol: 'MC',
      humanAmount: '25',
    },
  ],
};

const RECEIPT_PLACE_SAMPLE: OrderbookReceiptCardData = {
  action: 'place',
  pairKey: '57344f46:871ce052',
  pairLabel: 'MC/SPACE',
  baseSymbol: 'MC',
  quoteSymbol: 'SPACE',
  side: 'buy',
  contractType: 'OrderBidV2',
  limitPrice: '0.01',
  avgPrice: '0.01',
  requestedAmount: '100',
  matchedAmount: '40',
  restingAmount: '60',
  totalQuote: '1',
  feeQuote: '0.0008',
  feeSymbol: 'SPACE',
  legsCount: 1,
  txids: ['d'.repeat(64), 'e'.repeat(64)],
  verified: true,
  broadcasted: true,
  address: '1BotMvcOrderbookAddr1234567890',
  botName: 'DexBot',
  note: 'Matched 40 MC immediately and posted 60 MC as a resting limit order.',
};

test('all 4 orderbook card fences round-trip cleanly and reject malformed payloads', () => {
  assert.deepEqual(
    parseOrderbookPairsCardFence(JSON.stringify(PAIRS_SAMPLE))?.pairs.length,
    2,
  );
  assert.equal(parseOrderbookPairsCardFence('{"bad":true}'), null);

  assert.equal(
    parseOrderbookDepthCardFence(JSON.stringify(DEPTH_SAMPLE))?.pairLabel,
    'SPACE/mBTC',
  );
  assert.equal(parseOrderbookDepthCardFence('{"pairKey":""}'), null);

  assert.equal(
    parseOrderbookMyOrdersCardFence(JSON.stringify(MY_ORDERS_SAMPLE))?.refundableFillers.length,
    1,
  );
  assert.equal(parseOrderbookMyOrdersCardFence('{}'), null);

  assert.equal(
    parseOrderbookReceiptCardFence(JSON.stringify(RECEIPT_PLACE_SAMPLE))?.txids.length,
    2,
  );
  assert.equal(parseOrderbookReceiptCardFence('{"action":"unknown","address":"1abc"}'), null);
});

test('splitTokenCardMessageSegments extracts all 4 standalone orderbook cards and handles streaming prefix', () => {
  const markdown = [
    'Live MVC Orderbook overview:',
    formatOrderbookPairsCardFence(PAIRS_SAMPLE),
    formatOrderbookDepthCardFence(DEPTH_SAMPLE),
    formatOrderbookMyOrdersCardFence(MY_ORDERS_SAMPLE),
    formatOrderbookReceiptCardFence(RECEIPT_PLACE_SAMPLE),
  ].join('\n\n');

  const segments = splitTokenCardMessageSegments(markdown);
  assert.deepEqual(
    segments.map((s) => s.kind),
    [
      'markdown',
      'orderbook-pairs-card',
      'orderbook-depth-card',
      'orderbook-my-orders-card',
      'orderbook-receipt-card',
    ],
  );

  // Unclosed trailing card during streaming turns into streaming placeholder
  const streamingSegments = splitTokenCardMessageSegments('Fetching...\n\n```orderbook-depth-card\n{"pairKey":', {
    isStreaming: true,
  });
  assert.deepEqual(
    streamingSegments.map((s) => s.kind),
    ['markdown', 'token-card-streaming'],
  );
});

test('TokenSuiteSegmentCard and MarkdownContent SSR-render all 4 Orderbook DEX cards cleanly', () => {
  const pairsFence = formatOrderbookPairsCardFence(PAIRS_SAMPLE);
  const depthFence = formatOrderbookDepthCardFence(DEPTH_SAMPLE);
  const myOrdersFence = formatOrderbookMyOrdersCardFence(MY_ORDERS_SAMPLE);
  const receiptFence = formatOrderbookReceiptCardFence(RECEIPT_PLACE_SAMPLE);

  const segs = splitTokenCardMessageSegments([pairsFence, depthFence, myOrdersFence, receiptFence].join('\n\n'));
  const htmlSuite = segs
    .map((seg) => (seg.kind === 'markdown' ? '' : renderToStaticMarkup(React.createElement(TokenSuiteSegmentCard, { segment: seg }))))
    .join('\n');

  assert.match(htmlSuite, /data-orderbook-card="pairs"/);
  assert.match(htmlSuite, /SPACE\/mBTC/);
  assert.match(htmlSuite, /SPACE Base/);
  assert.match(htmlSuite, /METAID\/mBTC/);
  assert.match(htmlSuite, /data-orderbook-card="depth"/);
  assert.match(htmlSuite, /10\.53%/);
  assert.match(htmlSuite, /data-orderbook-card="my-orders"/);
  assert.match(htmlSuite, /OP_REFUND/);
  assert.match(htmlSuite, /data-orderbook-card="receipt"/);
  assert.match(htmlSuite, /data-orderbook-action="place"/);
  assert.match(htmlSuite, /On-chain TxID \(2\)|链上交易哈希 \(2\)/);

  // Verify MarkdownContent inline rendering as well (used when fences are inside MarkdownContent directly)
  const htmlMarkdown = renderToStaticMarkup(
    React.createElement(MarkdownContent, { content: `${depthFence}\n\n${receiptFence}` }),
  );
  assert.match(htmlMarkdown, /data-orderbook-card="depth"/);
  assert.match(htmlMarkdown, /data-orderbook-card="receipt"/);

  // Verify cancel and refund receipt actions render cleanly too
  const refundHtml = renderToStaticMarkup(
    React.createElement(TokenSuiteSegmentCard, {
      segment: {
        kind: 'orderbook-receipt-card',
        data: {
          action: 'refund',
          refundedItemsCount: 3,
          refundSummary: '15 MC + 0.001 mBTC',
          txids: ['f'.repeat(64)],
          verified: true,
          broadcasted: true,
          address: '1BotMvcOrderbookAddr1234567890',
        },
        rawFence: '',
      },
    }),
  );
  assert.match(refundHtml, /data-orderbook-action="refund"/);
  assert.match(refundHtml, /15 MC \+ 0\.001 mBTC/);
  assert.match(refundHtml, /View My Orders|查看我的挂单/);

  // Verify non-open order hides Cancel button and >4 refundables show "+N more"
  const closedOrdersHtml = renderToStaticMarkup(
    React.createElement(TokenSuiteSegmentCard, {
      segment: {
        kind: 'orderbook-my-orders-card',
        data: {
          ...MY_ORDERS_SAMPLE,
          orders: [
            { ...MY_ORDERS_SAMPLE.orders[0], status: 'filled' },
          ],
          refundableFillers: Array.from({ length: 6 }, (_, i) => ({
            kind: 'bid_filler' as const,
            fillerOutpoint: `${'c'.repeat(63)}${i}:0`,
            tokenSymbol: 'MC',
            humanAmount: String(i + 1),
          })),
          totalRefundableCount: 6,
        },
        rawFence: '',
      },
    }),
  );
  assert.doesNotMatch(closedOrdersHtml, />Cancel<|>撤单</);
  assert.match(closedOrdersHtml, /\+2 more|另有 2 笔/);

  // Verify K-line data parses cleanly on OrderbookDepthCardData
  const parsedDepthWithKlines = parseOrderbookDepthCardFence(
    JSON.stringify({
      ...DEPTH_SAMPLE,
      klineInterval: '15m',
      klines: [
        { time: 1_700_000_000, open: '0.00000038', high: '0.00000043', low: '0.00000037', close: '0.00000041', volumeBase: '500' },
      ],
    }),
  );
  assert.equal(parsedDepthWithKlines?.klineInterval, '15m');
  assert.equal(parsedDepthWithKlines?.klines?.length, 1);
});

test('P2-12: OrderbookDepthCard only updates klineInterval after a successful direct refresh', async () => {
  const { readFileSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../src/renderer/components/chat/OrderbookDepthCard.tsx'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const pillBlock = source.match(/KLINE_INTERVALS\.map\(\(iv\) => \([\s\S]*?<\/button>/)?.[0] ?? '';
  assert.ok(pillBlock, 'K-line interval pills block must exist');
  assert.ok(pillBlock.includes('disabled={refreshing || !canDirectRefresh}'), 'interval buttons must be disabled when direct refresh is unavailable');
  assert.equal(
    pillBlock.includes('setKlineInterval(iv)'),
    false,
    'clicking an interval pill must not optimistically flip klineInterval before handleRefresh succeeds',
  );
});
