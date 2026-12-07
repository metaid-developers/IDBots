/**
 * Transport-agnostic C2 gateway core (CR-DESK-001 / REQ-A-15..REQ-A-22).
 *
 * Encapsulates the pure C2 WebSocket session state machine (welcome, invoke
 * dispatch, allowlist + tier gate, R-rule validation, token-bucket rate
 * limiting, 32 in-flight cap, store:set serialization, broadcast fan-out),
 * plus reusable handlers for signed file downloads, hosted mobile pages,
 * streaming uploads, and mnemonic reveal.
 *
 * Zero Electron imports and zero TCP/HTTP listening sockets:
 * - Server Mode & desktop dev mode (`server.ts`) wrap this core with
 *   `node:http` + `WebSocketServer`.
 * - Desktop remote access (`tunnelAdapter.ts`) wraps this exact same core
 *   with an outbound C5 reverse WSS tunnel — zero local listening ports.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_INVOKE_TIMEOUT_MS,
  lookupEventChannel,
  lookupInvokeChannel,
  isCrossUserEventChannel,
  isCrossUserInvokeChannel,
  type AllowlistEntry,
} from './allowlist';
import {
  APPSTORE_PROFILE_REASON,
  isAppStoreProfile,
  resolveClientProfile,
  type ClientProfile,
  type GatewayClientFacts,
} from './clientProfile';
import {
  INBOUND_FRAME_MAX_BYTES,
  INVOKE_RATE_BURST,
  INVOKE_RATE_PER_SEC,
  MAX_IN_FLIGHT_INVOKES,
  OUTBOUND_FRAME_MAX_BYTES,
  encodeFrame,
  makeError,
  makeResultError,
  makeResultOk,
  parseInboundFrame,
  type GatewayCapabilities,
  type GatewayError,
  type GatewayNodeType,
  type Result,
  type Welcome,
} from './protocol';
import {
  mergeAppConfigSet,
  redactAppConfig,
  validateInvokeRestrictions,
  type GatewayPaths,
} from './restrictions';
import { mimeForPath } from './fileSign';
import {
  UPLOAD_MAX_BYTES,
  isBlockedUploadType,
  uploadTargetPath,
} from './upload';
import { type ReadinessState } from './readiness';
import { NonceStore, verifyFileToken, verifyReverifyToken } from './tokens';
import { resolveMobilePageAsset } from './mobilePages';
import { sanitizeIpcPayload } from '../ipc/sanitize';

export const MAX_CLIENT_SOCKETS = 3;
export const PING_INTERVAL_MS = 25_000;
export const PONG_TIMEOUT_MS = 60_000;
export const CLOSE_SERVER_SHUTDOWN = 4012;
export const CLOSE_TOO_MANY_CLIENTS = 4009;
/** Upper bound on cached CR-WSA-007 session classifications (one cowork stream can emit thousands of deltas). */
const MAX_CACHED_SESSION_CLASSES = 512;

/** Phases in which only the bootstrap-whitelisted channels may run (C2). */
const NOT_READY_PHASES = new Set(['starting', 'migrating', 'bootstrapping']);
/** Channels allowed while the tenant is not ready (C2 readiness gate). */
const NOT_READY_ALLOWED_CHANNELS = new Set(['mobile:bootstrap:status', 'app:getVersion']);

