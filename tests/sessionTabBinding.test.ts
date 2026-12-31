import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { createStudioStageHost } from '../src/renderer/features/botBrowser/studioStageHost';
import { createSessionTabBinding, type SessionTabHost } from '../src/renderer/services/sessionTabBinding';
import type {
  BotBrowserTabCommand,
  BotBrowserTabCommandResult,
} from '../src/renderer/features/botBrowser/types';
import type {
  CoworkSession,
  CoworkSessionSummary,
} from '../src/renderer/types/cowork';

type FakeTab = { id: number; uri: string | null; title: string | null };

function createFakeTabBridge() {
  const tabs: FakeTab[] = [{ id: 1, uri: null, title: null }];
  let activeTabId = 1;
  let nextTabId = 2;
  const commands: BotBrowserTabCommand[] = [];

  const snapshot = (action: BotBrowserTabCommand['action'], openedTabId?: number): BotBrowserTabCommandResult => ({
    action,
    ...(openedTabId == null ? {} : { openedTabId }),
    tabs: tabs.map((tab) => ({ ...tab, isActive: tab.id === activeTabId })),
    activeTab: tabs.find((tab) => tab.id === activeTabId)
      ? { ...tabs.find((tab) => tab.id === activeTabId)!, isActive: true }
      : null,
  });

  const respond = (command: BotBrowserTabCommand): BotBrowserTabCommandResult => {
    const action = command.action;
    if (action === 'get-tabs' || action === 'get-active-tab') return snapshot(action);
    if (action === 'open-tab') {
      if (command.uri && command.dedupe !== false) {
        const existing = tabs.find((tab) => tab.uri === command.uri);
        if (existing) {
          activeTabId = existing.id;
          return snapshot(action, existing.id);
        }
      }
      const tab: FakeTab = { id: nextTabId++, uri: command.uri ?? null, title: command.label ?? null };
      tabs.push(tab);
      activeTabId = tab.id;
      return snapshot(action, tab.id);
    }
    if (action === 'switch-tab') {
      const target = Number(command.tabId);
      if (!tabs.some((tab) => tab.id === target)) throw new Error(`tab ${target} does not exist`);
      activeTabId = target;
      return snapshot(action);
    }
    if (action === 'navigate-tab') {
      const target = tabs.find((tab) => tab.id === Number(command.tabId));
      if (!target) throw new Error('tab does not exist');
      target.uri = command.uri ?? null;
      if (command.activate === true) activeTabId = target.id;
      return snapshot(action);
    }
    if (action === 'close-tab') {
      const index = tabs.findIndex((tab) => tab.id === Number(command.tabId));
      if (index !== -1) tabs.splice(index, 1);
      if (!tabs.length) tabs.push({ id: nextTabId++, uri: null, title: null });
      if (activeTabId === Number(command.tabId)) activeTabId = tabs[Math.min(index, tabs.length - 1)]?.id ?? tabs[0].id;
      return snapshot(action);
    }
    throw new Error(`unsupported action: ${action}`);
  };

  return {
    commands,
    tabs,
    get activeTabId() {
      return activeTabId;
    },
    controlTabs: async (command: BotBrowserTabCommand) => {
      commands.push(command);
      return respond(command);
    },
  };
}

function sessionOf(id: string, browserUri?: string | null): CoworkSession {
  return {
    id,
    title: `Session ${id}`,
    messages: [],
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    sessionType: 'browser',
    metabotId: 1,
    browserUri: browserUri ?? null,
    browserTitle: null,
  } as unknown as CoworkSession;
}

function summaryOf(id: string, updatedAt: number): CoworkSessionSummary {
  return {
    id,
    title: `Session ${id}`,
    updatedAt,
    sessionType: 'browser',
    metabotId: 1,
  } as unknown as CoworkSessionSummary;
}

function createFakeHost(bridge: ReturnType<typeof createFakeTabBridge>) {
  const sessions = new Map<string, CoworkSession>();
  const summaries: CoworkSessionSummary[] = [];
  const loadedSessionIds: string[] = [];
  let openId: string | null = null;
  return {
    sessions,
    summaries,
    loadedSessionIds,
    setOpen(id: string | null) {
      openId = id;
    },
    host: {
      controlTabs: bridge.controlTabs,
      getOpenSession: () => (openId ? sessions.get(openId) ?? null : null),
      openSession: async (sessionId: string, canApply: (session: CoworkSession) => boolean) => {
        loadedSessionIds.push(sessionId);
        const session = sessions.get(sessionId) ?? null;
        if (!session || !canApply(session)) return null;
        openId = sessionId;
        return session;
      },
      listBrowserSessions: async () => summaries.length ? summaries : [...sessions.values()].map(
        row => ({ ...summaryOf(row.id, row.updatedAt), metabotId: row.metabotId }),
      ),
    },
  };
}

function installLocalStorage(initial?: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    },
  };
  return {
    store,
    restore() {
      delete (globalThis as { window?: unknown }).window;
    },
  };
}

function navigationCommitted(tabId: number, uri: string, title = 'Page') {
  return {
    type: 'agent-browser:event',
    version: 1,
    event: 'navigation-committed',
    payload: { tabId, uri, title },
  } as const;
}

test('prepareDraftTab reuses the blank active tab without opening one', async () => {
  const bridge = createFakeTabBridge();
  const binding = createSessionTabBinding();
  binding.attach(createFakeHost(bridge).host);

  const tabId = await binding.prepareDraftTab();

  assert.equal(tabId, 1);
  assert.equal(bridge.tabs.length, 1);
  assert.ok(!bridge.commands.some((command) => command.action === 'open-tab'));
});

test('prepareDraftTab opens a fresh tab when the active tab carries a page', async () => {
  const bridge = createFakeTabBridge();
  bridge.tabs[0].uri = 'metaapp://abc';
  const binding = createSessionTabBinding();
  binding.attach(createFakeHost(bridge).host);

  const tabId = await binding.prepareDraftTab();

  assert.equal(tabId, 2);
  assert.equal(bridge.tabs.length, 2);
  assert.equal(bridge.tabs[1].uri, null);
  assert.equal(bridge.activeTabId, 2);
});

test('prepareDraftTab does not steal another session blank tab', async () => {
  const bridge = createFakeTabBridge();
  const binding = createSessionTabBinding();
  binding.attach(createFakeHost(bridge).host);
  await binding.bindNewSession('session-a');

  const tabId = await binding.prepareDraftTab();

  assert.equal(tabId, 2);
  assert.equal(bridge.activeTabId, 2);
});

test('bindNewSession consumes the pending draft tab', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const binding = createSessionTabBinding();
  binding.attach(fakeHost.host);

  const draftTabId = await binding.prepareDraftTab();
  assert.equal(draftTabId, 1);
  await binding.bindNewSession('session-a');
  await binding.revealSessionTab('session-a');

  assert.equal(bridge.tabs.length, 1);
  assert.equal(bridge.activeTabId, 1);
  assert.ok(!bridge.commands.some((command) => command.action === 'open-tab'));
  const result = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-a' });
  assert.equal(result.sessionTab?.id, 1);
});

test('bindNewSession re-chooses when the pending draft tab was closed', async () => {
  const bridge = createFakeTabBridge();
  bridge.tabs[0].uri = 'metaid://browse';
  const binding = createSessionTabBinding();
  binding.attach(createFakeHost(bridge).host);

  await binding.prepareDraftTab();
  await bridge.controlTabs({ action: 'close-tab', tabId: 2 });
  await binding.bindNewSession('session-a');
  await binding.revealSessionTab('session-a');

  assert.equal(bridge.tabs.length, 2);
  assert.equal(bridge.activeTabId, 3);
});

test('bindNewSession without a pending draft reuses a blank active tab', async () => {
  const bridge = createFakeTabBridge();
  const binding = createSessionTabBinding();
  binding.attach(createFakeHost(bridge).host);

  await binding.bindNewSession('session-a');
  await binding.revealSessionTab('session-a');

  assert.equal(bridge.tabs.length, 1);
  assert.equal(bridge.activeTabId, 1);
});

test('bindNewSession without a pending draft opens a tab when the active one has content', async () => {
  const bridge = createFakeTabBridge();
  bridge.tabs[0].uri = 'metaapp://xyz';
  const binding = createSessionTabBinding();
  binding.attach(createFakeHost(bridge).host);

  await binding.bindNewSession('session-a');
  await binding.revealSessionTab('session-a');

  assert.equal(bridge.tabs.length, 2);
  assert.equal(bridge.tabs[1].uri, null);
});

test('revealSessionTab re-finds an unowned tab by the durable URI after a renderer reset', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const binding = createSessionTabBinding();
  binding.attach(fakeHost.host);
  fakeHost.sessions.set('session-a', sessionOf('session-a', 'metaapp://report'));
  fakeHost.setOpen('session-a');
  await bridge.controlTabs({ action: 'open-tab', uri: 'metaapp://report' });
  bridge.commands.length = 0;

  await binding.revealSessionTab('session-a');

  assert.equal(bridge.activeTabId, 2);
  assert.ok(!bridge.commands.some((command) => command.action === 'open-tab'));
});

test('revealSessionTab opens the last URI when no live tab shows it', async () => {
  const bridge = createFakeTabBridge();
  bridge.tabs[0].uri = 'metaid://browse';
  const fakeHost = createFakeHost(bridge);
  const binding = createSessionTabBinding();
  binding.attach(fakeHost.host);
  fakeHost.sessions.set('session-a', sessionOf('session-a', 'metaapp://report'));
  fakeHost.setOpen('session-a');

  await binding.revealSessionTab('session-a');

  assert.equal(bridge.tabs.length, 2);
  assert.equal(bridge.tabs[1].uri, 'metaapp://report');
  assert.equal(bridge.activeTabId, 2);
});

test('revealSessionTab still binds a blank tab for a legacy session without a URI', async () => {
  const bridge = createFakeTabBridge();
  bridge.tabs[0].uri = 'metaid://other-session';
  const fakeHost = createFakeHost(bridge);
  const binding = createSessionTabBinding();
  binding.attach(fakeHost.host);
  fakeHost.sessions.set('session-a', sessionOf('session-a', null));
  fakeHost.setOpen('session-a');

  await binding.revealSessionTab('session-a');

  assert.equal(bridge.tabs.length, 2);
  assert.equal(bridge.tabs[1].uri, null);
  assert.equal(bridge.activeTabId, 2);
});

