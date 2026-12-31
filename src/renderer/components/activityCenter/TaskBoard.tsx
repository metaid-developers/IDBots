import React from 'react';
import {
  ArchiveBoxIcon, BellAlertIcon, ChevronDownIcon, ClockIcon, DocumentTextIcon,
  PlayCircleIcon, UserCircleIcon, UserGroupIcon,
} from '@heroicons/react/24/outline';
import type { ActivityProcess } from '../../types/activityCenter';
import { primaryReportFor, taskDecisionHint, type ActivityRow } from './model';
import { scheduleFilter } from './processList';
import { deliveryIssueLabel } from '../../../shared/deliveryIssue';
import { responsibilityText, taskPhase } from './taskLens';

type BoardProps = {
  rows: ActivityRow[];
  zh: boolean;
  label: (key: string) => string;
  tierFor?: (task: ActivityProcess) => string;
  onSelect: (p: ActivityProcess) => void;
};
type CardProps = Omit<BoardProps, 'rows'>;

const lanes = [
  { key: 'owner', en: 'Needs me', cn: '等我处理', icon: BellAlertIcon },
  { key: 'running', en: 'In progress', cn: '执行中', icon: PlayCircleIcon },
  { key: 'waiting', en: 'Waiting & review', cn: '等待与复核', icon: ClockIcon },
  { key: 'closed', en: 'Ended', cn: '已结束', icon: ArchiveBoxIcon },
] as const;
type Lane = typeof lanes[number];
const pageSize = 24;
const inProgress = new Set(['active', 'working', 'running', 'in_progress', 'planning', 'defining',
  'assigned', 'revising', 'consolidating', 'resuming']);
const ended = new Set(['completed', 'completed_empty', 'done', 'success', 'accepted', 'resolved',
  'failed', 'cancelled', 'error', 'error_retried', 'timed_out', 'timeout', 'crashed', 'skipped', 'stopped', 'idle', 'unavailable', 'unverified']);

function openReview(p: ActivityProcess) {
  return p.reviews?.find(r => !['guidance', 'archive'].includes(r.disposition));
}

// An acknowledgement in flight, a guest submission, or an old follow-up
// hint must never invite another owner action.
function laneFor(p: ActivityProcess): Lane['key'] {
  if (p.blocker || p.decisions.some(d => d.replyState !== 'processing')) return 'owner';
  const phase = taskPhase(p);
  if (inProgress.has(phase) || (phase === 'queued' && p.kind === 'task' && p.state === 'active')) return 'running';
  if (ended.has(phase) && !openReview(p)) return 'closed';
  return 'waiting';
}

export function boardLanes(rows: ActivityRow[]) {
  const groups: Record<Lane['key'], ActivityProcess[]> = { owner: [], running: [], waiting: [], closed: [] };
  for (const { process } of rows) {
    if (process) groups[laneFor(process)].push(process);
  }
  return lanes.filter(lane => groups[lane.key].length).map(lane => ({
    lane, tasks: groups[lane.key].sort((a,b) => {
      if (lane.key === 'waiting') {
        // Keep reviews ahead of routine firings, then show the nearest run.
        const due = (p:ActivityProcess) => p.schedule && !openReview(p) && !p.decisions.length ? p.next || Infinity : 0;
        const delta = due(a) - due(b);
        if (delta) return delta;
      }
      return b.at - a.at;
    }),
  }));
}

const dates = ['en-GB', 'zh-CN'].map(locale => new Intl.DateTimeFormat(locale, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
}));
function stamp(at: number, zh: boolean) {
  return at && Number.isFinite(new Date(at).getTime()) ? dates[Number(zh)].format(at) : '';
}

