import * as ProtoHeader from './protoheader'
import * as Common from './mrc721Common'
import { mvc, Ripemd160, Bytes, Sha256 } from 'mvc-scrypt'

/**
 * TokenBuyMrc721Proto - Optional 211-byte OP_RETURN metadata tail appended to
 * TokenBuyForMrc721 so wallets/indexers can inspect and recover FT deposit UTXOs.
 *
 * Body field order (front -> back):
 *   salt(8) | buyerAddr(20) | sellerAddr(20) | feeAddr(20)
 *   | tokenCodeHash(20) | tokenID(20)
 *   | listingTxid(32, wire byte order) | listingVout(u32le)
 *   | itemSats(u64le) | expectedHashOutputs(32)
 *   | protoVersion(u32le=1) | protoType(u32le=106) | 'metacontract'(12)
 */
export const PROTO_TYPE = 106
export const PROTO_VERSION = 1

export const DUST_LIMIT = 546
export const SALT_LEN = 8
export const OP_PUSH_LEN = 2

export const EXPECTED_HASH_OUTPUTS_OFFSET = ProtoHeader.PROTO_HEADER_OFFSET + 32               // 57
export const ITEM_SATS_OFFSET = EXPECTED_HASH_OUTPUTS_OFFSET + ProtoHeader.AMOUNT_LEN          // 65
export const LISTING_VOUT_OFFSET = ITEM_SATS_OFFSET + 4                                        // 69
export const LISTING_TXID_OFFSET = LISTING_VOUT_OFFSET + 32                                    // 101
export const TOKEN_ID_OFFSET = LISTING_TXID_OFFSET + ProtoHeader.UNIQUE_ID_LEN                 // 121
export const TOKEN_CODE_HASH_OFFSET = TOKEN_ID_OFFSET + ProtoHeader.HASH_LEN                   // 141
export const FEE_ADDR_OFFSET = TOKEN_CODE_HASH_OFFSET + ProtoHeader.ADDRESS_LEN                // 161
export const SELLER_ADDR_OFFSET = FEE_ADDR_OFFSET + ProtoHeader.ADDRESS_LEN                    // 181
export const BUYER_ADDR_OFFSET = SELLER_ADDR_OFFSET + ProtoHeader.ADDRESS_LEN                  // 201
export const SALT_OFFSET = BUYER_ADDR_OFFSET + SALT_LEN                                        // 209

export const RAW_DATA_LEN = SALT_OFFSET                                                        // 209
export const DATA_LEN = RAW_DATA_LEN + OP_PUSH_LEN                                             // 211

export const NULL_ADDRESS = Buffer.alloc(20, 0)
export const DATA_TAIL = Buffer.from('ce000000ff', 'hex')

export interface TokenBuyMrc721Data {
  salt: Buffer                 // 8 bytes
  buyerAddr: Buffer            // 20 bytes
  sellerAddr: Buffer           // 20 bytes
  feeAddr: Buffer              // 20 bytes (NULL_ADDRESS if no fee)
  tokenCodeHash: Buffer        // 20 bytes
  tokenID: Buffer              // 20 bytes
  listingTxid: Buffer          // 32 bytes, internal wire byte order
  listingVout: number          // u32
  itemSats: bigint             // u64 (>= 546)
  expectedHashOutputs: Buffer  // 32 bytes
}

export function buildTokenBuyMrc721DataPart(d: TokenBuyMrc721Data): Buffer {
  if (d.salt.length !== SALT_LEN) throw new Error('salt must be 8 bytes')
  for (const [name, buf] of [
    ['buyerAddr', d.buyerAddr],
    ['sellerAddr', d.sellerAddr],
    ['feeAddr', d.feeAddr],
    ['tokenCodeHash', d.tokenCodeHash],
    ['tokenID', d.tokenID],
  ] as [string, Buffer][]) {
    if (buf.length !== 20) throw new Error(`${name} must be 20 bytes`)
  }
  if (d.listingTxid.length !== 32) throw new Error('listingTxid must be 32 bytes (internal byte order)')
  if (d.expectedHashOutputs.length !== 32) throw new Error('expectedHashOutputs must be 32 bytes')
  if (d.buyerAddr.equals(NULL_ADDRESS)) throw new Error('buyerAddr cannot be zero/burn address')
  if (d.sellerAddr.equals(NULL_ADDRESS)) throw new Error('sellerAddr cannot be zero/burn address')
  if (d.tokenID.equals(NULL_ADDRESS)) throw new Error('tokenID cannot be zero')
  if (d.tokenCodeHash.equals(NULL_ADDRESS)) throw new Error('tokenCodeHash cannot be zero')
  if (d.itemSats < BigInt(DUST_LIMIT)) throw new Error(`itemSats must be >= ${DUST_LIMIT}`)

  const body = Buffer.concat([
    d.salt,
    d.buyerAddr,
    d.sellerAddr,
    d.feeAddr,
    d.tokenCodeHash,
    d.tokenID,
    d.listingTxid,
    Common.getUInt32Buf(d.listingVout),
    Common.getUInt64Buf(d.itemSats),
    d.expectedHashOutputs,
    Common.getUInt32Buf(PROTO_VERSION),
    Common.getUInt32Buf(PROTO_TYPE),
    ProtoHeader.PROTO_FLAG,
  ])
  const dataPart = Common.buildScriptData(body)
  if (dataPart.length !== RAW_DATA_LEN) {
    throw new Error(`TokenBuyMrc721Proto dataPart length mismatch: got ${dataPart.length}, expected ${RAW_DATA_LEN}`)
  }
  return dataPart
}

