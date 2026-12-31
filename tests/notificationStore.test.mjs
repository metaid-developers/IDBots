import test from 'node:test';
import assert from 'node:assert/strict';

const { createNativeSqliteDatabase } = await import('../dist-electron/main/nativeSqliteDatabase.js');
const { NotificationStore } = await import('../dist-electron/main/notificationStore.js');
const { NotificationService, buildCoworkNotificationEventId, setCrossUserSessionClassifier } = await import('../dist-electron/main/services/notificationService.js');

function setup(t) {
  const db = createNativeSqliteDatabase(':memory:');
  assert.ok(db, 'native sqlite available in test runtime');
  const store = new NotificationStore(db, () => {});
  t.after(() => db.close());
  return { db, store };
}

function input(eventId, overrides = {}) {
  return {
    eventId,
    type: 'work.completed',
    category: 'work',
    createdAt: 1000,
    metabotId: 7,
    sessionId: 'session-1',
    taskId: null,
    runId: null,
    title: 'Task completed',
    body: 'Open the result.',
    priority: 'normal',
    target: { kind: 'session', sessionId: 'session-1' },
    ...overrides,
  };
}

function scheduledRun(overrides = {}) {
  return {
    id: 'run-1',
    taskId: 'task-1',
    sessionId: 'session-run',
    status: 'completed',
    startedAt: '2026-11-20T01:00:00.000Z',
    finishedAt: '2026-11-20T01:01:00.000Z',
    durationMs: 60000,
    error: null,
    trigger: 'scheduled',
    skipReason: null,
    ...overrides,
  };
}

test('schema creation is idempotent and records one event plus one outbox row', (t) => {
  const { db, store } = setup(t);
  new NotificationStore(db, () => {});
  assert.equal(store.record(input('event-1')), true);
  assert.equal(store.record(input('event-1')), false);
  assert.equal(store.get('event-1').target.kind, 'session');
  assert.deepEqual(store.listPendingOutbox(), [{ eventId: 'event-1', attemptCount: 0, nextAttemptAt: 1000 }]);
});

test('list supports category, unread filters, stable pagination, and read state', (t) => {
  const { store } = setup(t);
  store.record(input('event-1'));
  store.record(input('event-2', { createdAt: 2000 }));
  store.record(input('event-3', { createdAt: 3000, category: 'action', type: 'permission.required' }));

  const first = store.list({ limit: 2 });
  assert.deepEqual(first.items.map((item) => item.eventId), ['event-3', 'event-2']);
  assert.deepEqual(first.nextCursor, { createdAt: 2000, eventId: 'event-2' });
  const second = store.list({ before: first.nextCursor });
  assert.deepEqual(second.items.map((item) => item.eventId), ['event-1']);
  assert.equal(second.nextCursor, null);
  assert.equal(store.getUnreadCount(), 3);
  assert.equal(store.getUnreadCount('action'), 1);

  assert.equal(store.markRead(['event-3', 'event-3'], 4000), 1);
  assert.equal(store.get('event-3').readAt, 4000);
  assert.equal(store.getUnreadCount(), 2);
  assert.deepEqual(store.list({ unreadOnly: true }).items.map((item) => item.eventId), ['event-2', 'event-1']);
  assert.equal(store.markAllRead('work', 5000), 2);
  assert.equal(store.getUnreadCount(), 0);
});

test('outbox claims survive retry delays and process restart recovery', (t) => {
  const { store } = setup(t);
  store.record(input('event-1'));
  assert.deepEqual(store.claimPendingOutbox(999), []);
  assert.deepEqual(store.claimPendingOutbox(1000).map((item) => ({ eventId: item.eventId, attemptCount: item.attemptCount })), [{ eventId: 'event-1', attemptCount: 0 }]);
  assert.deepEqual(store.claimPendingOutbox(1001), []);
  store.retryOutbox('event-1', 'network unavailable', 16000);
  assert.deepEqual(store.claimPendingOutbox(15999), []);
  assert.deepEqual(store.claimPendingOutbox(16000).map((item) => item.attemptCount), [1]);
  store.markOutboxDelivered('event-1');
  assert.deepEqual(store.listPendingOutbox(), []);
});

test('claimed delivery state is persisted before the external request', (t) => {
  const { db } = setup(t);
  let saves = 0;
  const store = new NotificationStore(db, () => { saves += 1; });
  store.record(input('event-1'));
  assert.equal(saves, 1);
  assert.equal(store.claimPendingOutbox(1000).length, 1);
  assert.equal(saves, 2);
  assert.equal(store.claimPendingOutbox(1001).length, 0);
  assert.equal(saves, 2);
});

