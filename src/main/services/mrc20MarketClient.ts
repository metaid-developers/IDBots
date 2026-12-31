/**
 * Mrc20MarketClient — typed HTTP + Auth v2 session client for the live
 * `api.metaid.market/api-market/api/v1` MRC-20 & ID-Coin market endpoints.
 *
 * Auth v2 protocol:
 *   POST /api/v1/auth/challenge { publicKey } -> { message, nonce }
 *   BTC Signed Message over `message` -> signature
 *   POST /api/v1/auth/login { publicKey, signature, nonce } -> { token }
 *   Header: `X-Session: <token>` (1h TTL; refreshed automatically on HTTP 401
 *   or envelope `code: 2`). Session tokens are kept in memory only.
 */

export const METAID_MARKET_API_BASE = 'https://api.metaid.market/api-market';

const DEFAULT_TIMEOUT_MS = 10_000;
const SESSION_TTL_MS = 50 * 60 * 1000;

export class Mrc20MarketAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Mrc20MarketAuthError';
  }
}

export interface Mrc20SessionSigner {
  publicKey: string;
  btcAddress: string;
  signMessage: (message: string) => Promise<string> | string;
}

export interface Mrc20TokenItem {
  kind: 'idcoin' | 'mrc20';
  tick: string;
  tokenName: string;
  mrc20Id: string;
  decimals: number;
  mintable: boolean;
  holders?: number;
  followersCount?: number;
  txCount?: number;
  supply?: string;
  totalSupply?: string;
  marketPriceSats?: number;
  floorPriceSats?: number;
  change24h?: string;
  marketCapSats?: number;
  totalVolumeSats?: number;
  icon?: string;
  raw: Record<string, unknown>;
}

export interface Mrc20MarketOrderRow {
  orderId: string;
  tickId: string;
  tick: string;
  decimals: number;
  amount: string;
  amountStr: string;
  priceAmount: number;
  tokenPriceRate: number;
  tokenPriceRateStr?: string;
  orderState: number;
  sellerAddress: string;
  buyerAddress?: string;
  utxoId: string;
  txId?: string;
  dealTxId?: string;
  dealTime?: number;
  timestamp?: number;
  takePsbt?: string;
  raw: Record<string, unknown>;
}

export interface Mrc20AddressUtxoRow {
  txId: string;
  outputIndex: number;
  satoshi: number;
  satoshis: number;
  address: string;
  scriptPk: string;
  orderId: string;
  blockHeight: number;
  mrc20s: Array<{
    mrc20Id: string;
    tick: string;
    amount: string;
    txPoint?: string;
    decimals?: number;
  }>;
}

export interface Mrc20MarketClientDeps {
  apiBase?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

interface CachedSession {
  token: string;
  expiresAt: number;
}

function isNoDataError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /no data found/i.test(msg);
}

function parsePositiveNum(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
  if (typeof val === 'string') {
    const n = Number(val.trim().replace(/,/g, ''));
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

function parseFiniteNum(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val.trim().replace(/,/g, ''));
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function extractIcon(raw: Record<string, unknown>): string | undefined {
  if (typeof raw.metaData === 'string' && raw.metaData.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw.metaData) as Record<string, unknown>;
      if (typeof parsed.icon === 'string' && parsed.icon.trim()) return parsed.icon.trim();
    } catch {
      // Ignore malformed metadata JSON
    }
  }
  const deployer = raw.deployerUserInfo;
  if (deployer && typeof deployer === 'object') {
    const avatar = (deployer as Record<string, unknown>).avatar;
    if (typeof avatar === 'string' && avatar.trim()) return avatar.trim();
  }
  return undefined;
}

