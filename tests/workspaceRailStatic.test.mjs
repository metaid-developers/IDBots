import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

// Three-column shell, slice 1: left icon rail | middle column | right column.
// These guards pin the skeleton itself (the container split), not the content
// that each column happens to render — that is what the other static suites
// already cover.

const repoRoot = path.resolve(import.meta.dirname, '..');

function read(relativePath) {
  // Windows checkouts are CRLF; the LF-anchored assertions below are written
  // against the LF canonical form (SOP §11.9).
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8').replace(/\r\n/g, '\n');
}

const appSource = read('src/renderer/App.tsx');
const railSource = read('src/renderer/components/layout/WorkspaceRail.tsx');
const sidebarSource = read('src/renderer/components/Sidebar.tsx');
const homeSidebarSource = read('src/renderer/components/HomeSidebar.tsx');
const navigationSource = read('src/renderer/components/sidebar/sidebarNavigation.js');

test('App lays the shell out as four tracks: rail | mid column | handle | right column', () => {
  assert.match(appSource, /data-slot="app-three-column-shell"/);
  assert.match(appSource, /className="grid min-h-0 min-w-0 flex-1"/);
  // 64 px rail, the user-resizable middle track, the 4px boundary handle, the
  // right column. Collapsed: the middle track goes to 0 but the handle keeps
  // its 4px track — it carries the ONE panel toggle in both states.
  // (Bot Home degrades this SAME container: the rail track is 0 and the
  // restored HomeSidebar takes track 1 — see homeFaceLayering.test.mjs.)
  assert.match(appSource, /'64px 0px 4px minmax\(0, 1fr\)'/);
  assert.match(appSource, /'64px auto 4px minmax\(0, 1fr\)'/);
  assert.match(appSource, /data-shell-face=\{showHomeSurface \? 'home' : 'browser'\}/);
  assert.match(appSource, /import WorkspaceRail from '\.\/components\/layout\/WorkspaceRail';/);
  // Anchor on the JSX element form (`<Sidebar` followed by whitespace), not a
  // bare prefix: the bare prefix also matches type annotations such as
  // `useRef<SidebarResizeSession | null>`, which made this ordering guard fail
  // for a reason that had nothing to do with column order.
  const railMount = appSource.indexOf('<WorkspaceRail');
  const sidebarMount = appSource.search(/<Sidebar\s/);
  assert.ok(railMount >= 0 && sidebarMount >= 0, 'both columns are mounted');
  assert.ok(
    railMount < sidebarMount,
    'the rail is the first column of the shell',
  );
});

