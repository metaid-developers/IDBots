import React, { useEffect, useRef, useState } from 'react';
import { useDispatch } from 'react-redux';
import { ArrowLeftIcon, XMarkIcon } from '@heroicons/react/24/outline';
import { i18nService } from '../../services/i18n';
import { selectTask } from '../../store/slices/groupTasksSlice';
import GroupTasksView from '../groupTasks/GroupTasksView';
import NewGroupTaskModal from '../groupTasks/NewGroupTaskModal';
import ScheduledTasksView from '../scheduledTasks/ScheduledTasksView';
import type { GroupManageTarget } from '../groupTasks/manageTarget';

interface TaskSourcesProps {
  fromProcess?: boolean;
  fromFeed?: boolean;
  target: {
    scope: 'schedule' | GroupManageTarget['scope'];
    request: number;
    action?: 'create';
    id?: string;
  };
  onBack: () => void;
  onClose: () => void;
  onViewTask: (key: string) => void;
}

/** The originating center owns navigation. Native editors retain their own controls. */
const TaskSources: React.FC<TaskSourcesProps> = ({ target, fromProcess, fromFeed, onBack, onClose, onViewTask }) => {
  const dispatch = useDispatch();
  const pane = useRef<HTMLDivElement>(null);
  const [creating, setCreating] = useState(
    target.scope === 'local' && target.id === undefined && target.action === 'create',
  );
  const zh = i18nService.getLanguage() === 'zh';
  const backLabel = fromProcess ? zh ? '返回进程' : 'Back to processes'
    : fromFeed ? zh ? '返回通知' : 'Back to notifications'
    : zh ? '返回任务' : 'Back to tasks';
  const title = target.scope === 'schedule'
    ? zh ? '定时规则' : 'Schedules'
    : zh ? '协作管理' : 'Collaboration';

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      const root = pane.current;
      const active = document.activeElement;
      if (!root || (active !== document.body && active !== root.parentElement && !root.contains(active))) return;
      // Check before a menu's own listener can remove it. One Escape must
      // never dismiss a confirmation AND leave its parent task.
      if (root.querySelector('[role="dialog"], [role="menu"], [data-task-editor]') ||
          active?.matches('input, textarea, select, [contenteditable="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      onBack();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onBack]);

  return (
    <div ref={pane} data-task-sources="" className="flex min-h-0 flex-1 flex-col [contain:layout] text-claude-text dark:text-claude-darkText">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-claude-border px-4 dark:border-claude-darkBorder">
        <button type="button" onClick={onBack}
          className="inline-flex items-center gap-1 rounded-lg p-1.5 text-sm text-claude-textSecondary hover:bg-claude-surfaceHover dark:text-claude-darkTextSecondary dark:hover:bg-claude-darkSurfaceHover">
          <ArrowLeftIcon className="h-4 w-4" />
          {backLabel}
        </button>
        <h1 className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</h1>
        <button type="button" onClick={onClose} aria-label={i18nService.t('close')}
          className="rounded-lg p-1.5 text-claude-textSecondary hover:bg-claude-surfaceHover dark:text-claude-darkTextSecondary dark:hover:bg-claude-darkSurfaceHover">
          <XMarkIcon className="h-5 w-5" />
        </button>
      </header>
      <div className="min-h-0 flex-1">
        {target.scope === 'schedule' ? (
          <ScheduledTasksView embedded manageTarget={target} onViewTask={onViewTask} />
        ) : (
          <GroupTasksView embedded manageTarget={{ ...target, scope: target.scope }} onViewTask={onViewTask}
            onNewGroupTask={() => setCreating(true)} />
        )}
      </div>
      {creating && <NewGroupTaskModal
        onClose={() => setCreating(false)}
        onCreated={task => {
          // A completed request must not select this group in a later window.
          if (!pane.current) return;
          setCreating(false);
          dispatch(selectTask(task.id));
        }}
      />}
    </div>
  );
};

export default TaskSources;
