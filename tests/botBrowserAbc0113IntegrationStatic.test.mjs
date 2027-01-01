import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

// Pins the Agent Browser Core v0.11.3 integration contract: the five direct
// ABC dependencies move together, both IDBots patches (core special-char URI
// handling and ui allow-forms/clipboard-write/local-preview/repaint) are
// re-issued against 0.11.3 while preserving 0.11.3's sandbox-free PDF iframe
// fix, the installed tree actually carries the patched core and renderer, the
// tab drag remains native to core, and viem 2.17.11 (upgraded in 0.11.3 to
// clear the ws Dependabot alerts) brings abitype 1.0.5.

const rootUrl = new URL('..', import.meta.url);

const readJson = (relativePath) =>
  JSON.parse(readFileSync(new URL(relativePath, rootUrl), 'utf8'));
const readText = (relativePath) =>
  readFileSync(new URL(relativePath, rootUrl), 'utf8').replace(/\r\n/g, '\n');

const ABC_DIRECT_DEPS = [
  '@openagentinternet/agent-browser-core',
  '@openagentinternet/agent-browser-host-contract',
  '@openagentinternet/agent-browser-name-resolvers',
  '@openagentinternet/agent-browser-renderers',
  '@openagentinternet/agent-browser-ui',
];
const ABC_ALL_PACKAGES = [...ABC_DIRECT_DEPS];
const PATCHED_UI_PACKAGE = '@openagentinternet/agent-browser-ui';
const PATCH_KEY = `${PATCHED_UI_PACKAGE}@0.11.3`;
const PATCHED_CORE_PACKAGE = '@openagentinternet/agent-browser-core';
const CORE_PATCH_KEY = `${PATCHED_CORE_PACKAGE}@0.11.3`;

test('all five direct ABC dependencies pin 0.11.3 in package.json', () => {
  const manifest = readJson('package.json');
  for (const name of ABC_DIRECT_DEPS) {
    assert.equal(manifest.dependencies?.[name], '0.11.3', `${name} must pin 0.11.3`);
  }
});

test('minimumReleaseAgeExclude lists 0.11.3 for every ABC package', () => {
  const workspaceYaml = readText('pnpm-workspace.yaml');
  for (const name of ABC_ALL_PACKAGES) {
    const entry = workspaceYaml
      .split('\n')
      .find((line) => line.trim().startsWith(`- '${name}@`));
    assert.ok(entry, `minimumReleaseAgeExclude must keep an entry for ${name}`);
    assert.ok(
      entry.includes('0.11.3'),
      `${name} exclusion expression must include 0.11.3`,
    );
  }
});

test('patchedDependencies re-issues the allow-forms patch against 0.11.3', () => {
  const workspaceYaml = readText('pnpm-workspace.yaml');
  // pnpm patch-commit may serialize the mapping in block or flow style, so
  // extract the patch path with a regex instead of line layout assumptions.
  const patchEntry = workspaceYaml.match(
    new RegExp(`'${PATCH_KEY.replace(/\./g, '\\.')}':\\s*(patches/[^'\\s}]+)`),
  );
  assert.ok(patchEntry, `patchedDependencies must key ${PATCH_KEY}`);
  assert.ok(
    !/agent-browser-ui@0\.11\.1/.test(workspaceYaml),
    'the stale 0.11.1 patchedDependencies key must be gone',
  );
  assert.ok(
    !/agent-browser-ui@0\.11\.0/.test(workspaceYaml),
    'the stale 0.11.0 patchedDependencies key must be gone',
  );
  assert.ok(
    !/agent-browser-ui@0\.10\./.test(workspaceYaml),
    'the stale 0.10.x patchedDependencies keys must be gone',
  );
  // The 0.11.2 keys are kept on purpose as the rollback target after the bump;
  // pnpm 11 only tolerates unused keys via allowUnusedPatches, so the flag
  // must stay.
  assert.ok(
    /'@openagentinternet\/agent-browser-ui@0\.11\.2':/.test(workspaceYaml),
    'the 0.11.2 UI rollback key must stay in patchedDependencies',
  );
  assert.ok(
    /'@openagentinternet\/agent-browser-core@0\.11\.2':/.test(workspaceYaml),
    'the 0.11.2 core rollback key must stay in patchedDependencies',
  );
  assert.ok(
    /^allowUnusedPatches:\s*true$/m.test(workspaceYaml),
    'allowUnusedPatches: true must stay while the 0.11.2 rollback keys are kept',
  );

  const patchFile = patchEntry[1];
  assert.ok(patchFile, 'patch entry must point at a patch file path');
  assert.ok(existsSync(new URL(`./${patchFile}`, rootUrl)), `patch file must exist: ${patchFile}`);

  const lockfile = readText('pnpm-lock.yaml');
  const hashMatch = lockfile.match(/'@openagentinternet\/agent-browser-ui@0\.11\.3': ([0-9a-f]{64})/);
  assert.ok(hashMatch, 'lockfile must register the 0.11.3 patch hash');
  // historical patch files stay in patches/, but the lockfile resolves 0.11.3 only.
  // Exception: the tolerated 0.11.2 rollback keys still record their hashes in the
  // patchedDependencies section, so ignore those hash lines before asserting.
  const lockfileWithoutPatchHashLines = lockfile
    .split('\n')
    .filter((line) => !/^\s*'@openagentinternet\/agent-browser-(?:ui|core)@\d+\.\d+\.\d+':\s*[0-9a-f]{64}\s*$/.test(line))
    .join('\n');
  assert.ok(
    !lockfileWithoutPatchHashLines.includes('agent-browser-ui@0.11.2'),
    'lockfile must not resolve agent-browser-ui 0.11.2 anywhere outside the rollback hash line',
  );
  assert.ok(
    !lockfileWithoutPatchHashLines.includes('agent-browser-ui@0.11.1'),
    'lockfile must not reference agent-browser-ui 0.11.1 anywhere',
  );
  assert.ok(
    !lockfileWithoutPatchHashLines.includes('agent-browser-ui@0.11.0'),
    'lockfile must not reference agent-browser-ui 0.11.0 anywhere',
  );
});

