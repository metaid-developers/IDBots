import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import {
  run,
  parseManifestYaml,
  fileMatchesExpectations,
  cdnAssetName,
  cdnCandidatesFor,
  yamlCandidatesFor,
  releaseAssetPlan,
} from "../scripts/release-runbook.mjs";

const script = resolve(import.meta.dirname, "../scripts/release-runbook.mjs");

// Temp cleanup must never fail a test or red Windows CI (EPERM on files still
// held by a scanner): try to remove, then carry on.
function disposeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort
  }
}

function runWithState(dir, args) {
  return execFileSync(process.execPath, [script, ...args], {
    env: {
      ...process.env,
      RUNBOOK_STATE: join(dir, "state.json"),
    },
    encoding: "utf8",
  });
}

test("release-runbook init/status tracks phases and timestamps", () => {
  const dir = mkdtempSync(join(tmpdir(), "release-runbook-test-"));
  try {
    const initOut = runWithState(dir, ["init", "1.2.3"]);
    assert.match(initOut, /v1\.2\.3/);

    const statusOut = runWithState(dir, ["status"]);
    const status = JSON.parse(statusOut);
    assert.equal(status.version, "1.2.3");
    assert.equal(status.tag, "v1.2.3");
    assert.equal(status.phases.check, "not-started");

    const stateFile = readFileSync(join(dir, "state.json"), "utf8");
    const saved = JSON.parse(stateFile);
    assert.equal(saved.version, "1.2.3");
    assert.ok(saved.createdAt);
  } finally {
    disposeDir(dir);
  }
});

test("release-runbook refuses invalid or conflicting versions", () => {
  const dir = mkdtempSync(join(tmpdir(), "release-runbook-test-"));
  try {
    assert.throws(() => runWithState(dir, ["init", "abc"]), /Invalid version/);
    runWithState(dir, ["init", "2.0.0"]);
    assert.throws(() => runWithState(dir, ["init", "3.0.0"]), /already initialized/);
  } finally {
    disposeDir(dir);
  }
});

test("release-runbook next/mark navigate manual phases", () => {
  const dir = mkdtempSync(join(tmpdir(), "release-runbook-test-"));
  try {
    runWithState(dir, ["init", "4.5.6"]);
    const first = runWithState(dir, ["next"]);
    assert.match(first, /bump/);
    assert.match(first, /v4\.5\.6/);

    runWithState(dir, ["mark", "bump"]);
    const second = runWithState(dir, ["next"]);
    assert.match(second, /local/);

    const status = JSON.parse(runWithState(dir, ["status"]));
    assert.equal(status.phases.bump, "done");
    assert.equal(status.phases.local, "not-started");
  } finally {
    disposeDir(dir);
  }
});

test("run() trims piped output and tolerates stdio:inherit returning null", () => {
  // execFileSync returns null under stdio:"inherit"; the local/download phases
  // used to crash on .trim() even when the gate command itself succeeded.
  assert.equal(run(process.execPath, ["-e", "console.log('hello')"]), "hello");
  assert.equal(
    run(process.execPath, ["-e", "console.log('hello')"], { stdio: "inherit" }),
    "",
  );
});

