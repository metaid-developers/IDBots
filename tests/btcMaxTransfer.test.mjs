import assert from 'node:assert/strict';
import test from 'node:test';
import Module from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as bitcoin from 'bitcoinjs-lib';

const require = createRequire(import.meta.url);
const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

// Provide lightweight electron stub when loading compiled main-process modules under node --test.
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') {
    return { app: { getPath: () => '/tmp', getAppPath: () => projectRoot } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const { BtcWallet, CoinType, AddressType } = require('@metalet/utxo-wallet-service');
const {
  BTC_MIN_SPENDABLE_SATS,
  getBtcOutpointKey,
  hasProtectedBtcAssetMetadata,
  isSafePlainBtcUtxo,
} = await import('../dist-electron/main/services/btcSpendPolicy.js');
const {
  fetchBtcUtxoInventory,
  fetchProtectedMrc20Outpoints,
} = await import('../dist-electron/main/libs/btcApi.js');
const {
  calculateMaxTransferableBtc,
  estimateBtcFeeSats,
  estimateBtcTxVsize,
  getBtcOutputBytesForAddress,
  planBtcTransfer,
} = await import('../dist-electron/main/services/btcTransferPlanner.js');
const {
  buildTransferPreview,
  estimateMaxBtcTransfer,
  executeTransfer,
} = await import('../dist-electron/main/services/transferService.js');

const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const TEST_PATH = "m/44'/10001'/0'/0/0";
const WALLET = new BtcWallet({
  coinType: CoinType.MVC,
  addressType: AddressType.SameAsMvc,
  addressIndex: 0,
  network: 'livenet',
  mnemonic: TEST_MNEMONIC,
});
const BTC_ADDRESS = WALLET.getAddress();
const P2PKH_DEST = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const P2SH_DEST = '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy';
const P2WPKH_DEST = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const P2TR_DEST = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr';

const fakeStore = {
  getMetabotWalletByMetabotId(id) {
    if (id !== 1) return null;
    return { mnemonic: TEST_MNEMONIC, path: TEST_PATH };
  },
};

function makeFundingTx(satoshis, nonce) {
  const tx = new bitcoin.Transaction();
  tx.version = 2;
  tx.addInput(Buffer.alloc(32, nonce), 0);
  tx.addOutput(bitcoin.address.toOutputScript(BTC_ADDRESS, bitcoin.networks.bitcoin), satoshis);
  return { txId: tx.getId(), outputIndex: 0, satoshis, rawTx: tx.toHex(), address: BTC_ADDRESS, confirmed: true };
}

function stubNetwork({
  btcUtxos = [],
  mrc20BalanceList = [],
  mrc20UtxosByTick = {},
  failMrc20UtxoTicks = new Set(),
  failMrc20BalanceList = false,
} = {}) {
  const originalFetch = globalThis.fetch;
  const rawByTxId = new Map(btcUtxos.filter((u) => u.rawTx).map((u) => [u.txId, u.rawTx]));
  const broadcasts = [];

  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    const method = String(init?.method || 'GET').toUpperCase();

    if (href.includes('/wallet-api/v3/mrc20/address/balance-list')) {
      if (failMrc20BalanceList) {
        throw new Error('request timeout after 2500ms');
      }
      return new Response(JSON.stringify({ code: 0, data: { list: mrc20BalanceList } }), { status: 200 });
    }

    if (href.includes('/wallet-api/v3/mrc20/address/utxo')) {
      const parsed = new URL(href);
      const tickId = parsed.searchParams.get('tickId') || '';
      if (failMrc20UtxoTicks.has(tickId)) {
        return new Response(JSON.stringify({ code: 500, message: 'indexer error' }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ code: 0, data: { list: mrc20UtxosByTick[tickId] || [] } }),
        { status: 200 },
      );
    }

    if (href.includes('/wallet-api/v3/address/btc-utxo')) {
      return new Response(JSON.stringify({ code: 0, data: btcUtxos }), { status: 200 });
    }

    if (href.includes('/wallet-api/v3/tx/raw')) {
      const parsed = new URL(href);
      const txId = parsed.searchParams.get('txId') || '';
      const rawTx = rawByTxId.get(txId);
      if (!rawTx) {
        return new Response(JSON.stringify({ code: 1, message: `missing raw tx ${txId}` }), { status: 404 });
      }
      return new Response(JSON.stringify({ code: 0, data: { rawTx } }), { status: 200 });
    }

    if (href.includes('/wallet-api/v3/tx/broadcast') && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}'));
      broadcasts.push(body.rawTx);
      const tx = bitcoin.Transaction.fromHex(body.rawTx);
      return new Response(JSON.stringify({ code: 0, data: tx.getId() }), { status: 200 });
    }

    throw new Error(`Unexpected fetch in btcMaxTransfer test: ${method} ${href}`);
  };

  return {
    broadcasts: () => [...broadcasts],
    restore: () => { globalThis.fetch = originalFetch; },
  };
}

