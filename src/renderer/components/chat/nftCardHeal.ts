/**
 * Renderer-side heal for chat NFT cards — the fallback lookup & liveness channel.
 *
 * 1. Missing artwork / metacontract issuer lookup (cached per process).
 * 2. Live on-chain contract listing status check (`active` / `sold` / `cancelled`)
 *    for MRC-721 cards carrying `contractListing` or `contract:<hash160>` owner
 *    (15s TTL so stale chat cards automatically disable Buy and show SOLD/DELISTED).
 */

import { useEffect, useState } from 'react';
import type { NftCardContractListing, NftCardData } from './nftCardSyntax';

export interface NftCardHealFields {
  imgUrl?: string;
  icon?: string;
  issuer?: string;
  owner?: string;
  contractStatus?: 'active' | 'sold' | 'cancelled';
  contractListing?: NftCardContractListing;
}

const healCache = new Map<string, { expiresAt: number; fields: NftCardHealFields }>();
const inflight = new Map<string, Promise<NftCardHealFields | null>>();
const STATIC_CACHE_TTL_MS = 30 * 60 * 1000;
const CONTRACT_CACHE_TTL_MS = 15 * 1000;

const liveCacheKey = (key: string): string => `${key}:live`;

/** Cache key for one request: contract-liveness lookups never share an entry
 *  with the static artwork/issuer lookup for the same card. */
const resolveCacheKey = (baseKey: string, checkContractListing: boolean): string =>
  checkContractListing ? liveCacheKey(baseKey) : baseKey;

export const invalidateNftCardHealKey = (pinIdOrKey: string): void => {
  const trimmed = String(pinIdOrKey || '').trim().toLowerCase();
  if (!trimmed) return;
  const base = trimmed.startsWith('mrc721:') ? trimmed : `mrc721:${trimmed}`;
  healCache.delete(base);
  healCache.delete(liveCacheKey(base));
};

/** Stable identity key for one card (the fence identity, minus codehash: genesis implies series). */
export const nftCardHealKey = (data: NftCardData): string | null => {
  if (data.format === 'mrc721') {
    return data.pinId ? `mrc721:${data.pinId}` : null;
  }
  if (data.genesis && data.tokenIndex) {
    return `metacontract:${data.genesis}:${data.tokenIndex}`;
  }
  return null;
};

const cardTracksContractLiveness = (data: NftCardData): boolean => {
  if (data.format !== 'mrc721' || !data.pinId) return false;
  if (data.action === 'sold' || data.action === 'bought' || data.action === 'delisted') return false;
  return Boolean(data.contractListing || (data.owner && data.owner.startsWith('contract:')));
};

/**
 * Whether this card is missing anything the heal channel can supply or carries
 * an active on-chain contract listing whose live spend state should be checked.
 */
export const nftCardNeedsHeal = (data: NftCardData): boolean => {
  const artworkMissing = !data.imgUrl && !data.icon;
  const issuerMissing =
    data.format === 'metacontract' && !data.issuer && !data.issuerLabel && !!data.owner;
  return artworkMissing || issuerMissing || cardTracksContractLiveness(data);
};

