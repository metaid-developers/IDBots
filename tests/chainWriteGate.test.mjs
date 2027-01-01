// Chain-write gate for isolated data directories (WTL batch 3, sub-project H6).
//
// 2026-12-01 incident: a verification instance launched with an isolated data
// directory (IDBOTS_USER_DATA_PATH / IDBOTS_APP_DATA_PATH override) used its
// funded wallet to create a real Twin identity on-chain — six real pins
// broadcast from what is by construction a verification sandbox. Every real
// signing exit in the main process was reachable from an isolated instance.
//
// The gate (src/main/libs/runtimeDataPaths.ts) flips the default for isolated
// instances: real chain writes (any tx/broadcast POST) are refused unless the
// operator sets IDBOTS_ALLOW_CHAIN_WRITES=1. Instances on the default data
// directory keep the exact previous behavior, and read-only chain access
// (balances, quotes, indexer reads, draft tx builds) is never touched — the
// gate lives exclusively inside the broadcast helpers.
//
// This suite asserts:
//  1. the gate predicates (unit);
//  2. COVERAGE: every file in src/main that hits a tx/broadcast endpoint
//     invokes assertChainWriteAllowed — fail-closed against future broadcast
//     exits that forget the gate (the enumeration is the no-gap proof);
//  3. end-to-end refusals, opt-in, and read-path invariants (integration).

import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Module, { createRequire } from 'node:module'

const ROOT = path.resolve(import.meta.dirname, '..')
const SRC_MAIN = path.join(ROOT, 'src', 'main')

/** Every file under src/main that POSTs to a tx/broadcast endpoint (as of ce4993b51). */
const EXPECTED_BROADCAST_EXIT_FILES = [
  'libs/btcApi.ts',
  'libs/createPinWorker.ts',
  'libs/dogeApi.ts',
  'libs/opcatInscribe.ts',
  'libs/transferMvcWorker.ts',
  'services/ftCommerceGatewayRoutes.ts',
  'services/metaidApi.ts',
  'services/mrc20Service.ts',
  'services/mrc721ContractSwapService.ts',
  'services/mrc721Service.ts',
  'services/mvcFtIssueService.ts',
  'services/mvcFtService.ts',
  'services/mvcNftService.ts',
  'services/mvcTokenSellService.ts',
  'services/paybuzzService.ts',
  'services/transferService.ts',
]

/** Broadcast exits invoke the gate themselves; spawnCreatePinWorker adds the fast-fail layer. */
const EXPECTED_GATE_IMPORTER_FILES = [
  ...EXPECTED_BROADCAST_EXIT_FILES,
  'services/metaidCore.ts',
  // 2026-12-16 review gap: ABS-mediated broadcast exits — the sponsor pre/commit
  // and the chunked-upload workers hand ABS signed transactions or reserve
  // sponsor orders/balances, so they are real chain writes without touching a
  // /tx/broadcast helper.
  'services/mvcSponsorCreatePin.ts',
  'services/mvcSponsorUpload.ts',
  'services/mvcSponsorChunkedUpload.ts',
  'libs/uploadLargeFileWorker.ts',
  // Subsidy faucet & buffer-based chunked multipart preflight exits.
  'services/mvcSubsidyService.ts',
  'services/metaFileUploadService.ts',
  // Sign-only exit: the WO-06A local sign-inputs RPC returns broadcastable
  // signatures without POSTing itself, so it passes the gate too.
  'services/mvcInputSigner.ts',
  // BTC MRC-20 & ID-Coin market PSBT signer/submitter (metaid.market/mrc20 & /idcoin).
  'services/mrc20MarketService.ts',
  // MVC Orderbook V3 DEX prepare/sign/finalize broadcast path (metaid.market/book).
  'services/mvcOrderbookService.ts',
  // Octopus cross-chain asset bridge confirm & raw-tx signing exits (P1-2).
  'services/assetBridgeService.ts',
  'services/assetBridgeSigner.ts',
]

/** ABS-mediated and faucet exits (no /tx/broadcast string to enumerate from). */
const EXPECTED_ABS_BROADCAST_EXIT_FILES = [
  'services/mvcSponsorCreatePin.ts',
  'services/mvcSponsorUpload.ts',
  'services/mvcSponsorChunkedUpload.ts',
  'libs/uploadLargeFileWorker.ts',
  'services/mvcSubsidyService.ts',
  'services/metaFileUploadService.ts',
]

