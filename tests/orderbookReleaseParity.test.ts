import assert from 'node:assert/strict';
import Module from 'node:module';
import test from 'node:test';
import { MVC_FT_V3_TOKEN_CODEHASH } from '../src/main/libs/mvcFtV3';
import { buildMvcOrderbookAgentTools } from '../src/main/libs/mvcOrderbookAgentTools';
import { MvcOrderbookClient } from '../src/main/services/mvcOrderbookClient';
import { parseOrderbookReceiptCardFence } from '../src/renderer/components/chat/orderbookCardSyntax';

// Keep the native signer and wallet dependencies out of this in-memory test.
const require = Module.createRequire(import.meta.url);
const { mvc } = require('meta-contract');
const { MvcOrderbookService } = (() => {
  const loader = Module as typeof Module & { _load: (id: string, ...args: unknown[]) => unknown };
  const original = loader._load;
  loader._load = function (id, ...args) {
    if (id === './mvcInputSigner') {
      return { signMetabotMvcInputs: () => assert.fail('Expected the injected signer') };
    }
    return original.call(this, id, ...args);
  };
  try {
    return require('../src/main/services/mvcOrderbookService.ts') as typeof import('../src/main/services/mvcOrderbookService');
  } finally {
    loader._load = original;
  }
})();

const order = { pair: 'MC/SPACE', side: 'buy', amount: '1' };
const tokenID = 'a'.repeat(40);
const pair = {
  pairKey: MVC_FT_V3_TOKEN_CODEHASH + ':' + tokenID, tokenCodeHash: MVC_FT_V3_TOKEN_CODEHASH,
  tokenID, symbol: 'MC', quoteSymbol: 'SPACE', decimals: 8, quoteDecimals: 8,
};
const plan = {
  pairKey: pair.pairKey, side: 'buy', requestedToken: 100_000_000, filledToken: 100_000_000,
  unfilledToken: 0, avgPrice: '0.0222', totalSats: 2_220_000, totalFeeSats: 5_550,
  totalTakerSats: 2_225_550, estimatedMinerFee: 55_000,
  legs: [{ fillToken: 100_000_000, satsAmount: 2_220_000 }],
};
const txid = 'b'.repeat(64);
const OFFLINE_ADDR = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const parityTxHex = (() => {
  const ownScript = mvc.Script.buildPublicKeyHashOut(OFFLINE_ADDR);
  const tx = new mvc.Transaction();
  tx.version = 10;
  tx.addInput(
    new mvc.Transaction.Input({
      prevTxId: '11'.repeat(32),
      outputIndex: 0,
      script: mvc.Script.empty(),
      sequenceNumber: 0xffffffff,
    }),
    ownScript,
    3_000_000,
  );
  tx.addOutput(new mvc.Transaction.Output({ script: ownScript, satoshis: 750_000 }));
  return tx.uncheckedSerialize();
})();
const signRequests = [{ txIndex: 0, inputIndex: 0, txHex: parityTxHex, sigtype: 65 }];
const signatures = [{ txIndex: 0, inputIndex: 0, sig: 'stub', publicKey: 'stub' }];
// Deliberately synthetic. The server's action vocabulary is not established by this fixture.
const draft = { draftId: 'fixture-one', action: 'synthetic-action', step: 0, totalSteps: 1 };

