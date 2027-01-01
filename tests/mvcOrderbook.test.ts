import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Module from 'node:module';

const require = Module.createRequire(import.meta.url);
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') {
    return { app: { getPreferredSystemLanguages: () => ['en-US'] } };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const {
  DEFAULT_MVC_ORDERBOOK_API_BASE,
  MvcOrderbookClient,
  applyRawPriceSlippage,
  formatHumanPriceFromRaw,
  formatRawAmount,
  formatSpreadPct,
  humanPriceToContractFraction,
  parseAmountToRaw,
  resolveCancelContractSide,
  resolveOrderbookPair,
  solveHumanPoWAsync,
  solveHumanPoWSync,
} = require('../src/main/services/mvcOrderbookClient.ts') as typeof import('../src/main/services/mvcOrderbookClient.ts');
const { MvcOrderbookService } = require('../src/main/services/mvcOrderbookService.ts') as typeof import('../src/main/services/mvcOrderbookService.ts');
const { buildMvcOrderbookAgentTools } = require('../src/main/libs/mvcOrderbookAgentTools.ts') as typeof import('../src/main/libs/mvcOrderbookAgentTools.ts');
const {
  extractEmittedNftCardFences,
  selectMissingNftCardFences,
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
const { MVC_FT_V3_TOKEN_CODEHASH } = require('../src/main/libs/mvcFtV3.ts') as typeof import('../src/main/libs/mvcFtV3.ts');
const { mvc } = require('meta-contract');
Module._load = originalLoad;

const BOT_ADDR = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const EXT_ADDR = '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH';
const MC_ID = '871ce05289f5dc9f701bd3d4008c487a6d3e5008';
const MBTC_ID = 'b1ce7fc93d7c291b8ac489057d7bfbd126ed2480';
const METAID_ID = 'dfbc332ba68f99f42ac66b3cf058acc17ef7847b';

function buildValidOrderbookV10TxHex(params: {
  ownAddress?: string;
  outputs?: Array<{ scriptBuf: Buffer; satoshis: number }>;
  inputCount?: number;
  nonce?: number;
} = {}): string {
  const addr = params.ownAddress ?? BOT_ADDR;
  const ownScript = mvc.Script.buildPublicKeyHashOut(addr).toBuffer();
  const tx = new mvc.Transaction();
  tx.version = 10;
  tx.nLockTime = params.nonce ?? 0;
  const count = params.inputCount ?? 1;
  for (let i = 0; i < count; i += 1) {
    tx.addInput(
      new mvc.Transaction.Input({
        prevTxId: `${(i + 1).toString(16).padStart(2, '0')}`.repeat(32),
        outputIndex: i,
        script: mvc.Script.empty(),
        sequenceNumber: 0xffffffff,
      }),
      mvc.Script.fromBuffer(ownScript),
      100_000,
    );
  }
  const outs = params.outputs ?? [{ scriptBuf: ownScript, satoshis: 99_000 }];
  for (const out of outs) {
    tx.addOutput(
      new mvc.Transaction.Output({
        script: mvc.Script.fromBuffer(out.scriptBuf),
        satoshis: out.satoshis,
      }),
    );
  }
  return tx.uncheckedSerialize();
}

const PAIR_MC_SPACE = {
  pairKey: `${MVC_FT_V3_TOKEN_CODEHASH}:${MC_ID}`,
  tokenCodeHash: MVC_FT_V3_TOKEN_CODEHASH,
  tokenID: MC_ID,
  symbol: 'MC',
  quoteSymbol: 'SPACE',
  decimals: 8,
  quoteDecimals: 8,
  lastPrice: '0.01',
  bestAsk: '0.0105',
  bestBid: '0.0095',
  change24hPct: '5.25',
  volume24hToken: '150000000000',
  volume24hSats: '1500000000',
  askCount: 4,
  bidCount: 3,
};

const PAIR_SPACE_MBTC = {
  pairKey: `space:${MVC_FT_V3_TOKEN_CODEHASH}:${MBTC_ID}`,
  tokenCodeHash: MVC_FT_V3_TOKEN_CODEHASH,
  tokenID: MBTC_ID,
  symbol: 'SPACE',
  quoteSymbol: 'mBTC',
  decimals: 8,
  quoteDecimals: 8,
  isSpaceBase: true,
  lastPrice: '0.0000004',
  bestAsk: '0.00000042',
  bestBid: '0.00000038',
  change24hPct: '-1.5',
  volume24hToken: '50000000000',
  volume24hSats: '20000',
  askCount: 2,
  bidCount: 2,
};

const PAIR_METAID_MBTC = {
  pairKey: `${MVC_FT_V3_TOKEN_CODEHASH}:${METAID_ID}/${MVC_FT_V3_TOKEN_CODEHASH}:${MBTC_ID}`,
  tokenCodeHash: MVC_FT_V3_TOKEN_CODEHASH,
  tokenID: METAID_ID,
  quoteTokenCodeHash: MVC_FT_V3_TOKEN_CODEHASH,
  quoteTokenID: MBTC_ID,
  symbol: 'METAID',
  quoteSymbol: 'mBTC',
  decimals: 8,
  quoteDecimals: 8,
  isTokenPair: true,
  lastPrice: '0.000001',
  bestAsk: '0.0000011',
  bestBid: '0.0000009',
  change24hPct: '0',
  volume24hToken: '10000000000',
  volume24hSats: '10000',
  askCount: 1,
  bidCount: 1,
};

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function fakeStore() {
  return {
    getMetabotById(id: number) {
      if (id !== 1) return null;
      return { id: 1, name: 'DexBot', mvc_address: BOT_ADDR };
    },
  } as any;
}

test('solveHumanPoWSync solves SHA-256 leading-zero challenges deterministically', () => {
  const challenge = 'ch_123_abc987';
  const powNonce = solveHumanPoWSync(challenge, 8);
  const digest = crypto
    .createHash('sha256')
    .update(`${challenge}:${powNonce}`)
    .digest('hex');
  assert.ok(digest.startsWith('00'), `expected digest starting with 00 (8 leading zero bits), got ${digest}`);
});

test('P1-4: solveHumanPoWAsync yields to the event loop, matches sync nonce, and honors AbortSignal', async () => {
  const challenge = 'ch_async_p1_4_test';
  const syncNonce = solveHumanPoWSync(challenge, 12);
  let timerFiredDuringSolve = false;
  const timer = setTimeout(() => { timerFiredDuringSolve = true; }, 0);
  const asyncNonce = await solveHumanPoWAsync(challenge, 12, { chunkSize: 64 });
  clearTimeout(timer);
  assert.equal(asyncNonce, syncNonce, 'async solver must produce the exact same deterministic nonce as sync');
  assert.equal(timerFiredDuringSolve, true, 'async solver must yield to the event loop between hash slices');

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => solveHumanPoWAsync(challenge, 20, { signal: controller.signal }),
    /aborted/i,
  );
});

