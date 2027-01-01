/**
 * Lightweight Orderbook V3 WebSocket client for real-time price ticks (depth/trades)
 * and passive order-fill notifications (orders channel) on `metaid.market/book`.
 *
 * Uses Node 24's built-in global `WebSocket` (or an injected factory for unit tests)
 * with exponential backoff reconnect and automatic idle disconnect when no
 * pairs or wallet addresses are subscribed.
 */

import { DEFAULT_MVC_ORDERBOOK_API_BASE } from './mvcOrderbookClient';

export interface OrderbookWsPriceTick {
  pairKey: string;
  bestBidRaw?: string;
  bestAskRaw?: string;
  lastPriceRaw?: string;
  source: 'depth' | 'trades';
  ts: number;
}

export interface OrderbookWsOrderEvent {
  address?: string;
  event?: string;
  pairKey?: string;
  outpoint?: string;
  txid?: string;
  raw: Record<string, unknown>;
  ts: number;
}

export interface MinimalWebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => MinimalWebSocketLike;

export interface OrderbookWsClientOptions {
  wsUrl?: string;
  wsFactory?: WebSocketFactory;
  heartbeatMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  onPriceTick?: (tick: OrderbookWsPriceTick) => void;
  onOrderEvent?: (event: OrderbookWsOrderEvent) => void;
  onError?: (err: Error) => void;
}

const WS_OPEN_STATE = 1;

export function buildOrderbookWsUrl(apiBase = DEFAULT_MVC_ORDERBOOK_API_BASE): string {
  const base = apiBase.replace(/\/+$/, '');
  const wsBase = base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
  return `${wsBase}/ws`;
}

function defaultWsFactory(url: string): MinimalWebSocketLike {
  const GlobalWs = (globalThis as { WebSocket?: new (url: string) => MinimalWebSocketLike }).WebSocket;
  if (typeof GlobalWs !== 'function') {
    throw new Error('Global WebSocket is unavailable in this Node runtime');
  }
  return new GlobalWs(url);
}

function strOrUndefined(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  const s = String(v).trim();
  return s ? s : undefined;
}

export class OrderbookWsClient {
  private readonly wsUrl: string;
  private readonly wsFactory: WebSocketFactory;
  private readonly heartbeatMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly onPriceTick?: (tick: OrderbookWsPriceTick) => void;
  private readonly onOrderEvent?: (event: OrderbookWsOrderEvent) => void;
  private readonly onError?: (err: Error) => void;

  private readonly pairs = new Set<string>();
  private readonly addresses = new Set<string>();
  private socket: MinimalWebSocketLike | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private disposed = false;

  constructor(options: OrderbookWsClientOptions = {}) {
    this.wsUrl = options.wsUrl || buildOrderbookWsUrl();
    this.wsFactory = options.wsFactory || defaultWsFactory;
    this.heartbeatMs = options.heartbeatMs ?? 25_000;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1_500;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 30_000;
    this.onPriceTick = options.onPriceTick;
    this.onOrderEvent = options.onOrderEvent;
    this.onError = options.onError;
  }

  isConnected(): boolean {
    return Boolean(this.socket && this.socket.readyState === WS_OPEN_STATE);
  }

