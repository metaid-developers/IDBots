/**
 * Transfer Service
 * Handles SPACE (MVC) and DOGE transfers for MetaBot wallets.
 * MVC signing runs in a subprocess worker to avoid meta-contract "instanceof" issues in Electron main.
 */

import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { app } from 'electron';
import Decimal from 'decimal.js';
import { getMvcWallet, getDogeWallet, parseAddressIndexFromPath } from './metabotWalletService';
import { BtcWallet, AddressType, CoinType, SignType } from '@metalet/utxo-wallet-service';
import { resolveElectronExecutablePath } from '../libs/runtimePaths';
import type { MetabotStore } from '../metabotStore';
import { getMvcSpendCoordinator } from './mvcSpendCoordinator';
import { getMainWorkerCandidatePaths, resolveMainWorkerPath } from './workerPathResolver';
import {
  clearMvcExcludedOutpoints,
  getMvcCachedFundingOutpointKey,
  getMvcSpendSessionSnapshot,
  normalizeMvcCachedFundingUtxo,
  recordMvcSpentOutpoints,
  replaceMvcPendingFundingUtxos,
} from './mvcSpendSessionState';
import {
  mergeMvcFundingCandidates,
  recoverMvcFundingCandidatesFromAddressHistory,
  recoverMvcFundingCandidatesFromPinHistory,
  fetchMvcAddressUtxos,
  filterRecoveredCandidatesByProvider,
} from './mvcFundingRecoveryService';
import { isMvcSubsidyGranted, requestMvcGasSubsidy } from './mvcSubsidyService';
import {
  MVC_FUNDING_USER_MESSAGE_ZH,
  mvcFundingRetryDelayMs,
  resolveMvcFundingMaxAttempts,
  sleepMs,
} from './mvcFundingRetry';
import {
  broadcastBtcTx as broadcastBtcTxViaProvider,
  fetchBtcTxHex as fetchBtcTxHexViaProvider,
  fetchBtcUtxoInventory as fetchBtcUtxoInventoryViaProvider,
  fetchBtcUtxos as fetchBtcUtxosViaProvider,
  fetchProtectedMrc20Outpoints as fetchProtectedMrc20OutpointsViaProvider,
} from '../libs/btcApi';
import { BTC_MIN_SPENDABLE_SATS, isBtcSpendableSats } from './btcSpendPolicy';
import { summarizeRawTx } from './btcMultisigScript';
import {
  calculateMaxTransferableBtc,
  formatSatsToBtc,
  planBtcTransfer,
  signPlannedBtcTransfer,
  type MaxBtcTransferEstimate,
} from './btcTransferPlanner';
import { assertChainWriteAllowed } from '../libs/runtimeDataPaths';

const METALET_HOST = 'https://www.metalet.space';
const NET = 'livenet';
const SATOSHI_PER_UNIT = 100_000_000;
const SPACE_TO_SATS = new Decimal(10).pow(8);
const MIN_DOGE_TRANSFER_SATOSHIS = 1_000_000; // 0.01 DOGE

export type TransferChain = 'mvc' | 'doge' | 'btc';

export interface FeeRateOption {
  title: string;
  desc: string;
  feeRate: number;
}

export interface FeeSummaryResult {
  list: FeeRateOption[];
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const json = (await res.json()) as { code?: number; message?: string; data?: T };
  if (json.code !== 0 && json.code !== undefined) {
    throw new Error(json.message || 'API request failed');
  }
  const data = json.data ?? json;
  return data as T;
}

async function fetchPost<T>(url: string, body: Record<string, string>): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { code?: number; message?: string; data?: T };
  if (json.code !== 0 && json.code !== undefined) {
    throw new Error(json.message || 'API request failed');
  }
  return (json.data ?? json) as T;
}

/**
 * Fetch fee rate summary for a chain (MVC or DOGE). No auth required.
 * API returns { code: 0, data: { list: [...] } }; we normalize to { list }.
 */
export async function getFeeSummary(chain: TransferChain): Promise<FeeSummaryResult> {
  const path =
    chain === 'mvc'
      ? '/wallet-api/v4/mvc/fee/summary'
      : chain === 'btc' ? '/wallet-api/v3/btc/fee/summary'
      : '/wallet-api/v4/doge/fee/summary';
  const url = `${METALET_HOST}${path}?net=${NET}`;
  const res = await fetchJson<{ list: FeeRateOption[] }>(url);
  return Array.isArray(res) ? { list: res } : res;
}

/**
 * Get default (Avg) fee rate for a chain.
 */
export function getDefaultFeeRate(chain: TransferChain, list: FeeRateOption[]): number {
  const avg = list.find((x) => x.title === 'Avg');
  if (chain === 'mvc') return avg?.feeRate ?? 1;
  if (chain === 'btc') return avg?.feeRate ?? 2;
  return avg?.feeRate ?? 200_000; // DOGE sat/kB
}

/** Fetch DOGE UTXOs for address (no auth). */
interface DogeUtxoItem {
  address: string;
  txid: string;
  outIndex: number;
  value: number;
  height: number;
  flag?: string;
}

async function fetchDogeTxHex(txId: string): Promise<string> {
  const url = `${METALET_HOST}/wallet-api/v4/doge/tx/raw?net=${NET}&txId=${encodeURIComponent(txId)}`;
  const res = await fetchJson<{ rawTx: string }>(url);
  const raw = Array.isArray(res) ? undefined : ((res as any).hex ?? (res as any).rawTx);
  if (!raw) throw new Error(`Failed to fetch raw tx for ${txId}`);
  return raw;
}

