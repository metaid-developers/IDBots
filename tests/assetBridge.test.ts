import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import initSqlJs from 'sql.js';
import * as bitcoin from 'bitcoinjs-lib';
import { BtcWallet, CoinType, AddressType } from '@metalet/utxo-wallet-service';
import { ensureAssetBridgeSchema, AssetBridgeStore } from '../src/main/services/assetBridgeStore';
import { OctopusBridgeApiError, OctopusBridgeClient, extractOctopusApiErrorMessage } from '../src/main/services/octopusBridgeClient';
import { AssetBridgeService } from '../src/main/services/assetBridgeService';
import { calculateBtcMintMaxAmount, deriveAssetBridgeWalletContext, signBtcBridgeSend } from '../src/main/services/assetBridgeSigner';
import { executeMrc20Transfer } from '../src/main/services/mrc20Service';
import { summarizeRawTx } from '../src/main/services/btcMultisigScript';
import { CoworkCrossSessionService } from '../src/main/services/coworkCrossSession';
import { extractEmittedNftCardFences, recordCapturedNftCardFences, selectMissingNftCardFences } from '../src/main/libs/nftCardTurnBackstop';
import { formatAssetBridgeCardFence, parseAssetBridgeCardFence, parseAssetBridgeNoticeFence, formatAssetBridgeNoticeFence } from '../src/renderer/components/chat/assetBridgeCardSyntax';
import { ASSET_BRIDGE_DISABLED_MESSAGE, ASSET_BRIDGE_ENABLED } from '../src/main/services/assetBridgeFeature';
import { buildAssetBridgeAgentTools } from '../src/main/libs/assetBridgeAgentTools';
import { buildOwnerInteractionPrompt } from '../src/main/libs/ownerInteractionPrompt';
import { buildMobileModePrompt } from '../src/main/libs/mobileModePrompt';
import { buildProjectorModePrompt } from '../src/main/libs/assistantModePrompt';

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const NETWORK = bitcoin.networks.bitcoin;

function response(text: string, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => text } as Response;
}

async function memoryDb() {
  const SQL = await initSqlJs();
  return new SQL.Database() as any;
}

function btcPair() {
  return {
    network: 'BTC', originName: 'Bitcoin', originSymbol: 'BTC', originTokenId: 'btc', targetName: 'Wrapped Bitcoin', targetSymbol: 'WBTC', targetTokenId: 'wbtc',
    targetTokenCodeHash: 'cc'.repeat(32), targetTokenGenesis: 'gg'.repeat(32), decimals: 8, trimDecimals: 0, isEnableMint: true, isEnableRedeem: true,
  } as any;
}
function mrcPair() {
  return {
    network: 'MRC20', originName: 'MetaID', originSymbol: 'METAID', originTokenId: 'mrc-id', targetName: 'MetaID', targetSymbol: 'METAID', targetTokenId: 'mvc-id',
    targetTokenCodeHash: 'dd'.repeat(32), targetTokenGenesis: 'ee'.repeat(32), decimals: 8, trimDecimals: 4, isEnableMint: true, isEnableRedeem: true,
  } as any;
}
function assetList() {
  return {
    feeBtc: 2, feeMvc: 1, amountLimitMaximum: 100_000_000, amountLimitMinimum: 1000,
    confirmSequence: [[0, 10_000, 1, 1], [10_000, null, 3, 2]] as any,
    assetList: [btcPair(), mrcPair()],
  };
}
function feeQuote(overrides: Record<string, unknown> = {}) {
  return {
    btcFeeRate: 2, mvcFeeRate: 1, btcServiceFeeSats: 700, mvcServiceFeeSats: 600,
    estNetworkMinerBtcSats: 500, estNetworkMinerMvcSats: 900,
    btcBridgeMinerFeeSats: 200, btcPostageSats: 100, mvcBridgeMinerFeeSats: 300,
    btcFeeSats: 1000, btcFeeAddress: '1FeeAddress111111111111111111111', mvcFeeSats: 800, mvcFeeAddress: '1MvcFee1111111111111111111111',
    ...overrides,
  } as any;
}
function context() {
  return { wallet: {} as any, btcAddress: '1TestBtc1111111111111111111111', mvcAddress: '1TestMvc1111111111111111111111', publicKey: '02' + '11'.repeat(32), publicKeySign: 'sig', mnemonic: MNEMONIC, addressIndex: 0 };
}
function metabotStore() {
  return { getMetabotById: () => ({ id: 1, name: 'Bot' }), getMetabotWalletByMetabotId: () => ({ mnemonic: MNEMONIC, path: "m/44'/10001'/0'/0/0" }) } as any;
}
function fakeClient(overrides: Record<string, unknown> = {}) {
  const calls = { submit: 0, create: 0, orderStatus: 0 };
  const client = {
    calls,
    assetList: async () => assetList(),
    feeQuote: async () => feeQuote(),
    createPrepayOrder: async () => {
      calls.create += 1;
      return { orderId: 'aa'.repeat(32), bridgeAddress: '1Bridge11111111111111111111', btcFeeSats: 1000, btcFeeAddress: '1FeeAddress111111111111111111111', confirmNumber: 2 };
    },
    submitPrepayOrder: async () => {
      calls.submit += 1;
      return { success: true };
    },
    getOrderStatus: async () => ({ kind: 'not_found' }),
    queryTransactionsByAddress: async () => [],
    ...overrides,
  } as any;
  return client;
}
function serviceDeps(client: any) {
  return {
    client,
    deriveWalletContext: async () => context(),
    fetchBtcUtxos: async () => [{ txId: '11'.repeat(32), outputIndex: 0, satoshis: 100_000, address: '1TestBtc1111111111111111111111' }],
    fetchMvcUtxos: async () => [{ satoshis: 50_000 } as any],
    listMrc20Assets: async () => [{ mrc20Id: 'mrc-id', balance: { display: '1000' } } as any],
    listMvcFtAssets: async () => [
      { genesis: 'ee'.repeat(32), codeHash: 'dd'.repeat(32), balance: { display: '900' } },
      { genesis: 'gg'.repeat(32), codeHash: 'cc'.repeat(32), balance: { display: '0.001' } },
    ] as any,
    signBtc: async () => ({ txid: '22'.repeat(32), txHex: '', feeSats: 300, outputs: [], spentUtxos: [] }),
    signScenario: async () => ({ scenario: 'btc_mint', sourceTxid: '33'.repeat(32), txHex: 'aa', walletMinerBtcSats: 300, walletMinerMvcSats: 0 }),
  };
}
async function makeService(client = fakeClient(), extraDeps: Record<string, unknown> = {}, existingDb?: any) {
  const db = existingDb ?? await memoryDb();
  ensureAssetBridgeSchema(db);
  const events: any[] = [];
  const service = new AssetBridgeService(metabotStore(), db, {
    ...serviceDeps(client),
    // The lifecycle tests exercise the bridge explicitly enabled, independently
    // of the ASSET_BRIDGE_ENABLED kill switch.
    enabled: true,
    emitJobUpdated: (view) => events.push(view),
    ...(extraDeps as any),
  } as any);
  return { service, db, events };
}

test('octopus client distinguishes unsupported and not_found, and extracts error text', async () => {
  let now = 1_000;
  const calls: string[] = [];
  const client = new OctopusBridgeClient({
    baseUrl: 'https://example.test',
    now: () => now,
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (calls.length === 1) return response(JSON.stringify({ message: 'Cannot GET /api-bridge-v3/orderStatus' }), 404);
      return response(JSON.stringify({ message: 'orderId not found' }), 404);
    },
  });
  assert.deepEqual(await client.getOrderStatus('aa'.repeat(32)), { kind: 'unsupported' });
  assert.deepEqual(await client.getOrderStatus('bb'.repeat(32)), { kind: 'unsupported' });
  assert.equal(calls.length, 1, 'unsupported decision is cached for ten minutes');
  now += 10 * 60_000 + 1;
  assert.deepEqual(await client.getOrderStatus('bb'.repeat(32)), { kind: 'not_found' });
  assert.equal(extractOctopusApiErrorMessage('{"msg":"bad amount"}'), 'bad amount');
  assert.equal(extractOctopusApiErrorMessage({ message: ['first', 'second'] }), 'first');
});

