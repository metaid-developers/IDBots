import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { checkDshCompositions } = require('../scripts/check-dsh-compositions.cjs');
const yaml = require('js-yaml');

const CORE_ENTRIES = [
  { id: 'session-data', name: '@deepseek-ai/dsh-session-data-persisted' },
  { id: 'sessions', name: '@deepseek-ai/dsh-session-store' },
  { id: 'tool-registry-native', name: '@deepseek-ai/dsh-tool-registry-native' },
  { id: 'agent-loop', name: '@deepseek-ai/dsh-agent-loop' },
];

const BASE_DEPS = {
  '@deepseek-ai/dsh-session-data-persisted': '0.3.0-rc.2',
  '@deepseek-ai/dsh-session-store': '0.3.0-rc.2',
  '@deepseek-ai/dsh-tool-registry-native': '0.3.0-rc.2',
  '@deepseek-ai/dsh-agent-loop': '0.3.0-rc.2',
  '@deepseek-ai/dsh-session': '0.3.0-rc.2',
  '@deepseek-ai/dsh-deepseek-auth': '0.3.0-rc.2',
  '@deepseek-ai/dsh-llm-deepseek-api-key': '0.3.0-rc.2',
  '@deepseek-ai/dsh-working-directory': '0.3.0-rc.2',
  '@deepseek-ai/dsh-tool-bash': '0.3.0-rc.2',
};

const jsComposition = (entries) => entries
  .map((entry) => `    { id: '${entry.id}', name: '${entry.name}' },`)
  .join('\n');

const DEFAULT_FILES = {
  'dsh-runtime/bin.mjs': '// smoke runtime entry\n',
  'dsh-runtime/lib/generate-runtime-config.mjs':
    `export function generateRuntimeConfig() {\n  return [\n${jsComposition(CORE_ENTRIES)}\n  ];\n}\n`,
  'dsh-runtime/cordis.test.yml': CORE_ENTRIES
    .map((entry) => `- id: ${entry.id}\n  name: '${entry.name}'`)
    .join('\n') + '\n',
  'scripts/perf/ab-baseline-dsh.mjs':
    `function stockEntries() {\n  return [\n${jsComposition(CORE_ENTRIES)}\n  ];\n}\n`,
};

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function makeFixture({
  deps = BASE_DEPS,
  installedOverrides = {},
  missingInstalled = [],
  resolvedOverrides = {},
  extraInstalled = {},
  extraLockPackages = {},
  files = {},
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-composition-check-'));
  const runtimeDir = path.join(root, 'dsh-runtime');
  writeFile(root, 'dsh-runtime/package.json', JSON.stringify({ name: 'idbots-dsh-runtime', dependencies: deps }));
  const dependencies = {};
  for (const [name, spec] of Object.entries(deps)) {
    dependencies[name] = { specifier: spec, version: resolvedOverrides[name] ?? spec };
  }
  const packages = {};
  for (const name of Object.keys(deps)) {
    packages[`${name}@${resolvedOverrides[name] ?? deps[name]}`] = {};
  }
  for (const [name, version] of Object.entries(extraLockPackages)) {
    packages[`${name}@${version}`] = {};
  }
  fs.writeFileSync(
    path.join(runtimeDir, 'pnpm-lock.yaml'),
    yaml.dump({ lockfileVersion: '9.0', importers: { '.': { dependencies } }, packages }),
  );
  for (const [name, spec] of Object.entries(deps)) {
    if (missingInstalled.includes(name)) continue;
    const version = installedOverrides[name] ?? spec;
    writeFile(root, `dsh-runtime/node_modules/${name}/package.json`, JSON.stringify({ name, version }));
  }
  for (const [name, version] of Object.entries(extraInstalled)) {
    writeFile(root, `dsh-runtime/node_modules/${name}/package.json`, JSON.stringify({ name, version }));
  }
  for (const [rel, content] of Object.entries({ ...DEFAULT_FILES, ...files })) {
    writeFile(root, rel, content);
  }
  fs.mkdirSync(path.join(runtimeDir, 'plugins'), { recursive: true });
  return root;
}

function cleanup(root) {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp dir best-effort */ }
}

