/**
 * mediaCardSegments — line-based fence splitter for `mobile-media-card`
 * blocks inside an assistant message, modeled on
 * src/renderer/components/chat/tokenCardSyntax.ts splitTokenCardMessageSegments.
 *
 * Only backtick fences tagged `mobile-media-card` are candidates; outer
 * 4+-backtick/tilde fences keep nested examples intact; a closed fence with
 * an unparsable payload stays markdown (plain code block); an unclosed
 * trailing media fence while streaming becomes `media-streaming` so partial
 * JSON never flashes; unclosed when not streaming stays markdown.
 */

import {
  MOBILE_MEDIA_CARD_FENCE_TAG,
  parseMobileMediaCardFence,
  type MobileMediaCardData,
} from '../../../main/shared/mobileMediaCard';

export type MediaCardMessageSegment =
  | { kind: 'markdown'; content: string }
  | { kind: 'media'; data: MobileMediaCardData }
  | { kind: 'media-streaming' };

const FAST_HINT_RE = /mobile-media-card/;

export function splitMediaCardSegments(
  markdown: string,
  options?: { isStreaming?: boolean },
): MediaCardMessageSegment[] {
  const source = String(markdown ?? '');
  if (!source || !FAST_HINT_RE.test(source)) {
    return [{ kind: 'markdown', content: source }];
  }

  const lines = source.split('\n');
  const segments: MediaCardMessageSegment[] = [];
  let mdBuffer: string[] = [];

  const flushMarkdown = () => {
    if (mdBuffer.length === 0) return;
    const joined = mdBuffer.join('\n');
    mdBuffer = [];
    if (joined.trim().length > 0) {
      segments.push({ kind: 'markdown', content: joined.trim() });
    }
  };

  let outerFence: { char: '`' | '~'; len: number } | null = null;
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const lineNoCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    if (outerFence) {
      mdBuffer.push(rawLine);
      const closeRe = new RegExp(`^[ \\t]{0,3}${outerFence.char}{${outerFence.len},}[ \\t]*$`);
      if (closeRe.test(lineNoCr)) {
        outerFence = null;
      }
      i += 1;
      continue;
    }

    const fenceOpenMatch = lineNoCr.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)(.*)$/);
    if (!fenceOpenMatch) {
      mdBuffer.push(rawLine);
      i += 1;
      continue;
    }

    const fenceMarks = fenceOpenMatch[1];
    const fenceChar = fenceMarks[0] as '`' | '~';
    const fenceLen = fenceMarks.length;
    const fenceLang = fenceOpenMatch[2] ?? '';

    const isMediaCandidate = fenceChar === '`' && fenceLang === MOBILE_MEDIA_CARD_FENCE_TAG;

    if (isMediaCandidate) {
      const closeRe = new RegExp(`^[ \\t]{0,3}\`{${fenceLen},}[ \\t]*$`);
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        const candidate = lines[j].endsWith('\r') ? lines[j].slice(0, -1) : lines[j];
        if (closeRe.test(candidate)) {
          closeIdx = j;
          break;
        }
      }

      if (closeIdx === -1) {
        if (options?.isStreaming) {
          flushMarkdown();
          segments.push({ kind: 'media-streaming' });
          return segments;
        }
        for (let j = i; j < lines.length; j += 1) {
          mdBuffer.push(lines[j]);
        }
        break;
      }

      const rawBody = lines.slice(i + 1, closeIdx).join('\n').trim();
      const data = parseMobileMediaCardFence(rawBody);
      if (data) {
        flushMarkdown();
        segments.push({ kind: 'media', data });
      } else {
        for (let j = i; j <= closeIdx; j += 1) {
          mdBuffer.push(lines[j]);
        }
      }
      i = closeIdx + 1;
      continue;
    }

    outerFence = { char: fenceChar, len: fenceLen };
    mdBuffer.push(rawLine);
    i += 1;
  }

  flushMarkdown();
  if (segments.length === 0) {
    return [{ kind: 'markdown', content: source }];
  }
  return segments;
}

export function hasMediaCardSegment(segments: readonly MediaCardMessageSegment[]): boolean {
  return segments.some((seg) => seg.kind !== 'markdown');
}
