#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { DEV_BUILD_MARKER_FILE } = require('./electron-dev-build-marker.cjs');

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_INTERVAL_MS = 250;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const checkBundleFile = (filePath, { expectedSize = null, missingLabel } = {}) => {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { ok: false, reason: `${missingLabel || path.basename(filePath)} is missing` };
  }

  if (!stat.isFile() || stat.size <= 0) {
    return { ok: false, reason: `${path.basename(filePath)} is empty` };
  }

  if (typeof expectedSize === 'number' && stat.size !== expectedSize) {
    return {
      ok: false,
      reason: `${path.basename(filePath)} size mismatch (${stat.size} !== ${expectedSize})`,
    };
  }

  let source;
  try {
    source = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { ok: false, reason: `${path.basename(filePath)} cannot be read yet` };
  }

  // `new Function("")` returns a valid function, so explicitly reject empty or
  // whitespace-only files that Rollup just created/truncated before streaming.
  if (source.trim().length === 0) {
    return { ok: false, reason: `${path.basename(filePath)} is empty` };
  }

  try {
    // This only checks syntax; it does not execute the bundle.
    // eslint-disable-next-line no-new-func
    new Function(source);
    return { ok: true, source };
  } catch {
    return { ok: false, reason: `${path.basename(filePath)} is not parseable yet` };
  }
};

const resolveRelativeChunkRequires = (mainSource) => {
  const chunks = [];
  const seen = new Set();
  const pattern = /require\(\s*["']\.\/([^/"']+\.js)["']\s*\)/g;
  let match = pattern.exec(mainSource);
  while (match) {
    const chunk = match[1];
    if (!seen.has(chunk)) {
      seen.add(chunk);
      chunks.push(chunk);
    }
    match = pattern.exec(mainSource);
  }
  return chunks;
};

const isInsideDir = (baseDir, candidatePath) => {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const prefix = resolvedBase.endsWith(path.sep) ? resolvedBase : `${resolvedBase}${path.sep}`;
  return resolvedCandidate.startsWith(prefix);
};

export function getElectronDevBuildStatus(distDir = path.resolve('dist-electron')) {
  const resolvedDistDir = path.resolve(distDir);
  const markerPath = path.join(resolvedDistDir, DEV_BUILD_MARKER_FILE);
  const validatedSources = new Map();
  let markerRawBefore = null;

  if (fs.existsSync(markerPath)) {
    let marker;
    try {
      markerRawBefore = fs.readFileSync(markerPath, 'utf8');
      marker = JSON.parse(markerRawBefore);
    } catch {
      return { ready: false, reason: 'Electron dev build marker is being updated' };
    }

    if (!marker || typeof marker !== 'object') {
      return { ready: false, reason: 'Electron dev build marker is invalid' };
    }

    if (marker.status === 'error') {
      const entry = marker.error?.entry || 'unknown';
      const message = marker.error?.message || 'unknown error';
      return { ready: false, reason: `Vite Electron build failed (${entry}): ${message}` };
    }

    if (marker.status !== 'ready') {
      const pending = Array.isArray(marker.pendingEntries) && marker.pendingEntries.length > 0
        ? marker.pendingEntries.join(', ')
        : 'electron';
      return { ready: false, reason: `Waiting for Vite Electron build (${pending})` };
    }

    const requiredEntries = Array.isArray(marker.requiredEntries) && marker.requiredEntries.length > 0
      ? marker.requiredEntries
      : ['main', 'preload'];

    if (!marker.entries || typeof marker.entries !== 'object') {
      return { ready: false, reason: 'Electron dev build marker is missing entry metadata' };
    }

    const expectedFiles = new Map();
    for (const entryName of requiredEntries) {
      const entryInfo = marker.entries[entryName];
      if (!entryInfo || !Array.isArray(entryInfo.files) || entryInfo.files.length === 0) {
        return { ready: false, reason: `Waiting for Vite Electron build (${entryName})` };
      }
      for (const fileEntry of entryInfo.files) {
        if (
          !fileEntry
          || typeof fileEntry.file !== 'string'
          || fileEntry.file.length === 0
          || typeof fileEntry.size !== 'number'
          || fileEntry.size <= 0
        ) {
          return { ready: false, reason: `Electron dev build marker has invalid file metadata for ${entryName}` };
        }
        expectedFiles.set(fileEntry.file, fileEntry.size);
      }
    }

    for (const [relativeFile, expectedSize] of expectedFiles.entries()) {
      const filePath = path.resolve(resolvedDistDir, relativeFile);
      if (!isInsideDir(resolvedDistDir, filePath)) {
        return { ready: false, reason: `Electron dev build marker references path outside dist-electron: ${relativeFile}` };
      }
      const check = checkBundleFile(filePath, { expectedSize });
      if (!check.ok) {
        return { ready: false, reason: check.reason };
      }
      validatedSources.set(filePath, check.source);
    }
  }

  const mainPath = path.resolve(resolvedDistDir, 'main.js');
  let mainSource = validatedSources.get(mainPath);
  if (mainSource === undefined) {
    const mainCheck = checkBundleFile(mainPath, { missingLabel: 'dist-electron/main.js' });
    if (!mainCheck.ok) {
      return { ready: false, reason: mainCheck.reason };
    }
    mainSource = mainCheck.source;
    validatedSources.set(mainPath, mainSource);
  }

  for (const chunkName of resolveRelativeChunkRequires(mainSource)) {
    const chunkPath = path.resolve(resolvedDistDir, chunkName);
    if (!validatedSources.has(chunkPath)) {
      const chunkCheck = checkBundleFile(chunkPath, {
        missingLabel: chunkName.startsWith('main-') ? 'Vite main bundle' : chunkName,
      });
      if (!chunkCheck.ok) {
        return { ready: false, reason: chunkCheck.reason };
      }
      validatedSources.set(chunkPath, chunkCheck.source);
    }
  }

  const preloadPath = path.resolve(resolvedDistDir, 'preload.js');
  if (!validatedSources.has(preloadPath)) {
    const preloadCheck = checkBundleFile(preloadPath, { missingLabel: 'dist-electron/preload.js' });
    if (!preloadCheck.ok) {
      return { ready: false, reason: preloadCheck.reason };
    }
    validatedSources.set(preloadPath, preloadCheck.source);
  }

  if (markerRawBefore !== null) {
    let markerRawAfter = null;
    try {
      markerRawAfter = fs.readFileSync(markerPath, 'utf8');
    } catch {
      return { ready: false, reason: 'Electron dev build updated during verification; re-checking' };
    }
    if (markerRawAfter !== markerRawBefore) {
      return { ready: false, reason: 'Electron dev build updated during verification; re-checking' };
    }
  }

  return { ready: true, reason: 'ready' };
}

export async function waitForElectronDevBuild(options = {}) {
  const distDir = options.distDir ?? path.resolve('dist-electron');
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  let lastStatus = getElectronDevBuildStatus(distDir);

  while (!lastStatus.ready && Date.now() < deadline) {
    await sleep(intervalMs);
    lastStatus = getElectronDevBuildStatus(distDir);
  }

  if (!lastStatus.ready) {
    throw new Error(`Timed out waiting for Electron dev build: ${lastStatus.reason}`);
  }
  return lastStatus;
}

const isDirectExecution = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href,
);

if (isDirectExecution) {
  const distDir = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve('dist-electron');
  waitForElectronDevBuild({ distDir })
    .then(() => {
      console.log(`[electron:dev] Electron bundle ready: ${distDir}`);
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
