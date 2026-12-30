import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  ArrowUpRightIcon, CheckCircleIcon, ClockIcon, CodeBracketIcon, CommandLineIcon,
  DocumentTextIcon, ExclamationCircleIcon, FilmIcon, GlobeAltIcon, MusicalNoteIcon,
  PhotoIcon, PresentationChartBarIcon, UserGroupIcon, RectangleStackIcon, Squares2X2Icon, TableCellsIcon,
} from '@heroicons/react/24/outline';
import type { CoworkSession } from '../../types/cowork';
import { i18nService } from '../../services/i18n';
import { formatPanelMessageTimestamp } from './panelMessageTimestamp';
import WorkBotMotion from './WorkBotMotion';
import { siteNames } from './workBotWorld/scenery';
import {
  buildWorkBotLiveStage, type StageKind, type StageAction, type StageOutcome, type StagePermission,
  type StagePhase, type StageActivity, type StageOutput,
} from './workBotLiveStageModel';

export interface WorkBotLiveStageProps {
  session: CoworkSession;
  botName?: string;
  isStreaming: boolean;
  pendingPermission?: StagePermission | null;
  onOpenUri: (uri: string) => void;
  onOpenFile: (path: string) => void;
  zoom?: number;
}

type Copy = readonly [string, string];
type Scene = React.ComponentProps<typeof WorkBotMotion>['scene'];
const topics: Record<StageKind, [string, string, typeof PhotoIcon]> = {
  document: ['Document', '文档', DocumentTextIcon],
  slides: ['Presentation', '演示文稿', PresentationChartBarIcon],
  sheet: ['Spreadsheet', '表格', TableCellsIcon],
  image: ['Image', '图片', PhotoIcon],
  video: ['Video', '视频', FilmIcon],
  audio: ['Audio', '音频', MusicalNoteIcon],
  app: ['App & web', '应用与网页', Squares2X2Icon],
  research: ['Research', '检索', GlobeAltIcon],
  knowledge: ['Knowledge', '知识库', RectangleStackIcon],
  code: ['Code', '代码', CodeBracketIcon],
  market: ['Market data', '行情', PresentationChartBarIcon],
  chain: ['MetaWeb', 'MetaWeb', GlobeAltIcon],
  automation: ['Automation', '自动化', CommandLineIcon],
  collaboration: ['Collaboration', '协作', UserGroupIcon],
  general: ['Live Stage', '工作现场', RectangleStackIcon],
};

const actions: Record<StageAction, [string, string, Scene]> = {
  read: ['Reading a file', '读取文件', 'read'],
  write: ['Writing a file', '写入文件', 'make'],
  edit: ['Editing a file', '编辑文件', 'make'],
  findFiles: ['Finding local files', '查找本地文件', 'read'],
  findText: ['Searching file contents', '检索文件内容', 'read'],
  search: ['Searching the web', '搜索网页', 'research'],
  browse: ['Using the browser', '浏览网页', 'research'],
  readPreview: ['Reading the preview', '读取预览内容', 'read'],
  clickPreview: ['Clicking a control', '点击页面控件', 'verify'],
  playbackState: ['Checking playback', '检查播放状态', 'read'],
  readPage: ['Reading a page', '读取网页内容', 'read'],
  browserTabs: ['Working with tabs', '管理浏览器标签页', 'research'],
  lookup: ['Looking up context', '查询相关记录', 'research'],
  publish: ['Publishing a MetaApp', '发布 MetaApp', 'make'],
  preview: ['Opening a preview', '打开预览', 'verify'],
  capture: ['Capturing a screenshot', '截取画面', 'verify'],
  convert: ['Processing media', '处理媒体', 'make'],
  command: ['Running a command', '执行命令', 'run'],
  script: ['Running a skill script', '执行技能脚本', 'run'],
  image: ['Running the image generator', '调用图片生成脚本', 'make'],
  video: ['Running the video generator', '调用视频生成脚本', 'make'],
  skill: ['Loading skill instructions', '读取技能说明', 'read'],
  catalog: ['Checking skills', '查看技能', 'read'],
  install: ['Installing a skill', '安装技能', 'run'],
  collaborate: ['Coordinating', '协同工作', 'working'],
  probeMedia: ['Reading media properties', '读取媒体参数', 'read'],
  inspectMedia: ['Examining media', '查看媒体内容', 'read'],
  extractFrame: ['Extracting a video frame', '提取视频帧', 'make'],
  question: ['Asking a question', '提问', 'waiting'],
  tokenMarket: ['Checking token market data', '查询代币行情', 'research'],
  compareMarkets: ['Comparing market quotes', '比较各渠道报价', 'research'],
  depth: ['Reading order book depth', '查询盘口深度', 'research'],
  quote: ['Requesting a quote', '查询订单报价', 'research'],
  pairs: ['Checking trading pairs', '查看交易对', 'research'],
  identitySearch: ['Finding a MetaID', '查找 MetaID', 'research'],
  peerCheck: ['Checking the relationship', '查看双方关系', 'read'],
  findBots: ['Finding online bots', '查找在线 Bot', 'research'],
  findServices: ['Finding online services', '查找在线服务', 'research'],
  privateMessage: ['Sending a private message', '发送私信', 'working'],
  tool: ['Using a tool', '使用工具', 'working'],
};

