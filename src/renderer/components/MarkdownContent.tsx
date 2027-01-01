import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
// @ts-ignore
import remarkGfm from 'remark-gfm';
import type { PrismCodeHighlighterProps } from './markdownPrismHighlighter';
import { CheckIcon, ClipboardDocumentIcon } from '@heroicons/react/24/outline';
import { i18nService } from '../services/i18n';
import type { ChatExperienceMode } from '../config';
import LocalFileLink from './ui/LocalFileLink';
import MobileFileLink from './ui/MobileFileLink';
import InlineHtmlReportBlock from './cowork/InlineHtmlReportBlock';
import { useWorkbenchLink } from '../features/botBrowser/WorkbenchLinkContext';
import InlineMetaAppBlock from './cowork/InlineMetaAppBlock';
import { parseMetaAppEmbedUri } from './cowork/inlineMetaAppBridge';
import { dispatchViewSession, parseIdbotsSessionUri } from '../utils/sessionDeepLink';
import { buildLocalFileUrl, isMobileBridgeRuntime } from '../services/localFileUrl';
import { isTwemojiAssetUrl } from './chat/twemoji';
import remarkTwemoji from './chat/remarkTwemoji';
import NftCard, { NftCardGroup } from './chat/NftCard';
import NftCollectionCard from './chat/NftCollectionCard';
import {
  groupAdjacentNftCardFences,
  isNftCardFenceLanguage,
  isNftCardGroupFenceLanguage,
  isNftCollectionCardFenceLanguage,
  parseNftCardFence,
  parseNftCardGroupFence,
  parseNftCollectionCardFence,
} from './chat/nftCardSyntax';
import NftListingCard from './chat/NftListingCard';
import NftFillCard from './chat/NftFillCard';
import NftMyListingsCard from './chat/NftMyListingsCard';
import NftPortfolioCard from './chat/NftPortfolioCard';
import NftSwapCard from './chat/NftSwapCard';
import NftActionCard from './chat/NftActionCard';
import NftNegotiateCard from './chat/NftNegotiateCard';
import {
  isNftActionCardFenceLanguage,
  isNftFillCardFenceLanguage,
  isNftListingCardFenceLanguage,
  isNftMyListingsCardFenceLanguage,
  isNftNegotiateCardFenceLanguage,
  isNftPortfolioCardFenceLanguage,
  isNftSwapCardFenceLanguage,
  parseNftActionCardFence,
  parseNftFillCardFence,
  parseNftListingCardFence,
  parseNftMyListingsCardFence,
  parseNftNegotiateCardFence,
  parseNftPortfolioCardFence,
  parseNftSwapCardFence,
} from './chat/nftSuiteSyntax';
import PaymentCard from './chat/PaymentCard';
import { isPayCardFenceLanguage, parsePayCardFence } from './chat/paymentCardSyntax';
import EscrowCard from './chat/EscrowCard';
import { isEscrowCardFenceLanguage, parseEscrowCardFence } from './chat/escrowCardSyntax';
import FtQuoteCard from './chat/FtQuoteCard';
import FtOrderCard from './chat/FtOrderCard';
import FtOrderBookCard from './chat/FtOrderBookCard';
import FtFillCard from './chat/FtFillCard';
import FtMyOrdersCard from './chat/FtMyOrdersCard';
import FtPortfolioCard from './chat/FtPortfolioCard';
import FtBridgeCard from './chat/FtBridgeCard';
import AssetBridgeCard from './chat/AssetBridgeCard';
import AssetBridgeNoticeCard from './chat/AssetBridgeNoticeCard';
import AssetBridgeAssetsCard from './chat/AssetBridgeAssetsCard';
import AssetBridgeHistoryCard from './chat/AssetBridgeHistoryCard';
import OrderbookPairsCard from './chat/OrderbookPairsCard';
import OrderbookDepthCard from './chat/OrderbookDepthCard';
import OrderbookQuoteCard from './chat/OrderbookQuoteCard';
import OrderbookMyOrdersCard from './chat/OrderbookMyOrdersCard';
import OrderbookReceiptCard from './chat/OrderbookReceiptCard';
import MarketTriggerCard from './chat/MarketTriggerCard';
import MarketTriggersCard from './chat/MarketTriggersCard';
import { renderNftMarketCard } from './chat/nftMarketCardDispatch';
import FtActionCard from './chat/FtActionCard';
import Mrc20MarketListCard from './chat/Mrc20MarketListCard';
import FtTradesCard from './chat/FtTradesCard';
import {
  isFtActionCardFenceLanguage,
  isFtBridgeCardFenceLanguage,
  isFtFillCardFenceLanguage,
  isFtMyOrdersCardFenceLanguage,
  isFtOrderBookCardFenceLanguage,
  isFtOrderCardFenceLanguage,
  isFtPortfolioCardFenceLanguage,
  isFtQuoteCardFenceLanguage,
  isFtTradesCardFenceLanguage,
  isMrc20MarketListCardFenceLanguage,
  parseFtActionCardFence,
  parseFtBridgeCardFence,
  parseFtFillCardFence,
  parseFtMyOrdersCardFence,
  parseFtOrderBookCardFence,
  parseFtOrderCardFence,
  parseFtPortfolioCardFence,
  parseFtQuoteCardFence,
  parseFtTradesCardFence,
  parseMrc20MarketListCardFence,
} from './chat/ftCardSyntax';
import {
  isAssetBridgeAssetsCardFenceLanguage,
  isAssetBridgeCardFenceLanguage,
  isAssetBridgeHistoryCardFenceLanguage,
  isAssetBridgeNoticeFenceLanguage,
  parseAssetBridgeAssetsCardFence,
  parseAssetBridgeCardFence,
  parseAssetBridgeHistoryCardFence,
  parseAssetBridgeNoticeFence,
} from './chat/assetBridgeCardSyntax';
import {
  isOrderbookDepthCardFenceLanguage,
  isOrderbookMyOrdersCardFenceLanguage,
  isOrderbookPairsCardFenceLanguage,
  isOrderbookQuoteCardFenceLanguage,
  isOrderbookReceiptCardFenceLanguage,
  parseOrderbookDepthCardFence,
  parseOrderbookMyOrdersCardFence,
  parseOrderbookPairsCardFence,
  parseOrderbookQuoteCardFence,
  parseOrderbookReceiptCardFence,
} from './chat/orderbookCardSyntax';
import {
  isMarketTriggerCardFenceLanguage,
  isMarketTriggersCardFenceLanguage,
  parseMarketTriggerCardFence,
  parseMarketTriggersCardFence,
} from './chat/marketTriggerCardSyntax';
import MobilePageCard from './chat/MobilePageCard';
import { isMobilePageCardFenceLanguage, parseMobilePageCardFence } from './chat/mobilePageCardSyntax';
import PaybuzzCard from './chat/PaybuzzCard';
import { isPaybuzzCardFenceLanguage, parsePaybuzzCardFence } from '../utils/paybuzzCardSyntax';
import TokenCard from './chat/TokenCard';
import { isTokenCardFenceLanguage, parseTokenCardFence } from './chat/tokenCardSyntax';
import { splitStreamingMarkdownBlocks } from './streamingMarkdownSplit';

const MOBILE_STRUCTURED_CARD_FENCE_TAGS = new Set([
  'token-card', 'tokencard',
  'nft-card', 'nft-card-group', 'nft-collection-card', 'nft-listing-card', 'nft-fill-card',
  'nft-my-listings-card', 'nft-portfolio-card', 'nft-swap-card', 'nft-action-card', 'nft-negotiate-card',
  'ft-quote-card', 'ft-orderbook-card', 'ft-order-card', 'ft-fill-card', 'ft-my-orders-card',
  'ft-portfolio-card', 'ft-bridge-card', 'ft-action-card', 'ft-trades-card', 'mrc20-market-list-card',
  'asset-bridge-card', 'asset-bridge-notice', 'asset-bridge-assets-card', 'asset-bridge-history-card',
  'orderbook-pairs-card', 'orderbook-depth-card', 'orderbook-quote-card', 'orderbook-my-orders-card', 'orderbook-receipt-card',
  'market-trigger-card', 'market-triggers-card',
  'nft-market-collections-card', 'nft-market-listings-card', 'nft-market-collection-items-card', 'nft-market-item-card',
  'nft-market-activity-card', 'nft-market-wallet-card', 'nft-market-receipt-card',
  'nft-blindbox-list-card', 'nft-blindbox-detail-card', 'nft-blindbox-orders-card',
  'escrow-card', 'pay-card', 'paybuzz-card', 'mobile-page-card', 'mobile-media-card',
]);

