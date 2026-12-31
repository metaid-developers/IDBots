import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import test, { type TestContext } from 'node:test';
import { studioFileRevisions } from '../src/main/services/studioHtmlCheck';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'studio-file-revision-'));
  t.after(() => {
    try { rmSync(directory, { recursive: true, force: true }); } catch { /* OS temp cleanup. */ }
  });
  const root = join(directory, 'workspace');
  mkdirSync(root);
  const file = join(root, 'report.html');
  writeFileSync(file, '<html><body>42</body></html>');
  const step = {
    id: 'report', status: 'waiting_owner' as const, evidence: [{ kind: 'file', uri: file }],
  };
  const detail = { originChannel: 'studio' as const, originSessionId: 'studio-1', subtasks: [step] };
  const read = () => studioFileRevisions(detail, sid => sid === 'studio-1' ? root : undefined);
  return { root, file, directory, step, detail, read };
}

test('a direct Studio owner review binds the exact bytes even at the same path and size', t => {
  const { file, detail, read } = fixture(t);
  const original = JSON.stringify(detail);
  const first = read();
  assert.match(first.report!, /^[0-9a-f]{64}$/);
  assert.deepEqual(read(), first);
  writeFileSync(file, '<html><body>43</body></html>');
  assert.match(read().report!, /^[0-9a-f]{64}$/);
  assert.notEqual(read().report, first.report);
  renameSync(file, file + '.old');
  assert.equal(read().report, null);
  assert.equal(read().report, null, 'a missing file remains ineligible on refresh');
  assert.equal(JSON.stringify(detail), original, 'no file observations leak into the task detail');
});

test('a changed second report invalidates its step, and a missing report leaves other steps usable', t => {
  const { detail, step, root, read } = fixture(t);
  const next = join(root, 'revision.HTM');
  writeFileSync(next, 'one');
  step.evidence.push({ kind: 'file', uri: next });
  detail.subtasks.push({ ...step, id: 'another', evidence: [step.evidence[0]] });
  const first = read();
  writeFileSync(next, 'two');
  assert.notEqual(read().report, first.report);
  renameSync(next, next + '.old');
  const missing = read();
  assert.equal(missing.report, null);
  assert.equal(missing.another, first.another);
  assert.match(missing.another!, /^[0-9a-f]{64}$/);
});

test('unavailable workspace, out-of-scope paths, empty files and nonregular files fail closed', t => {
  const { directory, detail, root, step, read } = fixture(t);
  assert.equal(studioFileRevisions(detail).report, null);
  assert.equal(studioFileRevisions(detail, () => { throw new Error('unavailable'); }).report, null);
  assert.equal(studioFileRevisions(detail, () => parse(root).root).report, null);
  assert.equal(studioFileRevisions({ ...detail, originSessionId: null }, () => root).report, null);
  const outside = join(directory, 'outside.html');
  const empty = join(root, 'empty.html');
  const folder = join(root, 'directory.html');
  writeFileSync(outside, 'outside');
  writeFileSync(empty, '');
  mkdirSync(folder);
  for (const uri of [outside, empty, folder, 'report.html', '//server/share/report.html']) {
    step.evidence[0].uri = uri;
    assert.equal(read().report, null, uri);
  }
});

test('a hard link cannot turn a file outside the workspace into review evidence', t => {
  const { directory, root, step, read } = fixture(t);
  const outside = join(directory, 'outside.html');
  writeFileSync(outside, 'outside');
  step.evidence[0].uri = join(root, 'linked.html');
  linkSync(outside, step.evidence[0].uri);
  assert.equal(read().report, null);
});

test('symlinks in either the filename or its ancestors do not authorize a read', { skip: process.platform === 'win32' }, t => {
  const { directory, file, root, step, read } = fixture(t);
  const link = join(root, 'link.html');
  symlinkSync(file, link);
  step.evidence[0].uri = link;
  assert.equal(read().report, null);
  writeFileSync(join(directory, 'outside.html'), 'outside');
  symlinkSync(directory, join(root, 'redirect'));
  step.evidence[0].uri = join(root, 'redirect', 'outside.html');
  assert.equal(read().report, null);
});

test('the snapshot bounds both HTML file size and count without approving a partial set', t => {
  const { file, step, read } = fixture(t);
  writeFileSync(file, Buffer.alloc(2 * 1024 * 1024 + 1));
  assert.equal(read().report, null);
  writeFileSync(file, 'small');
  step.evidence = Array(4).fill({ kind: 'file', uri: file });
  assert.match(read().report!, /^[0-9a-f]{64}$/);
  step.evidence.push({ kind: 'file', uri: file });
  assert.equal(read().report, null);
});

test('unrelated tasks, settled evidence and structured worker submissions never open a workspace', t => {
  const { detail, step } = fixture(t);
  let calls = 0;
  const resolve = () => { calls++; return undefined; };
  assert.deepEqual(Object.keys(studioFileRevisions({ ...detail, originChannel: 'botworks' }, resolve)), []);
  const revisions = studioFileRevisions({ ...detail, subtasks: [
    { ...step, status: 'accepted' },
    { ...step, status: 'in_progress' },
    { ...step, evidence: [{ kind: 'url', uri: 'https://example.invalid/report.html' }] },
    { ...step, evidence: [{ kind: 'file', uri: 'other.txt' }] },
    { ...step, submission: {
      outcome: 'ready_for_review', workerMetabotId: 1, workerSessionId: 'worker', summary: 'draft',
      artifacts: [], evidence: step.evidence, blockers: [], submittedAt: '2026-12-29T00:00:00.000Z',
    } },
  ] }, resolve);
  assert.deepEqual(Object.keys(revisions), []);
  assert.equal(calls, 0);
});
