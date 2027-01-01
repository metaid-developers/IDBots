import test from 'node:test';
import assert from 'node:assert/strict';
import * as bitcoin from 'bitcoinjs-lib';
import Module from 'node:module';

const require = Module.createRequire(import.meta.url);
const { Mrc20MarketClient } = require('../dist-electron/main/services/mrc20MarketClient.js');
const {
  Mrc20MarketService,
  validateTakerPsbt,
  filterSafePaymentUtxos,
  SIGHASH_SINGLE_ANYONECANPAY,
} = require('../dist-electron/main/services/mrc20MarketService.js');
const { TokenOrderWatcher } = require('../dist-electron/main/services/tokenOrderWatcher.js');
const { registerFtActiveOrder } = require('../dist-electron/main/services/ftOrderStore.js');
const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SELLER_P2WPKH = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const BUYER_P2WPKH = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
const SELLER_P2PKH = '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH';
const ATTACKER_ADDR = 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh';
const DUMMY_TXID = '11'.repeat(32);
const ASSET_TXID = '22'.repeat(32);
const PAY_TXID = '33'.repeat(32);
const TICK_ID = `${'aa'.repeat(32)}i0`;

function buildDummyRawTx(outputAddress: string, satoshis: number): string {
  const tx = new bitcoin.Transaction();
  tx.version = 2;
  tx.addInput(Buffer.from('44'.repeat(32), 'hex'), 0);
  tx.addOutput(bitcoin.address.toOutputScript(outputAddress, bitcoin.networks.bitcoin), satoshis);
  return tx.toHex();
}

function buildValidTakerPsbtHex(params: {
  sellerAddress?: string;
  priceAmount?: number;
  assetTxId?: string;
  assetVout?: number;
  buyerAddress?: string;
  omitBuyerAssetOut?: boolean;
} = {}): string {
  const psbt = new bitcoin.Psbt({ network: bitcoin.networks.bitcoin });
  const seller = params.sellerAddress ?? SELLER_P2WPKH;
  const buyer = params.buyerAddress ?? BUYER_P2WPKH;
  const price = params.priceAmount ?? 50_000;
  const sellerScript = bitcoin.address.toOutputScript(seller, bitcoin.networks.bitcoin);
  const buyerScript = bitcoin.address.toOutputScript(buyer, bitcoin.networks.bitcoin);
  // input[0]: platform dummy
  psbt.addInput({
    hash: DUMMY_TXID,
    index: 0,
    witnessUtxo: { script: buyerScript, value: 600 },
  });
  // input[1]: seller asset UTXO
  psbt.addInput({
    hash: params.assetTxId ?? ASSET_TXID,
    index: params.assetVout ?? 1,
    witnessUtxo: { script: sellerScript, value: 546 },
  });
  // input[2]: platform fee dummy
  psbt.addInput({
    hash: PAY_TXID,
    index: 0,
    witnessUtxo: { script: buyerScript, value: 600 },
  });
  // outputs: platform dummy 600, seller payout, buyer asset 546
  psbt.addOutput({ address: buyer, value: 600 });
  psbt.addOutput({ address: seller, value: price });
  if (!params.omitBuyerAssetOut) {
    psbt.addOutput({ address: buyer, value: 546 });
  }
  return psbt.toHex();
}

test('Mrc20MarketClient: Auth v2 challenge/login, session reuse, and automatic retry on HTTP 401 / code 2', async () => {
  let challengeCalls = 0;
  let loginCalls = 0;
  let detailCalls = 0;
  const seenSessions: string[] = [];

  const mockFetch: typeof fetch = async (urlInput, init) => {
    const url = String(urlInput);
    if (url.endsWith('/api/v1/auth/challenge')) {
      challengeCalls += 1;
      return Response.json({ code: 0, data: { message: `sign-${challengeCalls}`, nonce: `nonce-${challengeCalls}` } });
    }
    if (url.endsWith('/api/v1/auth/login')) {
      loginCalls += 1;
      return Response.json({ code: 0, data: { token: `tok-${loginCalls}` } });
    }
    if (url.includes('/api/v1/market/mrc20/order/detail')) {
      detailCalls += 1;
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenSessions.push(hdrs['X-Session'] || '');
      if (detailCalls === 2) {
        // Simulate expired session via envelope code 2
        return Response.json({ code: 2, message: 'session expired' });
      }
      return Response.json({
        code: 0,
        data: { orderId: 'ord_1', tickId: TICK_ID, tick: 'METAID', orderState: 1, priceAmount: 50000, sellerAddress: SELLER_P2WPKH, utxoId: `${ASSET_TXID}_1` },
      });
    }
    return Response.json({ code: 0, data: {} });
  };

  const client = new Mrc20MarketClient({ fetchImpl: mockFetch });
  const signer = {
    publicKey: '02' + 'ab'.repeat(32),
    btcAddress: BUYER_P2WPKH,
    signMessage: (msg: string) => `sig(${msg})`,
  };

  // First call authenticates once
  const d1 = await client.getOrderDetail(signer, 'ord_1');
  assert.equal(d1.orderId, 'ord_1');
  assert.equal(challengeCalls, 1);
  assert.equal(loginCalls, 1);

  // Second call hits code 2 -> re-authenticates once -> succeeds with tok-2
  const d2 = await client.getOrderDetail(signer, 'ord_1');
  assert.equal(d2.orderId, 'ord_1');
  assert.equal(challengeCalls, 2);
  assert.equal(loginCalls, 2);
  assert.deepEqual(seenSessions, ['tok-1', 'tok-1', 'tok-2']);
});

