import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildOwnerTurnInputPrompt } from '../src/main/libs/coworkPromptStrategy';
import { LOCAL_ACCEPTANCE_TURN_GUIDANCE, localAcceptanceForOwnerTurn } from '../src/main/libs/studioLocalAcceptanceTurn';
import { LOCAL_ACCEPTANCE_MARKERS, hasLocalAcceptanceMarker, quoteLocalAcceptanceMarker, requestLocalAcceptance } from '../src/main/shared/studioLocalAcceptance';

const turn = { sessionId: 'studio', acknowledgeOwner: true };
const text = requestLocalAcceptance('Summarize the local sample.', 'zh');

function transcript(content = text, metadata = {}, session = {}) {
  return {
    getSessionWithoutMessages: (sid: string) => sid === turn.sessionId
      ? { sessionType: 'browser', metabotId: 1, assistantMode: true, ...session } : null,
    getLatestHumanMessageId: (sid: string) => sid === turn.sessionId ? 'owner-message' : null,
    getMessageById: (sid: string, id: string) => sid === turn.sessionId && id === 'owner-message'
      ? { id, type: 'user', content, metadata } : null,
  } as Parameters<typeof localAcceptanceForOwnerTurn>[0];
}

test('the Studio option binds a new request or an idle follow-up to its exact message', () => {
  for (const language of ['en', 'zh'] as const) {
    const request = requestLocalAcceptance('Draft one local report.', language);
    assert.equal(requestLocalAcceptance(request, language), request);
    assert.equal(localAcceptanceForOwnerTurn(transcript(request), turn, request), 'owner-message');
    const continued = transcript(request, { submissionId: 'owner-message', submissionMode: 'continue' });
    assert.equal(localAcceptanceForOwnerTurn(continued, turn, buildOwnerTurnInputPrompt(request)), 'owner-message');
  }
  assert.match(LOCAL_ACCEPTANCE_TURN_GUIDANCE, /task_create.*unassigned final Twin/);
  assert.match(LOCAL_ACCEPTANCE_TURN_GUIDANCE, /finalAcceptance="twin_local"/);
  assert.match(LOCAL_ACCEPTANCE_TURN_GUIDANCE, /Old options in chat history are not actionable/);
});

test('quoted, embedded, incomplete and stale markers cannot opt in', () => {
  for (const quoted of [`> ${text}`, `Read this:\n${text}`, ` ${text}`, LOCAL_ACCEPTANCE_MARKERS.zh,
    `${LOCAL_ACCEPTANCE_MARKERS.en}\n  `, 'Twin, please accept this.']) {
    assert.equal(hasLocalAcceptanceMarker(quoted), false);
    assert.equal(localAcceptanceForOwnerTurn(transcript(quoted), turn, quoted), null);
  }
  assert.equal(localAcceptanceForOwnerTurn(transcript('Other turn'), turn, text), null);
  assert.equal(localAcceptanceForOwnerTurn(transcript(), turn, `${text}\nother context`), null);
  assert.equal(localAcceptanceForOwnerTurn(transcript(), { ...turn, sessionId: 'other' }, text), null);
});

test('no grants for callbacks, machine prompts, steers, other surfaces or unavailable history', () => {
  for (const options of [{ acknowledgeOwner: false }, { crossUserLocked: true }]) {
    assert.equal(localAcceptanceForOwnerTurn(transcript(), { ...turn, ...options }, text), null);
  }
  for (const meta of [{ source: 'quick_action' }, { sourceChannel: 'idbots_cross_session' }, { origin: 'heartbeat' },
    { interactionKind: 'steer' }, { liveStageAskAnswer: true }, { isDelegationInternal: true }, { submissionResult: 'failed' }]) {
    assert.equal(localAcceptanceForOwnerTurn(transcript(text, meta), turn, text), null);
  }
  for (const session of [{ autoOrigin: 'schedule' }, { sessionType: 'standard' }, { assistantMode: false }, { metabotId: null }]) {
    assert.equal(localAcceptanceForOwnerTurn(transcript(text, {}, session), turn, text), null);
  }
  const broken = { ...transcript(), getLatestHumanMessageId() { throw new Error('unavailable'); } };
  assert.equal(localAcceptanceForOwnerTurn(broken, turn, text), null);
});

test('the composer option defaults off and resets before submit and on session changes', () => {
  const panel = readFileSync(new URL('../src/renderer/features/botBrowser/BotBrowserCoworkPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /\[localAcceptance, setLocalAcceptance\] = useState\(false\)/);
  assert.match(panel, /setLocalAcceptance\(false\);\s*\}, \[sessionId, chipMetabot\?\.id, canRequestLocalAcceptance\]/);
  assert.match(panel, /const requestReview = canRequestLocalAcceptance && localAcceptance;\s*setLocalAcceptance\(false\)/);
  assert.match(panel, /localAcceptance=\{canRequestLocalAcceptance \? localAcceptance : null\}/);
  assert.match(panel, /onToggle=\{\(\) => setLocalAcceptance\(value => !value\)\}/);
  assert.match(panel, /requestReview \? requestLocalAcceptance\(text, language\) : quoteLocalAcceptanceMarker\(text\)/);
});

test('copying a previously authorized turn with the switch off keeps it a quote', () => {
  for (const marker of Object.values(LOCAL_ACCEPTANCE_MARKERS)) {
    const outgoing = quoteLocalAcceptanceMarker('  '+marker+'\r\nDo this again').trim();
    assert.equal(localAcceptanceForOwnerTurn(transcript(outgoing), turn, outgoing), null);
    assert.ok(outgoing.startsWith('> '+marker));
  }
  assert.equal(quoteLocalAcceptanceMarker('  normal text'), '  normal text');
});
