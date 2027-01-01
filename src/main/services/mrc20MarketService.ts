/**
 * Mrc20MarketService — native IDBots execution engine for `metaid.market`
 * BTC MRC-20 & ID-Coin trading, listing, cancellation, minting, and redeeming.
 *
 * Security & correctness invariants:
 * - Pre-sign taker PSBT verification (`validateTakerPsbt`):
 *     - input[1] MUST match `order.utxoId`
 *     - seller payout output MUST match `order.sellerAddress` & exact `BigInt(order.priceAmount)`
 *     - buyer asset output (>= 546 sats) MUST be present
 *     - total buyer outlay MUST be <= `maxPriceSats` when specified
 * - Payment UTXO selection ALWAYS excludes `< 1000 sat` carrier outputs AND
 *   all known MRC-20 carrier UTXO outpoints (`excludeUtxoIds` forwarded into
 *   UTXO filtering).
 * - Maker PSBTs strictly follow the live metaid.market contract:
 *     - SegWit (P2WPKH): 1 input + 1 output
 *     - Legacy (P2PKH): 2 inputs (unsigned real padding UTXO + signed asset
 *       UTXO with SIGHASH_SINGLE|ANYONECANPAY) + 2 outputs
 * - Local SQLite `ft_active_orders` is updated on list & cancel so
 *   `TokenOrderWatcher` tracks passive fills automatically.
 */

import * as bitcoin from 'bitcoinjs-lib';
import Decimal from 'decimal.js';
import { SignType, type BtcWallet } from '@metalet/utxo-wallet-service';
import type { MetabotStore } from '../metabotStore';
import type { SqliteDatabase } from '../sqliteTypes';
import { openMetabotBtcWallet } from './btcPartialSign';
import { fetchBtcTxHex, fetchBtcUtxos, type BtcUTXO } from '../libs/btcApi';
import { assertChainWriteAllowed } from '../libs/runtimeDataPaths';
import {
  Mrc20MarketClient,
  type Mrc20AddressUtxoRow,
  type Mrc20MarketOrderRow,
  type Mrc20SessionSigner,
  type Mrc20TokenItem,
} from './mrc20MarketClient';
import {
  markFtOrdersCanceledByOutpoint,
  registerFtActiveOrder,
  updateFtOrderStatus,
} from './ftOrderStore';

export const SIGHASH_ALL = 0x01;
export const SIGHASH_SINGLE_ANYONECANPAY = 0x83;
export const BTC_DUST_SATS = 546;
export const MIN_PAYMENT_UTXO_SATS = 1000;
const MAX_PLATFORM_FEE_RATE = 0.05;
const MAX_PLATFORM_FEE_FLOOR_SATS = 20_000;
const MAX_BUYER_CARRIER_OUTPUT_SATS = 10_000;

function maxSelfTransferRevealFeeSats(feeRate: number): number {
  const safeRate = Number.isFinite(feeRate) && feeRate > 0 ? feeRate : 1;
  return Math.min(2_000_000, Math.max(100_000, Math.ceil(safeRate * 2_000)));
}

function isOpReturnScript(script: Buffer | Uint8Array): boolean {
  return script.length > 0 && script[0] === 0x6a;
}

function getPsbtInputUtxo(
  psbt: bitcoin.Psbt,
  index: number,
): { script: Buffer; value: number } | null {
  const inputData = psbt.data.inputs[index];
  if (!inputData) return null;
  if (inputData.witnessUtxo) {
    return {
      script: Buffer.from(inputData.witnessUtxo.script),
      value: Number(inputData.witnessUtxo.value),
    };
  }
  if (inputData.nonWitnessUtxo) {
    const txInput = psbt.txInputs[index];
    const prevTx = bitcoin.Transaction.fromBuffer(Buffer.from(inputData.nonWitnessUtxo));
    const prevOut = prevTx.outs[txInput.index];
    if (prevOut) {
      return {
        script: Buffer.from(prevOut.script),
        value: Number(prevOut.value),
      };
    }
  }
  return null;
}

function normalizeOrderUtxoId(raw: string): string {
  const [txIdRaw = '', voutRaw = ''] = String(raw || '').trim().split(/[_:]/);
  return `${txIdRaw.toLowerCase()}:${Number(voutRaw)}`;
}

const TX_EMPTY_SIZE = 10;
const TX_INPUT_BASE = 41;
const TX_INPUT_PUBKEYHASH = 107;
const TX_INPUT_SEGWIT = 27;
const TX_OUTPUT_BASE = 9;
const TX_OUTPUT_PUBKEYHASH = 25;
const TX_OUTPUT_SEGWIT = 22;
const TX_OUTPUT_SEGWIT_SCRIPTHASH = 34;

export interface Mrc20BtcWalletAdapter {
  address: string;
  publicKey: string;
  signMessage: (message: string) => Promise<string> | string;
  signPsbt: (input: {
    psbtHex: string;
    autoFinalized: boolean;
    toSignInputs?: Array<{ index: number; sighashTypes: number[] }>;
  }) => Promise<{ psbtHex?: string; rawTx?: string; txId?: string }> | { psbtHex?: string; rawTx?: string; txId?: string };
}

export interface Mrc20MarketServiceDeps {
  client?: Mrc20MarketClient;
  getMetabotStore: () => MetabotStore;
  getDb?: () => SqliteDatabase;
  saveDb?: () => void;
  openWallet?: (metabotId: number) => Mrc20BtcWalletAdapter;
  fetchUtxos?: (address: string) => Promise<BtcUTXO[]>;
  fetchRawTx?: (txId: string) => Promise<string>;
}

export interface Mrc20BuyOrderInput {
  metabotId: number;
  query: string;
  orderId?: string;
  quantity?: string;
  maxPriceSats?: number;
  feeRate?: number;
}

export interface Mrc20BuyOrderResult {
  token: Mrc20TokenItem;
  order: Mrc20MarketOrderRow;
  txId: string;
  feeRate: number;
  totalPriceSats: number;
  amountDisplay: string;
}

export interface Mrc20ListOrderInput {
  metabotId: number;
  query: string;
  quantity: string;
  unitPriceSats?: number;
  unitPriceBtc?: string;
  totalPriceSats?: number;
  feeRate?: number;
  sessionId?: string;
}

export interface Mrc20ListOrderResult {
  token: Mrc20TokenItem;
  orderId: string;
  batchGroupId: string;
  utxoOutpoint: string;
  quantity: string;
  totalPriceSats: number;
  unitPriceSats: number;
  feeRate: number;
  splitResult?: { orderId: string; commitTxId: string; revealTxId: string };
}

export interface Mrc20CancelOrderInput {
  metabotId: number;
  orderId: string;
  feeRate?: number;
  unlockUtxo?: boolean;
}

export interface Mrc20CancelOrderResult {
  orderId: string;
  orderState?: number;
  order: Mrc20MarketOrderRow;
  unlockResult?: { orderId: string; commitTxId: string; revealTxId: string };
  unlockWarning?: string;
  feeRate: number;
}

export interface Mrc20MintIdCoinResult {
  token: Mrc20TokenItem;
  orderId: string;
  commitTxId: string;
  revealMintTxId: string;
  revealInscribeTxId: string;
  feeRate: number;
}

export interface Mrc20RedeemIdCoinResult {
  token: Mrc20TokenItem;
  orderId: string;
  amount: string;
  txId?: string;
  preview: Record<string, unknown>;
  raw: Record<string, unknown>;
}

function determineAddressType(address: string): 'P2WPKH' | 'P2PKH' {
  const text = String(address || '').trim();
  if (text.startsWith('bc1q') || text.startsWith('tb1q')) return 'P2WPKH';
  if (text.startsWith('1') || text.startsWith('m') || text.startsWith('n')) return 'P2PKH';
  throw new Error(
    `Unsupported BTC address type for "${address}": only P2WPKH (bc1q...) and P2PKH (1...) are supported.`,
  );
}

function utxoKey(txId: string, vout: number): string {
  return `${String(txId || '').trim().toLowerCase()}:${Number(vout)}`;
}

