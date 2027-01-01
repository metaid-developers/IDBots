/**
 * Offline fixtures for the metaid.market NFT market draft tests.
 *
 * A market draft is a list of sign requests: one per input the wallet must
 * sign, each carrying the UNSIGNED transaction it belongs to. These helpers
 * produce the canonical Market V2 layouts the market service builds — the
 * host's own offline builders stand in for list / SPACE buy / cancel, and the
 * FT (escrow) flows are hand-built with the SDK contract instances — so the
 * pre-signature audit and the service's draft loop can be exercised end to end
 * without the network. Nothing here touches the network or a real key.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { NFT_V3_CODE_HASH, createMarketV2Fixture, mc, mvc, outpoint, registerPair } from './mvcNftMarketV2Fixture.mjs';

const require = createRequire(import.meta.url);

export { mvc };
export const mv2 = require('../../dist-electron/main/libs/mvc-nft-market-v2/index.js');
export const SDK = mc.NftMarketV2Sdk;
export const Common = mc.MarketV2Common;
export const DUST = 546;
export const MAX_FEE = 2_000_000n;

export const p2pkh = (address) => mvc.Script.buildPublicKeyHashOut(address);
export const p2pkhHex = (address) => p2pkh(address).toBuffer().toString('hex');
export const hash160Of = (address) => Buffer.from(mvc.Address.fromString(address).hashBuffer);
export const hex = (buf) => Buffer.from(buf).toString('hex');
export const fxAddress = (label) => new mvc.PrivateKey(new mvc.crypto.BN(createHash('sha256').update(label).digest())).toAddress('livenet').toString();
export const newTx = () => { const tx = new mvc.Transaction(); tx.version = Common.TX_VERSION; return tx; };

/** The transaction as the market hands it to the wallet: every input script cleared. */
export function unsigned(tx) {
  const copy = new mvc.Transaction(tx.uncheckedSerialize());
  copy.inputs.forEach((input) => input.setScript(new mvc.Script()));
  return copy.uncheckedSerialize();
}

export function withOutputScript(tx, outputIndex, script) {
  const copy = new mvc.Transaction(tx.uncheckedSerialize());
  copy.outputs[outputIndex].setScript(script instanceof mvc.Script ? script : new mvc.Script(script));
  return copy;
}

/** P2PKH sign requests for a wallet's inputs of `tx`, valued from its utxo list. */
export function p2pkhRequests(tx, txIndex, utxos, address, inputIndexes) {
  const txHex = unsigned(tx);
  const values = new Map(utxos.map((u) => [`${String(u.txId).toLowerCase()}:${u.outputIndex}`, u.satoshis]));
  const requests = [];
  tx.inputs.forEach((input, inputIndex) => {
    if (inputIndexes && !inputIndexes.includes(inputIndex)) return;
    const satoshis = values.get(outpoint(tx, inputIndex));
    if (satoshis == null) throw new Error(`no utxo value for ${outpoint(tx, inputIndex)}`);
    requests.push({ txIndex, inputIndex, txHex, scriptHex: p2pkhHex(address), satoshis, sigtype: 65, address, kind: 'p2pkh' });
  });
  return requests;
}

/** An NFT v3 collection with one token listed by `seller`; the SPACE listing may carry a platform fee. */
export async function listedFixture({ priceSats = 100_000n, platformFee, singleUtxo = false } = {}) {
  const fx = createMarketV2Fixture();
  const sellerUtxos = fx.giveSpace(fx.addresses.seller, singleUtxo ? 1 : 3, 200_000_000);
  const listed = await mv2.buildMarketV2ListTxs({
    reader: fx.reader,
    sellerKey: fx.keys.seller,
    sellerAddress: fx.addresses.seller,
    nftUtxo: fx.nftUtxo,
    priceSats,
    feeRate: fx.feeRate,
    fundingUtxos: sellerUtxos,
    expected: { codehash: NFT_V3_CODE_HASH, genesis: fx.queryGenesis, tokenIndex: '802' },
    salt: Buffer.alloc(8, 7),
    ...(platformFee ? { platformFee } : {}),
  });
  registerPair(fx, listed);
  return { fx, listed, sellerUtxos };
}

