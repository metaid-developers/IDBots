import { mvc, Bytes, getPreimage } from 'mvc-scrypt'

/**
 * Pure, zero-fs, zero-scrypt_helper utility module for MRC-721 atomic swap protos and SDK.
 * Safe for Browser bundlers (Webpack/Umi/Vite/Rollup), Electron, and Node 18/20/22/24/26.
 */

export const TX_VERSION = 10
export const SIG_HASH_ALL = mvc.crypto.Signature.SIGHASH_ALL | mvc.crypto.Signature.SIGHASH_FORKID
export const SIG_HASH_SINGLE = mvc.crypto.Signature.SIGHASH_SINGLE | mvc.crypto.Signature.SIGHASH_FORKID
export const DUST_LIMIT = 546

export function getUInt8Buf(amount: number): Buffer {
  const buf = Buffer.alloc(1, 0)
  buf.writeUInt8(amount)
  return buf
}

export function getUInt16Buf(amount: number): Buffer {
  const buf = Buffer.alloc(2, 0)
  buf.writeUInt16LE(amount)
  return buf
}

export function getUInt32Buf(index: number): Buffer {
  const buf = Buffer.alloc(4, 0)
  buf.writeUInt32LE(index)
  return buf
}

export function getUInt64Buf(amount: bigint | number): Buffer {
  const buf = Buffer.alloc(8, 0)
  buf.writeBigUInt64LE(BigInt(amount))
  return buf
}

export function getTxIdBuf(txid: string): Buffer {
  return Buffer.from(txid, 'hex').reverse()
}

export function getOutpoint(txid: string, index: number): Buffer {
  return Buffer.concat([getTxIdBuf(txid), getUInt32Buf(index)])
}

export function writeVarint(buf: Buffer): Buffer {
  const n = buf.length
  let header: Buffer
  if (n < 0xfd) {
    header = getUInt8Buf(n)
  } else if (n < 0x10000) {
    header = Buffer.concat([Buffer.from('fd', 'hex'), getUInt16Buf(n)])
  } else if (n < 0x100000000) {
    header = Buffer.concat([Buffer.from('fe', 'hex'), getUInt32Buf(n)])
  } else {
    header = Buffer.concat([Buffer.from('ff', 'hex'), getUInt64Buf(n)])
  }
  return Buffer.concat([header, buf])
}

export function buildOutput(outputScriptBuf: Buffer, outputSatoshis: number | bigint): Buffer {
  return Buffer.concat([getUInt64Buf(outputSatoshis), writeVarint(outputScriptBuf)])
}

export function getOpPushDataLen(dataLen: number): number {
  if (dataLen <= 75) {
    return 1
  } else if (dataLen <= 255) {
    return 2
  } else if (dataLen <= 65535) {
    return 3
  } else {
    return 5
  }
}

export function buildScriptData(data: Buffer): Buffer {
  const res = Buffer.concat([data, getUInt32Buf(0), getUInt8Buf(255)])
  const pushDataLen = getOpPushDataLen(res.length)
  res.writeUInt32LE(pushDataLen + data.length, data.length)
  return res
}

export function hash160(buf: Buffer): Buffer {
  return mvc.crypto.Hash.sha256ripemd160(buf)
}

export function sha256(buf: Buffer): Buffer {
  return mvc.crypto.Hash.sha256(buf)
}

export function hash256(buf: Buffer): Buffer {
  return mvc.crypto.Hash.sha256sha256(buf)
}

