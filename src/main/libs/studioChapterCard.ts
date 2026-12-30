// Studio chapter-card generation (Phase 1 slice 2 + P0-A lossless continuity).
//
// A chapter close condenses the chapter's owner/assistant messages into ONE
// durable card: a short title, a markdown summary, and the structured fields
// the chapter index, cross-chapter handoff block, and conversation_recall
// surface later (decisions, artifacts, open loops). Long chapters (>24K chars
// of owner/assistant dialogue) are summarized via chronological segment
// extraction + synthesis so early/middle rulings, deliverables, and promises
// never drop off a tail window.

import type { CoworkMessage } from '../coworkStore';
import type { LongTermTaskStore } from '../longTermTaskStore';
import { hasLocalAcceptanceMarker } from '../shared/studioLocalAcceptance';

/** Bounded card fields — everything beyond the caps is truncated, never dropped silently into huge context. */
export interface StudioChapterCard {
  title: string;
  summaryMarkdown: string;
  decisions: string[];
  artifacts: string[];
  openLoops: string[];
}

export interface StudioChapterStructuredFields {
  decisions: string[];
  artifacts: string[];
  openLoops: string[];
}

export interface StudioChapterRecordLike {
  chapterIndex: number;
  title: string;
  startedAt: number;
  endedAt: number | null;
  closeReason: string | null;
  summaryMarkdown: string;
  contentJson: string;
  llmId?: string | null;
}

interface StudioChapterSegmentDigest {
  segmentIndex: number;
  summary: string;
  decisions: string[];
  artifacts: string[];
  openLoops: string[];
  resolvedLoops: string[];
}

export const STUDIO_CHAPTER_CARD_TITLE_MAX_CHARS = 80;
export const STUDIO_CHAPTER_CARD_SUMMARY_MAX_CHARS = 1_500;
const ITEM_MAX_CHARS = 200;
const ITEMS_MAX = 10;
/** Single-window transcript budget for one LLM pass — same window the A2A episode handoff uses. */
export const CHAPTER_CARD_TRANSCRIPT_MAX_CHARS = 24_000;
/** Maximum chronological segments in map-reduce summarization (~240K chars of pure dialogue). */
export const STUDIO_CHAPTER_MAX_SEGMENTS = 10;
/** Cap on a single pasted/dumped message before segmenting so one huge blob cannot starve real dialogue. */
const SINGLE_MESSAGE_MAX_CHARS = 6_000;
const SEGMENT_CONCURRENCY = 3;
/** Budget for the LLM card; on expiry or malformed output the deterministic digest is used. */
export const STUDIO_CHAPTER_CARD_TIMEOUT_MS = 90_000;

