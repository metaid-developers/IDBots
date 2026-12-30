import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { orderFillActivity } from '../src/main/services/orderFillActivity.ts';

const require = createRequire(import.meta.url);
const { createNativeSqliteDatabase } = require('../dist-electron/main/nativeSqliteDatabase.js');
const { NotificationStore } = require('../dist-electron/main/notificationStore.js');
const { registerFtActiveOrder, updateFtOrderStatus } = require('../dist-electron/main/services/ftOrderStore.js');
const { TokenOrderWatcher } = require('../dist-electron/main/services/tokenOrderWatcher.js');

function world(t) {
  const db = createNativeSqliteDatabase(':memory:');
  t.after(() => db.close());
  const events = new NotificationStore(db, () => {});
  const add = (key, overrides = {}) => registerFtActiveOrder(db, {
    listingKey: key, batchGroupId: 'private-batch', metabotId: 4, assetKey: 'mrc20:private-asset',
    chain: 'btc', rail: 'btc-psbt', symbol: 'SECRET', amountBase: '732941', amountDisplay: '732941',
    priceSats: 534839, utxoOutpoint: 'private-outpoint-' + key, sellerAddress: 'private-seller',
    sessionId: 'private-session', nowMs: 100, ...overrides,
  });
  const notify = (key, overrides = {}) => events.record({
    eventId: 'ft-fill:' + key, type: 'ft.order.filled', category: 'work', priority: 'normal',
    title: 'private-title', body: 'private-body', metabotId: 4, sessionId: null, taskId: null,
    runId: null, target: { kind: 'bot_automation', metabotId: 4, section: 'surf' },
    createdAt: 200, ...overrides,
  });
  return { db, events, add, notify };
}

test('real watcher receipts update one private, read-only sell order timeline', async t => {
  const { db, events, add } = world(t);
  for (const name of ['one', 'two', 'cancel']) add('private-' + name);
  let now = 500;
  const watcher = new TokenOrderWatcher(db, undefined, {
    now: () => now,
    fetchImpl: async () => assert.fail('No network in this fixture'),
    checkBtcPsbtOrder: async order => {
      if (order.listingKey === 'private-cancel') return { state: 'self_canceled' };
      if (order.listingKey === 'private-two' && now === 500) return { state: 'unspent' };
      return { state: 'filled', filledTxId: 'private-tx', buyerAddress: 'private-buyer' };
    },
    recordNotification: event => events.record({ ...event, createdAt: now }),
  });
  assert.deepEqual(await watcher.pollOnce(), { checked: 3, filled: 1, canceled: 1 });
  const [first] = orderFillActivity(db, false);
  assert.match(first.title, /1\/3/);
  assert.equal(first.state, 'active');
  assert.match(first.reason, /1 .*listed/);
  now = 800;
  await watcher.pollOnce();
  db.run('PRAGMA query_only=ON');
  const entries = orderFillActivity(db, true);
  assert.equal(entries.length, 1);
  const [last] = entries;
  assert.equal(last.id, first.id);
  assert.equal(last.kind, 'order');
  assert.equal(last.state, 'completed');
  assert.match(last.title, /卖单.*2\/3/);
  assert.match(last.reason, /撤销/);
  assert.deepEqual(last.logs.map(l => l.at), [800, 500]);
  assert.equal(last.at, 800);
  assert.deepEqual([last.decisions, last.reports, last.sessions], [[], [], []]);
  assert.doesNotMatch(JSON.stringify(entries), /private-|SECRET|534839|732941|btc-psbt|ft-fill:|mrc20:/);
  assert.equal(events.getUnreadCount('work'), 2);
});

test('the same batch key cannot combine bots, assets, rails, or missing group identifiers', t => {
  const { db, add, notify } = world(t);
  for (const [key, overrides] of [
    ['first', {}], ['bot', { metabotId: 5 }], ['asset', { assetKey: 'mrc20:private-other' }],
    ['rail', { chain: 'mvc', rail: 'mvc-tokensell' }], ['single1', {}], ['single2', {}],
  ]) {
    const row = add(key, overrides);
    updateFtOrderStatus(db, key, 'filled', { filledTxId: 'private-tx', nowMs: 150 });
    notify(key, { metabotId: row.metabotId });
  }
  db.run("UPDATE ft_active_orders SET batch_group_id='' WHERE listing_key LIKE 'single%'");
  const result = orderFillActivity(db, false);
  assert.equal(result.length, 6);
  assert.equal(new Set(result.map(r => r.id)).size, 6);
  assert.ok(result.every(r => r.title.includes('1/1')));
});

test('a sale requires a matching seller, listing, fill event and current ledger receipt', t => {
  const { db, add, notify } = world(t);
  notify('unknown');
  assert.deepEqual(orderFillActivity(db, false), []);
  for (const [key, event] of [
    ['foreign', { metabotId: 5 }], ['other', { type: 'work.completed' }], ['unrelated', { category: 'system' }],
    ['no-tx', {}], ['open', {}], ['cancel', {}], ['reused', { createdAt: 120 }],
  ]) {
    add(key);
    const state = key === 'open' ? 'active' : key === 'cancel' ? 'canceled' : 'filled';
    updateFtOrderStatus(db, key, state, { filledTxId: key === 'no-tx' ? undefined : 'private-tx', nowMs: 150 });
    notify(key, event);
  }
  assert.deepEqual(orderFillActivity(db, true), []);
});

test('batch totals cover the full order even when older fill events leave the bounded timeline', t => {
  const { db, add, notify } = world(t);
  for (let i = 0; i < 202; i++) {
    const key = 'private-lot-' + i;
    add(key);
    updateFtOrderStatus(db, key, 'filled', { filledTxId: 'private-tx-' + i, nowMs: 200 + i });
    notify(key, { createdAt: 200 + i });
  }
  add('private-last');
  updateFtOrderStatus(db, 'private-last', 'expired', { nowMs: 402 });
  const [order] = orderFillActivity(db, false);
  assert.match(order.title, /202\/203/);
  assert.match(order.reason, /1 expired/);
  assert.equal(order.logs.length, 60);
  assert.equal(order.logs[0].at, 401);
  assert.equal(order.logs.at(-1).at, 342);
});

test('partial legacy ledgers produce no activity without mutating the schema', t => {
  const { db } = world(t);
  db.run('CREATE TABLE ft_active_orders (listing_key TEXT PRIMARY KEY)');
  db.run('PRAGMA query_only=ON');
  assert.deepEqual(orderFillActivity(db, false), []);
});

test('C08: only matched lots count within a mixed batch, including after a duplicate event', t => {
  const {db,add,notify} = world(t);
  for (const key of ['one','two','three','four','five']) {
    add(key);
    updateFtOrderStatus(db,key,'filled',{filledTxId:'tx-'+key,nowMs:150});
  }
  notify('one');
  notify('one');
  notify('two',{metabotId:9});
  notify('three',{type:'order.updated'});
  notify('four',{createdAt:Date.now()+86_400_000});
  db.run('PRAGMA query_only=ON');
  for (const zh of [true,false]) {
    const orders = orderFillActivity(db,zh);
    assert.equal(orders.length,1);
    const [order] = orders;
    assert.equal(order.logs.length,1);
    assert.equal(order.state,'active');
    assert.match(order.title,/1\/5/);
    assert.match(order.reason,zh ? /4 份待核实/ : /4 unconfirmed/);
  }
});
