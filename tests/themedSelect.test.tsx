import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ThemedSelect from '../src/renderer/components/ui/ThemedSelect';
import { selectKey, selectPlacement } from '../src/renderer/components/ui/themedSelectBehavior';

test('select previews options without changing immediate-save preferences', () => {
  assert.equal(selectKey('ArrowDown', 0, 3), 1);
  assert.equal(selectKey('ArrowUp', 0, 3), 0);
  assert.equal(selectKey('ArrowDown', 2, 3), 2);
  assert.equal(selectKey('Home', 2, 3), 0);
  assert.equal(selectKey('End', 0, 3), 2);
  assert.equal(selectKey('Escape', 2, 3), 'close');
  assert.equal(selectKey('Tab', 2, 3), undefined);
  for (const key of [' ', 'Enter']) {
    assert.equal(selectKey(key, 0, 3), 'commit');
    assert.equal(selectKey(key, -1, 0), undefined);
  }
});

test('popover fits on screen at either edge even for compact calendar triggers', () => {
  const low = selectPlacement({top: 535, bottom: 568, left: 721, width: 67}, 800, 600, 24);
  assert.equal(low.bottom, 69);
  assert.equal(low.left + low.width, 792);
  assert.equal(low.maxHeight, 240);
  const high = selectPlacement({top: 10, bottom: 46, left: 50, width: 184}, 800, 600, 2);
  assert.equal(high.top, 50);
  assert.equal(high.left, 50);
  assert.equal(high.width, 184);
  const tiny = selectPlacement({top: 55, bottom: 87, left: 0, width: 184}, 120, 150, 10);
  assert.ok(tiny.maxHeight <= 41 && tiny.width <= 104);
});

test('a closed selector has one named focus target and no dangling active option', () => {
  const html = renderToStaticMarkup(<ThemedSelect id="demo" label="Language" value="zh"
    onChange={assert.fail} options={[{value:'zh', label:'中文'}, {value:'en', label:'English'}]} />);
  assert.match(html, /for="demo"/);
  assert.match(html, /id="demo" type="button" role="combobox"/);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /aria-activedescendant|aria-controls/);
  assert.match(html, /中文/);
});

test('P2-12: ThemedSelect keeps preventDefault only on option items so native dropdown scrollbars remain draggable', async () => {
  const { readFileSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../src/renderer/components/ui/ThemedSelect.tsx'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const popoverBlock = source.match(/\{position && \(\s*<div[\s\S]*?<ul/)?.[0] ?? '';
  assert.ok(popoverBlock, 'popover wrapper must exist');
  assert.equal(
    popoverBlock.includes('preventDefault'),
    false,
    'popover container must not call preventDefault on mousedown so scrollbar dragging works natively',
  );
  assert.ok(
    source.includes('role="option"') && source.includes('onMouseDown={event => event.preventDefault()}'),
    'option items must still suppress focus loss before onClick fires',
  );
  assert.ok(
    source.includes("document.addEventListener('mousedown', onPointerDownOutside, true)"),
    'clicking outside container must close the popover',
  );
});
