import { createContext, useContext } from 'react';
import type { ActivityRow } from './model';
import { taskAliases } from './taskLens';

interface TaskNavigation {
  openProcess: (taskId: string) => void;
  openDecision: (decisionId: string) => void;
  openStudio: (sessionId: string) => void;
  discussInStudio: (context: string) => void;
}

export const TaskNavigationContext = createContext<TaskNavigation | null>(null);
export function useTaskNavigation() {
  const navigation = useContext(TaskNavigationContext);
  if (!navigation) throw new Error('Task navigation is unavailable');
  return navigation;
}

export function findTaskTarget(rows: ActivityRow[], key: string) {
  const exact = rows.find(row => row.key === key);
  if (exact || !/^(task|orchestration|openteam|group|metatask):./.test(key)) return exact;
  const linked = rows.filter(row => row.process && taskAliases(row.process).has(key));
  return linked.length === 1 ? linked[0] : undefined;
}
