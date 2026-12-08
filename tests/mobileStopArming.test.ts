import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  STOP_ARM_DELAY_MS,
  resolveStopArmedAt,
} from '../src/mobile/app/hooks/stopArming';

describe('mobile stop arming', () => {
  it('keeps the stop control inert for 2.5 s after a send', () => {
    assert.equal(STOP_ARM_DELAY_MS, 2_500);
    const sentAt = 1_000_000;
    assert.equal(
      resolveStopArmedAt(sentAt, sentAt, sentAt),
      sentAt + STOP_ARM_DELAY_MS,
    );
  });

  it('anchors on the later of the last send and the start of the streaming episode', () => {
    // Sending again while a turn is already running re-arms the window.
    const sentAt = 2_000_000;
    const streamingSince = 1_000_000;
    assert.equal(
      resolveStopArmedAt(sentAt, sentAt, streamingSince),
      sentAt + STOP_ARM_DELAY_MS,
    );
    // A session that was already running when the screen opened arms from now.
    assert.equal(
      resolveStopArmedAt(5_000_000, 0, 4_000_000),
      4_000_000 + STOP_ARM_DELAY_MS,
    );
  });

  it('measures from now when neither anchor is known', () => {
    assert.equal(resolveStopArmedAt(9_000_000, 0, 0), 9_000_000 + STOP_ARM_DELAY_MS);
  });

  it('would have blocked the 2026-12-08 accidental stop 2.3 s after the send', () => {
    // Tenant evidence: the message was accepted at 17:58:12.43 and
    // cowork:session:stop was invoked at 17:58:14.76 — 2.33 s later, by a tap
    // the owner never made.
    const sentAt = 1_000_000;
    const tapAt = sentAt + 2_330;
    const armedAt = resolveStopArmedAt(sentAt, sentAt, sentAt);
    assert.ok(tapAt < armedAt, 'a tap 2.3 s after the send is still inside the window');
  });
});
