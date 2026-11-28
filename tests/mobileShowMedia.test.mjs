import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Server-mode inline media (`mobile_show_media`).
 *
 * Exercises the COMPILED seams the runtime uses:
 *  - gateway/mobileMedia.ts       resolveMobileMediaItem: workspace
 *                                 confinement, symlink escape, extension
 *                                 table, empty/oversize files, NUL, plus the
 *                                 png/jpeg/gif/webp dimension header parser,
 *  - libs/mobileMediaAgentTools.ts  tool surface: refuses without a running
 *                                 gateway, refuses the whole call when one
 *                                 item fails, mints a mobile-media-card fence
 *                                 on success that parseMobileMediaCardFence
 *                                 round-trips.
 *
 * Plain node: no electron, no real tenant. `node --test` after
 * `pnpm run compile:electron`.
 */

const require = createRequire(import.meta.url);

const mobileMedia = require('../dist-electron/main/gateway/mobileMedia.js');
const mediaTools = require('../dist-electron/main/libs/mobileMediaAgentTools.js');
const cardGrammar = require('../dist-electron/main/shared/mobileMediaCard.js');

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeTenant(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-media-')));
  const paths = {
    dataRoot: path.join(base, 'data'),
    workspaceRoot: path.join(base, 'data', 'workspace'),
    uploadsRoot: path.join(base, 'data', 'workspace', 'uploads'),
  };
  fs.mkdirSync(paths.uploadsRoot, { recursive: true });
  t.after(() => {
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      // Best-effort: leftover temp dirs are harmless and OS-swept.
    }
  });
  return { base, paths };
}

function deps(paths, overrides = {}) {
  return {
    paths,
    realpathSync: fs.realpathSync,
    ...overrides,
  };
}

/** Minimal PNG: signature + IHDR length/type + width/height big-endian u32. */
function pngBuffer(width, height) {
  const buffer = Buffer.alloc(64);
  buffer.writeUInt32BE(0x89504e47, 0);
  buffer.writeUInt32BE(0x0d0a1a0a, 4);
  buffer.writeUInt32BE(13, 8);
  buffer.write('IHDR', 12, 'ascii');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

/** Minimal JPEG: SOI + SOF0 segment carrying height/width. */
function jpegBuffer(width, height) {
  const buffer = Buffer.alloc(64);
  buffer.writeUInt8(0xff, 0);
  buffer.writeUInt8(0xd8, 1);
  buffer.writeUInt8(0xff, 2);
  buffer.writeUInt8(0xc0, 3);
  buffer.writeUInt16BE(17, 4); // segment length
  buffer.writeUInt8(8, 6); // precision
  buffer.writeUInt16BE(height, 7);
  buffer.writeUInt16BE(width, 9);
  return buffer;
}

function writeFile(dir, name, content) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content);
  return filePath;
}

function isErr(value, code) {
  return value && typeof value === 'object' && typeof value.code === 'string' && (code ? value.code === code : true);
}

// ---------------------------------------------------------------------------
// resolveMobileMediaItem
// ---------------------------------------------------------------------------

test('resolveMobileMediaItem accepts workspace media and fills png/jpeg dimensions', (t) => {
  const { paths } = makeTenant(t);
  const png = writeFile(paths.workspaceRoot, 'pic.png', pngBuffer(640, 480));
  const jpg = writeFile(paths.workspaceRoot, 'photo.jpg', jpegBuffer(1200, 800));
  const mp4 = writeFile(paths.workspaceRoot, 'clip.mp4', Buffer.alloc(1024, 7));
  const mp3 = writeFile(paths.workspaceRoot, 'tone.mp3', Buffer.alloc(512, 3));

  const pngItem = mobileMedia.resolveMobileMediaItem(deps(paths), { path: png, caption: '  hello   there  ' });
  assert.equal(pngItem.kind, 'image');
  assert.equal(pngItem.mime, 'image/png');
  assert.equal(pngItem.width, 640);
  assert.equal(pngItem.height, 480);
  assert.equal(pngItem.name, 'pic.png');
  assert.equal(pngItem.caption, 'hello there');
  assert.equal(pngItem.path, fs.realpathSync(png));
  assert.equal(pngItem.size, 64);

  const jpgItem = mobileMedia.resolveMobileMediaItem(deps(paths), { path: jpg });
  assert.equal(jpgItem.width, 1200);
  assert.equal(jpgItem.height, 800);

  const videoItem = mobileMedia.resolveMobileMediaItem(deps(paths), { path: mp4 });
  assert.equal(videoItem.kind, 'video');
  assert.equal(videoItem.mime, 'video/mp4');
  assert.equal(videoItem.width, undefined, 'no dimension probe for video');

  const audioItem = mobileMedia.resolveMobileMediaItem(deps(paths), { path: mp3 });
  assert.equal(audioItem.kind, 'audio');
  assert.equal(audioItem.mime, 'audio/mpeg');
});

