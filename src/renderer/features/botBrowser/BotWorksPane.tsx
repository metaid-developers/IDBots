import React, { forwardRef, useCallback, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ChevronDoubleRightIcon, MinusIcon, PlusIcon, ChatBubbleLeftIcon } from '@heroicons/react/24/outline';
import { i18nService } from '../../services/i18n';
import type { CoworkSession, CoworkPermissionRequest } from '../../types/cowork';
import type { BotBrowserSurfaceHandle, BotBrowserTabCommand, BotBrowserTabCommandResult } from './types';
import { buildLocalPreviewUri } from './localPreviewUri';
import { buildMarkedElementsBlock } from './markedElementsPrompt';
import {
  clampSplit, commandPresentation, createPaneMemory, initialSplit, isWorkbenchUri,
  rememberTabs, restoreTabs, splitStorageKey, type PaneOwner, type PaneState,
} from './botWorksPaneModel';

const memory = createPaneMemory();
type Send = (command: BotBrowserTabCommand) => Promise<BotBrowserTabCommandResult>;
type Register = (scope: PaneOwner, send: Send) => () => void;
type Runtime = typeof import('./BotBrowserSurface') & { registerWorkbench?: Register };

export type PaneHandle = { toggle(): void; openUri(uri: string): void };
interface Props {
  owner: PaneOwner;
  botName?: string;
  session: CoworkSession;
  isStreaming: boolean;
  pendingPermission?: CoworkPermissionRequest | null;
  onOpenChange: (open: boolean) => void;
  onQuote: (text: string) => void;
  /** A quiet, optional status line. Never mount it over a hidden or different tab. */
  browserActivity?: React.ReactNode;
  stage?: React.ComponentType<{
    session: CoworkSession;
    isStreaming: boolean;
    pendingPermission?: CoworkPermissionRequest | null;
    onOpenUri: (uri: string) => void;
    onOpenFile: (path: string) => void;
    botName?: string;
    zoom?: number;
  }>;
}

function Splitter({ onWidth }: { onWidth: (width: number) => void }) {
  const node = useRef<HTMLDivElement>(null);
  const ratio = useRef(initialSplit());
  const drag = useRef<number | null>(null);
  const measure = useCallback((next?: number) => {
    const total = node.current?.parentElement?.clientWidth || 0;
    if (!total) return;
    const width = clampSplit(next ?? ratio.current, total);
    if (next != null) ratio.current = width / Math.max(1,total - 5);
    onWidth(width);
    node.current?.setAttribute('aria-valuenow', String(Math.round(100 * width / total)));
  }, [onWidth]);
  useLayoutEffect(() => {
    const parent = node.current?.parentElement;
    if (!parent) return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(parent);
    measure();
    return () => observer.disconnect();
  }, [measure]);
  const save = () => {
    try { localStorage.setItem(splitStorageKey, String(ratio.current)); } catch { /* Optional local preference. */ }
  };
  const reset = () => { measure(.53); save(); };
  return <div className="bw-seam non-draggable" ref={node} role="separator" tabIndex={0}
    aria-orientation="vertical" aria-label={i18nService.getLanguage()==='zh'?'调整浏览器宽度':'Resize Bot Browser'}
    onDoubleClick={reset}
    onKeyDown={e => {
      if (e.key === 'Enter') reset();
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        measure(ratio.current + (e.key === 'ArrowLeft' ? .035 : -.035));
        save();
      }
    }}
    onPointerDown={e => {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = e.pointerId;
    }}
    onPointerMove={e => {
      const bounds = node.current?.parentElement?.getBoundingClientRect();
      if (drag.current === e.pointerId && bounds && bounds.width > 5) {
        measure((bounds.right - e.clientX - 2.5) / (bounds.width - 5));
      }
    }}
    onLostPointerCapture={() => { drag.current = null; save(); }} />;
}

