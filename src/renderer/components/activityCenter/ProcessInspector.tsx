import type { ActivityLog, ActivityProcess } from '../../types/activityCenter';
import { taskDecisionHint } from './model';
import { scheduleFilter } from './processList';
import { responsibilityText, taskPhase, type TaskPage } from './taskLens';
import ActivityProgress from './ActivityProgress';
import { TradeSummary } from './TaskOverview';

type Props = {
  process: ActivityProcess;
  label: (id: string) => string;
  zh: boolean;
  page?: TaskPage;
  onMember?: (id:string) => void;
};

const dates = ['en-GB', 'zh-CN'].map(locale => new Intl.DateTimeFormat(locale, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
}));

function stamp(at: number, zh: boolean) {
  const date = new Date(at);
  if (!at || !Number.isFinite(date.getTime())) return <time>—</time>;
  return <time dateTime={date.toISOString()}>{dates[Number(zh)].format(date)}</time>;
}

export function ProcessRowContent({ process: p, label, zh }: Props) {
  const state = taskPhase(p);
  const tone = ['blocked', 'waiting_owner', 'failed', 'error', 'timed_out', 'timeout', 'crashed'].includes(state) ? 'attention'
    : ['running', 'active', 'working','verifying','assigned','consolidating','in_progress', 'review', 'processingReply'].includes(state) ? 'live' : 'quiet';
  const source = [label(scheduleFilter(p) || p.kind), p.actor].filter(Boolean).join(' · ');
  const note = p.reviews?.[0];
  const review = note?.conclusion && [note.reviewer,note.conclusion].join(' · ');
  const pending = p.decisions.find(d => d.replyState !== 'processing');
  const { focus, activity } = responsibilityText(p, zh);
  const detail = (pending && taskDecisionHint(p,pending,zh)) || p.trade?.headline || focus || activity || review
    || (p.schedule && (p.schedule.result || p.schedule.purpose));
  return <span className="pi-row" data-tone={tone}>
    <strong>{p.title || label(p.kind)}</strong>
    <span className="pi-row-meta">
      <span className="pi-source">{source}</span>
      <span className="pi-status">{label(state)}</span>
      {p.steps && p.steps.total > 0 && <span title={p.unverifiedReport || p.deliveryUnavailable ? (zh ? '步骤' : 'Steps') : (zh ? '已验收步骤' : 'Steps accepted')}>
        {!p.unverifiedReport && !p.deliveryUnavailable && p.steps.skipped > 0 && p.steps.accepted + p.steps.skipped === p.steps.total
          ? zh ? `验收 ${p.steps.accepted} · 跳过 ${p.steps.skipped}` : `${p.steps.accepted} accepted · ${p.steps.skipped} skipped`
          : `${p.steps.accepted}/${p.steps.total}`}
      </span>}
    </span>
    {stamp(p.at, zh)}
    {detail && detail !== p.title && <span className="pi-excerpt">{detail}</span>}
  </span>;
}

const lifecycleLabels = new Map([
  ['all sub-projects accepted — task complete', '全部步骤已验收，任务完成'],
  ['all sub-projects accepted or skipped — task complete', '全部步骤已验收或跳过，任务完成'],
  ['began (channel: undecided)', '开始执行'],
  ['Studio authorized one local static HTML report for Twin acceptance after independent checks. No external actions.',
    '已授权 Twin 独立核对并验收本地静态 HTML 终稿，不含对外操作。'],
]);

