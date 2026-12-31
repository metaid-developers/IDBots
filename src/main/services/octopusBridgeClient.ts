/** Typed read/write client for the MetaID Market Bridge v3 HTTP API (metaid.market/bridge). */

export const DEFAULT_METAID_BRIDGE_API_BASE = 'https://api.metaid.market/api-market/api/v1/bridge';
export const DEFAULT_BRIDGE_READ_TIMEOUT_MS = 15_000;
export const DEFAULT_BRIDGE_SUBMIT_TIMEOUT_MS = 90_000;

export const OFFICIAL_MBTC_GENESIS = 'b1ce7fc93d7c291b8ac489057d7bfbd126ed2480';

/** Retired v1/v2 MVC FT genesis IDs replaced by hardened MCP02 FT v3. */
export const FROZEN_LEGACY_FT_GENESIS_IDS: readonly string[] = [
  '07e4c5a9f866164108de005be81d40ccbd2e964c', // legacy MC v1
  'eeb5f6272a30c0b4cfbf6259f7a0ca394b5fd35f', // legacy MC v2
  '28a481ecdae9499a599a9457ae70b5cf234ef417', // legacy METAID
  '05ac39894e9d502a9f6214b0bb3de4463cb98a96', // legacy METASO
  '185b4c8fb97a133f1587411b449d30d87ce7d155', // legacy SHOW
  'e1d6628575ffe54bd59b53a6d82559b615fac878', // legacy mBTC v2
  '4f212e4543058eca1d09c37062b1af288e765f72', // legacy TIT
  '8c2c4ac54a20f8f282cfcf38700a744df1dec318', // legacy BIGBANANA
  'f6b0469fd74418c0a130b80e34c8425cd9d4a888', // legacy TICKET
  'b328439f0547129cf7c242b23fc3430467493607', // legacy WUKONG
  '22e943b4f74a13180fc959ffc78113e8fcbc202f', // legacy BTCDOG
];

/** Retired v1/v2 MVC FT codeHashes replaced by hardened MCP02 FT v3. */
export const FROZEN_LEGACY_FT_CODE_HASHES: readonly string[] = [
  'e205939ad9956673ce7da9fbd40514b30f66dc35', // legacy FT v1
  'c9cc7bbd1010b44873959a8b1a211742f92f6c1a', // legacy FT v2
  'a2421f1e90c6048c36745edd44fad682e8644693', // legacy FT v2
  '57344f46cc0d0c8dfea7af3300b1b3a0f4216c04', // legacy FT v2
];

export interface OctopusAssetPair {
  network: 'BTC' | 'MRC20';
  originName?: string;
  originSymbol: string;
  originTokenId: string;
  targetName?: string;
  targetSymbol: string;
  targetTokenId: string;
  targetTokenCodeHash: string;
  targetTokenGenesis: string;
  feeRateNumeratorMint?: number;
  feeRateConstMint?: number;
  feeRateNumeratorRedeem?: number;
  feeRateConstRedeem?: number;
  decimals: number;
  trimDecimals: number;
  isBeta?: boolean;
  isEnableRedeem?: boolean;
  isEnableMint?: boolean;
  mintPausedMessage?: string;
  dailyMintCapAmount?: string | null;
  remaining24hMintAmount?: string | null;
  dailyRedeemCapAmount?: string | null;
  remaining24hRedeemAmount?: string | null;
  price?: number;
}

export interface OctopusAssetListData {
  net?: string;
  feeBtc: number;
  feeMvc: number;
  amountLimitMaximum: string | number;
  amountLimitMinimum: string | number;
  confirmSequence: Array<[number, number | null | undefined, number, number]>;
  assetConfirmPolicies?: Record<string, unknown>;
  transactionSize?: unknown;
  mintPaused?: boolean;
  mintPausedMessage?: string;
  assetList: OctopusAssetPair[];
}