test('projection reuses each session tab and background updates do not steal activation', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  fakeHost.sessions.set('session-a', sessionOf('session-a'));
  fakeHost.sessions.set('session-b', sessionOf('session-b'));
  const binding = createSessionTabBinding();
  binding.attach(fakeHost.host);

  fakeHost.setOpen('session-a');
  await binding.bindNewSession('session-a');
  const stageA = await binding.controlSessionTab({
    action: 'open-tab',
    sessionId: 'session-a',
    uri: 'preview-metaapp://localhost/reports/stage-a.html',
    activate: false,
  });
  assert.equal(stageA.sessionTab?.id, 1);
  assert.equal(bridge.tabs.length, 1);

  await binding.prepareDraftTab();
  fakeHost.setOpen('session-b');
  await binding.bindNewSession('session-b');
  await binding.controlSessionTab({
    action: 'open-tab',
    sessionId: 'session-b',
    uri: 'preview-metaapp://localhost/reports/stage-b.html',
    activate: false,
  });
  assert.equal(bridge.activeTabId, 2);

  const backgroundA = await binding.controlSessionTab({
    action: 'open-tab',
    sessionId: 'session-a',
    tabId: 1,
    uri: 'preview-metaapp://localhost/reports/report-a.html',
    activate: false,
  });
  assert.equal(backgroundA.sessionTab?.id, 1);
  assert.equal(backgroundA.activeTab?.id, 2);
  assert.equal(bridge.activeTabId, 2);
  assert.equal(bridge.tabs.length, 2);

  await binding.revealSessionTab('session-a');
  assert.equal(bridge.activeTabId, 1);
  assert.equal(bridge.tabs[0].uri, 'preview-metaapp://localhost/reports/report-a.html');
  await binding.revealSessionTab('session-b');
  assert.equal(bridge.activeTabId, 2);
  assert.equal(bridge.tabs[1].uri, 'preview-metaapp://localhost/reports/stage-b.html');
});

test('a closed session tab is recreated with its last projection URI', async () => {
  const bridge = createFakeTabBridge();
  const binding = createSessionTabBinding();
  binding.attach(createFakeHost(bridge).host);
  await binding.bindNewSession('session-a');
  await binding.controlSessionTab({
    action: 'open-tab',
    sessionId: 'session-a',
    uri: 'preview-metaapp://localhost/reports/final-a.html',
    activate: true,
  });
  await bridge.controlTabs({ action: 'close-tab', tabId: 1 });

  await binding.revealSessionTab('session-a');

  assert.equal(bridge.tabs.length, 1);
  assert.equal(bridge.tabs[0].uri, 'preview-metaapp://localhost/reports/final-a.html');
  assert.equal(bridge.activeTabId, bridge.tabs[0].id);
});

test('navigation-committed replaces the durable page and a closed tab restores it', async () => {
  const bridge = createFakeTabBridge();
  const binding = createSessionTabBinding();
  binding.attach(createFakeHost(bridge).host);
  await binding.bindNewSession('session-a');
  binding.handleBrowserEvent(navigationCommitted(1, 'metaapp://latest', 'Latest'));
  await bridge.controlTabs({ action: 'close-tab', tabId: 1 });

  await binding.revealSessionTab('session-a');

  assert.equal(bridge.tabs[0].uri, 'metaapp://latest');
  assert.equal(bridge.activeTabId, bridge.tabs[0].id);
});

test('two sessions can own different tabs with the same URI', async () => {
  const bridge = createFakeTabBridge();
  const binding = createSessionTabBinding();
  binding.attach(createFakeHost(bridge).host);
  await binding.bindNewSession('session-a');
  await binding.controlSessionTab({ action: 'open-tab', sessionId: 'session-a', uri: 'metaapp://shared', activate: true });
  await binding.prepareDraftTab();
  await binding.bindNewSession('session-b');
  await binding.controlSessionTab({ action: 'open-tab', sessionId: 'session-b', uri: 'metaapp://shared', activate: true });
  await bridge.controlTabs({ action: 'close-tab', tabId: 2 });
  assert.equal(bridge.activeTabId, 1);

  await binding.revealSessionTab('session-b');

  assert.equal(bridge.tabs.length, 2);
  assert.notEqual(bridge.activeTabId, 1);
  assert.equal(bridge.tabs[0].uri, 'metaapp://shared');
  assert.equal(bridge.tabs[1].uri, 'metaapp://shared');
  assert.ok(bridge.commands.some((command) => command.action === 'open-tab' && command.dedupe === false));
});

test('get-tabs returns the session tab rather than mistaking the active tab for it', async () => {
  const bridge = createFakeTabBridge();
  const binding = createSessionTabBinding();
  binding.attach(createFakeHost(bridge).host);
  await binding.bindNewSession('session-a');
  await binding.prepareDraftTab();
  await binding.bindNewSession('session-b');
  assert.equal(bridge.activeTabId, 2);

  const result = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-a' });

  assert.equal(result.activeTab?.id, 2);
  assert.equal(result.sessionTab?.id, 1);
});

test('background projection cannot consume a pending new-conversation draft tab', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  fakeHost.sessions.set('session-a', sessionOf('session-a'));
  fakeHost.sessions.set('session-b', sessionOf('session-b'));
  const binding = createSessionTabBinding();
  binding.attach(fakeHost.host);
  fakeHost.setOpen('session-a');
  await binding.bindNewSession('session-a');
  await binding.controlSessionTab({
    action: 'open-tab',
    sessionId: 'session-a',
    uri: 'preview-metaapp://localhost/reports/stage-a.html',
    activate: true,
  });
  await bridge.controlTabs({ action: 'close-tab', tabId: 1 });
  fakeHost.setOpen(null);
  const draftTabId = await binding.prepareDraftTab();

  const projected = await binding.controlSessionTab({
    action: 'open-tab',
    sessionId: 'session-a',
    uri: 'preview-metaapp://localhost/reports/report-a.html',
    activate: false,
  });

  assert.notEqual(projected.sessionTab?.id, draftTabId);
  assert.equal(bridge.activeTabId, draftTabId);
  assert.equal(bridge.tabs.find((tab) => tab.id === draftTabId)?.uri, null);
  fakeHost.setOpen('session-b');
  await binding.bindNewSession('session-b');
  const draft = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-b' });
  assert.equal(draft.sessionTab?.id, draftTabId);
});

test('a user-opened active MetaApp becomes the open session tab after navigation commits', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  fakeHost.sessions.set('session-a', sessionOf('session-a'));
  fakeHost.setOpen('session-a');
  const binding = createSessionTabBinding();
  binding.attach(fakeHost.host);
  await bridge.controlTabs({ action: 'open-tab', uri: 'metaapp://from-chat' });
  binding.handleBrowserEvent(navigationCommitted(2, 'metaapp://from-chat', 'From chat'));
  await new Promise((resolve) => setTimeout(resolve, 10));

  const result = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-a' });
  assert.equal(result.sessionTab?.id, 2);
  await bridge.controlTabs({ action: 'close-tab', tabId: 2 });
  await binding.revealSessionTab('session-a');
  assert.equal(bridge.tabs.find((tab) => tab.id === bridge.activeTabId)?.uri, 'metaapp://from-chat');
});

test('restoreLastSession navigates the sole blank boot tab instead of stacking', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  fakeHost.sessions.set('session-a', sessionOf('session-a', 'metaapp://report'));
  const binding = createSessionTabBinding();
  binding.attach(fakeHost.host);
  const storage = installLocalStorage();
  try {
    binding.rememberOpenSession('session-a');
    await binding.restoreLastSession(1);
  } finally {
    storage.restore();
  }

  assert.deepEqual(fakeHost.loadedSessionIds, ['session-a']);
  const navigate = bridge.commands.find((command) => command.action === 'navigate-tab');
  assert.ok(navigate);
  assert.equal(navigate.uri, 'metaapp://report');
  assert.equal(navigate.tabId, 1);
  assert.equal(bridge.tabs.length, 1);
  assert.equal(bridge.tabs[0].uri, 'metaapp://report');
});

test('restart restores the last committed page persisted independently of browserUri', async () => {
  const storage = installLocalStorage();
  try {
    const firstBridge = createFakeTabBridge();
    const firstHost = createFakeHost(firstBridge);
    firstHost.sessions.set('session-a', sessionOf('session-a', 'metaapp://stale'));
    firstHost.setOpen('session-a');
    const firstBinding = createSessionTabBinding();
    firstBinding.attach(firstHost.host);
    await firstBinding.bindNewSession('session-a');
    firstBinding.handleBrowserEvent(navigationCommitted(1, 'preview-metaapp://localhost/reports/final.html', 'Final'));
    firstBinding.rememberOpenSession('session-a');

    const restartedBridge = createFakeTabBridge();
    const restartedHost = createFakeHost(restartedBridge);
    restartedHost.sessions.set('session-a', sessionOf('session-a', 'metaapp://stale'));
    const restartedBinding = createSessionTabBinding();
    restartedBinding.attach(restartedHost.host);
    await restartedBinding.restoreLastSession(1);

    assert.equal(restartedBridge.tabs.length, 1);
    assert.equal(restartedBridge.tabs[0].uri, 'preview-metaapp://localhost/reports/final.html');
    assert.equal(restartedBridge.activeTabId, 1);
  } finally {
    storage.restore();
  }
});

test('restoreLastSession falls back to the freshest browser session on a stale pointer', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  fakeHost.sessions.set('session-old', sessionOf('session-old', 'metaapp://gone'));
  fakeHost.sessions.set('session-new', sessionOf('session-new', 'metaapp://latest'));
  fakeHost.summaries.push(summaryOf('session-old', 100), summaryOf('session-new', 200));
  const binding = createSessionTabBinding();
  binding.attach(fakeHost.host);
  const storage = installLocalStorage();
  try {
    binding.rememberOpenSession('session-archived');
    await binding.restoreLastSession(1);
  } finally {
    storage.restore();
  }

  assert.deepEqual(fakeHost.loadedSessionIds, ['session-new']);
  const navigate = bridge.commands.find((command) => command.action === 'navigate-tab');
  assert.equal(navigate?.uri, 'metaapp://latest');
});

test('restoreLastSession does nothing when no browser session exists', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const binding = createSessionTabBinding();
  binding.attach(fakeHost.host);
  const storage = installLocalStorage();
  try {
    await binding.restoreLastSession(1);
  } finally {
    storage.restore();
  }

  assert.deepEqual(fakeHost.loadedSessionIds, []);
  assert.equal(bridge.commands.length, 0);
});

