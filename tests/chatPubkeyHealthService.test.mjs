import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const {
  deriveChatPubkeyFromWallet,
  fetchChainChatPubkeyInfo,
  auditLocalMetabotChatPubkey,
  auditAllLocalChatPubkeys,
  resolveLocalBotChatPubkey,
  formatChatPubkeyHealthWarning,
  repairLocalMetabotChatPubkey,
} = await import('../dist-electron/main/services/chatPubkeyHealthService.js');
const { getPrivateKeyBufferForEcdh } = await import(
  '../dist-electron/main/services/metabotWalletService.js'
);
const { computeEcdhSharedSecretSha256, ecdhDecrypt, ecdhEncrypt } = await import(
  '../dist-electron/main/services/metaWebCrypto.js'
);

const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const TEST_PATH = "m/44'/10001'/0'/0/0";
const BOT = {
  id: 1,
  name: 'AI_Sunny',
  globalmetaid: 'idq14hmv23j5fnlx4ccnmvlyldjd38xjsechzwg9xz',
  chat_public_key: '',
  chat_public_key_pin_id: 'edd4da843aeaa3eaa38fcfe7bcc17ac4e0bced5df5d3a669b0b08d102990713ci0',
};
const WALLET = { mnemonic: TEST_MNEMONIC, path: TEST_PATH };

test('deriveChatPubkeyFromWallet derives the key that actually decrypts peer messages', async () => {
  const derived = await deriveChatPubkeyFromWallet(TEST_MNEMONIC, TEST_PATH);
  assert.match(derived, /^04[0-9a-f]{128}$/);
  assert.equal(await deriveChatPubkeyFromWallet(TEST_MNEMONIC, TEST_PATH), derived);

  const peer = crypto.createECDH('prime256v1');
  peer.generateKeys();
  const peerPubkey = peer.getPublicKey('hex', 'uncompressed');
  const ciphertext = ecdhEncrypt(
    'hello from a peer',
    computeEcdhSharedSecretSha256(peer.getPrivateKey(), derived),
  );
  const walletPriv = await getPrivateKeyBufferForEcdh(TEST_MNEMONIC, TEST_PATH);
  assert.equal(
    ecdhDecrypt(ciphertext, computeEcdhSharedSecretSha256(walletPriv, peerPubkey)),
    'hello from a peer',
  );
});

test('auditLocalMetabotChatPubkey reports ok when chain chatpubkey matches wallet-derived key', async () => {
  const expected = await deriveChatPubkeyFromWallet(TEST_MNEMONIC, TEST_PATH);
  const result = await auditLocalMetabotChatPubkey(
    { ...BOT, chat_public_key: expected },
    WALLET,
    { fetchChainInfo: async () => ({ chatpubkey: expected, chatpubkeyId: 'pin-ok' }) },
  );
  assert.equal(result.needsRepair, false);
  assert.equal(result.localKeyMatches, true);
  assert.equal(result.chainChecked, true);
  assert.equal(result.chainKeyMatches, true);
  assert.equal(result.chainPinId, 'pin-ok');
});

test('auditLocalMetabotChatPubkey flags the 2026-12-11 rogue chatpubkey overwrite', async () => {
  const expected = await deriveChatPubkeyFromWallet(TEST_MNEMONIC, TEST_PATH);
  const rogue = '04' + 'a'.repeat(128);
  const result = await auditLocalMetabotChatPubkey(
    { ...BOT, chat_public_key: expected },
    WALLET,
    { fetchChainInfo: async () => ({ chatpubkey: rogue, chatpubkeyId: 'rogue-pin' }) },
  );
  assert.equal(result.needsRepair, true);
  assert.equal(result.expectedChatPubkey, expected);
  assert.equal(result.chainChatPubkey, rogue);
  assert.equal(result.chainKeyMatches, false);
  assert.equal(result.localKeyMatches, true);

  const warning = formatChatPubkeyHealthWarning(result);
  assert.match(warning, /AI_Sunny/);
  assert.match(warning, /on-chain chatpubkey mismatch/);
  assert.match(warning, /repair-chatpubkey\.mjs/);
  assert.doesNotMatch(warning, new RegExp(expected));
});

