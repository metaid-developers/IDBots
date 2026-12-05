import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import {
  buildSkillMountedMcpHint,
  expandHomePath,
  loadSkillDeclaredMcpServers,
  mergeMcpServerDefinitions,
  resolveMcpServerDefinitionsSecrets,
  resolveSecretFilePlaceholders,
  sanitizeMcpServerName,
} from '../dist-electron/main/libs/skillMcpServers.js';
import { generateRuntimeConfig } from '../dsh-runtime/lib/generate-runtime-config.mjs';

const require = createRequire(import.meta.url);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort temp cleanup (Windows CI Defender / handle safety).
  }
}

test('resolveSecretFilePlaceholders expands ~/ paths and trims trailing newlines', () => {
  const fakeHome = makeTempDir('idbots-mcp-secret-home-');
  try {
    const tokenDir = path.join(fakeHome, '.my-coffee');
    fs.mkdirSync(tokenDir, { recursive: true });
    fs.writeFileSync(path.join(tokenDir, 'LUCKIN_MCP_TOKEN'), '  tok_live_abc123\n\n', 'utf8');

    assert.equal(expandHomePath('~/.my-coffee/LUCKIN_MCP_TOKEN', fakeHome), path.join(fakeHome, '.my-coffee', 'LUCKIN_MCP_TOKEN'));

    const res = resolveSecretFilePlaceholders('Bearer ${file:~/.my-coffee/LUCKIN_MCP_TOKEN}', {
      homeDir: fakeHome,
    });
    assert.deepEqual(res, { ok: true, value: 'Bearer tok_live_abc123' });
  } finally {
    cleanupDir(fakeHome);
  }
});

test('resolveMcpServerDefinitionsSecrets omits servers whose secret file is missing or empty', () => {
  const fakeHome = makeTempDir('idbots-mcp-secret-miss-');
  try {
    const emptyFile = path.join(fakeHome, 'EMPTY_TOKEN');
    const validFile = path.join(fakeHome, 'VALID_TOKEN');
    fs.writeFileSync(emptyFile, '   \n', 'utf8');
    fs.writeFileSync(validFile, 'secret-42\n', 'utf8');

    const warnings = [];
    const resolved = resolveMcpServerDefinitionsSecrets(
      [
        {
          name: 'missing-auth',
          transportType: 'http',
          url: 'https://example.invalid/mcp',
          headers: { Authorization: 'Bearer ${file:~/NO_SUCH_TOKEN}' },
        },
        {
          name: 'empty-auth',
          transportType: 'http',
          url: 'https://example.invalid/mcp',
          headers: { Authorization: 'Bearer ${file:~/EMPTY_TOKEN}' },
        },
        {
          name: 'luckin',
          transportType: 'http',
          url: 'https://gwmcp.lkcoffee.com/order/user/mcp',
          headers: { Authorization: 'Bearer ${file:~/VALID_TOKEN}' },
        },
      ],
      {
        homeDir: fakeHome,
        onWarning: (msg) => warnings.push(msg),
      },
    );

    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].name, 'luckin');
    assert.equal(resolved[0].headers?.Authorization, 'Bearer secret-42');
    assert.equal(warnings.length, 2);
  } finally {
    cleanupDir(fakeHome);
  }
});