test('the real repository checkout passes the composition reference gate', () => {
  const projectRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  const result = checkDshCompositions(projectRoot);
  assert.equal(result.ok, true, result.problems.join('\n'));
});

test('the composition gate is wired into the electron:dev pre-hooks and upgrade:dsh', () => {
  const projectRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
  assert.match(pkg.scripts['preelectron:dev'] ?? '', /check:dsh-compositions/);
  assert.match(pkg.scripts['preelectron:dev:dsh'] ?? '', /check:dsh-compositions/);
  const upgrade = fs.readFileSync(path.join(projectRoot, 'scripts', 'upgrade-dsh-runtime.cjs'), 'utf8');
  assert.match(
    upgrade,
    /check-dsh-compositions\.cjs/,
    'upgrade:dsh must run the composition gate after the dependency gate',
  );
});

test('a valid fixture passes and comments mentioning old packages do not trigger false positives', () => {
  const root = makeFixture({
    files: {
      'dsh-runtime/lib/generate-runtime-config.mjs':
        `// 0.3.0 renamed dsh-tool-executor-native to dsh-tool-registry-native\nexport function generateRuntimeConfig() {\n  return [\n${jsComposition(CORE_ENTRIES)}\n  ];\n}\n`,
    },
  });
  try {
    const result = checkDshCompositions(root);
    assert.equal(result.ok, true, result.problems.join('\n'));
  } finally {
    cleanup(root);
  }
});

test('fails when a composition mounts the 0.3.0 library-only dsh-session package as a plugin', () => {
  const root = makeFixture({
    files: {
      'scripts/perf/ab-baseline-dsh.mjs':
        "function stockEntries() {\n  return [{ id: 'sessions', name: '@deepseek-ai/dsh-session' }];\n}\n",
    },
  });
  try {
    const result = checkDshCompositions(root);
    assert.equal(result.ok, false);
    const text = result.problems.join('\n');
    assert.match(text, /scripts\/perf\/ab-baseline-dsh\.mjs:2 mounts @deepseek-ai\/dsh-session as a plugin/);
    assert.match(text, /dsh-session-data-persisted/);
  } finally {
    cleanup(root);
  }
});

test('fails when a composition mounts or imports the removed dsh-tool-executor-native package', () => {
  const mountRoot = makeFixture({
    files: {
      'dsh-runtime/cordis.test.yml':
        `- id: tool-executor\n  name: '@deepseek-ai/dsh-tool-executor-native'\n`,
    },
  });
  const importRoot = makeFixture({
    files: {
      'dsh-runtime/plugins/bad.mjs':
        "import { execute } from '@deepseek-ai/dsh-tool-executor-native';\nexport { execute };\n",
    },
  });
  try {
    const mountResult = checkDshCompositions(mountRoot);
    assert.equal(mountResult.ok, false);
    assert.match(
      mountResult.problems.join('\n'),
      /dsh-runtime\/cordis\.test\.yml:2 references removed DSH package @deepseek-ai\/dsh-tool-executor-native/,
    );
    const importResult = checkDshCompositions(importRoot);
    assert.equal(importResult.ok, false);
    assert.match(
      importResult.problems.join('\n'),
      /dsh-runtime\/plugins\/bad\.mjs:1 references removed DSH package @deepseek-ai\/dsh-tool-executor-native/,
    );
  } finally {
    cleanup(mountRoot);
    cleanup(importRoot);
  }
});

test('fails when a composition mounts a service consumer without its required 0.3.0 service plugin', () => {
  const root = makeFixture({
    files: {
      'dsh-runtime/cordis.test.yml': `- id: llm-deepseek\n  name: '@deepseek-ai/dsh-llm-deepseek-api-key'\n`,
    },
  });
  try {
    const result = checkDshCompositions(root);
    assert.equal(result.ok, false);
    const text = result.problems.join('\n');
    assert.match(text, /mounts @deepseek-ai\/dsh-llm-deepseek-api-key without required service plugin @deepseek-ai\/dsh-deepseek-auth/);
  } finally {
    cleanup(root);
  }
});

