/** Built-in Octopus asset bridge quote/sign/track service. */

import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import type { MetabotStore } from '../metabotStore';
import {
  OctopusBridgeApiError,
  OctopusBridgeClient,
  normalizeBridgeSymbol,
  type OctopusAssetListData,
  type OctopusAssetPair,
  type OctopusCreatedOrder,
  type OctopusFeeQuote,
  type OctopusOrderStatusView,
} from './octopusBridgeClient';
import { AssetBridgeStore, type AssetBridgeJobRecord } from './assetBridgeStore';
import { ASSET_BRIDGE_DISABLED_MESSAGE, ASSET_BRIDGE_ENABLED } from './assetBridgeFeature';
import type { SqliteDatabase } from '../sqliteTypes';
import {
  type AssetBridgeJobView,
  type AssetBridgeScenario,
  type AssetBridgeBlocker,
  type AssetBridgeFeeBreakdown,
} from '../../renderer/components/chat/assetBridgeCardSyntax';
import {
  deriveAssetBridgeWalletContext,
  signAssetBridgeScenario,
  signBtcBridgeSend,
  calculateBtcMintMaxAmount,
  type AssetBridgeSignerDeps,
} from './assetBridgeSigner';
import { executeMrc20Transfer, listMrc20Assets } from './mrc20Service';
import { listMvcFtAssets } from './mvcFtService';
import { fetchMvcAddressUtxos } from './mvcFundingRecoveryService';
import { fetchBtcUtxosForTransfer } from './transferService';
import { btcSameKeyAddressForms } from './globalMetaid';
import { getWalletTxStatus } from './walletTxStatusService';
import { summarizeRawTx } from './btcMultisigScript';
import { assertChainWriteAllowed } from '../libs/runtimeDataPaths';

const QUOTE_TTL_MS = 10 * 60_000;
const POLL_FAST_MS = 30_000;
const POLL_SLOW_MS = 5 * 60_000;
const SLOW_AFTER_MS = 6 * 60 * 60_000;
const BTC_DUST_MIN = 1000;

function nowMs(): number { return Date.now(); }
function num(value: unknown, fallback = 0): number {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}
function ceilFee(base: unknown): number { return Math.ceil(num(base, 0) * 1.05); }
function dec(value: unknown): Decimal {
  try { return new Decimal(String(value ?? '0')); } catch { return new Decimal(0); }
}
function displayFromBase(base: string, decimals: number): string {
  return dec(base).div(new Decimal(10).pow(decimals)).toString();
}
function baseFromDisplay(display: string, decimals: number): string {
  return dec(display).mul(new Decimal(10).pow(decimals)).toFixed(0);
}
function hasPrecisionOverflow(display: string, decimals: number): boolean {
  const parts = String(display).trim().split('.');
  return !!parts[1] && parts[1].length > decimals;
}
function confirmNumberBySeqAndAmount(
  amount: number,
  seq: Array<[number, number | null | undefined, number, number]> | undefined,
  side: 'BTC' | 'MRC20' | 'MVC',
): number {
  if (!Array.isArray(seq) || seq.length === 0) return side === 'MVC' ? 1 : 2;
  for (const item of seq) {
    const [start, end, confirmBtc, confirmMvc] = item;
    if (end !== null && end !== undefined) {
      if (start <= amount && amount <= end) return side === 'MVC' ? confirmMvc : confirmBtc;
    } else if (start <= amount) return side === 'MVC' ? confirmMvc : confirmBtc;
  }
  return side === 'MVC' ? 1 : 2;
}
function errMsg(error: unknown): string {
  return error && typeof error === 'object' && typeof (error as Error).message === 'string' ? (error as Error).message : String(error ?? '');
}
function blocker(code: AssetBridgeBlocker['code'], en: string, zh: string): AssetBridgeBlocker {
  return { code, messageEn: en, messageZh: zh };
}
function zeroFees(btcFeeRate: number): AssetBridgeFeeBreakdown {
  return { serviceBtcSats: 0, serviceMvcSats: 0, bridgeMinerBtcSats: 0, bridgeMinerMvcSats: 0, walletMinerBtcSats: 0, walletMinerMvcSats: 0, totalBtcSats: 0, totalMvcSats: 0, btcFeeRate, walletMinerMvcEstimated: true };
}
function totals(fees: AssetBridgeFeeBreakdown): AssetBridgeFeeBreakdown {
  fees.totalBtcSats = Math.ceil(fees.serviceBtcSats + fees.bridgeMinerBtcSats + fees.walletMinerBtcSats);
  fees.totalMvcSats = Math.ceil(fees.serviceMvcSats + fees.bridgeMinerMvcSats + fees.walletMinerMvcSats);
  return fees;
}

export interface AssetBridgeServiceDeps {
  client?: OctopusBridgeClient;
  signerDeps?: AssetBridgeSignerDeps;
  deriveWalletContext?: typeof deriveAssetBridgeWalletContext;
  listMrc20Assets?: typeof listMrc20Assets;
  listMvcFtAssets?: typeof listMvcFtAssets;
  fetchBtcUtxos?: typeof fetchBtcUtxosForTransfer;
  fetchMvcUtxos?: typeof fetchMvcAddressUtxos;
  signBtc?: typeof signBtcBridgeSend;
  signScenario?: typeof signAssetBridgeScenario;
  executeMrc20Transfer?: typeof executeMrc20Transfer;
  getWalletTxStatus?: typeof getWalletTxStatus;
  emitJobUpdated?: (view: AssetBridgeJobView) => void;
  notifyJob?: (record: AssetBridgeJobRecord, targetSessionId: string) => Promise<void> | void;
  wakeOnComplete?: (record: AssetBridgeJobRecord, targetSessionId: string) => Promise<void> | void;
  resolveNoticeSession?: (record: AssetBridgeJobRecord) => string;
  now?: () => number;
  saveDb?: () => void;
  /**
   * Test seam for the ASSET_BRIDGE_ENABLED kill switch. Production leaves it
   * unset; tests pass `true` to exercise the quote/confirm lifecycle and
   * `false` to exercise the masked behavior regardless of the flag.
   */
  enabled?: boolean;
}

export interface CreateAssetBridgeQuoteInput {
  sessionId: string;
  metabotId: number;
  asset: string;
  fromChain: 'btc' | 'mvc';
  amount: string;
  onComplete?: string | null;
  btcFeeRate?: number;
}

interface ResolvedScenario {
  scenario: AssetBridgeScenario;
  pair: OctopusAssetPair;
  network: 'BTC' | 'MRC20';
  direction: 'mint' | 'redeem';
}

const SUBMIT_RECONCILE_TIMEOUT_MS = 10 * 60 * 1000;

class SubmitOutcomeUnknownError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'SubmitOutcomeUnknownError';
  }
}

