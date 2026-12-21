import path from 'path';
import { z } from 'zod';
import { chainWriteFailureDetail, feeAssistReceiptLines } from './chainFeeAssistReceipt';
import { normalizeGatewayErrorForUser } from './metaletGateway';

/** Upload result produced by uploadMetaFile (see services/metaFileUploadShared.js buildUploadSuccessPayload). */
export type MetaFileUploadResult = Record<string, unknown>;

/**
 * Control surface the host (main.ts) provides for the upload_file tool. Backed
 * by uploadMetaFile() in services/metaFileUploadService.ts — the same function
 * the RPC endpoint and several IPC handlers call. The service already decides
 * direct vs chunked mode (5 MiB threshold), resolves network/contentType, and
 * routes MVC direct uploads by the global traffic.mode setting: account-quota
 * mode runs the sponsor-first upload (self-paid fallback when the sponsor
 * cannot deliver); MetaBot self-pay mode goes straight to the bot-wallet
 * createPin path. No routing logic lives here.
 */
export type MetaFileUploadControl = {
  upload(params: {
    metabotId: number;
    filePath?: string;
    contentType?: string;
    network?: string;
    verify?: boolean;
    /** Ledger tag forwarded to the createPin options of the /file pin. */
    origin?: string;
  }): Promise<MetaFileUploadResult>;
};

/** Minimal shape of the claude-agent-sdk tool() helper we depend on. */
type SdkToolFactory = (
  name: string,
  description: string,
  schema: Record<string, unknown>,
  handler: (args: any) => Promise<unknown>
) => unknown;

