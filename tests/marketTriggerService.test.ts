import test from 'node:test';
import assert from 'node:assert/strict';
import initSqlJs from 'sql.js';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FtMandateGate } from '../src/main/services/ftMandateGateService';
import {
  buildOrderbookMandateAssetKey,
  MarketTriggerService,
  matchesPriceCondition,
} from '../src/main/services/marketTriggerService';
import { OrderbookWsClient, type MinimalWebSocketLike } from '../src/main/services/orderbookWsClient';
import { buildMarketTriggerAgentTools } from '../src/main/libs/marketTriggerAgentTools';
import { extractEmittedNftCardFences } from '../src/main/libs/nftCardTurnBackstop';
import {
  formatMarketTriggerCardFence,
  formatMarketTriggersCardFence,
  parseMarketTriggerCardFence,
  parseMarketTriggersCardFence,
} from '../src/renderer/components/chat/marketTriggerCardSyntax';
import MarketTriggerCard from '../src/renderer/components/chat/MarketTriggerCard';
import MarketTriggersCard from '../src/renderer/components/chat/MarketTriggersCard';

const PAIR_KEY = 'space:57344f46:b1ce7fc9';
const BOT_ADDR = '1TriggerTestBotAddr123456789';

async function memoryDb() {
  const SQL = await initSqlJs();
  return new SQL.Database() as any;
}

function makeFakeOrderbookService(opts?: {
  riskVerdict?: 'CLEAN' | 'TAINTED';
  onExecuteTake?: (input: any) => void;
  onPlaceLimit?: (input: any) => void;
}) {
  return {
    checkAddressRisk: async () => ({
      verdict: opts?.riskVerdict ?? 'CLEAN',
      isHackerFunds: opts?.riskVerdict === 'TAINTED',
      reason: opts?.riskVerdict === 'TAINTED' ? 'Tainted seed hit' : '',
    }),
    resolveBotIdentity: () => ({ botName: 'TriggerBot', mvcAddress: BOT_ADDR }),
    getPairDetail: async () => ({
      pair: {
        pairKey: PAIR_KEY,
        symbol: 'SPACE',
        quoteSymbol: 'mBTC',
        decimals: 8,
        quoteDecimals: 8,
        isSpaceBase: true,
      },
      pairLabel: 'SPACE/mBTC',
      baseSymbol: 'SPACE',
      quoteSymbol: 'mBTC',
      baseDecimals: 8,
      quoteDecimals: 8,
      lastPriceHuman: '0.00000042',
      bestBidHuman: '0.00000041',
      bestAskHuman: '0.00000043',
      spreadPct: '4.76%',
      volume24hBase: '1000',
      volume24hQuote: '0.00042',
      depth: { updatedAt: Date.now(), asks: [], bids: [] },
      asks: [],
      bids: [],
      trades: [],
    }),
    executeMarketOrder: async (input: any) => {
      opts?.onExecuteTake?.(input);
      return {
        action: 'take',
        pairKey: PAIR_KEY,
        pairLabel: 'SPACE/mBTC',
        baseSymbol: 'SPACE',
        quoteSymbol: 'mBTC',
        side: input.side,
        avgPrice: '0.00000038',
        requestedAmount: String(input.amount),
        matchedAmount: String(input.amount),
        totalQuote: '0.00019',
        txids: ['a'.repeat(64)],
        verified: true,
        broadcasted: true,
        address: BOT_ADDR,
        botName: 'TriggerBot',
      };
    },
    placeLimitOrder: async (input: any) => {
      opts?.onPlaceLimit?.(input);
      return {
        action: 'place',
        pairKey: PAIR_KEY,
        pairLabel: 'SPACE/mBTC',
        baseSymbol: 'SPACE',
        quoteSymbol: 'mBTC',
        side: input.side,
        limitPrice: String(input.price),
        requestedAmount: String(input.amount),
        matchedAmount: '0',
        restingAmount: String(input.amount),
        txids: ['b'.repeat(64)],
        verified: true,
        broadcasted: true,
        address: BOT_ADDR,
        botName: 'TriggerBot',
      };
    },
  } as any;
}

test('matchesPriceCondition uses exact decimal comparison for tiny mBTC prices', () => {
  assert.equal(matchesPriceCondition('0.00000038', '0.00000038', 'lte'), true);
  assert.equal(matchesPriceCondition('0.0000003799', '0.00000038', 'lte'), true);
  assert.equal(matchesPriceCondition('0.0000003801', '0.00000038', 'lte'), false);
  assert.equal(matchesPriceCondition('0.00000050', '0.00000049', 'gte'), true);
  assert.equal(matchesPriceCondition('0.00000048', '0.00000049', 'gte'), false);
  assert.equal(matchesPriceCondition('bad', '0.00000049', 'lte'), false);
  assert.equal(buildOrderbookMandateAssetKey('SPACE/mBTC'), 'mvc-orderbook:space/mbtc');
});

