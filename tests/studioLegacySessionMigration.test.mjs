// Legacy Studio sessions bent back to assistant mode on upgrade:
// pre-marker browser sessions (and forks created before forkSession copied the
// flag) ran desktop_browser/unattended — Auto effort resolved to max, no
// first-sentence bubble, professional three-dot indicator in Studio.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createCoworkStore, createSqliteStore, getRow } from './memoryTestUtils.mjs';

const STUDIO_ASSISTANT_MODE_MIGRATION_KEY = 'cowork.studioBrowserAssistantMode.v1.completed';

test('upgrade marks legacy human Studio browser sessions as assistant mode once', async () => {
  const { db, cleanup } = await createSqliteStore();
  try {
    // First construction runs the schema migrations so the legacy columns exist.
    createCoworkStore(db);
    // Simulate the pre-marker install state: the one-shot marker is absent and
    // legacy rows carry assistant_mode = 0.
    db.run('DELETE FROM kv WHERE key = ?', [STUDIO_ASSISTANT_MODE_MIGRATION_KEY]);
    const now = Date.now();
    db.run(`
      INSERT INTO cowork_sessions (id, title, status, cwd, created_at, updated_at, session_type, assistant_mode)
      VALUES ('legacy-studio', 'Legacy Studio', 'idle', '/tmp/s', ?, ?, 'browser', 0)
    `, [now, now]);
    db.run(`
      INSERT INTO cowork_sessions (id, title, status, cwd, created_at, updated_at, session_type, assistant_mode, auto_origin)
      VALUES ('auto-browser', 'Auto run', 'idle', '/tmp/a', ?, ?, 'browser', 0, 'orchestration')
    `, [now, now]);
    db.run(`
      INSERT INTO cowork_sessions (id, title, status, cwd, created_at, updated_at, session_type, assistant_mode)
      VALUES ('legacy-standard', 'BotWorks', 'idle', '/tmp/b', ?, ?, 'standard', 0)
    `, [now, now]);

    createCoworkStore(db);

    assert.equal(
      getRow(db, "SELECT assistant_mode FROM cowork_sessions WHERE id = 'legacy-studio'").assistant_mode,
      1,
      'legacy human Studio browser session is marked assistant mode',
    );
    assert.equal(
      getRow(db, "SELECT assistant_mode FROM cowork_sessions WHERE id = 'auto-browser'").assistant_mode,
      0,
      'unattended auto-origin browser runs stay unmarked',
    );
    assert.equal(
      getRow(db, "SELECT assistant_mode FROM cowork_sessions WHERE id = 'legacy-standard'").assistant_mode,
      0,
      'BotWorks standard sessions stay unmarked',
    );

    // Idempotent: rows inserted after the migration are not re-flipped on the
    // next startup (kv marker keeps the legacy backfill one-shot).
    db.run(`
      INSERT INTO cowork_sessions (id, title, status, cwd, created_at, updated_at, session_type, assistant_mode)
      VALUES ('later-browser', 'Later', 'idle', '/tmp/l', ?, ?, 'browser', 0)
    `, [now, now]);
    createCoworkStore(db);
    assert.equal(
      getRow(db, "SELECT assistant_mode FROM cowork_sessions WHERE id = 'later-browser'").assistant_mode,
      0,
      'the kv marker keeps the migration one-shot',
    );
  } finally {
    cleanup();
  }
});
