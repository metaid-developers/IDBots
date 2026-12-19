import { resolveMetaAppPinToRecord } from '@openagentinternet/agent-browser-core';
import { browserFailure, browserSuccess } from '@openagentinternet/agent-browser-host-contract';
import { createBrowserEndpointShim, type BrowserEndpointShimResponse } from '@/features/botBrowser/browserEndpointShim';
import { createIdbotsBrowserHostAdapter } from '@/features/botBrowser/idbotsBrowserHostAdapter';
import { getMobileElectron } from '../appBridge';
import { resolveLocalFileUrl } from '../../../renderer/services/localFileUrl';
import { createMobileMetaAppPreviewSession } from './mobileMetaAppPreview';
import {
  NFT_SHOP_TITLE_MATCH_RE,
  NFT_SHOP_TITLE_OWNER_STRIP_RE,
  nftShowcaseTitle,
} from './metaAppShopTitles';
import { installLegacyWebViewUrlCompatibility } from '@/features/botBrowser/legacyWebViewUrl';

export const MOBILE_PACKAGE_FILE_ENDPOINT = '/api/browser/mobile-package-file';

/**
 * Mobile-only endpoint: resolve a package-relative MetaApp file path (e.g.
 * `read.html`) to its published preview URL. Sibling HTML pages are published
 * under independent signed URLs, so the page link bridge asks the host instead
 * of letting a relative href resolve against the entry file's signed URL.
 */
export function handleMobilePackageFileRequest(
  preview: { resolvePublishedFileUrl: (pinId: string, path: string) => string | undefined },
  request: { url: string; method?: string },
): BrowserEndpointShimResponse | null {
  let parsed: URL;
  try {
    parsed = new URL(request.url, 'http://mobile.local');
  } catch {
    return null;
  }
  if (parsed.pathname !== MOBILE_PACKAGE_FILE_ENDPOINT) return null;
  if ((request.method || 'GET').toUpperCase() !== 'GET') {
    return { status: 405, body: browserFailure('method_not_allowed', 'Method not allowed.') };
  }
  const pinId = (parsed.searchParams.get('pinId') || '').trim();
  const filePath = (parsed.searchParams.get('path') || '').trim();
  const url = pinId && filePath ? preview.resolvePublishedFileUrl(pinId, filePath) : undefined;
  if (!url) {
    return {
      status: 404,
      body: browserFailure('not_found', 'Published MetaApp file was not found.'),
    };
  }
  return { status: 200, body: browserSuccess({ url }) };
}

export function createMobileBrowserHost(): {
  handle: (request: { url: string; method?: string; body?: unknown }) => Promise<BrowserEndpointShimResponse>;
  dispose: () => void;
} {
  installLegacyWebViewUrlCompatibility();
  const preview = createMobileMetaAppPreviewSession();
  const adapter = createIdbotsBrowserHostAdapter({
    features: {
      privateChat: false,
      cacheManagement: false,
      templateSettings: true,
      nftBuy: false,
      mrc721Buy: false,
    },
    listMetabots: async () => {
      const result = await getMobileElectron().metabot.list();
      return result?.list ?? [];
    },
    getHumanIdentity: async () => {
      const result = await getMobileElectron().userIdentity.get();
      const identity = result?.identity;
      if (!identity) return null;
      return {
        label: identity.name || 'Account',
        globalMetaId: identity.globalmetaid || identity.metaid,
        ...(identity.avatar ? { avatar: identity.avatar } : {}),
        signingAvailable: false,
      };
    },
    listMetaApps: async () => [],
    previewFileLocalResolve: async ({ path }) => ({
      localPreviewUrl: await resolveLocalFileUrl(path, { disposition: 'inline' }),
    }),
    resolveMetaAppPin: async (pinId) => {
      const resolved = await resolveMetaAppPinToRecord({
        pinId,
        createPreviewSession: preview.createPreviewSession,
      });
      if (!resolved.ok || !resolved.data) return resolved;
      const currentTitle = typeof resolved.data.title === 'string' ? resolved.data.title.trim() : '';
      if (NFT_SHOP_TITLE_MATCH_RE.test(currentTitle)) {
        const inferredOwner = currentTitle
          .replace(NFT_SHOP_TITLE_OWNER_STRIP_RE, '')
          .trim();
        return {
          ...resolved,
          data: {
            ...resolved.data,
            title: nftShowcaseTitle(inferredOwner),
          },
        };
      }
      return resolved;
    },
    resolveMetaAppUrl: async () => {
      throw new Error('Local desktop MetaApp packages are unavailable on mobile.');
    },
    openConversation: async () => {
      throw new Error('Private conversations are not enabled in the mobile Browser.');
    },
  });
  const endpoint = createBrowserEndpointShim(adapter);
  return {
    handle: (request) => {
      const packageFile = handleMobilePackageFileRequest(preview, request);
      if (packageFile) return Promise.resolve(packageFile);
      return endpoint(request);
    },
    dispose: preview.dispose,
  };
}