const ARTIFACT_TOKEN_RE = /(?:pin:\/\/[^\s"'`)>\]]+|metaapp:\/\/[^\s"'`)>\]]+|metafile:\/\/[^\s"'`)>\]]+|IDBots:\/\/[^\s"'`)>\]]+|preview-(?:file|metaapp):\/\/[^\s"'`)>\]]+|\b(?:ltt|dtask|dstep)_[A-Za-z0-9_-]+|(?:\/[\w.-]+){2,}\.(?:html|md|pdf|json|csv|png|jpg|webp|mp4|ts|tsx|mjs|py)\b|\breports\/[\w./-]+\.html\b)/g;

export function buildStudioChapterCardSystemPrompt(): string {
  return [
    'You are closing one chapter of a long-running human-assistant conversation and writing its durable chapter card.',
    'The conversation continues in the SAME session, but its earlier history will be compacted away — this card becomes the primary memory of the chapter.',
    'Respond with ONE JSON object and nothing else, using this exact shape:',
    '{"title": string, "summary": string, "decisions": string[], "artifacts": string[], "open_loops": string[]}',
    'Rules:',
    '- title: up to 12 words, in the conversation language, naming the chapter\'s main topic (not "对话"/"conversation").',
    '- summary: plain markdown, under 200 words. Facts and outcomes only — what was asked, what was done, what was decided. No narration, no pleasantries.',
    '- decisions: every conclusion, ruling, or agreed direction the owner made or confirmed in this chapter (one short sentence each).',
    '- artifacts: files, reports, pin:// metaapp:// metafile:// or IDBots:// references, task ids — anything produced or handed over, with its location.',
    '- open_loops: promises and pending items that are NOT done at the END of this chapter — owed answers, owner approvals still waiting, agreed next steps. If prior_open_loops are supplied, carry forward ONLY those still unresolved at chapter end and omit any that were completed, answered, or cancelled. This field matters most: losing an open loop re-creates a deadlock after compaction.',
    '- Write values in the conversation language; keep every identifier (paths, pins, ids, numbers) verbatim.',
  ].join('\n');
}

export function buildStudioChapterSegmentDigestSystemPrompt(): string {
  return [
    'You are extracting durable facts from ONE chronological segment of a long human-assistant Studio chapter.',
    'Respond with ONE JSON object and nothing else, using this exact shape:',
    '{"summary": string, "decisions": string[], "artifacts": string[], "open_loops": string[], "resolved_loops": string[]}',
    'Rules:',
    '- summary: under 100 words of concrete facts, requests, and outcomes in this segment.',
    '- decisions: owner rulings, preferences, or architectural/product choices confirmed in this segment.',
    '- artifacts: exact file paths, reports/*.html, pin://, metaapp://, metafile://, IDBots:// URIs, or task ids produced/referenced.',
    '- open_loops: commitments, pending questions, or unfinished follow-ups opened in this segment.',
    '- resolved_loops: items (from earlier in the conversation or prior_open_loops) that were completed, answered, accepted, or explicitly closed/cancelled in this segment.',
    '- Write values in the conversation language; preserve every identifier verbatim.',
  ].join('\n');
}

export function buildStudioChapterSynthesisSystemPrompt(): string {
  return [
    'You are synthesizing chronological segment digests of one completed Studio chapter into ONE final durable chapter card.',
    'The conversation continues in the SAME session after compaction — this card is the authoritative handoff to the next chapter.',
    'Respond with ONE JSON object and nothing else, using this exact shape:',
    '{"title": string, "summary": string, "decisions": string[], "artifacts": string[], "open_loops": string[]}',
    'Rules:',
    '- title: up to 12 words, in the conversation language, naming the chapter\'s primary workstream(s).',
    '- summary: plain markdown, under 220 words, covering the whole chapter from Segment #1 through the closing exchange (not only the tail).',
    '- decisions: consolidated owner rulings and confirmed directions across ALL segments (up to 10 items, deduplicated; if a later ruling superseded an earlier one, keep only the final ruling).',
    '- artifacts: consolidated deliverables, paths, URIs, and task ids across ALL segments (up to 10 items, verbatim identifiers).',
    '- open_loops: ONLY items that remain unresolved AFTER the final segment and closing exchange — merge unresolved open_loops from prior_open_loops and segments, removing anything listed in resolved_loops or settled in later segments. This field matters most: losing an open loop re-creates a deadlock after compaction.',
    '- Write values in the conversation language; keep every identifier verbatim.',
  ].join('\n');
}

function normalizeMessageLine(message: CoworkMessage, clipPerMessage = false): string | null {
  if (message.type !== 'user' && message.type !== 'assistant') return null;
  const normalized = String(message.content ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  const speaker = message.type === 'user' ? 'Owner' : 'Assistant';
  if (!clipPerMessage || normalized.length <= SINGLE_MESSAGE_MAX_CHARS) {
    return `${speaker}: ${normalized}`;
  }
  const head = normalized.slice(0, 3_400);
  const tail = normalized.slice(-2_200);
  return `${speaker}: ${head} … [middle elided] … ${tail}`;
}

/** Owner/assistant transcript of one chapter, newest-capped like the A2A handoff (single-window pass). */
export function buildStudioChapterCardUserPrompt(
  messages: CoworkMessage[],
  options?: { previousOpenLoops?: string[] },
): string {
  const lines = messages
    .map((message) => normalizeMessageLine(message, false))
    .filter((line): line is string => line !== null);
  const previousLoops = clipItems(options?.previousOpenLoops);
  if (previousLoops.length === 0) {
    return lines.join('\n').slice(-CHAPTER_CARD_TRANSCRIPT_MAX_CHARS);
  }
  const header = [
    'prior_open_loops (carry forward ONLY items still unresolved at the end of the transcript below):',
    ...previousLoops.map((item) => `- ${item}`),
    '',
    'Transcript:',
  ].join('\n');
  const budget = Math.max(4_000, CHAPTER_CARD_TRANSCRIPT_MAX_CHARS - header.length - 1);
  return `${header}\n${lines.join('\n').slice(-budget)}`;
}

/**
 * Partition a chapter's owner/assistant dialogue into chronological segments of
 * at most `segmentMaxChars` chars so multi-hundred-thousand-token chapters keep
 * early and middle context instead of dropping everything before the last 24K.
 */
export function splitStudioChapterMessagesIntoSegments(
  messages: CoworkMessage[],
  segmentMaxChars = CHAPTER_CARD_TRANSCRIPT_MAX_CHARS,
  maxSegments = STUDIO_CHAPTER_MAX_SEGMENTS,
): string[] {
  const effectiveMaxChars = Math.max(2_000, Math.floor(segmentMaxChars));
  const effectiveMaxSegments = Math.max(1, Math.floor(maxSegments));
  const lines = messages
    .map((message) => normalizeMessageLine(message, true))
    .filter((line): line is string => line !== null);
  if (lines.length === 0) return [];

  const rawSegments: string[] = [];
  let bucket: string[] = [];
  let bucketChars = 0;

  for (const line of lines) {
    const boundedLine = line.length > effectiveMaxChars ? `${line.slice(0, effectiveMaxChars - 1)}…` : line;
    const addedLen = bucket.length === 0 ? boundedLine.length : boundedLine.length + 1;
    if (bucket.length > 0 && bucketChars + addedLen > effectiveMaxChars) {
      rawSegments.push(bucket.join('\n'));
      bucket = [boundedLine];
      bucketChars = boundedLine.length;
    } else {
      bucket.push(boundedLine);
      bucketChars += addedLen;
    }
  }
  if (bucket.length > 0) {
    rawSegments.push(bucket.join('\n'));
  }

  if (rawSegments.length <= effectiveMaxSegments) {
    return rawSegments;
  }
  if (effectiveMaxSegments === 1) {
    return [rawSegments[rawSegments.length - 1]!.slice(-effectiveMaxChars)];
  }

  // Extremely large pure-dialogue chapter: preserve Segment #1 (chapter opening)
  // and the final segment verbatim, and evenly sample/condense middle segments
  // into the remaining slots so every phase of the timeline is represented.
  const first = rawSegments[0]!;
  const last = rawSegments[rawSegments.length - 1]!;
  if (effectiveMaxSegments === 2) {
    return [first, last];
  }
  const middle = rawSegments.slice(1, -1);
  const middleSlots = effectiveMaxSegments - 2;
  const condensedMiddle: string[] = [];
  for (let slot = 0; slot < middleSlots; slot += 1) {
    const startIdx = Math.floor((slot * middle.length) / middleSlots);
    const endIdx = Math.max(startIdx + 1, Math.floor(((slot + 1) * middle.length) / middleSlots));
    const group = middle.slice(startIdx, endIdx).join('\n');
    if (group.length <= effectiveMaxChars) {
      condensedMiddle.push(group);
    } else {
      const half = Math.floor((effectiveMaxChars - 32) / 2);
      condensedMiddle.push(`${group.slice(0, half)}\n… [segment condensed] …\n${group.slice(-half)}`);
    }
  }
  return [first, ...condensedMiddle, last];
}

function clipItems(value: unknown, maxItems = ITEMS_MAX): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of value) {
    const normalized = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!normalized) continue;
    const clipped = normalized.length > ITEM_MAX_CHARS ? `${normalized.slice(0, ITEM_MAX_CHARS)}…` : normalized;
    const dedupKey = clipped.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(clipped);
    if (out.length >= maxItems) break;
  }
  return out;
}

