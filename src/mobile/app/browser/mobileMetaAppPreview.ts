import {
  buildMetafileAcceleratedContentUrl,
  preparePreviewHtml,
  type MetaAppPreviewSessionFactory,
} from '@openagentinternet/agent-browser-core';
import { publishMobilePreviewFile } from './mobilePreviewPublisher';
import { injectLegacyWebViewUrlCompatibilityHtml } from '@/features/botBrowser/legacyWebViewUrl';

const METAFILE_CONTENT_BASE = 'https://file.metaid.io/metafile-indexer/api/v1/files/content';
const METAFILE_ACCELERATE_CONTENT_BASE = 'https://file.metaid.io/metafile-indexer/api/v1/files/accelerate/content';
const MAX_PACKAGE_BYTES = 30 * 1024 * 1024;
const MAX_PACKAGE_FILES = 512;
// The MetaApp preview runs in a sandboxed iframe without allow-same-origin
// (opaque origin), so its subresource fetch()/img requests carry no session
// cookie and the cookie-gated /files route answers 401. Inline package assets
// as data: URLs instead of publishing them to /files so the preview stays
// self-contained inside that frame. Text assets (JSON data snapshots, code)
// get a larger budget than binary ones (images …).
const MAX_DATA_URL_BYTES = 8 * 1024 * 1024;
const MAX_BINARY_DATA_URL_BYTES = 2 * 1024 * 1024;
// Cumulative ceiling on inlined data: URLs per preview package so base64/URL
// expansion + the injected resource map never blow the 25 MB upload limit.
const MAX_TOTAL_INLINE_BYTES = 10 * 1024 * 1024;
const DATA_URL_EXTENSIONS = new Set(['css', 'js', 'json', 'markdown', 'md', 'mjs', 'txt', 'xml']);

function encodeDataUrlComponent(text: string): string {
  // encodeURIComponent leaves ', (, ), !, and * unescaped, which breaks
  // single-quoted HTML attributes (src='...') and CSS url(...).
  return encodeURIComponent(text).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeBase64(data: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < data.length; i += chunk) {
    binary += String.fromCharCode(...data.subarray(i, i + chunk));
  }
  return btoa(binary);
}

// Image-heavy packages (e.g. a 20 MB figure book) would blow the 25 MB upload
// cap once base64-inlined into the entry HTML (base64 adds a third, and the
// resource map repeats the same value). Large raster images are therefore
// downscaled and re-encoded to WebP in the browser before inlining: a 1.1 MB
// PNG figure lands at ~50 KB, so the whole package stays a single, modest
// self-contained HTML document.
const INLINE_IMAGE_SHRINK_THRESHOLD_BYTES = 256 * 1024;
const INLINE_IMAGE_MAX_EDGE = 1600;
const INLINE_IMAGE_WEBP_QUALITY = 0.82;

async function shrinkImageForInline(data: Uint8Array, mime: string): Promise<{ bytes: Uint8Array; mime: string }> {
  if (!mime.startsWith('image/') || mime === 'image/svg+xml' || mime === 'image/gif') return { bytes: data, mime };
  if (data.byteLength <= INLINE_IMAGE_SHRINK_THRESHOLD_BYTES) return { bytes: data, mime };
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined') return { bytes: data, mime };
  try {
    const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    const bitmap = await createImageBitmap(new Blob([buffer], { type: mime }));
    try {
      const scale = Math.min(1, INLINE_IMAGE_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (!ctx) return { bytes: data, mime };
      ctx.drawImage(bitmap, 0, 0, width, height);
      const blob = await canvas.convertToBlob({ type: 'image/webp', quality: INLINE_IMAGE_WEBP_QUALITY });
      if (!blob || blob.type !== 'image/webp') return { bytes: data, mime };
      const shrunk = new Uint8Array(await blob.arrayBuffer());
      if (shrunk.byteLength === 0 || shrunk.byteLength >= data.byteLength) return { bytes: data, mime };
      return { bytes: shrunk, mime: 'image/webp' };
    } finally {
      bitmap.close?.();
    }
  } catch {
    return { bytes: data, mime };
  }
}

const MIME_BY_EXTENSION: Record<string, string> = {
  css: 'text/css',
  gif: 'image/gif',
  htm: 'text/html',
  html: 'text/html',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  js: 'text/javascript',
  json: 'application/json',
  markdown: 'text/markdown',
  md: 'text/markdown',
  mjs: 'text/javascript',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  png: 'image/png',
  svg: 'image/svg+xml',
  ts: 'text/plain',
  txt: 'text/plain',
  wasm: 'application/wasm',
  wav: 'audio/wav',
  webm: 'video/webm',
  webmanifest: 'application/manifest+json',
  webp: 'image/webp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  xml: 'application/xml',
};

type PublishPreview = (file: { name: string; data: Uint8Array; mime: string }) => Promise<string>;

function extensionOf(path: string): string {
  return path.split('.').pop()?.toLowerCase() ?? '';
}

function normalizePackagePath(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!normalized || normalized.split('/').some((part) => !part || part === '.' || part === '..')) return '';
  return normalized;
}