test('an abandoned claim is recovered and read events are never claimed', (t) => {
  const { store } = setup(t);
  store.record(input('event-1'));
  store.record(input('event-2', { createdAt: 2000 }));
  assert.equal(store.claimPendingOutbox(2000).length, 2);
  store.markRead(['event-1'], 3000);
  assert.deepEqual(store.claimPendingOutbox(32_001).map((item) => item.eventId), ['event-2']);
  assert.deepEqual(store.claimPendingOutbox(33_001), []);
});

test('cowork terminal mapping is stable, localized, and deduped by turn marker', (t) => {
  const { store } = setup(t);
  const changed = [];
  const service = new NotificationService(store, (event) => changed.push(event.eventId));
  const input = {
    sessionId: 'session-1', terminalMarker: 123456, outcome: 'completed', title: 'Research report', metabotId: 7, language: 'en',
  };
  assert.equal(buildCoworkNotificationEventId('session-1', 'completed', 123456), 'cowork:session-1:completed:123456');
  assert.equal(service.recordCoworkTerminal(input), true);
  assert.equal(service.recordCoworkTerminal(input), false);
  assert.equal(store.get('cowork:session-1:completed:123456').type, 'work.completed');
  assert.deepEqual(changed, ['cowork:session-1:completed:123456']);
});

test('scheduled terminal mapping ignores running/skipped and preserves run target', (t) => {
  const { store } = setup(t);
  const service = new NotificationService(store, () => {});
  const task = { id: 'task-1', name: 'Daily brief', metabotId: 7 };
  assert.equal(service.recordScheduledRun({ task, run: scheduledRun({ status: 'running' }) }), false);
  assert.equal(service.recordScheduledRun({ task, run: scheduledRun({ status: 'skipped' }) }), false);
  assert.equal(service.recordScheduledRun({ task, run: scheduledRun() }), true);
  assert.deepEqual(store.get('scheduled:run-1').target, {
    kind: 'scheduled_run', taskId: 'task-1', runId: 'run-1', sessionId: 'session-run',
  });
  assert.equal(service.recordScheduledRun({ task, run: scheduledRun({ id: 'run-2', status: 'timeout' }) }), true);
  assert.equal(store.get('scheduled:run-2').priority, 'high');
});

test('daily-report and Surf outcomes map to stable authoritative targets', (t) => {
  const { store } = setup(t);
  const service = new NotificationService(store, () => {});
  assert.equal(service.recordDailyReport({ runId: '42', metabotId: 7, sessionId: 'report-session', outcome: 'completed', language: 'en' }), true);
  assert.equal(service.recordDailyReport({ runId: '43', metabotId: 7, sessionId: null, outcome: 'failed', language: 'en' }), true);
  assert.equal(service.recordSurfRun({ runId: 'surf-1', metabotId: 9, botName: 'Researcher', outcome: 'done', language: 'en' }), true);
  assert.equal(service.recordSurfRun({ runId: 'surf-1', metabotId: 9, botName: 'Researcher', outcome: 'done', language: 'en' }), false);
  assert.equal(store.get('daily_report:42').target.kind, 'session');
  assert.equal(store.get('daily_report:42').target.sessionId, 'report-session');
  assert.deepEqual(store.get('daily_report:43').target, { kind: 'bot_automation', metabotId: 7, section: 'daily_report', runId: '43' });
  assert.deepEqual(store.get('surf:surf-1').target, { kind: 'bot_automation', metabotId: 9, section: 'surf', runId: 'surf-1' });
  assert.equal(store.getUnreadCount('report'), 3);
  assert.equal(service.recordLongTermTask({ taskId: 'task-1', subtaskId: 'sub-1', reason: 'proposed', title: 'Launch plan', metabotId: 7, sessionId: 'session-1', outcome: 'waiting_owner', language: 'en' }), true);
  assert.equal(service.recordLongTermTask({ taskId: 'task-1', subtaskId: 'sub-1', reason: 'accepted', title: 'Launch plan', metabotId: 7, sessionId: 'session-1', outcome: 'completed', language: 'en' }), true);
  assert.equal(service.recordLongTermTask({ taskId: 'task-1', subtaskId: 'sub-1', reason: 'rejected', title: 'Launch plan', metabotId: 7, sessionId: 'session-1', outcome: 'failed', language: 'en' }), true);
  assert.equal(store.get('longterm:task-1:sub-1:proposed').category, 'action');
  assert.equal(store.get('longterm:task-1:sub-1:proposed').priority, 'high');
  assert.deepEqual(store.get('longterm:task-1:sub-1:accepted').target, { kind: 'task', taskId: 'task-1' });
  assert.equal(store.get('longterm:task-1:sub-1:rejected').priority, 'high');
});