export interface OctopusFeeQuote {
  scenario: 'btc_mint' | 'mrc20_mint' | 'btc_redeem' | 'mrc20_redeem';
  network: 'BTC' | 'MRC20';
  direction: 'mint' | 'redeem';
  btcFeeRate: number;
  mvcFeeRate: number;
  btcServiceFeeSats: number;
  mvcServiceFeeSats: number;
  estNetworkMinerBtcSats: number;
  estNetworkMinerMvcSats: number;
  btcBridgeMinerFeeSats: number;
  btcPostageSats: number;
  mvcBridgeMinerFeeSats: number;
  btcFeeSats: number;
  btcFeeAddress: string;
  mvcFeeSats: number;
  mvcFeeAddress: string;
  maxSingleMintAmount?: string | null;
  maxSingleRedeemAmount?: string | null;
  dailyMintCapAmount?: string | null;
  remaining24hMintAmount?: string | null;
  hotVaultReplenishingMessage?: string | null;
  [key: string]: unknown;
}

export interface OctopusCreateOrderInput {
  amount: string;
  originTokenId: string;
  addressType: 'P2PKH';
  publicKey: string;
  publicKeySign: string;
  publicKeyReceive: string;
  publicKeyReceiveSign: string;
  btcFeeRate?: number;
}

export interface OctopusCreatedOrder {
  orderId: string;
  bridgeAddress: string;
  receiveAmount?: string;
  receiveAddress?: string;
  confirmNumber?: number;
  mvcServiceFeeSats?: number;
  mvcBridgeMinerFeeSats?: number;
  mvcFeeSats?: number;
  mvcFeeAddress?: string;
  btcServiceFeeSats?: number;
  btcBridgeMinerFeeSats?: number;
  btcPostageSats?: number;
  btcFeeSats?: number;
  btcFeeAddress?: string;
  btcFeeRate?: number;
  [key: string]: unknown;
}

