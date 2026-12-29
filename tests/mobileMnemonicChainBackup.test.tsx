import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  createSensitiveApi,
  revealMnemonic,
  sendMnemonicReverifyCode,
  verifyMnemonicReverifyCode,
} from '../src/mobile/app/services/sensitiveApi.ts';
import {
  mapSensitiveError,
  MNEMONIC_AUTO_HIDE_SEC,
  MnemonicBackupSheet,
} from '../src/mobile/app/components/MnemonicBackupSheet.tsx';
import { formatChainBackupProgress } from '../src/mobile/app/components/ChainBackupSection.tsx';
import { BotEditorForm, type EditorBrainOption } from '../src/mobile/app/components/BotEditorForm.tsx';
import { ProfilePage } from '../src/mobile/app/screens/me/ProfilePage.tsx';
import { createMobileMockBridge } from '../src/mobile/bridge/mockBridge.ts';
import type { MobileMetabot } from '../src/mobile/bridge/types.ts';
import type { MobileUserIdentity } from '../src/mobile/app/hooks/useIdentity.ts';
import { mobileI18n } from '../src/mobile/i18n.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const brainOptions: EditorBrainOption[] = [
  { providerKey: 'idbots', modelId: 'deepseek-flash', label: 'ID.Bots · deepseek-flash' },
];

const botFixture: MobileMetabot = {
  id: 7,
  wallet_id: 7,
  mvc_address: '1BotAddrExample',
  btc_address: 'bc1qbot',
  doge_address: 'DBot',
  public_key: '02botpub',
  chat_public_key: '02botchatpub',
  name: 'Alpha Twin',
  avatar: null,
  enabled: true,
  metabot_type: 'twin',
  created_by: 'user',
  role: 'Assistant',
  soul: 'Helpful',
  goal: null,
  background: null,
  boss_id: null,
  boss_global_metaid: null,
  llm_id: 'deepseek-flash',
  llm_provider: 'idbots',
  llm_effort: null,
  fallback_llm_id: null,
  fallback_llm_provider: null,
  fallback_llm_effort: null,
  tools: [],
  skills: [],
  allow_chat_skills: [],
  a2a_auto_reply_enabled: true,
  a2a_max_incoming_turns: 10,
  a2a_bye_cooldown_ms: 600_000,
  heartbeat_enabled: false,
  metabot_info_pinid: null,
  metabot_info_txid: null,
  metaid: 'metaid-bot-7',
  globalmetaid: 'idq1bot7',
  bio: null,
  created_at: 1700000000000,
  updated_at: 1700000000000,
};

const identityFixture: MobileUserIdentity = {
  id: 1,
  name: 'Alice',
  metaid: 'metaid-user-1',
  globalmetaid: 'idq1user1',
  mvc_address: '1UserAddrExample',
  btc_address: 'bc1quser',
  doge_address: 'DUser',
  avatar: null,
  sync_state: 'synced',
  sync_error: null,
  created_at: 1700000000000,
};

// ---------------------------------------------------------------------------
// 1. Real C3 sensitiveApi HTTP contract
// ---------------------------------------------------------------------------

