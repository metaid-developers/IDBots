import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type Database from 'better-sqlite3';
import { FakeDocker } from './fake-docker/index.mjs';
import {
  freshDb,
  insertInvite,
  seedUserAndTenant,
  startAlertSink,
  startTestApp,
  waitFor,
  type TestApp,
} from './helpers.js';
import { DockerClient } from '../src/docker/client.js';
import { sha256Hex } from '../src/crypto.js';
import {
  isRecoverableProvisionFailure,
  provisionTenant,
  triggerRetryFailedProvisioning,
} from '../src/services/provisioning.js';
import { recoverTenant } from '../src/services/recovery.js';
import { upgradeTenants } from '../src/services/upgrade.js';
import { triggerWakeHibernatedTenant } from '../src/services/hibernation.js';
import { checkContainerInviteEligibility } from '../src/services/inviteGate.js';

/**
 * Container invite gate (staging fake-account incident): no account without a
 * recorded, still-valid invite may obtain, wake, repair, or upgrade a tenant
 * container. Every refusal is terminal, audited, and alerted.
 */

const IMAGE_1_0 = 'tenant:1.0.0';
const IMAGE_1_1 = 'tenant:1.1.0';

let db: Database.Database;
let fake: FakeDocker;
let client: DockerClient;
let sink: { url: string; messages: string[]; close: () => Promise<void> };
let app: TestApp;

before(async () => {
  db = freshDb();
  fake = new FakeDocker({
    imageEnv: {
      [IMAGE_1_0]: { FAKE_TENANT_APP_VERSION: '1.0.0' },
      [IMAGE_1_1]: { FAKE_TENANT_APP_VERSION: '1.1.0' },
    },
  });
  await fake.listen(0);
  client = new DockerClient(fake.url());
  sink = await startAlertSink();
  app = await startTestApp({
    db,
    dockerUrl: fake.url(),
    alertWebhook: sink.url,
    tenantImage: IMAGE_1_0,
  });
  for (const [ref, version] of [[IMAGE_1_0, '1.0.0'], [IMAGE_1_1, '1.1.0']] as const) {
    const res = await fetch(`${fake.url()}/fake/images`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref, labels: { 'org.idbots.version': version, 'org.idbots.rollback-safe-to': '' } }),
    });
    assert.equal(res.status, 201);
  }
});

after(async () => {
  await app.close();
  await sink.close();
  await fake.close();
  db.close();
});

function tenant(id: string): { status: string; last_error: string | null; image: string } {
  return db.prepare('SELECT status, last_error, image FROM tenants WHERE id = ?').get(id) as {
    status: string;
    last_error: string | null;
    image: string;
  };
}

function gateAudits(tenantId: string): Array<{ action: string; detail_json: string }> {
  return db
    .prepare("SELECT action, detail_json FROM audit_log WHERE target = ? AND action = 'security.invite_gate.refused'")
    .all(tenantId) as Array<{ action: string; detail_json: string }>;
}

async function containersFor(tenantId: string): Promise<Array<{ Id: string }>> {
  return client.listContainers({ namePrefix: `idb-${tenantId}`, all: true });
}

async function createContainer(tenantId: string, start: boolean): Promise<string> {
  const created = await client.createContainer({
    name: `idb-${tenantId}`,
    image: IMAGE_1_0,
    env: {
      IDBOTS_SERVER_MODE: '1',
      IDBOTS_TENANT_ID: tenantId,
      IDBOTS_GATEWAY_SECRET: 'test-secret',
      FAKE_TENANT_HEALTH_AFTER_MS: '0',
      FAKE_TENANT_PHASES: 'ready:0',
      FAKE_TENANT_APP_VERSION: '1.0.0',
    },
  });
  if (start) {
    await client.startContainer(created.Id);
  }
  return created.Id;
}

async function isRunning(containerId: string): Promise<boolean> {
  const inspect = await client.inspectContainer(containerId);
  return Boolean(inspect.State.Running);
}

function disableUser(userId: string): void {
  db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(userId);
}

