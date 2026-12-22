import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { AgentNotification, AgentNotificationTarget } from '@/types/notification';
import { t } from '../i18n';
import { getMobileElectron, hasAppBridge } from './appBridge';
import { resolveTwinMetabotId } from './activity';
import { useChat } from './hooks/useChat';
import { useMetabots } from './hooks/useMetabots';
import { useResync } from './hooks/useResync';
import { useNotificationReadThrough, useNotificationUnreadCount } from './hooks/useNotifications';
import { useTerminalBridgeState } from './hooks/useTerminalBridgeState';
import { ensureMeOverview, getMeStore, isMeSubscribed } from './me/mePointsStore';
import { BottomSheet } from './components/BottomSheet';
import { BridgeUnavailable } from './components/BridgeUnavailable';
import { ConnectionBanner } from './components/ConnectionBanner';
import { ChevronDownIcon, CloudIcon, ComputerDesktopIcon } from '@heroicons/react/24/outline';
import {
  DesktopOfflineScreen,
  TenantUnavailableScreen,
  TooManyDevicesScreen,
  VersionMismatchScreen,
} from './components/GatewayTerminalScreens';
import { NodeSwitcherSheet } from './components/NodeSwitcherSheet';
import { useActiveNode } from './hooks/useActiveNode';
import { buildMobileAppPath } from './nodeContext';
import { TabBar } from './components/TabBar';
import type { MobileTab } from './components/TabBar';
import { handleMobileRootBack } from './nativeBack';
import { useNativeBackHandler } from './hooks/useNativeBackHandler';
import { useKeyboardInset } from './hooks/useKeyboardInset';
import { isRechargeAllowed } from '../native/rechargePolicy';
import { getNativeAdapter } from '../native/nativeAdapter';
import { getPushNotificationCoordinator } from '../native/pushNotifications';
import { getMobileLocationCoordinator } from './services/mobileLocation';
import type { MobileNftMintRequest } from './me/nftMint';
import type { MobileBrowserRequest } from './browser/MobileBrowserScreen';
import {
  notificationCenterPath,
  openNotificationResilient,
  parseMobileAppRoute,
  resolveNotificationDeepLink,
  sanitizeMobileReturnPath,
} from './notifications/notificationRoutes';
import type { MobileAppRoute } from './notifications/notificationRoutes';

const ChatScreen = lazy(() => import('./screens/ChatScreen'));
const TasksScreen = lazy(() => import('./screens/TasksScreen'));
const MeScreen = lazy(() => import('./screens/MeScreen'));
const MePurchaseScreen = lazy(() => import('./screens/MePurchaseScreen'));
const RechargeScreen = lazy(() => import('./screens/RechargeScreen'));
const MobileBrowserScreen = lazy(() => import('./browser/MobileBrowserScreen'));
const NotificationsScreen = lazy(() => import('./screens/NotificationsScreen'));

const ACTIVE_TAB_STORAGE_KEY = 'idbots.mobile.activeTab.v1';
const MOBILE_TABS: readonly MobileTab[] = ['chat', 'browser', 'tasks', 'me'];

type PurchaseSection = 'subscribe' | 'topup';

function readActiveTab(): MobileTab {
  try {
    const saved = window.localStorage.getItem(ACTIVE_TAB_STORAGE_KEY);
    return MOBILE_TABS.includes(saved as MobileTab) ? saved as MobileTab : 'chat';
  } catch {
    return 'chat';
  }
}

function TabFallback(): JSX.Element {
  return (
    <div className="flex flex-1 items-center justify-center py-16 text-sm text-[var(--text-secondary)]">
      {t('mobile.common.loading')}
    </div>
  );
}

