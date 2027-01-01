import React from 'react';
import TokenCard, { TokenCardStreamingPlaceholder } from './TokenCard';
import FtOrderCard from './FtOrderCard';
import FtOrderBookCard from './FtOrderBookCard';
import FtQuoteCard from './FtQuoteCard';
import FtFillCard from './FtFillCard';
import FtMyOrdersCard from './FtMyOrdersCard';
import FtPortfolioCard from './FtPortfolioCard';
import FtBridgeCard from './FtBridgeCard';
import AssetBridgeCard from './AssetBridgeCard';
import AssetBridgeNoticeCard from './AssetBridgeNoticeCard';
import AssetBridgeAssetsCard from './AssetBridgeAssetsCard';
import AssetBridgeHistoryCard from './AssetBridgeHistoryCard';
import OrderbookPairsCard from './OrderbookPairsCard';
import OrderbookDepthCard from './OrderbookDepthCard';
import OrderbookQuoteCard from './OrderbookQuoteCard';
import OrderbookMyOrdersCard from './OrderbookMyOrdersCard';
import OrderbookReceiptCard from './OrderbookReceiptCard';
import MarketTriggerCard from './MarketTriggerCard';
import MarketTriggersCard from './MarketTriggersCard';
import NftMarketCollectionsCard from './NftMarketCollectionsCard';
import NftMarketListingsCard from './NftMarketListingsCard';
import NftMarketCollectionItemsCard from './NftMarketCollectionItemsCard';
import NftMarketItemCard from './NftMarketItemCard';
import NftMarketActivityCard from './NftMarketActivityCard';
import NftMarketWalletCard from './NftMarketWalletCard';
import NftMarketReceiptCard from './NftMarketReceiptCard';
import NftBlindboxListCard from './NftBlindboxListCard';
import NftBlindboxDetailCard from './NftBlindboxDetailCard';
import NftBlindboxOrdersCard from './NftBlindboxOrdersCard';
import FtActionCard from './FtActionCard';
import Mrc20MarketListCard from './Mrc20MarketListCard';
import FtTradesCard from './FtTradesCard';
import NftCard, { NftCardGroup } from './NftCard';
import NftCollectionCard from './NftCollectionCard';
import NftListingCard from './NftListingCard';
import NftFillCard from './NftFillCard';
import NftMyListingsCard from './NftMyListingsCard';
import NftPortfolioCard from './NftPortfolioCard';
import NftSwapCard from './NftSwapCard';
import NftActionCard from './NftActionCard';
import NftNegotiateCard from './NftNegotiateCard';
import EscrowCard from './EscrowCard';
import type { TokenCardMessageSegment } from './tokenCardSyntax';

export interface TokenSuiteSegmentCardProps {
  segment: Exclude<TokenCardMessageSegment, { kind: 'markdown' }>;
  /** True when rendered on the user's right-aligned message side. */
  userSide?: boolean;
  /** Disable direct IPC / composer write actions on untrusted peer surfaces. */
  disableDirectActions?: boolean;
}

/**
 * Renders any standalone Token, FT, NFT, or Escrow Suite card segment outside
 * of gray prose bubbles across Studio, Desktop Cowork, and Cloud Mobile.
 */
export const TokenSuiteSegmentCard: React.FC<TokenSuiteSegmentCardProps> = ({
  segment,
  userSide = false,
  disableDirectActions = false,
}) => {
  switch (segment.kind) {
    case 'token-card':
      return <TokenCard data={segment.data} />;
    case 'ft-order-card':
      return <FtOrderCard data={segment.data} />;
    case 'ft-orderbook-card':
      return <FtOrderBookCard data={segment.data} />;
    case 'ft-quote-card':
      return <FtQuoteCard data={segment.data} />;
    case 'ft-fill-card':
      return <FtFillCard data={segment.data} />;
    case 'ft-my-orders-card':
      return <FtMyOrdersCard data={segment.data} />;
    case 'ft-portfolio-card':
      return <FtPortfolioCard data={segment.data} />;
    case 'ft-bridge-card':
      return <FtBridgeCard data={segment.data} />;
    case 'ft-action-card':
      return <FtActionCard data={segment.data} />;
    case 'mrc20-market-list-card':
      return <Mrc20MarketListCard data={segment.data} />;
    case 'ft-trades-card':
      return <FtTradesCard data={segment.data} />;
    case 'asset-bridge-card':
      return <AssetBridgeCard data={segment.data} />;
    case 'asset-bridge-notice':
      return <AssetBridgeNoticeCard data={segment.data} />;
    case 'asset-bridge-assets-card':
      return <AssetBridgeAssetsCard data={segment.data} />;
    case 'asset-bridge-history-card':
      return <AssetBridgeHistoryCard data={segment.data} />;
    case 'orderbook-pairs-card':
      return <OrderbookPairsCard data={segment.data} />;
    case 'orderbook-depth-card':
      return <OrderbookDepthCard data={segment.data} />;
    case 'orderbook-quote-card':
      return <OrderbookQuoteCard data={segment.data} />;
    case 'orderbook-my-orders-card':
      return <OrderbookMyOrdersCard data={segment.data} disableDirectActions={disableDirectActions} />;
    case 'orderbook-receipt-card':
      return <OrderbookReceiptCard data={segment.data} />;
    case 'market-trigger-card':
      return <MarketTriggerCard data={segment.data} disableDirectActions={disableDirectActions} />;
    case 'market-triggers-card':
      return <MarketTriggersCard data={segment.data} disableDirectActions={disableDirectActions} />;
    case 'nft-market-collections-card':
      return <NftMarketCollectionsCard data={segment.data} />;
    case 'nft-market-listings-card':
      return <NftMarketListingsCard data={segment.data} />;
    case 'nft-market-collection-items-card':
      return <NftMarketCollectionItemsCard data={segment.data} />;
    case 'nft-market-item-card':
      return <NftMarketItemCard data={segment.data} />;
    case 'nft-market-activity-card':
      return <NftMarketActivityCard data={segment.data} />;
    case 'nft-market-wallet-card':
      return <NftMarketWalletCard data={segment.data} disableDirectActions={disableDirectActions} />;
    case 'nft-market-receipt-card':
      return <NftMarketReceiptCard data={segment.data} />;
    case 'nft-blindbox-list-card':
      return <NftBlindboxListCard data={segment.data} />;
    case 'nft-blindbox-detail-card':
      return <NftBlindboxDetailCard data={segment.data} />;
    case 'nft-blindbox-orders-card':
      return <NftBlindboxOrdersCard data={segment.data} />;
    case 'nft-card':
      return <NftCard data={segment.data} userSide={userSide} />;
    case 'nft-card-group':
      return <NftCardGroup cards={segment.data} userSide={userSide} />;
    case 'nft-collection-card':
      return <NftCollectionCard data={segment.data} />;
    case 'nft-listing-card':
      return <NftListingCard data={segment.data} />;
    case 'nft-fill-card':
      return <NftFillCard data={segment.data} />;
    case 'nft-my-listings-card':
      return <NftMyListingsCard data={segment.data} />;
    case 'nft-portfolio-card':
      return <NftPortfolioCard data={segment.data} />;
    case 'nft-swap-card':
      return <NftSwapCard data={segment.data} />;
    case 'nft-action-card':
      return <NftActionCard data={segment.data} />;
    case 'nft-negotiate-card':
      return <NftNegotiateCard data={segment.data} />;
    case 'escrow-card':
      return <EscrowCard data={segment.data} />;
    case 'token-card-streaming':
      return <TokenCardStreamingPlaceholder />;
  }
};

export default TokenSuiteSegmentCard;
