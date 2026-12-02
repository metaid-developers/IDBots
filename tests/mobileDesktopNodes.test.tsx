import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  renameNode,
  revokeNode,
  sendCode,
  verifyCode,
  type GetMeResult,
  type NodeSummary,
} from '../src/mobile/login/loginApi.ts';
import {
  buildNodeAppUrl,
  probeSessionRecoveryDetailed,
  resolvePostAuthDestination,
} from '../src/mobile/login/sessionRecovery.ts';
import {
  GATEWAY_CLOSE_CODES,
  GatewayClient,
  type WebSocketCloseEvent,
  type WebSocketLike,
  type WebSocketMessageEvent,
} from '../src/mobile/bridge/gatewayClient.ts';
import { uploadFile } from '../src/mobile/bridge/upload.ts';
import {
  buildMobileAppPath,
  buildNodeGatewayWsUrl,
  buildNodeUploadUrl,
  createNodeScopedStorage,
  getActiveNodeId,
  isDesktopNodeId,
} from '../src/mobile/app/nodeContext.ts';
import { toTerminalState } from '../src/mobile/app/appBridge.ts';
import { DesktopOfflineScreen } from '../src/mobile/app/components/GatewayTerminalScreens.tsx';
import { NodeSwitcherSheet } from '../src/mobile/app/components/NodeSwitcherSheet.tsx';
import MeScreen from '../src/mobile/app/screens/MeScreen.tsx';
import { ProfilePage } from '../src/mobile/app/screens/me/ProfilePage.tsx';
import { AccountPage } from '../src/mobile/app/screens/me/AccountPage.tsx';
import { BotEditorForm } from '../src/mobile/app/components/BotEditorForm.tsx';
import { mobileI18n, t } from '../src/mobile/i18n.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface FetchCall {
  input: string;
  init: RequestInit | undefined;
}

async function withStubbedFetch(
  handler: (call: FetchCall) => Response,
  run: (calls: FetchCall[]) => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: FetchCall = { input: String(input), init };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  try {
    await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) ?? null) : null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

