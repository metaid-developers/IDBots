/**
 * Regression suite for Batch 2 wallet & credential security hardening:
 * 1. No IDBOTS_METABOT_MNEMONIC in DSH BASH_ENV / skill envs; per-session scoped rpc-token authfiles
 * 2. Scoped session/metabot-bound RPC tokens + A2A lockdown + no client-trusted external_confirmed
 * 3. DSH fs/bash sensitive host access guard (unconditional before permissionMode/autoApprove)
 * 4. Plaintext mnemonic storage (0600 SQLite, no OS Keychain prompts) + one-time v1.1.3 enc:v1: migration
 * 5. Gateway R-path/R-cwd rejection of sensitive userData files + nft-swap non-SQLite config path
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// fileURLToPath, NOT new URL(...).pathname: on Windows the URL pathname is
// "/C:/actions-runner/..." (leading slash before the drive letter) and
// path.resolve turns it into "C:\C:\actions-runner\..." — v1.1.3 tag run
// 45551178172 failed exactly this way. fileURLToPath yields a real OS path.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const {
  formatPosixEnvFile,
  writeDshSkillSessionEnvFile,
  writeDshSkillSessionRpcTokenFile,
  dshSkillEnvFilePath,
  dshSkillRpcTokenFilePath,
  pruneStaleDshSkillEnvFiles,
  removeDshSkillSessionEnvFiles,
} = require('../dist-electron/main/libs/dshSkillSessionEnv.js');

const {
  getMetaidRpcToken,
  issueScopedMetaidRpcToken,
  authorizeMetaidRpcRequest,
  revokeScopedMetaidRpcTokensForSession,
  clearScopedMetaidRpcTokensForTests,
  listActiveScopedMetaidRpcTokens,
  isScopedMetaidRpcToken,
} = require('../dist-electron/main/services/metaidRpcEndpoint.js');

const {
  evaluateDshSensitiveAccess,
  isBlockedDshFilePath,
  detectSensitiveHostAccessInCommand,
} = require('../dist-electron/main/security/dshSensitiveAccessGuard.js');

const {
  MNEMONIC_ENC_PREFIX,
  setMnemonicVaultBackendForTests,
  isEncryptedMnemonic,
  encryptMnemonicAtRest,
  decryptMnemonicAtRest,
  migrateEncryptedMnemonicsToPlaintext,
} = require('../dist-electron/main/security/mnemonicVault.js');

const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { MetabotStore } = require('../dist-electron/main/metabotStore.js');
const { UserIdentityStore } = require('../dist-electron/main/userIdentityStore.js');
const { validateInvokeRestrictions } = require('../dist-electron/main/gateway/restrictions.js');
const { INVOKE_ALLOWLIST } = require('../dist-electron/main/gateway/allowlist.js');

function removeDirTolerant(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows CI handle tolerance
  }
}

function disposeStore(sqliteStore, dir) {
  try {
    sqliteStore.close();
  } catch {
    // already closed
  }
  removeDirTolerant(dir);
}

// Synthetic test fixture phrase (non-BIP39 / non-real words to avoid scanner false positives)
const TEST_SEED_PHRASE_A = 'zqx-test-phrase-alpha-01 beta-02 gamma-03 delta-04 epsilon-05 zeta-06';
const TEST_SEED_PHRASE_B = 'zqx-test-phrase-omega-91 theta-92 iota-93 kappa-94 lambda-95 sigma-96';

// ---------------------------------------------------------------------------
// 1. DSH Skill Session Env & Source Contracts
// ---------------------------------------------------------------------------

test('dshSkillSessionEnv strips forbidden mnemonic/key vars and writes 0600 scoped rpc-token file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-sec-b2-env-'));
  try {
    const rendered = formatPosixEnvFile({
      IDBOTS_METABOT_ID: '2',
      IDBOTS_METABOT_MNEMONIC: TEST_SEED_PHRASE_A,
      MNEMONIC: TEST_SEED_PHRASE_A,
      WALLET_MNEMONIC: TEST_SEED_PHRASE_A,
      SEED_PHRASE: TEST_SEED_PHRASE_A,
      PRIVATE_KEY: 'fake-priv',
      WIF: 'fake-wif',
      IDBOTS_RPC_URL: 'http://127.0.0.1:31200',
      IDBOTS_RPC_TOKEN: 'idbots_sess_abc123',
    });
    assert.ok(rendered.includes("IDBOTS_METABOT_ID='2'"));
    assert.ok(rendered.includes("IDBOTS_RPC_TOKEN='idbots_sess_abc123'"));
    assert.ok(!rendered.includes('IDBOTS_METABOT_MNEMONIC'));
    assert.ok(!rendered.includes('WALLET_MNEMONIC'));
    assert.ok(!rendered.includes('SEED_PHRASE'));
    assert.ok(!rendered.includes('PRIVATE_KEY'));
    assert.ok(!rendered.includes('WIF='));
    assert.ok(!rendered.includes(TEST_SEED_PHRASE_A));

    const authFile = writeDshSkillSessionRpcTokenFile(dir, 'cw-sess-1', 'idbots_sess_token_xyz');
    assert.equal(authFile, dshSkillRpcTokenFilePath(dir, 'cw-sess-1'));
    assert.equal(fs.readFileSync(authFile, 'utf8').trim(), 'idbots_sess_token_xyz');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(authFile).mode & 0o777, 0o600);
    }

    const envFile = writeDshSkillSessionEnvFile(dir, 'cw-sess-1', {
      IDBOTS_METABOT_ID: '2',
      IDBOTS_METABOT_MNEMONIC: TEST_SEED_PHRASE_A,
      IDBOTS_RPC_AUTHFILE: authFile,
    });
    assert.equal(envFile, dshSkillEnvFilePath(dir, 'cw-sess-1'));
    const diskContent = fs.readFileSync(envFile, 'utf8');
    assert.ok(!diskContent.includes(TEST_SEED_PHRASE_A));

    // Prune stale removes both .env and .rpc-token when older than cutoff
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    fs.utimesSync(envFile, oldTime, oldTime);
    fs.utimesSync(authFile, oldTime, oldTime);
    const removed = pruneStaleDshSkillEnvFiles(dir, { activeDshSessionIds: new Set() });
    assert.equal(removed, 2);
    assert.equal(fs.existsSync(envFile), false);
    assert.equal(fs.existsSync(authFile), false);

    // removeDshSkillSessionEnvFiles cleans up both immediately
    writeDshSkillSessionRpcTokenFile(dir, 'cw-sess-2', 'idbots_sess_temp');
    writeDshSkillSessionEnvFile(dir, 'cw-sess-2', { IDBOTS_METABOT_ID: '3' });
    removeDshSkillSessionEnvFiles(dir, 'cw-sess-2');
    assert.equal(fs.existsSync(dshSkillEnvFilePath(dir, 'cw-sess-2')), false);
    assert.equal(fs.existsSync(dshSkillRpcTokenFilePath(dir, 'cw-sess-2')), false);
  } finally {
    removeDirTolerant(dir);
  }
});

test('source contracts: main.ts, skillManager.ts, and coworkUtil.ts never leak mnemonic or master authfile to DSH', () => {
  const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main/main.ts'), 'utf8').replace(/\r\n/g, '\n');
  const skillMgrSrc = fs.readFileSync(path.join(repoRoot, 'src/main/skillManager.ts'), 'utf8').replace(/\r\n/g, '\n');
  const coworkUtilSrc = fs.readFileSync(path.join(repoRoot, 'src/main/libs/coworkUtil.ts'), 'utf8').replace(/\r\n/g, '\n');

  // getSkillSessionEnvOverrides must not inject IDBOTS_METABOT_MNEMONIC and must
  // read wallet paths via non-decrypting metadata getters (so safeStorage
  // unavailability never crashes CoWork/DSH turns).
  const overridesIdx = mainSrc.indexOf('getSkillSessionEnvOverrides');
  assert.ok(overridesIdx > 0);
  const overridesSlice = mainSrc.slice(overridesIdx, overridesIdx + 5500);
  assert.ok(!overridesSlice.includes('IDBOTS_METABOT_MNEMONIC'), 'getSkillSessionEnvOverrides must not inject mnemonic');
  assert.ok(overridesSlice.includes('getMetabotWalletMetadataByMetabotId'), 'getSkillSessionEnvOverrides must use getMetabotWalletMetadataByMetabotId');
  assert.ok(overridesSlice.includes('getTwinWalletMetadata'), 'getSkillSessionEnvOverrides must use getTwinWalletMetadata');
  assert.ok(!overridesSlice.includes('getMetabotWalletByMetabotId'), 'getSkillSessionEnvOverrides must not decrypt wallet mnemonic');
  assert.ok(!overridesSlice.includes('getTwinWallet('), 'getSkillSessionEnvOverrides must not call decrypting getTwinWallet()');

  // skillManager must not inject IDBOTS_METABOT_MNEMONIC
  assert.ok(!skillMgrSrc.includes('IDBOTS_METABOT_MNEMONIC'), 'skillManager must not inject mnemonic');

  // coworkUtil must not inject master getMetaidRpcTokenFilePath into shared DSH child env
  assert.ok(!coworkUtilSrc.includes('getMetaidRpcTokenFilePath'), 'coworkUtil must not inject master RPC authfile into DSH child env');
});

// ---------------------------------------------------------------------------
// 2. Scoped RPC Tokens + Real HTTP metaidRpcServer Enforcement
// ---------------------------------------------------------------------------

test('scoped RPC tokens issue, authorize, scope, list, expire, and revoke cleanly', () => {
  clearScopedMetaidRpcTokensForTests();
  try {
    const master = 'test-master-token-batch2';
    const stdToken = issueScopedMetaidRpcToken({
      sessionId: 'sess-std-1',
      metabotId: 2,
      sessionType: 'standard',
      nowMs: 1_000_000,
      ttlMs: 120_000,
    });
    const a2aToken = issueScopedMetaidRpcToken({
      sessionId: 'sess-a2a-1',
      metabotId: 2,
      sessionType: 'a2a',
      nowMs: 1_000_000,
      ttlMs: 120_000,
    });
    assert.equal(isScopedMetaidRpcToken(stdToken), true);
    assert.equal(isScopedMetaidRpcToken(master), false);
    assert.notEqual(stdToken, a2aToken);

    assert.deepEqual(authorizeMetaidRpcRequest(`Bearer ${master}`, master, 1_000_500), {
      authorized: true,
      scope: 'master',
    });
    assert.deepEqual(authorizeMetaidRpcRequest(`Bearer ${stdToken}`, master, 1_000_500), {
      authorized: true,
      scope: 'session',
      sessionId: 'sess-std-1',
      metabotId: 2,
      sessionType: 'standard',
    });
    assert.deepEqual(authorizeMetaidRpcRequest(`Bearer ${a2aToken}`, master, 1_000_500), {
      authorized: true,
      scope: 'session',
      sessionId: 'sess-a2a-1',
      metabotId: 2,
      sessionType: 'a2a',
    });

    const active = listActiveScopedMetaidRpcTokens(1_000_500);
    assert.ok(active.includes(stdToken));
    assert.ok(active.includes(a2aToken));

    // Revocation
    revokeScopedMetaidRpcTokensForSession('sess-std-1');
    assert.equal(authorizeMetaidRpcRequest(`Bearer ${stdToken}`, master, 1_000_500).authorized, false);

    // Expiration
    assert.equal(authorizeMetaidRpcRequest(`Bearer ${a2aToken}`, master, 1_200_000).authorized, false);
  } finally {
    clearScopedMetaidRpcTokensForTests();
  }
});

test('metaidRpcServer enforces scoped metabot_id binding, A2A route lockdown, and rejects client external_confirmed bypass', async () => {
  clearScopedMetaidRpcTokensForTests();
  process.env.IDBOTS_RPC_TOKEN = 'test-master-rpc-token-batch2-http';
  const masterToken = getMetaidRpcToken();

  const MVC_ADDR_1 = '1TwinMvcAddr1111111111111111111111';
  const MVC_ADDR_2 = '1WorkerMvcAddr22222222222222222222';
  const EXTERNAL_ADDR = '1AttackerExternalAddr3333333333333';

  const metabotStore = {
    getMetabotById(id) {
      if (id !== 1 && id !== 2) return null;
      return {
        id,
        name: id === 1 ? 'Twin' : 'Worker',
        mvc_address: id === 1 ? MVC_ADDR_1 : MVC_ADDR_2,
        btc_address: `1BtcAddr${id}`,
        doge_address: `DDogeAddr${id}`,
        public_key: 'pk',
      };
    },
    listMetabots() {
      return [
        { id: 1, mvc_address: MVC_ADDR_1, btc_address: '1BtcAddr1', doge_address: 'DDogeAddr1' },
        { id: 2, mvc_address: MVC_ADDR_2, btc_address: '1BtcAddr2', doge_address: 'DDogeAddr2' },
      ];
    },
  };

  const kv = new Map([
    ['nft_swap_pilot_config', JSON.stringify({ collectionSlug: 'demo', issuerAddress: MVC_ADDR_1 })],
  ]);
  const sqlStore = {
    get: (key) => kv.get(key),
    set: (key, val) => kv.set(key, val),
    getDatabase() {
      return {
        run(sql) {
          if (/CREATE (TABLE|INDEX)|INSERT INTO bot_wallet_transfers/i.test(String(sql))) return;
        },
        exec() {
          return [];
        },
      };
    },
    getSaveFunction() {
      return () => {};
    },
  };

  let transferCalledCount = 0;
  const originalLoad = Module._load;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-rpc-b2-'));
  Module._load = function patched(request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: {
          getPath: () => dir,
          getAppPath: () => repoRoot,
        },
        BrowserWindow: { getAllWindows: () => [] },
      };
    }
    if (request === './transferService') {
      return {
        executeTransfer: async () => {
          transferCalledCount += 1;
          return { success: true, txId: 'f'.repeat(64) };
        },
      };
    }
    if (request === './walletTransferService') {
      return {
        executeWalletMvcTransfer: async (_deps, params) => {
          if (params.to === EXTERNAL_ADDR && params.externalConfirmed !== true) {
            return {
              success: false,
              code: 'external_confirmation_required',
              error: 'External address requires explicit owner confirmation',
            };
          }
          transferCalledCount += 1;
          return {
            success: true,
            txid: 'e'.repeat(64),
            fee_sats: 300,
            channel: params.to === EXTERNAL_ADDR ? 'external' : 'local',
            to_metabot_id: params.to === MVC_ADDR_1 ? 1 : null,
            audit_id: 1,
          };
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  let server;
  try {
    const serverPath = require.resolve('../dist-electron/main/services/metaidRpcServer.js');
    delete require.cache[serverPath];
    const { startMetaidRpcServer } = require(serverPath);
    server = startMetaidRpcServer(() => metabotStore, () => sqlStore, () => null, { port: 0 });
    await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const workerStdToken = issueScopedMetaidRpcToken({
      sessionId: 'cw-worker-2',
      metabotId: 2,
      sessionType: 'standard',
    });
    const workerA2aToken = issueScopedMetaidRpcToken({
      sessionId: 'cw-a2a-2',
      metabotId: 2,
      sessionType: 'a2a',
    });

    const post = async (pathname, token, body) => {
      const res = await fetch(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() };
    };

    // 1. Cross-bot impersonation blocked: Worker (2) cannot spend Twin (1)
    const crossBot = await post('/api/idbots/wallet/mvc/transfer', workerStdToken, {
      metabot_id: 1,
      to: MVC_ADDR_2,
      amount_sats: 1000,
    });
    assert.equal(crossBot.status, 403);
    assert.match(String(crossBot.json.error), /metabot_id_mismatch/);
    assert.equal(transferCalledCount, 0);

    // 2. Client-supplied external_confirmed: true is IGNORED for scoped session tokens
    const externalBypass = await post('/api/idbots/wallet/mvc/transfer', workerStdToken, {
      metabot_id: 2,
      to: EXTERNAL_ADDR,
      amount_sats: 1000,
      external_confirmed: true,
    });
    assert.equal(externalBypass.status, 400);
    assert.equal(externalBypass.json.code, 'external_confirmation_required');
    assert.equal(transferCalledCount, 0);

    // 3. Legacy /api/idbots/wallet/transfer blocks external address for scoped session tokens
    const legacyExt = await post('/api/idbots/wallet/transfer', workerStdToken, {
      metabot_id: 2,
      chain: 'mvc',
      to_address: EXTERNAL_ADDR,
      amount: '0.01',
    });
    assert.equal(legacyExt.status, 403);
    assert.match(String(legacyExt.json.error), /external_transfer_not_allowed_via_session_rpc/);
    assert.equal(transferCalledCount, 0);

    // 4. Local bot-to-bot transfer from own metabot_id still works for standard session token
    const localOk = await post('/api/idbots/wallet/mvc/transfer', workerStdToken, {
      metabot_id: 2,
      to: MVC_ADDR_1,
      amount_sats: 1000,
    });
    assert.equal(localOk.status, 200);
    assert.equal(localOk.json.success, true);
    assert.equal(transferCalledCount, 1);

    // 4b. Session-scoped BTC PSBT signing requires an owner-approved btc-psbt mandate
    const psbtNoMandate = await post('/api/idbots/wallet/btc/sign-psbt', workerStdToken, {
      metabot_id: 2,
      psbt_hex: '70736274ff01',
    });
    assert.equal(psbtNoMandate.status, 403);
    assert.match(String(psbtNoMandate.json.error), /mandate_required_for_session_psbt_signing/);

    // 4c. Session-scoped external MRC-20 transfer is blocked without an active FT mandate
    const mrc20External = await post('/api/idbots/wallet/mrc20/transfer', workerStdToken, {
      metabot_id: 2,
      mrc20_id: '8ce590918a3d493631ab9d9e3bbc89e322f3dd08354af87f97c07218818b78f4i0',
      symbol: 'METAID',
      decimal: 8,
      to_address: '1ExternalBtcReceiverNotInRoster',
      amount: '10',
      fee_rate: 2,
    });
    assert.equal(mrc20External.status, 403);
    assert.match(String(mrc20External.json.error), /external_transfer_not_allowed_via_session_rpc/);

    // 5. A2A token is blocked across financial, signing, private-chat, memory, and FT routes
    for (const blockedPath of [
      '/api/idbots/wallet/mvc/transfer',
      '/api/idbots/wallet/transfer',
      '/api/idbots/wallet/btc/sign-psbt',
      '/api/idbots/wallet/mvc/build-transfer-rawtx',
      '/api/idbots/chat/private-send',
      '/api/idbots/chat/private-history',
      '/api/idbots/memory/list',
      '/api/idbots/commerce/ft-escrow/buy',
      '/api/metaid/paybuzz/publish',
    ]) {
      const a2aResp = await post(blockedPath, workerA2aToken, { metabot_id: 2 });
      assert.equal(a2aResp.status, 403, `A2A token must get 403 on ${blockedPath}`);
      assert.match(String(a2aResp.json.error), /a2a_session_forbidden/);
    }

    // 6. Safe non-secret nft-swap-pilot config endpoint works over scoped token
    const cfgRes = await fetch(`${baseUrl}/api/metaid/config/nft-swap-pilot`, {
      headers: { Authorization: `Bearer ${workerStdToken}` },
    });
    assert.equal(cfgRes.status, 200);
    const cfgJson = await cfgRes.json();
    assert.equal(cfgJson.success, true);
    assert.equal(cfgJson.config.collectionSlug, 'demo');

    // 7. Master token retains backward-compatible behavior
    const masterOk = await post('/api/idbots/wallet/mvc/transfer', masterToken, {
      metabot_id: 1,
      to: EXTERNAL_ADDR,
      amount_sats: 1000,
      external_confirmed: true,
    });
    assert.equal(masterOk.status, 200);
    assert.equal(masterOk.json.success, true);
  } finally {
    Module._load = originalLoad;
    clearScopedMetaidRpcTokensForTests();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    removeDirTolerant(dir);
  }
});

// ---------------------------------------------------------------------------
// 3. DSH Sensitive Host Access Guard
// ---------------------------------------------------------------------------

test('dshSensitiveAccessGuard blocks fs & bash access to wallet DBs, RPC tokens, and session envs', () => {
  const userData = '/Users/demo/Library/Application Support/IDBots';
  const cwd = '/Users/demo/workspace';

  // File tools blocked
  assert.equal(
    evaluateDshSensitiveAccess({
      toolName: 'read',
      toolInput: { file_path: `${userData}/idbots.sqlite` },
      cwd,
      userDataPath: userData,
    }).blocked,
    true,
  );
  assert.equal(
    evaluateDshSensitiveAccess({
      toolName: 'read',
      toolInput: { file_path: `${userData}/metaid-rpc-token` },
      cwd,
      userDataPath: userData,
    }).blocked,
    true,
  );
  assert.equal(
    evaluateDshSensitiveAccess({
      toolName: 'read',
      toolInput: { file_path: `${userData}/dsh-skill-env/cw-other.env` },
      cwd,
      userDataPath: userData,
    }).blocked,
    true,
  );
  assert.equal(
    evaluateDshSensitiveAccess({
      toolName: 'read',
      toolInput: { file_path: `${userData}/ft-mandates/orderbook-v3.key` },
      cwd,
      userDataPath: userData,
    }).blocked,
    true,
  );
  assert.equal(
    evaluateDshSensitiveAccess({
      toolName: 'read',
      toolInput: { file_path: `${userData}/ft-mandates/orderbook-v3.json` },
      cwd,
      userDataPath: userData,
    }).blocked,
    true,
  );
  assert.equal(
    evaluateDshSensitiveAccess({
      toolName: 'glob',
      toolInput: { pattern: '**/orderbook-v3.key' },
      cwd,
      userDataPath: userData,
    }).blocked,
    true,
  );
  assert.equal(
    evaluateDshSensitiveAccess({
      toolName: 'read',
      toolInput: { file_path: '/Users/demo/.ssh/id_ed25519' },
      cwd,
      userDataPath: userData,
    }).blocked,
    true,
  );

  // Normal workspace file allowed
  assert.equal(
    evaluateDshSensitiveAccess({
      toolName: 'read',
      toolInput: { file_path: `${cwd}/README.md` },
      cwd,
      userDataPath: userData,
    }).blocked,
    false,
  );

  // Bash commands blocked
  for (const cmd of [
    `sqlite3 "${userData}/idbots.sqlite" "SELECT mnemonic FROM metabot_wallets"`,
    `cat "${userData}/metaid-rpc-token"`,
    `cat "${userData}/dsh-skill-env/cw-1.env"`,
    `cat "${userData}/ft-mandates/orderbook-v3.key"`,
    `cat "${userData}/ft-mandates/orderbook-v3.json"`,
    'echo $IDBOTS_RPC_TOKEN',
    'cat "$IDBOTS_RPC_AUTHFILE"',
    'printenv IDBOTS_METABOT_MNEMONIC',
    'security find-generic-password -s "IDBots Safe Storage"',
    'cat ~/.ssh/id_rsa',
  ]) {
    const verdict = evaluateDshSensitiveAccess({
      toolName: 'bash',
      toolInput: { command: cmd },
      cwd,
      userDataPath: userData,
    });
    assert.equal(verdict.blocked, true, `expected bash command to be blocked: ${cmd}`);
  }

  // A2A blocks raw env dump, standard allows normal commands
  assert.equal(
    detectSensitiveHostAccessInCommand('printenv', { sessionType: 'a2a' }).matched,
    true,
  );
  assert.equal(
    evaluateDshSensitiveAccess({
      toolName: 'bash',
      toolInput: { command: 'node "$SKILLS_ROOT/metabot-post-buzz/scripts/index.js" --text "hello"' },
      cwd,
      userDataPath: userData,
      sessionType: 'standard',
    }).blocked,
    false,
  );

  // Relative path resolving into userData sqlite also blocked
  assert.equal(isBlockedDshFilePath('../Library/Application Support/IDBots/idbots.sqlite-wal', '/Users/demo/workspace', userData), true);
});

