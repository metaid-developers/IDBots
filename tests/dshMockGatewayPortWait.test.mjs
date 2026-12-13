// startMockServer (dsh-runtime/test/fixtures/mock-openai.mjs) must wait for a
// port that another parallel test file still holds instead of failing on
// EADDRINUSE: the suites hand out a handful of fixed mock ports, several files
// share one, and files start in parallel (the unwired sweep, a second session
// running the same chain).
//
// Run: node --test tests/dshMockGatewayPortWait.test.mjs   (from the repo root)

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startMockServer } from '../dsh-runtime/test/fixtures/mock-openai.mjs';

const listen = (server, port) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', resolve);
});
const close = (server) => new Promise((resolve) => server.close(resolve));

test('startMockServer waits for a port another file still holds instead of failing on EADDRINUSE', async () => {
  // Hold any free port the way a parallel test file holds a shared mock port.
  const holder = http.createServer();
  await listen(holder, 0);
  let settled = false;
  const pending = startMockServer(holder.address().port).then((started) => {
    settled = true;
    return started;
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(settled, false, 'must keep waiting while the port is held');
  } finally {
    await close(holder);
  }

  const { server, seen } = await pending;
  try {
    assert.equal(server.listening, true);
    assert.deepEqual(seen, []);
  } finally {
    await close(server);
  }
});
