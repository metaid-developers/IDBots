import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRightIcon, ClockIcon,
  MagnifyingGlassIcon, XMarkIcon } from '@heroicons/react/24/outline';
import type { ActivityProcess, ActivityRun, ActivitySnapshot } from '../../types/activityCenter';
import BackgroundSummary, { validBackgroundFilter } from './BackgroundSummary';
import { processStatus } from './processList';
import { StudioNotificationIcon, StudioProcessIcon, StudioTaskIcon } from '../icons/StudioIcons';
import { hasTask, taskPhase } from './taskLens';
import { DerivedSchedules } from './TaskOverview';
import { ProcessRun } from './ProcessInspector';
import RunLog from './RunLog';
import { continuationEntry, locateProcess, matchEntry, processLedger, processReadingTarget, ruleEntries, ruleOrigin, runPhase,
  type Entry, type LedgerTab, type Located, type ProcessTarget, type RunPhase } from './processLedger';

type Props = {
  snapshot:ActivitySnapshot;
  target:ProcessTarget|null;
  zh:boolean;
  label:(id:string) => string;
  onTask:(id:string) => void;
  onDecision:(id:string) => void;
  onSchedule:(id:string) => void;
};
const times = ['en-GB','zh-CN'].map(locale => new Intl.DateTimeFormat(locale,{
  month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',
}));
function stamp(at:number|undefined,zh:boolean) {
  return at && Number.isFinite(new Date(at).getTime()) ? times[Number(zh)].format(at) : '—';
}
export function duration(start:number|undefined, end:number|undefined,zh:boolean) {
  if (!start || !end || end < start || !Number.isFinite(end-start)) return '—';
  const seconds = Math.floor((end-start)/1000);
  if (!seconds) return zh ? '不足 1 秒' : '<1s';
  const h = Math.floor(seconds/3600), m = Math.floor(seconds/60)%60, s = seconds%60;
  return [h && h+(zh?' 小时':'h'),m && m+(zh?' 分':'m'),!h && s && s+(zh?' 秒':'s')].filter(Boolean).join(' ');
}

function displayTitle(owner:ActivityProcess, run?:ActivityRun) {
  if (run?.kind === 'supervision' && owner.kind === 'task') return owner.title;
  const title = run?.title || owner.title;
  return owner.schedule?.source === 'dream' ? title.replace(/^\[Practice\]\s*/i,'') || title : title;
}

// A timed-out approval and a refusal share one lifecycle state. A partial
// fill can also end the run. Prefer evidence specific to this execution.
function tradeLabel({run,owner}:Entry,zh:boolean) {
  const status = run?.kind === 'orderbook'
    ? run.tradeStatus ?? (owner.trade?.runId === run.id ? owner.trade.status : undefined)
    : !run && owner.kind === 'order' ? owner.trade?.status : undefined;
  switch (status) {
    case 'verified': return zh ? '已核实' : 'Verified';
    case 'expired': return zh ? '授权超时' : 'Expired';
    case 'denied': return zh ? '已拒绝' : 'Declined';
    case 'not_submitted': return zh ? '未提交' : 'Not sent';
    case 'unknown': return zh ? '待核实' : 'Unverified';
    case 'execution_error': return zh ? '执行出错' : 'Error';
    case 'partial': return zh ? '部分成交' : 'Partial';
    default: return undefined;
  }
}

