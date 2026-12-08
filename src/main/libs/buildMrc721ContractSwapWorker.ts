/**
 * Subprocess worker (`ELECTRON_RUN_AS_NODE=1`) for MRC-721 V2.1 on-chain
 * MetaContract atomic swaps:
 *   - list_space : Proto 104 Mrc721SellForSpace listing tx
 *   - list_ft    : Proto 105 Mrc721SellForToken listing tx
 *   - buy_space  : 1-tx 0-seller-sig SPACE settlement (local verify)
 *   - buy_ft     : Single-pass non-broadcasting PrepTx + DepositTx + 0-sig SettleTx (all 4 contracts locally verified)
 *   - cancel     : Unified Proto 104 / Proto 105 OP_1 cancel tx (local verify)
 *   - refund_ft  : Crash-safe Proto 106 RefundCheckTx + RefundTx (all 3 contracts locally verified)
 *
 * This worker NEVER broadcasts transactions; it returns signed raw hexes so the
 * main process can persist SQLite checkpoints and stage broadcasts safely.
 */

import { API_NET, API_TARGET, FtManager, mvc } from 'meta-contract';
import { getMvcWalletFromPath } from '../services/metabotWalletService';
import {
  attachMvcFundingSignatureContext,
  selectMvcFundingUtxos,
} from '../services/tokenTransferAdapters';
import {
  attachResilientMvcFtApi,
  fetchMvcFundingUtxos,
} from './mvcFtWorkerApi';
import * as TokenProto from './mrc721-swap/tokenProto';
import * as Sdk from './mrc721-swap/mrc721MarketSdk';
import {
  assembleMrc721CancelTx,
  assembleMrc721FtListTx,
  assembleMrc721FtPrepPlan,
  assembleMrc721FtRefundTxs,
  assembleMrc721FtSettleTx,
  assembleMrc721SpaceBuyTx,
  assembleMrc721SpaceListTx,
  ensureContractSwapRuntime,
  extractTxSpentOutpoints,
  findDepositedFtOutputIndex,
  type SwapChangeUtxo,
  type SwapSpaceUtxo,
} from './mrc721ContractSwapAssembly';

const DEFAULT_PATH = "m/44'/10001'/0'/0/0";
// Funding floor > 600 sats ensures 1-sat and 546-sat MRC-721 pin UTXOs are never picked as fee inputs.
const FUNDING_UTXO_MIN_SATS = 601;

function logStep(message: string, details?: Record<string, unknown>): void {
  try {
    const suffix = details ? ` ${JSON.stringify(details)}` : '';
    process.stderr.write(`[buildMrc721ContractSwapWorker] ${message}${suffix}\n`);
  } catch {
    // ignore logging failures
  }
}

function getMessage(err: unknown): string {
  if (err != null && typeof err === 'object' && 'message' in err && typeof (err as Error).message === 'string') {
    const base = (err as Error).message;
    const cause =
      'cause' in err && (err as { cause?: unknown }).cause
        ? ` (${getMessage((err as { cause?: unknown }).cause)})`
        : '';
    return `${base}${cause}`;
  }
  return String(err);
}

function fail(error: string): never {
  const payload = JSON.stringify({ success: false, error });
  console.log(payload);
  process.exit(1);
}

function isInsufficientMvcFundingError(err: unknown): boolean {
  const normalized = getMessage(err).toLowerCase();
  return (
    normalized.includes('insufficient balance')
    || normalized.includes('not enough balance')
    || normalized.includes('余额不足')
  );
}

function normalizeExcludeOutpoints(input: unknown): Set<string> {
  if (!Array.isArray(input)) return new Set();
  return new Set(
    input
      .map((item) => String(item || '').trim().toLowerCase())
      .filter((value) => /^[0-9a-f]{64}:\d+$/.test(value)),
  );
}

function formatOutpoint(txId: string, outputIndex: number): string {
  return `${txId.trim().toLowerCase()}:${outputIndex}`;
}

