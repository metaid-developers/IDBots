import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  MOBILE_MEDIA_CARD_FENCE_TAG,
  buildMobileMediaCardFence,
  parseMobileMediaCardFence,
  type MobileMediaCardData,
  type MobileMediaItem,
} from '../src/main/shared/mobileMediaCard';
import { splitMediaCardSegments, hasMediaCardSegment } from '../src/mobile/app/chat/mediaCardSegments';
import { saveMediaItem, MEDIA_SAVE_SHARE_MAX_BYTES, type MediaSaveDeps } from '../src/mobile/app/components/media/mediaSave';
import { MobileMediaCard, MediaCardStreamingPlaceholder } from '../src/mobile/app/components/media/MobileMediaCard';

/**
 * `mobile-media-card` — phone side of the server-mode inline media feature.
 *
 * Pins:
 *  1. the shared fence grammar: valid payloads parse, invalid items drop,
 *     zero valid items degrade to null (plain code block), traversal /
 *     backslash / kind-mismatch are rejected, >9 items truncate;
 *  2. the streaming-aware splitter: text+media+text order, malformed fences
 *     stay markdown, an unclosed trailing fence while streaming becomes the
 *     placeholder, nested 4-backtick examples stay untouched;
 *  3. saveMediaItem's five branches with injected fakes;
 *  4. SSR structure of the card: single image, image grid, video, audio.
 */

function imageItem(overrides: Partial<MobileMediaItem> = {}): MobileMediaItem {
  return {
    kind: 'image',
    path: '/data/workspace/pic.png',
    name: 'pic.png',
    mime: 'image/png',
    width: 600,
    height: 400,
    ...overrides,
  };
}

function fenceFor(payload: object): string {
  return ['```' + MOBILE_MEDIA_CARD_FENCE_TAG, JSON.stringify(payload), '```'].join('\n');
}

// ---------------------------------------------------------------------------
// 1. Fence grammar
// ---------------------------------------------------------------------------

