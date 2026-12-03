import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function createFakeSocket() {
  const handlers = new Map();
  return {
    connected: true,
    disconnectCalls: 0,
    emitCalls: [],
    on(event, handler) {
      handlers.set(event, handler);
      return this;
    },
    emit(event, ...args) {
      this.emitCalls.push([event, ...args]);
    },
    removeAllListeners() {
      handlers.clear();
    },
    disconnect() {
      this.disconnectCalls += 1;
      this.connected = false;
    },
    trigger(event, ...args) {
      const handler = handlers.get(event);
      if (handler) {
        handler(...args);
      }
    },
  };
}

function loadSocketModuleWithFakeIo(fakeIo) {
  const socketIo = require('socket.io-client');
  const originalIo = socketIo.io;
  const modulePath = require.resolve('../dist-electron/main/services/metaWebSocket.js');

  socketIo.io = fakeIo;
  delete require.cache[modulePath];

  return {
    modulePath,
    originalIo,
    socketIo,
    exports: require(modulePath),
  };
}

// Heartbeat timing is driven by the mock clock, so these cases never depend on
// how loaded the machine is: tick() fires the client's interval and timeout
// timers deterministically. dispose() runs in `finally`, so a failed assertion
// cannot leave a heartbeat interval behind — a leaked one used to keep the test
// process alive and hang the whole sweep on a timing miss.
const HEARTBEAT_INTERVAL_MS = 100;
const HEARTBEAT_TIMEOUT_MS = 20;

function createHarness(t) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const sockets = [];
  const loaded = loadSocketModuleWithFakeIo(() => {
    const socket = createFakeSocket();
    sockets.push(socket);
    return socket;
  });
  const { SocketIOClient } = loaded.exports;
  const client = new SocketIOClient({
    url: 'wss://example.test',
    path: '/socket/socket.io',
    metaid: 'idq1bot',
    type: 'pc',
    heartbeatInterval: HEARTBEAT_INTERVAL_MS,
    heartbeatTimeout: HEARTBEAT_TIMEOUT_MS,
  }, () => {});
  const dispose = () => {
    client.disconnect();
    loaded.socketIo.io = loaded.originalIo;
    delete require.cache[loaded.modulePath];
  };
  return { client, sockets, dispose };
}

test('SocketIOClient does not force reconnect before the server has ever proven heartbeat_ack support', (t) => {
  const { client, sockets, dispose } = createHarness(t);
  try {
    client.connect();
    assert.equal(sockets.length, 1);

    sockets[0].trigger('connect');
    // Several heartbeats go unanswered, but the server has never proven
    // heartbeat_ack support, so no timeout is ever armed.
    t.mock.timers.tick(HEARTBEAT_INTERVAL_MS * 5);

    assert.equal(sockets.length, 1);
    assert.equal(sockets[0].disconnectCalls, 0);
  } finally {
    dispose();
  }
});

test('SocketIOClient reconnects on a later missed heartbeat after heartbeat_ack support has been observed', (t) => {
  const { client, sockets, dispose } = createHarness(t);
  try {
    client.connect();
    assert.equal(sockets.length, 1);

    sockets[0].trigger('connect');
    sockets[0].trigger('heartbeat_ack');

    // The next scheduled heartbeat goes unanswered and arms its timeout...
    t.mock.timers.tick(HEARTBEAT_INTERVAL_MS);
    assert.equal(sockets.length, 1);
    // ...which then fires: the client reconnects and drops the dead socket.
    t.mock.timers.tick(HEARTBEAT_TIMEOUT_MS);

    assert.equal(sockets.length, 2);
    assert.equal(sockets[0].disconnectCalls >= 1, true);
  } finally {
    dispose();
  }
});

test('SocketIOClient keeps the current connection when heartbeat acknowledgements arrive in time', (t) => {
  const { client, sockets, dispose } = createHarness(t);
  try {
    client.connect();
    assert.equal(sockets.length, 1);

    sockets[0].trigger('connect');
    sockets[0].trigger('heartbeat_ack');

    // Each heartbeat arms the timeout and each acknowledgement disarms it, so
    // no timeout ever fires across several beats.
    const beats = 5;
    for (let beat = 0; beat < beats; beat += 1) {
      t.mock.timers.tick(HEARTBEAT_INTERVAL_MS);
      sockets[0].trigger('heartbeat_ack');
    }
    assert.ok(sockets[0].emitCalls.length >= beats + 1, 'every heartbeat went out on the current socket');
    t.mock.timers.tick(HEARTBEAT_TIMEOUT_MS);

    assert.equal(sockets.length, 1);
    assert.equal(sockets[0].disconnectCalls, 0);
  } finally {
    dispose();
  }
});