async function resolveSpendableSpaceUtxos(params: {
  address: string;
  excludeOutpoints: ReadonlySet<string>;
  preferredFundingUtxos?: Array<{
    txId?: string;
    outputIndex?: number;
    satoshis?: number;
    height?: number;
  }>;
  explicitSpaceUtxos?: SwapSpaceUtxo[];
}): Promise<SwapSpaceUtxo[]> {
  if (Array.isArray(params.explicitSpaceUtxos) && params.explicitSpaceUtxos.length > 0) {
    return params.explicitSpaceUtxos.filter((u) => {
      const key = formatOutpoint(u.txId, u.outputIndex);
      return (
        /^[0-9a-f]{64}$/i.test(u.txId)
        && Number.isInteger(u.outputIndex)
        && u.outputIndex >= 0
        && u.satoshis >= FUNDING_UTXO_MIN_SATS
        && !params.excludeOutpoints.has(key)
      );
    });
  }

  const byOutpoint = new Map<string, SwapSpaceUtxo>();
  for (const pref of Array.isArray(params.preferredFundingUtxos) ? params.preferredFundingUtxos : []) {
    const txId = String(pref?.txId || '').trim().toLowerCase();
    const outputIndex = Number(pref?.outputIndex);
    const satoshis = Math.round(Number(pref?.satoshis || 0));
    const key = `${txId}:${outputIndex}`;
    if (
      /^[0-9a-f]{64}$/.test(txId)
      && Number.isInteger(outputIndex)
      && outputIndex >= 0
      && satoshis >= FUNDING_UTXO_MIN_SATS
      && !params.excludeOutpoints.has(key)
    ) {
      byOutpoint.set(key, {
        txId,
        outputIndex,
        satoshis,
        height: Number.isFinite(Number(pref?.height)) ? Number(pref?.height) : -1,
      });
    }
  }

  try {
    const upstream = await fetchMvcFundingUtxos(params.address, { logStep });
    for (const row of upstream) {
      const txId = String(row.txid || '').trim().toLowerCase();
      const outputIndex = Number(row.outIndex);
      const satoshis = Math.round(Number(row.value || 0));
      const key = `${txId}:${outputIndex}`;
      if (
        /^[0-9a-f]{64}$/.test(txId)
        && Number.isInteger(outputIndex)
        && outputIndex >= 0
        && satoshis >= FUNDING_UTXO_MIN_SATS
        && !params.excludeOutpoints.has(key)
      ) {
        byOutpoint.set(key, {
          txId,
          outputIndex,
          satoshis,
          height: Number.isFinite(Number(row.height)) ? Number(row.height) : 0,
        });
      }
    }
  } catch (err) {
    if (byOutpoint.size === 0) {
      throw err;
    }
    logStep('Upstream SPACE UTXO fetch failed; falling back to preferred session UTXOs', {
      error: getMessage(err),
      count: byOutpoint.size,
    });
  }

  return Array.from(byOutpoint.values());
}

function collectUnspentWalletChangeUtxos(params: {
  txs: Array<{ tx: any; skipOutputs?: Set<number> }>;
  walletAddress: string;
  allSpentOutpoints: ReadonlySet<string>;
}): SwapChangeUtxo[] {
  const result: SwapChangeUtxo[] = [];
  for (const entry of params.txs) {
    const txid = String(entry.tx.id || '').toLowerCase();
    const outputs = entry.tx.outputs ?? [];
    for (let i = 0; i < outputs.length; i++) {
      if (entry.skipOutputs?.has(i)) continue;
      const key = `${txid}:${i}`;
      if (params.allSpentOutpoints.has(key)) continue;
      const out = outputs[i];
      const satoshis = Number(out.satoshis || 0);
      if (satoshis < FUNDING_UTXO_MIN_SATS) continue;
      try {
        const outAddr = out.script.toAddress('livenet').toString();
        if (outAddr === params.walletAddress) {
          result.push({
            txId: txid,
            outputIndex: i,
            satoshis,
            address: params.walletAddress,
            height: -1,
          });
        }
      } catch {
        continue;
      }
    }
  }
  return result;
}

export interface Mrc721ContractSwapWorkerPayload {
  action: 'list_space' | 'list_ft' | 'buy_space' | 'buy_ft' | 'cancel' | 'refund_ft';
  feeRate?: number;
  excludeOutpoints?: string[];
  preferredFundingUtxos?: Array<{
    txId: string;
    outputIndex: number;
    satoshis: number;
    address?: string;
    height?: number;
  }>;
  recentRawTxs?: Record<string, string>;
  explicitSpaceUtxos?: SwapSpaceUtxo[];

