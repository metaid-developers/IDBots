import { test, expect, attachScreen } from './fixtures';

test.describe('mobile Agent Browser', () => {
  test('ABC mobile shell mounts, validates URIs, and preserves tabs across app navigation', async ({ page }, testInfo) => {
    await page.goto('/app/');
    await page.getByRole('button', { name: 'Browser', exact: true }).click();
    const frame = page.frameLocator('[data-testid="mobile-browser-frame"]');
    await expect(frame.locator('.browser-shell')).toBeVisible({ timeout: 30_000 });
    const address = frame.locator('.browser-address-form input');
    await expect(address).toBeVisible();
    await address.fill('');
    await address.pressSequentially('metaapp://bad');
    await expect(address).toHaveValue('metaapp://bad');
    await address.press('Enter');
    await expect(frame.getByText('Resolve failed')).toBeVisible({ timeout: 15_000 });
    await expect(frame.getByText('Resource not found.')).toBeVisible();
    await attachScreen(testInfo, page, 'mobile-browser-invalid-uri');

    await page.getByRole('button', { name: 'Chat', exact: true }).click();
    await page.getByRole('button', { name: 'Browser', exact: true }).click();
    await expect(address).toHaveValue('metaapp://bad');
  });


  test('iOS Capacitor client facts still render a non-blank Browser shell', async ({ page }, testInfo) => {
    await page.addInitScript(() => {
      window.Capacitor = { isNativePlatform: () => true };
    });
    await page.goto('/app/');
    const iosProject = testInfo.project.name === 'iphone14';
    if (iosProject) {
      await expect(page.locator('html')).toHaveClass(/mobile-os-ios/);
    } else {
      await expect(page.locator('html')).not.toHaveClass(/mobile-os-ios/);
    }
    const rootFontSize = await page.evaluate(() => getComputedStyle(document.documentElement).fontSize);
    expect(rootFontSize).toBe(iosProject ? '16px' : '15px');
    await page.getByRole('button', { name: 'Browser', exact: true }).click();
    const frameElement = page.getByTestId('mobile-browser-frame');
    await expect(frameElement).toBeVisible({ timeout: 30_000 });
    const box = await frameElement.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThan(200);
    const frame = page.frameLocator('[data-testid="mobile-browser-frame"]');
    await expect(frame.locator('.browser-shell')).toBeVisible({ timeout: 30_000 });
    await expect(frame.locator('.browser-address-form input')).toBeVisible();
    await expect(page.getByTestId('mobile-browser-surface')).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });
  });

  test('NFT pin links open in the integrated Browser tab', async ({ page }) => {
    await page.goto('/app/');
    await page.getByRole('button', { name: 'Me', exact: true }).click();
    await page.getByTestId('me-entry-nfts').click();
    await page.getByText('Genesis Seed').click();
    await page.getByTestId('nft-open-browser').click();
    const frame = page.frameLocator('[data-testid="mobile-browser-frame"]');
    await expect(frame.locator('.browser-shell')).toBeVisible({ timeout: 30_000 });
    await expect(frame.locator('.browser-address-form input')).toHaveValue(`pin://${'a'.repeat(64)}i0`);
  });

  test('real MetaApp renders inline instead of downloading @gateway', async ({ page }) => {
    const downloads: string[] = [];
    page.on('download', (download) => downloads.push(download.suggestedFilename()));
    await page.goto('/app/');
    await page.evaluate(() => {
      window.electron.userIdentity.get = async () => ({
        success: true,
        identity: { name: 'Gateway User', globalmetaid: 'idq1gatewayuser' },
      });
    });
    await page.getByRole('button', { name: 'Browser', exact: true }).click();
    const frame = page.frameLocator('[data-testid="mobile-browser-frame"]');
    await expect(frame.locator('.browser-shell')).toBeVisible({ timeout: 30_000 });
    const address = frame.locator('.browser-address-form input');
    const uri = 'metaapp://7072d9242b5bef351b440b81de35fd087415a48d73e2c2f56931b207d8429aebi0';
    await address.fill(uri);
    await expect(address).toHaveValue(uri);
    await address.press('Enter');
    await expect.poll(
      () => page.frames().some((candidate) => candidate.url().includes('/files/')),
      { timeout: 60_000 },
    ).toBe(true);
    const metaApp = page.frames().find((candidate) => candidate.url().includes('/files/'))!;
    await expect(metaApp.locator('body')).toContainText('人情世故指南');
    expect(downloads).toEqual([]);
  });

  test('MetaApp opened from chat can be exited with Back and its multi-page links stay inside the preview @gateway', async ({ page }) => {
    await page.goto('/app/');
    await page.getByRole('button', { name: 'Browser', exact: true }).click();
    const frame = page.frameLocator('[data-testid="mobile-browser-frame"]');
    await expect(frame.locator('.browser-shell')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('mobile-browser-surface')).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });
    const uri = 'metaapp://7072d9242b5bef351b440b81de35fd087415a48d73e2c2f56931b207d8429aebi0';
    // Same parent -> Browser message MobileBrowserScreen posts when a chat link
    // opens a URI in the Browser tab (newTab: true).
    await page.evaluate((target) => {
      const browserFrame = document.querySelector('[data-testid="mobile-browser-frame"]') as HTMLIFrameElement | null;
      browserFrame?.contentWindow?.postMessage(
        { source: 'idbots-browser-surface', type: 'open-uri', input: { uri: target, newTab: true } },
        '*',
      );
    }, uri);
    await expect(frame.locator('iframe.browser-html-frame')).toBeVisible({ timeout: 60_000 });
    await expect(frame.frameLocator('iframe.browser-html-frame').locator('body')).toContainText('人情世故指南', { timeout: 60_000 });

    // A tab opened directly at the MetaApp keeps the Browser start page as its
    // history origin, so Back exits the MetaApp instead of dead-ending on it.
    const back = frame.locator('[data-browser-back]');
    await expect(back).toBeEnabled();
    await back.click();
    await expect(frame.locator('.browser-welcome:visible')).toBeVisible({ timeout: 15_000 });

    // Reopen in the active tab; clicking a sibling HTML page resolves through
    // the mobile package-file endpoint instead of navigating to a 404.
    const address = frame.locator('.browser-address-form input');
    await address.fill(uri);
    await address.press('Enter');
    await expect(frame.locator('iframe.browser-html-frame')).toBeVisible({ timeout: 60_000 });
    const metaApp = frame.frameLocator('iframe.browser-html-frame');
    await expect(metaApp.locator('body')).toContainText('人情世故指南', { timeout: 60_000 });
    await metaApp.locator('a', { hasText: '完整阅读' }).first().click();
    await expect.poll(async () => {
      for (const candidate of page.frames()) {
        try {
          const body = await candidate.locator('body').innerText({ timeout: 800 });
          if (body.includes('目录') && body.includes('人情世故指南')) return true;
        } catch {
          // frame not ready yet
        }
      }
      return false;
    }, { timeout: 30_000 }).toBe(true);
  });
});
