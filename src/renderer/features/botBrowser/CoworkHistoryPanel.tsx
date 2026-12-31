import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  CalendarDaysIcon, ChevronLeftIcon, ChevronRightIcon, MagnifyingGlassIcon,
  ChatBubbleLeftRightIcon, ArrowUturnLeftIcon, XMarkIcon, UserIcon,
} from '@heroicons/react/24/outline';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { StudioChatHistoryMessage as Message, StudioChatHistoryPage as Page, StudioChatHistoryQuery as Query } from '../../../shared/studioChatHistory';
import { i18nService } from '../../services/i18n';
import { builtinAvatarSrc, getBuiltinAvatarByReference } from '../../assets/builtinAvatars';
import { isRenderableAvatarSource } from '../../utils/avatarSource';
import { calendarCells, localDayKey, weekdayHeaderKeys } from './panelHistoryDateFilter';
import { formatPanelClock } from './panelMessageTimestamp';
import { extendHistory, historyDayLabel, historySnippet } from './studioHistoryView';

interface Twin { id: number; name: string; avatar?: string | null }
interface Props {
  twin: Twin | null;
  latestId?: string;
  onQuote: (message: Message) => void;
  onClose: () => void;
}
const t = (key: string) => i18nService.t(key);
const iconButton = 'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-secondary hover:bg-hover hover:text-content-primary';
const textButton = 'inline-flex items-center justify-center gap-1 rounded-lg px-2 py-1 text-xs text-content-secondary hover:bg-hover hover:text-content-primary';
const dayLabel = (time: number) => historyDayLabel(time, i18nService.getLanguage() === 'zh');

// Each filter/anchor has its own keyed read. Late responses from a different
// query, a dismissed calendar or a different Twin never update this view.
function useHistoryPage(query: Query) {
  const [page, setPage] = useState<Page>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<'initial' | 'before' | 'after'>();
  const request = useRef(0);
  const initialQuery = useRef(query);
  const read = async (direction: 'initial' | 'before' | 'after' = 'initial') => {
    const serial = ++request.current;
    setLoading(true);
    setError(undefined);
    const { around, ...filters } = initialQuery.current;
    const args = direction === 'initial' ? initialQuery.current : {
      ...filters, [direction]: direction === 'before' ? page?.messages[page.messages.length - 1]?.id : page?.messages[0]?.id,
    };
    try {
      const result = await window.electron.cowork.getStudioChatHistory(args);
      if (request.current !== serial) return;
      if (!result?.success || !result.page) throw new Error();
      if (direction === 'initial' && around && !result.page.messages.some(m => m.id === around)) throw new Error();
      setPage(!page || direction === 'initial' ? result.page : extendHistory(page, result.page, direction));
    } catch {
      if (request.current === serial) setError(direction);
    } finally {
      if (request.current === serial) setLoading(false);
    }
  };
  useEffect(() => {
    void read();
    return () => { ++request.current; };
  }, []);
  const feedback = error ? (
    <div role="alert" className="p-3 text-center text-xs text-content-secondary">
      {t('studioHistoryError')} <button className={textButton + ' underline'} onClick={() => void read(error)}>{t('retry')}</button>
    </div>
  ) : loading ? <div role="status" className="py-3 text-center text-xs text-content-secondary">{t('loading')}</div> : null;
  return { page, read, loading, feedback };
}

