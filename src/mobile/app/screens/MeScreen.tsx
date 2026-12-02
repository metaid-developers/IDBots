import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRightIcon, ComputerDesktopIcon } from '@heroicons/react/24/outline';
import { t } from '../../i18n';
import type { NodeSummary } from '../../login/loginApi';
import { buildMobileAppPath } from '../nodeContext';
import { getMobileElectron } from '../appBridge';
import { getNativeAdapter } from '../../native/nativeAdapter';
import { useIdentity } from '../hooks/useIdentity';
import { useSettings } from '../hooks/useSettings';
import { useMemorySettings } from '../hooks/useMemorySettings';
import { useSkills } from '../hooks/useSkills';
import { useMetabots } from '../hooks/useMetabots';
import { BotAvatar } from '../components/BotAvatar';
import { BottomSheet } from '../components/BottomSheet';
import { MeBalanceChip } from '../components/MeBalanceChip';
import { MeCompactCreditsRow } from '../components/MeCompactCreditsRow';
import {
  ensureMeOverview,
  isMeSubscribed,
  meActivePlanId,
  meCurrentPlan,
  meFromMilli,
  meSpendableMilli,
  refreshMeBalance,
  refreshMeCatalog,
  refreshMeInviteStatus,
  refreshMeSubscription,
  useMeStore,
} from '../me/mePointsStore';
import {
  ME_ENTRY_GROUPS,
  meEntriesForGroup,
  type MeEntrySummaryInput,
  type MeRoute,
} from './me/registry';
import type { MobileNftMintRequest } from '../me/nftMint';
import { countUsableInviteCodes } from './me/inviteCodeHelpers';
import type { AgentNotification } from '@/types/notification';

const ProfilePage = lazy(() => import('./me/ProfilePage').then((m) => ({ default: m.ProfilePage })));
const UsageCreditsPage = lazy(() => import('./me/UsageCreditsPage').then((m) => ({ default: m.UsageCreditsPage })));
const NftGalleryPage = lazy(() => import('./me/NftGalleryPage').then((m) => ({ default: m.NftGalleryPage })));
const BotsPage = lazy(() => import('./me/BotsPage').then((m) => ({ default: m.BotsPage })));
const BotEditPage = lazy(() => import('./me/BotEditPage').then((m) => ({ default: m.BotEditPage })));
const SkillsPage = lazy(() => import('./me/SkillsPage').then((m) => ({ default: m.SkillsPage })));
const MemoryPage = lazy(() => import('./me/MemoryPage').then((m) => ({ default: m.MemoryPage })));
const ModelPage = lazy(() => import('./me/ModelPage').then((m) => ({ default: m.ModelPage })));
const GeneralPage = lazy(() => import('./me/GeneralPage').then((m) => ({ default: m.GeneralPage })));
const AccountPage = lazy(() => import('./me/AccountPage').then((m) => ({ default: m.AccountPage })));
const WeixinBindPage = lazy(() => import('./me/WeixinBindPage').then((m) => ({ default: m.WeixinBindPage })));
const InvitePage = lazy(() => import('./me/InvitePage').then((m) => ({ default: m.InvitePage })));
const AboutPage = lazy(() => import('./me/AboutPage').then((m) => ({ default: m.AboutPage })));
const NotificationsScreen = lazy(() => import('./NotificationsScreen'));

/**
 * Me tab (REQ-E-14), A6 settings IA rework (IA-PLAN v1) + S9 ME points home.
 *
 * The primary page leads with identity and the registry-rendered settings rows.
 * A compact plan/balance row opens `usage`, where the full ME hero, four-bucket
 * ledger, weekly progress, and upgrade/renew actions live. The full plan
 * catalog stays inside the upgrade panel. The old traffic page is gone.
 *
 * Navigation: every entry pushes a secondary page on a local stack riding on
 * history entries, so Android system back / browser back and the top-bar back
 * button pop the same way (§2.4/§2.5).
 */