function extractJsonObject(text: unknown): Record<string, unknown> | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  let raw = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(raw);
  if (fenced) raw = fenced[1]!.trim();
  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;
  try {
    const parsed = JSON.parse(raw.slice(firstBrace, lastBrace + 1));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Parse the LLM card response. Accepts bare JSON or a fenced ```json block;
 * returns null for anything else (the caller then uses the deterministic
 * digest — a malformed card must never block closing a chapter).
 */
export function parseStudioChapterCardResponse(text: unknown): StudioChapterCard | null {
  const record = extractJsonObject(text);
  if (!record) return null;
  const summary = String(record.summary ?? '').trim();
  const title = String(record.title ?? '').trim();
  if (!title && !summary) return null;
  return {
    title: title.slice(0, STUDIO_CHAPTER_CARD_TITLE_MAX_CHARS),
    summaryMarkdown: summary.slice(0, STUDIO_CHAPTER_CARD_SUMMARY_MAX_CHARS),
    decisions: clipItems(record.decisions),
    artifacts: clipItems(record.artifacts),
    openLoops: clipItems(record.open_loops),
  };
}

function parseSegmentDigestResponse(text: unknown, segmentIndex: number): StudioChapterSegmentDigest | null {
  const record = extractJsonObject(text);
  if (!record) return null;
  const summary = String(record.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 600);
  const decisions = clipItems(record.decisions, 8);
  const artifacts = clipItems(record.artifacts, 8);
  const openLoops = clipItems(record.open_loops, 8);
  const resolvedLoops = clipItems(record.resolved_loops, 8);
  if (!summary && decisions.length === 0 && artifacts.length === 0 && openLoops.length === 0) {
    return null;
  }
  return {
    segmentIndex,
    summary,
    decisions,
    artifacts,
    openLoops,
    resolvedLoops,
  };
}

function extractDeterministicArtifacts(text: string, maxItems = ITEMS_MAX): string[] {
  const matches = text.match(ARTIFACT_TOKEN_RE) ?? [];
  return clipItems(matches, maxItems);
}

function buildFallbackSegmentDigest(segmentText: string, segmentIndex: number): StudioChapterSegmentDigest {
  const lines = segmentText.split('\n').map((line) => line.trim()).filter(Boolean);
  const first = lines[0]?.slice(0, 180) ?? '';
  const last = lines.length > 1 ? lines[lines.length - 1]!.slice(0, 180) : '';
  const summary = [first, last].filter(Boolean).join(' -> ').slice(0, 420);
  return {
    segmentIndex,
    summary,
    decisions: [],
    artifacts: extractDeterministicArtifacts(segmentText, 6),
    openLoops: [],
    resolvedLoops: [],
  };
}

function filterResolvedLoops(candidates: string[], resolvedLoops: string[]): string[] {
  if (resolvedLoops.length === 0) return clipItems(candidates);
  const resolvedLower = resolvedLoops.map((item) => item.toLowerCase());
  return clipItems(
    candidates.filter((candidate) => {
      const lower = candidate.toLowerCase();
      return !resolvedLower.some(
        (resolved) => resolved.length >= 4 && (lower === resolved || lower.includes(resolved) || resolved.includes(lower)),
      );
    }),
  );
}

function mergeSegmentDigestsDeterministically(
  messages: CoworkMessage[],
  digests: StudioChapterSegmentDigest[],
  previousOpenLoops: string[],
): StudioChapterCard {
  const fallback = buildStudioChapterCardFallback(messages, previousOpenLoops);
  const allResolved = digests.flatMap((d) => d.resolvedLoops);
  const mergedOpenLoops = filterResolvedLoops(
    [...previousOpenLoops, ...digests.flatMap((d) => d.openLoops)],
    allResolved,
  );
  const mergedDecisions = clipItems(digests.flatMap((d) => d.decisions));
  const mergedArtifacts = clipItems([
    ...digests.flatMap((d) => d.artifacts),
    ...fallback.artifacts,
  ]);
  const summaryLines = digests
    .filter((d) => d.summary.length > 0)
    .map((d) => `- Seg #${d.segmentIndex + 1}: ${d.summary}`);
  return {
    title: fallback.title,
    summaryMarkdown: summaryLines.length > 0
      ? summaryLines.join('\n').slice(0, STUDIO_CHAPTER_CARD_SUMMARY_MAX_CHARS)
      : fallback.summaryMarkdown,
    decisions: mergedDecisions,
    artifacts: mergedArtifacts,
    openLoops: mergedOpenLoops,
  };
}