test('asset bridge schema is idempotent', async () => {
  const db = await memoryDb();
  ensureAssetBridgeSchema(db);
  ensureAssetBridgeSchema(db);
  const cols = db.exec('PRAGMA table_info(asset_bridge_jobs)')[0].values.map((row) => row[1]);
  assert.ok(cols.includes('job_id'));
  assert.ok(cols.includes('signed_json'));
});

test('quote resolves aliases/units/ETA and composes mint fees and blockers', async () => {
  const client = fakeClient();
  const { service } = await makeService(client);
  const job = await service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  assert.equal(job.scenario, 'btc_mint');
  assert.equal(job.symbol, 'BTC');
  assert.equal(job.targetSymbol, 'mBTC');
  assert.equal(job.fees.serviceBtcSats, 1000);
  assert.equal(job.fees.walletMinerBtcSats, 300);
  assert.equal(job.eta.blocks, 1);
  assert.equal(job.blockers.length, 0);

  const low = await service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.000005' });
  assert.ok(low.blockers.some((item) => item.code === 'below_minimum'));

  const token = await service.createQuote({ sessionId: 's1', metabotId: 1, asset: '$METAID', fromChain: 'btc', amount: '10.12345' });
  assert.equal(token.scenario, 'mrc20_mint');
  assert.ok(token.blockers.some((item) => item.code === 'precision'));
  assert.throws(() => service.resolveScenario(assetList() as any, 'NOPE', 'btc'), /Supported/);
  const redeemLegacy = service.resolveScenario(assetList() as any, 'WBTC', 'mvc');
  assert.equal(redeemLegacy.scenario, 'btc_redeem');
  const redeemMbtc = service.resolveScenario(assetList() as any, 'mBTC', 'mvc');
  assert.equal(redeemMbtc.scenario, 'btc_redeem');
});

test('mrc20 mint quote dry-runs exact commit/reveal miner fee without broadcast', async () => {
  const calls: any[] = [];
  const { service } = await makeService(fakeClient(), {
    executeMrc20Transfer: async (_store: any, input: any, _deps: any, options: any) => {
      calls.push({ input, options });
      return { commitTxId: '', revealTxId: '', totalFeeSats: 456 };
    },
  });
  const job = await service.createQuote({ sessionId: 's1', metabotId: 1, asset: '$METAID', fromChain: 'btc', amount: '10.1234' });
  assert.equal(job.blockers.length, 0);
  assert.equal(job.fees.walletMinerBtcSats, 456);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.dryRun, true);
  assert.deepEqual(calls[0].options.service, { address: '1FeeAddress111111111111111111111', satoshis: 1000 });
});


test('quote exposes every blocker family with needed-versus-available context', async () => {
  const base = await makeService();
  const tooMuchToken = await base.service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'METAID', fromChain: 'btc', amount: '1001' });
  assert.ok(tooMuchToken.blockers.some((item) => item.code === 'insufficient_asset' && /Need 1001, available 1000/.test(item.messageEn)));

  const lowBtc = await makeService(fakeClient(), { fetchBtcUtxos: async () => [{ txId: '11'.repeat(32), outputIndex: 0, satoshis: 100, address: '1TestBtc1111111111111111111111' }] });
  const btcBlocked = await lowBtc.service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00001' });
  assert.ok(btcBlocked.blockers.some((item) => item.code === 'insufficient_btc_fee'));

  const lowMvc = await makeService(fakeClient(), { fetchMvcUtxos: async () => [{ satoshis: 1 }] });
  const mvcBlocked = await lowMvc.service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'METAID', fromChain: 'mvc', amount: '10' });
  assert.ok(mvcBlocked.blockers.some((item) => item.code === 'insufficient_mvc_fee' && /Need 1500.*available 1/.test(item.messageEn)));

  const high = await base.service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '2' });
  assert.ok(high.blockers.some((item) => item.code === 'above_maximum'));

  const poolClient = fakeClient({ feeQuote: async () => feeQuote({ maxSingleMintAmount: '5' }) });
  const pool = await makeService(poolClient);
  const capped = await pool.service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'METAID', fromChain: 'btc', amount: '6' });
  assert.ok(capped.blockers.some((item) => item.code === 'pool_cap'));
  assert.equal(capped.poolCapDisplay, '5');

  const disabledList = assetList() as any;
  disabledList.assetList[1].isEnableMint = false;
  const disabledClient = fakeClient({ assetList: async () => disabledList });
  const disabled = await makeService(disabledClient);
  const disabledJob = await disabled.service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'METAID', fromChain: 'btc', amount: '1' });
  assert.ok(disabledJob.blockers.some((item) => item.code === 'direction_disabled'));
});

test('redeem quote composes service, bridge miner, and estimated wallet MVC fees', async () => {
  const { service } = await makeService();
  const job = await service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'METAID', fromChain: 'mvc', amount: '10' });
  assert.equal(job.scenario, 'mrc20_redeem');
  assert.equal(job.fees.serviceBtcSats, 700);
  assert.equal(job.fees.serviceMvcSats, 600);
  assert.equal(job.fees.bridgeMinerBtcSats, 300);
  assert.equal(job.fees.bridgeMinerMvcSats, 300);
  assert.equal(job.fees.walletMinerMvcSats, 600);
  assert.equal(job.fees.walletMinerMvcEstimated, true);
  assert.equal(job.fees.totalMvcSats, 1500);
});

test('confirm success persists signed data before submit and enters bridging', async () => {
  const client = fakeClient();
  const { service, events } = await makeService(client);
  const quote = await service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  const result = await service.confirm(quote.jobId);
  assert.equal(result.ok, true);
  assert.equal(result.job?.state, 'bridging');
  assert.equal(client.calls.create, 1);
  assert.equal(client.calls.submit, 1);
  const record = service.getRecord(quote.jobId);
  assert.equal(record?.signedJson?.txHex, 'aa');
  assert.equal(record?.view.sourceTxid, '33'.repeat(32));
  assert.ok(events.some((view) => view.state === 'signing'));
  service.stopPolling();
});

test('confirm success signs and submits every scenario shape', async () => {
  const cases = [
    { asset: 'BTC', fromChain: 'btc' as const, amount: '0.00005', scenario: 'btc_mint', submitKey: 'txHex' },
    { asset: 'METAID', fromChain: 'btc' as const, amount: '10', scenario: 'mrc20_mint', submitKey: 'txHexList' },
    { asset: 'WBTC', fromChain: 'mvc' as const, amount: '0.0001', scenario: 'btc_redeem', submitKey: 'txHexList' },
    { asset: 'METAID', fromChain: 'mvc' as const, amount: '10', scenario: 'mrc20_redeem', submitKey: 'txHexList' },
  ];
  for (const item of cases) {
    const submitted: any[] = [];
    const client = fakeClient({
      submitPrepayOrder: async (_scenario: string, input: any) => { submitted.push(input); return { success: true }; },
    });
    const { service } = await makeService(client, {
      executeMrc20Transfer: async () => ({ commitTxId: '', revealTxId: '', totalFeeSats: 456 }),
      signScenario: async (params: any) => ({
        scenario: params.scenario,
        sourceTxid: '33'.repeat(32),
        txid: params.scenario.includes('redeem') ? '33'.repeat(32) : undefined,
        txHex: 'aa',
        txHexList: ['cc', 'dd'],
        mvcFeeTxHex: 'ee',
        btcFeeTxHex: 'ff',
        walletMinerBtcSats: 300,
        walletMinerMvcSats: 0,
      }),
    });
    const quote = await service.createQuote({ sessionId: 's1', metabotId: 1, asset: item.asset, fromChain: item.fromChain, amount: item.amount });
    assert.equal(quote.scenario, item.scenario);
    assert.equal(quote.blockers.length, 0, `${item.scenario} blockers ${JSON.stringify(quote.blockers)}`);
    const result = await service.confirm(quote.jobId);
    assert.equal(result.ok, true, `${item.scenario}: ${result.error}`);
    assert.equal(result.job?.state, 'bridging');
    assert.equal(result.job?.requiredConfirmations, item.scenario === 'mrc20_mint' ? 3 : 2);
    assert.ok(submitted[0]?.[item.submitKey], `${item.scenario} missing ${item.submitKey}`);
    service.stopPolling();
  }
});


