import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Studio transcript scrolling and shared adaptive composer contracts.

const repoRoot = path.resolve(import.meta.dirname, '..');

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

const panelSource = read('src/renderer/features/botBrowser/BotBrowserCoworkPanel.tsx');
const styles = read('src/renderer/index.css');
const composerSource = read('src/renderer/components/cowork/CoworkPromptInput.tsx');
const sessionDetailSource = read('src/renderer/components/cowork/CoworkSessionDetail.tsx');
const i18nSource = read('src/renderer/services/i18n.ts');

test('Studio uses one native scrollbar with no message previews or ticks', () => {
  assert.match(panelSource, /<div className="relative min-h-0 flex-1">/);
  assert.match(panelSource, /ref=\{listRef\}\s*onScroll=\{handleListScroll\}\s*className="studio-transcript h-full space-y-2\.5 overflow-y-auto overflow-x-hidden px-1 pb-2"/);
  assert.doesNotMatch(panelSource, /PanelMessageLocatorRail|buildPanelLocatorRows|onTickJump|panel-locator-preview|scrollbar-width:none/);
  assert.match(styles, /\.studio-transcript:hover::-webkit-scrollbar-thumb/);
  assert.match(styles, /\.studio-transcript::-webkit-scrollbar-thumb:hover/);
});

test('③ every PanelMessage root carries the measurable row id', () => {
  const hits = panelSource.match(/data-panel-message-id=\{message\.id\}/g) ?? [];
  assert.equal(hits.length, 6, 'user plain, user token-card segmented, assistant-mode, professional, failure-card and chapter-divider roots all tagged');
});