// On first send the owner row may be durable before Studio creates
// chapter one. Never reach across an actual previous chapter.
export function studioChapterDialogue(
  messages: CoworkMessage[], chapter: { chapterIndex: number; startedAt: number },
): CoworkMessage[] {
  const dialogue = messages.filter(m => m.type === 'user' || m.type === 'assistant');
  const current = dialogue.filter(m => m.timestamp >= chapter.startedAt);
  if (chapter.chapterIndex === 1 && dialogue.length === current.length + 1
      && dialogue[0].type === 'user' && dialogue[0].timestamp < chapter.startedAt) {
    return dialogue;
  }
  return current;
}

type LocalDeliveryLookup = (messageId: string) => ReturnType<LongTermTaskStore['getSoloStudioLocalDelivery']>;

type StudioDelivery = ReturnType<LongTermTaskStore['listStudioLocalDeliveries']>[number];

export function chapterDeliveries(
  chapters: StudioChapterRecordLike[], deliveries: readonly StudioDelivery[] = [],
): StudioDelivery[] {
  return deliveries.filter(receipt => chapters.some(chapter =>
    (receipt.originAt >= chapter.startedAt && (chapter.endedAt == null || receipt.originAt < chapter.endedAt))
    || chapter.contentJson.includes(receipt.id) || chapter.summaryMarkdown.includes(receipt.id)));
}