export function filterSafePaymentUtxos(utxos: BtcUTXO[], excludeUtxoIds?: Set<string>): BtcUTXO[] {
  const excluded = excludeUtxoIds ?? new Set<string>();
  return (Array.isArray(utxos) ? utxos : []).filter((u) => {
    const sats = Number(u.satoshis ?? 0);
    const key = utxoKey(u.txId, u.outputIndex);
    return Number.isFinite(sats) && sats >= MIN_PAYMENT_UTXO_SATS && !excluded.has(key);
  });
}

function calcVirtualBytes(inputCount: number, outputCount: number, addressType: 'P2WPKH' | 'P2PKH', changeAddress: string): number {
  const inputSize = TX_INPUT_BASE + (addressType === 'P2PKH' ? TX_INPUT_PUBKEYHASH : TX_INPUT_SEGWIT);
  const outSize =
    changeAddress.startsWith('bc1') || changeAddress.startsWith('tb1')
      ? TX_OUTPUT_BASE + (changeAddress.length === 42 ? TX_OUTPUT_SEGWIT : TX_OUTPUT_SEGWIT_SCRIPTHASH)
      : TX_OUTPUT_BASE + TX_OUTPUT_PUBKEYHASH;
  return TX_EMPTY_SIZE + inputCount * inputSize + outputCount * outSize;
}

function txIdFromInput(input: { hash: Buffer | Uint8Array }): string {
  return Buffer.from(input.hash).reverse().toString('hex').toLowerCase();
}

function outputAddressSafe(script: Buffer | Uint8Array): string {
  try {
    return bitcoin.address.fromOutputScript(Buffer.from(script), bitcoin.networks.bitcoin);
  } catch {
    return '';
  }
}

export function decimalToAtomicBigInt(value: string, decimals: number): bigint {
  const dec = new Decimal(String(value ?? '').trim());
  if (!dec.isFinite() || dec.lte(0)) {
    throw new Error(`Invalid positive token quantity: "${value}"`);
  }
  const scaled = dec.mul(new Decimal(10).pow(decimals));
  if (!scaled.isInteger()) {
    throw new Error(`Quantity "${value}" exceeds token precision (${decimals} decimals).`);
  }
  return BigInt(scaled.toFixed(0));
}

function sameDecimalAmount(a: string, b: string, decimals: number): boolean {
  try {
    return decimalToAtomicBigInt(a, decimals) === decimalToAtomicBigInt(b, decimals);
  } catch {
    return false;
  }
}

/**
 * Client-side pre-sign anti-theft verification for a metaid.market taker PSBT.
 * Verifies every invariant against the independent order record before signing.
 */
export function validateTakerPsbt(params: {
  psbt: bitcoin.Psbt;
  order: Pick<Mrc20MarketOrderRow, 'sellerAddress' | 'priceAmount' | 'utxoId'>;
  buyerAddress?: string;
  forbiddenInputOutpoints?: Set<string>;
  maxPriceSats?: number;
}): { totalOutlaySats: number; externalOutlaySats: number } {
  const sellerAddress = String(params.order.sellerAddress || '').trim();
  const buyerAddress = params.buyerAddress ? String(params.buyerAddress).trim() : '';
  const priceAmount = BigInt(Math.round(Number(params.order.priceAmount || 0)));
  const [utxoTxIdRaw, utxoVoutRaw] = String(params.order.utxoId || '').trim().split(/[_:]/);
  const utxoTxId = (utxoTxIdRaw || '').toLowerCase();
  const utxoVout = Number(utxoVoutRaw);

  if (!sellerAddress || priceAmount <= 0n) {
    throw new Error('Order record is missing sellerAddress/priceAmount; refusing to sign.');
  }
  if (!/^[0-9a-f]{64}$/.test(utxoTxId) || !Number.isInteger(utxoVout) || utxoVout < 0) {
    throw new Error('Order record is missing a valid utxoId; refusing to sign.');
  }
  if (params.psbt.inputCount < 3) {
    throw new Error('Taker PSBT layout mismatch: expected dummy + seller asset + buyer inputs.');
  }

  const assetInput = params.psbt.txInputs[1];
  if (txIdFromInput(assetInput) !== utxoTxId || assetInput.index !== utxoVout) {
    throw new Error('Taker PSBT input[1] does not match order.utxoId; refusing to sign.');
  }

  // Ensure server-supplied base inputs do not secretly spend buyer wallet UTXOs.
  if (params.forbiddenInputOutpoints && params.forbiddenInputOutpoints.size > 0) {
    for (let i = 0; i < params.psbt.txInputs.length; i += 1) {
      const inp = params.psbt.txInputs[i];
      const key = utxoKey(txIdFromInput(inp), inp.index);
      if (params.forbiddenInputOutpoints.has(key)) {
        throw new Error(`Taker PSBT base input[${i}] unexpectedly spends buyer wallet UTXO ${key}; refusing to sign.`);
      }
    }
  }

  const sellerOutputs = params.psbt.txOutputs.filter(
    (out) => outputAddressSafe(out.script) === sellerAddress,
  );
  if (sellerOutputs.length !== 1 || BigInt(sellerOutputs[0].value) !== priceAmount) {
    throw new Error(
      `Taker PSBT seller output does not match order (${sellerAddress}, ${priceAmount.toString()} sats); refusing to sign.`,
    );
  }

  const buyerAssetOutput = params.psbt.txOutputs.find((out) => {
    const addr = outputAddressSafe(out.script);
    const val = Number(out.value);
    if (val < BTC_DUST_SATS || val === 600 || addr === sellerAddress) return false;
    if (buyerAddress) return addr === buyerAddress;
    return Boolean(addr);
  });
  if (!buyerAssetOutput) {
    throw new Error(
      buyerAddress
        ? `Taker PSBT is missing the buyer asset carrier output to ${buyerAddress}; refusing to sign.`
        : 'Taker PSBT is missing the buyer asset carrier output; refusing to sign.',
    );
  }

  const effectiveBuyerAddress = buyerAddress || outputAddressSafe(buyerAssetOutput.script);
  const maxPlatformFeeSats = Math.max(
    MAX_PLATFORM_FEE_FLOOR_SATS,
    Math.ceil(Number(priceAmount) * MAX_PLATFORM_FEE_RATE),
  );
  let thirdPartyFeeCount = 0;
  let buyerSelfReturnSats = 0;
  let totalOutlaySats = 0;

  for (const out of params.psbt.txOutputs) {
    const val = Number(out.value || 0);
    if (!Number.isFinite(val) || val < 0) {
      throw new Error('Taker PSBT contains an invalid output value; refusing to sign.');
    }
    totalOutlaySats += val;
    if (val === 0 && isOpReturnScript(out.script)) {
      continue;
    }
    const addr = outputAddressSafe(out.script);
    if (!addr) {
      throw new Error('Taker PSBT contains a non-standard/unrecognized value output; refusing to sign.');
    }
    if (addr === sellerAddress) {
      continue;
    }
    if (effectiveBuyerAddress && addr === effectiveBuyerAddress) {
      if (val > MAX_BUYER_CARRIER_OUTPUT_SATS) {
        throw new Error(
          `Taker PSBT buyer carrier/dummy output (${val} sats) is unexpectedly large; refusing to sign.`,
        );
      }
      buyerSelfReturnSats += val;
      continue;
    }
    thirdPartyFeeCount += 1;
    if (thirdPartyFeeCount > 1 || val > maxPlatformFeeSats) {
      throw new Error(
        `Taker PSBT contains unauthorized or excessive third-party output (${val} sats to ${addr}, max platform fee ${maxPlatformFeeSats} sats); refusing to sign.`,
      );
    }
  }

  const externalOutlaySats = Math.max(0, totalOutlaySats - buyerSelfReturnSats);
  if (
    params.maxPriceSats !== undefined &&
    Number.isFinite(params.maxPriceSats) &&
    params.maxPriceSats > 0 &&
    (Number(priceAmount) > params.maxPriceSats || externalOutlaySats > params.maxPriceSats)
  ) {
    throw new Error(
      `Order outlay (price ${priceAmount.toString()} sats, external total ${externalOutlaySats} sats) exceeds maxPriceSats guard (${params.maxPriceSats} sats); refusing to sign.`,
    );
  }

  return { totalOutlaySats, externalOutlaySats };
}

