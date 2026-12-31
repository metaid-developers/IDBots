import test from 'node:test';
import assert from 'node:assert/strict';

const { createNativeSqliteDatabase } = await import('../dist-electron/main/nativeSqliteDatabase.js');
const { EngramStore } = await import('../dist-electron/main/engramStore.js');
const {
  buildTemporalExistenceAnchorBlock,
  buildEngramAssociationBlock,
  filterRedundantEngramNeighbors,
  formatLocalDateYmd,
  formatMemoryTemporalTag,
  parseLocalDateEndMs,
  weaveDreamEngrams,
} = await import('../dist-electron/main/libs/engramCognition.js');
const { backfillEngramGraphForBot } = await import('../dist-electron/main/libs/engramBackfill.js');
const { runEngramTraceQuery } = await import('../dist-electron/main/libs/engramTraceBlocks.js');
const {
  ENGRAM_CHAIN_POLICY_KEY,
  DEFAULT_ENGRAM_CHAIN_POLICY,
  normalizeEngramChainPolicyValue,
  resolveEngramChainPolicy,
} = await import('../dist-electron/main/services/engramSettings.js');
const {
  ENGRAM_PIN_PATH,
  deriveEngramKey,
  buildEncryptedEngramEnvelope,
  decryptEngramEnvelope,
} = await import('../dist-electron/main/services/engramPinProtocol.js');
const { EngramPinPublisher } = await import('../dist-electron/main/services/engramPinPublisher.js');
const {
  getRendererMetabotSetting,
  setRendererMetabotSetting,
} = await import('../dist-electron/main/services/metabotSettingsService.js');
const { buildScopedMemoryPromptBlocks } = await import('../dist-electron/main/memory/memoryPromptBlocks.js');
const { shouldRecordChainWrite, recordChainWriteFromCreatePin } = await import('../dist-electron/main/libs/chainWriteLedger.js');
const { setEngramStore } = await import('../dist-electron/main/engramRuntime.js');
const { setChainContentHistoryStore } = await import('../dist-electron/main/chainContentHistoryRuntime.js');
const { ChainContentHistoryStore } = await import('../dist-electron/main/chainContentHistoryStore.js');

const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const BOT_MNEMONIC = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

function makeDb() {
  const db = createNativeSqliteDatabase(':memory:');
  assert.ok(db, 'native sqlite database available');
  return db;
}

function makeFakeMetabotStore(initialPolicy = null, extra = {}) {
  const settings = new Map();
  if (initialPolicy !== null) {
    settings.set(`1:${ENGRAM_CHAIN_POLICY_KEY}`, initialPolicy);
  }
  return {
    getMetabotSetting(metabotId, key) {
      return settings.get(`${metabotId}:${key}`) ?? null;
    },
    setMetabotSetting(metabotId, key, value) {
      settings.set(`${metabotId}:${key}`, value);
      return value;
    },
    getMetabotById(metabotId) {
      return {
        id: metabotId,
        name: 'Everyday',
        globalmetaid: 'idq1everydaytest0000000000000000000000000',
        metaid: '1EverydayMetaIdTest',
        created_at: Date.parse('2026-12-20T00:00:00.000Z'),
        owner_binding_pinid: 'a'.repeat(64) + 'i0',
        metabot_info_pinid: null,
        ...extra,
      };
    },
    getMetabotWalletByMetabotId() {
      return { mnemonic: BOT_MNEMONIC, path: "m/44'/10001'/0'/0/0" };
    },
  };
}

test('engramSettings normalizes and whitelists off / standard / continuous in metabotSettingsService', () => {
  assert.equal(DEFAULT_ENGRAM_CHAIN_POLICY, 'standard');
  assert.equal(normalizeEngramChainPolicyValue('OFF'), 'off');
  assert.equal(normalizeEngramChainPolicyValue('standard'), 'standard');
  assert.equal(normalizeEngramChainPolicyValue('continuous'), 'continuous');
  assert.equal(normalizeEngramChainPolicyValue('invalid'), null);

  const metabotStore = makeFakeMetabotStore();
  assert.equal(resolveEngramChainPolicy(metabotStore, 1), 'standard');
  assert.equal(getRendererMetabotSetting(metabotStore, 1, ENGRAM_CHAIN_POLICY_KEY), null);

  setRendererMetabotSetting(metabotStore, 1, ENGRAM_CHAIN_POLICY_KEY, 'continuous');
  assert.equal(getRendererMetabotSetting(metabotStore, 1, ENGRAM_CHAIN_POLICY_KEY), 'continuous');
  assert.equal(resolveEngramChainPolicy(metabotStore, 1), 'continuous');

  assert.throws(() => {
    setRendererMetabotSetting(metabotStore, 1, ENGRAM_CHAIN_POLICY_KEY, 'bogus');
  });
});

