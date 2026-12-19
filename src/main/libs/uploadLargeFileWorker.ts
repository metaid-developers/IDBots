import fs from 'fs';
import { TxComposer, mvc } from 'meta-contract';
import { getMvcWalletFromPath } from '../services/metabotWalletService';
import { getUtxoOutpointKey } from './mvcSpend';
import { assertChainWriteAllowed } from './runtimeDataPaths';
import { uploadFileToMetaFsMultipart } from '../services/metaFsMultipartUpload';
import {
  assertMetaFsStorageKeyFresh,
  createMetaFsRequestSigner,
  postMetaFsJsonRequest,
  readMetaFsJsonEnvelope,
} from '../services/metaFsRequestSigning';
import {
  CHUNKED_UPLOAD_CHUNK_SIZE_BYTES,
  estimateChunkedUploadFundingSats,
  isRetryableChunkedUploadError,
  normalizeChunkedUploadUtxos,
  pickChunkedUploadFundingUtxos,
  type ChunkedUploadFundingUtxo,
} from './uploadLargeFileFunding';

const {
  buildChunkedMetaFilePath,
  formatMiB,
  normalizeUploaderBaseUrl,
} = require('../services/metaFileUploadShared');

const DEFAULT_PATH = "m/44'/10001'/0'/0/0";
const RETRYABLE_CHUNKED_UPLOAD_ATTEMPTS = 3;
const RETRYABLE_CHUNKED_UPLOAD_DELAY_MS = 750;
const METALET_HOST = 'https://www.metalet.space';
const NET = 'livenet';
// Match the existing MetaFS frontend flow in this repo: SIGHASH_NONE | SIGHASH_FORKID.
const PRE_TX_SIGTYPE =
  mvc.crypto.Signature.SIGHASH_NONE | mvc.crypto.Signature.SIGHASH_FORKID;

interface WorkerPayload {
  filePath: string;
  fileName: string;
  size: number;
  contentType: string;
  metaId: string;
  address: string;
  feeRate: number;
  maxSizeBytes: number;
  uploaderBaseUrl?: string;
  storageKey?: string;
  /** Epoch ms of the completed multipart session that produced storageKey. */
  storageKeyCompletedAt?: number;
}

interface UploaderConfigData {
  maxFileSize?: number;
  chains?: Record<string, { maxFileSize?: number; chunkSize?: number; feeRate?: number }>;
}

interface ChunkedEstimateData {
  chunkPreTxFee?: number;
  indexPreTxFee?: number;
}

interface ChunkedUploadData {
  indexTxId?: string;
  txId?: string;
  status?: string;
  message?: string;
}

function getErrorMessage(err: unknown): string {
  if (err != null && typeof err === 'object' && 'message' in err && typeof (err as Error).message === 'string') {
    return (err as Error).message;
  }
  return String(err);
}

function logStep(message: string, details?: Record<string, unknown>): void {
  try {
    const suffix = details ? ` ${JSON.stringify(details)}` : '';
    process.stderr.write(`[uploadLargeFileWorker] ${message}${suffix}\n`);
  } catch {
    // ignore logging failures
  }
}

async function fetchUploaderLimits(uploaderBaseUrl: string): Promise<{ maxFileSize: number; feeRate: number; chunkSize: number }> {
  const config = await readMetaFsJsonEnvelope<UploaderConfigData>(fetch, `${uploaderBaseUrl}/api/v1/config`);
  const mvcConfig = config?.chains?.mvc ?? {};
  const chunkSize = Number(mvcConfig.chunkSize ?? 0);
  return {
    maxFileSize: Number(mvcConfig.maxFileSize ?? config?.maxFileSize ?? 0),
    feeRate: Number(mvcConfig.feeRate ?? 0),
    chunkSize: Number.isFinite(chunkSize) && chunkSize > 0 ? Math.floor(chunkSize) : CHUNKED_UPLOAD_CHUNK_SIZE_BYTES,
  };
}

function buildSignedPreTx(params: {
  txId: string;
  outputIndex: number;
  satoshis: number;
  address: string;
  privateKey: InstanceType<typeof mvc.PrivateKey>;
}): string {
  const txComposer = new TxComposer();
  txComposer.appendP2PKHInput({
    address: new mvc.Address(params.address, 'livenet'),
    txId: params.txId,
    outputIndex: params.outputIndex,
    satoshis: params.satoshis,
  });
  txComposer.unlockP2PKHInput(params.privateKey, 0, PRE_TX_SIGTYPE);
  return txComposer.getRawHex();
}