export function getTxidInfo(tx: mvc.Transaction) {
  const writer = new mvc.encoding.BufferWriter()
  writer.writeUInt32LE(tx.version)
  writer.writeUInt32LE(tx.nLockTime)
  writer.writeUInt32LE(tx.inputs.length)
  writer.writeUInt32LE(tx.outputs.length)

  const inputWriter = new mvc.encoding.BufferWriter()
  const inputWriter2 = new mvc.encoding.BufferWriter()
  for (const input of tx.inputs) {
    inputWriter.writeReverse(input.prevTxId)
    inputWriter.writeUInt32LE(input.outputIndex)
    inputWriter.writeUInt32LE(input.sequenceNumber)
    inputWriter2.write(mvc.crypto.Hash.sha256(input.script.toBuffer()))
  }
  const inputHashProof = inputWriter.toBuffer()
  writer.write(mvc.crypto.Hash.sha256(inputHashProof))
  writer.write(mvc.crypto.Hash.sha256(inputWriter2.toBuffer()))

  const outputWriter = new mvc.encoding.BufferWriter()
  for (const output of tx.outputs) {
    outputWriter.writeUInt64LEBN(output.satoshisBN)
    outputWriter.write(mvc.crypto.Hash.sha256(output.script.toBuffer()))
  }
  const outputHashProof = outputWriter.toBuffer()
  writer.write(mvc.crypto.Hash.sha256(outputHashProof))

  return {
    txHeader: writer.toBuffer().toString('hex'),
    inputHashProof: inputHashProof.toString('hex'),
    outputHashProof: outputHashProof.toString('hex'),
  }
}

export function getTxInputProof(tx: mvc.Transaction, inputIndex: number) {
  const info = getTxidInfo(tx)
  const txHeader = new Bytes(info.txHeader)
  const input = tx.inputs[inputIndex]
  const res = {
    hashProof: new Bytes(info.inputHashProof),
    txHash: new Bytes(Buffer.from(input.prevTxId, 'hex').reverse().toString('hex')),
    outputIndexBytes: new Bytes(getUInt32Buf(input.outputIndex).toString('hex')),
    sequenceBytes: new Bytes(getUInt32Buf(input.sequenceNumber).toString('hex')),
  }
  return [res, txHeader] as const
}

export function getTxOutputProof(tx: mvc.Transaction, outputIndex: number, emptyScriptHash = false) {
  const info = getTxidInfo(tx)
  const output = tx.outputs[outputIndex]
  return {
    txHeader: new Bytes(info.txHeader),
    hashProof: new Bytes(info.outputHashProof),
    satoshiBytes: new Bytes(getUInt64Buf(output.satoshis).toString('hex')),
    scriptHash: emptyScriptHash
      ? new Bytes('')
      : new Bytes(mvc.crypto.Hash.sha256(output.script.toBuffer()).toString('hex')),
  }
}

export function getEmptyTxOutputProof() {
  return {
    txHeader: new Bytes(''),
    hashProof: new Bytes(''),
    satoshiBytes: new Bytes(''),
    scriptHash: new Bytes(''),
  }
}

/**
 * Compute SigHash preimage automatically handling OP_CODESEPARATOR (0xab).
 * Mainnet MetaContract TokenUnlockContractCheck contracts include OP_CODESEPARATOR
 * (subScript(0) returns the post-OCS tail), while contracts without OP_CODESEPARATOR
 * return the full lockingScript unchanged.
 */
/**
 * Normalize a Script-like value (mvc.Script, another mvc-lib copy's Script, Buffer, or hex string)
 * into this module's canonical mvc.Script instance so cross-package mvc-lib copies never throw
 * `TypeError: Invalid argument type: script`.
 */
export function normalizeScript(script: any): mvc.Script {
  if (script instanceof mvc.Script) return script
  if (Buffer.isBuffer(script)) return mvc.Script.fromBuffer(script)
  if (typeof script === 'string') return mvc.Script.fromHex(script)
  if (script && typeof script.toBuffer === 'function') {
    return mvc.Script.fromBuffer(script.toBuffer())
  }
  throw new TypeError('normalizeScript: unsupported script object')
}

