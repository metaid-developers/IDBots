import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  getElectronDevBuildStatus,
  waitForElectronDevBuild,
} from '../scripts/wait-electron-dev-build.mjs';

const require = createRequire(import.meta.url);
const {
  DEV_BUILD_MARKER_FILE,
  createElectronDevBuildTracker,
} = require('../scripts/electron-dev-build-marker.cjs');

const pendingDirs = [];
afterEach(() => {
  for (const dir of pendingDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort Windows cleanup */ }
  }
});

const makeTempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-electron-build-'));
  pendingDirs.push(dir);
  return dir;
};

test('electron dev build status waits for the hashed main bundle to parse', () => {
  const distDir = makeTempDir();
  fs.writeFileSync(path.join(distDir, 'main.js'), '"use strict";\nrequire("./main-test.js");\n');
  fs.writeFileSync(path.join(distDir, 'preload.js'), '"use strict";\n');
  fs.writeFileSync(path.join(distDir, 'main-test.js'), '"use strict";\nfunction broken() {\n');

  const partial = getElectronDevBuildStatus(distDir);
  assert.equal(partial.ready, false);
  assert.match(partial.reason, /not parseable/);

  fs.writeFileSync(path.join(distDir, 'main-test.js'), '"use strict";\nfunction complete() { return 1; }\n');
  const complete = getElectronDevBuildStatus(distDir);
  assert.equal(complete.ready, true);
});

test('electron dev build status accepts a direct main bundle', () => {
  const distDir = makeTempDir();
  fs.writeFileSync(path.join(distDir, 'main.js'), '"use strict";\nfunction complete() { return 1; }\n');
  fs.writeFileSync(path.join(distDir, 'preload.js'), '"use strict";\n');

  const complete = getElectronDevBuildStatus(distDir);
  assert.equal(complete.ready, true);
});

test('electron dev build status rejects empty 0-byte or whitespace-only bundles', () => {
  const distDir = makeTempDir();
  fs.writeFileSync(path.join(distDir, 'main.js'), '"use strict";\nrequire("./main-abc.js");\n');
  fs.writeFileSync(path.join(distDir, 'preload.js'), '"use strict";\n');

  // Reproduces the Rollup write race where `main-<hash>.js` is opened/truncated at
  // 0 bytes while `main.js` (~200 B) has already finished writing. `new Function("")`
  // succeeds, so empty files must be explicitly rejected.
  fs.writeFileSync(path.join(distDir, 'main-abc.js'), '');
  const emptyChunk = getElectronDevBuildStatus(distDir);
  assert.equal(emptyChunk.ready, false);
  assert.match(emptyChunk.reason, /empty/);

  fs.writeFileSync(path.join(distDir, 'main-abc.js'), '   \n\t  ');
  const whitespaceChunk = getElectronDevBuildStatus(distDir);
  assert.equal(whitespaceChunk.ready, false);
  assert.match(whitespaceChunk.reason, /empty/);

  fs.writeFileSync(path.join(distDir, 'main-abc.js'), '"use strict";\nmodule.exports = 1;\n');
  fs.writeFileSync(path.join(distDir, 'preload.js'), '');
  const emptyPreload = getElectronDevBuildStatus(distDir);
  assert.equal(emptyPreload.ready, false);
  assert.match(emptyPreload.reason, /empty/);

  fs.writeFileSync(path.join(distDir, 'preload.js'), '"use strict";\n');
  fs.writeFileSync(path.join(distDir, 'main.js'), '');
  const emptyMain = getElectronDevBuildStatus(distDir);
  assert.equal(emptyMain.ready, false);
  assert.match(emptyMain.reason, /empty/);
});