/** Round-1 requests of a one-step list: the fund tx (txIndex 0) plus the NFT transfer tx (txIndex 1). */
export function listRequests(fx, listed, sellerUtxos, feeInputUtxos = sellerUtxos) {
  const { fundingTx, tx } = listed;
  return [
    ...p2pkhRequests(fundingTx, 0, sellerUtxos, fx.addresses.seller),
    {
      txIndex: 1, inputIndex: 0, txHex: unsigned(tx), scriptHex: fx.nftScript.toString('hex'),
      satoshis: 100000, sigtype: 65, address: fx.addresses.seller, kind: 'nft_transfer',
    },
    ...p2pkhRequests(tx, 1, feeInputUtxos, fx.addresses.seller, tx.inputs.map((_, i) => i).filter((i) => i >= 1)),
  ];
}

/** A SPACE purchase of the listed token, as two market rounds: prep, then the purchase tx. */
export async function buyFixture({ platformFee } = {}) {
  const platformAddress = fxAddress('idbots-market-platform');
  const { fx, listed } = await listedFixture({ priceSats: 100_000_000n, platformFee: platformFee && { address: platformAddress, bps: 250, minSats: 2000n } });
  const buyerUtxos = fx.giveSpace(fx.addresses.buyer, 3, 200_000_000);
  const result = await mv2.buildMarketV2SpaceBuyTxs({
    reader: fx.reader,
    buyerKey: fx.keys.buyer,
    buyerAddress: fx.addresses.buyer,
    listing: { txId: listed.listing.txId, outputIndex: 0 },
    feeRate: fx.feeRate,
    fundingUtxos: buyerUtxos,
    locateLockedNft: fx.locateLockedNft,
    maxTotalSpendSats: 102_500_000n,
  });
  const listing = mv2.parseMarketV2ListingOutput(listed.fundingTx, 0, listed.fundingTx.id);
  const prepRequests = p2pkhRequests(result.fundingTx, 0, buyerUtxos, fx.addresses.buyer);
  const { tx: buyTx } = result;
  const purchaseRequests = p2pkhRequests(buyTx, 0, buyerUtxos, fx.addresses.buyer, buyTx.inputs.map((_, i) => i).filter((i) => i >= 3));
  return { fx, listed, buyerUtxos, result, listing, platformAddress, prepRequests, purchaseRequests };
}

/** A cancellation of the listed token by its seller, as two market rounds. */
export async function cancelFixture() {
  const { fx, listed, sellerUtxos } = await listedFixture();
  const result = await mv2.buildMarketV2CancelTxs({
    reader: fx.reader,
    sellerKey: fx.keys.seller,
    sellerAddress: fx.addresses.seller,
    listing: { txId: listed.listing.txId, outputIndex: 0 },
    feeRate: fx.feeRate,
    fundingUtxos: sellerUtxos,
    locateLockedNft: fx.locateLockedNft,
    expected: { codehash: NFT_V3_CODE_HASH, genesis: fx.queryGenesis, tokenIndex: '802', priceSats: 100000n },
  });
  const listing = mv2.parseMarketV2ListingOutput(listed.fundingTx, 0, listed.fundingTx.id);
  const prepRequests = p2pkhRequests(result.fundingTx, 0, sellerUtxos, fx.addresses.seller);
  const { tx: cancelTx } = result;
  const cancelRequests = [
    {
      txIndex: 0, inputIndex: 0, txHex: unsigned(cancelTx), scriptHex: listing.lockingScript.toString('hex'),
      satoshis: DUST, sigtype: 65, address: fx.addresses.seller, kind: 'sell_cancel',
    },
    ...p2pkhRequests(cancelTx, 0, sellerUtxos, fx.addresses.seller, [3]),
  ];
  return { fx, listed, listing, prepRequests, cancelRequests };
}

const FT_ISSUER = 'ft-v3-market-buyer';

