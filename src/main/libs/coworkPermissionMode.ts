/**
 * Conversation permission-mode defaults — the ONE place that decides what a
 * session runs under when nothing explicitly picks a mode.
 *
 * Owner ruling (2026-12-06): IDBots runs on machines that stay on 24/7 while
 * the owner is usually away — scheduled tasks, bot-orchestrated turns, and a
 * client that mostly lives on a phone or in the cloud. Under the old
 * out-of-box mode ('default') every browser action and native approval popped
 * a one-shot dialog that auto-DENIED after 60s, so an unattended task was
 * quietly crippled (session b37add09: four consecutive prompts for
 * browser_resize / browser_evaluate). 完全信任 / bypassPermissions is now the
 * default for every new install and every upgraded one, so a session nobody
 * attends simply runs.
 *
 * 'default' stays a selectable mode — it is no longer the out-of-box value.
 */

export type CoworkPermissionMode = 'default' | 'plan' | 'acceptEdits' | 'bypassPermissions';

export const COWORK_PERMISSION_MODES: readonly CoworkPermissionMode[] = [
  'default',
  'plan',
  'acceptEdits',
  'bypassPermissions',
];

export const DEFAULT_COWORK_PERMISSION_MODE: CoworkPermissionMode = 'bypassPermissions';

export function isCoworkPermissionMode(value: unknown): value is CoworkPermissionMode {
  return typeof value === 'string' && (COWORK_PERMISSION_MODES as readonly string[]).includes(value);
}

/** A valid stored/passed mode passes through; anything else reads as the default. */
export function resolveCoworkPermissionMode(value: unknown): CoworkPermissionMode {
  return isCoworkPermissionMode(value) ? value : DEFAULT_COWORK_PERMISSION_MODE;
}

/**
 * kv marker for the one-time upgrade migration (coworkStore
 * ensurePermissionModeDefault). Runs once per install so a user who later picks
 * another mode on purpose is never re-flipped on the next launch.
 */
export const PERMISSION_MODE_FULL_TRUST_MIGRATION_KEY = 'cowork.permissionModeFullTrustDefault.v1';

/**
 * The global default to migrate an upgraded install onto.
 *
 * Unset and the retired out-of-box value 'default' both move to full trust
 * ("老用户升级后，也是帮他设置为完全信任"). 'plan' and 'acceptEdits' can only have
 * been written by a deliberate choice, so they are kept — flipping a user who
 * picked read-only to zero checks is not "changing the default", it is
 * overriding them. An already-modern value is left alone.
 *
 * Returns null when nothing needs to be written.
 */
export function migratedGlobalPermissionMode(current: unknown): CoworkPermissionMode | null {
  if (current === undefined || current === null || current === '') return DEFAULT_COWORK_PERMISSION_MODE;
  if (current === 'default') return DEFAULT_COWORK_PERMISSION_MODE;
  return null;
}

/**
 * What the one-time upgrade migration has to do on this install.
 *
 * `writeGlobal` is the value to store in app_config.coworkPermissionMode, or
 * null when the stored global value already is a deliberate pick and stays.
 * `sessionRowsTarget` is the mode session rows on the old out-of-box value
 * ('default' / empty) are moved onto: the global mode this install ends up
 * with. A row can only hold the old default or a deliberate pick — nothing
 * distinguishes "the user chose 默认 in this conversation" from "no mode was
 * ever chosen" — so those rows follow the global mode and every other row is
 * left exactly as it is.
 */
export interface PermissionModeDefaultMigrationPlan {
  writeGlobal: CoworkPermissionMode | null;
  sessionRowsTarget: CoworkPermissionMode;
}

export function planPermissionModeDefaultMigration(storedGlobalMode: unknown): PermissionModeDefaultMigrationPlan {
  const writeGlobal = migratedGlobalPermissionMode(storedGlobalMode);
  return {
    writeGlobal,
    sessionRowsTarget: writeGlobal ?? resolveCoworkPermissionMode(storedGlobalMode),
  };
}