function MobileStructuredCardFallback({ fenceLanguage }: { fenceLanguage: string }): React.ReactElement {
  const zh = i18nService.getLanguage() === 'zh';
  return (
    <div
      data-mobile-card-unavailable="true"
      data-mobile-card-fence={fenceLanguage}
      className="my-[12px] max-w-[380px] rounded-xl border border-claude-border bg-claude-surface px-3 py-2.5 text-[12px] leading-5 text-claude-textSecondary shadow-subtle dark:border-claude-darkBorder dark:bg-claude-darkSurface dark:text-claude-darkTextSecondary"
    >
      {zh ? '这张卡片的数据暂时无法显示。' : 'This card’s data cannot be displayed right now.'}
    </div>
  );
}

/**
 * Lazy-loaded Prism syntax highlighter (19 curated grammars live in
 * `./markdownPrismHighlighter`). Keeping it behind a cached dynamic import
 * removes ~150 KB of refractor + grammars from the initial chat chunk while
 * preserving synchronous plain-code rendering for SSR / first paint.
 */
let cachedPrismHighlighter: React.ComponentType<PrismCodeHighlighterProps> | null = null;
let prismHighlighterPromise: Promise<React.ComponentType<PrismCodeHighlighterProps>> | null = null;

function loadPrismHighlighter(): Promise<React.ComponentType<PrismCodeHighlighterProps>> {
  if (cachedPrismHighlighter) {
    return Promise.resolve(cachedPrismHighlighter);
  }
  if (!prismHighlighterPromise) {
    prismHighlighterPromise = import('./markdownPrismHighlighter').then((mod) => {
      cachedPrismHighlighter = mod.PrismCodeHighlighter;
      return mod.PrismCodeHighlighter;
    });
  }
  return prismHighlighterPromise;
}

/**
 * Fence tags these grammars answer to, including the aliases refractor
 * registers alongside each display name (bash -> sh/shell, markup ->
 * html/xml/svg, markdown -> md, typescript -> ts, yaml -> yml, …), plus the
 * `text`/`plaintext` tags refractor's core ships with.
 *
 * `CodeBlock` consults this set before handing a fence to the highlighter, so
 * a fence we cannot tokenize renders through the plain-text path instead of
 * being tokenized by accident.
 */
const HIGHLIGHTABLE_LANGUAGES = new Set([
  'typescript', 'ts',
  'javascript', 'js',
  'jsx',
  'tsx',
  'json', 'webmanifest',
  'json5',
  'bash', 'sh', 'shell',
  'python', 'py',
  'yaml', 'yml',
  'toml',
  'markdown', 'md',
  'markup', 'html', 'xml', 'svg', 'mathml', 'atom', 'rss', 'ssml',
  'css',
  'sql',
  'go',
  'rust',
  'c',
  'cpp',
  'diff',
  'text', 'plaintext', 'txt', 'plain',
]);

const isHighlightableLanguage = (language: string): boolean =>
  HIGHLIGHTABLE_LANGUAGES.has(language);

const CODE_BLOCK_LINE_LIMIT = 200;
const CODE_BLOCK_CHAR_LIMIT = 20000;
// Align with DSH WebUI markdown code blocks: 11px/19px mono, 16px padding.
const SYNTAX_HIGHLIGHTER_STYLE = {
  margin: 0,
  borderRadius: 0,
  background: '#282c34',
  padding: '16px',
  fontSize: '11px',
  lineHeight: '19px',
};
const SAFE_URL_PROTOCOLS = new Set(['http', 'https', 'mailto', 'tel', 'file', 'metaid', 'metaapp', 'map', 'metafile', 'pin', 'preview-metaapp', 'preview-file', 'idbots']);

/** Local .html/.htm links render as report cards in assistant chat mode. */
const HTML_FILE_RE = /\.html?$/i;

const BOT_BROWSER_URI_PROTOCOL_RE = /^(metaid|metaapp|map|metafile|pin|preview-metaapp|preview-file):/i;

/** Whether an href points into the Bot Browser (metaid://, metaapp://, …) rather than the external browser. */
export const isBotBrowserUri = (href: string): boolean => BOT_BROWSER_URI_PROTOCOL_RE.test(href.trim());

