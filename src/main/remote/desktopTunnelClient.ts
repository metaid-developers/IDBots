/**
 * Outbound C5 Desktop Tunnel Client (CR-DESK-001 §5, M2).
 *
 * Connects outbound over WSS to the Control Plane Relay Hub using short-lived
 * single-use tickets obtained with `Bearer <deviceToken>`, and feeds C5 frames
 * directly into an in-process `GatewayCore` — opening ZERO local TCP ports.
 *
 * Pure Node module (no Electron imports) so plain-node unit and integration
 * tests can exercise reconnect backoff, 401 revocation halt, immediate resume
 * reconnect, and full C2-over-C5 end-to-end traffic.
 */

import WebSocket from 'ws';
import {
  GatewayCore,
  type GatewayCoreOptions,
} from '../gateway/core';
import {
  attachGatewayCoreToTunnelSocket,
  type DesktopTunnelSessionHandle,
} from '../gateway/tunnelAdapter';
import {
  TUNNEL_MAX_TEXT_FRAME_BYTES,
  type DesktopPlatform,
} from '../gateway/tunnelProtocol';
import type { GatewayCapabilities } from '../gateway/protocol';
import type { GatewayPaths } from '../gateway/restrictions';
import type { ReadinessState } from '../gateway/readiness';

export type DesktopTunnelState =
  | 'unbound'
  | 'paused'
  | 'connecting'
  | 'online'
  | 'reconnecting'
  | 'auth_revoked'
  | 'error';

export interface DesktopTunnelClientSnapshot {
  state: DesktopTunnelState;
  connectedMobileClients: number;
  lastConnectedAt: number | null;
  lastError: string | null;
  retryInMs: number | null;
}

export interface DesktopTunnelClientOptions {
  nodeId: string;
  deviceToken: string;
  gatewaySecret: string;
  deviceName: string;
  controlPlaneOrigin: string;
  appVersion: string;
  commit: string;
  contractVersion: string;
  platform: DesktopPlatform;
  tier?: 'P1' | 'P2';
  getPaths: () => GatewayPaths;
  readiness: () => ReadinessState;
  invokeHandler: GatewayCoreOptions['invokeHandler'];
  hasHandler: GatewayCoreOptions['hasHandler'];
  addBroadcastListener: GatewayCoreOptions['addBroadcastListener'];
  storeGet: GatewayCoreOptions['storeGet'];
  logger?: GatewayCoreOptions['logger'];
  capabilities?: GatewayCapabilities;
  /** Override backoff schedule (ms) for deterministic tests. */
  backoffScheduleMs?: number[];
  /** Override jitter fraction (0..0.5). Default 0.15; set 0 in tests. */
  jitterFraction?: number;
  /** Injectable fetch implementation (defaults to globalThis.fetch). */
  fetchImpl?: typeof fetch;
  /** Injectable WebSocket constructor (defaults to `ws`). */
  WebSocketCtor?: typeof WebSocket;
  /** Override client-side keepalive ping interval (ms). Default 25_000. */
  pingIntervalMs?: number;
  /** Override client-side inactivity timeout (ms) before declaring tunnel dead. Default 75_000. */
  inactivityTimeoutMs?: number;
  /** Override wake ping pong timeout (ms) before terminating a half-open socket. Default 5_000. */
  wakePingTimeoutMs?: number;
  onSnapshotChange?: (snapshot: DesktopTunnelClientSnapshot) => void;
}

const DEFAULT_BACKOFF_SCHEDULE_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
const TICKET_TIMEOUT_MS = 15_000;
const WS_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_CLIENT_PING_INTERVAL_MS = 25_000;
const DEFAULT_CLIENT_INACTIVITY_TIMEOUT_MS = 75_000;
const DEFAULT_WAKE_PING_TIMEOUT_MS = 5_000;

interface TicketResponse {
  relayUrl: string;
  ticket: string;
  expiresAt: number;
}

export function resolveDesktopPlatform(platform: NodeJS.Platform = process.platform): DesktopPlatform {
  if (platform === 'darwin') return 'darwin';
  if (platform === 'win32') return 'win32';
  return 'linux';
}

