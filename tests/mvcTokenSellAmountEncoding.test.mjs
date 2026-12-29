// tests/mvcTokenSellAmountEncoding.test.mjs — FT token amounts handed to
// meta-contract's MCP02 protos (offline, byte-level only).
//
// meta-contract 0.4.20 encodes proto token amounts through
// TokenUtil.getUInt64BufFromBN, which range-checks the amount with
// isNeg()/gt(MAX_UINT64) before encoding it. The TokenSell assemblies used to
// hand the protos a bare { toBuffer } stand-in, so every FT checker / token
// script build threw `amount.isNeg is not a function` as soon as the
// dependency was bumped (the MCP02 FT v3 lifecycle test went red on it).
// These tests pin both halves of the contract: the encoded bytes are the same
// uint64-LE they always were, and an out-of-range amount is rejected by the
// SDK's own check instead of being truncated.
//
// Zero network: the FT v3 token is issued offline with stubbed chain fetchers.
// Zero keys: the dry-run signer is deterministically derived in-process and
// never persisted or echoed.
//
// Run: node --test tests/mvcTokenSellAmountEncoding.test.mjs   (after compile:electron)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const assembly = require('../dist-electron/main/libs/mvcTokenSellAssembly.js');
const { BN, mvc } = require('meta-contract');
const TokenUtil = require('meta-contract/dist/common/tokenUtil');
const ftProto = require('meta-contract/dist/mcp02/contract-proto/token.proto.js');

const le64 = (v) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};

const AMOUNTS = [0n, 1n, 546n, 500_000_000n, 2n ** 32n, 2n ** 63n, 2n ** 64n - 1n];
const OUT_OF_RANGE = [-1n, -(2n ** 64n), 2n ** 64n];

let fixturePromise = null;

/** A mainnet-valid MCP02 FT v3 token, issued offline; `receiverH160Buf` is a fresh holder. */
const fixture = () => {
  fixturePromise ??= (async () => {
    const { buildMvcFtIssueRawTxLocally } = require('../dist-electron/main/libs/buildMvcFtIssueRawTxWorker.js');
    const issuer = assembly.makeDryTokenSellKeypair('ft-v3-amount-issuer');
    const fundingTx = new mvc.Transaction();
    fundingTx.version = 10;
    fundingTx.from({
      txId: '31'.repeat(32),
      outputIndex: 0,
      script: mvc.Script.buildPublicKeyHashOut(mvc.Address.fromString(issuer.address, 'livenet')).toHex(),
      satoshis: 300_000,
    });
    fundingTx.to(issuer.address, 250_000);
    const fundingTxHex = fundingTx.uncheckedSerialize();
    const issued = await buildMvcFtIssueRawTxLocally(
      {
        senderWif: issuer.privKey.toWIF(),
        senderAddress: issuer.address,
        tokenName: 'FT V3 Amount Token',
        tokenSymbol: 'FTA',
        decimals: 8,
        initialSupplyBase: '1000000000',
        allowIncreaseMints: false,
        version: 3,
        feeRate: 1,
      },
      {
        fetchFundingUtxos: async () => [{ txId: fundingTx.id, outputIndex: 0, satoshis: 250_000, height: 100 }],
        fetchRawTxHex: async (txId) => {
          if (txId.toLowerCase() === fundingTx.id.toLowerCase()) return fundingTxHex;
          throw new Error(`Unexpected raw tx fetch: ${txId}`);
        },
      },
    );
    const mintTx = new mvc.Transaction(issued.mintTxHex);
    const tokenScriptBuf = mintTx.outputs[issued.tokenOutputIndex].script.toBuffer();
    const tokenCodeHashHex = assembly.getTokenCodeHashHex(tokenScriptBuf);
    assert.equal(tokenCodeHashHex, assembly.MAINNET_TOKEN_V3_CODE_HASH);
    const holder = assembly.makeDryTokenSellKeypair('ft-v3-amount-holder');
    return {
      tokenScriptBuf,
      tokenCodeHashHex,
      tokenIdHex: assembly.getTokenIdHex(tokenScriptBuf),
      receiverH160Buf: Buffer.from(holder.h160Hex, 'hex'),
    };
  })();
  return fixturePromise;
};

