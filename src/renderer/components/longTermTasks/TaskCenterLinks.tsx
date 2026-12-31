import type { LongTermTaskDetail, LongTermTaskSummary, LongTermSubtask, TaskSessionLink } from '../../types/longTermTask';
import { jumpToCoworkSession, openTaskDiscussionDraft } from './taskCanvasUi';
import { StudioTaskIcon } from '../icons/StudioIcons';
import { useTaskNavigation } from '../activityCenter/TaskNavigation';
import { studioProgressLabel } from '../../../shared/studioHandoff';
import { i18nService } from '../../services/i18n';

type Decision = NonNullable<LongTermTaskSummary['studioDecisions']>[number];

// The host copies the raw submission summary into progress_note. Keep the
// full evidence on the submission card and the board focused on next steps.
export function taskProgressLabel(note: string) {
  return studioProgressLabel(note, i18nService.getLanguage() === 'zh');
}

export function boardReviewIds(task: Pick<LongTermTaskDetail,'subtasks' | 'studioDecisions'>) {
  const bound = new Set(task.studioDecisions?.map(d => d.stepId));
  return task.subtasks.filter(s => s.status === 'waiting_owner' && !bound.has(s.id)).map(s => s.id);
}

// Execution and supervision are already accessible through the task process.
export function discussionLinks(links: TaskSessionLink[] = []) {
  return links.filter(link => link.sessionSurface !== 'process' && link.role !== 'worker_exec' && link.role !== 'supervision');
}

export function useTaskConversation(task?: LongTermTaskSummary) {
  const { openStudio, discussInStudio } = useTaskNavigation();
  const zh = i18nService.getLanguage() === 'zh';
  const studio = task?.originChannel === 'studio';
  const label = studio ? (zh ? '与 Twin 讨论' : 'Discuss with Twin') : i18nService.t('longTermTask.sessions.newDiscussion');
  const isStudio = (link: TaskSessionLink) => link.sessionSurface === 'studio'
    || (!link.sessionSurface && studio && link.sessionId === task?.originSessionId);
  const open = (link: TaskSessionLink) => isStudio(link) ? openStudio(link.sessionId) : jumpToCoworkSession(link.sessionId);
  // A Studio session may have been named for a different chapter.
  const title = (link: TaskSessionLink) => isStudio(link) && link.role === 'origin'
    ? (zh ? '回到发起任务的 Studio 对话' : 'Return to the original Studio conversation') : link.sessionTitle;
  const discuss = (step: LongTermSubtask | null, edit = false) => {
    if (!task) return;
    if (!studio) return openTaskDiscussionDraft(task, step, edit);
    discussInStudio([task.title, '[task:' + task.id + ']', step?.title, step && '[' + step.id + ']',
      edit && (zh ? '讨论修改定义或验收标准' : 'Discuss changing the definition or acceptance criteria'),
    ].filter(Boolean).join('\n'));
  };
  return { label, open, title, discuss, studio };
}

export function TaskCenterLinks({ taskId, decision }: { taskId: string; decision?: Decision }) {
  const { openProcess, openDecision } = useTaskNavigation();
  const zh = i18nService.getLanguage() === 'zh';
  // Older preloads route a decision to Studio and already show this task's
  // board detail. Linking to the same detail again would trap the user.
  const legacy = typeof window !== 'undefined' && !window.electron?.activityCenter;
  const decideLabel = legacy
    ? zh ? '前往 Studio 决定' : 'Decide in Studio'
    : zh ? '去通知中心决定' : 'Decide in Notifications';
  return <>
    {decision?.replyState === 'processing'
      ? <span className="text-xs text-sky-700 dark:text-sky-300">{zh ? 'Twin 处理中' : 'With Twin'}</span>
      : decision && <button type="button" onClick={() => openDecision(decision.id)}
          className="inline-flex h-7 items-center rounded-[7px] bg-[#FFDC51] px-2.5 text-xs font-semibold text-[#24210c] hover:bg-[#f7d23c]">
          {decideLabel}
        </button>}
    {!legacy && <button type="button" onClick={() => openProcess(taskId)}
      className="inline-flex h-7 items-center gap-1 rounded-[7px] border border-slate-200 px-2.5 text-xs text-slate-700 hover:border-slate-400 dark:border-slate-700 dark:text-slate-300">
      <StudioTaskIcon className="h-3.5 w-3.5"/>
      {zh ? '任务概览' : 'Task overview'}
    </button>}
  </>;
}
