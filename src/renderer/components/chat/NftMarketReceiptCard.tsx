import React, { useState } from 'react';
import { ChevronDownIcon, ChevronUpIcon } from '@heroicons/react/24/outline';
import type { NftMarketReceiptCardData } from './nftMarketCardSyntax';
import { CopyShortHashButton, TK_BENTO_CELL, TK_CARD_SHELL, TK_INSET_BOX } from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';
import { NftMarketBadge, NftMarketThumb } from './nftMarketCardUi';

export interface NftMarketReceiptCardProps {
  data: NftMarketReceiptCardData;
}

function resolveReceiptTitle(data: NftMarketReceiptCardData): string {
  const head = data.collectionName
    ? `${data.collectionName}${data.tokenIndex !== undefined ? ` #${data.tokenIndex}` : ''}`
    : data.tokenIndex !== undefined
      ? `NFT #${data.tokenIndex}`
      : 'NFT';
  if (data.action === 'list') return ct(`Listed for Sale · ${head}`, `已挂单出售 · ${head}`);
  if (data.action === 'buy') return ct(`Purchased · ${head}`, `已购买 · ${head}`);
  if (data.action === 'cancel') return ct(`Listing Cancelled · ${head}`, `挂单已撤销 · ${head}`);
  if (data.action === 'draw') {
    return ct(`Drew ${data.drawCount ?? 1} · ${data.boxTitle || `Blind box #${data.boxId ?? ''}`}`, `盲盒抽取 ${data.drawCount ?? 1} 次 · ${data.boxTitle || `盲盒 #${data.boxId ?? ''}`}`);
  }
  return ct('FT Deposit Reclaimed', 'FT 托管存款已取回');
}

function resolveStatusPill(data: NftMarketReceiptCardData): string {
  if (data.action === 'draw' && data.drawStatus === 'delivery_pending') return ct('Delivering', '交付中');
  if (data.action === 'draw' && data.drawStatus === 'delivered') return ct('Delivered', '已交付');
  if (data.verified) return ct('Verified', '已校验广播');
  if (data.broadcasted !== false && data.txids.length > 0) return ct('Broadcasted', '已广播上链');
  return ct('Completed', '已完成');
}

const NftMarketReceiptCard: React.FC<NftMarketReceiptCardProps> = ({ data }) => {
  const [showTxids, setShowTxids] = useState(false);
  const txids = data.txids ?? [];
  const symbol = data.currencySymbol || '';

  const metrics: Array<{ label: string; value: string; accent?: boolean }> = [];
  if (data.action === 'list') {
    if (data.price) metrics.push({ label: ct('Ask', '要价'), value: `${data.price} ${symbol}`.trim() });
    if (data.buyerFee && Number(data.buyerFee) > 0) metrics.push({ label: ct('Buyer Platform Fee', '买家平台费'), value: `${data.buyerFee} ${symbol}`.trim() });
    if (data.total) metrics.push({ label: ct('Buyer Pays', '买家合计'), value: `${data.total} ${symbol}`.trim() });
  } else if (data.action === 'buy') {
    if (data.price) metrics.push({ label: ct('Ask', '要价'), value: `${data.price} ${symbol}`.trim() });
    if (data.buyerFee && Number(data.buyerFee) > 0) metrics.push({ label: ct('Platform Fee', '平台费'), value: `${data.buyerFee} ${symbol}`.trim() });
    if (data.total) metrics.push({ label: ct('Total Paid', '合计支付'), value: `${data.total} ${symbol}`.trim(), accent: true });
  } else if (data.action === 'cancel') {
    if (data.price) metrics.push({ label: ct('Former Ask', '原要价'), value: `${data.price} ${symbol}`.trim() });
    metrics.push({ label: ct('NFT', 'NFT'), value: ct('back in wallet', '已退回钱包'), accent: true });
  } else if (data.action === 'refund') {
    if (data.price) metrics.push({ label: ct('Reclaimed', '取回金额'), value: `${data.price} ${symbol}`.trim(), accent: true });
    if (data.kind) metrics.push({ label: ct('Deposit', '托管'), value: data.kind === 'ft' ? 'FT' : 'SPACE' });
  } else if (data.action === 'draw') {
    metrics.push({ label: ct('Draws', '抽取次数'), value: `${data.drawCount ?? 1}` });
    if (data.price) metrics.push({ label: ct('Per Draw', '每抽'), value: `${data.price} ${symbol}`.trim() });
    if (data.buyerFee) metrics.push({ label: ct('Fee Included', '含平台费'), value: `${data.buyerFee} ${symbol}`.trim() });
    if (data.total) metrics.push({ label: ct('Total Paid', '合计支付'), value: `${data.total} ${symbol}`.trim(), accent: true });
  }

  return (
    <div data-nft-market-card="receipt" data-nft-market-action={data.action} className={TK_CARD_SHELL}>
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          {data.imageUrl || data.nftName ? (
            <NftMarketThumb imageUrl={data.imageUrl} name={data.nftName || 'NFT'} />
          ) : (
            <div className="grid h-[34px] w-[34px] shrink-0 place-items-center rounded-[10px] bg-[#0f9d68]/[0.12] text-[15px] font-extrabold text-[#0f9d68] dark:bg-[#34d399]/[0.15] dark:text-[#34d399]">
              ✓
            </div>
          )}
          <div className="min-w-0">
            <div className="truncate text-[14px] font-bold tracking-[-0.02em]">{resolveReceiptTitle(data)}</div>
            <div className="mt-[2px] flex flex-wrap items-center gap-1.5 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
              <NftMarketBadge />
              {data.botName && <span className="truncate">· {data.botName}</span>}
            </div>
          </div>
        </div>

        <span className="shrink-0 rounded-full bg-[#0f9d68]/[0.12] px-2.5 py-0.5 text-[10.5px] font-semibold text-[#0f9d68] dark:bg-[#34d399]/[0.14] dark:text-[#34d399]">
          {resolveStatusPill(data)}
        </span>
      </div>

      {/* Metrics Bento */}
      {metrics.length > 0 && (
        <div className="mt-[10px] grid grid-cols-3 gap-[6px] [font-variant-numeric:tabular-nums]">
          {metrics.map((m) => (
            <div key={m.label} className={TK_BENTO_CELL}>
              <div className="text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">{m.label}</div>
              <div
                className={`mt-[2px] truncate font-mono text-[12.5px] font-bold ${
                  m.accent ? 'text-[#0f9d68] dark:text-[#34d399]' : 'text-[#1f2329] dark:text-[#f4f5f8]'
                }`}
              >
                {m.value}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* What the draws won */}
      {data.wonItems && data.wonItems.length > 0 && (
        <div className="mt-[10px]" data-nft-market-won={data.wonItems.length}>
          <div className="text-[10.5px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">
            {ct(`Won (${data.wonItems.length})`, `开出 (${data.wonItems.length})`)}
          </div>
          <div className="mt-[4px] grid grid-cols-4 gap-[6px]">
            {data.wonItems.slice(0, 8).map((item, index) => (
              <div key={`${item.tokenIndex ?? ''}-${index}`} className="min-w-0 rounded-[10px] bg-[#f2f4f7] p-[4px] dark:bg-white/[0.045]">
                <NftMarketThumb imageUrl={item.imageUrl} name={item.name || `#${item.tokenIndex ?? ''}`} zoomable className="aspect-square w-full rounded-[8px]" />
                <div className="mt-[3px] truncate text-center text-[10px] font-semibold text-[#1f2329] dark:text-[#f4f5f8]">
                  {item.name || `#${item.tokenIndex ?? '?'}`}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Outpoints / Wallet / TxIDs */}
      <div
        className={`mt-[8px] divide-y divide-slate-900/[0.06] dark:divide-white/[0.06] ${TK_INSET_BOX} [font-variant-numeric:tabular-nums]`}
      >
        <div className="flex items-center justify-between gap-2 pb-[5px] text-[11px]">
          <span className="text-[#5b6472] dark:text-[#9aa3b2]">{ct('Wallet', '钱包地址')}</span>
          <CopyShortHashButton value={data.address} />
        </div>

        {data.action === 'draw' && (
          <div className="flex items-center justify-between gap-2 py-[5px] text-[11px]">
            <span className="text-[#5b6472] dark:text-[#9aa3b2]">{ct('Blind box', '盲盒')}</span>
            <span className="truncate text-[#1f2329] dark:text-[#f4f5f8]">{data.boxTitle || `#${data.boxId ?? ''}`}</span>
          </div>
        )}

        {data.orderId && (
          <div className="flex items-center justify-between gap-2 py-[5px] text-[11px]">
            <span className="text-[#5b6472] dark:text-[#9aa3b2]">{ct('Draw order', '抽取订单')}</span>
            <CopyShortHashButton value={data.orderId} />
          </div>
        )}

        {data.listingOutpoint && (
          <div className="flex items-center justify-between gap-2 py-[5px] text-[11px]">
            <span className="text-[#5b6472] dark:text-[#9aa3b2]">{ct('Listing', '挂单输出')}</span>
            <CopyShortHashButton value={data.listingOutpoint} />
          </div>
        )}

        {data.deposit && (
          <div className="flex items-center justify-between gap-2 py-[5px] text-[11px]">
            <span className="text-[#5b6472] dark:text-[#9aa3b2]">{ct('Deposit', '托管合约')}</span>
            <CopyShortHashButton value={`${data.deposit.contractTxid}:${data.deposit.contractVout}`} />
          </div>
        )}

        {txids.length > 0 && (
          <div className="pt-[5px]">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <button
                type="button"
                onClick={() => setShowTxids((v) => !v)}
                className="inline-flex items-center gap-1 text-[#5b6472] hover:text-[#1f2329] dark:text-[#9aa3b2] dark:hover:text-[#f4f5f8]"
              >
                {showTxids ? <ChevronUpIcon className="h-3.5 w-3.5" /> : <ChevronDownIcon className="h-3.5 w-3.5" />}
                <span>{ct(`On-chain TxID (${txids.length})`, `链上交易哈希 (${txids.length})`)}</span>
              </button>
              <CopyShortHashButton value={txids[0]} />
            </div>

            {showTxids && (
              <ul className="mt-1.5 space-y-1 border-t border-slate-900/[0.06] pt-1.5 font-mono text-[10px] text-[#5b6472] dark:border-white/[0.06] dark:text-[#9aa3b2]">
                {txids.map((txid) => (
                  <li key={txid} className="truncate">
                    {txid}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {data.note && (
        <div className="mt-[7px] text-[11px] leading-[1.4] text-[#5b6472] dark:text-[#9aa3b2]">{data.note}</div>
      )}
    </div>
  );
};

export default NftMarketReceiptCard;