test('a valid last-open pointer wins over newer activity for the same Twin', async (t) => {
  const storage = installLocalStorage();
  t.after(storage.restore);
  const fake = createFakeHost(createFakeTabBridge());
  const binding = createSessionTabBinding();
  binding.attach(fake.host);
  fake.sessions.set('saved', sessionOf('saved'));
  fake.sessions.set('latest', sessionOf('latest'));
  fake.summaries.push(summaryOf('saved', 1), summaryOf('latest', 2));
  binding.rememberOpenSession('saved');
  await binding.restoreLastSession(1);
  assert.deepEqual(fake.loadedSessionIds, ['saved']);
});

test('Studio excludes archived, unrelated and unattended chats from both pointer and fallback', async (t) => {
  const storage = installLocalStorage();
  t.after(storage.restore);
  const excluded = [
    { metabotId: 2 }, { metabotId: null }, { archivedAt: 500 }, { hiddenFromSessionList: true },
    { assistantMode: false }, { autoOrigin: 'schedule' }, { sessionType: 'standard' }, { imChannel: 'im:qq:direct' },
  ] as const;
  for (const fields of excluded) {
    const fake = createFakeHost(createFakeTabBridge());
    const binding = createSessionTabBinding();
    binding.attach(fake.host);
    // Old ids can still be read by id, even when no longer visible.
    fake.sessions.set('excluded', sessionOf('excluded', 'metaapp://other'));
    fake.sessions.set('latest', sessionOf('latest'));
    fake.summaries.push(
      { ...summaryOf('excluded', 999), ...fields },
      summaryOf('latest', 100),
      summaryOf('older', 5),
    );
    binding.rememberOpenSession('excluded');
    await binding.restoreLastSession(1);
    assert.deepEqual(fake.loadedSessionIds, ['latest'], JSON.stringify(fields));
  }
});

test('Studio never adopts a worker when there is no confirmed Twin', async () => {
  const fake = createFakeHost(createFakeTabBridge());
  const binding = createSessionTabBinding();
  fake.sessions.set('worker', sessionOf('worker'));
  binding.attach(fake.host);
  await binding.restoreLastSession(null);
  assert.deepEqual(fake.loadedSessionIds, []);
});

test('Studio revalidates a loaded chat before it can become the current one', async (t) => {
  const storage = installLocalStorage();
  t.after(storage.restore);
  const fake = createFakeHost(createFakeTabBridge());
  const binding = createSessionTabBinding();
  binding.attach(fake.host);
  fake.sessions.set('stale', { ...sessionOf('stale'), metabotId: 2 });
  fake.sessions.set('owner', sessionOf('owner'));
  fake.summaries.push(summaryOf('owner', 7), summaryOf('stale', 5));
  binding.rememberOpenSession('stale');
  await binding.restoreLastSession(1);
  assert.deepEqual(fake.loadedSessionIds, ['stale', 'owner']);
  assert.equal(fake.host.getOpenSession()?.id, 'owner');
});

test('a live Studio send wins over launch restore before, during and after listing', async (t) => {
  const storage = installLocalStorage();
  t.after(storage.restore);
  for (const when of ['before', 'listing', 'loading']) {
    const bridge = createFakeTabBridge();
    const fake = createFakeHost(bridge);
    const binding = createSessionTabBinding();
    fake.sessions.set('saved', sessionOf('saved', 'metaapp://report'));
    fake.sessions.set('live', { ...sessionOf('live'), status: 'running' });
    if (when === 'before') fake.setOpen('live');
    binding.attach({
      ...fake.host,
      listBrowserSessions: async twinId => {
        assert.equal(twinId, 1);
        if (when === 'listing') fake.setOpen('live');
        return [summaryOf('saved', 1)];
      },
      openSession: async (id, canApply) => {
        if (when === 'loading') fake.setOpen('live');
        return fake.host.openSession(id, canApply);
      },
    });
    binding.rememberOpenSession('saved');
    await binding.restoreLastSession(1);
    assert.deepEqual(fake.loadedSessionIds, when === 'loading' ? ['saved'] : []);
    assert.equal(fake.host.getOpenSession()?.id, 'live');
    assert.equal(bridge.commands.length, 0, 'the saved report must not cover the active tab');
  }
});

test('restoreLastSession runs exactly once per binding instance', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  fakeHost.sessions.set('session-a', sessionOf('session-a', 'metaapp://report'));
  const binding = createSessionTabBinding();
  binding.attach(fakeHost.host);
  const storage = installLocalStorage();
  try {
    binding.rememberOpenSession('session-a');
    await binding.restoreLastSession(1);
    await binding.restoreLastSession(1);
  } finally {
    storage.restore();
  }

  assert.deepEqual(fakeHost.loadedSessionIds, ['session-a']);
});

test('session pointer updates preserve durable pages and null only clears the pointer', async () => {
  const storage = installLocalStorage();
  try {
    const bridge = createFakeTabBridge();
    const binding = createSessionTabBinding();
    binding.attach(createFakeHost(bridge).host);
    binding.rememberOpenSession('session-a');
    await binding.bindNewSession('session-a');
    binding.handleBrowserEvent(navigationCommitted(1, 'metaapp://latest', 'Latest'));
    let state = JSON.parse(storage.store.get('idbots.botBrowser.viewState') ?? '{}');
    assert.equal(state.sessionId, 'session-a');
    assert.deepEqual(state.sessionPages['session-a'], { uri: 'metaapp://latest', title: 'Latest' });

    binding.rememberOpenSession(null);
    state = JSON.parse(storage.store.get('idbots.botBrowser.viewState') ?? '{}');
    assert.equal(state.sessionId, null);
    assert.deepEqual(state.sessionPages['session-a'], { uri: 'metaapp://latest', title: 'Latest' });
  } finally {
    storage.restore();
  }
});

function readSource(path: string): string {
  const url = new URL(path, import.meta.url);
  return existsSync(url) ? readFileSync(url, 'utf8') : '';
}

