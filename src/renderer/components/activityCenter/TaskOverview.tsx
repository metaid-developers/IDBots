import { ArrowUpRightIcon, CheckCircleIcon, UserGroupIcon, ClockIcon, ChevronRightIcon } from '@heroicons/react/24/outline';
import { processStatus } from './processList';
import { deliveryIssueLabel, deliveryReviewHint } from '../../../shared/deliveryIssue';
import type { ActivityProcess } from '../../types/activityCenter';
import type { TaskCollaboration } from '../../types/taskCollaboration';
import { channelsFor, collaborationRoute, responsibilityText, taskPhase, type TaskManager, type TaskPage } from './taskLens';
import { collaborationStats, localDeliveryFor, primaryReportFor, stepPreview } from './model';

type Props = {
  process: ActivityProcess;
  label: (key: string) => string;
  zh: boolean;
  onManageGroup: TaskManager;
  onManageSchedule: (id: string) => void;
};

function source(c: TaskCollaboration, zh: boolean) {
  return c.source === 'local' ? zh ? '本地群任务' : 'Local team' : c.source === 'openTeam' ? 'OpenTeam' : 'MetaTask';
}

export function TradeSummary({trade, zh}: {trade: NonNullable<ActivityProcess['trade']>; zh:boolean}) {
  const time = new Date(trade.at).toLocaleString(zh ? 'zh-CN' : 'en-GB', {
    month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23',
  });
  return <div className="th-trade" data-trade={trade.status}>
    <small>{zh ? '最近交易' : 'Latest trade'} · <time>{time}</time></small>
    <strong>{trade.headline}</strong>
    {trade.detail && <p>{trade.detail}</p>}
  </div>;
}

export function DerivedSchedules({source, all, zh, label, onSelect}: Pick<Props,'zh'|'label'> & {
  source:ActivityProcess; all:ActivityProcess[]; onSelect:(id:string) => void;
}) {
  if (source.kind !== 'surf' && source.kind !== 'dream') return null;
  const rules = all.filter(q => q.kind === 'schedule' && q.schedule?.source === source.kind && q.sourceId === source.id)
    .sort((a,b) => (a.next || Infinity) - (b.next || Infinity) || b.at - a.at);
  if (!rules.length) return null;
  const title = source.kind === 'surf' ? zh ? '冲浪衍生的定时任务' : 'Schedules from surfing'
    : zh ? '梦境练习' : 'Dream practice';
  const date = new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en-GB', {
    month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23',
  });
  return <details open={rules.length <= 3}>
    <summary>{title} · {rules.length}</summary>
    {rules.map(q => <button key={q.id} className="ac-card" onClick={() => onSelect(q.id)}>
      <span>{q.title}<small>{label(processStatus(q))}{q.next ? ' · ' + date.format(q.next) : ''}</small></span>
      <ChevronRightIcon/>
    </button>)}
  </details>;
}

