import React from 'react';
import type { ActivityLog, ActivityResult, ActivityRun } from '../../types/activityCenter';

type Props = { run: ActivityRun; zh: boolean };
type ReadLog = (session: string) => Promise<ActivityResult<ActivityLog[]>>;
type ToolEvent = { at: number; actor: 'tool_use' | 'tool_result' };
type LogView = { events: ToolEvent[]; limited: boolean };

function timestamp(at?: number) {
  return Number.isSafeInteger(at) && at > 0 && Number.isFinite(new Date(at).getTime());
}

// A standing session can contain many fires. Never use the task timestamp,
// a guessed time span or the whole transcript as evidence for this run.
function hasWindow(run: ActivityRun) {
  return !!run.sessionId?.trim() && !run.sessionId.startsWith('briefing:') &&
    timestamp(run.startedAt) && timestamp(run.endedAt) && run.startedAt < run.endedAt;
}

export async function readRunLog(run: ActivityRun, read: ReadLog): Promise<LogView | null> {
  if (!hasWindow(run)) return null;
  try {
    const result = await read(run.sessionId);
    if (!result.success || !Array.isArray(result.data)) return null;
    // activityTranscript supplies the latest 80 entries in descending order.
    // Only retain event kinds and timestamps. Text may include credentials,
    // private reasoning, other conversations or tool arguments and results.
    const events: ToolEvent[] = [];
    let limited = result.data.length >= 80;
    for (let i = result.data.length - 1; i >= 0; i--) {
      const row = result.data[i];
      if (!timestamp(row?.at)) continue;
      if (row.at < run.startedAt) limited = false;
      if (row.at < run.startedAt || row.at > run.endedAt) continue;
      if (row.actor === 'tool_use' || row.actor === 'tool_result') {
        events.push({ at: row.at, actor: row.actor });
      }
    }
    return { events, limited };
  } catch {
    return null;
  }
}

function Events({ run, zh }: Props) {
  const [view, setView] = React.useState<LogView | null>();
  const [attempt, retry] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    let current = true;
    void readRunLog(run, session => window.electron.activityCenter.log(session))
      .then(value => { if (current) setView(value); });
    return () => { current = false; };
  }, [run.sessionId, run.startedAt, run.endedAt, attempt]);

  if (view === undefined) return <small role="status">{zh ? '正在读取记录…' : 'Loading events…'}</small>;
  if (!view) return <div role="alert">
    {zh ? '无法读取本次记录。' : 'Could not load events.'}
    <button type="button" onClick={() => { setView(undefined); retry(); }}>{zh ? '重新读取' : 'Retry'}</button>
  </div>;

  const time = new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en-GB', {
    hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23',
  });
  return <>
    {view.limited && <small>{zh ? '仅读取了最近 80 条记录，本次执行的早期事件可能缺失。'
      : 'Only the latest 80 entries were read. Earlier events for this run may be missing.'}</small>}
    {!view.events.length ? <small>{zh ? '可读范围内没有本次执行的工具事件。' : 'No tool events for this run in the available entries.'}</small> :
      <ol className="mt-2 max-h-56 overflow-y-auto overscroll-contain text-[var(--ac-text)]">
        {view.events.map(({ at, actor }, i) => <li className="flex gap-3 py-1" key={i}>
          <time className="tabular-nums text-[var(--ac-hint)]" dateTime={new Date(at).toISOString()}
            title={new Date(at).toLocaleString(zh ? 'zh-CN' : 'en-GB')}>{time.format(at)}</time>
          {actor === 'tool_use' ? zh ? '调用工具' : 'Tool invoked' : zh ? '工具返回' : 'Tool returned'}
        </li>)}
      </ol>}
  </>;
}

function Disclosure({ run, zh }: Props) {
  const [open, setOpen] = React.useState(false);
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{zh ? '本次执行的工具事件' : 'Tool events for this run'}</summary>
    {open && <Events run={run} zh={zh}/>}
  </details>;
}

export default function RunLog({ run, zh }: Props) {
  if (!hasWindow(run)) return <small>{run.state === 'running' && !run.endedAt
    ? zh ? '执行尚未结束，暂时无法核对工具事件。' : 'Tool events are unavailable while the run is in progress.'
    : zh ? '无法单独核对本次执行的工具事件。' : 'Tool events could not be isolated for this run.'}</small>;
  return <Disclosure key={JSON.stringify([run.id, run.sessionId, run.startedAt, run.endedAt])} run={run} zh={zh}/>;
}
