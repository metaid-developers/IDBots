#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * IDBots release preflight — the automatable core of the release SOP §0.5 / §A1.
 *
 * Run this BEFORE opening a release window. It answers the questions that used
 * to live only in a hand-run checklist:
 *   - is main the checked-out branch, clean and aligned with origin?
 *   - is package.json a three-part semver, and is the target version a fresh one?
 *   - is the latest main Build/Release run green on all three platforms, on the
 *     exact main commit, and did its Windows signing smoke (SimplySign) pass?
 *   - is the win-sign runner online and idle, with no queued/in_progress runs?
 *   - are the download and site certificates valid for >= 30 days?
 *   - is the npmmirror electron-builder toolset mirror reachable (the Windows
 *     signing runner fetches electron-builder 26 toolsets through it)?
 *   - does the live update.json match package.json, and is the assist-base
 *     production contract answering?
 *
 * Exit code 0 = no FAIL. WARN items are risks to read before proceeding.
 *
 * Usage:
 *   node scripts/release-preflight.mjs [version] [--offline] [--json]
 *   pnpm run release:preflight 1.2.0
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tls from "node:tls";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const REPO = "metaid-developers/IDBots";
const MIN_CERT_DAYS = 30;
const MIN_FREE_BYTES = 3 * 1024 ** 3;
const BUILD_JOB_MARKERS = ["windows-signer", "macos-latest", "macos-15-intel"];

// ---------- exported pure helpers (unit-tested) ----------

export function parseArgs(argv) {
  const args = { version: null, offline: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--") continue;
    if (a === "--offline") args.offline = true;
    else if (a === "--json") args.json = true;
    else if (a === "-h" || a === "--help") args.help = true;
    else if (a.startsWith("--version=")) args.version = a.slice("--version=".length);
    else if (!a.startsWith("-") && args.version === null) args.version = a;
  }
  return args;
}

export function isSemver(value) {
  return /^\d+\.\d+\.\d+$/.test(String(value ?? "").trim());
}

export function compareSemver(a, b) {
  const left = String(a).split(".").map(Number);
  const right = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

const shortSha = (sha) => String(sha || "").slice(0, 9);

/**
 * Decide whether a main Build/Release run allows a release to start.
 * `jobs` is the run's job list (each { name, conclusion, steps? }).
 */
export function evaluateMainRun({ run, jobs, mainSha }) {
  if (!run) return { status: "FAIL", detail: "no Build/Release run found for the current main commit" };
  if (run.status !== "completed") {
    return { status: "FAIL", detail: `latest main run ${run.id} is ${run.status} — wait for it to finish` };
  }
  if (run.conclusion !== "success") {
    return { status: "FAIL", detail: `latest main run ${run.id} (${shortSha(run.head_sha)}) concluded ${run.conclusion}` };
  }
  if (run.head_sha !== mainSha) {
    return {
      status: "FAIL",
      detail: `latest main run is for ${shortSha(run.head_sha)} but main is ${shortSha(mainSha)} — wait for a green run on the exact commit`,
    };
  }
  const buildJobs = (jobs || []).filter((job) => String(job.name || "").startsWith("build ("));
  const missing = BUILD_JOB_MARKERS.filter((marker) => !buildJobs.some((job) => String(job.name).includes(marker)));
  if (missing.length > 0) {
    return {
      status: "FAIL",
      detail: `main run ${run.id} is missing build job(s): ${missing.join(", ")} (only ${buildJobs.length} build job(s) recorded)`,
    };
  }
  const notGreen = buildJobs.filter((job) => job.conclusion !== "success");
  if (notGreen.length > 0) {
    return {
      status: "FAIL",
      detail: `main run ${run.id} build job(s) not green: ${notGreen.map((job) => `${job.name}=${job.conclusion || job.status}`).join("; ")}`,
    };
  }
  const winJob = buildJobs.find((job) => String(job.name).includes("windows-signer"));
  const smoke = (winJob.steps || []).find((step) => /Smoke-test the signing service/.test(String(step.name || "")));
  if (!smoke) {
    return { status: "WARN", detail: `run ${run.id} green on 3 platforms, but the Windows signing smoke step is not recorded (SimplySign not proven)` };
  }
  if (smoke.conclusion !== "success") {
    return { status: "FAIL", detail: `Windows signing smoke (SimplySign) concluded ${smoke.conclusion || smoke.status}` };
  }
  return { status: "PASS", detail: `run ${run.id} ${shortSha(run.head_sha)}: gate + 3 platform build jobs green; Windows signing smoke passed` };
}

/** A pure version-bump commit is the single case whose main run is gate-skipped. */
export function isPureVersionBumpFiles(changedFiles) {
  const files = (changedFiles || []).map((f) => String(f).trim()).filter(Boolean);
  return files.length === 1 && files[0] === "package.json";
}

export function summarizeResults(results) {
  const counts = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const result of results) {
    if (result.status === "PASS") counts.pass += 1;
    else if (result.status === "WARN") counts.warn += 1;
    else if (result.status === "FAIL") counts.fail += 1;
    else counts.skip += 1;
  }
  return counts;
}

