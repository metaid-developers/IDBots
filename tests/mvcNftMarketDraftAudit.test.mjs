// tests/mvcNftMarketDraftAudit.test.mjs — the pre-signature audit for
// metaid.market NFT market drafts (offline, byte-level only).
//
// The market service builds every transaction of a trade and asks the wallet
// to sign its own inputs. Before signing, the host re-reads the UNSIGNED
// transactions and checks them against facts it gathered itself. These tests
// feed the audit the canonical Market V2 layouts (see
// harness/mvcNftMarketDraftFixtures.mjs) and pin both halves: the genuine
// layouts pass, and every deviation that would move value or an NFT somewhere
// the owner did not approve is refused.
//
// Run: node --test tests/mvcNftMarketDraftAudit.test.mjs   (after compile:electron)
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { NFT_V3_CODE_HASH } from './harness/mvcNftMarketV2Fixture.mjs';
import {
  DUST,
  MAX_FEE,
  blindboxFtFixture,
  blindboxSpaceFixture,
  buyFixture,
  cancelFixture,
  fxAddress,
  ftBuyFixture,
  hash160Of,
  hex,
  listRequests,
  listedFixture,
  mv2,
  mvc,
  p2pkh,
  p2pkhHex,
  p2pkhRequests,
  refundFixture,
  transferCheckScript,
  unsigned,
  vaultRequests,
  withOutputScript,
} from './harness/mvcNftMarketDraftFixtures.mjs';

const require = createRequire(import.meta.url);
const { auditBlindboxDrawSignRequests, auditNftMarketSignRequests, DEFAULT_NFT_MARKET_MAX_MINER_FEE_SATS } = require('../dist-electron/main/services/mvcNftMarketDraftAudit.js');

const script = (buf) => new mvc.Script(buf);
const edit = (tx, mutate) => {
  const copy = new mvc.Transaction(unsigned(tx));
  mutate(copy);
  return copy;
};

const listExpectation = (fx, overrides = {}) => ({
  action: 'list',
  walletAddress: fx.addresses.seller,
  maxMinerFeeSats: MAX_FEE,
  nft: { codeHash: NFT_V3_CODE_HASH, genesis: fx.queryGenesis, tokenIndex: 802n },
  newListing: { kind: 'space', price: 100_000n, feeAddress: null, feeAmount: 0n, currency: null },
  ...overrides,
});

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

test('list: the one-step draft (fund tx + NFT transfer) passes and reports the listing it creates', async () => {
  const { fx, listed, sellerUtxos } = await listedFixture();
  const report = auditNftMarketSignRequests(listRequests(fx, listed, sellerUtxos), listExpectation(fx));
  assert.equal(report.transactions, 2);
  assert.equal(report.signedInputs, listed.fundingTx.inputs.length + listed.tx.inputs.length);
  assert.equal(report.listingContractHash, listed.listing.contractHash.toString('hex'));
});

test('list: a two-step draft carries the listing hash from round 1 into the transfer round', async () => {
  const { fx, listed, sellerUtxos } = await listedFixture({ singleUtxo: true });
  const round1 = auditNftMarketSignRequests(
    p2pkhRequests(listed.fundingTx, 0, sellerUtxos, fx.addresses.seller),
    listExpectation(fx),
  );
  assert.equal(round1.listingContractHash, listed.listing.contractHash.toString('hex'));

  // The transfer spends the fund tx's signed change.
  const feeUtxos = [{ txId: listed.fundingTx.id, outputIndex: 1, satoshis: Number(listed.fundingTx.outputs[1].satoshis) }];
  const transferRequests = listRequests(fx, listed, sellerUtxos, feeUtxos).filter((r) => r.txIndex === 1);
  assert.ok(transferRequests.length >= 2, 'the transfer round signs the NFT input and its fee input');

  const carried = auditNftMarketSignRequests(
    transferRequests,
    listExpectation(fx, {
      knownListingContractHash: round1.listingContractHash,
      knownListingNftID: round1.listingNftID,
      knownListingNftGenesis: round1.listingNftGenesis,
    }),
  );
  assert.equal(carried.transactions, 1);
  // Without the carried hash or NFT identity the transfer must not be signed.
  assert.throws(() => auditNftMarketSignRequests(transferRequests, listExpectation(fx)), /arrived without the listing it locks into/);
  assert.throws(
    () => auditNftMarketSignRequests(transferRequests, listExpectation(fx, { knownListingContractHash: round1.listingContractHash })),
    /arrived without the listing NFT identity it locks into/,
  );
  // Mismatched listing nftID / genesisHash must be refused (P0-B4).
  assert.throws(
    () => auditNftMarketSignRequests(transferRequests, listExpectation(fx, {
      knownListingContractHash: round1.listingContractHash,
      knownListingNftID: 'ff'.repeat(20),
      knownListingNftGenesis: round1.listingNftGenesis,
    })),
    /genesis \/ nftID does not match the listing contract/,
  );
});

