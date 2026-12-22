import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach } from 'node:test';

const require = Module.createRequire(import.meta.url);
const { buildPostBuzzAgentTools, formatBuzzResult } = require('../dist-electron/main/libs/postBuzzAgentTools.js');
const { wrapUploadWithGate } = require('../dist-electron/main/libs/chainUploadGate.js');

const SESSION_ID = 'sess-buzz-1';
const METABOT_ID = 42;

const SAMPLE_PIN_RESULT = { txids: ['tx-buzz-1'], pinId: 'tx-buzz-1i0', totalCost: 1234 };

const pendingDirs = [];
afterEach(() => {
  for (const dir of pendingDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort Windows cleanup */ }
  }
});

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  pendingDirs.push(dir);
  return dir;
}

function makeFixtureFile(name = 'note.txt', contents = 'hello') {
  const dir = makeTempDir('post-buzz-test-');
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, contents);
  return filePath;
}

function makeHarness(overrides = {}) {
  const calls = { createPin: [], upload: [], resolve: [] };
  const createPin = async (metabotId, metaidData, options) => {
    calls.createPin.push({ metabotId, metaidData, options });
    if (overrides.createPinError) throw overrides.createPinError;
    return overrides.pinResult ?? SAMPLE_PIN_RESULT;
  };
  const uploadFile0 = async (params) => {
    calls.upload.push(params);
    if (overrides.uploadError) throw overrides.uploadError;
    return overrides.uploadResult ?? { metafileUri: 'metafile://uploadedi0.txt' };
  };
  const resolveMetabotId = (sessionId) => {
    calls.resolve.push(sessionId);
    // Honor an explicit `metabotId` override (including undefined/null); only
    // fall back to the default when the harness did not specify one.
    return 'metabotId' in overrides ? overrides.metabotId : METABOT_ID;
  };
  // Mirror the host wiring: the raw upload goes through the shared gate
  // wrapper (coworkRunner passes exactly this to the tool builders).
  const gate = {
    getWorkspaceDir: () => overrides.workspaceDir,
    confirmExternalUpload: overrides.confirmExternalUpload,
  };
  const uploadFile = wrapUploadWithGate(uploadFile0, gate);
  const tools = buildPostBuzzAgentTools({
    tool: (name, description, schema, handler) => ({ name, description, handler }),
    createPin,
    uploadFile,
    sessionId: SESSION_ID,
    resolveMetabotId,
  });
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  return { calls, byName };
}

test('attachments outside the workspace are blocked when the owner declines', async () => {
  const secret = makeFixtureFile('id_rsa', 'secret');
  const { calls, byName } = makeHarness({
    workspaceDir: makeTempDir('buzz-workspace-'),
    confirmExternalUpload: async () => false,
  });
  const result = await byName.post_buzz.handler({ content: 'hello', attachments: [secret] });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Buzz post failed: Owner declined to upload a file outside the session workspace: /);
  assert.equal(calls.upload.length, 0);
  assert.equal(calls.createPin.length, 0);
});

test('builds a single post_buzz tool', () => {
  const { byName } = makeHarness();
  assert.ok(byName.post_buzz);
  assert.equal(Object.keys(byName).length, 1);
});

test('posts a text-only buzz with the simplebuzz 7-tuple', async () => {
  const { calls, byName } = makeHarness();
  const result = await byName.post_buzz.handler({ content: 'hello metaweb' });
  assert.deepEqual(calls.resolve, [SESSION_ID]);
  assert.equal(calls.upload.length, 0);
  assert.equal(calls.createPin.length, 1);
  const call = calls.createPin[0];
  assert.equal(call.metabotId, METABOT_ID);
  assert.deepEqual(call.metaidData, {
    operation: 'create',
    path: '/protocols/simplebuzz',
    encryption: '0',
    version: '1.0',
    contentType: 'application/json',
    payload: JSON.stringify({
      content: 'hello metaweb',
      contentType: 'text/plain;utf-8',
      attachments: [],
      quotePin: '',
    }),
  });
  assert.deepEqual(call.options, { network: 'mvc', origin: 'tool:post_buzz' });
  const text = result.content[0].text;
  assert.equal(result.isError, undefined);
  assert.match(text, /Buzz posted on-chain\./);
  assert.match(text, /pinId: tx-buzz-1i0/);
  assert.match(text, /txids: tx-buzz-1/);
  assert.match(text, /cost: 1234 sats/);
  assert.match(text, /view link: \[pin:\/\/tx-buzz-1i0\]\(pin:\/\/tx-buzz-1i0\)/);
  assert.doesNotMatch(text, /openagentinternet|metaid\.io/);
  assert.doesNotMatch(text, /attachment:/);
});

