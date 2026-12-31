import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';

const require = Module.createRequire(import.meta.url);

function loadModuleWithMockedElectron(modulePath, language = 'en') {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: {
          isPackaged: false,
          getAppPath: () => process.cwd(),
          getPath: () => process.cwd(),
          getPreferredSystemLanguages: () => [language === 'zh' ? 'zh-CN' : 'en-US'],
          getLocale: () => (language === 'zh' ? 'zh-CN' : 'en-US'),
        },
      };
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module._load = originalLoad;
  }
}

const { SqliteStore } = loadModuleWithMockedElectron('../dist-electron/main/sqliteStore.js');
const {
  StudioDecisionQueueStore,
  isStudioDecisionAutoFallbackDedupeKey,
} = loadModuleWithMockedElectron('../dist-electron/main/studioDecisionQueueStore.js');
const { ProactiveFollowUpStore } = loadModuleWithMockedElectron('../dist-electron/main/proactiveFollowUpStore.js');
const {
  StudioChiefOfStaffService,
  FOLLOWUP_YIELD_TO_DECISION_SILENCE_MS,
  buildProactiveBriefingPrompt,
  buildSupervisionPrompt,
  classifyStudioDecisionResolutionIntent,
} = loadModuleWithMockedElectron('../dist-electron/main/services/studioChiefOfStaffService.js');
const { buildStudioDecisionReportHtml } = loadModuleWithMockedElectron('../dist-electron/main/libs/studioDecisionReportHtml.js');
const { buildStudioChiefOfStaffAgentTools } = loadModuleWithMockedElectron('../dist-electron/main/libs/studioChiefOfStaffAgentTools.js');
const { buildLongTermTaskAgentTools } = loadModuleWithMockedElectron('../dist-electron/main/libs/longTermTaskAgentTools.js');
const { LongTermTaskStore } = loadModuleWithMockedElectron('../dist-electron/main/longTermTaskStore.js');
const { formatActiveTasksRadarPromptBlock } = loadModuleWithMockedElectron('../dist-electron/main/services/taskHeartbeatRadar.js');
const { setAppLanguageStoreGetter } = loadModuleWithMockedElectron('../dist-electron/main/libs/appLanguage.js');
const { buildProjectorModePrompt } = loadModuleWithMockedElectron('../dist-electron/main/libs/assistantModePrompt.js');

