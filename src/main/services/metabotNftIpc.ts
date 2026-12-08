import type { MetabotStore } from '../metabotStore';
import type {
  MetabotMrc721TransferInput,
  MetabotMvcNftTransferInput,
  MetabotNftKind,
  MetabotNftListItem,
} from './metabotNftService';
import type {
  BuyMrc721ContractResult,
  CancelMrc721ContractResult,
  ListMrc721ContractResult,
  Mrc721ContractListing,
  Mrc721ContractOrderRecord,
  Mrc721FtSwapCheckpointRecord,
  RefundMrc721FtSwapResult,
} from './mrc721ContractSwapService';
import type { NftCaRegistry } from './nftCaService';

type RegisterIpcHandlerFn = (channel: string, handler: (event: any, ...args: any[]) => any) => void;

export interface MetabotMrc721SellInput {
  metabotId: number;
  itemPinId: string;
  paymentType?: 'space' | 'ft';
  priceSats?: number;
  priceSpace?: string;
  tokenPriceDisplay?: string;
  tokenAmountBase?: string;
  assetKey?: string;
  tokenId?: string;
  tokenCodeHash?: string;
  sensibleId?: string;
  tokenSymbol?: string;
  tokenDecimals?: number;
  feeAddress?: string | null;
  feeAmount?: string | number;
}

export interface MetabotMrc721BuyInput {
  metabotId: number;
  itemPinId: string;
  listingOutpoint?: string;
  allowHighFee?: boolean;
  maxTotalSpend?: string | number;
}

export interface MetabotMrc721OrdersBundle {
  sellerAddress: string;
  activeListings: Mrc721ContractListing[];
  recoverableFtCheckpoints: Mrc721FtSwapCheckpointRecord[];
  recentOrders: Mrc721ContractOrderRecord[];
}

interface RegisterMetabotNftIpcHandlersDeps {
  registerIpcHandler: RegisterIpcHandlerFn;
  getMetabotStore: () => MetabotStore;
  getMetabotNftItems: (
    store: MetabotStore,
    input: { metabotId: number; kind: MetabotNftKind },
  ) => Promise<MetabotNftListItem[]>;
  transferMetabotMvcNft: (
    store: MetabotStore,
    input: MetabotMvcNftTransferInput,
  ) => Promise<{ txId: string; rawTx: string }>;
  transferMetabotMrc721: (
    store: MetabotStore,
    input: MetabotMrc721TransferInput,
  ) => Promise<{ txId: string; pinId: string; toAddress: string; spentOutpoint: string; outputValue: number }>;
  getNftCaRegistry: (input: { refresh?: boolean }) => Promise<NftCaRegistry>;
  // MRC-721 V2.1 on-chain contract atomic-swap trade handlers (MetaBot NFT wallet modal).
  sellMrc721Listing: (
    store: MetabotStore,
    input: MetabotMrc721SellInput,
  ) => Promise<ListMrc721ContractResult>;
  buyMrc721Listing: (
    store: MetabotStore,
    input: MetabotMrc721BuyInput,
  ) => Promise<BuyMrc721ContractResult>;
  listMrc721SellOrders: (
    store: MetabotStore,
    metabotId: number,
  ) => Promise<MetabotMrc721OrdersBundle>;
  verifyMrc721Listing: (itemPinIdOrPayload: unknown) => Promise<Mrc721ContractListing | null>;
  cancelMrc721Listing?: (
    store: MetabotStore,
    input: { metabotId: number; itemPinId: string },
  ) => Promise<CancelMrc721ContractResult>;
  refundMrc721FtSwap?: (
    store: MetabotStore,
    input: { metabotId: number; checkpointId?: string; itemPinId?: string },
  ) => Promise<RefundMrc721FtSwapResult>;
}

function getErrorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error && typeof (error as Error).message === 'string') {
    return (error as Error).message;
  }
  return String(error);
}

function normalizeMetabotId(value: unknown): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error('metabotId must be a positive integer');
  }
  return id;
}

function extractPinIdFromVerifyInput(raw: unknown): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        return String(parsed.itemPinId ?? parsed.pinId ?? '').trim();
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.itemPinId === 'string' && rec.itemPinId.trim()) {
      return rec.itemPinId.trim();
    }
    if (typeof rec.pinId === 'string' && rec.pinId.trim()) {
      return rec.pinId.trim();
    }
    if (rec.listing !== undefined) {
      return extractPinIdFromVerifyInput(rec.listing);
    }
  }
  return '';
}

