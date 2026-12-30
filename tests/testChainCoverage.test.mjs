import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('../scripts/test-chain-coverage.mjs', import.meta.url));

test('the sweep keeps tests mentioned only in risk data, log hints and other tests', (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'test-chain-'));
  t.after(() => { try { rmSync(cwd, { recursive: true, force: true }); } catch {} });
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, env, encoding: 'utf8' });
  const put = (file, text = '') => writeFileSync(path.join(cwd, file), text);
  for (const dir of ['scripts', 'tests', '.github/workflows']) mkdirSync(path.join(cwd, dir), { recursive: true });

  put('package.json', JSON.stringify({ scripts: { test: 'node --test tests/wired.test.mjs' } }));
  put('.github/workflows/build.yml', 'steps:\n  - run: node --test tests/ci.test.mjs\n');
  put('scripts/windows-risk-baseline.json', '["tests/risk.test.ts::R2","tests/wired.test.mjs::R2"]');
  put('scripts/probe.mjs', 'console.log("then run tests/suggestion.test.mjs");');
  put('tests/wired.test.mjs', '// Follow the pattern in reference.test.tsx.');
  for (const name of ['ci.test.mjs', 'risk.test.ts', 'suggestion.test.mjs', 'reference.test.tsx', 'manual.test.mjs']) {
    put('tests/' + name);
  }
  put('tests/unwired-exclusions.json', JSON.stringify({
    exclusions: [{ file: 'tests/manual.test.mjs', reason: 'Requires a physical device.' }],
  }));
  run('git', 'init', '--quiet');
  run('git', 'add', '--force', 'tests');
  run(process.execPath, guard, '--check');
  assert.deepEqual(run(process.execPath, guard, '--list').trim().split(/\r?\n/), [
    'tests/reference.test.tsx', 'tests/risk.test.ts', 'tests/suggestion.test.mjs',
  ]);
});