function HistoryDays({ query, day, onDay }: { query: Query; day?: string; onDay: (day: string) => void }) {
  const {page, feedback} = useHistoryPage({...query, limit: 1});
  if (!page || !query.month) return feedback;
  const [year, month] = query.month.split('-').map(Number);
  const active = new Set(page.activeDays);
  const today = localDayKey(Date.now());
  return <div className="grid grid-cols-7 gap-y-0.5 text-center text-xs">
    {weekdayHeaderKeys.map(key => <span key={key} className="py-1 text-[11px] text-content-secondary">{t(key)}</span>)}
    {calendarCells(year, month - 1).map(cell => !cell.inMonth ? <span key={cell.key} /> : (
      <button key={cell.key} type="button" disabled={!active.has(cell.key)}
        onClick={() => onDay(cell.key)} aria-label={cell.key} aria-pressed={day === cell.key}
        aria-current={today === cell.key ? 'date' : undefined}
        className="relative mx-auto h-7 w-7 rounded-full tabular-nums enabled:hover:bg-hover disabled:opacity-35 aria-pressed:bg-claude-accent aria-pressed:text-claude-accentInk">
        {cell.day}
        {active.has(cell.key) && day !== cell.key && <span className="absolute inset-x-0 bottom-0.5 mx-auto h-1 w-1 rounded-full bg-claude-accent" />}
      </button>
    ))}
  </div>;
}

function DatePicker({ query, onDay }: { query: Query; onDay: (key: string) => void }) {
  const [month, setMonth] = useState(() => query.day?.slice(0,7) || localDayKey(Date.now()).slice(0,7));
  const [y, m] = month.split('-').map(Number);
  const move = (offset: number) => setMonth(localDayKey(new Date(y, m - 1 + offset, 1).getTime()).slice(0,7));
  const monthQuery = {metabotId:query.metabotId, keyword:query.keyword, sender:query.sender, month};
  return <div className="mx-3 mb-1 rounded-xl border border-border p-2">
    <div className="flex items-center justify-between">
      <button className={iconButton} onClick={() => move(-1)} aria-label={t('studioHistoryPrevMonth')}><ChevronLeftIcon className="h-4 w-4"/></button>
      <span className="text-xs font-medium">{new Date(y, m - 1, 1).toLocaleDateString(i18nService.getLanguage() === 'zh' ? 'zh-CN' : 'en-US',{year:'numeric',month:'long'})}</span>
      <button className={iconButton + ' disabled:opacity-30'} disabled={month >= localDayKey(Date.now()).slice(0,7)}
        onClick={() => move(1)} aria-label={t('studioHistoryNextMonth')}><ChevronRightIcon className="h-4 w-4"/></button>
    </div>
    <HistoryDays key={JSON.stringify(monthQuery)} query={monthQuery} day={query.day} onDay={onDay}/>
  </div>;
}

function SpeakerAvatar({ user, twin }: { user: boolean; twin: Twin }) {
  const builtin = getBuiltinAvatarByReference(twin.avatar);
  const src = builtin ? builtinAvatarSrc(builtin) : twin.avatar && isRenderableAvatarSource(twin.avatar) ? twin.avatar : null;
  return <span aria-hidden className={'mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-full text-xs ' +
    (user ? 'bg-hover text-content-secondary' : 'bg-claude-accent/20')}>
    {user ? <UserIcon className="h-4 w-4"/> : src ? <img className="h-full w-full object-cover" src={src} alt=""/> : twin.name.slice(0,1)}
  </span>;
}

export function MessageHit({ message, twin, keyword, open }: {
  message: Message; twin: Twin; keyword: string; open: () => void;
}) {
  const user = message.type === 'user';
  const needle = keyword.trim().replace(/\s+/gu, ' ');
  const snippet = historySnippet(message.content, needle);
  const at = needle ? snippet.toLowerCase().indexOf(needle.toLowerCase()) : -1;
  return <button type="button" onClick={open} title={t('studioHistoryContext')}
    className="group flex w-full min-w-0 items-start gap-2.5 rounded-xl px-2.5 py-2.5 text-left hover:bg-hover focus-visible:bg-hover">
    <SpeakerAvatar user={user} twin={twin}/>
    <span className="min-w-0 flex-1">
      <span className="mb-0.5 flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-xs font-medium">{user ? t('studioHistoryMe') : twin.name}</span>
        <time className="text-[11px] tabular-nums text-content-secondary">{formatPanelClock(new Date(message.timestamp))}</time>
      </span>
      <span className="line-clamp-2 text-[13px] leading-[1.55] text-content-secondary [overflow-wrap:anywhere]">
        {at < 0 ? snippet : <>{snippet.slice(0,at)}<mark className="rounded-sm bg-claude-accent text-claude-accentInk">{snippet.slice(at, at + needle.length)}</mark>{snippet.slice(at + needle.length)}</>}
      </span>
    </span>
  </button>;
}