test('sensitiveApi (real fetch): sends reverify, verifies code, and reveals user & metabot mnemonics', async () => {
  const calls: Array<{ url: string; method: string; credentials?: string; body: unknown }> = [];
  const api = createSensitiveApi((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method: init?.method ?? 'GET', credentials: init?.credentials, body });

    if (url === '/api/v1/reverify/send') {
      return jsonResponse({ resendAfterSec: 60 });
    }
    if (url === '/api/v1/reverify/verify') {
      return jsonResponse({ reverifyId: 42, expiresAt: Date.now() + 120_000 });
    }
    if (url === '/api/v1/sensitive/reveal-mnemonic') {
      const target = (body as { target?: string }).target;
      return jsonResponse({
        mnemonic:
          target === 'user'
            ? '  word1 word2 word3 word4 word5 word6 word7 word8 word9 word10 word11 word12  '
            : 'bot1 bot2 bot3 bot4 bot5 bot6 bot7 bot8 bot9 bot10 bot11 bot12',
      });
    }
    return jsonResponse({ error: { code: 'NOT_FOUND' } }, 404);
  }) as typeof fetch);

  const sent = await api.sendMnemonicReverifyCode();
  assert.equal(sent.resendAfterSec, 60);

  const verified = await api.verifyMnemonicReverifyCode(' 123456 ');
  assert.equal(verified.reverifyId, 42);

  const userRes = await api.revealMnemonic({ reverifyId: 42, target: 'user' });
  assert.equal(userRes.mnemonic, 'word1 word2 word3 word4 word5 word6 word7 word8 word9 word10 word11 word12');

  const botRes = await api.revealMnemonic({ reverifyId: 42, target: 'metabot', metabotId: 7 });
  assert.equal(botRes.mnemonic, 'bot1 bot2 bot3 bot4 bot5 bot6 bot7 bot8 bot9 bot10 bot11 bot12');

  assert.deepEqual(
    calls.map((c) => ({ url: c.url, method: c.method, credentials: c.credentials, body: c.body })),
    [
      { url: '/api/v1/reverify/send', method: 'POST', credentials: 'same-origin', body: { purpose: 'reveal-mnemonic' } },
      { url: '/api/v1/reverify/verify', method: 'POST', credentials: 'same-origin', body: { purpose: 'reveal-mnemonic', code: '123456' } },
      { url: '/api/v1/sensitive/reveal-mnemonic', method: 'POST', credentials: 'same-origin', body: { reverifyId: 42, target: 'user' } },
      { url: '/api/v1/sensitive/reveal-mnemonic', method: 'POST', credentials: 'same-origin', body: { reverifyId: 42, target: 'metabot', metabotId: 7 } },
    ],
  );
});

test('sensitiveApi (real fetch): propagates C3 error codes and rejects empty code / empty mnemonic', async () => {
  let fetchCalled = false;
  const errorApi = createSensitiveApi((async (input: RequestInfo | URL) => {
    fetchCalled = true;
    const url = String(input);
    if (url === '/api/v1/reverify/send') {
      return jsonResponse({ error: { code: 'RATE_LIMITED', message: 'slow down' } }, 429);
    }
    if (url === '/api/v1/reverify/verify') {
      return jsonResponse({ error: { code: 'CODE_EXPIRED', message: 'expired' } }, 400);
    }
    if (url === '/api/v1/sensitive/reveal-mnemonic') {
      return jsonResponse({ mnemonic: '   ' }, 200);
    }
    return new Response('unauthorized', { status: 401 });
  }) as typeof fetch);

  await assert.rejects(() => errorApi.verifyMnemonicReverifyCode('   '), { code: 'CODE_INVALID' });
  assert.equal(fetchCalled, false, 'empty code must fail locally without fetching');

  await assert.rejects(() => errorApi.sendMnemonicReverifyCode(), { code: 'RATE_LIMITED' });
  await assert.rejects(() => errorApi.verifyMnemonicReverifyCode('654321'), { code: 'CODE_EXPIRED' });
  await assert.rejects(() => errorApi.revealMnemonic({ reverifyId: 1, target: 'user' }), { code: 'EMPTY_MNEMONIC' });
});

test('sensitiveApi (mock mode under VITE_MOBILE_MOCK=1): enforces single-use reverifyId and code validation', async () => {
  const sent = await sendMnemonicReverifyCode();
  assert.equal(sent.resendAfterSec, 60);

  await assert.rejects(() => verifyMnemonicReverifyCode('000000'), { code: 'CODE_EXPIRED' });
  await assert.rejects(() => verifyMnemonicReverifyCode('999999'), { code: 'CODE_INVALID' });
  await assert.rejects(() => verifyMnemonicReverifyCode('123'), { code: 'CODE_INVALID' });

  const v1 = await verifyMnemonicReverifyCode('123456');
  assert.equal(typeof v1.reverifyId, 'number');
  const userReveal = await revealMnemonic({ reverifyId: v1.reverifyId, target: 'user' });
  assert.equal(userReveal.mnemonic.split(/\s+/).length, 12);
  // Single use: replaying the same reverifyId must fail with REVERIFY_REQUIRED.
  await assert.rejects(() => revealMnemonic({ reverifyId: v1.reverifyId, target: 'user' }), {
    code: 'REVERIFY_REQUIRED',
  });

  const v2 = await verifyMnemonicReverifyCode('654321');
  const botReveal = await revealMnemonic({ reverifyId: v2.reverifyId, target: 'metabot', metabotId: 7 });
  assert.equal(botReveal.mnemonic.split(/\s+/).length, 12);
  assert.notEqual(botReveal.mnemonic, userReveal.mnemonic);
});

