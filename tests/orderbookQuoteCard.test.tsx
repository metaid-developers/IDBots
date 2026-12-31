import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import MarkdownContent from '../src/renderer/components/MarkdownContent';
import {
  formatOrderbookQuoteCardFence,
  isAnyOrderbookSuiteFenceLanguage,
  parseOrderbookQuoteCardFence,
  type OrderbookQuoteCardData,
} from '../src/renderer/components/chat/orderbookCardSyntax';
import { splitTokenCardMessageSegments } from '../src/renderer/components/chat/tokenCardSyntax';
import TokenSuiteSegmentCard from '../src/renderer/components/chat/TokenSuiteSegmentCard';
import OrderbookQuoteCard from '../src/renderer/components/chat/OrderbookQuoteCard';
import { i18nService } from '../src/renderer/services/i18n';

const quote: OrderbookQuoteCardData = {
  pairLabel: 'MC/SPACE', baseSymbol: 'MC', quoteSymbol: 'SPACE', side: 'buy',
  requestedAmount: '120', filledBase: '100', unfilledBase: '20', avgPrice: '0.0002275',
  totalQuote: '0.02275', feeQuote: '0.0000455', feeSymbol: 'SPACE', networkFeeSpace: '0.00001',
  estimatedDebit: '0.0228055 SPACE', legsCount: 2, fetchedAt: 1_700_000_000_000,
};

const parse = (changes: Record<string, unknown>) => parseOrderbookQuoteCardFence(JSON.stringify({ ...quote, ...changes }));
const fence = formatOrderbookQuoteCardFence(quote);

test('quote fences round-trip as standalone estimates and stream without exposing partial JSON', () => {
  assert.ok(isAnyOrderbookSuiteFenceLanguage('orderbook-quote-card'));
  assert.match(fence, /^```orderbook-quote-card\n/);
  for (const body of [fence, fence.replace('orderbook-quote-card', 'OrderbookQuoteCard')]) {
    const segments = splitTokenCardMessageSegments('Snapshot\n\n' + body);
    assert.equal(segments[1].kind, 'orderbook-quote-card');
    assert.deepEqual(segments[1].data, quote);
  }
  for (const stream of ['```orderbook-quo', fence.slice(0, -5)]) {
    assert.deepEqual(splitTokenCardMessageSegments(stream, { isStreaming: true }), [{ kind: 'token-card-streaming' }]);
  }
});

test('a model-supplied debit and execution fields cannot change the estimate', () => {
  const rewritten = { ...quote, estimatedDebit: '1 SPACE', txids: ['fake'], verified: true, action: 'take' };
  assert.deepEqual(parse(rewritten), quote);
  assert.equal(formatOrderbookQuoteCardFence(rewritten), fence);
  const html = renderToStaticMarkup(<OrderbookQuoteCard data={rewritten} />);
  assert.match(html, /0\.0228055 SPACE/);
  assert.doesNotMatch(html, />1 SPACE<|fake|verified|data-orderbook-action/);
  assert.equal(parse({
    totalQuote: '0.99999998', feeQuote: '0.00000001', networkFeeSpace: '0.00000001',
  })?.estimatedDebit, '1 SPACE');
});

test('only an ordinary SPACE-quoted market buy with all fees known gets an inclusive total', () => {
  for (const changes of [
    { side: 'sell' }, { limitPrice: '0.001' }, { networkFeeSpace: undefined }, { feeSymbol: 'MC' },
    { pairLabel: 'MC/mBTC', quoteSymbol: 'mBTC', feeSymbol: 'mBTC' },
    { pairLabel: 'SPACE/mBTC', baseSymbol: 'SPACE', quoteSymbol: 'mBTC' },
  ]) {
    const data = parse(changes);
    assert.ok(data);
    assert.equal(data.estimatedDebit, undefined);
    const html = renderToStaticMarkup(<OrderbookQuoteCard data={data} />);
    assert.match(html, /Value before fees|预计成交额（不含费）/);
    assert.doesNotMatch(html, /0\.0228055|incl\. fees|合计（含费）/);
  }
});

test('a quote without matching liquidity shows the unfilled amount without inventing a debit', () => {
  const data = parse({ filledBase: '0', unfilledBase: '120', legsCount: 0, avgPrice: '—', totalQuote: '0', feeQuote: '0' });
  assert.ok(data);
  assert.equal(data.estimatedDebit, undefined);
  const html = renderToStaticMarkup(<OrderbookQuoteCard data={data} />);
  assert.match(html, /Est. unfilled|预计未成交/);
  assert.doesNotMatch(html, /— SPACE|incl\. fees|合计（含费）/);
});

test('ambiguous or inconsistent quantities, precision, timestamps and symbols fail closed', () => {
  for (const changes of [
    { side: 'take' }, { pairLabel: 'SPACE/MC' }, { feeSymbol: 'SPACE\nBUY' }, { baseSymbol: '<a>' },
    { requestedAmount: '120.000000000000000001' }, { unfilledBase: '-20' }, { filledBase: 100 },
    { avgPrice: '1e4' }, { feeQuote: 'NaN' }, { totalQuote: '0' }, { limitPrice: '' },
    { totalQuote: '1,2' }, { networkFeeSpace: '0.000000001' }, { networkFeeSpace: '1 SPACE' },
    { legsCount: 0 }, { legsCount: 1.5 }, { fetchedAt: 1_700_000_000 }, { fetchedAt: Number.MAX_SAFE_INTEGER },
  ]) assert.equal(parse(changes), null, JSON.stringify(changes));
  assert.equal(parseOrderbookQuoteCardFence('{'), null);
  const invalid = fence.replace('"100"', '"101"');
  const html = renderToStaticMarkup(<MarkdownContent content={invalid} />);
  assert.doesNotMatch(html, /data-orderbook-card|estimatedDebit|0\.0228055/);
});

test('English and Chinese quote cards stay read-only in standalone and Markdown views', () => {
  const previous = i18nService.getLanguage();
  try {
    for (const locale of ['zh', 'en'] as const) {
      i18nService.setLanguage(locale, { persist: false });
      const [segment] = splitTokenCardMessageSegments(fence);
      assert.equal(segment.kind, 'orderbook-quote-card');
      for (const html of [
        renderToStaticMarkup(<TokenSuiteSegmentCard segment={segment} />),
        renderToStaticMarkup(<MarkdownContent content={fence} />),
      ]) {
        assert.match(html, /data-orderbook-card="quote"/);
        assert.match(html, locale === 'zh' ? /未下单/ : /No order placed/);
        assert.match(html, locale === 'zh' ? /只读快照/ : /Read-only snapshot/);
        assert.match(html, locale === 'zh' ? /预计未成交/ : /Est. unfilled/);
        for (const value of ['120 MC', '100 MC', '20 MC', '0.0228055 SPACE', '0.02275 SPACE', '0.0000455 SPACE', '0.00001 SPACE']) {
          assert.ok(html.includes('>' + value + '<'), value);
        }
        assert.match(html, /<time dateTime=|<time datetime=/);
        assert.doesNotMatch(html, /<button|<a |<form|data-orderbook-action/);
      }
    }
  } finally {
    i18nService.setLanguage(previous, { persist: false });
  }
});
