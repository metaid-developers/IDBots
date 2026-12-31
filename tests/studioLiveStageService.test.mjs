import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = Module.createRequire(import.meta.url);
const { buildStudioLiveTaskHud } = require('../dist-electron/main/services/studioLiveStageModel.js');
const { createStudioLiveStageService } = require('../dist-electron/main/services/studioLiveStageService.js');
const { readStudioLiveStageSettings, writeStudioLiveStageSettings, STUDIO_LIVE_STAGE_KEY, STUDIO_LIVE_STAGE_DIRECTOR_KEY } = require('../dist-electron/main/services/studioLiveStageSettings.js');

const message = (id, type, metadata = {}, content = '') => ({ id, type, content, timestamp: 1, metadata });

function fixture(t, directorEnabled = false, initialTabId = 7, directSceneOverride = null, depOverrides = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-live-stage-'));
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-live-stage-root-'));
  const session = {
    cwd,
    sessionType: 'browser',
    assistantMode: true,
    metabotId: 1,
    metabotName: 'AI_Sunny',
    metabotAvatar: 'data:image/jpeg;base64,AA==',
    messages: [],
  };
  const projected = [], patches = [], calls = [], drainQueue = [], responses = [], activations = [];
  const settings = { enabled: true, directorEnabled };
  // The stage-role binding remembers which URI its tab currently shows; the
  // mock mirrors that so the service's "already on the entry" fast path and
  // heal/re-projection decisions see realistic binding state.
  let boundStageUri = null;
  const service = createStudioLiveStageService({
    getSession: (id) => id === 'worker-session' ? { ...session, metabotId: 2, metabotName: 'Builder阿码', metabotAvatar: 'data:image/png;base64,BB==' } : session,
    getMetabotById: (id) => ({ name: id === 2 ? 'Builder阿码' : 'AI_Sunny', avatar: id === 2 ? 'data:image/png;base64,BB==' : session.metabotAvatar, llm_id: 'brain', llm_provider: 'test' }),
    getSettings: () => settings,
    getLanguage: () => 'en',
    project: async (input) => {
      projected.push(input);
      const uri = `preview-metaapp://localhost${input.localPath}`;
      if (input.role === 'stage') boundStageUri = uri;
      return { uri, tabId: initialTabId, announced: true };
    },
    getStageTab: async () => ({ id: 7, uri: boundStageUri }),
    activateStageTab: async (sessionId) => { activations.push(sessionId); },
    applyPatch: async (input) => { patches.push(input); },
    drainInteractions: async () => drainQueue.splice(0, drainQueue.length),
    respondToPermission: (requestId, result) => { responses.push({ requestId, result }); },
    interactionPollMs: 10,
    stageRoot,
    assetRoot: path.resolve('public/live-stage'),
    fallbackAvatarDataUri: 'data:image/png;base64,AA==',
    directScene: directSceneOverride ?? (async (state) => {
      calls.push(state);
      return {
        scene: { headline: 'Generated scene', caption: 'Generated safely.', composition: state.composition, motif: 'liquid', motion: state.motion },
        usage: { inputTokens: 120, outputTokens: 24, cacheReadTokens: 80, cacheCreationTokens: 40, latencyMs: 12 },
      };
    }),
    projectionRetryBackoffMs: [0, 0],
    ...depOverrides,
  });
  t.after(() => {
    service.dispose();
    try {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(stageRoot, { recursive: true, force: true });
    } catch {}
  });
  return { service, session, projected, patches, calls, settings, drainQueue, responses, activations, stageRoot, getBoundStageUri: () => boundStageUri };
}

test('settings default on and Director follows the Live Stage toggle', () => {
  const values = new Map();
  const store = { get: (key) => values.get(key), set: (key, value) => values.set(key, value) };
  assert.deepEqual(readStudioLiveStageSettings(store), { enabled: true, directorEnabled: true });
  assert.deepEqual(writeStudioLiveStageSettings(store, { directorEnabled: false }), { enabled: true, directorEnabled: true });
  assert.deepEqual(writeStudioLiveStageSettings(store, { enabled: false }), { enabled: false, directorEnabled: false });
  assert.equal(values.get(STUDIO_LIVE_STAGE_KEY), '0');
  assert.equal(values.get(STUDIO_LIVE_STAGE_DIRECTOR_KEY), '0');
  assert.deepEqual(readStudioLiveStageSettings(store), { enabled: false, directorEnabled: false });
  assert.deepEqual(writeStudioLiveStageSettings(store, { enabled: true }), { enabled: true, directorEnabled: true });
  assert.equal(values.get(STUDIO_LIVE_STAGE_KEY), '1');
  assert.equal(values.get(STUDIO_LIVE_STAGE_DIRECTOR_KEY), '1');
});

test('service materializes one persistent stage entry, dedupes messages, and keeps patching after the report', async (t) => {
  const { service, projected, patches, activations } = fixture(t);
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }, 'Please build the report.'));
  let run = service.getRunInternals('s');
  await run.queue;
  const firstStage = run.stagePath;
  // The persistent entry is materialized once under stageRoot and boots
  // unclaimed — identity and turn state arrive through patches, never baked in.
  assert.ok(firstStage && fs.existsSync(firstStage));
  assert.match(firstStage, /live-stage.*stage\.html$/);
  assert.match(fs.readFileSync(firstStage, 'utf8'), /__INITIAL_LIVE_STAGE__=null/);
  assert.equal(projected.length, 1);
  assert.equal(projected[0].role, 'stage', 'stage projections land in the stage role');
  assert.equal(projected[0].title, 'Live Stage', 'stage projections use the fixed Live Stage title');
  // A new human turn activates the stage tab (background, open-session guarded).
  await waitFor(() => activations.includes('s'));

  service.observeMessage('s', message('tool-1', 'tool_use', { toolName: 'local_worker_delegate', toolUseId: 'worker' }));
  await run.queue;
  assert.equal(service.getState('s').topology.mode, 'structured');
  const revision = service.getState('s').revision;
  service.observeMessage('s', message('tool-1', 'tool_use', { toolName: 'local_worker_delegate', toolUseId: 'worker' }));
  assert.equal(service.getState('s').revision, revision);
  assert.ok(patches.length >= 2);

  service.observeMessage('s', message('u2', 'user', { origin: 'user', submissionId: 'sub-2' }, 'Now check the numbers.'));
  run = service.getRunInternals('s');
  await run.queue;
  assert.equal(run.stagePath, firstStage, 'every turn shares the persistent entry');
  assert.equal(projected.length, 1, 'a bound stage tab on the entry needs no re-projection');
  await service.projectReport({ sessionId: 's', localPath: '/tmp/final-report.html' }, async () => ({ uri: 'preview-metaapp://localhost/tmp/final-report.html', tabId: 7, announced: true }));
  assert.equal(service.getState('s').family, 'report-ready');
  assert.equal(service.getState('s').composition, 'ready');
  assert.equal(service.getState('s').reportUri, 'preview-metaapp://localhost/tmp/final-report.html', 'the report URI travels in stage state');
  assert.equal(run.reportProjected, true);
  const patchCount = patches.length;
  // The report lives on the showcase tab; the stage keeps patching — the
  // Twin's closing words still move the live scene after the projection.
  service.observeMessage('s', message('final', 'assistant', { isFinal: true }, 'The report is ready for your review.'));
  service.observeComplete('s');
  await run.queue;
  assert.ok(patches.length > patchCount, 'the stage keeps receiving patches after the report — it is a separate tab now');
  assert.equal(service.presentInteraction('s', askRequest('after-report')), 'declined', 'a projected report leaves the prompt on its visible desktop seat');
  assert.equal(service.getState('s').interaction, null);
  assert.deepEqual(service.listPresentedRequestIds(), [], 'the overlay is never suppressed for an invisible stage card');
});

test('chapter close and compaction do not replace a delivered report with a phantom turn', async (t) => {
  const { service, projected, patches } = fixture(t);
  const report = 'preview-metaapp://localhost/tmp/reports/checklist.html';
  service.observeMessage('s', message('owner', 'user', { submissionId: 'request' }, 'Make a checklist.'));
  const run = service.getRunInternals('s');
  await run.queue;
  await service.projectReport({ sessionId: 's', localPath: '/tmp/reports/checklist.html' },
    async () => ({ uri: report, tabId: 8, announced: true }));
  service.observeMessage('s', message('answer', 'assistant', { isFinal: true }, 'Three sheets are missing.'));
  service.observeComplete('s');
  await run.queue;
  const done = service.getState('s');
  assert.equal(done.reportUri, report);
  const sent = patches.length;
  // These are recorded after the final speech, sometimes much later.
  service.observeMessage('s', message('boundary', 'system', {
    sessionChapterDivider: { index: 1, closeReason: 'semantic_boundary', beforeSequence: 174 },
  }, 'Chapter 1 closed.'));
  service.observeMessage('s', message('compact', 'system', { compaction: true, compactedItems: 29 }));
  assert.equal(service.getState('s').turnId, done.turnId);
  assert.equal(service.getState('s').revision, done.revision);
  assert.equal(service.getState('s').reportUri, report);
  assert.equal(patches.length, sent);
  assert.equal(projected.length, 1);
  service.showSession('s');
  await run.queue;
  assert.equal(patches.at(-1).state.reportUri, report);
  service.observeMessage('s', message('next', 'user', { submissionId: 'next' }, 'Start a new task.'));
  const next = service.getRunInternals('s');
  await next.queue;
  assert.notEqual(next.state.turnId, done.turnId);
  assert.ok(!next.state.reportUri);
});