// ---------------------------------------------------------------------------
// 2. Mock bridge chainBackup implementation
// ---------------------------------------------------------------------------

interface ChainBackupProgressLike {
  phase: string;
  result?: { success: boolean; bots: Array<{ uploadedObjects: number }> };
}

test('mockBridge chainBackup mirrors the fire-and-forget runner: accept receipt, live status, terminal progress, restore', { timeout: 10_000 }, async (t) => {
  const bridge = createMobileMockBridge();
  t.after(() => bridge.destroy());

  const idle = await bridge.electron.chainBackup.status();
  assert.equal(idle.success, true);
  assert.equal(idle.status?.running, false);
  assert.equal(idle.status?.lastResult, null);

  const initialState = await bridge.electron.chainBackup.getState();
  assert.equal(initialState.success, true);
  assert.equal(initialState.states.length, 0);

  const backupProgress: ChainBackupProgressLike[] = [];
  const unsubBackup = bridge.electron.chainBackup.onProgress((data) => backupProgress.push(data));

  // backup() is an accept receipt from the main-process run owner, not the
  // finished result the pre-background-runner handler used to resolve with.
  const receipt = await bridge.electron.chainBackup.backup();
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.reason ?? null, null);
  assert.equal(receipt.status.running, true);
  assert.equal(receipt.status.source, 'manual');

  // A second start while the run is active is refused, never queued as a
  // duplicate run.
  const duplicate = await bridge.electron.chainBackup.backup();
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.reason, 'already-running');

  // A page opened mid-run adopts the live state through status().
  const live = await bridge.electron.chainBackup.status();
  assert.equal(live.status?.running, true);

  // The finished result arrives as the terminal snapshot on chainBackup:progress.
  const terminal = await new Promise<ChainBackupProgressLike>((resolve) => {
    const stop = bridge.electron.chainBackup.onProgress((data) => {
      if (data.result) {
        stop();
        resolve(data);
      }
    });
  });
  unsubBackup();

  assert.equal(terminal.phase, 'done');
  assert.equal(terminal.result?.success, true);
  assert.deepEqual(backupProgress.map((entry) => entry.phase), ['uploading', 'done']);
  assert.ok(terminal.result && terminal.result.bots.length >= 1);
  assert.ok((terminal.result?.bots[0].uploadedObjects ?? 0) > 0);

  const settled = await bridge.electron.chainBackup.status();
  assert.equal(settled.status?.running, false);
  assert.equal(settled.status?.source, null);
  assert.equal(settled.status?.lastResult?.success, true);
  assert.equal(settled.status?.lastError, null);

  const updatedState = await bridge.electron.chainBackup.getState();
  assert.equal(updatedState.success, true);
  assert.equal(updatedState.states.length, 1);
  assert.ok((updatedState.states[0].last_backup_at ?? 0) > 0);

  const restoreProgress: unknown[] = [];
  const unsubRestore = bridge.electron.chainBackup.onRestoreProgress((data) => restoreProgress.push(data));
  const restoreRes = await bridge.electron.chainBackup.restore();
  unsubRestore();

  assert.equal(restoreRes.success, true);
  assert.equal(restoreRes.bots[0].restored, true);
  assert.ok(restoreProgress.length >= 1);
});