// Minimal valid 1x1 transparent PNG (67 bytes).
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function disposeTempStore(sqliteStore, dir) {
  try { sqliteStore?.close?.(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

async function createSqliteHarness(prefix = 'idbots-studio-opt-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const sqliteStore = await SqliteStore.create(dir);
  return {
    dir,
    sqliteStore,
    db: sqliteStore.getDatabase(),
    saveDb: sqliteStore.getSaveFunction(),
  };
}

function makeFakeToolFactory() {
  const handlers = new Map();
  const tool = (name, _description, _schema, handler) => {
    handlers.set(name, handler);
    return { name, handler };
  };
  return { tool, handlers };
}

test('DC-58: an old unbound approval remains repairable without hijacking a new Studio turn', async t => {
  const { dir, sqliteStore, db, saveDb } = await createSqliteHarness();
  t.after(() => disposeTempStore(sqliteStore, dir));
  const queue = new StudioDecisionQueueStore(db, saveDb);
  const studio = { id: 'studio', sessionType: 'browser', assistantMode: true, metabotId: 1,
    title: 'Studio', status: 'idle', updatedAt: Date.now(), messages: [] };
  const prompts = [];
  const cos = new StudioChiefOfStaffService({
    decisionQueueStore: () => queue,
    coworkStore: () => ({
      getSession: sid => sid === studio.id ? studio : null, listSessions: () => [studio],
      updateSession() {}, addMessage: () => ({ id: 'msg' }),
    }),
    coworkRunner: () => ({ isSessionActive: () => false, startSession: async (_sid, prompt) => prompts.push(prompt) }),
    resolveTwinMetabotId: () => 1, resolveTwinWorkspace: () => dir, emitLog() {},
    getAppLanguage: () => 'en', projectShowcaseHtml: async () => {},
  });
  const card = {
    twinMetabotId: 1, kind: 'acceptance', longtermTaskId: 'old', longtermSubtaskId: 's1',
    title: 'Old draft', question: 'Accept this draft?', recommendation: 'Accept', dedupeKey: 'old-review',
    originStudioSessionId: studio.id, priority: 0,
  };
  const old = queue.enqueue(card).item;
  queue.claimNextForPresentation(1, studio.id);
  db.run("UPDATE studio_decision_queue SET options_json=?, recommendation='A · 一并验收' WHERE id=?",
    [JSON.stringify([{ label:'A · 一并验收', recommended:true }]), old.id]);
  studio.messages.push(
    { type:'user', content:'Help me plan', metadata:{ origin:'user' } },
    { type:'assistant', content:'Earlier plan' },
    { type:'user', content:'Briefing', metadata:{ origin:'studio_briefing', decisionQueueId:old.id } },
    { type:'assistant', content:'A · 一并验收' },
  );
  assert.match(cos.buildVolatileTurnContext(studio.id), /Earlier plan/);
  assert.equal(cos.hasPresentingBriefingForSession(studio.id), false);
  assert.equal(cos.getPresenceSnapshot().presentingItem, null);
  assert.doesNotMatch(cos.buildVolatileTurnContext(studio.id), /Old draft|一并验收|active_studio_briefing/);
  assert.equal(cos.listUnifiedInbox().counts.decisions, 0);
  const at = Date.now();
  await cos.runHeartbeatTick(at);
  await cos.runHeartbeatTick(at + 5000);
  assert.equal(queue.getById(old.id).status, 'queued');
  assert.equal(queue.listOpen(1)[0].recommendation, 'A · 一并验收');
  assert.equal(cos.getPresenceSnapshot().queuedCount, 0);
  assert.doesNotMatch(cos.buildVolatileTurnContext(studio.id), /Old draft|一并验收/);
  assert.deepEqual(prompts, []);

  const other = queue.enqueue({ ...card, dedupeKey: 'other', originStudioSessionId: 'elsewhere',
    title:'Other session', longtermTaskId:'other', longtermSubtaskId:'s3' }).item;
  assert.equal(queue.peekNextForPresentation(1, studio.id, { onlyMatchingOriginSession:true }), null);
  const next = queue.enqueue({ ...card, dedupeKey:'fresh', priority:100, title:'Fresh review',
    longtermTaskId:'new', longtermSubtaskId:'s2' }).item;
  assert.equal(queue.peekNextForPresentation(1, studio.id, { onlyMatchingOriginSession:true }).id, next.id);
  await cos.runHeartbeatTick(at + 10000);
  assert.equal(queue.getPresenting(1).id, next.id);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Fresh review/);
  assert.doesNotMatch(prompts[0], /Old draft|一并验收/);
  assert.equal(queue.getById(other.id).status, 'queued');
  assert.equal(queue.getById(old.id).status, 'queued');
  queue.cancel(other.id, 'Withdrawn');
  queue.resolve(next.id, 'Done');
  const repaired = queue.enqueue({ ...card, title:'Corrected scope', options:[{label:'Accept'}] });
  assert.equal(repaired.item.id, old.id);
  await cos.runHeartbeatTick(at + 15000);
  assert.equal(queue.getPresenting(1).id, old.id);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Corrected scope/);
  assert.doesNotMatch(prompts[1], /一并验收/);
});

test('Root Cause A: stale presenting follow-up auto-defers to back so queued Studio decision is never starved overnight', async () => {
  const { dir, sqliteStore, db, saveDb } = await createSqliteHarness('idbots-studio-rc-a-');
  try {
    const decisionStore = new StudioDecisionQueueStore(db, saveDb);
    const followUpStore = new ProactiveFollowUpStore(db, saveDb);
    const t0 = Date.parse('2026-12-02T22:34:19.000Z');
    const studioSessionId = 'studio-696cd3f8';

    // 1. Follow-up enters presenting at 22:34:19 (reproducing pfu_5308e4af).
    const pfu1 = followUpStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'pfu:old-proposal',
      sourceDomain: 'a2a',
      tier: 'task_proposal',
      reportingGranularity: 'immediate',
      title: 'Old A2A task proposal',
      summary: 'Someone pinged earlier',
      question: 'Accept this proposal?',
      priority: 100,
    }, new Date(t0).toISOString()).item;
    const pfu2 = followUpStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'pfu:newer-proposal',
      sourceDomain: 'a2a',
      tier: 'task_proposal',
      reportingGranularity: 'immediate',
      title: 'Newer A2A task proposal',
      summary: 'Newer ping',
      question: 'Take this one?',
      priority: 100,
    }, new Date(t0 + 1_000).toISOString()).item;

    const claimedPfu = followUpStore.claimNextForPresentation(1, studioSessionId, new Date(t0).toISOString());
    assert.equal(claimedPfu?.id, pfu1.id);

    // 2. Owner ignores the old follow-up and kicks off a new MetaApp cover/icon pilot.
    const messages = [
      { id: 'u1', type: 'user', content: 'Let Eleven generate pilot cover & icon images', timestamp: t0 + 60_000 },
    ];
    const projectedReports = [];
    const briefingPrompts = [];
    const cos = new StudioChiefOfStaffService({
      decisionQueueStore: () => decisionStore,
      followUpStore: () => followUpStore,
      coworkStore: () => ({
        getSession: (sid) => (sid === studioSessionId
          ? {
              id: studioSessionId,
              title: 'Studio',
              sessionType: 'browser',
              assistantMode: true,
              metabotId: 1,
              status: 'idle',
              cwd: dir,
              messages,
            }
          : null),
        listSessions: () => [
          {
            id: studioSessionId,
            title: 'Studio',
            sessionType: 'browser',
            assistantMode: true,
            metabotId: 1,
            status: 'idle',
            updatedAt: t0 + 60_000,
          },
        ],
        createSession: () => ({ id: 'sup-1' }),
        updateSession: () => {},
        addMessage: () => ({ id: 'm-1' }),
      }),
      coworkRunner: () => ({
        isSessionActive: () => false,
        continueSession: async () => {},
        startSession: async (_sid, prompt) => {
          briefingPrompts.push(prompt);
        },
      }),
      resolveTwinMetabotId: () => 1,
      resolveTwinWorkspace: () => dir,
      getAppLanguage: () => 'en',
      projectShowcaseHtml: async ({ sessionId, localPath, title }) => {
        projectedReports.push({ sessionId, filePath: localPath, title });
      },
      emitLog: () => {},
    });

    // 3. Back-office supervision enqueues the pilot decision with visual evidence at 02:29.
    const pilotImgPath = path.join(dir, 'pilot_cover_a.png');
    fs.writeFileSync(pilotImgPath, Buffer.from(PNG_1X1_BASE64, 'base64'));
    const pilotDecision = decisionStore.enqueue({
      twinMetabotId: 1,
      originStudioSessionId: studioSessionId,
      longtermTaskId: 'ltt_pilot',
      kind: 'decision',
      title: 'MetaApp cover & icon pilot A/B call',
      backgroundSummary: 'Eleven hit a failure on attempt 1',
      progressSummary: 'Verified failure logs and options',
      question: 'Choose Option A or Option B',
      options: [
        { label: 'Option A', description: 'Retry with updated prompt', recommended: true },
        { label: 'Option B', description: 'Switch visual style' },
      ],
      recommendation: 'Option A',
      nextStep: 'Re-delegate to Eleven',
      evidence: [{ kind: 'file', uri: pilotImgPath, note: 'Pilot Cover A' }],
    }, new Date(t0 + 120_000).toISOString()).item;

    // 4. Heartbeat tick unblocks the stale follow-up and delivers the pilot decision immediately.
    await cos.runHeartbeatTick(t0 + 180_000);

    const pfu1After = followUpStore.getById(pfu1.id);
    assert.equal(pfu1After.status, 'queued', 'abandoned follow-up returns to queued');
    assert.ok(pfu1After.priority > pfu2.priority, 'abandoned follow-up rotates BEHIND newer queued follow-ups');
    assert.equal(decisionStore.getById(pilotDecision.id).status, 'presenting', 'pilot decision is claimed into presenting');
    assert.equal(briefingPrompts.length, 1, 'proactive briefing turn fired for pilot decision');
    assert.match(briefingPrompts[0], /Pilot Cover A\]\(preview-file:\/\/localhost\//, 'proactive briefing prompt links visual artifact');
    assert.equal(projectedReports.length, 1, 'briefing HTML projected onto right screen');
    const projectedHtml = fs.readFileSync(projectedReports[0].filePath, 'utf8');
    assert.match(projectedHtml, /data:image\/png;base64,/, 'projected HTML embeds inline visual preview');
  } finally {
    disposeTempStore(sqliteStore, dir);
  }
});

