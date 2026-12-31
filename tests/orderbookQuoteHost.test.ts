import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMvcOrderbookAgentTools,
  type OrderbookAssetActionConfirmationInfo,
} from '../src/main/libs/mvcOrderbookAgentTools';
import {
  extractEmittedNftCardFences,
  selectMissingNftCardFences,
} from '../src/main/libs/nftCardTurnBackstop';
import type { OrderbookQuoteResult } from '../src/main/services/mvcOrderbookService';
import { parseOrderbookQuoteCardFence } from '../src/renderer/components/chat/orderbookCardSyntax';

function sampleQuote(): OrderbookQuoteResult {
  return {
    pair: { pairKey: 'synthetic:asset', symbol: 'MC', quoteSymbol: 'SPACE', decimals: 8, quoteDecimals: 8 },
    pairLabel: 'MC/SPACE', side: 'buy', requestedAmount: '10', filledBase: '8', unfilledBase: '2',
    avgPriceHuman: '0.00284375', totalQuote: '0.02275', feeQuote: '0.0000455', feeSymbol: 'SPACE',
    estimatedMinerFeeSats: 1000, legsCount: 1,
    plan: {
      requestedToken: 1_000_000_000, filledToken: 800_000_000, unfilledToken: 200_000_000,
      avgPrice: '0.00284375', totalSats: 2_275_000, totalFeeSats: 4550, estimatedMinerFee: 1000,
    },
  } as OrderbookQuoteResult;
}

const address = '1AbcdeSyntheticAddressNeverOnChain1234';

function host(quote: OrderbookQuoteResult) {
  const handlers = new Map<string, (args: object) => Promise<unknown>>();
  const confirmations: OrderbookAssetActionConfirmationInfo[] = [];
  const identityLookups: number[] = [];
  let executions = 0;
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected host call'); };
  buildMvcOrderbookAgentTools({
    tool: (name, _description, _schema, handler) => handlers.set(name, handler),
    control: {
      listPairs: unexpected, getPairDetail: unexpected, getMyOrders: unexpected,
      placeLimitOrder: unexpected, refundFillers: unexpected, cancelOrder: unexpected,
      quoteTake: async () => quote,
      resolveBotIdentity: (id: number) => {
        identityLookups.push(id);
        return { botName: '  No\u202eva\n\u0000', mvcAddress: address };
      },
      executeMarketOrder: async () => { executions++; throw new Error('Unexpected execution'); },
    },
    sessionId: 'synthetic',
    resolveMetabotId: () => 17,
    confirmAssetAction: async info => { confirmations.push(info); return false; },
  });

  async function call(name: string) {
    const args = { pair: quote.pairLabel, side: quote.side, amount: quote.requestedAmount, limit_price: quote.limitPrice };
    const result = await handlers.get(name)!(args) as { content: { text: string }[]; isError?: boolean };
    assert.ok(!result.isError, result.content[0].text);
    assert.equal(executions, 0);
    return result.content.map(item => item.text);
  }
  return {
    identityLookups,
    async read() {
      const [text, fence] = await call('orderbook_quote');
      assert.deepEqual(confirmations, []);
      assert.deepEqual(identityLookups, []);
      const data = fence ? parseOrderbookQuoteCardFence(fence.split('\n').slice(1, -1).join('\n')) : null;
      return { text, fence, data };
    },
    async decline() {
      const [text] = await call('orderbook_take');
      assert.match(text, /cancelled/i);
      assert.equal(confirmations.length, 1);
      return confirmations[0];
    },
  };
}

