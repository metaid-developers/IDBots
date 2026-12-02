import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  isMeExpiredInviteTrial,
  isMeSubscribed,
  isMeTrialSubscription,
  meActivePlanId,
  meActiveTierKey,
  meTrialDaysUntilHibernation,
  patchMeStoreForTests,
  resetMeStoreForTests,
  type MobileMeInviteStatus,
  type MobileMePlan,
  type MobileMeSubscription,
} from '../src/mobile/app/me/mePointsStore.ts';
import {
  InvitePage,
  buildInviteShareUrl,
  countUsableInviteCodes,
  selectPrimaryInviteCode,
  sortInviteCodes,
} from '../src/mobile/app/screens/me/InvitePage.tsx';
import {
  canvasToPngBlob,
  feedbackKeyForInvitePosterError,
  saveAndShareInvitePoster,
} from '../src/mobile/app/screens/me/invitePosterSave.ts';
import { UsageCreditsPage } from '../src/mobile/app/screens/me/UsageCreditsPage.tsx';
import { WeeklyRefillSheet } from '../src/mobile/app/components/WeeklyRefillSheet.tsx';
import { normalizeMeInviteStatus } from '../src/main/services/mePointsService.ts';
import { createMobileMockBridge } from '../src/mobile/bridge/mockBridge.ts';
import ChatScreen from '../src/mobile/app/screens/ChatScreen.tsx';
import TasksScreen from '../src/mobile/app/screens/TasksScreen.tsx';
import { BotAutomationSection } from '../src/mobile/app/automation/BotAutomationSection.tsx';
import { mobileI18n } from '../src/mobile/i18n.ts';
import type { useChat } from '../src/mobile/app/hooks/useChat.ts';
import type { MobileMetabot } from '../src/mobile/bridge/types.ts';

const PLANS: MobileMePlan[] = [
  {
    planId: 'me_standard',
    tier: 'standard',
    name: 'ID.Pupil',
    nameEn: 'ID.Pupil',
    priceCny: 29,
    weeklyMeMilli: 8_000_000,
    monthlyBonusMilli: 0,
  },
  {
    planId: 'me_pro',
    tier: 'pro',
    name: 'ID.Student',
    nameEn: 'ID.Student',
    priceCny: 99,
    weeklyMeMilli: 35_000_000,
    monthlyBonusMilli: 0,
  },
];

test('trial helpers & anti-arbitrage: active invite_trial never blocks paid Pupil subscription as downgrade', () => {
  const nowMs = 1_780_000_000_000;
  const activeTrial: MobileMeSubscription = {
    statusText: 'active',
    raw: {
      status: 'active',
      subscribedPlanId: 'me_pro',
      sourceType: 'invite_trial',
      isTrial: true,
      periodEnd: Math.floor((nowMs + 10 * 86_400_000) / 1000),
    },
  };
  assert.equal(isMeSubscribed(activeTrial), true);
  assert.equal(isMeTrialSubscription(activeTrial), true);
  assert.equal(isMeExpiredInviteTrial(activeTrial, nowMs), false);
  assert.equal(meTrialDaysUntilHibernation(activeTrial, nowMs), null);
  assert.equal(meActivePlanId(activeTrial), 'me_pro');
  // Anti-arbitrage pin: active invite_trial yields '' tier key so MeTierCards / MePurchaseScreen
  // treat every real paid tier (including ID.Pupil me_standard) as purchasable, not a downgrade.
  assert.equal(meActiveTierKey(activeTrial), '');

  const paidPro: MobileMeSubscription = {
    statusText: 'active',
    raw: {
      status: 'active',
      subscribedPlanId: 'me_pro',
      tier: 'pro',
      sourceType: 'order',
      isTrial: false,
      periodEnd: Math.floor((nowMs + 25 * 86_400_000) / 1000),
    },
  };
  assert.equal(isMeTrialSubscription(paidPro), false);
  assert.equal(meActiveTierKey(paidPro), 'pro');
  assert.equal(PLANS.find((p) => p.planId === meActivePlanId(paidPro))?.tier, 'pro');
});

test('trial expiry & 7-day hibernation countdown distinguish invite_trial from paid expiry', () => {
  const nowMs = 1_780_000_000_000;
  const expiredTwoDaysAgo: MobileMeSubscription = {
    statusText: 'expired',
    raw: {
      status: 'expired',
      subscribedPlanId: 'me_pro',
      sourceType: 'invite_trial',
      isTrial: true,
      periodEnd: Math.floor((nowMs - 2 * 86_400_000) / 1000),
    },
  };
  assert.equal(isMeSubscribed(expiredTwoDaysAgo), false);
  assert.equal(meActivePlanId(expiredTwoDaysAgo), '');
  assert.equal(isMeExpiredInviteTrial(expiredTwoDaysAgo, nowMs), true);
  assert.equal(meTrialDaysUntilHibernation(expiredTwoDaysAgo, nowMs), 5);

  const expiredNineDaysAgo: MobileMeSubscription = {
    statusText: 'expired',
    raw: {
      status: 'expired',
      sourceType: 'invite_trial',
      periodEnd: Math.floor((nowMs - 9 * 86_400_000) / 1000),
    },
  };
  assert.equal(isMeExpiredInviteTrial(expiredNineDaysAgo, nowMs), true);
  assert.equal(meTrialDaysUntilHibernation(expiredNineDaysAgo, nowMs), 0);

  const expiredPaidOrder: MobileMeSubscription = {
    statusText: 'expired',
    raw: {
      status: 'expired',
      sourceType: 'order',
      isTrial: false,
      periodEnd: Math.floor((nowMs - 2 * 86_400_000) / 1000),
    },
  };
  assert.equal(isMeExpiredInviteTrial(expiredPaidOrder, nowMs), false);
});

