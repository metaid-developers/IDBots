import { useCallback, useEffect, useRef, useState } from 'react';
import {
  buildBrowserPageDefinition,
  createBrowserThemeMessage,
  renderBrowserPageHtml,
} from '@openagentinternet/agent-browser-ui/browser';
import { createBrowserBridgeToken, injectBrowserIframeBridge } from '@/features/botBrowser/browserIframeBridge';
import type { BotBrowserOpenUriInput } from '@/features/botBrowser/types';
import { mobileI18n, t } from '../../i18n';
import { extractTurnFailureReason } from '../chatProjection';
import { useNativeBackHandler } from '../hooks/useNativeBackHandler';
import { applyMobileBrowserBack, type MobileBrowserShellWindow } from './mobileBrowserBack';
import { createMobileBrowserHost } from './mobileBrowserHost';
import { createMobileBrowserRequestQueue } from './mobileBrowserRequestQueue';

export interface MobileBrowserRequest extends BotBrowserOpenUriInput {
  nonce: number;
}

type BrowserMessage = {
  source?: string;
  bridgeToken?: unknown;
  type?: string;
  id?: string;
  message?: string;
  request?: { url: string; method?: string; body?: unknown };
};

function isDarkTheme(): boolean {
  return document.documentElement.classList.contains('dark');
}

export function MobileBrowserErrorBanner(props: {
  error: string;
  errorReason: string | null;
  onRetry: () => void;
}): JSX.Element {
  return (
    <div className="mobile-browser-error" role="alert" data-testid="mobile-browser-error">
      <div>{props.error}</div>
      {props.errorReason ? <div className="mobile-browser-error-reason" data-testid="mobile-browser-error-reason">{props.errorReason}</div> : null}
      <div className="mobile-browser-error-actions">
        <button
          type="button"
          className="mobile-browser-error-retry"
          data-testid="mobile-browser-retry"
          onClick={props.onRetry}
        >
          {t('mobile.common.retry')}
        </button>
      </div>
    </div>
  );
}

