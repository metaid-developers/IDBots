import test from 'node:test';
import assert from 'node:assert/strict';
import { archivePageIndex, watchArchivePage } from '../src/renderer/components/settings/useArchivePage';

test('a stale Bot query cannot replace a new empty page, even when the old lookup fails last', async () => {
  for (const fail of [false, true]) {
    const old = Promise.withResolvers<{ rows: string[]; total: number }>();
    const received: unknown[] = [];
    const cancel = watchArchivePage(() => old.promise, page => received.push(page));
    cancel();
    const fresh = { rows: [], total: 0 };
    const dispose = watchArchivePage(async () => fresh, page => received.push(page));
    await Promise.resolve();
    if (fail) old.reject(new Error('late IPC failure'));
    else old.resolve({rows:['old'], total:1});
    await Promise.resolve();
    assert.deepEqual(received, [fresh]);
    dispose();
  }
});

test('leaving during debounce cancels the read, and failures are distinct from zero matches', async () => {
  let reads = 0;
  const cancel = watchArchivePage(async () => { reads++; return { rows: [], total: 0 }; }, assert.fail, 1);
  cancel();
  await new Promise(resolve => setTimeout(resolve, 6));
  assert.equal(reads, 0);
  const error = await new Promise(resolve => watchArchivePage(async () => { throw new Error('no page'); }, resolve));
  assert.equal(error, null);
});

test('the post-restore page comes from the fresh count, even after switching filters', () => {
  assert.equal(archivePageIndex(21, 10, 2), 2);
  assert.equal(archivePageIndex(20, 10, 2), 1);
  assert.equal(archivePageIndex(0, 10, 7), 0);
  assert.equal(archivePageIndex(250, 10, 1), 1);
});