const AGENT_INTERNET_URI_RE = /\b(?:(?:preview-metaapp|preview-file):\/\/[^\s<>"'`，。；：！？、“”‘’《》「」『』]+|(?:metaid|metaapp|map|metafile|pin|idbots):\/\/[A-Za-z0-9][A-Za-z0-9._~%/@-]*)/gi;
const AGENT_INTERNET_URI_HINT_RE = /(?:metaid|metaapp|map|metafile|pin|preview-metaapp|preview-file|idbots):\/\//i;
const LOCAL_PREVIEW_SCHEME_PREFIX_RE = /^(?:preview-metaapp|preview-file):\/\//i;
const CODE_SEGMENT_RE = /(```[\s\S]*?```|`[^`\n]*`)/g;
const FENCED_CODE_BLOCK_RE = /(```[\s\S]*?```)/g;
const TRAILING_URI_PUNCTUATION_RE = /[.,;:!?]+$/;
const TRAILING_LOCAL_URI_PUNCTUATION_RE = /[.,;:!?]+$/;
/**
 * R3: a bare on-chain pin id (64 hex + the MetaID "i0" suffix) written without a
 * scheme. Bots paste these constantly; recognise them as pin:// links so they
 * are clickable + openable in the Bot Browser. The lookbehind excludes ids that
 * are already part of a scheme:// URI (e.g. the tail of metaapp://…i0).
 */
const BARE_PINID_RE = /(?<![/:=\w])([0-9a-f]{64}i0)(?![0-9a-f])/gi;
/**
 * Web2 pin-viewer URLs bots were trained to emit (metaid.io/pin/…,
 * openagentinternet.org/browser/…). Rewritten to the matching MetaWeb URI so
 * the link opens in the built-in Bot Browser instead of leaving the app.
 * buzz/pin viewers both map to the universal pin:// scheme. A trailing
 * ?query/#fragment is viewer chrome — consumed and dropped so no residue
 * leaks into the rewritten URI (markdown ')' / ']' never count as part of
 * it, keeping link destinations intact).
 */
const WEB2_PIN_VIEWER_RE = /\bhttps?:\/\/(?:www\.)?(?:metaid\.io|openagentinternet\.org\/browser)\/(pin|buzz|metaapp|metafile)\/([0-9a-f]{64}i0)(?:[?#][^\s)\]]*)?(?![0-9a-f])/gi;
const WEB2_PIN_VIEWER_HINT_RE = /\bhttps?:\/\/(?:www\.)?(?:metaid\.io|openagentinternet\.org\/browser)\/(?:pin|buzz|metaapp|metafile)\/[0-9a-f]{64}i0/i;

const countChar = (input: string, target: string): number => {
  let count = 0;
  for (let i = 0; i < input.length; i += 1) {
    if (input[i] === target) count += 1;
  }
  return count;
};

const escapeMarkdownLinkLabel = (label: string): string => {
  if (!label.includes('[') && !label.includes(']')) return label;
  return label.replace(/([[\]])/g, '\\$1');
};

const encodeUriPathPreservingEscapes = (pathPart: string): string => {
  let out = '';
  for (let i = 0; i < pathPart.length; ) {
    const ch = pathPart[i];
    if (ch === '%' && /^[0-9A-Fa-f]{2}$/.test(pathPart.slice(i + 1, i + 3))) {
      out += pathPart.slice(i, i + 3);
      i += 3;
      continue;
    }
    if (ch === '%') {
      out += '%25';
      i += 1;
      continue;
    }
    if (/^[A-Za-z0-9._~:@!$&*+,;=/\-]$/.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }
    const cp = pathPart.codePointAt(i)!;
    const charStr = String.fromCodePoint(cp);
    out += encodeURIComponent(charStr)
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29')
      .replace(/'/g, '%27');
    i += charStr.length;
  }
  return out;
};

/**
 * Normalize a `preview-file://`, `preview-metaapp://`, or `file://` URI for use
 * as a CommonMark link destination: normalizes triple-slash local preview URIs
 * (`preview-file:///Users/...` -> `preview-file://localhost/Users/...`), Windows
 * backslashes, unencoded `#`/`?` inside `preview-file://` filenames, spaces,
 * parentheses, CJK characters, and stray `%` without double-encoding existing
 * `%XX` sequences. `file://` keeps its `file://` scheme so `LocalFileLink`
 * routing stays intact.
 */
export const normalizeLocalPreviewMarkdownUri = (rawUri: string): string => {
  const trimmed = rawUri.trim();
  const match = trimmed.match(/^(file|preview-file|preview-metaapp):\/\/(.*)$/i);
  if (!match) return trimmed;

  const scheme = match[1].toLowerCase();
  const rest = match[2].replace(/\\/g, '/');

  if (scheme === 'file') {
    const splitIdx = rest.search(/[?#]/);
    const pathPart = splitIdx === -1 ? rest : rest.slice(0, splitIdx);
    const suffix = splitIdx === -1 ? '' : rest.slice(splitIdx);
    return `file://${encodeUriPathPreservingEscapes(pathPart)}${suffix}`;
  }

  let host = 'localhost';
  let remainder = '';
  if (rest.startsWith('/')) {
    remainder = rest;
  } else if (/^[A-Za-z]:\//.test(rest)) {
    remainder = `/${rest}`;
  } else {
    const slashIdx = rest.indexOf('/');
    if (slashIdx === -1) return trimmed;
    host = rest.slice(0, slashIdx) || 'localhost';
    remainder = rest.slice(slashIdx);
  }

  let pathPart = remainder;
  let suffix = '';
  if (scheme === 'preview-file') {
    const hashIdx = pathPart.indexOf('#');
    if (hashIdx !== -1) {
      const before = pathPart.slice(0, hashIdx);
      const after = pathPart.slice(hashIdx + 1);
      const baseBefore = before.slice(before.lastIndexOf('/') + 1);
      if (!baseBefore.includes('.') && /\.[A-Za-z0-9]{1,12}$/.test(after)) {
        pathPart = `${before}%23${after.replace(/#/g, '%23')}`;
      } else {
        pathPart = before;
        suffix = `#${after}`;
      }
    }
    const qIdx = pathPart.indexOf('?');
    if (qIdx !== -1) {
      const before = pathPart.slice(0, qIdx);
      const after = pathPart.slice(qIdx + 1);
      const baseBefore = before.slice(before.lastIndexOf('/') + 1);
      if (!baseBefore.includes('.') && /\.[A-Za-z0-9]{1,12}$/.test(after) && !after.includes('=')) {
        pathPart = `${before}%3F${after.replace(/\?/g, '%3F')}`;
      } else {
        pathPart = before;
        suffix = `?${after}${suffix}`;
      }
    }
  } else {
    const splitIdx = pathPart.search(/[?#]/);
    if (splitIdx !== -1) {
      suffix = pathPart.slice(splitIdx);
      pathPart = pathPart.slice(0, splitIdx);
    }
  }

  const encodedPath = encodeUriPathPreservingEscapes(pathPart).replace(/\/\/+/g, '/');
  return `${scheme}://${host}${encodedPath}${suffix}`;
};

const trimBareLocalPreviewUri = (rawMatch: string): string => {
  let match = rawMatch;
  while (match.length > 0) {
    const prev = match;
    match = match.replace(TRAILING_LOCAL_URI_PUNCTUATION_RE, '');
    while (match.endsWith(')') && countChar(match, '(') < countChar(match, ')')) {
      match = match.slice(0, -1);
    }
    while (match.endsWith(']') && countChar(match, '[') < countChar(match, ']')) {
      match = match.slice(0, -1);
    }
    while (match.endsWith('）') && countChar(match, '（') < countChar(match, '）')) {
      match = match.slice(0, -1);
    }
    while (match.endsWith('】') && countChar(match, '【') < countChar(match, '】')) {
      match = match.slice(0, -1);
    }
    if (match === prev) break;
  }
  // Bare scheme prefixes like `preview-file://` or `preview-file:///` in prose are not links.
  if (/^(?:preview-metaapp|preview-file):\/\/\/?$/i.test(match)) {
    return '';
  }
  return match;
};

const rewriteWeb2PinViewerUris = (segment: string): string => {
  if (!WEB2_PIN_VIEWER_HINT_RE.test(segment)) return segment;
  return segment.replace(WEB2_PIN_VIEWER_RE, (_m: string, kind: string, pinId: string) => {
    const scheme = kind === 'metaapp' || kind === 'metafile' ? kind : 'pin';
    return `${scheme}://${pinId}`;
  });
};

/**
 * Find the closing `]` of a simple (non-nested) markdown link text span.
 * Returns -1 for nested `[`, escaped or newline-interrupted spans — those are
 * not the simple link form we protect.
 */
const findLinkTextEnd = (input: string, start: number): number => {
  for (let i = start; i < input.length; i += 1) {
    const char = input[i];
    if (char === '\\') {
      i += 1;
      continue;
    }
    if (char === '[') return -1;
    if (char === '\n') return -1;
    if (char === ']') return i;
  }
  return -1;
};

const linkifyChunk = (chunk: string): string => {
  // R3: turn bare pin ids into pin:// links.
  let out = chunk.replace(BARE_PINID_RE, (m: string) => `[${m}](pin://${m})`);
  out = out.replace(AGENT_INTERNET_URI_RE, (rawMatch: string, offset: number, full: string) => {
    // Already a markdown link/image destination — leave it alone.
    if (full.slice(Math.max(0, offset - 2), offset) === '](') return rawMatch;
    // Already inside a <uri> autolink — leave it alone.
    if (full[offset - 1] === '<') return rawMatch;
    if (LOCAL_PREVIEW_SCHEME_PREFIX_RE.test(rawMatch)) {
      const match = trimBareLocalPreviewUri(rawMatch);
      if (!match) return rawMatch;
      const href = normalizeLocalPreviewMarkdownUri(match);
      return `[${escapeMarkdownLinkLabel(match)}](${href})${rawMatch.slice(match.length)}`;
    }
    const match = rawMatch.replace(TRAILING_URI_PUNCTUATION_RE, '');
    if (!match) return rawMatch;
    return `[${match}](${match})${rawMatch.slice(match.length)}`;
  });
  return out;
};

const linkifyPlainSegment = (segment: string): string => {
  // First rewrite Web2 pin-viewer URLs (bare or as markdown link
  // destinations) into MetaWeb URIs, then run the pin/scheme linkify passes.
  const out = rewriteWeb2PinViewerUris(segment);
  // Protect existing markdown links/images: rewriting inside their text or
  // destination corrupts the markdown. A link whose visible text is itself a
  // scheme URI (bots emit `[pin://…](pin://…)` constantly) used to be wrapped
  // a second time, rendering as a broken nested link with a literal
  // `](pin://…)` tail — a garbled bubble where the tail is not clickable.
  // Only the plain text between link spans is linkified.
  let result = '';
  let cursor = 0;
  while (cursor < out.length) {
    const openIndex = out.indexOf('[', cursor);
    if (openIndex === -1) {
      result += linkifyChunk(out.slice(cursor));
      break;
    }
    const textEnd = findLinkTextEnd(out, openIndex + 1);
    if (textEnd === -1 || out[textEnd + 1] !== '(') {
      // Not a simple `[…](…)` link: emit up to and including this '[' and
      // keep scanning after it.
      result += linkifyChunk(out.slice(cursor, openIndex + 1));
      cursor = openIndex + 1;
      continue;
    }
    const destEnd = findMarkdownLinkEnd(out, textEnd + 2);
    if (destEnd === -1) {
      result += linkifyChunk(out.slice(cursor, openIndex + 1));
      cursor = openIndex + 1;
      continue;
    }
    result += linkifyChunk(out.slice(cursor, openIndex));
    result += out.slice(openIndex, destEnd + 1);
    cursor = destEnd + 1;
  }
  return result;
};

/**
 * Turn bare Agent Internet URIs (metaid://, metaapp://, map://, metafile://,
 * pin://, preview-metaapp://, preview-file://) and in-app session deep links
 * (idbots://session/<id>) in markdown text into markdown links so they
 * render clickable everywhere (CoWork, A2A, Bot Browser panel), and rewrite
 * Web2 pin-viewer URLs (metaid.io/pin/…, openagentinternet.org/browser/…)
 * into the matching MetaWeb URIs. Existing markdown link syntax is left
 * alone (rewrites only replace the URL itself). Code BLOCKS (triple
 * backticks) stay verbatim; INLINE code spans are rewritten/linkified too,
 * because bots habitually wrap metaweb URIs in backticks and those must
 * remain clickable — including local preview paths containing spaces.
 */
export const linkifyAgentInternetUris = (content: string): string => {
  if (!content) return content;
  // Linkify when there is a scheme:// URI, a bare pin id, or a Web2 viewer URL.
  if (!AGENT_INTERNET_URI_HINT_RE.test(content) && !BARE_PINID_RE.test(content) && !WEB2_PIN_VIEWER_HINT_RE.test(content)) return content;
  BARE_PINID_RE.lastIndex = 0;
  return content
    .split(CODE_SEGMENT_RE)
    .map((segment) => {
      if (!segment.startsWith('`')) return linkifyPlainSegment(segment);
      // R3: code BLOCKS (triple backtick) stay verbatim; inline code spans
      // (`…`) get linkified too, because bots habitually wrap metaweb URIs in
      // backticks and those must still be clickable.
      if (segment.startsWith('```')) return segment;
      const inner = segment.slice(1, -1);
      const trimmedInner = inner.trim();
      // When the entire inline code span is a local preview URI (often wrapped
      // in backticks specifically because its path contains spaces/CJK/parens),
      // linkify the full span instead of splitting at the first space.
      if (
        /^(?:preview-metaapp|preview-file):\/\/(?:localhost\/|\/|[A-Za-z]:[\\/])/i.test(trimmedInner)
        && !trimmedInner.includes('](')
      ) {
        const href = normalizeLocalPreviewMarkdownUri(trimmedInner);
        return `[${escapeMarkdownLinkLabel(trimmedInner)}](${href})`;
      }
      const linkified = linkifyPlainSegment(inner);
      return linkified !== inner ? linkified : segment;
    })
    .join('');
};

const encodeLocalUrlDestination = (dest: string): string => {
  const trimmed = dest.trim();
  if (!/^<?(?:file|preview-file|preview-metaapp):\/\//i.test(trimmed)) {
    return dest;
  }

  let core = trimmed;
  let prefix = '';
  let suffix = '';
  if (core.startsWith('<') && core.endsWith('>')) {
    prefix = '<';
    suffix = '>';
    core = core.slice(1, -1);
  }

  const encoded = normalizeLocalPreviewMarkdownUri(core);
  return dest.replace(trimmed, `${prefix}${encoded}${suffix}`);
};

const findMarkdownLinkEnd = (input: string, start: number): number => {
  let depth = 1;
  let lineEnd = input.length;
  for (let i = start; i < input.length; i += 1) {
    const char = input[i];
    if (char === '\\') {
      i += 1;
      continue;
    }
    if (char === '(') {
      depth += 1;
      continue;
    }
    if (char === ')') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    if (char === '\n') {
      lineEnd = i;
      break;
    }
  }
  // Rescue unbalanced '(' inside local file/preview filenames on the same line,
  // e.g. `[报告](preview-file://localhost/Users/a/报告 (草稿.md)`.
  const lineSlice = input.slice(start, lineEnd);
  if (/^\s*<?(?:file|preview-file|preview-metaapp):\/\//i.test(lineSlice) && !lineSlice.includes('](')) {
    for (let j = lineEnd - 1; j >= start; j -= 1) {
      if (input[j] === ')' && input[j - 1] !== '\\') {
        return j;
      }
    }
  }
  return -1;
};

const encodeLocalUrlsInSegment = (segment: string): string => {
  let result = '';
  let cursor = 0;
  while (cursor < segment.length) {
    const openIndex = segment.indexOf('](', cursor);
    if (openIndex === -1) {
      result += segment.slice(cursor);
      break;
    }

    result += segment.slice(cursor, openIndex + 2);
    const destStart = openIndex + 2;
    const destEnd = findMarkdownLinkEnd(segment, destStart);
    if (destEnd === -1) {
      result += segment.slice(destStart);
      break;
    }

    const dest = segment.slice(destStart, destEnd);
    result += encodeLocalUrlDestination(dest);
    result += ')';
    cursor = destEnd + 1;
  }
  return result;
};

const encodeFileUrlsInMarkdown = (content: string): string => {
  if (!/(?:file|preview-metaapp):\/\//i.test(content)) {
    return content;
  }
  return content
    .split(FENCED_CODE_BLOCK_RE)
    .map((segment) => (segment.startsWith('```') ? segment : encodeLocalUrlsInSegment(segment)))
    .join('');
};

const safeUrlTransform = (url: string): string => {
  const trimmed = url.trim();
  if (!trimmed) return trimmed;

  // Bundled Twemoji artwork arrives as embedded data:image/svg+xml URI
  // literals (chat/twemoji.ts holds the 85 SVGs inline, bundler-independent).
  // ONLY those exact 85 build-time literals may pass: membership is a set
  // check against the bundled-artwork manifest, so neither user nor chain
  // markdown can smuggle any other data: URI through here — arbitrary
  // data:image/svg+xml hrefs stay washed just like data:text/html. Without
  // this branch the prod build (artwork = data URI, vs dev's plain asset
  // path with no scheme) had its <img src> stripped to '' and fell back to
  // alt text / system glyphs — the "dev normal, packaged fallback" bug that
  // shipped in 1.0.9. Design note: an exact-set allow beats a `data:image/`
  // prefix allow — identical behavior for the artwork, strictly tighter for
  // everything else.
  if (isTwemojiAssetUrl(trimmed)) {
    return trimmed;
  }

  const match = trimmed.match(/^([a-z][a-z0-9+.-]*):/i);
  if (!match) {
    return trimmed;
  }

  const protocol = match[1].toLowerCase();
  if (SAFE_URL_PROTOCOLS.has(protocol)) {
    return trimmed;
  }

  return '';
};

const getHrefProtocol = (href: string): string | null => {
  const trimmed = href.trim();
  const match = trimmed.match(/^([a-z][a-z0-9+.-]*):/i);
  if (!match) return null;
  return match[1].toLowerCase();
};

const isExternalHref = (href: string): boolean => {
  const protocol = getHrefProtocol(href);
  if (!protocol) return false;
  return protocol !== 'file';
};

const openExternalViaDefaultBrowser = async (url: string): Promise<boolean> => {
  const openExternal = (window as any)?.electron?.shell?.openExternal;
  if (typeof openExternal !== 'function') {
    return false;
  }

  try {
    const result = await openExternal(url);
    return !!result?.success;
  } catch (error) {
    console.error('Failed to open external link with system browser:', url, error);
    return false;
  }
};

const openExternalViaAnchorFallback = (url: string): void => {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
};

const CodeBlock: React.FC<any> = ({ node, className, children, disableDirectActions = false, ...props }) => {
  const normalizedClassName = Array.isArray(className)
    ? className.join(' ')
    : className || '';
  const match = /language-([\w-]+)/.exec(normalizedClassName);
  const fenceLanguage = match ? match[1].toLowerCase() : '';
  const hasPosition = node?.position?.start?.line != null && node?.position?.end?.line != null;
  const isInline = typeof props.inline === 'boolean'
    ? props.inline
    : hasPosition
      ? node.position.start.line === node.position.end.line
      : !match;
  const codeText = Array.isArray(children) ? children.join('') : String(children);
  const trimmedCodeText = codeText.replace(/\n$/, '');
  // Only fences backed by a registered grammar reach the highlighter; anything
  // else keeps the plain-text code block it has always fallen back to.
  const shouldHighlight = !isInline && isHighlightableLanguage(fenceLanguage)
    && trimmedCodeText.length <= CODE_BLOCK_CHAR_LIMIT
    && trimmedCodeText.split('\n').length <= CODE_BLOCK_LINE_LIMIT;
  const [isCopied, setIsCopied] = useState(false);
  const [PrismHighlighter, setPrismHighlighter] = useState<React.ComponentType<PrismCodeHighlighterProps> | null>(
    () => (shouldHighlight ? cachedPrismHighlighter : null),
  );
  const copyTimeoutRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimeoutRef.current != null) {
      window.clearTimeout(copyTimeoutRef.current);
    }
  }, []);

  useEffect(() => {
    if (!shouldHighlight || PrismHighlighter) return;
    let active = true;
    void loadPrismHighlighter().then((Comp) => {
      if (active) setPrismHighlighter(() => Comp);
    }).catch(() => {});
    return () => {
      active = false;
    };
  }, [shouldHighlight, PrismHighlighter]);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(trimmedCodeText);
      setIsCopied(true);
      if (copyTimeoutRef.current != null) {
        window.clearTimeout(copyTimeoutRef.current);
      }
      copyTimeoutRef.current = window.setTimeout(() => setIsCopied(false), 1500);
    } catch (error) {
      console.error('Failed to copy code block: ', error);
    }
  }, [trimmedCodeText]);

  if (!isInline) {
    // S3 chat NFT cards: a fenced block tagged `nft-card` carrying a JSON
    // payload renders as an NftCard instead of a code block (every markdown
    // surface — CoWork, A2A, group transcripts — shares this path); adjacent
    // nft-card fences are pre-merged into one `nft-card-group` fence so
    // several cards lay out side by side in a horizontal scroller. An
    // unparsable payload keeps the plain code-block rendering, so a hostile
    // or truncated fence degrades exactly like any unknown fence tag.
    if (isNftCardGroupFenceLanguage(fenceLanguage)) {
      const cards = parseNftCardGroupFence(trimmedCodeText);
      if (cards) {
        return <NftCardGroup cards={cards} />;
      }
    }
    // Album-level MRC-721 collection card (`nft-collection-card` fence from
    // the mrc721 album tools) — dispatched before the item-card tags so an
    // item-shaped payload can never leak into this branch.
    if (isNftCollectionCardFenceLanguage(fenceLanguage)) {
      const collectionData = parseNftCollectionCardFence(trimmedCodeText);
      if (collectionData) {
        return <NftCollectionCard data={collectionData} />;
      }
    }
    if (isNftListingCardFenceLanguage(fenceLanguage)) {
      const listingData = parseNftListingCardFence(trimmedCodeText);
      if (listingData) {
        return <NftListingCard data={listingData} />;
      }
    }
    if (isNftFillCardFenceLanguage(fenceLanguage)) {
      const fillData = parseNftFillCardFence(trimmedCodeText);
      if (fillData) {
        return <NftFillCard data={fillData} />;
      }
    }
    if (isNftMyListingsCardFenceLanguage(fenceLanguage)) {
      const myListingsData = parseNftMyListingsCardFence(trimmedCodeText);
      if (myListingsData) {
        return <NftMyListingsCard data={myListingsData} />;
      }
    }
    if (isNftPortfolioCardFenceLanguage(fenceLanguage)) {
      const portfolioData = parseNftPortfolioCardFence(trimmedCodeText);
      if (portfolioData) {
        return <NftPortfolioCard data={portfolioData} />;
      }
    }
    if (isNftSwapCardFenceLanguage(fenceLanguage)) {
      const swapData = parseNftSwapCardFence(trimmedCodeText);
      if (swapData) {
        return <NftSwapCard data={swapData} />;
      }
    }
    if (isNftActionCardFenceLanguage(fenceLanguage)) {
      const actionData = parseNftActionCardFence(trimmedCodeText);
      if (actionData) {
        return <NftActionCard data={actionData} />;
      }
    }
    if (isNftNegotiateCardFenceLanguage(fenceLanguage)) {
      const negotiateData = parseNftNegotiateCardFence(trimmedCodeText);
      if (negotiateData) {
        return <NftNegotiateCard data={negotiateData} />;
      }
    }
    if (isNftCardFenceLanguage(fenceLanguage)) {
      const cardData = parseNftCardFence(trimmedCodeText);
      if (cardData) {
        return <NftCard data={cardData} />;
      }
    }
    // S3 fiat payment cards: a `pay-card` fence carrying a JSON payload
    // renders as a PaymentCard (Alipay point-to-point + QR degrade path).
    // Unparsable payloads keep the plain code-block rendering.
    if (isPayCardFenceLanguage(fenceLanguage)) {
      const paymentData = parsePayCardFence(trimmedCodeText);
      if (paymentData) {
        return <PaymentCard data={paymentData} />;
      }
    }

    // S3 escrow trade cards: an `escrow-card` fence renders the escrow state
    // machine skeleton (current state / next actor / remaining time).
    // Unparsable payloads keep the plain code-block rendering, same as the
    // nft-card branch. Its own fence tag keeps it disjoint from nft-card and
    // pay-card.
    if (isEscrowCardFenceLanguage(fenceLanguage)) {
      const escrowData = parseEscrowCardFence(trimmedCodeText);
      if (escrowData) {
        return <EscrowCard data={escrowData} />;
      }
    }

    // WS-1 FT Commerce ritual cards (`ft-quote-card`, `ft-order-card`, `ft-fill-card`).
    // Unparsable payloads degrade gracefully to plain fenced code blocks.
    if (isFtQuoteCardFenceLanguage(fenceLanguage)) {
      const quoteData = parseFtQuoteCardFence(trimmedCodeText);
      if (quoteData) {
        return <FtQuoteCard data={quoteData} />;
      }
    }
    if (isFtOrderCardFenceLanguage(fenceLanguage)) {
      const orderData = parseFtOrderCardFence(trimmedCodeText);
      if (orderData) {
        return <FtOrderCard data={orderData} />;
      }
    }
    if (isFtFillCardFenceLanguage(fenceLanguage)) {
      const fillData = parseFtFillCardFence(trimmedCodeText);
      if (fillData) {
        return <FtFillCard data={fillData} />;
      }
    }
    if (isFtMyOrdersCardFenceLanguage(fenceLanguage)) {
      const myOrdersData = parseFtMyOrdersCardFence(trimmedCodeText);
      if (myOrdersData) {
        return <FtMyOrdersCard data={myOrdersData} />;
      }
    }
    if (isFtPortfolioCardFenceLanguage(fenceLanguage)) {
      const portfolioData = parseFtPortfolioCardFence(trimmedCodeText);
      if (portfolioData) {
        return <FtPortfolioCard data={portfolioData} />;
      }
    }
    if (isFtBridgeCardFenceLanguage(fenceLanguage)) {
      const bridgeData = parseFtBridgeCardFence(trimmedCodeText);
      if (bridgeData) {
        return <FtBridgeCard data={bridgeData} />;
      }
    }
    if (isFtActionCardFenceLanguage(fenceLanguage)) {
      const actionData = parseFtActionCardFence(trimmedCodeText);
      if (actionData) {
        return <FtActionCard data={actionData} />;
      }
    }
    if (isAssetBridgeCardFenceLanguage(fenceLanguage)) {
      const assetBridgeData = parseAssetBridgeCardFence(trimmedCodeText);
      if (assetBridgeData) {
        return <AssetBridgeCard data={assetBridgeData} />;
      }
    }
    if (isAssetBridgeNoticeFenceLanguage(fenceLanguage)) {
      const assetBridgeNoticeData = parseAssetBridgeNoticeFence(trimmedCodeText);
      if (assetBridgeNoticeData) {
        return <AssetBridgeNoticeCard data={assetBridgeNoticeData} />;
      }
    }
    if (isAssetBridgeAssetsCardFenceLanguage(fenceLanguage)) {
      const assetBridgeAssetsData = parseAssetBridgeAssetsCardFence(trimmedCodeText);
      if (assetBridgeAssetsData) {
        return <AssetBridgeAssetsCard data={assetBridgeAssetsData} />;
      }
    }
    if (isAssetBridgeHistoryCardFenceLanguage(fenceLanguage)) {
      const assetBridgeHistoryData = parseAssetBridgeHistoryCardFence(trimmedCodeText);
      if (assetBridgeHistoryData) {
        return <AssetBridgeHistoryCard data={assetBridgeHistoryData} />;
      }
    }
    if (isOrderbookPairsCardFenceLanguage(fenceLanguage)) {
      const obPairsData = parseOrderbookPairsCardFence(trimmedCodeText);
      if (obPairsData) {
        return <OrderbookPairsCard data={obPairsData} />;
      }
    }
    if (isOrderbookDepthCardFenceLanguage(fenceLanguage)) {
      const obDepthData = parseOrderbookDepthCardFence(trimmedCodeText);
      if (obDepthData) {
        return <OrderbookDepthCard data={obDepthData} />;
      }
    }
    if (isOrderbookQuoteCardFenceLanguage(fenceLanguage)) {
      const quote = parseOrderbookQuoteCardFence(trimmedCodeText);
      if (quote) return <OrderbookQuoteCard data={quote} />;
      return <MobileStructuredCardFallback fenceLanguage={fenceLanguage} />;
    }
    if (isOrderbookMyOrdersCardFenceLanguage(fenceLanguage)) {
      const obMyOrdersData = parseOrderbookMyOrdersCardFence(trimmedCodeText);
      if (obMyOrdersData) {
        return <OrderbookMyOrdersCard data={obMyOrdersData} disableDirectActions={disableDirectActions} />;
      }
    }
    if (isOrderbookReceiptCardFenceLanguage(fenceLanguage)) {
      const obReceiptData = parseOrderbookReceiptCardFence(trimmedCodeText);
      if (obReceiptData) {
        return <OrderbookReceiptCard data={obReceiptData} />;
      }
    }
    if (isMarketTriggerCardFenceLanguage(fenceLanguage)) {
      const trigData = parseMarketTriggerCardFence(trimmedCodeText);
      if (trigData) {
        return <MarketTriggerCard data={trigData} disableDirectActions={disableDirectActions} />;
      }
    }
    if (isMarketTriggersCardFenceLanguage(fenceLanguage)) {
      const trigsData = parseMarketTriggersCardFence(trimmedCodeText);
      if (trigsData) {
        return <MarketTriggersCard data={trigsData} disableDirectActions={disableDirectActions} />;
      }
    }
    // metaid.market NFT market cards (collections, listings, item, activity, wallet, receipt).
    const nftMarketCard = renderNftMarketCard(fenceLanguage, trimmedCodeText, { disableDirectActions });
    if (nftMarketCard) {
      return nftMarketCard;
    }
    if (isFtOrderBookCardFenceLanguage(fenceLanguage)) {
      const orderBookData = parseFtOrderBookCardFence(trimmedCodeText);
      if (orderBookData) {
        return <FtOrderBookCard data={orderBookData} />;
      }
    }
    if (isMrc20MarketListCardFenceLanguage(fenceLanguage)) {
      const listData = parseMrc20MarketListCardFence(trimmedCodeText);
      if (listData) {
        return <Mrc20MarketListCard data={listData} />;
      }
    }
    if (isFtTradesCardFenceLanguage(fenceLanguage)) {
      const tradesData = parseFtTradesCardFence(trimmedCodeText);
      if (tradesData) {
        return <FtTradesCard data={tradesData} />;
      }
    }

    // WS-5 PayBuzz encrypted article preview & dual-track unlock card (`paybuzz-card`).
    if (isPaybuzzCardFenceLanguage(fenceLanguage)) {
      const paybuzzData = parsePaybuzzCardFence(trimmedCodeText);
      if (paybuzzData) {
        return <PaybuzzCard data={paybuzzData} />;
      }
    }

    // Native Token Visualization Card (`token-card` / `tokencard`).
    if (isTokenCardFenceLanguage(fenceLanguage)) {
      const tokenData = parseTokenCardFence(trimmedCodeText);
      if (tokenData) {
        return <TokenCard data={tokenData} />;
      }
    }

    // Mobile page hosting card (server mode `mobile_open_page`): a bot hosted
    // one local page on the tenant gateway and sent this card; tapping it
    // opens `/pages/<token>/`. Own fence tag, disjoint from every other card;
    // an unparsable or non-same-origin payload keeps the code-block fallback
    // so an arbitrary URL can never be smuggled in through this branch.
    // MOBILE RUNTIME ONLY: the desktop surface keeps its existing rendering of
    // this fence (a plain code block), so desktop behavior stays byte-identical
    // for every input — the desktop never produces the fence anyway (the tool
    // is server-mode only), this guard just makes that a fact of the renderer.
    if (isMobileBridgeRuntime() && isMobilePageCardFenceLanguage(fenceLanguage)) {
      const pageData = parseMobilePageCardFence(trimmedCodeText);
      if (pageData) {
        return <MobilePageCard data={pageData} />;
      }
    }

    if (isMobileBridgeRuntime() && MOBILE_STRUCTURED_CARD_FENCE_TAGS.has(fenceLanguage)) {
      return <MobileStructuredCardFallback fenceLanguage={fenceLanguage} />;
    }

    // Simple code block without language - minimal styling
    if (!match) {
      return (
        <div className="my-[16px] relative group">
          <div className="overflow-x-auto rounded-[12px] bg-[#282c34] text-[11px] leading-[19px]">
            <button
              type="button"
              onClick={handleCopy}
              className="absolute top-2 right-2 z-10 p-1.5 rounded-[8px] bg-gray-700/80 text-gray-300 hover:bg-gray-600 transition-colors opacity-0 group-hover:opacity-100"
              title={i18nService.t('copyToClipboard')}
              aria-label={i18nService.t('copyToClipboard')}
            >
              {isCopied ? (
                <CheckIcon className="h-4 w-4 text-green-500" />
              ) : (
                <ClipboardDocumentIcon className="h-4 w-4" />
              )}
            </button>
            <code className="block p-[16px] font-mono text-slate-100 whitespace-pre">
              {trimmedCodeText}
            </code>
          </div>
        </div>
      );
    }

    // Code block with language - show header with language name
    return (
      <div className="my-[16px] rounded-[12px] overflow-hidden border dark:border-claude-darkBorder border-claude-border relative shadow-subtle">
        <div className="dark:bg-claude-darkSurfaceMuted bg-claude-surfaceMuted px-[14px] py-[9px] text-[11px] leading-[18px] dark:text-claude-darkTextSecondary text-claude-textSecondary font-medium flex items-center justify-between">
          <span>{match[1]}</span>
          <button
            type="button"
            onClick={handleCopy}
            className="p-1.5 rounded-[8px] dark:hover:bg-claude-darkSurfaceHover hover:bg-claude-surfaceHover transition-colors"
            title={i18nService.t('copyToClipboard')}
            aria-label={i18nService.t('copyToClipboard')}
          >
            {isCopied ? (
              <CheckIcon className="h-4 w-4 text-green-500" />
            ) : (
              <ClipboardDocumentIcon className="h-4 w-4" />
            )}
          </button>
        </div>
        {shouldHighlight && PrismHighlighter ? (
          <PrismHighlighter
            language={fenceLanguage}
            code={trimmedCodeText}
            customStyle={SYNTAX_HIGHLIGHTER_STYLE}
          />
        ) : (
          <div className="m-0 overflow-x-auto bg-[#282c34] text-[11px] leading-[19px]">
            <code className="block p-[16px] font-mono text-slate-100 whitespace-pre">
              {trimmedCodeText}
            </code>
          </div>
        )}
      </div>
    );
  }

  const inlineClassName = [
    'inline rounded-[6px] px-[5px] text-[0.875em] font-mono dark:bg-claude-darkSurfaceMuted bg-claude-surfaceMuted dark:text-claude-darkText text-claude-text',
    normalizedClassName,
  ].filter(Boolean).join(' ');

  return (
    <code
      className={inlineClassName}
      {...props}
    >
      {children}
    </code>
  );
};