// ---- helpers --------------------------------------------------------------

function withEnv(overrides, fn) {
  const saved = {}
  for (const key of Object.keys(overrides)) {
    saved[key] = process.env[key]
    if (overrides[key] === undefined) delete process.env[key]
    else process.env[key] = overrides[key]
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of Object.keys(saved)) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
    })
}

function stubFetch(handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push(String(input))
    return handler(input, init)
  }
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

function readSrcMain(relPath) {
  return fs.readFileSync(path.join(SRC_MAIN, relPath), 'utf8')
}

// Manual recursive walk (NOT readdirSync(recursive): on this node build its
// Dirent.name carries only the basename, which mangles nested paths).
function listSrcMainFiles() {
  const out = []
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel)
      else if (entry.isFile() && /\.(ts|tsx|js)$/.test(entry.name)) out.push(rel)
    }
  }
  walk(SRC_MAIN, '')
  return out.sort()
}

// ---- 1. gate predicates (unit) --------------------------------------------

const gate = await import('../dist-electron/main/libs/runtimeDataPaths.js')

test('gate env var is named IDBOTS_ALLOW_CHAIN_WRITES', () => {
  assert.equal(typeof gate.CHAIN_WRITES_ENABLE_ENV, 'string')
  assert.equal(gate.CHAIN_WRITES_ENABLE_ENV, 'IDBOTS_ALLOW_CHAIN_WRITES')
})

test('non-isolated instances are chain-write allowed regardless of the enable var (behavior unchanged)', () => {
  assert.equal(gate.hasIsolatedDataDirOverride({}), false)
  assert.equal(gate.isChainWriteAllowed({}), true)
  assert.equal(gate.isChainWriteAllowed({ IDBOTS_ALLOW_CHAIN_WRITES: '1' }), true)
  assert.equal(gate.isChainWriteAllowed({ IDBOTS_ALLOW_CHAIN_WRITES: '0' }), true)
})

test('isolated data dir (either override) refuses chain writes by default', () => {
  assert.equal(gate.hasIsolatedDataDirOverride({ IDBOTS_USER_DATA_PATH: '/tmp/iso' }), true)
  assert.equal(gate.hasIsolatedDataDirOverride({ IDBOTS_APP_DATA_PATH: '/tmp/iso-app' }), true)
  assert.equal(gate.isChainWriteAllowed({ IDBOTS_USER_DATA_PATH: '/tmp/iso' }), false)
  assert.equal(gate.isChainWriteAllowed({ IDBOTS_APP_DATA_PATH: '/tmp/iso-app' }), false)
})

test('blank overrides are not isolation (matches normalizeOverridePath / shared-userData semantics)', () => {
  assert.equal(gate.hasIsolatedDataDirOverride({ IDBOTS_USER_DATA_PATH: '   ' }), false)
  assert.equal(gate.hasIsolatedDataDirOverride({ IDBOTS_APP_DATA_PATH: '' }), false)
  assert.equal(gate.isChainWriteAllowed({ IDBOTS_USER_DATA_PATH: '   ' }), true)
})

test('server-mode C1 defaults are the app\'s own values, not operator isolation (2026-12-16 review)', () => {
  // A plain cloud tenant: applyServerModeEnvDefaults wrote exactly these for
  // every server-mode launch — they must NOT classify as an isolated override,
  // or every tenant would refuse real chain writes (including the bootstrap
  // Twin-identity step).
  assert.equal(
    gate.hasIsolatedDataDirOverride({
      IDBOTS_SERVER_MODE: '1',
      IDBOTS_USER_DATA_PATH: '/data/userdata',
      IDBOTS_APP_DATA_PATH: '/data/appdata',
    }),
    false,
  )
  // Only one of the two vars present, carrying the default value — still the
  // app's own defaulting shape.
  assert.equal(
    gate.hasIsolatedDataDirOverride({ IDBOTS_SERVER_MODE: '1', IDBOTS_USER_DATA_PATH: '/data/userdata' }),
    false,
  )
  // A genuinely isolated server instance carries a CUSTOM path.
  assert.equal(
    gate.hasIsolatedDataDirOverride({ IDBOTS_SERVER_MODE: '1', IDBOTS_USER_DATA_PATH: '/data/tenant-42-iso' }),
    true,
  )
  assert.equal(
    gate.isChainWriteAllowed({ IDBOTS_SERVER_MODE: '1', IDBOTS_USER_DATA_PATH: '/data/userdata' }),
    true,
    'server default data dir keeps broadcasting real chain writes',
  )
  // Desktop mode keeps the original (pre-review) semantics: any override is isolation.
  assert.equal(gate.hasIsolatedDataDirOverride({ IDBOTS_USER_DATA_PATH: '/data/userdata' }), true)
  assert.equal(
    gate.hasIsolatedDataDirOverride({ IDBOTS_USER_DATA_PATH: '/data/userdata', IDBOTS_APP_DATA_PATH: '/data/appdata' }),
    true,
  )
})

