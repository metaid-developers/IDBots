import fs from 'fs';
import {
  createMetaFsRequestSigner,
  postMetaFsJsonRequest,
  readMetaFsJsonEnvelope,
  type MetaFsRequestSigner,
} from './metaFsRequestSigning';

const DEFAULT_METAFS_UPLOADER_BASE = 'https://file.metaid.io/metafile-uploader';
export const DEFAULT_MULTIPART_PART_SIZE = 1024 * 1024;
/** MetaFS multipart limits (uploader security hardening 2026-12-19). */
export const MAX_MULTIPART_PARTS = 1000;
export const MAX_MULTIPART_PART_SIZE = 10 * 1024 * 1024;

interface MultipartInitiateData {
  uploadId: string;
  key: string;
}

interface MultipartUploadPartData {
  etag: string;
  partNumber: number;
}

interface MultipartCompleteData {
  key: string;
}

export interface MetaFsUploaderConfig {
  maxFileSize: number;
  feeRate: number;
  chunkSize: number;
}

export interface UploadMetaFsMultipartInput {
  filePath?: string;
  data?: Buffer;
  fileName: string;
  size: number;
  metaId: string;
  address: string;
  maxSizeBytes?: number;
  uploaderBaseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Bot wallet mnemonic used to sign every MetaFS uploader write request. */
  mnemonic?: string;
  /** Bot wallet BIP44 derivation path (default m/44'/10001'/0'/0/0). */
  walletPath?: string;
  /** Prebuilt signer; when omitted it is derived from mnemonic + walletPath. */
  signer?: MetaFsRequestSigner;
  /** Optional pre-fetched uploader limits (avoids a second GET /api/v1/config). */
  limits?: MetaFsUploaderConfig;
}

export interface UploadMetaFsMultipartResult {
  storageKey: string;
  uploaderBaseUrl: string;
  limits: MetaFsUploaderConfig;
  /** Epoch ms when multipart complete succeeded; storageKey must be used within 1 hour. */
  completedAt: number;
}

function normalizeUploaderBase(url?: string): string {
  const normalized = String(url || '').trim();
  return (normalized || DEFAULT_METAFS_UPLOADER_BASE).replace(/\/+$/, '');
}