test('confirm fee guard requotes state without signing or submit', async () => {
  const client = fakeClient({
    createPrepayOrder: async () => ({ orderId: 'aa'.repeat(32), bridgeAddress: '1Bridge11111111111111111111', btcFeeSats: 2000, btcFeeAddress: 'x', confirmNumber: 2 }),
  });
  let signed = 0;
  const { service } = await makeService(client, {
    signScenario: async () => { signed += 1; throw new Error('must not sign'); },
  });
  const quote = await service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  const result = await service.confirm(quote.jobId);
  assert.equal(result.ok, false);
  assert.equal(result.job?.state, 'quote');
  assert.equal(result.job?.error?.fundsMoved, false);
  assert.equal(signed, 0);
  assert.equal(client.calls.submit, 0);
});

test('submit failure with server sourceTxid resumes as bridging; otherwise fails fundsMoved false', async () => {
  const resumed = fakeClient({
    submitPrepayOrder: async () => { throw new Error('network dropped'); },
    getOrderStatus: async () => ({ kind: 'ok', data: { sourceTxid: '44'.repeat(32) } }),
  });
  const a = await makeService(resumed);
  const q1 = await a.service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  assert.equal((await a.service.confirm(q1.jobId)).job?.state, 'bridging');
  a.service.stopPolling();

  const failed = fakeClient({
    // An explicit 4xx/API rejection (server answered) is definitively pre-broadcast.
    submitPrepayOrder: async () => { throw new OctopusBridgeApiError(400, JSON.stringify({ message: 'rejected' })); },
    getOrderStatus: async () => ({ kind: 'ok', data: { sourceTxid: null } }),
  });
  const b = await makeService(failed);
  const q2 = await b.service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  const result = await b.service.confirm(q2.jobId);
  assert.equal(result.job?.state, 'failed');
  assert.equal(result.job?.error?.fundsMoved, false);
});

test('bridge treats a zero pool cap as a blocker and re-checks liquidity before confirm', async () => {
  const zeroClient = fakeClient({
    feeQuote: async () => feeQuote({ maxSingleRedeemAmount: '0', hotVaultReplenishingMessage: '热钱包补充中' }),
  });
  const a = await makeService(zeroClient);
  const zeroJob = await a.service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'METAID', fromChain: 'mvc', amount: '10' });
  const blocker = zeroJob.blockers.find((item) => item.code === 'pool_cap');
  assert.ok(blocker, 'zero cap must block the quote');
  assert.match(blocker.messageEn, /unavailable|max 0/i);
  assert.match(blocker.messageZh, /热钱包补充中/);

  // Quote passes while the vault has liquidity; the cap then drops to 0 before confirm.
  let feeCalls = 0;
  const flipClient = fakeClient({
    feeQuote: async () => {
      feeCalls += 1;
      return feeCalls === 1
        ? feeQuote({ maxSingleRedeemAmount: '10' })
        : feeQuote({ maxSingleRedeemAmount: '0', hotVaultReplenishingMessage: '热钱包补充中' });
    },
  });
  const b = await makeService(flipClient);
  const quote = await b.service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'METAID', fromChain: 'mvc', amount: '5' });
  assert.equal(quote.blockers.length, 0);
  const result = await b.service.confirm(quote.jobId);
  assert.equal(result.ok, false);
  assert.equal(result.job?.state, 'quote');
  assert.equal(result.job?.error?.fundsMoved, false);
  assert.ok(result.job?.blockers.some((item) => item.code === 'pool_cap'));
  assert.equal(flipClient.calls.create, 0, 'must not create a bridge order after liquidity vanished');
});

test('ambiguous submit outcome reconciles instead of claiming funds did not move', async () => {
  const client = fakeClient({
    submitPrepayOrder: async () => { throw new Error('Bridge API timeout after 90000ms'); },
    getOrderStatus: async () => { throw new Error('status timeout'); },
  });
  const a = await makeService(client);
  const q1 = await a.service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  const r1 = await a.service.confirm(q1.jobId);
  assert.equal(r1.ok, true);
  assert.equal(r1.job?.state, 'bridging');
  assert.equal(r1.job?.error?.fundsMoved, true);
  assert.match(String(r1.job?.error?.messageEn), /unclear|uncertain|may still/i);
  a.service.stopPolling();

  // Server-visible progress later resolves the warning.
  let progressed = false;
  const resolvingClient = fakeClient({
    submitPrepayOrder: async () => { throw new Error('network reset'); },
    getOrderStatus: async () => progressed
      ? { kind: 'ok', data: { sourceTxid: '33'.repeat(32), stage: 'confirming', sourceConfirmations: 0, requiredConfirmations: 2 } }
      : { kind: 'ok', data: { sourceTxid: null, stage: 'awaiting_source_tx', sourceConfirmations: null, requiredConfirmations: 2 } },
  });
  const b = await makeService(resolvingClient, { getWalletTxStatus: async () => ({ confirmations: 0, confirmed: false }) });
  const q2 = await b.service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  const r2 = await b.service.confirm(q2.jobId);
  assert.equal(r2.job?.error?.fundsMoved, true);
  b.service.stopPolling();
  await new Promise((resolve) => setTimeout(resolve, 5));
  b.service.stopPolling();
  progressed = true;
  await b.service.pollOnce();
  assert.equal(b.service.get(q2.jobId)?.state, 'bridging');
  assert.equal(b.service.get(q2.jobId)?.error, null);
  b.service.stopPolling();

  // Ten minutes without any server-visible progress fails with fundsMoved=true.
  let now = 1_700_000_000_000;
  const timeoutClient = fakeClient({
    submitPrepayOrder: async () => { throw new Error('socket hang up'); },
    getOrderStatus: async () => ({ kind: 'ok', data: { sourceTxid: null, stage: 'awaiting_source_tx', sourceConfirmations: null, requiredConfirmations: 2 } }),
  });
  const c = await makeService(timeoutClient, {
    now: () => now,
    getWalletTxStatus: async () => ({ confirmations: 0, confirmed: false }),
  });
  const q3 = await c.service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  await c.service.confirm(q3.jobId);
  c.service.stopPolling();
  now += 10 * 60 * 1000 + 1;
  await c.service.pollOnce();
  const expired = c.service.get(q3.jobId);
  assert.equal(expired?.state, 'failed');
  assert.equal(expired?.error?.fundsMoved, true);
  assert.match(String(expired?.error?.messageEn), /could not be confirmed|may or may not/i);
});

