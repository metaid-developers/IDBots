import { z } from 'zod';
import type {
  ExternalTransferInfo,
  WalletMvcTransferParams,
  WalletTransferResult,
} from '../services/walletTransferService';
import type {
  WalletTokenSendParams,
  WalletTokenSendResult,
} from '../services/walletTokenSendService';
import type {
  WalletTxChain,
  WalletTxStatus,
  WalletTxVerifyInput,
  WalletTxVerifyResult,
} from '../services/walletTxStatusService';
import type {
  MetabotWalletBalanceEntry,
  WalletBalanceQueryResult,
  WalletBalanceSnapshot,
  WalletQueryChain,
  WalletQueryOptions,
} from '../services/walletQueryService';
import type { MvcNftBalance, MvcNftChainListing, MvcNftSellOrders, MvcNftSellOrder } from '../services/mvcNftService';
import type { Mrc20Asset } from '../services/mrc20Service';
import type {
  ExecuteMvcFtIssueInput,
  ExecuteMvcFtIssueOutcome,
  ExecuteMvcFtMintInput,
  ExecuteMvcFtMintOutcome,
  MvcFtIssuanceRecord,
  MvcFtIssueConfirmationInfo,
} from '../services/mvcFtIssueService';
import {
  appendNftCardBlock,
  appendNftMyListingsCardBlock,
  appendNftPortfolioCardBlock,
  findNftCardDetail,
  type NftCardEmitFields,
} from './nftCardMarkdown';
import { withNftCardHostStamp } from './tradeActivityStamp';
import Decimal from 'decimal.js';
import { assertMvcFtV3CodeHash, isMvcFtV3CodeHash, isOfficialMvcFtV3Token } from './mvcFtV3';
import {
  convertGlobalMetaIdToAddresses,
  convertToGlobalMetaId,
  extractGlobalMetaIdCandidate,
} from '../services/globalMetaid';
import {
  buildFtOrderBookCardSnapshot,
  buildFtQuoteCardSnapshot,
  buildTokenCardSnapshot,
  fetchLiveFtSellerOrders,
  fetchVerifiedMrc20IdSet,
  formatTokenAmountDisplay,
  type BuildFtOrderBookCardInput,
  type BuildFtOrderBookCardResult,
  type BuildFtQuoteCardInput,
  type BuildFtQuoteCardResult,
  type BuildTokenCardInput,
  type BuildTokenCardResult,
  type FetchLiveFtSellerOrdersInput,
  type TokenCardMetabotSummary,
} from '../services/tokenCardService';
import type { FtActiveOrderRecord, RegisterFtActiveOrderInput } from '../services/ftOrderStore';
import {
  FT_ACTION_CARD_FENCE_TAG,
  FT_FILL_CARD_FENCE_TAG,
  FT_MY_ORDERS_CARD_FENCE_TAG,
  FT_ORDER_CARD_FENCE_TAG,
  FT_PORTFOLIO_CARD_FENCE_TAG,
  formatFtActionCardFence,
  formatFtFillCardFence,
  formatFtMyOrdersCardFence,
  formatFtOrderCardFence,
  formatFtPortfolioCardFence,
  type FtCardRail,
  type FtMyOrderItem,
  type FtPortfolioHolding,
} from '../../renderer/components/chat/ftCardSyntax';

/**
 * Host control surface for the wallet tools, wired in main.ts: UTXO-sum
 * balance snapshots (R1) and two-channel MVC transfers with the audit ledger
 * (R2). `transfer` accepts a session-scoped owner-confirmation callback so
 * the channel-B gate renders the host's approval dialog.
 */
export type WalletToolsControl = {
  getBalances(input: { metabotIds?: number[]; chains?: WalletQueryChain[]; options?: WalletQueryOptions }): Promise<WalletBalanceQueryResult>;
  getBalanceForAddress(chain: WalletQueryChain, address: string, options?: WalletQueryOptions): Promise<WalletBalanceSnapshot>;
  resolveMetabotIdByName(name: string): number | null;
  getMetabotMvcAddress(metabotId: number): string | null;
  transfer(
    params: WalletMvcTransferParams,
    host?: { confirmExternal?: (info: ExternalTransferInfo) => Promise<boolean> },
  ): Promise<WalletTransferResult>;
  sendToken(
    params: WalletTokenSendParams,
    host?: { confirmExternal?: (info: ExternalTransferInfo) => Promise<boolean> },
  ): Promise<WalletTokenSendResult>;
  getTxStatus(input: { chain: WalletTxChain; txid: string; receiver?: string }): Promise<WalletTxStatus>;
  verifyTx(input: WalletTxVerifyInput): Promise<WalletTxVerifyResult>;
  listTransfers(limit?: number, metabotId?: number): unknown[];
  listMvcNfts(input: {
    metabotIds?: number[];
    address?: string;
  }): Promise<Array<{
    metabotId: number | null;
    address: string;
    balance?: MvcNftBalance;
    error?: string;
  }>>;
  listMrc20s(input: {
    metabotIds?: number[];
    address?: string;
  }): Promise<Array<{
    metabotId: number | null;
    address: string;
    assets?: Mrc20Asset[];
    error?: string;
  }>>;
  transferNft(params: {
    metabotId: number;
    genesis: string;
    codehash: string;
    tokenIndex: string;
    toAddress: string;
  }): Promise<{ txId: string }>;
  sellNft(params: {
    metabotId: number;
    genesis: string;
    codehash: string;
    tokenIndex: string;
    priceSats: number;
  }): Promise<MvcNftTradeToolResult>;
  cancelNftSell(params: {
    metabotId: number;
    genesis: string;
    codehash: string;
    tokenIndex: string;
    /** Listing contract UTXO; omitted = the worker resolves the live listing on chain. */
    listing?: { txId: string; outputIndex: number };
    /** Cross-checked against the on-chain listing script before signing. */
    expectedPriceSats?: number;
    expectedSellerAddress?: string;
  }): Promise<MvcNftTradeToolResult>;
  buyNft(params: {
    metabotId: number;
    genesis: string;
    codehash: string;
    tokenIndex: string;
    listing?: { txId: string; outputIndex: number };
    expectedPriceSats?: number;
    expectedSellerAddress?: string;
    /** Buyer ceiling for ask + baked-in platform fee. */
    maxTotalSpendSats?: number;
  }): Promise<MvcNftTradeToolResult>;
  /** Live listing of one token read from the listing contract script (null when unlisted). */
  getMvcNftChainListing?(codehash: string, genesis: string, tokenIndex: string): Promise<MvcNftChainListing | null>;
  listMvcNftSellOrders(input: {
    metabotIds?: number[];
    address?: string;
  }): Promise<Array<{
    metabotId: number | null;
    address: string;
    orders?: MvcNftSellOrders;
    error?: string;
  }>>;
  // ----- FT TokenSell (transfer / LIST / take / cancel=self-take; mirrors the NFT block) -----
  listMvcFtTokens(input: {
    metabotIds?: number[];
    address?: string;
  }): Promise<Array<{
    metabotId: number | null;
    address: string;
    balance?: import('../services/mvcTokenSellService').MvcFtTokenBalance;
    error?: string;
  }>>;
  transferToken(params: {
    metabotId: number;
    genesis: string;
    codehash: string;
    tokenTxid?: string;
    tokenVout?: number;
    receiverAddress: string;
  }): Promise<{ txId: string; fundingTxIds: string[] }>;
  verifyMvcTokenSellListing(listing: import('../services/walletRawTxService').MvcTokenSellListingRef): Promise<import('../services/mvcTokenSellService').MvcTokenSellOrderVerify>;
  sellToken(params: {
    metabotId: number;
    genesis: string;
    codehash: string;
    tokenTxid?: string;
    tokenVout?: number;
    tokenTxHex?: string;
    tokenAmount?: string;
    priceSats: number;
    seedSats?: number;
  }): Promise<{ txId: string; fundingTxIds: string[]; listing?: import('../services/walletRawTxService').MvcTokenSellListing }>;
  splitMvcFtForSell?(params: {
    metabotId: number;
    codehash: string;
    genesis: string;
    amountBase: string;
  }): Promise<{ txId: string; outputIndex: number; amountBase: string; rawTx?: string }>;
  takeToken(params: {
    metabotId: number;
    listing: import('../services/walletRawTxService').MvcTokenSellListingRef;
    receiverAddress: string;
  }): Promise<{ txId: string; fundingTxIds: string[] }>;
  cancelTokenSell(params: {
    metabotId: number;
    listing: import('../services/walletRawTxService').MvcTokenSellListingRef;
  }): Promise<{ txId: string; fundingTxIds: string[] }>;
  // ----- MVC MetaContract FT (MCP02 v2) Issuance & Mint -----
  issueToken?(
    params: ExecuteMvcFtIssueInput,
    host?: { confirmIssue?: (info: MvcFtIssueConfirmationInfo) => Promise<boolean> },
  ): Promise<ExecuteMvcFtIssueOutcome>;
  mintToken?(
    params: ExecuteMvcFtMintInput,
    host?: { confirmIssue?: (info: MvcFtIssueConfirmationInfo) => Promise<boolean> },
  ): Promise<ExecuteMvcFtMintOutcome>;
  listIssuedTokens?(filter?: {
    metabotId?: number;
    assetKey?: string;
    sensibleId?: string;
    symbol?: string;
    limit?: number;
  }): MvcFtIssuanceRecord[];
  getMetabotSummary?(metabotId: number): TokenCardMetabotSummary | null;
  getTokenCard?(input: BuildTokenCardInput): Promise<BuildTokenCardResult>;
  getTokenOrders?(input: BuildFtOrderBookCardInput): Promise<BuildFtOrderBookCardResult>;
  getTokenQuote?(input: BuildFtQuoteCardInput): Promise<BuildFtQuoteCardResult>;
  listActiveFtOrders?(filter?: { metabotId?: number }): FtActiveOrderRecord[];
  registerActiveFtOrder?(input: RegisterFtActiveOrderInput): FtActiveOrderRecord;
  cancelActiveFtOrderByOutpoint?(metabotId: number, outpoint: string): number;
  fetchLiveSellerFtOrders?(
    input: FetchLiveFtSellerOrdersInput,
  ): Promise<{ items: FtMyOrderItem[]; mvcSatsTotal: number; meTotal: number; btcSatsTotal: number }>;
  resolveLocalMetabotByGlobalMetaId?(
    globalMetaId: string,
  ): { id: number; name: string; mvcAddress?: string; btcAddress?: string; dogeAddress?: string } | null;
};

/** Minimal shape of the claude-agent-sdk tool() helper we depend on. */
type SdkToolFactory = (
  name: string,
  description: string,
  schema: Record<string, unknown>,
  handler: (args: any) => Promise<unknown>
) => unknown;