function resolvePackageReference(reference: string, fromPath: string): string {
  const value = reference.trim();
  if (!value || value.startsWith('#') || value.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(value)) return '';
  try {
    const url = new URL(value, `https://metaapp.local/${fromPath}`);
    return normalizePackagePath(decodeURIComponent(url.pathname));
  } catch {
    return '';
  }
}

function rewriteCssResources(css: string, fromPath: string, objectUrls: ReadonlyMap<string, string>): string {
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/giu, (match, quote: string, reference: string) => {
    const resolved = resolvePackageReference(reference, fromPath);
    const replacement = resolved ? objectUrls.get(resolved) : '';
    if (!replacement) return match;
    const effectiveQuote = quote || '"';
    const safeReplacement = replacement
      .replace(/"/g, '%22')
      .replace(/'/g, '%27')
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29');
    return `url(${effectiveQuote}${safeReplacement}${effectiveQuote})`;
  });
}

function rewriteSrcset(srcset: string, fromPath: string, objectUrls: ReadonlyMap<string, string>): string {
  return srcset.split(',').map((candidate) => {
    const trimmed = candidate.trim();
    const [reference, ...descriptors] = trimmed.split(/\s+/u);
    const resolved = resolvePackageReference(reference ?? '', fromPath);
    const replacement = resolved ? objectUrls.get(resolved) : '';
    return replacement ? [replacement, ...descriptors].join(' ') : trimmed;
  }).join(', ');
}

function mobileMetaAppLogicalUrl(path: string): string {
  return `https://metaapp.local/${path.split('/').map((part) => encodeURIComponent(part)).join('/')}`;
}

export function rewriteMobileMetaAppHtml(
  html: string,
  fromPath: string,
  objectUrls: ReadonlyMap<string, string>,
): string {
  const rewritten = html.replace(/(^|\s)(src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)')/giu, (match, prefix: string, attribute: string, doubleQuoted: string, singleQuoted: string) => {
    const quote = doubleQuoted !== undefined ? '"' : "'";
    const value = doubleQuoted ?? singleQuoted ?? '';
    const resolved = resolvePackageReference(value, fromPath);
    const replacement = resolved ? objectUrls.get(resolved) : '';
    return replacement ? `${prefix}${attribute}=${quote}${replacement}${quote}` : match;
  });
  return rewritten.replace(/(^|\s)(srcset)\s*=\s*(?:"([^"]*)"|'([^']*)')/giu, (_match, prefix: string, attribute: string, doubleQuoted: string, singleQuoted: string) => {
    const quote = doubleQuoted !== undefined ? '"' : "'";
    const value = doubleQuoted ?? singleQuoted ?? '';
    return `${prefix}${attribute}=${quote}${rewriteSrcset(value, fromPath, objectUrls)}${quote}`;
  });
}

export function rewriteMobileMetaAppMarkdown(
  markdown: string,
  fromPath: string,
  objectUrls: ReadonlyMap<string, string>,
): string {
  return rewriteMobileMetaAppHtml(markdown, fromPath, objectUrls).replace(
    /(!\[[^\]]*\]\(\s*)([^)\s]+)([^)]*\))/gu,
    (match, prefix: string, reference: string, suffix: string) => {
      const resolved = resolvePackageReference(reference, fromPath);
      const replacement = resolved ? objectUrls.get(resolved) : '';
      return replacement ? `${prefix}${replacement}${suffix}` : match;
    },
  );
}