  setSubscriptions(input: { pairs?: Iterable<string>; addresses?: Iterable<string> }): void {
    const nextPairs = new Set<string>();
    for (const p of input.pairs ?? []) {
      const k = String(p || '').trim().toLowerCase();
      if (k) nextPairs.add(k);
    }
    const nextAddresses = new Set<string>();
    for (const a of input.addresses ?? []) {
      const addr = String(a || '').trim();
      if (addr) nextAddresses.add(addr);
    }

    const addedPairs = [...nextPairs].filter((p) => !this.pairs.has(p));
    const addedAddresses = [...nextAddresses].filter((a) => !this.addresses.has(a));
    const removedPairs = [...this.pairs].filter((p) => !nextPairs.has(p));
    const removedAddresses = [...this.addresses].filter((a) => !nextAddresses.has(a));
    this.pairs.clear();
    for (const p of nextPairs) this.pairs.add(p);
    this.addresses.clear();
    for (const a of nextAddresses) this.addresses.add(a);

    if (this.pairs.size === 0 && this.addresses.size === 0) {
      this.disconnect();
      return;
    }

    if (this.isConnected()) {
      for (const pair of removedPairs) {
        this.sendJson({ op: 'unsubscribe', channel: 'depth', pair });
        this.sendJson({ op: 'unsubscribe', channel: 'trades', pair });
      }
      for (const address of removedAddresses) {
        this.sendJson({ op: 'unsubscribe', channel: 'orders', address });
      }
      for (const pair of addedPairs) {
        this.sendJson({ op: 'subscribe', channel: 'depth', pair });
        this.sendJson({ op: 'subscribe', channel: 'trades', pair });
      }
      for (const address of addedAddresses) {
        this.sendJson({ op: 'subscribe', channel: 'orders', address });
      }
    } else if (!this.socket && !this.disposed) {
      this.connect();
    }
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private sendJson(payload: Record<string, unknown>): boolean {
    if (!this.socket || this.socket.readyState !== WS_OPEN_STATE) return false;
    try {
      this.socket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  connect(): void {
    if (this.disposed) return;
    if (this.pairs.size === 0 && this.addresses.size === 0) return;
    if (this.socket) return;
    this.clearTimers();

    let sock: MinimalWebSocketLike;
    try {
      sock = this.wsFactory(this.wsUrl);
    } catch (err) {
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
      this.scheduleReconnect();
      return;
    }

    this.socket = sock;

    sock.onopen = () => {
      this.reconnectAttempts = 0;
      for (const pair of this.pairs) {
        this.sendJson({ op: 'subscribe', channel: 'depth', pair });
        this.sendJson({ op: 'subscribe', channel: 'trades', pair });
      }
      for (const address of this.addresses) {
        this.sendJson({ op: 'subscribe', channel: 'orders', address });
      }
      if (this.heartbeatMs > 0) {
        this.heartbeatTimer = setInterval(() => {
          this.sendJson({ op: 'ping' });
        }, this.heartbeatMs);
        if (typeof (this.heartbeatTimer as NodeJS.Timeout).unref === 'function') {
          (this.heartbeatTimer as NodeJS.Timeout).unref();
        }
      }
    };

    sock.onmessage = (ev) => {
      this.handleRawMessage(ev?.data);
    };

    sock.onerror = (ev) => {
      const msg = ev && typeof ev === 'object' && 'message' in ev
        ? String((ev as { message?: unknown }).message || 'Orderbook WS error')
        : 'Orderbook WS error';
      this.onError?.(new Error(msg));
    };

    sock.onclose = () => {
      if (this.socket === sock) {
        this.socket = null;
      }
      this.clearTimers();
      this.scheduleReconnect();
    };
  }

  handleRawMessage(rawData: unknown): void {
    let text = '';
    if (typeof rawData === 'string') {
      text = rawData;
    } else if (rawData instanceof Uint8Array || Buffer.isBuffer(rawData)) {
      text = Buffer.from(rawData).toString('utf8');
    } else if (rawData instanceof ArrayBuffer) {
      text = Buffer.from(rawData).toString('utf8');
    }
    if (!text) return;

    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const channel = String(msg.channel || '').trim().toLowerCase();
    const data = msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data)
      ? (msg.data as Record<string, unknown>)
      : null;
    const now = Date.now();

    if (channel === 'depth' && data) {
      const pairKey = String(msg.pair || data.pairKey || data.pair || '').trim().toLowerCase();
      if (!pairKey) return;
      const asks = Array.isArray(data.asks) ? data.asks : [];
      const bids = Array.isArray(data.bids) ? data.bids : [];
      const topAsk = asks[0] && typeof asks[0] === 'object' ? (asks[0] as Record<string, unknown>).price : undefined;
      const topBid = bids[0] && typeof bids[0] === 'object' ? (bids[0] as Record<string, unknown>).price : undefined;
      const bestAskRaw = strOrUndefined(data.bestAsk ?? topAsk);
      const bestBidRaw = strOrUndefined(data.bestBid ?? topBid);
      if (bestAskRaw || bestBidRaw) {
        try {
          this.onPriceTick?.({
            pairKey,
            ...(bestBidRaw ? { bestBidRaw } : {}),
            ...(bestAskRaw ? { bestAskRaw } : {}),
            source: 'depth',
            ts: now,
          });
        } catch {
          // isolate callback
        }
      }
      return;
    }

    if (channel === 'trades') {
      const pairKey = String(msg.pair || data?.pairKey || data?.pair || '').trim().toLowerCase();
      const firstTrade = Array.isArray(msg.data)
        ? (msg.data[0] as Record<string, unknown> | undefined)
        : Array.isArray(data?.trades)
          ? (data!.trades[0] as Record<string, unknown> | undefined)
          : data;
      const resolvedPair = pairKey || String(firstTrade?.pairKey || firstTrade?.pair || '').trim().toLowerCase();
      const lastPriceRaw = strOrUndefined(firstTrade?.price ?? firstTrade?.lastPrice);
      if (resolvedPair && lastPriceRaw) {
        try {
          this.onPriceTick?.({
            pairKey: resolvedPair,
            lastPriceRaw,
            source: 'trades',
            ts: now,
          });
        } catch {
          // isolate callback
        }
      }
      return;
    }

    if (channel === 'orders' && data) {
      try {
        this.onOrderEvent?.({
          address: strOrUndefined(msg.address ?? data.address ?? data.makerAddr ?? data.takerAddr),
          event: strOrUndefined(data.event ?? data.type ?? msg.event),
          pairKey: strOrUndefined(data.pairKey ?? data.pair ?? msg.pair)?.toLowerCase(),
          outpoint: strOrUndefined(data.outpoint),
          txid: strOrUndefined(data.txid ?? data.dealTxid ?? data.fillTxid),
          raw: data,
          ts: now,
        });
      } catch {
        // isolate callback
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;
    if (this.pairs.size === 0 && this.addresses.size === 0) return;
    if (this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const exp = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * Math.pow(2, Math.min(this.reconnectAttempts - 1, 5)));
    const delay = Math.round(exp * (0.85 + Math.random() * 0.3));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    if (typeof (this.reconnectTimer as NodeJS.Timeout).unref === 'function') {
      (this.reconnectTimer as NodeJS.Timeout).unref();
    }
  }

  disconnect(): void {
    this.clearTimers();
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      try {
        sock.onclose = null;
        sock.onerror = null;
        sock.onmessage = null;
        sock.onopen = null;
        sock.close(1000, 'idle');
      } catch {
        // ignore close errors
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pairs.clear();
    this.addresses.clear();
    this.disconnect();
  }
}
