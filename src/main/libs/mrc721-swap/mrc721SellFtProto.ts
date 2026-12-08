import * as ProtoHeader from './protoheader'
import * as Common from './mrc721Common'
import { mvc } from 'mvc-scrypt'
import { MRC721_SELL_FT_SCRIPT_CODE_HASH } from './mrc721Artifacts'

/**
 * Mrc721SellFtProto - Fixed 131-byte OP_RETURN data tail for Mrc721SellForToken.
 *
 * Body field order (front -> back):
 *   salt(8) | feeAmount(u64le) | feeAddr(20) | tokenAmount(u64le)
 *   | tokenCodeHash(20) | tokenID(20) | sellerAddr(20)
 *   | protoVersion(u32le=1) | protoType(u32le=105) | 'metacontract'(12)
 */
export const PROTO_TYPE = 105
export const PROTO_VERSION = 1

export const DUST_LIMIT = 546
export const MAX_UINT64 = BigInt('18446744073709551615')
export const SALT_LEN = 8
export const OP_PUSH_LEN = 2

export const SELLER_ADDR_OFFSET = ProtoHeader.PROTO_HEADER_OFFSET + ProtoHeader.ADDRESS_LEN // 45
export const TOKEN_ID_OFFSET = SELLER_ADDR_OFFSET + ProtoHeader.UNIQUE_ID_LEN               // 65
export const TOKEN_CODE_HASH_OFFSET = TOKEN_ID_OFFSET + ProtoHeader.HASH_LEN                // 85
export const TOKEN_AMOUNT_OFFSET = TOKEN_CODE_HASH_OFFSET + ProtoHeader.AMOUNT_LEN          // 93
export const FEE_ADDR_OFFSET = TOKEN_AMOUNT_OFFSET + ProtoHeader.ADDRESS_LEN                // 113
export const FEE_AMOUNT_OFFSET = FEE_ADDR_OFFSET + ProtoHeader.AMOUNT_LEN                   // 121
export const SALT_OFFSET = FEE_AMOUNT_OFFSET + SALT_LEN                                     // 129

export const RAW_DATA_LEN = SALT_OFFSET                                                     // 129
export const DATA_LEN = RAW_DATA_LEN + OP_PUSH_LEN                                          // 131

export const NULL_ADDRESS = Buffer.alloc(20, 0)
export const DATA_TAIL = Buffer.from('7e000000ff', 'hex')

// Canonical hash160(scriptCode + OP_RETURN) of compiled hardened Mrc721SellForToken (zero constructor params).
export const SCRIPT_CODE_HASH = MRC721_SELL_FT_SCRIPT_CODE_HASH

export interface Mrc721SellFtData {
  salt: Buffer          // 8 bytes
  feeAmount: bigint     // u64 FT base units (0 iff feeAddr is NULL_ADDRESS; > 0 iff feeAddr != NULL_ADDRESS)
  feeAddr: Buffer       // 20 bytes (NULL_ADDRESS iff feeAmount == 0)
  tokenAmount: bigint   // u64 FT base units paid to seller (> 0)
  tokenCodeHash: Buffer // 20 bytes
  tokenID: Buffer       // 20 bytes
  sellerAddr: Buffer    // 20 bytes (non-zero P2PKH hash160)
}

function validateFtFeeFields(feeAddr: Buffer, feeAmount: bigint): void {
  if (feeAmount < BigInt(0) || feeAmount > MAX_UINT64) {
    throw new Error('feeAmount out of uint64 bounds')
  }
  const isZeroAddr = feeAddr.equals(NULL_ADDRESS)
  if (isZeroAddr) {
    if (feeAmount !== BigInt(0)) {
      throw new Error('feeAmount must be 0 when feeAddr is NULL_ADDRESS')
    }
  } else {
    if (feeAmount <= BigInt(0)) {
      throw new Error('feeAmount must be > 0 when feeAddr is non-zero (prevents TokenBuyForMrc721 deadlock)')
    }
  }
}

export function buildMrc721SellFtDataPart(d: Mrc721SellFtData): Buffer {
  if (d.salt.length !== SALT_LEN) throw new Error('salt must be 8 bytes')
  for (const [name, buf] of [
    ['sellerAddr', d.sellerAddr],
    ['tokenID', d.tokenID],
    ['tokenCodeHash', d.tokenCodeHash],
    ['feeAddr', d.feeAddr],
  ] as [string, Buffer][]) {
    if (buf.length !== 20) throw new Error(`${name} must be 20 bytes`)
  }
  if (d.sellerAddr.equals(NULL_ADDRESS)) throw new Error('sellerAddr cannot be zero/burn address')
  if (d.tokenID.equals(NULL_ADDRESS)) throw new Error('tokenID cannot be zero')
  if (d.tokenCodeHash.equals(NULL_ADDRESS)) throw new Error('tokenCodeHash cannot be zero')
  if (d.tokenAmount <= BigInt(0) || d.tokenAmount > MAX_UINT64) {
    throw new Error('tokenAmount must be positive uint64')
  }
  validateFtFeeFields(d.feeAddr, d.feeAmount)

  const body = Buffer.concat([
    d.salt,
    Common.getUInt64Buf(d.feeAmount),
    d.feeAddr,
    Common.getUInt64Buf(d.tokenAmount),
    d.tokenCodeHash,
    d.tokenID,
    d.sellerAddr,
    Common.getUInt32Buf(PROTO_VERSION),
    Common.getUInt32Buf(PROTO_TYPE),
    ProtoHeader.PROTO_FLAG,
  ])
  const dataPart = Common.buildScriptData(body)
  if (dataPart.length !== RAW_DATA_LEN) {
    throw new Error(`Mrc721SellFtProto dataPart length mismatch: got ${dataPart.length}, expected ${RAW_DATA_LEN}`)
  }
  return dataPart
}

