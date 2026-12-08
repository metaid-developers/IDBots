import test from 'node:test';
import assert from 'node:assert/strict';

const { applyServerCerebellumDefault } = await import('../dist-electron/main/server/cerebellumServerDefault.js');
const {
  CEREBELLUM_FREE_MODEL,
  CEREBELLUM_FREE_PROVIDER,
  CEREBELLUM_FREE_RELAY_BASE_URL,
} = await import('../dist-electron/main/libs/cerebellumConfig.js');

test('absent cerebellum config is seeded for server tenants', () => {
  const next = applyServerCerebellumDefault({ language: 'zh' });
  assert.deepEqual(next, {
    language: 'zh',
    cerebellum: {
      enabled: true,
      provider: CEREBELLUM_FREE_PROVIDER,
      apiKey: '',
      baseUrl: CEREBELLUM_FREE_RELAY_BASE_URL,
      model: CEREBELLUM_FREE_MODEL,
    },
    cerebellumFreeDefaultMigrationVersion: 1,
  });
});

test('untouched legacy default is seeded for server tenants', () => {
  const next = applyServerCerebellumDefault({
    cerebellum: {
      enabled: false,
      provider: 'typesafe-jev',
      apiKey: '  ',
      baseUrl: 'https://api.typesafe.ai',
      model: 'jev-latest',
    },
  });
  assert.equal(next.cerebellum.enabled, true);
  assert.equal(next.cerebellum.provider, CEREBELLUM_FREE_PROVIDER);
  assert.equal(next.cerebellumFreeDefaultMigrationVersion, 1);
});

test('explicit user or operator cerebellum choices pass through untouched', () => {
  for (const cerebellum of [
    { enabled: false, provider: 'idbots-jev-free', apiKey: '' },
    { enabled: false, provider: 'typesafe-jev', apiKey: 'sk-user' },
    { enabled: true, provider: 'typesafe-jev', apiKey: '' },
    { enabled: true, provider: 'idbots-jev-free', apiKey: '' },
  ]) {
    assert.equal(applyServerCerebellumDefault({ cerebellum }), null);
  }
});

test('already migrated configs are never re-seeded', () => {
  assert.equal(applyServerCerebellumDefault({ cerebellumFreeDefaultMigrationVersion: 1 }), null);
  assert.equal(applyServerCerebellumDefault({ cerebellumFreeDefaultMigrationVersion: 2 }), null);
});