test('③ the transcript follows replies only while pinned and keeps bottom status outside the scroller', () => {
  // 2026-11-17 rework -> Studio streaming & bottom-status fix:
  // - Auto-scroll uses useLayoutEffect + buildPanelAutoScrollFollowSignal so
  //   in-place streaming delta growth (where visibleMessages.length does not
  //   change) and completion follow only while the reader remains pinned.
  // - ResizeObserver watches both the scroller and its inner content wrapper so
  //   async layout growth (images, markdown tables, token cards) and bottom
  //   status height changes stay pinned.
  // - resolvePanelScrollInteraction only disengages auto-scroll when the user
  //   actually scrolls UP (not when content grows downward), while loading
  //   earlier history opts out explicitly.
  // - data-slot="panel-bottom-status" lives outside the listRef scroller so
  //   AssistantActivityIndicator / PanelDelegationStatusRow stay pinned visible.
  assert.match(panelSource, /const autoScrollFollowSignal = useMemo\(\s*\n\s*\(\) => buildPanelAutoScrollFollowSignal\(visibleMessages, isStreaming\)/);
  assert.match(panelSource, /const followPanelUpdates = useCallback\([\s\S]*?shouldPinPanelToBottomOnUpdate\(\{[\s\S]*?prevScrollTop: lastScrollTopRef\.current,[\s\S]*?shouldAutoScroll: shouldAutoScrollRef\.current,[\s\S]*?isLoadingEarlier: isLoadingEarlierRef\.current,[\s\S]*?if \(shouldPin\) \{\s*pinListToBottom\(\);[\s\S]*?\}, \[pinListToBottom\]\);/);
  assert.match(panelSource, /useLayoutEffect\(\(\) => \{[\s\S]*?followPanelUpdates\(sessionChanged\);\s*\}, \[currentSession\?\.id, autoScrollFollowSignal, isStreaming, followPanelUpdates\]\);/);
  assert.match(panelSource, /new ResizeObserver\(\(\) => followPanelUpdates\(\)\);[\s\S]*?observer\.observe\(list\);[\s\S]*?observer\.observe\(content\);[\s\S]*?\}, \[followPanelUpdates\]\);/);
  assert.match(panelSource, /resolvePanelScrollInteraction\(/);
  assert.match(panelSource, /isLoadingEarlierRef\.current = true;\s*\n\s*shouldAutoScrollRef\.current = false;\s*\n\s*setIsLoadingEarlier\(true\);/);
  assert.match(panelSource, /const handleScrollToBottomClick = useCallback\(\(\) => \{\s*scrollRevision\.current\+\+;\s*pinListToBottom\(\);\s*\n\s*\}, \[pinListToBottom\]\);/);
  assert.match(panelSource, /data-slot="panel-bottom-status"/);
});

test('④ the composer textarea adapts: shrink, single-line hint, capped scroll', () => {
  // Small branch (office panel surface): the shrinkable flex item is the
  // textarea's wrapper, so narrow windows compress the input.
  assert.match(composerSource, /<div className="relative min-w-0 flex-1">/);
  // 2026-11-11 14:07 rework (supersedes the bare `overflow-y-auto` prefix
  // this pin carried): the class string opens with `overflow-x-hidden` so
  // the now-unwrapped transparent placeholder can never paint a horizontal
  // scrollbar (user text soft-wraps; only the placeholder could overflow).
  assert.match(composerSource, /'w-full peer resize-none overflow-x-hidden overflow-y-auto bg-transparent/);
  // Chromium paints no ellipsis on a textarea placeholder, so the visible
  // hint is an overlay div (`truncate` = real "…"); the native placeholder
  // stays for the accessible name but renders transparent. Both branches.
  // (Supersedes the adjacent `placeholder:text-transparent
  // dark:placeholder:text-transparent` adjacency pin: the nowrap clamp now
  // rides between them.)
  assert.match(composerSource, /placeholder:text-transparent placeholder:whitespace-nowrap dark:placeholder:text-transparent/);
  // 2026-11-11 14:07 rework, the empty-state height fix itself: Chromium
  // LAYS OUT the (transparent) placeholder, and a placeholder that wraps
  // at the narrow panel width inflated the EMPTY textarea's scrollHeight —
  // the mount-time auto-resize then wrote that height inline (48px instead
  // of the 24px floor), and the stale-height cache legitimately kept it
  // through the first keystroke. Clamping the placeholder to one line
  // makes it height-neutral in every mount form (probe-measured: panel
  // form empty auto-measure 48px → 24px; large forms keep 42/60 floors).
  // All three textarea class strings carry the clamp; both scrolling
  // textareas additionally clip the horizontal axis.
  const nowrapClamps = composerSource.match(/placeholder:whitespace-nowrap/g) ?? [];
  assert.equal(nowrapClamps.length, 3, 'textarea large + small + claim variants all clamp the placeholder to one line');
  const xHidden = composerSource.match(/overflow-x-hidden/g) ?? [];
  assert.equal(xHidden.length, 2, 'both scrolling textarea variants clip the horizontal axis');
  const overlays = composerSource.match(/data-slot="composer-hint-overlay"/g) ?? [];
  assert.equal(overlays.length, 2, 'large and small branches both carry the hint overlay');
  const gates = composerSource.match(/!composerFocused && !value\.trim\(\)/g) ?? [];
  assert.equal(gates.length, 2, 'overlay hidden while focused or while text is present');
  const focusWires = composerSource.match(/onFocus=\{\(\) => setComposerFocused\(true\)\}/g) ?? [];
  assert.equal(focusWires.length, 2, 'both textareas report focus to the overlay gate');
  // The native placeholder attribute remains on both textareas.
  const nativeHints = composerSource.match(/placeholder=\{effectivePlaceholder\}/g) ?? [];
  assert.equal(nativeHints.length, 2);
  // The JS height clamp (grow to cap, then internal scroll) is still wired.
  assert.match(composerSource, /composerTextareaHeight\(contentHeight, minHeight, maxHeight\)/);
});

test('④ attachments render as the original normal-flow strip (rail reverted)', () => {
  // Owner ruling 2026-11-11 00:58: after four layout iterations (external
  // bar → left column beside text → rail with pinned buttons) none matched
  // his mental image, so the attachment strip returns to its ORIGINAL
  // normal-flow spot above the input row with the pass #2 cap + internal
  // scroll. The caret centering from this pass STAYS. The rail forms are
  // pinned OUT so they cannot quietly regrow.
  assert.match(composerSource, /relative z-10 flex w-full max-h-24 flex-wrap gap-2 overflow-y-auto/);
  assert.doesNotMatch(composerSource, /composer-attachment-column/);
  assert.doesNotMatch(composerSource, /w-\[68px\]/);
  assert.doesNotMatch(composerSource, /flex items-stretch/);
  // The empty-state caret centering survives the revert.
  assert.match(composerSource, /const emptyPadY = isLarge && isEmptyComposer/);
  assert.match(composerSource, /style=\{isEmptyComposer \? \{ lineHeight: `\$\{minHeight\}px` \} : undefined\}/);
  assert.match(composerSource, /paddingTop: `\$\{emptyPadY\}px`/);
});

test('compat the shared composer surface contracts are unchanged', () => {
  // CoworkSessionDetail keeps its large + singleLine usage (read-only check).
  assert.match(sessionDetailSource, /size="large"/);
  assert.match(sessionDetailSource, /\bsingleLine\b/);
  // CoworkView keeps the large multi-line composer.
  const viewSource = read('src/renderer/components/cowork/CoworkView.tsx');
  assert.match(viewSource, /size="large"/);
});

test('the new-message cue and owner label have both translations', () => {
  assert.match(i18nSource, /studioNewMessages: '新消息'/);
  assert.match(i18nSource, /studioNewMessages: 'New messages'/);
  assert.match(i18nSource, /coworkOriginBadgeYou: '你'/);
  assert.match(i18nSource, /coworkOriginBadgeYou: 'You'/);
});

test('quote jump highlighting remains available in BotWorks', () => {
  assert.match(sessionDetailSource, /QUOTE_JUMP_HIGHLIGHT_CLASSES = \['ring-1', 'ring-claude-accent'\]/);
  assert.match(sessionDetailSource, /QUOTE_JUMP_HIGHLIGHT_MS = 2500/);
});