test('the explicit enable var opts an isolated instance back in (truthy conventions match IDBOTS_ALLOW_SHARED_USERDATA)', () => {
  for (const truthy of ['1', 'true', 'yes', 'on', 'TRUE', 'Yes']) {
    assert.equal(
      gate.isChainWriteAllowed({ IDBOTS_USER_DATA_PATH: '/tmp/iso', IDBOTS_ALLOW_CHAIN_WRITES: truthy }),
      true,
      `enable var ${truthy} must allow`,
    )
  }
  for (const falsy of ['0', 'false', 'off', '', 'random']) {
    assert.equal(
      gate.isChainWriteAllowed({ IDBOTS_USER_DATA_PATH: '/tmp/iso', IDBOTS_ALLOW_CHAIN_WRITES: falsy }),
      false,
      `enable var ${falsy} must not allow`,
    )
  }
})

test('assertChainWriteAllowed throws a self-explanatory refusal under isolation and passes otherwise', () => {
  assert.equal(typeof gate.assertChainWriteAllowed, 'function')
  gate.assertChainWriteAllowed({})
  const message = gate.chainWriteGateDenialMessage()
  assert.ok(message.includes('IDBOTS_ALLOW_CHAIN_WRITES'), 'denial message must name the enable var')
  assert.ok(message.includes('isolated'), 'denial message must say why (isolated data dir)')
  assert.throws(() => gate.assertChainWriteAllowed({ IDBOTS_USER_DATA_PATH: '/tmp/iso' }), /IDBOTS_ALLOW_CHAIN_WRITES/)
})

// ---- 2. coverage enumeration (fail-closed no-gap proof) -------------------

test('coverage: every tx/broadcast exit invokes the chain-write gate (fail-closed enumeration)', () => {
  const exits = listSrcMainFiles().filter((rel) => readSrcMain(rel).includes('tx/broadcast'))
  exits.sort()
  const expected = [...EXPECTED_BROADCAST_EXIT_FILES].sort()
  assert.deepEqual(
    exits,
    expected,
    'tx/broadcast exits drifted from the guarded inventory.\n' +
      `new exits missing from the inventory (add the guard + inventory entry): ${exits.filter((f) => !expected.includes(f)).join(', ') || '(none)'}\n` +
      `stale inventory entries: ${expected.filter((f) => !exits.includes(f)).join(', ') || '(none)'}\n` +
      'Every real signing exit MUST call assertChainWriteAllowed() (see src/main/libs/runtimeDataPaths.ts).',
  )
  for (const rel of exits) {
    const text = readSrcMain(rel)
    assert.ok(
      text.includes('assertChainWriteAllowed'),
      `${rel} hits a tx/broadcast endpoint but never invokes assertChainWriteAllowed — every real signing exit must pass the isolated-data-dir gate`,
    )
  }
})

test('coverage: the gate is imported only by broadcast exits + the pin-spawn fast-fail layer', () => {
  const importers = listSrcMainFiles().filter((rel) => {
    if (rel === 'libs/runtimeDataPaths.ts') return false
    // runtimeDataPaths is also imported for its READ helpers elsewhere
    // (e.g. server/serverMode.ts imports resolveRuntimeDataPaths) — only an
    // import of the gate function itself counts.
    return readSrcMain(rel)
      .split('\n')
      .some((line) => line.startsWith('import ') && line.includes('assertChainWriteAllowed'))
  })
  importers.sort()
  assert.deepEqual(
    importers,
    [...EXPECTED_GATE_IMPORTER_FILES].sort(),
    'assertChainWriteAllowed must appear exactly in the broadcast exits + metaidCore spawn fast-fail; anywhere else means a read path or unrelated flow picked up the gate',
  )
})

