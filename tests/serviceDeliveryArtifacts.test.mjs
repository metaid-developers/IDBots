import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildMetafileDeliverySummary,
  isRetryableDeliveryUploadError,
  resolveServiceDeliveryArtifact,
  resolveServiceDeliveryArtifactForOrder,
  uploadVerifiedDeliveryArtifact,
  verifyDeliveryArtifactUpload,
} from '../src/main/services/serviceDeliveryArtifacts.js';

const pendingDirs = [];
afterEach(() => {
  for (const dir of pendingDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort Windows cleanup */ }
  }
});

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-delivery-artifacts-'));
  pendingDirs.push(dir);
  return dir;
}

function writeFile(filePath, content = 'x') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

test('resolveServiceDeliveryArtifact finds an image file explicitly mentioned in the service reply', () => {
  const cwd = makeTempDir();
  const imagePath = path.join(cwd, 'rocket_launch.png');
  writeFile(imagePath, 'png');

  const result = resolveServiceDeliveryArtifact({
    outputType: 'image',
    cwd,
    orderStartedAt: Date.now() - 1000,
    messages: [
      {
        type: 'assistant',
        content: '火箭发射图片已生成，保存在 rocket_launch.png。',
      },
    ],
  });

  assert.equal(result.status, 'found');
  assert.equal(result.artifact.filePath, imagePath);
  assert.equal(result.artifact.contentType, 'image/png');
  assert.equal(result.artifact.deliveryKind, 'image');
});

test('resolveServiceDeliveryArtifact falls back to a newly generated image in cwd for image services', () => {
  const cwd = makeTempDir();
  const orderStartedAt = Date.now() - 1000;
  const imagePath = path.join(cwd, 'new-render.webp');
  writeFile(imagePath, 'webp');

  const result = resolveServiceDeliveryArtifact({
    outputType: 'image',
    cwd,
    orderStartedAt,
    messages: [
      {
        type: 'assistant',
        content: '图片已生成。',
      },
    ],
  });

  assert.equal(result.status, 'found');
  assert.equal(result.artifact.filePath, imagePath);
  assert.equal(result.artifact.contentType, 'image/webp');
});

test('resolveServiceDeliveryArtifact requires an explicit file mention for other services', () => {
  const cwd = makeTempDir();
  writeFile(path.join(cwd, 'archive.zip'), 'zip');

  const implicit = resolveServiceDeliveryArtifact({
    outputType: 'other',
    cwd,
    orderStartedAt: Date.now() - 1000,
    messages: [{ type: 'assistant', content: '打包完成。' }],
  });

  assert.equal(implicit.status, 'missing');

  const explicit = resolveServiceDeliveryArtifact({
    outputType: 'other',
    cwd,
    orderStartedAt: Date.now() - 1000,
    messages: [{ type: 'tool_result', content: 'Generated file: archive.zip' }],
  });

  assert.equal(explicit.status, 'found');
  assert.equal(explicit.artifact.filePath, path.join(cwd, 'archive.zip'));
  assert.equal(explicit.artifact.deliveryKind, 'other');
});

test('resolveServiceDeliveryArtifact scopes explicit file references to the current order', () => {
  const cwd = makeTempDir();
  const oldImagePath = path.join(cwd, 'rocket_launch.png');
  const currentImagePath = path.join(cwd, 'blackhole_spaceship.png');
  writeFile(oldImagePath, 'old image');
  writeFile(currentImagePath, 'current image');

  const result = resolveServiceDeliveryArtifact({
    outputType: 'image',
    cwd,
    orderStartedAt: Date.now() - 1000,
    orderTxid: 'b'.repeat(64),
    paymentTxid: 'c'.repeat(64),
    messages: [
      {
        type: 'assistant',
        content: '旧订单图片：rocket_launch.png',
        metadata: {
          orderTxid: 'a'.repeat(64),
          paymentTxid: 'old-payment',
        },
      },
      {
        type: 'assistant',
        content: '当前订单图片：blackhole_spaceship.png',
        metadata: {
          orderTxid: 'b'.repeat(64),
          paymentTxid: 'c'.repeat(64),
        },
      },
    ],
  });

  assert.equal(result.status, 'found');
  assert.equal(result.artifact.filePath, currentImagePath);
});

