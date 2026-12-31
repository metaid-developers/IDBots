/**
 * Unit + local HTTP RPC tests for POST /api/idbots/wallet/mvc/sign-inputs (WO-06A).
 *
 * Verifies:
 * 1. BIP143 + SIGHASH_FORKID signature compatibility for `p2pkh`, `token_p2pkh`,
 *    `order_cancel`, and multi-tx / multi-input batch signing on MVC v10 txs.
 * 2. Independent BIP143 sighash computation, `mvc.crypto.ECDSA.verify`,
 *    `mvc.Transaction.Sighash.verify`, and `mvc.Script.Interpreter` execution.
 * 3. Strict HTTP 400 validation rejections (address mismatch, missing/invalid
 *    FORKID sigtype, malformed/truncated/trailing-byte txHex, out-of-bounds
 *    inputIndex, invalid scriptHex, invalid satoshis, empty batch, bad metabot_id,
 *    atomic batch rejection).
 * 4. Gateway security: auth required (401), A2A token forbidden (403), scoped
 *    metabot_id mismatch forbidden (403), and zero mnemonic/WIF/private-key
 *    leakage across both success and error responses.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mvc } = require('meta-contract');

const TEST_MNEMONIC_1 =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const TEST_PATH_1 = "m/44'/10001'/0'/0/0";

const TEST_MNEMONIC_2 =
  'legal winner thank year wave sausage worth useful legal winner thank yellow';
const TEST_PATH_2 = "m/44'/236'/0'/0/0";

const BROKEN_MNEMONIC = 'not a valid bip39 mnemonic secret phrase xyzzy';

const SIGHASH_ALL = mvc.crypto.Signature.SIGHASH_ALL;
const SIGHASH_NONE = mvc.crypto.Signature.SIGHASH_NONE;
const SIGHASH_SINGLE = mvc.crypto.Signature.SIGHASH_SINGLE;
const SIGHASH_FORKID = mvc.crypto.Signature.SIGHASH_FORKID;
const SIGHASH_ANYONECANPAY = mvc.crypto.Signature.SIGHASH_ANYONECANPAY;
const SIG_ALL_FORKID = SIGHASH_ALL | SIGHASH_FORKID; // 0x41 (65)
const FORKID_FLAG = mvc.Script.Interpreter.SCRIPT_ENABLE_SIGHASH_FORKID;

process.env.IDBOTS_RPC_TOKEN = process.env.IDBOTS_RPC_TOKEN || 'test-rpc-token-mvc-sign-inputs';

const { getMvcWalletFromPath } = require('../dist-electron/main/services/metabotWalletService.js');
const {
  getMetaidRpcToken,
  issueScopedMetaidRpcToken,
  clearScopedMetaidRpcTokensForTests,
} = require('../dist-electron/main/services/metaidRpcEndpoint.js');
const {
  isValidMvcSigtype,
  signMvcInputsWithPrivateKey,
} = require('../dist-electron/main/services/mvcInputSigner.js');
const {
  defaultFtMandateGate,
} = require('../dist-electron/main/services/ftMandateGateService.js');

const MASTER_TOKEN = getMetaidRpcToken();

/**
 * Independently compute the BIP143 + SIGHASH_FORKID double-SHA256 digest
 * directly from transaction fields without calling `mvc.Transaction.Sighash`,
 * giving an independent reference check against the signing implementation.
 */
function computeIndependentBip143DigestLE(tx, sigtype, inputIndex, scriptBuf, satoshisBigInt) {
  const hash256 = (buf) => mvc.crypto.Hash.sha256sha256(buf);
  const encodeVarint = (n) => {
    const bw = new mvc.encoding.BufferWriter();
    bw.writeVarintNum(n);
    return bw.toBuffer();
  };

  const baseType = sigtype & 0x1f;
  const anyoneCanPay = (sigtype & SIGHASH_ANYONECANPAY) !== 0;

  let hashPrevouts = Buffer.alloc(32, 0);
  if (!anyoneCanPay) {
    const parts = [];
    for (const input of tx.inputs) {
      const prevLe = Buffer.from(input.prevTxId).reverse();
      const idxBuf = Buffer.alloc(4);
      idxBuf.writeUInt32LE(input.outputIndex, 0);
      parts.push(prevLe, idxBuf);
    }
    hashPrevouts = hash256(Buffer.concat(parts));
  }

  let hashSequence = Buffer.alloc(32, 0);
  if (!anyoneCanPay && baseType !== SIGHASH_SINGLE && baseType !== SIGHASH_NONE) {
    const parts = [];
    for (const input of tx.inputs) {
      const seqBuf = Buffer.alloc(4);
      seqBuf.writeUInt32LE(input.sequenceNumber >>> 0, 0);
      parts.push(seqBuf);
    }
    hashSequence = hash256(Buffer.concat(parts));
  }

  let hashOutputs = Buffer.alloc(32, 0);
  if (baseType !== SIGHASH_SINGLE && baseType !== SIGHASH_NONE) {
    const bw = new mvc.encoding.BufferWriter();
    for (const output of tx.outputs) {
      output.toBufferWriter(bw);
    }
    hashOutputs = hash256(bw.toBuffer());
  } else if (baseType === SIGHASH_SINGLE && inputIndex < tx.outputs.length) {
    const bw = new mvc.encoding.BufferWriter();
    tx.outputs[inputIndex].toBufferWriter(bw);
    hashOutputs = hash256(bw.toBuffer());
  }

  const targetInput = tx.inputs[inputIndex];
  const versionBuf = Buffer.alloc(4);
  versionBuf.writeUInt32LE(tx.version >>> 0, 0);
  const outpointTxidLe = Buffer.from(targetInput.prevTxId).reverse();
  const outpointIdxBuf = Buffer.alloc(4);
  outpointIdxBuf.writeUInt32LE(targetInput.outputIndex >>> 0, 0);
  const amountBuf = Buffer.alloc(8);
  amountBuf.writeBigUInt64LE(satoshisBigInt, 0);
  const seqBuf = Buffer.alloc(4);
  seqBuf.writeUInt32LE(targetInput.sequenceNumber >>> 0, 0);
  const lockTimeBuf = Buffer.alloc(4);
  lockTimeBuf.writeUInt32LE(tx.nLockTime >>> 0, 0);
  const sigtypeBuf = Buffer.alloc(4);
  sigtypeBuf.writeUInt32LE(sigtype >>> 0, 0);

  const preimage = Buffer.concat([
    versionBuf,
    hashPrevouts,
    hashSequence,
    outpointTxidLe,
    outpointIdxBuf,
    encodeVarint(scriptBuf.length),
    scriptBuf,
    amountBuf,
    seqBuf,
    hashOutputs,
    lockTimeBuf,
    sigtypeBuf,
  ]);

  // mvc.crypto.ECDSA.verify(..., 'little') expects the reversed double-SHA256 buffer.
  return Buffer.from(hash256(preimage)).reverse();
}

/**
 * Build a realistic MVC v10 unsigned transaction with one or more inputs and outputs.
 */