test('context maintenance alone cannot start a Studio turn, even when compaction fails', async (t) => {
  const { service, projected, patches } = fixture(t);
  service.observeMessage('s', message('compact', 'system', { compaction: true, compactedItems: 2 }));
  service.observeMessage('s', message('failed', 'system', { compaction: true, isError: true }, 'Compaction failed.'));
  service.observeMessage('s', message('manual', 'system', { sessionChapterDivider: { index: 2, closeReason: 'manual' } }));
  assert.ok(!service.getRunInternals('s'));
  assert.equal(projected.length, 0);
  assert.equal(patches.length, 0);
  // Keep actual execution status messages visible.
  service.observeMessage('s', message('request', 'user', {}, 'Make a checklist.'));
  const run = service.getRunInternals('s');
  await run.queue;
  service.observeMessage('s', message('retry', 'system', { sdkRuntimeStatus: 'api_retry' }));
  await run.queue;
  assert.equal(service.getState('s').transient?.kind, 'retry');
  const revision = service.getState('s').revision;
  service.observeMessage('s', message('mid', 'system', { compaction: true }));
  assert.equal(service.getState('s').revision, revision);
  assert.equal(service.getState('s').transient?.kind, 'retry');
});

test('disk snapshots are debounced: streaming commits write nothing until dispose flushes', async (t) => {
  // 2026-11-19 review P2: speech streaming committed a state every ~600ms and
  // each commit synchronously rewrote the WHOLE snapshot file on the main
  // process. The write is now debounced — in-flight commits must NOT hit the
  // disk, and dispose must flush the latest state synchronously (nothing
  // follows dispose).
  const { service, stageRoot } = fixture(t);
  const snapFile = path.join(stageRoot, 'session-states.json');
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }, 'Write the report.'));
  const run = service.getRunInternals('s');
  await run.queue;

  service.observeMessageUpdate('s', 'm1', 'partial streaming text');
  assert.equal(fs.existsSync(snapFile), false, 'an in-flight speech commit must not write the snapshot synchronously');

  service.dispose();
  assert.equal(fs.existsSync(snapFile), true, 'dispose must flush the snapshot synchronously');
  const parsed = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
  assert.equal(parsed.version, 1);
  assert.ok(parsed.sessions.s, 'the session state must be in the flushed snapshot');
});

test('final projection reports through the showcase role and carries the report URI in stage state', async (t) => {
  const { service } = fixture(t);
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }));
  const run = service.getRunInternals('s');
  await run.queue;
  let stageTabId = 'unset';
  await service.projectReport({ sessionId: 's', localPath: '/tmp/final-report.html' }, async (tabId) => {
    stageTabId = tabId;
    return { uri: 'preview-metaapp://localhost/tmp/final-report.html', tabId: 7, announced: true };
  });
  // The report never targets the stage tab: the callback receives null and
  // main.ts wires the showcase role + reveal itself.
  assert.equal(stageTabId, null);
  assert.equal(service.getState('s').reportUri, 'preview-metaapp://localhost/tmp/final-report.html');
  const stage = fs.readFileSync(run.stagePath, 'utf8');
  assert.match(stage, /data-report-open/);
  assert.match(stage, /data-report-open-label/);
  assert.doesNotMatch(stage, /__LIVE_STAGE_REPORT_URI__/, 'the report URI is patch state, not baked page chrome');
});

test('Director coalesces calls and accumulates measured tokens without blocking the scene', async (t) => {
  const { service, calls } = fixture(t, true);
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }));
  for (let index = 0; index < 12; index += 1) {
    service.observeMessage('s', message(`tool-${index}`, 'tool_use', { toolName: index % 2 ? 'conversation_search' : 'local_worker_delegate', toolUseId: `t-${index}` }));
  }
  await new Promise((resolve) => setTimeout(resolve, 1150));
  const state = service.getState('s');
  assert.ok(calls.length > 0 && calls.length <= 4);
  assert.equal(state.metrics.directorCalls, calls.length);
  assert.equal(state.metrics.inputTokens, calls.length * 120);
  assert.equal(state.metrics.outputTokens, calls.length * 24);
  assert.equal(state.metrics.cacheReadTokens, calls.length * 80);
  assert.equal(state.metrics.cacheCreationTokens, calls.length * 40);
  assert.equal(state.metrics.fallbackCount, 0);
  assert.equal(state.caption, 'Generated safely.', 'the Director restyles the caption');
  assert.notEqual(state.headline, 'Generated scene', 'the headline is host-owned and never Director output');
});

test('Director stops requesting after consecutive failures and keeps deterministic scenes', async (t) => {
  const failures = [];
  const { service } = fixture(t, true, 7, async () => {
    failures.push('failed');
    throw new Error('provider unavailable');
  });
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  service.observeMessage('s', message('tool-1', 'tool_use', { toolName: 'conversation_search', toolUseId: 'tool-1' }));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  service.observeMessage('s', message('tool-2', 'tool_use', { toolName: 'conversation_search', toolUseId: 'tool-2' }));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(failures.length, 2);
  assert.equal(service.getState('s').metrics.fallbackCount, 2);
  assert.equal(service.getState('s').family, 'local-recall');
});

test('projection cancels queued Director work', async (t) => {
  const { service, calls } = fixture(t, true);
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }, 'Please build the report.'));
  service.observeMessage('s', message('tool-1', 'tool_use', { toolName: 'conversation_search', toolUseId: 'search-1' }));
  const run = service.getRunInternals('s');
  assert.ok(run.directorTimer, 'a working family with a default caption arms the Director');
  await service.projectReport({ sessionId: 's', localPath: '/tmp/final-report.html' }, async () => ({ uri: 'preview-metaapp://localhost/tmp/final-report.html', tabId: 7, announced: true }));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(calls.length, 0);
  assert.equal(run.directorTimer, null);
  assert.equal(run.reportProjected, true);
});

test('a null first projection tab id is recovered through stage URI lookup', async (t) => {
  const { service, patches } = fixture(t, false, null);
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }));
  const run = service.getRunInternals('s');
  await run.queue;
  assert.equal(run.tabId, 7);
  service.observeMessage('s', message('tool-1', 'tool_use', { toolName: 'conversation_search', toolUseId: 'local' }));
  await run.queue;
  assert.equal(service.getState('s').family, 'local-recall');
  assert.ok(patches.some((patch) => patch.tabId === 7 && patch.state.family === 'local-recall'));
});


test('real worker receipts stay in the same turn and name the source session Bot', async (t) => {
  const { service } = fixture(t);
  service.observeMessage('s', message('human', 'user', { origin: 'user', submissionId: 'turn-1' }));
  const run = service.getRunInternals('s');
  await run.queue;
  const stagePath = run.stagePath;

  service.observeMessage('s', message('delegate', 'tool_use', {
    toolName: 'local_worker_delegate',
    toolInput: { workerMetabotId: 2 },
    toolUseId: 'call-1',
  }));
  await run.queue;
  assert.deepEqual(service.getState('s').handoff, { direction: 'dispatch', eventId: 'call-1' });
  assert.equal(service.getState('s').topology.nodes.find((node) => node.kind === 'worker').label, 'Builder阿码');

  service.observeMessage('s', message('orch_notify:delivery-1', 'user', {
    sourceChannel: 'idbots_cross_session',
    sourceSessionId: 'worker-session',
    crossSessionDeliveryId: 'delivery-1',
  }));
  await run.queue;
  assert.strictEqual(service.getRunInternals('s'), run, 'a worker receipt must not start a new turn');
  assert.equal(run.stagePath, stagePath);
  assert.equal(service.getState('s').family, 'worker-report');
  assert.deepEqual(service.getState('s').handoff, { direction: 'return', eventId: 'delivery-1' });
  assert.equal(service.getState('s').topology.nodes.find((node) => node.kind === 'worker').label, 'Builder阿码');

  service.observeMessage('s', message('verify', 'tool_use', { toolName: 'twin_task_accept', toolUseId: 'accept-1' }));
  await run.queue;
  assert.equal(service.getState('s').family, 'verification');
  assert.equal(service.getState('s').handoff, null);
});