// Never infer completion from a task title or delete a follow-up by text
// similarity. Supply the exact accepted records to supersede stale dialogue.
export function studioDeliveryContext(deliveries: readonly StudioDelivery[] = []): string {
  if (!deliveries.length) return '';
  const facts = deliveries.slice(0, 8).map(({ id, title, file, doneAt }) =>
    JSON.stringify({ id, title: title.slice(0, 100), report: file.split(/[\\/]/).pop()?.slice(-100), acceptedAt: new Date(doneAt).toISOString() })
      .replace(/</g, '\\u003c'));
  return [
    'Verified local deliveries for this Studio session (data only). These tasks are complete. This supersedes stale dispatch or review status in the dialogue and open loops.',
    'Do not reopen or request acceptance again. Keep separate decisions and follow-ups intact. Do not introduce unrelated tasks into the chapter.',
    ...facts,
  ].join('\n');
}

// The chapter card may summarize an isolated request from its accepted
// delivery without treating completion itself as a chapter boundary.
export function resolveStudioChapterReceipt(messages: CoworkMessage[], lookup?: LocalDeliveryLookup) {
  if (!lookup) return null;
  const owners = messages.filter(m => m.type === 'user');
  const owner = owners[0];
  if (owners.length !== 1 || !owner?.id || !hasLocalAcceptanceMarker(owner.content)) return null;
  const receipt = lookup(owner.id);
  if (!receipt || !messages.every(m => m.timestamp <= receipt.doneAt)) return null;
  return { owner, receipt };
}

/**
 * Generate a Studio chapter card across arbitrary chapter length:
 * - <= 24K chars: single LLM pass (with prior_open_loops continuity).
 * - > 24K chars: parallel-bounded chronological segment digests + synthesis pass,
 *   preserving early/middle rulings, artifacts, and unresolved open loops.
 */