test('resolveMobileMediaItem never throws on corrupt image headers', (t) => {
  const { paths } = makeTenant(t);
  const corrupt = writeFile(paths.workspaceRoot, 'broken.png', Buffer.from('not a png at all'));
  const item = mobileMedia.resolveMobileMediaItem(deps(paths), { path: corrupt });
  assert.equal(item.kind, 'image');
  assert.equal(item.width, undefined);
  assert.equal(mobileMedia.readImageDimensions(corrupt), null);
  assert.equal(mobileMedia.readImageDimensions(path.join(paths.workspaceRoot, 'missing.png')), null);
});

test('resolveMobileMediaItem refuses paths outside the workspace', (t) => {
  const { base, paths } = makeTenant(t);
  const outside = writeFile(base, 'outside.png', pngBuffer(10, 10));
  const result = mobileMedia.resolveMobileMediaItem(deps(paths), { path: outside });
  assert.ok(isErr(result, 'ARG_RESTRICTED'), JSON.stringify(result));
  assert.match(result.message, /inside the workspace/);
});

test('resolveMobileMediaItem refuses a symlink escaping the workspace', (t) => {
  const { base, paths } = makeTenant(t);
  const outside = writeFile(base, 'secret.png', pngBuffer(10, 10));
  const link = path.join(paths.workspaceRoot, 'link.png');
  try {
    fs.symlinkSync(outside, link);
  } catch {
    // Platforms without symlink permission cannot run this case.
    return;
  }
  const result = mobileMedia.resolveMobileMediaItem(deps(paths), { path: link });
  assert.ok(isErr(result, 'ARG_RESTRICTED'), JSON.stringify(result));
});

test('resolveMobileMediaItem refuses unsupported extensions, empty files, NUL and missing paths', (t) => {
  const { paths } = makeTenant(t);
  const svg = writeFile(paths.workspaceRoot, 'vector.svg', Buffer.from('<svg/>'));
  const txt = writeFile(paths.workspaceRoot, 'notes.txt', Buffer.from('hello'));
  const empty = writeFile(paths.workspaceRoot, 'empty.png', Buffer.alloc(0));

  const svgResult = mobileMedia.resolveMobileMediaItem(deps(paths), { path: svg });
  assert.ok(isErr(svgResult, 'INVALID_ARGS'));
  assert.match(svgResult.message, /unsupported media type/);
  assert.match(svgResult.message, /\.png/);

  assert.ok(isErr(mobileMedia.resolveMobileMediaItem(deps(paths), { path: txt }), 'INVALID_ARGS'));
  const emptyResult = mobileMedia.resolveMobileMediaItem(deps(paths), { path: empty });
  assert.ok(isErr(emptyResult, 'INVALID_ARGS'));
  assert.match(emptyResult.message, /empty/);

  const nulResult = mobileMedia.resolveMobileMediaItem(deps(paths), { path: '/data/x\0y.png' });
  assert.ok(isErr(nulResult, 'INVALID_ARGS'));
  assert.match(nulResult.message, /NUL/);

  const missingResult = mobileMedia.resolveMobileMediaItem(deps(paths), { path: path.join(paths.workspaceRoot, 'nope.png') });
  assert.ok(isErr(missingResult, 'INVALID_ARGS'));
  assert.match(missingResult.message, /not readable/);

  assert.ok(isErr(mobileMedia.resolveMobileMediaItem(deps(paths), { path: '' }), 'INVALID_ARGS'));
  assert.ok(isErr(mobileMedia.resolveMobileMediaItem(deps(paths), { path: 'relative/pic.png' }), 'INVALID_ARGS'));

  const dirResult = mobileMedia.resolveMobileMediaItem(deps(paths), { path: paths.uploadsRoot });
  assert.ok(isErr(dirResult, 'INVALID_ARGS'));
  assert.match(dirResult.message, /regular file/);
});