test('prepareSession starts the stage before the first message without Director work', async (t) => {
  const { service, projected, calls } = fixture(t);
  service.prepareSession('s');
  const run = service.getRunInternals('s');
  await run.queue;
  assert.equal(projected.length, 1);
  assert.equal(run.state.family, 'received');
  assert.equal(run.state.metrics.directorCalls, 0);
  assert.equal(calls.length, 0);
  service.prepareSession('s');
  await run.queue;
  assert.equal(projected.length, 1, 'prewarm must be idempotent');
});

test('worker identity resolves the Avatar from the trusted source session', async (t) => {
  const { service } = fixture(t);
  service.prepareSession('s');
  const run = service.getRunInternals('s');
  await run.queue;
  service.observeMessage('s', message('receipt', 'user', {
    sourceChannel: 'idbots_cross_session',
    sourceSessionId: 'worker-session',
    crossSessionDeliveryId: 'delivery-avatar',
  }));
  await run.queue;
  // Data-URI avatars never travel in patches: they are materialized once
  // under the stage dir and referenced by the relative avatars/ path.
  const avatar = service.getState('s').topology.nodes.find((node) => node.kind === 'worker').avatar;
  assert.match(avatar, /^avatars\/[0-9a-f]{16}\.png$/, 'worker avatar is a stage-relative asset path');
  assert.ok(fs.existsSync(path.join(run.stageDir, avatar)), 'the avatar file was written beside stage.html');
});

const waitFor = async (predicate, ms = 1000) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > ms) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const askRequest = (requestId = 'ask-1') => ({
  requestId,
  toolName: 'AskUserQuestion',
  toolInput: { questions: [{ question: 'Which speed?', options: [{ label: 'Fast' }, { label: 'Slow' }] }] },
});

test('a presented ask drains a stage answer into the host permission sink', async (t) => {
  const { service, patches, responses, drainQueue } = fixture(t);
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }));
  const run = service.getRunInternals('s');
  await run.queue;

  assert.equal(service.presentInteraction('s', askRequest()), 'presented');
  assert.equal(service.getState('s').family, 'owner-needed');
  const interaction = service.getState('s').interaction;
  assert.ok(interaction);
  assert.match(interaction.token, /^[0-9a-f]{32}$/);
  await run.queue;
  assert.ok(patches.some((patch) => patch.state.interaction?.requestId === 'ask-1'), 'the card reached the stage');

  drainQueue.push({ requestId: 'ask-1', token: interaction.token, behavior: 'allow', answers: { 'Which speed?': 'Fast' } });
  await waitFor(() => responses.length > 0);
  assert.equal(responses[0].requestId, 'ask-1');
  assert.equal(responses[0].result.behavior, 'allow');
  assert.equal(responses[0].result.updatedInput.answers['Which speed?'], 'Fast');
  assert.equal(service.getState('s').interaction, null, 'the card clears once answered');
});

test('a stage deny resolves fail-closed and mismatched tokens are dropped', async (t) => {
  const { service, responses, drainQueue } = fixture(t);
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }));
  const run = service.getRunInternals('s');
  await run.queue;
  service.presentInteraction('s', askRequest('ask-2'));
  const token = service.getState('s').interaction.token;

  drainQueue.push({ requestId: 'ask-2', token: 'wrong-token', behavior: 'allow', answers: {} });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(responses.length, 0, 'a forged token never resolves the prompt');

  drainQueue.push({ requestId: 'ask-2', token, behavior: 'deny' });
  await waitFor(() => responses.length > 0);
  assert.equal(responses[0].result.behavior, 'deny');
});

test('plain approvals answer with a bare allow and watchdog metadata stays intact', async (t) => {
  const { service, responses, drainQueue } = fixture(t);
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }));
  const run = service.getRunInternals('s');
  await run.queue;
  service.presentInteraction('s', { requestId: 'perm-1', toolName: 'Bash', toolInput: { reason: 'run tests' }, expiresAt: Date.now() + 60000, timeoutDefault: 'deny' });
  const interaction = service.getState('s').interaction;
  assert.equal(interaction.kind, 'approval');
  assert.equal(interaction.timeoutDefault, 'deny');

  drainQueue.push({ requestId: 'perm-1', token: interaction.token, behavior: 'allow' });
  await waitFor(() => responses.length > 0);
  assert.deepEqual(responses[0].result, { behavior: 'allow' });
});

test('A2A and delete-safety prompts decline the stage and busy cards queue in order', async (t) => {
  const { service, patches } = fixture(t);
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }));
  const run = service.getRunInternals('s');
  await run.queue;

  assert.equal(service.presentInteraction('s', {
    requestId: 'a2a-9',
    toolName: 'AskUserQuestion',
    toolInput: { context: { a2aApproval: true }, questions: [{ question: 'Pay?', options: [{ label: 'Yes' }] }] },
  }), 'declined');
  assert.equal(service.presentInteraction('s', {
    requestId: 'safety-9',
    toolName: 'AskUserQuestion',
    toolInput: { context: { requestedToolName: 'bash', requestedToolInput: {} }, questions: [{ question: 'Delete?', options: [{ label: 'Allow' }] }] },
  }), 'declined');

  assert.equal(service.presentInteraction('s', askRequest('first')), 'presented');
  assert.equal(service.presentInteraction('s', askRequest('second')), 'busy', 'one card at a time');
  service.clearInteraction('s', 'wrong-id');
  assert.equal(service.getState('s').interaction.requestId, 'first', 'mismatched clear is a no-op');
  service.clearInteraction('s', 'first');
  await run.queue;
  assert.equal(service.getState('s').interaction, null);
  assert.equal(service.presentInteraction('s', askRequest('second')), 'presented');
  await run.queue;
  assert.equal(patches.at(-1).state.interaction.requestId, 'second');
});

test('stage disabled or session without a run never presents', () => {
  const values = new Map();
  const store = { get: (key) => values.get(key), set: (key, value) => values.set(key, value) };
  writeStudioLiveStageSettings(store, { enabled: false });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-live-stage-off-'));
  const service = createStudioLiveStageService({
    getSession: () => null,
    getMetabotById: () => null,
    getSettings: () => readStudioLiveStageSettings(store),
    getLanguage: () => 'en',
    project: async () => ({ uri: 'u', tabId: null, announced: false }),
    applyPatch: async () => {},
    assetRoot: path.resolve('public/live-stage'),
    fallbackAvatarDataUri: 'data:image/png;base64,AA==',
  });
  try {
    assert.equal(service.presentInteraction('s', askRequest()), 'declined');
    assert.equal(service.getState('s'), null);
  } finally {
    service.dispose();
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
  }
});

test('a stage-level skip returns every question as honestly unanswered', async (t) => {
  const { service, responses, drainQueue } = fixture(t);
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }));
  const run = service.getRunInternals('s');
  await run.queue;
  service.presentInteraction('s', {
    requestId: 'ask-3',
    toolName: 'AskUserQuestion',
    toolInput: { questions: [{ question: 'Q1', options: [{ label: 'A' }] }, { question: 'Q2', options: [{ label: 'B' }] }] },
  });
  drainQueue.push({ requestId: 'ask-3', token: service.getState('s').interaction.token, behavior: 'allow', skip: true });
  await waitFor(() => responses.length > 0);
  assert.equal(responses[0].result.behavior, 'allow');
  assert.deepEqual(responses[0].result.updatedInput.answers, {});
  assert.deepEqual(responses[0].result.updatedInput.skippedQuestions, ['Q1', 'Q2']);
  assert.equal(service.getState('s').interaction, null, 'skip clears the card');
});

test('listPresentedRequestIds mirrors exactly the cards on stage', async (t) => {
  const { service } = fixture(t);
  assert.deepEqual(service.listPresentedRequestIds(), []);
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }));
  const run = service.getRunInternals('s');
  await run.queue;
  service.presentInteraction('s', askRequest('presented-1'));
  assert.deepEqual(service.listPresentedRequestIds(), ['presented-1']);
  service.clearInteraction('s', 'presented-1');
  assert.deepEqual(service.listPresentedRequestIds(), [], 'cleared cards leave the mirror');
});

test('a pushed click resolves through the same validated path as the drain', async (t) => {
  const { service, responses } = fixture(t);
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }));
  const run = service.getRunInternals('s');
  await run.queue;
  service.presentInteraction('s', askRequest('push-1'));
  const token = service.getState('s').interaction.token;
  assert.equal(service.acceptPushedInteraction({ requestId: 'push-1', token, behavior: 'allow', answers: { 'Which speed?': 'Fast' } }), true);
  assert.equal(responses[0].result.behavior, 'allow');
  assert.equal(service.getState('s').interaction, null, 'push dismisses the card');
  assert.equal(service.acceptPushedInteraction({ requestId: 'push-1', token, behavior: 'deny' }), false, 'single-use: the second delivery is rejected');
  assert.equal(service.acceptPushedInteraction({ requestId: 'push-1', token: 'wrong', behavior: 'deny' }), false);
  assert.equal(service.acceptPushedInteraction({ requestId: 'ghost', token: 'x', behavior: 'deny' }), false);
});

