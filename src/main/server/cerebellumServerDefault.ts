import {
  CEREBELLUM_FREE_MODEL,
  CEREBELLUM_FREE_PROVIDER,
  CEREBELLUM_FREE_RELAY_BASE_URL,
} from '../libs/cerebellumConfig';

export const SERVER_CEREBELLUM_DEFAULT_MIGRATION_VERSION = 1;

type AppConfigRow = Record<string, unknown>;

function cerebellumObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Server tenants never run the renderer's one-time free-default migration.
 * Apply that same flip here, but only for an absent/untouched legacy config:
 * any explicit user or operator choice passes through untouched.
 */
export function applyServerCerebellumDefault(config: AppConfigRow): AppConfigRow | null {
  const currentVersion = typeof config.cerebellumFreeDefaultMigrationVersion === 'number'
    ? config.cerebellumFreeDefaultMigrationVersion
    : 0;
  if (currentVersion >= SERVER_CEREBELLUM_DEFAULT_MIGRATION_VERSION) {
    return null;
  }
  const cerebellum = cerebellumObject(config.cerebellum);
  const apiKey = typeof cerebellum?.apiKey === 'string' ? cerebellum.apiKey : '';
  const isUntouchedLegacyDefault = !cerebellum
    || (cerebellum.enabled === false
      && cerebellum.provider === 'typesafe-jev'
      && !apiKey.trim());
  if (!isUntouchedLegacyDefault) {
    return null;
  }
  return {
    ...config,
    cerebellum: {
      enabled: true,
      provider: CEREBELLUM_FREE_PROVIDER,
      apiKey: '',
      baseUrl: CEREBELLUM_FREE_RELAY_BASE_URL,
      model: CEREBELLUM_FREE_MODEL,
    },
    cerebellumFreeDefaultMigrationVersion: SERVER_CEREBELLUM_DEFAULT_MIGRATION_VERSION,
  };
}
