import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { API_NET, API_TARGET, FtManager, mvc } = require('meta-contract');

const {
  MRC721_SELL_SPACE_SCRIPT_CODE_HASH,
  MRC721_SELL_FT_SCRIPT_CODE_HASH,
} = require('../dist-electron/main/libs/mrc721-swap/mrc721Artifacts.js');

const Sdk = require('../dist-electron/main/libs/mrc721-swap/mrc721MarketSdk.js');
const TokenProto = require('../dist-electron/main/libs/mrc721-swap/tokenProto.js');
const Mrc721SellSpaceProto = require('../dist-electron/main/libs/mrc721-swap/mrc721SellSpaceProto.js');
const Mrc721SellFtProto = require('../dist-electron/main/libs/mrc721-swap/mrc721SellFtProto.js');
const TokenBuyMrc721Proto = require('../dist-electron/main/libs/mrc721-swap/tokenBuyMrc721Proto.js');

const {
  assembleMrc721CancelTx,
  assembleMrc721FtListTx,
  assembleMrc721FtPrepPlan,
  assembleMrc721FtRefundTxs,
  assembleMrc721FtSettleTx,
  assembleMrc721SpaceBuyTx,
  assembleMrc721SpaceListTx,
  ensureContractSwapRuntime,
  findDepositedFtOutputIndex,
} = require('../dist-electron/main/libs/mrc721ContractSwapAssembly.js');

const {
  buildMvcFtIssueRawTxLocally,
} = require('../dist-electron/main/libs/buildMvcFtIssueRawTxWorker.js');

const {
  attachMvcFundingSignatureContext,
} = require('../dist-electron/main/services/tokenTransferAdapters.js');

const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { MetabotStore } = require('../dist-electron/main/metabotStore.js');
const { createMetaBotWallet } = require('../dist-electron/main/services/metabotWalletService.js');
const {
  buildMrc721ContractSwapRawTx,
} = require('../dist-electron/main/services/walletRawTxService.js');
const {
  resetMvcSpendSessionStateForTests,
} = require('../dist-electron/main/services/mvcSpendSessionState.js');

function makeKeypair() {
  const privKey = new mvc.PrivateKey();
  const address = privKey.toAddress(API_NET.MAIN);
  return {
    privKey,
    wif: privKey.toWIF(),
    address,
    addressStr: address.toString(),
    p2pkhHex: mvc.Script.buildPublicKeyHashOut(address).toHex(),
  };
}

function makeSyntheticTx(privKey, satoshisList, seedByte = 0x11) {
  const address = privKey.toAddress(API_NET.MAIN);
  const totalOut = satoshisList.reduce((sum, s) => sum + s, 0);
  const tx = new mvc.Transaction();
  tx.version = 10;
  tx.from({
    txId: Buffer.alloc(32, seedByte).toString('hex'),
    outputIndex: 0,
    script: mvc.Script.buildPublicKeyHashOut(address).toHex(),
    satoshis: totalOut + 2000,
  });
  for (const sats of satoshisList) {
    tx.to(address, sats);
  }
  const txHex = tx.uncheckedSerialize();
  return {
    tx,
    txId: tx.id,
    txHex,
    utxos: satoshisList.map((satoshis, outputIndex) => ({
      txId: tx.id,
      outputIndex,
      satoshis,
      lockingScriptHex: mvc.Script.buildPublicKeyHashOut(address).toHex(),
      height: 100,
    })),
  };
}

function disposeStore(sqliteStore, dir) {
  try {
    sqliteStore.close();
  } catch {
    // ignore
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows CI tolerant cleanup
  }
}

async function issueRealMainnetFtForWallet(wallet, initialSupplyBase = '100000000000', version = undefined) {
  const funding = makeSyntheticTx(wallet.privKey, [250_000], 0x22);
  const issued = await buildMvcFtIssueRawTxLocally(
    {
      senderWif: wallet.wif,
      senderAddress: wallet.addressStr,
      tokenName: 'Contract Swap Test Token',
      tokenSymbol: 'CSTT',
      decimals: 8,
      initialSupplyBase,
      allowIncreaseMints: false,
      version,
      feeRate: 1,
    },
    {
      fetchFundingUtxos: async () => [
        {
          txId: funding.txId,
          outputIndex: 0,
          satoshis: funding.utxos[0].satoshis,
          height: 101,
        },
      ],
      fetchRawTxHex: async (txId) => {
        if (txId.toLowerCase() === funding.txId.toLowerCase()) return funding.txHex;
        throw new Error(`Unexpected raw tx fetch during FT issue: ${txId}`);
      },
    },
  );
  const mintTx = new mvc.Transaction(issued.mintTxHex);
  const tokenScriptBuf = mintTx.outputs[issued.tokenOutputIndex].script.toBuffer();
  const scriptCodeHashHex = TokenProto.getScriptCodeHash(tokenScriptBuf).toString('hex');
  const tokenIdHex = TokenProto.getTokenID(tokenScriptBuf).toString('hex');
  return {
    issued,
    mintTx,
    mintTxId: issued.mintTxId.toLowerCase(),
    mintTxHex: issued.mintTxHex,
    genesisTxId: issued.genesisTxId.toLowerCase(),
    genesisTxHex: issued.genesisTxHex,
    tokenOutputIndex: issued.tokenOutputIndex,
    tokenSatoshis: mintTx.outputs[issued.tokenOutputIndex].satoshis,
    tokenScriptHex: tokenScriptBuf.toString('hex'),
    scriptCodeHashHex,
    tokenIdHex,
    fundingTxHex: funding.txHex,
    fundingTxId: funding.txId.toLowerCase(),
  };
}

