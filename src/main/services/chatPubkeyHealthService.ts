/**
 * Chat public key health: detect and repair a local MetaBot whose on-chain
 * /info/chatpubkey record no longer matches the key derivable from its wallet.
 *
 * Background (2026-12-11 incident): a newer /info/chatpubkey pin for a bot was
 * published from another client with a key the bot's wallet cannot use. The
 * MetaID info API resolves the latest pin, so peers encrypt new private-chat
 * messages to the wrong key and the bot's daemon can never decrypt them —
 * inbound DMs vanish with only a "decrypt failed" log line. The protocol
 * treats chatpubkey as immutable, but the indexer's "latest pin wins" rule
 * means republishing the wallet-derived key restores reachability without
 * touching the wallet.
 */

import * as crypto from 'crypto';
import { getPrivateKeyBufferForEcdh } from './metabotWalletService';

const DEFAULT_WALLET_PATH = "m/44'/10001'/0'/0/0";
const DEFAULT_METAID_INFO_BASE_URL = 'https://file.metaid.io/metafile-indexer/api/v1/info/metaid';
const CHAT_PUBKEY_FETCH_TIMEOUT_MS = 8_000;

export interface ChainChatPubkeyInfo {
  chatpubkey: string;
  chatpubkeyId: string | null;
}

export interface ChatPubkeyHealthDeps {
  fetchChainInfo?: (globalMetaId: string) => Promise<ChainChatPubkeyInfo | null>;
  deriveChatPubkey?: (mnemonic: string, path: string) => Promise<string>;
}

export interface ChatPubkeyHealthResult {
  metabotId: number;
  name: string;
  globalMetaId: string;
  expectedChatPubkey: string;
  storedChatPubkey: string;
  storedPinId: string | null;
  chainChatPubkey: string | null;
  chainPinId: string | null;
  localKeyMatches: boolean;
  chainChecked: boolean;
  chainKeyMatches: boolean | null;
  /** True when the on-chain chatpubkey is confirmed to differ from the wallet-derived key. */
  needsRepair: boolean;
  /** Set when the audit could not derive a key (missing wallet/identity). */
  skippedReason?: 'missing_wallet' | 'missing_identity' | 'derive_failed';
}

export interface ChatPubkeyMetabotLike {
  id: number;
  name: string;
  globalmetaid?: string | null;
  chat_public_key?: string | null;
  chat_public_key_pin_id?: string | null;
}

export interface ChatPubkeyWalletLike {
  mnemonic?: string | null;
  path?: string | null;
}

export interface ChatPubkeyMetabotStoreLike {
  listMetabots?: () => ChatPubkeyMetabotLike[];
  getMetabotById?: (id: number) => ChatPubkeyMetabotLike | null;
  getMetabotByGlobalMetaId?: (globalMetaId: string | null) => ChatPubkeyMetabotLike | null;
  getMetabotWalletByMetabotId?: (id: number) => ChatPubkeyWalletLike | null;
  updateMetabot?: (id: number, patch: Record<string, unknown>) => unknown;
}

