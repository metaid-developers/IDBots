import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type http from 'node:http';
import {
  DEFAULT_TRUSTED_PROXY_HOPS,
  MAX_TRUSTED_PROXY_HOPS,
  normalizeIpEntry,
  parseTrustedProxyHops,
  resolveClientIp,
} from '../src/clientIp.js';

/** Minimal IncomingMessage stand-in: only headers + socket.remoteAddress. */
function req(
  headers: Record<string, string | string[]> = {},
  remoteAddress = '172.18.0.5',
): http.IncomingMessage {
  return { headers, socket: { remoteAddress } } as unknown as http.IncomingMessage;
}

describe('parseTrustedProxyHops', () => {
  test('unset means exactly one trusted proxy (the Caddy edge)', () => {
    assert.equal(parseTrustedProxyHops(undefined), DEFAULT_TRUSTED_PROXY_HOPS);
    assert.equal(parseTrustedProxyHops(''), 1);
    assert.equal(parseTrustedProxyHops('  '), 1);
  });

  test('accepts 0..MAX and refuses anything else', () => {
    assert.equal(parseTrustedProxyHops('0'), 0);
    assert.equal(parseTrustedProxyHops('2'), 2);
    assert.equal(parseTrustedProxyHops(String(MAX_TRUSTED_PROXY_HOPS)), MAX_TRUSTED_PROXY_HOPS);
    for (const bad of ['-1', '9', '1.5', 'two', 'yes']) {
      assert.throws(() => parseTrustedProxyHops(bad), /CP_TRUSTED_PROXY_HOPS must be an integer/);
    }
  });
});

describe('normalizeIpEntry', () => {
  test('keeps plain addresses and strips ports / brackets / v4-mapped prefixes', () => {
    assert.equal(normalizeIpEntry('203.0.113.7'), '203.0.113.7');
    assert.equal(normalizeIpEntry(' 203.0.113.7 '), '203.0.113.7');
    assert.equal(normalizeIpEntry('203.0.113.7:54321'), '203.0.113.7');
    assert.equal(normalizeIpEntry('[2001:DB8::1]:443'), '2001:db8::1');
    assert.equal(normalizeIpEntry('::ffff:203.0.113.7'), '203.0.113.7');
  });

  test('rejects anything that is not an address', () => {
    for (const bad of ['', '   ', 'unknown', '999.1.1.1', '01.2.3.4', '1.2.3', '203.0.113.7, 1.2.3.4', 'x'.repeat(80)]) {
      assert.equal(normalizeIpEntry(bad), null, bad);
    }
  });
});

describe('resolveClientIp', () => {
  test('no X-Forwarded-For falls back to the socket peer', () => {
    assert.equal(resolveClientIp(req()), '172.18.0.5');
    assert.equal(resolveClientIp(req({}, '::ffff:203.0.113.9')), '203.0.113.9');
    assert.equal(resolveClientIp(req({}, '::1')), '127.0.0.1');
    assert.equal(resolveClientIp(req({ 'x-forwarded-for': '   ' })), '172.18.0.5');
  });

  test('one trusted proxy: the edge-appended (last) entry wins, the forged head is ignored', () => {
    assert.equal(resolveClientIp(req({ 'x-forwarded-for': '203.0.113.7' })), '203.0.113.7');
    assert.equal(resolveClientIp(req({ 'x-forwarded-for': '1.2.3.4, 203.0.113.7' })), '203.0.113.7');
    assert.equal(
      resolveClientIp(req({ 'x-forwarded-for': '1.2.3.4, 5.6.7.8, 203.0.113.7' })),
      '203.0.113.7',
    );
    // Repeated header lines arrive as an array and are joined in order.
    assert.equal(
      resolveClientIp(req({ 'x-forwarded-for': ['1.2.3.4', '203.0.113.7'] })),
      '203.0.113.7',
    );
  });

  test('garbage entries are dropped, never trusted', () => {
    assert.equal(
      resolveClientIp(req({ 'x-forwarded-for': 'not-an-ip, 203.0.113.7' })),
      '203.0.113.7',
    );
    assert.equal(resolveClientIp(req({ 'x-forwarded-for': 'not-an-ip, 999.1.1.1' })), '172.18.0.5');
  });

  test('hop count 0 ignores the header entirely (direct exposure)', () => {
    assert.equal(resolveClientIp(req({ 'x-forwarded-for': '203.0.113.7' }), 0), '172.18.0.5');
  });

  test('two trusted hops (CDN in front of the edge) take the second entry from the right', () => {
    assert.equal(
      resolveClientIp(req({ 'x-forwarded-for': '203.0.113.7, 198.51.100.2' }), 2),
      '203.0.113.7',
    );
    // Fewer entries than configured hops: the leftmost available entry is used.
    assert.equal(resolveClientIp(req({ 'x-forwarded-for': '203.0.113.7' }), 2), '203.0.113.7');
  });
});