const phases: Record<StagePhase, [string, string, Scene]> = {
  working: ['Working', '处理中', 'working'],
  thinking: ['Thinking', '思考中', 'working'],
  responding: ['Writing a reply', '正在回复', 'working'],
  retry: ['Retrying the request', '正在重试请求', 'working'],
  result: ['Tool result received', '已收到工具结果', 'working'],
  approval: ['Waiting for approval', '等待你确认', 'waiting'],
  question: ['Waiting for your answer', '等待你回答', 'waiting'],
  blocked: ['Work paused', '工作暂停', 'waiting'],
  completed: ['Turn complete', '本轮已结束', 'done'],
  stopped: ['Stopped', '已停止', 'idle'],
  failed: ['This turn was interrupted', '本轮中断', 'error'],
  incomplete: ['No result confirmed', '尚未确认结果', 'error'],
  idle: ['Ready for a task', '等待任务', 'idle'],
};

const outcomes: Record<StageOutcome, Copy> = {
  ok: ['Returned', '已返回'],
  failed: ['Failed', '失败'],
  pending: ['Pending', '待返回'],
  cancelled: ['Cancelled', '已取消'],
  unknown: ['No result', '无结果'],
};

const subscribe = (listener: () => void) => i18nService.subscribe(listener);
const language = () => i18nService.getLanguage();