test('contract math, pair lookup, and cancel contract-side inversion cover all 3 pair orientations', () => {
  assert.equal(
    resolveOrderbookPair('space/mbtc', [PAIR_MC_SPACE, PAIR_SPACE_MBTC, PAIR_METAID_MBTC])?.pairKey,
    PAIR_SPACE_MBTC.pairKey,
  );
  assert.equal(
    resolveOrderbookPair('METAID-mBTC', [PAIR_MC_SPACE, PAIR_SPACE_MBTC, PAIR_METAID_MBTC])?.pairKey,
    PAIR_METAID_MBTC.pairKey,
  );
  assert.equal(
    resolveOrderbookPair('MC', [PAIR_MC_SPACE, PAIR_SPACE_MBTC, PAIR_METAID_MBTC])?.pairKey,
    PAIR_MC_SPACE.pairKey,
  );

  // 0.01 SPACE per 1 MC (8/8 decimals) -> 1/100
  assert.deepEqual(humanPriceToContractFraction('0.01', 8, 8), { priceNum: '1', priceDen: '100' });
  // Different decimals: 2 quote (dec 6) per 1 base (dec 8) -> raw ratio = 2 * 10^6 / 10^8 = 1 / 50
  assert.deepEqual(humanPriceToContractFraction('2', 8, 6), { priceNum: '1', priceDen: '50' });
  assert.equal(parseAmountToRaw('12.5', 8), 1_250_000_000n);
  assert.equal(formatRawAmount('1250000000', 8, 4), '12.5');
  assert.equal(formatHumanPriceFromRaw('0.01', 8, 8), '0.01');
  assert.equal(formatSpreadPct('0.0105', '0.0095'), '9.52%');

  // FT/SPACE: ask -> ask, bid -> bid
  assert.equal(resolveCancelContractSide({ pairKey: PAIR_MC_SPACE.pairKey, side: 1, sideName: 'ask' } as any, PAIR_MC_SPACE), 'ask');
  assert.equal(resolveCancelContractSide({ pairKey: PAIR_MC_SPACE.pairKey, side: 2, sideName: 'bid' } as any, PAIR_MC_SPACE), 'bid');
  // SPACE/mBTC (isSpaceBase): canonical ask is OrderBidV2 ('bid'); canonical bid is OrderAskV3Guarded ('ask')
  assert.equal(resolveCancelContractSide({ pairKey: PAIR_SPACE_MBTC.pairKey, side: 1, sideName: 'ask', isSpaceBase: true } as any, PAIR_SPACE_MBTC), 'bid');
  assert.equal(resolveCancelContractSide({ pairKey: PAIR_SPACE_MBTC.pairKey, side: 2, sideName: 'bid', isSpaceBase: true } as any, PAIR_SPACE_MBTC), 'ask');
  // FT/FT: always 'token'
  assert.equal(resolveCancelContractSide({ pairKey: PAIR_METAID_MBTC.pairKey, side: 1, sideName: 'ask', isTokenOrder: true } as any, PAIR_METAID_MBTC), 'token');
});

test('MvcOrderbookClient defaults to metaid.market/book, filters frozen pairs, and retries 4031 with solved PoW', async () => {
  const seenHeaders: Array<Record<string, string>> = [];
  let placeAttempts = 0;

  const client = new MvcOrderbookClient({
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.endsWith('/pairs')) {
        return jsonResp({
          code: 0,
          data: {
            lastSeq: 99,
            pairs: [
              PAIR_MC_SPACE,
              // Frozen legacy MC v1 pair should be filtered out
              {
                ...PAIR_MC_SPACE,
                pairKey: `${MVC_FT_V3_TOKEN_CODEHASH}:07e4c5a9f866164108de005be81d40ccbd2e964c`,
                tokenID: '07e4c5a9f866164108de005be81d40ccbd2e964c',
              },
            ],
          },
        });
      }
      if (u.endsWith('/auth/human-challenge')) {
        return jsonResp({
          code: 0,
          data: {
            challenge: placeAttempts === 0 ? 'ch_initial_1' : 'ch_retry_2',
            difficulty: 8,
            expiresIn: 120,
          },
        });
      }
      if (u.endsWith('/place/prepare')) {
        placeAttempts += 1;
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        seenHeaders.push(hdrs);
        if (placeAttempts === 1) {
          return jsonResp({ code: 4031, message: 'human verification required' }, 403);
        }
        return jsonResp({
          code: 0,
          data: { draftId: 'draft_ok', status: 'awaiting_signature', signRequests: [] },
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    },
  });

  assert.equal(client.getBaseUrl(), DEFAULT_MVC_ORDERBOOK_API_BASE);
  const { pairs } = await client.fetchPairs();
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].symbol, 'MC');

  const draft = await client.preparePlace({
    side: 'ask',
    makerAddress: BOT_ADDR,
    tokenCodeHash: MVC_FT_V3_TOKEN_CODEHASH,
    tokenID: MC_ID,
    tokenAmount: '100000000',
    priceNum: '1',
    priceDen: '100',
    minFillAmount: '100000000',
  });
  assert.equal(draft.draftId, 'draft_ok');
  assert.equal(placeAttempts, 2);
  assert.equal(seenHeaders[0]['X-PoW-Challenge'], 'ch_initial_1');
  assert.equal(seenHeaders[1]['X-PoW-Challenge'], 'ch_retry_2');
  assert.ok(seenHeaders[1]['X-PoW-Nonce']);
});