async function fetchDogeUtxos(address: string): Promise<DogeUtxoItem[]> {
  const url = `${METALET_HOST}/wallet-api/v4/doge/address/utxo-list?net=${NET}&address=${encodeURIComponent(address)}`;
  const data = (await fetchJson<{ list: DogeUtxoItem[] }>(url)) as { list: DogeUtxoItem[] };
  const list = data?.list ?? [];
  const all = list.filter((u) => u.value >= MIN_DOGE_TRANSFER_SATOSHIS);
  const confirmed = all.filter((u: any) => u.height > 0);
  return confirmed.length > 0 ? confirmed : all;
}

/** Build DOGE UTXO array with rawTx (SDK expects rawTx for correct signing; reference uses needRawTx: true). */
async function fetchDogeUtxosForSign(address: string): Promise<{ txId: string; outputIndex: number; satoshis: number; address: string; rawTx?: string }[]> {
  const items = await fetchDogeUtxos(address);
  const utxos: { txId: string; outputIndex: number; satoshis: number; address: string; rawTx?: string }[] = items.map((u) => ({
    txId: u.txid,
    outputIndex: u.outIndex,
    satoshis: u.value,
    address: u.address || address,
  }));
  for (const utxo of utxos) {
    try {
      utxo.rawTx = await fetchDogeTxHex(utxo.txId);
    } catch (e) {
      console.warn('[Transfer] DOGE: failed to fetch rawTx for', utxo.txId, getErrorMessage(e));
    }
  }
  return utxos;
}

interface BroadcastDogeResponse {
  TxId: string;
}

/** Broadcast DOGE transaction. Returns TxId. */
async function broadcastDogeTx(rawTx: string): Promise<string> {
  assertChainWriteAllowed();
  const url = `${METALET_HOST}/wallet-api/v4/doge/tx/broadcast`;
  const data = await fetchPost<BroadcastDogeResponse>(url, { net: NET, rawTx });
  return data.TxId;
}

export interface TransferPreview {
  fromAddress: string;
  toAddress: string;
  amount: string;
  amountUnit: string;
  feeEstimated: string;
  feeEstimatedUnit: string;
  total: string;
  totalUnit: string;
  feeRateSatPerVb: number;
}

/**
 * Build transfer preview (for confirmation step). Validates inputs and returns estimated fee/total.
 */
export async function buildTransferPreview(
  store: MetabotStore,
  params: {
    metabotId: number;
    chain: TransferChain;
    toAddress: string;
    amountSpaceOrDoge: string;
    feeRate: number;
  }
): Promise<TransferPreview> {
  const wallet = store.getMetabotWalletByMetabotId(params.metabotId);
  if (!wallet?.mnemonic?.trim()) throw new Error('Wallet not found');
  const addressIndex = parseAddressIndexFromPath(wallet.path ?? "m/44'/10001'/0'/0/0");

  const unit = params.chain === 'mvc' ? 'SPACE' : params.chain === 'btc' ? 'BTC' : 'DOGE';
  let amountSats: number;
  if (params.chain === 'mvc') {
    amountSats = new Decimal(params.amountSpaceOrDoge).mul(SPACE_TO_SATS).toNumber();
    if (!Number.isFinite(amountSats) || amountSats < 600) throw new Error('Invalid amount');
  } else if (params.chain === 'btc') {
    amountSats = Math.floor(new Decimal(params.amountSpaceOrDoge).mul(SATOSHI_PER_UNIT).toNumber());
    if (!isBtcSpendableSats(amountSats)) {
      throw new Error(`Minimum BTC transfer is ${BTC_MIN_SPENDABLE_SATS} satoshis`);
    }
  } else {
    amountSats = Math.floor(new Decimal(params.amountSpaceOrDoge).mul(SATOSHI_PER_UNIT).toNumber());
    if (amountSats < MIN_DOGE_TRANSFER_SATOSHIS) throw new Error('Minimum 0.01 DOGE');
  }

  if (params.chain === 'btc') {
    const btcWallet = getBtcWalletForTransfer(wallet.mnemonic, addressIndex);
    const fromAddress = btcWallet.getAddress();
    const protectedMrc20 = await fetchProtectedMrc20OutpointsViaProvider(fromAddress);
    const inventory = await fetchBtcUtxoInventoryViaProvider(fromAddress, {
      protectedOutpoints: protectedMrc20.outpoints,
    });
    const plan = planBtcTransfer({
      spendableUtxos: inventory.spendableUtxos,
      toAddress: params.toAddress,
      changeAddress: fromAddress,
      amountSats,
      feeRate: params.feeRate,
      inputScriptType: btcWallet.getScriptType(),
      network: btcWallet.getNetwork(),
    });
    const totalSats = amountSats + plan.feeSats;
    return {
      fromAddress,
      toAddress: params.toAddress.trim(),
      amount: formatSatsToBtc(amountSats),
      amountUnit: unit,
      feeEstimated: formatSatsToBtc(plan.feeSats),
      feeEstimatedUnit: unit,
      total: formatSatsToBtc(totalSats),
      totalUnit: unit,
      feeRateSatPerVb: params.feeRate,
    };
  }

  const fromAddress =
    params.chain === 'mvc'
      ? (await getMvcWallet(wallet.mnemonic, addressIndex)).getAddress()
      : (await getDogeWallet(wallet.mnemonic, addressIndex)).getAddress();

  const feeEstimatedSats = params.chain === 'mvc' ? 200 * params.feeRate : 300 * (params.feeRate / 1000);
  const totalSats = amountSats + Math.ceil(feeEstimatedSats);
  const feeValue = feeEstimatedSats / SATOSHI_PER_UNIT;
  const totalValue = totalSats / SATOSHI_PER_UNIT;

  return {
    fromAddress,
    toAddress: params.toAddress,
    amount: new Decimal(amountSats).div(SATOSHI_PER_UNIT).toFixed(8),
    amountUnit: unit,
    feeEstimated: feeValue.toFixed(8),
    feeEstimatedUnit: unit,
    total: totalValue.toFixed(8),
    totalUnit: unit,
    feeRateSatPerVb: params.feeRate,
  };
}