async function take(approve: boolean, submitError = false) {
  const events: string[] = [];
  const ok = (data: unknown) => Response.json({ code: 0, data });
  const client = new MvcOrderbookClient({
    baseUrl: 'https://offline.invalid',
    fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/v1/orderbook/pairs') return ok({ pairs: [pair] });
      if (path === '/api/v1/auth/human-challenge') return ok({ challenge: 'fixture', difficulty: 1 });
      assert.equal(init?.method, 'POST');
      const body = JSON.parse(String(init?.body));
      if (path === '/api/v1/orderbook/take/quote' || path === '/api/v1/orderbook/take/prepare') {
        assert.equal(body.pairKey, pair.pairKey);
        assert.equal(body.side, 'buy');
        assert.equal(body.targetToken, plan.requestedToken);
        if (path.endsWith('/quote')) {
          events.push('quote');
          return ok(plan);
        }
        events.push('prepare');
        assert.equal(body.singleStep, true);
        assert.equal(body.takerAddress, OFFLINE_ADDR);
        assert.equal(body.maxPriceNum * 1_000_000, body.maxPriceDen * 22_866);
        return ok({ ...draft, status: 'awaiting_signature', signRequests, routePlan: plan });
      }
      assert.equal(path, '/api/v1/orderbook/take/submit');
      events.push('submit');
      assert.deepEqual(body, { draftId: draft.draftId, signatures, broadcast: true });
      if (submitError) return Response.json({ code: 400, message: 'invalid signature' }, { status: 400 });
      return ok({ ...draft, status: 'completed', txids: [txid], verified: true, broadcasted: true });
    },
  });
  const service = new MvcOrderbookService({
    client,
    metabotStore: { getMetabotById: () => ({ name: 'Fixture', mvc_address: OFFLINE_ADDR }) } as any,
    signInputs: async (_store, params) => {
      events.push('sign');
      assert.deepEqual(params, { metabotId: 17, address: OFFLINE_ADDR, signRequests });
      return { address: OFFLINE_ADDR, publicKey: 'stub', signatures };
    },
  });
  const tools = new Map<string, (args: object) => Promise<unknown>>();
  buildMvcOrderbookAgentTools({
    tool: (name, _description, _schema, handler) => tools.set(name, handler),
    sessionId: 'studio-fixture', isStudioOwnerSession: () => true,
    resolveMetabotId: session => session === 'studio-fixture' ? 17 : undefined,
    control: service,
    confirmAssetAction: async ({ toolName, details }) => {
      assert.equal(toolName, 'orderbook_take');
      assert.equal(details.pair, order.pair);
      assert.equal(details.side, order.side);
      assert.equal(details.approvedAmount, '1 MC');
      assert.equal(details.maxTotalQuote, '0.022866 SPACE');
      events.push(approve ? 'approve' : 'decline');
      return approve;
    },
  });
  const result = await tools.get('orderbook_take')!(order) as { isError?: boolean; content: { text: string }[] };
  assert.equal(!!result.isError, submitError, result.content[0].text);
  return { events, content: result.content };
}

test('Studio decline stops the 1 MC request before prepare, signing and submit', async () => {
  const { events, content } = await take(false);
  assert.deepEqual(events, ['quote', 'decline']);
  assert.match(content[0].text, /cancelled by the owner/i);
});

test('Studio approval buys 1 MC once with the release single-step default and an opaque draft action', async () => {
  const { events, content } = await take(true);
  assert.deepEqual(events, ['quote', 'approve', 'quote', 'prepare', 'sign', 'submit']);
  assert.match(content[0].text, /MARKET BUY filled 1 MC on MC\/SPACE/);
  assert.match(content[1].text, /^```orderbook-receipt-card\n/);
  const receipt = parseOrderbookReceiptCardFence(content[1].text.split('\n').slice(1, -1).join('\n'));
  assert.equal(receipt?.action, 'take');
  assert.equal(receipt?.matchedAmount, '1');
  assert.deepEqual(receipt?.txids, [txid]);
  assert.equal(receipt?.verified, true);
  assert.equal(receipt?.broadcasted, true);
});

test('a submission error after approval never creates a receipt or a second order', async () => {
  const { events, content } = await take(true, true);
  assert.deepEqual(events, ['quote', 'approve', 'quote', 'prepare', 'sign', 'submit']);
  assert.match(content[0].text, /orderbook_take failed: .*invalid signature/i);
  assert.match(content[0].text, /owner approved this call/);
  assert.equal(content.length, 1);
  assert.doesNotMatch(content[0].text, /orderbook-receipt-card|MARKET BUY filled/);
});