test('price alert fires once without requiring a signing mandate', async () => {
  const db = await memoryDb();
  const gate = new FtMandateGate();
  const settled: any[] = [];
  const svc = new MarketTriggerService({
    db,
    orderbookService: makeFakeOrderbookService(),
    mandateGate: gate,
    enableNetworkWatchers: false,
    onTriggerSettled: (ev) => { settled.push(ev); },
  });

  const trig = await svc.createTrigger({
    metabotId: 1,
    sessionId: 'sess-alert',
    pair: 'SPACE/mBTC',
    mode: 'alert',
    direction: 'lte',
    targetPrice: '0.00000038',
    metric: 'last',
  });
  assert.equal(trig.status, 'active');

  // Tick above target does not fire
  await svc.evaluatePriceTick(PAIR_KEY, { last: '0.00000040' });
  assert.equal(settled.length, 0);
  assert.equal(svc.get(trig.id)?.status, 'active');

  // Concurrent ticks at/below target fire strictly once
  await Promise.all([
    svc.evaluatePriceTick(PAIR_KEY, { last: '0.00000037' }),
    svc.evaluatePriceTick(PAIR_KEY, { last: '0.00000036' }),
  ]);
  assert.equal(settled.length, 1);
  assert.equal(settled[0].trigger.status, 'executed');
  assert.equal(svc.get(trig.id)?.status, 'executed');
  svc.dispose();
  db.close();
});

test('conditional orderbook_take requires owner mandate, executes once with 4-gate check, and blocks when declined or TAINTED', async () => {
  const db = await memoryDb();
  const gate = new FtMandateGate();
  let approveDecision = false;
  gate.setDirectApprover(async () => ({ approved: approveDecision }));

  const takeCalls: any[] = [];
  const settled: any[] = [];
  const svc = new MarketTriggerService({
    db,
    orderbookService: makeFakeOrderbookService({ onExecuteTake: (x) => takeCalls.push(x) }),
    mandateGate: gate,
    enableNetworkWatchers: false,
    onTriggerSettled: (ev) => { settled.push(ev); },
  });

  // 1. Declined owner approval refuses to arm conditional trigger
  await assert.rejects(
    () => svc.createTrigger({
      metabotId: 1,
      sessionId: 'sess-cond',
      pair: 'SPACE/mBTC',
      mode: 'orderbook_take',
      side: 'buy',
      direction: 'lte',
      targetPrice: '0.00000038',
      amount: '500',
    }),
    /declined by the owner/i,
  );
  assert.equal(svc.listByMetabot(1).length, 0);

  // 2. Approved owner mandate arms trigger & executes once when price crosses
  approveDecision = true;
  const armed = await svc.createTrigger({
    metabotId: 1,
    sessionId: 'sess-cond',
    pair: 'SPACE/mBTC',
    mode: 'orderbook_take',
    side: 'buy',
    direction: 'lte',
    targetPrice: '0.00000038',
    amount: '500',
    maxSlippageBps: 300,
    ttlHours: 12,
  });
  assert.equal(armed.status, 'active');
  const rec = svc.store.get(armed.id)!;
  assert.ok(rec.mandateToken, 'conditional trigger must store bounded mandateToken');

  // Fire concurrently — atomic claim ensures single execution
  await Promise.all([
    svc.evaluatePriceTick(PAIR_KEY, { last: '0.00000038' }),
    svc.evaluatePriceTick(PAIR_KEY, { last: '0.00000037' }),
  ]);
  assert.equal(takeCalls.length, 1);
  assert.equal(takeCalls[0].side, 'buy');
  assert.equal(takeCalls[0].amount, '500');
  assert.ok(takeCalls[0].priceBoundRaw);
  assert.ok(takeCalls[0].maxTotalQuoteRaw);
  assert.equal(settled.length, 1);
  assert.equal(settled[0].trigger.status, 'executed');
  assert.deepEqual(settled[0].trigger.resultTxids, ['a'.repeat(64)]);
  assert.equal(gate.getMandateSnapshot(rec.mandateToken!), null, 'one-shot mandate must be revoked after execution');

  // 3. Pause / resume / cancel revokes mandate
  const armed2 = await svc.createTrigger({
    metabotId: 1,
    sessionId: 'sess-cond',
    pair: 'SPACE/mBTC',
    mode: 'orderbook_place',
    side: 'sell',
    direction: 'gte',
    targetPrice: '0.00000050',
    amount: '200',
  });
  const token2 = svc.store.get(armed2.id)!.mandateToken!;
  assert.equal(svc.pauseTrigger(armed2.id).trigger?.status, 'paused');
  assert.equal(svc.resumeTrigger(armed2.id).trigger?.status, 'active');
  assert.equal(svc.cancelTrigger(armed2.id).trigger?.status, 'cancelled');
  assert.equal(gate.getMandateSnapshot(token2), null, 'cancelTrigger must revoke mandate');

  // 4. Risk Sentinel TAINTED blocks execution at trigger time
  const taintedSvc = new MarketTriggerService({
    db,
    orderbookService: makeFakeOrderbookService({ riskVerdict: 'TAINTED', onExecuteTake: (x) => takeCalls.push(x) }),
    mandateGate: gate,
    enableNetworkWatchers: false,
  });
  const armedTainted = await taintedSvc.createTrigger({
    metabotId: 1,
    sessionId: 'sess-tainted',
    pair: 'SPACE/mBTC',
    mode: 'orderbook_take',
    side: 'buy',
    direction: 'lte',
    targetPrice: '0.00000038',
    amount: '100',
  });
  await taintedSvc.evaluatePriceTick(PAIR_KEY, { last: '0.00000037' });
  const failedState = taintedSvc.get(armedTainted.id);
  assert.equal(failedState?.status, 'failed');
  assert.match(failedState?.errorMessage || '', /RISK_TAINTED/);
  assert.equal(takeCalls.length, 1, 'TAINTED check must prevent orderbook execution');

  svc.dispose();
  taintedSvc.dispose();
  db.close();
});