function textResult(text: string, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

function formatBytes(bytes: unknown): string {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return String(bytes ?? '');
  const MIB = 1024 * 1024;
  if (n >= MIB) return `${(n / MIB).toFixed(2)} MiB (${n} bytes)`;
  const KIB = 1024;
  if (n >= KIB) return `${(n / KIB).toFixed(1)} KiB (${n} bytes)`;
  return `${n} bytes`;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Human-readable success sheet mirroring the retired metabot-upload-file skill's
 * "Success Result" section. Exposed for tests.
 */
export function formatUploadResult(result: MetaFileUploadResult): string {
  const lines: string[] = ['File uploaded to MetaWeb.'];

  const metafileUri = asString(result.metafileUri);
  const pinId = asString(result.pinId);
  if (metafileUri) lines.push(`- metafile URI: ${metafileUri}`);
  if (pinId) lines.push(`- pinId: ${pinId}`);

  const metawebUrl = asString(result.metawebUrl);
  if (metawebUrl) lines.push(`- share link (for other people): ${metawebUrl}`);
  const previewUrl = asString(result.previewUrl);
  if (previewUrl) lines.push(`- preview URL: ${previewUrl}`);
  const downloadUrl = asString(result.downloadUrl);
  if (downloadUrl) lines.push(`- download URL: ${downloadUrl}`);

  const fileName = asString(result.fileName);
  if (fileName) lines.push(`- file: ${fileName}`);
  const sizeStr = formatBytes(result.size ?? result.bytes);
  if (sizeStr) lines.push(`- size: ${sizeStr}`);
  const contentType = asString(result.contentType);
  if (contentType) lines.push(`- content type: ${contentType}`);

  // Convention nudge at the exact moment the mistake happens: a readable text
  // document uploaded to /file should have been a simplenote note cited as
  // pin:// — metafile:// is reserved for binary payloads.
  const fileNameForNudge = asString(result.fileName);
  const ext = path.extname(fileNameForNudge).toLowerCase();
  if (
    contentType.startsWith('text/')
    || ['.md', '.markdown', '.txt'].includes(ext)
  ) {
    lines.push(
      '- note: this looks like a readable text document — if it is meant to be READ (note, report, Markdown deliverable), prefer post_simplenote next time and cite the note as pin://<pinId>; metafile:// is intended for binary files (images, video, audio, PDF, archives).',
    );
  }

  const uploadMode = asString(result.uploadMode);
  if (uploadMode) lines.push(`- upload mode: ${uploadMode}`);
  const network = asString(result.network);
  if (network) lines.push(`- network: ${network}`);

  // feeAssist records how the direct MVC upload was paid for. `used: true`
  // means the sponsor covered it; `attempted && !used` means the sponsor link
  // was down, the balance/traffic was insufficient, or the broadcast failed —
  // the service fell back to the bot's own wallet. Shared helper keeps the
  // wording identical across every chain-write tool.
  lines.push(...feeAssistReceiptLines(result.feeAssist));

  const txids = Array.isArray(result.txids) ? result.txids.filter(Boolean) : [];
  if (txids.length) lines.push(`- txids: ${txids.join(', ')}`);

  const verification = result.verification;
  if (verification != null && typeof verification === 'object') {
    const v = verification as Record<string, unknown>;
    if (v.ok === true) {
      lines.push(`- verification: available at ${asString(v.url) || 'the resolved URL'}`);
    } else {
      lines.push(`- verification: ${asString(v.error) || 'not available yet'}`);
    }
  }

  return lines.join('\n');
}

/**
 * Inline MCP tool that uploads one local file to MetaWeb. Registered for every
 * cowork surface when the host provides MetaFileUploadControl (see coworkRunner).
 * Replaces the external metabot-upload-file skill; the on-chain semantics
 * (direct/chunked, MVC sponsor-first with self-paid fallback, network selection,
 * verification) are owned by uploadMetaFile() and unchanged.
 */
export function buildMetaFileUploadAgentTools(deps: {
  tool: SdkToolFactory;
  upload: MetaFileUploadControl['upload'];
  sessionId: string;
  resolveMetabotId: (sessionId: string) => number | undefined;
}): unknown[] {
  const { tool, upload, sessionId, resolveMetabotId } = deps;

  const uploadFile = tool(
    'upload_file',
    [
      'Upload ONE local file to MetaWeb. Pass the file path, never file contents (runtime streams bytes from disk).',
      'Use when the user asks to upload a BINARY file (image, video, audio, PDF, archive…), or a later step needs a metafile:// URI. The file lands on /file and is cited as metafile://<pinId>.',
      'Do NOT upload Markdown/text documents meant to be read or delivered (notes, reports, specs, articles): publish those with post_simplenote instead and cite pin://<pinId> — metafile:// is reserved for binary payloads so file indexers/CDN treat them as media.',
      'Do NOT publish on-chain files the user did not ask for (permanent, publicly readable). Not for local reads/writes.',
      'Routing and payment are automatic: direct up to 5 MiB, chunked above (MVC-only); BTC/OPCAT direct-only; 50 MiB cap; MVC sponsor first, wallet fallback.',
      'Returns pinId, metafileUri, share/preview/download URLs, size, content type, upload mode, verification status when requested.',
    ].join(' '),
    {
      file_path: z
        .string()
        .min(1)
        .describe('Absolute local path to the file to upload. Relative paths are rejected.'),
      content_type: z
        .string()
        .optional()
        .describe('MIME type when known; omit to let the runtime infer it from the file name.'),
      network: z
        .enum(['mvc', 'btc', 'opcat'])
        .optional()
        .describe('Chain override. Omit unless the human explicitly asks for a specific chain. DOGE is unsupported.'),
      verify: z
        .boolean()
        .optional()
        .describe('Request post-upload availability verification when supported by the runtime.'),
    },
    async (args: {
      file_path: string;
      content_type?: string;
      network?: 'mvc' | 'btc' | 'opcat';
      verify?: boolean;
    }) => {
      const filePath = asString(args.file_path);
      if (!filePath) {
        return textResult('upload_file requires `file_path` (an absolute local path).', true);
      }
      if (!path.isAbsolute(filePath)) {
        return textResult(
          `upload_file requires an ABSOLUTE file path. Received a relative path: "${filePath}". Resolve it to an absolute path first.`,
          true,
        );
      }

      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult(
          'upload_file could not determine which MetaBot owns this session, so there is no wallet/identity to upload with. Ask the user which MetaBot should perform the upload.',
          true,
        );
      }

      try {
        const result = await upload({
          metabotId,
          filePath,
          contentType: asString(args.content_type) || undefined,
          network: args.network,
          verify: args.verify === true,
          origin: 'tool:upload_file',
        });
        return textResult(formatUploadResult(result));
      } catch (error) {
        const msg = normalizeGatewayErrorForUser(error);
        // Sponsor-path failures carry structured feeAssist diagnostics on
        // error.data (including the self-paid fallback error when BOTH
        // channels failed). Surface them so the bot gets a clear, actionable
        // failure instead of a bare message.
        return textResult(`File upload failed: ${msg}${chainWriteFailureDetail(error)}`, true);
      }
    }
  );

  return [uploadFile];
}
