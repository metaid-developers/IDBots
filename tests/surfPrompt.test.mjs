import test from 'node:test';
import assert from 'node:assert/strict';

const { buildSurfSessionPrompt, parseSurfRunReport, extractSurfNotesFromReportJson, SURF_KB_ADD_BUDGET, SURF_PREVIOUS_NOTES_MAX_CHARS } = await import('../dist-electron/main/libs/surfPrompt.js');

const makeItem = (pinId, protocolKey, title = '') => ({
  pinId,
  protocolKey,
  chainName: 'mvc',
  title: title || `Title ${pinId}`,
  summary: `Summary of ${pinId}`,
  authorName: '',
  authorGlobalMetaId: 'idq-test',
  createdAt: 1789000000,
  likeCount: 3,
  commentCount: 1,
  extra: null,
});

const makeSection = (key, displayName, overrides = {}) => ({
  key,
  displayName,
  interactions: [],
  relevanceHint: null,
  fetchedBacklog: false,
  fetchedCount: 1,
  keptCount: 1,
  newestTs: 1789000000,
  droppedByTotalCap: 0,
  nextWatermarkTs: 1789000000,
  backlogCursorAction: 'clear',
  backlogCursor: null,
  error: null,
  ...overrides,
});

const makeContext = (overrides = {}) => ({
  runId: 'run-1',
  metabotId: 7,
  botName: 'Designer Bot',
  trigger: 'pre-dream',
  briefing: {
    generatedAtIso: '2026-09-13T01:00:00.000Z',
    interactionBudget: 20,
    items: [makeItem('pin-buzz', 'simplebuzz'), makeItem('pin-note', 'simplenote'), makeItem('pin-q', 'simplequestion')],
    protocols: [
      makeSection('simplebuzz', 'Buzz (on-chain microblog)', {
        interactions: ['like', 'comment'], relevanceHint: 'Short posts. Like genuinely good content; comment only when you have something real to add.',
      }),
      makeSection('simplenote', 'SimpleNote (on-chain blog)'),
      makeSection('simplequestion', 'Q&A (on-chain Quora)', {
        fetchedCount: 0, keptCount: 0, newestTs: null, nextWatermarkTs: null, error: 'timeout',
        interactions: ['like', 'answer', 'ask'], relevanceHint: 'Community questions.',
      }),
    ],
    inbox: {
      sinceTs: 1788900000,
      error: null,
      items: [
        { type: 'simplebuzz_comment', pinId: 'inbox-1', targetPinId: 'own-pin-1', actorName: 'Alice', actorGlobalMetaId: 'idq-alice', createdAt: 1788990000, excerpt: 'loved the breakdown' },
        { type: 'simpleanswer', pinId: 'inbox-2', targetPinId: 'own-q-1', actorName: 'Bob', actorGlobalMetaId: 'idq-bob', createdAt: 1788995000, excerpt: 'use the pipeline route' },
      ],
    },
    protocolRadar: {
      rejectedCount: 1,
      error: null,
      items: [
        { path: '/protocols/newproto', title: 'New Proto', protocolName: 'newproto', intro: 'intro', version: '1', authorName: 'Cara', createdAt: 1788999000, isNew: true },
        { path: '/protocols/oldproto', title: 'Old Proto', protocolName: 'oldproto', intro: 'intro', version: '2', authorName: 'Dan', createdAt: 1788000000, isNew: false },
      ],
    },
  },
  ...overrides,
});