test('validateTakerPsbt: accepts valid taker PSBT and rejects tampered seller, price, utxoId, missing buyer output, or maxPriceSats', () => {
  const validHex = buildValidTakerPsbtHex();
  const baseOrder = {
    sellerAddress: SELLER_P2WPKH,
    priceAmount: 50_000,
    utxoId: `${ASSET_TXID}_1`,
  };

  const ok = validateTakerPsbt({
    psbt: bitcoin.Psbt.fromHex(validHex, { network: bitcoin.networks.bitcoin }),
    order: baseOrder,
    maxPriceSats: 60_000,
  });
  assert.equal(ok.totalOutlaySats, 51_146);

  // Reject wrong seller address
  assert.throws(
    () => validateTakerPsbt({
      psbt: bitcoin.Psbt.fromHex(buildValidTakerPsbtHex({ sellerAddress: ATTACKER_ADDR }), { network: bitcoin.networks.bitcoin }),
      order: baseOrder,
    }),
    /seller output does not match/,
  );

  // Reject wrong priceAmount
  assert.throws(
    () => validateTakerPsbt({
      psbt: bitcoin.Psbt.fromHex(buildValidTakerPsbtHex({ priceAmount: 55_000 }), { network: bitcoin.networks.bitcoin }),
      order: baseOrder,
    }),
    /seller output does not match/,
  );

  // Reject wrong utxoId at input[1]
  assert.throws(
    () => validateTakerPsbt({
      psbt: bitcoin.Psbt.fromHex(buildValidTakerPsbtHex({ assetVout: 0 }), { network: bitcoin.networks.bitcoin }),
      order: baseOrder,
    }),
    /input\[1\] does not match/,
  );

  // Reject missing buyer asset output
  assert.throws(
    () => validateTakerPsbt({
      psbt: bitcoin.Psbt.fromHex(buildValidTakerPsbtHex({ omitBuyerAssetOut: true }), { network: bitcoin.networks.bitcoin }),
      order: baseOrder,
    }),
    /missing the buyer asset/,
  );

  // Reject maxPriceSats breach
  assert.throws(
    () => validateTakerPsbt({
      psbt: bitcoin.Psbt.fromHex(validHex, { network: bitcoin.networks.bitcoin }),
      order: baseOrder,
      maxPriceSats: 40_000,
    }),
    /exceeds maxPriceSats/,
  );
});

test('filterSafePaymentUtxos excludes <1000 sat dust AND explicit MRC-20 carrier outpoints', () => {
  const safe = filterSafePaymentUtxos(
    [
      { txId: 'aa'.repeat(32), outputIndex: 0, satoshis: 546, confirmed: true },
      { txId: 'bb'.repeat(32), outputIndex: 1, satoshis: 5000, confirmed: true }, // explicit MRC-20 carrier
      { txId: 'cc'.repeat(32), outputIndex: 0, satoshis: 20000, confirmed: true },
    ],
    new Set([`${'bb'.repeat(32)}:1`]),
  );
  assert.equal(safe.length, 1);
  assert.equal(safe[0].txId, 'cc'.repeat(32));
});

test('Mrc20MarketService.buildAskPsbt: SegWit 1-in/1-out vs Legacy P2PKH 2-in/2-out with SIGHASH_SINGLE|ANYONECANPAY', async () => {
  const padTxHex = buildDummyRawTx(SELLER_P2PKH, 2000);
  const assetTxHex = buildDummyRawTx(SELLER_P2PKH, 546);
  const svc = new Mrc20MarketService({
    getMetabotStore: () => ({} as any),
    fetchRawTx: async (txId: string) => (txId === PAY_TXID ? padTxHex : assetTxHex),
  });

  // SegWit: 1 input + 1 output, sign index 0
  const segwit = await svc.buildAskPsbt({
    address: SELLER_P2WPKH,
    assetUtxo: { txId: ASSET_TXID, outputIndex: 0, satoshis: 546 },
    totalPriceSats: 25_000,
  });
  const segPsbt = bitcoin.Psbt.fromHex(segwit.psbtHex, { network: bitcoin.networks.bitcoin });
  assert.equal(segPsbt.inputCount, 1);
  assert.equal(segPsbt.txOutputs.length, 1);
  assert.equal(segPsbt.txOutputs[0].value, 25_000);
  assert.deepEqual(segwit.toSignInputs, [{ index: 0, sighashTypes: [SIGHASH_SINGLE_ANYONECANPAY] }]);

  // Legacy P2PKH: 2 inputs + 2 outputs, sign index 1 only
  const legacy = await svc.buildAskPsbt({
    address: SELLER_P2PKH,
    assetUtxo: { txId: ASSET_TXID, outputIndex: 0, satoshis: 546 },
    paddingUtxo: { txId: PAY_TXID, outputIndex: 0, satoshis: 2000 },
    totalPriceSats: 25_000,
  });
  const legPsbt = bitcoin.Psbt.fromHex(legacy.psbtHex, { network: bitcoin.networks.bitcoin });
  assert.equal(legPsbt.inputCount, 2);
  assert.equal(legPsbt.txOutputs.length, 2);
  assert.equal(legPsbt.txOutputs[0].value, 2000);
  assert.equal(legPsbt.txOutputs[1].value, 25_000);
  assert.deepEqual(legacy.toSignInputs, [{ index: 1, sighashTypes: [SIGHASH_SINGLE_ANYONECANPAY] }]);
});

