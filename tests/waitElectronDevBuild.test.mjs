import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getElectronDevBuildStatus } from '../scripts/wait-electron-dev-build.mjs';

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
