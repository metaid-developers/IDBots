#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * Static composition gate for DSH kernel upgrades.
 *
 * The DSH kernel is pinned in dsh-runtime/package.json and composed by hand
 * (or code) outside the lockfile. A kernel bump can rename or remove packages
 * (0.3.0: dsh-tool-executor-native -> dsh-tool-registry-native, dsh-session
 * split into session-data-persisted / session-store) and a stale mount only
 * fails at runtime boot with "failed to import" / missing service. This gate
 * catches stale references before electron:dev / upgrade:dsh / packaging:
 *   - every @deepseek-ai/* package mounted in a known composition or imported
 *     by a runtime module must be installed under dsh-runtime/node_modules at a
 *     version resolved by dsh-runtime/pnpm-lock.yaml;
 *   - removed packages must not be referenced;
 *   - library-only packages (e.g. @deepseek-ai/dsh-session since 0.3.0) must
 *     not be mounted as plugins;
 *   - known service-provider requirements are enforced for every composition.
 */
const fs = require('fs');
const path = require('path');

const DSH_SCOPE = '@deepseek-ai/';
const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(\S*)$/;

/** Hand-maintained / generated composition files whose plugin mounts are validated. */
const COMPOSITION_FILES = [
  'dsh-runtime/lib/generate-runtime-config.mjs',
  'dsh-runtime/cordis.test.yml',
  'scripts/perf/ab-baseline-dsh.mjs',
];

/** Runtime modules whose @deepseek-ai imports must also resolve to installed packages. */
const RUNTIME_MODULE_DIRS = ['dsh-runtime/plugins', 'dsh-runtime/lib'];
const RUNTIME_MODULE_FILES = ['dsh-runtime/bin.mjs'];

const REMOVED_PACKAGES = new Map([
  ['@deepseek-ai/dsh-tool-executor-native', 'removed/renamed in 0.3.0; use @deepseek-ai/dsh-tool-registry-native'],
]);

const LIBRARY_ONLY_PACKAGES = new Map([
  ['@deepseek-ai/dsh-session', 'pure library since 0.3.0 (not a plugin); mount @deepseek-ai/dsh-session-data-persisted and @deepseek-ai/dsh-session-store instead'],
]);

const SERVICE_REQUIREMENTS = [
  {
    whenAny: ['@deepseek-ai/dsh-agent-loop'],
    requires: ['@deepseek-ai/dsh-session-data-persisted', '@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-tool-registry-native'],
    reason: '0.3.0 split session data/store and renamed the tool executor to the native tool registry',
  },
  {
    whenAny: ['@deepseek-ai/dsh-llm-deepseek-api-key', '@deepseek-ai/dsh-web-deepseek-api', '@deepseek-ai/dsh-web-search-deepseek'],
    requires: ['@deepseek-ai/dsh-deepseek-auth'],
    reason: '0.3.0 unified DeepSeek request auth requires the deepseek-auth service plugin',
  },
  {
    whenAny: [
      '@deepseek-ai/dsh-subagent',
      '@deepseek-ai/dsh-tool-subagent',
      '@deepseek-ai/dsh-agent-instructions',
      '@deepseek-ai/dsh-tool-bash',
      '@deepseek-ai/dsh-tool-fs',
      '@deepseek-ai/dsh-tool-fs-search',
    ],
    requires: ['@deepseek-ai/dsh-working-directory'],
    reason: 'workspace tools, subagent and agent-instructions hard-require the workingDirectory service',
  },
];

