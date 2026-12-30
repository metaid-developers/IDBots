import test from 'node:test';
import assert from 'node:assert/strict';

import { createCoworkStore, createSqliteStore } from './memoryTestUtils.mjs';

const seed = async () => {
  const { db, cleanup } = await createSqliteStore();
  const store = createCoworkStore(db);

  const active = store.createSession('活跃的会话', '/tmp/a', '', 'local', [], 5);
  const arch1 = store.createSession('发布 MetaApp 复盘', '/tmp/b', '', 'local', [], 5);
  const arch2 = store.createSession('和 Nova 闲聊', '/tmp/c', '', 'local', [], 5, 'a2a', 'nova-gmid', 'Nova', null);
  const arch3 = store.createSession('别的 bot 的归档', '/tmp/d', '', 'local', [], 6);

  for (const id of [arch1.id, arch2.id, arch3.id]) {
    store.archiveSession(id);
    // ensure deterministic archived_at ordering
    db.run('UPDATE cowork_sessions SET archived_at = ? WHERE id = ?', [
      id === arch1.id ? 1000 : id === arch2.id ? 2000 : 3000,
      id,
    ]);
  }
  return { db, cleanup, store, active, arch1, arch2, arch3 };
};

test('listArchivedSessions returns only archived sessions, newest archive first', async () => {
  const { db, cleanup, store, active, arch1, arch2, arch3 } = await seed();
  try {
    const all = store.listArchivedSessions();
    assert.deepEqual(all.map((s) => s.id), [arch3.id, arch2.id, arch1.id]);
    assert.ok(!all.some((s) => s.id === active.id), 'active session excluded');
    assert.ok(all.every((s) => typeof s.archivedAt === 'number'), 'archivedAt populated');
    assert.equal(all[0].peerName, null);
    assert.equal(all[1].peerName, 'Nova');
    assert.equal(all[1].sessionType, 'a2a');
  } finally {
    cleanup();
  }
});

test('setSessionModel stores a per-session model without touching other sessions', async () => {
  const { db, cleanup, store, arch1, arch2 } = await seed();
  try {
    // Fresh sessions inherit the global default (model = null).
    assert.equal(store.getSession(arch1.id).model, null);
    assert.equal(store.getSession(arch2.id).model, null);

    // Setting a model on one session must not affect the other.
    store.setSessionModel(arch1.id, 'deepseek-v4-pro');
    assert.equal(store.getSession(arch1.id).model, 'deepseek-v4-pro');
    assert.equal(store.getSession(arch2.id).model, null, 'other session untouched');

    // Clearing the override falls back to the global default again.
    store.setSessionModel(arch1.id, null);
    assert.equal(store.getSession(arch1.id).model, null, 'cleared override');
    assert.equal(store.getSession(arch1.id).modelProvider, null, 'cleared provider');
  } finally {
    cleanup();
  }
});

test('setSessionModel stores the provider key so colliding model ids stay disambiguated', async () => {
  const { cleanup, store, arch1, arch2 } = await seed();
  try {
    store.setSessionModel(arch1.id, 'deepseek-v4-flash', null, 'opencode');
    const session = store.getSession(arch1.id);
    assert.equal(session.model, 'deepseek-v4-flash');
    assert.equal(session.modelProvider, 'opencode');
    assert.equal(store.getSession(arch2.id).modelProvider, null, 'other session untouched');

    const listed = store.listArchivedSessions().find((row) => row.id === arch1.id);
    assert.equal(listed?.modelProvider, 'opencode');

    const live = store.createSession(
      'live collision',
      '/tmp/e',
      '',
      'local',
      [],
      5,
      'standard',
      null,
      null,
      null,
      'default',
      'deepseek-v4-flash',
      null,
      'opencode',
    );
    assert.equal(live.modelProvider, 'opencode');
    assert.equal(store.getSession(live.id).modelProvider, 'opencode');
    assert.equal(
      store.listSessions().find((row) => row.id === live.id)?.modelProvider,
      'opencode',
    );

    store.setSessionModel(arch1.id, null);
    assert.equal(store.getSession(arch1.id).modelProvider, null, 'cleared provider with model');
  } finally {
    cleanup();
  }
});

test('local archive excludes modern and legacy online rows before search, count and pagination', async () => {
  const { db, cleanup, store, arch1, arch2, arch3 } = await seed();
  try {
    const local = { excludeOnline: true };
    // Older archived browser conversations have no other archive entry.
    db.run("UPDATE cowork_sessions SET session_type = 'browser' WHERE id = ?", [arch3.id]);
    for (const kind of ['a2a', 'agent_agent']) {
      db.run('UPDATE cowork_sessions SET session_type = ? WHERE id = ?', [kind, arch2.id]);
      assert.equal(store.countArchivedSessions(local), 2);
      assert.deepEqual(store.listArchivedSessions({ ...local, limit: 1, offset: 1 }).map(s => s.id), [arch1.id]);
      assert.deepEqual(store.listArchivedSessions({ ...local, excludedIds: [arch1.id] }).map(s => s.id), [arch3.id]);
      assert.equal(store.countArchivedSessions({ ...local, query: 'Nova' }), 0);
      assert.equal(store.countArchivedSessions({ ...local, metabotId: 5 }), 1);
      assert.deepEqual(store.listArchivedSessions({ sessionType: 'a2a' }).map(s => s.id), [arch2.id]);
      assert.equal(store.countArchivedSessions(), 3, 'other callers keep the inclusive archive');
    }
  } finally {
    cleanup();
  }
});

