import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  DEFAULT_ORDERBOOK_MANDATE_TTL_MS,
  FtMandateError,
  FtMandateGate,
  MAX_ORDERBOOK_MANDATE_TTL_MS,
  validateFtMandateDraft,
  type FtMandateDraft,
  type FtMandatePersistenceSnapshot,
  type PersistedFtMandateRecord,
} from '../src/main/services/ftMandateGateService';
import { JsonFileFtMandatePersistence } from '../src/main/services/ftMandatePersistence';

function persistenceFixture(t: TestContext): { directory: string; filePath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-ft-mandate-'));
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // Temp cleanup is best-effort on Windows CI.
    }
  });
  const directory = path.join(root, 'ft-mandates');
  return { directory, filePath: path.join(directory, 'orderbook-v3.json') };
}

function orderbookDraft(overrides: Partial<FtMandateDraft> = {}): Partial<FtMandateDraft> {
  return {
    metabotId: 5,
    action: 'orderbook-maker',
    assetKey: 'mvc-orderbook:space_mbtc',
    symbol: 'SPACE/MBTC',
    rail: 'mvc-orderbook-v3',
    lotCount: 10,
    maxSpendAmount: '10000',
    ...overrides,
  };
}

async function issueOrderbookMandate(
  gate: FtMandateGate,
  nowMs: number,
  overrides: Partial<FtMandateDraft> = {},
) {
  gate.setDirectApprover(async () => ({ approved: true }));
  const result = await gate.requestMandate(orderbookDraft(overrides), { nowMs });
  assert.equal(result.confirmed, true);
  assert.ok(result.mandateToken);
  return result;
}

function restoreGate(filePath: string): FtMandateGate {
  const gate = new FtMandateGate();
  gate.configurePersistence(new JsonFileFtMandatePersistence(filePath));
  return gate;
}

test('FtMandateGate persistence: defaults Orderbook drafts to 24h and leaves other rails memory-only', async (t) => {
  const { filePath } = persistenceFixture(t);
  const draft = validateFtMandateDraft(orderbookDraft());
  assert.equal(DEFAULT_ORDERBOOK_MANDATE_TTL_MS, 24 * 60 * 60 * 1000);
  assert.equal(MAX_ORDERBOOK_MANDATE_TTL_MS, DEFAULT_ORDERBOOK_MANDATE_TTL_MS);
  assert.equal(draft.ttlMs, 24 * 60 * 60 * 1000);

  const gate = new FtMandateGate();
  gate.configurePersistence(new JsonFileFtMandatePersistence(filePath));
  gate.setDirectApprover(async () => ({ approved: true }));
  const result = await gate.requestMandate({
    metabotId: 5,
    action: 'buy-sweep',
    assetKey: 'mrc20:abc',
    symbol: 'ABC',
    rail: 'btc-psbt',
    lotCount: 1,
    maxSpendAmount: '1000',
  });
  assert.equal(result.confirmed, true);
  assert.equal(fs.existsSync(filePath), false);
});

test('FtMandateGate persistence: restores the same token and exact counters across three fresh hosts', async (t) => {
  const { directory, filePath } = persistenceFixture(t);
  const nowMs = Date.now();
  const gate = new FtMandateGate();
  gate.configurePersistence(new JsonFileFtMandatePersistence(filePath));
  const confirmed = await issueOrderbookMandate(gate, nowMs);
  const token = confirmed.mandateToken!;
  const originalExpiresAt = confirmed.expiresAt!;
  assert.equal(originalExpiresAt, nowMs + DEFAULT_ORDERBOOK_MANDATE_TTL_MS);

  const initial = gate.consumeOrderbookSignMandate({
    mandateToken: token,
    metabotId: 5,
    nonSelfOutflowSats: 1000,
    txCount: 1,
    hasExternalP2pkh: false,
    assetKey: 'mvc-orderbook:space_mbtc',
    nowMs: nowMs + 1000,
  });
  assert.equal(initial.remainingSpendAmount, '9000');
  assert.equal(initial.remainingLots, 9);

  const firstRestart = restoreGate(filePath);
  const first = firstRestart.consumeMandate({
    mandateToken: token,
    metabotId: 5,
    action: 'orderbook-maker',
    assetKey: 'mvc-orderbook:space_mbtc',
    rail: 'mvc-orderbook-v3',
    spendAmount: 500,
    lots: 1,
    nowMs: nowMs + 2000,
  });
  assert.equal(first.remainingSpendAmount, '8500');
  assert.equal(first.remainingLots, 8);

  const secondRestart = restoreGate(filePath);
  const second = secondRestart.consumeMandate({
    mandateToken: token,
    metabotId: 5,
    action: 'orderbook-maker',
    assetKey: 'mvc-orderbook:space_mbtc',
    rail: 'mvc-orderbook-v3',
    spendAmount: 200,
    lots: 1,
    nowMs: nowMs + 2500,
  });
  assert.equal(second.remainingSpendAmount, '8300');
  assert.equal(second.remainingLots, 7);
  secondRestart.rollbackMandate(token, 200, 1);
  const rolledBack = secondRestart.getMandateSnapshot(token);
  assert.equal(rolledBack?.spentAmount, '1500');
  assert.equal(rolledBack?.usedLots, 2);
  assert.equal(rolledBack?.expiresAt, originalExpiresAt);

  const thirdRestart = restoreGate(filePath);
  const third = thirdRestart.consumeOrderbookSignMandate({
    mandateToken: token,
    metabotId: 5,
    nonSelfOutflowSats: 200,
    txCount: 1,
    hasExternalP2pkh: false,
    assetKey: 'mvc-orderbook:space_mbtc',
    nowMs: nowMs + 3000,
  });
  assert.equal(third.remainingSpendAmount, '8300');
  assert.equal(third.remainingLots, 7);
  assert.equal(third.expiresAt, originalExpiresAt);

  const finalSnapshot = restoreGate(filePath).getMandateSnapshot(token);
  assert.equal(finalSnapshot?.mandateToken, token);
  assert.equal(finalSnapshot?.metabotId, 5);
  assert.equal(finalSnapshot?.action, 'orderbook-maker');
  assert.equal(finalSnapshot?.assetKey, 'mvc-orderbook:space_mbtc');
  assert.equal(finalSnapshot?.rail, 'mvc-orderbook-v3');
  assert.equal(finalSnapshot?.maxSpendAmount, '10000');
  assert.equal(finalSnapshot?.spentAmount, '1700');
  assert.equal(finalSnapshot?.maxLots, 10);
  assert.equal(finalSnapshot?.usedLots, 3);
  assert.equal(finalSnapshot?.createdAt, nowMs);
  assert.equal(finalSnapshot?.expiresAt, originalExpiresAt);
  assert.equal(finalSnapshot?.allowExternalP2pkh, false);

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(directory, 'orderbook-v3.key')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  }
  assert.deepEqual(fs.readdirSync(directory).sort(), ['orderbook-v3.json', 'orderbook-v3.key']);
});