export function TaskOverview({ process:p, label, zh, onManageGroup, onManageSchedule }: Props) {
  const t = (en:string, cn:string) => zh ? cn : en;
  const { who, next, focus, activity } = responsibilityText(p,zh);
  const phase = taskPhase(p);
  const inProgress = phase === 'verifying' || phase === 'resuming'
    || (phase === 'consolidating' && p.localGrant === 'active');
  const stats = collaborationStats(p);
  const channels = channelsFor(p);
  const steps = p.steps;
  const showResponsibility = p.kind === 'task' || p.kind === 'orchestration' && !p.id.startsWith('orchestration:session:');
  return <>
    {p.trade && <TradeSummary trade={p.trade} zh={zh}/>}
    {showResponsibility && <div className="th-facts">
      <div><span>{t('Coordinator','统筹')}</span><strong>{who}</strong>
        {p.responsibility?.coordinator?.twin && who !== 'Twin' && <small>Twin</small>}</div>
      {steps && steps.total > 0 && <div>
        <span>{p.unverifiedReport || p.deliveryUnavailable ? t('Steps','步骤') : t('Accepted','已验收')}</span>
        <strong>{steps.accepted} / {steps.total}</strong>
        {!!steps.skipped && <small>{zh ? '跳过 ' + steps.skipped + ' 步' : steps.skipped + ' skipped'}</small>}
      </div>}
      {stats.tracked && <div>
        <span>{t('Submissions','已交稿')}</span><strong>{stats.submitted}</strong>
        <span>{t('Verified','复验通过')}</span><strong>{stats.verified}</strong>
      </div>}
    </div>}
    {showResponsibility && !p.blocker && !p.decisions.length && (focus || next) &&
      <div className="th-next">
        {focus && <p>{focus}</p>}
        {next && <small>{activity || (inProgress ? next : t('Next','接下来') + ' · ' + next)}</small>}
      </div>}
    {p.kind === 'schedule' && p.schedule &&
      <button className="th-link" onClick={() => onManageSchedule(p.id.slice('schedule:'.length))}>
        <ClockIcon/>{t('Schedule settings and run history','管理定时规则与运行记录')}<ArrowUpRightIcon/>
      </button>}
    {channels.map(c => <section className="th-team" key={c.target.kind + ':' + c.target.id}>
      <div><UserGroupIcon/><strong>{source(c,zh)}</strong>
        <span>{c.role === 'participant' ? t('Participating','参与协作') : t('Hosting','我方发起')}</span>
        <span>{label(c.status)}</span>
      </div>
      {c.coordinator && <p>{t('Coordinator','统筹')} · {c.coordinator}</p>}
      {!!c.localBots.length && <p>{t('My bots','我方参与')} · {c.localBots.join(zh ? '、' : ', ')}</p>}
      {c.source === 'metaTask'
        ? <small>{t('Last local sync. Verification follows the on-chain task rules.','进度来自最近一次本地同步，验收按链上任务规则判定。')}</small>
        : c.role === 'participant' && <small>{t('Acceptance remains with the host.','交稿后由主办方验收。')}</small>}
      <button className="th-link" onClick={() => onManageGroup(...collaborationRoute(c))}>
        {c.source === 'metaTask' ? t('View MetaTask','查看链上任务') : t('Open collaboration','查看协作详情')}<ArrowUpRightIcon/>
      </button>
    </section>)}
    {phase==='done' && p.kind==='task' && !p.reports.length &&
      <p className="th-closed"><CheckCircleIcon/>{t('Completed. See the execution record for evidence.','任务已结束，可在执行记录中查看依据。')}</p>}
  </>;
}

// A direct Twin handoff has step evidence but no separate worker submission.
export function ReviewEvidence({ process:p, zh, renderFile, hasDeliveries }: Pick<Props,'process'|'zh'> & {
  renderFile: (file: ActivityProcess['reports'][number]) => React.ReactNode;
  hasDeliveries: boolean;
}) {
  const t = (en:string, cn:string) => zh ? cn : en;
  const direct = p.decisions.filter(d => d.reviewRequested);
  if (direct.length) return <>{direct.map(d => {
    const file = stepPreview(p,d);
    return <section key={d.id} className="ac-delivery">
      <h3>{t('Awaiting review','待你验收')}{d.title !== p.title && ' · ' + d.title}</h3>
      {file ? renderFile(file) : <p>{t('Check the submitted materials on the review page.',
        '请在验收页逐项核对本次提交的材料。')}</p>}
      {d.progress && <p>{d.progress}</p>}
      {d.background && <details><summary>{t('Original request','原始要求')}</summary><p>{d.background}</p></details>}
    </section>;
  })}</>;
  if (hasDeliveries || p.family?.length || p.workers?.length || p.deliveryUnavailable || localDeliveryFor(p)) return null;
  const files = p.reports.filter(f => f.source === 'accepted' || f.source === 'reviewed' || f.source === 'restored');
  const references = p.reports.filter(f => !f.source);
  return <section className="ac-delivery">
    {files.length > 0 && <><h3>{t('Review evidence','验收依据')}</h3>{files.map(renderFile)}</>}
    {references.length > 0 && <><h3>{t('Reference files · Unverified','参考材料 · 未核验')}</h3>{references.map(renderFile)}</>}
    {!files.length && !references.length && <p>{t('No separate submission is available yet. Check the activity log for progress.',
      '目前没有独立的交付记录，可到进程中心查看执行经过。')}</p>}
  </section>;
}