test('list: the platform fee baked into the listing must match the market rule exactly', async () => {
  const platformAddress = fxAddress('idbots-market-platform');
  const { fx, listed, sellerUtxos } = await listedFixture({
    priceSats: 100_000_000n,
    platformFee: { address: platformAddress, bps: 250, minSats: 2000n },
  });
  const requests = listRequests(fx, listed, sellerUtxos);
  // 2.5% of 100 SPACE, above the 2000-sat minimum.
  assert.equal(listed.listing.feeAmount, 2_500_000n);
  const exact = auditNftMarketSignRequests(requests, listExpectation(fx, {
    newListing: { kind: 'space', price: 100_000_000n, feeAddress: platformAddress, feeAmount: 2_500_000n, currency: null },
  }));
  assert.equal(exact.transactions, 2);

  // Unverifiable address: the amount is still pinned.
  auditNftMarketSignRequests(requests, listExpectation(fx, {
    newListing: { kind: 'space', price: 100_000_000n, feeAddress: undefined, feeAmount: 2_500_000n, currency: null },
  }));
  assert.throws(
    () => auditNftMarketSignRequests(requests, listExpectation(fx, {
      newListing: { kind: 'space', price: 100_000_000n, feeAddress: platformAddress, feeAmount: 2_499_999n, currency: null },
    })),
    /bakes a platform fee of 2500000 .* expected 2499999/,
  );
  assert.throws(
    () => auditNftMarketSignRequests(requests, listExpectation(fx, {
      newListing: { kind: 'space', price: 100_000_000n, feeAddress: fxAddress('someone-else'), feeAmount: 2_500_000n, currency: null },
    })),
    /bakes a platform fee of 2500000 .* expected 2500000 to 1/,
  );
});

test("list refuses: wrong ask, another NFT, a foreign recipient, and inputs that are not the wallet's", async () => {
  const { fx, listed, sellerUtxos } = await listedFixture();
  const requests = listRequests(fx, listed, sellerUtxos);

  assert.throws(
    () => auditNftMarketSignRequests(requests, listExpectation(fx, {
      newListing: { kind: 'space', price: 99_999n, feeAddress: null, feeAmount: 0n, currency: null },
    })),
    /listing asks 100000 sats, expected 99999/,
  );
  assert.throws(
    () => auditNftMarketSignRequests(requests, listExpectation(fx, { nft: { codeHash: NFT_V3_CODE_HASH, genesis: fx.queryGenesis, tokenIndex: 803n } })),
    /listing is for another NFT/,
  );
  // The raw on-chain genesisHash names the same collection and is accepted too.
  auditNftMarketSignRequests(requests, listExpectation(fx, { nft: { codeHash: NFT_V3_CODE_HASH, genesis: fx.genesisHash.toString('hex'), tokenIndex: 802n } }));

  // The transfer sends the NFT to some other contract hash.
  const hijacked = requests.map((r) => (r.txIndex === 1
    ? { ...r, txHex: unsigned(withOutputScript(listed.tx, 0, script(mv2.getNewNftScript(fx.nftScript, Buffer.alloc(20, 9))))) }
    : r));
  assert.throws(() => auditNftMarketSignRequests(hijacked, listExpectation(fx)), /sends the NFT somewhere other than the listing contract/);

  // The fund tx pays change to a stranger.
  const robbed = requests.map((r) => (r.txIndex === 0
    ? { ...r, txHex: unsigned(withOutputScript(listed.fundingTx, 1, p2pkh(fxAddress('stranger')))) }
    : r));
  assert.throws(() => auditNftMarketSignRequests(robbed, listExpectation(fx)), /list fund tx pays output 1 to someone other than the wallet/);

  // A signing request addressed to someone else, or naming a script that is not ours.
  assert.throws(
    () => auditNftMarketSignRequests([{ ...requests[0], address: fxAddress('stranger') }], listExpectation(fx)),
    /asked to sign input 0 for another address/,
  );
  assert.throws(
    () => auditNftMarketSignRequests([{ ...requests[0], scriptHex: p2pkhHex(fxAddress('stranger')) }], listExpectation(fx)),
    /is not a P2PKH utxo of the wallet/,
  );
  assert.throws(
    () => auditNftMarketSignRequests([{ ...requests[0], sigtype: 0x43 }], listExpectation(fx)),
    /sighash type other than SIGHASH_ALL/,
  );
  // A miner fee above the ceiling.
  assert.throws(
    () => auditNftMarketSignRequests(requests, listExpectation(fx, { maxMinerFeeSats: 1n })),
    /burns up to \d+ sats as miner fee/,
  );
});

// ---------------------------------------------------------------------------
// SPACE buy
// ---------------------------------------------------------------------------

test('SPACE buy: the prep tx and the purchase tx both pass (ask to the seller, platform fee, NFT to the buyer)', async () => {
  const { fx, listing, prepRequests, purchaseRequests, result } = await buyFixture({ platformFee: true });
  const expectation = {
    action: 'buy', walletAddress: fx.addresses.buyer, maxMinerFeeSats: MAX_FEE,
    listing, listingOutpoint: { txid: listing.txId, vout: 0 },
  };
  assert.equal(auditNftMarketSignRequests(prepRequests, expectation).transactions, 1);
  assert.equal(Number(result.tx.outputs[5].satoshis), 2_500_000, 'the fixture purchase pays the 2.5% platform fee');
  assert.equal(auditNftMarketSignRequests(purchaseRequests, expectation).signedInputs, purchaseRequests.length);
});

