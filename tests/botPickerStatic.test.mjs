import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Studio pins the Twin identity and searches chat history without changing
// the active conversation. Standalone BotPickerChip stays independent.

const repoRoot = path.resolve(import.meta.dirname, '..');

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

const panelSource = read('src/renderer/features/botBrowser/BotBrowserCoworkPanel.tsx');
const chipSource = read('src/renderer/features/botBrowser/BotPickerChip.tsx');
const badgeSource = read('src/renderer/features/botBrowser/CoworkSurfaceIdentityBadge.tsx');
const badgePureSource = read('src/renderer/features/botBrowser/surfaceIdentityBadge.ts');
const dismissSource = read('src/renderer/features/botBrowser/seatMenuDismiss.ts');
const resolverSource = read('src/renderer/services/coworkSessionStart.ts');
const managerSource = read('src/renderer/components/metabots/MetabotsManager.tsx');
const i18nSource = read('src/renderer/services/i18n.ts');

test('Studio panel pins exclusively to the Twin Bot and renders read-only identity badges', () => {
  assert.doesNotMatch(panelSource, /<BotPickerChip/, 'Studio conversation panel no longer mounts a multi-bot picker');
  assert.match(panelSource, /import CoworkSurfaceIdentityBadge from '\.\/CoworkSurfaceIdentityBadge';/);
  assert.match(panelSource, /import \{ resolveTwinOnlyMetabotId, studioInvitation \} from '\.\.\/\.\.\/services\/coworkSessionStart';/);
  assert.match(panelSource, /studioInvitation\(chipMetabot, currentSession\?\.metabotId\)/);
  assert.match(panelSource, /placeholder=\{i18nService\.t\(invitation\.placeholder\)\}/);
  assert.match(panelSource, /i18nService\.t\(invitation\.subtitle\)/);
  assert.match(panelSource, /resolveTwinOnlyMetabotId\(metabots\)/);
  assert.match(resolverSource, /export function resolveTwinOnlyMetabotId/);
  assert.match(resolverSource, /const twin = bots\.find\(\(bot\) => bot\.metabot_type === 'twin'\);/);
  assert.match(panelSource, /data-slot="cowork-draft-twin-identity"/);
  assert.match(panelSource, /identityAnchorEl && currentSession/);
  assert.match(panelSource, /metabotId=\{currentSession\.metabotId \?\? null\}/);
  assert.match(panelSource, /fallbackName=\{currentSession\.metabotName \?\? null\}/);
  assert.match(panelSource, /fallbackAvatar=\{currentSession\.metabotAvatar \?\? null\}/);
});

test('the Studio header keeps the Twin and actions in a single row', () => {
  const sidebarSource = read('src/renderer/components/Sidebar.tsx');
  assert.match(panelSource, /import \{ createPortal \} from 'react-dom';/);
  assert.match(panelSource, /cowork-header-identity-anchor/);
  const toolsSource = read('src/renderer/features/botBrowser/StudioComposerTools.tsx');
  assert.match(panelSource, /<StudioComposerTools\b[\s\S]*?folderButtonRef[\s\S]*?<\/StudioComposerTools>/);
  assert.match(toolsSource, /className="flex flex-wrap items-center justify-end gap-1 pb-1\.5"/);
  assert.match(toolsSource, /className="flex min-w-0 items-center gap-0\.5">\{children\}/);

  const headerStart = sidebarSource.indexOf('data-slot="studio-task-header"');
  assert.ok(headerStart > 0);
  const header = sidebarSource.slice(headerStart, sidebarSource.indexOf('<aside', headerStart));
  assert.match(header, /data-slot="cowork-header-identity-anchor"[^>]*min-w-0 flex-1/);
  assert.match(header, /studio-decision-queue-badge/);
  assert.match(header, /data-slot="cowork-toggle-history"/);
  assert.match(header, /aria-expanded=\{panelHistoryOpen\}/);
  assert.doesNotMatch(header, /onMouseEnter|onMouseLeave|onFocus|onBlur|onRename/);
  assert.doesNotMatch(sidebarSource, /studio-title-preview|CoworkSurfaceSessionName|studioTitlePreviewOpen|clearCurrentScreen|prepareDraft|cowork-new-session/);
  assert.doesNotMatch(badgeSource, /tabIndex=/);
});