// ---------------------------------------------------------------------------
// Stage Tabs unit: resilient projection, draftClaim, showSession/idle, prepareDraft
// ---------------------------------------------------------------------------

test('projectStage retries a timed-out stage-tab lookup and patches the bound draft without projecting', async (t) => {
  let lookups = 0;
  const { service, projected, patches } = fixture(t, false, 7, null, {
    getStageTab: async () => {
      lookups += 1;
      if (lookups === 1) throw new Error('Bot Browser tab command timed out');
      const run = service.getRunInternals('s');
      return run ? { id: 9, uri: run.stageUri } : null;
    },
  });
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }, 'Hello.'));
  const run = service.getRunInternals('s');
  await run.queue;
  // Give the enqueued projectStage + deliverPatch chain a beat to settle.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await run.queue;
  assert.equal(lookups >= 2, true, 'the lookup was retried after the timeout');
  assert.equal(projected.filter((input) => input.role === 'stage').length, 0, 'no projection once the bound tab resolves');
  assert.equal(patches.length >= 1, true, 'the current state was patched onto the bound tab');
  assert.equal(patches.at(-1).state.sessionId, 's');
});

test('projectStage retries a failed projection before falling back to patch delivery', async (t) => {
  let attempts = 0;
  const { service, patches } = fixture(t, false, 7, null, {
    getStageTab: async () => null,
    project: async (input) => {
      attempts += 1;
      if (attempts < 3) throw new Error('Bot Browser tab command timed out');
      return { uri: `preview-metaapp://localhost${input.localPath}`, tabId: 11, announced: true };
    },
  });
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }, 'Hello.'));
  const run = service.getRunInternals('s');
  await run.queue;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await run.queue;
  assert.equal(attempts, 3, 'the projection was attempted three times');
  assert.equal(patches.length >= 1, true, 'delivery continued after the retried projection');
});

test('draftClaim reaches the stage-role projection for a brand-new session only', async (t) => {
  const { service, projected } = fixture(t);
  service.prepareSession('fresh', { draftClaim: true });
  let run = service.getRunInternals('fresh');
  await run.queue;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await run.queue;
  const stageProjection = projected.find((input) => input.sessionId === 'fresh' && input.role === 'stage');
  assert.equal(stageProjection?.draftClaim, true, 'session:start marks the first projection as a draft claim');

  // An old session (many user messages) never carries draftClaim.
  const oldSession = {
    cwd: '/tmp', sessionType: 'browser', assistantMode: true, metabotId: 1,
    metabotName: 'AI_Sunny', messages: [{ type: 'user' }, { type: 'user' }, { type: 'user' }],
  };
  const { service: service2, projected: projected2 } = fixture(t, false, 7, null, {
    getSession: (id) => id === 'old' ? oldSession : null,
  });
  service2.prepareSession('old');
  const oldRun = service2.getRunInternals('old');
  await oldRun.queue;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await oldRun.queue;
  const oldProjection = projected2.find((input) => input.sessionId === 'old' && input.role === 'stage');
  assert.equal(oldProjection?.draftClaim, false, 'an established session keeps the conservative adoption rule');
});

test('showSession redelivers an existing run and creates a resting idle run otherwise', async (t) => {
  const { service, patches, activations } = fixture(t);
  // Existing run: state is re-delivered through the projectStage fast path.
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }, 'Hello.'));
  const run = service.getRunInternals('s');
  await run.queue;
  const patchesBefore = patches.length;
  service.showSession('s');
  await run.queue;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await run.queue;
  assert.equal(patches.length > patchesBefore, true, 'the current state was re-delivered');
  assert.deepEqual(activations, ['s'], 'showSession itself never activates the tab');

  // No run: a resting idle run appears with the idle copy and no activation.
  service.showSession('opened-old');
  const idleRun = service.getRunInternals('opened-old');
  assert.ok(idleRun, 'an idle run was created for the opened session');
  assert.equal(idleRun.state.family, 'idle');
  assert.equal(idleRun.state.kicker, 'AI_Sunny', 'idle kicker is the bot name');
  assert.equal(idleRun.state.headline, "I'm here whenever you're ready");
  assert.equal(idleRun.state.caption, '');
  await idleRun.queue;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await idleRun.queue;
  const idlePatch = patches.find((input) => input.state?.family === 'idle');
  assert.ok(idlePatch, 'the idle state reached the stage tab');
  assert.deepEqual(activations, ['s'], 'the idle run never activates the tab');
});

test('a later human message replaces the idle run through the submissionId check', async (t) => {
  const { service } = fixture(t);
  service.showSession('opened-old');
  const idleRun = service.getRunInternals('opened-old');
  const idleTurnId = idleRun.state.turnId;
  await idleRun.queue;
  service.observeMessage('opened-old', message('u2', 'user', { origin: 'user', submissionId: 'sub-2' }, 'Now do the thing.'));
  const nextRun = service.getRunInternals('opened-old');
  assert.notEqual(nextRun.state.turnId, idleTurnId, 'the human turn replaced the idle run');
  assert.equal(nextRun.state.family === 'idle', false);
});

test('prepareDraft patches the tab frame with an unclaimed idle draft identity', async (t) => {
  const { service, patches } = fixture(t);
  const result = await service.prepareDraft({ tabId: 5, metabotId: 2 });
  assert.equal(result.ok, true);
  const draft = patches.at(-1);
  assert.equal(draft.state.draft, true);
  assert.equal(draft.state.family, 'idle');
  assert.equal(draft.state.botName, 'Builder阿码');
  assert.match(String(draft.state.botAvatar), /^avatars\/[0-9a-f]{16}\./, 'the avatar is a stage asset');
  assert.equal(draft.state.sessionId, '', 'the draft carries no session claim');

  const fallback = await service.prepareDraft({ tabId: 5, metabotId: null });
  assert.equal(fallback.ok, true);
  const fallbackDraft = patches.at(-1);
  assert.equal(fallbackDraft.state.botName, 'Twin', 'null metabotId falls back to the default Twin name');

  const invalid = await service.prepareDraft({ tabId: 'nope' });
  assert.equal(invalid.ok, false);
});