test('installed tree ships the five ABC packages at 0.11.3 and viem 2.17.11 / abitype 1.0.5', () => {
  for (const name of ABC_ALL_PACKAGES) {
    const pkg = readJson(`node_modules/${name}/package.json`);
    assert.equal(pkg.version, '0.11.3', `installed ${name} must be 0.11.3`);
  }
  const viem = readJson('node_modules/viem/package.json');
  assert.equal(viem.version, '2.17.11', 'agent-browser-name-resolvers@0.11.3 pins viem 2.17.11');
  const abitype = readJson('node_modules/abitype/package.json');
  assert.equal(abitype.version, '1.0.5', 'viem 2.17.11 resolves abitype 1.0.5');
});

test('installed agent-browser-ui renderer carries the allow-forms sandbox patch', () => {
  const uiRoot = 'node_modules/@openagentinternet/agent-browser-ui';
  const patchedFiles = [
    'dist/browser/app.js',
    'dist/browserClientScript.js',
    'dist/renderers.js',
    'dist-cjs/browser/app.js',
    'dist-cjs/browserClientScript.js',
    'dist-cjs/renderers.js',
  ];
  for (const file of patchedFiles) {
    const source = readText(`${uiRoot}/${file}`);
    assert.ok(
      source.includes('allow-scripts allow-downloads allow-forms'),
      `${file} must sandbox opaque frames with allow-forms`,
    );
    assert.ok(
      source.includes('allow-scripts allow-same-origin allow-downloads allow-forms'),
      `${file} must sandbox cross-origin frames with allow-forms`,
    );
  }
});

test('installed agent-browser-ui html-iframe delegates clipboard-write so preview copy buttons work', () => {
  // The html-iframe renders local previews (preview-file:// projection pages),
  // MetaApps and on-chain HTML documents from a cross-origin local preview
  // origin. Chromium's default clipboard-write permissions policy allowlist is
  // `self`, so navigator.clipboard.writeText() inside that frame throws
  // NotAllowedError ("blocked because of a permissions policy") unless the
  // iframe delegates clipboard-write. The ABC iframe template only delegated
  // autoplay; keep both on the frame.
  const uiRoot = 'node_modules/@openagentinternet/agent-browser-ui';
  for (const file of ['dist/browser/app.js', 'dist-cjs/browser/app.js']) {
    const source = readText(`${uiRoot}/${file}`);
    assert.ok(
      source.includes(`' allow="autoplay; clipboard-write"'`),
      `${file} must keep autoplay and add clipboard-write for MetaApp frames`,
    );
    assert.ok(
      source.includes(`' allow="clipboard-write"'`),
      `${file} must delegate clipboard-write to html-iframe content`,
    );
  }
  for (const file of ['dist/browserClientScript.js', 'dist-cjs/browserClientScript.js']) {
    assert.ok(
      readText(`${uiRoot}/${file}`).includes('allow="clipboard-write"></iframe>'),
      `${file} must delegate clipboard-write to html-iframe content`,
    );
  }
  for (const file of ['dist/renderers.js', 'dist-cjs/renderers.js']) {
    const source = readText(`${uiRoot}/${file}`);
    assert.ok(
      source.includes(`' allow="autoplay; clipboard-write"'`),
      `${file} must keep autoplay and add clipboard-write for MetaApp frames`,
    );
    assert.ok(
      source.includes(`' allow="clipboard-write"'`),
      `${file} must delegate clipboard-write to html-iframe content`,
    );
  }
});

