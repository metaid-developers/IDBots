// /v1/me request binding — the digest the server recomputes.
//
// assist-base-service (controller/me_controller.go meRequestDigest) hashes
// "METHOD\nPATH\nRAWQUERY\nBODY" with sha256 and rebuilds
// "me:<action>:<tsSeconds>:<digest>" from the request it received, so the
// client digest has to match byte for byte. Two details decide whether a live
// request is accepted:
//
//   1. the public base URL carries a gateway prefix (/assist-open-api) that the
//      reverse proxy strips before the Go router sees the request, which only
//      registers /v1/... — the hashed path is /v1/me/..., never the prefixed one;
//   2. the server hashes Go's DECODED URL.Path, so a percent-encoded id is
//      hashed decoded, while the query stays raw.
//
// Run: pnpm run compile:electron && node --test tests/meRequestBinding.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { meRequestDigest } = require('../dist-electron/main/services/mePointsService.js');

const BASE = 'https://www.metaso.network/assist-open-api';

/** The server formula, written independently of the implementation. */
function serverDigest(method, path, rawQuery, body) {
  return crypto.createHash('sha256').update(`${method}\n${path}\n${rawQuery}\n${body}`).digest('hex');
}

test('digest matches the server formula for a GET with a query and no body', () => {
  const url = new URL(`${BASE}/v1/me/balance?limit=20`);
  assert.equal(
    meRequestDigest({ method: 'GET', url, baseUrl: BASE, body: '' }),
    serverDigest('GET', '/v1/me/balance', 'limit=20', ''),
  );
});

test('digest pins the field order and separators against a fixed vector', () => {
  const url = new URL(`${BASE}/v1/me/pay`);
  assert.equal(
    meRequestDigest({ method: 'POST', url, baseUrl: BASE, body: '{"payee":"1abc"}' }),
    '77a184d626f35712f3ba2b21decff4323ca3bbf70fafc678a9b08848f8a361d8',
  );
});

test('the gateway prefix is stripped: the server hashes /v1/me/..., not /assist-open-api/v1/me/...', () => {
  const url = new URL(`${BASE}/v1/me/freezes`);
  const digest = meRequestDigest({ method: 'GET', url, baseUrl: BASE, body: '' });
  assert.equal(digest, serverDigest('GET', '/v1/me/freezes', '', ''));
  assert.notEqual(digest, serverDigest('GET', '/assist-open-api/v1/me/freezes', '', ''));
});

test('a base URL without a path prefix leaves the path untouched', () => {
  const url = new URL('https://abs.example.test/v1/me/nft-escrow/orders?role=seller');
  assert.equal(
    meRequestDigest({ method: 'GET', url, baseUrl: 'https://abs.example.test', body: '' }),
    serverDigest('GET', '/v1/me/nft-escrow/orders', 'role=seller', ''),
  );
});

test('a percent-encoded id is hashed decoded, the way Go reads URL.Path', () => {
  const url = new URL(`${BASE}/v1/me/ft-escrow/orders/${encodeURIComponent('ord:1')}`);
  assert.equal(
    meRequestDigest({ method: 'GET', url, baseUrl: BASE, body: '' }),
    serverDigest('GET', '/v1/me/ft-escrow/orders/ord:1', '', ''),
  );
});

test('method, query and body each change the digest', () => {
  const url = new URL(`${BASE}/v1/me/pay`);
  const post = meRequestDigest({ method: 'POST', url, baseUrl: BASE, body: '{"a":1}' });
  assert.notEqual(post, meRequestDigest({ method: 'GET', url, baseUrl: BASE, body: '{"a":1}' }));
  assert.notEqual(post, meRequestDigest({ method: 'POST', url, baseUrl: BASE, body: '{"a":2}' }));
  const withQuery = new URL(`${BASE}/v1/me/pay?x=1`);
  assert.notEqual(
    meRequestDigest({ method: 'POST', url: withQuery, baseUrl: BASE, body: '{"a":1}' }),
    post,
  );
});