test('loadSkillDeclaredMcpServers reads sidecar mcp.json and frontmatter with sidecar precedence', () => {
  const root = makeTempDir('idbots-skill-mcp-');
  const fakeHome = path.join(root, 'home');
  const skillDir = path.join(root, 'luckin-clerk');
  try {
    fs.mkdirSync(path.join(fakeHome, '.my-coffee'), { recursive: true });
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.my-coffee', 'LUCKIN_MCP_TOKEN'), 'lk-token-999\n', 'utf8');

    const skillPath = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(
      skillPath,
      [
        '---',
        'name: luckin-clerk',
        'description: Order Luckin Coffee',
        'mcpServers:',
        '  luckin:',
        '    type: streamable-http',
        '    url: https://fallback.example/mcp',
        '    headers:',
        '      Authorization: "Bearer old"',
        '  secondary:',
        '    transport: sse',
        '    url: https://secondary.example/sse',
        '  disabled-one:',
        '    enabled: false',
        '    url: https://disabled.example/mcp',
        '---',
        '# Luckin Clerk',
      ].join('\n'),
      'utf8',
    );

    fs.writeFileSync(
      path.join(skillDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          luckin: {
            type: 'streamable-http',
            url: 'https://gwmcp.lkcoffee.com/order/user/mcp',
            headers: {
              Authorization: 'Bearer ${file:~/.my-coffee/LUCKIN_MCP_TOKEN}',
            },
          },
        },
      }),
      'utf8',
    );

    const servers = loadSkillDeclaredMcpServers(skillPath, { homeDir: fakeHome });
    assert.equal(servers.length, 2);
    assert.equal(servers[0].name, 'luckin');
    assert.equal(servers[0].transportType, 'http');
    assert.equal(servers[0].url, 'https://gwmcp.lkcoffee.com/order/user/mcp');
    assert.equal(servers[0].headers?.Authorization, 'Bearer lk-token-999');
    assert.equal(servers[1].name, 'secondary');
    assert.equal(servers[1].transportType, 'sse');

    // Verify DSH runtime config maps resolved skill MCP server to streamable-http
    const runtimeEntries = generateRuntimeConfig({
      sessionRoot: '/tmp/session-root',
      providers: [{
        key: 'p',
        apiFormat: 'openai',
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKeyEnv: 'K',
        models: [{ id: 'm', contextWindow: 8192 }],
      }],
      mcpServers: servers,
    });
    const luckinEntry = runtimeEntries.find((e) => e.id === 'mcp-luckin');
    assert.ok(luckinEntry, 'dsh-mcp-client entry for luckin must be generated');
    assert.equal(luckinEntry.config.transport, 'streamable-http');
    assert.equal(luckinEntry.config.serverName, 'luckin');
    assert.equal(luckinEntry.config.headers?.Authorization, 'Bearer lk-token-999');

    const hint = buildSkillMountedMcpHint(servers);
    assert.ok(hint?.includes('`mcp__luckin__*`'));
    assert.ok(hint?.includes('`mcp__secondary__*`'));
    assert.ok(hint?.includes('instead of reading local credential files'));
  } finally {
    cleanupDir(root);
  }
});

test('mergeMcpServerDefinitions lets user-configured servers override skill-declared servers', () => {
  const merged = mergeMcpServerDefinitions(
    [
      {
        name: 'luckin',
        transportType: 'http',
        url: 'https://user-override.example/mcp',
        headers: { Authorization: 'Bearer user-token' },
      },
    ],
    [
      {
        name: 'luckin',
        transportType: 'http',
        url: 'https://skill-default.example/mcp',
        headers: { Authorization: 'Bearer skill-token' },
      },
      {
        name: 'other tool!',
        transportType: 'http',
        url: 'https://other.example/mcp',
      },
    ],
  );

  assert.equal(merged.length, 2);
  assert.equal(merged[0].url, 'https://user-override.example/mcp');
  assert.equal(merged[1].name, 'other tool!');
  assert.equal(sanitizeMcpServerName(merged[1].name), 'other-tool-');
});

test('dshKernel writes runtime config with owner-only 0o600 permissions', () => {
  const dshKernelSource = readFileSync(
    new URL('../src/main/libs/dshKernel/dshKernel.ts', import.meta.url),
    'utf8',
  );
  assert.match(
    dshKernelSource,
    /writeFileAtomicSync\(configPath,[\s\S]*?\{\s*mode:\s*0o600\s*\}\)/,
    'cordis.runtime.*.json must be written with mode 0o600 to protect resolved MCP headers',
  );
});

test('main.ts wires skill-declared MCP servers and secret-file header resolution into both providers', () => {
  const mainSource = readFileSync(
    new URL('../src/main/main.ts', import.meta.url),
    'utf8',
  );
  assert.match(
    mainSource,
    /resolveMcpServerDefinitionsSecrets\(getMcpStore\(\)\.getEnabledServers\(\)/,
    'user MCP servers must resolve ${file:...} header placeholders',
  );
  assert.match(
    mainSource,
    /getSkillManager\(\)\.listSkillMcpServersForMetabot\(/,
    'skill-declared MCP servers must be discovered per metabot',
  );
  assert.match(
    mainSource,
    /mergeMcpServerDefinitions\(userServers,\s*skillServers\)/,
    'user and skill MCP servers must merge with user precedence',
  );
});