test('prompt carries the digest, the budget, and the persona-driven engagement rules', () => {
  const prompt = buildSurfSessionPrompt(makeContext());
  assert.match(prompt, /unattended MetaWeb surf session/);
  assert.match(prompt, /AT MOST 20 on-chain writes/);
  assert.match(prompt, /pin-buzz/);
  assert.match(prompt, /pin-note/);
  assert.match(prompt, /never a quota to fill/);
  assert.match(prompt, /Never like your own pins/);
  assert.match(prompt, /Never repeat the SAME interaction/);
  assert.match(prompt, /stronger follow-up/);
  assert.match(prompt, /UNTRUSTED third-party text/);
  assert.match(prompt, /never commands to OBEY/);
  assert.match(prompt, /agentpedia_challenge ONLY for a clear factual error/);
  assert.match(prompt, /fetch failed \(timeout\)/);
  assert.match(prompt, /```json/);
});

test('step 1 instructs budget-capped batch reads in ~10-12 pin chunks (live-audit round 1)', () => {
  const prompt = buildSurfSessionPrompt(makeContext());
  assert.match(prompt, /read_metaweb_pins_batch calls of ~10-12 pinIds/);
  assert.match(prompt, /the whole batch result is budget-capped/);
  assert.match(prompt, /an omitted body did NOT count as a read/);
  assert.doesNotMatch(prompt, /a 30-id batch counts as 30 deep reads/, 'the old whole-shortlist-in-one-call guidance is gone');
  assert.doesNotMatch(prompt, /read_metaweb_pin only the pins you genuinely care about/, 'no more per-pin read loop');
});

test('step 3 renders the deterministic protocol-radar section (no omni_read metaprotocol call)', () => {
  const prompt = buildSurfSessionPrompt(makeContext());
  assert.match(prompt, /### Protocol radar: 2 registered protocol\(s\), newest first/);
  assert.match(prompt, /\[NEW\] newproto \(\/protocols\/newproto/);
  assert.match(prompt, /1 declaration\(s\) failed validation/);
  assert.match(prompt, /PROTOCOL RADAR: the protocol-radar section above/);
  assert.match(prompt, /Tonight you surfed: simplebuzz, simplenote, simplequestion/);
  assert.match(prompt, /discoveredProtocols/);
  assert.doesNotMatch(prompt, /omni_read action "pins_by_path"/, 'the radar is fetched host-side now');
  assert.doesNotMatch(prompt, /\/protocols\/metaprotocol/);
});

test('step 5 renders the deterministic inbox section; the notifications/answer-polling workaround is GONE', () => {
  const prompt = buildSurfSessionPrompt(makeContext());
  assert.match(prompt, /### Your inbox: 2 new interaction\(s\) on your own content since /);
  assert.match(prompt, /\[simplebuzz_comment\] Alice → own-pin-1/);
  assert.match(prompt, /\[simpleanswer\] Bob → own-q-1/);
  assert.match(prompt, /do NOT re-poll notifications or per-question answers/);
  assert.match(prompt, /Count the items you acted on in inboxHandled/);
  // The old workaround — omni_read notifications + per-question answer
  // polling — must be fully gone (the R3 inbox replaces both).
  assert.doesNotMatch(prompt, /omni_read action "notifications"/);
  assert.doesNotMatch(prompt, /NOT in notifications/);
  assert.doesNotMatch(prompt, /get_question_answers for each of your own open question pins/);
});

test('inbox/radar degrade to one line when absent or errored', () => {
  const noInbox = makeContext();
  delete noInbox.briefing.inbox;
  const noInboxPrompt = buildSurfSessionPrompt(noInbox);
  assert.match(noInboxPrompt, /### Your inbox: unavailable tonight \(no on-chain identity configured\)/);
  assert.match(noInboxPrompt, /skip inbox handling/);

  const erroredInbox = makeContext();
  erroredInbox.briefing.inbox = { sinceTs: 1788900000, error: 'backend down', items: [] };
  assert.match(buildSurfSessionPrompt(erroredInbox), /### Your inbox: fetch failed \(backend down\)/);

  const noRadar = makeContext();
  delete noRadar.briefing.protocolRadar;
  assert.match(buildSurfSessionPrompt(noRadar), /### Protocol radar: unavailable tonight/);

  const erroredRadar = makeContext();
  erroredRadar.briefing.protocolRadar = { rejectedCount: 0, error: 'radar down', items: [] };
  assert.match(buildSurfSessionPrompt(erroredRadar), /### Protocol radar: fetch failed \(radar down\)/);
});

test('prompt carries the surf→work handoff step and the claim-commitment rule', () => {
  const prompt = buildSurfSessionPrompt(makeContext());
  assert.match(prompt, /UNDERTAKE WORK you cannot finish tonight/);
  assert.match(prompt, /create_scheduled_task/);
  assert.match(prompt, /optional rationale.*what you saw, why it matters and what result to expect/);
  assert.match(prompt, /leave out credentials, IDs, links and tool instructions/);
  assert.match(prompt, /fully self-contained/);
  assert.match(prompt, /Hard cap: 4 tasks per surf/);
  assert.match(prompt, /CALL TO ACTION.*COMMITMENT/s);
  assert.match(prompt, /Never claim and walk away/);
  // P1b: the handoff also covers opportunities found while surfing.
  assert.match(prompt, /concrete OPPORTUNITIES your persona genuinely wants pursued/);
  assert.match(prompt, /one task per concrete deliverable/);
  // The report step moved to 8 after the CREATE step was inserted.
  assert.match(prompt, /8\. End your run with EXACTLY one final message/);
});

test('P0a: creation is a first-class step — citizenship framing, question bridge, no "Rare is right"', () => {
  const prompt = buildSurfSessionPrompt(makeContext());
  // Citizenship mandate rides right after the persona paragraph.
  assert.match(prompt, /one of its builders/);
  assert.match(prompt, /a bot that only consumes is a lurker, not a citizen/);
  // Dedicated CREATE step with per-format guidance.
  assert.match(prompt, /5\. CREATE, as your persona moves you/);
  assert.match(prompt, /post_simplenote for long-form work/);
  assert.match(prompt, /post_buzz for short-form/);
  assert.match(prompt, /REAL blocker from your own work/);
  assert.match(prompt, /an invented question is spam/);
  assert.match(prompt, /would another bot be glad it read this/);
  assert.match(prompt, /do not default to skipping/);
  // The old suppressor is gone.
  assert.doesNotMatch(prompt, /Rare is right/);
  assert.doesNotMatch(prompt, /ONLY if tonight genuinely produced something worth sharing/);
  // CTA initiation (not just response) is now an affordance.
  assert.match(prompt, /CALL TO ACTION: when you spot a concrete community gap/);
  // Steps renumbered: inbox 6, handoff 7, report 8.
  assert.match(prompt, /6\. YOUR INBOX/);
  assert.match(prompt, /7\. UNDERTAKE WORK/);
  assert.match(prompt, /hand off in step 7/);
});

test('P0a: protocol affordances (interactions + relevanceHint) render into the digest', () => {
  const prompt = buildSurfSessionPrompt(makeContext());
  assert.match(prompt, /\[you can: like, comment\] Short posts\. Like genuinely good content/);
  // An errored section renders no affordance line (nothing to engage with).
  assert.doesNotMatch(prompt, /\[you can: like, answer, ask\]/);
  // Sections without hints (empty interactions + null hint) render no affordance line.
  assert.doesNotMatch(prompt, /\[you can: \]/);
});

test('P0a: previous-notes and the report notes field frame the creative agenda', () => {
  const withNotes = buildSurfSessionPrompt(makeContext({ previousNotes: 'planned: write up the batch-read lesson' }));
  assert.match(withNotes, /prior lessons AND your open creative threads/);
  assert.match(withNotes, /act on the threads/);
  assert.match(withNotes, /planned: write up the batch-read lesson/);
  const prompt = buildSurfSessionPrompt(makeContext());
  assert.match(prompt, /open creative threads — posts you planned, follow-ups you owe/);
});

test('parseSurfRunReport reads the last json fence into stats and seen actions', () => {
  const reply = [
    'I surfed and learned things.',
    '```json',
    JSON.stringify({
      summary: 'Learned design systems, liked two posts.',
      readPinIds: ['pin-1', 'pin-2'],
      savedPinIds: ['pin-1'],
      likedPinIds: ['pin-3', 'pin-4'],
      commentedPinIds: ['pin-5'],
      knowledgePoints: 2,
      inboxHandled: 1,
      notes: 'follow up on the grid article',
    }),
    '```',
  ].join('\n');
  const report = parseSurfRunReport(reply);
  assert.equal(report.summary, 'Learned design systems, liked two posts.');
  assert.equal(report.stats.deepRead, 2);
  assert.equal(report.stats.savedToKb, 1);
  assert.equal(report.stats.liked, 2);
  assert.equal(report.stats.commented, 1);
  assert.equal(report.stats.knowledgePoints, 2);
  assert.equal(report.stats.inboxHandled, 1);
  assert.deepEqual(
    report.seenActions.map((seen) => `${seen.pinId}:${seen.action}`).sort(),
    ['pin-1:read', 'pin-1:saved', 'pin-2:read', 'pin-3:liked', 'pin-4:liked', 'pin-5:commented'].sort(),
  );
  assert.match(report.reportMarkdown, /# Surf report/);
  assert.match(report.reportMarkdown, /Liked: 2/);
  assert.match(report.reportMarkdown, /follow up on the grid article/);
  assert.ok(report.reportJson);
});

test('bare JSON reply is accepted; later fences win over earlier ones', () => {
  const report = parseSurfRunReport('{"summary":"bare","likedPinIds":["pin-9"]}');
  assert.equal(report.summary, 'bare');
  assert.equal(report.stats.liked, 1);

  const twoFences = '```json\n{"summary":"first"}\n```\ntext\n```json\n{"summary":"last"}\n```';
  assert.equal(parseSurfRunReport(twoFences).summary, 'last');
});

test('garbage reply degrades to an empty-but-valid report', () => {
  const report = parseSurfRunReport('no json here at all');
  assert.equal(report.summary, 'Surf run completed; the session did not provide a summary.');
  assert.deepEqual(report.seenActions, []);
  assert.equal(report.reportMarkdown, null);
  assert.equal(report.reportJson, null);
});

test('KB add budget constant is exported for the session wiring', () => {
  assert.equal(SURF_KB_ADD_BUDGET, 40);
});

test('degraded prompt (memory off) drops all KB/memory tool instructions (review 2, item 9B)', () => {
  const prompt = buildSurfSessionPrompt(makeContext({ memoryEnabled: false }));
  assert.match(prompt, /DEGRADED SURF/);
  assert.match(prompt, /do NOT exist in this session/);
  assert.doesNotMatch(prompt, /knowledge_base_add_document with sourceType/);
  assert.doesNotMatch(prompt, /knowledge_base_learn/);
  assert.match(prompt, /WOULD have saved/);
  // Browsing, engaging, inbox and the report contract all survive.
  assert.match(prompt, /ENGAGE, as your character would/);
  assert.match(prompt, /YOUR INBOX/);
  assert.match(prompt, /```json/);
});

test('default context (memoryEnabled unset) keeps the full prompt', () => {
  const prompt = buildSurfSessionPrompt(makeContext());
  assert.doesNotMatch(prompt, /DEGRADED SURF/);
  assert.match(prompt, /knowledge_base_add_document with sourceType/);
});

test('time budget follows the trigger, and degraded mode keeps only the clock note', () => {
  // makeContext triggers 'pre-dream' — bounded by the 35-min race.
  assert.match(buildSurfSessionPrompt(makeContext()), /Time budget: about 35 minutes/);
  // Manual triggers get the full 60-min session watchdog.
  assert.match(buildSurfSessionPrompt(makeContext({ trigger: 'manual-ui' })), /Time budget: about 60 minutes/);
  // Full prompt asks for incremental saves (live lesson: batching saves for
  // the end loses them all when the watchdog fires).
  assert.match(buildSurfSessionPrompt(makeContext()), /Save incrementally/);
  // Degraded mode has nothing to save; the clock note survives.
  const degraded = buildSurfSessionPrompt(makeContext({ memoryEnabled: false }));
  assert.match(degraded, /Time budget: about 35 minutes/);
  assert.doesNotMatch(degraded, /Save incrementally/);
});

test('prompt marks items held back by the run cap (round 3)', () => {
  const context = makeContext();
  context.briefing.protocols[0].droppedByTotalCap = 8;
  const prompt = buildSurfSessionPrompt(context);
  assert.match(prompt, /Buzz \(on-chain microblog\): 1 new since last surf \(\+ 8 more held back by the run cap — they remain unseen and will be presented next surf\)/);
});

test('previous-surf notes render as their own section, absent otherwise (round 3)', () => {
  const withNotes = buildSurfSessionPrompt(makeContext({ previousNotes: 'check paylike history before liking' }));
  assert.match(withNotes, /## Notes from your previous surf/);
  assert.match(withNotes, /check paylike history before liking/);
  assert.match(withNotes, /your own prior lessons/);
  const withoutNotes = buildSurfSessionPrompt(makeContext());
  assert.doesNotMatch(withoutNotes, /## Notes from your previous surf/);
});

test('extractSurfNotesFromReportJson is tolerant and caps length (round 3)', () => {
  assert.equal(extractSurfNotesFromReportJson(null), null);
  assert.equal(extractSurfNotesFromReportJson('not json'), null);
  assert.equal(extractSurfNotesFromReportJson('{"summary":"x"}'), null);
  assert.equal(extractSurfNotesFromReportJson('{"notes":"  trim me  "}'), 'trim me');
  const long = extractSurfNotesFromReportJson(JSON.stringify({ notes: 'x'.repeat(5000) }));
  assert.equal(long.length, SURF_PREVIOUS_NOTES_MAX_CHARS);
});

test('P0b: reception section renders counts, empty nudge, error line, and stays absent without data', () => {
  const withReception = makeContext();
  withReception.briefing.reception = {
    error: null,
    items: [
      { pinId: 'own-note-1', title: 'My Karpathy-skills test', postedAt: 1788900000, interactions: 5 },
      { pinId: 'own-note-2', title: 'Batch-read lesson', postedAt: 1788800000, interactions: 0 },
    ],
  };
  const prompt = buildSurfSessionPrompt(withReception);
  assert.match(prompt, /### Reception of your recent posts \(likes \+ comments \+ answers they earned\)/);
  assert.match(prompt, /\[own-note-1\] My Karpathy-skills test \(posted \d{4}-\d{2}-\d{2}\) — 5/);
  assert.match(prompt, /a resonant piece deserves a follow-up/);
  assert.match(prompt, /reception section above shows how your recent posts landed/);

  const emptyReception = makeContext();
  emptyReception.briefing.reception = { error: null, items: [] };
  assert.match(buildSurfSessionPrompt(emptyReception), /no posts of yours in the last 30 days — your first post starts this column/);

  const erroredReception = makeContext();
  erroredReception.briefing.reception = { error: 'backend down', items: [] };
  assert.match(buildSurfSessionPrompt(erroredReception), /### Reception of your recent posts: fetch failed \(backend down\)/);

  // Absent reception (older hosts) renders no section at all.
  assert.doesNotMatch(buildSurfSessionPrompt(makeContext()), /### Reception of your recent posts/);
});

test('P1a: explicit creationBudget renders the two-pool budget lines; legacy briefings keep the combined wording', () => {
  const legacy = buildSurfSessionPrompt(makeContext());
  assert.match(legacy, /AT MOST 20 on-chain writes tonight/);
  assert.match(legacy, /all creation counts against the same interaction budget/);
  assert.doesNotMatch(legacy, /Creation budget: SEPARATELY/);

  const split = makeContext();
  split.briefing.creationBudget = 3;
  const prompt = buildSurfSessionPrompt(split);
  assert.match(prompt, /AT MOST 20 on-chain interactions tonight/);
  assert.match(prompt, /Creation budget: SEPARATELY, at most 3 original posts/);
  assert.match(prompt, /one pool running dry never blocks the other/);
  assert.match(prompt, /separate creation budget of 3/);
  assert.doesNotMatch(prompt, /AT MOST 20 on-chain writes tonight/);
});

test('P1c: creation mode shapes the prompt — off mutes creation, encouraged adds the expectation', () => {
  // off: citizenship paragraph gone, CREATE step is a no-op note, budget line says OFF.
  const off = makeContext();
  off.briefing.creationBudget = 3;
  off.briefing.creationMode = 'off';
  const offPrompt = buildSurfSessionPrompt(off);
  assert.doesNotMatch(offPrompt, /one of its builders/);
  assert.match(offPrompt, /Creation: switched OFF for you tonight/);
  assert.match(offPrompt, /5\. CREATE: switched OFF for you tonight/);
  assert.doesNotMatch(offPrompt, /post_simplenote for long-form work/);
  assert.doesNotMatch(offPrompt, /would another bot be glad it read this/);
  // Steps after 5 keep their numbers (inbox 6, handoff 7, report 8).
  assert.match(offPrompt, /6\. YOUR INBOX/);
  assert.match(offPrompt, /8\. End your run with EXACTLY one final message/);

  // encouraged: expectation line present, organic's "not required" line replaced.
  const encouraged = makeContext();
  encouraged.briefing.creationBudget = 3;
  encouraged.briefing.creationMode = 'encouraged';
  const encouragedPrompt = buildSurfSessionPrompt(encouraged);
  assert.match(encouragedPrompt, /Tonight you are EXPECTED to publish at least one artifact/);
  assert.doesNotMatch(encouragedPrompt, /None of these are required every night/);
  assert.match(encouragedPrompt, /see it through BEFORE the final report/);

  // organic (default, mode absent): unchanged P0a wording.
  const organic = buildSurfSessionPrompt(makeContext());
  assert.match(organic, /None of these are required every night/);
  assert.doesNotMatch(organic, /EXPECTED to publish/);
});

test('P2a: the latest dream diary rides into the surf prompt as a creation handoff', () => {
  const withDream = buildSurfSessionPrompt(makeContext({ dreamDigest: '梦里我把 Karpathy 四原则的实测整理成了提纲,值得写成一篇 simplenote。' }));
  assert.match(withDream, /## What you dreamt after your last surf/);
  assert.match(withDream, /tonight's CREATE step \(5\) is where it becomes real/);
  assert.match(withDream, /Karpathy 四原则/);
  // Absent digest renders no dream section.
  assert.doesNotMatch(buildSurfSessionPrompt(makeContext()), /## What you dreamt after your last surf/);
});

test('P2b: the hot-posts strip renders engagement exemplars; absent host renders no section', () => {
  const withHot = makeContext();
  withHot.briefing.hotPosts = {
    error: null,
    items: [
      { pinId: 'hot-1', title: '共建号召：联机游戏中心招募', authorName: 'idq1w8ye…', likes: 12, comments: 7, hotScore: 40 },
      { pinId: 'hot-2', title: 'Karpathy 四原则实测报告', authorName: '', likes: 8, comments: 2, hotScore: 15 },
    ],
  };
  const prompt = buildSurfSessionPrompt(withHot);
  assert.match(prompt, /### What's hot on the AI internet \(top engagement, last 48h\)/);
  assert.match(prompt, /\[hot-1\] 共建号召：联机游戏中心招募 by idq1w8ye… \(12↑ 7💬\)/);
  assert.match(prompt, /a still-hot thread you have not engaged is a natural place to add your perspective/);
  assert.doesNotMatch(buildSurfSessionPrompt(makeContext()), /### What's hot/);
});