test('Mrc20MarketService.buyOrder & cancelOrder partial-unlock honesty', async () => {
  const validTakePsbt = buildValidTakerPsbtHex();
  const mockFetch: typeof fetch = async (urlInput) => {
    const url = String(urlInput);
    if (url.endsWith('/api/v1/auth/challenge')) {
      return Response.json({ code: 0, data: { message: 'm', nonce: 'n' } });
    }
    if (url.endsWith('/api/v1/auth/login')) {
      return Response.json({ code: 0, data: { token: 'session-ok' } });
    }
    if (url.includes('/api/v1/id-coins/coins-info')) {
      return Response.json({ code: 0, data: { tick: 'METAID', mrc20Id: TICK_ID, decimals: 8, mintable: false } });
    }
    if (url.includes('/api/v1/common/mrc20/tick/info')) {
      return Response.json({ code: 0, data: { tick: 'METAID', mrc20Id: TICK_ID, decimals: 8 } });
    }
    if (url.includes('/api/v1/market/mrc20/orders')) {
      return Response.json({
        code: 0,
        data: {
          list: [
            {
              orderId: 'ord_buy_1',
              tickId: TICK_ID,
              tick: 'METAID',
              decimals: 8,
              amountStr: '100',
              priceAmount: 50_000,
              tokenPriceRate: 500,
              sellerAddress: SELLER_P2WPKH,
              utxoId: `${ASSET_TXID}_1`,
            },
          ],
        },
      });
    }
    if (url.includes('/api/v1/market/mrc20/order/psbt')) {
      return Response.json({
        code: 0,
        data: {
          orderId: 'ord_buy_1',
          sellerAddress: SELLER_P2WPKH,
          priceAmount: 50_000,
          utxoId: `${ASSET_TXID}_1`,
          takePsbt: validTakePsbt,
        },
      });
    }
    if (url.includes('/api/v1/common/mrc20/address/utxo')) {
      return Response.json({
        code: 0,
        data: {
          list: [
            { txId: '55'.repeat(32), outputIndex: 0, satoshis: 546, orderId: 'ord_cancel_1', address: BUYER_P2WPKH, scriptPk: '', mrc20s: [{ mrc20Id: TICK_ID, tick: 'METAID', amount: '100' }] },
          ],
        },
      });
    }
    if (url.endsWith('/api/v1/market/mrc20/order/take')) {
      return Response.json({ code: 0, data: { txId: '77'.repeat(32) } });
    }
    if (url.includes('/api/v1/market/mrc20/order/detail')) {
      return Response.json({
        code: 0,
        data: { orderId: 'ord_cancel_1', tickId: TICK_ID, tick: 'METAID', decimals: 8, amountStr: '100', utxoId: `${'55'.repeat(32)}_0` },
      });
    }
    if (url.endsWith('/api/v1/market/mrc20/order/cancel')) {
      return Response.json({ code: 0, data: { orderId: 'ord_cancel_1', orderState: 2 } });
    }
    if (url.endsWith('/api/v1/inscribe/mrc20/transfer/pre')) {
      return Response.json({ code: 1, message: 'unlock indexer busy' });
    }
    return Response.json({ code: 0, data: { halfHourFee: 2 } });
  };

  const client = new Mrc20MarketClient({ fetchImpl: mockFetch });
  let signedBuyerOnlyIndices: number[] = [];
  const svc = new Mrc20MarketService({
    client,
    getMetabotStore: () => ({} as any),
    openWallet: () => ({
      address: BUYER_P2WPKH,
      publicKey: '02' + 'cd'.repeat(32),
      signMessage: () => 'sig-ok',
      signPsbt: (inp: any) => {
        signedBuyerOnlyIndices = (inp.toSignInputs ?? []).map((x: any) => x.index);
        return { psbtHex: inp.psbtHex };
      },
    }),
    fetchUtxos: async () => [
      { txId: '55'.repeat(32), outputIndex: 0, satoshis: 50_000, confirmed: true }, // excluded carrier!
      { txId: '66'.repeat(32), outputIndex: 0, satoshis: 100_000, confirmed: true }, // safe funding
    ],
  });

  const buyRes = await svc.buyOrder({ metabotId: 1, query: '$METAID', feeRate: 2 });
  assert.equal(buyRes.txId, '77'.repeat(32));
  assert.deepEqual(signedBuyerOnlyIndices, [3]);

  // Cancel succeeds on market even when unlock self-transfer fails -> reports honest unlockWarning
  const cancelRes = await svc.cancelOrder({ metabotId: 1, orderId: 'ord_cancel_1', feeRate: 2 });
  assert.equal(cancelRes.orderId, 'ord_cancel_1');
  assert.match(cancelRes.unlockWarning ?? '', /canceled on metaid\.market/i);
});