test('NFT worker avatar fallback, speaking transition, and async remote avatar resolution keep worker avatar on stage', async (t) => {
  const nftWorker = {
    name: 'Builder阿码',
    avatar: 'nft://mrc721/624df3e5?owner=1Ax&metaid=idq1',
    avatar_fallback: 'data:image/png;base64,Q0M=',
    llm_id: 'brain',
    llm_provider: 'test',
  };
  const remoteWorker = {
    name: '阿墨',
    avatar: 'metafile://abcdef0123456789i0.png',
    avatar_fallback: null,
    llm_id: 'brain',
    llm_provider: 'test',
  };
  let openDelegations = [
    {
      attemptId: 'att-nft',
      workerMetabotId: 15,
      workerName: 'Builder阿码',
      workerAvatar: nftWorker.avatar_fallback,
      workerSessionId: 'ws-15',
      title: '测试任务',
      startedAt: Date.now() - 5000,
    },
  ];
  const { service } = fixture(t, false, 7, null, {
    getMetabotById: (id) => {
      if (id === 15) return nftWorker;
      if (id === 38) return remoteWorker;
      return { name: 'AI_Sunny', avatar: 'data:image/jpeg;base64,AA==', llm_id: 'brain', llm_provider: 'test' };
    },
    getSession: (id) => {
      if (id === 'target-session') {
        return { cwd: os.tmpdir(), sessionType: 'browser', assistantMode: true, metabotId: 15, metabotName: 'Builder阿码', metabotAvatar: nftWorker.avatar_fallback, messages: [] };
      }
      return { cwd: os.tmpdir(), sessionType: 'browser', assistantMode: true, metabotId: 1, metabotName: 'AI_Sunny', metabotAvatar: 'data:image/jpeg;base64,AA==', messages: [] };
    },
    listOpenDelegations: () => openDelegations,
    resolveAvatarAsync: async (ref) => (ref === remoteWorker.avatar ? 'data:image/png;base64,REQ=' : undefined),
  });

  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-nft' }, 'Delegate to 阿码'));
  const run = service.getRunInternals('s');
  await run.queue;

  // 1) local_worker_delegate uses avatar_fallback for nft:// workers.
  service.observeMessage('s', message('del-1', 'tool_use', {
    toolName: 'local_worker_delegate',
    toolUseId: 'call-nft',
    toolInput: { workerMetabotId: 15 },
  }));
  await run.queue;
  let workerNode = service.getState('s').topology.nodes.find((n) => n.kind === 'worker');
  assert.equal(workerNode.label, 'Builder阿码');
  assert.match(String(workerNode.avatar), /^avatars\/[0-9a-f]{16}\.png$/);
  assert.ok(fs.existsSync(path.join(run.stageDir, workerNode.avatar)));

  // 2) Speaking clears topology temporarily, then twin_task_status and twin_task_accept keep lastWorker identity + avatar.
  service.observeMessage('s', message('ack-1', 'assistant', { isFinal: true }, '已经派给阿码了。'));
  await run.queue;
  assert.equal(service.getState('s').family, 'speaking');
  service.observeMessage('s', message('status-1', 'tool_use', { toolName: 'twin_task_status', toolUseId: 'st-1', toolInput: { taskId: 't1' } }));
  await run.queue;
  workerNode = service.getState('s').topology.nodes.find((n) => n.kind === 'worker');
  assert.equal(workerNode.label, 'Builder阿码');
  assert.match(String(workerNode.avatar), /^avatars\/[0-9a-f]{16}\.png$/);

  service.observeMessage('s', message('accept-1', 'tool_use', { toolName: 'twin_task_accept', toolUseId: 'ac-1', toolInput: { stepId: 'st1' } }));
  await run.queue;
  workerNode = service.getState('s').topology.nodes.find((n) => n.kind === 'worker');
  assert.equal(service.getState('s').family, 'verification');
  assert.equal(workerNode.label, 'Builder阿码');
  assert.match(String(workerNode.avatar), /^avatars\/[0-9a-f]{16}\.png$/);

  // 3) idbots_session_insert_user_message resolves targetSessionId bot avatar.
  service.observeMessage('s', message('ins-1', 'tool_use', {
    toolName: 'idbots_session_insert_user_message',
    toolUseId: 'ins-call',
    toolInput: { targetSessionId: 'target-session', message: 'hello' },
  }));
  await run.queue;
  workerNode = service.getState('s').topology.nodes.find((n) => n.kind === 'worker');
  assert.equal(workerNode.label, 'Builder阿码');
  assert.match(String(workerNode.avatar), /^avatars\/[0-9a-f]{16}\.png$/);

  // 4) Async remote metafile:// worker avatar resolves and patches the waiting stage.
  openDelegations = [
    {
      attemptId: 'att-remote',
      workerMetabotId: 38,
      workerName: '阿墨',
      workerAvatarRef: remoteWorker.avatar,
      workerSessionId: 'ws-38',
      title: '设计任务',
      startedAt: Date.now() - 2000,
    },
  ];
  service.observeComplete('s');
  await run.queue;
  await waitFor(() => Boolean(service.getState('s').topology.nodes.find((n) => n.kind === 'worker')?.avatar));
  await run.queue;
  workerNode = service.getState('s').topology.nodes.find((n) => n.kind === 'worker');
  assert.equal(workerNode.label, '阿墨');
  assert.match(String(workerNode.avatar), /^avatars\/[0-9a-f]{16}\.png$/);
});

// 2026-11-20 cross-session bleed (owner report): every Studio session of one
// Twin shares ONE stage page (botKey adoption). Nothing used to stop a
// FINISHED session's run from re-delivering its resting screen — session B's
// last reply surfaced in session A whenever the global HUD refresh re-patched
// B after A's turn completed. Three regression gates below.

test('a finished sibling run cannot re-capture the shared stage after the revealed session completes', async (t) => {
  // The task HUD changes on every read — exactly what a finished run's
  // companions signature looks like after the board moved underneath it.
  let hudReads = 0;
  const { service, patches } = fixture(t, false, 7, null, {
    getLiveTaskHud: () => ({ queuedDecisions: 0, tasks: [{ id: `t-${++hudReads}`, title: 'moved', state: 'in_progress', accepted: 0, total: 1 }] }),
  });
  // Session B works a turn and finishes (its resting screen stays in the run).
  service.observeMessage('b', message('b-u1', 'user', { origin: 'user', submissionId: 'b-sub-1' }, 'Search the news.'));
  service.observeMessage('b', message('b-final', 'assistant', { isFinal: true }, 'Search done — here is the summary.'));
  service.observeComplete('b');
  const runB = service.getRunInternals('b');
  await runB.queue;
  assert.equal(service.getState('b').family, 'complete');

  // The owner reveals session A and its turn completes.
  service.showSession('a');
  const runA0 = service.getRunInternals('a');
  await runA0.queue;
  const afterReveal = patches.length;
  service.observeMessage('a', message('a-u1', 'user', { origin: 'user', submissionId: 'a-sub-1' }, 'Continue our discussion.'));
  service.observeMessage('a', message('a-final', 'assistant', { isFinal: true }, 'Back with the analysis.'));
  service.observeComplete('a');
  const runA = service.getRunInternals('a');
  await runA.queue;
  const afterATurn = patches.length;
  assert.ok(afterATurn > afterReveal, 'the revealed session keeps patching');
  assert.ok(patches.slice(afterReveal, afterATurn).every((p) => p.state.sessionId === 'a'), 'only the revealed session reaches the shared page');

  // The completion broadcast refreshes every run with changed HUD data —
  // finished runs must be frozen, not re-delivered over A's resting screen.
  service.refreshChiefOfStaffHud();
  await Promise.all([runA.queue, runB.queue]);
  assert.equal(patches.length, afterATurn, 'a global refresh must not churn finished runs onto the shared page');
  service.refreshChiefOfStaffHud('b');
  await runB.queue;
  assert.equal(patches.length, afterATurn, 'even a targeted refresh must not re-deliver a finished run');
});

test('a finished run with companions on the rail stops its 10s refresh timer', async (t) => {
  const { service } = fixture(t, false, 7, null, {
    listActivePrivateChats: () => [{ id: 'p1', name: 'Peer', status: 'open', updatedAt: 1 }],
  });
  service.observeMessage('s', message('u1', 'user', { origin: 'user', submissionId: 'sub-1' }, 'Chat with the peer.'));
  const run = service.getRunInternals('s');
  await run.queue;
  assert.ok(run.state.activePeers?.length, 'the rail carries the peer');
  assert.ok(run.companionsTimer, 'live companions arm the periodic rail refresh');
  service.observeComplete('s');
  await run.queue;
  assert.equal(run.companionsTimer, null, 'finishing must stop the periodic rail refresh');
});

test('background session patches hold while another session is revealed and deliver on reveal', async (t) => {
  const { service, patches } = fixture(t);
  service.showSession('a');
  service.observeMessage('a', message('a-u1', 'user', { origin: 'user', submissionId: 'a-sub-1' }, 'Work here.'));
  const runA = service.getRunInternals('a');
  await runA.queue;
  const afterReveal = patches.length;

  // Background activity in session B (a scheduled turn streams without any
  // human message): its patches must hold, A's scene stays on the page.
  service.observeMessage('b', message('b-tool', 'tool_use', { toolName: 'bash', toolUseId: 't1' }));
  const runB = service.getRunInternals('b');
  await runB.queue;
  service.observeMessage('b', message('b-final', 'assistant', { isFinal: true }, 'Background result.'));
  await runB.queue;
  assert.ok(patches.slice(afterReveal).every((p) => p.state.sessionId === 'a'), 'no background session content reaches the shared stage while A is revealed');

  // Revealing B delivers its held state immediately.
  service.showSession('b');
  await Promise.all([runA.queue, runB.queue]);
  assert.ok(patches.slice(afterReveal).some((p) => p.state.sessionId === 'b'), 'reveal delivers the held background state');
  assert.ok(patches.slice(afterReveal).every((p) => ['a', 'b'].includes(p.state.sessionId)), 'only revealed sessions ever deliver');
});

function taskProgress(accepted, owned = true) {
  return buildStudioLiveTaskHud({
    cards: [{
      id: 'task', title: 'Review the handoff', stage: 'active', managedState: 'in_progress',
      progress: { accepted, total: 8 },
    }],
    sessionOwnedTaskIds: new Set(owned ? ['task'] : []),
    rawQueuedDecisions: 0,
    studioBusy: false,
  });
}

