import type { TaskDeliverableArtifact } from '../../types/longTermTask';

export function compareDeliveryReference(previous: TaskDeliverableArtifact, current: TaskDeliverableArtifact[]) {
  const matches = current.filter(item => item.uri === previous.uri);
  if (!matches.length) return 'removed';
  const valid = /^[a-f0-9]{64}$/i;
  const before = previous.sha256 ?? '';
  const after = matches[0].sha256 ?? '';
  if (matches.length !== 1 || !valid.test(before) || !valid.test(after)) return 'unknown';
  return before.toLowerCase() === after.toLowerCase() ? 'same' : 'changed';
}