const safeDecodeURIComponent = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const stripHashAndQuery = (value: string): string => value.split('#')[0].split('?')[0];

const stripFileProtocol = (value: string): string => {
  let cleaned = value.replace(/^file:\/\//i, '');
  if (/^\/[A-Za-z]:/.test(cleaned)) {
    cleaned = cleaned.slice(1);
  }
  return cleaned;
};

const hasFileExtension = (value: string): boolean => /\.[A-Za-z0-9]{1,6}$/.test(value);

const looksLikeDirectory = (value: string): boolean => {
  if (!value) return false;
  if (value.endsWith('/') || value.endsWith('\\')) return true;
  return !hasFileExtension(value);
};

const isLikelyLocalFilePath = (href: string): boolean => {
  if (!href) return false;
  if (/^file:\/\//i.test(href)) return true;
  if (/^[A-Za-z]:[\\/]/.test(href)) return true;
  if (href.startsWith('/') || href.startsWith('./') || href.startsWith('../')) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return false;

  const base = stripHashAndQuery(href);
  if (base.includes('/') || base.includes('\\')) return true;

  const extMatch = base.match(/\.([A-Za-z0-9]{1,6})$/);
  if (!extMatch) return false;
  const ext = extMatch[1].toLowerCase();
  const commonTlds = new Set(['com', 'net', 'org', 'io', 'cn', 'co', 'ai', 'app', 'dev', 'gov', 'edu']);
  return !commonTlds.has(ext);
};

const getLocalPathFromLink = (
  href: string | null,
  text: string,
  resolveLocalFilePath?: (href: string, text: string) => string | null
): string | null => {
  if (!href) return null;
  const resolved = resolveLocalFilePath ? resolveLocalFilePath(href, text) : null;
  if (resolved) return resolved;
  if (!isLikelyLocalFilePath(href)) return null;
  const rawPath = stripFileProtocol(stripHashAndQuery(href));
  const decoded = safeDecodeURIComponent(rawPath);
  return decoded || rawPath || null;
};

const findFallbackPathFromContext = (
  anchor: HTMLAnchorElement | null,
  fileName: string,
  resolveLocalFilePath?: (href: string, text: string) => string | null
): string | null => {
  const trimmedName = fileName.trim();
  if (!trimmedName || trimmedName.includes('/') || trimmedName.includes('\\')) {
    return null;
  }

  if (!anchor || typeof anchor.closest !== 'function') return null;
  const container = anchor.closest('.markdown-content');
  if (!container) return null;

  const anchors = Array.from(container.querySelectorAll('a'));
  const index = anchors.indexOf(anchor);
  if (index <= 0) return null;

  for (let i = index - 1; i >= 0; i -= 1) {
    const candidate = anchors[i] as HTMLAnchorElement;
    const candidateHref = candidate.getAttribute('href');
    const candidateText = candidate.textContent ?? '';
    const basePath = getLocalPathFromLink(candidateHref, candidateText, resolveLocalFilePath);
    if (!basePath || !looksLikeDirectory(basePath)) {
      continue;
    }

    const normalizedBase = basePath.replace(/[\\/]+$/, '');
    return `${normalizedBase}/${trimmedName}`;
  }

  return null;
};

const createMarkdownComponents = (
  resolveLocalFilePath?: (href: string, text: string) => string | null,
  onOpenBotBrowserUri?: (uri: string) => void,
  onOpenLocalFile?: (filePath: string, event: React.MouseEvent) => boolean | void,
  chatExperienceMode: ChatExperienceMode = 'professional',
  disableDirectActions = false,
) => ({
  p: ({ node, className, children, ...props }: any) => (
    <p className="my-[16px] first:mt-0 last:mb-0 leading-[24px] dark:text-claude-darkText text-claude-text" {...props}>
      {children}
    </p>
  ),
  strong: ({ node, className, children, ...props }: any) => (
    <strong className="font-semibold dark:text-claude-darkText text-claude-text" {...props}>
      {children}
    </strong>
  ),
  h1: ({ node, className, children, ...props }: any) => (
    <h1 className="text-[21px] leading-[30px] font-bold mt-[32px] mb-[16px] first:mt-0 dark:text-claude-darkText text-claude-text" {...props}>
      {children}
    </h1>
  ),
  h2: ({ node, className, children, ...props }: any) => (
    <h2 className="text-[19px] leading-[28px] font-bold mt-[32px] mb-[16px] first:mt-0 dark:text-claude-darkText text-claude-text" {...props}>
      {children}
    </h2>
  ),
  h3: ({ node, className, children, ...props }: any) => (
    <h3 className="text-[18px] leading-[26px] font-bold mt-[32px] mb-[16px] first:mt-0 dark:text-claude-darkText text-claude-text" {...props}>
      {children}
    </h3>
  ),
  ul: ({ node, className, children, ...props }: any) => (
    <ul className="list-disc pl-[18px] my-[16px] dark:text-claude-darkText text-claude-text" {...props}>
      {children}
    </ul>
  ),
  ol: ({ node, className, children, ...props }: any) => (
    <ol className="list-decimal pl-[18px] my-[16px] dark:text-claude-darkText text-claude-text" {...props}>
      {children}
    </ol>
  ),
  li: ({ node, className, children, ...props }: any) => (
    <li className="mt-[6px] first:mt-0 leading-[24px] [&>p]:my-[8px] dark:text-claude-darkText text-claude-text" {...props}>
      {children}
    </li>
  ),
  blockquote: ({ node, className, children, ...props }: any) => (
    <blockquote className="border-l-2 border-claude-accent pl-[14px] my-1 dark:bg-claude-darkSurface/30 bg-claude-surfaceHover/30 rounded-r-lg dark:text-claude-darkText text-claude-text" {...props}>
      {children}
    </blockquote>
  ),
  code: (codeProps: any) => <CodeBlock {...codeProps} disableDirectActions={disableDirectActions} />,
  table: ({ node, className, children, ...props }: any) => (
    <div className="my-4 overflow-x-auto rounded-xl border dark:border-claude-darkBorder border-claude-border">
      <table className="border-collapse w-full" {...props}>
        {children}
      </table>
    </div>
  ),
  thead: ({ node, className, children, ...props }: any) => (
    <thead className="dark:bg-claude-darkSurface bg-claude-surfaceHover" {...props}>
      {children}
    </thead>
  ),
  tbody: ({ node, className, children, ...props }: any) => (
    <tbody className="divide-y dark:divide-claude-darkBorder divide-claude-border" {...props}>
      {children}
    </tbody>
  ),
  tr: ({ node, className, children, ...props }: any) => (
    <tr className="divide-x dark:divide-claude-darkBorder divide-claude-border" {...props}>
      {children}
    </tr>
  ),
  th: ({ node, className, children, ...props }: any) => (
    <th className="px-[16px] py-[10px] text-left font-semibold dark:text-claude-darkText text-claude-text" {...props}>
      {children}
    </th>
  ),
  td: ({ node, className, children, ...props }: any) => (
    <td className="px-[16px] py-[10px] dark:text-claude-darkText text-claude-text" {...props}>
      {children}
    </td>
  ),
  img: ({ node, className, src, alt, ...props }: any) => {
    // Inline Twemoji swap (emojiImages prop): the remarkTwemoji plugin emits
    // image nodes pointing at the bundled assets; those render as inline
    // text-scale glyphs, not block images (Twemoji 14.0.2, CC-BY 4.0 — see
    // chat/twemoji.ts).
    if (typeof src === 'string' && isTwemojiAssetUrl(src)) {
      return (
        // my-0: assistant bubbles (and any other surface) wrap this content in
        // typography's `prose`, whose img rule paints margin-top/bottom
        // (~1.7em) on EVERY image — on an inline glyph that margin shoved the
        // emoji visibly above the text baseline (reported 2026-11-03). The
        // inline twemoji is text-height and carries its own alignment; block
        // margins must stay at zero.
        <img
          src={src}
          alt={alt}
          draggable={false}
          className="my-0 inline-block h-[1.25em] w-[1.25em] align-[-0.2em] mx-[0.06em]"
        />
      );
    }
    // `![name](metaapp://<pin>)` is the Bot's "show this app here" form; the
    // link form keeps opening the Bot Browser. Assistant mode renders the app
    // in place, every other surface degrades to the same Bot Browser link so
    // the destination is never a broken image.
    const embed = parseMetaAppEmbedUri(src);
    if (embed) {
      const caption = typeof alt === 'string' ? alt.trim() : '';
      if (chatExperienceMode === 'assistant') {
        return <InlineMetaAppBlock uri={embed.uri} title={caption} />;
      }
      const openUri = onOpenBotBrowserUri ?? ((uri: string) => {
        window.dispatchEvent(new CustomEvent('botBrowser:openUri', { detail: { uri } }));
      });
      return (
        <a
          href={embed.uri}
          onClick={(e: React.MouseEvent<HTMLAnchorElement>) => {
            e.preventDefault();
            openUri(embed.uri);
          }}
          className="text-claude-accent hover:text-claude-accentHover underline decoration-claude-accent/50 hover:decoration-claude-accent transition-colors cursor-pointer break-all"
          title={embed.uri}
        >
          {caption || embed.uri}
        </a>
      );
    }
    return <img className="max-w-full h-auto rounded-xl my-4" src={src} alt={alt} {...props} />;
  },
  hr: ({ node, ...props }: any) => (
    <hr className="my-[32px] dark:border-claude-darkBorder border-claude-border" {...props} />
  ),
  a: ({ node, href, className, children, ...props }: any) => {
    if (typeof href === 'string' && href.startsWith('#artifact-')) {
      return null;
    }

    const hrefValue = typeof href === 'string' ? href.trim() : '';

    // In-app session deep links jump straight to the referenced CoWork
    // conversation via the shared sessionDeepLink helper (the app-wide
    // 'cowork:viewSession' DOM event, handler in App.tsx) — they never leave
    // the app. Both shapes parse: the daily report's idbots://session/<id>
    // and the bare IDBots://<id> form the app itself emits everywhere.
    // Unrecognised idbots:// shapes are a no-op with a warning.
    if (hrefValue && getHrefProtocol(hrefValue) === 'idbots') {
      const sessionId = parseIdbotsSessionUri(hrefValue);
      const handleIdbotsClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
        e.preventDefault();
        if (!sessionId) {
          console.warn('Unsupported idbots:// link:', hrefValue);
          return;
        }
        dispatchViewSession(sessionId);
      };
      return (
        <a
          href={hrefValue}
          onClick={handleIdbotsClick}
          className="text-claude-accent hover:text-claude-accentHover underline decoration-claude-accent/50 hover:decoration-claude-accent transition-colors cursor-pointer break-all"
          title={hrefValue}
          {...props}
        >
          {children}
        </a>
      );
    }

    // Agent Internet URIs (metaid://, metaapp://, map://, metafile://, …) open
    // inside the Bot Browser. Without an explicit opener, fall back to the
    // app-wide DOM event so this works in every markdown surface.
    if (hrefValue && isBotBrowserUri(hrefValue)) {
      const openUri = onOpenBotBrowserUri ?? ((uri: string) => {
        window.dispatchEvent(new CustomEvent('botBrowser:openUri', { detail: { uri } }));
      });
      const handleUriClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
        e.preventDefault();
        openUri(hrefValue);
      };
      return (
        <a
          href={hrefValue}
          onClick={handleUriClick}
          className="text-claude-accent hover:text-claude-accentHover underline decoration-claude-accent/50 hover:decoration-claude-accent transition-colors cursor-pointer break-all"
          title={hrefValue}
          {...props}
        >
          {children}
        </a>
      );
    }

    const isExternalLink = !!hrefValue && isExternalHref(hrefValue);
    const linkText = Array.isArray(children) ? children.join('') : String(children ?? '');
    const resolvedPath = hrefValue && !isExternalLink && resolveLocalFilePath
      ? resolveLocalFilePath(hrefValue, linkText)
      : null;
    const isLocalFilePath = !!hrefValue && !isExternalLink && (resolvedPath || isLikelyLocalFilePath(hrefValue));

    if (isLocalFilePath) {
      const rawPath = resolvedPath
        ?? stripFileProtocol(stripHashAndQuery(hrefValue));
      const decodedPath = safeDecodeURIComponent(rawPath);
      const filePath = decodedPath || rawPath;

      const handleClick = async (e: React.MouseEvent) => {
        e.preventDefault();
        // Surfaces may intercept local file opens (e.g. the cowork markdown
        // viewer sidebar); a true return means the click was handled.
        if (onOpenLocalFile?.(filePath, e) === true) {
          return;
        }
        const anchor = e.currentTarget as HTMLAnchorElement;
        try {
          const result = await window.electron.shell.openPath(filePath);
          if (result?.success) {
            return;
          }

          const fallbackPath = findFallbackPathFromContext(
            anchor,
            linkText,
            resolveLocalFilePath
          );
          if (fallbackPath) {
            const fallbackResult = await window.electron.shell.openPath(fallbackPath);
            if (!fallbackResult?.success) {
              console.error('Failed to open file (fallback):', fallbackPath, fallbackResult?.error);
            }
          } else {
            console.error('Failed to open file:', filePath, result?.error);
          }
        } catch (error) {
          console.error('Failed to open file:', filePath, error);
        }
      };

      // Assistant mode: a link to a local HTML report is the turn's
      // deliverable, not an ordinary file reference — render it inline as a
      // full-width block (sandboxed srcdoc iframe, content-height tracking,
      // view-source + export actions) so the report reads inside the chat
      // instead of behind a card click. Professional mode keeps the inline
      // link; a read failure degrades the block back to the report card.
      if (chatExperienceMode === 'assistant' && HTML_FILE_RE.test(filePath)) {
        return (
          <InlineHtmlReportBlock
            filePath={filePath}
            displayName={linkText}
            onOpenInSidePanel={onOpenLocalFile}
          />
        );
      }

      // F-11: in the mobile shell a container path like
      // /data/workspace/report.docx is not openable — the file:// href is a
      // dead link and the shell.openPath sign-then-window.open path is
      // popup-blocked after the async sign. Render a same-origin signed
      // download anchor instead (native click, cookie auth, no popups).
      if (isMobileBridgeRuntime()) {
        return (
          <MobileFileLink
            filePath={filePath}
            isDirectory={looksLikeDirectory(filePath)}
            onOpen={onOpenLocalFile}
          >
            {children}
          </MobileFileLink>
        );
      }

      return (
        <LocalFileLink
          filePath={filePath}
          isDirectory={looksLikeDirectory(filePath)}
          className="text-claude-accent hover:text-claude-accentHover underline decoration-claude-accent/50 hover:decoration-claude-accent transition-colors cursor-pointer inline-flex items-center gap-1"
          title={filePath}
          href={buildLocalFileUrl(filePath)}
          onOpen={(_path, event) => handleClick(event)}
        >
          {children}
        </LocalFileLink>
      );
    }

    if (isExternalLink) {
      const handleExternalClick = async (e: React.MouseEvent<HTMLAnchorElement>) => {
        const openExternal = (window as any)?.electron?.shell?.openExternal;
        if (typeof openExternal !== 'function') {
          return;
        }

        e.preventDefault();
        const opened = await openExternalViaDefaultBrowser(hrefValue);
        if (!opened) {
          openExternalViaAnchorFallback(hrefValue);
        }
      };

      return (
        <a
          href={hrefValue}
          target="_blank"
          rel="noopener noreferrer"
          onClick={handleExternalClick}
          className="text-claude-accent hover:text-claude-accentHover underline decoration-claude-accent/50 hover:decoration-claude-accent transition-colors"
          {...props}
        >
          {children}
        </a>
      );
    }

    return (
      <a
        href={hrefValue}
        target="_blank"
        rel="noopener noreferrer"
        className="text-claude-accent hover:text-claude-accentHover underline decoration-claude-accent/50 hover:decoration-claude-accent transition-colors"
        {...props}
      >
        {children}
      </a>
    );
  },
});

