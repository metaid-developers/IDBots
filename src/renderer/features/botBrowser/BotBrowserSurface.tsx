import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import {
  buildBrowserPageDefinition,
  createBrowserThemeMessage,
  renderBrowserPageHtml,
} from '@openagentinternet/agent-browser-ui/browser';
import { i18nService } from '../../services/i18n';
import { themeService } from '../../services/theme';
import { createBrowserEndpointShim, type BrowserEndpointShimResponse } from './browserEndpointShim';
import { createIdbotsBrowserHostAdapter } from './idbotsBrowserHostAdapter';
import { createBrowserBridgeToken, injectBrowserIframeBridge } from './browserIframeBridge';
import {
  createBrowserElementSelectionsBridge,
  type BrowserElementSelectionsBridge,
} from './browserElementSelectionsBridge';
import { ElementSelectionsStore, elementSelectionsStore as studioSelectionsStore } from './elementSelectionsStore';
import { sameWorkbench, workbenchFrameName } from './browserWorkbench';
import { useBotBrowserCapture } from './useBotBrowserCapture';
import { CommerceIntentConfirmModal } from '../../components/commerce/CommerceIntentConfirmModal';
import { PromoAmmoPackModal } from '../../components/commerce/PromoAmmoPackModal';
import {
  COMMERCE_INTENT_WINDOW_EVENT,
  SOCIAL_FRIEND_PROMPT_WINDOW_EVENT,
  sanitizeAddFriendPrompt,
  sanitizeAskTwinToBuy,
  sanitizeOpenPromoPack,
  type AddFriendPromptParams,
  type AskTwinToBuyParams,
  type OpenPromoPackParams,
  SanitizeFailure,
} from '../../components/commerce/commerceBridgeContract';
import { resolveCommerceLang } from '../../components/commerce/commercePromoI18n';
import { resolveBrowserRuntimeActors } from './idbotsBrowserActorModel.js';
import type {
  BotBrowserConversationRequest,
  BotBrowserOpenUriInput,
  BotBrowserSurfaceHandle,
  BotBrowserTabCommand,
  BotBrowserTabCommandResult,
  BotBrowserWorkbench,
} from './types';
import type { SessionBrowserEvent } from '../../services/sessionTabBinding';

export { registerWorkbench } from './workbenchTabRouter';

export interface BotBrowserSurfaceProps {
  workbench?: BotBrowserWorkbench;
  visible: boolean;
  onOpenConversation(request: BotBrowserConversationRequest): Promise<void>;
  onError(message: string): void;
  onReady?: () => void;
  onBrowserEvent?: (message: SessionBrowserEvent) => void;
}

type BrowserIframeMessage =
  | (SessionBrowserEvent & { source?: undefined })
  | {
      source: 'idbots-browser-iframe-bridge';
      type: 'browser-ready';
    }
  | {
      source: 'idbots-browser-iframe-bridge';
      type: 'browser-runtime-error';
      message: string;
    }
  | {
      source: 'idbots-browser-iframe-bridge';
      type: 'endpoint-request';
      id: string;
      request: {
        url: string;
        method?: string;
        body?: unknown;
      };
    }
  | {
      source: 'idbots-browser-iframe-bridge';
      type: 'tab-command-response';
      id: string;
      success: boolean;
      result?: BotBrowserTabCommandResult;
      error?: string;
    }
  | {
      source: 'idbots-browser-iframe-bridge';
      type: 'window-drag-move';
      dx?: number;
      dy?: number;
    }
  | {
      source: 'idbots-browser-iframe-bridge';
      type: 'stage-interaction';
      entry: {
        requestId: string;
        token: string;
        behavior: 'allow' | 'deny';
        answers?: unknown;
        skip?: unknown;
      };
    }
  | {
      source: 'idbots-browser-iframe-bridge';
      type: 'commerce-intent';
      relayId: string;
      requestId: string;
      intent: 'askTwinToBuy' | 'addFriendPrompt' | 'openPromoPack';
      params: Record<string, unknown>;
    };

