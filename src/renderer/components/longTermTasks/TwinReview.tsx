import { i18nService } from '../../services/i18n';
import type { TaskWorkerSubmission } from '../../types/longTermTask';

export default function TwinReview({ submission }: { submission: TaskWorkerSubmission }) {
  const report = submission.twinVerification;
  const state = !report ? 'pending' : report.invalidatedAt ? 'outdated' : report.passed ? 'passed'
    : report.failure === 'rework' ? 'failed' : report.failure === 'correct_evidence' ? 'correctEvidence' : 'notVerified';
  const label = (key: string) => i18nService.t('longTermTask.verify.' + key);
  return (
    <section className="mt-3 rounded-lg border border-slate-300/50 p-3 text-xs dark:border-slate-600">
      <div className="flex items-center justify-between gap-2">
        <strong>{label('heading')}</strong>
        <span className={state === 'passed' ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'}>
          {label(state)}
        </span>
      </div>
      {report && <>
        <p className="mt-1 opacity-70">Twin #{report.metabotId} · {new Date(report.reviewedAt).toLocaleString()}</p>
        {report.checks.map((check, i) => (
          <details key={i} className="mt-2 break-words">
            <summary className="cursor-pointer">{check.passed ? '✓' : '×'} {report.requestMessageId && i === report.checks.length - 1
              ? label('originalRequest') : check.criterion}</summary>
            {(check.evidence ?? [check]).map((item,index) => <div key={index}>
              <p className="my-1 whitespace-pre-wrap">{check.evidence && (item.passed ? '✓ ' : '× ')}{item.observation}</p>
              {item.toolError ? <p>{label('error')}</p> : !item.matched && <p>{label('missing')}</p>}
              <p className="select-text break-all opacity-70">{item.tool} · {new Date(item.checkedAt).toLocaleString()} · {item.resultId}</p>
            </div>)}
          </details>
        ))}
        <p className="mt-2 opacity-70">{label('notice')}</p>
      </>}
    </section>
  );
}