test('invite URL & code selection helpers prioritize active unused codes', () => {
  assert.equal(buildInviteShareUrl('IDB-7K9M-X4'), 'https://idbots.world/?invite=IDB-7K9M-X4');
  const codes: MobileMeInviteStatus['codes'] = [
    { code: 'IDB-USED-1', status: 1, maxUses: 1, usedCount: 1, activatedCount: 1, createdAt: 200, invitees: [] },
    { code: 'IDB-OPEN-2', status: 1, maxUses: 1, usedCount: 0, activatedCount: 0, createdAt: 100, invitees: [] },
  ];
  assert.equal(selectPrimaryInviteCode(codes)?.code, 'IDB-OPEN-2');
  assert.equal(countUsableInviteCodes(codes), 1);
});

test('InvitePage SSR: eligible view shows code, plan+days perk without cash price, refill CTA, and history', () => {
  const prevLang = mobileI18n.getLanguage();
  const statusFixture: MobileMeInviteStatus = {
    identityAddress: 'mvc1owner',
    issueEnabled: true,
    eligible: true,
    eligibleReason: 'paid_subscriber',
    progress: {
      accountAgeDays: 14,
      requiredAgeDays: 7,
      totalSpentMilli: 8_000_000,
      requiredSpentMilli: 5_000_000,
      paidBypassEnabled: true,
      hasPaidSubscription: true,
      isTrialSubscription: false,
    },
    totalQuota: 2,
    usedQuota: 1,
    remainingQuota: 1,
    defaultGrant: {
      planId: 'me_pro',
      planName: 'ID.Student',
      planNameEn: 'ID.Student',
      periodDays: 14,
    },
    codes: [
      {
        code: 'IDB-7K9M-X4',
        status: 1,
        maxUses: 1,
        usedCount: 0,
        activatedCount: 1,
        createdAt: 1_780_000_000_000,
        invitees: [
          {
            status: 2,
            phoneMasked: '+86 139****8899',
            reservedAt: 1_780_000_000_000,
            activatedAt: 1_780_000_060_000,
            rewardGranted: true,
          },
        ],
      },
    ],
    refill: {
      availableCount: 1,
      earnedTotal: 1,
      usedTotal: 0,
    },
  };
  try {
    mobileI18n.setLanguage('zh');
    patchMeStoreForTests({ inviteStatus: statusFixture, inviteLoading: false });
    const html = renderToStaticMarkup(
      React.createElement(InvitePage, { onBack: () => undefined, onOpenSubscribe: () => undefined }),
    );
    assert.match(html, /data-testid="invite-code-card"/);
    assert.match(html, /IDB-7K9M-X4/);
    assert.match(html, /data-testid="invite-quota-summary"/);
    assert.match(html, /data-testid="invite-generate-next-btn"/);
    assert.match(html, /14 天 ID\.Student/);
    assert.doesNotMatch(html, /100\s*元|¥\s*100/, 'must never mention ¥100 cash value');
    assert.match(html, /data-testid="invite-claim-refill-open"/);
    assert.match(html, /data-testid="invite-history-card"/);
    assert.match(html, /\+86 139\*\*\*\*8899/);
  } finally {
    resetMeStoreForTests();
    mobileI18n.setLanguage(prevLang);
  }
});

