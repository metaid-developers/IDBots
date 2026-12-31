import React, { useEffect, useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import {
  ArchiveBoxIcon, ArrowUpRightIcon, BellAlertIcon, ChatBubbleLeftEllipsisIcon, CheckCircleIcon,
  ChevronRightIcon, DocumentTextIcon, ExclamationCircleIcon, InformationCircleIcon, MagnifyingGlassIcon, NewspaperIcon, ShoppingBagIcon, XMarkIcon,
  ArrowsRightLeftIcon, ShieldCheckIcon,
} from '@heroicons/react/24/outline';
import { CheckBadgeIcon } from '@heroicons/react/24/solid';
import { hasTask } from './taskLens';
import { deliveryIssueLabel } from '../../../shared/deliveryIssue';
import { StudioNotificationIcon, StudioProcessIcon, StudioTaskIcon } from '../icons/StudioIcons';
import type { ActivityDecision, ActivityProcess } from '../../types/activityCenter';
import { decisionChoices, digestSummary, groupSummary, quoteForStudio, stepReviewTarget, type ActivityRow } from './model';
import { notificationDay, notificationEvent } from './notificationEvent';
import { collaborationRoute, type TaskManager } from './taskLens';

const icons = { reminder:BellAlertIcon, delivery:CheckCircleIcon, blocked:ExclamationCircleIcon, digest:NewspaperIcon,
  tradeReview:ShieldCheckIcon, trade:ArrowsRightLeftIcon,
  incomplete:InformationCircleIcon, system:StudioNotificationIcon, decision:ChatBubbleLeftEllipsisIcon, order:ShoppingBagIcon };

type FeedProps = {
  rows: ActivityRow[];
  zh: boolean;
  loading: boolean;
  error: string;
  target: string;
  archiveView: boolean;
  filter: string;
  section: string;
  limit: number;
  index: Map<string,ActivityProcess>;
  sessionOwners: Map<string,string>;
  onFilter: (text: string) => void;
  onSection: (section: string) => void;
  onArchiveView: () => void;
  onArchive: (key: string) => void;
  onMore: () => void;
  onOpen: (row: ActivityRow, path: string) => void;
  onProcess: (id: string, rowKey: string, trade?: ActivityProcess['trade']) => void;
  onReviewTrade?: (requestId: string) => void;
  onQuote: (text: string) => void;
  onReview: (target: { taskId: string; stepId: string }) => void;
  onManageGroup?: TaskManager;
  history: (p: ActivityProcess) => React.ReactNode;
  previewError: {key:string; message:string} | null;
};

// The edition has already summarized the work. Keep the individual
// processes reachable without appending a long ledger to the summary.
function DigestRecords({row,feed}: {row: ActivityRow; feed: FeedProps}) {
  const digest = row.digest!;
  const {index, zh, onProcess} = feed;
  const [expanded,setExpanded] = React.useState(false);
  const records = () => [...digest.groups].sort((a,b)=>Number(!!b.historicalRequest)-Number(!!a.historicalRequest)
    || Number(!!b.afterBriefing)-Number(!!a.afterBriefing)).map(g => {
    const p = index.get(g.id);
    return <button key={g.id} className="ac-card" onClick={() => onProcess(g.id,row.key)}>
      <span>{p?.title || (zh ? '自主活动' : 'Activity')}
        {g.historicalRequest && <small>{g.historicalRequest}</small>}
        <small>{p?.schedule && p.origin + ' · '}{groupSummary(g,zh)}</small>
      </span><ChevronRightIcon/>
    </button>;
  });
  if (!row.process?.briefing && digest.groups.length <= 3) return <>{records()}</>;
  return <details onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary>{zh ? '查看自主活动明细' : 'Background activity log'} · {digest.groups.length}</summary>
    {expanded && digest.groups.some(g => g.afterBriefing) && <small>
      {zh ? '当日累计 · ' : 'Daily total · '}{digestSummary(digest,zh)}
    </small>}
    {expanded && records()}
  </details>;
}

// Presentation only. A timeout is sometimes supplied as a pseudo-option.
// Require an explicit no-response condition AND a timeout consequence in
// the label. Leave named choices, recommendations and ambiguous lists intact.
function timeoutIndex(options: ReturnType<typeof decisionChoices>) {
  if (options.length < 2) return -1;
  const candidates = options.filter(({label,recommended}) => !recommended && (
    /^(?:不选|未选择|未回复|未响应|未处理)\s*[（(]\s*(?:超时|逾期)(?:后)?\s*[=＝:：→]\s*[^\s）)][^（）()]*[）)]$/u.test(label.trim())
    || /^(?:no response|no reply|no selection)\s*\(\s*timeout\s*[=:→]\s*[^\s)][^()]*\)$/iu.test(label.trim())
  ));
  return candidates.length === 1 ? options.indexOf(candidates[0]) : -1;
}

