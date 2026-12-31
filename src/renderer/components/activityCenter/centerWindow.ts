import type { CenterMode } from '../../types/activityCenter';

// A process opened from a task is one level deeper, even when the task
// itself was reached from a notification. Direct rail visits have no parent.
export function centerParent(mode: CenterMode | null, fromTask: boolean, fromFeed: boolean) {
  if (mode === 'process' && fromTask) return 'task';
  if ((mode === 'task' || mode === 'process') && fromFeed) return 'notification';
  return null;
}

export function escapeAction(mode: CenterMode, settings: boolean, expanded: boolean, hasParent: boolean) {
  if (mode === 'notification' && settings) return 'hide-settings';
  if (mode !== 'notification' && expanded) return 'restore';
  if (mode !== 'notification' && hasParent) return 'back';
  return 'close';
}

// Only handle the two boundaries. Leave ordinary navigation, including
// moving between inputs and buttons inside the panel, to the browser.
export function tabBoundary<T>(active: T | null, panel: T, controls: T[], reverse: boolean): T | null {
  const first = controls[0];
  const last = controls[controls.length - 1];
  if (!first || !last) return panel;
  if (active === panel || active === (reverse ? first : last)) return reverse ? last : first;
  return null;
}