test('OrderbookWsClient subscribes pairs/addresses and dispatches price ticks and order fills', () => {
  const sent: any[] = [];
  const ticks: any[] = [];
  const orders: any[] = [];
  let fakeSocket: MinimalWebSocketLike | null = null;

  const client = new OrderbookWsClient({
    wsUrl: 'wss://example.test/ws',
    heartbeatMs: 0,
    wsFactory: () => {
      fakeSocket = {
        readyState: 1,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: (data: string) => sent.push(JSON.parse(data)),
        close: () => {},
      };
      return fakeSocket;
    },
    onPriceTick: (t) => ticks.push(t),
    onOrderEvent: (e) => orders.push(e),
  });

  client.setSubscriptions({ pairs: [PAIR_KEY], addresses: [BOT_ADDR] });
  assert.ok(fakeSocket);
  fakeSocket!.onopen?.({});
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[0], { op: 'subscribe', channel: 'depth', pair: PAIR_KEY });
  assert.deepEqual(sent[1], { op: 'subscribe', channel: 'trades', pair: PAIR_KEY });
  assert.deepEqual(sent[2], { op: 'subscribe', channel: 'orders', address: BOT_ADDR });

  fakeSocket!.onmessage?.({
    data: JSON.stringify({ channel: 'depth', pair: PAIR_KEY, data: { bestBid: '0.00000038', bestAsk: '0.00000040' } }),
  });
  fakeSocket!.onmessage?.({
    data: JSON.stringify({ channel: 'orders', address: BOT_ADDR, data: { event: 'filled', txid: 'c'.repeat(64) } }),
  });

  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].bestBidRaw, '0.00000038');
  assert.equal(orders.length, 1);
  assert.equal(orders[0].event, 'filled');

  // Removing a pair and address while keeping another subscription sends explicit unsubscribe ops
  const PAIR_KEY_2 = 'metaid:11111111:22222222';
  const BOT_ADDR_2 = '1TriggerTestBotAddr987654321';
  sent.length = 0;
  client.setSubscriptions({ pairs: [PAIR_KEY_2], addresses: [BOT_ADDR_2] });
  assert.deepEqual(sent, [
    { op: 'unsubscribe', channel: 'depth', pair: PAIR_KEY },
    { op: 'unsubscribe', channel: 'trades', pair: PAIR_KEY },
    { op: 'unsubscribe', channel: 'orders', address: BOT_ADDR },
    { op: 'subscribe', channel: 'depth', pair: PAIR_KEY_2 },
    { op: 'subscribe', channel: 'trades', pair: PAIR_KEY_2 },
    { op: 'subscribe', channel: 'orders', address: BOT_ADDR_2 },
  ]);

  // Removing only the address leaves pair subscribed and unsubscribes orders channel
  sent.length = 0;
  client.setSubscriptions({ pairs: [PAIR_KEY_2], addresses: [] });
  assert.deepEqual(sent, [
    { op: 'unsubscribe', channel: 'orders', address: BOT_ADDR_2 },
  ]);

  client.dispose();
});