test('poller uses wallet confirmations, falls back to list, completes exactly once, and wakes on_complete', async () => {
  let orderCalls = 0;
  const client = fakeClient({
    getOrderStatus: async () => {
      orderCalls += 1;
      return { kind: 'unsupported' };
    },
    queryTransactionsByAddress: async () => [{ originTxid: '33'.repeat(32), status: 'success', targetTxid: '55'.repeat(32) }],
  });
  const notices: string[] = [];
  const wakes: string[] = [];
  const { service } = await makeService(client, {
    getWalletTxStatus: async () => ({ confirmations: 2 }),
    notifyJob: (record: any, target: string) => { notices.push(`${record.view.jobId}:${target}`); },
    wakeOnComplete: (record: any, target: string) => { wakes.push(`${record.view.jobId}:${target}`); },
    resolveNoticeSession: () => 'focused',
  });
  const quote = await service.createQuote({ sessionId: 'origin', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005', onComplete: 'then report it' });
  await service.confirm(quote.jobId);
  const before = service.getRecord(quote.jobId)?.view.lastConfirmationAt;
  await service.pollOnce();
  const done = service.get(quote.jobId);
  assert.equal(done?.state, 'completed');
  assert.equal(done?.targetTxid, '55'.repeat(32));
  assert.equal(done?.confirmations, 2);
  assert.ok((done?.lastConfirmationAt ?? 0) >= (before ?? 0));
  assert.equal(notices.length, 1);
  assert.equal(notices[0], `${quote.jobId}:focused`);
  assert.equal(wakes.length, 1);
  await service.pollOnce();
  assert.equal(notices.length, 1);
  assert.equal(wakes.length, 1);
  service.stopPolling();
});

test('poller adopts server required confirmations and emits only when the view changes', async () => {
  let requiredConfirmations = 2;
  const client = fakeClient({
    getOrderStatus: async () => ({
      kind: 'ok',
      data: {
        status: 'doing',
        stage: 'confirming',
        sourceTxid: '33'.repeat(32),
        sourceConfirmations: 0,
        requiredConfirmations,
        targetTxid: null,
        targetTxids: [],
        failureReason: null,
      },
    }),
  });
  const { service, events } = await makeService(client, {
    getWalletTxStatus: async () => { throw new Error('wallet status unavailable'); },
  });
  const quote = await service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  await service.confirm(quote.jobId);
  events.length = 0;
  await service.pollOnce();
  await service.pollOnce();
  assert.equal(events.length, 0, 'unchanged polling ticks must not persist/emit');

  requiredConfirmations = 5;
  await service.pollOnce();
  assert.equal(service.get(quote.jobId)?.requiredConfirmations, 5);
  assert.equal(events.length, 1);
  await service.pollOnce();
  assert.equal(events.length, 1, 'adopting the same value again is not a change');
  service.stopPolling();
});

test('poller uses MVC wallet address for MVC sources and never decreases confirmations', async () => {
  let serverConfirmations = 3;
  let walletResult: any = { confirmed: false, confirmations: 0 };
  const receivers: Array<string | undefined> = [];
  const client = fakeClient({
    getOrderStatus: async () => ({
      kind: 'ok',
      data: {
        status: 'doing',
        stage: 'confirming',
        sourceTxid: '33'.repeat(32),
        sourceConfirmations: serverConfirmations,
        requiredConfirmations: 5,
        targetTxid: null,
        targetTxids: [],
        failureReason: null,
      },
    }),
  });
  const { service } = await makeService(client, {
    getWalletTxStatus: async (_deps: any, input: any) => {
      receivers.push(input.receiver);
      return walletResult;
    },
  });
  const quote = await service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'WBTC', fromChain: 'mvc', amount: '0.0001' });
  await service.confirm(quote.jobId);
  const record = service.getRecord(quote.jobId)!;
  const mvcAddress = record.view.mvcAddress;

  await service.pollOnce();
  assert.equal(service.get(quote.jobId)?.confirmations, 3);
  assert.ok(receivers.length > 0);
  assert.ok(receivers.every((receiver) => receiver === mvcAddress));

  serverConfirmations = 1;
  walletResult = { confirmed: false, confirmations: 0 };
  await service.pollOnce();
  assert.equal(service.get(quote.jobId)?.confirmations, 3, 'unconfirmed MVC wallet evidence cannot decrease the count');

  walletResult = { confirmed: true };
  await service.pollOnce();
  assert.equal(service.get(quote.jobId)?.confirmations, 3, 'confirmed-without-count is clamped to one but cannot decrease the count');

  walletResult = { confirmed: true, confirmations: 4 };
  await service.pollOnce();
  assert.equal(service.get(quote.jobId)?.confirmations, 4);
  service.stopPolling();
});

