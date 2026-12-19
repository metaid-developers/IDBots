import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { classifyStudioDecisionResolutionIntent: intent } = require('../dist-electron/main/services/studioChiefOfStaffService.js');
const { buildStudioChiefOfStaffAgentTools } = require('../dist-electron/main/libs/studioChiefOfStaffAgentTools.js');

test('DC-47: B resolves the card but does not accept the task; A can reference past rework', () => {
  assert.equal(intent('acceptance', '主人拍板选 B：修 E6 行、补口径，复验后出 v2 再交验收。'), 'reject');
  assert.equal(intent('acceptance', 'B', 'rework'), 'reject');
  assert.equal(intent('acceptance', 'A: previous rework accepted', 'accept'), 'accept');
  assert.equal(intent('acceptance', 'Proceed', 'continue'), 'unblock');
  assert.equal(intent('acceptance', 'Stop', 'cancel'), 'cancel');
  assert.equal(intent('acceptance', 'A'), 'accept');
});

test('the tool validates and forwards the action separately from the note', async () => {
  let resolve;
  let received;
  buildStudioChiefOfStaffAgentTools({
    sessionId: 'owner',
    tool(name, _, schema, handler) {
      if (name === 'studio_decision_resolve') resolve = { schema, handler };
    },
    control: {
      isTwinSession: () => true,
      resolveDecision(...args) {
        received = args;
        return { ok: true, item: { id: 'card', status: 'resolved' } };
      },
    },
  });
  assert.equal(resolve.schema.action.safeParse('B').success, false);
  await resolve.handler({ queueItemId: 'card', resolutionNote: 'B', action: 'rework' });
  assert.deepEqual(received, ['owner', 'card', 'B', 'rework']);
});