// This is wall time from the user's current message, not an ETA or a progress
// estimate. Keep the tick isolated from the transcript, canvas and live region.
function TurnElapsed({ start, zh }: { start: number; zh: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let interval: number | undefined;
    const tick = () => setNow(Date.now());
    const sync = () => {
      window.clearInterval(interval);
      if (!document.hidden) {
        tick();
        interval = window.setInterval(tick, 1000);
      }
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);
  const seconds = Math.floor((now - start) / 1000);
  if (seconds < 10) return null;
  const label = zh ? '本轮已用时间' : 'Time since this turn began';
  return (
    <span role="timer" aria-live="off" aria-label={label} title={label}
      className="shrink-0 tabular-nums text-content-secondary">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
  );
}

type StageInputs = Pick<WorkBotLiveStageProps, 'session' | 'isStreaming' | 'pendingPermission'>;

function useStage({ session, isStreaming, pendingPermission }: StageInputs) {
  return useMemo(
    () => buildWorkBotLiveStage(session, isStreaming, pendingPermission),
    [session, isStreaming, pendingPermission],
  );
}

// The actual preview must stay visible for native page actions. Summarize
// their evidence in the existing footer, without another canvas or a popup.
export function WorkBotBrowserActivity(props: StageInputs) {
  const zh = useSyncExternalStore(subscribe, language, language) === 'zh';
  const { phase, activity, pending } = useStage(props);
  const isRead = (action: StageAction) => action === 'readPreview' || action === 'readPage';
  const isInteraction = (action: StageAction) => isRead(action) || action === 'clickPreview' || action === 'playbackState';
  if (pending && phase === 'working' && isInteraction(pending.action)) {
    return <span>{actions[pending.action][zh ? 1 : 0]}</span>;
  }
  let reads = 0, clicks = 0, playback = 0, failed = 0;
  for (const row of activity) {
    if (!isInteraction(row.action)) continue;
    if (row.outcome === 'failed') failed++;
    if (row.outcome !== 'ok') continue;
    if (isRead(row.action)) reads++;
    else if (row.action === 'clickPreview') clicks++;
    else playback++;
  }
  const parts: string[] = [];
  if (failed) parts.push(zh ? `失败 ${failed} 次` : `Failed ${failed}`);
  if (reads) parts.push(zh ? `读取 ${reads} 次` : `Reads ${reads}`);
  if (clicks) parts.push(zh ? `点击 ${clicks} 次` : `Clicks ${clicks}`);
  if (playback) parts.push(zh ? `检查播放 ${playback} 次` : `Playback checks ${playback}`);
  if (!parts.length) return null;
  const text = [zh ? '本轮' : 'This turn', ...parts].join(' · ');
  return <span title={text}>{text}</span>;
}

export default function WorkBotLiveStage({
  session, botName, isStreaming, pendingPermission, onOpenUri, onOpenFile, zoom = 1,
}: WorkBotLiveStageProps) {
  const name = botName?.trim() || session.metabotName?.trim() || 'Bot';
  const lang = useSyncExternalStore(subscribe, language, language);
  const zh = lang === 'zh';
  const locale = zh ? 1 : 0;
  const stage = useStage({ session, isStreaming, pendingPermission });
  const { phase, pending, outputs, activity, site } = stage;
  const [enTitle, zhTitle, mode] = pending && phase === 'working' ? actions[pending.action] : phases[phase];
  const hasErrors = activity.some(row => row.outcome === 'failed' && !row.recovered);
  const otherFailure = activity.some(row => row.outcome === 'failed' && !row.recovered && !row.offscreen);
  const missed = phase === 'completed' && !otherFailure && stage.previewIssue;
  const title = missed ? (zh ? '本轮结束，预览未完成' : 'Preview unfinished') : zh ? zhTitle : enTitle;
  // A failed step in a finished turn is history, not a pending request.
  const scene = mode === 'done' && hasErrors ? 'idle' : mode;
  const active = !['idle', 'done', 'waiting', 'error'].includes(scene);
  const detail = () => {
    if (mode === 'waiting' || mode === 'error') return zh ? '请在对话中查看详情' : 'Check the conversation for details';
    if (phase === 'idle') return zh ? '这里会显示本轮操作和产物' : 'Activity and outputs for the current turn appear here.';
    if (phase === 'stopped') return null;
    if (missed === 'linked') return zh
      ? '预览时这条对话未在前台。可打开下方文件查看。'
      : 'This conversation was not in the foreground. Open the file below to review it.';
    if (missed === 'unlinked') return zh
      ? '预览时这条对话未在前台。请回到对话核对文件。'
      : 'This conversation was not in the foreground. Check the file in the conversation.';
    if (phase === 'completed' && hasErrors) return zh ? '部分操作失败，请查看操作记录' : 'Some actions failed. See activity below.';
    if (phase === 'completed' && !outputs.length && stage.hasReply) return zh ? '回复见对话' : 'See the reply in the conversation.';
    return phase === 'completed' ? null : stage.focus?.label;
  };
  const subtitle = detail();
  const tone = missed ? 'bg-amber-500' : scene === 'error' ? 'bg-red-500'
    : scene === 'done' ? 'bg-emerald-500'
    : scene === 'idle' ? 'bg-current opacity-40' : 'bg-brand';
  const open = (item: StageOutput) => {
    if (item.target?.type === 'file') onOpenFile(item.target.value);
    if (item.target?.type === 'uri') onOpenUri(item.target.value);
  };
  const outputRow = (item: StageOutput, index: number) => {
    const Icon = topics[item.kind][2];
    const inner = (
      <>
        <Icon aria-hidden="true" className="h-5 w-5 shrink-0 text-content-secondary" />
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium" title={item.label}>{item.label}</span>
        {item.target ? (
          <ArrowUpRightIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
        ) : (
          <span className="text-xs text-content-secondary">{zh ? '暂不支持预览' : 'No preview'}</span>
        )}
      </>
    );
    const classes = 'flex w-full items-center gap-2 rounded-xl border border-border bg-panel px-3 py-2.5 text-left';
    return (
      <li key={item.target?.value ?? index}>
        {item.target ? (
          <button type="button" onClick={() => open(item)} aria-label={(zh ? '打开 ' : 'Open ') + item.label}
            className={classes + ' hover:bg-hover focus-visible:outline-brand'}>{inner}</button>
        ) : <div className={classes}>{inner}</div>}
      </li>
    );
  };
  const now = Date.now();
  const activityRow = (item: StageActivity, index: number) => {
    const Icon = item.outcome === 'ok' ? CheckCircleIcon : item.outcome === 'failed' ? ExclamationCircleIcon : ClockIcon;
    const status = item.recovered ? (zh ? '后续已成功' : 'Succeeded later')
      : item.offscreen ? (zh ? '未在前台' : 'In background') : outcomes[item.outcome][locale];
    const color = item.recovered ? 'text-content-secondary'
      : item.offscreen ? 'text-amber-800 dark:text-amber-300' : item.outcome === 'failed' ? 'text-red-600 dark:text-red-400'
      : item.outcome === 'ok' ? 'text-emerald-700 dark:text-emerald-400' : 'text-content-secondary';
    return (
      <li key={index} className="flex items-center gap-2 py-2">
        <Icon aria-hidden="true" className={'h-4 w-4 shrink-0 ' + color} />
        <div className="min-w-0 flex-1">
          <div className="text-[13px]">{actions[item.action][locale]}</div>
          {item.label && <div className="truncate text-xs text-content-secondary" title={item.label}>{item.label}</div>}
        </div>
        <div className="text-right text-[11px] leading-4 text-content-secondary">
          <div className={color}>{status}</div>
          <span className="tabular-nums">{formatPanelMessageTimestamp(item.timestamp, now)}</span>
        </div>
      </li>
    );
  };

  return (
    <section data-slot="workbot-live-stage" data-phase={phase}
      data-quiet={phase === 'idle' && !activity.length && !outputs.length} aria-label={name + (zh ? ' 工作现场' : ' Live Stage')}
      className="h-full min-h-0 w-full min-w-0 overflow-y-auto bg-main text-content-primary">
      <div key={session.id + ':' + stage.turnId} className="workbot-set" style={{ zoom }}>
        <header className="workbot-caption">
          <span className="min-w-0 flex-1 truncate font-semibold">{name}</span>
          {active && Number.isFinite(stage.startedAt) && stage.startedAt > 0 && (
            <TurnElapsed start={stage.startedAt} zh={zh} />
          )}
          <span className="workbot-location">{siteNames[site][locale]}</span>
        </header>

        <WorkBotMotion site={site} scene={scene} active={active} zh={zh} />
        <div role="status" aria-atomic="true" className="workbot-readout">
          <i className={tone} aria-hidden="true" />
          <div className="min-w-0">
            <h2 className="text-[15px] font-semibold leading-snug">{title}</h2>
            {subtitle && <p className="mt-1 break-words text-[13px] text-content-secondary">{subtitle}</p>}
          </div>
        </div>

        <div className="workbot-details space-y-4">
          {(stage.selected.length > 0 || stage.loaded.length > 0) && (
            <div className="space-y-1.5 rounded-xl bg-panel px-3 py-2.5 text-xs">
              {[stage.selected, stage.loaded].map((skills, index) => skills.length > 0 && (
                <div key={index} className="flex items-baseline gap-2">
                  <span className="shrink-0 text-content-secondary">{index === 0
                    ? (zh ? '已选技能' : 'Selected') : (zh ? '已读说明' : 'Loaded')}</span>
                  <span className="min-w-0 break-words font-medium">{skills.join(' · ')}</span>
                </div>
              ))}
            </div>
          )}

          {outputs.length > 0 && (
            <div>
              <h3 className="mb-2 text-xs font-medium text-content-secondary">{zh ? '文件与页面' : 'Files & pages'} · {outputs.length}</h3>
              <ul className="space-y-1.5">{outputs.slice(0, 3).map(outputRow)}</ul>
              {outputs.length > 3 && (
                <details className="mt-2 text-xs text-content-secondary">
                  <summary className="cursor-pointer">{zh ? '更多文件与页面' : 'More files & pages'} · {outputs.length - 3}</summary>
                  <ul className="mt-2 space-y-1.5 text-content-primary">{outputs.slice(3).map(outputRow)}</ul>
                </details>
              )}
            </div>
          )}

          {activity.length > 0 && (
            <div>
              <h3 className="text-xs font-medium text-content-secondary">{zh ? '本轮操作' : 'Activity this turn'} · {activity.length}</h3>
              <ol className="divide-y divide-border">{activity.slice(0, 4).map(activityRow)}</ol>
              {activity.length > 4 && (
                <details>
                  <summary className="cursor-pointer text-xs text-content-secondary">{zh ? '较早操作' : 'Earlier activity'} · {activity.length - 4}</summary>
                  <ol className="divide-y divide-border">{activity.slice(4).map(activityRow)}</ol>
                </details>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