test('orderbook_quote preserves the text and a validated, recoverable read-only snapshot', async () => {
  const { text, fence, data } = await host(sampleQuote()).read();
  assert.match(text, /Smart Order Router Quote · MC\/SPACE \(BUY\)/);
  assert.match(text, /unfilled: 2 MC/);
  assert.match(text, /Protocol Fee: 0\.0000455 SPACE · Est\. Miner Fee: 1000 sats/);
  assert.equal(data?.estimatedDebit, '0.0228055 SPACE');
  assert.equal(data?.unfilledBase, '2');
  assert.equal(data?.networkFeeSpace, '0.00001');
  assert.doesNotMatch(fence, /paymentBot|SyntheticAddress|plan|pairKey/);

  const captured = extractEmittedNftCardFences('orderbook_quote', [text, fence].join('\n'));
  assert.equal(captured.length, 1);
  assert.equal(captured[0].tag, 'orderbook-quote-card');
  assert.equal(captured[0].fence, fence);
  assert.deepEqual(selectMissingNftCardFences(captured, [text]), captured);
  assert.deepEqual(selectMissingNftCardFences(captured, [fence.replace('orderbook-quote-card', 'orderbookquotecard')]), []);
  assert.deepEqual(selectMissingNftCardFences(captured, [fence.replace('"0.02275"', '"0.01275"')]), captured);
  assert.deepEqual(extractEmittedNftCardFences('orderbook_quote', fence.replace('"10"', '"1"')), []);
});

test('buy approval shows only the session payer and exact principal plus both fees', async () => {
  const mock = host(sampleQuote());
  const { details } = await mock.decline();
  assert.deepEqual(mock.identityLookups, [17]);
  assert.equal(details.paymentBot, 'Nova (1Abcde…1234)');
  assert.ok(!JSON.stringify(details).includes(address));
  assert.equal(details.estimatedDebit, '0.0228055 SPACE');
  assert.equal(details.estimatedNetworkFee, '0.00001 SPACE (1000 sats)');
  assert.equal(details.protocolFee, '0.0000455 SPACE');
  assert.equal(details.priceGuard, 'slippage ±3%');
});

test('an omitted miner fee remains unknown even when the service substitutes zero', async () => {
  const quote = sampleQuote();
  Reflect.deleteProperty(quote.plan, 'estimatedMinerFee');
  quote.estimatedMinerFeeSats = 0;
  const mock = host(quote);
  const { text, data } = await mock.read();
  assert.match(text, /Est\. Miner Fee: unknown/);
  assert.ok(data);
  assert.equal(data.networkFeeSpace, undefined);
  assert.equal(data.estimatedDebit, undefined);
  const { details } = await mock.decline();
  assert.equal(details.estimatedNetworkFee, '—');
  assert.equal(details.estimatedDebit, undefined);
});

test('missing protocol fees fall back to text, while explicit zero fees remain valid', async () => {
  const quote = sampleQuote();
  quote.estimatedMinerFeeSats = quote.plan.estimatedMinerFee = 0;
  quote.feeQuote = '0';
  Reflect.deleteProperty(quote.plan, 'totalFeeSats');
  const mock = host(quote);
  const { text, fence } = await mock.read();
  assert.match(text, /Protocol Fee: unknown/);
  assert.equal(fence, undefined);
  const { details } = await mock.decline();
  assert.equal(details.protocolFee, '—');
  assert.equal(details.estimatedDebit, undefined);

  quote.plan.totalFeeSats = 0;
  const explicit = host(quote);
  assert.equal((await explicit.read()).data?.estimatedDebit, '0.02275 SPACE');
  assert.equal((await explicit.decline()).details.estimatedDebit, '0.02275 SPACE');
});

test('a token with a SPACE ticker cannot be aggregated with native network fees', async () => {
  const quote = sampleQuote();
  quote.pair.isTokenPair = true;
  const mock = host(quote);
  assert.equal((await mock.read()).fence, undefined);
  assert.equal((await mock.decline()).details.estimatedDebit, undefined);
});

test('sell, capped and token-quoted orders never show a market SPACE debit', async () => {
  const sell = sampleQuote();
  sell.side = 'sell';
  const capped = sampleQuote();
  capped.limitPrice = '0.003';
  const token = sampleQuote();
  token.pairLabel = 'SPACE/mBTC';
  Object.assign(token.pair, { symbol: 'SPACE', quoteSymbol: 'mBTC', isSpaceBase: true });
  for (const quote of [sell, capped, token]) {
    const mock = host(quote);
    const { data } = await mock.read();
    assert.ok(data);
    assert.equal(data.estimatedDebit, undefined);
    const { details } = await mock.decline();
    assert.equal(details.estimatedDebit, undefined);
    if (quote.side === 'sell') {
      assert.deepEqual(mock.identityLookups, []);
      assert.equal(details.paymentBot, undefined);
    }
  }
});
