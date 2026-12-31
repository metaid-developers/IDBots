import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import {
  StudioHistoryIcon, StudioSweepIcon, StudioModelIcon, StudioFolderIcon, studioChatActionClass,
} from '../src/renderer/components/icons/StudioIcons';
import ModelEffortPicker from '../src/renderer/components/ModelEffortPicker';
import { configService } from '../src/renderer/services/config';
import { i18nService } from '../src/renderer/services/i18n';

const picker = (compact: boolean) => render(
  <ModelEffortPicker compact={compact} onChange={() => {}}
    value={{ modelId: 'demo', providerKey: 'ollama', effort: null }} />,
);

test('four distinct decorative glyphs use the same view box, stroke and toolbar dimensions', () => {
  const shapes = [StudioSweepIcon, StudioHistoryIcon, StudioModelIcon, StudioFolderIcon]
    .map(Icon => render(<Icon />));
  assert.equal(new Set(shapes).size, 4);
  for (const svg of shapes) {
    assert.match(svg, /viewBox="0 0 24 24"/);
    assert.match(svg, /fill="none" stroke="currentColor" stroke-width="1\.6"/);
    assert.match(svg, /aria-hidden="true" focusable="false"/);
    assert.doesNotMatch(svg, /<title|<text|<image/);
  }
  for (const active of [true, false]) {
    const classes = studioChatActionClass(active);
    // Inline triggers inside the model picker used to sit on a different baseline.
    assert.ok(classes.split(' ').includes('flex'));
    assert.match(classes, /h-\[28px\] w-\[28px\]/);
    assert.match(classes, /size-\[20px\]/);
    assert.match(classes, /focus-visible:outline/);
  }
});

test('the empty compact picker retains a single named disabled trigger', t => {
  t.mock.method(configService, 'getConfig', () => ({ providers: {} }));
  const html = picker(true);
  assert.match(html, /<button [^>]*disabled/);
  assert.ok(html.includes(`aria-label="${i18nService.t('modelPickerNoModels')}"`));
  assert.ok(html.includes(render(<StudioModelIcon />)));
  assert.ok(picker(false).includes(i18nService.t('modelPickerNoModels')));
  assert.doesNotMatch(picker(false), /<svg/);
});

test('the compact picker shows one glyph and names the model while the full picker keeps its text', t => {
  t.mock.method(configService, 'getConfig', () => ({
    providers: { ollama: { enabled: true, models: [{ id: 'demo', name: 'Example Model' }] } },
  }));
  const compact = picker(true);
  assert.equal(compact.match(/<svg /g)?.length, 1);
  assert.ok(compact.includes(render(<StudioModelIcon />)));
  assert.match(compact, /aria-label="[^"]*Example Model/);
  assert.ok(compact.includes(i18nService.t('studioModelAndEffort')));
  assert.match(compact, /aria-expanded="false"/);
  const full = picker(false);
  assert.ok(!full.includes(render(<StudioModelIcon />)));
  assert.match(full, />Example Model</);
});

test('the header and folder buttons actually use the compact controls', () => {
  const source = (file: string) => readFileSync(new URL('../src/renderer/' + file, import.meta.url), 'utf8');
  const header = source('components/Sidebar.tsx');
  const panel = source('features/botBrowser/BotBrowserCoworkPanel.tsx');
  const button = (text: string, anchor: string) => {
    const start = text.indexOf(anchor);
    assert.notEqual(start, -1);
    return text.slice(start, text.indexOf('</button>', start));
  };
  const clear = button(header, 'data-slot="studio-sweep"');
  const history = button(header, 'data-slot="cowork-toggle-history"');
  const folder = button(panel, 'ref={folderButtonRef}');
  assert.match(clear, /studioChatActionClass\(\)[\s\S]*<StudioSweepIcon/);
  assert.match(clear, /disabled=\{!browserOpenSessionId\}/);
  assert.match(clear, /onClick=\{\(\) => studioClearScreenRef\.current\?\.\(\)\}/);
  assert.doesNotMatch(clear, /clearCurrentScreen|prepareDraft|startNewDraft/);
  assert.match(history, /studioChatActionClass\(panelHistoryOpen\)[\s\S]*<StudioHistoryIcon/);
  assert.match(folder, /studioChatActionClass\(showFolderMenu\)[\s\S]*<StudioFolderIcon/);
  for (const text of [clear, history, folder]) assert.match(text, /aria-label=/);
  assert.match(folder, /aria-expanded=\{showFolderMenu\}/);
});