/** 'botEdit' is the only third-level entry, pushed only on top of 'bots'. */
type MeStackEntry = MeRoute | 'botEdit';

let cachedAppVersion: string | null = null;
let lastMePointsVisibilityRefreshAt = 0;
const ME_POINTS_VISIBILITY_COOLDOWN_MS = 15_000;

function UserCard(props: {
  identity: ReturnType<typeof useIdentity>['identity'];
  onOpen: () => void;
}): JSX.Element {
  const { identity } = props;
  const syncOk = Boolean(identity && identity.sync_state === 'synced' && !identity.sync_error);
  const shortId = identity?.globalmetaid ? `${identity.globalmetaid.slice(0, 10)}…` : '';
  return (
    <button
      type="button"
      data-testid="user-card"
      onClick={props.onOpen}
      className="twin-panel twin-panel-padded flex min-h-[64px] w-full items-center gap-3 text-left"
    >
      <BotAvatar name={identity?.name} avatar={identity?.avatar} fallbackSource={identity?.avatar_fallback} size={48} testId="user-card-avatar" />
      <div className="min-w-0 flex-1">
        <p className="twin-list-title truncate">{identity?.name ?? ''}</p>
        {shortId ? <p className="twin-list-subtitle truncate">{shortId}</p> : null}
      </div>
      {identity && !syncOk ? (
        <span className="flex shrink-0 items-center gap-1 text-xs text-red-600" data-testid="user-card-sync-badge" data-state="error">
          <span aria-hidden className="h-2 w-2 rounded-full bg-red-600" />
          {t('mobile.me.profile.syncError')}
        </span>
      ) : (
        <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-[var(--border-color)]" data-testid="user-card-sync-badge" data-state="ok" />
      )}
      <ChevronRightIcon className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" aria-hidden />
    </button>
  );
}

/**
 * iOS note: the capacitor iOS shell shows the catalog and guidance only —
 * no cashier, no voucher flow (Apple IAP policy, S9 §5). This sheet is the
 * one place that explains where the purchase can be completed.
 */
function IosGuidanceSheet(props: { onClose: () => void }): JSX.Element {
  return (
    <BottomSheet title={t('mobile.me.points.iosTitle')} onClose={props.onClose}>
      <p className="mb-4 text-sm text-[var(--text-secondary)]" data-testid="me-ios-guidance-body">
        {t('mobile.me.points.iosBody')}
      </p>
      <button type="button" className="twin-button twin-button-primary twin-button-full" onClick={props.onClose}>
        {t('mobile.me.points.iosAck')}
      </button>
    </BottomSheet>
  );
}

