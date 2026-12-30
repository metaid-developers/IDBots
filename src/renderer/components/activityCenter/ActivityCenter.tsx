import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { PlusIcon, ListBulletIcon, ChevronDoubleRightIcon, ViewColumnsIcon, ClockIcon, UserGroupIcon } from '@heroicons/react/24/outline';
import type { RootState } from '../../store';
import { openTaskReview, selectTask } from '../../store/slices/longTermTaskSlice';
import { AdjustmentsHorizontalIcon, ArrowsPointingInIcon, ArrowsPointingOutIcon, ChevronLeftIcon, ArrowPathIcon, ChevronRightIcon, DocumentTextIcon, MagnifyingGlassIcon, XMarkIcon, ChatBubbleLeftEllipsisIcon, ArrowUpRightIcon } from '@heroicons/react/24/outline';
import { processRows, processStatus } from './processList';
import { openOrderbookApproval } from '../cowork/orderbookApproval';
import { tradeTarget } from './processLedger';
import { ProcessRowContent, ProcessRun } from './ProcessInspector';
import NotificationFeed from './NotificationFeed';
import './notificationFeed.css';
import './processInspector.css';
import ActivityDeliveries from './ActivityDeliveries';
import { centerParent, escapeAction, tabBoundary } from './centerWindow';
import { StudioNotificationIcon, StudioProcessIcon, StudioTaskIcon } from '../icons/StudioIcons';
import DailyReportSection from '../metabots/DailyReportSection';
import type { ActivityLog, ActivityProcess, CenterMode } from '../../types/activityCenter';
import { i18nService } from '../../services/i18n';
import { reportPreviewUri } from './reportPreview';
import { latestDeliveryFirst, localDeliveryFor, primaryReportFor, stepReviewTarget, taskDecisionHint, buildRows, briefingKey, quoteForStudio, type ActivityRow } from './model';
import type { useActivity } from './useActivity';
import { findTaskTarget } from './TaskNavigation';
import { groupTasks, goalScopes, hasTask, taskAliases, taskPhase, taskScope, taskTier, type TaskManager, type TaskScope, type TaskPage } from './taskLens';
import { TaskOverview, ReviewEvidence, TaskReport, TaskReferences, DerivedSchedules } from './TaskOverview';
import './taskHub.css';
import './activityCenter.css';
import TaskBoard from './TaskBoard';
import './taskBoard.css';
import ProcessCenter from './ProcessCenter';
import ActivityProgress from './ActivityProgress';
import './processCenter.css';
import './backgroundSummary.css';

const ManagedDetail = React.lazy(() => import('../longTermTasks/LongTermTaskDetail'));
const TaskSources = React.lazy(() => import('./TaskSources'));

const ARCHIVE = 'idbots.activity.hidden.v1';
function loadArchive(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(ARCHIVE) || '[]');
    return Array.isArray(saved) ? saved.filter(s => typeof s === 'string') : [];
  } catch { return []; }
}
const translations: Record<string, [string,string]> = {
  requests:['Earlier requests to verify','待核实的历史请求'],
  personal:['User schedules','用户指定'], autonomous:['Other autonomous rules','其他自主规则'],
  otherRules:['Other sources','其他来源'],
  viaSurf:['From surfing','冲浪衍生'], viaDream:['Dream practice','梦境练习'],
  scheduledOnce:['Scheduled','待执行'], completed_empty:['No output','无输出'],
  crashed:['Crashed','异常退出'], timeout:['Timed out','超时'],
  interrupted:['Interrupted','已中断'], resuming:['Checking interruption','核对中断进度'],
  reconciling:['Related work pending','关联工作未收尾'],
  'terminal-failed':['Failed','失败'], recovering:['Recovering','恢复中'], error_retried:['Retried','已重试'],
  canceled:['Canceled','已取消'],
  blocked:['Blocked','已阻塞'],
  twinReview:['Twin review','由 Twin 复核'],
  unverified:['Review unverified','验收凭据不足'],
  inactive:['Past schedules','历史定时任务'], hints:['Automatic follow-up hints','自动跟进提示'],
  process:['Process center','进程中心'], notification:['Notification center','通知中心'],
  mine:['My tasks','我委派的'], joined:['Joined','我参与的'], background:['Background','后台'], records:['Records','记录'],
  long:['Long-term','长期'], regular:['Regular','常规'], collaboration:['Team','多人协作'],
  assigned:['Assigned','已安排'], working:['Working','执行中'], verifying:['Checking','复验中'],
  revising:['Revising','返修中'], consolidating:['Consolidating','收尾中'], unavailable:['Check file','原件待核对'],
  hostReview:['With host','等主办方验收'],
  attention:['Your decision','需要你决定'], active:['In progress','正在推进'], automatic:['Automation','自动运行'],
  history:['History','历史记录'], studio:['Studio logs','Studio 记录'], digest:['Daily briefings','每日简报'],
  results:['Deliveries & updates','成果与进展'], system:['System','系统通知'],
  orchestration:['Delegation','编排'], task:['Task','任务'], schedule:['Schedule','定时任务'],
  supervision:['Supervision','督办'], report:['Report','报告'], dream:['Dream','梦境'], surf:['Surf','冲浪'],
  order:['Order','订单'], done:['Done','已完成'], completed:['Completed','已完成'], success:['Succeeded','成功'], resolved:['Resolved','已处理'],
  accepted:['Accepted','已验收'], error:['Error','错误'], failed:['Failed','失败'], timed_out:['Timed out','超时'],
  running:['Running','运行中'], in_progress:['In progress','推进中'], waiting_input:['Waiting for input','等待输入'],
  waiting_external:['External dependency','等待外部条件'], waiting_owner:['Needs your decision','等你决定'],
  processingReply:['Twin is processing your reply','Twin 正在处理回复'],
  review:['Under review','复核中'], pending:['Pending','待开始'], planning:['Planning','规划中'], scheduled:['Scheduled','等待下次运行'],
  paused:['Paused','已暂停'], stopped:['Stopped','已停止'], idle:['Idle','空闲'], cancelled:['Cancelled','已取消'],
  queued:['Queued','已排队'], presenting:['Presented','已呈报'], defining:['Defining','立项中'], skipped:['Skipped','已跳过'],
  user:['Input','输入'], assistant:['Reply','回复'], tool_use:['Action','动作'], tool_result:['Result','结果'],
};
const stamp = (at: number, zh: boolean) => at ? new Date(at).toLocaleString(zh ? 'zh-CN':'en-GB', {
  month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false,
}) : '—';
const filename = (file: string) => file.split(/[\\/]/).pop() || file;