export function getPreimageAutoOcs(
  tx: mvc.Transaction,
  lockingScript: any,
  satoshis: number,
  inputIndex: number,
  sighashType = SIG_HASH_ALL
) {
  const norm = normalizeScript(lockingScript)
  const scriptForPreimage =
    typeof (norm as any).subScript === 'function'
      ? (norm as any).subScript(0)
      : norm
  return getPreimage(tx, scriptForPreimage, satoshis, inputIndex, sighashType)
}

export function addTxInput(
  tx: mvc.Transaction,
  prevTxId: string,
  prevTxOutputIndex: number,
  lockingScript: any,
  utxoSatoshis: number,
  p2pkh = false
): number {
  const norm = normalizeScript(lockingScript)
  const idx = tx.inputs.length
  if (p2pkh) {
    tx.addInput(
      new mvc.Transaction.Input.PublicKeyHash({
        output: new mvc.Transaction.Output({
          script: norm,
          satoshis: utxoSatoshis,
        }),
        prevTxId,
        outputIndex: prevTxOutputIndex,
        script: mvc.Script.empty(),
      })
    )
  } else {
    tx.addInput(
      new mvc.Transaction.Input({
        prevTxId,
        outputIndex: prevTxOutputIndex,
        script: '',
      }),
      norm,
      utxoSatoshis
    )
  }
  return idx
}

export function addTxOutput(
  tx: mvc.Transaction,
  lockingScript: any,
  outputSatoshis: number
): number {
  const norm = normalizeScript(lockingScript)
  const idx = tx.outputs.length
  tx.addOutput(
    new mvc.Transaction.Output({
      script: norm,
      satoshis: outputSatoshis,
    })
  )
  return idx
}

export function signP2PKHInput(
  tx: mvc.Transaction,
  privKey: mvc.PrivateKey,
  inputIndex: number,
  sighashType = SIG_HASH_ALL
): void {
  const sigs = (tx.inputs[inputIndex] as any).getSignatures(tx, privKey, inputIndex, sighashType)
  if (!sigs || sigs.length === 0) {
    throw new Error(`signP2PKHInput: failed to sign input ${inputIndex} (pubkey hash mismatch?)`)
  }
  ;(tx.inputs[inputIndex] as any).addSignature(tx, sigs[0])
}

/**
 * Attach a DER+sighashType signature returned by Metalet `window.metaidwallet.signTransaction()`
 * to a P2PKH input without modifying any transaction outputs.
 *
 * Metalet's `signature.sig` is already formatted as `DER || sighashTypeByte` (e.g. ending in `41`).
 */
export function attachMetaletP2PKHSig(
  tx: mvc.Transaction,
  inputIndex: number,
  pubKeyHex: string,
  sigHex: string
): void {
  const sigBuf = Buffer.from(sigHex, 'hex')
  if (sigBuf.length < 8) {
    throw new Error(`attachMetaletP2PKHSig: invalid signature hex length ${sigBuf.length}`)
  }
  const pubBuf = Buffer.from(pubKeyHex, 'hex')
  if (pubBuf.length !== 33 && pubBuf.length !== 65) {
    throw new Error(`attachMetaletP2PKHSig: invalid pubkey length ${pubBuf.length}`)
  }
  const scriptSig = new mvc.Script().add(sigBuf).add(pubBuf)
  tx.inputs[inputIndex].setScript(scriptSig)
}

/**
 * Estimate serialized transaction byte length, normalizing unsigned or short-DER P2PKH
 * inputs to worst-case 107 bytes (73B DER+sighash + 33B compressed pubkey + push opcodes).
 */
export function estimateTxSizeNormalized(tx: mvc.Transaction): number {
  const rawLen = tx.toBuffer().length
  let delta = 0
  for (const input of tx.inputs) {
    const outScript = input.output && input.output.script
    if (outScript && typeof outScript.isPublicKeyHashOut === 'function' && outScript.isPublicKeyHashOut()) {
      const curScriptLen = input.script ? input.script.toBuffer().length : 0
      if (curScriptLen < 107) {
        delta += 107 - curScriptLen
      }
    }
  }
  return rawLen + delta
}