  // list_space / list_ft
  nftUtxo?: {
    txId: string;
    outputIndex: number;
    satoshis: number;
    lockingScriptHex?: string;
  };
  priceSats?: string | number;
  tokenCodeHash?: string;
  tokenId?: string;
  tokenAmount?: string;
  allowedTokenCodeHashes?: string[];
  feeAddress?: string | null;
  feeAmount?: string | number;

  // buy_space / buy_ft / cancel
  listingOutpoint?: string;
  lockingScriptHex?: string;
  itemSats?: number;
  maxTotalSpendSats?: string | number;
  maxTotalFtSpend?: string;

  // refund_ft
  prepTxHex?: string;
  buyEscrowVout?: number;
  depositTxHex?: string;
  depositTokenVout?: number;
  prevTokenTxHex?: string;
  depositTokenInputIndexForProof?: number;
}

async function main(): Promise<void> {
  const mnemonic = process.env.IDBOTS_METABOT_MNEMONIC?.trim();
  const pathStr = (process.env.IDBOTS_METABOT_PATH || DEFAULT_PATH).trim();
  if (!mnemonic) {
    fail('IDBOTS_METABOT_MNEMONIC required');
  }

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  const payload = JSON.parse(
    Buffer.concat(chunks).toString('utf-8'),
  ) as Mrc721ContractSwapWorkerPayload;

  const feeRate = Number.isFinite(Number(payload.feeRate)) && Number(payload.feeRate) > 0
    ? Number(payload.feeRate)
    : 1;
  const excludeOutpoints = normalizeExcludeOutpoints(payload.excludeOutpoints);

  const mvcWallet = await getMvcWalletFromPath(mnemonic, pathStr);
  const walletWif = mvcWallet.getPrivateKey();
  const walletAddress = mvcWallet.getAddress();

  if (payload.action === 'list_space') {
    if (!payload.nftUtxo) fail('nftUtxo is required for list_space');
    excludeOutpoints.add(formatOutpoint(payload.nftUtxo.txId, payload.nftUtxo.outputIndex));
    const spaceUtxos = await resolveSpendableSpaceUtxos({
      address: walletAddress,
      excludeOutpoints,
      preferredFundingUtxos: payload.preferredFundingUtxos,
      explicitSpaceUtxos: payload.explicitSpaceUtxos,
    });
    const res = assembleMrc721SpaceListTx({
      sellerWif: walletWif,
      sellerAddress: walletAddress,
      nftUtxo: payload.nftUtxo,
      sellerFeeUtxos: spaceUtxos,
      priceSats: BigInt(payload.priceSats ?? 0),
      feeAddress: payload.feeAddress ?? null,
      feeAmount: payload.feeAmount !== undefined ? BigInt(payload.feeAmount) : 0n,
      feerateSatsPerByte: feeRate,
    });
    console.log(
      JSON.stringify({
        success: true,
        action: 'list_space',
        txHex: res.txHex,
        txid: res.txid,
        listingOutpoint: res.listingOutpoint,
        contractAddress: res.contractAddress,
        lockingScriptHex: res.lockingScriptHex,
        scriptHash: res.scriptHash,
        codeHash: res.codeHash,
        itemSats: res.itemSats,
        priceSats: res.priceSats,
        feeAmount: res.feeAmount,
        sellerAddress: res.sellerAddress,
        spentOutpoints: res.spentOutpoints,
        changeOutpoint: res.changeOutpoint,
        changeUtxo: res.changeUtxo,
        feeSats: res.feeSats,
      }),
    );
    return;
  }

  if (payload.action === 'list_ft') {
    if (!payload.nftUtxo) fail('nftUtxo is required for list_ft');
    excludeOutpoints.add(formatOutpoint(payload.nftUtxo.txId, payload.nftUtxo.outputIndex));
    const spaceUtxos = await resolveSpendableSpaceUtxos({
      address: walletAddress,
      excludeOutpoints,
      preferredFundingUtxos: payload.preferredFundingUtxos,
      explicitSpaceUtxos: payload.explicitSpaceUtxos,
    });
    const res = assembleMrc721FtListTx({
      sellerWif: walletWif,
      sellerAddress: walletAddress,
      nftUtxo: payload.nftUtxo,
      sellerFeeUtxos: spaceUtxos,
      tokenCodeHashHex: String(payload.tokenCodeHash || ''),
      tokenIdHex: String(payload.tokenId || ''),
      tokenAmount: BigInt(payload.tokenAmount || '0'),
      allowedTokenCodeHashes: payload.allowedTokenCodeHashes,
      feeAddress: payload.feeAddress ?? null,
      feeTokenAmount: payload.feeAmount !== undefined ? BigInt(payload.feeAmount) : 0n,
      feerateSatsPerByte: feeRate,
    });
    console.log(
      JSON.stringify({
        success: true,
        action: 'list_ft',
        txHex: res.txHex,
        txid: res.txid,
        listingOutpoint: res.listingOutpoint,
        contractAddress: res.contractAddress,
        lockingScriptHex: res.lockingScriptHex,
        scriptHash: res.scriptHash,
        codeHash: res.codeHash,
        itemSats: res.itemSats,
        tokenCodeHash: res.tokenCodeHash,
        tokenId: res.tokenId,
        tokenAmount: res.tokenAmount,
        feeAmount: res.feeAmount,
        sellerAddress: res.sellerAddress,
        spentOutpoints: res.spentOutpoints,
        changeOutpoint: res.changeOutpoint,
        changeUtxo: res.changeUtxo,
        feeSats: res.feeSats,
      }),
    );
    return;
  }

  if (payload.action === 'buy_space') {
    if (!payload.listingOutpoint || !payload.lockingScriptHex || !payload.itemSats) {
      fail('listingOutpoint, lockingScriptHex, and itemSats are required for buy_space');
    }
    excludeOutpoints.add(String(payload.listingOutpoint).trim().toLowerCase());
    const spaceUtxos = await resolveSpendableSpaceUtxos({
      address: walletAddress,
      excludeOutpoints,
      preferredFundingUtxos: payload.preferredFundingUtxos,
      explicitSpaceUtxos: payload.explicitSpaceUtxos,
    });
    const res = assembleMrc721SpaceBuyTx({
      buyerWif: walletWif,
      buyerAddress: walletAddress,
      listingOutpoint: payload.listingOutpoint,
      lockingScriptHex: payload.lockingScriptHex,
      itemSats: Number(payload.itemSats),
      buyerFundingUtxos: spaceUtxos,
      maxTotalSpendSats: BigInt(payload.maxTotalSpendSats ?? 0),
      feerateSatsPerByte: feeRate,
      verifyLocally: true,
    });
    console.log(
      JSON.stringify({
        success: true,
        action: 'buy_space',
        txHex: res.txHex,
        txid: res.txid,
        buyerAddress: res.buyerAddress,
        sellerAddress: res.sellerAddress,
        priceSats: res.priceSats,
        feeAmount: res.feeAmount,
        totalSpendSats: res.totalSpendSats,
        sellerOutputIndex: res.sellerOutputIndex,
        spentOutpoints: res.spentOutpoints,
        changeOutpoint: res.changeOutpoint,
        changeUtxo: res.changeUtxo,
        feeSats: res.feeSats,
      }),
    );
    return;
  }

  if (payload.action === 'cancel') {
    if (!payload.listingOutpoint || !payload.lockingScriptHex || !payload.itemSats) {
      fail('listingOutpoint, lockingScriptHex, and itemSats are required for cancel');
    }
    excludeOutpoints.add(String(payload.listingOutpoint).trim().toLowerCase());
    const spaceUtxos = await resolveSpendableSpaceUtxos({
      address: walletAddress,
      excludeOutpoints,
      preferredFundingUtxos: payload.preferredFundingUtxos,
      explicitSpaceUtxos: payload.explicitSpaceUtxos,
    });
    const res = assembleMrc721CancelTx({
      sellerWif: walletWif,
      sellerAddress: walletAddress,
      listingOutpoint: payload.listingOutpoint,
      lockingScriptHex: payload.lockingScriptHex,
      itemSats: Number(payload.itemSats),
      sellerFeeUtxos: spaceUtxos,
      feerateSatsPerByte: feeRate,
      verifyLocally: true,
    });
    console.log(
      JSON.stringify({
        success: true,
        action: 'cancel',
        txHex: res.txHex,
        txid: res.txid,
        kind: res.kind,
        sellerAddress: res.sellerAddress,
        returnedItemOutpoint: res.returnedItemOutpoint,
        returnedItemSats: res.returnedItemSats,
        spentOutpoints: res.spentOutpoints,
        changeOutpoint: res.changeOutpoint,
        changeUtxo: res.changeUtxo,
        feeSats: res.feeSats,
      }),
    );
    return;
  }

  if (payload.action === 'buy_ft') {
    if (!payload.listingOutpoint || !payload.lockingScriptHex || !payload.itemSats) {
      fail('listingOutpoint, lockingScriptHex, and itemSats are required for buy_ft');
    }
    const classes = ensureContractSwapRuntime();
    const decoded = Sdk.instantiateListingFromHex(payload.lockingScriptHex, classes);
    if (decoded.kind !== 'token') {
      fail('Expected Mrc721SellForToken (Proto 105) listing script for buy_ft');
    }
    const codeHashHex = decoded.data.tokenCodeHash.toString('hex');
    const tokenIdHex = decoded.data.tokenID.toString('hex');
    const totalRequiredFt = decoded.data.tokenAmount + decoded.data.feeAmount;
    const maxTotalFtSpend = BigInt(payload.maxTotalFtSpend ?? totalRequiredFt.toString());
    Sdk.assertMaxTotalSpend(
      decoded.data.tokenAmount,
      decoded.data.feeAmount,
      maxTotalFtSpend,
      'FT settle',
    );

    const ftManager = new FtManager({
      network: API_NET.MAIN,
      apiTarget: API_TARGET.APIMVC,
      purse: walletWif,
      feeb: feeRate,
    });
    const ftApi = attachResilientMvcFtApi(ftManager, { logStep });
    for (const [k, v] of Object.entries(payload.recentRawTxs ?? {})) {
      if (/^[0-9a-f]{64}$/i.test(k) && typeof v === 'string' && v.trim()) {
        ftApi.rawTxCache.set(k.toLowerCase(), v.trim().toLowerCase());
      }
    }

    const ftUnspents = await ftApi.getFungibleTokenUnspents(codeHashHex, tokenIdHex, walletAddress);
    const totalFtAvailable = ftUnspents.reduce((sum, u) => sum + BigInt(u.tokenAmount), 0n);
    if (totalFtAvailable < totalRequiredFt || ftUnspents.length === 0) {
      fail(
        `Insufficient FT balance for token ${tokenIdHex}: have ${totalFtAvailable.toString()} base units, need ${totalRequiredFt.toString()}`,
      );
    }

    // Extract FT lockingScript template from the buyer's first FT UTXO
    const firstFtRawHex = await ftApi.getRawTxData(ftUnspents[0].txId);
    const firstFtTx = new mvc.Transaction(firstFtRawHex);
    const buyerFtScriptHex = firstFtTx.outputs[ftUnspents[0].outputIndex].script
      .toBuffer()
      .toString('hex');

    excludeOutpoints.add(String(payload.listingOutpoint).trim().toLowerCase());
    const spaceUtxos = await resolveSpendableSpaceUtxos({
      address: walletAddress,
      excludeOutpoints,
      preferredFundingUtxos: payload.preferredFundingUtxos,
      explicitSpaceUtxos: payload.explicitSpaceUtxos,
    });

    // Step 1: Build PrepTx (escrowSats self-funds 4-input 0-sig SettleTx!)
    const reserveSatsForDeposit = Math.ceil(16000 * feeRate);
    const prepared = assembleMrc721FtPrepPlan({
      buyerWif: walletWif,
      buyerAddress: walletAddress,
      listingOutpoint: payload.listingOutpoint,
      lockingScriptHex: payload.lockingScriptHex,
      itemSats: Number(payload.itemSats),
      buyerFtScriptHex,
      buyerDepositFtAmount: totalRequiredFt,
      maxTotalFtSpend,
      spaceFundingUtxos: spaceUtxos,
      reserveSatsForDeposit,
      feerateSatsPerByte: feeRate,
    });
    ftApi.rawTxCache.set(prepared.prepRes.txid, prepared.prepRes.txHex);

    // Step 2: Build DepositTx (noBroadcast: true) using remaining SPACE UTXOs + PrepTx SPACE change
    const depositSpaceCandidates = [
      ...prepared.remainingSpaceUtxos.map((u) => ({
        txId: u.txId,
        outputIndex: u.outputIndex,
        satoshis: u.satoshis,
        address: walletAddress,
        height: u.height ?? 0,
      })),
      ...(prepared.prepChangeUtxo
        ? [
            {
              txId: prepared.prepChangeUtxo.txId,
              outputIndex: prepared.prepChangeUtxo.outputIndex,
              satoshis: prepared.prepChangeUtxo.satoshis,
              address: walletAddress,
              height: -1,
            },
          ]
        : []),
    ];
    let signedDepositCandidates = attachMvcFundingSignatureContext(depositSpaceCandidates, {
      senderWif: walletWif,
      senderAddress: walletAddress,
    });
    signedDepositCandidates = selectMvcFundingUtxos(signedDepositCandidates);
    if (signedDepositCandidates.length === 0) {
      fail('No spendable SPACE UTXOs available to fund FT DepositTx after PrepTx');
    }

    let depositTransferResult: Awaited<ReturnType<typeof ftManager.transfer>> | null = null;
    let lastDepositError: unknown = null;
    for (let prefixSize = 1; prefixSize <= signedDepositCandidates.length; prefixSize += 1) {
      const slice = signedDepositCandidates.slice(0, prefixSize);
      try {
        depositTransferResult = await ftManager.transfer({
          codehash: codeHashHex,
          genesis: tokenIdHex,
          receivers: [
            {
              address: prepared.depositAddressBase58,
              amount: totalRequiredFt.toString(),
            },
          ],
          senderWif: walletWif,
          utxos: slice,
          noBroadcast: true,
        });
        break;
      } catch (err) {
        lastDepositError = err;
        if (prefixSize < signedDepositCandidates.length && isInsufficientMvcFundingError(err)) {
          continue;
        }
        throw err;
      }
    }
    if (!depositTransferResult) {
      throw lastDepositError instanceof Error
        ? lastDepositError
        : new Error(getMessage(lastDepositError || 'Failed to build FT DepositTx'));
    }

    const depositTx = depositTransferResult.tx;
    const depositTokenVout = findDepositedFtOutputIndex({
      depositTx: depositTx as any,
      depositTokenAddress: prepared.buyEscrow.depositTokenAddress,
      tokenCodeHash: decoded.data.tokenCodeHash,
      tokenID: decoded.data.tokenID,
      expectedAmount: totalRequiredFt,
    });

    // Resolve direct parent FT tx (prevTokenTxHex) spent by DepositTx for Token.unlock lineage proof
    let prevTokenTxHex: string | null = null;
    let depositTokenInputIndexForProof: number | undefined;
    for (let i = 0; i < depositTx.inputs.length; i++) {
      const inp: any = depositTx.inputs[i];
      const prevTxId = Buffer.isBuffer(inp.prevTxId)
        ? inp.prevTxId.toString('hex').toLowerCase()
        : String(inp.prevTxId || '').toLowerCase();
      const prevVout = Number(inp.outputIndex);
      if (!/^[0-9a-f]{64}$/.test(prevTxId)) continue;
      try {
        const candHex = await ftApi.getRawTxData(prevTxId);
        const candTx = new mvc.Transaction(candHex);
        if (prevVout < 0 || prevVout >= candTx.outputs.length) continue;
        const outBuf = candTx.outputs[prevVout].script.toBuffer();
        if (outBuf.length <= TokenProto.DATA_LEN) continue;
        const ch = TokenProto.getScriptCodeHash(outBuf);
        const tid = TokenProto.getTokenID(outBuf);
        if (ch.equals(decoded.data.tokenCodeHash) && tid.equals(decoded.data.tokenID)) {
          prevTokenTxHex = candHex;
          depositTokenInputIndexForProof = i;
          break;
        }
      } catch {
        continue;
      }
    }
    if (!prevTokenTxHex) {
      fail(`Could not resolve direct parent FT tx for DepositTx ${depositTx.id}`);
    }

    // Step 3: Build & locally verify 4-input 0-sig SettleTx across all 4 contracts!
    const settled = assembleMrc721FtSettleTx({
      prepared,
      depositTxHex: depositTransferResult.txHex,
      depositTokenVout,
      prevTokenTxHex,
      depositTokenInputIndexForProof,
      verifyLocally: true,
    });

    const routeCheckSpent = extractTxSpentOutpoints(depositTransferResult.routeCheckTx as any);
    const depositSpent = extractTxSpentOutpoints(depositTx as any);
    const allSpentSet = new Set<string>([
      ...prepared.prepSpentOutpoints,
      ...routeCheckSpent,
      ...depositSpent,
      ...settled.spentOutpoints,
    ]);
    const pendingChangeUtxos = collectUnspentWalletChangeUtxos({
      txs: [
        { tx: prepared.prepRes.tx },
        { tx: depositTx },
        { tx: settled.tx, skipOutputs: new Set([0]) }, // [0] is the delivered MRC-721 pin!
      ],
      walletAddress,
      allSpentOutpoints: allSpentSet,
    });

    const sellerAddress = mvc.Address.fromPublicKeyHash(
      decoded.data.sellerAddr,
      'livenet' as any,
    ).toString();

    console.log(
      JSON.stringify({
        success: true,
        action: 'buy_ft',
        txHex: settled.txHex,
        txid: settled.txid,
        prepTxHex: prepared.prepRes.txHex,
        prepTxId: prepared.prepRes.txid,
        buyEscrowVout: prepared.prepRes.buyEscrowVout,
        depositRouteCheckTxHex: depositTransferResult.routeCheckTxHex,
        depositRouteCheckTxId: depositTransferResult.routeCheckTx.id,
        depositTxHex: depositTransferResult.txHex,
        depositTxId: depositTransferResult.txid,
        depositTokenVout,
        depositTokenInputIndexForProof,
        prevTokenTxHex,
        settleTxHex: settled.txHex,
        settleTxId: settled.txid,
        buyerAddress: walletAddress,
        sellerAddress,
        tokenCodeHash: codeHashHex,
        tokenId: tokenIdHex,
        tokenAmount: decoded.data.tokenAmount.toString(),
        feeAmount: decoded.data.feeAmount.toString(),
        totalTokenAmount: totalRequiredFt.toString(),
        escrowSats: prepared.escrowSats,
        spentOutpoints: Array.from(allSpentSet),
        pendingChangeUtxos,
      }),
    );
    return;
  }

  if (payload.action === 'refund_ft') {
    if (!payload.prepTxHex || !payload.depositTxHex || !payload.prevTokenTxHex) {
      fail('prepTxHex, depositTxHex, and prevTokenTxHex are required for refund_ft');
    }
    const spaceUtxos = await resolveSpendableSpaceUtxos({
      address: walletAddress,
      excludeOutpoints,
      preferredFundingUtxos: payload.preferredFundingUtxos,
      explicitSpaceUtxos: payload.explicitSpaceUtxos,
    });
    const refunded = assembleMrc721FtRefundTxs({
      buyerWif: walletWif,
      buyerAddress: walletAddress,
      prepTxHex: payload.prepTxHex,
      buyEscrowVout: payload.buyEscrowVout ?? 0,
      depositTxHex: payload.depositTxHex,
      depositTokenVout: payload.depositTokenVout,
      prevTokenTxHex: payload.prevTokenTxHex,
      depositTokenInputIndexForProof: payload.depositTokenInputIndexForProof,
      spaceFundingUtxos: spaceUtxos,
      feerateSatsPerByte: feeRate,
      verifyLocally: true,
    });
    console.log(
      JSON.stringify({
        success: true,
        action: 'refund_ft',
        txHex: refunded.refundTxHex,
        txid: refunded.refundTxId,
        refundCheckTxHex: refunded.refundCheckTxHex,
        refundCheckTxId: refunded.refundCheckTxId,
        refundTxHex: refunded.refundTxHex,
        refundTxId: refunded.refundTxId,
        depositTokenVout: refunded.depositTokenVout,
        refundedTokenAmount: refunded.refundedTokenAmount,
        tokenCodeHash: refunded.tokenCodeHash,
        tokenId: refunded.tokenId,
        refundedSpaceChangeSats: refunded.refundedSpaceChangeSats,
        spentOutpoints: refunded.spentOutpoints,
        changeOutpoint: refunded.changeOutpoint,
        changeUtxo: refunded.changeUtxo,
      }),
    );
    return;
  }

  fail(`Unsupported MRC-721 contract swap worker action: ${String((payload as any).action)}`);
}

if (require.main === module) {
  main().catch((err: unknown) => {
    const errorPayload = JSON.stringify({ success: false, error: getMessage(err) });
    console.log(errorPayload);
    console.error(errorPayload);
    process.exit(1);
  });
}