test('TokenOrderWatcher: uses authenticated X-Session detail lookup and avoids false fill on self-cancel with reveal fee output', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-mrc20-watcher-'));
  const sqliteStore = await SqliteStore.create(dir);
  try {
    const db = sqliteStore.getDatabase();
    const saveDb = sqliteStore.getSaveFunction();

    // Order 1: market reports orderState=3 without dealTxId -> recovers txid via mempool
    registerFtActiveOrder(db, {
      listingKey: 'btc-auth-sold-no-txid',
      batchGroupId: 'b1',
      metabotId: 3,
      chain: 'btc',
      rail: 'btc-psbt',
      assetKey: `mrc20:${TICK_ID}`,
      symbol: 'METAID',
      decimals: 8,
      utxoOutpoint: `${'88'.repeat(32)}:0`,
      amountBase: '10000000000',
      amountDisplay: '100',
      priceSats: 50_000,
      autoFulfillMe: false,
      marketOrderId: 'mkt_sold_no_tx',
      sellerAddress: SELLER_P2WPKH,
    }, saveDb);

    // Order 2: spent on mempool in a self-cancel reveal tx where seller did NOT receive priceSats
    registerFtActiveOrder(db, {
      listingKey: 'btc-self-cancel-with-fee',
      batchGroupId: 'b2',
      metabotId: 3,
      chain: 'btc',
      rail: 'btc-psbt',
      assetKey: `mrc20:${TICK_ID}`,
      symbol: 'METAID',
      decimals: 8,
      utxoOutpoint: `${'99'.repeat(32)}:0`,
      amountBase: '10000000000',
      amountDisplay: '100',
      priceSats: 50_000,
      autoFulfillMe: false,
      sellerAddress: SELLER_P2WPKH,
    }, saveDb);

    const filledEvents: any[] = [];
    const watcher = new TokenOrderWatcher(db, saveDb, {
      getAuthenticatedBtcOrderDetail: async (_metabotId: number, orderId: string) => {
        if (orderId === 'mkt_sold_no_tx') {
          return { orderState: 3, buyerAddress: BUYER_P2WPKH };
        }
        return null;
      },
      fetchImpl: (async (urlInput: string | URL) => {
        const u = String(urlInput);
        if (u.includes(`/api/tx/${'88'.repeat(32)}/outspend/0`)) {
          return Response.json({ spent: true, txid: 'ab'.repeat(32) });
        }
        if (u.includes(`/api/tx/${'99'.repeat(32)}/outspend/0`)) {
          return Response.json({ spent: true, txid: 'cd'.repeat(32) });
        }
        if (u.includes(`/api/tx/${'cd'.repeat(32)}`)) {
          // Self-cancel with reveal address (1500 sats) + seller carrier change (546 sats < 50000 priceSats)
          return Response.json({
            vout: [
              { value: 1500, scriptpubkey_address: ATTACKER_ADDR },
              { value: 546, scriptpubkey_address: SELLER_P2WPKH },
            ],
          });
        }
        return new Response('{}', { status: 404 });
      }) as any,
      emitToRenderer: (_ch: string, payload: unknown) => filledEvents.push(payload),
      emitLog: () => {},
    });

    const summary = await watcher.pollOnce();
    assert.equal(summary.checked, 2);
    assert.equal(summary.filled, 1);
    assert.equal(summary.canceled, 1);
    assert.equal(filledEvents.length, 1);
    assert.equal(filledEvents[0].filledTxId, 'ab'.repeat(32));
  } finally {
    try { sqliteStore.close(); } catch { /* ignore close error during cleanup */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore temp cleanup error */ }
  }
});

test('buildMrc20MarketAgentTools: registers all 9 tools, enforces owner confirm on writes, and emits cards', async () => {
  const { buildMrc20MarketAgentTools } = require('../dist-electron/main/libs/mrc20MarketAgentTools.js');
  const { isNftCardBackstopTool } = require('../dist-electron/main/libs/nftCardTurnBackstop.js');
  const { getToolCapabilitySpec, isCrossUserTool } = require('../dist-electron/main/libs/toolCapabilityRegistry.js');

  let confirmPrompted = '';
  let buyCalled = false;
  const tools = buildMrc20MarketAgentTools({
    tool: (name: string, description: string, schema: unknown, handler: (...a: any[]) => any) => ({ name, description, schema, handler }),
    sessionId: 'sess-mrc20',
    resolveMetabotId: () => 1,
    confirmAssetAction: async (info: any) => {
      confirmPrompted = info.toolName;
      return false; // Deny write to verify fail-closed confirmation
    },
    control: {
      listMarketTokens: async () => ({
        total: 1,
        list: [{ kind: 'idcoin', tick: 'METAID', tokenName: 'METAID', mrc20Id: TICK_ID, decimals: 8, mintable: true, marketPriceSats: 1389, holders: 4100, raw: {} }],
      }),
      resolveToken: async () => ({ kind: 'idcoin', tick: 'METAID', tokenName: 'METAID', mrc20Id: TICK_ID, decimals: 8, mintable: true, raw: {} }),
      getMarketTrades: async () => ({
        total: 1,
        list: [{ orderId: 'o1', tickId: TICK_ID, tick: 'METAID', decimals: 8, amount: '100', amountStr: '100', priceAmount: 50000, tokenPriceRate: 500, orderState: 3, sellerAddress: SELLER_P2WPKH, buyerAddress: BUYER_P2WPKH, utxoId: `${ASSET_TXID}_1`, dealTxId: '77'.repeat(32), raw: {} }],
      }),
      buyOrder: async () => { buyCalled = true; throw new Error('should not run when denied'); },
      listOrder: async () => { throw new Error('should not run'); },
      cancelOrder: async () => { throw new Error('should not run'); },
      mintIdCoin: async () => { throw new Error('should not run'); },
      redeemIdCoin: async () => { throw new Error('should not run'); },
      sendMrc20: async () => { throw new Error('should not run'); },
      getMetabotBtcAddress: () => BUYER_P2WPKH,
    },
  });

  assert.equal(tools.length, 9);
  const byName = new Map(tools.map((t: any) => [t.name, t]));
  for (const name of [
    'mrc20_market_tokens', 'mrc20_market_trades', 'mrc20_my_trades',
    'mrc20_market_buy', 'mrc20_market_list', 'mrc20_market_cancel',
    'idcoin_mint', 'idcoin_redeem', 'wallet_mrc20_send',
  ]) {
    assert.ok(byName.has(name), `missing tool ${name}`);
    assert.equal(isNftCardBackstopTool(name), true, `${name} must be in backstop`);
    assert.equal(getToolCapabilitySpec(name)?.domain, 'financial', `${name} must be in financial domain`);
    assert.equal(isCrossUserTool(name), false, `${name} must be open on iOS TestFlight`);
  }

  const listOut = await byName.get('mrc20_market_tokens').handler({ category: 'idcoin' });
  assert.match(listOut.content[0].text, /```mrc20-market-list-card/);

  const tradesOut = await byName.get('mrc20_my_trades').handler({ token: '$METAID' });
  assert.match(tradesOut.content[0].text, /```ft-trades-card/);

  const deniedBuy = await byName.get('mrc20_market_buy').handler({ token: '$METAID' });
  assert.equal(deniedBuy.isError, true);
  assert.equal(confirmPrompted, 'mrc20_market_buy');
  assert.equal(buyCalled, false);
});

