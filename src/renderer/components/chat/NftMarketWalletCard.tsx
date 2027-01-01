import React, { useState } from 'react';
import type { NftMarketWalletCardData, NftMarketWalletDepositCardRow, NftMarketWalletListingCardRow } from './nftMarketCardSyntax';
import { CopyShortHashButton, dispatchSuiteComposerDraft, TK_BTN_SECONDARY, TK_CARD_SHELL, TK_CHIP_BTN } from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';
import { NftMarketBadge, NftMarketThumb } from './nftMarketCardUi';

export interface NftMarketWalletCardProps {
  data: NftMarketWalletCardData;
  /** Disable 1-click IPC / composer mutations on untrusted or read-only surfaces. */
  disableDirectActions?: boolean;
}

const DEFAULT_ROWS = 12;
const MAX_DEPOSITS = 8;

function sectionTitle(en: string, zh: string, count: number): React.ReactElement {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-[10.5px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">{ct(en, zh)}</span>
      <span className="font-mono text-[10.5px] font-semibold text-[#5b6472] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">{count}</span>
    </div>
  );
}

const NftMarketWalletCard: React.FC<NftMarketWalletCardProps> = ({
  data,
  disableDirectActions = false,
}) => {
  const [cancelledOutpoints, setCancelledOutpoints] = useState<Set<string>>(() => new Set());
  const [refundedContracts, setRefundedContracts] = useState<Set<string>>(() => new Set());
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [showAllOwned, setShowAllOwned] = useState(false);

  const actionsDisabled = disableDirectActions || data.readOnly === true;
  const allOwned = data.owned ?? [];
  const owned = showAllOwned ? allOwned : allOwned.slice(0, DEFAULT_ROWS);
  const listings = (data.listings ?? []).filter((row) => !cancelledOutpoints.has(row.outpoint)).slice(0, 30);
  const deposits = (data.deposits ?? []).slice(0, MAX_DEPOSITS);

  const cancelPrompt = (row: NftMarketWalletListingCardRow): string =>
    ct(`Cancel my NFT market listing of ${row.collectionName} #${row.tokenIndex} (${row.outpoint}).`, `撤销我在 NFT 市场的挂单 ${row.collectionName} #${row.tokenIndex}（${row.outpoint}）。`);
  const repricePrompt = (row: NftMarketWalletListingCardRow): string =>
    ct(`Reprice my NFT market listing of ${row.collectionName} #${row.tokenIndex} (${row.outpoint}) to `, `修改我在 NFT 市场的挂单 ${row.collectionName} #${row.tokenIndex}（${row.outpoint}）价格为 `);
  const refundPrompt = (row: NftMarketWalletDepositCardRow): string =>
    ct(`Refund my stranded NFT market deposit ${row.contractTxid}:${row.contractVout}.`, `取回我滞留在 NFT 市场的托管存款 ${row.contractTxid}:${row.contractVout}。`);

  const handleCancel = async (row: NftMarketWalletListingCardRow) => {
    if (actionsDisabled) return;
    const api = window.electron?.nftMarket?.cancelListing;
    if (!api) {
      dispatchSuiteComposerDraft(cancelPrompt(row));
      return;
    }
    setBusyKey(`cancel:${row.outpoint}`);
    setActionMsg(null);
    try {
      const res = await api({
        ...(data.metabotId != null ? { metabotId: data.metabotId } : {}),
        outpoint: row.outpoint,
      });
      if (res.ok) {
        setCancelledOutpoints((prev) => new Set([...prev, row.outpoint]));
        setActionMsg({ ok: true, text: ct(`Cancelled listing for #${row.tokenIndex}.`, `已撤销 #${row.tokenIndex} 的挂单。`) });
      } else {
        setActionMsg({ ok: false, text: res.error || ct('Cancel failed.', '撤单失败。') });
      }
    } catch (err) {
      setActionMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  };

  const handleRefund = async (row: NftMarketWalletDepositCardRow) => {
    if (actionsDisabled) return;
    const api = window.electron?.nftMarket?.refundDeposit;
    if (!api) {
      dispatchSuiteComposerDraft(refundPrompt(row));
      return;
    }
    const key = `${row.contractTxid}:${row.contractVout}`;
    setBusyKey(`refund:${key}`);
    setActionMsg(null);
    try {
      const res = await api({
        ...(data.metabotId != null ? { metabotId: data.metabotId } : {}),
        contractTxid: row.contractTxid,
        tokenTxid: row.tokenTxid,
      });
      if (res.ok) {
        setRefundedContracts((prev) => new Set([...prev, key]));
        setActionMsg({ ok: true, text: ct(`Reclaimed ${row.amount} ${row.currencySymbol}.`, `已取回 ${row.amount} ${row.currencySymbol}。`) });
      } else {
        setActionMsg({ ok: false, text: res.error || ct('Refund failed.', '取回失败。') });
      }
    } catch (err) {
      setActionMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div data-nft-market-card="wallet" className={TK_CARD_SHELL}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <NftMarketThumb name="NFT" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[14.5px] font-bold tracking-[-0.02em]">
                {data.readOnly ? ct('NFT Market Wallet', 'NFT 市场钱包') : ct('My NFT Market', '我的 NFT 市场')}
              </span>
              <NftMarketBadge />
            </div>
            <div className="mt-[2px] flex items-center gap-1 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
              {data.botName ? <span className="truncate">{data.botName} ·</span> : null}
              <CopyShortHashButton value={data.address} />
            </div>
          </div>
        </div>
        {data.collection ? (
          <span className="shrink-0 max-w-[120px] truncate rounded-full bg-[#f2f4f7] px-2 py-0.5 text-[10.5px] font-semibold text-[#5b6472] dark:bg-white/[0.06] dark:text-[#9aa3b2]">
            {data.collection.name}
          </span>
        ) : null}
      </div>

      {actionMsg && (
        <div
          className={`mt-[8px] rounded-[9px] px-2.5 py-1.5 text-[11px] font-medium ${
            actionMsg.ok
              ? 'bg-[#0f9d68]/[0.12] text-[#0f9d68] dark:bg-[#34d399]/[0.14] dark:text-[#34d399]'
              : 'bg-rose-500/10 text-rose-600 dark:text-rose-400'
          }`}
        >
          {actionMsg.text}
        </div>
      )}

      {/* Live listings */}
      <div className="mt-[10px]">
        {sectionTitle('Live listings', '我的挂单', listings.length)}
        {listings.length === 0 ? (
          <div className="mt-[4px] rounded-[10px] bg-[#f2f4f7] px-3 py-2 text-center text-[11.5px] text-[#5b6472] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
            {ct('Nothing listed for sale right now.', '当前没有在售挂单。')}
          </div>
        ) : (
          <div className="mt-[4px] space-y-[4px] [font-variant-numeric:tabular-nums]">
            {listings.map((row) => (
              <div
                key={row.outpoint}
                className="flex items-center justify-between gap-2 rounded-[10px] bg-[#f2f4f7] px-[8px] py-[6px] dark:bg-white/[0.045]"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <NftMarketThumb imageUrl={row.imageUrl} name={row.name} zoomable className="h-[32px] w-[32px] rounded-[9px]" />
                  <div className="min-w-0">
                    <div className="truncate text-[12px] font-semibold text-[#1f2329] dark:text-[#f4f5f8]">
                      {row.collectionName} #{row.tokenIndex}
                    </div>
                    <div className="font-mono text-[11px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                      {row.price} <span className="text-[9.5px] font-semibold text-[#5b6472] dark:text-[#9aa3b2]">{row.currencySymbol}</span>
                    </div>
                  </div>
                </div>
                {!actionsDisabled && (
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      className={TK_CHIP_BTN}
                      onClick={() => dispatchSuiteComposerDraft(repricePrompt(row))}
                    >
                      {ct('Reprice', '改价')}
                    </button>
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      className={TK_BTN_SECONDARY}
                      onClick={() => void handleCancel(row)}
                    >
                      {busyKey === `cancel:${row.outpoint}` ? ct('…', '…') : ct('Cancel', '撤单')}
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Deposits */}
      {deposits.length > 0 && (
        <div className="mt-[10px]">
          {sectionTitle('FT buy deposits', 'FT 托管存款', data.deposits.length)}
          <div className="mt-[4px] space-y-[4px] [font-variant-numeric:tabular-nums]">
            {deposits.map((row) => {
              const key = `${row.contractTxid}:${row.contractVout}`;
              const reclaimed = refundedContracts.has(key);
              return (
                <div
                  key={key}
                  className="flex items-center justify-between gap-2 rounded-[10px] bg-[#f2f4f7] px-[8px] py-[6px] dark:bg-white/[0.045]"
                >
                  <div className="min-w-0">
                    <div className="font-mono text-[12px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                      {row.amount} <span className="text-[9.5px] font-semibold text-[#5b6472] dark:text-[#9aa3b2]">{row.currencySymbol}</span>
                    </div>
                    <div className="mt-[1px] flex items-center gap-1 text-[10px] text-[#5b6472] dark:text-[#9aa3b2]">
                      <CopyShortHashButton value={key} />
                      <span
                        className={`rounded-[5px] px-[5px] py-[1px] text-[9.5px] font-semibold ${
                          reclaimed
                            ? 'bg-[#0f9d68]/[0.12] text-[#0f9d68] dark:bg-[#34d399]/[0.14] dark:text-[#34d399]'
                            : row.refundable
                              ? 'bg-[#b45309]/[0.12] text-[#b45309] dark:bg-[#fbbf24]/[0.14] dark:text-[#fbbf24]'
                              : 'bg-slate-900/[0.06] text-[#5b6472] dark:bg-white/[0.08] dark:text-[#9aa3b2]'
                        }`}
                      >
                        {reclaimed ? ct('reclaimed', '已取回') : row.refundable ? ct('refundable', '可退回') : ct('not refundable', '不可退')}
                      </span>
                    </div>
                  </div>
                  {!actionsDisabled && row.refundable && !reclaimed && (
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      className={TK_BTN_SECONDARY}
                      onClick={() => void handleRefund(row)}
                    >
                      {busyKey === `refund:${key}` ? ct('…', '…') : ct('Refund', '取回')}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* NFTs held */}
      <div className="mt-[10px]">
        {sectionTitle('NFTs held', '持有的 NFT', allOwned.length)}
        {owned.length === 0 ? (
          <div className="mt-[4px] rounded-[10px] bg-[#f2f4f7] px-3 py-2 text-center text-[11.5px] text-[#5b6472] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
            {ct('The market does not show any NFT held by this wallet.', '市场未显示该钱包持有的 NFT。')}
          </div>
        ) : (
          <>
            <div className="mt-[4px] grid grid-cols-2 gap-[6px] [font-variant-numeric:tabular-nums]">
              {owned.map((item) => (
                actionsDisabled ? (
                  <div
                    key={`${item.genesis}:${item.tokenIndex}`}
                    className="group flex min-w-0 items-center gap-2 rounded-[10px] bg-[#f2f4f7] px-[8px] py-[6px] text-left dark:bg-white/[0.045]"
                  >
                    <NftMarketThumb imageUrl={item.imageUrl} name={item.name} zoomable className="h-[32px] w-[32px] rounded-[9px]" />
                    <div className="min-w-0">
                      <div className="truncate text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">{item.collectionName}</div>
                      <div className="truncate text-[12px] font-semibold text-[#1f2329] dark:text-[#f4f5f8]">
                        #{item.tokenIndex}
                        {item.name && item.name !== `#${item.tokenIndex}` ? (
                          <span className="font-normal text-[#5b6472] dark:text-[#9aa3b2]"> {item.name}</span>
                        ) : null}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div
                    key={`${item.genesis}:${item.tokenIndex}`}
                    role="button"
                    tabIndex={0}
                    onClick={(e) => {
                      const interactive = (e.target as HTMLElement | null)?.closest('button, a, input, [role="button"]');
                      if (interactive && interactive !== e.currentTarget) return;
                      dispatchSuiteComposerDraft(
                        ct(`List my ${item.collectionName} #${item.tokenIndex} for sale on the NFT market.`, `把我的 ${item.collectionName} #${item.tokenIndex} 挂到 NFT 市场出售。`),
                      );
                    }}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        dispatchSuiteComposerDraft(
                          ct(`List my ${item.collectionName} #${item.tokenIndex} for sale on the NFT market.`, `把我的 ${item.collectionName} #${item.tokenIndex} 挂到 NFT 市场出售。`),
                        );
                      }
                    }}
                    className="group flex min-w-0 cursor-pointer items-center gap-2 rounded-[10px] bg-[#f2f4f7] px-[8px] py-[6px] text-left transition hover:bg-[#e8ecf2] active:scale-[0.99] dark:bg-white/[0.045] dark:hover:bg-white/[0.075]"
                  >
                    <NftMarketThumb imageUrl={item.imageUrl} name={item.name} zoomable className="h-[32px] w-[32px] rounded-[9px]" />
                    <div className="min-w-0">
                      <div className="truncate text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">{item.collectionName}</div>
                      <div className="truncate text-[12px] font-semibold text-[#1f2329] dark:text-[#f4f5f8]">
                        #{item.tokenIndex}
                        {item.name && item.name !== `#${item.tokenIndex}` ? (
                          <span className="font-normal text-[#5b6472] dark:text-[#9aa3b2]"> {item.name}</span>
                        ) : null}
                      </div>
                    </div>
                  </div>
                )
              ))}
            </div>
            {allOwned.length > DEFAULT_ROWS && (
              <div className="mt-[6px] text-center">
                <button type="button" className={TK_CHIP_BTN} onClick={() => setShowAllOwned((v) => !v)}>
                  {showAllOwned
                    ? ct('Show fewer', '收起')
                    : ct(`Show all ${allOwned.length} NFTs`, `展开全部 ${allOwned.length} 件 NFT`)}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {!actionsDisabled && (
        <div className="mt-[10px] flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className={TK_CHIP_BTN}
            onClick={() => dispatchSuiteComposerDraft(ct('Refresh my NFT market wallet.', '刷新我的 NFT 市场钱包。'))}
          >
            {ct('Refresh', '刷新')}
          </button>
          <button
            type="button"
            className={TK_CHIP_BTN}
            onClick={() => dispatchSuiteComposerDraft(ct('Show the NFT market collections.', '查看 NFT 市场的合集。'))}
          >
            {ct('Browse market', '逛市场')}
          </button>
        </div>
      )}
    </div>
  );
};

export default NftMarketWalletCard;