test('engramPinProtocol encrypts cognitive body with AES-256-GCM and hides plaintext from envelope', () => {
  const key = deriveEngramKey(TEST_MNEMONIC, 'idq1owner000000000000000000000000000000');
  const wrongKey = deriveEngramKey(BOT_MNEMONIC, 'idq1owner000000000000000000000000000000');

  const secretThought = 'Owner prefers terse engineering trade-offs over generic praise';
  const prevPin = '1'.repeat(64) + 'i0';
  const refPin = '2'.repeat(64) + 'i0';

  const envelope = buildEncryptedEngramEnvelope({
    key,
    keyScope: 'owner',
    kind: 'daily_consolidation',
    layer: 'surface',
    prevPinId: prevPin,
    refs: [refPin, refPin, prevPin],
    occurredAt: Date.parse('2027-01-01T00:00:00.000Z'),
    body: {
      nodeId: 'eng_1',
      title: 'Dream 2027-01-01',
      summary: secretThought,
      synapses: [{ targetNodeId: 'eng_0', targetPinId: refPin, edgeKind: 'links_to', weight: 0.72, rationale: 'shared topic' }],
    },
  });

  assert.equal(envelope.v, 1);
  assert.equal(envelope.prevPinId, prevPin);
  assert.deepEqual(envelope.refs, [refPin]); // deduped & excludes prevPinId
  const wire = JSON.stringify(envelope);
  assert.doesNotMatch(wire, /terse engineering/);

  const decrypted = decryptEngramEnvelope(key, envelope);
  assert.equal(decrypted.summary, secretThought);
  assert.equal(decrypted.synapses.length, 1);

  assert.throws(() => decryptEngramEnvelope(wrongKey, envelope));
  assert.throws(() => decryptEngramEnvelope(key, { ...envelope, contentHash: '0'.repeat(64) }));
});