test('static wiring: selection, projection, launch, and browser events share the binding', () => {
  const shellSource = readSource('../src/renderer/features/botBrowser/useBotBrowserShell.ts');
  assert.match(shellSource, /const controlTabsSilent = useCallback/);
  assert.match(shellSource, /controlTabsSilent,/);

  const appSource = readSource('../src/renderer/App.tsx');
  assert.match(appSource, /sessionTabBinding\.attach\(/);
  assert.match(appSource, /botBrowserShell\.controlTabsSilent\(command\)/);
  assert.match(appSource, /command\.background === true/);
  assert.match(appSource, /sessionTabBinding\.restoreLastSession\(launchTwinIdRef\.current\)/);
  assert.match(appSource, /if \(showWelcomeFlow\) return;\s*void sessionTabBinding\.restoreLastSession/);
  assert.match(appSource, /launchTwinIdRef\.current = bots\.find\(\(bot\) => bot\.metabot_type === 'twin'\)/);
  assert.match(appSource, /sessionTabBinding\.revealSessionTab\(sessionId\)/);
  assert.match(appSource, /sessionTabBinding\.controlSessionTab\(/);
  assert.match(appSource, /onBrowserEvent=\{sessionTabBinding\.handleBrowserEvent\}/);

  const panelSource = readSource('../src/renderer/features/botBrowser/BotBrowserCoworkPanel.tsx');
  assert.match(panelSource, /sessionTabBinding\.revealSessionTab\(currentSession\.id,/);
  assert.doesNotMatch(panelSource, /handleSelectHistory|handleRenameHistory|handleDeleteHistory|handleToggleHistoryPin/);

  const historySource = readSource('../src/renderer/features/botBrowser/CoworkHistoryPanel.tsx');
  assert.match(historySource, /getStudioChatHistory\(args\)/);
  assert.doesNotMatch(historySource, /sessionTabBinding|browserCoworkService/);

  const sidebarSource = readSource('../src/renderer/components/Sidebar.tsx');
  // Clearing the visible conversation must not replace the Twin or reset its tab.
  if (sidebarSource.includes('data-slot="studio-sweep"')) {
    assert.doesNotMatch(sidebarSource, /sessionTabBinding\.prepareDraftTab\(\)/);
    assert.doesNotMatch(sidebarSource, /prepareDraftIdentity|clearCurrentScreen|studio-title-preview/);
    assert.match(sidebarSource, /studioClearScreenRef\.current\?\.\(\)/);
    assert.match(sidebarSource, /sweepRef=\{studioClearScreenRef\}/);
  } else {
    assert.match(sidebarSource, /data-slot="cowork-new-session"/);
    assert.match(sidebarSource, /sessionTabBinding\.prepareDraftTab\(\)/);
  }

  const serviceSource = readSource('../src/renderer/services/browserCowork.ts');
  assert.match(serviceSource, /sessionTabBinding\.rememberOpenSession\(/);
  assert.match(serviceSource, /sessionTabBinding\.bindNewSession\(result\.session\.id\)/);

  const projectionSource = readSource('../src/main/services/botBrowserProjectionService.ts');
  assert.match(projectionSource, /sessionId: input\.sessionId/);
});

test('Studio shortcuts reveal the existing Twin input and history without resetting the chat', () => {
  const app = readSource('../src/renderer/App.tsx');
  const sidebar = readSource('../src/renderer/components/Sidebar.tsx');
  assert.match(app, /taskComposerRequested=\{taskComposerRequested\}/);
  assert.match(app, /'cowork:focus-input', \{ detail: \{ targetScope: 'botBrowser' \} \}/);
  assert.match(sidebar, /if \(taskComposerRequested\) setPanelHistoryOpen\(false\)/);
  const shortcuts = app.slice(app.indexOf('if (matchesShortcut(event, activeShortcuts.newChat)'),
    app.indexOf('if (matchesShortcut(event, activeShortcuts.settings)'));
  assert.match(shortcuts, /if \(isHomeSurfaceMode\) \{\s*handleBlankNewChat\(\);\s*\} else \{/);
  assert.match(shortcuts, /revealMiddleColumn\(\);\s*setTaskComposerRequested\(true\)/);
  assert.match(shortcuts, /if \(!isHomeSurfaceMode\) revealMiddleColumn\(\);\s*window\.dispatchEvent\(new CustomEvent\('cowork:shortcut:search'/);
  assert.doesNotMatch(shortcuts, /openTaskStudio|setActivityQuote|setPreviewName|clearSession|setDraftPrompt/);
});

// ---------------------------------------------------------------------------
// Fixed stage/showcase roles (owner ruling 2026-11-12)
// ---------------------------------------------------------------------------

const STAGE_ENTRY_URI = 'preview-metaapp://localhost/app-data/live-stage/studio-live-stage-official-0123456789ab/stage.html';
const LEGACY_STAGE_URI = 'preview-metaapp://localhost/app-data/reports/live-stage-turn-1.html';

function installStageEntry(uri = STAGE_ENTRY_URI, initial?: Record<string, string>) {
  const storage = installLocalStorage(initial);
  const win = (globalThis as { window?: { electron?: unknown } }).window;
  if (win) {
    win.electron = {
      studioLiveStage: { getStageEntry: async () => ({ uri }) },
    };
  }
  return storage;
}

// Independent Studio surface. Use the same ABC test double as the legacy
// shell so a regression that creates an actual stage tab is observable.
function hostedBinding(t: { after(fn: () => void): void }) {
  const storage = installStageEntry();
  t.after(() => storage.restore());
  const bridge = createFakeTabBridge();
  const fake = createFakeHost(bridge);
  const stage = createStudioStageHost(async () =>
    'http://127.0.0.1:1234/browser-cache/metaapp-preview/local-preview-' + Date.now() + '/stage.html');
  const binding = createSessionTabBinding();
  fake.sessions.set('here', { ...sessionOf('here'), metabotId: 42 });
  fake.sessions.set('there', { ...sessionOf('there'), metabotId: 27 });
  const host = { ...fake.host, stage, getSessionBotId: (id: string) => fake.sessions.get(id)?.metabotId ?? null };
  binding.attach(host);
  return { binding, stage, bridge, fake, host };
}

test('Studio draft, real session and patch lookup never open, navigate or list browser tabs', async t => {
  const { binding, bridge, fake, stage } = hostedBinding(t);
  await assert.rejects(binding.controlSessionTab({
    action: 'open-tab', role: 'showcase', sessionId: 'here', uri: STAGE_ENTRY_URI,
  }), /Studio owns Live Stage/);
  const draft = await binding.prepareDraftTab(42);
  fake.setOpen('here');
  await binding.bindNewSession('here');
  const result = await binding.controlSessionTab({ action: 'get-tabs', role: 'stage', sessionId: 'here' });
  assert.equal(result.sessionTab?.id, draft);
  assert.equal(stage.getSnapshot().sessionId, 'here');
  assert.deepEqual(bridge.commands, []);
  assert.deepEqual(result.tabs, []);
  assert.equal(bridge.tabs[0].uri, null);
});

test('the first Studio reply keeps the live Genesis frame until main projects the regular stage', async t => {
  const { binding, fake, stage, bridge } = hostedBinding(t);
  fake.setOpen('here');
  const command = { action: 'open-tab', sessionId: 'here', role: 'stage', background: true } as const;
  const welcome = 'preview-metaapp://localhost/reports/genesis-here.html';
  const { openedTabId: id } = await binding.controlSessionTab({ ...command, uri: welcome, activate: true });
  assert.ok(id);
  stage.ready(id);
  const lookup = { action: 'get-tab-info', role: 'stage', tabId: id, background: true } as const;

  await binding.revealSessionTab('here', { preserveActiveInteractiveTab: false });
  assert.equal(stage.getSnapshot().selectedId, id);
  assert.equal((await stage.frameInfo(lookup)).info?.uri, welcome);
  stage.showBrowser();
  await binding.revealSessionTab('here', { preserveActiveInteractiveTab: true });
  assert.equal(stage.getSnapshot().mode, 'browser');
  assert.equal(stage.getSnapshot().selectedId, id);

  const live = await binding.controlSessionTab({ ...command, uri: STAGE_ENTRY_URI, activate: false });
  assert.equal(live.sessionTab?.uri, STAGE_ENTRY_URI);
  assert.notEqual(live.openedTabId, id);
  assert.equal((await stage.frameInfo(lookup)).info, null);
  assert.equal(stage.getSnapshot().mode, 'browser');
  await binding.revealSessionTab('here');
  assert.equal(stage.getSnapshot().mode, 'stage');
  assert.equal(stage.getSnapshot().selectedId, live.openedTabId);
  assert.deepEqual(bridge.commands, []);
});

test('a different Studio conversation on the same Twin does not inherit Genesis', async t => {
  const { binding, fake, stage } = hostedBinding(t);
  fake.setOpen('here');
  await binding.controlSessionTab({
    action: 'open-tab', sessionId: 'here', role: 'stage', background: true, activate: true,
    uri: 'preview-metaapp://localhost/reports/genesis-here.html',
  });
  fake.sessions.set('next', { ...sessionOf('next'), metabotId: 42 });
  fake.setOpen('next');
  await binding.revealSessionTab('next');
  const { sessionId, selectedId, frames } = stage.getSnapshot();
  assert.equal(sessionId, 'next');
  assert.equal(frames.find(frame => frame.id === selectedId)?.uri, STAGE_ENTRY_URI);
});

test('a remounted Studio recovers the selected Twin once without opening its saved report', async t => {
  const { binding, fake, stage, bridge } = hostedBinding(t);
  const delivered: string[] = [];
  const win = globalThis.window as unknown as { electron: { studioLiveStage: Record<string, unknown> } };
  win.electron.studioLiveStage.showSession = async (id: string) => { delivered.push(id); };
  fake.setOpen('here');
  fake.sessions.get('here')!.browserUri = 'preview-metaapp://localhost/reports/previous.html';
  await binding.recoverStudioStage('there');
  assert.equal(stage.getSnapshot().selectedId, null);
  await Promise.all([binding.recoverStudioStage('here'), binding.recoverStudioStage('here')]);
  assert.deepEqual(delivered, ['here']);
  assert.equal(stage.getSnapshot().frames.length, 1);
  assert.equal(stage.getSnapshot().sessionId, 'here');
  assert.deepEqual(bridge.commands, []);
});

test('a hand-opened page stays independent when the Twin delivers the next report', async t => {
  const { binding, stage, fake, bridge } = hostedBinding(t);
  fake.setOpen('here');
  await binding.revealSessionTab('here');
  stage.showBrowser();
  const uri = 'preview-metaapp://localhost/working/checklist.html';
  const manual = await bridge.controlTabs({ action: 'open-tab', uri });
  binding.handleBrowserEvent(navigationCommitted(manual.openedTabId!, uri));
  await flushAdoption();
  const before = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'here', role: 'showcase' });
  assert.equal(before.sessionTab, null, 'independent pages must not become projection targets');
  const delivery = await binding.controlSessionTab({
    action: 'open-tab', sessionId: 'here', role: 'showcase',
    uri: 'preview-metaapp://localhost/reports/finished.html', activate: true,
  });
  assert.notEqual(delivery.sessionTab?.id, manual.openedTabId);
  assert.equal(bridge.tabs.find(tab => tab.id === manual.openedTabId)?.uri, uri);
  assert.equal(delivery.activeTab?.id, delivery.sessionTab?.id);
});

test('reading tabs cannot claim a manually reopened legacy URI for the next Twin report', async t => {
  const { binding, fake, bridge } = hostedBinding(t);
  const old = 'preview-metaapp://localhost/outputs/Studio-Live-Stage.html';
  const report = 'preview-metaapp://localhost/reports/LS73.html';
  fake.sessions.get('here')!.browserUri = old;
  fake.setOpen('here');
  await binding.recoverStudioStage('here');
  const manual = await bridge.controlTabs({ action: 'open-tab', uri: old });
  const sheet = await bridge.controlTabs({ action: 'open-tab', uri: 'preview-metaapp://localhost/work/LS73-brief.html' });
  binding.handleBrowserEvent(navigationCommitted(manual.openedTabId!, old));
  // The panel reveals the current conversation on submit, even when the
  // owner did not re-open it. This must not restore the old projection.
  await binding.revealSessionTab('here', { preserveActiveInteractiveTab: true });
  const read = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'here', background: true });
  assert.equal(read.activeTab?.id, sheet.openedTabId);
  assert.equal(read.sessionTab, null, 'a URI remembered by an older renderer is not a live binding');
  const sent = await binding.controlSessionTab({
    action: 'open-tab', sessionId: 'here', role: 'showcase', tabId: manual.openedTabId, uri: report, activate: true,
  });
  assert.notEqual(sent.sessionTab?.id, manual.openedTabId);
  assert.notEqual(sent.sessionTab?.id, sheet.openedTabId);
  assert.equal(bridge.tabs.find(tab => tab.id === manual.openedTabId)?.uri, old);
  assert.equal(sent.sessionTab?.uri, report);
});

test('leaving a report by hand releases that tab without splitting ordinary projector updates', async t => {
  const { binding, fake, bridge } = hostedBinding(t);
  fake.setOpen('here');
  const show = (name: string) => binding.controlSessionTab({
    action: 'open-tab', sessionId: 'here', role: 'showcase',
    uri: 'preview-metaapp://localhost/reports/' + name + '.html', activate: true,
  });
  const first = await show('one');
  const id = first.sessionTab!.id;
  const second = await show('two');
  assert.equal(second.sessionTab?.id, id);
  binding.handleBrowserEvent(navigationCommitted(id, second.sessionTab!.uri!));
  assert.equal((await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'here' })).sessionTab?.id, id);
  const manual = 'preview-metaapp://localhost/working/notes.html';
  await bridge.controlTabs({ action: 'navigate-tab', tabId: id, uri: manual, activate: true });
  binding.handleBrowserEvent(navigationCommitted(id, manual));
  const next = await show('three');
  assert.notEqual(next.sessionTab?.id, id);
  assert.equal(bridge.tabs.find(tab => tab.id === id)?.uri, manual);
});

test('a projected report can be activated inside Browser without opening the workspace until requested', async t => {
  const { binding, stage, bridge, fake } = hostedBinding(t);
  fake.setOpen('here');
  await binding.revealSessionTab('here');
  const report = {
    action: 'open-tab', role: 'showcase', sessionId: 'here',
    uri: 'preview-metaapp://localhost/reports/final.html', activate: true,
  } as const;
  const projection = await binding.controlSessionTab({ ...report, background: true });
  assert.ok(projection.sessionTab);
  assert.equal(projection.activeTab?.id, projection.sessionTab.id, 'preserve the main projector receipt');
  assert.equal(stage.getSnapshot().mode, 'stage');
  assert.equal(stage.getSnapshot().browserOpen, false);
  const foreground = await binding.controlSessionTab(report);
  assert.equal(foreground.sessionTab?.id, projection.sessionTab.id);
  assert.equal(stage.getSnapshot().browserOpen, true);
  stage.closeBrowser();
  await binding.controlSessionTab({ action: 'switch-tab', sessionId: 'here', role: 'showcase', background: true });
  await binding.controlSessionTab({ ...report, background: true });
  assert.equal(stage.getSnapshot().mode, 'stage');
  assert.equal(stage.getSnapshot().browserOpen, false);
  assert.equal(bridge.tabs.filter(tab => tab.uri).length, 1, 'collapsing the workspace does not close or duplicate pages');
  await binding.controlSessionTab({ action: 'switch-tab', sessionId: 'here', role: 'showcase' });
  assert.equal(stage.getSnapshot().mode, 'browser');
  assert.equal(stage.getSnapshot().browserOpen, true);
});

test('closing the only report leaves the same stage mounted and late activity never steals Browser', async t => {
  const { binding, stage, bridge, fake } = hostedBinding(t);
  fake.setOpen('here');
  await binding.revealSessionTab('here');
  const previous = stage.getSnapshot().selectedId;
  const report = 'preview-metaapp://localhost/reports/current.html';
  const command = { action: 'open-tab', role: 'showcase', sessionId: 'here', uri: report, activate: true } as const;
  const first = await binding.controlSessionTab(command);
  const again = await binding.controlSessionTab(command);
  assert.equal(again.sessionTab?.id, first.sessionTab?.id);
  assert.equal(stage.getSnapshot().mode, 'browser');
  await binding.revealSessionTab('here', { preserveActiveInteractiveTab: true });
  await binding.controlSessionTab({ action: 'switch-tab', role: 'stage', sessionId: 'here', background: true });
  assert.equal(stage.getSnapshot().mode, 'browser');
  assert.equal(bridge.tabs.filter(tab => tab.uri).length, 1);
  assert.equal(bridge.tabs.find(tab => tab.uri)?.uri, report);
  bridge.tabs.splice(0);
  binding.handleBrowserEvent({ type: 'agent-browser:event', version: 1, event: 'tab-closed',
    payload: { tabId: first.sessionTab?.id } });
  stage.showStage();
  assert.equal(stage.getSnapshot().selectedId, previous);
  assert.equal((await binding.controlSessionTab({ action: 'get-tabs', role: 'stage', sessionId: 'here' })).activeTab?.id, previous);
});

test('restoring a saved report opens it behind the foreground Studio even if it was last active', async t => {
  const { binding, stage, bridge, fake } = hostedBinding(t);
  fake.sessions.get('here')!.browserUri = 'preview-metaapp://localhost/reports/saved.html';
  fake.setOpen('here');
  await binding.revealSessionTab('here');
  assert.equal(stage.getSnapshot().mode, 'stage');
  assert.ok(bridge.tabs.some(tab => tab.uri?.endsWith('saved.html')));
  assert.ok(!bridge.tabs.some(tab => tab.uri === STAGE_ENTRY_URI));
});

test('a slow or unavailable browser cannot block Studio redelivery or a different Bot selection', async t => {
  const { binding, stage, fake, host } = hostedBinding(t);
  const shown: string[] = [];
  const win = globalThis.window as unknown as { electron: { studioLiveStage: Record<string, unknown> } };
  win.electron.studioLiveStage.showSession = async (id: string) => { shown.push(id); };
  binding.attach({ ...host, controlTabs: async () => { throw new Error('Browser offline'); } });
  fake.sessions.get('here')!.browserUri = 'preview-metaapp://localhost/reports/saved.html';
  fake.setOpen('here');
  await binding.revealSessionTab('here');
  const initial = stage.getSnapshot().selectedId;
  assert.ok(initial);
  fake.setOpen('there');
  await binding.revealSessionTab('there');
  assert.deepEqual(shown, ['here', 'there']);
  assert.notEqual(stage.getSnapshot().selectedId, initial);
  const foreign = await binding.controlSessionTab({ action: 'switch-tab', role: 'stage', sessionId: 'here' });
  assert.equal(foreign.sessionTab, null);
  assert.equal(stage.getSnapshot().sessionId, 'there');
});

const flushAdoption = () => new Promise((resolve) => setTimeout(resolve, 10));

test('stage and showcase roles bind separate tabs and only the showcase page persists', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const storage = installStageEntry();
  try {
    const binding = createSessionTabBinding();
    binding.attach(fakeHost.host);
    fakeHost.sessions.set('session-a', sessionOf('session-a'));
    fakeHost.sessions.set('session-b', { ...sessionOf('session-b'), metabotId: 2 });
    fakeHost.setOpen('session-a');

    const stageOpen = await binding.controlSessionTab({
      action: 'open-tab', sessionId: 'session-a', role: 'stage', uri: STAGE_ENTRY_URI, activate: true,
    });
    assert.equal(stageOpen.sessionTab?.uri, STAGE_ENTRY_URI);
    const stageTabId = stageOpen.sessionTab!.id;

    const showcaseOpen = await binding.controlSessionTab({
      action: 'open-tab', sessionId: 'session-a', role: 'showcase', uri: 'metaapp://report', activate: true,
    });
    const showcaseTabId = showcaseOpen.sessionTab!.id;
    assert.notEqual(showcaseTabId, stageTabId, 'the two roles never share a tab');

    const stageTabs = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-a', role: 'stage' });
    assert.equal(stageTabs.sessionTab?.id, stageTabId);
    const showcaseTabs = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-a', role: 'showcase' });
    assert.equal(showcaseTabs.sessionTab?.id, showcaseTabId);
    // A role-less get-tabs keeps meaning the showcase tab.
    const plainTabs = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-a' });
    assert.equal(plainTabs.sessionTab?.id, showcaseTabId);

    // The shared entry URI never dedupes different Bots onto one stage tab.
    fakeHost.setOpen('session-b');
    const stageOpenB = await binding.controlSessionTab({
      action: 'open-tab', sessionId: 'session-b', role: 'stage', uri: STAGE_ENTRY_URI, activate: true,
    });
    assert.notEqual(stageOpenB.sessionTab?.id, stageTabId, 'session-b gets its own stage tab');
    assert.equal(stageOpenB.sessionTab?.uri, STAGE_ENTRY_URI);
    const stageOpenCommand = bridge.commands.find((command) => command.action === 'open-tab' && command.uri === STAGE_ENTRY_URI);
    assert.equal(stageOpenCommand?.dedupe, false, 'the stage open always bypasses URI dedupe');

    const persisted = JSON.parse(storage.store.get('idbots.botBrowser.viewState') ?? '{}') as {
      sessionPages?: Record<string, { uri: string }>;
    };
    assert.equal(persisted.sessionPages?.['session-a']?.uri, 'metaapp://report', 'only the showcase page persists');
    assert.equal(persisted.sessionPages?.['session-b'], undefined, 'the stage role never persists a page');
  } finally {
    storage.restore();
  }
});

