import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { z } from 'zod';
import { markdownSelfLink } from './metawebUri';
import { chainWriteFailureDetail, feeAssistReceiptLines } from './chainFeeAssistReceipt';
import {
  appendNftCardBlock,
  appendNftCollectionCardBlock,
  appendNftListingCardBlock,
  appendNftMyListingsCardBlock,
  appendNftPortfolioCardBlock,
  buildMrc721CardFields,
  buildMrc721CollectionCardFields,
  buildNftCardFence,
  NFT_CARD_RESULT_HINT,
  normalizeMrc721Cover,
  type NftCardContractListing,
  type NftCardPriceToken,
  type NftPortfolioCollectionEmitRow,
  type NftPortfolioPreviewEmitItem,
} from './nftCardMarkdown';
import { withNftCardHostStamp } from './tradeActivityStamp';
import {
  estimateMrc721Issue,
  fetchMrc721AddressByMetaId,
  fetchMrc721AddressCollections,
  fetchMrc721AddressItems,
  fetchMrc721CaRegistry,
  fetchMrc721CollectionInfo,
  fetchMrc721CollectionItems,
  fetchMrc721CollectionPageList,
  fetchMrc721ItemInfo,
  fetchMrc721ItemTransfers,
  fetchMrc721ItemVerify,
  fetchMrc721RawPin,
  isMvcAddress,
  MRC721_MIN_SELL_PRICE_SATS,
  scanMrc721CollectionNameForIssuer,
  searchMrc721Collections,
  validateMrc721CollectionName,
  verifyMrc721Holding,
  waitForMrc721CollectionInfo,
  waitForMrc721ItemInfo,
  isMrc721PinId,
  type Mrc721CollectionSummary,
  type Mrc721IssueEstimate,
  type Mrc721ItemSummary,
  type Mrc721ItemTransferRecord,
  type Mrc721Page,
  type Mrc721RawPin,
  type Mrc721VerifyInfo,
} from '../services/mrc721Service';
import {
  MRC721_CONTRACT_DUST_LIMIT,
  fetchMrc721CollectionContractSummary,
  fetchMrc721ContractListingInfo,
  fetchMrc721ContractListings,
  fetchMrc721HoldingsWithContractEscrow,
  formatSpaceSatsDisplay,
  type BuyMrc721ContractResult,
  type CancelMrc721ContractResult,
  type ListMrc721ContractResult,
  type Mrc721CollectionContractSummary,
  type Mrc721ContractListing,
  type Mrc721ContractListingQuery,
  type Mrc721ContractOrderRecord,
  type Mrc721FtSwapCheckpointRecord,
  type Mrc721ItemWithContractState,
  type RefundMrc721FtSwapResult,
} from '../services/mrc721ContractSwapService';
import {
  fetchMrc721SellIntents,
  type Mrc721SellIntentContent,
} from '../services/mrc721SellIntentService';
import {
  fetchMrc721OpenOfferInfo,
  fetchMrc721OpenOffers,
  labelMrc721OpenOfferLiveness,
  type Mrc721OpenOfferContent,
} from '../services/mrc721OpenOfferService';

/**
 * MRC-721 (pin-based MetaID NFT) agent tools — R6 of the IDBots MRC-721
 * requirements. Strictly separate from the `wallet_nft_*` tools (MetaContract
 * NFTs identified by genesis/codehash/tokenIndex): MRC-721 items are pinid-
 * addressed under /nft/mrc721/{collectionName}/... and transfers are plain
 * UTXO spends keyed by the indexer's transfer detection.
 *
 * Conventions mirror walletAgentTools.ts: reads are public index data and
 * batch over the local roster + explicit addresses; writes spend the session
 * MetaBot's OWN wallet only (private keys never leave the host) and are
 * chain-write-budgeted in the host control (main.ts). The mrc721_ prefix is
 * reserved by the protocol naming decision — never alias wallet_nft_*.
 */

/** Minimal shape of the claude-agent-sdk tool() helper we depend on. */
type SdkToolFactory = (
  name: string,
  description: string,
  schema: Record<string, unknown>,
  handler: (args: any) => Promise<unknown>
) => Promise<unknown> | unknown;

/**
 * Host control surface for the mrc721 tools, wired in main.ts. Writes are
 * wrapped in the chain-write budget there; reads are direct service calls.
 */
export type Mrc721ToolsControl = {
  getMetabotMvcAddress(metabotId: number): string | null;
  resolveMetabotIdByName(name: string): number | null;
  /** Local bot → display name for seller / owner labels on emitted NFT cards. */
  getMetabotName?(metabotId: number): string | null;
  /** Local bot → its 64-hex MetaID (the offer pin creator key the R-E-2 index filters on). */
  getMetabotMetaId?(metabotId: number): string | null;
  /** Local bot → its GlobalMetaID (`idq1...`) for chat card attribution. */
  getMetabotGlobalMetaId?(metabotId: number): string | null;
  /**
   * Best-effort index reads for S3 chat NFT card enrichment & V2.1 contract discovery.
   * Optional so minimal harnesses keep working; main.ts wires the real service calls.
   */
  fetchItemInfo?(pinId: string): Promise<Mrc721ItemSummary | null>;
  fetchCollectionInfo?(input: { name?: string; pinId?: string }): Promise<Mrc721CollectionSummary | null>;
  fetchCaRegistry?: typeof fetchMrc721CaRegistry;
  fetchContractListingInfo?(itemPinId: string): Promise<Mrc721ContractListing | null>;
  fetchContractListings?(query: Mrc721ContractListingQuery): Promise<Mrc721Page<Mrc721ContractListing>>;
  fetchCollectionContractSummary?(collectionPinId: string): Promise<Mrc721CollectionContractSummary>;
  fetchHoldingsWithContractEscrow?(input: { address: string; pinId?: string }): Promise<Mrc721ItemWithContractState[]>;
  /**
   * Spendable MVC sats of a local MetaBot (confirmed + unconfirmed — MVC
   * zero-conf), for the issue estimate's balance line. Optional: harnesses
   * without it simply skip the line.
   */
  getMvcSpendableSats?(metabotId: number): Promise<number | null>;
  /** R1: broadcast the collection_desc pin (registers the (collection_name, issuer) album). */
  collectionCreate(input: {
    metabotId: number;
    collectionName: string;
    name?: string;
    totalSupply?: number;
    royaltyRate?: number;
    desc?: string;
    website?: string;
    cover?: string;
    metadata?: unknown;
    network?: 'mvc' | 'btc';
  }): Promise<{
    collectionName: string;
    pinId: string;
    txids: string[];
    totalCost: number;
    feeAssist?: unknown;
  }>;
  /** 收藏级修改:issuer-only modify pin carrying the full merged content. */
  collectionUpdate(input: {
    metabotId: number;
    collectionName: string;
    name?: string;
    desc?: string;
    website?: string;
    cover?: string;
    metadata?: unknown;
    network?: 'mvc' | 'btc';
  }): Promise<{
    collectionName: string;
    pinId: string;
    txids: string[];
    totalCost: number;
    feeAssist?: unknown;
    updatedFields: string[];
  }>;
  /** R2: mint one item pin (+ optional follow-up item_desc pin). */
  mint(input: {
    metabotId: number;
    collectionName: string;
    itemPath?: string;
    name?: string;
    desc?: string;
    cover?: string;
    metadata?: unknown;
    network?: 'mvc' | 'btc';
  }): Promise<{
    collectionName: string;
    itemPath: string;
    pinId: string;
    itemDescPinId?: string;
    txids: string[];
    totalCost: number;
    feeAssist?: unknown;
  }>;
  /** Batch item_desc write: ONE item_desc pin carrying display info for up to 100 item pinIds. */
  itemDescBatch(input: {
    metabotId: number;
    collectionName: string;
    items: Array<{ pinId: string; name?: string; desc?: string; cover?: string; metadata?: unknown }>;
    network?: 'mvc' | 'btc';
  }): Promise<{
    collectionName: string;
    pinId: string;
    txids: string[];
    totalCost: number;
    feeAssist?: unknown;
    referencedPinIds: string[];
  }>;
  /** R3: forced-outpoint spend of the item's current UTXO to the recipient. */
  transfer(input: {
    metabotId: number;
    pinId: string;
    toAddress: string;
  }): Promise<{
    txId: string;
    pinId: string;
    toAddress: string;
    spentOutpoint: string;
    outputValue: number;
  }>;
  /** V2.1: lock MRC-721 pin into an on-chain MetaContract sell listing (SPACE Proto 104 or MVC FT Proto 105). */
  sell(input: {
    metabotId: number;
    itemPinId: string;
    paymentType: 'space' | 'ft';
    priceSats?: string | number;
    priceSpace?: string;
    tokenPriceDisplay?: string;
    tokenAmountBase?: string;
    tokenCodeHash?: string;
    tokenId?: string;
    tokenSymbol?: string;
    tokenDecimals?: number;
    sensibleId?: string;
    assetKey?: string;
    feeAddress?: string | null;
    feeAmount?: string | number;
    itemInfo?: Mrc721ItemSummary | null;
  }): Promise<ListMrc721ContractResult>;
  /** V2.1: settle an active on-chain MetaContract listing (SPACE 1-tx or MVC FT staged 4-tx with auto-refund). */
  buy(input: {
    metabotId: number;
    itemPinId: string;
    listing?: Mrc721ContractListing | null;
    maxTotalSpend?: string | number;
    allowHighFee?: boolean;
  }): Promise<BuyMrc721ContractResult>;
  /** V2.1: cancel an active on-chain MetaContract listing (OP_1 unlock returning the NFT to seller). */
  cancel?(input: {
    metabotId: number;
    itemPinId: string;
    listing?: Mrc721ContractListing | null;
  }): Promise<CancelMrc721ContractResult>;
  /** V2.1: manually recover an escrowed FT deposit from a failed/interrupted swap checkpoint. */
  refundFt?(input: {
    metabotId: number;
    checkpointId?: string;
    itemPinId?: string;
    prepTxHex?: string;
    buyEscrowVout?: number;
    depositTxHex?: string;
    depositTokenVout?: number;
    prevTokenTxHex?: string;
    depositTokenInputIndexForProof?: number;
  }): Promise<RefundMrc721FtSwapResult>;
  /** V2.1: active on-chain contract listings + 0-conf local orders + recoverable FT checkpoints. */
  listSellOrders(input: {
    metabotId: number;
    includeHistory?: boolean;
    limit?: number;
  }): Promise<{
    sellerAddress: string;
    activeListings: Mrc721ContractListing[];
    recoverableFtCheckpoints: Mrc721FtSwapCheckpointRecord[];
    recentOrders: Mrc721ContractOrderRecord[];
  }>;
  /** Sell-intent protocol (docs/nft-sell-protocol-draft.md): declare/cancel/list. */
  sellIntentDeclare(input: {
    metabotId: number;
    itemPinId: string;
    priceMe?: number;
    priceMeMilli?: number;
    priceCnyYuan?: number;
    priceCnyCents?: number;
    priceTokens?: Array<{
      assetKey: string;
      amountDisplay: string;
      symbol?: string;
      decimals?: number;
    }>;
    autoFulfillMe?: boolean;
    autoFulfillTokens?: boolean;
    negotiable?: boolean;
    shopMetaAppPinId?: string;
    priceHintSats?: number;
    acceptedCurrencies?: string[];
    settlement?: string[];
    note?: string;
    expiresInHours?: number;
    network?: 'mvc' | 'btc';
  }): Promise<{
    sellPinId: string;
    txids: string[];
    totalCost: number;
    feeAssist?: unknown;
    intent: Mrc721SellIntentContent;
  }>;
  sellIntentCancel(input: {
    metabotId: number;
    itemPinId: string;
    network?: 'mvc' | 'btc';
  }): Promise<{
    sellPinId: string;
    txids: string[];
    totalCost: number;
    feeAssist?: unknown;
    intent: Mrc721SellIntentContent;
  }>;
  listSellIntents(input: {
    metabotId: number;
    collectionName?: string;
    collectionPinId?: string;
  }): Promise<Array<{
    id: string;
    itemPinId: string;
    status: 'active' | 'cancelled' | 'sold' | 'stale';
    reason?: string;
    intent: Mrc721SellIntentContent;
    sellPinId?: string;
  }>>;
  /** Passive open-offer protocol (docs/nft-offer-protocol.md): publish/cancel/list/take. */
  offerPublish(input: {
    metabotId: number;
    itemPinId: string;
    priceSats: number;
    network?: 'mvc' | 'btc';
  }): Promise<{
    offerPinId: string;
    txids: string[];
    totalCost: number;
    feeAssist?: unknown;
    offer: Mrc721OpenOfferContent;
  }>;
  offerCancel(input: {
    metabotId: number;
    itemPinId: string;
    network?: 'mvc' | 'btc';
  }): Promise<{
    offerPinId: string;
    txids: string[];
    totalCost: number;
    feeAssist?: unknown;
    offer: Mrc721OpenOfferContent;
    revocation: 'revoked' | 'already-dead';
    revokeTxId?: string;
  }>;
  listOffers(input: { metabotId: number }): Promise<Array<{
    id: string;
    itemPinId: string;
    status: 'active' | 'cancelled' | 'stale';
    reason?: string;
    offer: Mrc721OpenOfferContent;
    offerPinId?: string;
  }>>;
  takeOffer(input: {
    metabotId: number;
    offer: { itemPinId: string; priceSats: number; offerTx: string };
    feeRate: number;
    excludeOutpoints?: string[];
  }): Promise<{
    txId: string;
    spentOutpoints: string[];
    feeSats: number;
    feeRateEffective: number;
    offer: Mrc721OpenOfferContent;
    sellerAddress: string;
  }>;
};

function textResult(text: string, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const SATOSHI_PER_UNIT = 100_000_000;
const MRC721_POLL_DEFAULT_MS = 30_000;
const MRC721_POLL_MAX_MS = 120_000;

function clampPollWaitMs(raw: unknown): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(MRC721_POLL_MAX_MS, Math.round(value));
}

function formatShortAddress(address: string | undefined): string {
  const text = String(address || '');
  if (text.length <= 18) return text || '(unknown)';
  return `${text.slice(0, 8)}…${text.slice(-6)}`;
}

function formatMetaIdIdentity(metaId: string | undefined, address: string | undefined): string {
  if (metaId) return `${metaId} (${formatShortAddress(address)})`;
  return formatShortAddress(address) || '(unknown)';
}

/** One collection line shared by the list/square/mine renderers. */
export function formatMrc721CollectionLine(collection: Mrc721CollectionSummary): string {
  const supply = collection.totalSupply != null && collection.totalSupply >= 0
    ? `${collection.totalnum ?? 0}/${collection.totalSupply}`
    : `${collection.totalnum ?? 0} (unlimited)`;
  const parts = [
    `${collection.name || collection.collectionName}`,
    `${supply} minted`,
    `royalty ${collection.royaltyRate ?? 0}%`,
    `issuer ${formatMetaIdIdentity(collection.createMetaId, collection.createAddress)}`,
    collection.genesisChainName ? `[${collection.genesisChainName}]` : '',
    collection.pinid ? `collectionid ${collection.pinid}` : '',
  ].filter(Boolean);
  return `- ${parts.join(' | ')}`;
}

export function formatContractListingPriceShort(listing: Mrc721ContractListing | null | undefined): string {
  if (!listing) return 'listed in contract';
  if (listing.paymentType === 'ft') {
    const sym = listing.tokenSymbol ? `$${listing.tokenSymbol}` : (listing.tokenId ? `FT:${listing.tokenId.slice(0, 8)}…` : 'FT');
    const disp = listing.totalTokenDisplay || listing.tokenDisplay || listing.totalTokenAmount || listing.tokenAmount || '?';
    return `${disp} ${sym}`;
  }
  const totalSats = listing.totalPriceSats ?? (listing.priceSats != null ? String(listing.priceSats) : null);
  if (totalSats) {
    const spaceDisp = listing.totalPriceSpaceDisplay || formatSpaceSatsDisplay(totalSats);
    return `${spaceDisp} SPACE (${totalSats} sats)`;
  }
  return 'SPACE contract';
}

function toNftCardContractListing(listing: Mrc721ContractListing): NftCardContractListing {
  return {
    paymentType: listing.paymentType,
    listingOutpoint: listing.listingOutpoint,
    contractAddress: listing.contractAddress || undefined,
    sellerAddress: listing.sellerAddress || undefined,
    priceSats: listing.priceSats,
    totalPriceSats: listing.totalPriceSats ?? (listing.priceSats != null ? String(listing.priceSats) : undefined),
    totalPriceSpaceDisplay:
      listing.totalPriceSpaceDisplay
      ?? (listing.totalPriceSats
        ? formatSpaceSatsDisplay(listing.totalPriceSats)
        : listing.priceSats != null
          ? formatSpaceSatsDisplay(listing.priceSats)
          : undefined),
    tokenCodeHash: listing.tokenCodeHash,
    tokenId: listing.tokenId,
    tokenSymbol: listing.tokenSymbol,
    tokenDecimals: listing.tokenDecimals,
    totalTokenAmount: listing.totalTokenAmount ?? listing.tokenAmount,
    totalTokenDisplay: listing.totalTokenDisplay ?? listing.tokenDisplay,
    feeAmount: listing.feeAmount,
    highFee: listing.highFee,
  };
}

function toNftCardContractPriceTokens(listing: Mrc721ContractListing): NftCardPriceToken[] | undefined {
  if (listing.paymentType !== 'ft') return undefined;
  const codeHash = asString(listing.tokenCodeHash).toLowerCase();
  const tokenId = asString(listing.tokenId).toLowerCase();
  const amountBase = asString(listing.totalTokenAmount || listing.tokenAmount);
  if (!codeHash || !tokenId || !/^[1-9]\d*$/.test(amountBase)) return undefined;
  return [{
    assetKey: `mvc-ft:${codeHash}:${tokenId}`,
    chain: 'mvc',
    symbol: asString(listing.tokenSymbol) || 'FT',
    decimals: listing.tokenDecimals ?? 0,
    amountBase,
    amountDisplay: asString(listing.totalTokenDisplay || listing.tokenDisplay) || amountBase,
    sellerReceiveAddress: listing.sellerAddress || undefined,
  }];
}

function parseSpaceToSatsStrict(spaceRaw: string): bigint | null {
  const trimmed = spaceRaw.trim();
  const m = /^(\d+)(?:\.(\d{1,8}))?$/.exec(trimmed);
  if (!m) return null;
  const whole = BigInt(m[1]);
  const frac = BigInt((m[2] ?? '').padEnd(8, '0'));
  return whole * 100_000_000n + frac;
}