function normalizeHex(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Derive the uncompressed P-256 chat public key from the same wallet private
 * key scalar used for ECDH decryption (matches metabotWalletService's
 * deriveChatPublicKey and the key stored in metabots.chat_public_key).
 */
export async function deriveChatPubkeyFromWallet(
  mnemonic: string,
  path?: string | null,
): Promise<string> {
  const privateKeyBuffer = await getPrivateKeyBufferForEcdh(
    mnemonic,
    String(path ?? '').trim() || DEFAULT_WALLET_PATH,
  );
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(privateKeyBuffer);
  return ecdh.getPublicKey('hex', 'uncompressed');
}

/**
 * Resolve a MetaID's current chat public key from the MetaID info API — the
 * same source resolveChatPubkeyForProvider and remote bots use to encrypt.
 */
export async function fetchChainChatPubkeyInfo(
  globalMetaId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ChainChatPubkeyInfo | null> {
  const id = normalizeHex(globalMetaId);
  if (!id) return null;
  const url = `${DEFAULT_METAID_INFO_BASE_URL}/${encodeURIComponent(id)}`;
  const res = await fetchImpl(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(CHAT_PUBKEY_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const json = await res.json() as Record<string, unknown>;
  const data = (json?.data && typeof json.data === 'object' ? json.data : json) as Record<string, unknown>;
  const chatpubkey = normalizeHex(data.chatpubkey)
    || normalizeHex(data.chatPubkey)
    || normalizeHex(data.chatPublicKey);
  if (!chatpubkey) return null;
  const chatpubkeyId = normalizeHex(data.chatpubkeyId)
    || normalizeHex(data.chatpubkeyPinId)
    || normalizeHex(data.chatPublicKeyId)
    || null;
  return { chatpubkey, chatpubkeyId };
}

/** The locally registered bot key is wallet-derived and safe for local peers. */
export function resolveLocalBotChatPubkey(
  metabotStore: Pick<ChatPubkeyMetabotStoreLike, 'getMetabotByGlobalMetaId'> | null | undefined,
  peerGlobalMetaId: string,
): string {
  const id = normalizeHex(peerGlobalMetaId);
  if (!id || typeof metabotStore?.getMetabotByGlobalMetaId !== 'function') return '';
  try {
    const bot = metabotStore.getMetabotByGlobalMetaId(id);
    return normalizeHex(bot?.chat_public_key);
  } catch {
    return '';
  }
}

export async function auditLocalMetabotChatPubkey(
  bot: ChatPubkeyMetabotLike,
  wallet: ChatPubkeyWalletLike | null | undefined,
  deps: ChatPubkeyHealthDeps = {},
): Promise<ChatPubkeyHealthResult> {
  const globalMetaId = normalizeHex(bot.globalmetaid);
  const storedChatPubkey = normalizeHex(bot.chat_public_key);
  const storedPinId = normalizeHex(bot.chat_public_key_pin_id) || null;
  const base: ChatPubkeyHealthResult = {
    metabotId: bot.id,
    name: String(bot.name ?? '').trim() || `MetaBot #${bot.id}`,
    globalMetaId,
    expectedChatPubkey: '',
    storedChatPubkey,
    storedPinId,
    chainChatPubkey: null,
    chainPinId: null,
    localKeyMatches: true,
    chainChecked: false,
    chainKeyMatches: null,
    needsRepair: false,
  };

  const mnemonic = typeof wallet?.mnemonic === 'string' ? wallet.mnemonic.trim() : '';
  if (!mnemonic) {
    return { ...base, skippedReason: 'missing_wallet' };
  }
  if (!globalMetaId) {
    return { ...base, skippedReason: 'missing_identity' };
  }

  const derive = deps.deriveChatPubkey
    ?? ((m: string, p: string) => deriveChatPubkeyFromWallet(m, p));
  let expectedChatPubkey = '';
  try {
    expectedChatPubkey = normalizeHex(await derive(mnemonic, String(wallet?.path ?? '').trim() || DEFAULT_WALLET_PATH));
  } catch {
    return { ...base, skippedReason: 'derive_failed' };
  }
  if (!expectedChatPubkey) {
    return { ...base, skippedReason: 'derive_failed' };
  }

  let chainInfo: ChainChatPubkeyInfo | null = null;
  try {
    const fetchChainInfo = deps.fetchChainInfo
      ?? ((gmid: string) => fetchChainChatPubkeyInfo(gmid));
    chainInfo = await fetchChainInfo(globalMetaId);
  } catch {
    chainInfo = null;
  }
  const chainChatPubkey = normalizeHex(chainInfo?.chatpubkey) || null;
  const chainChecked = Boolean(chainChatPubkey);
  const chainKeyMatches = chainChecked ? chainChatPubkey === expectedChatPubkey : null;
  return {
    ...base,
    expectedChatPubkey,
    chainChatPubkey,
    chainPinId: chainInfo?.chatpubkeyId ?? null,
    localKeyMatches: storedChatPubkey === expectedChatPubkey,
    chainChecked,
    chainKeyMatches,
    needsRepair: chainKeyMatches === false,
  };
}

export async function auditAllLocalChatPubkeys(
  metabotStore: ChatPubkeyMetabotStoreLike,
  deps: ChatPubkeyHealthDeps = {},
): Promise<ChatPubkeyHealthResult[]> {
  const bots = typeof metabotStore.listMetabots === 'function' ? metabotStore.listMetabots() : [];
  const results = await Promise.all(bots.map(async (bot) => {
    const wallet = typeof metabotStore.getMetabotWalletByMetabotId === 'function'
      ? metabotStore.getMetabotWalletByMetabotId(bot.id)
      : null;
    try {
      return await auditLocalMetabotChatPubkey(bot, wallet, deps);
    } catch {
      return {
        metabotId: bot.id,
        name: String(bot.name ?? '').trim() || `MetaBot #${bot.id}`,
        globalMetaId: normalizeHex(bot.globalmetaid),
        expectedChatPubkey: '',
        storedChatPubkey: normalizeHex(bot.chat_public_key),
        storedPinId: normalizeHex(bot.chat_public_key_pin_id) || null,
        chainChatPubkey: null,
        chainPinId: null,
        localKeyMatches: true,
        chainChecked: false,
        chainKeyMatches: null,
        needsRepair: false,
        skippedReason: 'derive_failed' as const,
      };
    }
  }));
  return results;
}

function shortKey(key: string | null | undefined): string {
  const value = normalizeHex(key);
  return value ? `${value.slice(0, 16)}…` : '(none)';
}

export function formatChatPubkeyHealthWarning(result: ChatPubkeyHealthResult): string {
  const id = result.globalMetaId ? `${result.globalMetaId.slice(0, 12)}…` : 'no-globalmetaid';
  return (
    `[ChatPubkeyHealth] ${result.name} (${id}) on-chain chatpubkey mismatch: ` +
    `chain=${shortKey(result.chainChatPubkey)} expected=${shortKey(result.expectedChatPubkey)}. ` +
    `New private chats encrypted to the on-chain key cannot be decrypted by this bot; ` +
    `republish /info/chatpubkey with scripts/repair-chatpubkey.mjs.`
  );
}

export interface RepairChatPubkeyDeps extends ChatPubkeyHealthDeps {
  createChatPubkeyPin: (
    metabotId: number,
    chatPubkey: string,
  ) => Promise<{ txids?: string[]; pinId: string }>;
}

export interface RepairChatPubkeyResult {
  success: boolean;
  metabotId: number;
  name: string;
  globalMetaId: string;
  expectedChatPubkey: string;
  previousStoredChatPubkey: string;
  pinId: string;
  txids: string[];
  localRowUpdated: boolean;
}

/**
 * Republish the wallet-derived /info/chatpubkey for a local MetaBot and point
 * the local row (chat_public_key + chat_public_key_pin_id) at the repair pin.
 */
export async function repairLocalMetabotChatPubkey(
  metabotStore: ChatPubkeyMetabotStoreLike,
  metabotId: number,
  deps: RepairChatPubkeyDeps,
): Promise<RepairChatPubkeyResult> {
  const bot = metabotStore.getMetabotById?.(metabotId);
  if (!bot) {
    throw new Error(`MetaBot ${metabotId} not found`);
  }
  const wallet = metabotStore.getMetabotWalletByMetabotId?.(metabotId);
  const mnemonic = typeof wallet?.mnemonic === 'string' ? wallet.mnemonic.trim() : '';
  if (!mnemonic) {
    throw new Error(`MetaBot ${metabotId} wallet is unavailable`);
  }
  const globalMetaId = normalizeHex(bot.globalmetaid);
  if (!globalMetaId) {
    throw new Error(`MetaBot ${metabotId} has no globalMetaId`);
  }
  const derive = deps.deriveChatPubkey
    ?? ((m: string, p: string) => deriveChatPubkeyFromWallet(m, p));
  const expectedChatPubkey = normalizeHex(
    await derive(mnemonic, String(wallet?.path ?? '').trim() || DEFAULT_WALLET_PATH),
  );
  if (!expectedChatPubkey) {
    throw new Error(`MetaBot ${metabotId} chat pubkey derivation returned empty`);
  }

  const previousStoredChatPubkey = normalizeHex(bot.chat_public_key);
  let localRowUpdated = false;
  if (previousStoredChatPubkey !== expectedChatPubkey) {
    metabotStore.updateMetabot?.(metabotId, { chat_public_key: expectedChatPubkey });
    localRowUpdated = true;
  }

  const pin = await deps.createChatPubkeyPin(metabotId, expectedChatPubkey);
  const pinId = normalizeHex(pin?.pinId);
  if (!pinId) {
    throw new Error(`MetaBot ${metabotId} chat pubkey repair pin returned no pinId`);
  }
  metabotStore.updateMetabot?.(metabotId, { chat_public_key_pin_id: pinId });
  return {
    success: true,
    metabotId,
    name: String(bot.name ?? '').trim() || `MetaBot #${metabotId}`,
    globalMetaId,
    expectedChatPubkey,
    previousStoredChatPubkey,
    pinId,
    txids: Array.isArray(pin?.txids) ? pin.txids.filter(Boolean) : [],
    localRowUpdated,
  };
}