// ---------- command / network helpers ----------

function sh(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || REPO_ROOT,
    encoding: "utf8",
    timeout: options.timeout ?? 20000,
    input: options.input,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: (result.stdout || "").trim(),
    stderr: (result.stderr || "").trim(),
    error: result.error ? result.error.message : null,
  };
}

function certExpiry(host, timeoutMs = 10000) {
  return new Promise((resolvePromise) => {
    let settled = false;
    let socket = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try {
        if (socket) socket.destroy();
      } catch {
        // ignore
      }
      resolvePromise(value);
    };
    try {
      socket = tls.connect({ host, port: 443, servername: host, timeout: timeoutMs }, () => {
        try {
          const cert = socket.getPeerCertificate();
          if (!cert || !cert.valid_to) return finish({ ok: false, error: "no peer certificate" });
          const validMs = Date.parse(cert.valid_to);
          finish({
            ok: true,
            validTo: cert.valid_to,
            days: Number.isFinite(validMs) ? Math.floor((validMs - Date.now()) / 86400000) : -1,
          });
        } catch (error) {
          finish({ ok: false, error: error.message });
        }
      });
      socket.on("timeout", () => finish({ ok: false, error: "tls timeout" }));
      socket.on("error", (error) => finish({ ok: false, error: error.message }));
    } catch (error) {
      finish({ ok: false, error: error.message });
    }
  });
}

async function headReachable(url, timeoutMs = 10000) {
  try {
    const response = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(timeoutMs) });
    return [200, 206, 301, 302, 303, 307, 308].includes(response.status);
  } catch {
    return false;
  }
}

// ---------- checks ----------