test('a committed active tab never moves an existing session binding', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const storage = installStageEntry();
  try {
    const binding = createSessionTabBinding();
    binding.attach(fakeHost.host);
    fakeHost.sessions.set('session-a', sessionOf('session-a'));
    fakeHost.sessions.set('session-b', sessionOf('session-b'));
    fakeHost.setOpen('session-a');

    await binding.controlSessionTab({
      action: 'open-tab', sessionId: 'session-a', role: 'showcase', uri: 'metaapp://report', activate: true,
    });
    const boundShowcaseId = bridge.activeTabId;

    // A brand-new unowned tab becomes active and commits a navigation: the
    // session already owns a showcase tab, so nothing may be adopted.
    await bridge.controlTabs({ action: 'open-tab', uri: 'metaapp://other' });
    const strayTabId = bridge.activeTabId;
    assert.notEqual(strayTabId, boundShowcaseId);
    binding.handleBrowserEvent(navigationCommitted(strayTabId, 'metaapp://other', 'Other'));
    await flushAdoption();

    const tabsA = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-a' });
    assert.equal(tabsA.sessionTab?.id, boundShowcaseId, 'the showcase binding did not move');

    // A session holding only the stage tab is equally protected.
    fakeHost.setOpen('session-b');
    await binding.controlSessionTab({
      action: 'open-tab', sessionId: 'session-b', role: 'stage', uri: STAGE_ENTRY_URI, activate: true,
    });
    const stageTabId = bridge.activeTabId;
    await bridge.controlTabs({ action: 'open-tab', uri: 'metaapp://other-b' });
    const strayTabIdB = bridge.activeTabId;
    binding.handleBrowserEvent(navigationCommitted(strayTabIdB, 'metaapp://other-b', 'Other B'));
    await flushAdoption();

    const tabsB = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-b' });
    assert.equal(tabsB.sessionTab, null, 'no showcase binding was adopted over the stage role');
    const stageTabsB = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-b', role: 'stage' });
    assert.equal(stageTabsB.sessionTab?.id, stageTabId, 'the stage binding is untouched');
  } finally {
    storage.restore();
  }
});