test('output byte sizing matches exact Bitcoin script lengths across P2PKH, P2SH, P2WPKH, and P2TR', () => {
  assert.equal(getBtcOutputBytesForAddress(P2PKH_DEST), 34);
  assert.equal(getBtcOutputBytesForAddress(P2SH_DEST), 32);
  assert.equal(getBtcOutputBytesForAddress(P2WPKH_DEST), 31);
  assert.equal(getBtcOutputBytesForAddress(P2TR_DEST), 43);
  assert.equal(estimateBtcTxVsize(1, [34], 'P2PKH'), 192);
  assert.equal(estimateBtcTxVsize(2, [31], 'P2PKH'), 337);
  assert.equal(estimateBtcTxVsize(2, [43], 'P2PKH'), 349);
});

test('protected asset policy excludes <1000 sat carriers, inline inscriptions/BRC20/Runes, and explicit MRC20 outpoints', () => {
  const mrc20Tx = 'aa'.repeat(32);
  const protectedOutpoints = new Set([getBtcOutpointKey(mrc20Tx, 1)]);

  assert.equal(hasProtectedBtcAssetMetadata({ inscriptions: [{ id: 'ord1' }] }), true);
  assert.equal(hasProtectedBtcAssetMetadata({ brc20s: [{ tick: 'ordi' }] }), true);
  assert.equal(hasProtectedBtcAssetMetadata({ mrc20s: [{ tick: 'MINE' }] }), true);
  assert.equal(hasProtectedBtcAssetMetadata({ safe: false }), true);
  assert.equal(hasProtectedBtcAssetMetadata({}), false);

  // Sub-1000 carrier excluded
  assert.equal(isSafePlainBtcUtxo({ txId: '11'.repeat(32), outputIndex: 0, satoshis: 546 }, protectedOutpoints), false);
  assert.equal(isSafePlainBtcUtxo({ txId: '11'.repeat(32), outputIndex: 0, satoshis: 999 }, protectedOutpoints), false);
  // Exact 1000 sat plain UTXO allowed
  assert.equal(isSafePlainBtcUtxo({ txId: '11'.repeat(32), outputIndex: 0, satoshis: 1000 }, protectedOutpoints), true);
  // Explicit MRC20 outpoint excluded even when >= 1000 sats
  assert.equal(isSafePlainBtcUtxo({ txId: mrc20Tx, outputIndex: 1, satoshis: 25_000 }, protectedOutpoints), false);
  // Inline inscription UTXO excluded even when >= 1000 sats
  assert.equal(isSafePlainBtcUtxo({ txId: '22'.repeat(32), outputIndex: 0, satoshis: 15_000, hasInscription: true }, protectedOutpoints), false);
});