export class DesktopTunnelClient {
  private readonly opts: DesktopTunnelClientOptions;
  private readonly backoffSchedule: number[];
  private readonly jitterFraction: number;
  private readonly fetchImpl: typeof fetch;
  private readonly WebSocketCtor: typeof WebSocket;
  private readonly pingIntervalMs: number;
  private readonly inactivityTimeoutMs: number;
  private readonly wakePingTimeoutMs: number;

  private core: GatewayCore | null = null;
  private ws: WebSocket | null = null;
  private session: DesktopTunnelSessionHandle | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private wakeProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeProbeCleanup: (() => void) | null = null;
  private connectAbort: AbortController | null = null;

  private running = false;
  private disposed = false;
  private attempt = 0;
  private connectEpoch = 0;
  private deviceName: string;

  private snapshot: DesktopTunnelClientSnapshot = {
    state: 'paused',
    connectedMobileClients: 0,
    lastConnectedAt: null,
    lastError: null,
    retryInMs: null,
  };

  constructor(options: DesktopTunnelClientOptions) {
    this.opts = options;
    this.deviceName = options.deviceName;
    this.backoffSchedule = options.backoffScheduleMs && options.backoffScheduleMs.length > 0
      ? options.backoffScheduleMs
      : DEFAULT_BACKOFF_SCHEDULE_MS;
    this.jitterFraction = options.jitterFraction ?? 0.15;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.WebSocketCtor = options.WebSocketCtor ?? WebSocket;
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_CLIENT_PING_INTERVAL_MS;
    this.inactivityTimeoutMs = options.inactivityTimeoutMs ?? DEFAULT_CLIENT_INACTIVITY_TIMEOUT_MS;
    this.wakePingTimeoutMs = options.wakePingTimeoutMs ?? DEFAULT_WAKE_PING_TIMEOUT_MS;
  }

  getSnapshot(): DesktopTunnelClientSnapshot {
    return { ...this.snapshot };
  }

  setDeviceName(deviceName: string): void {
    this.deviceName = deviceName;
  }

  private updateSnapshot(patch: Partial<DesktopTunnelClientSnapshot>): void {
    const next: DesktopTunnelClientSnapshot = { ...this.snapshot, ...patch };
    const changed =
      next.state !== this.snapshot.state
      || next.connectedMobileClients !== this.snapshot.connectedMobileClients
      || next.lastConnectedAt !== this.snapshot.lastConnectedAt
      || next.lastError !== this.snapshot.lastError
      || next.retryInMs !== this.snapshot.retryInMs;
    this.snapshot = next;
    if (changed) {
      try {
        this.opts.onSnapshotChange?.({ ...next });
      } catch {
        // Listener errors must never destabilize tunnel lifecycle.
      }
    }
  }

  private log(level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>): void {
    this.opts.logger?.(level, 'desktop-tunnel', msg, extra);
  }

  start(): void {
    if (this.disposed || this.running) return;
    this.running = true;
    this.attempt = 0;

    if (!this.core) {
      const capabilities: GatewayCapabilities = {
        revealMnemonic: false,
        ...(this.opts.capabilities ?? {}),
      };
      this.core = new GatewayCore({
        secret: this.opts.gatewaySecret,
        tenantId: this.opts.nodeId,
        tier: this.opts.tier ?? 'P2',
        contractVersion: this.opts.contractVersion,
        appVersion: this.opts.appVersion,
        commit: this.opts.commit,
        paths: this.opts.getPaths(),
        getPaths: this.opts.getPaths,
        nodeType: 'desktop',
        capabilities,
        allowRemoteMnemonic: capabilities.revealMnemonic === true,
        readiness: this.opts.readiness,
        invokeHandler: this.opts.invokeHandler,
        hasHandler: this.opts.hasHandler,
        addBroadcastListener: this.opts.addBroadcastListener,
        storeGet: this.opts.storeGet,
        revealMnemonic: async () => {
          throw new Error('Remote mnemonic export is disabled on Desktop nodes');
        },
        logger: this.opts.logger,
      });
    }

    void this.connectOnce();
  }