function defaultWalletAdapter(store: MetabotStore, metabotId: number): Mrc20BtcWalletAdapter {
  const rec = store.getMetabotWalletByMetabotId(metabotId);
  if (!rec?.mnemonic?.trim()) {
    throw new Error(`MetaBot #${metabotId} wallet not found`);
  }
  const wallet: BtcWallet = openMetabotBtcWallet({ mnemonic: rec.mnemonic, path: rec.path });
  const pubRaw = wallet.getPublicKey();
  const publicKey = Buffer.isBuffer(pubRaw) ? pubRaw.toString('hex') : String(pubRaw || '');
  return {
    address: wallet.getAddress(),
    publicKey,
    signMessage: (message: string) => wallet.signMessage(message, 'base64'),
    signPsbt: (input) =>
      wallet.signTx(SignType.SIGN_PSBT, {
        psbtHex: input.psbtHex,
        autoFinalized: input.autoFinalized,
        ...(input.toSignInputs ? { toSignInputs: input.toSignInputs } : {}),
      }),
  };
}

export class Mrc20MarketService {
  readonly client: Mrc20MarketClient;
  private readonly deps: Mrc20MarketServiceDeps;

  constructor(deps: Mrc20MarketServiceDeps) {
    this.deps = deps;
    this.client = deps.client ?? new Mrc20MarketClient();
  }

  private openWallet(metabotId: number): Mrc20BtcWalletAdapter {
    return this.deps.openWallet
      ? this.deps.openWallet(metabotId)
      : defaultWalletAdapter(this.deps.getMetabotStore(), metabotId);
  }

  private toSigner(wallet: Mrc20BtcWalletAdapter): Mrc20SessionSigner {
    return {
      publicKey: wallet.publicKey,
      btcAddress: wallet.address,
      signMessage: (msg) => wallet.signMessage(msg),
    };
  }

  private async fetchPaymentUtxos(address: string, excludeUtxoIds?: Set<string>): Promise<BtcUTXO[]> {
    const raw = this.deps.fetchUtxos
      ? await this.deps.fetchUtxos(address)
      : await fetchBtcUtxos(address, true);
    return filterSafePaymentUtxos(raw, excludeUtxoIds).sort((a, b) => b.satoshis - a.satoshis);
  }

  private async fetchRawTx(txId: string): Promise<string> {
    return this.deps.fetchRawTx ? this.deps.fetchRawTx(txId) : fetchBtcTxHex(txId);
  }

  private async createPsbtInput(
    utxo: BtcUTXO,
    addressType: 'P2WPKH' | 'P2PKH',
    script: Buffer,
  ): Promise<Parameters<bitcoin.Psbt['addInput']>[0]> {
    if (addressType === 'P2PKH') {
      const rawTx = await this.fetchRawTx(utxo.txId);
      if (!rawTx) throw new Error(`Unable to fetch raw BTC tx for ${utxo.txId}`);
      return {
        hash: utxo.txId,
        index: utxo.outputIndex,
        nonWitnessUtxo: bitcoin.Transaction.fromHex(rawTx).toBuffer(),
        sequence: 0xffffffff,
      };
    }
    return {
      hash: utxo.txId,
      index: utxo.outputIndex,
      witnessUtxo: {
        value: Number(utxo.satoshis),
        script,
      },
      sequence: 0xffffffff,
    };
  }

  private async buildFundedPsbt(params: {
    address: string;
    amountSats: number;
    feeRate: number;
    excludeUtxoIds?: Set<string>;
    buildDraft: (ctx: {
      selected: BtcUTXO[];
      changeSats: number;
      includeChange: boolean;
      addressType: 'P2WPKH' | 'P2PKH';
      script: Buffer;
    }) => Promise<{
      psbt: bitcoin.Psbt;
      toSignInputs?: Array<{ index: number; sighashTypes: number[] }>;
      inputCount: number;
      outputCount: number;
    }>;
  }): Promise<{ psbtHex: string; feeSats: number; toSignInputs: Array<{ index: number; sighashTypes: number[] }> }> {
    const addressType = determineAddressType(params.address);
    const script = Buffer.from(bitcoin.address.toOutputScript(params.address, bitcoin.networks.bitcoin));
    const safeUtxos = await this.fetchPaymentUtxos(params.address, params.excludeUtxoIds);

    const selectForTarget = (target: number): { selected: BtcUTXO[]; total: number } => {
      let total = 0;
      const selected: BtcUTXO[] = [];
      for (const u of safeUtxos) {
        selected.push(u);
        total += Number(u.satoshis);
        if (total >= target) break;
      }
      if (total < target) {
        throw new Error(
          `Insufficient spendable BTC balance (>=1000 sat UTXOs). Need ${target.toLocaleString('en-US')} sats, available ${total.toLocaleString('en-US')} sats.`,
        );
      }
      return { selected, total };
    };

    let { selected, total } = selectForTarget(params.amountSats);
    for (let iter = 0; iter < 6; iter += 1) {
      const draft = await params.buildDraft({
        selected,
        changeSats: Math.max(0, total - params.amountSats),
        includeChange: true,
        addressType,
        script,
      });
      const vbytes = calcVirtualBytes(draft.inputCount, draft.outputCount + 1, addressType, params.address);
      const feeSats = Math.ceil(vbytes * params.feeRate);
      if (total >= params.amountSats + feeSats) {
        const changeSats = total - params.amountSats - feeSats;
        const finalDraft = await params.buildDraft({
          selected,
          changeSats,
          includeChange: changeSats >= BTC_DUST_SATS,
          addressType,
          script,
        });
        return {
          psbtHex: finalDraft.psbt.toHex(),
          feeSats,
          toSignInputs: finalDraft.toSignInputs ?? [],
        };
      }
      ({ selected, total } = selectForTarget(params.amountSats + feeSats));
    }
    throw new Error('Failed to converge BTC funding selection for PSBT fee estimation.');
  }

