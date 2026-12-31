import {
  browserFailure,
  type BrowserCacheClearInput,
  type BrowserCommandResult,
  type BrowserHostAdapter,
  type BrowserTrustedActionKind,
} from '@openagentinternet/agent-browser-host-contract';
import { isLocalWorkbenchPreview } from './browserWorkbench';
import { buildLocalMetabotActorId } from './botBrowserIntent.js';
import type { BotBrowserWorkbench } from './types';

export interface BrowserProfileInput {
  actorId?: string;
  globalMetaId: string;
}

export type BrowserEndpointAdapter = BrowserHostAdapter & {
  workbench?: BotBrowserWorkbench;
  getProfile?: (
    input: BrowserProfileInput,
  ) => Promise<BrowserCommandResult<Record<string, unknown>>>;
};

export interface BrowserEndpointShimRequest {
  url: string;
  method?: string;
  body?: unknown;
}

export interface BrowserEndpointShimResponse {
  status: number;
  body: BrowserCommandResult<unknown>;
}

type BrowserEndpointShim = (
  request: BrowserEndpointShimRequest,
) => Promise<BrowserEndpointShimResponse>;

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function browserOrigin(): string {
  const origin = globalThis.location?.origin;
  return typeof origin === 'string' && origin ? origin : 'http://127.0.0.1';
}

function methodOf(method: string | undefined): string {
  return text(method || 'GET').toUpperCase();
}

function actorIdFromUrl(url: URL): string | undefined {
  return text(url.searchParams.get('actorId')) || undefined;
}

function statusForResult(result: BrowserCommandResult<unknown>): number {
  if (result.ok) {
    return 200;
  }
  if (result.state === 'waiting' || result.state === 'manual_action_required') {
    return 200;
  }
  const code = 'code' in result ? result.code : '';
  if (code === 'method_not_allowed') {
    return 405;
  }
  if (code === 'not_found') {
    return 404;
  }
  if (code === 'browser_resource_not_found') {
    return 404;
  }
  if (code === 'browser_config_missing') {
    return 500;
  }
  return 400;
}

function response(body: BrowserCommandResult<unknown>): BrowserEndpointShimResponse {
  return {
    status: statusForResult(body),
    body,
  };
}

function methodNotAllowed(): BrowserEndpointShimResponse {
  return response(browserFailure('method_not_allowed', 'Method not allowed.'));
}

function invalidRequestBody(): BrowserEndpointShimResponse {
  return response(browserFailure('invalid_request_body', 'Request body must be a JSON object.'));
}

function invalidRequest(): BrowserEndpointShimResponse {
  return response(browserFailure('invalid_request', 'Request body must be a JSON object.'));
}

function invalidBrowserAction(message = 'Browser action request is invalid.'): BrowserEndpointShimResponse {
  return response(browserFailure('invalid_browser_action', message));
}