test('SPACE buy refuses: overpaying the seller, the fee to a wrong address, the NFT elsewhere, another listing, a leaky prep', async () => {
  const { fx, listing, prepRequests, purchaseRequests, result } = await buyFixture({ platformFee: true });
  const expectation = {
    action: 'buy', walletAddress: fx.addresses.buyer, maxMinerFeeSats: MAX_FEE,
    listing, listingOutpoint: { txid: listing.txId, vout: 0 },
  };
  const buyTx = result.tx;
  const withBuyTx = (tx) => purchaseRequests.map((r) => ({ ...r, txHex: unsigned(tx) }));

  // Ask output raised by one sat.
  const overpaid = edit(buyTx, (tx) => { tx.outputs[4].satoshis = Number(tx.outputs[4].satoshis) + 1; });
  assert.throws(() => auditNftMarketSignRequests(withBuyTx(overpaid), expectation), /neither the seller nor the platform/);
  // Platform fee redirected.
  assert.throws(
    () => auditNftMarketSignRequests(withBuyTx(withOutputScript(buyTx, 5, p2pkh(fxAddress('stranger')))), expectation),
    /neither the seller nor the platform/,
  );
  // NFT delivered to someone else.
  assert.throws(
    () => auditNftMarketSignRequests(withBuyTx(withOutputScript(buyTx, 0, script(mv2.getNewNftScript(fx.nftScript, hash160Of(fxAddress('stranger')))))), expectation),
    /sends the NFT somewhere other than the buyer/,
  );
  // Expectations tied to another listing outpoint.
  assert.throws(
    () => auditNftMarketSignRequests(purchaseRequests, { ...expectation, listingOutpoint: { txid: '11'.repeat(32), vout: 0 } }),
    /buy tx does not spend the listing|neither the prep, the purchase nor the settle/,
  );
  // A prep tx that sneaks in a payment.
  const leakyPrep = edit(result.fundingTx, (tx) => tx.outputs[1].setScript(p2pkh(fxAddress('stranger'))));
  assert.throws(
    () => auditNftMarketSignRequests(prepRequests.map((r) => ({ ...r, txHex: unsigned(leakyPrep) })), expectation),
    /buy prep tx pays output 1 to someone other than the wallet/,
  );
});

// ---------------------------------------------------------------------------
// cancel
// ---------------------------------------------------------------------------

test('cancel: the prep tx and the cancellation pass; only the seller, and the NFT must come back', async () => {
  const { fx, listing, prepRequests, cancelRequests } = await cancelFixture();
  const expectation = {
    action: 'cancel', walletAddress: fx.addresses.seller, maxMinerFeeSats: MAX_FEE,
    listing, listingOutpoint: { txid: listing.txId, vout: 0 },
  };
  auditNftMarketSignRequests(prepRequests, expectation);
  assert.equal(auditNftMarketSignRequests(cancelRequests, expectation).signedInputs, 2);

  // Only the seller may cancel: the listing's seller is checked before any input is looked at.
  assert.throws(
    () => auditNftMarketSignRequests(cancelRequests, { ...expectation, walletAddress: fx.addresses.buyer }),
    /only the seller can cancel a listing/,
  );
  // The signed contract input is not the listing.
  assert.throws(
    () => auditNftMarketSignRequests(cancelRequests.map((r, i) => (i === 0 ? { ...r, scriptHex: hex(mv2.getNewNftScript(fx.nftScript, Buffer.alloc(20, 1))) } : r)), expectation),
    /is not the listing being cancelled/,
  );
  // The "cancellation" sends the NFT somewhere else.
  const hijacked = new mvc.Transaction(cancelRequests[0].txHex);
  hijacked.outputs[0].setScript(script(mv2.getNewNftScript(fx.nftScript, hash160Of(fxAddress('stranger')))));
  assert.throws(
    () => auditNftMarketSignRequests(cancelRequests.map((r) => ({ ...r, txHex: hijacked.uncheckedSerialize() })), expectation),
    /cancel tx must return exactly the listed NFT to the seller/,
  );
});

// ---------------------------------------------------------------------------
// FT buy (escrow) and refund
// ---------------------------------------------------------------------------

test('FT buy: prep creates the escrow, the deposit escrows ask + fee, the settle pays seller and platform', async () => {
  const m = await ftBuyFixture();
  const expectation = {
    action: 'buy', walletAddress: m.buyer, maxMinerFeeSats: MAX_FEE,
    listing: m.listing, listingOutpoint: { txid: m.listing.txId, vout: 0 },
  };

  const prepReport = auditNftMarketSignRequests(m.prepRequests(), expectation);
  assert.equal(prepReport.escrowHash, hex(m.escrowHash), 'the escrow hash is reported for the deposit round');

  const depositRequests = m.depositRequests();
  assert.throws(() => auditNftMarketSignRequests(depositRequests, expectation), /arrived without the escrow its prep tx created/);
  auditNftMarketSignRequests(depositRequests, { ...expectation, knownEscrowHash: hex(m.escrowHash) });
  // One FT unit too much into the escrow.
  const greedy = edit(m.deposit, (tx) => tx.outputs[0].setScript(script(m.tokenScript(m.escrowHash, 1001n))));
  assert.throws(
    () => auditNftMarketSignRequests(m.replace(depositRequests, unsigned(greedy)), { ...expectation, knownEscrowHash: hex(m.escrowHash) }),
    /somewhere other than the escrow contract or the buyer/,
  );
  // The FT change is short.
  const shortChange = edit(m.deposit, (tx) => tx.outputs[1].setScript(script(m.tokenScript(hash160Of(m.buyer), 199n))));
  assert.throws(
    () => auditNftMarketSignRequests(m.replace(depositRequests, unsigned(shortChange)), { ...expectation, knownEscrowHash: hex(m.escrowHash) }),
    /does not return the FT change/,
  );
  // The escrow pays the platform fee to someone else.
  const roguePrep = edit(m.prep, (tx) => tx.outputs[1].setScript(script(m.escrowPayingFeeTo(hash160Of(fxAddress('stranger'))))));
  assert.throws(
    () => auditNftMarketSignRequests(m.replace(m.prepRequests(), unsigned(roguePrep)), expectation),
    /escrow does not match the listing's seller \/ platform fee \/ currency/,
  );

  const settleRequests = m.settleRequests();
  auditNftMarketSignRequests(settleRequests, expectation);
  const overpay = edit(m.settle, (tx) => tx.outputs[7].setScript(script(m.tokenScript(hash160Of(m.seller), 801n))));
  assert.throws(
    () => auditNftMarketSignRequests(m.replace(settleRequests, unsigned(overpay)), expectation),
    /settle tx sends FT somewhere other than the seller or the platform/,
  );
  const nftElsewhere = edit(m.settle, (tx) => tx.outputs[0].setScript(script(mv2.getNewNftScript(m.fx.nftScript, hash160Of(fxAddress('stranger'))))));
  assert.throws(
    () => auditNftMarketSignRequests(m.replace(settleRequests, unsigned(nftElsewhere)), expectation),
    /settle tx sends the NFT somewhere other than the buyer/,
  );
  assert.throws(
    () => auditNftMarketSignRequests(settleRequests, { ...expectation, maxMinerFeeSats: 59_999n }),
    /settle tx burns up to 62730 sats as miner fee, above the 59999 ceiling/,
  );
});

