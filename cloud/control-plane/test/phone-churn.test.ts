import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  PHONE_CHURN_MAX_DISTINCT_IPS,
  PHONE_CHURN_MAX_DISTINCT_NETWORKS,
  PHONE_CHURN_WINDOW_MS,
  checkPhoneNetworkChurn,
  ipNetworkKey,
} from '../src/rateLimit.js';
import { freshDb, insertSmsSend } from './helpers.js';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const IP = '203.0.113.10';

describe('ipNetworkKey', () => {
  test('buckets IPv4 by /24 and IPv6 by /48', () => {
    assert.equal(ipNetworkKey('203.0.113.7'), '203.0.113.0/24');
    assert.equal(ipNetworkKey('203.0.113.200'), '203.0.113.0/24');
    assert.equal(ipNetworkKey('203.0.114.7'), '203.0.114.0/24');
    assert.equal(ipNetworkKey('2001:db8:abcd:1::1'), '2001:0db8:abcd::/48');
    assert.equal(ipNetworkKey('2001:DB8:ABCD:2::9'), '2001:0db8:abcd::/48');
    assert.equal(ipNetworkKey('2001:db8:abce::1'), '2001:0db8:abce::/48');
    assert.equal(ipNetworkKey('::1'), '0000:0000:0000::/48');
    assert.equal(ipNetworkKey('2001:0db8:0000:0000:0000:0000:0000:0001'), '2001:0db8:0000::/48');
  });

  test('unparsable values stay their own bucket instead of merging with real ones', () => {
    assert.equal(ipNetworkKey('unknown'), 'unknown');
    assert.equal(ipNetworkKey('2001::1::2'), '2001::1::2');
  });
});

