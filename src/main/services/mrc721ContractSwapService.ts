/**
 * MRC-721 V2.1 On-Chain MetaContract Atomic Swap Service (`mrc721ContractSwapService`).
 *
 * Orchestrates:
 *   1. `metaso-p2p` contract swap indexer reads (`/api/mrc721/contract/config`,
 *      `/api/mrc721/contract/listings`, `/api/mrc721/contract/listing/info`)
 *      with multi-dimensional filtering (global, collection, item, seller),
 *      FT metadata hydration (`tokenSymbol`, `tokenDecimals`, `totalTokenDisplay`),
 *      collection floor summary fallback, and seller contract-escrowed item merge.
 *   2. SQLite persistence (`mrc721_contract_orders` + crash-safe `mrc721_ft_swap_checkpoints`).
 *   3. End-to-end execution of `list` (SPACE Proto 104 & MVC FT Proto 105),
 *      `buy` (1-tx SPACE settle & staged 4-tx FT settle with pre-broadcast checkpoint
 *      and automatic FT refund if `SettleTx` races/conflicts), `cancel` (OP_1),
 *      and manual/recovery `refund_ft` (Proto 106 `RefundCheckTx -> RefundTx`).
 *
 * NOTE: Never imports `mvc-scrypt` into the Electron main process — all sCrypt
 * assembly and verification run inside `buildMrc721ContractSwapWorker.ts`.
 */

import { randomBytes } from 'node:crypto';
import type { SqliteDatabase } from '../sqliteTypes';
import type { MetabotStore } from '../metabotStore';
import { fetchFromLocalOrFallback } from './localIndexerProxy';
import {
  fetchMrc721AddressItems,
  fetchMrc721AddressItemsPage,
  fetchMrc721ItemInfo,
  getMetasoApiBase,
  isMrc721PinId,
  isMvcAddress,
  searchMrc721Collections,
  type Mrc721ItemSummary,
  type Mrc721Page,
  type Mrc721SellerProfile,
} from './mrc721Service';
import {
  broadcastMvcFtTransferBundle,
  listMvcFtAssets,
} from './mvcFtService';
import {
  findMvcFtIssuanceByToken,
  formatBaseSupplyToDisplay,
  listMvcFtIssuances,
  parseDisplaySupplyToBase,
} from './mvcFtIssueService';
import {
  buildMrc721ContractSwapRawTx,
  type BuildMrc721ContractSwapRawTxParams,
  type BuildMrc721ContractSwapRawTxResult,
} from './walletRawTxService';
import {
  recordMvcRecentRawTx,
  recordMvcSpentOutpoints,
  replaceMvcPendingFundingUtxos,
} from './mvcSpendSessionState';
import { isRetryableMvcBroadcastError, resolveBroadcastTxResult } from '../libs/mvcSpend';
import {
  MRC721_SELL_FT_SCRIPT_CODE_HASH,
  MRC721_SELL_SPACE_SCRIPT_CODE_HASH,
} from '../libs/mrc721-swap/mrc721Artifacts';
import { assertChainWriteAllowed } from '../libs/runtimeDataPaths';

export const MRC721_CONTRACT_DUST_LIMIT = 546;
export const MRC721_CONTRACT_MAX_SPACE_SATS = 2_100_000_000_000_000n;
export const OFFICIAL_MAINNET_FT_CODE_HASHES: readonly string[] = [
  'f3bf58064d4a814149df16fea71d3f69c30460ee', // MCP02 FT v3 (hardened)
];

const METALET_HOST = 'https://www.metalet.space';
const MVC_OPEN_API_HOST = 'https://api.microvisionchain.com/open-api-mvc';
const NET = 'livenet';
const CONTRACT_CONFIG_TTL_MS = 10 * 60 * 1000;
const FT_META_CACHE_TTL_MS = 15 * 60 * 1000;
const SETTLE_BROADCAST_ATTEMPTS = 4;
const SETTLE_BROADCAST_DELAY_MS = 800;
const PROTECTED_MRC721_PAGE_SIZE = 100;
const MAX_PROTECTED_MRC721_PAGES = 250;

// ============================================================================
// Types
// ============================================================================

export interface Mrc721ContractConfig {
  chainName: string;
  network: string;
  txVersion: number;
  dustLimit: number;
  maxSpaceSats: number;
  defaultMaxFeeBps: number;
  protoFlag: string;
  protoVersion: number;
  allowedFtTokenCodeHashes: string[];
  protoTypes: {
    sellSpace: number;
    sellFt: number;
    tokenBuy: number;
  };
  contracts: {
    mrc721SellForSpace: {
      scriptCodeHash: string;
      selectorSell: string;
      selectorCancel: string;
      maxInputs: number;
    };
    mrc721SellForToken: {
      scriptCodeHash: string;
      selectorSell: string;
      selectorCancel: string;
      maxInputs: number;
    };
    tokenUnlockContractCheck?: {
      '2to5'?: string;
      '4to8'?: string;
    };
  };
}

export interface Mrc721ContractListing {
  itemPinId: string;
  collectionPinId?: string;
  collectionName?: string;
  caVerified?: boolean;
  itemName?: string;
  itemNumber?: number;
  cover?: string;
  metadata?: string;
  active: boolean;
  status: 'active' | 'sold' | 'cancelled' | string;
  protoType: 104 | 105 | number;
  paymentType: 'space' | 'ft';
  scriptCodeHash: string;
  contractAddress: string;
  lockingScriptHex: string;
  listingOutpoint: string;
  listingTxId: string;
  listingHeight?: number;
  itemSats: number;
  sellerAddress: string;
  sellerHash160?: string;
  sellerMetaId?: string;
  seller?: Mrc721SellerProfile;
  // SPACE (Proto 104)
  priceSats?: number;
  feeAmountSats?: number;
  totalPriceSats?: string;
  totalPriceSpaceDisplay?: string;
  // FT (Proto 105)
  tokenCodeHash?: string;
  tokenId?: string;
  tokenAmount?: string;
  totalTokenAmount?: string;
  tokenSymbol?: string;
  tokenName?: string;
  tokenDecimals?: number;
  tokenIcon?: string;
  tokenDisplay?: string;
  feeTokenDisplay?: string;
  totalTokenDisplay?: string;
  // Shared fee & flags
  feeAddress?: string;
  feeHash160?: string;
  feeAmount?: string;
  highFee?: boolean;
  salt?: string;
  chainName?: string;
  listedAt?: number;
  updatedAt?: number;
  confirmed?: boolean;
}

export interface Mrc721ContractListingQuery {
  collectionPinId?: string;
  collectionName?: string;
  keyword?: string;
  itemPinId?: string;
  seller?: string;
  paymentType?: 'space' | 'ft';
  tokenId?: string;
  tokenCodeHash?: string;
  tokenSymbol?: string;
  feeAddress?: string;
  includeHighFee?: boolean;
  caOnly?: boolean;
  minPriceSats?: number | string;
  maxPriceSats?: number | string;
  active?: boolean | 'all';
  sort?: 'newest' | 'price_asc' | 'price_desc';
  size?: number;
  cursor?: string;
  confirmedOnly?: boolean;
  db?: SqliteDatabase | null;
  fetchImpl?: typeof fetch;
}

export interface Mrc721CollectionContractSummary {
  collectionPinId: string;
  listedContractCount: number;
  spaceListingCount: number;
  ftListingCount: number;
  floorPriceSats: string | null;
  floorPriceSpaceDisplay: string | null;
  sampleListings: Mrc721ContractListing[];
}

export interface Mrc721ItemWithContractState extends Mrc721ItemSummary {
  escrowedInContract?: boolean;
  sellerAddress?: string;
  activeContractListing?: Mrc721ContractListing | null;
}

export interface ResolvedMvcFtMetadata {
  tokenCodeHash: string;
  tokenId: string;
  tokenSymbol: string;
  tokenName: string;
  tokenDecimals: number;
  sensibleId?: string;
  tokenIcon?: string;
}

export type Mrc721ContractOrderStatus =
  | 'listed'
  | 'settled'
  | 'cancelled'
  | 'refund_pending'
  | 'refunded'
  | 'failed';

export interface Mrc721ContractOrderRecord {
  orderId: string;
  metabotId: number;
  role: 'seller' | 'buyer';
  paymentType: 'space' | 'ft';
  itemPinId: string;
  collectionPinId: string | null;
  collectionName: string | null;
  itemName: string | null;
  cover: string | null;
  listingOutpoint: string;
  contractAddress: string | null;
  lockingScriptHex: string | null;
  itemSats: number;
  sellerAddress: string;
  buyerAddress: string | null;
  priceSats: string | null;
  tokenCodeHash: string | null;
  tokenId: string | null;
  tokenSymbol: string | null;
  tokenDecimals: number | null;
  tokenAmount: string | null;
  feeAddress: string | null;
  feeAmount: string | null;
  totalAmount: string;
  status: Mrc721ContractOrderStatus;
  listTxId: string | null;
  settleTxId: string | null;
  cancelTxId: string | null;
  refundTxId: string | null;
  checkpointId: string | null;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * Checkpoint stages whose deposited FT may still be refundable. A crash right
 * after broadcasting DepositTx (before the stage update persists) leaves the
 * row at `prepared` or `prep_broadcast`, so recovery must include those too.
 */
export const RECOVERABLE_FT_SWAP_STAGES: readonly Mrc721FtSwapCheckpointStage[] = [
  'prepared',
  'prep_broadcast',
  'deposit_broadcast',
  'settle_failed',
];

export type Mrc721FtSwapCheckpointStage =
  | 'prepared'
  | 'prep_broadcast'
  | 'deposit_broadcast'
  | 'settled'
  | 'settle_failed'
  | 'refunded';

export interface Mrc721FtSwapCheckpointRecord {
  checkpointId: string;
  metabotId: number;
  buyerAddress: string;
  itemPinId: string;
  listingOutpoint: string;
  lockingScriptHex: string;
  itemSats: number;
  sellerAddress: string;
  tokenCodeHash: string;
  tokenId: string;
  tokenSymbol: string | null;
  tokenDecimals: number | null;
  depositAmount: string;
  buyEscrowVout: number;
  depositTokenVout: number;
  depositTokenInputIndex: number | null;
  prepTxId: string;
  prepTxHex: string;
  depositRouteCheckTxId: string;
  depositRouteCheckTxHex: string;
  depositTxId: string;
  depositTxHex: string;
  prevTokenTxHex: string;
  settleTxId: string;
  settleTxHex: string;
  refundCheckTxId: string | null;
  refundTxId: string | null;
  stage: Mrc721FtSwapCheckpointStage;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Mrc721ContractSwapServiceDeps {
  getDb?: () => SqliteDatabase | null;
  saveDb?: () => void;
  metabotStore: MetabotStore;
  getFeeRate?: () => number;
  buildRawTx?: (
    store: MetabotStore,
    params: BuildMrc721ContractSwapRawTxParams,
  ) => Promise<BuildMrc721ContractSwapRawTxResult>;
  broadcastTx?: (rawTx: string) => Promise<string>;
  fetchItemInfo?: (pinId: string) => Promise<Mrc721ItemSummary | null>;
  fetchAddressItemsPage?: typeof fetchMrc721AddressItemsPage;
  fetchContractListingInfo?: (itemPinId: string) => Promise<Mrc721ContractListing | null>;
  fetchContractConfig?: () => Promise<Mrc721ContractConfig | null>;
  listWalletFtAssets?: (address: string) => Promise<Awaited<ReturnType<typeof listMvcFtAssets>>>;
  fetchImpl?: typeof fetch;
}

// ============================================================================
// SQLite Schema & CRUD
// ============================================================================

export function ensureMrc721ContractSwapTables(db: SqliteDatabase): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS mrc721_contract_orders (
      order_id TEXT PRIMARY KEY,
      metabot_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      payment_type TEXT NOT NULL,
      item_pin_id TEXT NOT NULL,
      collection_pin_id TEXT,
      collection_name TEXT,
      item_name TEXT,
      cover TEXT,
      listing_outpoint TEXT NOT NULL,
      contract_address TEXT,
      locking_script_hex TEXT,
      item_sats INTEGER NOT NULL DEFAULT 546,
      seller_address TEXT NOT NULL,
      buyer_address TEXT,
      price_sats TEXT,
      token_code_hash TEXT,
      token_id TEXT,
      token_symbol TEXT,
      token_decimals INTEGER,
      token_amount TEXT,
      fee_address TEXT,
      fee_amount TEXT,
      total_amount TEXT NOT NULL,
      status TEXT NOT NULL,
      list_tx_id TEXT,
      settle_tx_id TEXT,
      cancel_tx_id TEXT,
      refund_tx_id TEXT,
      checkpoint_id TEXT,
      error_message TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_mrc721_contract_orders_metabot
      ON mrc721_contract_orders(metabot_id, created_at DESC);
  `);
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_mrc721_contract_orders_item
      ON mrc721_contract_orders(item_pin_id, status, updated_at DESC);
  `);
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_mrc721_contract_orders_outpoint
      ON mrc721_contract_orders(listing_outpoint);
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS mrc721_ft_swap_checkpoints (
      checkpoint_id TEXT PRIMARY KEY,
      metabot_id INTEGER NOT NULL,
      buyer_address TEXT NOT NULL,
      item_pin_id TEXT NOT NULL,
      listing_outpoint TEXT NOT NULL,
      locking_script_hex TEXT NOT NULL,
      item_sats INTEGER NOT NULL,
      seller_address TEXT NOT NULL,
      token_code_hash TEXT NOT NULL,
      token_id TEXT NOT NULL,
      token_symbol TEXT,
      token_decimals INTEGER,
      deposit_amount TEXT NOT NULL,
      buy_escrow_vout INTEGER NOT NULL DEFAULT 0,
      deposit_token_vout INTEGER NOT NULL DEFAULT 0,
      deposit_token_input_index INTEGER,
      prep_tx_id TEXT NOT NULL,
      prep_tx_hex TEXT NOT NULL,
      deposit_route_check_tx_id TEXT NOT NULL,
      deposit_route_check_tx_hex TEXT NOT NULL,
      deposit_tx_id TEXT NOT NULL,
      deposit_tx_hex TEXT NOT NULL,
      prev_token_tx_hex TEXT NOT NULL,
      settle_tx_id TEXT NOT NULL,
      settle_tx_hex TEXT NOT NULL,
      refund_check_tx_id TEXT,
      refund_tx_id TEXT,
      stage TEXT NOT NULL,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_mrc721_ft_swap_checkpoints_metabot
      ON mrc721_ft_swap_checkpoints(metabot_id, stage, updated_at DESC);
  `);
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_mrc721_ft_swap_checkpoints_item
      ON mrc721_ft_swap_checkpoints(item_pin_id, created_at DESC);
  `);