test('refund: the escrow deposit comes back as one FT output to the depositor', async () => {
  const m = await refundFixture();
  const expectation = {
    action: 'refund', walletAddress: m.buyer, maxMinerFeeSats: MAX_FEE,
    deposit: {
      contractTxid: m.deposit.contractTxid, contractVout: m.deposit.contractVout, tokenTxid: m.deposit.tokenTxid, tokenVout: m.deposit.tokenVout,
      currency: { codeHash: m.currency.codeHash, tokenId: m.currency.tokenId }, amount: 1000n,
    },
  };
  auditNftMarketSignRequests(m.prepRequests(), expectation);
  const refundRequests = m.refundRequests();
  auditNftMarketSignRequests(refundRequests, expectation);

  const skimmed = edit(m.refund, (tx) => tx.outputs[0].setScript(script(m.tokenScript(hash160Of(m.buyer), 999n))));
  assert.throws(() => auditNftMarketSignRequests(m.replace(refundRequests, unsigned(skimmed)), expectation), /returns 999 FT units, expected 1000/);
  const toStranger = edit(m.refund, (tx) => tx.outputs[0].setScript(script(m.tokenScript(hash160Of(fxAddress('stranger')), 1000n))));
  assert.throws(() => auditNftMarketSignRequests(m.replace(refundRequests, unsigned(toStranger)), expectation), /sends the FT to someone other than the depositor/);
  // Without the escrow signature the tx is neither a prep nor a refund.
  assert.throws(
    () => auditNftMarketSignRequests(refundRequests.map((r, i) => (i === 0 ? { ...r, inputIndex: 2, kind: 'p2pkh', scriptHex: p2pkhHex(m.buyer) } : r)), expectation),
    /neither the prep nor the refund/,
  );
  // The escrow being unlocked is not the deposit's contract outpoint.
  assert.throws(
    () => auditNftMarketSignRequests(refundRequests.map((r, i) => (i === 0 ? { ...r, inputIndex: 1 } : r)), expectation),
    /is not the wallet's own deposit escrow/,
  );
});

test('the audit fails closed on malformed input', () => {
  assert.throws(() => auditNftMarketSignRequests([], { action: 'buy', walletAddress: fxAddress('x'), maxMinerFeeSats: MAX_FEE }), /carries no sign requests/);
  assert.throws(
    () => auditNftMarketSignRequests([{ txIndex: 0, inputIndex: 0, txHex: 'zz', scriptHex: '', satoshis: 1 }], { action: 'list', walletAddress: fxAddress('x'), maxMinerFeeSats: MAX_FEE }),
    /is not a transaction/,
  );
  assert.equal(DEFAULT_NFT_MARKET_MAX_MINER_FEE_SATS, 2_000_000n);
  assert.equal(DUST, 546);
});

// ---------------------------------------------------------------------------
// blind box draws
// ---------------------------------------------------------------------------

const withAmount = (tx, outputIndex, satoshis) => edit(tx, (copy) => {
  copy.outputs[outputIndex].satoshis = satoshis;
});
const requestsOf = (tx, source) => source.map((r) => ({ ...r, txHex: unsigned(tx) }));