async function buildMockedFtDepositTransfer({
  buyer,
  ft,
  depositAddressBase58,
  depositAmount,
  spaceUtxos,
  extraRawTxs = {},
}) {
  const ftManager = new FtManager({
    network: API_NET.MAIN,
    apiTarget: API_TARGET.APIMVC,
    purse: buyer.wif,
    feeb: 1,
    debug: true,
  });

  const rawTxMap = new Map([
    [ft.fundingTxId, ft.fundingTxHex],
    [ft.genesisTxId, ft.genesisTxHex],
    [ft.mintTxId, ft.mintTxHex],
    ...Object.entries(extraRawTxs).map(([k, v]) => [k.toLowerCase(), v]),
  ]);

  ftManager.api.getFungibleTokenUnspents = async () => [
    {
      txId: ft.mintTxId,
      outputIndex: ft.tokenOutputIndex,
      tokenAddress: buyer.addressStr,
      tokenAmount: BigInt(ft.issued.initialSupplyBase ?? '100000000000').toString(),
      satoshis: ft.tokenSatoshis,
    },
  ];
  ftManager.api.getRawTxData = async (txId) => {
    const hit = rawTxMap.get(String(txId || '').toLowerCase());
    if (!hit) throw new Error(`Missing rawTx in mock FT API: ${txId}`);
    return hit;
  };
  ftManager.api.getUnspents = async () =>
    spaceUtxos.map((u) => ({
      txId: u.txId,
      outputIndex: u.outputIndex,
      satoshis: u.satoshis,
      address: buyer.addressStr,
    }));
  ftManager.api.broadcast = async (hex) => new mvc.Transaction(hex).id;

  const signedUtxos = attachMvcFundingSignatureContext(
    spaceUtxos.map((u) => ({
      txId: u.txId,
      outputIndex: u.outputIndex,
      satoshis: u.satoshis,
      address: buyer.addressStr,
      height: u.height ?? 100,
    })),
    {
      senderWif: buyer.wif,
      senderAddress: buyer.addressStr,
    },
  );

  return ftManager.transfer({
    codehash: ft.scriptCodeHashHex,
    genesis: ft.tokenIdHex,
    receivers: [
      {
        address: depositAddressBase58,
        amount: BigInt(depositAmount).toString(),
      },
    ],
    senderWif: buyer.wif,
    utxos: signedUtxos,
    noBroadcast: true,
  });
}

test('Bundled V2.1 artifacts match canonical scriptCodeHashes and Proto 104/105/106 round-trip', () => {
  assert.equal(MRC721_SELL_SPACE_SCRIPT_CODE_HASH, '5d261b196e82864a64d030af0e5df8c0e6d6491e');
  assert.equal(MRC721_SELL_FT_SCRIPT_CODE_HASH, 'c1762b1a552081a779fdf71e65ffee5c731fdf33');

  const classes = ensureContractSwapRuntime();
  const seller = makeKeypair();
  const buyer = makeKeypair();

  const spaceInst = Sdk.createMrc721SellSpaceInstance(classes.Mrc721SellForSpace, {
    salt: Buffer.alloc(8, 0xaa),
    sellerAddr: seller.address.hashBuffer,
    priceSats: 25_000n,
    feeAddr: Mrc721SellSpaceProto.NULL_ADDRESS,
    feeAmount: 0n,
  });
  assert.equal(spaceInst.codeHash, MRC721_SELL_SPACE_SCRIPT_CODE_HASH);
  assert.match(spaceInst.contractAddress, /^contract:[0-9a-f]{40}$/);

  const decodedSpace = Sdk.instantiateListingFromHex(spaceInst.lockingScriptHex, classes);
  assert.equal(decodedSpace.kind, 'space');
  assert.equal(decodedSpace.data.priceSats, 25_000n);
  assert.equal(decodedSpace.data.feeAmount, 0n);

  const ftInst = Sdk.createMrc721SellFtInstance(classes.Mrc721SellForToken, {
    salt: Buffer.alloc(8, 0xbb),
    sellerAddr: seller.address.hashBuffer,
    tokenCodeHash: Buffer.from(Sdk.MAINNET_TOKEN_CODE_HASHES[0], 'hex'),
    tokenID: Buffer.alloc(20, 0x33),
    tokenAmount: 500_000_000n,
    feeAddr: Mrc721SellFtProto.NULL_ADDRESS,
    feeAmount: 0n,
  });
  assert.equal(ftInst.codeHash, MRC721_SELL_FT_SCRIPT_CODE_HASH);
  const decodedFt = Sdk.instantiateListingFromHex(ftInst.lockingScriptHex, classes);
  assert.equal(decodedFt.kind, 'token');
  assert.equal(decodedFt.data.tokenAmount, 500_000_000n);

  const buyEscrow = Sdk.createTokenBuyForMrc721Instance(classes.TokenBuyForMrc721, {
    buyerAddr: buyer.address.hashBuffer,
    sellerAddr: seller.address.hashBuffer,
    feeAddr: TokenBuyMrc721Proto.NULL_ADDRESS,
    feeTokenAmount: 0n,
    tokenCodeHash: Buffer.from(Sdk.MAINNET_TOKEN_CODE_HASHES[0], 'hex'),
    tokenID: Buffer.alloc(20, 0x33),
    listingTxid: '44'.repeat(32),
    listingVout: 0,
    itemSats: 546,
    expectedHashOutputs: Buffer.alloc(32, 0x55),
    unlockCheckCodeHashes: Sdk.MAINNET_UNLOCK_CHECK_CODE_HASHES,
    salt: Buffer.alloc(8, 0xcc),
    attachProtoTail: true,
  });
  assert.equal(buyEscrow.depositTokenAddress.length, 20);
  const verified106 = TokenBuyMrc721Proto.verifyTokenBuyMrc721Script(
    buyEscrow.lockingScript.toBuffer(),
    classes.TokenBuyForMrc721,
    Sdk.MAINNET_UNLOCK_CHECK_CODE_HASHES,
  );
  assert.equal(verified106.itemSats, 546n);
  assert.equal(verified106.listingVout, 0);
});