// The event stream also carries machine payloads. Keep the timeline readable
// and leave raw tool inputs and media to their original logs.
function eventText(value: string, zh: boolean) {
  const body = value.trim().replace(/^acceptance proposed:\s*/i, '');
  if (/^session bound: [\w-]+$/i.test(body)) return zh ? '已关联工作会话' : 'Work session linked';
  const assigned = /^assigned to bot #(\d+) \(attempt [a-f0-9-]+\)$/i.exec(body);
  if (assigned) return (zh ? '已派给 Bot #' : 'Assigned to bot #') + assigned[1];
  if (zh && /^(ready_for_review|submitted for review): /.test(body)) return '已交回复核 · ' + body.slice(body.indexOf(':') + 2);
  if (zh && lifecycleLabels.has(body)) return lifecycleLabels.get(body)!;
  if (/^(?:\{\s*"|\[\s*\{|<tool[_-]|```)/i.test(body)
    || /data:(?:image|audio|video)\/|;base64,|[A-Za-z0-9+/_-]{90,}/i.test(body)) {
    return zh ? '工具或媒体记录' : 'Tool or media entry';
  }
  return body.replace(/\s+/g, ' ');
}

function Events({ logs, label, zh, skipped }: Pick<Props, 'label' | 'zh'> & { logs: ActivityLog[]; skipped?: number }) {
  return <ol className="pi-events">
    {logs.map((log, index) => {
      const actor = log.actor === 'twin' ? 'Twin' : zh && log.actor === 'owner' ? '主人'
        : zh && log.actor === 'system' ? '系统' : eventText(log.actor, zh);
      const status = log.status && label(log.status);
      const body = skipped && log.text.trim() === 'all sub-projects accepted — task complete'
        ? (zh ? '任务完成' : 'Task complete') : eventText(log.text, zh);
      return <li key={log.at + '-' + index}>
        {stamp(log.at, zh)}
        <div>
          <strong>{[actor, status].filter(Boolean).join(' · ') || (zh ? '进程更新' : 'Process update')}</strong>
          {body && body !== actor && body !== status && (body.length > 110
            ? <details><summary>{body.slice(0, 108)}…</summary><p>{body}</p></details>
            : <p>{body}</p>)}
        </div>
      </li>;
    })}
  </ol>;
}

function ScheduleStory({ process: p, zh, label }: Props) {
  const s = p.schedule;
  if (!s) return null;
  const t = (en: string, cn: string) => zh ? cn : en;
  const source = [s.dreamDate, scheduleFilter(p) ? label(scheduleFilter(p)) : p.origin].filter(Boolean).join(' · ');
  const next = p.decisions.length
    ? t('Open the question in Notifications to decide in Studio.', '去通知中心查看问题，在 Studio 决定。')
    : p.state === 'running' ? t('Running now.', '正在执行。')
    : p.next ? <>{t('Scheduled for ', '计划执行于 ')}{stamp(p.next,zh)}</>
    : p.state === 'scheduled' ? t('Next run time not recorded.', '未记录下次执行时间。')
    : t('No further run scheduled.', '没有后续安排。');
  return <dl className="pi-story">
    <dt>{t('Why','起因')}</dt>
    <dd><strong>{source}</strong>{s.oneShot && <span> · {t('One time','单次任务')}</span>}
      <p>{s.purpose || t('The specific reason is unavailable.', '记录中缺少具体原因。')}</p>
    </dd>
    {s.expected && s.expected !== s.purpose && <>
      <dt>{t('Expected evidence','预期证据')}</dt><dd>{s.expected}</dd>
    </>}
    <dt>{t('Latest run','最近执行')}</dt>
    <dd>{s.lastStatus ? <><strong>{label(s.lastStatus)}</strong> {s.lastAt > 0 && stamp(s.lastAt,zh)}
      {s.lastStatus !== 'running' && <p>{s.result || t('No result summary available.', '没有可展示的结果摘要。')}</p>}</>
      : t('No recorded run.', '尚无执行记录。')}</dd>
    {s.historicalRequest && !p.decisions.length && <>
      <dt>{t('Earlier request','当时的请求')}</dt>
      <dd>{s.historicalRequest}
        <small>{t('Ask Twin to check whether this is still needed. No action has been authorized.',
          '是否仍需处理尚未核实。可以引用到 Studio 请 Twin 先查证。')}</small>
      </dd>
    </>}
    <dt>{t('Next','接下来')}</dt><dd>{next}
      {!p.decisions.length && !s.historicalRequest && s.autonomous && <small>{t('No decision requested.', '目前无需你决定。')}</small>}
    </dd>
  </dl>;
}

function TwinReview({process:p,zh}: Props) {
  const t = (en:string, cn:string) => zh ? cn : en;
  if (!p.reviews?.length) return null;
  return <section className="pi-review">
    <h3>{t('Twin review','Twin 研判')}</h3>
    {p.reviews.map((v,i) => {
      const caption = v.disposition === 'guidance' ? t('Guidance recorded','已给出建议')
        : v.disposition === 'archive' ? t('Set aside','已搁置')
        : v.disposition === 'retry' ? t('Review will retry','稍后重试')
        : v.disposition === 'unresolved' ? t('Inconclusive','尚无结论') : t('Awaiting review','待研判');
      const scope = v.risk === 'hint' ? t('Automatic hint','自动跟进提示')
        : v.risk === 'chain_write' ? t('On-chain proposal · not executed','写链提案 · 未执行')
        : t('Local action · not executed','本地操作提案 · 未执行');
      return <details key={v.at + ':' + i} open={i===0}>
        <summary><strong>{v.reviewer} · {caption}</strong> {stamp(v.at,zh)}</summary>
        <small>{scope}</small>
        <p>{v.title}</p>
        {v.reason && <p>{v.reason}</p>}
        {v.conclusion && <p className="pi-conclusion">{v.conclusion}</p>}
      </details>;
    })}
  </section>;
}

export function ProcessRun(props: Props) {
  const { process: p, label, zh } = props;
  if (props.page === 'overview') return <div className="pi-run">
    {p.schedule && <ScheduleStory {...props}/>}
    <TwinReview {...props}/>
    {!p.schedule && !p.reviews?.length && ['surf','dream'].includes(p.kind) && p.logs.length > 0 &&
      <Events logs={p.logs.slice(0,1)} label={label} zh={zh}/>}
  </div>;
  const steps = p.steps;
  const accepted = p.unverifiedReport || p.deliveryUnavailable ? (zh ? '步骤' : 'Steps') : (zh ? '已验收步骤' : 'Steps accepted');
  return <div className="pi-run">
    {p.trade && <TradeSummary trade={p.trade} zh={zh}/>}
    {steps && steps.total > 0 && <div className="pi-progress">
      <div>{accepted} <strong>{steps.accepted}/{steps.total}</strong>
        {steps.skipped > 0 && <span>{zh ? '跳过 ' + steps.skipped + ' 步' : steps.skipped + ' skipped'}</span>}
      </div>
      <div className="pi-meter" role="meter" aria-label={accepted}
        aria-valuemin={0} aria-valuemax={steps.total} aria-valuenow={steps.accepted}>
        <span style={{ width: (steps.accepted / steps.total * 100) + '%' }} />
        {steps.skipped > 0 && <span className="pi-skipped" style={{ width: (steps.skipped / steps.total * 100) + '%' }} />}
      </div>
    </div>}
    {!props.page && p.schedule && <ScheduleStory {...props}/>}
    {!props.page && <TwinReview {...props}/>}
    <ActivityProgress {...props} />
    {p.logs.length > 0 && <section>
      <h3>{zh ? '最近动作' : 'Recent activity'}</h3>
      <Events logs={p.logs.slice(0, 3)} skipped={steps?.skipped} label={label} zh={zh} />
      {p.logs.length > 3 && <details className="pi-earlier">
        <summary>{zh ? '更早的动作' : 'Earlier activity'} · {p.logs.length - 3}</summary>
        <Events logs={p.logs.slice(3)} skipped={steps?.skipped} label={label} zh={zh} />
      </details>}
    </section>}
  </div>;
}
