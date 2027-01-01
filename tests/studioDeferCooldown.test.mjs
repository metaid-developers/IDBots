import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';

const require = Module.createRequire(import.meta.url);
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') {
    return {
      app: {
        isPackaged: false,
        getAppPath: () => process.cwd(),
        getPath: () => process.cwd(),
        getPreferredSystemLanguages: () => ['zh-CN'],
        getLocale: () => 'zh-CN',
      },
    };
  }
  return originalLoad.apply(this, arguments);
};

const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const {
  StudioDecisionQueueStore,
  DEFAULT_STUDIO_DECISION_DEFER_COOLDOWN_MS,
  inStudioFocus,
} = require('../dist-electron/main/studioDecisionQueueStore.js');
const { StudioChiefOfStaffService } = require('../dist-electron/main/services/studioChiefOfStaffService.js');

Module._load = originalLoad;

function disposeTempStore(sqliteStore, dir) {
  try {
    sqliteStore?.close?.();
  } catch {
    // Ignore close errors.
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Tolerant cleanup.
  }
}

async function createHarness(prefix = 'idbots-defer-cooldown-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const sqliteStore = await SqliteStore.create(dir);
  const db = sqliteStore.getDatabase();
  const saveDb = sqliteStore.getSaveFunction();
  const decisionStore = new StudioDecisionQueueStore(db, saveDb);
  const studioSessionId = 'studio-main';
  let nowMs = Date.parse('2027-01-01T00:00:00.000Z');
  let lastOwnerMessageAtMs = null;
  let sessionActive = false;
  let onStartSession = null;
  const messages = [];
  const projections = [];
  const startedPrompts = [];

  const sessionObj = {
    id: studioSessionId,
    title: 'Studio',
    sessionType: 'browser',
    assistantMode: true,
    metabotId: 1,
    status: 'idle',
    cwd: dir,
    messages,
  };

  const cos = new StudioChiefOfStaffService({
    decisionQueueStore: () => decisionStore,
    coworkStore: () => ({
      getSession: (sid) => (sid === studioSessionId ? sessionObj : null),
      getSessionWithoutMessages: (sid) => (sid === studioSessionId ? sessionObj : null),
      listSessions: () => [sessionObj],
      findLatestAssistantStudioSessionForMetabot: () => sessionObj,
      createSession: () => sessionObj,
      updateSession: () => {},
      addMessage: (_sid, msg) => {
        const full = { id: `m_${messages.length + 1}`, timestamp: nowMs, ...msg };
        messages.push(full);
        return full;
      },
      getSessionEngagement: () => ({ lastOwnerMessageAtMs, lastAssistantMessageAtMs: null }),
    }),
    coworkRunner: () => ({
      isSessionActive: () => sessionActive,
      isSessionCompacting: () => false,
      startSession: async (_sid, prompt) => {
        startedPrompts.push(prompt);
        if (onStartSession) {
          await onStartSession(prompt);
        }
      },
    }),
    projectShowcaseHtml: async (input) => {
      projections.push({ ...input, atMs: nowMs });
    },
    resolveTwinMetabotId: () => 1,
    resolveTwinWorkspace: () => dir,
    getAppLanguage: () => 'zh',
    getPreferredStudioSessionId: () => studioSessionId,
    now: () => nowMs,
  });

  return {
    dir,
    sqliteStore,
    db,
    saveDb,
    decisionStore,
    studioSessionId,
    projections,
    startedPrompts,
    cos,
    getNow: () => nowMs,
    setNow: (ms) => { nowMs = ms; },
    setOwnerTurnAt: (ms) => { lastOwnerMessageAtMs = ms; },
    setSessionActive: (active) => { sessionActive = active; },
    setOnStartSession: (fn) => { onStartSession = fn; },
  };
}