test('InvitePage SSR: multi-code quota shows generate-next regardless of unused codes and lists all codes', () => {
  const prevLang = mobileI18n.getLanguage();
  const multiCodeFixture: MobileMeInviteStatus = {
    identityAddress: 'mvc1owner5',
    issueEnabled: true,
    eligible: true,
    eligibleReason: 'extra_quota',
    progress: {
      accountAgeDays: 14,
      requiredAgeDays: 7,
      totalSpentMilli: 8_000_000,
      requiredSpentMilli: 5_000_000,
      paidBypassEnabled: true,
      hasPaidSubscription: true,
      isTrialSubscription: false,
    },
    totalQuota: 5,
    usedQuota: 2,
    remainingQuota: 3,
    defaultGrant: {
      planId: 'me_pro',
      planName: 'ID.Student',
      planNameEn: 'ID.Student',
      periodDays: 14,
    },
    codes: [
      {
        code: 'IDB-USED-01',
        status: 1,
        maxUses: 1,
        usedCount: 1,
        activatedCount: 1,
        createdAt: 1_780_000_000_000,
        invitees: [],
      },
      {
        code: 'IDB-OPEN-02',
        status: 1,
        maxUses: 1,
        usedCount: 0,
        activatedCount: 0,
        createdAt: 1_780_000_100_000,
        invitees: [],
      },
      {
        code: 'IDB-OPEN-03',
        status: 1,
        maxUses: 1,
        usedCount: 0,
        activatedCount: 0,
        createdAt: 1_780_000_200_000,
        invitees: [],
      },
    ],
    refill: {
      availableCount: 0,
      earnedTotal: 1,
      usedTotal: 1,
    },
  };
  try {
    const sorted = sortInviteCodes(multiCodeFixture.codes);
    assert.deepEqual(
      sorted.map((c) => c.code),
      ['IDB-OPEN-03', 'IDB-OPEN-02', 'IDB-USED-01'],
    );

    mobileI18n.setLanguage('zh');
    patchMeStoreForTests({ inviteStatus: multiCodeFixture, inviteLoading: false });
    const zhHtml = renderToStaticMarkup(
      React.createElement(InvitePage, { onBack: () => undefined, onOpenSubscribe: () => undefined }),
    );
    assert.match(zhHtml, /共 5 个名额 · 待分享 2 · 可生成 3/);
    assert.match(zhHtml, /data-testid="invite-generate-next-btn"/);
    assert.match(zhHtml, /再生成 1 个邀请码（剩余 3）/);
    assert.match(zhHtml, /data-testid="invite-code-list"/);
    assert.match(zhHtml, /data-testid="invite-code-item-IDB-OPEN-03"/);
    assert.match(zhHtml, /data-testid="invite-code-item-IDB-OPEN-02"/);
    assert.match(zhHtml, /data-testid="invite-code-item-IDB-USED-01"/);
    assert.match(zhHtml, /data-testid="invite-list-copy-IDB-OPEN-02"/);
    assert.match(zhHtml, /data-testid="invite-list-link-IDB-OPEN-02"/);
    assert.match(zhHtml, /data-testid="invite-list-poster-IDB-OPEN-02"/);

    mobileI18n.setLanguage('en');
    const enHtml = renderToStaticMarkup(
      React.createElement(InvitePage, { onBack: () => undefined, onOpenSubscribe: () => undefined }),
    );
    assert.match(enHtml, /5 total · 2 ready · 3 ungenerated/);
    assert.match(enHtml, /Generate another code \(3 left\)/);
    assert.match(enHtml, /All invite codes \(3\)/);
  } finally {
    resetMeStoreForTests();
    mobileI18n.setLanguage(prevLang);
  }
});

test('InvitePage SSR: locked trial user sees >=3 active days & >=1,500 ME progress, anti-arbitrage trial hint, and subscribe CTA', () => {
  const prevLang = mobileI18n.getLanguage();
  const lockedTrialFixture: MobileMeInviteStatus = {
    identityAddress: 'mvc1trial',
    issueEnabled: true,
    eligible: false,
    eligibleReason: '',
    progress: {
      accountAgeDays: 2,
      requiredAgeDays: 3,
      activeDays: 2,
      requiredActiveDays: 3,
      totalSpentMilli: 850_000,
      requiredSpentMilli: 1_500_000,
      maxUserQuota: 5,
      earnedUserQuota: 0,
      dailyBonusEarned: 0,
      extraDailySpentTargetMilli: 1_000_000,
      todaySpentMilli: 350_000,
      todayBonusEarned: false,
      unlockedToday: false,
      paidBypassEnabled: true,
      hasPaidSubscription: false,
      isTrialSubscription: true,
    },
    totalQuota: 0,
    usedQuota: 0,
    remainingQuota: 0,
    defaultGrant: {
      planId: 'me_pro',
      planName: 'ID.Student',
      planNameEn: 'ID.Student',
      periodDays: 14,
    },
    codes: [],
    refill: { availableCount: 0, earnedTotal: 0, usedTotal: 0 },
  };
  try {
    mobileI18n.setLanguage('zh');
    patchMeStoreForTests({ inviteStatus: lockedTrialFixture, inviteLoading: false });
    const html = renderToStaticMarkup(
      React.createElement(InvitePage, { onBack: () => undefined, onOpenSubscribe: () => undefined }),
    );
    assert.match(html, /data-testid="invite-locked-card"/);
    assert.match(html, /2 \/ 3 天/);
    assert.match(html, /850 \/ 1,500 ME/);
    assert.match(html, /体验期套餐不直接解锁邀请码/);
    assert.match(html, /满 3 个活跃日且消耗 1,500 ME/);
    assert.match(html, /data-testid="invite-locked-subscribe"/);

    mobileI18n.setLanguage('en');
    const enHtml = renderToStaticMarkup(
      React.createElement(InvitePage, { onBack: () => undefined, onOpenSubscribe: () => undefined }),
    );
    assert.match(enHtml, /2 \/ 3 days/);
    assert.match(enHtml, /850 \/ 1,500 ME/);
    assert.match(enHtml, /reach 3 active days and 1,500 ME spent/);
  } finally {
    resetMeStoreForTests();
    mobileI18n.setLanguage(prevLang);
  }
});