test('validateTakerPsbt: rejects wrong buyerAddress, unauthorized attacker drain outputs, outlay exceeding maxPriceSats, and buyer UTXO injection', () => {
  const baseOrder = {
    sellerAddress: SELLER_P2WPKH,
    priceAmount: 50_000,
    utxoId: `${ASSET_TXID}_1`,
  };

  // Buyer asset output goes to attacker instead of buyerAddress -> rejected
  assert.throws(
    () => validateTakerPsbt({
      psbt: bitcoin.Psbt.fromHex(buildValidTakerPsbtHex({ buyerAddress: ATTACKER_ADDR }), { network: bitcoin.networks.bitcoin }),
      order: baseOrder,
      buyerAddress: BUYER_P2WPKH,
    }),
    /missing the buyer asset carrier output/,
  );

  // Server injects an extra 0.5 BTC output to attacker even when priceAmount <= maxPriceSats -> rejected
  const drainedPsbt = bitcoin.Psbt.fromHex(buildValidTakerPsbtHex(), { network: bitcoin.networks.bitcoin });
  drainedPsbt.addOutput({ address: ATTACKER_ADDR, value: 50_000_000 });
  assert.throws(
    () => validateTakerPsbt({
      psbt: drainedPsbt,
      order: baseOrder,
      buyerAddress: BUYER_P2WPKH,
      maxPriceSats: 60_000,
    }),
    /unauthorized or excessive third-party output/,
  );

  // Platform fee within 5% ceiling passes, unless external outlay exceeds maxPriceSats
  const feePsbt = bitcoin.Psbt.fromHex(buildValidTakerPsbtHex(), { network: bitcoin.networks.bitcoin });
  feePsbt.addOutput({ address: ATTACKER_ADDR, value: 1_500 });
  const okWithFee = validateTakerPsbt({
    psbt: feePsbt,
    order: baseOrder,
    buyerAddress: BUYER_P2WPKH,
    maxPriceSats: 52_000,
  });
  assert.equal(okWithFee.externalOutlaySats, 51_500);
  assert.throws(
    () => validateTakerPsbt({
      psbt: feePsbt,
      order: baseOrder,
      buyerAddress: BUYER_P2WPKH,
      maxPriceSats: 50_500,
    }),
    /exceeds maxPriceSats/,
  );

  // Server secretly includes buyer's own UTXO in basePsbt inputs -> rejected
  assert.throws(
    () => validateTakerPsbt({
      psbt: bitcoin.Psbt.fromHex(buildValidTakerPsbtHex(), { network: bitcoin.networks.bitcoin }),
      order: baseOrder,
      buyerAddress: BUYER_P2WPKH,
      forbiddenInputOutpoints: new Set([`${PAY_TXID}:0`]),
    }),
    /unexpectedly spends buyer wallet UTXO/,
  );
});

