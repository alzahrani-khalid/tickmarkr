import { execFileSync, spawn, type SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { captureBaseline, compareToBaseline, type Baseline, type BaselineCommand } from "../../src/gates/baseline.js";
import { runGates, testCommandForFiles } from "../../src/gates/run-gates.js";
import type { GateResult } from "../../src/gates/types.js";
import { discoverTestManifest, evaluateManifestedTest, fileHangBudgetMs, isVitestTestCommand, MIN_FILE_HANG_BUDGET_MS, readTestReport, resetHangBudgetFloorForTests, resetHangClocksForTests, resetSleepEvidenceForTests, setHangBudgetFloorForTests, setHangClocksForTests, setSleepEvidenceForTests, singleForkRetryCommand, verifyManifestReport } from "../../src/gates/test-manifest.js";
import { TEST_REPORTER_SOURCE } from "../../src/gates/test-reporter.js";
import { preserveWorktree, resetSpawnForTests, setSpawnForTests, shGitOk, VERIFICATION_PROTOCOL, type AdmittedGateInvocation } from "../../src/run/git.js";
import { readHolder, REPOSITORY_LEASE_TOKEN_ENV, repositoryLeasePath } from "../../src/run/lease.js";
import { VERIFICATION_JOB_TOKEN_ENV } from "../../src/run/verification-job.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { validateGraph } from "../../src/graph/schema.js";
import { verifyIntegrationTip } from "../../src/run/merge.js";
import { ExecutionBudgetExceeded, executionSignal, withExecutionBudget, type ExecutionBudgetEvent } from "../../src/run/execution-budget.js";
import { alive, ownedFailures, runOwned } from "../helpers/owned-process.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

const install = join(import.meta.dirname, "../../node_modules");
const git = (repo: string, ...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const commit = (repo: string) => { git(repo, "add", "-A"); git(repo, "commit", "--no-gpg-sign", "-m", "fixture"); };
const task = validateGraph({ version: 1, spec: { source: "native", paths: ["spec.md"], hash: "h" }, tasks: [
  { id: "T1", title: "report", goal: "report", shape: "implement", complexity: 3, gates: ["build", "test", "lint", "evidence", "scope"], acceptance: ["done"], files: ["**"] },
] }).tasks[0];
// ...and only beside a semantic gate: test-only verification keeps its full scope.
const diagnosed = { ...task, gates: [...task.gates, "acceptance" as const] };
function judged() {
  const scriptPath = join(makeTestTempDir("vl1-judged-"), "s.json");
  writeFileSync(scriptPath, JSON.stringify({ tasks: {}, judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] } }));
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.judge.adapter = "fake";
  return { cfg, adapters: [new FakeAdapter(scriptPath)] };
}

function fixture(real = true, extraFiles: Record<string, string> = {}) {
  const repo = makeRepo({
    ".gitignore": "node_modules/\n*.receipt\n",
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": "export const b = 2;\n",
    "tests/a.test.ts": 'import { a } from "../src/a"; test("alpha identity", () => expect(a).toBeGreaterThan(0));\n',
    "tests/b.test.ts": 'import { b } from "../src/b"; test("beta identity", () => expect(b).toBe(2));\n',
    "package.json": JSON.stringify({ type: "module", scripts: { test: "vitest run --globals" } }),
    ...extraFiles,
  });
  if (real) symlinkSync(install, join(repo, "node_modules"), "dir");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "src/a.ts"), "export const a = 3;\n"); commit(repo);
  return { repo, base, artifacts: makeTestTempDir("vl1-artifacts-") };
}
type Fixture = ReturnType<typeof fixture>;
function baseline(cmd: string, over: Partial<BaselineCommand> = {}): Baseline {
  return { commands: { test: { cmd, exitCode: 0, fingerprints: [], ceilingMs: 30_000, fileCount: 999, ...over } } } as Baseline;
}
// v2.6.7 T1: a selected run is an attributed test-red repair's diagnostic, admitted on comparable harness timing
// (5000 ms per selected file, at most 1/9 of the suite; per-file hang budgets stay at the 30000 ms ceiling).
const ADMITTED: Partial<BaselineCommand> = { fileDurations: [{ file: "tests/a.test.ts", durationMs: 5_000 },
  { file: "tests/b.test.ts", durationMs: 80_000 }, { file: "tests/c.test.ts", durationMs: 5_000 }] };
async function round(f: Fixture, cmd = "vitest run --globals", over: Partial<BaselineCommand> = {}, selected = false) {
  const out = await runGates(selected ? diagnosed : task, {
    worktree: f.repo, baseRef: f.base, author: { adapter: "fake", model: "fake", tier: "mid", channel: "sub" },
    result: { ok: true, summary: "done", deviations: [], raw: "" }, commands: { test: cmd },
    baseline: baseline(cmd, selected ? { ...ADMITTED, ...over } : over),
    channels: [], adapters: [], cfg: structuredClone(DEFAULT_CONFIG), artifactDir: f.artifacts, selectTests: selected,
    ...(selected ? { ...judged(), requiredRepairTests: ["tests/a.test.ts"], selectionReason: "known-failing-files" } : {}),
  });
  expect(out.results.filter(r => r.gate === "test")).toHaveLength(1);
  return out.results.find(r => r.gate === "test")!;
}
function receipt(f: Fixture, name: string) { return join(f.repo, name + ".receipt"); }
/** Queue row 320 (D-2178 add.161): jumps the gate's hang clocks once `path` exists, BETWEEN two of its read pairs. The pair
 * whose wall read first sees the file stays unshifted and every later pair is shifted, so neither a parent stalled past the
 * file before onSpawn's re-baseline nor a file landing between a pair's two reads can hide the jump. Every gate read site
 * reads wall, then mono. */