test("release-runbook local gates invoke pnpm rather than npm", () => {
  const source = readFileSync(script, "utf8");
  assert.doesNotMatch(source, /\["npm",/);
  assert.match(source, /\["pnpm",\s*\["run",\s*"build"\]\]/);
  assert.match(source, /\["pnpm",\s*\["run",\s*"compile:electron"\]\]/);
  assert.match(source, /\["pnpm",\s*\["run",\s*"check:dsh-deps"\]\]/);
});

test("release-runbook parseManifestYaml reads url/sha512/size/version from latest*.yml", () => {
  const manifest = parseManifestYaml(`version: 1.1.6
files:
  - url: IDBots-1.1.6-arm64.dmg
    sha512: ttC5UQ26mTbK8Aced7OSbCWqnC84yRHIuS+iI9MEOliIbWMZ9XDVnrGNpCQroQxVNrfEXnaIobIA/BPtB1oBeA==
    size: 445537403
path: IDBots-1.1.6-arm64.dmg
sha512: ttC5UQ26mTbK8Aced7OSbCWqnC84yRHIuS+iI9MEOliIbWMZ9XDVnrGNpCQroQxVNrfEXnaIobIA/BPtB1oBeA==
releaseDate: '2026-12-23T06:05:40.683Z'
`);
  assert.equal(manifest.version, "1.1.6");
  assert.equal(manifest.url, "IDBots-1.1.6-arm64.dmg");
  assert.equal(manifest.size, 445537403);
  assert.match(manifest.sha512, /^ttC5UQ26/);
  assert.equal(parseManifestYaml("nonsense").sha512, undefined);
});

test("release-runbook maps GitHub asset names to CDN candidates (Windows dot-name to hyphen-name)", () => {
  assert.equal(cdnAssetName("1.2.3", "IDBots.Setup.1.2.3.exe"), "IDBots-Setup-1.2.3.exe");
  assert.equal(cdnAssetName("1.2.3", "IDBots-1.2.3-arm64.dmg"), "IDBots-1.2.3-arm64.dmg");
  assert.deepEqual(cdnCandidatesFor("1.2.3", "IDBots.Setup.1.2.3.exe"), [
    "https://dl.idbots.world/IDBots-Setup-1.2.3.exe",
    "https://download.idbots.ai/IDBots-Setup-1.2.3.exe",
  ]);
  assert.deepEqual(cdnCandidatesFor("1.2.3", "IDBots-1.2.3-x64.dmg"), [
    "https://dl.idbots.world/IDBots-1.2.3-x64.dmg",
    "https://download.idbots.ai/IDBots-1.2.3-x64.dmg",
  ]);
  // latest*.yml is deliberately not mirrored to the mainland bucket (SOP §9.5).
  assert.deepEqual(yamlCandidatesFor("latest.yml"), ["https://download.idbots.ai/latest.yml"]);
});

test("release-runbook releaseAssetPlan pairs each installer with its manifest", () => {
  const plan = releaseAssetPlan("2.3.4");
  assert.deepEqual(plan.map((entry) => [entry.assetName, entry.destName, entry.manifest, entry.kind]), [
    ["IDBots-2.3.4-arm64.dmg", "IDBots-2.3.4-arm64.dmg", "latest-mac.yml", "dmg"],
    ["IDBots-2.3.4-x64.dmg", "IDBots-2.3.4-x64.dmg", "latest-mac-x64.yml", "dmg"],
    ["IDBots.Setup.2.3.4.exe", "IDBots.Setup.2.3.4.exe", "latest.yml", "exe"],
  ]);
});

test("release-runbook tolerates a forwarded -- before the command and wires download --gh-only", () => {
  const dir = mkdtempSync(join(tmpdir(), "release-runbook-test-"));
  try {
    const out = runWithState(dir, ["--", "init", "6.7.8"]);
    assert.match(out, /v6\.7\.8/);
    const source = readFileSync(script, "utf8");
    assert.match(source, /rawArgs\.includes\("--gh-only"\)/);
    assert.match(source, /cdnCandidatesFor\(version, entry\.assetName\)/);
    assert.match(source, /parseManifestYaml\(readFileSync\(join\(assetDir, yml\), "utf8"\)\)/);
  } finally {
    disposeDir(dir);
  }
});

test("P1-9: fileMatchesExpectations rejects a stale same-size cached manifest YAML before accepting it", () => {
  const dir = mkdtempSync(join(tmpdir(), "release-runbook-p19-"));
  try {
    const stalePath = join(dir, "latest.yml");
    const freshPath = join(dir, "latest-fresh.yml");
    const staleYaml = [
      "version: 1.1.6",
      "files:",
      "  - url: IDBots-Setup-1.1.6.exe",
      "    sha512: AAAA1111==",
      "    size: 123456789",
      "path: IDBots-Setup-1.1.6.exe",
      "sha512: AAAA1111==",
      "",
    ].join("\n");
    const freshYaml = [
      "version: 1.1.7",
      "files:",
      "  - url: IDBots-Setup-1.1.7.exe",
      "    sha512: BBBB2222==",
      "    size: 123456789",
      "path: IDBots-Setup-1.1.7.exe",
      "sha512: BBBB2222==",
      "",
    ].join("\n");
    assert.equal(Buffer.byteLength(staleYaml), Buffer.byteLength(freshYaml), "test fixture must have identical byte sizes");
    writeFileSync(stalePath, staleYaml, "utf8");
    writeFileSync(freshPath, freshYaml, "utf8");

    const expectations = {
      size: Buffer.byteLength(freshYaml),
      manifestVersion: "1.1.7",
      manifestFileSize: 123456789,
    };
    assert.equal(
      fileMatchesExpectations(stalePath, expectations),
      false,
      "same-size stale CDN manifest for 1.1.6 must fail verification for 1.1.7",
    );
    assert.equal(
      fileMatchesExpectations(freshPath, expectations),
      true,
      "matching 1.1.7 manifest with sha512 and expected installer size must pass",
    );
    assert.equal(
      fileMatchesExpectations(freshPath, { ...expectations, manifestFileSize: 999999999 }),
      false,
      "manifest whose declared installer size differs from GitHub Release must fail",
    );
  } finally {
    disposeDir(dir);
  }
});
