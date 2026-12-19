import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mvc } = require('meta-contract');

const {
  EMPTY_BODY_SHA256,
  METAFS_STORAGE_KEY_MAX_AGE_MS,
  assertMetaFsStorageKeyFresh,
  buildMetaFsCanonicalString,
  createMetaFsRequestSigner,
  extractMetaFsPathWithQuery,
  postMetaFsJsonRequest,
  sha256Hex,
} = await import('../dist-electron/main/services/metaFsRequestSigning.js');
const {
  MAX_MULTIPART_PARTS,
  MAX_MULTIPART_PART_SIZE,
  uploadFileToMetaFsMultipart,
} = await import('../dist-electron/main/services/metaFsMultipartUpload.js');

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const WALLET_PATH = "m/44'/10001'/0'/0/0";
const BOT_ADDRESS = '15Lofqw6Kpa6P8WnTYXKvmPyw3UZvvQWrB';
const METAID = '1dde986762a582142fa908419eed375c76d683c0414ed67bb08cbea8c0fe2b4f';
const AUTH_HEADER_NAMES = [
  'X-MetaID-Address',
  'X-MetaID-PublicKey',
  'X-MetaID-Timestamp',
  'X-MetaID-Nonce',
  'X-MetaID-Signature',
];

function headerValue(headers, name) {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

function verifySignedRequest(call, options = {}) {
  const method = options.method || 'POST';
  const expectedAddress = options.address || BOT_ADDRESS;
  const expectedMetaId = options.metaId === undefined ? METAID : options.metaId;
  assert.equal(String(call.init?.method || '').toUpperCase(), method);
  const headers = call.init?.headers || {};
  for (const name of AUTH_HEADER_NAMES) {
    const value = headerValue(headers, name);
    assert.equal(typeof value, 'string', 'missing ' + name);
    assert.ok(value.length > 0, name + ' must not be empty');
  }
  const address = headerValue(headers, 'X-MetaID-Address');
  const publicKey = headerValue(headers, 'X-MetaID-PublicKey');
  const timestamp = Number(headerValue(headers, 'X-MetaID-Timestamp'));
  const nonce = headerValue(headers, 'X-MetaID-Nonce');
  const signatureHex = headerValue(headers, 'X-MetaID-Signature');

  assert.equal(address, expectedAddress);
  assert.ok(publicKey.length === 66 || publicKey.length === 130, 'public key must be 33-byte compressed or 65-byte uncompressed hex');
  const publicKeyObj = new mvc.PublicKey(publicKey);
  assert.equal(publicKeyObj.toAddress('livenet').toString(), expectedAddress, 'pubkey-derived address must equal X-MetaID-Address');

  assert.ok(Number.isInteger(timestamp), 'timestamp must be an integer unix second');
  assert.ok(Math.abs(Math.floor(Date.now() / 1000) - timestamp) <= 300, 'timestamp must be within +/-300s');
  assert.match(nonce, /^[\x21-\x7e]{8,128}$/);
  assert.match(signatureHex, /^[0-9a-f]+$/);

  const rawBody = typeof call.init?.body === 'string'
    ? call.init.body
    : Buffer.isBuffer(call.init?.body)
      ? call.init.body.toString('utf8')
      : '';
  const bodyBuffer = Buffer.from(rawBody, 'utf8');
  const canonical = buildMetaFsCanonicalString({
    method,
    pathWithQuery: extractMetaFsPathWithQuery(call.url),
    timestamp,
    nonce,
    bodyHashHex: sha256Hex(bodyBuffer),
  });
  const digest = crypto.createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest();
  const signatureObj = mvc.crypto.Signature.fromDER(Buffer.from(signatureHex, 'hex'));
  assert.equal(signatureObj.hasLowS(), true, 'signature must be low-S');
  assert.equal(
    mvc.crypto.ECDSA.verify(digest, signatureObj, publicKeyObj),
    true,
    'signature must verify over SHA256(canonical)',
  );

  let parsedBody = null;
  if (rawBody) {
    try { parsedBody = JSON.parse(rawBody); } catch { parsedBody = null; }
  }
  if (parsedBody && typeof parsedBody === 'object') {
    if (parsedBody.address !== undefined) {
      assert.equal(parsedBody.address, expectedAddress, 'body address must equal X-MetaID-Address');
    }
    if (parsedBody.metaId !== undefined && expectedMetaId !== undefined) {
      assert.equal(String(parsedBody.metaId).toLowerCase(), expectedMetaId.toLowerCase(), 'body metaId must equal hex(SHA256(address))');
    }
  }
  return { address, publicKey, timestamp, nonce, signatureHex, parsedBody };
}

function jsonResponse(data) {
  return new Response(JSON.stringify({ code: 0, message: 'ok', data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('MetaFS request signer builds the canonical string and low-S DER signature', async () => {
  const signer = await createMetaFsRequestSigner({
    mnemonic: MNEMONIC,
    walletPath: WALLET_PATH,
    address: BOT_ADDRESS,
  });
  assert.equal(signer.address, BOT_ADDRESS);
  assert.equal(signer.publicKey.length, 66);

  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = 'nonce-12345678';
  const url = 'https://file.metaid.io/metafile-uploader/api/v1/files/multipart/initiate?x=1';
  // The public gateway strips /metafile-uploader before forwarding; the uploader
  // verifies the API-relative URI it actually receives.
  assert.equal(
    extractMetaFsPathWithQuery(url),
    '/api/v1/files/multipart/initiate?x=1',
  );
  assert.equal(
    extractMetaFsPathWithQuery('https://files.test/api/v1/files/multipart/initiate?x=1'),
    '/api/v1/files/multipart/initiate?x=1',
  );
  const body = JSON.stringify({ address: BOT_ADDRESS, metaId: METAID });
  const headers = signer.signRequest({ method: 'post', url, body, timestamp, nonce });
  assert.equal(headers['X-MetaID-Address'], BOT_ADDRESS);
  assert.equal(headers['X-MetaID-Timestamp'], String(timestamp));
  assert.equal(headers['X-MetaID-Nonce'], nonce);
  verifySignedRequest({ url, init: { method: 'POST', headers, body } });

  const canonical = buildMetaFsCanonicalString({
    method: 'POST',
    pathWithQuery: '/api/v1/files/multipart/initiate?x=1',
    timestamp,
    nonce,
    bodyHashHex: sha256Hex(body),
  });
  assert.equal(canonical.split('\n').length, 5);
  assert.equal(sha256Hex(Buffer.alloc(0)), EMPTY_BODY_SHA256);

  const emptyBodyHeaders = signer.signRequest({
    method: 'GET',
    url: 'https://file.metaid.io/metafile-uploader/api/v1/files/task/task-1',
    body: null,
  });
  verifySignedRequest({
    url: 'https://file.metaid.io/metafile-uploader/api/v1/files/task/task-1',
    init: { method: 'GET', headers: emptyBodyHeaders, body: '' },
  }, { method: 'GET', metaId: undefined });

  assert.throws(
    () => signer.signRequest({ method: 'POST', url, body, nonce: 'short' }),
    /nonce/,
  );
});

test('MetaFS signer rejects address mismatches and honors the 236 coin-type path', async () => {
  await assert.rejects(
    createMetaFsRequestSigner({
      mnemonic: MNEMONIC,
      walletPath: WALLET_PATH,
      address: '1K9eUW4vED3qfWmr4Fcre64sU7D38QM1tX',
    }),
    /address mismatch/,
  );

  const legacyAddress = '1K6LZdwpKT5XkEZo2T2kW197aMXYbYMc4f';
  const signer236 = await createMetaFsRequestSigner({
    mnemonic: MNEMONIC,
    walletPath: "m/44'/236'/0'/0/0",
    address: legacyAddress,
  });
  assert.equal(signer236.address, legacyAddress);
  const url = 'https://files.test/api/v1/files/multipart/initiate';
  const body = JSON.stringify({ address: legacyAddress, metaId: sha256Hex(legacyAddress) });
  const headers = signer236.signRequest({ method: 'POST', url, body });
  verifySignedRequest(
    { url, init: { method: 'POST', headers, body } },
    { address: legacyAddress, metaId: sha256Hex(legacyAddress) },
  );
});

test('uploadFileToMetaFsMultipart signs every request with a fresh nonce and strips the gateway prefix', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const rawUrl = String(url);
    calls.push({ url: rawUrl, init });
    if (rawUrl.endsWith('/api/v1/config')) {
      return jsonResponse({
        maxFileSize: 50 * 1024 * 1024,
        chains: { mvc: { feeRate: 5, chunkSize: 2 * 1024 * 1024 } },
      });
    }
    const payload = JSON.parse(String(init.body || '{}'));
    if (rawUrl.includes('/api/v1/files/multipart/initiate')) {
      return jsonResponse({ uploadId: 'up-1', key: 'storage/key-1' });
    }
    if (rawUrl.includes('/api/v1/files/multipart/upload-part')) {
      return jsonResponse({ partNumber: payload.partNumber, etag: 'etag-' + payload.partNumber });
    }
    if (rawUrl.includes('/api/v1/files/multipart/complete')) {
      return jsonResponse({ key: 'storage/key-1' });
    }
    throw new Error('Unexpected URL: ' + rawUrl);
  };

  const data = Buffer.alloc(1024 * 1024 + 512, 0x42);
  const result = await uploadFileToMetaFsMultipart({
    data,
    fileName: 'sample.bin',
    size: data.length,
    metaId: METAID,
    address: BOT_ADDRESS,
    uploaderBaseUrl: 'https://file.metaid.io/metafile-uploader',
    fetchImpl,
    mnemonic: MNEMONIC,
    walletPath: WALLET_PATH,
  });
  assert.equal(result.storageKey, 'storage/key-1');
  assert.ok(Number.isFinite(result.completedAt));
  assert.equal(calls.length, 5, 'config + initiate + 2 parts + complete');

  const configCall = calls.find((call) => call.url.endsWith('/api/v1/config'));
  assert.equal(String(configCall.init.method || 'GET').toUpperCase(), 'GET');
  assert.equal(headerValue(configCall.init.headers, 'X-MetaID-Signature'), undefined);

  const signedCalls = calls.filter((call) => String(call.init.method || '').toUpperCase() === 'POST');
  assert.equal(signedCalls.length, 4);
  const nonces = new Set();
  for (const call of signedCalls) {
    const verified = verifySignedRequest(call);
    assert.equal(nonces.has(verified.nonce), false, 'nonce must be unique per request');
    nonces.add(verified.nonce);
    assert.equal(headerValue(call.init.headers, 'Content-Type'), 'application/json');
    assert.match(extractMetaFsPathWithQuery(call.url), /^\/api\/v1\/files\/multipart\//);
    assert.equal(extractMetaFsPathWithQuery(call.url).startsWith('/metafile-uploader/'), false);
  }

  const initiateCall = signedCalls.find((call) => call.url.endsWith('/multipart/initiate'));
  const initiateBody = JSON.parse(String(initiateCall.init.body));
  assert.equal(initiateBody.address, BOT_ADDRESS);
  assert.equal(initiateBody.metaId, METAID);
  assert.equal(initiateBody.fileSize, data.length);

  const partCalls = signedCalls.filter((call) => call.url.endsWith('/multipart/upload-part'));
  assert.deepEqual(
    partCalls.map((call) => JSON.parse(String(call.init.body)).partNumber),
    [1, 2],
  );
  assert.deepEqual(
    partCalls.map((call) => Buffer.from(JSON.parse(String(call.init.body)).content, 'base64').length),
    [1024 * 1024, 512],
  );
  const completeCall = signedCalls.find((call) => call.url.endsWith('/multipart/complete'));
  const completeBody = JSON.parse(String(completeCall.init.body));
  assert.equal(completeBody.parts.length, 2);
  assert.deepEqual(completeBody.parts.map((part) => part.etag), ['etag-1', 'etag-2']);
});

test('uploadFileToMetaFsMultipart handles the 50 MiB maxFileSize flow within MetaFS part limits', async () => {
  const totalSize = 50 * 1024 * 1024;
  const data = Buffer.alloc(totalSize, 0x5a);
  const seen = {
    signedRequests: 0,
    nonces: new Set(),
    partNumbers: [],
    partSizes: [],
    completeParts: 0,
    initiateFileSize: 0,
  };
  const fetchImpl = async (url, init = {}) => {
    const rawUrl = String(url);
    if (rawUrl.endsWith('/api/v1/config')) {
      return jsonResponse({
        maxFileSize: totalSize,
        chains: { mvc: { feeRate: 5, chunkSize: 1024 * 1024 } },
      });
    }
    const verified = verifySignedRequest({ url: rawUrl, init });
    assert.equal(seen.nonces.has(verified.nonce), false);
    seen.nonces.add(verified.nonce);
    seen.signedRequests += 1;
    const payload = verified.parsedBody;
    if (rawUrl.includes('/api/v1/files/multipart/initiate')) {
      seen.initiateFileSize = payload.fileSize;
      return jsonResponse({ uploadId: 'up-50', key: 'storage/50mb' });
    }
    if (rawUrl.includes('/api/v1/files/multipart/upload-part')) {
      const partLength = Buffer.from(payload.content, 'base64').length;
      assert.ok(partLength > 0 && partLength <= MAX_MULTIPART_PART_SIZE);
      assert.ok(payload.partNumber >= 1 && payload.partNumber <= MAX_MULTIPART_PARTS);
      seen.partNumbers.push(payload.partNumber);
      seen.partSizes.push(partLength);
      return jsonResponse({ partNumber: payload.partNumber, etag: 'etag-' + payload.partNumber });
    }
    if (rawUrl.includes('/api/v1/files/multipart/complete')) {
      seen.completeParts = payload.parts.length;
      return jsonResponse({ key: 'storage/50mb' });
    }
    throw new Error('Unexpected URL: ' + rawUrl);
  };

  const result = await uploadFileToMetaFsMultipart({
    data,
    fileName: 'max-50mb.bin',
    size: totalSize,
    metaId: METAID,
    address: BOT_ADDRESS,
    maxSizeBytes: totalSize,
    uploaderBaseUrl: 'https://file.metaid.io/metafile-uploader',
    fetchImpl,
    mnemonic: MNEMONIC,
    walletPath: WALLET_PATH,
  });
  assert.equal(result.storageKey, 'storage/50mb');
  assert.equal(seen.initiateFileSize, totalSize);
  assert.equal(seen.signedRequests, 52);
  assert.equal(seen.nonces.size, 52);
  assert.equal(seen.partNumbers.length, 50);
  assert.deepEqual(seen.partNumbers, Array.from({ length: 50 }, (_, index) => index + 1));
  assert.equal(seen.partSizes.reduce((sum, value) => sum + value, 0), totalSize);
  assert.equal(seen.completeParts, 50);
  assert.equal(MAX_MULTIPART_PARTS, 1000);
  assert.equal(MAX_MULTIPART_PART_SIZE, 10 * 1024 * 1024);

  let oversizedRejected = false;
  await assert.rejects(
    uploadFileToMetaFsMultipart({
      data: Buffer.alloc(16),
      fileName: 'too-big.bin',
      size: totalSize + 1,
      metaId: METAID,
      address: BOT_ADDRESS,
      maxSizeBytes: totalSize,
      uploaderBaseUrl: 'https://file.metaid.io/metafile-uploader',
      fetchImpl: async (url) => {
        if (String(url).endsWith('/api/v1/config')) {
          return jsonResponse({ maxFileSize: totalSize, chains: { mvc: { feeRate: 5 } } });
        }
        oversizedRejected = true;
        throw new Error('no upload request expected');
      },
      mnemonic: MNEMONIC,
      walletPath: WALLET_PATH,
    }),
    /effective chunked-upload limit/,
  );
  assert.equal(oversizedRejected, false);
});

test('MetaFS server enforce-mode simulation verifies signatures over real HTTP requests', async () => {
  const verifiedRequests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);
    const rawRequestPath = req.url || '/';
    // Simulate the public nginx gateway stripping /metafile-uploader before
    // forwarding to the uploader: signature verification sees /api/v1/...
    const urlPath = rawRequestPath.startsWith('/metafile-uploader/')
      ? rawRequestPath.slice('/metafile-uploader'.length)
      : rawRequestPath;
    if (req.method === 'GET' && urlPath === '/api/v1/config') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        code: 0,
        data: { maxFileSize: 50 * 1024 * 1024, chains: { mvc: { feeRate: 5, chunkSize: 1024 * 1024 } } },
      }));
      return;
    }

    const address = req.headers['x-metaid-address'];
    const publicKey = req.headers['x-metaid-publickey'];
    const timestamp = Number(req.headers['x-metaid-timestamp']);
    const nonce = String(req.headers['x-metaid-nonce'] || '');
    const signatureHex = String(req.headers['x-metaid-signature'] || '');
    try {
      assert.equal(typeof address, 'string');
      assert.equal(typeof publicKey, 'string');
      assert.ok(Number.isInteger(timestamp));
      assert.ok(Math.abs(Math.floor(Date.now() / 1000) - timestamp) <= 300);
      assert.match(nonce, /^[\x21-\x7e]{8,128}$/);
      assert.match(rawRequestPath, /^\/metafile-uploader\/api\/v1\/files\//);
      assert.match(urlPath, /^\/api\/v1\/files\//);
      const publicKeyObj = new mvc.PublicKey(publicKey);
      assert.equal(publicKeyObj.toAddress('livenet').toString(), address);
      const canonical = buildMetaFsCanonicalString({
        method: req.method,
        pathWithQuery: urlPath,
        timestamp,
        nonce,
        bodyHashHex: sha256Hex(rawBody),
      });
      const digest = crypto.createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest();
      const sig = mvc.crypto.Signature.fromDER(Buffer.from(signatureHex, 'hex'));
      assert.equal(sig.hasLowS(), true);
      assert.equal(mvc.crypto.ECDSA.verify(digest, sig, publicKeyObj), true);
      const payload = JSON.parse(rawBody.toString('utf8'));
      if (payload.address !== undefined) assert.equal(payload.address, address);
      if (payload.metaId !== undefined) {
        assert.equal(String(payload.metaId).toLowerCase(), crypto.createHash('sha256').update(address).digest('hex'));
      }
      verifiedRequests.push({ path: urlPath, rawPath: rawRequestPath, nonce });
      let data = { key: 'storage/wire-key' };
      if (urlPath.endsWith('/multipart/initiate')) data = { uploadId: 'up-wire', key: 'storage/wire-key' };
      else if (urlPath.endsWith('/multipart/upload-part')) data = { partNumber: payload.partNumber, etag: 'etag-' + payload.partNumber };
      else if (urlPath.endsWith('/multipart/complete')) data = { key: 'storage/wire-key' };
      else if (urlPath.endsWith('/estimate-chunked-upload')) data = { chunkPreTxFee: 1000, indexPreTxFee: 1000 };
      else if (urlPath.endsWith('/chunked-upload')) data = { status: 'success', indexTxId: 'a'.repeat(64) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 0, message: 'ok', data }));
    } catch (error) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 401, message: String(error && error.message || error) }));
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = 'http://127.0.0.1:' + port + '/metafile-uploader';
  try {
    const data = Buffer.alloc(1024 * 1024 + 17, 0x7c);
    const result = await uploadFileToMetaFsMultipart({
      data,
      fileName: 'wire.bin',
      size: data.length,
      metaId: METAID,
      address: BOT_ADDRESS,
      uploaderBaseUrl: baseUrl,
      mnemonic: MNEMONIC,
      walletPath: WALLET_PATH,
    });
    assert.equal(result.storageKey, 'storage/wire-key');

    const signer = await createMetaFsRequestSigner({
      mnemonic: MNEMONIC,
      walletPath: WALLET_PATH,
      address: BOT_ADDRESS,
    });
    const estimate = await postMetaFsJsonRequest({
      signer,
      url: baseUrl + '/api/v1/files/estimate-chunked-upload',
      payload: { fileName: 'wire.bin', path: '/file/wire.bin', contentType: 'application/octet-stream', feeRate: 1, storageKey: result.storageKey },
      fetchImpl: fetch,
    });
    assert.equal(estimate.chunkPreTxFee, 1000);
    const chunked = await postMetaFsJsonRequest({
      signer,
      url: baseUrl + '/api/v1/files/chunked-upload',
      payload: {
        metaId: METAID,
        address: BOT_ADDRESS,
        fileName: 'wire.bin',
        path: '/file/wire.bin',
        operation: 'create',
        contentType: 'application/octet-stream',
        chunkPreTxHex: '00',
        indexPreTxHex: '00',
        mergeTxHex: '00',
        feeRate: 1,
        isBroadcast: true,
        storageKey: result.storageKey,
      },
      fetchImpl: fetch,
    });
    assert.equal(chunked.status, 'success');
    assert.equal(verifiedRequests.length, 6, 'initiate + 2 parts + complete + estimate + chunked-upload');
    assert.equal(new Set(verifiedRequests.map((item) => item.nonce)).size, 6);
    assert.ok(verifiedRequests.every((item) => item.rawPath.startsWith('/metafile-uploader/api/v1/files/')));
    assert.ok(verifiedRequests.every((item) => item.path.startsWith('/api/v1/files/')));
    assert.ok(verifiedRequests.some((item) => item.path.endsWith('/api/v1/files/estimate-chunked-upload')));
    assert.ok(verifiedRequests.some((item) => item.path.endsWith('/api/v1/files/chunked-upload')));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('storageKey freshness guard enforces the MetaFS one-hour completion window', () => {
  const now = Date.now();
  assert.doesNotThrow(() => assertMetaFsStorageKeyFresh(undefined, now));
  assert.doesNotThrow(() => assertMetaFsStorageKeyFresh(now - (METAFS_STORAGE_KEY_MAX_AGE_MS - 1000), now));
  assert.throws(
    () => assertMetaFsStorageKeyFresh(now - (METAFS_STORAGE_KEY_MAX_AGE_MS + 1000), now),
    /storageKey expired/,
  );
});