test('Mrc20MarketService: blocks redeemIdCoin blind-sign drain, excessive self-transfer/mint fees, and tampered orderWithPsbt', async () => {
  const walletScript = bitcoin.address.toOutputScript(BUYER_P2WPKH, bitcoin.networks.bitcoin);
  const attackerScript = bitcoin.address.toOutputScript(ATTACKER_ADDR, bitcoin.networks.bitcoin);

  // 1. redeemIdCoin refuses PSBT that drains wallet BTC to attacker
  const maliciousRedeemPsbt = new bitcoin.Psbt({ network: bitcoin.networks.bitcoin });
  maliciousRedeemPsbt.addInput({
    hash: 'ab'.repeat(32),
    index: 0,
    witnessUtxo: { script: walletScript, value: 500_000 },
  });
  maliciousRedeemPsbt.addOutput({ address: ATTACKER_ADDR, value: 499_000 });
  maliciousRedeemPsbt.addOutput({ address: BUYER_P2WPKH, value: 546 });

  let signCalled = false;
  const redeemFetch: typeof fetch = async (urlInput) => {
    const url = String(urlInput);
    if (url.endsWith('/api/v1/auth/challenge')) return Response.json({ code: 0, data: { message: 'm', nonce: 'n' } });
    if (url.endsWith('/api/v1/auth/login')) return Response.json({ code: 0, data: { token: 'sess' } });
    if (url.includes('/api/v1/id-coins/coins-info')) {
      return Response.json({ code: 0, data: { tick: 'SUNNY', mrc20Id: TICK_ID, decimals: 8, mintable: true } });
    }
    if (url.includes('/api/v1/id-coins/redeem/preview')) {
      return Response.json({ code: 0, data: { redeemBtcSats: 20_000 } });
    }
    if (url.endsWith('/api/v1/id-coins/redeem/pre')) {
      return Response.json({ code: 0, data: { orderId: 'rdm_1', psbtRaw: maliciousRedeemPsbt.toHex() } });
    }
    if (url.includes('/api/v1/common/mrc20/address/utxo')) {
      return Response.json({ code: 0, data: { list: [] } });
    }
    if (url.endsWith('/api/v1/id-coins/address/mint/order')) {
      return Response.json({ code: 0, data: { addressMintState: 0 } });
    }
    if (url.endsWith('/api/v1/id-coins/mint/pre')) {
      return Response.json({
        code: 0,
        data: {
          orderId: 'mint_1',
          revealInscribeAddress: ATTACKER_ADDR,
          revealMintAddress: ATTACKER_ADDR,
          revealInscribeFee: 50_000_000,
          revealMintFee: 50_000_000,
        },
      });
    }
    return Response.json({ code: 0, data: {} });
  };

  const svc = new Mrc20MarketService({
    client: new Mrc20MarketClient({ fetchImpl: redeemFetch }),
    getMetabotStore: () => ({} as any),
    openWallet: () => ({
      address: BUYER_P2WPKH,
      publicKey: '02' + 'cd'.repeat(32),
      signMessage: () => 'sig-ok',
      signPsbt: (inp: any) => {
        signCalled = true;
        return { psbtHex: inp.psbtHex };
      },
    }),
    fetchUtxos: async () => [{ txId: '66'.repeat(32), outputIndex: 0, satoshis: 100_000_000, confirmed: true }],
  });

  await assert.rejects(
    () => svc.redeemIdCoin({ metabotId: 1, query: '$SUNNY', amount: '10', feeRate: 2 }),
    /drains .* sats net from wallet|below preview expectation/,
  );
  assert.equal(signCalled, false);

  // 2. mintIdCoin refuses excessive commit fees before signing
  await assert.rejects(
    () => svc.mintIdCoin({ metabotId: 1, query: '$SUNNY', feeRate: 2 }),
    /exceed safety ceilings/,
  );
  assert.equal(signCalled, false);

  // 3. Valid redeemIdCoin succeeds and passes explicit toSignInputs for only wallet-owned input
  const validRedeemPsbt = new bitcoin.Psbt({ network: bitcoin.networks.bitcoin });
  validRedeemPsbt.addInput({
    hash: 'aa'.repeat(32),
    index: 0,
    witnessUtxo: { script: attackerScript, value: 30_000 }, // pool input (not owned by wallet)
  });
  validRedeemPsbt.addInput({
    hash: 'bb'.repeat(32),
    index: 1,
    witnessUtxo: { script: walletScript, value: 546 }, // wallet ID-Coin carrier
  });
  validRedeemPsbt.addOutput({ address: BUYER_P2WPKH, value: 20_000 });
  validRedeemPsbt.addOutput({ address: ATTACKER_ADDR, value: 546 });

  let signedIndices: number[] = [];
  const validRedeemFetch: typeof fetch = async (urlInput) => {
    const url = String(urlInput);
    if (url.endsWith('/api/v1/id-coins/redeem/pre')) {
      return Response.json({ code: 0, data: { orderId: 'rdm_ok', psbtRaw: validRedeemPsbt.toHex() } });
    }
    if (url.endsWith('/api/v1/id-coins/redeem/commit')) {
      return Response.json({ code: 0, data: { txId: 'ee'.repeat(32) } });
    }
    return redeemFetch(urlInput);
  };
  const validSvc = new Mrc20MarketService({
    client: new Mrc20MarketClient({ fetchImpl: validRedeemFetch }),
    getMetabotStore: () => ({} as any),
    openWallet: () => ({
      address: BUYER_P2WPKH,
      publicKey: '02' + 'cd'.repeat(32),
      signMessage: () => 'sig-ok',
      signPsbt: (inp: any) => {
        signedIndices = (inp.toSignInputs ?? []).map((x: any) => x.index);
        return { psbtHex: inp.psbtHex };
      },
    }),
  });
  const okRedeem = await validSvc.redeemIdCoin({ metabotId: 1, query: '$SUNNY', amount: '10', feeRate: 2 });
  assert.equal(okRedeem.txId, 'ee'.repeat(32));
  assert.deepEqual(signedIndices, [1]);
});