async function fetchMvcFundingUtxos(address: string): Promise<ChunkedUploadFundingUtxo[]> {
  const all: Array<{ txid: string; outIndex: number; value: number; height: number }> = [];
  let flag: string | undefined;
  while (true) {
    const params = new URLSearchParams({ address, net: NET, ...(flag ? { flag } : {}) });
    const res = await fetch(`${METALET_HOST}/wallet-api/v4/mvc/address/utxo-list?${params}`);
    const json = (await res.json()) as { data?: { list?: Array<{ txid: string; outIndex: number; value: number; height: number; flag?: string }> } };
    const list = json?.data?.list ?? [];
    if (!list.length) break;
    all.push(...list.filter((u) => u.value >= 600));
    flag = list[list.length - 1]?.flag;
    if (!flag) break;
  }
  return normalizeChunkedUploadUtxos(all, address);
}

export function buildChunkedUploadMergeTxLocally(params: {
  senderWif: string;
  address: string;
  feeRate: number;
  chunkPreTxOutputAmount: number;
  indexPreTxOutputAmount: number;
  utxos: ChunkedUploadFundingUtxo[];
  excludedOutpoints?: ReadonlySet<string>;
}): {
  txHex: string;
  txId: string;
  spentOutpoints: string[];
  changeOutpoint: string | null;
  privateKey: InstanceType<typeof mvc.PrivateKey>;
} {
  const privateKey = mvc.PrivateKey.fromWIF(params.senderWif);
  const addressObj = new mvc.Address(params.address, 'livenet');
  const pickedUtxos = pickChunkedUploadFundingUtxos(
    params.utxos,
    params.chunkPreTxOutputAmount + params.indexPreTxOutputAmount,
    params.feeRate,
    params.excludedOutpoints ?? new Set(),
  );

  const txComposer = new TxComposer();
  txComposer.appendP2PKHOutput({
    address: addressObj,
    satoshis: params.chunkPreTxOutputAmount,
  });
  txComposer.appendP2PKHOutput({
    address: addressObj,
    satoshis: params.indexPreTxOutputAmount,
  });
  for (const utxo of pickedUtxos) {
    txComposer.appendP2PKHInput({
      address: addressObj,
      txId: utxo.txId,
      outputIndex: utxo.outputIndex,
      satoshis: utxo.satoshis,
    });
  }
  txComposer.appendChangeOutput(addressObj, params.feeRate);

  const tx = txComposer.tx;
  for (let inputIndex = 0; inputIndex < tx.inputs.length; inputIndex += 1) {
    txComposer.unlockP2PKHInput(privateKey, inputIndex);
  }

  const txHex = txComposer.getRawHex();
  const txId = tx.id;
  const changeIndex = tx.outputs.length > 2 ? tx.outputs.length - 1 : -1;

  return {
    txHex,
    txId,
    spentOutpoints: pickedUtxos.map((utxo) => getUtxoOutpointKey(utxo)),
    changeOutpoint: changeIndex >= 0 ? `${txId}:${changeIndex}` : null,
    privateKey,
  };
}