test('Branch 1: an in-flight briefing projection does not land on the right screen if deferred or preempted before completion', async () => {
  const h = await createHarness('idbots-defer-inflight-');
  try {
    const t0 = h.getNow();
    const cardA = h.decisionStore.enqueue({
      dedupeKey: 'review:inflight-defer',
      twinMetabotId: 1,
      originStudioSessionId: h.studioSessionId,
      kind: 'acceptance',
      title: '待验收卡 A',
      backgroundSummary: '已完成初稿',
      progressSummary: '待主人拍板',
      question: '是否验收通过？',
      recommendation: '通过',
      nextStep: '结项',
    }, new Date(t0).toISOString()).item;

    // Simulate owner switching topic and Twin deferring the card while the
    // proactive briefing turn is still running.
    h.setOnStartSession(async () => {
      h.setNow(t0 + 2_000);
      h.decisionStore.deferPresenting(cardA.id, new Date(h.getNow()).toISOString(), {
        toBack: true,
        cooldownMs: DEFAULT_STUDIO_DECISION_DEFER_COOLDOWN_MS,
        parked: true,
        deferredSessionId: h.studioSessionId,
      });
    });

    const tick1 = await h.cos.runHeartbeatTick(t0);
    assert.equal(tick1.presentedItemId, null);
    assert.equal(h.projections.length, 0, 'deferred in-flight briefing must not project onto right screen');
    assert.equal(h.decisionStore.listOpen(1).some((item) => item.id === cardA.id), true, 'card stays visible in Notification Center');

    // Second scenario: a newer owner turn arrives mid-briefing (before defer even runs).
    const t2 = t0 + 10_000;
    h.setNow(t2);
    const cardB = h.decisionStore.enqueue({
      dedupeKey: 'review:inflight-owner-preempt',
      twinMetabotId: 1,
      originStudioSessionId: h.studioSessionId,
      kind: 'acceptance',
      title: '待验收卡 B',
      backgroundSummary: '已完成初稿',
      progressSummary: '待主人拍板',
      question: '是否验收通过？',
      recommendation: '通过',
      nextStep: '结项',
    }, new Date(t2).toISOString()).item;

    h.setOnStartSession(async () => {
      h.setNow(t2 + 1_500);
      h.setOwnerTurnAt(t2 + 1_000);
    });

    await h.cos.runHeartbeatTick(t2);
    assert.equal(h.projections.length, 0, 'owner message arriving mid-briefing must block late showcase projection');
    assert.equal(h.decisionStore.listOpen(1).some((item) => item.id === cardB.id), true);
  } finally {
    disposeTempStore(h.sqliteStore, h.dir);
  }
});