// The Twin consolidation step has a receipt but no Worker submission.
// Show it once beside its own file, independently of the submission list.
export function TaskReport({ process:p, zh, label, page, renderFile }: Pick<Props,'process'|'zh'|'label'> & {
  page: TaskPage;
  renderFile: (file: ActivityProcess['reports'][number]) => React.ReactNode;
}) {
  const t = (en:string, cn:string) => zh ? cn : en;
  if (p.deliveryUnavailable) return <section className="ac-callout" role="alert">
    <h3>{deliveryIssueLabel(p.deliveryIssue, zh)}</h3>
    <p>{deliveryReviewHint(p.deliveryIssue, zh)}</p>
  </section>;
  const delivery = localDeliveryFor(p);
  const report = delivery?.report ?? (page === 'overview' ? primaryReportFor(p) : undefined);
  if (!report) return null;
  const receipt = delivery?.receipt;
  const unverified = p.unverifiedReport === report.path;
  return <section className="ac-delivery">
    <h3>{receipt ? t('Final report · Accepted by Twin','本地终稿 · Twin 自主验收')
      : unverified ? label('unverified')
      : report.source === 'accepted' ? t('Accepted delivery','已验收的交付物')
      : report.source === 'restored' ? t('Verified final file','已核对的终稿')
      : t('Report reviewed by Twin','Twin 复验过的报告')}</h3>
    {delivery?.outcome && <p><strong>{delivery.outcome}</strong></p>}
    {renderFile(report)}
    {unverified && <small>{t('The file is available. No verifiable Twin acceptance receipt was recorded.',
      '已保留原件。未找到可核验的 Twin 自主验收凭据，文件内的声明仅供参考。')}</small>}
    {receipt && <small>{zh
      ? `本次授权仅限本地静态 HTML。Twin 复验了 ${receipt.verifiedSubtasks} 份分工提交，共 ${receipt.verifiedCriteria} 项标准。当前文件与验收版本一致。`
      : `Local static HTML only. Twin checked ${receipt.verifiedCriteria} ${receipt.verifiedCriteria === 1 ? 'criterion' : 'criteria'} across ${receipt.verifiedSubtasks} worker ${receipt.verifiedSubtasks === 1 ? 'submission' : 'submissions'}. The file matches the accepted version.`}</small>}
    {report.source === 'restored' && <small>{t('Matches the original file written and previewed for this decision.',
      '已与验收时写入并预览的原件逐字节核对。')}</small>}
  </section>;
}

export function TaskReferences({ process:p, zh }: Pick<Props,'process'|'zh'>) {
  const owner = p.responsibility?.coordinator;
  const channels = channelsFor(p);
  return <details className="th-refs">
    <summary>{zh ? '身份与来源' : 'Identity and sources'}</summary>
    <p>{zh ? '记录' : 'Record'} · {p.id}</p>
    {owner && <p>{owner.name} · Bot #{owner.botId}{owner.globalMetaId && ' · GlobalMetaID ' + owner.globalMetaId}</p>}
    {channels.map(c => <p key={c.target.kind + ':' + c.target.id}>{source(c, zh)} · {c.groupId || c.target.id}
      {c.coordinatorMetaId && ' · GlobalMetaID ' + c.coordinatorMetaId}</p>)}
    {p.aliases?.map(key => <p key={key}>{key}</p>)}
  </details>;
}