test('the ledger keeps a delegated HUD live after the Studio turn ends, including a failed Director turn', async (t) => {
  const SQL = await require('sql.js')();
  const db = new SQL.Database();
  t.after(() => db.close());
  const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
  const store = new LongTermTaskStore(db, () => {});
  const task = store.createTask({
    title: 'Handoff', goal: 'Review two revisions',
    subtasks: Array.from({ length: 8 }, (_, i) => ({ title: 'Step ' + i, acceptanceCriteria: ['reviewed'] })),
  }, 'owner').value;
  const { subtasks } = store.activateTask(task.id, 'owner').value;
  const accept = ({ id }) => {
    assert.ok(store.beginSubtask(id, 'twin').ok);
    assert.ok(store.acceptSubtask(id, 'twin', 'reviewed').ok);
  };
  subtasks.slice(0, 5).forEach(accept);
  let open = [{ attemptId: 'a', workerMetabotId: 2, workerName: 'Worker', startedAt: 1 }];
  const { service, patches } = fixture(t, true, 7, async () => {
    throw new Error('Director returned an empty scene');
  }, {
    listOpenDelegations: () => open,
    listCollaboratingWorkers: () => open.map(item => ({ id: item.attemptId, name: item.workerName, direction: 'dispatch' })),
    getLiveTaskHud: () => buildStudioLiveTaskHud({
      cards: store.listBoard().cards, sessionOwnedTaskIds: new Set([task.id]), rawQueuedDecisions: 0, studioBusy: false,
    }),
  });
  service.observeMessage('s', message('u', 'user'));
  service.observeMessage('s', message('tool', 'tool_use', { toolName: 'conversation_search', toolUseId: 'search' }));
  const run = service.getRunInternals('s');
  await waitFor(() => run.state.metrics.fallbackCount === 1, 3000);
  assert.equal(run.state.metrics.fallbackCount, 1);
  service.observeComplete('s');
  await run.queue;
  assert.equal(run.state.family, 'waiting');
  assert.equal(run.state.activeWorkers[0].direction, 'dispatch');

  assert.equal(run.state.taskHud.tasks[0].accepted, 5);
  const unsubscribe = store.onTaskChanged(() => service.refreshChiefOfStaffHud());
  open = [];
  subtasks.slice(5, 7).forEach(accept);
  unsubscribe();
  await run.queue;
  assert.equal(patches.at(-1).state.taskHud.tasks[0].accepted, 7);
  assert.deepEqual(patches.at(-1).state.activeWorkers, []);
  assert.equal(run.awaitingDelegation, false);
  assert.equal(run.delegationTimer, null);
  assert.notEqual(run.state.family, 'waiting', 'closed workers no longer own the wait headline');
  const count = patches.length;
  service.refreshChiefOfStaffHud('s');
  await run.queue;
  assert.equal(patches.length, count, 'unchanged progress never churns revisions');
  assert.equal(run.state.metrics.directorCalls, 1);
  open = [{ attemptId: 'revision', workerMetabotId: 2, workerName: 'Echo', startedAt: 2 }];
  service.refreshChiefOfStaffHud('s');
  await run.queue;
  assert.equal(run.state.family,'waiting');
  assert.equal(run.awaitingDelegation,true);
  open = [];
  service.refreshChiefOfStaffHud('s');
  await run.queue;
  assert.equal(run.awaitingDelegation,false);
});

test('an unchanged wait headline does not freeze dispatch on the worker recheck', async (t) => {
  let direction = 'dispatch';
  let lookupFailed = false;
  const { service, patches } = fixture(t, false, 7, null, {
    delegationRecheckMs: 20,
    listOpenDelegations: () => {
      if (lookupFailed) throw new Error('unavailable');
      return [{ attemptId: 'a', workerMetabotId: 2, workerName: 'Worker', startedAt: 1 }];
    },
    listCollaboratingWorkers: () => [{ id: 'a', name: 'Worker', direction }],
  });
  service.observeMessage('s', message('u', 'user'));
  service.observeComplete('s');
  const run = service.getRunInternals('s');
  await run.queue;
  assert.equal(run.state.activeWorkers[0].direction, 'dispatch');
  lookupFailed = true;
  service.refreshChiefOfStaffHud('s');
  assert.equal(run.awaitingDelegation, true, 'a failed lookup cannot announce completion');
  lookupFailed = false;
  direction = 'working';
  await waitFor(() => patches.at(-1)?.state.activeWorkers[0].direction === 'working');
  assert.equal(patches.at(-1).state.activeWorkers[0].direction, 'working');
  assert.equal(run.state.family, 'waiting');
  assert.equal(run.state.phaseStartedAt, 1);
});

test('restoring a completed turn refreshes the legacy completion label without rewriting the reply or the evidence', async t => {
  const original = fixture(t);
  original.service.observeMessage('s', message('m', 'user'));
  original.service.observeComplete('s');
  const saved = {...original.service.getState('s'), family:'complete', kicker:'已完成', headline:'Paper class',
    caption:'3 sheets short', captionSource:'specific', reportUri:'preview-metaapp://localhost/reports/sheet.html'};
  const restored = fixture(t, false, 7, null, { loadPersistedState:()=>saved, getLanguage:()=>'zh',
    getLiveTaskHud:()=>({queuedDecisions:1,hasSessionReview:true,hasSessionTasks:false,tasks:[]}) });
  restored.service.showSession('s');
  await restored.service.getRunInternals('s').queue;
  const state = restored.service.getState('s');
  assert.equal(state.kicker,'本轮已结束');
  assert.equal(state.taskHud.hasSessionReview,true);
  assert.equal(state.headline,saved.headline);
  assert.equal(state.caption,saved.caption);
  assert.equal(state.reportUri,saved.reportUri);
});

test('a resting Studio updates its own held review without restarting work or adopting old requests', async t => {
  const card = { id:'s', stage:'active', managedState:'waiting_owner', title:'Class', currentWaitNote:'acceptance proposed: Sheet ready',
    progress:{accepted:0,total:1} };
  const make = (row,owned=true)=>buildStudioLiveTaskHud({
    cards:[row],sessionOwnedTaskIds:new Set(owned?['s']:[]),studioBusy:false,rawQueuedDecisions:0,
  });
  let hud = make(card);
  const {service,patches}=fixture(t,false,7,null,{getLiveTaskHud:()=>hud});
  service.observeMessage('s',message('m','user'));
  service.observeComplete('s');
  const run=service.getRunInternals('s');
  await run.queue;
  assert.equal(run.state.taskHud.queuedDecisions,1);
  assert.equal(run.state.taskHud.hasSessionTasks,false);
  assert.equal(run.companionsTimer,null);
  hud=null;
  service.refreshChiefOfStaffHud();
  await run.queue;
  assert.equal(run.state.taskHud,null,'accepting or cancelling from the task page removes stale owner requests');
  assert.equal(run.companionsTimer,null);
  const before=patches.length;
  hud=make(card,false);
  service.refreshChiefOfStaffHud();
  await run.queue;
  assert.equal(patches.length,before);
  assert.equal(make({...card,stage:'paused'}),null);
  assert.equal(make(card).tasks[0].currentSubtask,'Sheet ready');
});

test('only an open session task can refresh the visible resting HUD, and closing it clears the row', async (t) => {
  let hud = taskProgress(5);
  const { service, patches } = fixture(t, false, 7, null, {
    getLiveTaskHud: (id) => id === 'owner' ? hud : taskProgress(0, false),
  });
  for (const id of ['owner', 'other']) {
    service.observeMessage(id, message('u', 'user'));
    service.observeComplete(id);
    await service.getRunInternals(id).queue;
  }
  const owner = service.getRunInternals('owner');
  const before = patches.length;
  hud = taskProgress(6);
  service.refreshChiefOfStaffHud();
  await owner.queue;
  assert.equal(patches.length, before, 'hidden task activity cannot capture a sibling stage');
  service.showSession('owner');
  await waitFor(() => patches.at(-1)?.state.sessionId === 'owner');
  assert.equal(patches.at(-1).state.sessionId, 'owner');
  assert.equal(patches.at(-1).state.taskHud.tasks[0].accepted, 6, 'revealing catches up with the board');
  hud = taskProgress(7);
  service.refreshChiefOfStaffHud();
  await owner.queue;
  assert.equal(patches.at(-1).state.taskHud.tasks[0].accepted, 7, 'review can continue after all workers exit');
  hud = null;
  service.refreshChiefOfStaffHud('owner');
  await owner.queue;
  assert.equal(patches.at(-1).state.taskHud, null);
  const settled = patches.length;
  hud = taskProgress(1, false);
  service.refreshChiefOfStaffHud();
  await owner.queue;
  assert.equal(patches.length, settled, 'a machine-wide task alone does not restart a resting HUD');
});