// ---------------------------------------------------------------------------
// 3. ChainBackup progress formatting (en + zh)
// ---------------------------------------------------------------------------

test('formatChainBackupProgress formats retry, resume, and segment phases in en and zh', () => {
  const prevLang = mobileI18n.getLanguage();
  try {
    mobileI18n.setLanguage('en');
    assert.match(
      formatChainBackupProgress({ phase: 'uploading', botName: 'Twin', retryAttempt: 2, retryDelayMs: 4200 }),
      /Twin: network unavailable, retry 2 in 5s/,
    );
    assert.match(
      formatChainBackupProgress({
        phase: 'uploading',
        botName: 'Twin',
        resumedSegments: 3,
        segmentsDone: 4,
        segmentsTotal: 6,
      }),
      /Twin: resuming \(3 segments reused\) 4\/6/,
    );
    assert.equal(
      formatChainBackupProgress({ phase: 'uploading', botName: 'Twin', segmentsDone: 2, segmentsTotal: 5 }),
      'uploading: Twin 2/5',
    );
    assert.equal(formatChainBackupProgress({ phase: 'scanning' }), 'scanning');

    mobileI18n.setLanguage('zh');
    assert.match(
      formatChainBackupProgress({ phase: 'uploading', botName: 'Twin', retryAttempt: 1, retryDelayMs: 3000 }),
      /Twin：网络暂时不可用，3 秒后进行第 1 次重试/,
    );
  } finally {
    mobileI18n.setLanguage(prevLang);
  }
});

// ---------------------------------------------------------------------------
// 4. SSR rendering of BotEditorForm, ProfilePage, and MnemonicBackupSheet
// ---------------------------------------------------------------------------

test('BotEditorForm renders Backup Mnemonic card in Advanced tab for edit mode only', () => {
  const editHtml = renderToStaticMarkup(
    React.createElement(BotEditorForm, {
      state: { bot: botFixture, busy: false, outcome: null },
      brainOptions,
      skills: [],
      getBalance: async () => ({ value: '0.001 SPACE' }),
      onSave: async () => undefined,
      initialTab: 'advanced',
    }),
  );
  assert.match(editHtml, /data-testid="bot-panel-advanced"/);
  assert.match(editHtml, /data-testid="bot-mnemonic-backup-card"/);
  assert.match(editHtml, /data-testid="bot-backup-mnemonic-btn"/);

  const createHtml = renderToStaticMarkup(
    React.createElement(BotEditorForm, {
      state: { bot: null, busy: false, outcome: null },
      brainOptions,
      skills: [],
      getBalance: async () => ({ value: '0 SPACE' }),
      onSave: async () => undefined,
    }),
  );
  assert.doesNotMatch(createHtml, /data-testid="bot-mnemonic-backup-card"/);
});

test('ProfilePage renders User Mnemonic Backup and Chain Backup & Restore sections', () => {
  const html = renderToStaticMarkup(
    React.createElement(ProfilePage, {
      identity: identityFixture,
      onBack: () => undefined,
    }),
  );
  assert.match(html, /data-testid="profile-mnemonic-backup-card"/);
  assert.match(html, /data-testid="profile-backup-mnemonic-btn"/);
  assert.match(html, /data-testid="profile-chain-backup-section"/);
  assert.match(html, /data-testid="chain-backup-btn"/);
  assert.match(html, /data-testid="chain-restore-btn"/);
  assert.match(html, /data-testid="chain-backup-last-run"/);
});