export function rewriteMobileMetaAppJavaScript(
  source: string,
  fromPath: string,
  objectUrls: ReadonlyMap<string, string>,
  documentPath = 'index.html',
): string {
  const replaceModuleReference = (match: string, prefix: string, reference: string, suffix: string): string => {
    const resolved = resolvePackageReference(reference, fromPath);
    return resolved && objectUrls.has(resolved)
      ? `${prefix}${mobileMetaAppLogicalUrl(resolved)}${suffix}`
      : match;
  };
  let resolverName = '__idbotsMobileMetaAppResolveUrl';
  while (source.includes(resolverName)) resolverName += '_';
  let usesResolver = false;
  const replaceDynamicReference = (
    basePath: string,
    prefix: string,
    expression: string,
    suffix: string,
    logical: boolean,
  ): string => {
    usesResolver = true;
    return `${prefix}${resolverName}(${expression}, ${JSON.stringify(basePath)}, ${logical})${suffix}`;
  };
  const rewritten = source
    .replace(/(\bfrom\s+['"])([^'"]+)(['"])/giu, replaceModuleReference)
    .replace(/(\bimport\s*\(\s*['"])([^'"]+)(['"])/giu, replaceModuleReference)
    .replace(/(\bimport\s+['"])([^'"]+)(['"])/giu, replaceModuleReference)
    .replace(/(\bnew\s+URL\s*\(\s*)(['"])([^'"]+)\2(\s*,\s*import\.meta\.url\s*\))/giu, (_match, prefix: string, _quote: string, reference: string, suffix: string) => (
      replaceDynamicReference(fromPath, prefix, JSON.stringify(reference), suffix, false)
    ))
    .replace(/(\bfetch\s*\(\s*)(['"])([^'"]+)\2/giu, (_match, prefix: string, _quote: string, reference: string) => (
      replaceDynamicReference(documentPath, prefix, JSON.stringify(reference), '', false)
    ))
    .replace(/(\brequire\s*\(\s*)(['"])([^'"]+)\2(\s*\))/giu, (_match, prefix: string, _quote: string, reference: string, suffix: string) => (
      replaceDynamicReference(fromPath, prefix, JSON.stringify(reference), suffix, false)
    ))
    .replace(/(\bfetch\s*\(\s*)(`(?:\\[\s\S]|[^`\\])*`)(\s*\))/giu, (_match, prefix: string, template: string, suffix: string) => (
      replaceDynamicReference(documentPath, prefix, template, suffix, false)
    ))
    .replace(/(\bimport\s*\(\s*)(`(?:\\[\s\S]|[^`\\])*`)(\s*\))/giu, (_match, prefix: string, template: string, suffix: string) => (
      replaceDynamicReference(fromPath, prefix, template, suffix, true)
    ))
    .replace(/(\brequire\s*\(\s*)(`(?:\\[\s\S]|[^`\\])*`)(\s*\))/giu, (_match, prefix: string, template: string, suffix: string) => (
      replaceDynamicReference(fromPath, prefix, template, suffix, false)
    ));
  if (!usesResolver) return rewritten;
  const resolver = `const ${resolverName} = (() => {
  const resources = globalThis.__idbotsMobileMetaAppResourcesV1;
  return (reference, fromPath, logical) => {
    try {
      const value = String(reference).trim();
      if (!resources || !value || value.startsWith('#') || value.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(value)) return reference;
      const url = new URL(value, 'https://metaapp.local/' + fromPath);
      const path = decodeURIComponent(url.pathname).replace(/^\\/+/, '');
      if (!path || path.split('/').some((part) => !part || part === '.' || part === '..') || !resources.has(path)) return reference;
      return logical
        ? 'https://metaapp.local/' + path.split('/').map(encodeURIComponent).join('/')
        : resources.get(path);
    } catch {
      return reference;
    }
  };
})();
`;
  return `${resolver}${rewritten}`;
}

function inlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/&/g, '\\u0026')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}


type MobileMetaAppImportMap = {
  imports?: Record<string, string>;
  scopes?: Record<string, Record<string, string>>;
};

function resolveImportMapTarget(target: string, fromPath: string, objectUrls: ReadonlyMap<string, string>): string {
  const value = target.trim();
  if (!value || value.startsWith('#') || value.startsWith('//') || /^[a-z][a-z0-9+.-]*:/iu.test(value)) return target;
  const resolved = resolvePackageReference(value, fromPath);
  return (resolved && objectUrls.get(resolved)) || mobileMetaAppLogicalUrl(resolved || value.replace(/^\.\//, ''));
}

function mergeImportMapPayload(
  target: { imports: Record<string, string>; scopes: Record<string, Record<string, string>> },
  payload: MobileMetaAppImportMap,
  fromPath: string,
  objectUrls: ReadonlyMap<string, string>,
): void {
  for (const [specifier, rawTarget] of Object.entries(payload.imports ?? {})) {
    if (typeof rawTarget === 'string') target.imports[specifier] = resolveImportMapTarget(rawTarget, fromPath, objectUrls);
  }
  for (const [scope, imports] of Object.entries(payload.scopes ?? {})) {
    if (!imports || typeof imports !== 'object') continue;
    const scopeTarget = resolveImportMapTarget(scope, fromPath, objectUrls);
    const mergedScope = { ...(target.scopes[scopeTarget] ?? {}) };
    for (const [specifier, rawTarget] of Object.entries(imports)) {
      if (typeof rawTarget === 'string') mergedScope[specifier] = resolveImportMapTarget(rawTarget, fromPath, objectUrls);
    }
    target.scopes[scopeTarget] = mergedScope;
  }
}

/**
 * Chromium 114 accepts one import map but rejects a document with several.
 * Mobile previews therefore merge every app-authored map into the single map
 * that carries our logical package-URL entries, and remove the originals.
 */
export function extractMobileMetaAppImportMaps(
  html: string,
  fromPath: string,
  objectUrls: ReadonlyMap<string, string>,
): { html: string; importMap: { imports: Record<string, string>; scopes: Record<string, Record<string, string>> } } {
  const importMap = { imports: {}, scopes: {} } as {
    imports: Record<string, string>;
    scopes: Record<string, Record<string, string>>;
  };
  const withoutMaps = html.replace(/<script\b(?=[^>]*\btype\s*=\s*["']?importmap["']?)[^>]*>([\s\S]*?)<\/script>/giu, (_match, body: string) => {
    try {
      const parsed = JSON.parse(body) as MobileMetaAppImportMap;
      mergeImportMapPayload(importMap, parsed, fromPath, objectUrls);
    } catch {
      // Invalid app maps are dropped with the tag; keeping one would poison
      // the document on engines enforcing the single-map rule.
    }
    return '';
  });
  return { html: withoutMaps, importMap };
}

export interface MobileMetaAppPageLinkContext {
  pinId: string;
  /** Package-relative path of the document this script is injected into. */
  pagePath: string;
  /** Every package-relative path published for this MetaApp preview. */
  packagePaths: readonly string[];
}

/**
 * Click-time bridge for links between files of a multi-page MetaApp package.
 *
 * Every package file gets its own signed preview URL, so a relative
 * <a href="read.html"> inside the sandboxed preview frame would resolve
 * against the entry file's signed URL and 404. The resource map is injected
 * into all pages after publishing, so the link resolver asks the host (via the
 * Browser iframe bridge) for the published URL of the package path instead.
 */
export function buildMobileMetaAppPageLinksScript(context: MobileMetaAppPageLinkContext): string {
  const config = inlineJson({
    pinId: context.pinId,
    pagePath: context.pagePath,
    packagePaths: [...context.packagePaths],
  });
  return `<script>(function () {
  if (globalThis.__idbotsMobileMetaAppPageLinksV1) return;
  globalThis.__idbotsMobileMetaAppPageLinksV1 = true;
  var config = ${config};
  var files = new Set(config.packagePaths || []);
  function resolvePackageLink(raw) {
    var value = String(raw || '').trim();
    if (!value || value.charAt(0) === '#' || value.charAt(0) === '/' || value.slice(0, 2) === '//' || /^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
    try {
      var hashIndex = value.indexOf('#');
      var hash = hashIndex === -1 ? '' : value.slice(hashIndex);
      var beforeHash = hashIndex === -1 ? value : value.slice(0, hashIndex);
      var queryIndex = beforeHash.indexOf('?');
      var pathPart = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
      var query = queryIndex === -1 ? '' : beforeHash.slice(queryIndex);
      var target = new URL(decodeURIComponent(pathPart), 'https://metaapp.local/' + config.pagePath);
      var path = decodeURIComponent(target.pathname).replace(/^\\/+/, '');
      if (!path || path.split('/').some(function (part) { return !part || part === '.' || part === '..'; })) return null;
      if (!files.has(path)) return null;
      return { path: path, suffix: query + hash };
    } catch (error) {
      return null;
    }
  }
  document.addEventListener('click', function (event) {
    if (event.defaultPrevented) return;
    var link = event.target && event.target.closest ? event.target.closest('a[href]') : null;
    if (!link) return;
    var hit = resolvePackageLink(link.getAttribute('href'));
    if (!hit) return;
    event.preventDefault();
    if (event.stopImmediatePropagation) event.stopImmediatePropagation();
    if (event.stopPropagation) event.stopPropagation();
    var requestId = 'page-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    var timer = setTimeout(function () { window.removeEventListener('message', onMessage); }, 8000);
    function onMessage(messageEvent) {
      var data = messageEvent && messageEvent.data;
      if (!data || data.type !== 'idbots-mobile-package-link-response' || data.requestId !== requestId) return;
      window.removeEventListener('message', onMessage);
      clearTimeout(timer);
      if (typeof data.url === 'string' && data.url) window.location.href = data.url + hit.suffix;
    }
    window.addEventListener('message', onMessage);
    window.parent.postMessage({
      type: 'idbots-mobile-package-link-request',
      requestId: requestId,
      pinId: config.pinId,
      path: hit.path
    }, '*');
  }, true);
})();</script>`;
}

export function buildMobileMetaAppResourceScripts(
  objectUrls: ReadonlyMap<string, string>,
  appImportMap?: { imports: Record<string, string>; scopes: Record<string, Record<string, string>> },
  pageLinks?: MobileMetaAppPageLinkContext,
): string {
  const imports: Record<string, string> = { ...(appImportMap?.imports ?? {}) };
  for (const [path, url] of objectUrls) {
    if (['js', 'mjs'].includes(extensionOf(path))) imports[mobileMetaAppLogicalUrl(path)] = url;
  }
  const importMap: Record<string, unknown> = { imports };
  if (appImportMap && Object.keys(appImportMap.scopes).length > 0) importMap.scopes = appImportMap.scopes;
  return `<script>globalThis.__idbotsMobileMetaAppResourcesV1 = new Map(${inlineJson([...objectUrls])});</script>`
    + `<script type="importmap">${inlineJson(importMap)}</script>`
    + (pageLinks && pageLinks.packagePaths.length > 1 ? buildMobileMetaAppPageLinksScript(pageLinks) : '');
}

function prepareHtml(html: string, resourceScripts = ''): string {
  let body = injectLegacyWebViewUrlCompatibilityHtml(html);
  if (resourceScripts) {
    body = /<head(?:\s[^>]*)?>/iu.test(body)
      ? body.replace(/<head(?:\s[^>]*)?>/iu, (head) => `${head}${resourceScripts}`)
      : `${resourceScripts}${body}`;
  }
  return String(preparePreviewHtml({
    body: body as unknown as Buffer,
    contentType: 'text/html',
    metafileContentBaseUrl: METAFILE_CONTENT_BASE,
  }));
}

async function localizeExternalScripts(args: {
  html: string;
  pinId: string;
  fetchImpl: typeof fetch;
  publishEntry: (path: string, data: Uint8Array) => Promise<string>;
}): Promise<string> {
  const scriptSrcRe = /(<script\b[^>]*\bsrc\s*=\s*)(["'])(https?:\/\/[^"']+)\2/giu;
  const urls = [...new Set([...args.html.matchAll(scriptSrcRe)]
    .map((match) => match[3])
    .filter((url) => !url.startsWith('https://metaapp.local/')))];
  const replacements = await Promise.all(urls.map(async (url, index) => {
    try {
      const response = await args.fetchImpl(url, { credentials: 'omit', signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`MetaApp dependency download failed with HTTP ${response.status}.`);
      const declaredLength = Number(response.headers.get('content-length') ?? 0);
      if (Number.isFinite(declaredLength) && declaredLength > 5 * 1024 * 1024) {
        throw new Error('MetaApp dependency exceeds the 5 MB preview limit.');
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > 5 * 1024 * 1024) throw new Error('MetaApp dependency exceeds the 5 MB preview limit.');
      return {
        url,
        previewUrl: await args.publishEntry(`external-${index}.js`, bytes),
      };
    } catch {
      return { url, previewUrl: url };
    }
  }));
  const replacementByUrl = new Map(replacements.map((item) => [item.url, item.previewUrl]));
  // Scope replacement strictly to `<script ... src=...>` attributes so prose,
  // JSON literals, comments, and `<a href=...>` links mentioning the same URL
  // are never corrupted. Preserve author-declared loading attributes.
  return args.html.replace(scriptSrcRe, (match, prefix: string, quote: string, url: string) => {
    const previewUrl = replacementByUrl.get(url);
    if (!previewUrl || previewUrl === url) return match;
    return `${prefix}${quote}${previewUrl}${quote}`;
  });
}

function contentUrls(reference: string): string[] {
  if (/^https?:\/\//i.test(reference)) return [reference];
  if (!/^metafile:\/\//i.test(reference)) throw new Error('MetaApp content must use http(s) or metafile://.');
  const pinId = reference.slice('metafile://'.length).split(/[?#]/, 1)[0]?.replace(/\.[a-z0-9]+$/i, '') ?? '';
  if (!pinId || pinId.includes('/') || pinId.includes('\\')) throw new Error('MetaApp content reference is invalid.');
  return [
    buildMetafileAcceleratedContentUrl(METAFILE_CONTENT_BASE, pinId),
    buildMetafileAcceleratedContentUrl(METAFILE_ACCELERATE_CONTENT_BASE, pinId),
  ];
}

async function fetchPackage(url: string, fetchImpl: typeof fetch): Promise<{ bytes: ArrayBuffer; contentType: string }> {
  const response = await fetchImpl(url, { credentials: 'omit' });
  if (!response.ok) throw new Error(`MetaApp package download failed with HTTP ${response.status}.`);
  const declaredLength = Number(response.headers.get('content-length') ?? 0);
  if (declaredLength > MAX_PACKAGE_BYTES) throw new Error('MetaApp package exceeds the 30 MB mobile preview limit.');
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > MAX_PACKAGE_BYTES) throw new Error('MetaApp package exceeds the 30 MB mobile preview limit.');
  return {
    bytes,
    contentType: response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '',
  };
}

async function forEachWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const item = items[nextIndex++];
      await worker(item);
    }
  }));
}

export function createMobileMetaAppPreviewSession(
  fetchImpl: typeof fetch = globalThis.fetch,
  publish: PublishPreview = publishMobilePreviewFile,
): {
  createPreviewSession: MetaAppPreviewSessionFactory;
  /** Published preview URL for a package-relative file of a resolved pin, when known. */
  resolvePublishedFileUrl: (pinId: string, path: string) => string | undefined;
  dispose: () => void;
} {
  const previewPromises = new Map<string, Promise<string>>();
  const publishedFilesByPin = new Map<string, Map<string, string>>();

  const buildPreview = async (input: Parameters<MetaAppPreviewSessionFactory>[0]): Promise<string> => {
    let packageResult: Awaited<ReturnType<typeof fetchPackage>> | null = null;
    let lastError: unknown = null;
    for (const url of contentUrls(input.contentReference)) {
      try {
        packageResult = await fetchPackage(url, fetchImpl);
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!packageResult) throw lastError instanceof Error ? lastError : new Error('MetaApp package download failed.');
    const bytes = packageResult.bytes;
    const isZip = input.contentType.includes('zip')
      || packageResult.contentType.includes('zip')
      || (new Uint8Array(bytes, 0, 4).join(',') === '80,75,3,4');
    let totalInlinedUrlChars = 0;
    const tryBudgetInline = (dataUrl: string): string | null => {
      if (totalInlinedUrlChars + dataUrl.length > MAX_TOTAL_INLINE_BYTES) return null;
      totalInlinedUrlChars += dataUrl.length;
      return dataUrl;
    };
    const publishEntry = async (path: string, data: Uint8Array): Promise<string> => {
      const extension = extensionOf(path);
      const mime = MIME_BY_EXTENSION[extension] ?? 'application/octet-stream';
      if (DATA_URL_EXTENSIONS.has(extension) && data.byteLength <= MAX_DATA_URL_BYTES) {
        const text = new TextDecoder().decode(data);
        const budgeted = tryBudgetInline(`data:${mime};charset=utf-8,${encodeDataUrlComponent(text)}`);
        if (budgeted) return budgeted;
      }
      // Binary assets (images …) and the HTML entry. The entry stays on /files
      // because the frame navigates to it (navigation is same-site and carries
      // the cookie); other binary assets are inlined so the opaque-origin frame
      // can load them without a cookie-gated request.
      if (extension !== 'html' && extension !== 'htm') {
        if (data.byteLength <= MAX_BINARY_DATA_URL_BYTES) {
          const shrunk = await shrinkImageForInline(data, mime);
          const budgeted = tryBudgetInline(`data:${shrunk.mime};base64,${encodeBase64(shrunk.bytes)}`);
          if (budgeted) return budgeted;
        }
        if (mime.startsWith('image/')) {
          // Over-budget raster images (including a >2 MB one) may still fit
          // once re-encoded; only publish when they stay too large.
          const shrunk = await shrinkImageForInline(data, mime);
          if (shrunk.bytes.byteLength <= MAX_BINARY_DATA_URL_BYTES) {
            const budgeted = tryBudgetInline(`data:${shrunk.mime};base64,${encodeBase64(shrunk.bytes)}`);
            if (budgeted) return budgeted;
          }
        }
      }
      return publish({
        name: `metaapp-${input.pinId.slice(0, 12)}-${path.replace(/[^a-z0-9._-]/gi, '-')}`,
        data,
        mime,
      });
    };

    if (!isZip) {
      const emptyResources = new Map<string, string>();
      const importMaps = extractMobileMetaAppImportMaps(new TextDecoder().decode(bytes), 'index.html', emptyResources);
      const html = prepareHtml(await localizeExternalScripts({
        html: importMaps.html,
        pinId: input.pinId,
        fetchImpl,
        publishEntry,
      }), buildMobileMetaAppResourceScripts(emptyResources, importMaps.importMap));
      return publishEntry('index.html', new TextEncoder().encode(html));
    }

    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(bytes);
    const entries = Object.values(zip.files).filter((entry) => !entry.dir);
    if (entries.length > MAX_PACKAGE_FILES) throw new Error('MetaApp package has too many files for mobile preview.');
    const normalizedEntries = entries.map((entry) => ({ entry, path: normalizePackagePath(entry.name) }));
    if (normalizedEntries.some((item) => !item.path)) throw new Error('MetaApp package contains an unsafe file path.');
    const entryPath = normalizePackagePath(input.indexFile);
    if (!normalizedEntries.some((item) => item.path === entryPath)) throw new Error('MetaApp entry file is missing from the package.');

    const entryDir = entryPath.includes('/') ? entryPath.slice(0, entryPath.lastIndexOf('/') + 1) : '';
    const shopConfigEntry = normalizedEntries.find((item) => item.path === `${entryDir}shop-config.json`);
    let shopOverlayByPath: ReadonlyMap<string, string> | null = null;
    if (shopConfigEntry) {
      try {
        const parsedCfg = JSON.parse(await shopConfigEntry.entry.async('string')) as Record<string, unknown>;
        const ownerGlobalMetaId = typeof parsedCfg?.ownerGlobalMetaId === 'string' ? parsedCfg.ownerGlobalMetaId.trim() : '';
        if (/^idq1[a-z0-9]{30,64}$/iu.test(ownerGlobalMetaId)) {
          const { PERSONAL_GOODS_SHOP_OVERLAY_FILES } = await import('./personalGoodsShopOverlayAssets');
          const map = new Map<string, string>();
          for (const [assetName, assetSource] of Object.entries(PERSONAL_GOODS_SHOP_OVERLAY_FILES)) {
            map.set(`${entryDir}${assetName}`, assetSource);
          }
          shopOverlayByPath = map;
        }
      } catch {
        shopOverlayByPath = null;
      }
    }

    const urlByPath = new Map<string, string>();
    const packagePaths = normalizedEntries.map((item) => item.path);
    let uncompressedBytes = 0;
    await forEachWithConcurrency(normalizedEntries, 4, async (item) => {
      const path = item.path;
      const extension = extensionOf(path);
      if (['html', 'htm', 'css', 'js', 'mjs', 'md', 'markdown'].includes(extension)) return;
      const content = await item.entry.async('uint8array');
      uncompressedBytes += content.byteLength;
      if (uncompressedBytes > MAX_PACKAGE_BYTES * 2) throw new Error('MetaApp package expands beyond the mobile preview limit.');
      urlByPath.set(path, await publishEntry(path, content));
    });
    await forEachWithConcurrency(normalizedEntries, 4, async (item) => {
      const path = item.path;
      if (!['js', 'mjs'].includes(extensionOf(path))) return;
      const overlaidText = shopOverlayByPath?.get(path);
      const content = overlaidText !== undefined
        ? new TextEncoder().encode(overlaidText)
        : await item.entry.async('uint8array');
      uncompressedBytes += content.byteLength;
      if (uncompressedBytes > MAX_PACKAGE_BYTES * 2) throw new Error('MetaApp package expands beyond the mobile preview limit.');
      urlByPath.set(path, '');
    });
    for (const extension of ['js', 'mjs', 'css', 'md', 'markdown', 'html', 'htm'] as const) {
      await forEachWithConcurrency(normalizedEntries, 4, async (item) => {
        const path = item.path;
        if (extensionOf(path) !== extension) return;
        const text = shopOverlayByPath?.get(path) ?? await item.entry.async('string');
        if (!['js', 'mjs'].includes(extension)) uncompressedBytes += new TextEncoder().encode(text).byteLength;
        if (uncompressedBytes > MAX_PACKAGE_BYTES * 2) throw new Error('MetaApp package expands beyond the mobile preview limit.');
        let rewritten: string;
        if (extension === 'html' || extension === 'htm') {
          const rewrittenHtml = rewriteMobileMetaAppHtml(text, path, urlByPath);
          const importMaps = extractMobileMetaAppImportMaps(rewrittenHtml, path, urlByPath);
          rewritten = prepareHtml(await localizeExternalScripts({
            html: importMaps.html,
            pinId: input.pinId,
            fetchImpl,
            publishEntry,
          }), buildMobileMetaAppResourceScripts(urlByPath, importMaps.importMap, {
            pinId: input.pinId,
            pagePath: path,
            packagePaths,
          }));
        } else if (extension === 'js' || extension === 'mjs') {
          rewritten = rewriteMobileMetaAppJavaScript(text, path, urlByPath, entryPath);
        } else if (extension === 'css') {
          rewritten = rewriteCssResources(text, path, urlByPath);
        } else {
          rewritten = rewriteMobileMetaAppMarkdown(text, entryPath, urlByPath);
        }
        urlByPath.set(path, await publishEntry(path, new TextEncoder().encode(rewritten)));
      });
    }
    const localPreviewUrl = urlByPath.get(entryPath);
    if (!localPreviewUrl) throw new Error('MetaApp preview entry could not be created.');
    publishedFilesByPin.set(input.pinId, new Map(urlByPath));
    return localPreviewUrl;
  };

  const createPreviewSession: MetaAppPreviewSessionFactory = (input) => {
    const key = `${input.pinId}:${input.contentReference}:${input.indexFile}`;
    const existing = previewPromises.get(key);
    if (existing) return existing.then((localPreviewUrl) => ({ localPreviewUrl }));
    const promise = buildPreview(input);
    previewPromises.set(key, promise);
    promise.catch(() => previewPromises.delete(key));
    return promise.then((localPreviewUrl) => ({ localPreviewUrl }));
  };

  return {
    createPreviewSession,
    resolvePublishedFileUrl: (pinId: string, path: string): string | undefined => {
      return publishedFilesByPin.get(pinId)?.get(path);
    },
    dispose: () => {
      previewPromises.clear();
      publishedFilesByPin.clear();
    },
  };
}