/**
 * Estimate the maximum safe transferable BTC for a MetaBot wallet at `feeRate`.
 * Excludes all protected UTXOs (<1000 sat carriers, inline inscription/BRC20
 * UTXOs, and explicitly indexed MRC20 UTXOs) and subtracts the exact estimated
 * 1-output sweep miner fee for the selected fee rate.
 */
export async function estimateMaxBtcTransfer(
  store: MetabotStore,
  params: {
    metabotId: number;
    feeRate: number;
    toAddress?: string;
  },
): Promise<MaxBtcTransferEstimate> {
  const wallet = store.getMetabotWalletByMetabotId(params.metabotId);
  if (!wallet?.mnemonic?.trim()) throw new Error('Wallet not found');
  const addressIndex = parseAddressIndexFromPath(wallet.path ?? "m/44'/10001'/0'/0/0");
  const btcWallet = getBtcWalletForTransfer(wallet.mnemonic, addressIndex);
  const btcAddress = btcWallet.getAddress();

  const protectedMrc20 = await fetchProtectedMrc20OutpointsViaProvider(btcAddress);
  const inventory = await fetchBtcUtxoInventoryViaProvider(btcAddress, {
    protectedOutpoints: protectedMrc20.outpoints,
  });

  return calculateMaxTransferableBtc({
    address: btcAddress,
    spendableUtxos: inventory.spendableUtxos,
    protectedUtxos: inventory.protectedUtxos,
    feeRate: params.feeRate,
    toAddress: params.toAddress,
    inputScriptType: btcWallet.getScriptType(),
    mrc20ProtectionVerified: protectedMrc20.verified,
    network: btcWallet.getNetwork(),
  });
}

export interface ExecuteTransferResult {
  success: boolean;
  txId?: string;
  error?: string;
}

interface MvcCachedFundingUtxo {
  txId: string;
  outputIndex: number;
  satoshis: number;
  address: string;
  height: number;
}

interface MvcPendingFundingCacheEntry extends MvcCachedFundingUtxo {
  createdAt: number;
}

interface MvcSpendSessionState {
  excludedOutpoints: Map<string, number>;
  pendingFundingUtxos: MvcPendingFundingCacheEntry[];
}

type MvcTransferSessionSnapshot = {
  excludeOutpoints: string[];
  preferredFundingUtxos: MvcCachedFundingUtxo[];
};

type MvcTransferFundingRecovery = typeof recoverMvcFundingCandidatesFromPinHistory;
type MvcTransferAddressHistoryFundingRecovery = typeof recoverMvcFundingCandidatesFromAddressHistory;

type MvcTransferSessionStore = Pick<
  MetabotStore,
  'getMetabotById' | 'listRecentPinTransactionsByAddress'
>;

type BuildMvcTransferSessionSnapshot = (
  metabotStore: MvcTransferSessionStore,
  metabotId: number,
) => Promise<MvcTransferSessionSnapshot>;

interface MvcTransferWorkerSuccess {
  success: true;
  txId: string;
  spentOutpoints?: string[];
  changeUtxo?: MvcCachedFundingUtxo | null;
}

interface MvcTransferWorkerFailure {
  success: false;
  error: string;
  staleOutpoints?: string[];
  requestedSats?: number;
  spendableSats?: number;
}

function isMvcProviderStaleFundingMessage(message: string): boolean {
  return String(message || '').includes('MVC funding inputs are stale on the provider');
}

function createTerminalMvcStaleFundingFailure(metabotId: number): MvcTransferWorkerFailure {
  const excludedOutpoints = getMvcSpendSessionSnapshot(metabotId).excludeOutpoints;
  return {
    success: false,
    error: '所有已知 MVC 手续费输入都已失效，且当前没有获取到新的可花费 UTXO。请先向该 MetaBot 的 MVC 地址转入一笔新的小额 SPACE，等待钱包/索引刷新后再重试。',
    staleOutpoints: excludedOutpoints,
  };
}

function withMvcFundingHintFailure(failure: MvcTransferWorkerFailure): MvcTransferWorkerFailure {
  const error = String(failure.error || '');
  if (!error || error.includes(MVC_FUNDING_USER_MESSAGE_ZH)) return failure;
  return { ...failure, error: `${error}; ${MVC_FUNDING_USER_MESSAGE_ZH}` };
}

export function getBtcWalletForTransfer(mnemonic: string, addressIndex: number): BtcWallet {
  return new BtcWallet({
    coinType: CoinType.MVC,
    addressType: AddressType.SameAsMvc,
    addressIndex,
    network: 'livenet' as const,
    mnemonic,
  });
}

export async function fetchBtcUtxosForTransfer(address: string): Promise<{ txId: string; outputIndex: number; satoshis: number; address: string; rawTx?: string; confirmed?: boolean }[]> {
  return await fetchBtcUtxosViaProvider(address, true);
}

async function broadcastBtcTx(rawTx: string): Promise<string> {
  return await broadcastBtcTxViaProvider(rawTx);
}