describe('checkContainerInviteEligibility', () => {
  test('refuses a missing user, a disabled user, and a user without an invite code', () => {
    assert.equal(checkContainerInviteEligibility(db, 'u_nope').reason, 'USER_MISSING');

    seedUserAndTenant(db, {
      userId: 'u_gate_disabled',
      phone: '+8613900007001',
      tenantId: 't_gate_disabled',
      status: 'provisioning',
    });
    disableUser('u_gate_disabled');
    assert.equal(checkContainerInviteEligibility(db, 'u_gate_disabled').reason, 'USER_DISABLED');

    seedUserAndTenant(db, {
      userId: 'u_gate_null',
      phone: '+8613900007002',
      tenantId: 't_gate_null',
      status: 'provisioning',
      inviteCode: null,
    });
    assert.equal(checkContainerInviteEligibility(db, 'u_gate_null').reason, 'INVITE_CODE_MISSING');
  });

  test('refuses a code with no invite record and a disabled invite; accepts a real invite', () => {
    seedUserAndTenant(db, {
      userId: 'u_gate_orphan',
      phone: '+8613900007003',
      tenantId: 't_gate_orphan',
      status: 'provisioning',
      inviteCode: 'GATE-ORPHAN',
    });
    db.prepare("DELETE FROM invites WHERE code = 'GATE-ORPHAN'").run();
    const orphan = checkContainerInviteEligibility(db, 'u_gate_orphan');
    assert.equal(orphan.reason, 'INVITE_RECORD_MISSING');
    assert.ok(!orphan.detail.includes('GATE-ORPHAN'), 'the invite code itself is never echoed');

    insertInvite(db, { code: 'GATE-OFF', maxUses: 5, disabled: 1, now: Date.now() });
    seedUserAndTenant(db, {
      userId: 'u_gate_off',
      phone: '+8613900007004',
      tenantId: 't_gate_off',
      status: 'provisioning',
      inviteCode: 'GATE-OFF',
    });
    assert.equal(checkContainerInviteEligibility(db, 'u_gate_off').reason, 'INVITE_DISABLED');

    insertInvite(db, { code: 'GATE-ON', maxUses: 5, now: Date.now() });
    seedUserAndTenant(db, {
      userId: 'u_gate_on',
      phone: '+8613900007005',
      tenantId: 't_gate_on',
      status: 'provisioning',
      inviteCode: 'GATE-ON',
    });
    assert.equal(checkContainerInviteEligibility(db, 'u_gate_on').ok, true);
  });

  test('accepts a partner invite grant and an expired or exhausted local invite', () => {
    seedUserAndTenant(db, {
      userId: 'u_gate_partner',
      phone: '+8613900007006',
      tenantId: 't_gate_partner',
      status: 'provisioning',
      inviteCode: 'IDB-PARTNER',
    });
    db.prepare("DELETE FROM invites WHERE code = 'IDB-PARTNER'").run();
    db.prepare(
      `INSERT INTO invite_grants (user_id, tenant_id, code, plan_id, period_days, trial_ends_at, created_at, updated_at)
       VALUES ('u_gate_partner', 't_gate_partner', 'IDB-PARTNER', 'me_pro', 14, ?, ?, ?)`,
    ).run(Date.now() + 86_400_000, Date.now(), Date.now());
    assert.equal(checkContainerInviteEligibility(db, 'u_gate_partner').ok, true);

    // An account that already consumed the last seat of an expired invite is
    // legitimate: expiry/exhaustion after sign-up must not strand it.
    insertInvite(db, {
      code: 'GATE-SPENT',
      maxUses: 1,
      usedCount: 1,
      expiresAt: Date.now() - 86_400_000,
      now: Date.now() - 2 * 86_400_000,
    });
    seedUserAndTenant(db, {
      userId: 'u_gate_spent',
      phone: '+8613900007007',
      tenantId: 't_gate_spent',
      status: 'provisioning',
      inviteCode: 'GATE-SPENT',
    });
    assert.equal(checkContainerInviteEligibility(db, 'u_gate_spent').ok, true);
  });

  test('a disabled invite row also stops a partner-grant account', () => {
    // The grant row is the proof for a partner account, but an operator who
    // disables the invite row must still be able to cut the account off.
    insertInvite(db, { code: 'GATE-PARTNER-OFF', maxUses: 5, disabled: 1, now: Date.now() });
    seedUserAndTenant(db, {
      userId: 'u_gate_partner_off',
      phone: '+8613900007008',
      tenantId: 't_gate_partner_off',
      status: 'provisioning',
      inviteCode: 'GATE-PARTNER-OFF',
    });
    db.prepare(
      `INSERT INTO invite_grants (user_id, tenant_id, code, plan_id, period_days, trial_ends_at, created_at, updated_at)
       VALUES ('u_gate_partner_off', 't_gate_partner_off', 'GATE-PARTNER-OFF', 'me_pro', 14, ?, ?, ?)`,
    ).run(Date.now() + 86_400_000, Date.now(), Date.now());
    assert.equal(checkContainerInviteEligibility(db, 'u_gate_partner_off').reason, 'INVITE_DISABLED');

    // Re-enabling the invite row restores the grant account.
    db.prepare("UPDATE invites SET disabled = 0 WHERE code = 'GATE-PARTNER-OFF'").run();
    assert.equal(checkContainerInviteEligibility(db, 'u_gate_partner_off').ok, true);
  });
});

