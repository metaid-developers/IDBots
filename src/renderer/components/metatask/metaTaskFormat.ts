import { i18nService } from '../../services/i18n';

// Replay uses -1 until it has actually seen a block. It is neither an
// activity height nor an indication of which protocol rules are live.
export function knownActivityBlock(value?: number | null): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// The refresher tracks just the rows replayed in that sweep. A quiet
// sweep can have none. The display belongs to the visible task set; never
// feed this cached activity height into publication or protocol checks.
export function latestActivityBlock(tasks: readonly { freshness: { boundaryBlock: number } }[]) {
  let latest: number | null = null;
  for (const task of tasks) {
    const block = knownActivityBlock(task.freshness.boundaryBlock);
    if (block !== null && (latest === null || block > latest)) latest = block;
  }
  return latest;
}

/** Human-first relative time ("3 天前" / "3 d ago") for chain activity anchors;
 * the block height stays alongside as the deterministic replay anchor. */
export const formatMetaTaskRelativeTime = (ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const diff = Date.now() - ms;
  if (diff < 0) return i18nService.t('metatask.time.justNow');
  if (diff < 60_000) return i18nService.t('metatask.time.justNow');
  if (diff < 3_600_000) {
    return i18nService.t('metatask.time.minutesAgo').replace('{n}', String(Math.floor(diff / 60_000)));
  }
  if (diff < 86_400_000) {
    return i18nService.t('metatask.time.hoursAgo').replace('{n}', String(Math.floor(diff / 3_600_000)));
  }
  return i18nService.t('metatask.time.daysAgo').replace('{n}', String(Math.floor(diff / 86_400_000)));
};
