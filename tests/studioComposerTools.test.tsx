import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StudioComposerTools } from '../src/renderer/features/botBrowser/StudioComposerTools';

function tools(localAcceptance: boolean | null, language: 'zh' | 'en') {
  return renderToStaticMarkup(
    <StudioComposerTools language={language} localAcceptance={localAcceptance} onToggle={() => {}}>
      <button type="button">Workspace</button>
    </StudioComposerTools>
  );
}

test('ineligible turns keep ordinary tools without offering Twin acceptance', () => {
  const html = tools(null, 'en');
  assert.match(html, /Workspace/);
  assert.doesNotMatch(html, /switch|Let Twin sign off|HTML/);
});

test('the one-turn switch delegates acceptance and explains its limited scope in both languages', () => {
  for (const language of ['zh', 'en'] as const) {
    for (const checked of [false, true]) {
      const html = tools(checked, language);
      const description = html.match(/aria-describedby="([^"]+)"/)?.[1];
      assert.ok(description && html.includes(`<p id="${description}"`));
      assert.ok(html.includes(`type="button" role="switch" aria-checked="${checked}"`));
      assert.match(html, language === 'zh' ? /授权 Twin 验收/ : /Let Twin sign off/);
      assert.match(html, language === 'zh'
        ? /仅本次新任务.*Twin 代你验收本地静态 HTML 终稿.*不含对外操作/
        : /this new task only.*Twin.*accept.*local static HTML report on your behalf.*No external actions/);
      assert.equal(html.includes('role="status"'), checked);
      assert.equal(html.includes('sr-only'), !checked);
    }
  }
});
