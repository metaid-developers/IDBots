import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { PreferenceSwitch, ThemeChoices } from '../src/renderer/components/settings/GeneralControls';

test('the theme sample is decorative, exactly one choice is active and it never submits the form', () => {
  const options = ['light', 'system', 'dark'].map(value => ({value, label:value.toUpperCase()}));
  for (const value of ['light','system','dark']) {
    const view = render(<ThemeChoices value={value} options={options} label="Theme" onSelect={assert.fail} />);
    assert.match(view, /role="group" aria-label="Theme"/);
    assert.equal((view.match(/type="button"/g) ?? []).length, 3);
    assert.equal((view.match(/aria-pressed="true"/g) ?? []).length, 1);
    assert.equal((view.match(/aria-hidden="true" class="settings-sample"/g) ?? []).length, 3);
    assert.match(view.split('<button').find(part => part.includes('aria-pressed="true"')), new RegExp(value.toUpperCase()));
  }
});

test('settings switches expose state and a unique name and description, independent of their help disclosure', () => {
  const props = {description:'Detail', help:'What it does', onToggle:assert.fail};
  const view = render(<><PreferenceSwitch {...props} title="Alpha" checked disabled />
    <PreferenceSwitch {...props} title="Beta" checked={false} disabled={false} /></>);
  const ids = Array.from(view.matchAll(/<label[^>]*for="([^"]+)"/g), m => m[1]);
  assert.equal(new Set(ids).size, 2);
  for (const id of ids) {
    assert.ok(view.includes('id="' + id + '" type="button" role="switch"'));
    assert.ok(view.includes('id="' + id + '-note"'));
    assert.ok(view.includes('aria-describedby="' + id + '-note"'));
  }
  assert.match(view, /aria-checked="true"[^>]*disabled=""/);
  assert.match(view, /aria-checked="false"/);
  assert.doesNotMatch(view, /<label[^>]*>[^<]*<details/);
  assert.equal((view.match(/<details/g) ?? []).length, 2);
});

test('the shell aligns category navigation and actions, and separates preview from automatic saves', () => {
  const src = readFileSync('src/renderer/components/Settings.tsx','utf8');
  const css = readFileSync('src/renderer/components/settings/settingsLayout.css','utf8');
  assert.match(src, /role="dialog"\s+aria-modal="true"\s+aria-labelledby="settings-title"/);
  assert.match(src, /aria-current=\{activeTab === tab.key \? 'page' : undefined\}/);
  assert.match(src, /<ThemeChoices[^]*settingsAutomaticSave[^]*persistConversationPermissionMode[^]*<PreferenceSwitch/);
  assert.match(src, /settingsPreviewHint/);
  assert.match(src, /themeService.setTheme\(initialThemeRef.current\)/);
  assert.match(src, /i18nService.setLanguage\(initialLanguageRef.current, \{ persist: false \}\)/);
  assert.match(css, /\.settings-bar, \.settings-footer, \.settings-version \{[^}]+min-height: var\(--settings-band\)/);
  assert.match(css, /\.settings-scroll \{[^}]+overflow-y: auto/);
});