test('blind box SPACE draw: the creator and the platform are paid exactly once and everything else is own change', () => {
  const m = blindboxSpaceFixture();
  const exp = {
    walletAddress: m.buyer, maxMinerFeeSats: MAX_FEE, currencyKind: 'space',
    creatorAddress: m.creator, creatorAmount: m.creatorAmount, feeAddress: m.platform, feeAmount: m.feeAmount,
  };
  assert.deepEqual(auditBlindboxDrawSignRequests(m.draft().signRequests, exp), { transactions: 1, signedInputs: 1 });

  // One sat over the approved split is refused.
  assert.throws(
    () => auditBlindboxDrawSignRequests(requestsOf(withAmount(m.pay, 0, Number(m.creatorAmount) + 1), m.draft().signRequests), exp),
    /must pay the creator exactly 950000 sats once \(found 950001 at output 0\)/,
  );
  assert.throws(
    () => auditBlindboxDrawSignRequests(requestsOf(withOutputScript(m.pay, 1, p2pkh(fxAddress('stranger'))), m.draft().signRequests), exp),
    /must pay the platform exactly 50000 sats once/,
  );
  const strangerPaid = edit(m.pay, (c) => {
    c.to(fxAddress('stranger'), 1000);
  });
  assert.throws(() => auditBlindboxDrawSignRequests(requestsOf(strangerPaid, m.draft().signRequests), exp), /pays output 3 to someone other than the wallet/);

  // The miner fee stays under the ceiling.
  const tighter = { ...exp, maxMinerFeeSats: 500_000n };
  auditBlindboxDrawSignRequests(m.draft().signRequests, tighter);
  // Dropping the change output turns the whole remainder into the miner fee.
  assert.throws(
    () => auditBlindboxDrawSignRequests(requestsOf(edit(m.pay, (c) => c.outputs.pop()), m.draft().signRequests), tighter),
    /burns up to 2000000 sats as miner fee, above the 500000 ceiling/,
  );
  assert.throws(
    () => auditBlindboxDrawSignRequests(requestsOf(withAmount(m.pay, 2, 1_399_000), m.draft().signRequests), tighter),
    /burns up to 601000 sats as miner fee, above the 500000 ceiling/,
  );

  // A fee nobody approved, a fee with no address, a platform other than the market's.
  assert.throws(() => auditBlindboxDrawSignRequests(m.draft().signRequests, { ...exp, feeAmount: 0n, feeAddress: null }), /pays output 1 to someone other than the wallet/);
  assert.throws(() => auditBlindboxDrawSignRequests(m.draft().signRequests, { ...exp, feeAddress: null }), /carries a platform fee but its address is unknown/);
  assert.throws(() => auditBlindboxDrawSignRequests(m.draft().signRequests, { ...exp, feeAddress: fxAddress('another-platform') }), /must pay the platform exactly 50000 sats once/);
  assert.throws(() => auditBlindboxDrawSignRequests(m.draft().signRequests, { ...exp, creatorAmount: 0n }), /must pay the creator$/);

  // Only the wallet's own inputs, always SIGHASH_ALL.
  // A P2PKH utxo offered as an FT input is refused by the ownership check before the shape check.
  assert.throws(() => auditBlindboxDrawSignRequests(m.draft().signRequests.map((r) => ({ ...r, kind: 'token_transfer' })), exp), /input 0 is not an FT held by the wallet/);
  assert.throws(() => auditBlindboxDrawSignRequests(m.draft().signRequests.map((r) => ({ ...r, address: fxAddress('stranger') })), exp), /asked to sign input 0 for another address/);
  assert.throws(() => auditBlindboxDrawSignRequests(m.draft().signRequests.map((r) => ({ ...r, sighashType: 1 })), exp), /sighash type other than SIGHASH_ALL/);

  assert.throws(() => auditBlindboxDrawSignRequests([], exp), /the draw draft carries no sign requests/);
  assert.throws(() => auditBlindboxDrawSignRequests([...m.draft().signRequests, { ...m.draft().signRequests[0], txIndex: 1 }], exp), /round carries 2 transactions; expected 1/);
});

