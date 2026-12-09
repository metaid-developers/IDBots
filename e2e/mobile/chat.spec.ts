import { test, expect, attachScreen, startNewChatViaPicker } from './fixtures';

/**
 * Chat tab (REQ-E-12): streamed reply, stop, the permission bottom sheet,
 * and the quota-exhausted card opening the recharge overlay.
 */

async function sendMessage(page: import('@playwright/test').Page, text: string): Promise<void> {
  const composer = page.getByTestId('chat-composer-input');
  await composer.fill(text);
  await composer.press('Enter');
  // The first paint can precede asynchronous session creation by a few
  // milliseconds; an Enter in that gap is intentionally ignored. Retry only
  // when the draft is still present rather than weakening every chat test.
  await page.waitForTimeout(250);
  if ((await composer.inputValue()) === text) {
    await composer.press('Enter');
  }
}

test.describe('chat', () => {
  test('streamed reply renders markdown', async ({ page }, testInfo) => {
    await page.goto('/app/');
    await sendMessage(page, 'hello');
    // The mock streams the canned reply token by token through the same
    // cowork:stream:* events the desktop renderer consumes.
    await expect(page.getByText('Every reply in this demo is streamed token by token')).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText('Mock bridge online.', { exact: true })).toBeVisible();
    await attachScreen(testInfo, page, 'chat-streamed-reply');
  });



  test('ft-orderbook-card streams into the native mobile card, not a code block', async ({ page }) => {
    await page.goto('/app/');
    await sendMessage(page, 'show the orderbook card');
    const card = page.locator('[data-ft-card="orderbook"]');
    await expect(card).toBeVisible({ timeout: 45_000 });
    await expect(card).toContainText('1,389 sat');
    await expect(card).toContainText('Buy');
    await expect(page.locator('code.language-ft-orderbook-card')).toHaveCount(0);
  });

  test('assistant markdown matches owner text metrics on iOS only', async ({ page }, testInfo) => {
    await page.goto('/app/');
    await sendMessage(page, 'hello');
    const assistant = page.locator('.twin-message-assistant .markdown-content').first();
    await expect(assistant).toBeVisible({ timeout: 30_000 });
    const user = page.getByTestId('chat-user-message').last();
    const metrics = await page.evaluate(() => {
      const a = document.querySelector('.twin-message-assistant .markdown-content');
      const u = document.querySelector('[data-testid="chat-user-message"]');
      if (!a || !u) return null;
      const as = getComputedStyle(a);
      const us = getComputedStyle(u);
      return { assistantFont: as.fontSize, assistantLine: as.lineHeight, userFont: us.fontSize, userLine: us.lineHeight };
    });
    expect(metrics).not.toBeNull();
    if (testInfo.project.name === 'iphone14') {
      expect(metrics!.assistantFont).toBe(metrics!.userFont);
      expect(metrics!.assistantLine).toBe(metrics!.userLine);
    } else {
      expect(metrics!.assistantFont).toBe('13px');
      expect(metrics!.assistantLine).toBe('18.75px');
      expect(metrics!.assistantFont).not.toBe(metrics!.userFont);
    }
  });

  test('iOS keyboard inset hides the tab bar and themes the viewport backing', async ({ page }, testInfo) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.addInitScript(() => {
      const listeners = new Set<(event?: Event) => void>();
      const viewport = {
        width: window.innerWidth,
        get height() { return Math.max(320, window.innerHeight - 300); },
        offsetTop: 0,
        offsetLeft: 0,
        scale: 1,
        addEventListener: (_type: string, listener: (event?: Event) => void) => listeners.add(listener),
        removeEventListener: (_type: string, listener: (event?: Event) => void) => listeners.delete(listener),
      };
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
    });
    await page.goto('/app/');
    await expect(page.getByTestId('chat-composer-input')).toBeVisible();
    await page.waitForFunction(() => document.documentElement.classList.contains('mobile-keyboard-open') || !document.documentElement.classList.contains('mobile-os-ios'));
    const state = await page.evaluate(() => {
      const composer = document.querySelector('.twin-composer-zone');
      const root = document.getElementById('root');
      return {
        ios: document.documentElement.classList.contains('mobile-os-ios'),
        keyboardClass: document.documentElement.classList.contains('mobile-keyboard-open'),
        tabbarCount: document.querySelectorAll('.twin-tabbar').length,
        paddingBottom: composer ? getComputedStyle(composer).paddingBottom : '',
        htmlBg: getComputedStyle(document.documentElement).backgroundColor,
        bodyBg: getComputedStyle(document.body).backgroundColor,
        rootBg: root ? getComputedStyle(root).backgroundColor : '',
      };
    });
    expect(state.htmlBg).toBe('rgb(17, 17, 18)');
    expect(state.bodyBg).toBe('rgb(17, 17, 18)');
    expect(state.rootBg).toBe('rgb(17, 17, 18)');
    if (testInfo.project.name === 'iphone14') {
      expect(state.ios).toBe(true);
      expect(state.keyboardClass).toBe(true);
      expect(state.tabbarCount).toBe(0);
      expect(state.paddingBottom).toBe('308px');
    } else {
      expect(state.ios).toBe(false);
      expect(state.keyboardClass).toBe(false);
      expect(state.tabbarCount).toBe(1);
    }
  });

  test('focused composer hides its placeholder and never gains a gold outline', async ({ page }) => {
    await page.goto('/app/');
    const composer = page.getByTestId('chat-composer-input');
    const wrapper = composer.locator('..');
    const borderBefore = await wrapper.evaluate((element) => getComputedStyle(element).borderColor);
    await composer.click();
    await expect(composer).toBeFocused();
    const placeholder = await composer.evaluate((element) => {
      const style = getComputedStyle(element, '::placeholder');
      return { color: style.color, opacity: style.opacity };
    });
    expect(placeholder.color).toBe('rgba(0, 0, 0, 0)');
    expect(placeholder.opacity).toBe('0');
    await expect(composer).toHaveCSS('outline-style', 'none');
    await expect(composer).toHaveCSS('box-shadow', 'none');
    expect(await wrapper.evaluate((element) => getComputedStyle(element).borderColor)).toBe(borderBefore);
  });

  test('chat links use a light gold color in dark mode', async ({ page }, testInfo) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto('/app/');
    await sendMessage(page, 'show artifacts');
    const link = page.getByRole('link', { name: 'chart.png', exact: true });
    await expect(link).toBeVisible({ timeout: 30_000 });
    await expect(link).toHaveCSS('color', 'rgb(255, 227, 110)');
    await attachScreen(testInfo, page, 'chat-link-dark-gold');
  });

  test('composer keeps a wide input, groups emoji under plus, and sends with Enter', async ({ page }, testInfo) => {
    await page.goto('/app/');
    const composer = page.getByTestId('chat-composer-input');
    await expect(composer).toBeVisible();
    expect(await composer.evaluate((element) => element.getBoundingClientRect().width)).toBeGreaterThan(220);
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toHaveCount(0);
    await expect(page.getByTestId('voice-btn-idle')).toBeVisible();

    await page.getByTestId('composer-plus').click();
    await expect(page.getByTestId('composer-action-sheet')).toBeVisible();
    await page.getByTestId('composer-action-emoji').click();
    await expect(page.locator('#mobile-chat-emoji-panel')).toBeVisible();
    await page.getByRole('option').first().click();
    await expect(composer).not.toHaveValue('');

    await composer.fill('first line');
    await composer.press('Shift+Enter');
    await composer.pressSequentially('second line');
    await expect(composer).toHaveValue('first line\nsecond line');
    await attachScreen(testInfo, page, 'chat-wide-composer');
    await composer.press('Enter');
    await expect(page.getByTestId('chat-user-message').last()).toHaveText('first line\nsecond line');
    await expect(composer).not.toBeFocused();
  });

  test('IME confirmation Enter stays in the composer instead of sending', async ({ page }) => {
    await page.goto('/app/');
    const composer = page.getByTestId('chat-composer-input');
    await composer.fill('正在输入');
    await composer.evaluate((element) => {
      element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    });
    await expect(composer).toHaveValue('正在输入');
    await expect(page.getByTestId('chat-user-message')).toHaveCount(0);
    await composer.press('Enter');
    await expect(page.getByTestId('chat-user-message').last()).toHaveText('正在输入');
  });

  test('stop aborts the in-flight stream', async ({ page }, testInfo) => {
    await page.goto('/app/');
    await sendMessage(page, 'hello');
    await page.getByRole('button', { name: 'Stop' }).click();
    await expect(page.getByTestId('chat-composer-input')).toBeVisible();
    await expect(page.getByText('Every reply in this demo is streamed token by token')).toBeHidden();
    await attachScreen(testInfo, page, 'chat-stopped');
  });

  test('permission request surfaces, answers, and completes the turn', async ({ page }, testInfo) => {
    await page.goto('/app/');
    await sendMessage(page, 'please run the permission demo');

    const dialog = page.getByRole('dialog', { name: 'Tool permission requested' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/write_file/).first()).toBeVisible();
    await attachScreen(testInfo, page, 'chat-permission-sheet');

    await page.getByRole('button', { name: 'Allow once' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('the write completed')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('tool-call-list')).toHaveCount(0);
    await attachScreen(testInfo, page, 'chat-permission-approved');
  });

  test('quota card opens the recharge overlay', async ({ page }, testInfo) => {
    await page.goto('/app/');
    await sendMessage(page, 'check my quota');

    const quotaCard = page.getByTestId('quota-card');
    await expect(quotaCard).toBeVisible({ timeout: 30_000 });
    await expect(quotaCard).toContainText('Not enough ME credits');
    await attachScreen(testInfo, page, 'chat-quota-card');

    await quotaCard.getByRole('button', { name: 'Top up or upgrade' }).click();
    await expect(page.getByRole('heading', { name: 'Choose a plan' })).toBeVisible();
    await attachScreen(testInfo, page, 'chat-recharge-overlay');

    await page.getByRole('button', { name: 'Close' }).click();
    await expect(quotaCard).toBeVisible();
  });

  test('dismissed error bubbles keep their dismissal marker after a reload', async ({ page }) => {
    await page.goto('/app/');
    await sendMessage(page, 'check my quota');
    await expect(page.getByTestId('error-bubble')).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('chat-error-dismiss').click();
    await expect(page.getByTestId('error-bubble')).toHaveCount(0);

    const dismissedIds = await page.evaluate(() => JSON.parse(
      localStorage.getItem('idbots.mobile.chat.dismissedErrors.v1') ?? '[]',
    ) as string[]);
    expect(dismissedIds).toHaveLength(1);
    await page.reload();
    const restoredIds = await page.evaluate(() => JSON.parse(
      localStorage.getItem('idbots.mobile.chat.dismissedErrors.v1') ?? '[]',
    ) as string[]);
    expect(restoredIds).toEqual(dismissedIds);
    await expect(page.getByTestId('error-bubble')).toHaveCount(0);
  });

  test('multiple attachments survive reload and enter the final prompt in order', async ({ page }, testInfo) => {
    await page.goto('/app/');
    await page.getByRole('button', { name: 'Sessions' }).click();
    await startNewChatViaPicker(page);
    await chooseFiles(page, [
      { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') },
      { name: 'report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('pdf') },
    ]);
    await expect(page.getByTestId('chat-attachment')).toHaveText(['notes.txt', 'report.pdf']);
    await page.getByPlaceholder('Type a message…').fill('compare documents');
    await page.reload();
    await expect(page.getByTestId('chat-attachment')).toHaveText(['notes.txt', 'report.pdf']);
    await expect(page.getByPlaceholder('Type a message…')).toHaveValue('compare documents');
    await page.getByTestId('chat-composer-input').press('Enter');
    await expect(page.getByTestId('chat-user-message').last()).toHaveText(
      'compare documents\n\nInput file: /data/workspace/uploads/mock-1-notes.txt\nInput file: /data/workspace/uploads/mock-2-report.pdf',
    );
    await expect(page.getByTestId('chat-attachments')).toHaveCount(0);
    await attachScreen(testInfo, page, 'chat-attachments-submitted');
  });

  test('attachment-only follow-up can steer a running turn', async ({ page }) => {
    await page.goto('/app/');
    await sendMessage(page, 'start work');
    await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
    await chooseFiles(page, [{ name: 'follow-up.txt', mimeType: 'text/plain', buffer: Buffer.from('follow up') }]);
    await expect(page.getByTestId('chat-attachment')).toHaveText('follow-up.txt');
    await page.getByTestId('chat-composer-input').press('Enter');
    await expect(page.getByTestId('chat-user-message').last()).toHaveText(
      'Input file: /data/workspace/uploads/mock-1-follow-up.txt',
    );
  });

  test('removed pending uploads stay removed and typed errors preserve the text draft', async ({ page }) => {
    await page.goto('/app/');
    await page.getByRole('button', { name: 'Sessions' }).click();
    await startNewChatViaPicker(page);
    await page.getByPlaceholder('Type a message…').fill('keep this draft');
    await chooseFiles(page, [{ name: 'fixture-slow.txt', mimeType: 'text/plain', buffer: Buffer.from('slow') }]);
    const pending = page.locator('[data-testid="chat-upload"][data-upload-status="uploading"]');
    await expect(pending).toHaveAttribute('data-upload-status', 'uploading');
    await page.getByRole('button', { name: 'Remove pending upload fixture-slow.txt' }).click();
    await expect(page.getByTestId('chat-upload')).toHaveCount(0);
    await expect(page.getByTestId('chat-attachment')).toHaveCount(0);

    await chooseFiles(page, [{ name: 'fixture-quota.txt', mimeType: 'text/plain', buffer: Buffer.from('quota') }]);
    await expect(page.getByRole('alert')).toContainText('Cloud storage is full');
    await expect(page.getByPlaceholder('Type a message…')).toHaveValue('keep this draft');
    await expect(page.getByTestId('chat-composer-input')).toBeEnabled();
  });

  test('image preview downloads real bytes and shares the signed URL without leaving chat', async ({ page }, testInfo) => {
    await openMockArtifact(page, 'chart.png');
    const image = page.getByTestId('artifact-image');
    await expect(image).toBeVisible();
    await expect.poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalWidth)).toBe(1);
    const src = await image.getAttribute('src');
    const response = await page.evaluate(async (url) => {
      const result = await fetch(url, { credentials: 'include' });
      return {
        type: result.headers.get('content-type'),
        disposition: result.headers.get('content-disposition'),
        bytes: Array.from(new Uint8Array(await result.arrayBuffer()).slice(0, 8)),
      };
    }, src);
    expect(response.type).toBe('image/png');
    expect(response.disposition).toContain('inline');
    expect(response.bytes).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    await attachScreen(testInfo, page, 'artifact-image-preview');

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('artifact-download').click(),
    ]);
    expect(download.suggestedFilename()).toBe('chart.png');
    const { readFileSync } = await import('node:fs');
    expect(Array.from(readFileSync(await download.path()).subarray(0, 8))).toEqual(response.bytes);

    await page.evaluate(() => {
      const host = window as unknown as { __sharedArtifactUrl?: string };
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        value: async (data: { url: string }) => { host.__sharedArtifactUrl = data.url; },
      });
    });
    await page.getByTestId('artifact-share').click();
    const downloadHref = await page.getByTestId('artifact-download').getAttribute('href');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __sharedArtifactUrl?: string }).__sharedArtifactUrl))
      .toBe(new URL(downloadHref, page.url()).toString());
    await page.getByPlaceholder('Type a message…').fill('continue working');
    await closeMockArtifact(page, 'chart.png');
    await expect(page.getByPlaceholder('Type a message…')).toHaveValue('continue working');
  });

  test('PDF preview uses the real inline document and keeps an open-new-tab fallback', async ({ page }, testInfo) => {
    await openMockArtifact(page, 'report.pdf');
    const frame = page.getByTestId('artifact-pdf');
    await expect(frame).toBeVisible();
    const src = await frame.getAttribute('src');
    const response = await page.evaluate(async (url) => {
      const result = await fetch(url, { credentials: 'include' });
      return {
        type: result.headers.get('content-type'),
        disposition: result.headers.get('content-disposition'),
        startsWithPdf: (await result.text()).startsWith('%PDF-'),
      };
    }, src);
    expect(response.type).toBe('application/pdf');
    expect(response.disposition).toContain('inline');
    expect(response.startsWithPdf).toBe(true);
    await expect(page.getByTestId('artifact-open-new-tab')).toHaveAttribute('target', '_blank');
    await attachScreen(testInfo, page, 'artifact-pdf-preview');
  });

  test('Markdown preview reads signed content and supports download and copy fallback', async ({ page }, testInfo) => {
    await openMockArtifact(page, 'notes.md');
    const preview = page.getByTestId('artifact-markdown');
    await expect(preview).toContainText('This Markdown came from the signed file.');
    await expect(preview).toContainText('Preview stays in chat.');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('artifact-download').click(),
    ]);
    expect(download.suggestedFilename()).toBe('notes.md');
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(await download.path(), 'utf8')).toContain('This **Markdown** came from the signed file.');

    await page.evaluate(() => {
      const host = window as unknown as { __copiedArtifactUrl?: string };
      Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (text: string) => { host.__copiedArtifactUrl = text; } },
      });
    });
    await page.getByTestId('artifact-share').click();
    await expect(page.getByRole('status').filter({ hasText: 'File link copied.' })).toBeVisible();
    const downloadHref = await page.getByTestId('artifact-download').getAttribute('href');
    expect(await page.evaluate(() => (window as unknown as { __copiedArtifactUrl?: string }).__copiedArtifactUrl))
      .toBe(new URL(downloadHref, page.url()).toString());
    await page.getByPlaceholder('Type a message…').fill('preserve this draft');
    await closeMockArtifact(page, 'notes.md');
    await expect(page.getByPlaceholder('Type a message…')).toHaveValue('preserve this draft');
    await attachScreen(testInfo, page, 'artifact-markdown-preview');
  });

  test('link refresh keeps the same preview and composer state', async ({ page }) => {
    await openMockArtifact(page, 'refresh.md');
    const download = page.getByTestId('artifact-download');
    const initialHref = await download.getAttribute('href');
    await expect.poll(() => download.getAttribute('href'), { timeout: 10_000 }).not.toBe(initialHref);
    await expect(page.getByRole('dialog', { name: 'refresh.md', exact: true })).toBeVisible();
    await expect(page.getByTestId('artifact-markdown')).toContainText('The preview remains open when this URL rotates.');
    await page.getByPlaceholder('Type a message…').fill('draft during refresh');
    await closeMockArtifact(page, 'refresh.md');
    await expect(page.getByPlaceholder('Type a message…')).toHaveValue('draft during refresh');
  });

  test('streaming in an overflowing transcript advances smoothly with monotonic auto-scroll and no downward drop', async ({ page }) => {
    await page.goto('/app/');
    // Fill the viewport with enough turns so the transcript overflows and scrolls.
    for (let i = 0; i < 4; i += 1) {
      await sendMessage(page, `turn ${i + 1}`);
      await expect(page.getByTestId('chat-composer-input')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0, { timeout: 30_000 });
    }

    const overflowAnchor = await page.locator('.twin-scroll').evaluate(
      (el) => getComputedStyle(el).overflowAnchor,
    );
    expect(overflowAnchor).toBe('none');

    // Sample scrollTop, scrollHeight, and active assistant text length every rAF.
    await page.evaluate(() => {
      const scroller = document.querySelector('.twin-scroll');
      if (!scroller) throw new Error('missing .twin-scroll');
      const samples: Array<{ scrollTop: number; scrollHeight: number; clientHeight: number; textLen: number }> = [];
      let active = true;
      (window as unknown as { __streamScrollMonitor?: { stop: () => typeof samples } }).__streamScrollMonitor = {
        stop: () => {
          active = false;
          return samples;
        },
      };
      const tick = () => {
        if (!active) return;
        const bubbles = document.querySelectorAll('.twin-message-assistant');
        const lastBubble = bubbles[bubbles.length - 1];
        samples.push({
          scrollTop: scroller.scrollTop,
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
          textLen: lastBubble ? (lastBubble.textContent?.length ?? 0) : 0,
        });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    await sendMessage(page, 'hello');
    await expect(page.getByText('Every reply in this demo is streamed token by token')).toHaveCount(5, {
      timeout: 30_000,
    });
    await expect(page.getByText('Every reply in this demo is streamed token by token').nth(4)).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0, { timeout: 30_000 });

    const samples = await page.evaluate(() => {
      const monitor = (window as unknown as { __streamScrollMonitor?: { stop: () => Array<{ scrollTop: number; scrollHeight: number; clientHeight: number; textLen: number }> } }).__streamScrollMonitor;
      return monitor ? monitor.stop() : [];
    });

    expect(samples.length).toBeGreaterThan(5);
    // Once the assistant bubble begins streaming (and before the final turn-phase indicator vanishes),
    // scrollTop must not drop backward while content is growing.
    let prevScrollTop = samples[0]!.scrollTop;
    let maxScrollHeight = samples[0]!.scrollHeight;
    const distinctLengths = new Set<number>();
    for (const sample of samples) {
      distinctLengths.add(sample.textLen);
      if (sample.scrollHeight >= maxScrollHeight) {
        expect(sample.scrollTop).toBeGreaterThanOrEqual(prevScrollTop - 1);
        maxScrollHeight = sample.scrollHeight;
      }
      prevScrollTop = sample.scrollTop;
    }
    expect(distinctLengths.size).toBeGreaterThan(4);
    const last = samples[samples.length - 1]!;
    expect(last.scrollHeight - last.clientHeight - last.scrollTop).toBeLessThanOrEqual(2);
  });
});

async function openMockArtifact(page: import('@playwright/test').Page, filename: string): Promise<void> {
  await page.goto('/app/');
  await sendMessage(page, 'show artifacts');
  const link = page.getByRole('link', { name: filename, exact: true });
  await expect(link).toBeVisible({ timeout: 30_000 });
  await link.click();
  await expect(page.getByRole('dialog', { name: filename, exact: true })).toBeVisible();
}

async function closeMockArtifact(page: import('@playwright/test').Page, filename: string): Promise<void> {
  await page.getByRole('button', { name: '✕', exact: true }).click();
  await expect(page.getByRole('dialog', { name: filename, exact: true })).toHaveCount(0);
}

async function chooseFiles(
  page: import('@playwright/test').Page,
  files: Array<{ name: string; mimeType: string; buffer: Buffer }>,
): Promise<void> {
  const chooserPromise = page.waitForEvent('filechooser');
  await page.getByTestId('composer-plus').click();
  await page.getByTestId('composer-action-attachment').click();
  const chooser = await chooserPromise;
  await chooser.setFiles(files);
}