const pageSize = 80;
export default function ProcessCenter({snapshot,target,zh,label,onTask,onDecision,onSchedule}:Props) {
  const t = (en:string,cn:string) => zh ? cn : en;
  const ledger = useMemo(() => processLedger(snapshot),[snapshot]);
  const [view,setView] = useState<Located|null>(null);
  const [query,setQuery] = useState('');
  const [phase,setPhase] = useState<RunPhase|''>('');
  const [kind,setKind] = useState('');
  const [limit,setLimit] = useState(pageSize);
  const selected = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const initial = useMemo(() => locateProcess(ledger,target),[ledger,target]);
  useLayoutEffect(() => {
    if (view) return;
    const opened = processReadingTarget(target,initial);
    if (opened) setView(opened);
  },[view,target,initial]);
  const {tab,owner:focus,id,missing,period=''} = view ?? initial;
  const scope = focus && ledger.events.find(e => e.id === focus)?.owner;
  const rules = useMemo(() => ruleEntries(ledger,period),[ledger,period]);
  const candidates:Entry[] = tab === 'runs' ? ledger.runs : tab === 'rules' ? rules : ledger.events;
  const sourceOf = (e:Entry) => tab === 'rules' ? ruleOrigin(e.owner) : e.run?.kind ?? e.owner.kind;
  const sourceLabel = (key:string) => key === 'worker' ? t('Worker','编排执行')
    : key === 'orderbook' ? t('Orderbook trade','订单簿交易') : label(key);
  const entryLabel = (entry:Entry) => {
    const source = sourceLabel(sourceOf(entry));
    const n = entry.run?.kind === 'worker' && entry.run.attemptNumber;
    return n ? source + ' · ' + t(`Attempt ${n}`,`第 ${n} 次`) : source;
  };
  const kinds:string[] = [...new Set(candidates.map(sourceOf))];
  if (tab === 'rules' && candidates.some(e => e.owner.schedule?.historicalRequest)) kinds.push('requests');
  if (tab === 'events' && candidates.some(e => e.owner.followUps?.length)) kinds.push('hints');
  const matches = candidates.filter(e => (!focus || e.owner.id === focus) && matchEntry(e,query) &&
    (kind === 'requests' ? e.owner.schedule?.historicalRequest : kind === 'hints' ? e.owner.followUps?.length : !kind || sourceOf(e) === kind));
  const rows = !phase ? matches : matches.filter(e => e.run && runPhase(e.run.state) === phase);
  const active = missing ? undefined : id ? rows.find(e => id === e.id) : rows[0];
  const p = active?.owner;
  const run = active?.run;
  const continuation = continuationEntry(ledger,active);
  const link = p && ledger.events.find(e => e.id === p.sourceId);
  const related = p && ledger.runs.filter(e => e.owner.id === p.id);
  const decision = p?.decisions.find(d => d.replyState !== 'processing') ?? p?.decisions[0];
  const change = (next:Located) => {
    setView(next);
    list.current?.scrollTo(0,0);
    setPhase('');
    setKind('');
    setQuery('');
    setLimit(pageSize);
  };
  const resetSelection = () => {
    setView({tab,owner:focus,period});
    setLimit(pageSize);
    list.current?.scrollTo(0,0);
  };
  useEffect(() => {
    if (tab === 'rules' && period && !validBackgroundFilter(ledger.rules,period)) setView({tab});
  },[tab,period,ledger]);
  const offset = id && active ? rows.indexOf(active) : -1;
  const visible = offset >= 0 && offset < limit;
  useLayoutEffect(() => {
    if (offset >= limit) setLimit(offset+1);
  },[offset,limit]);
  useLayoutEffect(() => {
    if (visible) selected.current?.scrollIntoView({block:'nearest'});
  },[tab,id,visible]);
  const tabs: [LedgerTab,string,number][] = [
    ['runs',t('Executions','执行记录'),ledger.runs.length],
    ['rules',t('Schedules','定时规则'),ledger.rules.length],
    ['events',t('Activity log','活动日志'),ledger.events.length],
  ];
  const phases: [RunPhase|'',string][] = [
    ['',t('All','全部')],['live',t('Running','运行中')],['queued',t('Queued','排队中')],
    ['failed',t('Failed','失败记录')],['finished',t('Ended','已结束')],['skipped',t('Skipped','已跳过')],
  ];
  if (phase === 'interrupted' || matches.some(e => e.run?.state === 'interrupted')) {
    phases.splice(3,0,['interrupted',t('Interrupted','已中断')]);
  }
  if (phase === 'waiting' || matches.some(e => e.run?.state === 'waiting_external')) phases.splice(3,0,['waiting',t('Waiting','等待核对')]);
  // Execution rows describe one attempt. The activity log describes the
  // current task, including who needs to act after that attempt finished.
  const state = ({run,owner}:Entry) => run?.state ?? (owner.kind === 'task'
    ? taskPhase(owner) : processStatus(owner));
  const eventLink = (id:string) => change({tab:'events',id});
  const ruleLink = (key:string) => change(locateProcess(ledger,{kind:'parent',key}));
  const empty = missing || (id && !active);
  const studio = tab === 'runs' && !focus && !missing && !kind && !query.trim() ? snapshot.activeStudio : undefined;
  return <>
    <div className="pc-tools">
      <div className="pc-tabs" role="group" aria-label={t('Process views','进程视图')}>
        {tabs.map(([key,title,n]) => <button key={key} aria-pressed={key===tab} onClick={() => change({tab:key})}>
          {title}<span>{n}</span></button>)}
      </div>
      <div className="ac-tools">
        <label><MagnifyingGlassIcon/><input type="search" value={query}
          placeholder={t('Search name, bot or ID','搜索名称、Bot 或编号')}
          onChange={e => {resetSelection();setQuery(e.target.value);}}/></label>
      </div>
      <select className="ac-section" value={kind} aria-label={t('Source','来源')}
        onChange={e => {resetSelection();setKind(e.target.value);}}>
        <option value="">{t('All sources','全部来源')}</option>
        {kind && !kinds.includes(kind) && <option value={kind}>{sourceLabel(kind)} · 0</option>}
        {kinds.map(k => <option key={k} value={k}>{sourceLabel(k)}</option>)}
      </select>
    </div>
    {scope && <div className="pc-focus"><button onClick={() => change({tab})}>
      <span>{scope.title}</span><XMarkIcon aria-label={t('Clear scope','取消限定')}/></button></div>}
    {tab==='rules' && <BackgroundSummary rows={ledger.rules} zh={zh} value={period}
      ruleLimit={snapshot.autonomousRuleLimit} onChange={value => change({tab,period:value})}/>}
    {!!studio?.length && <div className="pc-presence" role="status">
      <span className="pc-status" data-state="live">{studio.map(s => s.actor).join(zh ? '、' : ', ')}
        {zh ? ' 正在处理 Studio 工作' : studio.length === 1 ? ' is working in Studio' : ' are working in Studio'}</span>
      <span>{t('Counts below cover execution records only.','下方仅统计执行记录。')}</span>
    </div>}
    {tab==='runs' && <div className="pc-phases" role="group" aria-label={t('Execution state','执行状态')}>
      {phases.map(([key,title]) => {
        const n = key ? matches.filter(e => runPhase(e.run!.state) === key).length : matches.length;
        return <button key={key} data-state={key} aria-pressed={phase===key}
          onClick={() => {resetSelection();setPhase(key);}}>{title}<b>{n}</b></button>;
      })}
    </div>}
    <div className="pc-split">
      <div className="pc-ledger" ref={list}>
        <div className="pc-columns pc-head">
          <span>{tab==='runs' ? t('Execution','执行项') : tab==='rules' ? t('Rule','规则') : t('Activity','活动')}</span>
          <span>Bot</span><span>{t('State','状态')}</span>
          <span>{tab==='rules' ? t('Next run','下次运行') : t('Updated','更新于')}</span>
        </div>
        {empty && <div className="pc-missing" role="status">
          {t('This record could not be located.','未能定位这条记录。')}
          <button onClick={() => change({tab})}>{t('Show all','查看全部')}</button>
        </div>}
        {!rows.length && !empty && <div className="ac-empty">{t('No matching records','暂无匹配记录')}</div>}
        {rows.slice(0,limit).map(entry => {
          const actor = entry.run?.actor || entry.owner.actor || '—';
          const selectedRow = entry === active;
          const info = state(entry);
          const title = displayTitle(entry.owner,entry.run);
          const origin = entry.run ? entryLabel(entry) : entry.owner.origin || label(entry.owner.kind);
          const at = tab === 'rules' ? entry.owner.next : entry.run?.at ?? entry.owner.at;
          return <button className="pc-columns pc-entry" key={entry.id} aria-pressed={selectedRow}
            ref={selectedRow ? selected : null} onClick={() => setView({tab,id:entry.id,owner:focus,period})}>
            <span><strong title={title}>{title}</strong>
              {origin !== title && <small>{origin}</small>}</span>
            <span title={actor}>{actor}</span><span className="pc-status" data-state={runPhase(info)}>{tradeLabel(entry,zh) ?? label(info)}</span>
            <time>{stamp(at,zh)}</time>
          </button>;
        })}
        {limit<rows.length && <button onClick={() => setLimit(n => n + pageSize)}>{t('Load more','加载更多')} · {rows.length-limit}</button>}
      </div>
      <div className="pc-inspector" key={tab+':'+active?.id}>
        {active && p ? <>
          <div className="pc-caption"><span>{entryLabel(active)}{p.studioChapter && t(' · Ch. '+p.studioChapter,' · 第 '+p.studioChapter+' 章')}</span>
            <span className="pc-status" data-state={runPhase(state(active))}>{tradeLabel(active,zh) ?? label(state(active))}</span></div>
          <h2>{displayTitle(p,run)}</h2>
          {run && <><dl>
            <dt>{t('Executor','执行方')}</dt><dd>{run.actor || '—'}{run.botId && ' · #'+run.botId}</dd>
            {run.kind === 'supervision' || run.kind === 'orderbook' ? <>
              <dt>{t('Last update','最近更新')}</dt><dd>{stamp(run.at,zh)}</dd>
            </> : <>
              <dt>{t('Started','开始')}</dt><dd>{stamp(run.startedAt,zh)}</dd>
              <dt>{t('Ended','结束')}</dt><dd>{stamp(run.endedAt,zh)}</dd>
              <dt>{t('Duration','耗时')}</dt><dd>{duration(run.startedAt,run.endedAt,zh)}</dd>
            </>}
          </dl>
          {continuation?.run ? <button type="button" className="pc-link"
            onClick={() => change({tab:'runs',owner:p.id,id:continuation.id})}>
            {t('Desktop closed. View attempt ' + continuation.run.attemptNumber,
              '应用退出，查看第 ' + continuation.run.attemptNumber + ' 次执行')}
            {' · '}{continuation.run.actor}{' · '}{label(continuation.run.state)}<ArrowUpRightIcon/>
          </button> : run.detail && <p>{run.detail}</p>}
          {run.kind === 'orderbook' ? null : run.kind === 'supervision'
            ? <p>{t('This record shows the latest supervision state across all review rounds.',
              '同一项督办的多轮核验共用一条记录，只显示最新状态。')}</p>
            : <RunLog key={run.id} run={run} zh={zh}/>}
          </>}
          {tab === 'events' && <>
            <ProcessRun process={p} zh={zh} label={label}/>
            {!!p.followUps?.length && <details>
              <summary>{label('hints')} · {p.followUps.length}</summary>
              <small>{t('Detected in past replies. Only current decisions count as pending.',
                '根据历史回复自动标记。只有当前仍在等待处理的决定才计入待办。')}</small>
              {p.followUps.map((hint,i) => <div className="ac-event" key={i}>
                <time>{stamp(hint.at,zh)}</time><p>{hint.summary}</p></div>)}
            </details>}
          </>}
          {tab === 'rules' && <>
            <ProcessRun process={p} zh={zh} label={label} page="overview"/>
            {p.stop && <p>{t('Stop condition','停止条件')} · {p.stop}</p>}
          </>}
          {link && <button className="pc-link" onClick={() => eventLink(link.id)}>{t('Origin','来源')} · {link.owner.title}<ArrowUpRightIcon/></button>}
          {tab === 'events' && <DerivedSchedules source={p} all={snapshot.processes} zh={zh} label={label} onSelect={ruleLink}/>}
          <section className="pc-links">
            {hasTask(p) && <button onClick={() => onTask(p.id)}><StudioTaskIcon/>{t('View task','查看任务')} · {p.title}<ArrowUpRightIcon/></button>}
            {tab !== 'events' && <button onClick={() => eventLink(p.id)}><StudioProcessIcon/>{t('Activity log','活动日志')} · {displayTitle(p)}</button>}
            {tab !== 'runs' && !!related?.length && <button onClick={() => change({tab:'runs',owner:p.id})}>
              <StudioProcessIcon/>{t('Related executions','相关执行')} · {related.length}</button>}
            {p.schedule && <button onClick={() => tab==='rules' ? onSchedule(p.id.slice('schedule:'.length)) : ruleLink(p.id)}>
              <ClockIcon/>{tab==='rules' ? t('Manage in Tasks','去任务中心管理规则') : t('View schedule','查看定时规则')}<ArrowUpRightIcon/></button>}
            {(decision || p.blocker) && <button onClick={() => onDecision(decision?.id ?? 'blocked:'+p.id)}>
              <StudioNotificationIcon/>{t('View notification','查看通知')}</button>}
          </section>
          <details><summary>{t('Record IDs','记录编号')}</summary>
            <small>{run && <>{run.id}<br/></>}{p.id}</small>
          </details>
        </> : <div className="ac-empty">{t('Select a record to inspect','选择一项查看详情')}</div>}
      </div>
    </div>
  </>;
}