test('Proto 104 SPACE lifecycle: 1-sat pin auto-upgrade -> 0-fee & fee BuyTx sCrypt verify -> CancelTx sCrypt verify', () => {
  const seller = makeKeypair();
  const buyer = makeKeypair();
  const feeWallet = makeKeypair();

  // Newly minted 1-sat MRC-721 pin + normal SPACE UTXO (also pass nftUtxo inside sellerFeeUtxos to prove dedup guard)
  const sellerTxs = makeSyntheticTx(seller.privKey, [1, 50_000, 50_000], 0x31);
  const nftPin1Sat = sellerTxs.utxos[0];

  const listed0Fee = assembleMrc721SpaceListTx({
    sellerWif: seller.wif,
    nftUtxo: nftPin1Sat,
    sellerFeeUtxos: [nftPin1Sat, sellerTxs.utxos[1]],
    priceSats: 15_000n,
    feerateSatsPerByte: 1,
  });
  assert.equal(listed0Fee.itemSats, 546, '1-sat pin must be upgraded to 546 sats in ListTx');
  assert.equal(listed0Fee.tx.inputs.length, 2, 'nftUtxo must not be duplicated as a funding input');
  assert.equal(listed0Fee.feeAmount, '0');
  assert.equal(listed0Fee.tx.outputs[0].satoshis, 546);

  // Buyer settles 0-fee SPACE listing (verifies Mrc721SellForSpace.sell locally)
  const buyerTxs = makeSyntheticTx(buyer.privKey, [80_000, 80_000], 0x32);
  const bought0Fee = assembleMrc721SpaceBuyTx({
    buyerWif: buyer.wif,
    listingOutpoint: listed0Fee.listingOutpoint,
    lockingScriptHex: listed0Fee.lockingScriptHex,
    itemSats: listed0Fee.itemSats,
    buyerFundingUtxos: [buyerTxs.utxos[0]],
    maxTotalSpendSats: 15_000n,
    feerateSatsPerByte: 1,
    verifyLocally: true,
  });
  assert.equal(bought0Fee.totalSpendSats, '15000');
  assert.equal(bought0Fee.tx.outputs[0].satoshis, 546);
  assert.equal(bought0Fee.tx.outputs[0].script.toAddress('livenet').toString(), buyer.addressStr);
  assert.equal(
    bought0Fee.tx.outputs[bought0Fee.sellerOutputIndex].script.toAddress('livenet').toString(),
    seller.addressStr,
  );
  assert.equal(bought0Fee.tx.outputs[bought0Fee.sellerOutputIndex].satoshis, 15_000);

  // SPACE listing WITH optional platform fee + maxTotalSpend anti-phishing guard
  const nftPin2 = {
    txId: '66'.repeat(32),
    outputIndex: 0,
    satoshis: 546,
    lockingScriptHex: seller.p2pkhHex,
  };
  const listedWithFee = assembleMrc721SpaceListTx({
    sellerWif: seller.wif,
    nftUtxo: nftPin2,
    sellerFeeUtxos: [sellerTxs.utxos[2]],
    priceSats: 20_000n,
    feeAddress: feeWallet.addressStr,
    feeAmount: 1_000n,
    feerateSatsPerByte: 1,
  });
  assert.equal(listedWithFee.feeAmount, '1000');

  assert.throws(
    () =>
      assembleMrc721SpaceBuyTx({
        buyerWif: buyer.wif,
        listingOutpoint: listedWithFee.listingOutpoint,
        lockingScriptHex: listedWithFee.lockingScriptHex,
        itemSats: listedWithFee.itemSats,
        buyerFundingUtxos: [buyerTxs.utxos[1]],
        maxTotalSpendSats: 20_000n, // lower than 20_000 + 1_000
      }),
    /exceeds buyer maxTotalSpend/,
  );

  const boughtWithFee = assembleMrc721SpaceBuyTx({
    buyerWif: buyer.wif,
    listingOutpoint: listedWithFee.listingOutpoint,
    lockingScriptHex: listedWithFee.lockingScriptHex,
    itemSats: listedWithFee.itemSats,
    buyerFundingUtxos: [buyerTxs.utxos[1]],
    maxTotalSpendSats: 21_000n,
    verifyLocally: true,
  });
  assert.equal(boughtWithFee.totalSpendSats, '21000');
  assert.equal(boughtWithFee.tx.outputs[boughtWithFee.sellerOutputIndex + 1].satoshis, 1_000);

  // Wrong wallet cannot cancel; seller wallet passes Mrc721SellForSpace.cancel.verify()
  assert.throws(
    () =>
      assembleMrc721CancelTx({
        sellerWif: buyer.wif,
        listingOutpoint: listed0Fee.listingOutpoint,
        lockingScriptHex: listed0Fee.lockingScriptHex,
        itemSats: listed0Fee.itemSats,
        sellerFeeUtxos: [buyerTxs.utxos[1]],
      }),
    /Only the listing seller/,
  );

  const sellerCancelFeeTxs = makeSyntheticTx(seller.privKey, [30_000], 0x33);
  const cancelledSpace = assembleMrc721CancelTx({
    sellerWif: seller.wif,
    listingOutpoint: listed0Fee.listingOutpoint,
    lockingScriptHex: listed0Fee.lockingScriptHex,
    itemSats: listed0Fee.itemSats,
    sellerFeeUtxos: sellerCancelFeeTxs.utxos,
    verifyLocally: true,
  });
  assert.equal(cancelledSpace.kind, 'space');
  assert.equal(cancelledSpace.returnedItemSats, 546);
  assert.equal(cancelledSpace.tx.outputs[0].script.toAddress('livenet').toString(), seller.addressStr);
});

