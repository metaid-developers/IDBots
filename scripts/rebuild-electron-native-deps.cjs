#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * Native dependency check for the pnpm era.
 *
 * This step used to run `electron-builder install-app-deps`. electron-builder
 * 26 delegates that command to @electron/rebuild, whose prebuildify probe only
 * recognises files named `node.napi.node` / `electron.abi*.node`: it misses the
 * N-API prebuilds shipped as `bufferutil.node` and `utf-8-validate.node` and
 * falls through to node-gyp, which needs Visual Studio on the Windows signing
 * runner.
 *
 * The only native production dependencies are those two N-API modules
 * (ABI-stable across Node and Electron). pnpm install already ran their install
 * scripts through allowBuilds, and node-gyp-build loads the matching
 * `prebuilds/<platform>-<arch>/*.node` at runtime, so no rebuild is needed.
 * Keep `npmRebuild: false` in electron-builder.json so packaging skips the same
 * source rebuild; this step only verifies the prebuild for this platform.
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const platformArch = `${process.platform}-${process.arch}`;
const modules = ['bufferutil', 'utf-8-validate'];
const missing = [];

for (const name of modules) {
  const prebuildDir = path.join(root, 'node_modules', name, 'prebuilds', platformArch);
  let present = false;
  try {
    present = fs.readdirSync(prebuildDir).some((file) => file.endsWith('.node'));
  } catch {
    present = false;
  }
  if (!present) {
    missing.push(`${name} (prebuilds/${platformArch})`);
  }
}

if (missing.length > 0) {
  console.warn(
    `[rebuild-electron-native-deps] no N-API prebuild found for ${platformArch}: ${missing.join(', ')}. `
    + 'node-gyp-build will fall back to a source build on first require.'
  );
} else {
  console.log(`[rebuild-electron-native-deps] N-API prebuilds present for ${platformArch}: ${modules.join(', ')}`);
}
