import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  CheckCircleIcon,
  ExclamationTriangleIcon,
  ShieldCheckIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline';
import type { MeTopupPackageInfo } from '../../types/electron';
import { ct, formatCnyDisplay, formatMeDisplay } from './commerceTradeI18n';
import { buildMeOrderIdempotencyKey, normalizeMePaymentCheckout } from '../me/mePayment';
import { invalidateNftCardHealKey } from '../chat/nftCardHeal';

export interface GoodsPurchaseContractTarget {
  paymentType: 'space' | 'ft';
  priceSats?: number;
  priceSpaceDisplay?: string;
  tokenSymbol?: string;
  tokenAmountDisplay?: string;
  tokenAmountBase?: string;
  tokenId?: string;
  tokenCodeHash?: string;
  listingOutpoint?: string;
  highFee?: boolean;
}

export interface GoodsPurchaseConfirmTarget {
  itemPinId: string;
  itemName?: string;
  series?: string;
  collectionPinId?: string;
  priceMeMilli: number;
  priceCnyCents?: number;
  paymentAssetKey?: string;
  selectedToken?: {
    assetKey: string;
    chain?: 'btc' | 'mvc';
    symbol: string;
    amountDisplay: string;
    amountBase?: string;
    sellerReceiveAddress?: string;
  };
  contractListing?: GoodsPurchaseContractTarget;
  sellerAddress?: string;
  sellerGlobalMetaId?: string;
  sellerName?: string;
  shopMetaAppPinId?: string;
}

export interface GoodsPurchaseConfirmModalProps {
  open: boolean;
  target: GoodsPurchaseConfirmTarget | null;
  onClose: () => void;
  onOrderSubmitted?: (result: {
    orderId: string;
    itemPinId: string;
    status: string;
    amountMilli: number;
    priceDisplay?: string;
    sellerAddress?: string;
    deliveryTxId?: string;
  }) => void;
  // Optional overrides for deterministic testing
  initialTradeSpendableMilli?: number;
}

type TopupPhase = 'idle' | 'picking' | 'creating' | 'paying' | 'credited';

const POLL_INTERVAL_MS = 4_000;

function formatSatsAsSpace(sats?: number, displayOverride?: string): string {
  if (displayOverride && displayOverride.trim()) {
    return `${displayOverride.trim()} SPACE`;
  }
  if (sats == null || !Number.isFinite(sats)) return 'SPACE';
  const space = sats / 1e8;
  const trimmed = space.toFixed(8).replace(/\.?0+$/, '');
  return `${trimmed || '0'} SPACE (${sats.toLocaleString('en-US')} sats)`;
}