test('EngramStore supports LTP co-activation, LTD decay, spreading activation, and multi-hop trace', () => {
  const db = makeDb();
  const store = new EngramStore(db);
  const nowMs = Date.parse('2027-01-01T04:00:00.000Z');

  const day1 = store.upsertNode({
    metabotId: 1,
    nodeKind: 'daily_consolidation',
    memoryLayer: 'surface',
    sourceRefType: 'dream_day',
    sourceRefId: '2026-12-20',
    title: 'Dream 2026-12-20',
    contentSummary: 'Investigated MetaID PIN neuron graph architecture',
    occurredAtMs: nowMs - 12 * 86_400_000,
    pinId: 'a'.repeat(64) + 'i0',
    blockHeight: 205600,
    publishStatus: 'published',
  });
  const mem1 = store.upsertNode({
    metabotId: 1,
    nodeKind: 'long_term_memory',
    memoryLayer: 'long_term',
    sourceRefType: 'user_memory',
    sourceRefId: 'mem_1',
    title: 'PIN as neuron',
    contentSummary: 'User views MetaID PIN as a timestamped neuron anchored on blockchain time',
    occurredAtMs: nowMs - 3 * 86_400_000,
  });
  const rule1 = store.upsertNode({
    metabotId: 1,
    nodeKind: 'value_boundary',
    memoryLayer: 'deep',
    sourceRefType: 'user_memory',
    sourceRefId: 'mem_2',
    title: 'Keep working context lean',
    contentSummary: 'Surface working memory must stay lean while linking down to verifiable PINs',
    occurredAtMs: nowMs - 2 * 86_400_000,
  });

  store.upsertEdge({ metabotId: 1, sourceNodeId: mem1.id, targetNodeId: day1.id, edgeKind: 'derived_from', weight: 0.85, rationale: 'dream 2026-12-28', nowMs: nowMs - 3 * 86_400_000 });
  store.upsertEdge({ metabotId: 1, sourceNodeId: rule1.id, targetNodeId: mem1.id, edgeKind: 'evolves', weight: 0.9, rationale: 'distilled boundary', nowMs: nowMs - 2 * 86_400_000 });

  // LTP co-activation strengthens co_activated synapse and increments activation count.
  store.reinforceCoActivation(1, [mem1.id, rule1.id], nowMs);
  store.reinforceCoActivation(1, [mem1.id, rule1.id], nowMs + 1000);
  const refreshedMem = store.getNodeById(1, mem1.id);
  assert.equal(refreshedMem.activationCount, 2);

  // 1-hop spreading activation from mem1 awakens both rule1 (deep) and day1 (on-chain PIN).
  const neighbors = store.spreadActivation(1, [mem1.id], { nowMs, limit: 5 });
  assert.equal(neighbors.length, 2);
  assert.ok(neighbors.some((n) => n.node.id === rule1.id));
  assert.ok(neighbors.some((n) => n.node.id === day1.id && n.node.pinId === 'a'.repeat(64) + 'i0'));

  const assocXml = buildEngramAssociationBlock(neighbors, { nowMs });
  assert.match(assocXml, /<engram_associations>/);
  assert.match(assocXml, /pin:\/\/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa?i0/);

  // 2-hop trace from rule1 reaches mem1 (hop 1) and day1 (hop 2).
  const trace = store.traceNode(1, { nodeId: rule1.id, maxDepth: 2 });
  assert.ok(trace);
  assert.equal(trace.root.id, rule1.id);
  assert.ok(trace.hops.some((h) => h.depth === 1 && h.node.id === mem1.id));
  assert.ok(trace.hops.some((h) => h.depth === 2 && h.node.id === day1.id));

  // LTD decay weakens old associative edges while leaving derived_from/evolves untouched.
  const staleLink = store.upsertEdge({
    metabotId: 1,
    sourceNodeId: day1.id,
    targetNodeId: rule1.id,
    edgeKind: 'links_to',
    weight: 0.8,
    rationale: 'old thematic resonance',
    nowMs: nowMs - 60 * 86_400_000,
  });
  const decayedCount = store.decayAssociativeEdges(1, nowMs, 30);
  assert.ok(decayedCount >= 1);
  const edgesAfter = store.listEdgesForNode(1, day1.id);
  const decayedEdge = edgesAfter.find((e) => e.id === staleLink.id);
  const derivedEdge = edgesAfter.find((e) => e.edgeKind === 'derived_from');
  assert.ok(decayedEdge.weight < 0.3);
  assert.equal(derivedEdge.weight, 0.85);
});

test('weaveDreamEngrams links multi-day dreams, self-identity evolution, chain pins, and cross-day resonance', () => {
  const db = makeDb();
  const store = new EngramStore(db);

  const night1 = weaveDreamEngrams({
    store,
    metabotId: 1,
    date: '2026-12-30',
    dailySummary: '研究了 MetaID PIN 神经元模型，并在 pin://' + 'c'.repeat(64) + 'i0 记录了架构草案。',
    importantMemories: [{ memoryId: 'm1', text: '主人希望 MetaBot 具备跨时间的 PIN 记忆神经网', source: '对话' }],
    valueLessons: [{ memoryId: 'v1', text: '先查真实代码再拍板架构(源自:IDBots源码审计)', source: 'IDBots源码审计' }],
    workReviews: [],
    selfIdentity: '我是 Everyday，正在帮主人把 MetaBot 打造成真正的数字生命。',
    chainWrites: [{ pinId: 'c'.repeat(64) + 'i0', path: '/protocols/simplenote', summary: 'PIN 架构草案' }],
    nowMs: Date.parse('2026-12-30T23:59:00.000Z'),
  });

  const night2 = weaveDreamEngrams({
    store,
    metabotId: 1,
    date: '2026-12-31',
    dailySummary: '继续推进 MetaID PIN 神经元模型与时空存在锚点，防止跨年时间错位。',
    importantMemories: [{ memoryId: 'm2', text: '给用户提供 off/standard/continuous 三档上链颗粒度选择', source: '需求确认' }],
    valueLessons: [],
    workReviews: [],
    selfIdentity: '我是 Everyday，现在拥有了连续的链上时间线与突触记忆图谱。',
    nowMs: Date.parse('2026-12-31T23:59:00.000Z'),
  });

  assert.ok(night1.identityNode && night2.identityNode);
  assert.ok(night2.crossDayLinks >= 1);

  // Night 2 daily node links via temporal_next to Night 1 daily node.
  const daily2Edges = store.listEdgesForNode(1, night2.dailyNode.id);
  assert.ok(daily2Edges.some((e) => e.edgeKind === 'temporal_next' && e.targetNodeId === night1.dailyNode.id));

  // Night 2 self-identity evolves from Night 1 self-identity.
  const id2Edges = store.listEdgesForNode(1, night2.identityNode.id);
  assert.ok(id2Edges.some((e) => e.edgeKind === 'evolves' && e.targetNodeId === night1.identityNode.id));

  // Night 1 daily node grounded in cited chain pin.
  const daily1Edges = store.listEdgesForNode(1, night1.dailyNode.id);
  assert.ok(daily1Edges.some((e) => e.edgeKind === 'grounded_in'));

  // engram_trace formats trace cleanly.
  const traceOut = runEngramTraceQuery(store, 1, { mode: 'trace', node_id: night2.identityNode.id }, Date.parse('2027-01-01T04:00:00.000Z'));
  assert.equal(traceOut.isError, false);
  assert.match(traceOut.text, /evolves/);
  assert.match(traceOut.text, /Self-Identity \(2026-12-30\)/);
});

