/**
 * Shared pieces of the metaid.market NFT market cards: the NFT / collection
 * thumbnail and the market badge. Cards only fill the composer with a
 * follow-up prompt — every trade still goes through its host tool and the
 * owner's confirmation.
 */
import React from 'react';
import { ct } from '../commerce/commerceTradeI18n';

export function resolveNftMarketImageUrl(imageUrl?: string): string | undefined {
  const raw = String(imageUrl ?? '').trim();
  if (!raw) return undefined;
  if (/^metafile:\/\//i.test(raw)) {
    const pinId = raw.replace(/^metafile:\/\//i, '').split(/[?#]/)[0]?.trim();
    return pinId ? `https://man.metaid.io/content/${encodeURIComponent(pinId)}` : undefined;
  }
  return /^https?:\/\//i.test(raw) ? raw : undefined;
}

/** An NFT or collection image with an initials fallback and optional click-to-zoom lightbox. */
export const NftMarketThumb: React.FC<{
  imageUrl?: string;
  name: string;
  className?: string;
  zoomable?: boolean;
}> = ({ imageUrl, name, className, zoomable }) => {
  const resolvedUrl = resolveNftMarketImageUrl(imageUrl);
  const [failed, setFailed] = React.useState(false);
  const [zoomed, setZoomed] = React.useState(false);
  const initial = (name.replace(/^#+/, '').trim().charAt(0) || 'N').toUpperCase();

  React.useEffect(() => {
    setFailed(false);
  }, [resolvedUrl]);

  React.useEffect(() => {
    if (!zoomed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZoomed(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoomed]);

  const canZoom = Boolean(zoomable && resolvedUrl && !failed);

  return (
    <>
      <div
        role={canZoom ? 'button' : undefined}
        tabIndex={canZoom ? 0 : undefined}
        title={canZoom ? ct('Click to preview full image', '点击查看大图') : undefined}
        onClick={canZoom ? (e) => { e.stopPropagation(); setZoomed(true); } : undefined}
        onKeyDown={canZoom ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); setZoomed(true); } } : undefined}
        className={`grid shrink-0 place-items-center overflow-hidden bg-gradient-to-br from-[#0ea5e9]/[0.22] via-[#8b5cf6]/[0.14] to-[#ffdc51]/[0.22] ${canZoom ? 'cursor-zoom-in' : ''} ${className || 'h-[38px] w-[38px] rounded-[10px]'}`}
      >
        {resolvedUrl && !failed ? (
          <img
            src={resolvedUrl}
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
      {zoomed && resolvedUrl && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={name}
          onClick={(e) => { e.stopPropagation(); setZoomed(false); }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
        >
          <div className="relative max-h-[85vh] max-w-[90vw]" onClick={(e) => e.stopPropagation()}>
            <img
              src={resolvedUrl}
              alt={name}
              referrerPolicy="no-referrer"
              className="max-h-[80vh] max-w-[88vw] rounded-2xl object-contain shadow-2xl"
            />
            <div className="mt-2 flex items-center justify-between gap-2 text-[12px] font-semibold text-white">
              <span className="truncate">{name}</span>
              <button
                type="button"
                onClick={() => setZoomed(false)}
                className="rounded-lg bg-white/15 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-white/25"
              >
                {ct('Close', '关闭')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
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