test('BN_SHIM keeps the uint64-LE bytes and satisfies the 0.4.20 range-checked encoder', () => {
  for (const v of AMOUNTS) {
    const amount = assembly.BN_SHIM(v);
    // 0.4.19 call shape (toBuffer only) and 0.4.20 call shape (isNeg/gt first).
    assert.deepEqual(Buffer.from(amount.toBuffer({ endian: 'little', size: 8 })), le64(v));
    assert.deepEqual(Buffer.from(TokenUtil.getUInt64BufFromBN(amount)), le64(v));
  }
  assert.deepEqual(Buffer.from(assembly.BN_SHIM(546).toBuffer({ endian: 'little', size: 8 })), le64(546n));
  assert.deepEqual(Buffer.from(assembly.BN_SHIM(5e8).toBuffer({ endian: 'little', size: 8 })), le64(500_000_000n));
  assert.ok(assembly.BN_SHIM(0n) instanceof BN);
});

test('getNewTokenScript writes the amount as uint64-LE right after the receiver', async () => {
  const { tokenScriptBuf, tokenCodeHashHex, tokenIdHex, receiverH160Buf } = await fixture();
  const zero = Buffer.from(assembly.getNewTokenScript(tokenScriptBuf, receiverH160Buf, 0n));
  // The token data part carries the holder address immediately before the amount.
  const amountAt = zero.lastIndexOf(receiverH160Buf) + receiverH160Buf.length;
  assert.ok(amountAt >= receiverH160Buf.length);
  assert.deepEqual(Buffer.from(zero.subarray(amountAt, amountAt + 8)), le64(0n));
  for (const v of AMOUNTS) {
    const next = Buffer.from(assembly.getNewTokenScript(tokenScriptBuf, receiverH160Buf, v));
    assert.equal(assembly.getTokenCodeHashHex(next), tokenCodeHashHex);
    assert.equal(assembly.getTokenIdHex(next), tokenIdHex);
    assert.equal(ftProto.getTokenAmount(next).toString(10), v.toString());
    assert.deepEqual(Buffer.from(next.subarray(amountAt, amountAt + 8)), le64(v));
    // Nothing but the 8 amount bytes changed.
    const expected = Buffer.from(zero);
    le64(v).copy(expected, amountAt);
    assert.deepEqual(next, expected);
  }
});

/**
 * Offset of the receiver amount in a checker locking script. In every
 * checker's data part the receiver amount array sits right before the receiver
 * hash array, so the amount is the 8 bytes ahead of the receiver hash.
 */
const amountOffsetOf = (lock, receiverH160Buf) => {
  const receiverAt = lock.lastIndexOf(receiverH160Buf);
  assert.ok(receiverAt >= 8, 'receiver hash not found in checker lock');
  return receiverAt - 8;
};

test('op=1 and op=2 checker data parts carry the amount as uint64-LE', async () => {
  const { tokenCodeHashHex, tokenIdHex, receiverH160Buf } = await fixture();
  const checkerType = assembly.getOptimumCheckerType(1, 1);
  const checkerInput = { type: checkerType, tokenCodeHashHex, tokenIdHex, receiverHash160Buf: receiverH160Buf };
  const build = (v) => ({
    transfer: Buffer.from(assembly.buildTransferCheckLock({ ...checkerInput, tokenAmount: v })),
    unlock: Buffer.from(assembly.buildUnlockCheckLock({ ...checkerInput, tokenAmount: v }).lockBuf),
  });

  const zero = build(0n);
  for (const [name, lockOfZero] of Object.entries(zero)) {
    const offset = amountOffsetOf(lockOfZero, receiverH160Buf);
    assert.deepEqual(Buffer.from(lockOfZero.subarray(offset, offset + 8)), le64(0n));
    for (const v of AMOUNTS) {
      const lock = build(v)[name];
      assert.deepEqual(Buffer.from(lock.subarray(offset, offset + 8)), le64(v), `${name} checker: amount ${v}`);
      // Nothing but the 8 amount bytes depends on the amount.
      const expected = Buffer.from(lockOfZero);
      le64(v).copy(expected, offset);
      assert.deepEqual(lock, expected);
    }
  }
});

test('out-of-range amounts are rejected by the SDK uint64 check, never encoded', async () => {
  const { tokenScriptBuf, tokenCodeHashHex, tokenIdHex, receiverH160Buf } = await fixture();
  const checkerType = assembly.getOptimumCheckerType(1, 1);
  const checkerInput = { type: checkerType, tokenCodeHashHex, tokenIdHex, receiverHash160Buf: receiverH160Buf };
  for (const bad of OUT_OF_RANGE) {
    assert.throws(() => assembly.getNewTokenScript(tokenScriptBuf, receiverH160Buf, bad), /uint64 range/);
    assert.throws(() => assembly.buildTransferCheckLock({ ...checkerInput, tokenAmount: bad }), /uint64 range/);
    assert.throws(() => assembly.buildUnlockCheckLock({ ...checkerInput, tokenAmount: bad }), /uint64 range/);
  }
});
