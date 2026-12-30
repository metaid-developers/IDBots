import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SettingsPage, type DraftTab } from '../src/renderer/components/settings/SettingsPage';

function page(tab: string, drafts: DraftTab[] = []) {
  return renderToStaticMarkup(
    <SettingsPage tab={tab} pending={drafts.map(key => ({ key, label: key }))}
      reviewLabel="Review changes" onReview={assert.fail}
      editor={content => <form>{content}<button type="submit">Save</button></form>}>
      <input type="search" />
    </SettingsPage>
  );
}

test('management pages cannot implicitly submit the preferences when searching, even with cross-page drafts', () => {
  for (const tab of ['projects','archivedChats','im','skills','remoteAccess','traffic','coworkMemory','email','paramsConfig']) {
    assert.doesNotMatch(page(tab), /form|submit|Save|settings-footer/);
    const preview = page(tab, ['general','model']);
    assert.doesNotMatch(preview, /<form|submit|Save/);
    assert.match(preview, /Review changes.*type="button"[^>]*>general.*type="button"[^>]*>model/);
    assert.ok(preview.includes('type="search"'));
  }
});

test('only preference editors have a submitter, including when returning to a preview', () => {
  for (const tab of ['general','model','shortcuts','coworkSandbox']) {
    assert.match(page(tab, ['general']), /^<form>.*type="search".*type="submit".*<\/form>$/);
    assert.doesNotMatch(page(tab), /Review changes/);
  }
});
