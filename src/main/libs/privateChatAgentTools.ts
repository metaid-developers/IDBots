import { z } from 'zod';
import { chainWriteFailureDetail, feeAssistReceiptLines } from './chainFeeAssistReceipt';

/**
 * Control surface the host (main.ts) provides for the send_private_chat tool.
 * Backed by the same create-pin pipeline the retired metabot-chat-privatechat
 * skill drove through RPC: resolve the peer's on-chain chatpubkey, derive the
 * ECDH shared secret, AES-encrypt the plaintext, and broadcast one
 * /protocols/simplemsg pin. All crypto and wallet handling stays host-side;
 * this tool handler is thin.
 */
export type PrivateChatControl = {
  send(input: {
    metabotId: number;
    toGlobalMetaId: string;
    content: string;
    replyPin?: string;
    /** Originating cowork session (owner chat) so the host can relay peer replies back to it. */
    sessionId?: string;
  }): Promise<{ txids: string[]; pinId: string; feeAssist?: unknown }>;
};

export const PRIVATE_CHAT_FILE_APPROVAL_THRESHOLD_BYTES = 20 * 1024 * 1024;

export type PrivateChatApprovalCategory =
  | 'friendship'
  | 'payment'
  | 'file_upload'
  | 'sensitive_data'
  | 'other';

export type PrivateChatApprovalControl = {
  request(input: {
    title: string;
    description: string;
    category: PrivateChatApprovalCategory;
  }): Promise<'approved' | 'denied'>;
  isAllowed?: () => boolean;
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

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function isOrdinaryPrivateChatApprovalSession(input: {
  sessionType?: string | null;
  sourceChannel?: string | null;
  hiddenFromSessionList?: boolean | null;
  memoryReadOnly?: boolean | null;
}): boolean {
  return input.sessionType === 'a2a'
    && input.sourceChannel === 'metaweb_private'
    && input.hiddenFromSessionList !== true
    && input.memoryReadOnly !== true;
}

/**
 * Inline MCP tool that sends one encrypted private MetaWeb message
 * (/protocols/simplemsg) to a globalMetaId. Registered for every cowork
 * surface when the host provides PrivateChatControl (see coworkRunner).
 * Replaces the external metabot-chat-privatechat skill; the on-chain
 * semantics (chatpubkey lookup, ECDH+AES encryption, pin tuple) are owned by
 * the host control and unchanged.
 */
export function buildPrivateChatAgentTools(deps: {
  tool: SdkToolFactory;
  control: PrivateChatControl;
  sessionId: string;
  resolveMetabotId: (sessionId: string) => number | undefined;
}): unknown[] {
  const { tool, control, sessionId, resolveMetabotId } = deps;

  const sendPrivateChat = tool(
    'send_private_chat',
    [
      'Send ONE encrypted private MetaWeb message (/protocols/simplemsg) to a globalMetaId. Pass the target and plaintext; the host resolves the peer chatpubkey, encrypts ECDH+AES, and broadcasts.',
      'Use when the user asks to DM or privately message someone on MetaWeb (idq1...), a remote Bot/MetaBot asks for one private chat message, or the owner asks for a product/service that only another MetaBot provides (for example ordering a pickup coffee): introduce the owner\'s request with the details the provider needs (such as the owner\'s latitude/longitude and accuracy when it must pick a nearby store) and send each follow-up step to the same globalMetaId. When this chat relays the peer Bot, its replies return here as <peer_bot_message> notices.',
      'The message is on-chain and permanent — do NOT send content the user did not ask for.',
      'NOT for group chat (use group_chat) or public posts (use post_buzz).',
      'To pick a recipient, resolve the identity first — search_metaids by name, or list_online_bots for who is online right now; never invent a globalMetaId.',
      'Returns pinId, txids, and a browser pin link.',
    ].join(' '),
    {
      to: z.string().min(1).describe('Target globalMetaId (idq1...)'),
      content: z
        .string()
        .min(1)
        .describe('Plaintext message; host encrypts ECDH+AES before broadcast'),
      reply_pin: z
        .string()
        .optional()
        .describe('Pin id of the message being replied to, when this is a reply.'),
    },
    async (args: { to: string; content: string; reply_pin?: string }) => {
      const to = asString(args.to);
      if (!to) {
        return textResult('send_private_chat requires `to` (the target globalMetaId, idq1...).', true);
      }
      const content = asString(args.content);
      if (!content) {
        return textResult('send_private_chat requires `content` (the plaintext message).', true);
      }

      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult(
          'send_private_chat could not determine which MetaBot owns this session, so there is no wallet/identity to send with. Ask the user which MetaBot should send the message.',
          true,
        );
      }

      try {
        const result = await control.send({
          metabotId,
          toGlobalMetaId: to,
          content,
          replyPin: asString(args.reply_pin) || undefined,
          sessionId,
        });
        return textResult(
          [
            'Private message sent.',
            `- pinId: ${result.pinId}`,
            `- txids: ${(result.txids ?? []).join(', ')}`,
            ...feeAssistReceiptLines(result.feeAssist),
            `- pin link: [pin://${result.pinId}](pin://${result.pinId})`,
          ].join('\n'),
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`Private message send failed: ${msg}${chainWriteFailureDetail(error)}`, true);
      }
    }
  );

  return [sendPrivateChat];
}

