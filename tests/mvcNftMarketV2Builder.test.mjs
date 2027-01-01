import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import {
  NFT_SELL_SPACE_V2_CODE_HASH,
  NFT_V3_CODE_HASH,
  createMarketV2Fixture,
  mc,
  mvc,
  outpoint,
  registerPair,
  satoshisOf,
} from './harness/mvcNftMarketV2Fixture.mjs';

const require = createRequire(import.meta.url);

let mv2;
try {
  mv2 = require('../dist-electron/main/libs/mvc-nft-market-v2/index.js');
} catch {
  mv2 = null;
}

const SDK = mc.NftMarketV2Sdk;
const Common = mc.MarketV2Common;

function loaded() {
  assert.ok(mv2, 'mvc-nft-market-v2 should be compiled (run pnpm compile:electron)');
}

const hash160Of = (address) => Buffer.from(mvc.Address.fromString(address).hashBuffer).toString('hex');

/** Inputs at `indexes` are signed 25-byte P2PKH inputs owned by `address`. */
function assertSignedP2pkhInputs(tx, indexes, address) {
  for (const inputIndex of indexes) {
    const locking = tx.inputs[inputIndex].output.script;
    assert.ok(locking.isPublicKeyHashOut(), `input ${inputIndex} should be P2PKH`);
    assert.equal(locking.toBuffer().length, 25, `input ${inputIndex} should be a standard 25-byte P2PKH`);
    assert.equal(locking.toAddress('livenet').toString(), address, `input ${inputIndex} should belong to ${address}`);
    assert.ok(tx.inputs[inputIndex].script.toBuffer().length > 0, `input ${inputIndex} should carry a signature`);
  }
}

/** Outputs pay out every input satoshi except a fee that covers size x feeRate (and barely overpays). */
function assertValueConserved(tx, feeRate, label) {
  const { inputs, outputs, fee, size } = satoshisOf(tx);
  assert.equal(inputs - outputs, fee, `${label}: fee must equal inputs minus outputs`);
  const minimum = Math.ceil(size * feeRate);
  assert.ok(fee >= minimum, `${label}: fee ${fee} must cover ${size} bytes at ${feeRate} sat/byte`);
  assert.ok(fee <= minimum + 8, `${label}: fee ${fee} must not overpay ${minimum} by more than a few bytes`);
}

function nftOwnerOfOutput(output) {
  return mv2.parseNftDataPart(output.script.toBuffer()).nftAddress.toString('hex');
}

