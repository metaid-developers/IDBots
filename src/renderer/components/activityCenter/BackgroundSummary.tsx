import React from 'react';
import { ArchiveBoxIcon, Squares2X2Icon } from '@heroicons/react/24/outline';
import type { ActivityProcess } from '../../types/activityCenter';
import type { ActivityRow } from './model';

type Props = {
  rows: ActivityRow[];
  zh: boolean;
  value: string;
  ruleLimit?: number;
  onChange: (key: string) => void;
};

function botId(p?: ActivityProcess) {
  const source = p && (p.kind === 'surf' || p.kind === 'dream') && p.id.startsWith(p.kind + ':')
    ? p.id.slice(p.kind.length + 1) : '';
  const id = p?.kind === 'schedule' ? p.schedule?.botId : /^[1-9]\d*$/.test(source) ? Number(source) : undefined;
  return id && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

// A finished run does not close a recurring rule. Old installations may
// lack the live flag, so fold only positively identified terminal states.
const terminal = new Set(['stopped', 'completed', 'completed_empty', 'done', 'failed', 'success',
  'error', 'cancelled', 'timed_out', 'timeout', 'skipped', 'crashed']);
function ruleState(p?: ActivityProcess) {
  if (p?.kind !== 'schedule' || !p.schedule?.autonomous) return;
  if (p.state === 'running') return 'live';
  if (p.schedule.live !== undefined) return p.schedule.live ? 'live' : 'past';
  if (terminal.has(p.state)) return 'past';
  if (p.state === 'scheduled' || p.state === 'queued') return 'live';
}

function folded(row: ActivityRow) {
  const p = row.process;
  return !row.decision && !!p && ruleState(p) === 'past' && !p.blocker && !p.decisions.length &&
    !p.reviews?.some(r => r.disposition !== 'archive' && r.disposition !== 'guidance');
}

function matches(row: ActivityRow, value: string) {
  const past = folded(row);
  if (!value || value === 'past') return past === !!value;
  const id = botId(row.process);
  return id !== undefined && value === (past ? 'past:' : 'bot:') + id;
}

export function validBackgroundFilter(rows: ActivityRow[], value: string) {
  return !value || rows.some(row => matches(row, value));
}

export function filterBackground(rows: ActivityRow[], value: string): ActivityRow[] {
  const key = validBackgroundFilter(rows, value) ? value : '';
  return rows.filter(row => matches(row, key));
}

function counts() {
  return { surf: 0, dream: 0, other: 0 };
}
function botSummary(id: number, name: string) {
  return { id, name: name || 'Bot #' + id, current:0, past:0, live:0, next:0,
    activeSources:counts(), pastSources:counts() };
}

function summarize(rows: ActivityRow[]) {
  const byId = new Map<number, ReturnType<typeof botSummary>>();
  let past = 0;
  for (const row of rows) {
    const hidden = folded(row);
    if (hidden) past++;
    const p = row.process;
    const id = botId(p);
    if (!p || !id) continue;
    const bot = byId.get(id) ?? botSummary(id, p.actor);
    byId.set(id, bot);
    if (hidden) bot.past++;
    else bot.current++;
    const live = ruleState(p) === 'live';
    if (!live && !hidden) continue;
    const source = p.schedule?.source;
    const sources = live ? bot.activeSources : bot.pastSources;
    sources[source === 'surf' || source === 'dream' ? source : 'other']++;
    if (live) {
      bot.live++;
      if (p.state !== 'running' && p.next && p.next > 0 && (!bot.next || p.next < bot.next) &&
          Number.isFinite(new Date(p.next).getTime())) {
        bot.next = p.next;
      }
    }
  }
  const bots = [...byId.values()].sort((a,b) => a.id - b.id);
  const names = new Set<string>();
  const duplicate = new Set<string>();
  for (const { name } of bots) {
    if (names.has(name)) duplicate.add(name);
    names.add(name);
  }
  return { bots, duplicate, past, current:rows.length - past };
}

const dates = ['en-GB', 'zh-CN'].map(locale => new Intl.DateTimeFormat(locale, {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12:false,
}));

export default function BackgroundSummary({ rows, zh, value, onChange, ruleLimit }: Props) {
  const t = (en: string, cn: string) => zh ? cn : en;
  const { bots, duplicate, current, past } = React.useMemo(() => summarize(rows), [rows]);
  const key = validBackgroundFilter(rows, value) ? value : '';
  const history = key === 'past' || key.startsWith('past:');
  const visible = bots.filter(b => history ? b.past : b.current);
  if (!past && !visible.length) return null;
  return <div className="th-background" role="group" aria-label={t('Background activity', '后台活动')}>
    <div className="bg-period" role="group" aria-label={t('Period', '时间范围')}>
      <button type="button" aria-pressed={!history} onClick={() => onChange('')}>
        <Squares2X2Icon/>{t('Overview', '概览')}<span>{current}</span>
      </button>
      {!!past && <button type="button" aria-pressed={history} onClick={() => onChange('past')}>
        <ArchiveBoxIcon/>{t('Past rules', '历史规则')}<span>{past}</span>
      </button>}
    </div>
    {!!visible.length && <div className="bg-bots" role="group" aria-label={t('Filter by bot', '按 Bot 筛选')}>
      {visible.map(bot => {
        const target = (history ? 'past:' : 'bot:') + bot.id;
        const suffix = duplicate.has(bot.name) ? ' #' + bot.id : '';
        const sources = history ? bot.pastSources : bot.activeSources;
        const full = !!ruleLimit && bot.live >= ruleLimit;
        const detail = [
          sources.surf && t('Surf ', '冲浪 ') + sources.surf,
          sources.dream && t('Dream ', '梦境 ') + sources.dream,
          sources.other && t('Other ', '其他 ') + sources.other,
          !history && bot.next && t('Next ', '下次 ') + dates[Number(zh)].format(bot.next),
        ].filter(Boolean).join(' · ');
        return <button type="button" key={target} aria-pressed={key === target}
          title={ruleLimit ? t('Surf and dream rules share a limit per bot. Your own schedules are separate.',
            '冲浪和梦境共用每个 Bot 的自主规则上限。你指定的定时任务单独管理。') : undefined}
          onClick={() => onChange(key === target ? history ? 'past' : '' : target)}>
          <span className="bg-meta">
            <strong title={bot.name + suffix}>{bot.name}</strong>
            {suffix && <span>{suffix}</span>}
            <span>{t('Live ', '生效 ') + bot.live}{ruleLimit ? ' / ' + ruleLimit : ''}</span>
            {full && !history && <span>{t('New rules on hold','暂缓新增')}</span>}
            <span>{t('Past ', '历史 ') + bot.past}</span>
          </span>
          <span>{detail || (zh ? bot.current + ' 项后台活动' : 'Background items · ' + bot.current)}</span>
        </button>;
      })}
    </div>}
  </div>;
}