class FakeWebSocket implements WebSocketLike {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  url: string;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event: WebSocketCloseEvent) => void) | null = null;
  onmessage: ((event: WebSocketMessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code = 1000, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  emitMessage(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  emitServerClose(code: number, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

const CLOUD_NODE: NodeSummary = {
  id: 't_cloud1',
  kind: 'cloud',
  name: 'Cloud Computer',
  online: true,
  status: 'ready',
  appVersion: '1.0.9',
  contractVersion: '1.0.0',
  lastSeenAt: 1_700_000_000_000,
};

const DESK_MAC: NodeSummary = {
  id: 'd_mac001',
  kind: 'desktop',
  name: 'Home MacBook',
  online: true,
  status: 'online',
  platform: 'darwin',
  appVersion: '1.0.9',
  contractVersion: '1.0.0',
  lastSeenAt: 1_700_000_000_000,
};

const DESK_WIN_OFFLINE: NodeSummary = {
  id: 'd_win002',
  kind: 'desktop',
  name: 'Office PC',
  online: false,
  status: 'offline',
  platform: 'win32',
  appVersion: '1.0.9',
  contractVersion: '1.0.0',
  lastSeenAt: 1_699_999_000_000,
};

const USER = { id: 'u_1', phoneMasked: '+86****1234', createdAt: 1, locale: 'en' as const };
const TENANT_READY = {
  status: 'ready' as const,
  phase: null,
  appVersion: '1.0.9',
  contractVersion: '1.0.0',
  error: null,
};

// ---------------------------------------------------------------------------
// 1. loginApi desktop mode & node management endpoints
// ---------------------------------------------------------------------------

test('loginApi sends mode=desktop without inviteCode and handles NO_DESKTOP_BOUND', async () => {
  await withStubbedFetch(
    (call) => {
      if (call.input === '/api/v1/auth/sms/send') {
        return new Response(JSON.stringify({ resendAfterSec: 60 }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ error: { code: 'NO_DESKTOP_BOUND', message: 'not bound' } }),
        { status: 403 },
      );
    },
    async (calls) => {
      const sent = await sendCode('+8613800001234', 'login', { mode: 'desktop' });
      assert.equal(sent.resendAfterSec, 60);
      assert.equal(
        calls[0].init?.body,
        JSON.stringify({ phone: '+8613800001234', purpose: 'login', mode: 'desktop' }),
      );

      await assert.rejects(
        verifyCode('+8613800001234', '123456', { mode: 'desktop' }),
        (err: Error & { code?: string }) => err.code === 'NO_DESKTOP_BOUND',
      );
    },
  );
});

test('loginApi verifyCode desktop mode returns tenant: null and nodes[]', async () => {
  await withStubbedFetch(
    () =>
      new Response(JSON.stringify({ user: USER, tenant: null, nodes: [DESK_MAC] }), {
        status: 200,
      }),
    async (calls) => {
      const res = await verifyCode('+8613800001234', '246810', { mode: 'desktop' });
      assert.equal(res.tenant, null);
      assert.equal(res.nodes?.length, 1);
      assert.equal(res.nodes?.[0]?.id, 'd_mac001');
      assert.equal(
        calls[0].init?.body,
        JSON.stringify({ phone: '+8613800001234', code: '246810', mode: 'desktop' }),
      );
    },
  );
});

test('loginApi renameNode and revokeNode call /api/v1/nodes/:nodeId', async () => {
  await withStubbedFetch(
    (call) => {
      if (call.init?.method === 'PATCH') {
        return new Response(JSON.stringify({ node: { ...DESK_MAC, name: 'Studio Mac' } }), {
          status: 200,
        });
      }
      return new Response(null, { status: 204 });
    },
    async (calls) => {
      const renamed = await renameNode('d_mac001', '  Studio Mac  ');
      assert.equal(renamed.node.name, 'Studio Mac');
      assert.equal(calls[0].input, '/api/v1/nodes/d_mac001');
      assert.equal(calls[0].init?.method, 'PATCH');
      assert.equal(calls[0].init?.body, JSON.stringify({ deviceName: 'Studio Mac' }));

      const revoked = await revokeNode('d_mac001');
      assert.deepEqual(revoked, { success: true });
      assert.equal(calls[1].input, '/api/v1/nodes/d_mac001');
      assert.equal(calls[1].init?.method, 'DELETE');
    },
  );
});

// ---------------------------------------------------------------------------
// 2. sessionRecovery multi-node & desktop-only routing
// ---------------------------------------------------------------------------

test('sessionRecovery preserves direct /app/ for single cloud-only accounts', async () => {
  const me: GetMeResult = { user: USER, tenant: TENANT_READY, nodes: [CLOUD_NODE] };
  const result = resolvePostAuthDestination(me);
  assert.equal(result.action, 'open-app');
  assert.equal(result.targetUrl, '/app/');
});

test('sessionRecovery auto-enters single online desktop node and picks when offline', () => {
  const onlineMe: GetMeResult = { user: USER, tenant: null, nodes: [DESK_MAC] };
  const onlineRes = resolvePostAuthDestination(onlineMe);
  assert.equal(onlineRes.action, 'open-app');
  assert.equal(onlineRes.targetUrl, '/app/?node=d_mac001');
  assert.equal(onlineRes.nodeId, 'd_mac001');

  const offlineMe: GetMeResult = { user: USER, tenant: null, nodes: [DESK_WIN_OFFLINE] };
  const offlineRes = resolvePostAuthDestination(offlineMe);
  assert.equal(offlineRes.action, 'node-picker');
});

test('sessionRecovery opens node-picker for multi-node unless preferredNodeId is online', async () => {
  const multiMe: GetMeResult = {
    user: USER,
    tenant: TENANT_READY,
    nodes: [CLOUD_NODE, DESK_MAC, DESK_WIN_OFFLINE],
  };

  assert.equal(resolvePostAuthDestination(multiMe).action, 'node-picker');

  const withPref = resolvePostAuthDestination(multiMe, { preferredNodeId: 'd_mac001' });
  assert.equal(withPref.action, 'open-app');
  assert.equal(withPref.targetUrl, '/app/?node=d_mac001');

  // Offline preferred node falls back to picker.
  const withOfflinePref = resolvePostAuthDestination(multiMe, { preferredNodeId: 'd_win002' });
  assert.equal(withOfflinePref.action, 'node-picker');

  // forcePicker always shows node-picker even if preferred is online.
  const forced = await probeSessionRecoveryDetailed(async () => multiMe, {
    preferredNodeId: 'd_mac001',
    forcePicker: true,
  });
  assert.equal(forced.action, 'node-picker');
});

test('buildNodeAppUrl preserves deep-link path and adds ?node=', () => {
  assert.equal(buildNodeAppUrl('d_mac001', '/app/sessions/s1'), '/app/sessions/s1?node=d_mac001');
  assert.equal(buildNodeAppUrl(null, '/app/'), '/app/');
});

// ---------------------------------------------------------------------------
// 3. GatewayClient 4014 desktop-offline & welcome nodeType/capabilities
// ---------------------------------------------------------------------------

test('GatewayClient enters terminal desktop-offline state on close code 4014', async () => {
  FakeWebSocket.instances = [];
  const states: string[] = [];
  const client = new GatewayClient({
    url: 'wss://app.idbots.world/ws?node=d_mac001',
    WebSocketImpl: FakeWebSocket,
    keepaliveIntervalMs: 0,
    connectionTimeoutMs: 0,
  });
  client.onStateChange((s) => states.push(s));

  const ws = FakeWebSocket.instances[0]!;
  assert.equal(ws.url, 'wss://app.idbots.world/ws?node=d_mac001');
  const pending = client.invoke('cowork:listSessions');

  ws.emitServerClose(GATEWAY_CLOSE_CODES.DESKTOP_OFFLINE, 'desktop offline');
  assert.equal(client.getState(), 'desktop-offline');
  assert.equal(toTerminalState('desktop-offline'), 'desktop-offline');
  assert.ok(states.includes('desktop-offline'));
  await assert.rejects(pending, (err: Error & { code?: string }) => err.code === 'OFFLINE');

  // reconnectNow must be a no-op once in terminal desktop-offline state.
  const countBefore = FakeWebSocket.instances.length;
  client.reconnectNow();
  assert.equal(FakeWebSocket.instances.length, countBefore);
  client.close();
});

test('GatewayClient parses optional nodeType and capabilities from welcome frame', () => {
  FakeWebSocket.instances = [];
  const client = new GatewayClient({
    url: 'wss://app.idbots.world/ws?node=d_mac001',
    WebSocketImpl: FakeWebSocket,
    keepaliveIntervalMs: 0,
    connectionTimeoutMs: 0,
  });
  const ws = FakeWebSocket.instances[0]!;
  ws.emitOpen();
  ws.emitMessage({
    v: 1,
    type: 'welcome',
    contractVersion: '1.0.0',
    appVersion: '1.0.9',
    tenantId: 'd_mac001',
    serverTime: Date.now(),
    ready: true,
    phase: 'ready',
    nodeType: 'desktop',
    capabilities: { revealMnemonic: false },
  });

  const info = client.getServerInfo();
  assert.equal(info?.nodeType, 'desktop');
  assert.equal(info?.capabilities?.revealMnemonic, false);
  client.close();
});

// ---------------------------------------------------------------------------
// 4. Node URL forwarding & strict per-node cache isolation
// ---------------------------------------------------------------------------

test('nodeContext forwards ?node= on WS, upload, and in-app paths', async () => {
  assert.equal(getActiveNodeId('?node=d_mac001'), 'd_mac001');
  assert.equal(isDesktopNodeId('d_mac001'), true);
  assert.equal(isDesktopNodeId('t_cloud1'), false);

  assert.equal(
    buildNodeGatewayWsUrl({ protocol: 'https:', host: 'app.idbots.world', search: '?node=d_mac001' }),
    'wss://app.idbots.world/ws?node=d_mac001',
  );
  assert.equal(
    buildNodeGatewayWsUrl({ protocol: 'https:', host: 'app.idbots.world', search: '' }),
    'wss://app.idbots.world/ws',
  );
  assert.equal(buildMobileAppPath('/app/', 'd_mac001'), '/app/?node=d_mac001');
  assert.equal(buildMobileAppPath('/app/', null), '/app/');

  let uploadedUrl = '';
  const blob = new Blob(['hello'], { type: 'text/plain' });
  await uploadFile(blob, {
    name: 'note.txt',
    url: buildNodeUploadUrl('/upload', 'd_mac001'),
    fetchImpl: {
      async upload(req) {
        uploadedUrl = req.url;
        return { status: 200, body: JSON.stringify({ path: '/tmp/note.txt', size: 5, mime: 'text/plain' }) };
      },
    },
  });
  assert.equal(uploadedUrl, '/upload?node=d_mac001&name=note.txt');
});

test('createNodeScopedStorage isolates Desktop nodes from Cloud and from each other', () => {
  const base = new MemoryStorage();
  const cloudStorage = createNodeScopedStorage(base, null)!;
  const macStorage = createNodeScopedStorage(base, 'd_mac001')!;
  const winStorage = createNodeScopedStorage(base, 'd_win002')!;

  cloudStorage.setItem('idbots.mobile.openSessionId.v1', 'cloud-sess-1');
  macStorage.setItem('idbots.mobile.openSessionId.v1', 'mac-sess-9');
  winStorage.setItem('idbots.mobile.openSessionId.v1', 'win-sess-7');

  assert.equal(cloudStorage.getItem('idbots.mobile.openSessionId.v1'), 'cloud-sess-1');
  assert.equal(macStorage.getItem('idbots.mobile.openSessionId.v1'), 'mac-sess-9');
  assert.equal(winStorage.getItem('idbots.mobile.openSessionId.v1'), 'win-sess-7');

  macStorage.clear();
  assert.equal(macStorage.getItem('idbots.mobile.openSessionId.v1'), null);
  assert.equal(cloudStorage.getItem('idbots.mobile.openSessionId.v1'), 'cloud-sess-1');
  assert.equal(winStorage.getItem('idbots.mobile.openSessionId.v1'), 'win-sess-7');
});

// ---------------------------------------------------------------------------
// 5. Desktop Offline screen, Node Switcher, and Desktop-mode UI adaptations
// ---------------------------------------------------------------------------

test('DesktopOfflineScreen renders title, node name, checklist, retry and switch buttons', () => {
  for (const lang of ['zh', 'en'] as const) {
    mobileI18n.setLanguage(lang);
    const html = renderToStaticMarkup(
      <DesktopOfflineScreen nodeId="d_mac001" nodeName="Home MacBook" />,
    );
    assert.ok(html.includes('data-testid="gateway-desktop-offline"'));
    assert.ok(html.includes('Home MacBook'));
    assert.ok(html.includes(t('mobile.gateway.desktopOfflineTitle')));
    assert.ok(html.includes('data-testid="gateway-desktop-offline-retry"'));
    assert.ok(html.includes('data-testid="gateway-desktop-offline-switch"'));
  }
});

test('NodeSwitcherSheet renders cloud + desktop nodes with rename/revoke actions for desktop only', () => {
  mobileI18n.setLanguage('en');
  const html = renderToStaticMarkup(
    <NodeSwitcherSheet
      nodes={[CLOUD_NODE, DESK_MAC, DESK_WIN_OFFLINE]}
      activeNodeId="d_mac001"
      hasCloudNode={true}
      onRefresh={async () => undefined}
      onClose={() => undefined}
    />,
  );
  assert.ok(html.includes('data-testid="node-switcher-item-t_cloud1"'));
  assert.ok(html.includes('data-testid="node-switcher-item-d_mac001"'));
  assert.ok(html.includes('data-testid="node-rename-btn-d_mac001"'));
  assert.ok(html.includes('data-testid="node-revoke-btn-d_mac001"'));
  assert.ok(!html.includes('data-testid="node-rename-btn-t_cloud1"'));
  assert.ok(!html.includes('data-testid="node-revoke-btn-t_cloud1"'));
});

test('Desktop-mode UI hides cloud-only credits/usage/invite/delete and remote mnemonic export', () => {
  mobileI18n.setLanguage('en');

  const meHtml = renderToStaticMarkup(
    <MeScreen
      canPurchase={false}
      onOpenPurchase={() => undefined}
      onMintNft={() => undefined}
      onOpenNotification={async () => false}
      isDesktopNode={true}
      canRevealMnemonic={false}
      activeNodeName="Home MacBook"
      nodes={[DESK_MAC]}
      onOpenNodeSwitcher={() => undefined}
    />,
  );
  assert.ok(meHtml.includes('data-testid="me-desktop-node-card"'));
  assert.ok(meHtml.includes('Home MacBook'));
  assert.ok(!meHtml.includes('data-testid="me-balance-chip"'));
  assert.ok(!meHtml.includes('data-testid="me-compact-credits"'));
  assert.ok(!meHtml.includes('data-testid="me-entry-usage"'));
  assert.ok(!meHtml.includes('data-testid="me-entry-invite"'));

  const profileHtml = renderToStaticMarkup(
    <ProfilePage identity={null} canRevealMnemonic={false} onBack={() => undefined} />,
  );
  assert.ok(profileHtml.includes('data-testid="profile-mnemonic-desktop-disabled"'));
  assert.ok(!profileHtml.includes('data-testid="profile-backup-mnemonic-btn"'));

  const botFixture = {
    id: 1,
    name: 'DesktopBot',
    avatar: null,
    enabled: true,
    metabot_type: 'twin' as const,
    role: '',
    soul: '',
    goal: '',
    bio: '',
    llm_id: null,
    llm_provider: null,
    fallback_llm_id: null,
    fallback_llm_provider: null,
    thinking_effort: null,
    fallback_thinking_effort: null,
    chat_enabled: false,
    auto_reply_enabled: false,
    skill_ids: [],
    created_at: 0,
    updated_at: 0,
  };
  const botDesktopHtml = renderToStaticMarkup(
    <BotEditorForm
      state={{ bot: botFixture, busy: false, outcome: null }}
      brainOptions={[]}
      skills={[]}
      catalogError={null}
      getBalance={async () => ({ success: true, value: '0' })}
      onSave={async () => undefined}
      onClose={() => undefined}
      initialTab="advanced"
      canRevealMnemonic={false}
    />,
  );
  assert.ok(botDesktopHtml.includes('data-testid="bot-mnemonic-desktop-disabled"'));
  assert.ok(!botDesktopHtml.includes('data-testid="bot-backup-mnemonic-btn"'));

  const botCloudHtml = renderToStaticMarkup(
    <BotEditorForm
      state={{ bot: botFixture, busy: false, outcome: null }}
      brainOptions={[]}
      skills={[]}
      catalogError={null}
      getBalance={async () => ({ success: true, value: '0' })}
      onSave={async () => undefined}
      onClose={() => undefined}
      initialTab="advanced"
      canRevealMnemonic={true}
    />,
  );
  assert.ok(botCloudHtml.includes('data-testid="bot-backup-mnemonic-btn"'));
  assert.ok(!botCloudHtml.includes('data-testid="bot-mnemonic-desktop-disabled"'));

  const accountHtml = renderToStaticMarkup(
    <AccountPage
      onBack={() => undefined}
      isDesktopNode={true}
      nodes={[DESK_MAC]}
      onOpenNodeSwitcher={() => undefined}
    />,
  );
  assert.ok(accountHtml.includes('data-testid="account-devices-panel"'));
  assert.ok(accountHtml.includes('data-testid="account-logout"'));
  assert.ok(!accountHtml.includes('data-testid="account-delete"'));
});

test('notification routes keep ?node= when wrapped with buildMobileAppPath and switchToNode rejects synthetic cloud id', async () => {
  const { notificationCenterPath, notificationTargetPath } = await import('../src/mobile/app/notifications/notificationRoutes.ts');
  const { switchToNode } = await import('../src/mobile/app/nodeContext.ts');

  assert.equal(
    buildMobileAppPath(notificationCenterPath('evt-1'), 'd_mac001'),
    '/app/notifications/evt-1?node=d_mac001',
  );
  assert.equal(
    buildMobileAppPath(
      notificationTargetPath({ kind: 'bot_automation', metabotId: 7, section: 'surf', runId: 'r1' }),
      'd_mac001',
    ),
    '/app/bots/7/automation?section=surf&runId=r1&node=d_mac001',
  );

  const storage = new MemoryStorage();
  const navigated: string[] = [];
  switchToNode('d_mac001', { navigate: (url) => navigated.push(url), storage });
  assert.equal(navigated.at(-1), '/app/?node=d_mac001');
  assert.equal(storage.getItem('idbots.mobile.lastNodeId.v1'), 'd_mac001');

  // Synthetic or null cloud target clears stored desktop id and navigates to /app/ (never ?node=cloud).
  switchToNode('cloud', { navigate: (url) => navigated.push(url), storage });
  assert.equal(navigated.at(-1), '/app/');
  assert.equal(storage.getItem('idbots.mobile.lastNodeId.v1'), null);

  switchToNode(null, { navigate: (url) => navigated.push(url), storage });
  assert.equal(navigated.at(-1), '/app/');
});
