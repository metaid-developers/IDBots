/**
 * Shared pieces of the metaid.market NFT market cards: the NFT / collection
 * thumbnail and the market badge. Cards only fill the composer with a
 * follow-up prompt — every trade still goes through its host tool and the
 * owner's confirmation.
 */
import React from 'react';
import { ct } from '../commerce/commerceTradeI18n';

/** An NFT or collection image with an initials fallback when it cannot load. */
export const NftMarketThumb: React.FC<{
  imageUrl?: string;
  name: string;
  className?: string;
}> = ({ imageUrl, name, className }) => {
  const [failed, setFailed] = React.useState(false);
  const initial = (name.replace(/^#+/, '').trim().charAt(0) || 'N').toUpperCase();
  return (
    <div
      className={`grid shrink-0 place-items-center overflow-hidden bg-gradient-to-br from-[#0ea5e9]/[0.22] via-[#8b5cf6]/[0.14] to-[#ffdc51]/[0.22] ${className || 'h-[38px] w-[38px] rounded-[10px]'}`}
    >
      {imageUrl && !failed ? (
        <img
          src={imageUrl}
          alt={name}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      ) : (
        <span className="text-[14px] font-extrabold text-[#0369a1] dark:text-[#7dd3fc]">{initial}</span>
      )}
    </div>
  );
};

/** `metaid.market · NFT v3` tag shown in every card header. */
export const NftMarketBadge: React.FC<{ extra?: string }> = ({ extra }) => (
  <span className="inline-flex items-center whitespace-nowrap rounded-[6px] border border-[#8b5cf6]/30 bg-[#8b5cf6]/[0.12] px-[6px] py-[1.5px] text-[10px] font-semibold text-[#6d28d9] dark:border-[#a78bfa]/30 dark:bg-[#a78bfa]/[0.14] dark:text-[#a78bfa]">
    {extra ? `metaid.market · ${extra}` : 'metaid.market · NFT'}
  </span>
);

export function nftMarketTime(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return '';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return '';
  }
}

export function nftMarketSortLabel(sort?: string): string {
  if (sort === 'price_asc') return ct('cheapest first', '价格从低到高');
  if (sort === 'price_desc') return ct('priciest first', '价格从高到低');
  if (sort === 'token_asc') return ct('token # up', '编号升序');
  if (sort === 'token_desc') return ct('token # down', '编号降序');
  if (sort === 'newest') return ct('newest', '最新');
  return '';
}