test('market trigger agent tools, card syntax round-trip, backstop, and SSR render cleanly', async () => {
  const db = await memoryDb();
  const gate = new FtMandateGate();
  const svc = new MarketTriggerService({
    db,
    orderbookService: makeFakeOrderbookService(),
    mandateGate: gate,
    enableNetworkWatchers: false,
  });

  const toolsMap = new Map<string, (args: any) => Promise<any>>();
  buildMarketTriggerAgentTools({
    tool: (name, _desc, _schema, handler) => {
      toolsMap.set(name, handler);
      return { name };
    },
    control: {
      createTrigger: (input) => svc.createTrigger(input),
      listTriggers: (metabotId, options) => svc.listByMetabot(metabotId, options),
      cancelTrigger: (id) => svc.cancelTrigger(id),
    },
    sessionId: 'sess-tools',
    resolveMetabotId: () => 1,
  });

  const createRes = await toolsMap.get('market_trigger_create')!({
    pair: 'SPACE/mBTC',
    mode: 'alert',
    direction: 'lte',
    target_price: '0.00000035',
  });
  const createText = createRes.content.map((c: any) => c.text).join('\n');
  const fences = extractEmittedNftCardFences('market_trigger_create', createText);
  assert.equal(fences.length, 1);
  assert.equal(fences[0].tag, 'market-trigger-card');

  const listRes = await toolsMap.get('market_trigger_list')!({});
  const listText = listRes.content.map((c: any) => c.text).join('\n');
  const listFences = extractEmittedNftCardFences('market_trigger_list', listText);
  assert.equal(listFences.length, 1);
  assert.equal(listFences[0].tag, 'market-triggers-card');

  const single = svc.listByMetabot(1)[0];
  const singleFence = formatMarketTriggerCardFence({ trigger: single });
  assert.equal(parseMarketTriggerCardFence(singleFence.replace(/^```[^\n]*\n|\n```$/g, ''))?.trigger.id, single.id);
  const listFence = formatMarketTriggersCardFence({ metabotId: 1, triggers: [single], activeCount: 1, totalCount: 1 });
  assert.equal(parseMarketTriggersCardFence(listFence.replace(/^```[^\n]*\n|\n```$/g, ''))?.triggers.length, 1);

  const htmlSingle = renderToStaticMarkup(React.createElement(MarketTriggerCard, { data: { trigger: single } }));
  const htmlList = renderToStaticMarkup(
    React.createElement(MarketTriggersCard, { data: { metabotId: 1, triggers: [single], activeCount: 1, totalCount: 1 } }),
  );
  assert.match(htmlSingle, /data-market-trigger-card="single"/);
  assert.match(htmlSingle, /SPACE\/mBTC/);
  assert.match(htmlList, /data-market-trigger-card="list"/);

  svc.dispose();
  db.close();
});