test('resolveServiceDeliveryArtifact ignores prior delivery summaries when resending an order artifact', () => {
  const cwd = makeTempDir();
  const wrongImagePath = path.join(cwd, 'rocket_launch.png');
  const currentImagePath = path.join(cwd, 'blackhole_spaceship.png');
  writeFile(wrongImagePath, 'wrong image');
  writeFile(currentImagePath, 'current image');

  const orderTxid = 'd'.repeat(64);
  const paymentTxid = 'e'.repeat(64);
  const result = resolveServiceDeliveryArtifact({
    outputType: 'image',
    cwd,
    orderStartedAt: Date.now() - 1000,
    orderTxid,
    paymentTxid,
    messages: [
      {
        type: 'assistant',
        content: `图片生成成功。文件路径: ${currentImagePath}`,
        metadata: {
          orderTxid,
          paymentTxid,
          orderExecutionTrace: true,
        },
        created_at: 100,
      },
      {
        type: 'assistant',
        content: `数字成果已生成并上传链上交付。\n文件名: rocket_launch.png\n格式: image/png`,
        metadata: {
          orderTxid,
          paymentTxid,
          orderDeliveryMessage: true,
        },
        created_at: 200,
      },
    ],
  });

  assert.equal(result.status, 'found');
  assert.equal(result.artifact.filePath, currentImagePath);
});

test('resolveServiceDeliveryArtifactForOrder applies order scope for resend lookups', () => {
  const cwd = makeTempDir();
  const wrongImagePath = path.join(cwd, 'rocket_launch.png');
  const currentImagePath = path.join(cwd, 'blackhole_spaceship.png');
  writeFile(wrongImagePath, 'wrong image');
  writeFile(currentImagePath, 'current image');

  const orderTxid = 'f'.repeat(64);
  const paymentTxid = '1'.repeat(64);
  const result = resolveServiceDeliveryArtifactForOrder({
    outputType: 'image',
    cwd,
    order: {
      createdAt: Date.now() - 1000,
      updatedAt: Date.now(),
      orderMessageTxid: orderTxid,
      paymentTxid,
    },
    messages: [
      {
        type: 'assistant',
        content: '旧订单图片：rocket_launch.png',
        metadata: {
          orderTxid: 'a'.repeat(64),
          paymentTxid: 'old-payment',
        },
      },
      {
        type: 'assistant',
        content: '当前订单图片：blackhole_spaceship.png',
        metadata: {
          orderTxid,
          paymentTxid,
        },
      },
    ],
  });

  assert.equal(result.status, 'found');
  assert.equal(result.artifact.filePath, currentImagePath);
});

test('resolveServiceDeliveryArtifactForOrder scans generated files after stale order updatedAt', () => {
  const cwd = makeTempDir();
  const now = Date.now();
  const imagePath = path.join(cwd, 'late-render.png');
  writeFile(imagePath, 'png');

  const result = resolveServiceDeliveryArtifactForOrder({
    outputType: 'image',
    cwd,
    now: now + 1000,
    order: {
      createdAt: now - 60_000,
      updatedAt: now - 50_000,
      orderMessageTxid: '2'.repeat(64),
      paymentTxid: '3'.repeat(64),
    },
    messages: [
      {
        type: 'assistant',
        content: '图片生成成功。',
      },
    ],
  });

  assert.equal(result.status, 'found');
  assert.equal(result.artifact.filePath, imagePath);
  assert.equal(result.artifact.source, 'generated');
});

test('resolveServiceDeliveryArtifact falls back to order time window when scoped messages are only status notices', () => {
  const cwd = makeTempDir();
  const archivePath = path.join(cwd, 'delivery.zip');
  writeFile(archivePath, 'zip');

  const orderTxid = '4'.repeat(64);
  const paymentTxid = '5'.repeat(64);
  const result = resolveServiceDeliveryArtifact({
    outputType: 'other',
    cwd,
    orderStartedAt: 1000,
    orderCompletedAt: 3000,
    orderTxid,
    paymentTxid,
    messages: [
      {
        type: 'assistant',
        content: `[ORDER_STATUS:${orderTxid}] 数字成果已生成，正在上传。`,
        metadata: {
          orderTxid,
          paymentTxid,
          orderProtocolTag: 'ORDER_STATUS',
          orderDeliveryUploadNotice: true,
        },
        created_at: 1200,
      },
      {
        type: 'tool_result',
        content: 'Generated file: delivery.zip',
        created_at: 1500,
      },
    ],
  });

  assert.equal(result.status, 'found');
  assert.equal(result.artifact.filePath, archivePath);
});