function jumpAfter(path: string, wallMs: number, monoMs: number) {
  let phase = 0; // 0 before the file, 1 the read pair that first saw it, 2 every later pair
  setHangClocksForTests({
    wall: () => { if (phase === 1) phase = 2; else if (phase === 0 && existsSync(path)) phase = 1; return Date.now() + (phase === 2 ? wallMs : 0); },
    mono: () => performance.now() + (phase === 2 ? monoMs : 0),
  });
}
/** Only fault injection uses a stand-in. Each independent case records list and run separately. */
function fault(f: Fixture, name: string, mode: string) {
  mkdirSync(join(f.repo, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(f.repo, "node_modules/.bin/vitest"), `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const mode = ${JSON.stringify(mode)};
const marker = ${JSON.stringify(receipt(f, name))};
const selected = args.includes('tests/a.test.ts');
const files = selected ? ['tests/a.test.ts'] : ['tests/a.test.ts','tests/b.test.ts'];
if (args[0] === 'list') {
  fs.writeFileSync(marker + '.list.receipt', JSON.stringify(args));
  if (mode === 'list') { console.error('case-specific cannot list'); process.exit(2); }
  console.log(JSON.stringify(files.map(file => ({file: path.resolve(file), name: file})))); process.exit(0);
}
fs.writeFileSync(marker, JSON.stringify({ args, pid: process.pid }));
if (mode === 'refuse') { console.error('case-specific refused reporter'); process.exit(2); }
if (mode === 'absent' || mode === 'list') process.exit(0); // a runner that cannot list may still run green
if (mode === 'selected-missing' && selected) {
  // Positive screen delegates to the real runner and the real reporter; only the full run is faulty.
  const cp = require('child_process');
  const result = cp.spawnSync(process.execPath, [${JSON.stringify(join(install, "vitest/vitest.mjs"))}, ...args], { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
const present = mode === 'missing' || mode === 'selected-missing' ? files.slice(0,1) : files;
const now = Date.now();
const report = { nonce: mode === 'stale' ? 'prior-invocation' : process.env.TICKMARKR_TEST_NONCE,
  requested: [...present], started: Object.fromEntries(present.map(f => [f, now])),
  completed: Object.fromEntries(present.map(f => [f, {at: now, status: 'passed'}])), certificate: {at: now, exitCode: 0} };
if (mode === 'runner-red') {
  report.started = {}; report.completed = {};
  report.certificate.exitCode = 1; report.certificate.errors = 1;
  process.stdout.write('x'.repeat(20000) + 'runner stdout tail');
  process.stderr.write('y'.repeat(20000) + '\\nError EAGAIN\\n');
}
if (mode === 'duplicate') report.requested.push(present[0]);
if (mode === 'terminal') delete report.certificate;
if (mode === 'hang') { report.started = {[files[0]]: now}; report.completed = {}; delete report.certificate; }
if (mode === 'failed' || mode === 'failed-zero') { report.completed[files[0]] = {at: now, status: 'failed', failures: ['FAIL tests/a.test.ts > injected assertion']}; report.certificate.exitCode = 1; }
fs.writeFileSync(process.env.TICKMARKR_TEST_REPORT, JSON.stringify(report));
if (mode === 'hang') setInterval(() => {}, 1000);
else process.exit(mode === 'contradiction' || mode === 'runner-red' || mode === 'failed' ? 1 : 0);
`, { mode: 0o755 });
}
/** The recorded 2.6.4 listing died at a 3000 ms fixture ceiling on a slow runner, not at a leaf hang.
 * The ceiling is one production parameter shared by listing and run, so fixtures hand it this allowance
 * and let the per-file timings alone discriminate a hang. */
const LISTING_ALLOWANCE_MS = 60_000;
/** Queue row 102 (D-1626): over five times the largest hang budget it is set against (180 ms), so a listing charged
 * as hang time still reds. The former 3200 ms (past the 3000 ms fixture ceiling the recorded listing died at) only
 * added waiting: listings now get the separate LISTING_ALLOWANCE_MS. */
const SLOW_LISTING_MS = 1_000;
/** A stand-in runner whose listing is slow: held on a barrier file, delayed by a fixed time, or never
 * completing after flushing a partial diagnostic. Its run branch starts tests/a.test.ts and either
 * completes the suite ("released") or never completes that file ("hang"). */
function slowListing(f: Fixture, listing: { barrier: string } | { delayMs: number } | "never", run: "released" | "hang" = "released") {
  const listed = join(f.repo, `listing-${randomBytes(4).toString("hex")}.receipt`);
  mkdirSync(join(f.repo, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(f.repo, "node_modules/.bin/vitest"), `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2), files = ['tests/a.test.ts', 'tests/b.test.ts'];
const listing = ${JSON.stringify(listing)};
if (args[0] === 'list') {
  const print = () => { console.log(JSON.stringify(files.map(file => ({ file: path.resolve(file), name: file })))); process.exit(0); };
  process.stderr.write('partial listing diagnostic\\n', () => {
    fs.writeFileSync(${JSON.stringify(listed)}, String(process.pid));
    if (listing === 'never') setInterval(() => {}, 1000);
    else if (listing.barrier) setInterval(() => { if (fs.existsSync(listing.barrier)) print(); }, 20);
    else setTimeout(print, listing.delayMs);
  });
} else {
  const now = Date.now(), hang = ${JSON.stringify(run)} === 'hang';
  const report = { nonce: process.env.TICKMARKR_TEST_NONCE, requested: files,
    started: hang ? { [files[0]]: now } : Object.fromEntries(files.map(f => [f, now])),
    completed: hang ? {} : Object.fromEntries(files.map(f => [f, { at: now, status: 'passed' }])),
    ...(hang ? {} : { certificate: { at: now, exitCode: 0 } }) };
  fs.writeFileSync(process.env.TICKMARKR_TEST_REPORT, JSON.stringify(report));
  if (hang) setInterval(() => {}, 1000); else process.exit(0);
}
`, { mode: 0o755 });
  return listed;
}
const appeared = async (path: string) => {
  for (const until = Date.now() + LISTING_ALLOWANCE_MS; !existsSync(path) && Date.now() < until;) await new Promise((r) => setTimeout(r, 20));
  expect(existsSync(path), `${path} never appeared`).toBe(true);
};

function executed(f: Fixture, name: string, row: Awaited<ReturnType<typeof round>>, cmd: string) {
  expect(existsSync(receipt(f, name)), `${name}: ${row.details}`).toBe(true);
  const got = JSON.parse(readFileSync(receipt(f, name), "utf8"));
  expect(got.args.some((a: string) => a.startsWith("--reporter="))).toBe(true);
  expect(got.args.some((a: string) => a.startsWith("--outputFile="))).toBe(true);
  expect(String(row.meta?.spawnedCommand).startsWith(cmd)).toBe(true);
  if (row.meta?.nonce) expect(got.args.join(" ")).toContain(row.meta.nonce);
  return got;
}

type ManifestRow = Awaited<ReturnType<typeof round>>;

function privateFixtureReport(row: ManifestRow) {
  const reportPath = String(row.meta?.reportPath);
  const nonce = row.meta?.nonce;
  const report = readTestReport(reportPath);
  if (!report?.certificate || !nonce || report.nonce !== nonce
    || row.evidenceReceipt?.invocationId !== nonce || report.certificate.exitCode !== row.meta?.processExit) {
    throw new Error(`fixture runner report is missing, stale or incomplete: ${reportPath}`);
  }
  return report;
}

// Both regression cases need exactly one executed, failing assertion in a real manifested run.
// Keep its pass and red module records distinct, and let each consumer check its own evidence.
let assertionRun: Promise<ManifestRow> | undefined;
function runAssertionFixture(): Promise<ManifestRow> {
  return assertionRun ??= (async () => {
    const f = fixture();
    writeFileSync(join(f.repo, "tests/b.test.ts"), 'test("scope list", () => expect({ files: ["src/nested/in-scope.ts"] }).toEqual({ files: ["src/nested/other.ts"] }));');
    commit(f.repo);
    return round(f);
  })();
}

// Both green cases use a skipped whole module and an executed module. Keep the real first run
// and the later cache lookup distinct, while reusing the first run's private report.
let skippedRun: Promise<{ f: Fixture; row: ManifestRow }> | undefined;
function runSkippedFixture(): Promise<{ f: Fixture; row: ManifestRow }> {
  return skippedRun ??= (async () => {
    const f = fixture();
    writeFileSync(join(f.repo, "tests/SIGTERM.test.ts"), 'describe.skipIf(true)("env-gated", () => { test("never runs here", () => expect(1).toBe(2)); });\n');
    commit(f.repo);
    return { f, row: await underLifecycle("false", () => round(f)) };
  })();
}

test("through runGates the repository's installed vitest run with the gate's reporter passes on exit zero when its report carries the gate's nonce, succeeds and names every manifest file exactly once, passes the same way through a package script naming a custom config and project whose listed manifest is exactly that selection, and with one failing test is a work result carrying that test's fingerprint on its nonzero exit, while a stand-in runner resolved as the worktree's vitest whose report omits one listed manifest file is an infra result naming that file though its exit is zero, and whose report carries a prior invocation's nonce, names one file twice, or lacks its terminal record fails closed naming that fault, so a gate that trusts the exit code, the stdout file count, a listing taken from different arguments, or a report without completion fails", async () => {
  const f = fixture();
  const green = await round(f);
  expect(green.pass, green.details).toBe(true);
  const report = readTestReport(green.meta!.reportPath as string)!;
  expect(report.nonce).toBe(green.meta!.nonce);
  expect(report.requested.sort()).toEqual(["tests/a.test.ts", "tests/b.test.ts"]);
  expect(Object.keys(report.started).sort()).toEqual(report.requested);
  expect(Object.keys(report.completed).sort()).toEqual(report.requested);
  expect(report.certificate?.exitCode).toBe(0);
  writeFileSync(join(f.repo, "custom.config.mjs"), JSON.stringify({test:{projects:[{test:{name:"chosen",globals:true,include:["tests/a.test.ts"]}},{test:{name:"other",globals:true,include:["tests/b.test.ts"]}}]}}).replace(/^/, 'if (process.env.VL1_SELECTION !== "chosen") throw new Error("script environment lost"); export default '));
  writeFileSync(join(f.repo, "package.json"), JSON.stringify({type:"module", scripts:{chosen:"VL1_SELECTION=chosen vitest run --configLoader runner --config custom.config.mjs --project chosen"}})); commit(f.repo);
  const custom = await round(f, "npm run chosen -- -t 'alpha identity'");
  expect(custom.pass, custom.details).toBe(true);
  expect(custom.meta!.manifest).toEqual(["tests/a.test.ts"]);
  expect(custom.meta!.spawnedCommand).toContain("npm run chosen -- -t 'alpha identity' --reporter=");
  const red = await runAssertionFixture();
  expect(red.pass).toBe(false); expect(red.meta?.classification).toBe("regression");
  expect(red.meta?.processExit).toBe(1); expect(red.details).toContain("scope list");
  expect(red.meta?.failingFiles).toEqual(["tests/b.test.ts"]);
  expect(privateFixtureReport(red).completed["tests/b.test.ts"]).toMatchObject({
    status: "failed", tests: { passed: 0, failed: 1 },
  });
  for (const [mode, reason] of [["missing", "tests/b.test.ts"], ["stale", "prior-invocation"], ["duplicate", "more than once"], ["terminal", "terminal"]]) {
    const broken = fixture(false); fault(broken, mode, mode);
    expect(existsSync(receipt(broken, mode))).toBe(false);
    const row = await round(broken);
    executed(broken, mode, row, "vitest run --globals");
    expect(row.pass).toBe(false); expect(row.meta?.classification).toBe("infra"); expect(row.details).toContain(reason);
  }
}, 240_000); // row 478: measured 23,138 ms (spec), 18,452 ms (worker); ten times, rounded up to 10 s

test("a full green with a normal exit receipt stays green when its report names a skipped SIGTERM module, including cached reuse", async () => {
  const { f, row: fresh } = await runSkippedFixture();
  for (const reused of [false, true]) {
    const row = reused ? await underLifecycle("false", () => round(f)) : fresh;
    expect(row.pass, row.details).toBe(true);
    expect(row.meta?.infra).not.toBe(true);
    expect(row.evidenceReceipt?.termination).toMatchObject({ kind: "exit", exitCode: 0 });
    expect(row.meta).toMatchObject({ manifest: ["tests/SIGTERM.test.ts", "tests/a.test.ts", "tests/b.test.ts"],
      executedModules: 2, skippedModules: ["tests/SIGTERM.test.ts"] });
    expect(row.details).toContain("tests/SIGTERM.test.ts");
    expect(row.meta?.reused === true).toBe(reused);
    const report = privateFixtureReport(row);
    expect(report.completed["tests/a.test.ts"]?.status).toBe("passed");
    expect(report.completed["tests/SIGTERM.test.ts"]?.status).toBe("skipped");
  }
}, 50_000); // row 478: measured 4,278 ms (spec), 3,889 ms (worker); ten times, rounded up to 10 s

test("test: every test-manifest case moved into a shared child runner reports its own pass or failure from that runner's private report", async () => {
  const { row: green } = await runSkippedFixture();
  const red = await runAssertionFixture();
  const skipped = privateFixtureReport(green);
  const regression = privateFixtureReport(red);
  expect(green.pass, green.details).toBe(true);
  expect(red.pass, red.details).toBe(false);
  expect(green.meta?.reportPath).not.toBe(red.meta?.reportPath);
  expect(skipped.nonce).not.toBe(regression.nonce);
  expect(skipped.completed).toMatchObject({
    "tests/SIGTERM.test.ts": { status: "skipped", tests: { passed: 0, failed: 0, skipped: 1 } },
    "tests/a.test.ts": { status: "passed", tests: { passed: 1, failed: 0 } },
    "tests/b.test.ts": { status: "passed", tests: { passed: 1, failed: 0 } },
  });
  expect(regression.completed).toMatchObject({
    "tests/a.test.ts": { status: "passed", tests: { passed: 1, failed: 0 } },
    "tests/b.test.ts": { status: "failed", tests: { passed: 0, failed: 1 },
      failures: [expect.stringContaining("scope list")] },
  });
  // A stale green with the right exit code and every expected member still supplies no verdict.
  const stale = join(makeTestTempDir("manifest-stale-"), "report.json");
  writeFileSync(stale, JSON.stringify({ ...skipped, nonce: regression.nonce }));
  expect(() => privateFixtureReport({ ...green, meta: { ...green.meta, reportPath: stale } }))
    .toThrow(/missing, stale or incomplete/);
}, 60_000);

test("failing file identities come from completed records, never failure prose or passed records", () => {
  const manifest = ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts"];
  const verdict = verifyManifestReport({ manifest, nonce: "this-run", exitCode: 1, report: {
    nonce: "this-run", requested: manifest, started: Object.fromEntries(manifest.map(file => [file, 1])),
    completed: {
      "tests/a.test.ts": { at: 2, status: "passed", failures: ["misleading tests/a.test.ts"] },
      "tests/c.test.ts": { at: 2, status: "failed" },
      "tests/b.test.ts": { at: 2, status: "failed", failures: ["FAIL invented/path.test.ts > arbitrary message"] },
    }, certificate: { at: 3, exitCode: 1 },
  } });
  expect(verdict.pass).toBe(false);
  expect(verdict.meta.failingFiles).toEqual(["tests/b.test.ts", "tests/c.test.ts"]);
  expect(verdict.meta.failingTests).toEqual(["<unnamed failure>", "FAIL invented/path.test.ts > arbitrary message"]);
});

test("verifyIntegrationTip and runGates each spawn the worktree's vitest with the gate's reporter, persist that invocation's report beside their artifacts at the path their result row names, and reach the report's verdict with the stdout deficit rule never consulted even when the runner prints fewer files than the baseline recorded, while a scripted test command that is not the runner produces the base's exact result row through both entry points, so a verify that counts files, a report left unpersisted, or a scripted command routed through the report fails", async () => {
  const f = fixture();
  const cmd = "npm test";
  const gate = await round(f, cmd);
  const [tip] = await verifyIntegrationTip(f.repo, {test:cmd}, f.artifacts, baseline(cmd));
  for (const path of [gate.meta!.reportPath as string, tip.reportPath!]) {
    expect(dirname(path)).toBe(f.artifacts); expect(readTestReport(path)?.certificate?.exitCode).toBe(0);
  }
  expect(gate.pass, gate.details).toBe(true); expect(tip.pass, tip.details).toBe(true);
  expect(tip.spawnedCommand).toContain("npm test -- --reporter=");
  expect(tip.reportPath).not.toBe(gate.meta!.reportPath);
  writeFileSync(join(f.repo, "vitest.config.ts"), "export default {};\n");
  writeFileSync(join(f.repo, "scripted.sh"), "exit 0\n");
  writeFileSync(join(f.repo, "package.json"), JSON.stringify({scripts:{test:"sh scripted.sh",coverage:"vitest run"}})); commit(f.repo);
  for (const scripted of ["sh scripted.sh", "npm test"]) {
    expect(isVitestTestCommand(scripted, f.repo)).toBe(false);
    const base = baseline(scripted, {fileCount: null});
    const expected = (await compareToBaseline(f.repo, {test:scripted}, base, ["test"]))[0];
    const actual = await round(f, scripted, {fileCount:null});
    // runGates adds the same volatile measurement fields to every base result row.
    const { meta: measurement, evidenceReceipt: actualReceipt, evidenceReceipts: actualReceipts, ...rowWithoutMeasurement } = actual;
    // R41: `verification` (protocol + effective lifecycle) is the one non-volatile stamp every row carries.
    expect(Object.keys(measurement!).sort()).toEqual(["durationMs","load1End","load1Max","load1Mean","load1Start","verification"]);
    const { evidenceReceipt: expectedReceipt, evidenceReceipts: expectedReceipts, ...expectedVerdict } = expected;
    expect(rowWithoutMeasurement).toEqual(expectedVerdict);
    expect(actualReceipt?.invocationId).not.toBe(expectedReceipt?.invocationId);
    expect(actualReceipts).toHaveLength(1); expect(expectedReceipts).toHaveLength(1);
    const [tipScript] = await verifyIntegrationTip(f.repo, {test:scripted}, f.artifacts, base);
    expect(tipScript).toMatchObject({gate:"test",cmd:scripted,pass:true,exitCode:0,fingerprints:[],details:"exit 0"});
  }
}, 90_000);

test("through runGates a round whose diff is covered by a selected screen passes the screen on the selected manifest alone and holds until the merge-candidate full suite's report names every file the full invocation listed, and a full suite whose report lacks one file of that full manifest ends the round with its one test result an infra result naming that file, so a selected green that merges or a full manifest satisfied by the selected set fails", async () => {
  const f = fixture();
  const row = await round(f, "vitest run --globals", {}, true);
  expect(row.pass, row.details).toBe(true);
  expect(row.meta).toMatchObject({selectedTests:["tests/a.test.ts"],fullSuite:true,manifest:["tests/a.test.ts","tests/b.test.ts"]});
  const reports = (await import("node:fs")).readdirSync(f.artifacts).filter(p => /^test-manifest-report-[a-f0-9]+\.json$/.test(p));
  expect(reports).toHaveLength(2);
  expect(reports.map(p => readTestReport(join(f.artifacts,p))!.requested.length).sort()).toEqual([1,2]);
  const broken = fixture(false);
  fault(broken, "selected-full", "selected-missing");
  const bad = await round(broken, "vitest run --globals", {}, true);
  expect(bad.pass).toBe(false); expect(bad.meta?.classification).toBe("infra"); expect(bad.details).toContain("tests/b.test.ts");
  const snapshots = (await import("node:fs")).readdirSync(broken.artifacts).filter(p => /^test-manifest-report-[a-f0-9]+\.json$/.test(p));
  expect(snapshots).toHaveLength(2);
  const screen = snapshots.map(p => readTestReport(join(broken.artifacts,p))!).find(r => r.requested.length === 1 && r.completed["tests/a.test.ts"]);
  expect(screen?.certificate?.exitCode).toBe(0);
  executed(broken, "selected-full", bad, "vitest run --globals");
}, 130_000); // row 478: measured 12,188 ms (spec), 10,694 ms (worker); ten times, rounded up to 10 s

test("a file that was RED in the baseline is budgeted as untimed at the finite battery ceiling, even beside a green per-project measurement of the same file, while a green file keeps the larger of three times its own duration and the longest, so a fixed slow file is never killed at a budget sized by its early-ending red run", () => {
  const timings = [{ file: "tests/red.test.ts", durationMs: 47, failed: true as const }, { file: "tests/red.test.ts", durationMs: 6 },
    { file: "tests/green.test.ts", durationMs: 40 }, { file: "tests/longest.test.ts", durationMs: 100 }];
  expect(fileHangBudgetMs("tests/red.test.ts", timings, 10_000)).toBe(10_000); // was max(3 × 47, 100) = 141, then 3 × longest = 300
  expect(fileHangBudgetMs("tests/red.test.ts", timings, 200)).toBe(200); // still capped by the battery ceiling
  expect(fileHangBudgetMs("tests/green.test.ts", timings, 10_000)).toBe(120);
  expect(fileHangBudgetMs("tests/longest.test.ts", timings, 10_000)).toBe(300);
  // a red entry whose own duration is unusable (0 ms, negative, NaN, infinite) still marks the file red, in either order
  for (const durationMs of [0, -1, NaN, Infinity]) {
    const redEntry = { file: "tests/a.test.ts", durationMs, failed: true as const }, green = { file: "tests/a.test.ts", durationMs: 6 };
    for (const order of [[redEntry, green], [green, redEntry]]) {
      expect({ durationMs, budget: fileHangBudgetMs("tests/a.test.ts", [...order, { file: "tests/b.test.ts", durationMs: 100 }], 1_000) }).toEqual({ durationMs, budget: 1_000 });
    }
  }
});

test("through runGates a fixture baseline with known per-file durations yields for each timed file the larger of three times its duration and the longest usable duration capped at the battery ceiling, and the positive battery ceiling for an untimed file, a legacy longest-only baseline and when nothing usable was timed, including a baseline whose observations are all zero and a legacy baseline keeping only a zero longestFile, each budgeting at the ceiling rather than terminating at once, a stand-in runner resolved as the worktree's vitest that writes a file's started record and never completes it is killed at that file's budget with an infra hang result naming the file and the budget and the runner's process group gone, the same kill names the file when its budget equals the battery ceiling, and the same runner completing that file with a failed test is a work result, so a budget derived from the gate under test, a zero or non-finite duration used as a timing, a hang left to the battery ceiling, a hang reported as a regression, or an untimed file killed at zero fails", async () => {
  setHangBudgetFloorForTests(0); onTestFinished(resetHangBudgetFloorForTests); // the derived budget's own kill mechanics
  const timings = [{file:"tests/a.test.ts",durationMs:40},{file:"tests/b.test.ts",durationMs:100},{file:"zero",durationMs:0},{file:"nan",durationMs:NaN},{file:"inf",durationMs:Infinity}];
  expect(fileHangBudgetMs("tests/a.test.ts",timings,1000)).toBe(120);
  expect(fileHangBudgetMs("tests/b.test.ts",timings,200)).toBe(200);
  expect(fileHangBudgetMs("missing",timings,1000)).toBe(1000);
  expect(fileHangBudgetMs("zero",timings,1000)).toBe(1000);
  expect(fileHangBudgetMs("nan",timings,1000)).toBe(1000);
  expect(fileHangBudgetMs("inf",timings,1000)).toBe(1000);
  // Queue row 139: the jumped ceiling rows below get a ceiling their stand-in's started receipt always precedes. With a
  // real 5000 ms ceiling, a slow macOS runner wrote the receipt after the ceiling timer had already killed the file, so
  // no poll saw the jump and meta.interruptions was absent (release CI 38241686357, 2.7.8 parity run 38169618044).
  const JUMP_CEILING_MS = 30_000;
  const cases: Array<[string, Partial<BaselineCommand>, number]> = [
    ["timed",{fileDurations:timings,ceilingMs:LISTING_ALLOWANCE_MS},120],
    ["longest-wins",{fileDurations:[{file:"tests/a.test.ts",durationMs:10},{file:"b",durationMs:180}],ceilingMs:LISTING_ALLOWANCE_MS},180],
    ["untimed",{fileDurations:[{file:"b",durationMs:60}],ceilingMs:JUMP_CEILING_MS},JUMP_CEILING_MS],
    ["legacy",{longestFile:{file:"tests/a.test.ts",durationMs:60},ceilingMs:JUMP_CEILING_MS},JUMP_CEILING_MS],
    ["none",{ceilingMs:JUMP_CEILING_MS},JUMP_CEILING_MS],
    ["zero",{fileDurations:[{file:"tests/a.test.ts",durationMs:0}],ceilingMs:JUMP_CEILING_MS},JUMP_CEILING_MS],
    ["legacy-zero",{longestFile:{file:"a",durationMs:0},ceilingMs:JUMP_CEILING_MS},JUMP_CEILING_MS],
    ["equal",{fileDurations:[{file:"tests/a.test.ts",durationMs:5000}],ceilingMs:5000},5000],
  ];
  // Queue row 102 (D-1626): a hang whose budget IS the battery ceiling waits that whole ceiling on real clocks.
  // `equal` keeps the real 5000 ms wait: it alone pins the ceiling timer's kill (atCeiling). The other ceiling rows
  // jump both hang clocks past the budget once the run's receipt exists (the OBS-953 pattern below): one overdue
  // poll, recorded unknown with nothing subtracted, so the poll kills at the same derived budget without the wait.
  // Queue row 320 (D-2178 add.161): keyed on the receipt alone, a parent stalled past the stand-in's receipt before onSpawn
  // re-baselined took its baseline on jumped clocks, so no poll saw a gap and the file died in about a second with no
  // interruption (CI 41276883043). jumpAfter lands the jump between read pairs; `none` replays that stall: its spawn
  // returns only once the receipt exists.
  onTestFinished(() => { resetHangClocksForTests(); resetSleepEvidenceForTests(); resetSpawnForTests(); });
  for (const [name, timing, budget] of cases) {
    const f = fixture(false); fault(f,name,"hang");
    expect(existsSync(receipt(f,name))).toBe(false);
    const jumped = budget === timing.ceilingMs && name !== "equal";
    let stalled = false;
    if (jumped) {
      jumpAfter(receipt(f,name), budget + 1_000, budget + 1_000);
      setSleepEvidenceForTests({ platform: () => "linux" }); // a jump is no host sleep: the kernel's record is not read
      if (name === "none") setSpawnForTests(((cmd: string, args: string[], opts: SpawnOptions) => {
        const child = spawn(cmd, args, opts);
        if (String(args.at(-1)).includes("test-manifest-report-")) { // the run, never the listing
          const cell = new Int32Array(new SharedArrayBuffer(4));
          for (const until = Date.now() + LISTING_ALLOWANCE_MS; !existsSync(receipt(f,name)) && Date.now() < until;) Atomics.wait(cell, 0, 0, 10);
          stalled = existsSync(receipt(f,name));
        }
        return child;
      }) as unknown as typeof spawn);
    }
    const row = await round(f,"vitest run --globals",timing);
    resetHangClocksForTests(); resetSleepEvidenceForTests(); resetSpawnForTests();
    executed(f,name,row,"vitest run --globals");
    expect(stalled).toBe(name === "none");
    expect(row.meta, row.details).toMatchObject({classification:"infra",kind:"hang",file:"tests/a.test.ts",hangBudgetMs:budget});
    if (jumped) expect(row.meta?.interruptions).toContainEqual(expect.objectContaining({ kind: "unknown", subtractedMs: 0 }));
    expect(row.details).toContain(String(budget));
    expect(() => process.kill(-(row.meta!.pid as number),0)).toThrow(/ESRCH/);
  }
  for (const mode of ["failed","failed-zero"]) {
    const f = fixture(false); fault(f,mode,mode);
    const row = await round(f,"vitest run --globals",{fileDurations:timings,ceilingMs:LISTING_ALLOWANCE_MS});
    executed(f,mode,row,"vitest run --globals");
    expect(row.meta?.classification).toBe("regression"); expect(row.details).toContain("injected assertion");
  }
  const capture = fixture(false);
  writeFileSync(join(capture.repo,"timings.sh"), "printf ' ✓ tests/a.test.ts (1 test) 0ms\\n ✓ tests/b.test.ts (1 test) 12ms\\n ✓ tests/c.test.ts (1 test) 2s\\n'\n");
  const captured = await captureBaseline(capture.repo,{test:"sh timings.sh"});
  expect(captured.commands.test.fileDurations).toBeNull(); // scripted stdout has no parent module diagnostics
}, 280_000); // row 478: measured 25,121 ms (spec), 27,759 ms (worker); ten times, rounded up to 10 s

test("test: a fast baseline's millisecond file timings no longer yield a millisecond hang budget — a 400 ms test file timed at 100 ms passes the real runner under the 10000 ms hang-budget floor, while the same round with the floor removed kills it as an infra hang at three times its own timing", async () => {
  expect(MIN_FILE_HANG_BUDGET_MS).toBe(10_000);
  for (const floor of [true, false]) {
    if (!floor) { setHangBudgetFloorForTests(0); onTestFinished(resetHangBudgetFloorForTests); }
    const f = fixture(true, {
      "tests/c.test.ts": 'test("slow but lawful", async () => { await new Promise((r) => setTimeout(r, 400)); expect(1).toBe(1); });\n',
    });
    // The unchanged files keep their measured budgets. Only the 400 ms file can overrun its 300 ms budget.
    const row = await round(f, "vitest run --globals", { fileDurations: [{ file: "tests/a.test.ts", durationMs: 100 }, { file: "tests/b.test.ts", durationMs: 100 }, { file: "tests/c.test.ts", durationMs: 100 }], ceilingMs: LISTING_ALLOWANCE_MS });
    if (floor) expect({ pass: row.pass, kind: row.meta?.kind }, row.details).toEqual({ pass: true, kind: undefined });
    else expect(row.meta, row.details).toMatchObject({ classification: "infra", kind: "hang", file: "tests/c.test.ts", hangBudgetMs: 300 });
  }
}, 90_000);

test("through runGates a stand-in runner resolved as the worktree's vitest whose run branch alone writes a fresh case-specific marker recording its argv, absent before the gate and never written by its list branch, proves each case executed: its report written successful beside its own nonzero exit fails closed naming both, and its zero exit with no report fails closed naming the missing report, each with that case's marker present, its argv carrying the reporter, and the result row's spawned command line beginning with the configured command verbatim, so a fixture whose runner never ran, a marker any branch or an earlier case could leave, a configured command rewritten before it is spawned, or a report that rescues a red exit fails", async () => {
  for (const [mode, reason] of [["contradiction","process exited 1"],["absent","missing report"]]) {
    const f = fixture(false); fault(f,mode,mode);
    expect(existsSync(receipt(f,mode))).toBe(false);
    const row = await round(f,"npm test");
    executed(f,mode,row,"npm test");
    expect(row.pass).toBe(false); expect(row.meta?.classification).toBe("infra"); expect(row.details).toContain(reason);
    if (mode === "contradiction") expect(row.details).toContain("exit 0");
  }
}, 90_000);

test("through runGates a test command whose package script invokes vitest fails closed as an infra result naming the runner and the cause when the runner cannot list its files, when the runner refuses the gate's reporter, when no vitest binary exists in the worktree, and when the script body is compound with vitest followed by a second command, while none of the four is re-classified as a scripted command and the absent binary expects no execution marker, so a gate that falls back to the exit-code contract, forwards reporter arguments to a compound script's last command, or passes a zero exit with no report fails", async () => {
  for (const [mode, reason] of [["list","cannot list"],["refuse","refused reporter"],["missing-binary","binary does not exist"],["compound","compound"]]) {
    const f = fixture(false);
    if (mode !== "missing-binary") fault(f,mode,mode);
    if (mode === "compound") {
      writeFileSync(join(f.repo,"package.json"),JSON.stringify({scripts:{test:"vitest run; echo second"}})); commit(f.repo);
    }
    expect(existsSync(receipt(f,mode))).toBe(false);
    expect(isVitestTestCommand("npm test",f.repo)).toBe(true);
    const row = await round(f,"npm test");
    expect(row.pass).toBe(false); expect(row.meta?.classification).toBe("infra");
    expect(row.details).toContain("vitest"); expect(row.details).toContain(reason);
    if (mode === "refuse") executed(f,mode,row,"npm test");
    else expect(existsSync(receipt(f,mode))).toBe(false);
    if (mode === "list") expect(existsSync(receipt(f,mode)+".list.receipt")).toBe(true);
  }
}, 90_000);

// R41: run one battery with an explicit process-scoped npm lifecycle policy, restoring the fork's env after.
async function underLifecycle<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const prior = process.env.npm_config_ignore_scripts;
  if (value === undefined) delete process.env.npm_config_ignore_scripts; else process.env.npm_config_ignore_scripts = value;
  try { return await fn(); } finally {
    if (prior === undefined) delete process.env.npm_config_ignore_scripts; else process.env.npm_config_ignore_scripts = prior;
  }
}

test("through runGates a vitest suite holding a module whose whole body is skipped by describe.skipIf lists that module in its file-specification manifest beside the two executed ones, its report completes it as skipped with zero executed test bodies, the passing row names two executed and one skipped module and persists the expected manifest with the exact filesOnly listing invocation beside the report, a selected screen over the changed source and the added skipped file lists exactly those two and passes on its one executed module while the merge-candidate full manifest keeps all three, a report whose only manifest module is skipped fails closed naming no executed module, a skipped record's failure prose is ignored as a passed record's is, and a completion with an unknown status or malformed counts is rejected before any verdict, so a discovery that omits skipped modules, a pass that counts a skipped module as executed, or a verdict with no executed test body fails", async () => {
  const { f, row } = await runSkippedFixture();
  expect(row.pass, row.details).toBe(true);
  expect(row.meta?.manifest).toEqual(["tests/SIGTERM.test.ts", "tests/a.test.ts", "tests/b.test.ts"]);
  expect(row.meta?.executedModules).toBe(2);
  expect(row.meta?.skippedModules).toEqual(["tests/SIGTERM.test.ts"]);
  expect(row.details).toMatch(/3 manifest file\(s\) present exactly once; 2 executed, 1 skipped whole \(tests\/SIGTERM\.test\.ts\)/);
  expect(String(row.meta?.listingCommand)).toMatch(/ list --globals --filesOnly --json$/);
  expect(row.meta?.verification).toEqual({ protocol: VERIFICATION_PROTOCOL, lifecycle: "hooks", source: "explicit" });
  const report = privateFixtureReport(row);
  expect(report.completed["tests/SIGTERM.test.ts"]).toMatchObject({ status: "skipped", tests: { passed: 0, failed: 0, skipped: 1 } });
  expect(report.completed["tests/a.test.ts"]).toMatchObject({ status: "passed", tests: { passed: 1, failed: 0, skipped: 0 } });
  const manifestPath = String(row.meta?.manifestPath);
  expect(existsSync(manifestPath)).toBe(true);
  const persisted = JSON.parse(readFileSync(manifestPath, "utf8"));
  expect(persisted).toMatchObject({ nonce: row.meta?.nonce, listingCommand: row.meta?.listingCommand, listingExit: 0, files: row.meta?.manifest });
  expect(typeof persisted.listingStdoutSha256).toBe("string");

  // Selected screen: the diff touches src/a.ts only, so the screen's own listing (filters forwarded
  // to the same filesOnly discovery) is exactly its covering file; the merge-candidate full suite
  // that supersedes it lists all three, the skipped module included.
  const g = fixture();
  writeFileSync(join(g.repo, "tests/c.test.ts"), 'describe.skipIf(true)("env-gated", () => { test("never runs here", () => expect(1).toBe(2)); });\n');
  commit(g.repo);
  const screened = await round(g, "vitest run --globals", {}, true);
  expect(screened.pass, screened.details).toBe(true);
  // The diff changed src/a.ts AND added tests/c.test.ts, so the screen selects both; its own
  // manifest (a executed, c skipped whole) passes on the one executed module before the full suite.
  expect(screened.meta?.selectedTests).toEqual(["tests/a.test.ts", "tests/c.test.ts"]);
  expect(screened.meta?.fullSuite).toBe(true);
  expect(screened.meta?.manifest).toEqual(["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts"]);
  expect(screened.meta?.skippedModules).toEqual(["tests/c.test.ts"]);

  // Nothing executed is not a verdict.
  const now = Date.now();
  const onlySkipped = verifyManifestReport({ manifest: ["tests/c.test.ts"], nonce: "n", exitCode: 0, report: { nonce: "n",
    requested: ["tests/c.test.ts"], started: { "tests/c.test.ts": now },
    completed: { "tests/c.test.ts": { at: now, status: "skipped", tests: { passed: 0, failed: 0, skipped: 1 } } }, certificate: { at: now, exitCode: 0 } } });
  expect(onlySkipped).toMatchObject({ kind: "fail-closed", pass: false, meta: { infra: true, noExecutedModules: true, skippedModules: ["tests/c.test.ts"] } });
  expect(onlySkipped.details).toMatch(/no test body executed/);
  // A skipped record's failure prose is ignored exactly as a passed record's is (the pinned contract
  // above: failing identities come from FAILED completions only); an unknown status or malformed
  // counts never parse into a report at all.
  const skippedProse = verifyManifestReport({ manifest: ["tests/a.test.ts", "tests/b.test.ts"], nonce: "n", exitCode: 0, report: { nonce: "n",
    requested: ["tests/a.test.ts", "tests/b.test.ts"], started: { "tests/a.test.ts": now, "tests/b.test.ts": now },
    completed: { "tests/a.test.ts": { at: now, status: "skipped", failures: ["misleading tests/a.test.ts"] }, "tests/b.test.ts": { at: now, status: "passed" } },
    certificate: { at: now, exitCode: 0 } } });
  expect(skippedProse).toMatchObject({ kind: "pass", pass: true, meta: { executedModules: 1, skippedModules: ["tests/a.test.ts"] } });
  const bogus = join(f.artifacts, "bogus-status.json");
  writeFileSync(bogus, JSON.stringify({ nonce: "n", requested: ["tests/a.test.ts"], started: { "tests/a.test.ts": now },
    completed: { "tests/a.test.ts": { at: now, status: "bogus" } }, certificate: { at: now, exitCode: 0 } }));
  expect(readTestReport(bogus)).toBeUndefined();
  const badCounts = join(f.artifacts, "bad-counts.json");
  writeFileSync(badCounts, JSON.stringify({ nonce: "n", requested: ["tests/a.test.ts"], started: { "tests/a.test.ts": now },
    completed: { "tests/a.test.ts": { at: now, status: "passed", tests: { passed: "1", failed: 0, skipped: 0 } } }, certificate: { at: now, exitCode: 0 } }));
  expect(readTestReport(badCounts)).toBeUndefined();
}, 120_000);

test("through runGates a scratch checkout whose package declares pretest npm run build and whose only test imports the ignored dist that build writes passes its test gate under an explicit process-scoped npm_config_ignore_scripts=false with dist provisioned by the hook and the row recording lifecycle hooks, the same checkout with dist removed under npm_config_ignore_scripts=true is red for the test file that does not load with dist still absent and the row recording lifecycle ignore-scripts, and with no explicit policy the row records the policy measured from npm's resolved config with the outcome agreeing with it, so a runner child that does not receive the process policy, a verdict that hides which lifecycle it ran under, or a provisioning claimed by anything but the hook fails", async () => {
  const repo = makeRepo({
    ".gitignore": "node_modules/\ndist/\n",
    "build.mjs": 'import { mkdirSync, writeFileSync } from "node:fs"; mkdirSync("dist", { recursive: true }); writeFileSync("dist/a.js", "export const a = 1;\\n");\n',
    "tests/a.test.ts": 'import { a } from "../dist/a.js"; test("built identity", () => expect(a).toBe(1));\n',
    "package.json": JSON.stringify({ type: "module", scripts: { pretest: "npm run build", build: "node build.mjs", test: "vitest run --globals" } }),
  });
  symlinkSync(install, join(repo, "node_modules"), "dir");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "tests/a.test.ts"), 'import { a } from "../dist/a.js"; test("built identity", () => expect(a).toBe(1)); // touched\n'); commit(repo);
  const f: Fixture = { repo, base, artifacts: makeTestTempDir("vl1-lifecycle-") };
  const dist = join(repo, "dist/a.js");
  expect(existsSync(dist)).toBe(false);

  const hooks = await underLifecycle("false", () => round(f, "npm test"));
  expect(hooks.pass, hooks.details).toBe(true);
  expect(existsSync(dist)).toBe(true);
  expect(hooks.meta?.verification).toEqual({ protocol: VERIFICATION_PROTOCOL, lifecycle: "hooks", source: "explicit" });
  expect(String(hooks.meta?.spawnedCommand).startsWith("npm test")).toBe(true);

  rmSync(join(repo, "dist"), { recursive: true, force: true });
  writeFileSync(join(repo, "tests/a.test.ts"), 'import { a } from "../dist/a.js"; test("built identity", () => expect(a).toBe(1)); // again\n'); commit(repo);
  const ignored = await underLifecycle("true", () => round(f, "npm test"));
  // Without the hook there is no dist, so the module cannot even load. v2.51.0: the gate names the file and the reason, as for
  // any other failure of the work; before, it was a report with no failed test beside a nonzero exit.
  expect(ignored.pass).toBe(false);
  expect(ignored.meta).toMatchObject({ classification: "regression", failingFiles: ["tests/a.test.ts"] });
  expect(ignored.meta?.processExit).toBe(1);
  expect(ignored.details).toMatch(/FAIL tests\/a\.test\.ts: .*dist\/a\.js/);
  const unloaded = readTestReport(String(ignored.meta?.reportPath))!;
  expect({ requested: unloaded.requested, tests: unloaded.completed["tests/a.test.ts"]?.tests, exit: unloaded.certificate?.exitCode })
    .toEqual({ requested: ["tests/a.test.ts"], tests: { passed: 0, failed: 0, skipped: 0 }, exit: 1 });
  expect(existsSync(dist)).toBe(false);
  expect(ignored.meta?.verification).toEqual({ protocol: VERIFICATION_PROTOCOL, lifecycle: "ignore-scripts", source: "explicit" });

  writeFileSync(join(repo, "tests/a.test.ts"), 'import { a } from "../dist/a.js"; test("built identity", () => expect(a).toBe(1)); // third\n'); commit(repo);
  const measured = await underLifecycle(undefined, () => round(f, "npm test"));
  // With no explicit export the policy is MEASURED from npm's resolved config for this checkout —
  // the host's npmrc, which this test does not own — and the outcome must agree with it.
  const policy = measured.meta?.verification as { protocol: string; lifecycle: string; source: string };
  expect(policy).toEqual({ protocol: VERIFICATION_PROTOCOL, lifecycle: expect.stringMatching(/^(hooks|ignore-scripts)$/), source: "npm-config" });
  expect({ pass: measured.pass, dist: existsSync(dist), classification: measured.meta?.classification })
    .toEqual(policy.lifecycle === "hooks" ? { pass: true, dist: true, classification: undefined } : { pass: false, dist: false, classification: "regression" });
}, 180_000);