test('the pin-spawn fast-fail layer skips draft builds (drafts are not chain writes)', () => {
  const src = readSrcMain('services/metaidCore.ts')
  assert.ok(src.includes("options?.mode !== 'draft'"), 'draft builds must bypass the gate')
})

test('coverage: the ABS-mediated sponsor/upload broadcast exits invoke the gate (2026-12-16 review)', () => {
  for (const rel of EXPECTED_ABS_BROADCAST_EXIT_FILES) {
    const text = readSrcMain(rel)
    assert.ok(
      text.includes('assertChainWriteAllowed'),
      `${rel} hands ABS a signed tx that ABS broadcasts but never invokes assertChainWriteAllowed — every real signing exit must pass the isolated-data-dir gate`,
    )
  }
})

// ---- 3. integration --------------------------------------------------------

const metaidApi = await import('../dist-electron/main/services/metaidApi.js')

test('metaidApi.broadcastTx refuses under isolation without touching fetch', async () => {
  const stub = stubFetch(() => {
    throw new Error('network must not be reached by a refused write')
  })
  try {
    await withEnv({ IDBOTS_USER_DATA_PATH: '/tmp/idbots-gate-test' }, async () => {
      await assert.rejects(() => metaidApi.broadcastTx('ff'.repeat(32)), /IDBOTS_ALLOW_CHAIN_WRITES/)
    })
    assert.equal(stub.calls.length, 0, 'refused write must not hit the broadcast endpoint')
  } finally {
    stub.restore()
  }
})

test('metaidApi.broadcastTx keeps its previous behavior on a non-isolated instance', async () => {
  const stub = stubFetch(async () => ({
    json: async () => ({ code: 0, data: 'stub-txid' }),
  }))
  try {
    await withEnv({ IDBOTS_USER_DATA_PATH: undefined, IDBOTS_APP_DATA_PATH: undefined }, async () => {
      const txid = await metaidApi.broadcastTx('ff'.repeat(32))
      assert.equal(txid, 'stub-txid')
    })
    assert.equal(stub.calls.length, 1)
    assert.ok(stub.calls[0].includes('/wallet-api/v3/tx/broadcast'))
  } finally {
    stub.restore()
  }
})

test('isolated instance can write after an explicit IDBOTS_ALLOW_CHAIN_WRITES=1 opt-in', async () => {
  const stub = stubFetch(async () => ({
    json: async () => ({ code: 0, data: 'stub-txid-optin' }),
  }))
  try {
    await withEnv(
      { IDBOTS_USER_DATA_PATH: '/tmp/idbots-gate-test', IDBOTS_ALLOW_CHAIN_WRITES: '1' },
      async () => {
        const txid = await metaidApi.broadcastTx('ff'.repeat(32))
        assert.equal(txid, 'stub-txid-optin')
      },
    )
    assert.equal(stub.calls.length, 1)
  } finally {
    stub.restore()
  }
})

test('read path stays available under isolation (utxo fetch is not gated)', async () => {
  const stub = stubFetch(async () => ({
    json: async () => ({ code: 0, data: { list: [] } }),
  }))
  try {
    await withEnv({ IDBOTS_USER_DATA_PATH: '/tmp/idbots-gate-test' }, async () => {
      const utxos = await metaidApi.fetchMVCUtxos('1FmTLvrtmnrYhoyx6Rn6MtvoKWepX2UG8W')
      assert.deepEqual(utxos, [])
    })
    assert.equal(stub.calls.length, 1, 'read request must still fire under isolation')
  } finally {
    stub.restore()
  }
})

test('mvcInputSigner.signMetabotMvcInputs refuses under isolation (sign-inputs RPC signing exit)', async () => {
  const mvcInputSigner = await import('../dist-electron/main/services/mvcInputSigner.js')
  const untouchedStore = {
    getMetabotWalletByMetabotId() {
      throw new Error('store must not be touched when the gate refuses')
    },
  }
  try {
    await withEnv({ IDBOTS_USER_DATA_PATH: '/tmp/idbots-gate-test' }, async () => {
      await assert.rejects(
        () => mvcInputSigner.signMetabotMvcInputs(untouchedStore, { metabotId: 1, signRequests: [] }),
        /IDBOTS_ALLOW_CHAIN_WRITES/,
      )
    })
  } finally {
    // withEnv restores env
  }
})

