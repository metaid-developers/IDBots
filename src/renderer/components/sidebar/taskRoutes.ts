import type { CoworkSessionSummary } from '../../types/cowork';
import type { ScheduledTask, ScheduledTaskRun } from '../../types/scheduledTask';
import { coworkSurface } from '../../../shared/coworkSurface';

export function sourceForHomeView(view?: string) {
  if (view === 'scheduledTasks') return 'schedule';
  if (view === 'groupTasks') return 'local';
}

type Session = Pick<CoworkSessionSummary, 'sessionType' | 'imChannel' | 'autoOrigin' | 'foldOverride'
  | 'followUpState' | 'followUpSource'> & { hiddenFromSessionList?: boolean };

// Group conversations are managed in the native group editor. Their
// underlying daemon sessions should not resurface through global search.
// Keep a human's deliberate placement and questions only that session can answer.
export function isBotWorksConversation(session: Session) {
  return coworkSurface(session) === 'conversation';
}

type Run = Pick<ScheduledTaskRun, 'sessionId' | 'taskId'>;
type ScheduleState = {
  tasks: Pick<ScheduledTask, 'id' | 'seriesSessionId' | 'targetSessionId'>[];
  allRuns: Run[];
  runs: Record<string, Run[]>;
};

// Older activity links may carry just a session ID. Only a human-bound
// conversation should break out of Tasks. Never guess a rule from a title
// or select the first of multiple runs that happen to share a session.
export function scheduledSessionRoute(
  sessionId: string,
  sessions: Pick<CoworkSessionSummary, 'id' | 'sessionType' | 'autoOrigin' | 'archivedAt'>[],
  { tasks, allRuns, runs }: ScheduleState,
) {
  const session = sessions.find(row => row.id === sessionId);
  if (session && (session.sessionType ?? 'standard') === 'standard' && !session.autoOrigin && !session.archivedAt
      && tasks.some(task => task.targetSessionId === sessionId)) return { kind: 'conversation' } as const;
  const owners = new Set(tasks.filter(task => task.seriesSessionId === sessionId).map(task => task.id));
  for (const page of [allRuns, ...Object.values(runs)]) {
    for (const run of page) if (run.sessionId === sessionId) owners.add(run.taskId);
  }
  if (owners.size === 1) return { kind: 'task', key: 'schedule:' + [...owners][0] } as const;
  return { kind: 'schedule' } as const;
}
