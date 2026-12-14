/**
 * DshWebToolsProxy — the loopback web-tools seam every DSH runtime slot mounts.
 *
 * Why a host proxy: the DSH web plugin (@deepseek-ai/dsh-web-deepseek-api)
 * speaks one fixed contract — `POST {baseURL}/search` and `POST {baseURL}/fetch`
 * with `Authorization: Bearer <env key>` (baseURL is derived by the runtime
 * config generator from the webSearch block we mount). Changing that block
 * (credential or baseURL) restarts the runtime or boots a successor, so a
 * per-call "DeepSeek out of quota → use the relay" switch can never live in
 * slot config. Instead every slot mounts THIS proxy once, with a stable local
 * descriptor; the proxy routes each call through a credential ladder:
 *
 *   1. the user's own official DeepSeek route (their paid quota) — while it
 *      works;
 *   2. on 401/402/403 (bad or exhausted key) the DeepSeek upstream is marked
 *      unusable for a TTL and the call retries against the ID.Bots relay
 *      (mrk_ relay key, separate free search bucket — free even after the
 *      free LLM token pool is spent);
 *   3. 429/5xx/network failures fall through WITHOUT marking (transient);
 *      other 4xx are returned as-is (the request itself is at fault);
 *   4. the relay's response is final.
 *
 * Because the mounted block is constant for the whole app run (loopback URL +
 * env-carried local token), no slot's config can flap because of it — the
 * property the 2026-10-16 boot-storm fix and PR #100 both chased — and the
 * user's DeepSeek key never enters any runtime env: the child carries only a
 * loopback-local token.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

/** One upstream able to serve the DeepSeek Search/Fetch API shape. */
export interface DshWebToolsUpstream {
  /** Tool base that `/search` and `/fetch` append to (…/v1/tools). */
  baseURL: string;
  apiKey: string;
  /** Stable id for logs and the exhaustion map ('deepseek' | 'idbots-free'). */
  label: string;
  /** Anthropic Messages root (`<root>/anthropic/v1`) for the server-tool
   *  search turn: since the 1215 free-track switch the runtime config selects
   *  dsh-web-search-deepseek (registry id `deepseek-official`) on official
   *  slots, and that provider POSTs `<mounted base>/messages` with a
   *  web_search_20250305 declaration. The ID.Bots relay has no Messages
   *  server-tool endpoint, so it stays undefined on the relay upstream and
   *  that upstream is never a candidate for the messages route. */
  anthropicBaseURL?: string;
}

/** What the hub mounts into the webSearch block (constant while running). */
export interface DshWebToolsProxyDescriptor {
  /** Messages-root form (`http://127.0.0.1:<port>/anthropic/v1`); the runtime
   *  config generator derives `<root>/v1/tools` from it, mirroring how the
   *  host seeds real DeepSeek bases. */
  baseURL: string;
  /** Loopback-local bearer token the runtime presents as the apiKeyEnv value. */
  token: string;
}

export interface DshWebToolsProxyDeps {
  /** The user's own DeepSeek route, when one is enabled with a key. */
  resolveDeepSeekUpstream: () => DshWebToolsUpstream | null;
  /** The IDBots-Free relay search upstream, when relay credentials resolve. */
  resolveRelayUpstream: () => Promise<DshWebToolsUpstream | null>;
  log?: (line: string) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** How long a 401/402/403 DeepSeek result suppresses that upstream. */
  exhaustedTtlMs?: number;
  /** Per-upstream request timeout (ms); strictly below the 60s plugin budget. */
  requestTimeoutMs?: number;
  /** Primary-upstream timeout (ms) when a relay fallback is available. */
  fallbackPrimaryTimeoutMs?: number;
  /** Shared budget (ms) across the whole attempt ladder; clamps below the
   *  client's 60s tool budget so the fallback attempt can actually run. */
  ladderBudgetMs?: number;
  /** Brief suppression window (ms) after consecutive DeepSeek transport errors. */
  transportCooldownMs?: number;
}

export interface DshWebToolsProxy extends DshWebToolsProxyDescriptor {
  port: number;
  stop(): Promise<void>;
}

const DEFAULT_EXHAUSTED_TTL_MS = 15 * 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 50_000;
const DEFAULT_FALLBACK_PRIMARY_TIMEOUT_MS = 25_000;
/** Shared budget for the WHOLE attempt ladder. Without it the worst case is
 *  deepseek 25s + relay 50s = 75s against the DSH tool-web client's 60s
 *  budget — the client aborts and cancels the relay attempt the ladder
 *  exists to protect. Sits under the client budget with headroom. */
