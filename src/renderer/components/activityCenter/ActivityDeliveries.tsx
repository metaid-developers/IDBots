import type { ActivityProcess } from '../../types/activityCenter';
import { useEffect, useState } from 'react';
import type { LongTermSubtask } from '../../types/longTermTask';
import TwinReview from '../longTermTasks/TwinReview';
import DeliveryHistory from '../longTermTasks/DeliveryHistory';
import { reportPreviewUri } from './reportPreview';

export default function ActivityDeliveries({ taskId, at, decisionStep, workers, zh, onOpen, onQuote }: {
  taskId: string;
  at: number;
  decisionStep?: string;
  workers?: ActivityProcess['workers'];
  zh: boolean;
  onOpen: (path: string) => Promise<void>;
  onQuote: (draft: string) => void;
}) {
  const [steps, setSteps] = useState<LongTermSubtask[]>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setSteps(undefined);
    window.electron.longtermTask.get({ taskId }).then(result => {
      if (!active) return;
      if (!result.success || result.detail?.id !== taskId) { setSteps([]); return; }
      setSteps(result.detail.subtasks.filter(s => s.submission && (!decisionStep || s.id === decisionStep)));
    }).catch(() => { if (active) setSteps([]); });
    return () => { active = false; };
  }, [taskId, decisionStep, at, retry]);
  if (!steps) return <p role="status">{zh ? '正在核对交付记录…' : 'Checking deliveries…'}</p>;
  if (!steps.length) return decisionStep ? null : <button type="button" onClick={() => setRetry(n => n + 1)}>
    {zh ? '重新读取交付记录' : 'Retry loading deliveries'}
  </button>;
  return <details open={!!decisionStep}>
    <summary>{zh ? '分工提交与复验证据' : 'Worker submissions and checks'} · {steps.length}</summary>
    {steps.map(step => {
      const submission = step.submission!;
      const revision = submission.revision ?? 1;
      const ref = [step.title, '[task:' + taskId + ']', '[' + step.id + ']', 'v' + revision,
        submission.submittedAt, submission.summary].join('\n');
      const name = workers?.find(w => w.botId === submission.workerMetabotId)?.name ?? 'Bot #' + submission.workerMetabotId;
      return <details key={step.id + ':' + revision}>
        <summary>{step.title} · v{revision}{!step.title.startsWith(name + '：') && !step.title.startsWith(name + ': ') && ' · ' + name}</summary>
        <small>{new Date(submission.submittedAt).toLocaleString(zh ? 'zh-CN' : 'en-US')}</small>
        <p>{submission.summary}</p>
        {!!step.acceptanceCriteria.length && <TwinReview submission={submission} />}
        {submission.artifacts.map((file, i) => (
          reportPreviewUri(file.uri)
            ? <button type="button" className="ac-card" key={i} onClick={() => void onOpen(file.uri)}>
                {file.label || file.uri} · Bot Browser
              </button>
            : <p key={i} className="select-text break-all">{file.uri}</p>
        ))}
        {revision > 1 && <DeliveryHistory subtaskId={step.id} current={submission} />}
        <button type="button" className="mt-2 text-sm text-sky-600 dark:text-sky-400" onClick={() => onQuote(ref)}>
          {zh ? '引用这次交付到 Studio' : 'Quote this delivery in Studio'}
        </button>
      </details>;
    })}
  </details>;
}