function Transcript({ process, zh }: { process: ActivityProcess; zh: boolean }) {
  const editions = process.briefing?.earlierEditions ? 'briefing:' + process.briefing.day : '';
  const surf = process.schedule?.sourceSessionId;
  const [session, setSession] = useState(editions || (!process.schedule && process.sessions.length === 1 ? process.sessions[0] : ''));
  const [logs, setLogs] = useState<ActivityLog[] | null>(null);
  const [error,setError] = useState(false);
  useEffect(() => {
    if (!session) return;
    let alive = true;
    const load = async () => {
      try {
        const response = await window.electron.activityCenter!.log(session);
        if (!alive) return;
        if (response.success === false) throw new Error(response.error);
        setLogs(response.data);
        setError(false);
      } catch { if (alive) setError(true); }
    };
    void load();
    return () => { alive = false; };
  },[session,process.at]);
  return <section>
    <select value={session} aria-label={zh?'选择会话日志':'Select a log'} onChange={e => { setSession(e.target.value); setLogs(null); setError(false); }}>
      <option value="">{zh ? '按需读取最近 80 条记录' : 'Load the latest 80 entries'}</option>
      {editions && <option value={editions}>{zh ? '此前的简报版本' : 'Previous briefing editions'}</option>}
      {surf && <option value={surf}>{zh ? '发起任务的冲浪记录' : 'Originating surf log'}</option>}
      {process.sessions.map((id,i)=><option key={id} value={id}>
        {(zh ? '记录 ' : 'Log ') + (i+1)}
      </option>)}
    </select>
    {session && (error ? <p>{zh?'读取失败':'Could not load log'}</p> : !logs ? '…' : !logs.length ?
      <p>{zh?'此记录没有可展示的后台日志。':'No background messages available.'}</p> :
      logs.map((l,i)=><details key={i}><summary>{stamp(l.at,zh)} · {translations[l.actor]?.[zh?1:0] || l.actor} · {l.text.slice(0,55)}</summary><p>{l.text}</p></details>))}
  </section>;
}

