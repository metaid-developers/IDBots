import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMvcOrderbookAgentTools,
  type OrderbookAssetActionConfirmationInfo,
} from '../src/main/libs/mvcOrderbookAgentTools';
import { USER_DATA_PATH_ENV } from '../src/main/libs/runtimeDataPaths';

const pair = { pairKey: 'test:mc', symbol: 'MC', quoteSymbol: 'SPACE', decimals: 8, quoteDecimals: 8 };
const detail = {
  pair, pairLabel: 'MC/SPACE', baseSymbol: 'MC', quoteSymbol: 'SPACE', baseDecimals: 8, quoteDecimals: 8,
};
const buy = { pair: 'MC/SPACE', side: 'buy', amount: '10' };
const quote = {
  ...detail, side: 'buy', requestedAmount: '10',
  plan: { avgPrice: '0.01', requestedToken: 1_000_000_000, filledToken: 400_000_001, totalFeeSats: 8000, estimatedMinerFee: 1200 },
  // Deliberately rounded human fields must never be used as authorization.
  filledBase: '4', unfilledBase: '6', avgPriceHuman: '0.01', totalQuote: '0.04000001',
  feeQuote: '0.00008', feeSymbol: 'SPACE', estimatedMinerFeeSats: 1200, legsCount: 2,
};

// All orders terminate in the synthetic control below. No network or wallet.
function fixture(q: any = quote, approve = true) {
  const approvals: OrderbookAssetActionConfirmationInfo[] = [];
  const writes: any[] = [];
  const tools = new Map<string, (args: any) => Promise<any>>();
  let reads = 0;
  const record = (action: string) => async (input: any) => {
    writes.push(input);
    return {
      ...detail, action, side: input.side, requestedAmount: input.amount, matchedAmount: input.amount,
      txids: ['fixture'], verified: true, broadcasted: true, address: 'local-only',
    };
  };
  buildMvcOrderbookAgentTools({
    sessionId: 'approval-fixture',
    resolveMetabotId: () => 1,
    tool: (name, _description, _schema, handler) => tools.set(name, handler),
    control: {
      getPairDetail: async () => { reads++; return detail; },
      quoteTake: async () => { reads++; return q; },
      getMyOrders: async () => { reads++; throw new Error('unexpected order lookup'); },
      listPairs: async () => ({ pairs: [{ ...pair, bestAsk: '0.01', bestBid: '0.009' }], fetchedAt: 12345 }),
      executeMarketOrder: record('take'),
      placeLimitOrder: record('place'),
      cancelOrder: record('cancel'),
      refundFillers: record('refund'),
    } as any,
    confirmAssetAction: async info => { approvals.push(info); return approve; },
  });
  return {
    approvals, writes, reads: () => reads,
    run: (name: string, args: any = buy) => tools.get('orderbook_' + name)!(args),
  };
}

test('an isolated process blocks every orderbook write before lookup or approval and can still quote', async () => {
  // Scope the isolated directory marker to this test process. No files are touched.
  const previous = process.env[USER_DATA_PATH_ENV];
  process.env[USER_DATA_PATH_ENV] = '/isolated/orderbook-fixture';
  try {
    const f = fixture();
    for (const name of ['take', 'place', 'cancel', 'refund']) {
      const result = await f.run(name);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /read-only.*orderbook_quote/i);
    }
    assert.equal(f.reads(), 0);
    assert.equal(f.approvals.length, 0);
    assert.equal(f.writes.length, 0);
    const dry = await f.run('quote');
    assert.match(dry.content[0].text, /Router Quote/);
    assert.equal(f.reads(), 1);
  } finally {
    if (previous === undefined) delete process.env[USER_DATA_PATH_ENV];
    else process.env[USER_DATA_PATH_ENV] = previous;
  }
});

test('the owner decision controls submission on both sides', async () => {
  for (const side of ['buy', 'sell']) {
    for (const approve of [false, true]) {
      const f = fixture({ ...quote, side }, approve);
      await f.run('take', { ...buy, side });
      assert.equal(f.approvals.length, 1);
      assert.equal(f.writes.length, approve ? 1 : 0);
      if (approve) {
        assert.equal(f.writes[0].side, side);
        assert.equal('devReview' in f.writes[0], false);
      }
    }
  }
});