test('revealSessionTab prefers the stage tab, then opens the stage entry, and asks main to redeliver', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const shown: string[] = [];
  const storage = installStageEntry();
  const win = (globalThis as { window?: { electron?: { studioLiveStage?: Record<string, unknown> } } }).window;
  if (win?.electron?.studioLiveStage) {
    win.electron.studioLiveStage.showSession = async (sessionId: string) => {
      shown.push(sessionId);
      return { success: true };
    };
  }
  try {
    const binding = createSessionTabBinding();
    binding.attach(fakeHost.host);
    fakeHost.sessions.set('session-a', sessionOf('session-a'));
    fakeHost.sessions.set('session-b', sessionOf('session-b'));
    fakeHost.sessions.set('session-c', sessionOf('session-c'));

    // session-a owns both roles: the STAGE tab is revealed first — the
    // showcase stays reachable through its own tab or the report button.
    fakeHost.setOpen('session-a');
    await binding.controlSessionTab({
      action: 'open-tab', sessionId: 'session-a', role: 'stage', uri: STAGE_ENTRY_URI, activate: true,
    });
    await binding.controlSessionTab({
      action: 'open-tab', sessionId: 'session-a', role: 'showcase', uri: 'metaapp://report-a', activate: true,
    });
    const stageA = (await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-a', role: 'stage' })).sessionTab!.id;
    await bridge.controlTabs({ action: 'open-tab', uri: 'metaapp://elsewhere' });
    await binding.revealSessionTab('session-a');
    assert.equal(bridge.activeTabId, stageA, 'the stage tab wins the reveal over showcase');
    assert.deepEqual(shown, ['session-a'], 'main was asked to redeliver the stage state');

    // session-b owns only the stage tab: it is revealed when no showcase exists.
    fakeHost.setOpen('session-b');
    await binding.controlSessionTab({
      action: 'open-tab', sessionId: 'session-b', role: 'stage', uri: STAGE_ENTRY_URI, activate: true,
    });
    const stageB = bridge.activeTabId;
    await bridge.controlTabs({ action: 'open-tab', uri: 'metaapp://elsewhere-2' });
    await binding.revealSessionTab('session-b');
    assert.equal(bridge.activeTabId, stageB, 'the bound stage tab is revealed');
    assert.deepEqual(shown, ['session-a', 'session-b']);

    // session-c owns nothing: reveal opens the stage entry as the stage role.
    fakeHost.setOpen('session-c');
    await binding.revealSessionTab('session-c');
    const stageC = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-c', role: 'stage' });
    assert.equal(stageC.sessionTab?.uri, STAGE_ENTRY_URI, 'the persistent entry opened as the stage tab');
    assert.equal(bridge.activeTabId, stageC.sessionTab!.id);
    const showcaseC = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-c', role: 'showcase' });
    assert.equal(showcaseC.sessionTab, null, 'reveal never invents a showcase tab');
    assert.deepEqual(shown, ['session-a', 'session-b', 'session-c']);
  } finally {
    storage.restore();
  }
});

test('role switch-tab activates the bound tab only for the open session', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const binding = createSessionTabBinding();
  binding.attach(fakeHost.host);
  fakeHost.sessions.set('session-a', sessionOf('session-a'));
  fakeHost.sessions.set('session-b', sessionOf('session-b'));
  fakeHost.setOpen('session-a');

  await binding.controlSessionTab({
    action: 'open-tab', sessionId: 'session-a', role: 'stage', uri: STAGE_ENTRY_URI, activate: true,
  });
  const stageTabId = bridge.activeTabId;
  await bridge.controlTabs({ action: 'open-tab', uri: 'metaapp://elsewhere' });
  assert.notEqual(bridge.activeTabId, stageTabId);

  // A different conversation is on screen: the activation is a no-op and no
  // switch command ever reaches the tab bridge.
  fakeHost.setOpen('session-b');
  const denied = await binding.controlSessionTab({ action: 'switch-tab', sessionId: 'session-a', role: 'stage' });
  assert.equal(denied.sessionTab, null);
  assert.notEqual(bridge.activeTabId, stageTabId, 'the view was not yanked to another session');
  assert.ok(!bridge.commands.some((command) => command.action === 'switch-tab'), 'no switch command reached the bridge');

  // The owning session on screen: the bound stage tab activates.
  fakeHost.setOpen('session-a');
  const activated = await binding.controlSessionTab({ action: 'switch-tab', sessionId: 'session-a', role: 'stage' });
  assert.equal(activated.sessionTab?.id, stageTabId);
  assert.equal(bridge.activeTabId, stageTabId);
});

test('a persisted stage page is never restored as the showcase tab', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const storage = installLocalStorage({
    'idbots.botBrowser.viewState': JSON.stringify({
      sessionId: null,
      sessionPages: {
        'session-a': { uri: LEGACY_STAGE_URI, title: 'Live Stage' },
        'session-b': { uri: STAGE_ENTRY_URI, title: 'Live Stage' },
      },
    }),
  });
  const win = (globalThis as { window?: { electron?: unknown } }).window;
  if (win) {
    win.electron = {
      studioLiveStage: { getStageEntry: async () => ({ uri: STAGE_ENTRY_URI }) },
    };
  }
  try {
    const binding = createSessionTabBinding();
    binding.attach(fakeHost.host);
    fakeHost.sessions.set('session-a', sessionOf('session-a'));
    fakeHost.sessions.set('session-b', sessionOf('session-b'));

    // A legacy per-turn stage file persisted by an old build is ignored: the
    // session opens the persistent entry as its stage tab instead.
    fakeHost.setOpen('session-a');
    await binding.revealSessionTab('session-a');
    const stageA = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-a', role: 'stage' });
    assert.equal(stageA.sessionTab?.uri, STAGE_ENTRY_URI);
    assert.ok(!bridge.tabs.some((tab) => tab.uri === LEGACY_STAGE_URI), 'the legacy stage file was never opened');
    const showcaseA = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-a', role: 'showcase' });
    assert.equal(showcaseA.sessionTab, null, 'no showcase tab was bound to the stage page');

    // A persisted persistent-entry URI is ignored the same way.
    fakeHost.setOpen('session-b');
    await binding.revealSessionTab('session-b');
    const stageB = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-b', role: 'stage' });
    assert.equal(stageB.sessionTab?.uri, STAGE_ENTRY_URI);
    const showcaseB = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-b', role: 'showcase' });
    assert.equal(showcaseB.sessionTab, null);

    // A stage-page navigation never becomes the persisted showcase page.
    binding.handleBrowserEvent(navigationCommitted(stageA.sessionTab!.id, STAGE_ENTRY_URI));
    await flushAdoption();
    const persisted = JSON.parse(storage.store.get('idbots.botBrowser.viewState') ?? '{}') as {
      sessionPages?: Record<string, { uri: string }>;
    };
    assert.equal(persisted.sessionPages?.['session-a']?.uri, LEGACY_STAGE_URI, 'the persisted record is untouched by stage navigations');
  } finally {
    storage.restore();
  }
});

test('the stage role adopts the prewarmed draft while the session is still optimistic', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const storage = installStageEntry();
  try {
    const binding = createSessionTabBinding();
    binding.attach(fakeHost.host);

    // First-open draft: the pending draft tab is prewarmed onto the entry.
    const draftTabId = await binding.prepareDraftTab();
    assert.equal(draftTabId, 1);
    assert.equal(bridge.tabs[0].uri, STAGE_ENTRY_URI);

    // The owner hits send: the open session is still the optimistic
    // placeholder while main creates the real session and projects the stage.
    fakeHost.sessions.set('optimistic-browser-x', sessionOf('optimistic-browser-x'));
    fakeHost.setOpen('optimistic-browser-x');
    bridge.commands.length = 0;

    const result = await binding.controlSessionTab({
      action: 'open-tab', sessionId: 's1', role: 'stage', uri: STAGE_ENTRY_URI, activate: true,
    });
    assert.equal(result.sessionTab?.id, draftTabId, 'the prewarmed draft became the stage tab');
    assert.ok(!bridge.commands.some((command) => command.action === 'open-tab'), 'no second stage tab was opened');
    const stageTabs = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 's1', role: 'stage' });
    assert.equal(stageTabs.sessionTab?.id, draftTabId);
  } finally {
    storage.restore();
  }
});

test('the stage role never adopts the draft for an already-bound session', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const storage = installStageEntry();
  try {
    const binding = createSessionTabBinding();
    binding.attach(fakeHost.host);
    fakeHost.sessions.set('optimistic-browser-x', sessionOf('optimistic-browser-x'));
    fakeHost.setOpen('optimistic-browser-x');

    const draftTabId = await binding.prepareDraftTab();
    assert.equal(draftTabId, 1);

    // s2 already owns a showcase tab — it must get its own stage tab even
    // though the open session is still the optimistic placeholder.
    await binding.controlSessionTab({
      action: 'open-tab', sessionId: 's2', role: 'showcase', uri: 'metaapp://report', activate: true,
    });
    bridge.commands.length = 0;
    const result = await binding.controlSessionTab({
      action: 'open-tab', sessionId: 's2', role: 'stage', uri: STAGE_ENTRY_URI, activate: true,
    });
    assert.notEqual(result.sessionTab?.id, draftTabId, 'a bound session never takes the draft');
    assert.equal(result.sessionTab?.uri, STAGE_ENTRY_URI);
    assert.ok(bridge.commands.some((command) => command.action === 'open-tab' && command.dedupe === false), 'a fresh stage tab was opened');
  } finally {
    storage.restore();
  }
});

// ---------------------------------------------------------------------------
// Stage Tabs unit: idempotent draft prewarm, deterministic draftClaim,
// adoption diagnostics, draft identity
// ---------------------------------------------------------------------------

test('prepareDraftTab is idempotent: concurrent and repeat calls never open a second draft', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const storage = installStageEntry();
  try {
    const binding = createSessionTabBinding();
    binding.attach(fakeHost.host);

    const [first, second] = await Promise.all([binding.prepareDraftTab(), binding.prepareDraftTab()]);
    assert.equal(first, second, 'concurrent callers share one draft');
    assert.equal(bridge.tabs.length, 1, 'the initial blank tab became the draft — no extra tab');
    assert.equal(bridge.tabs[0].uri, STAGE_ENTRY_URI);

    // A sequential call sees the draft already on the entry and reuses it.
    const opensBefore = bridge.commands.filter((command) => command.action === 'open-tab').length;
    const third = await binding.prepareDraftTab();
    assert.equal(third, first);
    assert.equal(bridge.commands.filter((command) => command.action === 'open-tab').length, opensBefore, 'no second draft tab opened');
  } finally {
    storage.restore();
  }
});

test('prepareDraftTab reuses an unowned active tab already on the stage entry', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const storage = installStageEntry();
  try {
    const binding = createSessionTabBinding();
    binding.attach(fakeHost.host);
    // Simulate a leftover unowned stage-entry tab (e.g. after a renderer reset):
    // no pendingDraftTabId is known, but the ACTIVE tab sits on the entry.
    await bridge.controlTabs({ action: 'navigate-tab', tabId: 1, uri: STAGE_ENTRY_URI });
    const tabId = await binding.prepareDraftTab();
    assert.equal(tabId, 1, 'the entry tab was reused as the draft');
    assert.equal(bridge.tabs.length, 1, 'no second tab was opened');
  } finally {
    storage.restore();
  }
});