function buildUnsignedMvcV10Tx({ inputs, outputs, nLockTime = 0 }) {
  const tx = new mvc.Transaction();
  tx.version = 10;
  tx.nLockTime = nLockTime;
  for (const inp of inputs) {
    tx.addInput(
      new mvc.Transaction.Input({
        prevTxId: inp.txid,
        outputIndex: inp.vout,
        script: mvc.Script.empty(),
        sequenceNumber: inp.sequenceNumber ?? 0xffffffff,
      }),
      mvc.Script.fromBuffer(inp.scriptBuf),
      inp.satoshis,
    );
  }
  for (const out of outputs) {
    tx.addOutput(
      new mvc.Transaction.Output({
        script: mvc.Script.fromBuffer(out.scriptBuf),
        satoshis: out.satoshis,
      }),
    );
  }
  return tx;
}

/**
 * Build a synthetic Sensible/MetaContract-like FT token locking script:
 * contract code prefix + OP_RETURN + raw binary state data (codeHash, genesis,
 * owner hash160, amount uint64le, sensibleId, proto version & flag).
 */
function buildSyntheticTokenLockingScriptBuf(ownerAddress, tokenAmountBigInt = 250000000n) {
  const p2pkh = mvc.Script.buildPublicKeyHashOut(ownerAddress).toBuffer();
  const codePart = Buffer.concat([
    // Minimal check-sig contract code body before OP_RETURN state tail
    Buffer.from([0x76, 0xa9, 0x14]),
    p2pkh.subarray(3, 23),
    Buffer.from([0x88, 0xac, 0x6a]), // ... OP_EQUALVERIFY OP_CHECKSIG OP_RETURN
  ]);
  const amountBuf = Buffer.alloc(8);
  amountBuf.writeBigUInt64LE(tokenAmountBigInt, 0);
  const stateTail = Buffer.concat([
    Buffer.from('4f52444552544f4b', 'hex'), // tag
    p2pkh.subarray(3, 23), // owner hash160
    amountBuf,
    Buffer.alloc(36, 0xab), // genesis/sensibleId bytes
    Buffer.from('73656e7369626c65', 'hex'), // "sensible" proto flag
  ]);
  // Push raw state bytes directly after OP_RETURN (matching sCrypt data tail)
  return Buffer.concat([codePart, Buffer.from([stateTail.length]), stateTail]);
}

/**
 * Build a synthetic Orderbook V2 OrderAskV2/OrderBidV2 locking script used for
 * `order_cancel`: checks maker pubkey hash + OP_CHECKSIG, followed by OP_RETURN
 * order state payload (including raw non-canonical push bytes to confirm verbatim
 * scriptCode preservation).
 */
function buildSyntheticOrderCancelLockingScriptBuf(makerAddress) {
  const p2pkh = mvc.Script.buildPublicKeyHashOut(makerAddress).toBuffer();
  const makerHash20 = p2pkh.subarray(3, 23);
  const contractPrefix = Buffer.concat([
    // OP_DUP OP_HASH160 <makerHash20> OP_EQUALVERIFY OP_CHECKSIG
    Buffer.from([0x76, 0xa9, 0x14]),
    makerHash20,
    Buffer.from([0x88, 0xac]),
    // OP_RETURN followed by orderbook state blob
    Buffer.from([0x6a, 0x4c, 0x58]),
    Buffer.from('4d56434f52444552', 'hex'), // "MVCORDER"
    makerHash20,
    Buffer.alloc(60, 0xcd), // priceNum/priceDen/remainAmount/salt/feeBps
  ]);
  return contractPrefix;
}

/**
 * Verify a returned `{ sig, publicKey }` hex pair thoroughly using:
 * 1. Format checks (33-byte compressed pubkey, DER + 1-byte sigtype).
 * 2. `mvc.crypto.ECDSA.verify` against independently computed BIP143 digest.
 * 3. `mvc.Transaction.Sighash.verify` against `meta-contract`.
 * 4. Byte-for-byte equality with `mvc.Transaction.Sighash.sign`.
 */
function assertValidMvcSignature({
  tx,
  inputIndex,
  scriptBuf,
  satoshis,
  sigtype,
  expectedPublicKeyHex,
  privateKey,
  returnedSigHex,
  returnedPublicKeyHex,
}) {
  assert.equal(returnedPublicKeyHex, expectedPublicKeyHex);
  assert.match(returnedPublicKeyHex, /^0[23][0-9a-f]{64}$/);
  assert.match(returnedSigHex, /^[0-9a-f]+$/);
  assert.equal(returnedSigHex.length % 2, 0);

  const sigWithTypeBuf = Buffer.from(returnedSigHex, 'hex');
  assert.ok(sigWithTypeBuf.length >= 64 && sigWithTypeBuf.length <= 73);
  assert.equal(sigWithTypeBuf[sigWithTypeBuf.length - 1], sigtype);

  const parsedSig = mvc.crypto.Signature.fromTxFormat(sigWithTypeBuf);
  assert.equal(parsedSig.nhashtype, sigtype);
  const pubKeyObj = mvc.PublicKey.fromString(returnedPublicKeyHex);

  // 1. Independent BIP143 + FORKID hash + mvc.crypto.ECDSA.verify
  const independentDigestLE = computeIndependentBip143DigestLE(
    tx,
    sigtype,
    inputIndex,
    scriptBuf,
    BigInt(satoshis),
  );
  assert.equal(
    mvc.crypto.ECDSA.verify(independentDigestLE, parsedSig, pubKeyObj, 'little'),
    true,
    'ECDSA.verify against independent BIP143 digest must pass',
  );

  // 2. meta-contract mvc.Transaction.Sighash.verify
  const subscript = mvc.Script.fromBuffer(scriptBuf);
  const satoshisBN = new mvc.crypto.BN(String(satoshis), 10);
  assert.equal(
    mvc.Transaction.Sighash.verify(
      tx,
      parsedSig,
      pubKeyObj,
      inputIndex,
      subscript,
      satoshisBN,
      FORKID_FLAG,
    ),
    true,
    'mvc.Transaction.Sighash.verify must pass',
  );

  // 3. Byte-for-byte identity with meta-contract reference signer
  const referenceHex = mvc.Transaction.Sighash.sign(
    tx,
    privateKey,
    sigtype,
    inputIndex,
    subscript,
    satoshisBN,
    FORKID_FLAG,
  ).toTxFormat().toString('hex');
  assert.equal(returnedSigHex, referenceHex, 'signature must match meta-contract byte-for-byte');
}

function assertNoSecretLeak(rawText, secrets) {
  const lower = rawText.toLowerCase();
  for (const secret of secrets) {
    assert.ok(secret && secret.length >= 8);
    assert.equal(
      lower.includes(secret.toLowerCase()),
      false,
      `response must never leak secret material (${secret.slice(0, 8)}...)`,
    );
  }
}

let server;
let baseUrl;
let userDataTempDir;
let wallet1;
let wallet2;
let privKey1;
let privKey2;
let pubKeyHex1;
let pubKeyHex2;
let addr1;
let addr2;
let sensitiveSecrets = [];