test('MvcOrderbookService quotes SPACE/mBTC fee in SPACE and handles crossing + resting limit placement & multi-step signing', async () => {
  const preparedPlaces: any[] = [];
  const preparedTakes: any[] = [];
  let finalizeStep = 0;

  const client = new MvcOrderbookClient({
    fetchImpl: async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (u.endsWith('/pairs')) {
        return jsonResp({ code: 0, data: { lastSeq: 10, pairs: [PAIR_MC_SPACE, PAIR_SPACE_MBTC, PAIR_METAID_MBTC] } });
      }
      if (u.endsWith('/take/quote')) {
        if (body.pairKey === PAIR_SPACE_MBTC.pairKey) {
          return jsonResp({
            code: 0,
            data: {
              side: 'buy',
              requestedToken: body.targetToken,
              filledToken: body.targetToken,
              unfilledToken: 0,
              totalSats: 400,
              totalFeeSats: 200000,
              totalTakerSats: 400,
              avgPrice: '0.0000004',
              estimatedMinerFee: 1200,
              legs: [{ orderOutpoint: 'tx1:0', fillToken: body.targetToken }],
            },
          });
        }
        // MC/SPACE crossing quote fills 40 MC out of 100 MC on first pass, 0 on second
        if (preparedTakes.length === 0) {
          return jsonResp({
            code: 0,
            data: {
              side: 'buy',
              requestedToken: body.targetToken,
              filledToken: 4_000_000_000,
              unfilledToken: 6_000_000_000,
              totalSats: 40_000_000,
              totalFeeSats: 80_000,
              totalTakerSats: 40_080_000,
              avgPrice: '0.01',
              estimatedMinerFee: 1500,
              legs: [{ orderOutpoint: 'ask1:0', fillToken: 4_000_000_000 }],
            },
          });
        }
        return jsonResp({ code: 400, message: 'no available sell liquidity' }, 400);
      }
      if (u.endsWith('/auth/human-challenge')) {
        return jsonResp({ code: 0, data: { challenge: 'ch_svc_1', difficulty: 8, expiresIn: 120 } });
      }
      if (u.endsWith('/take/prepare')) {
        preparedTakes.push(body);
        return jsonResp({
          code: 0,
          data: {
            draftId: 'take_draft_1',
            status: 'awaiting_signature',
            signRequests: [{ id: 's1', txHex: buildValidOrderbookV10TxHex({ nonce: 1 }), inputIndex: 0, sigtype: 0x41 }],
            routePlan: {
              filledToken: 4_000_000_000,
              totalSats: 40_000_000,
              totalFeeSats: 80_000,
              totalTakerSats: 40_080_000,
              avgPrice: '0.01',
              legs: [{ orderOutpoint: 'ask1:0' }],
            },
          },
        });
      }
      if (u.endsWith('/take/submit')) {
        return jsonResp({
          code: 0,
          data: { status: 'completed', txids: ['tx_take_1'], verified: true, broadcasted: true },
        });
      }
      if (u.endsWith('/place/prepare')) {
        preparedPlaces.push(body);
        finalizeStep = 0;
        return jsonResp({
          code: 0,
          data: {
            draftId: 'place_draft_1',
            status: 'awaiting_signature',
            signRequests: [{ id: 'p1', txHex: buildValidOrderbookV10TxHex({ nonce: 2 }), inputIndex: 0, sigtype: 0x41 }],
          },
        });
      }
      if (u.endsWith('/place/submit')) {
        finalizeStep += 1;
        if (finalizeStep === 1) {
          return jsonResp({
            code: 0,
            data: {
              status: 'awaiting_signature',
              signRequests: [{ id: 'p2', txHex: buildValidOrderbookV10TxHex({ inputCount: 2, nonce: 3 }), inputIndex: 1, sigtype: 0x41 }],
            },
          });
        }
        return jsonResp({
          code: 0,
          data: { status: 'completed', txids: ['tx_place_1'], verified: true, broadcasted: true },
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    },
  });

  const signedCalls: number[] = [];
  const service = new MvcOrderbookService({
    metabotStore: fakeStore(),
    client,
    batchDelayMs: 0,
    signInputs: async (_store, params) => {
      const reqs = params.signRequests as any[];
      signedCalls.push(reqs.length);
      return {
        address: BOT_ADDR,
        signatures: reqs.map((r) => ({ id: r.id, sig: '3044', pubKey: '02ab' })),
      } as any;
    },
  });

  // 1. SPACE/mBTC quote uses SPACE for feeSymbol
  const spaceQuote = await service.quoteTake({ pair: 'SPACE/mBTC', side: 'buy', amount: '10' });
  assert.equal(spaceQuote.feeSymbol, 'SPACE');
  assert.equal(spaceQuote.feeQuote, '0.002');
  assert.equal(spaceQuote.legsCount, 1);

  // 2. Crossing + resting MC/SPACE limit buy (100 MC @ 0.01 SPACE -> 40 MC matched + 60 MC resting OrderBidV3)
  const receipt = await service.placeLimitOrder({
    metabotId: 1,
    pair: 'MC/SPACE',
    side: 'buy',
    price: '0.01',
    amount: '100',
    autoMatch: true,
  });
  assert.equal(receipt.action, 'place');
  assert.equal(receipt.contractType, 'OrderBidV3');
  assert.equal(receipt.matchedAmount, '40');
  assert.equal(receipt.restingAmount, '60');
  assert.deepEqual(receipt.txids, ['tx_take_1', 'tx_place_1']);
  assert.equal(preparedPlaces.length, 1);
  assert.equal(preparedPlaces[0].side, 'bid');
  assert.equal(preparedPlaces[0].spendSats, '60000000'); // 60 MC * 0.01 SPACE = 0.6 SPACE
  assert.equal(signedCalls.length, 3, '1 take sign + 2 multi-step place signs');

  // 3. SPACE/mBTC resting buy (autoMatch=false) -> OrderAskV3Guarded with inverted priceNum/priceDen
  const spacePlace = await service.placeLimitOrder({
    metabotId: 1,
    pair: 'SPACE/mBTC',
    side: 'buy',
    price: '0.0000005',
    amount: '100',
    autoMatch: false,
  });
  assert.equal(spacePlace.contractType, 'OrderAskV3Guarded');
  const lastSpacePayload = preparedPlaces[preparedPlaces.length - 1];
  assert.equal(lastSpacePayload.side, 'ask');
  assert.equal(lastSpacePayload.priceNum, '2000000');
  assert.equal(lastSpacePayload.priceDen, '1');

  // 4. METAID/mBTC resting buy (autoMatch=false) -> OrderTokenV3 selling quoteToken with inverted priceNum/priceDen
  const ftPairPlace = await service.placeLimitOrder({
    metabotId: 1,
    pair: 'METAID/mBTC',
    side: 'buy',
    price: '0.000002',
    amount: '50',
    autoMatch: false,
  });
  assert.equal(ftPairPlace.contractType, 'OrderTokenV3');
  const lastFtPayload = preparedPlaces[preparedPlaces.length - 1];
  assert.equal(lastFtPayload.side, 'token');
  assert.equal(lastFtPayload.sellTokenID, MBTC_ID);
  assert.equal(lastFtPayload.buyTokenID, METAID_ID);
  assert.equal(lastFtPayload.priceNum, '500000');
  assert.equal(lastFtPayload.priceDen, '1');
});

test('MvcOrderbookService market order enforces raw price bound and confirmed max total quote cap before signing', async () => {
  assert.deepEqual(applyRawPriceSlippage('0.01', 300, 'up'), { priceNum: '103', priceDen: '10000' });
  assert.deepEqual(applyRawPriceSlippage('0.01', 300, 'down'), { priceNum: '97', priceDen: '10000' });
  assert.equal(applyRawPriceSlippage('not-a-price', 300, 'up'), null);

  let signed = 0;
  const prepared: any[] = [];
  const client = new MvcOrderbookClient({
    fetchImpl: async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (u.endsWith('/pairs')) {
        return jsonResp({ code: 0, data: { lastSeq: 1, pairs: [PAIR_MC_SPACE] } });
      }
      if (u.endsWith('/auth/human-challenge')) {
        return jsonResp({ code: 0, data: { challenge: 'ch_cap_1', difficulty: 8, expiresIn: 120 } });
      }
      if (u.endsWith('/take/quote')) {
        return jsonResp({
          code: 0,
          data: {
            side: 'buy',
            requestedToken: body.targetToken,
            filledToken: body.targetToken,
            unfilledToken: 0,
            totalSats: 100000,
            totalFeeSats: 1000,
            totalTakerSats: 100000,
            avgPrice: '0.01',
            estimatedMinerFee: 1200,
            legs: [{ orderOutpoint: 'tx1:0', orderTxid: 'tx1', orderVout: 0, makerAddr: BOT_ADDR, priceNum: 1, priceDen: 100, price: '0.01', fillToken: body.targetToken, satsAmount: 100000, feeSats: 1000, netTakerSats: 100000, isPartial: false, remainAfter: 0 }],
          },
        });
      }
      if (u.endsWith('/take/prepare')) {
        prepared.push(body);
        return jsonResp({
          code: 0,
          data: {
            draftId: 'cap_draft_1',
            status: 'awaiting_signature',
            signRequests: [{ id: 's1', txHex: 'aa', inputIndex: 0 }],
            routePlan: {
              filledToken: body.targetToken,
              totalSats: 110000,
              totalFeeSats: 1000,
              totalTakerSats: 111000,
              avgPrice: '0.011',
              legs: [{ orderOutpoint: 'tx1:0' }],
            },
          },
        });
      }
      throw new Error(`unexpected request ${u}`);
    },
  });
  const service = new MvcOrderbookService({
    metabotStore: fakeStore(),
    client,
    getFeeRate: () => 1,
    signInputs: async () => {
      signed += 1;
      return { address: BOT_ADDR, publicKey: '02' + '11'.repeat(32), signatures: [{ txIndex: 0, inputIndex: 0, sig: '30', publicKey: '02' }] };
    },
  });

  await assert.rejects(
    () => service.executeMarketOrder({
      metabotId: 1,
      pair: 'MC/SPACE',
      side: 'buy',
      amount: '100',
      priceBoundRaw: { kind: 'max', priceNum: '103', priceDen: '10000' },
      maxTotalQuoteRaw: '105000',
    }),
    /exceed the confirmed max quote total/,
  );
  assert.equal(signed, 0, 'an over-cap draft must be rejected before any signature is produced');
  assert.equal(prepared.length, 1, 'prepare was called with the raw price bound');
  assert.equal(prepared[0].maxPriceNum, 103);
  assert.equal(prepared[0].maxPriceDen, 10000);
});

test('MvcOrderbookService cancelOrder inverts isSpaceBase side and refundFillers batches 5 escrows into 2 txs', async () => {
  const cancelBodies: any[] = [];
  const refundBodies: any[] = [];

  const client = new MvcOrderbookClient({
    fetchImpl: async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (u.endsWith('/pairs')) {
        return jsonResp({ code: 0, data: { lastSeq: 1, pairs: [PAIR_SPACE_MBTC] } });
      }
      if (u.includes('/orders?')) {
        return jsonResp({
          code: 0,
          data: {
            orders: [
              {
                txid: 'a'.repeat(64),
                vout: 0,
                outpoint: `${'a'.repeat(64)}:0`,
                pairKey: PAIR_SPACE_MBTC.pairKey,
                tokenCodeHash: MVC_FT_V3_TOKEN_CODEHASH,
                tokenID: MBTC_ID,
                isSpaceBase: true,
                side: 1,
                sideName: 'ask',
                makerAddress: BOT_ADDR,
                price: '0.0000004',
                remainToken: '1000000000',
                remainSats: '400',
                status: 'open',
              },
            ],
          },
        });
      }
      if (u.includes('/refund/list?')) {
        return jsonResp({
          code: 0,
          data: {
            items: Array.from({ length: 5 }, (_, idx) => ({
              kind: idx % 2 === 0 ? 'bid_filler' : 'token_filler',
              fillerTxid: `${idx}`.repeat(64),
              fillerVout: 0,
              tokenTxid: 'f'.repeat(64),
              tokenVout: 1,
              tokenCodeHash: MVC_FT_V3_TOKEN_CODEHASH,
              tokenID: MC_ID,
              tokenSymbol: 'MC',
              tokenDecimals: 8,
              tokenAmount: '100000000',
            })),
          },
        });
      }
      if (u.endsWith('/auth/human-challenge')) {
        return jsonResp({ code: 0, data: { challenge: 'ch_svc_2', difficulty: 8, expiresIn: 120 } });
      }
      if (u.endsWith('/cancel/prepare')) {
        cancelBodies.push(body);
        return jsonResp({
          code: 0,
          data: { draftId: 'c_1', status: 'awaiting_signature', signRequests: [{ id: 'cs1', txHex: buildValidOrderbookV10TxHex({ nonce: 11 }), inputIndex: 0, sigtype: 0x41 }] },
        });
      }
      if (u.endsWith('/cancel/submit')) {
        return jsonResp({ code: 0, data: { status: 'completed', txids: ['tx_cancel_1'], verified: true, broadcasted: true } });
      }
      if (u.endsWith('/refund/prepare')) {
        refundBodies.push(body);
        return jsonResp({
          code: 0,
          data: { draftId: `r_${refundBodies.length}`, status: 'awaiting_signature', signRequests: [{ id: 'rs1', txHex: buildValidOrderbookV10TxHex({ nonce: 20 + refundBodies.length }), inputIndex: 0, sigtype: 0x41 }] },
        });
      }
      if (u.endsWith('/refund/submit')) {
        return jsonResp({
          code: 0,
          data: { status: 'completed', txids: [`tx_refund_${refundBodies.length}`], verified: true, broadcasted: true },
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    },
  });

  const service = new MvcOrderbookService({
    metabotStore: fakeStore(),
    client,
    batchDelayMs: 0,
    signInputs: async (_s, p) => ({
      address: BOT_ADDR,
      signatures: (p.signRequests as any[]).map((r) => ({ id: r.id, sig: '30', pubKey: '02' })),
    }) as any,
  });

  const cancelReceipt = await service.cancelOrder({ metabotId: 1, outpoint: `${'a'.repeat(64)}:0` });
  assert.equal(cancelReceipt.action, 'cancel');
  assert.equal(cancelBodies[0].side, 'bid', 'SPACE/mBTC canonical ask must cancel via OrderBidV2 side=bid');
  assert.deepEqual(cancelReceipt.txids, ['tx_cancel_1']);

  const refundReceipt = await service.refundFillers({ metabotId: 1 });
  assert.equal(refundReceipt.action, 'refund');
  assert.equal(refundReceipt.refundedItemsCount, 5);
  assert.equal(refundReceipt.refundSummary, '5 MC');
  assert.equal(refundBodies.length, 2);
  assert.equal(refundBodies[0].items.length, 4);
  assert.equal(refundBodies[1].items.length, 1);
  assert.deepEqual(refundReceipt.txids, ['tx_refund_1', 'tx_refund_2']);
});

test('buildMvcOrderbookAgentTools enforces owner confirmation on writes and emits backstop-captured cards', async () => {
  const calls: string[] = [];
  let confirmDecision = false;
  let lastMarketOrderInput: any = null;
  let lastConfirmation: any = null;

  const mockControl: any = {
    listPairs: async () => ({ pairs: [PAIR_MC_SPACE, PAIR_SPACE_MBTC], lastSeq: 1, fetchedAt: 1_700_000_000_000 }),
    getPairDetail: async () => ({
      pair: PAIR_MC_SPACE,
      pairLabel: 'MC/SPACE',
      baseSymbol: 'MC',
      quoteSymbol: 'SPACE',
      baseDecimals: 8,
      quoteDecimals: 8,
      depth: { pairKey: PAIR_MC_SPACE.pairKey, asks: [], bids: [], updatedAt: 1_700_000_000 },
      asks: [{ price: '0.0105', tokenAmount: '1000000000', satsTotal: '10500000', orderCount: 1, cumulativeToken: '1000000000', humanPrice: '0.0105', humanBase: '10', humanQuote: '0.105' }],
      bids: [{ price: '0.0095', tokenAmount: '2000000000', satsTotal: '19000000', orderCount: 1, cumulativeToken: '2000000000', humanPrice: '0.0095', humanBase: '20', humanQuote: '0.19' }],
      trades: [],
      lastPriceHuman: '0.01',
      bestBidHuman: '0.0095',
      bestAskHuman: '0.0105',
      spreadPct: '10.53%',
      volume24hBase: '1500',
      volume24hQuote: '15',
    }),
    quoteTake: async () => ({
      pair: PAIR_MC_SPACE,
      pairLabel: 'MC/SPACE',
      side: 'buy',
      requestedAmount: '10',
      plan: { avgPrice: '0.01', requestedToken: 1000000000, filledToken: 1000000000 },
      filledBase: '10',
      unfilledBase: '0',
      avgPriceHuman: '0.0105',
      totalQuote: '0.105',
      feeQuote: '0.00021',
      feeSymbol: 'SPACE',
      netTakerQuote: '0.10521',
      estimatedMinerFeeSats: 1200,
      legsCount: 1,
    }),
    getMyOrders: async () => ({
      metabotId: 1,
      botName: 'DexBot',
      address: BOT_ADDR,
      orders: [],
      refundableFillers: [],
    }),
    placeLimitOrder: async () => {
      calls.push('placeLimitOrder');
      return {
        action: 'place',
        pairKey: PAIR_MC_SPACE.pairKey,
        pairLabel: 'MC/SPACE',
        baseSymbol: 'MC',
        quoteSymbol: 'SPACE',
        side: 'buy',
        contractType: 'OrderBidV2',
        limitPrice: '0.0095',
        requestedAmount: '10',
        matchedAmount: '0',
        restingAmount: '10',
        totalQuote: '0.095',
        txids: ['tx_place_approved'],
        verified: true,
        broadcasted: true,
        address: BOT_ADDR,
        botName: 'DexBot',
      };
    },
    executeMarketOrder: async (input: any) => {
      calls.push('executeMarketOrder');
      lastMarketOrderInput = input;
      return {
        action: 'take',
        pairKey: PAIR_MC_SPACE.pairKey,
        pairLabel: 'MC/SPACE',
        baseSymbol: 'MC',
        quoteSymbol: 'SPACE',
        side: 'buy',
        contractType: 'OrderAskV3Guarded',
        avgPrice: '0.0101',
        requestedAmount: '10',
        matchedAmount: '10',
        totalQuote: '0.101',
        feeQuote: '0.0002',
        feeSymbol: 'SPACE',
        legsCount: 1,
        txids: ['tx_take_approved'],
        verified: true,
        broadcasted: true,
        address: BOT_ADDR,
        botName: 'DexBot',
      };
    },
    cancelOrder: async () => {
      calls.push('cancelOrder');
      throw new Error('should not be called');
    },
    refundFillers: async () => {
      calls.push('refundFillers');
      throw new Error('should not be called');
    },
  };

  const toolsMap = new Map<string, (args: any) => Promise<any>>();
  buildMvcOrderbookAgentTools({
    tool: (name, _desc, _schema, handler) => {
      toolsMap.set(name, handler);
      return { name };
    },
    control: mockControl,
    sessionId: 'sess-1',
    resolveMetabotId: () => 1,
    confirmAssetAction: async (info: any) => { lastConfirmation = info; return confirmDecision; },
  });

  assert.deepEqual(
    [...toolsMap.keys()].sort(),
    [
      'orderbook_cancel',
      'orderbook_cancel_all',
      'orderbook_depth',
      'orderbook_my_orders',
      'orderbook_my_trades',
      'orderbook_pairs',
      'orderbook_place',
      'orderbook_quote',
      'orderbook_refund',
      'orderbook_take',
    ],
  );

  // Read tool emits card captured by turn backstop
  const pairsRes = await toolsMap.get('orderbook_pairs')!({});
  const pairsText = pairsRes.content.map((c: any) => c.text).join('\n');
  const pairsFences = extractEmittedNftCardFences('orderbook_pairs', pairsText);
  assert.equal(pairsFences.length, 1);
  assert.equal(pairsFences[0].tag, 'orderbook-pairs-card');
  assert.equal(selectMissingNftCardFences(pairsFences, ['Summary without card']).length, 1);

  // Declined write blocks control execution
  confirmDecision = false;
  const declinedTake = await toolsMap.get('orderbook_take')!({ pair: 'MC/SPACE', side: 'buy', amount: '10' });
  assert.match(declinedTake.content[0].text, /cancelled by the owner/i);
  assert.equal(calls.length, 0);
  assert.match(String(lastConfirmation?.summaryEn || ''), /slippage|bounded/i);
  assert.match(String(lastConfirmation?.summaryEn || ''), /max total/i);
  assert.equal(lastConfirmation?.details?.priceGuard, 'slippage ±3%');

  // Approved write executes and emits receipt card captured by backstop
  confirmDecision = true;
  const approvedPlace = await toolsMap.get('orderbook_place')!({
    pair: 'MC/SPACE',
    side: 'buy',
    price: '0.0095',
    amount: '10',
    auto_match: false,
  });
  assert.deepEqual(calls, ['placeLimitOrder']);
  const receiptText = approvedPlace.content.map((c: any) => c.text).join('\n');
  const receiptFences = extractEmittedNftCardFences('orderbook_place', receiptText);
  assert.equal(receiptFences.length, 1);
  assert.equal(receiptFences[0].tag, 'orderbook-receipt-card');

  // Approved take carries the host-derived slippage bound and max total cap
  const approvedTake = await toolsMap.get('orderbook_take')!({ pair: 'MC/SPACE', side: 'buy', amount: '10' });
  assert.deepEqual(calls, ['placeLimitOrder', 'executeMarketOrder']);
  assert.equal(lastMarketOrderInput?.priceBoundRaw?.kind, 'max');
  assert.equal(lastMarketOrderInput?.priceBoundRaw?.priceNum, '103');
  assert.equal(lastMarketOrderInput?.priceBoundRaw?.priceDen, '10000');
  assert.equal(lastMarketOrderInput?.maxTotalQuoteRaw, '10300000');
  const takeText = approvedTake.content.map((c: any) => c.text).join('\n');
  assert.match(takeText, /Filled|Market BUY/i);
});

test('tool capability registry, mobile expansion patterns, and prompts register all MVC Orderbook V3 DEX tools', () => {
  const reads = ['orderbook_pairs', 'orderbook_depth', 'orderbook_quote', 'orderbook_my_orders', 'orderbook_my_trades'];
  const writes = ['orderbook_place', 'orderbook_take', 'orderbook_cancel', 'orderbook_cancel_all', 'orderbook_refund'];

  for (const name of [...reads, ...writes]) {
    assert.equal(TOOL_CAPABILITY_REGISTRY.get(name)?.domain, 'financial', `${name} must live in financial domain`);
  }
  for (const name of reads) {
    assert.equal(CROSS_USER_FINANCE_OWN_READ_TOOLS.has(name), true, `${name} stays personal read`);
    assert.equal(isCrossUserTool(name), false, `${name} is not cross-user`);
  }
  for (const name of writes) {
    assert.equal(isCrossUserTool(name), false, `${name} write is open on iOS TestFlight under CR-MARKET-001`);
  }

  assert.ok(detectMobileToolExpansions('查一下 SPACE/mBTC 深度').includes('financial'));
  assert.ok(detectMobileToolExpansions('在 DEX 挂个限价买单').includes('financial'));

  const desktopOwner = buildOwnerInteractionPrompt({
    surface: 'desktop_studio',
    presentation: 'projector_right_pane',
    hasOwnerUpdate: true,
    hasProjector: true,
    hasDesktopBrowser: true,
    hasWebSearch: true,
  });
  assert.match(desktopOwner, /orderbook_pairs/);
  assert.match(desktopOwner, /orderbook-depth-card/);

  const slimMobileOwner = buildOwnerInteractionPrompt({
    surface: 'mobile_cloud',
    presentation: 'mobile_phone',
    hasOwnerUpdate: true,
    hasProjector: false,
    hasDesktopBrowser: false,
    hasWebSearch: true,
    mobileExpansions: [],
  });
  assert.doesNotMatch(slimMobileOwner, /orderbook_pairs/);

  assert.match(buildProjectorModePrompt(), /orderbook-receipt-card/);
  assert.match(buildMobileModePrompt({ includeSharedOwnerRules: false }), /orderbook-\*-card/);
});

test('Orderbook V3 hardening: scientific notation slippage, risk sentinel TAINTED block, signRequest address binding, cancelAllOrders and getMyTrades', async () => {
  // 1. Scientific notation price string (e.g. SPACE/mBTC 4e-7) expands cleanly
  const sciSlip = applyRawPriceSlippage('4e-7', 300, 'up');
  assert.ok(sciSlip, 'applyRawPriceSlippage should accept scientific notation');
  assert.equal(BigInt(sciSlip.priceNum) * 10_000_000_000n / BigInt(sciSlip.priceDen), 4120n);

  // 2. MVC Risk Sentinel TAINTED blocks before prepare/sign
  let prepareCalled = false;
  const taintedClient = new MvcOrderbookClient({
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/api/risk/check')) {
        return jsonResp({ code: 0, data: { riskLevel: 'TAINTED', isHackerFunds: true, reason: 'Matched tainted seed' } });
      }
      if (u.endsWith('/pairs')) {
        return jsonResp({ code: 0, data: { lastSeq: 1, pairs: [PAIR_MC_SPACE] } });
      }
      prepareCalled = true;
      return jsonResp({ code: 0, data: {} });
    },
  });
  const taintedSvc = new MvcOrderbookService({
    metabotStore: fakeStore(),
    client: taintedClient,
    batchDelayMs: 0,
  });
  await assert.rejects(
    () => taintedSvc.placeLimitOrder({ metabotId: 1, pair: 'MC/SPACE', side: 'buy', price: '0.01', amount: '10', autoMatch: false }),
    /RISK_TAINTED/,
  );
  assert.equal(prepareCalled, false, 'TAINTED address must block before prepare/sign');

  // 3. Pre-sign signRequest.address mismatch refuses to sign
  let signCalled = false;
  const mismatchClient = new MvcOrderbookClient({
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/api/risk/check')) {
        return jsonResp({ code: 0, data: { riskLevel: 'CLEAN', isHackerFunds: false } });
      }
      if (u.endsWith('/pairs')) {
        return jsonResp({ code: 0, data: { lastSeq: 1, pairs: [PAIR_MC_SPACE] } });
      }
      if (u.endsWith('/auth/human-challenge')) {
        return jsonResp({ code: 0, data: { challenge: 'ch_mm', difficulty: 4, expiresIn: 120 } });
      }
      if (u.endsWith('/place/prepare')) {
        return jsonResp({
          code: 0,
          data: {
            draftId: 'd_mm',
            action: 'place',
            status: 'awaiting_signature',
            signRequests: [{ id: 's1', address: '1AttackerAddrDifferentFromWallet', txHex: '00', inputIndex: 0 }],
          },
        });
      }
      return jsonResp({ code: 0, data: {} });
    },
  });
  const mismatchSvc = new MvcOrderbookService({
    metabotStore: fakeStore(),
    client: mismatchClient,
    batchDelayMs: 0,
    signInputs: async () => {
      signCalled = true;
      return { address: BOT_ADDR, signatures: [] } as any;
    },
  });
  await assert.rejects(
    () => mismatchSvc.placeLimitOrder({ metabotId: 1, pair: 'MC/SPACE', side: 'buy', price: '0.01', amount: '10', autoMatch: false }),
    /signRequest address mismatch/,
  );
  assert.equal(signCalled, false, 'Must refuse to sign inputs targeting a foreign address');

  // 4. getMyTrades filters to own maker/taker fills and aggregates volume
  const tradesClient = new MvcOrderbookClient({
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.endsWith('/pairs')) {
        return jsonResp({ code: 0, data: { lastSeq: 1, pairs: [PAIR_MC_SPACE] } });
      }
      if (u.includes('/trades')) {
        return jsonResp({
          code: 0,
          data: {
            trades: [
              { txid: '1'.repeat(64), side: 'buy', price: '0.01', fillToken: 5000000000, satsAmount: 50000000, tradeTime: 1700000001, takerAddr: BOT_ADDR, makerAddr: '1Other' },
              { txid: '2'.repeat(64), side: 'buy', price: '0.01', fillToken: 2000000000, satsAmount: 20000000, tradeTime: 1700000002, takerAddr: '1Other', makerAddr: BOT_ADDR },
              { txid: '3'.repeat(64), side: 'sell', price: '0.01', fillToken: 9000000000, satsAmount: 90000000, tradeTime: 1700000003, takerAddr: '1OtherA', makerAddr: '1OtherB' },
            ],
          },
        });
      }
      return jsonResp({ code: 0, data: {} });
    },
  });
  const tradesSvc = new MvcOrderbookService({ metabotStore: fakeStore(), client: tradesClient, batchDelayMs: 0 });
  const myTrades = await tradesSvc.getMyTrades({ metabotId: 1, pair: 'MC/SPACE' });
  assert.equal(myTrades.trades.length, 2);
  assert.equal(myTrades.trades[0].mySide, 'buy');
  assert.equal(myTrades.trades[1].mySide, 'sell'); // maker opposite of taker buy
  assert.equal(myTrades.totalBaseVolume, '70');
  assert.equal(myTrades.totalQuoteVolume, '0.7');
});