function textResult(text: string, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

const SATOSHI_PER_UNIT = 100_000_000;

function appendFtSuiteFence(summaryText: string, fence: string, fenceTag: string): string {
  return `${summaryText}\n\nInclude the following \`\`\`${fenceTag} block verbatim in your reply:\n\n${fence}`;
}

function formatBaseUnitToDisplay(
  baseUnits: string | undefined,
  decimals = 0,
  alreadyDisplay = false,
): string {
  const raw = String(baseUnits ?? '').trim();
  if (!raw) return '0';
  if (alreadyDisplay || raw.includes('.')) {
    return formatTokenAmountDisplay(raw, Math.min(8, Math.max(4, decimals)));
  }
  if (!/^\d+$/.test(raw)) return raw;
  if (!decimals || decimals <= 0) return formatTokenAmountDisplay(raw, 4);
  const padded = raw.padStart(decimals + 1, '0');
  const intPart = padded.slice(0, padded.length - decimals);
  const fracPart = padded.slice(padded.length - decimals).replace(/0+$/, '');
  const decimalStr = fracPart ? `${intPart}.${fracPart}` : intPart;
  return formatTokenAmountDisplay(decimalStr, Math.min(8, decimals));
}

function parseDisplayAmountToBaseUnits(displayAmount: string, decimals: number): bigint | null {
  const clean = String(displayAmount ?? '').trim();
  if (!clean) return null;
  try {
    const dec = new Decimal(clean);
    if (!dec.isFinite() || dec.lte(0)) return null;
    const scaled = dec.mul(new Decimal(10).pow(decimals));
    if (!scaled.isInteger()) return null;
    const str = scaled.toFixed(0);
    return /^\d+$/.test(str) ? BigInt(str) : null;
  } catch {
    return null;
  }
}

async function resolveMvcFtMetaFromWallet(
  control: WalletToolsControl,
  metabotId: number,
  genesis: string,
  codehash?: string,
): Promise<{
  symbol: string;
  decimals: number;
  canonicalGenesis: string;
  balanceDisplay?: string;
  totalBalanceBase?: bigint;
  utxoCount?: number;
}> {
  const targetGen = genesis.toLowerCase();
  const targetCode = codehash?.toLowerCase();
  let canonicalGenesis = targetGen;
  let issuedSymbol: string | undefined;
  let issuedDecimals: number | undefined;

  try {
    if (control.listIssuedTokens) {
      const rawIssued = await Promise.resolve(control.listIssuedTokens({ limit: 100 }));
      const issued = Array.isArray(rawIssued) ? rawIssued : [];
      const foundIssued = issued.find((r) => {
        const g = r.genesis.toLowerCase();
        const txId = r.genesisTxId.toLowerCase();
        const sid = r.sensibleId.toLowerCase();
        const matchesGen =
          g === targetGen ||
          ((targetGen.length === 64 || targetGen.length === 72) &&
            (txId === targetGen || sid === targetGen || sid.startsWith(targetGen)));
        return matchesGen && (!targetCode || r.codehash.toLowerCase() === targetCode);
      });
      if (foundIssued) {
        canonicalGenesis = foundIssued.genesis.toLowerCase();
        issuedSymbol = foundIssued.tokenSymbol || undefined;
        issuedDecimals = foundIssued.decimals ?? 8;
      }
    }
  } catch {
    // Best-effort local issuance metadata enrichment
  }

  try {
    if (typeof control.listMvcFtTokens === 'function') {
      const entries = await control.listMvcFtTokens({ metabotIds: [metabotId] });
      const tokens = entries[0]?.balance?.tokens ?? [];
      const match = tokens.find((t) => {
        const g = String(t.genesis || '').toLowerCase();
        return (
          isMvcFtV3CodeHash(t.codeHash) &&
          (g === canonicalGenesis || g === targetGen) &&
          (!targetCode || !t.codeHash || String(t.codeHash).toLowerCase() === targetCode)
        );
      });
      if (match) {
        const decimals = match.decimal ?? issuedDecimals ?? 0;
        const rawBal = String(match.balance || '0').trim();
        const alreadyDisplay =
          rawBal.includes('.') ||
          match.confirmed !== undefined ||
          match.unconfirmed !== undefined;
        const totalBalanceBase = alreadyDisplay
          ? parseDisplayAmountToBaseUnits(rawBal, decimals) ?? (rawBal === '0' || /^0(?:\.0+)?$/.test(rawBal) ? 0n : undefined)
          : /^\d+$/.test(rawBal)
            ? BigInt(rawBal)
            : undefined;
        return {
          symbol: match.symbol || issuedSymbol || 'FT',
          decimals,
          canonicalGenesis: String(match.genesis || canonicalGenesis).toLowerCase(),
          balanceDisplay: formatBaseUnitToDisplay(match.balance, decimals, alreadyDisplay),
          ...(totalBalanceBase !== undefined ? { totalBalanceBase } : {}),
          ...(match.count !== undefined ? { utxoCount: match.count } : {}),
        };
      }
    }
  } catch {
    // Non-fatal enrichment
  }
  return {
    symbol: issuedSymbol || 'FT',
    decimals: issuedDecimals ?? 0,
    canonicalGenesis,
  };
}

function formatSnapshot(snapshot: WalletBalanceSnapshot): string {
  const total = (snapshot.total_sats / SATOSHI_PER_UNIT).toFixed(8);
  const lines = [
    `- ${snapshot.chain}: balance ${snapshot.total_sats} sats (${total} ${snapshot.unit}), ${snapshot.utxo_count} UTXOs ` +
      `[spendable = confirmed ${snapshot.confirmed_sats} + unconfirmed ${snapshot.unconfirmed_sats}]`,
  ];
  if (snapshot.chain === 'btc' && (snapshot.carrier_locked_sats ?? 0) > 0) {
    // Keep the agent's spendable math honest: sub-1000-sat UTXOs are
    // inscription carriers (btcSpendPolicy) and the send side refuses them.
    lines.push(
      `- carrier-locked: ${snapshot.carrier_locked_sats} sats in sub-1000-sat UTXOs ` +
        `(MRC20/inscription carriers — NOT plain-spendable; plain-spendable = ${snapshot.total_sats - (snapshot.carrier_locked_sats ?? 0)} sats)`,
    );
  }
  if (snapshot.address_forms && snapshot.address_forms.length > 1) {
    // BUG-1 same-key form merge: the headline sums both BTC forms of the
    // identity key; show where the sats actually sit so the agent can see
    // (and plan around) funds parked on the SegWit form.
    for (const form of snapshot.address_forms) {
      if (form.error) {
        lines.push(`- address form ${form.address}: read failed (${form.error}) — leg NOT counted in the headline`);
      } else {
        lines.push(
          `- address form ${form.address}: ${form.total_sats} sats, ${form.utxo_count} UTXOs ` +
            `[confirmed ${form.confirmed_sats} + unconfirmed ${form.unconfirmed_sats}]`,
        );
      }
    }
  }
  const truth = snapshot.mvc_truth;
  if (truth) {
    if (truth.verdict === 'ok') {
      if (truth.history_complete === true && truth.history_total_sats != null) {
        // The history walk reads the SAME index rows the headline aggregates,
        // so an agreeing sum is a consistency check, never a verification.
        lines.push(
          `- history cross-check: transaction history sum agrees (${truth.history_total_sats} sats over ${truth.history_tx_count} txs) ` +
            '— same index source, NOT an independent verification',
        );
      }
      // Keep the agent's spendable math honest on MVC too: the balance
      // headline includes list-filtered sub-600-sat dust (sponsored-pin
      // carriers accumulate by the thousands), which the spend path refuses.
      if ((truth.dust_locked_sats_estimate ?? 0) > 0 && truth.dust_missing_utxos != null) {
        lines.push(
          `- dust-locked: ~${truth.dust_locked_sats_estimate} sats in ~${truth.dust_missing_utxos} list-filtered sub-600-sat UTXOs ` +
            `(pin carriers/dust — NOT plain-spendable; plain-spendable ≈ ${snapshot.total_sats - (truth.dust_locked_sats_estimate ?? 0)} sats)`,
        );
      }
    } else {
      // Degraded read: surface the verdict, the numbers behind it, and the
      // fixed rule — the agent must never report a broken read as fact.
      lines.push(`- verdict: DEGRADED — ${truth.reason || 'read path unreliable'}`);
      lines.push(
        `- cross-check: indexer view ${truth.index_total_sats} sats / UTXO list sum ${truth.utxo_listed_sum_sats} sats (${truth.utxo_listed_count} listed` +
          `${truth.index_utxo_count != null ? ` of ${truth.index_utxo_count} counted` : ''})` +
          `${truth.history_total_sats != null ? ` / history sum ${truth.history_total_sats} sats (${truth.history_complete === false ? 'partial walk' : 'complete walk'} over ${truth.history_tx_count} txs)` : ''}`,
      );
      lines.push(`- rule: ${truth.guidance}`);
    }
  }
  return lines.join('\n');
}

function formatBalanceEntry(entry: MetabotWalletBalanceEntry): string {
  const lines: string[] = [`# ${entry.name} (metabot_id ${entry.metabot_id})`];
  for (const chain of ['mvc', 'btc', 'doge'] as WalletQueryChain[]) {
    const snapshot = entry.balances[chain];
    if (snapshot) lines.push(formatSnapshot(snapshot));
    const error = entry.errors[chain];
    if (error) lines.push(`- ${chain}: lookup failed: ${error}`);
  }
  return lines.join('\n');
}

function looksLikeMvcAddress(value: string): boolean {
  // Exclude GlobalMetaIDs (`idq1...` / `idz1...` / `idp1...` / `idr1...` / `idt1...`) and URIs.
  if (/^id[qpzrt]1/i.test(value) || /^metaid:/i.test(value)) return false;
  // MVC/SPACE livenet addresses are base58 (start with 1, 20+ chars).
  return /^[1-9A-HJ-NP-Za-km-z]{20,}$/.test(value);
}

function resolveMvcTargetAddress(
  control: WalletToolsControl,
  rawTarget: string,
  toolName: string,
):
  | { ok: true; address: string; toMetabotId: number | null; toName?: string; globalMetaId?: string }
  | { ok: false; error: string } {
  const trimmed = asString(rawTarget);
  if (!trimmed) {
    return {
      ok: false,
      error: `${toolName} requires a target (local metabot_id, local bot name, GlobalMetaID idq1..., or MVC address).`,
    };
  }

  // 1. Numeric local metabot_id
  if (/^\d+$/.test(trimmed)) {
    const id = Number(trimmed);
    const address = control.getMetabotMvcAddress(id);
    if (!address) {
      return { ok: false, error: `${toolName}: local MetaBot not found: ${trimmed}` };
    }
    return { ok: true, address, toMetabotId: id };
  }

  // 2. GlobalMetaID (`idq1...`, `idz1...`, `metaid://idq1...`, etc.)
  if (extractGlobalMetaIdCandidate(trimmed)) {
    const decoded = convertGlobalMetaIdToAddresses(trimmed);
    if (!decoded) {
      return { ok: false, error: `${toolName}: invalid GlobalMetaID "${trimmed}".` };
    }
    const localHit = control.resolveLocalMetabotByGlobalMetaId?.(decoded.globalMetaId) ?? null;
    if (localHit?.mvcAddress) {
      return {
        ok: true,
        address: localHit.mvcAddress,
        toMetabotId: localHit.id,
        toName: localHit.name,
        globalMetaId: decoded.globalMetaId,
      };
    }
    if (!decoded.mvcAddress) {
      return {
        ok: false,
        error:
          `${toolName}: GlobalMetaID "${decoded.globalMetaId}" encodes a ${decoded.addressType.toUpperCase()} payload ` +
          `${decoded.btcAddress ? `(${decoded.btcAddress}) ` : ''}and cannot be offline-converted to a 20-byte MVC P2PKH address. ` +
          `Use metaid_profile to check whether this user registered a separate MVC address.`,
      };
    }
    return {
      ok: true,
      address: decoded.mvcAddress,
      toMetabotId: null,
      globalMetaId: decoded.globalMetaId,
    };
  }

  // 3. Raw MVC address
  if (looksLikeMvcAddress(trimmed)) {
    return { ok: true, address: trimmed, toMetabotId: null };
  }

  // 4. Local MetaBot display name
  const id = control.resolveMetabotIdByName(trimmed);
  if (id == null) {
    return {
      ok: false,
      error: `${toolName}: "${trimmed}" is neither a local MetaBot name, a GlobalMetaID (idq1...), nor an MVC address.`,
    };
  }
  const address = control.getMetabotMvcAddress(id) ?? '';
  if (!address) {
    return { ok: false, error: `${toolName}: MetaBot ${trimmed} has no mvc address.` };
  }
  return { ok: true, address, toMetabotId: id, toName: trimmed };
}

function formatTransferSuccess(result: WalletTransferResult & { success: true }): string {
  const lines: string[] = ['Transfer broadcast on-chain.'];
  lines.push(`- txid: ${result.txid}`);
  lines.push(`- fee (estimated): ${result.fee_sats} sats`);
  lines.push(`- channel: ${result.channel}${result.channel === 'local' ? ' (local roster, no confirmation required)' : ' (external, owner-confirmed)'}`);
  if (result.to_metabot_id != null) lines.push(`- to metabot_id: ${result.to_metabot_id}`);
  lines.push(`- audit record id: ${result.audit_id}`);
  return lines.join('\n');
}

function formatTransferFailure(result: WalletTransferResult & { success: false }): string {
  const lines = [`Transfer failed (${result.error_code}): ${result.error}`];
  if (result.have_sats != null) lines.push(`- have: ${result.have_sats} sats (${(result.have_sats / SATOSHI_PER_UNIT).toFixed(8)} SPACE)`);
  if (result.need_sats != null) lines.push(`- need: ${result.need_sats} sats (${(result.need_sats / SATOSHI_PER_UNIT).toFixed(8)} SPACE, amount + estimated fee)`);
  return lines.join('\n');
}

function formatTokenSendSuccess(result: WalletTokenSendResult & { success: true }): string {
  const lines: string[] = ['Token transfer broadcast on-chain.'];
  lines.push(`- token: ${result.token_symbol} (genesis ${result.token_genesis})`);
  lines.push(`- amount: ${result.amount} ${result.token_symbol}`);
  lines.push(`- txid: ${result.txid}`);
  lines.push(`- channel: ${result.channel}${result.channel === 'local' ? ' (local roster, no confirmation required)' : ' (external, owner-confirmed)'}`);
  if (result.to_metabot_id != null) lines.push(`- to metabot_id: ${result.to_metabot_id}`);
  lines.push(`- audit record id: ${result.audit_id}`);
  return lines.join('\n');
}

function formatTokenSendFailure(result: WalletTokenSendResult & { success: false }): string {
  const lines = [`Token send failed (${result.error_code}): ${result.error}`];
  const symbol = result.token_symbol ? ` ${result.token_symbol}` : '';
  if (result.have != null) lines.push(`- have: ${result.have}${symbol} (display units)`);
  if (result.need != null) lines.push(`- need: ${result.need}${symbol} (display units)`);
  return lines.join('\n');
}

function formatTxStatus(status: WalletTxStatus): string {
  if (!status.found) {
    const lines = [`Tx NOT FOUND on ${status.chain} (raw tx / indexer returned nothing).`];
    if (status.note) lines.push(`- note: ${status.note}`);
    lines.push(`- explorer: ${status.explorerUrl}`);
    return lines.join('\n');
  }
  const lines = [`Tx status (${status.chain}): FOUND.`];
  const detailParts: string[] = [];
  if (status.blockHeight) detailParts.push(`block ${status.blockHeight}`);
  if (status.confirmations != null) detailParts.push(`${status.confirmations} confirmations`);
  const detailSuffix = detailParts.length > 0 ? ` (${detailParts.join(', ')})` : '';
  const confirmedText = status.confirmed === true
    ? `yes${detailSuffix}`
    : status.confirmed === false
      ? 'not confirmed yet'
      : 'unknown';
  lines.push(`- confirmed: ${confirmedText}`);
  if (status.evidence === 'receiver-utxo-list') {
    lines.push('- evidence: receiver UTXO set (a spent-onward output drops out, so "not confirmed" may also mean already spent)');
  }
  if (status.blockTimeIso) lines.push(`- block time: ${status.blockTimeIso}`);
  if (status.feeSats != null) lines.push(`- fee: ${status.feeSats} sats`);
  for (const out of status.outputs.slice(0, 10)) {
    lines.push(
      `- output #${out.index}: ${out.address ?? '(non-standard script)'} ${out.sats != null ? `${out.sats} sats` : ''}`.trimEnd(),
    );
  }
  if (status.outputs.length > 10) lines.push(`- … ${status.outputs.length - 10} more outputs`);
  if (status.note) lines.push(`- note: ${status.note}`);
  lines.push(`- explorer: ${status.explorerUrl}`);
  return lines.join('\n');
}

function formatTxVerify(result: WalletTxVerifyResult): string {
  const lines = [`Payment verification: ${result.verdict}.`];
  lines.push(`- chain: ${result.chain}, txid: ${result.txid}`);
  if (result.confirmed === true) lines.push('- confirmed: yes');
  else if (result.confirmed === false) lines.push('- confirmed: no (or already spent onward)');
  else lines.push('- confirmed: unknown');
  for (const reason of result.reasons) lines.push(`- evidence: ${reason}`);
  for (const match of result.matched) {
    const parts = [`output #${match.index}`];
    if (match.address) parts.push(`to ${match.address}`);
    if (match.sats != null) parts.push(`${match.sats} sats`);
    if (match.tokenAmount != null) parts.push(`${match.tokenAmount} base units`);
    lines.push(`- matched: ${parts.join(', ')}`);
  }
  if (result.actual?.tokenDisplay != null) {
    lines.push(`- actual token amount: ${result.actual.tokenDisplay} (base ${result.actual.tokenBaseUnits})`);
  }
  lines.push(`- explorer: ${result.status.explorerUrl}`);
  return lines.join('\n');
}

function formatMvcNftBalance(balance: MvcNftBalance): string {
  const lines: string[] = [`- ${balance.address}: ${balance.count} NFT(s)`];
  for (const collection of balance.collections) {
    const supply = collection.tokenSupply != null ? ` / supply ${collection.tokenSupply}` : '';
    lines.push(`- ${collection.seriesName || '(unnamed series)'}: ${collection.count} owned${supply} [genesis ${collection.genesis}]`);
    for (const item of collection.items) {
      lines.push(`  - #${item.tokenIndex} ${item.name || '(unnamed)'} (${item.satoshi} sats, tx ${item.txId}:${item.outputIndex})`);
    }
  }
  return lines.join('\n');
}

function formatMrc20Balance(assets: Mrc20Asset[]): string {
  if (assets.length === 0) return '- no MRC20 tokens held';
  const lines: string[] = [`- ${assets.length} MRC20 token(s)`];
  for (const asset of assets) {
    lines.push(
      `- ${asset.symbol || '(unnamed)'}${asset.tokenName ? ` (${asset.tokenName})` : ''}: ` +
        `${asset.balance.display} ${asset.symbol || ''}`.trimEnd() +
        ` [confirmed ${asset.balance.confirmed} / unconfirmed ${asset.balance.unconfirmed}` +
        ` / pendingIn ${asset.balance.pendingIn} / pendingOut ${asset.balance.pendingOut}]` +
        ` (mrc20Id ${asset.mrc20Id}, decimal ${asset.decimal})`,
    );
  }
  return lines.join('\n');
}

/**
 * S3 chat NFT cards: best-effort artwork/series facts for one token from a
 * wallet-api balance snapshot of `address`. Called by the NFT action tools
 * to enrich the nft-card fence they append to success results; never throws
 * — on any failure the card emits with identity fields only (the renderer
 * shows the placeholder artwork).
 */
const fetchNftCardFacts = async (
  control: WalletToolsControl,
  address: string | null,
  genesis: string,
  tokenIndex: string,
): Promise<Partial<NftCardEmitFields>> => {
  if (!address) return {};
  try {
    const entries = await control.listMvcNfts({ address });
    const entry = entries.find((candidate) => candidate.address === address && candidate.balance);
    return { ...(findNftCardDetail(entry?.balance, genesis, tokenIndex) ?? {}) };
  } catch {
    return {};
  }
};

export interface WalletAssetActionConfirmationInfo {
  toolName:
    | 'wallet_nft_transfer'
    | 'wallet_nft_sell'
    | 'wallet_nft_buy'
    | 'wallet_nft_cancel_sell'
    | 'wallet_token_transfer'
    | 'wallet_token_sell'
    | 'wallet_token_buy'
    | 'wallet_token_cancel_sell';
  summaryZh: string;
  summaryEn: string;
  details: Record<string, unknown>;
}

/**
 * wallet_balance (R1) and wallet_transfer (R2) inline MCP tools for every
 * cowork surface. Balance queries are read-only (public chain data) and
 * batch over the LOCAL metabot roster plus explicitly passed addresses.
 * Transfers always spend the session MetaBot's OWN wallet; local-roster
 * targets go straight through, external targets ask the owner unless the
 * gate is disabled in settings.
 */
/** What every MVC NFT trade returns (see MvcNftTradeResult in mvcNftService). */
interface MvcNftTradeToolResult {
  /** Stage-2 tx: the NFT lock-in (sell), the cancel, or the purchase. */
  txId: string;
  /** Stage-1 tx: the listing funding (sell) or the unlock check (cancelSell/buy). */
  fundingTxId: string;
  /** The listing UTXO — created by sell, spent by cancelSell/buy. */
  listing?: { txId: string; outputIndex: number };
  listingKind?: 'space' | 'ft';
  /** SPACE ask and baked-in platform fee in satoshis (decimal strings). */
  priceSats?: string;
  feeSats?: string;
}

export function buildWalletAgentTools(deps: {
  tool: SdkToolFactory;
  control: WalletToolsControl;
  sessionId: string;
  resolveMetabotId: (sessionId: string) => number | undefined;
  /** Renders the channel-B owner approval dialog; wired by coworkRunner. */
  confirmExternalTransfer?: (info: ExternalTransferInfo) => Promise<boolean>;
  /** Renders the fail-closed owner approval dialog for MVC FT issuance/minting. */
  confirmTokenIssue?: (info: MvcFtIssueConfirmationInfo) => Promise<boolean>;
  /** Renders the fail-closed owner approval dialog for FT/NFT transfers & market trades. */
  confirmAssetAction?: (info: WalletAssetActionConfirmationInfo) => Promise<boolean>;
}): unknown[] {
  const { tool, control, sessionId, resolveMetabotId } = deps;

  const walletBalance = tool(
    'wallet_balance',
    [
      'Query wallet balances for local MetaBots by id, name, or raw address, optionally per chain.',
      'Use when the user asks for a bot wallet balance, "全班余额一览", or before planning on-chain work that costs fees. Batch multiple metabot_ids in ONE call (add names for name-based lookup).',
      'Read-only public chain data. The MVC headline equals what Metalet displays (indexer confirmed + unconfirmed — unconfirmed funds are usable on these chains) and is cross-checked against the UTXO list; suspicious reads are escalated to a transaction-history verification.',
      'A DEGRADED verdict means the indexer read path looks unreliable (outage, lag, or missing rows): NEVER report the wallet as spent-out/empty/zero from a degraded read — surface the verdict, cross-check Metalet/on-chain, and tell the owner. This class of misreport caused a real incident (a funded wallet read as 0).',
      'Pass deep=true when a balance number is disputed or a chain write just failed with a funding error: it walks the address transaction history (bounded) and verifies the headline against it.',
      'Batch queries cover the LOCAL metabot roster plus explicitly passed addresses only.',
    ].join(' '),
    {
      metabot_ids: z
        .array(z.number().int().positive())
        .optional()
        .describe('Local MetaBot ids to query, e.g. [1, 15]. Batch in one call.'),
      names: z
        .array(z.string())
        .optional()
        .describe('Local MetaBot names to resolve and query, e.g. ["AI_Sunny", "Builder阿码"].'),
      address: z
        .string()
        .optional()
        .describe('Explicit address to query (chain-specific; used as-is).'),
      chain: z
        .enum(['mvc', 'btc', 'doge'])
        .optional()
        .describe('Limit to one chain; omit for all three.'),
      deep: z
        .boolean()
        .optional()
        .describe('MVC only: force transaction-history verification of the balance. Use for disputed numbers or after funding failures.'),
    },
    async (args: {
      metabot_ids?: number[];
      names?: string[];
      address?: string;
      chain?: WalletQueryChain;
      deep?: boolean;
    }) => {
      const chains: WalletQueryChain[] | undefined = args.chain ? [args.chain] : undefined;
      // Deep history verification is an MVC per-address question: batched
      // roster queries keep the light path (auto-escalation still covers
      // suspicious reads there).
      const queryOptions = args.chain === 'mvc' && args.deep === true ? { deep: true as const } : {};
      const metabotIds: number[] = [];
      for (const raw of args.metabot_ids ?? []) {
        const id = Number(raw);
        if (Number.isInteger(id) && id > 0 && !metabotIds.includes(id)) metabotIds.push(id);
      }
      for (const rawName of args.names ?? []) {
        const name = asString(rawName);
        if (!name) continue;
        const id = control.resolveMetabotIdByName(name);
        if (id == null) {
          return textResult(`wallet_balance: local MetaBot not found by name: ${name}`, true);
        }
        if (!metabotIds.includes(id)) metabotIds.push(id);
      }

      const sections: string[] = [];
      try {
        if (metabotIds.length > 0) {
          const result = await control.getBalances({ metabotIds, chains, options: queryOptions });
          sections.push(...result.entries.map(formatBalanceEntry));
        }
        const address = asString(args.address);
        if (address) {
          const globalDecoded = extractGlobalMetaIdCandidate(address)
            ? convertGlobalMetaIdToAddresses(address)
            : null;
          if (extractGlobalMetaIdCandidate(address) && !globalDecoded) {
            return textResult(`wallet_balance: invalid GlobalMetaID "${address}".`, true);
          }
          const list = chains ?? (['mvc', 'btc', 'doge'] as WalletQueryChain[]);
          for (const chain of list) {
            const chainAddr = globalDecoded
              ? chain === 'mvc'
                ? globalDecoded.mvcAddress
                : chain === 'btc'
                  ? globalDecoded.btcAddress
                  : globalDecoded.dogeAddress
              : address;
            if (!chainAddr) {
              sections.push(
                `- ${chain}: skipped (${globalDecoded?.note || `GlobalMetaID ${address} has no ${chain} address`})`,
              );
              continue;
            }
            try {
              sections.push(formatSnapshot(await control.getBalanceForAddress(chain, chainAddr, queryOptions)));
            } catch (error) {
              sections.push(`- ${chain}: lookup failed: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
        if (sections.length === 0) {
          return textResult(
            'wallet_balance requires metabot_ids, names, or address (pass the ids you want in ONE call).',
            true,
          );
        }
        return textResult(sections.join('\n'));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_balance failed: ${msg}`, true);
      }
    }
  );

  const walletTransfer = tool(
    'wallet_transfer',
    [
      'Transfer SPACE (MVC native coin) from THIS session MetaBot\'s own wallet to a target address or local MetaBot.',
      'Use when the owner asks to top up / recharge a worker bot, move funds between local bots, or send SPACE. `to` accepts a local metabot_id, a local bot name, or a raw MVC address; `amount` is in SPACE.',
      'Channel A (target resolves to the local roster): executes immediately, no confirmation. Channel B (external address): asks the owner by default (from/to/amount/estimated fee), unless disabled in settings; when the surface has no owner dialog, the owner\'s explicit in-conversation approval must be passed as `external_confirmed: true` (the same acknowledgement the RPC path accepts).',
      'Every attempt (broadcast, refused, failed) is recorded in the local transfer audit ledger. Insufficient balance fails fast with a structured have/need error. Signing stays inside the host; no key material is exposed.',
    ].join(' '),
    {
      to: z
        .string()
        .min(1)
        .describe('Target: local metabot_id (e.g. "15"), local bot name, or MVC address.'),
      amount: z
        .number()
        .positive()
        .describe('Amount in SPACE (e.g. 0.001). Dust limit applies (600 sats).'),
      memo: z.string().optional().describe('Optional note stored in the audit record.'),
      external_confirmed: z
        .boolean()
        .optional()
        .describe(
          'Set true ONLY when the owner has already approved this external transfer in the conversation. ' +
            'Equivalent to the RPC path\'s external_confirmed. Ignored whenever the host renders its own owner dialog.'
        ),
    },
    async (args: { to: string; amount: number; memo?: string; external_confirmed?: boolean }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult(
          'wallet_transfer could not determine which MetaBot owns this session; transfers must spend the session bot\'s own wallet.',
          true,
        );
      }

      const resolvedTarget = resolveMvcTargetAddress(control, args.to, 'wallet_transfer');
      if (resolvedTarget.ok === false) {
        return textResult(resolvedTarget.error, true);
      }
      const toAddress = resolvedTarget.address;

      const amount = Number(args.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        return textResult('wallet_transfer requires a positive `amount` in SPACE.', true);
      }
      const amountSats = Math.round(amount * SATOSHI_PER_UNIT);
      if (!Number.isInteger(amountSats) || amountSats < 600) {
        return textResult('wallet_transfer: amount below the MVC dust limit (600 sats).', true);
      }

      try {
        const result = await control.transfer(
          {
            metabotId,
            to: toAddress,
            amountSats,
            memo: asString(args.memo) || undefined,
            sessionId,
            origin: 'tool:wallet_transfer',
            // Channel-B owner acknowledgement for surfaces that render no dialog.
            // The service consults it ONLY when no confirmExternal callback is
            // wired, so a host dialog always keeps precedence.
            externalConfirmed: args.external_confirmed === true ? true : undefined,
          },
          deps.confirmExternalTransfer ? { confirmExternal: deps.confirmExternalTransfer } : undefined,
        );
        // `=== true` (not bare truthiness): the project runs without
        // strictNullChecks, where boolean truthiness does not narrow the
        // discriminated union.
        return result.success === true
          ? textResult(formatTransferSuccess(result))
          : textResult(formatTransferFailure(result), true);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_transfer failed: ${msg}`, true);
      }
    }
  );

  const walletTokenSend = tool(
    'wallet_token_send',
    [
      'Send an MVC20 token (MVC-FT, e.g. METAID) in ANY partial amount from THIS session MetaBot\'s own wallet to a target address or local MetaBot.',
      'Use when the owner asks to transfer tokens ("转 0.1 个 METAID 给某人"), pay another bot in tokens, or move tokens between local bots. This is the arbitrary-amount token transfer — NOT wallet_token_transfer, which only moves a token\'s whole UTXO (TokenSell semantics).',
      '`genesis` accepts the 40-hex contract genesis or the 64-hex genesis txid listed by wallet_token_balance; `amount` is in token DISPLAY units (decimal-aware, e.g. "0.1", not base units); `to` accepts a local metabot_id, a local bot name, or a raw MVC address.',
      'Gate parity with wallet_transfer: local-roster targets execute immediately; external addresses ask the owner by default (token-aware dialog) unless the gate is disabled in settings — headless surfaces pass external_confirmed=true. Every attempt lands in the same audit ledger. The SPACE network fee is paid from the same wallet.',
    ].join(' '),
    {
      genesis: z
        .string()
        .min(1)
        .describe('Token genesis: 40-hex contract genesis or 64-hex genesis txid (wallet_token_balance lists both).'),
      codehash: z
        .string()
        .optional()
        .describe('Token codehash, only needed when several tokens share the same genesis.'),
      to: z
        .string()
        .min(1)
        .describe('Target: local metabot_id (e.g. "15"), local bot name, or MVC address.'),
      amount: z
        .string()
        .min(1)
        .describe('Amount in token display units, e.g. "0.1" (decimal-aware string, NOT base units).'),
      memo: z.string().optional().describe('Optional note stored in the audit record.'),
      external_confirmed: z
        .boolean()
        .optional()
        .describe(
          'Set true ONLY when the owner has already approved this external token transfer in the conversation. ' +
            'Ignored whenever the host renders its own owner dialog.'
        ),
    },
    async (args: {
      genesis: string;
      codehash?: string;
      to: string;
      amount: string;
      memo?: string;
      external_confirmed?: boolean;
    }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult(
          'wallet_token_send could not determine which MetaBot owns this session; token sends must spend the session bot\'s own wallet.',
          true,
        );
      }
      const genesisRaw = asString(args.genesis);
      if (!/^[0-9a-fA-F]{40}([0-9a-fA-F]{24})?$/.test(genesisRaw)) {
        return textResult(
          'wallet_token_send: genesis must be the 40-hex contract genesis or the 64-hex genesis txid (see wallet_token_balance).',
          true,
        );
      }
      // Resolve `to` across local metabot_id, GlobalMetaID (idq1...), raw MVC address, or local bot name.
      const resolvedTarget = resolveMvcTargetAddress(control, args.to, 'wallet_token_send');
      if (resolvedTarget.ok === false) {
        return textResult(resolvedTarget.error, true);
      }
      const toAddress = resolvedTarget.address;
      const amount = asString(args.amount);
      if (!amount) {
        return textResult('wallet_token_send requires `amount` in token display units (e.g. "0.1").', true);
      }

      try {
        const result = await control.sendToken(
          {
            metabotId,
            genesis: genesisRaw,
            codehash: asString(args.codehash) || undefined,
            to: toAddress,
            amount,
            memo: asString(args.memo) || undefined,
            sessionId,
            origin: 'tool:wallet_token_send',
            // Channel-B owner acknowledgement for surfaces that render no dialog.
            // The service consults it ONLY when no confirmExternal callback is
            // wired, so a host dialog always keeps precedence.
            externalConfirmed: args.external_confirmed === true ? true : undefined,
          },
          deps.confirmExternalTransfer ? { confirmExternal: deps.confirmExternalTransfer } : undefined,
        );
        // `=== true` (not bare truthiness): the project runs without
        // strictNullChecks, where boolean truthiness does not narrow the
        // discriminated union.
        if (result.success === true) {
          const summary = formatTokenSendSuccess(result);
          const resolvedCodehash =
            (result.token_codehash || asString(args.codehash) || 'mvc').toLowerCase();
          const assetKey = `mvc-ft:${resolvedCodehash}:${result.token_genesis.toLowerCase()}`;
          const fence = formatFtActionCardFence({
            action: 'transfer',
            symbol: result.token_symbol || 'FT',
            chain: 'mvc',
            standard: 'mvc-ft',
            assetKey,
            amountDisplay: formatTokenAmountDisplay(result.amount, 8),
            receiverAddress: toAddress,
            ...(result.to_metabot_id != null
              ? { receiverLabel: `MetaBot #${result.to_metabot_id}` }
              : {}),
            txid: result.txid,
          });
          return textResult(appendFtSuiteFence(summary, fence, FT_ACTION_CARD_FENCE_TAG));
        }
        return textResult(formatTokenSendFailure(result), true);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_token_send failed: ${msg}`, true);
      }
    }
  );

  const walletTxStatus = tool(
    'wallet_tx_status',
    [
      'Check whether a transaction exists on-chain and whether it is confirmed, for MVC (SPACE), BTC, or DOGE.',
      'Use AFTER any wallet_transfer / wallet_token_send / NFT action to confirm the tx landed, or when the owner asks "这笔交易确认了吗 / 生效了吗".',
      'BTC uses mempool.space (block height, confirmations count, fee, output addresses); DOGE uses blockchair (confirmed txs only — a pending tx reports as not-found until it mines); MVC uses the metalet raw-tx endpoint plus, when a receiver address is passed, the receiver UTXO set (height > 0 = confirmed).',
      'Read-only. For MVC pass `receiver` (the address that should have received funds) to get a definitive confirmation answer; without it only "tx exists in the network view" can be stated.',
    ].join(' '),
    {
      txid: z.string().min(1).describe('Transaction id (64 hex).'),
      chain: z.enum(['mvc', 'btc', 'doge']).default('mvc').describe('Chain of the tx (default mvc).'),
      receiver: z
        .string()
        .optional()
        .describe(
          'Address that should hold the tx outputs (recommended for MVC: enables the utxo-based confirmation check; for BTC/DOGE optional, filters matching outputs).'
        ),
    },
    async (args: { txid: string; chain?: WalletTxChain; receiver?: string }) => {
      const txid = asString(args.txid);
      if (!/^[0-9a-fA-F]{64}$/.test(txid)) {
        return textResult('wallet_tx_status: txid must be 64 hex.', true);
      }
      try {
        const status = await control.getTxStatus({
          chain: args.chain ?? 'mvc',
          txid,
          receiver: asString(args.receiver) || undefined,
        });
        return textResult(formatTxStatus(status));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_tx_status failed: ${msg}`, true);
      }
    }
  );

  const walletTxVerify = tool(
    'wallet_tx_verify',
    [
      'Verify that a transaction actually delivered an expected payment: pass what SHOULD have arrived and get VERIFIED / MISMATCH / NOT_FOUND with tx-level evidence.',
      'Use when someone claims "我已经付款了" and the agent must check before delivering, or to double-check your own transfer reached the recipient.',
      'Native coins (MVC SPACE / BTC / DOGE): pass receiver + amount_sats; the tx raw is decoded and outputs to the recipient are summed against the expectation (tolerance_sats allowed for fee-side rounding).',
      'MVC20 tokens (MVC chain): pass token_genesis (+ token_codehash when forked) + token_amount (display units) + receiver; token outputs are decoded from the raw tx (meta-contract token proto), amounts compared exactly, attribution to the receiver checked, and the receiver-side token balance reported as supporting evidence.',
      'Read-only. VERIFIED means tx-level decode matched the expectation; MISMATCH lists exactly what differs.',
    ].join(' '),
    {
      txid: z.string().min(1).describe('Transaction id (64 hex).'),
      chain: z.enum(['mvc', 'btc', 'doge']).default('mvc').describe('Chain of the tx (default mvc).'),
      receiver: z.string().optional().describe('Expected recipient address (required for native amount checks; required with token_amount).'),
      amount_sats: z.number().int().positive().optional().describe('Native-coin expectation in sats (e.g. 10000000 = 0.1 SPACE). Omit for token checks.'),
      tolerance_sats: z.number().int().nonnegative().optional().describe('Allowed shortfall in sats (default 0).'),
      token_genesis: z.string().optional().describe('MVC20 token genesis (40-hex or 64-hex) when verifying a token payment.'),
      token_codehash: z.string().optional().describe('Token codehash when forked tokens share the genesis.'),
      token_amount: z.string().optional().describe('Expected token amount in display units (e.g. "0.1"); requires receiver.'),
    },
    async (args: {
      txid: string;
      chain?: WalletTxChain;
      receiver?: string;
      amount_sats?: number;
      tolerance_sats?: number;
      token_genesis?: string;
      token_codehash?: string;
      token_amount?: string;
    }) => {
      const txid = asString(args.txid);
      if (!/^[0-9a-fA-F]{64}$/.test(txid)) {
        return textResult('wallet_tx_verify: txid must be 64 hex.', true);
      }
      const hasNative = Number.isInteger(args.amount_sats) && Number(args.amount_sats) > 0;
      const tokenGenesis = asString(args.token_genesis);
      if (!hasNative && !tokenGenesis) {
        return textResult(
          'wallet_tx_verify: pass amount_sats (+ receiver) for a native-coin payment, or token_genesis (+ token_amount + receiver) for an MVC20 payment.',
          true,
        );
      }
      try {
        const result = await control.verifyTx({
          chain: args.chain ?? 'mvc',
          txid,
          receiver: asString(args.receiver) || undefined,
          ...(hasNative ? { amountSats: Number(args.amount_sats) } : {}),
          ...(Number.isInteger(args.tolerance_sats) ? { toleranceSats: Number(args.tolerance_sats) } : {}),
          ...(tokenGenesis ? { tokenGenesis } : {}),
          ...(asString(args.token_codehash) ? { tokenCodehash: asString(args.token_codehash) } : {}),
          ...(asString(args.token_amount) ? { tokenAmount: asString(args.token_amount) } : {}),
        });
        return textResult(formatTxVerify(result));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_tx_verify failed: ${msg}`, true);
      }
    }
  );

  const walletNftBalance = tool(
    'wallet_nft_balance',
    [
      'Query MVC NFT (MetaContract) holdings for local MetaBots by id or name, or for a raw address.',
      'Use when the user asks what NFTs a bot holds, before planning an NFT transfer, or to cross-check a transfer landed.',
      'Returns structured on-chain data per address: total count, per-series aggregation (series name / owned / supply / genesis) and item details (tokenIndex, name, satoshi, outpoint) via the wallet-api count/summary-list/utxo-list endpoints.',
      'Read-only public chain data. Batch multiple metabot_ids in ONE call.',
    ].join(' '),
    {
      metabot_ids: z
        .array(z.number().int().positive())
        .optional()
        .describe('Local MetaBot ids to query, e.g. [1, 15]. Batch in one call.'),
      names: z
        .array(z.string())
        .optional()
        .describe('Local MetaBot names to resolve and query, e.g. ["AI_Sunny", "Builder阿码"].'),
      address: z
        .string()
        .optional()
        .describe('Explicit MVC address to query (used as-is).'),
    },
    async (args: {
      metabot_ids?: number[];
      names?: string[];
      address?: string;
    }) => {
      const metabotIds: number[] = [];
      for (const raw of args.metabot_ids ?? []) {
        const id = Number(raw);
        if (Number.isInteger(id) && id > 0 && !metabotIds.includes(id)) metabotIds.push(id);
      }
      for (const rawName of args.names ?? []) {
        const name = asString(rawName);
        if (!name) continue;
        const id = control.resolveMetabotIdByName(name);
        if (id == null) {
          return textResult(`wallet_nft_balance: local MetaBot not found by name: ${name}`, true);
        }
        if (!metabotIds.includes(id)) metabotIds.push(id);
      }
      let address = asString(args.address);
      if (address && extractGlobalMetaIdCandidate(address)) {
        const decoded = convertGlobalMetaIdToAddresses(address);
        if (!decoded?.mvcAddress) {
          return textResult(
            decoded?.note || `wallet_nft_balance: GlobalMetaID "${address}" cannot be offline-converted to an MVC address.`,
            true,
          );
        }
        address = decoded.mvcAddress;
      }
      if (metabotIds.length === 0 && !address) {
        return textResult(
          'wallet_nft_balance requires metabot_ids, names, or address (pass the ids you want in ONE call).',
          true,
        );
      }

      const sections: string[] = [];
      const results = await control.listMvcNfts({ metabotIds, address });
      for (const result of results) {
        const label = result.metabotId != null ? `metabot_id ${result.metabotId}` : 'address';
        if (result.error) {
          sections.push(`# ${label} ${result.address}\n- lookup failed: ${result.error}`);
          continue;
        }
        sections.push(`# ${label}\n${formatMvcNftBalance(result.balance!)}`);
      }
      if (sections.length === 0) {
        return textResult('wallet_nft_balance: nothing to query.', true);
      }
      let out = sections.join('\n');
      if (results.length === 1 && !results[0].error && results[0].balance) {
        const single = results[0];
        const cols = single.balance!.collections ?? [];
        const legacyCount = cols.reduce((sum, col) => sum + (col.count ?? col.items.length), 0);
        out = appendNftPortfolioCardBlock(out, {
          metabotId: single.metabotId ?? undefined,
          ownerAddress: single.address || undefined,
          isThirdParty: single.metabotId == null,
          totalCount: legacyCount,
          mrc721Count: 0,
          legacyCount,
          mrc721Collections: [],
          legacySeries: cols.slice(0, 8).map((col) => ({
            name: col.seriesName || 'Legacy MetaContract Series',
            seriesName: col.seriesName || 'Legacy MetaContract Series',
            genesis: col.genesis,
            codehash: col.codeHash,
            count: col.count ?? col.items.length,
            sampleIndexes: col.items.slice(0, 6).map((it) => String(it.tokenIndex)),
            previewItems: col.items.slice(0, 3).map((it) => ({
              format: 'metacontract' as const,
              tokenIndex: String(it.tokenIndex),
              name: it.name || undefined,
              icon: it.icon || undefined,
              imgUrl: it.imgUrl || undefined,
            })),
          })),
        });
      }
      return textResult(out);
    }
  );

  const walletNftTransfer = tool(
    'wallet_nft_transfer',
    [
      'Transfer ONE MVC NFT (MetaContract token identified by genesis + codehash + tokenIndex) from THIS session MetaBot\'s own wallet to a target address or local MetaBot.',
      'Use when the owner asks to send/give an NFT to another bot or address. `to` accepts a local metabot_id, a local bot name, or a raw MVC address; the token is identified by its series genesis, codehash and tokenIndex (see wallet_nft_balance).',
      'Signing runs in a subprocess worker; the raw tx broadcasts via wallet-api. Returns the txid; verify ownership change with wallet_nft_balance afterwards.',
      'NFT transfers are irreversible on-chain — confirm the token index and receiver with the owner before calling when ambiguous.',
    ].join(' '),
    {
      to: z
        .string()
        .min(1)
        .describe('Target: local metabot_id (e.g. "15"), local bot name, or MVC address.'),
      genesis: z.string().min(1).describe('NFT series genesis id (40 hex).'),
      codehash: z.string().min(1).describe('NFT series codehash (40 hex).'),
      token_index: z
        .string()
        .regex(/^\d+$/)
        .describe('Token index of the single NFT to transfer, e.g. "2671".'),
    },
    async (args: {
      to: string;
      genesis: string;
      codehash: string;
      token_index: string;
    }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult(
          'wallet_nft_transfer could not determine which MetaBot owns this session; transfers must spend the session bot\'s own wallet.',
          true,
        );
      }

      const resolvedTarget = resolveMvcTargetAddress(control, args.to, 'wallet_nft_transfer');
      if (resolvedTarget.ok === false) {
        return textResult(resolvedTarget.error, true);
      }
      const toAddress = resolvedTarget.address;
      const toMetabotId = resolvedTarget.toMetabotId;
      const toName = resolvedTarget.toName;

      const genesis = asString(args.genesis);
      const codehash = asString(args.codehash);
      const tokenIndex = asString(args.token_index);
      if (!genesis || !codehash || !/^\d+$/.test(tokenIndex)) {
        return textResult(
          'wallet_nft_transfer requires genesis, codehash, and token_index (digits). Use wallet_nft_balance to look them up.',
          true,
        );
      }

      if (toMetabotId == null) {
        if (!deps.confirmAssetAction) {
          return textResult('wallet_nft_transfer blocked: owner confirmation handler is unavailable.', true);
        }
        const senderAddress = control.getMetabotMvcAddress(metabotId) ?? '(unknown)';
        const approved = await deps.confirmAssetAction({
          toolName: 'wallet_nft_transfer',
          summaryZh:
            `Agent 将从本机 MetaBot 钱包向【外部地址】转移 MetaContract NFT（不可撤销）：\n` +
            `- from: ${senderAddress}\n- to: ${toAddress}\n` +
            `- NFT: #${tokenIndex} (genesis ${genesis})\n` +
            `是否允许本次 NFT 转出？`,
          summaryEn:
            `The agent is about to transfer a MetaContract NFT to an EXTERNAL address (irreversible):\n` +
            `- from: ${senderAddress}\n- to: ${toAddress}\n` +
            `- NFT: #${tokenIndex} (genesis ${genesis})\n` +
            `Allow this NFT transfer?`,
          details: { from: senderAddress, to: toAddress, genesis, codehash, token_index: tokenIndex },
        });
        if (!approved) {
          return textResult('wallet_nft_transfer cancelled: owner did not confirm the external NFT transfer.', true);
        }
      }

      try {
        // Pre-action snapshot: the token sits in the session bot's wallet
        // right now, so its artwork facts are guaranteed present; the card
        // then records the RECIPIENT as the post-transfer owner.
        const senderAddress = control.getMetabotMvcAddress(metabotId);
        const facts = await fetchNftCardFacts(control, senderAddress, genesis, tokenIndex);
        const result = await control.transferNft({
          metabotId,
          genesis,
          codehash,
          tokenIndex,
          toAddress,
        });
        const lines = [
          'NFT transfer broadcast on-chain.',
          `- txid: ${result.txId}`,
          `- token: #${tokenIndex} (genesis ${genesis})`,
          `- to: ${toAddress}${toMetabotId != null ? ` (metabot_id ${toMetabotId})` : ''}`,
          '- Verify with wallet_nft_balance after the tx confirms.',
        ];
        const cardFields: NftCardEmitFields = {
          format: 'metacontract',
          genesis,
          codehash,
          tokenIndex,
          ...facts,
          owner: toAddress || undefined,
          ownerLabel: toName,
          action: 'transferred',
        };
        return textResult(appendNftCardBlock(lines.join('\n'), withNftCardHostStamp(cardFields, sessionId)));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_nft_transfer failed: ${msg}`, true);
      }
    }
  );

  const formatSellOrder = (order: MvcNftSellOrder): string => {
    const parts = [
      `#${order.tokenIndex ?? '?'} ${order.name || order.seriesName || ''}`.trim(),
      order.genesis ? `(genesis ${order.genesis})` : '',
      `listing ${order.txId}:${order.outputIndex}`,
      order.priceSats != null ? `ask ${order.priceSats} sats` : 'ask: embedded in the listing script (resolved on-chain at buy/cancel)',
    ].filter(Boolean);
    if (order.address) parts.push(`seller ${order.address}`);
    return `  - ${parts.join(' | ')}`;
  };

  const walletNftSellOrders = tool(
    'wallet_nft_sell_orders',
    [
      'Query on-chain MVC NFT sell orders (MetaContract NFT Market V2 listings) for local MetaBots by id or name, or for a raw address.',
      'Use to discover listings before a buy (wallet_nft_buy) or to verify a wallet_nft_sell landed / a wallet_nft_cancel_sell removed the order.',
      'Returns per address: order count and each order with token index, genesis, listing outpoint (txid:outputIndex — pass it as sell_txid + sell_output_index), ask price in sats and seller address. A listing may also carry a platform fee the buyer pays on top of the ask; wallet_nft_buy reads it from the listing script before signing.',
      'Read-only public chain data via the wallet-api sell utxo-list endpoint. Batch multiple metabot_ids in ONE call.',
    ].join(' '),
    {
      metabot_ids: z
        .array(z.number().int().positive())
        .optional()
        .describe('Local MetaBot ids to query, e.g. [1, 15]. Batch in one call.'),
      names: z
        .array(z.string())
        .optional()
        .describe('Local MetaBot names to resolve and query.'),
      address: z
        .string()
        .optional()
        .describe('Explicit MVC address to query (used as-is).'),
    },
    async (args: {
      metabot_ids?: number[];
      names?: string[];
      address?: string;
    }) => {
      const metabotIds: number[] = [];
      for (const raw of args.metabot_ids ?? []) {
        const id = Number(raw);
        if (Number.isInteger(id) && id > 0 && !metabotIds.includes(id)) metabotIds.push(id);
      }
      for (const rawName of args.names ?? []) {
        const id = control.resolveMetabotIdByName(String(rawName || '').trim());
        if (id != null && !metabotIds.includes(id)) metabotIds.push(id);
      }
      let address = asString(args.address);
      if (address && extractGlobalMetaIdCandidate(address)) {
        const decoded = convertGlobalMetaIdToAddresses(address);
        if (!decoded?.mvcAddress) {
          return textResult(
            decoded?.note || `wallet_nft_sell_orders: GlobalMetaID "${address}" cannot be offline-converted to an MVC address.`,
            true,
          );
        }
        address = decoded.mvcAddress;
      }
      if (!metabotIds.length && !address) {
        return textResult('wallet_nft_sell_orders requires metabot_ids, names, or address.', true);
      }
      try {
        const entries = await control.listMvcNftSellOrders({ metabotIds, address: address || undefined });
        const lines: string[] = [];
        for (const entry of entries) {
          if (entry.error) {
            lines.push(`- ${entry.metabotId != null ? `metabot_id ${entry.metabotId}` : entry.address}: lookup failed: ${entry.error}`);
            continue;
          }
          const orders = entry.orders;
          if (!orders || orders.count === 0) {
            lines.push(`- ${entry.address}: 0 open sell order(s)`);
            continue;
          }
          lines.push(`- ${entry.address}: ${orders.count} open sell order(s)`);
          for (const order of orders.orders) lines.push(formatSellOrder(order));
        }
        let out = lines.join('\n') || 'No addresses resolved.';
        if (entries.length === 1 && !entries[0].error) {
          const single = entries[0];
          const list = single.orders?.orders ?? [];
          out = appendNftMyListingsCardBlock(out, {
            metabotId: single.metabotId ?? undefined,
            sellerAddress: single.address || undefined,
            items: list.slice(0, 20).map((order) => ({
              format: 'metacontract' as const,
              genesis: order.genesis || undefined,
              codehash: order.codeHash || undefined,
              tokenIndex: order.tokenIndex != null ? String(order.tokenIndex) : undefined,
              name: order.name || undefined,
              series: order.seriesName || undefined,
              icon: order.icon || undefined,
              rail: 'mvc-contract' as const,
              priceSats: order.priceSats ?? undefined,
              sellUtxo: `${order.txId}:${order.outputIndex}`,
              txId: order.txId || undefined,
            })),
          });
        }
        return textResult(out);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_nft_sell_orders failed: ${msg}`, true);
      }
    }
  );

  const walletNftSell = tool(
    'wallet_nft_sell',
    [
      'List ONE MVC NFT (MetaContract NFT v3 token) owned by THIS session MetaBot for sale on-chain, priced in SPACE (NFT Market V2).',
      'The token is identified by genesis + codehash + token_index (see wallet_nft_balance); price_sats is the ask price in satoshis (minimum 22000, e.g. 0.001 SPACE = 100000). Only NFT v3 collections are supported.',
      'Signing runs in a subprocess worker; two chained txs broadcast (listing funding, then the NFT lock-in). Returns both txids and the listing outpoint.',
      'Verify the open order with wallet_nft_sell_orders afterwards; take it down with wallet_nft_cancel_sell. Listing is irreversible until cancelled — confirm the price with the owner when ambiguous.',
    ].join(' '),
    {
      genesis: z.string().min(1).describe('NFT collection genesis id (40 hex, as reported by wallet_nft_balance).'),
      codehash: z.string().min(1).describe('NFT collection codehash (40 hex).'),
      token_index: z.string().regex(/^\d+$/).describe('Token index of the NFT to list, e.g. "5421".'),
      price_sats: z.number().int().positive().describe('Ask price in satoshis, minimum 22000 (0.001 SPACE = 100000).'),
    },
    async (args: {
      genesis: string;
      codehash: string;
      token_index: string;
      price_sats: number;
    }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult('wallet_nft_sell could not determine which MetaBot owns this session; sells must spend the session bot\'s own wallet.', true);
      }
      const genesis = asString(args.genesis);
      const codehash = asString(args.codehash);
      const tokenIndex = asString(args.token_index);
      const priceSats = Number(args.price_sats);
      if (!genesis || !codehash || !/^\d+$/.test(tokenIndex) || !Number.isInteger(priceSats) || priceSats <= 0) {
        return textResult('wallet_nft_sell requires genesis, codehash, token_index (digits) and an integer price_sats > 0.', true);
      }
      if (priceSats < 22000) {
        return textResult('wallet_nft_sell: price_sats must be at least 22000 (the IDBots listing floor; 0.001 SPACE = 100000).', true);
      }
      if (!deps.confirmAssetAction) {
        return textResult('wallet_nft_sell blocked: owner confirmation handler is unavailable.', true);
      }
      {
        const sellerAddress = control.getMetabotMvcAddress(metabotId) ?? '(unknown)';
        const spaceStr = `${priceSats} sats (${(priceSats / SATOSHI_PER_UNIT).toFixed(8)} SPACE)`;
        const approved = await deps.confirmAssetAction({
          toolName: 'wallet_nft_sell',
          summaryZh:
            `Agent 准备将本机 MetaBot 钱包的 MetaContract NFT 挂单出售：\n` +
            `- 卖家地址: ${sellerAddress}\n` +
            `- NFT: #${tokenIndex} (genesis ${genesis})\n` +
            `- 挂单价格: ${spaceStr}\n` +
            `挂单后任意买家均可在链上直接拍下，是否允许挂单？`,
          summaryEn:
            `The agent is about to list a MetaContract NFT for sale on-chain:\n` +
            `- seller: ${sellerAddress}\n` +
            `- NFT: #${tokenIndex} (genesis ${genesis})\n` +
            `- ask price: ${spaceStr}\n` +
            `Any buyer can take this order on-chain until cancelled. Allow listing?`,
          details: { seller: sellerAddress, genesis, codehash, token_index: tokenIndex, price_sats: priceSats },
        });
        if (!approved) {
          return textResult('wallet_nft_sell cancelled: owner did not confirm listing this NFT for sale.', true);
        }
      }
      try {
        // Pre-action snapshot: the token still sits in the bot's wallet, so
        // the artwork facts are guaranteed present even if the indexer lags
        // behind the just-broadcast listing.
        const sellerAddress = control.getMetabotMvcAddress(metabotId);
        const facts = await fetchNftCardFacts(control, sellerAddress, genesis, tokenIndex);
        const result = await control.sellNft({ metabotId, genesis, codehash, tokenIndex, priceSats });
        // The listing is output 0 of its funding tx; use the reported outpoint when present.
        const listingOutpoint = result.listing
          ? `${result.listing.txId}:${result.listing.outputIndex}`
          : `${result.fundingTxId}:0`;
        const lines = [
          'NFT listed for sale on-chain.',
          `- lock txid: ${result.txId}`,
          `- listing funding txid: ${result.fundingTxId}`,
          `- listing outpoint: ${listingOutpoint}`,
          `- token: #${tokenIndex} (genesis ${genesis})`,
          `- ask price: ${priceSats} sats (${(priceSats / 100000000).toFixed(8)} SPACE)`,
          '- Verify with wallet_nft_sell_orders; cancel with wallet_nft_cancel_sell.',
        ];
        const cardFields: NftCardEmitFields = {
          format: 'metacontract',
          genesis,
          codehash,
          tokenIndex,
          ...facts,
          owner: sellerAddress ?? undefined,
          priceSats,
          action: 'listed',
        };
        return textResult(appendNftCardBlock(lines.join('\n'), withNftCardHostStamp(cardFields, sessionId)));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_nft_sell failed: ${msg}`, true);
      }
    }
  );

  type ListingArgs = {
    sell_txid?: string;
    sell_output_index?: number;
    seller_address?: string;
    sell_price_sats?: number;
  };
  /** The listing outpoint an agent pinned from wallet_nft_sell_orders, plus its optional cross-checks. */
  const buildListingArg = (args: ListingArgs): {
    listing: { txId: string; outputIndex: number };
    expectedPriceSats?: number;
    expectedSellerAddress?: string;
  } | null => {
    const txId = asString(args.sell_txid);
    const outputIndex = Number(args.sell_output_index);
    if (!/^[0-9a-fA-F]{64}$/.test(txId) || !Number.isInteger(outputIndex) || outputIndex < 0) return null;
    const expectedSellerAddress = asString(args.seller_address);
    const price = Number(args.sell_price_sats);
    return {
      listing: { txId: txId.toLowerCase(), outputIndex },
      ...(Number.isInteger(price) && price > 0 ? { expectedPriceSats: price } : {}),
      ...(expectedSellerAddress ? { expectedSellerAddress } : {}),
    };
  };

  const walletNftCancelSell = tool(
    'wallet_nft_cancel_sell',
    [
      'Take down ONE of THIS session MetaBot\'s on-chain MVC NFT listings (the NFT returns to the bot\'s wallet; SPACE- and FT-priced listings alike).',
      'The listing is identified by genesis + codehash + token_index; optionally pass the listing outpoint from wallet_nft_sell_orders (sell_txid + sell_output_index, plus seller_address + sell_price_sats as cross-checks) instead of letting the signer resolve it on-chain.',
      'Signing runs in a subprocess worker; two chained txs broadcast (unlock check, then the cancel). Returns both txids.',
      'Verify the order disappeared with wallet_nft_sell_orders afterwards.',
    ].join(' '),
    {
      genesis: z.string().min(1).describe('NFT series genesis id (40 hex).'),
      codehash: z.string().min(1).describe('NFT series codehash (40 hex).'),
      token_index: z.string().regex(/^\d+$/).describe('Token index of the listed NFT.'),
      sell_txid: z.string().optional().describe('Sell order txid from wallet_nft_sell_orders (optional; with sell_output_index).'),
      sell_output_index: z.number().int().nonnegative().optional().describe('Sell order output index from wallet_nft_sell_orders.'),
      seller_address: z.string().optional().describe('Seller address of the order (optional, from wallet_nft_sell_orders).'),
      sell_price_sats: z.number().int().positive().optional().describe('Ask price in sats of the order (optional, from wallet_nft_sell_orders).'),
    },
    async (args: ListingArgs & { genesis: string; codehash: string; token_index: string }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult('wallet_nft_cancel_sell could not determine which MetaBot owns this session; cancels must spend the session bot\'s own wallet.', true);
      }
      const genesis = asString(args.genesis);
      const codehash = asString(args.codehash);
      const tokenIndex = asString(args.token_index);
      if (!genesis || !codehash || !/^\d+$/.test(tokenIndex)) {
        return textResult('wallet_nft_cancel_sell requires genesis, codehash, and token_index (digits).', true);
      }
      let pinned: ReturnType<typeof buildListingArg> = null;
      if (args.sell_txid != null || args.sell_output_index != null) {
        pinned = buildListingArg(args);
        if (!pinned) {
          return textResult('wallet_nft_cancel_sell: sell_txid must be 64 hex and sell_output_index a non-negative integer.', true);
        }
      }
      if (!deps.confirmAssetAction) {
        return textResult('wallet_nft_cancel_sell blocked: owner confirmation handler is unavailable.', true);
      }
      {
        const ownerAddress = control.getMetabotMvcAddress(metabotId) ?? '(unknown)';
        const listingLabel = pinned ? `${pinned.listing.txId}:${pinned.listing.outputIndex}` : '(resolve on-chain)';
        const approved = await deps.confirmAssetAction({
          toolName: 'wallet_nft_cancel_sell',
          summaryZh:
            `Agent 准备撤销本机 MetaBot 钱包的 MetaContract NFT 链上挂单：\n` +
            `- 卖家地址: ${ownerAddress}\n` +
            `- NFT: #${tokenIndex} (genesis ${genesis})\n` +
            `- 挂单点: ${listingLabel}\n` +
            `撤单会广播链上交易并消耗少量 SPACE 矿工费，是否允许撤单？`,
          summaryEn:
            `The agent is about to cancel an on-chain MetaContract NFT listing:\n` +
            `- seller: ${ownerAddress}\n` +
            `- NFT: #${tokenIndex} (genesis ${genesis})\n` +
            `- listing outpoint: ${listingLabel}\n` +
            `Cancelling broadcasts on-chain transactions and spends a small SPACE miner fee. Allow cancel?`,
          details: {
            seller: ownerAddress,
            genesis,
            codehash,
            token_index: tokenIndex,
            ...(pinned ? { sell_txid: pinned.listing.txId, sell_output_index: pinned.listing.outputIndex } : {}),
          },
        });
        if (!approved) {
          return textResult('wallet_nft_cancel_sell cancelled: owner did not confirm cancelling this NFT listing.', true);
        }
      }
      try {
        const result = await control.cancelNftSell({
          metabotId,
          genesis,
          codehash,
          tokenIndex,
          ...(pinned ? pinned : {}),
        });
        const ownerAddress = control.getMetabotMvcAddress(metabotId);
        const facts = await fetchNftCardFacts(control, ownerAddress, genesis, tokenIndex);
        const lines = [
          'NFT sell order cancelled on-chain.',
          `- cancel txid: ${result.txId}`,
          `- check txid: ${result.fundingTxId}`,
          `- token: #${tokenIndex} (genesis ${genesis})`,
          '- Verify the order is gone with wallet_nft_sell_orders.',
        ];
        const cardFields: NftCardEmitFields = {
          format: 'metacontract',
          genesis,
          codehash,
          tokenIndex,
          ...facts,
          owner: ownerAddress ?? undefined,
          action: 'delisted',
        };
        return textResult(appendNftCardBlock(lines.join('\n'), withNftCardHostStamp(cardFields, sessionId)));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_nft_cancel_sell failed: ${msg}`, true);
      }
    }
  );

  const walletNftBuy = tool(
    'wallet_nft_buy',
    [
      'Buy ONE listed MVC NFT (take an on-chain NFT Market V2 SPACE listing) with THIS session MetaBot\'s own wallet: pays the ask + any platform fee baked into the listing + tx fees, receives the token.',
      'Look up the open order first with wallet_nft_sell_orders; pass its listing outpoint (sell_txid + sell_output_index, plus seller_address + sell_price_sats when known) or let the signer resolve the current listing on-chain from genesis + codehash + token_index.',
      'The live listing (ask, platform fee, seller) is read from the listing script before signing and cross-checked with the values you pass; the owner is asked to confirm the ask + platform fee total, and that total is the most the signer will pay.',
      'Signing runs in a subprocess worker; two chained txs broadcast (unlock check, then the purchase). Returns both txids.',
      'The confirmed total leaves the bot\'s wallet irreversibly — confirm the order with the owner before calling when ambiguous.',
    ].join(' '),
    {
      genesis: z.string().min(1).describe('NFT collection genesis id (40 hex, as reported by wallet_nft_balance / wallet_nft_sell_orders).'),
      codehash: z.string().min(1).describe('NFT collection codehash (40 hex).'),
      token_index: z.string().regex(/^\d+$/).describe('Token index of the listed NFT to buy.'),
      sell_txid: z.string().optional().describe('Listing txid from wallet_nft_sell_orders (optional; with sell_output_index).'),
      sell_output_index: z.number().int().nonnegative().optional().describe('Listing output index from wallet_nft_sell_orders.'),
      seller_address: z.string().optional().describe('Seller address of the listing (optional cross-check, from wallet_nft_sell_orders).'),
      sell_price_sats: z.number().int().positive().optional().describe('Ask price in sats of the listing (optional cross-check, from wallet_nft_sell_orders).'),
    },
    async (args: ListingArgs & { genesis: string; codehash: string; token_index: string }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult('wallet_nft_buy could not determine which MetaBot owns this session; buys must spend the session bot\'s own wallet.', true);
      }
      const genesis = asString(args.genesis);
      const codehash = asString(args.codehash);
      const tokenIndex = asString(args.token_index);
      if (!genesis || !codehash || !/^\d+$/.test(tokenIndex)) {
        return textResult('wallet_nft_buy requires genesis, codehash, and token_index (digits). Use wallet_nft_sell_orders to find listed tokens.', true);
      }
      let pinned: NonNullable<ReturnType<typeof buildListingArg>> | undefined;
      if (args.sell_txid != null || args.sell_output_index != null) {
        const parsed = buildListingArg(args);
        if (!parsed) {
          return textResult('wallet_nft_buy: sell_txid must be 64 hex and sell_output_index a non-negative integer.', true);
        }
        pinned = parsed;
      }

      // Chain truth before the owner dialog: a Market V2 listing may carry a
      // platform fee the buyer pays on top of the ask, so the owner has to see
      // the real total — and that total becomes the signer's hard ceiling.
      let chainListing: MvcNftChainListing | null = null;
      if (control.getMvcNftChainListing) {
        try {
          chainListing = await control.getMvcNftChainListing(codehash, genesis, tokenIndex);
        } catch (error) {
          return textResult(`wallet_nft_buy failed: could not read the on-chain listing (${error instanceof Error ? error.message : String(error)})`, true);
        }
        if (!chainListing) {
          return textResult(`wallet_nft_buy failed: no live sell order on chain for NFT #${tokenIndex} (genesis ${genesis}).`, true);
        }
        if (chainListing.kind !== 'space') {
          return textResult(`wallet_nft_buy failed: NFT #${tokenIndex} is priced in an FT token; only SPACE-priced listings can be bought here.`, true);
        }
        if (pinned && (chainListing.txId !== pinned.listing.txId || chainListing.outputIndex !== pinned.listing.outputIndex)) {
          return textResult(`wallet_nft_buy failed: the listing changed since it was read (on-chain listing is ${chainListing.txId}:${chainListing.outputIndex}); refresh with wallet_nft_sell_orders.`, true);
        }
        if (pinned?.expectedPriceSats != null && chainListing.price !== pinned.expectedPriceSats) {
          return textResult(`wallet_nft_buy failed: the ask changed (on-chain ask is ${chainListing.price} sats, expected ${pinned.expectedPriceSats}); refresh with wallet_nft_sell_orders.`, true);
        }
        if (pinned?.expectedSellerAddress && chainListing.sellerAddress !== pinned.expectedSellerAddress) {
          return textResult(`wallet_nft_buy failed: the listing seller changed (on-chain seller is ${chainListing.sellerAddress}); refresh with wallet_nft_sell_orders.`, true);
        }
      }
      const listing = chainListing
        ? { txId: chainListing.txId, outputIndex: chainListing.outputIndex }
        : pinned?.listing;
      const expectedPriceSats = chainListing ? chainListing.price : pinned?.expectedPriceSats;
      const expectedSellerAddress = pinned?.expectedSellerAddress ?? chainListing?.sellerAddress ?? undefined;
      const feeSats = chainListing?.feeSats ?? 0;
      // The owner approves ask + platform fee; the signer never pays more.
      const maxTotalSpendSats = chainListing ? chainListing.price + feeSats : undefined;

      if (!deps.confirmAssetAction) {
        return textResult('wallet_nft_buy blocked: owner confirmation handler is unavailable.', true);
      }
      {
        const buyerAddress = control.getMetabotMvcAddress(metabotId) ?? '(unknown)';
        const space = (sats: number) => `${sats} sats (${(sats / SATOSHI_PER_UNIT).toFixed(8)} SPACE)`;
        const priceDesc = chainListing
          ? feeSats > 0
            ? `${space(chainListing.price)} + platform fee ${space(feeSats)} = ${space(chainListing.price + feeSats)}`
            : space(chainListing.price)
          : expectedPriceSats
            ? space(expectedPriceSats)
            : 'on-chain listing ask price';
        const approved = await deps.confirmAssetAction({
          toolName: 'wallet_nft_buy',
          summaryZh:
            `Agent 准备使用本机 MetaBot 钱包购买链上 MetaContract NFT（不可撤销）：\n` +
            `- 买家地址: ${buyerAddress}\n` +
            `- NFT: #${tokenIndex} (genesis ${genesis})\n` +
            `- 价格: ${priceDesc}${expectedSellerAddress ? `\n- 卖家: ${expectedSellerAddress}` : ''}\n` +
            `是否允许支付并购买该 NFT？`,
          summaryEn:
            `The agent is about to buy a MetaContract NFT on-chain (irreversible):\n` +
            `- buyer: ${buyerAddress}\n` +
            `- NFT: #${tokenIndex} (genesis ${genesis})\n` +
            `- price: ${priceDesc}${expectedSellerAddress ? `\n- seller: ${expectedSellerAddress}` : ''}\n` +
            `Allow spending SPACE to buy this NFT?`,
          details: {
            buyer: buyerAddress,
            genesis,
            codehash,
            token_index: tokenIndex,
            ...(listing ? { sell_txid: listing.txId, sell_output_index: listing.outputIndex } : {}),
            ...(expectedPriceSats != null ? { sell_price_sats: expectedPriceSats } : {}),
            ...(feeSats > 0 ? { platform_fee_sats: feeSats } : {}),
            ...(maxTotalSpendSats != null ? { max_total_spend_sats: maxTotalSpendSats } : {}),
            ...(expectedSellerAddress ? { seller_address: expectedSellerAddress } : {}),
          },
        });
        if (!approved) {
          return textResult('wallet_nft_buy cancelled: owner did not confirm buying this NFT.', true);
        }
      }
      try {
        const result = await control.buyNft({
          metabotId,
          genesis,
          codehash,
          tokenIndex,
          ...(listing ? { listing } : {}),
          ...(expectedPriceSats != null ? { expectedPriceSats } : {}),
          ...(expectedSellerAddress ? { expectedSellerAddress } : {}),
          ...(maxTotalSpendSats != null ? { maxTotalSpendSats } : {}),
        });
        // Post-action snapshot from the buyer's own wallet doubles as the
        // ownership-change check; indexer lag degrades to identity-only.
        const buyerAddress = control.getMetabotMvcAddress(metabotId);
        const facts = await fetchNftCardFacts(control, buyerAddress, genesis, tokenIndex);
        const paidFeeSats = Number(result.feeSats ?? feeSats);
        const lines = [
          'NFT purchase broadcast on-chain.',
          `- purchase txid: ${result.txId}`,
          `- check txid: ${result.fundingTxId}`,
          `- token: #${tokenIndex} (genesis ${genesis})`,
          `- ask paid: ${expectedPriceSats ?? result.priceSats ?? '?'} sats`,
          ...(Number.isFinite(paidFeeSats) && paidFeeSats > 0 ? [`- platform fee: ${paidFeeSats} sats`] : []),
          '- Verify ownership with wallet_nft_balance and the order closure with wallet_nft_sell_orders after the txs confirm.',
        ];
        const cardFields: NftCardEmitFields = {
          format: 'metacontract',
          genesis,
          codehash,
          tokenIndex,
          ...facts,
          owner: buyerAddress ?? undefined,
          priceSats: expectedPriceSats,
          action: 'bought',
        };
        return textResult(appendNftCardBlock(lines.join('\n'), withNftCardHostStamp(cardFields, sessionId)));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_nft_buy failed: ${msg}`, true);
      }
    }
  );

  // -------------------------------------------------------------------------
  // FT TokenSell tools (mirror of the wallet_nft_* block; the TokenSell
  // contract lineage is live-fire validated — see docs/token-sell-protocol.md).
  // -------------------------------------------------------------------------

  const formatFtBalance = (balance: import('../services/mvcTokenSellService').MvcFtTokenBalance): string => {
    if (!balance.tokens.length) return '- no FT holdings';
    return balance.tokens
      .map(
        (t) =>
          `- ${t.symbol || '?'} balance ${t.balance}${t.decimal !== undefined ? ` (decimal ${t.decimal})` : ''} ` +
          `${t.confirmed !== undefined || t.unconfirmed !== undefined ? `[confirmed ${t.confirmed ?? '0'} / unconfirmed ${t.unconfirmed ?? '0'}] ` : ''}` +
          `[genesis ${t.genesis}${t.codeHash ? ` codehash ${t.codeHash}` : ''}]`,
      )
      .join('\n');
  };

  const walletTokenBalance = tool(
    'wallet_token_balance',
    [
      'Query MVC FT (fungible token / MetaContract FT) holdings for local MetaBots by id or name, or for a raw address.',
      'Use when the user asks what tokens a bot holds, or before listing a token for sale (wallet_token_sell).',
      'Returns per address: token count and each token with symbol, spendable balance (confirmed + unconfirmed, base-unit string), decimal, genesis and codehash — the identifiers wallet_token_sell needs.',
      'Read-only public chain data via the same Metalet v4 balance-list endpoint the wallet UI uses. Batch multiple metabot_ids in ONE call.',
    ].join(' '),
    {
      metabot_ids: z
        .array(z.number().int().positive())
        .optional()
        .describe('Local MetaBot ids to query, e.g. [1, 15]. Batch in one call.'),
      names: z
        .array(z.string())
        .optional()
        .describe('Local MetaBot names to resolve and query.'),
      address: z
        .string()
        .optional()
        .describe('Explicit MVC address to query (used as-is).'),
    },
    async (args: {
      metabot_ids?: number[];
      names?: string[];
      address?: string;
    }) => {
      const metabotIds: number[] = [];
      for (const raw of args.metabot_ids ?? []) {
        const id = Number(raw);
        if (Number.isInteger(id) && id > 0 && !metabotIds.includes(id)) metabotIds.push(id);
      }
      for (const rawName of args.names ?? []) {
        const name = asString(rawName);
        if (!name) continue;
        const id = control.resolveMetabotIdByName(name);
        if (id == null) {
          return textResult(`wallet_token_balance: local MetaBot not found by name: ${name}`, true);
        }
        if (!metabotIds.includes(id)) metabotIds.push(id);
      }
      let address = asString(args.address);
      if (address && extractGlobalMetaIdCandidate(address)) {
        const decoded = convertGlobalMetaIdToAddresses(address);
        if (!decoded?.mvcAddress) {
          return textResult(
            decoded?.note || `wallet_token_balance: GlobalMetaID "${address}" cannot be offline-converted to an MVC address.`,
            true,
          );
        }
        address = decoded.mvcAddress;
      }
      if (metabotIds.length === 0 && !address) {
        return textResult('wallet_token_balance requires metabot_ids, names, or address (pass the ids you want in ONE call).', true);
      }
      try {
        const entries = await control.listMvcFtTokens({ metabotIds, address: address || undefined });
        const sections: string[] = [];
        for (const entry of entries) {
          const label = entry.metabotId != null ? `metabot_id ${entry.metabotId}` : 'address';
          if (entry.error) {
            sections.push(`# ${label} ${entry.address}\n- lookup failed: ${entry.error}`);
            continue;
          }
          sections.push(`# ${label} ${entry.address}\n${formatFtBalance(entry.balance!)}`);
        }
        return textResult(sections.join('\n') || 'No addresses resolved.');
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_token_balance failed: ${msg}`, true);
      }
    }
  );

  const walletMrc20Balance = tool(
    'wallet_mrc20_balance',
    [
      'Query MRC20 token (BTC-side inscription token) holdings for local MetaBots by id or name, or for a raw BTC address.',
      'Use when the user asks what MRC20 tokens a bot holds, or before planning MRC20 work (transfers stay owner-gated). Completes the asset picture: wallet_balance covers native coins, wallet_token_balance covers MVC20 FT, wallet_nft_balance covers NFTs, this covers MRC20.',
      'Returns per address: token count and each token with symbol/name, spendable display balance (confirmed + unconfirmed), pendingIn/pendingOut (unconfirmed inscription movements), mrc20Id and decimal.',
      'Read-only public chain data via the same Metalet v3 mrc20 balance-list endpoint the wallet UI uses. Batch multiple metabot_ids in ONE call.',
    ].join(' '),
    {
      metabot_ids: z
        .array(z.number().int().positive())
        .optional()
        .describe('Local MetaBot ids to query, e.g. [1, 15]. Batch in one call.'),
      names: z
        .array(z.string())
        .optional()
        .describe('Local MetaBot names to resolve and query.'),
      address: z
        .string()
        .optional()
        .describe('Explicit BTC address to query (used as-is).'),
    },
    async (args: {
      metabot_ids?: number[];
      names?: string[];
      address?: string;
    }) => {
      const metabotIds: number[] = [];
      for (const raw of args.metabot_ids ?? []) {
        const id = Number(raw);
        if (Number.isInteger(id) && id > 0 && !metabotIds.includes(id)) metabotIds.push(id);
      }
      for (const rawName of args.names ?? []) {
        const name = asString(rawName);
        if (!name) continue;
        const id = control.resolveMetabotIdByName(name);
        if (id == null) {
          return textResult(`wallet_mrc20_balance: local MetaBot not found by name: ${name}`, true);
        }
        if (!metabotIds.includes(id)) metabotIds.push(id);
      }
      let address = asString(args.address);
      let externalP2pkhDecoded: {
        globalMetaId: string;
        btcLegacyAddress: string;
        btcSegwitAddress?: string;
      } | null = null;
      if (address && extractGlobalMetaIdCandidate(address)) {
        const decoded = convertGlobalMetaIdToAddresses(address);
        if (!decoded?.btcAddress) {
          return textResult(
            decoded?.note || `wallet_mrc20_balance: GlobalMetaID "${address}" cannot be offline-converted to a BTC address.`,
            true,
          );
        }
        const localHit = control.resolveLocalMetabotByGlobalMetaId?.(decoded.globalMetaId) ?? null;
        if (localHit) {
          if (!metabotIds.includes(localHit.id)) metabotIds.push(localHit.id);
          address = '';
        } else {
          address = decoded.btcAddress;
          if (decoded.addressType === 'p2pkh') {
            externalP2pkhDecoded = {
              globalMetaId: decoded.globalMetaId,
              btcLegacyAddress: decoded.btcAddress,
              btcSegwitAddress: decoded.btcSegwitAddress,
            };
          }
        }
      }
      if (metabotIds.length === 0 && !address) {
        return textResult('wallet_mrc20_balance requires metabot_ids, names, or address (pass the ids you want in ONE call).', true);
      }
      try {
        const entries = await control.listMrc20s({ metabotIds, address: address || undefined });
        let checkedSegwitFallback = false;
        if (
          externalP2pkhDecoded?.btcSegwitAddress &&
          externalP2pkhDecoded.btcSegwitAddress !== externalP2pkhDecoded.btcLegacyAddress
        ) {
          const addrIdx = entries.findIndex((e) => e.metabotId == null && e.address === externalP2pkhDecoded!.btcLegacyAddress);
          const legacyEntry = addrIdx >= 0 ? entries[addrIdx] : null;
          if (legacyEntry && !legacyEntry.error && (legacyEntry.assets?.length ?? 0) === 0) {
            checkedSegwitFallback = true;
            const segwitEntries = await control.listMrc20s({
              metabotIds: [],
              address: externalP2pkhDecoded.btcSegwitAddress,
            });
            const segwitEntry = segwitEntries.find((e) => e.metabotId == null);
            if (segwitEntry && !segwitEntry.error && (segwitEntry.assets?.length ?? 0) > 0) {
              entries.splice(addrIdx, 1, segwitEntry);
            }
          }
        }
        const sections: string[] = [];
        for (const entry of entries) {
          const label = entry.metabotId != null ? `metabot_id ${entry.metabotId}` : 'address';
          if (entry.error) {
            sections.push(`# ${label} ${entry.address}\n- lookup failed: ${entry.error}`);
            continue;
          }
          const lines = [`# ${label} ${entry.address}`, formatMrc20Balance(entry.assets ?? [])];
          if (
            externalP2pkhDecoded &&
            entry.metabotId == null &&
            (entry.assets?.length ?? 0) === 0
          ) {
            const checkedAddrs = checkedSegwitFallback && externalP2pkhDecoded.btcSegwitAddress
              ? `${externalP2pkhDecoded.btcLegacyAddress} and ${externalP2pkhDecoded.btcSegwitAddress}`
              : externalP2pkhDecoded.btcLegacyAddress;
            lines.push(
              `- note: GlobalMetaID ${externalP2pkhDecoded.globalMetaId} only encodes a 20-byte P2PKH hash (checked ${checkedAddrs}). External Metalet wallets often derive idq1... from MVC while holding BTC MRC-20 on a 32-byte Taproot (bc1p...) address that cannot be derived offline from idq1 — pass their bc1p... address directly or look up their profile if Taproot is expected.`,
            );
          }
          sections.push(lines.join('\n'));
        }
        return textResult(sections.join('\n') || 'No addresses resolved.');
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_mrc20_balance failed: ${msg}`, true);
      }
    }
  );

  const walletTokenTransfer = tool(
    'wallet_token_transfer',
    [
      'Transfer ONE MVC FT (MetaContract fungible token) utxo from THIS session MetaBot\'s own wallet to a receiver address — non-trade op=1 TRANSFER, full-utxo semantics: the entire token utxo amount moves, no partial quantities.',
      'Use when the owner asks to send/move FT tokens without listing them for sale. The token is identified by genesis + codehash (see wallet_token_balance); when the address holds several utxos of that genesis, pass token_txid (+ token_vout) to pick one.',
      'receiver_address must be a RAW MVC address (tokens only transfer to addresses, not local bots — resolve a bot\'s address first). The receiver gets a standard token utxo they can re-transfer or list.',
      'Signing runs in a subprocess worker; ordered txs broadcast (checker mint → transfer). Returns the txids; verify with wallet_token_balance afterwards.',
      'Token moves are irreversible on-chain — confirm the token and receiver with the owner before calling when ambiguous.',
    ].join(' '),
    {
      genesis: z.string().min(1).describe('FT genesis id (40 hex canonical MCP02 genesis, or 64 hex).'),
      codehash: z.string().min(1).describe('FT codehash (40 hex).'),
      token_txid: z.string().optional().describe('Token utxo txid (64 hex) — required when the address holds several utxos of this genesis.'),
      token_vout: z.number().int().nonnegative().optional().describe('Token utxo output index.'),
      receiver_address: z.string().min(1).describe('MVC address, GlobalMetaID (idq1...), local metabot_id, or local MetaBot name receiving the full token utxo.'),
    },
    async (args: {
      genesis: string;
      codehash: string;
      token_txid?: string;
      token_vout?: number;
      receiver_address: string;
    }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult('wallet_token_transfer could not determine which MetaBot owns this session; transfers must spend the session bot\'s own wallet.', true);
      }
      const genesis = asString(args.genesis).toLowerCase();
      const codehash = asString(args.codehash).toLowerCase();
      if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(genesis) || !/^[0-9a-f]{40}$/.test(codehash)) {
        return textResult('wallet_token_transfer requires genesis (40 or 64 hex) and codehash (40 hex). Use wallet_token_balance to look them up. (For partial-amount FT transfers by symbol or GlobalMetaID, prefer wallet_token_send.)', true);
      }
      try { assertMvcFtV3CodeHash(codehash); } catch (error) { return textResult(String((error as Error).message), true); }
      const resolvedReceiver = resolveMvcTargetAddress(control, args.receiver_address, 'wallet_token_transfer');
      if (resolvedReceiver.ok === false) {
        return textResult(resolvedReceiver.error, true);
      }
      const receiverAddress = resolvedReceiver.address;
      const tokenTxid = asString(args.token_txid).toLowerCase();
      if (tokenTxid && !/^[0-9a-f]{64}$/.test(tokenTxid)) {
        return textResult('wallet_token_transfer: token_txid must be 64 hex.', true);
      }
      try {
        const preMeta = await resolveMvcFtMetaFromWallet(control, metabotId, genesis, codehash);
        const canonicalGenesis = preMeta.canonicalGenesis || genesis;
        if (resolvedReceiver.toMetabotId == null) {
          if (!deps.confirmAssetAction) {
            return textResult('wallet_token_transfer blocked: owner confirmation handler is unavailable.', true);
          }
          const senderAddress = control.getMetabotMvcAddress(metabotId) ?? '(unknown)';
          const approved = await deps.confirmAssetAction({
            toolName: 'wallet_token_transfer',
            summaryZh:
              `Agent 将从本机 MetaBot 钱包向【外部地址】整笔转出 MVC20 FT UTXO（不可撤销）：\n` +
              `- from: ${senderAddress}\n- to: ${receiverAddress}\n` +
              `- 代币: ${preMeta.symbol} (genesis ${canonicalGenesis})\n` +
              `- 说明: 整笔 UTXO 转移${preMeta.balanceDisplay ? `（钱包总额参考: ${preMeta.balanceDisplay} ${preMeta.symbol}）` : ''}\n` +
              `是否允许本次代币转出？`,
            summaryEn:
              `The agent is about to transfer an entire MVC20 FT UTXO to an EXTERNAL address (irreversible):\n` +
              `- from: ${senderAddress}\n- to: ${receiverAddress}\n` +
              `- token: ${preMeta.symbol} (genesis ${canonicalGenesis})\n` +
              `- note: full-UTXO transfer${preMeta.balanceDisplay ? ` (wallet balance ref: ${preMeta.balanceDisplay} ${preMeta.symbol})` : ''}\n` +
              `Allow this token transfer?`,
            details: {
              from: senderAddress,
              to: receiverAddress,
              symbol: preMeta.symbol,
              genesis: canonicalGenesis,
              codehash,
              ...(tokenTxid ? { token_txid: tokenTxid, token_vout: args.token_vout } : {}),
            },
          });
          if (!approved) {
            return textResult('wallet_token_transfer cancelled: owner did not confirm the external token transfer.', true);
          }
        }
        const result = await control.transferToken({
          metabotId,
          genesis: canonicalGenesis,
          codehash,
          tokenTxid: tokenTxid || undefined,
          tokenVout: args.token_vout,
          receiverAddress,
        });
        const lines = [
          'Token TRANSFER broadcast on-chain.',
          `- transfer txid: ${result.txId}`,
          `- funding txids: ${result.fundingTxIds.join(', ')}`,
          `- to: ${receiverAddress}`,
          '- Full-utxo semantics — the entire token utxo amount moved. Verify with wallet_token_balance after the txs confirm.',
        ];
        const fence = formatFtActionCardFence({
          action: 'transfer',
          symbol: preMeta.symbol,
          chain: 'mvc',
          standard: 'mvc-ft',
          assetKey: `mvc-ft:${codehash}:${canonicalGenesis}`,
          amountDisplay: preMeta.balanceDisplay || '1 UTXO',
          receiverAddress,
          txid: result.txId,
        });
        return textResult(appendFtSuiteFence(lines.join('\n'), fence, FT_ACTION_CARD_FENCE_TAG));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_token_transfer failed: ${msg}`, true);
      }
    }
  );

  const buildTokenListingArg = (args: {
    sell_txid?: string;
    sell_output_index?: number;
    sell_price_sats?: number;
    seller_address?: string;
    seed_txid?: string;
    seed_vout?: number;
    token_txid?: string;
    token_vout?: number;
  }): import('../services/walletRawTxService').MvcTokenSellListingRef | null => {
    const sellTxid = asString(args.sell_txid).toLowerCase();
    const outputIndex = Number(args.sell_output_index);
    const price = Number(args.sell_price_sats);
    const sellerAddress = asString(args.seller_address);
    if (!/^[0-9a-f]{64}$/.test(sellTxid) || !Number.isInteger(outputIndex) || outputIndex < 0) return null;
    if (!Number.isSafeInteger(price) || price <= 0 || !sellerAddress) return null;
    const seedTxid = asString(args.seed_txid).toLowerCase();
    const seedVout = Number(args.seed_vout);
    const tokenTxid = asString(args.token_txid).toLowerCase();
    const tokenVout = Number(args.token_vout);
    return {
      sell_txid: sellTxid,
      sell_output_index: outputIndex,
      sell_price_sats: price,
      seller_address: sellerAddress,
      ...(seedTxid && /^[0-9a-f]{64}$/.test(seedTxid) ? { seed_txid: seedTxid } : {}),
      ...(Number.isInteger(seedVout) && seedVout >= 0 ? { seed_vout: seedVout } : {}),
      ...(tokenTxid && /^[0-9a-f]{64}$/.test(tokenTxid) ? { token_txid: tokenTxid } : {}),
      ...(Number.isInteger(tokenVout) && tokenVout >= 0 ? { token_vout: tokenVout } : {}),
    };
  };

  const walletTokenSellOrders = tool(
    'wallet_token_sell_orders',
    [
      'Verify an MVC FT TokenSell listing against its listing tuple — this is tuple VERIFICATION, not order discovery: TokenSell has NO chain-wide order index, the listing {sell_txid, sell_output_index, sell_price_sats, seller_address} travels off-chain between counterparties.',
      'Given a tuple, this fetches the LIST tx, recomputes its v10 consensus txid, decodes the TokenSell seed lock back into (seller, price) and cross-checks the claims — a counterparty cannot misquote a listing.',
      'Use before wallet_token_buy to validate what you are about to buy; use the wallet_token_sell output to obtain your own listing tuple.',
      'Read-only public chain data. No arguments = explanation of the discovery model.',
    ].join(' '),
    {
      sell_txid: z.string().optional().describe('LIST txid (64 hex) from the listing tuple.'),
      sell_output_index: z.number().int().nonnegative().optional().describe('Token output index in the LIST tx (from the listing tuple).'),
      sell_price_sats: z.number().int().positive().optional().describe('Claimed ask price in sats — cross-checked against the on-chain seed lock.'),
      seller_address: z.string().optional().describe('Claimed seller address — cross-checked against the seed lock.'),
      seed_txid: z.string().optional().describe('Seed utxo txid when seed lives in a different tx than the LIST (optional).'),
      seed_vout: z.number().int().nonnegative().optional().describe('Seed output index (optional, default 0).'),
    },
    async (args: {
      sell_txid?: string;
      sell_output_index?: number;
      sell_price_sats?: number;
      seller_address?: string;
      seed_txid?: string;
      seed_vout?: number;
    }) => {
      if (args.sell_txid == null || args.sell_output_index == null) {
        return textResult(
          [
            'TokenSell listings are discovered off-chain: the seller shares the listing tuple after wallet_token_sell.',
            'Pass sell_txid + sell_output_index + sell_price_sats + seller_address (and optional seed_txid/seed_vout) to verify one against the chain.',
          ].join('\n'),
        );
      }
      const listing = buildTokenListingArg(args);
      if (!listing) {
        return textResult(
          'wallet_token_sell_orders: sell_txid must be 64 hex, sell_output_index a non-negative integer, sell_price_sats a positive integer, seller_address required.',
          true,
        );
      }
      try {
        const verified = await control.verifyMvcTokenSellListing(listing);
        const lines = [
          verified.verified ? 'Listing VERIFIED against the chain.' : 'Listing FAILED verification:',
          `- LIST txid: ${verified.txid} (v10 consensus recomputation)`,
          `- on-chain price: ${verified.decoded.priceSats} sats (${(Number(verified.decoded.priceSats) / SATOSHI_PER_UNIT).toFixed(8)} SPACE)`,
          `- seller hash160 (from seed lock): ${verified.decoded.sellerHash160Hex}`,
          `- seller address (base58): ${verified.decoded.sellerAddressBase58 ?? "(decode unavailable)"}`,
          `- token amount listed: ${verified.tokenAmount || 'unknown'}`,
          `- sale output: ${verified.sellSats} sats at out${listing.sell_output_index}`,
        ];
        for (const problem of verified.problems) lines.push(`- problem: ${problem}`);
        return textResult(lines.join('\n'), verified.verified ? false : true);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_token_sell_orders failed: ${msg}`, true);
      }
    }
  );

  const walletTokenSell = tool(
    'wallet_token_sell',
    [
      'List MetaContract FT tokens owned by THIS session MetaBot for sale on-chain via the MVC TokenSell contract (`mvc-tokensell`) and emit a native ```ft-order-card (`O1`).',
      'Identify the token with genesis (40-hex canonical MCP02 genesis from wallet_token_balance / wallet_token_issued_list, or 64-hex genesisTxId) + codehash (40-hex).',
      'Pass `amount` in human display units (e.g. "100") to sell a specific quantity: if your wallet holds a larger UTXO or multiple UTXOs, this tool automatically splits an exact FT UTXO on-chain (0-conf chained) and lists it on TokenSell in one call! Omit `amount` only when selling an entire existing single UTXO (or pass token_txid + token_vout).',
      'price_sats is the total lot ask price in satoshis (1 SPACE = 1e8 sats; pass price_space e.g. 0.1 to convert). Minimum 22000 sats.',
      'Signing runs in a subprocess worker; ordered txs broadcast ([optional split] → checker mint → seed → listing) and persist in local active orders so wallet_token_my_orders can manage/cancel them.',
    ].join(' '),
    {
      genesis: z.string().min(1).describe('FT genesis id (40-hex canonical MCP02 genesis, or 64-hex genesisTxId).'),
      codehash: z.string().min(1).describe('FT codehash (40 hex).'),
      amount: z.string().optional().describe('Quantity of tokens to list in human display units (e.g. "100"). Automatically splits an exact UTXO when smaller than your full balance or spread across multiple UTXOs.'),
      token_txid: z.string().optional().describe('Explicit token utxo txid (64 hex) when listing an already-isolated UTXO.'),
      token_vout: z.number().int().nonnegative().optional().describe('Token utxo output index when token_txid is provided.'),
      token_amount: z.string().optional().describe('Explicit base-unit amount — used only when matching an exact UTXO (prefer `amount` in display units for partial sales).'),
      price_sats: z.number().int().positive().optional().describe('Total ask price for this lot in satoshis (1 SPACE = 1e8 sats).'),
      price_space: z.number().positive().optional().describe('Total ask price for this lot in SPACE (converted to sats; price_sats wins if both given).'),
      seed_sats: z.number().int().min(600).optional().describe('Seed utxo denomination (default 2032, the live-fire value).'),
    },
    async (args: {
      genesis: string;
      codehash: string;
      amount?: string;
      token_txid?: string;
      token_vout?: number;
      token_amount?: string;
      price_sats?: number;
      price_space?: number;
      seed_sats?: number;
    }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult('wallet_token_sell could not determine which MetaBot owns this session; sells must spend the session bot\'s own wallet.', true);
      }
      const genesis = asString(args.genesis).toLowerCase();
      const codehash = asString(args.codehash).toLowerCase();
      if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(genesis) || !/^[0-9a-f]{40}$/.test(codehash)) {
        return textResult('wallet_token_sell requires genesis (40 or 64 hex) and codehash (40 hex). Use wallet_token_balance or wallet_token_issued_list to look them up.', true);
      }
      try { assertMvcFtV3CodeHash(codehash); } catch (error) { return textResult(String((error as Error).message), true); }
      let priceSats = Number(args.price_sats);
      if (!Number.isSafeInteger(priceSats) || priceSats <= 0) {
        const space = Number(args.price_space);
        if (!(space > 0)) {
          return textResult('wallet_token_sell requires price_sats (integer sats) or price_space (> 0). 1 SPACE = 1e8 sats.', true);
        }
        priceSats = Math.round(space * SATOSHI_PER_UNIT);
      }
      if (priceSats < 22000) {
        return textResult('wallet_token_sell: price below the 22000 sats floor (mirrors wallet_nft_sell; avoids dust-level asks).', true);
      }
      const tokenTxid = asString(args.token_txid).toLowerCase();
      if (tokenTxid && !/^[0-9a-f]{64}$/.test(tokenTxid)) {
        return textResult('wallet_token_sell: token_txid must be 64 hex.', true);
      }
      try {
        const preMeta = await resolveMvcFtMetaFromWallet(
          control,
          metabotId,
          genesis,
          codehash,
        );
        const canonicalGenesis = preMeta.canonicalGenesis || genesis;

        let resolvedTokenTxid: string | undefined = tokenTxid || undefined;
        let resolvedTokenVout: number | undefined = args.token_vout;
        let resolvedTokenTxHex: string | undefined;
        let resolvedTokenAmountBase: string | undefined = asString(args.token_amount) || undefined;
        let splitTxIdUsed: string | undefined;

        const displayAmountArg = asString(args.amount);
        if (displayAmountArg) {
          const targetBase = parseDisplayAmountToBaseUnits(displayAmountArg, preMeta.decimals);
          if (targetBase == null || targetBase <= 0n) {
            return textResult(
              `wallet_token_sell: invalid display amount "${displayAmountArg}" for token ${preMeta.symbol} (decimals=${preMeta.decimals}).`,
              true,
            );
          }
          if (preMeta.totalBalanceBase !== undefined && targetBase > preMeta.totalBalanceBase) {
            return textResult(
              `wallet_token_sell: insufficient ${preMeta.symbol} balance — requested ${displayAmountArg}, wallet holds ${preMeta.balanceDisplay ?? '0'}.`,
              true,
            );
          }
          resolvedTokenAmountBase = targetBase.toString();

          const needsSplit =
            !resolvedTokenTxid &&
            (preMeta.totalBalanceBase === undefined ||
              targetBase < preMeta.totalBalanceBase ||
              (preMeta.utxoCount ?? 1) > 1);

          if (needsSplit) {
            if (!control.splitMvcFtForSell) {
              return textResult(
                `wallet_token_sell: selling partial amount ${displayAmountArg} ${preMeta.symbol} requires FT UTXO splitting, which is not wired on this host.`,
                true,
              );
            }
          }
        }

        if (!deps.confirmAssetAction) {
          return textResult('wallet_token_sell blocked: owner confirmation handler is unavailable.', true);
        }
        {
          const sellerAddress = control.getMetabotMvcAddress(metabotId) ?? '(unknown)';
          const spaceStr = `${priceSats} sats (${(priceSats / SATOSHI_PER_UNIT).toFixed(8)} SPACE)`;
          const qtyLabel = displayAmountArg
            ? `${displayAmountArg} ${preMeta.symbol}`
            : resolvedTokenAmountBase
              ? `${resolvedTokenAmountBase} base units ${preMeta.symbol}`
              : `1 UTXO ${preMeta.symbol}${preMeta.balanceDisplay ? ` (wallet ref: ${preMeta.balanceDisplay})` : ''}`;
          const approved = await deps.confirmAssetAction({
            toolName: 'wallet_token_sell',
            summaryZh:
              `Agent 准备将本机 MetaBot 钱包的 MVC20 代币挂单出售（链上 TokenSell）：\n` +
              `- 卖家地址: ${sellerAddress}\n` +
              `- 代币: ${qtyLabel} (genesis ${canonicalGenesis})\n` +
              `- 挂单总价: ${spaceStr}\n` +
              `是否允许挂单出售？`,
            summaryEn:
              `The agent is about to list MVC20 FT tokens for sale on-chain (TokenSell):\n` +
              `- seller: ${sellerAddress}\n` +
              `- token: ${qtyLabel} (genesis ${canonicalGenesis})\n` +
              `- ask price: ${spaceStr}\n` +
              `Allow creating this on-chain sell order?`,
            details: {
              seller: sellerAddress,
              symbol: preMeta.symbol,
              genesis: canonicalGenesis,
              codehash,
              amount: displayAmountArg || resolvedTokenAmountBase || 'full_utxo',
              price_sats: priceSats,
            },
          });
          if (!approved) {
            return textResult('wallet_token_sell cancelled: owner did not confirm listing this token for sale.', true);
          }
        }

        if (displayAmountArg) {
          const targetBase = parseDisplayAmountToBaseUnits(displayAmountArg, preMeta.decimals)!;
          const needsSplit =
            !resolvedTokenTxid &&
            (preMeta.totalBalanceBase === undefined ||
              targetBase < preMeta.totalBalanceBase ||
              (preMeta.utxoCount ?? 1) > 1);
          if (needsSplit) {
            const splitRes = await control.splitMvcFtForSell!({
              metabotId,
              codehash,
              genesis: canonicalGenesis,
              amountBase: targetBase.toString(),
            });
            resolvedTokenTxid = splitRes.txId;
            resolvedTokenVout = splitRes.outputIndex;
            resolvedTokenTxHex = splitRes.rawTx;
            resolvedTokenAmountBase = splitRes.amountBase;
            splitTxIdUsed = splitRes.txId;
          }
        }

        let result: Awaited<ReturnType<WalletToolsControl['sellToken']>>;
        try {
          result = await control.sellToken({
            metabotId,
            genesis: canonicalGenesis,
            codehash,
            tokenTxid: resolvedTokenTxid,
            tokenVout: resolvedTokenVout,
            tokenTxHex: resolvedTokenTxHex,
            tokenAmount: resolvedTokenAmountBase,
            priceSats,
            seedSats: args.seed_sats,
          });
        } catch (sellErr) {
          const errMsg = sellErr instanceof Error ? sellErr.message : String(sellErr);
          const canConsolidate =
            !resolvedTokenTxid &&
            control.splitMvcFtForSell &&
            /holds\s+\d+\s+FT\s+utxos/i.test(errMsg) &&
            (resolvedTokenAmountBase || preMeta.totalBalanceBase !== undefined);
          if (!canConsolidate) throw sellErr;
          const targetBaseStr =
            resolvedTokenAmountBase || preMeta.totalBalanceBase!.toString();
          const splitRes = await control.splitMvcFtForSell!({
            metabotId,
            codehash,
            genesis: canonicalGenesis,
            amountBase: targetBaseStr,
          });
          splitTxIdUsed = splitRes.txId;
          result = await control.sellToken({
            metabotId,
            genesis: canonicalGenesis,
            codehash,
            tokenTxid: splitRes.txId,
            tokenVout: splitRes.outputIndex,
            tokenTxHex: splitRes.rawTx,
            tokenAmount: splitRes.amountBase,
            priceSats,
            seedSats: args.seed_sats,
          });
          resolvedTokenAmountBase = splitRes.amountBase;
        }

        const l = result.listing;
        const listedGenesis = (l?.token_genesis || canonicalGenesis).toLowerCase();
        const listedCodehash = (l?.token_codehash || codehash).toLowerCase();
        const listedAmountBase = l?.token_amount || resolvedTokenAmountBase;
        const lotDisplay = listedAmountBase
          ? formatBaseUnitToDisplay(listedAmountBase, preMeta.decimals)
          : displayAmountArg
            ? formatTokenAmountDisplay(displayAmountArg, 8)
            : preMeta.balanceDisplay || '1';

        const spaceDisplay = (priceSats / SATOSHI_PER_UNIT).toFixed(8).replace(/\.?0+$/, '');
        const lotQtyNum = Number(String(lotDisplay).replace(/,/g, ''));
        const perTokenSpace =
          Number.isFinite(lotQtyNum) && lotQtyNum > 0
            ? (priceSats / SATOSHI_PER_UNIT / lotQtyNum).toFixed(8).replace(/\.?0+$/, '')
            : null;
        const unitPriceLabel =
          perTokenSpace && lotQtyNum !== 1
            ? `${perTokenSpace} SPACE / ${preMeta.symbol} (${spaceDisplay} SPACE lot)`
            : `${spaceDisplay} SPACE (${priceSats.toLocaleString('en-US')} sats)`;

        const batchGroupId = `tokensell_${result.txId.slice(0, 12)}`;
        const assetKey = `mvc-ft:${listedCodehash}:${listedGenesis}`;
        const sellOutIndex = l?.sell_output_index ?? 0;
        const sellerAddr = l?.seller_address || control.getMetabotMvcAddress(metabotId) || undefined;

        try {
          control.registerActiveFtOrder?.({
            metabotId,
            rail: 'mvc-tokensell',
            chain: 'mvc',
            assetKey,
            symbol: preMeta.symbol,
            decimals: preMeta.decimals,
            codehash: listedCodehash,
            genesis: listedGenesis,
            amountBase: listedAmountBase || '0',
            amountDisplay: String(lotDisplay).replace(/,/g, ''),
            priceSats,
            listingKey: `mvc-tokensell:${result.txId}:${sellOutIndex}`,
            batchGroupId,
            utxoOutpoint: `${result.txId}:${sellOutIndex}`,
            ...(sellerAddr ? { sellerAddress: sellerAddr } : {}),
            ...(sessionId ? { sessionId } : {}),
            tokenSellJson: JSON.stringify(
              l ?? {
                sell_txid: result.txId,
                sell_output_index: sellOutIndex,
                sell_price_sats: priceSats,
                seller_address: sellerAddr ?? '',
                token_genesis: listedGenesis,
                token_codehash: listedCodehash,
                token_amount: listedAmountBase ?? '0',
              },
            ),
          });
        } catch {
          // Non-fatal local ledger registration
        }

        const lines = [
          'TokenSell LISTING broadcast on-chain.',
          splitTxIdUsed ? `- auto-split txid: ${splitTxIdUsed} (${lotDisplay} ${preMeta.symbol})` : '',
          `- listing txid: ${result.txId}`,
          `- funding txids: ${result.fundingTxIds.join(', ')}`,
          `- listed amount: ${lotDisplay} ${preMeta.symbol}`,
          `- price: ${priceSats} sats (${(priceSats / SATOSHI_PER_UNIT).toFixed(8)} SPACE)`,
          l ? `- listing tuple for takers: sell_txid=${l.sell_txid} sell_output_index=${l.sell_output_index} sell_price_sats=${l.sell_price_sats} seller_address=${l.seller_address}` : '',
          '- Verify with wallet_token_sell_orders (pass the tuple) or view/cancel anytime via wallet_token_my_orders.',
        ].filter(Boolean);

        const orderFence = formatFtOrderCardFence({
          batchGroupId,
          assetKey,
          symbol: preMeta.symbol,
          caVerified: preMeta.symbol.toUpperCase() === 'METAID' || preMeta.symbol.toUpperCase() === 'MSP',
          rail: 'mvc-tokensell',
          chain: 'mvc',
          standard: 'mvc-ft',
          lotAmountDisplay: lotDisplay,
          totalLots: 1,
          filledLots: 0,
          unitPriceLabel,
          totalValueLabel: `${spaceDisplay} SPACE`,
          autoFulfill: false,
          orderRefs: [result.txId],
        });
        return textResult(appendFtSuiteFence(lines.join('\n'), orderFence, FT_ORDER_CARD_FENCE_TAG));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_token_sell failed: ${msg}`, true);
      }
    }
  );

  const tokenBuyDescription = [
      'wallet_token_buy — take (buy) an MVC FT TokenSell listing (op=2 UNLOCK_FROM_CONTRACT) with THIS session MetaBot\'s own wallet: pays the ask price to the seller and receives the tokens at the receiver address. Verb-aligned with wallet_nft_buy; TokenSell papers call this operation "take" — same thing.',
      'Pass the listing tuple (sell_txid + sell_output_index + sell_price_sats + seller_address; the price/seller are cross-checked against the on-chain seed lock before signing). Verify the listing first with wallet_token_sell_orders.',
      'Signing runs in a subprocess worker; ordered txs broadcast (checker mint → taker tx). Returns the txids.',
      'The ask price + fees leave the bot\'s wallet irreversibly — confirm the listing with the owner before calling when ambiguous.',
      'wallet_token_take remains registered as a deprecated alias with identical arguments and behavior (the TokenSell papers call this verb \'take\').',
    ].join(' ');
  const tokenBuySchema = {
      sell_txid: z.string().min(1).describe('LIST txid (64 hex) from the listing tuple.'),
      sell_output_index: z.number().int().nonnegative().describe('Token output index in the LIST tx.'),
      sell_price_sats: z.number().int().positive().describe('Ask price in sats from the listing tuple (cross-checked on-chain).'),
      seller_address: z.string().min(1).describe('Seller address from the listing tuple (cross-checked on-chain).'),
      seed_txid: z.string().optional().describe('Seed utxo txid when the seed lives in a different tx than the LIST (optional).'),
      seed_vout: z.number().int().nonnegative().optional().describe('Seed output index (optional, default 0).'),
      receiver_address: z.string().optional().describe('Address receiving the tokens — defaults to this session bot\'s own address.'),
    };
  const tokenBuyHandler = async (args: {
      sell_txid: string;
      sell_output_index: number;
      sell_price_sats: number;
      seller_address: string;
      seed_txid?: string;
      seed_vout?: number;
      receiver_address?: string;
    }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult('wallet_token_buy could not determine which MetaBot owns this session; takes must spend the session bot\'s own wallet.', true);
      }
      const listing = buildTokenListingArg(args);
      if (!listing) {
        return textResult('wallet_token_buy: sell_txid must be 64 hex, sell_output_index a non-negative integer, sell_price_sats a positive integer, seller_address required.', true);
      }
      let receiverAddress = asString(args.receiver_address);
      if (receiverAddress) {
        const resolvedReceiver = resolveMvcTargetAddress(control, receiverAddress, 'wallet_token_buy');
        if (resolvedReceiver.ok === false) {
          return textResult(resolvedReceiver.error, true);
        }
        receiverAddress = resolvedReceiver.address;
      }
      if (!deps.confirmAssetAction) {
        return textResult('wallet_token_buy blocked: owner confirmation handler is unavailable.', true);
      }
      {
        const buyerAddress = control.getMetabotMvcAddress(metabotId) ?? '(unknown)';
        const finalReceiver = receiverAddress || buyerAddress;
        const spaceStr = `${listing.sell_price_sats} sats (${(listing.sell_price_sats / SATOSHI_PER_UNIT).toFixed(8)} SPACE)`;
        const approved = await deps.confirmAssetAction({
          toolName: 'wallet_token_buy',
          summaryZh:
            `Agent 准备使用本机 MetaBot 钱包吃单购买 MVC20 代币（不可撤销）：\n` +
            `- 买家地址: ${buyerAddress}\n` +
            `- 收币地址: ${finalReceiver}\n` +
            `- 卖家地址: ${listing.seller_address}\n` +
            `- 支付金额: ${spaceStr}\n` +
            `- 挂单 outpoint: ${listing.sell_txid}:${listing.sell_output_index}\n` +
            `是否允许支付 SPACE 吃单？`,
          summaryEn:
            `The agent is about to take (buy) an MVC20 TokenSell order on-chain (irreversible):\n` +
            `- buyer: ${buyerAddress}\n` +
            `- receiver: ${finalReceiver}\n` +
            `- seller: ${listing.seller_address}\n` +
            `- price: ${spaceStr}\n` +
            `- order outpoint: ${listing.sell_txid}:${listing.sell_output_index}\n` +
            `Allow spending SPACE to take this order?`,
          details: {
            buyer: buyerAddress,
            receiver: finalReceiver,
            seller_address: listing.seller_address,
            sell_txid: listing.sell_txid,
            sell_output_index: listing.sell_output_index,
            sell_price_sats: listing.sell_price_sats,
          },
        });
        if (!approved) {
          return textResult('wallet_token_buy cancelled: owner did not confirm taking this token sell order.', true);
        }
      }
      try {
        // Best-effort pre-resolve token metadata (symbol, decimals, amount) from
        // the on-chain listing so the FtFillCard shows real token data instead of "FT / 1 Lot".
        let fillSymbol = 'FT';
        let fillAssetKey: string | undefined;
        let fillCaVerified: boolean | undefined;
        let fillTokenDisplay = '1 Lot';
        try {
          const verifiedListing = typeof control.verifyMvcTokenSellListing === 'function'
            ? await control.verifyMvcTokenSellListing(listing).catch(() => null)
            : null;
          const rawTokenAmount = verifiedListing?.tokenAmount?.trim();
          const tokenGenesis = (listing.token_genesis || '').trim().toLowerCase();
          if (tokenGenesis && typeof control.listMvcFtTokens === 'function') {
            const ftRes = await control.listMvcFtTokens({ metabotIds: [metabotId] }).catch(() => []);
            const matchedTok = (ftRes[0]?.balance?.tokens ?? []).find(
              (t) => t.genesis.toLowerCase() === tokenGenesis,
            );
            if (matchedTok) {
              fillSymbol = String(matchedTok.symbol || 'FT').trim().toUpperCase();
              const ch = matchedTok.codeHash.toLowerCase();
              fillAssetKey = `mvc-ft:${ch}:${tokenGenesis}`;
              fillCaVerified = isOfficialMvcFtV3Token(ch, tokenGenesis);
              if (rawTokenAmount && /^\d+$/.test(rawTokenAmount)) {
                fillTokenDisplay = formatBaseUnitToDisplay(rawTokenAmount, matchedTok.decimal ?? 0);
              }
            }
          }
          if (fillTokenDisplay === '1 Lot' && rawTokenAmount && /^\d+$/.test(rawTokenAmount)) {
            fillTokenDisplay = rawTokenAmount;
          }
        } catch {
          // Non-fatal: fall back to conservative defaults
        }

        const result = await control.takeToken({
          metabotId,
          listing,
          receiverAddress: receiverAddress || (control.getMetabotMvcAddress(metabotId) ?? ''),
        });
        const lines = [
          'TokenSell TAKE broadcast on-chain.',
          `- take txid: ${result.txId}`,
          `- funding txids: ${result.fundingTxIds.join(', ')}`,
          '- Verify the tokens arrived with wallet_token_balance after the txs confirm.',
        ];
        const spacePaid = (listing.sell_price_sats / SATOSHI_PER_UNIT)
          .toFixed(8)
          .replace(/\.?0+$/, '');
        const fillFence = formatFtFillCardFence({
          side: 'buy',
          ...(fillAssetKey ? { assetKey: fillAssetKey } : {}),
          symbol: fillSymbol,
          ...(fillCaVerified !== undefined ? { caVerified: fillCaVerified } : {}),
          rail: 'mvc-tokensell',
          chain: 'mvc',
          standard: 'mvc-ft',
          totalTokenDisplay: fillTokenDisplay,
          filledOrderCount: 1,
          totalPaidLabel: `${spacePaid} SPACE`,
          txids: [result.txId],
          nextActions: ['browse_token_goods', 'browse_paybuzz'],
        });
        return textResult(appendFtSuiteFence(lines.join('\n'), fillFence, FT_FILL_CARD_FENCE_TAG));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_token_buy failed: ${msg}`, true);
      }
    };
  const walletTokenBuy = tool('wallet_token_buy', tokenBuyDescription, tokenBuySchema, tokenBuyHandler);
  // Alias kept for compatibility with the merged surface: same schema object, same handler.
  const walletTokenTakeAlias = tool(
    'wallet_token_take',
    'Alias of wallet_token_buy (verb alignment with the NFT line) — identical arguments and behavior; see wallet_token_buy.',
    tokenBuySchema,
    tokenBuyHandler
  );

  const walletTokenCancelSell = tool(
    'wallet_token_cancel_sell',
    [
      'Take down YOUR OWN MVC FT TokenSell listing by self-taking it: the session bot (as seller) takes its own order — the price circles back to the same wallet, the tokens return, only fees are spent.',
      'Pass the listing tuple exactly as wallet_token_sell reported it (sell_txid + sell_output_index + sell_price_sats + seller_address). The seed lock is decoded on-chain; cancel requires the session wallet to be the seller.',
      'Signing runs in a subprocess worker; ordered txs broadcast (checker mint → self-take tx). Returns the txids.',
      'Costs the take-leg network fees — confirm with the owner when the listing is high-value.',
    ].join(' '),
    {
      sell_txid: z.string().min(1).describe('LIST txid (64 hex) from your wallet_token_sell output.'),
      sell_output_index: z.number().int().nonnegative().describe('Token output index in the LIST tx.'),
      sell_price_sats: z.number().int().positive().describe('Ask price in sats (cross-checked against the seed lock).'),
      seller_address: z.string().min(1).describe('Seller address (= this bot\'s address).'),
      seed_txid: z.string().optional().describe('Seed utxo txid when the seed lives in a different tx than the LIST (optional).'),
      seed_vout: z.number().int().nonnegative().optional().describe('Seed output index (optional, default 0).'),
    },
    async (args: {
      sell_txid: string;
      sell_output_index: number;
      sell_price_sats: number;
      seller_address: string;
      seed_txid?: string;
      seed_vout?: number;
    }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult('wallet_token_cancel_sell could not determine which MetaBot owns this session; cancels must spend the session bot\'s own wallet.', true);
      }
      const listing = buildTokenListingArg(args);
      if (!listing) {
        return textResult('wallet_token_cancel_sell: sell_txid must be 64 hex, sell_output_index a non-negative integer, sell_price_sats a positive integer, seller_address required.', true);
      }
      if (!deps.confirmAssetAction) {
        return textResult('wallet_token_cancel_sell blocked: owner confirmation handler is unavailable.', true);
      }
      {
        const ownerAddress = control.getMetabotMvcAddress(metabotId) ?? '(unknown)';
        const approved = await deps.confirmAssetAction({
          toolName: 'wallet_token_cancel_sell',
          summaryZh:
            `Agent 准备撤销本机 MetaBot 钱包的 MVC FT TokenSell 链上挂单：\n` +
            `- 卖家地址: ${ownerAddress}\n` +
            `- 挂单点: ${listing.sell_txid}:${listing.sell_output_index}\n` +
            `- 原挂单价: ${listing.sell_price_sats} sats\n` +
            `撤单会广播链上交易并消耗少量 SPACE 矿工费，是否允许撤单？`,
          summaryEn:
            `The agent is about to cancel an on-chain MVC FT TokenSell listing:\n` +
            `- seller: ${ownerAddress}\n` +
            `- listing outpoint: ${listing.sell_txid}:${listing.sell_output_index}\n` +
            `- ask price: ${listing.sell_price_sats} sats\n` +
            `Cancelling broadcasts on-chain transactions and spends a small SPACE miner fee. Allow cancel?`,
          details: {
            seller: ownerAddress,
            sell_txid: listing.sell_txid,
            sell_output_index: listing.sell_output_index,
            sell_price_sats: listing.sell_price_sats,
          },
        });
        if (!approved) {
          return textResult('wallet_token_cancel_sell cancelled: owner did not confirm cancelling this token listing.', true);
        }
      }
      try {
        const result = await control.cancelTokenSell({ metabotId, listing });
        try {
          control.cancelActiveFtOrderByOutpoint?.(
            metabotId,
            `${listing.sell_txid}:${listing.sell_output_index}`,
          );
        } catch {
          // Non-fatal local ledger cleanup
        }
        const lines = [
          'TokenSell listing cancelled on-chain (self-take).',
          `- self-take txid: ${result.txId}`,
          `- funding txids: ${result.fundingTxIds.join(', ')}`,
          '- Verify the tokens are back with wallet_token_balance; the listing no longer accepts takers.',
        ];
        return textResult(lines.join('\n'));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_token_cancel_sell failed: ${msg}`, true);
      }
    }
  );

  const formatSpaceSats = (sats: number): string =>
    `${sats} sats (${(sats / SATOSHI_PER_UNIT).toFixed(8)} SPACE)`;

  const walletTokenIssue = tool(
    'wallet_token_issue',
    [
      'Issue a new MVC MetaContract fungible token (MCP02 v2) from THIS session MetaBot\'s own wallet.',
      'Use for utility credits, community points, service vouchers, or access tokens (never make financial-return claims).',
      'Pass name (1..40 UTF-8 bytes), symbol (1..10 UTF-8 bytes, no whitespace), decimals (0..18, default 8), and initial_supply as a plain decimal string (e.g. "1000000").',
      'Supply policy: allow_increase_mints defaults to false (fixed supply — TokenGenesis is consumed during the initial mint so supply is permanently locked on-chain). Set allow_increase_mints=true ONLY when the owner explicitly wants ongoing minting via wallet_token_mint.',
      'Pass dry_run=true to compute exact SPACE fees, sensibleId, genesis, and canonical assetKey without broadcasting or prompting. Live issuance requires explicit owner approval via the host confirmation dialog.',
    ].join(' '),
    {
      name: z.string().min(1).describe('Token full name (1..40 UTF-8 bytes), e.g. "Sunny Read Credits".'),
      symbol: z.string().min(1).describe('Token ticker symbol (1..10 UTF-8 bytes, no whitespace), e.g. "SREAD".'),
      decimals: z.number().int().min(0).max(18).default(8).describe('Decimal places (0..18, default 8).'),
      initial_supply: z.string().min(1).describe('Initial supply in human display units as a plain decimal string, e.g. "1000000" or "500.25".'),
      receiver: z.string().optional().describe('Optional recipient: MVC address, local metabot_id, or local MetaBot name. Defaults to this session MetaBot\'s own MVC address.'),
      allow_increase_mints: z.boolean().default(false).describe('Whether to retain TokenGenesis mint authority for future mints (default false = permanently fixed supply).'),
      memo: z.string().optional().describe('Optional local utility purpose note.'),
      dry_run: z.boolean().optional().describe('If true, builds and verifies the genesis+mint txs locally and returns exact fees and assetKey without broadcasting.'),
      owner_confirmed: z.boolean().optional().describe('Host-internal flag for pre-confirmed non-interactive execution when no UI approval callback is attached.'),
    },
    async (args: {
      name: string;
      symbol: string;
      decimals?: number;
      initial_supply: string;
      receiver?: string;
      allow_increase_mints?: boolean;
      memo?: string;
      dry_run?: boolean;
      owner_confirmed?: boolean;
    }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult(
          'wallet_token_issue could not determine which MetaBot owns this session; token issuance must spend the session bot\'s own wallet.',
          true,
        );
      }
      if (!control.issueToken) {
        return textResult('wallet_token_issue backend is not configured on this host.', true);
      }
      try {
        const outcome = await control.issueToken(
          {
            metabotId,
            tokenName: asString(args.name),
            tokenSymbol: asString(args.symbol),
            decimals: args.decimals ?? 8,
            initialSupply: asString(args.initial_supply),
            receiver: asString(args.receiver) || undefined,
            allowIncreaseMints: args.allow_increase_mints === true,
            memo: asString(args.memo) || undefined,
            dryRun: args.dry_run === true,
            ownerConfirmed: args.owner_confirmed === true,
            sessionId,
            origin: 'tool:wallet_token_issue',
          },
          { confirmIssue: deps.confirmTokenIssue },
        );

        if (outcome.status === 'dry_run') {
          return textResult(
            [
              'MVC FT issuance dry-run verified locally (NOT broadcast):',
              `- token: ${outcome.tokenName} (${outcome.tokenSymbol}), decimals ${outcome.decimals}`,
              `- initial supply: ${outcome.supplyDisplay} ${outcome.tokenSymbol} (${outcome.supplyBase} base units)`,
              `- supply policy: ${outcome.allowIncreaseMints ? 'MINTABLE (retains TokenGenesis authority)' : 'FIXED SUPPLY (permanently locked after initial mint)'}`,
              `- assetKey: ${outcome.assetKey}`,
              `- codehash: ${outcome.codehash}`,
              `- genesis: ${outcome.genesis}`,
              `- sensibleId: ${outcome.sensibleId}`,
              `- issuer: ${outcome.issuerAddress}`,
              `- receiver: ${outcome.receiverAddress}`,
              `- total SPACE cost: ${formatSpaceSats(outcome.totalFeeSats)} [miner fee ${outcome.minerFeeSats} sats + contract dust ${outcome.lockedDustSats} sats @ ${outcome.feeRate} sat/B]`,
              '- Call wallet_token_issue without dry_run=true when ready to request owner approval and broadcast.',
            ].join('\n'),
          );
        }

        if (outcome.status === 'confirmation_required' || outcome.status === 'denied') {
          return textResult(
            [
              `MVC FT issuance not broadcast (${outcome.errorCode}): ${outcome.error}`,
              `- token: ${outcome.tokenName} (${outcome.tokenSymbol}), decimals ${outcome.decimals}`,
              `- supply: ${outcome.supplyDisplay} ${outcome.tokenSymbol} (${outcome.supplyModel})`,
              `- assetKey: ${outcome.assetKey}`,
              `- total SPACE cost: ${formatSpaceSats(outcome.totalFeeSats)}`,
            ].join('\n'),
            true,
          );
        }

        const issueSummary = [
          'MVC MetaContract FT issued and broadcast on-chain.',
          `- token: ${outcome.tokenName} (${outcome.tokenSymbol}), decimals ${outcome.decimals}`,
          `- minted supply: ${outcome.supplyDisplay} ${outcome.tokenSymbol} (${outcome.supplyBase} base units)`,
          `- supply policy: ${outcome.allowIncreaseMints ? 'MINTABLE (can mint more via wallet_token_mint)' : 'FIXED SUPPLY (permanently locked on-chain)'}`,
          `- assetKey: ${outcome.assetKey}`,
          `- codehash: ${outcome.codehash}`,
          `- genesis: ${outcome.genesis}`,
          `- sensibleId: ${outcome.sensibleId}`,
          `- genesis txid: ${outcome.genesisTxId}`,
          outcome.mintTxId ? `- initial mint txid: ${outcome.mintTxId}` : '- initial mint txid: (none; supply=0 genesis only)',
          `- receiver: ${outcome.receiverAddress}`,
          `- total SPACE cost: ${formatSpaceSats(outcome.totalFeeSats)} (miner fee ${outcome.minerFeeSats} sats + contract dust ${outcome.lockedDustSats} sats)`,
          '- Verify holdings with wallet_token_balance or inspect local issuance records with wallet_token_issued_list.',
        ].join('\n');
        const issueFence = formatFtActionCardFence({
          action: 'issue',
          symbol: outcome.tokenSymbol,
          name: outcome.tokenName,
          chain: 'mvc',
          standard: 'mvc-ft',
          assetKey: outcome.assetKey,
          amountDisplay: formatTokenAmountDisplay(outcome.supplyDisplay, 8),
          decimals: outcome.decimals,
          mintable: outcome.allowIncreaseMints,
          receiverAddress: outcome.receiverAddress,
          genesisId: outcome.genesis,
          txid: outcome.mintTxId || outcome.genesisTxId,
          feeLabel: formatSpaceSats(outcome.totalFeeSats),
        });
        return textResult(appendFtSuiteFence(issueSummary, issueFence, FT_ACTION_CARD_FENCE_TAG));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_token_issue failed: ${msg}`, true);
      }
    },
  );

  const walletTokenMint = tool(
    'wallet_token_mint',
    [
      'Mint additional supply for an existing MVC MetaContract FT (MCP02 v2) that was issued with allow_increase_mints=true by THIS session MetaBot\'s wallet.',
      'Identify the token by sensible_id (72-hex), asset_key ("mvc-ft:<codehash>:<genesis>"), or genesis (40-hex); tokens issued locally resolve automatically from the local issuance ledger.',
      'allow_increase_mints defaults to true (keeps mint authority for future mints); set allow_increase_mints=false to permanently burn/lock future mint authority after this mint.',
      'Pass dry_run=true to preview exact fees without broadcasting. Live minting requires explicit owner approval.',
    ].join(' '),
    {
      sensible_id: z.string().optional().describe('72-hex sensibleId of the token (optional if asset_key or genesis matches a locally issued token).'),
      asset_key: z.string().optional().describe('Canonical assetKey "mvc-ft:<codehash>:<genesis>" (optional).'),
      genesis: z.string().optional().describe('40-hex token genesis hash (optional).'),
      amount: z.string().min(1).describe('Additional supply to mint in human display units as a plain decimal string, e.g. "50000".'),
      receiver: z.string().optional().describe('Optional recipient: MVC address, local metabot_id, or local MetaBot name. Defaults to this session MetaBot\'s own MVC address.'),
      allow_increase_mints: z.boolean().default(true).describe('Keep TokenGenesis authority for further mints (default true). Set false to permanently cap supply after this mint.'),
      memo: z.string().optional().describe('Optional local utility purpose note.'),
      dry_run: z.boolean().optional().describe('If true, builds and verifies the mint tx locally without broadcasting.'),
      owner_confirmed: z.boolean().optional().describe('Host-internal flag for pre-confirmed non-interactive execution.'),
    },
    async (args: {
      sensible_id?: string;
      asset_key?: string;
      genesis?: string;
      amount: string;
      receiver?: string;
      allow_increase_mints?: boolean;
      memo?: string;
      dry_run?: boolean;
      owner_confirmed?: boolean;
    }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult(
          'wallet_token_mint could not determine which MetaBot owns this session; minting must spend the session bot\'s own wallet.',
          true,
        );
      }
      if (!control.mintToken) {
        return textResult('wallet_token_mint backend is not configured on this host.', true);
      }
      const sensibleId = asString(args.sensible_id) || undefined;
      const assetKey = asString(args.asset_key) || undefined;
      const genesis = asString(args.genesis) || undefined;
      if (!sensibleId && !assetKey && !genesis) {
        return textResult(
          'wallet_token_mint requires sensible_id, asset_key, or genesis (use wallet_token_issued_list to inspect locally issued tokens).',
          true,
        );
      }
      try {
        const outcome = await control.mintToken(
          {
            metabotId,
            sensibleId,
            assetKey,
            genesis,
            amount: asString(args.amount),
            receiver: asString(args.receiver) || undefined,
            allowIncreaseMints: args.allow_increase_mints !== false,
            memo: asString(args.memo) || undefined,
            dryRun: args.dry_run === true,
            ownerConfirmed: args.owner_confirmed === true,
            sessionId,
            origin: 'tool:wallet_token_mint',
          },
          { confirmIssue: deps.confirmTokenIssue },
        );

        if (outcome.status === 'dry_run') {
          return textResult(
            [
              'MVC FT follow-up mint dry-run verified locally (NOT broadcast):',
              `- token: ${outcome.tokenName} (${outcome.tokenSymbol}), decimals ${outcome.decimals}`,
              `- mint amount: +${outcome.supplyDisplay} ${outcome.tokenSymbol} (${outcome.supplyBase} base units)`,
              `- authority after mint: ${outcome.allowIncreaseMints ? 'MINTABLE (retains TokenGenesis)' : 'LOCKED FOREVER (no further mints possible)'}`,
              `- assetKey: ${outcome.assetKey}`,
              `- receiver: ${outcome.receiverAddress}`,
              `- total SPACE cost: ${formatSpaceSats(outcome.totalFeeSats)}`,
            ].join('\n'),
          );
        }

        if (outcome.status === 'confirmation_required' || outcome.status === 'denied') {
          return textResult(
            `MVC FT mint not broadcast (${outcome.errorCode}): ${outcome.error}`,
            true,
          );
        }

        const mintSummary = [
          'MVC MetaContract FT follow-up mint broadcast on-chain.',
          `- token: ${outcome.tokenName} (${outcome.tokenSymbol}), decimals ${outcome.decimals}`,
          `- minted amount: +${outcome.supplyDisplay} ${outcome.tokenSymbol} (${outcome.supplyBase} base units)`,
          outcome.record ? `- cumulative minted: ${outcome.record.totalMintedDisplay} ${outcome.tokenSymbol}` : '',
          `- authority after mint: ${outcome.allowIncreaseMints ? 'MINTABLE' : 'FIXED / LOCKED FOREVER'}`,
          `- assetKey: ${outcome.assetKey}`,
          `- mint txid: ${outcome.mintTxId}`,
          `- receiver: ${outcome.receiverAddress}`,
          `- total SPACE cost: ${formatSpaceSats(outcome.totalFeeSats)}`,
        ]
          .filter(Boolean)
          .join('\n');
        const mintFence = formatFtActionCardFence({
          action: 'mint',
          symbol: outcome.tokenSymbol,
          name: outcome.tokenName,
          chain: 'mvc',
          standard: 'mvc-ft',
          assetKey: outcome.assetKey,
          amountDisplay: formatTokenAmountDisplay(outcome.supplyDisplay, 8),
          mintable: outcome.allowIncreaseMints,
          receiverAddress: outcome.receiverAddress,
          txid: outcome.mintTxId,
          feeLabel: formatSpaceSats(outcome.totalFeeSats),
          ...(outcome.record
            ? { supplyProgressText: `${outcome.record.totalMintedDisplay} ${outcome.tokenSymbol}` }
            : {}),
        });
        return textResult(appendFtSuiteFence(mintSummary, mintFence, FT_ACTION_CARD_FENCE_TAG));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_token_mint failed: ${msg}`, true);
      }
    },
  );

  const walletTokenIssuedList = tool(
    'wallet_token_issued_list',
    [
      'List MVC MetaContract FT (MCP02 v2) tokens issued on this machine from the local issuance ledger.',
      'Read-only and instant (no external indexer lag): returns assetKey, sensibleId, genesis, codehash, decimals, allowIncreaseMints, totalMintedDisplay, genesisTxId, and latestMintTxId.',
      'Defaults to THIS session MetaBot when no filter is given; pass all_local_bots=true or metabot_id/name to inspect other local bots.',
    ].join(' '),
    {
      metabot_id: z.number().int().positive().optional().describe('Filter by local MetaBot id.'),
      name: z.string().optional().describe('Filter by local MetaBot name.'),
      all_local_bots: z.boolean().optional().describe('If true, list tokens issued by all local MetaBots rather than only this session\'s bot.'),
      symbol: z.string().optional().describe('Optional ticker filter (case-insensitive).'),
      asset_key: z.string().optional().describe('Optional exact assetKey filter.'),
      limit: z.number().int().min(1).max(200).optional().describe('Max records to return (default 50).'),
    },
    async (args: {
      metabot_id?: number;
      name?: string;
      all_local_bots?: boolean;
      symbol?: string;
      asset_key?: string;
      limit?: number;
    }) => {
      if (!control.listIssuedTokens) {
        return textResult('wallet_token_issued_list backend is not configured on this host.', true);
      }
      let targetMetabotId: number | undefined = args.metabot_id;
      if (targetMetabotId == null && asString(args.name)) {
        const resolved = control.resolveMetabotIdByName(asString(args.name));
        if (resolved == null) {
          return textResult(`wallet_token_issued_list: local MetaBot not found by name: ${asString(args.name)}`, true);
        }
        targetMetabotId = resolved;
      }
      if (targetMetabotId == null && !args.all_local_bots) {
        targetMetabotId = resolveMetabotId(sessionId);
      }

      const records = control.listIssuedTokens({
        metabotId: targetMetabotId,
        symbol: asString(args.symbol) || undefined,
        assetKey: asString(args.asset_key) || undefined,
        limit: args.limit,
      });
      if (records.length === 0) {
        return textResult('No locally issued MVC MetaContract FT tokens found matching the filter.');
      }
      const lines = [`Found ${records.length} locally issued MVC FT token(s):`];
      for (const rec of records) {
        lines.push(
          `- ${rec.tokenName} (${rec.tokenSymbol}) [metabot_id ${rec.metabotId}]`,
          `  assetKey: ${rec.assetKey}`,
          `  sensibleId: ${rec.sensibleId}`,
          `  decimals: ${rec.decimals} | totalMinted: ${rec.totalMintedDisplay} ${rec.tokenSymbol} (${rec.totalMintedBase} base)`,
          `  supplyPolicy: ${rec.allowIncreaseMints ? 'MINTABLE' : 'FIXED'} | genesisTx: ${rec.genesisTxId}${rec.latestMintTxId ? ` | latestMintTx: ${rec.latestMintTxId}` : ''}`,
        );
      }
      return textResult(lines.join('\n'));
    },
  );

  const walletTokenCard = tool(
    'wallet_token_card',
    [
      'Fetch live token market data + THIS session MetaBot\'s current wallet balance and emit a native visual ```token-card bubble.',
      'ALWAYS call this tool first whenever the user asks about a token or coin — with or without a leading $ (e.g. "MetaID", "$METAID", "MSP", "BTC", "SPACE", "DOGE", "ETH", "SOL", any MRC-20 / ID-Coin / MVC FT) — even if external market skills are also installed — so the chat displays a clean visual Token Card instead of a plain-text number dump.',
      'Mode selection (YOU decide based on user intent):',
      '- mode="simple": use when the user casually mentions a token, asks "how much is $X?", checks 24h gain/loss, or asks how much $X their Bot wallet holds (displays Ticker, current price, 24h change, and Bot wallet balance).',
      '- mode="detailed": use when the user asks for full market overview / 行情概览 / details, floor price vs market spread, market cap, trading volume, holder/follower counts, or supply/mint status (displays full Modular Bento card + quick-action chips).',
      'Include the returned ```token-card fenced block VERBATIM in your reply. Do NOT repeat the card\'s numbers as a bullet list or table — keep accompanying text to 1-2 short takeaway sentences (or none if the card answers completely).',
    ].join(' '),
    {
      token: z
        .string()
        .min(1)
        .describe(
          'Token ticker symbol (e.g. "METAID", "$MOON", "BTC", "SPACE", "DOGE"), canonical asset_key ("mrc20:<pinId>" or "mvc-ft:<codehash>:<genesis>"), or mrc20Id ("<64hex>i0").',
        ),
      mode: z
        .enum(['simple', 'detailed'])
        .default('simple')
        .describe(
          'Card mode: "simple" for quick price, 24h change, and Bot holding checks; "detailed" for full market overview (floor spread, market cap, volume, holders/followers, supply/mint status).',
        ),
      chain: z
        .enum(['btc', 'mvc', 'doge'])
        .optional()
        .describe(
          'Optional chain hint ("btc" for MRC-20 / ID-Coin / BTC, "mvc" for MVC MetaContract FT / SPACE, "doge" for DOGE) when disambiguating identical symbols.',
        ),
      metabot_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Optional local MetaBot id whose holding should be displayed; defaults to THIS session MetaBot.'),
    },
    async (args: {
      token: string;
      mode?: 'simple' | 'detailed';
      chain?: 'btc' | 'mvc' | 'doge';
      metabot_id?: number;
    }) => {
      const tokenQuery = asString(args.token);
      if (!tokenQuery) {
        return textResult('wallet_token_card requires `token` (e.g. "METAID" or "mrc20:<pinId>").', true);
      }
      const targetMetabotId = args.metabot_id ?? resolveMetabotId(sessionId);
      const cardInput: BuildTokenCardInput = {
        query: tokenQuery,
        mode: args.mode === 'detailed' ? 'detailed' : 'simple',
        chain: args.chain,
        metabotId: targetMetabotId,
      };
      try {
        const result = control.getTokenCard
          ? await control.getTokenCard(cardInput)
          : await buildTokenCardSnapshot(cardInput, {
              getBalances: (input) => control.getBalances(input),
              listMrc20s: (input) => control.listMrc20s(input),
              listMvcFtTokens: (input) => control.listMvcFtTokens(input),
              listIssuedTokens: control.listIssuedTokens
                ? (filter) => control.listIssuedTokens!(filter)
                : undefined,
              getMetabotSummary: control.getMetabotSummary
                ? (id) => control.getMetabotSummary!(id)
                : undefined,
            });
        return textResult(result.summaryText);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_token_card failed: ${msg}`, true);
      }
    },
  );

  const walletTokenPortfolio = tool(
    'wallet_token_portfolio',
    [
      'Query THIS session MetaBot\'s (or a specified local MetaBot\'s) multi-chain fungible token portfolio and emit a visual ```ft-portfolio-card (`P2` per-chain partitioned Bento card).',
      'Physically separates Bitcoin MRC-20 / ID-Coin holdings from MVC MetaContract (MCP02) holdings, includes native BTC / SPACE / DOGE gas balances, marks cross-chain bridged peers (`⇄`), and annotates quantities locked in active sell orders.',
      'Use whenever the user asks "我有哪些代币 / 查看我的代币持仓 / 多链代币资产一览 / what tokens do I hold?". Include the returned ```ft-portfolio-card block VERBATIM in your reply without repeating every row as plain text.',
    ].join(' '),
    {
      metabot_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Optional local MetaBot id; defaults to THIS session MetaBot.'),
      name: z
        .string()
        .optional()
        .describe('Optional local MetaBot name; defaults to THIS session MetaBot.'),
    },
    async (args: { metabot_id?: number; name?: string }) => {
      let targetId = args.metabot_id;
      if (targetId == null && asString(args.name)) {
        const resolved = control.resolveMetabotIdByName(asString(args.name));
        if (resolved == null) {
          return textResult(`wallet_token_portfolio: local MetaBot not found by name: ${asString(args.name)}`, true);
        }
        targetId = resolved;
      }
      if (targetId == null) {
        targetId = resolveMetabotId(sessionId);
      }
      if (targetId == null) {
        return textResult('wallet_token_portfolio requires a session MetaBot or explicit metabot_id.', true);
      }

      try {
        const summary = control.getMetabotSummary?.(targetId) ?? null;
        const [nativeRes, mrc20Res, mvcFtRes, verifiedMrc20Ids] = await Promise.all([
          typeof control.getBalances === 'function'
            ? control.getBalances({ metabotIds: [targetId] }).catch(() => null)
            : Promise.resolve(null),
          typeof control.listMrc20s === 'function'
            ? control.listMrc20s({ metabotIds: [targetId] }).catch(() => [])
            : Promise.resolve([]),
          typeof control.listMvcFtTokens === 'function'
            ? control.listMvcFtTokens({ metabotIds: [targetId] }).catch(() => [])
            : Promise.resolve([]),
          fetchVerifiedMrc20IdSet().catch(() => new Set<string>()),
        ]);

        const activeOrders = control.listActiveFtOrders?.({ metabotId: targetId }) ?? [];
        const lockedByAssetKey = new Map<string, number>();
        for (const ord of activeOrders) {
          if (ord.status !== 'active') continue;
          const prev = lockedByAssetKey.get(ord.assetKey.toLowerCase()) ?? 0;
          lockedByAssetKey.set(ord.assetKey.toLowerCase(), prev + (Number(ord.amountDisplay) || 0));
        }

        const rawMrc20s = mrc20Res[0]?.assets ?? [];
        const rawMvcFts = (mvcFtRes[0]?.balance?.tokens ?? []).filter((token) =>
          isMvcFtV3CodeHash(token.codeHash),
        );

        const btcSymbols = new Set(rawMrc20s.map((a) => String(a.symbol || '').toUpperCase()).filter(Boolean));
        const mvcSymbols = new Set(rawMvcFts.map((t) => String(t.symbol || '').toUpperCase()).filter(Boolean));

        const btcHoldings: FtPortfolioHolding[] = rawMrc20s.map((asset) => {
          const sym = String(asset.symbol || 'MRC20').trim();
          const assetKey = `mrc20:${asset.mrc20Id}`;
          const locked = lockedByAssetKey.get(assetKey.toLowerCase()) ?? 0;
          return {
            assetKey,
            symbol: sym,
            ...(asset.tokenName ? { name: asset.tokenName } : {}),
            chain: 'btc',
            standard: 'mrc20',
            caVerified: verifiedMrc20Ids.has(asset.mrc20Id.toLowerCase()),
            totalDisplay: formatTokenAmountDisplay(asset.balance.display, 6),
            ...(locked > 0
              ? {
                  availableDisplay: formatTokenAmountDisplay(asset.balance.confirmed || asset.balance.display, 6),
                  lockedDisplay: formatTokenAmountDisplay(locked, 6),
                }
              : {}),
            ...(mvcSymbols.has(sym.toUpperCase()) ? { bridgedPeer: true } : {}),
          };
        });

        const mvcHoldings: FtPortfolioHolding[] = rawMvcFts.map((tok) => {
          const sym = String(tok.symbol || 'FT').trim();
          const codehash = String(tok.codeHash || 'mvc').toLowerCase();
          const genesis = String(tok.genesis || '').toLowerCase();
          const assetKey = `mvc-ft:${codehash}:${genesis}`;
          const tokAlreadyDisplay =
            String(tok.balance || '').includes('.') ||
            tok.confirmed !== undefined ||
            tok.unconfirmed !== undefined;
          const totalDisp = formatBaseUnitToDisplay(
            tok.balance,
            tok.decimal ?? 0,
            tokAlreadyDisplay,
          );
          const locked = lockedByAssetKey.get(assetKey) ?? 0;
          return {
            assetKey,
            symbol: sym,
            chain: 'mvc',
            standard: 'mvc-ft',
            caVerified: isOfficialMvcFtV3Token(codehash, genesis),
            totalDisplay: totalDisp,
            ...(locked > 0
              ? {
                  availableDisplay: totalDisp,
                  lockedDisplay: formatTokenAmountDisplay(locked, 6),
                }
              : {}),
            ...(btcSymbols.has(sym.toUpperCase()) ? { bridgedPeer: true } : {}),
          };
        });

        const entry = nativeRes?.entries?.[0];
        const btcSats = entry?.balances?.btc?.total_sats;
        const mvcSats = entry?.balances?.mvc?.total_sats;
        const dogeSats = entry?.balances?.doge?.total_sats;

        const btcGasText =
          btcSats != null ? `${btcSats.toLocaleString('en-US')} sats` : undefined;
        const mvcGasText =
          mvcSats != null
            ? `${(mvcSats / SATOSHI_PER_UNIT).toFixed(4).replace(/\.?0+$/, '')} SPACE`
            : undefined;
        const dogeGasText =
          dogeSats != null && dogeSats > 0
            ? `${(dogeSats / SATOSHI_PER_UNIT).toFixed(2)} DOGE`
            : undefined;

        const botName = summary?.name || entry?.name;
        const fence = formatFtPortfolioCardFence({
          ...(botName ? { botName } : {}),
          metabotId: targetId,
          ...(btcGasText ? { btcGasText } : {}),
          ...(mvcGasText ? { mvcGasText } : {}),
          ...(dogeGasText ? { dogeGasText } : {}),
          btcHoldings,
          mvcHoldings,
        });

        const textLines = [
          `Portfolio snapshot for ${botName || `metabot_id ${targetId}`}: ${btcHoldings.length} BTC MRC-20 token(s), ${mvcHoldings.length} MVC MetaContract token(s).`,
        ];
        return textResult(appendFtSuiteFence(textLines.join('\n'), fence, FT_PORTFOLIO_CARD_FENCE_TAG));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_token_portfolio failed: ${msg}`, true);
      }
    },
  );

  const walletResolveGlobalMetaId = tool(
    'wallet_resolve_global_metaid',
    [
      'Instantly convert a GlobalMetaID (`idq1...`, `idz1...`, `idp1...`, `idr1...`, `idt1...`, or `metaid://idq1...`) into its underlying MVC, BTC, and DOGE blockchain addresses offline — OR convert any blockchain address (`1...`, `bc1q...`, `bc1p...`, `D...`) / local MetaBot name or id into its GlobalMetaID and multi-chain addresses.',
      'ALWAYS use this built-in tool (or pass `idq1...` directly to `wallet_transfer` / `wallet_token_send` / `wallet_balance`) whenever you see a GlobalMetaID. NEVER write bash/python scripts or web searches to decode `idq1...` addresses.',
    ].join(' '),
    {
      query: z
        .string()
        .min(1)
        .optional()
        .describe(
          'GlobalMetaID (`idq1...` / `idt1...` / `metaid://idq1...`), blockchain address (`1...` / `bc1q...` / `D...`), or local MetaBot name/id.',
        ),
      global_metaid: z
        .string()
        .min(1)
        .optional()
        .describe('Alias of `query` when passing a GlobalMetaID (`idq1...`).'),
      address: z
        .string()
        .min(1)
        .optional()
        .describe('Alias of `query` when passing a blockchain address (`1...` / `bc1q...` / `D...`).'),
    },
    async (args: { query?: string; global_metaid?: string; address?: string }) => {
      const raw = asString(args.query) || asString(args.global_metaid) || asString(args.address);
      if (!raw) {
        return textResult('wallet_resolve_global_metaid requires `query` (or `global_metaid` / `address`).', true);
      }

      // Case 1: GlobalMetaID input
      if (extractGlobalMetaIdCandidate(raw)) {
        const decoded = convertGlobalMetaIdToAddresses(raw);
        if (!decoded) {
          return textResult(`wallet_resolve_global_metaid: invalid GlobalMetaID "${raw}".`, true);
        }
        const localHit = control.resolveLocalMetabotByGlobalMetaId?.(decoded.globalMetaId) ?? null;
        const lines = [
          `GlobalMetaID resolved (${decoded.addressType.toUpperCase()}):`,
          `- globalMetaId: ${decoded.globalMetaId}`,
          decoded.mvcAddress ? `- mvcAddress (SPACE / MVC FT): ${decoded.mvcAddress}` : '- mvcAddress: (unavailable offline)',
          decoded.btcAddress ? `- btcAddress: ${decoded.btcAddress}` : '',
          decoded.btcLegacyAddress && decoded.btcLegacyAddress !== decoded.btcAddress
            ? `- btcLegacyAddress (P2PKH): ${decoded.btcLegacyAddress}`
            : '',
          decoded.btcSegwitAddress && decoded.btcSegwitAddress !== decoded.btcAddress
            ? `- btcSegwitAddress (P2WPKH): ${decoded.btcSegwitAddress}`
            : '',
          decoded.dogeAddress ? `- dogeAddress: ${decoded.dogeAddress}` : '',
          localHit ? `- localMetaBot: ${localHit.name} (metabot_id ${localHit.id})` : '- localMetaBot: external (not in local roster)',
          !localHit && decoded.addressType === 'p2pkh'
            ? '- taprootNote: External Metalet users often derive idq1... from MVC P2PKH while holding BTC/MRC-20 on a separate 32-byte Taproot (bc1p...) address that cannot be derived offline from idq1.'
            : '',
          decoded.note ? `- note: ${decoded.note}` : '',
        ].filter(Boolean);
        return textResult(lines.join('\n'));
      }

      // Case 2: Local MetaBot id or name
      let localBotId: number | null = null;
      if (/^\d+$/.test(raw)) {
        localBotId = Number(raw);
      } else if (!looksLikeMvcAddress(raw) && !/^(?:bc1|tb1|[13DLM])[a-zA-HJ-NP-Z0-9]{20,}$/i.test(raw)) {
        localBotId = control.resolveMetabotIdByName(raw);
      }
      if (localBotId != null) {
        const summary = control.getMetabotSummary?.(localBotId) ?? null;
        const mvcAddr = summary?.mvcAddress || control.getMetabotMvcAddress(localBotId) || '';
        if (!mvcAddr && !summary?.btcAddress) {
          return textResult(`wallet_resolve_global_metaid: local MetaBot not found: ${raw}`, true);
        }
        const gmid =
          summary?.globalMetaId ||
          (mvcAddr ? convertToGlobalMetaId(mvcAddr) : summary?.btcAddress ? convertToGlobalMetaId(summary.btcAddress) : '');
        const lines = [
          `Local MetaBot resolved: ${summary?.name || `metabot_id ${localBotId}`} (metabot_id ${localBotId})`,
          gmid ? `- globalMetaId: ${gmid}` : '',
          mvcAddr ? `- mvcAddress: ${mvcAddr}` : '',
          summary?.btcAddress ? `- btcAddress: ${summary.btcAddress}` : '',
          summary?.dogeAddress ? `- dogeAddress: ${summary.dogeAddress}` : '',
        ].filter(Boolean);
        return textResult(lines.join('\n'));
      }

      // Case 3: Raw blockchain address -> GlobalMetaID + cross-chain equivalents
      try {
        const gmid = convertToGlobalMetaId(raw);
        const decoded = gmid ? convertGlobalMetaIdToAddresses(gmid) : null;
        if (!gmid || !decoded) {
          return textResult(`wallet_resolve_global_metaid: unsupported address or GlobalMetaID "${raw}".`, true);
        }
        const localHit = control.resolveLocalMetabotByGlobalMetaId?.(gmid) ?? null;
        const lines = [
          `Address converted to GlobalMetaID (${decoded.addressType.toUpperCase()}):`,
          `- inputAddress: ${raw}`,
          `- globalMetaId: ${gmid}`,
          decoded.mvcAddress ? `- mvcAddress: ${decoded.mvcAddress}` : '',
          decoded.btcAddress ? `- btcAddress: ${decoded.btcAddress}` : '',
          decoded.btcSegwitAddress && decoded.btcSegwitAddress !== decoded.btcAddress
            ? `- btcSegwitAddress: ${decoded.btcSegwitAddress}`
            : '',
          decoded.dogeAddress ? `- dogeAddress: ${decoded.dogeAddress}` : '',
          localHit ? `- localMetaBot: ${localHit.name} (metabot_id ${localHit.id})` : '',
          decoded.note ? `- note: ${decoded.note}` : '',
        ].filter(Boolean);
        return textResult(lines.join('\n'));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_resolve_global_metaid failed: ${msg}`, true);
      }
    },
  );

  const walletTokenQuote = tool(
    'wallet_token_quote',
    [
      'Compare live multi-rail token prices, floor asks, orderbook depth, and budget fill simulation across BTC `metaid.market` (`btc-psbt`), ME Points Trade (`me-escrow`), MVC TokenSell Contract (`mvc-tokensell`), and MVC TokenSwap AMM (`mvc-swap`), and emit a native visual ```ft-quote-card (`Q1` 4-rail router card).',
      'ALWAYS call this tool FIRST whenever the user asks for multi-venue / multi-rail price comparison, floor & depth comparison, or "which venue gives me the most $TOKEN for X ME / SPACE / BTC budget" ("三端比价 / 四端比价 / 各渠道地板价和深度 / 看看哪边划算 / 我有 50 ME 预算买 $METAID") — even if external skills like `metabot-token-broker` are also installed — so the chat renders the native ```ft-quote-card instead of plain text.',
      'Automatically handles bridged dual-chain tokens ($METAID, $MSP) across both BTC MRC-20 and MVC MetaContract rails in one snapshot without disambiguation errors.',
      'Include the returned ```ft-quote-card block VERBATIM in your reply and keep accompanying prose concise (1-3 short sentences highlighting the best rail or budget strategy).',
    ].join(' '),
    {
      token: z
        .string()
        .min(1)
        .describe(
          'Token ticker symbol (e.g. "METAID", "$MSP", "$MOON", "$TDC"), canonical asset_key ("mrc20:<pinId>" or "mvc-ft:<codehash>:<genesis>"), or mrc20Id.',
        ),
      budget: z
        .union([z.number(), z.string()])
        .optional()
        .describe('Optional buyer budget amount (e.g. 50 for "50 ME", 0.5 for "0.5 SPACE", or 10000 for "10000 sats").'),
      budget_unit: z
        .string()
        .optional()
        .describe('Optional budget currency unit: "ME", "SPACE", "BTC", "sats", or "USD".'),
      chain: z
        .enum(['btc', 'mvc'])
        .optional()
        .describe('Optional chain focus ("btc" or "mvc"); omit to compare all available rails across both chains.'),
      metabot_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Optional local MetaBot id; defaults to THIS session MetaBot.'),
    },
    async (args: {
      token: string;
      budget?: number | string;
      budget_unit?: string;
      chain?: 'btc' | 'mvc';
      metabot_id?: number;
    }) => {
      const tokenQuery = asString(args.token);
      if (!tokenQuery) {
        return textResult('wallet_token_quote requires `token` (e.g. "METAID").', true);
      }
      const targetMetabotId = args.metabot_id ?? resolveMetabotId(sessionId);
      const quoteInput: BuildFtQuoteCardInput = {
        query: tokenQuery,
        budget: args.budget,
        budgetUnit: asString(args.budget_unit) || undefined,
        chain: args.chain,
        metabotId: targetMetabotId,
      };
      try {
        const result = control.getTokenQuote
          ? await control.getTokenQuote(quoteInput)
          : await buildFtQuoteCardSnapshot(quoteInput, {
              getBalances: (input) => control.getBalances(input),
              listMrc20s: (input) => control.listMrc20s(input),
              listMvcFtTokens: (input) => control.listMvcFtTokens(input),
              listIssuedTokens: control.listIssuedTokens
                ? (filter) => control.listIssuedTokens!(filter)
                : undefined,
              getMetabotSummary: control.getMetabotSummary
                ? (id) => control.getMetabotSummary!(id)
                : undefined,
            });
        return textResult(result.summaryText);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_token_quote failed: ${msg}`, true);
      }
    },
  );

  const walletTokenOrders = tool(
    'wallet_token_orders',
    [
      'Query active market sell orders (order book) for any BTC MRC-20 / ID-Coin or MVC MetaContract FT and emit a native visual ```ft-orderbook-card (`OB-1` compact 6-per-page paginated order book card with #1 floor highlight, per-row Buy triggers, and One-Click Buy Lowest Lot CTA).',
      'ALWAYS call this tool FIRST whenever the user asks "查看挂单 / 挂单情况 / 挂单列表 / 订单簿 / 最低挂单 / order book / active listings for $TICKER" — even if external CLI skills like `metabot-token-broker` or `metabot-trade-metaidmarket-v2` are also installed — so the chat renders the native paginated ```ft-orderbook-card instead of a plain text table.',
      'Include the returned ```ft-orderbook-card block VERBATIM in your reply.',
    ].join(' '),
    {
      token: z
        .string()
        .min(1)
        .describe('Token ticker (e.g. "$METAID", "METAID", "ORDI") or canonical asset_key ("mrc20:<id>" / "mvc-ft:<codehash>:<genesis>").'),
      rail: z
        .enum(['btc-psbt', 'mvc-tokensell', 'me-escrow'])
        .optional()
        .describe('Optional market rail ("btc-psbt" for BTC metaid.market PSBT, "mvc-tokensell" for MVC TokenSell contract, "me-escrow" for ME Points). Auto-selected when omitted.'),
      chain: z
        .enum(['btc', 'mvc'])
        .optional()
        .describe('Optional chain hint ("btc" or "mvc").'),
      limit: z
        .number()
        .int()
        .min(6)
        .max(60)
        .optional()
        .describe('Max orders to preload for instant client-side 6-per-page pagination (default 36, max 60).'),
      metabot_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Optional local MetaBot id; defaults to THIS session MetaBot.'),
    },
    async (args: {
      token: string;
      rail?: FtCardRail;
      chain?: 'btc' | 'mvc';
      limit?: number;
      metabot_id?: number;
    }) => {
      const tokenQuery = asString(args.token);
      if (!tokenQuery) {
        return textResult('wallet_token_orders requires `token` (e.g. "METAID").', true);
      }
      const targetMetabotId = args.metabot_id ?? resolveMetabotId(sessionId);
      const ordersInput: BuildFtOrderBookCardInput = {
        query: tokenQuery,
        rail: args.rail,
        chain: args.chain,
        limit: args.limit,
        metabotId: targetMetabotId,
      };
      try {
        const result = control.getTokenOrders
          ? await control.getTokenOrders(ordersInput)
          : await buildFtOrderBookCardSnapshot(ordersInput, {
              getBalances: (input) => control.getBalances(input),
              listMrc20s: (input) => control.listMrc20s(input),
              listMvcFtTokens: (input) => control.listMvcFtTokens(input),
              listIssuedTokens: control.listIssuedTokens
                ? (filter) => control.listIssuedTokens!(filter)
                : undefined,
              getMetabotSummary: control.getMetabotSummary
                ? (id) => control.getMetabotSummary!(id)
                : undefined,
            });
        return textResult(result.summaryText);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_token_orders failed: ${msg}`, true);
      }
    },
  );

  const walletTokenMyOrders = tool(
    'wallet_token_my_orders',
    [
      'List THIS session MetaBot\'s active token sell orders across ME Points Trade (`me-escrow`), BTC `metaid.market` (`btc-psbt`), and MVC TokenSell Contract (`mvc-tokensell`), and emit a native visual ```ft-my-orders-card (`O1` ticket stack card with cancel actions).',
      'ALWAYS call this tool FIRST whenever the user asks "查看我当前所有的代币在售挂单列表 / 我挂了哪些单 / 查看我的在售挂单 / 撤单管理 / my active token orders" — even if external skills like `metabot-token-broker` are also installed — so the chat renders the native ```ft-my-orders-card instead of plain text.',
      'Combines local active orders (including off-index MVC TokenSell tuples) with live open seller orders from `metaid.market` and MetaSo FT Market. Include the returned ```ft-my-orders-card block VERBATIM in your reply.',
    ].join(' '),
    {
      metabot_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Optional local MetaBot id; defaults to THIS session MetaBot.'),
      symbol: z
        .string()
        .optional()
        .describe('Optional ticker filter (e.g. "METAID", "TDC").'),
      rail: z
        .enum(['btc-psbt', 'mvc-tokensell', 'me-escrow'])
        .optional()
        .describe('Optional rail filter.'),
    },
    async (args: { metabot_id?: number; symbol?: string; rail?: FtCardRail }) => {
      const targetId = args.metabot_id ?? resolveMetabotId(sessionId);
      if (targetId == null) {
        return textResult('wallet_token_my_orders requires a session MetaBot or explicit metabot_id.', true);
      }
      try {
        const summary = control.getMetabotSummary?.(targetId) ?? null;
        const symbolFilter = asString(args.symbol).replace(/^\$+/, '').toUpperCase();
        const railFilter = args.rail;
        const rawOrders = control.listActiveFtOrders?.({ metabotId: targetId }) ?? [];

        const grouped = new Map<string, FtActiveOrderRecord[]>();
        for (const row of rawOrders) {
          if (row.status !== 'active') continue;
          if (symbolFilter && row.symbol.toUpperCase() !== symbolFilter) continue;
          if (railFilter && row.rail !== railFilter) continue;
          const key = row.batchGroupId || row.listingKey;
          const list = grouped.get(key) ?? [];
          list.push(row);
          grouped.set(key, list);
        }

        const items: FtMyOrderItem[] = [];
        const seenDedupKeys = new Set<string>();
        let totalMeVal = 0;
        let totalMvcSatsVal = 0;
        let totalBtcSatsVal = 0;

        for (const [batchId, lots] of grouped.entries()) {
          const first = lots[0];
          const lotQty = Number(String(first.amountDisplay).replace(/,/g, '')) || 0;
          let unitPriceLabel = 'Listed';
          if (first.rail === 'me-escrow' && first.priceMeMilli != null) {
            const lotMe = first.priceMeMilli / 1000;
            totalMeVal += lotMe * lots.length;
            const lotMeText = lotMe.toFixed(3).replace(/\.?0+$/, '');
            if (lotQty > 0 && lotQty !== 1) {
              const perTok = (lotMe / lotQty).toFixed(4).replace(/\.?0+$/, '');
              unitPriceLabel = `${perTok} ME / ${first.symbol} (${lotMeText} ME)`;
            } else {
              unitPriceLabel = `${lotMeText} ME / lot`;
            }
          } else if (first.priceSats != null) {
            if (first.chain === 'mvc') {
              totalMvcSatsVal += first.priceSats * lots.length;
              const spaceText = (first.priceSats / SATOSHI_PER_UNIT).toFixed(6).replace(/\.?0+$/, '');
              if (lotQty > 0 && lotQty !== 1) {
                const perTok = (first.priceSats / SATOSHI_PER_UNIT / lotQty)
                  .toFixed(6)
                  .replace(/\.?0+$/, '');
                unitPriceLabel = `${perTok} SPACE / ${first.symbol} (${spaceText} SPACE)`;
              } else {
                unitPriceLabel = `${spaceText} SPACE`;
              }
            } else {
              totalBtcSatsVal += first.priceSats * lots.length;
              unitPriceLabel = `${first.priceSats.toLocaleString('en-US')} sats`;
            }
          }

          let sellTxid: string | undefined;
          let sellOutputIndex: number | undefined;
          if (first.tokenSellJson) {
            try {
              const parsedJson = JSON.parse(first.tokenSellJson) as Record<string, unknown>;
              if (typeof parsedJson.sell_txid === 'string') sellTxid = parsedJson.sell_txid;
              if (typeof parsedJson.sell_output_index === 'number') {
                sellOutputIndex = parsedJson.sell_output_index;
              }
            } catch {
              // ignore malformed json
            }
          }

          for (const lot of lots) {
            seenDedupKeys.add(lot.listingKey.toLowerCase());
            if (lot.marketOrderId) seenDedupKeys.add(`order:${lot.marketOrderId.toLowerCase()}`);
            if (lot.sellPinId) seenDedupKeys.add(`pin:${lot.sellPinId.toLowerCase()}`);
            if (lot.utxoOutpoint) seenDedupKeys.add(`utxo:${lot.utxoOutpoint.toLowerCase()}`);
          }
          if (sellTxid && sellOutputIndex !== undefined) {
            seenDedupKeys.add(`utxo:${sellTxid.toLowerCase()}:${sellOutputIndex}`);
          }

          const localCaVerified =
            first.chain === 'mvc'
              ? isOfficialMvcFtV3Token(first.codehash, first.genesis)
              : false;

          items.push({
            id: batchId,
            batchGroupId: batchId,
            assetKey: first.assetKey,
            symbol: first.symbol,
            caVerified: localCaVerified,
            rail: first.rail,
            unitPriceLabel,
            lotSummaryText: `${first.amountDisplay} ${first.symbol} × ${lots.length} active`,
            filledLots: 0,
            totalLots: lots.length,
            ...(sellTxid ? { sellTxid } : {}),
            ...(sellOutputIndex !== undefined ? { sellOutputIndex } : {}),
            ...(first.priceSats != null ? { sellPriceSats: first.priceSats } : {}),
            ...(first.priceMeMilli != null ? { priceMeMilli: first.priceMeMilli } : {}),
            ...(first.sellerAddress ? { sellerAddress: first.sellerAddress } : {}),
          });
        }

        // Merge live open orders from metaid.market (BTC PSBT) + MetaSo FT Market (MVC / ME)
        // so listings created externally (e.g. via metabot-token-broker or web UI) also appear!
        const mvcAddr = summary?.mvcAddress || control.getMetabotMvcAddress(targetId) || undefined;
        const btcAddr = summary?.btcAddress || undefined;
        if (control.fetchLiveSellerFtOrders || summary?.mvcAddress || summary?.btcAddress) {
          const liveInput: FetchLiveFtSellerOrdersInput = {
            metabotId: targetId,
            mvcAddress: mvcAddr,
            btcAddress: btcAddr,
            symbol: symbolFilter || undefined,
            rail: railFilter,
          };
          const liveRes = control.fetchLiveSellerFtOrders
            ? await control.fetchLiveSellerFtOrders(liveInput).catch(() => null)
            : await fetchLiveFtSellerOrders(liveInput).catch(() => null);
          if (liveRes) {
            let addedExtMeFromItems = 0;
            let addedExtMeCount = 0;
            for (const extItem of liveRes.items) {
              if (symbolFilter && extItem.symbol.toUpperCase() !== symbolFilter) continue;
              if (railFilter && extItem.rail !== railFilter) continue;
              const extIdLower = extItem.id.toLowerCase();
              const candKeys = [
                extIdLower,
                `order:${extIdLower}`,
                `pin:${extIdLower}`,
                extItem.batchGroupId ? extItem.batchGroupId.toLowerCase() : '',
                extItem.sellTxid && extItem.sellOutputIndex !== undefined
                  ? `utxo:${extItem.sellTxid.toLowerCase()}:${extItem.sellOutputIndex}`
                  : '',
              ].filter(Boolean);
              if (candKeys.some((k) => seenDedupKeys.has(k))) continue;
              for (const k of candKeys) seenDedupKeys.add(k);
              items.push(extItem);
              if (extItem.rail === 'mvc-tokensell' && extItem.sellPriceSats) {
                totalMvcSatsVal += extItem.sellPriceSats;
              } else if (extItem.rail === 'btc-psbt' && extItem.sellPriceSats) {
                totalBtcSatsVal += extItem.sellPriceSats;
              } else if (extItem.rail === 'me-escrow') {
                addedExtMeCount += 1;
                if (typeof extItem.priceMeMilli === 'number' && extItem.priceMeMilli > 0) {
                  addedExtMeFromItems += extItem.priceMeMilli / 1000;
                }
              }
            }
            if (addedExtMeFromItems > 0) {
              totalMeVal += addedExtMeFromItems;
            } else if (addedExtMeCount > 0 && totalMeVal === 0 && liveRes.meTotal > 0) {
              totalMeVal += liveRes.meTotal;
            }
          }
        }

        const valParts: string[] = [];
        if (totalBtcSatsVal > 0) valParts.push(`${totalBtcSatsVal.toLocaleString('en-US')} sats`);
        if (totalMvcSatsVal > 0) {
          valParts.push(
            `${(totalMvcSatsVal / SATOSHI_PER_UNIT).toFixed(4).replace(/\.?0+$/, '')} SPACE`,
          );
        }
        if (totalMeVal > 0) {
          valParts.push(`${totalMeVal.toFixed(2).replace(/\.?0+$/, '')} ME`);
        }

        const fence = formatFtMyOrdersCardFence({
          ...(summary?.name ? { botName: summary.name } : {}),
          metabotId: targetId,
          totalOrdersCount: items.length,
          ...(valParts.length > 0 ? { totalValuationText: valParts.join(' + ') } : {}),
          orders: items,
        });

        return textResult(
          appendFtSuiteFence(
            `Found ${items.length} active token sell order(s) for ${summary?.name || `metabot_id ${targetId}`}.`,
            fence,
            FT_MY_ORDERS_CARD_FENCE_TAG,
          ),
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`wallet_token_my_orders failed: ${msg}`, true);
      }
    },
  );



  return [
    walletResolveGlobalMetaId,
    walletBalance,
    walletMrc20Balance,
    walletTokenCard,
    walletTokenOrders,
    walletTokenQuote,
    walletTokenPortfolio,
    walletTokenMyOrders,
    walletTransfer,
    walletNftBalance,
    walletNftTransfer,
    walletNftSellOrders,
    walletNftSell,
    walletNftCancelSell,
    walletNftBuy,
    walletTokenBalance,
    walletTokenIssue,
    walletTokenMint,
    walletTokenIssuedList,
    walletTokenSend,
    walletTokenTransfer,
    walletTokenSellOrders,
    walletTokenSell,
    walletTokenBuy,
    walletTokenTakeAlias,
    walletTokenCancelSell,
    walletTxStatus,
    walletTxVerify,
  ];
}
