import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/**
 * Vite plugin for mobile builds (`vite.mobile.config.ts`):
 *
 * 1. Replaces the 430 KB desktop `src/renderer/services/i18n.ts` dictionary
 *    with a trimmed module containing ONLY the keys referenced by files
 *    reachable from the mobile entry points, backed by `mobileI18n`.
 * 2. Wraps heavy rare card/embed components imported by `MarkdownContent.tsx`
 *    (NFT/FT/Bridge/Escrow/Payment/Paybuzz/Token/MobilePage cards,
 *    InlineHtmlReportBlock, InlineMetaAppBlock, LocalFileLink) in `React.lazy`
 *    + `Suspense` virtual shims so they split out of the initial chat chunk
 *    while Desktop builds (`vite.config.ts`) and SSR tests remain untouched
 *    and synchronous.
 */

export const EXPLICIT_DYNAMIC_I18N_KEYS = [
  'assistantStatusSearchingLocal',
  'assistantStatusVerifyingDelivery',
  'coworkQuestionWizardSubmit',
  'coworkQuestionWizardNext',
];

const LAZY_MARKDOWN_CARD_SPECS = [
  { source: './chat/NftCard', target: 'src/renderer/components/chat/NftCard.tsx', namedExports: ['NftCardGroup'] },
  { source: './chat/NftCollectionCard', target: 'src/renderer/components/chat/NftCollectionCard.tsx' },
  { source: './chat/NftListingCard', target: 'src/renderer/components/chat/NftListingCard.tsx' },
  { source: './chat/NftFillCard', target: 'src/renderer/components/chat/NftFillCard.tsx' },
  { source: './chat/NftMyListingsCard', target: 'src/renderer/components/chat/NftMyListingsCard.tsx' },
  { source: './chat/NftPortfolioCard', target: 'src/renderer/components/chat/NftPortfolioCard.tsx' },
  { source: './chat/NftSwapCard', target: 'src/renderer/components/chat/NftSwapCard.tsx' },
  { source: './chat/NftActionCard', target: 'src/renderer/components/chat/NftActionCard.tsx' },
  { source: './chat/NftNegotiateCard', target: 'src/renderer/components/chat/NftNegotiateCard.tsx' },
  { source: './chat/PaymentCard', target: 'src/renderer/components/chat/PaymentCard.tsx' },
  { source: './chat/EscrowCard', target: 'src/renderer/components/chat/EscrowCard.tsx' },
  { source: './chat/FtQuoteCard', target: 'src/renderer/components/chat/FtQuoteCard.tsx' },
  { source: './chat/FtOrderCard', target: 'src/renderer/components/chat/FtOrderCard.tsx' },
  { source: './chat/FtOrderBookCard', target: 'src/renderer/components/chat/FtOrderBookCard.tsx' },
  { source: './chat/FtFillCard', target: 'src/renderer/components/chat/FtFillCard.tsx' },
  { source: './chat/FtMyOrdersCard', target: 'src/renderer/components/chat/FtMyOrdersCard.tsx' },
  { source: './chat/FtPortfolioCard', target: 'src/renderer/components/chat/FtPortfolioCard.tsx' },
  { source: './chat/FtBridgeCard', target: 'src/renderer/components/chat/FtBridgeCard.tsx' },
  { source: './chat/AssetBridgeCard', target: 'src/renderer/components/chat/AssetBridgeCard.tsx' },
  { source: './chat/AssetBridgeNoticeCard', target: 'src/renderer/components/chat/AssetBridgeNoticeCard.tsx' },
  { source: './chat/FtActionCard', target: 'src/renderer/components/chat/FtActionCard.tsx' },
  { source: './chat/MobilePageCard', target: 'src/renderer/components/chat/MobilePageCard.tsx' },
  { source: './chat/PaybuzzCard', target: 'src/renderer/components/chat/PaybuzzCard.tsx' },
  { source: './chat/TokenCard', target: 'src/renderer/components/chat/TokenCard.tsx' },
  { source: './cowork/InlineHtmlReportBlock', target: 'src/renderer/components/cowork/InlineHtmlReportBlock.tsx' },
  { source: './cowork/InlineMetaAppBlock', target: 'src/renderer/components/cowork/InlineMetaAppBlock.tsx' },
  { source: './ui/LocalFileLink', target: 'src/renderer/components/ui/LocalFileLink.tsx' },
];