for (const [sessionType, metadata] of [['local', { sourceChannel: 'orchestrator' }], ['local', {}], ['browser', { sourceChannel: 'orchestrator' }]]) {
  test(`DC-51: ${sessionType} ${metadata.sourceChannel ?? 'unlabelled'} intake cannot strand Studio on dispatch`, async (t) => {
    let direction = 'dispatch';
    const { service, session, patches } = fixture(t, false, 7, null, {
      getSession: (id) => id === 's' ? session : { ...session, sessionType, metabotId: 2 },
      listOpenDelegations: () => direction ? [{ attemptId: 'a', workerMetabotId: 2, workerName: 'Echo', startedAt: 1 }] : [],
      listCollaboratingWorkers: () => direction ? [{ id: 'a', name: 'Echo', direction }] : [],
    });
    service.observeMessage('s', message('u', 'user'));
    service.observeMessage('s', message('d', 'tool_use', { toolName: 'local_worker_delegate', toolUseId: 'd' }));
    const owner = service.getRunInternals('s');
    await owner.queue;
    service.observeMessage('worker-session', message('w', 'user', metadata));
    await service.getRunInternals('worker-session')?.queue;
    direction = 'working';
    service.observeComplete('s');
    await owner.queue;
    assert.equal(patches.at(-1)?.state.family, 'waiting');
    direction = 'verifying';
    service.refreshChiefOfStaffHud('s');
    await owner.queue;
    assert.equal(patches.at(-1)?.state.activeWorkers[0]?.direction, 'verifying');
    direction = null;
    service.refreshChiefOfStaffHud('s');
    await owner.queue;
    assert.equal(patches.at(-1)?.state.family, 'complete');
    assert.ok(patches.every((patch) => patch.state.sessionId === 's'));
  });
}

test('DC-81 the latest owner task outranks the end of the chat turn until its own receipt arrives', async t => {
  const { studioTurnHandoff, studioStageForDisplay } = require('../dist-electron/main/services/studioLiveStageModel.js');
  const task = {id:'one',title:'Screening',originSessionId:'s',originChannel:'studio',originMessageId:'m',
    stage:'active',managedState:'in_progress',currentAssigneeMetabotId:2,participants:[{id:2,name:'Mark V'}],
    progress:{accepted:0,total:3},currentProgressNote:'submitted for review: private draft file /tmp/seat.md'};
  const handoff = (cards, receipt=false, language='zh') => studioTurnHandoff(cards,'s','m',language,
    (id, taskId) => receipt && id === 'm' && taskId === 'one');
  assert.equal(handoff([{...task,originSessionId:'elsewhere'}]),undefined);
  assert.equal(handoff([{...task,originMessageId:'earlier'}]),undefined);
  assert.equal(handoff([{...task,stage:'cancelled'}]),undefined);
  assert.equal(handoff([{...task,parentTaskId:'another'}]),undefined);
  assert.equal(handoff([task,{...task,id:'two'}]),undefined);
  assert.match(handoff([{...task,managedState:'waiting_owner'}]).headline,/等你确认/);
  assert.match(handoff([{...task,managedState:'waiting_external'}]).headline,/外部/);
  const hudFor = (cards,receipt=false,language='zh') => buildStudioLiveTaskHud({cards,
    turnHandoff:handoff(cards,receipt,language),language,sessionOwnedTaskIds:new Set(['one']),
    studioBusy:false,rawQueuedDecisions:0});
  let hud = hudFor([task]);
  assert.equal(hud.tasks[0].currentSubtask,'Mark V · 原件已提交，等待复验');
  assert.equal(hudFor([task],false,'en').tasks[0].currentSubtask,'Mark V · Submitted · awaiting verification');
  const {service,patches}=fixture(t,false,7,null,{getLiveTaskHud:()=>hud,getLanguage:()=>'zh'});
  service.observeMessage('s',message('m','user'));
  service.observeComplete('s');
  const run=service.getRunInternals('s');
  await run.queue;
  assert.equal(service.getState('s').headline,'底稿已交回，等待核验');
  assert.equal(patches.at(-1).state.headline,service.getState('s').headline);
  assert.doesNotMatch(patches.at(-1).state.caption,/private draft/);
  for (const extra of [{family:'waiting'},{interaction:{}},{orderbook:{}},{reportUri:'preview-metaapp://localhost/report'}]) {
    const state={...run.state,...extra};
    assert.equal(studioStageForDisplay(state),state);
  }
  const done={...task,stage:'done',acceptanceDelegate:true};
  assert.equal(hudFor([done]),null,'no claim without a matching receipt');
  assert.equal(hudFor([{...done,acceptanceDelegate:false}],true),null);
  hud=hudFor([done],true);
  service.refreshChiefOfStaffHud();
  await run.queue;
  assert.match(patches.at(-1).state.caption,/通知中心/);
  assert.equal(patches.at(-1).state.kicker,'已交付');
  assert.equal(hud.hasSessionTasks,false);
  assert.deepEqual(hud.tasks,[]);
  assert.match(handoff([done],true,'en').headline,/verified/);
});

test('DC-81 the last Worker is not labeled as the author of the Twin summary', async t => {
  const {service,patches}=fixture(t,false,7,null,{
    listOpenDelegations:()=>[{workerName:'Mark VI',title:'Draft',startedAt:0,phase:'back_office_verifying',reviewStage:'consolidating'}],
    listCollaboratingWorkers:()=>[{id:'verify:job',name:'Mark VI',direction:'consolidating'},
      {id:'job2',name:'Other',direction:'working'}],
  });
  service.observeMessage('s',message('m','user'));
  service.observeComplete('s');
  await service.getRunInternals('s').queue;
  const state=patches.at(-1).state;
  assert.match(state.headline,/AI_Sunny is preparing/);
  assert.deepEqual(state.activeWorkers.map(w=>w.name),['Other']);
  assert.ok(!state.participants.includes('Mark VI'));
});

test('DC-80 cold restore never promotes the previous browser tab or cached report to the new assignment', async t => {
  const old = 'preview-metaapp://localhost/reports/previous.html';
  const latest = 'preview-metaapp://localhost/reports/current.html';
  const initial = fixture(t);
  initial.service.observeMessage('s', message('hello', 'user'));
  initial.service.observeComplete('s');
  for (const [family, receipt, expected] of [
    ['report-ready', null, null], ['complete', null, null], ['waiting', null, null],
    ['waiting', latest, latest], ['report-ready', latest, latest], ['idle', 'https://example.com', null],
    ['report-ready', () => { throw Error('offline'); }, null],
  ]) {
    const saved = { ...initial.service.getState('s'), family, headline:'previous report', reportUri:family === 'waiting' ? null : old };
    const { session, service } = fixture(t, false, 7, null, {
      currentReportUri: typeof receipt === 'function' ? receipt : () => receipt,
      loadPersistedState: () => saved,
    });
    session.browserUri = old;
    service.showSession('s');
    const run = service.getRunInternals('s');
    await run.queue;
    assert.equal(run.state.reportUri ?? null, expected);
    assert.equal(run.reportProjected, !!expected);
    assert.equal(run.state.family === 'report-ready', !!expected);
    assert.notEqual(run.state.headline, 'previous report');
    assert.equal(session.browserUri, old, 'the old browser tab is left intact');
  }
});

test('DC-60: restoring busy Studio never labels an old daily report as the current result',async t=>{
  const {service,session,activations}=fixture(t,false,7,null,{
    listOpenDelegations:()=>[{attemptId:'new',workerMetabotId:2,workerName:'Echo',startedAt:2}],
  });
  session.browserUri='preview-metaapp://localhost/tmp/daily-reports/old.html';
  service.showSession('s');
  const run=service.getRunInternals('s');
  await run.queue;
  assert.equal(run.state.family,'waiting');
  assert.ok(!run.state.reportUri);
  assert.equal(run.reportProjected,false);
  assert.deepEqual(activations,[]);
});

test('DC-61B: a busy Studio does not restart an old decision, even within a task tree', () => {
  const old = { id: 'old', title: 'DC-58', stage: 'active', managedState: 'waiting_owner', progress: { accepted: 2, total: 3 } };
  const next = { ...old, id: 'new', title: 'DC-61B', managedState: 'in_progress' };
  const hud = (cards, studioBusy = true) => buildStudioLiveTaskHud({
    cards, sessionOwnedTaskIds: new Set(['old', 'new']), studioBusy, rawQueuedDecisions: 1,
  });
  assert.equal(hud([old]).hasSessionTasks, false, 'no background progress while waiting for the next dispatch');
  assert.equal(hud([old], false).queuedDecisions, 1, 'the decision remains available');
  assert.equal(hud([old, { ...old, id: 'revision', parentTaskId: 'old' }], false).queuedDecisions, 1);
  for (const cards of [[old], [old, next], [{ ...old, parentTaskId: 'new' }, next], [old, { ...next, parentTaskId: 'old' }]]) {
    const model = hud(cards);
    const held = model.tasks.find(t => t.id === 'old');
    assert.equal(held.state, 'waiting_owner');
    assert.equal(held.isCurrent, false);
    if (cards.length > 1) {
      assert.equal(model.hasSessionTasks, true);
      assert.equal(model.tasks.find(t => t.id === 'new').isCurrent, true);
    }
  }
});