const sanitizeHealedImgUrl = (value: unknown): string | undefined => {
  const url = String(value ?? '').trim();
  if (!url || !/^https:\/\//i.test(url) || /\s/.test(url)) return undefined;
  return url.slice(0, 512);
};

const sanitizeHealedIcon = (value: unknown): string | undefined => {
  const text = String(value ?? '').trim();
  if (!text || !/^metafile:\/\//i.test(text) || /\s/.test(text)) return undefined;
  return text.slice(0, 512);
};

const sanitizeHealedAddress = (value: unknown): string | undefined => {
  const address = String(value ?? '').trim();
  if (!address || !/^[1-9A-HJ-NP-Za-km-z]{20,60}$/.test(address)) return undefined;
  return address;
};

export const resolveNftCardHeal = (data: NftCardData): Promise<NftCardHealFields | null> => {
  const baseKey = nftCardHealKey(data);
  if (!baseKey) return Promise.resolve(null);
  const checkContractListing = cardTracksContractLiveness(data);
  const key = resolveCacheKey(baseKey, checkContractListing);
  const now = Date.now();
  const cached = healCache.get(key);
  if (cached && cached.expiresAt > now) return Promise.resolve(cached.fields);
  const pending = inflight.get(key);
  if (pending) return pending;

  const request = (async (): Promise<NftCardHealFields | null> => {
    try {
      const bridge = typeof window !== 'undefined' ? window.electron?.idbots?.healNftCard : undefined;
      if (typeof bridge !== 'function') return null;
      const response = await bridge({
        format: data.format,
        genesis: data.genesis,
        tokenIndex: data.tokenIndex,
        pinId: data.pinId,
        owner: data.owner,
        ...(checkContractListing ? { checkContractListing: true } : {}),
      });
      if (!response?.success) return null;
      const raw = (response.result ?? {}) as Record<string, unknown>;
      const healed: NftCardHealFields = {};
      const imgUrl = sanitizeHealedImgUrl(raw.imgUrl);
      if (imgUrl) healed.imgUrl = imgUrl;
      const icon = sanitizeHealedIcon(raw.icon);
      if (icon) healed.icon = icon;
      const issuer = sanitizeHealedAddress(raw.issuer);
      if (issuer) healed.issuer = issuer;
      const owner = sanitizeHealedAddress(raw.owner);
      if (owner) healed.owner = owner;
      if (raw.contractStatus === 'active' || raw.contractStatus === 'sold' || raw.contractStatus === 'cancelled') {
        healed.contractStatus = raw.contractStatus;
      }
      if (raw.contractListing && typeof raw.contractListing === 'object') {
        healed.contractListing = raw.contractListing as NftCardContractListing;
      }
      const hasAny = Boolean(
        imgUrl || icon || issuer || owner || healed.contractStatus || healed.contractListing,
      );
      if (hasAny) {
        healCache.set(key, {
          expiresAt: Date.now() + (checkContractListing ? CONTRACT_CACHE_TTL_MS : STATIC_CACHE_TTL_MS),
          fields: healed,
        });
      }
      return hasAny ? healed : null;
    } catch {
      return null;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, request);
  return request;
};

export const useNftCardHeal = (data: NftCardData): NftCardData => {
  const baseKey = nftCardHealKey(data);
  const needsHeal = nftCardNeedsHeal(data);
  const key = baseKey ? resolveCacheKey(baseKey, cardTracksContractLiveness(data)) : null;
  const [healed, setHealed] = useState<NftCardHealFields | null>(() => {
    if (!key || !needsHeal) return null;
    const entry = healCache.get(key);
    return entry && entry.expiresAt > Date.now() ? entry.fields : null;
  });

  const imgUrl = data.imgUrl;
  const icon = data.icon;
  const issuer = data.issuer;
  const issuerLabel = data.issuerLabel;
  const contractOutpoint = data.contractListing?.listingOutpoint;
  const action = data.action;

  useEffect(() => {
    if (!key || !needsHeal) {
      setHealed(null);
      return undefined;
    }
    let alive = true;
    const entry = healCache.get(key);
    const cached = entry && entry.expiresAt > Date.now() ? entry.fields : null;
    setHealed(cached);
    if (!cached) {
      void resolveNftCardHeal(data).then((fields) => {
        if (alive && fields) setHealed(fields);
      });
    }
    return () => {
      alive = false;
    };
  }, [key, needsHeal, imgUrl, icon, issuer, issuerLabel, contractOutpoint, action]);

  if (!healed) return data;

  let nextAction = data.action;
  let nextContractListing = healed.contractListing ?? data.contractListing;
  if (healed.contractStatus === 'sold') {
    nextAction = 'sold';
    if (nextContractListing) {
      nextContractListing = { ...nextContractListing, status: 'sold' };
    }
  } else if (healed.contractStatus === 'cancelled') {
    nextAction = 'delisted';
    if (nextContractListing) {
      nextContractListing = { ...nextContractListing, status: 'cancelled' };
    }
  }

  return {
    ...data,
    imgUrl: data.imgUrl ?? healed.imgUrl,
    icon: data.icon ?? healed.icon,
    issuer: data.issuer ?? healed.issuer,
    owner: healed.owner ?? data.owner,
    action: nextAction,
    ...(nextContractListing ? { contractListing: nextContractListing } : {}),
  };
};