test('resolveServiceDeliveryArtifact falls back to time window when scoped messages have no artifact path', () => {
  const cwd = makeTempDir();
  const archivePath = path.join(cwd, 'handoff.zip');
  writeFile(archivePath, 'zip');

  const orderTxid = '6'.repeat(64);
  const paymentTxid = '7'.repeat(64);
  const result = resolveServiceDeliveryArtifact({
    outputType: 'other',
    cwd,
    orderStartedAt: 1000,
    orderCompletedAt: 3000,
    orderTxid,
    paymentTxid,
    messages: [
      {
        type: 'assistant',
        content: '当前订单正在整理文件。',
        metadata: {
          orderTxid,
          paymentTxid,
          orderExecutionTrace: true,
        },
        created_at: 1200,
      },
      {
        type: 'tool_result',
        content: 'Generated file: handoff.zip',
        created_at: 1500,
      },
    ],
  });

  assert.equal(result.status, 'found');
  assert.equal(result.artifact.filePath, archivePath);
});

test('resolveServiceDeliveryArtifact accepts video files below 50 MiB and rejects files at the ceiling', () => {
  const cwd = makeTempDir();
  const acceptedPath = path.join(cwd, 'accepted.mp4');
  fs.closeSync(fs.openSync(acceptedPath, 'w'));
  fs.truncateSync(acceptedPath, 50 * 1024 * 1024 - 1);

  const accepted = resolveServiceDeliveryArtifact({
    outputType: 'video',
    cwd,
    orderStartedAt: Date.now() - 1000,
    messages: [{ type: 'assistant', content: '视频文件：accepted.mp4' }],
  });

  assert.equal(accepted.status, 'found');
  assert.equal(accepted.artifact.filePath, acceptedPath);

  const rejectedPath = path.join(cwd, 'huge.mp4');
  fs.closeSync(fs.openSync(rejectedPath, 'w'));
  fs.truncateSync(rejectedPath, 50 * 1024 * 1024);

  const result = resolveServiceDeliveryArtifact({
    outputType: 'video',
    cwd,
    orderStartedAt: Date.now() - 1000,
    messages: [{ type: 'assistant', content: '视频文件：huge.mp4' }],
  });

  assert.equal(result.status, 'invalid');
  assert.equal(result.reason, 'file_too_large');
});

test('resolveServiceDeliveryArtifact finds audio output artifacts', () => {
  const cwd = makeTempDir();
  const orderStartedAt = Date.now() - 1000;
  const audioPath = path.join(cwd, 'narration.mp3');
  writeFile(audioPath, 'mp3');

  const result = resolveServiceDeliveryArtifact({
    outputType: 'audio',
    cwd,
    orderStartedAt,
    messages: [
      {
        type: 'assistant',
        content: '旁白音频已生成。',
      },
    ],
  });

  assert.equal(result.status, 'found');
  assert.equal(result.artifact.filePath, audioPath);
  assert.equal(result.artifact.contentType, 'audio/mpeg');
  assert.equal(result.artifact.deliveryKind, 'audio');
});

test('buildMetafileDeliverySummary includes metafile URI, pin ID, and download URL', () => {
  const summary = buildMetafileDeliverySummary({
    artifact: {
      filePath: '/tmp/rocket_launch.png',
      fileName: 'rocket_launch.png',
      size: 1024,
      contentType: 'image/png',
      deliveryKind: 'image',
      source: 'explicit',
    },
    upload: {
      pinId: 'aabbccddeeff00112233445566778899i0',
      previewUrl: 'https://file.metaid.io/metafile-indexer/api/v1/files/content/aabbccddeeff00112233445566778899i0',
      uploadMode: 'direct',
    },
  });

  assert.match(summary, /metafile:\/\/aabbccddeeff00112233445566778899i0\.png/);
  assert.match(summary, /PINID:\s*aabbccddeeff00112233445566778899i0/);
  assert.match(summary, /https:\/\/file\.metaid\.io\/metafile-indexer\/api\/v1\/files\/accelerate\/content\/aabbccddeeff00112233445566778899i0/);
  assert.doesNotMatch(summary, /https:\/\/file\.metaid\.io\/metafile-indexer\/api\/v1\/files\/content\/aabbccddeeff00112233445566778899i0/);
  assert.doesNotMatch(summary, /metafile-indexer\/content\/aabbccddeeff00112233445566778899i0/);
});

