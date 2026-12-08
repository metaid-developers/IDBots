import * as ProtoHeader from './protoheader'
import * as Common from './mrc721Common'
import { mvc } from 'mvc-scrypt'
import { MRC721_SELL_SPACE_SCRIPT_CODE_HASH } from './mrc721Artifacts'

/**
 * Mrc721SellSpaceProto - Fixed 91-byte OP_RETURN data tail for Mrc721SellForSpace.
 *
 * Body field order (front -> back):
 *   salt(8) | feeAmount(u64le) | feeAddr(20) | priceSats(u64le) | sellerAddr(20)
 *   | protoVersion(u32le=1) | protoType(u32le=104) | 'metacontract'(12)
 */
export const PROTO_TYPE = 104
export const PROTO_VERSION = 1

export const DUST_LIMIT = 546
export const MAX_UINT64 = BigInt('18446744073709551615')
export const MAX_SPACE_SATS = BigInt('2100000000000000') // 21,000,000 SPACE
export const SALT_LEN = 8
export const OP_PUSH_LEN = 2

export const SELLER_ADDR_OFFSET = ProtoHeader.PROTO_HEADER_OFFSET + ProtoHeader.ADDRESS_LEN // 45
export const PRICE_SATS_OFFSET = SELLER_ADDR_OFFSET + ProtoHeader.AMOUNT_LEN                // 53
export const FEE_ADDR_OFFSET = PRICE_SATS_OFFSET + ProtoHeader.ADDRESS_LEN                  // 73
export const FEE_AMOUNT_OFFSET = FEE_ADDR_OFFSET + ProtoHeader.AMOUNT_LEN                   // 81
export const SALT_OFFSET = FEE_AMOUNT_OFFSET + SALT_LEN                                     // 89

export const RAW_DATA_LEN = SALT_OFFSET                                                     // 89
export const DATA_LEN = RAW_DATA_LEN + OP_PUSH_LEN                                          // 91

export const NULL_ADDRESS = Buffer.alloc(20, 0)
export const DATA_TAIL = Buffer.from('56000000ff', 'hex')

// Canonical hash160(scriptCode + OP_RETURN) of compiled hardened Mrc721SellForSpace (zero constructor params).
export const SCRIPT_CODE_HASH = MRC721_SELL_SPACE_SCRIPT_CODE_HASH

export interface Mrc721SellSpaceData {
  salt: Buffer          // 8 bytes
  feeAmount: bigint     // u64 SPACE sats (0 iff feeAddr is NULL_ADDRESS; >= 546 iff feeAddr != NULL_ADDRESS)
  feeAddr: Buffer       // 20 bytes (NULL_ADDRESS iff feeAmount == 0)
  priceSats: bigint     // u64 SPACE sats paid to seller (>= 546)
  sellerAddr: Buffer    // 20 bytes (non-zero P2PKH hash160)
}

function validateFeeFields(feeAddr: Buffer, feeAmount: bigint, priceSats: bigint): void {
  if (feeAmount < BigInt(0) || feeAmount > MAX_SPACE_SATS) {
    throw new Error('feeAmount out of SPACE supply bounds')
  }
  const isZeroAddr = feeAddr.equals(NULL_ADDRESS)
  if (isZeroAddr) {
    if (feeAmount !== BigInt(0)) {
      throw new Error('feeAmount must be 0 when feeAddr is NULL_ADDRESS')
    }
  } else {
    if (feeAmount < BigInt(DUST_LIMIT)) {
      throw new Error(`feeAmount must be >= ${DUST_LIMIT} when feeAddr is non-zero`)
    }
    if (priceSats + feeAmount > MAX_SPACE_SATS) {
      throw new Error('priceSats + feeAmount exceeds MAX_SPACE_SATS')
    }
  }
}