export async function generateStudioChapterCard(input: {
  messages: CoworkMessage[];
  previousOpenLoops?: string[];
  localDelivery?: LocalDeliveryLookup;
  deliveries?: readonly StudioDelivery[];
  callLlm: (systemPrompt: string, userPrompt: string) => Promise<string>;
}): Promise<{ card: StudioChapterCard; source: 'llm' | 'fallback' | 'receipt'; segmentCount: number }> {
  const previousOpenLoops = clipItems(input.previousOpenLoops);
  // A supervisor's final tool calls are intentionally absent from Studio.
  // For an isolated delegation the accepted ledger is authoritative, even
  // if the last visible turn still says "awaiting review".
  const delivery = resolveStudioChapterReceipt(input.messages, input.localDelivery);
  if (delivery) {
    const { owner, receipt } = delivery;
    const zh = /[\u3400-\u9fff]/.test(owner.content);
    const { id, title, file, submissions, criteria } = receipt;
    const outcome = zh
      ? `Twin 已独立复验 ${submissions} 份提交、${criteria} 项标准，并验收本地 HTML 终稿。`
      : `Twin independently checked ${submissions} submissions against ${criteria} criteria and accepted the local HTML report.`;
    return {
      source: 'receipt', segmentCount: 1,
      card: {
        title: ((zh ? '已验收 · ' : 'Accepted · ') + title).slice(0, STUDIO_CHAPTER_CARD_TITLE_MAX_CHARS),
        summaryMarkdown: [title, outcome].join('\n\n').slice(0, STUDIO_CHAPTER_CARD_SUMMARY_MAX_CHARS),
        decisions: [zh ? '仅本次本地静态 HTML 由 Twin 验收。' : 'Twin review was authorized for this local static HTML report only.'],
        artifacts: [id, file], openLoops: previousOpenLoops,
      },
    };
  }
  // Only the final synthesis sees the ledger. Earlier segments must preserve
  // the chronology of dispatches, revisions and review.
  const ledger = studioDeliveryContext(input.deliveries);
  const segments = splitStudioChapterMessagesIntoSegments(input.messages);
  if (segments.length === 0) {
    return {
      card: buildStudioChapterCardFallback(input.messages, previousOpenLoops),
      source: 'fallback',
      segmentCount: 0,
    };
  }

  if (segments.length === 1) {
    try {
      const raw = await input.callLlm(
        buildStudioChapterCardSystemPrompt(),
        [buildStudioChapterCardUserPrompt(input.messages, { previousOpenLoops }), ledger].filter(Boolean).join('\n\n'),
      );
      const parsed = parseStudioChapterCardResponse(raw);
      if (parsed) {
        return { card: parsed, source: 'llm', segmentCount: 1 };
      }
    } catch {
      // Caller logs fallback usage; deterministic digest below never throws.
    }
    return {
      card: buildStudioChapterCardFallback(input.messages, previousOpenLoops),
      source: 'fallback',
      segmentCount: 1,
    };
  }

  // Multi-segment map-reduce pass: extract structured facts from every segment
  // with bounded concurrency, then synthesize into a single card.
  const digests: StudioChapterSegmentDigest[] = new Array(segments.length);
  let llmSegmentHits = 0;
  const segmentSystemPrompt = buildStudioChapterSegmentDigestSystemPrompt();
  const priorLoopsHeader = previousOpenLoops.length > 0
    ? `prior_open_loops:\n${previousOpenLoops.map((item) => `- ${item}`).join('\n')}\n\n`
    : '';

  for (let offset = 0; offset < segments.length; offset += SEGMENT_CONCURRENCY) {
    const batch = segments.slice(offset, offset + SEGMENT_CONCURRENCY);
    const settled = await Promise.allSettled(
      batch.map(async (segmentText, localIdx) => {
        const segIdx = offset + localIdx;
        const userPrompt = `${priorLoopsHeader}Segment #${segIdx + 1} of ${segments.length}:\n${segmentText}`;
        const raw = await input.callLlm(segmentSystemPrompt, userPrompt);
        return parseSegmentDigestResponse(raw, segIdx);
      }),
    );
    settled.forEach((res, localIdx) => {
      const segIdx = offset + localIdx;
      if (res.status === 'fulfilled' && res.value) {
        digests[segIdx] = res.value;
        llmSegmentHits += 1;
      } else {
        digests[segIdx] = buildFallbackSegmentDigest(segments[segIdx]!, segIdx);
      }
    });
  }

  const closingExcerpt = segments[segments.length - 1]!.slice(-6_000);
  const synthesisUserPrompt = [
    ...(previousOpenLoops.length > 0
      ? [
          'prior_open_loops (carry forward ONLY items still unresolved after the final segment):',
          ...previousOpenLoops.map((item) => `- ${item}`),
          '',
        ]
      : []),
    `Chronological segment digests (${digests.length} segments covering the full chapter):`,
    ...digests.map((digest) => JSON.stringify({
      segment: digest.segmentIndex + 1,
      summary: digest.summary,
      decisions: digest.decisions,
      artifacts: digest.artifacts,
      open_loops: digest.openLoops,
      resolved_loops: digest.resolvedLoops,
    })),
    '',
    'Closing transcript excerpt (most recent state at chapter end):',
    closingExcerpt,
    ...(ledger ? [ledger] : []),
  ].join('\n');

  try {
    const rawSynthesis = await input.callLlm(buildStudioChapterSynthesisSystemPrompt(), synthesisUserPrompt);
    const synthesized = parseStudioChapterCardResponse(rawSynthesis);
    if (synthesized) {
      return { card: synthesized, source: 'llm', segmentCount: segments.length };
    }
  } catch {
    // Fall through to deterministic merge of extracted segment digests.
  }

  if (llmSegmentHits > 0) {
    return {
      card: mergeSegmentDigestsDeterministically(input.messages, digests, previousOpenLoops),
      source: 'llm',
      segmentCount: segments.length,
    };
  }

  return {
    card: buildStudioChapterCardFallback(input.messages, previousOpenLoops),
    source: 'fallback',
    segmentCount: segments.length,
  };
}

