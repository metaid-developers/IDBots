import test from 'node:test';
import assert from 'node:assert/strict';
import { knownActivityBlock, latestActivityBlock } from '../src/renderer/components/metatask/metaTaskFormat';

test('board activity includes unchanged rows and follows the selected view, not the newest sweep', () => {
  const item = (boundaryBlock: number) => ({ freshness: {boundaryBlock} });
  const cached = item(204914);
  const changed = item(199099);
  assert.equal(latestActivityBlock([cached, changed, item(-1)]), 204914);
  assert.equal(latestActivityBlock([changed]), 199099);
  assert.equal(latestActivityBlock([cached]), 204914);
  assert.equal(latestActivityBlock([item(0)]), 0);
  assert.equal(latestActivityBlock([item(-1)]), null);
  assert.equal(latestActivityBlock([]), null);
});

test('MetaTask does not display replay sentinels or compare them to protocol heights', () => {
  for (const n of [-1, -3, null, undefined, 0.3, NaN, Infinity]) assert.equal(knownActivityBlock(n), null);
  for (const n of [0, 1, 191499, 191500]) assert.equal(knownActivityBlock(n), n);
});