test('the PDF viewer iframe omits sandbox only for trusted loopback URLs and sandboxes remote URLs (P0-C1)', () => {
  const uiRoot = 'node_modules/@openagentinternet/agent-browser-ui';
  for (const file of [
    'dist/browser/app.js',
    'dist/browserClientScript.js',
    'dist-cjs/browser/app.js',
    'dist-cjs/browserClientScript.js',
  ]) {
    const source = readText(`${uiRoot}/${file}`);
    assert.ok(
      source.includes('function isTrustedLocalPdfUrl('),
      `${file} must guard sandbox-free PDF rendering with isTrustedLocalPdfUrl`,
    );
    assert.ok(
      source.includes('sandbox="allow-downloads"'),
      `${file} must sandbox non-loopback PDF iframes with allow-downloads only`,
    );
    assert.ok(
      source.includes('class="browser-pdf"'),
      `${file} must still render the browser-pdf iframe`,
    );
  }
  for (const file of ['dist/renderers.js', 'dist-cjs/renderers.js']) {
    const source = readText(`${uiRoot}/${file}`);
    const pdfBranch = source.match(/if \(tag === 'iframe' && className === 'browser-pdf'\) \{[\s\S]*?\n\s*\}/)?.[0];
    assert.ok(pdfBranch, `${file} must contain the browser-pdf iframe branch`);
    assert.ok(
      pdfBranch.includes('127\\.0\\.0\\.1|localhost') && pdfBranch.includes('sandbox="allow-downloads"'),
      `${file} browser-pdf branch must omit sandbox only for loopback preview URLs and sandbox remote URLs`,
    );
    assert.ok(
      pdfBranch.includes('<iframe class="${className}"${pdfSandbox} src='),
      `${file} browser-pdf branch must render the guarded PDF iframe`,
    );
  }
});

test('installed agent-browser-ui ships native tab drag (the host injection layer is retired)', () => {
  // The host-side browserTabDragScript was removed in this bump; core must
  // carry the interaction itself: URI-keyed order persistence, the drag
  // handler wiring, and the pinned-segment clamp. Pinned against both dist
  // variants since they ship the same page source.
  const appFiles = [
    'node_modules/@openagentinternet/agent-browser-ui/dist/browser/app.js',
    'node_modules/@openagentinternet/agent-browser-ui/dist-cjs/browser/app.js',
  ];
  for (const file of appFiles) {
    const source = readText(file);
    assert.ok(
      source.includes("TAB_ORDER_STORAGE_KEY = 'agent-browser:tab-order'"),
      `${file} must persist tab order in the page's own localStorage`,
    );
    assert.ok(
      source.includes('function bindTabDrag()'),
      `${file} must wire the native dragstart/dragover/drop handlers`,
    );
    assert.ok(
      source.includes('function clampTabInsertIndex('),
      `${file} must clamp free tabs out of the pinned segment`,
    );
    assert.ok(
      source.includes('function isLocalPreviewNavigateHref('),
      `${file} must gate local-preview link navigation to local-preview tabs`,
    );
  }
});

test('patchedDependencies registers the 0.11.3 agent-browser-core special-char URI patch', () => {
  const workspaceYaml = readText('pnpm-workspace.yaml');
  const patchEntry = workspaceYaml.match(
    new RegExp(`'${CORE_PATCH_KEY.replace(/\./g, '\\.')}':\\s*(patches/[^'\\s}]+)`),
  );
  assert.ok(patchEntry, `patchedDependencies must key ${CORE_PATCH_KEY}`);
  const patchFile = patchEntry[1];
  assert.ok(existsSync(new URL(`./${patchFile}`, rootUrl)), `patch file must exist: ${patchFile}`);

  const lockfile = readText('pnpm-lock.yaml');
  const hashMatch = lockfile.match(/'@openagentinternet\/agent-browser-core@0\.11\.3': ([0-9a-f]{64})/);
  assert.ok(hashMatch, 'lockfile must register the 0.11.3 agent-browser-core patch hash');

  const coreRoot = 'node_modules/@openagentinternet/agent-browser-core';
  for (const variant of ['dist', 'dist-cjs']) {
    assert.match(
      readText(`${coreRoot}/${variant}/browser/previewFileUri.js`),
      /encodePreviewUriPath/,
      `${variant}/browser/previewFileUri.js must carry the special-char URI patch`,
    );
    assert.match(
      readText(`${coreRoot}/${variant}/browser/previewMetaAppUri.js`),
      /encodePreviewUriPath/,
      `${variant}/browser/previewMetaAppUri.js must carry the special-char URI patch`,
    );
    assert.match(
      readText(`${coreRoot}/${variant}/browser/previewHtml.js`),
      /preview-file\|preview-metaapp\|file/,
      `${variant}/browser/previewHtml.js must forward local preview internal links`,
    );
  }
});

test('P1-6: installed agent-browser-ui preserves buyerFeeSats and renders platform fee + total on nft.buy card', () => {
  const appFiles = [
    'node_modules/@openagentinternet/agent-browser-ui/dist/browser/app.js',
    'node_modules/@openagentinternet/agent-browser-ui/dist-cjs/browser/app.js',
  ];
  for (const file of appFiles) {
    const source = readText(file);
    assert.ok(
      source.includes('var buyerFeeSats = input.buyerFeeSats;')
      && source.includes('value.buyerFeeSats = buyerFeeSats;'),
      `${file} validateNftBuyParams must validate and preserve buyerFeeSats`,
    );
    assert.ok(
      source.includes("browserText('nftBuy.platformFee', 'Platform fee')")
      && source.includes("browserText('nftBuy.total', 'Total')"),
      `${file} nftBuyConfirmationHtml must render Platform fee and Total rows when buyerFeeSats > 0`,
    );
  }
});
