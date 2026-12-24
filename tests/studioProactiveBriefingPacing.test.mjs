// Studio proactive briefing pacing (2026-12-24 P0-1/P1-5):
// - a native DSH compaction in flight must not be interrupted by a briefing turn
// - ALL follow-up tiers share a 30s minimum gap (the 2026-12-22 session fired
//   47 light_decision/inform briefings ~15s apart and ballooned to 588K tokens)
// - the inform cooldown is stamped even when the model resolves the item
//   in-turn via followup_resolve (previously that branch skipped the stamp)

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
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { ProactiveFollowUpStore } = require('../dist-electron/main/proactiveFollowUpStore.js');
const {
  StudioChiefOfStaffService,
  DEFAULT_FOLLOWUP_BRIEFING_MIN_GAP_MS,
  DEFAULT_INFORM_BRIEFING_COOLDOWN_MS,
} = require('../dist-electron/main/services/studioChiefOfStaffService.js');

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
    // Tolerant Windows CI cleanup (AGENTS.md §Test Discipline).
  }
}

async function createHarness(prefix = 'idbots-studio-pacing-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const sqliteStore = await SqliteStore.create(dir);
  const db = sqliteStore.getDatabase();
  const saveDb = sqliteStore.getSaveFunction();
  const decisionStore = new StudioDecisionQueueStore(db, saveDb);
  const followUpStore = new ProactiveFollowUpStore(db, saveDb);
  const studioSessionId = 'studio-pacing-main';
  const messages = [];
  const startedPrompts = [];
  const runnerState = { compacting: false, autoResolvePresenting: false };
  let nowMs = Date.parse('2026-12-22T12:00:00.000Z');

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
    followUpStore: () => followUpStore,
    coworkStore: () => ({
      getSession: (sid) => (sid === studioSessionId ? sessionObj : null),
      listSessions: () => [sessionObj],
      findLatestAssistantStudioSessionForMetabot: () => sessionObj,
      createSession: () => sessionObj,
      updateSession: () => {},
      addMessage: (_sid, msg) => {
        const full = { id: `m_${messages.length + 1}`, timestamp: nowMs, ...msg };
        messages.push(full);
        return full;
      },
    }),
    coworkRunner: () => ({
      isSessionActive: () => false,
      isSessionCompacting: () => runnerState.compacting,
      startSession: async (_sid, prompt) => {
        startedPrompts.push(prompt);
        if (runnerState.autoResolvePresenting) {
          const presenting = followUpStore.getPresenting(1);
          if (presenting) {
            followUpStore.resolve(presenting.id, 'handled in-turn by the model', {
              atIso: new Date(nowMs).toISOString(),
            });
          }
        }
      },
    }),
    resolveTwinMetabotId: () => 1,
    resolveTwinWorkspace: () => dir,
    getAppLanguage: () => 'zh',
    getPreferredStudioSessionId: () => studioSessionId,
    now: () => nowMs,
  });

  const iso = (ms) => new Date(ms).toISOString();
  return {
    dir,
    sqliteStore,
    decisionStore,
    followUpStore,
    studioSessionId,
    messages,
    startedPrompts,
    runnerState,
    cos,
    iso,
    getNow: () => nowMs,
    setNow: (ms) => {
      nowMs = ms;
    },
  };
}

test('all proactive follow-up tiers share the 30s minimum gap', async () => {
  assert.equal(DEFAULT_FOLLOWUP_BRIEFING_MIN_GAP_MS, 30_000);
  const h = await createHarness('idbots-pacing-gap-');
  try {
    const t0 = h.getNow();
    const first = h.followUpStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'pfu:gap-decision-1',
      canonicalKey: 'pfu:gap-decision-1',
      sourceDomain: 'scheduled_task',
      tier: 'light_decision',
      reportingGranularity: 'immediate',
      title: '巡检发现节点异常',
      summary: '需要决定是否重试',
      question: '是否重试？',
      priority: 60,
    }, { nowMs: t0 }).item;
    const second = h.followUpStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'pfu:gap-decision-2',
      canonicalKey: 'pfu:gap-decision-2',
      sourceDomain: 'scheduled_task',
      tier: 'light_decision',
      reportingGranularity: 'immediate',
      title: '第二个待拍板提议',
      summary: '另一个异常',
      question: '是否处理？',
      priority: 60,
    }, { nowMs: t0 + 100 }).item;

    const tick1 = await h.cos.runHeartbeatTick(t0);
    assert.equal(tick1.presentedFollowUpId, first.id);
    assert.equal(h.startedPrompts.length, 1);

    // Owner answered; a second actionable light_decision item is waiting.
    h.followUpStore.resolve(first.id, 'approved', { atIso: h.iso(t0 + 1_000) });

    h.setNow(t0 + 5_000);
    const blocked = await h.cos.runHeartbeatTick(t0 + 5_000);
    assert.equal(blocked.presentedFollowUpId ?? null, null, 'second briefing is held inside the 30s gap');
    assert.equal(h.followUpStore.getById(second.id)?.status, 'queued');
    assert.equal(h.startedPrompts.length, 1);

    h.setNow(t0 + 30_000);
    const tick2 = await h.cos.runHeartbeatTick(t0 + 30_000);
    assert.equal(tick2.presentedFollowUpId, second.id, 'second briefing fires once the gap elapses');
    assert.equal(h.startedPrompts.length, 2);
  } finally {
    disposeTempStore(h.sqliteStore, h.dir);
  }
});