/** A mainnet-valid FT v3 token, issued offline. */
async function ftFixture() {
  const { buildMvcFtIssueRawTxLocally } = require('../../dist-electron/main/libs/buildMvcFtIssueRawTxWorker.js');
  const assembly = require('../../dist-electron/main/libs/mvcTokenSellAssembly.js');
  const issuer = assembly.makeDryTokenSellKeypair(FT_ISSUER);
  const fundingTx = newTx();
  fundingTx.from({ txId: '31'.repeat(32), outputIndex: 0, script: p2pkh(issuer.address).toHex(), satoshis: 300_000 });
  fundingTx.to(issuer.address, 250_000);
  const fundingHex = fundingTx.uncheckedSerialize();
  const issued = await buildMvcFtIssueRawTxLocally(
    {
      senderWif: issuer.privKey.toWIF(), senderAddress: issuer.address, tokenName: 'Market FT', tokenSymbol: 'MFT',
      decimals: 8, initialSupplyBase: '1000000000', allowIncreaseMints: false, version: 3, feeRate: 1,
    },
    {
      fetchFundingUtxos: async () => [{ txId: fundingTx.id, outputIndex: 0, satoshis: 250_000, height: 100 }],
      fetchRawTxHex: async (txId) => {
        if (txId.toLowerCase() === fundingTx.id.toLowerCase()) return fundingHex;
        throw new Error(`Unexpected raw tx fetch: ${txId}`);
      },
    },
  );
  const mintTx = new mvc.Transaction(issued.mintTxHex);
  const baseScript = mintTx.outputs[issued.tokenOutputIndex].script.toBuffer();
  return { assembly, baseScript, codeHash: assembly.getTokenCodeHashHex(baseScript), tokenId: assembly.getTokenIdHex(baseScript) };
}

/** The FT buy escrow (TokenBuyForNftV2, proto 109) for the fixture listing. */
function escrowScript({
  buyerHash,
  sellerHash,
  feeHash,
  tokenCodeHash,
  tokenId,
  listingOutpoint,
  nftOutpoint = Common.getOutpoint('11'.repeat(32), 0),
  expectedHashOutputs = Buffer.alloc(32, 0x22),
}) {
  const inst = SDK.createTokenBuyForNftV2Instance({
    salt: Buffer.alloc(8, 3),
    buyerAddr: buyerHash,
    sellerAddr: sellerHash,
    feeAddr: feeHash,
    tokenCodeHash,
    tokenID: tokenId,
    listingOutpoint,
    nftOutpoint,
    expectedHashOutputs,
  }, { sellerAddr: sellerHash, feeAddr: feeHash, tokenID: tokenId, tokenCodeHash });
  return inst.lockingScript.toBuffer();
}

/**
 * An FT-priced purchase of the fixture token (800 MFT to the seller, 200 MFT
 * platform fee) as its three market rounds: prep (creates the escrow),
 * deposit, settle. `tamper` hooks let a test alter one output of a round.
 */