test('Proto 105 + 106 FT lifecycle (real MCP02 v2 FT): list -> cancel + 4-in 0-sig SettleTx (2to5 & 4to8) + crash-safe RefundTx', async () => {
  const seller = makeKeypair();
  const buyer = makeKeypair();
  const feeWallet = makeKeypair();

  // Issue & mint 1,000.00000000 CSTT (100_000_000_000 base units) as legacy MCP02 v2 to buyer
  const ft = await issueRealMainnetFtForWallet(buyer, '100000000000', 2);
  assert.equal(ft.scriptCodeHashHex, Sdk.MAINNET_TOKEN_V2_CODE_HASH);

  const sellerSpace = makeSyntheticTx(seller.privKey, [1, 40_000, 40_000], 0x41);

  // Whitelist rejects non-official FT codeHash
  assert.throws(
    () =>
      assembleMrc721FtListTx({
        sellerWif: seller.wif,
        nftUtxo: sellerSpace.utxos[0],
        sellerFeeUtxos: [sellerSpace.utxos[1]],
        tokenCodeHashHex: '99'.repeat(20),
        tokenIdHex: ft.tokenIdHex,
        tokenAmount: 25_000_000_000n,
      }),
    /not in official MVC FT whitelist/,
  );

  // 1) 0-fee FT listing (auto-upgrades 1-sat pin to 546 sats) + Seller FT Cancel verify
  const ftListed0Fee = assembleMrc721FtListTx({
    sellerWif: seller.wif,
    nftUtxo: sellerSpace.utxos[0],
    sellerFeeUtxos: [sellerSpace.utxos[1]],
    tokenCodeHashHex: ft.scriptCodeHashHex,
    tokenIdHex: ft.tokenIdHex,
    tokenAmount: 25_000_000_000n, // 250 CSTT
  });
  assert.equal(ftListed0Fee.itemSats, 546);
  assert.equal(ftListed0Fee.feeAmount, '0');

  const cancelledFt = assembleMrc721CancelTx({
    sellerWif: seller.wif,
    listingOutpoint: ftListed0Fee.listingOutpoint,
    lockingScriptHex: ftListed0Fee.lockingScriptHex,
    itemSats: ftListed0Fee.itemSats,
    sellerFeeUtxos: [sellerSpace.utxos[2]],
    verifyLocally: true,
  });
  assert.equal(cancelledFt.kind, 'token');
  assert.equal(cancelledFt.returnedItemSats, 546);

  // 2) Buyer 4-input 0-sig SettleTx on 0-fee listing (2to5 unlock check: 5 outputs)
  const buyerSpaceA = makeSyntheticTx(buyer.privKey, [200_000], 0x42);
  const prep2to5 = assembleMrc721FtPrepPlan({
    buyerWif: buyer.wif,
    listingOutpoint: ftListed0Fee.listingOutpoint,
    lockingScriptHex: ftListed0Fee.lockingScriptHex,
    itemSats: ftListed0Fee.itemSats,
    buyerFtScriptHex: ft.tokenScriptHex,
    buyerDepositFtAmount: 25_000_000_000n,
    maxTotalFtSpend: 25_000_000_000n,
    spaceFundingUtxos: buyerSpaceA.utxos,
    reserveSatsForDeposit: 20_000,
  });
  assert.equal(prep2to5.settlePlan.recommendedUnlockCheckIndex, 0, '5 outputs should select 2to5');

  const deposit2to5 = await buildMockedFtDepositTransfer({
    buyer,
    ft,
    depositAddressBase58: prep2to5.depositAddressBase58,
    depositAmount: 25_000_000_000n,
    spaceUtxos: [prep2to5.prepChangeUtxo],
    extraRawTxs: { [prep2to5.prepRes.txid]: prep2to5.prepRes.txHex },
  });
  const depositVout2to5 = findDepositedFtOutputIndex({
    depositTx: deposit2to5.tx,
    depositTokenAddress: prep2to5.buyEscrow.depositTokenAddress,
    tokenCodeHash: Buffer.from(ft.scriptCodeHashHex, 'hex'),
    tokenID: Buffer.from(ft.tokenIdHex, 'hex'),
    expectedAmount: 25_000_000_000n,
  });

  // SettleTx verifies all 4 contracts locally WITHOUT needing ListTx raw hex!
  const settle2to5 = assembleMrc721FtSettleTx({
    prepared: prep2to5,
    depositTxHex: deposit2to5.txHex,
    depositTokenVout: depositVout2to5,
    prevTokenTxHex: ft.mintTxHex,
    verifyLocally: true,
  });
  assert.equal(settle2to5.tx.inputs.length, 4);
  assert.equal(settle2to5.tx.outputs.length, 5);
  assert.equal(settle2to5.tx.outputs[0].script.toAddress('livenet').toString(), buyer.addressStr);
  assert.equal(settle2to5.tx.outputs[0].satoshis, 546);
  const sellerFtOutBuf = settle2to5.tx.outputs[4].script.toBuffer();
  assert.deepEqual(TokenProto.getTokenAddress(sellerFtOutBuf), seller.address.hashBuffer);
  assert.equal(TokenProto.getTokenAmount(sellerFtOutBuf), 25_000_000_000n);

  // 3) Crash-safe FT Refund path (RefundCheckTx -> 3-input self-funded RefundTx) from raw hexes alone
  const refundSpace = makeSyntheticTx(buyer.privKey, [50_000], 0x43);
  assert.throws(
    () =>
      assembleMrc721FtRefundTxs({
        buyerWif: seller.wif, // wrong wallet
        prepTxHex: prep2to5.prepRes.txHex,
        depositTxHex: deposit2to5.txHex,
        prevTokenTxHex: ft.mintTxHex,
        spaceFundingUtxos: refundSpace.utxos,
      }),
    /Only the escrow buyer/,
  );

  const refunded = assembleMrc721FtRefundTxs({
    buyerWif: buyer.wif,
    prepTxHex: prep2to5.prepRes.txHex,
    depositTxHex: deposit2to5.txHex,
    prevTokenTxHex: ft.mintTxHex,
    spaceFundingUtxos: refundSpace.utxos,
    verifyLocally: true,
  });
  assert.equal(refunded.refundedTokenAmount, '25000000000');
  assert.equal(refunded.refundTx.inputs.length, 3, 'Self-funded escrowSats covers RefundTx without extra SPACE input');
  const refundedFtBuf = refunded.refundTx.outputs[0].script.toBuffer();
  assert.deepEqual(TokenProto.getTokenAddress(refundedFtBuf), buyer.address.hashBuffer);
  assert.equal(TokenProto.getTokenAmount(refundedFtBuf), 25_000_000_000n);

  // 4) 4to8 variant (platform FT fee + buyer FT change -> 7 outputs)
  const sellerSpaceB = makeSyntheticTx(seller.privKey, [546, 40_000], 0x44);
  const ftListedWithFee = assembleMrc721FtListTx({
    sellerWif: seller.wif,
    nftUtxo: sellerSpaceB.utxos[0],
    sellerFeeUtxos: [sellerSpaceB.utxos[1]],
    tokenCodeHashHex: ft.scriptCodeHashHex,
    tokenIdHex: ft.tokenIdHex,
    tokenAmount: 30_000_000_000n,
    feeAddress: feeWallet.addressStr,
    feeTokenAmount: 1_500_000_000n,
  });

  const ft2 = await issueRealMainnetFtForWallet(buyer, '100000000000', 2);
  // Re-list for ft2 so tokenID matches
  const sellerSpaceC = makeSyntheticTx(seller.privKey, [546, 40_000], 0x45);
  const ft2ListedWithFee = assembleMrc721FtListTx({
    sellerWif: seller.wif,
    nftUtxo: sellerSpaceC.utxos[0],
    sellerFeeUtxos: [sellerSpaceC.utxos[1]],
    tokenCodeHashHex: ft2.scriptCodeHashHex,
    tokenIdHex: ft2.tokenIdHex,
    tokenAmount: 30_000_000_000n,
    feeAddress: feeWallet.addressStr,
    feeTokenAmount: 1_500_000_000n,
  });
  void ftListedWithFee;

  const buyerSpaceB = makeSyntheticTx(buyer.privKey, [220_000], 0x46);
  const prep4to8 = assembleMrc721FtPrepPlan({
    buyerWif: buyer.wif,
    listingOutpoint: ft2ListedWithFee.listingOutpoint,
    lockingScriptHex: ft2ListedWithFee.lockingScriptHex,
    itemSats: ft2ListedWithFee.itemSats,
    buyerFtScriptHex: ft2.tokenScriptHex,
    buyerDepositFtAmount: 40_000_000_000n, // over-deposit -> produces buyer FT change output!
    maxTotalFtSpend: 31_500_000_000n,
    spaceFundingUtxos: buyerSpaceB.utxos,
    reserveSatsForDeposit: 20_000,
  });
  assert.equal(prep4to8.settlePlan.recommendedUnlockCheckIndex, 1, '7 outputs should select 4to8');

  const deposit4to8 = await buildMockedFtDepositTransfer({
    buyer,
    ft: ft2,
    depositAddressBase58: prep4to8.depositAddressBase58,
    depositAmount: 40_000_000_000n,
    spaceUtxos: [prep4to8.prepChangeUtxo],
    extraRawTxs: { [prep4to8.prepRes.txid]: prep4to8.prepRes.txHex },
  });
  const settle4to8 = assembleMrc721FtSettleTx({
    prepared: prep4to8,
    depositTxHex: deposit4to8.txHex,
    prevTokenTxHex: ft2.mintTxHex,
    verifyLocally: true,
  });
  assert.equal(settle4to8.tx.inputs.length, 4);
  assert.equal(settle4to8.tx.outputs.length, 7);
  assert.equal(TokenProto.getTokenAmount(settle4to8.tx.outputs[4].script.toBuffer()), 30_000_000_000n);
  assert.equal(TokenProto.getTokenAmount(settle4to8.tx.outputs[5].script.toBuffer()), 1_500_000_000n);
  assert.equal(TokenProto.getTokenAmount(settle4to8.tx.outputs[6].script.toBuffer()), 8_500_000_000n);
});