test('resolveMobileMediaItem refuses files over the per-kind cap', (t) => {
  const { paths } = makeTenant(t);
  // Sparse files: truncate grows the logical size without writing blocks.
  const bigImage = path.join(paths.workspaceRoot, 'huge.png');
  fs.writeFileSync(bigImage, pngBuffer(10, 10));
  fs.truncateSync(bigImage, 21 * 1024 * 1024);
  const imageResult = mobileMedia.resolveMobileMediaItem(deps(paths), { path: bigImage });
  assert.ok(isErr(imageResult, 'INVALID_ARGS'));
  assert.match(imageResult.message, /20 MiB cap/);

  const bigVideo = path.join(paths.workspaceRoot, 'huge.mp4');
  fs.writeFileSync(bigVideo, Buffer.alloc(16, 1));
  fs.truncateSync(bigVideo, 201 * 1024 * 1024);
  const videoResult = mobileMedia.resolveMobileMediaItem(deps(paths), { path: bigVideo });
  assert.ok(isErr(videoResult, 'INVALID_ARGS'));
  assert.match(videoResult.message, /200 MiB cap/);
});

// ---------------------------------------------------------------------------
// Tool surface
// ---------------------------------------------------------------------------

function captureTool() {
  const calls = [];
  const factory = (name, description, schema, handler) => {
    const entry = { name, description, schema, handler };
    calls.push(entry);
    return entry;
  };
  return { factory, calls };
}

test('mobile_show_media refuses without a running gateway context', (t) => {
  const { paths } = makeTenant(t);
  const { factory, calls } = captureTool();
  mediaTools.buildMobileMediaAgentTools({
    tool: factory,
    control: { getGatewayContext: () => null, realpathSync: fs.realpathSync },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'mobile_show_media');
  return calls[0].handler({ items: [{ path: path.join(paths.workspaceRoot, 'x.png') }] }).then((result) => {
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /gateway is not running/);
    assert.match(result.content[0].text, /Nothing was posted/);
  });
});

test('mobile_show_media refuses the whole call naming the failing item index', async (t) => {
  const { base, paths } = makeTenant(t);
  const good = writeFile(paths.workspaceRoot, 'good.png', pngBuffer(4, 4));
  const outside = writeFile(base, 'outside.png', pngBuffer(4, 4));
  const { factory, calls } = captureTool();
  mediaTools.buildMobileMediaAgentTools({
    tool: factory,
    control: {
      getGatewayContext: () => ({ secret: 's', tenantId: 't', paths }),
      realpathSync: fs.realpathSync,
    },
  });
  const result = await calls[0].handler({ items: [{ path: good }, { path: outside }] });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /item 2/);
  assert.match(result.content[0].text, /ARG_RESTRICTED/);
  assert.match(result.content[0].text, /Nothing was posted/);
});

test('mobile_show_media mints a fence that parseMobileMediaCardFence round-trips', async (t) => {
  const { paths } = makeTenant(t);
  const png = writeFile(paths.workspaceRoot, 'pic.png', pngBuffer(300, 200));
  const mp3 = writeFile(paths.workspaceRoot, 'tone.mp3', Buffer.alloc(128, 9));
  const { factory, calls } = captureTool();
  mediaTools.buildMobileMediaAgentTools({
    tool: factory,
    control: {
      getGatewayContext: () => ({ secret: 's', tenantId: 't', paths }),
      realpathSync: fs.realpathSync,
    },
  });
  const result = await calls[0].handler({
    items: [
      { path: png, caption: 'a picture' },
      { path: mp3 },
    ],
    title: 'Round trip',
  });
  assert.equal(result.isError, undefined);
  const text = result.content[0].text;
  assert.match(text, /2 item\(s\)/);
  assert.match(text, /verbatim/);
  assert.match(text, /```mobile-media-card/);

  const fenceBody = text.slice(text.indexOf('```mobile-media-card') + '```mobile-media-card'.length, text.lastIndexOf('```')).trim();
  const data = cardGrammar.parseMobileMediaCardFence(fenceBody);
  assert.ok(data, 'fence body parses');
  assert.equal(data.title, 'Round trip');
  assert.equal(data.items.length, 2);
  assert.equal(data.items[0].kind, 'image');
  assert.equal(data.items[0].width, 300);
  assert.equal(data.items[0].height, 200);
  assert.equal(data.items[0].caption, 'a picture');
  assert.equal(data.items[1].kind, 'audio');
  assert.equal(data.items[1].mime, 'audio/mpeg');
});

test('mobile_show_media description teaches local-files-only and the supported types', () => {
  const { factory, calls } = captureTool();
  mediaTools.buildMobileMediaAgentTools({
    tool: factory,
    control: { getGatewayContext: () => null },
  });
  const description = calls[0].description;
  assert.match(description, /Server mode only/);
  assert.match(description, /already live inside the workspace/i);
  assert.match(description, /URLs are not accepted/);
  assert.match(description, /\.png/);
  assert.match(description, /\.mp4/);
  assert.match(description, /\.mp3/);
  assert.match(description, /VERBATIM/);
  assert.match(description, /20 MiB/);
});
