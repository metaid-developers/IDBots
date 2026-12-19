import { useEffect, useState } from 'react';
import type { TaskWorkerSubmission } from '../../types/longTermTask';
import { i18nService } from '../../services/i18n';
import { compareDeliveryReference } from './deliveryComparison';

export default function DeliveryHistory({ subtaskId, current }: {
  subtaskId: string;
  current: TaskWorkerSubmission;
}) {
  const [expanded, setExpanded] = useState(false);
  const [pages, setPages] = useState([current.revision ?? 1]);
  const [page, setPage] = useState<Awaited<ReturnType<typeof window.electron.longtermTask.deliveryHistory>>>();
  const [retry, setRetry] = useState(0);
  const before = pages[pages.length - 1];
  useEffect(() => {
    if (!expanded) return;
    let active = true;
    setPage(undefined);
    window.electron.longtermTask.deliveryHistory({ subtaskId, before })
      .then(result => { if (active) setPage(result); })
      .catch(() => { if (active) setPage({ success: false }); });
    return () => { active = false; };
  }, [subtaskId, before, expanded, retry]);

  return (
    <details className="mt-3 border-t border-slate-300/40 pt-2 text-xs"
      onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{i18nService.t('longTermTask.delivery.history')} ({(current.revision ?? 1) - 1})</summary>
      <p className="my-2 text-slate-500 dark:text-slate-400">{i18nService.t('longTermTask.delivery.notice')}</p>
      {!page ? <span role="status">{i18nService.t('loading')}</span>
        : !page.success ? <button type="button" onClick={() => setRetry(n => n + 1)}>{i18nService.t('retry')}</button>
        : <>
          {page.revisions.map(entry => (
            <article key={entry.revision} className="mb-2 space-y-1 break-words rounded-md bg-white p-3 dark:bg-slate-900">
              <strong>v{entry.revision} · Bot #{entry.workerMetabotId}</strong>
              <time className="ml-2 opacity-70">{new Date(entry.submittedAt).toLocaleString()}</time>
              <p>{entry.summary}</p>
              {entry.blockers.map((item, i) => <p key={i} className="text-amber-700 dark:text-amber-300">{item}</p>)}
              {entry.artifacts.map((item, i) => (
                <div key={i} className="pt-1">
                  <span className="font-medium">{item.label || item.kind} · {i18nService.t('longTermTask.delivery.' + compareDeliveryReference(item, current.artifacts))}</span>
                  <code className="block select-text break-all">{item.uri}</code>
                  {item.sha256 && <p className="break-all opacity-70">{i18nService.t('longTermTask.delivery.hash')} · {item.sha256}</p>}
                </div>
              ))}
              {entry.evidence.map((item, i) => <p key={i} className="select-text break-all">{item.kind} · {item.uri} {item.note}</p>)}
            </article>
          ))}
          <div className="flex justify-between text-sky-600 dark:text-sky-400">
            {pages.length > 1 && <button type="button" onClick={() => setPages(p => p.slice(0, -1))}>{i18nService.t('longTermTask.history.newer')}</button>}
            {page.hasMore && <button type="button" onClick={() => setPages(p => [...p, page.revisions[page.revisions.length - 1].revision!])}>{i18nService.t('longTermTask.history.older')}</button>}
          </div>
        </>}
    </details>
  );
}