test('Root Cause A (AFK & toBack): unanswered follow-up yields after silence threshold and abandoned decision rotates behind newer decisions', async () => {
  const { dir, sqliteStore, db, saveDb } = await createSqliteHarness('idbots-studio-rc-a2-');
  try {
    const decisionStore = new StudioDecisionQueueStore(db, saveDb);
    const followUpStore = new ProactiveFollowUpStore(db, saveDb);
    const t0 = Date.parse('2026-12-03T01:00:00.000Z');
    const studioSessionId = 'studio-afk';
    const messages = [];
    const briefingPrompts = [];

    const cos = new StudioChiefOfStaffService({
      decisionQueueStore: () => decisionStore,
      followUpStore: () => followUpStore,
      coworkStore: () => ({
        getSession: (sid) => (sid === studioSessionId
          ? {
              id: studioSessionId,
              title: 'Studio',
              sessionType: 'browser',
              assistantMode: true,
              metabotId: 1,
              status: 'idle',
              cwd: dir,
              messages,
            }
          : null),
        listSessions: () => [
          {
            id: studioSessionId,
            title: 'Studio',
            sessionType: 'browser',
            assistantMode: true,
            metabotId: 1,
            status: 'idle',
            updatedAt: t0,
          },
        ],
        createSession: () => ({ id: 'sup-2' }),
        updateSession: () => {},
        addMessage: () => ({ id: 'm-2' }),
      }),
      coworkRunner: () => ({
        isSessionActive: () => false,
        continueSession: async () => {},
        startSession: async (_sid, prompt) => {
          briefingPrompts.push(prompt);
        },
      }),
      resolveTwinMetabotId: () => 1,
      resolveTwinWorkspace: () => dir,
      getAppLanguage: () => 'en',
      projectShowcaseHtml: async () => {},
      emitLog: () => {},
    });

    // Follow-up presented while owner is asleep (0 owner messages after presentation).
    const afkPfu = followUpStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'pfu:afk',
      sourceDomain: 'a2a',
      tier: 'task_proposal',
      reportingGranularity: 'immediate',
      title: 'AFK follow-up',
      summary: 'Low-priority ping',
    }, new Date(t0).toISOString()).item;
    followUpStore.claimNextForPresentation(1, studioSessionId, new Date(t0).toISOString());

    const overnightDecision = decisionStore.enqueue({
      twinMetabotId: 1,
      originStudioSessionId: studioSessionId,
      kind: 'acceptance',
      title: 'Overnight build ready for acceptance',
      backgroundSummary: 'Completed overnight',
      progressSummary: 'All checks passed',
      question: 'Approve delivery?',
      recommendation: 'Approve',
      nextStep: 'Close task',
      priority: 100,
    }, new Date(t0 + 5 * 60_000).toISOString()).item;

    // Before the 30-minute silence threshold: do not prematurely yank the follow-up.
    await cos.runHeartbeatTick(t0 + 10 * 60_000);
    assert.equal(followUpStore.getById(afkPfu.id).status, 'presenting');
    assert.equal(decisionStore.getById(overnightDecision.id).status, 'queued');

    // Past the silence threshold: yield follow-up so the overnight decision presents.
    await cos.runHeartbeatTick(t0 + FOLLOWUP_YIELD_TO_DECISION_SILENCE_MS + 60_000);
    assert.equal(followUpStore.getById(afkPfu.id).status, 'queued');
    assert.equal(decisionStore.getById(overnightDecision.id).status, 'presenting');
    assert.equal(briefingPrompts.length, 1);

    // Now test same-session abandoned decision rotation (owner sends 2 unrelated turns while a newer decision queues).
    const presentedAt = Date.parse(decisionStore.getById(overnightDecision.id).presentedAt);
    messages.push(
      { id: 'u-a', type: 'user', content: 'Unrelated question 1', timestamp: presentedAt + 10_000 },
      { id: 'u-b', type: 'user', content: 'Unrelated question 2', timestamp: presentedAt + 20_000 },
    );
    const newerDecision = decisionStore.enqueue({
      twinMetabotId: 1,
      originStudioSessionId: studioSessionId,
      kind: 'decision',
      title: 'Newer urgent decision',
      backgroundSummary: 'Just finished',
      progressSummary: 'Ready',
      question: 'Proceed?',
      recommendation: 'Yes',
      nextStep: 'Ship',
      priority: 100,
    }, new Date(presentedAt + 25_000).toISOString()).item;

    await cos.runHeartbeatTick(presentedAt + 30_000);
    assert.equal(
      decisionStore.getById(overnightDecision.id).status,
      'queued',
      'abandoned decision deferred back to queued',
    );
    assert.ok(
      decisionStore.getById(overnightDecision.id).priority > newerDecision.priority,
      'abandoned decision rotated behind newer queued decision (not priority 0)',
    );
    assert.equal(
      decisionStore.getById(newerDecision.id).status,
      'presenting',
      'newer queued decision claimed next instead of re-claiming the abandoned one',
    );
    assert.equal(briefingPrompts.length, 2);

    // Owner-preemption default deferPresenting (without toBack) still boosts to front (<= 0).
    const preempted = decisionStore.deferPresenting(newerDecision.id, new Date(presentedAt + 40_000).toISOString());
    assert.ok(preempted.priority <= 0, 'owner-preemption defer still boosts priority to front');
  } finally {
    disposeTempStore(sqliteStore, dir);
  }
});