const SCRATCH_PRETEST_FILES = {
  ".gitignore": "node_modules/\ndist/\n",
  "build.mjs": 'import { mkdirSync, writeFileSync } from "node:fs"; mkdirSync("dist", { recursive: true }); writeFileSync("dist/a.js", "export const a = 1;\\n");\n',
  "tests/a.test.ts": 'import { a } from "../dist/a.js"; test("built identity", () => expect(a).toBe(1));\n',
  "package.json": JSON.stringify({ type: "module", scripts: { pretest: "npm run build", build: "node build.mjs", test: "vitest run --globals" } }),
};

test("production worktree recreation rebuilds a preserved clean tree before manifested tests under both hooks and ignore-scripts, while the unchanged checkout reuses its build receipt", async () => {
  for (const [value, lifecycle] of [["false", "hooks"], ["true", "ignore-scripts"]] as const) {
    const repo = makeRepo(SCRATCH_PRETEST_FILES);
    symlinkSync(install, join(repo, "node_modules"), "dir");
    const base = git(repo, "rev-parse", "HEAD");
    const driver = new SubprocessDriver();
    const branch = "tickmarkr/r41-recreate--T1";
    const wt = await driver.worktree(repo, branch, base);
    writeFileSync(join(wt, "tests/a.test.ts"), 'import { a } from "../dist/a.js"; test("built identity", () => expect(a).toBe(1)); // carried\n'); commit(wt);
    const tip = git(wt, "rev-parse", "HEAD");
    const tipTree = git(wt, "rev-parse", "HEAD^{tree}");
    const artifacts = makeTestTempDir("vl1-recreate-");
    const stateDir = makeTestTempDir("vl1-recreate-state-");
    const bl = { commands: {
      build: { cmd: "npm run build", exitCode: 0, fingerprints: [] },
      test: { cmd: "npm test", exitCode: 0, fingerprints: [], ceilingMs: 30_000, fileCount: 999 },
    } } as unknown as Baseline;
    const battery = (worktree: string, commands: Record<string, string>) => runGates(task, {
      worktree, baseRef: base, author: { adapter: "fake", model: "fake", tier: "mid", channel: "sub" },
      result: { ok: true, summary: "done", deviations: [], raw: "" }, commands, baseline: bl,
      channels: [], adapters: [], cfg: structuredClone(DEFAULT_CONFIG), artifactDir: artifacts, stateDir,
    });

    // The prior checkout: the build gate ran for real and left dist behind; its green is cached.
    const prior = await underLifecycle(value, () => battery(wt, { build: "npm run build" }));
    const priorBuild = prior.results.find((r) => r.gate === "build")!;
    expect(priorBuild.pass, priorBuild.details).toBe(true);
    expect(priorBuild.meta?.reused).toBeUndefined();
    expect(existsSync(join(wt, "dist/a.js"))).toBe(true);
    expect(priorBuild.meta?.verification).toEqual({ protocol: VERIFICATION_PROTOCOL, lifecycle, source: "explicit" });

    const live = await underLifecycle(value, () => battery(wt, { build: "npm run build" }));
    const liveBuild = live.results.find((r) => r.gate === "build")!;
    expect(liveBuild.meta?.reused).toBe(true);
    expect(liveBuild.evidenceReceipt).toEqual(priorBuild.evidenceReceipt);

    // The production recreation the daemon performs: preserve (nothing to preserve on a clean
    // checkout), re-add the worktree from its base, link node_modules only, carry the commit back.
    expect(await preserveWorktree(wt)).toBeUndefined();
    const recreated = await driver.worktree(repo, branch, base);
    expect(recreated).toBe(wt);
    expect(git(recreated, "rev-parse", "HEAD")).toBe(base);
    expect(existsSync(join(recreated, "dist"))).toBe(false);
    expect(existsSync(join(recreated, "node_modules", ".tickmarkr-given.json"))).toBe(true);
    await shGitOk(`git cherry-pick ${tip}`, recreated);
    expect(git(recreated, "rev-parse", "HEAD^{tree}")).toBe(tipTree);
    expect(existsSync(join(recreated, "dist"))).toBe(false);

    const round2 = await underLifecycle(value, () => battery(recreated, { build: "npm run build", test: "npm test" }));
    const build2 = round2.results.find((r) => r.gate === "build")!;
    expect(build2.pass).toBe(true);
    expect(build2.meta?.reused).not.toBe(true);
    expect(build2.meta?.verification).toEqual({ protocol: VERIFICATION_PROTOCOL, lifecycle, source: "explicit" });
    expect(build2.evidenceReceipt?.termination).toMatchObject({ kind: "exit", exitCode: 0 });
    expect(build2.evidenceReceipt?.invocationId).toBeDefined();
    expect(build2.evidenceReceipt?.invocationId).not.toBe(priorBuild.evidenceReceipt?.invocationId);
    const test2 = round2.results.find((r) => r.gate === "test")!;
    expect(String(test2.meta?.spawnedCommand).startsWith("npm test -- --reporter=")).toBe(true);
    expect(test2.meta?.verification).toEqual({ protocol: VERIFICATION_PROTOCOL, lifecycle, source: "explicit" });
    const report = readTestReport(String(test2.meta?.reportPath))!;
    expect(report.requested).toEqual(["tests/a.test.ts"]);
    // The fresh build supplies dist even when npm lifecycle hooks are disabled.
    expect(test2.meta?.reused).not.toBe(true);
    expect(test2.pass, test2.details).toBe(true);
    expect(existsSync(join(recreated, "dist/a.js"))).toBe(true);
    expect(report.started).toHaveProperty("tests/a.test.ts");
    expect(report.completed["tests/a.test.ts"]).toMatchObject({ status: "passed", tests: { passed: 1, failed: 0, skipped: 0 } });
    expect(report.certificate?.exitCode).toBe(0);
    expect(test2.meta?.executedModules).toBe(1);
  }
}, 240_000);

