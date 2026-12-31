import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mvc } = require('meta-contract');
const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { UserIdentityStore, isWatchOnlyUserIdentity } = require('../dist-electron/main/userIdentityStore.js');
const {
  buildWatchOnlyLoginChallenge, createWatchOnlyLoginSession, importWatchOnlyUserIdentity,
  resumeUserIdentitySetup, retryUserIdentitySubsidy, syncUserIdentityToChain, confirmDeferredUserIdentitySetup,
  updateUserIdentityName, updateUserIdentityAvatar,
} = require('../dist-electron/main/services/userIdentityService.js');
const { humanIdentitySigningAvailable } = require('../dist-electron/main/services/humanIdentityPinWriter.js');
const { runChainBackup } = require('../dist-electron/main/services/chainBackupService.js');
const { runChainBackupRestore } = require('../dist-electron/main/services/chainBackupRestoreService.js');
const { syncUserBotsToMobile } = require('../dist-electron/main/services/userBotsPinService.js');
const { convertToGlobalMetaId } = require('../dist-electron/main/services/globalMetaid.js');
const {
  buildExternalSignUri, parseExternalSignUri, parseExternalSignMessageResponse,
} = require('../dist-electron/main/security/externalSignerProtocol.js');
const {
  buildBotOwnerBindingExternalSignUri, buildVerifiedExternalOwnerBindingPayload,
  verifyOwnerBinding, signOwnerBinding,
} = require('../dist-electron/main/services/ownerBindingService.js');
const {
  encryptMnemonicAtRest, decryptMnemonicAtRest, tryDecryptMnemonicAtRest,
} = require('../dist-electron/main/security/mnemonicVault.js');
const {
  registerLocalSecretProvider, scanSecretEgressText,
} = require('../dist-electron/main/security/secretEgressGuard.js');

function externalSigner() {
  const key = new mvc.PrivateKey();
  const publicKey = key.toPublicKey().toString();
  const mvcAddress = key.toAddress().toString();
  const globalMetaId = convertToGlobalMetaId(mvcAddress);
  const sign = (message) => new mvc.Message(message).sign(key);
  return { publicKey, mvcAddress, globalMetaId, sign };
}

test('metalet-sign-v1 round-trips all actions, reserved characters and JSON responses', () => {
  for (const action of ['signMessage', 'signPsbt', 'signMvcTx']) {
    const request = {
      action, requestId: 'test/1', app: 'idbots-mobile', chain: 'mvc', summary: 'IDBots + 所有者',
      callback: 'idbots://login?next=a&state=b#done',
      ...(action === 'signMessage' ? { message: 'Sign: a+b & c\n' } : { payload: 'ab+/=' }),
    };
    const uri = buildExternalSignUri(request);
    assert.ok(uri.startsWith('metalet://sign?v=1&action='));
    assert.deepEqual(parseExternalSignUri(uri), { v: 1, ...request });
    assert.equal(parseExternalSignUri(uri + '&action=signMessage'), null);
    assert.equal(parseExternalSignUri(uri.replace('v=1', 'v=2')), null);
    assert.equal(parseExternalSignUri(uri.replace('metalet:', 'https:')), null);
  }
  const response = {
    v: 1, action: 'signMessage', requestId: '42', signedMessage: 'hello ', signature: 'ab+/=',
    ownerPublicKey: '02aa', ownerGlobalMetaId: 'idq1owner', mvcAddress: 'addr', algorithm: 'bitcoin-message',
  };
  assert.deepEqual(parseExternalSignMessageResponse(JSON.stringify(response)), response);
  assert.deepEqual(parseExternalSignMessageResponse({ ...response, extra: 'discard' }), response);
  for (const raw of ['{}', 'null', '{', { ...response, v: 2 }, { ...response, action: 'signPsbt' },
    { ...response, signature: '' }, { ...response, requestId: 42 }]) {
    assert.equal(parseExternalSignMessageResponse(raw), null);
  }
});