test('Root Cause B: ltt_wait_owner auto-fallback cards are recognized, auto-cancelled on richer enqueue, and cleaned on sibling resolution without wiping independent decisions', async () => {
  const { dir, sqliteStore, db, saveDb } = await createSqliteHarness('idbots-studio-rc-b-');
  try {
    assert.equal(isStudioDecisionAutoFallbackDedupeKey('lt_status:ltt_1:sub_1'), true);
    assert.equal(isStudioDecisionAutoFallbackDedupeKey('ltt_wait_owner:ltt_1:sub_1:waiting'), true);
    assert.equal(isStudioDecisionAutoFallbackDedupeKey('sup:ltt_1:cover-review'), false);

    const queue = new StudioDecisionQueueStore(db, saveDb);

    // 1. Fallback card enqueued first, then richer supervision briefing arrives -> fallback auto-cancelled!
    const fallbackFirst = queue.enqueue({
      dedupeKey: 'ltt_wait_owner:ltt_pilot:lts_1:waiting',
      twinMetabotId: 1,
      longtermTaskId: 'ltt_pilot',
      longtermSubtaskId: 'lts_1',
      kind: 'decision',
      title: 'Auto fallback waiting card',
      backgroundSummary: 'auto',
      progressSummary: '0 / 1',
      question: 'Waiting owner',
      recommendation: '',
      nextStep: 'Proceed',
    }).item;

    const richer = queue.enqueue({
      dedupeKey: 'sup:ltt_pilot:cover-ab',
      twinMetabotId: 1,
      longtermTaskId: 'ltt_pilot',
      longtermSubtaskId: 'lts_1',
      kind: 'decision',
      title: 'Cover A/B review with visual previews',
      backgroundSummary: 'Eleven finished both candidates',
      progressSummary: 'Verified on disk',
      question: 'Pick A or B',
      recommendation: 'A',
      nextStep: 'Finalize cover',
    }).item;

    assert.equal(queue.getById(fallbackFirst.id).status, 'cancelled', 'queued ltt_wait_owner fallback auto-cancelled when richer card enqueues');
    assert.equal(queue.getById(richer.id).status, 'queued');

    // 2. Independent sibling decision + late ltt_wait_owner fallback -> resolving richer cancels fallback, preserves sibling!
    const sibling = queue.enqueue({
      dedupeKey: 'sup:ltt_pilot:icon-review',
      twinMetabotId: 1,
      longtermTaskId: 'ltt_pilot',
      kind: 'decision',
      title: 'Icon direction review',
      backgroundSummary: 'Separate visual decision',
      progressSummary: 'Verified',
      question: 'Pick icon style',
      recommendation: 'Minimal',
      nextStep: 'Export icon',
    }).item;

    const fallbackOtherStep = queue.enqueue({
      dedupeKey: 'ltt_wait_owner:ltt_pilot:lts_2:proposed',
      twinMetabotId: 1,
      longtermTaskId: 'ltt_pilot',
      longtermSubtaskId: 'lts_2',
      kind: 'acceptance',
      title: 'Late auto fallback card',
      backgroundSummary: 'auto',
      progressSummary: '0 / 2',
      question: 'Accept?',
      recommendation: '',
      nextStep: 'Close',
    }).item;

    const fallbackLate = queue.enqueue({
      ...fallbackOtherStep,
      dedupeKey: 'ltt_wait_owner:ltt_pilot:lts_1:proposed',
      longtermSubtaskId: 'lts_1',
    }).item;

    queue.resolve(richer.id, 'Owner picked A');
    queue.cancelSiblingQueuedForTask(1, 'ltt_pilot', richer.id);

    assert.equal(queue.getById(fallbackOtherStep.id).status, 'queued', 'a different step still needs owner review');
    assert.equal(queue.getById(fallbackLate.id).status, 'cancelled', 'ltt_wait_owner fallback cancelled by cancelSiblingQueuedForTask');
    assert.equal(queue.getById(sibling.id).status, 'queued', 'independent sibling supervision decision survives intact');
  } finally {
    disposeTempStore(sqliteStore, dir);
  }
});