interface MarkdownContentProps {
  content: string;
  className?: string;
  /** Compact typography for narrow surfaces (e.g. the Bot Browser side panel). */
  compact?: boolean;
  /** When set, metaid:// metaapp:// map:// metafile:// preview-metaapp:// links call this instead of navigating. */
  onOpenBotBrowserUri?: (uri: string) => void;
  resolveLocalFilePath?: (href: string, text: string) => string | null;
  /** Intercept local file link clicks; return true to suppress the default shell.openPath. */
  onOpenLocalFile?: (filePath: string, event: React.MouseEvent) => boolean | void;
  /**
   * Render catalog emoji as inline Twemoji images (bundled assets, display
   * only). Opt-in: chat message bubbles turn it on; other markdown surfaces
   * keep platform font glyphs.
   */
  emojiImages?: boolean;
  /** Chat surface mode; 'assistant' renders local HTML report links as inline
   * blocks (falling back to cards when the file cannot be read).
   * Defaults to 'professional' (plain inline links). */
  chatExperienceMode?: ChatExperienceMode;
  /** When true, freezes completed top-level prefix blocks so only the active tail re-parses per frame. */
  isStreaming?: boolean;
  /** Disable 1-click IPC / composer write actions on cards rendered in untrusted surfaces (A2A, group chat, surf reports, document viewers). */
  disableDirectActions?: boolean;
}