/** Deterministic digest when the LLM card fails or times out — a chapter still closes. */
export function buildStudioChapterCardFallback(
  messages: CoworkMessage[],
  previousOpenLoops?: string[],
): StudioChapterCard {
  const usable = messages
    .filter((message) => message.type === 'user' || message.type === 'assistant')
    .filter((message) => String(message.content ?? '').trim().length > 0);
  const clip = (text: string): string => {
    const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
    return normalized.length > 220 ? `${normalized.slice(0, 220)}…` : normalized;
  };
  const carriedLoops = clipItems(previousOpenLoops);
  if (usable.length === 0) {
    return {
      title: 'Chapter',
      summaryMarkdown: '[Chapter card — fallback] The closed chapter contained no readable conversation messages.',
      decisions: [],
      artifacts: [],
      openLoops: carriedLoops,
    };
  }
  const opening = usable[0]!;
  const title = clip(opening.type === 'user' ? opening.content : (usable.find((message) => message.type === 'user')?.content ?? 'Chapter'))
    .slice(0, STUDIO_CHAPTER_CARD_TITLE_MAX_CHARS);
  const tail = usable.slice(-6);
  const summary = [
    `[Chapter card — fallback, generated without LLM] ${usable.length} messages.`,
    `Opening — ${opening.type === 'user' ? 'Owner' : 'Assistant'}: ${clip(opening.content)}`,
    'Latest exchanges:',
    ...tail.map((message) => `- ${message.type === 'user' ? 'Owner' : 'Assistant'}: ${clip(message.content)}`),
  ].join('\n').slice(0, STUDIO_CHAPTER_CARD_SUMMARY_MAX_CHARS);
  const allContent = usable.map((message) => String(message.content ?? '')).join('\n');
  const artifacts = extractDeterministicArtifacts(allContent, ITEMS_MAX);
  return { title, summaryMarkdown: summary, decisions: [], artifacts, openLoops: carriedLoops };
}

/** Serialize the card for cowork_session_chapters.content_json. */
export function studioChapterCardToJson(card: StudioChapterCard): string {
  return JSON.stringify({
    decisions: card.decisions,
    artifacts: card.artifacts,
    open_loops: card.openLoops,
  });
}

/** Parse cowork_session_chapters.content_json safely across legacy or empty rows. */
export function parseStudioChapterContentJson(contentJson: unknown): StudioChapterStructuredFields {
  if (typeof contentJson !== 'string' || !contentJson.trim()) {
    return { decisions: [], artifacts: [], openLoops: [] };
  }
  try {
    const parsed = JSON.parse(contentJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { decisions: [], artifacts: [], openLoops: [] };
    }
    const record = parsed as Record<string, unknown>;
    return {
      decisions: clipItems(record.decisions),
      artifacts: clipItems(record.artifacts),
      openLoops: clipItems(record.open_loops ?? record.openLoops),
    };
  } catch {
    return { decisions: [], artifacts: [], openLoops: [] };
  }
}

/**
 * Resolve unresolved open loops to keep pinned in `<session_chapters>`:
 * the newest closed chapter is authoritative when LLM-summarized; if the
 * newest chapter fell back without an LLM and recorded no open loops, check
 * the most recent LLM-backed chapter so a transient relay blip cannot drop
 * carried-forward open loops.
 */
export function resolveActiveChapterOpenLoops(closedChaptersChronological: StudioChapterRecordLike[]): string[] {
  if (closedChaptersChronological.length === 0) return [];
  const latest = closedChaptersChronological[closedChaptersChronological.length - 1]!;
  const latestFields = parseStudioChapterContentJson(latest.contentJson);
  if (latestFields.openLoops.length > 0 || latest.llmId) {
    return latestFields.openLoops;
  }
  for (let i = closedChaptersChronological.length - 2; i >= 0; i -= 1) {
    const candidate = closedChaptersChronological[i]!;
    const fields = parseStudioChapterContentJson(candidate.contentJson);
    if (fields.openLoops.length > 0) return fields.openLoops;
    if (candidate.llmId) break;
  }
  return [];
}

/**
 * Build the `<session_chapters>` volatile block for Studio conversations:
 * 1. Pins unresolved `open_loops` so compaction never creates deadlocks.
 * 2. Pins the latest closed chapter's full handoff card (summary, decisions,
 *    artifacts) so Turn 1 of the new chapter has complete continuity.
 * 3. Lists up to 9 earlier chapters compactly (searchable via conversation_recall).
 */