// Keyed by the pair (session, actor). Only a visible local BotWorks conversation
// registers for commands. A collapsed pane can resume its own iframe without
// ever mounting a second Studio shell or changing the workspace navigation.
export const BotWorksPane = forwardRef<PaneHandle, Props>(function BotWorksPane(
  { owner, botName, session, isStreaming, pendingPermission, onOpenChange, onQuote, stage: Stage, browserActivity }, ref,
) {
  const [state, setState] = useState(() => {
    const saved = memory.get(owner);
    return Stage ? saved : { ...saved, browser:true };
  });
  const current = useRef(state);
  const [width, setWidth] = useState(0);
  const [error, setError] = useState('');
  const [runtime, setRuntime] = useState<Runtime | null>(null);
  const [started,setStarted] = useState(state.open && state.browser);
  const browser = useRef<BotBrowserSurfaceHandle>(null);
  const loading = useRef<Promise<Runtime> | null>(null);
  const quoting = useRef(false);
  quoting.current = !pendingPermission;
  const live = useRef(false);
  const restored = useRef(false);
  const queue = useRef(Promise.resolve());
  const ownerRef = useRef(owner);
  const callbacks = useRef({onOpenChange,onQuote});
  callbacks.current = {onOpenChange,onQuote};
  const zh = i18nService.getLanguage() === 'zh';
  const unavailable = zh ? '当前会话的浏览器不可用，请重新打开。' : 'Reopen the browser in this conversation.';
  const update = useCallback((patch: Partial<PaneState>) => {
    if (!live.current) return;
    const prev = current.current;
    const next = { ...prev, ...patch };
    memory.set(ownerRef.current, next);
    current.current = next;
    setState(next);
    if (prev.open !== next.open) callbacks.current.onOpenChange(next.open);
  },[]);
  const fail = useCallback((message: string) => {
    if (live.current) setError(message || unavailable);
  },[unavailable]);
  const navigate = useCallback<Send>((command) => {
    const run = async () => {
      if (!live.current) throw new Error(unavailable);
      const { open, browser: web } = current.current;
      const presentation = commandPresentation(command, open && web);
      if (presentation === 'empty') return { action:command.action, tabs:[], activeTab:null };
      if (presentation === 'unavailable') throw new Error(unavailable);
      if (presentation === 'show') {
        const module = await loading.current;
        if (!module?.registerWorkbench || !live.current) throw new Error(unavailable);
        flushSync(() => {
          setRuntime(module);
          setError('');
          setStarted(true);
          update({ open:true, browser:true });
        });
      }
      const surface = browser.current;
      const send: Send = async input => {
        if (!live.current || !surface || surface !== browser.current || !current.current.open || !current.current.browser) {
          throw new Error(unavailable);
        }
        const result = await surface.controlTabs(input);
        if (!live.current || surface !== browser.current) throw new Error(unavailable);
        return result;
      };
      if (!restored.current) {
        await restoreTabs(current.current.tabs, send);
        restored.current = true;
      }
      const result = await send(command);
      update({ tabs: rememberTabs(result.tabs) });
      return result;
    };
    const job = queue.current.then(run);
    queue.current = job.then(() => {}, () => {});
    return job;
  }, [unavailable, update]);

  useLayoutEffect(() => {
    live.current = true;
    callbacks.current.onOpenChange(current.current.open);
    let disposed = false;
    let unregister: (() => void) | undefined;
    loading.current = import('./BotBrowserSurface');
    void loading.current.then((module: Runtime) => {
      if (disposed) return;
      // No unscoped fallback on hosts that predate the identity boundary.
      if (!module.registerWorkbench) { fail(unavailable); return; }
      setRuntime(module);
      unregister = module.registerWorkbench(ownerRef.current, navigate);
    }).catch(() => fail(unavailable));
    return () => { disposed = true; live.current = false; unregister?.(); };
  }, [navigate, unavailable, fail]);

  const openUri = useCallback((uri: string) => {
    if (!isWorkbenchUri(uri)) { fail(unavailable); return; }
    const first = !started && !current.current.tabs.length;
    void navigate({action: first ? 'navigate-tab' : 'open-tab', uri, activate:true})
      .catch(() => fail(unavailable));
  },[started,navigate,fail,unavailable]);
  const toggle = () => {
    const open = !current.current.open;
    if (open && current.current.browser) setStarted(true);
    update({ open });
  };
  useImperativeHandle(ref,()=>({ toggle, openUri }));
  const shown = state.open && state.browser;
  const name = botName?.trim() || session.metabotName;
  const snapshot = useCallback(() => {
    if (!live.current || !current.current.open || !current.current.browser) return;
    void navigate({action:'get-tabs'}).catch(() => fail(unavailable));
  },[navigate, fail, unavailable]);
  const quote = async () => {
    const surface = browser.current;
    if (!surface) return;
    try {
      const tab = (await navigate({action:'get-active-tab'})).activeTab;
      if (!tab?.uri || !isWorkbenchUri(tab.uri)) throw new Error(unavailable);
      const selection = await surface.getElementSelections(tab.id).catch(() => null);
      if (!live.current || surface !== browser.current || !current.current.open || !current.current.browser) return;
      const active = (await navigate({action:'get-active-tab'})).activeTab;
      if (tab.id !== active?.id || tab.uri !== active.uri || !quoting.current || !live.current) return;
      const marks = selection?.selections?.length ? buildMarkedElementsBlock({ snapshot:selection, stale:false }) : '';
      callbacks.current.onQuote(marks || '> ' + (tab.title || 'Bot Browser').replace(/[\r\n]+/g,' ') + ' · ' + tab.uri);
    } catch { fail(unavailable); }
  };
  const changeZoom = (by: number) => update({zoom: by ? Math.max(65,Math.min(160,current.current.zoom + by)) : 100});
  const Surface = runtime?.BotBrowserSurface;
  const scope = { workbench: ownerRef.current };
  const closeLabel = zh?'收起浏览器':'Collapse browser';
  return <>
    {state.open && <Splitter onWidth={setWidth}/>}
    <aside id="botworks-browser" hidden={!state.open} aria-label="Bot Browser"
      className="bw-pane shrink-0 flex-col min-h-0 min-w-0 bg-main text-content-primary"
      style={{width:width || '53%', display:state.open?'flex':'none'}}>
      <header className="bw-heading draggable">
        <button type="button" className="non-draggable" title={closeLabel} aria-label={closeLabel} onClick={toggle}>
          <ChevronDoubleRightIcon className="w-4 h-4" />
        </button>
        {Stage && <button type="button" className="non-draggable" aria-pressed={!state.browser}
          onClick={()=>{setError('');update({browser:false});}}>Live Stage</button>}
        <button type="button" className="non-draggable" aria-pressed={state.browser}
          onClick={()=>{setStarted(true);update({browser:true});}}>Bot Browser</button>
        {state.browser && name && (
          <span className="ml-2 min-w-0 truncate text-xs font-medium" title={name}>
            {name}
          </span>
        )}
      </header>
      {error && <div className="text-xs px-3 py-2 bg-panel break-words" role="alert">{error}</div>}
      <div className="relative flex-1 min-h-0 overflow-hidden">
        {state.open && !state.browser && Stage && <Stage session={session} botName={name} isStreaming={isStreaming} pendingPermission={pendingPermission}
              onOpenUri={openUri} onOpenFile={path=>{const uri=buildLocalPreviewUri(path);if(uri)openUri(uri);}}
              zoom={state.zoom/100}/>}
        {started && Surface && <div style={{display:shown?'block':'none',zoom:state.zoom/100}} className="h-full">
          <Surface {...scope} ref={browser} visible={shown} onError={fail}
            onOpenConversation={async () => { throw new Error(zh?'请从线上对话联系其他 Bot。':'Use online chat to contact another Bot.'); }}
            onReady={snapshot}
            onBrowserEvent={event=>{if (['navigation-committed','tab-activated','tab-closed','title-updated'].includes(String(event.event))) snapshot();}} />
        </div>}
      </div>
      <footer className="bw-heading">
        <button type="button" disabled={state.zoom<=65} onClick={()=>changeZoom(-5)} aria-label={zh?'缩小':'Zoom out'}><MinusIcon className="w-3 h-3"/></button>
        <button type="button" onClick={()=>changeZoom(0)} aria-label={zh?'还原比例':'Actual size'}>{state.zoom}%</button>
        <button type="button" disabled={state.zoom>=160} onClick={()=>changeZoom(5)} aria-label={zh?'放大':'Zoom in'}><PlusIcon className="w-3 h-3"/></button>
        <span className="min-w-0 flex-1 truncate px-1 text-center text-[11px] tabular-nums">
          {shown && browserActivity}
        </span>
        {shown && <button type="button" disabled={!!pendingPermission} onClick={()=>void quote()}><ChatBubbleLeftIcon className="w-3.5 h-3.5"/>{zh?'引用到对话':'Quote page'}</button>}
      </footer>
    </aside>
  </>;
});
