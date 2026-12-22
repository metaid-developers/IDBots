import test from 'node:test';
import assert from 'node:assert/strict';
import {
  notificationCenterPath,
  notificationTargetPath,
  openNotificationResilient,
  parseMobileAppRoute,
  resolveNotificationDeepLink,
  sanitizeMobileReturnPath,
} from '../src/mobile/app/notifications/notificationRoutes';
import type {
  OpenNotificationDeps,
  ResolveNotificationDeepLinkDeps,
} from '../src/mobile/app/notifications/notificationRoutes';
import type {
  AgentNotification,
  AgentNotificationTarget,
} from '../src/renderer/types/notification';
import {
  safeFetchUnreadNotificationCount,
  safeReconcileSessionNotifications,
} from '../src/mobile/app/hooks/useNotifications';
import { createMobileMockBridge } from '../src/mobile/bridge/mockBridge';

test('notification routes round-trip session, task, scheduled run, and notification center targets', () => {
  assert.equal(notificationCenterPath('cowork:session-1:completed:123'), '/app/notifications/cowork%3Asession-1%3Acompleted%3A123');
  assert.deepEqual(parseMobileAppRoute('/app/notifications/cowork%3Asession-1%3Acompleted%3A123'), {
    kind: 'notification', eventId: 'cowork:session-1:completed:123',
  });
  assert.deepEqual(parseMobileAppRoute('/app/sessions/session-1'), { kind: 'session', sessionId: 'session-1' });
  assert.deepEqual(parseMobileAppRoute('/app/tasks/task-1'), { kind: 'task', taskId: 'task-1' });
  assert.deepEqual(parseMobileAppRoute('/app/scheduled/task-1/runs/run-1'), {
    kind: 'scheduled_run', taskId: 'task-1', runId: 'run-1',
  });
  assert.equal(notificationTargetPath({ kind: 'scheduled_run', taskId: 'task-1', runId: 'run-1', sessionId: null }), '/app/scheduled/task-1/runs/run-1');
  assert.deepEqual(parseMobileAppRoute('/app/notifications'), { kind: 'notifications' });
  assert.deepEqual(parseMobileAppRoute('/app/'), { kind: 'root' });
});

test('automation notification routes preserve the Bot, section, and run', () => {
  const target = { kind: 'bot_automation', metabotId: 7, section: 'surf', runId: 'surf-run-1' } as const;
  assert.equal(notificationTargetPath(target), '/app/bots/7/automation?section=surf&runId=surf-run-1');
  assert.deepEqual(parseMobileAppRoute('/app/bots/7/automation', 'section=surf&runId=surf-run-1'), target);
  assert.deepEqual(parseMobileAppRoute('/app/bots/7/automation', 'section=daily_report'), {
    kind: 'bot_automation', metabotId: 7, section: 'daily_report',
  });
});

test('login return paths stay local to the mobile app', () => {
  assert.equal(sanitizeMobileReturnPath('/app/notifications/event-1?from=push'), '/app/notifications/event-1?from=push');
  assert.equal(sanitizeMobileReturnPath('https://evil.example/'), '/app/');
  assert.equal(sanitizeMobileReturnPath('//evil.example/'), '/app/');
  assert.equal(sanitizeMobileReturnPath('/app/\\evil'), '/app/');
  assert.equal(sanitizeMobileReturnPath(undefined), '/app/');
});

test('mock notification APIs list, filter, and reconcile read state', async (t) => {
  const bridge = createMobileMockBridge();
  t.after(() => bridge.destroy());
  const api = bridge.electron.notification;

  const unread = await api.list({ unreadOnly: true });
  assert.equal(unread.success, true);
  assert.deepEqual(unread.items?.map((item) => item.eventId), ['mock-work-complete']);
  assert.equal((await api.getUnreadCount()).count, 1);

  const target = await api.get('mock-work-complete');
  assert.equal(target.success, true);
  assert.deepEqual(target.item?.target, { kind: 'session', sessionId: 'mock-session-1' });

  assert.deepEqual((await api.markRead(['mock-work-complete'])).count, 1);
  assert.equal((await api.getUnreadCount()).count, 0);
  assert.equal((await api.get('mock-work-complete')).item?.readAt !== null, true);

  const all = await api.list({ category: 'action' });
  assert.deepEqual(all.items?.map((item) => item.eventId), ['mock-permission-resolved']);
  assert.equal((await api.markAllRead()).count, 0);
});

const workNotification: AgentNotification = {
  eventId: 'cowork:session-1:completed:123',
  type: 'work.completed',
  category: 'work',
  createdAt: Date.now() - 60_000,
  metabotId: 1,
  sessionId: 'session-1',
  taskId: null,
  runId: null,
  title: 'Task completed',
  body: 'Open the session to review the result.',
  priority: 'normal',
  target: { kind: 'session', sessionId: 'session-1' },
  readAt: null,
};

function createOpenDeps(options: { markRead?: 'throw'; openTarget?: 'decline' | 'throw' } = {}): {
  calls: string[];
  deps: OpenNotificationDeps;
} {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      markRead: async () => {
        calls.push('markRead');
        if (options.markRead === 'throw') throw new Error('gateway disconnected');
      },
      openTarget: async (target: AgentNotificationTarget) => {
        calls.push(`open:${target.kind}`);
        if (options.openTarget === 'throw') throw new Error('socket hang up');
        return options.openTarget !== 'decline';
      },
      setNotificationCenterOpen: (open) => {
        calls.push(`center:${open}`);
      },
      pushTargetPath: (path) => {
        calls.push(`push:${path}`);
      },
      restoreCenterPath: (path) => {
        calls.push(`restore:${path}`);
      },
    },
  };
}