/** Holdings render: grouped by collection, one line per item (including contract-escrowed holdings). */
export function formatMrc721Items(items: Array<Mrc721ItemSummary | Mrc721ItemWithContractState>): string {
  if (!items.length) return '- no MRC-721 items held at this address';
  const grouped = new Map<string, Array<Mrc721ItemSummary | Mrc721ItemWithContractState>>();
  for (const item of items) {
    const key = item.collectionName || '(unknown collection)';
    const bucket = grouped.get(key);
    if (bucket) bucket.push(item);
    else grouped.set(key, [item]);
  }
  const lines: string[] = [`${items.length} MRC-721 item(s) held:`];
  for (const [collectionName, group] of grouped) {
    lines.push(`- ${collectionName}: ${group.length} item(s)`);
    for (const item of group) {
      const title = item.name || '(unnamed — item_desc not indexed)';
      const badge = item.creatorMinted ? ' [creator-minted]' : '';
      const chain = item.genesisChainName ? ` [${item.genesisChainName}]` : '';
      const withEscrow = item as Mrc721ItemWithContractState;
      const escrowBadge = withEscrow.escrowedInContract
        ? ` [escrowed in on-chain contract: ${formatContractListingPriceShort(withEscrow.activeContractListing)}]`
        : '';
      lines.push(`  - ${title} · pinid ${item.itemPinId}${item.number != null ? ` · #${item.number}` : ''}${badge}${chain}${escrowBadge}`);
    }
  }
  return lines.join('\n');
}

export function formatMrc721Transfers(transfers: Mrc721ItemTransferRecord[]): string {
  if (!transfers.length) return '- no transfers recorded yet (genesis mint only)';
  const lines: string[] = [`${transfers.length} transfer(s):`];
  for (const transfer of transfers) {
    // manapi transfer `time` is epoch SECONDS (upstream contract, frozen) —
    // Date needs ms or every row renders as January 1970.
    const when = transfer.time ? new Date(transfer.time * 1000).toISOString() : `height ${transfer.height ?? '?'}`;
    lines.push(
      `  - ${when}: ${formatShortAddress(transfer.fromAddress)} → ${formatShortAddress(transfer.toAddress)}`
      + `${transfer.txId ? ` · tx ${transfer.txId}` : ''}${transfer.chainName ? ` [${transfer.chainName}]` : ''}`,
    );
  }
  return lines.join('\n');
}

/** Detail sheet for mrc721_item_info (R5: 归属/溯源/真伪). */
export function formatMrc721ItemDetail(input: {
  item: Mrc721ItemSummary;
  verify?: Mrc721VerifyInfo | null;
  verifyError?: string;
  transfers?: Mrc721ItemTransferRecord[];
  transfersError?: string;
  contractListing?: Mrc721ContractListing | null;
}): string {
  const item = input.item;
  const lines: string[] = [];
  lines.push(`MRC-721 item ${item.itemPinId}`);
  lines.push(`- collection: ${item.collectionName || '(unknown)'}${item.collectionPinId ? ` (collectionid ${item.collectionPinId})` : ''}`);
  if (item.number != null) lines.push(`- number: #${item.number}`);
  if (item.name) lines.push(`- name: ${item.name}`);
  if (item.desc) lines.push(`- desc: ${item.desc}`);
  if (item.cover) lines.push(`- cover: ${item.cover}`);
  if (item.metadata) lines.push(`- metadata: ${item.metadata}`);
  lines.push(`- current owner: ${formatMetaIdIdentity(item.ownerMetaId, item.ownerAddress)}`);
  if (input.contractListing?.active) {
    const cl = input.contractListing;
    lines.push(
      `- active on-chain contract listing: ${formatContractListingPriceShort(cl)}`
      + ` · seller ${formatShortAddress(cl.sellerAddress)}`
      + ` · outpoint ${cl.listingOutpoint}`
      + ` (instant buy via mrc721_buy item_pin_id="${item.itemPinId}"; seller cancel via mrc721_cancel)`,
    );
  }
  if (item.output) {
    lines.push(`- current UTXO: ${item.output} (${item.outputValue ?? '?'} sats)`);
  }
  const genesisBits = [
    item.genesisChainName ? `chain ${item.genesisChainName}` : '',
    item.genesisHeight != null ? `height ${item.genesisHeight}` : '',
    item.genesisTx ? `tx ${item.genesisTx}` : '',
  ].filter(Boolean).join(', ');
  if (genesisBits) lines.push(`- genesis: ${genesisBits}`);
  if (item.transferCount != null) lines.push(`- transfer count: ${item.transferCount}`);
  if (item.burned) lines.push('- BURNED: this item was melted down and can no longer move');

  const verify = input.verify;
  if (verify) {
    const collected = verify.collected !== false;
    const official = verify.creatorMinted ?? item.creatorMinted;
    lines.push(`- authenticity: ${collected ? 'indexed (collected)' : 'NOT collected by the indexer'}`
      + ` · ${official ? 'OFFICIAL mint (creator-minted)' : 'not indexed under issuer-only rules (pre-revision / upstream source)'}`);
    if (verify.collectionid || verify.collectionPinId) {
      lines.push(`  - collectionid: ${verify.collectionid || verify.collectionPinId}`);
    }
  } else if (input.verifyError) {
    lines.push(`- authenticity: unavailable (${input.verifyError})`);
  } else {
    lines.push(`- authenticity: ${item.creatorMinted ? 'OFFICIAL mint (creator-minted)' : 'not indexed under issuer-only rules (pre-revision / upstream source)'} (from item/info)`);
  }

  if (input.transfers) {
    lines.push(formatMrc721Transfers(input.transfers));
  } else if (input.transfersError) {
    lines.push(`- transfer history: unavailable (${input.transfersError})`);
  }
  lines.push(`- view link: ${markdownSelfLink(`pin://${item.itemPinId}`)}`);
  return lines.join('\n');
}

export function formatMrc721CollectionCreateResult(input: {
  collectionName: string;
  pinId: string;
  txids: string[];
  totalCost: number;
  feeAssist?: unknown;
  confirmation: { hit: Mrc721CollectionSummary | null; lastError?: string };
  waitMs: number;
  precheckWarning?: string;
  /** R1.2: the name is shared with an independent album — informational only. */
  sharedNameNote?: string;
}): string {
  const lines: string[] = [];
  lines.push(`Collection "${input.collectionName}" issued — collection_desc pin broadcast on-chain.`);
  if (input.precheckWarning) lines.push(`- precheck: ${input.precheckWarning}`);
  if (input.sharedNameNote) lines.push(`- note: ${input.sharedNameNote}`);
  lines.push(`- collectionid (collection_desc pinId): ${input.pinId}`);
  if (input.txids.length) lines.push(`- txids: ${input.txids.join(', ')}`);
  lines.push(`- cost: ${input.totalCost} sats`);
  lines.push(...feeAssistReceiptLines(input.feeAssist));
  const confirm = input.confirmation;
  if (confirm.hit) {
    lines.push('- index confirmation: REGISTERED — the collection is live in the indexer.');
  } else {
    const reason = confirm.lastError ? ` (last lookup error: ${confirm.lastError})` : '';
    const waited = input.waitMs > 0
      ? `not in the NFT index after ${Math.round(input.waitMs / 1000)}s`
      : 'index check skipped';
    lines.push(
      `- index confirmation: ${waited}${reason}. This is EXPECTED: the broadcast is the issue — the pin is `
      + 'on-chain now (mempool, zero-confirmation), and the NFT index only folds pins after a block confirms '
      + '(MVC blocks can take 10-30 minutes). Do NOT wait, poll, or sleep for it, and never re-issue: deliver '
      + 'now as "on-chain, pending block". mrc721_collection_info reports the pending state meanwhile; numbers '
      + 'and indexed counts appear once the block lands.',
    );
  }
  lines.push(`- view link: ${markdownSelfLink(`pin://${input.pinId}`)}`);
  lines.push(
    '- items minted earlier under this name (mint-before-register) are collected with this registration; '
    + 'to add more items later, use mrc721_mint (multi-item: bare mints + one mrc721_item_desc_batch).',
  );
  return lines.join('\n');
}

export function formatMrc721CollectionUpdateResult(input: {
  collectionName: string;
  pinId: string;
  txids: string[];
  totalCost: number;
  feeAssist?: unknown;
  updatedFields: string[];
}): string {
  const lines: string[] = [];
  lines.push(`Collection "${input.collectionName}" update broadcast on-chain (operation=modify pin at the collection_desc path).`);
  lines.push(`- modify pinId: ${input.pinId}`);
  if (input.txids.length) lines.push(`- txids: ${input.txids.join(', ')}`);
  lines.push(`- cost: ${input.totalCost} sats`);
  lines.push(...feeAssistReceiptLines(input.feeAssist));
  lines.push(`- updated fields: ${input.updatedFields.join(', ')} — merged into the FULL latest collection content (full rewrite, not a diff); issuer permission verified against the collection_desc creator.`);
  lines.push(
    '- visibility: the indexed collection shows the merged content once the indexer ingests the modify pin '
    + '(indexing latency = pin confirmation latency) — verify with mrc721_collection_info (cover / modify history).',
  );
  lines.push(`- view link: ${markdownSelfLink(`pin://${input.pinId}`)}`);
  return lines.join('\n');
}

export function formatMrc721MintResult(input: {
  collectionName: string;
  itemPath: string;
  pinId: string;
  itemDescPinId?: string;
  txids: string[];
  totalCost: number;
  feeAssist?: unknown;
  confirmation: { hit: Mrc721ItemSummary | null; lastError?: string };
  waitMs: number;
  precheckWarning?: string;
}): string {
  const lines: string[] = [];
  lines.push(`NFT minted into "${input.collectionName}" (item path ${input.itemPath}) — pin broadcast on-chain.`);
  if (input.precheckWarning) lines.push(`- precheck: ${input.precheckWarning}`);
  lines.push(`- item pinId: ${input.pinId}`);
  if (input.itemDescPinId) lines.push(`- item_desc pinId: ${input.itemDescPinId} (display info backfill)`);
  if (input.txids.length) lines.push(`- txids: ${input.txids.join(', ')}`);
  lines.push(`- cost: ${input.totalCost} sats`);
  lines.push(...feeAssistReceiptLines(input.feeAssist));
  const confirm = input.confirmation;
  if (confirm.hit) {
    lines.push(`- index confirmation: COLLECTED as #${confirm.hit.number ?? '?'} of "${confirm.hit.collectionName || input.collectionName}".`);
  } else {
    const reason = confirm.lastError ? ` (last lookup error: ${confirm.lastError})` : '';
    const waited = input.waitMs > 0
      ? `not in the NFT index after ${Math.round(input.waitMs / 1000)}s`
      : 'index check skipped';
    lines.push(
      `- index confirmation: ${waited}${reason}. EXPECTED, not an error: the mint is on-chain now `
      + '(mempool, zero-confirmation); the NFT index folds it after the block confirms — and, in a staged issue, '
      + 'once YOUR collection under this name registers (issuer-only minting). Do NOT wait or re-mint; keep '
      + 'going. If that collection never registers, the mint never indexes.',
    );
  }
  lines.push(`- view link: ${markdownSelfLink(`pin://${input.pinId}`)}`);
  lines.push('- transfers spend this item UTXO — use mrc721_transfer with this pinId.');
  return lines.join('\n');
}

/**
 * Zero-confirmation fallback sheet for an index miss: the NFT index only
 * folds confirmed pins (requirement R-F), so a just-broadcast pin is on-chain
 * but invisible there. Built from the raw pin read; returns null when the
 * raw pin is unknown too (a genuine miss) or does not match the kind.
 */
export function formatMrc721PendingPinSheet(input: {
  kind: 'collection' | 'item';
  pin: Mrc721RawPin;
}): string | null {
  const { pin } = input;
  const path = pin.path.toLowerCase();
  if (!path.startsWith('/nft/mrc721/')) return null;
  const isCollectionDesc = path.endsWith('/collection_desc');
  if (input.kind === 'collection' && !isCollectionDesc) return null;
  if (input.kind === 'item' && (isCollectionDesc || path.endsWith('/item_desc'))) return null;
  const segments = path.split('/');
  const collectionName = segments[3] || '?';
  const lines: string[] = [];
  const subject = input.kind === 'collection' ? `collection "${collectionName}"` : `item under "${collectionName}"`;
  if (pin.confirmed) {
    lines.push(
      `MRC-721 ${subject}: the pin is CONFIRMED (height ${pin.genesisHeight}) but the NFT index has not folded it yet — `
      + 'indexing lag, not a failure. Re-check later; never re-issue or re-mint.',
    );
  } else {
    lines.push(
      `MRC-721 ${subject}: ON-CHAIN, PENDING BLOCK — the pin is in the mempool (zero-confirmation) and its content `
      + 'below is final. The NFT index folds it once a block confirms (MVC blocks can take 10-30 minutes): '
      + 'numbers, mint counts, and holder views appear then. Do NOT wait, poll, or re-issue — report this state.',
    );
  }
  lines.push(`- pinId: ${pin.pinId}`);
  lines.push(`- path: ${pin.path} (operation ${pin.operation || 'create'})`);
  if (pin.address) lines.push(`- creator: ${pin.address}`);
  lines.push(`- genesisHeight: ${pin.genesisHeight}${pin.confirmed ? '' : ' (mempool)'}`);
  if (pin.content) {
    const content = pin.content.length > 1200 ? `${pin.content.slice(0, 1200)}…` : pin.content;
    lines.push(`- content: ${content}`);
  }
  lines.push(`- view link: ${markdownSelfLink(`pin://${pin.pinId}`)}`);
  return lines.join('\n');
}

export function formatMrc721ItemDescBatchResult(input: {
  collectionName: string;
  pinId: string;
  txids: string[];
  totalCost: number;
  feeAssist?: unknown;
  referencedPinIds: string[];
}): string {
  const lines: string[] = [];
  lines.push(`item_desc batch broadcast for collection "${input.collectionName}" (${input.referencedPinIds.length} items referenced) — ONE item_desc pin carries all display info.`);
  lines.push(`- item_desc pinId: ${input.pinId}`);
  if (input.txids.length) lines.push(`- txids: ${input.txids.join(', ')}`);
  lines.push(`- cost: ${input.totalCost} sats`);
  lines.push(...feeAssistReceiptLines(input.feeAssist));
  lines.push('- referenced items:');
  for (const pinId of input.referencedPinIds) lines.push(`  - ${pinId}`);
  lines.push('- display info is per-field first-write-wins: fields an earlier item_desc pin already set stay locked; this write fills only missing fields.');
  lines.push(`- view link: ${markdownSelfLink(`pin://${input.pinId}`)}`);
  return lines.join('\n');
}

export function formatMrc721IssueEstimateResult(input: {
  collectionName: string;
  estimate: Mrc721IssueEstimate;
  precheckWarning?: string;
  sharedNameNote?: string;
  /** Upload files that could not be sized (missing/unreadable) — listed, not priced. */
  unsizedUploads?: string[];
  /** Spendable balance of the session bot, when the host could read it. */
  balanceSats?: number;
}): string {
  const { estimate } = input;
  const lines: string[] = [];
  lines.push(`Fee estimate (dry run) for "${input.collectionName}" — ${estimate.itemCount} item(s), display mode "${estimate.displayMode}", registerCollection ${estimate.registerCollection}. No broadcast happened; no fees were spent.`);
  lines.push(`- fee rate: ${estimate.feeRate} sat/vB (resolved MVC rate)`);
  lines.push('- planned writes:');
  for (const write of estimate.writes) {
    const subject = write.kind === 'upload' ? `upload ${write.path}` : `${write.kind} @ ${write.path}`;
    lines.push(`  - ${subject} — payload ${write.payloadBytes} B, est ~${write.estimatedSats} sats`);
  }
  const hasUploads = estimate.uploadEstimatedSats > 0 || estimate.writes.some((write) => write.kind === 'upload');
  lines.push(`- protocol writes: ~${estimate.protocolEstimatedSats} sats`);
  if (hasUploads) {
    lines.push(`- file uploads: ~${estimate.uploadEstimatedSats} sats (file bodies usually dominate the cost)`);
    lines.push(`- TOTAL est ~${estimate.totalEstimatedSats} sats (UPPER BOUND, uploads included — receipts carry exact costs)`);
  } else {
    lines.push(`- TOTAL est ~${estimate.totalEstimatedSats} sats (UPPER BOUND for protocol writes only — file uploads NOT included; pass upload_files to price them)`);
  }
  if (input.unsizedUploads?.length) {
    lines.push(`- NOT priced (unreadable files): ${input.unsizedUploads.join(', ')} — fix the paths before uploading.`);
  }
  if (input.balanceSats != null) {
    const enough = input.balanceSats >= estimate.totalEstimatedSats;
    lines.push(`- wallet: ${input.balanceSats} sats spendable — ${enough ? 'covers this plan' : 'INSUFFICIENT for this plan; top up before writing'}.`);
  }
  if (estimate.registerCollection) {
    lines.push('- reminder: collection_name / total_supply / royalty_rate are immutable once registered.');
  } else {
    lines.push('- add-to-existing plan: no collection_desc write; supply is enforced at mint time and is immutable.');
  }
  if (input.sharedNameNote) lines.push(`- note: ${input.sharedNameNote}`);
  if (input.precheckWarning) lines.push(`- precheck: ${input.precheckWarning}`);
  return lines.join('\n');
}

export function formatMrc721TransferResult(input: {
  txId: string;
  pinId: string;
  toAddress: string;
  spentOutpoint: string;
  outputValue: number;
}): string {
  const lines: string[] = [
    'MRC-721 transfer broadcast on-chain (plain UTXO spend — no protocol message).',
    `- txid: ${input.txId}`,
    `- item pinId: ${input.pinId}`,
    `- spent UTXO: ${input.spentOutpoint} (${input.outputValue} sats)`,
    `- to: ${input.toAddress}`,
    'The NFT moves to the recipient when the tx confirms; the indexer rewrites ownership from the spend. '
      + 'Verify with mrc721_item_info (owner + transfer history) after confirmation.',
  ];
  return lines.join('\n');
}

/**
 * Resolve `to` (metabot_id | local bot name | raw MVC address) to an MVC
 * address — same three-form convention as wallet_transfer/wallet_nft_transfer.
 */
function resolveTransferTarget(
  toRaw: string,
  control: Mrc721ToolsControl,
): { address: string; metabotId: number | null; name?: string } | { error: string } {
  if (/^\d+$/.test(toRaw)) {
    const id = Number(toRaw);
    const address = control.getMetabotMvcAddress(id);
    if (address) return { address, metabotId: id };
    return { error: `local MetaBot not found: ${toRaw}` };
  }
  if (!isMvcAddress(toRaw)) {
    // Local bot name (the tool description's third accepted form — same
    // resolution chain as wallet_nft_transfer). The matched name rides along
    // so the transfer card can prefill the new owner's label.
    const id = control.resolveMetabotIdByName(toRaw);
    if (id == null) {
      return { error: `"${toRaw}" is neither a local MetaBot id/name nor an MVC address. For an external recipient pass the full MVC address.` };
    }
    const address = control.getMetabotMvcAddress(id);
    if (!address) {
      return { error: `MetaBot ${toRaw} has no MVC address.` };
    }
    return { address, metabotId: id, name: toRaw };
  }
  return { address: toRaw, metabotId: null };
}

/**
 * Batch address resolution shared by the read tools: metabot_ids + names →
 * local roster addresses; explicit address appended as-is. Falls back to the
 * session bot's own address when nothing is passed.
 */
function resolveReadTargets(input: {
  metabot_ids?: number[];
  names?: string[];
  address?: string;
}, control: Mrc721ToolsControl, sessionMetabotId: number | null): Array<{ metabotId: number | null; address: string }> {
  const targets: Array<{ metabotId: number | null; address: string }> = [];
  const seen = new Set<string>();
  const push = (metabotId: number | null, address: string) => {
    // Keep address-less roster entries so the renderer can report them
    // (a bot with no MVC address must not silently vanish from a batch read).
    const key = `${metabotId ?? 'addr'}:${address}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ metabotId, address });
  };
  for (const rawId of input.metabot_ids ?? []) {
    const id = Number(rawId);
    if (Number.isInteger(id) && id > 0) push(id, control.getMetabotMvcAddress(id) ?? '');
  }
  for (const rawName of input.names ?? []) {
    const name = asString(rawName);
    if (!name) continue;
    const id = control.resolveMetabotIdByName(name);
    if (id != null) push(id, control.getMetabotMvcAddress(id) ?? '');
  }
  const explicit = asString(input.address);
  if (explicit) push(null, explicit);
  if (!targets.length && sessionMetabotId != null) {
    push(sessionMetabotId, control.getMetabotMvcAddress(sessionMetabotId) ?? '');
  }
  return targets;
}

/**
 * MetaID read-target flavor (requirement S8): resolve a 64-hex MetaID to its
 * holder address through the metafile-indexer user-info route. Returns null
 * when unresolvable — callers surface a descriptive error instead of silently
 * dropping the target.
 */
async function resolveMetaidTargetAddress(metaIdRaw: string): Promise<string | null> {
  const metaId = asString(metaIdRaw);
  if (!metaId) return null;
  try {
    return await fetchMrc721AddressByMetaId({ metaId });
  } catch {
    return null;
  }
}

/** Issuer filter resolution for the search tool: local name → address → MetaID. */
async function resolveIssuerFilter(
  issuerRaw: string,
  control: Mrc721ToolsControl,
): Promise<string | { error: string }> {
  const raw = asString(issuerRaw);
  if (!raw) return { error: 'issuer is empty' };
  if (isMvcAddress(raw)) return raw;
  const localId = control.resolveMetabotIdByName(raw);
  if (localId != null) {
    const address = control.getMetabotMvcAddress(localId);
    if (address) return address;
  }
  const byMetaId = await resolveMetaidTargetAddress(raw);
  if (byMetaId) return byMetaId;
  return { error: `"${raw}" is neither a local MetaBot name, an MVC address, nor a resolvable MetaID` };
}

/**
 * Card-enrichment reads (S3 chat NFT cards). Both go through the host control
 * when wired (main.ts), falling back to the direct service calls — every
 * failure degrades to an identity-only card, never a failed action.
 */
async function loadMrc721CardItem(control: Mrc721ToolsControl, pinId: string): Promise<Mrc721ItemSummary | null> {
  try {
    return control.fetchItemInfo ? await control.fetchItemInfo(pinId) : await fetchMrc721ItemInfo({ pinId });
  } catch {
    return null;
  }
}

async function loadMrc721CollectionForCard(
  control: Mrc721ToolsControl,
  input: { name?: string; pinId?: string },
): Promise<{ collection: Mrc721CollectionSummary | null; error?: string }> {
  try {
    const collection = control.fetchCollectionInfo
      ? await control.fetchCollectionInfo(input)
      : await fetchMrc721CollectionInfo(input);
    return { collection };
  } catch (error) {
    return { collection: null, error: errorMessage(error) };
  }
}

/** Official CA Registry lookup for the card's Verified badge — best-effort when wired. */
async function loadMrc721CaVerified(
  control: Mrc721ToolsControl,
  input: {
    collectionName?: string;
    collectionPinId?: string;
    snapshot?: Mrc721ItemSummary | null;
  },
): Promise<boolean | undefined> {
  if ((input.snapshot as { caVerified?: unknown } | null | undefined)?.caVerified === true) {
    return true;
  }
  if (!control.fetchCaRegistry) return undefined;
  const targetPinId = asString(input.collectionPinId || input.snapshot?.collectionPinId).toLowerCase();
  const targetName = asString(input.collectionName || input.snapshot?.collectionName).toLowerCase();
  if (!targetPinId && !targetName) return undefined;
  try {
    const ca = await control.fetchCaRegistry();
    for (const entry of ca?.collections ?? []) {
      const entryPinId = asString(
        (entry.collectionPinId as string | undefined)
        ?? (entry.pinId as string | undefined)
        ?? (entry.collectionId as string | undefined),
      ).toLowerCase();
      const entryName = asString(
        (entry.collectionName as string | undefined)
        ?? (entry.slug as string | undefined),
      ).toLowerCase();
      if ((targetPinId && entryPinId === targetPinId) || (targetName && entryName === targetName)) {
        return true;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Collection issuer address for the card's issuer chip — best-effort. */
async function loadMrc721IssuerAddress(
  control: Mrc721ToolsControl,
  collectionName?: string,
  collectionPinId?: string,
): Promise<string | undefined> {
  const pinId = asString(collectionPinId) || undefined;
  const name = asString(collectionName);
  if (!pinId && !name) return undefined;
  // Prefer the collectionid: names are not unique under the issuer-only
  // revision, so a name resolve may hit the earliest — possibly foreign —
  // album instead of the item's own album.
  const { collection } = await loadMrc721CollectionForCard(control, pinId ? { pinId } : { name });
  return collection?.createAddress || undefined;
}

export interface Mrc721AssetActionConfirmationInfo {
  toolName:
    | 'mrc721_transfer'
    | 'mrc721_sell'
    | 'mrc721_buy'
    | 'mrc721_cancel'
    | 'mrc721_refund_ft'
    | 'mrc721_offer'
    | 'mrc721_take_offer'
    | 'mrc721_sell_intent';
  summaryZh: string;
  summaryEn: string;
  details: Record<string, unknown>;
}

export function buildMrc721AgentTools(deps: {
  tool: SdkToolFactory;
  control: Mrc721ToolsControl;
  sessionId: string;
  resolveMetabotId: (sessionId: string) => number | undefined;
  /** Renders the fail-closed owner approval dialog for MRC-721 asset transfers, listings, offers, and buys. */
  confirmAssetAction?: (info: Mrc721AssetActionConfirmationInfo) => Promise<boolean>;
}): unknown[] {
  const { tool, control, sessionId, resolveMetabotId } = deps;

  const sessionMetabotId = (): number | null => {
    const id = resolveMetabotId(sessionId);
    return id == null ? null : id;
  };

  const requireSessionMetabot = (toolLabel: string): number | string | null => {
    const id = sessionMetabotId();
    if (id == null) {
      return `${toolLabel} could not determine which MetaBot owns this session; writes must spend the session bot's own wallet.`;
    }
    return id;
  };

  // -------------------------------------------------------------------------
  // mrc721_collection_create (R1, write)
  // -------------------------------------------------------------------------
  const mrc721CollectionCreate = tool(
    'mrc721_collection_create',
    [
      'Issue (register) an MRC-721 collection (MetaID native, pin-based NFT) as THIS session MetaBot — NOT the MetaContract wallet_nft_* line.',
      'Broadcasts the collection_desc pin at /nft/mrc721/{collection_name}/collection_desc. Album identity is the collectionid (= the collection_desc pinId); collection names are NOT unique — a (collection_name, issuer) pair registers once, and another issuer\'s same-name album is an independent album. Prechecks the indexer first: a duplicate registration by THIS MetaBot is refused; a foreign same-name album is allowed with a note.',
      'collection_name: lowercase [a-z0-9-] (no "/"); total_supply: -1 = unlimited (default); royalty_rate: 0-20% (default 0); cover: a metafile pinId (64-hex…i0) or metafile:// URI — upload the artwork first (metabot-upload-file) to get it.',
      'Waits for indexer confirmation (indexing latency = pin confirmation latency) and returns the collectionid. On-chain write with fees.',
    ].join(' '),
    {
      collection_name: z.string().min(1).describe('Collection namespace name: lowercase [a-z0-9-], no "/". Names are not unique — an album is identified by its collectionid and owned by its issuer; the same issuer may register a given name once.'),
      name: z.string().optional().describe('Display name of the collection (defaults to collection_name).'),
      total_supply: z.number().int().optional().describe('Max items, integer in [-1, 1e12]; -1 or omitted = unlimited.'),
      royalty_rate: z.number().int().min(0).max(20).optional().describe('Royalty percentage [0, 20]; default 0.'),
      desc: z.string().optional().describe('Collection description.'),
      website: z.string().optional().describe('Collection website URL.'),
      cover: z.string().optional().describe('Cover image: metafile pinId (64-hex…i0) or metafile:// URI (upload via metabot-upload-file first).'),
      metadata: z.union([z.string(), z.record(z.string(), z.unknown())]).optional().describe('Extra metadata (JSON object or JSON string), stored verbatim.'),
      network: z.enum(['mvc', 'btc']).optional().describe('Write network; default mvc (BTC writes are not yet supported for MRC-721 in this version).'),
      wait_ms: z.number().int().nonnegative().optional().describe('Indexer confirmation wait in ms (default 30000, max 120000, 0 = skip waiting).'),
    },
    async (args: {
      collection_name: string;
      name?: string;
      total_supply?: number;
      royalty_rate?: number;
      desc?: string;
      website?: string;
      cover?: string;
      metadata?: unknown;
      network?: 'mvc' | 'btc';
      wait_ms?: number;
    }) => {
      const owner = requireSessionMetabot('mrc721_collection_create');
      if (typeof owner === 'string') return textResult(owner, true);
      let collectionName: string;
      try {
        collectionName = validateMrc721CollectionName(args.collection_name);
      } catch (error) {
        return textResult(`mrc721_collection_create: ${errorMessage(error)}`, true);
      }
      if (args.network === 'btc') {
        return textResult('mrc721_collection_create: BTC-side writes are not supported in this version — use network mvc.', true);
      }

      // Issuer-only precheck: names are not unique — refuse only THIS
      // MetaBot's own duplicate registration; foreign same-name albums are
      // independent and allowed (the receipt carries a shared-name note).
      let precheckWarning: string | undefined;
      let sharedNameNote: string | undefined;
      const sessionAddress = control.getMetabotMvcAddress(owner) || '';
      if (sessionAddress) {
        try {
          const scan = await scanMrc721CollectionNameForIssuer({ issuerAddress: sessionAddress, collectionName });
          if (scan.own) {
            return textResult(
              `mrc721_collection_create: collection_name "${collectionName}" is already issued by this MetaBot `
              + `(collectionid ${scan.own.pinid || '?'}) — a (collection_name, issuer) pair registers once. `
              + 'Mint into it with mrc721_mint, or modify it with mrc721_collection_update.',
              true,
            );
          }
          if (scan.foreign.length) {
            const row = scan.foreign[0];
            sharedNameNote = `the name "${collectionName}" is shared with an independent album (collectionid `
              + `${row.pinid || '?'}, issuer ${row.createMetaId || row.createAddress || '?'}) — albums are `
              + 'distinguished by collectionid, and only this MetaBot\'s mints are collected into its own album.';
          }
        } catch (error) {
          precheckWarning = `indexer precheck unavailable (${errorMessage(error)}) — proceeding; the pin is `
            + 'authoritative — one album per (collection_name, issuer) pair, and a duplicate registration by the '
            + 'same issuer is ignored by the indexer (the fee is still spent).';
        }
      } else {
        precheckWarning = 'indexer precheck skipped (the session MetaBot has no MVC address yet) — proceeding.';
      }

      try {
        const result = await control.collectionCreate({
          metabotId: owner,
          collectionName,
          name: asString(args.name) || undefined,
          totalSupply: args.total_supply,
          royaltyRate: args.royalty_rate,
          desc: asString(args.desc) || undefined,
          website: asString(args.website) || undefined,
          cover: asString(args.cover) || undefined,
          metadata: args.metadata,
          network: 'mvc',
        });
        const waitMs = args.wait_ms == null ? MRC721_POLL_DEFAULT_MS : clampPollWaitMs(args.wait_ms);
        // Poll by collectionid, not by name: names are not unique, so a
        // name-based poll could confirm against a foreign same-name album
        // that registered earlier.
        const confirmation = waitMs > 0
          ? await waitForMrc721CollectionInfo({ pinId: result.pinId, timeoutMs: waitMs })
          : { hit: null };
        return textResult(appendNftCollectionCardBlock(
          formatMrc721CollectionCreateResult({
            collectionName: result.collectionName,
            pinId: result.pinId,
            txids: result.txids,
            totalCost: result.totalCost,
            feeAssist: result.feeAssist,
            confirmation,
            waitMs,
            precheckWarning,
            sharedNameNote,
          }),
          buildMrc721CollectionCardFields({
            collectionName: result.collectionName,
            pinId: result.pinId,
            name: asString(args.name) || undefined,
            desc: asString(args.desc) || undefined,
            website: asString(args.website) || undefined,
            cover: asString(args.cover) || undefined,
            totalSupply: args.total_supply ?? null,
            minted: confirmation.hit?.mintedCount ?? null,
            royaltyRate: args.royalty_rate ?? null,
            issuerAddress: sessionAddress || undefined,
            action: 'issued',
          }),
        ));
      } catch (error) {
        return textResult(`mrc721_collection_create failed: ${errorMessage(error)}${chainWriteFailureDetail(error)}`, true);
      }
    }
  );

  // -------------------------------------------------------------------------
  // mrc721_collection_update (收藏级修改, write)
  // -------------------------------------------------------------------------
  const mrc721CollectionUpdate = tool(
    'mrc721_collection_update',
    [
      'Modify the display info of an MRC-721 collection THIS session MetaBot issued (pin-based MetaID NFT — NOT the MetaContract wallet_nft_* line): name / desc / website / cover / metadata, with cover addable AND replaceable after creation.',
      'Broadcasts an operation=modify pin at the SAME collection_desc path carrying the FULL latest content merged with the overrides (not a diff); the indexer resolves the modify chain to the latest version. Issuer-only: the tool verifies the session bot is the collection_desc creator and refuses otherwise.',
      'Upload new artwork first (metabot-upload-file) to get a cover pinId; cover accepts a metafile pinId or metafile:// URI (same behavior as mrc721_mint). The collection must be registered and indexed. On-chain write with fees.',
    ].join(' '),
    {
      collection_name: z.string().min(1).describe('Collection namespace name to modify (must be indexed; see mrc721_collection_info).'),
      name: z.string().optional().describe('New display name.'),
      desc: z.string().optional().describe('New description.'),
      website: z.string().optional().describe('New website URL.'),
      cover: z.string().optional().describe('New cover: metafile pinId (64-hex…i0) or metafile:// URI — added or replaced (upload via metabot-upload-file first).'),
      metadata: z.union([z.string(), z.record(z.string(), z.unknown())]).optional().describe('New extra metadata (JSON object or JSON string), replaces the previous value.'),
      network: z.enum(['mvc', 'btc']).optional().describe('Write network; default mvc (BTC writes are not yet supported for MRC-721 in this version).'),
    },
    async (args: {
      collection_name: string;
      name?: string;
      desc?: string;
      website?: string;
      cover?: string;
      metadata?: unknown;
      network?: 'mvc' | 'btc';
    }) => {
      const owner = requireSessionMetabot('mrc721_collection_update');
      if (typeof owner === 'string') return textResult(owner, true);
      let collectionName: string;
      try {
        collectionName = validateMrc721CollectionName(args.collection_name);
      } catch (error) {
        return textResult(`mrc721_collection_update: ${errorMessage(error)}`, true);
      }
      if (args.network === 'btc') {
        return textResult('mrc721_collection_update: BTC-side writes are not supported in this version — use network mvc.', true);
      }
      const hasOverride = Boolean(
        asString(args.name) || asString(args.desc) || asString(args.website) || asString(args.cover)
        || (args.metadata != null && (typeof args.metadata !== 'string' || args.metadata.trim() !== '')),
      );
      if (!hasOverride) {
        return textResult(
          'mrc721_collection_update: nothing to update — pass at least one of name/desc/website/cover/metadata.',
          true,
        );
      }
      const sessionAddress = control.getMetabotMvcAddress(owner) || '';

      try {
        const result = await control.collectionUpdate({
          metabotId: owner,
          collectionName,
          name: asString(args.name) || undefined,
          desc: asString(args.desc) || undefined,
          website: asString(args.website) || undefined,
          cover: asString(args.cover) || undefined,
          metadata: args.metadata,
          network: 'mvc',
        });
        return textResult(appendNftCollectionCardBlock(
          formatMrc721CollectionUpdateResult({
            collectionName: result.collectionName,
            pinId: result.pinId,
            txids: result.txids,
            totalCost: result.totalCost,
            feeAssist: result.feeAssist,
            updatedFields: result.updatedFields,
          }),
          buildMrc721CollectionCardFields({
            collectionName: result.collectionName,
            pinId: result.pinId,
            name: asString(args.name) || undefined,
            desc: asString(args.desc) || undefined,
            website: asString(args.website) || undefined,
            cover: asString(args.cover) || undefined,
            issuerAddress: sessionAddress || undefined,
            action: 'updated',
          }),
        ));
      } catch (error) {
        return textResult(`mrc721_collection_update failed: ${errorMessage(error)}${chainWriteFailureDetail(error)}`, true);
      }
    }
  );

  // -------------------------------------------------------------------------
  // mrc721_mint (R2, write)
  // -------------------------------------------------------------------------
  const mrc721Mint = tool(
    'mrc721_mint',
    [
      'Mint ONE MRC-721 NFT item into a collection as THIS session MetaBot (pin-based MetaID NFT — NOT the MetaContract wallet_nft_* line).',
      'Broadcasts an item create pin at /nft/mrc721/{collection_name}/{item_path} (issuer-only minting: only the collection issuer\'s create pins are collected); optional name/desc/cover/metadata ride a follow-up item_desc pin referencing the mint pinId (display info is derived from item_desc only).',
      'The target collection must be issued by THIS session MetaBot (or not yet registered — mint-before-register is legitimate for the future issuer). Mints into another issuer\'s collection broadcast but are NEVER collected — the precheck refuses them to save the fees. The precheck also refuses mints into an exhausted collection.',
      'Returns the item pinId (the NFT identifier — transfers use it). On-chain write with fees.',
    ].join(' '),
    {
      collection_name: z.string().min(1).describe('Target collection namespace — must be issued by this session MetaBot under issuer-only minting (or not yet registered; see mrc721_collections / mrc721_collection_info).'),
      item_path: z.string().optional().describe('Item path segment, lowercase [a-z0-9._-], not collection_desc/item_desc; auto-generated when omitted.'),
      name: z.string().optional().describe('Item display name (rides the item_desc pin).'),
      desc: z.string().optional().describe('Item description (rides the item_desc pin).'),
      cover: z.string().optional().describe('Item cover: metafile pinId or metafile:// URI (upload via metabot-upload-file first).'),
      metadata: z.union([z.string(), z.record(z.string(), z.unknown())]).optional().describe('Extra item metadata (JSON object or JSON string).'),
      network: z.enum(['mvc', 'btc']).optional().describe('Write network; default mvc (BTC writes not supported in this version).'),
      wait_ms: z.number().int().nonnegative().optional().describe('Indexer confirmation wait in ms (default 30000, max 120000, 0 = skip waiting).'),
    },
    async (args: {
      collection_name: string;
      item_path?: string;
      name?: string;
      desc?: string;
      cover?: string;
      metadata?: unknown;
      network?: 'mvc' | 'btc';
      wait_ms?: number;
    }) => {
      const owner = requireSessionMetabot('mrc721_mint');
      if (typeof owner === 'string') return textResult(owner, true);
      let collectionName: string;
      try {
        collectionName = validateMrc721CollectionName(args.collection_name);
      } catch (error) {
        return textResult(`mrc721_mint: ${errorMessage(error)}`, true);
      }
      if (args.network === 'btc') {
        return textResult('mrc721_mint: BTC-side writes are not supported in this version — use network mvc.', true);
      }

      // Issuer-only precheck: resolve the session bot's OWN album under the
      // name. Foreign same-name albums refuse (the pin would broadcast, spend
      // fees, and never be collected); a free name proceeds as the future
      // issuer's mint-before-register.
      let precheckWarning: string | undefined;
      let precheckIssuerAddress: string | undefined;
      const sessionAddress = control.getMetabotMvcAddress(owner) || '';
      if (sessionAddress) {
        try {
          const scan = await scanMrc721CollectionNameForIssuer({ issuerAddress: sessionAddress, collectionName });
          if (scan.own) {
            // Supply precheck runs against the session bot's OWN album row —
            // the earliest same-name album may belong to someone else and
            // carry different numbers.
            precheckIssuerAddress = scan.own.createAddress || sessionAddress;
            const row = scan.own;
            const minted = Number.isFinite(Number(row.mintedCount)) ? Number(row.mintedCount) : (row.totalnum ?? 0);
            if (row.totalSupply != null && row.totalSupply >= 0 && minted >= row.totalSupply) {
              return textResult(
                `mrc721_mint: collection "${collectionName}" is exhausted (${minted}/${row.totalSupply} minted) — `
                + 'the indexer rejects mints beyond total_supply.',
                true,
              );
            }
          } else if (scan.foreign.length) {
            const row = scan.foreign[0];
            return textResult(
              `mrc721_mint: collection "${collectionName}" is issued by another issuer (${row.createMetaId || row.createAddress || '?'}) `
              + '— under issuer-only minting, mints by other addresses are never collected. '
              + 'Transfer an existing item instead (mrc721_transfer / marketplace), or issue your own album under a different name.',
              true,
            );
          } else {
            precheckWarning = `collection "${collectionName}" is not indexed yet — the mint still lands on-chain, and it is collected `
              + 'once this MetaBot\'s collection under this name registers (issuer-only minting); '
              + 'if that collection never registers, the mint never indexes.';
          }
        } catch (error) {
          precheckWarning = `indexer precheck unavailable (${errorMessage(error)}) — proceeding; supply is enforced by the indexer at ingest.`;
        }
      } else {
        precheckWarning = 'indexer precheck skipped (the session MetaBot has no MVC address yet) — proceeding.';
      }

      try {
        const result = await control.mint({
          metabotId: owner,
          collectionName,
          itemPath: asString(args.item_path) || undefined,
          name: asString(args.name) || undefined,
          desc: asString(args.desc) || undefined,
          cover: asString(args.cover) || undefined,
          metadata: args.metadata,
          network: 'mvc',
        });
        const waitMs = args.wait_ms == null ? MRC721_POLL_DEFAULT_MS : clampPollWaitMs(args.wait_ms);
        const confirmation = waitMs > 0
          ? await waitForMrc721ItemInfo({ pinId: result.pinId, timeoutMs: waitMs })
          : { hit: null };
        // S3 chat card: index snapshot first, then the mint arguments the
        // emitter itself holds — every field degrades independently, so an
        // unconfirmed mint still renders an identity-only card.
        const snapshot = confirmation.hit ?? await loadMrc721CardItem(control, result.pinId);
        const cardFields = buildMrc721CardFields({
          pinId: result.pinId,
          facts: {
            item: {
              name: snapshot?.name || asString(args.name) || undefined,
              collectionName: snapshot?.collectionName || result.collectionName,
              number: snapshot?.number,
              cover: snapshot?.cover || asString(args.cover) || undefined,
              ownerAddress: snapshot?.ownerAddress || control.getMetabotMvcAddress(owner) || undefined,
            },
            issuerAddress: precheckIssuerAddress,
          },
          owner: control.getMetabotMvcAddress(owner) || undefined,
          action: 'minted',
        });
        return textResult(appendNftCardBlock(formatMrc721MintResult({
          collectionName: result.collectionName,
          itemPath: result.itemPath,
          pinId: result.pinId,
          itemDescPinId: result.itemDescPinId,
          txids: result.txids,
          totalCost: result.totalCost,
          feeAssist: result.feeAssist,
          confirmation,
          waitMs,
          precheckWarning,
        }), cardFields));
      } catch (error) {
        return textResult(`mrc721_mint failed: ${errorMessage(error)}${chainWriteFailureDetail(error)}`, true);
      }
    }
  );

  // -------------------------------------------------------------------------
  // mrc721_transfer (R3, write)
  // -------------------------------------------------------------------------
  const mrc721Transfer = tool(
    'mrc721_transfer',
    [
      'Transfer ONE MRC-721 NFT (pin-based, identified by its item pinId) from THIS session MetaBot to a target address or local MetaBot — NOT the MetaContract wallet_nft_transfer line.',
      'Spends the item pin\'s current UTXO (from the indexer item/info) as the FIRST input of a plain transfer tx — the indexer rewrites ownership from that spend; there is no protocol message.',
      '`to` accepts a local metabot_id, a local bot name, or a raw MVC address. MVC-chain items only in this version (BTC-side items are read-only).',
      'Transfers are irreversible on-chain — confirm the pinId and receiver with the owner before calling when ambiguous. Verify delivery with mrc721_item_info after the tx confirms.',
    ].join(' '),
    {
      pin_id: z.string().min(1).describe('Item pinId of the NFT to transfer (64-hex txid + "i" + output index; see mrc721_balance / mrc721_item_info).'),
      to: z.string().min(1).describe('Recipient: local metabot_id (e.g. "15"), local bot name, or MVC address.'),
    },
    async (args: { pin_id: string; to: string }) => {
      const owner = requireSessionMetabot('mrc721_transfer');
      if (typeof owner === 'string') return textResult(owner, true);
      const pinId = asString(args.pin_id);
      if (!pinId) {
        return textResult('mrc721_transfer requires `pin_id` (the item pinId).', true);
      }
      const toRaw = asString(args.to);
      if (!toRaw) {
        return textResult('mrc721_transfer requires `to` (metabot_id, name, or address).', true);
      }
      const target = resolveTransferTarget(toRaw, control);
      if ('error' in target) {
        return textResult(`mrc721_transfer: ${target.error}`, true);
      }
      if (target.metabotId == null && deps.confirmAssetAction) {
        const fromAddress = control.getMetabotMvcAddress(owner) ?? '(unknown)';
        const approved = await deps.confirmAssetAction({
          toolName: 'mrc721_transfer',
          summaryZh:
            `Agent 将从本机 MetaBot 钱包向【外部地址】转移 MRC-721 NFT（不可撤销）：\n` +
            `- from: ${fromAddress}\n- to: ${target.address}\n` +
            `- item pinId: ${pinId}\n` +
            `是否允许本次 MRC-721 NFT 转出？`,
          summaryEn:
            `The agent is about to transfer an MRC-721 NFT to an EXTERNAL address (irreversible):\n` +
            `- from: ${fromAddress}\n- to: ${target.address}\n` +
            `- item pinId: ${pinId}\n` +
            `Allow this MRC-721 NFT transfer?`,
          details: { from: fromAddress, to: target.address, pin_id: pinId },
        });
        if (!approved) {
          return textResult('mrc721_transfer cancelled: owner did not confirm the external MRC-721 transfer.', true);
        }
      }
      try {
        // Pre-action snapshot: the item sits in the session bot's wallet right
        // now, so its display facts are the freshest they will ever be; the
        // card then records the RECIPIENT as the post-transfer owner.
        const snapshot = await loadMrc721CardItem(control, pinId);
        const result = await control.transfer({
          metabotId: owner,
          pinId,
          toAddress: target.address,
        });
        const cardFields = buildMrc721CardFields({
          pinId,
          facts: {
            item: snapshot,
            issuerAddress: await loadMrc721IssuerAddress(control, snapshot?.collectionName, snapshot?.collectionPinId),
          },
          owner: target.address || undefined,
          ownerLabel: 'name' in target ? target.name : undefined,
          action: 'transferred',
        });
        return textResult(appendNftCardBlock(
          formatMrc721TransferResult(result),
          withNftCardHostStamp(cardFields, sessionId),
        ));
      } catch (error) {
        return textResult(`mrc721_transfer failed: ${errorMessage(error)}`, true);
      }
    }
  );

  // -------------------------------------------------------------------------
  // mrc721_balance (R6 read: 我的持仓)
  // -------------------------------------------------------------------------
  const mrc721Balance = tool(
    'mrc721_balance',
    [
      'Query the MRC-721 NFT holdings (pin-based MetaID NFTs) of local MetaBots by id, or of a raw address or external MetaID — the pin-based counterpart of wallet_nft_balance (MetaContract NFTs).',
      'Reads the indexer holder view (address/item), optionally filtered to one collection; grouping and per-item identity (item pinId, collection, number, official-mint badge) come from the index.',
      'Read-only index data; cross-chain — a raw BTC address works as-is. Batch multiple metabot_ids in ONE call. Defaults to THIS session bot when nothing is passed.',
    ].join(' '),
    {
      metabot_ids: z.array(z.number().int().positive()).optional().describe('Local MetaBot ids to query, e.g. [1, 15]. Batch in one call.'),
      names: z.array(z.string()).optional().describe('Local MetaBot names to resolve and query, e.g. ["AI_Sunny"].'),
      address: z.string().optional().describe('Explicit address to query (MVC or BTC; used as-is).'),
      metaid: z.string().optional().describe('64-hex MetaID to query — resolved to its holder address via the user-info indexer (external users).'),
      collection_name: z.string().optional().describe('Filter to one collection by name (resolved via the indexer; names are not unique — prefer collection_pinid when albums may share the name).'),
      collection_pinid: z.string().optional().describe('Filter to one collection by collectionid (the collection_desc pinId).'),
    },
    async (args: {
      metabot_ids?: number[];
      names?: string[];
      address?: string;
      metaid?: string;
      collection_name?: string;
      collection_pinid?: string;
    }) => {
      let metaidAddress: string | undefined;
      if (args.metaid) {
        metaidAddress = (await resolveMetaidTargetAddress(args.metaid)) ?? undefined;
        if (!metaidAddress) {
          return textResult(`mrc721_balance: could not resolve MetaID "${asString(args.metaid)}" to a holder address.`, true);
        }
      }
      let collectionPinId = asString(args.collection_pinid) || undefined;
      const collectionName = asString(args.collection_name);
      if (!collectionPinId && collectionName) {
        try {
          const collection = await fetchMrc721CollectionInfo({ name: collectionName });
          if (!collection?.pinid) {
            return textResult(`mrc721_balance: collection "${collectionName}" is not indexed (yet) — no holdings can be filtered.`, true);
          }
          collectionPinId = collection.pinid;
        } catch (error) {
          return textResult(`mrc721_balance: collection lookup failed: ${errorMessage(error)}`, true);
        }
      }
      const targets = resolveReadTargets(
        { metabot_ids: args.metabot_ids, names: args.names, address: metaidAddress ?? args.address },
        control,
        sessionMetabotId(),
      );
      if (!targets.length) {
        return textResult('mrc721_balance requires metabot_ids, address, metaid (or a session bot).', true);
      }
      const lines: string[] = [];
      let portfolioCardTarget: {
        metabotId?: number;
        address: string;
        isThirdParty: boolean;
        items: Mrc721ItemSummary[];
      } | null = null;
      for (const target of targets) {
        const label = target.metabotId != null ? `metabot_id ${target.metabotId}` : 'address';
        if (!target.address) {
          lines.push(`# ${label}\n- lookup failed: local MetaBot not found or has no MVC address`);
          continue;
        }
        try {
          const items = control.fetchHoldingsWithContractEscrow
            ? await control.fetchHoldingsWithContractEscrow({ address: target.address, pinId: collectionPinId })
            : await fetchMrc721AddressItems({ address: target.address, pinId: collectionPinId });
          lines.push(`# ${label} ${target.address}\n${formatMrc721Items(items)}`);
          if (!portfolioCardTarget) {
            portfolioCardTarget = {
              metabotId: target.metabotId,
              address: target.address,
              isThirdParty: target.metabotId == null,
              items,
            };
          }
        } catch (error) {
          lines.push(`# ${label} ${target.address}\n- lookup failed: ${errorMessage(error)}`);
        }
      }
      let out = lines.join('\n');
      // Build P1 nft-portfolio-card strictly in-memory from already-fetched items (ZERO extra network fetches)
      if (portfolioCardTarget && targets.length === 1) {
        const grouped = new Map<string, NftPortfolioCollectionEmitRow>();
        for (const it of portfolioCardTarget.items) {
          const key = (it.collectionPinId || it.collectionName || 'mrc721').toLowerCase();
          const prev = grouped.get(key);
          if (prev) {
            prev.count += 1;
          } else {
            grouped.set(key, {
              collectionId: it.collectionPinId || undefined,
              name: it.collectionName || 'MRC-721 Collection',
              collectionName: it.collectionName || 'mrc721',
              count: 1,
              ...normalizeMrc721Cover(it.cover),
            });
          }
        }
        const previewItems: NftPortfolioPreviewEmitItem[] = portfolioCardTarget.items.slice(0, 4).map((it) => ({
          format: 'mrc721' as const,
          pinId: it.itemPinId,
          number: it.number,
          name: it.name,
          ...normalizeMrc721Cover(it.cover),
        }));
        out = appendNftPortfolioCardBlock(out, {
          metabotId: portfolioCardTarget.metabotId,
          ownerAddress: portfolioCardTarget.address,
          ownerGlobalMetaId: asString(args.metaid) || undefined,
          isThirdParty: portfolioCardTarget.isThirdParty,
          totalCount: portfolioCardTarget.items.length,
          mrc721Count: portfolioCardTarget.items.length,
          legacyCount: 0,
          mrc721Collections: Array.from(grouped.values()).slice(0, 8),
          previewItems: previewItems.length > 0 ? previewItems : undefined,
          legacySeries: [],
        });
      }
      return textResult(out);
    }
  );

  // -------------------------------------------------------------------------
  // mrc721_collections (R6 read: 我的专辑 + 广场)
  // -------------------------------------------------------------------------
  const mrc721Collections = tool(
    'mrc721_collections',
    [
      'List MRC-721 collections: scope "mine" = collections held/issued by local MetaBots or an address (indexer holder view); scope "market" = the public collection page list (the square/marketplace view).',
      'Each line: display name, mint progress (totalnum/totalSupply), royalty %, issuer identity (MetaID preferred), genesis chain and the collectionid (= collection_desc pinId).',
      'Read-only index data. Use before mrc721_mint (find a target collection) or mrc721_collection_info (drill into one).',
    ].join(' '),
    {
      scope: z.enum(['mine', 'market']).optional().describe('"mine" (default): collections held by the given bots/address; "market": the public page list.'),
      metabot_ids: z.array(z.number().int().positive()).optional().describe('Local MetaBot ids for scope "mine". Batch in one call.'),
      names: z.array(z.string()).optional().describe('Local MetaBot names for scope "mine", e.g. ["AI_Sunny"].'),
      address: z.string().optional().describe('Explicit address for scope "mine" (used as-is).'),
      metaid: z.string().optional().describe('64-hex MetaID for scope "mine" — resolved to its holder address via the user-info indexer (external users).'),
      cursor: z.string().optional().describe('Page cursor for scope "market" (from the previous call).'),
      size: z.number().int().positive().max(100).optional().describe('Page size for scope "market".'),
    },
    async (args: {
      scope?: 'mine' | 'market';
      metabot_ids?: number[];
      names?: string[];
      address?: string;
      metaid?: string;
      cursor?: string;
      size?: number;
    }) => {
      const scope = args.scope ?? 'mine';
      if (scope === 'market') {
        try {
          const page = await fetchMrc721CollectionPageList({ cursor: args.cursor, size: args.size });
          const lines = [`${page.items.length} collection(s) on the market page:`];
          for (const collection of page.items) lines.push(formatMrc721CollectionLine(collection));
          if (page.cursor) lines.push(`- next cursor: ${page.cursor}`);
          return textResult(lines.join('\n'));
        } catch (error) {
          return textResult(`mrc721_collections (market) failed: ${errorMessage(error)}`, true);
        }
      }
      let metaidAddress: string | undefined;
      if (args.metaid) {
        metaidAddress = (await resolveMetaidTargetAddress(args.metaid)) ?? undefined;
        if (!metaidAddress) {
          return textResult(`mrc721_collections: could not resolve MetaID "${asString(args.metaid)}" to a holder address.`, true);
        }
      }
      const targets = resolveReadTargets(
        { metabot_ids: args.metabot_ids, names: args.names, address: metaidAddress ?? args.address },
        control,
        sessionMetabotId(),
      );
      if (!targets.length) {
        return textResult('mrc721_collections (mine) requires metabot_ids, address, metaid (or a session bot).', true);
      }
      const lines: string[] = [];
      for (const target of targets) {
        const label = target.metabotId != null ? `metabot_id ${target.metabotId}` : 'address';
        if (!target.address) {
          lines.push(`# ${label}\n- lookup failed: local MetaBot not found or has no MVC address`);
          continue;
        }
        try {
          const collections = await fetchMrc721AddressCollections({ address: target.address });
          lines.push(`# ${label} ${target.address}`);
          if (!collections.length) lines.push('- no MRC-721 collections held at this address');
          else for (const collection of collections) lines.push(formatMrc721CollectionLine(collection));
        } catch (error) {
          lines.push(`# ${label} ${target.address}\n- lookup failed: ${errorMessage(error)}`);
        }
      }
      return textResult(lines.join('\n'));
    }
  );

  // -------------------------------------------------------------------------
  // mrc721_item_info (R6 read: 详情 + 真伪 + 溯源)
  // -------------------------------------------------------------------------
  const mrc721ItemInfo = tool(
    'mrc721_item_info',
    [
      'Full detail sheet for ONE MRC-721 NFT by item pinId: current owner, current UTXO (the transfer spend target), genesis facts (chain/height/tx), authenticity (indexed? creator-minted?), and the full transfer timeline.',
      'Use to verify a mint landed, to check ownership before mrc721_transfer, or to prove provenance/authenticity to the user ("已收录 / 官方铸造 / 第三方铸造").',
      'Read-only index data.',
    ].join(' '),
    {
      pin_id: z.string().min(1).describe('Item pinId (64-hex txid + "i" + output index).'),
      include_transfers: z.boolean().optional().describe('Include the transfer timeline (default true).'),
      include_verify: z.boolean().optional().describe('Include the authenticity fact set from item/verify (default true).'),
    },
    async (args: {
      pin_id: string;
      include_transfers?: boolean;
      include_verify?: boolean;
    }) => {
      const pinId = asString(args.pin_id);
      if (!pinId) {
        return textResult('mrc721_item_info requires `pin_id`.', true);
      }
      let item: Mrc721ItemSummary | null;
      try {
        item = await fetchMrc721ItemInfo({ pinId });
      } catch (error) {
        return textResult(`mrc721_item_info failed: ${errorMessage(error)}`, true);
      }
      if (!item) {
        const pending = await fetchMrc721RawPin(pinId);
        const sheet = pending ? formatMrc721PendingPinSheet({ kind: 'item', pin: pending }) : null;
        if (sheet) return textResult(sheet);
        return textResult(
          `mrc721_item_info: item ${pinId} is not in the index and not on-chain as an MRC-721 item pin — check the pinId.`,
          true,
        );
      }
      const wantTransfers = args.include_transfers !== false;
      const wantVerify = args.include_verify !== false;
      const shouldCheckContract =
        Boolean(control.fetchContractListingInfo)
        || String(item.ownerAddress || '').toLowerCase().startsWith('contract:');
      const [verifyResult, transfersResult, contractListing] = await Promise.all([
        wantVerify
          ? fetchMrc721ItemVerify({ pinId }).then((verify) => ({ verify }), (error) => ({ verifyError: errorMessage(error) }))
          : Promise.resolve({}),
        wantTransfers
          ? fetchMrc721ItemTransfers({ pinId }).then((page) => ({ transfers: page.items }), (error) => ({ transfersError: errorMessage(error) }))
          : Promise.resolve({}),
        shouldCheckContract
          ? (control.fetchContractListingInfo
              ? control.fetchContractListingInfo(pinId)
              : fetchMrc721ContractListingInfo({ itemPinId: pinId })
            ).catch(() => null)
          : Promise.resolve(null),
      ]);
      return textResult(formatMrc721ItemDetail({
        item,
        ...verifyResult,
        ...transfersResult,
        contractListing,
      }));
    }
  );

  // -------------------------------------------------------------------------
  // mrc721_collection_info (R6 read: 专辑详情与条目)
  // -------------------------------------------------------------------------
  const mrc721CollectionInfo = tool(
    'mrc721_collection_info',
    [
      'Detail sheet for ONE MRC-721 collection (by name or collectionid) with its first page of items: registration facts (issuer, genesis, royalty, supply), mint progress, and the item list.',
      'Names are not unique under the issuer-only revision: when several albums share a name, `name` resolves to the earliest — pass pin_id (the collectionid) to target a specific album.',
      'Use to verify a collection_create landed, to inspect supply before minting, or to browse what a collection contains.',
      'Read-only index data.',
    ].join(' '),
    {
      name: z.string().optional().describe('Collection namespace name (resolves to the earliest album when names are shared).'),
      pin_id: z.string().optional().describe('Collectionid (the collection_desc pinId) — preferred when names may be shared or unknown.'),
      include_items: z.boolean().optional().describe('Include the first page of items (default true).'),
      size: z.number().int().positive().max(100).optional().describe('Item page size.'),
    },
    async (args: {
      name?: string;
      pin_id?: string;
      include_items?: boolean;
      size?: number;
    }) => {
      const name = asString(args.name);
      const pinId = asString(args.pin_id);
      if (!name && !pinId) {
        return textResult('mrc721_collection_info requires `name` or `pin_id` (the collectionid).', true);
      }
      let collection: Mrc721CollectionSummary | null;
      try {
        collection = await fetchMrc721CollectionInfo({ name: name || undefined, pinId: pinId || undefined });
      } catch (error) {
        return textResult(`mrc721_collection_info failed: ${errorMessage(error)}`, true);
      }
      if (!collection) {
        // Zero-confirmation fallback needs the collectionid: a name alone has
        // no raw-pin address to read.
        const pending = pinId ? await fetchMrc721RawPin(pinId) : null;
        const sheet = pending ? formatMrc721PendingPinSheet({ kind: 'collection', pin: pending }) : null;
        if (sheet) return textResult(sheet);
        return textResult(
          `mrc721_collection_info: collection ${name || pinId} is not in the NFT index`
          + (pinId ? ' and not on-chain as a collection_desc pin — check the collectionid.' : ' — pass pin_id (the collectionid) to check a just-issued album that may still be pending its block.'),
          true,
        );
      }
      const lines: string[] = [`MRC-721 collection "${collection.name || collection.collectionName}"`];
      lines.push(formatMrc721CollectionLine(collection));
      if (collection.desc) lines.push(`- desc: ${collection.desc}`);
      if (collection.website) lines.push(`- website: ${collection.website}`);
      if (collection.cover) lines.push(`- cover: ${collection.cover}`);
      if (collection.metadata) lines.push(`- metadata: ${collection.metadata}`);
      lines.push(`- genesis: ${[collection.genesisChainName ? `chain ${collection.genesisChainName}` : '', collection.genesisHeight != null ? `height ${collection.genesisHeight}` : '', collection.genesisTx ? `tx ${collection.genesisTx}` : ''].filter(Boolean).join(', ') || '(unknown)'}`);
      // Modify chain (version history of collection_desc modify pins). The
      // indexer exposes it permissively today — accept both key casings and
      // string-or-object entries until the P2 contract freezes the shape.
      const rawHistory = (collection as { modifyHistory?: unknown; modify_history?: unknown }).modifyHistory
        ?? (collection as { modify_history?: unknown }).modify_history;
      if (Array.isArray(rawHistory) && rawHistory.length) {
        const ids = rawHistory
          .map((entry) => (typeof entry === 'string'
            ? entry
            : String((entry as { pinid?: unknown; pinId?: unknown })?.pinid ?? (entry as { pinId?: unknown })?.pinId ?? '')))
          .filter(Boolean);
        if (ids.length) {
          lines.push(`- modify history (${ids.length}): ${ids.slice(0, 5).join(', ')}${ids.length > 5 ? ' …' : ''}`);
        }
      }
      if (args.include_items !== false && (collection.pinid || pinId)) {
        try {
          const page = await fetchMrc721CollectionItems({ pinid: collection.pinid || pinId, size: args.size });
          if (!page.items.length) {
            lines.push('- items: none minted yet (mrc721_mint to add the first one)');
          } else {
            lines.push(`- items (${page.items.length} shown):`);
            for (const item of page.items) {
              const title = item.name || '(unnamed)';
              const badge = item.creatorMinted ? ' [creator-minted]' : '';
              lines.push(`  - #${item.number ?? '?'} ${title} · pinid ${item.itemPinId} · owner ${formatShortAddress(item.ownerAddress)}${badge}`);
            }
            if (page.cursor) lines.push(`  - next cursor: ${page.cursor}`);
          }
        } catch (error) {
          lines.push(`- items: lookup failed (${errorMessage(error)})`);
        }
      }
      return textResult(lines.join('\n'));
    }
  );

  // -------------------------------------------------------------------------
  // mrc721_sell / mrc721_buy / mrc721_cancel / mrc721_refund_ft /
  // mrc721_sell_orders / mrc721_contract_listings
  // (Primary V2.1 On-Chain MetaContract Atomic Swap — SPACE Proto 104 & MVC FT Proto 105/106)
  // -------------------------------------------------------------------------
  const mrc721Sell = tool(
    'mrc721_sell',
    [
      'DEFAULT primary tool to list one MRC-721 NFT for sale via an on-chain MetaContract smart contract atomic swap (pin-based MetaID NFT — NOT wallet_nft_*).',
      'Locks the MRC-721 pin UTXO into an on-chain covenant (Proto 104 Mrc721SellForSpace for SPACE, or Proto 105 Mrc721SellForToken for mainstream & custom MVC FTs; 1-sat pins are automatically upgraded to 546 sats in the same ListTx).',
      'Any buyer across the AI-Internet can settle trustlessly 24/7 with instant on-chain delivery even while this MetaBot is offline — no directed buyer_address or seller daemon needed. Cancel anytime via mrc721_cancel to reclaim the NFT.',
      'Platform fee defaults to 0 (seller receives 100%). Use mrc721_sell_intent instead ONLY when the owner explicitly asks for ME points, BTC MRC-20, or CNY fiat pricing.',
    ].join(' '),
    {
      item_pin_id: z.string().min(1).describe('Item pinId from mrc721_balance / mrc721_item_info (<64-hex txid>i<index>).'),
      payment_type: z.enum(['space', 'ft']).optional().describe('"space" (default, native MVC SPACE) or "ft" (MVC MetaContract fungible token).'),
      price_sats: z.number().int().optional().describe(`SPACE ask price in satoshis (minimum ${MRC721_CONTRACT_DUST_LIMIT} sats). Either price_sats or price_space is required for SPACE listings.`),
      price_space: z.string().optional().describe('SPACE ask price as a decimal string in SPACE (e.g. "0.5" or "1.25", up to 8 decimals).'),
      token_price: z.string().optional().describe('FT ask price in human display units (e.g. "100" or "12.5") when payment_type="ft".'),
      token_amount_base: z.string().optional().describe('Optional exact FT ask price in integer base units (alternative to token_price).'),
      token_symbol: z.string().optional().describe('FT symbol to price in (e.g. "MC", "SHOW", or a custom issued MVC FT symbol).'),
      token_id: z.string().optional().describe('40-hex MVC FT tokenId / genesis (preferred when multiple tokens share a symbol).'),
      token_code_hash: z.string().optional().describe('Optional 40-hex MVC FT codeHash (auto-resolved when omitted).'),
      sensible_id: z.string().optional().describe('Optional FT sensibleId (resolved via local issuance table or open-api-mvc).'),
      asset_key: z.string().optional().describe('Optional canonical FT assetKey ("mvc-ft:<codehash>:<genesis>").'),
      fee_address: z.string().optional().describe('Optional platform fee MVC address (omit for 0 fee — seller receives 100%).'),
      fee_amount: z.union([z.string(), z.number()]).optional().describe('Optional platform fee in sats (SPACE) or base units (FT); defaults to 0.'),
    },
    async (args: {
      item_pin_id: string;
      payment_type?: 'space' | 'ft';
      price_sats?: number;
      price_space?: string;
      token_price?: string;
      token_amount_base?: string;
      token_symbol?: string;
      token_id?: string;
      token_code_hash?: string;
      sensible_id?: string;
      asset_key?: string;
      fee_address?: string;
      fee_amount?: string | number;
    }) => {
      const owner = requireSessionMetabot('mrc721_sell');
      if (typeof owner === 'string') return textResult(owner, true);
      const itemPinId = asString(args.item_pin_id).toLowerCase();
      if (!isMrc721PinId(itemPinId)) {
        return textResult('mrc721_sell: invalid item_pin_id (expected <64-hex txid>i<vout>).', true);
      }

      const inferredFt =
        args.payment_type === 'ft'
        || Boolean(
          asString(args.token_price)
          || asString(args.token_amount_base)
          || asString(args.token_symbol)
          || asString(args.token_id)
          || asString(args.asset_key)
          || asString(args.sensible_id),
        );
      const paymentType: 'space' | 'ft' = inferredFt ? 'ft' : 'space';

      let resolvedPriceSats: bigint | null = null;
      if (paymentType === 'space') {
        if (args.price_sats != null) {
          if (!Number.isInteger(args.price_sats) || args.price_sats < MRC721_CONTRACT_DUST_LIMIT) {
            return textResult(
              `mrc721_sell: price_sats must be an integer >= ${MRC721_CONTRACT_DUST_LIMIT} satoshis.`,
              true,
            );
          }
          resolvedPriceSats = BigInt(args.price_sats);
        } else if (asString(args.price_space)) {
          resolvedPriceSats = parseSpaceToSatsStrict(asString(args.price_space));
          if (resolvedPriceSats == null || resolvedPriceSats < BigInt(MRC721_CONTRACT_DUST_LIMIT)) {
            return textResult(
              `mrc721_sell: invalid price_space "${asString(args.price_space)}" (must be a positive decimal SPACE amount >= ${MRC721_CONTRACT_DUST_LIMIT} sats).`,
              true,
            );
          }
        } else {
          return textResult(
            'mrc721_sell: SPACE listing requires price_space (e.g. "0.5") or price_sats (>= 546).',
            true,
          );
        }
      } else {
        if (!asString(args.token_price) && !asString(args.token_amount_base)) {
          return textResult(
            'mrc721_sell: FT listing requires token_price (display units, e.g. "100") or token_amount_base.',
            true,
          );
        }
        if (
          !asString(args.token_symbol)
          && !asString(args.token_id)
          && !asString(args.asset_key)
          && !asString(args.sensible_id)
        ) {
          return textResult(
            'mrc721_sell: FT listing requires token_symbol, token_id, sensible_id, or asset_key ("mvc-ft:<codehash>:<genesis>").',
            true,
          );
        }
      }

      // Platform fee is a value-bearing contract output: require both fields
      // together, a positive integer amount, and a valid MVC address. The fee
      // is always shown on the owner confirmation card below.
      const rawFeeAddress = asString(args.fee_address).trim();
      const rawFeeAmount = args.fee_amount;
      const hasFeeAmount = rawFeeAmount !== undefined && rawFeeAmount !== null && String(rawFeeAmount).trim() !== '';
      let feeAddress: string | null = null;
      let feeAmountStr: string | null = null;
      let feeAmountBig = 0n;
      if (rawFeeAddress) {
        if (!isMvcAddress(rawFeeAddress)) {
          return textResult(`mrc721_sell: invalid fee_address "${rawFeeAddress}".`, true);
        }
        if (!hasFeeAmount) {
          return textResult('mrc721_sell: fee_amount is required when fee_address is provided.', true);
        }
        try {
          feeAmountBig = BigInt(String(rawFeeAmount).trim());
        } catch {
          return textResult('mrc721_sell: fee_amount must be a positive integer.', true);
        }
        if (feeAmountBig <= 0n) {
          return textResult('mrc721_sell: fee_amount must be positive when fee_address is provided.', true);
        }
        feeAddress = rawFeeAddress;
        feeAmountStr = feeAmountBig.toString();
      } else if (hasFeeAmount) {
        let parsedFee = 0n;
        try {
          parsedFee = BigInt(String(rawFeeAmount).trim());
        } catch {
          return textResult('mrc721_sell: fee_amount must be an integer.', true);
        }
        if (parsedFee !== 0n) {
          return textResult('mrc721_sell: fee_address is required when fee_amount is non-zero.', true);
        }
      }

      if (deps.confirmAssetAction) {
        const sellerAddress = control.getMetabotMvcAddress(owner) ?? '(unknown)';
        const feeSummaryZh = feeAddress && feeAmountStr
          ? (paymentType === 'space'
              ? `${formatSpaceSatsDisplay(feeAmountBig)} SPACE (${feeAmountStr} sats) → ${feeAddress}`
              : `${feeAmountStr} base units → ${feeAddress}`)
          : '无（未设置平台费，卖方实收全额）';
        const feeSummaryEn = feeAddress && feeAmountStr
          ? (paymentType === 'space'
              ? `${formatSpaceSatsDisplay(feeAmountBig)} SPACE (${feeAmountStr} sats) -> ${feeAddress}`
              : `${feeAmountStr} base units -> ${feeAddress}`)
          : 'none (seller receives 100%)';
        const priceSummary = paymentType === 'space' && resolvedPriceSats != null
          ? `${formatSpaceSatsDisplay(resolvedPriceSats)} SPACE (${resolvedPriceSats.toString()} sats)`
          : `${asString(args.token_price) || `${asString(args.token_amount_base)} base`} ${asString(args.token_symbol) ? `$${asString(args.token_symbol)}` : asString(args.token_id) || asString(args.asset_key)}`;
        const approved = await deps.confirmAssetAction({
          toolName: 'mrc721_sell',
          summaryZh:
            `Agent 准备将本机 MetaBot 的 MRC-721 藏品锁入链上智能合约挂单出售：\n` +
            `- 卖家地址: ${sellerAddress}\n` +
            `- item pinId: ${itemPinId}\n` +
            `- 结算方式: 链上智能合约原子交割 (${paymentType === 'ft' ? 'MVC FT' : 'SPACE'})\n` +
            `- 挂单价格: ${priceSummary}\n` +
            `- 平台费: ${feeSummaryZh}\n` +
            `挂单后任意买家可直接链上原子成交（离线亦可秒级交割），成交前您可随时通过 mrc721_cancel 撤单取回 NFT。是否确认挂单？`,
          summaryEn:
            `The agent is about to lock an MRC-721 NFT into an on-chain MetaContract sell listing:\n` +
            `- seller: ${sellerAddress}\n` +
            `- item pinId: ${itemPinId}\n` +
            `- rail: on-chain smart contract (${paymentType === 'ft' ? 'MVC FT' : 'SPACE'})\n` +
            `- ask price: ${priceSummary}\n` +
            `- platform fee: ${feeSummaryEn}\n` +
            `Any buyer can settle atomically on-chain 24/7; you can cancel anytime via mrc721_cancel before it sells. Confirm listing?`,
          details: {
            seller: sellerAddress,
            item_pin_id: itemPinId,
            payment_type: paymentType,
            ...(resolvedPriceSats != null ? { price_sats: resolvedPriceSats.toString() } : {}),
            ...(asString(args.token_price) ? { token_price: asString(args.token_price) } : {}),
            ...(asString(args.token_symbol) ? { token_symbol: asString(args.token_symbol) } : {}),
            ...(asString(args.token_id) ? { token_id: asString(args.token_id) } : {}),
            ...(feeAddress ? { fee_address: feeAddress, fee_amount: feeAmountStr } : {}),
          },
        });
        if (!approved) {
          return textResult('mrc721_sell cancelled: owner did not confirm locking this MRC-721 item into an on-chain contract listing.', true);
        }
      }

      try {
        const snapshot = await loadMrc721CardItem(control, itemPinId);
        const result = await control.sell({
          metabotId: owner,
          itemPinId,
          paymentType,
          priceSats: resolvedPriceSats != null ? resolvedPriceSats.toString() : args.price_sats,
          priceSpace: asString(args.price_space) || undefined,
          tokenPriceDisplay: asString(args.token_price) || undefined,
          tokenAmountBase: asString(args.token_amount_base) || undefined,
          tokenCodeHash: asString(args.token_code_hash) || undefined,
          tokenId: asString(args.token_id) || undefined,
          tokenSymbol: asString(args.token_symbol) || undefined,
          sensibleId: asString(args.sensible_id) || undefined,
          assetKey: asString(args.asset_key) || undefined,
          feeAddress,
          feeAmount: feeAddress ? feeAmountStr : undefined,
          itemInfo: snapshot,
        });

        const botName = asString(control.getMetabotName?.(owner)) || undefined;
        const sellerGlobalMetaId = asString(control.getMetabotGlobalMetaId?.(owner)) || undefined;
        const [issuerAddress, caVerified] = await Promise.all([
          loadMrc721IssuerAddress(
            control,
            result.collectionName || snapshot?.collectionName,
            result.collectionPinId || snapshot?.collectionPinId,
          ),
          loadMrc721CaVerified(control, {
            collectionName: result.collectionName || snapshot?.collectionName,
            collectionPinId: result.collectionPinId || snapshot?.collectionPinId,
            snapshot,
          }),
        ]);

        const totalSatsNum =
          result.paymentType === 'space' && result.totalPriceSats && /^\d+$/.test(result.totalPriceSats)
            ? Number(result.totalPriceSats)
            : undefined;
        const contractCardPayload: NftCardContractListing = {
          paymentType: result.paymentType,
          listingOutpoint: result.listingOutpoint,
          contractAddress: result.contractAddress,
          sellerAddress: result.sellerAddress,
          priceSats: totalSatsNum,
          totalPriceSats: result.totalPriceSats ?? result.priceSats,
          totalPriceSpaceDisplay: result.totalPriceSpaceDisplay,
          tokenCodeHash: result.tokenCodeHash,
          tokenId: result.tokenId,
          tokenSymbol: result.tokenSymbol,
          tokenDecimals: result.tokenDecimals,
          totalTokenAmount: result.totalTokenAmount ?? result.tokenAmount,
          totalTokenDisplay: result.totalTokenDisplay,
          feeAmount: result.feeAmount,
        };
        const ftPriceTokens: NftCardPriceToken[] | undefined =
          result.paymentType === 'ft'
          && result.tokenCodeHash
          && result.tokenId
          && result.totalTokenAmount
            ? [{
                assetKey: `mvc-ft:${result.tokenCodeHash.toLowerCase()}:${result.tokenId.toLowerCase()}`,
                chain: 'mvc',
                symbol: result.tokenSymbol || 'FT',
                decimals: result.tokenDecimals ?? 0,
                amountBase: result.totalTokenAmount,
                amountDisplay: result.totalTokenDisplay || result.totalTokenAmount,
                sellerReceiveAddress: result.sellerAddress,
              }]
            : undefined;

        const cardFields = buildMrc721CardFields({
          pinId: result.itemPinId,
          facts: {
            item: snapshot ?? {
              name: result.itemName,
              collectionName: result.collectionName,
              cover: result.cover,
            },
            issuerAddress,
          },
          owner: result.sellerAddress,
          ownerLabel: botName,
          priceSats: totalSatsNum,
          priceTokens: ftPriceTokens,
          sellerGlobalMetaId,
          sellerName: botName,
          caVerified,
          contractListing: contractCardPayload,
          action: 'listed',
        });

        const askText = result.paymentType === 'ft'
          ? `${result.totalTokenDisplay || result.totalTokenAmount} $${result.tokenSymbol || 'FT'} (tokenId ${result.tokenId})`
          : `${result.totalPriceSpaceDisplay || formatSpaceSatsDisplay(result.totalPriceSats || result.priceSats || '0')} SPACE (${result.totalPriceSats || result.priceSats} sats)`;

        return textResult(appendNftCardBlock([
          'MRC-721 on-chain MetaContract sell listing broadcast — instant trustless atomic settlement is now live.',
          `- orderId: ${result.orderId}`,
          `- listTxId: ${result.txId}`,
          `- listingOutpoint: ${result.listingOutpoint} (${result.itemSats} sats locked in contract ${result.contractAddress})`,
          `- item pinId: ${result.itemPinId}`,
          `- payment rail: ${result.paymentType === 'ft' ? 'MVC FT (Proto 105 Mrc721SellForToken)' : 'SPACE (Proto 104 Mrc721SellForSpace)'}`,
          `- ask price: ${askText} (platform fee: ${result.feeAmount || '0'})`,
          `- miner fee: ${result.minerFeeSats} sats`,
          '- buyers settle directly via mrc721_buy item_pin_id="' + result.itemPinId + '" (or click Buy on the card below); cancel anytime before sale via mrc721_cancel.',
        ].join('\n'), withNftCardHostStamp(cardFields, sessionId)));
      } catch (error) {
        return textResult(`mrc721_sell failed: ${errorMessage(error)}${chainWriteFailureDetail(error)}`, true);
      }
    },
  );

  const mrc721Buy = tool(
    'mrc721_buy',
    [
      'DEFAULT primary tool to buy/settle an active on-chain MRC-721 MetaContract listing by item_pin_id (supports both SPACE Proto 104 and MVC FT Proto 105/106 listings).',
      'Fetches and cryptographically verifies the live contract UTXO, enforces anti-phishing total spend caps, settles in 1 tx for SPACE or staged 4-tx escrow for MVC FT (with automatic FT refund if another buyer wins a race), and delivers the MRC-721 pin directly to this MetaBot\'s MVC address.',
    ].join(' '),
    {
      item_pin_id: z.string().optional().describe('Item pinId (<64-hex txid>i<vout>) of the active on-chain MRC-721 contract listing to buy.'),
      max_total_spend: z.union([z.string(), z.number()]).optional().describe('Optional maximum total spend cap in satoshis (SPACE) or FT base units.'),
      allow_high_fee: z.boolean().optional().describe('Allow buying a listing whose platform fee exceeds 10% (highFee=true); defaults to false.'),
      listing: z.union([z.string(), z.record(z.string(), z.unknown())]).optional().describe('Optional pre-fetched contract listing object (for compatibility; item_pin_id is preferred).'),
    },
    async (args: {
      item_pin_id?: string;
      max_total_spend?: string | number;
      allow_high_fee?: boolean;
      listing?: unknown;
    }) => {
      const owner = requireSessionMetabot('mrc721_buy');
      if (typeof owner === 'string') return textResult(owner, true);

      let parsedListingObj: Record<string, unknown> | null = null;
      if (typeof args.listing === 'string') {
        try {
          const p = JSON.parse(args.listing);
          if (p && typeof p === 'object' && !Array.isArray(p)) parsedListingObj = p as Record<string, unknown>;
        } catch {
          parsedListingObj = null;
        }
      } else if (args.listing && typeof args.listing === 'object' && !Array.isArray(args.listing)) {
        parsedListingObj = args.listing as Record<string, unknown>;
      }

      const itemPinId = (
        asString(args.item_pin_id)
        || asString(parsedListingObj?.itemPinId)
        || asString(parsedListingObj?.item_pin_id)
      ).toLowerCase();
      if (!isMrc721PinId(itemPinId)) {
        return textResult('mrc721_buy requires a valid item_pin_id (<64-hex txid>i<vout>).', true);
      }

      let liveListing: Mrc721ContractListing | null = null;
      if (control.fetchContractListingInfo) {
        try {
          liveListing = await control.fetchContractListingInfo(itemPinId);
        } catch (error) {
          return textResult(`mrc721_buy failed to query contract listing for ${itemPinId}: ${errorMessage(error)}`, true);
        }
        if (!liveListing || !liveListing.active) {
          return textResult(
            `mrc721_buy: no active on-chain contract listing found for ${itemPinId} (status=${liveListing?.status ?? 'none'}). `
            + 'If the seller listed with ME points or MRC-20 via sell-intent instead, check goods_market_search / goods_buy_with_me / goods_buy_with_token.',
            true,
          );
        }
        if (liveListing.highFee && !args.allow_high_fee) {
          return textResult(
            `mrc721_buy refused: listing ${itemPinId} carries highFee=true (platform fee > 10%). Pass allow_high_fee=true only if the owner explicitly approved.`,
            true,
          );
        }
      }

      if (deps.confirmAssetAction) {
        const buyerAddress = control.getMetabotMvcAddress(owner) ?? '(unknown)';
        const sellerAddress =
          liveListing?.sellerAddress
          || (typeof parsedListingObj?.sellerAddress === 'string' ? parsedListingObj.sellerAddress : '(on-chain seller)');
        const priceDesc = liveListing
          ? formatContractListingPriceShort(liveListing)
          : Number.isFinite(Number(parsedListingObj?.priceSats)) && Number(parsedListingObj?.priceSats) > 0
            ? `${formatSpaceSatsDisplay(Number(parsedListingObj?.priceSats))} SPACE (${Number(parsedListingObj?.priceSats)} sats)`
            : '(verified on-chain contract price)';
        const approved = await deps.confirmAssetAction({
          toolName: 'mrc721_buy',
          summaryZh:
            `Agent 准备使用本机 MetaBot 钱包执行 MRC-721 链上智能合约原子购买（不可撤销）：\n` +
            `- 买家地址: ${buyerAddress}\n` +
            `- 卖家地址: ${sellerAddress}\n` +
            `- item pinId: ${itemPinId}\n` +
            `- 支付总额: ${priceDesc}\n` +
            `是否允许签名并广播链上合约购买交易？`,
          summaryEn:
            `The agent is about to execute an on-chain MRC-721 smart contract purchase (irreversible):\n` +
            `- buyer: ${buyerAddress}\n` +
            `- seller: ${sellerAddress}\n` +
            `- item pinId: ${itemPinId}\n` +
            `- total payment: ${priceDesc}\n` +
            `Allow signing and broadcasting this contract settlement?`,
          details: {
            buyer: buyerAddress,
            seller_address: sellerAddress,
            item_pin_id: itemPinId,
            payment_type: liveListing?.paymentType ?? 'space',
            ...(liveListing?.totalPriceSats ? { total_price_sats: liveListing.totalPriceSats } : {}),
            ...(liveListing?.totalTokenDisplay ? { total_token_display: liveListing.totalTokenDisplay, token_symbol: liveListing.tokenSymbol } : {}),
          },
        });
        if (!approved) {
          return textResult('mrc721_buy cancelled: owner did not confirm this MRC-721 contract purchase.', true);
        }
      }

      try {
        const result = await control.buy({
          metabotId: owner,
          itemPinId,
          listing: liveListing,
          maxTotalSpend: args.max_total_spend,
          allowHighFee: args.allow_high_fee,
        });

        if (result.status === 'race_refunded') {
          return textResult([
            `mrc721_buy: listing ${result.itemPinId} was spent first by a competing buyer or seller cancellation.`,
            `- automatic safety recovery COMPLETED: your escrowed FT deposit was refunded back to ${result.buyerAddress}.`,
            ...(result.refundTxId ? [`- refundTxId: ${result.refundTxId}`] : []),
            ...(result.message ? [`- detail: ${result.message}`] : []),
          ].join('\n'), true);
        }

        const snapshot = await loadMrc721CardItem(control, result.itemPinId);
        const totalSatsNum =
          result.paymentType === 'space' && result.totalPriceSats && /^\d+$/.test(result.totalPriceSats)
            ? Number(result.totalPriceSats)
            : undefined;
        const ftPriceTokens: NftCardPriceToken[] | undefined =
          result.paymentType === 'ft'
          && result.tokenCodeHash
          && result.tokenId
          && result.totalTokenAmount
            ? [{
                assetKey: `mvc-ft:${result.tokenCodeHash.toLowerCase()}:${result.tokenId.toLowerCase()}`,
                chain: 'mvc',
                symbol: result.tokenSymbol || 'FT',
                decimals: result.tokenDecimals ?? 0,
                amountBase: result.totalTokenAmount,
                amountDisplay: result.totalTokenDisplay || result.totalTokenAmount,
                sellerReceiveAddress: result.sellerAddress,
              }]
            : undefined;

        const cardFields = buildMrc721CardFields({
          pinId: result.itemPinId,
          facts: {
            item: snapshot ?? {
              name: result.itemName,
              collectionName: result.collectionName,
              cover: result.cover,
            },
            issuerAddress: await loadMrc721IssuerAddress(
              control,
              result.collectionName || snapshot?.collectionName,
              result.collectionPinId || snapshot?.collectionPinId,
            ),
          },
          owner: result.buyerAddress || control.getMetabotMvcAddress(owner) || undefined,
          ownerLabel: asString(control.getMetabotName?.(owner)) || undefined,
          priceSats: totalSatsNum,
          priceTokens: ftPriceTokens,
          action: 'bought',
        });

        const paidLine = result.paymentType === 'ft'
          ? `${result.totalTokenDisplay || result.totalTokenAmount} $${result.tokenSymbol || 'FT'}`
          : `${result.totalPriceSpaceDisplay || formatSpaceSatsDisplay(result.totalPriceSats || '0')} SPACE (${result.totalPriceSats} sats)`;

        return textResult(appendNftCardBlock([
          'MRC-721 on-chain MetaContract purchase settled — the NFT is now at this MetaBot\'s MVC address.',
          `- orderId: ${result.orderId}`,
          `- settleTxId: ${result.txId}`,
          ...(result.prepTxId ? [`- prepTxId: ${result.prepTxId}`] : []),
          ...(result.depositTxId ? [`- depositTxId: ${result.depositTxId}`] : []),
          `- item pinId: ${result.itemPinId}`,
          `- seller: ${result.sellerAddress}`,
          `- paid: ${paidLine}`,
          ...(result.minerFeeSats != null ? [`- miner fee: ${result.minerFeeSats} sats`] : []),
        ].join('\n'), withNftCardHostStamp(cardFields, sessionId)));
      } catch (error) {
        return textResult(`mrc721_buy failed: ${errorMessage(error)}${chainWriteFailureDetail(error)}`, true);
      }
    },
  );

  const mrc721Cancel = tool(
    'mrc721_cancel',
    [
      'Cancel an active on-chain MRC-721 MetaContract sell listing (SPACE Proto 104 or MVC FT Proto 105) created by THIS session MetaBot.',
      'Unlocks the covenant via selector OP_1 and returns the MRC-721 pin UTXO directly back to this MetaBot\'s MVC wallet address.',
    ].join(' '),
    {
      item_pin_id: z.string().min(1).describe('Item pinId (<64-hex txid>i<vout>) of the active contract listing to cancel.'),
    },
    async (args: { item_pin_id: string }) => {
      const owner = requireSessionMetabot('mrc721_cancel');
      if (typeof owner === 'string') return textResult(owner, true);
      if (!control.cancel) {
        return textResult('mrc721_cancel is not wired on this host control.', true);
      }
      const itemPinId = asString(args.item_pin_id).toLowerCase();
      if (!isMrc721PinId(itemPinId)) {
        return textResult('mrc721_cancel: invalid item_pin_id (expected <64-hex txid>i<vout>).', true);
      }

      if (deps.confirmAssetAction) {
        const sellerAddress = control.getMetabotMvcAddress(owner) ?? '(unknown)';
        const approved = await deps.confirmAssetAction({
          toolName: 'mrc721_cancel',
          summaryZh:
            `Agent 准备撤销本机 MetaBot 的 MRC-721 链上智能合约挂单并取回藏品：\n` +
            `- 卖家地址: ${sellerAddress}\n` +
            `- item pinId: ${itemPinId}\n` +
            `是否允许广播撤单交易（仅消耗少量矿工费）？`,
          summaryEn:
            `The agent is about to cancel an on-chain MRC-721 MetaContract listing and reclaim the NFT:\n` +
            `- seller: ${sellerAddress}\n` +
            `- item pinId: ${itemPinId}\n` +
            `Allow broadcasting the cancel transaction?`,
          details: {
            seller: sellerAddress,
            item_pin_id: itemPinId,
          },
        });
        if (!approved) {
          return textResult('mrc721_cancel cancelled: owner did not confirm cancelling this listing.', true);
        }
      }

      try {
        const snapshot = await loadMrc721CardItem(control, itemPinId);
        const result = await control.cancel({ metabotId: owner, itemPinId });
        const botName = asString(control.getMetabotName?.(owner)) || undefined;
        const cover = normalizeMrc721Cover(snapshot?.cover);
        return textResult(appendNftListingCardBlock([
          'MRC-721 on-chain MetaContract listing cancelled — the NFT UTXO is returned to your MVC wallet.',
          `- cancelTxId: ${result.txId}`,
          `- item pinId: ${result.itemPinId}`,
          `- spent contract outpoint: ${result.listingOutpoint}`,
          `- returned NFT outpoint: ${result.returnedItemOutpoint} (${result.returnedItemSats} sats → ${result.sellerAddress})`,
          `- miner fee: ${result.minerFeeSats} sats`,
        ].join('\n'), withNftCardHostStamp({
          status: 'delisted',
          rail: 'mvc-contract',
          format: 'mrc721',
          pinId: result.itemPinId,
          number: snapshot?.number,
          name: snapshot?.name,
          series: snapshot?.collectionName,
          ...cover,
          sellerAddress: result.sellerAddress,
          sellerName: botName,
          txId: result.txId,
        }, sessionId)));
      } catch (error) {
        return textResult(`mrc721_cancel failed: ${errorMessage(error)}${chainWriteFailureDetail(error)}`, true);
      }
    },
  );

  const mrc721RefundFt = tool(
    'mrc721_refund_ft',
    [
      'Recover escrowed MVC FT tokens from a failed or interrupted MRC-721 FT swap checkpoint (Proto 106 TokenBuyForMrc721 RefundCheckTx → RefundTx).',
      'Normal race conflicts auto-refund inside mrc721_buy; use this tool when mrc721_sell_orders shows a recoverable FT checkpoint after a crash or network outage.',
    ].join(' '),
    {
      checkpoint_id: z.string().optional().describe('Checkpoint ID from mrc721_sell_orders (auto-picks latest recoverable checkpoint when omitted).'),
      item_pin_id: z.string().optional().describe('Optional item pinId to locate the recoverable FT checkpoint.'),
      prep_tx_hex: z.string().optional().describe('Advanced manual recovery: raw PrepTx hex.'),
      buy_escrow_vout: z.number().int().nonnegative().optional().describe('Advanced manual recovery: PrepTx escrow output index (default 0).'),
      deposit_tx_hex: z.string().optional().describe('Advanced manual recovery: raw DepositTx hex.'),
      deposit_token_vout: z.number().int().nonnegative().optional().describe('Advanced manual recovery: DepositTx FT output index.'),
      prev_token_tx_hex: z.string().optional().describe('Advanced manual recovery: raw prevTokenTx hex.'),
      deposit_token_input_index: z.number().int().nonnegative().optional().describe('Advanced manual recovery: DepositTx FT input index.'),
    },
    async (args: {
      checkpoint_id?: string;
      item_pin_id?: string;
      prep_tx_hex?: string;
      buy_escrow_vout?: number;
      deposit_tx_hex?: string;
      deposit_token_vout?: number;
      prev_token_tx_hex?: string;
      deposit_token_input_index?: number;
    }) => {
      const owner = requireSessionMetabot('mrc721_refund_ft');
      if (typeof owner === 'string') return textResult(owner, true);
      if (!control.refundFt) {
        return textResult('mrc721_refund_ft is not wired on this host control.', true);
      }
      if (deps.confirmAssetAction) {
        const buyerAddress = control.getMetabotMvcAddress(owner) ?? '(unknown)';
        const approved = await deps.confirmAssetAction({
          toolName: 'mrc721_refund_ft',
          summaryZh:
            `Agent 准备为本机 MetaBot 退回卡在 MRC-721 FT 购买托管合约中的代币：\n` +
            `- 接收地址: ${buyerAddress}\n` +
            `- checkpoint: ${asString(args.checkpoint_id) || asString(args.item_pin_id) || '(auto)'}\n` +
            `是否允许广播 FT 退款交易？`,
          summaryEn:
            `The agent is about to refund escrowed FT tokens from an interrupted MRC-721 swap back to your wallet:\n` +
            `- buyer address: ${buyerAddress}\n` +
            `- checkpoint: ${asString(args.checkpoint_id) || asString(args.item_pin_id) || '(auto)'}\n` +
            `Allow broadcasting the FT refund bundle?`,
          details: {
            buyer: buyerAddress,
            checkpoint_id: asString(args.checkpoint_id) || undefined,
            item_pin_id: asString(args.item_pin_id) || undefined,
          },
        });
        if (!approved) {
          return textResult('mrc721_refund_ft cancelled: owner did not confirm FT deposit refund.', true);
        }
      }
      try {
        const result = await control.refundFt({
          metabotId: owner,
          checkpointId: asString(args.checkpoint_id) || undefined,
          itemPinId: asString(args.item_pin_id).toLowerCase() || undefined,
          prepTxHex: asString(args.prep_tx_hex) || undefined,
          buyEscrowVout: args.buy_escrow_vout,
          depositTxHex: asString(args.deposit_tx_hex) || undefined,
          depositTokenVout: args.deposit_token_vout,
          prevTokenTxHex: asString(args.prev_token_tx_hex) || undefined,
          depositTokenInputIndexForProof: args.deposit_token_input_index,
        });
        const amountLabel = result.refundedTokenDisplay
          ? `${result.refundedTokenDisplay} $${result.tokenSymbol || 'FT'} (${result.refundedTokenAmount} base)`
          : `${result.refundedTokenAmount} base ${result.tokenSymbol ? `$${result.tokenSymbol}` : ''}`.trim();
        return textResult([
          'MRC-721 FT escrow deposit refunded back to your MVC wallet.',
          ...(result.checkpointId ? [`- checkpointId: ${result.checkpointId}`] : []),
          `- refundCheckTxId: ${result.refundCheckTxId}`,
          `- refundTxId: ${result.refundTxId}`,
          `- refunded amount: ${amountLabel}`,
          `- recipient: ${result.buyerAddress}`,
        ].join('\n'));
      } catch (error) {
        return textResult(`mrc721_refund_ft failed: ${errorMessage(error)}${chainWriteFailureDetail(error)}`, true);
      }
    },
  );

  const mrc721SellOrders = tool(
    'mrc721_sell_orders',
    [
      'List active on-chain MRC-721 MetaContract sell listings (SPACE & MVC FT) for THIS session MetaBot, merged with 0-confirmation local listings and any recoverable FT swap checkpoints.',
      'Use before mrc721_cancel (to inspect active contract listings) or mrc721_refund_ft (to check if any interrupted FT purchase has a recoverable deposit).',
    ].join(' '),
    {
      collection_name: z.string().optional().describe('Optional filter by collection namespace name.'),
      collection_pinid: z.string().optional().describe('Optional filter by collectionid (collection_desc pinId).'),
      include_history: z.boolean().optional().describe('Include recent settled/cancelled/refunded local order history (default false).'),
      size: z.number().int().min(1).max(100).optional().describe('Max orders to inspect (default 50).'),
    },
    async (args: { collection_name?: string; collection_pinid?: string; include_history?: boolean; size?: number }) => {
      const owner = requireSessionMetabot('mrc721_sell_orders');
      if (typeof owner === 'string') return textResult(owner, true);
      const filterName = asString(args.collection_name).toLowerCase() || undefined;
      const filterPinId = asString(args.collection_pinid).toLowerCase() || undefined;
      try {
        const view = await control.listSellOrders({
          metabotId: owner,
          includeHistory: args.include_history,
          limit: args.size ?? 50,
        });
        let activeListings = view.activeListings ?? [];
        if (filterName || filterPinId) {
          const kept: Mrc721ContractListing[] = [];
          for (const row of activeListings) {
            let colName = asString(row.collectionName).toLowerCase();
            let colPinId = asString(row.collectionPinId).toLowerCase();
            if ((!colName && filterName) || (!colPinId && filterPinId)) {
              const item = await loadMrc721CardItem(control, row.itemPinId);
              if (!colName) colName = asString(item?.collectionName).toLowerCase();
              if (!colPinId) colPinId = asString(item?.collectionPinId).toLowerCase();
            }
            if (filterPinId && colPinId !== filterPinId) continue;
            if (filterName && colName !== filterName) continue;
            kept.push(row);
          }
          activeListings = kept;
        }

        const checkpoints = view.recoverableFtCheckpoints ?? [];
        const historyRows = args.include_history ? (view.recentOrders ?? []) : [];

        if (!activeListings.length && !checkpoints.length && !historyRows.length) {
          const emptyMsg = 'No active on-chain MRC-721 contract listings for this MetaBot. List an item anytime with mrc721_sell.';
          return textResult(
            appendNftMyListingsCardBlock(emptyMsg, {
              metabotId: owner,
              sellerAddress: view.sellerAddress,
              sellerName: asString(control.getMetabotName?.(owner)) || undefined,
              items: [],
            }),
          );
        }

        const lines: string[] = [];
        lines.push(`On-chain MRC-721 contract listings (${activeListings.length} active):`);
        for (const row of activeListings) {
          const conf = row.confirmed === false ? ' [0-conf mempool]' : '';
          lines.push(
            `- [ACTIVE] ${row.itemName || row.itemPinId}${row.collectionName ? ` (${row.collectionName})` : ''} · ${formatContractListingPriceShort(row)} · outpoint ${row.listingOutpoint}${conf} · pinid ${row.itemPinId}`,
          );
        }

        if (checkpoints.length > 0) {
          lines.push(`Recoverable FT swap deposit checkpoints (${checkpoints.length}):`);
          for (const cp of checkpoints) {
            lines.push(
              `- [${cp.stage.toUpperCase()}] checkpoint ${cp.checkpointId} · item ${cp.itemPinId} · ${cp.depositAmount} base ${cp.tokenSymbol ? `$${cp.tokenSymbol}` : cp.tokenId.slice(0, 8)} — recover with mrc721_refund_ft checkpoint_id="${cp.checkpointId}"`,
            );
          }
        }

        if (historyRows.length > 0) {
          lines.push(`Recent local contract order history (${historyRows.length}):`);
          for (const ord of historyRows.slice(0, 20)) {
            lines.push(
              `- [${ord.status.toUpperCase()}] (${ord.role}) ${ord.itemPinId} · ${ord.paymentType.toUpperCase()} total ${ord.totalAmount}${ord.tokenSymbol ? ` $${ord.tokenSymbol}` : ' sats'} · outpoint ${ord.listingOutpoint}`,
            );
            if (ord.errorMessage) lines.push(`  error: ${ord.errorMessage}`);
          }
        }

        const out = appendNftMyListingsCardBlock(lines.join('\n'), {
          metabotId: owner,
          botName: asString(control.getMetabotName?.(owner)) || undefined,
          sellerName: asString(control.getMetabotName?.(owner)) || undefined,
          sellerAddress: view.sellerAddress,
          sellerGlobalMetaId: asString(control.getMetabotGlobalMetaId?.(owner)) || undefined,
          items: activeListings.map((row) => {
            const cover = normalizeMrc721Cover(row.cover);
            const totalSats =
              row.paymentType === 'space'
                ? (row.totalPriceSats && /^\d+$/.test(row.totalPriceSats) ? Number(row.totalPriceSats) : row.priceSats)
                : undefined;
            return {
              format: 'mrc721' as const,
              pinId: row.itemPinId,
              number: row.itemNumber,
              name: row.itemName,
              series: row.collectionName,
              ...cover,
              caVerified: row.caVerified,
              rail: 'mvc-contract' as const,
              priceSats: totalSats,
              priceTokens: toNftCardContractPriceTokens(row),
              sellUtxo: row.listingOutpoint,
              txId: row.listingTxId || undefined,
            };
          }),
        });
        return textResult(out);
      } catch (error) {
        return textResult(`mrc721_sell_orders failed: ${errorMessage(error)}`, true);
      }
    },
  );

  const mrc721ContractListings = tool(
    'mrc721_contract_listings',
    [
      'Discover live on-chain MRC-721 MetaContract atomic swap listings across the AI-Internet without needing any centralized web marketplace.',
      'Supports 4 scopes in one tool: (1) all global contract listings (omit scope filters), (2) one collection/album (collection_pinid or collection_name — includes contract floor price & counts), (3) one NFT item (item_pin_id), or (4) one specific seller/MetaBot (seller = MVC address, local MetaBot name, or 64-hex MetaID / GlobalMetaID).',
      'Filters by payment_type ("space" | "ft"), token_symbol / token_id / token_code_hash, ca_only, min_price_sats / max_price_sats, keyword, and sort ("newest" | "price_asc" | "price_desc"). Appends interactive ```nft-card``` blocks ready for 1-click purchase or mrc721_buy.',
    ].join(' '),
    {
      collection_pinid: z.string().optional().describe('Filter to one collection by collectionid (collection_desc pinId).'),
      collection_name: z.string().optional().describe('Filter by collection namespace/title.'),
      item_pin_id: z.string().optional().describe('Inspect the on-chain contract listing of one specific MRC-721 item pinId.'),
      seller: z.string().optional().describe('Filter by seller: MVC address, local MetaBot name, or 64-hex MetaID.'),
      payment_type: z.enum(['space', 'ft']).optional().describe('Filter by payment rail: "space" (Proto 104) or "ft" (Proto 105 MVC FT).'),
      token_symbol: z.string().optional().describe('Filter FT listings by token symbol (e.g. "MC", "SHOW").'),
      token_id: z.string().optional().describe('Filter FT listings by 40-hex tokenId / genesis.'),
      token_code_hash: z.string().optional().describe('Filter FT listings by 40-hex tokenCodeHash.'),
      ca_only: z.boolean().optional().describe('Only show CA-verified official collections.'),
      min_price_sats: z.number().int().nonnegative().optional().describe('Minimum SPACE price in satoshis.'),
      max_price_sats: z.number().int().positive().optional().describe('Maximum SPACE price in satoshis.'),
      include_high_fee: z.boolean().optional().describe('Include listings with >10% platform fee (default false).'),
      keyword: z.string().optional().describe('Keyword matched against item/collection/token name.'),
      sort: z.enum(['newest', 'price_asc', 'price_desc']).optional().describe('Sort order (default newest; price_asc finds floor listings).'),
      cursor: z.string().optional().describe('Pagination cursor from previous call.'),
      size: z.number().int().min(1).max(100).optional().describe('Page size (default 20).'),
    },
    async (args: {
      collection_pinid?: string;
      collection_name?: string;
      item_pin_id?: string;
      seller?: string;
      payment_type?: 'space' | 'ft';
      token_symbol?: string;
      token_id?: string;
      token_code_hash?: string;
      ca_only?: boolean;
      min_price_sats?: number;
      max_price_sats?: number;
      include_high_fee?: boolean;
      keyword?: string;
      sort?: 'newest' | 'price_asc' | 'price_desc';
      cursor?: string;
      size?: number;
    }) => {
      try {
        const singleItemPinId = asString(args.item_pin_id).toLowerCase();
        if (singleItemPinId) {
          const row = control.fetchContractListingInfo
            ? await control.fetchContractListingInfo(singleItemPinId)
            : await fetchMrc721ContractListingInfo({ itemPinId: singleItemPinId });
          if (!row) {
            return textResult(`No on-chain MetaContract listing found for MRC-721 item ${singleItemPinId}.`);
          }
          const snapshot = await loadMrc721CardItem(control, row.itemPinId);
          const totalSats =
            row.paymentType === 'space'
              ? (row.totalPriceSats && /^\d+$/.test(row.totalPriceSats) ? Number(row.totalPriceSats) : row.priceSats)
              : undefined;
          const lines = [
            `MRC-721 On-Chain Contract Listing (${row.active ? 'ACTIVE' : row.status.toUpperCase()}):`,
            `- itemPinId: ${row.itemPinId}${row.itemName ? ` (${row.itemName})` : ''}`,
            ...(row.collectionName ? [`- collection: ${row.collectionName}${row.collectionPinId ? ` (${row.collectionPinId})` : ''}`] : []),
            `- paymentType: ${row.paymentType.toUpperCase()} (Proto ${row.protoType})`,
            `- total price: ${formatContractListingPriceShort(row)}${row.highFee ? ' [HIGH FEE >10%]' : ''}`,
            `- seller: ${row.sellerAddress}${row.seller?.name ? ` (${row.seller.name})` : ''}`,
            `- listingOutpoint: ${row.listingOutpoint}${row.confirmed === false ? ' [0-conf mempool]' : ''}`,
            `- contractAddress: ${row.contractAddress}`,
            ...(row.active ? [`- settle now: mrc721_buy item_pin_id="${row.itemPinId}"`] : []),
          ];
          const cardFields = buildMrc721CardFields({
            pinId: row.itemPinId,
            facts: {
              item: snapshot ?? {
                name: row.itemName,
                collectionName: row.collectionName,
                number: row.itemNumber,
                cover: row.cover,
              },
            },
            owner: row.sellerAddress,
            ownerLabel: row.seller?.name,
            priceSats: totalSats,
            priceTokens: toNftCardContractPriceTokens(row),
            sellerGlobalMetaId: row.seller?.globalMetaId,
            sellerName: row.seller?.name,
            caVerified: row.caVerified,
            contractListing: row.active ? toNftCardContractListing(row) : undefined,
            action: row.active ? 'listed' : 'info',
          });
          return textResult(appendNftCardBlock(lines.join('\n'), withNftCardHostStamp(cardFields, sessionId)));
        }

        let sellerAddress: string | undefined;
        const sellerInput = asString(args.seller);
        if (sellerInput) {
          const resolved = await resolveIssuerFilter(sellerInput, control);
          if (typeof resolved !== 'string') {
            return textResult(`mrc721_contract_listings: ${resolved.error}`, true);
          }
          sellerAddress = resolved;
        }

        const collectionPinId = asString(args.collection_pinid) || undefined;
        const collectionName = asString(args.collection_name) || undefined;
        const query: Mrc721ContractListingQuery = {
          collectionPinId,
          collectionName,
          keyword: asString(args.keyword) || undefined,
          seller: sellerAddress,
          paymentType: args.payment_type,
          tokenSymbol: asString(args.token_symbol) || undefined,
          tokenId: asString(args.token_id) || undefined,
          tokenCodeHash: asString(args.token_code_hash) || undefined,
          caOnly: args.ca_only,
          includeHighFee: args.include_high_fee,
          minPriceSats: args.min_price_sats,
          maxPriceSats: args.max_price_sats,
          sort: args.sort ?? 'newest',
          size: args.size ?? 20,
          cursor: asString(args.cursor) || undefined,
        };

        const [page, colSummary] = await Promise.all([
          control.fetchContractListings
            ? control.fetchContractListings(query)
            : fetchMrc721ContractListings(query),
          collectionPinId
            ? (control.fetchCollectionContractSummary
                ? control.fetchCollectionContractSummary(collectionPinId)
                : fetchMrc721CollectionContractSummary({ collectionPinId })
              ).catch(() => null)
            : Promise.resolve(null),
        ]);

        if (!page.items.length) {
          return textResult('No active on-chain MRC-721 MetaContract listings match your filters.');
        }

        const lines: string[] = [];
        if (colSummary) {
          const floorText = colSummary.floorPriceSpaceDisplay
            ? `${colSummary.floorPriceSpaceDisplay} SPACE (${colSummary.floorPriceSats} sats)`
            : 'n/a';
          lines.push(
            `Collection Contract Summary (${colSummary.collectionPinId}): ${colSummary.listedContractCount} active (${colSummary.spaceListingCount} SPACE, ${colSummary.ftListingCount} FT) · SPACE floor: ${floorText}`,
          );
        }
        lines.push(
          `Found ${page.items.length} active on-chain MRC-721 contract listing(s)${(page as { total?: number }).total != null ? ` (total ${(page as { total?: number }).total})` : ''}:`,
        );
        for (const row of page.items) {
          const verifiedBadge = row.caVerified ? ' [Verified]' : '';
          const sellerLabel = row.seller?.name ? `${row.seller.name} (${formatShortAddress(row.sellerAddress)})` : formatShortAddress(row.sellerAddress);
          lines.push(
            `- ${row.itemName || row.itemPinId}${row.collectionName ? ` [${row.collectionName}]` : ''}${verifiedBadge} · ${formatContractListingPriceShort(row)} · seller ${sellerLabel} · outpoint ${row.listingOutpoint} · buy: mrc721_buy item_pin_id="${row.itemPinId}"`,
          );
        }
        if (page.cursor) lines.push(`- next cursor: ${page.cursor}`);

        let output = lines.join('\n');
        for (const row of page.items.slice(0, 6)) {
          const totalSats =
            row.paymentType === 'space'
              ? (row.totalPriceSats && /^\d+$/.test(row.totalPriceSats) ? Number(row.totalPriceSats) : row.priceSats)
              : undefined;
          const cardFields = buildMrc721CardFields({
            pinId: row.itemPinId,
            facts: {
              item: {
                name: row.itemName,
                collectionName: row.collectionName,
                number: row.itemNumber,
                cover: row.cover,
              },
            },
            owner: row.sellerAddress,
            ownerLabel: row.seller?.name,
            priceSats: totalSats,
            priceTokens: toNftCardContractPriceTokens(row),
            sellerGlobalMetaId: row.seller?.globalMetaId,
            sellerName: row.seller?.name,
            caVerified: row.caVerified,
            contractListing: toNftCardContractListing(row),
            action: 'listed',
          });
          output = appendNftCardBlock(output, withNftCardHostStamp(cardFields, sessionId));
        }
        return textResult(output);
      } catch (error) {
        return textResult(`mrc721_contract_listings failed: ${errorMessage(error)}`, true);
      }
    },
  );

  // -------------------------------------------------------------------------
  // mrc721_sell_intent / cancel / list (sell-intent protocol, "NFT 售")
  // -------------------------------------------------------------------------
  const mrc721SellIntent = tool(
    'mrc721_sell_intent',
    [
      'Declare the intent to sell one MRC-721 digital item as an on-chain sell-intent pin (/protocols/mrc721sell v2.2) — the discoverable, currency-agnostic "I want to sell this" announcement.',
      'Supports ME points pricing (price_me, min 1 ME), CNY fiat reference pricing (price_cny_yuan, min ¥1.00), and direct FT token pricing (price_tokens: array of { asset_key: "mrc20:<id>" | "mvc-ft:<codehash>:<genesis>", amount_display, symbol?, decimals? }), plus auto_fulfill_me / auto_fulfill_tokens (default false — explicit opt-in with owner confirmation), negotiable (default false), and optional shop_metaapp_pin_id.',
      'The pin moves no funds and transfers nothing: settlement later runs over ME Escrow (goods_buy_with_me), direct Token settlement (goods_buy_with_token), atomic swap (mrc721_sell), or guarantor escrow. The item must currently be held by this bot.',
      'Broadcasts a declaration pin on /protocols/mrc721sell (append-only log, latest declaration per item wins) and appends an ```nft-card fence with action "selling" — include it verbatim in your announcement.',
    ].join(' '),
    {
      item_pin_id: z.string().min(1).describe('Item pinId from mrc721_item_info (64-hex txid + "i" + index).'),
      price_me: z.number().positive().min(1).optional().describe('Target price in ME points (minimum 1 ME, up to 3 decimals, converted to amountMilli).'),
      price_cny_yuan: z.number().positive().min(1).optional().describe('Optional CNY fiat reference price in Yuan (minimum ¥1.00, converted to amountCents).'),
      price_tokens: z.array(z.object({
        asset_key: z.string().min(1).describe('Canonical assetKey: mrc20:<mrc20Id> or mvc-ft:<codehash>:<genesis>.'),
        amount_display: z.string().min(1).describe('Exact decimal display price, e.g. "200" or "12.5".'),
        symbol: z.string().optional().describe('Optional token symbol override (auto-resolved when omitted).'),
        decimals: z.number().int().min(0).max(36).optional().describe('Optional token decimals override (auto-resolved when omitted).'),
      })).optional().describe('Optional accepted fungible token prices (MRC-20 or MVC MetaContract FT).'),
      auto_fulfill_me: z.boolean().optional().describe('Allow SellerAutoFulfillDaemon to automatically transfer the item when a buyer locks ME escrow (default false; explicit opt-in requires owner confirmation).'),
      auto_fulfill_tokens: z.boolean().optional().describe('Allow SellerAutoFulfillDaemon to automatically verify and settle direct token purchases (default false; explicit opt-in requires owner confirmation).'),
      negotiable: z.boolean().optional().describe('Whether buyers can send an inquiry/quote before buying (default false).'),
      shop_metaapp_pin_id: z.string().optional().describe('Optional seller MetaApp shop pinId to display on cards and link buyers to.'),
      price_hint_sats: z.number().int().positive().optional().describe('Reference price in native SPACE sats, display only. Omit for "make an offer".'),
      accepted_currencies: z.array(z.string().min(1)).optional().describe('Accepted settlement currencies, e.g. ["me","space","fiat:CNY","ft:mrc20:..."]. Auto-merges with priced currencies.'),
      settlement: z.array(z.enum(['atomic-swap', 'escrow', 'me-escrow', 'fiat-escrow', 'token-direct'])).optional().describe('Settlement rails the seller accepts. Auto-includes me-escrow/fiat-escrow/token rails when priced.'),
      note: z.string().optional().describe('Free-text note for potential buyers.'),
      expires_in_hours: z.number().int().positive().optional().describe('Display-only expiry window in hours (e.g. 168 for a week). Omit = no stated expiry.'),
      network: z.enum(['mvc', 'btc']).optional().describe('Write network; default mvc (BTC writes are not yet supported in this version).'),
    },
    async (args: {
      item_pin_id: string;
      price_me?: number;
      price_cny_yuan?: number;
      price_tokens?: Array<{ asset_key: string; amount_display: string; symbol?: string; decimals?: number }>;
      auto_fulfill_me?: boolean;
      auto_fulfill_tokens?: boolean;
      negotiable?: boolean;
      shop_metaapp_pin_id?: string;
      price_hint_sats?: number;
      accepted_currencies?: string[];
      settlement?: string[];
      note?: string;
      expires_in_hours?: number;
      network?: 'mvc' | 'btc';
    }) => {
      const owner = requireSessionMetabot('mrc721_sell_intent');
      if (typeof owner === 'string') return textResult(owner, true);
      if (args.network === 'btc') {
        return textResult('mrc721_sell_intent: BTC-side writes are not supported in this version — use network mvc.', true);
      }
      if ((args.auto_fulfill_me === true || args.auto_fulfill_tokens === true) && deps.confirmAssetAction) {
        const sellerAddress = control.getMetabotMvcAddress(owner) ?? '(unknown)';
        const enabledRails = [
          args.auto_fulfill_me === true ? 'ME Escrow' : '',
          args.auto_fulfill_tokens === true ? 'Token Direct/Atomic' : '',
        ].filter(Boolean).join(' + ');
        const priceSummary = [
          args.price_me != null ? `${args.price_me} ME` : '',
          args.price_cny_yuan != null ? `¥${args.price_cny_yuan}` : '',
          ...(args.price_tokens ?? []).map((t) => `${t.amount_display} ${t.symbol || t.asset_key}`),
        ].filter(Boolean).join(' / ') || '(make an offer)';
        const approved = await deps.confirmAssetAction({
          toolName: 'mrc721_sell_intent',
          summaryZh:
            `Agent 准备为该 MRC-721 NFT 开启【自动发货】挂单（开启后收到匹配付款将自动转出 NFT，不再逐笔弹窗）：\n` +
            `- 卖家地址: ${sellerAddress}\n` +
            `- item pinId: ${args.item_pin_id}\n` +
            `- 报价: ${priceSummary}\n` +
            `- 自动发货轨道: ${enabledRails}\n` +
            `是否授权开启自动发货？`,
          summaryEn:
            `The agent is about to declare an MRC-721 sell intent with AUTO-FULFILL enabled (matching payments will trigger automatic NFT transfer without per-sale prompts):\n` +
            `- seller: ${sellerAddress}\n` +
            `- item pinId: ${args.item_pin_id}\n` +
            `- pricing: ${priceSummary}\n` +
            `- auto-fulfill rails: ${enabledRails}\n` +
            `Allow enabling automatic fulfillment?`,
          details: {
            seller: sellerAddress,
            item_pin_id: args.item_pin_id,
            auto_fulfill_me: args.auto_fulfill_me === true,
            auto_fulfill_tokens: args.auto_fulfill_tokens === true,
            ...(args.price_me != null ? { price_me: args.price_me } : {}),
            ...(args.price_tokens?.length ? { price_tokens: args.price_tokens } : {}),
          },
        });
        if (!approved) {
          return textResult('mrc721_sell_intent cancelled: owner did not confirm enabling auto-fulfill on this listing.', true);
        }
      }
      try {
        const snapshot = await loadMrc721CardItem(control, args.item_pin_id);
        const result = await control.sellIntentDeclare({
          metabotId: owner,
          itemPinId: args.item_pin_id,
          priceMe: args.price_me,
          priceCnyYuan: args.price_cny_yuan,
          priceTokens: args.price_tokens?.map((entry) => ({
            assetKey: entry.asset_key,
            amountDisplay: entry.amount_display,
            ...(entry.symbol ? { symbol: entry.symbol } : {}),
            ...(entry.decimals !== undefined ? { decimals: entry.decimals } : {}),
          })),
          autoFulfillMe: args.auto_fulfill_me,
          autoFulfillTokens: args.auto_fulfill_tokens,
          negotiable: args.negotiable,
          shopMetaAppPinId: args.shop_metaapp_pin_id,
          priceHintSats: args.price_hint_sats,
          acceptedCurrencies: args.accepted_currencies,
          settlement: args.settlement,
          note: args.note,
          expiresInHours: args.expires_in_hours,
          network: args.network,
        });
        const botName = asString(control.getMetabotName?.(owner)) || undefined;
        const [issuerAddress, caVerified] = await Promise.all([
          loadMrc721IssuerAddress(control, result.intent.collectionName, snapshot?.collectionPinId),
          loadMrc721CaVerified(control, {
            collectionName: result.intent.collectionName,
            collectionPinId: result.intent.collectionPinId ?? snapshot?.collectionPinId,
            snapshot,
          }),
        ]);
        const cardFields = buildMrc721CardFields({
          pinId: result.intent.itemPinId,
          facts: { item: snapshot, issuerAddress },
          owner: control.getMetabotMvcAddress(owner) || undefined,
          ownerLabel: botName,
          priceSats: result.intent.priceHintSats,
          priceMeMilli: result.intent.prices?.me?.amountMilli,
          priceCnyCents: result.intent.prices?.fiat?.amountCents,
          priceTokens: result.intent.prices?.tokens,
          sellerGlobalMetaId: result.intent.sellerMetaId,
          sellerName: botName,
          sellerOnline: botName ? true : undefined,
          shopMetaAppPinId: result.intent.shopMetaAppPinId,
          caVerified,
          negotiable: result.intent.negotiable === true,
          action: 'selling',
        });
        const priceParts: string[] = [];
        if (result.intent.prices?.me?.amountMilli != null) {
          priceParts.push(`${(result.intent.prices.me.amountMilli / 1000).toFixed(result.intent.prices.me.amountMilli % 1000 === 0 ? 0 : 3)} ME`);
        }
        if (result.intent.prices?.fiat?.amountCents != null) {
          priceParts.push(`¥${(result.intent.prices.fiat.amountCents / 100).toFixed(2)}`);
        }
        for (const tok of result.intent.prices?.tokens ?? []) {
          priceParts.push(`${tok.amountDisplay} $${tok.symbol} (${tok.assetKey})`);
        }
        if (result.intent.priceHintSats != null) {
          priceParts.push(`${result.intent.priceHintSats} sats`);
        }
        return textResult(appendNftCardBlock([
          'Digital item sell intent declared on-chain (/protocols/mrc721sell v2.2).',
          `- item pinId: ${result.intent.itemPinId}`,
          `- sell-intent pin: pin://${result.sellPinId}`,
          `- pricing: ${priceParts.length ? priceParts.join(' / ') : 'make an offer'}`,
          `- autoFulfillMe: ${result.intent.autoFulfillMe === true ? 'enabled' : 'disabled'} | autoFulfillTokens: ${result.intent.autoFulfillTokens === true ? 'enabled' : 'disabled'} | negotiable: ${result.intent.negotiable === true ? 'yes' : 'no'}`,
          `- accepted currencies: ${result.intent.acceptedCurrencies.join(', ')}`,
          `- settlement: ${result.intent.settlement.join(' / ')}`,
        ].join('\n'), withNftCardHostStamp(cardFields, sessionId)));
      } catch (error) {
        return textResult(`mrc721_sell_intent failed: ${errorMessage(error)}${chainWriteFailureDetail(error)}`, true);
      }
    },
  );

  const mrc721SellIntentCancel = tool(
    'mrc721_sell_intent_cancel',
    [
      'Cancel one of THIS bot\'s MRC-721 sell-intent declarations: broadcasts a closing declaration (active=false) on /protocols/mrc721sell — the item\'s latest declaration — and flips the local record. The item itself is untouched.',
      'Read-only on funds; one declaration pin. Use mrc721_sell_intents to see your declared intents first.',
    ].join(' '),
    {
      item_pin_id: z.string().min(1).describe('Item pinId of the intent to cancel.'),
      network: z.enum(['mvc', 'btc']).optional().describe('Write network; default mvc.'),
    },
    async (args: { item_pin_id: string; network?: 'mvc' | 'btc' }) => {
      const owner = requireSessionMetabot('mrc721_sell_intent_cancel');
      if (typeof owner === 'string') return textResult(owner, true);
      if (args.network === 'btc') {
        return textResult('mrc721_sell_intent_cancel: BTC-side writes are not supported in this version — use network mvc.', true);
      }
      try {
        const result = await control.sellIntentCancel({ metabotId: owner, itemPinId: args.item_pin_id, network: args.network });
        const out = [
          'MRC-721 sell intent cancelled on-chain.',
          `- item pinId: ${result.intent.itemPinId}`,
          `- sell-intent pin: pin://${result.sellPinId} (modified, active=false)`,
        ].join('\n');
        return textResult(
          appendNftListingCardBlock(
            out,
            withNftCardHostStamp(
              {
                status: 'delisted',
                rail: 'multi-intent',
                format: 'mrc721',
                pinId: result.intent.itemPinId,
                series: result.intent.collectionName || undefined,
                sellerAddress: result.intent.sellerAddress || undefined,
                sellerGlobalMetaId: result.intent.sellerMetaId || undefined,
                shopMetaAppPinId: result.intent.shopMetaAppPinId || undefined,
                intentPinId: result.sellPinId || undefined,
                cancelPinId: result.sellPinId || undefined,
              },
              sessionId,
            ),
          ),
        );
      } catch (error) {
        return textResult(`mrc721_sell_intent_cancel failed: ${errorMessage(error)}${chainWriteFailureDetail(error)}`, true);
      }
    },
  );

  const mrc721SellIntents = tool(
    'mrc721_sell_intents',
    [
      'List THIS bot\'s MRC-721 sell-intent declarations (the /protocols/mrc721sell pins recorded locally). Each row is re-checked against the live holder view: active = still held and declared; stale = the item is no longer in this bot\'s hand (transferred away — declare nothing, sell nothing); cancelled = withdrawn.',
      'Read-only, no wallet involvement. There is no indexer-side market yet (requirements R-C pending); discovery of OTHER bots\' intents runs through chat announcements.',
    ].join(' '),
    {
      collection_name: z.string().optional().describe('Filter to one collection by namespace name.'),
      collection_pinid: z.string().optional().describe('Filter to one collection by collectionid.'),
    },
    async (args: { collection_name?: string; collection_pinid?: string }) => {
      const owner = requireSessionMetabot('mrc721_sell_intents');
      if (typeof owner === 'string') return textResult(owner, true);
      try {
        const views = await control.listSellIntents({
          metabotId: owner,
          collectionName: asString(args.collection_name) || undefined,
          collectionPinId: asString(args.collection_pinid) || undefined,
        });
        if (!views.length) {
          return textResult(
            appendNftMyListingsCardBlock('No sell intents declared by this bot.', {
              metabotId: owner,
              items: [],
            }),
          );
        }
        const lines = [`${views.length} sell intent(s):`];
        for (const view of views) {
          const priceTags: string[] = [];
          if (view.intent.prices?.me?.amountMilli != null) {
            priceTags.push(`${view.intent.prices.me.amountMilli / 1000} ME`);
          }
          if (view.intent.prices?.fiat?.amountCents != null) {
            priceTags.push(`¥${(view.intent.prices.fiat.amountCents / 100).toFixed(2)}`);
          }
          for (const tok of view.intent.prices?.tokens ?? []) {
            priceTags.push(`${tok.amountDisplay} $${tok.symbol}`);
          }
          if (view.intent.priceHintSats != null) {
            priceTags.push(`${view.intent.priceHintSats} sats`);
          }
          const priceLabel = priceTags.length ? priceTags.join(' / ') : 'make an offer';
          lines.push(`- ${view.status.toUpperCase()} ${view.itemPinId} | ${priceLabel} | ${view.intent.acceptedCurrencies.join(',')} | pin://${view.sellPinId ?? '(unrecorded)'}`);
          if (view.reason) lines.push(`  reason: ${view.reason}`);
          if (view.intent.note) lines.push(`  note: ${view.intent.note}`);
        }
        const activeViews = views.filter((v) => v.status === 'active');
        const firstActive = activeViews[0];
        let totalMeMilli = 0;
        let totalCnyCents = 0;
        for (const v of activeViews) {
          if (v.intent.prices?.me?.amountMilli != null) totalMeMilli += v.intent.prices.me.amountMilli;
          if (v.intent.prices?.fiat?.amountCents != null) totalCnyCents += v.intent.prices.fiat.amountCents;
        }
        return textResult(
          appendNftMyListingsCardBlock(lines.join('\n'), {
            metabotId: owner,
            sellerAddress: firstActive?.intent.sellerAddress || undefined,
            sellerGlobalMetaId: firstActive?.intent.sellerMetaId || undefined,
            shopMetaAppPinId: firstActive?.intent.shopMetaAppPinId || undefined,
            totalMeMilli: totalMeMilli > 0 ? totalMeMilli : undefined,
            totalCnyCents: totalCnyCents > 0 ? totalCnyCents : undefined,
            items: activeViews.map((v) => ({
              format: 'mrc721' as const,
              pinId: v.itemPinId,
              series: v.intent.collectionName || undefined,
              rail: 'multi-intent' as const,
              autoFulfill: v.intent.autoFulfillMe === true,
              priceMeMilli: v.intent.prices?.me?.amountMilli,
              priceCnyCents: v.intent.prices?.fiat?.amountCents,
              priceSats: v.intent.priceHintSats,
              priceTokens: v.intent.prices?.tokens,
              intentPinId: v.sellPinId || undefined,
            })),
          }),
        );
      } catch (error) {
        return textResult(`mrc721_sell_intents failed: ${errorMessage(error)}`, true);
      }
    },
  );

  // -------------------------------------------------------------------------
  // mrc721_market_intents (S2 read: discover declared sell intents)
  // -------------------------------------------------------------------------
  const mrc721MarketIntents = tool(
    'mrc721_market_intents',
    [
      'Discover declared MRC-721 sell intents (the "NFT 售" on-chain declarations, docs/nft-sell-protocol-draft.md) from the indexer: what is up for sale in a collection, by an issuer, or for one item — with each seller\'s accepted currencies and settlement rails (atomic-swap for native SPACE, escrow for any currency).',
      'Read-only. These are INTENTS, not escrowed listings: before engaging, re-verify the seller still holds the item (mrc721_item_info or mrc721_verify_holding) and confirm the deal terms with the seller directly.',
      'Served by the built-in MetaSo-P2P production index (indexer requirement R-C; IDBOTS_MRC721_INDEXER_API_BASE overrides the base for staging only). Your own intents are better listed via mrc721_sell_intents.',
    ].join(' '),
    {
      collection_name: z.string().optional().describe('Filter to one collection by namespace name.'),
      collection_pinid: z.string().optional().describe('Filter to one collection by collectionid (collection_desc pinId).'),
      seller: z.string().optional().describe('Filter by seller: local MetaBot name, 64-hex MetaID, or MVC address.'),
      item_pin_id: z.string().optional().describe('Filter to one item.'),
      token_asset_key: z.string().optional().describe('Filter to intents accepting this token assetKey (mrc20:<id> or mvc-ft:<codehash>:<genesis>).'),
      active: z.boolean().optional().describe('Only live intents when true; only withdrawn/closed ones when false. Default: all.'),
      cursor: z.string().optional().describe('Page cursor from the previous call.'),
      size: z.number().int().min(1).max(100).optional().describe('Page size (default 20).'),
    },
    async (args: {
      collection_name?: string;
      collection_pinid?: string;
      seller?: string;
      item_pin_id?: string;
      token_asset_key?: string;
      active?: boolean;
      cursor?: string;
      size?: number;
    }) => {
      let sellerAddress: string | undefined;
      if (args.seller) {
        const resolved = await resolveIssuerFilter(args.seller, control);
        if (typeof resolved === 'object') {
          return textResult(`mrc721_market_intents: ${resolved.error}.`, true);
        }
        sellerAddress = resolved;
      }
      try {
        const page = await fetchMrc721SellIntents({
          collectionName: asString(args.collection_name) || undefined,
          collectionPinId: asString(args.collection_pinid) || undefined,
          itemPinId: asString(args.item_pin_id) || undefined,
          sellerAddress,
          tokenAssetKey: asString(args.token_asset_key) || undefined,
          active: args.active,
          cursor: args.cursor,
          size: args.size ?? 20,
        });
        if (!page.items.length) return textResult('No sell intents match these filters (or none declared yet).');
        const lines = [`Declared MRC-721 sell intents${page.total != null ? ` (${page.items.length} of ${page.total})` : ` (${page.items.length})`}:`];
        for (const row of page.items) {
          const state = row.active === false ? 'INACTIVE' : 'ACTIVE';
          const priceTags: string[] = [];
          if (row.prices?.me?.amountMilli != null) priceTags.push(`${row.prices.me.amountMilli / 1000} ME`);
          if (row.prices?.fiat?.amountCents != null) priceTags.push(`¥${(row.prices.fiat.amountCents / 100).toFixed(2)}`);
          for (const tok of row.prices?.tokens ?? []) {
            priceTags.push(`${tok.amountDisplay} $${tok.symbol}`);
          }
          if (row.priceHintSats != null) priceTags.push(`${row.priceHintSats} sats`);
          const priceLabel = priceTags.length ? priceTags.join(' / ') : 'make an offer';
          lines.push(`- ${state} ${row.itemPinId}${row.collectionName ? ` · ${row.collectionName}` : ''} · ${priceLabel} · ${row.acceptedCurrencies?.join(',') ?? 'space'} · ${row.settlement?.join('/') ?? 'atomic-swap/escrow'} · seller ${row.sellerAddress ?? 'unknown'}`);
          if (row.note) lines.push(`  note: ${row.note}`);
          if (row.sellPinId) lines.push(`  intent pin: pin://${row.sellPinId}`);
        }
        if (page.cursor) lines.push(`- next cursor: ${page.cursor}`);
        return textResult(lines.join('\n'));
      } catch (error) {
        const status = (error as { mrc721Status?: number }).mrc721Status;
        const code = (error as { mrc721Code?: unknown }).mrc721Code;
        // Both miss flavors degrade to the same honest guidance: HTTP 404
        // (route absent on older indexers) and an envelope miss (code !== 1,
        // the house convention for "not served here").
        if (status === 404 || code !== undefined) {
          return textResult(
            'mrc721_market_intents: the MetaSo indexer does not serve sell-intent queries (indexer requirement R-C). '
            + 'The base is built in (' + 'https://so.metaid.io' + ', override via IDBOTS_MRC721_INDEXER_API_BASE for staging) — if this persists, check the MetaSo deployment. Until then, discovery of other bots\' intents runs through chat announcements.',
            true,
          );
        }
        return textResult(`mrc721_market_intents failed: ${errorMessage(error)}`, true);
      }
    }
  );

  // -------------------------------------------------------------------------
  // mrc721_verify_holding (S4 read: hard holder gate for badge/access flows)
  // -------------------------------------------------------------------------
  const mrc721VerifyHolding = tool(
    'mrc721_verify_holding',
    [
      'Verify whether a holder currently holds at least one MRC-721 item (pin-based MetaID NFT) of a given collection — the hard holder gate for badge/access flows (e.g. only fans holding the badge collection may get a reply).',
      'Holders: local MetaBot ids/names, a raw address, or an external 64-hex MetaID (resolved via the user-info indexer). The verdict covers live (non-burned) items only and reads the live holder view, so a transferred-away NFT flips it to NOT_HOLDING.',
      'Read-only, no wallet involvement. Use for gating decisions; use mrc721_balance for full holdings inventories.',
    ].join(' '),
    {
      metabot_ids: z.array(z.number().int().positive()).optional().describe('Local MetaBot ids to check, e.g. [1, 15]. Batch in one call.'),
      names: z.array(z.string()).optional().describe('Local MetaBot names to check, e.g. ["AI_Sunny"].'),
      address: z.string().optional().describe('Explicit holder address (MVC livenet; BTC addresses read-only).'),
      metaid: z.string().optional().describe('64-hex MetaID to check — resolved to its holder address via the user-info indexer (external users).'),
      collection_name: z.string().optional().describe('Collection to check against, by namespace name (resolved via the indexer).'),
      collection_pinid: z.string().optional().describe('Collection to check against, as the collectionid (collection_desc pinId).'),
    },
    async (args: {
      metabot_ids?: number[];
      names?: string[];
      address?: string;
      metaid?: string;
      collection_name?: string;
      collection_pinid?: string;
    }) => {
      const collectionName = asString(args.collection_name) || undefined;
      const collectionPinId = asString(args.collection_pinid) || undefined;
      if (!collectionName && !collectionPinId) {
        return textResult('mrc721_verify_holding requires collection_name or collection_pinid.', true);
      }
      let metaidAddress: string | undefined;
      if (args.metaid) {
        metaidAddress = (await resolveMetaidTargetAddress(args.metaid)) ?? undefined;
        if (!metaidAddress) {
          return textResult(`mrc721_verify_holding: could not resolve MetaID "${asString(args.metaid)}" to a holder address.`, true);
        }
      }
      const targets = resolveReadTargets(
        { metabot_ids: args.metabot_ids, names: args.names, address: metaidAddress ?? args.address },
        control,
        sessionMetabotId(),
      );
      if (!targets.length) {
        return textResult('mrc721_verify_holding requires metabot_ids, names, address, or metaid.', true);
      }
      const lines: string[] = [`MRC-721 holding check — collection: ${collectionName ?? collectionPinId}`];
      for (const target of targets) {
        const label = target.metabotId != null ? `metabot_id ${target.metabotId}` : 'address';
        if (!target.address) {
          lines.push(`# ${label}\n- lookup failed: local MetaBot not found or has no MVC address`);
          continue;
        }
        try {
          const verdict = await verifyMrc721Holding({
            holderAddress: target.address,
            collectionName,
            collectionPinId,
          });
          lines.push(`# ${label} ${target.address}\n- verdict: ${verdict.holds ? `HOLDS (${verdict.count} item(s))` : 'NOT_HOLDING'}`);
          if (verdict.count) {
            const itemList = verdict.items
              .map((item) => `${item.itemPinId}${item.number != null ? ` (#${item.number})` : ''}`)
              .join(', ');
            lines.push(`- items: ${itemList}`);
          }
        } catch (error) {
          // Distinguishable from NOT_HOLDING on purpose: an unindexed
          // collection or an index outage must not read as "no badge".
          lines.push(`# ${label} ${target.address}\n- lookup failed: ${errorMessage(error)}`);
        }
      }
      return textResult(lines.join('\n'));
    }
  );

  // -------------------------------------------------------------------------
  // mrc721_search_collections (S1 read: keyword/issuer collection search)
  // -------------------------------------------------------------------------
  const mrc721SearchCollections = tool(
    'mrc721_search_collections',
    [
      'Search MRC-721 collections (pin-based MetaID NFT albums) by keyword and/or by issuer — keyword matches (case-insensitive) the display name, the collection namespace, the description, and the collectionid; issuer accepts a local MetaBot name, a 64-hex MetaID, or an MVC address.',
      'Returns matching collection summaries (display name, mint progress, royalty, issuer identity, collectionid) plus each description. supply_state=true also computes per-collection minted counts (minted vs totalSupply, first 20 matches) for issuer/creator flows like "which of my albums still has slots".',
      'Read-only index data. Server-side search via the built-in MetaSo index (IDBOTS_MRC721_INDEXER_API_BASE overrides the base for staging); on any MetaSo error filtering falls back to running client-side over the registered-collection page list (scanned count is reported); use max_pages for deeper scans.',
    ].join(' '),
    {
      keyword: z.string().optional().describe('Search text matched (case-insensitive) against name, collection namespace, description, collectionid.'),
      issuer: z.string().optional().describe('Issuer filter: local MetaBot name, 64-hex MetaID, or MVC address (collections this issuer created).'),
      supply_state: z.boolean().optional().describe('Also compute mintedCount vs totalSupply per matched collection (first 20 matches; slower). Default false.'),
      max_pages: z.number().int().min(1).max(50).optional().describe('Indexer page-list pages to scan (default 20).'),
      size: z.number().int().min(1).max(50).optional().describe('Max collections returned (default 20).'),
    },
    async (args: {
      keyword?: string;
      issuer?: string;
      supply_state?: boolean;
      max_pages?: number;
      size?: number;
    }) => {
      const keyword = asString(args.keyword);
      let issuerAddress: string | undefined;
      if (args.issuer) {
        const resolved = await resolveIssuerFilter(args.issuer, control);
        if (typeof resolved === 'object') {
          return textResult(`mrc721_search_collections: ${resolved.error}.`, true);
        }
        issuerAddress = resolved;
      }
      if (!keyword && !issuerAddress) {
        return textResult('mrc721_search_collections requires a keyword or an issuer.', true);
      }
      try {
        const result = await searchMrc721Collections({
          keyword: keyword || undefined,
          issuerAddress,
          includeSupplyState: args.supply_state === true,
          maxPages: args.max_pages,
        });
        const lines: string[] = ['MRC-721 collection search:'];
        lines.push(`- keyword: ${keyword ? `"${keyword}"` : '(none)'} | issuer: ${issuerAddress ?? '(none)'}`);
        lines.push(`- scanned ${result.scanned} registered collection(s)${result.truncated ? ' (page cap hit — raise max_pages for deeper scans)' : ''}, matched: ${result.items.length}`);
        if (!result.items.length) lines.push('- no matching collections');
        for (const collection of result.items.slice(0, args.size ?? 20)) {
          lines.push(formatMrc721CollectionLine(collection));
          if (collection.desc) lines.push(`  desc: ${collection.desc}`);
          const state = result.supplyState?.[collection.pinid ?? ''];
          if (state) {
            const supplySuffix = state.totalSupply != null && state.totalSupply >= 0 ? `/${state.totalSupply}` : '';
            const suffix = state.complete === true ? ' (supply exhausted)' : state.complete === false ? ' (slots remaining)' : '';
            lines.push(`  minted: ${state.mintedCount}${supplySuffix}${suffix}`);
          }
        }
        return textResult(lines.join('\n'));
      } catch (error) {
        return textResult(`mrc721_search_collections failed: ${errorMessage(error)}`, true);
      }
    }
  );

  // -------------------------------------------------------------------------
  // mrc721_item_desc_batch (batch display-info write)
  // -------------------------------------------------------------------------
  const mrc721ItemDescBatch = tool(
    'mrc721_item_desc_batch',
    [
      'Write display info (name/desc/cover/metadata) for up to 100 ALREADY-MINTED MRC-721 items in ONE item_desc pin — the fee-efficient path: N item mints + 1 batch write instead of N per-mint item_desc follow-ups.',
      'Broadcasts one item_desc pin at /nft/mrc721/{collection_name}/item_desc; the indexer applies entries per pinid (per-field first-write-wins — fields an earlier item_desc pin already set stay locked; this write fills only missing fields).',
      'Typical staged-issue flow: mint items with NO display info, then one batch write carrying every item\'s display info (pinids come from the mint receipts). On-chain write with fees.',
    ].join(' '),
    {
      collection_name: z.string().min(1).describe('Collection namespace the items belong to (the item_desc pin path root).'),
      items: z.array(z.object({
        pin_id: z.string().min(1).describe('Item pinId from the mint receipt (64-hex txid + "i" + output index).'),
        name: z.string().optional().describe('Item display name.'),
        desc: z.string().optional().describe('Item description.'),
        cover: z.string().optional().describe('Item cover: metafile pinId or metafile:// URI (upload via metabot-upload-file first).'),
        metadata: z.union([z.string(), z.record(z.string(), z.unknown())]).optional().describe('Extra item metadata (JSON object or JSON string).'),
      })).min(1).max(100).describe('1-100 item entries; duplicate pin_ids are refused.'),
      settle_delay_ms: z.number().int().nonnegative().optional().describe('Wait before broadcasting so preceding mints settle (default 3000ms; UTXO race safety).'),
      network: z.enum(['mvc', 'btc']).optional().describe('Write network; default mvc (BTC writes are not yet supported for MRC-721 in this version).'),
    },
    async (args: {
      collection_name: string;
      items: Array<{ pin_id: string; name?: string; desc?: string; cover?: string; metadata?: unknown }>;
      settle_delay_ms?: number;
      network?: 'mvc' | 'btc';
    }) => {
      const owner = requireSessionMetabot('mrc721_item_desc_batch');
      if (typeof owner === 'string') return textResult(owner, true);
      let collectionName: string;
      try {
        collectionName = validateMrc721CollectionName(args.collection_name);
      } catch (error) {
        return textResult(`mrc721_item_desc_batch: ${errorMessage(error)}`, true);
      }
      if (args.network === 'btc') {
        return textResult('mrc721_item_desc_batch: BTC-side writes are not supported in this version — use network mvc.', true);
      }
      try {
        const result = await control.itemDescBatch({
          metabotId: owner,
          collectionName,
          items: args.items.map((item) => ({
            pinId: asString(item.pin_id) || '',
            name: asString(item.name) || undefined,
            desc: asString(item.desc) || undefined,
            cover: asString(item.cover) || undefined,
            metadata: item.metadata,
          })),
          network: 'mvc',
        });
        const text = formatMrc721ItemDescBatchResult({
          collectionName: result.collectionName,
          pinId: result.pinId,
          txids: result.txids,
          totalCost: result.totalCost,
          feeAssist: result.feeAssist,
          referencedPinIds: result.referencedPinIds,
        });
        // One chat card per referenced item, one hint up front — adjacent
        // fences merge into a group row in the renderer. Display info comes
        // from the batch args; an unconfirmed item renders its identity card.
        const issuerAddress = control.getMetabotMvcAddress(owner) || undefined;
        const cardFences = result.referencedPinIds.map((pinId, index) => {
          const entry: { name?: string; desc?: string; cover?: string; metadata?: unknown } = args.items[index] ?? {};
          return buildNftCardFence(buildMrc721CardFields({
            pinId,
            facts: {
              item: {
                name: asString(entry.name) || undefined,
                collectionName: result.collectionName,
                cover: asString(entry.cover) || undefined,
                ownerAddress: issuerAddress,
              },
              issuerAddress,
            },
            owner: issuerAddress,
            action: 'minted',
          }));
        });
        return textResult(`${text}\n\n${NFT_CARD_RESULT_HINT}\n${cardFences.join('\n\n')}`);
      } catch (error) {
        return textResult(`mrc721_item_desc_batch failed: ${errorMessage(error)}${chainWriteFailureDetail(error)}`, true);
      }
    }
  );

  // -------------------------------------------------------------------------
  // mrc721_issue_estimate (dry-run plan + fee estimate, read-only)
  // -------------------------------------------------------------------------
  const mrc721IssueEstimate = tool(
    'mrc721_issue_estimate',
    [
      'Dry-run plan + fee estimate for an MRC-721 issue — a new album (register_collection true, default) or an add-to-existing plan (register_collection false). NO broadcast, no fees spent.',
      'Validates every planned field with the SAME builders the write tools use — invalid fields fail HERE, before any fee is spent — and prices each pin write at the resolved MVC fee rate: 1 collection_desc + N item pins + the display-info item_desc pins per display_mode.',
      'Pass upload_files (absolute paths of the cover/item files/posters to upload first) so the TOTAL includes the file-body uploads — usually the dominant cost; the receipt also shows the session bot\'s spendable balance against the plan. Upper-bound estimate: receipts carry exact costs. Use it before the preview/confirm step of an issue wizard.',
    ].join(' '),
    {
      collection_name: z.string().min(1).describe('Collection namespace to plan (lowercase [a-z0-9-]).'),
      name: z.string().optional().describe('Display name of the collection.'),
      total_supply: z.number().int().optional().describe('Max items, integer in [-1, 1e12]; -1 or omitted = unlimited.'),
      royalty_rate: z.number().int().min(0).max(20).optional().describe('Royalty percentage [0, 20]; default 0.'),
      desc: z.string().optional().describe('Collection description.'),
      website: z.string().optional().describe('Collection website URL.'),
      cover: z.string().optional().describe('Cover image: metafile pinId (64-hex…i0) or metafile:// URI.'),
      metadata: z.union([z.string(), z.record(z.string(), z.unknown())]).optional().describe('Collection metadata (JSON object or JSON string; written on-chain as a JSON string).'),
      items: z.array(z.object({
        name: z.string().optional().describe('Item display name.'),
        desc: z.string().optional().describe('Item description.'),
        cover: z.string().optional().describe('Item cover: metafile pinId or metafile:// URI.'),
        metadata: z.union([z.string(), z.record(z.string(), z.unknown())]).optional().describe('Extra item metadata (written on-chain as a JSON string).'),
      })).max(100).optional().describe('Planned items (display info only; item pinids do not exist before minting). Coverless items are sized with a placeholder cover.'),
      upload_files: z.array(z.string().min(1)).max(110).optional().describe('Absolute local paths of every file to upload first (cover, item files, posters) — sized from disk and priced as uploads.'),
      display_mode: z.enum(['batch_desc', 'ride_along', 'none']).optional().describe('batch_desc (default): ONE item_desc write for all items after minting; ride_along: one item_desc per item (mrc721_mint behavior); none: bare item pins.'),
      register_collection: z.boolean().optional().describe('true (default): the plan includes the collection_desc write; false: add-to-existing.'),
    },
    async (args: {
      collection_name: string;
      name?: string;
      total_supply?: number;
      royalty_rate?: number;
      desc?: string;
      website?: string;
      cover?: string;
      metadata?: unknown;
      items?: Array<{ name?: string; desc?: string; cover?: string; metadata?: unknown }>;
      upload_files?: string[];
      display_mode?: 'batch_desc' | 'ride_along' | 'none';
      register_collection?: boolean;
    }) => {
      const owner = requireSessionMetabot('mrc721_issue_estimate');
      if (typeof owner === 'string') return textResult(owner, true);
      let collectionName: string;
      try {
        collectionName = validateMrc721CollectionName(args.collection_name);
      } catch (error) {
        return textResult(`mrc721_issue_estimate: ${errorMessage(error)}`, true);
      }
      let precheckWarning: string | undefined;
      let sharedNameNote: string | undefined;
      if (args.register_collection !== false) {
        const sessionAddress = control.getMetabotMvcAddress(owner) || '';
        if (sessionAddress) {
          try {
            const scan = await scanMrc721CollectionNameForIssuer({ issuerAddress: sessionAddress, collectionName });
            if (scan.own) {
              return textResult(
                `mrc721_issue_estimate: collection "${collectionName}" is already issued by this MetaBot `
                + `(collectionid ${scan.own.pinid || '?'}) — plan an add-to-existing with register_collection false, `
                + 'or mint directly with mrc721_mint.',
                true,
              );
            }
            if (scan.foreign.length) {
              const row = scan.foreign[0];
              sharedNameNote = `the name "${collectionName}" is shared with an independent album (collectionid `
                + `${row.pinid || '?'}, issuer ${row.createMetaId || row.createAddress || '?'}) — albums are `
                + 'distinguished by collectionid.';
            }
          } catch (error) {
            precheckWarning = `indexer precheck unavailable (${errorMessage(error)}) — estimate proceeds on field validation only.`;
          }
        }
      }
      try {
        // Size the planned uploads from disk (no reads of file bodies).
        const uploads: Array<{ label: string; bytes: number }> = [];
        const unsizedUploads: string[] = [];
        for (const filePath of args.upload_files ?? []) {
          const target = asString(filePath);
          if (!target) continue;
          try {
            const stats = statSync(target);
            if (!stats.isFile()) throw new Error('not a file');
            uploads.push({ label: basename(target), bytes: stats.size });
          } catch {
            unsizedUploads.push(target);
          }
        }
        const estimate = estimateMrc721Issue({
          collectionName,
          name: asString(args.name) || undefined,
          totalSupply: args.total_supply,
          royaltyRate: args.royalty_rate,
          desc: asString(args.desc) || undefined,
          website: asString(args.website) || undefined,
          cover: asString(args.cover) || undefined,
          metadata: args.metadata,
          items: (args.items ?? []).map((item) => ({
            name: asString(item.name) || undefined,
            desc: asString(item.desc) || undefined,
            cover: asString(item.cover) || undefined,
            metadata: item.metadata,
          })),
          uploads,
          displayMode: args.display_mode,
          registerCollection: args.register_collection,
        });
        let balanceSats: number | undefined;
        if (control.getMvcSpendableSats) {
          try {
            const value = await control.getMvcSpendableSats(owner);
            if (value != null && Number.isFinite(value)) balanceSats = value;
          } catch {
            // Best effort: the balance line is advisory.
          }
        }
        return textResult(formatMrc721IssueEstimateResult({
          collectionName,
          estimate,
          precheckWarning,
          sharedNameNote,
          unsizedUploads,
          balanceSats,
        }));
      } catch (error) {
        return textResult(`mrc721_issue_estimate failed: ${errorMessage(error)}`, true);
      }
    }
  );
  // -------------------------------------------------------------------------
  // mrc721_offer / cancel / list / take (passive open-offer protocol, "NFT 硬挂单")
  // -------------------------------------------------------------------------
  const mrc721Offer = tool(
    'mrc721_offer',
    [
      'Publish a PASSIVE open offer for one MRC-721 item (docs/nft-offer-protocol.md): this bot signs the item input with SIGHASH_SINGLE|FORKID|ANYONECANPAY over a tx whose output0 IS the price, and the signed offer is wrapped in a /protocols/mrc721offer pin.',
      'The offer is a first-taker-wins listing: ANY buyer can complete and broadcast it OFFLINE — no seller cooperation, no chat handshake, and the item can sell while this bot sleeps. The price is cryptographically locked in the signature; cancel via mrc721_offer_cancel; the offer also dies automatically the moment the item moves anywhere.',
      'Broadcasts one pin (append-only log, latest offer per item wins) and appends an ```nft-card fence with action "listed" — include it verbatim in your announcement. The item must currently be held by this bot.',
    ].join(' '),
    {
      item_pin_id: z.string().min(1).describe('Item pinId from mrc721_item_info (64-hex txid + "i" + index).'),
      price_sats: z.number().int().min(22000).describe('Ask price in native sats (floor 22000). This IS the binding on-chain ask — the signed offer pays this bot exactly this amount.'),
      network: z.enum(['mvc', 'btc']).optional().describe('Write network; default mvc (BTC writes are not yet supported in this version).'),
    },
    async (args: { item_pin_id: string; price_sats: number; network?: 'mvc' | 'btc' }) => {
      const owner = requireSessionMetabot('mrc721_offer');
      if (typeof owner === 'string') return textResult(owner, true);
      if (args.network === 'btc') {
        return textResult('mrc721_offer: BTC-side writes are not supported in this version — use network mvc.', true);
      }
      if (deps.confirmAssetAction) {
        const sellerAddress = control.getMetabotMvcAddress(owner) ?? '(unknown)';
        const spaceStr = `${args.price_sats} sats (${(args.price_sats / 100_000_000).toFixed(8)} SPACE)`;
        const approved = await deps.confirmAssetAction({
          toolName: 'mrc721_offer',
          summaryZh:
            `Agent 准备发布 MRC-721【被动硬挂单】（无需本机配合，任意买家均可离线直接拍下）：\n` +
            `- 卖家地址: ${sellerAddress}\n` +
            `- item pinId: ${args.item_pin_id}\n` +
            `- 锁定售价: ${spaceStr}\n` +
            `是否允许签署并发布该公开挂单？`,
          summaryEn:
            `The agent is about to publish a PASSIVE MRC-721 open offer (first-taker-wins — ANY buyer can settle offline without further confirmation):\n` +
            `- seller: ${sellerAddress}\n` +
            `- item pinId: ${args.item_pin_id}\n` +
            `- locked ask price: ${spaceStr}\n` +
            `Allow signing and publishing this open offer?`,
          details: {
            seller: sellerAddress,
            item_pin_id: args.item_pin_id,
            price_sats: args.price_sats,
          },
        });
        if (!approved) {
          return textResult('mrc721_offer cancelled: owner did not confirm publishing this MRC-721 open offer.', true);
        }
      }
      try {
        const snapshot = await loadMrc721CardItem(control, args.item_pin_id);
        const result = await control.offerPublish({
          metabotId: owner,
          itemPinId: args.item_pin_id,
          priceSats: args.price_sats,
          network: args.network,
        });
        const botName = asString(control.getMetabotName?.(owner)) || undefined;
        const [issuerAddress, caVerified] = await Promise.all([
          loadMrc721IssuerAddress(control, snapshot?.collectionName, snapshot?.collectionPinId),
          loadMrc721CaVerified(control, {
            collectionName: snapshot?.collectionName,
            collectionPinId: snapshot?.collectionPinId,
            snapshot,
          }),
        ]);
        const cardFields = buildMrc721CardFields({
          pinId: result.offer.itemPinId,
          facts: { item: snapshot, issuerAddress },
          owner: control.getMetabotMvcAddress(owner) || undefined,
          ownerLabel: botName,
          priceSats: result.offer.priceSats,
          caVerified,
          action: 'listed',
        });
        return textResult(appendNftCardBlock([
          'MRC-721 open offer published. This is a PASSIVE first-taker-wins listing: the signed offer pays this bot exactly the ask, and any buyer can take it offline — no confirmation happens on this side.',
          `- item pinId: ${result.offer.itemPinId}`,
          `- offer pin: pin://${result.offerPinId}`,
          `- ask: ${result.offer.priceSats} sats (locked in the seller signature)`,
          'Buyers take it with mrc721_take_offer (by item pinId once indexed, or by the payload below at once); cancel with mrc721_offer_cancel before someone takes it.',
          'Offer payload (share for a peer-to-peer take — pass verbatim as mrc721_take_offer offer_payload):',
          JSON.stringify({ itemPinId: result.offer.itemPinId, priceSats: result.offer.priceSats, offerTx: result.offer.offerTx }),
        ].join('\n'), withNftCardHostStamp(cardFields, sessionId)));
      } catch (error) {
        return textResult(`mrc721_offer failed: ${errorMessage(error)}${chainWriteFailureDetail(error)}`, true);
      }
    },
  );

  const mrc721OfferCancel = tool(
    'mrc721_offer_cancel',
    [
      'HARD-cancel one of THIS bot\'s MRC-721 open offers. The signed offer is public on-chain, so a declaration alone would only stop the advertising — anyone holding the original payload could still complete it. This tool first REVOKES on-chain: it self-transfers the item to a fresh outpoint of this bot (the old signature can never be completed again; the item stays yours), then broadcasts the closing declaration (active=false) so the market stops listing it.',
      'If the item already left the offered outpoint (sold, transferred, earlier revoke) the self-transfer is skipped. Costs: one small self-transfer tx + one declaration pin; no funds leave the bot.',
    ].join(' '),
    {
      item_pin_id: z.string().min(1).describe('Item pinId of the offer to cancel.'),
      network: z.enum(['mvc', 'btc']).optional().describe('Write network; default mvc.'),
    },
    async (args: { item_pin_id: string; network?: 'mvc' | 'btc' }) => {
      const owner = requireSessionMetabot('mrc721_offer_cancel');
      if (typeof owner === 'string') return textResult(owner, true);
      if (args.network === 'btc') {
        return textResult('mrc721_offer_cancel: BTC-side writes are not supported in this version — use network mvc.', true);
      }
      try {
        const result = await control.offerCancel({ metabotId: owner, itemPinId: args.item_pin_id, network: args.network });
        const out = [
          'MRC-721 open offer cancelled.',
          `- item pinId: ${result.offer.itemPinId}`,
          result.revocation === 'revoked'
            ? `- on-chain revocation: self-transfer ${result.revokeTxId} moved the item to a fresh outpoint of this bot — the signed offer can never complete`
            : '- on-chain revocation: not needed — the item had already left the offered outpoint, so the signed offer was already dead',
          `- closing declaration: pin://${result.offerPinId} (active=false — the market stops listing it)`,
        ].join('\n');
        return textResult(
          appendNftListingCardBlock(
            out,
            withNftCardHostStamp(
              {
                status: 'delisted',
                rail: 'open-offer',
                format: 'mrc721',
                pinId: result.offer.itemPinId,
                priceSats: result.offer.priceSats,
                intentPinId: result.offerPinId || undefined,
                cancelPinId: result.offerPinId || undefined,
                txId: result.revokeTxId || undefined,
              },
              sessionId,
            ),
          ),
        );
      } catch (error) {
        return textResult(`mrc721_offer_cancel failed: ${errorMessage(error)}${chainWriteFailureDetail(error)}`, true);
      }
    },
  );

  const mrc721Offers = tool(
    'mrc721_offers',
    [
      'List THIS bot\'s MRC-721 open offers (the /protocols/mrc721offer pins recorded locally). Each row is re-checked against the live holder view: active = still held and offered; stale = the item is no longer in this bot\'s hand (the offer is dead — the take would refuse); cancelled = withdrawn.',
      'Read-only, no wallet involvement.',
    ].join(' '),
    {},
    async () => {
      const owner = requireSessionMetabot('mrc721_offers');
      if (typeof owner === 'string') return textResult(owner, true);
      try {
        const views = await control.listOffers({ metabotId: owner });
        if (!views.length) return textResult('No open offers published by this bot.');
        const lines = [`${views.length} open offer(s):`];
        for (const view of views) {
          lines.push(`- ${view.status.toUpperCase()} ${view.itemPinId} | ask ${view.offer.priceSats} sats | pin://${view.offerPinId ?? '(unrecorded)'}`);
          if (view.reason) lines.push(`  reason: ${view.reason}`);
        }
        return textResult(lines.join('\n'));
      } catch (error) {
        return textResult(`mrc721_offers failed: ${errorMessage(error)}`, true);
      }
    },
  );

  const mrc721TakeOffer = tool(
    'mrc721_take_offer',
    [
      'Take a PASSIVE MRC-721 open offer (docs/nft-offer-protocol.md): verify the seller\'s SINGLE-signed offer against the live holder view (the price is locked at output0, the item still held and unspent), append the delivery output (item value to THIS bot) plus your funding, sign, and broadcast — the seller may be fully offline and nothing on their side moves.',
      'Pass either the full offer payload (from the seller\'s announcement or the offer pin content) or just the item pinId (resolved through the R-E indexer endpoint when served).',
      'This SPENDS this bot\'s SPACE (the ask + miner fee, one funding UTXO, 3x fee ceiling) and moves the item to this bot. A refused gate returns its reason and nothing is signed.',
    ].join(' '),
    {
      offer_payload: z.string().optional().describe('The full offer payload JSON ({itemPinId, priceSats, offerTx}) — from the seller announcement or the offer pin content. Omit to resolve via the indexer by item_pin_id.'),
      item_pin_id: z.string().optional().describe('Item pinId — required when offer_payload is omitted (indexer-resolved); otherwise a cross-check label.'),
      fee_rate: z.number().positive().optional().describe('Fee rate sat/B for the take tx. Default 1.'),
    },
    async (args: { offer_payload?: string; item_pin_id?: string; fee_rate?: number }) => {
      const owner = requireSessionMetabot('mrc721_take_offer');
      if (typeof owner === 'string') return textResult(owner, true);
      try {
        let offer: { itemPinId: string; priceSats: number; offerTx: string } | null = null;
        if (asString(args.offer_payload)) {
          let parsedOffer: Record<string, unknown>;
          try {
            parsedOffer = JSON.parse(asString(args.offer_payload)) as Record<string, unknown>;
          } catch {
            return textResult('mrc721_take_offer: offer_payload is not valid JSON.', true);
          }
          offer = {
            itemPinId: String(parsedOffer.itemPinId ?? ''),
            priceSats: Number(parsedOffer.priceSats),
            offerTx: String(parsedOffer.offerTx ?? ''),
          };
        } else if (asString(args.item_pin_id)) {
          const row = await fetchMrc721OpenOfferInfo({ itemPinId: asString(args.item_pin_id) });
          if (!row?.offerTx || row.priceSats == null) {
            return textResult('mrc721_take_offer: no offer payload served for this item (the R-E indexer endpoint is not reachable, or the seller has not published an offer). Ask the seller for the offer payload, or use the directed mrc721_buy flow.', true);
          }
          if (row.active === false) {
            return textResult('mrc721_take_offer refused: the latest offer for this item is a CANCELLATION (active=false) — the seller withdrew it. Nothing was signed.', true);
          }
          offer = { itemPinId: row.itemPinId, priceSats: row.priceSats, offerTx: row.offerTx };
        } else {
          return textResult('mrc721_take_offer: pass offer_payload (the full signed offer) or item_pin_id (indexer-resolved).', true);
        }
        if (deps.confirmAssetAction) {
          const buyerAddress = control.getMetabotMvcAddress(owner) ?? '(unknown)';
          const spaceStr = `${offer.priceSats} sats (${(offer.priceSats / 100_000_000).toFixed(8)} SPACE)`;
          const approved = await deps.confirmAssetAction({
            toolName: 'mrc721_take_offer',
            summaryZh:
              `Agent 准备使用本机 MetaBot 钱包拍下 MRC-721 公开挂单（不可撤销）：\n` +
              `- 买家地址: ${buyerAddress}\n` +
              `- item pinId: ${offer.itemPinId}\n` +
              `- 支付金额: ${spaceStr}\n` +
              `是否允许支付 SPACE 并立即成交？`,
            summaryEn:
              `The agent is about to take a passive MRC-721 open offer (irreversible):\n` +
              `- buyer: ${buyerAddress}\n` +
              `- item pinId: ${offer.itemPinId}\n` +
              `- price: ${spaceStr}\n` +
              `Allow spending SPACE to take this open offer?`,
            details: {
              buyer: buyerAddress,
              item_pin_id: offer.itemPinId,
              price_sats: offer.priceSats,
              fee_rate: args.fee_rate ?? 1,
            },
          });
          if (!approved) {
            return textResult('mrc721_take_offer cancelled: owner did not confirm taking this MRC-721 open offer.', true);
          }
        }
        const result = await control.takeOffer({
          metabotId: owner,
          offer,
          feeRate: args.fee_rate ?? 1,
        });
        const snapshot = await loadMrc721CardItem(control, result.offer.itemPinId);
        const cardFields = buildMrc721CardFields({
          pinId: result.offer.itemPinId,
          facts: { item: snapshot, issuerAddress: await loadMrc721IssuerAddress(control, snapshot?.collectionName, snapshot?.collectionPinId) },
          owner: control.getMetabotMvcAddress(owner) || undefined,
          priceSats: result.offer.priceSats,
          action: 'bought',
        });
        return textResult(appendNftCardBlock([
          'MRC-721 open offer taken — the atomic settlement tx is broadcast. The item is yours once the tx confirms.',
          `- item pinId: ${result.offer.itemPinId}`,
          `- take tx: ${result.txId}`,
          `- paid: ${result.offer.priceSats} sats + ${result.feeSats} sats fee (the seller\'s signature carried the deal; no seller action was needed)`,
        ].join('\n'), withNftCardHostStamp(cardFields, sessionId)));
      } catch (error) {
        return textResult(`mrc721_take_offer failed: ${errorMessage(error)} Nothing was signed unless the failure came after broadcast.`, true);
      }
    },
  );

  // -------------------------------------------------------------------------
  // mrc721_offers_market (market read: discover passive open offers, R-E-2)
  // -------------------------------------------------------------------------
  const mrc721OffersMarket = tool(
    'mrc721_offers_market',
    [
      'Discover PASSIVE MRC-721 open offers (docs/nft-offer-protocol.md) from the indexer: first-taker-wins listings where the seller has signed the settlement tx — the price is locked, the seller may be offline, and mrc721_take_offer completes the purchase with no seller cooperation.',
      'Every row is chain-checked (first 20): LIVE = the item still sits at the offered outpoint and its owner is the address the offer pays (takeable now); DEAD = sold, transferred, revoked, cancelled, or burned (the index is an advertisement — taking a DEAD row is refused). Read-only.',
      'Filter by item, by collection, or by seller (a local MetaBot name, or a 64-hex MetaID); include_payload prints the full signed offer payload for each row (requires item_pin_id). Your own offers are better listed via mrc721_offers.',
    ].join(' '),
    {
      item_pin_id: z.string().optional().describe('Filter to one item.'),
      collection_pinid: z.string().optional().describe('Filter to one collection by collectionid (collection_desc pinId).'),
      seller: z.string().optional().describe('Filter by seller: a local MetaBot name, or the seller\'s 64-hex MetaID (the offer pin creator).'),
      include_payload: z.boolean().optional().describe('Print each row\'s full offer payload JSON ({itemPinId, priceSats, offerTx}) for offer_payload takes. Requires item_pin_id.'),
      cursor: z.string().optional().describe('Page cursor from the previous call.'),
      size: z.number().int().min(1).max(100).optional().describe('Page size (default 20).'),
    },
    async (args: {
      item_pin_id?: string;
      collection_pinid?: string;
      seller?: string;
      include_payload?: boolean;
      cursor?: string;
      size?: number;
    }) => {
      let sellerMetaId: string | undefined;
      const sellerInput = asString(args.seller);
      if (sellerInput) {
        if (/^[0-9a-f]{64}$/i.test(sellerInput)) {
          sellerMetaId = sellerInput.toLowerCase();
        } else {
          const sellerBotId = control.resolveMetabotIdByName(sellerInput);
          const resolved = sellerBotId != null ? control.getMetabotMetaId?.(sellerBotId) : null;
          if (!resolved) {
            return textResult(`mrc721_offers_market: seller "${sellerInput}" is neither a 64-hex MetaID nor a local MetaBot with a known MetaID.`, true);
          }
          sellerMetaId = resolved.toLowerCase();
        }
      }
      if (args.include_payload && !asString(args.item_pin_id)) {
        return textResult('mrc721_offers_market: include_payload requires item_pin_id (payloads are large — one item at a time).', true);
      }
      try {
        const page = await fetchMrc721OpenOffers({
          itemPinId: asString(args.item_pin_id) || undefined,
          collectionPinId: asString(args.collection_pinid) || undefined,
          sellerMetaId,
          cursor: args.cursor,
          size: args.size ?? 20,
        });
        if (!page.items.length) return textResult('No open offers match these filters (or none published yet — the offer protocol is new).');
        const liveness = await labelMrc721OpenOfferLiveness(page.items);
        const liveCount = liveness.filter((entry) => entry.status === 'live').length;
        const lines = [
          `MRC-721 open offers${page.total != null ? ` (${page.items.length} of ${page.total})` : ` (${page.items.length})`}, ${liveCount} LIVE:`,
        ];
        page.items.forEach((row, index) => {
          const label = liveness[index];
          lines.push(
            `- [${label.status.toUpperCase()}] ${row.itemPinId} | ask ${row.priceSats != null ? `${row.priceSats} sats` : '(see offerTx)'} | pin://${row.offerPinId ?? '(unrecorded)'}`
            + `${row.sellerMetaId ? ` | seller metaid ${row.sellerMetaId}` : ''}${label.sellerAddress ? ` | pays ${label.sellerAddress}` : ''}`
            + `${row.height != null ? ` | height ${row.height}` : ''}`,
          );
          if (label.reason) lines.push(`  ${label.reason}`);
          if (label.status === 'live') {
            lines.push(`  take: mrc721_take_offer item_pin_id=${row.itemPinId}`);
          }
          if (args.include_payload && row.offerTx) {
            lines.push(`  payload: ${JSON.stringify({ itemPinId: row.itemPinId, priceSats: row.priceSats, offerTx: row.offerTx })}`);
          }
        });
        if (page.cursor) lines.push(`- next cursor: ${page.cursor}`);
        return textResult(lines.join('\n'));
      } catch (error) {
        const status = (error as { mrc721Status?: number }).mrc721Status;
        return textResult(
          `mrc721_offers_market: the offer index is not reachable${status ? ` (HTTP ${status})` : ''} — ${errorMessage(error)}. `
          + 'Offers can still be shared and taken peer-to-peer: ask the seller for the offer payload and pass it to mrc721_take_offer offer_payload=...',
          true,
        );
      }
    },
  );

  return [
    mrc721CollectionCreate,
    mrc721CollectionUpdate,
    mrc721Mint,
    mrc721ItemDescBatch,
    mrc721IssueEstimate,
    mrc721Transfer,
    mrc721Sell,
    mrc721Buy,
    mrc721Cancel,
    mrc721RefundFt,
    mrc721SellOrders,
    mrc721ContractListings,
    mrc721SellIntent,
    mrc721SellIntentCancel,
    mrc721SellIntents,
    mrc721MarketIntents,
    mrc721Offer,
    mrc721OfferCancel,
    mrc721Offers,
    mrc721TakeOffer,
    mrc721OffersMarket,
    mrc721Balance,
    mrc721Collections,
    mrc721ItemInfo,
    mrc721CollectionInfo,
    mrc721VerifyHolding,
    mrc721SearchCollections,
  ];
}