export async function ftBuyFixture() {
  const fx = createMarketV2Fixture();
  const ft = await ftFixture();
  const { assembly, baseScript } = ft;
  const tokenCodeHash = Buffer.from(ft.codeHash, 'hex');
  const tokenIdBuf = Buffer.from(ft.tokenId, 'hex');
  const seller = fx.addresses.seller;
  const buyer = fx.addresses.buyer;
  const platform = fxAddress('idbots-market-platform');
  const sellerHash = hash160Of(seller);
  const buyerHash = hash160Of(buyer);
  const feeHash = hash160Of(platform);

  const nftCodeHash = Buffer.from(NFT_V3_CODE_HASH, 'hex');
  const nftId = mv2.getNftID(fx.nftScript);
  const sellInst = SDK.createNftSellForTokenV2Instance({
    salt: Buffer.alloc(8, 5), feeAmount: 200n, feeAddr: feeHash, tokenAmount: 800n,
    tokenID: tokenIdBuf, tokenCodeHash, sellerAddr: sellerHash, tokenIndex: 802n,
    nftGenesis: fx.genesisHash, nftID: nftId, nftCodeHash,
  });
  const listing = {
    ...mv2.parseMarketV2ListingScript(sellInst.lockingScript.toBuffer()),
    txId: 'ab'.repeat(32), outputIndex: 0, satoshis: DUST,
  };
  const checkScript = (index) => SDK.createNftUnlockCheckV3Instance(nftCodeHash, nftId, index).lockingScript.toBuffer();
  const tokenScript = (ownerHash, amount) => assembly.getNewTokenScript(baseScript, ownerHash, amount);
  const nftOutpoint = Common.getOutpoint(fx.nftUtxo.txId, 0);
  const settleNftOut = Common.buildOutput(mv2.getNewNftScript(fx.nftScript, buyerHash), 100000);
  const settlePadding = Buffer.concat(Array.from({ length: 6 }, () => Common.buildOutput(Buffer.from('006a', 'hex'), 0)));
  const settleSellerOut = Common.buildOutput(tokenScript(sellerHash, 800n), DUST);
  const settleFeeOut = Common.buildOutput(tokenScript(feeHash, 200n), DUST);
  const expectedHashOutputs = mvc.crypto.Hash.sha256sha256(
    Buffer.concat([settleNftOut, settlePadding, settleSellerOut, settleFeeOut]),
  );
  const escrow = escrowScript({
    buyerHash,
    sellerHash,
    feeHash,
    tokenCodeHash,
    tokenId: tokenIdBuf,
    listingOutpoint: Common.getOutpoint(listing.txId, 0),
    nftOutpoint,
    expectedHashOutputs,
  });
  const escrowHash = mvc.crypto.Hash.sha256ripemd160(escrow);

  // ---- round 1: prep — 3 checks + escrow at 546, a settle fee utxo, change ----
  const buyerUtxos = fx.giveSpace(buyer, 2, 1_000_000);
  const prep = newTx();
  Common.addTxInput(prep, buyerUtxos[0].txId, 0, p2pkh(buyer), 1_000_000, true);
  for (const script of [checkScript(0), escrow, checkScript(1), checkScript(2)]) Common.addTxOutput(prep, new mvc.Script(script), DUST);
  Common.addTxOutput(prep, p2pkh(buyer), 60_000);
  Common.addTxOutput(prep, p2pkh(buyer), 930_000);

  // ---- round 2: deposit — 700 + 500 MFT in, 1000 into the escrow, 200 back ----
  const tokenInA = tokenScript(buyerHash, 700n);
  const tokenInB = tokenScript(buyerHash, 500n);
  const deposit = newTx();
  Common.addTxInput(deposit, 'a1'.repeat(32), 0, new mvc.Script(tokenInA), DUST, true);
  Common.addTxInput(deposit, 'a2'.repeat(32), 1, new mvc.Script(tokenInB), DUST, true);
  Common.addTxInput(deposit, prep.id, 0, new mvc.Script(checkScript(0)), DUST, true);
  Common.addTxInput(deposit, buyerUtxos[1].txId, 0, p2pkh(buyer), 1_000_000, true);
  Common.addTxOutput(deposit, new mvc.Script(tokenScript(escrowHash, 1000n)), DUST);
  Common.addTxOutput(deposit, new mvc.Script(tokenScript(buyerHash, 200n)), DUST);
  Common.addTxOutput(deposit, p2pkh(buyer), 990_000);

  // ---- round 3: settle — one fee input signed; NFT to the buyer, 800 / 200 FT out ----
  const settle = newTx();
  Common.addTxInput(settle, listing.txId, 0, new mvc.Script(listing.lockingScript), DUST, true);
  Common.addTxInput(settle, fx.nftUtxo.txId, 0, new mvc.Script(fx.nftScript), 100000, true);
  Common.addTxInput(settle, prep.id, 0, new mvc.Script(checkScript(0)), DUST, true);
  Common.addTxInput(settle, prep.id, 1, new mvc.Script(escrow), DUST, true);
  Common.addTxInput(settle, deposit.id, 0, new mvc.Script(tokenScript(escrowHash, 1000n)), DUST, true);
  Common.addTxInput(settle, prep.id, 2, new mvc.Script(checkScript(1)), DUST, true);
  Common.addTxInput(settle, prep.id, 4, p2pkh(buyer), 60_000, true);
  Common.addTxOutput(settle, new mvc.Script(mv2.getNewNftScript(fx.nftScript, buyerHash)), 100000);
  for (let i = 0; i < 6; i += 1) Common.addTxOutput(settle, new mvc.Script(Buffer.from('006a', 'hex')), 0);
  Common.addTxOutput(settle, new mvc.Script(tokenScript(sellerHash, 800n)), DUST);
  Common.addTxOutput(settle, new mvc.Script(tokenScript(feeHash, 200n)), DUST);

  const replace = (requests, hex) => requests.map((r) => ({ ...r, txHex: hex }));
  return {
    fx, listing, escrow, escrowHash, checkScript, tokenScript, prep, deposit, settle,
    seller, buyer, platform, buyerUtxos,
    currency: { key: `${ft.codeHash}:${ft.tokenId}`, symbol: 'MFT', kind: 'ft', codeHash: ft.codeHash, tokenId: ft.tokenId, decimals: 8 },
    /** An escrow for the same listing that pays the platform fee to another hash. */
    escrowPayingFeeTo: (feeHash) => escrowScript({
      buyerHash, sellerHash, feeHash,
      tokenCodeHash, tokenId: tokenIdBuf, listingOutpoint: Common.getOutpoint(listing.txId, 0),
      nftOutpoint, expectedHashOutputs,
    }),
    /** Custom escrow builder for negative tests (e.g. zero/wrong nftOutpoint or expectedHashOutputs). */
    escrowWith: (overrides) => escrowScript({
      buyerHash, sellerHash, feeHash,
      tokenCodeHash, tokenId: tokenIdBuf, listingOutpoint: Common.getOutpoint(listing.txId, 0),
      nftOutpoint, expectedHashOutputs,
      ...overrides,
    }),
    nftOutpointHex: hex(nftOutpoint),
    expectedHashOutputsHex: hex(expectedHashOutputs),
    prepRequests: () => p2pkhRequests(prep, 0, buyerUtxos, buyer),
    depositRequests: () => [
      { txIndex: 0, inputIndex: 0, txHex: unsigned(deposit), scriptHex: hex(tokenInA), satoshis: DUST, sigtype: 65, address: buyer, kind: 'token_transfer' },
      { txIndex: 0, inputIndex: 1, txHex: unsigned(deposit), scriptHex: hex(tokenInB), satoshis: DUST, sigtype: 65, address: buyer, kind: 'token_transfer' },
      ...p2pkhRequests(deposit, 0, [buyerUtxos[1]], buyer, [3]),
    ],
    settleRequests: () => [{ txIndex: 0, inputIndex: 6, txHex: unsigned(settle), scriptHex: p2pkhHex(buyer), satoshis: 60_000, sigtype: 65, address: buyer, kind: 'p2pkh' }],
    replace,
  };
}