test('blind box FT draw: round 1 pins the approved split in the transfer check, round 2 pays exactly that split', async () => {
  const m = await blindboxFtFixture();
  const exp = {
    walletAddress: m.buyer, maxMinerFeeSats: MAX_FEE, currencyKind: 'ft',
    token: { codeHash: m.currency.codeHash, tokenId: m.currency.tokenId },
    creatorAddress: m.creator, creatorAmount: m.creatorAmount, feeAddress: m.platform, feeAmount: m.feeAmount,
  };
  const round1 = auditBlindboxDrawSignRequests(m.draft().signRequests, exp);
  assert.deepEqual(round1.checkOutpoint, { txid: m.prep.id, vout: 0 }, 'the prep hands the transfer round the outpoint of its check');
  assert.equal(round1.signedInputs, 1);
  const carried = { ...exp, knownCheckOutpoint: round1.checkOutpoint };
  const transfer = m.awaitingTransfer().signRequests;
  assert.deepEqual(auditBlindboxDrawSignRequests(transfer, carried), { transactions: 1, signedInputs: 3 });
  assert.throws(() => auditBlindboxDrawSignRequests(transfer, exp), /FT transfer round arrived without the transfer check its prep created/);

  // Round 1: a check that moves the split, names another token, or pays a third party.
  const check = (fields) => new mvc.Script(transferCheckScript({
    amounts: [m.creatorAmount, m.feeAmount, m.ftChange],
    receivers: [m.creator, m.platform, m.buyer],
    tokenCodeHash: m.currency.codeHash,
    tokenId: m.currency.tokenId,
    ...fields,
  }));
  const crooked = withOutputScript(m.prep, 0, check({ amounts: [m.creatorAmount - 1n, m.feeAmount + 1n, m.ftChange] }));
  assert.throws(() => auditBlindboxDrawSignRequests(vaultRequests(crooked, m.buyerUtxos, m.buyer), exp), /transfer check pays output 0 to someone other than the approved creator \/ platform split/);
  const otherToken = withOutputScript(m.prep, 0, check({ tokenId: '11'.repeat(20) }));
  assert.throws(() => auditBlindboxDrawSignRequests(vaultRequests(otherToken, m.buyerUtxos, m.buyer), exp), /transfer check is for another FT/);
  const thirdParty = withOutputScript(m.prep, 0, check({ receivers: [m.creator, m.platform, fxAddress('stranger')] }));
  assert.throws(() => auditBlindboxDrawSignRequests(vaultRequests(thirdParty, m.buyerUtxos, m.buyer), exp), /transfer check pays a third party that is not the wallet/);
  assert.throws(() => auditBlindboxDrawSignRequests(vaultRequests(withAmount(m.prep, 0, 1000), m.buyerUtxos, m.buyer), exp), /FT prep must create exactly one 546-sat transfer check/);
  assert.throws(() => auditBlindboxDrawSignRequests(vaultRequests(withOutputScript(m.prep, 1, p2pkh(fxAddress('stranger'))), m.buyerUtxos, m.buyer), exp), /pays output 1 to someone other than the wallet/);
  assert.throws(
    () => auditBlindboxDrawSignRequests(vaultRequests(withOutputScript(m.prep, 0, new mvc.Script(m.tokenInA)), m.buyerUtxos, m.buyer), exp),
    /FT prep must create exactly one 546-sat transfer check/,
  );

  // Round 2: FT to anyone else, a leaky change, a doubled creator, another contract.
  const skimmed = withOutputScript(m.pay, 2, new mvc.Script(m.tokenScript(hash160Of(fxAddress('stranger')), m.ftChange)));
  assert.throws(() => auditBlindboxDrawSignRequests(requestsOf(skimmed, transfer), carried), /pays FT to someone other than the creator, the platform and the wallet/);
  const leaky = withOutputScript(m.pay, 2, new mvc.Script(m.tokenScript(hash160Of(m.buyer), m.ftChange - 100n)));
  assert.throws(() => auditBlindboxDrawSignRequests(requestsOf(leaky, transfer), carried), /signs 13000 units in but pays 12900 out/);
  const doubled = withOutputScript(m.pay, 0, new mvc.Script(m.tokenScript(hash160Of(m.creator), m.creatorAmount * 2n)));
  assert.throws(() => auditBlindboxDrawSignRequests(requestsOf(doubled, transfer), carried), /must pay the creator exactly 9500 units once/);
  const noFee = edit(m.pay, (c) => {
    c.outputs.splice(1, 1);
  });
  assert.throws(() => auditBlindboxDrawSignRequests(requestsOf(noFee, transfer), carried), /must pay the creator and the platform once/);
  assert.throws(
    () => auditBlindboxDrawSignRequests(transfer, { ...carried, knownCheckOutpoint: { txid: 'ff'.repeat(32), vout: 0 } }),
    /does not spend the transfer check its prep created/,
  );
  assert.throws(
    () => auditBlindboxDrawSignRequests([...transfer, { ...transfer[2], inputIndex: 2, scriptHex: hex(m.check), kind: 'token_transfer' }], carried),
    /refused to sign: .*input 2 is not an FT held by the wallet/,
  );
  assert.throws(
    () => auditBlindboxDrawSignRequests(transfer.map((r, index) => (index === 0 ? { ...r, scriptHex: hex(m.tokenScript(hash160Of(fxAddress('stranger')), 6000n)) } : r)), carried),
    /refused to sign: .*input 0 is not an FT held by the wallet/,
  );

  // P0-B2: strict phase enforcement prevents replaying prep in round 2 or transfer in round 1.
  assert.throws(
    () => auditBlindboxDrawSignRequests(m.draft().signRequests, { ...carried, expectedPhase: 'transfer' }),
    /expected the FT transfer tx in round 2, got a prep tx instead/,
  );
  assert.throws(
    () => auditBlindboxDrawSignRequests(transfer, { ...carried, expectedPhase: 'prep' }),
    /expected the FT prep tx in round 1, got an FT transfer tx instead/,
  );
  // P0-B5a: forged OP_TRUE + OP_RETURN transfer-check script is refused because codeHash is not FT v3.
  const dataOffset = m.check.lastIndexOf(Buffer.from([0x6a, 0x4c]));
  const forgedCheck = Buffer.concat([Buffer.from([0x51]), m.check.subarray(dataOffset)]);
  const forgedPrep = withOutputScript(m.prep, 0, new mvc.Script(forgedCheck));
  assert.throws(
    () => auditBlindboxDrawSignRequests(vaultRequests(forgedPrep, m.buyerUtxos, m.buyer), exp),
    /FT prep must create exactly one 546-sat transfer check/,
  );
});

