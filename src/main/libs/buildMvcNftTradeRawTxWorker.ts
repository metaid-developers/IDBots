/**
 * MVC NFT trade worker (sell / cancelSell / buy): runs in subprocess via
 * ELECTRON_RUN_AS_NODE to avoid meta-contract "instanceof" issues in the
 * Electron main process (same pattern as buildMvcNftTransferRawTxWorker).
 *
 * Builds on NFT v3 + Market V2 (SIGHASH_ALL) with the offline builders in
 * mvc-nft-market-v2 and never broadcasts. Every action is TWO chained txs and
 * the parent broadcasts stage 1 first, then stage 2, and owns retries:
 *   sell:       fundingTx creates the listing contract (the listing UTXO is
 *               fundingTxid:0); tx moves the NFT into it.
 *   cancelSell  fundingTx mints the unlock-check UTXO; tx calls cancel() and
 *               returns the NFT to the seller.
 *   buy         fundingTx mints the unlock-check UTXO; tx calls the listing's
 *               sell() and delivers the NFT to the buyer.
 * Listing facts (seller, ask, platform fee) are read from the on-chain listing
 * script; caller-supplied values are only cross-checked against it. Every
 * input of both txs is verified with the full script interpreter before the
 * worker prints a result.
 */

import { mvc } from 'meta-contract';
import { getMvcWallet, parseAddressIndexFromPath } from '../services/metabotWalletService';
import { selectMvcFundingUtxos } from '../services/tokenTransferAdapters';
import { fetchMvcFundingUtxos, type MvcNftUpstreamOptions } from './mvcNftWorkerApi';
import {
  buildMarketV2CancelTxs,
  buildMarketV2ListTxs,
  buildMarketV2SpaceBuyTxs,
  toBigInt,
  type MarketV2FundingUtxo,
  type MarketV2Listing,
  type MarketV2TxPair,
} from './mvc-nft-market-v2';
import {
  createLockedNftLocator,
  createMarketV2ChainReader,
  locateNftV3Utxo,
  resolveMarketV2ListingForToken,
} from './mvcNftMarketV2Resolver';

const DEFAULT_PATH = "m/44'/10001'/0'/0/0";
// IDBots product floor for listings (the Market V2 contract floor is the
// 546-sat dust limit). Mirrors MVC_NFT_MIN_SELL_PRICE_SATS in mvcNftService.
const MIN_SELL_PRICE_SATS = 22000n;

type TradeAction = 'sell' | 'cancelSell' | 'buy';

interface TradeWorkerPayload {
  action: TradeAction;
  codehash: string;
  genesis: string;
  tokenIndex: string;
  feeRate: number;
  excludeOutpoints?: string[];
  /** sell only: SPACE ask in satoshis. */
  priceSats?: number | string;
  /** sell only: optional platform fee baked into the listing. */
  platformFee?: { address: string; bps: number; minSats?: number | string };
  /** sell only: 8-byte listing nonce as hex (defaults to random). */
  saltHex?: string;
  /** cancelSell / buy only: listing contract UTXO. Omit to resolve the live listing on chain. */
  listing?: { txId: string; outputIndex: number };
  /** cancelSell / buy only: cross-check the on-chain listing against these. */
  expectedPriceSats?: number | string;
  expectedSellerAddress?: string;
  /** buy only: buyer ceiling for ask + platform fee. */
  maxTotalSpendSats?: number | string;
}

interface BuiltTrade {
  pair: MarketV2TxPair;
  listing: MarketV2Listing;
  priceSats: bigint;
  feeSats: bigint;
}

function logStep(message: string, details?: Record<string, unknown>): void {
  try {
    const suffix = details ? ` ${JSON.stringify(details)}` : '';
    process.stderr.write(`[buildMvcNftTradeRawTxWorker] ${message}${suffix}\n`);
  } catch {
    // ignore logging failures
  }
}

function getMessage(err: unknown): string {
  if (err != null && typeof err === 'object' && 'message' in err && typeof (err as Error).message === 'string') {
    return (err as Error).message;
  }
  return String(err);
}

function fail(error: string): never {
  console.log(JSON.stringify({ success: false, error }));
  process.exit(1);
}

function normalizeExcludeOutpoints(input: unknown): Set<string> {
  if (!Array.isArray(input)) return new Set();
  return new Set(
    input
      .map((item) => String(item || '').trim().toLowerCase())
      .filter((value) => /^[0-9a-f]{64}:\d+$/.test(value)),
  );
}

