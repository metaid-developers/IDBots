// A display projection only. The unmodified question and structured fields
// remain the source for search, discussion, ownership and approval checks.
export function decisionExcerpt(text: string): string {
  const bracketed = text.match(/【\s*(?:\d+[）).、]\s*)?需要[你您]拍板的事项\s*】([^【]+)/u)?.[1];
  const plain = text.match(/(?:^|\s)\d+[）).、]\s*(?:需要[你您]拍板的事项|Decision required|Decision needed)[：: \t]*(?:\r?\n)?[ \t]*([^\r\n]+)/iu)?.[1];
  const question = (bracketed ?? plain ?? '').trim().split(/\s+\d+[）).、]\s*(?:选项与利弊|Options and trade-offs|Options & trade-offs)/i)[0];
  if (!question || /^\d+[）).、]/.test(question)) return '';
  // Only drop the protocol's trailing how-to-reply hint, never conditions.
  return question.replace(/([?？])\s*[（(](?:回复[「“"]|Reply [“"]).*[）)]\s*$/iu,'$1').trim();
}

export function decisionHeadline(raw: string, fallback: string, zh: boolean): string {
  const question = decisionExcerpt(raw) || raw.trim() || fallback.trim();
  const limit = zh ? 60 : 116;
  const compact = question.replace(/\s+/gu,' ').trim()
    .replace(/^是否验收\s+reports\/[^/\s]+\.html?\s+作为\s+([^？?]+[？?])$/iu, '是否验收 $1');
  const chars = Array.from(compact);
  if (chars.length <= limit) return compact;
  // An ellipsis signals that the rest, including any conditions, must be read.
  return chars.slice(0,limit - 1).join('') + '…';
}