test('Root Cause C: decision report HTML embeds inline base64 visual thumbnails, briefing prompts inject clickable evidence links, and prompts dispel read_image illusion', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-studio-rc-c-'));
  try {
    const imgPath = path.join(tmpDir, 'cover_pilot_a.png');
    const docPath = path.join(tmpDir, 'pilot_notes.md');
    fs.writeFileSync(imgPath, Buffer.from(PNG_1X1_BASE64, 'base64'));
    fs.writeFileSync(docPath, '# Pilot notes\n');

    const item = {
      id: 'sdq_visual_1',
      dedupeKey: 'sup:visual:1',
      twinMetabotId: 1,
      originStudioSessionId: 'studio-1',
      orchestrationTaskId: null,
      longtermTaskId: 'ltt_pilot',
      longtermSubtaskId: 'lts_1',
      kind: 'decision',
      priority: 100,
      title: 'Pilot cover A/B review',
      backgroundSummary: 'Two cover options generated',
      progressSummary: 'Verified image dimensions and style',
      question: 'Which cover do you want?',
      options: [
        { label: 'Option A', description: 'Warm editorial', recommended: true },
        { label: 'Option B', description: 'Dark minimal' },
      ],
      recommendation: 'Option A',
      nextStep: 'Apply to MetaApp',
      reportHtmlPath: path.join(tmpDir, 'reports', 'pilot.html'),
      evidence: [
        { kind: 'file', uri: imgPath, note: 'Option A Cover' },
        { kind: 'file', uri: docPath, note: 'Design Notes' },
      ],
      status: 'presenting',
      presentedSessionId: 'studio-1',
      presentedAt: new Date().toISOString(),
      resolvedAt: null,
      resolutionNote: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const html = buildStudioDecisionReportHtml({ item, language: 'en' });
    assert.match(html, /data:image\/png;base64,/, 'HTML report embeds existing image as inline base64 data URI');
    assert.match(html, /cover_pilot_a\.png/, 'HTML report labels the embedded image');
    assert.match(html, /preview-file:\/\/localhost\//, 'HTML report turns local paths into clickable preview-file links');
    assert.doesNotMatch(html, /https?:\/\//, 'HTML report remains 100% self-contained with zero external HTTP URLs');

    const promptZh = buildProactiveBriefingPrompt(item, 0, 'zh');
    assert.match(promptZh, /Option A Cover\]\(preview-file:\/\/localhost\//, 'zh briefing prompt exposes clickable image evidence link');
    assert.match(promptZh, /read_image.*不可见|主人\*\*完全看不到\*\*/, 'zh briefing prompt warns that read_image is invisible to the owner');

    const promptEn = buildProactiveBriefingPrompt(item, 0, 'en');
    assert.match(promptEn, /Option A Cover\]\(preview-file:\/\/localhost\//, 'en briefing prompt exposes clickable image evidence link');
    assert.match(promptEn, /read_image.*invisible to the owner|CANNOT see its output/i, 'en briefing prompt warns that read_image is invisible to the owner');

    const supPrompt = buildSupervisionPrompt({
      originStudioSessionId: 'studio-1',
      reportsDir: path.join(tmpDir, 'reports'),
      language: 'en',
      events: [
        {
          task: { id: 'ot-1', title: 'Generate covers', prompt: 'Make 2 covers', workerMetabotId: 22 },
          attempt: { id: 'att-1', attemptNo: 1, workerSessionId: 'ws-1' },
          workerName: 'Eleven',
          outcome: 'completed',
        },
      ],
      openSiblings: [],
    });
    assert.match(supPrompt, /data:image\/\.\.\.;base64/, 'supervision prompt requires inline base64 img embedding');
    assert.match(supPrompt, /read_image.*invisible to the owner/i, 'supervision prompt warns read_image is model-internal only');

    try {
      setAppLanguageStoreGetter(() => ({ get: () => ({ language: 'en', language_initialized: true }) }));
      const projectorEn = buildProjectorModePrompt();
      assert.match(projectorEn, /read_image.*private model vision inspection ONLY/i);

      setAppLanguageStoreGetter(() => ({ get: () => ({ language: 'zh', language_initialized: true }) }));
      const projectorZh = buildProjectorModePrompt();
      assert.match(projectorZh, /read_image.*主人\*\*完全看不到\*\*/);
    } finally {
      setAppLanguageStoreGetter(() => null);
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('Root Cause D: studio_decision_resolve returns linkedTask closure reminder, task closure tools trigger immediate HUD broadcast hooks, and main.ts wires everything cleanly', async () => {
  const { dir, sqliteStore, db, saveDb } = await createSqliteHarness('idbots-studio-rc-d-');
  try {
    // 1. studio_decision_resolve surfaces linkedTask status & reminder when task stays active.
    const { tool: cosTool, handlers: cosHandlers } = makeFakeToolFactory();
    const fakeItem = {
      id: 'sdq_resolve_1',
      status: 'resolved',
      resolutionNote: 'Owner chose Option A (stop pilot here)',
    };
    buildStudioChiefOfStaffAgentTools({
      tool: cosTool,
      sessionId: 'studio-1',
      control: {
        isTwinSession: () => true,
        resolveTwinMetabotId: () => 1,
        enqueueDecision: () => ({ ok: false, error: 'unused' }),
        listOpenDecisions: () => [],
        resolveDecision: () => ({
          ok: true,
          item: fakeItem,
          linkedTask: {
            id: 'ltt_pilot',
            title: 'MetaApp cover pilot',
            stage: 'active',
            managedState: 'in_progress',
            openSubtaskCount: 1,
            openSubtaskIds: ['lts_1'],
            reminder: 'Linked Managed Task ltt_pilot is STILL ACTIVE on the Live Stage HUD.',
          },
        }),
        deferDecision: () => ({ ok: false, error: 'unused' }),
        markPresence: () => ({ ok: true }),
      },
    });
    const resolveResp = await cosHandlers.get('studio_decision_resolve')({
      queueItemId: 'sdq_resolve_1',
      resolutionNote: 'Owner chose Option A',
    });
    const parsedResolve = JSON.parse(resolveResp.content[0].text);
    assert.equal(parsedResolve.ok, true);
    assert.equal(parsedResolve.linkedTask.stage, 'active');
    assert.match(parsedResolve.linkedTask.reminder, /STILL ACTIVE/);

    // 2. LongTermTaskAgentTools emits onTaskStageChanged / onTaskCompleted immediately on complete, accept, pause, resume, cancel.
    const ltStore = new LongTermTaskStore(db, saveDb);
    const stageEvents = [];
    const completedEvents = [];
    const { tool: ltTool, handlers: ltHandlers } = makeFakeToolFactory();
    buildLongTermTaskAgentTools({
      tool: ltTool,
      sessionId: 'studio-1',
      control: {
        store: () => ltStore,
        resolveSessionIdentity: () => ({
          metabotId: 1,
          isTwin: true,
          originChannel: 'studio',
        }),
        onTaskCompleted: (sid, taskId) => completedEvents.push({ sid, taskId }),
        onTaskStageChanged: (sid, taskId, reason) => stageEvents.push({ sid, taskId, reason }),
      },
    });

    const created1 = ltStore.createTask({
      title: 'Task to complete via longterm_task_complete',
      goal: 'Deliver artifact',
      subtasks: [{ title: 'Step 1' }],
    }, 'twin');
    assert.equal(created1.ok, true);
    ltStore.activateTask(created1.value.id, 'twin');

    const completeRes = await ltHandlers.get('longterm_task_complete')({
      taskId: created1.value.id,
      summary: 'Owner confirmed goal met with delivered file; remaining steps moot.',
      evidence: [{ kind: 'file', uri: '/tmp/final.png', note: 'Delivered' }],
    });
    assert.equal(completeRes.isError, undefined);
    assert.ok(completedEvents.some((e) => e.taskId === created1.value.id), 'longterm_task_complete invokes onTaskCompleted');
    assert.ok(stageEvents.some((e) => e.taskId === created1.value.id && e.reason === 'task_completed'), 'longterm_task_complete invokes onTaskStageChanged');

    const created2 = ltStore.createTask({
      title: 'Task to pause, resume, and cancel',
      goal: 'Test stage broadcasts',
      subtasks: [{ title: 'Step 1' }],
    }, 'twin');
    assert.equal(created2.ok, true);
    ltStore.activateTask(created2.value.id, 'twin');

    await ltHandlers.get('longterm_task_update')({ taskId: created2.value.id, action: 'pause', note: 'Hold' });
    await ltHandlers.get('longterm_task_update')({ taskId: created2.value.id, action: 'resume' });
    await ltHandlers.get('longterm_task_update')({ taskId: created2.value.id, action: 'cancel', note: 'Superseded' });

    assert.ok(stageEvents.some((e) => e.taskId === created2.value.id && e.reason === 'task_paused'));
    assert.ok(stageEvents.some((e) => e.taskId === created2.value.id && e.reason === 'task_resumed'));
    assert.ok(stageEvents.some((e) => e.taskId === created2.value.id && e.reason === 'task_cancelled'));

    const created3 = ltStore.createTask({
      title: 'Task to close via longterm_subtask_accept',
      goal: 'Accept sole subtask',
      subtasks: [{ title: 'Sole step' }],
    }, 'twin');
    assert.equal(created3.ok, true);
    ltStore.activateTask(created3.value.id, 'twin');
    const sub3Id = created3.value.subtasks[0].id;
    ltStore.beginSubtask(sub3Id, 'twin');
    const accept3 = await ltHandlers.get('longterm_subtask_accept')({ subtaskId: sub3Id, note: 'Verified' });
    assert.equal(accept3.isError, undefined);
    assert.ok(completedEvents.some((e) => e.taskId === created3.value.id), 'longterm_subtask_accept invokes onTaskCompleted on final subtask');
    assert.ok(stageEvents.some((e) => e.taskId === created3.value.id && e.reason === 'task_completed'), 'longterm_subtask_accept invokes onTaskStageChanged');

    // 3. Active tasks radar carries closure discipline reminder.
    const radar = formatActiveTasksRadarPromptBlock([
      {
        id: 'ltt_pilot',
        title: 'MetaApp cover pilot',
        stage: 'active',
        managedState: 'in_progress',
        isLongTerm: true,
        progress: { accepted: 0, total: 1, percent: 0 },
        currentSubtaskId: 'lts_1',
        currentSubtaskTitle: 'Generate covers',
        currentSubtaskStatus: 'in_progress',
        assigneeMetabotId: 22,
        assigneeName: 'Eleven',
        originSessionId: 'studio-1',
        updatedAt: new Date().toISOString(),
      },
    ]);
    assert.match(radar, /Closure discipline:/);

    // 4. Static wiring verification in src/main/main.ts.
    const mainSource = fs.readFileSync(path.resolve('src/main/main.ts'), 'utf8');
    assert.ok(
      mainSource.includes('onTaskStageChanged: (_sid, taskId, reason) => broadcastLongTermTaskUpdate([taskId], reason)'),
      'main.ts wires onTaskStageChanged to immediate broadcastLongTermTaskUpdate',
    );
    assert.ok(
      mainSource.includes("'studio_decision_resolved'"),
      'main.ts broadcasts task update after studio_decision_resolve convergence',
    );
    assert.ok(
      mainSource.includes('evidence: fallbackEvidence'),
      'main.ts attaches subtask artifacts/evidence onto ltt_wait_owner auto-fallback cards',
    );
  } finally {
    disposeTempStore(sqliteStore, dir);
  }
});

test('classifyStudioDecisionResolutionIntent converges acceptance, explicit decision closure, rejection, and cancellation cleanly', () => {
  assert.equal(classifyStudioDecisionResolutionIntent('acceptance', '主人验收通过'), 'accept');
  assert.equal(classifyStudioDecisionResolutionIntent('acceptance', 'OK looks good'), 'accept');
  assert.equal(classifyStudioDecisionResolutionIntent('acceptance', '退回重画，底色太暗'), 'reject');
  assert.equal(classifyStudioDecisionResolutionIntent('decision', '主人回复关，确认关闭该卡并结项'), 'accept');
  assert.equal(classifyStudioDecisionResolutionIntent('decision', 'Owner approved and closed this task'), 'accept');
  assert.equal(classifyStudioDecisionResolutionIntent('decision', '主人决定取消该任务，不再推进'), 'cancel');
  assert.equal(classifyStudioDecisionResolutionIntent('decision', '选方案 A，继续推进下一步'), 'unblock');
});

test('Supervision race fix: deferAutoFallback keeps bare ltt_wait_owner cards queued until supervision finishes or supersedes them', async () => {
  const { dir, sqliteStore, db, saveDb } = await createSqliteHarness('idbots-studio-defer-fb-');
  try {
    const queue = new StudioDecisionQueueStore(db, saveDb);

    // 1. Supervision calls task_subtask_propose -> bare auto-fallback lands in queued.
    const fallback = queue.enqueue({
      dedupeKey: 'ltt_wait_owner:ltt_demo:lts_2:proposed',
      twinMetabotId: 1,
      originStudioSessionId: 'studio-main',
      longtermTaskId: 'ltt_demo',
      longtermSubtaskId: 'lts_2',
      kind: 'acceptance',
      title: 'Auto fallback acceptance',
      backgroundSummary: 'auto',
      progressSummary: '1 / 2',
      question: 'acceptance proposed',
      recommendation: '',
      nextStep: 'Proceed',
    }).item;

    // 2. Heartbeat ticks while supervision is still active (deferAutoFallback: true):
    //    bare fallback stays queued instead of prematurely becoming presenting.
    assert.equal(
      queue.peekNextForPresentation(1, 'studio-main', { deferAutoFallback: true }),
      null,
      'active supervision defers bare auto-fallback from peeking',
    );
    assert.equal(
      queue.claimNextForPresentation(1, 'studio-main', new Date().toISOString(), { deferAutoFallback: true }),
      null,
      'active supervision defers bare auto-fallback from claiming',
    );
    assert.equal(queue.getById(fallback.id).status, 'queued');

    // 3. Supervision calls studio_decision_enqueue with the rich briefing:
    //    queued fallback is superseded automatically and only the single rich card remains.
    const richer = queue.enqueue({
      twinMetabotId: 1,
      originStudioSessionId: 'studio-main',
      longtermTaskId: 'ltt_demo',
      longtermSubtaskId: 'lts_2',
      kind: 'acceptance',
      title: 'Rich HTML acceptance briefing',
      backgroundSummary: 'verified',
      progressSummary: '7/7 tests green',
      question: 'Please accept the fix',
      options: [{ label: '验收通过', recommended: true }],
      recommendation: 'Accept',
      nextStep: 'Close task',
    }).item;

    assert.equal(queue.getById(fallback.id).status, 'cancelled');
    assert.equal(queue.listOpen(1).length, 1);
    assert.equal(
      queue.peekNextForPresentation(1, 'studio-main', { deferAutoFallback: true })?.id,
      richer.id,
      'explicit cards are never deferred',
    );

    // 4. Safety net: if supervision exits without enqueuing a richer card (deferAutoFallback: false),
    //    a standalone auto-fallback card is claimed and presented immediately.
    const soloFallback = queue.enqueue({
      dedupeKey: 'ltt_wait_owner:ltt_solo:lts_9:proposed',
      twinMetabotId: 1,
      originStudioSessionId: 'studio-main',
      longtermTaskId: 'ltt_solo',
      longtermSubtaskId: 'lts_9',
      kind: 'acceptance',
      title: 'Solo fallback',
      backgroundSummary: 'auto',
      progressSummary: '0 / 1',
      question: 'waiting',
      recommendation: '',
      nextStep: 'Proceed',
    }).item;
    queue.cancel(richer.id, 'cleanup');
    assert.equal(queue.peekNextForPresentation(1, 'studio-main', { deferAutoFallback: true }), null);
    const claimed = queue.claimNextForPresentation(1, 'studio-main', new Date().toISOString(), { deferAutoFallback: false });
    assert.equal(claimed?.id, soloFallback.id);
  } finally {
    disposeTempStore(sqliteStore, dir);
  }
});