test('MarketTrigger hardening: modal receives accurate terms, orderbook_place enforces autoMatch=false, crash-stuck triggered revokes mandate, and cross-bot cancel fails closed', async () => {
  const db = await memoryDb();
  const gate = new FtMandateGate();
  const capturedPrompts: any[] = [];
  gate.setDirectApprover(async (ev) => {
    capturedPrompts.push(ev.draft);
    return { approved: true };
  });

  const placeCalls: any[] = [];
  const svc = new MarketTriggerService({
    db,
    orderbookService: makeFakeOrderbookService({ onPlaceLimit: (x) => placeCalls.push(x) }),
    mandateGate: gate,
    enableNetworkWatchers: false,
  });

  // 1. Mandate prompt shows exact conditional trigger terms (side, amount, target, slippage) instead of generic "1 tx(s)"
  const placeTrig = await svc.createTrigger({
    metabotId: 1,
    sessionId: 'sess-hardening',
    pair: 'SPACE/mBTC',
    mode: 'orderbook_place',
    side: 'buy',
    direction: 'lte',
    targetPrice: '0.00000038',
    amount: '500',
  });
  assert.equal(capturedPrompts.length, 1);
  assert.match(capturedPrompts[0].strategySummary, /BUY 500 SPACE.*SPACE\/mBTC.*0\.00000038/i);
  assert.match(capturedPrompts[0].totalTokenDisplay, /BUY 500 SPACE/i);
  assert.match(capturedPrompts[0].maxSpendDisplay, /mBTC/);

  // 2. orderbook_place executes with autoMatch: false (never crosses as taker under orderbook-maker)
  await svc.evaluatePriceTick(PAIR_KEY, { last: '0.00000038' });
  assert.equal(placeCalls.length, 1);
  assert.equal(placeCalls[0].autoMatch, false);

  // 3. Crash-stuck 'triggered' row is reconciled on recoverStartup() and its mandate is revoked
  const crashTrig = await svc.createTrigger({
    metabotId: 1,
    sessionId: 'sess-crash',
    pair: 'SPACE/mBTC',
    mode: 'orderbook_take',
    side: 'sell',
    direction: 'gte',
    targetPrice: '0.00000060',
    amount: '100',
  });
  const crashToken = svc.store.get(crashTrig.id)!.mandateToken!;
  assert.equal(svc.store.claimForExecution(crashTrig.id, '0.00000061'), true);
  await svc.recoverStartup();
  assert.equal(svc.get(crashTrig.id)?.status, 'failed');
  assert.equal(gate.getMandateSnapshot(crashToken), null, 'recoverStartup must revoke mandate of crash-stuck triggered row');

  // 4. Cross-bot cancel refused & conditional tool creation fails closed without confirmAssetAction
  const bot1Trig = await svc.createTrigger({
    metabotId: 1,
    sessionId: 'sess-owner-1',
    pair: 'SPACE/mBTC',
    mode: 'alert',
    direction: 'lte',
    targetPrice: '0.00000030',
  });
  assert.equal(svc.cancelTrigger(bot1Trig.id, { metabotId: 2 }).ok, false);
  assert.equal(svc.get(bot1Trig.id)?.status, 'active');

  const noConfirmTools = new Map<string, (args: any) => Promise<any>>();
  buildMarketTriggerAgentTools({
    tool: (name, _d, _s, handler) => { noConfirmTools.set(name, handler); return { name }; },
    control: {
      createTrigger: (input) => svc.createTrigger(input),
      listTriggers: (metabotId, options) => svc.listByMetabot(metabotId, options),
      cancelTrigger: (id, metabotId) => svc.cancelTrigger(id, metabotId != null ? { metabotId } : undefined),
    },
    sessionId: 'sess-bot-2',
    resolveMetabotId: () => 2,
  });
  const blockedCond = await noConfirmTools.get('market_trigger_create')!({
    pair: 'SPACE/mBTC',
    mode: 'orderbook_take',
    side: 'buy',
    direction: 'lte',
    target_price: '0.00000038',
    amount: '100',
  });
  assert.equal(blockedCond.isError, true);
  assert.match(blockedCond.content[0].text, /interactive owner confirmation handler/i);

  const crossCancel = await noConfirmTools.get('market_trigger_cancel')!({ trigger_id: bot1Trig.id });
  assert.equal(crossCancel.isError, true);
  assert.match(crossCancel.content[0].text, /different MetaBot wallet/i);
  assert.equal(svc.get(bot1Trig.id)?.status, 'active');

  svc.dispose();
  db.close();
});

test('P2-12: MarketTriggerCard renders Expires At once without duplicating it when unobserved, and MarketTriggersCard catches IPC errors', async () => {
  const { readFileSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const db = await memoryDb();
  const svc = new MarketTriggerService({
    db,
    orderbookService: makeFakeOrderbookService(),
    mandateGate: new FtMandateGate(),
    enableNetworkWatchers: false,
  });
  const trig = await svc.createTrigger({
    metabotId: 1,
    sessionId: 'sess-p212',
    pair: 'SPACE/mBTC',
    mode: 'alert',
    direction: 'lte',
    targetPrice: '0.00000038',
  });
  const unobserved = { ...trig, lastObservedPrice: undefined };
  const html = renderToStaticMarkup(React.createElement(MarketTriggerCard, { data: { trigger: unobserved } }));
  const expiresCount = (html.match(/Expires At|有效期至/g) ?? []).length;
  assert.equal(expiresCount, 1, 'Expires At must appear exactly once even before the first price observation');
  assert.match(html, /Latest Observed|最近观测价/);
  assert.match(html, /Pending first check|待首次观测/);

  const listSource = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../src/renderer/components/chat/MarketTriggersCard.tsx'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  assert.equal((listSource.match(/catch \(err\)/g) ?? []).length >= 2, true, 'MarketTriggersCard must catch refresh and row-action errors');
  assert.ok(listSource.includes('setActionError('), 'MarketTriggersCard must surface action errors in UI');

  svc.dispose();
  db.close();
});
