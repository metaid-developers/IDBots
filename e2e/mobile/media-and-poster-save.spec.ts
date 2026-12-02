import { test, expect } from './fixtures';

/**
 * End-to-end verification in real Chromium (Pixel 7) and WebKit (iPhone 14) for:
 *  1. 1-tap image save directly from single-image MobileMediaCard + responsive
 *     single-tap save (with in-flight lock and feedback) inside MediaViewer.
 *  2. Invite code poster "Save & Share" working cleanly in both plain web
 *     browsers (real PNG download + visible feedback inside the BottomSheet)
 *     and native Capacitor shells (upload -> fileSign -> adapter.saveMedia).
 */

interface NativeSaveCall {
  url: string;
  filename: string;
  mime: string;
  kind: string;
}

interface NativeStubState {
  saveCalls: NativeSaveCall[];
  shareCalls: Array<{ url: string; filename: string }>;
  haptics: string[];
  delayMs: number;
}

async function installNativeBridgeStub(
  page: import('@playwright/test').Page,
  options: { delayMs?: number } = {},
): Promise<void> {
  await page.addInitScript((delayMs: number) => {
    const state: NativeStubState = {
      saveCalls: [],
      shareCalls: [],
      haptics: [],
      delayMs,
    };
    (window as unknown as { __nativeStub?: NativeStubState }).__nativeStub = state;
    (window as unknown as { Capacitor?: { isNativePlatform: () => boolean } }).Capacitor = {
      isNativePlatform: () => true,
    };
    (window as unknown as { idbotsNative?: Record<string, unknown> }).idbotsNative = {
      nativeBridgeVersion: 1,
      platform: 'ios',
      getCapabilities: () => ({
        camera: false,
        photos: false,
        files: false,
        share: true,
        appState: false,
        backButton: false,
        externalUrls: false,
        secureScreen: false,
        updateChecks: false,
        pushNotifications: false,
        haptics: true,
        saveMedia: true,
      }),
      getAppVersion: () => ({ versionName: '1.1.4', versionCode: 114 }),
      saveMedia: async (input: NativeSaveCall) => {
        state.saveCalls.push(input);
        if (state.delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, state.delayMs));
        }
        return 'saved';
      },
      shareArtifact: async (input: { url: string; filename: string }) => {
        state.shareCalls.push(input);
        return 'shared';
      },
      triggerHaptic: (style?: string) => {
        state.haptics.push(style || 'light');
      },
    };
  }, options.delayMs ?? 0);
}