test('mrc721Service.broadcastMvcTx refuses under isolation (covers mrc721_transfer and swap legs)', async () => {
  const mrc721Service = await import('../dist-electron/main/services/mrc721Service.js')
  const stub = stubFetch(() => {
    throw new Error('network must not be reached by a refused write')
  })
  try {
    await withEnv({ IDBOTS_USER_DATA_PATH: '/tmp/idbots-gate-test' }, async () => {
      await assert.rejects(() => mrc721Service.broadcastMvcTx('ff'.repeat(32)), /IDBOTS_ALLOW_CHAIN_WRITES/)
    })
    assert.equal(stub.calls.length, 0)
  } finally {
    stub.restore()
  }
})

test('spawnCreatePinWorker refuses before any worker spawns under isolation', async () => {
  const metaidCore = await import('../dist-electron/main/services/metaidCore.js')
  await withEnv({ IDBOTS_USER_DATA_PATH: '/tmp/idbots-gate-test' }, async () => {
    await assert.rejects(
      () =>
        metaidCore.spawnCreatePinWorker({
          mnemonic: 'ab'.repeat(32),
          walletPath: "m/44'/10001'/0'/0/0",
          metaidData: {
            operation: 'create',
            path: '/protocols/simplebuzz',
            payload: JSON.stringify({ content: 'gate-probe' }),
          },
        }),
      /IDBOTS_ALLOW_CHAIN_WRITES/,
    )
  })
})

test('serverMode re-exports SERVER_MODE_ENV from runtimeDataPaths (single source of truth)', async () => {
  const serverMode = await import('../dist-electron/main/server/serverMode.js')
  assert.equal(serverMode.SERVER_MODE_ENV, gate.SERVER_MODE_ENV)
})

test('mvcSubsidyService.requestMvcGasSubsidy refuses under isolation without touching fetch and allows opt-in', async () => {
  const subsidy = await import('../dist-electron/main/services/mvcSubsidyService.js')
  subsidy.__resetMvcSubsidyStateForTests()
  const stub = stubFetch(async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({ code: 0, message: 'success' }),
  }))
  try {
    await withEnv({ IDBOTS_USER_DATA_PATH: '/tmp/idbots-gate-test' }, async () => {
      await assert.rejects(
        () =>
          subsidy.requestMvcGasSubsidy({
            mvcAddress: '1FmTLvrtmnrYhoyx6Rn6MtvoKWepX2UG8W',
            baseUrl: 'https://subsidy.test/assist-open-api',
          }),
        /IDBOTS_ALLOW_CHAIN_WRITES/,
      )
    })
    assert.equal(stub.calls.length, 0, 'refused subsidy must not hit address-init/reward')

    await withEnv(
      { IDBOTS_USER_DATA_PATH: '/tmp/idbots-gate-test', IDBOTS_ALLOW_CHAIN_WRITES: '1' },
      async () => {
        const res = await subsidy.requestMvcGasSubsidy({
          mvcAddress: '1FmTLvrtmnrYhoyx6Rn6MtvoKWepX2UG8W',
          baseUrl: 'https://subsidy.test/assist-open-api',
        })
        assert.equal(res.status, 'granted')
      },
    )
    assert.equal(stub.calls.length, 1)
  } finally {
    stub.restore()
    subsidy.__resetMvcSubsidyStateForTests()
  }
})