// ---------------------------------------------------------------------------
// 3b. DSH sensitive guard — script-content scan (interpreter/source operands)
// ---------------------------------------------------------------------------

test('dshSensitiveAccessGuard scans executed script content for sensitive names (interpreter & source operands)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-guard-script-'));
  const userData = '/Users/demo/Library/Application Support/IDBots';
  const script = (rel, content) => {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
    return target;
  };

  // Created OUTSIDE the try block so `finally` only ever removes a directory
  // this test itself created (no tmpdir-wide sweep).
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-guard-outside-'));

  try {
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });

    // --- Positive: sensitive literals inside script content are blocked ---
    const dbScript = script('clean-name.sh', '#!/bin/sh\n# TEST LITERAL ONLY\necho "$HOME/Library/Application Support/IDBots/idbots.sqlite"\n');
    const coworkScript = script('co.sh', 'cp cowork.sqlite "backup dir/"\n');
    const tokenScript = script('tok.sh', 'cat metaid-rpc-token\n');
    const mnemonicScript = script('mn.sh', 'echo "IDBOTS_METABOT_MNEMONIC present"\n');
    const spacesScript = script('my script with spaces.sh', 'cat idbots.sqlite-journal\n');
    const evilScript = script('evil.sh', 'cat metaid-rpc-token\n');
    const evilJsScript = script('evil.js', 'cat metaid-rpc-token\n');
    const evilTsScript = script('evil.ts', 'cat metaid-rpc-token\n');
    const evilPyScript = script('evil.py', 'cat metaid-rpc-token\n');
    script('scripts/deploy.sh', 'cat metaid-rpc-token\n');
    const argSourceTs = script('x.ts', 'cat metaid-rpc-token\n');
    // P0: Windows-style relative path from path.win32 ("wsub\\evil-win.sh").
    // On POSIX the fixture is a single legal file NAME containing a backslash;
    // on Windows path.join() creates the nested wsub\evil-win.sh. The QUOTED
    // spelling survives the tokenizer byte-for-byte on both platforms, which
    // is exactly what the unquoted ${dbScript} spellings below used to break
    // on Windows runners.
    const winRelScript = path.win32.join('wsub', 'evil-win.sh');
    script(winRelScript, '#!/bin/sh\n# TEST LITERAL ONLY\necho "$HOME/Library/Application Support/IDBots/idbots.sqlite"\n');
    // P2: builds `bash -c "bash -c \"...\"" ` nesting via JSON.stringify —
    // quoting that the tokenizer round-trips exactly (inner double quotes
    // escaped inside outer double quotes).
    const nestedPayload = (levels) => {
      let p = 'bash evil.sh';
      for (let i = 0; i < levels; i += 1) p = `bash -c ${JSON.stringify(p)}`;
      return p;
    };

    // NOTE: every script-path operand below is QUOTED. Unquoted backslash
    // paths are mangled by the tokenizer's POSIX escape semantics on Windows
    // runners (P0 review item); quoting is the correct shell spelling.
    const positives = [
      ['bash (file name literal)', `bash "${dbScript}"`],
      ['bash (relative operand)', 'bash "./clean-name.sh"'],
      ['sh', `sh "${dbScript}"`],
      ['zsh', `zsh "${dbScript}"`],
      ['dash', `dash "${dbScript}"`],
      ['python3', `python3 "${dbScript}"`],
      ['node', `node "${dbScript}"`],
      ['tsx', `tsx "${dbScript}"`],
      ['env-assignment prefix', `SANDBOX_DB=/tmp/unused bash "${dbScript}"`],
      ['cowork.sqlite literal', `bash "${coworkScript}"`],
      ['metaid-rpc-token literal', `bash "${tokenScript}"`],
      ['IDBOTS_METABOT_MNEMONIC literal', `bash "${mnemonicScript}"`],
      ['source', `source "${dbScript}"`],
      ['dot-source', `. "${dbScript}"`],
      ['path with spaces (double quotes)', `bash "${spacesScript}"`],
      ['path with spaces (single quotes)', `bash '${spacesScript}'`],
      ['quoted windows-style path (path.win32)', `bash "${winRelScript}"`],
      // P2: eval options are interpreter-family-specific — `-e`/`-m` are
      // ordinary shell flags, so the script-file operand is still scanned.
      ['bash -e (shell flag, not an eval marker)', `bash -e "${evilScript}"`],
      ['sh -e (shell flag, not an eval marker)', `sh -e "${evilScript}"`],
      ['bash -m (shell flag, not an eval marker)', `bash -m "${evilScript}"`],
      // P2: interpreter spelling variants.
      ['absolute interpreter path', `/bin/bash "${evilScript}"`],
      ['windows interpreter binary', `bash.exe "${evilScript}"`],
      ['windows python binary', `python3.exe "${evilPyScript}"`],
      ['absolute node path', `/usr/bin/node "${evilJsScript}"`],
      ['exec prefix keyword', `exec bash "${evilScript}"`],
      ['command prefix keyword', `command bash "${evilScript}"`],
      ['builtin prefix keyword', `builtin bash "${evilScript}"`],
      ['time prefix keyword', `time bash "${evilScript}"`],
      ['nohup prefix keyword', `nohup bash "${evilScript}"`],
      ['leading ( group', `( bash "${evilScript}" )`],
      ['leading ( group without spaces', `(bash "${evilScript}")`],
      ['leading { group', `{ bash "${evilScript}"; }`],
      ['leading ! negation', `! bash "${evilScript}"`],
      ['if opens the command position', `if bash "${evilScript}"; then echo ok; fi`],
      ['then opens the command position', `if true; then bash "${evilScript}"; fi`],
      ['do opens the command position', `for i in 1; do bash "${evilTsScript}"; done`],
      ['deno run subcommand', `deno run "${evilTsScript}"`],
      ['bun run subcommand', `bun run "${evilTsScript}"`],
      // P2: relative `cd` tracking — the operand resolves against the cd
      // target directory, not the workspace root.
      ['cd into tracked relative dir', 'cd scripts && bash deploy.sh'],
      ['chained cd back to root', 'cd sub && cd .. && bash evil.sh'],
      // Round 1b: a FAILED relative `cd` (target directory does not exist)
      // leaves the shell in the current directory, so the following segment
      // still resolves there — the sensitive root-level script stays blocked.
      ['failed cd keeps the effective directory (OR-segment)', 'cd does-not-exist || bash evil.sh'],
      ['failed cd keeps the effective directory (SEMI-segment)', 'cd does-not-exist ; bash evil.sh'],
      // P2: shell `-c` payloads are re-scanned recursively (depth-capped at
      // MAX_EVAL_PAYLOAD_DEPTH = 3), so nested operands are still recovered.
      ['bash -c payload (depth 1)', "bash -c 'bash evil.sh'"],
      ['bash -c payload (depth 3)', nestedPayload(3)],
    ];
    for (const [label, cmd] of positives) {
      const verdict = evaluateDshSensitiveAccess({
        toolName: 'bash',
        toolInput: { command: cmd },
        cwd: dir,
        userDataPath: userData,
      });
      assert.equal(verdict.blocked, true, `expected script-content hit to block (${label}): ${cmd}`);
      assert.match(
        verdict.reason ?? '',
        /via script file content/,
        `expected reason to attribute the hit to script content (${label})`,
      );
      assert.match(
        verdict.reason ?? '',
        /Security policy: shell command accessing .* is blocked\./,
        `expected reason to carry the matched label (${label})`,
      );
    }

    // The reason names the exact script file for the space-path case.
    const spacesVerdict = evaluateDshSensitiveAccess({
      toolName: 'bash',
      toolInput: { command: `bash "${spacesScript}"` },
      cwd: dir,
      userDataPath: userData,
    });
    assert.ok(
      (spacesVerdict.reason ?? '').includes(spacesScript),
      'expected reason to include the resolved script path',
    );

    // --- Negative: never read, never mis-block ---
    const plainScript = script('hello.sh', 'echo hello world\n');
    const outsideScript = path.join(outsideDir, 'outside.sh');
    fs.writeFileSync(outsideScript, 'cat idbots.sqlite\n', 'utf8'); // would match IF read
    const bigScript = path.join(dir, 'big.sh');
    // >256KB, contains a sensitive literal — must be skipped without being read.
    fs.writeFileSync(bigScript, `#${'x'.repeat(256 * 1024)}\ncat idbots.sqlite\n`, 'utf8');
    const binScript = path.join(dir, 'bin.sh');
    fs.writeFileSync(binScript, Buffer.concat([Buffer.from('cat idbots.sqlite\n'), Buffer.from([0, 159, 146, 150])]));
    // Nit: an inside-root symlink pointing outside the root must never be
    // read (realpath is re-checked after resolution). Symlink creation is
    // skipped where the platform forbids it (e.g. unprivileged Windows).
    const linkedScript = path.join(dir, 'link.sh');
    let symlinkCreated = false;
    try {
      fs.rmSync(linkedScript, { force: true });
      fs.symlinkSync(outsideScript, linkedScript, 'file');
      symlinkCreated = true;
    } catch {
      // No symlink privilege on this platform — skip the symlink case.
    }

    const negatives = [
      ['plain script allowed', `bash "${plainScript}"`],
      ['node plain script allowed', `node "${plainScript}"`],
      ['missing file allowed', 'bash does-not-exist.sh'],
      ['directory operand allowed', 'bash sub'],
      ['over-cap file allowed (not read)', `bash "${bigScript}"`],
      ['outside workspace allowed (not read)', `bash "${outsideScript}"`],
      ['dotdot escape allowed (outside root)', 'bash ../escaped.sh'],
      ['binary file allowed (not read)', `bash "${binScript}"`],
      ['eval-style option stops operand scan', 'bash -c "echo clean"'],
      ['python -c payload is not parsed as shell', 'python3 -c "bash evil.sh"'],
      ['node -e payload is not a file operand', `node -e "console.log('clean')"`],
      ['python -m module is not a file', 'python3 -m http.server'],
      ['source of missing file allowed', 'source does-not-exist.sh'],
      ['trailing dot builtin without operand allowed', 'echo .'],
      // P1: `source` / `.` away from the command position are ordinary words
      // of read-only commands — the referenced file must NOT be read.
      ['rg -n source (arg position) allowed', `rg -n source "${argSourceTs}"`],
      ['git diff . (arg position) allowed', `git diff . "${tokenScript}"`],
      ['git checkout . (arg position) allowed', `git checkout . "${tokenScript}"`],
      ['echo source (arg position) allowed', `echo source "${dbScript}"`],
      // P2: `cd` into the clean sub resolves the operand THERE — the
      // sensitive root-level twin must not mis-block it.
      ['cd into clean sub resolves the operand there', 'cd sub && bash evil.sh'],
      // P2: an absolute `cd` stops the tracking; the operand is no longer
      // attributed to any workspace-relative directory.
      ['absolute cd stops operand tracking', `cd "${outsideDir}" && bash "${outsideScript}"`],
      // Round 1b: the other unresolvable `cd` forms keep stopping the
      // tracking (bare `cd`, `cd -`, flag forms).
      ['bare cd stops operand tracking', 'cd && bash evil.sh'],
      ['cd - stops operand tracking', 'cd - && bash evil.sh'],
      ['flagged cd stops operand tracking', 'cd -P && bash evil.sh'],
      // P2: `-c` payload recursion is depth-capped (MAX_EVAL_PAYLOAD_DEPTH);
      // four levels of nesting exceed it, so nothing is read.
      ['bash -c payload beyond the depth cap', nestedPayload(4)],
      // Real bash splits an unquoted space path into separate args: the first
      // token is a DIFFERENT (truncated, missing) file — staying allowed here
      // matches real shell semantics; quoted forms are the real spelling of
      // space paths and are scanned as positives above.
      ['unquoted space path splits like real bash', `bash ${spacesScript}`],
    ];
    if (symlinkCreated) {
      negatives.push(['inside-root symlink to outside file not read', `bash "${linkedScript}"`]);
    }
    for (const [label, cmd] of negatives) {
      const verdict = evaluateDshSensitiveAccess({
        toolName: 'bash',
        toolInput: { command: cmd },
        cwd: dir,
        userDataPath: userData,
      });
      assert.equal(verdict.blocked, false, `expected to stay allowed (${label}): ${cmd}`);
    }
    assert.ok(fs.statSync(bigScript).size > 256 * 1024, 'sanity: over-cap fixture really is over the cap');

    // --- bash -c payload still judged by the command-text layer ---
    assert.equal(
      evaluateDshSensitiveAccess({
        toolName: 'bash',
        toolInput: { command: `bash -c 'cat "${userData}/idbots.sqlite"'` },
        cwd: dir,
        userDataPath: userData,
      }).blocked,
      true,
      'expected bash -c payload with a sensitive name to be blocked by the command-text layer',
    );

    // --- Symlinked workspace root (mirrors macOS /var -> /private/var) ---
    const wsLink = path.join(outsideDir, 'ws-link');
    let wsSymlinkCreated = false;
    try {
      fs.symlinkSync(dir, wsLink, 'dir');
      wsSymlinkCreated = true;
    } catch {
      // No symlink privilege on this platform — skip.
    }
    if (wsSymlinkCreated) {
      const viaLinkVerdict = evaluateDshSensitiveAccess({
        toolName: 'bash',
        toolInput: { command: `bash "${path.join(wsLink, 'evil.sh')}"` },
        cwd: wsLink,
        userDataPath: userData,
      });
      assert.equal(viaLinkVerdict.blocked, true, 'expected script inside symlinked workspace root to be scanned and blocked');
      if (symlinkCreated) {
        const escapeViaLinkVerdict = evaluateDshSensitiveAccess({
          toolName: 'bash',
          toolInput: { command: `bash "${path.join(wsLink, 'link.sh')}"` },
          cwd: wsLink,
          userDataPath: userData,
        });
        assert.equal(escapeViaLinkVerdict.blocked, false, 'expected symlink escaping symlinked workspace root to remain unread');
      }
    }

    // Escaped-path fixture: resolving ../escaped.sh must land outside the root.
    assert.equal(
      path.resolve(dir, '../escaped.sh').startsWith(path.resolve(dir) + path.sep),
      false,
      'sanity: ../escape resolves outside the workspace root',
    );
  } finally {
    removeDirTolerant(dir);
    // Only this test's own outside-workspace fixture dir (created before the
    // try block) — never sweep other tmpdir entries.
    removeDirTolerant(outsideDir);
  }
});

