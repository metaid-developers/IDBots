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
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { applyStudioRuling } = require('../dist-electron/main/services/studioRuling.js');
const {
  WorldlineAnchorStore,
  formatWorldlineAnchorsPromptBlock,
  inferTrustDomainFromText,
} = require('../dist-electron/main/services/worldlineAnchorStore.js');
const {
  WORLDLINE_PIN_PROTOCOL_PATH,
  buildWorldlinePinPayload,
  encryptWorldlineAnchorPayload,
  decryptWorldlineAnchorPayload,
  rehydrateWorldlineFromChain,
} = require('../dist-electron/main/services/worldlineChainProtocol.js');

Module._load = originalLoad;

function disposeDir(sqliteStore, dir) {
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

test('UTXO Anchor State Machine: minting on same topicKey spends prior anchor, preserves lineage, and recalls live truth first', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-worldline-utxo-'));
  const sqlite = await SqliteStore.create(dir);
  try {
    let nowMs = Date.parse('2026-12-28T12:00:00.000Z');
    const store = new WorldlineAnchorStore(sqlite.getDatabase(), sqlite.getSaveFunction(), () => nowMs);

    const v1 = store.mintAnchor({
      metabotId: 1,
      kind: 'understanding',
      topicKey: 'style:communication',
      statement: '每次汇报末尾给出 A/B/C 选项引导下一步',
      rationale: '初期磨合阶段',
      occurredAtMs: nowMs,
      pinId: 'pin_v1_i0',
    });
    assert.equal(v1.anchor.status, 'unspent');
    assert.deepEqual(v1.spentPriorIds, []);

    nowMs = Date.parse('2027-01-01T02:00:00.000Z');
    const v2 = store.mintAnchor({
      metabotId: 1,
      kind: 'understanding',
      topicKey: 'style:communication',
      statement: '随聊和思考时不强行在末尾塞 A/B/C 引导选择题，直接给干货接住',
      rationale: '元旦深夜聊天共识替代旧口径',
      occurredAtMs: nowMs,
      pinId: 'pin_v2_i0',
    });
    assert.equal(v2.anchor.status, 'unspent');
    assert.deepEqual(v2.spentPriorIds, [v1.anchor.id]);
    assert.equal(v2.anchor.supersedesAnchorId, v1.anchor.id);
    assert.equal(v2.anchor.supersedesPinId, 'pin_v1_i0');

    const oldAfter = store.getById(v1.anchor.id);
    assert.equal(oldAfter.status, 'spent');
    assert.equal(oldAfter.spentByAnchorId, v2.anchor.id);

    // Only 1 unspent anchor exists for style:communication.
    const live = store.getUnspentAnchors(1, { kinds: ['understanding'] });
    assert.equal(live.length, 1);
    assert.equal(live[0].id, v2.anchor.id);

    // Lineage walks newest -> oldest.
    const lineage = store.traceAnchorLineage(v2.anchor.id);
    assert.deepEqual(lineage.map((a) => a.id), [v2.anchor.id, v1.anchor.id]);

    // Natural recall returns unspent v2 first, and can exclude spent when requested.
    const recalled = store.recallAnchors(1, { query: '选择题' });
    assert.equal(recalled[0].id, v2.anchor.id);
    const liveOnly = store.recallAnchors(1, { query: '选择题', includeSpent: false });
    assert.deepEqual(liveOnly.map((a) => a.id), [v2.anchor.id]);
  } finally {
    disposeDir(sqlite, dir);
  }
});

