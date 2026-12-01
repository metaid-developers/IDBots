import { test, expect } from './fixtures';

async function openAdvanced(page: import('@playwright/test').Page, botId = 1): Promise<void> {
  await page.goto('/app/');
  await page.getByRole('button', { name: 'Me', exact: true }).click();
  await page.getByTestId('me-entry-bots').click();
  await page.getByTestId(`bot-row-${botId}`).click();
  await expect(page.getByTestId('bot-tab-automation')).toHaveCount(0);
  await expect(page.getByTestId('bot-tab-other')).toHaveCount(0);
  await page.getByTestId('bot-tab-advanced').click();
  await expect(page.getByTestId('bot-automation-page')).toBeVisible();
  await expect(page.getByTestId('bot-balance-hint')).toBeVisible();
}

test.describe('Bot advanced tab and automation defaults', () => {
  test('experimental automation stays hidden, Surf defaults off, and daily report runs independently', async ({ page }) => {
    await openAdvanced(page);
    await expect(page.getByRole('switch', { name: 'Allow experimental automation' })).toHaveCount(0);
    await expect(page.getByRole('switch', { name: 'Surf before dreaming' })).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByRole('switch', { name: 'Enable daily report' })).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByRole('switch', { name: 'Enable daily report' })).toBeEnabled();

    await page.getByRole('switch', { name: 'Surf before dreaming' }).click();
    await expect(page.getByRole('switch', { name: 'Surf before dreaming' })).toHaveAttribute('aria-checked', 'true');
    await page.getByLabel('Creations per run').fill('7');
    await page.getByLabel('Interactions per run').click();
    await page.getByLabel('Creation mode').selectOption('off');
    await page.getByLabel('Report time').selectOption('9');
    await page.getByRole('switch', { name: 'Enable daily report' }).click();
    await expect(page.getByRole('switch', { name: 'Enable daily report' })).toHaveAttribute('aria-checked', 'true');

    await page.reload();
    await page.getByRole('button', { name: 'Me', exact: true }).click();
    await page.getByTestId('me-entry-bots').click();
    await page.getByTestId('bot-row-1').click();
    await page.getByTestId('bot-tab-advanced').click();
    await expect(page.getByRole('switch', { name: 'Surf before dreaming' })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByLabel('Creations per run')).toHaveValue('7');
    await expect(page.getByLabel('Creation mode')).toHaveValue('off');
    await expect(page.getByLabel('Report time')).toHaveValue('9');
    await expect(page.getByRole('switch', { name: 'Enable daily report' })).toHaveAttribute('aria-checked', 'true');

    await page.getByTestId('bot-daily-run-now').click();
    await expect(page.getByTestId('chat-header-title')).toContainText('Daily report');
    await expect(page.getByText('Daily briefing: tasks completed, one decision needs review.')).toBeVisible();
  });

  test('Surf starts once and publishes a readable completion report', async ({ page }) => {
    await openAdvanced(page);
    await page.getByTestId('bot-surf-run-now').click();
    await expect(page.getByTestId('bot-surf-run-now')).toBeDisabled();
    await expect(page.getByTestId('surf-run-mock-surf-2')).toBeVisible();
    await expect(page.getByTestId('surf-run-mock-surf-2')).toContainText('Completed');
    await page.getByTestId('surf-run-mock-surf-2').click();
    await expect(page.getByText('Reviewed fresh MetaWeb activity and saved the useful findings.')).toBeVisible();
  });

  test('a Surf notification opens the Advanced tab report and bottom tabs or Back switch cleanly without sticking', async ({ page }) => {
    await openAdvanced(page);
    await page.getByTestId('bot-surf-run-now').click();
    await expect(page.getByTestId('surf-run-mock-surf-2')).toContainText('Completed');

    await page.getByRole('button', { name: 'Chat', exact: true }).click();
    await page.getByTestId('notification-bell').click();
    await page.getByTestId('notification-surf:mock-surf-2').click();
    await expect(page.getByTestId('me-page-bot-edit')).toBeVisible();
    await expect(page.getByTestId('bot-tab-advanced')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('bot-automation-page')).toBeVisible();
    expect(page.url()).toContain('/app/bots/1/automation');
    expect(page.url()).toContain('runId=mock-surf-2');
    await expect(page.getByTestId('surf-run-mock-surf-2')).toHaveJSProperty('open', true);

    // Regression: switching bottom tabs from notification-opened BotEditPage must never bounce back to Me.
    await page.getByTestId('mobile-tab-chat').click();
    await expect(page.getByTestId('notification-bell')).toBeVisible();
    await expect(page.getByTestId('me-page-bot-edit')).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe('/app/');

    await page.getByTestId('mobile-tab-tasks').click();
    await expect(page.getByTestId('mobile-tab-tasks')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('me-page-bot-edit')).toHaveCount(0);

    await page.getByTestId('mobile-tab-browser').click();
    await expect(page.getByTestId('mobile-tab-browser')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('me-page-bot-edit')).toHaveCount(0);

    await page.getByTestId('mobile-tab-me').click();
    await expect(page.getByTestId('me-primary-page')).toBeVisible();
    await expect(page.getByTestId('me-page-bot-edit')).toHaveCount(0);

    // Also verify top-bar Back from notification-opened BotEditPage exits cleanly without reopening.
    await page.getByTestId('mobile-tab-chat').click();
    await page.getByTestId('notification-bell').click();
    await page.getByTestId('notification-filter-all').click();
    await page.getByTestId('notification-surf:mock-surf-2').click();
    await expect(page.getByTestId('me-page-bot-edit')).toBeVisible();
    await page.getByTestId('me-secondary-back').click();
    await expect(page.getByTestId('me-primary-page')).toBeVisible();
    await expect(page.getByTestId('me-page-bot-edit')).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe('/app/');
  });

  test('Bot enable state persists on the Advanced tab', async ({ page }) => {
    await openAdvanced(page, 2);
    await page.getByRole('switch', { name: 'Enabled', exact: true }).click();
    await expect(page.getByRole('switch', { name: 'Disabled', exact: true })).toHaveAttribute('aria-checked', 'false');
    await page.reload();
    await page.getByRole('button', { name: 'Me', exact: true }).click();
    await page.getByTestId('me-entry-bots').click();
    await page.getByTestId('bot-row-2').click();
    await page.getByTestId('bot-tab-advanced').click();
    await expect(page.getByRole('switch', { name: 'Disabled', exact: true })).toHaveAttribute('aria-checked', 'false');
    await page.getByRole('switch', { name: 'Disabled', exact: true }).click();
    await expect(page.getByRole('switch', { name: 'Enabled', exact: true })).toHaveAttribute('aria-checked', 'true');
  });
});