  /**
   * Called on OS wake (`powerMonitor` `resume` / `unlock-screen`), network
   * recovery, or user clicking "Reconnect Now".
   */
  triggerImmediateReconnect(reason = 'manual'): void {
    if (!this.running || this.disposed) return;
    if (this.snapshot.state === 'auth_revoked') return;

    if (this.snapshot.state === 'online' && this.ws && this.ws.readyState === WebSocket.OPEN) {
      // Probe live socket with a WS ping backed by a short pong watchdog: a
      // half-open TCP socket after OS sleep accepts ping() into the send buffer
      // without throwing, so we forcefully terminate and reconnect if no pong
      // or inbound message arrives within wakePingTimeoutMs.
      const sock = this.ws;
      const epoch = this.connectEpoch;
      this.clearWakeProbe();
      const onAlive = () => {
        this.clearWakeProbe();
      };
      sock.once('pong', onAlive);
      sock.once('message', onAlive);
      this.wakeProbeCleanup = () => {
        sock.off('pong', onAlive);
        sock.off('message', onAlive);
      };
      this.wakeProbeTimer = setTimeout(() => {
        this.clearWakeProbe();
        if (!this.running || this.disposed || epoch !== this.connectEpoch || this.ws !== sock) {
          return;
        }
        this.log('warn', 'tunnel wake ping timed out; terminating half-open socket', {
          nodeId: this.opts.nodeId,
          reason,
          timeoutMs: this.wakePingTimeoutMs,
        });
        this.connectEpoch += 1;
        this.teardownActiveSocket('wake_ping_timeout');
        try {
          sock.terminate();
        } catch {
          // Ignore errors when forcing half-open socket teardown.
        }
        this.attempt = 0;
        void this.connectOnce();
      }, this.wakePingTimeoutMs);
      this.wakeProbeTimer.unref?.();
      try {
        sock.ping();
      } catch {
        this.clearWakeProbe();
        this.connectEpoch += 1;
        this.teardownActiveSocket(reason);
        try {
          sock.terminate();
        } catch {
          // Ignore.
        }
        this.attempt = 0;
        void this.connectOnce();
      }
      return;
    }

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.attempt = 0;
    this.teardownActiveSocket(reason);
    void this.connectOnce();
  }

