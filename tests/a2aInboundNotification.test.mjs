import test from 'node:test';
import assert from 'node:assert/strict';

const {
  isOwnLocalMetabotPeer,
  recordA2AInboundOwnerNotification,
  shouldRecordA2AInboundNotification,
} = await import('../dist-electron/main/services/a2aInboundNotification.js');

test('local-to-local peers and empty traffic are skipped', () => {
  assert.equal(isOwnLocalMetabotPeer('meta-1', ['meta-1', 'meta-2']), true);
  assert.equal(isOwnLocalMetabotPeer(' META-1 ', ['meta-1']), true);
  assert.equal(isOwnLocalMetabotPeer('peer', ['meta-1']), false);
  assert.equal(shouldRecordA2AInboundNotification({ peerGlobalMetaId: 'meta-1', peerMessageText: 'hello' }, ['meta-1']), false);
  assert.equal(shouldRecordA2AInboundNotification({ peerGlobalMetaId: 'peer', peerMessageText: '   ' }, ['meta-1']), false);
  assert.equal(shouldRecordA2AInboundNotification({ peerGlobalMetaId: 'peer', peerMessageText: 'hello' }, ['meta-1']), true);
  let calls = 0;
  assert.equal(recordA2AInboundOwnerNotification({ recordPrivateChatInbound() { calls += 1; return true; } }, {
    sessionId: 's1', localMetabotId: 7, localMetabotName: 'Twin', peerGlobalMetaId: 'meta-1',
    peerName: 'Twin', peerMessageText: 'hello', autoReplied: true,
  }, { ownGlobalMetaIds: ['meta-1'] }), false);
  assert.equal(calls, 0);
});

test('recording failures are contained and return false', () => {
  const warnings = [];
  const result = recordA2AInboundOwnerNotification({
    recordPrivateChatInbound() { throw new Error('store exploded'); },
  }, {
    sessionId: 's1',
    localMetabotId: 7,
    localMetabotName: 'Twin',
    peerGlobalMetaId: 'peer',
    peerName: 'Peer',
    peerMessageText: 'hello',
    autoReplied: true,
  }, {
    ownGlobalMetaIds: [],
    now: 1000,
    log: (message, error) => warnings.push([message, String(error)]),
  });
  assert.equal(result, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0][0], /Failed to record inbound A2A message/);
});