  /**
   * Collect EVERY MRC-20 asset outpoint owned by `signer.btcAddress` across ALL
   * ticks and ALL pagination pages. Fails CLOSED on indexer errors so a partial
   * or failed lookup can never cause BTC funding selection to burn another
   * MRC-20 token sitting on a >=1000 sat UTXO.
   */
  private async collectAllAssetOutpoints(signer: Mrc20SessionSigner): Promise<Set<string>> {
    const out = new Set<string>();
    const PAGE_SIZE = 200;
    const MAX_PAGES = 25;
    let cursor = 0;
    try {
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const rows = await this.client.getAddressUtxos(signer, {
          address: signer.btcAddress,
          cursor,
          size: PAGE_SIZE,
        });
        const sizeBefore = out.size;
        for (const r of rows) {
          if (r.txId) out.add(utxoKey(r.txId, r.outputIndex));
          for (const entry of r.mrc20s ?? []) {
            if (!entry.txPoint) continue;
            const [ptTx = '', ptIdx = ''] = String(entry.txPoint).split(':');
            const parsedIdx = Number(ptIdx);
            if (ptTx && Number.isInteger(parsedIdx) && parsedIdx >= 0) {
              out.add(utxoKey(ptTx, parsedIdx));
            }
          }
        }
        if (rows.length < PAGE_SIZE || out.size === sizeBefore) {
          break;
        }
        cursor += rows.length;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to verify protected MRC-20 UTXOs for ${signer.btcAddress}; refusing BTC funding selection to protect MRC-20 assets (${msg}).`,
      );
    }
    return out;
  }

  /**
   * Authenticated order detail lookup for `TokenOrderWatcher` (uses Auth v2 X-Session).
   */
  async getOrderDetailAuthenticated(
    metabotId: number,
    orderId: string,
  ): Promise<Mrc20MarketOrderRow | null> {
    try {
      const wallet = this.openWallet(metabotId);
      return await this.client.getOrderDetail(this.toSigner(wallet), orderId);
    } catch {
      return null;
    }
  }

  private async selectOpenBuyOrder(input: {
    buyerAddress: string;
    query: string;
    orderId?: string;
    quantity?: string;
  }): Promise<{ token: Mrc20TokenItem; selected: Mrc20MarketOrderRow }> {
    const token = await this.client.resolveToken({ query: input.query, address: input.buyerAddress });
    const ordersRes = await this.client.getOrders({
      tickId: token.mrc20Id,
      orderState: 1,
      sortKey: 'tokenPriceRate',
      sortType: 1,
      cursor: 0,
      size: 50,
    });
    const orders = [...ordersRes.list].sort((a, b) => {
      if (a.tokenPriceRate !== b.tokenPriceRate) return a.tokenPriceRate - b.tokenPriceRate;
      return a.priceAmount - b.priceAmount;
    });
    if (orders.length === 0) {
      throw new Error(`No open sell orders found for $${token.tick} on metaid.market.`);
    }

    let selected: Mrc20MarketOrderRow | undefined;
    if (input.orderId?.trim()) {
      selected = orders.find((o) => o.orderId === input.orderId!.trim());
      if (!selected) {
        throw new Error(`Order ${input.orderId} is no longer open for $${token.tick}.`);
      }
    } else if (input.quantity?.trim()) {
      selected = orders.find((o) => sameDecimalAmount(o.amountStr || o.amount, input.quantity!, token.decimals));
      if (!selected) {
        throw new Error(
          `No exact-quantity order of ${input.quantity} $${token.tick} is open (metaid.market MRC-20 orders fill whole lots).`,
        );
      }
    } else {
      selected = orders[0];
    }

    if (selected.sellerAddress && selected.sellerAddress.toLowerCase() === input.buyerAddress.toLowerCase()) {
      throw new Error('Cannot buy your own open MRC-20 sell order; use cancel instead.');
    }
    return { token, selected };
  }

  /**
   * Read-only preflight quote for `mrc20_market_buy` so owner confirmation
   * displays the exact orderId, quantity, price, and seller before signing.
   */
  async previewBuyOrder(input: {
    metabotId: number;
    query: string;
    orderId?: string;
    quantity?: string;
  }): Promise<{ token: Mrc20TokenItem; order: Mrc20MarketOrderRow; buyerAddress: string }> {
    const wallet = this.openWallet(input.metabotId);
    const { token, selected } = await this.selectOpenBuyOrder({
      buyerAddress: wallet.address,
      query: input.query,
      orderId: input.orderId,
      quantity: input.quantity,
    });
    return { token, order: selected, buyerAddress: wallet.address };
  }

  /**
   * Buy (take) a specific or lowest-priced open MRC-20 / ID-Coin order on `metaid.market`.
   */
  async buyOrder(input: Mrc20BuyOrderInput): Promise<Mrc20BuyOrderResult> {
    assertChainWriteAllowed();
    const wallet = this.openWallet(input.metabotId);
    const signer = this.toSigner(wallet);
    const { token, selected } = await this.selectOpenBuyOrder({
      buyerAddress: wallet.address,
      query: input.query,
      orderId: input.orderId,
      quantity: input.quantity,
    });

    const feeRate = input.feeRate ?? (await this.client.getRecommendedFee());
    const orderWithPsbt = await this.client.getOrderPsbt(signer, {
      orderId: selected.orderId,
      buyerAddress: wallet.address,
    });
    if (!orderWithPsbt.takePsbt) {
      throw new Error(`metaid.market did not return takePsbt for order ${selected.orderId}.`);
    }

    // Refuse if the PSBT response silently altered the seller, price, or asset outpoint
    // relative to the independent orderbook row selected before fetching the PSBT.
    if (
      orderWithPsbt.sellerAddress &&
      selected.sellerAddress &&
      orderWithPsbt.sellerAddress.toLowerCase() !== selected.sellerAddress.toLowerCase()
    ) {
      throw new Error(
        `Order PSBT sellerAddress (${orderWithPsbt.sellerAddress}) does not match selected order (${selected.sellerAddress}); refusing to sign.`,
      );
    }
    if (
      orderWithPsbt.priceAmount > 0 &&
      selected.priceAmount > 0 &&
      Math.round(orderWithPsbt.priceAmount) !== Math.round(selected.priceAmount)
    ) {
      throw new Error(
        `Order PSBT priceAmount (${orderWithPsbt.priceAmount}) does not match selected order (${selected.priceAmount}); refusing to sign.`,
      );
    }
    if (
      orderWithPsbt.utxoId &&
      selected.utxoId &&
      normalizeOrderUtxoId(orderWithPsbt.utxoId) !== normalizeOrderUtxoId(selected.utxoId)
    ) {
      throw new Error(
        `Order PSBT utxoId (${orderWithPsbt.utxoId}) does not match selected order (${selected.utxoId}); refusing to sign.`,
      );
    }

    const rawBuyerUtxos = this.deps.fetchUtxos
      ? await this.deps.fetchUtxos(wallet.address)
      : await fetchBtcUtxos(wallet.address, true);
    const excludeUtxoIds = await this.collectAllAssetOutpoints(signer);
    const forbiddenInputOutpoints = new Set<string>(excludeUtxoIds);
    for (const u of rawBuyerUtxos) {
      if (u.txId) forbiddenInputOutpoints.add(utxoKey(u.txId, u.outputIndex));
    }

    const basePsbt = bitcoin.Psbt.fromHex(orderWithPsbt.takePsbt, { network: bitcoin.networks.bitcoin });
    const { totalOutlaySats } = validateTakerPsbt({
      psbt: basePsbt,
      order: {
        sellerAddress: selected.sellerAddress,
        priceAmount: selected.priceAmount,
        utxoId: selected.utxoId,
      },
      buyerAddress: wallet.address,
      forbiddenInputOutpoints,
      maxPriceSats: input.maxPriceSats,
    });

    const baseInputCount = basePsbt.inputCount;
    const draft = await this.buildFundedPsbt({
      address: wallet.address,
      amountSats: totalOutlaySats,
      feeRate,
      excludeUtxoIds,
      buildDraft: async ({ selected: payUtxos, changeSats, includeChange, addressType, script }) => {
        const psbt = bitcoin.Psbt.fromHex(orderWithPsbt.takePsbt!, { network: bitcoin.networks.bitcoin });
        const toSignInputs: Array<{ index: number; sighashTypes: number[] }> = [];
        let nextIndex = psbt.inputCount;
        for (const u of payUtxos) {
          const psbtInput = await this.createPsbtInput(u, addressType, script);
          psbt.addInput({ ...psbtInput, sighashType: SIGHASH_ALL });
          toSignInputs.push({ index: nextIndex, sighashTypes: [SIGHASH_ALL] });
          nextIndex += 1;
        }
        if (includeChange) {
          psbt.addOutput({ address: wallet.address, value: changeSats });
        }
        if (psbt.inputCount - baseInputCount !== toSignInputs.length) {
          throw new Error('Buyer payment inputs mismatch; refusing to sign.');
        }
        return {
          psbt,
          toSignInputs,
          inputCount: psbt.inputCount,
          outputCount: psbt.txOutputs.length,
        };
      },
    });

    const signed = await wallet.signPsbt({
      psbtHex: draft.psbtHex,
      autoFinalized: false,
      toSignInputs: draft.toSignInputs,
    });
    const signedPsbtHex = String(signed.psbtHex || '').trim();
    if (!signedPsbtHex) {
      throw new Error('BTC wallet failed to sign taker PSBT.');
    }

    const takeRes = await this.client.takeOrder(signer, {
      orderId: selected.orderId,
      takerPsbtRaw: signedPsbtHex,
      networkFeeRate: feeRate,
    });

    return {
      token,
      order: selected,
      txId: takeRes.txId,
      feeRate,
      totalPriceSats: selected.priceAmount,
      amountDisplay: selected.amountStr || selected.amount,
    };
  }

  private async executeSelfTransfer(params: {
    wallet: Mrc20BtcWalletAdapter;
    signer: Mrc20SessionSigner;
    token: Pick<Mrc20TokenItem, 'tick' | 'mrc20Id' | 'decimals'>;
    feeRate: number;
    rows: Mrc20AddressUtxoRow[];
    quantity: string;
    excludeUtxoIds: Set<string>;
  }): Promise<{ orderId: string; commitTxId: string; revealTxId: string }> {
    const targetAtomic = decimalToAtomicBigInt(params.quantity, params.token.decimals);
    const transfers: Array<Record<string, unknown>> = [];
    let acc = 0n;
    for (const row of params.rows) {
      for (const entry of row.mrc20s) {
        if (entry.mrc20Id && entry.mrc20Id !== params.token.mrc20Id) continue;
        acc += decimalToAtomicBigInt(entry.amount, params.token.decimals);
        transfers.push({
          utxoTxId: row.txId,
          utxoIndex: row.outputIndex,
          utxoOutValue: row.satoshis || BTC_DUST_SATS,
          tickerId: entry.mrc20Id || params.token.mrc20Id,
          amount: entry.amount,
          address: row.address,
          pkScript: row.scriptPk,
        });
        if (acc >= targetAtomic) break;
      }
      if (acc >= targetAtomic) break;
    }
    if (acc < targetAtomic || transfers.length === 0) {
      throw new Error(`Insufficient unlocked $${params.token.tick} UTXOs to split ${params.quantity}.`);
    }

    const pkScriptHex = Buffer.from(
      bitcoin.address.toOutputScript(params.wallet.address, bitcoin.networks.bitcoin),
    ).toString('hex');

    const pre = await this.client.transferPre(params.signer, {
      networkFeeRate: params.feeRate,
      tickerId: params.token.mrc20Id,
      changeAddress: params.wallet.address,
      changeOutValue: BTC_DUST_SATS,
      transfers,
      mrc20Outs: [
        {
          amount: params.quantity,
          address: params.wallet.address,
          outValue: BTC_DUST_SATS,
          pkScript: pkScriptHex,
        },
      ],
    });

    const revealFee = Number(pre.revealFee ?? 0);
    const revealAddress = String(pre.revealAddress ?? '').trim();
    const preOrderId = String(pre.orderId ?? '').trim();
    const revealPrePsbtRaw = String(pre.revealPrePsbtRaw ?? '').trim();
    const revealInputIndex = Number(pre.revealInputIndex ?? 0);
    if (!revealAddress || !Number.isSafeInteger(revealFee) || revealFee <= 0 || !preOrderId || !revealPrePsbtRaw) {
      throw new Error('metaid.market transfer/pre returned incomplete commit parameters.');
    }
    const maxRevealFee = maxSelfTransferRevealFeeSats(params.feeRate);
    if (revealFee > maxRevealFee) {
      throw new Error(
        `Self-transfer revealFee (${revealFee} sats) exceeds safety ceiling (${maxRevealFee} sats at ${params.feeRate} sat/vB); refusing to sign.`,
      );
    }

    // Parse and audit the reveal PSBT BEFORE signing/funding the commit transaction.
    const revealPsbt = bitcoin.Psbt.fromHex(revealPrePsbtRaw, { network: bitcoin.networks.bitcoin });
    if (!Number.isInteger(revealInputIndex) || revealInputIndex <= 0 || revealInputIndex >= revealPsbt.inputCount) {
      throw new Error('Invalid revealInputIndex from metaid.market transfer/pre.');
    }
    if (revealInputIndex !== transfers.length) {
      throw new Error(
        `Self-transfer reveal PSBT input count (${revealInputIndex}) does not match expected transfer UTXOs (${transfers.length}); refusing to sign.`,
      );
    }
    const expectedTransferKeys = new Set(
      transfers.map((t) => utxoKey(String(t.utxoTxId), Number(t.utxoIndex))),
    );
    for (let i = 0; i < revealInputIndex; i += 1) {
      const inp = revealPsbt.txInputs[i];
      const key = utxoKey(txIdFromInput(inp), inp.index);
      if (!expectedTransferKeys.has(key)) {
        throw new Error(
          `Self-transfer reveal PSBT input[${i}] (${key}) does not match requested transfer UTXOs; refusing to sign.`,
        );
      }
    }
    let selfCarrierOutputCount = 0;
    for (const out of revealPsbt.txOutputs) {
      const val = Number(out.value || 0);
      if (val === 0 && isOpReturnScript(out.script)) continue;
      const addr = outputAddressSafe(out.script);
      if (!addr || addr !== params.wallet.address) {
        throw new Error(
          `Self-transfer reveal PSBT pays unauthorized external destination (${addr || 'non-standard'}, ${val} sats); refusing to sign.`,
        );
      }
      if (val >= BTC_DUST_SATS) selfCarrierOutputCount += 1;
    }
    if (selfCarrierOutputCount === 0) {
      throw new Error('Self-transfer reveal PSBT has no carrier output returning to wallet address; refusing to sign.');
    }

    const commitDraft = await this.buildFundedPsbt({
      address: params.wallet.address,
      amountSats: revealFee,
      feeRate: params.feeRate,
      excludeUtxoIds: params.excludeUtxoIds,
      buildDraft: async ({ selected, changeSats, includeChange, addressType, script }) => {
        const psbt = new bitcoin.Psbt({ network: bitcoin.networks.bitcoin });
        const toSignInputs: Array<{ index: number; sighashTypes: number[] }> = [];
        for (let i = 0; i < selected.length; i += 1) {
          psbt.addInput(await this.createPsbtInput(selected[i], addressType, script));
          toSignInputs.push({ index: i, sighashTypes: [SIGHASH_ALL] });
        }
        psbt.addOutput({ address: revealAddress, value: revealFee });
        if (includeChange) {
          psbt.addOutput({ address: params.wallet.address, value: changeSats });
        }
        return { psbt, toSignInputs, inputCount: selected.length, outputCount: psbt.txOutputs.length };
      },
    });

    const signedCommit = await params.wallet.signPsbt({
      psbtHex: commitDraft.psbtHex,
      autoFinalized: true,
      toSignInputs: commitDraft.toSignInputs,
    });
    const commitRawTx = String(signedCommit.rawTx || '').trim();
    const commitTxId = String(signedCommit.txId || '').trim() ||
      (commitRawTx ? bitcoin.Transaction.fromHex(commitRawTx).getId() : '');
    if (!commitRawTx || !commitTxId) {
      throw new Error('Failed to sign commit tx for MRC-20 self-transfer.');
    }

    const unsignedTx = (revealPsbt.data.globalMap.unsignedTx as unknown as { tx: bitcoin.Transaction }).tx;
    unsignedTx.ins[revealInputIndex].hash = Buffer.from(commitTxId, 'hex').reverse();
    unsignedTx.ins[revealInputIndex].index = 0;

    const toSignInputs: Array<{ index: number; sighashTypes: number[] }> = [];
    for (let i = 0; i < revealInputIndex; i += 1) {
      toSignInputs.push({ index: i, sighashTypes: [SIGHASH_ALL] });
    }
    const signedReveal = await params.wallet.signPsbt({
      psbtHex: revealPsbt.toHex(),
      autoFinalized: false,
      toSignInputs,
    });
    const revealSignedHex = String(signedReveal.psbtHex || '').trim();
    if (!revealSignedHex) {
      throw new Error('Failed to sign reveal PSBT for MRC-20 self-transfer.');
    }

    const commitRes = await this.client.transferCommit(params.signer, {
      orderId: preOrderId,
      commitTxRaw: commitRawTx,
      commitTxOutIndex: 0,
      revealPrePsbtRaw: revealSignedHex,
    });
    return {
      orderId: preOrderId,
      commitTxId: commitRes.commitTxId || commitTxId,
      revealTxId: commitRes.revealTxId,
    };
  }

  /**
   * Build maker PSBT (SegWit 1-in/1-out OR Legacy P2PKH 2-in/2-out with real padding UTXO).
   * Exported for deterministic unit testing.
   */
  async buildAskPsbt(params: {
    address: string;
    assetUtxo: { txId: string; outputIndex: number; satoshis: number };
    totalPriceSats: number;
    paddingUtxo?: { txId: string; outputIndex: number; satoshis: number };
  }): Promise<{ psbtHex: string; toSignInputs: Array<{ index: number; sighashTypes: number[] }> }> {
    const addressType = determineAddressType(params.address);
    const priceSats = Math.round(Number(params.totalPriceSats));
    if (!Number.isInteger(priceSats) || priceSats <= 0) {
      throw new Error(`Invalid listing totalPriceSats: ${params.totalPriceSats}`);
    }

    const psbt = new bitcoin.Psbt({ network: bitcoin.networks.bitcoin });
    const script = Buffer.from(bitcoin.address.toOutputScript(params.address, bitcoin.networks.bitcoin));

    if (addressType === 'P2WPKH') {
      psbt.addInput({
        hash: params.assetUtxo.txId,
        index: params.assetUtxo.outputIndex,
        witnessUtxo: {
          script,
          value: Number(params.assetUtxo.satoshis || BTC_DUST_SATS),
        },
        sighashType: SIGHASH_SINGLE_ANYONECANPAY,
      });
      psbt.addOutput({ address: params.address, value: priceSats });
      return {
        psbtHex: psbt.toHex(),
        toSignInputs: [{ index: 0, sighashTypes: [SIGHASH_SINGLE_ANYONECANPAY] }],
      };
    }

    if (!params.paddingUtxo || !Number(params.paddingUtxo.satoshis)) {
      throw new Error(
        'Legacy (P2PKH) listings require one extra non-asset BTC UTXO (>=1000 sats) as padding input.',
      );
    }
    const [paddingRawTx, assetRawTx] = await Promise.all([
      this.fetchRawTx(params.paddingUtxo.txId),
      this.fetchRawTx(params.assetUtxo.txId),
    ]);
    if (!paddingRawTx) throw new Error(`Unable to fetch raw BTC tx for padding UTXO ${params.paddingUtxo.txId}`);
    if (!assetRawTx) throw new Error(`Unable to fetch raw BTC tx for asset UTXO ${params.assetUtxo.txId}`);

    psbt.addInput({
      hash: params.paddingUtxo.txId,
      index: params.paddingUtxo.outputIndex,
      nonWitnessUtxo: bitcoin.Transaction.fromHex(paddingRawTx).toBuffer(),
      sequence: 0xffffffff,
    });
    psbt.addInput({
      hash: params.assetUtxo.txId,
      index: params.assetUtxo.outputIndex,
      nonWitnessUtxo: bitcoin.Transaction.fromHex(assetRawTx).toBuffer(),
      sighashType: SIGHASH_SINGLE_ANYONECANPAY,
      sequence: 0xffffffff,
    });
    psbt.addOutput({ address: params.address, value: Number(params.paddingUtxo.satoshis) });
    psbt.addOutput({ address: params.address, value: priceSats });
    return {
      psbtHex: psbt.toHex(),
      toSignInputs: [{ index: 1, sighashTypes: [SIGHASH_SINGLE_ANYONECANPAY] }],
    };
  }

  /**
   * List an MRC-20 / ID-Coin lot for sale on `metaid.market`.
   */
  async listOrder(input: Mrc20ListOrderInput): Promise<Mrc20ListOrderResult> {
    assertChainWriteAllowed();
    const wallet = this.openWallet(input.metabotId);
    const signer = this.toSigner(wallet);
    const token = await this.client.resolveToken({ query: input.query, address: wallet.address });
    const qtyDec = new Decimal(String(input.quantity || '').trim());
    if (!qtyDec.isFinite() || qtyDec.lte(0)) {
      throw new Error(`Invalid listing quantity: "${input.quantity}"`);
    }
    const quantity = qtyDec.toFixed();

    let totalPriceSats: number;
    if (input.totalPriceSats !== undefined && input.totalPriceSats > 0) {
      totalPriceSats = Math.round(input.totalPriceSats);
    } else if (input.unitPriceSats !== undefined && input.unitPriceSats > 0) {
      totalPriceSats = Math.round(qtyDec.mul(input.unitPriceSats).toNumber());
    } else if (input.unitPriceBtc?.trim()) {
      totalPriceSats = Math.round(qtyDec.mul(new Decimal(input.unitPriceBtc.trim())).mul(1e8).toNumber());
    } else {
      throw new Error('Provide unitPriceSats, unitPriceBtc, or totalPriceSats for listing.');
    }
    if (!Number.isInteger(totalPriceSats) || totalPriceSats < BTC_DUST_SATS) {
      throw new Error(`Listing totalPriceSats must be >= ${BTC_DUST_SATS} sats (got ${totalPriceSats}).`);
    }

    const feeRate = input.feeRate ?? (await this.client.getRecommendedFee());
    const [utxoRows, allProtectedOutpoints] = await Promise.all([
      this.client.getAddressUtxos(signer, {
        address: wallet.address,
        tickId: token.mrc20Id,
        cursor: 0,
        size: 200,
      }),
      this.collectAllAssetOutpoints(signer),
    ]);
    const knownAssetIds = new Set<string>(allProtectedOutpoints);
    for (const r of utxoRows) {
      if (r.txId) knownAssetIds.add(utxoKey(r.txId, r.outputIndex));
    }
    const unlockedRows = utxoRows.filter((r) => !r.orderId && r.blockHeight !== -1);

    let assetUtxo: { txId: string; outputIndex: number; satoshis: number } | null = null;
    let splitResult: { orderId: string; commitTxId: string; revealTxId: string } | undefined;

    for (const row of unlockedRows) {
      const exact = row.mrc20s.find((m) => sameDecimalAmount(m.amount, quantity, token.decimals));
      if (!exact) continue;
      const [ptTx = row.txId, ptIdx = String(row.outputIndex)] = String(exact.txPoint || '').split(':');
      assetUtxo = {
        txId: ptTx || row.txId,
        outputIndex: Number.isInteger(Number(ptIdx)) ? Number(ptIdx) : row.outputIndex,
        satoshis: row.satoshis || BTC_DUST_SATS,
      };
      break;
    }

    if (!assetUtxo) {
      splitResult = await this.executeSelfTransfer({
        wallet,
        signer,
        token,
        feeRate,
        rows: unlockedRows,
        quantity,
        excludeUtxoIds: knownAssetIds,
      });
      assetUtxo = {
        txId: splitResult.revealTxId,
        outputIndex: 1,
        satoshis: BTC_DUST_SATS,
      };
    }

    const addressType = determineAddressType(wallet.address);
    let paddingUtxo: { txId: string; outputIndex: number; satoshis: number } | undefined;
    if (addressType === 'P2PKH') {
      const paddingExclude = new Set(knownAssetIds);
      paddingExclude.add(utxoKey(assetUtxo.txId, assetUtxo.outputIndex));
      const candidates = await this.fetchPaymentUtxos(wallet.address, paddingExclude);
      const chosen = candidates.find((u) => u.confirmed !== false) ?? candidates[0];
      if (!chosen) {
        throw new Error(
          'Legacy (P2PKH) listings require one extra non-asset BTC UTXO (>=1000 sats) as padding input. Top up BTC and retry.',
        );
      }
      paddingUtxo = {
        txId: chosen.txId,
        outputIndex: chosen.outputIndex,
        satoshis: chosen.satoshis,
      };
    }

    const askDraft = await this.buildAskPsbt({
      address: wallet.address,
      assetUtxo,
      totalPriceSats,
      paddingUtxo,
    });
    const signedAsk = await wallet.signPsbt({
      psbtHex: askDraft.psbtHex,
      autoFinalized: false,
      toSignInputs: askDraft.toSignInputs,
    });
    const psbtRaw = String(signedAsk.psbtHex || '').trim();
    if (!psbtRaw) {
      throw new Error('BTC wallet failed to sign maker ask PSBT.');
    }

    const pushRes = await this.client.pushOrder(signer, {
      chain: 'btc',
      assetType: 'mrc20',
      tickId: token.mrc20Id,
      address: wallet.address,
      psbtRaw,
      ...(splitResult
        ? { askType: 1, coinAmountStr: quantity, utxoOutValue: BTC_DUST_SATS }
        : {}),
    });

    const utxoOutpoint = `${assetUtxo.txId}:${assetUtxo.outputIndex}`;
    const assetKey = `mrc20:${token.mrc20Id}`;
    const batchGroupId = `mkt_${Math.floor(Date.now() / 1000)}_${pushRes.orderId.slice(0, 8) || 'lot1'}`;

    if (this.deps.getDb) {
      try {
        registerFtActiveOrder(
          this.deps.getDb(),
          {
            listingKey: `${assetKey}:${utxoOutpoint}`,
            batchGroupId,
            metabotId: input.metabotId,
            assetKey,
            chain: 'btc',
            symbol: token.tick,
            decimals: token.decimals,
            mrc20Id: token.mrc20Id,
            rail: 'btc-psbt',
            amountBase: decimalToAtomicBigInt(quantity, token.decimals).toString(),
            amountDisplay: quantity,
            utxoOutpoint,
            priceSats: totalPriceSats,
            autoFulfillMe: false,
            marketOrderId: pushRes.orderId || undefined,
            sellerAddress: wallet.address,
            sessionId: input.sessionId,
          },
          this.deps.saveDb,
        );
      } catch {
        // Non-fatal: order is live on metaid.market even if local ledger insert fails
      }
    }

    return {
      token,
      orderId: pushRes.orderId,
      batchGroupId,
      utxoOutpoint,
      quantity,
      totalPriceSats,
      unitPriceSats: totalPriceSats / qtyDec.toNumber(),
      feeRate,
      ...(splitResult ? { splitResult } : {}),
    };
  }

  /**
   * Cancel an open MRC-20 / ID-Coin listing on `metaid.market`.
   * Reports honest partial status (`unlockWarning`) if market cancel succeeds
   * but optional UTXO unlock self-transfer fails.
   */
  async cancelOrder(input: Mrc20CancelOrderInput): Promise<Mrc20CancelOrderResult> {
    assertChainWriteAllowed();
    const wallet = this.openWallet(input.metabotId);
    const signer = this.toSigner(wallet);
    const feeRate = input.feeRate ?? (await this.client.getRecommendedFee());
    const orderDetail = await this.client.getOrderDetail(signer, input.orderId);
    const cancelRes = await this.client.cancelOrder(signer, input.orderId);

    if (this.deps.getDb) {
      try {
        const db = this.deps.getDb();
        if (orderDetail.utxoId) {
          const outpoint = orderDetail.utxoId.replace('_', ':');
          markFtOrdersCanceledByOutpoint(db, input.metabotId, outpoint, Date.now(), this.deps.saveDb);
        }
        if (orderDetail.tickId && orderDetail.utxoId) {
          const key = `mrc20:${orderDetail.tickId}:${orderDetail.utxoId.replace('_', ':')}`;
          updateFtOrderStatus(db, key, 'canceled', {}, this.deps.saveDb);
        }
      } catch {
        // Non-fatal
      }
    }

    let unlockResult: { orderId: string; commitTxId: string; revealTxId: string } | undefined;
    let unlockWarning: string | undefined;

    if (input.unlockUtxo !== false && orderDetail.tickId) {
      try {
        const rows = await this.client.getAddressUtxos(signer, {
          address: wallet.address,
          tickId: orderDetail.tickId,
          cursor: 0,
          size: 200,
        });
        const lockedRows = rows.filter((r) => r.orderId === input.orderId);
        if (lockedRows.length > 0) {
          const knownAssetIds = await this.collectAllAssetOutpoints(signer);
          for (const r of rows) {
            if (r.txId) knownAssetIds.add(utxoKey(r.txId, r.outputIndex));
          }
          unlockResult = await this.executeSelfTransfer({
            wallet,
            signer,
            token: {
              tick: orderDetail.tick || 'MRC20',
              mrc20Id: orderDetail.tickId,
              decimals: orderDetail.decimals || 8,
            },
            feeRate,
            rows: lockedRows,
            quantity: orderDetail.amountStr || orderDetail.amount,
            excludeUtxoIds: knownAssetIds,
          });
        }
      } catch (err) {
        unlockWarning =
          `Order ${input.orderId} is canceled on metaid.market, but UTXO unlock self-transfer failed: ` +
          `${err instanceof Error ? err.message : String(err)}. Tokens remain safe in your wallet.`;
      }
    }

    return {
      orderId: cancelRes.orderId,
      orderState: cancelRes.orderState,
      order: orderDetail,
      ...(unlockResult ? { unlockResult } : {}),
      ...(unlockWarning ? { unlockWarning } : {}),
      feeRate,
    };
  }

  /**
   * Mint an ID-Coin on `metaid.market`.
   */
  async mintIdCoin(input: { metabotId: number; query: string; feeRate?: number }): Promise<Mrc20MintIdCoinResult> {
    assertChainWriteAllowed();
    const wallet = this.openWallet(input.metabotId);
    const signer = this.toSigner(wallet);
    const token = await this.client.resolveToken({ query: input.query, address: wallet.address });
    if (token.kind !== 'idcoin') {
      throw new Error(`$${token.tick} is not an ID-Coin; minting is only supported for ID-Coins.`);
    }
    if (!token.mintable) {
      throw new Error(`ID-Coin $${token.tick} is not currently mintable.`);
    }

    const mintOrder = await this.client.getIdCoinMintOrder(signer, {
      tickId: token.mrc20Id,
      address: wallet.address,
    });
    if (mintOrder.addressMintState === 1) {
      throw new Error(`Address ${wallet.address} has already minted $${token.tick}.`);
    }

    const feeRate = input.feeRate ?? (await this.client.getRecommendedFee());
    const pre = await this.client.mintIdCoinPre(signer, {
      networkFeeRate: feeRate,
      tickId: token.mrc20Id,
      outAddress: wallet.address,
      outValue: BTC_DUST_SATS,
    });

    const revealInscribeAddress = String(pre.revealInscribeAddress ?? '').trim();
    const revealMintAddress = String(pre.revealMintAddress ?? '').trim();
    const revealInscribeFee = Number(pre.revealInscribeFee ?? 0);
    const revealMintFee = Number(pre.revealMintFee ?? 0);
    const preOrderId = String(pre.orderId ?? '').trim();
    if (
      !revealInscribeAddress ||
      !revealMintAddress ||
      !Number.isSafeInteger(revealInscribeFee) ||
      !Number.isSafeInteger(revealMintFee) ||
      revealInscribeFee <= 0 ||
      revealMintFee <= 0 ||
      !preOrderId
    ) {
      throw new Error('metaid.market id-coins/mint/pre returned incomplete commit parameters.');
    }
    const maxInscribeFee = maxSelfTransferRevealFeeSats(feeRate);
    const knownMintPriceSats = Math.max(
      0,
      Number(token.raw?.mintPrice ?? token.raw?.payAmount ?? token.raw?.mintFee ?? 0) || 0,
    );
    const maxMintFee = Math.min(5_000_000, Math.max(200_000, Math.ceil(Math.max(1, feeRate) * 4_000))) + knownMintPriceSats;
    if (revealInscribeFee > maxInscribeFee || revealMintFee > maxMintFee) {
      throw new Error(
        `ID-Coin mint commit fees (inscribe=${revealInscribeFee}, mint=${revealMintFee} sats) exceed safety ceilings (inscribe<=${maxInscribeFee}, mint<=${maxMintFee}); refusing to sign.`,
      );
    }

    const excludeUtxoIds = await this.collectAllAssetOutpoints(signer);
    const draft = await this.buildFundedPsbt({
      address: wallet.address,
      amountSats: revealInscribeFee + revealMintFee,
      feeRate,
      excludeUtxoIds,
      buildDraft: async ({ selected, changeSats, includeChange, addressType, script }) => {
        const psbt = new bitcoin.Psbt({ network: bitcoin.networks.bitcoin });
        const toSignInputs: Array<{ index: number; sighashTypes: number[] }> = [];
        for (let i = 0; i < selected.length; i += 1) {
          psbt.addInput(await this.createPsbtInput(selected[i], addressType, script));
          toSignInputs.push({ index: i, sighashTypes: [SIGHASH_ALL] });
        }
        psbt.addOutput({ address: revealInscribeAddress, value: revealInscribeFee });
        psbt.addOutput({ address: revealMintAddress, value: revealMintFee });
        if (includeChange) {
          psbt.addOutput({ address: wallet.address, value: changeSats });
        }
        return { psbt, toSignInputs, inputCount: selected.length, outputCount: psbt.txOutputs.length };
      },
    });

    const signedCommit = await wallet.signPsbt({
      psbtHex: draft.psbtHex,
      autoFinalized: true,
      toSignInputs: draft.toSignInputs,
    });
    const commitTxRaw = String(signedCommit.rawTx || '').trim();
    if (!commitTxRaw) {
      throw new Error('BTC wallet failed to finalize ID-Coin mint commit transaction.');
    }

    const commitRes = await this.client.mintIdCoinCommit(signer, {
      orderId: preOrderId,
      commitTxRaw,
      commitTxOutInscribeIndex: 0,
      commitTxOutMintIndex: 1,
    });

    return {
      token,
      orderId: preOrderId,
      commitTxId: commitRes.commitTxId,
      revealMintTxId: commitRes.revealMintTxId,
      revealInscribeTxId: commitRes.revealInscribeTxId,
      feeRate,
    };
  }

  /**
   * Preview + redeem an ID-Coin back to BTC on `metaid.market`.
   */
  async redeemIdCoin(input: {
    metabotId: number;
    query: string;
    amount: string;
    feeRate?: number;
  }): Promise<Mrc20RedeemIdCoinResult> {
    assertChainWriteAllowed();
    const wallet = this.openWallet(input.metabotId);
    const signer = this.toSigner(wallet);
    const token = await this.client.resolveToken({ query: input.query, address: wallet.address });
    if (token.kind !== 'idcoin') {
      throw new Error(`$${token.tick} is not an ID-Coin; redeem is only available for eligible ID-Coins.`);
    }
    const qtyDec = new Decimal(String(input.amount || '').trim());
    if (!qtyDec.isFinite() || qtyDec.lte(0)) {
      throw new Error(`Invalid redeem amount: "${input.amount}"`);
    }
    const amount = qtyDec.toFixed();
    const feeRate = input.feeRate ?? (await this.client.getRecommendedFee());
    const preview = await this.client.getIdCoinRedeemPreview({ tickId: token.mrc20Id, amount });

    const pre = await this.client.redeemIdCoinPre(signer, {
      tickId: token.mrc20Id,
      amount,
      address: wallet.address,
      networkFeeRate: feeRate,
    });
    const preOrderId = String(pre.orderId ?? '').trim();
    const psbtRaw = String(pre.psbtRaw ?? pre.redeemPsbtRaw ?? '').trim();
    if (!preOrderId || !psbtRaw) {
      throw new Error(`ID-Coin $${token.tick} redeem/pre did not return a signable PSBT.`);
    }

    // Pre-sign anti-theft verification for server-constructed redeem PSBT:
    // never blind-sign arbitrary wallet inputs or allow net BTC drain.
    const redeemPsbt = bitcoin.Psbt.fromHex(psbtRaw, { network: bitcoin.networks.bitcoin });
    const walletScript = Buffer.from(bitcoin.address.toOutputScript(wallet.address, bitcoin.networks.bitcoin));
    const [tokenUtxoRows, allAssetOutpoints] = await Promise.all([
      this.client.getAddressUtxos(signer, {
        address: wallet.address,
        tickId: token.mrc20Id,
        cursor: 0,
        size: 200,
      }).catch(() => [] as Mrc20AddressUtxoRow[]),
      this.collectAllAssetOutpoints(signer),
    ]);
    const targetTokenOutpoints = new Set(tokenUtxoRows.map((r) => utxoKey(r.txId, r.outputIndex)));

    const toSignInputs: Array<{ index: number; sighashTypes: number[] }> = [];
    let walletInputValueSats = 0;
    for (let i = 0; i < redeemPsbt.txInputs.length; i += 1) {
      const inp = redeemPsbt.txInputs[i];
      const key = utxoKey(txIdFromInput(inp), inp.index);
      const utxoMeta = getPsbtInputUtxo(redeemPsbt, i);
      const ownedByScript = utxoMeta ? utxoMeta.script.equals(walletScript) : false;
      const ownedByKnownAsset = targetTokenOutpoints.has(key) || allAssetOutpoints.has(key);
      if (!ownedByScript && !ownedByKnownAsset) {
        continue;
      }
      if (!utxoMeta || !Number.isFinite(utxoMeta.value) || utxoMeta.value < 0) {
        throw new Error(`Redeem PSBT wallet input[${i}] is missing verifiable UTXO metadata; refusing to sign.`);
      }
      if (allAssetOutpoints.has(key) && !targetTokenOutpoints.has(key)) {
        throw new Error(
          `Redeem PSBT wallet input[${i}] (${key}) belongs to a different MRC-20 asset; refusing to sign.`,
        );
      }
      walletInputValueSats += utxoMeta.value;
      toSignInputs.push({ index: i, sighashTypes: [SIGHASH_ALL] });
    }
    if (toSignInputs.length === 0) {
      throw new Error('Redeem PSBT contains no verifiable inputs belonging to this wallet; refusing to sign.');
    }

    let walletOutputValueSats = 0;
    for (const out of redeemPsbt.txOutputs) {
      const val = Number(out.value || 0);
      if (!Number.isFinite(val) || val < 0) {
        throw new Error('Redeem PSBT contains an invalid output value; refusing to sign.');
      }
      if (outputAddressSafe(out.script) === wallet.address) {
        walletOutputValueSats += val;
      }
    }
    if (walletOutputValueSats < BTC_DUST_SATS) {
      throw new Error(
        `Redeem PSBT does not return BTC payout to wallet address ${wallet.address} (got ${walletOutputValueSats} sats); refusing to sign.`,
      );
    }
    const maxRedeemFeeAllowance = maxSelfTransferRevealFeeSats(feeRate);
    if (walletInputValueSats - walletOutputValueSats > maxRedeemFeeAllowance) {
      throw new Error(
        `Redeem PSBT drains ${walletInputValueSats - walletOutputValueSats} sats net from wallet (max fee allowance ${maxRedeemFeeAllowance} sats); refusing to sign.`,
      );
    }
    const previewPayoutSats = Number(
      preview?.redeemBtcSats ?? preview?.btcAmount ?? preview?.receiveSats ?? preview?.amount ?? 0,
    );
    if (Number.isFinite(previewPayoutSats) && previewPayoutSats >= BTC_DUST_SATS) {
      const minExpectedPayout = Math.max(
        BTC_DUST_SATS,
        Math.floor(previewPayoutSats * 0.9) - maxRedeemFeeAllowance,
      );
      if (walletOutputValueSats < minExpectedPayout) {
        throw new Error(
          `Redeem PSBT wallet payout (${walletOutputValueSats} sats) is below preview expectation (${previewPayoutSats} sats); refusing to sign.`,
        );
      }
    }

    const signed = await wallet.signPsbt({
      psbtHex: psbtRaw,
      autoFinalized: false,
      toSignInputs,
    });
    const signedHex = String(signed.psbtHex || '').trim();
    if (!signedHex) {
      throw new Error('BTC wallet failed to sign ID-Coin redeem PSBT.');
    }

    const commitRes = await this.client.redeemIdCoinCommit(signer, {
      orderId: preOrderId,
      psbtRaw: signedHex,
      networkFeeRate: feeRate,
    });

    return {
      token,
      orderId: preOrderId,
      amount,
      txId: String(commitRes.txId ?? commitRes.revealTxId ?? '').trim() || undefined,
      preview,
      raw: commitRes,
    };
  }
}