export interface GatewayCoreOptions {
  /** IDBOTS_GATEWAY_SECRET or desktop node gateway secret — never logged. */
  secret: string;
  /** Logged with every line (`t_...` for cloud, `d_...` for desktop). */
  tenantId: string;
  /** Highest enabled allowlist tier (02). */
  tier: 'P1' | 'P2';
  contractVersion: string;
  appVersion: string;
  commit: string;
  /** Static confinement paths (used unless `getPaths` is provided). */
  paths: GatewayPaths;
  /** Optional dynamic path resolver (used on Desktop as cowork sessions change). */
  getPaths?: () => GatewayPaths;
  /** Node kind announced in `welcome` (defaults to undefined for 1.0.0 cloud parity). */
  nodeType?: GatewayNodeType;
  /** Optional feature capabilities announced in `welcome`. */
  capabilities?: GatewayCapabilities;
  /**
   * Whether `/gateway/v1/sensitive/reveal-mnemonic` is enabled.
   * Defaults to `true` for cloud/server mode and `false` when `nodeType === 'desktop'`.
   */
  allowRemoteMnemonic?: boolean;
  readiness: () => ReadinessState;
  invokeHandler: (
    channel: string,
    clientId: string,
    args: unknown[],
    client?: GatewayClientFacts,
  ) => Promise<unknown>;
  hasHandler: (channel: string) => boolean;
  addBroadcastListener: (listener: (channel: string, args: unknown[]) => void) => () => void;
  /** store:get accessor for the R-store set-merge; without it store:set is dispatched unmerged. */
  storeGet?: (key: string) => unknown;
  /**
   * CR-WSA-007: classifies a cowork session as cross-user (Bot private chat,
   * group task). When provided, a cowork event that carries such a session is
   * not written to an App Store socket. A session's type never changes, so the
   * answer is cached per session id.
   */
  isCrossUserSessionId?: (sessionId: string) => boolean;
  revealMnemonic: (target: { target: 'user' } | { target: 'metabot'; metabotId: number }) => Promise<string>;
  logger?: (level: 'info' | 'warn' | 'error', component: string, msg: string, extra?: Record<string, unknown>) => void;
  /** Optional lifecycle hooks notified when a mobile client socket attaches or closes. */
  onClientConnected?: (info: { clientId: string; clientIp: string | null }) => void;
  onClientDisconnected?: (info: { clientId: string }) => void;
  /** Test hook: overrides the default 120 s invoke timeout for channels without an entry. */
  defaultTimeoutMs?: number;
  /** Conformance-only virtual `__test:sleep` channel. */
  enableTestHooks?: boolean;
  testSleepTimeoutMs?: number;
}

export interface GatewayClientTransport {
  clientId: string;
  /** Public client IP extracted from X-Forwarded-For / socket, when available. */
  clientIp?: string | null;
  sendText: (text: string) => void;
  close: (code: number, reason?: string) => void;
  /** Optional transport-level ping hook (used by ws sockets; tunnel streams use tunnel keepalive). */
  ping?: () => void;
  /** Optional force-terminate hook for unresponsive sockets during shutdown. */
  terminate?: () => void;
}

export interface GatewayClientHandle {
  onMessage: (data: Buffer | string, isBinary?: boolean) => void;
  onPong: () => void;
  onClose: () => void;
}

export interface GatewayStreamResponse {
  status: number;
  headers: Record<string, string>;
  stream?: fs.ReadStream;
}

export interface GatewayJsonResponse {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface GatewayUploadSession {
  write: (chunk: Buffer) => boolean;
  onDrain: (cb: () => void) => void;
  end: () => void;
  abort: () => void;
  done: Promise<GatewayJsonResponse>;
}

interface ClientState {
  transport: GatewayClientTransport;
  clientId: string;
  /**
   * Platform facts declared by the client on its invoke frames (CR-WSA-007).
   * Sticky for the socket: once a client has declared itself, a later frame
   * that omits `client` keeps the declared profile.
   */
  client?: GatewayClientFacts;
  inFlight: number;
  bucketTokens: number;
  bucketRefillAt: number;
  lastPongAt: number;
  pingTimer: NodeJS.Timeout | null;
}

function makeLogger(options: GatewayCoreOptions): NonNullable<GatewayCoreOptions['logger']> {
  if (options.logger) return options.logger;
  return (level, component, msg, extra) => {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      tenant: options.tenantId,
      component,
      msg,
      ...extra,
    });
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  };
}

function bucketAllow(state: ClientState, now: number): boolean {
  const elapsedMs = now - state.bucketRefillAt;
  if (elapsedMs > 0) {
    state.bucketTokens = Math.min(
      INVOKE_RATE_BURST,
      state.bucketTokens + (elapsedMs * INVOKE_RATE_PER_SEC) / 1000,
    );
    state.bucketRefillAt = now;
  }
  if (state.bucketTokens < 1) return false;
  state.bucketTokens -= 1;
  return true;
}

function errorResultForRawFrame(rawText: string, error: GatewayError): Result | null {
  try {
    const raw: unknown = JSON.parse(rawText);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const id = (raw as Record<string, unknown>).id;
      if (typeof id === 'string' && id.length > 0) {
        return makeResultError(id, error);
      }
    }
  } catch {
    // Not parseable — nothing answerable on this socket.
  }
  return null;
}