test('InvitePage SSR: progressive +1 daily accrual renders unlocked-today, in-progress, today-done, and 5/5 maxed states', () => {
  const prevLang = mobileI18n.getLanguage();
  const baseEligible: MobileMeInviteStatus = {
    identityAddress: 'mvc1accrual',
    issueEnabled: true,
    eligible: true,
    eligibleReason: 'active_veteran',
    progress: {
      accountAgeDays: 3,
      requiredAgeDays: 3,
      activeDays: 3,
      requiredActiveDays: 3,
      totalSpentMilli: 1_650_000,
      requiredSpentMilli: 1_500_000,
      maxUserQuota: 5,
      earnedUserQuota: 1,
      dailyBonusEarned: 0,
      extraDailySpentTargetMilli: 1_000_000,
      todaySpentMilli: 450_000,
      todayBonusEarned: false,
      unlockedToday: true,
      firstUnlockedOn: '2026-04-21',
      paidBypassEnabled: true,
      hasPaidSubscription: false,
      isTrialSubscription: false,
    },
    totalQuota: 1,
    usedQuota: 0,
    remainingQuota: 1,
    defaultGrant: { planId: 'me_pro', planName: 'ID.Student', planNameEn: 'ID.Student', periodDays: 14 },
    codes: [],
    refill: { availableCount: 0, earnedTotal: 0, usedTotal: 0 },
  };

  try {
    mobileI18n.setLanguage('zh');

    // 1. Freshly unlocked today -> bonus starts tomorrow (UTC+8)
    patchMeStoreForTests({ inviteStatus: baseEligible, inviteLoading: false });
    const freshHtml = renderToStaticMarkup(
      React.createElement(InvitePage, { onBack: () => undefined, onOpenSubscribe: () => undefined }),
    );
    assert.match(freshHtml, /data-testid="invite-accrual-card"/);
    assert.match(freshHtml, /已获 1 \/ 5/);
    assert.match(freshHtml, /首码今日已解锁；自明日（UTC\+8）起，单日消耗满 1,000 ME 可额外获得 1 个邀请码（上限 5 个）/);

    // 2. Subsequent day in progress (620 / 1,000 ME toward next +1)
    patchMeStoreForTests({
      inviteStatus: {
        ...baseEligible,
        totalQuota: 3,
        remainingQuota: 3,
        progress: {
          ...baseEligible.progress,
          activeDays: 5,
          earnedUserQuota: 3,
          dailyBonusEarned: 2,
          todaySpentMilli: 620_000,
          todayBonusEarned: false,
          unlockedToday: false,
        },
      },
      inviteLoading: false,
    });
    const inProgressHtml = renderToStaticMarkup(
      React.createElement(InvitePage, { onBack: () => undefined, onOpenSubscribe: () => undefined }),
    );
    assert.match(inProgressHtml, /已获 3 \/ 5/);
    assert.match(inProgressHtml, /data-testid="invite-accrual-today"/);
    assert.match(inProgressHtml, /620 \/ 1,000 ME/);

    // 3. Subsequent day with >=1,000 ME achieved today
    patchMeStoreForTests({
      inviteStatus: {
        ...baseEligible,
        totalQuota: 4,
        remainingQuota: 4,
        progress: {
          ...baseEligible.progress,
          activeDays: 6,
          earnedUserQuota: 4,
          dailyBonusEarned: 3,
          todaySpentMilli: 1_250_000,
          todayBonusEarned: true,
          unlockedToday: false,
        },
      },
      inviteLoading: false,
    });
    const todayDoneHtml = renderToStaticMarkup(
      React.createElement(InvitePage, { onBack: () => undefined, onOpenSubscribe: () => undefined }),
    );
    assert.match(todayDoneHtml, /已获 4 \/ 5/);
    assert.match(todayDoneHtml, /data-testid="invite-accrual-today-done"/);
    assert.match(todayDoneHtml, /今日 \+1 已达成/);

    // 4. Maxed at 5 / 5
    patchMeStoreForTests({
      inviteStatus: {
        ...baseEligible,
        totalQuota: 5,
        remainingQuota: 5,
        progress: {
          ...baseEligible.progress,
          activeDays: 8,
          earnedUserQuota: 5,
          dailyBonusEarned: 4,
          todaySpentMilli: 1_500_000,
          todayBonusEarned: true,
          unlockedToday: false,
        },
      },
      inviteLoading: false,
    });
    const maxedHtml = renderToStaticMarkup(
      React.createElement(InvitePage, { onBack: () => undefined, onOpenSubscribe: () => undefined }),
    );
    assert.match(maxedHtml, /已获 5 \/ 5/);
    assert.match(maxedHtml, /data-testid="invite-accrual-maxed"/);
    assert.match(maxedHtml, /已解锁全部 5 个常规邀请名额/);
  } finally {
    resetMeStoreForTests();
    mobileI18n.setLanguage(prevLang);
  }
});