test('fails when a referenced package is missing, unlocked, or installed at a version that disagrees with the lockfile', () => {
  const missingInstalledRoot = makeFixture({ missingInstalled: ['@deepseek-ai/dsh-tool-registry-native'] });
  const mismatchedRoot = makeFixture({
    installedOverrides: { '@deepseek-ai/dsh-agent-loop': '0.2.2' },
  });
  const skillCompositionFile = {
    'dsh-runtime/lib/generate-runtime-config.mjs':
      `export function generateRuntimeConfig() {\n  return [\n${jsComposition(CORE_ENTRIES)}\n    { id: 'skill', name: '@deepseek-ai/dsh-skill' },\n  ];\n}\n`,
  };
  // A transitive package (not declared in package.json) resolved by the lock
  // at 0.3.0-rc.2 but installed stale at 0.2.9 must fail too.
  const transitiveMismatchRoot = makeFixture({
    extraInstalled: { '@deepseek-ai/dsh-skill': '0.2.9' },
    extraLockPackages: { '@deepseek-ai/dsh-skill': '0.3.0-rc.2' },
    files: skillCompositionFile,
  });
  // Installed transitively but absent from the lockfile entirely.
  const unlockedRoot = makeFixture({
    extraInstalled: { '@deepseek-ai/dsh-skill': '0.3.0-rc.2' },
    files: skillCompositionFile,
  });
  try {
    const missingResult = checkDshCompositions(missingInstalledRoot);
    assert.equal(missingResult.ok, false);
    assert.match(
      missingResult.problems.join('\n'),
      /@deepseek-ai\/dsh-tool-registry-native is not installed under dsh-runtime\/node_modules/,
    );
    const mismatchResult = checkDshCompositions(mismatchedRoot);
    assert.equal(mismatchResult.ok, false);
    const mismatchText = mismatchResult.problems.join('\n');
    assert.match(mismatchText, /installed at 0\.2\.2, but dsh-runtime\/pnpm-lock\.yaml resolves 0\.3\.0-rc\.2/);
    assert.match(mismatchText, /installed at 0\.2\.2, but dsh-runtime\/package\.json pins 0\.3\.0-rc\.2/);
    const transitiveResult = checkDshCompositions(transitiveMismatchRoot);
    assert.equal(transitiveResult.ok, false);
    assert.match(
      transitiveResult.problems.join('\n'),
      /references @deepseek-ai\/dsh-skill installed at 0\.2\.9, but dsh-runtime\/pnpm-lock\.yaml resolves 0\.3\.0-rc\.2/,
    );
    // Removing the lock entry's resolution for a package that is installed still fails the gate.
    const lockPath = path.join(unlockedRoot, 'dsh-runtime', 'pnpm-lock.yaml');
    const lock = yaml.load(fs.readFileSync(lockPath, 'utf8'));
    delete lock.importers['.'].dependencies['@deepseek-ai/dsh-skill'];
    for (const key of Object.keys(lock.packages)) {
      if (key.startsWith('@deepseek-ai/dsh-skill@')) delete lock.packages[key];
    }
    fs.writeFileSync(lockPath, yaml.dump(lock));
    const unlockedResult = checkDshCompositions(unlockedRoot);
    assert.equal(unlockedResult.ok, false);
    assert.match(
      unlockedResult.problems.join('\n'),
      /@deepseek-ai\/dsh-skill is not resolved in dsh-runtime\/pnpm-lock\.yaml/,
    );
  } finally {
    cleanup(missingInstalledRoot);
    cleanup(mismatchedRoot);
    cleanup(transitiveMismatchRoot);
    cleanup(unlockedRoot);
  }
});