export async function fetchMetaFsUploaderLimits(
  uploaderBaseUrl?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<MetaFsUploaderConfig> {
  const baseUrl = normalizeUploaderBase(uploaderBaseUrl);
  const config = await readMetaFsJsonEnvelope<{
    maxFileSize?: number;
    chains?: Record<string, { maxFileSize?: number; chunkSize?: number; feeRate?: number }>;
  }>(fetchImpl, `${baseUrl}/api/v1/config`);
  const mvcConfig = config?.chains?.mvc ?? {};
  const chunkSize = Number(mvcConfig.chunkSize ?? 0);
  return {
    maxFileSize: Number(mvcConfig.maxFileSize ?? config?.maxFileSize ?? 0),
    feeRate: Number(mvcConfig.feeRate ?? 0),
    chunkSize: Number.isFinite(chunkSize) && chunkSize > 0 ? Math.floor(chunkSize) : DEFAULT_MULTIPART_PART_SIZE,
  };
}

export async function uploadFileToMetaFsMultipart(
  input: UploadMetaFsMultipartInput,
): Promise<UploadMetaFsMultipartResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const baseUrl = normalizeUploaderBase(input.uploaderBaseUrl);
  const address = String(input.address || '').trim();
  const metaId = String(input.metaId || '').trim();
  const signer = input.signer ?? (input.mnemonic
    ? await createMetaFsRequestSigner({
      mnemonic: input.mnemonic,
      walletPath: input.walletPath,
      address,
    })
    : null);
  if (!signer) {
    throw new Error('MetaFS multipart upload requires wallet signing credentials');
  }
  if (signer.address !== address) {
    throw new Error(
      `MetaFS signer address mismatch: signer is ${signer.address} but upload addresses ${address}`,
    );
  }

  const limits = input.limits ?? await fetchMetaFsUploaderLimits(baseUrl, fetchImpl);
  const maxSizeBytes = Number(input.maxSizeBytes ?? 0);
  const effectiveMaxSize = limits.maxFileSize > 0 && maxSizeBytes > 0
    ? Math.min(maxSizeBytes, limits.maxFileSize)
    : maxSizeBytes > 0
      ? maxSizeBytes
      : limits.maxFileSize;
  if (effectiveMaxSize > 0 && input.size > effectiveMaxSize) {
    const mib = effectiveMaxSize / (1024 * 1024);
    const label = Number.isInteger(mib) ? `${mib} MiB` : `${mib.toFixed(2)} MiB`;
    throw new Error(`File size exceeds the effective chunked-upload limit of ${label}`);
  }

  const partSize = Math.min(DEFAULT_MULTIPART_PART_SIZE, MAX_MULTIPART_PART_SIZE);
  const totalParts = Math.ceil(input.size / partSize);
  if (totalParts > MAX_MULTIPART_PARTS) {
    throw new Error(
      `Multipart upload requires ${totalParts} parts; MetaFS allows at most ${MAX_MULTIPART_PARTS}`,
    );
  }

  const postSignedJson = <T>(pathname: string, payload: unknown): Promise<T> =>
    postMetaFsJsonRequest<T>({
      signer,
      fetchImpl,
      url: `${baseUrl}${pathname}`,
      payload,
    });

  const initiate = await postSignedJson<MultipartInitiateData>(
    '/api/v1/files/multipart/initiate',
    {
      fileName: input.fileName,
      fileSize: input.size,
      metaId,
      address,
    },
  );
  if (!initiate?.uploadId || !initiate?.key) {
    throw new Error('multipart initiate did not return uploadId/key');
  }

  const parts: Array<{ partNumber: number; etag: string; size: number }> = [];

  if (Buffer.isBuffer(input.data)) {
    for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
      const start = (partNumber - 1) * partSize;
      const end = Math.min(start + partSize, input.size);
      const partBuffer = input.data.subarray(start, end);
      // postMetaFsJsonRequest signs each part separately with a fresh timestamp + nonce.
      const part = await postSignedJson<MultipartUploadPartData>(
        '/api/v1/files/multipart/upload-part',
        {
          uploadId: initiate.uploadId,
          key: initiate.key,
          partNumber,
          content: partBuffer.toString('base64'),
        },
      );
      if (!part?.etag) {
        throw new Error(`multipart upload-part ${partNumber} did not return etag`);
      }
      parts.push({ partNumber, etag: part.etag, size: end - start });
    }
  } else {
    const filePath = String(input.filePath || '').trim();
    if (!filePath) {
      throw new Error('Either filePath or data is required for multipart upload');
    }
    const handle = await fs.promises.open(filePath, 'r');
    try {
      const stat = await handle.stat();
      if (stat.size !== input.size) {
        throw new Error(`File changed while preparing upload: expected ${input.size} bytes, got ${stat.size}`);
      }
      for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
        const start = (partNumber - 1) * partSize;
        const length = Math.min(partSize, input.size - start);
        const partBuffer = Buffer.allocUnsafe(length);
        let offset = 0;
        while (offset < length) {
          const { bytesRead } = await handle.read(partBuffer, offset, length - offset, start + offset);
          if (bytesRead <= 0) {
            throw new Error(`Unexpected EOF reading multipart chunk ${partNumber}`);
          }
          offset += bytesRead;
        }
        const part = await postSignedJson<MultipartUploadPartData>(
          '/api/v1/files/multipart/upload-part',
          {
            uploadId: initiate.uploadId,
            key: initiate.key,
            partNumber,
            content: partBuffer.toString('base64'),
          },
        );
        if (!part?.etag) {
          throw new Error(`multipart upload-part ${partNumber} did not return etag`);
        }
        parts.push({ partNumber, etag: part.etag, size: length });
      }
    } finally {
      await handle.close();
    }
  }

  const complete = await postSignedJson<MultipartCompleteData>(
    '/api/v1/files/multipart/complete',
    {
      uploadId: initiate.uploadId,
      key: initiate.key,
      parts,
    },
  );

  return {
    storageKey: String(complete?.key || initiate.key).trim(),
    uploaderBaseUrl: baseUrl,
    limits,
    completedAt: Date.now(),
  };
}