test('only the correct external owner can sign the exact normalized bot binding statement', async () => {
  const owner = externalSigner();
  const bot = externalSigner();
  const uri = buildBotOwnerBindingExternalSignUri({
    botGlobalMetaId: ' ' + bot.globalMetaId.toUpperCase(), botName: 'Twin', requestId: 'bind',
  });
  const { message, requestId } = parseExternalSignUri(uri);
  assert.equal(requestId, 'bind');
  assert.equal(message, 'metabot-owner-binding:' + bot.globalMetaId);
  const binding = {
    ownerGlobalMetaId: owner.globalMetaId, ownerPublicKey: owner.publicKey,
    botGlobalMetaId: bot.globalMetaId, signature: owner.sign(message),
  };
  const json = buildVerifiedExternalOwnerBindingPayload(binding);
  assert.equal(verifyOwnerBinding(json, bot.globalMetaId), true);
  assert.equal(JSON.parse(json).signedMessage, message);
  for (const patch of [
    { signature: bot.sign(message) }, { signature: binding.signature + '!' }, { signature: owner.sign('login') },
    { botGlobalMetaId: owner.globalMetaId }, { ownerGlobalMetaId: bot.globalMetaId }, { ownerPublicKey: bot.publicKey },
  ]) {
    assert.throws(() => buildVerifiedExternalOwnerBindingPayload({ ...binding, ...patch }), /signature/i);
  }
  await assert.rejects(signOwnerBinding({ mnemonic: '', globalmetaid: owner.globalMetaId }, bot.globalMetaId), /Watch-only/);
});

test('empty mnemonics survive the vault and contribute no egress fingerprints', (t) => {
  for (const transform of [encryptMnemonicAtRest, decryptMnemonicAtRest, tryDecryptMnemonicAtRest]) {
    assert.equal(transform(''), '');
  }
  t.after(() => registerLocalSecretProvider(null));
  registerLocalSecretProvider(() => ({ mnemonics: ['', '  ', '\t'] }));
  assert.deepEqual(scanSecretEgressText('Check this public owner profile.'), []);
  assert.deepEqual(scanSecretEgressText('metabot-owner-binding:' + externalSigner().globalMetaId), []);
  registerLocalSecretProvider(() => ({ mnemonics: ['', 'alpha beta gamma delta echo foxtrot'] }));
  assert.ok(scanSecretEgressText('alpha beta gamma delta').length > 0);
});

test('login challenges support mobile callbacks and cannot be replaced by public bindings or replayed', (t) => {
  const callback = 'idbots://login/complete';
  const challenge = buildWatchOnlyLoginChallenge({ app: 'idbots-mobile', requestId: 'nonce', callback });
  const parsed = parseExternalSignUri(challenge.uri);
  assert.equal(parsed.app, 'idbots-mobile');
  assert.equal(parsed.callback, callback);
  assert.equal(parsed.message, 'idbots-user-login:nonce');
  const session = createWatchOnlyLoginSession();
  const first = session.issue({ requestId: 'chosen-by-renderer' });
  assert.notEqual(first.requestId, 'chosen-by-renderer');
  const binding = session.issue({ subject: 'IDQ1BOT' });
  assert.equal(binding.message, 'metabot-owner-binding:idq1bot');
  const owner = externalSigner();
  const ownerProof = {
    v: 1, action: 'signMessage', ownerGlobalMetaId: owner.globalMetaId, ownerPublicKey: owner.publicKey,
    requestId: binding.requestId, signedMessage: binding.message, signature: owner.sign(binding.message),
  };
  assert.equal(session.consume(ownerProof), null);
  assert.deepEqual(session.consume(ownerProof, 'binding'), ownerProof);
  const login = session.issue();
  const response = {
    v: 1, action: 'signMessage', ownerGlobalMetaId: owner.globalMetaId, ownerPublicKey: owner.publicKey,
    signedMessage: login.message, signature: owner.sign(login.message),
  };
  assert.equal(session.consume({ ...response, requestId: first.requestId }), null);
  assert.equal(session.consume({ ...response, signedMessage: first.message }), null);
  assert.equal(session.consume({ ...response, signedMessage: binding.message, signature: owner.sign(binding.message) }), null);
  assert.deepEqual(session.consume(JSON.stringify(response)), response);
  assert.equal(session.consume(response), null);
  t.mock.timers.enable({ apis: ['Date'], now: 100 });
  const expired = session.issue();
  t.mock.timers.tick(6 * 60_000);
  assert.equal(session.consume({ ...response, signedMessage: expired.message, signature: owner.sign(expired.message) }), null);
});

async function testStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-watch-only-'));
  const sqlite = await SqliteStore.create(dir);
  t.after(() => {
    try { sqlite.close(); } catch { /* best effort */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* OS cleanup */ }
  });
  const db = sqlite.getDatabase();
  const store = new UserIdentityStore(db, sqlite.getSaveFunction());
  return { db, store, sqlite, dir };
}