async function startRpcServerForTest(store) {
  const originalLoad = Module._load;
  Module._load = function patchedModuleLoad(request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: {
          getPath() {
            return userDataTempDir;
          },
          getAppPath() {
            return process.cwd();
          },
        },
        BrowserWindow: {
          getAllWindows() {
            return [];
          },
        },
      };
    }
    if (request === './httpListenWithRetry' || request.endsWith('/httpListenWithRetry')) {
      return {
        listenWithPortFallback(srv, _port, host, options = {}) {
          srv.listen(0, host, () => {
            if (typeof options.onPortSelected === 'function') options.onPortSelected(srv.address().port);
            if (typeof options.onListening === 'function') options.onListening();
          });
        },
        listenWithRetry(srv, _port, host, options = {}) {
          srv.listen(0, host, () => {
            if (typeof options.onListening === 'function') options.onListening();
          });
        },
      };
    }
    return originalLoad(request, parent, isMain);
  };

  let startMetaidRpcServer;
  try {
    const compiledPath = require.resolve('../dist-electron/main/services/metaidRpcServer.js');
    delete require.cache[compiledPath];
    ({ startMetaidRpcServer } = require(compiledPath));
  } finally {
    Module._load = originalLoad;
  }

  const srv = startMetaidRpcServer(
    () => store,
    () => ({
      getDatabase() {
        return {};
      },
      getSaveFunction() {
        return () => {};
      },
    }),
    () => ({
      listUserMemories() {
        return [];
      },
      createUserMemory() {
        throw new Error('unused');
      },
    }),
  );

  await new Promise((resolve, reject) => {
    if (srv.listening) {
      resolve();
      return;
    }
    srv.once('listening', resolve);
    srv.once('error', reject);
  });

  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : null;
  if (!port) {
    srv.close();
    throw new Error('failed to bind test RPC server');
  }
  return { server: srv, baseUrl: `http://127.0.0.1:${port}` };
}

async function postSignInputs(payload, token = MASTER_TOKEN) {
  const headers = { 'Content-Type': 'application/json' };
  if (token !== null) {
    headers.Authorization = `Bearer ${token}`;
  }
  const response = await fetch(`${baseUrl}/api/idbots/wallet/mvc/sign-inputs`, {
    method: 'POST',
    headers,
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  });
  const rawText = await response.text();
  assertNoSecretLeak(rawText, sensitiveSecrets);
  return {
    status: response.status,
    rawText,
    json: JSON.parse(rawText),
  };
}

before(async () => {
  userDataTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-mvc-sign-rpc-'));
  wallet1 = await getMvcWalletFromPath(TEST_MNEMONIC_1, TEST_PATH_1);
  wallet2 = await getMvcWalletFromPath(TEST_MNEMONIC_2, TEST_PATH_2);

  addr1 = wallet1.getAddress();
  addr2 = wallet2.getAddress();
  privKey1 = mvc.PrivateKey.fromWIF(wallet1.getPrivateKey());
  privKey2 = mvc.PrivateKey.fromWIF(wallet2.getPrivateKey());
  pubKeyHex1 = privKey1.publicKey.toBuffer().toString('hex');
  pubKeyHex2 = privKey2.publicKey.toBuffer().toString('hex');

  assert.notEqual(addr1, addr2);

  sensitiveSecrets = [
    TEST_MNEMONIC_1,
    TEST_MNEMONIC_2,
    BROKEN_MNEMONIC,
    wallet1.getPrivateKey(),
    wallet2.getPrivateKey(),
    privKey1.bn.toBuffer({ size: 32 }).toString('hex'),
    privKey2.bn.toBuffer({ size: 32 }).toString('hex'),
  ];

  const metabotStore = {
    getMetabotById(id) {
      if (id === 1) return { id: 1, name: 'Bot1', mvc_address: addr1 };
      if (id === 2) return { id: 2, name: 'Bot2', mvc_address: addr2 };
      if (id === 99) return { id: 99, name: 'BrokenBot', mvc_address: addr1 };
      return null;
    },
    getMetabotWalletByMetabotId(id) {
      if (id === 1) return { mnemonic: TEST_MNEMONIC_1, path: TEST_PATH_1 };
      if (id === 2) return { mnemonic: TEST_MNEMONIC_2, path: TEST_PATH_2 };
      if (id === 99) {
        return {
          mnemonic: BROKEN_MNEMONIC,
          get path() {
            throw new Error(`internal derivation fault for ${BROKEN_MNEMONIC}`);
          },
        };
      }
      return null;
    },
  };

  ({ server, baseUrl } = await startRpcServerForTest(metabotStore));
});

after(async () => {
  defaultFtMandateGate.resetForTesting();
  clearScopedMetaidRpcTokensForTests();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (userDataTempDir) {
    try {
      fs.rmSync(userDataTempDir, { recursive: true, force: true });
    } catch {
      // Windows-CI tolerant cleanup
    }
  }
});

