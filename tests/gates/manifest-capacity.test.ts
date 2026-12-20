import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { verify } from "../../src/cli/commands/verify.js";
import { DEFAULT_CONFIG, loadConfig } from "../../src/config/config.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { resetCalmWindowForTests, setCalmWindowForTests } from "../../src/gates/baseline.js";
import { runGates, type GateContext } from "../../src/gates/run-gates.js";
import * as manifest from "../../src/gates/test-manifest.js";
import type { GateResult } from "../../src/gates/types.js";
import { graphDefinitionHash, loadGraph } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { runDaemon } from "../../src/run/daemon.js";
import * as git from "../../src/run/git.js";
import { Journal } from "../../src/run/journal.js";
import { nodeVersions, readNodeRuntimes } from "../../src/run/node-runtime.js";
import { ensureIntegration, integrationBranch } from "../../src/run/merge.js";
import { COMMIT, makeRepo, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const install = join(import.meta.dirname, "../../node_modules");
// Git must ignore both a dependency directory and the symlink the daemon provisions in its place.
const ignoreDependencies = "node_modules\n";
const capacity = (forkCap: number) => ({ forkCap, cores: availableParallelism() });
const author = { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" } as const;
const taskOptions = { files: ["work.txt"], gates: ["build", "test", "lint", "evidence", "scope"] as const };
const task = validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
  tasks: [T("T1", taskOptions)] }).tasks[0]!;
const command = "vitest run --globals";
const realCommand = `${command} --configLoader runner`;
const commit = (repo: string) => git.shGitOk(`${COMMIT} fixture`, repo);

beforeEach(() => {
  vi.stubEnv(git.FORK_CAP_ENV, "3");
  vi.stubEnv("npm_config_ignore_scripts", "true");
});

afterEach(() => {
  resetCalmWindowForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function candidate(repo: string) {
  const baseRef = await git.gitHead(repo);
  writeFileSync(join(repo, "work.txt"), "candidate\n");
  await commit(repo);
  return { repo, baseRef, artifactDir: makeTestTempDir("manifest-capacity-") };
}

async function gate(f: Awaited<ReturnType<typeof candidate>>, testCommand = command, options: Partial<GateContext> = {}) {
  const { results } = await runGates(task, {
    worktree: f.repo, baseRef: f.baseRef, author, artifactDir: f.artifactDir,
    result: { ok: true, summary: "done", deviations: [], raw: "" }, commands: { test: testCommand },
    baseline: { commands: { test: { exitCode: 0, fingerprints: [] } } },
    channels: [], adapters: [], cfg: structuredClone(DEFAULT_CONFIG), selectTests: false, ...options,
  });
  const row = results.find(r => r.gate === "test");
  expect(row, JSON.stringify(results)).toBeDefined();
  return row!;
}

function expectOnePhase(row: GateResult, forkCap: number) {
  expect(row.meta?.nonce).toEqual(expect.any(String));
  expect(row.capacityStamp).toEqual({ eligible: true, phases: [
    { phase: "first-pass", nonce: row.meta?.nonce, capacity: capacity(forkCap) },
  ] });
  expect(row.capacity).toEqual(capacity(forkCap));
  expect(row.evidenceReceipt?.nonce).toBe(row.meta?.nonce);
}

function realSuite(repo: string, log: string, { dirt = false, dependencyLayout = "symlink" }: {
  dirt?: boolean;
  dependencyLayout?: "symlink" | "directory";
} = {}) {
  writeFileSync(join(repo, ".gitignore"), `${ignoreDependencies}.tickmarkr/\n`);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: realCommand } }));
  writeFileSync(join(repo, "vitest.config.mjs"), `export default {
  cacheDir: '.tickmarkr/vite-cache', test: { pool: 'forks', minWorkers: 1, maxWorkers: Number(process.env.VITEST_MAX_FORKS) },
};\n`);
  mkdirSync(join(repo, "tests"));
  writeFileSync(join(repo, "tests/a.test.ts"), `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
test("fixture runs", () => {
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ nonce: process.env.TICKMARKR_TEST_NONCE, cap: process.env.VITEST_MAX_FORKS }) + "\\n");
  if (${dirt} && existsSync("work.txt")) writeFileSync("work.txt", "dirt from the test\\n");
});
`);
  const dependencies = join(repo, "node_modules");
  if (dependencyLayout === "directory") {
    mkdirSync(join(dependencies, ".bin"), { recursive: true });
    symlinkSync(join(install, "vitest/vitest.mjs"), join(dependencies, ".bin/vitest"));
  } else {
    symlinkSync(install, dependencies, "dir");
  }
}