/** Confirmed wallet UTXOs first (the builder spends 0-conf ones only as a last resort). */
async function loadFundingUtxos(address: string, excludeOutpoints: Set<string>): Promise<MarketV2FundingUtxo[]> {
  const allUtxos = await fetchMvcFundingUtxos(address, { logStep });
  const candidates = allUtxos
    .map((utxo) => ({
      txId: String(utxo.txid || '').trim(),
      outputIndex: Number(utxo.outIndex),
      satoshis: Number(utxo.value),
      height: Number(utxo.height),
    }))
    .filter((utxo) => {
      const key = `${utxo.txId.toLowerCase()}:${utxo.outputIndex}`;
      return /^[0-9a-f]{64}$/i.test(utxo.txId) && Number.isInteger(utxo.outputIndex) && utxo.outputIndex >= 0 && utxo.satoshis > 600 && !excludeOutpoints.has(key);
    });
  const ordered = selectMvcFundingUtxos(candidates);
  logStep('Fetched MVC NFT trade funding candidates', {
    candidateOutpoints: ordered.map((utxo) => `${utxo.txId}:${utxo.outputIndex}`),
    excludedOutpoints: Array.from(excludeOutpoints),
  });
  return ordered.map((utxo) => ({
    txId: utxo.txId,
    outputIndex: utxo.outputIndex,
    satoshis: utxo.satoshis,
    address,
    confirmed: utxo.height == null ? undefined : Number(utxo.height) > 0,
  }));
}

function parseListingOutpoint(input: unknown): { txId: string; outputIndex: number } | undefined {
  if (input == null || typeof input !== 'object') return undefined;
  const record = input as { txId?: unknown; outputIndex?: unknown };
  const txId = String(record.txId || '').trim().toLowerCase();
  const outputIndex = Number(record.outputIndex);
  if (!/^[0-9a-f]{64}$/.test(txId) || !Number.isInteger(outputIndex) || outputIndex < 0) {
    fail('listing.txId (64 hex) and listing.outputIndex (non-negative integer) are required when a listing is given');
  }
  return { txId, outputIndex };
}

function optionalBigInt(value: unknown, label: string): bigint | undefined {
  if (value == null || value === '') return undefined;
  return toBigInt(value as number | string, label);
}

