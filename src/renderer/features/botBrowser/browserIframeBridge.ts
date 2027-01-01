import type { BrowserPageDefinition } from '@openagentinternet/agent-browser-ui/browser';
import { buildLegacyWebViewUrlCompatibilityScript } from './legacyWebViewUrl';
import { buildLocalMetabotActorId } from './botBrowserIntent.js';
import { workbenchFrameName } from './browserWorkbench';
import type { BotBrowserWorkbench } from './types';
import { embeddedBrowserTabs } from './embeddedBrowserTabs';

export const BROWSER_INIT_MARKER = "if (document.readyState === 'loading') {";

export function createBrowserBridgeToken(): string {
  const bytes = new Uint8Array(24);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function buildBrowserIframeBridgeScript(
  workbench?: BotBrowserWorkbench,
  bridgeToken?: string,
): string {
  const fixedActor = workbench ? buildLocalMetabotActorId(workbench.metabotId) : '';
  const safeBridgeToken = typeof bridgeToken === 'string' ? bridgeToken.trim() : '';
  return `
${buildLegacyWebViewUrlCompatibilityScript()}
(function installIdbotsBrowserIframeBridge() {
  var BRIDGE_SOURCE = 'idbots-browser-iframe-bridge';
  var PARENT_SOURCE = 'idbots-browser-surface';
  var bridgeToken = ${JSON.stringify(safeBridgeToken)};
  var targetOrigin = (window.location && window.location.origin && window.location.origin !== 'null')
    ? window.location.origin
    : '*';
  var workbenchActorId = ${JSON.stringify(fixedActor)};
  function postToParent(payload) {
    var message = Object.assign({ source: BRIDGE_SOURCE }, payload);
    if (bridgeToken) message.bridgeToken = bridgeToken;
    window.parent.postMessage(message, targetOrigin);
  }
  var nativeFetch = typeof globalThis.fetch === 'function'
    ? globalThis.fetch.bind(globalThis)
    : null;
  var pendingRequests = {};
  var requestSeq = 0;
  var runtimeReady = false;
  var runtimeReadyPromise = null;
  var runtimeLoadSeq = 0;
  var readyPosted = false;

  if (globalThis.__idbotsBrowserIframeBridgeInstalled) {
    return;
  }
  globalThis.__idbotsBrowserIframeBridgeInstalled = true;

  // Commerce/social bridge relay (REQ-E-01). MetaApps may ask the host to
  // open user-confirmed commerce intents ("browser.commerce.askTwinToBuy",
  // "browser.social.addFriendPrompt", "browser.commerce.openPromoPack").
  // ABC does not know these methods and would answer unsupported_method, so
  // this relay claims them FIRST: this script is injected ahead of the ABC
  // runtime, and the capture-phase listener below runs before ABC's own
  // message listeners. The relay is transport-only — it forwards the raw
  // params to the host renderer and hands the host verdict back to the app
  // frame. It NEVER writes a pin, charges points or sends a message: the
  // host renderer re-validates every field (commerceBridgeContract) and the
  // user must click the host-owned confirmation card before anything
  // happens. Every other agent-browser:request method is passed through to
  // ABC untouched.
  var COMMERCE_INTENT_METHODS = {
    'browser.commerce.askTwinToBuy': 'askTwinToBuy',
    'browser.social.addFriendPrompt': 'addFriendPrompt',
    'browser.commerce.openPromoPack': 'openPromoPack'
  };
  var commercePending = {};
  var commerceSeq = 0;

  function isDirectChildFrame(source) {
    try {
      return Boolean(source) && source !== window && source.parent === window;
    } catch (error) {
      return false;
    }
  }

  function respondCommerceError(source, requestId, code, message) {
    try {
      source.postMessage({
        type: 'agent-browser:response',
        version: 1,
        id: requestId,
        ok: false,
        error: { code: code, message: message }
      }, '*');
    } catch (error) {
      // Source frame went away mid-request: nothing left to answer.
    }
  }

  window.addEventListener('message', function (event) {
    var data = event && event.data;
    if (!data || typeof data !== 'object' || data.type !== 'agent-browser:request') return;
    var intent = COMMERCE_INTENT_METHODS[data.method];
    if (!intent) return; // Not ours: let the ABC runtime handle it.
    if (event.stopImmediatePropagation) event.stopImmediatePropagation();
    var requestId = typeof data.id === 'string' && data.id ? data.id : '';
    if (!isDirectChildFrame(event.source)) {
      if (requestId && event.source) {
        respondCommerceError(event.source, requestId, 'invalid_request', 'Commerce bridge requests must come from the app frame.');
      }
      return;
    }
    if (!requestId) return;
    if (workbenchActorId) {
      respondCommerceError(event.source, requestId, 'unsupported_method', 'This action requires Studio.');
      return;
    }
    var params = data.params && typeof data.params === 'object' && !Array.isArray(data.params) ? data.params : {};
    var relayId = 'commerce-' + Date.now().toString(36) + '-' + (++commerceSeq);
    var entry = { source: event.source, timer: 0 };
    commercePending[relayId] = entry;
    entry.timer = setTimeout(function () {
      if (!commercePending[relayId]) return;
      delete commercePending[relayId];
      respondCommerceError(entry.source, requestId, 'commerce_timeout', 'The host did not answer the commerce request in time.');
    }, 120000);
    postToParent({
      type: 'commerce-intent',
      relayId: relayId,
      requestId: requestId,
      intent: intent,
      params: params
    });
  }, true);

  window.addEventListener('message', function (event) {
    var data = event && event.data;
    if (!data || typeof data !== 'object' || data.type !== 'commerce-intent-response') return;
    if (event.source !== window.parent) return;
    if (bridgeToken && data.bridgeToken !== bridgeToken) return;
    var entry = commercePending[data.relayId];
    if (!entry) return;
    delete commercePending[data.relayId];
    clearTimeout(entry.timer);
    var frame = {
      type: 'agent-browser:response',
      version: 1,
      id: data.requestId,
      ok: Boolean(data.ok)
    };
    if (data.ok) {
      frame.result = data.result && typeof data.result === 'object' ? data.result : { opened: true };
    } else {
      frame.error = data.error && typeof data.error === 'object'
        ? { code: String(data.error.code || 'commerce_failed'), message: String(data.error.message || 'Commerce request failed.') }
        : { code: 'commerce_failed', message: 'Commerce request failed.' };
    }
    try {
      entry.source.postMessage(frame, '*');
    } catch (error) {
      // Source frame went away mid-request.
    }
  });

  // Mobile multi-page MetaApp links: sibling package pages are published under
  // independent signed URLs, so a relative <a href="read.html"> in the sandboxed
  // MetaApp frame cannot resolve on its own. The page's injected link bridge
  // asks its parent (this Browser page) for the published URL; we resolve it
  // through the host's mobile-only endpoint over the same endpoint-request pipe
  // as every other browser API call.
  window.addEventListener('message', function (event) {
    var data = event && event.data;
    if (!data || typeof data !== 'object' || data.type !== 'idbots-mobile-package-link-request') return;
    var sourceWindow = typeof globalThis.currentBrowserHtmlFrameWindow === 'function'
      ? globalThis.currentBrowserHtmlFrameWindow()
      : null;
    if (!sourceWindow || event.source !== sourceWindow) return;
    var requestId = textValue(data.requestId);
    var pinId = textValue(data.pinId);
    var targetPath = textValue(data.path);
    var source = event.source;
    if (!requestId || !pinId || !targetPath) return;
    var responded = false;
    function respond(url) {
      if (responded) return;
      responded = true;
      try {
        source.postMessage({
          type: 'idbots-mobile-package-link-response',
          requestId: requestId,
          url: typeof url === 'string' ? url : ''
        }, '*');
      } catch (error) {
        // Source frame went away mid-request.
      }
    }
    try {
      fetchBrowserEndpoint('/api/browser/mobile-package-file?pinId=' + encodeURIComponent(pinId) + '&path=' + encodeURIComponent(targetPath), { method: 'GET' })
        .then(function (response) { return response.json(); })
        .then(function (payload) {
          respond(payload && payload.ok === true && payload.data && typeof payload.data.url === 'string' ? payload.data.url : '');
        })
        .catch(function () { respond(''); });
    } catch (error) {
      respond('');
    }
  });

  // Window dragging: CSS -webkit-app-region is not honored inside this srcDoc
  // iframe, so emulate it. Blank areas of the ABC tabstrip/toolbar forward drag
  // deltas to the host, which moves the window. Interactive children (tabs,
  // buttons, address form, links) never start a drag.
  var windowDragState = null;
  function isDragInteractive(el) {
    return Boolean(el && el.closest && el.closest('button, input, a, select, textarea, [role="button"], .browser-tab, .browser-tab-close, .browser-tab-new, .browser-address-form'));
  }
  function isWindowDragSurface(el) {
    return Boolean(el && el.closest && el.closest('.browser-tabstrip, .browser-nav')) && !isDragInteractive(el);
  }
  document.addEventListener('mousedown', function (event) {
    if (event.button !== 0 || !isWindowDragSurface(event.target)) return;
    windowDragState = { x: event.screenX, y: event.screenY };
    event.preventDefault();
  }, true);
  document.addEventListener('mousemove', function (event) {
    if (!windowDragState) return;
    var dx = event.screenX - windowDragState.x;
    var dy = event.screenY - windowDragState.y;
    if (!dx && !dy) return;
    windowDragState = { x: event.screenX, y: event.screenY };
    postToParent({
      type: 'window-drag-move',
      dx: dx,
      dy: dy
    });
  }, true);
  document.addEventListener('mouseup', function () {
    windowDragState = null;
  }, true);

  function textValue(value) {
    if (value === null || value === undefined) return '';
    return String(value).trim();
  }

  function isRequest(value) {
    return typeof Request !== 'undefined' && value instanceof Request;
  }

  function requestUrl(input) {
    if (isRequest(input)) return input.url;
    if (typeof URL !== 'undefined' && input instanceof URL) return input.href;
    return String(input);
  }

  function requestMethod(input, init) {
    if (init && init.method) return String(init.method).toUpperCase();
    if (isRequest(input) && input.method) return String(input.method).toUpperCase();
    return 'GET';
  }

  function browserUrl(input) {
    try {
      return new URL(requestUrl(input), 'http://idbots.local');
    } catch (error) {
      return null;
    }
  }

  function shouldInterceptFetch(input) {
    var url = browserUrl(input);
    return Boolean(url && url.pathname.indexOf('/api/browser/') === 0);
  }

  function parseBodyText(raw) {
    var value = String(raw || '');
    if (!value.trim()) return undefined;
    try {
      return JSON.parse(value);
    } catch (error) {
      return value;
    }
  }

  async function normalizeBody(body) {
    if (body === undefined || body === null) return undefined;
    if (typeof body === 'string') return parseBodyText(body);
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
      return parseBodyText(body.toString());
    }
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      var formRecord = {};
      body.forEach(function (value, key) {
        formRecord[key] = typeof value === 'string' ? value : String(value && value.name ? value.name : '');
      });
      return formRecord;
    }
    if (typeof Blob !== 'undefined' && body instanceof Blob) {
      return parseBodyText(await body.text());
    }
    if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer && typeof TextDecoder !== 'undefined') {
      return parseBodyText(new TextDecoder().decode(body));
    }
    return body;
  }

  async function requestBody(input, init) {
    if (init && Object.prototype.hasOwnProperty.call(init, 'body')) {
      return normalizeBody(init.body);
    }
    if (!isRequest(input)) return undefined;

    var method = requestMethod(input, init);
    if (method === 'GET' || method === 'HEAD') return undefined;

    try {
      return parseBodyText(await input.clone().text());
    } catch (error) {
      return undefined;
    }
  }

  function endpointResponse(data) {
    var pending = pendingRequests[data.id];
    if (!pending) return;
    delete pendingRequests[data.id];
    clearTimeout(pending.timeout);
    if (data.error) {
      pending.reject(new Error(String(data.error)));
      return;
    }
    pending.resolve(data.response || {
      status: 500,
      body: {
        ok: false,
        state: 'failed',
        code: 'missing_endpoint_response',
        message: 'Browser endpoint response was missing.'
      }
    });
  }

  // Trusted actions and large MetaApp resolution (download, unpack and publish)
  // can take up to the bridge contract max (180s). Other endpoints keep 30s.
  var ENDPOINT_TIMEOUT_DEFAULT_MS = 30000;
  var ENDPOINT_TIMEOUT_ACTIONS_MS = 180000;

  function endpointTimeoutMs(request) {
    var url = String((request && request.url) || '');
    // Trusted actions (llm-complete / pin-write / permissions) all go here and
    // may wait on the host LLM or a user confirmation card.
    if (url.indexOf('/api/browser/actions') !== -1) return ENDPOINT_TIMEOUT_ACTIONS_MS;
    if (url.indexOf('/api/browser/resolve') !== -1) return ENDPOINT_TIMEOUT_ACTIONS_MS;
    return ENDPOINT_TIMEOUT_DEFAULT_MS;
  }

  async function fetchBrowserEndpoint(input, init) {
    var id = 'endpoint-' + (++requestSeq);
    var request = {
      url: requestUrl(input),
      method: requestMethod(input, init),
      body: await requestBody(input, init)
    };
    var waitMs = endpointTimeoutMs(request);

    var response = await new Promise(function (resolve, reject) {
      pendingRequests[id] = {
        resolve: resolve,
        reject: reject,
        timeout: setTimeout(function () {
          if (!pendingRequests[id]) return;
          delete pendingRequests[id];
          reject(new Error('Browser endpoint request timed out.'));
        }, waitMs)
      };

      postToParent({
        type: 'endpoint-request',
        id: id,
        request: request
      });
    });

    return new Response(JSON.stringify(response.body), {
      status: response.status || 200,
      headers: { 'content-type': 'application/json' }
    });
  }

  if (nativeFetch) {
    globalThis.fetch = function idbotsBrowserBridgeFetch(input, init) {
      if (shouldInterceptFetch(input)) {
        return fetchBrowserEndpoint(input, init);
      }
      return nativeFetch(input, init);
    };
  }

  function toast(message) {
    if (typeof globalThis.showToast === 'function') {
      globalThis.showToast(message);
    }
  }

  function postReady() {
    if (readyPosted) return;
    readyPosted = true;
    postToParent({
      type: 'browser-ready'
    });
  }

  function postRuntimeError(message) {
    postToParent({
      type: 'browser-runtime-error',
      message: String(message || 'Browser runtime failed.')
    });
  }

  function runtimeApisReady() {
    return typeof globalThis.navigateTo === 'function'
      && typeof globalThis.selectUsingIdentity === 'function'
      && globalThis.AgentBrowserTabs
      && typeof globalThis.AgentBrowserTabs.openTab === 'function'
      && typeof globalThis.AgentBrowserTabs.closeTab === 'function'
      && typeof globalThis.AgentBrowserTabs.switchTab === 'function'
      && typeof globalThis.AgentBrowserTabs.getTabs === 'function'
      && typeof globalThis.AgentBrowserTabs.getActiveTab === 'function';
  }

  function ensureRuntimeReady(options) {
    var forceReload = Boolean(options && options.forceReload);
    if (!forceReload && runtimeReady && runtimeApisReady()) {
      return Promise.resolve();
    }
    if (!forceReload && runtimeReadyPromise) {
      return runtimeReadyPromise;
    }
    runtimeReady = false;
    var loadSeq = ++runtimeLoadSeq;
    var loadPromise = (async function () {
      if (typeof globalThis.loadRuntime !== 'function') {
        throw new Error('Browser runtime loader is not ready.');
      }
      var runtime = await globalThis.loadRuntime();
      if (workbenchActorId && !(runtime && runtime.defaultActor && runtime.defaultActor.id === workbenchActorId
        && Array.isArray(runtime.actors) && runtime.actors.length === 1 && runtime.actors[0].id === workbenchActorId)) {
        throw new Error('The Bot is not available in this browser.');
      }
      if (typeof globalThis.navigateTo !== 'function') {
        throw new Error('Browser navigation is not ready.');
      }
      if (typeof globalThis.selectUsingIdentity !== 'function') {
        throw new Error('Browser actor selection is not ready.');
      }
      if (loadSeq === runtimeLoadSeq) {
        runtimeReady = true;
        postReady();
      }
    })();
    runtimeReadyPromise = loadPromise.catch(function (error) {
      if (loadSeq === runtimeLoadSeq) {
        runtimeReady = false;
        runtimeReadyPromise = null;
        if (workbenchActorId) readyPosted = false;
        postRuntimeError(error && error.message ? error.message : String(error));
      }
      throw error;
    });
    return runtimeReadyPromise;
  }

  async function handleOpenUri(input) {
    try {
      var uri = textValue(input && input.uri);
      var actorId = workbenchActorId || textValue(input && input.actorId);
      var newTab = Boolean(input && input.newTab);
      if (!uri) {
        throw new Error('Browser URI is required.');
      }
      await ensureRuntimeReady();
      // newTab marks user-initiated opens (chat links, deliverables, avatar bot
      // pages): openTab creates + activates a fresh tab and seeds the actor onto
      // it directly. selectUsingIdentity is only correct for the navigate-in-place
      // path — it writes the actor onto the currently active tab.
      if (newTab && typeof globalThis.AgentBrowserTabs.openTab === 'function') {
        var openLabel = textValue(input && input.label);
        if (openLabel || actorId) {
          globalThis.AgentBrowserTabs.openTab(uri, openLabel
            ? Object.assign({ label: openLabel }, actorId ? { actorId: actorId } : {})
            : actorId);
        } else {
          globalThis.AgentBrowserTabs.openTab(uri);
        }
        return;
      }
      if (actorId) {
        await globalThis.selectUsingIdentity(actorId);
      }
      await globalThis.navigateTo(uri);
    } catch (error) {
      toast(error && error.message ? error.message : String(error));
    }
  }

  async function handleOpenNewTab() {
    try {
      await ensureRuntimeReady();
      if (workbenchActorId) globalThis.AgentBrowserTabs.openTab(undefined, { actorId: workbenchActorId });
      else globalThis.AgentBrowserTabs.openTab();
    } catch (error) {
      toast(error && error.message ? error.message : String(error));
    }
  }

  function tabCommandResult(action, openedTabId) {
    var tabs = globalThis.AgentBrowserTabs.getTabs();
    var activeTab = globalThis.AgentBrowserTabs.getActiveTab();
    var result = {
      action: action,
      tabs: Array.isArray(tabs) ? tabs : [],
      activeTab: activeTab || null
    };
    if (openedTabId !== undefined) {
      result.openedTabId = openedTabId;
    }
    return result;
  }

  async function handleTabCommand(id, command) {
    try {
      await ensureRuntimeReady();
      var input = command && typeof command === 'object' ? command : {};
      var action = textValue(input.action);
      var openedTabId;
      var extra;

      if (workbenchActorId && action === 'navigate-tab' && input.tabId == null) {
        var currentTab = globalThis.AgentBrowserTabs.getActiveTab();
        if (currentTab) input.tabId = currentTab.id;
        else action = 'open-tab';
      }
      if (action === 'open-tab') {
        var openLabel = textValue(input.label);
        var openOptions = {};
        if (workbenchActorId) openOptions.actorId = workbenchActorId;
        if (openLabel) openOptions.label = openLabel;
        if (input.dedupe === false) openOptions.dedupe = false;
        openedTabId = Object.keys(openOptions).length
          ? globalThis.AgentBrowserTabs.openTab(textValue(input.uri) || undefined, openOptions)
          : globalThis.AgentBrowserTabs.openTab(textValue(input.uri) || undefined);
      } else if (action === 'navigate-tab') {
        // Resolve into a SPECIFIC tab. Background Live Stage updates restore
        // the user's previous tab synchronously; final reports pass activate
        // so the target stays active through resolve and paints its content.
        // ABC's resolveUri snapshots the originating tab synchronously.
        var navTabId = Number(input.tabId);
        var tabsNow = globalThis.AgentBrowserTabs.getTabs();
        var targetExists = false;
        for (var tabIndex = 0; tabIndex < tabsNow.length; tabIndex += 1) {
          if (tabsNow[tabIndex] && tabsNow[tabIndex].id === navTabId) { targetExists = true; break; }
        }
        if (!targetExists) {
          throw new Error('Bot Browser tab ' + navTabId + ' does not exist.');
        }
        var previousActive = globalThis.AgentBrowserTabs.getActiveTab();
        var activateTarget = input.activate === true;
        globalThis.AgentBrowserTabs.switchTab(navTabId);
        var navigation;
        try {
          navigation = globalThis.navigateTo(textValue(input.uri));
        } finally {
          if (!activateTarget && previousActive && previousActive.id !== navTabId) {
            globalThis.AgentBrowserTabs.switchTab(previousActive.id);
          }
        }
        var resolved = await navigation;
        if (workbenchActorId && !resolved && textValue(input.uri)) {
          throw new Error('The Bot could not open this page.');
        }
      } else if (action === 'close-tab') {
        globalThis.AgentBrowserTabs.closeTab(Number(input.tabId));
      } else if (action === 'switch-tab') {
        globalThis.AgentBrowserTabs.switchTab(Number(input.tabId));
      } else if (action === 'get-content' || action === 'get-tab-info') {
        if (typeof globalThis.AgentBrowserTabs.getTabContent !== 'function'
          || typeof globalThis.AgentBrowserTabs.getTabInfo !== 'function') {
          throw new Error('This Bot Browser build does not support tab content extraction.');
        }
        var tabIdArg = input.tabId === undefined || input.tabId === null ? undefined : Number(input.tabId);
        extra = action === 'get-content'
          ? { content: globalThis.AgentBrowserTabs.getTabContent(tabIdArg) }
          : { info: globalThis.AgentBrowserTabs.getTabInfo(tabIdArg) };
      } else if (action !== 'get-tabs' && action !== 'get-active-tab') {
        throw new Error('Unsupported Bot Browser tab action: ' + action);
      }

      postToParent({
        type: 'tab-command-response',
        id: id,
        success: true,
        result: Object.assign(tabCommandResult(action, openedTabId), extra || {})
      });
    } catch (error) {
      postToParent({
        type: 'tab-command-response',
        id: id,
        success: false,
        error: error && error.message ? error.message : String(error)
      });
    }
  }

  async function handleRefreshRuntime() {
    try {
      await ensureRuntimeReady({ forceReload: true });
    } catch (error) {
      toast(error && error.message ? error.message : String(error));
    }
  }

  function hasParentSegment(pathText) {
    return String(pathText || '').split(String.fromCharCode(92)).join('/').split('/').indexOf('..') !== -1;
  }

  function localPreviewPath(uri) {
    var value = textValue(uri);
    if (value.indexOf('preview-metaapp:///') === 0) {
      value = 'preview-metaapp://localhost/' + value.slice('preview-metaapp:///'.length);
    }
    if (value.indexOf('preview-metaapp://localhost/') !== 0) return '';
    if (value.indexOf('?') !== -1 || value.indexOf('#') !== -1 || value.indexOf(String.fromCharCode(92)) !== -1) return '';
    var rawPath = value.slice('preview-metaapp://localhost'.length);
    if (hasParentSegment(rawPath)) return '';
    try {
      if (hasParentSegment(decodeURIComponent(rawPath))) return '';
      var parsed = new URL(value);
      if (parsed.hostname !== 'localhost' || parsed.search || parsed.hash) return '';
      var decoded = decodeURIComponent(parsed.pathname);
      if (hasParentSegment(decoded)) return '';
      return decoded;
    } catch (error) {
      return '';
    }
  }

  function isPersistentStagePath(stagePath) {
    return stagePath.indexOf('/live-stage/') !== -1 && stagePath.slice(-'/stage.html'.length) === '/stage.html';
  }

  function isLegacyStagePath(reportPath) {
    var base = reportPath.split('/').pop() || '';
    return base.indexOf('live-stage-') === 0 && base.slice(-'.html'.length) === '.html';
  }

  function liveStageReportOpenAllowed(activeTab, turnId, reportUri) {
    var stagePath = localPreviewPath(activeTab && activeTab.uri);
    var reportPath = localPreviewPath(reportUri);
    if (!stagePath || !reportPath) return false;
    if (reportPath === stagePath || isPersistentStagePath(reportPath) || isLegacyStagePath(reportPath)) {
      return false;
    }
    if (isPersistentStagePath(stagePath)) {
      return true;
    }
    var cleanTurnId = textValue(turnId);
    if (!cleanTurnId) return false;
    var stageSuffix = '/live-stage-' + cleanTurnId + '.html';
    if (stagePath.slice(-stageSuffix.length) !== stageSuffix) return false;
    var stageDirectory = stagePath.slice(0, stagePath.lastIndexOf('/') + 1);
    return reportPath.slice(0, stageDirectory.length) === stageDirectory;
  }

  window.addEventListener('message', function (event) {
    var data = event.data || {};
    if (workbenchActorId && data.source === 'idbots-live-stage') return;
    if (data.source === 'idbots-live-stage' && data.type === 'open-report') {
      // The stage's report button asks the host to surface the projected
      // report. It must come from the current stage html frame and name a safe
      // local preview URI; openTab dedupes by URI, so it focuses the showcase
      // tab already showing the report instead of navigating the stage frame.
      var reportTab = globalThis.AgentBrowserTabs && typeof globalThis.AgentBrowserTabs.getActiveTab === 'function'
        ? globalThis.AgentBrowserTabs.getActiveTab()
        : null;
      var reportFrame = typeof globalThis.currentBrowserHtmlFrameWindow === 'function'
        ? globalThis.currentBrowserHtmlFrameWindow()
        : null;
      var reportUri = textValue(data.uri);
      if (reportFrame && event.source === reportFrame
        && liveStageReportOpenAllowed(reportTab, data.turnId, reportUri)
        && globalThis.AgentBrowserTabs && typeof globalThis.AgentBrowserTabs.openTab === 'function') {
        Promise.resolve(ensureRuntimeReady()).then(function () {
          globalThis.AgentBrowserTabs.openTab(reportUri);
        }).catch(function (error) {
          toast(error && error.message ? error.message : String(error));
        });
      }
      return;
    }
    // Live Stage interaction click relay: the stage card hands its answer to
    // the shell; the shell forwards it to the host renderer, which submits it
    // to main. Main re-validates requestId + single-use token against the
    // pending card, so a relayed entry is a hint, not an authority. Only the
    // current html frame's posts are eligible, and only well-shaped entries.
    if (data.source === 'idbots-live-stage' && data.type === 'stage-interaction') {
      var stageFrame = typeof globalThis.currentBrowserHtmlFrameWindow === 'function'
        ? globalThis.currentBrowserHtmlFrameWindow()
        : null;
      var entry = data.entry;
      var entryShapeOk = entry && typeof entry === 'object'
        && typeof entry.requestId === 'string' && entry.requestId
        && typeof entry.token === 'string' && entry.token
        && (entry.behavior === 'allow' || entry.behavior === 'deny');
      if (stageFrame && event.source === stageFrame && entryShapeOk) {
        postToParent({
          type: 'stage-interaction',
          entry: entry
        });
      }
      return;
    }
    if (event.source !== window.parent) return;
    if (!data || data.source !== PARENT_SOURCE) return;
    if (bridgeToken && data.bridgeToken !== bridgeToken) return;
    if (data.type === 'endpoint-response') {
      endpointResponse(data);
      return;
    }
    if (data.type === 'open-uri') {
      handleOpenUri(data.input);
      return;
    }
    if (data.type === 'open-new-tab') {
      handleOpenNewTab();
      return;
    }
    if (data.type === 'tab-command') {
      handleTabCommand(data.id, data.command);
      return;
    }
    if (data.type === 'refresh-runtime') {
      handleRefreshRuntime();
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      Promise.resolve().then(function () {
        return ensureRuntimeReady();
      }).catch(function (error) {
        toast(error && error.message ? error.message : String(error));
      });
    });
  } else {
    Promise.resolve().then(function () {
      return ensureRuntimeReady();
    }).catch(function (error) {
      toast(error && error.message ? error.message : String(error));
    });
  }
})();
`;
}

/**
 * The MetaApp preview iframe sandbox is decided upstream by ABC's
 * htmlFrameSandbox(url) (see @openagentinternet/agent-browser-ui), which the
 * served page concatenates at runtime. IDBots therefore must not post-process
 * the rendered HTML to re-add allow-same-origin: it would contradict the
 * upstream "same-origin frames stay opaque" design and cannot reach the
 * runtime-built attribute anyway. The token list is extended with allow-forms
 * via patches/@openagentinternet+agent-browser-ui+0.6.0.patch.
 */
export function injectBrowserIframeBridge(
  definition: BrowserPageDefinition,
  workbench?: BotBrowserWorkbench,
  bridgeToken?: string,
): BrowserPageDefinition {
  const bridgeScript = buildBrowserIframeBridgeScript(workbench, bridgeToken);
  let sourceScript = definition.script || '';
  if (workbench) {
    // ABC initializes bookmarks, history, tab order and identity grants from
    // srcDoc's shared origin. Scope every storage key before initialize runs.
    const prefix = encodeURIComponent(workbenchFrameName(workbench)).replace(/'/g, '%27');
    sourceScript = sourceScript.replace(/(\b\w+_STORAGE_KEY\s*=\s*['"])agent-browser:/g,
      (_, start) => `${start}agent-browser:${prefix}:`);
  }
  const markerIndex = sourceScript.indexOf(BROWSER_INIT_MARKER);
  const script = markerIndex === -1
    ? `${bridgeScript}\n${sourceScript}`
    : `${sourceScript.slice(0, markerIndex)}${bridgeScript}\n${sourceScript.slice(markerIndex)}`;

  // Apply IDBots chrome before first paint, only in the browser's own shell.
  const contentHtml = definition.contentHtml && embeddedBrowserTabs + definition.contentHtml;

  return {
    ...definition,
    contentHtml,
    script,
  };
}
