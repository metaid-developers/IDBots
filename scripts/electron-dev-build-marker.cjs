// Vite dev-build readiness marker for Electron main/preload bundles.
//
// Root cause: `electron:dev` launches Vite (`vite-plugin-electron`) and
// `wait-electron-dev-build.mjs` concurrently. Rollup writes emitted files in
// parallel via async `fs.writeFile` (512 KiB chunks): the tiny `main.js` stub
// (~200 B) finishes immediately while `main-<hash>.js` (~14.5 MB) is created
// at 0 bytes and streamed across ~28 chunks. Previously, the wait script only
// checked `new Function(content)` — which succeeds on an empty 0-byte file
// (`new Function("")`) and can also pass on a partial write that happens to
// land on a top-level statement boundary — causing Electron to boot mid-write
// and crash with `SyntaxError: Unexpected end of input`.
//
// Fix: track both Electron Rollup entries (`main` and `preload`) directly from
// Vite's plugin lifecycle:
//   1. `configureServer` (runs strictly before Vite opens its HTTP port and
//      before `wait-on` can unblock) writes `{ status: 'building' }` to
//      `dist-electron/.electron-dev-build-ready.json`, invalidating any stale
//      marker from prior runs (including `electron:dev:dsh`, which does not
//      wipe `dist-electron`).
//   2. Each Electron entry's `buildStart` marks that entry building; its
//      `writeBundle` hook (which Rollup invokes only AFTER every `writeFile`
//      promise resolves) records all emitted JS chunks and their exact byte
//      sizes. Only when all required entries have completed `writeBundle` does
//      the marker atomically flip to `{ status: 'ready' }`.
//   3. Production builds (`apply: 'build'`) remove any leftover dev marker so
//      it never lingers in `dist-electron`.

const fs = require('node:fs');
const path = require('node:path');

const DEV_BUILD_MARKER_FILE = '.electron-dev-build-ready.json';
const DEV_BUILD_MARKER_PREFIX = '.electron-dev-build-ready';
const DEV_BUILD_MARKER_VERSION = 1;

let tmpWriteSeq = 0;

function isDevBuildMarkerFile(fileName) {
  return typeof fileName === 'string' && fileName.startsWith(DEV_BUILD_MARKER_PREFIX);
}

function writeMarkerAtomically(markerPath, payload) {
  const dir = path.dirname(markerPath);
  fs.mkdirSync(dir, { recursive: true });
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const tmpPath = `${markerPath}.${process.pid}.${++tmpWriteSeq}.tmp`;

  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, markerPath);
  } catch {
    // On Windows a concurrent reader can momentarily hold the target path during
    // rename; fall back to a direct write and clean up the temp file best-effort.
    try {
      fs.writeFileSync(markerPath, serialized, 'utf8');
    } finally {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }
}

function removeMarker(outDir) {
  try {
    fs.rmSync(path.join(path.resolve(outDir), DEV_BUILD_MARKER_FILE), { force: true });
  } catch {
    // best-effort cleanup
  }
}

function createElectronDevBuildTracker({ outDir, entries = ['main', 'preload'] }) {
  const resolvedOutDir = path.resolve(outDir);
  const requiredEntries = [...entries];
  const markerPath = path.join(resolvedOutDir, DEV_BUILD_MARKER_FILE);

  let serveActive = false;
  let startedAt = 0;
  const completedEntries = new Map();
  const failedEntries = new Map();

  const writeCurrentState = () => {
    const pendingEntries = requiredEntries.filter((entry) => !completedEntries.has(entry));
    const failedList = [...failedEntries.entries()];
    let status = 'building';
    if (failedList.length > 0) {
      status = 'error';
    } else if (pendingEntries.length === 0) {
      status = 'ready';
    }

    const payload = {
      version: DEV_BUILD_MARKER_VERSION,
      status,
      pid: process.pid,
      startedAt,
      updatedAt: Date.now(),
      requiredEntries,
      pendingEntries,
      entries: Object.fromEntries(completedEntries),
      ...(failedList.length > 0
        ? {
            error: {
              entry: failedList[0][0],
              message: failedList[0][1].message,
            },
          }
        : {}),
    };

    writeMarkerAtomically(markerPath, payload);
    return payload;
  };

  const markServerStarting = () => {
    serveActive = true;
    startedAt = Date.now();
    completedEntries.clear();
    failedEntries.clear();
    return writeCurrentState();
  };

  const markEntryBuilding = (entryName) => {
    if (!serveActive) return null;
    completedEntries.delete(entryName);
    failedEntries.delete(entryName);
    return writeCurrentState();
  };

  const markEntryError = (entryName, error) => {
    if (!serveActive) return null;
    completedEntries.delete(entryName);
    failedEntries.set(entryName, {
      failedAt: Date.now(),
      message: error instanceof Error ? error.message : String(error),
    });
    return writeCurrentState();
  };

  const markEntryWritten = (entryName, outputDir, bundle) => {
    if (!serveActive) return null;
    const targetDir = outputDir ? path.resolve(outputDir) : resolvedOutDir;
    const files = [];

    try {
      for (const output of Object.values(bundle || {})) {
        if (!output || output.type !== 'chunk' || typeof output.fileName !== 'string') {
          continue;
        }
        const filePath = path.resolve(targetDir, output.fileName);
        const stat = fs.statSync(filePath);
        files.push({
          file: output.fileName,
          size: stat.size,
        });
      }
    } catch (error) {
      return markEntryError(entryName, error);
    }

    if (files.length === 0) {
      return markEntryError(entryName, new Error(`No JS chunks emitted for ${entryName}`));
    }

    files.sort((a, b) => a.file.localeCompare(b.file));
    failedEntries.delete(entryName);
    completedEntries.set(entryName, {
      completedAt: Date.now(),
      files,
    });
    return writeCurrentState();
  };

  const createServerPlugins = () => [
    {
      name: 'idbots-electron-dev-build-serve-marker',
      apply: 'serve',
      configureServer() {
        markServerStarting();
      },
    },
    {
      name: 'idbots-electron-dev-build-clean-marker',
      apply: 'build',
      buildStart() {
        removeMarker(resolvedOutDir);
      },
    },
  ];

  const createEntryPlugin = (entryName) => ({
    name: `idbots-electron-dev-build-entry:${entryName}`,
    buildStart() {
      markEntryBuilding(entryName);
    },
    buildEnd(error) {
      if (error) {
        markEntryError(entryName, error);
      }
    },
    writeBundle(outputOptions, bundle) {
      markEntryWritten(entryName, outputOptions?.dir, bundle);
    },
  });

  return {
    markerPath,
    markServerStarting,
    markEntryBuilding,
    markEntryError,
    markEntryWritten,
    createServerPlugins,
    createEntryPlugin,
  };
}

module.exports = {
  DEV_BUILD_MARKER_FILE,
  DEV_BUILD_MARKER_PREFIX,
  DEV_BUILD_MARKER_VERSION,
  isDevBuildMarkerFile,
  removeMarker,
  createElectronDevBuildTracker,
};
