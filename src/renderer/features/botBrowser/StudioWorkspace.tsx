import React, { useEffect, useRef, useState } from 'react';
import { XMarkIcon } from '@heroicons/react/24/outline';
import type { BotInternetPane } from './types';
import type { CatalogId, CatalogTab } from './studioCatalog';
import { i18nService } from '../../services/i18n';
import { sessionTabBinding } from '../../services/sessionTabBinding';
import { canShowStage, readStageMessage, studioStageHost } from './studioStageHost';

interface StudioWorkspaceProps {
  state: ReturnType<typeof studioStageHost.getSnapshot>;
  visible: boolean;
  sessionId: string | null;
  onError: (message: string) => void;
  children: React.ReactNode;
}

interface WorkspaceHeaderProps {
  state: StudioWorkspaceProps['state'];
  pane: BotInternetPane;
  tabs: CatalogTab[];
  onSelect: (pane: BotInternetPane) => void;
  onClose: (id: CatalogId) => void;
  children?: React.ReactNode;
}

function WorkspaceTab({ label, openLabel, selected, controls, onSelect, onClose, closeLabel }: {
  label: string;
  openLabel?: string;
  selected: boolean;
  controls?: string;
  onSelect: () => void;
  onClose?: () => void;
  closeLabel?: string;
}) {
  const close = closeLabel ?? i18nService.t('close') + ' ' + label;
  return (
    <div className="studio-workspace-tab non-draggable" data-selected={selected}>
      <button type="button" aria-pressed={selected} aria-controls={controls} onClick={onSelect}
        aria-label={openLabel} title={openLabel}>
        {label}
      </button>
      {onClose && (
        <button type="button" className="studio-close-tab" aria-label={close} title={close} onClick={onClose}>
          <XMarkIcon className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

export function StudioWorkspaceHeader({ state, pane, tabs, onSelect, onClose, children }: WorkspaceHeaderProps) {
  const bar = useRef<HTMLDivElement>(null);
  const live = canShowStage(state);
  const browser = state.browserOpen || !live;
  const active = pane === 'browser' ? state.mode : pane;
  const open = (mode: 'stage' | 'browser') => {
    if (mode === 'stage') studioStageHost.showStage();
    else studioStageHost.showBrowser();
    if (pane !== 'browser') onSelect('browser');
  };
  useEffect(() => {
    const current = bar.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active, browser, tabs]);
  return (
    <header className="studio-workspace-heading draggable">
      <div ref={bar} className="studio-workspace-switch">
        {live && (
          <WorkspaceTab label="Live Stage" selected={active === 'stage'}
            controls="studio-live-stage" onSelect={() => open('stage')} />
        )}
        <WorkspaceTab label={i18nService.t('botBrowser')} selected={active === 'browser'}
          openLabel={browser ? undefined : i18nService.t('internetCoworkPaneOpenBrowser')}
          controls="studio-bot-browser" onSelect={() => open('browser')}
          onClose={live && browser ? studioStageHost.closeBrowser : undefined}
          closeLabel={i18nService.t('collapse') + ' ' + i18nService.t('botBrowser')} />
        {tabs.map(({ id }) => (
          <WorkspaceTab key={id} label={i18nService.t(id === 'metaapps' ? 'metaApps' : 'metabots')}
            selected={active === id}
            onSelect={() => onSelect(id)} onClose={() => onClose(id)} />
        ))}
      </div>
      {children}
    </header>
  );
}

function StageFrame({ frame, visible, sessionId, onError }: {
  frame: StudioWorkspaceProps['state']['frames'][number];
  visible: boolean;
  sessionId: string | null;
  onError: (message: string) => void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  // CSS visibility changes do not fire document.visibilitychange in a child.
  // Only send a boolean to the local opaque-origin document.
  const sendVisibility = React.useCallback(() => {
    ref.current?.contentWindow?.postMessage({
      source: 'idbots-studio', type: 'stage-visibility', visible,
    }, '*');
  }, [visible]);
  useEffect(() => { if (frame.ready) sendVisibility(); }, [sendVisibility, frame.ready]);
  useEffect(() => {
    if (!visible || !sessionId || !frame.ready) return;
    const receive = (event: MessageEvent) => {
      if (!ref.current || event.source !== ref.current.contentWindow) return;
      const current = studioStageHost.getSnapshot();
      if (current.mode !== 'stage' || current.selectedId !== frame.id || current.sessionId !== sessionId) return;
      const message = readStageMessage(event.data, frame.uri);
      const failed = () => onError(i18nService.t('studioStageActionFailed'));
      if (message?.type === 'open-report') {
        void sessionTabBinding.controlSessionTab({
          sessionId, action: 'open-tab', role: 'showcase', uri: message.uri, activate: true,
        }).catch(failed);
      } else if (message?.type === 'stage-interaction') {
        // Main matches the pending request and consumes its single-use token.
        void window.electron.cowork.submitStageInteractionAnswer(message.entry)
          .then(response => { if (!response.success) failed(); }).catch(failed);
      }
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [visible, sessionId, frame, onError]);
  return (
    <iframe
      ref={ref}
      title="Live Stage"
      src={frame.url}
      sandbox="allow-scripts"
      allow="autoplay"
      referrerPolicy="no-referrer"
      className="h-full w-full border-0"
      style={{ display: visible ? 'block' : 'none' }}
      onLoad={() => {
        const restore = studioStageHost.ready(frame.id);
        if (frame.ready) sendVisibility();
        if (restore && restore === sessionId) {
          void window.electron.studioLiveStage?.showSession?.(restore).catch(() => {});
        }
      }}
      onError={() => studioStageHost.failed(frame.id)}
    />
  );
}

/** Two permanent siblings. A view change never navigates or unmounts either one. */
export function StudioWorkspace({ state, visible, sessionId, children, onError }: StudioWorkspaceProps) {
  const stage = state.mode === 'stage';
  const selected = state.frames.find(frame => frame.id === state.selectedId);
  const [delayed, setDelayed] = useState(false);
  const wasEnabled = useRef(state.enabled);
  useEffect(() => {
    let active = true;
    window.electron.studioLiveStage?.get?.().then(settings => {
      if (active) studioStageHost.setEnabled(settings.enabled);
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!wasEnabled.current && state.enabled && sessionId) void sessionTabBinding.revealSessionTab(sessionId);
    wasEnabled.current = state.enabled;
  }, [state.enabled, sessionId]);
  useEffect(() => {
    if (visible && stage && sessionId && !selected && !state.error) {
      void sessionTabBinding.recoverStudioStage(sessionId);
    }
  }, [visible, stage, sessionId, selected, state.error]);
  useEffect(() => {
    setDelayed(false);
    if (selected?.ready || !visible || !stage) return;
    const timer = window.setTimeout(() => setDelayed(true), 8_000);
    return () => window.clearTimeout(timer);
  }, [selected?.id, selected?.ready, stage, visible]);

  const retry = () => {
    if (selected) studioStageHost.failed(selected.id);
    setDelayed(false);
    if (sessionId) void sessionTabBinding.revealSessionTab(sessionId);
    else void sessionTabBinding.prepareDraftIdentity(null);
  };

  return (
    <div className="studio-workspace flex flex-col flex-1 min-w-0 min-h-0">
      <div id="studio-live-stage" hidden={!stage} className="relative flex-1 min-h-0">
        {state.frames.map(frame => (
          <StageFrame key={frame.id} frame={frame} sessionId={sessionId} onError={onError}
            visible={visible && stage && frame.id === state.selectedId} />
        ))}
        {(!selected?.ready || state.error) && (
          <div role="status" className="studio-stage-placeholder absolute inset-0 flex items-center justify-center gap-3 text-sm">
            {delayed || state.error ? <>
              {i18nService.t('studioStageUnavailable')}
              <button type="button" className="non-draggable underline" onClick={retry}>{i18nService.t('retry')}</button>
            </> : i18nService.t('loading')}
          </div>
        )}
      </div>
      <div id="studio-bot-browser" hidden={stage} className="flex-1 min-h-0">
        {children}
      </div>
    </div>
  );
}