type Props = {
  activity: ReturnType<typeof useActivity>;
  onNewTask: () => void;
  onQuote: (text: string) => void;
  onPreview: (uri: string, name: string, text: string) => void;
};
export function ActivityCenter({ activity, onQuote, onPreview, onNewTask }: Props) {
  const { mode, setMode, snapshot, error, refresh, tradeReviews } = activity;
  const zh = i18nService.getLanguage() === 'zh';
  const t = (en: string, cn: string) => zh ? cn : en;
  const label = (id: string) => translations[id]?.[zh?1:0] || id;
  const dispatch = useDispatch();
  const board = useSelector((s: RootState) => s.longTermTask.board);
  const tierUnavailable = useSelector((s:RootState) => !s.longTermTask.board &&
    !!(s.longTermTask.error || s.longTermTask.bridgeMissingReason));
  const selectedTask = useSelector((s: RootState) => s.longTermTask.selectedTaskId);
  const cards = useMemo(() => new Map(board?.cards.map(c => [c.id,c])),[board]);
  const [scope,setScope] = useState<TaskScope>('mine');
  const [page,setPage] = useState<TaskPage>('overview');
  const [kanban,setKanban] = useState(true);
  const sourceFromMonitor = useRef('');
  const sourceFromFeed = useRef(false);
  const onManageGroup: TaskManager = (id, scope) => activity.openSource(scope,id);
  const onManageSchedule = (id:string) => activity.openSource('schedule',id);
  const sourceTarget = mode === 'task' ? activity.source : null;
  const [manage,setManage] = useState(false);
  const managing = mode === 'task' && manage && !!selectedTask;
  const [filter,setFilter] = useState('');
  const [selection,setSelection] = useState({ task:'', notification:'' });
  const [archived,setArchived] = useState(loadArchive);
  const [archiveView,setArchiveView] = useState(false);
  const [previewError,setPreviewError] = useState<{key:string; message:string} | null>(null);
  const [limit,setLimit] = useState(60);
  const pane = useRef<HTMLDivElement>(null);
  const prevMode = useRef(mode);
  const index = useMemo(() => {
    const result = new Map(snapshot?.processes.map(p => [p.id,p]));
    const ambiguous = new Set<string>();
    for (const p of snapshot?.processes ?? []) for (const alias of taskAliases(p)) {
      const owner = result.get(alias);
      if (!owner) result.set(alias,p);
      else if (owner.id !== alias && owner !== p) ambiguous.add(alias);
    }
    for (const id of ambiguous) result.delete(id);
    return result;
  }, [snapshot]);
  const sessionOwners = useMemo(() => {
    const owners = new Map<string,string>();
    for (const p of snapshot?.processes ?? []) {
      for (const id of p.sessions) if (!owners.has(id) || p.kind === 'task') owners.set(id,p.id);
    }
    return owners;
  },[snapshot]);
  const digestFor = (process: ActivityProcess) => process.briefing
    ? snapshot?.digests.find(d => d.day === process.briefing?.day) : undefined;
  const [section,setSection] = useState('');
  const [settings,setSettings] = useState(false);
  const [twin,setTwin] = useState<number | null>();
  const [delivered,setDelivered] = useState('');
  useEffect(() => {
    if (!settings) return;
    let active = true;
    setTwin(undefined);
    window.electron.metabot.list().then(result => {
      if (active) setTwin(result.list?.find(bot => bot.metabot_type === 'twin')?.id ?? null);
    }).catch(() => { if (active) setTwin(null); });
    return () => { active = false; };
  },[settings]);
  function showBriefings() {
    setSection('digest');
    setArchiveView(false);
    setFilter('');
    setLimit(60);
    setSelection(prev => ({...prev,notification:''}));
  }
  const matches = useMemo(() => {
    if (!mode || mode === 'process') return [];
    const hidden = new Set(archived);
    const q = filter.trim().toLowerCase();
    return buildRows(snapshot ?? {processes:[],digests:[]}, mode, tradeReviews).filter(r => {
      const pinned = r.approval || r.decision || r.section === 'blocked';
      if (mode === 'notification' && (pinned ? archiveView : hidden.has(r.key) !== archiveView)) return false;
      const p = r.process;
      return !q || [r.approval?.title,p?.trade?.headline,p?.trade?.detail,r.reminder?.text,p?.id,p?.title,p?.blocker?.step,p?.blocker?.reason,p?.actor,p?.origin,p?.reason,
        p?.responsibility?.focus?.title,p?.responsibility?.coordinator?.globalMetaId,...p?.aliases ?? [],
        ...(p?.collaborations ?? (p?.collaboration ? [p.collaboration] : [])).flatMap(c =>
          [c.coordinator,c.groupId,c.coordinatorMetaId,...c.localBots]),
        p && localDeliveryFor(p)?.outcome,p?.schedule?.result,p?.schedule?.historicalRequest,p?.schedule?.expected,p?.schedule?.dreamDate,
        ...p?.reviews?.flatMap(v => [v.reviewer,v.title,v.reason,v.conclusion]) ?? [],
        ...p?.decisions.map(d => d.question) ?? [],p?.briefing?.markdown,r.decision?.question,r.decision?.title,r.digest?.day,
        ...r.digest?.groups.map(g => index.get(g.id)?.title) ?? [], ...p?.reports.map(f => filename(f.path)) ?? [],
        ...p?.family?.map(f => f.title) ?? [], ...p?.workers?.map(w => w.name + ' ' + w.title) ?? []]
        .some(value => value?.toLowerCase().includes(q));
    });
  }, [snapshot, mode, tradeReviews, filter, archived, archiveView, index]);
  const groups = useMemo(() => groupTasks(matches),[matches]);
  const scoped = mode === 'task' && !filter.trim() ? groups[scope] : matches;
  const revealScope = (item:ActivityProcess) => setScope(taskScope(item));
  const counts = new Map<string,number>();
  useEffect(() => {
    if (!delivered) return;
    const target = matches.find(r => r.process?.briefing && (r.key === delivered || r.process.sessions.includes(delivered)));
    if (target) {
      setSelection(prev => ({...prev,notification:target.key}));
      setDelivered('');
    }
  },[matches,delivered]);
  for (const r of scoped) counts.set(r.section,(counts.get(r.section) ?? 0)+1);
  if (mode === 'task') {
    for (const r of scoped) {
      const tier = r.process && taskTier(r.process,cards);
      if (tier) counts.set(tier,(counts.get(tier) ?? 0)+1);
    }
  }
  const rows = useMemo(() => mode === 'task' ? (section === 'regular' || section === 'long'
    ? scoped.filter(r => r.process && taskTier(r.process,cards) === section)
    : kanban && !section ? scoped : processRows(scoped,section,filter,selection.task)) :
    section === 'attention' ? matches.filter(r => r.section === 'attention' || r.section === 'blocked') :
    section ? matches.filter(r => r.section === section) :
    mode === 'notification' && !filter.trim() && !archiveView ? latestDeliveryFirst(matches) : matches,
    [scoped,matches,mode,section,filter,selection.task,cards,kanban,archiveView]);
  const changeSection = (value: string) => {
    setMissingTarget('');
    setPage('overview');
    setSection(value);
    setLimit(60);
  };
  const revealKey = useRef('');
  const { taskTarget, setTaskTarget } = activity;
  const [missingTarget, setMissingTarget] = useState('');
  useLayoutEffect(() => {
    if (mode !== 'task' || taskTarget) {
      setManage(false);
      if (manage) dispatch(selectTask(null));
    }
    if (taskTarget) {
      setKanban(false);
      setSection('');
      setFilter('');
      setArchiveView(false);
      setMissingTarget('');
    }
  },[mode,taskTarget]);
  useLayoutEffect(() => {
    if (!mode) setMissingTarget('');
    if (!taskTarget || !mode || mode === 'process' || !snapshot || filter || section || archiveView) return;
    const target = findTaskTarget(matches, taskTarget);
    if (target) {
      if (mode === 'task' && target.process) {
        revealKey.current = target.key;
        revealScope(target.process);
        setPage('overview');
      }
      setSelection(prev => ({ ...prev, [mode]: target.key }));
      setLimit(n => Math.max(n, matches.indexOf(target) + 1));
    } else if (mode === 'task' && index.has(taskTarget)) {
      activity.openProcess({kind:'parent', key:index.get(taskTarget)!.id});
    } else {
      setMissingTarget(taskTarget);
    }
    setTaskTarget('');
  }, [taskTarget, setTaskTarget, snapshot, mode, matches, filter, section, archiveView]);
  useEffect(() => {
    if (!revealKey.current || mode !== 'task') return;
    const at = rows.findIndex(m => m.key === revealKey.current);
    if (at < 0) return;
    if (at >= limit) { setLimit(at + 1); return; }
    revealKey.current = '';
    pane.current?.parentElement?.querySelector('.ac-item[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [rows, mode, limit, selection.task]);
  const row = missingTarget && mode === 'task' ? undefined
    : rows.find(r => mode && mode !== 'process' && r.key === selection[mode]) || rows[0];
  const p = mode === 'task' ? row?.process : undefined;
  const source = p?.sourceId && index.get(p.sourceId);
  const isTask = mode === 'task';
  const [expanded, setExpanded] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const [returnPoint, setReturnPoint] = useState<{
    key: string; filter: string; section: string; limit: number; archiveView: boolean; top: number;
  } | null>(null);
  const [taskOrigin,setTaskOrigin] = useState<{
    key: string; filter: string; section: string; limit: number; expanded: boolean; top: number; list: number;
  } | null>(null);
  const parent = centerParent(mode, !!taskOrigin, !!returnPoint);
  const restoreTask = useRef<typeof taskOrigin>(null);
  const restoreFeed = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  const scrollOnReturn = useRef<number | null>(null);
  const goBack = () => {
    if (parent === 'task' && taskOrigin) {
      restoreTask.current = taskOrigin;
      setSelection(prev => ({...prev, task:taskOrigin.key}));
      setMode('task');
    } else if (parent === 'notification') {
      restoreFeed.current = true;
      setMode('notification');
    }
  };

  useLayoutEffect(() => {
    if (mode !== prevMode.current) {
      if (!prevMode.current && document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
      const task = mode === 'task' && !taskTarget ? restoreTask.current : null;
      if (mode !== 'process') setTaskOrigin(null);
      if (!task) restoreTask.current = null;
      const restore = mode === 'notification' && restoreFeed.current ? returnPoint : null;
      restoreFeed.current = false;
      setSettings(false);
      setDelivered('');
      setExpanded(task?.expanded ?? false);
      setSection(task?.section ?? restore?.section ?? '');
      setFilter(task?.filter ?? restore?.filter ?? '');
      setLimit(n => task?.limit ?? restore?.limit ?? Math.max(n,60));
      setArchiveView(restore?.archiveView ?? false);
      if (!mode || mode === 'notification') setReturnPoint(null);
      if (restore) {
        setSelection(prev => ({ ...prev, notification: restore.key }));
        scrollOnReturn.current = restore.top;
      }
    }
    prevMode.current = mode;
    if (!sourceTarget) {
      sourceFromMonitor.current = '';
      sourceFromFeed.current = false;
    }
    if (!mode) {
      revealKey.current = '';
      setScope('mine');
      setKanban(true);
      setPage('overview');
      setSelection({ task:'', notification:'' });
      if (document.activeElement === document.body && opener.current?.isConnected) {
        opener.current.focus({ preventScroll:true });
      }
      opener.current = null;
      return;
    }
    dialog.current?.focus({ preventScroll: true });
  }, [mode,managing,sourceTarget]);

  // Size a short inbox to its contents. Keep the controls in place when
  // searching or changing sections, even if the resulting list is empty.
  const inboxReady = mode === 'notification' && !!snapshot;
  useLayoutEffect(() => {
    const panel = dialog.current;
    if (!inboxReady || !panel) return;
    panel.style.setProperty('--nf-opening-height', Math.max(360, panel.offsetHeight) + 'px');
    return () => { panel.style.removeProperty('--nf-opening-height'); };
  }, [inboxReady]);

  // Apply scroll after the filter and archive view have been restored.
  useLayoutEffect(() => {
    if (mode !== 'notification' || returnPoint || scrollOnReturn.current === null) return;
    const feed = dialog.current?.querySelector('.nf-scroll');
    if (feed) feed.scrollTop = scrollOnReturn.current;
    scrollOnReturn.current = null;
  }, [mode, returnPoint]);

  useLayoutEffect(() => {
    setPreviewError(null);
    if (pane.current && !restoreTask.current) pane.current.scrollTop = 0;
  }, [mode === 'task' ? row?.key : null, mode, filter, section, archiveView, page, scope]);

  // Do not silently land on the first neighbour if the task left the
  // filtered result while the owner was inspecting the process.
  useLayoutEffect(() => {
    const task = restoreTask.current;
    if (!task || mode !== 'task' || !snapshot || taskTarget || taskOrigin
      || filter !== task.filter || section !== task.section) return;
    restoreTask.current = null;
    if (row?.key !== task.key) {
      setMissingTarget(task.key);
      return;
    }
    const list = dialog.current?.querySelector('.ac-list');
    if (list) list.scrollTop = task.list;
    if (pane.current) pane.current.scrollTop = task.top;
  }, [mode, snapshot, taskOrigin, taskTarget, filter, section, row?.key]);

  // Don't leave a hidden Studio composer focused or let keyboard navigation
  // fall through to the Browser. The rail remains available by pointer.
  useEffect(() => {
    if (!mode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      const panel = dialog.current;
      if (!panel || !panel.contains(document.activeElement) && document.activeElement !== document.body) return;
      if (e.key === 'Escape') {
        if (sourceTarget || managing) return;
        e.preventDefault();
        e.stopPropagation();
        if (mode === 'task' && !kanban && !returnPoint && !expanded) { setKanban(true); return; }
        switch (escapeAction(mode, settings, expanded, !!parent)) {
          case 'hide-settings': setSettings(false); break;
          case 'restore': setExpanded(false); break;
          case 'back': goBack(); break;
          case 'close': setMode(null); break;
        }
      }
      if (e.key === 'Tab') {
        const controls = Array.from(panel.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex="0"]',
        )).filter(node => node.getClientRects().length > 0 && node.tabIndex >= 0);
        const active = document.activeElement;
        const target = tabBoundary<HTMLElement>(active instanceof HTMLElement ? active : null, panel, controls, e.shiftKey);
        if (target) {
          e.preventDefault();
          target.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  },[mode,setMode,settings,expanded,parent,taskOrigin,returnPoint,managing,dispatch,sourceTarget,kanban,activity.setSource,refresh]);
  if (!mode) return null;
  const select = (target: CenterMode, key: string) => {
    const item = index.get(key);
    if (target === 'process' || (target === 'task' && item && !hasTask(item))) {
      activity.openProcess({ kind:'parent', key:item?.id ?? key });
      return;
    }
    if (target === 'task' && item) {
      setKanban(false);
      revealScope(item);
      key = item.id;
      setPage('overview');
    }
    setMissingTarget(target === 'task' && !item ? key : '');
    setSelection(prev => ({ ...prev, [target]:key }));
    if (target === 'task') revealKey.current = key;
    setLimit(snapshot && target === 'notification' ? Math.max(60, buildRows(snapshot,target,tradeReviews).findIndex(item => item.key === key) + 1) : 60);
    setMode(target);
    setSection('');
    setFilter('');
    setArchiveView(false);
  };
  const management = (id: string, stepId?: string) => {
    if (mode === 'notification') {
      setReturnPoint({key: 'task-review:' + (stepId || id), filter, section, limit, archiveView,
        top:dialog.current?.querySelector('.nf-scroll')?.scrollTop ?? 0});
      const owner = index.get('task:' + id);
      // A direct review can open the native controls of an automatic task
      // without adding it to the owner's board.
      if (owner && !hasTask(owner)) setMode('task');
      else select('task','task:' + id);
    }
    dispatch(stepId ? openTaskReview({taskId:id,stepId}) : selectTask(id));
    setManage(true);
  };
  function archive(key: string) {
    if (!archiveView && snapshot?.reminders?.some(item => item.eventId === key && item.unread)) {
      void window.electron.notification.markRead([key]);
    }
    const updated = archiveView ? archived.filter(k => k !== key) : [...archived,key].slice(-1500);
    setArchived(updated);
    if (selection.notification === key) setSelection(prev => ({ ...prev, notification:'' }));
    try { localStorage.setItem(ARCHIVE, JSON.stringify(updated)); } catch { /* session-only */ }
  }
  async function open(path: string, selected: ActivityRow | undefined = row) {
    const p = selected?.process;
    const d = selected?.decision;
    if (!selected || !p) return;
    const fail = (message: string) => setPreviewError({key:selected.key,message});
    const uri = reportPreviewUri(path);
    try {
      const probe = await window.electron.fs.readTextFile(path,1);
      if (p && uri && (probe.success || probe.error === 'file_too_large')) {
        if (p.twinAcceptance?.path === path) {
          // The file may have changed since the last activity poll.
          const fresh = await window.electron.activityCenter?.snapshot();
          const task = fresh?.success && fresh.data.processes.find(item => item.id === p.id);
          const current = task && localDeliveryFor(task);
          if (!current || current.report.path !== path || current.report.at !== localDeliveryFor(p)?.report.at) {
            void refresh();
            fail(t('Could not verify this version. Check the delivery again.', '无法核对此版本，请重新检查交付原件。'));
            return;
          }
        }
        onPreview(uri, filename(path), quoteForStudio(p,d || (p.decisions.length === 1 ? p.decisions[0] : undefined),path,zh,digestFor(p)));
        return;
      }
    } catch { /* render the explicit missing-file state below */ }
    if (p?.twinAcceptance?.path === path) void refresh();
    fail(t('Original unavailable. Check the file or ask Twin to regenerate it.', '暂时无法访问原件，请检查文件或请 Twin 重新生成。'));
  }
  const primaryReport = p && primaryReportFor(p);
  const hasContext = p?.kind === 'task';
  const otherReports = p ? p.reports.filter(f => f !== primaryReport && f.path !== p.twinAcceptance?.path) : [];
  const reportCard = (f: ActivityProcess['reports'][number]) => p && <div key={f.path} className="ac-file">
    <button className="ac-card" onClick={() => void open(f.path)} title={f.path}>
      <DocumentTextIcon/><span>{filename(f.path)}<small>{stamp(f.at,zh)} · {f.source === 'pastDecision' ? t('Past decision','历史决定')
        : f.path === p.twinAcceptance?.path ? t('Open original','打开原件') : 'Bot Browser'}</small></span><ArrowUpRightIcon/>
    </button>
    <button aria-label={t('Quote this report','引用此报告')} title={t('Quote this report','引用此报告')}
      onClick={() => onQuote(quoteForStudio(p,undefined,f.path,zh,digestFor(p)))}><ChatBubbleLeftEllipsisIcon/></button>
  </div>;
  const pending = p?.decisions.find(d => d.replyState !== 'processing') ?? p?.decisions[0];
  const review = p?.decisions.length === 1 && pending?.reviewRequested ? stepReviewTarget(pending) : undefined;
  const processingOnly = p && processStatus(p) === 'processingReply';
  const { processingCount } = activity;
  const needsAttention = activity.count - processingCount;
  const deliveries: {taskId: string; stepId?: string}[] =
    p?.family?.filter(m => m.hasDelivery) ?? (p?.deliveryTaskId ? [{ taskId: p.deliveryTaskId }] : []);
  const sizeLabel = expanded ? t('Restore window','还原窗口')
    : mode === 'process' ? t('Expand processes','放大进程窗口') : t('Expand tasks','放大任务窗口');
  const backLabel = parent === 'task' ? t('Back to task','返回任务') : t('Back to notifications','返回通知');
  const subscriptionLabel = t('Subscriptions','订阅设置');
  const tier = p && taskTier(p,cards);
  const switchLayout = (toBoard:boolean) => {
    setKanban(toBoard);
    setMissingTarget('');
    setPage('overview');
    if (!toBoard && p) revealKey.current = p.id;
  };
  const backToOverview = () => {
    if (selectedTask) {
      const current = index.get('task:' + selectedTask);
      if (current && !hasTask(current) && returnPoint) goBack();
      else if (current && current.id !== p?.id) select('task',current.id);
    }
    setManage(false);
    dispatch(selectTask(null));
    void refresh();
  };
  if (mode === 'process') return <div className="ac-layer non-draggable" data-mode="process" data-expanded={expanded}
    onClick={event => { if (event.target === event.currentTarget) setMode(null); }}>
    <div className="id-activity non-draggable" ref={dialog} tabIndex={-1} data-mode="process" role="dialog" aria-label={label(mode)}>
      <header>
        {parent && <button className="ac-back" onClick={goBack} title={backLabel}><ChevronLeftIcon/>{backLabel}</button>}
        <StudioProcessIcon/><h1>{label(mode)}</h1>
        <span className="ac-space"/>
        <button onClick={() => void refresh()} aria-label={t('Refresh','刷新')} title={t('Refresh','刷新')}><ArrowPathIcon/></button>
        <button onClick={() => setExpanded(!expanded)} title={sizeLabel} aria-label={sizeLabel}>
          {expanded ? <ArrowsPointingInIcon/> : <ArrowsPointingOutIcon/>}
        </button>
        <button onClick={() => setMode(null)} aria-label={t('Close','关闭')} title="Esc"><XMarkIcon/></button>
      </header>
      {error && <p role="alert" className="th-notice">{error}</p>}
      {snapshot ? <ProcessCenter key={JSON.stringify(activity.processTarget)} snapshot={snapshot}
        target={activity.processTarget} zh={zh} label={label}
        onTask={key => taskOrigin && taskOrigin.key === key ? goBack() : select('task',key)} onDecision={key => select('notification',key)}
        onSchedule={id => {
          sourceFromMonitor.current = 'schedule:' + id;
          activity.openSource('schedule',id);
        }}/> : !error && <p role="status" className="th-notice">{t('Loading…','正在读取…')}</p>}
    </div>
  </div>;
  if (sourceTarget) return <div className="ac-layer non-draggable" data-mode="task" data-expanded={expanded}>
    <div className="th-manager" role="dialog" ref={dialog} tabIndex={-1} aria-label={t('Task center','任务中心')}>
      <React.Suspense fallback={<div role="status">{t('Loading…','正在读取…')}</div>}>
        <TaskSources key={sourceTarget.request} target={sourceTarget} fromProcess={!!sourceFromMonitor.current} fromFeed={sourceFromFeed.current}
          onBack={() => {
            activity.setSource(null);
            if (sourceFromMonitor.current) {
              activity.openProcess({kind:'parent', key:sourceFromMonitor.current});
              sourceFromMonitor.current = '';
            } else if (sourceFromFeed.current) goBack();
            sourceFromFeed.current = false;
            void refresh();
          }}
          onClose={() => setMode(null)}
          onViewTask={key => {
            sourceFromFeed.current = false;
            sourceFromMonitor.current = '';
            if (key.startsWith('run:')) activity.openProcess({kind:'run',key});
            else activity.openTaskTarget(key,key.startsWith('schedule:') ? 'process' : 'task');
          }}/>
      </React.Suspense>
    </div>
  </div>;
  if (managing && selectedTask) return <div className="ac-layer non-draggable" data-mode="task" data-expanded={expanded}>
    <div className="th-manager" role="dialog" ref={dialog} tabIndex={-1} aria-label={t('Steps and controls','步骤与管理')}>
      <React.Suspense fallback={<div role="status">{t('Loading…','正在读取…')}</div>}>
        <ManagedDetail taskId={selectedTask} onBack={backToOverview} onClose={() => setMode(null)}/>
      </React.Suspense>
    </div>
  </div>;
  return <div className="ac-layer non-draggable" data-mode={mode} data-expanded={expanded}
    onClick={event => { if (event.target === event.currentTarget) setMode(null); }}>
    <div className="id-activity non-draggable" ref={dialog} tabIndex={-1} data-mode={mode} role="dialog" aria-label={isTask ? t('Task center','任务中心') : label(mode)}>
    <header>
      {isTask && returnPoint && <button className="ac-back" onClick={goBack} title={backLabel}>
        <ChevronLeftIcon/>{backLabel}</button>}
      {isTask ? <StudioTaskIcon/> : <StudioNotificationIcon/>}
      <h1>{isTask ? t('Task center','任务中心') : label(mode)}</h1>
      {isTask && <button className="th-new" onClick={onNewTask}><PlusIcon/>{t('New task','新建任务')}</button>}
      {!isTask && needsAttention > 0 && <span className="ac-badge">{needsAttention} {t('pending','需关注')}</span>}
      {!isTask && processingCount > 0 && <small>{processingCount} {t('processing','处理中')}</small>}
      <span className="ac-space"/>
      {isTask && <div className="th-shortcuts">
        <button onClick={() => activity.openSource('schedule')}><ClockIcon/>{t('Schedules','定时规则')}</button>
        <button onClick={() => activity.openSource('local')}><UserGroupIcon/>{t('Teams','多人协作')}</button>
      </div>}
      {!isTask && <button className="nf-subscribe" aria-label={subscriptionLabel} title={subscriptionLabel}
        aria-expanded={settings} onClick={() => setSettings(!settings)}>
        <AdjustmentsHorizontalIcon/><span>{subscriptionLabel}</span>
      </button>}
      <button onClick={() => void refresh()} aria-label={t('Refresh','刷新')} title={t('Refresh','刷新')}><ArrowPathIcon/></button>
      {isTask && <button onClick={() => setExpanded(!expanded)} title={sizeLabel} aria-label={sizeLabel}>
        {expanded ? <ArrowsPointingInIcon/> : <ArrowsPointingOutIcon/>}
      </button>}
      <button onClick={() => setMode(null)} aria-label={t('Close','关闭')} title="Esc"><XMarkIcon/></button>
    </header>
    {!isTask && settings && <div className="ac-settings">
      {twin === undefined ? t('Loading…','正在读取…') : twin === null ?
        t('A local Twin is required to schedule or generate briefings. History is still available.','当前实例没有 Twin，仍可查看历史简报。设置时间和立即汇报需要本机 Twin。') :
        <DailyReportSection key={twin} metabotId={twin} onDelivered={delivery => {
          setSettings(false);
          showBriefings();
          setDelivered('reportDate' in delivery ? briefingKey(delivery.reportDate, delivery.completedAt) : delivery.sessionId);
          void refresh();
        }}/>}
    </div>}
    {missingTarget && <div role="status" className="ac-callout">
      {missingTarget.startsWith('decision:') ? t('This decision is no longer pending.', '这条决定已不在待处理列表中。')
        : t('The linked task is unavailable.', '这项任务暂时无法查看。')}
      <button onClick={() => setMissingTarget('')}>{t('Dismiss','知道了')}</button>
    </div>}
    {!isTask ? <NotificationFeed
      onReview={target => management(target.taskId,target.stepId)} onManageGroup={(id,kind) => {
        sourceFromFeed.current = true;
        setReturnPoint({key:selection.notification,filter,section,limit,archiveView,
          top:dialog.current?.querySelector('.nf-scroll')?.scrollTop ?? 0});
        onManageGroup(id,kind);
      }}
      rows={rows} zh={zh} loading={!snapshot} error={error} target={selection.notification}
      archiveView={archiveView} filter={filter} section={section} limit={limit}
      index={index} sessionOwners={sessionOwners} previewError={previewError}
      onSection={value => {setSection(value);setLimit(60);}}
      onFilter={value => {setFilter(value);setLimit(60);}}
      onArchiveView={() => {setSection('');setArchiveView(!archiveView);setLimit(60);}}
      onArchive={archive} onMore={() => setLimit(n => n+60)}
      onOpen={(selected,path) => void open(path,selected)}
      onReviewTrade={openOrderbookApproval}
      onProcess={(id, key, trade) => {
        setReturnPoint({ key, filter, section, limit, archiveView,
          top: dialog.current?.querySelector('.nf-scroll')?.scrollTop ?? 0 });
        if (trade) activity.openProcess(tradeTarget(id,trade.runId));
        else select('task', id);
      }} onQuote={onQuote}
      history={task => <Transcript key={task.id} process={task} zh={zh}/>}
    /> : <>
      <div className="th-toolbar">
        <div className="th-layout" role="group" aria-label={t('Layout','布局')}>
          <button aria-pressed={kanban} onClick={() => switchLayout(true)}><ViewColumnsIcon/>{t('Board','看板')}</button>
          <button aria-pressed={!kanban} onClick={() => switchLayout(false)}><ListBulletIcon/>{t('List','列表')}</button>
        </div>
        <div className="th-scopes" role="group" aria-label={t('Task scope','任务范围')}>
          {goalScopes.map(key => <button type="button" key={key} aria-pressed={!filter.trim() && scope === key}
            onClick={() => {setScope(key);setFilter('');changeSection('');}}>
            {label(key)}<span>{groups[key].length}</span></button>)}
        </div>
        <div className="ac-tools">
          <label><MagnifyingGlassIcon/><input type="search" placeholder={t('Search all tasks, bots and files','搜索任务、Bot 或文件')} value={filter}
            onChange={e => { changeSection(''); setFilter(e.target.value); }}/></label>
        </div>
        <select className="ac-section" aria-label={t('Category','分类')} value={section}
          onChange={e => changeSection(e.target.value)}>
          <option value="">{filter.trim() ? t('Results','结果') : t('All','全部')} · {scoped.length}</option>
          {section && !counts.has(section) && <option value={section}>{label(section)} · 0</option>}
          {Array.from(counts,([key,count]) => <option key={key} value={key}>{label(key)} · {count}</option>)}
        </select>
      </div>
      {tierUnavailable && scope === 'mine' && <small role="status" className="th-notice">
        {t('Task duration filters are unavailable. All tasks remain visible.','暂时无法读取长期和常规分类，仍可查看任务。')}
      </small>}
      {kanban ? <>
        {error && <p className="th-notice" role="alert">{error}</p>}
        {!rows.length ? <div className="ac-empty th-notice">
          <StudioTaskIcon/><h2>{!snapshot ? t('Loading…','正在读取…') : filter || section ? t('No matches','没有匹配的任务')
            : scope === 'joined' ? t('No team assignments yet','暂时没有参与的协作')
            : scope === 'mine' ? t('Tell Twin your goal in Studio','在 Studio 告诉 Twin 你想完成的事') : t('No records yet','暂无记录')}</h2>
          {snapshot && !filter && !section && scope === 'joined' &&
            <button className="th-link" onClick={() => activity.openSource('meta')}>{t('Explore MetaTask','浏览 MetaTask')}<ArrowUpRightIcon/></button>}
        </div> : <TaskBoard rows={rows} zh={zh} label={label} tierFor={item => taskTier(item,cards)} onSelect={task => {
          setSelection(prev => ({...prev,task:task.id}));
          revealKey.current = task.id;
          setPage('overview'); setKanban(false);
        }}/>}
      </> : <div className="ac-grid">
      <div className="ac-left">
        <div className="ac-list" key={mode + filter + archiveView + section}>
          {error && <p role="alert">{error}</p>}
          {!error && !snapshot && <p>{t('Loading…','正在读取…')}</p>}
          {snapshot && !rows.length && <p>{filter || section ? t('No matching items','暂无符合条件的记录')
            : scope === 'joined' ? t('Team assignments will appear here.','你或你的 Bot 参与的协作会显示在这里。')
            : scope === 'mine' ? t('Start in Studio by telling Twin your goal.', '在 Studio 告诉 Twin 你想完成的事。')
            : t('No records yet','暂无记录')}</p>}
          {rows.slice(0,limit).map((r,i) => <React.Fragment key={r.key}>
            {rows[i-1]?.section !== r.section && <h3>{label(r.section)}
              {!section && !filter.trim() && (counts.get(r.section) ?? 0) > rows.filter(item=>item.section === r.section).length &&
                <button className="pi-all" onClick={() => changeSection(r.section)}>
                  {t('View all','全部')} {counts.get(r.section)} <ChevronRightIcon/>
                </button>}
            </h3>}
            {r.process && <button className="ac-item" aria-pressed={row?.key === r.key} onClick={() => {
              setMissingTarget(''); setPage('overview'); setSelection(prev => ({ ...prev, task:r.key }));
            }}>
              <ProcessRowContent process={r.process} zh={zh} label={label}/>
            </button>}
          </React.Fragment>)}
          {rows.length > limit && <button onClick={() => setLimit(n => n+60)}>{t('Show more','加载更多')} · {rows.length-limit}</button>}
        </div>
      </div>
      <div className="ac-detail" ref={pane}>
        {!row && <div className="ac-empty"><StudioTaskIcon/>
          <h2>{filter || missingTarget ? t('No matches','未找到匹配记录') : t('No tasks here yet','这里还没有任务')}</h2></div>}
        {row && p && <article key={row.key}>
          <div className="ac-meta"><span>{[p.origin,tier && label(tier),p.kind !== 'task' && p.actor].filter(Boolean).join(' · ') || label(p.kind)}</span><time>{stamp(row.at,zh)}</time></div>
          <h2>{p.title}</h2>
          <div className="ac-state">
            <span className={'ac-tag '+((pending && !processingOnly) || p.blocker?'ac-pending':'')}>{label(taskPhase(p))}</span>
            {p.localGrant === 'active' && !pending && !p.blocker && <span>{t('Twin may accept the local report','本次本地报告已授权 Twin 验收')}</span>}
            {p.localGrant === 'revoked' && <span>{t('Twin review revoked','Twin 自主验收授权已撤销')}</span>}
            {!!p.next && !p.schedule && <span>{t('Next run','下次运行')} · {stamp(p.next,zh)}</span>}
          </div>
          <div className="th-pages" role="group" aria-label={t('Task views','任务视图')}>
            <button aria-pressed={page === 'overview'} onClick={() => setPage('overview')}>{t('Overview','概览')}</button>
            {(p.kind === 'task' || !!p.workers?.length || !!deliveries.length || !!p.steps) &&
              <button aria-pressed={page === 'execution'} onClick={() => setPage('execution')}>{t('Review evidence','验收依据')}</button>}
            <button onClick={() => {
              setTaskOrigin({key:row.key,filter,section,limit,expanded,top:pane.current?.scrollTop ?? 0,
                list:dialog.current?.querySelector('.ac-list')?.scrollTop ?? 0});
              if (p.trade) activity.openProcess(tradeTarget(p.id,p.trade.runId));
              else select('process',p.id);
            }}>
              <StudioProcessIcon/>{t('View processes','查看进程')}</button>
            {p.kind === 'task' && <button onClick={() => management(p.focusTaskId ?? p.id.slice(5))}>
              <ListBulletIcon/>{t('Steps and controls','步骤与管理')}<ChevronDoubleRightIcon/></button>}
          </div>
          {page === 'overview' && <>
            {p.blocker && <section className="ac-callout">
              <h3>{p.blocker.step}</h3><p>{p.blocker.reason}</p><p>{p.blocker.next}</p>
              {!p.trade && <small>{t('Studio will open with context. Send a message to resume.', '点击下方按钮将上下文带入 Studio，发送消息后再继续。')}</small>}
            </section>}
            <TaskOverview process={p} zh={zh} label={label} onManageSchedule={onManageSchedule} onManageGroup={onManageGroup}/>
            {p.decisions.map(q => <button key={q.id} className="ac-card" onClick={() => select('notification',q.id)}>
              <StudioNotificationIcon/><span>{taskDecisionHint(p,q,zh)}
                {q.replyState === 'processing' && !processingOnly && <small>{label('processingReply')}</small>}
                {q.replyState === 'unresolved' && <small>{t('Verify your reply in Studio','请回到 Studio 核对回复')}</small>}
              </span><ChevronRightIcon/></button>)}
            {p.stop && !p.schedule?.oneShot && <p>{t('Stops when','停止条件')} · {p.stop}</p>}
            {source && <button className="ac-card" onClick={() => select('process',source.id)}>
              <span>{t('Source record','来源记录')} · {label(source.kind)}<small>{source.title}</small></span><ChevronRightIcon/>
            </button>}
            <DerivedSchedules source={p} all={snapshot?.processes ?? []} zh={zh} label={label}
              onSelect={id => select('process',id)}/>
            <ProcessRun process={p} zh={zh} label={label} page="overview"/>
          </>}
          <TaskReport process={p} zh={zh} label={label} page={page} renderFile={reportCard}/>
          {previewError?.key===row.key && <p role="alert">{previewError.message}</p>}
          {page === 'overview' ? <>
            {p.reason && !p.schedule && !p.blocker && !hasContext && <p>{p.reason}</p>}
            {!!p.rulings?.length && <section>
              <h3>{t('Last decision','上次决定')} · {stamp(p.rulings[0].at,zh)}</h3>
              {p.rulings[0].note.length > 104
                ? <details className="ac-decision"><summary>{p.rulings[0].note.slice(0,100)}…</summary>
                    <p>{p.rulings[0].note}</p></details>
                : <p>{p.rulings[0].note}</p>}
              {p.rulings.length > 1 && <details>
                <summary>{t('Earlier decisions','此前的决定')} · {p.rulings.length - 1}</summary>
                {p.rulings.slice(1).map((r,i) => <div className="ac-event" key={i}>
                  <time>{stamp(r.at,zh)}</time><div>{r.title && <strong>{r.title}</strong>}<p>{r.note}</p></div>
                </div>)}
              </details>}
            </section>}
            {!!otherReports.length && (primaryReport || p.blocker || otherReports.some(f => f.source === 'pastDecision')
              ? <details><summary>{t('Earlier reports and supporting files','历史报告与相关材料')} · {otherReports.length}</summary>
                  {otherReports.map(reportCard)}</details>
              : <section><h3>{t('Original reports','交付原件')} · {otherReports.length}</h3>
                  {otherReports.map(reportCard)}</section>)}
            {p.reason && !p.schedule && !p.blocker && hasContext && <details>
              <summary>{t('Original task','最初的任务说明')}</summary><p>{p.reason}</p>
            </details>}
          </> : <>
            <ReviewEvidence process={p} zh={zh} renderFile={reportCard} hasDeliveries={!!deliveries.length}/>
            <ActivityProgress process={p} zh={zh} label={label} onMember={management}/>
            {deliveries.map(target => <ActivityDeliveries key={target.taskId + (target.stepId ?? '')}
              taskId={target.taskId} at={p.at} decisionStep={target.stepId} zh={zh} onOpen={open} onQuote={onQuote}
              workers={p.workers} />)}
          </>}
          <TaskReferences process={p} zh={zh}/>
        </article>}
        {row && <footer>
          {review ? <button className="ac-primary" onClick={() => management(review.taskId,review.stepId)}>
            {t('Review submission','去验收')}<ChevronDoubleRightIcon/></button>
            : p && pending && <button className="ac-primary" onClick={() => select('notification',pending.id)}>
            <StudioNotificationIcon/>{t('Open notification','查看通知')}</button>}
          <span className="ac-space"/>
          {p && !pending && <button className="ac-primary" onClick={() => onQuote(quoteForStudio(p,undefined,undefined,zh,digestFor(p)))}>
            <ChatBubbleLeftEllipsisIcon/>{p.trade ? t('Check in Studio','去 Studio 核对') :
              p.blocker ? t('Resume in Studio','去 Studio 继续') : t('Discuss with Twin','与 Twin 讨论')}</button>}
        </footer>}
      </div>
    </div>}</>}
    </div>
  </div>;
}