test("test: a manifested vitest run whose report is green but whose runner prints Error EAGAIN and exits 1 yields a failed test gate row retaining classification infra with a runner-level diagnostic, the available never-started and reporter error counts and the EAGAIN line, and persists the runner's stdout and stderr tail beside the manifest report while unavailable counts read unknown, so a red that records only the certificate or changes the existing verdict or classification fails", async () => {
  const f = fixture(false);
  fault(f, "runner-red", "runner-red");
  const row = await round(f);
  expect(row.pass).toBe(false);
  expect(row.meta?.classification).toBe("infra");
  expect(row.details).toContain("report has no failed tests but the process exited 1");
  expect(row.details).toContain("classification: infra; runner-level diagnostic: never-started 2; reporter errors 1");
  expect(row.details).toContain("Error EAGAIN");
  for (const [key, ending] of [["stdoutPath", "runner stdout tail"], ["stderrPath", "Error EAGAIN\n"]]) {
    const path = String(row.meta?.[key]);
    expect(path).toBe(join(f.artifacts, row.evidenceReceipt![key === "stdoutPath" ? "stdout" : "stderr"].path));
    const bytes = readFileSync(path);
    expect(bytes.length).toBe(16 * 1024);
    expect(bytes.toString().endsWith(ending)).toBe(true);
  }
  const old = fixture(false);
  fault(old, "contradiction", "contradiction");
  const oldRow = await round(old);
  expect(oldRow.pass).toBe(false);
  expect(oldRow.meta?.classification).toBe("infra");
  expect(oldRow.details).toContain("never-started 0; reporter errors unknown");
  const absent = fixture(false);
  fault(absent, "absent", "absent");
  expect((await round(absent)).details).toContain("never-started unknown; reporter errors unknown");
}, 80_000); // row 478: measured 6,061 ms (spec), 7,093 ms (worker); ten times, rounded up to 10 s

test("test: a manifested run with one module that fails to load yields a certificate carrying errors 1 and a gate row whose details name that module's load error while its classification and pass verdict are exactly what the same report produced before this change, so a load error recorded without its module name or a row whose verdict moved fails", async () => {
  const f = fixture();
  rmSync(join(f.repo, "tests/b.test.ts"));
  writeFileSync(join(f.repo, "tests/a.test.ts"), 'import "../missing-module.js"; test("unreachable", () => {});\n');
  commit(f.repo);
  const row = await round(f);
  const report = readTestReport(String(row.meta?.reportPath))!;
  expect(report.certificate?.errors).toBe(1);
  expect(row.details).toContain("tests/a.test.ts");
  expect(row.details).toContain("missing-module");
  const before = structuredClone(report);
  delete before.certificate!.errors;
  delete before.certificate!.diagnostics;
  const verdict = verifyManifestReport({ manifest: row.meta!.manifest as string[], nonce: report.nonce, report: before, exitCode: 1 });
  expect(row.pass).toBe(verdict.pass);
  expect(row.meta?.classification).toBe(verdict.meta.classification);
  expect(row.pass).toBe(false);
  // v2.51.0: the file's own failure, no longer the machine's.
  expect(row.meta?.classification).toBe("regression");
}, 60_000);

test("test: through the test gate a vitest run holding one failing assertion yields a failed row whose meta carries that failure's evidence beside an unchanged regression classification, so a verdict that drops the evidence fails", async () => {
  const red = await runAssertionFixture();
  expect(red.pass).toBe(false);
  expect(red.meta?.classification).toBe("regression");
  expect(red.meta?.failingFiles).toEqual(["tests/b.test.ts"]);
  expect(red.meta?.failingTests).toHaveLength(1);
  const evidence = red.meta?.failureEvidence as Array<Record<"test" | "text", string>>;
  expect(evidence).toHaveLength(1);
  expect(evidence[0]!.test).toBe("tests/b.test.ts > scope list");
  expect(evidence[0]!.text).toContain("src/nested/in-scope.ts");
  expect(Buffer.byteLength(evidence[0]!.text)).toBeLessThanOrEqual(4096);
  expect(privateFixtureReport(red).completed["tests/b.test.ts"]?.evidence).toEqual(evidence);
}, 60_000);