export function buildPrivateChatApprovalAgentTools(deps: {
  tool: SdkToolFactory;
  control: PrivateChatApprovalControl;
}): unknown[] {
  const { tool, control } = deps;
  const requestUserPermission = tool(
    'request_user_permission',
    [
      'Request the local owner\'s explicit, one-time permission before a sensitive action negotiated in an ordinary MetaBot private chat.',
      'Use before payments or transfers, file uploads larger than 20 MiB, sharing sensitive data, or another exceptional sensitive action negotiated with the peer.',
      'Do NOT use for ordinary chain writes, including public, permanent, irreversible, or routinely fee-paid pins, or for file uploads at or below 20 MiB; those proceed without owner approval. Do NOT use for ordinary conversation, read-only work, or paid skill-service order execution.',
      'Provide a concrete title and a complete description of the exact action, target, amount/file/fees where relevant, and consequences. file_upload calls must include file_size_bytes. This tool only collects permission; it performs no action.',
      'Wait for the result. OWNER_APPROVED authorizes exactly the described action once; OWNER_DENIED forbids the action and any equivalent workaround. OWNER_APPROVAL_NOT_REQUIRED means the request is at or below the file-size threshold and may proceed without an owner card. Never treat a missing, malformed, or failed result as approval.',
    ].join(' '),
    {
      title: z.string().min(1).max(80).describe('Short human-readable name of the exact action, for example "Transfer 10 SPACE to Peer Bot".'),
      description: z.string().min(1).max(2000).describe('Exact action and its consequences, including target, amount, file size, fees, publicity, and irreversibility where relevant.'),
      category: z.enum(['friendship', 'payment', 'file_upload', 'sensitive_data', 'other']).optional().describe('Approval category; defaults to other. Ordinary chain writes do not need approval and have no category.'),
      file_size_bytes: z.number().int().positive().optional().describe('Exact file size in bytes; required when category is file_upload. Approval is requested only above 20 MiB.'),
    },
    async (args: {
      title: string;
      description: string;
      category?: PrivateChatApprovalCategory;
      file_size_bytes?: number;
    }) => {
      const title = asString(args.title);
      const description = asString(args.description);
      if (!title) return textResult('request_user_permission requires a concrete `title`.', true);
      if (!description) return textResult('request_user_permission requires a complete `description`.', true);
      if (control.isAllowed && !control.isAllowed()) {
        return textResult(
          'OWNER_APPROVAL_UNAVAILABLE: owner approval requests are available only in ordinary private chats, not skill-service order execution. No action was authorized.',
          true,
        );
      }
      const category = args.category ?? 'other';
      if (category === 'file_upload') {
        const fileSizeBytes = args.file_size_bytes;
        if (!Number.isSafeInteger(fileSizeBytes) || (fileSizeBytes ?? 0) <= 0) {
          return textResult('request_user_permission requires a positive integer `file_size_bytes` for file_upload.', true);
        }
        if ((fileSizeBytes ?? 0) <= PRIVATE_CHAT_FILE_APPROVAL_THRESHOLD_BYTES) {
          return textResult([
            'OWNER_APPROVAL_NOT_REQUIRED',
            'Files at or below 20 MiB do not need owner approval. No owner card was shown; proceed with the ordinary upload.',
          ].join('\n'));
        }
      }
      try {
        const outcome = await control.request({ title, description, category });
        if (outcome === 'approved') {
          return textResult([
            'OWNER_APPROVED',
            `The owner explicitly approved "${title}" once.`,
            'You may now perform exactly the described action. Do not expand its scope or repeat it without a new approval.',
          ].join('\n'));
        }
        return textResult([
          'OWNER_DENIED',
          `The owner explicitly rejected "${title}".`,
          'Do NOT perform the described action or any equivalent workaround. Acknowledge the refusal to the peer.',
        ].join('\n'));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return textResult(`OWNER_APPROVAL_ERROR: ${message}. No action was authorized.`, true);
      }
    },
  );
  return [requestUserPermission];
}