test('uploads a local attachment and passes metafile:// URIs through untouched', async () => {
  const fixture = makeFixtureFile();
  const { calls, byName } = makeHarness();
  const result = await byName.post_buzz.handler({
    content: 'with attachments',
    attachments: [fixture, 'METAFILE://existingi0.png'],
  });
  assert.equal(calls.upload.length, 1);
  assert.deepEqual(calls.upload[0], { metabotId: METABOT_ID, filePath: fixture, network: 'mvc' });
  const payload = JSON.parse(calls.createPin[0].metaidData.payload);
  // Case-insensitive metafile:// detection passes the URI through as-is.
  assert.deepEqual(payload.attachments, ['metafile://uploadedi0.txt', 'METAFILE://existingi0.png']);
  const text = result.content[0].text;
  assert.match(text, /attachment: metafile:\/\/uploadedi0\.txt/);
  assert.match(text, /attachment: METAFILE:\/\/existingi0\.png/);
});

test('uploads doge-network attachments on mvc while writing the buzz on doge', async () => {
  const fixture = makeFixtureFile();
  const { calls, byName } = makeHarness();
  await byName.post_buzz.handler({ content: 'doge buzz', attachments: [fixture], network: 'doge' });
  assert.equal(calls.upload[0].network, 'mvc');
  assert.deepEqual(calls.createPin[0].options, { network: 'doge', origin: 'tool:post_buzz' });
});

test('forwards content_type and quote_pin into the buzz payload', async () => {
  const { calls, byName } = makeHarness();
  await byName.post_buzz.handler({
    content: '# dev journal',
    content_type: 'text/markdown',
    quote_pin: 'quotedPinIdi0',
  });
  const payload = JSON.parse(calls.createPin[0].metaidData.payload);
  assert.equal(payload.contentType, 'text/markdown');
  assert.equal(payload.quotePin, 'quotedPinIdi0');
});

test('rejects empty content before resolving the metabotId', async () => {
  const { calls, byName } = makeHarness();
  const result = await byName.post_buzz.handler({ content: '   ' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /content/);
  assert.equal(calls.resolve.length, 0);
  assert.equal(calls.createPin.length, 0);
});

test('errors when no MetaBot owns the session', async () => {
  const { calls, byName } = makeHarness({ metabotId: undefined });
  const result = await byName.post_buzz.handler({ content: 'hello' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /which MetaBot owns this session/);
  assert.equal(calls.createPin.length, 0);
});

test('rejects a relative attachment path', async () => {
  const { calls, byName } = makeHarness();
  const result = await byName.post_buzz.handler({ content: 'x', attachments: ['relative/pic.png'] });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /ABSOLUTE local file paths/);
  assert.match(result.content[0].text, /relative\/pic\.png/);
  assert.equal(calls.upload.length, 0);
  assert.equal(calls.createPin.length, 0);
});

test('rejects a missing attachment file', async () => {
  const { calls, byName } = makeHarness();
  const result = await byName.post_buzz.handler({ content: 'x', attachments: ['/abs/missing.png'] });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /attachment file not found: \/abs\/missing\.png/);
  assert.equal(calls.upload.length, 0);
});

test('errors when the upload result has no metafileUri', async () => {
  const fixture = makeFixtureFile();
  const { calls, byName } = makeHarness({ uploadResult: { success: true } });
  const result = await byName.post_buzz.handler({ content: 'x', attachments: [fixture] });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /metafile URI/);
  assert.equal(calls.createPin.length, 0);
});