export default function MobileApp(): JSX.Element {
  const initialRouteRef = useRef<MobileAppRoute>(parseMobileAppRoute(window.location.pathname, window.location.search));
  const [tab, setTab] = useState<MobileTab>(readActiveTab);
  const [purchase, setPurchase] = useState<{
    section: PurchaseSection;
    planId?: string;
    packageId?: string;
    orderId?: string;
  } | null>(null);
  const [billingRevision, setBillingRevision] = useState(0);
  const [usageSignal, setUsageSignal] = useState(0);
  const [chatVisited, setChatVisited] = useState(() => tab === 'chat');
  const [browserVisited, setBrowserVisited] = useState(() => tab === 'browser');
  const [browserRequest, setBrowserRequest] = useState<MobileBrowserRequest | null>(null);
  const [taskAttentionCount, setTaskAttentionCount] = useState(0);
  const [notificationCenterOpen, setNotificationCenterOpen] = useState(initialRouteRef.current.kind === 'notifications');
  const [automationRequest, setAutomationRequest] = useState<{
    metabotId: number;
    section: 'surf' | 'daily_report';
    runId?: string;
    nonce: number;
  } | null>(null);
  const [taskDeepLink, setTaskDeepLink] = useState<string | undefined>(
    initialRouteRef.current.kind === 'task' ? initialRouteRef.current.taskId : undefined,
  );
  const [scheduledDeepLink, setScheduledDeepLink] = useState<{ taskId: string; runId: string } | undefined>(
    initialRouteRef.current.kind === 'scheduled_run'
      ? { taskId: initialRouteRef.current.taskId, runId: initialRouteRef.current.runId }
      : undefined,
  );

  const [nodeSwitcherOpen, setNodeSwitcherOpen] = useState(false);
  const keyboardInset = useKeyboardInset();
  const iosKeyboardOpen = typeof document !== 'undefined'
    && document.documentElement.classList.contains('mobile-os-ios')
    && keyboardInset > 80;

  useEffect(() => {
    document.documentElement.classList.toggle('mobile-keyboard-open', iosKeyboardOpen);
    return () => document.documentElement.classList.remove('mobile-keyboard-open');
  }, [iosKeyboardOpen]);

  const clearAutomationRequest = useCallback(() => {
    setAutomationRequest(null);
    if (parseMobileAppRoute(window.location.pathname, window.location.search).kind === 'bot_automation') {
      window.history.replaceState({}, '', buildMobileAppPath('/app/'));
    }
  }, []);
  const selectTab = useCallback((next: MobileTab) => {
    if (next === 'browser') setBrowserVisited(true);
    setAutomationRequest(null);
    setTaskDeepLink(undefined);
    setScheduledDeepLink(undefined);
    setNotificationCenterOpen(false);
    window.history.replaceState({}, '', buildMobileAppPath('/app/'));
    setTab(next);
  }, []);
  const openBrowser = useCallback((uri: string) => {
    setBrowserRequest((current) => ({ uri, nonce: (current?.nonce ?? 0) + 1, newTab: true }));
    setBrowserVisited(true);
    setPurchase(null);
    setAutomationRequest(null);
    setNotificationCenterOpen(false);
    if (window.location.pathname !== '/app/') {
      window.history.replaceState({}, '', buildMobileAppPath('/app/'));
    }
    setTab('browser');
  }, []);
  const [iosHintOpen, setIosHintOpen] = useState(false);
  const purchaseAllowed = isRechargeAllowed(window.idbotsMobile);
  const openPurchase = useCallback((section: PurchaseSection, subjectId?: string, orderId?: string) => {
    if (!purchaseAllowed) return;
    setPurchase({
      section,
      ...(section === 'subscribe' ? { planId: subjectId } : { packageId: subjectId }),
      ...(orderId ? { orderId } : {}),
    });
  }, [purchaseAllowed]);
  const openSubscribeGate = useCallback(() => {
    if (!purchaseAllowed) {
      setIosHintOpen(true);
      return;
    }
    setPurchase({ section: 'subscribe' });
  }, [purchaseAllowed]);
  const openRecharge = useCallback(() => {
    if (!purchaseAllowed) return;
    const subscribed = isMeSubscribed(getMeStore().subscription);
    setPurchase({ section: subscribed ? 'topup' : 'subscribe' });
  }, [purchaseAllowed]);
  const openUsage = useCallback(() => {
    setPurchase(null);
    setAutomationRequest(null);
    if (window.location.pathname !== '/app/') {
      window.history.replaceState({}, '', buildMobileAppPath('/app/'));
    }
    setTab('me');
    setUsageSignal((value) => value + 1);
  }, []);

  useEffect(() => {
    if (tab === 'chat') setChatVisited(true);
    if (tab === 'browser') setBrowserVisited(true);
    try {
      window.localStorage.setItem(ACTIVE_TAB_STORAGE_KEY, tab);
    } catch {
      return;
    }
  }, [tab]);

  const { bots, error: botsError, reload: reloadBots } = useMetabots();
  const chat = useChat(bots);
  const twinMetabotId = resolveTwinMetabotId(bots);
  const twinName = bots.find((bot) => bot.id === twinMetabotId)?.name ?? 'Twin Bot';
  const openMintNft = useCallback((request: MobileNftMintRequest, prompt: string) => {
    chat.setMetabotId(request.botId);
    chat.newChat();
    chat.setDraft(prompt);
    setPurchase(null);
    setAutomationRequest(null);
    if (window.location.pathname !== '/app/') {
      window.history.replaceState({}, '', buildMobileAppPath('/app/'));
    }
    setTab('chat');
  }, [chat.setMetabotId, chat.newChat, chat.setDraft]);
  const openWorkSession = useCallback(async (sessionId: string): Promise<boolean> => {
    const opened = await chat.openVerifiedSession(sessionId);
    if (opened) {
      setAutomationRequest(null);
      if (parseMobileAppRoute(window.location.pathname, window.location.search).kind === 'bot_automation') {
        window.history.replaceState({}, '', buildMobileAppPath('/app/'));
      }
      setTab('chat');
      return true;
    }
    return false;
  }, [chat.openVerifiedSession]);
  const openTaskDraft = useCallback((draft: string) => {
    if (twinMetabotId !== null) chat.setMetabotId(twinMetabotId);
    chat.newChat();
    chat.setDraft(draft);
    setPurchase(null);
    setAutomationRequest(null);
    if (window.location.pathname !== '/app/') {
      window.history.replaceState({}, '', buildMobileAppPath('/app/'));
    }
    setTab('chat');
  }, [chat.setDraft, chat.setMetabotId, chat.newChat, twinMetabotId]);

  const { terminal, versionMismatch } = useTerminalBridgeState();
  const resyncCounter = useResync(
    {
      getOpenSessionId: chat.getOpenSessionId,
      getStreamingMessage: chat.getStreamingMessage,
      beginResync: chat.beginResync,
    },
    chat.applyResync,
  );
  const activeNode = useActiveNode(resyncCounter);
  useEffect(() => {
    if (resyncCounter > 0) void reloadBots();
  }, [resyncCounter, reloadBots]);
  useEffect(() => {
    const coordinator = getPushNotificationCoordinator();
    void coordinator.load();
    return getNativeAdapter().onAppStateChange((active) => {
      if (active) void coordinator.load();
    });
  }, []);

  useEffect(() => {
    if (activeNode.isDesktop) return undefined;
    return getMobileLocationCoordinator().start();
  }, [activeNode.isDesktop]);

  useEffect(() => {
    if (activeNode.isDesktop || resyncCounter === 0) return;
    void getMobileLocationCoordinator().syncIfNeeded({ force: false });
  }, [resyncCounter, activeNode.isDesktop]);

  useEffect(() => {
    if (activeNode.isDesktop) return;
    ensureMeOverview();
  }, [resyncCounter, billingRevision, activeNode.isDesktop]);

  const notificationUnreadCount = useNotificationUnreadCount(resyncCounter);
  useNotificationReadThrough(
    chat.sessionId,
    tab === 'chat' && !notificationCenterOpen && (typeof document === 'undefined' || document.visibilityState === 'visible'),
    resyncCounter,
  );

  const openBotAutomation = useCallback((target: Extract<AgentNotificationTarget, { kind: 'bot_automation' }>): boolean => {
    setAutomationRequest((current) => ({
      metabotId: target.metabotId,
      section: target.section,
      ...(target.runId ? { runId: target.runId } : {}),
      nonce: (current?.nonce ?? 0) + 1,
    }));
    setTab('me');
    return true;
  }, []);

  const openNotificationTarget = useCallback(async (target: AgentNotificationTarget): Promise<boolean> => {
    if (target.kind === 'bot_automation') return openBotAutomation(target);
    if (target.kind === 'session') return openWorkSession(target.sessionId);
    if (target.kind === 'task') {
      setTaskDeepLink(target.taskId);
      setTab('tasks');
      return true;
    }
    setScheduledDeepLink({ taskId: target.taskId, runId: target.runId });
    setTab('tasks');
    return true;
  }, [openBotAutomation, openWorkSession]);

  const openNotification = useCallback(async (item: AgentNotification): Promise<boolean> => (
    openNotificationResilient(item, {
      markRead: async (eventIds) => {
        if (!hasAppBridge()) return;
        await getMobileElectron().notification.markRead(eventIds);
      },
      openTarget: openNotificationTarget,
      setNotificationCenterOpen,
      pushTargetPath: (path) => {
        window.history.pushState({ mobileDeepLink: true }, '', buildMobileAppPath(path));
      },
      restoreCenterPath: (path) => {
        window.history.replaceState({ notificationCenter: true }, '', buildMobileAppPath(path));
      },
    })
  ), [openNotificationTarget]);

  const handleRoute = useCallback(async (route: MobileAppRoute): Promise<void> => {
    if (route.kind === 'root') {
      setNotificationCenterOpen(false);
      setAutomationRequest(null);
      return;
    }
    if (route.kind === 'notifications') {
      setAutomationRequest(null);
      setNotificationCenterOpen(true);
      return;
    }
    if (route.kind === 'notification') {
      await resolveNotificationDeepLink(route.eventId, {
        getNotification: async (eventId) => (
          hasAppBridge() ? getMobileElectron().notification.get(eventId) : null
        ),
        openNotification,
        openNotificationCenter: () => setNotificationCenterOpen(true),
      });
      return;
    }
    setNotificationCenterOpen(false);
    if (route.kind === 'bot_automation') {
      openBotAutomation(route);
      return;
    }
    setAutomationRequest(null);
    if (route.kind === 'session') {
      setTab('chat');
      try {
        await openWorkSession(route.sessionId);
      } catch {
        // Gateway disconnect during a session deep-link; the Chat tab stays open and the reconnect resync restores state.
      }
      return;
    }
    if (route.kind === 'task') {
      setTaskDeepLink(route.taskId);
      setTab('tasks');
      return;
    }
    setScheduledDeepLink({ taskId: route.taskId, runId: route.runId });
    setTab('tasks');
  }, [openBotAutomation, openNotification, openWorkSession]);

  const pendingNativeEventRef = useRef<string | null>(null);
  useEffect(() => getNativeAdapter().onPushNotificationOpen((eventId) => {
    pendingNativeEventRef.current = eventId;
    window.history.pushState({ notificationDeepLink: true }, '', buildMobileAppPath(notificationCenterPath(eventId)));
    if (chat.isReady) {
      pendingNativeEventRef.current = null;
      void handleRoute({ kind: 'notification', eventId });
    }
  }), [chat.isReady, handleRoute]);

  useEffect(() => {
    const eventId = pendingNativeEventRef.current;
    if (!chat.isReady || !eventId) return;
    pendingNativeEventRef.current = null;
    void handleRoute({ kind: 'notification', eventId });
  }, [chat.isReady, handleRoute]);

  const handledInitialRouteRef = useRef(false);
  useEffect(() => {
    if (handledInitialRouteRef.current || !chat.isReady) return;
    handledInitialRouteRef.current = true;
    void handleRoute(initialRouteRef.current);
  }, [handleRoute, chat.isReady]);

  useEffect(() => {
    const onPopState = () => void handleRoute(parseMobileAppRoute(window.location.pathname, window.location.search));
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [handleRoute]);

  const openNotificationCenter = useCallback(() => {
    if (!notificationCenterOpen) window.history.pushState({ notificationCenter: true }, '', buildMobileAppPath(notificationCenterPath()));
    setNotificationCenterOpen(true);
  }, [notificationCenterOpen]);
  const closeNotificationCenter = useCallback(() => {
    setNotificationCenterOpen(false);
    if (window.history.state?.notificationCenter) window.history.back();
    else window.history.replaceState({}, '', buildMobileAppPath('/app/'));
  }, []);

  useNativeBackHandler(() => {
    if (notificationCenterOpen) {
      closeNotificationCenter();
      return true;
    }
    return handleMobileRootBack(
      { rechargeOpen: purchase !== null, tab },
      { closeRecharge: () => setPurchase(null), showChat: () => setTab('chat') },
    );
  });

  useEffect(() => {
    if (terminal === 'unauthorized') {
      const returnTo = sanitizeMobileReturnPath(`${window.location.pathname}${window.location.search}`);
      window.location.assign(`/login?returnTo=${encodeURIComponent(returnTo)}`);
    }
  }, [terminal]);

  if (!hasAppBridge()) {
    return <BridgeUnavailable />;
  }

  if (terminal === 'unauthorized') {
    return <div className="hidden" data-testid="gateway-unauthorized" />;
  }
  if (terminal === 'tenant-unavailable') {
    return (
      <>
        <TenantUnavailableScreen
          onSwitchNode={() => {
            void activeNode.refreshNodes();
            setNodeSwitcherOpen(true);
          }}
        />
        {nodeSwitcherOpen ? (
          <NodeSwitcherSheet
            nodes={activeNode.nodes}
            activeNodeId={activeNode.activeNodeId}
            hasCloudNode={activeNode.hasCloudNode}
            loading={activeNode.loadingNodes}
            onRefresh={activeNode.refreshNodes}
            onClose={() => setNodeSwitcherOpen(false)}
          />
        ) : null}
      </>
    );
  }
  if (terminal === 'desktop-offline') {
    return (
      <>
        <DesktopOfflineScreen
          nodeId={activeNode.activeNodeId}
          nodeName={activeNode.currentNode?.name ?? null}
          onSwitchNode={() => {
            void activeNode.refreshNodes();
            setNodeSwitcherOpen(true);
          }}
        />
        {nodeSwitcherOpen ? (
          <NodeSwitcherSheet
            nodes={activeNode.nodes}
            activeNodeId={activeNode.activeNodeId}
            hasCloudNode={activeNode.hasCloudNode}
            loading={activeNode.loadingNodes}
            onRefresh={activeNode.refreshNodes}
            onClose={() => setNodeSwitcherOpen(false)}
          />
        ) : null}
      </>
    );
  }
  if (terminal === 'too-many-devices') {
    return <TooManyDevicesScreen />;
  }
  if (terminal === 'version-mismatch') {
    return <VersionMismatchScreen mismatch={versionMismatch} />;
  }

  const showNodeBar = activeNode.isDesktop || activeNode.nodes.length > 1;
  const activeNodeLabel = activeNode.isDesktop
    ? (activeNode.currentNode?.name || t('mobile.nodes.desktopLabel'))
    : t('mobile.nodes.cloudLabel');

  return (
    <div
      className="twin-page h-[100dvh]"
      style={{ paddingTop: 'env(safe-area-inset-top)' }}
    >
      <ConnectionBanner />
      {showNodeBar ? (
        <div
          className="flex items-center justify-between border-b border-[var(--border-color)] bg-[var(--bg-secondary)] px-3 py-1.5 text-xs"
          data-testid="active-node-bar"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {activeNode.isDesktop ? (
              <ComputerDesktopIcon className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" aria-hidden />
            ) : (
              <CloudIcon className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" aria-hidden />
            )}
            <span className="truncate font-medium text-[var(--text-primary)]">{activeNodeLabel}</span>
            {activeNode.isDesktop ? (
              <span className="shrink-0 rounded bg-[var(--bg-tertiary,rgba(128,128,135,0.14))] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                {t('mobile.nodes.desktopLabel')}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            data-testid="active-node-switch-btn"
            onClick={() => {
              void activeNode.refreshNodes();
              setNodeSwitcherOpen(true);
            }}
            className="inline-flex shrink-0 items-center gap-0.5 font-medium text-[var(--text-secondary)] active:text-[var(--text-primary)]"
          >
            <span>{t('mobile.nodes.switchAction')}</span>
            <ChevronDownIcon className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col">
        {notificationCenterOpen ? (
          <Suspense fallback={<TabFallback />}>
            <NotificationsScreen
              resyncCounter={resyncCounter}
              onBack={closeNotificationCenter}
              onOpenNotification={openNotification}
            />
          </Suspense>
        ) : null}
        <div
          className="min-h-0 flex-1 flex-col"
          style={{ display: notificationCenterOpen ? 'none' : 'flex' }}
        >
          {chatVisited ? (
            <div className="min-h-0 flex-1 flex-col" style={{ display: tab === 'chat' ? 'flex' : 'none' }}>
              <Suspense fallback={<TabFallback />}>
                <ChatScreen
                  chat={chat}
                  bots={bots}
                  botsError={botsError}
                  onReloadBots={() => void reloadBots()}
                  onOpenRecharge={openRecharge}
                  onOpenSubscribe={openSubscribeGate}
                  onOpenUri={openBrowser}
                  rechargeAllowed={purchaseAllowed}
                  notificationUnreadCount={notificationUnreadCount}
                  onOpenNotifications={tab === 'chat' && !notificationCenterOpen ? openNotificationCenter : undefined}
                />
              </Suspense>
            </div>
          ) : null}
          {tab === 'tasks' ? (
            <Suspense fallback={<TabFallback />}>
              <TasksScreen
                resyncCounter={resyncCounter}
                twinMetabotId={twinMetabotId}
                twinName={twinName}
                onOpenSession={openWorkSession}
                onOpenDraft={openTaskDraft}
                onOpenUri={openBrowser}
                onOpenSubscribe={openSubscribeGate}
                onAttentionCount={setTaskAttentionCount}
                notificationUnreadCount={notificationUnreadCount}
                onOpenNotifications={!notificationCenterOpen ? openNotificationCenter : undefined}
                requestedTaskId={taskDeepLink}
                requestedScheduledRun={scheduledDeepLink}
                active={!notificationCenterOpen}
              />
            </Suspense>
          ) : null}
          {tab === 'me' ? (
            <Suspense fallback={<TabFallback />}>
              <MeScreen
                resyncCounter={resyncCounter + billingRevision}
                canPurchase={purchaseAllowed && !activeNode.isDesktop}
                onOpenPurchase={openPurchase}
                onMintNft={openMintNft}
                onOpenUri={openBrowser}
                usageSignal={usageSignal}
                notificationUnreadCount={notificationUnreadCount}
                onOpenNotification={openNotification}
                onOpenWorkSession={openWorkSession}
                automationRequest={automationRequest}
                onClearAutomationRequest={clearAutomationRequest}
                isDesktopNode={activeNode.isDesktop}
                canRevealMnemonic={activeNode.canRevealMnemonic}
                activeNodeName={activeNode.currentNode?.name ?? null}
                nodes={activeNode.nodes}
                onOpenNodeSwitcher={() => {
                  void activeNode.refreshNodes();
                  setNodeSwitcherOpen(true);
                }}
              />
            </Suspense>
          ) : null}
          {browserVisited ? (
            <div className="min-h-0 flex-1" style={{ display: tab === 'browser' ? 'flex' : 'none', flexDirection: 'column' }}>
              <Suspense fallback={<TabFallback />}>
                <MobileBrowserScreen visible={tab === 'browser' && !notificationCenterOpen} request={browserRequest} />
              </Suspense>
            </div>
          ) : null}
        </div>
      </div>
      {iosKeyboardOpen ? null : (
        <TabBar active={tab} onSelect={selectTab} taskAttentionCount={taskAttentionCount} />
      )}
      {purchaseAllowed && purchase ? (
        <div className="fixed inset-0 z-50">
          <Suspense fallback={<TabFallback />}>
            {purchase.section === 'subscribe' ? (
              <MePurchaseScreen
                section="subscribe"
                initialPlanId={purchase.planId}
                initialOrderId={purchase.orderId}
                canPurchase={purchaseAllowed}
                onClose={() => setPurchase(null)}
                onSwitchSection={(section) => setPurchase({ section })}
                onOpenUsage={openUsage}
                onSubmitted={() => setBillingRevision((value) => value + 1)}
              />
            ) : (
              <RechargeScreen
                initialPackageId={purchase.packageId}
                initialOrderId={purchase.orderId}
                canPurchase={purchaseAllowed}
                onClose={() => setPurchase(null)}
                onOpenSubscribe={(planId) => setPurchase({ section: 'subscribe', planId })}
                onOpenUsage={openUsage}
                onSubmitted={() => setBillingRevision((value) => value + 1)}
              />
            )}
          </Suspense>
        </div>
      ) : null}
      {iosHintOpen ? (
        <BottomSheet title={t('mobile.me.points.iosTitle')} onClose={() => setIosHintOpen(false)}>
          <p className="mb-4 text-sm text-[var(--text-secondary)]" data-testid="app-ios-guidance-body">
            {t('mobile.me.points.iosBody')}
          </p>
          <button
            type="button"
            className="twin-button twin-button-primary twin-button-full"
            onClick={() => setIosHintOpen(false)}
          >
            {t('mobile.me.points.iosAck')}
          </button>
        </BottomSheet>
      ) : null}
      {nodeSwitcherOpen ? (
        <NodeSwitcherSheet
          nodes={activeNode.nodes}
          activeNodeId={activeNode.activeNodeId}
          hasCloudNode={activeNode.hasCloudNode}
          loading={activeNode.loadingNodes}
          onRefresh={activeNode.refreshNodes}
          onClose={() => setNodeSwitcherOpen(false)}
        />
      ) : null}
    </div>
  );
}