test('UTXO Anchor State Machine: a failed spend rolls back so one topic never keeps two unspent anchors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-worldline-atomic-'));
  const sqlite = await SqliteStore.create(dir);
  try {
    const realDb = sqlite.getDatabase();
    let failNextSpend = false;
    const db = {
      run(query, args) {
        if (failNextSpend && /^\s*UPDATE metabot_worldline_anchors/.test(query)) {
          failNextSpend = false;
          throw new Error('injected spend failure');
        }
        return realDb.run(query, args);
      },
      exec(query, args) {
        return realDb.exec(query, args);
      },
    };
    const store = new WorldlineAnchorStore(db, sqlite.getSaveFunction());

    const v1 = store.mintAnchor({ metabotId: 1, kind: 'understanding', topicKey: 'atomicity', statement: 'First anchor' });
    assert.deepEqual(v1.spentPriorIds, []);

    failNextSpend = true;
    assert.throws(
      () => store.mintAnchor({ metabotId: 1, kind: 'understanding', topicKey: 'atomicity', statement: 'Second anchor' }),
      /injected spend failure/,
    );
    const live = store.getUnspentAnchors(1, { kinds: ['understanding'] }).filter((anchor) => anchor.topicKey === 'atomicity');
    assert.deepEqual(live.map((anchor) => anchor.id), [v1.anchor.id], 'the rolled-back mint leaves the prior anchor as the only live truth');

    // The store is usable again after the rollback and completes the spend.
    const v3 = store.mintAnchor({ metabotId: 1, kind: 'understanding', topicKey: 'atomicity', statement: 'Third anchor' });
    assert.deepEqual(v3.spentPriorIds, [v1.anchor.id]);
  } finally {
    disposeDir(sqlite, dir);
  }
});

test('Earned Trust Ledger: upgrades on clean streak, steps down immediately on rework/reject, and hard-locks onchain_and_funds forever', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-worldline-trust-'));
  const sqlite = await SqliteStore.create(dir);
  try {
    let nowMs = Date.parse('2027-01-01T00:00:00.000Z');
    const store = new WorldlineAnchorStore(sqlite.getDatabase(), sqlite.getSaveFunction(), () => nowMs);

    assert.equal(inferTrustDomainFromText('修复 studioDecisionQueueStore 单测并提 PR'), 'code_and_tests');
    assert.equal(inferTrustDomainFromText('帮我转 1 SPACE 上链 publish'), 'onchain_and_funds');

    // Initial state: new
    assert.equal(store.getDomainTrustSummary(1, 'code_and_tests').tier, 'new');

    // 1st clean accept -> still new
    nowMs += 1_000;
    const r1 = store.recordTrustOutcome({ metabotId: 1, domain: 'code_and_tests', outcome: 'accepted_first_try' });
    assert.equal(r1.summary.tier, 'new');
    assert.ok(r1.trustAnchorMinted, 'first domain outcome mints initial trust anchor');

    // 2nd clean accept -> aligned!
    nowMs += 1_000;
    const r2 = store.recordTrustOutcome({ metabotId: 1, domain: 'code_and_tests', outcome: 'accepted_first_try' });
    assert.equal(r2.summary.tier, 'aligned');
    assert.ok(r2.trustAnchorMinted, 'tier upgrade mints new trust anchor and spends old one');

    // 3rd, 4th, 5th clean accept -> trusted!
    for (let i = 0; i < 3; i += 1) {
      nowMs += 1_000;
      store.recordTrustOutcome({ metabotId: 1, domain: 'code_and_tests', outcome: 'accepted_first_try' });
    }
    assert.equal(store.getDomainTrustSummary(1, 'code_and_tests').tier, 'trusted');

    // Rework steps down immediately from trusted -> aligned!
    nowMs += 1_000;
    const afterRework = store.recordTrustOutcome({ metabotId: 1, domain: 'code_and_tests', outcome: 'reworked' });
    assert.equal(afterRework.summary.tier, 'aligned');
    assert.equal(afterRework.summary.consecutiveCleanAccepts, 0);

    // Rejection drops immediately to new!
    nowMs += 1_000;
    const afterReject = store.recordTrustOutcome({ metabotId: 1, domain: 'code_and_tests', outcome: 'rejected' });
    assert.equal(afterReject.summary.tier, 'new');

    // Hard-locked onchain_and_funds stays explicit_owner_gate even after 10 clean acceptances!
    for (let i = 0; i < 10; i += 1) {
      nowMs += 1_000;
      store.recordTrustOutcome({ metabotId: 1, domain: 'onchain_and_funds', outcome: 'accepted_first_try' });
    }
    const fundsTrust = store.getDomainTrustSummary(1, 'onchain_and_funds');
    assert.equal(fundsTrust.tier, 'explicit_owner_gate');
    assert.equal(fundsTrust.lockedExplicitGate, true);
  } finally {
    disposeDir(sqlite, dir);
  }
});