function MessageResults({ query, twin, onRead, reset }: {
  query: Query; twin: Twin; onRead: (id: string) => void; reset: () => void;
}) {
  const { page, read, loading, feedback } = useHistoryPage({...query,limit:32});
  const filtered = !!(query.keyword || query.day || query.sender);
  return <>
    {page?.messages.map((message,index) => <React.Fragment key={message.id}>
      {(!index || localDayKey(message.timestamp) !== localDayKey(page.messages[index-1].timestamp)) &&
        <h3 className="mx-2.5 flex items-center gap-2 pb-1 pt-3 text-[11px] font-medium text-content-secondary">
          {dayLabel(message.timestamp)}<span className="h-px flex-1 bg-border"/>
        </h3>}
      <MessageHit message={message} twin={twin} keyword={query.keyword || ''} open={() => onRead(message.id)}/>
    </React.Fragment>)}
    {page && !page.messages.length && <div className="flex flex-col items-center gap-2 py-12 text-xs text-content-secondary">
      <ChatBubbleLeftRightIcon className="h-7 w-7 opacity-60"/>
      {t(filtered ? 'studioHistoryNoMatches' : 'studioHistoryEmpty')}
      {filtered && <button type="button" onClick={reset} className={textButton + ' underline'}>{t('studioHistoryReset')}</button>}
    </div>}
    {feedback}
    {page?.hasOlder && !loading && !feedback && <button className={textButton + ' my-2 w-full'} onClick={() => void read('before')}>{t('studioHistoryEarlier')}</button>}
  </>;
}

// History is a reading surface. Never remount a live tool, preview, payment
// or decision card when rendering an old message, or fetch external media.
export function HistoryText({ message }: {message: Message}) {
  if (message.type === 'user') return <div className="whitespace-pre-wrap">{message.content}</div>;
  return <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
    a: ({children}) => <span className="font-medium">{children}</span>,
    img: ({alt}) => <span>{alt}</span>,
    input: () => null,
    table: ({children}) => <div className="overflow-x-auto"><table className="text-xs">{children}</table></div>,
  }}>{message.content}</ReactMarkdown>;
}