/** Safe error message extraction without relying on instanceof Error (avoids cross-realm issues). */
function getErrorMessage(err: unknown): string {
  if (err != null && typeof err === 'object' && 'message' in err && typeof (err as Error).message === 'string') {
    return (err as Error).message;
  }
  return String(err);
}

export const DEFAULT_TRANSFER_MVC_WORKER_TIMEOUT_MS = 240_000;

export function resolveTransferMvcWorkerTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const specificRaw = Number(env.IDBOTS_TRANSFER_MVC_WORKER_TIMEOUT_MS);
  if (Number.isFinite(specificRaw) && specificRaw > 0) {
    return Math.floor(specificRaw);
  }
  const sharedRaw = Number(env.IDBOTS_WALLET_WORKER_TIMEOUT_MS);
  if (Number.isFinite(sharedRaw) && sharedRaw > 0) {
    return Math.floor(sharedRaw);
  }
  return DEFAULT_TRANSFER_MVC_WORKER_TIMEOUT_MS;
}

/**
 * Run MVC transfer in a subprocess worker to avoid meta-contract "instanceof" issues in Electron main.
 * The worker owns UTXO selection + broadcast retries and returns the final txid.
 */
async function runMvcTransferWorker(params: {
  mnemonic: string;
  path: string;
  toAddress: string;
  amountSats: number;
  feeRate: number;
  excludeOutpoints?: string[];
  preferredFundingUtxos?: MvcCachedFundingUtxo[];
}): Promise<MvcTransferWorkerSuccess | MvcTransferWorkerFailure> {
  const appPath = app?.getAppPath?.() ?? process.cwd();
  const workerBasename = 'transferMvcWorker.js';
  const candidatePaths = getMainWorkerCandidatePaths({
    moduleDir: __dirname,
    appPath,
    workerBasename,
  });
  const workerPathResolved = resolveMainWorkerPath({
    moduleDir: __dirname,
    appPath,
    workerBasename,
    exists: fs.existsSync,
  });
  if (!workerPathResolved) {
    console.error('[Transfer] transferMvcWorker.js not found. Tried:', candidatePaths);
    return { success: false, error: 'Transfer worker not found. Run npm run compile:electron.' };
  }
  const workerPath = path.isAbsolute(workerPathResolved) ? workerPathResolved : path.resolve(appPath, workerPathResolved);
  const baseEnv = { ...process.env };
  delete baseEnv.ELECTRON_RUN_AS_NODE;
  delete baseEnv.ELECTRON_NO_ATTACH_CONSOLE;
  delete baseEnv.NODE_PATH;
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ELECTRON_RUN_AS_NODE: '1',
    IDBOTS_METABOT_MNEMONIC: params.mnemonic,
    IDBOTS_METABOT_PATH: params.path,
  };
  const electronExe = resolveElectronExecutablePath();
  if (!electronExe || !fs.existsSync(electronExe)) {
    console.error('[Transfer] Electron executable not found for worker');
    return { success: false, error: 'Electron executable not found' };
  }
  const spawnCwd = app?.getPath?.('userData') ?? process.cwd();
  const payloadStr = JSON.stringify({
    toAddress: params.toAddress,
    amountSats: params.amountSats,
    feeRate: params.feeRate,
    excludeOutpoints: params.excludeOutpoints ?? [],
    preferredFundingUtxos: params.preferredFundingUtxos ?? [],
  });
  const timeoutMs = resolveTransferMvcWorkerTimeoutMs(env);

  return new Promise((resolve) => {
    const child = spawn(electronExe, [workerPath], {
      cwd: spawnCwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupTimers = () => {
      clearTimeout(watchdogTimer);
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
    };

    const watchdogTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // best effort
      }
      killEscalationTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // best effort
        }
      }, 3_000);
      killEscalationTimer.unref?.();
      console.error(`[Transfer] MVC worker timed out after ${timeoutMs}ms`);
      resolve({ success: false, error: `MVC transfer worker timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    watchdogTimer.unref?.();

    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });
    child.stdin?.on('error', () => {});
    child.stdin?.write(payloadStr, () => child.stdin?.end());
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      console.error('[Transfer] MVC worker spawn error:', getErrorMessage(err));
      resolve({ success: false, error: getErrorMessage(err) });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      const output = stdout.trim() || stderr.trim();
      if (stderr.trim()) console.log('[Transfer] MVC worker stderr:', stderr.trim());
      if (code !== 0) console.error('[Transfer] MVC worker exit code:', code, 'stderr:', stderr || '(none)');
      if (!output) {
        resolve({ success: false, error: 'MVC worker returned empty output' });
        return;
      }
      const lines = output
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const lastLine = lines[lines.length - 1] ?? output;
      try {
        const result = JSON.parse(lastLine) as Record<string, unknown>;
        if (result.success === true && result.txId) {
          resolve({
            success: true,
            txId: String(result.txId),
            spentOutpoints: Array.isArray(result.spentOutpoints) ? result.spentOutpoints : undefined,
            changeUtxo: normalizeMvcCachedFundingUtxo(result.changeUtxo) ?? null,
          });
        } else {
          resolve({
            success: false,
            error: String(result.error || 'Worker did not return txId'),
            staleOutpoints: Array.isArray(result.staleOutpoints) ? result.staleOutpoints : undefined,
            requestedSats: Number.isFinite(Number(result.requestedSats)) ? Number(result.requestedSats) : undefined,
            spendableSats: Number.isFinite(Number(result.spendableSats)) ? Number(result.spendableSats) : undefined,
          });
        }
      } catch (e) {
        console.error('[Transfer] MVC worker output parse failed:', output);
        resolve({ success: false, error: output || getErrorMessage(e) });
      }
    });
  });
}

export async function buildMvcTransferSessionSnapshot(
  metabotStore: MvcTransferSessionStore,
  metabotId: number,
  options: {
    recoverMvcFundingCandidates?: MvcTransferFundingRecovery;
    recoverMvcAddressHistoryFundingCandidates?: MvcTransferAddressHistoryFundingRecovery;
  } = {},
): Promise<MvcTransferSessionSnapshot> {
  const sessionSnapshot = getMvcSpendSessionSnapshot(metabotId);
  if (sessionSnapshot.preferredFundingUtxos.length > 0) {
    return sessionSnapshot;
  }
  if (sessionSnapshot.excludeOutpoints.length === 0) {
    return sessionSnapshot;
  }

  const metabot = metabotStore.getMetabotById(metabotId);
  const mvcAddress = String(metabot?.mvc_address || '').trim();
  if (!mvcAddress) {
    return sessionSnapshot;
  }

  const recoverMvcFundingCandidates =
    options.recoverMvcFundingCandidates ?? recoverMvcFundingCandidatesFromPinHistory;
  let recoveredFundingUtxos: MvcCachedFundingUtxo[] = [];
  const recentPinTransactions = metabotStore.listRecentPinTransactionsByAddress(mvcAddress, 8);
  if (recentPinTransactions.length > 0) {
    try {
      recoveredFundingUtxos = await recoverMvcFundingCandidates({
        address: mvcAddress,
        recentPinTransactions,
        excludedOutpoints: sessionSnapshot.excludeOutpoints,
        onRecoverError: ({ txid, error }) => {
          console.warn('[Transfer] MVC funding recovery tx probe failed', {
            metabotId,
            mvcAddress,
            txid,
            error,
          });
        },
      });
    } catch (error) {
      console.warn('[Transfer] MVC funding recovery failed; falling back to provider UTXOs', {
        metabotId,
        mvcAddress,
        error: getErrorMessage(error),
      });
    }
  }

  if (recoveredFundingUtxos.length === 0) {
    const recoverMvcAddressHistoryFundingCandidates =
      options.recoverMvcAddressHistoryFundingCandidates ?? recoverMvcFundingCandidatesFromAddressHistory;
    try {
      recoveredFundingUtxos = await recoverMvcAddressHistoryFundingCandidates({
        address: mvcAddress,
        excludedOutpoints: sessionSnapshot.excludeOutpoints,
        onRecoverError: ({ txid, error }) => {
          console.warn('[Transfer] MVC address-history funding recovery tx probe failed', {
            metabotId,
            mvcAddress,
            txid,
            error,
          });
        },
      });
    } catch (error) {
      console.warn('[Transfer] MVC address-history funding recovery failed; falling back to provider UTXOs', {
        metabotId,
        mvcAddress,
        error: getErrorMessage(error),
      });
    }
  }

  if (recoveredFundingUtxos.length === 0) {
    console.log('[Transfer] MVC funding recovery found no usable local candidates', {
      metabotId,
      mvcAddress,
      recentPinTransactions: recentPinTransactions.map((item) => item.txid),
      excludedOutpoints: sessionSnapshot.excludeOutpoints,
    });
    return sessionSnapshot;
  }

  console.log('[Transfer] Recovered MVC funding candidates from local history', {
    metabotId,
    mvcAddress,
    recoveredOutpoints: recoveredFundingUtxos.map((utxo) => getMvcCachedFundingOutpointKey(utxo)),
  });

  // Cross-reference recovered candidates against the live provider to filter out phantom
  // UTXOs from dropped/rejected transactions.
  let providerValidatedUtxos = recoveredFundingUtxos;
  try {
    const providerUtxos = await fetchMvcAddressUtxos(mvcAddress);
    const providerOutpoints = new Set(providerUtxos.map((u) => `${u.txId}:${u.outputIndex}`));
    providerValidatedUtxos = filterRecoveredCandidatesByProvider(recoveredFundingUtxos, providerUtxos);
    if (providerValidatedUtxos.length < recoveredFundingUtxos.length) {
      console.warn('[Transfer] Filtered out phantom recovered UTXOs not confirmed by provider', {
        metabotId,
        mvcAddress,
        providerOutpoints: Array.from(providerOutpoints),
        recoveredOutpoints: recoveredFundingUtxos.map((utxo) => getMvcCachedFundingOutpointKey(utxo)),
        validatedOutpoints: providerValidatedUtxos.map((utxo) => getMvcCachedFundingOutpointKey(utxo)),
      });
    }
  } catch (error) {
    console.warn('[Transfer] Failed to cross-reference recovered UTXOs against provider; using all recovered', {
      metabotId,
      mvcAddress,
      error: getErrorMessage(error),
    });
  }

  if (providerValidatedUtxos.length === 0) {
    return sessionSnapshot;
  }

  return {
    excludeOutpoints: sessionSnapshot.excludeOutpoints,
    preferredFundingUtxos: mergeMvcFundingCandidates(
      sessionSnapshot.preferredFundingUtxos,
      providerValidatedUtxos,
    ),
  };
}

export async function runMvcTransferWorkerWithSessionRecovery(params: {
  metabotStore: MvcTransferSessionStore;
  metabotId: number;
  buildSessionSnapshot?: BuildMvcTransferSessionSnapshot;
  requestFreshFunding?: () => Promise<boolean>;
  runWorkerForSession: (
    sessionSnapshot: MvcTransferSessionSnapshot
  ) => Promise<MvcTransferWorkerSuccess | MvcTransferWorkerFailure>;
  /** Fresh-funding retry ceiling (default 5 total cycles). */
  maxAttempts?: number;
  /** First backoff delay between retries; default 1s, doubling. */
  retryBaseDelayMs?: number;
  /** Test seam for the retry backoff. */
  sleep?: (ms: number) => Promise<void>;
}): Promise<{
  workerResult: MvcTransferWorkerSuccess | MvcTransferWorkerFailure;
  sessionSnapshot: MvcTransferSessionSnapshot;
  retriedAfterStaleFunding: boolean;
  requestedFreshFundingAfterStale: boolean;
}> {
  const buildSessionSnapshot = params.buildSessionSnapshot ?? buildMvcTransferSessionSnapshot;
  const initialSnapshot = await buildSessionSnapshot(params.metabotStore, params.metabotId);
  const initialResult = await params.runWorkerForSession(initialSnapshot);
  if (initialResult.success) {
    return {
      workerResult: initialResult,
      sessionSnapshot: initialSnapshot,
      retriedAfterStaleFunding: false,
      requestedFreshFundingAfterStale: false,
    };
  }

  const initialFailure = initialResult as MvcTransferWorkerFailure;
  const staleOutpoints = Array.isArray(initialFailure.staleOutpoints)
    ? initialFailure.staleOutpoints
    : [];
  if (!isMvcProviderStaleFundingMessage(initialFailure.error) || staleOutpoints.length === 0) {
    return {
      workerResult: initialResult,
      sessionSnapshot: initialSnapshot,
      retriedAfterStaleFunding: false,
      requestedFreshFundingAfterStale: false,
    };
  }

  recordMvcSpentOutpoints(params.metabotId, staleOutpoints);
  let latestSnapshot = initialSnapshot;
  const recoveredSnapshot = await buildSessionSnapshot(params.metabotStore, params.metabotId);
  latestSnapshot = recoveredSnapshot;
  if (recoveredSnapshot.preferredFundingUtxos.length > 0) {
    const retryResult = await params.runWorkerForSession(recoveredSnapshot);
    if (retryResult.success) {
      return {
        workerResult: retryResult,
        sessionSnapshot: recoveredSnapshot,
        retriedAfterStaleFunding: true,
        requestedFreshFundingAfterStale: false,
      };
    }

    const retryFailure = retryResult as MvcTransferWorkerFailure;
    const retryStaleOutpoints = Array.isArray(retryFailure.staleOutpoints)
      ? retryFailure.staleOutpoints
      : [];
    if (!isMvcProviderStaleFundingMessage(retryFailure.error) || retryStaleOutpoints.length === 0) {
      return {
        workerResult: retryResult,
        sessionSnapshot: recoveredSnapshot,
        retriedAfterStaleFunding: true,
        requestedFreshFundingAfterStale: false,
      };
    }

    recordMvcSpentOutpoints(params.metabotId, retryStaleOutpoints);
  }

  if (!params.requestFreshFunding) {
    clearMvcExcludedOutpoints(params.metabotId);
    return {
      workerResult: createTerminalMvcStaleFundingFailure(params.metabotId),
      sessionSnapshot: latestSnapshot,
      retriedAfterStaleFunding: false,
      requestedFreshFundingAfterStale: false,
    };
  }

  const maxAttempts = resolveMvcFundingMaxAttempts(params.maxAttempts);
  const retrySleep = params.sleep ?? sleepMs;
  let requestAttempted = false;
  let retriedAfterStaleFunding = false;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1) {
      const delayMs = mvcFundingRetryDelayMs(attempt - 1, { baseDelayMs: params.retryBaseDelayMs });
      if (delayMs > 0) await retrySleep(delayMs);
    }
    requestAttempted = true;
    const requestedFreshFunding = await params.requestFreshFunding();
    if (!requestedFreshFunding) {
      clearMvcExcludedOutpoints(params.metabotId);
      return {
        workerResult: withMvcFundingHintFailure(createTerminalMvcStaleFundingFailure(params.metabotId)),
        sessionSnapshot: latestSnapshot,
        retriedAfterStaleFunding,
        requestedFreshFundingAfterStale: requestAttempted,
      };
    }

    const refreshedSnapshot = await buildSessionSnapshot(params.metabotStore, params.metabotId);
    const refreshedResult = await params.runWorkerForSession(refreshedSnapshot);
    retriedAfterStaleFunding = true;
    if (refreshedResult.success) {
      return {
        workerResult: refreshedResult,
        sessionSnapshot: refreshedSnapshot,
        retriedAfterStaleFunding: true,
        requestedFreshFundingAfterStale: requestAttempted,
      };
    }

    const refreshedFailure = refreshedResult as MvcTransferWorkerFailure;
    const refreshedStaleOutpoints = Array.isArray(refreshedFailure.staleOutpoints)
      ? refreshedFailure.staleOutpoints
      : [];
    if (!isMvcProviderStaleFundingMessage(refreshedFailure.error) || refreshedStaleOutpoints.length === 0) {
      return {
        workerResult: refreshedResult,
        sessionSnapshot: refreshedSnapshot,
        retriedAfterStaleFunding: true,
        requestedFreshFundingAfterStale: requestAttempted,
      };
    }
    recordMvcSpentOutpoints(params.metabotId, refreshedStaleOutpoints);
    latestSnapshot = refreshedSnapshot;
  }

  clearMvcExcludedOutpoints(params.metabotId);
  return {
    workerResult: withMvcFundingHintFailure(createTerminalMvcStaleFundingFailure(params.metabotId)),
    sessionSnapshot: latestSnapshot,
    retriedAfterStaleFunding,
    requestedFreshFundingAfterStale: requestAttempted,
  };
}

/**
 * Execute a native-coin transfer: SPACE (MVC), DOGE, or BTC.
 * MVC uses a subprocess worker to avoid meta-contract instanceof issues in Electron main.
 */
export async function executeTransfer(
  store: MetabotStore,
  params: {
    metabotId: number;
    chain: TransferChain;
    toAddress: string;
    amountSpaceOrDoge: string;
    feeRate: number;
  }
): Promise<ExecuteTransferResult> {
  console.log('[Transfer] executeTransfer start', {
    chain: params.chain,
    metabotId: params.metabotId,
    toAddress: params.toAddress,
    amountSpaceOrDoge: params.amountSpaceOrDoge,
    feeRate: params.feeRate,
  });
  const wallet = store.getMetabotWalletByMetabotId(params.metabotId);
  if (!wallet?.mnemonic?.trim()) {
    console.error('[Transfer] Wallet not found for metabot', params.metabotId);
    return { success: false, error: 'Wallet not found' };
  }
  const addressIndex = parseAddressIndexFromPath(wallet.path ?? "m/44'/10001'/0'/0/0");

  try {
    if (params.chain === 'mvc') {
      console.log('[Transfer] MVC: queueing governed spend job', {
        metabotId: params.metabotId,
        action: 'mvc_transfer',
      });
      return getMvcSpendCoordinator().runMvcSpendJob({
        metabotId: params.metabotId,
        action: 'mvc_transfer',
        execute: async () => {
          const amountSats = Math.floor(new Decimal(params.amountSpaceOrDoge).mul(SPACE_TO_SATS).toNumber());
          const workerSessionResult = await runMvcTransferWorkerWithSessionRecovery({
            metabotStore: store,
            metabotId: params.metabotId,
            requestFreshFunding: async () => {
              const metabot = store.getMetabotById(params.metabotId);
              const mvcAddress = String(metabot?.mvc_address || '').trim();
              if (!mvcAddress) {
                return false;
              }
              console.log('[Transfer] MVC: requesting fresh funding after stale transfer inputs', {
                metabotId: params.metabotId,
                mvcAddress,
              });
              const subsidy = await requestMvcGasSubsidy({
                mvcAddress,
                mnemonic: wallet.mnemonic,
                path: wallet.path ?? "m/44'/10001'/0'/0/0",
              });
              if (!isMvcSubsidyGranted(subsidy)) {
                console.warn('[Transfer] MVC: fresh funding request after stale transfer inputs failed', {
                  metabotId: params.metabotId,
                  mvcAddress,
                  status: subsidy.status,
                  error: subsidy.error || 'Traffic subsidy request failed',
                });
                return false;
              }
              console.log('[Transfer] MVC: fresh funding request after stale transfer inputs succeeded', {
                metabotId: params.metabotId,
                mvcAddress,
              });
              return true;
            },
            runWorkerForSession: async (sessionSnapshot) => {
              console.log('[Transfer] MVC: running worker', {
                amountSats,
                feeRate: params.feeRate,
                toAddress: params.toAddress,
                excludedOutpoints: sessionSnapshot.excludeOutpoints,
                preferredFundingOutpoints: sessionSnapshot.preferredFundingUtxos.map((utxo) => getMvcCachedFundingOutpointKey(utxo)),
              });
              return runMvcTransferWorker({
                mnemonic: wallet.mnemonic,
                path: wallet.path ?? "m/44'/10001'/0'/0/0",
                toAddress: params.toAddress,
                amountSats,
                feeRate: params.feeRate,
                excludeOutpoints: sessionSnapshot.excludeOutpoints,
                preferredFundingUtxos: sessionSnapshot.preferredFundingUtxos,
              });
            },
          });
          const workerResult = workerSessionResult.workerResult;
          if (workerSessionResult.retriedAfterStaleFunding) {
            console.log('[Transfer] MVC: retried worker with recovered funding after stale provider state', {
              metabotId: params.metabotId,
              success: workerResult.success,
              requestedFreshFundingAfterStale: workerSessionResult.requestedFreshFundingAfterStale,
            });
          }
          if (workerResult.success) {
            const successResult = workerResult as MvcTransferWorkerSuccess;
            recordMvcSpentOutpoints(params.metabotId, successResult.spentOutpoints);
            replaceMvcPendingFundingUtxos(params.metabotId, successResult.changeUtxo);
            const txId = successResult.txId;
            console.log('[Transfer] MVC governed spend completed', {
              metabotId: params.metabotId,
              txId,
              spentOutpoints: successResult.spentOutpoints ?? [],
              changeOutpoint: successResult.changeUtxo
                ? getMvcCachedFundingOutpointKey(successResult.changeUtxo)
                : null,
            });
            return { success: true, txId };
          } else {
            const failureResult = workerResult as MvcTransferWorkerFailure;
            const isInsufficient = String(failureResult.error || '').toLowerCase().includes('not enough balance');
            const isTerminalStale = String(failureResult.error || '').includes('所有已知 MVC 手续费输入都已失效');
            if (isInsufficient || isTerminalStale) {
              // Provider balance/index state may have drifted or all known UTXOs excluded;
              // do not carry stale exclusions across requests.
              clearMvcExcludedOutpoints(params.metabotId);
            } else {
              recordMvcSpentOutpoints(params.metabotId, failureResult.staleOutpoints);
            }
            let errMsg = failureResult.error;
            if (
              isInsufficient
              && Number.isFinite(failureResult.requestedSats)
              && Number.isFinite(failureResult.spendableSats)
            ) {
              const requested = new Decimal(failureResult.requestedSats as number).div(SATOSHI_PER_UNIT).toFixed(8);
              const spendable = new Decimal(failureResult.spendableSats as number).div(SATOSHI_PER_UNIT).toFixed(8);
              errMsg = `${failureResult.error} (requested ${requested} SPACE, spendable ${spendable} SPACE with current provider UTXOs)`;
            }
            console.error('[Transfer] MVC worker failed:', errMsg, {
              staleOutpoints: failureResult.staleOutpoints ?? [],
              requestedSats: failureResult.requestedSats,
              spendableSats: failureResult.spendableSats,
            });
            return { success: false, error: errMsg };
          }
        },
      });
    }

    if (params.chain === 'doge') {
      const amountSatoshis = Math.floor(new Decimal(params.amountSpaceOrDoge).mul(SATOSHI_PER_UNIT).toNumber());
      if (amountSatoshis < MIN_DOGE_TRANSFER_SATOSHIS) {
        return { success: false, error: 'Minimum transfer is 0.01 DOGE' };
      }
      console.log('[Transfer] DOGE: signing', { amountSatoshis, feeRate: params.feeRate });
      const dogeWallet = await getDogeWallet(wallet.mnemonic, addressIndex);
      const address = dogeWallet.getAddress();
      const utxos = await fetchDogeUtxosForSign(address);
      if (utxos.length === 0) {
        console.error('[Transfer] DOGE: no UTXOs');
        return { success: false, error: 'No UTXOs available' };
      }
      const { txId, rawTx } = await dogeWallet.signTransaction({
        utxos,
        outputs: [{ address: params.toAddress, satoshis: amountSatoshis }],
        feeRate: params.feeRate,
        changeAddress: address,
      });
      const broadcastTxId = await broadcastDogeTx(rawTx);
      console.log('[Transfer] DOGE success txId:', broadcastTxId ?? txId);
      return { success: true, txId: broadcastTxId ?? txId };
    }

    if (params.chain === 'btc') {
      const amountSatoshis = Math.floor(new Decimal(params.amountSpaceOrDoge).mul(SATOSHI_PER_UNIT).toNumber());
      // Metalet 1b3f93a: the floor is exactly 1000 sats (999 refused, 1000
      // allowed); a smaller output would be frozen by the carrier rule.
      if (!isBtcSpendableSats(amountSatoshis)) {
        return {
          success: false,
          error: `Minimum BTC transfer is ${BTC_MIN_SPENDABLE_SATS} satoshis: smaller outputs are frozen by the inscription-carrier rule`,
        };
      }
      console.log('[Transfer] BTC: signing', { amountSatoshis, feeRate: params.feeRate });
      const btcWallet = getBtcWalletForTransfer(wallet.mnemonic, addressIndex);
      const btcAddress = btcWallet.getAddress();
      const protectedMrc20 = await fetchProtectedMrc20OutpointsViaProvider(btcAddress);
      const inventory = await fetchBtcUtxoInventoryViaProvider(btcAddress, {
        protectedOutpoints: protectedMrc20.outpoints,
      });
      if (inventory.spendableUtxos.length === 0) {
        return { success: false, error: 'No BTC UTXOs available' };
      }
      const plan = planBtcTransfer({
        spendableUtxos: inventory.spendableUtxos,
        toAddress: params.toAddress,
        changeAddress: btcAddress,
        amountSats: amountSatoshis,
        feeRate: params.feeRate,
        inputScriptType: btcWallet.getScriptType(),
        network: btcWallet.getNetwork(),
      });

      const rawTxByTxId = new Map<string, string>();
      const selectedWithRawTx = [];
      for (const utxo of plan.selectedUtxos) {
        let rawTx = utxo.rawTx || rawTxByTxId.get(utxo.txId);
        if (!rawTx) {
          rawTx = await fetchBtcTxHexViaProvider(utxo.txId, {
            preferMempool: inventory.preferMempool,
          });
          rawTxByTxId.set(utxo.txId, rawTx);
        }
        selectedWithRawTx.push({ ...utxo, rawTx });
      }

      const { rawTx: btcRawTx } = signPlannedBtcTransfer(btcWallet, {
        ...plan,
        selectedUtxos: selectedWithRawTx,
      });

      // Post-sign defense-in-depth audit: guarantee zero outputs below the
      // 1000-sat inscription-carrier floor before broadcasting.
      const stranded = summarizeRawTx(btcRawTx).outputs.filter((output) => !isBtcSpendableSats(output.value));
      if (stranded.length > 0) {
        return {
          success: false,
          error: `BTC transfer would create an output of ${stranded.map((output) => `${output.value} sats`).join(', ')}; outputs below ${BTC_MIN_SPENDABLE_SATS} sats cannot be spent under the inscription-carrier rule. Adjust the amount (it changes the change output). Nothing was broadcast.`,
        };
      }
      const broadcastTxId = await broadcastBtcTx(btcRawTx);
      console.log('[Transfer] BTC success txId:', broadcastTxId);
      return { success: true, txId: broadcastTxId };
    }

    return { success: false, error: 'Unsupported chain' };
  } catch (err) {
    const message = getErrorMessage(err);
    console.error('[Transfer] executeTransfer error:', message);
    return { success: false, error: message };
  }
}