test('a partial quote limits both the signed target and the principal approved by the owner', async () => {
  const f = fixture();
  const result = await f.run('take');
  assert.equal(f.approvals.length, 1);
  const { details, summaryZh, summaryEn } = f.approvals[0];
  assert.equal(details.requestedAmount, '10 MC');
  assert.equal(details.approvedAmount, '4.00000001 MC');
  assert.equal(details.unsubmittedAmount, '5.99999999 MC');
  assert.equal(details.maxTotalQuote, '0.04120001 SPACE');
  assert.equal(details.protocolFee, '0.00008 SPACE');
  assert.match(String(details.estimatedNetworkFee), /1200 sats/);
  assert.match(summaryZh, /5\.99999999 MC 不提交.*4\.00000001 MC.*本金上限.*协议费.*网络费/);
  assert.match(summaryEn, /4\.00000001 MC.*5\.99999999 MC.*before fees.*protocol fee.*network fee/);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].amount, '4.00000001');
  assert.equal(f.writes[0].maxTotalQuoteRaw, '4120001');
  assert.match(result.content[0].text, /5\.99999999 MC will not be submitted/);
});

test('zero, unsafe, inconsistent or oversized raw fills never prompt for approval', async () => {
  for (const change of [
    { filledToken: undefined }, { filledToken: 0 }, { filledToken: -1 }, { filledToken: 0.5 },
    { filledToken: Number.MAX_SAFE_INTEGER + 1 }, { filledToken: 1_000_000_001 },
    { filledToken: '10' }, { requestedToken: 1_500_000_000 }, { pairKey: 'other' }, { side: 'sell' },
  ]) {
    const f = fixture({ ...quote, plan: { ...quote.plan, ...change } });
    const result = await f.run('take');
    assert.equal(result.isError, true);
    assert.equal(f.approvals.length, 0);
    assert.equal(f.writes.length, 0);
  }
});

test('a market quote exceeding the explicit principal limit cannot be approved', async () => {
  const f = fixture({ ...quote, plan: { ...quote.plan, totalSats: 4_000_002 } });
  const result = await f.run('take', { ...buy, limit_price: '0.01' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /price bound/);
  assert.equal(f.approvals.length, 0);
  assert.equal(f.writes.length, 0);
});

test('an explicit sell floor limits a partial sale without applying a buy budget', async () => {
  const f = fixture({ ...quote, side: 'sell' });
  await f.run('take', { ...buy, side: 'sell', limit_price: '0.009' });
  assert.equal(f.writes[0].amount, '4.00000001');
  assert.equal(f.writes[0].priceBoundRaw.kind, 'min');
  assert.equal(f.writes[0].maxTotalQuoteRaw, undefined);
  assert.match(f.approvals[0].summaryEn, /minimum price/);
});

test('reversed pairs cannot silently change the asset acquired or sold', async () => {
  for (const name of ['quote', 'take', 'place']) {
    const f = fixture();
    const result = await f.run(name, { ...buy, pair: 'SPACE/MC', price: '1' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /pair direction.*MC\/SPACE/);
    assert.equal(f.approvals.length, 0);
    assert.equal(f.writes.length, 0);
  }
});

test('limit approvals use exact contract arithmetic and describe the resting remainder', async () => {
  const f = fixture();
  await f.run('place', { ...buy, price: '10000', auto_match: false });
  assert.equal(f.approvals[0].details.estimatedTotal, '100000 SPACE');
  await f.run('place', { ...buy, price: '0.0123456781' });
  assert.equal(f.approvals[1].details.estimatedTotal, '0.12345679 SPACE');
  assert.equal(f.approvals[1].details.estimatedFill, '4.00000001 MC');
  assert.equal(f.approvals[1].details.estimatedResting, '5.99999999 MC');
  assert.equal(f.writes[1].amount, '10');
  assert.match(f.approvals[1].summaryZh, /5\.99999999 MC.*挂单.*协议费.*网络费/);
  const bad = await f.run('place', { ...buy, price: '1', amount: '10.000000001' });
  assert.equal(bad.isError, true);
  assert.equal(f.approvals.length, 2);
  assert.equal(f.writes.length, 2);
});

test('a bid or ask never substitutes for the last traded price', async () => {
  const f = fixture();
  const result = await f.run('pairs');
  assert.match(result.content[0].text, /last=— SPACE, bid=0\.009, ask=0\.01/);
});