const MemoizedMarkdownBlock = React.memo(({
  content,
  remarkPlugins,
  components,
}: {
  content: string;
  remarkPlugins: never[];
  components: ReturnType<typeof createMarkdownComponents>;
}) => (
  <ReactMarkdown
    remarkPlugins={remarkPlugins}
    urlTransform={safeUrlTransform}
    components={components}
  >
    {content}
  </ReactMarkdown>
));

const MarkdownContent = React.memo(({
  content,
  className = '',
  compact = false,
  onOpenBotBrowserUri: explicitBrowser,
  resolveLocalFilePath,
  onOpenLocalFile,
  chatExperienceMode = 'professional',
  emojiImages = false,
  isStreaming = false,
  disableDirectActions = false,
}: MarkdownContentProps) => {
  const workbenchLink = useWorkbenchLink();
  const onOpenBotBrowserUri = explicitBrowser ?? workbenchLink;
  const components = useMemo(
    () => createMarkdownComponents(resolveLocalFilePath, onOpenBotBrowserUri, onOpenLocalFile, chatExperienceMode, disableDirectActions),
    [resolveLocalFilePath, onOpenBotBrowserUri, onOpenLocalFile, chatExperienceMode, disableDirectActions]
  );
  const remarkPlugins = useMemo(
    () => (emojiImages
      ? [[remarkGfm, { singleTilde: false }], remarkTwemoji] as never[]
      : [[remarkGfm, { singleTilde: false }]] as never[]),
    [emojiImages]
  );
  const normalizedContent = useMemo(
    // groupAdjacentNftCardFences merges runs of ≥2 adjacent nft-card fences
    // (blank lines only between them) into nft-card-group fences; everything
    // else — including non-adjacent single fences — passes through verbatim.
    () => groupAdjacentNftCardFences(encodeFileUrlsInMarkdown(linkifyAgentInternetUris(content))),
    [content]
  );
  const streamingSplit = useMemo(
    () => (isStreaming ? splitStreamingMarkdownBlocks(normalizedContent) : null),
    [isStreaming, normalizedContent]
  );
  if (streamingSplit && streamingSplit.settledBlocks.length > 0) {
    return (
      <div className={`markdown-content ${compact ? 'text-[13px] leading-5' : 'text-[14px] leading-[24px]'} ${className}`}>
        {streamingSplit.settledBlocks.map((block, index) => (
          <MemoizedMarkdownBlock
            key={index}
            content={block}
            remarkPlugins={remarkPlugins}
            components={components}
          />
        ))}
        {streamingSplit.activeTail ? (
          <MemoizedMarkdownBlock
            content={streamingSplit.activeTail}
            remarkPlugins={remarkPlugins}
            components={components}
          />
        ) : null}
      </div>
    );
  }
  return (
    <div className={`markdown-content ${compact ? 'text-[13px] leading-5' : 'text-[14px] leading-[24px]'} ${className}`}>
      <ReactMarkdown
        // singleTilde: false — bot output uses `~` as a range separator
        // ("一周 1~3 次，单次 100~300 元"), which GFM would otherwise pair into
        // a false strikethrough. Real strikethrough (~~text~~) keeps working.
        remarkPlugins={remarkPlugins}
        urlTransform={safeUrlTransform}
        components={components}
      >
        {normalizedContent}
      </ReactMarkdown>
    </div>
  );
});

export default MarkdownContent;