test('P0-B5: prep refuses arbitrary non-whitelisted scripts, repeated phases, and cumulative miner-fee overflow', async () => {
  const { fx, listing, prepRequests, purchaseRequests, result } = await buyFixture({ platformFee: true });
  const expectation = {
    action: 'buy', walletAddress: fx.addresses.buyer, maxMinerFeeSats: MAX_FEE,
    listing, listingOutpoint: { txid: listing.txId, vout: 0 },
  };
  // Replace the official NftUnlockCheckV3 output with an arbitrary OP_TRUE script (546 sats).
  const opTruePrep = withOutputScript(result.fundingTx, 0, new mvc.Script(Buffer.from([0x51])));
  assert.throws(
    () => auditNftMarketSignRequests(prepRequests.map((r) => ({ ...r, txHex: unsigned(opTruePrep) })), expectation),
    /unexpected unknown output|neither the prep, the purchase nor the settle/,
  );
  // Replace with P2SH script (OP_HASH160 <20 bytes> OP_EQUAL).
  const p2shBuf = Buffer.concat([Buffer.from([0xa9, 0x14]), Buffer.alloc(20, 0xaa), Buffer.from([0x87])]);
  const p2shPrep = withOutputScript(result.fundingTx, 0, new mvc.Script(p2shBuf));
  assert.throws(
    () => auditNftMarketSignRequests(prepRequests.map((r) => ({ ...r, txHex: unsigned(p2shPrep) })), expectation),
    /unexpected unknown output|neither the prep, the purchase nor the settle/,
  );

  // Repeated phase across rounds is refused.
  const prepReport = auditNftMarketSignRequests(prepRequests, expectation);
  assert.deepEqual(prepReport.phases, ['prep']);
  assert.throws(
    () => auditNftMarketSignRequests(prepRequests, { ...expectation, seenPhases: new Set(prepReport.phases) }),
    /buy draft repeats phase "prep"/,
  );
  // Out-of-order prep after space_buy is refused.
  assert.throws(
    () => auditNftMarketSignRequests(prepRequests, { ...expectation, seenPhases: new Set(['space_buy']) }),
    /out-of-order prep phase/,
  );
  // Cumulative miner fee across rounds cannot exceed maxMinerFeeSats.
  assert.throws(
    () => auditNftMarketSignRequests(purchaseRequests, {
      ...expectation,
      seenPhases: new Set(['prep']),
      priorMinerFeeSats: MAX_FEE - 1n,
    }),
    /burns up to \d+ sats cumulatively as miner fee/,
  );
});

test('P1-8: FT prep rejects empty/tampered escrow nftOutpoint or expectedHashOutputs and settle enforces carried escrow bindings', async () => {
  const m = await ftBuyFixture();
  const baseExp = {
    action: 'buy',
    walletAddress: m.buyer,
    maxMinerFeeSats: MAX_FEE,
    listing: m.listing,
    listingOutpoint: { txid: m.listing.txId, vout: 0 },
  };

  // 1) Valid prep reports escrowNftOutpoint and escrowExpectedHashOutputs, and settle validates both.
  const prepReport = auditNftMarketSignRequests(m.prepRequests(), {
    ...baseExp,
    expectedNftOutpoint: { txid: m.fx.nftUtxo.txId, vout: 0 },
    expectedEscrowHashOutputs: m.expectedHashOutputsHex,
  });
  assert.equal(prepReport.escrowNftOutpoint, m.nftOutpointHex);
  assert.equal(prepReport.escrowExpectedHashOutputs, m.expectedHashOutputsHex);

  auditNftMarketSignRequests(m.settleRequests(), {
    ...baseExp,
    seenPhases: new Set(['prep', 'ft_deposit']),
    knownEscrowNftOutpoint: prepReport.escrowNftOutpoint,
    knownEscrowExpectedHashOutputs: prepReport.escrowExpectedHashOutputs,
  });

  // 2) Prep with all-zero nftOutpoint or expectedHashOutputs is refused.
  const zeroNftPrep = withOutputScript(m.prep, 1, new mvc.Script(m.escrowWith({ nftOutpoint: Buffer.alloc(36, 0) })));
  assert.throws(
    () => auditNftMarketSignRequests(m.replace(m.prepRequests(), unsigned(zeroNftPrep)), baseExp),
    /empty or invalid nftOutpoint/,
  );
  const zeroHashPrep = withOutputScript(m.prep, 1, new mvc.Script(m.escrowWith({ expectedHashOutputs: Buffer.alloc(32, 0) })));
  assert.throws(
    () => auditNftMarketSignRequests(m.replace(m.prepRequests(), unsigned(zeroHashPrep)), baseExp),
    /empty or invalid expectedHashOutputs/,
  );

  // 3) Prep whose nftOutpoint or expectedHashOutputs diverges from expected is refused.
  const wrongNftPrep = withOutputScript(m.prep, 1, new mvc.Script(m.escrowWith({ nftOutpoint: Buffer.alloc(36, 0xaa) })));
  assert.throws(
    () => auditNftMarketSignRequests(m.replace(m.prepRequests(), unsigned(wrongNftPrep)), {
      ...baseExp,
      expectedNftOutpoint: { txid: m.fx.nftUtxo.txId, vout: 0 },
    }),
    /escrow nftOutpoint does not match the locked NFT/,
  );
  const wrongHashPrep = withOutputScript(m.prep, 1, new mvc.Script(m.escrowWith({ expectedHashOutputs: Buffer.alloc(32, 0xbb) })));
  assert.throws(
    () => auditNftMarketSignRequests(m.replace(m.prepRequests(), unsigned(wrongHashPrep)), {
      ...baseExp,
      expectedEscrowHashOutputs: m.expectedHashOutputsHex,
    }),
    /escrow expectedHashOutputs does not match/,
  );

  // 4) Settle whose outputs hash diverges from the prep escrow expectedHashOutputs is refused.
  assert.throws(
    () => auditNftMarketSignRequests(m.settleRequests(), {
      ...baseExp,
      seenPhases: new Set(['prep', 'ft_deposit']),
      knownEscrowNftOutpoint: prepReport.escrowNftOutpoint,
      knownEscrowExpectedHashOutputs: 'ff'.repeat(32),
    }),
    /settle tx outputs hash does not match the escrow expectedHashOutputs/,
  );
});