test('Proto 105 + 106 FT v3 lifecycle (hardened MCP02 v3 FT): list -> cancel + 4-in 0-sig SettleTx (2to5 & 4to8) + crash-safe RefundTx', async (t) => {
  const { ContractUtil } = require('meta-contract/dist/mcp02/contractUtil');
  if (typeof ContractUtil?.getUnlockContractCodeHashArray !== 'function') {
    t.skip('meta-contract < 0.4.17 does not ship hardened MCP02 FT v3 runtime');
    return;
  }

  const seller = makeKeypair();
  const buyer = makeKeypair();
  const feeWallet = makeKeypair();

  // Default issuance under meta-contract >= 0.4.17 produces hardened MCP02 FT v3
  const ft = await issueRealMainnetFtForWallet(buyer, '100000000000');
  assert.equal(ft.scriptCodeHashHex, Sdk.MAINNET_TOKEN_V3_CODE_HASH);

  const sellerSpace = makeSyntheticTx(seller.privKey, [1, 40_000, 40_000], 0x51);

  const ftListed0Fee = assembleMrc721FtListTx({
    sellerWif: seller.wif,
    nftUtxo: sellerSpace.utxos[0],
    sellerFeeUtxos: [sellerSpace.utxos[1]],
    tokenCodeHashHex: ft.scriptCodeHashHex,
    tokenIdHex: ft.tokenIdHex,
    tokenAmount: 25_000_000_000n,
  });
  assert.equal(ftListed0Fee.itemSats, 546);

  const cancelledFt = assembleMrc721CancelTx({
    sellerWif: seller.wif,
    listingOutpoint: ftListed0Fee.listingOutpoint,
    lockingScriptHex: ftListed0Fee.lockingScriptHex,
    itemSats: ftListed0Fee.itemSats,
    sellerFeeUtxos: [sellerSpace.utxos[2]],
    verifyLocally: true,
  });
  assert.equal(cancelledFt.kind, 'token');

  // 2to5 SettleTx with FT v3 + TokenUnlockContractCheck v3 + contractScript preimage check
  const buyerSpaceA = makeSyntheticTx(buyer.privKey, [250_000], 0x52);
  const prep2to5 = assembleMrc721FtPrepPlan({
    buyerWif: buyer.wif,
    listingOutpoint: ftListed0Fee.listingOutpoint,
    lockingScriptHex: ftListed0Fee.lockingScriptHex,
    itemSats: ftListed0Fee.itemSats,
    buyerFtScriptHex: ft.tokenScriptHex,
    buyerDepositFtAmount: 25_000_000_000n,
    maxTotalFtSpend: 25_000_000_000n,
    spaceFundingUtxos: buyerSpaceA.utxos,
    reserveSatsForDeposit: 25_000,
  });
  assert.equal(prep2to5.settlePlan.recommendedUnlockCheckIndex, 0);

  const deposit2to5 = await buildMockedFtDepositTransfer({
    buyer,
    ft,
    depositAddressBase58: prep2to5.depositAddressBase58,
    depositAmount: 25_000_000_000n,
    spaceUtxos: [prep2to5.prepChangeUtxo],
    extraRawTxs: { [prep2to5.prepRes.txid]: prep2to5.prepRes.txHex },
  });
  const depositVout2to5 = findDepositedFtOutputIndex({
    depositTx: deposit2to5.tx,
    depositTokenAddress: prep2to5.buyEscrow.depositTokenAddress,
    tokenCodeHash: Buffer.from(ft.scriptCodeHashHex, 'hex'),
    tokenID: Buffer.from(ft.tokenIdHex, 'hex'),
    expectedAmount: 25_000_000_000n,
  });

  const settle2to5 = assembleMrc721FtSettleTx({
    prepared: prep2to5,
    depositTxHex: deposit2to5.txHex,
    depositTokenVout: depositVout2to5,
    prevTokenTxHex: ft.mintTxHex,
    verifyLocally: true,
  });
  assert.equal(settle2to5.tx.inputs.length, 4);
  assert.equal(settle2to5.tx.outputs.length, 5);
  assert.equal(TokenProto.getTokenAmount(settle2to5.tx.outputs[4].script.toBuffer()), 25_000_000_000n);

  // Crash-safe FT v3 RefundTx
  const refundSpace = makeSyntheticTx(buyer.privKey, [60_000], 0x53);
  const refunded = assembleMrc721FtRefundTxs({
    buyerWif: buyer.wif,
    prepTxHex: prep2to5.prepRes.txHex,
    depositTxHex: deposit2to5.txHex,
    prevTokenTxHex: ft.mintTxHex,
    spaceFundingUtxos: refundSpace.utxos,
    verifyLocally: true,
  });
  assert.equal(refunded.refundedTokenAmount, '25000000000');
  assert.equal(TokenProto.getTokenAmount(refunded.refundTx.outputs[0].script.toBuffer()), 25_000_000_000n);

  // 4to8 SettleTx with FT v3 (platform FT fee + buyer FT change -> 7 outputs)
  const ft2 = await issueRealMainnetFtForWallet(buyer, '100000000000', 3);
  assert.equal(ft2.scriptCodeHashHex, Sdk.MAINNET_TOKEN_V3_CODE_HASH);
  const sellerSpaceC = makeSyntheticTx(seller.privKey, [546, 40_000], 0x55);
  const ft2ListedWithFee = assembleMrc721FtListTx({
    sellerWif: seller.wif,
    nftUtxo: sellerSpaceC.utxos[0],
    sellerFeeUtxos: [sellerSpaceC.utxos[1]],
    tokenCodeHashHex: ft2.scriptCodeHashHex,
    tokenIdHex: ft2.tokenIdHex,
    tokenAmount: 30_000_000_000n,
    feeAddress: feeWallet.addressStr,
    feeTokenAmount: 1_500_000_000n,
  });

  const buyerSpaceB = makeSyntheticTx(buyer.privKey, [250_000], 0x56);
  const prep4to8 = assembleMrc721FtPrepPlan({
    buyerWif: buyer.wif,
    listingOutpoint: ft2ListedWithFee.listingOutpoint,
    lockingScriptHex: ft2ListedWithFee.lockingScriptHex,
    itemSats: ft2ListedWithFee.itemSats,
    buyerFtScriptHex: ft2.tokenScriptHex,
    buyerDepositFtAmount: 40_000_000_000n,
    maxTotalFtSpend: 31_500_000_000n,
    spaceFundingUtxos: buyerSpaceB.utxos,
    reserveSatsForDeposit: 25_000,
  });
  assert.equal(prep4to8.settlePlan.recommendedUnlockCheckIndex, 1);

  const deposit4to8 = await buildMockedFtDepositTransfer({
    buyer,
    ft: ft2,
    depositAddressBase58: prep4to8.depositAddressBase58,
    depositAmount: 40_000_000_000n,
    spaceUtxos: [prep4to8.prepChangeUtxo],
    extraRawTxs: { [prep4to8.prepRes.txid]: prep4to8.prepRes.txHex },
  });
  const settle4to8 = assembleMrc721FtSettleTx({
    prepared: prep4to8,
    depositTxHex: deposit4to8.txHex,
    prevTokenTxHex: ft2.mintTxHex,
    verifyLocally: true,
  });
  assert.equal(settle4to8.tx.inputs.length, 4);
  assert.equal(settle4to8.tx.outputs.length, 7);
  assert.equal(TokenProto.getTokenAmount(settle4to8.tx.outputs[4].script.toBuffer()), 30_000_000_000n);
  assert.equal(TokenProto.getTokenAmount(settle4to8.tx.outputs[5].script.toBuffer()), 1_500_000_000n);
  assert.equal(TokenProto.getTokenAmount(settle4to8.tx.outputs[6].script.toBuffer()), 8_500_000_000n);
});

