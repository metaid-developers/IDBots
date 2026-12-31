/**
 * The single MVC MCP02 FT policy boundary.
 *
 * SPACE, BTC/DOGE, MRC20 and NFT contracts do not use this module. It is only
 * for MVC-chain MCP02 fungible tokens.
 */
export const MVC_FT_V3_TOKEN_CODEHASH = 'f3bf58064d4a814149df16fea71d3f69c30460ee';
export const MVC_FT_V3_GENESIS_CODEHASH = '838a83f775adfed0a133229d91e76d843db8fee0';

export interface OfficialMvcFtV3TokenSpec {
  symbol: string;
  name: string;
  codeHash: string;
  genesis: string;
  decimals: number;
}

/**
 * Canonical official bridged MVC MCP02 FT v3 contracts on metaid.market.
 * Used for anti-spoofing `caVerified` checks instead of trusting bare symbols.
 */
export const OFFICIAL_MVC_FT_V3_TOKENS: readonly OfficialMvcFtV3TokenSpec[] = [
  {
    symbol: 'METAID',
    name: 'METAID (MVC FT v3)',
    codeHash: MVC_FT_V3_TOKEN_CODEHASH,
    genesis: 'dfbc332ba68f99f42ac66b3cf058acc17ef7847b',
    decimals: 8,
  },
  {
    symbol: 'MC',
    name: 'MC (MVC FT v3)',
    codeHash: MVC_FT_V3_TOKEN_CODEHASH,
    genesis: '871ce05289f5dc9f701bd3d4008c487a6d3e5008',
    decimals: 8,
  },
  {
    symbol: 'MBTC',
    name: 'mBTC (MVC FT v3)',
    codeHash: MVC_FT_V3_TOKEN_CODEHASH,
    genesis: 'b1ce7fc93d7c291b8ac489057d7bfbd126ed2480',
    decimals: 8,
  },
] as const;

export function isOfficialMvcFtV3Token(codeHash: unknown, genesis: unknown): boolean {
  const ch = normalizeMvcFtCodeHash(codeHash);
  const gen = normalizeMvcFtCodeHash(genesis);
  if (!ch || !gen) return false;
  return OFFICIAL_MVC_FT_V3_TOKENS.some((tok) => tok.codeHash === ch && tok.genesis === gen);
}

export function findOfficialMvcFtV3TokenBySymbol(symbol: unknown): OfficialMvcFtV3TokenSpec | undefined {
  const norm = String(symbol ?? '').trim().replace(/^\$+/, '').toUpperCase();
  if (!norm) return undefined;
  return OFFICIAL_MVC_FT_V3_TOKENS.find((tok) => tok.symbol === norm);
}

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