function signLogin(owner) {
  const signedMessage = buildWatchOnlyLoginChallenge().message;
  return {
    globalMetaId: owner.globalMetaId, publicKey: owner.publicKey,
    signedMessage, signature: owner.sign(signedMessage),
  };
}

test('invalid login proofs are rejected before any profile lookup or SQLite write', async (t) => {
  const { store, db } = await testStore(t);
  const owner = externalSigner();
  const other = externalSigner();
  const input = signLogin(owner);
  let reads = 0;
  for (const patch of [
    { signature: other.sign(input.signedMessage) }, { signature: 'bad' }, { signedMessage: input.signedMessage + ' ' },
    { publicKey: other.publicKey }, { globalMetaId: other.globalMetaId }, { mvcAddress: other.mvcAddress },
    { publicKey: owner.publicKey + 'zz' }, { globalMetaId: 'invalid' },
  ]) {
    const result = await importWatchOnlyUserIdentity(store, { ...input, ...patch }, { fetchProfile: async () => { reads++; } });
    assert.equal(result.success, false);
    assert.equal(db.exec('SELECT count(*) FROM user_identity')[0].values[0][0], 0);
  }
  assert.equal(reads, 0);
});

test('watch-only import stores public data and a literal empty mnemonic, including after reopen', async (t) => {
  const { store, sqlite, db, dir } = await testStore(t);
  const owner = externalSigner();
  const reads = [];
  const result = await importWatchOnlyUserIdentity(store, { ...signLogin(owner), name: 'fallback' }, {
    fetchProfile: async (address) => {
      reads.push(address);
      return { name: 'Alice', chatpubkeyPinId: 'pin', raw: { chatpubkey: 'chat' } };
    },
  });
  assert.equal(result.success, true);
  assert.equal(result.profileSource, 'chain');
  assert.deepEqual(reads, [owner.mvcAddress]);
  assert.equal('mnemonic' in result, false);
  const identity = store.get();
  assert.equal(identity.name, 'Alice');
  assert.equal(identity.public_key, owner.publicKey);
  assert.equal(identity.mvc_address, owner.mvcAddress);
  assert.equal(identity.metaid, createHash('sha256').update(owner.mvcAddress).digest('hex'));
  assert.equal(identity.globalmetaid, owner.globalMetaId);
  assert.equal(identity.chat_public_key, 'chat');
  assert.equal(identity.mnemonic, '');
  assert.equal(identity.signer_mode, 'watch-only');
  assert.equal(isWatchOnlyUserIdentity(identity), true);
  assert.equal(humanIdentitySigningAvailable(store.getPublic()), false);
  assert.equal(db.exec('SELECT mnemonic FROM user_identity')[0].values[0][0], '');
  assert.equal((await importWatchOnlyUserIdentity(store, signLogin(externalSigner()))).error, 'USER_IDENTITY_EXISTS');
  sqlite.close();
  const reopened = await SqliteStore.create(dir);
  try {
    const saved = new UserIdentityStore(reopened.getDatabase(), reopened.getSaveFunction());
    assert.equal(saved.get().mnemonic, '');
    assert.equal(saved.getPublic().signer_mode, 'watch-only');
    assert.equal('mnemonic' in saved.getPublic(), false);
    assert.equal(saved.getMnemonicBestEffort(), '');
  } finally {
    reopened.close();
  }
});

test('offline watch-only login skips wallet setup and all local mnemonic operations fail before side effects', async (t) => {
  const { store } = await testStore(t);
  const owner = externalSigner();
  let writes = 0;
  const deps = {
    fetchProfile: async () => { throw new Error('offline'); },
    requestSubsidy: async () => { writes++; },
    createPin: async () => { writes++; },
  };
  const result = await importWatchOnlyUserIdentity(store, { ...signLogin(owner), name: 'Local', avatar: 'picture' }, deps);
  assert.equal(result.profileSource, 'local');
  assert.equal(result.identity.name, 'Local');
  assert.equal(await confirmDeferredUserIdentitySetup(store, deps), null);
  for (const outcome of [
    await resumeUserIdentitySetup(store, deps),
    await retryUserIdentitySubsidy(store, deps),
    await syncUserIdentityToChain(store, { includeProfileSteps: true }, deps),
    await updateUserIdentityName(store, { name: 'changed' }, deps),
    await updateUserIdentityAvatar(store, { avatar: null }, deps),
    await runChainBackup({ userStore: store }),
    await runChainBackupRestore({ userStore: store }),
    await syncUserBotsToMobile(store, {}, deps),
  ]) {
    assert.equal(outcome.success, false);
    assert.equal(outcome.error, 'Watch-only user identity has no local mnemonic on this device.');
  }
  assert.equal(writes, 0);
  assert.deepEqual(store.get(), result.identity);
  store.remove();
  store.insert({ ...result.identity, mnemonic: 'local test data' });
  assert.equal(store.getPublic().signer_mode, 'local-mnemonic');
  assert.equal(isWatchOnlyUserIdentity(store.get()), false);
  assert.equal(isWatchOnlyUserIdentity(null), false);
});