test('Desktop-node connections hide remote reveal and show precise desktop backup guidance (CR-DESK-001)', () => {
  const prevLang = mobileI18n.getLanguage();
  mobileI18n.setLanguage('zh');
  try {
    const profileHtml = renderToStaticMarkup(
      React.createElement(ProfilePage, {
        identity: identityFixture,
        canRevealMnemonic: false,
        onBack: () => undefined,
      }),
    );
    // Card stays discoverable; the remote-reveal action is replaced by guidance.
    assert.match(profileHtml, /data-testid="profile-mnemonic-backup-card"/);
    assert.doesNotMatch(profileHtml, /data-testid="profile-backup-mnemonic-btn"/);
    assert.match(profileHtml, /data-testid="profile-mnemonic-desktop-disabled"/);
    assert.match(profileHtml, /「用户身份」/);
    assert.match(profileHtml, /「备份助记词」/);
    assert.doesNotMatch(profileHtml, /data-testid="mnemonic-backup-sheet"/);

    const botHtml = renderToStaticMarkup(
      React.createElement(BotEditorForm, {
        state: { bot: botFixture, busy: false, outcome: null },
        brainOptions,
        skills: [],
        getBalance: async () => ({ value: '0.001 SPACE' }),
        onSave: async () => undefined,
        initialTab: 'advanced',
        canRevealMnemonic: false,
      }),
    );
    assert.match(botHtml, /data-testid="bot-mnemonic-backup-card"/);
    assert.doesNotMatch(botHtml, /data-testid="bot-backup-mnemonic-btn"/);
    assert.match(botHtml, /data-testid="bot-mnemonic-desktop-disabled"/);
    assert.match(botHtml, /该 MetaBot 的设置/);
    assert.doesNotMatch(botHtml, /data-testid="mnemonic-backup-sheet"/);
  } finally {
    mobileI18n.setLanguage(prevLang);
  }
});

test('MnemonicBackupSheet starts on SMS re-verification step with offline warning for both user and metabot targets', () => {
  const userHtml = renderToStaticMarkup(
    React.createElement(MnemonicBackupSheet, {
      target: { kind: 'user' },
      onClose: () => undefined,
    }),
  );
  assert.match(userHtml, /data-testid="mnemonic-backup-sheet"/);
  assert.match(userHtml, /data-step="verify"/);
  assert.match(userHtml, /data-target="user"/);
  assert.match(userHtml, /data-testid="mnemonic-warning"/);
  assert.match(userHtml, /data-testid="mnemonic-sms-code"/);
  assert.match(userHtml, /data-testid="mnemonic-send-code"/);
  assert.match(userHtml, /data-testid="mnemonic-verify-submit"[^>]*disabled/);
  assert.doesNotMatch(userHtml, /data-testid="mnemonic-word-grid"/);

  const botHtml = renderToStaticMarkup(
    React.createElement(MnemonicBackupSheet, {
      target: { kind: 'metabot', metabotId: 7, botName: 'Alpha Twin' },
      onClose: () => undefined,
    }),
  );
  assert.match(botHtml, /data-target="metabot"/);
  assert.match(botHtml, /data-testid="mnemonic-bot-name"[^>]*>Alpha Twin</);
});


test('MnemonicBackupSheet maps SMS provider failure to specific busy copy', () => {
  const prevLang = mobileI18n.getLanguage();
  mobileI18n.setLanguage('zh');
  try {
    assert.equal(
      mapSensitiveError({ code: 'SMS_SEND_FAILED' }),
      '验证码短信暂时发送失败（短信服务繁忙），请稍后再试。',
    );
  } finally {
    mobileI18n.setLanguage(prevLang);
  }
});

// ---------------------------------------------------------------------------
// 5. Security invariants (REQ-E-17)
// ---------------------------------------------------------------------------

test('REQ-E-17 invariants: 60s auto-hide, visibilitychange/background conceal, no storage/logging of secrets', () => {
  assert.equal(MNEMONIC_AUTO_HIDE_SEC, 60);

  const sheetSrc = readFileSync(
    new URL('../src/mobile/app/components/MnemonicBackupSheet.tsx', import.meta.url),
    'utf8',
  );
  const apiSrc = readFileSync(
    new URL('../src/mobile/app/services/sensitiveApi.ts', import.meta.url),
    'utf8',
  );

  assert.match(sheetSrc, /visibilitychange/);
  assert.match(sheetSrc, /onAppStateChange/);
  assert.doesNotMatch(sheetSrc, /localStorage|sessionStorage/);
  assert.doesNotMatch(apiSrc, /localStorage|sessionStorage|console\.(log|info|warn|error|debug)/);
});
