import test from 'node:test';
import assert from 'node:assert/strict';

const { sponsorErrorLogFields } = await import('../dist-electron/main/services/mvcSponsorErrorDiagnostics.js');

test('sponsor fallback diagnostics keep service fields and clamp the message', () => {
  const error = new Error(`x${'a'.repeat(400)}`);
  error.code = 'mvc_fee_assist_pre_failed';
  error.status = 503;
  error.serviceErrorCode = 'TRAFFIC_INSUFFICIENT';
  error.serviceMessage = `real sponsor failure ${'b'.repeat(400)}`;
  error.requestBytes = 12345;
  const fields = sponsorErrorLogFields(error);
  assert.equal(fields.status, 503);
  assert.equal(fields.code, 'mvc_fee_assist_pre_failed');
  assert.equal(fields.serviceErrorCode, 'TRAFFIC_INSUFFICIENT');
  assert.equal(fields.serviceMessage.length, 300);
  assert.match(fields.serviceMessage, /^real sponsor failure/);
  assert.equal(fields.requestBytes, 12345);
});

test('sponsor fallback diagnostics omit absent fields', () => {
  assert.deepEqual(sponsorErrorLogFields(new Error('plain')), { serviceMessage: 'plain' });
});
