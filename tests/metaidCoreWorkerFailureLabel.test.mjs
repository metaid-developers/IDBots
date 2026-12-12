import test from 'node:test';
import assert from 'node:assert/strict';

const { parseCreatePinWorkerResultForTests } = await import(
  '../dist-electron/main/services/metaidCore.js'
);

test('structured worker business failure carries workerReportedFailure', () => {
  const stdout = '{"success":false,"error":"fetch failed","staleOutpoints":["abc123:0"]}\n';
  assert.throws(
    () => parseCreatePinWorkerResultForTests({ stdout, stderr: '', exitCode: 1 }),
    (error) => {
      assert.equal(error.message, 'fetch failed');
      // The host parsed this output fine — the worker itself reported the
      // failure. It must be flagged so the close-catch can log it as
      // "Worker reported failure" (WARN) instead of "Worker output parse
      // failed" (ERROR).
      assert.equal(error.workerReportedFailure, true);
      assert.deepEqual(error.staleOutpoints, ['abc123:0']);
      return true;
    },
  );
});

test('insufficient-balance business failure carries workerReportedFailure too', () => {
  const stdout = '{"success":false,"error":"Not enough balance","requestedSats":1000,"spendableSats":500}\n';
  assert.throws(
    () => parseCreatePinWorkerResultForTests({ stdout, stderr: '', exitCode: 1 }),
    (error) => {
      assert.equal(error.message, 'Not enough balance');
      assert.equal(error.workerReportedFailure, true);
      assert.equal(error.requestedSats, 1000);
      assert.equal(error.spendableSats, 500);
      return true;
    },
  );
});

test('true host-side parse failure (no JSON line) does not carry the flag', () => {
  assert.throws(
    () => parseCreatePinWorkerResultForTests({ stdout: 'worker exploded without json\n', stderr: '', exitCode: 1 }),
    (error) => {
      assert.equal(error.message, 'worker exploded without json');
      // No structured worker output: this is a genuine host-side parse
      // failure and keeps the "Worker output parse failed" ERROR label.
      assert.equal(error.workerReportedFailure, undefined);
      return true;
    },
  );
});