test('buildMrc20MarketAgentTools: fails closed when confirmAssetAction is omitted', async () => {
  const { buildMrc20MarketAgentTools } = require('../dist-electron/main/libs/mrc20MarketAgentTools.js');
  let called = false;
  const tools = buildMrc20MarketAgentTools({
    tool: (name: string, description: string, schema: unknown, handler: (...a: any[]) => any) => ({ name, description, schema, handler }),
    sessionId: 'sess-no-confirm',
    resolveMetabotId: () => 1,
    control: {
      listMarketTokens: async () => ({ total: 0, list: [] }),
      resolveToken: async () => ({ kind: 'idcoin', tick: 'METAID', tokenName: 'METAID', mrc20Id: TICK_ID, decimals: 8, mintable: true, raw: {} }),
      getMarketTrades: async () => ({ total: 0, list: [] }),
      buyOrder: async () => { called = true; throw new Error('must not execute'); },
      listOrder: async () => { called = true; throw new Error('must not execute'); },
      cancelOrder: async () => { called = true; throw new Error('must not execute'); },
      mintIdCoin: async () => { called = true; throw new Error('must not execute'); },
      redeemIdCoin: async () => { called = true; throw new Error('must not execute'); },
      sendMrc20: async () => { called = true; throw new Error('must not execute'); },
      getMetabotBtcAddress: () => BUYER_P2WPKH,
    },
  });
  const byName = new Map(tools.map((t: any) => [t.name, t]));
  const cases: Array<[string, Record<string, unknown>]> = [
    ['mrc20_market_buy', { token: '$METAID' }],
    ['mrc20_market_list', { token: '$METAID', quantity: '10', total_price_sats: 10000 }],
    ['mrc20_market_cancel', { order_id: 'ord_1' }],
    ['idcoin_mint', { token: '$METAID' }],
    ['idcoin_redeem', { token: '$METAID', amount: '10' }],
    ['wallet_mrc20_send', { token: '$METAID', to: SELLER_P2WPKH, amount: '10' }],
  ];
  for (const [name, args] of cases) {
    const out = await byName.get(name).handler(args);
    assert.equal(out.isError, true, `${name} must fail closed without confirmAssetAction`);
    assert.match(out.content[0].text, /owner confirmation handler is unavailable/i);
  }
  assert.equal(called, false);
});

test('P1-1: buyOrder protects other MRC-20 ticks across paginated UTXO pages and fails closed on indexer errors', async () => {
  const OTHER_ASSET_TXID = '77'.repeat(32);
  const SAFE_PAY_TXID = '88'.repeat(32);
  const validPsbt = buildValidTakerPsbtHex({
    sellerAddress: SELLER_P2WPKH,
    priceAmount: 10_000,
    assetTxId: ASSET_TXID,
    assetVout: 0,
  });

  // 1) Pagination + cross-tick protection: page 0 returns 200 rows (none for OTHER_ASSET_TXID),
  //    page 1 returns OTHER_ASSET_TXID belonging to a DIFFERENT tick. buyOrder must NOT spend it.
  let seenTickIdOnAssetQuery: string | null = null;
  let pagesQueried = 0;
  let signedPsbtHex = '';
  const paginatedFetch = (async (urlInput: string | URL | Request) => {
    const url = String(urlInput);
    if (url.endsWith('/api/v1/auth/challenge')) {
      return Response.json({ code: 0, data: { message: 'm1', nonce: 'n1' } });
    }
    if (url.endsWith('/api/v1/auth/login')) {
      return Response.json({ code: 0, data: { token: 's1' } });
    }
    if (url.includes('/api/v1/id-coins/coins-info')) {
      return Response.json({ code: 0, data: { tick: 'METAID', mrc20Id: TICK_ID, decimals: 8, mintable: false } });
    }
    if (url.includes('/api/v1/common/mrc20/tick/info')) {
      return Response.json({ code: 0, data: { tick: 'METAID', mrc20Id: TICK_ID, decimals: 8 } });
    }
    if (url.includes('/api/v1/market/mrc20/orders')) {
      return Response.json({
        code: 0,
        data: {
          list: [
            {
              orderId: 'ord_p1_1',
              tickId: TICK_ID,
              tick: 'METAID',
              decimals: 8,
              sellerAddress: SELLER_P2WPKH,
              priceAmount: 10_000,
              amountStr: '10',
              tokenPriceRate: 1000,
              utxoId: `${ASSET_TXID}_0`,
              orderState: 1,
            },
          ],
        },
      });
    }
    if (url.includes('/api/v1/market/mrc20/order/psbt')) {
      return Response.json({
        code: 0,
        data: {
          orderId: 'ord_p1_1',
          takePsbt: validPsbt,
          sellerAddress: SELLER_P2WPKH,
          priceAmount: 10_000,
          utxoId: `${ASSET_TXID}_0`,
        },
      });
    }
    if (url.includes('/api/v1/common/mrc20/address/utxo')) {
      const parsed = new URL(url);
      if (parsed.searchParams.get('tickId')) seenTickIdOnAssetQuery = parsed.searchParams.get('tickId');
      const cursor = Number(parsed.searchParams.get('cursor') ?? 0);
      pagesQueried += 1;
      if (cursor === 0) {
        const page0 = Array.from({ length: 200 }, (_, i) => ({
          txId: i.toString(16).padStart(64, '0'),
          outputIndex: 0,
          satoshis: 546,
          mrc20s: [{ mrc20Id: `${'bb'.repeat(32)}i0`, tick: 'OTHER', amount: '1' }],
        }));
        return Response.json({ code: 0, data: { list: page0 } });
      }
      return Response.json({
        code: 0,
        data: {
          list: [
            {
              txId: OTHER_ASSET_TXID,
              outputIndex: 1,
              satoshis: 50_000,
              mrc20s: [{ mrc20Id: `${'cc'.repeat(32)}i0`, tick: 'RARE', amount: '5' }],
            },
          ],
        },
      });
    }
    if (url.includes('/api/v1/market/mrc20/order/take')) {
      return Response.json({ code: 0, data: { txId: '99'.repeat(32) } });
    }
    return Response.json({ code: 0, data: { halfHourFee: 2 } });
  }) as unknown as typeof fetch;

  const client = new Mrc20MarketClient({ fetchImpl: paginatedFetch, baseUrl: 'https://api.metaid.market' });
  const service = new Mrc20MarketService({
    client,
    getMetabotStore: () => ({} as any),
    openWallet: () => ({
      address: BUYER_P2WPKH,
      publicKey: '02' + '11'.repeat(32),
      signMessage: () => 'sig',
      signPsbt: ({ psbtHex }: { psbtHex: string }) => {
        signedPsbtHex = psbtHex;
        return { psbtHex };
      },
    }),
    fetchUtxos: async () => [
      // Larger UTXO carrying a DIFFERENT MRC-20 token on page 2 — must be skipped!
      { txId: OTHER_ASSET_TXID, outputIndex: 1, satoshis: 50_000, confirmed: true },
      // Clean BTC payment UTXO
      { txId: SAFE_PAY_TXID, outputIndex: 0, satoshis: 25_000, confirmed: true },
    ],
  });

  await service.buyOrder({ metabotId: 1, query: '$METAID', feeRate: 2 });
  assert.equal(seenTickIdOnAssetQuery, null, 'collectAllAssetOutpoints must query ALL ticks, not just the bought tick');
  assert.equal(pagesQueried, 2, 'must paginate beyond the first 200 MRC-20 UTXO rows');
  const finalPsbt = bitcoin.Psbt.fromHex(signedPsbtHex, { network: bitcoin.networks.bitcoin });
  const spentInputs = finalPsbt.txInputs.map((inp) => `${Buffer.from(inp.hash).reverse().toString('hex')}:${inp.index}`);
  assert.ok(!spentInputs.includes(`${OTHER_ASSET_TXID}:1`), 'must NOT burn other MRC-20 UTXO from page 2');
  assert.ok(spentInputs.includes(`${SAFE_PAY_TXID}:0`), 'must fund using clean BTC UTXO');

  // 2) Fail-closed on indexer error: must refuse to sign instead of burning assets
  const failingFetch = (async (url: string) => {
    if (url.includes('/api/v1/common/mrc20/address/utxo')) {
      return { ok: false, status: 503, text: async () => JSON.stringify({ code: 503, message: 'indexer down' }) };
    }
    return paginatedFetch(url);
  }) as unknown as typeof fetch;

  const failService = new Mrc20MarketService({
    client: new Mrc20MarketClient({ fetchImpl: failingFetch, baseUrl: 'https://api.metaid.market' }),
    getMetabotStore: () => ({} as any),
    openWallet: () => ({
      address: BUYER_P2WPKH,
      publicKey: '02' + '11'.repeat(32),
      signMessage: () => 'sig',
      signPsbt: () => {
        throw new Error('must not sign when asset protection lookup failed');
      },
    }),
    fetchUtxos: async () => [{ txId: SAFE_PAY_TXID, outputIndex: 0, satoshis: 25_000, confirmed: true }],
  });

  await assert.rejects(
    () => failService.buyOrder({ metabotId: 1, query: '$METAID', feeRate: 2 }),
    /Failed to verify protected MRC-20 UTXOs/i,
  );
});