test('draftClaim adopts the pending draft with an optimistic, null, or foreign open session', async () => {
  for (const openId of ['optimistic-browser-x', null, 'other-session']) {
    const bridge = createFakeTabBridge();
    const fakeHost = createFakeHost(bridge);
    const storage = installStageEntry();
    try {
      const binding = createSessionTabBinding();
      binding.attach(fakeHost.host);
      if (openId === 'other-session') {
        fakeHost.sessions.set('other-session', sessionOf('other-session'));
        fakeHost.setOpen('other-session');
      } else if (openId) {
        fakeHost.sessions.set(openId, sessionOf(openId));
        fakeHost.setOpen(openId);
      }
      const draftTabId = await binding.prepareDraftTab();
      assert.equal(draftTabId, 1);
      bridge.commands.length = 0;

      const result = await binding.controlSessionTab({
        action: 'open-tab', sessionId: 's1', role: 'stage', uri: STAGE_ENTRY_URI, activate: true, draftClaim: true,
      });
      assert.equal(result.sessionTab?.id, draftTabId, `draft adopted with open=${openId}`);
      assert.ok(!bridge.commands.some((command) => command.action === 'open-tab'), `no second stage tab with open=${openId}`);
    } finally {
      storage.restore();
    }
  }
});

test('an old session background projection never adopts the draft without draftClaim', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const storage = installStageEntry();
  try {
    const binding = createSessionTabBinding();
    binding.attach(fakeHost.host);
    // Another conversation is on screen and 'old' is fully bound already.
    fakeHost.sessions.set('other-session', sessionOf('other-session'));
    fakeHost.setOpen('other-session');
    fakeHost.sessions.set('old', sessionOf('old'));
    await binding.controlSessionTab({
      action: 'open-tab', sessionId: 'old', role: 'showcase', uri: 'metaapp://old-report', activate: true,
    });
    const draftTabId = await binding.prepareDraftTab();
    assert.equal(draftTabId > 0, true);
    bridge.commands.length = 0;

    const result = await binding.controlSessionTab({
      action: 'open-tab', sessionId: 'old', role: 'stage', uri: STAGE_ENTRY_URI, activate: true,
    });
    assert.notEqual(result.sessionTab?.id, draftTabId, 'a bound session keeps its own stage tab');
    assert.ok(bridge.commands.some((command) => command.action === 'open-tab' && command.dedupe === false), 'a fresh stage tab opened');
  } finally {
    storage.restore();
  }
});

test('bindNewSession hands the shared stage to the new owner unless selection changed during binding', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const storage = installStageEntry();
  const shown: string[] = [];
  const win = (globalThis as { window?: { electron?: { studioLiveStage?: Record<string, unknown> } } }).window;
  try {
    assert.ok(win?.electron?.studioLiveStage);
    win.electron.studioLiveStage.showSession = async (id: string) => { shown.push(id); };
    const binding = createSessionTabBinding();
    binding.attach({ ...fakeHost.host, getSessionBotId: () => 1 });
    for (const id of ['previous', 'fresh', 'delayed']) fakeHost.sessions.set(id, sessionOf(id));
    fakeHost.setOpen('previous');
    await binding.revealSessionTab('previous');
    const shared = bridge.activeTabId;

    fakeHost.setOpen('fresh');
    await binding.bindNewSession('fresh');
    assert.equal(bridge.activeTabId, shared);
    assert.deepEqual(shown, ['previous', 'fresh'], 'the first turn needs no follow-up to receive stage patches');

    fakeHost.setOpen('delayed');
    binding.attach({
      ...fakeHost.host,
      getSessionBotId: () => 1,
      controlTabs: async (command) => {
        const result = await bridge.controlTabs(command);
        fakeHost.setOpen('fresh');
        return result;
      },
    });
    await binding.bindNewSession('delayed');
    assert.deepEqual(shown, ['previous', 'fresh'], 'a late binding cannot reclaim the visible stage');
  } finally {
    storage.restore();
  }
});

test('bindNewSession adopts the pending draft unconditionally for the new session', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const storage = installStageEntry();
  try {
    const binding = createSessionTabBinding();
    binding.attach(fakeHost.host);
    // A DIFFERENT session is on screen when the draft is claimed — bindNewSession
    // still hands the draft to the brand-new session.
    fakeHost.sessions.set('other-session', sessionOf('other-session'));
    fakeHost.setOpen('other-session');
    const draftTabId = await binding.prepareDraftTab();
    assert.equal(draftTabId, 1);
    bridge.commands.length = 0;

    await binding.bindNewSession('s-new');
    const stage = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 's-new', role: 'stage' });
    assert.equal(stage.sessionTab?.id, draftTabId, 'the draft became the new session stage');
    assert.ok(!bridge.commands.some((command) => command.action === 'open-tab'), 'no second stage tab opened');
  } finally {
    storage.restore();
  }
});

test('prepareDraftIdentity patches the draft frame with the selected bot after prewarm', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const drafts: Array<{ tabId: number; metabotId: number | null }> = [];
  const storage = installStageEntry();
  const win = (globalThis as { window?: { electron?: { studioLiveStage?: Record<string, unknown> } } }).window;
  if (win?.electron?.studioLiveStage) {
    win.electron.studioLiveStage.prepareDraft = async (input: { tabId: number; metabotId?: number | null }) => {
      drafts.push({ tabId: input.tabId, metabotId: input.metabotId ?? null });
      return { success: true };
    };
  }
  try {
    const binding = createSessionTabBinding();
    binding.attach(fakeHost.host);
    await binding.prepareDraftIdentity(7);
    assert.deepEqual(drafts, [{ tabId: 1, metabotId: 7 }], 'the draft identity patch targeted the draft tab');

    // A bot-selection change re-patches the same draft — idempotent, no new tab.
    await binding.prepareDraftIdentity(9);
    assert.deepEqual(drafts.at(-1), { tabId: 1, metabotId: 9 });
    assert.equal(bridge.tabs.length, 1);
  } finally {
    storage.restore();
  }
});

test('first-run welcome: the open session stage takes over the sole blank boot tab', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const binding = createSessionTabBinding();
  binding.attach(fakeHost.host);
  fakeHost.sessions.set('greeting', sessionOf('greeting'));
  fakeHost.setOpen('greeting');
  const genesisUri = 'preview-metaapp://localhost/reports/genesis-greeting.html';

  // The Genesis projection lands first, in the background.
  const projected = await binding.controlSessionTab({
    action: 'open-tab', sessionId: 'greeting', role: 'stage', uri: genesisUri, activate: false,
  });
  assert.equal(bridge.tabs.length, 1, 'no second tab stacked next to the boot "New Tab"');
  assert.equal(projected.sessionTab?.id, 1);
  assert.equal(bridge.tabs[0].uri, genesisUri);
  assert.equal(bridge.activeTabId, 1, 'the welcome stage is the active tab');

  await binding.revealSessionTab('greeting');
  assert.equal(bridge.tabs.length, 1);
  assert.equal(bridge.activeTabId, 1);
});

test('a background session never takes over the sole blank tab', async () => {
  const bridge = createFakeTabBridge();
  const fakeHost = createFakeHost(bridge);
  const binding = createSessionTabBinding();
  binding.attach(fakeHost.host);
  fakeHost.sessions.set('open', sessionOf('open'));
  fakeHost.setOpen('open');

  const result = await binding.controlSessionTab({
    action: 'open-tab', sessionId: 'background', role: 'stage', uri: 'preview-metaapp://localhost/stage.html', activate: false,
  });
  assert.notEqual(result.sessionTab?.id, 1);
  assert.equal(bridge.tabs.length, 2);
  assert.equal(bridge.tabs[0].uri, null, 'the user blank tab is untouched');
  assert.equal(bridge.activeTabId, 1, 'and stays active');
});

test('static: the welcome hands off to the stage tab in front', () => {
  const app = readFileSync('src/renderer/App.tsx', 'utf8');
  const enter = app.slice(app.indexOf('const handleWelcomeFlowEnter'), app.indexOf('}, [botBrowserShell.openBrowserHome]);'));
  assert.ok(enter.indexOf('setShowWelcomeFlow(false)') < enter.indexOf('sessionTabBinding.revealSessionTab(sessionId)'),
    'the welcome unmounts before the tab reveal (the surface only mounts after it)');
  const genesis = readFileSync('src/main/services/studioGenesisStageService.ts', 'utf8');
  assert.match(genesis, /role: 'stage', reveal: true \}\)/, 'the Genesis projection activates its stage tab');
});

test('restoreLastSession after prepareDraftTab reuses the stage tab when the browser decodes %20 spaces', async () => {
  const encodedStageUri = 'preview-metaapp://localhost/Users/tusm/Library/Application%20Support/IDBots/live-stage/studio-live-stage-official-0123456789ab/stage.html';
  const decodedStageUri = 'preview-metaapp://localhost/Users/tusm/Library/Application Support/IDBots/live-stage/studio-live-stage-official-0123456789ab/stage.html';
  const bridge = createFakeTabBridge();
  // Mirror ABC parsePreviewMetaAppUri: decode percent-encoded spaces in tab.uri.
  const decodingControlTabs: SessionTabHost['controlTabs'] = async (command) => {
    const res = await bridge.controlTabs(command);
    if (command.action === 'navigate-tab' && command.uri === encodedStageUri) {
      const tab = bridge.tabs.find((entry) => entry.id === command.tabId);
      if (tab) tab.uri = decodedStageUri;
    }
    return {
      ...res,
      tabs: bridge.tabs.map((t) => ({ ...t })),
      activeTab: bridge.tabs.find((t) => t.id === bridge.activeTabId) ?? null,
    };
  };
  const fakeHost = createFakeHost(bridge);
  const hostWithDecode: SessionTabHost = {
    ...fakeHost.host,
    controlTabs: decodingControlTabs,
  };
  const storage = installStageEntry(encodedStageUri, {
    'idbots.botBrowser.viewState': JSON.stringify({ sessionId: 'session-a', sessionPages: {} }),
  });
  try {
    const binding = createSessionTabBinding();
    binding.attach(hostWithDecode);
    fakeHost.sessions.set('session-a', sessionOf('session-a'));

    // Child panel prewarms draft on mount before restoreLastSession finishes.
    const draftTabId = await binding.prepareDraftTab();
    assert.equal(draftTabId, 1);
    assert.equal(bridge.tabs.length, 1);
    assert.equal(bridge.tabs[0].uri, decodedStageUri);

    bridge.commands.length = 0;
    await binding.restoreLastSession(1);

    assert.equal(bridge.tabs.length, 1, 'restore must adopt the prewarmed tab instead of opening a duplicate');
    assert.ok(!bridge.commands.some((command) => command.action === 'open-tab'), 'no duplicate open-tab issued');
    const stageTab = await binding.controlSessionTab({ action: 'get-tabs', sessionId: 'session-a', role: 'stage' });
    assert.equal(stageTab.sessionTab?.id, 1);
  } finally {
    storage.restore();
  }
});