test('Branch 2: deferred unchanged card stays in Notification Center and is not re-selected during cooldown or while parked', async () => {
  const h = await createHarness('idbots-defer-cooldown-reselect-');
  try {
    const t0 = h.getNow();
    const card = h.decisionStore.enqueue({
      dedupeKey: 'review:unchanged-card',
      twinMetabotId: 1,
      originStudioSessionId: h.studioSessionId,
      kind: 'acceptance',
      title: '待验收卡（无变化）',
      backgroundSummary: '初版已提交',
      progressSummary: '等待验收',
      question: '是否验收通过？',
      recommendation: '通过',
      nextStep: '归档',
    }, new Date(t0).toISOString()).item;

    // Initial presentation lands once.
    const first = await h.cos.runHeartbeatTick(t0);
    assert.equal(first.presentedItemId, card.id);
    assert.equal(h.projections.length, 1);

    // 1 minute later, Twin defers card for an unrelated topic (even without a newer ownerTurnAt).
    const deferAt = t0 + 60_000;
    h.setNow(deferAt);
    const deferred = h.decisionStore.deferPresenting(card.id, new Date(deferAt).toISOString(), {
      toBack: true,
      cooldownMs: DEFAULT_STUDIO_DECISION_DEFER_COOLDOWN_MS,
      parked: true,
      deferredSessionId: h.studioSessionId,
    });
    assert.equal(deferred?.status, 'queued');
    assert.equal(deferred?.deferredAt, new Date(deferAt).toISOString());
    assert.equal(
      deferred?.deferUntil,
      new Date(deferAt + DEFAULT_STUDIO_DECISION_DEFER_COOLDOWN_MS).toISOString(),
    );

    // 10s later (past 8s idle debounce) and 60s later (inside cooldown): must NOT re-project.
    for (const deltaMs of [10_000, 60_000, 15 * 60_000, DEFAULT_STUDIO_DECISION_DEFER_COOLDOWN_MS + 60_000]) {
      h.setNow(deferAt + deltaMs);
      const tick = await h.cos.runHeartbeatTick(deferAt + deltaMs);
      assert.equal(tick.presentedItemId, null, `unchanged parked card must not re-select at +${deltaMs}ms`);
      assert.equal(h.projections.length, 1);
    }

    // Card remains manually openable in Notification Center (`listOpen`).
    assert.deepEqual(h.decisionStore.listOpen(1).map((item) => item.id), [card.id]);

    // Identical dedupe retry must NOT reset defer state or wake the unchanged card.
    const retryAt = deferAt + 2 * 60_000;
    h.setNow(retryAt);
    const unchangedRetry = h.decisionStore.enqueue({
      dedupeKey: 'review:unchanged-card',
      twinMetabotId: 1,
      originStudioSessionId: h.studioSessionId,
      kind: 'acceptance',
      title: '待验收卡（无变化）',
      backgroundSummary: '初版已提交',
      progressSummary: '等待验收',
      question: '是否验收通过？',
      recommendation: '通过',
      nextStep: '归档',
    }, new Date(retryAt).toISOString());
    assert.equal(unchangedRetry.reused, true);
    assert.equal(unchangedRetry.item.deferredAt, deferred?.deferredAt);
    assert.equal(unchangedRetry.item.deferUntil, deferred?.deferUntil);
    const afterRetryTick = await h.cos.runHeartbeatTick(retryAt + 10_000);
    assert.equal(afterRetryTick.presentedItemId, null);
    assert.equal(h.projections.length, 1);

    // A fresh unrelated card is NOT starved while the old card is parked.
    const freshAt = retryAt + 20_000;
    h.setNow(freshAt);
    const fresh = h.decisionStore.enqueue({
      dedupeKey: 'review:fresh-card',
      twinMetabotId: 1,
      originStudioSessionId: h.studioSessionId,
      kind: 'decision',
      title: '新话题产生的待拍板卡',
      backgroundSummary: '刚完成',
      progressSummary: '待确认',
      question: '选 A 还是 B？',
      recommendation: 'A',
      nextStep: '继续',
    }, new Date(freshAt).toISOString()).item;

    const freshTick = await h.cos.runHeartbeatTick(freshAt);
    assert.equal(freshTick.presentedItemId, fresh.id, 'fresh card must not be starved by a parked card');
    assert.equal(h.projections.length, 2);
    h.decisionStore.resolve(fresh.id, '选 A', new Date(freshAt + 5_000).toISOString());

    // Substantive content update on the deferred card clears parking/cooldown so the new revision can present.
    const revisedAt = freshAt + 10_000;
    h.setNow(revisedAt);
    const revised = h.decisionStore.enqueue({
      dedupeKey: 'review:unchanged-card',
      twinMetabotId: 1,
      originStudioSessionId: h.studioSessionId,
      kind: 'acceptance',
      title: '待验收卡（v2 已修订）',
      backgroundSummary: '初版已提交',
      progressSummary: 'Worker 已按反馈提交 v2',
      question: '是否验收 v2？',
      recommendation: '通过 v2',
      nextStep: '归档',
    }, new Date(revisedAt).toISOString());
    assert.equal(revised.reused, true);
    assert.equal(revised.item.deferredAt, null);
    assert.equal(revised.item.deferUntil, null);

    const revisedTick = await h.cos.runHeartbeatTick(revisedAt);
    assert.equal(revisedTick.presentedItemId, card.id, 'substantively updated card becomes eligible again');
    assert.equal(h.projections.length, 3);
  } finally {
    disposeTempStore(h.sqliteStore, h.dir);
  }
});

