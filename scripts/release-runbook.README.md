# IDBots Release Runbook

Tracks a tag-driven IDBots release from version bump to live `update.json`.
It keeps progress in `.release-runbook.json` (gitignored), so a release can be
resumed after an interrupted session without re-reading every SOP section.

## Preflight (run BEFORE opening a release window)

```bash
pnpm run release:preflight 1.2.0        # optional target version
node scripts/release-preflight.mjs 1.2.0 --offline   # skip network checks
node scripts/release-preflight.mjs --json            # machine-readable
```

Automates the core of release SOP §0.5 / §A1 and exits non-zero on any FAIL:

- repository state: branch is `main`, working tree clean, `main == origin/main`
- version: `package.json` is three-part semver; the target version is greater
  and its `vX.Y.Z` tag is free locally and on origin
- main CI: the latest `Build/Release` run on main is green on all three
  platforms on the exact `main` commit, and its Windows signing smoke
  (SimplySign) succeeded. A pure version-bump commit (gate-skipped run) is
  resolved through its parent's green run.
- runner and queue: `win-sign` online and not busy; no queued/in-progress runs
- certificates: `download.idbots.ai` and `idbots.ai` valid for >= 30 days
- electron-builder toolset mirror (`npmmirror`) reachable — the Windows
  signing runner fetches electron-builder 26 toolsets through it
- live `update.json` matches `package.json`; assist-base production probes
- local disk: >= 3 GiB free in `~/Downloads`

## Commands

```bash
pnpm run release:runbook init 0.7.0      # a forwarded "--" is tolerated too
pnpm run release:runbook status
pnpm run release:runbook next
pnpm run release:runbook mark bump
pnpm run release:runbook local
pnpm run release:runbook check
pnpm run release:runbook monitor
pnpm run release:runbook download
pnpm run release:runbook download --gh-only
pnpm run release:runbook oss
pnpm run release:runbook website
```

## Phase map

- `init` records the target version/tag in the state file.
- `next` prints the next action for the current phase. Manual steps such as the
  version-bump commit, dev-journal Buzz, merge, and annotated tag can be marked
  with `mark bump` after they finish so the next phase starts where expected.
- `local` runs the local build/runtime gates from the release SOP. Run it from
  the release-branch worktree after the version bump, before pushing the tag.
- `check` verifies local/remote `main`, the annotated tag, and the GitHub
  Release (not draft/prerelease).
- `monitor` waits on the tag-triggered GitHub Actions run and records the
  elapsed time.
- `download` fetches the manifests and installers and verifies them before
  recording `exeSha256`:
  - `latest*.yml` come from the overseas CDN (`download.idbots.ai`) — they are
    deliberately not mirrored to the mainland bucket (SOP §9.5);
  - installers try `https://dl.idbots.world` (mainland CDN, fast in China) then
    `https://download.idbots.ai`, fetched with `aria2c -x8` (falls back to
    `curl -C - --speed-limit` when aria2c is absent), then `gh release download`
    as the last resort;
  - every file is checked against the manifest `sha512`/`size` and the GitHub
    Release asset digest (`sha256:…`) before the accepted partial is renamed
    into place; an existing file is skipped only when its hash still matches,
    and a partial download is kept as `<name>.part` so the next source (or a
    re-run) resumes instead of starting over;
  - `--gh-only` bypasses the CDNs and uses `gh release download` directly.
- `oss` uploads the four objects to OSS with public-read ACL and the correct
  cache headers, starts the CDN prewarm task, and polls it to Complete/100%.
- `website` checks the live `https://idbots.ai/update.json` version against the
  runbook state.

Secrets are read from the existing local handoff docs and passed only to child
processes through environment variables; they are never stored in the state
file or printed.

## Resume

After each command completes, run `status` to see which phases are done. A
command can be re-run safely; completed phases are not erased.