describe('provisioning is gated', () => {
  test('a user without an invite never reaches Docker; the failure is terminal, audited, and alerted', async () => {
    seedUserAndTenant(db, {
      userId: 'u_gate_prov_null',
      phone: '+8613900007011',
      tenantId: 't_gate_prov_null',
      status: 'provisioning',
      inviteCode: null,
    });
    const alertsBefore = sink.messages.length;

    await provisionTenant(app.app, 't_gate_prov_null');

    const row = tenant('t_gate_prov_null');
    assert.equal(row.status, 'failed');
    assert.match(row.last_error ?? '', /^invite gate refused: /);
    assert.deepEqual(await containersFor('t_gate_prov_null'), [], 'no container was created');
    const volumes = await client.listVolumes?.('idb-t_gate_prov_null-data').catch(() => []);
    assert.equal((volumes ?? []).length, 0, 'no volume was created');

    // Terminal: the retry paths treat it as non-recoverable and never loop.
    assert.equal(isRecoverableProvisionFailure(row), false);
    assert.equal(
      triggerRetryFailedProvisioning(app.app, 't_gate_prov_null', { source: 'poller', now: Date.now() + 60_000 }),
      false,
    );
    assert.equal(tenant('t_gate_prov_null').status, 'failed');

    assert.equal(gateAudits('t_gate_prov_null').length, 1);
    await waitFor(async () => (sink.messages.length > alertsBefore ? true : null));
    assert.ok(
      sink.messages.slice(alertsBefore).some((message) => message.includes('INVITE_CODE_MISSING')),
      'the operator alert names the refusal reason',
    );
  });

  test('a disabled user with a real invite is refused too', async () => {
    seedUserAndTenant(db, {
      userId: 'u_gate_prov_disabled',
      phone: '+8613900007012',
      tenantId: 't_gate_prov_disabled',
      status: 'provisioning',
    });
    disableUser('u_gate_prov_disabled');

    await provisionTenant(app.app, 't_gate_prov_disabled');

    assert.equal(tenant('t_gate_prov_disabled').status, 'failed');
    assert.match(tenant('t_gate_prov_disabled').last_error ?? '', /USER_DISABLED/);
    assert.deepEqual(await containersFor('t_gate_prov_disabled'), []);
  });

  test('a legitimate user still provisions normally', async () => {
    seedUserAndTenant(db, {
      userId: 'u_gate_prov_ok',
      phone: '+8613900007013',
      tenantId: 't_gate_prov_ok',
      status: 'provisioning',
    });

    await provisionTenant(app.app, 't_gate_prov_ok');

    assert.equal(tenant('t_gate_prov_ok').status, 'booting');
    assert.equal((await containersFor('t_gate_prov_ok')).length, 1);
  });
});