function normalizeTokenRow(raw: Record<string, unknown>, kind: 'idcoin' | 'mrc20'): Mrc20TokenItem | null {
  const mrc20Id = String(raw.mrc20Id ?? raw.tickId ?? '').trim();
  const tick = String(raw.tick ?? '').trim().toUpperCase();
  if (!mrc20Id && !tick) return null;
  const deployer = raw.deployerUserInfo && typeof raw.deployerUserInfo === 'object'
    ? (raw.deployerUserInfo as Record<string, unknown>)
    : null;
  const decimals = Number.isInteger(Number(raw.decimals)) ? Number(raw.decimals) : 8;
  return {
    kind,
    tick: tick || 'MRC20',
    tokenName: String(raw.tokenName || deployer?.name || tick || 'MRC20').trim(),
    mrc20Id,
    decimals,
    mintable: Boolean(raw.mintable),
    holders: parseFiniteNum(raw.holders),
    followersCount: parseFiniteNum(raw.followersCount),
    txCount: parseFiniteNum(raw.txCount),
    supply: raw.supply != null ? String(raw.supply) : undefined,
    totalSupply: raw.totalSupply != null ? String(raw.totalSupply) : undefined,
    marketPriceSats:
      parsePositiveNum(raw.marketPrice) ??
      parsePositiveNum(raw.price) ??
      parsePositiveNum(raw.floorPrice),
    floorPriceSats: parsePositiveNum(raw.floorPrice),
    change24h: raw.change24h != null && String(raw.change24h).trim() !== '' ? String(raw.change24h).trim() : undefined,
    marketCapSats: parsePositiveNum(raw.marketCap),
    totalVolumeSats: parsePositiveNum(raw.totalVolume),
    icon: extractIcon(raw),
    raw,
  };
}

function normalizeOrderRow(row: Record<string, unknown>): Mrc20MarketOrderRow {
  const decimals = Number.isInteger(Number(row.decimals)) ? Number(row.decimals) : 8;
  const amountStr = String(row.amountStr ?? row.amount ?? '0').trim();
  const priceAmount = Number(row.priceAmount ?? row.totalPrice ?? 0);
  const rateNum = Number(row.tokenPriceRateStr ?? row.tokenPriceRate ?? 0);
  return {
    orderId: String(row.orderId ?? '').trim(),
    tickId: String(row.tickId ?? row.mrc20Id ?? '').trim(),
    tick: String(row.tick ?? '').trim().toUpperCase(),
    decimals,
    amount: String(row.amount ?? amountStr),
    amountStr,
    priceAmount: Number.isFinite(priceAmount) ? priceAmount : 0,
    tokenPriceRate: Number.isFinite(rateNum) ? rateNum : 0,
    ...(row.tokenPriceRateStr != null ? { tokenPriceRateStr: String(row.tokenPriceRateStr) } : {}),
    orderState: Number(row.orderState ?? 0),
    sellerAddress: String(row.sellerAddress ?? row.address ?? '').trim(),
    ...(row.buyerAddress ? { buyerAddress: String(row.buyerAddress).trim() } : {}),
    utxoId: String(row.utxoId ?? '').trim(),
    ...(row.txId ? { txId: String(row.txId).trim() } : {}),
    ...(row.dealTxId ? { dealTxId: String(row.dealTxId).trim() } : {}),
    ...(parseFiniteNum(row.dealTime) !== undefined ? { dealTime: parseFiniteNum(row.dealTime) } : {}),
    ...(parseFiniteNum(row.timestamp) !== undefined ? { timestamp: parseFiniteNum(row.timestamp) } : {}),
    ...(typeof row.takePsbt === 'string' && row.takePsbt.trim() ? { takePsbt: row.takePsbt.trim() } : {}),
    raw: row,
  };
}

export class Mrc20MarketClient {
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly sessionCache = new Map<string, CachedSession>();

  constructor(deps: Mrc20MarketClientDeps = {}) {
    this.apiBase = (deps.apiBase || METAID_MARKET_API_BASE).replace(/\/+$/, '');
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = deps.now ?? (() => Date.now());
  }

  clearSession(publicKey?: string): void {
    if (publicKey) {
      this.sessionCache.delete(publicKey.trim().toLowerCase());
    } else {
      this.sessionCache.clear();
    }
  }