const MOUNT_NAME_RE = /\bname\s*:\s*(['"`])(@deepseek-ai\/[^'"`\s]+)\1/g;
const IMPORT_SPEC_RE = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])(@deepseek-ai\/[^'"]+)\1/g;

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function readYaml(filePath) {
  let yaml;
  try {
    yaml = require('js-yaml');
  } catch (err) {
    throw new Error(`cannot load js-yaml (install root dependencies first): ${err.message}`);
  }
  return yaml.load(fs.readFileSync(filePath, 'utf8'));
}

function stripPeerSuffix(version) {
  return String(version).replace(/\(.*$/, '');
}

function packageNameOf(spec) {
  const parts = String(spec).split('/');
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : String(spec);
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function collectLockVersions(lock) {
  const versions = new Map();
  const add = (name, version) => {
    if (!name || !version) return;
    const clean = stripPeerSuffix(version);
    if (!clean) return;
    if (!versions.has(name)) versions.set(name, new Set());
    versions.get(name).add(clean);
  };
  const imported = lock?.importers?.['.']?.dependencies;
  if (imported && typeof imported === 'object') {
    for (const [name, info] of Object.entries(imported)) {
      if (!name.startsWith(DSH_SCOPE)) continue;
      add(name, typeof info === 'string' ? info : info?.version);
    }
  }
  for (const key of Object.keys(lock?.packages ?? {})) {
    if (!key.startsWith(DSH_SCOPE)) continue;
    // Lock keys are "name@version" or "name@version(peer@x)(peer2@y)";
    // strip the peer suffixes BEFORE splitting on the version separator.
    const base = key.split('(')[0];
    const at = base.lastIndexOf('@');
    if (at <= 0) continue;
    const name = base.slice(0, at);
    const version = base.slice(at + 1);
    if (name.startsWith(DSH_SCOPE)) add(name, version);
  }
  return versions;
}

/**
 * @param {string} projectRoot repository root containing dsh-runtime/
 * @returns {{ ok: boolean, problems: string[] }}
 */
function checkDshCompositions(projectRoot) {
  const problems = [];
  const runtimeDir = path.join(projectRoot, 'dsh-runtime');
  const pkgPath = path.join(runtimeDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return { ok: false, problems: [`missing ${pkgPath}`] };
  }
  const declared = readJson(pkgPath).dependencies || {};
  const lockPath = path.join(runtimeDir, 'pnpm-lock.yaml');
  if (!fs.existsSync(lockPath)) {
    return { ok: false, problems: [`missing ${lockPath}`] };
  }
  const lockVersions = collectLockVersions(readYaml(lockPath));
  const nodeModulesDir = path.join(runtimeDir, 'node_modules');

  const fileMap = new Map();
  const addFile = (rel, composition) => {
    const existing = fileMap.get(rel);
    if (existing) existing.composition = existing.composition || composition;
    else fileMap.set(rel, { rel, composition });
  };
  for (const rel of COMPOSITION_FILES) addFile(rel, true);
  for (const rel of RUNTIME_MODULE_FILES) addFile(rel, false);
  for (const dirRel of RUNTIME_MODULE_DIRS) {
    const dirAbs = path.join(projectRoot, dirRel);
    if (!fs.existsSync(dirAbs)) continue;
    for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue;
      addFile(path.posix.join(dirRel, entry.name), false);
    }
  }

  const installedCache = new Map();
  const getInstalledVersion = (pkg) => {
    if (installedCache.has(pkg)) return installedCache.get(pkg);
    const installedPkgPath = path.join(nodeModulesDir, pkg, 'package.json');
    let version = null;
    if (fs.existsSync(installedPkgPath)) {
      try {
        version = readJson(installedPkgPath).version || null;
      } catch {
        version = null;
      }
    }
    installedCache.set(pkg, version);
    return version;
  };

  for (const file of fileMap.values()) {
    const abs = path.join(projectRoot, file.rel);
    if (!fs.existsSync(abs)) {
      problems.push(`${file.rel}: expected composition/module file is missing`);
      continue;
    }
    const text = fs.readFileSync(abs, 'utf8');
    const occurrences = [];
    MOUNT_NAME_RE.lastIndex = 0;
    let match;
    while ((match = MOUNT_NAME_RE.exec(text))) {
      const spec = match[2];
      occurrences.push({ kind: 'mount', spec, pkg: packageNameOf(spec), line: lineNumberAt(text, match.index) });
    }
    IMPORT_SPEC_RE.lastIndex = 0;
    while ((match = IMPORT_SPEC_RE.exec(text))) {
      const spec = match[2];
      occurrences.push({ kind: 'import', spec, pkg: packageNameOf(spec), line: lineNumberAt(text, match.index) });
    }

    const mountedPackages = new Map();
    for (const occ of occurrences) {
      if (occ.kind === 'mount' && !mountedPackages.has(occ.pkg)) {
        mountedPackages.set(occ.pkg, occ);
      }
      if (REMOVED_PACKAGES.has(occ.pkg)) {
        problems.push(`${file.rel}:${occ.line} references removed DSH package ${occ.pkg} (${REMOVED_PACKAGES.get(occ.pkg)})`);
        continue;
      }
      if (occ.kind === 'mount' && LIBRARY_ONLY_PACKAGES.has(occ.pkg)) {
        problems.push(`${file.rel}:${occ.line} mounts ${occ.pkg} as a plugin: ${LIBRARY_ONLY_PACKAGES.get(occ.pkg)}`);
        continue;
      }
      const installed = getInstalledVersion(occ.pkg);
      if (!installed) {
        problems.push(`${file.rel}:${occ.line} references ${occ.spec}, but ${occ.pkg} is not installed under dsh-runtime/node_modules`);
        continue;
      }
      const lockSet = lockVersions.get(occ.pkg);
      if (!lockSet || lockSet.size === 0) {
        problems.push(`${file.rel}:${occ.line} references ${occ.spec}, but ${occ.pkg} is not resolved in dsh-runtime/pnpm-lock.yaml`);
      } else if (!lockSet.has(installed)) {
        problems.push(`${file.rel}:${occ.line} references ${occ.pkg} installed at ${installed}, but dsh-runtime/pnpm-lock.yaml resolves ${[...lockSet].join(', ')}`);
      }
      const pin = declared[occ.pkg];
      if (typeof pin === 'string' && EXACT_VERSION_RE.test(pin) && installed !== pin) {
        problems.push(`${file.rel}:${occ.line} references ${occ.pkg} installed at ${installed}, but dsh-runtime/package.json pins ${pin}`);
      }
    }

    if (!file.composition) continue;
    for (const rule of SERVICE_REQUIREMENTS) {
      const trigger = rule.whenAny.find((pkg) => mountedPackages.has(pkg));
      if (!trigger) continue;
      for (const required of rule.requires) {
        if (mountedPackages.has(required)) continue;
        const at = mountedPackages.get(trigger);
        problems.push(`${file.rel}:${at.line} mounts ${trigger} without required service plugin ${required} (${rule.reason})`);
      }
    }
  }

  const uniqueProblems = [...new Set(problems)];
  return { ok: uniqueProblems.length === 0, problems: uniqueProblems };
}

function main() {
  const projectRoot = path.resolve(__dirname, '..');
  const { ok, problems } = checkDshCompositions(projectRoot);
  if (!ok) {
    console.error('[FAIL] DSH runtime composition references are stale or inconsistent:');
    for (const problem of problems) {
      console.error(`  - ${problem}`);
    }
    console.error('Update the stale composition/plugin entries (or run pnpm --dir dsh-runtime install if packages are stale), then retry.');
    process.exit(1);
  }
  console.log('[PASS] DSH runtime compositions match installed, lockfile-pinned packages');
}

if (require.main === module) {
  main();
}

module.exports = { checkDshCompositions };