test('the rail is an icon column inside the 48–64 px budget, shared by both surfaces', () => {
  assert.match(railSource, /export const WORKSPACE_RAIL_WIDTH_PX = 64;/);
  assert.match(railSource, /className="relative z-30 flex w-16 shrink-0 flex-col items-center/);
  // Both surfaces render entries in the same column; only the model differs.
  assert.match(railSource, /mode === 'browser' \? \(/);
  assert.match(railSource, /getRailInternetNavModel\(\{/);
  assert.match(railSource, /getRailHomeNavModel\(\{/);
});

test('rail entries are icon buttons with hover tooltips, Settings pinned to the bottom, NO ME badge', () => {
  // Activated panels own the same space as the floating tip.
  const hint = railSource.match(/<Tooltip\b[^>]*content=\{label\}[^>]*>/)?.[0] ?? '';
  assert.match(hint, /position="right"/);
  assert.match(hint, /delay=\{200\}/);
  assert.match(hint, /disabled=\{active\}/);
  assert.match(railSource, /data-slot="rail-item"/);
  // The label is the accessible name (the tooltip carries the visible text).
  assert.match(railSource, /aria-label=\{label\}/);
  // The lower block now includes all three centers. The old compact ME badge is
  // retired from this corner (owner 2026-11-09 10:05, D5): the standalone
  // user page is the ONE home of the ME credits panel. The update dot left
  // too (2026-11-16: it squeezed into the 64px column on the browser face) —
  // both faces now render it in their mid column's header, never the rail.
  const bottom = railSource.slice(railSource.indexOf('<div className="mt-auto'));
  assert.doesNotMatch(bottom, /updateBadge/);
  assert.match(bottom, /i18nService\.t\('settings'\)/);
  // Pin the JSX usage AND the import (a prose comment naming the retired
  // component is fine — the mount and the import must not come back).
  assert.doesNotMatch(railSource, /<MeBalanceBadge/);
  assert.doesNotMatch(railSource, /import MeBalanceBadge/);
});

test('the capture handler leaves every center to its own toggle, including same-center clicks', () => {
  const capture = railSource.slice(railSource.indexOf('const handleRailClick ='),railSource.indexOf('<aside'));
  const dismissal = capture.indexOf('activity.setMode(null)');
  assert.ok(dismissal > 0);
  for (const [id, mode] of [['tasks','task'],['notification','notification'],['process','process']]) {
    const start = railSource.indexOf(`<RailButton itemId="${id}"`);
    assert.ok(start >= 0);
    const entry = railSource.slice(start,railSource.indexOf('</RailButton>', start));
    assert.ok(entry.includes(`activity.toggle('${mode}')`), `${id} opens ${mode}`);
    assert.ok(capture.slice(0,dismissal).includes(`[data-rail-item="${id}"]`), `${id} bypasses dismissal`);
  }
});

test('the update badge rides BOTH faces mid-column headers, never the rail', () => {
  // The badge must sit BELOW the Studio/BotWorks band on both faces:
  // HomeSidebar renders it in the shared header's actions row, the browser
  // face's Sidebar renders it in the Studio task header's top-right row.
  // WorkspaceRail carries no updateBadge prop any more (its bottom block
  // squeezed the badge into the 64px icon column on the browser face).
  assert.doesNotMatch(railSource, /updateBadge\??:/);
  assert.match(homeSidebarSource, /updateBadge\?: React\.ReactNode;/);
  assert.match(sidebarSource, /updateBadge\?: React\.ReactNode;/);
  // App feeds the badge to the home face's records column and the browser
  // face's Sidebar — same collapsed guard shape as the other faces.
  assert.match(appSource, /updateBadge=\{isSidebarCollapsed \? null : updateBadge\}/);
  assert.equal(
    (appSource.match(/updateBadge=\{isSidebarCollapsed \? null : updateBadge\}/g) ?? []).length,
    2,
    'exactly the two mid-column mounts carry the collapsed-guard badge',
  );
  // Studio keeps the badge in the action cluster beside the Twin.
  assert.match(sidebarSource, /flex shrink-0 items-center gap-0\.5">\s*\{updateBadge\}/);
});

test('the rail top: lights strip, then the avatar slot on the band row; icons start below it (D-line final 2026-11-09)', () => {
  // Row 1 = the top reservation, three tiers: 42.375 px mac (08:27 baseline
  // ruling — the tray's visible top lands on the bot-home panel header
  // divider y=50.625); win32 + browser face 36 px (h-9, = the right column's
  // Windows title-bar strip, owner alignment ruling 2026-11-17); 12 px
  // everywhere else.
  assert.match(railSource, /const isWindowsBrowserFace = window\.electron\.platform === 'win32' && mode === 'browser';/);
  assert.match(railSource, /isMac \? 'h-\[42\.375px\]' : isWindowsBrowserFace \? 'h-9' : 'h-3'/);
  // Row 2 = the identity AVATAR slot (Mac-WeChat form): the SAME 52 px height
  // as the mid column's band row (BotBrowserModeSwitch surface-header-bar),
  // content centered — the slot's centerline is the band labels' centerline,
  // and the rail's centerline is the icon column's X.
  assert.match(railSource, /data-slot="workspace-rail-avatar-slot"/);
  assert.match(railSource, /className="flex h-\[52px\] w-full shrink-0 items-center justify-center"/);
  assert.match(railSource, /<UserProfileAvatarButton \/>/);
  // Row 3: the nav's 8 px top margin puts the first icon at 42.375 + 52 + 8 =
  // 102.375 px (darwin) / 36 + 52 + 8 = 96 px (win32 + browser face) — below
  // the avatar slot, never in the top cell.
  assert.match(railSource, /className="mt-2 flex min-h-0 w-full flex-1 flex-col items-center/);
  assert.equal(42.375 + 52 + 8, 102.375);
  assert.equal(36 + 52 + 8, 96);
});

test('Settings and ME moved out of the middle column into the rail', () => {
  // The old sidebar footer rendered both in this order; the rail owns them
  // now. HomeSidebar's 「⚙ 设置」 text row joined the exit (设置按钮共享化,
  // 总裁办侧栏微调批单 2026-11-09 12:23, superseding the 11:16 order that
  // kept it): the rail's bottom RailButton is the ONE shared settings entry
  // on BOTH faces — same component, same onShowSettings chain.
  assert.doesNotMatch(sidebarSource, /MeBalanceBadge/);
  assert.doesNotMatch(sidebarSource, /onClick=\{\(\) => onShowSettings\(\)\}/);
  assert.doesNotMatch(homeSidebarSource, /MeBalanceBadge/);
  // Code form only (prop decl or JSX pass-through) — prose comments naming
  // the consolidation are fine and must not trip this pin.
  assert.doesNotMatch(homeSidebarSource, /onShowSettings\s*[:=]/);
  // The home branch's rail mount no longer opts out: no showSettings={false}
  // anywhere in App, and BOTH rail mounts ride the same handleShowSettings
  // chain.
  assert.doesNotMatch(appSource, /showSettings=\{false\}/);
  assert.equal(
    (appSource.match(/onShowSettings=\{\(\) => handleShowSettings\(\)\}/g) ?? []).length,
    2,
    'both faces' + ' rail mounts share the one settings chain',
  );
});

test('the Internet middle column keeps its two bodies (panel / record type)', () => {
  // Owner ruling 2026-11-08 14:22: Bot Home restored to two columns, Bot
  // Internet's three columns unchanged. Sidebar.tsx is that middle column; the
  // live Home list now lives in HomeSidebar.tsx (pinned there).
  assert.match(sidebarSource, /data-slot="workspace-mid-column"/);
  assert.match(sidebarSource, /<BotBrowserCoworkPanel\s+onShowSkills=\{onShowSkills\}/);
  // The record type is chosen in the left rail ONLY: the drawer that used to
  // sit above the list (and duplicated the rail) is gone, together with its
  // second copy of the three-type model.
  assert.doesNotMatch(sidebarSource, /getHomeSectionModel/);
  assert.doesNotMatch(sidebarSource, /data-slot="home-record-type"/);
  // The column renders the body of the type the rail picked, one body per type.
  for (const section of ['longTerm', 'groupTasks', 'records']) {
    assert.match(sidebarSource, new RegExp(`data-home-section="${section}"`));
  }
  // Records keep the existing session list component (container move only).
  assert.match(sidebarSource, /<CoworkSessionList/);
  assert.match(sidebarSource, /<UnifiedTaskList/);

  // The Home face renders its own three-column composition (rail | records
  // column | right column) — never this Internet mid column.
  assert.match(appSource, /\{showHomeSurface \? \(\s*<>\s*\{\/\*[\s\S]*?\*\/\}\s*<WorkspaceRail/);
  assert.doesNotMatch(sidebarSource, /data-slot="workspace-home-sidebar"/);
});

test('the Home face mounts the same rail; its records column carries no rail items', () => {
  // Three-column final ruling 2026-11-09: the rail is mounted EXACTLY TWICE —
  // once per face — and the home mount opens the home branch.
  assert.equal((appSource.match(/<WorkspaceRail/g) ?? []).length, 2);
  assert.ok(
    appSource.indexOf('{showHomeSurface ? (') < appSource.indexOf('<WorkspaceRail'),
    'the rail mount opens the home branch',
  );
  // The records column is NOT a rail: it renders no rail item markup and
  // behinds no rail model — its body is the records list under the shared
  // surface header.
  const homeSidebarSource = read('src/renderer/components/HomeSidebar.tsx');
  assert.match(homeSidebarSource, /data-slot="workspace-home-sidebar"/);
  assert.doesNotMatch(homeSidebarSource, /data-slot="rail-item"/);
  assert.doesNotMatch(homeSidebarSource, /getRailHomeNavModel/);
  assert.doesNotMatch(homeSidebarSource, /getSidebarPrimaryNavModel/);
});

test('the surface switcher sits in the mid column header — the rail top has no switcher', () => {
  // Owner ruling 2026-11-08 14:15: the switch left the 64 px rail so it can
  // show the current surface's NAME in a Codex-style capsule. The rail keeps
  // its top reservation (42.375 px macOS traffic lights; win32 + browser face
  // 36 px = the right column's Windows title-bar strip, owner alignment
  // ruling 2026-11-17) plus the identity avatar slot (owner D-line final
  // ruling 2026-11-09), and mounts no switcher.
  assert.doesNotMatch(railSource, /BotBrowserModeSwitch/);
  assert.doesNotMatch(railSource, /surface-switch-trigger/);
  assert.match(railSource, /isMac \? 'h-\[42\.375px\]' : isWindowsBrowserFace \? 'h-9' : 'h-3'/);
  assert.match(railSource, /className="mt-2 flex min-h-0 w-full flex-1 flex-col items-center/);

  assert.match(sidebarSource, /data-slot="mid-column-header"/);
  // The switcher rides the shared header bar below the traffic-light strip
  // (owner ruling 22:19: the same position on both faces).
  assert.match(sidebarSource, /data-slot="mid-column-header"[\s\S]{0,420}<BotBrowserModeSwitch/);
  assert.match(sidebarSource, /onSelectSurface: \(mode: BotBrowserSurfaceMode\) => void;/);
  // The header control chooses the SURFACE only — the record TYPE stays a
  // rail-only decision.
  assert.match(sidebarSource, /onSelectBrowser=\{\(\) => onSelectSurface\('browser'\)\}/);
  assert.match(sidebarSource, /onSelectHome=\{\(\) => onSelectSurface\('home'\)\}/);
  // App feeds the same two transitions the rail used to emit.
  assert.match(appSource, /onSelectSurface=\{\(mode\) => \{[\s\S]{0,200}openBrowserHome/);
});

test('the Co-Work face no longer introduces itself in either column', () => {
  // The NAME used to belong to the rail entry that opened the destination
  // (owner ruling 2026-11-08 14:15); that entry is retired as well (20:18), so
  // neither column restates it. The session window's two actions moved OUT of
  // the panel into the shared surface header bar (owner spec 21:31) — the
  // panel body now carries no action row at all.
  const panelSource = read('src/renderer/features/botBrowser/BotBrowserCoworkPanel.tsx');
  assert.doesNotMatch(panelSource, /botBrowserCoworkTitle/);
  // The action slots ride the shared header bar (owner ruling 22:19 keeps the
  // 21:31 bar structure); the records overlay itself keeps the baseline
  // restyle and has no second action row inside the panel.
  assert.match(sidebarSource, /data-slot="studio-sweep"/);
  assert.match(sidebarSource, /sweepRef=\{studioClearScreenRef\}/);
  assert.match(sidebarSource, /data-slot="cowork-toggle-history"/);
  assert.match(sidebarSource, /studioClearScreen/);
  assert.match(sidebarSource, /studioChatHistory/);
  assert.match(panelSource, /CoworkHistoryPanel/);
  assert.doesNotMatch(panelSource, /data-slot="cowork-panel-actions"/);

  // The right pane stays a REAL rendered branch (never `null`) — the card that
  // used to sit here (title + session counts + an "open the browser" button) is
  // gone, but the destination still resolves to a mounted pane.
  const cardStart = appSource.indexOf('const coworkLandingCard = (');
  const cardEnd = appSource.indexOf('const internetPaneKey');
  assert.ok(cardStart > 0 && cardEnd > cardStart, 'the landing branch still exists');
  const cardBlock = appSource.slice(cardStart, cardEnd);
  assert.match(cardBlock, /data-pane-empty="cowork"/);
  assert.doesNotMatch(cardBlock, /botBrowserCoworkTitle/);
  assert.doesNotMatch(cardBlock, /internetCoworkPane/);
  assert.match(appSource, /\) : \(\n {4}coworkLandingCard\n {2}\);/);
});

test('Studio has a single contact header with no editable session title or hover lane', () => {
  const start = sidebarSource.indexOf('data-slot="studio-task-header"');
  const header = sidebarSource.slice(start, sidebarSource.indexOf('<aside', start));
  assert.ok(start > 0);
  assert.match(header, /cowork-header-identity-anchor[\s\S]*cowork-toggle-history/);
  assert.doesNotMatch(header, /onRename|CoworkSurfaceSessionName|studio-title-preview/);
  assert.equal(header.split('cowork-toggle-history').length, 2);
});

test('the rail models are the single source of both surfaces’ entries', () => {
  assert.match(navigationSource, /export function getRailInternetNavModel/);
  assert.match(navigationSource, /export function getRailHomeNavModel/);
  assert.match(navigationSource, /export function getSurfaceMenuModel/);
  // Three visible internet destinations (the hidden Bot Hub slot stays
  // implemented) + four home destinations, one of which is the creation action
  // rather than a list. The Co-Work bubble entry is retired (owner ruling
  // 2026-11-08 20:18) — it is the surface's default face, not a rail row.
  for (const id of ['browser', 'tasks', 'metaapps', 'myBots', 'gigSquare']) {
    assert.ok(navigationSource.includes(`id: '${id}'`), `${id} is an internet destination`);
  }
  assert.doesNotMatch(navigationSource, /id: 'cowork'/);
  assert.doesNotMatch(navigationSource, /chatBubbles/);
  for (const id of ['newTask', 'longTerm', 'groupTasks', 'records']) {
    assert.ok(navigationSource.includes(`id: '${id}'`), `${id} is a Bot Home destination`);
  }
});

test('the Co-Work face is the Internet default branch, not a rail pane', () => {
  const typesSource = read('src/renderer/features/botBrowser/types.ts');
  assert.match(typesSource, /export type BotInternetPane = 'browser' \| 'tasks' \| 'gigSquare' \| 'metaapps' \| 'myBots';/);
  assert.match(typesSource, /export type BotHomeSection = 'longTerm' \| 'groupTasks' \| 'records';/);
  // Slice-1 fix: the destination is resolved through the shared table instead
  // of an inline pane literal, so the completeness guard can see every branch.
  assert.match(appSource, /const internetPaneKey = resolveInternetPaneRenderer\(botBrowserShell\.internetPane\);/);
  assert.match(appSource, /const coworkLandingCard = \(/);
  // 20:18 ruling: the Co-Work mapping is consolidated into the DEFAULT branch.
  // `cowork` must not come back as a pane row, and the card must stay the
  // fallback (a real rendered branch, never `null`).
  const destinationsSource = read('src/renderer/components/layout/workspaceDestinations.js');
  assert.doesNotMatch(destinationsSource, /cowork: 'coworkLanding'/);
  assert.match(destinationsSource, /INTERNET_PANE_FALLBACK_RENDERER = 'coworkLanding'/);
  assert.match(destinationsSource, /resolveInternetPaneRenderer\(pane\) \{\s*return INTERNET_PANE_RENDERERS\[pane\] \?\? INTERNET_PANE_FALLBACK_RENDERER;/);
});

test('the rail closes on its right edge with a 1px hairline (flat stroke, no shadow)', () => {
  // Flat-shape language v2 (owner ruling 2026-11-14, batch 2): the function
  // zone separates from the mid column by a 1px stroke on the rail's right
  // edge. Dark mode must use a literal alpha-capable color (white/10): the
  // claude border tokens resolve to var(--border-color), on which Tailwind
  // silently drops the /60 modifier — the full-strength #6b7280 rendered as
  // a bright white line against the #0b1323 rail (11-17 report). Light mode
  // keeps border-claude-border/60 (falls back to the full border color,
  // unchanged from the shipped look). Stroke ONLY: no elevation shadow
  // rides the rail container.
  const asideStart = railSource.indexOf('<aside');
  const asideEnd = railSource.indexOf('>', asideStart);
  const asideTag = railSource.slice(asideStart, asideEnd);
  assert.match(asideTag, /border-r border-claude-border\/60 dark:border-white\/10/);
  assert.doesNotMatch(asideTag, /dark:border-claude-darkBorder/);
  assert.ok(!asideTag.includes('shadow'), 'the rail divider is stroke-only: no shadow classes');
});