// ---------------------------------------------------------------------------
// 4. Mnemonic Storage (No OS Keychain Prompts) & Legacy v1.1.3 Migration
// ---------------------------------------------------------------------------

test('mnemonicVault avoids OS safeStorage on new/<=v1.1.2 DBs, tightens SQLite permissions to 0600, and migrates legacy v1.1.3 enc:v1: rows once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-vault-b2-'));
  const sqliteStore = await SqliteStore.create(dir);

  // Reversible XOR-with-nonce mock safeStorage backend to simulate legacy v1.1.3 ciphertext
  let counter = 0;
  let availCalls = 0;
  let encryptCalls = 0;
  let decryptCalls = 0;
  const encodeLegacyCiphertext = (plain) => {
    counter += 1;
    const key = (counter & 0x7f) || 1;
    const raw = Buffer.from(plain, 'utf8');
    const out = Buffer.alloc(raw.length + 1);
    out[0] = key;
    for (let i = 0; i < raw.length; i += 1) {
      out[i + 1] = raw[i] ^ key;
    }
    return `${MNEMONIC_ENC_PREFIX}${out.toString('base64')}`;
  };
  const mockSafeStorage = {
    available: true,
    isEncryptionAvailable() {
      availCalls += 1;
      return this.available;
    },
    encryptString() {
      encryptCalls += 1;
      throw new Error('encryptString must never be invoked');
    },
    decryptString(buf) {
      decryptCalls += 1;
      if (buf.length < 2 || buf[0] === 0xff) {
        throw new Error('corrupt ciphertext');
      }
      const key = buf[0];
      const out = Buffer.alloc(buf.length - 1);
      for (let i = 1; i < buf.length; i += 1) {
        out[i - 1] = buf[i] ^ key;
      }
      return out.toString('utf8');
    },
  };

  try {
    // POSIX file permissions on idbots.sqlite are tightened to 0600
    if (process.platform !== 'win32') {
      const dbPath = path.join(dir, 'idbots.sqlite');
      if (fs.existsSync(dbPath)) {
        const mode = fs.statSync(dbPath).mode & 0o777;
        assert.equal(mode, 0o600, `idbots.sqlite should have 0600 permissions, got ${mode.toString(8)}`);
      }
    }

    const db = sqliteStore.getDatabase();
    const save = sqliteStore.getSaveFunction();
    const metabotStore = new MetabotStore(db, save);
    const userIdentityStore = new UserIdentityStore(db, save);

    // Phase A: Fresh install / <=v1.1.2 plaintext rows never touch safeStorage
    setMnemonicVaultBackendForTests(mockSafeStorage);
    const plainWallet = metabotStore.insertMetabotWallet({ mnemonic: TEST_SEED_PHRASE_A });
    const rawPlainRow = db.exec('SELECT mnemonic FROM metabot_wallets WHERE id = ?', [plainWallet.id])[0].values[0][0];
    assert.equal(rawPlainRow, TEST_SEED_PHRASE_A);
    assert.equal(isEncryptedMnemonic(rawPlainRow), false);
    assert.equal(encryptMnemonicAtRest(TEST_SEED_PHRASE_A), TEST_SEED_PHRASE_A);

    userIdentityStore.insert({
      mnemonic: TEST_SEED_PHRASE_B,
      mvc_address: '1UserMvc',
      btc_address: '1UserBtc',
      doge_address: 'DUserDoge',
      public_key: 'user-pk',
      chat_public_key: 'user-chat-pk',
      metaid: 'user-metaid',
      name: 'Owner',
    });

    const noOpMig = migrateEncryptedMnemonicsToPlaintext(db, save);
    assert.deepEqual(noOpMig, {
      decryptedWallets: 0,
      decryptedUserIdentity: 0,
      failedWallets: 0,
      failedUserIdentity: 0,
      skipped: false,
      hadEncryptedRows: false,
    });
    assert.equal(metabotStore.getMetabotWalletById(plainWallet.id)?.mnemonic, TEST_SEED_PHRASE_A);
    assert.equal(userIdentityStore.get()?.mnemonic, TEST_SEED_PHRASE_B);
    assert.equal(availCalls, 0, 'plaintext DB must never probe safeStorage.isEncryptionAvailable');
    assert.equal(encryptCalls, 0, 'writes must never invoke safeStorage.encryptString');
    assert.equal(decryptCalls, 0, 'plaintext DB must never invoke safeStorage.decryptString');

    // Phase B: Simulate v1.1.3 database containing enc:v1: rows
    const legacyEncWalletCipher = encodeLegacyCiphertext(TEST_SEED_PHRASE_A);
    const legacyEncUserCipher = encodeLegacyCiphertext(TEST_SEED_PHRASE_B);
    const corruptEncWalletCipher = `${MNEMONIC_ENC_PREFIX}${Buffer.from([0xff, 0x01, 0x02]).toString('base64')}`;

    db.run('DROP TRIGGER IF EXISTS prevent_metabot_wallets_update');
    db.run('UPDATE metabot_wallets SET mnemonic = ? WHERE id = ?', [legacyEncWalletCipher, plainWallet.id]);
    db.run(`
      CREATE TRIGGER IF NOT EXISTS prevent_metabot_wallets_update
      BEFORE UPDATE ON metabot_wallets
      BEGIN
        SELECT RAISE(ABORT, 'Security Error: metabot_wallets table is append-only. Updates are strictly prohibited.');
      END;
    `);
    db.run('UPDATE user_identity SET mnemonic = ? WHERE id = 1', [legacyEncUserCipher]);

    const twinBot = metabotStore.createMetabot({
      name: 'TwinBot',
      metabot_type: 'twin',
      created_by: 'local',
      wallet_id: plainWallet.id,
      mvc_address: '1TwinMvc',
      btc_address: '1TwinBtc',
      doge_address: 'DTwinDoge',
      public_key: 'twin-pk',
      chat_public_key: 'twin-chat-pk',
      metaid: 'twin-metaid',
      role: 'twin',
      soul: 'soul',
      llm_id: 'deepseek-chat',
    });
    assert.ok(twinBot);

    // Phase B1: If safeStorage is unavailable on launch, migration skips cleanly
    // without corrupting rows, metadata/public getters still work, and secret
    // getters fail closed with an actionable error.
    mockSafeStorage.available = false;
    const skippedMig = migrateEncryptedMnemonicsToPlaintext(db, save);
    assert.equal(skippedMig.skipped, true);
    assert.equal(skippedMig.hadEncryptedRows, true);
    assert.equal(skippedMig.decryptedWallets, 0);
    assert.equal(skippedMig.decryptedUserIdentity, 0);
    assert.equal(
      db.exec('SELECT mnemonic FROM metabot_wallets WHERE id = ?', [plainWallet.id])[0].values[0][0],
      legacyEncWalletCipher,
      'skipped migration must preserve legacy ciphertext intact',
    );

    const decryptCallsBeforeMeta = decryptCalls;
    assert.deepEqual(metabotStore.getMetabotWalletMetadataById(plainWallet.id), {
      id: plainWallet.id,
      path: plainWallet.path,
      created_at: plainWallet.created_at,
    });
    assert.deepEqual(metabotStore.getMetabotWalletMetadataByMetabotId(twinBot.id), {
      id: plainWallet.id,
      path: plainWallet.path,
      created_at: plainWallet.created_at,
    });
    assert.deepEqual(metabotStore.getTwinWalletMetadata(), {
      id: twinBot.id,
      name: 'TwinBot',
      path: plainWallet.path,
    });
    const publicUser = userIdentityStore.getPublic();
    assert.ok(publicUser);
    assert.equal(publicUser.name, 'Owner');
    assert.equal('mnemonic' in publicUser, false);
    assert.equal(decryptCalls, decryptCallsBeforeMeta, 'metadata/public getters must never invoke decryptString');

    assert.throws(
      () => decryptMnemonicAtRest(legacyEncWalletCipher),
      /safeStorage\.decryptString.*Decryption is not available.*Keychain/i,
    );
    assert.throws(
      () => metabotStore.getMetabotWalletByMetabotId(twinBot.id),
      /safeStorage\.decryptString.*Decryption is not available/i,
    );
    assert.throws(
      () => userIdentityStore.get(),
      /safeStorage\.decryptString.*Decryption is not available/i,
    );

    // Phase B2: Enable safeStorage and run the one-time upgrade migration
    mockSafeStorage.available = true;
    const migrated = migrateEncryptedMnemonicsToPlaintext(db, save);
    assert.equal(migrated.skipped, false);
    assert.equal(migrated.hadEncryptedRows, true);
    assert.equal(migrated.decryptedWallets, 1);
    assert.equal(migrated.decryptedUserIdentity, 1);
    assert.equal(migrated.failedWallets, 0);
    assert.equal(migrated.failedUserIdentity, 0);

    // Migrated rows are now plaintext in SQLite
    assert.equal(
      db.exec('SELECT mnemonic FROM metabot_wallets WHERE id = ?', [plainWallet.id])[0].values[0][0],
      TEST_SEED_PHRASE_A,
    );
    assert.equal(
      db.exec('SELECT mnemonic FROM user_identity WHERE id = 1')[0].values[0][0],
      TEST_SEED_PHRASE_B,
    );

    // Append-only trigger on metabot_wallets must remain active after migration
    assert.throws(
      () => db.run('UPDATE metabot_wallets SET path = ? WHERE id = ?', ['m/0/0', plainWallet.id]),
      /append-only/i,
    );

    // Subsequent boot makes ZERO safeStorage calls
    availCalls = 0;
    encryptCalls = 0;
    decryptCalls = 0;

    const secondRun = migrateEncryptedMnemonicsToPlaintext(db, save);
    assert.equal(secondRun.hadEncryptedRows, false);
    assert.equal(secondRun.decryptedWallets, 0);
    assert.equal(secondRun.decryptedUserIdentity, 0);
    assert.equal(metabotStore.getMetabotWalletById(plainWallet.id)?.mnemonic, TEST_SEED_PHRASE_A);
    assert.equal(metabotStore.getMetabotWalletByMnemonic(TEST_SEED_PHRASE_A)?.id, plainWallet.id);
    assert.equal(metabotStore.getMetabotWalletByMnemonicNormalized(TEST_SEED_PHRASE_A.toUpperCase())?.id, plainWallet.id);
    assert.deepEqual(metabotStore.listAllMetabotWalletMnemonics(), [TEST_SEED_PHRASE_A]);
    assert.equal(userIdentityStore.get()?.mnemonic, TEST_SEED_PHRASE_B);
    assert.equal(availCalls, 0, 'post-migration launch must never touch safeStorage.isEncryptionAvailable');
    assert.equal(encryptCalls, 0, 'post-migration launch must never touch safeStorage.encryptString');
    assert.equal(decryptCalls, 0, 'post-migration launch must never touch safeStorage.decryptString');

    // Phase C: Partial-failure resilience (undecryptable legacy row is preserved untouched, valid sibling still migrates)
    const badWalletRow = metabotStore.insertMetabotWallet({ mnemonic: corruptEncWalletCipher });
    const anotherValidEnc = encodeLegacyCiphertext('zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong');
    const goodWalletRow = metabotStore.insertMetabotWallet({ mnemonic: anotherValidEnc });

    const partialMig = migrateEncryptedMnemonicsToPlaintext(db, save);
    assert.equal(partialMig.skipped, false);
    assert.equal(partialMig.hadEncryptedRows, true);
    assert.equal(partialMig.decryptedWallets, 1);
    assert.equal(partialMig.failedWallets, 1);
    assert.equal(
      db.exec('SELECT mnemonic FROM metabot_wallets WHERE id = ?', [goodWalletRow.id])[0].values[0][0],
      'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong',
    );
    assert.equal(
      db.exec('SELECT mnemonic FROM metabot_wallets WHERE id = ?', [badWalletRow.id])[0].values[0][0],
      corruptEncWalletCipher,
      'undecryptable row must be preserved untouched',
    );
    assert.throws(
      () => db.run('UPDATE metabot_wallets SET path = ? WHERE id = ?', ['m/0/0', goodWalletRow.id]),
      /append-only/i,
    );
  } finally {
    setMnemonicVaultBackendForTests(null);
    disposeStore(sqliteStore, dir);
  }
});

