// The browser has its own srcdoc and live theme. Use its color tokens rather
// than copying the host's theme once (the user may switch while a tab is open).
// Retain the native narrow-screen switcher, drag transitions and hit targets.
export const embeddedBrowserTabs = `<style data-idbots-embedded-tabs>
/* srcdoc has no host reset. The default body margin otherwise frames
   the entire browser and pushes its status bar below the visible pane. */
body:has(> [data-browser-shell]) { margin: 0; }
[data-browser-shell] {
  --workbench: #f5f7f9;
  --control-edge: color-mix(in srgb, var(--browser-text) 14%, transparent);
}
html[data-browser-resolved-theme="dark"] [data-browser-shell] { --workbench: #142030; }
@media (min-width: 769px) {
  [data-browser-shell].browser-shell,
  [data-browser-shell].browser-shell.has-inspector,
  [data-browser-shell].browser-shell.has-drawer {
    grid-template-rows: 36px auto auto minmax(0, 1fr) 32px;
  }
  [data-browser-shell] [data-browser-topbar].browser-topbar { padding: 2px 12px 8px; }
}
@media (max-width: 768px) {
  [data-browser-shell] [data-browser-topbar].browser-topbar { padding: 6px 8px; }
  [data-browser-shell] [data-browser-topbar] :is(.browser-tabs-panel, .browser-actor-panel) { top: 46px; }
}
[data-browser-shell] [data-browser-topbar].browser-topbar {
  background: var(--workbench);
  gap: 6px;
  border-bottom-color: var(--control-edge);
}
[data-browser-shell] [data-browser-topbar] .browser-nav { gap: 1px; }
/* Keep the native picker, session indicator, permission and bookmark states.
   Only the surrounding navigation buttons lose their always-on outlines. */
[data-browser-shell] [data-browser-topbar] .browser-icon-button {
  width: 32px;
  height: 32px;
  border-radius: 8px;
}
[data-browser-shell] [data-browser-topbar]
  :is(.browser-nav .browser-icon-button, .browser-menu-trigger, .browser-tabs-trigger,
    .browser-picker-toggle, .browser-bookmark-star):not(.is-active, [aria-pressed=true], [aria-expanded=true]) {
  border-color: transparent;
  background: transparent;
  box-shadow: none;
}
[data-browser-shell] [data-browser-topbar] .browser-icon-button:not(:disabled, .browser-auto-write-indicator, .browser-app-session-indicator, .is-active, [aria-pressed=true], [aria-expanded=true]):hover {
  background: var(--tab-hover);
}
[data-browser-shell] [data-browser-topbar] .browser-address-form {
  height: 32px;
  border-radius: 8px;
  border-color: var(--control-edge);
  background: var(--browser-surface);
  box-shadow: none;
  grid-template-columns: 30px minmax(0, 1fr) 30px;
}
[data-browser-shell] [data-browser-topbar] .browser-address-form:focus-within {
  border-color: var(--browser-accent);
  box-shadow: 0 0 0 2px var(--browser-accent-soft);
}
[data-browser-shell] [data-browser-topbar] .browser-address-form input { height: 30px; font-size: 12px; }
[data-browser-shell] [data-browser-topbar] .browser-address-form .browser-address-submit {
  height: 24px;
  width: 26px;
  border: 0;
  background: transparent;
}
[data-browser-shell] [data-browser-topbar] .browser-address-form .browser-address-submit:hover { background: var(--tab-hover); }
[data-browser-shell] [data-browser-topbar] :is(.browser-using-chip, .browser-resource-chip) {
  height: 32px;
  border-radius: 8px;
  gap: 6px;
  grid-template-columns: 24px minmax(0, 1fr) auto;
}
[data-browser-shell] [data-browser-topbar] :is(.browser-using-chip, .browser-resource-chip):not(:hover, [aria-expanded=true]) {
  border-color: var(--control-edge);
  background: transparent;
}
[data-browser-shell] [data-browser-topbar] :is(.browser-using-chip, .browser-resource-chip) .browser-chip-avatar {
  width: 24px;
  height: 24px;
  border-radius: 5px;
}
[data-browser-shell] [data-browser-topbar] .browser-chip-title { font-weight: 550; }
[data-browser-shell] {
  --tab-ink: color-mix(in srgb, var(--browser-muted) 82%, var(--browser-text));
  --tab-hover: color-mix(in srgb, var(--browser-text) 6%, transparent);
  --tab-selected: color-mix(in srgb, var(--browser-text) 9%, var(--browser-window));
  --tab-edge: color-mix(in srgb, var(--browser-text) 10%, transparent);
}
html[data-browser-resolved-theme="light"] [data-browser-shell] {
  --tab-selected: var(--browser-surface);
  --tab-edge: color-mix(in srgb, var(--browser-border-strong) 85%, transparent);
}
[data-browser-shell] > [data-browser-tabstrip].browser-tabstrip {
  background: var(--workbench);
  border: 0;
}
[data-browser-shell] > [data-browser-tabstrip] > .browser-tabstrip-brand { display: none; }
[data-browser-shell] [data-browser-tabs-container] {
  align-items: center;
  padding: 4px 12px;
  gap: 4px;
  scroll-padding-inline: 12px;
  overscroll-behavior-inline: contain;
}
[data-browser-shell] [data-browser-tabs-container] .browser-tab {
  /* A zero basis keeps every regular tab the same width even as the
     document title and the active tab's font weight change. */
  flex: 1 1 0px;
  min-width: 76px;
  max-width: 224px;
  container: page-tab / inline-size;
  height: 28px;
  margin: 0;
  padding: 0 4px 0 11px;
  gap: 8px;
  border-radius: 8px;
  border: 1px solid transparent;
  font-weight: 450;
  color: var(--tab-ink);
}
[data-browser-shell] [data-browser-tabs-container] .browser-tab.is-pinned {
  /* These text-only tabs need more than the size of a favicon. */
  flex: 0 0 80px;
  min-width: 0;
  padding-inline: 10px;
  background: var(--tab-hover);
}
[data-browser-shell] [data-browser-tabs-container] .browser-tab:hover {
  background: var(--tab-hover);
  color: var(--browser-text);
}
[data-browser-shell] [data-browser-tabs-container] .browser-tab.is-active,
[data-browser-shell] [data-browser-tabs-panel] .browser-tab-row.is-active {
  color: var(--browser-text);
  font-weight: 550;
  background: var(--tab-selected);
  box-shadow: inset 0 0 0 1px var(--tab-edge);
}
[data-browser-shell] [data-browser-tabs-container] .browser-tab.is-dragging {
  border-color: var(--browser-accent);
}
[data-browser-shell] [data-browser-tabs-container] .browser-tab-title {
  line-height: 18px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
[data-browser-shell] [data-browser-tabs-container] .browser-tab-close {
  width: 20px;
  height: 20px;
  border-radius: 5px;
}
@container page-tab (max-width: 96px) {
  /* Give the title its unused close slot on a crowded, inactive tab. */
  [data-browser-shell] .browser-tab:not(.is-active, :hover, :focus-within) .browser-tab-close {
    position: absolute;
    pointer-events: none;
  }
}
[data-browser-shell] [data-browser-tabs-container] .browser-tab-new {
  flex: none;
  margin: 0;
  width: 28px;
  height: 28px;
  border-radius: 7px;
}
[data-browser-shell] [data-browser-tabs-panel] .browser-tab-row { font-weight: 450; border-radius: 7px; }
[data-browser-shell] [data-browser-tabs-panel] .browser-tab-row-marker { color: var(--tab-ink); }
/* Same strokes for × and +. Retain the labelled native buttons and their
   drag cancellation. A border stays visible in forced-colors mode. */
[data-browser-shell] :is([data-browser-tabs-container], [data-browser-tabs-panel])
  :is(.browser-tab-close, .browser-tab-row-close, .browser-tab-new) {
  position: relative;
  padding: 0;
  font-size: 0;
  color: var(--tab-ink);
  &.browser-tab-new { --tab-angle: 0deg; --tab-stroke: 12px; }
  &:is(:hover, :focus-visible) {
    background: color-mix(in srgb, var(--browser-text) 10%, transparent);
    color: var(--browser-text);
    opacity: 1;
  }
  &::before, &::after {
    content: '';
    position: absolute;
    inset: 0;
    margin: auto;
    width: var(--tab-stroke, 11px);
    height: 0;
    border-top: 1.5px solid currentColor;
    transform: rotate(var(--tab-angle, 45deg));
    pointer-events: none;
  }
  &::after { transform: rotate(calc(var(--tab-angle, 45deg) + 90deg)); }
}
@media (forced-colors: active) {
  [data-browser-shell] :is([data-browser-tabs-container], [data-browser-tabs-panel]) .is-active {
    outline: 2px solid Highlight;
    outline-offset: -2px;
  }
}
</style>`;