test('signs p2pkh, token_p2pkh, and order_cancel v10 transactions and passes ECDSA + Sighash + Script VM verification', async () => {
  const p2pkhScriptBuf = mvc.Script.buildPublicKeyHashOut(addr1).toBuffer();
  const recipientScriptBuf = mvc.Script.buildPublicKeyHashOut(addr2).toBuffer();
  const tokenScriptBuf = buildSyntheticTokenLockingScriptBuf(addr1, 123456789n);
  const orderCancelScriptBuf = buildSyntheticOrderCancelLockingScriptBuf(addr1);

  // 1) p2pkh transaction (including >2^32 satoshis to test 64-bit satoshis BN encoding)
  const p2pkhSatoshis = 5_000_000_000; // 50 SPACE
  const p2pkhTx = buildUnsignedMvcV10Tx({
    inputs: [{ txid: '11'.repeat(32), vout: 0, scriptBuf: p2pkhScriptBuf, satoshis: p2pkhSatoshis }],
    outputs: [{ scriptBuf: recipientScriptBuf, satoshis: 4_999_999_000 }],
  });

  // 2) token_p2pkh transaction (input 0 = token UTXO, input 1 = p2pkh fee UTXO)
  const tokenSatoshis = 546;
  const feeSatoshis = 25000;
  const tokenTx = buildUnsignedMvcV10Tx({
    inputs: [
      { txid: '22'.repeat(32), vout: 1, scriptBuf: tokenScriptBuf, satoshis: tokenSatoshis },
      { txid: '33'.repeat(32), vout: 0, scriptBuf: p2pkhScriptBuf, satoshis: feeSatoshis },
    ],
    outputs: [
      { scriptBuf: buildSyntheticTokenLockingScriptBuf(addr2, 123456789n), satoshis: 546 },
      { scriptBuf: p2pkhScriptBuf, satoshis: 23500 },
    ],
  });

  // 3) order_cancel transaction (OrderBidV2 / OrderAskV2 cancel input)
  const orderSatoshis = 100000;
  const orderCancelTx = buildUnsignedMvcV10Tx({
    inputs: [{ txid: '44'.repeat(32), vout: 0, scriptBuf: orderCancelScriptBuf, satoshis: orderSatoshis }],
    outputs: [{ scriptBuf: p2pkhScriptBuf, satoshis: 99000 }],
  });

  const { status, json } = await postSignInputs({
    metabot_id: 1,
    sign_requests: [
      {
        txIndex: 0,
        inputIndex: 0,
        txHex: p2pkhTx.uncheckedSerialize(),
        scriptHex: p2pkhScriptBuf.toString('hex'),
        satoshis: p2pkhSatoshis,
        sigtype: SIG_ALL_FORKID,
        address: addr1,
        kind: 'p2pkh',
      },
      {
        txIndex: 1,
        inputIndex: 0,
        txHex: tokenTx.uncheckedSerialize(),
        scriptHex: tokenScriptBuf.toString('hex'),
        satoshis: tokenSatoshis,
        sigtype: SIG_ALL_FORKID,
        address: addr1,
        kind: 'token_p2pkh',
        message: 'Sign FT token lock for Ask order',
      },
      {
        txIndex: 1,
        inputIndex: 1,
        txHex: tokenTx.uncheckedSerialize(),
        scriptHex: p2pkhScriptBuf.toString('hex'),
        satoshis: feeSatoshis,
        // Omit sigtype here to verify default 0x41 (65)
        address: addr1,
        kind: 'p2pkh',
      },
      {
        txIndex: 2,
        inputIndex: 0,
        txHex: orderCancelTx.uncheckedSerialize(),
        scriptHex: orderCancelScriptBuf.toString('hex'),
        satoshis: orderSatoshis,
        sigtype: SIG_ALL_FORKID,
        address: addr1,
        kind: 'order_cancel',
        message: 'Sign Bid order cancellation',
      },
    ],
  });

  assert.equal(status, 200);
  assert.equal(json.success, true);
  assert.equal(json.address, addr1);
  assert.equal(json.publicKey, pubKeyHex1);
  assert.equal(Array.isArray(json.signatures), true);
  assert.equal(json.signatures.length, 4);

  // Verify response keys strictly match locked contract
  assert.deepEqual(Object.keys(json).sort(), ['address', 'publicKey', 'signatures', 'success']);
  for (const sigEntry of json.signatures) {
    assert.deepEqual(Object.keys(sigEntry).sort(), ['inputIndex', 'publicKey', 'sig', 'txIndex']);
  }

  // Verify each signature mathematically & byte-for-byte
  assert.equal(json.signatures[0].txIndex, 0);
  assert.equal(json.signatures[0].inputIndex, 0);
  assertValidMvcSignature({
    tx: p2pkhTx,
    inputIndex: 0,
    scriptBuf: p2pkhScriptBuf,
    satoshis: p2pkhSatoshis,
    sigtype: SIG_ALL_FORKID,
    expectedPublicKeyHex: pubKeyHex1,
    privateKey: privKey1,
    returnedSigHex: json.signatures[0].sig,
    returnedPublicKeyHex: json.signatures[0].publicKey,
  });

  // Also execute full P2PKH script verification in the MVC script interpreter
  const p2pkhUnlocking = mvc.Script.empty()
    .add(Buffer.from(json.signatures[0].sig, 'hex'))
    .add(Buffer.from(json.signatures[0].publicKey, 'hex'));
  const interp = new mvc.Script.Interpreter();
  const vmOk = interp.verify(
    p2pkhUnlocking,
    mvc.Script.fromBuffer(p2pkhScriptBuf),
    p2pkhTx,
    0,
    FORKID_FLAG,
    new mvc.crypto.BN(String(p2pkhSatoshis), 10),
  );
  assert.equal(vmOk, true, `P2PKH Script Interpreter verify failed: ${interp.errstr}`);

  // Verify token_p2pkh input 0
  assert.equal(json.signatures[1].txIndex, 1);
  assert.equal(json.signatures[1].inputIndex, 0);
  assertValidMvcSignature({
    tx: tokenTx,
    inputIndex: 0,
    scriptBuf: tokenScriptBuf,
    satoshis: tokenSatoshis,
    sigtype: SIG_ALL_FORKID,
    expectedPublicKeyHex: pubKeyHex1,
    privateKey: privKey1,
    returnedSigHex: json.signatures[1].sig,
    returnedPublicKeyHex: json.signatures[1].publicKey,
  });

  // Verify tokenTx fee input 1 (default sigtype 0x41)
  assert.equal(json.signatures[2].txIndex, 1);
  assert.equal(json.signatures[2].inputIndex, 1);
  assertValidMvcSignature({
    tx: tokenTx,
    inputIndex: 1,
    scriptBuf: p2pkhScriptBuf,
    satoshis: feeSatoshis,
    sigtype: SIG_ALL_FORKID,
    expectedPublicKeyHex: pubKeyHex1,
    privateKey: privKey1,
    returnedSigHex: json.signatures[2].sig,
    returnedPublicKeyHex: json.signatures[2].publicKey,
  });

  // Verify order_cancel input 0
  assert.equal(json.signatures[3].txIndex, 2);
  assert.equal(json.signatures[3].inputIndex, 0);
  assertValidMvcSignature({
    tx: orderCancelTx,
    inputIndex: 0,
    scriptBuf: orderCancelScriptBuf,
    satoshis: orderSatoshis,
    sigtype: SIG_ALL_FORKID,
    expectedPublicKeyHex: pubKeyHex1,
    privateKey: privKey1,
    returnedSigHex: json.signatures[3].sig,
    returnedPublicKeyHex: json.signatures[3].publicKey,
  });
});

test('supports all valid FORKID sigtypes and respects custom metabot derivation paths (236 coinType)', async () => {
  const p2pkhScriptBuf2 = mvc.Script.buildPublicKeyHashOut(addr2).toBuffer();
  const tx = buildUnsignedMvcV10Tx({
    inputs: [{ txid: '55'.repeat(32), vout: 2, scriptBuf: p2pkhScriptBuf2, satoshis: 12000 }],
    outputs: [{ scriptBuf: p2pkhScriptBuf2, satoshis: 11000 }],
  });
  const txHex = tx.uncheckedSerialize();
  const scriptHex = p2pkhScriptBuf2.toString('hex');

  const validSigtypes = [
    SIGHASH_ALL | SIGHASH_FORKID, // 0x41
    SIGHASH_NONE | SIGHASH_FORKID, // 0x42
    SIGHASH_SINGLE | SIGHASH_FORKID, // 0x43
    SIGHASH_ALL | SIGHASH_FORKID | SIGHASH_ANYONECANPAY, // 0xc1
    SIGHASH_NONE | SIGHASH_FORKID | SIGHASH_ANYONECANPAY, // 0xc2
    SIGHASH_SINGLE | SIGHASH_FORKID | SIGHASH_ANYONECANPAY, // 0xc3
  ];

  for (const st of validSigtypes) {
    assert.equal(isValidMvcSigtype(st), true);
  }

  const { status, json } = await postSignInputs({
    metabot_id: 2,
    sign_requests: validSigtypes.map((sigtype, idx) => ({
      txIndex: idx,
      inputIndex: 0,
      txHex,
      scriptHex,
      satoshis: 12000,
      sigtype,
      address: addr2,
      kind: 'p2pkh',
    })),
  });

  assert.equal(status, 200);
  assert.equal(json.success, true);
  assert.equal(json.address, addr2);
  assert.equal(json.publicKey, pubKeyHex2);
  assert.equal(json.signatures.length, validSigtypes.length);

  validSigtypes.forEach((sigtype, idx) => {
    assertValidMvcSignature({
      tx,
      inputIndex: 0,
      scriptBuf: p2pkhScriptBuf2,
      satoshis: 12000,
      sigtype,
      expectedPublicKeyHex: pubKeyHex2,
      privateKey: privKey2,
      returnedSigHex: json.signatures[idx].sig,
      returnedPublicKeyHex: json.signatures[idx].publicKey,
    });
  });
});

