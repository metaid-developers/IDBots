import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import OrderbookDepthCard from '../src/renderer/components/chat/OrderbookDepthCard';
import OrderbookPairsCard from '../src/renderer/components/chat/OrderbookPairsCard';
import type { OrderbookDepthCardData } from '../src/renderer/components/chat/orderbookCardSyntax';
import {
  buildOrderbookQuoteDraft,
  dispatchOrderbookDraft,
  orderbookSnapshotLabel,
} from '../src/renderer/components/chat/orderbookDraft';
import { dispatchSuiteComposerDraft } from '../src/renderer/components/chat/tokenSuiteUi';
import { composerPrefillConflict } from '../src/renderer/components/cowork/coworkComposerPrefill';

const depth: OrderbookDepthCardData = {
  pairKey: 'space:57344f46:b1ce7fc9',
  pairLabel: 'SPACE/mBTC', baseSymbol: 'SPACE', quoteSymbol: 'mBTC',
  lastPrice: '0.00000041', bestAsk: '0.00000042', bestBid: '0.00000038',
  changeDir: 'flat', change24hPct: '0%', spreadPct: '9.52%',
  askCount: 2, bidCount: 0, updatedAt: 1_700_000_000,
  asks: [{ price: '0.00000042', baseAmount: '8500', quoteTotal: '0.00357', orderCount: 2, depthPct: 100 }],
  bids: [], trades: [],
};

test('the buy and sell buttons request a fresh quote with a blank base quantity, even on an empty book', () => {
  for (const pair of [depth, { ...depth, asks: [], askCount: 0, bestAsk: '—', bestBid: '—' }]) {
    for (const side of ['buy', 'sell'] as const) {
      const en = buildOrderbookQuoteDraft(pair, side, undefined, 'en');
      assert.match(en, /Refresh .*SPACE\/mBTC.*fees/);
      assert.ok(en.includes(side === 'buy' ? 'buying SPACE' : 'selling SPACE'));
      assert.match(en, /Do not place an order\. Quantity \(SPACE\) $/);
      const zh = buildOrderbookQuoteDraft(pair, side, undefined, 'zh');
      assert.match(zh, /刷新.*SPACE\/mBTC.*费用。只询价，不下单。数量（SPACE）$/);
      assert.ok(zh.includes(side === 'buy' ? '买入 SPACE' : '卖出 SPACE'));
      assert.doesNotMatch(en + zh, /[0-9]|—/);
    }
  }
});

test('a price level contributes only a reference in quote per base, never the aggregated quantity', () => {
  const level = depth.asks[0];
  const buy = buildOrderbookQuoteDraft(depth, 'buy', level.price, 'zh');
  assert.ok(buy.includes('快照参考价 0.00000042 mBTC/SPACE'));
  assert.match(buy, /只询价，不下单。数量（SPACE）$/);
  assert.ok(!buy.includes(level.baseAmount) && !buy.includes(level.quoteTotal));
  const sell = buildOrderbookQuoteDraft(depth, 'sell', depth.bestBid, 'en');
  assert.ok(sell.includes('Snapshot price 0.00000038 mBTC/SPACE'));
  assert.match(sell, /selling SPACE.*Do not place an order\. Quantity \(SPACE\) $/);
  for (const price of ['—', '0.0000', 'invalid']) {
    assert.equal(buildOrderbookQuoteDraft(depth, 'buy', price), buildOrderbookQuoteDraft(depth, 'buy'));
  }
});

test('both cards date the snapshot and distinguish a draft from a live action', () => {
  const timestamp = 1_700_000_000_000;
  const label = orderbookSnapshotLabel(timestamp);
  assert.equal(label, orderbookSnapshotLabel(timestamp / 1000));
  assert.match(label, /2023-11-\d{2} \d{2}:\d{2}:\d{2}/);
  assert.match(orderbookSnapshotLabel(undefined, 'en'), /time unknown/);
  assert.match(orderbookSnapshotLabel(0, 'zh'), /时间未知/);
  const book = renderToStaticMarkup(<OrderbookDepthCard data={depth} />);
  const pairs = renderToStaticMarkup(<OrderbookPairsCard data={{ pairs: [], totalPairs: 0, fetchedAt: timestamp }} />);
  for (const html of [book, pairs]) {
    assert.ok(html.includes(label));
    assert.match(html, /draft a message|只填入草稿/);
  }
  assert.match(book, /Buy quote|买入询价/);
  assert.match(book, /Sell quote|卖出询价/);
});

test('only orderbook actions opt in to empty-only prefill and emit a single focus event', () => {
  const events: Array<[string, unknown]> = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { dispatchEvent: (event: CustomEvent) => events.push([event.type, event.detail]) },
  });
  try {
    dispatchOrderbookDraft('quote');
    dispatchSuiteComposerDraft('ordinary');
    assert.deepEqual(events, [
      ['cowork:focus-input', { text: 'quote', onlyIfEmpty: true }],
      ['cowork:focus-input', { text: 'ordinary' }],
    ]);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('a draft, attachment, pending upload or quoted selection blocks the prefill', () => {
  assert.equal(composerPrefillConflict({ text: '', attachments: [], quotedSelections: [] }), null);
  for (const content of [{ text: 'unsent' }, { text: ' ' }, { attachments: [{}] }, { quotedSelections: [{}] }, { uploading: true }]) {
    assert.ok(composerPrefillConflict(content));
  }
});

test('mobile checks empty-only prefill before changing voice mode, draft or focus', () => {
  const source = readFileSync(new URL('../src/mobile/app/screens/ChatScreen.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('const handleFocusInput =');
  const handler = source.slice(start, source.indexOf("window.addEventListener('cowork:focus-input'", start));
  assert.match(handler, /if \(detail\.onlyIfEmpty\) \{\s*const conflict = composerPrefillConflict\(\{ text: draft, attachments, uploading: chat\.isUploading \}\)/);
  const guard = handler.indexOf('showVoiceHint(conflict)');
  const stop = handler.indexOf('return;', guard);
  assert.ok(guard >= 0 && stop > guard);
  for (const update of ["setVoiceComposerMode('text')", 'chat.setDraft(detail.text)', 'textareaRef.current?.focus()']) {
    assert.ok(handler.indexOf(update) > stop, update);
  }
});

test('TokenCard quick actions use the same empty-only prefill contract', () => {
  const source = readFileSync(new URL('../src/renderer/components/chat/TokenCard.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('const handleQuickAction =');
  const handler = source.slice(start, source.indexOf('const renderAvatar', start));
  assert.match(handler, /dispatchSuiteComposerDraft\(text, \{ onlyIfEmpty: true \}\)/);
  assert.doesNotMatch(handler, /detail: \{ text \}/);
});