test('Subprocess worker smoke test (buildMrc721ContractSwapRawTx): HD path derivation + 601-sat pin UTXO guard', async () => {
  resetMvcSpendSessionStateForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-mrc721-swap-worker-'));
  const sqliteStore = await SqliteStore.create(dir);
  try {
    const metabotStore = new MetabotStore(sqliteStore.getDatabase(), sqliteStore.getSaveFunction());
    const sellerMnemonic = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
    const buyerMnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

    const sellerDerived = await createMetaBotWallet({ mnemonic: sellerMnemonic, path: "m/44'/10001'/0'/0/2" });
    const sellerWallet = metabotStore.insertMetabotWallet({ mnemonic: sellerMnemonic, path: "m/44'/10001'/0'/0/2" });
    const sellerBot = metabotStore.createMetabot({
      wallet_id: sellerWallet.id,
      mvc_address: sellerDerived.mvc_address,
      btc_address: sellerDerived.btc_address,
      doge_address: sellerDerived.doge_address,
      public_key: sellerDerived.public_key,
      chat_public_key: sellerDerived.chat_public_key,
      name: 'SellerBot',
      enabled: true,
      metaid: sellerDerived.metaid,
      globalmetaid: sellerDerived.globalmetaid,
      metabot_type: 'twin',
      created_by: 'test',
      role: 'seller',
      soul: 'seller',
    });

    const buyerDerived = await createMetaBotWallet({ mnemonic: buyerMnemonic, path: "m/44'/10001'/0'/0/3" });
    const buyerWallet = metabotStore.insertMetabotWallet({ mnemonic: buyerMnemonic, path: "m/44'/10001'/0'/0/3" });
    const buyerBot = metabotStore.createMetabot({
      wallet_id: buyerWallet.id,
      mvc_address: buyerDerived.mvc_address,
      btc_address: buyerDerived.btc_address,
      doge_address: buyerDerived.doge_address,
      public_key: buyerDerived.public_key,
      chat_public_key: buyerDerived.chat_public_key,
      name: 'BuyerBot',
      enabled: true,
      metaid: buyerDerived.metaid,
      globalmetaid: buyerDerived.globalmetaid,
      metabot_type: 'worker',
      created_by: 'test',
      role: 'buyer',
      soul: 'buyer',
    });

    // Include a 546-sat other NFT UTXO in explicitSpaceUtxos to prove FUNDING_UTXO_MIN_SATS=601 filters it out!
    const listed = await buildMrc721ContractSwapRawTx(metabotStore, {
      metabotId: sellerBot.id,
      action: 'list_space',
      nftUtxo: { txId: 'aa'.repeat(32), outputIndex: 0, satoshis: 1 },
      priceSats: '12000',
      explicitSpaceUtxos: [
        { txId: 'bb'.repeat(32), outputIndex: 0, satoshis: 546 }, // another NFT dust UTXO -> MUST NOT be spent!
        { txId: 'cc'.repeat(32), outputIndex: 1, satoshis: 45_000 },
      ],
    });
    assert.equal(listed.sellerAddress, sellerDerived.mvc_address);
    assert.equal(listed.itemSats, 546);
    assert.ok(!listed.spentOutpoints.includes(`${'bb'.repeat(32)}:0`), '546-sat NFT UTXO must never be picked as funding');
    assert.ok(listed.spentOutpoints.includes(`${'cc'.repeat(32)}:1`));

    const bought = await buildMrc721ContractSwapRawTx(metabotStore, {
      metabotId: buyerBot.id,
      action: 'buy_space',
      listingOutpoint: listed.listingOutpoint,
      lockingScriptHex: listed.lockingScriptHex,
      itemSats: listed.itemSats,
      maxTotalSpendSats: '12000',
      explicitSpaceUtxos: [{ txId: 'dd'.repeat(32), outputIndex: 0, satoshis: 60_000 }],
    });
    assert.equal(bought.buyerAddress, buyerDerived.mvc_address);
    assert.equal(bought.totalSpendSats, '12000');

    const cancelled = await buildMrc721ContractSwapRawTx(metabotStore, {
      metabotId: sellerBot.id,
      action: 'cancel',
      listingOutpoint: listed.listingOutpoint,
      lockingScriptHex: listed.lockingScriptHex,
      itemSats: listed.itemSats,
      explicitSpaceUtxos: [{ txId: 'ee'.repeat(32), outputIndex: 0, satoshis: 30_000 }],
    });
    assert.equal(cancelled.kind, 'space');
    assert.equal(cancelled.returnedItemSats, 546);
  } finally {
    disposeStore(sqliteStore, dir);
  }
});