type CommerceResponseMessage = {
  type: 'commerce-intent-response';
  relayId: string;
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
};

type CommerceConfirmState =
  | { kind: 'askTwinToBuy'; relayId: string; requestId: string; params: AskTwinToBuyParams }
  | { kind: 'addFriendPrompt'; relayId: string; requestId: string; params: AddFriendPromptParams };

type CommercePromoPackState = { relayId: string; requestId: string; params: OpenPromoPackParams };

type PendingTabCommand = {
  command: BotBrowserTabCommand;
  resolve(result: BotBrowserTabCommandResult): void;
  reject(error: Error): void;
};

type PendingTabResponse = {
  resolve(result: BotBrowserTabCommandResult): void;
  reject(error: Error): void;
  timeout: number;
};

const PARENT_SOURCE = 'idbots-browser-surface';

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  return fallback;
}

function getBrowserLanguagePreference(): string {
  const maybeI18n = i18nService as { getLanguage?: () => string };
  try {
    if (typeof maybeI18n.getLanguage === 'function') {
      const language = maybeI18n.getLanguage();
      if (language) return language;
    }
  } catch (error) {
    console.warn('Failed to read i18n language for Bot Browser:', error);
  }

  if (typeof document !== 'undefined' && document.documentElement.lang) {
    return document.documentElement.lang;
  }
  if (typeof navigator !== 'undefined' && navigator.language) {
    return navigator.language;
  }
  return 'en';
}

function endpointErrorResponse(error: unknown): BrowserEndpointShimResponse {
  return {
    status: 400,
    body: {
      ok: false,
      state: 'failed',
      code: 'browser_endpoint_error',
      message: errorMessage(error, 'Browser endpoint request failed.'),
    },
  };
}

// A scope change must dispose the old iframe, pending requests and picker
// cache even if the caller reuses the same React slot.
export const BotBrowserSurface = forwardRef<BotBrowserSurfaceHandle, BotBrowserSurfaceProps>(
  function BotBrowserSurface(props, ref) {
    const key = props.workbench ? workbenchFrameName(props.workbench) : 'studio';
    return <BotBrowserInstance key={key} {...props} ref={ref} />;
  },
);