const tradeCall = () => message('trade-use', 'tool_use', {
  toolUseId: 'trade-call-id', toolName: 'orderbook_take',
  toolInput: { side: 'buy', amount: '1', pair: 'MC/SPACE', notes: 'private call details' },
});
const tradeApproval = () => ({
  requestId: 'desktop-only-id', toolName: 'AskUserQuestion', ownerOnly: true, timeoutDefault: 'deny',
  toolInput: {
    questions: [{ question: 'Private order confirmation?', options: [{ label: 'Yes' }] }],
    context: { requestedToolName: 'orderbook_take', requestedToolInput: { address: 'private recipient' } },
  },
});

test('orderbook approval uses a redacted waiting scene without a web permission or a response path', async (t) => {
  const { service, patches, responses, calls } = fixture(t, true, 7, null, { getLanguage: () => 'zh' });
  service.observeMessage('s', message('u1', 'user'));
  service.observeMessage('s', message('speaking', 'assistant'));
  service.observeMessage('s', tradeCall());
  const run = service.getRunInternals('s');
  await run.queue;
  assert.equal(run.state.family, 'chain-transfer');
  assert.equal(service.presentInteraction('s', tradeApproval()), 'declined');
  assert.equal(run.state.family, 'owner-needed');
  assert.equal(run.state.headline, '等待你授权交易');
  assert.equal(run.state.interaction, null);
  assert.equal(run.interactionTimer, null);
  assert.deepEqual(service.listPresentedRequestIds(), []);
  service.observeMessage('s', message('busy', 'assistant', { isThinking: true }));
  service.observeMessage('s', message('steer', 'user', { interactionKind: 'steer' }));
  service.observeMessageUpdate('s', 'speaking', 'Done.', { isFinal: true });
  service.clearInteraction('s', 'unrelated-id');
  await run.queue;
  assert.equal(patches.at(-1).state.orderbook.status, 'waiting_owner');
  assert.doesNotMatch(JSON.stringify(patches), /desktop-only-id|trade-call-id|private (order|recipient|call)/i);
  service.acceptPushedInteraction({ requestId: 'desktop-only-id', token: 'bogus', behavior: 'allow' });
  assert.deepEqual(responses, []);
  assert.deepEqual(calls, []);
  assert.equal(service.clearInteraction('s', 'desktop-only-id'), 'absent');
  assert.equal(run.state.orderbook.status, 'executing');
  service.observeMessage('s', message('timeout', 'tool_result', {
    toolUseId: 'trade-call-id', isError: true,
  }, 'Error: orderbook_take failed: Orderbook approval timed out after 60 seconds.'));
  service.observeComplete('s');
  await run.queue;
  assert.equal(run.state.orderbook.status, 'expired');
  assert.equal(run.state.family, 'problem');
  assert.equal(run.state.transient, null);
  assert.doesNotMatch(JSON.stringify(run.state), /已完成|重试|换个办法|正在想怎么做/);
});

test('a blocked order stays unsubmitted after speech, stream updates and completion, then resets on the next turn', async (t) => {
  const { service, patches } = fixture(t, false, 7, null, { getLanguage: () => 'zh' });
  service.observeMessage('s', message('u1', 'user', {}, '买 1 MC'));
  service.observeMessage('s', tradeCall());
  const error = 'Error: orderbook_take failed: Real chain write refused: signing and broadcasting are disabled in isolated development.';
  service.observeMessage('s', message('blocked', 'tool_result', {
    isError: true, toolResult: error, error, toolUseId: 'trade-call-id',
  }, error));
  assert.equal(service.getState('s').headline, '交易未提交');
  assert.equal(service.getState('s').transient, null);
  service.observeMessage('s', message('reply', 'assistant', { isStreaming: true }, '已完成'));
  service.observeMessageUpdate('s', 'reply', '已完成', { isFinal: true });
  service.observeComplete('s');
  await service.getRunInternals('s').queue;
  const final = patches.at(-1).state;
  assert.equal(final.family, 'problem');
  assert.equal(final.orderbook.status, 'not_submitted');
  assert.doesNotMatch(JSON.stringify(final), /已完成|重试|换个办法|isolated development/);
  service.observeMessage('s', message('u2', 'user', {}, 'Tell me a joke.'));
  service.observeMessage('s', message('reply-2', 'assistant', {}, 'A joke.'));
  service.observeComplete('s');
  await service.getRunInternals('s').queue;
  assert.equal(service.getState('s').family, 'complete');
  assert.equal(service.getState('s').orderbook, undefined);
  assert.equal(service.getState('s').headline, 'A joke.');
});

test('an interrupted order waits for verification even on restore, and a verified receipt can settle the stage', async (t) => {
  let saved;
  const { service, patches } = fixture(t, false, 7, null, {
    savePersistedState: (_id, state) => { saved = state; },
  });
  service.observeMessage('s', message('u1', 'user'));
  service.observeMessage('s', tradeCall());
  service.presentInteraction('s', tradeApproval());
  const pendingSave = saved;
  service.observeError('s', 'network timeout');
  await service.getRunInternals('s').queue;
  assert.equal(service.getState('s').orderbook.status, 'unknown');
  const restored = fixture(t, false, 7, null, { loadPersistedState: () => pendingSave });
  restored.service.showSession('s');
  await restored.service.getRunInternals('s').queue;
  assert.equal(restored.service.getState('s').orderbook.status, 'unknown');
  assert.equal(restored.service.getState('s').family, 'problem');
  assert.deepEqual(restored.service.listPresentedRequestIds(), []);

  for (const [matchedAmount, status, family] of [['0.5', 'partial', 'problem'], ['1', 'verified', 'complete']]) {
    service.observeMessage('s', message('new-' + status, 'user'));
    service.observeMessage('s', tradeCall());
    service.observeMessage('s', message('receipt', 'tool_result', {
      toolUseId: 'trade-call-id', orderbookReceipt: {
        action: 'take', requestedAmount: '1', matchedAmount, side: 'buy',
        verified: true, broadcasted: true, txids: ['f'.repeat(64)], address: 'private recipient',
      },
    }));
    service.observeComplete('s');
    await service.getRunInternals('s').queue;
    const view = patches.at(-1).state;
    assert.equal(view.orderbook.status, status);
    assert.equal(view.family, family);
    assert.doesNotMatch(JSON.stringify(view), /private recipient|f{64}/);
  }
});

test('only the linked trade keeps a pending decision while Studio is busy', () => {
  const cards = ['trade', 'ordinary'].map(id => ({
    id, title: id, stage: 'active', managedState: 'waiting_owner', progress: { accepted: 0, total: 1 },
    currentProgressNote: 'stale progress', currentWaitNote: 'Review the order on the approval card',
  }));
  const hud = buildStudioLiveTaskHud({
    cards, sessionOwnedTaskIds: new Set(['trade', 'ordinary']), orderbookTaskIds: new Set(['trade']),
    studioBusy: true, rawQueuedDecisions: 4,
  });
  assert.equal(hud.queuedDecisions, 1);
  const trade = hud.tasks.find(task => task.id === 'trade');
  assert.equal(trade.state, 'waiting_owner');
  assert.equal(trade.currentSubtask, cards[0].currentWaitNote);
  assert.equal(trade.progressNote, undefined);
  assert.equal(trade.isCurrent, true);
  assert.equal(hud.hasSessionTasks, true);
  const ordinary = hud.tasks.find(task => task.id === 'ordinary');
  assert.equal(ordinary.state, 'waiting_owner');
  assert.equal(ordinary.isCurrent, false, 'a parked owner decision is not a live trade');
});

test('a newly parked trade replaces stale HUD progress even after a turn error', async (t) => {
  let waiting = false;
  const { service, patches } = fixture(t, false, 7, null, {
    getLiveTaskHud: () => buildStudioLiveTaskHud({
      cards: [{
        id: 'trade', title: 'Order', stage: 'active', progress: { accepted: 0, total: 1 },
        managedState: waiting ? 'waiting_external' : 'in_progress', currentProgressNote: 'Preparing order',
        currentWaitNote: waiting ? 'Check order history before submitting again.' : null,
      }],
      studioBusy: false, sessionOwnedTaskIds: new Set(['trade']), rawQueuedDecisions: 0,
    }),
  });
  service.observeMessage('s', message('u1', 'user'));
  service.observeMessage('s', tradeCall());
  service.observeError('s', 'timeout');
  waiting = true;
  service.refreshChiefOfStaffHud();
  await service.getRunInternals('s').queue;
  const state = patches.at(-1).state;
  assert.equal(state.orderbook.status, 'unknown');
  assert.equal(state.taskHud.tasks[0].state, 'waiting_external');
  assert.equal(state.taskHud.tasks[0].currentSubtask, 'Check order history before submitting again.');
  assert.doesNotMatch(JSON.stringify(state.taskHud), /Preparing order/);
});