test('Stackable manual weekly quota reset renders on both InvitePage and UsageCreditsPage with confirmation safeguards', () => {
  const prevLang = mobileI18n.getLanguage();
  const stackedStatus: MobileMeInviteStatus = {
    identityAddress: 'mvc1stack',
    issueEnabled: true,
    eligible: true,
    eligibleReason: 'paid_subscriber',
    progress: {
      accountAgeDays: 5,
      requiredAgeDays: 3,
      activeDays: 5,
      requiredActiveDays: 3,
      totalSpentMilli: 4_000_000,
      requiredSpentMilli: 1_500_000,
      maxUserQuota: 5,
      earnedUserQuota: 3,
      dailyBonusEarned: 2,
      extraDailySpentTargetMilli: 1_000_000,
      todaySpentMilli: 200_000,
      todayBonusEarned: false,
      unlockedToday: false,
      paidBypassEnabled: true,
      hasPaidSubscription: true,
      isTrialSubscription: false,
    },
    totalQuota: 3,
    usedQuota: 3,
    remainingQuota: 0,
    defaultGrant: { planId: 'me_pro', planName: 'ID.Student', planNameEn: 'ID.Student', periodDays: 14 },
    codes: [],
    refill: {
      availableCount: 2,
      earnedTotal: 3,
      usedTotal: 1,
      weeklyGrant: {
        amountMilli: 10_000_000,
        remainingMilli: 2_500_000,
        cycleStart: 1_780_000_000,
        cycleEnd: 1_780_604_800,
        isResidual: false,
        nextResetAt: 1_780_604_800_000,
      },
    },
  };

  try {
    mobileI18n.setLanguage('zh');
    patchMeStoreForTests({ inviteStatus: stackedStatus, inviteLoading: false });

    const inviteHtml = renderToStaticMarkup(
      React.createElement(InvitePage, { onBack: () => undefined, onOpenSubscribe: () => undefined }),
    );
    assert.match(inviteHtml, /data-testid="invite-refill-card"/);
    assert.match(inviteHtml, /data-testid="invite-claim-refill-open"/);
    assert.match(inviteHtml, /data-testid="invite-refill-stats"/);
    assert.match(inviteHtml, /周额度手动重置 · 2 次可用/);
    assert.match(inviteHtml, /累计获得 3 次 · 已使用 1 次 · 剩余可用 2 次/);

    const usageHtml = renderToStaticMarkup(
      React.createElement(UsageCreditsPage, { onBack: () => undefined, onOpenInvite: () => undefined }),
    );
    assert.match(usageHtml, /data-testid="usage-refill-card"/);
    assert.match(usageHtml, /data-testid="usage-claim-refill-open"/);
    assert.match(usageHtml, /data-testid="usage-refill-stats"/);
    assert.match(usageHtml, /周额度手动重置 · 2 次可用/);

    // Confirmation sheet shows current -> full weekly quota and remaining credits after 1 manual use (2 - 1 = 1)
    const sheetReadyHtml = renderToStaticMarkup(
      React.createElement(WeeklyRefillSheet, {
        open: true,
        onClose: () => undefined,
        weeklyGrant: stackedStatus.refill.weeklyGrant,
        availableCount: 2,
        claiming: false,
        onConfirm: () => undefined,
        testIdPrefix: 'usage',
      }),
    );
    assert.match(sheetReadyHtml, /data-testid="usage-refill-sheet"/);
    assert.match(sheetReadyHtml, /2,500 ME/);
    assert.match(sheetReadyHtml, /10,000 ME/);
    assert.match(sheetReadyHtml, /data-testid="usage-refill-remaining-credits"[^>]*>1 次</);
    assert.match(sheetReadyHtml, /不会自动触发/);
    assert.doesNotMatch(sheetReadyHtml, /<button[^>]*data-testid="usage-claim-refill-confirm"[^>]*disabled=""/);

    // Confirmation sheet blocks accidental burn when weekly quota is already full
    const sheetFullHtml = renderToStaticMarkup(
      React.createElement(WeeklyRefillSheet, {
        open: true,
        onClose: () => undefined,
        weeklyGrant: { amountMilli: 10_000_000, remainingMilli: 10_000_000 },
        availableCount: 2,
        claiming: false,
        onConfirm: () => undefined,
        testIdPrefix: 'usage',
      }),
    );
    assert.match(sheetFullHtml, /data-testid="usage-refill-warning"/);
    assert.match(sheetFullHtml, /<button[^>]*data-testid="usage-claim-refill-confirm"[^>]*disabled=""/);

    // UsageCreditsPage with 0 available credits offers quick link to Invite Friends
    patchMeStoreForTests({
      inviteStatus: {
        ...stackedStatus,
        refill: { availableCount: 0, earnedTotal: 1, usedTotal: 1 },
      },
      inviteLoading: false,
    });
    const usageZeroHtml = renderToStaticMarkup(
      React.createElement(UsageCreditsPage, { onBack: () => undefined, onOpenInvite: () => undefined }),
    );
    assert.match(usageZeroHtml, /data-testid="usage-open-invite"/);
  } finally {
    resetMeStoreForTests();
    mobileI18n.setLanguage(prevLang);
  }
});

