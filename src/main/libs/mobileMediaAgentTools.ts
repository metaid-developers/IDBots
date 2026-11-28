/**
 * `mobile_show_media` — the server-mode tool behind inline media in the
 * phone chat.
 *
 * A bot hands over 1–9 LOCAL media files (images, video, audio) that already
 * live inside the workspace. The tool validates every file
 * (gateway/mobileMedia.ts: realpath confinement, extension table, per-kind
 * byte caps, image dimensions) and returns a fenced `mobile-media-card`
 * block the chat renders as a standalone media bubble — tap to enlarge,
 * play inline, save to the phone.
 *
 * Boundaries (deliberate):
 *  - LOCAL files only: remote media must be downloaded into the workspace
 *    first (curl / a download tool); URLs are never accepted;
 *  - no token minting here: the phone resolves each path through the
 *    existing `gateway:file:sign` channel;
 *  - registered in SERVER MODE ONLY (`isServerMode()` at the mount seam), so
 *    the desktop tool surface is byte-identical to before.
 *
 * The card reaches the phone as a fenced block inside the bot's normal
 * reply — the same chat path `mobile_open_page` and the token/NFT cards use,
 * so no new message plumbing is introduced.
 */

import { z } from 'zod';
import fs from 'fs';
import { resolveMobileMediaItem } from '../gateway/mobileMedia';
import { isGatewayError } from '../gateway/protocol';
import {
  MOBILE_MEDIA_CAPTION_MAX_CHARS,
  MOBILE_MEDIA_MAX_ITEMS,
  MOBILE_MEDIA_TITLE_MAX_CHARS,
  MOBILE_MEDIA_TYPE_BY_EXTENSION,
  buildMobileMediaCardFence,
  type MobileMediaItem,
} from '../shared/mobileMediaCard';
import type { MobilePageAgentToolsControl } from './mobilePageAgentTools';

/** Minimal shape of the claude-agent-sdk `tool()` helper we depend on. */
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

/** One-line guidance so the model puts the fence in its reply verbatim. */
export const MOBILE_MEDIA_RESULT_HINT =
  'Now include this fenced block verbatim in your reply — the chat renders it as a standalone media bubble the owner can enlarge, play and save on the phone:';

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export function buildMobileMediaAgentTools(deps: {
  tool: SdkToolFactory;
  control: MobilePageAgentToolsControl;
}): unknown[] {
  const supported = Object.keys(MOBILE_MEDIA_TYPE_BY_EXTENSION).join(' ');
  return [
    deps.tool(
      'mobile_show_media',
      [
        'Server mode only (the phone chat). Show 1–9 local images, videos or audio files INLINE in the phone chat as a standalone media card the owner can tap to enlarge/play and save to the phone.',
        'Pass absolute paths of files that ALREADY live inside the workspace. Remote media must be downloaded into the workspace first (e.g. `curl -L -o`); URLs are not accepted.',
        `Supported types: ${supported}. Caps: images 20 MiB, audio 50 MiB, video 200 MiB, at most 9 items per card. No svg.`,
        'Add a short per-item `caption` when it helps the owner understand what they are looking at; `title` is the optional card heading.',
        'The tool already returns a ready-to-post fenced `mobile-media-card` block — include it VERBATIM in your reply (never rewrite paths or invent items).',
        'Prefer this over building an HTML page whenever the deliverable is just pictures, video or audio; mobile_open_page is for genuinely interactive pages.',
      ].join(' '),
      {
        items: z
          .array(
            z.object({
              path: z.string().min(1).describe('Absolute local path of the media file inside the workspace.'),
              caption: z.string().max(MOBILE_MEDIA_CAPTION_MAX_CHARS).optional().describe('Optional short caption for this item.'),
            }),
          )
          .min(1)
          .max(MOBILE_MEDIA_MAX_ITEMS)
          .describe('1–9 media files to show, in display order.'),
        title: z.string().max(MOBILE_MEDIA_TITLE_MAX_CHARS).optional().describe('Optional card heading shown above the media.'),
      },
      async (args: { items: Array<{ path: string; caption?: string }>; title?: string }) => {
        const context = deps.control.getGatewayContext();
        if (!context) {
          return textResult(
            'mobile_show_media refused: the mobile gateway is not running, so no media can be shown. Nothing was posted. (This tool is for the phone chat; a desktop session has no hosting surface.)',
            true,
          );
        }
        const inputs = Array.isArray(args?.items) ? args.items : [];
        const items: MobileMediaItem[] = [];
        for (let index = 0; index < inputs.length; index += 1) {
          const entry = inputs[index];
          const resolved = resolveMobileMediaItem(
            { paths: context.paths, realpathSync: deps.control.realpathSync ?? fs.realpathSync },
            { path: entry?.path ?? '', caption: entry?.caption },
          );
          if (isGatewayError(resolved)) {
            return textResult(
              `mobile_show_media refused: item ${index + 1} (${entry?.path ?? '?'}) — ${resolved.code}: ${resolved.message} Nothing was posted.`,
              true,
            );
          }
          items.push(resolved);
        }
        if (items.length === 0) {
          return textResult('mobile_show_media refused: no media items were given. Nothing was posted.', true);
        }
        const title = args.title?.trim() ? args.title.trim().slice(0, MOBILE_MEDIA_TITLE_MAX_CHARS) : undefined;
        const fence = buildMobileMediaCardFence({ v: 1, ...(title ? { title } : {}), items });
        const totalBytes = items.reduce((sum, item) => sum + (item.size ?? 0), 0);
        const kindCounts = items.reduce<Record<string, number>>((counts, item) => {
          counts[item.kind] = (counts[item.kind] ?? 0) + 1;
          return counts;
        }, {});
        const kindsText = Object.entries(kindCounts)
          .map(([kind, count]) => `${count} ${kind}${count > 1 ? 's' : ''}`)
          .join(', ');
        const receipt = [
          `Media card ready — ${items.length} item(s): ${kindsText}, ${formatBytes(totalBytes)} total.`,
          MOBILE_MEDIA_RESULT_HINT,
          '',
          fence,
        ].join('\n');
        return textResult(receipt);
      },
    ),
  ];
}