  /**
   * Gracefully stop the outbound tunnel (pause or app shutdown).
   * Sends a C5 `shutdown` frame so the relay hub disconnects mobile clients cleanly.
   */
  stop(reason = 'desktop_paused'): void {
    this.running = false;
    this.connectEpoch += 1;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.connectAbort) {
      this.connectAbort.abort();
      this.connectAbort = null;
    }
    this.teardownActiveSocket(reason);
    if (this.core) {
      this.core.close(1001, reason);
      this.core = null;
    }
    this.updateSnapshot({
      state: 'paused',
      connectedMobileClients: 0,
      retryInMs: null,
    });
  }

  dispose(reason = 'app_shutdown'): void {
    this.disposed = true;
    this.stop(reason);
  }

  private clearWakeProbe(): void {
    if (this.wakeProbeTimer) {
      clearTimeout(this.wakeProbeTimer);
      this.wakeProbeTimer = null;
    }
    if (this.wakeProbeCleanup) {
      const cleanup = this.wakeProbeCleanup;
      this.wakeProbeCleanup = null;
      cleanup();
    }
  }

  private clearWatchdog(): void {
    this.clearWakeProbe();
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private teardownActiveSocket(reason?: string): void {
    this.clearWatchdog();
    const sess = this.session;
    const sock = this.ws;
    this.session = null;
    this.ws = null;
    if (sess) {
      try {
        sess.shutdown(reason);
      } catch {
        // Ignore errors during teardown.
      }
    } else if (sock) {
      try {
        sock.close(1000, reason ?? 'closing');
      } catch {
        try {
          sock.terminate();
        } catch {
          // Ignore.
        }
      }
    }
  }

  private nextBackoffMs(): number {
    const idx = Math.min(this.attempt, this.backoffSchedule.length - 1);
    const base = this.backoffSchedule[idx] ?? 30_000;
    this.attempt += 1;
    if (this.jitterFraction <= 0) return base;
    const delta = base * this.jitterFraction;
    const jittered = base + (Math.random() * 2 - 1) * delta;
    return Math.max(200, Math.round(jittered));
  }

  private scheduleReconnect(errorMessage: string): void {
    if (!this.running || this.disposed) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const delayMs = this.nextBackoffMs();
    this.updateSnapshot({
      state: 'reconnecting',
      connectedMobileClients: 0,
      lastError: errorMessage,
      retryInMs: delayMs,
    });
    const epoch = this.connectEpoch;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.running || this.disposed || epoch !== this.connectEpoch) return;
      void this.connectOnce();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private async requestTicket(signal: AbortSignal): Promise<{ ok: true; data: TicketResponse } | { ok: false; revoked: boolean; error: string }> {
    const url = `${this.opts.controlPlaneOrigin.replace(/\/+$/, '')}/api/v1/desktop/tunnel-ticket`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.opts.deviceToken}`,
        },
        body: JSON.stringify({
          appVersion: this.opts.appVersion,
          contractVersion: this.opts.contractVersion,
          deviceName: this.deviceName,
        }),
        signal,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, revoked: false, error: `Network error contacting control plane: ${msg}` };
    }

    if (res.status === 401 || res.status === 403) {
      let detail = 'This desktop binding has been revoked or expired. Please bind again.';
      try {
        const body = (await res.json()) as { error?: { message?: string } };
        if (body?.error?.message) detail = body.error.message;
      } catch {
        // Ignore parse failure.
      }
      return { ok: false, revoked: true, error: detail };
    }

    if (!res.ok) {
      let detail = `Control plane returned HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { error?: { message?: string } };
        if (body?.error?.message) detail = body.error.message;
      } catch {
        // Ignore.
      }
      return { ok: false, revoked: false, error: detail };
    }

    try {
      const json = (await res.json()) as Partial<TicketResponse>;
      if (typeof json.relayUrl !== 'string' || typeof json.ticket !== 'string') {
        return { ok: false, revoked: false, error: 'Malformed tunnel-ticket response from control plane' };
      }
      return {
        ok: true,
        data: {
          relayUrl: json.relayUrl,
          ticket: json.ticket,
          expiresAt: typeof json.expiresAt === 'number' ? json.expiresAt : Date.now() + 60_000,
        },
      };
    } catch {
      return { ok: false, revoked: false, error: 'Invalid JSON in tunnel-ticket response' };
    }
  }

  private async connectOnce(): Promise<void> {
    if (!this.running || this.disposed || !this.core) return;
    const epoch = ++this.connectEpoch;

    this.updateSnapshot({
      state: this.attempt === 0 ? 'connecting' : 'reconnecting',
      connectedMobileClients: 0,
      retryInMs: null,
    });

    const abort = new AbortController();
    this.connectAbort = abort;
    const ticketTimer = setTimeout(() => abort.abort(), TICKET_TIMEOUT_MS);
    ticketTimer.unref?.();

    const ticketRes = await this.requestTicket(abort.signal);
    clearTimeout(ticketTimer);
    if (this.connectAbort === abort) {
      this.connectAbort = null;
    }

    if (!this.running || this.disposed || epoch !== this.connectEpoch) return;

    if (ticketRes.ok === false) {
      const errRes = ticketRes as { ok: false; revoked: boolean; error: string };
      if (errRes.revoked) {
        this.running = false;
        this.log('warn', 'desktop device token rejected; stopping reconnect loop', { error: errRes.error });
        this.updateSnapshot({
          state: 'auth_revoked',
          connectedMobileClients: 0,
          lastError: errRes.error,
          retryInMs: null,
        });
        return;
      }
      this.log('warn', 'tunnel-ticket request failed', { error: errRes.error });
      this.scheduleReconnect(errRes.error);
      return;
    }

    const ticketData = (ticketRes as { ok: true; data: TicketResponse }).data;
    let wsUrl: string;
    try {
      const u = new URL(ticketData.relayUrl);
      u.searchParams.set('ticket', ticketData.ticket);
      wsUrl = u.toString();
    } catch {
      this.scheduleReconnect('Invalid relayUrl returned by control plane');
      return;
    }

    const ws = new this.WebSocketCtor(wsUrl, {
      handshakeTimeout: WS_HANDSHAKE_TIMEOUT_MS,
      maxPayload: TUNNEL_MAX_TEXT_FRAME_BYTES,
    });
    this.ws = ws;

    let lastActivityAt = Date.now();
    const markActivity = () => {
      lastActivityAt = Date.now();
    };
    ws.on('message', markActivity);
    ws.on('ping', markActivity);
    ws.on('pong', markActivity);

    let handledClose = false;
    const onDisconnect = (code: number, reason: string) => {
      if (handledClose) return;
      handledClose = true;
      this.clearWatchdog();
      if (this.ws === ws) this.ws = null;
      this.session = null;

      if (!this.running || this.disposed || epoch !== this.connectEpoch) {
        return;
      }

      if (code === 4001 || code === 4003) {
        // Relay rejected credentials or node was revoked mid-session.
        this.running = false;
        this.updateSnapshot({
          state: 'auth_revoked',
          connectedMobileClients: 0,
          lastError: reason || 'Desktop authorization revoked.',
          retryInMs: null,
        });
        return;
      }

      const detail = reason
        ? `Tunnel disconnected (${code}: ${reason})`
        : `Tunnel disconnected (code ${code})`;
      this.log('info', detail, { nodeId: this.opts.nodeId });
      this.scheduleReconnect(detail);
    };

    ws.once('error', (err: Error) => {
      if (!this.running || this.disposed || epoch !== this.connectEpoch) return;
      this.log('warn', 'tunnel socket error', { error: err.message });
      onDisconnect(1006, err.message);
    });

    ws.once('close', (code: number, reasonBuf: Buffer) => {
      const reason = reasonBuf ? reasonBuf.toString('utf8') : '';
      onDisconnect(code, reason);
    });

    ws.once('open', () => {
      if (!this.running || this.disposed || epoch !== this.connectEpoch || !this.core) {
        try {
          ws.close(1000, 'superseded');
        } catch {
          // Ignore.
        }
        return;
      }

      const capabilities: GatewayCapabilities = {
        revealMnemonic: false,
        ...(this.opts.capabilities ?? {}),
      };
      const session = attachGatewayCoreToTunnelSocket(
        this.core,
        ws,
        {
          nodeId: this.opts.nodeId,
          appVersion: this.opts.appVersion,
          contractVersion: this.opts.contractVersion,
          platform: this.opts.platform,
          capabilities,
        },
        {
          onStreamCountChange: (count) => {
            if (!this.running || this.disposed || epoch !== this.connectEpoch) return;
            this.updateSnapshot({ connectedMobileClients: count });
          },
        },
      );
      this.session = session;

      lastActivityAt = Date.now();
      this.clearWatchdog();
      const checkIntervalMs = Math.max(
        25,
        Math.min(this.pingIntervalMs, Math.floor(this.inactivityTimeoutMs / 2)),
      );
      this.watchdogTimer = setInterval(() => {
        if (handledClose || !this.running || this.disposed || epoch !== this.connectEpoch || this.ws !== ws) {
          this.clearWatchdog();
          return;
        }
        const idleMs = Date.now() - lastActivityAt;
        if (idleMs >= this.inactivityTimeoutMs) {
          this.log('warn', 'tunnel inactivity timeout; terminating stale socket', {
            nodeId: this.opts.nodeId,
            idleMs,
            timeoutMs: this.inactivityTimeoutMs,
          });
          try {
            ws.terminate();
          } catch {
            try {
              ws.close(1006, 'inactivity timeout');
            } catch {
              // Ignore.
            }
          }
          onDisconnect(1006, 'Tunnel inactivity timeout');
          return;
        }
        if (idleMs >= this.pingIntervalMs && ws.readyState === WebSocket.OPEN) {
          try {
            ws.ping();
          } catch {
            // Close/error event or next inactivity tick will trigger reconnect.
          }
        }
      }, checkIntervalMs);
      this.watchdogTimer.unref?.();

      session.ready
        .then(() => {
          if (!this.running || this.disposed || epoch !== this.connectEpoch) return;
          lastActivityAt = Date.now();
          this.attempt = 0;
          this.log('info', 'desktop tunnel online', { nodeId: this.opts.nodeId });
          this.updateSnapshot({
            state: 'online',
            connectedMobileClients: session.activeStreamCount(),
            lastConnectedAt: Date.now(),
            lastError: null,
            retryInMs: null,
          });
        })
        .catch((err: Error) => {
          if (!this.running || this.disposed || epoch !== this.connectEpoch) return;
          this.log('warn', 'tunnel hello handshake failed', { error: err.message });
          try {
            ws.close(1011, 'hello failed');
          } catch {
            // Ignore.
          }
          onDisconnect(1011, err.message);
        });
    });
  }
}
