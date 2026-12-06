// Conversation permission-mode default (owner ruling 2026-12-06): full trust
// (bypassPermissions) is the out-of-box mode for new AND upgraded installs,
// every entry point that does not pick a mode inherits the user's global one,
// an unanswered authorization dialog resolves as allow, and under full trust
// file deletion is the one dialog left. Only the value-movement gates (money,
// assets, signing) keep deny-on-timeout.
//
// Requires: pnpm run compile:electron.

import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Module from 'node:module'
import { fileURLToPath } from 'node:url'

const require = Module.createRequire(import.meta.url)
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (relativePath) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8')

const {
  DEFAULT_COWORK_PERMISSION_MODE,
  PERMISSION_MODE_FULL_TRUST_MIGRATION_KEY,
  isCoworkPermissionMode,
  planPermissionModeDefaultMigration,
  resolveCoworkPermissionMode,
} = require('../dist-electron/main/libs/coworkPermissionMode.js')
const { timeoutDefaultForToolApproval } = require('../dist-electron/main/libs/permissionTimeoutDefault.js')
const { SqliteStore } = require('../dist-electron/main/sqliteStore.js')
const { CoworkStore } = require('../dist-electron/main/coworkStore.js')
const { getPersistedCoworkPermissionMode, setStoreGetter } = require('../dist-electron/main/libs/claudeSettings.js')

function loadRunner() {
  const originalLoad = Module._load
  Module._load = function patchedLoad(request) {
    if (request === 'electron') {
      return {
        app: {
          isPackaged: false,
          getAppPath: () => process.cwd(),
          getPath: (name) => `/tmp/idbots-permission-mode-${name}`,
        },
      }
    }
    return originalLoad.apply(this, arguments)
  }
  try {
    return require('../dist-electron/main/libs/coworkRunner.js')
  } finally {
    Module._load = originalLoad
  }
}

class MinimalStore {
  getSession() { return null }
  getConfig() { return {} }
}

/**
 * Windows teardown (release SOP §11.2b): an sql.js handle that outlives the
 * last write turns rmSync into EPERM on Windows CI. Close the store first,
 * then remove best-effort — a leftover temp dir must never fail a test.
 */
function disposeStore(sqliteStore, dir) {
  try {
    sqliteStore.close()
  } catch {
    // already closed
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // a lingering Windows handle must never fail the test during cleanup
  }
}

