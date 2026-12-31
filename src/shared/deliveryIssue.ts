// Projection only. Keep file paths, digests and local authorization records
// out of status messages. Older snapshots only carry deliveryUnavailable.
export type DeliveryIssue = 'authorization' | 'evidence' | 'missing' | 'unreadable' | 'changed' | 'multiple';

const reasons: Record<DeliveryIssue, [string, string]> = {
  authorization: ['Could not verify acceptance authorization', '无法核实验收授权'],
  evidence: ['Acceptance record incomplete', '验收凭据不完整'],
  missing: ['Original file not found', '未找到交付原件'],
  unreadable: ['Could not read the original file', '无法读取交付原件'],
  changed: ['Original file has changed', '交付原件已变更'],
  multiple: ['Several deliveries need review', '多项交付待复核'],
};

export function deliveryIssueLabel(issue: DeliveryIssue | undefined, zh: boolean) {
  const reason = issue && reasons[issue];
  return reason?.[zh ? 1 : 0] ?? (zh ? '交付待复核' : 'Delivery needs review');
}

export function deliveryReviewHint(issue: DeliveryIssue | undefined, zh: boolean) {
  if (issue === 'authorization' || issue === 'evidence') {
    return zh ? '请让 Twin 核对验收授权和回执。' : 'Ask Twin to check the authorization and acceptance record.';
  }
  if (issue === 'missing') {
    return zh ? '请让 Twin 找回原件并重新核对。' : 'Ask Twin to locate and verify the original file.';
  }
  return zh ? '使用前请让 Twin 重新核对。' : 'Ask Twin to verify it again before use.';
}