test('Studio history panel stacks above the Twin welcome identity', () => {
  const historySource = read('src/renderer/features/botBrowser/CoworkHistoryPanel.tsx');
  assert.match(historySource, /data-slot="cowork-history-panel"[\s\S]*?\bz-30\b/);
});

test('Studio panel never mutates metabot_type or shows appointment toasts', () => {
  assert.doesNotMatch(panelSource, /appointTwinSeat/);
  assert.doesNotMatch(panelSource, /window\.electron\.metabot\.update/);
  assert.doesNotMatch(panelSource, /metabot_type: 'worker'/);
  assert.doesNotMatch(panelSource, /metabot_type: 'twin'/);
  assert.doesNotMatch(panelSource, /app:showToast/);
});

test('badge and standalone chip keep their clean component contracts', () => {
  assert.match(chipSource, /\{roster\.map\(\(metabot\) => \(/);
  assert.doesNotMatch(chipSource, /disabled=\{/, 'a pure selection never disables a roster row');
  assert.match(chipSource, /aria-selected=\{isSelected\}/);
  assert.doesNotMatch(chipSource, /live \? \(/, 'the chip has no live branch anymore');
  assert.match(badgeSource, /data-slot="cowork-surface-identity-badge"/);
  assert.match(badgeSource, /h-8 w-8 shrink-0 rounded-full/);
  assert.match(badgeSource, /gap-2/);
  assert.match(chipSource, /h-8 w-8 rounded-full/);
  assert.doesNotMatch(badgeSource, /<button/, 'the badge renders no click target');
  assert.doesNotMatch(badgeSource, /onClick=/, 'the badge owns no interaction');
  assert.match(badgePureSource, /export function resolveSurfaceIdentityBadge/);
  assert.match(chipSource, /import \{ bindSeatMenuOutsideDismiss \} from '\.\/seatMenuDismiss';/);
  assert.match(dismissSource, /addEventListener\('pointerdown', handlePointerDown, true\)/);
});

test('My Bots subscribes to the shared broadcast and refetches silently', () => {
  assert.match(
    managerSource,
    /import \{ dispatchMetabotsChanged, subscribeMetabotsChanged \} from '\.\.\/\.\.\/services\/metabotEvents';/,
  );
  assert.match(managerSource, /useEffect\(\(\) => subscribeMetabotsChanged/);
  assert.match(managerSource, /void loadList\(\{ silent: true \}\)/);
  assert.match(managerSource, /dispatchMetabotsChanged\(\{ metabotIds: \[editId\], reason: 'edit' \}\)/);
});

test('Studio single-stream and decision-queue copy exists in both locales and retired appointment copy stays gone', () => {
  for (const key of [
    'studioSweep',
    'studioSweepHint',
    'studioShowPrevious',
    'studioNewMessages',
    'studioClearScreen',
    'studioChatHistory',
    'studioDecisionQueueBadge',
    'studioDecisionPresentingBadge',
    'botInternetNeedsBot',
    'botInternetGoBotWorks',
  ]) {
    const occurrences = i18nSource.match(new RegExp(`${key}:`, 'g')) ?? [];
    assert.equal(occurrences.length, 2, `${key} must exist in zh and en`);
  }
  for (const key of [
    'botInternetTwinSeatTitle',
    'botInternetTwinSeatHint',
    'botInternetTwinSeatAppoint',
    'botInternetTwinSeatChip',
    'botInternetTwinSeatAppointed',
    'botInternetTwinSeatRollbackFailed',
    'botInternetNeedsTwin',
    'botInternetGoBotHome',
  ]) {
    const occurrences = i18nSource.match(new RegExp(`${key}:`, 'g')) ?? [];
    assert.equal(occurrences.length, 0, `${key} must be gone — the seat appointment is retired`);
  }
});