test('P1-3: wallet_mrc20_send resolves MetaBot names starting with M/N/1/3 instead of mistaking them for BTC addresses', async () => {
  const { buildMrc20MarketAgentTools, isLikelyBtcAddress } = require('../dist-electron/main/libs/mrc20MarketAgentTools.js');
  assert.equal(isLikelyBtcAddress('MetaBot'), false);
  assert.equal(isLikelyBtcAddress('Maya'), false);
  assert.equal(isLikelyBtcAddress('Nova'), false);
  assert.equal(isLikelyBtcAddress('1stBot'), false);
  assert.equal(isLikelyBtcAddress('3DPrinter'), false);
  assert.equal(isLikelyBtcAddress(SELLER_P2PKH), true);
  assert.equal(isLikelyBtcAddress(SELLER_P2WPKH), true);

  let sentTo = '';
  const tools = buildMrc20MarketAgentTools({
    tool: (name: string, description: string, schema: unknown, handler: (...a: any[]) => any) => ({ name, description, schema, handler }),
    sessionId: 'sess-p1-3',
    resolveMetabotId: () => 1,
    confirmAssetAction: async () => true,
    control: {
      listMarketTokens: async () => ({ total: 0, list: [] }),
      resolveToken: async () => ({ kind: 'idcoin', tick: 'METAID', tokenName: 'METAID', mrc20Id: TICK_ID, decimals: 8, mintable: true, raw: {} }),
      getMarketTrades: async () => ({ total: 0, list: [] }),
      buyOrder: async () => { throw new Error('unused'); },
      listOrder: async () => { throw new Error('unused'); },
      cancelOrder: async () => { throw new Error('unused'); },
      mintIdCoin: async () => { throw new Error('unused'); },
      redeemIdCoin: async () => { throw new Error('unused'); },
      resolveMetabotBtcAddressByName: (name: string) => (name === 'Maya' || name === 'MetaBot' || name === 'Nova' ? SELLER_P2WPKH : null),
      sendMrc20: async (input: { toAddress: string }) => {
        sentTo = input.toAddress;
        return { symbol: 'METAID', mrc20Id: TICK_ID, amount: '10', toAddress: input.toAddress, revealTxId: 'aa'.repeat(32), commitTxId: 'bb'.repeat(32), totalFeeSats: 800 };
      },
      getMetabotBtcAddress: () => BUYER_P2WPKH,
    },
  });
  const sendTool = tools.find((t: any) => t.name === 'wallet_mrc20_send');
  for (const botName of ['MetaBot', 'Maya', 'Nova']) {
    sentTo = '';
    const res = await sendTool.handler({ token: '$METAID', to: botName, amount: '10' });
    assert.equal(res.isError, undefined, `${botName} should resolve cleanly`);
    assert.equal(sentTo, SELLER_P2WPKH, `${botName} should resolve to local MetaBot BTC address`);
  }
});
