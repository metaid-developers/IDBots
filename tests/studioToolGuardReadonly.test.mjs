import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Direct regression suite for the Studio Twin bash tool guard (src/main/libs/studioToolGuard.ts).
//
// Covers the WTL batch-3 H2 fixes:
//   1. GIT_READONLY_SUBCOMMANDS gains the pure-read pipeline subcommands
//      (for-each-ref / rev-list / show-ref / merge-base / name-rev / count-objects);
//   2. `git branch` mirrors `git tag`'s listFlag shape: positional arguments are
//      pattern arguments when --list/-l is present, while every mutating flag
//      (-[dDmMcCf], --delete/--move/--copy/--force) stays denied;
//   3. scanBashSegmentsAndRedirects skips heredoc bodies (<<[-]DELIM ... DELIM) so
//      literal `>` characters inside the body no longer produce phantom redirect
//      targets, while real redirections on the heredoc start line are still caught.
//
// The must-stay-denied cases are the regression red line: branch mutations,
// mutating git subcommands, real shell redirections and tee writes.

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const require = Module.createRequire(import.meta.url);
const studioGuard = require('../dist-electron/main/libs/studioToolGuard.js');

function bashVerdict(command) {
  return studioGuard.evaluateStudioTwinToolGuard({
    isStudioTwinFrontOffice: true,
    toolName: 'bash',
    toolInput: { command },
    workspaceRoot: repoRoot,
  });
}

function expectAllow(command) {
  const verdict = bashVerdict(command);
  assert.deepEqual(verdict, { action: 'allow' }, `expected bash to allow: ${command}`);
}

function expectDeny(command, reasonPattern = /Chief-of-Staff boundary|local_worker_delegate/) {
  const verdict = bashVerdict(command);
  assert.equal(verdict.action, 'deny', `expected bash to deny: ${command}`);
  assert.match(verdict.reason, reasonPattern, `deny reason mismatch for: ${command}`);
}

test('H2 guard: heredoc bodies are not scanned as command text (no phantom redirections)', () => {
  // C1 control: quoted heredoc body, quotes balanced — allowed before and after the fix.
  expectAllow(`python3 - <<'PY'\nhtml = "<h3>title</h3>"\nprint(html)\nPY`);
  // C1b: heredoc body carries literal `>` characters (the 12-12/12-13 incident shape).
  expectAllow(`cat <<'HTML'\n<h3>title</h3>\nHTML`);
  // C1c: heredoc body with an unbalanced quote followed by `>` — the quote state of
  // the body must not corrupt the scanner.
  expectAllow(`python3 - <<'PY'\ns = "unbalanced\nprint(f"<h3>{s}</h3>")\nPY`);
  // `<<-` variant with a tab-indented delimiter line.
  expectAllow(`cat <<-HTML\n\t<div>a > b</div>\n\tHTML`);
  // No delimiter line found: FAIL CLOSED (2026-12-16 review fix). The old
  // consume-to-end fallback trusted "shell also sees stdin to EOF" — but a
  // delimiter the shell joins differently makes that wrong, so a missing
  // delimiter line is now a hard deny.
  expectDeny(`python3 - <<'PY'\nprint("x > y")\n`, /heredoc delimiter line not found/);
});

test('H2 guard: heredoc delimiter word parsing matches shell semantics (2026-12-16 review)', () => {
  // newfish case 1 — backslash-newline line continuation inside the delimiter
  // word: bash joins `EO\<newline>F` into the single word `EOF` BEFORE matching
  // body lines, so the trailing line is a real command again. The guard must
  // compute the same delimiter and catch the rm after the heredoc closes.
  expectDeny(`cat <<EO\\\nF\nbody\nEOF\nrm -rf /tmp/idbots-continuation-victim`, /rm/);
  // Same shape stays benign without the trailing command.
  expectAllow(`cat <<EO\\\nF\nbody\nEOF`);
  // newfish case 2 — partially quoted delimiter: `<<E"OF"` and `<<'E'OF` are
  // the shell word `EOF` after quote removal; a parser that keeps the quote
  // characters never finds the body terminator and swallows the redirect.
  expectDeny(`cat <<E"OF"\nEOF\necho hi > /tmp/idbots-quoted-victim`, /redirection to "\/tmp\/idbots-quoted-victim"/);
  expectDeny(`cat <<'E'OF\nEOF\necho hi > /tmp/idbots-quoted-victim2`, /redirection to "\/tmp\/idbots-quoted-victim2"/);
  // Quote-removed delimiters still skip the body when benign.
  expectAllow(`cat <<E"OF"\nEOF`);
  expectAllow(`cat <<'E'OF\nEOF`);
  // Quoted delimiters keep working (control).
  expectAllow(`cat <<'EOF'\nhello > world\nEOF`);
});