const BotBrowserInstance = forwardRef<BotBrowserSurfaceHandle, BotBrowserSurfaceProps>(
  function BotBrowserInstance(
    {
      workbench: scope,
      visible,
      onOpenConversation,
      onError,
      onReady,
      onBrowserEvent,
    },
    ref,
  ) {
    const [workbench] = useState(() => scope && { ...scope });
    const [bridgeToken] = useState(() => createBrowserBridgeToken());
    const [elementSelectionsStore] = useState(() => workbench ? new ElementSelectionsStore() : studioSelectionsStore);
    const [runtimeError, setRuntimeError] = useState<string | null>(null);
    const runtimeErrorRef = useRef<string | null>(null);
    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const srcDocRef = useRef<string | null>(null);
    const buildPromiseRef = useRef<Promise<void> | null>(null);
    const readyRef = useRef(false);
    const pendingOpenUrisRef = useRef<BotBrowserOpenUriInput[]>([]);
    const pendingRefreshRuntimeRef = useRef(false);
    const pendingTabCommandsRef = useRef<PendingTabCommand[]>([]);
    const pendingTabResponsesRef = useRef(new Map<string, PendingTabResponse>());
    const tabCommandSequenceRef = useRef(0);
    const callbacksRef = useRef({
      onOpenConversation,
      onError,
      onReady,
      onBrowserEvent,
    });
    const endpointShimRef = useRef<ReturnType<typeof createBrowserEndpointShim> | null>(null);
    const selectionsBridgeRef = useRef<BrowserElementSelectionsBridge | null>(null);
    const [srcDoc, setSrcDoc] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [commerceConfirm, setCommerceConfirm] = useState<CommerceConfirmState | null>(null);
    const [commercePromoPack, setCommercePromoPack] = useState<CommercePromoPackState | null>(null);
    /** globalMetaIds of EVERY usable local actor (not just the default): the promo-pack gate must not reject the shop owner merely because they switched the top-bar Actor. */
    const actorGlobalMetaIdsRef = useRef<string[]>([]);

    callbacksRef.current = {
      onOpenConversation,
      onError,
      onReady,
      onBrowserEvent,
    };

    // Handle screenshot capture requests from the main-process capture bridge.
    useBotBrowserCapture({ iframeRef, visible: visible && !runtimeError, workbench });

    if (!endpointShimRef.current) {
      const adapter = createIdbotsBrowserHostAdapter({
        workbench,
        listMetabots: async () => {
          const result = await window.electron.metabot.list();
          return result?.list ?? [];
        },
        getHumanIdentity: async () => {
          const result = await window.electron.botBrowser.getHumanActor();
          return result?.actor ?? null;
        },
        listMetaApps: async () => {
          const result = await window.electron.metaapps.list();
          return result?.apps ?? [];
        },
        resolveBrowserResource: (input) => window.electron.botBrowser.resolveResource(input),
        getBrowserProfile: (input) => window.electron.botBrowser.getProfile(input),
        getBrowserSettings: (input) => window.electron.botBrowser.getSettings(input),
        updateBrowserSettings: (input) => window.electron.botBrowser.updateSettings(input),
        resolveMetaAppPin: async (pinId) => {
          return window.electron.botBrowser.resolveMetaAppPin({ pinId });
        },
        installCommunityMetaApp: async (sourcePinId) => {
          return window.electron.metaapps.installCommunity({ sourcePinId });
        },
        resolveMetaAppUrl: async (app) => {
          const result = await window.electron.metaapps.resolveUrl({
            appId: app.id,
            targetPath: app.entry,
          });
          if (!result?.success || !result.url) {
            throw new Error(result?.error || 'Failed to resolve MetaApp URL.');
          }
          return result.url;
        },
        getMetaAppCache: () => window.electron.botBrowser.getMetaAppCache(),
        clearMetaAppCache: (input) => window.electron.botBrowser.clearMetaAppCache(input),
        writeMetaIdPin: (input) => window.electron.botBrowser.writeMetaIdPin(input),
        uploadMetaFile: (input) => window.electron.botBrowser.uploadMetaFile(input),
        completeLlm: (input) => window.electron.botBrowser.completeLlm(input),
        requestPermissions: (input) => window.electron.botBrowser.requestPermissions(input),
        buyNft: (input) => window.electron.botBrowser.buyNft(input),
        buyMrc721: (input) => window.electron.botBrowser.buyMrc721(input),
        sendPrivateChat: (input) => window.electron.botBrowser.sendPrivateChat(input),
        runAgentGameSession: (input) => window.electron.agentGame.session(input),
        openConversation: (request) => callbacksRef.current.onOpenConversation(request),
      });
      endpointShimRef.current = createBrowserEndpointShim(adapter);
    }

    const postToIframe = useCallback((message: Record<string, unknown>): boolean => {
      const target = iframeRef.current?.contentWindow;
      if (!target) return false;
      const targetOrigin = typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
        ? window.location.origin
        : '*';
      target.postMessage({ source: PARENT_SOURCE, bridgeToken, ...message }, targetOrigin);
      return true;
    }, [bridgeToken]);

    // The default Bot Browser actor (same resolver ABC uses), needed for the
    // promo-pack ownership gate. Refreshed on actor changes.
    useEffect(() => {
      if (workbench) return;
      let cancelled = false;
      const loadActor = async () => {
        try {
          const [metabotsResult, humanResult] = await Promise.all([
            window.electron.metabot.list().catch(() => null),
            window.electron.botBrowser.getHumanActor().catch(() => null),
          ]);
          if (cancelled) return;
          const { actors } = resolveBrowserRuntimeActors(metabotsResult?.list ?? [], humanResult?.actor ?? null);
          actorGlobalMetaIdsRef.current = actors
            .map((actor: { globalMetaId?: string }) => (actor.globalMetaId ?? '').trim().toLowerCase())
            .filter(Boolean);
        } catch {
          if (!cancelled) actorGlobalMetaIdsRef.current = [];
        }
      };
      void loadActor();
      const unsubscribe = window.electron.botBrowser.onActorsChanged(() => {
        void loadActor();
      });
      return () => {
        cancelled = true;
        unsubscribe();
      };
    }, [workbench]);

    const respondCommerce = useCallback((
      relayId: string,
      requestId: string,
      ok: boolean,
      result?: unknown,
      error?: { code: string; message: string },
    ): void => {
      const message: CommerceResponseMessage = { type: 'commerce-intent-response', relayId, requestId, ok };
      if (ok) message.result = result ?? { opened: true };
      else message.error = error ?? { code: 'commerce_failed', message: 'Commerce request failed.' };
      postToIframe(message as unknown as Record<string, unknown>);
    }, [postToIframe]);

    // Commerce/social intents relayed by the iframe bridge (REQ-E-01). Every
    // intent is re-validated here before any UI opens; the relay script is
    // transport-only and this is the authoritative gate. Nothing in this path
    // writes a pin, charges points or sends a message — confirm cards only
    // dispatch the commerce window events (WS-D mounts downstream flows).
    const handleCommerceIntent = useCallback((data: Extract<BrowserIframeMessage, { type: 'commerce-intent' }>): void => {
      const fail = (code: string, message: string): void => {
        respondCommerce(data.relayId, data.requestId, false, undefined, { code, message });
      };
      if (data.intent === 'askTwinToBuy') {
        const sanitized = sanitizeAskTwinToBuy(data.params);
        if (sanitized instanceof SanitizeFailure) {
          return fail(sanitized.error.code, sanitized.error.message);
        }
        setCommerceConfirm({
          kind: 'askTwinToBuy',
          relayId: data.relayId,
          requestId: data.requestId,
          params: sanitized,
        });
        return; // response follows the user's decision on the confirm card
      }
      if (data.intent === 'addFriendPrompt') {
        const sanitized = sanitizeAddFriendPrompt(data.params);
        if (sanitized instanceof SanitizeFailure) {
          return fail(sanitized.error.code, sanitized.error.message);
        }
        setCommerceConfirm({
          kind: 'addFriendPrompt',
          relayId: data.relayId,
          requestId: data.requestId,
          params: sanitized,
        });
        return;
      }
      const sanitized = sanitizeOpenPromoPack(data.params);
      if (sanitized instanceof SanitizeFailure) {
        return fail(sanitized.error.code, sanitized.error.message);
      }
      // Owner gate: ANY usable local actor identity matching the shop owner
      // passes (switching the top-bar Actor must not lock the owner out of
      // their own promo pack); a non-owner local actor is still forbidden.
      const isOwner = actorGlobalMetaIdsRef.current.includes(sanitized.shopOwnerGlobalMetaId);
      if (!isOwner) {
        return fail('forbidden', 'Only the shop owner may open the promo pack.');
      }
      setCommercePromoPack({ relayId: data.relayId, requestId: data.requestId, params: sanitized });
      respondCommerce(data.relayId, data.requestId, true, { opened: true });
    }, [respondCommerce]);

    const postThemeToIframe = useCallback((): boolean => {
      const target = iframeRef.current?.contentWindow;
      if (!target) return false;
      target.postMessage(createBrowserThemeMessage(themeService.getEffectiveTheme()), '*');
      return true;
    }, []);

    const postTabCommand = useCallback((pending: PendingTabCommand): boolean => {
      const id = `tab-command-${++tabCommandSequenceRef.current}`;
      const timeout = window.setTimeout(() => {
        const response = pendingTabResponsesRef.current.get(id);
        if (!response) return;
        pendingTabResponsesRef.current.delete(id);
        response.reject(new Error('Bot Browser tab command timed out.'));
      }, 10_000);
      pendingTabResponsesRef.current.set(id, {
        resolve: pending.resolve,
        reject: pending.reject,
        timeout,
      });
      if (postToIframe({ type: 'tab-command', id, command: pending.command })) {
        return true;
      }
      window.clearTimeout(timeout);
      pendingTabResponsesRef.current.delete(id);
      return false;
    }, [postToIframe]);

    const postOpenUri = useCallback((input: BotBrowserOpenUriInput): boolean => {
      return postToIframe({
        type: 'open-uri',
        input,
      });
    }, [postToIframe]);

    const flushPendingOpenUris = useCallback(() => {
      if (!readyRef.current) return;
      const pending = pendingOpenUrisRef.current.splice(0);
      for (let index = 0; index < pending.length; index += 1) {
        const input = pending[index];
        if (!postOpenUri(input)) {
          readyRef.current = false;
          pendingOpenUrisRef.current.unshift(...pending.slice(index));
          break;
        }
      }
    }, [postOpenUri]);

    const flushPendingTabCommands = useCallback(() => {
      if (!readyRef.current) return;
      const pending = pendingTabCommandsRef.current.splice(0);
      for (let index = 0; index < pending.length; index += 1) {
        if (!postTabCommand(pending[index])) {
          readyRef.current = false;
          pendingTabCommandsRef.current.unshift(...pending.slice(index));
          break;
        }
      }
    }, [postTabCommand]);

    const flushPendingRefreshRuntime = useCallback(() => {
      if (!readyRef.current) return;
      if (!pendingRefreshRuntimeRef.current) return;
      if (postToIframe({ type: 'refresh-runtime' })) {
        pendingRefreshRuntimeRef.current = false;
      } else {
        readyRef.current = false;
      }
    }, [postToIframe]);

    const ensureSrcDoc = useCallback((): Promise<void> => {
      if (srcDocRef.current) return Promise.resolve();
      if (buildPromiseRef.current) return buildPromiseRef.current;

      setLoading(true);
      const buildPromise = (async () => {
        try {
          const definition = injectBrowserIframeBridge(
            buildBrowserPageDefinition(),
            workbench,
            bridgeToken,
          );
          // Do NOT post-process the rendered HTML to widen the MetaApp iframe
          // sandbox: the iframe (and its sandbox attribute) is built at runtime
          // by the ABC browser client from htmlFrameSandbox(url), so a string
          // rewrite here cannot reach it. The allow-forms token is added at the
          // source via patches/@openagentinternet+agent-browser-ui+0.6.0.patch.
          const html = await renderBrowserPageHtml(
            definition,
            getBrowserLanguagePreference(),
            { theme: themeService.getEffectiveTheme() },
          );
          readyRef.current = false;
          srcDocRef.current = html;
          setSrcDoc(html);
        } catch (error) {
          const message = errorMessage(error, 'Failed to build Bot Browser surface.');
          callbacksRef.current.onError(message);
          throw error;
        } finally {
          setLoading(false);
          buildPromiseRef.current = null;
        }
      })();

      buildPromiseRef.current = buildPromise;
      return buildPromise;
    }, [bridgeToken, workbench]);

    useEffect(() => {
      if (!visible) return;
      void ensureSrcDoc().catch(() => {});
    }, [ensureSrcDoc, visible]);

    // Human identity lifecycle (create/import/replace/logout): refresh the
    // Browser runtime so stale Actor/grant state never outlives the identity
    // it was issued for.
    useEffect(() => {
      return window.electron.botBrowser.onActorsChanged(() => {
        if (!srcDocRef.current) return;
        if (readyRef.current || runtimeErrorRef.current) {
          postToIframe({ type: 'refresh-runtime' });
        } else {
          pendingRefreshRuntimeRef.current = true;
        }
      });
    }, [postToIframe]);

    useEffect(() => {
      return themeService.subscribe(() => {
        if (readyRef.current) {
          postThemeToIframe();
        }
      });
    }, [postThemeToIframe]);

    // ABC element-picker bridge (v0.10.0): request/response envelopes plus
    // element-selections-changed pushes. Created in an effect — NOT during
    // render — because dispose() is terminal and StrictMode's dev
    // mount/cleanup/mount pass would otherwise leave the render-created
    // singleton disposed forever (every refetch silently swallowed). Cleanup
    // nulls the ref so the next mount builds a fresh bridge. Declared before
    // the message-listener effect so each mount has a bridge to dispatch to.
    useEffect(() => {
      if (!selectionsBridgeRef.current) {
        selectionsBridgeRef.current = createBrowserElementSelectionsBridge({
          postToFrame: (payload) => {
            const target = iframeRef.current?.contentWindow;
            if (!target) return false;
            target.postMessage(payload, '*');
            return true;
          },
          onSnapshot: (snapshot) => elementSelectionsStore.recordSnapshot(snapshot),
        });
      }
      return () => {
        selectionsBridgeRef.current?.dispose();
        selectionsBridgeRef.current = null;
      };
    }, []);

    // Studio shares a picker store with its Co-Work panel. Each BotWorks
    // instance owns its fetcher and snapshots, even for identical tab ids.
    // The read itself never switches panes or steals focus — it is a plain
    // postMessage into the already-mounted Browser frame.
    useEffect(() => {
      return elementSelectionsStore.registerFetcher((tabId) => {
        if (!readyRef.current) return Promise.resolve(null);
        const bridge = selectionsBridgeRef.current;
        return bridge ? bridge.getElementSelections(tabId) : Promise.resolve(null);
      });
    }, []);

    const rejectTabCommands = useCallback((message: string) => {
      for (const pending of pendingTabResponsesRef.current.values()) {
        window.clearTimeout(pending.timeout);
        pending.reject(new Error(message));
      }
      pendingTabResponsesRef.current.clear();
      for (const pending of pendingTabCommandsRef.current.splice(0)) pending.reject(new Error(message));
    }, []);

    useEffect(() => {
      const expectedEventOrigin = typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'null';
      const handleMessage = (event: MessageEvent) => {
        if (event.source !== iframeRef.current?.contentWindow) return;
        if (event.origin && event.origin !== expectedEventOrigin) return;
        const data = event.data as (BrowserIframeMessage & { bridgeToken?: unknown }) | null;
        if (!data) return;
        // ABC element-picker traffic (element-selections-changed pushes and
        // the correlated :response envelopes) carries no idbots bridge source
        // tag — it is consumed here before the source-tagged branches below.
        if (selectionsBridgeRef.current?.handleMessage(data)) return;
        if (data.type === 'agent-browser:event') {
          callbacksRef.current.onBrowserEvent?.(data);
          return;
        }
        if (data.source !== 'idbots-browser-iframe-bridge') return;
        if (data.bridgeToken !== bridgeToken) return;
        if (data.type === 'browser-runtime-error' && workbench) {
          const message = data.message || 'The Bot is unavailable.';
          readyRef.current = false;
          runtimeErrorRef.current = message;
          setRuntimeError(message);
          pendingOpenUrisRef.current.length = 0;
          rejectTabCommands(message);
          callbacksRef.current.onError(message);
          return;
        }
        if (data.type === 'browser-ready') {
          runtimeErrorRef.current = null;
          setRuntimeError(null);
          readyRef.current = true;
          postThemeToIframe();
          callbacksRef.current.onReady?.();
          flushPendingOpenUris();
          flushPendingTabCommands();
          flushPendingRefreshRuntime();
          return;
        }

        if (data.type === 'tab-command-response') {
          const pending = pendingTabResponsesRef.current.get(data.id);
          if (!pending) return;
          window.clearTimeout(pending.timeout);
          pendingTabResponsesRef.current.delete(data.id);
          if (!data.success || !data.result) {
            pending.reject(new Error(data.error || 'Bot Browser tab command failed.'));
            return;
          }
          pending.resolve(data.result);
          return;
        }

        // Blank-area tabstrip/toolbar drags forwarded from the iframe bridge:
        // move the host window (CSS -webkit-app-region does not reach srcDoc iframes).
        if (data.type === 'window-drag-move') {
          const dx = Math.round(Number((data as { dx?: unknown }).dx) || 0);
          const dy = Math.round(Number((data as { dy?: unknown }).dy) || 0);
          if (dx || dy) {
            window.electron.window.moveBy(dx, dy);
          }
          return;
        }

        // Live Stage interaction click, relayed by the shell bridge. The
        // renderer is a pass-through: main re-validates requestId + the
        // single-use token against the pending card before resolving
        // anything (2026-11-12: the poll fallback proved fragile, this is
        // the primary delivery path).
        if (data.type === 'stage-interaction') {
          if (workbench) return;
          void window.electron.cowork.submitStageInteractionAnswer(data.entry);
          return;
        }

        if (data.type === 'commerce-intent') {
          if (workbench) return;
          handleCommerceIntent(data);
          return;
        }

        if (data.type === 'endpoint-request') {
          const shim = endpointShimRef.current;
          if (!shim) return;
          void (async () => {
            const response = await shim(data.request).catch(endpointErrorResponse);
            postToIframe({
              type: 'endpoint-response',
              id: data.id,
              response,
            });
          })();
        }
      };

      window.addEventListener('message', handleMessage);
      return () => window.removeEventListener('message', handleMessage);
    }, [
      bridgeToken,
      flushPendingOpenUris,
      flushPendingRefreshRuntime,
      flushPendingTabCommands,
      handleCommerceIntent,
      postThemeToIframe,
      postToIframe,
      rejectTabCommands,
      workbench,
    ]);

    useEffect(() => () => rejectTabCommands('Bot Browser surface was closed.'), [rejectTabCommands]);

    const controlTabs = useCallback((command: BotBrowserTabCommand): Promise<BotBrowserTabCommandResult> => {
      return new Promise((resolve, reject) => {
        if ((command.workbench !== undefined && !sameWorkbench(command.workbench, workbench))
          || (workbench && (command.role === 'stage' || (command.sessionId && command.sessionId !== workbench.sessionId)))) {
          reject(new Error('This command belongs to another browser.'));
          return;
        }
        if (runtimeErrorRef.current) {
          reject(new Error(runtimeErrorRef.current));
          return;
        }
        const pending = { command, resolve, reject };
        if (readyRef.current && postTabCommand(pending)) {
          return;
        }
        readyRef.current = false;
        pendingTabCommandsRef.current.push(pending);
        void ensureSrcDoc().catch((error) => {
          const index = pendingTabCommandsRef.current.indexOf(pending);
          if (index !== -1) {
            pendingTabCommandsRef.current.splice(index, 1);
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      });
    }, [ensureSrcDoc, postTabCommand, workbench]);

    const getElementSelections = useCallback(async (tabId?: number | string) => {
      if (runtimeErrorRef.current) return null;
      if (!readyRef.current) {
        await ensureSrcDoc().catch(() => {});
      }
      try {
        return await selectionsBridgeRef.current?.getElementSelections(tabId) ?? null;
      } catch {
        // Marks are best-effort context: any transport failure (timeout,
        // closed frame) reads as "no marks", mirroring getTabInfo's null.
        return null;
      }
    }, [ensureSrcDoc]);

    const clearElementSelections = useCallback(async (tabId?: number | string) => {
      if (runtimeErrorRef.current) return null;
      if (!readyRef.current) {
        await ensureSrcDoc().catch(() => {});
      }
      return selectionsBridgeRef.current?.clearElementSelections(tabId) ?? null;
    }, [ensureSrcDoc]);

    useImperativeHandle(ref, () => ({
      async openUri(input: BotBrowserOpenUriInput): Promise<void> {
        if (runtimeErrorRef.current) throw new Error(runtimeErrorRef.current);
        if (!readyRef.current) {
          pendingOpenUrisRef.current.push(input);
          await ensureSrcDoc().catch(() => {});
          return;
        }
        if (postOpenUri(input)) return;
        readyRef.current = false;
        pendingOpenUrisRef.current.push(input);
        await ensureSrcDoc().catch(() => {});
      },
      async openNewTab(): Promise<void> {
        await controlTabs({ action: 'open-tab' });
      },
      async controlTabs(command: BotBrowserTabCommand): Promise<BotBrowserTabCommandResult> {
        return controlTabs(command);
      },
      async refreshRuntime(): Promise<void> {
        if (!readyRef.current) {
          if (runtimeErrorRef.current) {
            postToIframe({ type: 'refresh-runtime' });
            return;
          }
          pendingRefreshRuntimeRef.current = true;
          await ensureSrcDoc().catch(() => {});
          return;
        }
        if (postToIframe({ type: 'refresh-runtime' })) return;
        readyRef.current = false;
        pendingRefreshRuntimeRef.current = true;
        await ensureSrcDoc().catch(() => {});
      },
      getElementSelections,
      clearElementSelections,
    }), [clearElementSelections, controlTabs, ensureSrcDoc, getElementSelections, postOpenUri, postToIframe]);

    const showLoading = loading || !srcDoc;
    const commerceLang = resolveCommerceLang(getBrowserLanguagePreference());

    const handleCommerceConfirm = (state: CommerceConfirmState): void => {
      const eventName = state.kind === 'addFriendPrompt'
        ? SOCIAL_FRIEND_PROMPT_WINDOW_EVENT
        : COMMERCE_INTENT_WINDOW_EVENT;
      window.dispatchEvent(new CustomEvent(eventName, {
        detail: { intent: state.kind, source: 'bot-browser', params: state.params },
      }));
      respondCommerce(state.relayId, state.requestId, true, { opened: true });
      setCommerceConfirm(null);
    };

    return (
      <div
        className="h-full w-full"
        data-bot-browser-surface
        style={{ display: visible ? 'block' : 'none' }}
      >
        {srcDoc ? (
          <iframe
            ref={iframeRef}
            name={workbench && workbenchFrameName(workbench)}
            title="Bot Browser"
            srcDoc={srcDoc}
            className="h-full w-full"
            style={{ border: 0, display: runtimeError ? 'none' : 'block' }}
          />
        ) : null}
        {runtimeError && <div className="p-4 text-sm" role="alert">{runtimeError}</div>}
        {showLoading ? (
          <div className="flex h-full w-full items-center justify-center dark:text-claude-darkText text-claude-text">
            {i18nService.t('loading')}
          </div>
        ) : null}
        {visible && commerceConfirm && (
          <CommerceIntentConfirmModal
            kind={commerceConfirm.kind}
            params={commerceConfirm.params}
            lang={commerceLang}
            onConfirm={() => handleCommerceConfirm(commerceConfirm)}
            onCancel={() => {
              respondCommerce(commerceConfirm.relayId, commerceConfirm.requestId, false, undefined, {
                code: 'user_cancelled',
                message: 'Commerce intent was cancelled.',
              });
              setCommerceConfirm(null);
            }}
          />
        )}
        {visible && commercePromoPack && (
          <PromoAmmoPackModal
            params={commercePromoPack.params}
            lang={commerceLang}
            onClose={() => setCommercePromoPack(null)}
          />
        )}
      </div>
    );
  },
);

BotBrowserSurface.displayName = 'BotBrowserSurface';
