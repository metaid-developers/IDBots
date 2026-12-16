/**
 * The single MVC MCP02 FT policy boundary.
 *
 * SPACE, BTC/DOGE, MRC20 and NFT contracts do not use this module. It is only
 * for MVC-chain MCP02 fungible tokens.
 */
export const MVC_FT_V3_TOKEN_CODEHASH = 'f3bf58064d4a814149df16fea71d3f69c30460ee';
export const MVC_FT_V3_GENESIS_CODEHASH = '838a83f775adfed0a133229d91e76d843db8fee0';

export const MVC_FT_V3_UPGRADE_ERROR =
  'MVC MCP02 FT v1/v2 is no longer supported. Upgrade the token to MCP02 FT v3. '
  + 'MVC MCP02 FT v1/v2 已停止支持，请将代币迁移至 MCP02 FT v3。';

export function normalizeMvcFtCodeHash(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

export function isMvcFtV3CodeHash(value: unknown): boolean {
  return normalizeMvcFtCodeHash(value) === MVC_FT_V3_TOKEN_CODEHASH;
}

export function assertMvcFtV3CodeHash(value: unknown, label = 'MVC FT codeHash'): string {
  const normalized = normalizeMvcFtCodeHash(value);
  if (normalized !== MVC_FT_V3_TOKEN_CODEHASH) {
    throw new Error(`${MVC_FT_V3_UPGRADE_ERROR} ${label}: ${normalized || '(missing)'}`);
  }
  return normalized;
}

export function assertMvcFtV3GenesisCodeHash(value: unknown, label = 'MVC FT genesis codeHash'): string {
  const normalized = normalizeMvcFtCodeHash(value);
  if (normalized !== MVC_FT_V3_GENESIS_CODEHASH) {
    throw new Error(`${MVC_FT_V3_UPGRADE_ERROR} ${label}: ${normalized || '(missing)'}`);
  }
  return normalized;
}

export function isMvcFtV3Asset(asset: { chain?: unknown; codeHash?: unknown; codehash?: unknown }): boolean {
  if (asset.chain !== undefined && normalizeMvcFtCodeHash(asset.chain) !== 'mvc') return false;
  return isMvcFtV3CodeHash(asset.codeHash ?? asset.codehash);
}

export function filterMvcFtV3Assets<T extends { chain?: unknown; codeHash?: unknown; codehash?: unknown }>(assets: readonly T[]): T[] {
  return assets.filter(isMvcFtV3Asset);
}