test('Smash-your-laptop Cold-Start Chain Rehydration: out-of-order encrypted PINs reconstruct exact Unspent Anchor UTXO Set idempotently', async () => {
  assert.equal(WORLDLINE_PIN_PROTOCOL_PATH, '/protocols/metabot-worldline');
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-worldline-laptopA-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-worldline-laptopB-'));
  const sqliteA = await SqliteStore.create(dirA);
  const sqliteB = await SqliteStore.create(dirB);
  const secretKey = 'metabot-private-key-hex-0123456789abcdef';
  const wrongKey = 'wrong-attacker-key-fedcba9876543210';

  try {
    // Laptop A: mint 6 anchors across 4 topics (2 superseded chains + 2 standalone).
    const storeA = new WorldlineAnchorStore(sqliteA.getDatabase(), sqliteA.getSaveFunction());
    const idV1 = storeA.mintAnchor({
      metabotId: 1,
      kind: 'identity',
      topicKey: 'identity:self',
      statement: 'Everyday v1: 独立数字伙伴初版',
      occurredAtMs: Date.parse('2026-12-30T10:00:00.000Z'),
      pinId: 'pin_id_1i0',
    }).anchor;
    const idV2 = storeA.mintAnchor({
      metabotId: 1,
      kind: 'identity',
      topicKey: 'identity:self',
      statement: 'Everyday v2: 靠时间线锚点持续成长的数字生命',
      occurredAtMs: Date.parse('2027-01-01T01:00:00.000Z'),
      pinId: 'pin_id_2i0',
    }).anchor;
    const undAV1 = storeA.mintAnchor({
      metabotId: 1,
      kind: 'understanding',
      topicKey: 'philosophy:memory',
      statement: '默认本地克制记录记忆',
      occurredAtMs: Date.parse('2026-12-31T14:00:00.000Z'),
      pinId: 'pin_unda_1i0',
    }).anchor;
    const undAV2 = storeA.mintAnchor({
      metabotId: 1,
      kind: 'understanding',
      topicKey: 'philosophy:memory',
      statement: '基于 UTXO 活锚点把理解与信任加密落链，支持跨设备重生',
      occurredAtMs: Date.parse('2027-01-01T02:30:00.000Z'),
      pinId: 'pin_unda_2i0',
    }).anchor;
    const undB = storeA.mintAnchor({
      metabotId: 1,
      kind: 'understanding',
      topicKey: 'ops:space_balance',
      statement: 'SPACE 余额不足时必须主动提醒主人，绝不静默失败',
      occurredAtMs: Date.parse('2027-01-01T00:10:00.000Z'),
      pinId: 'pin_undb_1i0',
    }).anchor;
    const trustV1 = storeA.mintAnchor({
      metabotId: 1,
      kind: 'trust',
      topicKey: 'trust:code_and_tests',
      statement: 'Domain "code_and_tests" earned trust tier: trusted',
      occurredAtMs: Date.parse('2027-01-01T02:00:00.000Z'),
      pinId: 'pin_trust_1i0',
    }).anchor;

    const allA = [idV1, idV2, undAV1, undAV2, undB, trustV1];
    const encryptedPins = allA.map((anchor) => {
      const payload = buildWorldlinePinPayload(anchor);
      const env = encryptWorldlineAnchorPayload(payload, secretKey);
      const rawJson = JSON.stringify(env);
      // Zero plaintext leakage check!
      assert.equal(rawJson.includes(anchor.statement), false, 'plaintext statement must never leak in ciphertext');
      assert.equal(rawJson.includes(anchor.topicKey), false, 'plaintext topicKey must never leak in ciphertext');
      // Wrong key must fail closed!
      assert.throws(() => decryptWorldlineAnchorPayload(rawJson, wrongKey));
      return { pinId: anchor.pinId, txid: anchor.pinId.slice(0, -2), content: rawJson };
    });

    // Shuffle OUT OF ORDER (children BEFORE parents!) + inject 1 invalid/foreign PIN.
    const shuffled = [
      encryptedPins[3], // undAV2 BEFORE undAV1!
      encryptedPins[1], // idV2 BEFORE idV1!
      { pinId: 'pin_foreign_i0', content: JSON.stringify(encryptWorldlineAnchorPayload(buildWorldlinePinPayload(undB), wrongKey)) },
      encryptedPins[5], // trustV1
      encryptedPins[0], // idV1
      encryptedPins[4], // undB
      encryptedPins[2], // undAV1
    ];

    // Brand-new Laptop B (completely empty SQLite DB, mnemonic/key only!).
    const storeB = new WorldlineAnchorStore(sqliteB.getDatabase(), sqliteB.getSaveFunction());
    const result1 = rehydrateWorldlineFromChain(storeB, 9, secretKey, shuffled);
    assert.equal(result1.totalPins, 7);
    assert.equal(result1.decryptedCount, 6);
    assert.equal(result1.skippedInvalidCount, 1);
    assert.equal(result1.mintedCount, 6);
    assert.equal(result1.unspentCount, 4, 'exactly 4 unspent live anchors survive');
    assert.equal(result1.spentCount, 2, 'exactly 2 superseded anchors are marked spent');

    const liveIdsB = new Set(storeB.getUnspentAnchors(9).map((a) => a.id));
    assert.deepEqual(liveIdsB, new Set([idV2.id, undAV2.id, undB.id, trustV1.id]));
    assert.equal(storeB.getById(idV1.id).status, 'spent');
    assert.equal(storeB.getById(undAV1.id).status, 'spent');
    assert.deepEqual(storeB.traceAnchorLineage(undAV2.id).map((a) => a.id), [undAV2.id, undAV1.id]);

    // Idempotent second replay!
    const result2 = rehydrateWorldlineFromChain(storeB, 9, secretKey, shuffled);
    assert.equal(result2.mintedCount, 0);
    assert.equal(result2.alreadyPresentCount, 6);
    assert.equal(result2.unspentCount, 4);
    assert.equal(result2.spentCount, 2);
  } finally {
    disposeDir(sqliteA, dirA);
    disposeDir(sqliteB, dirB);
  }
});