async function main(): Promise<void> {
  const mnemonic = process.env.IDBOTS_METABOT_MNEMONIC?.trim();
  const pathStr = (process.env.IDBOTS_METABOT_PATH || DEFAULT_PATH).trim();
  if (!mnemonic) {
    fail('IDBOTS_METABOT_MNEMONIC required');
  }

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as TradeWorkerPayload;

  const action = String(payload.action || '').trim() as TradeAction;
  if (action !== 'sell' && action !== 'cancelSell' && action !== 'buy') {
    fail('action must be sell, cancelSell, or buy');
  }
  const codehash = String(payload.codehash || '').trim().toLowerCase();
  const genesis = String(payload.genesis || '').trim().toLowerCase();
  const tokenIndex = String(payload.tokenIndex || '').trim();
  const feeRate = Number(payload.feeRate);
  if (!/^[0-9a-f]{40}$/.test(codehash) || !/^[0-9a-f]{40}$/.test(genesis) || !/^\d+$/.test(tokenIndex) || !Number.isFinite(feeRate) || feeRate <= 0) {
    fail('Invalid payload for MVC NFT trade raw tx worker');
  }
  if (action === 'sell') {
    const price = optionalBigInt(payload.priceSats, 'priceSats');
    if (price == null || price < MIN_SELL_PRICE_SATS) {
      fail(`Selling Price must be greater than or equals to ${MIN_SELL_PRICE_SATS} satoshis. 销售价格最低为${MIN_SELL_PRICE_SATS}聪。`);
    }
  }
  const givenListing = parseListingOutpoint(payload.listing);
  const expectedPriceSats = optionalBigInt(payload.expectedPriceSats, 'expectedPriceSats');
  const expectedSellerAddress = String(payload.expectedSellerAddress || '').trim() || undefined;
  const maxTotalSpendSats = optionalBigInt(payload.maxTotalSpendSats, 'maxTotalSpendSats');
  const saltHex = String(payload.saltHex || '').trim();
  if (saltHex && !/^[0-9a-f]{16}$/.test(saltHex)) {
    fail('saltHex must be 16 hex characters (8 bytes)');
  }

  const addressIndex = parseAddressIndexFromPath(pathStr);
  const mvcWallet = await getMvcWallet(mnemonic, addressIndex);
  const traderAddress = mvcWallet.getAddress();
  const traderKey = mvc.PrivateKey.fromWIF(mvcWallet.getPrivateKey());

  const excludeOutpoints = normalizeExcludeOutpoints(payload.excludeOutpoints);
  const fundingUtxos = await loadFundingUtxos(traderAddress, excludeOutpoints);
  if (fundingUtxos.length === 0) {
    fail('No spendable MVC UTXOs after exclusions');
  }

  const upstream: MvcNftUpstreamOptions = { logStep };
  const reader = createMarketV2ChainReader(upstream);
  // `genesis` is the collection genesis as indexers expose it; the builders
  // accept that form or the raw on-chain genesisHash.
  const target = { codehash, genesis, tokenIndex };

  let built: BuiltTrade;
  if (action === 'sell') {
    const nftUtxo = await locateNftV3Utxo(upstream, target, traderAddress);
    if (!nftUtxo) {
      throw new Error(`NFT #${tokenIndex} (genesis ${genesis}) is not held by this wallet`);
    }
    const result = await buildMarketV2ListTxs({
      reader,
      sellerKey: traderKey,
      sellerAddress: traderAddress,
      nftUtxo,
      priceSats: optionalBigInt(payload.priceSats, 'priceSats') as bigint,
      feeRate,
      fundingUtxos,
      expected: target,
      ...(payload.platformFee
        ? {
            platformFee: {
              address: String(payload.platformFee.address || '').trim(),
              bps: Number(payload.platformFee.bps),
              ...(payload.platformFee.minSats != null ? { minSats: payload.platformFee.minSats } : {}),
            },
          }
        : {}),
      ...(saltHex ? { salt: Buffer.from(saltHex, 'hex') } : {}),
    });
    built = { pair: result, listing: result.listing, priceSats: result.priceSats, feeSats: result.feeSats };
  } else {
    const outpoint = givenListing ?? (await resolveMarketV2ListingForToken(upstream, target))?.listing;
    if (!outpoint) {
      throw new Error(`No live sell order on chain for NFT #${tokenIndex} (genesis ${genesis})`);
    }
    const shared = {
      reader,
      feeRate,
      fundingUtxos,
      locateLockedNft: createLockedNftLocator(upstream),
      listing: outpoint,
      expected: {
        ...target,
        ...(expectedSellerAddress ? { sellerAddress: expectedSellerAddress } : {}),
        ...(expectedPriceSats != null ? { priceSats: expectedPriceSats } : {}),
      },
    };
    const result = action === 'cancelSell'
      ? await buildMarketV2CancelTxs({ ...shared, sellerKey: traderKey, sellerAddress: traderAddress })
      : await buildMarketV2SpaceBuyTxs({
        ...shared,
        buyerKey: traderKey,
        buyerAddress: traderAddress,
        ...(maxTotalSpendSats != null ? { maxTotalSpendSats } : {}),
      }).catch((error: unknown) => {
        // The SDK's protective check names the amounts; say what the caller can do about it.
        const message = getMessage(error);
        const fee = /fee=(\d+)/.exec(message)?.[1];
        if (!fee || !message.includes('exceeds buyer maxTotalSpend')) throw error;
        throw new Error(
          `${message}. The listing carries a platform fee of ${fee} sats on top of the ask; it is only paid when it is accepted explicitly (CLI: platform_fee_sats=${fee}).`,
        );
      });
    built = {
      pair: result,
      listing: result.listing,
      priceSats: result.listing.kind === 'space' ? (result.listing.priceSats ?? 0n) : 0n,
      feeSats: result.listing.feeAmount,
    };
  }

  const { pair, listing } = built;
  console.log(
    JSON.stringify({
      success: true,
      action,
      fundingTxHex: pair.fundingTx.uncheckedSerialize(),
      fundingTxid: pair.fundingTx.id,
      txHex: pair.tx.uncheckedSerialize(),
      txid: pair.tx.id,
      fundingSpentOutpoints: pair.fundingSpentOutpoints,
      spentOutpoints: pair.spentOutpoints,
      // Market V2 additions (additive; the keys above keep their meaning).
      listing: { txId: listing.txId, outputIndex: listing.outputIndex },
      listingKind: listing.kind,
      priceSats: built.priceSats.toString(),
      feeSats: built.feeSats.toString(),
    }),
  );
  logStep('Built MVC NFT trade raw txs locally', {
    action,
    fundingTxid: pair.fundingTx.id,
    txid: pair.tx.id,
    listing: `${listing.txId}:${listing.outputIndex}`,
    listingKind: listing.kind,
  });
}

if (require.main === module) {
  main().catch((err: unknown) => {
    const errorPayload = JSON.stringify({ success: false, error: getMessage(err) });
    console.log(errorPayload);
    console.error(errorPayload);
    process.exit(1);
  });
}