export function decodePathSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function contentDisposition(disposition: 'inline' | 'attachment', basename: string): string {
  const safe = basename.replace(/["\\\r\n]/g, '_');
  if (/^[\x20-\x7E]+$/.test(safe)) {
    return `${disposition}; filename="${safe}"`;
  }
  return `${disposition}; filename="download"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

export interface ByteRange {
  start: number;
  end: number;
}

export function parseRangeHeader(header: string, size: number): ByteRange | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, startText, endText] = match;
  if (startText === '' && endText === '') return null;
  let start: number;
  let end: number;
  if (startText === '') {
    const suffixLength = Number(endText);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return null;
    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    start = Number(startText);
    end = endText === '' ? size - 1 : Math.min(Number(endText), size - 1);
  }
  if (!Number.isInteger(start) || start < 0 || start >= size || end < start) return null;
  return { start, end };
}

export class GatewayCore {
  readonly options: GatewayCoreOptions;
  readonly log: NonNullable<GatewayCoreOptions['logger']>;
  private readonly defaultTimeoutMs: number;
  private readonly nonceStore = new NonceStore();
  private readonly clients = new Set<ClientState>();
  private readonly unsubscribeBroadcast: () => void;
  private readonly crossUserSessionClass = new Map<string, boolean>();
  private storeSetQueue: Promise<void> = Promise.resolve();
  private closing = false;

  constructor(options: GatewayCoreOptions) {
    this.options = options;
    this.log = makeLogger(options);
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_INVOKE_TIMEOUT_MS;
    this.unsubscribeBroadcast = options.addBroadcastListener((channel, args) => {
      this.broadcastEvent(channel, args);
    });
  }

  get isClosing(): boolean {
    return this.closing;
  }

  get activeClientCount(): number {
    return this.clients.size;
  }

  getPaths(): GatewayPaths {
    return this.options.getPaths ? this.options.getPaths() : this.options.paths;
  }

  private isTierAllowed(entry: AllowlistEntry): boolean {
    return entry.tier === 'P1' || (entry.tier === 'P2' && this.options.tier === 'P2');
  }

  /** CR-WSA-007 client profile of a socket, from the facts its client has declared. */
  private profileOf(state: ClientState): ClientProfile {
    return resolveClientProfile(state.client);
  }

  /**
   * A socket on the App Store client profile never learns about cross-user
   * activity, so cross-user events are not written to it (CR-WSA-007).
   */
  private receivesEvent(state: ClientState, channel: string): boolean {
    if (!isCrossUserEventChannel(channel)) return true;
    return !isAppStoreProfile(this.profileOf(state));
  }

  /**
   * CR-WSA-007: a cowork event about a cross-user session (stream deltas,
   * titles, profile refreshes) is cross-user traffic too. Cowork events carry
   * `{ sessionId, ... }` as their first argument.
   */
  private isCrossUserSessionEvent(channel: string, args: unknown[]): boolean {
    const classify = this.options.isCrossUserSessionId;
    if (!classify || !channel.startsWith('cowork:')) return false;
    const first = args[0];
    let sessionId = '';
    if (typeof first === 'string') {
      sessionId = first;
    } else if (first && typeof first === 'object' && typeof (first as { sessionId?: unknown }).sessionId === 'string') {
      sessionId = (first as { sessionId: string }).sessionId;
    }
    if (!sessionId) return false;
    const cached = this.crossUserSessionClass.get(sessionId);
    if (cached !== undefined) return cached;
    let crossUser = false;
    try {
      crossUser = classify(sessionId) === true;
    } catch {
      // An unreadable session is not classified; the channel gate still applies.
    }
    this.crossUserSessionClass.set(sessionId, crossUser);
    if (this.crossUserSessionClass.size > MAX_CACHED_SESSION_CLASSES) {
      const oldest = this.crossUserSessionClass.keys().next().value;
      if (oldest !== undefined) this.crossUserSessionClass.delete(oldest);
    }
    return crossUser;
  }

  private buildWelcome(): Welcome {
    const readinessState = this.options.readiness();
    const ready = readinessState.phase === 'ready' || readinessState.phase === 'degraded';
    const welcome: Welcome = {
      v: 1,
      type: 'welcome',
      contractVersion: this.options.contractVersion,
      appVersion: this.options.appVersion,
      tenantId: this.options.tenantId,
      serverTime: Date.now(),
      ready,
      phase: readinessState.phase,
    };
    if (this.options.nodeType) {
      welcome.nodeType = this.options.nodeType;
    }
    if (this.options.capabilities) {
      welcome.capabilities = this.options.capabilities;
    }
    return welcome;
  }

  attachClient(transport: GatewayClientTransport): GatewayClientHandle | null {
    if (this.closing || this.clients.size >= MAX_CLIENT_SOCKETS) {
      try {
        transport.close(CLOSE_TOO_MANY_CLIENTS);
      } catch {
        // Ignore close errors on rejected clients.
      }
      return null;
    }

    const state: ClientState = {
      transport,
      clientId: transport.clientId,
      inFlight: 0,
      bucketTokens: INVOKE_RATE_BURST,
      bucketRefillAt: Date.now(),
      lastPongAt: Date.now(),
      pingTimer: null,
    };
    this.clients.add(state);

    try {
      transport.sendText(encodeFrame(this.buildWelcome()));
    } catch {
      this.clients.delete(state);
      return null;
    }

    let disconnectedNotified = false;
    const notifyDisconnected = () => {
      if (disconnectedNotified) return;
      disconnectedNotified = true;
      try {
        this.options.onClientDisconnected?.({ clientId: state.clientId });
      } catch {
        // Ignore observer errors during disconnect cleanup.
      }
    };

    try {
      this.options.onClientConnected?.({
        clientId: state.clientId,
        clientIp: transport.clientIp ?? null,
      });
    } catch {
      // Ignore observer errors during connect notification.
    }

    if (transport.ping) {
      state.pingTimer = setInterval(() => {
        if (Date.now() - state.lastPongAt > PONG_TIMEOUT_MS) {
          this.log('warn', 'gateway.ws', 'socket missed pong deadline, terminating', {
            clientId: state.clientId,
          });
          if (state.pingTimer) clearInterval(state.pingTimer);
          this.clients.delete(state);
          notifyDisconnected();
          try {
            if (transport.terminate) transport.terminate();
            else transport.close(1001, 'pong timeout');
          } catch {
            // Already gone.
          }
          return;
        }
        try {
          transport.ping?.();
        } catch {
          // Socket already closing.
        }
      }, PING_INTERVAL_MS);
      state.pingTimer.unref?.();
    }

    return {
      onMessage: (data: Buffer | string, isBinary = false) => {
        this.onClientMessage(state, data, isBinary);
      },
      onPong: () => {
        state.lastPongAt = Date.now();
      },
      onClose: () => {
        if (state.pingTimer) {
          clearInterval(state.pingTimer);
          state.pingTimer = null;
        }
        this.clients.delete(state);
        notifyDisconnected();
      },
    };
  }

  private sendResult(state: ClientState, result: Result): void {
    try {
      let frameText = encodeFrame(result);
      const byteLength = Buffer.byteLength(frameText, 'utf8');
      if (byteLength > OUTBOUND_FRAME_MAX_BYTES) {
        this.log('warn', 'gateway.ws', 'result frame exceeds outbound frame limit', {
          clientId: state.clientId,
          id: result.id,
          bytes: byteLength,
          limit: OUTBOUND_FRAME_MAX_BYTES,
        });
        frameText = encodeFrame(
          makeResultError(
            result.id,
            makeError('PAYLOAD_TOO_LARGE', 'result frame exceeds the 8 MiB limit'),
          ),
        );
      }
      state.transport.sendText(frameText);
    } catch (error) {
      this.log('warn', 'gateway.ws', 'failed to send result frame', {
        clientId: state.clientId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private onClientMessage(state: ClientState, data: Buffer | string, isBinary: boolean): void {
    if (isBinary) {
      this.log('warn', 'gateway.ws', 'binary frame dropped (text frames only)', {
        clientId: state.clientId,
      });
      return;
    }
    const byteLength = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : Buffer.byteLength(data);
    const text = typeof data === 'string' ? data : data.toString('utf8');
    if (byteLength > INBOUND_FRAME_MAX_BYTES) {
      const reply = errorResultForRawFrame(
        text,
        makeError('PAYLOAD_TOO_LARGE', 'inbound frame exceeds the 1 MiB limit'),
      );
      if (reply) this.sendResult(state, reply);
      else {
        this.log('warn', 'gateway.ws', 'oversized frame without answerable id dropped', {
          clientId: state.clientId,
        });
      }
      return;
    }

    const parsed = parseInboundFrame(text);
    if (parsed.ok === false) {
      const reply = errorResultForRawFrame(text, parsed.error);
      if (reply) this.sendResult(state, reply);
      else {
        this.log('warn', 'gateway.ws', 'invalid frame dropped', {
          clientId: state.clientId,
          error: parsed.error.message,
        });
      }
      return;
    }

    const frame = parsed.frame;
    if (frame.type === 'ping') {
      try {
        state.transport.sendText(encodeFrame({ v: 1, type: 'pong', ts: frame.ts }));
      } catch {
        // Socket is closing.
      }
      return;
    }
    if (frame.client) state.client = frame.client;
    this.onInvoke(state, frame.id, frame.channel, frame.args);
  }

  private enqueueStoreSet(clientId: string, incoming: unknown): Promise<unknown> {
    const run = this.storeSetQueue.then(() => {
      const merged = mergeAppConfigSet(this.options.storeGet?.('app_config'), incoming);
      if (merged === null) {
        throw new Error('app_config providers cannot be added, removed, or re-shaped');
      }
      return this.options.invokeHandler('store:set', clientId, ['app_config', merged]);
    });
    this.storeSetQueue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private onInvoke(state: ClientState, id: string, channel: string, args: unknown[]): void {
    if (!bucketAllow(state, Date.now())) {
      this.sendResult(
        state,
        makeResultError(id, makeError('RATE_LIMITED', 'invoke rate limit exceeded (50/s, burst 100)')),
      );
      return;
    }
    if (state.inFlight >= MAX_IN_FLIGHT_INVOKES) {
      this.sendResult(
        state,
        makeResultError(id, makeError('RATE_LIMITED', 'too many in-flight invokes (max 32)')),
      );
      return;
    }

    const isTestSleep = this.options.enableTestHooks === true && channel === '__test:sleep';
    const entry = isTestSleep
      ? { tier: 'P1' as const, timeoutMs: this.options.testSleepTimeoutMs ?? 1500 }
      : lookupInvokeChannel(channel);
    if (!isTestSleep && !this.isTierAllowed(entry)) {
      this.sendResult(
        state,
        makeResultError(
          id,
          makeError('CHANNEL_NOT_ALLOWED', `channel '${channel}' is not allowed at tier ${this.options.tier}`),
        ),
      );
      return;
    }

    // CR-WSA-007: the App Store client profile is denied cross-user channels
    // at every tier. Checked after the tier gate so non-App Store clients see
    // exactly the tier decision they saw before.
    if (!isTestSleep && isAppStoreProfile(this.profileOf(state)) && isCrossUserInvokeChannel(channel)) {
      this.sendResult(
        state,
        makeResultError(
          id,
          makeError('CHANNEL_NOT_ALLOWED', `channel '${channel}' is ${APPSTORE_PROFILE_REASON}`),
        ),
      );
      return;
    }

    const phase = this.options.readiness().phase;
    if (NOT_READY_PHASES.has(phase) && !NOT_READY_ALLOWED_CHANNELS.has(channel)) {
      this.sendResult(
        state,
        makeResultError(id, makeError('TENANT_NOT_READY', `tenant is not ready (phase: ${phase})`)),
      );
      return;
    }

    if (!isTestSleep && !this.options.hasHandler(channel)) {
      this.sendResult(
        state,
        makeResultError(id, makeError('CHANNEL_NOT_FOUND', `no handler registered for '${channel}'`)),
      );
      return;
    }

    const restrictionError = validateInvokeRestrictions(channel, args, entry, this.getPaths());
    if (restrictionError) {
      this.sendResult(state, makeResultError(id, restrictionError));
      return;
    }

    if (channel === 'store:set' && this.options.storeGet) {
      const merged = mergeAppConfigSet(this.options.storeGet('app_config'), args[1]);
      if (merged === null) {
        this.sendResult(
          state,
          makeResultError(
            id,
            makeError('INVALID_ARGS', 'app_config providers cannot be added, removed, or re-shaped'),
          ),
        );
        return;
      }
    }

    state.inFlight += 1;
    const timeoutMs = entry.timeoutMs ?? this.defaultTimeoutMs;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      state.inFlight -= 1;
      this.sendResult(state, makeResultError(id, makeError('TIMEOUT', `no result within ${timeoutMs}ms`)));
    }, timeoutMs);
    timer.unref?.();

    let invokePromise: Promise<unknown>;
    if (isTestSleep) {
      const rawMs = (args[0] as { ms?: unknown } | undefined)?.ms;
      const sleepMs =
        typeof rawMs === 'number' && Number.isFinite(rawMs) && rawMs >= 0 && rawMs <= 10000
          ? rawMs
          : 5000;
      invokePromise = new Promise((resolve) => {
        const sleeper = setTimeout(() => resolve({ sleptMs: sleepMs }), sleepMs);
        sleeper.unref?.();
      });
    } else if (channel === 'store:set' && this.options.storeGet) {
      invokePromise = this.enqueueStoreSet(state.clientId, args[1]);
    } else {
      invokePromise = this.options.invokeHandler(channel, state.clientId, args, state.client);
    }

    invokePromise
      .then((rawValue) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        state.inFlight -= 1;
        let value = sanitizeIpcPayload(rawValue);
        if (channel === 'store:get' && args[0] === 'app_config') {
          value = redactAppConfig(value);
        } else if (
          channel === 'mobile:bootstrap:snapshot'
          && value
          && typeof value === 'object'
          && !Array.isArray(value)
          && 'appConfig' in (value as Record<string, unknown>)
        ) {
          const snapshot = value as Record<string, unknown>;
          value = {
            ...snapshot,
            appConfig: snapshot.appConfig ? redactAppConfig(snapshot.appConfig) : snapshot.appConfig,
          };
        }
        this.sendResult(state, makeResultOk(id, value));
      })
      .catch((error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        state.inFlight -= 1;
        this.sendResult(
          state,
          makeResultError(
            id,
            makeError('HANDLER_ERROR', error instanceof Error ? error.message : String(error)),
          ),
        );
      });
  }

  private broadcastEvent(channel: string, args: unknown[]): void {
    if (this.closing) return;
    const entry = lookupEventChannel(channel);
    if (!this.isTierAllowed(entry)) return;
    let outArgs = args;
    if (channel === 'store:changed') {
      const payload = args[0];
      if (!payload || typeof payload !== 'object' || (payload as Record<string, unknown>).key !== 'app_config') {
        return;
      }
      if ('value' in (payload as Record<string, unknown>)) {
        outArgs = [
          {
            ...(payload as Record<string, unknown>),
            value: redactAppConfig((payload as Record<string, unknown>).value),
          },
        ];
      }
    }
    const sanitized = outArgs.map((arg) => sanitizeIpcPayload(arg));
    const frameText = encodeFrame({ v: 1, type: 'event', channel, args: sanitized });
    if (Buffer.byteLength(frameText) > OUTBOUND_FRAME_MAX_BYTES) {
      this.log('warn', 'gateway.events', 'event frame exceeds 8 MiB after sanitization, dropped', {
        channel,
      });
      return;
    }
    const crossUserSession = this.isCrossUserSessionEvent(channel, outArgs);
    for (const state of this.clients) {
      if (!this.receivesEvent(state, channel)) continue;
      if (crossUserSession && isAppStoreProfile(this.profileOf(state))) continue;
      try {
        state.transport.sendText(frameText);
      } catch {
        // Socket is closing; the close handler cleans up.
      }
    }
  }

  // -- Reusable HTTP-equivalent resource handlers ----------------------------

  handleFileDownload(
    rawTokenSegment: string,
    rangeHeader?: string,
    ifNoneMatchHeader?: string | string[],
  ): GatewayStreamResponse {
    const rawToken = decodePathSegment(rawTokenSegment);
    if (rawToken === null) {
      return { status: 400, headers: {} };
    }
    const payload = verifyFileToken(this.options.secret, this.options.tenantId, rawToken);
    if (!payload) {
      return { status: 404, headers: {} };
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(payload.p);
    } catch {
      return { status: 404, headers: {} };
    }
    if (!stat.isFile()) {
      return { status: 404, headers: {} };
    }
    const size = stat.size;
    const ext = path.extname(payload.p).toLowerCase();
    const etag = makeWeakEtag(size, stat.mtimeMs);
    const cacheControl = 'private, max-age=3600';
    if (!rangeHeader && matchesIfNoneMatch(ifNoneMatchHeader, etag)) {
      return {
        status: 304,
        headers: {
          'Cache-Control': cacheControl,
          ETag: etag,
        },
      };
    }
    const headers: Record<string, string> = {
      'Content-Type': mimeForPath(payload.p, payload.d),
      'Content-Disposition': contentDisposition(payload.d, path.basename(payload.p)),
      'Cache-Control': cacheControl,
      ETag: etag,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
    };
    if (ext === '.svg') {
      headers['Content-Security-Policy'] = 'sandbox';
    } else if (ext === '.html' || ext === '.htm' || ext === '.xhtml' || ext === '.xml') {
      // Force an opaque origin (no allow-same-origin) so direct navigation to a
      // signed preview URL cannot run same-origin XSS against the session cookie
      // or control-plane API, while keeping MetaApp preview scripts functional.
      headers['Content-Security-Policy'] = 'sandbox allow-scripts allow-forms allow-downloads allow-modals allow-popups';
    }

    if (rangeHeader) {
      const range = parseRangeHeader(rangeHeader, size);
      if (!range) {
        return { status: 416, headers: { 'Content-Range': `bytes */${size}` } };
      }
      return {
        status: 206,
        headers: {
          ...headers,
          'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
          'Content-Length': String(range.end - range.start + 1),
        },
        stream: fs.createReadStream(payload.p, { start: range.start, end: range.end }),
      };
    }

    return {
      status: 200,
      headers: { ...headers, 'Content-Length': String(size) },
      stream: fs.createReadStream(payload.p),
    };
  }

  handleMobilePage(
    rawRest: string,
    rangeHeader?: string,
    ifNoneMatchHeader?: string | string[],
  ): GatewayStreamResponse {
    const slash = rawRest.indexOf('/');
    const rawToken = slash === -1 ? rawRest : rawRest.slice(0, slash);
    const rawAsset = slash === -1 ? '' : rawRest.slice(slash + 1);
    let token = '';
    let asset = '';
    try {
      token = decodeURIComponent(rawToken);
      asset = decodeURIComponent(rawAsset);
    } catch {
      return { status: 404, headers: {} };
    }
    const resolved = resolveMobilePageAsset(
      { secret: this.options.secret, tenantId: this.options.tenantId, realpathSync: fs.realpathSync },
      token,
      asset,
    );
    if (!resolved) {
      return { status: 404, headers: {} };
    }
    const isHtml = resolved.mime.startsWith('text/html');
    const cacheControl = isHtml ? 'no-cache' : 'private, max-age=3600';
    const etag = makeWeakEtag(resolved.size, resolved.mtimeMs);
    if (!rangeHeader && matchesIfNoneMatch(ifNoneMatchHeader, etag)) {
      return {
        status: 304,
        headers: {
          'Cache-Control': cacheControl,
          ETag: etag,
        },
      };
    }
    const headers: Record<string, string> = {
      'Content-Type': resolved.mime,
      'Content-Length': String(resolved.size),
      'Cache-Control': cacheControl,
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "frame-ancestors 'self'",
    };
    if (rangeHeader) {
      const range = parseRangeHeader(rangeHeader, resolved.size);
      if (!range) {
        return { status: 416, headers: { 'Content-Range': `bytes */${resolved.size}` } };
      }
      return {
        status: 206,
        headers: {
          ...headers,
          'Content-Range': `bytes ${range.start}-${range.end}/${resolved.size}`,
          'Content-Length': String(range.end - range.start + 1),
        },
        stream: fs.createReadStream(resolved.filePath, { start: range.start, end: range.end }),
      };
    }
    return {
      status: 200,
      headers,
      stream: fs.createReadStream(resolved.filePath),
    };
  }

  beginUpload(name: string, contentType: string): GatewayUploadSession | GatewayJsonResponse {
    if (isBlockedUploadType(name, contentType)) {
      return { status: 415 };
    }
    const targetPath = uploadTargetPath(this.getPaths().uploadsRoot, name, new Date(), randomUUID());
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });

    let received = 0;
    let settled = false;
    const fileStream = fs.createWriteStream(targetPath);

    let resolveDone!: (res: GatewayJsonResponse) => void;
    const done = new Promise<GatewayJsonResponse>((resolve) => {
      resolveDone = resolve;
    });

    const fail = (status: number): void => {
      if (settled) return;
      settled = true;
      let responded = false;
      const respond = (): void => {
        if (responded) return;
        responded = true;
        fs.rm(targetPath, { force: true }, () => resolveDone({ status }));
      };
      if (fileStream.closed) respond();
      else fileStream.once('close', respond);
      if (!fileStream.destroyed) fileStream.destroy();
    };

    fileStream.on('error', (error: NodeJS.ErrnoException) => {
      fail(error.code === 'ENOSPC' ? 507 : 500);
    });
    fileStream.on('finish', () => {
      if (settled) return;
      settled = true;
      resolveDone({
        status: 200,
        body: {
          path: targetPath,
          size: received,
          mime: contentType || 'application/octet-stream',
        },
      });
    });

    return {
      write: (chunk: Buffer): boolean => {
        if (settled) return false;
        received += chunk.length;
        if (received > UPLOAD_MAX_BYTES) {
          fail(413);
          return false;
        }
        return fileStream.write(chunk);
      },
      onDrain: (cb: () => void) => {
        fileStream.once('drain', cb);
      },
      end: () => {
        if (!settled) fileStream.end();
      },
      abort: () => {
        fail(500);
      },
      done,
    };
  }

  async handleRevealMnemonic(
    reverifyToken: string,
    bodyText: string,
    clientId: string,
  ): Promise<GatewayJsonResponse> {
    const allowRemote =
      this.options.allowRemoteMnemonic ?? (this.options.nodeType !== 'desktop');
    if (!allowRemote) {
      return {
        status: 403,
        body: {
          error: {
            code: 'MNEMONIC_REMOTE_DISABLED',
            message: 'remote mnemonic export is disabled on desktop nodes',
          },
        },
      };
    }

    const payload = verifyReverifyToken(this.options.secret, this.options.tenantId, reverifyToken, {
      nonceStore: this.nonceStore,
      expectedPurpose: 'reveal-mnemonic',
    });
    if (!payload) {
      return { status: 403 };
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      return { status: 400 };
    }
    const target = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    let mnemonic: string;
    if (target.target === 'user') {
      try {
        mnemonic = await this.options.revealMnemonic({ target: 'user' });
      } catch (error) {
        this.log('error', 'gateway.sensitive', 'reveal-mnemonic handler failed', {
          clientId,
          error: error instanceof Error ? error.message : String(error),
        });
        return { status: 500 };
      }
    } else if (target.target === 'metabot' && Number.isInteger(target.metabotId)) {
      try {
        mnemonic = await this.options.revealMnemonic({
          target: 'metabot',
          metabotId: Number(target.metabotId),
        });
      } catch (error) {
        this.log('error', 'gateway.sensitive', 'reveal-mnemonic handler failed', {
          clientId,
          error: error instanceof Error ? error.message : String(error),
        });
        return { status: 500 };
      }
    } else {
      return { status: 400 };
    }

    this.log('info', 'gateway.sensitive', 'mnemonic revealed via sensitive route', {
      target: target.target === 'metabot' ? `metabot:${Number(target.metabotId)}` : 'user',
      clientId,
      ts: Date.now(),
    });
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      body: { mnemonic },
    };
  }

  close(code: number = CLOSE_SERVER_SHUTDOWN, reason?: string): void {
    if (this.closing) return;
    this.closing = true;
    this.unsubscribeBroadcast();
    for (const state of this.clients) {
      if (state.pingTimer) {
        clearInterval(state.pingTimer);
        state.pingTimer = null;
      }
      try {
        state.transport.close(code, reason ?? '');
      } catch {
        // Already closed.
      }
    }
  }

  forceTerminateClients(): void {
    for (const state of this.clients) {
      try {
        state.transport.terminate?.();
      } catch {
        // Already gone.
      }
    }
  }
}

export function makeWeakEtag(size: number, mtimeMs: number): string {
  return `W/"${size}-${Math.trunc(mtimeMs)}"`;
}

export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return false;
  const target = etag.replace(/^W\//, '');
  return raw.split(',').some((part) => {
    const token = part.trim();
    return token === '*' || token.replace(/^W\//, '') === target;
  });
}
