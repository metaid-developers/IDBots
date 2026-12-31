import type { PanelAutoScrollMessageShape } from './panelAutoScroll';

export type StudioSweep = { sessionId: string; afterId: string };

// Only settled rows belong above the fold. A streaming bubble can keep
// receiving text under the same ID even when the row count never changes.
export function createStudioSweep(
  sessionId: string | null,
  messages: readonly PanelAutoScrollMessageShape[],
  isStreaming: boolean,
): StudioSweep | null {
  const live = isStreaming ? messages.findIndex(row => row.metadata?.isStreaming) : -1;
  const last = messages[(live === -1 ? messages.length : live) - 1];
  return sessionId && last ? { sessionId, afterId: last.id } : null;
}

// Locate the fold in presentation order, including after loading older
// messages or inserting chapter dividers. Never use an absolute row count.
export function studioSweepIndex(
  sweep: StudioSweep | null,
  sessionId: string | null,
  messages: readonly { id: string }[],
): number {
  if (!sweep || sessionId !== sweep.sessionId) return 0;
  return messages.findIndex(row => row.id === sweep.afterId) + 1;
}