test('P2-4: blind box audit accepts official/self-issued boxes where creatorAddress === feeAddress (split or merged)', async () => {
  // 1) SPACE draw: two split outputs to the same creator===platform address.
  const spaceFx = blindboxSpaceFixture();
  const sharedAddr = spaceFx.platform;
  const splitTx = withOutputScript(spaceFx.pay, 0, p2pkh(sharedAddr));
  const sharedSpaceExp = {
    walletAddress: spaceFx.buyer,
    maxMinerFeeSats: MAX_FEE,
    currencyKind: 'space',
    creatorAddress: sharedAddr,
    creatorAmount: spaceFx.creatorAmount,
    feeAddress: sharedAddr,
    feeAmount: spaceFx.feeAmount,
  };
  assert.deepEqual(
    auditBlindboxDrawSignRequests(requestsOf(splitTx, spaceFx.draft().signRequests), sharedSpaceExp),
    { transactions: 1, signedInputs: 1 },
  );

  // 2) SPACE draw: single merged output of creatorAmount + feeAmount to creator===platform.
  const mergedTx = edit(spaceFx.pay, (tx) => {
    tx.outputs[0].setScript(p2pkh(sharedAddr));
    tx.outputs[0].satoshis = Number(spaceFx.creatorAmount + spaceFx.feeAmount);
    tx.outputs.splice(1, 1);
  });
  assert.deepEqual(
    auditBlindboxDrawSignRequests(requestsOf(mergedTx, spaceFx.draft().signRequests), sharedSpaceExp),
    { transactions: 1, signedInputs: 1 },
  );
  // Overpaying the merged output by 1 sat must still be rejected.
  const overpaidMerged = withAmount(mergedTx, 0, Number(spaceFx.creatorAmount + spaceFx.feeAmount) + 1);
  assert.throws(
    () => auditBlindboxDrawSignRequests(requestsOf(overpaidMerged, spaceFx.draft().signRequests), sharedSpaceExp),
    /must pay the creator\+platform address exactly 1000000 sats/,
  );

  // 3) FT draw: Round 1 + Round 2 both accept creatorAddress === feeAddress (split AND merged).
  const ftFx = await blindboxFtFixture();
  const ftSharedAddr = ftFx.platform;
  const ftSharedHash = hash160Of(ftSharedAddr);
  const sharedFtExp = {
    walletAddress: ftFx.buyer,
    maxMinerFeeSats: MAX_FEE,
    currencyKind: 'ft',
    token: { codeHash: ftFx.currency.codeHash, tokenId: ftFx.currency.tokenId },
    creatorAddress: ftSharedAddr,
    creatorAmount: ftFx.creatorAmount,
    feeAddress: ftSharedAddr,
    feeAmount: ftFx.feeAmount,
  };
  const splitPrep = withOutputScript(ftFx.prep, 0, new mvc.Script(transferCheckScript({
    amounts: [ftFx.creatorAmount, ftFx.feeAmount, ftFx.ftChange],
    receivers: [ftSharedAddr, ftSharedAddr, ftFx.buyer],
    tokenCodeHash: ftFx.currency.codeHash,
    tokenId: ftFx.currency.tokenId,
  })));
  const r1Split = auditBlindboxDrawSignRequests(vaultRequests(splitPrep, ftFx.buyerUtxos, ftFx.buyer), sharedFtExp);
  const checkInputIndex = ftFx.pay.inputs.findIndex((inp) => inp.prevTxId.toString('hex') === ftFx.prep.id);
  assert.ok(checkInputIndex >= 0, 'fixture pay tx must spend prep transfer check');
  const splitTransferTx = edit(ftFx.pay, (tx) => {
    tx.inputs[checkInputIndex].prevTxId = Buffer.from(splitPrep.id, 'hex');
    tx.outputs[0].setScript(new mvc.Script(ftFx.tokenScript(ftSharedHash, ftFx.creatorAmount)));
    tx.outputs[1].setScript(new mvc.Script(ftFx.tokenScript(ftSharedHash, ftFx.feeAmount)));
  });
  auditBlindboxDrawSignRequests(requestsOf(splitTransferTx, ftFx.awaitingTransfer().signRequests), {
    ...sharedFtExp,
    knownCheckOutpoint: r1Split.checkOutpoint,
  });

  // Merged FT output (creatorAmount + feeAmount in 1 FT output).
  const mergedPrep = withOutputScript(ftFx.prep, 0, new mvc.Script(transferCheckScript({
    amounts: [ftFx.creatorAmount + ftFx.feeAmount, ftFx.ftChange],
    receivers: [ftSharedAddr, ftFx.buyer],
    tokenCodeHash: ftFx.currency.codeHash,
    tokenId: ftFx.currency.tokenId,
  })));
  const r1Merged = auditBlindboxDrawSignRequests(vaultRequests(mergedPrep, ftFx.buyerUtxos, ftFx.buyer), sharedFtExp);
  const mergedTransferTx = edit(ftFx.pay, (tx) => {
    tx.inputs[checkInputIndex].prevTxId = Buffer.from(mergedPrep.id, 'hex');
    tx.outputs[0].setScript(new mvc.Script(ftFx.tokenScript(ftSharedHash, ftFx.creatorAmount + ftFx.feeAmount)));
    tx.outputs.splice(1, 1);
  });
  auditBlindboxDrawSignRequests(requestsOf(mergedTransferTx, ftFx.awaitingTransfer().signRequests), {
    ...sharedFtExp,
    knownCheckOutpoint: r1Merged.checkOutpoint,
  });
});