export default function MobileBrowserScreen(props: {
  visible: boolean;
  request?: MobileBrowserRequest | null;
}): JSX.Element {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const bridgeTokenRef = useRef<string>(createBrowserBridgeToken());
  const hostRef = useRef<ReturnType<typeof createMobileBrowserHost> | null>(null);
  const srcDocRef = useRef<string | null>(null);
  const buildPromiseRef = useRef<Promise<void> | null>(null);
  const buildEpochRef = useRef(0);
  const readyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const requestQueueRef = useRef(createMobileBrowserRequestQueue<MobileBrowserRequest>());
  const [srcDoc, setSrcDoc] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [errorReason, setErrorReason] = useState<string | null>(null);

  const postToIframe = useCallback((message: object): boolean => {
    const target = iframeRef.current?.contentWindow;
    if (!target) return false;
    const targetOrigin = typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : '*';
    target.postMessage(
      { source: 'idbots-browser-surface', bridgeToken: bridgeTokenRef.current, ...message },
      targetOrigin,
    );
    return true;
  }, []);

  const postTheme = useCallback(() => {
    postToIframe(createBrowserThemeMessage(isDarkTheme() ? 'dark' : 'light'));
  }, [postToIframe]);

  const clearReadyTimeout = useCallback(() => {
    if (readyTimeoutRef.current) {
      clearTimeout(readyTimeoutRef.current);
      readyTimeoutRef.current = null;
    }
  }, []);

  const armReadyTimeout = useCallback(() => {
    clearReadyTimeout();
    readyTimeoutRef.current = setTimeout(() => {
      if (!requestQueueRef.current.isReady() && mountedRef.current) {
        setError(t('mobile.browser.failed'));
        setErrorReason(extractTurnFailureReason('Browser runtime did not signal readiness within 8 seconds.', null));
      }
    }, 8000);
  }, [clearReadyTimeout]);

  const postRequest = useCallback((request: MobileBrowserRequest): boolean => {
    if (!requestQueueRef.current.isReady()) return false;
    return postToIframe({
      type: 'open-uri',
      input: {
        uri: request.uri,
        actorId: request.actorId,
        label: request.label,
        newTab: request.newTab ?? true,
      },
    });
  }, [postToIframe]);

  const flushRequests = useCallback(() => {
    requestQueueRef.current.flush(postRequest);
  }, [postRequest]);

  const ensureSrcDoc = useCallback((): Promise<void> => {
    if (srcDocRef.current) return Promise.resolve();
    if (buildPromiseRef.current) return buildPromiseRef.current;
    const epoch = ++buildEpochRef.current;
    setError('');
    setErrorReason(null);
    const buildPromise = (async () => {
      try {
        const html = await renderBrowserPageHtml(
          injectBrowserIframeBridge(buildBrowserPageDefinition(), undefined, bridgeTokenRef.current),
          mobileI18n.getLanguage(),
          { theme: isDarkTheme() ? 'dark' : 'light' },
        );
        if (!mountedRef.current || epoch !== buildEpochRef.current) return;
        requestQueueRef.current.setReady(false);
        setReady(false);
        srcDocRef.current = html;
        setSrcDoc(html);
        armReadyTimeout();
      } catch (caught) {
        if (mountedRef.current && epoch === buildEpochRef.current) {
          setError(t('mobile.browser.failed'));
          setErrorReason(extractTurnFailureReason(caught instanceof Error ? caught.message : String(caught), null));
        }
        throw caught;
      } finally {
        if (epoch === buildEpochRef.current) {
          buildPromiseRef.current = null;
        }
      }
    })();
    buildPromiseRef.current = buildPromise;
    return buildPromise;
  }, [armReadyTimeout]);

  const retrySurface = useCallback(() => {
    clearReadyTimeout();
    bridgeTokenRef.current = createBrowserBridgeToken();
    buildEpochRef.current += 1;
    buildPromiseRef.current = null;
    srcDocRef.current = null;
    requestQueueRef.current.setReady(false);
    setReady(false);
    setSrcDoc(null);
    setError('');
    setErrorReason(null);
    setRetryNonce((value) => value + 1);
    void ensureSrcDoc().catch(() => undefined);
  }, [clearReadyTimeout, ensureSrcDoc]);

  useEffect(() => {
    mountedRef.current = true;
    const host = createMobileBrowserHost();
    hostRef.current = host;
    return () => {
      mountedRef.current = false;
      clearReadyTimeout();
      host.dispose();
      hostRef.current = null;
    };
  }, [clearReadyTimeout]);

  useEffect(() => {
    if (!props.visible) return;
    void ensureSrcDoc().catch(() => undefined);
  }, [ensureSrcDoc, props.visible]);

  useEffect(() => {
    const request = props.request;
    if (!request) return;
    const outcome = requestQueueRef.current.submit(request, postRequest);
    if (!outcome.duplicate && !outcome.dispatched) {
      void ensureSrcDoc().catch(() => undefined);
    }
  }, [ensureSrcDoc, postRequest, props.request]);

  useEffect(() => {
    const expectedEventOrigin = typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'null';
    const handleMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      if (event.origin && event.origin !== expectedEventOrigin) return;
      const data = event.data as BrowserMessage | null;
      if (!data || data.source !== 'idbots-browser-iframe-bridge') return;
      if (data.bridgeToken !== bridgeTokenRef.current) return;
      if (data.type === 'browser-ready') {
        requestQueueRef.current.setReady(true);
        clearReadyTimeout();
        setReady(true);
        setError('');
        setErrorReason(null);
        postTheme();
        flushRequests();
        return;
      }
      if (data.type === 'browser-runtime-error') {
        if (!requestQueueRef.current.isReady()) {
          setError(t('mobile.browser.failed'));
          setErrorReason(extractTurnFailureReason(data.message, null));
        }
        return;
      }
      if (data.type !== 'endpoint-request' || !data.id || !data.request) return;
      const host = hostRef.current;
      if (!host) return;
      void host.handle(data.request).then((response) => {
        postToIframe({ type: 'endpoint-response', id: data.id, response });
      }).catch((caught) => {
        postToIframe({
          type: 'endpoint-response',
          id: data.id,
          response: {
            status: 400,
            body: {
              ok: false,
              state: 'failed',
              code: 'browser_endpoint_error',
              message: caught instanceof Error ? caught.message : t('mobile.browser.failed'),
            },
          },
        });
      });
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [clearReadyTimeout, flushRequests, postTheme, postToIframe]);

  // Android system Back pops the Browser's own surface stack first (overlays,
  // tab history, then the start page); only at the start page does it fall
  // through to the app root handler that switches to Chat.
  useNativeBackHandler(() => {
    if (!requestQueueRef.current.isReady()) return false;
    const shell = iframeRef.current?.contentWindow as unknown as MobileBrowserShellWindow | null;
    if (!shell) return false;
    return applyMobileBrowserBack(shell);
  }, props.visible && ready, 10);

  useEffect(() => {
    const observer = new MutationObserver(() => {
      if (requestQueueRef.current.isReady()) postTheme();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      if (requestQueueRef.current.isReady()) postTheme();
    };
    media.addEventListener('change', onChange);
    return () => {
      observer.disconnect();
      media.removeEventListener('change', onChange);
    };
  }, [postTheme]);

  return (
    <section
      className="mobile-browser-surface"
      style={{ display: props.visible ? 'block' : 'none' }}
      data-testid="mobile-browser-surface"
      data-ready={ready ? 'true' : 'false'}
      aria-label={t('mobile.tabs.browser')}
    >
      {srcDoc ? (
        <iframe
          key={retryNonce}
          ref={iframeRef}
          title="IDBots Browser"
          srcDoc={srcDoc}
          className="mobile-browser-frame"
          data-testid="mobile-browser-frame"
        />
      ) : (
        <div className="mobile-browser-loading">
          <span className="mobile-browser-loading-mark" aria-hidden />
          <p>{t('mobile.common.loading')}</p>
        </div>
      )}
      {error ? (
        <MobileBrowserErrorBanner error={error} errorReason={errorReason} onRetry={retrySurface} />
      ) : null}
    </section>
  );
}
