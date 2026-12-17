import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort temp dir cleanup (Windows CI / AV handle tolerance).
  }
}

test('writeFileAtomicSync replaces file contents through a temporary file', () => {
  const { writeFileAtomicSync } = require('../dist-electron/main/libs/atomicFile.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-atomic-'));
  try {
    const target = path.join(dir, 'idbots.sqlite');
    fs.writeFileSync(target, 'old');

    writeFileAtomicSync(target, Buffer.from('new'));

    assert.equal(fs.readFileSync(target, 'utf8'), 'new');
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.includes('.tmp-')),
      [],
    );
  } finally {
    cleanupDir(dir);
  }
});

test('writeFileAtomicSync preserves the original file if rename fails', () => {
  const { writeFileAtomicSync } = require('../dist-electron/main/libs/atomicFile.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-atomic-fail-'));
  try {
    const target = path.join(dir, 'idbots.sqlite');
    fs.writeFileSync(target, 'old');

    assert.throws(
      () => writeFileAtomicSync(target, Buffer.from('new'), {
        renameSync: () => {
          throw new Error('rename failed');
        },
      }),
      /rename failed/,
    );

    assert.equal(fs.readFileSync(target, 'utf8'), 'old');
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.includes('.tmp-')),
      [],
    );
  } finally {
    cleanupDir(dir);
  }
});

test('writeFileAtomicSync preserves the original file if the temp write fails mid-way', () => {
  const { writeFileAtomicSync } = require('../dist-electron/main/libs/atomicFile.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-atomic-writefail-'));
  try {
    const target = path.join(dir, 'idbots.sqlite');
    fs.writeFileSync(target, 'old');

    assert.throws(
      () => writeFileAtomicSync(target, Buffer.from('new'), {
        // A direct writeFileSync(target, …) truncates first and would leave a
        // 4-byte file here; the temp+rename path must leave the target untouched.
        writeFileSync: (tempPath, data) => {
          fs.writeFileSync(tempPath, Buffer.from(data).subarray(0, 4));
          throw new Error('ENOSPC (simulated)');
        },
      }),
      /ENOSPC/,
    );

    assert.equal(fs.readFileSync(target, 'utf8'), 'old');
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.includes('.tmp-')),
      [],
    );
  } finally {
    cleanupDir(dir);
  }
});

test('writeFileAtomicSync retries transient EPERM/EBUSY rename failures on win32', () => {
  const { writeFileAtomicSync } = require('../dist-electron/main/libs/atomicFile.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-atomic-win-retry-'));
  try {
    const target = path.join(dir, 'idbots.sqlite');
    fs.writeFileSync(target, 'old');

    let attempts = 0;
    const sleeps = [];
    writeFileAtomicSync(target, Buffer.from('new-win'), {
      platform: 'win32',
      sleep: (ms) => sleeps.push(ms),
      renameSync: (from, to) => {
        attempts += 1;
        if (attempts <= 2) {
          const err = new Error('EPERM: operation not permitted, rename');
          err.code = attempts === 1 ? 'EPERM' : 'EBUSY';
          throw err;
        }
        fs.renameSync(from, to);
      },
    });

    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [25, 50]);
    assert.equal(fs.readFileSync(target, 'utf8'), 'new-win');
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.includes('.tmp-')),
      [],
    );
  } finally {
    cleanupDir(dir);
  }
});

test('writeFileAtomicSync does not retry non-transient errors on win32 and cleans up temp on exhausted retries', () => {
  const { writeFileAtomicSync } = require('../dist-electron/main/libs/atomicFile.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-atomic-win-exhaust-'));
  try {
    const target = path.join(dir, 'state.json');
    fs.writeFileSync(target, 'old');

    // Non-transient error (EXDEV): fails on attempt 1 with 0 sleeps.
    const exdevSleeps = [];
    let exdevCalls = 0;
    assert.throws(
      () => writeFileAtomicSync(target, Buffer.from('new'), {
        platform: 'win32',
        sleep: (ms) => exdevSleeps.push(ms),
        renameSync: () => {
          exdevCalls += 1;
          const err = new Error('EXDEV: cross-device link not permitted');
          err.code = 'EXDEV';
          throw err;
        },
      }),
      /EXDEV/,
    );
    assert.equal(exdevCalls, 1);
    assert.deepEqual(exdevSleeps, []);
    assert.equal(fs.readFileSync(target, 'utf8'), 'old');

    // Exhausted EACCES retries: retries 5 times then preserves target and removes temp.
    const eaccesSleeps = [];
    assert.throws(
      () => writeFileAtomicSync(target, Buffer.from('new'), {
        platform: 'win32',
        sleep: (ms) => eaccesSleeps.push(ms),
        renameSync: () => {
          const err = new Error('EACCES: permission denied');
          err.code = 'EACCES';
          throw err;
        },
      }),
      /EACCES/,
    );
    assert.deepEqual(eaccesSleeps, [25, 50, 100, 150, 200]);
    assert.equal(fs.readFileSync(target, 'utf8'), 'old');
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.includes('.tmp-')),
      [],
    );
  } finally {
    cleanupDir(dir);
  }
});
