import { isWorkbenchRole } from '../../../main/shared/botWorksBrowserScope';
import type { Metabot } from '../../types/metabot';
import { buildLocalMetabotActorId } from './botBrowserIntent.js';
import { metabotToBrowserActor } from './idbotsBrowserActorModel.js';
import type { BotBrowserLocalActor, BotBrowserWorkbench } from './types';

export function workbenchFrameName(scope: BotBrowserWorkbench): string {
  if (!Number.isSafeInteger(scope.metabotId) || scope.metabotId <= 0
    || typeof scope.sessionId !== 'string' || !scope.sessionId.trim()) {
    throw new Error('Invalid browser workbench.');
  }
  return `idbots-workbench-${scope.metabotId}-${scope.sessionId}`;
}

export function sameWorkbench(left?: BotBrowserWorkbench, right?: BotBrowserWorkbench): boolean {
  return left === right || Boolean(left && right
    && left.metabotId === right.metabotId && left.sessionId === right.sessionId);
}

/** A local Bot may still be waiting for chain registration. Never substitute a signer. */
export function workbenchActor(scope: BotBrowserWorkbench, bots: Metabot[]): BotBrowserLocalActor | null {
  const bot = bots.find(bot => bot.id === scope.metabotId);
  if (!bot?.enabled || !isWorkbenchRole(bot.metabot_type)) return null;
  const id = buildLocalMetabotActorId(bot.id);
  if (!id) return null;
  return metabotToBrowserActor(bot, bot.id) ?? {
    id,
    kind: 'idbots-agent',
    label: bot.name?.trim() || `Bot ${bot.id}`,
    localMetabotId: bot.id,
    capabilities: [],
    isDefault: true,
  };
}

export function isLocalWorkbenchPreview(uri: string): boolean {
  return /^preview-(file|metaapp):\/\/(localhost)?\//i.test(uri);
}