test('startup recovery marks interrupted signing rows failed or bridging from order status', async () => {
  const client = fakeClient({ getOrderStatus: async () => ({ kind: 'ok', data: { sourceTxid: null } }) });
  const { service } = await makeService(client);
  const quote = await service.createQuote({ sessionId: 's1', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  const record = service.getRecord(quote.jobId)!;
  record.view.state = 'signing';
  record.orderJson = { orderId: 'aa'.repeat(32) };
  service.store.update(quote.jobId, { view: record.view, orderJson: record.orderJson });
  await service.recoverStartup();
  assert.equal(service.get(quote.jobId)?.state, 'failed');
  assert.equal(service.get(quote.jobId)?.error?.fundsMoved, false);
  service.stopPolling();
});

function fakeFunding(address: string, value: number, seed: number) {
  const tx = new bitcoin.Transaction();
  tx.version = 2;
  tx.addInput(Buffer.alloc(32, seed), 0);
  tx.addOutput(bitcoin.address.toOutputScript(address, NETWORK), value);
  return { txid: tx.getId(), rawTx: tx.toHex() };
}

test('signer real SDK builds btc mint outputs bridge+fee+change and audits stranded outputs', async () => {
  const wallet = new BtcWallet({ coinType: CoinType.MVC, addressType: AddressType.SameAsMvc, addressIndex: 0, network: 'livenet', mnemonic: MNEMONIC });
  const address = wallet.getAddress();
  const funding = fakeFunding(address, 100_000, 7);
  const store = { getMetabotWalletByMetabotId: () => ({ mnemonic: MNEMONIC, path: "m/44'/10001'/0'/0/0" }) } as any;
  const ctx = await deriveAssetBridgeWalletContext(store, 1);
  const signed = await signBtcBridgeSend({
    context: ctx,
    outputs: [
      { address, satoshis: 5_000 },
      { address, satoshis: 1_000 },
    ],
    feeRate: 2,
    utxos: [{ txId: funding.txid, outputIndex: 0, satoshis: 100_000, address, rawTx: funding.rawTx }],
  });
  const summary = summarizeRawTx(signed.txHex);
  const values = summary.outputs.map((output) => output.value).sort((a, b) => a - b);
  assert.deepEqual(values.slice(0, 2), [1000, 5000]);
  assert.ok(values.length >= 2);
  assert.ok(signed.feeSats > 0);

  let refused = false;
  for (const sats of Array.from({ length: 4000 }, (_, index) => 6_001 + index)) {
    const smallFunding = fakeFunding(address, sats, 8);
    try {
      await signBtcBridgeSend({
        context: ctx,
        outputs: [
          { address, satoshis: 5_000 },
          { address, satoshis: 1_000 },
        ],
        feeRate: 2,
        utxos: [{ txId: smallFunding.txid, outputIndex: 0, satoshis: sats, address, rawTx: smallFunding.rawTx }],
      });
    } catch (error) {
      if (/cannot be spent under the inscription-carrier rule/.test(String((error as Error).message))) {
        refused = true;
        break;
      }
    }
  }
  assert.equal(refused, true, 'some small-change case must be refused');

  const sweepFunding = fakeFunding(address, 20_000, 9);
  const sweepUtxos = [{ txId: sweepFunding.txid, outputIndex: 0, satoshis: 20_000, address, rawTx: sweepFunding.rawTx }];
  const maxAmount = await calculateBtcMintMaxAmount({
    context: ctx,
    serviceAddress: address,
    serviceSats: 1_000,
    feeRate: 2,
    utxos: sweepUtxos,
  });
  assert.ok(maxAmount > 0);
  const sweep = await signBtcBridgeSend({
    context: ctx,
    outputs: [
      { address, satoshis: maxAmount },
      { address, satoshis: 1_000 },
    ],
    feeRate: 2,
    utxos: sweepUtxos,
  });
  assert.equal(summarizeRawTx(sweep.txHex).outputs.length, 2);
});

test('mrc20 service output reaches sign options and submitSigned replaces direct broadcasts', async () => {
  const store = {} as any;
  const calls: string[] = [];
  let seenService: any = null;
  const result = await executeMrc20Transfer(store, {
    metabotId: 1,
    asset: { mrc20Id: 'mrc-id', decimal: 4, address: 'addr', symbol: 'METAID' },
    toAddress: 'bridge',
    amount: '1.25',
    feeRate: 2,
  }, {
    deriveWalletContext: async () => ({ wallet: {} as any, address: 'addr' }),
    fetchFundingUtxos: async () => [{ txId: '11'.repeat(32), outputIndex: 0, satoshis: 10000 }],
    fetchMrc20Utxos: async () => [{ txId: '22'.repeat(32), outputIndex: 0, mrc20s: [{ amount: '12500' }] }],
    signTransfer: async ({ input }: any) => {
      seenService = input.service;
      return { commitTxHex: 'aa', revealTxHex: 'bb', totalFeeSats: 300 };
    },
    broadcastCommit: async () => { calls.push('commit'); return 'bad'; },
    broadcastReveal: async () => { calls.push('reveal'); return 'bad'; },
    decodeTx: () => { throw new Error('synthetic hex'); },
  } as any, {
    service: { address: 'fee', satoshis: 1000 },
    submitSigned: async () => ({ commitTxId: '33'.repeat(32), revealTxId: '44'.repeat(32) }),
  });
  assert.deepEqual(seenService, { address: 'fee', satoshis: 1000 });
  assert.deepEqual(calls, []);
  assert.equal(result.commitTxId, '33'.repeat(32));
  assert.equal(result.revealTxId, '44'.repeat(32));

  await assert.rejects(
    executeMrc20Transfer(store, {
      metabotId: 1,
      asset: { mrc20Id: 'mrc-id', decimal: 4, address: 'addr', symbol: 'METAID' },
      toAddress: 'bridge',
      amount: '1.25',
      feeRate: 2,
    }, {
      deriveWalletContext: async () => ({ wallet: {} as any, address: 'addr' }),
      fetchFundingUtxos: async () => [{ txId: '11'.repeat(32), outputIndex: 0, satoshis: 10000 }],
      fetchMrc20Utxos: async () => [{ txId: '22'.repeat(32), outputIndex: 0, mrc20s: [{ amount: '12500' }] }],
      signTransfer: async () => ({ commitTxHex: 'aa', revealTxHex: 'bb', totalFeeSats: 300 }),
      broadcastCommit: async () => { calls.push('commit'); return 'bad'; },
      broadcastReveal: async () => { calls.push('reveal'); return 'bad'; },
    } as any, {
      submitSigned: async () => ({ commitTxId: '', revealTxId: '' }),
    }),
    /submitSigned did not return commitTxId and revealTxId/,
  );
  assert.deepEqual(calls, [], 'missing submitSigned txids must not fall back to direct broadcasts');
});


test('real MRC20 commit/reveal signing places the service output in commit', async () => {
  const wallet = new BtcWallet({ coinType: CoinType.MVC, addressType: AddressType.SameAsMvc, addressIndex: 0, network: 'livenet', mnemonic: MNEMONIC });
  const serviceWallet = new BtcWallet({ coinType: CoinType.MVC, addressType: AddressType.SameAsMvc, addressIndex: 1, network: 'livenet', mnemonic: MNEMONIC });
  const address = wallet.getAddress();
  const serviceAddress = serviceWallet.getAddress();
  const funding = fakeFunding(address, 20_000, 11);
  const token = fakeFunding(address, 2_000, 12);
  const store = { getMetabotWalletByMetabotId: () => ({ mnemonic: MNEMONIC, path: "m/44'/10001'/0'/0/0" }) } as any;
  const result = await executeMrc20Transfer(store, {
    metabotId: 1,
    asset: { mrc20Id: 'ab'.repeat(32), decimal: 2, address, symbol: 'T' },
    toAddress: serviceAddress,
    amount: '1',
    feeRate: 2,
  }, {
    fetchFundingUtxos: async () => [{ txId: funding.txid, outputIndex: 0, satoshis: 20_000, address, rawTx: funding.rawTx }],
    fetchMrc20Utxos: async () => [{ txId: token.txid, outputIndex: 0, satoshis: 2_000, address, rawTx: token.rawTx, mrc20s: [{ amount: '1000' }] }],
  } as any, {
    dryRun: true,
    service: { address: serviceAddress, satoshis: 1_000 },
  });
  const commit = bitcoin.Transaction.fromHex(result.commitTxHex);
  const serviceScript = bitcoin.address.toOutputScript(serviceAddress, NETWORK);
  assert.ok(commit.outs.some((output) => output.value === 1_000 && output.script.equals(serviceScript)));
  assert.ok(result.totalFeeSats > 0);

  const reveal = bitcoin.Transaction.fromHex(result.revealTxHex);
  const commitInputIndexes = reveal.ins
    .map((input, index) => ({ input, index }))
    .filter(({ input }) => Buffer.from(input.hash).reverse().toString('hex') === commit.getId())
    .map(({ index }) => index);
  assert.equal(commitInputIndexes.length, 1, 'fixed backend rule: exactly one reveal input spends the commit tx');
  assert.notEqual(commitInputIndexes[0], 0, 'the SDK places the commit input after token inputs and that remains valid');
});

test('asset bridge fences round-trip and reject non-canonical job ids', () => {
  const jobId = 'ab_123e4567-e89b-42d3-a456-426614174000';
  const card = formatAssetBridgeCardFence({ v: 1, jobId, scenario: 'btc_mint', symbol: 'BTC', targetSymbol: 'WBTC', amountDisplay: '0.001', state: 'quote' });
  const body = card.split('\n')[1];
  assert.equal(parseAssetBridgeCardFence(body)?.jobId, jobId);
  assert.equal(parseAssetBridgeCardFence(JSON.stringify({ v: 1, jobId: 'evil', scenario: 'btc_mint', symbol: 'BTC', targetSymbol: 'WBTC', amountDisplay: '1', state: 'quote' })), null);
  const notice = formatAssetBridgeNoticeFence({ v: 1, jobId, status: 'completed', scenario: 'btc_mint', symbol: 'BTC', targetSymbol: 'WBTC', amountDisplay: '0.001', targetChain: 'mvc', durationSec: 12 });
  assert.equal(parseAssetBridgeNoticeFence(notice.split('\n')[1])?.durationSec, 12);

  const captured = recordCapturedNftCardFences([], extractEmittedNftCardFences('asset_bridge_quote', card));
  assert.equal(captured.length, 1);
  assert.equal(selectMissingNftCardFences(captured, ['quote prepared without the fence']).length, 1);
  assert.equal(selectMissingNftCardFences(captured, [card]).length, 0);
});

test('cowork cross-session accepts the asset-bridge pseudo source namespace', () => {
  const sessions = new Map<string, any>([['target-session', { id: 'target-session', sessionType: 'standard' }]]);
  const store = {
    getSession: (id: string) => sessions.get(id) ?? null,
    getSessionMetadata: (id: string) => sessions.get(id) ?? null,
    addMessage: (id: string, message: any) => ({ id: 'm1', timestamp: 1, ...message }),
  } as any;
  const service = new CoworkCrossSessionService(store);
  const result = service.insertUserMessage({
    sourceSessionId: 'asset-bridge:ab_123e4567-e89b-42d3-a456-426614174000',
    targetSessionId: 'target-session',
    message: 'completed; carry out the owner follow-up',
  });
  assert.equal(result.ok, true);
});

test('stopPolling during an in-flight pollOnce prevents scheduling any further timer ticks', async () => {
  let resolveStatus: ((value: unknown) => void) | null = null;
  let statusCalls = 0;
  const client = fakeClient({
    getOrderStatus: async () => {
      statusCalls += 1;
      return await new Promise((resolve) => {
        resolveStatus = resolve;
      });
    },
  });
  const { service } = await makeService(client);
  const quote = await service.createQuote({ sessionId: 's-poll-stop', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  await service.confirm(quote.jobId);
  // Wait for the initial setTimeout(tick, 0) to enter getOrderStatus inside pollOnce().
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(statusCalls, 1, 'initial tick should be in flight');
  // Stop polling while pollOnce() is still awaiting getOrderStatus.
  service.stopPolling();
  resolveStatus?.({ kind: 'not_found' });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal((service as any).timer, null, 'stopped poller must not reschedule a timer after in-flight pollOnce resolves');
  assert.equal(statusCalls, 1, 'no extra poll should occur after stopPolling');
});

/** A bridge API client that fails loudly on any call: masked paths must never reach it. */
function strictClient() {
  const boom = async (name: string) => { throw new Error(`unexpected bridge API call: ${name}`); };
  return fakeClient({
    assetList: () => boom('assetList'),
    feeQuote: () => boom('feeQuote'),
    createPrepayOrder: () => boom('createPrepayOrder'),
    submitPrepayOrder: () => boom('submitPrepayOrder'),
    getOrderStatus: () => boom('getOrderStatus'),
    queryTransactionsByAddress: () => boom('queryTransactionsByAddress'),
  });
}

test('masked asset bridge mounts no agent tools', () => {
  let built = 0;
  const unreachable = (name: string) => () => { throw new Error(`${name} must not be reachable`); };
  const tools = buildAssetBridgeAgentTools({
    tool: () => { built += 1; return { name: 'tool' }; },
    control: { createQuote: unreachable('createQuote'), getJob: unreachable('getJob'), listJobs: unreachable('listJobs') },
    sessionId: 's-masked-tools',
    resolveMetabotId: () => 1,
  });
  if (ASSET_BRIDGE_ENABLED) assert.equal(tools.length, 4, 'enabled bridge mounts assets + quote + status + history');
  else assert.deepEqual(tools, [], 'masked bridge mounts no tool at all');
  assert.equal(built, ASSET_BRIDGE_ENABLED ? 4 : 0);
  // The runner must keep mounting through the gated builder, so the gate above
  // stays the single choke point for both tools.
  const runnerSource = readFileSync(new URL('../src/main/libs/coworkRunner.ts', import.meta.url), 'utf8');
  assert.match(runnerSource, /if \(this\.assetBridgeTools && mountFinancialTools\) \{\s*memoryTools\.push\(\s*\.\.\.buildAssetBridgeAgentTools\(/);
  assert.doesNotMatch(runnerSource, /tool\(\s*['"`]asset_bridge_(?:quote|status)['"`]/, 'runner must not register asset bridge tools directly');
});

test('masked asset bridge refuses to quote, refresh, or confirm without touching the bridge API or the stored job', async () => {
  const live = await makeService();
  const quote = await live.service.createQuote({ sessionId: 's-masked', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  const { service: masked, events } = await makeService(strictClient(), { enabled: false }, live.db);
  await assert.rejects(
    masked.createQuote({ sessionId: 's-masked', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' }),
    (error: Error) => error.message === ASSET_BRIDGE_DISABLED_MESSAGE,
  );
  assert.deepEqual(await masked.refreshQuote(quote.jobId), { ok: false, error: ASSET_BRIDGE_DISABLED_MESSAGE });
  assert.deepEqual(await masked.confirm(quote.jobId), { ok: false, error: ASSET_BRIDGE_DISABLED_MESSAGE });
  // The pending quote is left exactly as it was and nothing was emitted.
  assert.equal(masked.get(quote.jobId)?.state, 'quote');
  assert.equal(masked.store.listByMetabot(1).length, 1);
  assert.deepEqual(events, []);
});

test('masked asset bridge keeps tracking an already-broadcast bridge to arrival', async () => {
  const live = await makeService();
  const quote = await live.service.createQuote({ sessionId: 's-inflight', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005', onComplete: 'then report it' });
  assert.equal((await live.service.confirm(quote.jobId)).job?.state, 'bridging');
  live.service.stopPolling();
  const notices: string[] = [];
  const wakes: string[] = [];
  const { service: masked } = await makeService(
    fakeClient({
      getOrderStatus: async () => ({ kind: 'unsupported' }),
      queryTransactionsByAddress: async () => [{ originTxid: '33'.repeat(32), status: 'success', targetTxid: '55'.repeat(32) }],
    }),
    {
      enabled: false,
      getWalletTxStatus: async () => ({ confirmations: 2 }),
      notifyJob: (record: any, target: string) => { notices.push(`${record.view.jobId}:${target}`); },
      wakeOnComplete: (record: any, target: string) => { wakes.push(`${record.view.jobId}:${target}`); },
    },
    live.db,
  );
  await masked.recoverStartup();
  assert.equal((masked as any).pollingActive, true, 'startup recovery resumes polling for the in-flight job');
  masked.stopPolling();
  await masked.pollOnce();
  const done = masked.get(quote.jobId);
  assert.equal(done?.state, 'completed');
  assert.equal(done?.targetTxid, '55'.repeat(32));
  assert.deepEqual(notices, [`${quote.jobId}:s-inflight`]);
  assert.deepEqual(wakes, [`${quote.jobId}:s-inflight`]);
});

test('the service kill switch defaults to ASSET_BRIDGE_ENABLED', async () => {
  const db = await memoryDb();
  ensureAssetBridgeSchema(db);
  // No `enabled` dep: the service must fall back to the kill switch. Masked,
  // the quote is refused before the bridge API is touched; enabled, it succeeds.
  let clientCalls = 0;
  const client = fakeClient({ assetList: async () => { clientCalls += 1; return assetList(); } });
  const service = new AssetBridgeService(metabotStore(), db, serviceDeps(client) as any);
  const attempt = service.createQuote({ sessionId: 's-default', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  if (ASSET_BRIDGE_ENABLED) assert.equal((await attempt).state, 'quote');
  else {
    await assert.rejects(attempt, (error: Error) => error.message === ASSET_BRIDGE_DISABLED_MESSAGE);
    assert.equal(clientCalls, 0, 'a masked quote must be refused before the bridge API is called');
  }
});

test('asset bridge prompt seams are well-formed in both kill-switch states', () => {
  const mobileBase = { surface: 'mobile_cloud' as const, presentation: 'mobile_phone' as const, hasOwnerUpdate: true, hasProjector: false, hasDesktopBrowser: false, hasWebSearch: true };
  const desktop = buildOwnerInteractionPrompt({ surface: 'desktop_studio', presentation: 'projector_right_pane', hasOwnerUpdate: true, hasProjector: true, hasDesktopBrowser: true, hasWebSearch: true });
  const mobile = buildOwnerInteractionPrompt({ ...mobileBase, mobileExpansions: ['financial'] });
  const mobileCore = buildOwnerInteractionPrompt(mobileBase);
  const mobileMode = buildMobileModePrompt({ includeSharedOwnerRules: false });
  const projector = buildProjectorModePrompt();
  // While masked no prompt may name the bridge at all, and in neither state may
  // a splice seam leak interpolation syntax.
  const mentionsBridge = /asset_bridge|asset-bridge-card|Asset Bridge|asset bridge/i;
  for (const [name, prompt] of Object.entries({ desktop, mobile, mobileCore, mobileMode, projector })) {
    assert.equal(mentionsBridge.test(prompt), ASSET_BRIDGE_ENABLED, `${name} prompt bridge mention`);
    assert.doesNotMatch(prompt, /\$\{ASSET_BRIDGE_PROMPT/, `${name} prompt has an unrendered seam`);
  }
  const seam = (prompt: string, enabledText: string, maskedText: string) =>
    assert.ok(prompt.includes(ASSET_BRIDGE_ENABLED ? enabledText : maskedText), `prompt lacks its ${ASSET_BRIDGE_ENABLED ? 'enabled' : 'masked'} seam text`);
  seam(desktop, '```ft-*-card, ```asset-bridge-card, and ```paybuzz-card render natively', '```ft-*-card, and ```paybuzz-card render natively');
  seam(desktop, '**Token, FT & Asset Bridge card suite (`wallet_token_card`,', '**Token, FT card suite (`wallet_token_card`,');
  seam(desktop, '`wallet_mrc20_send`, `asset_bridge_assets`, `asset_bridge_quote`, `asset_bridge_status`, `asset_bridge_history`, `wallet_resolve_global_metaid`).**', '`wallet_mrc20_send`, `wallet_resolve_global_metaid`).**');
  seam(desktop, 'cancel management; call `asset_bridge_assets` to check supported MetaID Market Bridge pairs/limits (BTC ⇄ mBTC, MRC-20 ⇄ MVC such as MC and METAID), `asset_bridge_quote` only to prepare an owner-confirmed MVC ⇄ BTC / MRC-20 ⇄ MVC bridge quote (it never starts a bridge), `asset_bridge_status` for one bridge job, and `asset_bridge_history` for recent cross-chain bridge records; use `wallet_resolve_global_metaid`', 'cancel management; use `wallet_resolve_global_metaid`');
  seam(desktop, 'every host-emitted ```token-card, ```mrc20-market-list-card, ```ft-*-card, and ```asset-bridge-card fenced block verbatim', 'every host-emitted ```token-card, ```mrc20-market-list-card, ```ft-*-card fenced block verbatim');
  seam(mobile, '(except token/FT, NFT/digital goods, and asset bridge queries when financial tools are active', '(except token/FT, NFT/digital goods queries when financial tools are active');
  seam(mobileMode, '```ft-*-card, ```asset-bridge-card, ```nft-*-card', '```ft-*-card, ```nft-*-card');
  seam(mobileMode, 'NFTs/digital goods, or cross-chain asset bridges)', 'NFTs/digital goods)');
  assert.match(
    projector,
    ASSET_BRIDGE_ENABLED
      ? /```ft-action-card、```asset-bridge-card、```paybuzz-card）|```ft-action-card, ```asset-bridge-card, ```paybuzz-card\)/
      : /```ft-action-card、```paybuzz-card）|```ft-action-card, ```paybuzz-card\)/,
  );
});

test('metaid.market/bridge client defaults, normalization, frozen token filter, and manual review polling', async () => {
  const defaultClient = new OctopusBridgeClient({ fetchImpl: async () => response('{}') });
  assert.equal(defaultClient.getBaseUrl(), 'https://api.metaid.market/api-market/api/v1/bridge');

  const apiClient = new OctopusBridgeClient({
    baseUrl: 'https://api.metaid.market/api-market/api/v1/bridge',
    fetchImpl: async (url) => {
      if (String(url).endsWith('/assetList')) {
        return response(JSON.stringify({
          success: true,
          data: {
            net: 'livenet',
            feeBtc: 3,
            feeMvc: 1,
            amountLimitMinimum: '1000',
            amountLimitMaximum: '5000000',
            confirmSequence: [[0, 100000, 1, 1]],
            assetList: [
              {
                network: 'BTC',
                originSymbol: 'BTC',
                originTokenId: 'BTC',
                targetSymbol: 'MBTC',
                targetTokenId: 'f3bf58064d4a814149df16fea71d3f69c30460ee_b1ce7fc93d7c291b8ac489057d7bfbd126ed2480',
                targetTokenCodeHash: '',
                targetTokenGenesis: '',
                decimals: 8,
                trimDecimals: 0,
                isEnableMint: true,
                isEnableRedeem: true,
              },
              {
                network: 'MRC20',
                originSymbol: 'LEGACY_MC',
                originTokenId: 'old',
                targetSymbol: 'MC',
                targetTokenId: 'old_07e4c5a9f866164108de005be81d40ccbd2e964c',
                targetTokenCodeHash: 'old',
                targetTokenGenesis: '07e4c5a9f866164108de005be81d40ccbd2e964c',
                decimals: 8,
                trimDecimals: 0,
              },
            ],
          },
        }));
      }
      return response(JSON.stringify({
        success: true,
        data: {
          orderId: 'aa'.repeat(32),
          type: 'btcToMvc',
          status: 'doing',
          stage: 'pending_manual_review',
          originTxid: '33'.repeat(32),
          confirmations: 2,
          confirmNumber: 2,
          payoutRetrying: false,
        },
      }));
    },
  });

  const list = await apiClient.assetList();
  assert.equal(list.assetList.length, 1, 'frozen legacy genesis should be filtered out');
  assert.equal(list.assetList[0].targetSymbol, 'mBTC', 'MBTC should normalize to mBTC');
  assert.equal(list.assetList[0].targetTokenCodeHash, 'f3bf58064d4a814149df16fea71d3f69c30460ee');
  assert.equal(list.assetList[0].targetTokenGenesis, 'b1ce7fc93d7c291b8ac489057d7bfbd126ed2480');

  const statusRes = await apiClient.getOrderStatus('aa'.repeat(32));
  assert.equal(statusRes.kind, 'ok');
  if (statusRes.kind === 'ok') {
    assert.equal(statusRes.data.stage, 'pending_manual_review');
    assert.equal(statusRes.data.sourceTxid, '33'.repeat(32));
    assert.equal(statusRes.data.sourceConfirmations, 2);
    assert.equal(statusRes.data.requiredConfirmations, 2);
  }

  // Redeem hot-vault cap blocker
  const redeemCapClient = fakeClient({
    feeQuote: async () => feeQuote({ maxSingleRedeemAmount: '0.00005', hotVaultReplenishingMessage: '热钱包补充中' }),
  });
  const { service: capSvc } = await makeService(redeemCapClient);
  const redeemBlocked = await capSvc.createQuote({ sessionId: 's-cap', metabotId: 1, asset: 'mBTC', fromChain: 'mvc', amount: '0.0001' });
  assert.ok(redeemBlocked.blockers.some((b) => b.code === 'pool_cap'));
  assert.equal(redeemBlocked.poolCapDisplay, '0.00005');

  // pending_manual_review stage is preserved during pollOnce
  const reviewClient = fakeClient({
    getOrderStatus: async () => ({
      kind: 'ok',
      data: {
        status: 'doing',
        stage: 'pending_manual_review',
        sourceTxid: '33'.repeat(32),
        sourceConfirmations: 2,
        requiredConfirmations: 2,
        targetTxid: null,
        targetTxids: [],
        failureReason: null,
      },
    }),
  });
  const { service: reviewSvc } = await makeService(reviewClient, {
    getWalletTxStatus: async () => ({ confirmations: 2 }),
  });
  const rq = await reviewSvc.createQuote({ sessionId: 's-rev', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  await reviewSvc.confirm(rq.jobId);
  await reviewSvc.pollOnce();
  assert.equal(reviewSvc.get(rq.jobId)?.stage, 'pending_manual_review');
  reviewSvc.stopPolling();
});

// ============= BUG-1: quote availability merges the same-key SegWit form =============

// Lyra's real same-key pair (evidence: idbots-mobile-bug-lyra-20261225.md).
// The 52,000-sat UTXO f8ca6673…e274:3 sits on the SegWit form; pre-BUG-1 the
// bridge quote only fetched the legacy form and reported available 0.
const BUG1_LEGACY = '17uRphZoomjP1qDXZLdJeTj2BkBFrPasnk';
const BUG1_SEGWIT = 'bc1qfwa34lr44ydk8g7ttcz8eefeqyxqrrnaftat2x';

test('BUG-1: quote availability merges the same-key SegWit form; the dry-run signer stays legacy-only', async () => {
  const dryRunUtxoSets: Array<Array<{ address?: string }>> = [];
  const { service } = await makeService(fakeClient(), {
    deriveWalletContext: async () => ({ ...context(), btcAddress: BUG1_LEGACY }),
    fetchBtcUtxos: async (address: string) => {
      if (address === BUG1_SEGWIT) {
        return [{
          txId: 'f8ca6673c92e7674efd5c20e481b68456a6742741e8a15cfcf4d479b834ee274',
          outputIndex: 3,
          satoshis: 52000,
          address: BUG1_SEGWIT,
        } as any];
      }
      return [];
    },
    signBtc: async (params: any) => {
      dryRunUtxoSets.push(params.utxos);
      return { txid: '44'.repeat(32), txHex: '', feeSats: 300, outputs: [], spentUtxos: [] };
    },
  });
  const job = await service.createQuote({ sessionId: 's-bug1', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.0001' });
  assert.equal(job.balances.sourceAssetDisplay, '0.00052000', 'pre-BUG-1 this read 0.00000000');
  assert.equal(job.balances.btcSats, 52000);
  assert.equal(job.blockers.length, 0, 'the merged availability funds the quote — no insufficient blocker');
  assert.equal(dryRunUtxoSets.length, 1, 'the exact BTC miner-fee dry-run still ran');
  assert.equal(dryRunUtxoSets[0].length, 0, 'the signer-facing list is legacy-only: no P2WPKH inputs leak into signing');
});

test('BUG-1: an amount beyond the signer-reachable balance discloses the stranded SegWit leg', async () => {
  const { service } = await makeService(fakeClient(), {
    deriveWalletContext: async () => ({ ...context(), btcAddress: BUG1_LEGACY }),
    fetchBtcUtxos: async (address: string) => {
      if (address === BUG1_SEGWIT) {
        return [{
          txId: 'f8ca6673c92e7674efd5c20e481b68456a6742741e8a15cfcf4d479b834ee274',
          outputIndex: 3,
          satoshis: 52000,
          address: BUG1_SEGWIT,
        } as any];
      }
      return [];
    },
  });
  const job = await service.createQuote({ sessionId: 's-bug1b', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.0006' });
  const feeBlocker = job.blockers.find((b) => b.code === 'insufficient_btc_fee');
  assert.ok(feeBlocker, 'an unaffordable amount still blocks');
  assert.match(feeBlocker!.messageEn, /available 52000 sats/);
  assert.match(feeBlocker!.messageEn, /52000 sats on same-key SegWit .* not yet signer-spendable/,
    'the availability line says which part the signer cannot spend yet');
  assert.match(feeBlocker!.messageZh, /暂不可签名动用/);
});

test('BUG-1: "max" stays signer-achievable — legacy 0 sats yield a 0 max even with SegWit funds visible', async () => {
  const { service } = await makeService(fakeClient(), {
    deriveWalletContext: async () => ({ ...context(), btcAddress: BUG1_LEGACY }),
    fetchBtcUtxos: async (address: string) => {
      if (address === BUG1_SEGWIT) {
        return [{
          txId: 'f8ca6673c92e7674efd5c20e481b68456a6742741e8a15cfcf4d479b834ee274',
          outputIndex: 3,
          satoshis: 52000,
          address: BUG1_SEGWIT,
        } as any];
      }
      return [];
    },
  });
  const job = await service.createQuote({ sessionId: 's-bug1c', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: 'max' });
  assert.equal(job.amountDisplay, '0.00000000', 'max never counts the not-yet-signable SegWit leg');
  assert.ok(job.blockers.some((b) => b.code === 'insufficient_asset'));
});

test('Phase 4 hardening: mBTC alias on BTC, originTokenId lookup, BTC precision check, and offline startup resilience', async () => {
  const { service, db } = await makeService(fakeClient());
  // mBTC / WBTC accepted when fromChain is btc
  assert.equal(service.resolveScenario(assetList() as any, 'mBTC', 'btc').scenario, 'btc_mint');
  assert.equal(service.resolveScenario(assetList() as any, 'WBTC', 'btc').scenario, 'btc_mint');
  // MRC-20 disambiguation by originTokenId or targetTokenGenesis
  assert.equal(service.resolveScenario(assetList() as any, 'mrc-id', 'btc').scenario, 'mrc20_mint');
  assert.equal(service.resolveScenario(assetList() as any, 'ee'.repeat(32), 'mvc').scenario, 'mrc20_redeem');

  // BTC precision > 8 decimal places raises precision blocker instead of truncating silently
  const badPrecision = await service.createQuote({ sessionId: 's-p4', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.000050001' });
  assert.ok(badPrecision.blockers.some((b) => b.code === 'precision'), '9-decimal BTC amount must produce a precision blocker');

  // Startup recovery during transient offline/5xx network error on a signing row with an order keeps job bridging (never fundsMoved: false)
  const q = await service.createQuote({ sessionId: 's-offline', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  const store = new AssetBridgeStore(db);
  store.update(q.jobId, {
    view: { ...q, state: 'signing', orderId: 'aa'.repeat(32), updatedAt: Date.now() },
    orderJson: { orderId: 'aa'.repeat(32), bridgeAddress: '1Bridge11111111111111111111', btcFeeSats: 1000, btcFeeAddress: '1FeeAddress111111111111111111111', confirmNumber: 2 },
  });

  const offlineClient = fakeClient({
    getOrderStatus: async () => { throw new Error('ECONNRESET network down'); },
  });
  const { service: recoveredSvc } = await makeService(offlineClient, {}, db);
  await recoveredSvc.recoverStartup();
  const after = recoveredSvc.get(q.jobId);
  assert.equal(after?.state, 'bridging', 'offline startup recovery must not mark an order-created signing job as fundsMoved:false');
  assert.equal(after?.stage, 'confirming');
  assert.equal(after?.error?.fundsMoved, true);
  recoveredSvc.stopPolling();
});

test('Phase 4 cards: asset_bridge_assets and asset_bridge_history emit card fences', async () => {
  const { service } = await makeService(fakeClient());
  const q = await service.createQuote({ sessionId: 's-tools', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
  const tools = new Map<string, (args: any) => Promise<any>>();
  buildAssetBridgeAgentTools({
    tool: (name, _desc, _schema, handler) => { tools.set(name, handler); return { name }; },
    control: {
      listSupportedAssets: () => service.listSupportedAssets(),
      createQuote: (input) => service.createQuote(input),
      getJob: (id) => service.get(id),
      listJobs: (metabotId, limit) => service.listByMetabot(metabotId, limit),
    },
    sessionId: 's-tools',
    resolveMetabotId: () => 1,
  });

  const assetsRes = await tools.get('asset_bridge_assets')!({});
  const assetsText = assetsRes.content.map((c: any) => c.text).join('\n');
  assert.match(assetsText, /```asset-bridge-assets-card/);
  assert.match(assetsText, /METAID/);

  const historyRes = await tools.get('asset_bridge_history')!({ limit: 10 });
  const historyText = historyRes.content.map((c: any) => c.text).join('\n');
  assert.match(historyText, /```asset-bridge-history-card/);
  assert.ok(historyText.includes(q.jobId));
});

test('P1-2: confirm enforces assertChainWriteAllowed and rejects tampered fee/receive addresses or amounts before signing', async () => {
  const { USER_DATA_PATH_ENV, CHAIN_WRITES_ENABLE_ENV } = await import('../src/main/libs/runtimeDataPaths');
  const prevUserData = process.env[USER_DATA_PATH_ENV];
  const prevAllow = process.env[CHAIN_WRITES_ENABLE_ENV];

  // 1) Isolated user-data directory without CHAIN_WRITES_ENABLE_ENV blocks confirm() before signing
  try {
    process.env[USER_DATA_PATH_ENV] = '/tmp/idbots-isolated-p1-2-test';
    delete process.env[CHAIN_WRITES_ENABLE_ENV];
    const client = fakeClient();
    let signCalled = 0;
    const { service } = await makeService(client, {
      signScenario: async () => { signCalled += 1; throw new Error('must not sign'); },
    });
    const quote = await service.createQuote({ sessionId: 's-gate', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
    await assert.rejects(() => service.confirm(quote.jobId), /Real chain write refused/i);
    assert.equal(client.calls.create, 0);
    assert.equal(signCalled, 0);
    assert.equal(service.get(quote.jobId)?.state, 'quote', 'state must remain quote when chain-write gate refuses');
  } finally {
    if (prevUserData === undefined) delete process.env[USER_DATA_PATH_ENV];
    else process.env[USER_DATA_PATH_ENV] = prevUserData;
    if (prevAllow === undefined) delete process.env[CHAIN_WRITES_ENABLE_ENV];
    else process.env[CHAIN_WRITES_ENABLE_ENV] = prevAllow;
  }

  // 2) Tampered btcFeeAddress, receiveAddress, or receiveAmount must be rejected before signing
  const tamperCases: Array<{ label: string; orderOverride: Record<string, unknown>; expectedErr: RegExp }> = [
    {
      label: 'tampered btcFeeAddress',
      orderOverride: { btcFeeAddress: '1AttackerFeeAddress11111111111111' },
      expectedErr: /btcFeeAddress.*does not match/i,
    },
    {
      label: 'tampered receiveAddress',
      orderOverride: { receiveAddress: '1AttackerReceive1111111111111111' },
      expectedErr: /receiveAddress.*does not match/i,
    },
    {
      label: 'tampered receiveAmount',
      orderOverride: { receiveAmount: '0.00001' },
      expectedErr: /receiveAmount.*does not match/i,
    },
    {
      label: 'missing bridgeAddress',
      orderOverride: { bridgeAddress: '' },
      expectedErr: /missing bridgeAddress/i,
    },
  ];

  for (const tc of tamperCases) {
    let signed = 0;
    const cancelledOrders: string[] = [];
    const client = fakeClient({
      cancelPrepayOrder: async (id: string) => { cancelledOrders.push(id); },
      createPrepayOrder: async () => ({
        orderId: 'aa'.repeat(32),
        bridgeAddress: '1Bridge11111111111111111111',
        btcFeeSats: 1000,
        btcFeeAddress: '1FeeAddress111111111111111111111',
        confirmNumber: 2,
        ...tc.orderOverride,
      }),
    });
    const { service } = await makeService(client, {
      signScenario: async () => { signed += 1; throw new Error('must not sign'); },
    });
    const quote = await service.createQuote({ sessionId: 's-tamper', metabotId: 1, asset: 'BTC', fromChain: 'btc', amount: '0.00005' });
    const res = await service.confirm(quote.jobId);
    assert.equal(res.ok, false, `${tc.label}: confirm must reject`);
    assert.match(res.error ?? '', tc.expectedErr, tc.label);
    assert.equal(signed, 0, `${tc.label}: must not sign`);
    assert.equal(client.calls.submit, 0, `${tc.label}: must not submit`);
    assert.equal(cancelledOrders.length, 1, `${tc.label}: should cancel rejected prepay order`);
  }
});