describe('waking, recovery, and upgrades are gated', () => {
  test('a hibernated tenant of a disabled user is not woken', async () => {
    seedUserAndTenant(db, {
      userId: 'u_gate_wake',
      phone: '+8613900007021',
      tenantId: 't_gate_wake',
      status: 'stopped',
    });
    const containerId = await createContainer('t_gate_wake', false);
    db.prepare(
      `INSERT INTO invite_grants (user_id, tenant_id, code, plan_id, period_days, trial_ends_at, hibernated_at, created_at, updated_at)
       VALUES ('u_gate_wake', 't_gate_wake', 'SEED-u_gate_wake', 'me_pro', 14, ?, ?, ?, ?)`,
    ).run(Date.now() - 86_400_000, Date.now() - 3_600_000, Date.now(), Date.now());
    disableUser('u_gate_wake');

    triggerWakeHibernatedTenant(app.app, 'u_gate_wake');
    await waitFor(async () => (tenant('t_gate_wake').status === 'failed' ? true : null));

    assert.match(tenant('t_gate_wake').last_error ?? '', /^invite gate refused: /);
    assert.equal(await isRunning(containerId), false, 'the container stayed stopped');
    assert.equal(gateAudits('t_gate_wake').length, 1);
  });

  test('startup recovery refuses to hand a container back to a disabled user', async () => {
    seedUserAndTenant(db, {
      userId: 'u_gate_recover',
      phone: '+8613900007022',
      tenantId: 't_gate_recover',
      status: 'provisioning',
    });
    const containerId = await createContainer('t_gate_recover', false);
    disableUser('u_gate_recover');

    const outcome = await recoverTenant(app.app, {
      id: 't_gate_recover',
      status: 'provisioning',
      user_id: 'u_gate_recover',
      host_id: 'h_testhost',
      container_name: 'idb-t_gate_recover',
      volume_name: 'idb-t_gate_recover-data',
      image: IMAGE_1_0,
      previous_image: null,
      gateway_secret_enc: 'unused',
    });

    assert.equal(outcome, 'failed');
    assert.equal(tenant('t_gate_recover').status, 'failed');
    assert.equal(await isRunning(containerId), false);
  });

  test('an upgrade of a disabled user is skipped and leaves the running container alone', async () => {
    seedUserAndTenant(db, {
      userId: 'u_gate_upgrade',
      phone: '+8613900007023',
      tenantId: 't_gate_upgrade',
      status: 'ready',
      image: IMAGE_1_0,
    });
    const containerId = await createContainer('t_gate_upgrade', true);
    disableUser('u_gate_upgrade');

    const [result] = await upgradeTenants(app.app, ['t_gate_upgrade'], IMAGE_1_1, {
      operator: 'test',
      readyTimeoutMs: 5_000,
      readyPollMs: 50,
    });

    assert.equal(result.outcome, 'skipped');
    assert.match(result.detail, /^invite gate refused: /);
    assert.equal(tenant('t_gate_upgrade').status, 'ready', 'the tenant row is untouched');
    assert.equal(tenant('t_gate_upgrade').image, IMAGE_1_0);
    assert.equal(await isRunning(containerId), true, 'the old container keeps running');
    assert.equal(gateAudits('t_gate_upgrade').length, 1);
  });

  test('a legitimate tenant still upgrades', async () => {
    seedUserAndTenant(db, {
      userId: 'u_gate_upgrade_ok',
      phone: '+8613900007024',
      tenantId: 't_gate_upgrade_ok',
      status: 'ready',
    });
    await createContainer('t_gate_upgrade_ok', true);

    const [result] = await upgradeTenants(app.app, ['t_gate_upgrade_ok'], IMAGE_1_1, {
      operator: 'test',
      readyTimeoutMs: 10_000,
      readyPollMs: 50,
    });

    assert.equal(result.outcome, 'upgraded');
    assert.equal(tenant('t_gate_upgrade_ok').image, IMAGE_1_1);
  });

  test('the gate fingerprint never leaks the invite code into audit rows', () => {
    const rows = db
      .prepare("SELECT detail_json FROM audit_log WHERE action = 'security.invite_gate.refused'")
      .all() as Array<{ detail_json: string }>;
    assert.ok(rows.length > 0);
    for (const row of rows) {
      assert.ok(!row.detail_json.includes('GATE-'), 'no raw invite code in audit details');
    }
    assert.ok(sha256Hex('GATE-ORPHAN').length >= 12);
  });
});