test('MvcOrderbookService pre-sign raw tx audit blocks unsafe sigtype, external drain on place/cancel, SPACE overspend, and isolated chain writes', async () => {
  const { auditOrderbookSignStep } = require('../src/main/services/mvcOrderbookService.ts') as typeof import('../src/main/services/mvcOrderbookService.ts');
  const ownScript = mvc.Script.buildPublicKeyHashOut(BOT_ADDR).toBuffer();
  const extScript = mvc.Script.buildPublicKeyHashOut(EXT_ADDR).toBuffer();

  // 1. Rejects SIGHASH_NONE|FORKID (0x42)
  assert.throws(
    () => auditOrderbookSignStep({
      kind: 'place',
      mvcAddress: BOT_ADDR,
      signRequests: [{ id: 'bad-sig', txHex: buildValidOrderbookV10TxHex(), inputIndex: 0, sigtype: 0x42 }],
      maxNonSelfOutflowSats: 1_000_000n,
      allowExternalDirectPayment: false,
      state: { seenTxHex: new Set(), cumulativeNonSelfOutflowSats: 0n, cumulativeNetBotSpendSats: 0n },
    }),
    /unsupported or unsafe sigtype/,
  );

  // 2. Rejects external P2PKH output on cancel
  const evilCancelHex = buildValidOrderbookV10TxHex({
    outputs: [
      { scriptBuf: extScript, satoshis: 50_000 },
      { scriptBuf: ownScript, satoshis: 40_000 },
    ],
  });
  assert.throws(
    () => auditOrderbookSignStep({
      kind: 'cancel',
      mvcAddress: BOT_ADDR,
      signRequests: [{ id: 'evil-cancel', txHex: evilCancelHex, inputIndex: 0, sigtype: 0x41 }],
      maxNonSelfOutflowSats: 100_000n,
      allowExternalDirectPayment: false,
      state: { seenTxHex: new Set(), cumulativeNonSelfOutflowSats: 0n, cumulativeNetBotSpendSats: 0n },
    }),
    /unauthorized external destination/,
  );

  // 3. Rejects cumulative SPACE overspend across multi-step taker rounds
  const takeStep1 = buildValidOrderbookV10TxHex({
    nonce: 101,
    outputs: [
      { scriptBuf: extScript, satoshis: 800_000 },
      { scriptBuf: ownScript, satoshis: 100_000 },
    ],
  });
  const takeStep2 = buildValidOrderbookV10TxHex({
    nonce: 102,
    outputs: [
      { scriptBuf: extScript, satoshis: 800_000 },
      { scriptBuf: ownScript, satoshis: 100_000 },
    ],
  });
  const state = { seenTxHex: new Set<string>(), cumulativeNonSelfOutflowSats: 0n, cumulativeNetBotSpendSats: 0n };
  auditOrderbookSignStep({
    kind: 'take',
    mvcAddress: BOT_ADDR,
    signRequests: [{ id: 't1', txHex: takeStep1, inputIndex: 0, sigtype: 0x41 }],
    maxNonSelfOutflowSats: 1_000_000n,
    allowExternalDirectPayment: true,
    state,
  });
  assert.throws(
    () => auditOrderbookSignStep({
      kind: 'take',
      mvcAddress: BOT_ADDR,
      signRequests: [{ id: 't2', txHex: takeStep2, inputIndex: 0, sigtype: 0x41 }],
      maxNonSelfOutflowSats: 1_000_000n,
      allowExternalDirectPayment: true,
      state,
    }),
    /exceeds pre-sign safety ceiling/,
  );

  // 4. Rejects miner-fee burn attack where bot input has zero change output
  assert.throws(
    () => auditOrderbookSignStep({
      kind: 'cancel',
      mvcAddress: BOT_ADDR,
      signRequests: [{ id: 'burn', txHex: buildValidOrderbookV10TxHex({ outputs: [{ scriptBuf: ownScript, satoshis: 1000 }] }), inputIndex: 0, sigtype: 0x41, satoshis: 50_000_000 }],
      maxNonSelfOutflowSats: 100_000n,
      allowExternalDirectPayment: false,
      state: { seenTxHex: new Set(), cumulativeNonSelfOutflowSats: 0n, cumulativeNetBotSpendSats: 0n },
    }),
    /cumulative net wallet SPACE spend/,
  );
});