function MessageContext({ id, twin, onQuote }: {id:string; twin:Twin; onQuote:Props['onQuote']}) {
  const {page, read, loading, feedback} = useHistoryPage({metabotId:twin.id, around:id, limit:13});
  const list = useRef<HTMLDivElement>(null);
  const focus = useRef<HTMLElement>(null);
  const positioned = useRef(false);
  const restore = useRef<number | null>(null);
  const messages = page?.messages.slice().reverse() ?? [];
  useLayoutEffect(() => {
    const box = list.current;
    const el = focus.current;
    if (!box || !el) return;
    const top = el.getBoundingClientRect().top - box.getBoundingClientRect().top;
    if (!positioned.current) {
      box.scrollTop += top - Math.max(16, (box.clientHeight - el.offsetHeight) / 2);
      positioned.current = true;
      el.focus({preventScroll:true});
    } else if (restore.current !== null) {
      box.scrollTop += top - restore.current;
      restore.current = null;
    }
  }, [page]);
  const earlier = () => {
    if (list.current && focus.current) restore.current = focus.current.getBoundingClientRect().top - list.current.getBoundingClientRect().top;
    void read('before');
  };
  return <div ref={list} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3 [overflow-anchor:none]">
    {page?.hasOlder && <button className={textButton + ' w-full'} disabled={loading} onClick={earlier}>{t('studioHistoryEarlier')}</button>}
    {messages.map((message,index) => {
      const active = message.id === id;
      const user = message.type === 'user';
      return <React.Fragment key={message.id}>
        {(!index || localDayKey(message.timestamp) !== localDayKey(messages[index-1].timestamp)) &&
          <h3 className="py-2 text-center text-[11px] text-content-secondary">{dayLabel(message.timestamp)}</h3>}
        <article tabIndex={active ? -1 : undefined} ref={active ? focus : undefined}
          aria-current={active ? 'true' : undefined}
          className={'group mb-2 flex flex-col gap-1 rounded-xl px-2.5 py-2 outline-none ' +
            (active ? 'bg-claude-accent/10 ring-1 ring-inset ring-claude-accent/60 ' : '') + (user ? 'items-end' : 'items-start')}>
          <div className="flex max-w-full items-center gap-2 text-[11px] text-content-secondary">
            {active && <span className="shrink-0 font-medium">{t('studioHistorySelected')}</span>}
            <span className="truncate">{user ? t('studioHistoryMe') : twin.name}</span>
            <time className="tabular-nums">{formatPanelClock(new Date(message.timestamp))}</time>
            <button className="inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 hover:bg-hover focus-visible:opacity-100 group-hover:opacity-100 opacity-60"
              onClick={() => onQuote(message)} title={t('botBrowserPanelMenuQuoteReply')} aria-label={t('botBrowserPanelMenuQuoteReply')}>
              <ArrowUturnLeftIcon className="h-3.5 w-3.5"/>
            </button>
          </div>
          <div className={'max-w-full select-text text-[13px] leading-5 [overflow-wrap:anywhere] [&_p+p]:mt-1 [&_ul]:list-disc [&_ol]:list-decimal [&_li]:ml-4 [&_pre]:overflow-x-auto [&_td]:border [&_td]:border-border [&_td]:p-1 [&_th]:p-1 ' +
            (user ? 'rounded-lg bg-hover px-2.5 py-1.5' : '')}>
            <HistoryText message={message}/>
          </div>
        </article>
      </React.Fragment>;
    })}
    {feedback}
    {page?.hasNewer && <button className={textButton + ' w-full'} disabled={loading} onClick={() => void read('after')}>{t('studioHistoryLater')}</button>}
  </div>;
}