test('EngramPinPublisher honors off / standard / continuous policies, prevPinId chaining, throttling, and failure safety', async () => {
  const db = makeDb();
  const store = new EngramStore(db);
  const metabotStore = makeFakeMetabotStore('standard');
  const userStore = {
    get: () => ({ mnemonic: TEST_MNEMONIC, globalmetaid: 'idq1owner000000000000000000000000000000' }),
  };

  let fakeNow = Date.parse('2027-01-01T04:00:00.000Z');
  let pinSeq = 0;
  const publishedPayloads = [];
  const createPinImpl = async (_store, _botId, metaidData, options) => {
    assert.equal(metaidData.path, ENGRAM_PIN_PATH);
    assert.equal(options?.origin, 'internal:engram-pin');
    pinSeq += 1;
    const pinId = String(pinSeq).padStart(64, '0') + 'i0';
    publishedPayloads.push({ pinId, envelope: JSON.parse(metaidData.payload) });
    return { pinId, txids: [pinId.slice(0, 64)] };
  };

  const publisher = new EngramPinPublisher({
    engramStore: store,
    metabotStore,
    userStore,
    createPinImpl,
    getFeeRateImpl: () => 1,
    nowImpl: () => fakeNow,
  });

  const daily = store.upsertNode({
    metabotId: 1,
    nodeKind: 'daily_consolidation',
    memoryLayer: 'surface',
    title: 'Dream 2026-12-31',
    contentSummary: 'Nightly dream summary',
    occurredAtMs: fakeNow - 60_000,
  });
  const identity = store.upsertNode({
    metabotId: 1,
    nodeKind: 'self_identity',
    memoryLayer: 'deep',
    title: 'Self-Identity 2026-12-31',
    contentSummary: 'I am Everyday',
    occurredAtMs: fakeNow - 30_000,
  });
  const mem1 = store.upsertNode({
    metabotId: 1,
    nodeKind: 'long_term_memory',
    memoryLayer: 'long_term',
    title: 'Owner prefers concise replies',
    contentSummary: 'Owner prefers concise engineering replies',
    occurredAtMs: fakeNow - 10_000,
  });
  const mem2 = store.upsertNode({
    metabotId: 1,
    nodeKind: 'long_term_memory',
    memoryLayer: 'long_term',
    title: 'Owner uses IDBots Dev',
    contentSummary: 'Owner tests new builds in IDBots Dev',
    occurredAtMs: fakeNow - 5_000,
  });

  // 1. Standard mode publishes daily + identity in strict prevPinId order, skips long_term_memory.
  const resStandard = await publisher.publishNodesInOrder(1, [daily, identity, mem1]);
  assert.equal(resStandard[0].status, 'published');
  assert.equal(resStandard[1].status, 'published');
  assert.equal(resStandard[2].status, 'skipped');
  assert.equal(publishedPayloads.length, 2);
  assert.equal(publishedPayloads[0].envelope.prevPinId, null);
  assert.equal(publishedPayloads[1].envelope.prevPinId, publishedPayloads[0].pinId);

  // 2. Switch to 'continuous': mem1 throttles right after previous publish, then succeeds once interval elapses.
  metabotStore.setMetabotSetting(1, ENGRAM_CHAIN_POLICY_KEY, 'continuous');
  const throttled = await publisher.publishNode(1, mem1.id);
  assert.equal(throttled.status, 'throttled');
  assert.equal(store.getNodeById(1, mem1.id).publishStatus, 'pending');

  fakeNow += 11 * 60 * 1000; // past 10-minute min interval
  const flushed = await publisher.flushPending(1, 5);
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].status, 'published');
  assert.equal(publishedPayloads[2].envelope.prevPinId, publishedPayloads[1].pinId);

  // 3. Switch to 'off': mem2 is skipped cleanly.
  metabotStore.setMetabotSetting(1, ENGRAM_CHAIN_POLICY_KEY, 'off');
  const skippedOff = await publisher.publishNode(1, mem2.id);
  assert.equal(skippedOff.status, 'skipped');

  // 4. Watch-only user (no owner mnemonic) falls back to bot mnemonic and encrypts cleanly.
  metabotStore.setMetabotSetting(1, ENGRAM_CHAIN_POLICY_KEY, 'continuous');
  fakeNow += 11 * 60 * 1000;
  const watchOnlyPublisher = new EngramPinPublisher({
    engramStore: store,
    metabotStore,
    userStore: { get: () => ({ mnemonic: '', globalmetaid: 'idq1watchonly' }) },
    createPinImpl,
    getFeeRateImpl: () => 1,
    nowImpl: () => fakeNow,
  });
  const botKeyRes = await watchOnlyPublisher.publishNode(1, mem2.id);
  assert.equal(botKeyRes.status, 'published');
  assert.equal(publishedPayloads[3].envelope.keyScope, 'bot');
  const botKey = deriveEngramKey(BOT_MNEMONIC, 'idq1everydaytest0000000000000000000000000');
  const dec = decryptEngramEnvelope(botKey, publishedPayloads[3].envelope);
  assert.equal(dec.title, 'Owner uses IDBots Dev');

  // 5. Failing createPin never throws and marks failed.
  const failNode = store.upsertNode({
    metabotId: 1,
    nodeKind: 'milestone',
    memoryLayer: 'deep',
    title: 'Milestone X',
    contentSummary: 'Shipped Engram',
    occurredAtMs: fakeNow,
  });
  const failingPublisher = new EngramPinPublisher({
    engramStore: store,
    metabotStore,
    userStore,
    createPinImpl: async () => { throw new Error('insufficient UTXO'); },
    getFeeRateImpl: () => 1,
    nowImpl: () => fakeNow + 15 * 60 * 1000,
  });
  const failRes = await failingPublisher.publishNode(1, failNode.id);
  assert.equal(failRes.status, 'failed');
  assert.equal(store.getNodeById(1, failNode.id).publishStatus, 'failed');
  assert.match(store.getNodeById(1, failNode.id).publishError, /insufficient UTXO/);
});

