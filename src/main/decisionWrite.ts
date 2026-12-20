import type { SqliteDatabase } from './sqliteTypes';

// Studio decisions synchronously update two stores on the same connection.
// sql.js export closes an open transaction. Save once after RELEASE and
// deliver observers only when both sides of the ruling are visible.
const pending = new WeakMap<SqliteDatabase, Array<() => void>>();

export function deferDecisionEvent(db: SqliteDatabase, emit: () => void): boolean {
  const events = pending.get(db);
  if (!events) return false;
  events.push(emit);
  return true;
}

export function decisionAwareSave(db: SqliteDatabase, save: () => void): () => void {
  return () => { if (!pending.has(db)) save(); };
}

export function writeDecision<T>(db: SqliteDatabase, save: () => void, apply: () => T): T {
  if (pending.has(db)) throw new Error('Nested Studio decision');
  const events: Array<() => void> = [];
  db.run('SAVEPOINT studio_ruling');
  pending.set(db, events);
  let result: T;
  try {
    result = apply();
    db.run('RELEASE studio_ruling');
  } catch (error) {
    db.run('ROLLBACK TO studio_ruling');
    db.run('RELEASE studio_ruling');
    throw error;
  } finally {
    pending.delete(db);
  }
  save();
  for (const emit of events) emit();
  return result;
}