export default function MeScreen(props: {
  resyncCounter?: number;
  canPurchase: boolean;
  onOpenPurchase: (section: 'subscribe' | 'topup', subjectId?: string, orderId?: string) => void;
  onMintNft: (request: MobileNftMintRequest, prompt: string) => void;
  onOpenUri?: (uri: string) => void;
  /** Bumped by the shell when a submitted order should open Usage & credits. */
  usageSignal?: number;
  notificationUnreadCount?: number;
  onOpenNotification: (item: AgentNotification) => Promise<boolean>;
  onOpenWorkSession?: (sessionId: string) => Promise<boolean>;
  automationRequest?: { metabotId: number; section: 'surf' | 'daily_report'; runId?: string; nonce: number } | null;
  onClearAutomationRequest?: () => void;
  isDesktopNode?: boolean;
  canRevealMnemonic?: boolean;
  activeNodeName?: string | null;
  nodes?: NodeSummary[];
  onOpenNodeSwitcher?: () => void;
}): JSX.Element {
  const isDesktop = props.isDesktopNode === true;
  const identity = useIdentity(props.resyncCounter);
  const [stack, setStack] = useState<MeStackEntry[]>([]);
  const [editingBotId, setEditingBotId] = useState<number | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [iosOpen, setIosOpen] = useState(false);
  const dirtyRef = useRef(false);
  const historyOwnedStackRef = useRef<boolean[]>([]);
  const me = useMeStore();

  // Registry summaries (IA-PLAN §4.1): count/enabled/combo/version.
  const settings = useSettings();
  const memory = useMemorySettings();
  const skills = useSkills();
  const metabots = useMetabots();
  const nativeApp = typeof window === 'undefined' ? null : getNativeAdapter().getAppVersion();
  const [appVersion, setAppVersion] = useState<string | null>(() => cachedAppVersion);
  useEffect(() => {
    if (cachedAppVersion !== null) return;
    void getMobileElectron()
      .appInfo.getVersion()
      .then((version) => {
        cachedAppVersion = version;
        setAppVersion(version);
      })
      .catch(() => setAppVersion(null));
  }, []);

  const refreshPoints = useCallback(() => {
    lastMePointsVisibilityRefreshAt = Date.now();
    void refreshMeBalance({ forceRefresh: true });
    void refreshMeSubscription();
    void refreshMeCatalog();
    void refreshMeInviteStatus();
  }, []);

  useEffect(() => {
    if (isDesktop) return undefined;
    ensureMeOverview();
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastMePointsVisibilityRefreshAt < ME_POINTS_VISIBILITY_COOLDOWN_MS) return;
      lastMePointsVisibilityRefreshAt = now;
      void refreshMeBalance({ forceRefresh: true });
      void refreshMeSubscription();
      void refreshMeInviteStatus();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [props.resyncCounter, isDesktop]);

  const subscribed = isMeSubscribed(me.subscription);
  const activePlanId = meActivePlanId(me.subscription);
  const currentPlan = useMemo(
    () => meCurrentPlan(me.plans, me.subscription),
    [me.plans, me.subscription],
  );
  const meTotal = me.balance ? meFromMilli(meSpendableMilli(me.balance)) : null;

  const top: MeStackEntry | null = stack.length > 0 ? stack[stack.length - 1] : null;

  const pushHistoryEntry = useCallback((): boolean => {
    try {
      window.history.pushState({ idbotsMe: historyOwnedStackRef.current.length + 1 }, '', buildMobileAppPath('/app/'));
      return true;
    } catch {
      // History unavailable: the top-bar back button still pops via fallback.
      return false;
    }
  }, []);

  const pushRoute = useCallback((route: MeStackEntry, botId?: number) => {
    dirtyRef.current = false;
    setConfirmDiscard(false);
    if (route === 'botEdit') {
      if (botId === undefined) return;
      setEditingBotId(botId);
    }
    const owned = pushHistoryEntry();
    historyOwnedStackRef.current.push(owned);
    setStack((current) => [...current, route]);
  }, [pushHistoryEntry]);

  const lastAutomationRequestRef = useRef(0);
  useEffect(() => {
    const request = props.automationRequest;
    if (!request) {
      const topOwned = historyOwnedStackRef.current[historyOwnedStackRef.current.length - 1];
      if (top === 'botEdit' && topOwned === false) {
        historyOwnedStackRef.current.pop();
        dirtyRef.current = false;
        setConfirmDiscard(false);
        setEditingBotId(null);
        setStack((current) => current.slice(0, -1));
      }
      return;
    }
    if (request.nonce === lastAutomationRequestRef.current) return;
    lastAutomationRequestRef.current = request.nonce;
    dirtyRef.current = false;
    setConfirmDiscard(false);
    setEditingBotId(request.metabotId);
    if (top !== 'botEdit') {
      // MobileApp already owns the deep-link URL/history entry for automationRequest.
      // Do not push a duplicate history entry or rewind history on tab switch.
      historyOwnedStackRef.current.push(false);
      setStack((current) => [...current, 'botEdit']);
    }
  }, [props.automationRequest, top]);

  const lastUsageSignal = useRef(0);
  useEffect(() => {
    if (!props.usageSignal || props.usageSignal === lastUsageSignal.current) return;
    lastUsageSignal.current = props.usageSignal;
    if (top !== 'usage') pushRoute('usage');
  }, [props.usageSignal, pushRoute, top]);

  const popRoute = useCallback(() => {
    const owned = historyOwnedStackRef.current.pop() ?? false;
    if (top === 'botEdit') setEditingBotId(null);
    dirtyRef.current = false;
    setConfirmDiscard(false);
    setStack((current) => current.slice(0, -1));
    if (!owned) {
      props.onClearAutomationRequest?.();
    }
  }, [props.onClearAutomationRequest, top]);

  /** Top-bar back / discard-confirm back: route through history when we own
   * an entry, so the browser back stack never desyncs from the stack. */
  const requestBack = useCallback(() => {
    if (dirtyRef.current) {
      setConfirmDiscard(true);
      return;
    }
    const topOwned = historyOwnedStackRef.current[historyOwnedStackRef.current.length - 1] ?? false;
    if (topOwned) window.history.back();
    else popRoute();
  }, [popRoute]);

  // Browser/Android back pops the same stack (§2.4). While a page is dirty,
  // consume the gesture as "ask first" and restore our history entry so the
  // page stays mounted until the confirm sheet is answered.
  useEffect(() => {
    const onPop = () => {
      const topOwned = historyOwnedStackRef.current[historyOwnedStackRef.current.length - 1] ?? false;
      if (!topOwned) return;
      if (dirtyRef.current) {
        pushHistoryEntry();
        setConfirmDiscard(true);
        return;
      }
      historyOwnedStackRef.current.pop();
      if (top === 'botEdit') setEditingBotId(null);
      setStack((current) => current.slice(0, -1));
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [top, pushHistoryEntry]);

  const discardAndBack = useCallback(() => {
    dirtyRef.current = false;
    setConfirmDiscard(false);
    const topOwned = historyOwnedStackRef.current[historyOwnedStackRef.current.length - 1] ?? false;
    if (topOwned) window.history.back();
    else popRoute();
  }, [popRoute]);

  const summaryInput: MeEntrySummaryInput = {
    notificationUnreadCount: props.notificationUnreadCount ?? null,
    botCount: metabots.loading && metabots.bots.length === 0 ? null : metabots.bots.length,
    skillsEnabledCount: skills.skills.length === 0 ? null : skills.skills.filter((skill) => skill.enabled).length,
    memoryEnabled: memory.config ? memory.config.memoryEnabled : null,
    languageLabel: t(settings.language === 'zh' ? 'mobile.me.languageZh' : 'mobile.me.languageEn'),
    themeLabel: t(
      settings.theme === 'light'
        ? 'mobile.me.themeLight'
        : settings.theme === 'dark'
          ? 'mobile.me.themeDark'
          : 'mobile.me.themeSystem',
    ),
    appVersion: nativeApp?.versionName ?? appVersion,
    meTotal,
    inviteSummary: (() => {
      const inv = me.inviteStatus;
      if (!inv) return null;
      if (inv.refill.availableCount > 0) {
        return t('mobile.me.summary.inviteRefillReady', { count: inv.refill.availableCount });
      }
      if (inv.eligible) {
        const available = countUsableInviteCodes(inv.codes) + Math.max(0, inv.remainingQuota);
        if (available > 0) {
          return t('mobile.me.summary.inviteAvailable', { count: available });
        }
      }
      return null;
    })(),
  };

  const openUpgrade = useCallback((planId?: string) => {
    if (!props.canPurchase) {
      setIosOpen(true);
      return;
    }
    props.onOpenPurchase('subscribe', planId);
  }, [props]);

  const openRecharge = useCallback(() => {
    if (!props.canPurchase) {
      setIosOpen(true);
      return;
    }
    props.onOpenPurchase('topup');
  }, [props]);

  const renderSecondaryPage = (): JSX.Element | null => {
    if (!top) return null;
    switch (top) {
      case 'notifications':
        return <NotificationsScreen resyncCounter={props.resyncCounter} onBack={requestBack} onOpenNotification={props.onOpenNotification} />;
      case 'profile':
        return (
          <>
            <ProfilePage
              identity={identity.identity}
              canRevealMnemonic={props.canRevealMnemonic}
              onBack={requestBack}
              onDirtyChange={(dirty) => {
                dirtyRef.current = dirty;
              }}
              onNameSaved={() => identity.reload()}
              onRestored={async () => {
                await Promise.all([identity.reload(), metabots.reload()]);
              }}
            />
            {confirmDiscard ? <DiscardConfirmSheet onCancel={() => setConfirmDiscard(false)} onDiscard={discardAndBack} /> : null}
          </>
        );
      case 'usage':
        return (
          <UsageCreditsPage
            resyncCounter={props.resyncCounter}
            onBack={requestBack}
            canPurchase={props.canPurchase}
            onResumeOrder={(section, subjectId, orderId) => props.onOpenPurchase(section, subjectId, orderId)}
            onUpgrade={() => openUpgrade(activePlanId || undefined)}
            onRecharge={openRecharge}
            onOpenInvite={() => pushRoute('invite')}
          />
        );
      case 'bots':
        return <BotsPage onBack={requestBack} onOpenEdit={(botId) => pushRoute('botEdit', botId)} />;
      case 'nfts':
        return (
          <NftGalleryPage
            bots={metabots.bots}
            botsLoading={metabots.loading}
            onBack={requestBack}
            onMint={props.onMintNft}
            onOpenUri={props.onOpenUri}
          />
        );
      case 'weixinBind':
        return <WeixinBindPage onBack={requestBack} />;
      case 'invite':
        return (
          <>
            <InvitePage onBack={requestBack} onOpenSubscribe={() => openUpgrade()} />
            {iosOpen ? <IosGuidanceSheet onClose={() => setIosOpen(false)} /> : null}
          </>
        );
      case 'botEdit':
        return (
          <>
            <BotEditPage
              key={props.automationRequest ? `${editingBotId}-${props.automationRequest.nonce}` : editingBotId}
              botId={editingBotId}
              onBack={requestBack}
              onSaved={requestBack}
              onDirtyChange={(dirty) => {
                dirtyRef.current = dirty;
              }}
              onOpenSession={props.onOpenWorkSession}
              onOpenSubscribe={() => openUpgrade()}
              initialTab={props.automationRequest ? 'advanced' : 'basic'}
              initialSurfRunId={props.automationRequest?.section === 'surf' ? props.automationRequest.runId : undefined}
              canRevealMnemonic={props.canRevealMnemonic}
            />
            {confirmDiscard ? <DiscardConfirmSheet onCancel={() => setConfirmDiscard(false)} onDiscard={discardAndBack} /> : null}
            {iosOpen ? <IosGuidanceSheet onClose={() => setIosOpen(false)} /> : null}
          </>
        );
      case 'skills':
        return <SkillsPage onBack={requestBack} />;
      case 'memory':
        return <MemoryPage onBack={requestBack} />;
      case 'model':
        return <ModelPage onBack={requestBack} onSaved={() => void metabots.reload()} />;
      case 'general':
        return <GeneralPage onBack={requestBack} />;
      case 'account':
        return (
          <AccountPage
            onBack={requestBack}
            isDesktopNode={isDesktop}
            nodes={props.nodes}
            onOpenNodeSwitcher={props.onOpenNodeSwitcher}
          />
        );
      case 'about':
        return <AboutPage onBack={requestBack} />;
    }
  };

  const secondaryPage = renderSecondaryPage();

  return (
    <>
      {secondaryPage ? (
        <Suspense
          fallback={
            <div className="twin-page flex items-center justify-center text-sm text-[var(--text-secondary)]">
              {t('mobile.common.loading')}
            </div>
          }
        >
          {secondaryPage}
        </Suspense>
      ) : null}
      <div className="twin-page" style={{ display: top ? 'none' : undefined }}>
      <div className="twin-topbar twin-topbar-simple">
        <div>
          <h1 className="twin-title">{t('mobile.me.title')}</h1>
          <p className="twin-subtitle">{t('mobile.me.subtitle')}</p>
        </div>
        {!isDesktop ? (
          <MeBalanceChip balance={me.balance} loading={me.balanceLoading} onOpen={() => pushRoute('usage')} />
        ) : null}
      </div>
      <div className="twin-scroll space-y-3 p-3" data-testid="me-primary-page">
        {isDesktop && props.onOpenNodeSwitcher ? (
          <button
            type="button"
            data-testid="me-desktop-node-card"
            onClick={props.onOpenNodeSwitcher}
            className="twin-panel twin-panel-padded flex w-full items-center gap-3 text-left"
          >
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-600">
              <ComputerDesktopIcon className="h-5 w-5" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <p className="twin-list-title truncate">
                {props.activeNodeName || t('mobile.nodes.desktopLabel')}
              </p>
              <p className="twin-list-subtitle truncate">{t('mobile.nodes.connectedDesktopBanner')}</p>
            </div>
            <span className="twin-list-value">{t('mobile.nodes.switchAction')}</span>
            <ChevronRightIcon className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" aria-hidden />
          </button>
        ) : null}
        <UserCard identity={identity.identity} onOpen={() => pushRoute('profile')} />
        {!isDesktop ? (
          <MeCompactCreditsRow
            balance={me.balance}
            error={me.balanceError}
            plan={currentPlan}
            subscribed={subscribed}
            onOpen={() => pushRoute('usage')}
            onRetry={refreshPoints}
          />
        ) : null}
        {ME_ENTRY_GROUPS.map((group) => (
          <div key={group.group}>
            {group.titleKey ? <p className="twin-section-label">{t(group.titleKey)}</p> : null}
            <div className="twin-list" data-testid={`me-group-${group.group}`}>
              {meEntriesForGroup(group.group)
                .filter((entry) => !(isDesktop && (entry.id === 'usage' || entry.id === 'invite')))
                .map((entry) => {
                const Icon = entry.icon;
                const summary = entry.summary ? entry.summary(summaryInput) : null;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    data-testid={entry.testId}
                    onClick={() => pushRoute(entry.id)}
                    className={`twin-list-row ${entry.danger ? 'text-red-600' : ''}`}
                  >
                    <span className="twin-list-leading"><Icon className="h-5 w-5" aria-hidden /></span>
                    <span className="twin-list-copy">
                      <span className="twin-list-title">{t(entry.titleKey)}</span>
                    </span>
                    {summary ? (
                      <span className="twin-list-value" data-testid={`${entry.testId}-summary`}>
                        {summary}
                      </span>
                    ) : null}
                    <ChevronRightIcon className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" aria-hidden />
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      {iosOpen && !top ? <IosGuidanceSheet onClose={() => setIosOpen(false)} /> : null}
      </div>
    </>
  );
}

function DiscardConfirmSheet(props: { onCancel: () => void; onDiscard: () => void }): JSX.Element {
  return (
    <BottomSheet title={t('mobile.me.discardTitle')} onClose={props.onCancel}>
      <p className="mb-4 text-sm text-[var(--text-secondary)]">{t('mobile.me.discardBody')}</p>
      <div className="flex gap-3">
        <button
          type="button"
          onClick={props.onCancel}
          className="twin-button twin-button-primary flex-1"
        >
          {t('mobile.me.discardCancel')}
        </button>
        <button
          type="button"
          data-testid="discard-confirm"
          onClick={props.onDiscard}
          className="twin-button twin-button-secondary flex-1 active:bg-[var(--bg-hover)]"
        >
          {t('mobile.me.discardConfirm')}
        </button>
      </div>
    </BottomSheet>
  );
}