function daemonFixture(testCommand: string) {
  return setupRepo([T("T1", taskOptions)], {
    tasks: { T1: [{ shell: `echo candidate > work.txt && ${COMMIT} candidate`, result: { ok: true, summary: "done" } }] },
  }, `concurrency: 1\ngates:\n  test: ${JSON.stringify(testCommand)}\n`);
}

const testRows = (repo: string, runId: string) => Journal.open(repo, runId).read()
  .filter(e => e.event === "gate-result" && e.data.gate === "test").map(e => e.data);

type Launch = { nonce: string; cap: string };
const launches = (path: string): Launch[] => existsSync(path)
  ? readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];

test("test: a manifested full-suite fixture at fork cap three records phase and combined capacity three on its result, its daemon gate-result row and verify-results.json", async () => {
  const log = join(makeTestTempDir("manifest-cap-real-"), "launches");
  for (const dependencyLayout of ["symlink", "directory"] as const) {
    const daemon = daemonFixture("npm test");
    realSuite(daemon.repo, log, { dependencyLayout });
    await commit(daemon.repo);
    const runId = `run-manifest-cap-three-${dependencyLayout}`;
    const run = await runDaemon(daemon.repo, { adapters: [daemon.fake], runId });
    const ledger = testRows(daemon.repo, runId);
    expect(ledger, JSON.stringify(run)).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ pass: true, capacity: capacity(3), capacityStamp: {
      eligible: true, phases: [{ phase: "first-pass", nonce: ledger[0]?.nonce, capacity: capacity(3) }],
    } });
    expect(launches(log)).toContainEqual({ nonce: ledger[0]?.nonce, cap: "3" });
  }

  const repo = makeRepo();
  realSuite(repo, log);
  await commit(repo);
  execFileSync("git", ["checkout", "-b", "candidate"], { cwd: repo });
  const f = await candidate(repo);
  const measured = await gate(f, realCommand);
  expect(measured.pass, measured.details).toBe(true);
  expectOnePhase(measured, 3);
  expect(launches(log)).toContainEqual({ nonce: measured.meta?.nonce, cap: "3" });

  vi.spyOn(console, "error").mockImplementation(() => {});
  const verified = await verify(["--no-review", "--json"], repo);
  expect(verified.code, verified.out).toBe(0);
  const { artifactPath } = JSON.parse(verified.out);
  expect(artifactPath).toMatch(/\/verify-results\.json$/);
  const stored = JSON.parse(readFileSync(artifactPath, "utf8")).gateRows.find((r: GateResult) => r.gate === "test");
  expectOnePhase(stored, 3);
  expect(launches(log)).toContainEqual({ nonce: stored.meta?.nonce, cap: "3" });
}, 120_000);