export function parseMrc721SellFtScript(script: Buffer): Mrc721SellFtData {
  const slen = script.length
  if (slen <= DATA_LEN + 1) throw new Error('script too short for Mrc721SellFtProto')
  if (
    script[slen - DATA_LEN - 1] !== 0x6a ||
    script[slen - DATA_LEN] !== 0x4c ||
    script[slen - DATA_LEN + 1] !== RAW_DATA_LEN
  ) {
    throw new Error('invalid Mrc721SellFtProto OP_RETURN/OP_PUSHDATA1 envelope')
  }
  if (!script.subarray(slen - ProtoHeader.DATA_VERSION_LEN).equals(DATA_TAIL)) {
    throw new Error('invalid Mrc721SellFtProto dataVersion trailer')
  }
  const expectedHeader = Buffer.concat([
    Common.getUInt32Buf(PROTO_VERSION),
    Common.getUInt32Buf(PROTO_TYPE),
    ProtoHeader.PROTO_FLAG,
  ])
  const actualHeader = script.subarray(
    slen - ProtoHeader.PROTO_HEADER_OFFSET,
    slen - ProtoHeader.PROTO_HEADER_OFFSET + ProtoHeader.HEADER_LEN
  )
  if (!actualHeader.equals(expectedHeader)) {
    throw new Error('invalid Mrc721SellFtProto header')
  }
  const data: Mrc721SellFtData = {
    salt: Buffer.from(script.subarray(slen - SALT_OFFSET, slen - FEE_AMOUNT_OFFSET)),
    feeAmount: script.readBigUInt64LE(slen - FEE_AMOUNT_OFFSET),
    feeAddr: Buffer.from(script.subarray(slen - FEE_ADDR_OFFSET, slen - TOKEN_AMOUNT_OFFSET)),
    tokenAmount: script.readBigUInt64LE(slen - TOKEN_AMOUNT_OFFSET),
    tokenCodeHash: Buffer.from(script.subarray(slen - TOKEN_CODE_HASH_OFFSET, slen - TOKEN_ID_OFFSET)),
    tokenID: Buffer.from(script.subarray(slen - TOKEN_ID_OFFSET, slen - SELLER_ADDR_OFFSET)),
    sellerAddr: Buffer.from(script.subarray(slen - SELLER_ADDR_OFFSET, slen - ProtoHeader.PROTO_HEADER_OFFSET)),
  }
  if (data.sellerAddr.equals(NULL_ADDRESS)) {
    throw new Error('Mrc721SellFtProto zero sellerAddr')
  }
  if (data.tokenID.equals(NULL_ADDRESS)) {
    throw new Error('Mrc721SellFtProto zero tokenID')
  }
  if (data.tokenCodeHash.equals(NULL_ADDRESS)) {
    throw new Error('Mrc721SellFtProto zero tokenCodeHash')
  }
  if (data.tokenAmount <= BigInt(0)) {
    throw new Error('Mrc721SellFtProto non-positive tokenAmount')
  }
  validateFtFeeFields(data.feeAddr, data.feeAmount)
  return data
}

export function getScriptCode(script: Buffer): Buffer {
  return script.subarray(0, script.length - DATA_LEN)
}

export function getScriptCodeHash(script: Buffer): Buffer {
  return mvc.crypto.Hash.sha256ripemd160(getScriptCode(script))
}

export function getContractAddress(script: Buffer): string {
  return `contract:${mvc.crypto.Hash.sha256ripemd160(script).toString('hex')}`
}

/**
 * Verify that `script` has the exact canonical Mrc721SellForToken codeHash and a valid
 * Proto-105 data tail. Zero constructor parameters means no contract instantiation is needed.
 */
export function verifyMrc721SellFtScript(
  script: Buffer,
  expectedCodeHashHex: string = SCRIPT_CODE_HASH
): Mrc721SellFtData {
  const data = parseMrc721SellFtScript(script)
  const actualCodeHash = getScriptCodeHash(script).toString('hex')
  if (actualCodeHash !== expectedCodeHashHex.toLowerCase()) {
    throw new Error(`Mrc721SellForToken codeHash mismatch: got ${actualCodeHash}, expected ${expectedCodeHashHex}`)
  }
  return data
}