export function registerMetabotNftIpcHandlers(deps: RegisterMetabotNftIpcHandlersDeps): void {
  deps.registerIpcHandler(
    'idbots:getMetabotNfts',
    async (_event, input: { metabotId: number; kind: MetabotNftKind }) => {
      try {
        const metabotId = normalizeMetabotId(input?.metabotId);
        const kind = input?.kind;
        if (kind !== 'mrc721' && kind !== 'metacontract') {
          return { success: false, error: "kind must be 'mrc721' or 'metacontract'" };
        }
        const items = await deps.getMetabotNftItems(deps.getMetabotStore(), { metabotId, kind });
        return { success: true, items };
      } catch (error) {
        return { success: false, error: getErrorMessage(error) };
      }
    },
  );

  deps.registerIpcHandler(
    'idbots:transferMetabotMvcNft',
    async (_event, input: MetabotMvcNftTransferInput) => {
      try {
        const metabotId = normalizeMetabotId(input?.metabotId);
        const result = await deps.transferMetabotMvcNft(deps.getMetabotStore(), { ...input, metabotId });
        return { success: true, result };
      } catch (error) {
        return { success: false, error: getErrorMessage(error) };
      }
    },
  );

  deps.registerIpcHandler(
    'idbots:transferMetabotMrc721',
    async (_event, input: MetabotMrc721TransferInput) => {
      try {
        const metabotId = normalizeMetabotId(input?.metabotId);
        const result = await deps.transferMetabotMrc721(deps.getMetabotStore(), { ...input, metabotId });
        return { success: true, result };
      } catch (error) {
        return { success: false, error: getErrorMessage(error) };
      }
    },
  );

  // MRC-721 V2.1 on-chain smart contract listing creation (SPACE Proto 104 or MVC FT Proto 105).
  deps.registerIpcHandler(
    'idbots:sellMrc721Listing',
    async (_event, input: MetabotMrc721SellInput) => {
      try {
        const metabotId = normalizeMetabotId(input?.metabotId);
        const itemPinId = String(input?.itemPinId ?? '').trim();
        if (!itemPinId) {
          return { success: false, error: 'itemPinId is required' };
        }
        const paymentType = input?.paymentType === 'ft' ? 'ft' : 'space';
        if (paymentType === 'space') {
          const priceSpace = typeof input?.priceSpace === 'string' ? input.priceSpace.trim() : '';
          if (!priceSpace) {
            const priceSats = Number(input?.priceSats);
            if (!Number.isInteger(priceSats) || priceSats <= 0) {
              return { success: false, error: 'priceSats must be a positive integer' };
            }
          }
        } else {
          const hasAmount =
            (typeof input?.tokenPriceDisplay === 'string' && input.tokenPriceDisplay.trim().length > 0) ||
            (typeof input?.tokenAmountBase === 'string' && input.tokenAmountBase.trim().length > 0);
          if (!hasAmount) {
            return { success: false, error: 'tokenPriceDisplay or tokenAmountBase is required for FT listing' };
          }
          const hasTokenRef = Boolean(
            input?.assetKey?.trim() ||
              input?.tokenId?.trim() ||
              input?.sensibleId?.trim() ||
              input?.tokenSymbol?.trim(),
          );
          if (!hasTokenRef) {
            return { success: false, error: 'tokenId, assetKey, sensibleId, or tokenSymbol is required for FT listing' };
          }
        }
        const result = await deps.sellMrc721Listing(deps.getMetabotStore(), {
          ...input,
          metabotId,
          itemPinId,
          paymentType,
        });
        return { success: true, result };
      } catch (error) {
        return { success: false, error: getErrorMessage(error) };
      }
    },
  );

  // MRC-721 V2.1 on-chain smart contract atomic-swap purchase.
  deps.registerIpcHandler(
    'idbots:buyMrc721Listing',
    async (_event, input: MetabotMrc721BuyInput) => {
      try {
        const metabotId = normalizeMetabotId(input?.metabotId);
        const itemPinId = extractPinIdFromVerifyInput(input);
        if (!itemPinId) {
          return { success: false, error: 'itemPinId is required' };
        }
        const result = await deps.buyMrc721Listing(deps.getMetabotStore(), {
          metabotId,
          itemPinId,
          ...(input?.listingOutpoint ? { listingOutpoint: String(input.listingOutpoint).trim() } : {}),
          ...(input?.allowHighFee === true ? { allowHighFee: true } : {}),
          ...(input?.maxTotalSpend !== undefined ? { maxTotalSpend: input.maxTotalSpend } : {}),
        });
        return { success: true, result };
      } catch (error) {
        return { success: false, error: getErrorMessage(error) };
      }
    },
  );

  // Active on-chain contract listings + recoverable FT checkpoints + recent local order history.
  deps.registerIpcHandler(
    'idbots:listMrc721SellOrders',
    async (_event, input: { metabotId: number }) => {
      try {
        const metabotId = normalizeMetabotId(input?.metabotId);
        const bundle = await deps.listMrc721SellOrders(deps.getMetabotStore(), metabotId);
        return {
          success: true,
          sellerAddress: bundle.sellerAddress,
          activeListings: bundle.activeListings ?? [],
          recoverableFtCheckpoints: bundle.recoverableFtCheckpoints ?? [],
          recentOrders: bundle.recentOrders ?? [],
        };
      } catch (error) {
        return { success: false, error: getErrorMessage(error) };
      }
    },
  );

  // Read-only pre-buy contract listing lookup by itemPinId (never throws raw).
  deps.registerIpcHandler(
    'idbots:verifyMrc721Listing',
    async (_event, input: { itemPinId?: string; listing?: unknown }) => {
      try {
        const itemPinId = extractPinIdFromVerifyInput(input);
        if (!itemPinId) {
          return {
            success: true,
            result: { ok: false, error: 'itemPinId is required to verify an on-chain MRC-721 contract listing' },
          };
        }
        const listing = await deps.verifyMrc721Listing(itemPinId);
        if (!listing || listing.active === false || listing.status !== 'active') {
          return {
            success: true,
            result: {
              ok: false,
              error: listing
                ? `MRC-721 contract listing for ${itemPinId} is no longer active (status: ${listing.status || 'inactive'})`
                : `No active on-chain MRC-721 contract listing found for ${itemPinId}`,
            },
          };
        }
        return {
          success: true,
          result: {
            ok: true,
            listing,
          },
        };
      } catch (error) {
        return {
          success: true,
          result: { ok: false, error: getErrorMessage(error) },
        };
      }
    },
  );

  // Cancel an active on-chain MRC-721 contract listing (OP_1) and return the NFT to the seller.
  deps.registerIpcHandler(
    'idbots:cancelMrc721Listing',
    async (_event, input: { metabotId: number; itemPinId: string }) => {
      try {
        if (!deps.cancelMrc721Listing) {
          return { success: false, error: 'cancelMrc721Listing is not configured' };
        }
        const metabotId = normalizeMetabotId(input?.metabotId);
        const itemPinId = String(input?.itemPinId ?? '').trim();
        if (!itemPinId) {
          return { success: false, error: 'itemPinId is required' };
        }
        const result = await deps.cancelMrc721Listing(deps.getMetabotStore(), { metabotId, itemPinId });
        return { success: true, result };
      } catch (error) {
        return { success: false, error: getErrorMessage(error) };
      }
    },
  );

  // Recover / refund an interrupted MVC FT swap deposit checkpoint (Proto 106).
  deps.registerIpcHandler(
    'idbots:refundMrc721FtSwap',
    async (_event, input: { metabotId: number; checkpointId?: string; itemPinId?: string }) => {
      try {
        if (!deps.refundMrc721FtSwap) {
          return { success: false, error: 'refundMrc721FtSwap is not configured' };
        }
        const metabotId = normalizeMetabotId(input?.metabotId);
        const checkpointId = typeof input?.checkpointId === 'string' && input.checkpointId.trim()
          ? input.checkpointId.trim()
          : undefined;
        const itemPinId = typeof input?.itemPinId === 'string' && input.itemPinId.trim()
          ? input.itemPinId.trim()
          : undefined;
        if (!checkpointId && !itemPinId) {
          return { success: false, error: 'checkpointId or itemPinId is required' };
        }
        const result = await deps.refundMrc721FtSwap(deps.getMetabotStore(), {
          metabotId,
          checkpointId,
          itemPinId,
        });
        return { success: true, result };
      } catch (error) {
        return { success: false, error: getErrorMessage(error) };
      }
    },
  );

  // Read-only CA registry read for the NFT-avatar certified badge.
  deps.registerIpcHandler(
    'idbots:getNftCaRegistry',
    async (_event, input: { refresh?: boolean }) => {
      try {
        const registry = await deps.getNftCaRegistry({ refresh: input?.refresh === true });
        return { success: true, registry };
      } catch (error) {
        return { success: false, error: getErrorMessage(error) };
      }
    },
  );
}