function buildLazyCardWrapperCode(absTarget, namedExports = []) {
  const targetLit = JSON.stringify(absTarget.replace(/\\/g, '/'));
  const lines = [
    `import React, { lazy, Suspense } from 'react';`,
    `const LazyDefault = lazy(() => import(${targetLit}));`,
    `export default function MobileLazyDefault(props) {`,
    `  return React.createElement(Suspense, { fallback: null }, React.createElement(LazyDefault, props));`,
    `}`,
  ];
  for (const name of namedExports) {
    lines.push(
      `const Lazy_${name} = lazy(() => import(${targetLit}).then((m) => ({ default: m.${name} })));`,
      `export function ${name}(props) {`,
      `  return React.createElement(Suspense, { fallback: null }, React.createElement(Lazy_${name}, props));`,
      `}`,
    );
  }
  return lines.join('\n') + '\n';
}

function resolveLocalImport(repoRoot, fromFile, spec) {
  let base;
  if (spec.startsWith('@/')) {
    base = path.join(repoRoot, 'src/renderer', spec.slice(2));
  } else if (spec.startsWith('.')) {
    base = path.resolve(path.dirname(fromFile), spec);
  } else {
    return null;
  }
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

export function collectMobileRendererI18nUsage(repoRoot) {
  const i18nFile = path.resolve(repoRoot, 'src/renderer/services/i18n.ts');
  const entries = [
    path.resolve(repoRoot, 'src/mobile/app/main.tsx'),
    path.resolve(repoRoot, 'src/mobile/login/main.tsx'),
  ].filter((entry) => fs.existsSync(entry));

  const visited = new Set();
  const queue = [...entries];
  const importers = new Set();
  const importRe =
    /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

  while (queue.length > 0) {
    const file = queue.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    const source = fs.readFileSync(file, 'utf8');
    importRe.lastIndex = 0;
    let match;
    while ((match = importRe.exec(source)) !== null) {
      const spec = match[1] || match[2];
      if (!spec) continue;
      const resolved = resolveLocalImport(repoRoot, file, spec);
      if (!resolved) continue;
      if (resolved === i18nFile) {
        importers.add(file);
        continue;
      }
      if (!visited.has(resolved)) queue.push(resolved);
    }
  }

  const keys = new Set(EXPLICIT_DYNAMIC_I18N_KEYS);
  const unhandledDynamicCalls = [];

  for (const file of [...importers].sort()) {
    const source = fs.readFileSync(file, 'utf8');
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');

    for (const m of source.matchAll(/i18nService\.t\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      keys.add(m[1]);
    }
    for (const m of source.matchAll(/i18nService\.tIn\([^,]+,\s*['"]([^'"]+)['"]\s*\)/g)) {
      keys.add(m[1]);
    }
    if (/const\s+t\s*=\s*\([^)]*\)\s*=>\s*i18nService\.t/.test(source)) {
      for (const m of source.matchAll(/\bt\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        keys.add(m[1]);
      }
    }

    const keyMapNames = new Set();
    const mapDeclRe = /const\s+([A-Z0-9_]*KEYS?)\b[^=]*=\s*\{([\s\S]*?)\};/g;
    let mapMatch;
    while ((mapMatch = mapDeclRe.exec(source)) !== null) {
      keyMapNames.add(mapMatch[1]);
      for (const entryMatch of mapMatch[2].matchAll(/:\s*['"]([A-Za-z0-9_.-]+)['"]/g)) {
        if (!entryMatch[1].startsWith('mobile.')) {
          keys.add(entryMatch[1]);
        }
      }
    }

    for (const m of source.matchAll(/i18nService\.(t|tIn)\(([^)]+)\)/g)) {
      const arg = m[2].trim();
      const isLiteral =
        m[1] === 't'
          ? /^['"][^'"]+['"]$/.test(arg)
          : /,\s*['"][^'"]+['"]$/.test(arg);
      if (isLiteral) continue;

      const knownMapLookup = [...keyMapNames].some((name) => arg.startsWith(`${name}[`));
      const isLocalWrapper = arg === 'key' && /const\s+t\s*=\s*\(key:\s*string\)\s*=>\s*i18nService\.t\(key\)/.test(source);
      const isKnownDynamic =
        arg === 'activityKey' ||
        arg === "isLastStep ? 'coworkQuestionWizardSubmit' : 'coworkQuestionWizardNext'";

      if (!knownMapLookup && !isLocalWrapper && !isKnownDynamic) {
        unhandledDynamicCalls.push({ file: rel, call: m[0] });
      }
    }
  }

  return {
    importers: [...importers].sort(),
    keys: [...keys].sort(),
    unhandledDynamicCalls,
  };
}

function readStringLiteralNode(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = readStringLiteralNode(node.left);
    const right = readStringLiteralNode(node.right);
    if (left !== null && right !== null) return left + right;
  }
  return null;
}

function propertyNameText(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

export function extractRendererI18nSubset(i18nSource, keys) {
  const wanted = new Set(keys);
  const sf = ts.createSourceFile('i18n.ts', i18nSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  let translationsObj = null;
  function visit(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'translations' &&
      node.initializer &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      translationsObj = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);

  if (!translationsObj) {
    throw new Error('[mobile-renderer-i18n] could not find `translations` object in src/renderer/services/i18n.ts');
  }

  const subset = { zh: {}, en: {} };
  for (const langProp of translationsObj.properties) {
    if (!ts.isPropertyAssignment(langProp)) continue;
    const lang = propertyNameText(langProp.name);
    if (lang !== 'zh' && lang !== 'en') continue;
    if (!ts.isObjectLiteralExpression(langProp.initializer)) continue;

    for (const entry of langProp.initializer.properties) {
      if (!ts.isPropertyAssignment(entry)) continue;
      const key = propertyNameText(entry.name);
      if (!key || !wanted.has(key)) continue;
      const val = readStringLiteralNode(entry.initializer);
      if (val !== null) {
        subset[lang][key] = val;
      }
    }
  }

  const missingEn = keys.filter((k) => subset.en[k] === undefined);
  const missingZh = keys.filter((k) => subset.zh[k] === undefined);
  return { subset, missingEn, missingZh };
}

export function buildTrimmedMobileRendererI18nCode(repoRoot) {
  const i18nPath = path.resolve(repoRoot, 'src/renderer/services/i18n.ts');
  const mobileI18nPath = path.resolve(repoRoot, 'src/mobile/i18n.ts').replace(/\\/g, '/');
  const i18nSource = fs.readFileSync(i18nPath, 'utf8');
  const usage = collectMobileRendererI18nUsage(repoRoot);
  const { subset } = extractRendererI18nSubset(i18nSource, usage.keys);

  return `// Auto-trimmed renderer i18n subset for mobile builds (${usage.keys.length} keys).
import { mobileI18n } from ${JSON.stringify(mobileI18nPath)};

const translations = ${JSON.stringify(subset)};

class MobileRendererI18nShim {
  constructor() {
    this.listeners = new Set();
    this.overrideLanguage = null;
    mobileI18n.subscribe(() => {
      this.overrideLanguage = null;
      this.listeners.forEach((listener) => listener());
    });
  }

  async initialize() {
    this.listeners.forEach((listener) => listener());
  }

  setLanguage(language) {
    const next = language === 'zh' ? 'zh' : 'en';
    const prev = this.getLanguage();
    this.overrideLanguage = next;
    if (prev !== next) {
      this.listeners.forEach((listener) => listener());
    }
  }

  getLanguage() {
    return this.overrideLanguage ?? mobileI18n.getLanguage();
  }

  t(key) {
    const lang = this.getLanguage();
    const translation = translations[lang]?.[key];
    if (!translation) {
      if (lang === 'en') return key;
      return translations.en[key] || key;
    }
    return translation;
  }

  tIn(language, key) {
    const translation = translations[language]?.[key];
    if (translation) return translation;
    return translations.en[key] ?? key;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export const i18nService = new MobileRendererI18nShim();
`;
}

export function mobileRendererI18nTrimPlugin(repoRoot) {
  const rendererI18nPath = path.resolve(repoRoot, 'src/renderer/services/i18n.ts').replace(/\\/g, '/');
  const markdownContentPath = path.resolve(repoRoot, 'src/renderer/components/MarkdownContent.tsx').replace(/\\/g, '/');

  const lazySourceToVirtualId = new Map();
  const virtualIdToCode = new Map();
  for (const spec of LAZY_MARKDOWN_CARD_SPECS) {
    const virtualId = `\0idbots-mobile-lazy:${spec.source}`;
    lazySourceToVirtualId.set(spec.source, virtualId);
    virtualIdToCode.set(
      virtualId,
      buildLazyCardWrapperCode(path.resolve(repoRoot, spec.target), spec.namedExports),
    );
  }

  let cachedCode = null;

  return {
    name: 'idbots-mobile-bundle-slimming',
    enforce: 'pre',
    resolveId(source, importer) {
      if (virtualIdToCode.has(source)) return source;
      if (!importer) return null;
      const normalizedImporter = importer.split('?')[0].replace(/\\/g, '/');
      if (normalizedImporter === markdownContentPath && lazySourceToVirtualId.has(source)) {
        return lazySourceToVirtualId.get(source);
      }
      return null;
    },
    load(id) {
      if (virtualIdToCode.has(id)) {
        return virtualIdToCode.get(id);
      }
      const normalizedId = id.split('?')[0].replace(/\\/g, '/');
      if (normalizedId !== rendererI18nPath) return null;
      if (cachedCode === null || process.env.NODE_ENV !== 'production') {
        cachedCode = buildTrimmedMobileRendererI18nCode(repoRoot);
      }
      return cachedCode;
    },
    handleHotUpdate(ctx) {
      const file = ctx.file.replace(/\\/g, '/');
      if (file === rendererI18nPath) {
        cachedCode = null;
      }
    },
  };
}
