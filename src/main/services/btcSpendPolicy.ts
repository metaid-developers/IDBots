/**
 * BTC inscription-carrier & protected-asset policy — one source of truth shared
 * by every plain-BTC flow (UTXO list, max-transfer estimate, BTC send, multisig
 * PSBT). Mirrors Metalet's shipped rule and extends it with explicit protected
 * outpoint / asset metadata checks:
 *
 *   e266b9c — never SPEND a sub-1000-sat UTXO as plain BTC. A 546-sat output
 *             may be an MRC20 / BRC20 / Pin inscription carrier; spending it as
 *             fees destroys the asset it carries.
 *   b31d645 → 1b3f93a — the transfer-output floor sits at exactly 1000 sats:
 *             999 is refused, 1000 is spendable. 1b3f93a deliberately moved
 *             b31d645's `lte(1000)` down to `lt(1000)` so the send boundary
 *             matches the >=1000 spend filter instead of contradicting it.
 *
 * Protocol-mandated carrier outputs (inscription reveal, MRC20 reveal) are not
 * normal transfers and are deliberately outside this gate.
 */
export const BTC_MIN_SPENDABLE_SATS = 1000;

/** Bitcoin protocol P2PKH dust threshold below which a change output is unspendable. */
export const BTC_DUST_SATS = 546;

/** Canonical lowercase `txid:vout` key for matching BTC outpoints across APIs. */
export function getBtcOutpointKey(txId: string, outputIndex: number): string {
  return `${String(txId || '').trim().toLowerCase()}:${Number(outputIndex)}`;
}

/** True when a value may be spent or created as a plain BTC input/output. */
export function isBtcSpendableSats(value: number): boolean {
  return Number.isFinite(value) && value >= BTC_MIN_SPENDABLE_SATS;
}

/**
 * Detect inline inscription / MRC20 / BRC20 / Runes / unsafe flags returned by
 * UTXO indexers, even when the UTXO holds >= 1000 satoshis.
 */
export function hasProtectedBtcAssetMetadata(rawUtxo: Record<string, unknown> | null | undefined): boolean {
  if (!rawUtxo || typeof rawUtxo !== 'object') {
    return false;
  }
  if (rawUtxo.safe === false || rawUtxo.hasInscription === true || rawUtxo.isInscription === true) {
    return true;
  }
  const arrayKeys = ['inscriptions', 'mrc20s', 'brc20s', 'runes', 'ordinals', 'assets'];
  for (const key of arrayKeys) {
    const val = rawUtxo[key];
    if (Array.isArray(val) && val.length > 0) {
      return true;
    }
  }
  const countKeys = ['inscriptionCount', 'inscriptionsCount', 'mrc20Count', 'brc20Count', 'runesCount'];
  for (const key of countKeys) {
    const val = Number(rawUtxo[key]);
    if (Number.isFinite(val) && val > 0) {
      return true;
    }
  }
  return false;
}

/**
 * True only when a BTC UTXO is safe to spend as plain BTC:
 * 1. Meets the >= 1000 sat inscription-carrier floor.
 * 2. Has no inline inscription / MRC20 / BRC20 / Runes / unsafe metadata.
 * 3. Is not in the explicitly identified protected outpoint set (e.g. MRC20 UTXOs).
 */
export function isSafePlainBtcUtxo(
  utxo: { txId: string; outputIndex: number; satoshis: number },
  protectedOutpoints?: ReadonlySet<string>,
): boolean {
  if (!isBtcSpendableSats(utxo.satoshis)) {
    return false;
  }
  if (hasProtectedBtcAssetMetadata(utxo as Record<string, unknown>)) {
    return false;
  }
  if (protectedOutpoints && protectedOutpoints.has(getBtcOutpointKey(utxo.txId, utxo.outputIndex))) {
    return false;
  }
  return true;
}