test('FtMandateGate persistence: expiry, pruning, revocation, and reset never resurrect tokens', async (t) => {
  const { filePath } = persistenceFixture(t);
  const nowMs = Date.now();
  const gate = new FtMandateGate();
  gate.configurePersistence(new JsonFileFtMandatePersistence(filePath));

  const revoked = await issueOrderbookMandate(gate, nowMs);
  const expired = await issueOrderbookMandate(gate, nowMs, { ttlMs: 60_000 });
  const pruned = await issueOrderbookMandate(gate, nowMs, { ttlMs: 60_000 });
  assert.equal(gate.revokeMandate(revoked.mandateToken!), true);
  assert.throws(
    () => gate.consumeOrderbookSignMandate({
      mandateToken: expired.mandateToken!,
      metabotId: 5,
      nonSelfOutflowSats: 0,
      txCount: 0,
      hasExternalP2pkh: false,
      assetKey: 'mvc-orderbook:space_mbtc',
      nowMs: nowMs + 60_000,
    }),
    (error: unknown) => error instanceof FtMandateError && error.code === 'MANDATE_EXPIRED',
  );
  gate.pruneExpired(nowMs + 60_000);

  const reset = await issueOrderbookMandate(gate, nowMs + 1);
  gate.resetForTesting();
  const restored = restoreGate(filePath);
  for (const token of [revoked, expired, pruned, reset]) {
    assert.equal(restored.getMandateSnapshot(token.mandateToken!), null);
  }
  const persisted = new JsonFileFtMandatePersistence(filePath).load() as FtMandatePersistenceSnapshot;
  assert.deepEqual(persisted, { version: 1, records: [] });
});

test('FtMandateGate persistence: corrupted or overscoped records fail closed without crashing startup', async (t) => {
  const { filePath } = persistenceFixture(t);
  const nowMs = Date.now();
  const adapter = new JsonFileFtMandatePersistence(filePath);
  const gate = new FtMandateGate();
  gate.configurePersistence(adapter);
  const confirmed = await issueOrderbookMandate(gate, nowMs);
  const token = confirmed.mandateToken!;
  gate.consumeOrderbookSignMandate({
    mandateToken: token,
    metabotId: 5,
    nonSelfOutflowSats: 1000,
    txCount: 1,
    hasExternalP2pkh: false,
    assetKey: 'mvc-orderbook:space_mbtc',
    nowMs: nowMs + 1000,
  });
  const original = JSON.parse(fs.readFileSync(filePath, 'utf8')) as FtMandatePersistenceSnapshot & { integrity: string };

  const assertTamperingRejected = (mutate: (record: PersistedFtMandateRecord) => void): void => {
    const tampered = structuredClone(original);
    mutate(tampered.records[0]);
    fs.writeFileSync(filePath, `${JSON.stringify(tampered)}\n`, { mode: 0o600 });
    const restored = restoreGate(filePath);
    assert.equal(restored.getMandateSnapshot(token), null);
    assert.throws(
      () => restored.consumeOrderbookSignMandate({
        mandateToken: token,
        metabotId: 5,
        nonSelfOutflowSats: 1,
        txCount: 1,
        hasExternalP2pkh: true,
        assetKey: 'mvc-orderbook:space_mbtc',
      }),
      (error: unknown) => error instanceof FtMandateError && error.code === 'MANDATE_NOT_FOUND',
    );
  };

  assertTamperingRejected(record => { record.allowExternalP2pkh = true; });
  assertTamperingRejected(record => { record.maxLots = 10_001; });
  assertTamperingRejected(record => { record.spentAmount = '10001'; });
  assertTamperingRejected(record => { record.spentAmount = '0'; record.usedLots = 0; });
  assertTamperingRejected(record => { record.expiresAt = record.createdAt + MAX_ORDERBOOK_MANDATE_TTL_MS + 1; });
  assertTamperingRejected(record => { record.rail = 'mvc-tokensell'; });
  assertTamperingRejected(record => { record.revoked = true; });

  fs.writeFileSync(filePath, '{"version":1,"records":[', { mode: 0o600 });
  const corrupted = restoreGate(filePath);
  assert.equal(corrupted.getMandateSnapshot(token), null);
});
