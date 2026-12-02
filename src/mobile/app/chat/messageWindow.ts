/**
 * Progressive message windowing helpers for long mobile chat transcripts.
 *
 * A long session can hold 200+ messages in memory (and more after server-side
 * "Load earlier" pages). Mounting every Markdown/Twemoji bubble at once blocks
 * the mobile main thread when opening a chat or switching tabs.
 *
 * Rendering starts with the latest `INITIAL_RENDERED_MESSAGE_COUNT` messages
 * and expands upward in batches of `MESSAGE_WINDOW_STEP` as the user scrolls
 * near the top (or taps the older-messages button). Once expanded, pinning the
 * top boundary to `anchorId` prevents newly arriving bottom messages from
 * unmounting bubbles above the user's current reading position.
 */

export const INITIAL_RENDERED_MESSAGE_COUNT = 40;
export const MESSAGE_WINDOW_STEP = 40;
export const LOAD_OLDER_SCROLL_TOP_PX = 160;

export interface MessageWindowState {
  sessionKey: string;
  minCount: number;
  anchorId: string | null;
}

export interface ResolvedMessageWindow<T> {
  rendered: readonly T[];
  hiddenCount: number;
  startIndex: number;
}

export function createInitialMessageWindow(sessionKey: string): MessageWindowState {
  return {
    sessionKey,
    minCount: INITIAL_RENDERED_MESSAGE_COUNT,
    anchorId: null,
  };
}

export function resolveMessageWindow<T extends { id: string }>(
  messages: readonly T[],
  state: Pick<MessageWindowState, 'minCount' | 'anchorId'>,
): ResolvedMessageWindow<T> {
  const total = messages.length;
  const minCount = Math.max(INITIAL_RENDERED_MESSAGE_COUNT, state.minCount);
  if (total <= minCount && !state.anchorId) {
    return { rendered: messages, hiddenCount: 0, startIndex: 0 };
  }
  let startIndex = Math.max(0, total - minCount);
  if (state.anchorId) {
    const anchorIndex = messages.findIndex((msg) => msg.id === state.anchorId);
    if (anchorIndex >= 0 && anchorIndex < startIndex) {
      startIndex = anchorIndex;
    }
  }
  if (startIndex <= 0) {
    return { rendered: messages, hiddenCount: 0, startIndex: 0 };
  }
  return {
    rendered: messages.slice(startIndex),
    hiddenCount: startIndex,
    startIndex,
  };
}

export function expandMessageWindow<T extends { id: string }>(
  messages: readonly T[],
  state: MessageWindowState,
  step: number = MESSAGE_WINDOW_STEP,
): MessageWindowState {
  const current = resolveMessageWindow(messages, state);
  if (current.startIndex <= 0) return state;
  const nextStart = Math.max(0, current.startIndex - Math.max(1, step));
  return {
    sessionKey: state.sessionKey,
    minCount: Math.max(state.minCount, messages.length - nextStart),
    anchorId: messages[nextStart]?.id ?? null,
  };
}

export function shouldAutoExpandOlderWindow(
  scrollTop: number,
  hiddenCount: number,
  thresholdPx: number = LOAD_OLDER_SCROLL_TOP_PX,
): boolean {
  return hiddenCount > 0 && scrollTop <= thresholdPx;
}

export function computePrependScrollTop(
  prevScrollTop: number,
  prevScrollHeight: number,
  nextScrollHeight: number,
): number {
  const delta = Math.max(0, nextScrollHeight - prevScrollHeight);
  return Math.max(0, prevScrollTop + delta);
}