test('inStudioFocus blocks deferred cross-session origin cards and non-acceptance kinds without breaking legacy callers', async () => {
  const h = await createHarness('idbots-defer-cross-origin-');
  try {
    const t0 = h.getNow();
    // Card originated in an older Studio session, then presented and deferred in studio-main.
    const crossOrigin = h.decisionStore.enqueue({
      dedupeKey: 'review:cross-origin',
      twinMetabotId: 1,
      originStudioSessionId: 'studio-older-session',
      kind: 'acceptance',
      title: '旧会话入队的验收卡',
      backgroundSummary: '来自旧会话',
      progressSummary: '待验收',
      question: '是否通过？',
      recommendation: '通过',
      nextStep: '关闭',
    }, new Date(t0).toISOString()).item;

    const claimed = h.decisionStore.claimNextForPresentation(1, h.studioSessionId, new Date(t0).toISOString());
    assert.equal(claimed?.id, crossOrigin.id);

    // Even a plain defer (without explicit cooldownMs) must respect ownerTurnAt in studio-main
    // instead of short-circuiting on originStudioSessionId !== sessionId.
    const plainDeferred = h.decisionStore.deferPresenting(crossOrigin.id, new Date(t0 + 5_000).toISOString());
    assert.equal(
      inStudioFocus(plainDeferred, h.studioSessionId, { ownerTurnAt: t0 + 1_000, nowMs: t0 + 10_000 }),
      false,
      'cross-origin card already presented in current session must respect ownerTurnAt',
    );
    assert.equal(
      h.decisionStore.peekNextForPresentation(1, h.studioSessionId, { ownerTurnAt: t0 + 1_000, nowMs: t0 + 10_000 }),
      null,
    );

    // Non-acceptance card (blocker) explicitly deferred also honors cooldown & parking.
    const blocker = h.decisionStore.enqueue({
      dedupeKey: 'blocker:explicit-defer',
      twinMetabotId: 1,
      originStudioSessionId: h.studioSessionId,
      kind: 'blocker',
      title: '阻塞项',
      backgroundSummary: '缺少权限',
      progressSummary: '等待处理',
      question: '是否授权？',
      recommendation: '授权',
      nextStep: '继续',
    }, new Date(t0 + 20_000).toISOString()).item;

    const claimedBlocker = h.decisionStore.claimNextForPresentation(
      1,
      h.studioSessionId,
      new Date(t0 + 20_000).toISOString(),
      { ownerTurnAt: t0 + 1_000, nowMs: t0 + 20_000 },
    );
    assert.equal(claimedBlocker?.id, blocker.id);

    const deferredBlocker = h.decisionStore.deferPresenting(
      blocker.id,
      new Date(t0 + 25_000).toISOString(),
      {
        toBack: true,
        cooldownMs: DEFAULT_STUDIO_DECISION_DEFER_COOLDOWN_MS,
        parked: true,
        deferredSessionId: h.studioSessionId,
      },
    );
    assert.equal(
      inStudioFocus(deferredBlocker, h.studioSessionId, { nowMs: t0 + 35_000 }),
      false,
      'explicitly deferred blocker stays suppressed during cooldown',
    );
    // Omitting focus preserves legacy direct store lookup (DC-60 contract).
    assert.equal(inStudioFocus(deferredBlocker, h.studioSessionId), true);
  } finally {
    disposeTempStore(h.sqliteStore, h.dir);
  }
});

test('StudioDecisionQueueStore migrates legacy studio_decision_queue tables lacking deferred_at/defer_until', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-defer-migrate-'));
  const sqliteStore = await SqliteStore.create(dir);
  try {
    const db = sqliteStore.getDatabase();
    const saveDb = sqliteStore.getSaveFunction();
    db.run('DROP TABLE IF EXISTS studio_decision_queue');
    db.run(`
      CREATE TABLE studio_decision_queue (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL,
        twin_metabot_id INTEGER NOT NULL,
        origin_studio_session_id TEXT,
        orchestration_task_id TEXT,
        longterm_task_id TEXT,
        longterm_subtask_id TEXT,
        kind TEXT NOT NULL DEFAULT 'decision',
        priority INTEGER NOT NULL DEFAULT 100,
        title TEXT NOT NULL,
        background_summary TEXT NOT NULL DEFAULT '',
        progress_summary TEXT NOT NULL DEFAULT '',
        question TEXT NOT NULL DEFAULT '',
        options_json TEXT NOT NULL DEFAULT '[]',
        recommendation TEXT NOT NULL DEFAULT '',
        next_step TEXT NOT NULL DEFAULT '',
        report_html_path TEXT,
        evidence_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'queued',
        presented_session_id TEXT,
        presented_at TEXT,
        resolved_at TEXT,
        resolution_note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const store = new StudioDecisionQueueStore(db, saveDb);
    const created = store.enqueue({
      dedupeKey: 'legacy:row',
      twinMetabotId: 1,
      originStudioSessionId: 'studio',
      kind: 'acceptance',
      title: 'Legacy',
      backgroundSummary: 'bg',
      progressSummary: 'prog',
      question: 'ok?',
      recommendation: 'yes',
      nextStep: 'done',
    }).item;
    assert.equal(created.deferredAt, null);
    assert.equal(created.deferUntil, null);
    store.claimNextForPresentation(1, 'studio');
    const deferred = store.deferPresenting(created.id, '2027-01-01T00:01:00.000Z', {
      toBack: true,
      cooldownMs: 60_000,
      parked: true,
      deferredSessionId: 'studio',
    });
    assert.equal(deferred?.deferredAt, '2027-01-01T00:01:00.000Z');
    assert.equal(deferred?.deferUntil, '2027-01-01T00:02:00.000Z');
  } finally {
    disposeTempStore(sqliteStore, dir);
  }
});