const GoodsPurchaseConfirmModal: React.FC<GoodsPurchaseConfirmModalProps> = ({
  open,
  target,
  onClose,
  onOrderSubmitted,
  initialTradeSpendableMilli,
}) => {
  const [loadingBalance, setLoadingBalance] = useState(false);
  const [tradeSpendableMilli, setTradeSpendableMilli] = useState<number>(initialTradeSpendableMilli ?? 0);
  const [weeklyRemainingMilli, setWeeklyRemainingMilli] = useState<number>(0);
  const [buyerMetabotId, setBuyerMetabotId] = useState<number | undefined>(undefined);
  const [balanceError, setBalanceError] = useState('');

  // Contract mode live preview state
  const [loadingContractPreview, setLoadingContractPreview] = useState(false);
  const [contractPreview, setContractPreview] = useState<{
    metabotId?: number;
    buyerAddress?: string;
    spaceBalanceSats?: number;
    spaceBalanceDisplay?: string;
    ftBalanceBase?: string;
    ftBalanceDisplay?: string;
    highFee?: boolean;
    totalPriceSats?: string;
    totalPriceSpaceDisplay?: string;
    totalTokenBase?: string;
    totalTokenDisplay?: string;
    tokenSymbol?: string;
    listingOutpoint?: string;
    active?: boolean;
    status?: string;
  } | null>(null);
  const [allowHighFee, setAllowHighFee] = useState(false);
  const [raceRefundNotice, setRaceRefundNotice] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  // Inline top-up state when tradeSpendableMilli < requiredMilli
  const [topupPhase, setTopupPhase] = useState<TopupPhase>('idle');
  const [packages, setPackages] = useState<MeTopupPackageInfo[]>([]);
  const [selectedPackageId, setSelectedPackageId] = useState('');
  const [gateway, setGateway] = useState<'alipay' | 'paypal'>('alipay');
  const [topupQrUrl, setTopupQrUrl] = useState('');
  const [topupOrderId, setTopupOrderId] = useState('');
  const [topupError, setTopupError] = useState('');
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const refreshBalance = useCallback(async () => {
    if (typeof window === 'undefined' || !window.electron?.goodsTrade?.getBuyerBalance) return;
    setLoadingBalance(true);
    setBalanceError('');
    try {
      const res = await window.electron.goodsTrade.getBuyerBalance({});
      if (res.success && res.balance) {
        setTradeSpendableMilli(res.balance.tradeSpendableMilli);
        setWeeklyRemainingMilli(res.balance.weeklyRemainingMilli);
        setBuyerMetabotId(res.metabotId);
      } else {
        const fallback = await window.electron.mePoints?.getBalance?.({ forceRefresh: true });
        if (fallback?.success && fallback.balance) {
          const b = fallback.balance;
          const persistent = Math.max(
            0,
            (b.persistent?.earnedMilli ?? 0) + (b.persistent?.topupMilli ?? 0) - (b.frozenMilli ?? 0),
          );
          setTradeSpendableMilli(b.tradeSpendableMilli ?? persistent);
          setWeeklyRemainingMilli(b.weeklyGrant?.remainingMilli ?? 0);
        } else {
          setBalanceError(res.error || fallback?.error || ct('Failed to load ME balance', '加载 ME 余额失败'));
        }
      }
    } catch (error) {
      setBalanceError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingBalance(false);
    }
  }, []);

  const contractTarget = target?.contractListing ?? null;
  const isContractMode = Boolean(contractTarget);
  const activePaymentAssetKey = !isContractMode
    ? (target?.paymentAssetKey || target?.selectedToken?.assetKey || '')
    : '';
  const isTokenMode = !isContractMode && Boolean(activePaymentAssetKey);
  const selectedToken = target?.selectedToken ?? (activePaymentAssetKey
    ? {
        assetKey: activePaymentAssetKey,
        chain: activePaymentAssetKey.startsWith('mrc20:') ? 'btc' : 'mvc',
        symbol: 'TOKEN',
        amountDisplay: '',
      }
    : null);

  useEffect(() => {
    if (!open || !target) return;
    setSubmitError('');
    setRaceRefundNotice('');
    setAllowHighFee(false);
    setContractPreview(null);
    setTopupError('');
    setTopupPhase('idle');
    setTopupQrUrl('');
    setTopupOrderId('');

    if (isContractMode) {
      let cancelled = false;
      const fetchPreview = window.electron?.goodsTrade?.getContractBuyerPreview;
      if (typeof fetchPreview === 'function') {
        setLoadingContractPreview(true);
        void fetchPreview({
          itemPinId: target.itemPinId,
          ...(contractTarget?.listingOutpoint ? { listingOutpoint: contractTarget.listingOutpoint } : {}),
        })
          .then((res) => {
            if (cancelled) return;
            if (res?.success && res.preview) {
              setContractPreview(res.preview);
              if (res.preview.metabotId) setBuyerMetabotId(res.preview.metabotId);
              if (res.preview.active === false) {
                setSubmitError(
                  ct(
                    'This on-chain contract listing has already been bought or cancelled.',
                    '该链上合约挂单已被他人买走或已撤单下架。',
                  ),
                );
              }
            } else if (res?.error) {
              setSubmitError(res.error);
            }
          })
          .catch((err) => {
            if (!cancelled) {
              setSubmitError(err instanceof Error ? err.message : String(err));
            }
          })
          .finally(() => {
            if (!cancelled) setLoadingContractPreview(false);
          });
      }
      return () => {
        cancelled = true;
      };
    }

    if (isTokenMode) {
      return;
    }
    if (initialTradeSpendableMilli === undefined) {
      void refreshBalance();
    } else {
      setTradeSpendableMilli(initialTradeSpendableMilli);
    }
    return () => {
      stopPolling();
    };
  }, [open, target, isContractMode, contractTarget?.listingOutpoint, isTokenMode, initialTradeSpendableMilli, refreshBalance, stopPolling]);

  const requiredMilli = target?.priceMeMilli ?? 0;
  const shortfallMilli = Math.max(0, requiredMilli - tradeSpendableMilli);
  const hasSufficientBalance = requiredMilli > 0 && tradeSpendableMilli >= requiredMilli;

  const contractPriceDisplay = useMemo(() => {
    if (!contractTarget) return '';
    if (contractTarget.paymentType === 'ft') {
      const sym = contractPreview?.tokenSymbol || contractTarget.tokenSymbol || 'TOKEN';
      const amt = contractPreview?.totalTokenDisplay || contractTarget.tokenAmountDisplay || contractTarget.tokenAmountBase || '';
      return amt ? `${amt} $${sym}` : `$${sym}`;
    }
    const sats = contractPreview?.totalPriceSats != null
      ? Number(contractPreview.totalPriceSats)
      : contractTarget.priceSats;
    const spaceStr = contractPreview?.totalPriceSpaceDisplay || contractTarget.priceSpaceDisplay;
    return formatSatsAsSpace(sats, spaceStr);
  }, [contractTarget, contractPreview]);

  const effectiveHighFee = Boolean(contractPreview?.highFee || contractTarget?.highFee);
  const contractInactive = contractPreview?.active === false;

  const openInlineTopup = useCallback(async () => {
    setTopupError('');
    setTopupPhase('picking');
    try {
      const res = await window.electron?.mePoints?.getTopupPackages?.();
      if (res?.success && res.topupPackages?.length) {
        const sorted = [...res.topupPackages].sort((a, b) => (a.meMilli ?? 0) - (b.meMilli ?? 0));
        setPackages(sorted);
        const bestFit = sorted.find((p) => (p.meMilli ?? 0) >= shortfallMilli) ?? sorted[0];
        setSelectedPackageId(bestFit?.packageId ?? '');
      } else {
        setTopupError(res?.error || ct('No top-up packages available right now', '暂无可用充值包'));
      }
    } catch (err) {
      setTopupError(err instanceof Error ? err.message : String(err));
    }
  }, [shortfallMilli]);

  const startTopupOrder = useCallback(async () => {
    if (!selectedPackageId || !window.electron?.mePoints?.submitTopupOrder) return;
    setTopupPhase('creating');
    setTopupError('');
    try {
      const idempotencyKey = buildMeOrderIdempotencyKey({
        scope: 'desktop',
        section: 'topup',
        subjectId: selectedPackageId,
        gateway,
        generation: Math.floor(Date.now() / 1000) % 10000,
      });
      const res = await window.electron.mePoints.submitTopupOrder({
        packageId: selectedPackageId,
        gateway,
        idempotencyKey,
      });
      if (!res.success || !res.submission) {
        setTopupError(res.error || ct('Failed to create top-up order', '创建充值订单失败'));
        setTopupPhase('picking');
        return;
      }
      const selectedPkg = packages.find((p) => p.packageId === selectedPackageId);
      const checkout = normalizeMePaymentCheckout(
        res.submission.order,
        selectedPkg?.priceCny ?? 0,
        gateway === 'alipay' ? 'CNY' : 'USD',
      );
      if (!checkout?.orderId || (!checkout.qrCode && !checkout.approvalUrl)) {
        setTopupError(ct('Payment QR unavailable for this gateway', '当前支付通道未返回二维码'));
        setTopupPhase('picking');
        return;
      }
      setTopupOrderId(checkout.orderId);
      const qrPayload = checkout.qrCode || checkout.approvalUrl || '';
      const dataUrl = await QRCode.toDataURL(qrPayload, { width: 180, margin: 1 });
      setTopupQrUrl(dataUrl);
      setTopupPhase('paying');

      stopPolling();
      pollTimerRef.current = setInterval(async () => {
        try {
          const ordersRes = await window.electron?.mePoints?.getTopupOrders?.();
          const matched = ordersRes?.orders?.find((o) => o.orderId === checkout.orderId);
          const status = String(matched?.status ?? '').toLowerCase();
          if (status === 'confirmed' || status === 'credited' || status === 'paid' || status === 'success') {
            stopPolling();
            setTopupPhase('credited');
            await refreshBalance();
          }
        } catch {
          // Retry on next 4s tick
        }
      }, POLL_INTERVAL_MS);
    } catch (err) {
      setTopupError(err instanceof Error ? err.message : String(err));
      setTopupPhase('picking');
    }
  }, [selectedPackageId, gateway, packages, stopPolling, refreshBalance]);

  const handleConfirmBuy = useCallback(async () => {
    if (!target || submitting) return;

    if (isContractMode && contractTarget) {
      if (effectiveHighFee && !allowHighFee) {
        setSubmitError(
          ct(
            'High platform fee (>10%) detected on this listing. Check the acknowledgment box to proceed.',
            '检测到该挂单包含高于 10% 的平台手续费，请勾选风险确认后再继续。',
          ),
        );
        return;
      }
      setSubmitting(true);
      setSubmitError('');
      setRaceRefundNotice('');
      try {
        if (window.electron?.goodsTrade?.buyWithContract) {
          const res = await window.electron.goodsTrade.buyWithContract({
            metabotId: buyerMetabotId,
            itemPinId: target.itemPinId,
            ...(contractPreview?.listingOutpoint || contractTarget.listingOutpoint
              ? { listingOutpoint: contractPreview?.listingOutpoint || contractTarget.listingOutpoint }
              : {}),
            ...(allowHighFee ? { allowHighFee: true } : {}),
          });
          if (!res.success) {
            setSubmitError(res.error || ct('On-chain contract swap failed', '链上合约购买失败'));
            return;
          }
          invalidateNftCardHealKey(target.itemPinId);
          if (res.result?.status === 'race_refunded') {
            setRaceRefundNotice(
              ct(
                `Another buyer settled this NFT first. Your FT deposit was automatically refunded (Refund Tx: ${res.result.refundTxId || 'confirmed'}).`,
                `该藏品已被其他买家抢先成交，你锁入临时托管的 FT 代币已全额自动原路退回（退款 Tx: ${res.result.refundTxId || '已广播'}）。`,
              ),
            );
            return;
          }
          const txId = res.result?.txId || '';
          onOrderSubmitted?.({
            orderId: txId ? `contract_${txId.slice(0, 10)}` : `contract_${Date.now().toString(36)}`,
            itemPinId: target.itemPinId,
            status: 'SETTLED',
            amountMilli: 0,
            priceDisplay: contractPriceDisplay,
            sellerAddress: res.result?.sellerAddress || target.sellerAddress,
            deliveryTxId: txId || undefined,
          });
          onClose();
          return;
        }
        const draft = ct(
          `Buy digital item ${target.itemPinId} via on-chain smart contract using mrc721_buy (${contractPriceDisplay}).`,
          `请调用 mrc721_buy 通过链上智能合约原子交割购买数字藏品 ${target.itemPinId}（价格 ${contractPriceDisplay}）。`,
        );
        window.dispatchEvent(new CustomEvent('cowork:newChatWithDraft', { detail: { text: draft } }));
        onClose();
        return;
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (isTokenMode && activePaymentAssetKey) {
      const amountText = selectedToken?.amountDisplay?.trim();
      const maxTokenArg = amountText || '0';
      const symbolLabel = selectedToken?.symbol ? `$${selectedToken.symbol}` : activePaymentAssetKey;
      const sellerRef = target.sellerAddress || target.sellerGlobalMetaId || '';
      const draft = ct(
        `Buy digital item ${target.itemPinId} with token using goods_buy_with_token (asset_key=${activePaymentAssetKey}${amountText ? `, max_token_amount=${maxTokenArg}` : ''}${sellerRef ? `, seller=${sellerRef}` : ''}). Payment token: ${amountText ? `${amountText} ` : ''}${symbolLabel}.`,
        `请调用 goods_buy_with_token 使用代币购买数字商品 ${target.itemPinId}（asset_key=${activePaymentAssetKey}${amountText ? `，max_token_amount=${maxTokenArg}` : ''}${sellerRef ? `，卖家=${sellerRef}` : ''}），支付 ${amountText ? `${amountText} ` : ''}${symbolLabel}。`,
      );
      window.dispatchEvent(new CustomEvent('cowork:newChatWithDraft', { detail: { text: draft } }));
      onClose();
      return;
    }

    if (!hasSufficientBalance) return;
    setSubmitting(true);
    setSubmitError('');
    try {
      if (window.electron?.goodsTrade?.buyWithMe) {
        const res = await window.electron.goodsTrade.buyWithMe({
          metabotId: buyerMetabotId,
          itemPinId: target.itemPinId,
          amountMilli: target.priceMeMilli,
          ...(target.sellerAddress ? { sellerAddress: target.sellerAddress } : {}),
          sellerGlobalMetaId: target.sellerGlobalMetaId,
          ...(target.collectionPinId ? { collectionPinId: target.collectionPinId } : {}),
        });
        if (!res.success || !res.order) {
          setSubmitError(res.error || ct('Purchase failed', '下单失败'));
          return;
        }
        onOrderSubmitted?.(res.order);
        onClose();
      } else {
        const sellerRef = target.sellerAddress || target.sellerGlobalMetaId || '';
        const draft = ct(
          `Buy item ${target.itemPinId} using goods_buy_with_me for ${formatMeDisplay(target.priceMeMilli)}${sellerRef ? ` from seller ${sellerRef}` : ''}.`,
          `请调用 goods_buy_with_me 购买商品 ${target.itemPinId}，金额 ${formatMeDisplay(target.priceMeMilli)}${sellerRef ? `，卖家 ${sellerRef}` : ''}。`,
        );
        window.dispatchEvent(new CustomEvent('cowork:newChatWithDraft', { detail: { text: draft } }));
        onClose();
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }, [
    target,
    isContractMode,
    contractTarget,
    contractPreview,
    contractPriceDisplay,
    effectiveHighFee,
    allowHighFee,
    isTokenMode,
    activePaymentAssetKey,
    selectedToken,
    hasSufficientBalance,
    submitting,
    buyerMetabotId,
    onOrderSubmitted,
    onClose,
  ]);

  const selectedPkg = useMemo(
    () => packages.find((p) => p.packageId === selectedPackageId) ?? null,
    [packages, selectedPackageId],
  );

  if (!open || !target) return null;

  const modalTitle = isContractMode
    ? ct('Confirm On-Chain Contract Swap', '确认链上智能合约秒级购买')
    : isTokenMode
      ? ct('Confirm Token Purchase', '确认代币购买')
      : ct('Confirm ME Escrow Purchase', '确认 ME 担保购买');

  return (
    <div
      data-commerce-modal="goods-purchase-confirm"
      data-payment-asset-key={activePaymentAssetKey || undefined}
      data-contract-payment-type={contractTarget?.paymentType || undefined}
      className="fixed inset-0 z-[90] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={modalTitle}
      onClick={onClose}
    >
      <div
        className="w-[min(94vw,440px)] overflow-hidden rounded-2xl border border-claude-border bg-claude-surface shadow-2xl dark:border-claude-darkBorder dark:bg-claude-darkSurface"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-claude-border px-4 py-3 dark:border-claude-darkBorder">
          <div className="flex items-center gap-2">
            <ShieldCheckIcon className="h-5 w-5 text-claude-accent" />
            <h3 className="text-sm font-semibold text-claude-text dark:text-claude-darkText">
              {modalTitle}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={ct('Close', '关闭')}
            className="rounded-lg p-1 text-claude-textSecondary hover:bg-black/5 dark:text-claude-darkTextSecondary dark:hover:bg-white/10"
          >
            <XMarkIcon className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-4 text-xs">
          <div className="rounded-xl border border-claude-border/80 bg-black/[0.02] p-3 dark:border-claude-darkBorder/80 dark:bg-white/[0.02]">
            <div className="text-sm font-semibold text-claude-text dark:text-claude-darkText">
              {target.itemName || ct('Digital Item', '数字商品')}
            </div>
            {target.series && (
              <div className="mt-0.5 text-claude-textSecondary dark:text-claude-darkTextSecondary">
                {target.series}
              </div>
            )}
            <div className="mt-2 flex items-center justify-between border-t border-claude-border/60 pt-2 dark:border-claude-darkBorder/60">
              <span className="text-claude-textSecondary dark:text-claude-darkTextSecondary">
                {isContractMode
                  ? ct('Contract Instant Price', '链上合约一口价')
                  : isTokenMode
                    ? ct('Token Price', '代币价格')
                    : ct('Escrow Price', '担保交易价格')}
              </span>
              {isContractMode ? (
                <span className="text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                  {contractPriceDisplay}
                </span>
              ) : isTokenMode && selectedToken ? (
                <span className="text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                  {selectedToken.amountDisplay
                    ? `${selectedToken.amountDisplay} $${selectedToken.symbol}`
                    : `$${selectedToken.symbol}`}
                </span>
              ) : (
                <span className="text-sm font-semibold text-claude-accent">
                  {formatMeDisplay(requiredMilli)}
                  {target.priceCnyCents != null && target.priceCnyCents > 0 && (
                    <span className="ml-1.5 text-xs font-normal text-claude-textSecondary dark:text-claude-darkTextSecondary">
                      ({formatCnyDisplay(target.priceCnyCents)})
                    </span>
                  )}
                </span>
              )}
            </div>
            {isTokenMode && (
              <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-claude-textSecondary dark:text-claude-darkTextSecondary">
                <span>{ct('Asset ID', '资产标识')}</span>
                <span className="truncate font-mono" data-token-asset-key={activePaymentAssetKey}>
                  {activePaymentAssetKey}
                </span>
              </div>
            )}
            <div className="mt-1 flex items-center justify-between text-[11px] text-claude-textSecondary dark:text-claude-darkTextSecondary">
              <span>{ct('Seller', '卖方')}</span>
              <span className="truncate font-mono">
                {target.sellerName ? `${target.sellerName} · ` : ''}
                {target.sellerAddress
                  ? `${target.sellerAddress.slice(0, 8)}…${target.sellerAddress.slice(-6)}`
                  : (target.sellerGlobalMetaId || ct('Verified on-chain owner', '链上实时持有人'))}
              </span>
            </div>
          </div>

          {isContractMode ? (
            <div
              data-contract-settlement-info="true"
              className="space-y-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-emerald-800 dark:text-emerald-300"
            >
              <div className="font-semibold">
                {contractTarget?.paymentType === 'ft'
                  ? ct('⚡ MetaContract Atomic Swap (MVC FT <-> MRC-721)', '⚡ 链上智能合约原子互换（MVC 代币秒交割）')
                  : ct('⚡ MetaContract Covenant Swap (SPACE <-> MRC-721)', '⚡ 链上智能合约原子交割（卖家离线亦可秒成交）')}
              </div>
              <div className="text-[11px] opacity-90">
                {contractTarget?.paymentType === 'ft'
                  ? ct(
                      '4-input 0-sig covenant settlement verified locally before broadcast. If raced by another buyer, your FT deposit auto-refunds immediately.',
                      '广播前本地完成 4 输入契约脚本验算；若遇他人并发抢单，FT 存款自动触发链上全额原路退回。',
                    )
                  : ct(
                      'Single-transaction trustless settlement: your payment and the NFT ownership transfer execute in the exact same MVC transaction.',
                      '单笔交易无信任原子交割：SPACE 货款支付与 NFT 藏品过户在同一笔 MVC 链上交易内同时完成。',
                    )}
              </div>
              {(loadingContractPreview || contractPreview) && (
                <div className="border-t border-emerald-500/20 pt-2 text-[11px]">
                  <div className="flex items-center justify-between">
                    <span>{ct('Your Wallet Balance', '当前钱包可用余额')}</span>
                    <span className="font-mono font-semibold">
                      {loadingContractPreview
                        ? ct('Checking…', '核验中…')
                        : contractTarget?.paymentType === 'ft'
                          ? `${contractPreview?.ftBalanceDisplay ?? '—'} $${contractPreview?.tokenSymbol || contractTarget.tokenSymbol || 'FT'} · ${contractPreview?.spaceBalanceDisplay ?? '—'} SPACE`
                          : `${contractPreview?.spaceBalanceDisplay ?? '—'} SPACE`}
                    </span>
                  </div>
                </div>
              )}
              {effectiveHighFee && (
                <label className="mt-1 flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/15 p-2 text-[11px] text-amber-900 dark:text-amber-200">
                  <input
                    type="checkbox"
                    checked={allowHighFee}
                    onChange={(e) => setAllowHighFee(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>
                    {ct(
                      'Warning: This listing carries a platform fee above 10%. Check to confirm you still wish to buy at the total price shown above.',
                      '风险提示：该合约挂单附加了高于 10% 的平台费，勾选确认你仍同意按上方总价成交。',
                    )}
                  </span>
                </label>
              )}
            </div>
          ) : isTokenMode ? (
            <div
              data-token-settlement-info="true"
              className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-emerald-800 dark:text-emerald-300"
            >
              <div className="font-semibold">
                {selectedToken?.chain === 'mvc'
                  ? ct('Same-Chain Atomic Swap (MVC FT <-> MRC-721)', '同链单笔原子互换（一手交币一手交货）')
                  : ct('5-Min Exclusive Lock + Verified Auto-Delivery', '5 分钟排他锁 + 链上验资自动发货')}
              </div>
              <div className="mt-1 text-[11px] opacity-90">
                {ct(
                  'Your TwinBot will verify exact asset identity and seller online lock before asking for your final signing confirmation.',
                  '你的 TwinBot 将核对完整资产标识与卖家在线锁单后再执行转账，付款前仍有最终确认。',
                )}
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-claude-border/80 p-3 dark:border-claude-darkBorder/80">
              <div className="flex items-center justify-between">
                <span className="text-claude-textSecondary dark:text-claude-darkTextSecondary">
                  {ct('Trade-Eligible ME Balance', '可用于商品交易的持久化 ME')}
                </span>
                <span className="font-semibold text-claude-text dark:text-claude-darkText">
                  {loadingBalance ? ct('Checking…', '查询中…') : formatMeDisplay(tradeSpendableMilli)}
                </span>
              </div>
              {weeklyRemainingMilli > 0 && (
                <div className="mt-1 text-[11px] text-claude-textSecondary dark:text-claude-darkTextSecondary">
                  {ct(
                    `Note: weekly allowance (${formatMeDisplay(weeklyRemainingMilli)}) cannot be spent on digital goods escrow.`,
                    `提示：每周赠送额度（${formatMeDisplay(weeklyRemainingMilli)}）不可用于数字商品担保购买。`,
                  )}
                </div>
              )}
              {balanceError && (
                <div className="mt-1.5 text-[11px] text-rose-600 dark:text-rose-400">{balanceError}</div>
              )}
            </div>
          )}

          {!isContractMode && !isTokenMode && !loadingBalance && !hasSufficientBalance && (
            <div
              data-insufficient-me="true"
              className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-amber-800 dark:text-amber-300"
            >
              <div className="flex items-start gap-2">
                <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="flex-1">
                  <div className="font-semibold">
                    {ct(
                      `Insufficient persistent ME (short by ${formatMeDisplay(shortfallMilli)})`,
                      `持久化 ME 余额不足（还差 ${formatMeDisplay(shortfallMilli)}）`,
                    )}
                  </div>
                  {topupPhase === 'idle' && (
                    <button
                      type="button"
                      data-action="open-inline-topup"
                      onClick={openInlineTopup}
                      className="mt-2 rounded-lg bg-amber-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-700"
                    >
                      {ct('Top Up ME & Continue', '立即充值 ME 并继续')}
                    </button>
                  )}
                </div>
              </div>

              {topupPhase !== 'idle' && (
                <div className="mt-3 space-y-2 border-t border-amber-500/30 pt-2.5">
                  {topupPhase === 'credited' ? (
                    <div className="flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-400">
                      <CheckCircleIcon className="h-4 w-4" />
                      {ct('Top-up credited! You can now confirm your purchase.', '充值已到账！现在可以点击下方确认下单。')}
                    </div>
                  ) : topupPhase === 'paying' && topupQrUrl ? (
                    <div className="flex flex-col items-center gap-2 py-1 text-center">
                      <img
                        src={topupQrUrl}
                        alt="ME Topup QR"
                        className="h-36 w-36 rounded-lg border border-black/10 bg-white p-1"
                      />
                      <div className="text-[11px]">
                        {ct('Scan to pay · Order ', '扫码支付 · 订单 ')}
                        <span className="font-mono">{topupOrderId}</span>
                        {selectedPkg ? ` (¥${selectedPkg.priceCny})` : ''}
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="grid grid-cols-2 gap-1.5">
                        {packages.map((pkg) => (
                          <button
                            key={pkg.packageId}
                            type="button"
                            onClick={() => setSelectedPackageId(pkg.packageId)}
                            className={`rounded-lg border px-2 py-1.5 text-left transition ${
                              selectedPackageId === pkg.packageId
                                ? 'border-amber-600 bg-amber-500/20 font-semibold'
                                : 'border-amber-500/30 bg-white/50 dark:bg-black/20'
                            }`}
                          >
                            <div>{formatMeDisplay(pkg.meMilli ?? 0)}</div>
                            <div className="text-[11px] opacity-80">¥{pkg.priceCny}</div>
                          </button>
                        ))}
                      </div>
                      <div className="flex items-center justify-between gap-2 pt-1">
                        <div className="flex gap-1">
                          {(['alipay', 'paypal'] as const).map((gw) => (
                            <button
                              key={gw}
                              type="button"
                              onClick={() => setGateway(gw)}
                              className={`rounded-md px-2 py-0.5 text-[11px] ${
                                gateway === gw ? 'bg-amber-600 text-white' : 'bg-black/5 dark:bg-white/10'
                              }`}
                            >
                              {gw === 'alipay' ? ct('Alipay', '支付宝') : 'PayPal'}
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          disabled={!selectedPackageId || topupPhase === 'creating'}
                          onClick={startTopupOrder}
                          className="rounded-lg bg-amber-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-50"
                        >
                          {topupPhase === 'creating' ? ct('Creating…', '创建中…') : ct('Show QR', '生成收款码')}
                        </button>
                      </div>
                    </>
                  )}
                  {topupError && (
                    <div className="text-[11px] text-rose-600 dark:text-rose-400">{topupError}</div>
                  )}
                </div>
              )}
            </div>
          )}

          {raceRefundNotice && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200">
              {raceRefundNotice}
            </div>
          )}

          {submitError && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-600 dark:text-rose-400">
              {submitError}
            </div>
          )}

          <div className="text-[11px] text-claude-textSecondary dark:text-claude-darkTextSecondary">
            {isContractMode
              ? ct(
                  'On-chain MetaContract execution transfers the NFT directly to your MetaBot wallet in 0-conf.',
                  '链上智能合约将在单笔交易内完成付款与藏品过户，零等待直达你的 MetaBot 钱包。',
                )
              : isTokenMode
                ? ct(
                    'Confirming opens a pre-filled token swap instruction for your TwinBot.',
                    '点击下方按钮将为你唤起 TwinBot 执行代币换物安全结算流程。',
                  )
                : ct(
                    'Funds are locked in ME official escrow and released only after on-chain NFT transfer verification. Auto-refunds if undelivered within 15 minutes.',
                    '资金由官方 ME 担保冻结，链上验真藏品过户后自动放款；若 15 分钟未发货将全额自动退回。',
                  )}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-claude-border px-4 py-3 dark:border-claude-darkBorder">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-claude-border px-3 py-1.5 text-xs text-claude-text hover:bg-black/5 dark:border-claude-darkBorder dark:text-claude-darkText dark:hover:bg-white/10"
          >
            {ct('Cancel', '取消')}
          </button>
          <button
            type="button"
            data-action="confirm-me-purchase"
            disabled={
              submitting ||
              (isContractMode
                ? Boolean(contractInactive || loadingContractPreview || (effectiveHighFee && !allowHighFee))
                : !isTokenMode && (!hasSufficientBalance || loadingBalance))
            }
            onClick={handleConfirmBuy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-claude-accent px-3.5 py-1.5 text-xs font-medium text-claude-accentInk hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting
              ? ct('Settling on-chain…', '链上交割中…')
              : isContractMode
                ? ct(`⚡ Buy Now · ${contractPriceDisplay}`, `⚡ 立即合约交割 · ${contractPriceDisplay}`)
                : isTokenMode
                  ? ct(
                      `Pay ${selectedToken?.amountDisplay ? `${selectedToken.amountDisplay} ` : ''}$${selectedToken?.symbol || 'TOKEN'}`,
                      `支付 ${selectedToken?.amountDisplay ? `${selectedToken.amountDisplay} ` : ''}$${selectedToken?.symbol || 'TOKEN'}`,
                    )
                  : ct(`Confirm & Freeze ${formatMeDisplay(requiredMilli)}`, `确认冻结 ${formatMeDisplay(requiredMilli)}`)}
          </button>
        </div>
      </div>
    </div>
  );
};

export default GoodsPurchaseConfirmModal;