function normalizeAddressForCompare(address: string): string {
  const trimmed = String(address || '').trim();
  return /^(?:bc1|tb1)/i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function sameAddress(a: string, b: string): boolean {
  return normalizeAddressForCompare(a) === normalizeAddressForCompare(b);
}

function validateCreatedBridgeOrder(params: {
  order: OctopusCreatedOrder;
  quotedQuote: OctopusFeeQuote | null | undefined;
  view: AssetBridgeJobView;
  amountSats: number;
  amountBaseUnits: string;
  createdBtc: number;
  createdMvc: number;
}): string | null {
  const { order, quotedQuote, view, amountSats, amountBaseUnits, createdBtc, createdMvc } = params;
  const bridgeAddress = String(order.bridgeAddress || '').trim();
  if (!bridgeAddress) {
    return 'Bridge order is missing bridgeAddress; refusing to sign.';
  }
  const quotedBridgeAddress = typeof quotedQuote?.bridgeAddress === 'string' ? quotedQuote.bridgeAddress.trim() : '';
  if (quotedBridgeAddress && !sameAddress(bridgeAddress, quotedBridgeAddress)) {
    return `Bridge order bridgeAddress (${bridgeAddress}) does not match quoted address (${quotedBridgeAddress}); refusing to sign.`;
  }

  const orderBtcFeeAddr = String(order.btcFeeAddress || '').trim();
  const quotedBtcFeeAddr = typeof quotedQuote?.btcFeeAddress === 'string' ? quotedQuote.btcFeeAddress.trim() : '';
  if (createdBtc > 0 && !orderBtcFeeAddr) {
    return 'Bridge order requires BTC fee payment but omitted btcFeeAddress; refusing to sign.';
  }
  if (orderBtcFeeAddr && quotedBtcFeeAddr && !sameAddress(orderBtcFeeAddr, quotedBtcFeeAddr)) {
    return `Bridge order btcFeeAddress (${orderBtcFeeAddr}) does not match quoted fee address (${quotedBtcFeeAddr}); refusing to sign.`;
  }

  const orderMvcFeeAddr = String(order.mvcFeeAddress || '').trim();
  const quotedMvcFeeAddr = typeof quotedQuote?.mvcFeeAddress === 'string' ? quotedQuote.mvcFeeAddress.trim() : '';
  if (createdMvc > 0 && !orderMvcFeeAddr) {
    return 'Bridge order requires MVC fee payment but omitted mvcFeeAddress; refusing to sign.';
  }
  if (orderMvcFeeAddr && quotedMvcFeeAddr && !sameAddress(orderMvcFeeAddr, quotedMvcFeeAddr)) {
    return `Bridge order mvcFeeAddress (${orderMvcFeeAddr}) does not match quoted fee address (${quotedMvcFeeAddr}); refusing to sign.`;
  }

  const orderReceiveAddr = typeof order.receiveAddress === 'string' ? order.receiveAddress.trim() : '';
  if (orderReceiveAddr && view.receiveAddress && !sameAddress(orderReceiveAddr, view.receiveAddress)) {
    return `Bridge order receiveAddress (${orderReceiveAddr}) does not match expected wallet address (${view.receiveAddress}); refusing to sign.`;
  }

  const orderReceiveAmountRaw =
    order.receiveAmount !== undefined && order.receiveAmount !== null
      ? String(order.receiveAmount).trim()
      : '';
  if (orderReceiveAmountRaw) {
    const actualReceive = dec(orderReceiveAmountRaw);
    if (!actualReceive.isFinite() || actualReceive.lte(0)) {
      return `Bridge order returned invalid receiveAmount (${orderReceiveAmountRaw}); refusing to sign.`;
    }
    const expectedDisplay = dec(view.receiveAmountDisplay);
    const expectedCandidates: Decimal[] = [expectedDisplay];
    if (view.scenario === 'btc_mint' && amountSats > 0) {
      expectedCandidates.push(dec(amountSats));
    } else if (amountBaseUnits && dec(amountBaseUnits).gt(0)) {
      expectedCandidates.push(dec(amountBaseUnits));
    }
    const matched = expectedCandidates.some((candidate) => candidate.isFinite() && candidate.eq(actualReceive));
    if (!matched) {
      return `Bridge order receiveAmount (${orderReceiveAmountRaw}) does not match quoted receiveAmount (${view.receiveAmountDisplay}); refusing to sign.`;
    }
  }

  return null;
}

export class AssetBridgeService {
  readonly store: AssetBridgeStore;
  private readonly client: OctopusBridgeClient;
  private readonly deps: AssetBridgeServiceDeps;
  private readonly now: () => number;
  private readonly enabled: boolean;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private pollingActive = false;
  private pollingGeneration = 0;

  constructor(
    private readonly metabotStore: MetabotStore,
    db: SqliteDatabase,
    deps: AssetBridgeServiceDeps = {},
  ) {
    this.store = new AssetBridgeStore(db, deps.saveDb);
    this.client = deps.client ?? new OctopusBridgeClient();
    this.deps = deps;
    this.now = deps.now ?? nowMs;
    this.enabled = deps.enabled ?? ASSET_BRIDGE_ENABLED;
  }

  /**
   * Kill-switch check for the three entry points that can start or change a
   * bridge (quote, refresh, confirm). Read-only lookups, cancel, and the
   * tracking of already-broadcast jobs are not gated: an owner-confirmed
   * transfer must keep being followed to arrival while the feature is masked.
   */
  private disabledResult(): { ok: false; error: string } | null {
    return this.enabled ? null : { ok: false, error: ASSET_BRIDGE_DISABLED_MESSAGE };
  }

  private emit(view: AssetBridgeJobView): void {
    this.deps.emitJobUpdated?.(structuredClone(view));
  }

  private save(record: AssetBridgeJobRecord): void {
    record.view.updatedAt = this.now();
    this.store.update(record.view.jobId, { view: record.view });
    this.emit(record.view);
  }

  private applyLazyExpiry(record: AssetBridgeJobRecord | null): AssetBridgeJobRecord | null {
    if (record?.view.state === 'quote' && record.view.quoteExpiresAt <= this.now()) {
      record.view.state = 'expired';
      this.save(record);
    }
    return record;
  }

  get(jobId: string): AssetBridgeJobView | null {
    return this.applyLazyExpiry(this.store.get(jobId))?.view ?? null;
  }

  getRecord(jobId: string): AssetBridgeJobRecord | null {
    return this.applyLazyExpiry(this.store.get(jobId));
  }

  listByMetabot(metabotId: number, limit = 5): AssetBridgeJobView[] {
    return this.store.listByMetabot(metabotId, limit).map((record) => this.applyLazyExpiry(record)?.view).filter(Boolean) as AssetBridgeJobView[];
  }

  async listSupportedAssets(): Promise<OctopusAssetListData> {
    const disabled = this.disabledResult();
    if (disabled) throw new Error(disabled.error);
    return await this.client.assetList();
  }

  resolveScenario(assetList: OctopusAssetListData, assetInput: string, fromChain: 'btc' | 'mvc'): ResolvedScenario {
    const asset = String(assetInput || '').trim().replace(/^\$+/, '');
    const upper = asset.toUpperCase();
    const lower = asset.toLowerCase();
    const pairs = assetList.assetList ?? [];
    const btcPair = pairs.find((pair) => pair.network === 'BTC');
    if ((upper === 'BTC' || upper === 'MBTC' || upper === 'WBTC') && fromChain === 'btc') {
      if (!btcPair) throw new Error(`Unknown asset ${assetInput}. Supported: ${this.supportedSymbols(assetList).join(', ')}`);
      return { scenario: 'btc_mint', pair: btcPair, network: 'BTC', direction: 'mint' };
    }
    if ((upper === 'BTC' || upper === 'MBTC' || upper === 'WBTC') && fromChain === 'mvc') {
      if (!btcPair) throw new Error(`Unknown asset ${assetInput}. Supported: ${this.supportedSymbols(assetList).join(', ')}`);
      return { scenario: 'btc_redeem', pair: btcPair, network: 'BTC', direction: 'redeem' };
    }
    const pair = pairs.find(
      (candidate) =>
        candidate.network === 'MRC20'
        && (
          candidate.originTokenId.toLowerCase() === lower
          || candidate.targetTokenGenesis.toLowerCase() === lower
          || candidate.originSymbol.toUpperCase() === upper
          || candidate.targetSymbol.toUpperCase() === upper
        ),
    );
    if (!pair) throw new Error(`Unknown asset ${assetInput}. Supported: ${this.supportedSymbols(assetList).join(', ')}`);
    return {
      scenario: fromChain === 'btc' ? 'mrc20_mint' : 'mrc20_redeem',
      pair,
      network: 'MRC20',
      direction: fromChain === 'btc' ? 'mint' : 'redeem',
    };
  }

  supportedSymbols(assetList: OctopusAssetListData): string[] {
    const symbols = new Set<string>();
    for (const pair of assetList.assetList ?? []) {
      if (pair.network === 'BTC') {
        const mapped = normalizeBridgeSymbol(pair.targetSymbol || 'mBTC', {
          network: 'BTC',
          side: 'target',
          genesis: pair.targetTokenGenesis,
        });
        symbols.add(`BTC/${mapped}`);
      } else {
        symbols.add(pair.originSymbol);
      }
    }
    return Array.from(symbols);
  }

  async createQuote(input: CreateAssetBridgeQuoteInput): Promise<AssetBridgeJobView> {
    const disabled = this.disabledResult();
    if (disabled) throw new Error(disabled.error);
    if (!input.sessionId) throw new Error('sessionId is required');
    if (!Number.isInteger(input.metabotId) || input.metabotId <= 0) throw new Error('metabotId is required');
    if (!input.amount?.trim()) throw new Error('amount is required');
    const assetList = await this.client.assetList();
    const resolved = this.resolveScenario(assetList, input.asset, input.fromChain);
    return await this.buildQuoteJob(input, assetList, resolved, `ab_${randomUUID()}`);
  }

  /**
   * Pool liquidity cap blocker. ANY non-empty numeric cap is authoritative —
   * including "0", which the bridge API uses for an empty/unavailable vault
   * while the direction flag still reads enabled. Treating "0" as "no cap"
   * would let an owner confirm a bridge the backend cannot pay out.
   */
  private poolCapBlockerFor(
    resolved: ResolvedScenario,
    quote: OctopusFeeQuote,
    amountDisplay: string,
  ): AssetBridgeBlocker | null {
    const isMint = resolved.direction === 'mint';
    const rawPoolCap = isMint ? quote.maxSingleMintAmount : quote.maxSingleRedeemAmount;
    const capText = typeof rawPoolCap === 'string' && rawPoolCap.trim() ? rawPoolCap.trim() : null;
    if (capText === null) return null;
    const cap = dec(capText);
    if (!cap.isFinite()) return null;
    const replenishHint = typeof quote.hotVaultReplenishingMessage === 'string' && quote.hotVaultReplenishingMessage.trim()
      ? ` (${quote.hotVaultReplenishingMessage.trim()})`
      : '';
    if (cap.lte(0)) {
      return blocker(
        'pool_cap',
        `Pool liquidity for this direction is currently unavailable (max ${capText})${replenishHint}.`,
        `当前方向池子流动性暂不可用（上限 ${capText}）${replenishHint}。`,
      );
    }
    if (dec(amountDisplay).gt(cap)) {
      return blocker(
        'pool_cap',
        `Pool liquidity allows at most ${capText}, entered ${amountDisplay}${replenishHint}.`,
        `池子流动性最多支持 ${capText}，当前为 ${amountDisplay}${replenishHint}。`,
      );
    }
    return null;
  }

  private isDefinitiveSubmitRejection(error: unknown): boolean {
    if (!(error instanceof OctopusBridgeApiError)) return false;
    if (error.status === 200) return true;
    return error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
  }

  private markSubmitUncertain(record: AssetBridgeJobRecord): void {
    record.view.error = {
      messageEn: 'The bridge submit response was unclear (network timeout or disconnect). The order may still be processing — checking its status before any retry; do not start a second bridge for this amount yet.',
      messageZh: '桥接提交结果不明确（网络超时或中断），订单可能仍在处理。系统正在核对该订单状态，重试前请勿再次发起同金额桥接。',
      fundsMoved: true,
    };
    this.markBridging(record);
  }

  private maybeExpireUncertainSubmit(record: AssetBridgeJobRecord): void {
    if (record.view.state !== 'bridging' || !record.view.error) return;
    const since = record.view.broadcastAt ?? record.view.updatedAt;
    if (this.now() - since < SUBMIT_RECONCILE_TIMEOUT_MS) return;
    if (typeof record.view.confirmations === 'number' && record.view.confirmations > 0) return;
    record.view.state = 'failed';
    record.view.stage = null;
    record.view.error = {
      messageEn: 'Bridge submit could not be confirmed within 10 minutes. The source transaction may or may not have been broadcast — keep this order id and check with MetaID Market Bridge support before retrying.',
      messageZh: '桥接提交在 10 分钟内未能确认，源链交易可能已广播也可能未广播。重试前请保留订单号并先向 MetaID Market 跨链桥支持确认。',
      fundsMoved: true,
    };
    this.save(record);
    void this.notifyOnce(record).catch(() => undefined);
  }

  private async buildQuoteJob(input: CreateAssetBridgeQuoteInput, assetList: OctopusAssetListData, resolved: ResolvedScenario, jobId: string, capture?: AssetBridgeJobRecord[]): Promise<AssetBridgeJobView> {
    const context = await (this.deps.deriveWalletContext ?? deriveAssetBridgeWalletContext)(this.metabotStore, input.metabotId);
    const btcFeeRate = Math.max(1, num(input.btcFeeRate, num(assetList.feeBtc, 2)));
    const quote = await this.client.feeQuote({
      network: resolved.network,
      direction: resolved.direction,
      originTokenId: resolved.pair.originTokenId,
      btcFeeRate,
    });
    const btcUtxos = await (this.deps.fetchBtcUtxos ?? fetchBtcUtxosForTransfer)(context.btcAddress).catch(() => []);
    // BUG-1: the transfer wallet addresses the legacy P2PKH form only, but the
    // identity key's native SegWit (P2WPKH bc1q...) form is the SAME key and
    // funds can sit there (Lyra: 52,000 sats stranded on bc1qfwa34...). The
    // quote's AVAILABILITY merges both forms; the signer-facing utxo list
    // (`btcUtxos`, dry-runs + max math) stays legacy-only because the send
    // lane signs from the SameAsMvc wallet and cannot spend P2WPKH inputs yet.
    const segwitForms = btcSameKeyAddressForms(context.btcAddress);
    const segwitAddress = segwitForms?.segwit && segwitForms.segwit !== context.btcAddress ? segwitForms.segwit : null;
    const segwitBtcUtxos = segwitAddress
      ? await (this.deps.fetchBtcUtxos ?? fetchBtcUtxosForTransfer)(segwitAddress).catch(() => [])
      : [];
    const mvcUtxos = await (this.deps.fetchMvcUtxos ?? fetchMvcAddressUtxos)(context.mvcAddress).catch(() => []);
    const segwitSats = (segwitBtcUtxos as any[]).reduce((sum: number, utxo: any) => sum + num(utxo.satoshis), 0);
    const legacyBtcSats = (btcUtxos as any[]).reduce((sum: number, utxo: any) => sum + num(utxo.satoshis), 0);
    const btcSats = legacyBtcSats + segwitSats;
    const mvcSats = (mvcUtxos as any[]).reduce((sum: number, utxo: any) => sum + num(utxo.satoshis), 0);
    const precisionDecimals = Math.max(0, num(resolved.pair.decimals) - num(resolved.pair.trimDecimals));
    const mrc20Assets = await (this.deps.listMrc20Assets ?? listMrc20Assets)(context.btcAddress).catch(() => []);
    const ftAssets = await (this.deps.listMvcFtAssets ?? listMvcFtAssets)(context.mvcAddress).catch(() => []);
    const mrc20Asset = mrc20Assets.find((asset) => asset.mrc20Id === resolved.pair.originTokenId);
    const ftAsset = ftAssets.find((asset) => asset.genesis === resolved.pair.targetTokenGenesis && asset.codeHash === resolved.pair.targetTokenCodeHash);

    const isMint = resolved.direction === 'mint';
    const isBtcPair = resolved.network === 'BTC';
    const sourceStandard = resolved.scenario === 'btc_mint' ? 'native' : resolved.scenario === 'mrc20_mint' ? 'mrc20' : 'mvc-ft';
    const targetStandard = resolved.scenario === 'btc_redeem' ? 'native' : resolved.scenario === 'mrc20_redeem' ? 'mrc20' : 'mvc-ft';
    const sourceAssetDisplay = resolved.scenario === 'btc_mint'
      ? dec(btcSats).div(1e8).toFixed(8)
      : resolved.scenario === 'mrc20_mint'
        ? String(mrc20Asset?.balance.display ?? '0')
        : String(ftAsset?.balance.display ?? '0');

    const serviceBtc = isMint ? num(quote.btcFeeSats) : num(quote.btcServiceFeeSats);
    const serviceMvc = isMint ? 0 : num(quote.mvcServiceFeeSats);
    const bridgeMinerBtc = isMint ? 0 : num(quote.btcBridgeMinerFeeSats) + num(quote.btcPostageSats);
    const bridgeMinerMvc = isMint ? 0 : num(quote.mvcBridgeMinerFeeSats);
    const walletMinerMvc = isMint ? 0 : Math.max(0, num(quote.estNetworkMinerMvcSats) - num(quote.mvcBridgeMinerFeeSats));
    const blockers: AssetBridgeBlocker[] = [];
    let amountDisplay = String(input.amount).trim();
    let amountSats = 0;
    let amountBaseUnits = '0';

    const requestedMax = amountDisplay.toLowerCase() === 'max';
    if (requestedMax) {
      if (resolved.scenario === 'btc_mint') {
        try {
          amountSats = await calculateBtcMintMaxAmount({
            context,
            serviceAddress: quote.btcFeeAddress,
            serviceSats: Math.ceil(serviceBtc),
            feeRate: btcFeeRate,
            utxos: btcUtxos as any,
          });
        } catch {
          const roughFee = Math.max(BTC_DUST_MIN, Math.ceil(btcUtxos.length * 148 * btcFeeRate + 2 * 34 * btcFeeRate + 10 * btcFeeRate));
          // Max stays signer-achievable: legacy-form sats only (BUG-1 keeps
          // the SegWit leg availability-visible, not signer-spendable).
          amountSats = Math.max(0, legacyBtcSats - serviceBtc - roughFee);
        }
        amountDisplay = dec(amountSats).div(1e8).toFixed(8);
      } else if (resolved.scenario === 'mrc20_mint') {
        amountDisplay = sourceAssetDisplay;
      } else {
        amountDisplay = sourceAssetDisplay;
      }
    }

    const rawAmountInput = amountDisplay;
    const ftScaleDecimals = typeof ftAsset?.decimal === 'number' && Number.isFinite(ftAsset.decimal)
      ? Math.max(0, Math.floor(ftAsset.decimal))
      : precisionDecimals;
    if (resolved.scenario === 'btc_mint') {
      if (!requestedMax && hasPrecisionOverflow(rawAmountInput, 8)) {
        blockers.push(blocker('precision', 'BTC amount supports at most 8 decimal places.', 'BTC 数量最多支持 8 位小数。'));
      }
      amountSats = requestedMax ? amountSats : Math.floor(dec(amountDisplay).mul(1e8).toNumber());
      amountDisplay = dec(amountSats).div(1e8).toFixed(8);
    } else if (resolved.scenario === 'mrc20_mint') {
      amountBaseUnits = amountDisplay;
    } else {
      amountBaseUnits = baseFromDisplay(amountDisplay, ftScaleDecimals);
      if (resolved.scenario === 'btc_redeem') amountSats = Math.floor(dec(amountDisplay).mul(1e8).toNumber());
    }

    if (!dec(amountDisplay).isFinite() || dec(amountDisplay).lte(0)) {
      blockers.push(blocker('insufficient_asset', 'Amount must be positive.', '数量必须大于 0。'));
    }
    if ((resolved.scenario === 'mrc20_mint' || resolved.scenario === 'mrc20_redeem') && hasPrecisionOverflow(rawAmountInput, precisionDecimals)) {
      blockers.push(blocker('precision', `Amount supports at most ${precisionDecimals} decimal places.`, `数量最多支持 ${precisionDecimals} 位小数。`));
    }
    if (resolved.scenario === 'btc_redeem' && hasPrecisionOverflow(rawAmountInput, 8)) {
      blockers.push(blocker('precision', 'mBTC amount supports at most 8 decimal places.', 'mBTC 数量最多支持 8 位小数。'));
    }
    if (dec(amountDisplay).gt(dec(sourceAssetDisplay))) {
      blockers.push(blocker('insufficient_asset', `Need ${amountDisplay}, available ${sourceAssetDisplay}.`, `需要 ${amountDisplay}，当前可用 ${sourceAssetDisplay}。`));
    }

    if (isBtcPair) {
      const min = num(assetList.amountLimitMinimum, 0);
      const max = num(assetList.amountLimitMaximum, Infinity);
      if (amountSats && amountSats < Math.max(min, BTC_DUST_MIN)) blockers.push(blocker('below_minimum', `Need at least ${Math.max(min, BTC_DUST_MIN)} sats, entered ${amountSats} sats.`, `至少需要 ${Math.max(min, BTC_DUST_MIN)} sats，当前为 ${amountSats} sats。`));
      if (amountSats && amountSats > max) blockers.push(blocker('above_maximum', `Maximum is ${max} sats, entered ${amountSats} sats.`, `最大为 ${max} sats，当前为 ${amountSats} sats。`));
    }
    const rawPoolCap = isMint ? quote.maxSingleMintAmount : quote.maxSingleRedeemAmount;
    const poolCapDisplay = typeof rawPoolCap === 'string' && rawPoolCap.trim() ? rawPoolCap.trim() : null;
    const poolCapBlocker = this.poolCapBlockerFor(resolved, quote, amountDisplay);
    if (poolCapBlocker) blockers.push(poolCapBlocker);

    if ((isMint && resolved.pair.isEnableMint === false) || (!isMint && resolved.pair.isEnableRedeem === false) || (isMint && assetList.mintPaused)) {
      const raw = isMint && assetList.mintPaused ? String(assetList.mintPausedMessage || 'Mint is paused') : 'This bridge direction is disabled';
      blockers.push(blocker('direction_disabled', raw, raw));
    }

    const fees = totals({
      ...zeroFees(btcFeeRate),
      serviceBtcSats: Math.ceil(serviceBtc),
      serviceMvcSats: Math.ceil(serviceMvc),
      bridgeMinerBtcSats: Math.ceil(bridgeMinerBtc),
      bridgeMinerMvcSats: Math.ceil(bridgeMinerMvc),
      walletMinerMvcSats: Math.ceil(walletMinerMvc),
      walletMinerMvcEstimated: !isMint,
    });

    // BUG-1: availability includes the same-key SegWit form, but the signer
    // can only spend the legacy form today — say which part of "available"
    // is not yet signer-spendable instead of letting the number mislead.
    const segwitAvailabilityNote = segwitSats > 0 && segwitAddress
      ? ` (${segwitSats} sats on same-key SegWit ${segwitAddress} not yet signer-spendable)`
      : '';
    const segwitAvailabilityNoteZh = segwitSats > 0 && segwitAddress
      ? `（其中 ${segwitSats} sats 在同钥 SegWit 地址 ${segwitAddress}，暂不可签名动用）`
      : '';

    // Exact BTC miner-fee dry-runs where possible. A funds failure is a quote blocker, not an exception.
    if (blockers.length === 0) {
      try {
        const signBtc = this.deps.signBtc ?? signBtcBridgeSend;
        if (resolved.scenario === 'btc_mint') {
          const dryOutputs: Array<{ address: string; satoshis: number }> = [
            { address: quote.btcFeeAddress, satoshis: Math.max(BTC_DUST_MIN, amountSats) },
          ];
          if (Math.ceil(serviceBtc) > 0 && quote.btcFeeAddress) {
            dryOutputs.push({ address: quote.btcFeeAddress, satoshis: Math.max(BTC_DUST_MIN, Math.ceil(serviceBtc)) });
          }
          const dry = await signBtc({
            context,
            outputs: dryOutputs,
            feeRate: btcFeeRate,
            utxos: btcUtxos as any,
          });
          fees.walletMinerBtcSats = dry.feeSats;
        } else if (resolved.scenario === 'mrc20_mint') {
          const execute = this.deps.executeMrc20Transfer ?? executeMrc20Transfer;
          const dry = await execute(this.metabotStore, {
            metabotId: input.metabotId,
            asset: {
              mrc20Id: resolved.pair.originTokenId,
              decimal: Math.max(0, num(resolved.pair.decimals)),
              address: context.btcAddress,
              symbol: resolved.pair.originSymbol,
            },
            toAddress: quote.btcFeeAddress,
            amount: amountDisplay,
            feeRate: btcFeeRate,
          }, undefined, {
            service: { address: quote.btcFeeAddress, satoshis: Math.ceil(serviceBtc) },
            dryRun: true,
          });
          fees.walletMinerBtcSats = Math.ceil(num(dry.totalFeeSats));
        } else {
          const redeemBtcFeeSats = Math.ceil(serviceBtc + bridgeMinerBtc);
          if (redeemBtcFeeSats > 0 && quote.btcFeeAddress) {
            const dry = await signBtc({
              context,
              outputs: [{ address: quote.btcFeeAddress, satoshis: Math.max(BTC_DUST_MIN, redeemBtcFeeSats) }],
              feeRate: btcFeeRate,
              utxos: btcUtxos as any,
            });
            fees.walletMinerBtcSats = dry.feeSats;
          } else {
            fees.walletMinerBtcSats = 0;
          }
        }
      } catch (error) {
        const message = errMsg(error);
        if (/insufficient|No BTC UTXOs|inscription-carrier|outputs below/i.test(message)) {
          blockers.push(blocker('insufficient_btc_fee', `Need BTC for fees; available ${btcSats} sats${segwitAvailabilityNote}.`, `BTC 手续费不足；当前可用 ${btcSats} sats${segwitAvailabilityNoteZh}。`));
        } else if (/Not enough MRC20 UTXOs|No MRC20 UTXOs/i.test(message)) {
          blockers.push(blocker('insufficient_asset', `Need ${amountDisplay}, available ${sourceAssetDisplay}.`, `需要 ${amountDisplay}，当前可用 ${sourceAssetDisplay}。`));
        } else {
          throw error;
        }
      }
    }
    totals(fees);

    if (btcSats < fees.totalBtcSats + (resolved.scenario === 'btc_mint' ? amountSats : 0)) {
      blockers.push(blocker('insufficient_btc_fee', `Need ${fees.totalBtcSats + (resolved.scenario === 'btc_mint' ? amountSats : 0)} sats BTC including source/fees, available ${btcSats} sats${segwitAvailabilityNote}.`, `含源资产和费用共需 ${fees.totalBtcSats + (resolved.scenario === 'btc_mint' ? amountSats : 0)} sats BTC，当前可用 ${btcSats} sats${segwitAvailabilityNoteZh}。`));
    }
    if (!isMint && mvcSats < fees.totalMvcSats) {
      blockers.push(blocker('insufficient_mvc_fee', `Need ${fees.totalMvcSats} sats MVC for fees, available ${mvcSats} sats.`, `MVC 手续费共需 ${fees.totalMvcSats} sats，当前可用 ${mvcSats} sats。`));
    }

    const confirmationAmount = resolved.scenario === 'btc_mint' ? amountSats : resolved.scenario === 'btc_redeem' ? num(amountBaseUnits) : 0;
    const seqSide = resolved.network === 'BTC' ? (isMint ? 'BTC' : 'MVC') : isMint ? 'MRC20' : 'MVC';
    let blocks = confirmNumberBySeqAndAmount(confirmationAmount, assetList.confirmSequence, seqSide as any);
    if (resolved.scenario === 'mrc20_mint') blocks = Math.max(blocks, 3);
    const metabot = this.metabotStore.getMetabotById(input.metabotId);
    const btcMappedSymbol = normalizeBridgeSymbol(resolved.pair.targetSymbol || 'mBTC', {
      network: 'BTC',
      side: 'target',
      genesis: resolved.pair.targetTokenGenesis,
    });
    const symbol = isBtcPair ? (fromChainIsBtc(resolved) ? 'BTC' : btcMappedSymbol) : resolved.pair.originSymbol;
    const targetSymbol = isBtcPair ? (fromChainIsBtc(resolved) ? btcMappedSymbol : 'BTC') : resolved.pair.targetSymbol;
    const receiveAmountDisplay = amountDisplay;
    const view: AssetBridgeJobView = {
      jobId,
      metabotId: input.metabotId,
      metabotName: String((metabot as any)?.name || `MetaBot ${input.metabotId}`),
      sessionId: input.sessionId,
      scenario: resolved.scenario,
      sourceChain: isMint ? 'btc' : 'mvc',
      targetChain: isMint ? 'mvc' : 'btc',
      sourceStandard: sourceStandard as any,
      targetStandard: targetStandard as any,
      symbol,
      targetSymbol,
      amountDisplay,
      receiveAmountDisplay,
      fromAddress: isMint ? context.btcAddress : context.mvcAddress,
      receiveAddress: isMint ? context.mvcAddress : context.btcAddress,
      btcAddress: context.btcAddress,
      mvcAddress: context.mvcAddress,
      fees,
      balances: { sourceAssetDisplay, btcSats, mvcSats },
      blockers,
      poolCapDisplay,
      eta: { blocks, blockChain: isMint ? 'btc' : 'mvc', minutes: blocks * 10 + 1 },
      quoteExpiresAt: this.now() + QUOTE_TTL_MS,
      state: 'quote',
      stage: null,
      orderId: null,
      sourceTxid: null,
      targetTxid: null,
      requiredConfirmations: null,
      confirmations: null,
      lastConfirmationAt: null,
      broadcastAt: null,
      completedAt: null,
      feesPaid: null,
      error: null,
      notice: null,
      onComplete: input.onComplete?.trim() || null,
      updatedAt: this.now(),
    };
    const record: AssetBridgeJobRecord = {
      view,
      metabotId: input.metabotId,
      sessionId: input.sessionId,
      originTokenId: resolved.pair.originTokenId,
      quoteJson: {
        input,
        quote,
        pair: resolved.pair,
        amountBaseUnits,
        amountSats,
        precisionDecimals,
        ftScaleDecimals,
        publicKey: context.publicKey,
        publicKeySign: context.publicKeySign,
        mvcPublicKey: context.mvcPublicKey ?? context.publicKey,
        mvcPublicKeySign: context.mvcPublicKeySign ?? context.publicKeySign,
      },
      orderJson: null,
      signedJson: null,
      notifiedAt: null,
      noticeSessionId: null,
      createdAt: this.now(),
    };
    if (capture) {
      capture.push(record);
    } else {
      this.store.insert(record);
      this.emit(view);
    }
    return structuredClone(view);
  }

  async refreshQuote(jobId: string): Promise<{ ok: boolean; job?: AssetBridgeJobView; error?: string }> {
    const disabled = this.disabledResult();
    if (disabled) return disabled;
    try {
      const record = this.applyLazyExpiry(this.store.get(jobId));
      if (!record || (record.view.state !== 'quote' && record.view.state !== 'expired')) throw new Error('Only quote or expired jobs can be refreshed');
      const input = record.quoteJson.input as CreateAssetBridgeQuoteInput;
      const assetList = await this.client.assetList();
      const resolved = this.resolveScenario(assetList, input.asset, input.fromChain);
      // Rebuild into a fresh row shape, then preserve identity/state fields.
      const temp = await this.buildQuotePreviewOnly(input, assetList, resolved, jobId);
      // Re-check persisted state after async network work so a concurrent
      // confirm() or cancel() cannot be overwritten back to 'quote'.
      const latest = this.applyLazyExpiry(this.store.get(jobId));
      if (!latest || (latest.view.state !== 'quote' && latest.view.state !== 'expired')) {
        throw new Error('Only quote or expired jobs can be refreshed');
      }
      const { __quoteJson: refreshedQuoteJson, ...tempView } = temp as AssetBridgeJobView & { __quoteJson?: Record<string, unknown> };
      latest.view = { ...tempView, jobId, state: 'quote', updatedAt: this.now() };
      latest.quoteJson = { ...latest.quoteJson, ...(refreshedQuoteJson ?? {}) };
      this.store.update(jobId, { view: latest.view, quoteJson: latest.quoteJson });
      this.emit(latest.view);
      return { ok: true, job: structuredClone(latest.view) };
    } catch (error) {
      return { ok: false, error: errMsg(error) };
    }
  }

  private async buildQuotePreviewOnly(input: CreateAssetBridgeQuoteInput, assetList: OctopusAssetListData, resolved: ResolvedScenario, jobId: string): Promise<AssetBridgeJobView & { __quoteJson?: unknown }> {
    const captured: AssetBridgeJobRecord[] = [];
    await this.buildQuoteJob(input, assetList, resolved, jobId, captured);
    if (!captured.length) throw new Error('Failed to rebuild quote');
    const view = captured[0].view as AssetBridgeJobView & { __quoteJson?: unknown };
    view.__quoteJson = captured[0].quoteJson;
    return view;
  }

  cancel(jobId: string): { ok: boolean; job?: AssetBridgeJobView; error?: string } {
    const record = this.applyLazyExpiry(this.store.get(jobId));
    if (!record) return { ok: false, error: 'job not found' };
    if (record.view.state !== 'quote') return { ok: false, error: 'Only an unconfirmed quote can be cancelled' };
    if (record.orderJson?.orderId && typeof this.client.cancelPrepayOrder === 'function') {
      void this.client.cancelPrepayOrder(String(record.orderJson.orderId)).catch(() => undefined);
    }
    record.view.state = 'cancelled';
    this.save(record);
    return { ok: true, job: structuredClone(record.view) };
  }

  async confirm(jobId: string): Promise<{ ok: boolean; job?: AssetBridgeJobView; error?: string }> {
    const disabled = this.disabledResult();
    if (disabled) return disabled;
    const record = this.applyLazyExpiry(this.store.get(jobId));
    if (!record) return { ok: false, error: 'job not found' };
    if (record.view.state !== 'quote') return { ok: false, error: 'Quote is no longer confirmable' };
    if (record.view.blockers.length) return { ok: false, error: record.view.blockers[0].messageEn };
    assertChainWriteAllowed();
    record.view.state = 'signing';
    this.save(record);
    try {
      const assetList = await this.client.assetList();
      const input = record.quoteJson.input as CreateAssetBridgeQuoteInput;
      const resolved = this.resolveScenario(assetList, input.asset, input.fromChain);
      if ((resolved.direction === 'mint' && resolved.pair.isEnableMint === false) || (resolved.direction === 'redeem' && resolved.pair.isEnableRedeem === false) || (resolved.direction === 'mint' && assetList.mintPaused)) {
        throw new Error('This bridge direction is no longer enabled');
      }
      // Re-check live pool liquidity before creating an order / signing: the
      // quote can be up to 10 minutes old and the hot vault cap may have hit 0.
      try {
        const freshQuote = await this.client.feeQuote({
          network: resolved.network,
          direction: resolved.direction,
          originTokenId: resolved.pair.originTokenId,
          btcFeeRate: record.view.fees.btcFeeRate,
        });
        const poolBlocker = this.poolCapBlockerFor(resolved, freshQuote, record.view.amountDisplay);
        if (poolBlocker) {
          record.view.state = 'quote';
          record.view.blockers = [...record.view.blockers.filter((item) => item.code !== 'pool_cap'), poolBlocker];
          record.view.error = { messageEn: poolBlocker.messageEn, messageZh: poolBlocker.messageZh, fundsMoved: false };
          this.save(record);
          return { ok: false, job: structuredClone(record.view), error: poolBlocker.messageEn };
        }
      } catch {
        // Best-effort live check; the quote-time cap check already ran.
      }
      const isMintScenario = record.view.scenario === 'btc_mint' || record.view.scenario === 'mrc20_mint';
      const btcPublicKey = String(record.quoteJson.publicKey);
      const btcPublicKeySign = String(record.quoteJson.publicKeySign);
      const mvcPublicKey = String(record.quoteJson.mvcPublicKey || record.quoteJson.publicKey);
      const mvcPublicKeySign = String(record.quoteJson.mvcPublicKeySign || record.quoteJson.publicKeySign);
      const order = await this.client.createPrepayOrder(record.view.scenario, {
        amount: record.view.scenario === 'btc_mint' ? String(Math.floor(num(record.quoteJson.amountSats))) : record.view.scenario === 'mrc20_mint' ? record.view.amountDisplay : String(record.quoteJson.amountBaseUnits),
        originTokenId: record.originTokenId,
        addressType: 'P2PKH',
        publicKey: isMintScenario ? btcPublicKey : mvcPublicKey,
        publicKeySign: isMintScenario ? btcPublicKeySign : mvcPublicKeySign,
        publicKeyReceive: isMintScenario ? mvcPublicKey : btcPublicKey,
        publicKeyReceiveSign: isMintScenario ? mvcPublicKeySign : btcPublicKeySign,
        btcFeeRate: record.view.fees.btcFeeRate,
      });
      // Octopus btcFeeSats/mvcFeeSats are the total fee outputs: service fee
      // plus bridge-paid miner/postage components on redeem.
      const quotedBtc = Math.max(record.view.fees.serviceBtcSats + record.view.fees.bridgeMinerBtcSats, 0);
      const quotedMvc = Math.max(record.view.fees.serviceMvcSats + record.view.fees.bridgeMinerMvcSats, 0);
      const createdBtc = num(
        order.btcFeeSats,
        num(order.btcServiceFeeSats) + num(order.btcBridgeMinerFeeSats) + num(order.btcPostageSats),
      );
      const createdMvc = num(order.mvcFeeSats, num(order.mvcServiceFeeSats) + num(order.mvcBridgeMinerFeeSats));
      if (createdBtc > ceilFee(quotedBtc) || createdMvc > ceilFee(quotedMvc)) {
        record.view.state = 'quote';
        record.orderJson = null;
        this.store.update(jobId, { view: record.view, orderJson: null });
        await this.refreshQuote(jobId);
        const refreshed = this.store.get(jobId);
        if (refreshed) {
          refreshed.view.error = { messageEn: 'Fees changed; please confirm again', messageZh: '费用已变化，请重新确认', fundsMoved: false };
          this.save(refreshed);
          return { ok: false, job: structuredClone(refreshed.view), error: 'Fees changed; please confirm again' };
        }
        record.view.error = { messageEn: 'Fees changed; please confirm again', messageZh: '费用已变化，请重新确认', fundsMoved: false };
        this.save(record);
        return { ok: false, job: structuredClone(record.view), error: 'Fees changed; please confirm again' };
      }
      const orderMismatch = validateCreatedBridgeOrder({
        order,
        quotedQuote: record.quoteJson.quote as OctopusFeeQuote | undefined,
        view: record.view,
        amountSats: Math.floor(num(record.quoteJson.amountSats)),
        amountBaseUnits: String(record.quoteJson.amountBaseUnits ?? ''),
        createdBtc,
        createdMvc,
      });
      if (orderMismatch) {
        if (order.orderId && typeof this.client.cancelPrepayOrder === 'function') {
          void this.client.cancelPrepayOrder(String(order.orderId)).catch(() => undefined);
        }
        throw new Error(orderMismatch);
      }
      record.orderJson = order as Record<string, unknown>;
      record.view.orderId = order.orderId;
      const orderConfirmations = num(order.confirmNumber, record.view.eta.blocks);
      record.view.requiredConfirmations = record.view.scenario === 'mrc20_mint' ? Math.max(orderConfirmations, 3) : orderConfirmations;
      const context = await (this.deps.deriveWalletContext ?? deriveAssetBridgeWalletContext)(this.metabotStore, record.metabotId);
      const signer = this.deps.signScenario ?? signAssetBridgeScenario;
      let mrc20Submitted = false;
      const mrc20SubmitSigned = record.view.scenario === 'mrc20_mint'
        ? async (hexes: { commitTxHex: string; revealTxHex: string; totalFeeSats?: number }) => {
            const commitTxId = summarizeRawTx(hexes.commitTxHex).txid;
            const revealTxId = summarizeRawTx(hexes.revealTxHex).txid;
            record.signedJson = {
              scenario: record.view.scenario,
              sourceTxid: revealTxId,
              txHexList: [hexes.commitTxHex, hexes.revealTxHex],
              commitTxId,
              revealTxId,
            };
            record.view.sourceTxid = revealTxId;
            if (typeof hexes.totalFeeSats === 'number' && Number.isFinite(hexes.totalFeeSats)) {
              record.view.feesPaid = { ...record.view.fees, walletMinerBtcSats: Math.ceil(hexes.totalFeeSats), walletMinerMvcSats: 0 };
              totals(record.view.feesPaid);
            }
            this.store.update(jobId, { view: record.view, orderJson: record.orderJson, signedJson: record.signedJson });
            try {
              await this.client.submitPrepayOrder('mrc20_mint', { orderId: order.orderId, txHexList: [hexes.commitTxHex, hexes.revealTxHex] });
            } catch (submitError) {
              // Because this submit happens inside the MRC-20 signing flow,
              // apply the same server-persistence resume rule here that the
              // outer submit path applies for the other three scenarios.
              try {
                const status = await this.client.getOrderStatus(order.orderId);
                if (status.kind === 'ok' && status.data.sourceTxid) {
                  record.view.sourceTxid = status.data.sourceTxid;
                  mrc20Submitted = true;
                  return { commitTxId, revealTxId };
                }
              } catch {
                // best effort only
              }
              if (this.isDefinitiveSubmitRejection(submitError)) throw submitError;
              throw new SubmitOutcomeUnknownError(errMsg(submitError));
            }
            mrc20Submitted = true;
            return { commitTxId, revealTxId };
          }
        : undefined;
      const signed = await signer({
        store: this.metabotStore,
        metabotId: record.metabotId,
        scenario: record.view.scenario,
        context,
        order: {
          bridgeAddress: order.bridgeAddress,
          btcFeeSats: createdBtc,
          btcFeeAddress: String(order.btcFeeAddress || ''),
          mvcFeeSats: createdMvc,
          mvcFeeAddress: String(order.mvcFeeAddress || ''),
          btcFeeRate: num(order.btcFeeRate, record.view.fees.btcFeeRate),
        },
        amount: record.view.scenario === 'btc_mint' ? String(Math.floor(num(record.quoteJson.amountSats))) : record.view.amountDisplay,
        amountBaseUnits: String(record.quoteJson.amountBaseUnits),
        btcFeeRate: record.view.fees.btcFeeRate,
        mvcFeeRate: num(assetList.feeMvc, 1),
        token: {
          codeHash: resolved.pair.targetTokenCodeHash,
          genesis: resolved.pair.targetTokenGenesis,
          decimal: num(record.quoteJson.ftScaleDecimals, num(record.quoteJson.precisionDecimals)),
        },
        mrc20TokenId: resolved.pair.originTokenId,
        mrc20Decimal: num(resolved.pair.decimals),
        walletMinerMvcSats: record.view.fees.walletMinerMvcSats,
        ...(mrc20SubmitSigned ? { mrc20SubmitSigned } : {}),
        deps: { ...(this.deps.signerDeps ?? {}), executeMrc20Transfer: this.deps.signerDeps?.executeMrc20Transfer ?? executeMrc20Transfer },
      } as any);
      record.signedJson = signed as unknown as Record<string, unknown>;
      record.view.sourceTxid = signed.sourceTxid || null;
      record.view.feesPaid = { ...record.view.fees, walletMinerBtcSats: Math.ceil(num(signed.walletMinerBtcSats)), walletMinerMvcSats: Math.ceil(num(signed.walletMinerMvcSats)) };
      totals(record.view.feesPaid);
      this.store.update(jobId, { view: record.view, orderJson: record.orderJson, signedJson: record.signedJson });
      this.emit(record.view);

      const submitInput: Record<string, unknown> = { orderId: order.orderId };
      if (record.view.scenario === 'btc_mint') submitInput.txHex = signed.txHex;
      else if (record.view.scenario === 'mrc20_mint') submitInput.txHexList = signed.txHexList;
      else Object.assign(submitInput, { txid: signed.txid, txHexList: signed.txHexList, mvcFeeTxHex: signed.mvcFeeTxHex, btcFeeTxHex: signed.btcFeeTxHex });
      try {
        if (!mrc20Submitted) await this.client.submitPrepayOrder(record.view.scenario, submitInput);
        this.markBridging(record);
        signed.postSubmit?.();
      } catch (submitError) {
        let serverTxid: string | null = null;
        try {
          const status = await this.client.getOrderStatus(order.orderId);
          if (status.kind === 'ok') serverTxid = status.data.sourceTxid;
        } catch {
          // best effort
        }
        if (serverTxid) {
          record.view.sourceTxid = serverTxid;
          console.warn(`[assetBridge] submit failed after server persisted source tx ${serverTxid}: ${errMsg(submitError)}`);
          record.view.error = null;
          this.markBridging(record);
          signed.postSubmit?.();
        } else if (this.isDefinitiveSubmitRejection(submitError)) {
          this.failBeforeBroadcast(record, errMsg(submitError));
        } else {
          // Timeout / disconnect / 5xx / unreadable response: the server may
          // have accepted and broadcast the signed tx. Never claim "No funds
          // were moved"; reconcile through the poller and stop on timeout.
          console.warn(`[assetBridge] submit outcome uncertain: ${errMsg(submitError)}`);
          this.markSubmitUncertain(record);
        }
      }
      const finalState = String(record.view.state);
      return { ok: finalState === 'bridging', job: structuredClone(record.view), error: finalState === 'bridging' ? undefined : record.view.error?.messageEn };
    } catch (error) {
      if (error instanceof SubmitOutcomeUnknownError) {
        console.warn(`[assetBridge] MRC-20 submit outcome uncertain: ${errMsg(error)}`);
        this.markSubmitUncertain(record);
        return { ok: true, job: structuredClone(record.view) };
      }
      this.failBeforeBroadcast(record, errMsg(error));
      return { ok: false, job: structuredClone(record.view), error: record.view.error?.messageEn || errMsg(error) };
    }
  }

  private failBeforeBroadcast(record: AssetBridgeJobRecord, message: string): void {
    record.view.state = 'failed';
    record.view.error = { messageEn: message || 'Bridge failed before broadcast', messageZh: message || '桥接在广播前失败', fundsMoved: false };
    this.save(record);
  }

  private markBridging(record: AssetBridgeJobRecord): void {
    const at = this.now();
    record.view.state = 'bridging';
    record.view.stage = 'confirming';
    record.view.confirmations = 0;
    record.view.broadcastAt = at;
    record.view.lastConfirmationAt = at;
    this.save(record);
    this.startPolling();
  }

  startPolling(): void {
    if (this.pollingActive) return;
    this.pollingActive = true;
    const generation = ++this.pollingGeneration;
    const tick = async () => {
      if (!this.pollingActive || generation !== this.pollingGeneration) return;
      this.timer = null;
      const jobs = this.store.listByState('bridging');
      if (!jobs.length) {
        this.stopPolling();
        return;
      }
      try {
        await this.pollOnce();
      } catch (error) {
        console.warn(`[assetBridge] poll tick: ${errMsg(error)}`);
      }
      if (!this.pollingActive || generation !== this.pollingGeneration) return;
      const remaining = this.store.listByState('bridging');
      if (!remaining.length) {
        this.stopPolling();
        return;
      }
      const hasSlow = remaining.some((job) => job.view.broadcastAt && this.now() - job.view.broadcastAt > SLOW_AFTER_MS);
      this.timer = setTimeout(tick, hasSlow ? POLL_SLOW_MS : POLL_FAST_MS);
      this.timer.unref?.();
    };
    this.timer = setTimeout(tick, 0);
    this.timer.unref?.();
  }

  stopPolling(): void {
    this.pollingActive = false;
    this.pollingGeneration += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  async recoverStartup(): Promise<void> {
    for (const record of this.store.listByState('signing')) {
      try {
        if (record.orderJson?.orderId) {
          const status = await this.client.getOrderStatus(String(record.orderJson.orderId));
          if (status.kind === 'ok' && status.data.sourceTxid) {
            record.view.sourceTxid = status.data.sourceTxid;
            this.markBridging(record);
          } else if (status.kind === 'ok' || status.kind === 'not_found') {
            this.failBeforeBroadcast(record, 'Interrupted before broadcast');
          } else if (record.view.sourceTxid) {
            // /orderStatus unsupported while a signed sourceTxid exists — keep tracking!
            this.markSubmitUncertain(record);
          } else {
            this.failBeforeBroadcast(record, 'Interrupted before broadcast');
          }
        } else {
          this.failBeforeBroadcast(record, 'Interrupted before broadcast');
        }
      } catch {
        // Offline / transient 5xx on startup: never falsely claim funds did not move
        // if an order was already created or signed — reconcile via the poller instead.
        if (record.orderJson?.orderId || record.signedJson || record.view.sourceTxid) {
          this.markSubmitUncertain(record);
        } else {
          this.failBeforeBroadcast(record, 'Interrupted before broadcast');
        }
      }
    }
    if (this.store.listByState('bridging').length) this.startPolling();
  }

  async pollOnce(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const record of this.store.listByState('bridging')) {
        try { await this.pollJob(record); } catch (error) { console.warn(`[assetBridge] poll ${record.view.jobId}: ${errMsg(error)}`); }
      }
    } finally {
      this.polling = false;
    }
  }

  private async pollJob(record: AssetBridgeJobRecord): Promise<void> {
    this.maybeExpireUncertainSubmit(record);
    if (record.view.state !== 'bridging') return;
    if (!record.orderJson?.orderId) return;
    let status: OctopusOrderStatusView | null = null;
    const result = await this.client.getOrderStatus(String(record.orderJson.orderId));
    if (result.kind === 'ok') status = result.data;
    else if (result.kind === 'unsupported' && record.view.sourceTxid) {
      const rows = await this.client.queryTransactionsByAddress({
        type: record.view.scenario === 'btc_mint' ? 'btcToMvc' : record.view.scenario === 'mrc20_mint' ? 'mrc20ToMvc' : record.view.scenario === 'btc_redeem' ? 'mvcToBtc' : 'mvcToMrc20',
        address: record.view.fromAddress,
        size: 50,
      });
      const row = rows.find((candidate) => String(candidate.originTxid || candidate.sourceTxid || '') === record.view.sourceTxid);
      if (row) {
        const stage = row.stage === 'pending_manual_review'
          ? 'pending_manual_review'
          : row.stage === 'failed' || row.status === 'failed'
            ? 'failed'
            : row.stage === 'completed' || (row.status === 'success' && row.targetTxid)
              ? 'completed'
              : row.stage === 'cancelled' || row.status === 'cancel'
                ? 'cancelled'
                : 'confirming';
        status = {
          stage,
          targetTxid: typeof row.targetTxid === 'string' ? row.targetTxid : null,
          targetTxids: typeof row.targetTxid === 'string' ? [row.targetTxid] : [],
          failureReason: null,
          sourceConfirmations: null,
          requiredConfirmations: record.view.requiredConfirmations || record.view.eta.blocks,
        } as OctopusOrderStatusView;
      }
    }
    if (!status) {
      this.maybeExpireUncertainSubmit(record);
      return;
    }
    const fingerprint = () => JSON.stringify({
      sourceTxid: record.view.sourceTxid,
      targetTxid: record.view.targetTxid,
      requiredConfirmations: record.view.requiredConfirmations,
      confirmations: record.view.confirmations,
      lastConfirmationAt: record.view.lastConfirmationAt,
      stage: record.view.stage,
      state: record.view.state,
      error: record.view.error,
    });
    const before = fingerprint();
    // Server-visible progress resolves an "uncertain submit" warning (changed
    // after `before` so the cleared error is persisted by the fingerprint check).
    if (
      record.view.error
      && (status.sourceTxid || status.stage === 'confirming' || status.stage === 'paying_out'
        || status.stage === 'pending_manual_review' || status.stage === 'completed')
    ) {
      record.view.error = null;
    }
    if (!record.view.sourceTxid && status.sourceTxid) record.view.sourceTxid = status.sourceTxid;
    if (typeof status.requiredConfirmations === 'number' && Number.isFinite(status.requiredConfirmations)) {
      record.view.requiredConfirmations = status.requiredConfirmations;
    }
    let confirmations = status.sourceConfirmations;
    if (record.view.sourceTxid) {
      try {
        const receiver = record.view.sourceChain === 'mvc' ? record.view.mvcAddress : record.view.receiveAddress;
        const tx = await (this.deps.getWalletTxStatus ?? getWalletTxStatus)({} as any, { chain: record.view.sourceChain, txid: record.view.sourceTxid, receiver });
        if (record.view.sourceChain === 'mvc') {
          if (tx.confirmed === true) confirmations = Math.max(1, tx.confirmations ?? 1);
        } else if (typeof tx.confirmations === 'number') {
          confirmations = tx.confirmations;
        }
      } catch {
        // fall back to server confirmations
      }
    }
    if (typeof confirmations === 'number') {
      if (record.view.sourceChain === 'mvc' && record.view.confirmations != null) {
        confirmations = Math.max(record.view.confirmations, confirmations);
      }
      if (record.view.confirmations == null || confirmations > record.view.confirmations) record.view.lastConfirmationAt = this.now();
      record.view.confirmations = confirmations;
    }
    record.view.targetTxid = status.targetTxid || record.view.targetTxid;
    if (status.stage === 'pending_manual_review') {
      record.view.stage = 'pending_manual_review';
    } else if (status.stage === 'paying_out' || (typeof record.view.confirmations === 'number' && record.view.requiredConfirmations != null && record.view.confirmations >= record.view.requiredConfirmations)) {
      record.view.stage = 'paying_out';
    }
    if (status.targetTxid || status.stage === 'completed') {
      record.view.state = 'completed';
      record.view.stage = null;
      record.view.completedAt = this.now();
      this.save(record);
      await this.notifyOnce(record);
    } else if (status.stage === 'failed' || status.stage === 'cancelled' || status.status === 'failed' || status.status === 'cancel') {
      record.view.state = 'failed';
      record.view.stage = null;
      const reason = status.failureReason || 'Bridge order failed';
      record.view.error = { messageEn: reason, messageZh: reason, fundsMoved: true };
      this.save(record);
      await this.notifyOnce(record);
    } else if (fingerprint() !== before) {
      this.save(record);
    }
  }

  private async notifyOnce(record: AssetBridgeJobRecord): Promise<void> {
    if (record.notifiedAt) return;
    record.notifiedAt = this.now();
    const target = this.deps.resolveNoticeSession?.(record) ?? record.sessionId;
    record.noticeSessionId = target;
    this.store.update(record.view.jobId, { view: record.view, notifiedAt: record.notifiedAt, noticeSessionId: target });
    await this.deps.notifyJob?.(record, target);
    if (record.view.state === 'completed' && record.view.onComplete?.trim()) {
      await this.deps.wakeOnComplete?.(record, target);
    }
  }
}

function fromChainIsBtc(resolved: ResolvedScenario): boolean {
  return resolved.direction === 'mint';
}
