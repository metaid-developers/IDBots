// Run with node tests/harness/studioPickerKeyboard.mjs on a machine with Playwright Chromium.
// This exercises DOM focus after React removes the button that opened a submenu.
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { build } from 'vite';

const entry = 'virtual:studio-picker-check';
const result = await build({
  configFile: false,
  logLevel: 'error',
  plugins: [{
    name: 'studio-picker-check',
    resolveId: id => id === entry ? '\0' + entry : null,
    load: id => id === '\0' + entry ? `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import ModelEffortPicker from '/src/renderer/components/ModelEffortPicker';
      import { configService } from '/src/renderer/services/config';
      configService.getConfig = () => ({
        providers: { ollama: { enabled: true, models: [{ id: 'demo', name: 'Demo' }] } }
      });
      window.outsideEscapes = 0;
      document.addEventListener('keydown', e => {
        if (e.key === 'Escape') window.outsideEscapes++;
      });
      createRoot(document.body.firstElementChild).render(React.createElement(ModelEffortPicker, {
        id: 'picker', compact: true, value: { modelId: 'demo', providerKey: 'ollama', effort: null },
        onChange: () => { throw new Error('Navigation must not change the selection'); }
      }));
    ` : null,
  }],
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    write: false,
    rollupOptions: { input: entry, output: { format: 'iife', inlineDynamicImports: true } },
  },
});
const code = result.output.find(item => item.type === 'chunk').code;
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ offline: true });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://picker.invalid/', route =>
    route.fulfill({ contentType: 'text/html', body: '<main></main>' }));
  await page.goto('https://picker.invalid/');
  await page.addScriptTag({ content: code });
  assert.deepEqual(errors, []);
  const trigger = page.locator('#picker');
  const focused = element => element.evaluate(el => el === document.activeElement);
  for (const [row, tabs] of [['root', 0], ['model', 1], ['effort', 2]]) {
    await trigger.focus();
    await page.keyboard.press('Enter');
    assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
    if (tabs) {
      for (let i = 0; i < tabs; i++) await page.keyboard.press('Tab');
      await page.keyboard.press('Enter');
      const back = page.locator('[data-picker-row="back"]');
      assert.ok(await focused(back), row);
      await page.keyboard.press('Enter');
      assert.ok(await focused(page.locator('[data-picker-row="' + row + '"]')), row);
      await page.keyboard.press('Enter');
    }
    await page.keyboard.press('Escape');
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false', row);
    assert.ok(await focused(trigger), row);
  }
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => window.outsideEscapes), 1);
  assert.deepEqual(errors, []);
  console.log('Studio picker focus and Escape passed');
} finally {
  await browser.close();
}
