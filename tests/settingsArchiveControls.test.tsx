import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ArchiveControls, ArchiveEmpty, type ArchiveSection } from '../src/renderer/components/settings/ArchiveControls';

function controls(section: ArchiveSection, botId: number | null = null, filterReset = 0) {
  return renderToStaticMarkup(<ArchiveControls section={section} onSection={assert.fail} filterReset={filterReset}
    labels={{ group:'Archive', chats:'Local', groupTasks:'Group', a2a:'Online', filter:'Filter by bot', all:'All bots', search:'Search', inMessages:'Include content' }}
    bots={[{ id: 2, name: 'Mark V' }, { id: 3, name: 'Mark VI' }]} botId={botId} onBot={assert.fail}
    query="intro" onQuery={assert.fail} inMessages={true} onInMessages={assert.fail} />);
}

test('archives use the shared listbox, and only local views expose the local filters', () => {
  const local = controls('chats', 2);
  assert.match(local, /role="combobox".*aria-expanded="false".*Mark V</);
  assert.match(local, /type="search".*aria-label="Search".*value="intro"/);
  assert.match(local, /type="checkbox".*checked/);
  assert.doesNotMatch(local, /type="submit"/);
  assert.match(controls('chats'), /role="combobox".*All bots/);
  for (const name of ['groupTasks','a2a'] as const) {
    const view = controls(name);
    assert.equal((view.match(/aria-pressed="true"/g) || []).length, 1);
    assert.doesNotMatch(view, /combobox|type="search"|Include content/);
  }
});

test('the filter name stays distinct from both the chosen bot and the all-bots reset value', () => {
  for (const [id, value] of [[3, 'Mark VI'], [2, 'Mark V'], [null, 'All bots']] as const) {
    const html = controls('chats', id, id === null ? 1 : 0);
    const label = /<label[^>]*for="([^"]+)">Filter by bot<\/label>/.exec(html);
    assert.ok(label);
    assert.ok(html.includes('<button id="' + label[1] + '" type="button" role="combobox"'));
    assert.ok(html.includes('<span>' + value + '</span>'));
    assert.doesNotMatch(html, />All bots<\/label>/);
    if (id === null) assert.doesNotMatch(html, /Mark V/);
  }
});

test('no matching results has a reset action, an empty collection has none', () => {
  const empty = renderToStaticMarkup(<ArchiveEmpty message="No conversations" />);
  assert.match(empty, /role="status"/);
  assert.doesNotMatch(empty, /button/);
  const filtered = renderToStaticMarkup(<ArchiveEmpty message="No matches" filtered
    action={{ label:'Clear filters', run:assert.fail }} />);
  assert.match(filtered, /No matches.*type="button".*Clear filters/);
});