test('calculateMaxTransferableBtc skips uneconomical safe UTXOs at high fee rates to maximize net transferable BTC', () => {
  const utxos = [
    { txId: '11'.repeat(32), outputIndex: 0, satoshis: 1_000_000, address: BTC_ADDRESS },
    { txId: '22'.repeat(32), outputIndex: 0, satoshis: 1_200, address: BTC_ADDRESS }, // costs 148 * 20 = 2960 sats to spend
  ];

  const est = calculateMaxTransferableBtc({
    address: BTC_ADDRESS,
    spendableUtxos: utxos,
    protectedUtxos: [{ txId: '33'.repeat(32), outputIndex: 0, satoshis: 546, address: BTC_ADDRESS }],
    feeRate: 20,
    toAddress: P2PKH_DEST,
  });

  // 1-in, 1-out P2PKH = 192 vB * 20 = 3840 sats -> max = 1_000_000 - 3840 = 996_160
  assert.equal(est.canSend, true);
  assert.equal(est.selectedUtxoCount, 1);
  assert.equal(est.uneconomicalUtxoCount, 1);
  assert.equal(est.estimatedVsize, 192);
  assert.equal(est.estimatedFeeSats, 3_840);
  assert.equal(est.maxTransferableSats, 996_160);
  assert.equal(est.maxTransferableBtc, '0.00996160');
  assert.equal(est.protectedUtxoCount, 1);
  assert.equal(est.protectedBalanceSats, 546);
});

test('calculateMaxTransferableBtc reports canSend=false when safe BTC cannot cover fee plus 1000-sat minimum', () => {
  const est = calculateMaxTransferableBtc({
    address: BTC_ADDRESS,
    spendableUtxos: [{ txId: '11'.repeat(32), outputIndex: 0, satoshis: 2_000, address: BTC_ADDRESS }],
    feeRate: 10, // 192 vB * 10 = 1920 sats -> leaves 80 sats < 1000 min
    toAddress: P2PKH_DEST,
  });

  assert.equal(est.canSend, false);
  assert.equal(est.maxTransferableSats, 0);
  assert.equal(est.maxTransferableBtc, '0.00000000');
});

test('end-to-end max sweep excludes MRC20 (>=1000 sat) & BRC20/inscription UTXOs, previews exact fee, and broadcasts 1-output sweep', async () => {
  const safeA = makeFundingTx(600_000, 1);
  const safeB = makeFundingTx(400_000, 2);
  const mrc20CarrierLarge = makeFundingTx(25_000, 3); // >= 1000 sats, MUST be excluded via MRC20 index!
  const brc20Dust = makeFundingTx(546, 4); // < 1000 sat carrier
  const inlineInscription = { ...makeFundingTx(12_000, 5), inscriptions: [{ id: 'ins-1' }] };

  const net = stubNetwork({
    btcUtxos: [safeA, safeB, mrc20CarrierLarge, brc20Dust, inlineInscription],
    mrc20BalanceList: [{ mrc20Id: 'tick-mine', balance: '10', unsafeBalance: '0', pendingInBalance: '0' }],
    mrc20UtxosByTick: {
      'tick-mine': [{ txId: mrc20CarrierLarge.txId, outputIndex: mrc20CarrierLarge.outputIndex, satoshis: 25_000 }],
    },
  });

  try {
    // 1. Estimate Max for P2WPKH exchange address at 10 sat/vB
    const feeRate = 10;
    const est = await estimateMaxBtcTransfer(fakeStore, {
      metabotId: 1,
      feeRate,
      toAddress: P2WPKH_DEST,
    });

    assert.equal(est.canSend, true);
    assert.equal(est.mrc20ProtectionVerified, true);
    assert.equal(est.spendableBalanceSats, 1_000_000);
    assert.equal(est.protectedUtxoCount, 3);
    assert.equal(est.protectedBalanceSats, 25_000 + 546 + 12_000);
    // 2 P2PKH inputs + 1 P2WPKH output = 10 + 296 + 31 = 337 vB -> fee = 3370 sats
    assert.equal(est.estimatedVsize, 337);
    assert.equal(est.estimatedFeeSats, 3_370);
    assert.equal(est.maxTransferableSats, 1_000_000 - 3_370);
    assert.equal(est.maxTransferableBtc, '0.00996630');

    // 2. Preview must match real fee (3370 sats, NOT hardcoded 150 * 10 = 1500!)
    const preview = await buildTransferPreview(fakeStore, {
      metabotId: 1,
      chain: 'btc',
      toAddress: P2WPKH_DEST,
      amountSpaceOrDoge: est.maxTransferableBtc,
      feeRate,
    });
    assert.equal(preview.amount, '0.00996630');
    assert.equal(preview.feeEstimated, '0.00003370');
    assert.equal(preview.total, '0.01000000');

    // 3. Execute sweep transfer -> must succeed on first try with 1 output, 0 change, and 0 protected inputs!
    const result = await executeTransfer(fakeStore, {
      metabotId: 1,
      chain: 'btc',
      toAddress: P2WPKH_DEST,
      amountSpaceOrDoge: est.maxTransferableBtc,
      feeRate,
    });
    assert.equal(result.success, true, `sweep transfer should succeed: ${result.error}`);
    assert.equal(net.broadcasts().length, 1);

    const decoded = bitcoin.Transaction.fromHex(net.broadcasts()[0]);
    const spentKeys = decoded.ins.map((inp) =>
      getBtcOutpointKey(Buffer.from(inp.hash).reverse().toString('hex'), inp.index),
    );
    assert.deepEqual(
      spentKeys.sort(),
      [
        getBtcOutpointKey(safeA.txId, safeA.outputIndex),
        getBtcOutpointKey(safeB.txId, safeB.outputIndex),
      ].sort(),
      'must spend ONLY the two safe BTC UTXOs and never touch MRC20/BRC20/inscription UTXOs',
    );
    assert.equal(decoded.outs.length, 1, 'max sweep must produce a single output with zero dust/change');
    assert.equal(decoded.outs[0].value, est.maxTransferableSats);
    const actualFee = 1_000_000 - decoded.outs[0].value;
    assert.equal(actualFee, 3_370);
    assert.ok(actualFee >= estimateBtcFeeSats(decoded.virtualSize(), feeRate));
  } finally {
    net.restore();
  }
});