test('Studio restart: restoreLastSession restores BOTH the Live Stage tab and the showcase report tab, honoring whichever role was active before exit', async () => {
  const reportUri = 'preview-metaapp://localhost/Users/tusm/reports/2026-11-17-multisig-security-final.html';
  const storage = installStageEntry(STAGE_ENTRY_URI);
  try {
    // Before quitting: session-a has both its stage tab and a projected showcase report tab (active).
    const firstBridge = createFakeTabBridge();
    const firstHost = createFakeHost(firstBridge);
    firstHost.sessions.set('session-a', sessionOf('session-a', reportUri));
    firstHost.setOpen('session-a');
    const firstBinding = createSessionTabBinding();
    firstBinding.attach(firstHost.host);
    firstBinding.rememberOpenSession('session-a');

    await firstBinding.controlSessionTab({
      action: 'open-tab',
      sessionId: 'session-a',
      role: 'stage',
      uri: STAGE_ENTRY_URI,
      activate: true,
    });
    const showcaseOpened = await firstBinding.controlSessionTab({
      action: 'open-tab',
      sessionId: 'session-a',
      role: 'showcase',
      uri: reportUri,
      label: '多签终审汇报',
      activate: true,
    });
    assert.ok(showcaseOpened.sessionTab);

    // Relaunch #1 (user quit while viewing the showcase report tab): BOTH tabs must exist and showcase stays active!
    const relaunchBridge1 = createFakeTabBridge();
    const relaunchHost1 = createFakeHost(relaunchBridge1);
    relaunchHost1.sessions.set('session-a', sessionOf('session-a', reportUri));
    const relaunchBinding1 = createSessionTabBinding();
    relaunchBinding1.attach(relaunchHost1.host);
    await relaunchBinding1.restoreLastSession(1);

    const restoredStage1 = await relaunchBinding1.controlSessionTab({
      action: 'get-tabs',
      sessionId: 'session-a',
      role: 'stage',
    });
    const restoredShowcase1 = await relaunchBinding1.controlSessionTab({
      action: 'get-tabs',
      sessionId: 'session-a',
      role: 'showcase',
    });
    assert.ok(restoredStage1.sessionTab, 'Live Stage tab is restored');
    assert.equal(restoredStage1.sessionTab?.uri, STAGE_ENTRY_URI);
    assert.ok(restoredShowcase1.sessionTab, 'showcase report tab is ALSO restored alongside Live Stage');
    assert.equal(restoredShowcase1.sessionTab?.uri, reportUri);
    assert.equal(
      relaunchBridge1.activeTabId,
      restoredShowcase1.sessionTab?.id,
      'showcase report tab stays focused when it was active before quitting',
    );

    // User clicks back onto the Live Stage tab (`tab-activated`), then quits and relaunches (#2):
    relaunchBinding1.handleBrowserEvent({
      type: 'agent-browser:event',
      version: 1,
      event: 'tab-activated',
      payload: { tabId: restoredStage1.sessionTab!.id, uri: STAGE_ENTRY_URI },
    });

    const relaunchBridge2 = createFakeTabBridge();
    const relaunchHost2 = createFakeHost(relaunchBridge2);
    relaunchHost2.sessions.set('session-a', sessionOf('session-a', reportUri));
    const relaunchBinding2 = createSessionTabBinding();
    relaunchBinding2.attach(relaunchHost2.host);
    await relaunchBinding2.restoreLastSession(1);

    const restoredStage2 = await relaunchBinding2.controlSessionTab({
      action: 'get-tabs',
      sessionId: 'session-a',
      role: 'stage',
    });
    const restoredShowcase2 = await relaunchBinding2.controlSessionTab({
      action: 'get-tabs',
      sessionId: 'session-a',
      role: 'showcase',
    });
    assert.ok(restoredStage2.sessionTab, 'Live Stage tab is restored');
    assert.ok(restoredShowcase2.sessionTab, 'showcase report tab is still restored in the tab bar');
    assert.equal(
      relaunchBridge2.activeTabId,
      restoredStage2.sessionTab?.id,
      'Live Stage tab stays focused when user was viewing Live Stage before quitting',
    );
  } finally {
    storage.restore();
  }
});

test('Studio submit tab switch: revealSessionTab activates Live Stage tab from showcase/MetaApp tab', async () => {
  const storage = installStageEntry(STAGE_ENTRY_URI);
  try {
    const bridge = createFakeTabBridge();
    const fakeHost = createFakeHost(bridge);
    fakeHost.sessions.set('session-a', sessionOf('session-a'));
    fakeHost.setOpen('session-a');
    const binding = createSessionTabBinding();
    binding.attach(fakeHost.host);

    const stageRes = await binding.controlSessionTab({
      action: 'open-tab',
      sessionId: 'session-a',
      role: 'stage',
      uri: STAGE_ENTRY_URI,
      activate: true,
    });
    const stageTabId = stageRes.sessionTab!.id;

    // User opens a MetaApp / showcase tab (taking focus away from Live Stage).
    await bridge.controlTabs({ action: 'open-tab', uri: 'metaapp://demo-app' });
    assert.notEqual(bridge.activeTabId, stageTabId);

    // Submitting a prompt calls revealSessionTab -> Live Stage becomes active again.
    await binding.revealSessionTab('session-a');
    assert.equal(bridge.activeTabId, stageTabId);
  } finally {
    storage.restore();
  }
});

test('Studio submit tab switch: prepareDraftTab activates prewarmed draft Live Stage tab when another tab is active', async () => {
  const storage = installStageEntry(STAGE_ENTRY_URI);
  try {
    const bridge = createFakeTabBridge();
    const fakeHost = createFakeHost(bridge);
    const binding = createSessionTabBinding();
    binding.attach(fakeHost.host);

    // Prewarm draft stage tab on mount.
    const draftTabId = await binding.prepareDraftTab(1);
    assert.ok(draftTabId != null);
    assert.equal(bridge.activeTabId, draftTabId);

    // User switches to MetaApps/My Bots and opens another tab.
    await bridge.controlTabs({ action: 'open-tab', uri: 'metaid://bot/demo' });
    assert.notEqual(bridge.activeTabId, draftTabId);

    // Submitting a draft prompt calls prepareDraftTab -> draft Live Stage tab becomes active again.
    const resumedDraftTabId = await binding.prepareDraftTab(1);
    assert.equal(resumedDraftTabId, draftTabId);
    assert.equal(bridge.activeTabId, draftTabId);
  } finally {
    storage.restore();
  }
});

test('Studio submit tab switch: preserveActiveInteractiveTab keeps an open MetaApp focused while still switching away from /reports/ projections', async () => {
  const storage = installStageEntry(STAGE_ENTRY_URI);
  try {
    const bridge = createFakeTabBridge();
    const fakeHost = createFakeHost(bridge);
    fakeHost.sessions.set('session-a', sessionOf('session-a'));
    fakeHost.setOpen('session-a');
    const binding = createSessionTabBinding();
    binding.attach(fakeHost.host);

    const stageRes = await binding.controlSessionTab({
      action: 'open-tab',
      sessionId: 'session-a',
      role: 'stage',
      uri: STAGE_ENTRY_URI,
      activate: true,
    });
    const stageTabId = stageRes.sessionTab!.id;

    // 1. User opens an interactive MetaApp while Bot Browser is visible on screen -> submit MUST NOT yank focus away!
    const appRes = await bridge.controlTabs({ action: 'open-tab', uri: 'metaapp://personal-shop' });
    const appTabId = appRes.openedTabId!;
    assert.equal(bridge.activeTabId, appTabId);
    await binding.revealSessionTab('session-a', { preserveActiveInteractiveTab: true });
    assert.equal(bridge.activeTabId, appTabId, 'interactive MetaApp stays focused on submit');

    // 2. When right pane was showing Tasks / MetaApps catalog / My Bots (preserveActiveInteractiveTab: false), submit switches back to Live Stage!
    await binding.revealSessionTab('session-a', { preserveActiveInteractiveTab: false });
    assert.equal(bridge.activeTabId, stageTabId, 'switching back from catalog activates Live Stage');

    // 3. When active tab is a previous turn HTML projection under /reports/, submit switches to Live Stage even when Browser was visible!
    const reportRes = await bridge.controlTabs({
      action: 'open-tab',
      uri: 'preview-metaapp://localhost/Users/demo/reports/2026-11-24-digest.html',
    });
    assert.equal(bridge.activeTabId, reportRes.openedTabId);
    await binding.revealSessionTab('session-a', { preserveActiveInteractiveTab: true });
    assert.equal(bridge.activeTabId, stageTabId, 'previous turn /reports/ projection yields to Live Stage on new turn');
  } finally {
    storage.restore();
  }
});

test('Studio restore omits label on preview-metaapp showcase pages and ignores stale Local Preview titles', async () => {
  const reportUri = 'preview-metaapp://localhost/Users/demo/reports/final.html';
  const storage = installStageEntry(STAGE_ENTRY_URI, {
    'idbots.botBrowser.viewState': JSON.stringify({
      sessionId: 'session-a',
      sessionPages: {
        'session-a': { uri: reportUri, title: 'Local Preview' },
      },
    }),
  });
  try {
    const bridge = createFakeTabBridge();
    const fakeHost = createFakeHost(bridge);
    fakeHost.sessions.set('session-a', {
      ...sessionOf('session-a', reportUri),
      browserTitle: 'Local Preview',
    });
    const binding = createSessionTabBinding();
    binding.attach(fakeHost.host);

    await binding.restoreLastSession(1);

    const showcaseOpenCommand = bridge.commands.find(
      (command) => command.action === 'open-tab' && command.uri === reportUri,
    );
    assert.ok(showcaseOpenCommand, 'showcase report tab is restored');
    assert.equal(
      showcaseOpenCommand?.label,
      undefined,
      'restored preview-metaapp tabs leave label unset so HTML <title> / Live Report resolves live',
    );
  } finally {
    storage.restore();
  }
});