test('H2 guard: arithmetic-context << is not a heredoc operator (2026-12-16 review)', () => {
  // newfish case 3 — `$[...]` arithmetic: `<<` is a left shift there; the old
  // parser read the delimiter as `2]` and swallowed the redirect line.
  expectDeny(`echo $[1 << 2]\necho hi > /tmp/idbots-arith-victim`, /redirection to "\/tmp\/idbots-arith-victim"/);
  // `$(( ))` and `(( ))` spellings.
  expectDeny(`echo $(( 1 << 3 ))\necho hi > /tmp/idbots-arith-victim2`, /redirection to "\/tmp\/idbots-arith-victim2"/);
  expectDeny(`echo (( 1 << 3 ))\necho hi > /tmp/idbots-arith-victim3`, /redirection to "\/tmp\/idbots-arith-victim3"/);
  // Arithmetic shifts alone stay allowed (no phantom heredoc, no deny).
  expectAllow(`echo $[1 << 2]`);
  expectAllow(`echo $(( 1 << 3 ))`);
  expectAllow(`(( 6 << 1 ))`);
  // Real heredocs inside command substitution still scan normally.
  expectAllow(`x=$(cat <<EOF\nfoo > bar\nEOF)`);
  // Arithmetic loop increments must not skip trailing `;` or `>` right after
  // `$[...]`, `$((...))`, or `((...))`, and inner grouping parens must not
  // close arithmetic prematurely.
  expectDeny(`((1<<2));rm -rf /tmp/idbots-arith-trailing-rm`, /rm/);
  expectDeny(`echo $((1<<2))>/tmp/idbots-arith-trailing-redirect`, /redirection to "\/tmp\/idbots-arith-trailing-redirect"/);
  expectDeny(`echo $[1<<2];rm -rf /tmp/idbots-bracket-trailing-rm`, /rm/);
  expectDeny(`echo $((1+(2+3)))>/tmp/idbots-nested-paren-redirect`, /redirection to "\/tmp\/idbots-nested-paren-redirect"/);
  expectDeny(`echo $(( (1 + 2) << 1 ))\necho hi > /tmp/idbots-nested-paren-shift`, /redirection to "\/tmp\/idbots-nested-paren-shift"/);
  expectAllow(`echo $(( (1 + 2) << 1 ))`);
  expectAllow(`echo $(( ((1 + 2) + 3) << 1 ))`);
  expectAllow(`echo $[ a[0] << 1 ]`);
});

test('H2 guard: unquoted heredocs scan $(...) and backticks while quoted heredocs stay literal', () => {
  // Unquoted heredoc executes command substitutions even inside single quotes.
  expectDeny(`cat <<EOF\n$(rm -rf /tmp/idbots-unquoted-heredoc-cmdsub)\nEOF`, /rm/);
  expectDeny(`cat <<EOF\n'$(rm -rf /tmp/idbots-unquoted-heredoc-sq-cmdsub)'\nEOF`, /rm/);
  expectDeny(`cat <<EOF\n\`rm -rf /tmp/idbots-unquoted-heredoc-backtick\`\nEOF`, /rm/);
  expectDeny(`cat <<EOF\n$(echo hi > /tmp/idbots-unquoted-heredoc-redir)\nEOF`, /redirection to "\/tmp\/idbots-unquoted-heredoc-redir"/);
  // Backslash-newline continuation on delimiter leaves heredoc unquoted in bash.
  expectDeny(`cat <<EO\\\nF\n$(rm -rf /tmp/idbots-cont-unquoted-cmdsub)\nEOF`, /rm/);
  // Double-escaped backslash before $(...) still executes the command substitution.
  expectDeny(`cat <<EOF\n\\\\$(rm -rf /tmp/idbots-double-bs-cmdsub)\nEOF`, /rm/);
  // Escaped `$` / backtick and quoted delimiters suppress command substitution.
  expectAllow(`cat <<EOF\n\\$(rm -rf /tmp/idbots-escaped-cmdsub)\n\\\`rm -rf /tmp/idbots-escaped-bt\\\`\nEOF`);
  expectAllow(`cat <<'EOF'\n$(rm -rf /tmp/idbots-quoted-heredoc)\nEOF`);
  expectAllow(`cat <<E"OF"\n$(rm -rf /tmp/idbots-partial-quoted-heredoc)\nEOF`);
  expectAllow(`cat <<\\EOF\n$(rm -rf /tmp/idbots-bs-quoted-heredoc)\nEOF`);
  expectAllow(`cat <<EOF\n$(( (1 + 2) << 1 ))\nEOF`);
  expectDeny(`cat <<EOF\nhello\\\nEOF\n$(rm -rf /tmp/idbots-linecont-body)\nEOF`, /rm/);
});