test("test: a test gate receipt carries the invocation nonce beside the same artifact hash and count fields as build and lint, so a test row whose paths carry no hash fails", async () => {
  const { createHash } = await import("node:crypto");
  const { GateEvidenceReceiptSchema } = await import("../../src/run/protocol.js");
  const { evaluateManifestedTest } = await import("../../src/gates/test-manifest.js");
  const f = fixture(false); fault(f, "evidence", "runner-red");
  const row = await evaluateManifestedTest("vitest run --globals", f.repo, { artifactDir: f.artifacts });
  const receipt = row.evidenceReceipt!;
  expect(GateEvidenceReceiptSchema.safeParse(receipt).success).toBe(true);
  expect(receipt.invocationId).toBe(row.meta.nonce); expect(receipt.nonce).toBe(row.meta.nonce);
  for (const ref of [receipt.stdout, receipt.stderr]) {
    const bytes = readFileSync(join(f.artifacts, ref.path));
    expect(ref.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(ref.retainedBytes).toBe(bytes.length); expect(ref.retainedBytes).toBe(16384);
    expect(ref.droppedBytes).toBeGreaterThan(0); expect(ref.truncated).toBe(true);
  }
});

test("test: one successful plus one failed executed command each under healthy or injected failing evidence persistence through the manifested or the non manifested production call keep pass classification plus recovery decision unchanged under capture-failed evidence whereas a command that failed to launch stays infra, so a successful command turned infra by a lost tail fails", async () => {
  const { evaluateManifestedTest } = await import("../../src/gates/test-manifest.js");
  const { failureDisposition } = await import("../../src/run/recovery.js");
  const { setSpawnForTests, resetSpawnForTests } = await import("../../src/run/git.js");
  const failWrite = () => { throw new Error("injected evidence disk failure"); };
  for (const failed of [false, true]) {
    const f = fixture(false); fault(f, "persistence", failed ? "failed" : "pass");
    const cmd = "vitest run --globals";
    const normal = await evaluateManifestedTest(cmd, f.repo, { artifactDir: f.artifacts });
    const lost = await evaluateManifestedTest(cmd, f.repo, { artifactDir: f.artifacts, evidence: { write: failWrite } });
    expect(lost.pass).toBe(!failed); expect(lost.pass).toBe(normal.pass);
    expect(lost.classification).toBe(normal.classification);
    expect(failureDisposition(lost)).toBe(failureDisposition(normal));
    expect(lost.evidenceReceipt?.availability).toBe("capture-failed");
    expect(normal.evidenceReceipt?.availability).toBe("available");
    for (const gate of ["build", "lint", "test"]) {
      const scripted = failed ? "echo 'Error: assertion broken'; exit 1" : "echo fine";
      const base = { commands: { [gate]: { exitCode: 0, fingerprints: [] } } };
      let retries = 0;
      const [healthy] = await compareToBaseline(f.repo, { [gate]: scripted }, base, [gate], { evidence: { artifactDir: f.artifacts }, authorizeRetry: () => { retries++; return false; } });
      const [broken] = await compareToBaseline(f.repo, { [gate]: scripted }, base, [gate], { evidence: { artifactDir: f.artifacts, write: failWrite }, authorizeRetry: () => { retries++; return false; } });
      expect(broken.pass).toBe(!failed); expect(broken.pass).toBe(healthy.pass);
      expect(broken.meta?.classification).toBe(healthy.meta?.classification);
      expect(failureDisposition(broken)).toBe(failureDisposition(healthy)); expect(retries).toBe(0);
      expect(broken.evidenceReceipt?.availability).toBe("capture-failed");
      const captured = await captureBaseline(f.repo, { [gate]: scripted }, { evidence: { artifactDir: f.artifacts, write: failWrite } });
      expect(captured.commands[gate].exitCode).toBe(failed ? 1 : 0);
      expect(captured.evidenceReceipts?.[gate].availability).toBe("capture-failed");
    }
  }
  const f = fixture(false); fault(f, "launch", "pass");
  try {
    setSpawnForTests(() => { throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }); });
    const missing = await evaluateManifestedTest("vitest run", f.repo, { artifactDir: f.artifacts, evidence: { write: failWrite } });
    expect(missing.pass).toBe(false); expect(missing.classification).toBe("infra");
    expect(failureDisposition(missing)).toBe("infrastructure");
    expect(missing.evidenceReceipt?.availability).toBe("not-started");
    const [scripted] = await compareToBaseline(f.repo, { build: "echo fine" }, { commands: {} }, ["build"], { evidence: { artifactDir: f.artifacts, write: failWrite } });
    expect(scripted.pass).toBe(false); expect(failureDisposition(scripted)).toBe("infrastructure"); expect(scripted.evidenceReceipt?.availability).toBe("not-started");
    expect(scripted.evidenceReceipt?.termination.kind).toBe("not-started");
  } finally { resetSpawnForTests(); }
}, 100_000); // row 478: measured 9,198 ms (spec), 9,759 ms (worker); ten times, rounded up to 10 s

test("test: a receipt survives the dirty worktree substitution at both battery seams and binds run task attempt gate plus subject commit under distinct invocation ids across a retry a selected screen or the full suite, so a receipt lost at substitution or reused invocation ids fail", async () => {
  const { GateEvidenceReceiptSchema } = await import("../../src/run/protocol.js");
  const { setCalmWindowForTests, resetCalmWindowForTests } = await import("../../src/gates/baseline.js");
  const allIds: string[] = [];
  for (const fullOnly of [false, true]) {
    const f = fixture(false);
    writeFileSync(join(f.repo, "gate.sh"), `if ${fullOnly ? '[ "$#" = 0 ]' : 'true'}; then echo dirty >> src/a.ts; fi\necho completed\n`); commit(f.repo);
    const subjectCommit = git(f.repo, "rev-parse", "HEAD");
    const cmd = "sh gate.sh";
    const published: GateResult[] = [];
    const result = await runGates(fullOnly ? diagnosed : task, {
      worktree: f.repo, baseRef: f.base, author: { adapter: "fake", model: "fake", tier: "mid", channel: "sub" },
      result: { ok: true, summary: "done", deviations: [], raw: "" }, commands: { test: cmd },
      baseline: baseline(cmd, { fileCount: null, ...(fullOnly ? ADMITTED : {}) }),
      channels: [], adapters: [], cfg: structuredClone(DEFAULT_CONFIG), artifactDir: f.artifacts, selectTests: fullOnly,
      // v2.6.7 T1: the selected run is an admitted attributed test-red diagnostic
      ...(fullOnly ? { ...judged(), requiredRepairTests: ["tests/a.test.ts"], selectionReason: "known-failing-files" } : {}),
      buildReceiptIdentity: { runId: "receipt-run", taskId: "T1", attempt: 3, gateRound: 2 },
      onGate: (e) => { if (e.phase === "end" && e.gate === "test") published.push(e.result); },
    });
    const row = result.results.find(r => r.gate === "test")!;
    expect(row.pass, row.details).toBe(false); expect(row.details).toMatch(/dirty|tracked/i);
    expect(row.evidenceReceipt?.termination.exitCode).toBe(0);
    expect(row.evidenceReceipts).toHaveLength(1);
    // the diagnostic's receipt rides its own published row
    const receipts = published.flatMap((r) => r.evidenceReceipts ?? []);
    expect(receipts).toHaveLength(fullOnly ? 2 : 1);
    for (const receipt of receipts) {
      expect(GateEvidenceReceiptSchema.safeParse(receipt).success).toBe(true);
      expect(receipt.subject).toEqual({ runId: "receipt-run", taskId: "T1", attempt: 3, gate: "test", subjectCommit });
      allIds.push(receipt.invocationId);
    }
  }
  const f = fixture(false);
  const marker = join(f.artifacts, "retry-marker");
  const cmd = `if [ -f '${marker}' ]; then echo done; else touch '${marker}'; echo 'Error: spawn EAGAIN'; exit 1; fi`;
  try {
    setCalmWindowForTests({ loadProvider: () => 0, calmLoad: () => 1 });
    const [row] = await compareToBaseline(f.repo, { test: cmd }, baseline(cmd, { fileCount: null }), ["test"], {
      authorizeRetry: () => true, evidence: { artifactDir: f.artifacts, runId: "receipt-run", taskId: "T1", attempt: 4 },
    });
    expect(row.pass).toBe(true); expect(row.evidenceReceipts).toHaveLength(2);
    expect(row.evidenceReceipts!.map(r => r.termination.exitCode)).toEqual([1, 0]);
    for (const receipt of row.evidenceReceipts!) {
      expect(receipt.subject.attempt).toBe(4); allIds.push(receipt.invocationId);
    }
  } finally { resetCalmWindowForTests(); }
  const { spawn } = await import("node:child_process");
  const { setSpawnForTests, resetSpawnForTests } = await import("../../src/run/git.js");
  let spawns = 0;
  try {
    setSpawnForTests(((...args: Parameters<typeof spawn>) => {
      if (spawns++ === 0) {
        const refused = spawn("/__tickmarkr_missing_evidence_runner__", [], args[2]);
        refused.prependListener("error", error => Object.assign(error, { code: "EAGAIN" }));
        return refused;
      }
      return spawn(...args);
    }) as typeof spawn);
    const [row] = await compareToBaseline(f.repo, { build: "echo completed" }, { commands: {} }, ["build"], { evidence: { artifactDir: f.artifacts } });
    expect(row.pass).toBe(true); expect(row.evidenceReceipts).toHaveLength(2);
    expect(row.evidenceReceipts!.map(r => r.termination.kind)).toEqual(["not-started", "exit"]);
    allIds.push(...row.evidenceReceipts!.map(r => r.invocationId));
  } finally { resetSpawnForTests(); }
  expect(new Set(allIds).size).toBe(allIds.length);
}, 30_000);


test("manifest evidence with an undefined artifact override persists at its reported paths", async () => {
  const { evaluateManifestedTest } = await import("../../src/gates/test-manifest.js");
  const f = fixture(false); fault(f, "artifact-fallback", "pass");
  const row = await evaluateManifestedTest("vitest run --globals", f.repo, {
    artifactDir: f.artifacts, evidence: { artifactDir: undefined },
  });
  expect(row.pass, row.details).toBe(true);
  expect(row.evidenceReceipts).toHaveLength(2);
  for (const receipt of row.evidenceReceipts!) {
    expect(receipt.availability).toBe("available");
    for (const ref of [receipt.stdout, receipt.stderr]) {
      expect(readFileSync(join(f.artifacts, ref.path)).length).toBe(ref.retainedBytes);
    }
  }
  expect(row.meta.stdoutPath).toBe(join(f.artifacts, row.evidenceReceipt!.stdout.path));
  expect(row.meta.stderrPath).toBe(join(f.artifacts, row.evidenceReceipt!.stderr.path));
});

// A deterministic pool-boundary fault, with real child processes and independent invocation logs.
// Only the runner's transport failure is injected; discovery, gate, receipts and tip journal are real.
type InFlightFile = { file: string; activeMs: number; finish?: boolean };