test('max sweep works seamlessly to Taproot (bc1p...) recipient addresses', async () => {
  const safe = makeFundingTx(500_000, 11);
  const net = stubNetwork({ btcUtxos: [safe] });
  try {
    const feeRate = 5;
    const est = await estimateMaxBtcTransfer(fakeStore, {
      metabotId: 1,
      feeRate,
      toAddress: P2TR_DEST,
    });
    // 1 P2PKH in + 1 P2TR out = 10 + 148 + 43 = 201 vB -> fee = 1005 sats
    assert.equal(est.estimatedVsize, 201);
    assert.equal(est.estimatedFeeSats, 1_005);
    assert.equal(est.maxTransferableSats, 498_995);

    const res = await executeTransfer(fakeStore, {
      metabotId: 1,
      chain: 'btc',
      toAddress: P2TR_DEST,
      amountSpaceOrDoge: est.maxTransferableBtc,
      feeRate,
    });
    assert.equal(res.success, true, `Taproot sweep failed: ${res.error}`);
    assert.equal(net.broadcasts().length, 1);
    const decoded = bitcoin.Transaction.fromHex(net.broadcasts()[0]);
    assert.equal(decoded.outs.length, 1);
    assert.equal(decoded.outs[0].value, 498_995);
  } finally {
    net.restore();
  }
});

test('fail-closed when address holds MRC20 tokens and MRC20 UTXO lookup fails', async () => {
  const safe = makeFundingTx(200_000, 21);
  const net = stubNetwork({
    btcUtxos: [safe],
    mrc20BalanceList: [{ mrc20Id: 'tick-broken', balance: '5' }],
    failMrc20UtxoTicks: new Set(['tick-broken']),
  });

  try {
    await assert.rejects(
      () => fetchProtectedMrc20Outpoints(BTC_ADDRESS),
      /Failed to verify protected MRC20 UTXOs/i,
    );

    const transferRes = await executeTransfer(fakeStore, {
      metabotId: 1,
      chain: 'btc',
      toAddress: P2PKH_DEST,
      amountSpaceOrDoge: '0.001',
      feeRate: 2,
    });
    assert.equal(transferRes.success, false);
    assert.match(transferRes.error || '', /MRC20/i);
    assert.equal(net.broadcasts().length, 0);
  } finally {
    net.restore();
  }
});