const CoworkHistoryPanel: React.FC<Props> = ({twin, latestId, onClose, onQuote}) => {
  const [snapshot, setSnapshot] = useState(latestId);
  const [text, setText] = useState('');
  const [keyword, setKeyword] = useState('');
  const [sender, setSender] = useState<Query['sender']>();
  const [day, setDay] = useState<string>();
  const [calendar, setCalendar] = useState(false);
  const [anchor, setAnchor] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const prior = useRef<HTMLElement | null>(null);
  const results = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const timer = window.setTimeout(() => setKeyword(text.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [text]);
  useEffect(() => {
    const focus = () => {
      setAnchor(undefined);
      requestAnimationFrame(() => input.current?.focus());
    };
    input.current?.focus();
    window.addEventListener('cowork:shortcut:search', focus);
    return () => window.removeEventListener('cowork:shortcut:search', focus);
  }, []);
  useLayoutEffect(() => {
    if (results.current) results.current.scrollTop = 0;
  }, [keyword, sender, day, calendar, snapshot]);
  const reset = () => {
    setText('');
    setKeyword('');
    setDay(undefined);
    setSender(undefined);
    setCalendar(false);
    input.current?.focus();
  };
  const back = () => {
    setAnchor(undefined);
    requestAnimationFrame(() => prior.current?.focus({preventScroll:true}));
  };
  const read = (id: string) => {
    prior.current = document.activeElement as HTMLElement;
    setAnchor(id);
  };
  const query = {metabotId:twin?.id ?? 0, keyword, day, sender};
  const heading = t(anchor ? 'studioHistoryContextTitle' : 'studioChatHistory');
  return (
    <div data-slot="cowork-history-panel" role="dialog" aria-label={heading}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        if (anchor) back();
        else if (calendar) setCalendar(false);
        else onClose();
      }}
      className="absolute inset-0 z-30 flex min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-panel text-content-primary shadow-sm">
      <div className="flex shrink-0 items-center gap-2 px-3 py-2">
        {anchor && <button type="button" className={iconButton} aria-label={t('back')} onClick={back} autoFocus><ChevronLeftIcon className="h-4 w-4"/></button>}
        <h2 className="shrink-0 text-sm font-medium">{heading}</h2>
        <span className="min-w-0 flex-1 truncate text-xs text-content-secondary">{twin?.name}</span>
        <button type="button" className={iconButton} onClick={onClose} title={t('studioHistoryChatReturn')} aria-label={t('close')}>
          <XMarkIcon className="h-4 w-4"/>
        </button>
      </div>
      {!twin ? <div className="px-4 py-8 text-center text-xs text-content-secondary">{t('studioHistoryNoTwin')}</div> : <>
        <div className={anchor ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>
          <div className="mx-3 flex shrink-0 items-center gap-2 rounded-lg border border-transparent bg-hover px-2.5 focus-within:border-claude-accent">
            <MagnifyingGlassIcon aria-hidden className="h-4 w-4 shrink-0 text-content-secondary"/>
            <input ref={input} type="text" role="searchbox" autoComplete="off" value={text} maxLength={512} placeholder={t('studioHistorySearch')}
              aria-label={t('studioHistorySearch')} onChange={event => setText(event.target.value)}
              className="h-8 min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-content-secondary"/>
            {text && <button type="button" onClick={() => {setText('');setKeyword('');input.current?.focus();}}
              aria-label={t('clear')} className={iconButton}><XMarkIcon className="h-3.5 w-3.5"/></button>}
          </div>
          <div className="mx-3 flex shrink-0 items-center gap-1 py-2">
            <div role="group" aria-label={t('studioHistorySender')} className="flex min-w-0 flex-1 items-center gap-0.5">
              {([undefined, 'user', 'assistant'] as const).map(value => (
                <button key={value ?? 'all'} aria-pressed={sender === value} onClick={() => setSender(value)}
                  className={textButton + (sender === value ? ' bg-hover font-medium text-content-primary' : '') + (value === 'assistant' ? ' min-w-0' : ' shrink-0')}>
                  <span className="truncate">{value === 'user' ? t('studioHistoryMe') : value ? twin.name : t('studioHistoryAll')}</span>
                </button>
              ))}
            </div>
            <button type="button" aria-expanded={calendar} onClick={() => setCalendar(!calendar)}
              className={textButton + ' shrink-0 ' + (calendar || day ? 'bg-hover text-content-primary' : '')}>
              <CalendarDaysIcon className="h-4 w-4"/>{day || t('studioHistoryDay')}
            </button>
            {day && <button className={iconButton} onClick={() => {setDay(undefined);setCalendar(false);}} aria-label={t('clear')+' '+t('studioHistoryDay')}><XMarkIcon className="h-3.5 w-3.5"/></button>}
          </div>
          <div className="h-px shrink-0 bg-border"/>
          {latestId && latestId !== snapshot && (
            <button className={textButton + ' shrink-0'} onClick={() => {reset();setSnapshot(latestId);}}>{t('studioHistoryNew')}</button>
          )}
          <div ref={results} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-2">
            {calendar && <div className="pt-2"><DatePicker query={query} onDay={value => {setDay(value);setCalendar(false);}}/></div>}
            {keyword === text.trim() && <MessageResults key={JSON.stringify([query,snapshot])} query={query} twin={twin} onRead={read} reset={reset}/>}
          </div>
        </div>
        {anchor && <MessageContext id={anchor} twin={twin} onQuote={onQuote}/>}
      </>}
    </div>
  );
};
export default CoworkHistoryPanel;