test('rejects mismatched address, missing/invalid FORKID sigtype, invalid txHex, out-of-bounds inputIndex, and bad inputs with HTTP 400', async () => {
  const p2pkhScriptBuf = mvc.Script.buildPublicKeyHashOut(addr1).toBuffer();
  const tx = buildUnsignedMvcV10Tx({
    inputs: [{ txid: '66'.repeat(32), vout: 0, scriptBuf: p2pkhScriptBuf, satoshis: 10000 }],
    outputs: [{ scriptBuf: p2pkhScriptBuf, satoshis: 9000 }],
  });
  const validTxHex = tx.uncheckedSerialize();
  const validScriptHex = p2pkhScriptBuf.toString('hex');

  const validItem = {
    txIndex: 0,
    inputIndex: 0,
    txHex: validTxHex,
    scriptHex: validScriptHex,
    satoshis: 10000,
    sigtype: SIG_ALL_FORKID,
    address: addr1,
    kind: 'p2pkh',
  };

  // Build a zero-input serialized transaction (version=10, 0 inputs, 0 outputs, locktime=0)
  const zeroInputTxHex = '0a000000000000000000';

  const invalidCases = [
    {
      name: 'per-item address mismatch',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, address: addr2 }] },
      pattern: /does not match metabot_id 1 MVC address/,
    },
    {
      name: 'top-level address mismatch',
      body: { metabot_id: 1, address: addr2, sign_requests: [validItem] },
      pattern: /does not match metabot_id 1 MVC address/,
    },
    {
      name: 'empty string address',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, address: '   ' }] },
      pattern: /address must be a non-empty MVC address string/,
    },
    {
      name: 'sigtype missing SIGHASH_FORKID (0x01)',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, sigtype: 0x01 }] },
      pattern: /SIGHASH_FORKID/,
    },
    {
      name: 'sigtype missing SIGHASH_FORKID (0x81 ANYONECANPAY without FORKID)',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, sigtype: 0x81 }] },
      pattern: /SIGHASH_FORKID/,
    },
    {
      name: 'sigtype 0x40 (FORKID alone without base sighash type)',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, sigtype: 0x40 }] },
      pattern: /not a supported MVC sighash type/,
    },
    {
      name: 'sigtype 0x44 (undefined base type)',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, sigtype: 0x44 }] },
      pattern: /not a supported MVC sighash type/,
    },
    {
      name: 'sigtype out of byte range (0x141)',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, sigtype: 0x141 }] },
      pattern: /integer byte/,
    },
    {
      name: 'sigtype non-number string',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, sigtype: '65' }] },
      pattern: /integer byte/,
    },
    {
      name: 'non-hex txHex',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, txHex: 'not-hex!!' }] },
      pattern: /even-length hex string/,
    },
    {
      name: 'truncated txHex',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, txHex: validTxHex.slice(0, 20) }] },
      pattern: /not a valid MVC transaction/,
    },
    {
      name: 'trailing garbage bytes in txHex',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, txHex: `${validTxHex}deadbeef` }] },
      pattern: /trailing bytes/,
    },
    {
      name: 'zero-input txHex',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, txHex: zeroInputTxHex }] },
      pattern: /no inputs/,
    },
    {
      name: 'inputIndex out of bounds (1 for 1-input tx)',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, inputIndex: 1 }] },
      pattern: /out of bounds/,
    },
    {
      name: 'negative inputIndex',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, inputIndex: -1 }] },
      pattern: /inputIndex must be a non-negative integer/,
    },
    {
      name: 'odd-length scriptHex',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, scriptHex: 'abc' }] },
      pattern: /scriptHex must be a non-empty even-length hex string/,
    },
    {
      name: 'non-positive satoshis (0)',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, satoshis: 0 }] },
      pattern: /satoshis must be a positive safe integer/,
    },
    {
      name: 'negative satoshis',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, satoshis: -500 }] },
      pattern: /satoshis must be a positive safe integer/,
    },
    {
      name: 'non-integer satoshis',
      body: { metabot_id: 1, sign_requests: [{ ...validItem, satoshis: 100.5 }] },
      pattern: /satoshis must be a positive safe integer/,
    },
    {
      name: 'empty sign_requests array',
      body: { metabot_id: 1, sign_requests: [] },
      pattern: /sign_requests must be a non-empty array/,
    },
    {
      name: 'missing metabot_id',
      body: { sign_requests: [validItem] },
      pattern: /metabot_id must be a positive integer/,
    },
    {
      name: 'unknown metabot_id',
      body: { metabot_id: 999, sign_requests: [validItem] },
      pattern: /MetaBot wallet not found/,
    },
    {
      name: 'atomic batch rejection when second item fails address check',
      body: { metabot_id: 1, sign_requests: [validItem, { ...validItem, address: addr2 }] },
      pattern: /sign_requests\[1\]\.address.*does not match/,
    },
    {
      name: 'broken mnemonic returns sanitized 400 without leaking secret',
      body: { metabot_id: 99, sign_requests: [validItem] },
      pattern: /Failed to derive MVC wallet for metabot_id 99/,
    },
  ];

  for (const tc of invalidCases) {
    const { status, json } = await postSignInputs(tc.body);
    assert.equal(status, 400, `case "${tc.name}" expected HTTP 400, got ${status}: ${JSON.stringify(json)}`);
    assert.equal(json.success, false, `case "${tc.name}" expected success=false`);
    assert.equal(json.signatures, undefined, `case "${tc.name}" must not return partial signatures`);
    assert.match(
      String(json.error || ''),
      tc.pattern,
      `case "${tc.name}" error "${json.error}" did not match ${tc.pattern}`,
    );
  }
});

test('enforces Bearer auth (401), A2A lockdown (403), and scoped metabot_id binding (403)', async () => {
  const p2pkhScriptBuf = mvc.Script.buildPublicKeyHashOut(addr1).toBuffer();
  const tx = buildUnsignedMvcV10Tx({
    inputs: [{ txid: '77'.repeat(32), vout: 0, scriptBuf: p2pkhScriptBuf, satoshis: 10000 }],
    outputs: [{ scriptBuf: p2pkhScriptBuf, satoshis: 9000 }],
  });
  const payload = {
    metabot_id: 1,
    sign_requests: [
      {
        txIndex: 0,
        inputIndex: 0,
        txHex: tx.uncheckedSerialize(),
        scriptHex: p2pkhScriptBuf.toString('hex'),
        satoshis: 10000,
        sigtype: SIG_ALL_FORKID,
        address: addr1,
        kind: 'p2pkh',
      },
    ],
  };

  // Missing Authorization header -> 401
  const noAuth = await postSignInputs(payload, null);
  assert.equal(noAuth.status, 401);

  // Wrong Bearer token -> 401
  const badAuth = await postSignInputs(payload, 'wrong-token');
  assert.equal(badAuth.status, 401);

  // A2A session token -> 403 forbidden
  const a2aToken = issueScopedMetaidRpcToken({
    sessionId: 'sess-a2a-wo06a',
    metabotId: 1,
    sessionType: 'a2a',
  });
  const a2aRes = await postSignInputs(payload, a2aToken);
  assert.equal(a2aRes.status, 403);
  assert.match(String(a2aRes.json.error || ''), /a2a_session_forbidden/i);

  // Standard session token bound to metabot_id=2 calling metabot_id=1 -> 403
  const wrongBotToken = issueScopedMetaidRpcToken({
    sessionId: 'sess-std-bot2-wo06a',
    metabotId: 2,
    sessionType: 'standard',
  });
  const crossBotRes = await postSignInputs(payload, wrongBotToken);
  assert.equal(crossBotRes.status, 403);
  assert.match(String(crossBotRes.json.error || ''), /metabot_id_mismatch/i);

  // Standard session token bound to metabot_id=1 calling metabot_id=1 -> 200
  const matchingBotToken = issueScopedMetaidRpcToken({
    sessionId: 'sess-std-bot1-wo06a',
    metabotId: 1,
    sessionType: 'standard',
  });
  const okRes = await postSignInputs(payload, matchingBotToken);
  assert.equal(okRes.status, 200);
  assert.equal(okRes.json.success, true);
  assert.equal(okRes.json.address, addr1);
  assert.equal(okRes.json.signatures.length, 1);
});