/** A refund of a 1000 MFT escrow deposit, as two market rounds. */
export async function refundFixture() {
  const ft = await ftBuyFixture();
  const { fx, escrow, escrowHash, checkScript, tokenScript, buyer } = ft;
  const buyerHash = hash160Of(buyer);
  const prep = newTx();
  const prepUtxos = fx.giveSpace(buyer, 1, 1_000_000);
  Common.addTxInput(prep, prepUtxos[0].txId, 0, p2pkh(buyer), 1_000_000, true);
  Common.addTxOutput(prep, new mvc.Script(checkScript(0)), DUST);
  Common.addTxOutput(prep, p2pkh(buyer), 995_000);
  const refund = newTx();
  Common.addTxInput(refund, 'c0'.repeat(32), 1, new mvc.Script(escrow), DUST, true);
  Common.addTxInput(refund, 'd0'.repeat(32), 0, new mvc.Script(tokenScript(escrowHash, 1000n)), DUST, true);
  Common.addTxInput(refund, prep.id, 0, new mvc.Script(checkScript(0)), DUST, true);
  Common.addTxInput(refund, 'e0'.repeat(32), 0, p2pkh(buyer), 900_000, true);
  Common.addTxOutput(refund, new mvc.Script(tokenScript(buyerHash, 1000n)), DUST);
  Common.addTxOutput(refund, p2pkh(buyer), 890_000);
  const deposit = {
    buyer, contractTxid: 'c0'.repeat(32), contractVout: 1, tokenTxid: 'd0'.repeat(32), tokenVout: 0,
    currencyKey: `${ft.currency.codeHash}:${ft.currency.tokenId}`, amount: '1000', status: 'refundable',
  };
  return {
    ...ft,
    deposit,
    refund,
    /** An escrow for the same listing that pays the platform fee to another hash. */
    prepRequests: () => p2pkhRequests(prep, 0, prepUtxos, buyer),
    refundRequests: () => [
      { txIndex: 0, inputIndex: 0, txHex: unsigned(refund), scriptHex: hex(escrow), satoshis: DUST, sigtype: 65, address: buyer, kind: 'deposit_refund' },
      ...p2pkhRequests(refund, 0, [{ txId: 'e0'.repeat(32), outputIndex: 0, satoshis: 900_000 }], buyer, [3]),
    ],
  };
}

