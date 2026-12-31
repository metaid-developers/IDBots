import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { composerPrefillConflict } from '../src/renderer/components/cowork/coworkComposerPrefill';
import { i18nService } from '../src/renderer/services/i18n';

test('a mobile quote can fill only a completely empty composer', () => {
  const previous = i18nService.getLanguage();
  try {
    for (const language of ['zh', 'en'] as const) {
      i18nService.setLanguage(language, { persist: false });
      assert.equal(composerPrefillConflict({ text: '', attachments: [], uploading: false }), null);
      for (const content of [{ text: 'unfinished' }, { text: ' ' }, { attachments: [{}] }, { uploading: true }]) {
        assert.match(composerPrefillConflict(content) ?? '', language === 'zh' ? /保留原草稿/ : /draft was kept/);
      }
    }
  } finally {
    i18nService.setLanguage(previous, { persist: false });
  }
});

test('mobile checks the opt-in flag before updating the voice mode, draft or focus', () => {
  const source = readFileSync(new URL('../src/mobile/app/screens/ChatScreen.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('const handleFocusInput =');
  const handler = source.slice(start, source.indexOf("window.addEventListener('cowork:focus-input'", start));
  assert.match(handler, /if \(detail\.onlyIfEmpty\) \{\s*const conflict = composerPrefillConflict\(\{ text: draft, attachments, uploading: chat\.isUploading \}\)/);
  const guard = handler.indexOf('showVoiceHint(conflict)');
  const stop = handler.indexOf('return;', guard);
  assert.ok(guard >= 0 && stop > guard);
  for (const update of ["setVoiceComposerMode('text')", 'chat.setDraft(detail.text)', 'textareaRef.current?.focus()']) {
    assert.ok(handler.indexOf(update) > stop, update);
  }
  assert.match(handler, /else if \(detail\?\.clear\) \{\s*(?:setVoiceHint\(null\);\s*)?chat\.setDraft\(''\)/);
});

test('successful prefill and explicit clear dismiss an earlier conflict hint', () => {
  const source = readFileSync(new URL('../src/mobile/app/screens/ChatScreen.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('const handleFocusInput =');
  const handler = source.slice(start, source.indexOf("window.addEventListener('cowork:focus-input'", start));
  const stop = handler.indexOf('return;', handler.indexOf('showVoiceHint(conflict)'));
  const clearHint = handler.indexOf('setVoiceHint(null)', stop);
  const updateDraft = handler.indexOf('chat.setDraft(detail.text)', stop);
  assert.ok(clearHint > stop && clearHint < updateDraft);
  assert.match(handler, /else if \(detail\?\.clear\) \{\s*setVoiceHint\(null\);\s*chat\.setDraft\(''\)/);
});