test('normalizeMeInviteStatus & mockBridge preserve activeDays=0, snake_case accrual fields, and stackable manual refills', async (t) => {
  const normalized = normalizeMeInviteStatus({
    identity_address: 'mvc1new',
    issue_enabled: true,
    eligible: false,
    progress: {
      account_age_days: 5,
      required_age_days: 3,
      active_days: 0,
      required_active_days: 3,
      total_spent_milli: 0,
      required_spent_milli: 1_500_000,
      max_user_quota: 5,
      earned_user_quota: 0,
      daily_bonus_earned: 0,
      extra_daily_spent_target_milli: 1_000_000,
      today_spent_milli: 0,
      today_bonus_earned: false,
      unlocked_today: false,
      paid_bypass_enabled: true,
      has_paid_subscription: false,
      is_trial_subscription: true,
    },
    total_quota: 0,
    used_quota: 0,
    remaining_quota: 0,
    refill: { available_count: 2, earned_total: 2, used_total: 0 },
  });
  assert.equal(normalized.progress.activeDays, 0);
  assert.equal(normalized.progress.requiredActiveDays, 3);
  assert.equal(normalized.progress.requiredSpentMilli, 1_500_000);
  assert.equal(normalized.progress.maxUserQuota, 5);
  assert.equal(normalized.progress.extraDailySpentTargetMilli, 1_000_000);
  assert.equal(normalized.refill.availableCount, 2);

  const bridge = createMobileMockBridge({
    streamTokenIntervalMs: 1,
    orderCompleteDelayMs: 60,
    reconnectBlackoutMs: 30,
    scheduledRunDelayMs: 40,
    systemLocale: 'zh-CN',
  });
  t.after(() => bridge.destroy());

  bridge.control.setMeInviteScenario?.('locked_trial');
  const locked = await bridge.electron.mePoints.getInviteStatus();
  assert.equal(locked.success, true);
  assert.equal(locked.inviteStatus?.eligible, false);
  assert.equal(locked.inviteStatus?.progress.activeDays, 2);
  assert.equal(locked.inviteStatus?.progress.requiredActiveDays, 3);
  assert.equal(locked.inviteStatus?.progress.requiredSpentMilli, 1_500_000);

  bridge.control.setMeInviteScenario?.('eligible_unissued');
  const fresh = await bridge.electron.mePoints.getInviteStatus();
  assert.equal(fresh.inviteStatus?.eligible, true);
  assert.equal(fresh.inviteStatus?.totalQuota, 1);
  assert.equal(fresh.inviteStatus?.progress.unlockedToday, true);

  bridge.control.setMeInviteScenario?.('refill_ready');
  const ready = await bridge.electron.mePoints.getInviteStatus();
  assert.equal(ready.inviteStatus?.totalQuota, 3);
  assert.equal(ready.inviteStatus?.refill.availableCount, 2);

  const claimed = await bridge.electron.mePoints.claimInviteRefill();
  assert.equal(claimed.success, true);
  assert.equal(claimed.refillResult?.applied, true);
  assert.equal(claimed.refillResult?.availableRefillsLeft, 1, 'remaining stacked refill credit must stay preserved');

  const afterClaim = await bridge.electron.mePoints.getInviteStatus();
  assert.equal(afterClaim.inviteStatus?.refill.availableCount, 1);
  assert.equal(afterClaim.inviteStatus?.refill.usedTotal, 1);
});

test('Trial-expired gate Variant A: ChatScreen, TasksScreen, and BotAutomationSection block turns while keeping history readable', () => {
  const prevLang = mobileI18n.getLanguage();
  const expiredSub: MobileMeSubscription = {
    statusText: 'expired',
    raw: {
      status: 'expired',
      sourceType: 'invite_trial',
      isTrial: true,
      periodEnd: Math.floor((Date.now() - 2 * 86_400_000) / 1000),
    },
  };
  type Chat = ReturnType<typeof useChat>;
  const chatMock: Chat = {
    messages: [{ id: 'm1', role: 'assistant', text: 'History message still readable', streaming: false }],
    activityMessages: [],
    sessions: [],
    sessionId: 's1',
    sessionTitle: 'Past Session',
    metabotId: 1,
    isStreaming: false,
    permission: null,
    pendingPermissionCount: 0,
    toolCalls: [],
    quotaExhausted: false,
    quotaKind: null,
    setMetabotId: () => undefined,
    reloadSessions: async () => undefined,
    openSession: async () => true,
    newChat: () => undefined,
    send: async () => undefined,
    stop: async () => undefined,
    respondPermission: async () => undefined,
    dismissPermission: () => undefined,
    dismissQuota: () => undefined,
    applyResync: () => undefined,
    getOpenSessionId: () => 's1',
    getStreamingMessage: () => null,
  } as unknown as Chat;

  const botFixture: MobileMetabot = {
    id: 1,
    name: 'Nova',
    role: 'Twin',
    metabot_type: 'twin',
    enabled: true,
    chain_sync_state: 'synced',
  } as unknown as MobileMetabot;

  try {
    mobileI18n.setLanguage('zh');
    patchMeStoreForTests({ subscription: expiredSub });

    const chatHtml = renderToStaticMarkup(
      React.createElement(ChatScreen, {
        chat: chatMock,
        bots: [],
        onOpenRecharge: () => undefined,
        onOpenSubscribe: () => undefined,
      }),
    );
    assert.match(chatHtml, /History message still readable/);
    assert.match(chatHtml, /data-testid="chat-trial-expired-bar"/);
    assert.match(chatHtml, /data-testid="chat-trial-subscribe-cta"/);
    assert.doesNotMatch(chatHtml, /data-testid="chat-composer-input"/);

    const tasksHtml = renderToStaticMarkup(
      React.createElement(TasksScreen, {
        twinMetabotId: 1,
        twinName: 'Nova',
        onOpenSession: async () => true,
        onOpenSubscribe: () => undefined,
      }),
    );
    assert.match(tasksHtml, /data-testid="tasks-trial-expired-bar"/);
    assert.match(tasksHtml, /data-testid="tasks-trial-subscribe-cta"/);
    assert.match(tasksHtml, /<button[^>]*disabled=""[^>]*data-testid="task-center-create"/);

    const autoHtml = renderToStaticMarkup(
      React.createElement(BotAutomationSection, {
        bot: botFixture,
        actions: {
          setBotEnabled: async () => ({ state: 'synced' }),
          syncBot: async () => ({ state: 'synced' }),
          resumeBot: async () => ({ state: 'synced' }),
        },
        onOpenSubscribe: () => undefined,
      }),
    );
    assert.match(autoHtml, /data-testid="automation-trial-expired-bar"/);
    assert.match(autoHtml, /<button[^>]*disabled=""[^>]*data-testid="bot-surf-run-now"/);
  } finally {
    resetMeStoreForTests();
    mobileI18n.setLanguage(prevLang);
  }
});