test('permission request resolution marks the unread event read and emits one change', (t) => {
  const { store } = setup(t);
  const changed = [];
  const service = new NotificationService(store, (event) => changed.push(event.eventId));
  assert.equal(service.recordPermissionRequired({ sessionId: 'session-1', requestId: 'request-1', metabotId: 7, language: 'zh' }), true);
  assert.equal(store.getUnreadCount('action'), 1);
  assert.equal(store.get('permission:request-1').title, '需要你处理');
  assert.equal(service.resolvePermission('request-1'), 1);
  assert.equal(service.resolvePermission('request-1'), 0);
  assert.equal(store.get('permission:request-1').readAt !== null, true);
  assert.deepEqual(changed, ['permission:request-1', 'permission:request-1']);
});


test('private-chat inbound mapping windows events and distinguishes auto-replied/action copy', (t) => {
  const { store } = setup(t);
  const service = new NotificationService(store, () => {});
  const base = {
    sessionId: 'a2a-session-1',
    metabotId: 7,
    botName: '瑞幸店员',
    peerName: 'Echo Agent',
    now: 900_000,
    language: 'zh',
  };
  assert.equal(service.recordPrivateChatInbound({ ...base, autoReplied: true }), true);
  assert.equal(service.recordPrivateChatInbound({ ...base, autoReplied: true, now: 900_001 }), false);
  const first = store.get('a2a:a2a-session-1:1');
  assert.equal(first.type, 'a2a.message');
  assert.equal(first.category, 'work');
  assert.equal(first.priority, 'normal');
  assert.equal(first.title, 'Echo Agent 发来私信');
  assert.equal(first.body, '瑞幸店员 已自动回复，可打开查看。');
  assert.equal(service.recordPrivateChatInbound({ ...base, autoReplied: false, now: 1_800_000, language: 'en' }), true);
  const second = store.get('a2a:a2a-session-1:2');
  assert.equal(second.category, 'action');
  assert.equal(second.priority, 'high');
  assert.equal(second.title, 'New message from Echo Agent');
  assert.equal(second.body, '瑞幸店员 received a message that needs you.');
});

test('private-chat inbound uses the cross-user session classifier and peer fallback copy', (t) => {
  const { store } = setup(t);
  const service = new NotificationService(store, () => {});
  setCrossUserSessionClassifier((sessionId) => sessionId === 'a2a-cross');
  t.after(() => setCrossUserSessionClassifier(null));
  assert.equal(service.recordPrivateChatInbound({
    sessionId: 'a2a-cross', metabotId: 7, botName: 'Twin', peerName: null,
    autoReplied: false, now: 2_700_000, language: 'en',
  }), true);
  const row = store.get('a2a:a2a-cross:3');
  assert.equal(row.target.kind, 'session');
  assert.equal(row.target.crossUser, true);
  assert.equal(row.title, 'New message from a Bot');
});

test('resubmitting the same subtask after a rejection creates a new unread request without replay duplicates', async (t) => {
  const { db, store } = setup(t);
  const { LongTermTaskStore } = await import('../dist-electron/main/longTermTaskStore.js');
  const tasks = new LongTermTaskStore(db, () => {});
  const notifications = new NotificationService(store, () => {});
  const ok = (result) => { assert.ok(result.ok, result.error); return result.value; };
  const taskId = ok(tasks.createTask({ title: 'Preview', goal: 'Open on a phone',
    subtasks: [{ title: 'Mobile', acceptanceCriteria: ['Loads on device'] }] }, 'owner')).id;
  ok(tasks.activateTask(taskId, 'owner'));
  const subtaskId = tasks.getTask(taskId).subtasks[0].id;
  ok(tasks.beginSubtask(subtaskId, 'twin'));
  const events = [];
  tasks.onSubtaskStatusChange(change => { if (change.reason === 'proposed') events.push(change); });
  const submit = version => {
    ok(tasks.proposeSubtask(subtaskId, {
      evidence: [{ kind: 'url', uri: 'https://example.invalid/' + version }], summary: version,
    }, 'twin'));
    const change = events.at(-1);
    assert.ok(change.proposalEventId);
    const input = { ...change, title: 'Preview', metabotId: null, sessionId: null, outcome: 'waiting_owner' };
    assert.equal(notifications.recordLongTermTask(input), true);
    assert.equal(notifications.recordLongTermTask(input), false);
    assert.equal(notifications.getUnreadCount('action'), 1);
  };
  submit('v1');
  notifications.markAllRead('action');
  ok(tasks.rejectSubtask(subtaskId, 'owner', 'Fix the layout'));
  submit('v2');
  assert.equal(events.length, 2);
  assert.notEqual(events[0].proposalEventId, events[1].proposalEventId);
});
