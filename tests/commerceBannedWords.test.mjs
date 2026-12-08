// Compliance red-line scan (REQ-E-04 / REQ-E-05): zero financial-return
// promise words across the promo pack components, both commerce MetaApps and
// the on-chain publish payloads; plus crypto-denominated pricing discipline in
// the two MetaApps' user-facing layers.
//
// V2.1 update: the personal-goods-shop gains the on-chain MRC-721 contract
// swap rail, whose ask is locked in SPACE (or an MVC FT) by the smart contract
// itself — the shop must render it verbatim, so `\bSPACE\b` and `priceSats`
// are legal there ONLY as part of the contract rail. The goods-market-
// thermometer stays 100% read-only and ME-denominated: full ban unchanged.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const commerceDir = path.join(repoRoot, 'src', 'renderer', 'components', 'commerce');
const shopDir = path.join(repoRoot, 'METAAPPs', 'personal-goods-shop');
const thermoDir = path.join(repoRoot, 'METAAPPs', 'goods-market-thermometer');
const payloadDir = path.join(repoRoot, 'docs', 'nft-commerce-loop', 'onchain-publish-payloads');

const BANNED = ['会涨', '暴涨', '早买早赚', '稳赚', '翻倍', '保本', '升值空间', '投资回报'];
const CRYPTO_PRICE_TOKENS = [/\bSPACE\b/, /\bBTC\b/, /priceSats/, /price_sats/];
// Shop contract rail (V2.1): the on-chain ask renders in SPACE sats verbatim,
// so these two tokens are legal there; BTC and price_sats stay banned.
const CONTRACT_RAIL_ALLOWED = [/\bSPACE\b/, /priceSats/];

function listFiles(dir, exts) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, exts));
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

test('banned compliance words: zero hits in commerce components, MetaApps and payloads', () => {
  const targets = [
    ...listFiles(commerceDir, ['.ts', '.tsx']),
    ...listFiles(shopDir, ['.html', '.css', '.js', '.json', '.md']),
    ...listFiles(thermoDir, ['.html', '.css', '.js', '.json', '.md']),
    ...listFiles(payloadDir, ['.md']),
  ];
  assert.ok(targets.length >= 12, `expected a real scan surface, got ${targets.length} files`);
  const hits = [];
  for (const file of targets) {
    const text = fs.readFileSync(file, 'utf8');
    for (const word of BANNED) {
      if (text.includes(word)) hits.push(`${path.relative(repoRoot, file)}: ${word}`);
    }
  }
  assert.deepEqual(hits, [], `banned words found:\n${hits.join('\n')}`);
});

test('crypto pricing tokens: shop allows only the contract-rail SPACE ask, thermometer fully banned', () => {
  const scan = (dir) => {
    const hits = [];
    for (const file of listFiles(dir, ['.html', '.css', '.js', '.json'])) {
      const text = fs.readFileSync(file, 'utf8');
      for (const token of CRYPTO_PRICE_TOKENS) {
        if (token.test(text)) {
          if (dir === shopDir && CONTRACT_RAIL_ALLOWED.some((allowed) => allowed.source === token.source)) continue;
          hits.push(`${path.relative(repoRoot, file)}: ${token}`);
        }
      }
    }
    return hits;
  };
  assert.deepEqual(scan(thermoDir), [], `crypto pricing tokens found in thermometer:\n${scan(thermoDir).join('\n')}`);
  // Shop: non-rail tokens (BTC, price_sats) must still be absent, and the
  // contract rail must actually exist to justify the exemption.
  const shopJs = fs.readFileSync(path.join(shopDir, 'app.js'), 'utf8');
  const shopConfig = fs.readFileSync(path.join(shopDir, 'shop-config.json'), 'utf8');
  for (const token of CRYPTO_PRICE_TOKENS.filter((t) => !CONTRACT_RAIL_ALLOWED.some((allowed) => allowed.source === t.source))) {
    assert.ok(!token.test(shopJs), `banned token ${token} still present in shop app.js`);
    assert.ok(!token.test(shopConfig), `banned token ${token} still present in shop shop-config.json`);
  }
  assert.match(shopJs, /formatContractAsk/);
  assert.match(shopConfig, /"contract"\s*:\s*\{/);
});

test('promo templates keep the compliant angles (upgrade / AI-runs-shop / provenance)', () => {
  const i18n = fs.readFileSync(path.join(commerceDir, 'commercePromoI18n.ts'), 'utf8');
  for (const required of ['免费 1:1 升级', '24 小时自动接单', '上链后删不掉、抄不走', 'free, into AI-internet digital goods']) {
    assert.ok(i18n.includes(required), `missing compliant angle: ${required}`);
  }
});