test('verifyDeliveryArtifactUpload rejects an empty PINID without fetching', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return { ok: true };
  };
  try {
    assert.equal(await verifyDeliveryArtifactUpload({ pinId: '' }), false);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('verifyDeliveryArtifactUpload accepts any non-empty PINID without waiting for indexer download', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return { ok: true };
  };
  try {
    assert.equal(await verifyDeliveryArtifactUpload({ pinId: 'abc123i0' }), true);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('verifyDeliveryArtifactUpload ignores temporary indexer network failures after upload success', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('network down');
  };
  try {
    assert.equal(await verifyDeliveryArtifactUpload({ pinId: 'abc123i0' }), true);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('isRetryableDeliveryUploadError treats funding and size failures as permanent', () => {
  assert.equal(
    isRetryableDeliveryUploadError(new Error('Insufficient MVC balance for chunked upload: requires ~24000000 sats (0.24 SPACE), only 1000000 sats (0.01 SPACE) spendable')),
    false,
  );
  assert.equal(
    isRetryableDeliveryUploadError(new Error('File size exceeds the effective chunked-upload limit of 50.0 MiB')),
    false,
  );
  assert.equal(
    isRetryableDeliveryUploadError(new Error('File exceeds maximum upload size of 52428800 bytes.')),
    false,
  );
  assert.equal(isRetryableDeliveryUploadError(new Error('Large file upload currently supports MVC only.')), false);
  assert.equal(isRetryableDeliveryUploadError(new Error('MetaBot 2 wallet not found')), false);
  assert.equal(isRetryableDeliveryUploadError(new Error('File not found: /tmp/x.mp4')), false);
});

test('isRetryableDeliveryUploadError treats transient failures as retryable', () => {
  assert.equal(isRetryableDeliveryUploadError(new Error('network request failed')), true);
  assert.equal(isRetryableDeliveryUploadError(new Error('HTTP 502')), true);
  assert.equal(isRetryableDeliveryUploadError(new Error('Upload returned empty pinId')), true);
  assert.equal(isRetryableDeliveryUploadError(new Error('Delivery artifact PINID abc could not be verified')), true);
  assert.equal(isRetryableDeliveryUploadError(new Error('failed to broadcast merge transaction: 258: txn-mempool-conflict')), true);
});

test('uploadVerifiedDeliveryArtifact does not retry permanent upload failures', async () => {
  let uploadCalls = 0;
  let retryNotices = 0;
  const result = await uploadVerifiedDeliveryArtifact({
    artifact: { filePath: '/tmp/video.mp4', fileName: 'video.mp4' },
    request: {},
    maxAttempts: 2,
    uploadDeliveryArtifact: async () => {
      uploadCalls += 1;
      throw new Error('Insufficient MVC balance for chunked upload: requires ~24000000 sats, only 1000000 sats spendable');
    },
    onRetry: async () => {
      retryNotices += 1;
    },
  });

  assert.equal(result.ok, false);
  assert.equal(uploadCalls, 1);
  assert.equal(retryNotices, 0);
  assert.match(result.error.message, /Insufficient MVC balance/);
});

test('uploadVerifiedDeliveryArtifact retries transient upload failures once', async () => {
  let uploadCalls = 0;
  let retryNotices = 0;
  const result = await uploadVerifiedDeliveryArtifact({
    artifact: { filePath: '/tmp/video.mp4', fileName: 'video.mp4' },
    request: {},
    maxAttempts: 2,
    uploadDeliveryArtifact: async () => {
      uploadCalls += 1;
      if (uploadCalls === 1) {
        throw new Error('HTTP 502');
      }
      return { pinId: 'abc123i0' };
    },
    verifyDeliveryArtifactUpload: async () => true,
    onRetry: async ({ error }) => {
      retryNotices += 1;
      assert.match(String(error?.message || ''), /HTTP 502/);
    },
  });

  assert.equal(result.ok, true);
  assert.equal(uploadCalls, 2);
  assert.equal(retryNotices, 1);
  assert.equal(result.upload.pinId, 'abc123i0');
});