// ---------------------------------------------------------------------------
// Blind box draws (the market's vault builds these payments)
// ---------------------------------------------------------------------------

/** Sign requests in the blind box vault's shape (`sighashType`, `description`). */
export function vaultRequests(tx, utxos, address, description = 'Pay blind box draw') {
  const txHex = unsigned(tx);
  const values = new Map(utxos.map((u) => [`${String(u.txId).toLowerCase()}:${u.outputIndex}`, u.satoshis]));
  const requests = [];
  tx.inputs.forEach((input, inputIndex) => {
    const satoshis = values.get(outpoint(tx, inputIndex));
    if (satoshis == null) return;
    requests.push({ txIndex: 0, inputIndex, txHex, scriptHex: p2pkhHex(address), satoshis, sighashType: 65, address, kind: 'p2pkh', description });
  });
  return requests;
}

/** A real TokenTransferCheck locking script for two token inputs and the given recipients. */
export function transferCheckScript({ amounts, receivers, tokenCodeHash, tokenId }) {
  const { TokenTransferCheckFactory, TOKEN_TRANSFER_TYPE } = require('meta-contract/dist/mcp02/contract-factory/tokenTransferCheck.js');
  const BN = require('meta-contract/dist/bn.js');
  const inst = TokenTransferCheckFactory.createContract(TOKEN_TRANSFER_TYPE.IN_3_OUT_3, 3);
  inst.setFormatedDataPart({
    nSenders: 2,
    receiverTokenAmountArray: amounts.map((amount) => new BN(amount.toString())),
    receiverArray: receivers.map((receiver) => mvc.Address.fromString(receiver)),
    nReceivers: amounts.length,
    tokenCodeHash,
    tokenID: tokenId,
  });
  return inst.lockingScript.toBuffer();
}

/**
 * A blind box draw paid in SPACE: one payment transaction — the creator's
 * share, the market's fee, the wallet's change. `feeBps` is the market's
 * sale fee (500 = 5%), taken out of the price, not added to it.
 */
export function blindboxSpaceFixture({ unitPriceSats = 1_000_000n, feeBps = 500n } = {}) {
  const fx = createMarketV2Fixture();
  const buyer = fx.addresses.buyer;
  const creator = fxAddress('idbots-blindbox-creator');
  const platform = fxAddress('idbots-blindbox-platform');
  const buyerUtxos = fx.giveSpace(buyer, 1, 3_000_000);
  const total = unitPriceSats;
  const feeAmount = (total * feeBps) / 10_000n;
  const creatorAmount = total - feeAmount;
  const minerFee = 1_000n;
  const pay = newTx();
  Common.addTxInput(pay, buyerUtxos[0].txId, 0, p2pkh(buyer), 3_000_000, true);
  Common.addTxOutput(pay, p2pkh(creator), Number(creatorAmount));
  Common.addTxOutput(pay, p2pkh(platform), Number(feeAmount));
  Common.addTxOutput(pay, p2pkh(buyer), Number(3_000_000n - total - minerFee));
  const currency = { key: 'SPACE', symbol: 'SPACE', kind: 'space', codeHash: '', tokenId: '', decimals: 8 };
  return {
    fx, buyer, creator, platform, buyerUtxos, pay, currency, total, feeAmount, creatorAmount,
    /** What `draw/prepare` returns. */
    draft: (drawCount = 1) => ({
      orderId: 'bb_space_1', boxId: 8, drawCount, ...currencyMeta(currency, 'space'),
      unitPrice: unitPriceSats.toString(), totalAmount: (total * BigInt(drawCount)).toString(),
      creatorAmount: (creatorAmount * BigInt(drawCount)).toString(), feeAmount: (feeAmount * BigInt(drawCount)).toString(),
      saleFeeBps: Number(feeBps), draftId: 'draft-bb-space', step: 1, totalSteps: 1, leaseUntil: 1_700_000_090_000,
      signRequests: vaultRequests(pay, buyerUtxos, buyer),
    }),
  };
}