test('listArchivedSessions filters by sessionType a2a, and unarchive restores it out of the list', async () => {
  const { db, cleanup, store, arch1, arch2, arch3 } = await seed();
  try {
    // Only the archived A2A session matches the filter.
    assert.deepEqual(store.listArchivedSessions({ sessionType: 'a2a' }).map((s) => s.id), [arch2.id]);
    assert.equal(store.countArchivedSessions({ sessionType: 'a2a' }), 1);

    // Unarchive clears archived_at: the session leaves the archived list again.
    store.unarchiveSession(arch2.id);
    assert.equal(store.isSessionArchived(arch2.id), false);
    assert.deepEqual(store.listArchivedSessions({ sessionType: 'a2a' }).map((s) => s.id), []);
  } finally {
    cleanup();
  }
});

test('listArchivedSessions filters by metabot and by title/peer query', async () => {
  const { db, cleanup, store, arch1, arch2, arch3 } = await seed();
  try {
    assert.deepEqual(store.listArchivedSessions({ metabotId: 5 }).map((s) => s.id), [arch2.id, arch1.id]);
    assert.deepEqual(store.listArchivedSessions({ metabotId: 6 }).map((s) => s.id), [arch3.id]);

    assert.deepEqual(store.listArchivedSessions({ query: 'metaapp' }).map((s) => s.id), [arch1.id], 'title LIKE, case-insensitive');
    assert.deepEqual(store.listArchivedSessions({ query: 'nova' }).map((s) => s.id), [arch2.id], 'peer name LIKE');
    assert.deepEqual(store.listArchivedSessions({ query: '%' }).length, 0, 'wildcards escaped');
    assert.deepEqual(store.listArchivedSessions({ query: '不存在' }).length, 0);
  } finally {
    cleanup();
  }
});

test('listArchivedSessions honors limit and offset', async () => {
  const { db, cleanup, store, arch1, arch2, arch3 } = await seed();
  try {
    const page1 = store.listArchivedSessions({ limit: 2 });
    assert.deepEqual(page1.map((s) => s.id), [arch3.id, arch2.id]);
    const page2 = store.listArchivedSessions({ limit: 2, offset: 2 });
    assert.deepEqual(page2.map((s) => s.id), [arch1.id]);
  } finally {
    cleanup();
  }
});

test('listArchivedSessions searchContent matches message bodies only when enabled', async () => {
  const { db, cleanup, store, arch1, arch2 } = await seed();
  try {
    const bodyOnly = '只在正文出现的独特词 body-only-secret';
    const chineseBodyOnly = '正文独有中文词';
    db.run(
      "INSERT INTO cowork_messages (id, session_id, type, content, metadata, created_at, sequence) VALUES (?, ?, 'assistant', ?, NULL, ?, 1)",
      ['m-body-1', arch1.id, `这段消息正文里包含 ${bodyOnly} 和 ${chineseBodyOnly}`, 5000],
    );
    db.run(
      "INSERT INTO cowork_messages (id, session_id, type, content, metadata, created_at, sequence) VALUES (?, ?, 'user', ?, NULL, ?, 1)",
      ['m-body-2', arch2.id, bodyOnly, 5001],
    );

    // Without the toggle, body-only keywords must NOT match (title/peer search only).
    assert.equal(store.listArchivedSessions({ query: bodyOnly }).length, 0, 'body-only keyword misses without searchContent');
    assert.equal(store.countArchivedSessions({ query: bodyOnly }), 0, 'count agrees without searchContent');

    // With the toggle, both sessions whose bodies contain the keyword match.
    const hits = store.listArchivedSessions({ query: bodyOnly, searchContent: true }).map((s) => s.id).sort();
    assert.deepEqual(hits, [arch1.id, arch2.id].sort(), 'body-only keyword hits with searchContent');
    assert.equal(store.countArchivedSessions({ query: bodyOnly, searchContent: true }), 2, 'count agrees with searchContent');

    // Non-ASCII body content matches too.
    assert.deepEqual(
      store.listArchivedSessions({ query: chineseBodyOnly, searchContent: true }).map((s) => s.id),
      [arch1.id],
      'chinese body content matches with searchContent',
    );
    // Title matches still work alongside body search.
    assert.deepEqual(
      store.listArchivedSessions({ query: 'metaapp', searchContent: true }).map((s) => s.id),
      [arch1.id],
      'title match preserved when searchContent enabled',
    );
  } finally {
    cleanup();
  }
});