test('dev build tracker gates readiness on both main and preload writeBundle completion', () => {
  const distDir = makeTempDir();
  // Pre-seed stale valid files from a prior run (as in electron:dev:dsh).
  fs.writeFileSync(path.join(distDir, 'main.js'), '"use strict";\nrequire("./main-old.js");\n');
  fs.writeFileSync(path.join(distDir, 'main-old.js'), '"use strict";\nfunction oldMain() { return 0; }\n');
  fs.writeFileSync(path.join(distDir, 'preload.js'), '"use strict";\nfunction oldPreload() { return 0; }\n');

  const tracker = createElectronDevBuildTracker({
    outDir: distDir,
    entries: ['main', 'preload'],
  });
  const [servePlugin] = tracker.createServerPlugins();
  const mainPlugin = tracker.createEntryPlugin('main');
  const preloadPlugin = tracker.createEntryPlugin('preload');

  // configureServer runs before Vite listens; stale files must NOT look ready.
  servePlugin.configureServer();
  const afterServerStart = getElectronDevBuildStatus(distDir);
  assert.equal(afterServerStart.ready, false);
  assert.match(afterServerStart.reason, /Waiting for Vite Electron build \(main, preload\)/);

  // Preload finishes first; main is still building.
  preloadPlugin.buildStart();
  fs.writeFileSync(path.join(distDir, 'preload.js'), '"use strict";\nfunction freshPreload() { return 1; }\n');
  preloadPlugin.writeBundle(
    { dir: distDir },
    { 'preload.js': { type: 'chunk', fileName: 'preload.js' } },
  );

  const afterPreloadOnly = getElectronDevBuildStatus(distDir);
  assert.equal(afterPreloadOnly.ready, false);
  assert.match(afterPreloadOnly.reason, /Waiting for Vite Electron build \(main\)/);

  // Main starts writing files in parallel; even if `main.js` and a syntactically
  // valid prefix of `main-new.js` exist on disk, `writeBundle` has not fired yet.
  mainPlugin.buildStart();
  fs.writeFileSync(path.join(distDir, 'main.js'), '"use strict";\nrequire("./main-new.js");\n');
  fs.writeFileSync(path.join(distDir, 'main-new.js'), '"use strict";\nvar partialButValid = 1;\n');
  const midMainWrite = getElectronDevBuildStatus(distDir);
  assert.equal(midMainWrite.ready, false);
  assert.match(midMainWrite.reason, /Waiting for Vite Electron build \(main\)/);

  // Rollup finishes writing all main chunks and invokes writeBundle.
  fs.writeFileSync(
    path.join(distDir, 'main-new.js'),
    '"use strict";\nfunction fullMain() { return require("./chunk-helper.js"); }\n',
  );
  fs.writeFileSync(path.join(distDir, 'chunk-helper.js'), '"use strict";\nmodule.exports = 42;\n');
  mainPlugin.writeBundle(
    { dir: distDir },
    {
      'main.js': { type: 'chunk', fileName: 'main.js' },
      'main-new.js': { type: 'chunk', fileName: 'main-new.js' },
      'chunk-helper.js': { type: 'chunk', fileName: 'chunk-helper.js' },
      'main-new.js.map': { type: 'asset', fileName: 'main-new.js.map' },
    },
  );

  const readyStatus = getElectronDevBuildStatus(distDir);
  assert.equal(readyStatus.ready, true);

  // Truncating a recorded chunk invalidates readiness via byte-size mismatch.
  fs.writeFileSync(path.join(distDir, 'main-new.js'), '"use strict";\n');
  const sizeMismatch = getElectronDevBuildStatus(distDir);
  assert.equal(sizeMismatch.ready, false);
  assert.match(sizeMismatch.reason, /size mismatch/);

  // A subsequent watch rebuild resets status to building until writeBundle runs again.
  mainPlugin.buildStart();
  const rebuilding = getElectronDevBuildStatus(distDir);
  assert.equal(rebuilding.ready, false);
  assert.match(rebuilding.reason, /Waiting for Vite Electron build \(main\)/);

  // A build error surfaces clearly instead of looking ready.
  mainPlugin.buildEnd(new Error('Simulated TS syntax error'));
  const failed = getElectronDevBuildStatus(distDir);
  assert.equal(failed.ready, false);
  assert.match(failed.reason, /Vite Electron build failed \(main\): Simulated TS syntax error/);
});

test('production build plugins do not emit dev markers and clean stale markers', () => {
  const distDir = makeTempDir();
  const markerPath = path.join(distDir, DEV_BUILD_MARKER_FILE);
  fs.writeFileSync(markerPath, JSON.stringify({ status: 'ready' }));

  const tracker = createElectronDevBuildTracker({
    outDir: distDir,
    entries: ['main', 'preload'],
  });
  const [, buildCleanupPlugin] = tracker.createServerPlugins();
  const mainPlugin = tracker.createEntryPlugin('main');

  buildCleanupPlugin.buildStart();
  assert.equal(fs.existsSync(markerPath), false);

  // Entry hooks stay inert outside serve mode (`vite build`).
  fs.writeFileSync(path.join(distDir, 'main.js'), '"use strict";\n');
  mainPlugin.buildStart();
  mainPlugin.writeBundle({ dir: distDir }, { 'main.js': { type: 'chunk', fileName: 'main.js' } });
  assert.equal(fs.existsSync(markerPath), false);
});

test('waitForElectronDevBuild resolves only after tracker marks both entries written', async () => {
  const distDir = makeTempDir();
  const tracker = createElectronDevBuildTracker({
    outDir: distDir,
    entries: ['main', 'preload'],
  });
  const [servePlugin] = tracker.createServerPlugins();
  const mainPlugin = tracker.createEntryPlugin('main');
  const preloadPlugin = tracker.createEntryPlugin('preload');

  servePlugin.configureServer();
  fs.writeFileSync(path.join(distDir, 'preload.js'), '"use strict";\nmodule.exports = {};\n');
  preloadPlugin.writeBundle({ dir: distDir }, { 'preload.js': { type: 'chunk', fileName: 'preload.js' } });

  let resolved = false;
  const waitPromise = waitForElectronDevBuild({
    distDir,
    intervalMs: 20,
    timeoutMs: 3000,
  }).then((status) => {
    resolved = true;
    return status;
  });

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(resolved, false, 'must stay pending while main bundle has not finished writeBundle');

  fs.writeFileSync(path.join(distDir, 'main.js'), '"use strict";\nrequire("./main-ready.js");\n');
  fs.writeFileSync(path.join(distDir, 'main-ready.js'), '"use strict";\nfunction ok() { return true; }\n');
  mainPlugin.writeBundle(
    { dir: distDir },
    {
      'main.js': { type: 'chunk', fileName: 'main.js' },
      'main-ready.js': { type: 'chunk', fileName: 'main-ready.js' },
    },
  );

  const status = await waitPromise;
  assert.equal(status.ready, true);
  assert.equal(resolved, true);
});

test('vite.config.ts and electron-builder.json wire the dev build marker cleanly', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const viteConfig = fs.readFileSync(path.join(repoRoot, 'vite.config.ts'), 'utf8');
  const builderConfig = JSON.parse(fs.readFileSync(path.join(repoRoot, 'electron-builder.json'), 'utf8'));

  assert.match(viteConfig, /createElectronDevBuildTracker/);
  assert.match(viteConfig, /createServerPlugins\(\)/);
  assert.match(viteConfig, /createEntryPlugin\('main'\)/);
  assert.match(viteConfig, /createEntryPlugin\('preload'\)/);
  assert.ok(
    (builderConfig.files || []).includes('!dist-electron/.electron-dev-build-ready*'),
    'electron-builder.json must exclude dev build readiness marker files from packaged builds',
  );
});