export type BridgeOrderStage =
  | 'awaiting_source_tx'
  | 'confirming'
  | 'pending_manual_review'
  | 'paying_out'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface OctopusOrderStatusView {
  orderId: string;
  type: 'btcToMvc' | 'mrc20ToMvc' | 'mvcToBtc' | 'mvcToMrc20';
  originTokenId: string;
  originSymbol: string | null;
  targetSymbol: string | null;
  amount: string;
  receiveAmount: string;
  fromAddress: string;
  receiveAddress: string;
  status: 'doing' | 'success' | 'failed' | 'cancel';
  stage: BridgeOrderStage;
  sourceChain: 'btc' | 'mvc';
  sourceTxid: string | null;
  sourceBlockHeight: number | null;
  sourceConfirmations: number | null;
  requiredConfirmations: number;
  targetChain: 'mvc' | 'btc';
  targetTxid: string | null;
  targetTxids: string[];
  payoutRetrying?: boolean;
  failureReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export type OctopusOrderStatusResult =
  | { kind: 'ok'; data: OctopusOrderStatusView }
  | { kind: 'not_found' }
  | { kind: 'unsupported' };

export interface OctopusTransactionListRow {
  orderId?: string;
  originTxid?: string;
  sourceTxid?: string;
  targetTxid?: string;
  txid?: string;
  status?: string;
  stage?: string;
  type?: string;
  failureReason?: string;
  [key: string]: unknown;
}

export interface BridgeRecommendedBtcFees {
  fastestFee?: number;
  halfHourFee?: number;
  hourFee?: number;
  economyFee?: number;
  minimumFee?: number;
}

export function isFrozenLegacyBridgeAsset(
  pair: Pick<OctopusAssetPair, 'targetTokenGenesis' | 'targetTokenId' | 'targetTokenCodeHash'>,
): boolean {
  const genesisCandidates = [pair.targetTokenGenesis, pair.targetTokenId]
    .map((v) => String(v || '').trim().toLowerCase())
    .filter(Boolean);
  if (genesisCandidates.some((c) => FROZEN_LEGACY_FT_GENESIS_IDS.some((id) => c.includes(id)))) {
    return true;
  }
  const codeHash = String(pair.targetTokenCodeHash || '').trim().toLowerCase();
  if (codeHash && FROZEN_LEGACY_FT_CODE_HASHES.includes(codeHash)) {
    return true;
  }
  return false;
}

export function normalizeBridgeSymbol(
  symbol?: string | null,
  hint?: { network?: string; side?: 'origin' | 'target'; genesis?: string },
): string {
  const raw = String(symbol || '').trim();
  const upper = raw.toUpperCase();
  if (upper === 'MBTC' || (hint?.network === 'BTC' && hint?.side === 'target' && (upper === 'WBTC' || upper === 'BTC' || !raw))) {
    return 'mBTC';
  }
  if (hint?.genesis && hint.genesis.trim().toLowerCase() === OFFICIAL_MBTC_GENESIS) {
    return 'mBTC';
  }
  if (!raw && hint?.network === 'BTC') {
    return hint.side === 'target' ? 'mBTC' : 'BTC';
  }
  if (upper === 'BTC') {
    return hint?.side === 'target' ? 'mBTC' : 'BTC';
  }
  if (upper === 'MC') return 'MC';
  if (upper === 'METAID') return 'METAID';
  return raw;
}

export function normalizeBridgeAsset(item: OctopusAssetPair): OctopusAssetPair {
  const copy: OctopusAssetPair = { ...item };
  copy.targetTokenId = String(copy.targetTokenId || '').trim();
  copy.targetTokenCodeHash = String(copy.targetTokenCodeHash || '').trim();
  copy.targetTokenGenesis = String(copy.targetTokenGenesis || '').trim();

  if (copy.targetTokenId && (!copy.targetTokenCodeHash || !copy.targetTokenGenesis)) {
    const sep = copy.targetTokenId.includes('_') ? '_' : copy.targetTokenId.includes(':') ? ':' : '';
    if (sep) {
      const idx = copy.targetTokenId.indexOf(sep);
      const parsedCodeHash = copy.targetTokenId.slice(0, idx).trim();
      const parsedGenesis = copy.targetTokenId.slice(idx + 1).trim();
      if (!copy.targetTokenCodeHash && parsedCodeHash) copy.targetTokenCodeHash = parsedCodeHash;
      if (!copy.targetTokenGenesis && parsedGenesis) copy.targetTokenGenesis = parsedGenesis;
    }
  } else if (!copy.targetTokenId && copy.targetTokenCodeHash && copy.targetTokenGenesis) {
    copy.targetTokenId = `${copy.targetTokenCodeHash}_${copy.targetTokenGenesis}`;
  }

  if (copy.network === 'BTC') {
    copy.originSymbol = normalizeBridgeSymbol(copy.originSymbol || 'BTC', { network: 'BTC', side: 'origin' });
    copy.targetSymbol = normalizeBridgeSymbol(copy.targetSymbol || 'mBTC', {
      network: 'BTC',
      side: 'target',
      genesis: copy.targetTokenGenesis,
    });
    copy.originName = copy.originName || 'Bitcoin';
    copy.targetName = copy.targetName || 'Mapped Bitcoin';
  } else {
    copy.originSymbol = normalizeBridgeSymbol(copy.originSymbol, { network: 'MRC20', side: 'origin' });
    copy.targetSymbol = normalizeBridgeSymbol(copy.targetSymbol || copy.originSymbol, {
      network: 'MRC20',
      side: 'target',
      genesis: copy.targetTokenGenesis,
    });
  }

  return copy;
}

export function normalizeBridgeOrderStatus(raw: Record<string, unknown>): OctopusOrderStatusView {
  const sourceTxid =
    typeof raw.sourceTxid === 'string' && raw.sourceTxid.trim()
      ? raw.sourceTxid.trim()
      : typeof raw.originTxid === 'string' && raw.originTxid.trim()
        ? raw.originTxid.trim()
        : null;
  const rawConf = raw.sourceConfirmations !== undefined ? raw.sourceConfirmations : raw.confirmations;
  const sourceConfirmations =
    rawConf !== null && rawConf !== undefined && Number.isFinite(Number(rawConf))
      ? Number(rawConf)
      : null;
  const rawReq = raw.requiredConfirmations !== undefined ? raw.requiredConfirmations : raw.confirmNumber;
  const requiredConfirmations =
    rawReq !== null && rawReq !== undefined && Number.isFinite(Number(rawReq))
      ? Number(rawReq)
      : 1;
  const type = String(raw.type || raw.orderType || 'btcToMvc') as OctopusOrderStatusView['type'];
  const isBtcPair = type === 'btcToMvc' || type === 'mvcToBtc';
  const originSymbol = raw.originSymbol
    ? normalizeBridgeSymbol(String(raw.originSymbol), { network: isBtcPair ? 'BTC' : 'MRC20', side: 'origin' })
    : null;
  const targetSymbol = raw.targetSymbol
    ? normalizeBridgeSymbol(String(raw.targetSymbol), { network: isBtcPair ? 'BTC' : 'MRC20', side: 'target' })
    : null;

  return {
    ...(raw as unknown as OctopusOrderStatusView),
    orderId: String(raw.orderId || ''),
    type,
    originSymbol,
    targetSymbol,
    sourceTxid,
    sourceConfirmations,
    requiredConfirmations,
    targetTxid: typeof raw.targetTxid === 'string' && raw.targetTxid.trim() ? raw.targetTxid.trim() : null,
    targetTxids: Array.isArray(raw.targetTxids) ? (raw.targetTxids as string[]) : [],
    payoutRetrying: Boolean(raw.payoutRetrying),
    failureReason: typeof raw.failureReason === 'string' && raw.failureReason.trim() ? raw.failureReason.trim() : null,
  };
}

export class OctopusBridgeApiError extends Error {
  readonly status: number;
  readonly bodyText: string;

  constructor(status: number, bodyText: string) {
    super(extractOctopusApiErrorMessage(bodyText) || `Bridge API HTTP ${status}`);
    this.status = status;
    this.bodyText = bodyText;
  }
}

export function extractOctopusApiErrorMessage(input: unknown): string {
  if (input && typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    for (const key of ['message', 'msg', 'error']) {
      const value = obj[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
      if (Array.isArray(value) && typeof value[0] === 'string') return value[0].trim();
    }
  }
  if (typeof input === 'string' && input.trim()) {
    try {
      const parsed = JSON.parse(input);
      const extracted = extractOctopusApiErrorMessage(parsed);
      if (extracted) return extracted;
    } catch {
      // fall through
    }
    return input.trim().slice(0, 1000);
  }
  return '';
}

interface ApiEnvelope<T> {
  success?: boolean;
  code?: number;
  data?: T;
  msg?: string;
  message?: string;
  list?: T;
  [key: string]: unknown;
}

export interface OctopusBridgeClientDeps {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  submitTimeoutMs?: number;
  now?: () => number;
}

export class OctopusBridgeClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly submitTimeoutMs: number;
  private readonly now: () => number;
  private unsupportedUntil = 0;

  constructor(deps: OctopusBridgeClientDeps = {}) {
    this.baseUrl = (
      deps.baseUrl
      || process.env.IDBOTS_BRIDGE_API_BASE
      || process.env.IDBOTS_OCTOPUS_API_BASE
      || DEFAULT_METAID_BRIDGE_API_BASE
    ).replace(/\/+$/, '');
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_BRIDGE_READ_TIMEOUT_MS;
    this.submitTimeoutMs = deps.submitTimeoutMs ?? Math.max(this.timeoutMs, DEFAULT_BRIDGE_SUBMIT_TIMEOUT_MS);
    this.now = deps.now ?? Date.now;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, customTimeoutMs?: number): Promise<T> {
    const effectiveTimeout = customTimeoutMs ?? this.timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) throw new OctopusBridgeApiError(response.status, text);
      let parsed: ApiEnvelope<T> | T;
      try {
        parsed = text ? JSON.parse(text) : ({} as T);
      } catch {
        throw new Error(`Bridge API returned non-JSON: ${text.slice(0, 200)}`);
      }
      const envelope = parsed as ApiEnvelope<T>;
      if (envelope && typeof envelope === 'object' && envelope.success === false) {
        throw new OctopusBridgeApiError(response.status, text);
      }
      if (envelope && typeof envelope === 'object' && typeof envelope.code === 'number' && envelope.code !== 0 && envelope.success === undefined) {
        throw new OctopusBridgeApiError(response.status, text);
      }
      if (envelope && typeof envelope === 'object' && 'data' in envelope) {
        return envelope.data as T;
      }
      return parsed as T;
    } catch (error) {
      if (error instanceof OctopusBridgeApiError) throw error;
      if (controller.signal.aborted) throw new Error(`Bridge API timeout after ${effectiveTimeout}ms`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async assetList(): Promise<OctopusAssetListData> {
    const raw = await this.request<OctopusAssetListData>('GET', '/assetList');
    const normalized = Array.isArray(raw?.assetList)
      ? raw.assetList
          .map((item) => normalizeBridgeAsset(item))
          .filter((item) => !isFrozenLegacyBridgeAsset(item))
      : [];
    return {
      ...raw,
      assetList: normalized,
    };
  }

  async recommendedBtcFee(): Promise<BridgeRecommendedBtcFees> {
    return this.request<BridgeRecommendedBtcFees>('GET', '/btc/fee/recommended');
  }

  async feeQuote(params: {
    network: 'BTC' | 'MRC20';
    direction: 'mint' | 'redeem';
    originTokenId?: string;
    btcFeeRate?: number;
  }): Promise<OctopusFeeQuote> {
    const search = new URLSearchParams({ network: params.network, direction: params.direction });
    if (params.originTokenId) search.set('originTokenId', params.originTokenId);
    if (params.btcFeeRate !== undefined) search.set('btcFeeRate', String(params.btcFeeRate));
    return this.request<OctopusFeeQuote>('GET', `/feeQuote?${search}`);
  }

  createPrepayOrder(scenario: 'btc_mint' | 'mrc20_mint' | 'btc_redeem' | 'mrc20_redeem', input: OctopusCreateOrderInput): Promise<OctopusCreatedOrder> {
    const endpoint = {
      btc_mint: 'createPrepayOrderMintBtc',
      mrc20_mint: 'createPrepayOrderMintMrc20',
      btc_redeem: 'createPrepayOrderRedeemBtc',
      mrc20_redeem: 'createPrepayOrderRedeemMrc20',
    }[scenario];
    return this.request<OctopusCreatedOrder>('POST', `/${endpoint}`, input);
  }

  submitPrepayOrder(scenario: 'btc_mint' | 'mrc20_mint' | 'btc_redeem' | 'mrc20_redeem', input: Record<string, unknown>): Promise<{ success?: boolean; msg?: string }> {
    const endpoint = {
      btc_mint: 'submitPrepayOrderMintBtc',
      mrc20_mint: 'submitPrepayOrderMintMrc20',
      btc_redeem: 'submitPrepayOrderRedeemBtc',
      mrc20_redeem: 'submitPrepayOrderRedeemMrc20',
    }[scenario];
    return this.request('POST', `/${endpoint}`, input, this.submitTimeoutMs);
  }

  async cancelPrepayOrder(orderId: string): Promise<{ success?: boolean; msg?: string }> {
    return this.request('POST', '/cancelPrepayOrder', { orderId });
  }

  async getOrderStatus(orderId: string): Promise<OctopusOrderStatusResult> {
    if (this.unsupportedUntil > this.now()) return { kind: 'unsupported' };
    try {
      const raw = await this.request<Record<string, unknown>>('GET', `/orderStatus?orderId=${encodeURIComponent(orderId)}`);
      return { kind: 'ok', data: normalizeBridgeOrderStatus(raw || {}) };
    } catch (error) {
      if (error instanceof OctopusBridgeApiError && error.status === 404) {
        const message = extractOctopusApiErrorMessage(error.bodyText);
        if (message.startsWith('Cannot GET')) {
          this.unsupportedUntil = this.now() + 10 * 60_000;
          return { kind: 'unsupported' };
        }
        return { kind: 'not_found' };
      }
      throw error;
    }
  }

  async queryTransactionsByAddress(params: {
    type: 'btcToMvc' | 'mrc20ToMvc' | 'mvcToBtc' | 'mvcToMrc20';
    address: string;
    size?: number;
  }): Promise<OctopusTransactionListRow[]> {
    const search = new URLSearchParams({
      type: params.type,
      address: params.address,
      size: String(params.size ?? 50),
    });
    const data = await this.request<unknown>('GET', `/queryTransactionsByAddress?${search}`);
    if (Array.isArray(data)) return data as OctopusTransactionListRow[];
    const rows = (data as { txList?: unknown; list?: unknown; data?: unknown })?.txList
      ?? (data as { list?: unknown; data?: unknown })?.list
      ?? (data as { data?: unknown })?.data;
    return Array.isArray(rows) ? (rows as OctopusTransactionListRow[]) : [];
  }
}

export const MetaidBridgeClient = OctopusBridgeClient;
