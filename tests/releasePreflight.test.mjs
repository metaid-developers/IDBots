import assert from "node:assert/strict";
import { test } from "node:test";

import {
  parseArgs,
  isSemver,
  compareSemver,
  evaluateMainRun,
  isPureVersionBumpFiles,
  summarizeResults,
} from "../scripts/release-preflight.mjs";

const MAIN_SHA = "a".repeat(40);

function greenRun(overrides = {}) {
  return { id: 123, status: "completed", conclusion: "success", head_sha: MAIN_SHA, ...overrides };
}

function greenJobs() {
  return [
    { name: "gate", conclusion: "success", steps: [] },
    { name: "source", conclusion: "success", steps: [] },
    {
      name: "build (windows-signer, --win --x64)",
      conclusion: "success",
      steps: [{ name: "Smoke-test the signing service (Windows)", conclusion: "success" }],
    },
    { name: "build (macos-latest, --mac --arm64 --dir, arm64, mac-arm64)", conclusion: "success", steps: [] },
    { name: "build (macos-15-intel, --mac --x64 --dir, x64, mac)", conclusion: "success", steps: [] },
  ];
}

test("preflight parseArgs accepts an optional version and flags, ignoring a forwarded --", () => {
  assert.deepEqual(parseArgs(["1.2.3"]), { version: "1.2.3", offline: false, json: false, help: false });
  assert.deepEqual(parseArgs(["--", "--offline", "1.2.3"]), { version: "1.2.3", offline: true, json: false, help: false });
  assert.equal(parseArgs(["--version=2.0.0"]).version, "2.0.0");
  assert.equal(parseArgs(["--help"]).help, true);
});

test("preflight semver helpers require three numeric parts and compare numerically", () => {
  assert.equal(isSemver("1.2.3"), true);
  assert.equal(isSemver("1.2"), false);
  assert.equal(isSemver("1.2.3.4"), false);
  assert.equal(isSemver("v1.2.3"), false);
  assert.equal(isSemver("1.2.3-rc.1"), false);
  assert.equal(compareSemver("1.10.0", "1.9.9"), 1);
  assert.equal(compareSemver("1.9.9", "1.10.0"), -1);
  assert.equal(compareSemver("2.0.0", "2.0.0"), 0);
});

test("preflight evaluateMainRun passes only a completed green 3-platform run on the exact main commit with a passing signing smoke", () => {
  assert.equal(evaluateMainRun({ run: null, jobs: [], mainSha: MAIN_SHA }).status, "FAIL");
  assert.equal(evaluateMainRun({ run: greenRun({ status: "in_progress" }), jobs: greenJobs(), mainSha: MAIN_SHA }).status, "FAIL");
  assert.equal(evaluateMainRun({ run: greenRun({ conclusion: "failure" }), jobs: greenJobs(), mainSha: MAIN_SHA }).status, "FAIL");
  const mismatch = evaluateMainRun({ run: greenRun({ head_sha: "b".repeat(40) }), jobs: greenJobs(), mainSha: MAIN_SHA });
  assert.equal(mismatch.status, "FAIL");
  assert.match(mismatch.detail, /main is/);
  const pass = evaluateMainRun({ run: greenRun(), jobs: greenJobs(), mainSha: MAIN_SHA });
  assert.equal(pass.status, "PASS");
  assert.match(pass.detail, /Windows signing smoke passed/);
});

test("preflight evaluateMainRun fails on a broken build job or missing platform job, and warns when the signing smoke is absent", () => {
  const failedJobs = greenJobs().map((job) => (job.name.includes("macos-15-intel") ? { ...job, conclusion: "failure" } : job));
  const failed = evaluateMainRun({ run: greenRun(), jobs: failedJobs, mainSha: MAIN_SHA });
  assert.equal(failed.status, "FAIL");
  assert.match(failed.detail, /macos-15-intel[^;]*=failure/);

  const missingJob = greenJobs().filter((job) => !job.name.includes("windows-signer"));
  const missing = evaluateMainRun({ run: greenRun(), jobs: missingJob, mainSha: MAIN_SHA });
  assert.equal(missing.status, "FAIL");
  assert.match(missing.detail, /missing build job/);

  const noSmoke = greenJobs().map((job) => (job.name.includes("windows-signer") ? { ...job, steps: [] } : job));
  assert.equal(evaluateMainRun({ run: greenRun(), jobs: noSmoke, mainSha: MAIN_SHA }).status, "WARN");

  const smokeFailed = greenJobs().map((job) => (job.name.includes("windows-signer")
    ? { ...job, steps: [{ name: "Smoke-test the signing service (Windows)", conclusion: "failure" }] }
    : job));
  assert.equal(evaluateMainRun({ run: greenRun(), jobs: smokeFailed, mainSha: MAIN_SHA }).status, "FAIL");
});

test("preflight pure-bump detection and result summary", () => {
  assert.equal(isPureVersionBumpFiles(["package.json"]), true);
  assert.equal(isPureVersionBumpFiles(["package.json", "src/main/main.ts"]), false);
  assert.equal(isPureVersionBumpFiles([]), false);
  const summary = summarizeResults([
    { status: "PASS" }, { status: "PASS" }, { status: "WARN" }, { status: "FAIL" }, { status: "SKIP" },
  ]);
  assert.deepEqual(summary, { pass: 2, warn: 1, fail: 1, skip: 1 });
});