function endpointError(error: unknown): BrowserEndpointShimResponse {
  return response(
    browserFailure(
      'browser_endpoint_error',
      error instanceof Error ? error.message : String(error),
    ),
  );
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function bodyRecord(request: BrowserEndpointShimRequest): Record<string, unknown> | null {
  if (request.body === undefined) {
    return {};
  }
  return objectRecord(request.body);
}

export function createBrowserEndpointShim(adapter: BrowserEndpointAdapter): BrowserEndpointShim {
  const { workbench } = adapter;
  // Session grants belong to this ABC instance. A conversation can outlive
  // many instances, so its persistent id must never be used as a grant key.
  const grantSession = workbench ? crypto.randomUUID() : undefined;
  return async (request) => {
    try {
      const url = new URL(request.url, browserOrigin());
      const method = methodOf(request.method);
      const requestedActor = actorIdFromUrl(url);
      const actorId = workbench ? buildLocalMetabotActorId(workbench.metabotId) : requestedActor;
      if (workbench) {
        if (!actorId || (requestedActor && requestedActor !== actorId)) {
          return response(browserFailure('browser_actor_mismatch', 'This browser belongs to a different Bot.'));
        }
        // The actor may have disappeared since bootstrap. Check against the
        // current host list before forwarding any request, including writes.
        if (url.pathname !== '/api/browser/runtime') {
          const runtime = await adapter.getRuntime({ actorId });
          if (!runtime.ok) return response(runtime);
          const actor = runtime.data.defaultActor;
          if (actor?.id !== actorId) {
            return response(browserFailure('browser_actor_unavailable', 'The Bot is unavailable.'));
          }
          if (!actor.globalMetaId && !(url.pathname === '/api/browser/resolve'
            && isLocalWorkbenchPreview(text(url.searchParams.get('uri'))))) {
            return response(browserFailure('browser_actor_unregistered', 'This Bot can only open local previews until registered.'));
          }
        }
      }

      if (url.pathname === '/api/browser/runtime') {
        if (method !== 'GET') return methodNotAllowed();
        return response(await adapter.getRuntime({ actorId }));
      }

      if (url.pathname === '/api/browser/resolve') {
        if (method !== 'GET') return methodNotAllowed();
        const uri = text(url.searchParams.get('uri'));
        if (!uri) {
          return response(browserFailure('missing_uri', 'Browser resolve requires a uri query parameter.'));
        }
        return response(await adapter.resolveResource({ actorId, uri }));
      }

      if (url.pathname === '/api/browser/info') {
        if (method !== 'GET') return methodNotAllowed();
        const globalMetaId = text(url.searchParams.get('globalMetaId'));
        if (!globalMetaId) {
          return response(browserFailure('missing_global_metaid', 'Browser info lookup requires a globalMetaId query parameter.'));
        }
        if (typeof adapter.getProfile !== 'function') {
          return response(browserFailure('unsupported_method', 'Browser info lookup is not supported in this host.'));
        }
        return response(await adapter.getProfile({ actorId, globalMetaId }));
      }

      if (url.pathname === '/api/browser/settings') {
        if (method === 'GET') {
          return response(await adapter.getSettings({ actorId }));
        }
        if (method === 'PUT') {
          const body = bodyRecord(request);
          if (!body) return invalidRequestBody();
          const browser = objectRecord(body.browser);
          if (!browser) return invalidRequestBody();
          return response(
            await adapter.updateSettings({
              actorId,
              browser,
            }),
          );
        }
        return methodNotAllowed();
      }

      if (url.pathname === '/api/browser/cache') {
        if (method === 'GET') {
          return response(await adapter.getCache({ actorId }));
        }
        if (method === 'DELETE') {
          const body = bodyRecord(request);
          if (!body) return invalidRequestBody();
          const input: BrowserCacheClearInput = {
            actorId,
            scope: text(body.scope) || undefined,
            all: typeof body.all === 'boolean' ? body.all : undefined,
            pinId: text(body.pinId) || undefined,
            cacheKey: text(body.cacheKey) || undefined,
          };
          return response(await adapter.clearCache(input));
        }
        return methodNotAllowed();
      }

      if (url.pathname === '/api/browser/metafile-upload') {
        if (method !== 'POST') return methodNotAllowed();
        const body = bodyRecord(request);
        if (!body) return invalidRequest();
        return response(
          await adapter.runTrustedAction({
            actorId,
            resourceUri: text(body.resourceUri),
            kind: 'metafile-upload' as BrowserTrustedActionKind,
            payload: body,
          }),
        );
      }

      if (url.pathname === '/api/browser/actions') {
        if (method !== 'POST') return methodNotAllowed();
        const body = bodyRecord(request);
        if (!body) return invalidRequestBody();
        const resourceUri = text(body.resourceUri);
        const kind = text(body.kind) as BrowserTrustedActionKind;
        if (!resourceUri || !kind) return invalidBrowserAction();
        const payload = body.payload === undefined
          ? undefined
          : objectRecord(body.payload);
        if (body.payload !== undefined && !payload) return invalidRequestBody();
        return response(
          await adapter.runTrustedAction({
            actorId,
            resourceUri,
            kind,
            payload,
            sessionId: grantSession ?? (text(body.sessionId) || undefined),
          }),
        );
      }

      return response(browserFailure('not_found', 'Browser endpoint not found.'));
    } catch (error) {
      return endpointError(error);
    }
  };
}