test('mvcSponsorCreatePin refuses before preSponsor under isolation (no locked sponsor order)', async () => {
  const { runMvcSponsorCreatePin } = await import('../dist-electron/main/services/mvcSponsorCreatePin.js')
  const { resetSponsorCircuitBreakerForTests } = await import('../dist-electron/main/services/mvcSponsorCircuitBreaker.js')
  const mvcAddress = '1K9eUW4vED3qfWmr4Fcre64sU7D38QM1tX'
  const calls = []
  const fetchImpl = async (url) => {
    const rawUrl = String(url)
    calls.push(rawUrl)
    if (rawUrl.includes('/v2/assist/gas/address/info')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 0,
          data: { exists: true, balance: 5000, grantedAmount: 5000, reservedAmount: 0, spentAmount: 0, availableAmount: 5000, status: 'active' },
        }),
      }
    }
    if (rawUrl.includes('/v2/assist/gas/mvc/challenge')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ code: 0, data: { challengeId: 'challenge-1', message: 'sign me' } }),
      }
    }
    throw new Error(`Unexpected sponsor endpoint under isolation: ${rawUrl}`)
  }

  resetSponsorCircuitBreakerForTests()
  try {
    await withEnv({ IDBOTS_USER_DATA_PATH: '/tmp/idbots-gate-test' }, async () => {
      await assert.rejects(
        () =>
          runMvcSponsorCreatePin(
            {
              metabotId: 1,
              mnemonic: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
              walletPath: "m/44'/10001'/0'/0/0",
              mvcAddress,
              feeRate: 1,
              fallbackPolicy: 'selfpay',
              baseUrl: 'https://sponsor.test',
              fetchImpl,
            },
            {
              runDraftWorker: async () => ({
                txids: [],
                pinId: '',
                totalCost: 0,
                spentOutpoints: [],
                changeUtxo: null,
                draft: {
                  unsignedTxHex: '01000000',
                  userInputs: [{ txId: '11'.repeat(32), outputIndex: 0, satoshis: 50000, address: mvcAddress }],
                  estimatedTxSize: 200,
                  changeOutput: null,
                },
              }),
              runBroadcastWorker: async () => {
                throw new Error('self-paid broadcast must not run on gated preSponsor refusal')
              },
              recordSpentOutpoints: () => {},
              replacePendingFundingUtxos: () => {},
            },
          ),
        /IDBOTS_ALLOW_CHAIN_WRITES/,
      )
    })
    assert.equal(calls.some((u) => u.includes('/pre') || u.includes('/commit')), false)
  } finally {
    resetSponsorCircuitBreakerForTests()
  }
})