test('saveAndShareInvitePoster: native shell with saveMedia publishes, signs, and saves directly to gallery', async () => {
  const nativeSaves: Array<{ url: string; filename: string; mime: string; kind: string }> = [];
  let publishedFilename = '';
  let downloaded = false;
  const outcome = await saveAndShareInvitePoster(
    new Blob(['png'], { type: 'image/png' }),
    { filename: 'idbots-invite-ABC.png', shareUrl: 'https://idbots.world/?invite=ABC' },
    {
      adapter: {
        isNative: true,
        getCapabilities: () => ({ saveMedia: true, share: true }),
        saveMedia: async (input) => {
          nativeSaves.push(input);
          return 'saved';
        },
        shareArtifact: async () => 'shared',
        triggerHaptic: () => undefined,
      },
      locationOrigin: 'https://m.idbots.world',
      publishPosterFile: async (_blob, filename) => {
        publishedFilename = filename;
        return '/files/signed-poster-token';
      },
      canShare: () => false,
      share: async () => undefined,
      downloadBlob: () => {
        downloaded = true;
      },
    },
  );
  assert.equal(outcome, 'saved');
  assert.equal(publishedFilename, 'idbots-invite-ABC.png');
  assert.deepEqual(nativeSaves, [{
    url: 'https://m.idbots.world/files/signed-poster-token',
    filename: 'idbots-invite-ABC.png',
    mime: 'image/png',
    kind: 'image',
  }]);
  assert.equal(downloaded, false);
});

test('saveAndShareInvitePoster: native saveMedia falls back to native link share only if upload/sign fails, and rethrows PERMISSION_DENIED', async () => {
  const sharedLinks: string[] = [];
  const fallbackOutcome = await saveAndShareInvitePoster(
    new Blob(['png'], { type: 'image/png' }),
    { filename: 'idbots-invite-ABC.png', shareUrl: 'https://idbots.world/?invite=ABC' },
    {
      adapter: {
        isNative: true,
        getCapabilities: () => ({ saveMedia: true, share: true }),
        saveMedia: async () => 'saved',
        shareArtifact: async (input) => {
          sharedLinks.push(input.url);
          return 'shared';
        },
        triggerHaptic: () => undefined,
      },
      locationOrigin: 'https://m.idbots.world',
      publishPosterFile: async () => {
        throw new Error('tenant offline');
      },
      canShare: () => false,
      share: async () => undefined,
      downloadBlob: () => undefined,
    },
  );
  assert.equal(fallbackOutcome, 'link-shared');
  assert.deepEqual(sharedLinks, ['https://idbots.world/?invite=ABC']);

  await assert.rejects(
    saveAndShareInvitePoster(
      new Blob(['png'], { type: 'image/png' }),
      { filename: 'idbots-invite-ABC.png', shareUrl: 'https://idbots.world/?invite=ABC' },
      {
        adapter: {
          isNative: true,
          getCapabilities: () => ({ saveMedia: true, share: true }),
          saveMedia: async () => {
            throw Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' });
          },
          shareArtifact: async () => 'shared',
          triggerHaptic: () => undefined,
        },
        locationOrigin: 'https://m.idbots.world',
        publishPosterFile: async () => '/files/signed-token',
        canShare: () => false,
        share: async () => undefined,
        downloadBlob: () => undefined,
      },
    ),
    (error: unknown) => (error as { code?: string }).code === 'PERMISSION_DENIED',
  );
});