test('planBtcTransfer adds a second UTXO to avoid stranding a 546..999 sat change output when possible', () => {
  // Single UTXO of 1825 sending 1000 at 1 sat/vB would leave 599 sats (stranded),
  // but adding a second 1500-sat safe UTXO lifts change above 1000 sats cleanly.
  const u1 = makeFundingTx(1_825, 31);
  const u2 = makeFundingTx(1_500, 32);
  const plan = planBtcTransfer({
    spendableUtxos: [u1, u2],
    toAddress: P2PKH_DEST,
    changeAddress: BTC_ADDRESS,
    amountSats: 1_000,
    feeRate: 1,
  });

  assert.equal(plan.selectedUtxos.length, 2);
  assert.equal(plan.outputs.length, 2);
  assert.ok(plan.changeSats >= BTC_MIN_SPENDABLE_SATS, `expected change >= 1000, got ${plan.changeSats}`);
});

test('BTC max transfer IPC and UI wiring static anchors are present', () => {
  const mainSrc = fs.readFileSync(path.join(projectRoot, 'src/main/main.ts'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(projectRoot, 'src/main/preload.ts'), 'utf8');
  const allowlistSrc = fs.readFileSync(path.join(projectRoot, 'src/main/gateway/allowlist.ts'), 'utf8');
  const balanceModalSrc = fs.readFileSync(
    path.join(projectRoot, 'src/renderer/components/metabots/MetaBotWalletBalanceModal.tsx'),
    'utf8',
  );
  const transferModalSrc = fs.readFileSync(
    path.join(projectRoot, 'src/renderer/components/metabots/MetaBotTransferModal.tsx'),
    'utf8',
  );
  const i18nSrc = fs.readFileSync(path.join(projectRoot, 'src/renderer/services/i18n.ts'), 'utf8');

  assert.ok(mainSrc.includes("'idbots:estimateMaxBtcTransfer'"));
  assert.ok(preloadSrc.includes("ipcRenderer.invoke('idbots:estimateMaxBtcTransfer'"));
  assert.ok(allowlistSrc.includes("'idbots:estimateMaxBtcTransfer': { tier: 'P2'"));
  assert.ok(balanceModalSrc.includes('estimateMaxBtcTransfer'));
  assert.ok(balanceModalSrc.includes('data-slot="metabot-wallet-transfer-max"'));
  assert.ok(transferModalSrc.includes('estimateMaxBtcTransfer'));
  assert.ok(transferModalSrc.includes('data-slot="metabot-transfer-modal-max"'));
  assert.ok(i18nSrc.includes('btcMaxTransferHint:'));
  assert.ok(i18nSrc.includes('btcProtectedUtxosExcluded:'));
  assert.ok(i18nSrc.includes('btcMaxTransferInsufficient:'));
});

test('fetchBtcUtxoInventory separates spendable and protected UTXOs accurately', async () => {
  const safe = makeFundingTx(50_000, 41);
  const mrc20 = makeFundingTx(5_000, 42);
  const dust = makeFundingTx(546, 43);
  const net = stubNetwork({ btcUtxos: [safe, mrc20, dust] });
  try {
    const inv = await fetchBtcUtxoInventory(BTC_ADDRESS, {
      protectedOutpoints: new Set([getBtcOutpointKey(mrc20.txId, mrc20.outputIndex)]),
    });
    assert.equal(inv.spendableUtxos.length, 1);
    assert.equal(inv.spendableUtxos[0].txId, safe.txId);
    assert.equal(inv.protectedUtxos.length, 2);
  } finally {
    net.restore();
  }
});