async function main(): Promise<void> {
  const mnemonic = process.env.IDBOTS_METABOT_MNEMONIC?.trim();
  const pathStr = (process.env.IDBOTS_METABOT_PATH || DEFAULT_PATH).trim();
  if (!mnemonic) {
    console.log(JSON.stringify({ success: false, error: 'IDBOTS_METABOT_MNEMONIC required' }));
    process.exit(1);
  }

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as WorkerPayload;

  const filePath = String(payload.filePath || '').trim();
  const fileName = String(payload.fileName || '').trim();
  const metaId = String(payload.metaId || '').trim();
  const address = String(payload.address || '').trim();
  const contentType = String(payload.contentType || '').trim() || 'application/octet-stream';
  const size = Number(payload.size);
  const feeRateInput = Number(payload.feeRate);
  const maxSizeBytes = Number(payload.maxSizeBytes);
  const uploaderBaseUrl = normalizeUploaderBaseUrl(payload.uploaderBaseUrl);
  const preUploadedStorageKey = String(payload.storageKey || '').trim();
  const preUploadedStorageKeyCompletedAt = Number(payload.storageKeyCompletedAt);

  if ((!filePath && !preUploadedStorageKey) || !fileName || !metaId || !address || !Number.isFinite(size) || size <= 0) {
    console.log(JSON.stringify({ success: false, error: 'Invalid worker payload for large file upload' }));
    process.exit(1);
  }

  let fileBuffer: Buffer | null = null;
  if (!preUploadedStorageKey) {
    fileBuffer = await fs.promises.readFile(filePath);
    if (fileBuffer.length !== size) {
      throw new Error(`File changed while preparing upload: expected ${size} bytes, got ${fileBuffer.length}`);
    }
  }

  logStep('Fetching uploader config');
  const uploaderLimits = await fetchUploaderLimits(uploaderBaseUrl);
  const effectiveMaxSize = uploaderLimits.maxFileSize > 0
    ? Math.min(maxSizeBytes, uploaderLimits.maxFileSize)
    : maxSizeBytes;
  if (effectiveMaxSize > 0 && size > effectiveMaxSize) {
    throw new Error(
      `File size exceeds the effective chunked-upload limit of ${formatMiB(effectiveMaxSize)}`,
    );
  }

  const feeRate = Number.isFinite(feeRateInput) && feeRateInput > 0
    ? Math.floor(feeRateInput)
    : Number.isFinite(uploaderLimits.feeRate) && uploaderLimits.feeRate > 0
      ? Math.floor(uploaderLimits.feeRate)
      : 1;
  const uploadPath = buildChunkedMetaFilePath(fileName);

  // Funding preflight: a chunked upload is paid from the bot wallet, and the
  // multipart storage upload below is the expensive step. Verify the wallet
  // can fund the estimated on-chain cost BEFORE streaming the file, so an
  // underfunded wallet fails fast instead of after a wasted upload.
  const preflightUtxos = await fetchMvcFundingUtxos(address);
  const estimatedFundingSats = estimateChunkedUploadFundingSats(size, feeRate, uploaderLimits.chunkSize);
  pickChunkedUploadFundingUtxos(preflightUtxos, estimatedFundingSats, feeRate);
  logStep('Funding preflight passed', {
    estimatedFundingSats,
    spendableUtxos: preflightUtxos.length,
  });

  // Isolated-data-dir chain-write gate: the multipart upload streams up to
  // 50 MiB to MetaFS storage immediately before /files/chunked-upload hands
  // ABS signed txs with isBroadcast: true. Fail closed before any upload begins
  // while leaving limits/funding preflight above intact.
  assertChainWriteAllowed();

  // Every MetaFS write request needs its own fresh signature, so derive the
  // bot signing key once here (getMvcWalletFromPath honors the 236 coin segment).
  const metaFsSigner = await createMetaFsRequestSigner({
    mnemonic,
    walletPath: pathStr,
    address,
  });
  let storageKeyCompletedAt = Number.isFinite(preUploadedStorageKeyCompletedAt)
    ? preUploadedStorageKeyCompletedAt
    : undefined;

  let storageKey = preUploadedStorageKey;
  if (storageKey) {
    assertMetaFsStorageKeyFresh(storageKeyCompletedAt);
  } else {
    logStep('Uploading file to MetaFS multipart storage');
    const multipart = await uploadFileToMetaFsMultipart({
      data: fileBuffer as Buffer,
      fileName,
      size,
      metaId,
      address,
      maxSizeBytes,
      uploaderBaseUrl,
      limits: uploaderLimits,
      signer: metaFsSigner,
    });
    storageKey = multipart.storageKey;
    storageKeyCompletedAt = multipart.completedAt;
    assertMetaFsStorageKeyFresh(storageKeyCompletedAt);
    logStep('MetaFS multipart complete', { storageKey });
  }

  logStep('Estimating chunked upload fee');
  const estimate = await postMetaFsJsonRequest<ChunkedEstimateData>({
    signer: metaFsSigner,
    fetchImpl: fetch,
    url: `${uploaderBaseUrl}/api/v1/files/estimate-chunked-upload`,
    payload: {
      fileName,
      path: uploadPath,
      contentType,
      feeRate,
      storageKey,
    },
  });
  const chunkPreTxFee = Number(estimate?.chunkPreTxFee ?? 0);
  const indexPreTxFee = Number(estimate?.indexPreTxFee ?? 0);
  if (!Number.isFinite(chunkPreTxFee) || chunkPreTxFee <= 0 || !Number.isFinite(indexPreTxFee) || indexPreTxFee <= 0) {
    throw new Error('Uploader did not return valid chunkPreTxFee/indexPreTxFee');
  }

  const chunkPreTxOutputAmount = chunkPreTxFee + Math.ceil((200 + 150) * feeRate);
  const indexPreTxOutputAmount = indexPreTxFee + Math.ceil((200 + 150) * feeRate);

  const mvcWallet = await getMvcWalletFromPath(mnemonic, pathStr);
  const senderWif = mvcWallet.getPrivateKey();
  const excludedOutpoints = new Set<string>();
  let indexTxId = '';
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= RETRYABLE_CHUNKED_UPLOAD_ATTEMPTS; attempt++) {
    let pickedUtxos: ChunkedUploadFundingUtxo[] = [];
    try {
      const utxos = await fetchMvcFundingUtxos(address);
      logStep('Fetched chunked upload funding candidates', {
        attempt,
        candidateOutpoints: utxos.map((utxo) => getUtxoOutpointKey(utxo)),
        excludedOutpoints: Array.from(excludedOutpoints),
      });
      const merge = buildChunkedUploadMergeTxLocally({
        senderWif,
        address,
        feeRate,
        chunkPreTxOutputAmount,
        indexPreTxOutputAmount,
        utxos,
        excludedOutpoints,
      });
      pickedUtxos = merge.spentOutpoints.map((outpoint) => {
        const matched = utxos.find((utxo) => getUtxoOutpointKey(utxo) === outpoint);
        if (!matched) {
          throw new Error(`Failed to resolve picked chunked-upload funding utxo: ${outpoint}`);
        }
        return matched;
      });
      logStep(`Building merge transaction with outpoints: ${pickedUtxos.map((utxo) => getUtxoOutpointKey(utxo)).join(', ')}`);
      logStep('Built chunked upload merge transaction locally', {
        attempt,
        txid: merge.txId,
        changeOutpoint: merge.changeOutpoint,
      });

      const mergeTx = new mvc.Transaction(merge.txHex);
      if (mergeTx.outputs.length < 2) {
        throw new Error('Merge transaction did not produce the expected funding outputs');
      }

      const chunkPreTxHex = buildSignedPreTx({
        txId: merge.txId,
        outputIndex: 0,
        satoshis: Number(mergeTx.outputs[0].satoshis),
        address,
        privateKey: merge.privateKey,
      });
      const indexPreTxHex = buildSignedPreTx({
        txId: merge.txId,
        outputIndex: 1,
        satoshis: Number(mergeTx.outputs[1].satoshis),
        address,
        privateKey: merge.privateKey,
      });

      assertMetaFsStorageKeyFresh(storageKeyCompletedAt);
      logStep('Submitting chunked upload to MetaFS');
      const uploadResult = await postMetaFsJsonRequest<ChunkedUploadData>({
        signer: metaFsSigner,
        fetchImpl: fetch,
        url: `${uploaderBaseUrl}/api/v1/files/chunked-upload`,
        payload: {
          metaId,
          address,
          fileName,
          path: uploadPath,
          operation: 'create',
          contentType,
          chunkPreTxHex,
          indexPreTxHex,
          mergeTxHex: merge.txHex,
          feeRate,
          isBroadcast: true,
          storageKey,
        },
      });

      if (uploadResult?.status && uploadResult.status !== 'success') {
        throw new Error(uploadResult.message || `Chunked upload returned status ${uploadResult.status}`);
      }

      indexTxId = String(uploadResult?.indexTxId || uploadResult?.txId || '').trim();
      if (!indexTxId) {
        throw new Error('Chunked upload succeeded but indexTxId is missing');
      }
      logStep('Chunked upload completed', { attempt, indexTxId });
      break;
    } catch (error) {
      lastError = error;
      const message = getErrorMessage(error);
      if (attempt < RETRYABLE_CHUNKED_UPLOAD_ATTEMPTS && isRetryableChunkedUploadError(message)) {
        for (const utxo of pickedUtxos) {
          excludedOutpoints.add(getUtxoOutpointKey(utxo));
        }
        logStep(`Retrying chunked upload after stale-input failure: ${message}`);
        await new Promise((resolve) => setTimeout(resolve, RETRYABLE_CHUNKED_UPLOAD_DELAY_MS));
        continue;
      }
      throw error;
    }
  }

  if (!indexTxId) {
    throw lastError instanceof Error ? lastError : new Error(getErrorMessage(lastError ?? 'Chunked upload failed'));
  }

  console.log(
    JSON.stringify({
      success: true,
      pinId: `${indexTxId}i0`,
      fileName,
      size,
      contentType,
      uploadMode: 'chunked',
      txId: indexTxId,
    }),
  );
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(JSON.stringify({ success: false, error: getErrorMessage(err) }));
    process.exit(1);
  });
}
