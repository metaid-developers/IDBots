import type { ActivityProcess } from '../../types/activityCenter';
import type { ActivityRow } from './model';

export const scheduleFilters = ['viaSurf', 'viaDream'] as const;
export function scheduleFilter(p?: ActivityProcess) {
  const s = p?.schedule;
  if (!s?.autonomous) return '';
  return s.source === 'surf' ? 'viaSurf' : s.source === 'dream' ? 'viaDream' : '';
}

// Keep all live work and all owner requests. Give each origin a few slots
// in history, retaining a direct link even when its target is much older.
export function processRows(matches: ActivityRow[], section: string, query: string, selected: string) {
  if (section === 'requests') return matches.filter(r => r.process?.schedule?.historicalRequest);
  if (section === 'hints') return matches.filter(r => r.process?.followUps?.length);
  if (section) return matches.filter(r => r.section === section || scheduleFilter(r.process) === section);
  if (query.trim()) return matches;
  const seen = new Map<string, number>();
  return matches.filter(r => {
    const origin = scheduleFilter(r.process);
    const cap = r.section === 'inactive' ? (origin ? 2 : 4)
      : r.section === 'studio' ? 4 : r.section === 'history' ? 6 : 0;
    if (!cap) return true;
    const key = r.section + origin;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key,n);
    return n <= cap || r.key === selected;
  });
}

export function processStatus(p: ActivityProcess) {
  if (p.blocker) return 'blocked';
  if (p.decisions.length) return p.decisions.every(d => d.replyState === 'processing') ? 'processingReply' : 'waiting_owner';
  const s = p.schedule;
  if (s?.oneShot) {
    if (p.state === 'scheduled' && !s.lastStatus) return 'scheduledOnce';
    if (p.state === 'stopped' && s.lastStatus && s.lastStatus !== 'running') return s.lastStatus;
  }
  return p.state;
}