test('auditLocalMetabotChatPubkey distinguishes local-only mismatch and unreachable chain info', async () => {
  const expected = await deriveChatPubkeyFromWallet(TEST_MNEMONIC, TEST_PATH);
  const localMismatch = await auditLocalMetabotChatPubkey(
    { ...BOT, chat_public_key: '04' + 'b'.repeat(128) },
    WALLET,
    { fetchChainInfo: async () => ({ chatpubkey: expected, chatpubkeyId: 'pin-ok' }) },
  );
  assert.equal(localMismatch.localKeyMatches, false);
  assert.equal(localMismatch.needsRepair, false);

  const unavailable = await auditLocalMetabotChatPubkey(
    { ...BOT, chat_public_key: expected },
    WALLET,
    { fetchChainInfo: async () => { throw new Error('info API timeout'); } },
  );
  assert.equal(unavailable.chainChecked, false);
  assert.equal(unavailable.chainKeyMatches, null);
  assert.equal(unavailable.needsRepair, false);
});

test('auditLocalMetabotChatPubkey skips bots without a wallet mnemonic', async () => {
  const result = await auditLocalMetabotChatPubkey({ ...BOT, chat_public_key: '04' + 'c'.repeat(128) }, null);
  assert.equal(result.skippedReason, 'missing_wallet');
  assert.equal(result.needsRepair, false);
});

test('auditAllLocalChatPubkeys audits every local bot in parallel and isolates failures', async () => {
  const expected = await deriveChatPubkeyFromWallet(TEST_MNEMONIC, TEST_PATH);
  const bots = [
    { ...BOT, chat_public_key: expected },
    { id: 2, name: 'Broken', globalmetaid: 'idq1broken', chat_public_key: expected },
  ];
  const results = await auditAllLocalChatPubkeys(
    {
      listMetabots: () => bots,
      getMetabotWalletByMetabotId: (id) => (id === 1 ? WALLET : null),
    },
    {
      fetchChainInfo: async (gmid) => ({
        chatpubkey: gmid === BOT.globalmetaid ? expected : '04' + 'd'.repeat(128),
        chatpubkeyId: 'pin',
      }),
    },
  );
  assert.equal(results.length, 2);
  assert.equal(results[0].needsRepair, false);
  assert.equal(results[1].skippedReason, 'missing_wallet');
});

test('resolveLocalBotChatPubkey prefers the wallet-derived local bot key', () => {
  const store = {
    getMetabotByGlobalMetaId: (id) => (id === BOT.globalmetaid ? { ...BOT, chat_public_key: 'local-key' } : null),
  };
  assert.equal(resolveLocalBotChatPubkey(store, BOT.globalmetaid), 'local-key');
  assert.equal(resolveLocalBotChatPubkey(store, 'idq1remote'), '');
  assert.equal(resolveLocalBotChatPubkey({ getMetabotByGlobalMetaId: () => { throw new Error('db'); } }, BOT.globalmetaid), '');
});

test('repairLocalMetabotChatPubkey republishes the wallet-derived key and updates the local row', async () => {
  const expected = await deriveChatPubkeyFromWallet(TEST_MNEMONIC, TEST_PATH);
  const updates = [];
  let publishedPayload = null;
  const store = {
    getMetabotById: (id) => (id === BOT.id ? { ...BOT, chat_public_key: '04' + 'e'.repeat(128) } : null),
    getMetabotWalletByMetabotId: (id) => (id === BOT.id ? WALLET : null),
    updateMetabot: (id, patch) => { updates.push({ id, patch }); },
  };
  const result = await repairLocalMetabotChatPubkey(store, BOT.id, {
    createChatPubkeyPin: async (metabotId, chatPubkey) => {
      publishedPayload = { metabotId, chatPubkey };
      return { txids: ['tx-repair'], pinId: 'tx-repairi0' };
    },
  });
  assert.deepEqual(publishedPayload, { metabotId: BOT.id, chatPubkey: expected });
  assert.equal(result.success, true);
  assert.equal(result.pinId, 'tx-repairi0');
  assert.equal(result.localRowUpdated, true);
  assert.deepEqual(updates, [
    { id: BOT.id, patch: { chat_public_key: expected } },
    { id: BOT.id, patch: { chat_public_key_pin_id: 'tx-repairi0' } },
  ]);
});

test('fetchChainChatPubkeyInfo parses the indexer info payload', async () => {
  const expected = '04' + 'f'.repeat(128);
  const info = await fetchChainChatPubkeyInfo(BOT.globalmetaid, async (url) => {
    assert.match(String(url), /\/api\/v1\/info\/metaid\/idq14hmv23j5fnlx4ccnmvlyldjd38xjsechzwg9xz$/);
    return {
      ok: true,
      json: async () => ({ code: 1, data: { chatpubkey: expected, chatpubkeyId: 'info-pin' } }),
    };
  });
  assert.deepEqual(info, { chatpubkey: expected, chatpubkeyId: 'info-pin' });

  const missing = await fetchChainChatPubkeyInfo(BOT.globalmetaid, async () => ({ ok: false }));
  assert.equal(missing, null);
});
