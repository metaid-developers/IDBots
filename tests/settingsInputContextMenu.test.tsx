// Settings > Models: right-click editing menu for the API-key and Base URL
// inputs. Electron ships no default editing context menu, so a user whose
// copy/paste keyboard shortcuts are broken could not paste an API key at all.
// SecretInput (every API-key field) bakes the menu in; the Base URL inputs
// wire it per field. The menu is the shared useTextInputContextMenu — the
// same cut/copy/paste/select-all the cowork composer already had.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  deriveTextInputContextMenuState,
  TextInputContextMenuView,
} from '../src/renderer/components/ui/useTextInputContextMenu';
import { i18nService } from '../src/renderer/services/i18n';
import {
  captureClipboardEdit,
  restoreClipboardMenuFocus,
} from '../src/renderer/components/ui/pendingClipboardEdit';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSource = (...segments: string[]) => fs.readFileSync(path.join(projectRoot, ...segments), 'utf8');

test('API-key and Base URL inputs on the models settings page carry the editing context menu', () => {
  const settings = readSource('src', 'renderer', 'components', 'Settings.tsx');
  const secretInput = readSource('src', 'renderer', 'components', 'ui', 'SecretInput.tsx');

  // Every API-key field (provider / cerebellum form) gets the
  // menu through SecretInput itself.
  assert.match(secretInput, /useTextInputContextMenu\(\)/);
  assert.match(secretInput, /onContextMenu=\{contextMenu\.onContextMenu\}/);

  // The two Base URL inputs each own a menu instance (custom/template
  // providers edit Base URL through the shared provider field).
  assert.equal((settings.match(/useTextInputContextMenu\(\)/g) ?? []).length, 2);
  assert.match(settings, /onContextMenu=\{providerBaseUrlContextMenu\.onContextMenu\}/);
  assert.match(settings, /onContextMenu=\{cerebellumBaseUrlContextMenu\.onContextMenu\}/);
  assert.equal((settings.match(/BaseUrlContextMenu\.menu\}/g) ?? []).length, 2);
});

test('the menu offers localized cut/copy/paste/select-all in both languages', () => {
  const renderMenu = () => renderToStaticMarkup(
    <TextInputContextMenuView
      x={10}
      y={10}
      isMac
      derived={{ canCut: true, canCopy: true, canSelectAll: true }}
      onCut={() => {}}
      onCopy={() => {}}
      onPaste={() => {}}
      onSelectAll={() => {}}
    />,
  );
  const original = i18nService.getLanguage();
  try {
    i18nService.setLanguage('zh', { persist: false });
    for (const label of ['剪切', '复制', '粘贴', '全选']) {
      assert.ok(renderMenu().includes(label), `zh menu shows ${label}`);
    }
    i18nService.setLanguage('en', { persist: false });
    for (const label of ['Cut', 'Copy', 'Paste', 'Select All']) {
      assert.ok(renderMenu().includes(label), `en menu shows ${label}`);
    }
    assert.ok(renderMenu().includes('role="menu"'), 'the panel is an ARIA menu');
  } finally {
    i18nService.setLanguage(original, { persist: false });
  }
  assert.equal(i18nService.getLanguage(), original);
});

test('deriveTextInputContextMenuState gates cut/copy/select-all on selection, value, and disabled', () => {
  assert.deepEqual(
    deriveTextInputContextMenuState({ valueLength: 12, selectionStart: 3, selectionEnd: 7, disabled: false }),
    { canCut: true, canCopy: true, canSelectAll: true },
  );
  // No selection: copy/cut off, select-all still on.
  assert.deepEqual(
    deriveTextInputContextMenuState({ valueLength: 12, selectionStart: 5, selectionEnd: 5, disabled: false }),
    { canCut: false, canCopy: false, canSelectAll: true },
  );
  // Disabled input: copy stays available (read-only), cut and select-all off.
  assert.deepEqual(
    deriveTextInputContextMenuState({ valueLength: 12, selectionStart: 3, selectionEnd: 7, disabled: true }),
    { canCut: false, canCopy: true, canSelectAll: false },
  );
  // Empty input: nothing to select.
  assert.deepEqual(
    deriveTextInputContextMenuState({ valueLength: 0, selectionStart: 0, selectionEnd: 0, disabled: false }),
    { canCut: false, canCopy: false, canSelectAll: false },
  );
});

function focusedInput() {
  const ownerDocument = { activeElement: null as HTMLInputElement | null };
  const input = {
    value: 'abcdef', selectionStart: 1, selectionEnd: 4, isConnected: true,
    disabled: false, readOnly: false, ownerDocument,
  } as unknown as HTMLInputElement;
  ownerDocument.activeElement = input;
  return { input, ownerDocument };
}

test('a delayed cut or paste cannot replace a newer draft or selection', async () => {
  for (const replacement of ['', 'paste']) {
    const { input } = focusedInput();
    const canApply = captureClipboardEdit(input);
    const completion = Promise.resolve(replacement).then(text => {
      if (canApply(input)) input.value = input.value.slice(0, 1) + text + input.value.slice(4);
    });
    input.value = 'new draft';
    await completion;
    assert.equal(input.value, 'new draft');

    const current = captureClipboardEdit(input);
    assert.ok(current(input));
    input.selectionEnd = 6;
    assert.equal(current(input), false);
  }
});

test('clipboard edits stay with the original focused, editable control', () => {
  const { input, ownerDocument } = focusedInput();
  const canApply = captureClipboardEdit(input);
  assert.ok(canApply(input));
  assert.equal(canApply(null), false);
  assert.equal(canApply(focusedInput().input), false);
  input.disabled = true;
  assert.equal(canApply(input), false);
  input.disabled = false;
  input.readOnly = true;
  assert.equal(canApply(input), false);
  input.readOnly = false;
  ownerDocument.activeElement = null;
  assert.equal(canApply(input), false);
});

test('keyboard menu activation restores control focus before snapshotting and cowork composer handles CRLF drafts', () => {
  const { input, ownerDocument } = focusedInput();
  let focusedCount = 0;
  (input as unknown as { focus: () => void }).focus = () => {
    focusedCount += 1;
    ownerDocument.activeElement = input;
  };
  const menuItem = {} as HTMLElement;
  const menu = { contains: (node: Node | null) => node === (menuItem as unknown as Node) };
  ownerDocument.activeElement = menuItem as unknown as HTMLInputElement;
  restoreClipboardMenuFocus(input, menu);
  assert.equal(focusedCount, 1);
  assert.equal(ownerDocument.activeElement, input);
  assert.ok(captureClipboardEdit(input)(input));

  // Unrelated active element outside the menu is not forcibly overridden.
  const external = {} as HTMLInputElement;
  ownerDocument.activeElement = external;
  restoreClipboardMenuFocus(input, menu);
  assert.equal(focusedCount, 1);
  assert.equal(ownerDocument.activeElement, external);

  // CoworkPromptInput focuses on contextmenu, slices DOM value, and normalizes \r\n against textarea.value.
  const promptInput = readSource('src', 'renderer', 'components', 'cowork', 'CoworkPromptInput.tsx');
  assert.match(promptInput, /handleTextareaContextMenu[\s\S]*?textarea\.focus\(\)/);
  assert.match(promptInput, /restoreClipboardMenuFocus\(textarea, contextMenuRef\.current\)/);
  assert.match(promptInput, /draftFieldRef\.current\?\.get\(\) \?\? ''\)\.replace\(\/\\r\\n\?\/g, '\\n'\) === textarea\.value/);
  assert.match(promptInput, /const selectedText = textarea\.value\.slice\(start, end\)/);
});