function strandedFixture(mutate = "", retryMode = "pass", allSkipped = false, retryMutation = "", mismatch = false, faultFirstSingle = false,
  inFlight: { first?: InFlightFile; continuation?: InFlightFile } = {}) {
  const f = fixture(false);
  const files = ["tests/a.test.ts", "tests/parallel-skip.test.ts", "tests/single.test.ts", "tests/single-skip.test.ts"];
  const log = join(f.artifacts, "invocations.json");
  mkdirSync(join(f.repo, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(f.repo, "node_modules/.bin/vitest"), `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2), all = ${JSON.stringify(files)}, log = ${JSON.stringify(log)};
const filters = args.filter(a => !a.startsWith('-') && a.endsWith('.test.ts'));
const excluded = args.filter(a => a.startsWith('--exclude=')).map(a => a.slice(10));
const files = all.filter(f => (!filters.length || filters.some(q => path.resolve(f).includes(q))) && !excluded.includes(f));
if (args[0] === 'list') { const listed = ${mismatch} && filters.length ? all : files; console.log(JSON.stringify(listed.map(file => ({ file: path.resolve(file) })))); process.exit(0); }
const runs = fs.existsSync(log) ? JSON.parse(fs.readFileSync(log, 'utf8')) : [];
// faultFirstSingle: only the first payload naming a single-fork file strands; earlier payloads run clean.
const single = (r) => r.some(f => f.includes('single'));
const retry = ${faultFirstSingle} ? runs.some(r => single(r.files)) || !single(files) : runs.length > 0, now = Date.now();
const present = retry ? files : files.filter(f => !f.includes('single'));
const report = { nonce: process.env.TICKMARKR_TEST_NONCE, requested: files,
 scheduling: Object.fromEntries(files.map(f => [f, { pool: 'forks', singleFork: f.includes('single') }])),
 started: Object.fromEntries(present.map(f => [f, now])),
 completed: Object.fromEntries(present.map(f => [f, { at: now, status: ${allSkipped} || f.includes('skip') ? 'skipped' : 'passed' }])),
 certificate: { at: now, exitCode: retry ? 0 : 1, errors: retry ? 0 : 1,
 diagnostics: retry ? [] : ['Error: [vitest-worker]: Timeout calling "onTaskUpdate"'] } };
let code = retry ? 0 : 1;
if (!retry) { ${mutate} } else { ${retryMutation} }
if (retry && ${JSON.stringify(retryMode)} === 'failed') { report.completed[files[0]].status = 'failed'; report.certificate.exitCode = code = 1; }
if (retry && ${JSON.stringify(retryMode)} === 'stranded') { delete report.started[files[0]]; delete report.completed[files[0]]; report.certificate.exitCode = code = 1; report.certificate.errors = 1; report.certificate.diagnostics = ['Error: [vitest-worker]: Timeout calling "onTaskUpdate"']; }
if (retry && ${JSON.stringify(retryMode)} === 'skipped') for (const c of Object.values(report.completed)) c.status = 'skipped';
runs.push({ args, files, nonce: report.nonce, reportPath: process.env.TICKMARKR_TEST_REPORT });
fs.writeFileSync(log, JSON.stringify(runs));
const reportPath = process.env.TICKMARKR_TEST_REPORT;
const finish = () => {
  fs.writeFileSync(reportPath + '.tmp', JSON.stringify(report));
  fs.renameSync(reportPath + '.tmp', reportPath);
  console.log('invocation phase ' + runs.length); console.error('stderr phase ' + runs.length);
  process.exit(code);
};
const inFlight = (${JSON.stringify(inFlight)})[retry ? 'continuation' : 'first'];
if (inFlight) {
  const { file, activeMs, finish: willFinish } = inFlight;
  report.started[file] = now - activeMs;
  const partial = { ...report, completed: { ...report.completed } };
  delete partial.completed[file];
  delete partial.certificate;
  fs.writeFileSync(reportPath + '.tmp', JSON.stringify(partial));
  fs.renameSync(reportPath + '.tmp', reportPath);
  if (willFinish) setTimeout(finish, 750);
  else setInterval(() => {}, 1000);
} else finish();
`, { mode: 0o755 });
  return { ...f, files, runs: () => JSON.parse(readFileSync(log, "utf8")) as Array<{ args: string[]; files: string[]; nonce: string; reportPath: string }> };
}

test("test: through the gate battery a first run whose single fork files never started after a worker RPC timeout re-runs exactly those files once and passes when they pass even though a parallel file and a single fork file were skipped whole, so a gate that fails closed or re-runs the whole suite or counts a skip as a failure fails", async () => {
  const f = strandedFixture();
  const row = await round(f);
  expect(row.pass, row.details).toBe(true);
  const runs = f.runs();
  expect(runs.map(r => r.files)).toEqual([f.files, f.files.slice(2)]);
  expect(runs[0]!.nonce).not.toBe(runs[1]!.nonce);
  expect(row.meta).toMatchObject({ executedModules: 2, skippedModules: [f.files[1], f.files[3]], retryable: false });
  for (const run of runs) expect(row.details).toContain(run.nonce);
  expect(readTestReport(runs[0]!.reportPath)?.certificate?.exitCode).toBe(1);
  expect(readTestReport(runs[1]!.reportPath)?.certificate?.exitCode).toBe(0);
  // Skips are accounted across BOTH phases; a wholly skipped retry can still finish the manifest.
  const skippedRetry = strandedFixture("", "skipped");
  expect((await round(skippedRetry)).meta).toMatchObject({ executedModules: 1 });
  const noExecution = strandedFixture("", "pass", true);
  const refused = await round(noExecution);
  expect(refused.pass).toBe(false);
  expect(refused.meta?.noExecutedModules).toBe(true);
  expect(noExecution.runs()).toHaveLength(2);
}, 80_000); // row 478: measured 7,319 ms (spec), 7,975 ms (worker); ten times, rounded up to 10 s

test("test: OBS-1166 under a real vitest projects config a stranded single-fork retry built from the selected screen's narrowed command lists the whole selection, whereas one built from the un-narrowed command lists exactly the stranded file through both a direct runner command and an npm script, and a full-suite retry still lists exactly the stranded file, and through the gate battery a selected screen that strands its single fork file re-runs it with the stranded file as the only positional filter, so a retry that keeps the selection's filters or a gate that hands the narrowed command to the retry fails", async () => {
  const files = ["tests/p1.test.ts", "tests/p2.test.ts", "tests/s.test.ts"];
  const body = "import { test, expect } from 'vitest'; test('owned', () => expect(1).toBe(1));\n";
  // realpath: the retry names the stranded file by its absolute path, and vitest matches that filter
  // against the resolved module path (macOS's /var -> /private/var), exactly as forced-stall.e2e does.
  const repo = realpathSync(makeRepo({
    ".gitignore": "node_modules/\n",
    "package.json": JSON.stringify({ type: "module", scripts: { test: "vitest run --configLoader native" } }),
    ...Object.fromEntries(files.map(f => [f, body])),
    // Mirrors this repository's config shape: every project declares its own exclude, so the CLI's
    // --exclude never reaches the project — only the positional filters decide what it collects.
    "vitest.config.mjs": `export default { test: { pool: 'forks', projects: [
  { extends: true, test: { name: 'parallel', include: ['tests/p1.test.ts', 'tests/p2.test.ts'], exclude: ['**/node_modules/**'], pool: 'forks' } },
  { extends: true, test: { name: 'serial', include: ['tests/s.test.ts'], exclude: ['**/node_modules/**'], pool: 'forks', poolOptions: { forks: { singleFork: true } } } }
] } };\n`,
  }));
  symlinkSync(install, join(repo, "node_modules"), "dir");
  const stranded = ["tests/s.test.ts"], completed = ["tests/p1.test.ts", "tests/p2.test.ts"];
  const env = { ...process.env };
  for (const key of ["VITEST", "TEST", "VITEST_WORKER_ID", "VITEST_POOL_ID"]) delete env[key];
  const dir = makeTestTempDir("obs1166-listing-");
  const listed = async (command: string) => (await discoverTestManifest(command, repo, { dir, nonce: randomBytes(8).toString("hex"), env })).files;
  for (const cmd of ["vitest run --configLoader native", "npm test"]) {
    // The shipped 2.6.0 construction: the narrowed command plus the stranded paths — the selection's filters OR in.
    const narrowed = singleForkRetryCommand(testCommandForFiles(cmd, files), repo, stranded, completed);
    expect(narrowed).toContain("--exclude=");
    const before = await listed(narrowed);
    expect(before.length, `${cmd}: ${before.join(",")}`).toBeGreaterThan(stranded.length);
    const rebuilt = singleForkRetryCommand(cmd, repo, stranded, completed);
    expect(rebuilt).toContain("--exclude=");
    expect(rebuilt.split("--exclude=")[0]).not.toContain("tests/p1.test.ts"); // completed files appear only under --exclude, never as filters
    expect(await listed(rebuilt), cmd).toEqual(stranded);
  }
  // A full suite has no prior positional filters: the same construction still lists exactly the stranded set.
  expect(await listed(singleForkRetryCommand("vitest run --configLoader native", repo, stranded, completed))).toEqual(stranded);

  // The gate battery: the known failing file reruns alone (row 561), then the screen over a changed parallel and
  // single fork file strands the latter.
  const f = strandedFixture("", "pass", false, "", false, true);
  writeFileSync(join(f.repo, "tests/single.test.ts"), 'import { a } from "../src/a"; test("single", () => expect(a).toBe(3));\n'); commit(f.repo);
  const row = await round(f, "vitest run --globals", { fileDurations: [{ file: "tests/a.test.ts", durationMs: 5_000 },
    { file: "tests/single.test.ts", durationMs: 5_000 }, { file: "tests/heavy.test.ts", durationMs: 80_000 }] }, true);
  expect(row.pass, row.details).toBe(true);
  const runs = f.runs();
  expect(runs.slice(0, 3).map(r => r.files)).toEqual([["tests/a.test.ts"], ["tests/a.test.ts", "tests/single.test.ts"], ["tests/single.test.ts"]]);
  const retryFilters = runs[2]!.args.filter(a => !a.startsWith("-") && a !== "run");
  expect(retryFilters).toEqual([join(realpathSync(f.repo), "tests/single.test.ts")]);
  expect(runs[2]!.args).toContain("--exclude=tests/a.test.ts");
}, 90_000);

describe("test: a report stranding a whole parallel project or lacking the reporter's scheduling record or starting no file or holding an unexpected lifecycle member or a certificate exit that disagrees with the process or a failed or unfinished started file or a diagnostic other than a worker RPC timeout is never re-run and keeps today's fail-closed verdict, so a retry that launders a runner failure fails", () => {
  const assertFailClosed = async (mutations: string[]) => {
    for (const mutation of mutations) {
      const f = strandedFixture(mutation);
      const row = await round(f);
      expect(row.pass, mutation).toBe(false);
      expect(f.runs(), mutation).toHaveLength(1);
      const run = f.runs()[0]!;
      const original = verifyManifestReport({ manifest: f.files, nonce: row.meta!.nonce as string,
        exitCode: row.meta!.processExit as number, report: readTestReport(run.reportPath) });
      expect(row.details, mutation).toContain(original.details);
    }
  };

  test("a report stranding a whole parallel project is never re-run and keeps today's fail-closed verdict", async () => {
    await assertFailClosed(["delete report.started[all[1]]; delete report.completed[all[1]];"]);
  }, 60_000);

  test("a report lacking the reporter's scheduling record or naming another pool is never re-run and keeps today's fail-closed verdict", async () => {
    await assertFailClosed([
      "delete report.scheduling;", "delete report.scheduling[all[0]];",
      "report.scheduling[all[0]].singleFork = undefined;", "report.scheduling[all[0]].pool = 'threads';",
    ]);
  }, 100_000); // row 478: measured 7,870 ms (spec), 9,451 ms (worker); ten times, rounded up to 10 s

  test("a report starting no file is never re-run and keeps today's fail-closed verdict", async () => {
    await assertFailClosed(["report.started = {}; report.completed = {};"]);
  }, 60_000);

  test("a report holding an unexpected lifecycle member, a stale nonce or a duplicate is never re-run and keeps today's fail-closed verdict", async () => {
    await assertFailClosed([
      "report.started['unexpected.test.ts'] = now;", "report.requested.push('unexpected.test.ts');",
      "report.completed['unexpected.test.ts'] = { at: now, status: 'passed' };",
      "report.nonce = 'old';", "report.requested.push(all[0]);", "report.duplicateCompletions = [all[0]];",
      "delete report.started[all[0]];",
    ]);
  }, 170_000); // row 478: measured 13,380 ms (spec), 16,297 ms (worker); ten times, rounded up to 10 s

  test("a certificate exit that disagrees with the process is never re-run and keeps today's fail-closed verdict", async () => {
    await assertFailClosed(["report.certificate.exitCode = 0;", "code = 0;", "code = 2; report.certificate.exitCode = 2;"]);
  }, 80_000); // row 478: measured 7,607 ms (worker); ten times, rounded up to 10 s

  test("a failed or unfinished started file is never re-run and keeps today's fail-closed verdict", async () => {
    await assertFailClosed(["report.completed[all[0]].status = 'failed';", "delete report.completed[all[0]];", "report.started[all[2]] = now;"]);
  }, 100_000); // row 478: measured 9,691 ms (worker); ten times, rounded up to 10 s

  test("a diagnostic other than a worker RPC timeout, or none, is never re-run and keeps today's fail-closed verdict", async () => {
    await assertFailClosed([
      "report.certificate.diagnostics.push('Error: spawn EAGAIN'); report.certificate.errors++;",
      "report.certificate.diagnostics = ['AssertionError: [vitest-worker]: Timeout calling \"onTaskUpdate\"'];",
      "report.certificate.diagnostics = ['Error: [vitest-api]: Timeout calling \"onTaskUpdate\"'];",
      "report.certificate.diagnostics = [];", "report.certificate.errors = 2;", "delete report.certificate;",
    ]);
  }, 160_000); // row 478: measured 11,379 ms (spec), 15,885 ms (worker); ten times, rounded up to 10 s
});

test("test: a re-run whose own report fails or strands a file fails the gate naming both nonces and launches no second re-run while each invocation keeps its own receipt, so a retry that reports the first run's green or overwrites its evidence fails", async () => {
  const { createHash } = await import("node:crypto");
  for (const mode of ["failed", "stranded"]) {
    const f = strandedFixture("", mode);
    const row = await round(f);
    expect(row.pass).toBe(false);
    expect(row.meta?.retryable).toBe(false);
    const runs = f.runs();
    expect(runs).toHaveLength(2);
    expect(runs[1]!.files).toEqual(f.files.slice(2));
    expect(row.meta?.nonce).toBe(runs[1]!.nonce);
    const ids = new Set<string>();
    for (const [index, run] of runs.entries()) {
      expect(row.details).toContain(run.nonce);
      const receipt = row.evidenceReceipts!.find(r => r.nonce === run.nonce)!;
      expect(receipt.invocationId).toBe(run.nonce);
      ids.add(receipt.invocationId);
      expect(readTestReport(run.reportPath)?.nonce).toBe(run.nonce);
      for (const stream of [receipt.stdout, receipt.stderr]) {
        const bytes = readFileSync(join(f.artifacts, stream.path));
        expect(stream.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
        expect(bytes.toString()).toContain(`phase ${index + 1}`);
      }
    }
    expect(ids.size).toBe(2);
    expect(row.evidenceReceipt?.nonce).toBe(runs[1]!.nonce);
  }
}, 60_000);

test("test: tip verify of an integration tip whose first run stranded its single fork files after a worker RPC timeout re-runs only those files once and journals a passing tip row naming the retry, so a tip verify that stays red on the stall fails", async () => {
  const { Journal } = await import("../../src/run/journal.js");
  const { verifyIntegrationTipCached } = await import("../../src/run/daemon.js");
  const f = strandedFixture();
  const journal = Journal.create(f.repo, "run-stranded-tip");
  const commands = { test: "vitest run --globals" };
  journal.append("run-start", undefined, { commands });
  expect(await verifyIntegrationTipCached(f.repo, commands, journal)).toBe(false);
  const runs = f.runs();
  expect(runs.map(r => r.files)).toEqual([f.files, f.files.slice(2)]);
  const rows = journal.read().filter(r => r.event === "tip-verify");
  expect(rows).toHaveLength(1);
  expect(rows[0]!.data).toMatchObject({ pass: true, nonce: runs[1]!.nonce });
  expect(rows[0]!.data.details).toContain(runs[0]!.nonce);
  expect(rows[0]!.data.details).toContain(runs[1]!.nonce);
}, 60_000);

test("test: production task and tip recovery rediscover and run exactly the stranded serial file through a symlinked fixture root versus the direct root, so an empty positional-filter discovery or completed-file rerun fails", async () => {
  // OBS-1180: real Vitest in both phases under a projects config; the wrapper injects only the stranded
  // serial-project certificate after the first real run. Vitest resolves its root through every symlink,
  // so a retry filter rooted at the symlink path would discover nothing.
  const body = "import { test, expect } from 'vitest'; test('owned', () => expect(1).toBe(1));\n";
  // A fresh repository per case: verdict reuse is keyed by the realpath worktree, so a shared one would
  // let the symlinked case replay the direct case's verdict instead of running.
  const rooted = (symlinked: boolean) => {
    const evidence = realpathSync(makeTestTempDir("obs1180-"));
    const log = join(evidence, "invocations.json");
    const direct = realpathSync(makeRepo({
      ".gitignore": "node_modules\n.vitest-cache/\n",
      "package.json": JSON.stringify({ type: "module" }),
      ...Object.fromEntries(["tests/p1.test.ts", "tests/p2.test.ts", "tests/s.test.ts"].map(f => [f, body])),
      "vitest.config.mjs": `export default { test: { pool: 'forks', projects: [
  { extends: true, test: { name: 'parallel', include: ['tests/p1.test.ts', 'tests/p2.test.ts'], exclude: ['**/node_modules/**'], pool: 'forks' } },
  { extends: true, test: { name: 'serial', include: ['tests/s.test.ts'], exclude: ['**/node_modules/**'], pool: 'forks', poolOptions: { forks: { singleFork: true } } } }
] } };\n`,
      "vitest.mjs": `
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2), listing = argv[0] === 'list', log = ${JSON.stringify(log)};
const rows = existsSync(log) ? JSON.parse(readFileSync(log, 'utf8')) : [];
const child = spawnSync(process.execPath, [${JSON.stringify(join(realpathSync(install), "vitest/vitest.mjs"))}, ...argv], { stdio: listing ? ['ignore', 'pipe', 'inherit'] : 'inherit', encoding: 'utf8' });
if (listing) process.stdout.write(child.stdout);
const file = process.env.TICKMARKR_TEST_REPORT, report = !listing && file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
rows.push({ argv, listing, listed: listing ? JSON.parse(child.stdout.slice(child.stdout.indexOf('['))).map(r => r.file) : undefined,
  started: report ? Object.keys(report.started).sort() : undefined });
writeFileSync(log, JSON.stringify(rows));
if (child.status !== 0 || listing) process.exit(child.status ?? 1);
if (rows.filter(r => !r.listing).length === 1) {
  for (const [name, scheduled] of Object.entries(report.scheduling)) if (scheduled.singleFork) { delete report.started[name]; delete report.completed[name]; }
  report.certificate.exitCode = 1; report.certificate.errors = 1;
  report.certificate.diagnostics = ['Error: [vitest-worker]: Timeout calling "onTaskUpdate"'];
  writeFileSync(file, JSON.stringify(report)); process.exit(1);
}
`,
    }));
    symlinkSync(install, join(direct, "node_modules"), "dir");
    const base = git(direct, "rev-parse", "HEAD");
    writeFileSync(join(direct, "tests/s.test.ts"), body.replace("owned", "owned serial")); commit(direct);
    const link = join(evidence, "link");
    symlinkSync(direct, link, "dir");
    expect(realpathSync(link)).toBe(direct);
    expect(link).not.toBe(direct);
    return { root: symlinked ? link : direct, direct, base, log };
  };
  const cmd = "node vitest.mjs run --configLoader native";
  const { Journal } = await import("../../src/run/journal.js");
  const { verifyIntegrationTipCached } = await import("../../src/run/daemon.js");
  const phases: Record<string, (root: string, base: string) => Promise<{ pass: boolean; details: string }>> = {
    task: async (root, base) => {
      const out = await runGates(task, {
        worktree: root, baseRef: base, author: { adapter: "fake", model: "fake", tier: "mid", channel: "sub" },
        result: { ok: true, summary: "done", deviations: [], raw: "" }, commands: { test: cmd }, baseline: baseline(cmd),
        channels: [], adapters: [], cfg: structuredClone(DEFAULT_CONFIG), artifactDir: makeTestTempDir("obs1180-artifacts-"),
      });
      const row = out.results.find(r => r.gate === "test")!;
      expect(row, JSON.stringify(out)).toBeDefined();
      return { pass: row.pass, details: row.details };
    },
    tip: async (root) => {
      const journal = Journal.create(root, `run-obs1180-${randomBytes(4).toString("hex")}`);
      journal.append("run-start", undefined, { commands: { test: cmd } });
      await verifyIntegrationTipCached(root, { test: cmd }, journal);
      const rows = journal.read().filter(r => r.event === "tip-verify");
      expect(rows).toHaveLength(1);
      return { pass: rows[0]!.data.pass as boolean, details: rows[0]!.data.details as string };
    },
  };
  for (const [phase, verify] of Object.entries(phases)) {
    for (const symlinked of [false, true]) {
      const { root, direct, base, log } = rooted(symlinked);
      const outcome = await verify(root, base);
      const label = `${phase} ${symlinked ? "symlinked" : "direct"}: ${outcome.details}`;
      const rows = JSON.parse(readFileSync(log, "utf8")) as Array<{ argv: string[]; listing: boolean; listed?: string[]; started?: string[] }>;
      expect(outcome.pass, label).toBe(true);
      const runs = rows.filter(r => !r.listing), listings = rows.filter(r => r.listing);
      // Recorded before the injected strand: the first real run executed every file; the retry only the serial one.
      expect(runs.map(r => r.started), label).toEqual([["tests/p1.test.ts", "tests/p2.test.ts", "tests/s.test.ts"], ["tests/s.test.ts"]]);
      // A task round's fresh full green then re-lists the complete manifest it must still answer (OBS-635),
      // test-only verification included, and an agreeing listing is confirmed stable by one more (OOB M1);
      // the tip check lists only for its own run and retry.
      const all = ["tests/p1.test.ts", "tests/p2.test.ts", "tests/s.test.ts"];
      expect(listings.map(r => r.listed!.map(f => f.slice(direct.length + 1)).sort()), label)
        .toEqual([all, ["tests/s.test.ts"], ...(phase === "task" ? [all, all] : [])]);
      // The retry: the un-narrowed configured command, the stranded file rooted at the canonical realpath
      // as its only positional filter, and every completed file excluded by its relative manifest identity.
      const retry = runs[1]!.argv;
      expect(retry.slice(0, 3)).toEqual(["run", "--configLoader", "native"]);
      expect(retry.filter(a => !a.startsWith("-") && a !== "run" && a !== "native")).toEqual([join(direct, "tests/s.test.ts")]);
      expect(retry.filter(a => a.startsWith("--exclude="))).toEqual(["--exclude=tests/p1.test.ts", "--exclude=tests/p2.test.ts"]);
      expect(outcome.details, label).toContain("single fork retry");
    }
  }
}, 170_000); // row 478: measured 13,756 ms (spec), 16,059 ms (worker); ten times, rounded up to 10 s

test("test: baseline capture preserves successful versus failed discovery results while reclaiming exactly the owned listing directory in both cases, so one leaked directory or deletion of an unrelated sibling fails", async () => {
  // OBS-1155: TMPDIR is this file's recorded directory (tests/setup.ts), so every listing directory
  // the capture makes is visible here, and an unrelated sibling planted beside them must survive.
  const listings = () => readdirSync(tmpdir()).filter((name) => name.startsWith("tickmarkr-test-manifest-"));
  const sibling = join(tmpdir(), "tickmarkr-test-manifest-unrelated");
  mkdirSync(sibling);
  writeFileSync(join(sibling, "keep.txt"), "keep\n");
  expect(listings()).toEqual(["tickmarkr-test-manifest-unrelated"]);

  // `npm test` puts each fixture's own node_modules/.bin (the stand-in) on PATH for the run, exactly as
  // discovery does for the listing, so neither depends on the outer runner's PATH.
  const listed = fixture(false); fault(listed, "absent", "absent"); // list succeeds (two files); run exits 0
  const success = await captureBaseline(listed.repo, { test: "npm test" });
  expect(success.commands.test).toMatchObject({ infra: true, invalidCause: "infra", fingerprints: [], fileCount: 2, fileCountSource: "manifest" });
  expect(success.commands.test).not.toHaveProperty("exitCode");
  expect(existsSync(receipt(listed, "absent") + ".list.receipt")).toBe(true); // discovery really ran

  const refused = fixture(false); fault(refused, "list", "list"); // list exits 2; run exits 0
  const failure = await captureBaseline(refused.repo, { test: "npm test" });
  expect(failure.commands.test).toMatchObject({ infra: true, invalidCause: "infra", fingerprints: [] });
  expect(failure.commands.test).not.toHaveProperty("exitCode");
  expect(failure.commands.test.fileCount).toBeNull();
  expect(failure.commands.test.fileCountSource).toBeUndefined();
  expect(existsSync(receipt(refused, "list") + ".list.receipt")).toBe(true);

  expect(listings()).toEqual(["tickmarkr-test-manifest-unrelated"]); // no leaked listing directory, sibling untouched
  expect(readFileSync(join(sibling, "keep.txt"), "utf8")).toBe("keep\n");
}, 90_000);

test("test: a nested manifested Vitest fixture cancelled while its child is held records failure and reaps its recorded runner versus normal completion, so a runner outliving its owning fixture fails", async () => {
  // OBS-1167 / D-478 add.1: a nested runner is an owned subprocess (tests/helpers/owned-process.ts). Its one
  // test holds a child on a barrier file under the gate's reporter; cancelling the owner mid-hold must tear
  // the runner, its fork and the held child down before the fixture's failure is recorded, while the
  // released twin completes through the same reporter and leaves nothing behind either.
  const FILE = "tests/held.test.ts";
  const repo = makeRepo({
    ".gitignore": "node_modules/\n",
    "package.json": JSON.stringify({ type: "module" }),
    [FILE]: `import { spawn } from "node:child_process";
import { expect, test } from "vitest";
test("held", async () => {
  const child = spawn("sh", ["-c", 'echo $$ > "$0/held.pid"; until test -e "$0/release"; do sleep 0.05; done', process.env.TKR_HELD_DIR], { stdio: "ignore" });
  expect(await new Promise((resolve) => child.once("exit", resolve))).toBe(0);
}, 60_000);
`,
  });
  symlinkSync(install, join(repo, "node_modules"), "dir");
  const reporter = join(makeTestTempDir("owned-vitest-reporter-"), "reporter.mjs");
  writeFileSync(reporter, TEST_REPORTER_SOURCE);
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", VITEST_MAX_FORKS: "1" };
  for (const key of ["VITEST", "TEST", "VITEST_WORKER_ID", "VITEST_POOL_ID"]) delete env[key];
  const nested = async (cancel: boolean) => {
    const dir = makeTestTempDir("owned-vitest-");
    const nonce = randomBytes(16).toString("hex");
    const reportPath = join(dir, `report-${nonce}.json`);
    const controller = new AbortController();
    const running = runOwned(process.execPath, [join(install, "vitest/vitest.mjs"), "run", `--reporter=${reporter}`], {
      cwd: repo, ms: 60_000, signal: controller.signal,
      env: { ...env, TKR_HELD_DIR: dir, TICKMARKR_TEST_REPORT: reportPath, TICKMARKR_TEST_NONCE: nonce },
    });
    const heldPid = () => { try { return Number(readFileSync(join(dir, "held.pid"), "utf8").trim()) || undefined; } catch { return undefined; } };
    for (const until = Date.now() + 45_000; heldPid() === undefined && Date.now() < until;) await new Promise((r) => setTimeout(r, 50));
    const held = heldPid();
    if (cancel || held === undefined) controller.abort(); else writeFileSync(join(dir, "release"), "");
    const run = await running;
    const failures = [...ownedFailures(run, "nested vitest"), ...(run.exitCode === 0 ? [] : [`nested vitest: exit ${run.exitCode ?? run.signal}`])];
    return { run, held, failures, nonce, report: readTestReport(reportPath) };
  };

  const cancelled = await nested(true);
  const label = `${cancelled.run.out}\n${cancelled.run.err}`;
  expect(cancelled.held, label).toBeGreaterThan(0);
  expect(cancelled.run.why).toBe("cancelled");
  expect(cancelled.failures).toEqual(["nested vitest: cancelled", "nested vitest: exit SIGKILL"]);
  expect(cancelled.report?.nonce).toBe(cancelled.nonce);
  expect(cancelled.report?.started[FILE], "the runner had started the held module when it was cancelled").toBeGreaterThan(0);
  expect(cancelled.report?.completed[FILE]).toBeUndefined();
  expect(cancelled.report?.certificate).toBeUndefined();
  // the recorded runner, its fork and the held child were all in the owned tree, and none outlived it
  const recorded = cancelled.run.tree.map((p) => p.pid);
  expect(recorded).toContain(cancelled.run.pid);
  expect(recorded).toContain(cancelled.held);
  expect(recorded.length).toBeGreaterThanOrEqual(3);
  expect(cancelled.run.unresolved).toBeUndefined();
  expect(cancelled.run.survivors).toEqual([]);
  expect(recorded.filter(alive)).toEqual([]);
  expect(alive(-cancelled.run.pid!)).toBe(false);

  const completed = await nested(false);
  expect(completed.failures, `${completed.run.out}\n${completed.run.err}`).toEqual([]);
  expect(completed.run.why).toBe("settled");
  expect(completed.report?.nonce).toBe(completed.nonce);
  expect(completed.nonce).not.toBe(cancelled.nonce);
  expect(completed.report?.completed[FILE]?.status).toBe("passed");
  expect(completed.report?.certificate).toBeDefined();
  expect(completed.run.survivors).toEqual([]);
  expect(alive(completed.held!)).toBe(false);
  expect(alive(-completed.run.pid!)).toBe(false);
}, 150_000);

/** OBS-953: a stand-in runner that starts tests/a.test.ts, marks it started, and either completes the
 * suite after 1.5 s ("finish") or never completes it ("stall"). The gate's clocks jump once the mark exists. */
function clockFault(f: Fixture, mode: "finish" | "stall") {
  const started = join(f.repo, `${mode}-${randomBytes(4).toString("hex")}.started.receipt`);
  mkdirSync(join(f.repo, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(f.repo, "node_modules/.bin/vitest"), `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2), files = ['tests/a.test.ts', 'tests/b.test.ts'];
if (args[0] === 'list') { console.log(JSON.stringify(files.map(file => ({ file: path.resolve(file), name: file })))); process.exit(0); }
const now = Date.now(), out = process.env.TICKMARKR_TEST_REPORT;
const report = { nonce: process.env.TICKMARKR_TEST_NONCE, requested: files, started: { [files[0]]: now }, completed: {} };
fs.writeFileSync(out, JSON.stringify(report));
fs.writeFileSync(${JSON.stringify(started)}, '');
if (${JSON.stringify(mode)} === 'stall') setInterval(() => {}, 1000);
else setTimeout(() => {
  const at = Date.now();
  report.started = Object.fromEntries(files.map(f => [f, now]));
  report.completed = Object.fromEntries(files.map(f => [f, { at, status: 'passed' }]));
  report.certificate = { at, exitCode: 0 };
  fs.writeFileSync(out, JSON.stringify(report));
  process.exit(0);
}, 1500);
`, { mode: 0o755 });
  return started;
}

test("test: production task/tip gates classify a 156-second wall-only jump as interruption versus thirty-one active seconds as hang against a thirty-second budget, recording equal-clock overdue gaps as unknown without subtracting them", async () => {
  const { Journal } = await import("../../src/run/journal.js");
  const { verifyIntegrationTipCached } = await import("../../src/run/daemon.js");
  // tests/a.test.ts measured 10 s at baseline: its budget is 3 × 10 s = 30 s under a 120 s battery ceiling.
  const timing: Partial<BaselineCommand> = { fileDurations: [{ file: "tests/a.test.ts", durationMs: 10_000 }], ceilingMs: 120_000 };
  expect(fileHangBudgetMs("tests/a.test.ts", timing.fileDurations, timing.ceilingMs)).toBe(30_000);
  const cmd = "vitest run --globals";
  // The wall-only control never consults the host's kernel sleep record (tests/gates/untimed-sleep-budget.test.ts owns that table).
  setSleepEvidenceForTests({ platform: () => "linux" });
  try {
    for (const surface of ["task", "tip"] as const) {
      const outcome = async (f: Fixture) => {
        if (surface === "task") {
          const row = await round(f, cmd, timing);
          return { pass: row.pass, details: row.details, meta: row.meta ?? {}, journal: [] as Array<{ event: string; data: Record<string, unknown> }> };
        }
        const journal = Journal.create(f.repo, `run-clock-${randomBytes(4).toString("hex")}`);
        journal.append("run-start", undefined, { commands: { test: cmd } });
        const failed = await verifyIntegrationTipCached(f.repo, { test: cmd }, journal, { baseline: baseline(cmd, timing) });
        const rows = journal.read();
        const tip = rows.find(r => r.event === (failed ? "tip-verify-failed" : "tip-verify"))!;
        return { pass: !failed, details: String(tip.data.details), meta: {}, journal: rows };
      };

      // Wall advances 156 s while the monotonic clock does not: a detected suspend, subtracted.
      const suspended = fixture(false);
      jumpAfter(clockFault(suspended, "finish"), 156_000, 0);
      const interrupted = await outcome(suspended);
      expect(interrupted.pass, interrupted.details).toBe(true);
      expect(interrupted.details).toMatch(/host interruptions: host-suspend 15\d{4}ms wall \/ \d+ms monotonic, 15\d{4}ms subtracted/);
      if (surface === "task") {
        const [gap] = interrupted.meta.interruptions as Array<Record<string, number | string>>;
        expect(gap).toMatchObject({ kind: "host-suspend" });
        expect(gap!.subtractedMs as number).toBeGreaterThanOrEqual(156_000 - 1_000);
        expect(gap!.wallMs as number).toBeGreaterThanOrEqual(156_000);
      } else {
        const rows = interrupted.journal.filter(r => r.event === "host-suspend");
        expect(rows).toHaveLength(1);
        expect(rows[0]!.data.subtractedMs as number).toBeGreaterThanOrEqual(156_000 - 1_000);
      }

      // Both clocks advance 31 s together in one overdue poll: recorded unknown, subtracted nothing,
      // so 31 active seconds against the 30 s budget is a hang.
      const active = fixture(false);
      jumpAfter(clockFault(active, "stall"), 31_000, 31_000);
      const hung = await outcome(active);
      expect(hung.pass).toBe(false);
      expect(hung.details).toMatch(/infra hang: "tests\/a\.test\.ts" started and did not complete within its 30000ms budget \(3\d{4}ms active of 3\d{4}ms wall\)/);
      expect(hung.details).toMatch(/host interruptions: unknown 3\d{4}ms wall \/ 3\d{4}ms monotonic, 0ms subtracted/);
      expect(hung.details).not.toContain("host-suspend");
      if (surface === "task") {
        expect(hung.meta).toMatchObject({ classification: "infra", kind: "hang", file: "tests/a.test.ts", hangBudgetMs: 30_000 });
        expect(hung.meta.activeMs as number).toBeGreaterThanOrEqual(31_000);
        expect(hung.meta.activeMs).toBe(hung.meta.wallMs);
        expect(hung.meta.interruptions).toEqual([expect.objectContaining({ kind: "unknown", subtractedMs: 0 })]);
      } else {
        expect(hung.journal.filter(r => r.event === "host-poll-overdue").map(r => r.data.subtractedMs)).toEqual([0]);
        expect(hung.journal.some(r => r.event === "host-suspend")).toBe(false);
      }
      resetHangClocksForTests();
    }
  } finally { resetHangClocksForTests(); resetSleepEvidenceForTests(); }
}, 120_000); // row 478: measured 10,850 ms (spec), 11,837 ms (worker); ten times, rounded up to 10 s

test("production manifest discovery completes a barrier-delayed listing within the 60000 ms fixture allowance while an injected never-completing listing released by execution-signal cancellation rejects with partial diagnostics and evidence receipts after cleanup inside an enclosing test timeout of at least 180000 ms", async () => {
  const { performance } = await import("node:perf_hooks");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["VITEST", "TEST", "VITEST_WORKER_ID", "VITEST_POOL_ID"]) delete env[key];
  const cmd = "vitest run --globals";
  const discover = (f: Fixture) => discoverTestManifest(cmd, f.repo, {
    dir: f.artifacts, nonce: randomBytes(8).toString("hex"), env, overallCeilingMs: LISTING_ALLOWANCE_MS, evidence: { artifactDir: f.artifacts },
  });

  // Held SLOW_LISTING_MS on a barrier, then released: discovery waits and completes inside the allowance.
  const delayed = fixture(false);
  const barrier = join(delayed.artifacts, "release");
  const delayedListing = slowListing(delayed, { barrier });
  const startedAt = Date.now();
  const listing = discover(delayed);
  await appeared(delayedListing);
  await new Promise((r) => setTimeout(r, SLOW_LISTING_MS));
  writeFileSync(barrier, "");
  const manifest = await listing;
  const waitedMs = Date.now() - startedAt;
  expect(manifest.files).toEqual(["tests/a.test.ts", "tests/b.test.ts"]);
  expect(manifest.listingExit).toBe(0);
  expect(waitedMs).toBeGreaterThanOrEqual(SLOW_LISTING_MS);
  expect(waitedMs).toBeLessThan(LISTING_ALLOWANCE_MS);
  expect(manifest.evidenceReceipt.termination).toMatchObject({ kind: "exit", exitCode: 0, timedOut: false });

  // Never completing: only the execution budget's signal releases it. The budget's clock is advanced
  // once the listing has flushed its diagnostic, so the cancellation never races the spawn.
  const never = fixture(false);
  const neverListing = slowListing(never, "never");
  const events: ExecutionBudgetEvent[] = [];
  const limitMs = 10 * LISTING_ALLOWANCE_MS;
  const now = performance.now.bind(performance);
  let skewMs = 0;
  let failure: unknown;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + skewMs);
  try {
    await expect(withExecutionBudget({
      limitMs, taskId: "T1", readEvents: () => events,
      append: (event, taskId, data) => { events.push({ event, taskId, data }); },
    }, async () => {
      const rejected = discover(never).then(() => undefined, (error: unknown) => error);
      await appeared(neverListing);
      expect(executionSignal()?.aborted).toBe(false);
      skewMs = limitMs;
      expect(executionSignal()?.aborted).toBe(true);
      failure = await rejected;
    })).rejects.toBeInstanceOf(ExecutionBudgetExceeded);
  } finally { clock.mockRestore(); }

  expect(failure).toBeInstanceOf(Error);
  const error = failure as Error & { evidenceReceipt: Awaited<ReturnType<typeof discover>>["evidenceReceipt"]; evidenceReceipts: unknown[] };
  expect(error.message).toMatch(/vitest cannot list files \(exit signal\)/);
  expect(error.message).toContain("partial listing diagnostic");
  expect(error.evidenceReceipt.termination).toMatchObject({ kind: "signal", exitCode: null, signal: "SIGKILL", timedOut: false });
  expect(error.evidenceReceipt.availability).toBe("available");
  expect(error.evidenceReceipts.at(-1)).toEqual(error.evidenceReceipt);
  expect(readFileSync(join(never.artifacts, error.evidenceReceipt.stderr.path), "utf8")).toContain("partial listing diagnostic");
  // cleanup preceded the rejection: the cancelled runner is gone, long before the 60000 ms allowance
  expect(alive(Number(readFileSync(neverListing, "utf8")))).toBe(false);
}, 180_000);

test("production manifest evaluation still distinguishes injected 120 ms and 180 ms hangs from released work when listing setup receives the separate 60000 ms allowance", async () => {
  setHangBudgetFloorForTests(0); onTestFinished(resetHangBudgetFloorForTests); // the derived budget's own kill mechanics
  const cmd = "vitest run --globals";
  const budgets: Array<[Partial<BaselineCommand>, number]> = [
    [{ fileDurations: [{ file: "tests/a.test.ts", durationMs: 40 }, { file: "tests/b.test.ts", durationMs: 100 }] }, 120],
    [{ fileDurations: [{ file: "tests/a.test.ts", durationMs: 10 }, { file: "b", durationMs: 180 }] }, 180],
  ];
  for (const [timing, budget] of budgets) {
    const over = { ...timing, ceilingMs: LISTING_ALLOWANCE_MS };
    expect(fileHangBudgetMs("tests/a.test.ts", over.fileDurations, over.ceilingMs)).toBe(budget);

    // The listing alone takes over five times the whole hang budget, and is not a hang.
    const hung = fixture(false);
    const hungListing = slowListing(hung, { delayMs: SLOW_LISTING_MS }, "hang");
    const startedAt = Date.now();
    const row = await round(hung, cmd, over);
    expect(existsSync(hungListing)).toBe(true);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(SLOW_LISTING_MS);
    expect(row.pass, row.details).toBe(false);
    expect(row.meta, row.details).toMatchObject({ classification: "infra", kind: "hang", file: "tests/a.test.ts", hangBudgetMs: budget });
    expect(row.details).toContain(`within its ${budget}ms budget`);
    expect(() => process.kill(-(row.meta!.pid as number), 0)).toThrow(/ESRCH/);

    // The same slow listing followed by work that completes is green under the same timings.
    const released = fixture(false);
    slowListing(released, { delayMs: SLOW_LISTING_MS }, "released");
    const green = await round(released, cmd, over);
    expect(green.pass, green.details).toBe(true);
    expect(green.meta?.kind).not.toBe("hang");
    expect(green.meta?.manifest).toEqual(["tests/a.test.ts", "tests/b.test.ts"]);
  }
}, 180_000);


const changedFileBudget = {
  ceilingMs: 30_000,
  fileDurations: [
    { file: "tests/a.test.ts", durationMs: 100 },
    { file: "tests/single.test.ts", durationMs: 200 },
  ],
};

test("a directly changed or renamed test file gets the existing ceiling in the full run and continuation while an unchanged test keeps its baseline budget", async () => {
  const first = { file: "tests/a.test.ts", activeMs: 12_000, finish: true };
  const continuation = { file: "tests/single.test.ts", activeMs: 12_000, finish: true };
  const f = strandedFixture("", "pass", false, "", false, false, { first, continuation });
  writeFileSync(join(f.repo, first.file), "export const changed = true;\n");
  git(f.repo, "mv", "tests/b.test.ts", continuation.file);
  commit(f.repo);

  const green = await round(f, "vitest run", changedFileBudget);
  expect(green.pass, green.details).toBe(true);
  expect(f.runs().map(run => run.files)).toEqual([f.files, f.files.slice(2)]);

  const unchanged = strandedFixture("", "pass", false, "", false, false, { first });
  const hung = await round(unchanged, "vitest run", changedFileBudget);
  expect(hung.pass, hung.details).toBe(false);
  expect(hung.meta).toMatchObject({ kind: "hang", file: first.file, hangBudgetMs: MIN_FILE_HANG_BUDGET_MS });
  expect(unchanged.runs()).toHaveLength(1);
}, 60_000);

test("a changed test over the old budget can finish while a test that reaches the overall ceiling still fails closed", async () => {
  const file = "tests/a.test.ts";
  const command = "vitest run";
  const cases = [
    { activeMs: 12_000, attributed: true, pass: true },
    { activeMs: changedFileBudget.ceilingMs, attributed: true, pass: false },
    { activeMs: 12_000, attributed: false, pass: false },
  ];
  for (const { activeMs, attributed, pass } of cases) {
    const f = strandedFixture("", "pass", false, "", false, false, { first: { file, activeMs, finish: pass } });
    writeFileSync(join(f.repo, file), "export const changed = true;\n");
    commit(f.repo);
    writeFileSync(join(f.artifacts, "journal.jsonl"), JSON.stringify({
      event: "run-start", data: { commands: { test: command }, baseRef: attributed ? f.base : "0".repeat(f.base.length) },
    }) + "\n");
    const [row] = await verifyIntegrationTip(f.repo, { test: command }, f.artifacts, baseline(command, changedFileBudget));
    if (pass) {
      expect(row!.pass, row!.details).toBe(true);
      expect(f.runs()).toHaveLength(2);
    } else {
      expect(row!.pass, row!.details).toBe(false);
      expect(row!.cause).toBe("infra");
      const budget = attributed ? changedFileBudget.ceilingMs : MIN_FILE_HANG_BUDGET_MS;
      expect(row!.details).toContain(`infra hang: "${file}" started and did not complete within its ${budget}ms budget`);
      expect(f.runs()).toHaveLength(1);
    }
  }
}, 60_000);

test("test: production verification continues exactly the rediscovered stranded set once retaining first-pass failures and both receipts while mismatched partial or second continuation evidence cannot produce green", async () => {
  const failedFirst = "report.completed[all[0]] = { at: now, status: 'failed', failures: ['parallel assertion'], tests: { passed: 0, failed: 1, skipped: 0 } };";
  for (const first of ["", failedFirst]) {
    const f = strandedFixture(first);
    const row = await evaluateManifestedTest("vitest run", f.repo, { artifactDir: f.artifacts });
    expect(row.pass, row.details).toBe(first === "");
    expect(f.runs().map(run => run.files)).toEqual([f.files, f.files.slice(2)]);
    expect(row.evidenceReceipts?.filter(receipt => f.runs().some(run => receipt.invocationId === run.nonce))).toHaveLength(2);
    if (first) { expect(row.kind).toBe("work"); expect(row.details).toContain("parallel assertion"); expect(row.meta.failingTests).toContain("parallel assertion"); }
    for (const run of f.runs()) { expect(readTestReport(run.reportPath)?.nonce).toBe(run.nonce); expect(row.details).toContain(run.nonce); }
  }
  const faults = [
    { mode: "pass", mutation: "", mismatch: true },
    { mode: "pass", mutation: "delete report.completed[files[0]];", mismatch: false },
    { mode: "pass", mutation: "report.requested.pop();", mismatch: false },
    { mode: "pass", mutation: "report.nonce = 'stale';", mismatch: false },
    { mode: "pass", mutation: "report.duplicateCompletions = [files[0]];", mismatch: false },
    { mode: "pass", mutation: "delete report.certificate;", mismatch: false },
    { mode: "stranded", mutation: "", mismatch: false },
    { mode: "failed", mutation: "", mismatch: false },
  ];
  for (const fault of faults) {
    const f = strandedFixture("", fault.mode, false, fault.mutation, fault.mismatch);
    const row = await evaluateManifestedTest("vitest run", f.repo, { artifactDir: f.artifacts });
    expect(row.pass, JSON.stringify(fault)).toBe(false); expect(f.runs().length).toBeLessThanOrEqual(2);
    expect(row.meta.retryable).toBe(false);
  }
  const disabled = strandedFixture();
  expect((await evaluateManifestedTest("vitest run", disabled.repo, { artifactDir: disabled.artifacts, allowStrandedRecovery: false })).pass).toBe(false);
  expect(disabled.runs()).toHaveLength(1);
}, 240_000); // row 478: measured 22,748 ms (spec), 23,905 ms (worker); ten times, rounded up to 10 s

test("test: manifest discovery first pass and continuation have distinct identities under one held lease", async () => {
  const f = strandedFixture();
  const command = "vitest run";
  const leasePath = await repositoryLeasePath(f.repo);
  const admitted: AdmittedGateInvocation[] = [];
  const closed: string[] = [];
  const outcome = await evaluateManifestedTest(command, f.repo, {
    artifactDir: f.artifacts,
    overallCeilingMs: 60_000,
    evidence: {
      invocationHook: {
        closeKey: "close", jobKey: "job",
        authorize: invocation => {
          expect(closed).toEqual(admitted.map(prior => prior.invocationId));
          const token = readHolder(leasePath)?.token;
          expect(token).toBeTruthy();
          expect(invocation.env[REPOSITORY_LEASE_TOKEN_ENV]).toBe(token);
          admitted.push(invocation);
          return token;
        },
        checkOpening: (invocation, token) => {
          expect(readHolder(leasePath)?.token).toBe(token);
          expect(invocation).toBe(admitted.at(-1));
        },
        checkClosing: (invocation, token) => {
          expect(readHolder(leasePath)?.token).toBe(token);
          closed.push(invocation.invocationId);
        },
      },
    },
  });
  expect(outcome.pass, outcome.details).toBe(true);
  expect(admitted.map(invocation => invocation.role)).toEqual(["discovery", "first-pass", "continuation-discovery", "continuation"]);
  expect(new Set(admitted.map(invocation => invocation.invocationId)).size).toBe(4);
  expect(new Set(admitted.map(invocation => invocation.nonce)).size).toBe(4);
  expect(new Set(admitted.map(invocation => invocation.env[REPOSITORY_LEASE_TOKEN_ENV])).size).toBe(1);
  expect(new Set(admitted.map(invocation => invocation.verificationJobId)).size).toBe(1);
  expect(closed).toEqual(outcome.evidenceReceipts?.map(receipt => receipt.invocationId));
  expect(admitted.slice(2).map(invocation => invocation.parentNonce)).toEqual([admitted[1]!.nonce, admitted[1]!.nonce]);
  expect(f.runs().map(run => run.nonce)).toEqual([admitted[1]!.nonce, admitted[3]!.nonce]);
  expect(readHolder(leasePath)).toBeUndefined();
  for (const invocation of admitted) {
    expect(invocation).toMatchObject({ gate: "test", closeKey: "close", jobKey: "job", configuredCommand: command,
      verificationJobId: invocation.env[VERIFICATION_JOB_TOKEN_ENV] });
    expect(invocation.verificationJobId).toBeTruthy();
    expect(invocation.env.TICKMARKR_TEST_NONCE).toBe(invocation.nonce);
    expect(invocation.actualCommand).not.toBe(command);
  }
}, 120_000);