test('H2 guard: shell # comments do not trigger heredocs and multiple heredocs queue FIFO', () => {
  // Commented-out heredoc operator must not swallow the following command line.
  expectDeny(`# <<'EOF'\nrm -rf /tmp/idbots-comment-heredoc`, /rm/);
  expectDeny(`git status # <<'EOF'\nrm -rf /tmp/idbots-inline-comment-heredoc`, /rm/);
  // Comment after a real heredoc operator still lets `\n` consume the body.
  expectAllow(`cat <<'EOF' # start comment\nhello > world\nEOF`);
  // Mid-word `#` is NOT a comment (`foo#bar`, `$((16#ff))`, `<<EOF#1`).
  expectAllow(`echo foo#bar`);
  expectAllow(`echo $((16#ff))`);
  expectAllow(`cat <<EOF#1\nhello > world\nEOF#1`);
  // `#` comment inside `$(...)` with `)` does not close `$(...)` prematurely.
  expectDeny(`x=$(\n  # comment with )\n  rm -rf /tmp/idbots-cmdsub-comment\n)`, /rm/);
  // Multiple heredocs on the same operator line consume bodies in FIFO order.
  expectAllow(`cat <<'A' <<'B'\nfirst > body\nA\nsecond > body\nB`);
  expectDeny(`cat <<'A' <<B\n$(echo safe)\nA\n$(rm -rf /tmp/idbots-fifo-second)\nB`, /rm/);
  expectDeny(`cat <<A <<B\nfirst\nB\nsecond\nA`, /heredoc delimiter line not found/);
});

test('H2 guard: real redirections remain denied (the heredoc skip must not leak them)', () => {
  // Real redirect on the heredoc START line (after the operator) is still caught.
  expectDeny(`cat <<EOF > docs/note.md\nhi\nEOF`);
  // Plain real redirection (repro C3 control).
  expectDeny(`echo hi > /tmp/idbots-real-redirect.txt`);
  // Append redirection.
  expectDeny(`echo hi >> /tmp/idbots-real-append.txt`);
  // tee write.
  expectDeny(`echo hi | tee /tmp/idbots-tee-write.txt`);
});

test('H2 guard: pure-read git pipeline subcommands are whitelisted', () => {
  expectAllow(`git for-each-ref --format='%(refname:short)' refs/heads`);
  expectAllow(`git rev-list --count HEAD`);
  expectAllow(`git show-ref`);
  expectAllow(`git merge-base main origin/main`);
  expectAllow(`git name-rev HEAD`);
  expectAllow(`git count-objects -v`);
});

test('H2 guard: git branch --list treats positional arguments as patterns', () => {
  // Pattern argument with --list (previously misread as a new branch name).
  expectAllow(`git branch --list 'wtl-*'`);
  // Bare --list (already allowed before the fix; kept as a control).
  expectAllow(`git branch --list`);
  // Short -l form.
  expectAllow(`git branch -l 'wtl-*'`);
});

test('H2 guard: git branch mutations stay denied (listFlag must not override mutating flags)', () => {
  expectDeny(`git branch -D wtl-stale`);
  expectDeny(`git branch --delete wtl-feature`);
  expectDeny(`git branch newbranch`);
  expectDeny(`git branch -m old new`);
  expectDeny(`git branch --move old new`);
  expectDeny(`git branch --copy old new`);
  expectDeny(`git branch -f newbranch`);
  expectDeny(`git branch --force newbranch`);
  // A mutating flag wins even when --list is also present.
  expectDeny(`git branch --list -D wtl-stale`);
});

test('H2 guard: mutating git subcommands stay denied', () => {
  expectDeny(`git push origin main`);
  expectDeny(`git fetch origin`);
  expectDeny(`git merge other-branch`);
});