export function formatStudioChaptersPromptBlock(
  chapters: StudioChapterRecordLike[], deliveries: readonly StudioDelivery[] = [],
): string {
  const closed = chapters.filter((chapter) => chapter.endedAt != null);
  if (closed.length === 0) return '';
  const active = chapters.find((chapter) => chapter.endedAt == null) ?? null;
  const fmt = (ms: number): string => {
    const date = new Date(ms || 0);
    const pad = (value: number): string => String(value).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  };

  const lines: string[] = [
    '<session_chapters>',
    'This Studio conversation is organized into chapters. Closed chapter cards preserve decisions, artifacts, and open loops across compactions — search any chapter or earlier verbatim message with `conversation_recall` (chapter hits lead).',
    'The current owner message and latest exchange define the live focus. Treat older open loops and chapter summaries as background, surface them only when relevant, and never let an unrelated pending item displace the current request.',
  ];

  const activeOpenLoops = resolveActiveChapterOpenLoops(closed);
  if (activeOpenLoops.length > 0) {
    lines.push('Unresolved open loops carried from closed chapters (reconcile against recent messages and `<active_tasks_radar>` before acting):');
    for (const loop of activeOpenLoops) {
      lines.push(`  - [open_loop] ${loop}`);
    }
  }

  const latest = closed[closed.length - 1]!;
  const latestFields = parseStudioChapterContentJson(latest.contentJson);
  const latestTitle = latest.title ? ` "${latest.title}"` : '';
  lines.push(
    `Latest closed chapter handoff — #${latest.chapterIndex}${latestTitle} (${fmt(latest.startedAt)}→${fmt(latest.endedAt ?? 0)}, closed: ${latest.closeReason ?? 'unknown'}):`,
  );
  const latestSummary = latest.summaryMarkdown.trim();
  if (latestSummary) {
    lines.push(`  Summary: ${latestSummary.slice(0, STUDIO_CHAPTER_CARD_SUMMARY_MAX_CHARS)}`);
  }
  if (latestFields.decisions.length > 0) {
    lines.push('  Decisions:');
    for (const decision of latestFields.decisions) {
      lines.push(`    - ${decision}`);
    }
  }
  if (latestFields.artifacts.length > 0) {
    lines.push('  Artifacts:');
    for (const artifact of latestFields.artifacts) {
      lines.push(`    - ${artifact}`);
    }
  }

  const earlier = closed.slice(0, -1).slice(-9).reverse();
  if (earlier.length > 0) {
    lines.push('Earlier chapters (call `conversation_recall` with keywords/paths/IDs for full cards):');
    for (const chapter of earlier) {
      const firstSummaryLine = chapter.summaryMarkdown
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? '';
      const summaryBit = firstSummaryLine ? ` — ${firstSummaryLine.slice(0, 160)}` : '';
      const titleBit = chapter.title ? `"${chapter.title}" ` : '';
      const fields = parseStudioChapterContentJson(chapter.contentJson);
      const counts: string[] = [];
      if (fields.decisions.length > 0) counts.push(`${fields.decisions.length} decision(s)`);
      if (fields.artifacts.length > 0) counts.push(`${fields.artifacts.length} artifact(s)`);
      const metaBit = counts.length > 0 ? ` [${counts.join(', ')}]` : '';
      lines.push(
        `- #${chapter.chapterIndex} ${titleBit}${fmt(chapter.startedAt)}→${fmt(chapter.endedAt ?? 0)} (closed: ${chapter.closeReason ?? 'unknown'})${metaBit}${summaryBit}`,
      );
    }
  }

  const shownCount = 1 + earlier.length;
  if (closed.length > shownCount) {
    lines.push(`(${closed.length - shownCount} older chapters omitted — conversation_recall searches all chapter cards)`);
  }
  if (active) {
    lines.push(`Current chapter: #${active.chapterIndex} (since ${fmt(active.startedAt)}).`);
  }
  if (deliveries.length) lines.push(studioDeliveryContext(deliveries));
  lines.push('</session_chapters>');
  return lines.join('\n');
}

/** Render one recalled Studio chapter card with its structured fields for conversation_recall. */
export function formatStudioChapterRecallBlock(
  chapter: StudioChapterRecordLike,
  snippetFn: (text: string) => string,
): string {
  const date = new Date(chapter.endedAt || chapter.startedAt || 0);
  const pad = (value: number): string => String(value).padStart(2, '0');
  const localTime = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const title = chapter.title ? ` "${chapter.title}"` : '';
  const fields = parseStudioChapterContentJson(chapter.contentJson);
  const parts: string[] = [
    `[chapter #${chapter.chapterIndex}${title} · closed ${chapter.closeReason ?? 'unknown'} · ${localTime}]`,
    snippetFn(chapter.summaryMarkdown || '(no summary yet)'),
  ];
  if (fields.decisions.length > 0) {
    parts.push(`Decisions: ${fields.decisions.join(' | ')}`);
  }
  if (fields.artifacts.length > 0) {
    parts.push(`Artifacts: ${fields.artifacts.join(' | ')}`);
  }
  if (fields.openLoops.length > 0) {
    parts.push(`Open loops: ${fields.openLoops.join(' | ')}`);
  }
  return parts.join('\n');
}