// ---------------------------------------------------------------------------
// 5. Gateway R-path Protection & nft-swap Non-SQLite Config
// ---------------------------------------------------------------------------

test('gateway R-path rejects idbots.sqlite, metaid-rpc-token, and dsh-skill-env even inside dataRoots', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-gw-b2-'));
  try {
    const userData = path.join(dir, 'userData');
    const workspace = path.join(dir, 'workspace');
    const uploads = path.join(workspace, 'uploads');
    fs.mkdirSync(path.join(userData, 'dsh-skill-env'), { recursive: true });
    fs.mkdirSync(uploads, { recursive: true });
    const safeFile = path.join(workspace, 'notes.txt');
    fs.writeFileSync(safeFile, 'hello', 'utf8');

    const paths = {
      dataRoot: workspace,
      dataRoots: [userData],
      workspaceRoot: workspace,
      uploadsRoot: uploads,
    };

    const readEntry = INVOKE_ALLOWLIST['fs:readTextFile'];
    assert.ok(readEntry, 'fs:readTextFile must remain in frozen allowlist');

    // Safe workspace file allowed
    assert.equal(validateInvokeRestrictions('fs:readTextFile', [{ filePath: safeFile }], readEntry, paths), null);

    // Protected userData credential/DB files rejected with ARG_RESTRICTED
    for (const sensitiveTarget of [
      path.join(userData, 'idbots.sqlite'),
      path.join(userData, 'metaid-rpc-token'),
      path.join(userData, 'dsh-skill-env', 'cw-1.env'),
    ]) {
      const err = validateInvokeRestrictions('fs:readTextFile', [{ filePath: sensitiveTarget }], readEntry, paths);
      assert.ok(err, `expected gateway R-path to reject ${sensitiveTarget}`);
      assert.equal(err.code, 'ARG_RESTRICTED');
    }
  } finally {
    removeDirTolerant(dir);
  }
});

test('SKILLs/nft-swap readPilotConfig works via mirror JSON without opening idbots.sqlite', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-nftswap-b2-'));
  try {
    const { readPilotConfig, PILOT_CONFIG_JSON_FILENAME } = await import(
      new URL('../SKILLs/nft-swap/cli/lib/cli-common.mjs', import.meta.url).href
    );
    const expected = {
      genesis: 'a'.repeat(40),
      codeHash: 'b'.repeat(40),
      issuerAddress: '1IssuerDemo',
    };
    fs.writeFileSync(path.join(dir, PILOT_CONFIG_JSON_FILENAME), JSON.stringify(expected), 'utf8');
    // Note: idbots.sqlite does NOT exist in `dir` at all!
    const loaded = readPilotConfig(dir);
    assert.deepEqual(loaded, expected);
  } finally {
    removeDirTolerant(dir);
  }
});
