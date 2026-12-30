import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const { METABOT_SYNC_BUSY, tryBeginMetabotSync } =
  require('../dist-electron/main/services/metabotManageService.js');

// Exercise the real registrations and shared lock without loading Electron or publishing.
function manualSync(overrides = {}) {
  const store = {
    getMetabotById(id) {
      if (id === 1 || id === 2) return { id, globalmetaid: 'bot-' + id, boss_global_metaid: 'owner' };
      return null;
    },
  };
  const handlers = new Map();
  const progress = [];
  const record = (target, id) => {
    assert.equal(target, store);
    assert.equal(tryBeginMetabotSync(store, id), undefined, 'hold the slot through persistence');
    progress.push(id);
  };
  const source = readFileSync(new URL('../src/main/main.ts', import.meta.url), 'utf8');
  const start = source.indexOf('const beginManualMetabotSync =');
  const end = source.indexOf("registerIpcHandler('idbots:uploadMetabotHomepageFile'", start);
  assert.ok(start >= 0 && end > start);
  runInNewContext(stripTypeScriptTypes(source.slice(start, end)), {
    Error, // Rejected promises and the IPC error handler share one realm in Electron.
    registerIpcHandler: (name, handler) => handlers.set(name, handler),
    getMetabotStore: () => store,
    METABOT_SYNC_BUSY, tryBeginMetabotSync,
    signOwnerBindingForLocalUser: async () => ({ error: 'Owner confirmation unavailable' }),
    syncMetaBotEditChangesToChain: async () => ({ success: true }),
    syncMetaBotToChain: async () => ({ success: true }),
    applyChainSyncProgress: record,
    recordFullSyncOutcome: record,
    ...overrides,
  });
  return {
    store, progress,
    full: id => handlers.get('idbots:syncMetaBot')({}, id),
    edit: input => handlers.get('idbots:syncMetaBotEditChanges')({}, input),
  };
}

test('manual sync checks existence before owner confirmation or publication', async () => {
  const { full, edit, progress } = manualSync();
  for (const result of [await full(9), await edit({ metabotId: 9 }), await edit({ metabotId: 9, syncOwner: true })]) {
    assert.equal(result.success, false);
    assert.match(result.error, /MetaBot 9 not found/);
  }
  assert.deepEqual(progress, []);
});

test('a pending owner confirmation excludes a full sync and another edit of the same bot', async () => {
  const signer = Promise.withResolvers();
  const { full, edit, progress } = manualSync({ signOwnerBindingForLocalUser: () => signer.promise });
  const first = edit({ metabotId: 1, syncOwner: true });
  assert.equal(await full(1), METABOT_SYNC_BUSY);
  assert.equal(await edit({ metabotId: 1, syncName: true }), METABOT_SYNC_BUSY);
  assert.equal((await full(2)).success, true);
  signer.resolve({ error: 'Declined' });
  assert.equal((await first).error, 'Declined');
  assert.deepEqual(progress, [2]);
  assert.equal((await full(1)).success, true);
  assert.deepEqual(progress, [2, 1]);
});

test('manual sync releases the slot on publication failure and after persisting an edit', async () => {
  const publish = Promise.withResolvers();
  const { full, edit, progress } = manualSync({ syncMetaBotToChain: () => publish.promise });
  const first = full(1);
  assert.equal(await edit({ metabotId: 1, syncBio: true }), METABOT_SYNC_BUSY);
  publish.reject(new Error('Unavailable'));
  assert.equal((await first).error, 'Unavailable');
  assert.equal((await edit({ metabotId: 1, syncName: true })).success, true);
  assert.equal((await edit({ metabotId: 1, syncBio: true })).success, true);
  assert.deepEqual(progress, [1, 1]);
});