async function listedFixture({ priceSats = 100000n, platformFee } = {}) {
  const fx = createMarketV2Fixture();
  const sellerUtxos = fx.giveSpace(fx.addresses.seller, 3, 200_000_000);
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

// ---------------------------------------------------------------------------
// sell
// ---------------------------------------------------------------------------

test('sell builds the two-tx SPACE listing offline: fund the contract, then move the NFT into it', async () => {
  loaded();
  const fx = createMarketV2Fixture();
  const sellerUtxos = fx.giveSpace(fx.addresses.seller, 3, 200_000_000);

  const result = await mv2.buildMarketV2ListTxs({
    reader: fx.reader,
    sellerKey: fx.keys.seller,
    sellerAddress: fx.addresses.seller,
    nftUtxo: fx.nftUtxo,
    priceSats: 100000n,
    feeRate: fx.feeRate,
    fundingUtxos: sellerUtxos,
    expected: { codehash: NFT_V3_CODE_HASH, genesis: fx.queryGenesis, tokenIndex: '802' },
    salt: Buffer.alloc(8, 7),
  });
  const { fundingTx, tx } = result;

  // Stage 1: one wallet input; outputs = [listing contract @ 546, change].
  assert.equal(fundingTx.version, 10);
  assert.equal(fundingTx.inputs.length, 1);
  assertSignedP2pkhInputs(fundingTx, [0], fx.addresses.seller);
  assert.equal(fundingTx.outputs.length, 2);
  assert.equal(Number(fundingTx.outputs[0].satoshis), 546);
  assert.equal(fundingTx.outputs[1].script.toAddress('livenet').toString(), fx.addresses.seller);

  // The listing UTXO is the fund tx vout 0 and is a self-describing Proto-107 script.
  const listing = mv2.parseMarketV2ListingOutput(fundingTx, 0, fundingTx.id);
  assert.equal(listing.kind, 'space');
  assert.equal(listing.priceSats, 100000n);
  assert.equal(listing.feeAmount, 0n);
  assert.equal(listing.sellerAddr.toString('hex'), hash160Of(fx.addresses.seller));
  assert.equal(listing.tokenIndex, 802n);
  assert.equal(listing.nftGenesis.toString('hex'), fx.genesisHash.toString('hex'));
  assert.equal(listing.nftCodeHash.toString('hex'), NFT_V3_CODE_HASH);
  assert.equal(
    mc.NftSellSpaceV2Proto.getScriptCodeHash(fundingTx.outputs[0].script.toBuffer()).toString('hex'),
    NFT_SELL_SPACE_V2_CODE_HASH,
  );

  // Stage 2 inputs, in order: [0] the NFT, [1] one wallet input (disjoint from stage 1).
  assert.equal(tx.version, 10);
  assert.equal(tx.inputs.length, 2);
  assert.equal(outpoint(tx, 0), `${fx.nftUtxo.txId}:0`);
  assertSignedP2pkhInputs(tx, [1], fx.addresses.seller);
  assert.notEqual(outpoint(tx, 1), outpoint(fundingTx, 0), 'stage 2 must not reuse the stage-1 wallet input');

  // Contract call scripts are present and substantive.
  assert.ok(fundingTx.inputs[0].script.toBuffer().length > 0);
  assert.ok(tx.inputs[0].script.toBuffer().length > 1000, 'NFT OP_TRANSFER unlocking script must be non-empty');

  // Stage 2 outputs: the NFT re-owned by hash160(listing script), plus the change.
  assert.equal(tx.outputs.length, 2);
  assert.equal(nftOwnerOfOutput(tx.outputs[0]), listing.contractHash.toString('hex'));
  assert.equal(Number(tx.outputs[0].satoshis), 100000);
  assert.equal(tx.outputs[1].script.toAddress('livenet').toString(), fx.addresses.seller);

  // Value conservation (the builder also ran the full interpreter over every input).
  assertValueConserved(fundingTx, fx.feeRate, 'listing funding tx');
  assertValueConserved(tx, fx.feeRate, 'NFT transfer tx');

  // Bookkeeping the host relies on.
  assert.equal(result.listing.txId, fundingTx.id);
  assert.equal(result.listing.outputIndex, 0);
  assert.deepEqual(result.fundingSpentOutpoints, [outpoint(fundingTx, 0)]);
  assert.deepEqual(result.spentOutpoints, [outpoint(fundingTx, 0), `${fx.nftUtxo.txId}:0`, outpoint(tx, 1)]);
  assert.equal(result.priceSats, 100000n);
  assert.equal(result.feeSats, 0n);
});

test('sell chains the NFT transfer off the fund tx change when the wallet has a single UTXO', async () => {
  loaded();
  const fx = createMarketV2Fixture();
  const single = fx.giveSpace(fx.addresses.seller, 1, 100_000_000);
  const result = await mv2.buildMarketV2ListTxs({
    reader: fx.reader,
    sellerKey: fx.keys.seller,
    sellerAddress: fx.addresses.seller,
    nftUtxo: fx.nftUtxo,
    priceSats: 100000n,
    feeRate: fx.feeRate,
    fundingUtxos: single,
    salt: Buffer.alloc(8, 7),
  });
  assert.equal(result.fundingTx.inputs.length, 1);
  assert.equal(outpoint(result.tx, 0), `${fx.nftUtxo.txId}:0`);
  assert.deepEqual(result.tx.inputs.slice(1).map((_, index) => outpoint(result.tx, index + 1)), [`${result.fundingTx.id}:1`]);
  assertValueConserved(result.fundingTx, fx.feeRate, 'listing funding tx');
  assertValueConserved(result.tx, fx.feeRate, 'NFT transfer tx');
});

test('sell can bake a platform fee into the listing', async () => {
  loaded();
  const fx = createMarketV2Fixture();
  const sellerUtxos = fx.giveSpace(fx.addresses.seller, 3, 200_000_000);
  const result = await mv2.buildMarketV2ListTxs({
    reader: fx.reader,
    sellerKey: fx.keys.seller,
    sellerAddress: fx.addresses.seller,
    nftUtxo: fx.nftUtxo,
    priceSats: 100_000_000n,
    feeRate: fx.feeRate,
    fundingUtxos: sellerUtxos,
    salt: Buffer.alloc(8, 7),
    platformFee: { address: fx.addresses.buyer, bps: 250, minSats: 2000n },
  });
  const listing = mv2.parseMarketV2ListingOutput(result.fundingTx, 0, result.fundingTx.id);
  assert.equal(listing.priceSats, 100_000_000n);
  assert.equal(listing.feeAmount, 2_500_000n, '2.5% of the ask');
  assert.equal(listing.feeAddr.toString('hex'), hash160Of(fx.addresses.buyer));
  assert.equal(result.feeSats, 2_500_000n);
});

test('sell rejects what it must: non-owner, v1/v2 codehash, wrong token, wrong genesis, dust price, empty wallet', async () => {
  loaded();
  const fx = createMarketV2Fixture();
  const sellerUtxos = fx.giveSpace(fx.addresses.seller, 3, 200_000_000);
  const base = {
    reader: fx.reader,
    sellerKey: fx.keys.seller,
    sellerAddress: fx.addresses.seller,
    nftUtxo: fx.nftUtxo,
    priceSats: 100000n,
    feeRate: fx.feeRate,
    fundingUtxos: sellerUtxos,
    salt: Buffer.alloc(8, 7),
  };
  await assert.rejects(
    () => mv2.buildMarketV2ListTxs({ ...base, sellerKey: fx.keys.buyer, sellerAddress: fx.addresses.buyer }),
    /does not hold the token/,
  );
  await assert.rejects(
    () => mv2.buildMarketV2ListTxs({ ...base, expected: { codehash: 'e205939ad9956673ce7da9fbd40514b30f66dc35' } }),
    /requires NFT v3/,
  );
  await assert.rejects(
    () => mv2.buildMarketV2ListTxs({ ...base, expected: { tokenIndex: '803' } }),
    /token index mismatch/,
  );
  await assert.rejects(
    () => mv2.buildMarketV2ListTxs({ ...base, expected: { genesis: '11'.repeat(20) } }),
    /genesis mismatch/,
  );
  await assert.rejects(
    () => mv2.buildMarketV2ListTxs({ ...base, priceSats: 545n }),
    /at least 546 satoshis/,
  );
  await assert.rejects(
    () => mv2.buildMarketV2ListTxs({ ...base, fundingUtxos: [] }),
    (error) => error.name === 'MarketV2InsufficientBalanceError',
  );
});

// ---------------------------------------------------------------------------
// buy
// ---------------------------------------------------------------------------

test('buy takes a SPACE listing offline: mint the check UTXO, then call NftSellForSpaceV2.sell()', async () => {
  loaded();
  const { fx, listed } = await listedFixture();
  const buyerUtxos = fx.giveSpace(fx.addresses.buyer, 3, 200_000_000);

  const result = await mv2.buildMarketV2SpaceBuyTxs({
    reader: fx.reader,
    buyerKey: fx.keys.buyer,
    buyerAddress: fx.addresses.buyer,
    listing: { txId: listed.listing.txId, outputIndex: 0 },
    feeRate: fx.feeRate,
    fundingUtxos: buyerUtxos,
    locateLockedNft: fx.locateLockedNft,
    expected: { codehash: NFT_V3_CODE_HASH, genesis: fx.queryGenesis, tokenIndex: '802', sellerAddress: fx.addresses.seller, priceSats: 100000n },
    maxTotalSpendSats: 100000n,
  });
  const { fundingTx: prepTx, tx: buyTx } = result;

  // Stage 1: one buyer input; outputs = [NftUnlockContractCheckV3 @ 546, change].
  assert.equal(prepTx.version, 10);
  assert.equal(prepTx.inputs.length, 1);
  assertSignedP2pkhInputs(prepTx, [0], fx.addresses.buyer);
  assert.equal(prepTx.outputs.length, 2);
  assert.equal(Number(prepTx.outputs[0].satoshis), 546);
  assert.ok(prepTx.outputs[0].script.toBuffer().length > 1000, 'check contract script must be non-empty');

  // Stage 2 inputs, in order: [0] listing, [1] locked NFT, [2] check, [3] one buyer input.
  assert.equal(buyTx.version, 10);
  assert.equal(buyTx.inputs.length, 4);
  assert.equal(outpoint(buyTx, 0), `${listed.listing.txId}:0`);
  assert.equal(outpoint(buyTx, 1), `${listed.tx.id}:0`);
  assert.equal(outpoint(buyTx, 2), `${prepTx.id}:0`);
  assertSignedP2pkhInputs(buyTx, [3], fx.addresses.buyer);
  for (const inputIndex of [0, 1, 2]) {
    assert.ok(buyTx.inputs[inputIndex].script.toBuffer().length > 1000, `contract input ${inputIndex} must carry a non-empty call script`);
  }

  // Stage 2 outputs: NFT -> buyer, buyer change, two 0-sat paddings, ask -> seller.
  assert.equal(buyTx.outputs.length, 5);
  assert.equal(nftOwnerOfOutput(buyTx.outputs[0]), hash160Of(fx.addresses.buyer));
  assert.equal(buyTx.outputs[1].script.toAddress('livenet').toString(), fx.addresses.buyer);
  assert.equal(Number(buyTx.outputs[2].satoshis), 0);
  assert.equal(Number(buyTx.outputs[3].satoshis), 0);
  assert.equal(Number(buyTx.outputs[4].satoshis), 100000);
  assert.equal(buyTx.outputs[4].script.toAddress('livenet').toString(), fx.addresses.seller);

  assertValueConserved(prepTx, fx.feeRate, 'buy prep tx');
  assertValueConserved(buyTx, fx.feeRate, 'buy tx');
  assert.equal(result.priceSats, 100000n);
  assert.equal(result.feeSats, 0n);
  assert.equal(result.totalSats, 100000n);

  registerPair(fx, result);
  assert.equal(fx.nftScriptOwnerOf().toString('hex'), hash160Of(fx.addresses.buyer), 'the NFT ends up owned by the buyer');
});

test('buy pays the baked-in platform fee and enforces maxTotalSpendSats', async () => {
  loaded();
  const platformAddress = fxAddress('idbots-mv2-fixture-platform');
  const { fx, listed } = await listedFixture({
    priceSats: 100_000_000n,
    platformFee: { address: platformAddress, bps: 250, minSats: 2000n },
  });
  const buyerUtxos = fx.giveSpace(fx.addresses.buyer, 3, 200_000_000);
  const params = {
    reader: fx.reader,
    buyerKey: fx.keys.buyer,
    buyerAddress: fx.addresses.buyer,
    listing: { txId: listed.listing.txId, outputIndex: 0 },
    feeRate: fx.feeRate,
    fundingUtxos: buyerUtxos,
    locateLockedNft: fx.locateLockedNft,
  };
  const result = await mv2.buildMarketV2SpaceBuyTxs({ ...params, maxTotalSpendSats: 102_500_000n });
  const buyTx = result.tx;
  assert.equal(result.feeSats, 2_500_000n);
  assert.equal(result.totalSats, 102_500_000n);
  assert.equal(buyTx.outputs.length, 6);
  assert.equal(Number(buyTx.outputs[4].satoshis), 100_000_000);
  assert.equal(Number(buyTx.outputs[5].satoshis), 2_500_000);
  assert.equal(buyTx.outputs[5].script.toAddress('livenet').toString(), platformAddress);
  assertValueConserved(buyTx, fx.feeRate, 'buy tx');
  await assert.rejects(
    () => mv2.buildMarketV2SpaceBuyTxs({ ...params, maxTotalSpendSats: 102_499_999n }),
    /exceeds buyer maxTotalSpend/,
  );
});

test('buy rejects a changed ask, a changed seller, an FT-priced listing and a listing whose NFT is not locked', async () => {
  loaded();
  const { fx, listed } = await listedFixture();
  const buyerUtxos = fx.giveSpace(fx.addresses.buyer, 3, 200_000_000);
  const base = {
    reader: fx.reader,
    buyerKey: fx.keys.buyer,
    buyerAddress: fx.addresses.buyer,
    listing: { txId: listed.listing.txId, outputIndex: 0 },
    feeRate: fx.feeRate,
    fundingUtxos: buyerUtxos,
    locateLockedNft: fx.locateLockedNft,
  };
  await assert.rejects(
    () => mv2.buildMarketV2SpaceBuyTxs({ ...base, expected: { priceSats: 99999n } }),
    /Listing price mismatch/,
  );
  await assert.rejects(
    () => mv2.buildMarketV2SpaceBuyTxs({ ...base, expected: { sellerAddress: fx.addresses.buyer } }),
    /Listing seller mismatch/,
  );
  await assert.rejects(
    () => mv2.buildMarketV2SpaceBuyTxs({ ...base, locateLockedNft: async () => null }),
    /not inside the listing contract/,
  );
  const ftListing = await ftListedFixture();
  await assert.rejects(
    () => mv2.buildMarketV2SpaceBuyTxs({ ...base, reader: ftListing.fx.reader, listing: { txId: ftListing.listing.txId, outputIndex: 0 }, locateLockedNft: ftListing.fx.locateLockedNft }),
    /FT-priced/,
  );
});

// ---------------------------------------------------------------------------
// cancelSell
// ---------------------------------------------------------------------------

test('cancelSell takes the listing down offline: mint the check UTXO, then call cancel() and get the NFT back', async () => {
  loaded();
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
  const { fundingTx: prepTx, tx: cancelTx } = result;

  // Stage 1: one seller input; outputs = [check @ 546, change].
  assert.equal(prepTx.inputs.length, 1);
  assertSignedP2pkhInputs(prepTx, [0], fx.addresses.seller);
  assert.equal(prepTx.outputs.length, 2);
  assert.equal(Number(prepTx.outputs[0].satoshis), 546);

  // Stage 2 inputs, in order: [0] listing, [1] locked NFT, [2] check, [3] one seller input.
  assert.equal(cancelTx.inputs.length, 4);
  assert.equal(outpoint(cancelTx, 0), `${listed.listing.txId}:0`);
  assert.equal(outpoint(cancelTx, 1), `${listed.tx.id}:0`);
  assert.equal(outpoint(cancelTx, 2), `${prepTx.id}:0`);
  assertSignedP2pkhInputs(cancelTx, [3], fx.addresses.seller);
  for (const inputIndex of [0, 1, 2]) {
    assert.ok(cancelTx.inputs[inputIndex].script.toBuffer().length > 1000, `contract input ${inputIndex} must carry a non-empty call script`);
  }

  // Stage 2 outputs: the NFT back with the seller, plus the change.
  assert.equal(cancelTx.outputs.length, 2);
  assert.equal(nftOwnerOfOutput(cancelTx.outputs[0]), hash160Of(fx.addresses.seller));
  assert.equal(cancelTx.outputs[1].script.toAddress('livenet').toString(), fx.addresses.seller);

  assertValueConserved(prepTx, fx.feeRate, 'cancel prep tx');
  assertValueConserved(cancelTx, fx.feeRate, 'cancel tx');
  assert.equal(result.kind, 'space');

  registerPair(fx, result);
  assert.equal(fx.nftScriptOwnerOf().toString('hex'), hash160Of(fx.addresses.seller), 'the NFT is back with the seller');
});

test('cancelSell also takes down an FT-priced listing and refuses anyone but the seller', async () => {
  loaded();
  const ft = await ftListedFixture();
  const result = await mv2.buildMarketV2CancelTxs({
    reader: ft.fx.reader,
    sellerKey: ft.fx.keys.seller,
    sellerAddress: ft.fx.addresses.seller,
    listing: { txId: ft.listing.txId, outputIndex: 0 },
    feeRate: ft.fx.feeRate,
    fundingUtxos: ft.sellerUtxos,
    locateLockedNft: ft.fx.locateLockedNft,
  });
  assert.equal(result.kind, 'ft');
  assert.equal(result.tx.inputs.length, 4);
  for (const inputIndex of [0, 1, 2]) {
    assert.ok(result.tx.inputs[inputIndex].script.toBuffer().length > 1000);
  }
  assertValueConserved(result.tx, ft.fx.feeRate, 'ft cancel tx');
  registerPair(ft.fx, result);
  assert.equal(ft.fx.nftScriptOwnerOf().toString('hex'), hash160Of(ft.fx.addresses.seller));

  const { fx, listed } = await listedFixture();
  await assert.rejects(
    () => mv2.buildMarketV2CancelTxs({
      reader: fx.reader,
      sellerKey: fx.keys.buyer,
      sellerAddress: fx.addresses.buyer,
      listing: { txId: listed.listing.txId, outputIndex: 0 },
      feeRate: fx.feeRate,
      fundingUtxos: fx.giveSpace(fx.addresses.buyer, 2, 200_000_000),
      locateLockedNft: fx.locateLockedNft,
    }),
    /Only the listing seller can cancel/,
  );
});

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

function fxAddress(label) {
  const key = new mvc.PrivateKey(new mvc.crypto.BN(mc.mvc.crypto.Hash.sha256(Buffer.from(label))));
  return key.toAddress('livenet').toString();
}

/**
 * Lock the fixture NFT into an FT-priced (Proto-108) listing, assembled by
 * hand from the library's low-level helpers because the production builder
 * only creates SPACE listings.
 */
async function ftListedFixture() {
  const fx = createMarketV2Fixture();
  const sellerUtxos = fx.giveSpace(fx.addresses.seller, 3, 200_000_000);
  const { sellerKey, addresses, feeRate } = { sellerKey: fx.keys.seller, addresses: fx.addresses, feeRate: fx.feeRate };
  const sellerHash = Buffer.from(mvc.Address.fromString(addresses.seller).hashBuffer);
  const nftData = mv2.parseNftDataPart(fx.nftScript);
  const listingInst = SDK.createNftSellForTokenV2Instance({
    salt: Buffer.alloc(8, 11),
    feeAmount: 0n,
    feeAddr: mc.NftSellFtV2Proto.NULL_ADDRESS,
    tokenAmount: 50_000_000n,
    tokenID: Buffer.alloc(20, 0xbb),
    tokenCodeHash: Buffer.from(SDK.FT_V3_CODE_HASH, 'hex'),
    sellerAddr: Buffer.from(sellerHash),
    tokenIndex: nftData.tokenIndex,
    nftGenesis: Buffer.from(nftData.genesisHash),
    nftID: mv2.getNftID(fx.nftScript),
    nftCodeHash: Buffer.from(NFT_V3_CODE_HASH, 'hex'),
  });
  const contractHash = Buffer.from(mvc.crypto.Hash.sha256ripemd160(listingInst.lockingScript.toBuffer()));

  const fundTx = mv2.newMarketV2Tx();
  const fundInputs = [mv2.addP2pkhInput(fundTx, sellerUtxos[0])];
  mv2.addTxOutput(fundTx, listingInst.lockingScript.toBuffer(), 546);
  mv2.addTxOutput(fundTx, mv2.p2pkhScriptFromAddress(addresses.seller).toBuffer(), 0);
  mv2.finalizeTxFee({
    tx: fundTx,
    changeOutputIndex: 1,
    feeRate,
    minChange: 546,
    reapplyUnlocking: () => mv2.signP2pkhInputs(fundTx, fundInputs, sellerKey),
  });
  mv2.verifyEveryInput(fundTx, 'ft fixture funding');

  const nft = await mv2.loadNftV3UtxoState(fx.reader, fx.nftUtxo);
  const transferTx = mv2.newMarketV2Tx();
  mv2.addContractInput(transferTx, { txId: nft.txId, outputIndex: nft.outputIndex, satoshis: nft.satoshis, lockingScript: nft.lockingScript });
  const transferInputs = [mv2.addP2pkhInput(transferTx, sellerUtxos[1])];
  mv2.addTxOutput(transferTx, mv2.getNewNftScript(nft.lockingScript, contractHash), nft.satoshis);
  mv2.addTxOutput(transferTx, mv2.p2pkhScriptFromAddress(addresses.seller).toBuffer(), 0);
  mv2.finalizeTxFee({
    tx: transferTx,
    changeOutputIndex: 1,
    feeRate,
    minChange: 1,
    reapplyUnlocking: () => {
      const call = SDK.buildNftV3UnlockCall({
        tx: transferTx,
        inputIndex: 0,
        nftInst: nft.instance,
        nftTx: nft.nftTx,
        prevNftInputIndex: nft.backtrace.prevNftInputIndex,
        prevNftTx: nft.backtrace.prevNftTx,
        operation: mv2.NFT_OP_TRANSFER,
        senderPrivKey: sellerKey,
        receiverAddr: contractHash,
        nftOutputSatoshis: nft.satoshis,
        changeAddress: sellerHash,
        changeSatoshis: Number(transferTx.outputs[1].satoshis),
      });
      transferTx.inputs[0].setScript(call.unlockingScript);
      mv2.signP2pkhInputs(transferTx, transferInputs, sellerKey);
    },
  });
  mv2.verifyEveryInput(transferTx, 'ft fixture transfer');

  fx.register(fundTx);
  fx.register(transferTx);
  return { fx, sellerUtxos, listing: mv2.parseMarketV2ListingOutput(fundTx, 0, fundTx.id) };
}

// ---------------------------------------------------------------------------
// fee sizing
// ---------------------------------------------------------------------------

test('finalizeTxFee converges when the signature length depends on the change amount', () => {
  loaded();
  // Regression: the loop used to recompute the change from scratch every
  // round. A signature that is one byte longer for exactly that recomputed
  // value made it rebuild the same too-short tx forever.
  const fx = createMarketV2Fixture();
  const tx = mv2.newMarketV2Tx();
  Common.addTxInput(tx, 'ab'.repeat(32), 0, mvc.Script.buildPublicKeyHashOut(fx.addresses.seller), 100_000, false);
  mv2.addTxOutput(tx, mv2.p2pkhScriptFromAddress(fx.addresses.buyer).toBuffer(), 1000);
  mv2.addTxOutput(tx, mv2.p2pkhScriptFromAddress(fx.addresses.seller).toBuffer(), 0);
  const chunk = (bytes) => new mvc.Script().add(Buffer.alloc(bytes));
  tx.inputs[0].setScript(chunk(71));
  const baseSize = mv2.txSizeBytes(tx);
  const poisonedChange = 100_000 - 1000 - baseSize;

  let signings = 0;
  const result = mv2.finalizeTxFee({
    tx,
    changeOutputIndex: 1,
    feeRate: 1,
    reapplyUnlocking: () => {
      signings += 1;
      tx.inputs[0].setScript(chunk(Number(tx.outputs[1].satoshis) === poisonedChange ? 72 : 71));
    },
  });

  const change = Number(tx.outputs[1].satoshis);
  assert.equal(result.fee, 100_000 - 1000 - change, 'inputs = outputs + fee');
  assert.equal(result.fee, baseSize + 2);
  assert.ok(result.fee >= Math.ceil(result.size), 'the fee rate is paid');
  assert.notEqual(change, poisonedChange, 'the change moved away from the value that grows the signature');
  assert.ok(signings <= 6, `converged after ${signings} signings`);
});

test('sell with a platform fee and no minimum still sizes its fee (regression: the fee loop used never to converge)', async () => {
  loaded();
  // Reproduces deterministically with the fixture key and these amounts.
  const fx = createMarketV2Fixture();
  const sellerUtxos = fx.giveSpace(fx.addresses.seller, 3, 400_000_000);
  const result = await mv2.buildMarketV2ListTxs({
    reader: fx.reader,
    sellerKey: fx.keys.seller,
    sellerAddress: fx.addresses.seller,
    nftUtxo: fx.nftUtxo,
    priceSats: 100_000_000n,
    feeRate: fx.feeRate,
    fundingUtxos: sellerUtxos,
    expected: { codehash: NFT_V3_CODE_HASH, genesis: fx.queryGenesis, tokenIndex: '802' },
    salt: Buffer.alloc(8, 7),
    platformFee: { address: fx.addresses.buyer, bps: 250 },
  });
  assertValueConserved(result.fundingTx, fx.feeRate, 'listing funding');
  assertValueConserved(result.tx, fx.feeRate, 'NFT lock-in');
  assert.equal(result.feeSats, 2_500_000n, 'no minimum: the fee is just 2.5% of the ask');
});

// ---------------------------------------------------------------------------
// byte helpers vs the SDK's own nftProto module
// ---------------------------------------------------------------------------

test('nftProto helpers agree byte-for-byte with meta-contract dist/mcp01/market-v2/nftProto', () => {
  loaded();
  const sdkNftProto = require('meta-contract/dist/mcp01/market-v2/nftProto');
  const fx = createMarketV2Fixture();
  const script = fx.nftScript;
  const data = mv2.parseNftDataPart(script);
  assert.equal(mv2.getNftID(script).toString('hex'), Buffer.from(sdkNftProto.getNftID(script)).toString('hex'));
  assert.equal(data.genesisHash.toString('hex'), Buffer.from(sdkNftProto.getGenesisHash(script)).toString('hex'));
  assert.equal(data.sensibleID.toString('hex'), Buffer.from(sdkNftProto.getGenesisTxid(script)).toString('hex'));
  assert.equal(data.tokenIndex, sdkNftProto.getTokenIndex(script));
  assert.equal(data.nftAddress.toString('hex'), Buffer.from(sdkNftProto.getNftAddress(script)).toString('hex'));
  assert.equal(data.totalSupply, sdkNftProto.getTotalSupply(script));
  assert.equal(mv2.getNftScriptCodeHash(script).toString('hex'), Buffer.from(sdkNftProto.getScriptCodeHash(script)).toString('hex'));
  const newOwner = Buffer.alloc(20, 0xcd);
  assert.ok(mv2.getNewNftScript(script, newOwner).equals(Buffer.from(sdkNftProto.getNewNftScript(script, newOwner))));
  assert.equal(mv2.getGenesisOutputIndex(data.sensibleID), 0);
  assert.equal(mv2.getNftQueryGenesis(script), fx.queryGenesis);
  // The fixture lineage carries the real mainnet values, so the query genesis is the live one.
  assert.equal(mv2.getNftQueryGenesis(script), '6aca98fc4cff5ca8890bac9335b56960ec80ae75');
  assert.equal(mv2.NFT_OP_TRANSFER, sdkNftProto.OP_TRANSFER);
  assert.equal(mv2.NFT_OP_UNLOCK_FROM_CONTRACT, sdkNftProto.OP_UNLOCK_FROM_CONTRACT);
});

test('P1-5: list and cancel drop sub-dust P2PKH change (<546 sats) to miner fee and still pass full sCrypt verification', async () => {
  loaded();
  // 1) First measure exact stage-2 fee for sell and cancel with generous funding.
  const fxMeasure = createMarketV2Fixture();
  const generousUtxos = fxMeasure.giveSpace(fxMeasure.addresses.seller, 3, 500_000);
  const baseList = await mv2.buildMarketV2ListTxs({
    reader: fxMeasure.reader,
    sellerKey: fxMeasure.keys.seller,
    sellerAddress: fxMeasure.addresses.seller,
    nftUtxo: fxMeasure.nftUtxo,
    priceSats: 100_000n,
    feeRate: fxMeasure.feeRate,
    fundingUtxos: generousUtxos,
    expected: { codehash: NFT_V3_CODE_HASH, genesis: fxMeasure.queryGenesis, tokenIndex: '802' },
    salt: Buffer.alloc(8, 9),
  });
  const stage1Fee = mv2.sumInputSatoshis(baseList.fundingTx) - mv2.sumOutputSatoshis(baseList.fundingTx);
  const listStage2Fee = mv2.sumInputSatoshis(baseList.tx) - mv2.sumOutputSatoshis(baseList.tx);

  // Give a single UTXO whose chained change after stage-1 lands stage-2 squarely
  // inside the 1..545 sat sub-dust window (< DUST_LIMIT).
  const fxSingle = createMarketV2Fixture();
  const exactSingleAmount = 546 + stage1Fee + listStage2Fee + 250;
  const singleUtxo = fxSingle.giveSpace(fxSingle.addresses.seller, 1, exactSingleAmount);
  const listRes = await mv2.buildMarketV2ListTxs({
    reader: fxSingle.reader,
    sellerKey: fxSingle.keys.seller,
    sellerAddress: fxSingle.addresses.seller,
    nftUtxo: fxSingle.nftUtxo,
    priceSats: 100_000n,
    feeRate: fxSingle.feeRate,
    fundingUtxos: singleUtxo,
    expected: { codehash: NFT_V3_CODE_HASH, genesis: fxSingle.queryGenesis, tokenIndex: '802' },
    salt: Buffer.alloc(8, 9),
  });
  for (const out of listRes.tx.outputs) {
    assert.ok(Number(out.satoshis) >= 546, `list stage-2 must never emit a sub-dust P2PKH output (got ${out.satoshis} sats)`);
  }
  assert.equal(listRes.tx.outputs.length, 1, 'sub-dust list stage-2 change must be dropped cleanly to miner fee');
  {
    const { fee, size } = satoshisOf(listRes.tx);
    const minimum = Math.ceil(size * 1);
    assert.ok(fee >= minimum && fee < minimum + 546 + 64, `dust-dropped list stage-2 fee ${fee} should absorb only sub-dust change above ${minimum}`);
  }

  // 2) Same sub-dust change drop check for buildMarketV2CancelTxs!
  const { fx: fxCancelBase, listed: listedBase, sellerUtxos: cancelGenerous } = await listedFixture();
  const baseCancel = await mv2.buildMarketV2CancelTxs({
    reader: fxCancelBase.reader,
    sellerKey: fxCancelBase.keys.seller,
    sellerAddress: fxCancelBase.addresses.seller,
    listing: { txId: listedBase.listing.txId, outputIndex: 0 },
    feeRate: fxCancelBase.feeRate,
    fundingUtxos: cancelGenerous,
    locateLockedNft: fxCancelBase.locateLockedNft,
    expected: { codehash: NFT_V3_CODE_HASH, genesis: fxCancelBase.queryGenesis, tokenIndex: '802', priceSats: 100000n },
  });
  const cancelStage1Fee = mv2.sumInputSatoshis(baseCancel.fundingTx) - mv2.sumOutputSatoshis(baseCancel.fundingTx);
  const cancelStage2Fee = mv2.sumInputSatoshis(baseCancel.tx) - mv2.sumOutputSatoshis(baseCancel.tx);
  const { fx: fxCancelDust, listed: listedDust } = await listedFixture();
  // Stage-2 receives listing (546) + check (546) + chained change; size single UTXO so stage-2 leftover is ~250 sats (<546).
  const cancelSingleUtxo = fxCancelDust.giveSpace(
    fxCancelDust.addresses.seller,
    1,
    Math.max(546 + cancelStage1Fee + cancelStage2Fee - 546 * 2 + 250, 2000),
  );
  const cancelDustRes = await mv2.buildMarketV2CancelTxs({
    reader: fxCancelDust.reader,
    sellerKey: fxCancelDust.keys.seller,
    sellerAddress: fxCancelDust.addresses.seller,
    listing: { txId: listedDust.listing.txId, outputIndex: 0 },
    feeRate: fxCancelDust.feeRate,
    fundingUtxos: cancelSingleUtxo,
    locateLockedNft: fxCancelDust.locateLockedNft,
    expected: { codehash: NFT_V3_CODE_HASH, genesis: fxCancelDust.queryGenesis, tokenIndex: '802', priceSats: 100000n },
  });
  for (const out of cancelDustRes.tx.outputs) {
    assert.ok(Number(out.satoshis) >= 546, `cancel stage-2 must never emit a sub-dust P2PKH output (got ${out.satoshis} sats)`);
  }
  assert.equal(cancelDustRes.tx.outputs.length, 1, 'sub-dust cancel stage-2 change must be dropped cleanly to miner fee');
  {
    const { fee, size } = satoshisOf(cancelDustRes.tx);
    const minimum = Math.ceil(size * 1);
    assert.ok(fee >= minimum && fee < minimum + 546 + 64, `dust-dropped cancel stage-2 fee ${fee} should absorb only sub-dust change above ${minimum}`);
  }
});
