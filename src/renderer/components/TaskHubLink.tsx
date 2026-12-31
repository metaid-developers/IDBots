import { ArrowUpRightIcon } from '@heroicons/react/24/outline';
import { i18nService } from '../services/i18n';

export function taskHubLabel(taskKey: string) {
  const zh = i18nService.getLanguage() === 'zh';
  if (taskKey.startsWith('run:')) return zh ? '查看本次执行' : 'View this run';
  if (taskKey.startsWith('schedule:')) return zh ? '查看进程' : 'View process';
  return zh ? '查看任务' : 'View task';
}

/** Show whether an editor opens a task, a rule, or one execution. */
export function TaskHubLink({ taskKey, onViewTask }: {
  taskKey: string;
  onViewTask?: (key: string) => void;
}) {
  if (!onViewTask) return null;
  return (
    <button
      type="button"
      className="non-draggable inline-flex items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1 text-xs text-claude-textSecondary hover:bg-claude-surfaceHover dark:text-claude-darkTextSecondary dark:hover:bg-claude-darkSurfaceHover"
      onClick={() => onViewTask(taskKey)}
    >
      {taskHubLabel(taskKey)}
      <ArrowUpRightIcon aria-hidden="true" className="h-3.5 w-3.5" />
    </button>
  );
}