test('session-scoped token refuses signing transactions that pay an external address (master token still may)', async () => {
  const own = mvc.Script.buildPublicKeyHashOut(addr1).toBuffer();
  const external = mvc.Script.buildPublicKeyHashOut(addr2).toBuffer();
  const tx = buildUnsignedMvcV10Tx({
    inputs: [{ txid: '99'.repeat(32), vout: 0, scriptBuf: own, satoshis: 10000 }],
    outputs: [{ scriptBuf: external, satoshis: 9000 }],
  });
  const payload = {
    metabot_id: 1,
    sign_requests: [
      {
        txIndex: 0,
        inputIndex: 0,
        txHex: tx.uncheckedSerialize(),
        scriptHex: own.toString('hex'),
        satoshis: 10000,
        sigtype: SIG_ALL_FORKID,
        address: addr1,
        kind: 'p2pkh',
      },
    ],
  };

  const sessionToken = issueScopedMetaidRpcToken({
    sessionId: 'sess-std-external-wo06a',
    metabotId: 1,
    sessionType: 'standard',
  });
  const sessionRes = await postSignInputs(payload, sessionToken);
  assert.equal(sessionRes.status, 400);
  assert.equal(sessionRes.json.success, false);
  assert.match(String(sessionRes.json.error || ''), /session-scoped sign-inputs may only sign transactions paying the bound address/i);

  const masterRes = await postSignInputs(payload, MASTER_TOKEN);
  assert.equal(masterRes.status, 200);
  assert.equal(masterRes.json.success, true);
  assert.equal(masterRes.json.signatures.length, 1);
});

test('session-scoped token refuses SIGHASH_NONE/SINGLE sigtypes that leave outputs mutable (SIGHASH_ALL variants only)', async () => {
  const own = mvc.Script.buildPublicKeyHashOut(addr1).toBuffer();
  const tx = buildUnsignedMvcV10Tx({
    inputs: [{ txid: '77'.repeat(32), vout: 0, scriptBuf: own, satoshis: 10000 }],
    outputs: [{ scriptBuf: own, satoshis: 9000 }],
  });
  const txHex = tx.uncheckedSerialize();
  const scriptHex = own.toString('hex');
  const sessionToken = issueScopedMetaidRpcToken({
    sessionId: 'sess-std-sighash-wo06a',
    metabotId: 1,
    sessionType: 'standard',
  });
  const requestFor = (sigtype) => ({
    metabot_id: 1,
    sign_requests: [
      {
        txIndex: 0,
        inputIndex: 0,
        txHex,
        scriptHex,
        satoshis: 10000,
        sigtype,
        address: addr1,
        kind: 'p2pkh',
      },
    ],
  });

  for (const sigtype of [
    SIGHASH_NONE | SIGHASH_FORKID,
    SIGHASH_SINGLE | SIGHASH_FORKID,
    SIGHASH_NONE | SIGHASH_FORKID | SIGHASH_ANYONECANPAY,
    SIGHASH_SINGLE | SIGHASH_FORKID | SIGHASH_ANYONECANPAY,
  ]) {
    const res = await postSignInputs(requestFor(sigtype), sessionToken);
    assert.equal(res.status, 400, `session token must reject sigtype ${sigtype}`);
    assert.match(String(res.json.error || ''), /SIGHASH_ALL/);
  }

  for (const sigtype of [
    SIGHASH_ALL | SIGHASH_FORKID,
    SIGHASH_ALL | SIGHASH_FORKID | SIGHASH_ANYONECANPAY,
  ]) {
    const res = await postSignInputs(requestFor(sigtype), sessionToken);
    assert.equal(res.status, 200, `session token must accept sigtype ${sigtype}`);
    assert.equal(res.json.success, true);
  }

  // Master token retains the full sigtype surface (covered in detail above).
  const masterNone = await postSignInputs(requestFor(SIGHASH_NONE | SIGHASH_FORKID), MASTER_TOKEN);
  assert.equal(masterNone.status, 200);
});

async function postFtMandateConfirm(payload, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token !== null) {
    headers.Authorization = `Bearer ${token}`;
  }
  const response = await fetch(`${baseUrl}/api/idbots/commerce/ft-mandate-confirm`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  });
  const rawText = await response.text();
  assertNoSecretLeak(rawText, sensitiveSecrets);
  return {
    status: response.status,
    rawText,
    json: JSON.parse(rawText),
  };
}