/** Inject the RPC pool boundary or an infrastructure failure with the real shell and gate pipeline. */
async function runner(mode: "stranded" | "outer-retry" | "green") {
  const repo = makeRepo({ ".gitignore": ignoreDependencies, "tests/parallel.test.ts": "", "tests/single.test.ts": "" });
  const f = await candidate(repo);
  const log = join(f.artifactDir, "launches");
  mkdirSync(join(repo, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(repo, "node_modules/.bin/vitest"), `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const mode = ${JSON.stringify(mode)}, log = ${JSON.stringify(log)};
const parallel = 'tests/parallel.test.ts', single = 'tests/single.test.ts';
const files = process.argv.includes(path.resolve(single)) ? [single] : [parallel, single];
if (process.argv[2] === 'list') {
  console.log(JSON.stringify(files.map(file => ({ file: path.resolve(file) }))));
  process.exit(0);
}
const first = !fs.existsSync(log), nonce = process.env.TICKMARKR_TEST_NONCE;
fs.appendFileSync(log, JSON.stringify({ nonce, cap: process.env.VITEST_MAX_FORKS }) + '\\n');
if (first && mode === 'outer-retry') { console.error('case-specific failure before report'); process.exit(1); }
const stranded = first && mode === 'stranded', present = stranded ? [parallel] : files, now = Date.now();
const report = {
  nonce, requested: files,
  scheduling: Object.fromEntries(files.map(file => [file, { pool: 'forks', singleFork: file === single }])),
  started: Object.fromEntries(present.map(file => [file, now])),
  completed: Object.fromEntries(present.map(file => [file, { status: 'passed', at: now }])),
  certificate: { at: now, exitCode: stranded ? 1 : 0, errors: stranded ? 1 : 0,
    diagnostics: stranded ? ['Error: [vitest-worker]: Timeout calling "onTaskUpdate"'] : [] },
};
fs.writeFileSync(process.env.TICKMARKR_TEST_REPORT, JSON.stringify(report));
process.exit(report.certificate.exitCode);
`, { mode: 0o755 });
  return { ...f, log };
}

/** Vary the budget at shell entry, after the gate chose its cache key and the job built its env. */
function payloadCaps(...caps: number[]) {
  const shell = git.shell;
  vi.spyOn(git, "shell").mockImplementation((...args) => {
    const options = args[4];
    const cap = options?.env?.TICKMARKR_TEST_NONCE && !options.unleased ? caps.shift() : undefined;
    return cap === undefined ? shell(...args) : git.runWithVerificationBudget(capacity(cap), () => shell(...args));
  });
}

test("test: a continuation at a different cap records both phase stamps and no combined capacity, and an outer retry records its own invocation", async () => {
  payloadCaps(3, 5, 4, 3);
  const stranded = await runner("stranded");
  const mixed = await gate(stranded);
  const [first, continuation] = launches(stranded.log);
  expect(mixed.pass, mixed.details).toBe(true);
  expect([first?.cap, continuation?.cap]).toEqual(["3", "5"]);
  expect(mixed).not.toHaveProperty("capacity");
  expect(mixed.capacityStamp).toEqual({ eligible: false, phases: [
    { phase: "first-pass", nonce: first?.nonce, capacity: capacity(3) },
    { phase: "continuation", nonce: continuation?.nonce, capacity: capacity(5) },
  ] });

  setCalmWindowForTests({ loadProvider: () => 0, calmLoad: () => 1 });
  const retry = await runner("outer-retry");
  const retried = await gate(retry, command, { authorizeInfraRetry: () => true });
  const [refused, published] = launches(retry.log);
  expect([refused?.cap, published?.cap]).toEqual(["4", "3"]);
  expect(retried.pass, retried.details).toBe(true);
  expectOnePhase(retried, 3);
  expect(retried.meta?.nonce).toBe(published?.nonce);
  expect(retried.evidenceReceipts?.map(r => r.nonce)).toEqual(expect.arrayContaining([refused?.nonce, published?.nonce]));
}, 90_000);

test("test: a malformed, stale or absent phase stamp on a manifested result makes it ineligible rather than defaulting", async () => {
  const evaluate = manifest.evaluateManifestedTest;
  const mocked = vi.spyOn(manifest, "evaluateManifestedTest");
  const faults = [
    (stamp: git.PhaseCapacityStamp) => [{ ...stamp, capacity: { ...capacity(3), forkCap: NaN } }],
    (stamp: git.PhaseCapacityStamp) => [{ ...stamp, nonce: "different-invocation" }],
    () => [],
  ];
  for (const fault of faults) {
    mocked.mockImplementationOnce(async (...args) => {
      const outcome = await evaluate(...args);
      return { ...outcome, phaseCapacities: fault(outcome.phaseCapacities[0]!) };
    });
    const row = await gate(await runner("green"));
    expect(row.pass, row.details).toBe(true);
    expect(row.capacityStamp?.eligible).toBe(false);
    expect(row).not.toHaveProperty("capacity");
    expect(git.sameGateCapacity(row, capacity(3))).toBe(false);
  }
}, 90_000);

async function resumeWith(row: GateResult, runId: string) {
  const commands = { test: "true" };
  const { repo, fake } = daemonFixture(commands.test);
  const baseRef = await git.gitHead(repo);
  const branch = integrationBranch(loadConfig(repo), runId);
  await ensureIntegration(repo, branch, baseRef);
  const wt = await new SubprocessDriver().worktree(repo, `${branch}--T1`, baseRef);
  writeFileSync(join(wt, "work.txt"), "candidate\n");
  await commit(wt);
  const head = await git.gitHead(wt);
  const journal = Journal.create(repo, runId);
  journal.append("run-start", undefined, { pid: 111_111, baseRef, commands, branch, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
  journal.append("task-dispatch", "T1", { assignment: author, attempt: 0, retryMode: "fresh" });
  journal.append("worker-result", "T1", { ok: true, summary: "done", deviations: [], finished: true, exitCode: 0 });
  journal.phaseStart("T1", "gates");
  const versions = nodeVersions(readNodeRuntimes(wt));
  for (const name of taskOptions.gates) {
    journal.append("gate-result", "T1", { gate: name, pass: true, details: "green", attempt: 0, commit: head,
      nodeVersions: versions, verification: git.verificationProtocol(process.env, wt), ...(name === "test" ? {
        fullSuite: true, nonce: row.meta?.nonce, recovery: row.meta?.recovery, capacityStamp: row.capacityStamp, capacity: row.capacity,
      } : {}) });
  }
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: { test: { exitCode: 0, fingerprints: [] } } }));
  const summary = await runDaemon(repo, { adapters: [fake], runId, resume: true });
  expect(summary.done).toEqual(["T1"]);
  return journal.read();
}