test.describe('mobile media card & invite poster save', () => {
  test('single-image media card saves in 1 tap and MediaViewer guards duplicate taps while saving', async ({ page }) => {
    await installNativeBridgeStub(page, { delayMs: 250 });
    await page.goto('/app/');

    const composer = page.getByTestId('chat-composer-input');
    await composer.fill('show media');
    await composer.press('Enter');

    // Wait for the full streamed media reply to settle before tapping the first card.
    await expect(page.getByText('That is the full media demo.')).toBeVisible({ timeout: 30_000 });
    const singleImageCard = page.locator('[data-mobile-media-card="true"]').first();
    await expect(singleImageCard).toBeVisible();
    const cardSaveBtn = singleImageCard.locator('[data-media-card-save="true"]').first();
    await cardSaveBtn.scrollIntoViewIfNeeded();
    await expect(cardSaveBtn).toBeVisible();

    // 1 tap directly on the card saves immediately via native saveMedia.
    await cardSaveBtn.click();
    await expect(singleImageCard.locator('[data-media-save-feedback="true"]')).toContainText('Saved to your gallery', {
      timeout: 10_000,
    });

    const afterCardSave = await page.evaluate(
      () => (window as unknown as { __nativeStub?: NativeStubState }).__nativeStub?.saveCalls ?? [],
    );
    expect(afterCardSave).toHaveLength(1);
    expect(afterCardSave[0].kind).toBe('image');
    expect(afterCardSave[0].url).toMatch(/^http:\/\/localhost:\d+\/files\//);

    // Open fullscreen viewer and verify single-tap save disables while in flight and shows feedback pill.
    await singleImageCard.locator('[data-media-image="true"]').first().click();
    const viewer = page.locator('[data-media-viewer="true"]');
    await expect(viewer).toBeVisible();

    const viewerSaveBtn = viewer.locator('[data-media-viewer-save="true"]');
    await viewerSaveBtn.click();
    // Rapid second tap while saving must be ignored because the button is disabled/locked.
    await expect(viewerSaveBtn).toBeDisabled();
    await expect(viewerSaveBtn).toContainText('Saving');
    await viewerSaveBtn.click({ force: true });

    await expect(viewer.locator('[data-media-save-feedback="true"]')).toContainText('Saved to your gallery', {
      timeout: 10_000,
    });

    const afterViewerSave = await page.evaluate(
      () => (window as unknown as { __nativeStub?: NativeStubState }).__nativeStub?.saveCalls ?? [],
    );
    expect(afterViewerSave).toHaveLength(2);
  });

  test('invite poster Save & Share triggers PNG download and shows visible feedback inside the poster sheet on Web', async ({ page }) => {
    await page.goto('/app/');
    await page.evaluate(() => {
      (window as unknown as { idbotsMobile?: { mock?: { setMeInviteScenario?: (s: string) => void } } })
        .idbotsMobile?.mock?.setMeInviteScenario?.('eligible_issued');
    });

    await page.getByTestId('mobile-tab-me').click();
    await page.getByTestId('me-entry-invite').click();
    await expect(page.getByTestId('invite-code-card')).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('invite-open-poster').click();
    await expect(page.getByTestId('invite-poster-sheet')).toBeVisible();

    // Wait for async QR + logo canvas paint at 2x DPR (512x736).
    await expect.poll(async () => page.getByTestId('invite-poster-canvas').evaluate((el) => {
      const c = el as HTMLCanvasElement;
      return `${c.width}x${c.height}`;
    })).toBe('512x736');

    // Capture anchor download (works identically in headless Chromium and WebKit).
    await page.evaluate(() => {
      const clicked: Array<{ href: string; download: string }> = [];
      (window as unknown as { __posterDownloads?: typeof clicked }).__posterDownloads = clicked;
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function clickSpy(this: HTMLAnchorElement) {
        if (this.download) {
          clicked.push({ href: this.href, download: this.download });
          return;
        }
        origClick.call(this);
      };
    });

    await page.getByTestId('invite-poster-save-share').click();

    // Feedback MUST be visible inside the open BottomSheet (not buried behind it).
    // WebKit (iPhone 14) supports Web Share with files ("System share sheet opened");
    // Chromium (Pixel 7) falls back to Object-URL PNG download ("Poster saved").
    const posterFeedback = page.getByTestId('invite-poster-feedback');
    await expect(posterFeedback).toBeVisible();
    const feedbackText = (await posterFeedback.textContent()) ?? '';
    expect(feedbackText).toMatch(/Poster saved|System share sheet opened/);

    if (feedbackText.includes('Poster saved')) {
      const downloads = await page.evaluate(
        () => (window as unknown as { __posterDownloads?: Array<{ href: string; download: string }> }).__posterDownloads ?? [],
      );
      expect(downloads).toHaveLength(1);
      expect(downloads[0].download).toMatch(/^idbots-invite-.*\.png$/);
      expect(downloads[0].href).toMatch(/^blob:/);
    }
  });

  test('invite poster Save & Share uploads, signs, and saves to Photos via native saveMedia bridge in Capacitor shells', async ({ page }) => {
    await installNativeBridgeStub(page, { delayMs: 80 });

    let uploadedBytes = 0;
    let uploadedFilename = '';
    let uploadedContentType = '';
    await page.route((url) => url.pathname === '/upload', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      uploadedFilename = url.searchParams.get('name') ?? '';
      uploadedContentType = req.headers()['content-type'] ?? '';
      const body = req.postDataBuffer();
      const headerLen = Number(req.headers()['content-length'] ?? '0');
      uploadedBytes = body ? body.length : (Number.isFinite(headerLen) ? headerLen : 0);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          path: '/data/workspace/media/land.jpg',
          size: uploadedBytes || 1024,
          mime: 'image/png',
        }),
      });
    });

    await page.goto('/app/');
    await page.evaluate(() => {
      (window as unknown as { idbotsMobile?: { mock?: { setMeInviteScenario?: (s: string) => void } } })
        .idbotsMobile?.mock?.setMeInviteScenario?.('eligible_issued');
    });

    await page.getByTestId('mobile-tab-me').click();
    await page.getByTestId('me-entry-invite').click();
    await expect(page.getByTestId('invite-code-card')).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('invite-open-poster').click();
    await expect(page.getByTestId('invite-poster-sheet')).toBeVisible();

    await expect.poll(async () => page.getByTestId('invite-poster-canvas').evaluate((el) => {
      const c = el as HTMLCanvasElement;
      return `${c.width}x${c.height}`;
    })).toBe('512x736');

    await page.getByTestId('invite-poster-save-share').click();
    const posterFeedback = page.getByTestId('invite-poster-feedback');
    await expect(posterFeedback).toBeVisible({ timeout: 10_000 });
    await expect(posterFeedback).toContainText('Poster saved to your gallery');

    expect(uploadedFilename).toMatch(/^idbots-invite-.*\.png$/);
    expect(uploadedContentType).toBe('image/png');
    // Chromium exposes XHR Blob bytes via postDataBuffer(); WebKit intercepts without postDataBuffer/content-length.
    if (uploadedBytes > 0) {
      expect(uploadedBytes).toBeGreaterThan(1000);
    }

    const saveCalls = await page.evaluate(
      () => (window as unknown as { __nativeStub?: NativeStubState }).__nativeStub?.saveCalls ?? [],
    );
    expect(saveCalls).toHaveLength(1);
    expect(saveCalls[0].mime).toBe('image/png');
    expect(saveCalls[0].kind).toBe('image');
    expect(saveCalls[0].filename).toMatch(/^idbots-invite-.*\.png$/);
    expect(saveCalls[0].url).toMatch(/^http:\/\/localhost:\d+\/files\//);
  });
});