  private async requestJson<T = Record<string, unknown>>(
    method: 'GET' | 'POST',
    path: string,
    options: {
      params?: Record<string, string | number | boolean | undefined>;
      body?: Record<string, unknown>;
      headers?: Record<string, string>;
    } = {},
  ): Promise<{ code: number; message?: string; data: T }> {
    const url = new URL(`${this.apiBase}${path}`);
    if (options.params) {
      for (const [k, v] of Object.entries(options.params)) {
        if (v === undefined || v === null || v === '') continue;
        url.searchParams.set(k, String(v));
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url.toString(), {
        method,
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
          ...(options.headers ?? {}),
        },
        ...(method === 'POST' ? { body: JSON.stringify(options.body ?? {}) } : {}),
      });
      let json: { code?: number; message?: string; data?: T } | null = null;
      try {
        json = (await response.json()) as { code?: number; message?: string; data?: T };
      } catch {
        throw new Error(`metaid.market returned non-JSON response (HTTP ${response.status})`);
      }

      if (!response.ok) {
        if (response.status === 401) {
          throw new Mrc20MarketAuthError(json?.message || 'Market session expired (HTTP 401)');
        }
        throw new Error(json?.message || `metaid.market HTTP ${response.status}`);
      }
      if (json && typeof json.code === 'number' && json.code !== 0) {
        if (json.code === 2) {
          throw new Mrc20MarketAuthError(json.message || 'Market session expired (code 2)');
        }
        throw new Error(json.message || `metaid.market API error (code ${json.code})`);
      }
      return {
        code: json?.code ?? 0,
        message: json?.message,
        data: (json?.data ?? {}) as T,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async authenticate(signer: Mrc20SessionSigner): Promise<string> {
    const publicKey = signer.publicKey.trim();
    if (!publicKey) throw new Error('BTC publicKey is required for metaid.market auth');

    const challengeRes = await this.requestJson<{ message?: string; nonce?: string }>(
      'POST',
      '/api/v1/auth/challenge',
      { body: { publicKey } },
    );
    const message = String(challengeRes.data?.message ?? '').trim();
    const nonce = String(challengeRes.data?.nonce ?? '').trim();
    if (!message || !nonce) {
      throw new Error('metaid.market auth challenge did not return message/nonce');
    }

    const signature = String(await signer.signMessage(message)).trim();
    if (!signature) {
      throw new Error('BTC message signature failed for metaid.market auth');
    }

    const loginRes = await this.requestJson<{ token?: string }>(
      'POST',
      '/api/v1/auth/login',
      { body: { publicKey, signature, nonce } },
    );
    const token = String(loginRes.data?.token ?? '').trim();
    if (!token) {
      throw new Error('metaid.market auth login did not return a session token');
    }

    this.sessionCache.set(publicKey.toLowerCase(), {
      token,
      expiresAt: this.now() + SESSION_TTL_MS,
    });
    return token;
  }

  private async getSessionHeaders(signer: Mrc20SessionSigner, forceRefresh = false): Promise<Record<string, string>> {
    const key = signer.publicKey.trim().toLowerCase();
    if (!forceRefresh) {
      const cached = this.sessionCache.get(key);
      if (cached && cached.expiresAt > this.now()) {
        return { 'X-Session': cached.token };
      }
    }
    const token = await this.authenticate(signer);
    return { 'X-Session': token };
  }

  async withSession<T>(
    signer: Mrc20SessionSigner,
    fn: (headers: Record<string, string>) => Promise<T>,
  ): Promise<T> {
    const headers = await this.getSessionHeaders(signer, false);
    try {
      return await fn(headers);
    } catch (error) {
      if (error instanceof Mrc20MarketAuthError) {
        this.clearSession(signer.publicKey);
        const freshHeaders = await this.getSessionHeaders(signer, true);
        return fn(freshHeaders);
      }
      throw error;
    }
  }

  // ---- Public Market Discovery & Reads ----

  async getRecommendedFee(): Promise<number> {
    const res = await this.requestJson<{
      fastestFee?: number;
      halfHourFee?: number;
      hourFee?: number;
      minimumFee?: number;
    }>('GET', '/api/v1/common/fee/recommended');
    const d = res.data || {};
    return Math.max(1, Math.round(Number(d.halfHourFee || d.hourFee || d.fastestFee || d.minimumFee || 1) || 1));
  }

  async getHotList(params: { cursor?: number; size?: number } = {}): Promise<{ list: Mrc20TokenItem[]; total: number }> {
    const res = await this.requestJson<{ list?: Record<string, unknown>[]; total?: number }>(
      'GET',
      '/api/v1/market/mrc20/hot-list',
      { params: { cursor: params.cursor ?? 0, size: params.size ?? 20 } },
    );
    const list = (res.data?.list ?? [])
      .map((row) => normalizeTokenRow(row, 'mrc20'))
      .filter((x): x is Mrc20TokenItem => Boolean(x));
    return { list, total: Math.max(list.length, Number(res.data?.total ?? list.length)) };
  }

  async getNewestList(params: { cursor?: number; size?: number } = {}): Promise<{ list: Mrc20TokenItem[]; total: number }> {
    const res = await this.requestJson<{ list?: Record<string, unknown>[]; total?: number }>(
      'GET',
      '/api/v1/market/mrc20/newest-list',
      { params: { cursor: params.cursor ?? 0, size: params.size ?? 20 } },
    );
    const list = (res.data?.list ?? [])
      .map((row) => normalizeTokenRow(row, 'mrc20'))
      .filter((x): x is Mrc20TokenItem => Boolean(x));
    return { list, total: Math.max(list.length, Number(res.data?.total ?? list.length)) };
  }

  async getTickInfoList(params: { cursor?: number; size?: number; searchTick?: string } = {}): Promise<{ list: Mrc20TokenItem[]; total: number }> {
    const res = await this.requestJson<{ list?: Record<string, unknown>[]; total?: number }>(
      'GET',
      '/api/v1/common/mrc20/tick/info-list',
      {
        params: {
          cursor: params.cursor ?? 0,
          size: params.size ?? 20,
          ...(params.searchTick ? { searchTick: params.searchTick } : {}),
        },
      },
    );
    const list = (res.data?.list ?? [])
      .map((row) => normalizeTokenRow(row, 'mrc20'))
      .filter((x): x is Mrc20TokenItem => Boolean(x));
    return { list, total: Math.max(list.length, Number(res.data?.total ?? list.length)) };
  }

  async getIdCoinList(params: { cursor?: number; size?: number; searchTick?: string } = {}): Promise<{ list: Mrc20TokenItem[]; total: number }> {
    const res = await this.requestJson<{ list?: Record<string, unknown>[]; total?: number }>(
      'GET',
      '/api/v1/id-coins/coins-list',
      {
        params: {
          cursor: params.cursor ?? 0,
          size: params.size ?? 20,
          ...(params.searchTick ? { searchTick: params.searchTick } : {}),
        },
      },
    );
    const list = (res.data?.list ?? [])
      .map((row) => normalizeTokenRow(row, 'idcoin'))
      .filter((x): x is Mrc20TokenItem => Boolean(x));
    return { list, total: Math.max(list.length, Number(res.data?.total ?? list.length)) };
  }

  async getTickInfo(params: { tick?: string; tickId?: string }): Promise<Record<string, unknown> | null> {
    try {
      const res = await this.requestJson<Record<string, unknown>>(
        'GET',
        '/api/v1/common/mrc20/tick/info',
        {
          params: {
            ...(params.tick ? { tick: params.tick.trim().replace(/^\$+/, '').toUpperCase() } : {}),
            ...(params.tickId ? { tickId: params.tickId.trim() } : {}),
          },
        },
      );
      return res.data && typeof res.data === 'object' && res.data.mrc20Id ? res.data : null;
    } catch {
      return null;
    }
  }

  async getIdCoinInfo(params: { tick?: string; tickId?: string; address?: string }): Promise<Record<string, unknown> | null> {
    try {
      const res = await this.requestJson<Record<string, unknown>>(
        'GET',
        '/api/v1/id-coins/coins-info',
        {
          params: {
            ...(params.tick ? { tick: params.tick.trim().replace(/^\$+/, '').toUpperCase() } : {}),
            ...(params.tickId ? { tickId: params.tickId.trim() } : {}),
            ...(params.address ? { address: params.address.trim() } : {}),
          },
        },
      );
      return res.data && typeof res.data === 'object' && res.data.mrc20Id ? res.data : null;
    } catch {
      return null;
    }
  }

  async resolveToken(input: { query: string; address?: string }): Promise<Mrc20TokenItem> {
    const raw = String(input.query ?? '').trim();
    if (!raw) throw new Error('Token symbol or mrc20Id is required');
    let tickId: string | undefined;
    let tick: string | undefined;
    if (raw.toLowerCase().startsWith('mrc20:')) {
      tickId = raw.slice('mrc20:'.length).trim();
    } else if (/^[0-9a-f]{64}i\d+$/i.test(raw)) {
      tickId = raw;
    } else {
      tick = raw.replace(/^\$+/, '').trim().toUpperCase();
    }

    const [idRaw, mrcRaw] = await Promise.all([
      this.getIdCoinInfo({ tick, tickId, address: input.address }),
      this.getTickInfo({ tick, tickId }),
    ]);

    if (!idRaw && !mrcRaw) {
      throw new Error(`Token "${raw}" was not found on metaid.market (MRC-20 / ID-Coin).`);
    }

    const merged: Record<string, unknown> = { ...(mrcRaw ?? {}) };
    if (idRaw) {
      for (const [k, v] of Object.entries(idRaw)) {
        if (v !== undefined && v !== null && v !== '') {
          merged[k] = v;
        }
      }
    }
    const normalized = normalizeTokenRow(merged, idRaw ? 'idcoin' : 'mrc20');
    if (!normalized || !normalized.mrc20Id) {
      throw new Error(`Token "${raw}" is missing mrc20Id on metaid.market.`);
    }
    return normalized;
  }

  async getOrders(params: {
    tickId?: string;
    orderState?: 1 | 2 | 3;
    address?: string;
    sortKey?: 'tokenPriceRate' | 'timestamp' | 'priceAmount';
    sortType?: 1 | -1;
    cursor?: number;
    size?: number;
  }): Promise<{ list: Mrc20MarketOrderRow[]; total: number }> {
    const res = await this.requestJson<{ list?: Record<string, unknown>[]; total?: number }>(
      'GET',
      '/api/v1/market/mrc20/orders',
      {
        params: {
          assetType: 'mrc20',
          orderState: params.orderState ?? 1,
          ...(params.tickId ? { tickId: params.tickId } : {}),
          ...(params.address ? { address: params.address } : {}),
          sortKey: params.sortKey ?? (params.orderState === 3 ? 'timestamp' : 'tokenPriceRate'),
          sortType: params.sortType ?? (params.orderState === 3 ? -1 : 1),
          cursor: params.cursor ?? 0,
          size: params.size ?? 30,
        },
      },
    );
    const list = (res.data?.list ?? []).map((row) => normalizeOrderRow(row));
    return { list, total: Math.max(list.length, Number(res.data?.total ?? list.length)) };
  }

  async getAddressBalances(params: { address: string; cursor?: number; size?: number }): Promise<Array<Record<string, unknown>>> {
    try {
      const res = await this.requestJson<{ list?: Array<Record<string, unknown>> }>(
        'GET',
        '/api/v1/common/mrc20/address/balance-list',
        { params: { address: params.address, cursor: params.cursor ?? 0, size: params.size ?? 100 } },
      );
      return Array.isArray(res.data?.list) ? res.data.list : [];
    } catch (error) {
      if (isNoDataError(error)) return [];
      throw error;
    }
  }

  async getIdCoinRedeemPreview(params: { tickId: string; amount: string }): Promise<Record<string, unknown>> {
    const res = await this.requestJson<Record<string, unknown>>(
      'GET',
      '/api/v1/id-coins/redeem/preview',
      { params: { tickId: params.tickId, amount: params.amount } },
    );
    return res.data ?? {};
  }

  // ---- Authenticated Reads & Writes (Auth v2 `X-Session`) ----

  async getOrderDetail(signer: Mrc20SessionSigner, orderId: string): Promise<Mrc20MarketOrderRow> {
    return this.withSession(signer, async (headers) => {
      const res = await this.requestJson<Record<string, unknown>>(
        'GET',
        '/api/v1/market/mrc20/order/detail',
        { params: { orderId }, headers },
      );
      return normalizeOrderRow(res.data ?? {});
    });
  }

  async getOrderPsbt(
    signer: Mrc20SessionSigner,
    params: { orderId: string; buyerAddress: string },
  ): Promise<Mrc20MarketOrderRow> {
    return this.withSession(signer, async (headers) => {
      const res = await this.requestJson<Record<string, unknown>>(
        'GET',
        '/api/v1/market/mrc20/order/psbt',
        { params, headers },
      );
      return normalizeOrderRow(res.data ?? {});
    });
  }

  async takeOrder(
    signer: Mrc20SessionSigner,
    body: { orderId: string; takerPsbtRaw: string; networkFeeRate: number },
  ): Promise<{ txId: string; orderId?: string; raw: Record<string, unknown> }> {
    return this.withSession(signer, async (headers) => {
      const res = await this.requestJson<Record<string, unknown>>(
        'POST',
        '/api/v1/market/mrc20/order/take',
        { body, headers },
      );
      return {
        txId: String(res.data?.txId ?? '').trim(),
        orderId: String(res.data?.orderId ?? body.orderId).trim() || undefined,
        raw: res.data ?? {},
      };
    });
  }

  async pushOrder(
    signer: Mrc20SessionSigner,
    body: {
      chain: 'btc';
      assetType: 'mrc20';
      tickId: string;
      address: string;
      psbtRaw: string;
      askType?: number;
      coinAmountStr?: string;
      utxoOutValue?: number;
    },
  ): Promise<{ orderId: string; raw: Record<string, unknown> }> {
    return this.withSession(signer, async (headers) => {
      const res = await this.requestJson<Record<string, unknown>>(
        'POST',
        '/api/v1/market/mrc20/order/push',
        { body, headers },
      );
      return {
        orderId: String(res.data?.orderId ?? '').trim(),
        raw: res.data ?? {},
      };
    });
  }

  async cancelOrder(
    signer: Mrc20SessionSigner,
    orderId: string,
  ): Promise<{ orderId: string; orderState?: number; raw: Record<string, unknown> }> {
    return this.withSession(signer, async (headers) => {
      const res = await this.requestJson<Record<string, unknown>>(
        'POST',
        '/api/v1/market/mrc20/order/cancel',
        { body: { orderId }, headers },
      );
      return {
        orderId: String(res.data?.orderId ?? orderId).trim(),
        orderState: parseFiniteNum(res.data?.orderState),
        raw: res.data ?? {},
      };
    });
  }

  async getAddressUtxos(
    signer: Mrc20SessionSigner,
    params: { address: string; tickId?: string; cursor?: number; size?: number },
  ): Promise<Mrc20AddressUtxoRow[]> {
    return this.withSession(signer, async (headers) => {
      try {
        const res = await this.requestJson<{ list?: Array<Record<string, unknown>> }>(
          'GET',
          '/api/v1/common/mrc20/address/utxo',
          {
            params: {
              address: params.address,
              ...(params.tickId ? { tickId: params.tickId } : {}),
              cursor: params.cursor ?? 0,
              size: params.size ?? 200,
            },
            headers,
          },
        );
        return (res.data?.list ?? []).map((row) => ({
          txId: String(row.txId ?? '').trim(),
          outputIndex: Number(row.outputIndex ?? 0),
          satoshi: Number(row.satoshi ?? row.satoshis ?? 546),
          satoshis: Number(row.satoshis ?? row.satoshi ?? 546),
          address: String(row.address ?? params.address).trim(),
          scriptPk: String(row.scriptPk ?? '').trim(),
          orderId: String(row.orderId ?? '').trim(),
          blockHeight: Number(row.blockHeight ?? 0),
          mrc20s: Array.isArray(row.mrc20s)
            ? row.mrc20s.map((entry: Record<string, unknown>) => ({
                mrc20Id: String(entry.mrc20Id ?? params.tickId ?? '').trim(),
                tick: String(entry.tick ?? '').trim().toUpperCase(),
                amount: String(entry.amount ?? '0').trim(),
                ...(entry.txPoint ? { txPoint: String(entry.txPoint).trim() } : {}),
                ...(parseFiniteNum(entry.decimals) !== undefined ? { decimals: parseFiniteNum(entry.decimals) } : {}),
              }))
            : [],
        }));
      } catch (error) {
        if (isNoDataError(error)) return [];
        throw error;
      }
    });
  }

  async transferPre(signer: Mrc20SessionSigner, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.withSession(signer, async (headers) => {
      const res = await this.requestJson<Record<string, unknown>>(
        'POST',
        '/api/v1/inscribe/mrc20/transfer/pre',
        { body, headers },
      );
      return res.data ?? {};
    });
  }

  async transferCommit(signer: Mrc20SessionSigner, body: Record<string, unknown>): Promise<{ commitTxId: string; revealTxId: string; raw: Record<string, unknown> }> {
    return this.withSession(signer, async (headers) => {
      const res = await this.requestJson<Record<string, unknown>>(
        'POST',
        '/api/v1/inscribe/mrc20/transfer/commit',
        { body, headers },
      );
      return {
        commitTxId: String(res.data?.commitTxId ?? '').trim(),
        revealTxId: String(res.data?.revealTxId ?? '').trim(),
        raw: res.data ?? {},
      };
    });
  }

  async getIdCoinMintOrder(
    signer: Mrc20SessionSigner,
    params: { tickId: string; address: string },
  ): Promise<{ addressMintState: number; raw: Record<string, unknown> }> {
    return this.withSession(signer, async (headers) => {
      const res = await this.requestJson<Record<string, unknown>>(
        'GET',
        '/api/v1/id-coins/address/mint/order',
        { params, headers },
      );
      return {
        addressMintState: Number(res.data?.addressMintState ?? 0),
        raw: res.data ?? {},
      };
    });
  }

  async mintIdCoinPre(signer: Mrc20SessionSigner, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.withSession(signer, async (headers) => {
      const res = await this.requestJson<Record<string, unknown>>(
        'POST',
        '/api/v1/id-coins/mint/pre',
        { body, headers },
      );
      return res.data ?? {};
    });
  }

  async mintIdCoinCommit(
    signer: Mrc20SessionSigner,
    body: Record<string, unknown>,
  ): Promise<{ commitTxId: string; revealMintTxId: string; revealInscribeTxId: string; raw: Record<string, unknown> }> {
    return this.withSession(signer, async (headers) => {
      const res = await this.requestJson<Record<string, unknown>>(
        'POST',
        '/api/v1/id-coins/mint/commit',
        { body, headers },
      );
      return {
        commitTxId: String(res.data?.commitTxId ?? '').trim(),
        revealMintTxId: String(res.data?.revealMintTxId ?? '').trim(),
        revealInscribeTxId: String(res.data?.revealInscribeTxId ?? '').trim(),
        raw: res.data ?? {},
      };
    });
  }

  async redeemIdCoinPre(signer: Mrc20SessionSigner, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.withSession(signer, async (headers) => {
      const res = await this.requestJson<Record<string, unknown>>(
        'POST',
        '/api/v1/id-coins/redeem/pre',
        { body, headers },
      );
      return res.data ?? {};
    });
  }

  async redeemIdCoinCommit(signer: Mrc20SessionSigner, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.withSession(signer, async (headers) => {
      const res = await this.requestJson<Record<string, unknown>>(
        'POST',
        '/api/v1/id-coins/redeem/commit',
        { body, headers },
      );
      return res.data ?? {};
    });
  }
}
