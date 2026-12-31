export interface PanelAutoScrollMessageShape {
  id: string;
  content: string;
  metadata?: {
    isStreaming?: boolean;
  };
}

export const PANEL_AUTO_SCROLL_BOTTOM_THRESHOLD_PX = 96;

/**
 * Produces a compact follow-scroll signal for the Studio chat panel.
 *
 * - While streaming, tracks visible message count, the last message's length,
 *   and every active streaming message's length so incremental deltas always
 *   trigger a bottom follow even when `visibleMessages.length` stays constant.
 * - While idle, tracks only the tail message (`id` + full `content` +
 *   streaming flag). Prepending older history via `loadEarlierMessages` leaves
 *   the tail unchanged so reading earlier history never jumps back to bottom.
 */
export function buildPanelAutoScrollFollowSignal(
  visibleMessages: readonly PanelAutoScrollMessageShape[] | undefined,
  isStreaming: boolean,
): string {
  if (!visibleMessages || visibleMessages.length === 0) return '';
  const last = visibleMessages[visibleMessages.length - 1];
  if (!isStreaming) {
    return `${last.id}:${last.content}:${last.metadata?.isStreaming ? '1' : '0'}`;
  }
  const live = visibleMessages.filter((message) => message.metadata?.isStreaming);
  const source = live.length > 0 ? live : [last];
  const livePart = source.map((message) => `${message.id}:${message.content.length}`).join('|');
  return `${visibleMessages.length}:${last.id}:${last.content.length}|${livePart}`;
}

export interface PanelAutoScrollDecisionInput {
  shouldAutoScroll: boolean;
  isLoadingEarlier: boolean;
  sessionChanged: boolean;
  viewport: Pick<PanelScrollInteractionInput, 'scrollTop' | 'scrollHeight' | 'clientHeight'>;
  prevScrollTop: number;
}

// A DOM scroll can precede its event, and that event can precede the React
// render. Respect both the live viewport and the synchronous follow flag.
// Streaming only determines when to check, never whether to override a reader.
export function shouldPinPanelToBottomOnUpdate(input: PanelAutoScrollDecisionInput): boolean {
  if (input.sessionChanged) return true;
  if (input.isLoadingEarlier || !input.shouldAutoScroll) return false;
  const { viewport, prevScrollTop } = input;
  if (viewport.scrollTop >= prevScrollTop - 1) return true;
  return resolvePanelScrollInteraction({
    scrollTop: viewport.scrollTop,
    scrollHeight: viewport.scrollHeight,
    clientHeight: viewport.clientHeight,
    prevScrollTop,
    prevShouldAutoScroll: true,
  }).nextShouldAutoScroll;
}

export interface PanelScrollInteractionInput {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  prevScrollTop: number;
  prevShouldAutoScroll: boolean;
  // Only set while a reply is live and no return gesture is in progress.
  protectReading?: boolean;
}

export interface PanelScrollInteractionResult {
  distanceToBottom: number;
  nextShouldAutoScroll: boolean;
  nextShowScrollToBottom: boolean;
  nextScrollTop: number;
}

/**
 * Evaluates a user/viewport scroll event on the Studio transcript scroller.
 *
 * Increasing `scrollHeight` (content growth) or decreasing `clientHeight`
 * (bottom status bar mounting) increases `distanceToBottom` without `scrollTop`
 * decreasing; only an actual upward scroll (`scrollTop < prevScrollTop - 1`)
 * disengages auto-scroll when away from the bottom.
 */
export function resolvePanelScrollInteraction(
  input: PanelScrollInteractionInput,
): PanelScrollInteractionResult {
  const distanceToBottom = Math.max(0, input.scrollHeight - input.scrollTop - input.clientHeight);
  // A focus change can jump straight to the tail without a wheel/key
  // gesture. Do not let that single event mark a whole unread page as seen.
  // A normal approach to the bottom, including small scrolls, still follows.
  if (input.protectReading && !input.prevShouldAutoScroll && input.clientHeight > 0
      && distanceToBottom <= 1 && input.scrollTop - input.prevScrollTop > input.clientHeight) {
    return {
      distanceToBottom: distanceToBottom + input.scrollTop - input.prevScrollTop,
      nextShouldAutoScroll: false,
      nextShowScrollToBottom: true,
      nextScrollTop: input.prevScrollTop,
    };
  }
  let nextShouldAutoScroll = input.prevShouldAutoScroll;
  if (distanceToBottom <= PANEL_AUTO_SCROLL_BOTTOM_THRESHOLD_PX) {
    nextShouldAutoScroll = true;
  } else if (input.scrollTop < input.prevScrollTop - 1) {
    nextShouldAutoScroll = false;
  }
  return {
    distanceToBottom,
    nextShouldAutoScroll,
    nextShowScrollToBottom: !nextShouldAutoScroll && distanceToBottom > input.clientHeight,
    nextScrollTop: input.scrollTop,
  };
}

type TranscriptRow = { id: string; type: string; content: string };

// An empty assistant row is invisible until the first text arrives. Counting
// it as already read would lose the cue when the same ID receives its text.
export function panelReadingTail(rows: readonly TranscriptRow[]): string | undefined {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row.type !== 'assistant' || row.content.trim()) return row.id;
  }
}

// A prepended history page, a chapter divider or an in-place token update
// must not masquerade as a new reply while the owner is reading earlier text.
export function hasPanelReplyAfter(
  rows: readonly TranscriptRow[],
  tailId: string | undefined,
): boolean {
  if (!tailId) return false;
  let foundReply = false;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row.id === tailId) return foundReply;
    if (row.type === 'assistant' && row.content.trim()) foundReply = true;
  }
  return false;
}