async function collectResults(args) {
  const results = [];
  const add = (id, status, detail) => results.push({ id, status, detail });

  // --- local repository ---
  const branch = sh("git", ["branch", "--show-current"]);
  add(
    "repo.branch",
    branch.ok && branch.stdout === "main" ? "PASS" : "FAIL",
    branch.ok ? `branch: ${branch.stdout || "(detached)"}` : `git branch failed: ${branch.stderr || branch.error}`,
  );

  const statusOut = sh("git", ["status", "--porcelain"]);
  const dirty = statusOut.stdout.split("\n").filter(Boolean);
  add(
    "repo.clean",
    dirty.length === 0 ? "PASS" : "FAIL",
    dirty.length === 0 ? "working tree clean" : `working tree dirty: ${dirty.slice(0, 6).join(", ")}${dirty.length > 6 ? " …" : ""}`,
  );

  if (args.offline) {
    add("repo.sync", "SKIP", "offline: skipped git fetch");
  } else {
    const fetchResult = sh("git", ["fetch", "origin", "--tags", "--prune"], { timeout: 30000 });
    if (!fetchResult.ok) {
      add("repo.sync", "WARN", `git fetch failed (${fetchResult.stderr || fetchResult.error || "timeout"}) — cannot prove alignment with origin`);
    } else {
      const local = sh("git", ["rev-parse", "main"]).stdout;
      const remote = sh("git", ["rev-parse", "origin/main"]).stdout;
      add(
        "repo.sync",
        local && local === remote ? "PASS" : "FAIL",
        local === remote ? `main == origin/main (${shortSha(local)})` : `main ${shortSha(local)} != origin/main ${shortSha(remote)}`,
      );
    }
  }

  let pkg = null;
  try {
    pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  } catch {
    // reported by package.semver below
  }
  const currentVersion = pkg?.version ?? "";
  add("package.semver", isSemver(currentVersion) ? "PASS" : "FAIL", `package.json version=${currentVersion || "(missing)"}`);

  if (!args.version) {
    add("target.version", "SKIP", "pass a target version (e.g. 1.2.0) to check increment and tag collision");
  } else if (!isSemver(args.version)) {
    add("target.version", "FAIL", `target "${args.version}" is not a three-part semver X.Y.Z`);
  } else if (isSemver(currentVersion) && compareSemver(args.version, currentVersion) <= 0) {
    add("target.version", "FAIL", `target ${args.version} must be greater than package.json version ${currentVersion}`);
  } else {
    add("target.version", "PASS", `target ${args.version} > current ${currentVersion}`);
  }

  if (args.version && isSemver(args.version)) {
    const tag = `v${args.version}`;
    const localTag = sh("git", ["tag", "--list", tag]).stdout;
    if (localTag) {
      add("target.tag", "FAIL", `local tag ${tag} already exists`);
    } else if (args.offline) {
      add("target.tag", "SKIP", "offline: skipped remote tag check");
    } else {
      const remoteTag = sh("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`], { timeout: 20000 });
      if (!remoteTag.ok) add("target.tag", "WARN", `cannot query origin tag ${tag} (${remoteTag.stderr || remoteTag.error}) — check manually`);
      else if (remoteTag.stdout) add("target.tag", "FAIL", `origin already has tag ${tag}`);
      else add("target.tag", "PASS", `tag ${tag} is free locally and on origin`);
    }
  }

  // --- local disk ---
  const downloadsDir = join(homedir(), "Downloads");
  try {
    const target = existsSync(downloadsDir) ? downloadsDir : homedir();
    const stats = statfsSync(target);
    const free = Number(stats.bavail) * Number(stats.bsize);
    add("disk.downloads", free >= MIN_FREE_BYTES ? "PASS" : "FAIL", `${target}: ${(free / 1024 ** 3).toFixed(1)} GiB free (need >= 3 GiB)`);
  } catch (error) {
    add("disk.downloads", "WARN", `cannot read free space: ${error.message}`);
  }

  // --- workflow wiring (static) ---
  try {
    const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/build.yml"), "utf8");
    const mirrorOk = /ELECTRON_BUILDER_BINARIES_MIRROR:\s*https:\/\/registry\.npmmirror\.com\/-\/binary\/electron-builder-binaries/.test(workflow);
    add(
      "workflow.binaries_mirror",
      mirrorOk ? "PASS" : "WARN",
      mirrorOk
        ? "build.yml Windows packaging uses ELECTRON_BUILDER_BINARIES_MIRROR (npmmirror)"
        : "build.yml Windows packaging has no ELECTRON_BUILDER_BINARIES_MIRROR — the signing runner would fetch electron-builder toolsets from github.com (slow/flaky there)",
    );
  } catch (error) {
    add("workflow.binaries_mirror", "WARN", `cannot read build.yml: ${error.message}`);
  }

  if (args.offline) {
    for (const id of [
      "gh.api", "git.remote", "main.ci", "ci.queue", "runner.win_sign",
      "cert.download.idbots.ai", "cert.idbots.ai", "mirror.binaries", "update_json.live", "backend.assist_base",
    ]) {
      add(id, "SKIP", "offline");
    }
    return results;
  }

  // --- network: GitHub API ---
  const ghPing = sh("gh", ["api", `repos/${REPO}`, "--jq", ".full_name"], { timeout: 20000 });
  if (!ghPing.ok) {
    add("gh.api", "FAIL", `gh api unreachable: ${ghPing.stderr || ghPing.error}`);
    return results;
  }
  add("gh.api", "PASS", `gh api reachable (${ghPing.stdout})`);

  const lsRemote = sh("git", ["ls-remote", "origin", "refs/heads/main"], { timeout: 20000 });
  add(
    "git.remote",
    lsRemote.ok && lsRemote.stdout ? "PASS" : "WARN",
    lsRemote.ok && lsRemote.stdout
      ? "github.com git transport reachable"
      : "git ls-remote failed (github.com:443 blackhole?) — git push will fail; SOP §5.2 API channel is the fallback",
  );

  // --- network: main CI + queue + runner ---
  try {
    const runsRaw = sh("gh", [
      "api",
      `repos/${REPO}/actions/workflows/build.yml/runs?branch=main&per_page=10`,
      "--jq",
      "[.workflow_runs[]|{id,status,conclusion,head_sha,created_at,html_url}]",
    ], { timeout: 25000 });
    if (!runsRaw.ok) throw new Error(runsRaw.stderr || runsRaw.error);
    const runs = JSON.parse(runsRaw.stdout || "[]");
    const mainSha = sh("git", ["rev-parse", "main"]).stdout;
    const fetchJobs = (runId) => {
      const jobsRaw = sh("gh", [
        "api",
        `repos/${REPO}/actions/runs/${runId}/jobs?per_page=30`,
        "--jq",
        "[.jobs[]|{name,status,conclusion,steps:[.steps[]|{name,conclusion}]}]",
      ], { timeout: 25000 });
      return jobsRaw.ok ? JSON.parse(jobsRaw.stdout || "[]") : [];
    };
    const latest = runs.find((run) => run.head_sha === mainSha) || runs[0] || null;
    let verdict = evaluateMainRun({ run: latest, jobs: latest ? fetchJobs(latest.id) : [], mainSha });

    // A pure version-bump commit gets a gate-skipped main run; its parent's
    // green run is the real verdict (ci-gate makes the same inference).
    if (latest && latest.status === "completed" && latest.conclusion === "success" && verdict.status === "FAIL") {
      const parent = sh("git", ["rev-parse", "main^"]).stdout;
      const changed = sh("git", ["diff", "--name-only", parent, "main"]).stdout.split("\n").filter(Boolean);
      if (parent && isPureVersionBumpFiles(changed)) {
        const parentRun = runs.find((run) => run.head_sha === parent && run.status === "completed") || null;
        if (parentRun) {
          const parentVerdict = evaluateMainRun({ run: parentRun, jobs: fetchJobs(parentRun.id), mainSha: parent });
          verdict = {
            status: parentVerdict.status,
            detail: `main is a pure version-bump commit over ${shortSha(parent)}; parent run — ${parentVerdict.detail}`,
          };
        }
      }
    }
    add("main.ci", verdict.status, verdict.detail);

    const activeRaw = sh("gh", [
      "api",
      `repos/${REPO}/actions/runs?per_page=30`,
      "--jq",
      '[.workflow_runs[]|select(.status!="completed")|{id,name,status,head_branch}]',
    ], { timeout: 25000 });
    if (activeRaw.ok) {
      const active = JSON.parse(activeRaw.stdout || "[]");
      add(
        "ci.queue",
        active.length === 0 ? "PASS" : "FAIL",
        active.length === 0
          ? "no queued/in_progress workflow runs"
          : `active runs: ${active.slice(0, 6).map((run) => `${run.id}:${run.name}:${run.status}`).join("; ")}`,
      );
    } else {
      add("ci.queue", "WARN", `cannot list active runs: ${activeRaw.stderr || activeRaw.error}`);
    }

    const runnersRaw = sh("gh", [
      "api",
      `repos/${REPO}/actions/runners`,
      "--jq",
      "[.runners[]|{name,status,busy,labels:[.labels[].name]}]",
    ], { timeout: 25000 });
    if (runnersRaw.ok) {
      const runners = JSON.parse(runnersRaw.stdout || "[]");
      const win = runners.find((runner) => Array.isArray(runner.labels) && runner.labels.includes("windows-signer")) || runners.find((runner) => runner.name === "win-sign");
      if (!win) add("runner.win_sign", "FAIL", "no windows-signer runner registered");
      else if (win.status !== "online") add("runner.win_sign", "FAIL", `win-sign is ${win.status}`);
      else if (win.busy) add("runner.win_sign", "FAIL", "win-sign is online but busy (a run holds the signing runner)");
      else add("runner.win_sign", "PASS", `win-sign online, busy=false (labels: ${win.labels.join(",")})`);
    } else {
      add("runner.win_sign", "WARN", `cannot read runners: ${runnersRaw.stderr || runnersRaw.error}`);
    }
  } catch (error) {
    add("main.ci", "FAIL", `main CI check failed: ${error.message}`);
  }

  // --- network: certificates ---
  for (const host of ["download.idbots.ai", "idbots.ai"]) {
    const id = `cert.${host}`;
    const cert = await certExpiry(host);
    if (!cert.ok) add(id, "FAIL", `cannot read certificate: ${cert.error}`);
    else add(id, cert.days >= MIN_CERT_DAYS ? "PASS" : "FAIL", `${host} certificate expires ${cert.validTo} (${cert.days} days left; need >= ${MIN_CERT_DAYS})`);
  }

  // --- network: electron-builder toolset mirror ---
  {
    const urls = [
      "https://registry.npmmirror.com/-/binary/electron-builder-binaries/nsis-3.0.4.1/nsis-3.0.4.1.7z",
      "https://registry.npmmirror.com/-/binary/electron-builder-binaries/nsis-resources-3.4.1/nsis-resources-3.4.1.7z",
      "https://registry.npmmirror.com/-/binary/electron-builder-binaries/7zip@1.0.0/7zip-win-x64.tar.gz",
    ];
    const checks = await Promise.all(urls.map((url) => headReachable(url)));
    const allOk = checks.every(Boolean);
    add(
      "mirror.binaries",
      allOk ? "PASS" : "WARN",
      allOk
        ? "npmmirror electron-builder binaries mirror reachable (nsis-3.0.4.1, nsis-resources-3.4.1, 7zip@1.0.0)"
        : `npmmirror toolset mirror partially unreachable (${checks.filter(Boolean).length}/${checks.length}) — Windows packaging may fall back to slow github.com downloads`,
    );
  }

  // --- network: live manifest + backend contract ---
  try {
    const response = await fetch("https://idbots.ai/update.json", { signal: AbortSignal.timeout(12000), headers: { "cache-control": "no-cache" } });
    if (!response.ok) {
      add("update_json.live", "WARN", `https://idbots.ai/update.json -> HTTP ${response.status}`);
    } else {
      const body = await response.json();
      const liveVersion = body?.data?.value?.version;
      const liveDate = body?.data?.value?.date;
      add(
        "update_json.live",
        liveVersion === currentVersion ? "PASS" : "WARN",
        `live update.json version=${liveVersion} date=${liveDate} (package.json=${currentVersion})`,
      );
    }
  } catch (error) {
    add("update_json.live", "WARN", `live update.json unreachable: ${error.message}`);
  }

  try {
    const probes = [
      ["plans", "https://www.metaso.network/assist-open-api/v1/me/plans"],
      ["topup", "https://www.metaso.network/assist-open-api/v1/me/topup/packages"],
      ["gas", "https://www.metaso.network/assist-open-api/v2/assist/gas/address/info?address=1111111111111111111114oLvT2&gasChain=mvc"],
    ];
    const codes = await Promise.all(probes.map(async ([, url]) => {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
        return response.status;
      } catch {
        return 0;
      }
    }));
    const allOk = codes.every((code) => code === 200);
    add("backend.assist_base", allOk ? "PASS" : "FAIL", `assist-base production contract probes: ${probes.map(([name], i) => `${name}=${codes[i]}`).join(", ")}`);
  } catch (error) {
    add("backend.assist_base", "WARN", error.message);
  }

  return results;
}