test('inform cooldown is stamped even when the model resolves the item in-turn', async () => {
  assert.equal(DEFAULT_INFORM_BRIEFING_COOLDOWN_MS, 2 * 60_000);
  const h = await createHarness('idbots-pacing-inform-');
  try {
    const t0 = h.getNow();
    h.runnerState.autoResolvePresenting = true;
    const informA = h.followUpStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'pfu:inform-auto-1',
      canonicalKey: 'pfu:inform-auto-1',
      sourceDomain: 'autonomous_ops',
      tier: 'inform',
      reportingGranularity: 'immediate',
      title: '夜间巩固完成',
      summary: '归档 3 条长期记忆',
      priority: 10,
    }, { nowMs: t0 }).item;

    const tickA = await h.cos.runHeartbeatTick(t0);
    assert.equal(tickA.presentedFollowUpId ?? null, null, 'in-turn resolved inform does not stay presenting');
    assert.equal(h.followUpStore.getById(informA.id)?.status, 'resolved');
    assert.equal(h.startedPrompts.length, 1);

    h.runnerState.autoResolvePresenting = false;
    const informB = h.followUpStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'pfu:inform-auto-2',
      canonicalKey: 'pfu:inform-auto-2',
      sourceDomain: 'autonomous_ops',
      tier: 'inform',
      reportingGranularity: 'immediate',
      title: '第二条低优通知',
      summary: '常规巡检完成',
      priority: 10,
    }, { nowMs: t0 + 10_000 }).item;

    // 40s later: the 30s all-tier gap has elapsed, but the 2-minute inform
    // cooldown must still hold the next inform because the first turn stamped it.
    h.setNow(t0 + 40_000);
    const held = await h.cos.runHeartbeatTick(t0 + 40_000);
    assert.equal(held.presentedFollowUpId ?? null, null, 'inform cooldown holds the next FYI');
    assert.equal(h.followUpStore.getById(informB.id)?.status, 'queued');
    assert.equal(h.startedPrompts.length, 1);

    h.setNow(t0 + 119_999);
    const stillHeld = await h.cos.runHeartbeatTick(t0 + 119_999);
    assert.equal(stillHeld.presentedFollowUpId ?? null, null);
    assert.equal(h.followUpStore.getById(informB.id)?.status, 'queued');

    h.setNow(t0 + 120_000);
    const tickB = await h.cos.runHeartbeatTick(t0 + 120_000);
    assert.equal(tickB.presentedFollowUpId, informB.id, 'inform resumes once the 2-minute cooldown elapses');
    assert.equal(h.startedPrompts.length, 2);
  } finally {
    disposeTempStore(h.sqliteStore, h.dir);
  }
});

test('an in-flight native compaction blocks both follow-up and decision briefings', async () => {
  const h = await createHarness('idbots-pacing-compact-');
  try {
    const t0 = h.getNow();
    const followUp = h.followUpStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'pfu:compact-blocked',
      canonicalKey: 'pfu:compact-blocked',
      sourceDomain: 'scheduled_task',
      tier: 'light_decision',
      reportingGranularity: 'immediate',
      title: '压缩期间的待拍板项',
      summary: '等待压缩结束再播报',
      question: '是否继续？',
      priority: 50,
    }, { nowMs: t0 }).item;

    h.runnerState.compacting = true;
    const blockedTick = await h.cos.runHeartbeatTick(t0);
    assert.equal(blockedTick.presentedFollowUpId ?? null, null, 'follow-up briefing is skipped while compacting');
    assert.equal(h.followUpStore.getPresenting(1), null);
    assert.equal(h.followUpStore.getById(followUp.id)?.status, 'queued');
    assert.equal(h.startedPrompts.length, 0);

    h.runnerState.compacting = false;
    const delivered = await h.cos.runHeartbeatTick(t0);
    assert.equal(delivered.presentedFollowUpId, followUp.id, 'follow-up fires after compaction settles');
    assert.equal(h.startedPrompts.length, 1);
    h.followUpStore.resolve(followUp.id, 'approved', { atIso: h.iso(t0 + 100) });

    const decision = h.decisionStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'dec:compact-blocked',
      kind: 'stage_acceptance',
      title: '压缩期间的验收卡',
      question: '是否通过？',
      progressSummary: '已完成',
      recommendation: '建议通过',
      priority: 100,
      originStudioSessionId: h.studioSessionId,
    }, h.iso(t0 + 200)).item;

    h.runnerState.compacting = true;
    h.setNow(t0 + 1_000);
    const decisionBlocked = await h.cos.runHeartbeatTick(t0 + 1_000);
    assert.equal(decisionBlocked.presentedItemId ?? null, null, 'decision candidate is skipped while compacting');
    assert.equal(h.decisionStore.getPresenting(1), null);
    assert.equal(h.decisionStore.getById(decision.id)?.status, 'queued');
    assert.equal(h.startedPrompts.length, 1);

    h.runnerState.compacting = false;
    h.setNow(t0 + 2_000);
    const decisionDelivered = await h.cos.runHeartbeatTick(t0 + 2_000);
    assert.equal(decisionDelivered.presentedItemId, decision.id, 'decision presents after compaction settles');
    assert.equal(h.decisionStore.getPresenting(1)?.id, decision.id);
    assert.equal(h.startedPrompts.length, 2);
  } finally {
    disposeTempStore(h.sqliteStore, h.dir);
  }
});