const rawKvValue = (db, key) => db.exec('SELECT value FROM kv WHERE key = ?', [key])[0]?.values?.[0]?.[0] ?? null
const setRawKvValue = (db, key, value) => db.run(
  `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
   ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  [key, value, Date.now()],
)
const sessionMode = (db, id) => String(
  db.exec('SELECT permission_mode FROM cowork_sessions WHERE id = ?', [id])[0]?.values?.[0]?.[0],
)

/** Source of one named coworkRunner method, from its definition to the next method. */
const runnerMethod = (signature) => {
  const runner = read('src/main/libs/coworkRunner.ts')
  const start = runner.indexOf(signature)
  assert.notEqual(start, -1, `coworkRunner defines ${signature}`)
  const next = runner.slice(start + 1).search(/\n  (?:private |public )?(?:async )?[A-Za-z_]+[<(]/)
  return runner.slice(start, next === -1 ? undefined : start + 1 + next)
}

/** The balanced `this.requestSafetyApproval(...)` text inside a method body. */
const safetyApprovalCall = (signature) => {
  const body = runnerMethod(signature)
  const start = body.indexOf('this.requestSafetyApproval(')
  assert.notEqual(start, -1, `${signature} requests a safety approval`)
  let depth = 0
  for (let i = start + 'this.requestSafetyApproval'.length; i < body.length; i += 1) {
    if (body[i] === '(') depth += 1
    if (body[i] === ')' && (depth -= 1) === 0) return body.slice(start, i + 1)
  }
  throw new Error(`${signature}: unbalanced requestSafetyApproval call`)
}

/** A real CoworkStore whose startup migration already ran (marker present). */
async function openUpgradedInstall(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const sqliteStore = await SqliteStore.create(dir)
  const db = sqliteStore.getDatabase()
  const coworkStore = new CoworkStore(db, sqliteStore.getSaveFunction())
  const rewindToPreRulingInstall = () => {
    // No marker, rows on the retired out-of-box value plus deliberate picks.
    db.run('DELETE FROM kv WHERE key = ?', [PERMISSION_MODE_FULL_TRUST_MIGRATION_KEY])
    db.run("UPDATE cowork_sessions SET permission_mode = 'default'")
  }
  return { dir, sqliteStore, db, coworkStore, rewindToPreRulingInstall }
}

test('the out-of-box conversation permission mode is full trust, in main and renderer alike', () => {
  assert.equal(DEFAULT_COWORK_PERMISSION_MODE, 'bypassPermissions')
  assert.equal(isCoworkPermissionMode('bypassPermissions'), true)
  assert.equal(isCoworkPermissionMode('Default'), false)
  // An unset or unreadable stored mode reads as the default; a valid one passes through.
  assert.equal(resolveCoworkPermissionMode(undefined), 'bypassPermissions')
  assert.equal(resolveCoworkPermissionMode(null), 'bypassPermissions')
  assert.equal(resolveCoworkPermissionMode('nonsense'), 'bypassPermissions')
  for (const mode of ['default', 'plan', 'acceptEdits', 'bypassPermissions']) {
    assert.equal(resolveCoworkPermissionMode(mode), mode)
  }
  // The renderer carries its own copy of the constant (it cannot import from
  // main); the two must agree or the chip and the enforcement drift apart.
  assert.match(
    read('src/renderer/types/cowork.ts'),
    /export const DEFAULT_COWORK_PERMISSION_MODE: CoworkPermissionMode = 'bypassPermissions';/,
  )
})

test('the upgrade migration moves the old default to full trust and keeps deliberate picks', () => {
  // Unset and the retired out-of-box value both land on full trust.
  for (const stored of [undefined, null, '', 'default']) {
    assert.deepEqual(
      planPermissionModeDefaultMigration(stored),
      { writeGlobal: 'bypassPermissions', sessionRowsTarget: 'bypassPermissions' },
      `stored global ${JSON.stringify(stored)}`,
    )
  }
  // A mode that can only have been chosen on purpose is never overridden;
  // the user's old-default sessions follow the mode the install ends up with.
  assert.deepEqual(
    planPermissionModeDefaultMigration('plan'),
    { writeGlobal: null, sessionRowsTarget: 'plan' },
  )
  assert.deepEqual(
    planPermissionModeDefaultMigration('acceptEdits'),
    { writeGlobal: null, sessionRowsTarget: 'acceptEdits' },
  )
  assert.deepEqual(
    planPermissionModeDefaultMigration('bypassPermissions'),
    { writeGlobal: null, sessionRowsTarget: 'bypassPermissions' },
  )
})

test('a fresh install runs full trust: the global default is unset and every session inherits it', async () => {
  const { dir, sqliteStore, db, coworkStore } = await openUpgradedInstall('idbots-permission-mode-fresh-')
  try {
    // Nothing was written to app_config for a fresh install — every getter
    // reads the default — and the migration is marked done after one pass.
    assert.equal(sqliteStore.get('app_config')?.coworkPermissionMode, undefined,
      'a fresh install needs no stored value: the default is read from the constant')
    assert.equal(rawKvValue(db, PERMISSION_MODE_FULL_TRUST_MIGRATION_KEY), JSON.stringify('1'))

    setStoreGetter(() => sqliteStore)
    assert.equal(getPersistedCoworkPermissionMode(), 'bypassPermissions', 'unset global reads as full trust')
    assert.equal(coworkStore.getDefaultPermissionMode(), 'bypassPermissions')

    // The machine entry points pass no mode at all (scheduler, orchestrator
    // bridge, long-term tasks, A2A rollover): they all land on full trust.
    const inherited = coworkStore.createSession('Scheduled task', '/tmp', '', 'local', [], null)
    assert.equal(inherited.permissionMode, 'bypassPermissions')
    assert.equal(coworkStore.getSession(inherited.id).permissionMode, 'bypassPermissions')
  } finally {
    setStoreGetter(() => null)
    disposeStore(sqliteStore, dir)
  }
})

test('the global setting governs every conversation: an omitted mode follows the user pick, an explicit one wins', async () => {
  const { dir, sqliteStore, coworkStore } = await openUpgradedInstall('idbots-permission-mode-global-')
  try {
    setStoreGetter(() => sqliteStore)
    sqliteStore.set('app_config', { language: 'zh', coworkPermissionMode: 'plan' })
    assert.equal(getPersistedCoworkPermissionMode(), 'plan')

    const inherited = coworkStore.createSession('Orchestrated turn', '/tmp', '', 'local', [], null)
    assert.equal(inherited.permissionMode, 'plan', 'entry points that pick nothing inherit the global mode')

    // Surfaces with their own reason to pick a mode (Studio, study/surf)
    // still can; positional argument 11.
    const explicit = coworkStore.createSession(
      'Study job', '/tmp', '', 'local', [], null, 'standard', null, null, null, 'acceptEdits',
    )
    assert.equal(explicit.permissionMode, 'acceptEdits')
  } finally {
    setStoreGetter(() => null)
    disposeStore(sqliteStore, dir)
  }
})

test('an upgraded install moves its old-default sessions and global default onto full trust, exactly once', async () => {
  const { dir, sqliteStore, db, coworkStore, rewindToPreRulingInstall } = await openUpgradedInstall('idbots-permission-mode-upgrade-')
  try {
    setStoreGetter(() => sqliteStore)
    const scheduled = coworkStore.createSession('Standing scheduled-task chat', '/tmp', '', 'local', [], null)
    const orchestrated = coworkStore.createSession('Worker turn', '/tmp', '', 'local', [], null)
    const deliberate = coworkStore.createSession('Picked plan', '/tmp', '', 'local', [], null, 'standard', null, null, null, 'plan')

    rewindToPreRulingInstall()
    db.run("UPDATE cowork_sessions SET permission_mode = 'plan' WHERE id = ?", [deliberate.id])
    // app_config exists but never stored a mode (the common upgraded install).
    sqliteStore.set('app_config', { language: 'en', sentinel: 'keep-me' })

    coworkStore.ensurePermissionModeDefault()

    assert.equal(getPersistedCoworkPermissionMode(), 'bypassPermissions', 'global default written explicitly')
    assert.deepEqual(sqliteStore.get('app_config'), { language: 'en', sentinel: 'keep-me', coworkPermissionMode: 'bypassPermissions' },
      'the rewrite preserves every other config field')
    assert.equal(sessionMode(db, scheduled.id), 'bypassPermissions', 'a standing scheduled-task conversation stops prompting')
    assert.equal(sessionMode(db, orchestrated.id), 'bypassPermissions')
    assert.equal(sessionMode(db, deliberate.id), 'plan', 'a deliberate per-session pick is untouched')

    // The marker makes it a one-shot: a user who later picks 标准 on purpose
    // is not re-flipped by the next launch.
    coworkStore.updateSession(scheduled.id, { permissionMode: 'default' })
    coworkStore.ensurePermissionModeDefault()
    assert.equal(sessionMode(db, scheduled.id), 'default', 'the migration never runs twice')
  } finally {
    setStoreGetter(() => null)
    disposeStore(sqliteStore, dir)
  }
})

test('an upgraded install that deliberately chose a stricter global mode keeps it, and its old-default sessions follow it', async () => {
  const { dir, sqliteStore, db, coworkStore, rewindToPreRulingInstall } = await openUpgradedInstall('idbots-permission-mode-plan-')
  try {
    setStoreGetter(() => sqliteStore)
    const scheduled = coworkStore.createSession('Scheduled task', '/tmp', '', 'local', [], null)
    rewindToPreRulingInstall()
    sqliteStore.set('app_config', { coworkPermissionMode: 'plan' })

    coworkStore.ensurePermissionModeDefault()

    assert.equal(getPersistedCoworkPermissionMode(), 'plan', 'never flip a user who picked read-only to zero checks')
    assert.equal(sessionMode(db, scheduled.id), 'plan', 'old-default rows follow the global mode, not the constant')
  } finally {
    setStoreGetter(() => null)
    disposeStore(sqliteStore, dir)
  }
})

test('an unreadable app_config is never rewritten: only the session rows move', async () => {
  const { dir, sqliteStore, db, coworkStore, rewindToPreRulingInstall } = await openUpgradedInstall('idbots-permission-mode-corrupt-')
  try {
    const scheduled = coworkStore.createSession('Scheduled task', '/tmp', '', 'local', [], null)
    rewindToPreRulingInstall()
    const corrupted = '{not json'
    setRawKvValue(db, 'app_config', corrupted)

    assert.doesNotThrow(() => coworkStore.ensurePermissionModeDefault())

    // Writing a partial object over an unreadable app_config is the
    // config-destroying incident class; the row must come out byte-identical.
    assert.equal(rawKvValue(db, 'app_config'), corrupted)
    assert.equal(sessionMode(db, scheduled.id), 'bypassPermissions')
    setStoreGetter(() => sqliteStore)
    assert.equal(getPersistedCoworkPermissionMode(), 'bypassPermissions', 'the getter falls back to the default on its own')
  } finally {
    setStoreGetter(() => null)
    disposeStore(sqliteStore, dir)
  }
})

test('every entry point that has no reason to pick a mode inherits the global default', () => {
  const store = read('src/main/coworkStore.ts')
  assert.match(store, /permissionMode: CoworkPermissionMode \| undefined = undefined,/,
    'createSession resolves an omitted mode instead of storing a constant')
  assert.match(store, /const resolvedPermissionMode = permissionMode \?\? this\.getDefaultPermissionMode\(\);/)
  assert.match(store, /permissionMode: resolveCoworkPermissionMode\(row\.permission_mode\),/)

  // The scheduled-task path that lost every browser action to a 60s auto-deny
  // (session b37add09): the turn passes no mode, so the row's inherited one
  // is what runs.
  const scheduler = read('src/main/libs/scheduler.ts')
  const runScheduledTurn = scheduler.slice(
    scheduler.indexOf('private async runScheduledTurn('),
    scheduler.indexOf('private async submitToBoundSession('),
  )
  assert.match(runScheduledTurn, /runner\.startSession\(sessionId, fullPrompt, \{/)
  assert.doesNotMatch(runScheduledTurn, /permissionMode:/, 'scheduled turns inherit the session mode')

  // No entry point pins the retired out-of-box value positionally any more.
  const files = [
    'src/main/main.ts',
    'src/main/services/orchestratorCoworkBridge.ts',
    'src/main/services/coworkEnsureA2ASession.ts',
    'src/main/services/privateChatOrderCowork.ts',
    'src/main/services/groupTaskSession.ts',
    'src/main/services/a2aEpisodeRollover.ts',
    'src/main/services/privateChatDaemon.ts',
    'src/main/services/serviceOrderObserverSession.ts',
    'src/main/services/longTermAdvanceService.ts',
    'src/main/services/openTeamGuestDaemon.ts',
    'src/main/libs/scheduler.ts',
    'src/main/coworkStore.ts',
  ]
  for (const file of files) {
    assert.doesNotMatch(read(file), /^\s+'default',\s*$/m, `${file} must not pass the retired default mode positionally`)
  }
  const main = read('src/main/main.ts')
  assert.doesNotMatch(main, /options\.permissionMode \?\? 'default'/)
  // The greeting-session row must not carry a literal mode either.
  const greeting = main.slice(
    main.indexOf("registerIpcHandler('cowork:session:createGreeting'"),
    main.indexOf("registerIpcHandler('cowork:session:ensureA2A'"),
  )
  assert.match(greeting, /studio \? 'bypassPermissions' : undefined,/,
    'a non-Studio greeting row inherits the global mode, like the turn it boots')
  assert.doesNotMatch(greeting, /: 'default',/, 'no retired default mode in the greeting handler')
  assert.doesNotMatch(read('src/main/services/orchestratorCoworkBridge.ts'), /permissionMode = 'default'/)

  // Renderer reads fall back to the same default instead of a literal.
  for (const file of [
    'src/renderer/components/cowork/CoworkView.tsx',
    'src/renderer/components/cowork/CoworkPromptInput.tsx',
    'src/renderer/components/cowork/CoworkSessionDetail.tsx',
  ]) {
    assert.doesNotMatch(read(file), /permissionMode \?\? 'default'/, `${file} reads the shared default`)
  }
})

test('Settings > General exposes the global mode and stays in step with the home composer chip', () => {
  const settings = read('src/renderer/components/Settings.tsx')
  const general = settings.slice(
    settings.indexOf("case 'general':"),
    settings.indexOf("case 'model':"),
  )
  assert.match(general, /settingsConversationPermissionTitle/)
  assert.match(general, /id="conversation-permission-mode"/)
  assert.match(settings, /useConversationPermissionMode\(\)/)

  const composer = read('src/renderer/components/cowork/CoworkView.tsx')
  assert.match(composer, /useConversationPermissionMode\(\)/)
  // The sync is load-bearing: Settings overlays the chat without unmounting
  // it, so a mount-time snapshot would start the next session in a stale mode.
  const hook = read('src/renderer/hooks/useConversationPermissionMode.ts')
  assert.match(hook, /localStore\.onChanged\(/)
  assert.match(hook, /CONFIG_KEYS\.APP_CONFIG/, 'the subscription is scoped to app_config changes')
  // The mount read goes through the canonical loader (it applies the
  // config-shape migrations); an early reloadFromStore snapshot could skip
  // them and be persisted back by a later write.
  assert.match(hook, /configService\.init\(\)\.then\(adopt\)/)
  assert.match(hook, /configService\.reloadFromStore\(\)\.then\(adopt\)/, 'change events follow the App.tsx reload path')

  // Both UI languages carry the new copy.
  const i18n = read('src/renderer/services/i18n.ts')
  for (const key of [
    'settingsConversationPermissionTitle',
    'settingsConversationPermissionDesc',
    'settingsConversationPermissionSaveFailed',
    'coworkPermissionMode_default',
    'coworkPermissionMode_default_desc',
    'coworkPermissionMode_bypassPermissions_desc',
  ]) {
    assert.equal(i18n.split(`${key}:`).length - 1, 2, `${key} exists in zh and en`)
  }
  // 'default' is a selectable mode but no longer the out-of-box one, so its
  // label must not claim to be "Default".
  assert.match(i18n, /coworkPermissionMode_default: '标准',/)
  assert.match(i18n, /coworkPermissionMode_default: 'Standard',/)
})

test('an unanswered authorization dialog resolves as allow; only value-movement gates keep deny', () => {
  for (const reason of ['Browser automation action: browser_evaluate', 'Bash needs approval', '', null]) {
    assert.equal(timeoutDefaultForToolApproval(reason), 'allow', `tool approval for ${JSON.stringify(reason)}`)
  }

  // Operational gates: an unanswered dialog lets the work proceed.
  for (const signature of [
    'private async enforceToolSafetyPolicy(',
    'private withSkillInstallApproval(',
    'private async requestPreciseLocationConsent(',
    'private buildChainUploadGate(',
  ]) {
    const call = safetyApprovalCall(signature)
    assert.match(call, /'allow'\s*\)?\s*$/, `${signature} times out to allow`)
  }
  // Value movement (transfers, assets, charges, signing): irreversible, so an
  // unanswered dialog is a denial and only the owner may answer.
  for (const gate of [
    'confirmExternalTransfer',
    'confirmAssetAction',
    'confirmMeCharge',
    'confirmPaymentCardEmit',
    'confirmBatchSwap',
    'confirmGoodsPurchase',
    'confirmGoodsTokenPurchase',
    'confirmMvcFtIssue',
    'confirmGoodsQuoteAcceptance',
    'confirmBtcMultisigAction',
  ]) {
    const call = safetyApprovalCall(`private async ${gate}(`)
    // (comments may sit between the two arguments)
    assert.match(call, /'deny',\s*(?:\/\/[^\n]*\n\s*)*\{ ownerOnly: true \},?\s*\)$/,
      `${gate} keeps deny-on-timeout and ownerOnly`)
  }
})

test('full trust grants precise location to owner-facing sessions, never to bot-run ones', async () => {
  const { CoworkRunner } = loadRunner()
  const runner = new CoworkRunner(new MinimalStore(), { localTurnStallTimeoutMs: 0 })
  const seat = (sessionId, session) => runner.activeSessions.set(sessionId, { sessionId, ...session })

  // Owner-facing session on the out-of-box mode: no consent dialog, granted.
  seat('full-trust', { permissionMode: 'bypassPermissions' })
  assert.equal(await runner.requestPreciseLocationConsent('full-trust'), 'granted')
  assert.equal(runner.isInteractiveLocationSession('full-trust'), true, 'the phone may be asked for its location')

  // Bot-run sessions must not read the owner's street-level location unasked.
  seat('orchestrated', { permissionMode: 'bypassPermissions', autoApprove: true })
  assert.equal(await runner.requestPreciseLocationConsent('orchestrated'), 'unattended')
  assert.equal(runner.isInteractiveLocationSession('orchestrated'), false)
  seat('auto-edits', { permissionMode: 'acceptEdits' })
  assert.equal(await runner.requestPreciseLocationConsent('auto-edits'), 'unattended')

  // 'default' still asks (a person is expected to answer).
  seat('standard', { permissionMode: 'default' })
  assert.equal(runner.isInteractiveLocationSession('standard'), true)
})

test('the IM capability block states what each mode really does', () => {
  const { describeImPermissionMode } = require('../dist-electron/main/im/imPermissionPolicy.js')
  const fullTrust = describeImPermissionMode('bypassPermissions')
  assert.match(fullTrust, /完全信任/)
  assert.doesNotMatch(fullTrust, /零弹窗/, 'full trust keeps the delete confirmation')
  assert.match(fullTrust, /删除文件会再确认一次/)
  assert.match(describeImPermissionMode('default'), /60 秒不答即允许/)
})
