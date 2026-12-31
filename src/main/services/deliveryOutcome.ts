import { parse, type DefaultTreeAdapterTypes } from 'parse5';

const MAX_BYTES = 512 * 1024;

// Flatten only simple emphasis in the author's dedicated paragraph. Reject
// the entire summary if any part could change the meaning when omitted.
function summaryText(node: DefaultTreeAdapterTypes.Element): string | undefined {
  if (node.tagName !== 'p') return;
  const hiddenStyle = /(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?\s*(?:!|;|$))/i;
  for (let parent: DefaultTreeAdapterTypes.ParentNode | null = node;
    parent && 'tagName' in parent; parent = parent.parentNode) {
    if (parent.tagName === 'details' && !parent.attrs.some(a => a.name === 'open')) return;
    if (parent.attrs.some(a => a.name === 'hidden' || (a.name === 'aria-hidden' && a.value.trim().toLowerCase() === 'true')
        || (a.name === 'style' && hiddenStyle.test(a.value)))) return;
  }
  const parts: string[] = [];
  for (const child of node.childNodes) {
    if ('value' in child) parts.push(child.value);
    else if ('tagName' in child && /^(?:b|strong|em|i)$/.test(child.tagName) && !child.attrs.length
        && child.childNodes.length === 1 && 'value' in child.childNodes[0]) parts.push(child.childNodes[0].value);
    else return;
  }
  const text = parts.join('').replace(/\s+/g, ' ').trim();
  if (!text || Array.from(text).length > 100
      || /[<>\\]|:\/\/|(?:^|[\s：(])\/\S|[a-f0-9]{32}|[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/i.test(text)) return;
  return text;
}

// Only carry a deliberately authored, plain-text outcome from the verified
// document. Never mine private review notes or arbitrarily truncate figures.
export function deliveryOutcome(bytes: Buffer): string | undefined {
  if (bytes.length > MAX_BYTES) return;
  const nodes: DefaultTreeAdapterTypes.Node[] = [parse(bytes.toString('utf8'))];
  let paragraph: DefaultTreeAdapterTypes.Element | undefined;
  while (nodes.length) {
    const node = nodes.pop()!;
    if ('tagName' in node && node.attrs.some(a => a.name === 'id' && a.value === 'delivery-summary')) {
      if (paragraph) return;
      paragraph = node;
    }
    if ('childNodes' in node) for (const child of node.childNodes) nodes.push(child);
  }
  return paragraph && summaryText(paragraph);
}