const DEFAULT_LADDER_BUDGET_MS = 55_000;
const DEFAULT_TRANSPORT_COOLDOWN_MS = 60_000;
const CONSECUTIVE_TRANSPORT_FAILURE_THRESHOLD = 2;
const MAX_BODY_BYTES = 1024 * 1024;

/** Scan the provider catalog for the user's enabled official DeepSeek entry. */
export function resolveDeepSeekWebToolsUpstream(
  providers: Record<string, { enabled?: boolean; apiKey?: string | null; baseUrl?: string | null } | undefined>,
  isOfficialDeepSeekRoute: (route: { key?: string; baseUrl?: string }) => boolean,
): DshWebToolsUpstream | null {
  for (const [key, cfg] of Object.entries(providers ?? {})) {
    if (!cfg || cfg.enabled === false) continue;
    const apiKey = String(cfg.apiKey ?? '').trim();
    const baseUrl = String(cfg.baseUrl ?? '').trim();
    if (!apiKey || !baseUrl) continue;
    if (!isOfficialDeepSeekRoute({ key, baseUrl })) continue;
    return {
      label: 'deepseek',
      apiKey,
      baseURL: deepSeekWebToolsRoot(baseUrl),
      anthropicBaseURL: deepSeekAnthropicRoot(baseUrl),
    };
  }
  return null;
}

/** Shared base strip behind both derived roots (host root, /v1 chat base,
 *  /anthropic messages base, or an already-derived base). */
function webToolsBaseRoot(baseUrl: string): string {
  return String(baseUrl ?? '').trim()
    .replace(/\/+$/, '')
    .replace(/\/anthropic(\/v\d+)?$/i, '')
    .replace(/\/tools$/i, '')
    .replace(/\/v\d+$/i, '');
}

/**
 * Mirror of the runtime config generator's `deepSeekWebToolsBaseURL`: derive
 * `<root>/v1/tools` from whatever base shape the user configured (host root,
 * /v1 chat base, /anthropic messages base, or a /v1/tools base already).
 */
export function deepSeekWebToolsRoot(baseUrl: string): string {
  return `${webToolsBaseRoot(baseUrl)}/v1/tools`;
}

/**
 * Anthropic Messages root for the same base shapes: the official DeepSeek
 * Anthropic-compatible endpoint lives at `<root>/anthropic/v1`, and the
 * server-tool search turn (the web_search_20250305 declaration
 * dsh-web-search-deepseek sends) appends `/messages` to it. Same-strip mirror
 * of `deepSeekWebToolsRoot` so both derived roots always agree on the root.
 */
export function deepSeekAnthropicRoot(baseUrl: string): string {
  return `${webToolsBaseRoot(baseUrl)}/anthropic/v1`;
}

/**
 * Derive the ID.Bots relay's tools base (`<llm root>/v1/tools`, the ABS
 * route `/v2/assist/llm/v1/tools/search|fetch`) from the relay base the client
 * stores. That stored base is the chat base and already ends in `/v1`
 * (`…/v2/assist/llm/v1`, the bootstrap PublicBaseURL), so a naive
 * `${base}/v1/tools` would double the version segment — the shape the first
 * production probe caught (2026-10-26). Accepts the bare llm root too.
 */
export function relayWebToolsBase(relayBaseUrl: string): string {
  const root = String(relayBaseUrl ?? '').trim()
    .replace(/\/+$/, '')
    .replace(/\/tools$/i, '')
    .replace(/\/v\d+$/i, '');
  return `${root}/v1/tools`;
}

let activeProxy: DshWebToolsProxy | null = null;

/** Descriptor for the running proxy, or null before startup / after stop. */
export function getDshWebToolsProxyDescriptor(): DshWebToolsProxyDescriptor | null {
  return activeProxy;
}

/** Test seam: forget the module-level proxy without touching the server. */
export function resetDshWebToolsProxyForTests(): void {
  activeProxy = null;
}

/** App-lifetime singleton: start once, then every hub reads the descriptor. */
export async function startDshWebToolsProxy(deps: DshWebToolsProxyDeps): Promise<DshWebToolsProxy> {
  if (activeProxy) return activeProxy;
  const proxy = await createDshWebToolsProxy(deps);
  activeProxy = proxy;
  return proxy;
}

/** Stop the singleton (app quit); no-op when it never started. */
export async function stopDshWebToolsProxy(): Promise<void> {
  const proxy = activeProxy;
  activeProxy = null;
  if (proxy) await proxy.stop();
}