test('surfaces upload failures without posting the buzz', async () => {
  const fixture = makeFixtureFile();
  const { calls, byName } = makeHarness({ uploadError: new Error('sponsor balance low') });
  const result = await byName.post_buzz.handler({ content: 'x', attachments: [fixture] });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Buzz post failed: sponsor balance low/);
  assert.equal(calls.createPin.length, 0);
});

test('surfaces createPin failures as an error result without throwing', async () => {
  const { byName } = makeHarness({ createPinError: new Error('not enough balance') });
  const result = await byName.post_buzz.handler({ content: 'hello' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Buzz post failed: not enough balance/);
});

test('formatBuzzResult lists txids, cost, attachments, and the public link', () => {
  const text = formatBuzzResult({
    pinId: 'abci0',
    txids: ['tx-1', 'tx-2'],
    totalCost: 546,
    attachments: ['metafile://ai0.png'],
  });
  assert.match(text, /pinId: abci0/);
  assert.match(text, /txids: tx-1, tx-2/);
  assert.match(text, /cost: 546 sats/);
  assert.match(text, /attachment: metafile:\/\/ai0\.png/);
  assert.match(text, /view link: \[pin:\/\/abci0\]\(pin:\/\/abci0\)/);

  const minimal = formatBuzzResult({ pinId: '', txids: [], totalCost: 0, attachments: [] });
  assert.equal(minimal, 'Buzz posted on-chain.\n- cost: 0 sats');
});

test('post_buzz receipt surfaces the fee channel for sponsored and fallback writes', async () => {
  const sponsored = makeHarness({
    pinResult: {
      ...SAMPLE_PIN_RESULT,
      feeAssist: { attempted: true, used: true, mode: 'mvc_sponsor_v2', stage: 'done', orderId: 'order-9' },
    },
  });
  const ok = await sponsored.byName.post_buzz.handler({ content: 'hi' });
  assert.match(ok.content[0].text, /sponsor: applied \(MVC fee sponsor covered this write, order order-9\)/);

  const fellBack = makeHarness({
    pinResult: {
      ...SAMPLE_PIN_RESULT,
      feeAssist: {
        attempted: true,
        used: false,
        mode: 'self_paid',
        reason: 'commit_failed',
        stage: 'commit',
        orderId: 'order-8',
        commitOrderOutcome: 'failed',
      },
    },
  });
  const fb = await fellBack.byName.post_buzz.handler({ content: 'hi' });
  assert.match(
    fb.content[0].text,
    /sponsor: unavailable, fell back to the bot's own wallet \(reason: commit_failed at commit, order order-8: failed\)/,
  );
  assert.match(
    fb.content[0].text,
    /WARN sponsor_fallback: true \(reason=commit_failed stage=commit order=order-8 outcome=failed\)/,
  );

  // Plain self-paid write (no sponsor involvement): receipt stays unchanged.
  const plain = makeHarness();
  const p = await plain.byName.post_buzz.handler({ content: 'hi' });
  assert.doesNotMatch(p.content[0].text, /sponsor:/);
});

test('post_buzz failure receipts carry the structured fee-assist suffix when both channels failed', async () => {
  const bothFailed = new Error(
    'Sponsored MVC createPin fell back to self-paid (sponsor commit_failed at commit) but the self-paid broadcast failed: MetaBot balance is insufficient for this chain write.',
  );
  bothFailed.code = 'mvc_selfpaid_fallback_failed';
  bothFailed.data = {
    feeAssist: {
      attempted: true,
      used: false,
      mode: 'self_paid',
      reason: 'commit_failed',
      stage: 'commit',
      orderId: 'order-7',
      selfPaidError: 'MetaBot balance is insufficient for this chain write.',
    },
  };
  const { byName } = makeHarness({ createPinError: bothFailed });
  const result = await byName.post_buzz.handler({ content: 'hi' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Buzz post failed: Sponsored MVC createPin fell back to self-paid/);
  assert.match(
    result.content[0].text,
    /\[fee assist: code=mvc_selfpaid_fallback_failed; sponsor=commit_failed@commit; order=order-7; selfpay_error=MetaBot balance is insufficient for this chain write\.\]/,
  );
});