export function parseTokenBuyMrc721Script(script: Buffer): TokenBuyMrc721Data {
  const slen = script.length
  if (slen <= DATA_LEN + 1) throw new Error('script too short for TokenBuyMrc721Proto')
  if (
    script[slen - DATA_LEN - 1] !== 0x6a ||
    script[slen - DATA_LEN] !== 0x4c ||
    script[slen - DATA_LEN + 1] !== RAW_DATA_LEN
  ) {
    throw new Error('invalid TokenBuyMrc721Proto OP_RETURN/OP_PUSHDATA1 envelope')
  }
  if (!script.subarray(slen - ProtoHeader.DATA_VERSION_LEN).equals(DATA_TAIL)) {
    throw new Error('invalid TokenBuyMrc721Proto dataVersion trailer')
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
    throw new Error('invalid TokenBuyMrc721Proto header')
  }
  const data: TokenBuyMrc721Data = {
    salt: Buffer.from(script.subarray(slen - SALT_OFFSET, slen - BUYER_ADDR_OFFSET)),
    buyerAddr: Buffer.from(script.subarray(slen - BUYER_ADDR_OFFSET, slen - SELLER_ADDR_OFFSET)),
    sellerAddr: Buffer.from(script.subarray(slen - SELLER_ADDR_OFFSET, slen - FEE_ADDR_OFFSET)),
    feeAddr: Buffer.from(script.subarray(slen - FEE_ADDR_OFFSET, slen - TOKEN_CODE_HASH_OFFSET)),
    tokenCodeHash: Buffer.from(script.subarray(slen - TOKEN_CODE_HASH_OFFSET, slen - TOKEN_ID_OFFSET)),
    tokenID: Buffer.from(script.subarray(slen - TOKEN_ID_OFFSET, slen - LISTING_TXID_OFFSET)),
    listingTxid: Buffer.from(script.subarray(slen - LISTING_TXID_OFFSET, slen - LISTING_VOUT_OFFSET)),
    listingVout: script.readUInt32LE(slen - LISTING_VOUT_OFFSET),
    itemSats: script.readBigUInt64LE(slen - ITEM_SATS_OFFSET),
    expectedHashOutputs: Buffer.from(script.subarray(slen - EXPECTED_HASH_OUTPUTS_OFFSET, slen - ProtoHeader.PROTO_HEADER_OFFSET)),
  }
  if (data.buyerAddr.equals(NULL_ADDRESS)) throw new Error('TokenBuyMrc721Proto zero buyerAddr')
  if (data.sellerAddr.equals(NULL_ADDRESS)) throw new Error('TokenBuyMrc721Proto zero sellerAddr')
  if (data.tokenID.equals(NULL_ADDRESS)) throw new Error('TokenBuyMrc721Proto zero tokenID')
  if (data.tokenCodeHash.equals(NULL_ADDRESS)) throw new Error('TokenBuyMrc721Proto zero tokenCodeHash')
  if (data.itemSats < BigInt(DUST_LIMIT)) throw new Error('TokenBuyMrc721Proto itemSats below dust limit')
  return data
}

export function verifyTokenBuyMrc721Script(
  script: Buffer,
  TokenBuyForMrc721Class: any,
  unlockCheckCodeHashes: Buffer[]
): TokenBuyMrc721Data {
  const d = parseTokenBuyMrc721Script(script)
  if (unlockCheckCodeHashes.length !== 2) throw new Error('unlockCheckCodeHashes must have length 2')
  const listingOutpoint = Buffer.concat([d.listingTxid, Common.getUInt32Buf(d.listingVout)])
  const inst = new TokenBuyForMrc721Class(
    new Ripemd160(d.buyerAddr.toString('hex')),
    new Bytes(listingOutpoint.toString('hex')),
    new Bytes(d.tokenID.toString('hex')),
    new Bytes(d.tokenCodeHash.toString('hex')),
    new Ripemd160(d.sellerAddr.toString('hex')),
    new Ripemd160(d.feeAddr.toString('hex')),
    d.itemSats,
    new Sha256(d.expectedHashOutputs.toString('hex')),
    unlockCheckCodeHashes.map((h) => new Bytes(h.toString('hex'))),
    new Bytes(d.salt.toString('hex'))
  )
  inst.setDataPart(buildTokenBuyMrc721DataPart(d).toString('hex'))
  if (!inst.lockingScript.toBuffer().equals(script)) {
    throw new Error('verifyTokenBuyMrc721Script failed: rebuilt script != provided script')
  }
  return d
}

export function getScriptHash(script: Buffer): Buffer {
  return mvc.crypto.Hash.sha256ripemd160(script)
}