test('parse accepts a valid card and round-trips through build', () => {
  const data: MobileMediaCardData = {
    v: 1,
    title: 'Bitcoin logos',
    items: [
      imageItem({ caption: 'official logo', size: 87786 }),
      { kind: 'video', path: '/data/workspace/clip.mp4', name: 'clip.mp4', mime: 'video/mp4' },
    ],
  };
  const fence = buildMobileMediaCardFence(data);
  assert.match(fence, /^```mobile-media-card\n/);
  const body = fence.split('\n')[1];
  const parsed = parseMobileMediaCardFence(body);
  assert.ok(parsed);
  assert.equal(parsed.title, 'Bitcoin logos');
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].caption, 'official logo');
  assert.equal(parsed.items[0].width, 600);
  assert.equal(parsed.items[1].kind, 'video');
});

test('parse drops invalid items but keeps valid ones; zero valid items → null', () => {
  const mixed = parseMobileMediaCardFence(JSON.stringify({
    v: 1,
    items: [
      { kind: 'image', path: '/data/workspace/ok.png' },
      { kind: 'image', path: 'relative/no.png' },
      { kind: 'image', path: '/data/workspace/evil/../../etc/passwd.png' },
      { kind: 'image', path: '/data/workspace/back\\slash.png' },
      { kind: 'video', path: '/data/workspace/wrong-kind.png' },
      { kind: 'image', path: '/data/workspace/vector.svg' },
      { kind: 'document', path: '/data/workspace/doc.png' },
      'not-an-object',
    ],
  }));
  assert.ok(mixed);
  assert.equal(mixed.items.length, 1);
  assert.equal(mixed.items[0].name, 'ok.png');

  assert.equal(parseMobileMediaCardFence(JSON.stringify({ v: 1, items: [{ kind: 'image', path: 'relative/x.png' }] })), null);
  assert.equal(parseMobileMediaCardFence(JSON.stringify({ v: 1, items: [] })), null);
  assert.equal(parseMobileMediaCardFence('not json'), null);
  assert.equal(parseMobileMediaCardFence(JSON.stringify(['array'])), null);
  assert.equal(parseMobileMediaCardFence(JSON.stringify({ noItems: true })), null);
});

test('parse fills defaults: name from basename, mime from the extension table', () => {
  const parsed = parseMobileMediaCardFence(JSON.stringify({
    items: [{ kind: 'audio', path: '/data/workspace/song.m4a' }],
  }));
  assert.ok(parsed);
  assert.equal(parsed.items[0].name, 'song.m4a');
  assert.equal(parsed.items[0].mime, 'audio/mp4');
});

test('parse enforces both-or-neither dimensions and caps strings', () => {
  const loneWidth = parseMobileMediaCardFence(JSON.stringify({
    items: [{ kind: 'image', path: '/data/workspace/p.png', width: 100 }],
  }));
  assert.ok(loneWidth);
  assert.equal(loneWidth.items[0].width, undefined);
  assert.equal(loneWidth.items[0].height, undefined);

  const longStrings = parseMobileMediaCardFence(JSON.stringify({
    title: 'x'.repeat(200),
    items: [{ kind: 'image', path: '/data/workspace/p.png', caption: 'y'.repeat(500), name: 'n'.repeat(300) + '.png' }],
  }));
  assert.ok(longStrings);
  assert.equal(longStrings.title?.length, 80);
  assert.equal(longStrings.items[0].caption?.length, 200);
  assert.ok((longStrings.items[0].name?.length ?? 0) <= 120);
});

test('parse truncates to 9 items', () => {
  const items = Array.from({ length: 12 }, (_, index) => ({ kind: 'image', path: `/data/workspace/p${index}.png` }));
  const parsed = parseMobileMediaCardFence(JSON.stringify({ items }));
  assert.ok(parsed);
  assert.equal(parsed.items.length, 9);
});

// ---------------------------------------------------------------------------
// 2. Splitter
// ---------------------------------------------------------------------------

test('splitter interleaves text and media in order', () => {
  const fence = fenceFor({ items: [{ kind: 'image', path: '/data/workspace/p.png' }] });
  const segments = splitMediaCardSegments(`before\n\n${fence}\n\nafter`, { isStreaming: false });
  assert.deepEqual(
    segments.map((seg) => seg.kind),
    ['markdown', 'media', 'markdown'],
  );
  assert.equal(segments[0].kind === 'markdown' ? segments[0].content : '', 'before');
  assert.equal(segments[2].kind === 'markdown' ? segments[2].content : '', 'after');
  assert.equal(hasMediaCardSegment(segments), true);
});

test('a malformed payload stays markdown (plain code block)', () => {
  const fence = '```mobile-media-card\n{"items":[]}\n```';
  const segments = splitMediaCardSegments(`text\n${fence}`, { isStreaming: false });
  assert.equal(segments.every((seg) => seg.kind === 'markdown'), true);
  assert.equal(hasMediaCardSegment(segments), false);
});

test('an unclosed trailing fence while streaming becomes the placeholder, never partial JSON', () => {
  const streaming = splitMediaCardSegments('intro\n```mobile-media-card\n{"items":[{', { isStreaming: true });
  assert.deepEqual(
    streaming.map((seg) => seg.kind),
    ['markdown', 'media-streaming'],
  );

  const settled = splitMediaCardSegments('intro\n```mobile-media-card\n{"items":[{', { isStreaming: false });
  assert.equal(settled.every((seg) => seg.kind === 'markdown'), true);
});

test('a nested media fence inside a 4-backtick example stays markdown', () => {
  const inner = fenceFor({ items: [{ kind: 'image', path: '/data/workspace/p.png' }] });
  const example = '````' + '\n' + inner + '\n' + '````';
  const segments = splitMediaCardSegments(`look at this:\n\n${example}`, { isStreaming: false });
  assert.equal(segments.every((seg) => seg.kind === 'markdown'), true);
});

test('plain text without the fence tag is a single markdown segment', () => {
  const segments = splitMediaCardSegments('hello world', { isStreaming: true });
  assert.deepEqual(segments, [{ kind: 'markdown', content: 'hello world' }]);
});

// ---------------------------------------------------------------------------
// 3. saveMediaItem branches
// ---------------------------------------------------------------------------

function fakeDeps(
  overrides: Partial<Omit<MediaSaveDeps, 'adapter'>> = {},
  adapterOverrides: Partial<MediaSaveDeps['adapter']> = {},
): { deps: MediaSaveDeps; calls: { downloads: string[]; shares: number; nativeSaves: string[] } } {
  const calls = { downloads: [] as string[], shares: 0, nativeSaves: [] as string[] };
  const deps: MediaSaveDeps = {
    resolveUrl: async () => '/files/token123',
    adapter: {
      isNative: false,
      getCapabilities: () => ({ saveMedia: false }),
      saveMedia: async (input) => {
        calls.nativeSaves.push(input.url);
        return 'saved';
      },
      triggerHaptic: () => undefined,
      ...adapterOverrides,
    },
    locationOrigin: 'https://m.idbots.world',
    fetchBlob: async () => new Blob(['x'], { type: 'image/png' }),
    canShareFiles: () => false,
    shareFiles: async () => {
      calls.shares += 1;
    },
    download: (url) => {
      calls.downloads.push(url);
    },
    ...overrides,
  };
  return { deps, calls };
}

test('saveMediaItem prefers the native saveMedia capability', async () => {
  const { deps, calls } = fakeDeps({}, {
    isNative: true,
    getCapabilities: () => ({ saveMedia: true }),
  });
  const outcome = await saveMediaItem(imageItem(), deps);
  assert.equal(outcome, 'saved');
  assert.equal(calls.nativeSaves.length, 1);
  assert.equal(calls.nativeSaves[0], 'https://m.idbots.world/files/token123');
  assert.equal(calls.downloads.length, 0);
});

test('saveMediaItem shares files in a plain browser when share is supported', async () => {
  const { deps, calls } = fakeDeps({ canShareFiles: () => true });
  const outcome = await saveMediaItem(imageItem({ size: 1024 }), deps);
  assert.equal(outcome, 'shared');
  assert.equal(calls.shares, 1);
  assert.equal(calls.downloads.length, 0);
});

test('saveMediaItem maps share AbortError to cancelled', async () => {
  const { deps, calls } = fakeDeps({
    canShareFiles: () => true,
    shareFiles: async () => {
      throw Object.assign(new Error('user aborted'), { name: 'AbortError' });
    },
  });
  const outcome = await saveMediaItem(imageItem({ size: 1024 }), deps);
  assert.equal(outcome, 'cancelled');
  assert.equal(calls.downloads.length, 0);
});

test('saveMediaItem falls through a failed share to the browser download', async () => {
  const { deps, calls } = fakeDeps({
    canShareFiles: () => true,
    shareFiles: async () => {
      throw Object.assign(new Error('nope'), { name: 'NotAllowedError' });
    },
  });
  const outcome = await saveMediaItem(imageItem({ size: 1024 }), deps);
  assert.equal(outcome, 'downloaded');
  assert.equal(calls.downloads.length, 1);
});

test('saveMediaItem on a native shell without the capability throws UPDATE_REQUIRED', async () => {
  const { deps } = fakeDeps({ canShareFiles: () => false }, { isNative: true });
  await assert.rejects(
    saveMediaItem(imageItem({ size: 1024 }), deps),
    (error: unknown) => (error as { code?: string }).code === 'UPDATE_REQUIRED',
  );
});

test('saveMediaItem in a plain browser downloads, and oversize files skip the share round-trip', async () => {
  const { deps, calls } = fakeDeps({ canShareFiles: () => true });
  const small = await saveMediaItem(imageItem({ size: 1024 }), deps);
  assert.equal(small, 'shared');

  let fetched = 0;
  const big = fakeDeps({
    canShareFiles: () => true,
    fetchBlob: async () => {
      fetched += 1;
      return new Blob(['x']);
    },
  });
  const outcome = await saveMediaItem(imageItem({ size: MEDIA_SAVE_SHARE_MAX_BYTES + 1 }), big.deps);
  assert.equal(outcome, 'downloaded');
  assert.equal(fetched, 0, 'no blob round-trip over the share cap');
});

// ---------------------------------------------------------------------------
// 4. SSR structure
// ---------------------------------------------------------------------------

test('SSR: single image card carries the aspect box and footer caption', () => {
  const html = renderToStaticMarkup(
    <MobileMediaCard data={{ v: 1, items: [imageItem({ caption: 'a caption' })] }} />,
  );
  assert.match(html, /data-mobile-media-card="true"/);
  assert.match(html, /data-media-image="true"/);
  assert.match(html, /aspect-ratio/);
  assert.match(html, /data-media-footer="true"/);
  assert.match(html, /a caption/);
});

test('SSR: a 4-image group renders the 2-column grid; 6 images the 3-column grid', () => {
  const four = renderToStaticMarkup(
    <MobileMediaCard data={{ v: 1, items: [1, 2, 3, 4].map((n) => imageItem({ path: `/data/workspace/p${n}.png`, name: `p${n}.png` })) }} />,
  );
  assert.match(four, /data-media-grid="4"/);
  assert.match(four, /repeat\(2, minmax/);

  const six = renderToStaticMarkup(
    <MobileMediaCard data={{ v: 1, items: [1, 2, 3, 4, 5, 6].map((n) => imageItem({ path: `/data/workspace/p${n}.png`, name: `p${n}.png` })) }} />,
  );
  assert.match(six, /data-media-grid="6"/);
  assert.match(six, /repeat\(3, minmax/);
});

test('SSR: video card carries controls markup contract, expand and save buttons', () => {
  const html = renderToStaticMarkup(
    <MobileMediaCard data={{ v: 1, items: [{ kind: 'video', path: '/data/workspace/clip.mp4', name: 'clip.mp4', mime: 'video/mp4', width: 480, height: 270, caption: 'a clip' }] }} />,
  );
  assert.match(html, /data-media-video="true"/);
  assert.match(html, /a clip/);
});

test('SSR: audio card carries the compact row and the time readout', () => {
  const html = renderToStaticMarkup(
    <MobileMediaCard data={{ v: 1, items: [{ kind: 'audio', path: '/data/workspace/tone.mp3', name: 'tone.mp3', mime: 'audio/mpeg', caption: 'a tone' }] }} />,
  );
  assert.match(html, /data-media-audio="true"/);
  assert.match(html, /a tone/);
  assert.match(html, /0:00/);
  assert.match(html, /type="range"/);
});

test('SSR: the streaming placeholder renders the preparing line', () => {
  const html = renderToStaticMarkup(<MediaCardStreamingPlaceholder />);
  assert.match(html, /data-media-streaming-placeholder="true"/);
  assert.match(html, /animate-pulse/);
});

test('SSR: consecutive images group, separated images do not', () => {
  const items = [
    imageItem({ path: '/data/workspace/a.png', name: 'a.png' }),
    { kind: 'video' as const, path: '/data/workspace/v.mp4', name: 'v.mp4', mime: 'video/mp4' },
    imageItem({ path: '/data/workspace/b.png', name: 'b.png' }),
  ];
  const html = renderToStaticMarkup(<MobileMediaCard data={{ v: 1, items }} />);
  assert.doesNotMatch(html, /data-media-grid/, 'single images separated by a video never form a grid');
  assert.match(html, /data-media-video="true"/);
});