/** Independent instance (tests start several with different ladders). */
export async function createDshWebToolsProxy(deps: DshWebToolsProxyDeps): Promise<DshWebToolsProxy> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.log(line));
  const exhaustedTtlMs = Math.max(1_000, deps.exhaustedTtlMs ?? DEFAULT_EXHAUSTED_TTL_MS);
  const requestTimeoutMs = Math.max(1, deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  const fallbackPrimaryTimeoutMs = Math.max(1, deps.fallbackPrimaryTimeoutMs ?? DEFAULT_FALLBACK_PRIMARY_TIMEOUT_MS);
  const ladderBudgetMs = Math.max(1, deps.ladderBudgetMs ?? DEFAULT_LADDER_BUDGET_MS);
  const transportCooldownMs = Math.max(1_000, deps.transportCooldownMs ?? DEFAULT_TRANSPORT_COOLDOWN_MS);
  const token = randomBytes(24).toString('hex');
  /** A 401/402/403 from DeepSeek suppresses that upstream until this time. */
  let deepSeekUnusableUntil: number | null = null;
  /** Consecutive DeepSeek transport/timeout errors trigger a brief cooldown. */
  let consecutiveDeepSeekTransportFailures = 0;
  let deepSeekTransportCooldownUntil: number | null = null;

  const server: Server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      log(`[DshWebToolsProxy] handler error: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
      }
      res.end(JSON.stringify({ error: { message: 'web tools proxy internal error' } }));
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://127.0.0.1`);
    if (req.method === 'GET' && url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (!isAuthorized(req)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'web tools proxy: unauthorized' } }));
      return;
    }
    const kind = /^\/v1\/tools\/(search|fetch)$/.exec(url.pathname)?.[1] as 'search' | 'fetch' | undefined;
    // Server-tool search turn (1215 free-track switch): dsh-web-search-deepseek
    // POSTs the mounted `<descriptor>/anthropic/v1` root's `/messages` with a
    // web_search_20250305 declaration. The proxy forwards it to the user's own
    // DeepSeek Anthropic root with their key — the relay cannot serve Messages
    // server-tool calls, so this route never falls back to it.
    const isMessages = req.method === 'POST' && url.pathname === '/anthropic/v1/messages';
    if (req.method !== 'POST' || (!kind && !isMessages)) {
      res.writeHead(501, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `web tools proxy: unsupported route ${req.method} ${url.pathname}` } }));
      return;
    }
    const routeLabel = isMessages ? 'messages' : (kind ?? 'search');
    const body = await readBody(req);
    if (body === null) {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'web tools proxy: request body too large' } }));
      return;
    }

    const candidates: DshWebToolsUpstream[] = [];
    const deepSeek = deps.resolveDeepSeekUpstream();
    if (deepSeek) {
      const currentNow = now();
      const authSuppressed = deepSeekUnusableUntil !== null && currentNow < deepSeekUnusableUntil;
      const transportSuppressed = deepSeekTransportCooldownUntil !== null && currentNow < deepSeekTransportCooldownUntil;
      if (authSuppressed || transportSuppressed) {
        // Suppressed this call; the expiry probe below logs when it re-arms.
      } else {
        if (deepSeekUnusableUntil !== null) {
          log('[DshWebToolsProxy] deepseek upstream suppression elapsed — probing it again');
          deepSeekUnusableUntil = null;
        }
        if (deepSeekTransportCooldownUntil !== null) {
          log('[DshWebToolsProxy] deepseek transport cooldown elapsed — probing it again');
          deepSeekTransportCooldownUntil = null;
          consecutiveDeepSeekTransportFailures = 0;
        }
        candidates.push(deepSeek);
      }
    }
    const relay = await deps.resolveRelayUpstream().catch(() => null);
    if (relay && !isMessages) candidates.push(relay);

    // Per-candidate endpoint: the messages route targets the Anthropic root
    // (`…/messages`, deepseek upstream only — the relay has no Messages
    // server-tool endpoint), the tools routes keep appending to the tool base.
    const targets = candidates
      .map((upstream) => {
        const endpoint = isMessages
          ? (upstream.anthropicBaseURL !== undefined ? `${upstream.anthropicBaseURL}/messages` : null)
          : `${upstream.baseURL}/${routeLabel}`;
        return { upstream, endpoint };
      })
      .filter((target): target is { upstream: DshWebToolsUpstream; endpoint: string } => target.endpoint !== null);

    if (targets.length === 0) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        error: {
          message: isMessages
            ? 'server-tool web search is unavailable: no DeepSeek API key is configured. The server-tool search turn (web_search_20250305) needs the user\'s own DeepSeek key; the ID.Bots relay cannot serve Messages server-tool calls. Add a DeepSeek key in Settings > Models.'
            : 'web search is unavailable: no DeepSeek API key is configured and the ID.Bots relay credentials did not resolve. Add a DeepSeek key in Settings > Models, or re-run the free-relay bootstrap.',
        },
      }));
      return;
    }

    if (res.destroyed || res.writableEnded) {
      return;
    }

    const clientAbort = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded) {
        clientAbort.abort();
      }
    };
    res.once('close', onClientClose);

    // Shared ladder budget: per-attempt timeouts alone can sum past the
    // DSH tool-web client's 60s budget (deepseek 25s + relay 50s = 75s), so
    // the client would abort and cancel a relay attempt this ladder is
    // meant to protect. Clamp every attempt to the REMAINING shared budget.
    const ladderDeadline = now() + Math.min(ladderBudgetMs, requestTimeoutMs + fallbackPrimaryTimeoutMs);

    try {
      for (let i = 0; i < targets.length; i += 1) {
        if (clientAbort.signal.aborted || res.destroyed || res.writableEnded) {
          return;
        }
        const { upstream, endpoint } = targets[i];
        const isLast = i === targets.length - 1;
        const attemptTimeoutMs = Math.min(
          !isLast && upstream.label === 'deepseek'
            ? Math.min(requestTimeoutMs, fallbackPrimaryTimeoutMs)
            : requestTimeoutMs,
          Math.max(1, ladderDeadline - now()),
        );
        let response: Response;
        try {
          response = await fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${upstream.apiKey}`,
              ...(isMessages && typeof req.headers['anthropic-version'] === 'string'
                ? { 'anthropic-version': req.headers['anthropic-version'] }
                : {}),
            },
            body,
            signal: AbortSignal.any([clientAbort.signal, AbortSignal.timeout(attemptTimeoutMs)]),
          });
        } catch (error) {
          if (clientAbort.signal.aborted || res.destroyed || res.writableEnded) {
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          log(`[DshWebToolsProxy] ${upstream.label} ${routeLabel} transport error: ${message}`);
          if (upstream.label === 'deepseek') {
            consecutiveDeepSeekTransportFailures += 1;
            if (consecutiveDeepSeekTransportFailures >= CONSECUTIVE_TRANSPORT_FAILURE_THRESHOLD && !isLast) {
              deepSeekTransportCooldownUntil = now() + transportCooldownMs;
              log(
                `[DshWebToolsProxy] deepseek upstream suppressed for ${Math.round(transportCooldownMs / 1000)}s ` +
                `after ${consecutiveDeepSeekTransportFailures} consecutive transport errors — falling back to the ID.Bots relay`,
              );
            }
          }
          if (!isLast) continue;
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `web search upstream unreachable (${upstream.label}): ${message}` } }));
          return;
        }
        if (upstream.label === 'deepseek') {
          consecutiveDeepSeekTransportFailures = 0;
        }
        const payload = Buffer.from(await response.arrayBuffer());
        if (clientAbort.signal.aborted || res.destroyed || res.writableEnded) {
          return;
        }
        const credentialProblem = response.status === 401 || response.status === 402 || response.status === 403;
        if (credentialProblem && upstream.label === 'deepseek') {
          deepSeekUnusableUntil = now() + exhaustedTtlMs;
          log(
            `[DshWebToolsProxy] deepseek upstream marked unusable (HTTP ${response.status}) for ` +
            `${Math.round(exhaustedTtlMs / 60_000)}m — falling back to the ID.Bots relay`,
          );
          if (!isLast) continue;
        }
        if (response.status >= 500 && upstream.label === 'deepseek' && !isLast) {
          log(`[DshWebToolsProxy] deepseek upstream returned HTTP ${response.status} — trying the relay (not marked)`);
          continue;
        }
        if (response.status === 429 && upstream.label === 'deepseek' && !isLast) {
          log(`[DshWebToolsProxy] deepseek upstream rate-limited this call — trying the relay (not marked)`);
          continue;
        }
        res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
        res.end(payload);
        return;
      }
    } finally {
      res.off('close', onClientClose);
    }
  }

  function isAuthorized(req: IncomingMessage): boolean {
    const header = String(req.headers.authorization ?? '');
    const match = /^Bearer (.+)$/.exec(header);
    if (!match) return false;
    const presented = Buffer.from(match[1]);
    const expected = Buffer.from(token);
    return presented.length === expected.length && timingSafeEqual(presented, expected);
  }

  function readBody(req: IncomingMessage): Promise<string | null> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          resolve(null);
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('web tools proxy failed to bind a loopback port');
  }
  const proxy: DshWebToolsProxy = {
    port: address.port,
    token,
    get baseURL() {
      return `http://127.0.0.1:${address.port}/anthropic/v1`;
    },
    async stop() {
      if (activeProxy === proxy) activeProxy = null;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
  server.unref();
  log(`[DshWebToolsProxy] listening on 127.0.0.1:${address.port} — slots mount the web seam through this proxy (deepseek-first, ID.Bots relay fallback)`);
  return proxy;
}