// Options are informational. Only an explicit Studio reply can decide.
function DecisionChoices({decision,zh}: {decision: ActivityDecision; zh: boolean}) {
  const choices = decisionChoices(decision);
  if (!choices.length) return null;
  const renderChoices = (options: typeof choices) => !options.length ? null :
    <ul className="nf-choices" aria-label={zh ? '备选方案' : 'Options'}>
      {options.map(({label,description,recommended},i) => <li key={i}>
        <strong>{label}</strong>
        {recommended && <span>{zh ? '推荐' : 'Recommended'}</span>}
        {description && description !== label && (description.length > (zh ? 84 : 150)
          ? <details><summary>{zh ? '查看影响与取舍' : 'View trade-offs'}</summary>{description}</details>
          : <small>{description}</small>)}
      </li>)}
    </ul>;
  const index = timeoutIndex(choices);
  if (index < 0) return renderChoices(choices);
  const {label,description} = choices[index];
  return <>
    {renderChoices(choices.slice(0,index))}
    <aside className="nf-timeout">
      <strong>{zh ? '未处理时' : 'If unanswered'}</strong> · {label}
      {description && description !== label && <small>{description}</small>}
    </aside>
    {renderChoices(choices.slice(index+1))}
  </>;
}

function Notice({row,feed}: {row: ActivityRow; feed: FeedProps}) {
  const {zh,onOpen,onProcess,onQuote,archiveView,index,sessionOwners} = feed;
  const {process:p,decision:d,digest} = row;
  const t = (en: string, cn: string) => zh ? cn : en;
  const {title,subject,message,details,briefingBody,source,report,file,kind,urgent,unavailable} = notificationEvent(row,zh);
  const processing = d?.replyState === 'processing';
  const suggestion = !processing && p?.kind !== 'schedule' && d?.recommendation
    && !/^(?:Twin\b|建议|推荐|我建议|我推荐|I (?:suggest|recommend)\b)/i.test(message);
  const verified = kind === 'delivery' && !!report && p?.twinAcceptance?.path === report.path;
  const Icon = verified ? CheckBadgeIcon : icons[kind];
  // Only plain deliveries can move their summary into the action row.
  // Decisions, warnings and briefing text stay visible on their own.
  const openLabel = d ? t('Review file','查看原件') : p?.briefing ? t('Open report','打开日报') : t('Open delivery','打开成果');
  const inlineNote = kind === 'delivery' && !report && message;
  const stamp = new Date(row.at);
  // A fallback wait has no queue item to resolve via chat. Open the exact
  // Studio step instead. Real queued decisions keep the Twin conversation.
  const review = stepReviewTarget(d);
  // The queue projects the primary step as a target even on a single review.
  // Withheld choices indicate an ambiguous scope that Twin must repair first.
  const singleDelivery = d?.id.startsWith('decision:') && d.delivery && !unavailable && !!d.choices?.length
    && d.targets?.length === 1 && d.targets[0].stepId === d.stepId && p?.id === 'task:' + d.targets[0].taskId;
  const discuss = () => p && onQuote(quoteForStudio(p,d,undefined,zh,digest));
  const dismiss = archiveView ? t('Restore','恢复通知') : t('Dismiss','收起通知');
  const focus = useRef<HTMLElement>(null);
  const targeted = feed.target === row.key;
  const unread = row.reminder?.unread && !archiveView ? row.reminder.eventId : '';
  useEffect(() => {
    // A refresh, a background window or a filtered-out reminder isn't a read.
    if (!unread || !focus.current || typeof IntersectionObserver === 'undefined') return;
    let visible = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      clearTimeout(timer);
      if (visible && !document.hidden && document.hasFocus()) {
        timer = setTimeout(() => { void window.electron.notification.markRead([unread]); }, 1000);
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRatio >= 0.5;
      check();
    }, {threshold:0.5});
    observer.observe(focus.current);
    window.addEventListener('focus',check);
    window.addEventListener('blur',check);
    document.addEventListener('visibilitychange',check);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener('focus',check);
      window.removeEventListener('blur',check);
      document.removeEventListener('visibilitychange',check);
    };
  },[unread]);
  useEffect(() => {
    if (targeted && focus.current) {
      focus.current.focus({preventScroll:true});
      focus.current.scrollIntoView({block:'nearest'});
    }
  },[targeted]);
  return <article ref={focus} className="nf-notice" data-kind={kind} data-trade={row.trade?.status} data-reply={d?.replyState} tabIndex={-1} aria-label={title}>
    <div className="nf-text">
      <div className="nf-source">
        <strong><Icon aria-hidden="true"/>{source}</strong>
        {p?.actor && p.actor !== source && <span>{p.actor}</span>}
        {p?.studioChapter && <span>{t('Ch. '+p.studioChapter,'第 '+p.studioChapter+' 章')}</span>}
        <time title={stamp.toLocaleString()}>{row.approval ? t('Expires ', '截止 ') : p?.briefing && t('Published ', '发布于 ')}
          {stamp.toLocaleTimeString(zh?'zh-CN':'en-GB',{hour:'2-digit',minute:'2-digit',second:row.approval?'2-digit':undefined,hourCycle:'h23'})}</time>
        {!urgent && <button className="nf-hide" onClick={() => feed.onArchive(row.key)} aria-label={dismiss} title={dismiss}>
          {archiveView ? t('Restore','恢复') : <XMarkIcon/>}</button>}
      </div>
      <h2>{title}</h2>
      {subject && <small>{subject}</small>}
      {d?.replyState === 'unresolved' && <p role="alert">{singleDelivery
        ? t('Not signed off. Check the file, then reply “Approve” in Studio or request changes.',
          '尚未签收。请先核对原件，再到 Studio 回复「验收通过」或说明修改意见。')
        : t('Your reply did not take effect. Check it in Studio.','回复未生效，请在 Studio 核对。')}</p>}
      {message && !inlineNote && message !== file && <p className="nf-message">{suggestion && <b>{t('Twin suggests ','Twin 建议 ')}</b>}{message}</p>}
      {d && !processing && <>
        <DecisionChoices decision={d} zh={zh}/>
        {unavailable && <p role="alert">{deliveryIssueLabel(d.deliveryIssue ?? p?.deliveryIssue, zh)}</p>}
        {(details.length > 0 || d.report && d.delivery && d.report !== d.delivery) && <details>
          <summary>{d.reviewRequested ? t('Submission and original request','提交说明与原始要求') : t('Why this needs you','为什么需要我决定')}</summary>
          {details.map(({label,value}) => <p key={label}><b>{label}</b> · {value}</p>)}
          {d.report && d.delivery && d.report !== d.delivery && <button onClick={() => onOpen(row,d.report)}>{t('Open briefing','打开验收说明')}</button>}
        </details>}
      </>}
      {(briefingBody || p?.briefing?.hasReplies || (p?.briefing?.versions ?? 0)>1 || digest) && <details className="nf-brief" key={feed.section} open={targeted}>
        <summary>{t('Read briefing','阅读简报')}</summary>
        {p?.briefing && <div className="ac-brief">
          <ReactMarkdown skipHtml allowedElements={['a','p','strong','em','h1','h2','h3','h4','ul','ol','li','br','blockquote','code']} unwrapDisallowed
            urlTransform={url => {
              // Resolve local references to process keys only. Never pass a briefing URL to navigation.
              const session = /^idbots:\/\/session\/([\w-]+)$/.exec(url);
              if (session) return sessionOwners.get(session[1]) ?? '';
              const ref = /^idbots:\/\/process\/((task|schedule|dream):[\w-]+)$/.exec(url);
              return ref && index.get(ref[1])?.kind === ref[2] ? ref[1] : '';
            }}
            components={{a:({href:target,children}) => target
              ? <button className="ac-reference" onClick={() => onProcess(target,row.key)}>{children}<ChevronRightIcon/></button>
              : <>{children}</>}}>
            {briefingBody}
          </ReactMarkdown>
          {(p.briefing.hasReplies || p.briefing.versions>1) && <details>
            <summary>{t('Earlier versions and replies','历史版本与回复')} · {p.briefing.versions}</summary>
            {feed.history(p)}
          </details>}
        </div>}
        {digest && <DigestRecords row={row} feed={feed}/>}
      </details>}
      {feed.previewError?.key === row.key && <p role="alert">{feed.previewError.message}</p>}
      {row.approval && <div className="nf-actions">
        <button className="ac-primary" onClick={() => {
          if (row.approval && row.approval.expiresAt > Date.now()) feed.onReviewTrade?.(row.approval.requestId);
        }}>{t('View trade details','查看交易详情')}<ArrowUpRightIcon/></button>
      </div>}
      {p && row.trade && <div className="nf-actions">
        {hasTask(p) && <button onClick={() => onProcess(p.id,row.key)}><StudioTaskIcon/>{t('View task','查看任务')}</button>}
        <button onClick={() => onProcess(p.id,row.key,row.trade)}>
          <StudioProcessIcon/>{t('View process','查看进程')}
        </button>
      </div>}
      {p && !row.trade && !['system','order'].includes(p.kind) && <div className="nf-actions">
        {inlineNote && <span className="nf-note">{inlineNote}</span>}
        {urgent && !processing && review && <button className="ac-primary" onClick={() => feed.onReview(review)}>
          {d?.reviewRequested ? t('Review submission','去验收') : t('Review step','查看任务步骤')}<ArrowUpRightIcon/></button>}
        {d?.collaboration && feed.onManageGroup &&
          <button className="ac-primary" onClick={() => feed.onManageGroup?.(...collaborationRoute(d.collaboration!))}>
            {t('Review with team','去协作详情处理')}<ArrowUpRightIcon/>
          </button>}
        {urgent && !processing && !review && !d?.collaboration && <button className="ac-primary" onClick={discuss}>{d?t('Decide in Studio','去 Studio 决定'):p.trade?t('Check in Studio','去 Studio 核对'):t('Resume in Studio','去 Studio 继续')}<ArrowUpRightIcon/></button>}
        {!processing && report && <button className={urgent ? '' : 'nf-open'} onClick={() => onOpen(row,report.path)}
          title={file ? openLabel : undefined} aria-label={file ? openLabel + ' · ' + file : undefined}>
          {file && <DocumentTextIcon/>}<span>{file || openLabel}</span><ArrowUpRightIcon/>
        </button>}
        <div className="nf-secondary">
          <button onClick={() => onProcess(p.id,row.key)}>{hasTask(p) ? <><StudioTaskIcon/>{t('View task','查看任务')}</>
            : <><StudioProcessIcon/>{t('View process','查看进程')}</>}</button>
          {!row.reminder && !processing && (!urgent || review) && <button onClick={discuss}><ChatBubbleLeftEllipsisIcon/>{t('Discuss with Twin','和 Twin 讨论')}</button>}
        </div>
      </div>}
    </div>
  </article>;
}