test("test: a mixed-phase manifested row is never comparable on replay or a cache hit while an equal-phase row replays as comparable", async () => {
  payloadCaps(3, 5);
  for (const equal of [false, true]) {
    const f = await runner("stranded");
    const measured = await gate(f);
    expect(measured.pass, measured.details).toBe(true);
    expect(measured.capacityStamp).toMatchObject({ eligible: equal, phases: [{ phase: "first-pass" }, { phase: "continuation" }] });
    const cached = await gate(f);
    expect(cached.pass, cached.details).toBe(true);
    expect(cached.meta?.reused === true).toBe(equal);
    expect(launches(f.log)).toHaveLength(equal ? 2 : 3);
    if (equal) expect(cached.capacityStamp).toEqual(measured.capacityStamp);

    const events = await resumeWith(measured, `run-manifest-cap-replay-${equal}`);
    expect(events.some(e => e.event === "gate-reused" && e.data.gate === "test")).toBe(equal);
    expect(events.some(e => e.event === "gate-replay-capacity-changed")).toBe(!equal);
  }
}, 120_000);

test("test: a dirt-refused manifested row keeps its measured stamps and an ordinary non-manifested row keeps the capacity it carries today", async () => {
  const log = join(makeTestTempDir("manifest-cap-dirt-"), "launches");
  const { repo, fake } = daemonFixture("npm test");
  realSuite(repo, log, { dirt: true });
  await commit(repo);
  payloadCaps(5);
  const runId = "run-manifest-cap-dirt";
  await runDaemon(repo, { adapters: [fake], runId });
  const refused = testRows(repo, runId).find(row => row.dirtyWorktree === true);
  expect(refused).toMatchObject({ pass: false, capacity: capacity(5), capacityStamp: {
    eligible: true, phases: [{ phase: "first-pass", nonce: refused?.nonce, capacity: capacity(5) }],
  } });
  expect(launches(log)).toContainEqual({ nonce: refused?.nonce, cap: "5" });

  const plain = await gate(await candidate(makeRepo()), "true");
  expect(plain.pass, plain.details).toBe(true);
  expect(plain.capacity).toEqual(capacity(3));
  expect(plain).not.toHaveProperty("capacityStamp");
}, 120_000);