  // Idempotent column heal for future database upgrades
  try {
    const orderCols =
      (db.exec('PRAGMA table_info(mrc721_contract_orders)')[0]?.values?.map((r) => String(r[1])) as string[]) || [];
    const addOrderCol = (name: string, ddl: string) => {
      if (!orderCols.includes(name)) db.run(`ALTER TABLE mrc721_contract_orders ADD COLUMN ${ddl}`);
    };
    addOrderCol('checkpoint_id', 'checkpoint_id TEXT');
    addOrderCol('error_message', 'error_message TEXT');

    const cpCols =
      (db.exec('PRAGMA table_info(mrc721_ft_swap_checkpoints)')[0]?.values?.map((r) => String(r[1])) as string[]) || [];
    const addCpCol = (name: string, ddl: string) => {
      if (!cpCols.includes(name)) db.run(`ALTER TABLE mrc721_ft_swap_checkpoints ADD COLUMN ${ddl}`);
    };
    addCpCol('deposit_token_input_index', 'deposit_token_input_index INTEGER');
    addCpCol('refund_check_tx_id', 'refund_check_tx_id TEXT');
    addCpCol('refund_tx_id', 'refund_tx_id TEXT');
    addCpCol('last_error', 'last_error TEXT');
  } catch (err) {
    console.warn('[mrc721ContractSwapService] schema heal warning:', err);
  }
}

function rowToContractOrder(cols: string[], vals: unknown[]): Mrc721ContractOrderRecord {
  const r: Record<string, unknown> = {};
  cols.forEach((c, idx) => {
    r[c] = vals[idx];
  });
  return {
    orderId: String(r.order_id ?? ''),
    metabotId: Number(r.metabot_id ?? 0),
    role: (r.role === 'buyer' ? 'buyer' : 'seller'),
    paymentType: (r.payment_type === 'ft' ? 'ft' : 'space'),
    itemPinId: String(r.item_pin_id ?? ''),
    collectionPinId: r.collection_pin_id != null ? String(r.collection_pin_id) : null,
    collectionName: r.collection_name != null ? String(r.collection_name) : null,
    itemName: r.item_name != null ? String(r.item_name) : null,
    cover: r.cover != null ? String(r.cover) : null,
    listingOutpoint: String(r.listing_outpoint ?? ''),
    contractAddress: r.contract_address != null ? String(r.contract_address) : null,
    lockingScriptHex: r.locking_script_hex != null ? String(r.locking_script_hex) : null,
    itemSats: Number(r.item_sats ?? MRC721_CONTRACT_DUST_LIMIT),
    sellerAddress: String(r.seller_address ?? ''),
    buyerAddress: r.buyer_address != null ? String(r.buyer_address) : null,
    priceSats: r.price_sats != null ? String(r.price_sats) : null,
    tokenCodeHash: r.token_code_hash != null ? String(r.token_code_hash) : null,
    tokenId: r.token_id != null ? String(r.token_id) : null,
    tokenSymbol: r.token_symbol != null ? String(r.token_symbol) : null,
    tokenDecimals: r.token_decimals != null ? Number(r.token_decimals) : null,
    tokenAmount: r.token_amount != null ? String(r.token_amount) : null,
    feeAddress: r.fee_address != null ? String(r.fee_address) : null,
    feeAmount: r.fee_amount != null ? String(r.fee_amount) : null,
    totalAmount: String(r.total_amount ?? '0'),
    status: String(r.status ?? 'listed') as Mrc721ContractOrderStatus,
    listTxId: r.list_tx_id != null ? String(r.list_tx_id) : null,
    settleTxId: r.settle_tx_id != null ? String(r.settle_tx_id) : null,
    cancelTxId: r.cancel_tx_id != null ? String(r.cancel_tx_id) : null,
    refundTxId: r.refund_tx_id != null ? String(r.refund_tx_id) : null,
    checkpointId: r.checkpoint_id != null ? String(r.checkpoint_id) : null,
    errorMessage: r.error_message != null ? String(r.error_message) : null,
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

function rowToCheckpoint(cols: string[], vals: unknown[]): Mrc721FtSwapCheckpointRecord {
  const r: Record<string, unknown> = {};
  cols.forEach((c, idx) => {
    r[c] = vals[idx];
  });
  return {
    checkpointId: String(r.checkpoint_id ?? ''),
    metabotId: Number(r.metabot_id ?? 0),
    buyerAddress: String(r.buyer_address ?? ''),
    itemPinId: String(r.item_pin_id ?? ''),
    listingOutpoint: String(r.listing_outpoint ?? ''),
    lockingScriptHex: String(r.locking_script_hex ?? ''),
    itemSats: Number(r.item_sats ?? MRC721_CONTRACT_DUST_LIMIT),
    sellerAddress: String(r.seller_address ?? ''),
    tokenCodeHash: String(r.token_code_hash ?? ''),
    tokenId: String(r.token_id ?? ''),
    tokenSymbol: r.token_symbol != null ? String(r.token_symbol) : null,
    tokenDecimals: r.token_decimals != null ? Number(r.token_decimals) : null,
    depositAmount: String(r.deposit_amount ?? '0'),
    buyEscrowVout: Number(r.buy_escrow_vout ?? 0),
    depositTokenVout: Number(r.deposit_token_vout ?? 0),
    depositTokenInputIndex: r.deposit_token_input_index != null ? Number(r.deposit_token_input_index) : null,
    prepTxId: String(r.prep_tx_id ?? ''),
    prepTxHex: String(r.prep_tx_hex ?? ''),
    depositRouteCheckTxId: String(r.deposit_route_check_tx_id ?? ''),
    depositRouteCheckTxHex: String(r.deposit_route_check_tx_hex ?? ''),
    depositTxId: String(r.deposit_tx_id ?? ''),
    depositTxHex: String(r.deposit_tx_hex ?? ''),
    prevTokenTxHex: String(r.prev_token_tx_hex ?? ''),
    settleTxId: String(r.settle_tx_id ?? ''),
    settleTxHex: String(r.settle_tx_hex ?? ''),
    refundCheckTxId: r.refund_check_tx_id != null ? String(r.refund_check_tx_id) : null,
    refundTxId: r.refund_tx_id != null ? String(r.refund_tx_id) : null,
    stage: String(r.stage ?? 'prepared') as Mrc721FtSwapCheckpointStage,
    lastError: r.last_error != null ? String(r.last_error) : null,
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

export function upsertMrc721ContractOrder(
  db: SqliteDatabase,
  record: Omit<Mrc721ContractOrderRecord, 'createdAt' | 'updatedAt'> & { nowMs?: number },
): Mrc721ContractOrderRecord {
  ensureMrc721ContractSwapTables(db);
  const now = record.nowMs ?? Date.now();
  db.run(
    `INSERT INTO mrc721_contract_orders (
      order_id, metabot_id, role, payment_type, item_pin_id,
      collection_pin_id, collection_name, item_name, cover,
      listing_outpoint, contract_address, locking_script_hex, item_sats,
      seller_address, buyer_address, price_sats,
      token_code_hash, token_id, token_symbol, token_decimals, token_amount,
      fee_address, fee_amount, total_amount, status,
      list_tx_id, settle_tx_id, cancel_tx_id, refund_tx_id,
      checkpoint_id, error_message, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(order_id) DO UPDATE SET
      buyer_address = COALESCE(excluded.buyer_address, mrc721_contract_orders.buyer_address),
      status = excluded.status,
      settle_tx_id = COALESCE(excluded.settle_tx_id, mrc721_contract_orders.settle_tx_id),
      cancel_tx_id = COALESCE(excluded.cancel_tx_id, mrc721_contract_orders.cancel_tx_id),
      refund_tx_id = COALESCE(excluded.refund_tx_id, mrc721_contract_orders.refund_tx_id),
      checkpoint_id = COALESCE(excluded.checkpoint_id, mrc721_contract_orders.checkpoint_id),
      error_message = excluded.error_message,
      updated_at = excluded.updated_at`,
    [
      record.orderId,
      record.metabotId,
      record.role,
      record.paymentType,
      record.itemPinId.toLowerCase(),
      record.collectionPinId,
      record.collectionName,
      record.itemName,
      record.cover,
      record.listingOutpoint.toLowerCase(),
      record.contractAddress,
      record.lockingScriptHex,
      record.itemSats,
      record.sellerAddress,
      record.buyerAddress,
      record.priceSats,
      record.tokenCodeHash,
      record.tokenId,
      record.tokenSymbol,
      record.tokenDecimals,
      record.tokenAmount,
      record.feeAddress,
      record.feeAmount,
      record.totalAmount,
      record.status,
      record.listTxId,
      record.settleTxId,
      record.cancelTxId,
      record.refundTxId,
      record.checkpointId,
      record.errorMessage,
      now,
      now,
    ],
  );
  const res = db.exec('SELECT * FROM mrc721_contract_orders WHERE order_id = ? LIMIT 1', [record.orderId]);
  return rowToContractOrder(res[0].columns, res[0].values[0]);
}

export function listLocalMrc721ContractOrders(
  db: SqliteDatabase,
  filter: {
    metabotId?: number;
    role?: 'seller' | 'buyer';
    status?: Mrc721ContractOrderStatus;
    itemPinId?: string;
    listingOutpoint?: string;
    limit?: number;
  } = {},
): Mrc721ContractOrderRecord[] {
  ensureMrc721ContractSwapTables(db);
  const clauses: string[] = [];
  const bind: Array<string | number> = [];
  if (Number.isInteger(filter.metabotId) && Number(filter.metabotId) > 0) {
    clauses.push('metabot_id = ?');
    bind.push(Number(filter.metabotId));
  }
  if (filter.role) {
    clauses.push('role = ?');
    bind.push(filter.role);
  }
  if (filter.status) {
    clauses.push('status = ?');
    bind.push(filter.status);
  }
  if (filter.itemPinId?.trim()) {
    clauses.push('item_pin_id = ?');
    bind.push(filter.itemPinId.trim().toLowerCase());
  }
  if (filter.listingOutpoint?.trim()) {
    clauses.push('listing_outpoint = ?');
    bind.push(filter.listingOutpoint.trim().toLowerCase());
  }
  const limit = Math.min(Math.max(1, filter.limit ?? 50), 200);
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = db.exec(
    `SELECT * FROM mrc721_contract_orders ${whereSql} ORDER BY created_at DESC LIMIT ?`,
    [...bind, limit],
  );
  if (!res[0]) return [];
  return res[0].values.map((v) => rowToContractOrder(res[0].columns, v));
}

export function insertMrc721FtSwapCheckpoint(
  db: SqliteDatabase,
  input: Omit<Mrc721FtSwapCheckpointRecord, 'createdAt' | 'updatedAt'> & { nowMs?: number },
): Mrc721FtSwapCheckpointRecord {
  ensureMrc721ContractSwapTables(db);
  const now = input.nowMs ?? Date.now();
  db.run(
    `INSERT INTO mrc721_ft_swap_checkpoints (
      checkpoint_id, metabot_id, buyer_address, item_pin_id, listing_outpoint,
      locking_script_hex, item_sats, seller_address, token_code_hash, token_id,
      token_symbol, token_decimals, deposit_amount, buy_escrow_vout,
      deposit_token_vout, deposit_token_input_index,
      prep_tx_id, prep_tx_hex,
      deposit_route_check_tx_id, deposit_route_check_tx_hex,
      deposit_tx_id, deposit_tx_hex, prev_token_tx_hex,
      settle_tx_id, settle_tx_hex,
      refund_check_tx_id, refund_tx_id, stage, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.checkpointId,
      input.metabotId,
      input.buyerAddress,
      input.itemPinId.toLowerCase(),
      input.listingOutpoint.toLowerCase(),
      input.lockingScriptHex.toLowerCase(),
      input.itemSats,
      input.sellerAddress,
      input.tokenCodeHash.toLowerCase(),
      input.tokenId.toLowerCase(),
      input.tokenSymbol,
      input.tokenDecimals,
      input.depositAmount,
      input.buyEscrowVout,
      input.depositTokenVout,
      input.depositTokenInputIndex,
      input.prepTxId.toLowerCase(),
      input.prepTxHex.toLowerCase(),
      input.depositRouteCheckTxId.toLowerCase(),
      input.depositRouteCheckTxHex.toLowerCase(),
      input.depositTxId.toLowerCase(),
      input.depositTxHex.toLowerCase(),
      input.prevTokenTxHex.toLowerCase(),
      input.settleTxId.toLowerCase(),
      input.settleTxHex.toLowerCase(),
      input.refundCheckTxId,
      input.refundTxId,
      input.stage,
      input.lastError,
      now,
      now,
    ],
  );
  return getMrc721FtSwapCheckpoint(db, input.checkpointId)!;
}

export function updateMrc721FtSwapCheckpointStage(
  db: SqliteDatabase,
  checkpointId: string,
  patch: {
    stage: Mrc721FtSwapCheckpointStage;
    lastError?: string | null;
    refundCheckTxId?: string | null;
    refundTxId?: string | null;
    nowMs?: number;
  },
): Mrc721FtSwapCheckpointRecord | null {
  ensureMrc721ContractSwapTables(db);
  const now = patch.nowMs ?? Date.now();
  db.run(
    `UPDATE mrc721_ft_swap_checkpoints
     SET stage = ?,
         last_error = ?,
         refund_check_tx_id = COALESCE(?, refund_check_tx_id),
         refund_tx_id = COALESCE(?, refund_tx_id),
         updated_at = ?
     WHERE checkpoint_id = ?`,
    [
      patch.stage,
      patch.lastError ?? null,
      patch.refundCheckTxId ?? null,
      patch.refundTxId ?? null,
      now,
      checkpointId,
    ],
  );
  return getMrc721FtSwapCheckpoint(db, checkpointId);
}

export function getMrc721FtSwapCheckpoint(
  db: SqliteDatabase,
  checkpointId: string,
): Mrc721FtSwapCheckpointRecord | null {
  ensureMrc721ContractSwapTables(db);
  const res = db.exec(
    'SELECT * FROM mrc721_ft_swap_checkpoints WHERE checkpoint_id = ? LIMIT 1',
    [checkpointId],
  );
  if (!res[0]?.values?.[0]) return null;
  return rowToCheckpoint(res[0].columns, res[0].values[0]);
}

export function listMrc721FtSwapCheckpoints(
  db: SqliteDatabase,
  filter: {
    metabotId?: number;
    itemPinId?: string;
    stages?: Mrc721FtSwapCheckpointStage[];
    limit?: number;
  } = {},
): Mrc721FtSwapCheckpointRecord[] {
  ensureMrc721ContractSwapTables(db);
  const clauses: string[] = [];
  const bind: Array<string | number> = [];
  if (Number.isInteger(filter.metabotId) && Number(filter.metabotId) > 0) {
    clauses.push('metabot_id = ?');
    bind.push(Number(filter.metabotId));
  }
  if (filter.itemPinId?.trim()) {
    clauses.push('item_pin_id = ?');
    bind.push(filter.itemPinId.trim().toLowerCase());
  }
  if (Array.isArray(filter.stages) && filter.stages.length > 0) {
    clauses.push(`stage IN (${filter.stages.map(() => '?').join(', ')})`);
    bind.push(...filter.stages);
  }
  const limit = Math.min(Math.max(1, filter.limit ?? 50), 200);
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = db.exec(
    `SELECT * FROM mrc721_ft_swap_checkpoints ${whereSql} ORDER BY updated_at DESC LIMIT ?`,
    [...bind, limit],
  );
  if (!res[0]) return [];
  return res[0].values.map((v) => rowToCheckpoint(res[0].columns, v));
}

// ============================================================================
// Formatting & FT Metadata Hydration
// ============================================================================

export function formatSpaceSatsDisplay(satsRaw: string | number | bigint): string {
  const sats = BigInt(String(satsRaw ?? '0').trim() || '0');
  return formatBaseSupplyToDisplay(sats, 8);
}

const ftMetadataCache = new Map<
  string,
  { meta: ResolvedMvcFtMetadata | null; expiresAt: number }
>();

export function resetMrc721ContractSwapCachesForTests(): void {
  ftMetadataCache.clear();
  cachedContractConfig = null;
}

export async function resolveFtMetadataByGenesis(params: {
  tokenCodeHash: string;
  tokenId: string;
  db?: SqliteDatabase | null;
  fetchImpl?: typeof fetch;
}): Promise<ResolvedMvcFtMetadata | null> {
  const codeHash = String(params.tokenCodeHash || '').trim().toLowerCase();
  const tokenId = String(params.tokenId || '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(codeHash) || !/^[0-9a-f]{40}$/.test(tokenId)) {
    return null;
  }
  const cacheKey = `${codeHash}:${tokenId}`;
  const cached = ftMetadataCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.meta;
  }

  // 1. Check local SQLite mvc_ft_issuances table first (instant, 0-conf safe)
  if (params.db) {
    try {
      const local = findMvcFtIssuanceByToken(params.db, { genesis: tokenId });
      if (local && local.codehash.toLowerCase() === codeHash) {
        const meta: ResolvedMvcFtMetadata = {
          tokenCodeHash: codeHash,
          tokenId,
          tokenSymbol: local.tokenSymbol,
          tokenName: local.tokenName,
          tokenDecimals: local.decimals,
          sensibleId: local.sensibleId,
        };
        ftMetadataCache.set(cacheKey, { meta, expiresAt: Date.now() + FT_META_CACHE_TTL_MS });
        return meta;
      }
    } catch {
      // ignore local lookup error
    }
  }

  // 2. Query open-api-mvc FT summary / genesis info
  const fetchFn = params.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(
      `${MVC_OPEN_API_HOST}/contract/ft/genesis/${encodeURIComponent(codeHash)}/${encodeURIComponent(tokenId)}/info`,
      { signal: AbortSignal.timeout(4000) },
    );
    if (res.ok) {
      const data = (await res.json()) as Record<string, unknown> | null;
      const symbol = String(data?.symbol ?? '').trim();
      const name = String(data?.name ?? symbol).trim();
      const dec = Number(data?.decimal ?? data?.decimals);
      if (symbol && Number.isInteger(dec) && dec >= 0 && dec <= 18) {
        const meta: ResolvedMvcFtMetadata = {
          tokenCodeHash: codeHash,
          tokenId,
          tokenSymbol: symbol,
          tokenName: name || symbol,
          tokenDecimals: dec,
          sensibleId: typeof data?.sensibleId === 'string' ? data.sensibleId : undefined,
          tokenIcon: typeof data?.icon === 'string' && data.icon ? data.icon : undefined,
        };
        ftMetadataCache.set(cacheKey, { meta, expiresAt: Date.now() + FT_META_CACHE_TTL_MS });
        return meta;
      }
    }
  } catch {
    // non-fatal; cache brief negative entry to avoid repeated stalls
  }

  ftMetadataCache.set(cacheKey, { meta: null, expiresAt: Date.now() + 60_000 });
  return null;
}

function normalizeRawContractListing(raw: Record<string, unknown>): Mrc721ContractListing {
  const paymentType = raw.paymentType === 'ft' || Number(raw.protoType) === 105 ? 'ft' : 'space';
  const protoType = Number(raw.protoType || (paymentType === 'ft' ? 105 : 104));
  const priceSats = raw.priceSats != null ? Number(raw.priceSats) : undefined;
  const feeAmountSats = raw.feeAmountSats != null ? Number(raw.feeAmountSats) : undefined;
  const totalPriceSats =
    raw.totalPriceSats != null
      ? String(raw.totalPriceSats)
      : paymentType === 'space' && priceSats != null
        ? (BigInt(priceSats) + BigInt(feeAmountSats ?? 0)).toString()
        : undefined;

  const tokenAmount = raw.tokenAmount != null ? String(raw.tokenAmount) : undefined;
  const feeAmount = raw.feeAmount != null ? String(raw.feeAmount) : '0';
  const totalTokenAmount =
    raw.totalTokenAmount != null
      ? String(raw.totalTokenAmount)
      : paymentType === 'ft' && tokenAmount != null
        ? (BigInt(tokenAmount) + BigInt(feeAmount || '0')).toString()
        : undefined;

  const tokenDecimals =
    raw.tokenDecimals != null && Number.isInteger(Number(raw.tokenDecimals))
      ? Number(raw.tokenDecimals)
      : undefined;

  return {
    itemPinId: String(raw.itemPinId ?? '').trim().toLowerCase(),
    collectionPinId: raw.collectionPinId ? String(raw.collectionPinId) : undefined,
    collectionName: raw.collectionName ? String(raw.collectionName) : undefined,
    caVerified: Boolean(raw.caVerified),
    itemName: raw.itemName ? String(raw.itemName) : undefined,
    itemNumber: raw.itemNumber != null ? Number(raw.itemNumber) : undefined,
    cover: raw.cover ? String(raw.cover) : undefined,
    metadata: raw.metadata ? String(raw.metadata) : undefined,
    active: Boolean(raw.active ?? raw.status === 'active'),
    status: String(raw.status ?? (raw.active ? 'active' : 'unknown')),
    protoType,
    paymentType,
    scriptCodeHash: String(raw.scriptCodeHash ?? ''),
    contractAddress: String(raw.contractAddress ?? ''),
    lockingScriptHex: String(raw.lockingScriptHex ?? ''),
    listingOutpoint: String(raw.listingOutpoint ?? '').trim().toLowerCase(),
    listingTxId: String(raw.listingTxId ?? '').trim().toLowerCase(),
    listingHeight: raw.listingHeight != null ? Number(raw.listingHeight) : undefined,
    itemSats: Number(raw.itemSats ?? MRC721_CONTRACT_DUST_LIMIT),
    sellerAddress: String(raw.sellerAddress ?? ''),
    sellerHash160: raw.sellerHash160 ? String(raw.sellerHash160) : undefined,
    sellerMetaId: raw.sellerMetaId ? String(raw.sellerMetaId) : undefined,
    seller:
      raw.seller && typeof raw.seller === 'object'
        ? (raw.seller as Mrc721SellerProfile)
        : undefined,
    priceSats,
    feeAmountSats,
    totalPriceSats,
    totalPriceSpaceDisplay:
      totalPriceSats != null ? formatSpaceSatsDisplay(totalPriceSats) : undefined,
    tokenCodeHash: raw.tokenCodeHash ? String(raw.tokenCodeHash).toLowerCase() : undefined,
    tokenId: (raw.tokenId ?? raw.tokenID)
      ? String(raw.tokenId ?? raw.tokenID).toLowerCase()
      : undefined,
    tokenAmount,
    totalTokenAmount,
    tokenSymbol: raw.tokenSymbol ? String(raw.tokenSymbol) : undefined,
    tokenName: raw.tokenName ? String(raw.tokenName) : undefined,
    tokenDecimals,
    tokenIcon: raw.tokenIcon ? String(raw.tokenIcon) : undefined,
    tokenDisplay:
      raw.tokenDisplay != null
        ? String(raw.tokenDisplay)
        : tokenAmount != null && tokenDecimals != null
          ? formatBaseSupplyToDisplay(tokenAmount, tokenDecimals)
          : undefined,
    feeTokenDisplay:
      raw.feeTokenDisplay != null
        ? String(raw.feeTokenDisplay)
        : paymentType === 'ft' && tokenDecimals != null
          ? formatBaseSupplyToDisplay(feeAmount, tokenDecimals)
          : undefined,
    totalTokenDisplay:
      raw.totalTokenDisplay != null
        ? String(raw.totalTokenDisplay)
        : totalTokenAmount != null && tokenDecimals != null
          ? formatBaseSupplyToDisplay(totalTokenAmount, tokenDecimals)
          : undefined,
    feeAddress: raw.feeAddress ? String(raw.feeAddress) : undefined,
    feeHash160: raw.feeHash160 ? String(raw.feeHash160) : undefined,
    feeAmount,
    highFee: Boolean(raw.highFee),
    salt: raw.salt ? String(raw.salt) : undefined,
    chainName: raw.chainName ? String(raw.chainName) : 'mvc',
    listedAt: raw.listedAt != null ? Number(raw.listedAt) : undefined,
    updatedAt: raw.updatedAt != null ? Number(raw.updatedAt) : undefined,
    confirmed: raw.confirmed != null ? Boolean(raw.confirmed) : undefined,
  };
}

export async function hydrateContractListingFtMetadata(
  listing: Mrc721ContractListing,
  opts: { db?: SqliteDatabase | null; fetchImpl?: typeof fetch } = {},
): Promise<Mrc721ContractListing> {
  if (listing.paymentType !== 'ft' || !listing.tokenCodeHash || !listing.tokenId) {
    return listing;
  }
  if (listing.tokenSymbol && listing.tokenDecimals != null && listing.totalTokenDisplay) {
    return listing;
  }
  const meta = await resolveFtMetadataByGenesis({
    tokenCodeHash: listing.tokenCodeHash,
    tokenId: listing.tokenId,
    db: opts.db,
    fetchImpl: opts.fetchImpl,
  });
  if (!meta) return listing;
  return {
    ...listing,
    tokenSymbol: listing.tokenSymbol || meta.tokenSymbol,
    tokenName: listing.tokenName || meta.tokenName,
    tokenDecimals: listing.tokenDecimals ?? meta.tokenDecimals,
    tokenIcon: listing.tokenIcon || meta.tokenIcon,
    tokenDisplay:
      listing.tokenAmount != null
        ? formatBaseSupplyToDisplay(listing.tokenAmount, meta.tokenDecimals)
        : listing.tokenDisplay,
    feeTokenDisplay:
      listing.feeAmount != null
        ? formatBaseSupplyToDisplay(listing.feeAmount, meta.tokenDecimals)
        : listing.feeTokenDisplay,
    totalTokenDisplay:
      listing.totalTokenAmount != null
        ? formatBaseSupplyToDisplay(listing.totalTokenAmount, meta.tokenDecimals)
        : listing.totalTokenDisplay,
  };
}

// ============================================================================
// Indexer Read Layer (`metaso-p2p` `/api/mrc721/contract/*`)
// ============================================================================

let cachedContractConfig: { config: Mrc721ContractConfig; expiresAt: number } | null = null;

function buildContractApiUrl(
  localPath: string,
  query: Record<string, string | number | boolean | undefined>,
): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === '') continue;
    params.set(k, String(v));
  }
  const qs = params.toString();
  return `${getMetasoApiBase()}${localPath}${qs ? `?${qs}` : ''}`;
}

async function fetchContractJson(
  localPath: string,
  query: Record<string, string | number | boolean | undefined>,
  fetchImpl?: typeof fetch,
): Promise<unknown> {
  const url = buildContractApiUrl(localPath, query);
  const response = fetchImpl
    ? await fetchImpl(url, { signal: AbortSignal.timeout(10_000) })
    : await fetchFromLocalOrFallback(localPath, url);
  let json: { code?: number; message?: string; data?: unknown } | null = null;
  try {
    json = (await response.json()) as { code?: number; message?: string; data?: unknown };
  } catch {
    json = null;
  }
  if (!response.ok) {
    throw Object.assign(new Error(`contract index read failed (HTTP ${response.status}): ${localPath}`), {
      mrc721Status: response.status,
      mrc721Code: json?.code,
    });
  }
  if (json?.code !== 1) {
    throw Object.assign(
      new Error(`contract index read failed: ${json?.message || `code ${json?.code}`}`),
      { mrc721Code: json?.code },
    );
  }
  return json.data;
}

export function assertMrc721ContractConfigMatchesSdk(config: Mrc721ContractConfig): void {
  const spaceHash = config?.contracts?.mrc721SellForSpace?.scriptCodeHash?.toLowerCase();
  const ftHash = config?.contracts?.mrc721SellForToken?.scriptCodeHash?.toLowerCase();
  if (spaceHash && spaceHash !== MRC721_SELL_SPACE_SCRIPT_CODE_HASH) {
    throw new Error(
      `Mrc721SellForSpace scriptCodeHash mismatch: indexer=${spaceHash}, bundled=${MRC721_SELL_SPACE_SCRIPT_CODE_HASH}`,
    );
  }
  if (ftHash && ftHash !== MRC721_SELL_FT_SCRIPT_CODE_HASH) {
    throw new Error(
      `Mrc721SellForToken scriptCodeHash mismatch: indexer=${ftHash}, bundled=${MRC721_SELL_FT_SCRIPT_CODE_HASH}`,
    );
  }
}

export async function fetchMrc721ContractConfig(opts?: {
  forceRefresh?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<Mrc721ContractConfig> {
  if (!opts?.forceRefresh && cachedContractConfig && cachedContractConfig.expiresAt > Date.now()) {
    return cachedContractConfig.config;
  }
  const data = (await fetchContractJson(
    '/api/mrc721/contract/config',
    {},
    opts?.fetchImpl,
  )) as Mrc721ContractConfig;
  assertMrc721ContractConfigMatchesSdk(data);
  cachedContractConfig = { config: data, expiresAt: Date.now() + CONTRACT_CONFIG_TTL_MS };
  return data;
}

export async function fetchMrc721ContractListingInfo(params: {
  itemPinId: string;
  confirmedOnly?: boolean;
  db?: SqliteDatabase | null;
  fetchImpl?: typeof fetch;
}): Promise<Mrc721ContractListing | null> {
  const pinId = String(params.itemPinId || '').trim().toLowerCase();
  if (!isMrc721PinId(pinId)) return null;
  try {
    const raw = (await fetchContractJson(
      '/api/mrc721/contract/listing/info',
      {
        itemPinId: pinId,
        confirmedOnly: params.confirmedOnly ? '1' : undefined,
      },
      params.fetchImpl,
    )) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') return null;
    return await hydrateContractListingFtMetadata(normalizeRawContractListing(raw), {
      db: params.db,
      fetchImpl: params.fetchImpl,
    });
  } catch (err) {
    const status = (err as { mrc721Status?: number }).mrc721Status;
    const code = (err as { mrc721Code?: number }).mrc721Code;
    if (status === 404 || code === 40400 || code !== undefined) {
      return null;
    }
    throw err;
  }
}

export async function fetchMrc721ContractListings(
  query: Mrc721ContractListingQuery = {},
): Promise<Mrc721Page<Mrc721ContractListing>> {
  let resolvedCollectionPinId = query.collectionPinId?.trim() || undefined;
  let resolvedTokenId = query.tokenId?.trim().toLowerCase() || undefined;
  let resolvedTokenCodeHash = query.tokenCodeHash?.trim().toLowerCase() || undefined;

  // Client fallback for tokenSymbol filter via local issuance table if tokenId omitted
  if (!resolvedTokenId && query.tokenSymbol?.trim() && query.db) {
    const matches = listMvcFtIssuances(query.db, { symbol: query.tokenSymbol.trim(), limit: 5 });
    if (matches.length === 1) {
      resolvedTokenId = matches[0].genesis.toLowerCase();
      resolvedTokenCodeHash = resolvedTokenCodeHash || matches[0].codehash.toLowerCase();
    }
  }

  // Client fallback for collectionName -> collectionPinId when unique
  if (!resolvedCollectionPinId && query.collectionName?.trim() && !query.fetchImpl) {
    try {
      const colScan = await searchMrc721Collections({
        keyword: query.collectionName.trim(),
        maxPages: 3,
      });
      const exact = colScan.items.filter(
        (c) => (c.collectionName ?? '').toLowerCase() === query.collectionName!.trim().toLowerCase(),
      );
      if (exact.length === 1 && exact[0].pinid) {
        resolvedCollectionPinId = exact[0].pinid;
      }
    } catch {
      // fall back to client-side filtering below
    }
  }

  const activeParam =
    query.active === 'all'
      ? 'all'
      : query.active === false
        ? 'false'
        : 'true';

  const needsClientPostFilter = Boolean(
    query.keyword?.trim()
    || (query.collectionName?.trim() && !resolvedCollectionPinId)
    || query.caOnly
    || query.minPriceSats !== undefined
    || query.maxPriceSats !== undefined
    || (query.tokenSymbol?.trim() && !resolvedTokenId),
  );
  const requestedSize = Math.min(Math.max(1, query.size ?? 20), 100);
  const fetchSize = needsClientPostFilter ? Math.max(requestedSize, 60) : requestedSize;

  const rawData = await fetchContractJson(
    '/api/mrc721/contract/listings',
    {
      collectionPinId: resolvedCollectionPinId,
      collectionName: query.collectionName?.trim() || undefined,
      keyword: query.keyword?.trim() || undefined,
      itemPinId: query.itemPinId?.trim().toLowerCase() || undefined,
      seller: query.seller?.trim() || undefined,
      paymentType: query.paymentType,
      tokenId: resolvedTokenId,
      tokenCodeHash: resolvedTokenCodeHash,
      feeAddress: query.feeAddress?.trim() || undefined,
      includeHighFee: query.includeHighFee ? 'true' : undefined,
      caOnly: query.caOnly ? '1' : undefined,
      minPriceSats: query.minPriceSats !== undefined ? String(query.minPriceSats) : undefined,
      maxPriceSats: query.maxPriceSats !== undefined ? String(query.maxPriceSats) : undefined,
      active: activeParam,
      sort: query.sort ?? 'newest',
      size: fetchSize,
      cursor: query.cursor,
      confirmedOnly: query.confirmedOnly ? '1' : undefined,
    },
    query.fetchImpl,
  );

  const envelopeObj = rawData as { list?: unknown[]; cursor?: string } | unknown[] | null;
  const rawList = Array.isArray(envelopeObj)
    ? envelopeObj
    : Array.isArray(envelopeObj?.list)
      ? envelopeObj.list
      : [];
  const nextCursor =
    !Array.isArray(envelopeObj) && typeof envelopeObj?.cursor === 'string' && envelopeObj.cursor
      ? envelopeObj.cursor
      : undefined;

  let items = await Promise.all(
    rawList
      .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
      .map((r) =>
        hydrateContractListingFtMetadata(normalizeRawContractListing(r), {
          db: query.db,
          fetchImpl: query.fetchImpl,
        }),
      ),
  );

  // Client-side post-filtering guarantees exact behavior even before metaso-p2p P2 lands
  if (query.caOnly) {
    items = items.filter((item) => item.caVerified === true);
  }
  if (query.collectionName?.trim()) {
    const targetName = query.collectionName.trim().toLowerCase();
    items = items.filter((item) => (item.collectionName ?? '').toLowerCase().includes(targetName));
  }
  if (query.keyword?.trim()) {
    const kw = query.keyword.trim().toLowerCase();
    items = items.filter((item) => {
      const haystacks = [
        item.itemName,
        item.collectionName,
        item.itemPinId,
        item.collectionPinId,
        item.seller?.name,
        item.sellerAddress,
        item.tokenSymbol,
      ];
      return haystacks.some((h) => typeof h === 'string' && h.toLowerCase().includes(kw));
    });
  }
  if (query.tokenSymbol?.trim()) {
    const sym = query.tokenSymbol.trim().toLowerCase();
    items = items.filter((item) => (item.tokenSymbol ?? '').toLowerCase() === sym);
  }
  if (query.minPriceSats !== undefined) {
    const min = BigInt(query.minPriceSats);
    items = items.filter(
      (item) => item.paymentType === 'space' && item.totalPriceSats != null && BigInt(item.totalPriceSats) >= min,
    );
  }
  if (query.maxPriceSats !== undefined) {
    const max = BigInt(query.maxPriceSats);
    items = items.filter(
      (item) => item.paymentType === 'space' && item.totalPriceSats != null && BigInt(item.totalPriceSats) <= max,
    );
  }

  return {
    items: items.slice(0, requestedSize),
    cursor: nextCursor,
  };
}

export async function fetchMrc721CollectionContractSummary(params: {
  collectionPinId: string;
  db?: SqliteDatabase | null;
  fetchImpl?: typeof fetch;
}): Promise<Mrc721CollectionContractSummary> {
  const page = await fetchMrc721ContractListings({
    collectionPinId: params.collectionPinId,
    active: true,
    sort: 'price_asc',
    size: 50,
    db: params.db,
    fetchImpl: params.fetchImpl,
  });
  const spaceListings = page.items.filter((i) => i.paymentType === 'space' && i.totalPriceSats != null);
  const ftListings = page.items.filter((i) => i.paymentType === 'ft');
  let floorPriceSats: string | null = null;
  for (const row of spaceListings) {
    const val = BigInt(row.totalPriceSats!);
    if (floorPriceSats === null || val < BigInt(floorPriceSats)) {
      floorPriceSats = val.toString();
    }
  }
  return {
    collectionPinId: params.collectionPinId,
    listedContractCount: page.items.length,
    spaceListingCount: spaceListings.length,
    ftListingCount: ftListings.length,
    floorPriceSats,
    floorPriceSpaceDisplay: floorPriceSats ? formatSpaceSatsDisplay(floorPriceSats) : null,
    sampleListings: page.items.slice(0, 6),
  };
}

/**
 * Merge direct wallet MRC-721 holdings (`/api/mrc721/address/item`) with active
 * on-chain contract listings created by the same seller (`ownerAddress = contract:<hash160>`)
 * so a seller's escrowed items stay visible with `escrowedInContract: true` + `activeContractListing`.
 */
export async function fetchMrc721HoldingsWithContractEscrow(params: {
  address: string;
  collectionPinId?: string;
  db?: SqliteDatabase | null;
  fetchImpl?: typeof fetch;
  fetchAddressItemsFn?: (args: { address: string; pinId?: string }) => Promise<Mrc721ItemSummary[]>;
}): Promise<Mrc721ItemWithContractState[]> {
  const address = String(params.address || '').trim();
  if (!address) return [];
  const fetchItems = params.fetchAddressItemsFn ?? fetchMrc721AddressItems;

  const [directRes, contractRes] = await Promise.allSettled([
    fetchItems({ address, pinId: params.collectionPinId }),
    fetchMrc721ContractListings({
      seller: address,
      collectionPinId: params.collectionPinId,
      active: true,
      size: 100,
      db: params.db,
      fetchImpl: params.fetchImpl,
    }),
  ]);

  const directItems = directRes.status === 'fulfilled' ? directRes.value : [];
  const contractListings = contractRes.status === 'fulfilled' ? contractRes.value.items : [];

  const byPinId = new Map<string, Mrc721ItemWithContractState>();
  for (const item of directItems) {
    const pinId = String(item.itemPinId || '').toLowerCase();
    if (!pinId) continue;
    byPinId.set(pinId, { ...item, escrowedInContract: false, activeContractListing: null });
  }

  for (const listing of contractListings) {
    const pinId = String(listing.itemPinId || '').toLowerCase();
    if (!pinId) continue;
    const existing = byPinId.get(pinId);
    if (existing) {
      byPinId.set(pinId, {
        ...existing,
        escrowedInContract: true,
        sellerAddress: listing.sellerAddress || address,
        activeContractListing: listing,
      });
    } else {
      byPinId.set(pinId, {
        itemPinId: listing.itemPinId,
        collectionPinId: listing.collectionPinId,
        collectionName: listing.collectionName,
        number: listing.itemNumber,
        name: listing.itemName,
        cover: listing.cover,
        metadata: listing.metadata,
        ownerAddress: listing.contractAddress,
        caVerified: listing.caVerified,
        output: listing.listingOutpoint,
        outputValue: listing.itemSats,
        escrowedInContract: true,
        sellerAddress: listing.sellerAddress || address,
        activeContractListing: listing,
      });
    }
  }

  return Array.from(byPinId.values());
}

// ============================================================================
// FT Token Resolver for Seller Listings
// ============================================================================

export async function resolveMvcFtTokenForContractListing(
  deps: Mrc721ContractSwapServiceDeps,
  params: {
    sellerAddress: string;
    tokenCodeHash?: string;
    tokenId?: string;
    sensibleId?: string;
    assetKey?: string;
    tokenSymbol?: string;
    allowedCodeHashes?: string[];
  },
): Promise<ResolvedMvcFtMetadata> {
  const db = deps.getDb?.() ?? null;
  const whitelist = (
    params.allowedCodeHashes?.length ? params.allowedCodeHashes : OFFICIAL_MAINNET_FT_CODE_HASHES
  ).map((h) => h.toLowerCase());

  const explicitCodeHash = params.tokenCodeHash?.trim().toLowerCase();
  const explicitTokenId = params.tokenId?.trim().toLowerCase();

  // 1. Check local issuance table
  if (db && (params.sensibleId || params.assetKey || explicitTokenId || params.tokenSymbol)) {
    const localHit = params.tokenSymbol && !params.sensibleId && !params.assetKey && !explicitTokenId
      ? listMvcFtIssuances(db, { symbol: params.tokenSymbol, limit: 2 })[0] ?? null
      : findMvcFtIssuanceByToken(db, {
          sensibleId: params.sensibleId,
          assetKey: params.assetKey,
          genesis: explicitTokenId,
        });
    if (localHit) {
      const ch = localHit.codehash.toLowerCase();
      if (!whitelist.includes(ch)) {
        throw new Error(`Token ${localHit.tokenSymbol} codeHash (${ch}) is not in official MVC FT whitelist`);
      }
      return {
        tokenCodeHash: ch,
        tokenId: localHit.genesis.toLowerCase(),
        tokenSymbol: localHit.tokenSymbol,
        tokenName: localHit.tokenName,
        tokenDecimals: localHit.decimals,
        sensibleId: localHit.sensibleId,
      };
    }
  }

  // 2. Check seller wallet FT balances (covers mainstream MVC FTs like MSP/MC/USDT as well as received FTs)
  const listAssets = deps.listWalletFtAssets ?? listMvcFtAssets;
  try {
    const assets = await listAssets(params.sellerAddress);
    const matched = assets.filter((a) => {
      if (explicitTokenId && a.genesis.toLowerCase() === explicitTokenId) return true;
      if (params.sensibleId && a.sensibleId?.toLowerCase() === params.sensibleId.trim().toLowerCase()) return true;
      if (params.tokenSymbol && a.symbol.toLowerCase() === params.tokenSymbol.trim().toLowerCase()) return true;
      return false;
    });
    if (matched.length > 1 && !explicitTokenId && !params.sensibleId) {
      throw new Error(
        `Multiple MVC FT tokens match symbol "${params.tokenSymbol}" (${matched.map((m) => `${m.symbol}:${m.genesis}`).join(', ')}). Pass token_id (genesis) explicitly.`,
      );
    }
    if (matched.length === 1) {
      const hit = matched[0];
      const ch = hit.codeHash.toLowerCase();
      if (!whitelist.includes(ch)) {
        throw new Error(`Token ${hit.symbol} codeHash (${ch}) is not in official MVC FT whitelist`);
      }
      return {
        tokenCodeHash: ch,
        tokenId: hit.genesis.toLowerCase(),
        tokenSymbol: hit.symbol,
        tokenName: hit.tokenName || hit.symbol,
        tokenDecimals: hit.decimal,
        sensibleId: hit.sensibleId,
        tokenIcon: hit.icon,
      };
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('Multiple MVC FT tokens')) {
      throw err;
    }
  }

  // 3. Explicit (tokenCodeHash + tokenId) resolved from open-api-mvc or raw fallback
  if (explicitTokenId) {
    const ch = explicitCodeHash || OFFICIAL_MAINNET_FT_CODE_HASHES[0];
    if (!whitelist.includes(ch)) {
      throw new Error(`tokenCodeHash ${ch} is not in official MVC FT whitelist`);
    }
    const meta = await resolveFtMetadataByGenesis({
      tokenCodeHash: ch,
      tokenId: explicitTokenId,
      db,
      fetchImpl: deps.fetchImpl,
    });
    if (meta) return meta;
    throw new Error(
      `Could not resolve decimals for MVC FT token_id=${explicitTokenId}. Pass token_decimals explicitly or verify the token genesis.`,
    );
  }

  throw new Error(
    `Could not resolve MVC FT token (${params.tokenSymbol || params.sensibleId || params.assetKey || 'unspecified'}). Pass token_id (40-hex genesis) + token_code_hash, or ensure the token is held/issued by this wallet.`,
  );
}

// ============================================================================
// Broadcast & Race Classification Helpers
// ============================================================================

async function defaultBroadcastMvcTx(rawTx: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  assertChainWriteAllowed();
  const response = await fetchImpl(`${METALET_HOST}/wallet-api/v3/tx/broadcast`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chain: 'mvc',
      net: NET,
      rawTx,
    }),
  });
  const json = (await response.json()) as { code?: number; message?: string; data?: string };
  return resolveBroadcastTxResult(rawTx, json);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getErrorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err && typeof (err as Error).message === 'string') {
    return (err as Error).message;
  }
  return String(err ?? '');
}

function isDefiniteConflictBroadcastError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('txn-mempool-conflict')
    || lower.includes('double spend')
    || lower.includes('already spent')
    || lower.includes('inputs-missingorspent')
  );
}

function isSpentOrConflictBroadcastError(message: string): boolean {
  const lower = message.toLowerCase();
  return isDefiniteConflictBroadcastError(lower) || lower.includes('missing inputs');
}

async function collectProtectedMrc721Outpoints(
  deps: Mrc721ContractSwapServiceDeps,
  walletAddress: string,
): Promise<string[]> {
  const fetchPage = deps.fetchAddressItemsPage ?? fetchMrc721AddressItemsPage;
  const protectedOutpoints = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let pageNumber = 0; pageNumber < MAX_PROTECTED_MRC721_PAGES; pageNumber += 1) {
    const page = await fetchPage({
      address: walletAddress,
      cursor,
      size: PROTECTED_MRC721_PAGE_SIZE,
      requireValidPage: true,
    });
    if (!page || !Array.isArray(page.items)) {
      throw new Error('Unable to verify held MRC-721 items before selecting transaction funding UTXOs.');
    }

    for (const item of page.items) {
      if (item?.burned === true) continue;
      const outpoint = typeof item?.output === 'string' ? item.output.trim().toLowerCase() : '';
      const match = /^([0-9a-f]{64}):(\d+)$/.exec(outpoint);
      if (!match || Number(match[2]) > 0xffffffff) {
        throw new Error('Cannot verify a held MRC-721 outpoint. Retry before selecting transaction funding.');
      }
      protectedOutpoints.add(`${match[1]}:${Number(match[2])}`);
    }

    const nextCursor = page.cursor;
    if (nextCursor == null || nextCursor === '') return [...protectedOutpoints];
    if (typeof nextCursor !== 'string' || !nextCursor.trim() || seenCursors.has(nextCursor)) {
      throw new Error('MRC-721 holdings pagination did not advance. Retry before selecting transaction funding.');
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  throw new Error(
    `MRC-721 holdings exceeded the ${MAX_PROTECTED_MRC721_PAGES}-page protection limit. Cannot select transaction funding.`,
  );
}

// ============================================================================
// High-Level Execution Flows: LIST / BUY / CANCEL / REFUND
// ============================================================================

export interface ListMrc721ContractInput {
  metabotId: number;
  itemPinId: string;
  paymentType: 'space' | 'ft';
  /** For SPACE: satoshis integer or decimal SPACE string when priceUnit='space'. */
  priceSats?: string | number | bigint;
  priceSpace?: string;
  /** For FT: human display amount (e.g. "100", "12.5") or exact base units via tokenAmountBase. */
  tokenPriceDisplay?: string;
  tokenAmountBase?: string;
  tokenCodeHash?: string;
  tokenId?: string;
  tokenSymbol?: string;
  tokenDecimals?: number;
  sensibleId?: string;
  assetKey?: string;
  /** Optional platform fee (defaults to 0 / NULL_ADDRESS per owner policy). */
  feeAddress?: string | null;
  feeAmount?: string | number | bigint;
  feeRate?: number;
  itemInfo?: Mrc721ItemSummary | null;
}

export interface ListMrc721ContractResult {
  orderId: string;
  txId: string;
  listingOutpoint: string;
  contractAddress: string;
  lockingScriptHex: string;
  paymentType: 'space' | 'ft';
  itemPinId: string;
  collectionPinId?: string;
  collectionName?: string;
  itemName?: string;
  cover?: string;
  itemSats: number;
  sellerAddress: string;
  priceSats?: string;
  totalPriceSats?: string;
  totalPriceSpaceDisplay?: string;
  tokenCodeHash?: string;
  tokenId?: string;
  tokenSymbol?: string;
  tokenDecimals?: number;
  tokenAmount?: string;
  totalTokenAmount?: string;
  totalTokenDisplay?: string;
  feeAddress?: string | null;
  feeAmount: string;
  minerFeeSats: number;
}

export async function listMrc721ContractItem(
  deps: Mrc721ContractSwapServiceDeps,
  input: ListMrc721ContractInput,
): Promise<ListMrc721ContractResult> {
  const pinId = String(input.itemPinId || '').trim().toLowerCase();
  if (!isMrc721PinId(pinId)) {
    throw new Error('mrc721_sell requires a valid item pin_id (<64-hex txid>i<vout>)');
  }
  const sellerAddress = deps.metabotStore.getMetabotById(input.metabotId)?.mvc_address?.trim() ?? '';
  if (!sellerAddress) {
    throw new Error('Session MetaBot has no MVC address');
  }

  const fetchItem = deps.fetchItemInfo ?? ((id: string) => fetchMrc721ItemInfo({ pinId: id }));
  const item = input.itemInfo !== undefined ? input.itemInfo : await fetchItem(pinId);
  if (!item) {
    throw new Error(
      `MRC-721 item ${pinId} is not indexed yet. Wait for confirmation or verify with mrc721_item_info first.`,
    );
  }
  if (item.burned) {
    throw new Error(`MRC-721 item ${pinId} is burned and cannot be listed`);
  }
  if (item.genesisChainName && item.genesisChainName !== 'mvc') {
    throw new Error(`MRC-721 item ${pinId} is on ${item.genesisChainName}; MVC contract swap requires MVC items`);
  }
  if (item.ownerAddress && item.ownerAddress !== sellerAddress) {
    if (item.ownerAddress.startsWith('contract:')) {
      throw new Error(
        `MRC-721 item ${pinId} is already locked in an on-chain contract (${item.ownerAddress}). Cancel the existing listing with mrc721_cancel before re-listing.`,
      );
    }
    throw new Error(
      `MRC-721 item ${pinId} is owned by ${item.ownerAddress}, not this MetaBot (${sellerAddress})`,
    );
  }

  const outMatch = /^([0-9a-fA-F]{64}):(\d+)$/.exec(String(item.output ?? '').trim());
  const outputValue = Number(item.outputValue);
  if (!outMatch || !Number.isInteger(outputValue) || outputValue <= 0) {
    throw new Error(`MRC-721 item ${pinId} has no spendable UTXO in the index (output=${item.output || 'none'})`);
  }
  const nftUtxo = {
    txId: outMatch[1].toLowerCase(),
    outputIndex: Number(outMatch[2]),
    satoshis: outputValue,
  };

  // Best-effort config sanity check
  let allowedCodeHashes = [...OFFICIAL_MAINNET_FT_CODE_HASHES];
  try {
    const cfg = await (deps.fetchContractConfig
      ? deps.fetchContractConfig()
      : fetchMrc721ContractConfig({ fetchImpl: deps.fetchImpl }));
    if (cfg) {
      assertMrc721ContractConfigMatchesSdk(cfg);
      if (Array.isArray(cfg.allowedFtTokenCodeHashes) && cfg.allowedFtTokenCodeHashes.length > 0) {
        allowedCodeHashes = cfg.allowedFtTokenCodeHashes;
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('scriptCodeHash mismatch')) {
      throw err;
    }
  }

  const protectedNftOutpoints = await collectProtectedMrc721Outpoints(deps, sellerAddress);
  const excludeForFunding = protectedNftOutpoints.filter(
    (op) => op !== `${nftUtxo.txId}:${nftUtxo.outputIndex}`,
  );
  const feeRate = input.feeRate ?? deps.getFeeRate?.() ?? 1;
  const buildRawTx = deps.buildRawTx ?? buildMrc721ContractSwapRawTx;
  const broadcastTx =
    deps.broadcastTx ?? ((raw: string) => defaultBroadcastMvcTx(raw, deps.fetchImpl));
  const db = deps.getDb?.() ?? null;

  const feeAddress = input.feeAddress?.trim() || null;
  if (feeAddress && !isMvcAddress(feeAddress)) {
    throw new Error(`Invalid feeAddress: ${feeAddress}`);
  }
  const rawFeeAmount = input.feeAmount;
  const hasFeeAmount = rawFeeAmount !== undefined && rawFeeAmount !== null && String(rawFeeAmount).trim() !== '';
  let feeAmountBig = 0n;
  if (feeAddress) {
    if (!hasFeeAmount) throw new Error('feeAmount is required when feeAddress is provided');
    try {
      feeAmountBig = BigInt(String(rawFeeAmount).trim());
    } catch {
      throw new Error('feeAmount must be a positive integer');
    }
    if (feeAmountBig <= 0n) throw new Error('feeAmount must be positive when feeAddress is provided');
  } else if (hasFeeAmount) {
    try {
      feeAmountBig = BigInt(String(rawFeeAmount).trim());
    } catch {
      throw new Error('feeAmount must be an integer');
    }
    if (feeAmountBig !== 0n) throw new Error('feeAddress is required when feeAmount is non-zero');
  }
  const assertFeeWithinCap = (priceBig: bigint, unit: string): void => {
    if (feeAddress && feeAmountBig > 0n) {
      if (feeAmountBig >= priceBig) {
        throw new Error(`feeAmount must be less than the listing price (${unit})`);
      }
      if (feeAmountBig * 100n > priceBig * 20n) {
        throw new Error(`feeAmount exceeds 20% of the listing price (${unit})`);
      }
    }
  };

  if (input.paymentType === 'space') {
    const priceSatsBig =
      input.priceSpace !== undefined && String(input.priceSpace).trim() !== ''
        ? parseDisplaySupplyToBase(String(input.priceSpace).trim(), 8, { fieldName: 'price_space' })
        : BigInt(input.priceSats ?? 0);
    if (priceSatsBig < BigInt(MRC721_CONTRACT_DUST_LIMIT)) {
      throw new Error(`SPACE listing price must be at least ${MRC721_CONTRACT_DUST_LIMIT} sats`);
    }
    assertFeeWithinCap(priceSatsBig, 'SPACE');
    if (priceSatsBig + feeAmountBig > MRC721_CONTRACT_MAX_SPACE_SATS) {
      throw new Error('SPACE listing price exceeds maximum supply');
    }

    const built = await buildRawTx(deps.metabotStore, {
      metabotId: input.metabotId,
      action: 'list_space',
      feeRate,
      excludeOutpoints: excludeForFunding,
      nftUtxo,
      priceSats: priceSatsBig.toString(),
      feeAddress,
      feeAmount: feeAmountBig.toString(),
    });

    const txId = await broadcastTx(built.txHex);
    recordMvcSpentOutpoints(input.metabotId, built.spentOutpoints);
    recordMvcRecentRawTx(txId, built.txHex);
    if (built.changeUtxo) {
      replaceMvcPendingFundingUtxos(input.metabotId, built.changeUtxo);
    }

    const totalPriceSats = (priceSatsBig + feeAmountBig).toString();
    const orderId = `mrc721c_list_${txId.slice(0, 16)}`;
    if (db) {
      upsertMrc721ContractOrder(db, {
        orderId,
        metabotId: input.metabotId,
        role: 'seller',
        paymentType: 'space',
        itemPinId: pinId,
        collectionPinId: item.collectionPinId ?? null,
        collectionName: item.collectionName ?? null,
        itemName: item.name ?? null,
        cover: item.cover ?? null,
        listingOutpoint: built.listingOutpoint ?? `${txId}:0`,
        contractAddress: built.contractAddress ?? null,
        lockingScriptHex: built.lockingScriptHex ?? null,
        itemSats: built.itemSats ?? Math.max(outputValue, MRC721_CONTRACT_DUST_LIMIT),
        sellerAddress,
        buyerAddress: null,
        priceSats: priceSatsBig.toString(),
        tokenCodeHash: null,
        tokenId: null,
        tokenSymbol: null,
        tokenDecimals: null,
        tokenAmount: null,
        feeAddress,
        feeAmount: feeAmountBig.toString(),
        totalAmount: totalPriceSats,
        status: 'listed',
        listTxId: txId,
        settleTxId: null,
        cancelTxId: null,
        refundTxId: null,
        checkpointId: null,
        errorMessage: null,
      });
      deps.saveDb?.();
    }

    return {
      orderId,
      txId,
      listingOutpoint: built.listingOutpoint ?? `${txId}:0`,
      contractAddress: built.contractAddress ?? '',
      lockingScriptHex: built.lockingScriptHex ?? '',
      paymentType: 'space',
      itemPinId: pinId,
      collectionPinId: item.collectionPinId,
      collectionName: item.collectionName,
      itemName: item.name,
      cover: item.cover,
      itemSats: built.itemSats ?? Math.max(outputValue, MRC721_CONTRACT_DUST_LIMIT),
      sellerAddress,
      priceSats: priceSatsBig.toString(),
      totalPriceSats,
      totalPriceSpaceDisplay: formatSpaceSatsDisplay(totalPriceSats),
      feeAddress,
      feeAmount: feeAmountBig.toString(),
      minerFeeSats: built.feeSats ?? 0,
    };
  }

  // FT listing (Proto 105)
  let ftMeta: ResolvedMvcFtMetadata;
  if (
    input.tokenCodeHash
    && input.tokenId
    && input.tokenDecimals !== undefined
    && Number.isInteger(input.tokenDecimals)
  ) {
    const ch = input.tokenCodeHash.trim().toLowerCase();
    if (!allowedCodeHashes.map((h) => h.toLowerCase()).includes(ch)) {
      throw new Error(`tokenCodeHash ${ch} is not in official MVC FT whitelist`);
    }
    ftMeta = {
      tokenCodeHash: ch,
      tokenId: input.tokenId.trim().toLowerCase(),
      tokenSymbol: input.tokenSymbol?.trim() || 'FT',
      tokenName: input.tokenSymbol?.trim() || 'FT',
      tokenDecimals: input.tokenDecimals,
    };
  } else {
    ftMeta = await resolveMvcFtTokenForContractListing(deps, {
      sellerAddress,
      tokenCodeHash: input.tokenCodeHash,
      tokenId: input.tokenId,
      sensibleId: input.sensibleId,
      assetKey: input.assetKey,
      tokenSymbol: input.tokenSymbol,
      allowedCodeHashes,
    });
  }

  const tokenAmountBig = input.tokenAmountBase
    ? BigInt(input.tokenAmountBase)
    : parseDisplaySupplyToBase(String(input.tokenPriceDisplay ?? '').trim(), ftMeta.tokenDecimals, {
        fieldName: 'token_price',
      });
  if (tokenAmountBig <= 0n) {
    throw new Error('FT listing tokenAmount must be > 0');
  }
  assertFeeWithinCap(tokenAmountBig, 'FT');

  const built = await buildRawTx(deps.metabotStore, {
    metabotId: input.metabotId,
    action: 'list_ft',
    feeRate,
    excludeOutpoints: excludeForFunding,
    nftUtxo,
    tokenCodeHash: ftMeta.tokenCodeHash,
    tokenId: ftMeta.tokenId,
    tokenAmount: tokenAmountBig.toString(),
    allowedTokenCodeHashes: allowedCodeHashes,
    feeAddress,
    feeAmount: feeAmountBig.toString(),
  });

  const txId = await broadcastTx(built.txHex);
  recordMvcSpentOutpoints(input.metabotId, built.spentOutpoints);
  recordMvcRecentRawTx(txId, built.txHex);
  if (built.changeUtxo) {
    replaceMvcPendingFundingUtxos(input.metabotId, built.changeUtxo);
  }

  const totalTokenAmount = (tokenAmountBig + feeAmountBig).toString();
  const totalTokenDisplay = formatBaseSupplyToDisplay(totalTokenAmount, ftMeta.tokenDecimals);
  const orderId = `mrc721c_list_${txId.slice(0, 16)}`;
  if (db) {
    upsertMrc721ContractOrder(db, {
      orderId,
      metabotId: input.metabotId,
      role: 'seller',
      paymentType: 'ft',
      itemPinId: pinId,
      collectionPinId: item.collectionPinId ?? null,
      collectionName: item.collectionName ?? null,
      itemName: item.name ?? null,
      cover: item.cover ?? null,
      listingOutpoint: built.listingOutpoint ?? `${txId}:0`,
      contractAddress: built.contractAddress ?? null,
      lockingScriptHex: built.lockingScriptHex ?? null,
      itemSats: built.itemSats ?? Math.max(outputValue, MRC721_CONTRACT_DUST_LIMIT),
      sellerAddress,
      buyerAddress: null,
      priceSats: null,
      tokenCodeHash: ftMeta.tokenCodeHash,
      tokenId: ftMeta.tokenId,
      tokenSymbol: ftMeta.tokenSymbol,
      tokenDecimals: ftMeta.tokenDecimals,
      tokenAmount: tokenAmountBig.toString(),
      feeAddress,
      feeAmount: feeAmountBig.toString(),
      totalAmount: totalTokenAmount,
      status: 'listed',
      listTxId: txId,
      settleTxId: null,
      cancelTxId: null,
      refundTxId: null,
      checkpointId: null,
      errorMessage: null,
    });
    deps.saveDb?.();
  }

  return {
    orderId,
    txId,
    listingOutpoint: built.listingOutpoint ?? `${txId}:0`,
    contractAddress: built.contractAddress ?? '',
    lockingScriptHex: built.lockingScriptHex ?? '',
    paymentType: 'ft',
    itemPinId: pinId,
    collectionPinId: item.collectionPinId,
    collectionName: item.collectionName,
    itemName: item.name,
    cover: item.cover,
    itemSats: built.itemSats ?? Math.max(outputValue, MRC721_CONTRACT_DUST_LIMIT),
    sellerAddress,
    tokenCodeHash: ftMeta.tokenCodeHash,
    tokenId: ftMeta.tokenId,
    tokenSymbol: ftMeta.tokenSymbol,
    tokenDecimals: ftMeta.tokenDecimals,
    tokenAmount: tokenAmountBig.toString(),
    totalTokenAmount,
    totalTokenDisplay,
    feeAddress,
    feeAmount: feeAmountBig.toString(),
    minerFeeSats: built.feeSats ?? 0,
  };
}

export interface BuyMrc721ContractInput {
  metabotId: number;
  itemPinId: string;
  /** Optional pre-fetched listing (re-verified against indexer when omitted). */
  listing?: Mrc721ContractListing | null;
  /** Anti-phishing cap; defaults to exact verified listing total (`totalPriceSats` or `totalTokenAmount`). */
  maxTotalSpend?: string | number | bigint;
  allowHighFee?: boolean;
  feeRate?: number;
}

export interface BuyMrc721ContractResult {
  orderId: string;
  status: 'settled' | 'race_refunded';
  paymentType: 'space' | 'ft';
  itemPinId: string;
  collectionPinId?: string;
  collectionName?: string;
  itemName?: string;
  cover?: string;
  listingOutpoint: string;
  sellerAddress: string;
  buyerAddress: string;
  txId: string;
  prepTxId?: string;
  depositTxId?: string;
  refundTxId?: string;
  checkpointId?: string;
  totalPriceSats?: string;
  totalPriceSpaceDisplay?: string;
  tokenCodeHash?: string;
  tokenId?: string;
  tokenSymbol?: string;
  tokenDecimals?: number;
  totalTokenAmount?: string;
  totalTokenDisplay?: string;
  minerFeeSats?: number;
  message?: string;
}

export async function buyMrc721ContractListing(
  deps: Mrc721ContractSwapServiceDeps,
  input: BuyMrc721ContractInput,
): Promise<BuyMrc721ContractResult> {
  const pinId = String(input.itemPinId || '').trim().toLowerCase();
  if (!isMrc721PinId(pinId)) {
    throw new Error('mrc721_buy requires a valid item pin_id (<64-hex txid>i<vout>)');
  }
  const buyerAddress = deps.metabotStore.getMetabotById(input.metabotId)?.mvc_address?.trim() ?? '';
  if (!buyerAddress) {
    throw new Error('Session MetaBot has no MVC address');
  }

  const db = deps.getDb?.() ?? null;
  const fetchListing =
    deps.fetchContractListingInfo
    ?? ((id: string) => fetchMrc721ContractListingInfo({ itemPinId: id, db, fetchImpl: deps.fetchImpl }));
  const listing = input.listing ?? (await fetchListing(pinId));
  if (!listing) {
    throw new Error(
      `MRC-721 item ${pinId} has no on-chain contract listing in the index. Check mrc721_item_info or mrc721_contract_listings.`,
    );
  }
  if (!listing.active || listing.status !== 'active') {
    throw new Error(
      `MRC-721 contract listing for ${pinId} is no longer active (status=${listing.status}).`,
    );
  }
  if (listing.sellerAddress === buyerAddress) {
    throw new Error(
      `Listing for ${pinId} belongs to your own wallet (${buyerAddress}). Use mrc721_cancel to withdraw your listing instead of buying from yourself.`,
    );
  }
  if (listing.highFee && !input.allowHighFee) {
    throw new Error(
      `Listing for ${pinId} carries an abnormally high platform fee (>20% or >price). Purchase blocked by anti-phishing guard unless allowHighFee=true is explicitly passed.`,
    );
  }
  if (!listing.lockingScriptHex || !listing.listingOutpoint) {
    throw new Error(`Contract listing for ${pinId} is missing lockingScriptHex or listingOutpoint`);
  }

  const protectedNftOutpoints = await collectProtectedMrc721Outpoints(deps, buyerAddress);
  const feeRate = input.feeRate ?? deps.getFeeRate?.() ?? 1;
  const buildRawTx = deps.buildRawTx ?? buildMrc721ContractSwapRawTx;
  const broadcastTx =
    deps.broadcastTx ?? ((raw: string) => defaultBroadcastMvcTx(raw, deps.fetchImpl));

  // SPACE 1-tx atomic buy (Proto 104)
  if (listing.paymentType === 'space') {
    const totalPriceBig = BigInt(
      listing.totalPriceSats
        ?? (BigInt(listing.priceSats ?? 0) + BigInt(listing.feeAmountSats ?? 0)).toString(),
    );
    const maxSpendBig =
      input.maxTotalSpend !== undefined ? BigInt(input.maxTotalSpend) : totalPriceBig;
    if (totalPriceBig > maxSpendBig) {
      throw new Error(
        `SPACE listing total (${totalPriceBig.toString()} sats) exceeds maxTotalSpend (${maxSpendBig.toString()} sats)`,
      );
    }

    const built = await buildRawTx(deps.metabotStore, {
      metabotId: input.metabotId,
      action: 'buy_space',
      feeRate,
      excludeOutpoints: protectedNftOutpoints,
      listingOutpoint: listing.listingOutpoint,
      lockingScriptHex: listing.lockingScriptHex,
      itemSats: listing.itemSats,
      maxTotalSpendSats: maxSpendBig.toString(),
    });

    const txId = await broadcastTx(built.txHex);
    recordMvcSpentOutpoints(input.metabotId, built.spentOutpoints);
    recordMvcRecentRawTx(txId, built.txHex);
    if (built.changeUtxo) {
      replaceMvcPendingFundingUtxos(input.metabotId, built.changeUtxo);
    }

    const orderId = `mrc721c_buy_${txId.slice(0, 16)}`;
    if (db) {
      upsertMrc721ContractOrder(db, {
        orderId,
        metabotId: input.metabotId,
        role: 'buyer',
        paymentType: 'space',
        itemPinId: pinId,
        collectionPinId: listing.collectionPinId ?? null,
        collectionName: listing.collectionName ?? null,
        itemName: listing.itemName ?? null,
        cover: listing.cover ?? null,
        listingOutpoint: listing.listingOutpoint,
        contractAddress: listing.contractAddress,
        lockingScriptHex: listing.lockingScriptHex,
        itemSats: listing.itemSats,
        sellerAddress: listing.sellerAddress,
        buyerAddress,
        priceSats: String(listing.priceSats ?? totalPriceBig.toString()),
        tokenCodeHash: null,
        tokenId: null,
        tokenSymbol: null,
        tokenDecimals: null,
        tokenAmount: null,
        feeAddress: listing.feeAddress ?? null,
        feeAmount: listing.feeAmount ?? '0',
        totalAmount: totalPriceBig.toString(),
        status: 'settled',
        listTxId: listing.listingTxId || null,
        settleTxId: txId,
        cancelTxId: null,
        refundTxId: null,
        checkpointId: null,
        errorMessage: null,
      });
      deps.saveDb?.();
    }

    return {
      orderId,
      status: 'settled',
      paymentType: 'space',
      itemPinId: pinId,
      collectionPinId: listing.collectionPinId,
      collectionName: listing.collectionName,
      itemName: listing.itemName,
      cover: listing.cover,
      listingOutpoint: listing.listingOutpoint,
      sellerAddress: listing.sellerAddress,
      buyerAddress,
      txId,
      totalPriceSats: totalPriceBig.toString(),
      totalPriceSpaceDisplay: formatSpaceSatsDisplay(totalPriceBig),
      minerFeeSats: built.feeSats ?? 0,
    };
  }

  // FT 3-stage atomic buy (PrepTx -> routeCheckTx + DepositTx -> 0-sig SettleTx)
  const totalTokenBig = BigInt(
    listing.totalTokenAmount
      ?? (BigInt(listing.tokenAmount ?? '0') + BigInt(listing.feeAmount ?? '0')).toString(),
  );
  const maxFtSpendBig =
    input.maxTotalSpend !== undefined ? BigInt(input.maxTotalSpend) : totalTokenBig;
  if (totalTokenBig > maxFtSpendBig) {
    throw new Error(
      `FT listing total (${totalTokenBig.toString()}) exceeds maxTotalSpend (${maxFtSpendBig.toString()})`,
    );
  }

  const built = await buildRawTx(deps.metabotStore, {
    metabotId: input.metabotId,
    action: 'buy_ft',
    feeRate,
    excludeOutpoints: protectedNftOutpoints,
    listingOutpoint: listing.listingOutpoint,
    lockingScriptHex: listing.lockingScriptHex,
    itemSats: listing.itemSats,
    maxTotalFtSpend: maxFtSpendBig.toString(),
  });

  if (
    !built.prepTxHex
    || !built.prepTxId
    || !built.depositRouteCheckTxHex
    || !built.depositRouteCheckTxId
    || !built.depositTxHex
    || !built.depositTxId
    || !built.prevTokenTxHex
    || !built.settleTxHex
    || !built.settleTxId
  ) {
    throw new Error('buy_ft worker did not return complete PrepTx/DepositTx/SettleTx bundle');
  }

  // CRITICAL: Persist crash-safe SQLite checkpoint BEFORE broadcasting any transaction!
  const checkpointId = `ftswap_${randomBytes(8).toString('hex')}`;
  if (db) {
    insertMrc721FtSwapCheckpoint(db, {
      checkpointId,
      metabotId: input.metabotId,
      buyerAddress,
      itemPinId: pinId,
      listingOutpoint: listing.listingOutpoint,
      lockingScriptHex: listing.lockingScriptHex,
      itemSats: listing.itemSats,
      sellerAddress: listing.sellerAddress,
      tokenCodeHash: built.tokenCodeHash ?? listing.tokenCodeHash ?? '',
      tokenId: built.tokenId ?? listing.tokenId ?? '',
      tokenSymbol: listing.tokenSymbol ?? null,
      tokenDecimals: listing.tokenDecimals ?? null,
      depositAmount: built.totalTokenAmount ?? totalTokenBig.toString(),
      buyEscrowVout: built.buyEscrowVout ?? 0,
      depositTokenVout: built.depositTokenVout ?? 0,
      depositTokenInputIndex: built.depositTokenInputIndexForProof ?? null,
      prepTxId: built.prepTxId,
      prepTxHex: built.prepTxHex,
      depositRouteCheckTxId: built.depositRouteCheckTxId,
      depositRouteCheckTxHex: built.depositRouteCheckTxHex,
      depositTxId: built.depositTxId,
      depositTxHex: built.depositTxHex,
      prevTokenTxHex: built.prevTokenTxHex,
      settleTxId: built.settleTxId,
      settleTxHex: built.settleTxHex,
      refundCheckTxId: null,
      refundTxId: null,
      stage: 'prepared',
      lastError: null,
    });
    deps.saveDb?.();
  }

  // Stage 1: Broadcast PrepTx
  const prepTxId = await broadcastTx(built.prepTxHex);
  recordMvcRecentRawTx(prepTxId, built.prepTxHex);
  if (db) {
    updateMrc721FtSwapCheckpointStage(db, checkpointId, { stage: 'prep_broadcast' });
    deps.saveDb?.();
  }

  // Stage 2: Broadcast DepositTx bundle (routeCheckTx -> DepositTx)
  const depositBroadcast = await broadcastMvcFtTransferBundle(
    {
      amountCheckRawTx: built.depositRouteCheckTxHex,
      rawTx: built.depositTxHex,
    },
    broadcastTx,
  );
  recordMvcRecentRawTx(depositBroadcast.txId, built.depositTxHex);
  recordMvcSpentOutpoints(input.metabotId, built.spentOutpoints);
  if (built.pendingChangeUtxos?.length) {
    replaceMvcPendingFundingUtxos(input.metabotId, built.pendingChangeUtxos[0]);
  }
  if (db) {
    updateMrc721FtSwapCheckpointStage(db, checkpointId, { stage: 'deposit_broadcast' });
    deps.saveDb?.();
  }

  // Stage 3: Broadcast 0-sig SettleTx (with mempool propagation retries; auto-refund on listing race!)
  let settleTxId: string | null = null;
  let settleErr: unknown = null;
  for (let attempt = 1; attempt <= SETTLE_BROADCAST_ATTEMPTS; attempt += 1) {
    try {
      settleTxId = await broadcastTx(built.settleTxHex);
      break;
    } catch (err) {
      settleErr = err;
      const msg = getErrorMessage(err);
      if (
        attempt < SETTLE_BROADCAST_ATTEMPTS
        && !isDefiniteConflictBroadcastError(msg)
        && isRetryableMvcBroadcastError(msg)
      ) {
        await sleep(SETTLE_BROADCAST_DELAY_MS * attempt);
        continue;
      }
      break;
    }
  }

  const orderId = `mrc721c_buy_${(settleTxId ?? built.depositTxId).slice(0, 16)}`;

  if (settleTxId) {
    recordMvcRecentRawTx(settleTxId, built.settleTxHex);
    if (db) {
      updateMrc721FtSwapCheckpointStage(db, checkpointId, { stage: 'settled' });
      upsertMrc721ContractOrder(db, {
        orderId,
        metabotId: input.metabotId,
        role: 'buyer',
        paymentType: 'ft',
        itemPinId: pinId,
        collectionPinId: listing.collectionPinId ?? null,
        collectionName: listing.collectionName ?? null,
        itemName: listing.itemName ?? null,
        cover: listing.cover ?? null,
        listingOutpoint: listing.listingOutpoint,
        contractAddress: listing.contractAddress,
        lockingScriptHex: listing.lockingScriptHex,
        itemSats: listing.itemSats,
        sellerAddress: listing.sellerAddress,
        buyerAddress,
        priceSats: null,
        tokenCodeHash: built.tokenCodeHash ?? listing.tokenCodeHash ?? null,
        tokenId: built.tokenId ?? listing.tokenId ?? null,
        tokenSymbol: listing.tokenSymbol ?? null,
        tokenDecimals: listing.tokenDecimals ?? null,
        tokenAmount: listing.tokenAmount ?? totalTokenBig.toString(),
        feeAddress: listing.feeAddress ?? null,
        feeAmount: listing.feeAmount ?? '0',
        totalAmount: totalTokenBig.toString(),
        status: 'settled',
        listTxId: listing.listingTxId || null,
        settleTxId,
        cancelTxId: null,
        refundTxId: null,
        checkpointId,
        errorMessage: null,
      });
      deps.saveDb?.();
    }

    return {
      orderId,
      status: 'settled',
      paymentType: 'ft',
      itemPinId: pinId,
      collectionPinId: listing.collectionPinId,
      collectionName: listing.collectionName,
      itemName: listing.itemName,
      cover: listing.cover,
      listingOutpoint: listing.listingOutpoint,
      sellerAddress: listing.sellerAddress,
      buyerAddress,
      txId: settleTxId,
      prepTxId,
      depositTxId: depositBroadcast.txId,
      checkpointId,
      tokenCodeHash: built.tokenCodeHash ?? listing.tokenCodeHash,
      tokenId: built.tokenId ?? listing.tokenId,
      tokenSymbol: listing.tokenSymbol,
      tokenDecimals: listing.tokenDecimals,
      totalTokenAmount: totalTokenBig.toString(),
      totalTokenDisplay: listing.totalTokenDisplay,
    };
  }

  // SettleTx failed (e.g., listing UTXO raced by another buyer or cancelled by seller).
  const settleErrorText = getErrorMessage(settleErr ?? 'SettleTx broadcast failed');
  if (db) {
    updateMrc721FtSwapCheckpointStage(db, checkpointId, {
      stage: 'settle_failed',
      lastError: settleErrorText,
    });
    upsertMrc721ContractOrder(db, {
      orderId,
      metabotId: input.metabotId,
      role: 'buyer',
      paymentType: 'ft',
      itemPinId: pinId,
      collectionPinId: listing.collectionPinId ?? null,
      collectionName: listing.collectionName ?? null,
      itemName: listing.itemName ?? null,
      cover: listing.cover ?? null,
      listingOutpoint: listing.listingOutpoint,
      contractAddress: listing.contractAddress,
      lockingScriptHex: listing.lockingScriptHex,
      itemSats: listing.itemSats,
      sellerAddress: listing.sellerAddress,
      buyerAddress,
      priceSats: null,
      tokenCodeHash: built.tokenCodeHash ?? listing.tokenCodeHash ?? null,
      tokenId: built.tokenId ?? listing.tokenId ?? null,
      tokenSymbol: listing.tokenSymbol ?? null,
      tokenDecimals: listing.tokenDecimals ?? null,
      tokenAmount: listing.tokenAmount ?? totalTokenBig.toString(),
      feeAddress: listing.feeAddress ?? null,
      feeAmount: listing.feeAmount ?? '0',
      totalAmount: totalTokenBig.toString(),
      status: 'refund_pending',
      listTxId: listing.listingTxId || null,
      settleTxId: null,
      cancelTxId: null,
      refundTxId: null,
      checkpointId,
      errorMessage: settleErrorText,
    });
    deps.saveDb?.();
  }

  // Attempt immediate automatic FT refund when listing input was spent/raced
  if (isSpentOrConflictBroadcastError(settleErrorText)) {
    try {
      const refunded = await refundMrc721FtSwapCheckpoint(deps, {
        metabotId: input.metabotId,
        checkpointId,
        prepTxHex: built.prepTxHex,
        buyEscrowVout: built.buyEscrowVout ?? 0,
        depositTxHex: built.depositTxHex,
        depositTokenVout: built.depositTokenVout,
        prevTokenTxHex: built.prevTokenTxHex,
        depositTokenInputIndexForProof: built.depositTokenInputIndexForProof,
        feeRate,
      });
      return {
        orderId,
        status: 'race_refunded',
        paymentType: 'ft',
        itemPinId: pinId,
        collectionPinId: listing.collectionPinId,
        collectionName: listing.collectionName,
        itemName: listing.itemName,
        cover: listing.cover,
        listingOutpoint: listing.listingOutpoint,
        sellerAddress: listing.sellerAddress,
        buyerAddress,
        txId: refunded.refundTxId,
        prepTxId,
        depositTxId: depositBroadcast.txId,
        refundTxId: refunded.refundTxId,
        checkpointId,
        tokenCodeHash: built.tokenCodeHash ?? listing.tokenCodeHash,
        tokenId: built.tokenId ?? listing.tokenId,
        tokenSymbol: listing.tokenSymbol,
        tokenDecimals: listing.tokenDecimals,
        totalTokenAmount: totalTokenBig.toString(),
        totalTokenDisplay: listing.totalTokenDisplay,
        message: `Listing ${listing.listingOutpoint} was already taken or cancelled before settlement; 100% of your deposited FT was automatically refunded in tx ${refunded.refundTxId}.`,
      };
    } catch (refundErr) {
      throw new Error(
        `FT SettleTx failed (${settleErrorText}) and immediate auto-refund encountered an error (${getErrorMessage(refundErr)}). Recovery checkpoint "${checkpointId}" is saved in SQLite — run mrc721_refund_ft(checkpoint_id="${checkpointId}") to reclaim 100% of your deposited FT.`,
      );
    }
  }

  throw new Error(
    `FT SettleTx broadcast failed (${settleErrorText}). Recovery checkpoint "${checkpointId}" is saved in SQLite — run mrc721_refund_ft(checkpoint_id="${checkpointId}") if the listing is no longer live.`,
  );
}

export interface CancelMrc721ContractInput {
  metabotId: number;
  itemPinId: string;
  listing?: Mrc721ContractListing | null;
  feeRate?: number;
}

export interface CancelMrc721ContractResult {
  txId: string;
  itemPinId: string;
  paymentType: 'space' | 'ft';
  listingOutpoint: string;
  returnedItemOutpoint: string;
  returnedItemSats: number;
  sellerAddress: string;
  minerFeeSats: number;
}

export async function cancelMrc721ContractListing(
  deps: Mrc721ContractSwapServiceDeps,
  input: CancelMrc721ContractInput,
): Promise<CancelMrc721ContractResult> {
  const pinId = String(input.itemPinId || '').trim().toLowerCase();
  if (!isMrc721PinId(pinId)) {
    throw new Error('mrc721_cancel requires a valid item pin_id (<64-hex txid>i<vout>)');
  }
  const sellerAddress = deps.metabotStore.getMetabotById(input.metabotId)?.mvc_address?.trim() ?? '';
  if (!sellerAddress) {
    throw new Error('Session MetaBot has no MVC address');
  }

  const db = deps.getDb?.() ?? null;
  const fetchListing =
    deps.fetchContractListingInfo
    ?? ((id: string) => fetchMrc721ContractListingInfo({ itemPinId: id, db, fetchImpl: deps.fetchImpl }));
  let listing = input.listing ?? (await fetchListing(pinId));

  // 0-conf local SQLite fallback if seller cancels immediately before indexer catches up
  if (!listing && db) {
    const localListed = listLocalMrc721ContractOrders(db, {
      metabotId: input.metabotId,
      role: 'seller',
      status: 'listed',
      itemPinId: pinId,
      limit: 1,
    })[0];
    if (localListed?.lockingScriptHex && localListed.listingOutpoint) {
      listing = {
        itemPinId: pinId,
        active: true,
        status: 'active',
        protoType: localListed.paymentType === 'ft' ? 105 : 104,
        paymentType: localListed.paymentType,
        scriptCodeHash: '',
        contractAddress: localListed.contractAddress ?? '',
        lockingScriptHex: localListed.lockingScriptHex,
        listingOutpoint: localListed.listingOutpoint,
        listingTxId: localListed.listTxId ?? '',
        itemSats: localListed.itemSats,
        sellerAddress: localListed.sellerAddress,
      };
    }
  }

  if (!listing || !listing.active) {
    throw new Error(
      `No active on-chain contract listing found for MRC-721 item ${pinId} (status=${listing?.status ?? 'none'}).`,
    );
  }
  if (listing.sellerAddress && listing.sellerAddress !== sellerAddress) {
    throw new Error(
      `Only the listing seller (${listing.sellerAddress}) can cancel ${pinId} (current MetaBot: ${sellerAddress})`,
    );
  }

  const protectedNftOutpoints = await collectProtectedMrc721Outpoints(deps, sellerAddress);
  const feeRate = input.feeRate ?? deps.getFeeRate?.() ?? 1;
  const buildRawTx = deps.buildRawTx ?? buildMrc721ContractSwapRawTx;
  const broadcastTx =
    deps.broadcastTx ?? ((raw: string) => defaultBroadcastMvcTx(raw, deps.fetchImpl));

  const built = await buildRawTx(deps.metabotStore, {
    metabotId: input.metabotId,
    action: 'cancel',
    feeRate,
    excludeOutpoints: protectedNftOutpoints,
    listingOutpoint: listing.listingOutpoint,
    lockingScriptHex: listing.lockingScriptHex,
    itemSats: listing.itemSats,
  });

  const txId = await broadcastTx(built.txHex);
  recordMvcSpentOutpoints(input.metabotId, built.spentOutpoints);
  recordMvcRecentRawTx(txId, built.txHex);
  if (built.changeUtxo) {
    replaceMvcPendingFundingUtxos(input.metabotId, built.changeUtxo);
  }

  if (db) {
    const matching = listLocalMrc721ContractOrders(db, {
      metabotId: input.metabotId,
      role: 'seller',
      itemPinId: pinId,
      listingOutpoint: listing.listingOutpoint,
      limit: 1,
    })[0];
    const orderId = matching?.orderId ?? `mrc721c_cancel_${txId.slice(0, 16)}`;
    upsertMrc721ContractOrder(db, {
      orderId,
      metabotId: input.metabotId,
      role: 'seller',
      paymentType: listing.paymentType,
      itemPinId: pinId,
      collectionPinId: listing.collectionPinId ?? matching?.collectionPinId ?? null,
      collectionName: listing.collectionName ?? matching?.collectionName ?? null,
      itemName: listing.itemName ?? matching?.itemName ?? null,
      cover: listing.cover ?? matching?.cover ?? null,
      listingOutpoint: listing.listingOutpoint,
      contractAddress: listing.contractAddress || matching?.contractAddress || null,
      lockingScriptHex: listing.lockingScriptHex,
      itemSats: listing.itemSats,
      sellerAddress,
      buyerAddress: null,
      priceSats: listing.priceSats != null ? String(listing.priceSats) : matching?.priceSats ?? null,
      tokenCodeHash: listing.tokenCodeHash ?? matching?.tokenCodeHash ?? null,
      tokenId: listing.tokenId ?? matching?.tokenId ?? null,
      tokenSymbol: listing.tokenSymbol ?? matching?.tokenSymbol ?? null,
      tokenDecimals: listing.tokenDecimals ?? matching?.tokenDecimals ?? null,
      tokenAmount: listing.tokenAmount ?? matching?.tokenAmount ?? null,
      feeAddress: listing.feeAddress ?? matching?.feeAddress ?? null,
      feeAmount: listing.feeAmount ?? matching?.feeAmount ?? '0',
      totalAmount:
        listing.totalPriceSats
        ?? listing.totalTokenAmount
        ?? matching?.totalAmount
        ?? '0',
      status: 'cancelled',
      listTxId: listing.listingTxId || matching?.listTxId || null,
      settleTxId: null,
      cancelTxId: txId,
      refundTxId: null,
      checkpointId: null,
      errorMessage: null,
    });
    deps.saveDb?.();
  }

  return {
    txId,
    itemPinId: pinId,
    paymentType: listing.paymentType,
    listingOutpoint: listing.listingOutpoint,
    returnedItemOutpoint: built.returnedItemOutpoint ?? `${txId}:0`,
    returnedItemSats: built.returnedItemSats ?? Math.max(listing.itemSats, MRC721_CONTRACT_DUST_LIMIT),
    sellerAddress,
    minerFeeSats: built.feeSats ?? 0,
  };
}

export interface RefundMrc721FtSwapInput {
  metabotId: number;
  checkpointId?: string;
  itemPinId?: string;
  prepTxHex?: string;
  buyEscrowVout?: number;
  depositTxHex?: string;
  depositTokenVout?: number;
  prevTokenTxHex?: string;
  depositTokenInputIndexForProof?: number;
  feeRate?: number;
}

export interface RefundMrc721FtSwapResult {
  checkpointId: string | null;
  refundCheckTxId: string;
  refundTxId: string;
  refundedTokenAmount: string;
  refundedTokenDisplay?: string;
  tokenCodeHash: string;
  tokenId: string;
  tokenSymbol?: string | null;
  buyerAddress: string;
}

export async function refundMrc721FtSwapCheckpoint(
  deps: Mrc721ContractSwapServiceDeps,
  input: RefundMrc721FtSwapInput,
): Promise<RefundMrc721FtSwapResult> {
  const buyerAddress = deps.metabotStore.getMetabotById(input.metabotId)?.mvc_address?.trim() ?? '';
  if (!buyerAddress) {
    throw new Error('Session MetaBot has no MVC address');
  }
  const db = deps.getDb?.() ?? null;
  let cp: Mrc721FtSwapCheckpointRecord | null = null;
  if (db) {
    if (input.checkpointId?.trim()) {
      cp = getMrc721FtSwapCheckpoint(db, input.checkpointId.trim());
    } else {
      const candidates = listMrc721FtSwapCheckpoints(db, {
        metabotId: input.metabotId,
        itemPinId: input.itemPinId,
        stages: [...RECOVERABLE_FT_SWAP_STAGES],
        limit: 10,
      });
      // Prefer a checkpoint whose broadcast progress is known; fall back to a
      // prepared one (deposit broadcast may have landed before the stage write).
      cp = candidates.find((candidate) => candidate.stage !== 'prepared') ?? candidates[0] ?? null;
    }
  }

  if (cp?.stage === 'refunded' && cp.refundTxId) {
    return {
      checkpointId: cp.checkpointId,
      refundCheckTxId: cp.refundCheckTxId ?? '',
      refundTxId: cp.refundTxId,
      refundedTokenAmount: cp.depositAmount,
      refundedTokenDisplay:
        cp.tokenDecimals != null
          ? formatBaseSupplyToDisplay(cp.depositAmount, cp.tokenDecimals)
          : undefined,
      tokenCodeHash: cp.tokenCodeHash,
      tokenId: cp.tokenId,
      tokenSymbol: cp.tokenSymbol,
      buyerAddress: cp.buyerAddress,
    };
  }
  if (cp?.stage === 'settled') {
    throw new Error(
      `FT swap checkpoint ${cp.checkpointId} is already settled (settleTxId=${cp.settleTxId}); nothing to refund.`,
    );
  }

  const prepTxHex = input.prepTxHex?.trim() || cp?.prepTxHex;
  const depositTxHex = input.depositTxHex?.trim() || cp?.depositTxHex;
  const prevTokenTxHex = input.prevTokenTxHex?.trim() || cp?.prevTokenTxHex;
  if (!prepTxHex || !depositTxHex || !prevTokenTxHex) {
    throw new Error(
      'No pending FT swap deposit checkpoint found to refund (pass checkpoint_id or {prepTxHex, depositTxHex, prevTokenTxHex}).',
    );
  }

  const protectedNftOutpoints = await collectProtectedMrc721Outpoints(deps, buyerAddress);
  const feeRate = input.feeRate ?? deps.getFeeRate?.() ?? 1;
  const buildRawTx = deps.buildRawTx ?? buildMrc721ContractSwapRawTx;
  const broadcastTx =
    deps.broadcastTx ?? ((raw: string) => defaultBroadcastMvcTx(raw, deps.fetchImpl));

  const built = await buildRawTx(deps.metabotStore, {
    metabotId: input.metabotId,
    action: 'refund_ft',
    feeRate,
    excludeOutpoints: protectedNftOutpoints,
    prepTxHex,
    buyEscrowVout: input.buyEscrowVout ?? cp?.buyEscrowVout ?? 0,
    depositTxHex,
    depositTokenVout: input.depositTokenVout ?? cp?.depositTokenVout,
    prevTokenTxHex,
    depositTokenInputIndexForProof:
      input.depositTokenInputIndexForProof ?? cp?.depositTokenInputIndex ?? undefined,
  });

  if (!built.refundCheckTxHex || !built.refundTxHex) {
    throw new Error('refund_ft worker did not return refundCheckTxHex and refundTxHex');
  }

  const broadcastRes = await broadcastMvcFtTransferBundle(
    {
      amountCheckRawTx: built.refundCheckTxHex,
      rawTx: built.refundTxHex,
    },
    broadcastTx,
  );
  recordMvcSpentOutpoints(input.metabotId, built.spentOutpoints);
  recordMvcRecentRawTx(broadcastRes.txId, built.refundTxHex);
  if (built.changeUtxo) {
    replaceMvcPendingFundingUtxos(input.metabotId, built.changeUtxo);
  }

  if (db && cp) {
    updateMrc721FtSwapCheckpointStage(db, cp.checkpointId, {
      stage: 'refunded',
      refundCheckTxId: broadcastRes.amountCheckTxId,
      refundTxId: broadcastRes.txId,
      lastError: null,
    });
    const order = listLocalMrc721ContractOrders(db, {
      metabotId: input.metabotId,
      role: 'buyer',
      itemPinId: cp.itemPinId,
      listingOutpoint: cp.listingOutpoint,
      limit: 1,
    })[0];
    if (order) {
      upsertMrc721ContractOrder(db, {
        ...order,
        status: 'refunded',
        refundTxId: broadcastRes.txId,
        errorMessage: null,
      });
    }
    deps.saveDb?.();
  }

  const refundedAmount = built.refundedTokenAmount ?? cp?.depositAmount ?? '0';
  const decimals = cp?.tokenDecimals ?? null;
  return {
    checkpointId: cp?.checkpointId ?? null,
    refundCheckTxId: broadcastRes.amountCheckTxId,
    refundTxId: broadcastRes.txId,
    refundedTokenAmount: refundedAmount,
    refundedTokenDisplay:
      decimals != null ? formatBaseSupplyToDisplay(refundedAmount, decimals) : undefined,
    tokenCodeHash: built.tokenCodeHash ?? cp?.tokenCodeHash ?? '',
    tokenId: built.tokenId ?? cp?.tokenId ?? '',
    tokenSymbol: cp?.tokenSymbol ?? null,
    buyerAddress,
  };
}

/**
 * Combined view of this MetaBot's active on-chain contract listings (live from
 * `metaso-p2p` + 0-conf local SQLite rows) AND recent local order/checkpoint history.
 */
export async function listMyMrc721ContractOrders(
  deps: Mrc721ContractSwapServiceDeps,
  params: {
    metabotId: number;
    includeHistory?: boolean;
    limit?: number;
  },
): Promise<{
  sellerAddress: string;
  activeListings: Mrc721ContractListing[];
  recoverableFtCheckpoints: Mrc721FtSwapCheckpointRecord[];
  recentOrders: Mrc721ContractOrderRecord[];
}> {
  const sellerAddress = deps.metabotStore.getMetabotById(params.metabotId)?.mvc_address?.trim() ?? '';
  if (!sellerAddress) {
    throw new Error('Session MetaBot has no MVC address');
  }
  const db = deps.getDb?.() ?? null;
  let activeListings: Mrc721ContractListing[] = [];
  try {
    const page = await fetchMrc721ContractListings({
      seller: sellerAddress,
      active: true,
      size: Math.min(Math.max(1, params.limit ?? 50), 100),
      db,
      fetchImpl: deps.fetchImpl,
    });
    activeListings = page.items;
  } catch {
    activeListings = [];
  }

  const recentOrders = db
    ? listLocalMrc721ContractOrders(db, {
        metabotId: params.metabotId,
        limit: params.limit ?? 50,
      })
    : [];

  // Merge 0-conf local 'listed' orders not yet visible in activeListings
  const seenOutpoints = new Set(activeListings.map((l) => l.listingOutpoint.toLowerCase()));
  for (const local of recentOrders) {
    if (
      local.role === 'seller'
      && local.status === 'listed'
      && local.lockingScriptHex
      && !seenOutpoints.has(local.listingOutpoint.toLowerCase())
    ) {
      activeListings.unshift({
        itemPinId: local.itemPinId,
        collectionPinId: local.collectionPinId ?? undefined,
        collectionName: local.collectionName ?? undefined,
        itemName: local.itemName ?? undefined,
        cover: local.cover ?? undefined,
        active: true,
        status: 'active',
        protoType: local.paymentType === 'ft' ? 105 : 104,
        paymentType: local.paymentType,
        scriptCodeHash:
          local.paymentType === 'ft'
            ? MRC721_SELL_FT_SCRIPT_CODE_HASH
            : MRC721_SELL_SPACE_SCRIPT_CODE_HASH,
        contractAddress: local.contractAddress ?? '',
        lockingScriptHex: local.lockingScriptHex,
        listingOutpoint: local.listingOutpoint,
        listingTxId: local.listTxId ?? '',
        itemSats: local.itemSats,
        sellerAddress: local.sellerAddress,
        priceSats: local.priceSats != null ? Number(local.priceSats) : undefined,
        totalPriceSats: local.paymentType === 'space' ? local.totalAmount : undefined,
        totalPriceSpaceDisplay:
          local.paymentType === 'space' ? formatSpaceSatsDisplay(local.totalAmount) : undefined,
        tokenCodeHash: local.tokenCodeHash ?? undefined,
        tokenId: local.tokenId ?? undefined,
        tokenSymbol: local.tokenSymbol ?? undefined,
        tokenDecimals: local.tokenDecimals ?? undefined,
        tokenAmount: local.tokenAmount ?? undefined,
        totalTokenAmount: local.paymentType === 'ft' ? local.totalAmount : undefined,
        totalTokenDisplay:
          local.paymentType === 'ft' && local.tokenDecimals != null
            ? formatBaseSupplyToDisplay(local.totalAmount, local.tokenDecimals)
            : undefined,
        feeAddress: local.feeAddress ?? undefined,
        feeAmount: local.feeAmount ?? '0',
        confirmed: false,
      });
      seenOutpoints.add(local.listingOutpoint.toLowerCase());
    }
  }

  const recoverableFtCheckpoints = db
    ? listMrc721FtSwapCheckpoints(db, {
        metabotId: params.metabotId,
        stages: [...RECOVERABLE_FT_SWAP_STAGES],
        limit: 20,
      })
    : [];

  return {
    sellerAddress,
    activeListings,
    recoverableFtCheckpoints,
    recentOrders: params.includeHistory === false ? [] : recentOrders,
  };
}