test('Studio integration: applyStudioRuling records trust outcome, mints task anchor, and formats compact <metabot_worldline_anchors> block', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-worldline-studio-'));
  const sqlite = await SqliteStore.create(dir);
  try {
    const db = sqlite.getDatabase();
    const save = sqlite.getSaveFunction();
    const tasks = new LongTermTaskStore(db, save);
    const queue = new StudioDecisionQueueStore(db, save);
    const worldline = new WorldlineAnchorStore(db, save);

    const task = tasks.createUnifiedTask({
      title: '重构 Studio 单测与 PR 提交流程',
      goal: '跑绿单测并提 PR',
      originChannel: 'studio',
      originSessionId: 'studio-main',
      subtasks: [{ title: '补回归单测', acceptanceCriteria: ['单测全绿'] }],
    }, 'owner').value;

    const card = queue.enqueue({
      dedupeKey: 'wl:ruling:1',
      twinMetabotId: 1,
      originStudioSessionId: 'studio-main',
      longtermTaskId: task.id,
      longtermSubtaskId: task.subtasks[0].id,
      kind: 'acceptance',
      title: '验收 PR 单测结果',
      backgroundSummary: '单测已全绿',
      progressSummary: '75/75 pass',
      question: '是否验收通过？',
      recommendation: '验收通过',
      nextStep: '结项',
    }).item;
    queue.claimNextForPresentation(1, 'studio-main');

    applyStudioRuling(db, save, queue, tasks, card.id, '验收通过，后续类似单测闭环直接按这个标准来', 'accept', 'studio-main', undefined, undefined, undefined, worldline);

    const trust = worldline.getDomainTrustSummary(1, 'code_and_tests');
    assert.equal(trust.acceptedCount, 1);
    const workAnchors = worldline.getUnspentAnchors(1, { taskId: task.id, kinds: ['work', 'understanding'] });
    assert.equal(workAnchors.length, 1);
    assert.match(workAnchors[0].statement, /验收通过/);
    const trustAnchors = worldline.getUnspentAnchors(1, { taskId: task.id, kinds: ['trust'] });
    assert.equal(trustAnchors.length, 1);

    const block = formatWorldlineAnchorsPromptBlock({
      metabotId: 1,
      unspentAnchors: worldline.getUnspentAnchors(1),
      trustSummaries: worldline.getAllTrustSummaries(1),
      focusedTaskId: task.id,
    });
    assert.match(block, /<metabot_worldline_anchors /);
    assert.match(block, /onchain_and_funds: explicit_owner_gate/);
    assert.match(block, /code_and_tests:/);
    assert.match(block, /验收通过/);
  } finally {
    disposeDir(sqlite, dir);
  }
});