function BoardCard({ task: p, zh, label, tierFor, onSelect }: CardProps & { task: ActivityProcess }) {
  const t = (en: string, cn: string) => zh ? cn : en;
  const phase = taskPhase(p);
  const tier = tierFor?.(p);
  const { who, next, focus, activity } = responsibilityText(p, zh);
  const choice = p.decisions.find(d => d.replyState !== 'processing');
  const review = openReview(p);
  const result = phase === 'done' && primaryReportFor(p);
  const file = result && result.path.split(/[\\/]/).pop();
  const team = p.kind === 'collaboration' ? p.collaboration : undefined;
  const guest = team?.role === 'participant';
  const type = team?.source === 'metaTask' ? 'MetaTask' : team?.source === 'openTeam' ? 'OpenTeam'
    : label(scheduleFilter(p) || p.kind);
  const revision = p.runs?.find(r => r.revisesVersion && ['queued','running'].includes(r.state));
  const person = revision ? who : guest ? team.localBots.join(zh ? '、' : ', ') || t('Participant', '我方参与')
    : (phase === 'assigned' || (activity && focus)) && next ? next : who;
  const Icon = team ? UserGroupIcon : UserCircleIcon;
  const steps = p.steps;
  const progress = steps && steps.total > 0
    ? [(p.unverifiedReport || p.deliveryUnavailable ? t('Steps','步骤') : label('accepted')) + ' ' + steps.accepted + '/' + steps.total,
        steps.skipped ? label('skipped') + ' ' + steps.skipped : ''].filter(Boolean).join(' · ')
    : type;
  const status = file && p.twinAcceptance ? t('Accepted by Twin', 'Twin 已验收')
    : phase === 'error_retried' ? t('Failed · retried', '失败后已重试')
    : phase === 'waiting_owner' && !choice ? t('Awaiting confirmation', '等待确认') : label(phase);
  const title = p.schedule?.source === 'dream' ? p.title.replace(/^\[Practice\]\s*/i,'') || p.title : p.title;

  let hint = '';
  if (p.blocker) hint = p.blocker.reason || p.blocker.step || next;
  else if (choice) hint = taskDecisionHint(p,choice,zh) || next;
  else if (p.trade) hint = p.trade.headline;
  else if (revision) hint = t(`${revision.actor} is revising v${revision.revisesVersion} · previous version retained`,
    `${revision.actor} 正在修订第 ${revision.revisesVersion} 版 · 原稿已保留`);
  else if (file) hint = file;
  else if (phase === 'unavailable') hint = deliveryIssueLabel(p.deliveryIssue, zh);
  else if (phase === 'processingReply') hint = '';
  else if (review) hint = review.reviewer + ' · ' + t('Review pending', '尚待复核');
  else if (p.schedule) {
    if (p.next && (phase === 'scheduled' || phase === 'scheduledOnce')) hint = t('Next run · ', '下次运行 · ') + stamp(p.next, zh);
    else if (p.schedule.purpose !== p.title) hint = p.schedule.purpose;
  } else if (['verifying','reconciling','interrupted','resuming'].includes(phase)) hint = next;
  else if (focus && focus !== p.title) hint = focus;
  else if (activity) hint = activity;
  else if (next && next !== person && next !== status) hint = next;

  return <button type="button" className="tb-card" onClick={() => onSelect(p)}>
    <span className="tb-line">
      <span className="tb-phase" title={status}>{status}{tier && ' · ' + label(tier)}</span>
      <time>{p.studioChapter && t('Ch. '+p.studioChapter+' · ', '第 '+p.studioChapter+' 章 · ')}{stamp(p.at, zh)}</time>
    </span>
    <strong title={p.title}>{title}</strong>
    {hint && <span className="tb-hint">{file && hint === file && <DocumentTextIcon/>}<span title={hint}>{hint}</span></span>}
    <span className="tb-line tb-foot">
      <span className="tb-person"><Icon/><span title={person}>{person}</span></span>
      <span title={progress}>{progress}</span>
    </span>
  </button>;
}

function BoardLane({ lane, tasks, wide, ...props }: CardProps & { lane: Lane; tasks: ActivityProcess[]; wide: boolean }) {
  const id = React.useId();
  const [limit, setLimit] = React.useState(pageSize);
  const remaining = tasks.length - limit;
  const Icon = lane.icon;
  return <div className="tb-lane" data-lane={lane.key} data-wide={wide} role="group" aria-labelledby={id}>
    <h2 id={id}><Icon/>{props.zh ? lane.cn : lane.en}<span>{tasks.length}</span></h2>
    <div className="tb-deck">
      {tasks.slice(0, limit).map(task => <BoardCard key={task.id} task={task} {...props}/>)}
      {remaining > 0 && <button type="button" className="tb-more" onClick={() => setLimit(n => n + pageSize)}>
        <ChevronDownIcon/>{props.zh ? '显示更多 · 还有 ' + remaining + ' 项' : 'Show more · ' + remaining + ' left'}
      </button>}
    </div>
  </div>;
}

export default function TaskBoard({ rows, ...props }: BoardProps) {
  const groups = React.useMemo(() => boardLanes(rows), [rows]);
  return <div className="th-board" data-lanes={groups.length}>
    {groups.map(({ lane, tasks }) => <BoardLane key={lane.key} lane={lane} tasks={tasks}
      wide={groups.length === 2 && tasks.length >= 4 && groups.some(g => g.tasks.length < 3)} {...props}/>)}
  </div>;
}