test('session-scoped token with owner-approved Orderbook V3 mandate signs contract & taker txs while enforcing maker guard, deduplicated budget, cross-bot/cross-rail/A2A blocks', async () => {
  defaultFtMandateGate.resetForTesting();
  defaultFtMandateGate.setDirectApprover(async () => ({ approved: true }));

  try {
    const ownP2pkh = mvc.Script.buildPublicKeyHashOut(addr1).toBuffer();
    const externalP2pkh = mvc.Script.buildPublicKeyHashOut(addr2).toBuffer();
    const tokenScript1 = buildSyntheticTokenLockingScriptBuf(addr1, 500_000n);
    const tokenOutScript = buildSyntheticTokenLockingScriptBuf(addr1, 400_000n);
    const opReturnZero = Buffer.from('6a0474657374', 'hex');

    const bot1SessionToken = issueScopedMetaidRpcToken({
      sessionId: 'sess-obv3-bot1',
      metabotId: 1,
      sessionType: 'standard',
    });
    const bot2SessionToken = issueScopedMetaidRpcToken({
      sessionId: 'sess-obv3-bot2',
      metabotId: 2,
      sessionType: 'standard',
    });
    const a2aToken = issueScopedMetaidRpcToken({
      sessionId: 'sess-obv3-a2a',
      metabotId: 1,
      sessionType: 'a2a',
    });

    // A2A session token must still be blocked from requesting a mandate
    const a2aMandateRes = await postFtMandateConfirm(
      {
        metabot_id: 1,
        action: 'orderbook-maker',
        rail: 'mvc-orderbook-v3',
        assetKey: 'mvc-orderbook:space_mbtc',
        symbol: 'SPACE/MBTC',
        lotCount: 5,
        maxSpendAmount: '50000',
        maxSpendDisplay: '0.0005 SPACE',
      },
      a2aToken,
    );
    assert.equal(a2aMandateRes.status, 403);
    assert.match(String(a2aMandateRes.json.error || ''), /a2a_session_forbidden/i);

    // 1) Request owner-approved orderbook-maker mandate for Bot 1 on SPACE/MBTC
    const makerMandateRes = await postFtMandateConfirm(
      {
        metabot_id: 1,
        action: 'orderbook-maker',
        rail: 'mvc-orderbook-v3',
        assetKey: 'mvc-orderbook:space_mbtc',
        symbol: 'SPACE/MBTC',
        pairDisplay: 'SPACE/MBTC',
        strategySummary: 'Place Limit Order',
        lotCount: 3,
        maxSpendAmount: '50000',
        maxSpendDisplay: '0.0005 SPACE',
        ttlMs: 1_800_000,
      },
      bot1SessionToken,
    );
    assert.equal(makerMandateRes.status, 200);
    assert.equal(makerMandateRes.json.confirmed, true);
    assert.ok(makerMandateRes.json.mandateToken.startsWith('ftm_'));
    const makerMandateToken = makerMandateRes.json.mandateToken;

    // Contract-only multi-input tx (2 inputs on SAME tx, 1,000 sats contract output + own change + 0-sat OP_RETURN)
    const makerTx = buildUnsignedMvcV10Tx({
      inputs: [
        { txid: 'a1'.repeat(32), vout: 0, scriptBuf: tokenScript1, satoshis: 1000 },
        { txid: 'a2'.repeat(32), vout: 1, scriptBuf: ownP2pkh, satoshis: 25000 },
      ],
      outputs: [
        { scriptBuf: tokenOutScript, satoshis: 1000 },
        { scriptBuf: ownP2pkh, satoshis: 23500 },
        { scriptBuf: opReturnZero, satoshis: 0 },
      ],
    });
    const makerTxHex = makerTx.uncheckedSerialize();

    // Without mandate_token -> still refused with HTTP 400 + errorCode MANDATE_REQUIRED
    const noMandateRes = await postSignInputs(
      {
        metabot_id: 1,
        sign_requests: [
          {
            txIndex: 0,
            inputIndex: 0,
            txHex: makerTxHex,
            scriptHex: tokenScript1.toString('hex'),
            satoshis: 1000,
            sigtype: SIG_ALL_FORKID,
            address: addr1,
            kind: 'token_p2pkh',
          },
        ],
      },
      bot1SessionToken,
    );
    assert.equal(noMandateRes.status, 400);
    assert.equal(noMandateRes.json.errorCode, 'MANDATE_REQUIRED');

    // With maker mandate_token -> HTTP 200, valid signatures, and deduplicated 1,000 sats / 1 tx charge (NOT 2,000 / 2)
    const makerSignRes = await postSignInputs(
      {
        metabot_id: 1,
        mandate_token: makerMandateToken,
        mandate_asset_key: 'mvc-orderbook:space_mbtc',
        sign_requests: [
          {
            txIndex: 0,
            inputIndex: 0,
            txHex: makerTxHex,
            scriptHex: tokenScript1.toString('hex'),
            satoshis: 1000,
            sigtype: SIG_ALL_FORKID,
            address: addr1,
            kind: 'token_p2pkh',
          },
          {
            txIndex: 0,
            inputIndex: 1,
            txHex: makerTxHex,
            scriptHex: ownP2pkh.toString('hex'),
            satoshis: 25000,
            sigtype: SIG_ALL_FORKID,
            address: addr1,
            kind: 'p2pkh',
          },
        ],
      },
      bot1SessionToken,
    );
    assert.equal(makerSignRes.status, 200);
    assert.equal(makerSignRes.json.success, true);
    assert.equal(makerSignRes.json.signatures.length, 2);
    assert.equal(makerSignRes.json.mandate.remainingSpendAmount, '49000');
    assert.equal(makerSignRes.json.mandate.remainingLots, 2);
    assertValidMvcSignature({
      tx: makerTx,
      inputIndex: 0,
      scriptBuf: tokenScript1,
      satoshis: 1000,
      sigtype: SIG_ALL_FORKID,
      expectedPublicKeyHex: pubKeyHex1,
      privateKey: privKey1,
      returnedSigHex: makerSignRes.json.signatures[0].sig,
      returnedPublicKeyHex: makerSignRes.json.signatures[0].publicKey,
    });

    // Omitting mandate_asset_key MUST be rejected for orderbook mandates (no implicit cross-market use)
    const missingAssetKeyRes = await postSignInputs(
      {
        metabot_id: 1,
        mandate_token: makerMandateToken,
        sign_requests: [
          {
            txIndex: 0,
            inputIndex: 0,
            txHex: makerTxHex,
            scriptHex: tokenScript1.toString('hex'),
            satoshis: 1000,
            sigtype: SIG_ALL_FORKID,
            address: addr1,
            kind: 'token_p2pkh',
          },
        ],
      },
      bot1SessionToken,
    );
    assert.equal(missingAssetKeyRes.status, 403);
    assert.equal(missingAssetKeyRes.json.errorCode, 'MANDATE_ASSET_REQUIRED');

    // External P2PKH tx MUST be rejected under orderbook-maker mandate (HTTP 403 MANDATE_EXTERNAL_P2PKH_FORBIDDEN)
    const externalTx = buildUnsignedMvcV10Tx({
      inputs: [{ txid: 'b1'.repeat(32), vout: 0, scriptBuf: ownP2pkh, satoshis: 20000 }],
      outputs: [
        { scriptBuf: externalP2pkh, satoshis: 9000 },
        { scriptBuf: tokenOutScript, satoshis: 1000 },
        { scriptBuf: ownP2pkh, satoshis: 9000 },
      ],
    });
    const makerExtRes = await postSignInputs(
      {
        metabot_id: 1,
        mandate_token: makerMandateToken,
        mandate_asset_key: 'mvc-orderbook:space_mbtc',
        sign_requests: [
          {
            txIndex: 0,
            inputIndex: 0,
            txHex: externalTx.uncheckedSerialize(),
            scriptHex: ownP2pkh.toString('hex'),
            satoshis: 20000,
            sigtype: SIG_ALL_FORKID,
            address: addr1,
            kind: 'p2pkh',
          },
        ],
      },
      bot1SessionToken,
    );
    assert.equal(makerExtRes.status, 403);
    assert.equal(makerExtRes.json.errorCode, 'MANDATE_EXTERNAL_P2PKH_FORBIDDEN');

    // Non-standard external payment bypasses (OP_NOP+P2PKH, bare multisig, OP_TRUE, foreign contract) MUST also be rejected under orderbook-maker
    const paddedExternalP2pkh = Buffer.concat([Buffer.from([0x61]), externalP2pkh]);
    const bareMultisig = Buffer.concat([
      Buffer.from([0x51, 0x21]),
      Buffer.from(pubKeyHex2, 'hex'),
      Buffer.from([0x51, 0xae]),
    ]);
    const foreignContract = buildSyntheticTokenLockingScriptBuf(addr2, 999_999n);
    for (const bypassScript of [paddedExternalP2pkh, bareMultisig, Buffer.from([0x51]), foreignContract]) {
      const bypassTx = buildUnsignedMvcV10Tx({
        inputs: [{ txid: 'b9'.repeat(32), vout: 0, scriptBuf: ownP2pkh, satoshis: 20000 }],
        outputs: [
          { scriptBuf: bypassScript, satoshis: 600 },
          { scriptBuf: ownP2pkh, satoshis: 18400 },
        ],
      });
      const bypassRes = await postSignInputs(
        {
          metabot_id: 1,
          mandate_token: makerMandateToken,
          mandate_asset_key: 'mvc-orderbook:space_mbtc',
          sign_requests: [
            {
              txIndex: 0,
              inputIndex: 0,
              txHex: bypassTx.uncheckedSerialize(),
              scriptHex: ownP2pkh.toString('hex'),
              satoshis: 20000,
              sigtype: SIG_ALL_FORKID,
              address: addr1,
              kind: 'p2pkh',
            },
          ],
        },
        bot1SessionToken,
      );
      assert.equal(bypassRes.status, 403);
      assert.equal(bypassRes.json.errorCode, 'MANDATE_EXTERNAL_P2PKH_FORBIDDEN');
    }

    // Cross-market mismatch MUST be rejected (HTTP 403 MANDATE_ASSET_MISMATCH)
    const wrongMarketRes = await postSignInputs(
      {
        metabot_id: 1,
        mandate_token: makerMandateToken,
        mandate_asset_key: 'mvc-orderbook:metaid_space',
        sign_requests: [
          {
            txIndex: 0,
            inputIndex: 0,
            txHex: makerTxHex,
            scriptHex: tokenScript1.toString('hex'),
            satoshis: 1000,
            sigtype: SIG_ALL_FORKID,
            address: addr1,
            kind: 'token_p2pkh',
          },
        ],
      },
      bot1SessionToken,
    );
    assert.equal(wrongMarketRes.status, 403);
    assert.equal(wrongMarketRes.json.errorCode, 'MANDATE_ASSET_MISMATCH');

    // 2) Request orderbook-taker mandate with 15,000 sats cap -> allows 10,000 sats taker tx, rejects 6,000 sats overspend
    const takerMandateRes = await postFtMandateConfirm(
      {
        metabot_id: 1,
        action: 'orderbook-taker',
        rail: 'mvc-orderbook-v3',
        assetKey: 'mvc-orderbook:space_mbtc',
        symbol: 'SPACE/MBTC',
        lotCount: 2,
        maxSpendAmount: '15000',
        maxSpendDisplay: '0.00015 SPACE',
      },
      bot1SessionToken,
    );
    assert.equal(takerMandateRes.status, 200);
    const takerMandateToken = takerMandateRes.json.mandateToken;

    const takerSignRes = await postSignInputs(
      {
        metabot_id: 1,
        mandate_token: takerMandateToken,
        mandate_asset_key: 'mvc-orderbook:space_mbtc',
        sign_requests: [
          {
            txIndex: 0,
            inputIndex: 0,
            txHex: externalTx.uncheckedSerialize(),
            scriptHex: ownP2pkh.toString('hex'),
            satoshis: 20000,
            sigtype: SIG_ALL_FORKID,
            address: addr1,
            kind: 'p2pkh',
          },
        ],
      },
      bot1SessionToken,
    );
    assert.equal(takerSignRes.status, 200);
    assert.equal(takerSignRes.json.mandate.remainingSpendAmount, '5000');
    assert.equal(takerSignRes.json.mandate.remainingLots, 1);

    const overBudgetTx = buildUnsignedMvcV10Tx({
      inputs: [{ txid: 'b2'.repeat(32), vout: 0, scriptBuf: ownP2pkh, satoshis: 20000 }],
      outputs: [
        { scriptBuf: externalP2pkh, satoshis: 6000 },
        { scriptBuf: ownP2pkh, satoshis: 13000 },
      ],
    });
    const overBudgetRes = await postSignInputs(
      {
        metabot_id: 1,
        mandate_token: takerMandateToken,
        mandate_asset_key: 'mvc-orderbook:space_mbtc',
        sign_requests: [
          {
            txIndex: 0,
            inputIndex: 0,
            txHex: overBudgetTx.uncheckedSerialize(),
            scriptHex: ownP2pkh.toString('hex'),
            satoshis: 20000,
            sigtype: SIG_ALL_FORKID,
            address: addr1,
            kind: 'p2pkh',
          },
        ],
      },
      bot1SessionToken,
    );
    assert.equal(overBudgetRes.status, 403);
    assert.equal(overBudgetRes.json.errorCode, 'MANDATE_BUDGET_EXCEEDED');

    // Cross-bot reuse: Bot 2 trying Bot 1's mandate_token -> HTTP 403 MANDATE_METABOT_MISMATCH
    const bot2Tx = buildUnsignedMvcV10Tx({
      inputs: [{ txid: 'b3'.repeat(32), vout: 0, scriptBuf: externalP2pkh, satoshis: 10000 }],
      outputs: [{ scriptBuf: ownP2pkh, satoshis: 1000 }],
    });
    const crossBotMandateRes = await postSignInputs(
      {
        metabot_id: 2,
        mandate_token: takerMandateToken,
        sign_requests: [
          {
            txIndex: 0,
            inputIndex: 0,
            txHex: bot2Tx.uncheckedSerialize(),
            scriptHex: externalP2pkh.toString('hex'),
            satoshis: 10000,
            sigtype: SIG_ALL_FORKID,
            address: addr2,
            kind: 'p2pkh',
          },
        ],
      },
      bot2SessionToken,
    );
    assert.equal(crossBotMandateRes.status, 403);
    assert.equal(crossBotMandateRes.json.errorCode, 'MANDATE_METABOT_MISMATCH');

    // Non-Orderbook mandate (mvc-tokensell) must NOT authorize sign-inputs -> HTTP 403 MANDATE_RAIL_MISMATCH
    const legacyMandateRes = await postFtMandateConfirm(
      {
        metabot_id: 1,
        action: 'buy-sweep',
        rail: 'mvc-tokensell',
        assetKey: `mvc-ft:${'aa'.repeat(20)}:${'bb'.repeat(20)}`,
        symbol: 'MC',
        lotCount: 1,
        maxSpendAmount: '50000',
        maxSpendDisplay: '0.0005 SPACE',
      },
      bot1SessionToken,
    );
    assert.equal(legacyMandateRes.status, 200);
    const wrongRailRes = await postSignInputs(
      {
        metabot_id: 1,
        mandate_token: legacyMandateRes.json.mandateToken,
        sign_requests: [
          {
            txIndex: 0,
            inputIndex: 0,
            txHex: makerTxHex,
            scriptHex: tokenScript1.toString('hex'),
            satoshis: 1000,
            sigtype: SIG_ALL_FORKID,
            address: addr1,
            kind: 'token_p2pkh',
          },
        ],
      },
      bot1SessionToken,
    );
    assert.equal(wrongRailRes.status, 403);
    assert.equal(wrongRailRes.json.errorCode, 'MANDATE_RAIL_MISMATCH');
  } finally {
    defaultFtMandateGate.resetForTesting();
  }
});

test('signMvcInputsWithPrivateKey rejects corrupted WIF without leaking WIF string', () => {
  const p2pkhScriptBuf = mvc.Script.buildPublicKeyHashOut(addr1).toBuffer();
  const tx = buildUnsignedMvcV10Tx({
    inputs: [{ txid: '88'.repeat(32), vout: 0, scriptBuf: p2pkhScriptBuf, satoshis: 10000 }],
    outputs: [{ scriptBuf: p2pkhScriptBuf, satoshis: 9000 }],
  });
  const fakeBadWif = 'L1SuperSecretFakeWifMaterialDoNotLeak123456789';
  assert.throws(
    () =>
      signMvcInputsWithPrivateKey({
        privateKeyWif: fakeBadWif,
        walletAddress: addr1,
        signRequests: [
          {
            txIndex: 0,
            inputIndex: 0,
            txHex: tx.uncheckedSerialize(),
            scriptHex: p2pkhScriptBuf.toString('hex'),
            satoshis: 10000,
            sigtype: SIG_ALL_FORKID,
            address: addr1,
          },
        ],
      }),
    (err) => {
      assert.match(err.message, /Failed to load MVC signing key/);
      assert.equal(err.message.includes(fakeBadWif), false);
      return true;
    },
  );
});