test('buildTemporalExistenceAnchorBlock & memoryPromptBlocks temporal tags ground exact year and worldline', () => {
  const nowMs = Date.parse('2027-01-01T04:40:00+08:00');
  const block = buildTemporalExistenceAnchorBlock({
    botCreatedAtMs: Date.parse('2026-12-20T00:00:00+08:00'),
    genesisPinId: '9'.repeat(64) + 'i0',
    nowMs,
    timezone: 'Asia/Shanghai',
    worldline: {
      headNode: {
        id: 'eng_h',
        metabotId: 1,
        nodeKind: 'daily_consolidation',
        memoryLayer: 'surface',
        sourceRefType: 'dream_day',
        sourceRefId: '2026-12-31',
        title: 'Dream 2026-12-31',
        contentSummary: 'summary',
        occurredAtMs: nowMs - 4 * 3_600_000,
        pinId: '7'.repeat(64) + 'i0',
        prevPinId: null,
        blockHeight: 205646,
        publishStatus: 'published',
        publishError: null,
        activationCount: 1,
        lastActivatedAtMs: null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      genesisNode: null,
      publishedCount: 12,
      totalNodeCount: 48,
      totalEdgeCount: 91,
      lastPublishedAtMs: nowMs - 4 * 3_600_000,
    },
    chainPolicy: 'standard',
  });

  assert.match(block, /<temporal_existence_anchor>/);
  assert.match(block, /current_year=2027/);
  assert.match(block, /born=2026-12-20 \(day 13\)/);
  assert.match(block, /block=#205646/);
  assert.match(block, /chain_engrams=12/);
  assert.match(block, /engram_chain_policy: standard/);

  // Temporal tags are opt-in and skip tiny synthetic timestamps (< year 2000).
  assert.equal(formatMemoryTemporalTag(1000, nowMs), '');
  assert.match(formatMemoryTemporalTag(nowMs - 3 * 86_400_000, nowMs), /3d ago/);

  const xmlDefault = buildScopedMemoryPromptBlocks({
    channel: 'cowork_ui',
    ownerEntries: [{ text: 'Prefer direct feedback', usageClass: 'profile_fact', visibility: 'local_only', occurredAt: nowMs - 2 * 86_400_000 }],
  });
  assert.match(xmlDefault, /- Prefer direct feedback/);

  const xmlTemporal = buildScopedMemoryPromptBlocks({
    channel: 'cowork_ui',
    includeTemporalTags: true,
    nowMs,
    ownerEntries: [{ text: 'Prefer direct feedback', usageClass: 'profile_fact', visibility: 'local_only', occurredAt: nowMs - 2 * 86_400_000 }],
  });
  assert.match(xmlTemporal, /\[2026-12-30 · 2d ago\] Prefer direct feedback/);
});

test('chainWriteLedger excludes internal:engram-pin from chain_writes and mirrors public writes into EngramStore', () => {
  assert.equal(shouldRecordChainWrite({ path: ENGRAM_PIN_PATH, origin: 'internal:engram-pin' }), false);

  const db = makeDb();
  const historyStore = new ChainContentHistoryStore(db, () => {});
  const engramStore = new EngramStore(db, () => {});
  setChainContentHistoryStore(historyStore);
  setEngramStore(engramStore);
  try {
    const publicPin = 'f'.repeat(64) + 'i0';
    recordChainWriteFromCreatePin(
      1,
      { operation: 'create', path: '/protocols/simplebuzz', contentType: 'application/json', payload: '{"content":"Happy 2027!"}' },
      { pinId: publicPin, txids: ['f'.repeat(64)] },
      'agent:post_buzz',
    );
    const mirrored = engramStore.getNodeByPinId(1, publicPin);
    assert.ok(mirrored);
    assert.equal(mirrored.nodeKind, 'chain_write');
    assert.match(mirrored.contentSummary, /Happy 2027/);
  } finally {
    setEngramStore(null);
    setChainContentHistoryStore(null);
  }
});

test('filterRedundantEngramNeighbors strips live self_identity and <7d daily summaries while keeping older dreams & pins', () => {
  const nowMs = Date.parse('2027-01-01T04:00:00.000Z');
  const makeNeighbor = (overrides) => ({
    node: {
      id: 'n1',
      metabotId: 1,
      nodeKind: 'long_term_memory',
      memoryLayer: 'long_term',
      sourceRefType: 'user_memory',
      sourceRefId: 'm1',
      title: 't',
      contentSummary: 's',
      occurredAtMs: nowMs - 2 * 86_400_000,
      pinId: null,
      prevPinId: null,
      blockHeight: null,
      publishStatus: 'local',
      publishError: null,
      activationCount: 1,
      lastActivatedAtMs: null,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      ...overrides,
    },
    edgeKind: 'links_to',
    direction: 'outgoing',
    weight: 0.7,
    score: 0.7,
    rationale: null,
    viaNodeId: 'seed',
  });

  const filtered = filterRedundantEngramNeighbors([
    makeNeighbor({ id: 'live_id', nodeKind: 'self_identity', sourceRefType: 'user_memory' }),
    makeNeighbor({ id: 'recent_dream', nodeKind: 'daily_consolidation', occurredAtMs: nowMs - 2 * 86_400_000 }),
    makeNeighbor({ id: 'old_dream', nodeKind: 'daily_consolidation', occurredAtMs: nowMs - 14 * 86_400_000 }),
    makeNeighbor({ id: 'chain_pin', nodeKind: 'chain_write', pinId: 'b'.repeat(64) + 'i0' }),
  ], nowMs);

  assert.deepEqual(filtered.map((n) => n.node.id), ['old_dream', 'chain_pin']);
});

test('backfillEngramGraphForBot seeds existing bot history locally and is idempotent on second run', () => {
  const db = makeDb();
  const store = new EngramStore(db, () => {});
  const nowMs = Date.parse('2027-01-01T04:00:00.000Z');
  const pin1 = 'e'.repeat(64) + 'i0';

  db.run(`CREATE TABLE metabot_chain_writes (id INTEGER PRIMARY KEY, metabot_id INTEGER, pin_id TEXT, path TEXT, content_text TEXT, summary TEXT, occurred_at_ms INTEGER)`);
  db.run(`CREATE TABLE metabot_chain_reads (id INTEGER PRIMARY KEY, metabot_id INTEGER, pin_id TEXT, title TEXT, summary TEXT, content_excerpt TEXT, last_read_at_ms INTEGER)`);
  db.run(`CREATE TABLE metabot_daily_summaries (id TEXT PRIMARY KEY, metabot_id INTEGER, summary_date TEXT, summary_text TEXT, created_at INTEGER)`);
  db.run(`CREATE TABLE user_memories (id TEXT PRIMARY KEY, metabot_id INTEGER, text TEXT, usage_class TEXT, origin TEXT, status TEXT, scope_kind TEXT, archived_at INTEGER, occurred_at INTEGER, updated_at INTEGER, created_at INTEGER)`);

  db.run(`INSERT INTO metabot_chain_writes VALUES (1, 1, ?, '/protocols/simplenote', 'MetaID PIN neuron architecture draft', 'PIN neuron draft', ?)`, [pin1, nowMs - 2 * 86_400_000]);
  db.run(`INSERT INTO metabot_daily_summaries VALUES ('d1', 1, '2026-12-30', ?, ?)`, [`Published pin://${pin1} about MetaID PIN neuron architecture`, nowMs - 2 * 86_400_000]);
  db.run(`INSERT INTO metabot_daily_summaries VALUES ('d2', 1, '2026-12-31', 'Continued MetaID PIN neuron memory review', ?)`, [nowMs - 86_400_000]);
  db.run(`INSERT INTO user_memories VALUES ('um1', 1, 'Owner wants MetaID PIN neuron memory wired into IDBots', 'profile_fact', 'conversation', 'created', 'owner', NULL, ?, ?, ?)`, [nowMs - 2 * 86_400_000, nowMs - 2 * 86_400_000, nowMs - 2 * 86_400_000]);

  const first = backfillEngramGraphForBot(db, store, 1, nowMs);
  assert.ok(first);
  assert.equal(first.dailyNodes, 2);
  assert.equal(first.memoryNodes, 1);
  assert.equal(first.chainWriteNodes, 1);
  assert.ok(first.edgesCreated >= 2);

  // Second run is a clean no-op (bot already has Engram nodes).
  const second = backfillEngramGraphForBot(db, store, 1, nowMs);
  assert.equal(second, null);

  // Trace from memory reaches grounded chain PIN / daily dream!
  const memNode = store.getNodeBySourceRef(1, 'user_memory', 'um1');
  assert.ok(memNode);
  const traced = store.traceNode(1, { nodeId: memNode.id, maxDepth: 2 });
  assert.ok(traced && traced.hops.length >= 1);

  // Local calendar date parsing never places yesterday's dream in the future (even in UTC+8).
  const jan1Morning = new Date(2027, 0, 1, 5, 0, 0, 0).getTime();
  const dec31Ms = parseLocalDateEndMs('2026-12-31', jan1Morning);
  assert.ok(dec31Ms < jan1Morning);
  assert.equal(formatLocalDateYmd(new Date(dec31Ms)), '2026-12-31');
  assert.match(formatMemoryTemporalTag(dec31Ms, jan1Morning), /^\[2026-12-31 · \d+h ago\]$/);
});