test('an in-flight local pin cannot modify a replacement watch-only account', async (t) => {
  const { store } = await testStore(t);
  const owner = externalSigner();
  store.insert({
    mnemonic: 'local test data', name: 'local', public_key: owner.publicKey,
    mvc_address: owner.mvcAddress, btc_address: '', doge_address: '', chat_public_key: 'chat',
    globalmetaid: owner.globalMetaId, metaid: 'local', subsidy_state: 'claimed',
  });
  let replacement;
  const result = await syncUserIdentityToChain(store, { includeProfileSteps: true }, {
    createPin: async () => {
      store.remove();
      replacement = await importWatchOnlyUserIdentity(store, signLogin(owner));
      return { txids: ['old-pin'] };
    },
    sleep: async () => {},
  });
  assert.equal(result.error, 'USER_IDENTITY_CHANGED');
  assert.equal(replacement.success, true);
  assert.deepEqual(store.get(), replacement.identity);
});

test('bot publishes only the verified owner pin, persisting both binding fields after broadcast', async (t) => {
  const { store } = await testStore(t);
  const owner = externalSigner();
  const bot = externalSigner();
  await importWatchOnlyUserIdentity(store, signLogin(owner));
  const identity = store.getPublic();
  const session = createWatchOnlyLoginSession();
  const { requestId, message } = session.issue({ subject: bot.globalMetaId });
  const proof = session.consume({
    v: 1, action: 'signMessage', requestId, ownerGlobalMetaId: owner.globalMetaId, ownerPublicKey: owner.publicKey,
    signedMessage: message, signature: owner.sign(message),
  }, 'binding');
  assert.ok(proof);
  const { syncMetaBotEditChangesToChain } = require('../dist-electron/main/services/metaidCore.js');
  const { updateMetaBotCore } = require('../dist-electron/main/services/metabotManageService.js');
  const writes = [];
  const pins = [];
  const botStore = {
    getMetabotById: () => ({ id: 7, globalmetaid: bot.globalMetaId, name: 'Bot', boss_global_metaid: null }),
    updateMetabot(id, patch) {
      writes.push({ id, patch });
      return { ...this.getMetabotById(), ...patch };
    },
  };
  const createPin = async (source, id, data) => {
    assert.equal(source, botStore);
    assert.equal(id, 7);
    assert.equal(writes.length, 0);
    pins.push(data);
    return { txids: ['tx1'] };
  };
  const publish = (response, runner = createPin) => syncMetaBotEditChangesToChain(
    botStore, { metabotId: 7, syncName: true, syncOwner: true, ownerBindingPayload: '' },
    { externalOwner: { identity, proof: response }, createPin: runner },
  );
  for (const patch of [
    { ownerGlobalMetaId: bot.globalMetaId }, { ownerPublicKey: bot.publicKey },
    { signedMessage: 'idbots-user-login:other' }, { signature: bot.sign(message) },
  ]) {
    assert.equal((await publish({ ...proof, ...patch })).success, false);
  }
  assert.equal((await publish(proof, async () => ({ txids: [] }))).success, false);
  const unsigned = await updateMetaBotCore(7, { boss_global_metaid: owner.globalMetaId }, {
    store: botStore, getOwnerGlobalMetaId: () => owner.globalMetaId,
    signOwnerBinding: async () => ({ error: 'External signature required' }),
  });
  assert.equal(unsigned.success, false);
  assert.equal(writes.length, 0);
  assert.equal(pins.length, 0);
  assert.deepEqual((await publish(proof)).syncedSteps, ['owner']);
  assert.equal(pins.length, 1);
  assert.equal(pins[0].path, '/info/owner');
  assert.equal(verifyOwnerBinding(pins[0].payload, bot.globalMetaId), true);
  assert.deepEqual(writes, [{ id: 7, patch: { boss_global_metaid: owner.globalMetaId, owner_binding_pinid: 'tx1i0' } }]);
});