test('saveAndShareInvitePoster: web share supports file-only fallback, AbortError cancel, legacy native share, and browser download', async () => {
  const sharePayloads: Array<{ files: File[]; title?: string; text?: string }> = [];
  const fileOnlyOutcome = await saveAndShareInvitePoster(
    new Blob(['png'], { type: 'image/png' }),
    { filename: 'idbots-invite-WEB.png', shareUrl: 'https://idbots.world/?invite=WEB' },
    {
      adapter: {
        isNative: false,
        getCapabilities: () => ({ saveMedia: false, share: false }),
        saveMedia: async () => 'saved',
        shareArtifact: async () => 'shared',
        triggerHaptic: () => undefined,
      },
      locationOrigin: 'https://m.idbots.world',
      publishPosterFile: async () => '/files/unused',
      canShare: (payload) => payload.text === undefined && payload.files.length === 1,
      share: async (payload) => {
        sharePayloads.push(payload);
      },
      downloadBlob: () => {
        throw new Error('should not download when share succeeded');
      },
    },
  );
  assert.equal(fileOnlyOutcome, 'shared');
  assert.equal(sharePayloads.length, 1);
  assert.equal(sharePayloads[0].text, undefined);

  // AbortError maps to cancelled without falling through to download
  let abortDownloaded = false;
  const abortOutcome = await saveAndShareInvitePoster(
    new Blob(['png'], { type: 'image/png' }),
    { filename: 'idbots-invite-WEB.png', shareUrl: 'https://idbots.world/?invite=WEB' },
    {
      adapter: {
        isNative: false,
        getCapabilities: () => ({ saveMedia: false, share: false }),
        saveMedia: async () => 'saved',
        shareArtifact: async () => 'shared',
        triggerHaptic: () => undefined,
      },
      locationOrigin: 'https://m.idbots.world',
      publishPosterFile: async () => '/files/unused',
      canShare: () => true,
      share: async () => {
        throw Object.assign(new Error('dismissed'), { name: 'AbortError' });
      },
      downloadBlob: () => {
        abortDownloaded = true;
      },
    },
  );
  assert.equal(abortOutcome, 'cancelled');
  assert.equal(abortDownloaded, false);

  // Legacy native shell without saveMedia uses shareArtifact instead of dead anchor download
  const legacyShared: string[] = [];
  const legacyOutcome = await saveAndShareInvitePoster(
    new Blob(['png'], { type: 'image/png' }),
    { filename: 'idbots-invite-OLD.png', shareUrl: 'https://idbots.world/?invite=OLD' },
    {
      adapter: {
        isNative: true,
        getCapabilities: () => ({ saveMedia: false, share: true }),
        saveMedia: async () => 'saved',
        shareArtifact: async (input) => {
          legacyShared.push(input.url);
          return 'shared';
        },
        triggerHaptic: () => undefined,
      },
      locationOrigin: 'https://m.idbots.world',
      publishPosterFile: async () => '/files/unused',
      canShare: () => false,
      share: async () => undefined,
      downloadBlob: () => {
        throw new Error('legacy native must never click a data/blob download link');
      },
    },
  );
  assert.equal(legacyOutcome, 'link-shared');
  assert.deepEqual(legacyShared, ['https://idbots.world/?invite=OLD']);

  // Legacy native shell without saveMedia or share throws UPDATE_REQUIRED
  await assert.rejects(
    saveAndShareInvitePoster(
      new Blob(['png'], { type: 'image/png' }),
      { filename: 'idbots-invite-OLD.png', shareUrl: 'https://idbots.world/?invite=OLD' },
      {
        adapter: {
          isNative: true,
          getCapabilities: () => ({ saveMedia: false, share: false }),
          saveMedia: async () => 'saved',
          shareArtifact: async () => 'shared',
          triggerHaptic: () => undefined,
        },
        locationOrigin: 'https://m.idbots.world',
        publishPosterFile: async () => '/files/unused',
        canShare: () => false,
        share: async () => undefined,
        downloadBlob: () => undefined,
      },
    ),
    (error: unknown) => (error as { code?: string }).code === 'UPDATE_REQUIRED',
  );

  // Plain browser downloads via Object URL
  const downloads: string[] = [];
  const browserOutcome = await saveAndShareInvitePoster(
    new Blob(['png'], { type: 'image/png' }),
    { filename: 'idbots-invite-BROWSER.png', shareUrl: 'https://idbots.world/?invite=BROWSER' },
    {
      adapter: {
        isNative: false,
        getCapabilities: () => ({ saveMedia: false, share: false }),
        saveMedia: async () => 'saved',
        shareArtifact: async () => 'shared',
        triggerHaptic: () => undefined,
      },
      locationOrigin: 'https://m.idbots.world',
      publishPosterFile: async () => '/files/unused',
      canShare: () => false,
      share: async () => undefined,
      downloadBlob: (_blob, filename) => {
        downloads.push(filename);
      },
    },
  );
  assert.equal(browserOutcome, 'downloaded');
  assert.deepEqual(downloads, ['idbots-invite-BROWSER.png']);
});

test('canvasToPngBlob falls back to toDataURL when toBlob returns null and feedbackKeyForInvitePosterError maps error codes', async () => {
  const fakeCanvas = {
    toBlob: (cb: (blob: Blob | null) => void) => cb(null),
    toDataURL: () => 'data:image/png;base64,iVBORw0KGgo=',
  } as unknown as HTMLCanvasElement;
  const blob = await canvasToPngBlob(fakeCanvas);
  assert.ok(blob);
  assert.equal(blob.type, 'image/png');
  assert.ok(blob.size > 0);

  assert.equal(feedbackKeyForInvitePosterError(Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' })), 'mobile.media.save.permissionDenied');
  assert.equal(feedbackKeyForInvitePosterError(Object.assign(new Error('old'), { code: 'UPDATE_REQUIRED' })), 'mobile.media.save.unsupported');
  assert.equal(feedbackKeyForInvitePosterError(new Error('network')), 'mobile.me.invite.posterSaveFailed');
});
