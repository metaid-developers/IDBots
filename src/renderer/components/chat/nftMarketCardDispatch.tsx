/**
 * Maps a metaid.market NFT market card fence to its component. Shared by the
 * inline Markdown renderer and anything else that meets one of these fences
 * as raw text.
 */
import React from 'react';
import NftMarketActivityCard from './NftMarketActivityCard';
import NftBlindboxDetailCard from './NftBlindboxDetailCard';
import NftBlindboxListCard from './NftBlindboxListCard';
import NftBlindboxOrdersCard from './NftBlindboxOrdersCard';
import NftMarketCollectionItemsCard from './NftMarketCollectionItemsCard';
import NftMarketCollectionsCard from './NftMarketCollectionsCard';
import NftMarketItemCard from './NftMarketItemCard';
import NftMarketListingsCard from './NftMarketListingsCard';
import NftMarketReceiptCard from './NftMarketReceiptCard';
import NftMarketWalletCard from './NftMarketWalletCard';
import {
  isNftMarketActivityCardFenceLanguage,
  isNftBlindboxDetailCardFenceLanguage,
  isNftBlindboxListCardFenceLanguage,
  isNftBlindboxOrdersCardFenceLanguage,
  isNftMarketCollectionItemsCardFenceLanguage,
  isNftMarketCollectionsCardFenceLanguage,
  isNftMarketItemCardFenceLanguage,
  isNftMarketListingsCardFenceLanguage,
  isNftMarketReceiptCardFenceLanguage,
  isNftMarketWalletCardFenceLanguage,
  parseNftMarketActivityCardFence,
  parseNftBlindboxDetailCardFence,
  parseNftBlindboxListCardFence,
  parseNftBlindboxOrdersCardFence,
  parseNftMarketCollectionItemsCardFence,
  parseNftMarketCollectionsCardFence,
  parseNftMarketItemCardFence,
  parseNftMarketListingsCardFence,
  parseNftMarketReceiptCardFence,
  parseNftMarketWalletCardFence,
} from './nftMarketCardSyntax';

/** The card for a fence, or null when the language tag is not one of ours or the body does not parse. */
export function renderNftMarketCard(
  fenceLanguage: string,
  rawBody: string,
  options?: { disableDirectActions?: boolean },
): React.ReactElement | null {
  if (isNftMarketCollectionsCardFenceLanguage(fenceLanguage)) {
    const data = parseNftMarketCollectionsCardFence(rawBody);
    return data ? <NftMarketCollectionsCard data={data} /> : null;
  }
  if (isNftMarketListingsCardFenceLanguage(fenceLanguage)) {
    const data = parseNftMarketListingsCardFence(rawBody);
    return data ? <NftMarketListingsCard data={data} /> : null;
  }
  if (isNftMarketCollectionItemsCardFenceLanguage(fenceLanguage)) {
    const data = parseNftMarketCollectionItemsCardFence(rawBody);
    return data ? <NftMarketCollectionItemsCard data={data} /> : null;
  }
  if (isNftMarketItemCardFenceLanguage(fenceLanguage)) {
    const data = parseNftMarketItemCardFence(rawBody);
    return data ? <NftMarketItemCard data={data} /> : null;
  }
  if (isNftMarketActivityCardFenceLanguage(fenceLanguage)) {
    const data = parseNftMarketActivityCardFence(rawBody);
    return data ? <NftMarketActivityCard data={data} /> : null;
  }
  if (isNftMarketWalletCardFenceLanguage(fenceLanguage)) {
    const data = parseNftMarketWalletCardFence(rawBody);
    return data ? <NftMarketWalletCard data={data} disableDirectActions={options?.disableDirectActions} /> : null;
  }
  if (isNftMarketReceiptCardFenceLanguage(fenceLanguage)) {
    const data = parseNftMarketReceiptCardFence(rawBody);
    return data ? <NftMarketReceiptCard data={data} /> : null;
  }
  if (isNftBlindboxListCardFenceLanguage(fenceLanguage)) {
    const data = parseNftBlindboxListCardFence(rawBody);
    return data ? <NftBlindboxListCard data={data} /> : null;
  }
  if (isNftBlindboxDetailCardFenceLanguage(fenceLanguage)) {
    const data = parseNftBlindboxDetailCardFence(rawBody);
    return data ? <NftBlindboxDetailCard data={data} /> : null;
  }
  if (isNftBlindboxOrdersCardFenceLanguage(fenceLanguage)) {
    const data = parseNftBlindboxOrdersCardFence(rawBody);
    return data ? <NftBlindboxOrdersCard data={data} /> : null;
  }
  return null;
}