export function buildMrc721SellSpaceDataPart(d: Mrc721SellSpaceData): Buffer {
  if (d.salt.length !== SALT_LEN) throw new Error('salt must be 8 bytes')
  if (d.sellerAddr.length !== 20) throw new Error('sellerAddr must be 20 bytes')
  if (d.feeAddr.length !== 20) throw new Error('feeAddr must be 20 bytes')
  if (d.sellerAddr.equals(NULL_ADDRESS)) throw new Error('sellerAddr cannot be zero/burn address')
  if (d.priceSats < BigInt(DUST_LIMIT) || d.priceSats > MAX_SPACE_SATS) {
    throw new Error(`priceSats must be between ${DUST_LIMIT} and MAX_SPACE_SATS`)
  }
  validateFeeFields(d.feeAddr, d.feeAmount, d.priceSats)

  const body = Buffer.concat([
    d.salt,
    Common.getUInt64Buf(d.feeAmount),
    d.feeAddr,
    Common.getUInt64Buf(d.priceSats),
    d.sellerAddr,
    Common.getUInt32Buf(PROTO_VERSION),
    Common.getUInt32Buf(PROTO_TYPE),
    ProtoHeader.PROTO_FLAG,
  ])
  const dataPart = Common.buildScriptData(body)
  if (dataPart.length !== RAW_DATA_LEN) {
    throw new Error(`Mrc721SellSpaceProto dataPart length mismatch: got ${dataPart.length}, expected ${RAW_DATA_LEN}`)
  }
  return dataPart
}

export function parseMrc721SellSpaceScript(script: Buffer): Mrc721SellSpaceData {
  const slen = script.length
  if (slen <= DATA_LEN + 1) throw new Error('script too short for Mrc721SellSpaceProto')
  if (
    script[slen - DATA_LEN - 1] !== 0x6a ||
    script[slen - DATA_LEN] !== 0x4c ||
    script[slen - DATA_LEN + 1] !== RAW_DATA_LEN
  ) {
    throw new Error('invalid Mrc721SellSpaceProto OP_RETURN/OP_PUSHDATA1 envelope')
  }
  if (!script.subarray(slen - ProtoHeader.DATA_VERSION_LEN).equals(DATA_TAIL)) {
    throw new Error('invalid Mrc721SellSpaceProto dataVersion trailer')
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
    throw new Error('invalid Mrc721SellSpaceProto header')
  }
  const data: Mrc721SellSpaceData = {
    salt: Buffer.from(script.subarray(slen - SALT_OFFSET, slen - FEE_AMOUNT_OFFSET)),
    feeAmount: script.readBigUInt64LE(slen - FEE_AMOUNT_OFFSET),
    feeAddr: Buffer.from(script.subarray(slen - FEE_ADDR_OFFSET, slen - PRICE_SATS_OFFSET)),
    priceSats: script.readBigUInt64LE(slen - PRICE_SATS_OFFSET),
    sellerAddr: Buffer.from(script.subarray(slen - SELLER_ADDR_OFFSET, slen - ProtoHeader.PROTO_HEADER_OFFSET)),
  }
  if (data.sellerAddr.equals(NULL_ADDRESS)) {
    throw new Error('Mrc721SellSpaceProto zero sellerAddr')
  }
  if (data.priceSats < BigInt(DUST_LIMIT) || data.priceSats > MAX_SPACE_SATS) {
    throw new Error('Mrc721SellSpaceProto priceSats out of SPACE supply bounds')
  }
  validateFeeFields(data.feeAddr, data.feeAmount, data.priceSats)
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
 * Verify that `script` has the exact canonical Mrc721SellForSpace codeHash and a valid
 * Proto-104 data tail. Zero constructor parameters means no contract instantiation is needed.
 */
export function verifyMrc721SellSpaceScript(
  script: Buffer,
  expectedCodeHashHex: string = SCRIPT_CODE_HASH
): Mrc721SellSpaceData {
  const data = parseMrc721SellSpaceScript(script)
  const actualCodeHash = getScriptCodeHash(script).toString('hex')
  if (actualCodeHash !== expectedCodeHashHex.toLowerCase()) {
    throw new Error(`Mrc721SellForSpace codeHash mismatch: got ${actualCodeHash}, expected ${expectedCodeHashHex}`)
  }
  return data
}