export default function NotificationFeed(feed: FeedProps) {
  const {zh, rows, section, filter, archiveView} = feed;
  const t = (en: string, cn: string) => zh ? cn : en;
  const now = new Date();
  const archiveTitle = archiveView ? t('Back to inbox','返回通知') : t('Archived','已收起');
  const filters = [
    ['', t('All','全部')], ...(!archiveView ? [['attention', t('For you','待处理')]] : []),
    ['results', t('Updates','成果与动态')], ['digest',t('Briefings','简报')], ['system',t('System','系统')],
  ];
  return <div className="nf-scroll">
    <div className="nf-column">
      <div className="nf-controls">
        <div className="nf-tabs">{filters.map(([value,name]) =>
          <button key={value} aria-pressed={section===value} onClick={() => feed.onSection(value)}>{name}</button>)}</div>
        <div className="ac-tools">
          <label><MagnifyingGlassIcon/><input type="search" placeholder={t('Find a notification','搜索通知')} value={filter} onChange={e => feed.onFilter(e.target.value)}/></label>
          <button aria-pressed={archiveView} onClick={feed.onArchiveView} title={archiveTitle} aria-label={archiveTitle}>
            <ArchiveBoxIcon/>{archiveView && archiveTitle}</button>
        </div>
      </div>
      {feed.error && <p role="alert">{feed.error}</p>}
      {feed.loading && !feed.error && <p>{t('Loading…','正在读取…')}</p>}
      {!rows.length && !feed.loading && !feed.error && <div className="ac-empty">
        <StudioNotificationIcon/><h2>{filter ? t('No matching notifications','未找到相关通知') : archiveView ? t('No archived notifications','没有已收起的通知') :
          section==='attention'?t('All clear','暂时没有需要你处理的事'):t('No updates here yet','暂无新通知')}</h2></div>}
      {rows.slice(0,feed.limit).map((row,i) => {
        const day = notificationDay(row,zh,now);
        return <React.Fragment key={row.key}>
          {(!i || notificationDay(rows[i-1],zh,now)!==day) && <h3>{day}</h3>}
          <Notice row={row} feed={feed}/>
        </React.Fragment>;
      })}
      {rows.length>feed.limit && <button onClick={feed.onMore}>{t('Show more','加载更多')} · {rows.length-feed.limit}</button>}
    </div>
  </div>;
}