function currencyMeta(currency, kind) {
  return { currencyKey: currency.key, currencyKind: kind, currencySymbol: currency.symbol, currencyDecimals: currency.decimals };
}

/**
 * A blind box draw paid in the fixture FT (10 000 units: 9 500 to the
 * creator, 500 platform fee) as the market's two rounds: a prep that creates
 * the TokenTransferCheck, then the split transfer that spends it.
 */
export async function blindboxFtFixture() {
  const base = await ftBuyFixture();
  const { fx, tokenScript, currency } = base;
  const buyer = base.buyer;
  const creator = fxAddress('idbots-blindbox-creator');
  const platform = fxAddress('idbots-blindbox-platform');
  const buyerHash = hash160Of(buyer);
  const creatorHash = hash160Of(creator);
  const feeHash = hash160Of(platform);
  const total = 10_000n;
  const feeAmount = 500n;
  const creatorAmount = total - feeAmount;
  const ftChange = 13_000n - total;
  const tokenInA = tokenScript(buyerHash, 6000n);
  const tokenInB = tokenScript(buyerHash, 7000n);
  const check = transferCheckScript({
    amounts: [creatorAmount, feeAmount, ftChange],
    receivers: [creator, platform, buyer],
    tokenCodeHash: currency.codeHash,
    tokenId: currency.tokenId,
  });

  const buyerUtxos = fx.giveSpace(buyer, 1, 1_000_000);
  const prep = newTx();
  Common.addTxInput(prep, buyerUtxos[0].txId, 0, p2pkh(buyer), 1_000_000, true);
  Common.addTxOutput(prep, new mvc.Script(check), DUST);
  Common.addTxOutput(prep, p2pkh(buyer), 995_000);

  const pay = newTx();
  Common.addTxInput(pay, 'a1'.repeat(32), 0, new mvc.Script(tokenInA), DUST, true);
  Common.addTxInput(pay, 'a2'.repeat(32), 1, new mvc.Script(tokenInB), DUST, true);
  Common.addTxInput(pay, prep.id, 0, new mvc.Script(check), DUST, true);
  Common.addTxInput(pay, prep.id, 1, p2pkh(buyer), 995_000, true);
  Common.addTxOutput(pay, new mvc.Script(tokenScript(creatorHash, creatorAmount)), DUST);
  Common.addTxOutput(pay, new mvc.Script(tokenScript(feeHash, feeAmount)), DUST);
  Common.addTxOutput(pay, new mvc.Script(tokenScript(buyerHash, ftChange)), DUST);
  Common.addTxOutput(pay, p2pkh(buyer), 993_000);

  const prepChange = { txId: prep.id, outputIndex: 1, satoshis: 995_000 };
  return {
    ...base, creator, platform, buyerUtxos, check, prep, pay, tokenInA, tokenInB, total, feeAmount, creatorAmount, ftChange,
    /** What `draw/prepare` returns (round 1). */
    draft: () => ({
      orderId: 'bb_ft_1', boxId: 9, drawCount: 1, ...currencyMeta(currency, 'ft'),
      unitPrice: total.toString(), totalAmount: total.toString(), creatorAmount: creatorAmount.toString(), feeAmount: feeAmount.toString(),
      saleFeeBps: 500, draftId: 'draft-bb-ft', step: 1, totalSteps: 2, leaseUntil: 1_700_000_090_000,
      signRequests: vaultRequests(prep, buyerUtxos, buyer, 'Step 1/2: Fund FT v3 transfer check UTXO'),
    }),
    /** What `draw/finalize` returns after round 1 is signed (round 2). */
    awaitingTransfer: () => ({
      orderId: 'bb_ft_1', boxId: 9, status: 'awaiting_signature', step: 2, totalSteps: 2, draftId: 'draft-bb-ft',
      signRequests: [
        { txIndex: 0, inputIndex: 0, txHex: unsigned(pay), scriptHex: hex(tokenInA), satoshis: DUST, sighashType: 65, address: buyer, kind: 'token_transfer' },
        { txIndex: 0, inputIndex: 1, txHex: unsigned(pay), scriptHex: hex(tokenInB), satoshis: DUST, sighashType: 65, address: buyer, kind: 'token_transfer' },
        ...vaultRequests(pay, [prepChange], buyer, 'Step 2/2: Pay blind box draw'),
      ],
    }),
  };
}