describe('per-phone network churn guard', () => {
  const WINDOW = PHONE_CHURN_WINDOW_MS;

  test('a single address is always allowed', () => {
    const db = freshDb();
    const check = checkPhoneNetworkChurn(db, { phone: '+8613900000040', ip: IP, now: NOW });
    assert.deepEqual(check, { allowed: true, reason: null, distinctIps: 1, distinctNetworks: 1 });
  });

  test('the address limit is inclusive: the 4th address passes, the 5th is refused', () => {
    const phone = '+8613900000041';
    // Seeded addresses stay inside one /24 so the network threshold (which is
    // tighter than the address threshold) never fires in this test. The check
    // is stateless: only rows in the database plus the current address count.
    const seed = (db: ReturnType<typeof freshDb>, rows: number): void => {
      for (let i = 1; i <= rows; i += 1) {
        insertSmsSend(db, { phone, ip: `203.0.113.${i}`, now: NOW - i * MINUTE });
      }
    };

    const db = freshDb();
    seed(db, PHONE_CHURN_MAX_DISTINCT_IPS - 1);
    const atLimit = checkPhoneNetworkChurn(db, { phone, ip: '198.51.100.1', now: NOW });
    assert.equal(atLimit.distinctIps, PHONE_CHURN_MAX_DISTINCT_IPS);
    assert.equal(atLimit.distinctNetworks, 2);
    assert.equal(atLimit.allowed, true);

    const db2 = freshDb();
    seed(db2, PHONE_CHURN_MAX_DISTINCT_IPS);
    const over = checkPhoneNetworkChurn(db2, { phone, ip: '198.51.100.1', now: NOW });
    assert.equal(over.allowed, false);
    assert.equal(over.reason, 'PHONE_IP_CHURN');
    assert.equal(over.distinctIps, PHONE_CHURN_MAX_DISTINCT_IPS + 1);
    assert.equal(over.distinctNetworks, 2, 'the address threshold fired, not the network one');
  });

  test('distinct networks trip even when the address count is still under the limit', () => {
    const db = freshDb();
    const phone = '+8613900000042';
    insertSmsSend(db, { phone, ip: '203.0.113.1', now: NOW - 3 * MINUTE });
    insertSmsSend(db, { phone, ip: '203.0.113.2', now: NOW - 2 * MINUTE });
    insertSmsSend(db, { phone, ip: '203.0.113.3', now: NOW - MINUTE });
    assert.equal(
      checkPhoneNetworkChurn(db, { phone, ip: '203.0.113.4', now: NOW }).allowed,
      true,
      'one /24 with four addresses is one network',
    );

    const db2 = freshDb();
    const phone2 = '+8613900000043';
    insertSmsSend(db2, { phone: phone2, ip: '203.0.113.1', now: NOW - 3 * MINUTE });
    insertSmsSend(db2, { phone: phone2, ip: '198.51.100.1', now: NOW - 2 * MINUTE });
    insertSmsSend(db2, { phone: phone2, ip: '192.0.2.1', now: NOW - MINUTE });
    const over = checkPhoneNetworkChurn(db2, { phone: phone2, ip: '203.0.114.1', now: NOW });
    assert.equal(over.distinctIps, PHONE_CHURN_MAX_DISTINCT_IPS);
    assert.equal(over.distinctNetworks, PHONE_CHURN_MAX_DISTINCT_NETWORKS + 1);
    assert.equal(over.allowed, false);
    assert.equal(over.reason, 'PHONE_NETWORK_CHURN');
  });

  test('rows older than the window and other phones do not count', () => {
    const db = freshDb();
    const phone = '+8613900000044';
    for (let i = 1; i <= 6; i += 1) {
      insertSmsSend(db, { phone, ip: `203.0.${100 + i}.7`, now: NOW - WINDOW - i * MINUTE });
      insertSmsSend(db, { phone: '+8613900000045', ip: `198.51.${100 + i}.7`, now: NOW - i * MINUTE });
    }
    const check = checkPhoneNetworkChurn(db, { phone, ip: IP, now: NOW });
    assert.equal(check.allowed, true);
    assert.equal(check.distinctIps, 1);
  });

  test('sensitive surfaces also count the addresses the user sessions used', () => {
    const db = freshDb();
    const phone = '+8613900000046';
    db.prepare(
      `INSERT INTO users (id, phone_e164, display_name, locale, status, invite_code, created_at)
       VALUES ('u_churn', ?, 'Churn', 'zh', 'active', NULL, ?)`,
    ).run(phone, NOW - HOUR);
    const insertSession = db.prepare(
      `INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at, user_agent, ip)
       VALUES (?, 'u_churn', ?, ?, ?, 'test', ?)`,
    );
    insertSession.run('h1', NOW - 5 * MINUTE, NOW - 4 * MINUTE, NOW + HOUR, '203.0.101.1');
    insertSession.run('h2', NOW - 4 * MINUTE, NOW - 3 * MINUTE, NOW + HOUR, '203.0.102.1');
    insertSession.run('h3', NOW - 3 * MINUTE, NOW - 2 * MINUTE, NOW + HOUR, '203.0.103.1');
    insertSession.run('h4', NOW - 2 * MINUTE, NOW - MINUTE, NOW + HOUR, '203.0.104.1');
    // Stale session: last seen before the window opens.
    insertSession.run('h5', NOW - WINDOW - 2 * MINUTE, NOW - WINDOW - MINUTE, NOW + HOUR, '203.0.105.1');

    const withoutUser = checkPhoneNetworkChurn(db, { phone, ip: IP, now: NOW });
    assert.equal(withoutUser.distinctIps, 1);
    const withUser = checkPhoneNetworkChurn(db, { phone, ip: IP, now: NOW, userId: 'u_churn' });
    assert.equal(withUser.distinctIps, 5);
    assert.equal(withUser.allowed, false);
    assert.equal(withUser.reason, 'PHONE_IP_CHURN');
  });

  test('thresholds and window are overridable', () => {
    const db = freshDb();
    const phone = '+8613900000047';
    insertSmsSend(db, { phone, ip: '203.0.101.1', now: NOW - MINUTE });
    insertSmsSend(db, { phone, ip: '203.0.102.1', now: NOW - MINUTE });
    assert.equal(
      checkPhoneNetworkChurn(db, { phone, ip: IP, now: NOW, maxDistinctIps: 2 }).reason,
      'PHONE_IP_CHURN',
    );
    assert.equal(
      checkPhoneNetworkChurn(db, { phone, ip: IP, now: NOW, windowMs: 30_000 }).allowed,
      true,
      'a shorter window forgets the seeded rows',
    );
  });
});
