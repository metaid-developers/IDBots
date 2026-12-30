/** Navigation only. Never derive this from a title, tool input or a model response. */
export type CoworkSurface = 'conversation' | 'studio' | 'process';

export function coworkSurface(session?: {
  sessionType?: string | null;
  hiddenFromSessionList?: boolean;
  autoOrigin?: string | null;
  imChannel?: string | null;
  foldOverride?: string | null;
  followUpState?: string | null;
  followUpSource?: string | null;
} | null): CoworkSurface {
  if (!session || session.imChannel || session.sessionType === 'a2a') return 'conversation';
  if (session.sessionType === 'browser') return 'studio';
  if (!session.autoOrigin && session.sessionType !== 'longterm' && session.sessionType !== 'group_task') {
    return 'conversation';
  }
  // A live question has its own answer seat. It cannot make a hidden
  // supervisor into an interactive chat, even during a list refresh.
  if (session.hiddenFromSessionList) return 'process';
  if (session.foldOverride === 'out' || (session.followUpState === 'pending'
    && (session.followUpSource === 'manual' || session.followUpSource === 'ask_user'))) return 'conversation';
  return 'process';
}