test('opening an unread notification survives a failed read receipt and still routes to its target', async () => {
  const { calls, deps } = createOpenDeps({ markRead: 'throw' });
  const opened = await openNotificationResilient(workNotification, deps);
  assert.equal(opened, true);
  assert.deepEqual(calls, ['markRead', 'center:false', 'push:/app/sessions/session-1', 'open:session']);
});

test('a declined or failing target restores the notification center route without throwing', async () => {
  for (const openTarget of ['decline', 'throw'] as const) {
    const { calls, deps } = createOpenDeps({ openTarget });
    const opened = await openNotificationResilient({ ...workNotification, readAt: 123 }, deps);
    assert.equal(opened, false, openTarget);
    assert.deepEqual(calls, [
      'center:false',
      'push:/app/sessions/session-1',
      `open:${workNotification.target.kind}`,
      'center:true',
      `restore:${notificationCenterPath(workNotification.eventId)}`,
    ]);
  }
});

test('notification deep links fall back to the center when the lookup or the open fails', async () => {
  const opened = await resolveNotificationDeepLink(workNotification.eventId, {
    getNotification: async () => ({ success: true, item: workNotification }),
    openNotification: async () => true,
    openNotificationCenter: () => assert.fail('the center must stay closed when the target opens'),
  });
  assert.equal(opened, true);

  const fallbacks: ResolveNotificationDeepLinkDeps[] = [
    {
      getNotification: async () => { throw new Error('gateway disconnected'); },
      openNotification: async () => assert.fail('a failed lookup must not try to open a target'),
      openNotificationCenter: () => {},
    },
    {
      getNotification: async () => ({ success: false }),
      openNotification: async () => assert.fail('a missing notification must not try to open a target'),
      openNotificationCenter: () => {},
    },
    {
      getNotification: async () => null,
      openNotification: async () => assert.fail('a bridge without a gateway must not try to open a target'),
      openNotificationCenter: () => {},
    },
    {
      getNotification: async () => ({ success: true, item: workNotification }),
      openNotification: async () => { throw new Error('socket hang up'); },
      openNotificationCenter: () => {},
    },
  ];
  for (const fallback of fallbacks) {
    let centerOpened = 0;
    const result = await resolveNotificationDeepLink(workNotification.eventId, {
      ...fallback,
      openNotificationCenter: () => { centerOpened += 1; },
    });
    assert.equal(result, false);
    assert.equal(centerOpened, 1);
  }
});

test('unread badge and session read-through helpers tolerate gateway disconnects', async () => {
  const disconnect = async (): Promise<never> => { throw new Error('gateway disconnected'); };

  assert.equal(await safeFetchUnreadNotificationCount({
    allowBootstrap: false,
    hasBootstrapSnapshot: () => false,
    awaitBootstrapSnapshot: disconnect,
    getUnreadCount: disconnect,
  }), null, 'a dropped gateway leaves the last known badge untouched');

  let countCalls = 0;
  assert.equal(await safeFetchUnreadNotificationCount({
    allowBootstrap: true,
    hasBootstrapSnapshot: () => true,
    awaitBootstrapSnapshot: async () => ({ unreadNotificationCount: 4 }),
    getUnreadCount: async () => { countCalls += 1; return { success: true, count: 9 }; },
  }), 4, 'a pending bootstrap snapshot answers before the IPC round-trip');
  assert.equal(countCalls, 0);

  assert.equal(await safeFetchUnreadNotificationCount({
    allowBootstrap: true,
    hasBootstrapSnapshot: () => false,
    awaitBootstrapSnapshot: async () => null,
    getUnreadCount: async () => ({ success: true, count: 7 }),
  }), 7);

  const unreadOpenSession: AgentNotification = { ...workNotification, eventId: 'cowork:session-1:completed:456' };
  const otherSession: AgentNotification = {
    ...workNotification,
    eventId: 'cowork:session-2:completed:789',
    target: { kind: 'session', sessionId: 'session-2' },
  };

  assert.equal(await safeReconcileSessionNotifications('session-1', {
    list: disconnect,
    markRead: async () => assert.fail('a failed list must not mark anything read'),
  }), 0);

  let marked: string[][] = [];
  assert.equal(await safeReconcileSessionNotifications('session-1', {
    list: async () => ({ success: true, items: [otherSession] }),
    markRead: async (eventIds) => { marked.push(eventIds); },
  }), 0, 'notifications for other sessions stay unread');
  assert.deepEqual(marked, []);

  marked = [];
  assert.equal(await safeReconcileSessionNotifications('session-1', {
    list: async () => ({ success: true, items: [otherSession, unreadOpenSession] }),
    markRead: async (eventIds) => { marked.push(eventIds); },
  }), 1);
  assert.deepEqual(marked, [['cowork:session-1:completed:456']]);

  assert.equal(await safeReconcileSessionNotifications('session-1', {
    list: async () => ({ success: true, items: [unreadOpenSession] }),
    markRead: disconnect,
  }), 0, 'a failed markRead must not reject');
});
