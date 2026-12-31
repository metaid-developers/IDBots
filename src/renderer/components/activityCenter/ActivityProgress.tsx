import { collaborationStats } from './model';
import type { ActivityProcess } from '../../types/activityCenter';

export default function ActivityProgress({ process: p, label, zh, onMember }: {
  onMember?: (id:string) => void;
  process: ActivityProcess; label: (key: string) => string; zh: boolean;
}) {
  const workers = p.workers ?? [];
  const { finished, verified, submitted, unmatched, tracked } = collaborationStats(p);
  const pending = workers.filter(worker => worker.runState === 'completed' &&
    ['review', 'waiting_input'].includes(worker.state)).length;
  const t = (en: string, cn: string) => zh ? cn : en;
  return <>
    {p.state === 'reconciling' && !p.decisions.length && <section className="ac-callout">
      <h3>{t('Related work pending','关联工作尚未收尾')}</h3>
      <p>{t('The parent task is closed. Related work is still open. No decision is requested.',
        '主任务已关闭，仍有关联工作未完成。目前没有需要你确认的事项。')}</p>
    </section>}
    {p.family && <section>
      <h3>{t('Related tasks','关联任务')}</h3>
      {p.family.map(member => <div key={member.taskId} className="ac-work">
        <span className="ac-tag">{label(member.state)}</span>
        {onMember ? <button className="th-link" onClick={() => onMember(member.taskId)}>{member.title}</button> : <span>{member.title}</span>}
      </div>)}
    </section>}
    {!!workers.length && <section>
      <h3>{t('Delegated work','协作进度')}</h3>
      <div className="ac-stats">
        <span><b>{finished}/{workers.length}</b>{t('Runs finished','执行完成')}</span>
        {tracked && <>
          <span><b>{submitted}</b>{t('Current submissions','有效提交')}</span>
          <span><b>{verified}</b>{t('Twin checks passed','复验通过')}</span>
        </>}
      </div>
      {!!unmatched.length && <p className="ac-unmatched">{[...new Set(unmatched.map(w => w.name))].join(zh ? '、' : ', ')}
        {zh ? ' 有 ' + unmatched.length + ' 次执行未匹配到独立提交。可展开分工查看。' :
          ' · ' + unmatched.length + ' runs without a matching submission. See assignments.'}</p>}
      {pending > 0 && <p>{zh ? '其中 ' + pending + ' 项已交回，仍待复核或确认。'
        : pending + ' returned for review or confirmation.'}</p>}
      <details open={workers.some(w => ['running','queued'].includes(w.runState))}>
        <summary>{t('Assignments','各次分工')} · {workers.length}</summary>
      {workers.map((worker,i) => <div key={worker.taskId + ':' + i} className="ac-work">
        <span><strong>{worker.name}</strong><br/><span className="ac-tag">{worker.runState === 'completed' && worker.state === 'waiting_input' && !p.decisions.length
            ? t('Returned · pending follow-up','已交回 · 待跟进') : label(worker.state)}</span></span>
        <span>{worker.title}
          {worker.submission && <small>{({
            verified: t('Verified','复验通过'), submitted: t('Submitted','已提交'),
            late: t('Filed as late','已列为迟交'), missing: t('No separate submission found','未找到独立提交'),
            discarded: t('Not used · step skipped','未采用 · 步骤已跳过'),
            superseded: t('Earlier revision','历史版本'),
          })[worker.submission]}</small>}
        </span>
      </div>)}
      </details>
    </section>}
    {!!p.pendingTodos && <small>{t('Internal reminders for Twin','Twin 内部提醒')} · {p.pendingTodos}</small>}
  </>;
}
