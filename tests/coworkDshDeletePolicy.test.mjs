// DSH host tool policy — delete-class confirmation matrix: the delete ask
// fires under 'default' AND full trust (bypassPermissions) — file deletion is
// the one authorization dialog full trust keeps (owner ruling 2026-12-06) —
// while acceptEdits skips it, matching the Claude path's canUseTool.
// Unconditional asking once hung unattended worker sessions (acceptEdits)
// forever on `rm -rf` cleanup steps; that cannot recur: an unattended
// (autoApprove) session never prompts at all, and an unanswered confirmation
// resolves as allow.
//
// Requires: npm run compile:electron.

import assert from 'node:assert/strict'
import test from 'node:test'
import Module from 'node:module'

const require = Module.createRequire(import.meta.url)

function loadRunner() {
  const originalLoad = Module._load
  Module._load = function patchedLoad(request) {
    if (request === 'electron') {
      return {
        app: {
          isPackaged: false,
          getAppPath: () => process.cwd(),
          getPath: (name) => `/tmp/idbots-delete-policy-${name}`,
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

const DELETE_COMMANDS = [
  'rm -rf /tmp/some-dir',
  'find . -name "*.log" -delete',
  'git clean -fd',
]
const SAFE_COMMAND = 'ls -la'

test('DC-83C: a margin variable in a quoted Python verification is not a file delete', async () => {
  const { CoworkRunner } = loadRunner()
  const runner = new CoworkRunner(new MinimalStore(), { localTurnStallTimeoutMs: 0 })
  const lines = [
    'cd "/workspace/shift notes" && python3 - <<\'EOF\'',
    'import hashlib, re, math',
    'raw = open("draft.md", "rb").read()',
    'def ref(n): return (n, n+1, n+2, n+3, n+4)',
    'for n, demand, gap, p, supply, margin in rows:',
    '    rd, rg, rp, rs, rm = ref(n)',
    '    checks = (demand == rd, gap == rg, p == rp, supply == rs, margin == rm)',
    '    print(f"ref=({rd},{rg},{rp},{rs},{rm})")',
    'EOF',
    'shasum -a 256 draft.md && find . -type f | sort',
  ]
  const command = lines.join('\n')
  for (const mode of ['default', 'bypassPermissions']) {
    runner.activeSessions.set('review', { sessionId:'review', permissionMode:mode })
    assert.equal((await runner.evaluateDshToolPolicy('review', 'bash', { command })).decision, 'allow')
  }
  assert.equal(runner.isDeleteOperation('Bash', {cmd:command}), false)
  assert.equal(runner.isDeleteOperation('bash', {script:command.replaceAll('rm','marginExpected')}), false)
  for (const candidate of [
    ...DELETE_COMMANDS.map(s => command + '\n' + s),
    ...DELETE_COMMANDS.map(s => s + ' && ' + command),
    command.replace('EOF\nshasum', 'os.unlink(path)\nEOF\nshasum'),
    command.replace('EOF\nshasum', 'os.remove(path)\nEOF\nshasum'),
    command.replace('EOF\nshasum', 'subprocess.run(["rm", path])\nEOF\nshasum'),
    command.replace('EOF\nshasum', 'rm(path)\nEOF\nshasum'),
    command.replace('EOF\nshasum', 'print("rm data")\nEOF\nshasum'),
    command.replace('EOF\nshasum', 'rm data\nEOF\nshasum'),
    command.replace('python3 -', 'sh'),
    command.replace("<<'EOF'", '<<EOF'),
    command.replace('\nEOF\n', '\nNO_END\n'),
    command.replace('import hashlib, re, math', 'payload = """'),
    command.replace('import hashlib, re, math', '# rm -r old'),
    'rm = file',
    'python3 -c "os.unlink(path)"',
  ]) {
    assert.equal(runner.isDeleteOperation('bash', {command:candidate}), true, candidate)
  }
})

test('evaluateDshToolPolicy asks for deletes under default and full trust, never under acceptEdits', async () => {
  const { CoworkRunner } = loadRunner()
  const runner = new CoworkRunner(new MinimalStore(), { localTurnStallTimeoutMs: 0 })
  const policy = async (toolName, toolInput, permissionMode) => {
    if (permissionMode !== null) {
      runner.activeSessions.set('s1', { sessionId: 's1', permissionMode })
    } else {
      runner.activeSessions.delete('s1')
    }
    return runner.evaluateDshToolPolicy('s1', toolName, toolInput)
  }

  for (const command of DELETE_COMMANDS) {
    // 'default' keeps the human confirmation (foreground interactive use).
    assert.equal((await policy('bash', { command }, 'default')).decision, 'ask', `default asks for: ${command}`)
    // A live full-trust session with no turn signal cannot run the delete
    // confirmation itself, so it fails closed: an `ask` would come back through
    // the kernel's approval round-trip, where full trust auto-allows. (These
    // fixture sessions carry no abortController; the real dialog path — the
    // owner's one carved-out dialog under full trust, 2026-12-06 — is driven in
    // the test below.)
    assert.equal((await policy('bash', { command }, 'bypassPermissions')).decision, 'deny', `full trust fails closed without a turn signal: ${command}`)
    // acceptEdits skips it, exactly like the Claude path — unconditional
    // asking was the permanent-hang regression after the DSH kernel switch.
    assert.equal((await policy('bash', { command }, 'acceptEdits')).decision, 'allow', `acceptEdits allows: ${command}`)
    // No active session (orphan policy request): fail closed to ask.
    assert.equal((await policy('bash', { command }, null)).decision, 'ask', `no-session asks for: ${command}`)
  }

  // Non-delete commands stay allowed in every mode (bash policy gate).
  for (const mode of ['default', 'acceptEdits', 'bypassPermissions']) {
    assert.equal((await policy('bash', { command: SAFE_COMMAND }, mode)).decision, 'allow', `${mode} allows non-delete bash`)
  }

  // Plan mode still denies mutating tools ahead of the delete check.
  assert.equal((await policy('bash', { command: SAFE_COMMAND }, 'plan')).decision, 'deny', 'plan denies non-read-only bash')
  // Direct delete-named tools ask under default and full trust too.
  assert.equal((await policy('delete', { path: '/tmp/x' }, 'default')).decision, 'ask', 'delete tool asks under default')
  assert.equal((await policy('delete', { path: '/tmp/x' }, 'bypassPermissions')).decision, 'deny', 'delete tool fails closed without a turn signal')
  assert.equal((await policy('delete', { path: '/tmp/x' }, 'acceptEdits')).decision, 'allow', 'delete tool allowed under acceptEdits')
})

// The real full-trust path: a live session (turn signal present) runs the
// delete confirmation dialog itself. An approved dialog proceeds — and so does
// an unanswered one, because the dialog is stamped allow-on-timeout (owner
// ruling 2026-12-06) — while a refused one denies. Nothing else opens a dialog.
test('full trust confirms file deletion through the safety dialog and lets an unanswered one proceed', async () => {
  const { CoworkRunner } = loadRunner()
  const runner = new CoworkRunner(new MinimalStore(), { localTurnStallTimeoutMs: 0 })
  runner.activeSessions.set('s1', {
    sessionId: 's1',
    permissionMode: 'bypassPermissions',
    abortController: new AbortController(),
    workspaceRoot: '/workspace',
  })
  const policy = (toolName, toolInput) => runner.evaluateDshToolPolicy('s1', toolName, toolInput)

  const dialogAsks = []
  let dialogOutcome = 'approved'
  runner.requestSafetyApproval = async (...args) => {
    dialogAsks.push(args)
    return dialogOutcome
  }

  const rm = ['bash', { command: 'rm -rf ./cache' }]
  assert.equal((await policy(...rm)).decision, 'allow', 'an approved delete proceeds')
  assert.equal(dialogAsks.length, 1, 'the delete opened exactly one dialog')
  // requestSafetyApproval(sessionId, signal, activeSession, question, toolName, toolInput, timeoutDefault)
  assert.equal(dialogAsks[0][6], 'allow', 'the dialog is stamped allow-on-timeout')
  assert.match(dialogAsks[0][3], /删除|delete/i, 'the dialog names the deletion')
  assert.match(dialogAsks[0][3], /60/, 'the dialog states what an unanswered one resolves to')

  dialogOutcome = 'denied'
  const refused = await policy(...rm)
  assert.equal(refused.decision, 'deny', 'a refused delete is denied')
  assert.match(refused.reason ?? '', /denied by user/)

  // Everything that is not a deletion runs with no dialog at all.
  dialogAsks.length = 0
  dialogOutcome = 'approved'
  for (const [toolName, toolInput] of [
    ['bash', { command: 'ls -la' }],
    ['bash', { command: 'pnpm install' }],
    ['bash', { command: 'git commit -m "ship"' }],
    ['write', { file_path: 'notes.md', content: 'x' }],
    ['edit', { file_path: 'notes.md', old_string: 'x', new_string: 'y' }],
  ]) {
    assert.equal((await policy(toolName, toolInput)).decision, 'allow', `${toolName} ${JSON.stringify(toolInput)} needs no dialog`)
  }
  assert.equal(dialogAsks.length, 0, 'full trust shows no authorization dialog for non-delete work')
})

// Full trust is the out-of-box mode, so the unattended posture must follow it:
// an autoApprove session under full trust handles deletes exactly like the
// default-mode one above — workspace-scoped auto decision, never a prompt.
test('full-trust autoApprove sessions auto-decide deletes by workspace scope (never ask)', async () => {
  const { CoworkRunner } = loadRunner()
  const runner = new CoworkRunner(new MinimalStore(), { localTurnStallTimeoutMs: 0 })
  runner.activeSessions.set('s1', {
    sessionId: 's1',
    permissionMode: 'bypassPermissions',
    autoApprove: true,
    workspaceRoot: '/workspace',
  })
  const policy = (toolName, toolInput) => runner.evaluateDshToolPolicy('s1', toolName, toolInput)
  for (const [toolName, toolInput] of [
    ['bash', { command: 'rm -rf ./dist' }],
    ['delete', { path: 'sub/file.txt' }],
  ]) {
    const result = await policy(toolName, toolInput)
    assert.equal(result.decision, 'review', `in-workspace delete goes to the auto reviewer: ${JSON.stringify(toolInput)}`)
  }
  for (const [toolName, toolInput] of [
    ['bash', { command: 'rm -rf /tmp/some-dir' }],
    ['bash', { command: 'rm -rf ~/some-dir' }],
    ['delete', { path: '/tmp/x' }],
  ]) {
    const result = await policy(toolName, toolInput)
    assert.equal(result.decision, 'deny', `outside/unverifiable delete is denied: ${JSON.stringify(toolInput)}`)
    assert.match(result.reason ?? '', /workspace|工作区/i, 'deny reason explains the workspace boundary')
  }
  // Non-delete work is untouched by the delete policy.
  assert.equal((await policy('bash', { command: 'ls -la' })).decision, 'review')
  assert.equal((await policy('write', { file_path: 'notes.md', content: 'x' })).decision, 'review')
})

// autoApprove (unattended: A2A conversations, orchestrator/worker turns) must
// NEVER block on a human confirmation — deletes are auto-decided by workspace
// scope: anything outside or not statically verifiable is auto-denied so the
// agent routes around it. Since the 0.2.2 headless auto-review integration,
// the calls the old path blind-allowed (provably-inside deletions and other
// mutating work) now go to the session's own model for a pre-execution review
// (decision "review") instead — the reviewer's risk tiers decide allow/deny,
// and denial is final. The workspace boundary guard still fires FIRST, so
// out-of-workspace deletes deny exactly as before.
test('autoApprove sessions auto-decide deletes by workspace scope (never ask)', async () => {
  const { CoworkRunner } = loadRunner()
  const runner = new CoworkRunner(new MinimalStore(), { localTurnStallTimeoutMs: 0 })
  runner.activeSessions.set('s1', {
    sessionId: 's1',
    permissionMode: 'default',
    autoApprove: true,
    workspaceRoot: '/workspace',
  })
  const policy = (toolName, toolInput) => runner.evaluateDshToolPolicy('s1', toolName, toolInput)
  const REVIEW = [
    ['bash', { command: 'rm -rf ./dist' }],
    ['bash', { command: 'rm -rf sub/dir && echo done' }],
    ['bash', { command: 'cd sub && rm -rf x' }],
    ['bash', { command: 'rm -rf "quoted dir"' }],
    ['bash', { command: 'find . -name "*.log" -delete' }],
    ['bash', { command: 'git clean -fd' }],
    // The delete keyword inside quoted output text is not a deletion.
    ['bash', { command: 'echo "rm -rf done"' }],
    ['bash', { command: 'bash -c "rm -rf ./x"' }],
    ['bash', { command: 'ls -la' }],
    ['delete', { path: 'sub/file.txt' }],
    ['delete', { path: './cache' }],
  ]
  for (const [toolName, toolInput] of REVIEW) {
    const result = await policy(toolName, toolInput)
    assert.equal(result.decision, 'review', `autoApprove hands in-workspace work to the auto reviewer: ${JSON.stringify(toolInput)}`)
  }
  const DENY = [
    ['bash', { command: 'rm -rf /tmp/some-dir' }],
    ['bash', { command: 'rm -rf ../outside' }],
    ['bash', { command: 'rm -rf ~/some-dir' }],
    ['bash', { command: 'rm -rf $CACHE_DIR/x' }],
    ['bash', { command: 'cd /tmp && rm -rf x' }],
    ['bash', { command: 'find /tmp -delete' }],
    ['bash', { command: 'bash -c "rm -rf /tmp/x"' }],
    // Unattributable delete keyword (xargs) fails closed.
    ['bash', { command: 'echo x | xargs rm -rf' }],
    ['delete', { path: '/tmp/x' }],
    ['delete', { path: '../outside.txt' }],
  ]
  for (const [toolName, toolInput] of DENY) {
    const result = await policy(toolName, toolInput)
    assert.equal(result.decision, 'deny', `autoApprove denies outside/unverifiable: ${JSON.stringify(toolInput)}`)
    assert.match(result.reason ?? '', /workspace|工作区/i, 'deny reason explains the workspace boundary')
  }
  // An autoApprove delete decision never produces an interactive ask.
  assert.equal((await policy('bash', { command: 'rm -rf /tmp/some-dir' })).decision !== 'ask', true)
})