test('mvcSponsorUpload refuses before preSponsor under isolation (no locked sponsor order)', async () => {
  const { uploadMvcSponsorDirectFile } = await import('../dist-electron/main/services/mvcSponsorUpload.js')
  const { resetSponsorCircuitBreakerForTests } = await import('../dist-electron/main/services/mvcSponsorCircuitBreaker.js')
  const mvcAddress = '1K9eUW4vED3qfWmr4Fcre64sU7D38QM1tX'
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-sponsor-upload-'))
  const filePath = path.join(tempDir, 'probe.bin')
  fs.writeFileSync(filePath, 'test-file-bytes')
  const calls = []
  const fetchImpl = async (url) => {
    const rawUrl = String(url)
    calls.push(rawUrl)
    if (rawUrl.includes('/v2/assist/gas/address/info')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 0,
          data: { exists: true, balance: 5000, grantedAmount: 5000, reservedAmount: 0, spentAmount: 0, availableAmount: 5000, status: 'active' },
        }),
      }
    }
    if (rawUrl.includes('/v2/assist/gas/mvc/challenge')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ code: 0, data: { challengeId: 'challenge-1', message: 'sign me' } }),
      }
    }
    throw new Error(`Unexpected sponsor endpoint under isolation: ${rawUrl}`)
  }

  resetSponsorCircuitBreakerForTests()
  try {
    await withEnv({ IDBOTS_USER_DATA_PATH: '/tmp/idbots-gate-test' }, async () => {
      await assert.rejects(
        () =>
          uploadMvcSponsorDirectFile({
            filePath,
            fileName: 'probe.bin',
            contentType: 'application/octet-stream;binary',
            bytes: 15,
            extension: '.bin',
            mnemonic: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
            walletPath: "m/44'/10001'/0'/0/0",
            mvcAddress,
            fallbackPolicy: 'selfpay',
            baseUrl: 'https://sponsor.test',
            fetchImpl,
            fetchUtxos: async () => [
              { txId: '11'.repeat(32), outputIndex: 0, satoshis: 50000, address: mvcAddress, height: 1 },
            ],
            selfPaidUpload: async () => {
              throw new Error('self-paid upload must not run on gated preSponsor refusal')
            },
          }),
        /IDBOTS_ALLOW_CHAIN_WRITES/,
      )
    })
    assert.equal(calls.some((u) => u.includes('/pre') || u.includes('/commit')), false)
  } finally {
    resetSponsorCircuitBreakerForTests()
    try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('mvcSponsorChunkedUpload refuses before uploadMultipart under isolation (no wasted 50 MiB upload)', async () => {
  const { uploadMvcSponsorChunkedFile } = await import('../dist-electron/main/services/mvcSponsorChunkedUpload.js')
  const { resetSponsorCircuitBreakerForTests } = await import('../dist-electron/main/services/mvcSponsorCircuitBreaker.js')
  const mvcAddress = '1K9eUW4vED3qfWmr4Fcre64sU7D38QM1tX'
  const calls = []
  let multipartCalled = false
  const fetchImpl = async (url) => {
    const rawUrl = String(url)
    calls.push(rawUrl)
    if (rawUrl.includes('/v2/assist/gas/address/info')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 0,
          data: { exists: true, balance: 5000, grantedAmount: 5000, reservedAmount: 0, spentAmount: 0, availableAmount: 5000, status: 'active' },
        }),
      }
    }
    throw new Error(`Unexpected chunked sponsor endpoint under isolation: ${rawUrl}`)
  }

  resetSponsorCircuitBreakerForTests()
  try {
    await withEnv({ IDBOTS_USER_DATA_PATH: '/tmp/idbots-gate-test' }, async () => {
      await assert.rejects(
        () =>
          uploadMvcSponsorChunkedFile({
            data: Buffer.alloc(6 * 1024 * 1024, 0x41),
            fileName: 'big.bin',
            uploadPath: '/file/big.bin',
            contentType: 'application/octet-stream',
            bytes: 6 * 1024 * 1024,
            feeRate: 1,
            mnemonic: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
            walletPath: "m/44'/10001'/0'/0/0",
            mvcAddress,
            metaId: 'a'.repeat(64),
            fallbackPolicy: 'selfpay',
            baseUrl: 'https://sponsor.test',
            fetchImpl,
            uploadMultipart: async () => {
              multipartCalled = true
              throw new Error('multipart upload must not run under isolation')
            },
            selfPaidChunkedUpload: async () => {
              throw new Error('self-paid chunked fallback must not run')
            },
          }),
        /IDBOTS_ALLOW_CHAIN_WRITES/,
      )
    })
    assert.equal(multipartCalled, false, 'multipart storage upload must not execute under isolation')
    assert.equal(calls.some((u) => u.includes('chunked-upload')), false)
  } finally {
    resetSponsorCircuitBreakerForTests()
  }
})

test('metaFileUploadService self-paid buffer chunked upload refuses before multipart upload under isolation', async () => {
  const require = createRequire(import.meta.url)
  const originalLoad = Module._load
  let uploadMetaFile
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: {
          getAppPath: () => ROOT,
          getPath: () => os.tmpdir(),
        },
      }
    }
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    const mod = require('../dist-electron/main/services/metaFileUploadService.js')
    uploadMetaFile = mod.uploadMetaFile
  } finally {
    Module._load = originalLoad
  }

  const stub = stubFetch(() => {
    throw new Error('network must not be reached by a refused chunked upload')
  })
  const fakeMetabotStore = {
    getMetabotById: () => ({
      id: 1,
      metaid: 'a'.repeat(64),
      mvc_address: '1K9eUW4vED3qfWmr4Fcre64sU7D38QM1tX',
    }),
    getMetabotWalletByMetabotId: () => ({
      mnemonic: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
      path: "m/44'/10001'/0'/0/0",
    }),
    getMetabotSetting: (_id, key) => (key === 'chain.mvcSponsorUploadEnabled' ? 'false' : null),
  }
  try {
    await withEnv({ IDBOTS_USER_DATA_PATH: '/tmp/idbots-gate-test' }, async () => {
      await assert.rejects(
        () =>
          uploadMetaFile(fakeMetabotStore, {
            metabotId: 1,
            data: Buffer.alloc(5 * 1024 * 1024, 0x41),
            dataFileName: 'big.bin',
            network: 'mvc',
          }),
        /IDBOTS_ALLOW_CHAIN_WRITES/,
      )
    })
    assert.equal(stub.calls.length, 0, 'multipart initiate must not fire under isolation')
  } finally {
    stub.restore()
  }
})