const ICONS = { PASS: "[PASS]", WARN: "[WARN]", FAIL: "[FAIL]", SKIP: "[SKIP]" };

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Usage: node scripts/release-preflight.mjs [version] [--offline] [--json]

Runs the automatable release SOP §0.5 / §A1 preflight checks: repository
state, version/tag collision, main CI on 3 platforms, win-sign runner,
CI queue, certificate expiry, electron-builder toolset mirror, live
update.json and assist-base production probes.

  version     optional target version X.Y.Z to check increment and tag collision
  --offline   skip network checks
  --json      print machine-readable JSON
Exit code 0 = no FAIL.`);
    return;
  }
  const results = await collectResults(args);
  const counts = summarizeResults(results);
  if (args.json) {
    console.log(JSON.stringify({ version: args.version, results, summary: counts }, null, 2));
  } else {
    for (const result of results) {
      console.log(`${ICONS[result.status] || "[????]"} ${result.id.padEnd(24)} ${result.detail}`);
    }
    console.log(`\nPreflight: ${counts.pass} passed, ${counts.warn} warning(s), ${counts.fail} failed, ${counts.skip} skipped`);
    if (counts.fail > 0) {
      console.log("NOT READY — resolve every [FAIL] item before starting the release (SOP §0.5 / §A1).");
    } else {
      console.log("Preflight OK — proceed: node scripts/release-runbook.mjs init <version>");
    }
  }
  process.exitCode = counts.fail > 0 ? 1 : 0;
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
