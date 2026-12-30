import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mvc } = require('meta-contract');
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
