import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { shq } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { captureBaseline, type BaselineCommand } from "../../src/gates/baseline.js";
import { runGates, type GateContext, type GateEvent } from "../../src/gates/run-gates.js";
import { evaluateManifestedTest, type RecordedTestFailure } from "../../src/gates/test-manifest.js";
import { validateGraph } from "../../src/graph/schema.js";
import * as git from "../../src/run/git.js";
import { verifyIntegrationTip } from "../../src/run/merge.js";
import { createStackProofReader } from "../../src/run/stack-proof.js";
import { verifyCandidate } from "../../src/run/stack-verify.js";
import { makeRepo, makeTestTempDir, T } from "../helpers/tmprepo.js";

const a = "tests/a.test.ts";
const b = "tests/b.test.ts";
const heavy = "tests/heavy.test.ts";
const recorded = { project: "unit", file: a, title: "old red", messages: ["recorded problem"] };
const covering = { ...recorded, file: b, title: "covering red" };
const fresh = { ...recorded, file: b, title: "new red", messages: ["new problem"] };
const oldName = "FAIL tests/a.test.ts > old red [unit]: recorded problem";
const coveringName = "FAIL tests/b.test.ts > covering red [unit]: recorded problem";
const newName = "FAIL tests/b.test.ts > new red [unit]: new problem";

type Scenario = {
  failures: RecordedTestFailure[];
  continuation?: true;
  fault?: string;
  phase?: "discovery" | "first" | "rediscovery" | "continuation";
};

// Exercise both consumers of the actual reporter, including its separate capture path and the
// task's --outputFile path. Inject lifecycle faults after the reporter writes its ordinary bytes.
const runner = String.raw`
import { readFileSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const all = ["tests/a.test.ts", "tests/b.test.ts", "tests/heavy.test.ts"];
const args = process.argv.slice(2);
const listed = args[0] === "list";
const retry = args.some(arg => arg.startsWith("--exclude=")) && !args.includes("--poolOptions.forks.singleFork");
const phase = retry ? (listed ? "rediscovery" : "continuation") : (listed ? "discovery" : "first");
const { failures, continuation, fault: configuredFault, phase: affected } = JSON.parse(readFileSync(process.env.FORGIVEN_SCENARIO, "utf8"));
const fault = affected === phase ? configuredFault : undefined;
const selected = all.filter(file => args.some(arg => arg === file || arg === resolve(file)));
const files = selected.length ? selected : all;
if (fault === "kill-line") console.error("worker exited with SIGKILL");
if (fault === "infra-output") console.error("Error: spawn EAGAIN");
if (listed) {
  console.log(JSON.stringify(files.map(file => ({ file }))));
} else {
  appendFileSync(process.env.FORGIVEN_SCENARIO + ".trace", JSON.stringify({ phase, files }) + "\n");
  const reporterPath = args.find(arg => arg.startsWith("--reporter=") && arg.endsWith(".mjs")).slice(11);
  const { default: Reporter } = await import(pathToFileURL(reporterPath));
  const reporter = new Reporter();
  const stranded = continuation && !retry;
  const ran = stranded ? files.slice(0, 1) : fault === "missing-result" ? files.filter(file => file !== all[2]) : files;
  const modules = files.map(file => {
    const failed = failures.filter(item => item.file === file);
    return {
      moduleId: resolve(file), pool: "forks",
      project: { name: failed[0]?.project ?? "unit", config: { poolOptions: { forks: { singleFork: file !== all[0] } } } },
      state: () => failed.length ? "failed" : "passed",
      errors: () => fault === "load-error" && file === files[0] ? [{ message: "collection failed" }] : [],
      diagnostic: () => ({ duration: file === all[2] ? 200 : 1 }),
      children: {
        allSuites: () => [{ fullName: "a suite", errors: () => fault === "suite-error" && file === files[0] ? [new Error("suite failed")] : [] }],
        allTests: () => failed.length ? failed.map(({ title, messages }, index) => ({
          fullName: title, result: () => ({ state: "failed", errors: messages.map(message => ({
            name: "Error", message, diff: title + " evidence occurrence " + (index + 1),
          })) }),
        })) : [{ result: () => ({ state: "passed" }) }],
      },
    };
  });
  reporter.onTestRunStart(modules);
  for (const module of modules.filter(module => ran.includes(all.find(file => resolve(file) === module.moduleId)))) {
    reporter.onTestModuleStart(module);
    reporter.onTestModuleEnd(module);
  }
  const errors = fault === "runner-error"
    ? [{ name: "Error", message: '[vitest-worker]: Timeout calling "onTaskUpdate"' }] : [];
  reporter.onTestRunEnd(modules, errors, errors.length ? "failed" : "passed");
  const { report } = reporter;
  const exit = report.certificate.exitCode;
  for (const completion of Object.values(report.completed)) {
    for (const line of completion.failures) console.log(line);
    if (fault === "infra-verdict" && completion.status === "failed") {
      completion.failureHeads = [{ name: "Error", message: "spawn node EAGAIN" }];
    }
  }
  if (fault === "unbound") report.nonce += "-foreign";
  if (fault === "certificate") delete report.certificate;
  if (fault === "certificate-exit") report.certificate.exitCode = 0;
  if (fault === "load-without-body") {
    const completion = report.completed[files.at(-1)];
    completion.status = "failed";
    completion.failures = ["FAIL loading module"];
  }
  reporter.save();
  if (fault === "no-report") rmSync(reporter.path);
  process.exitCode = exit;
}
`;

function commit(repo: string, message: string) {
  execFileSync("git", ["add", "--all"], { cwd: repo });
  execFileSync("git", ["commit", "--no-gpg-sign", "-m", message], { cwd: repo });
}

async function fixture(failures = [recorded], { green = false, capturedFailures = failures } = {}) {
  const repo = makeRepo({ [a]: "// a\n", [b]: "// b\n", [heavy]: "// heavy\n", "vitest.mjs": runner, ".gitignore": ".tickmarkr/\n" });
  const storage = makeTestTempDir("tickmarkr-forgive-");
  const scenario = join(storage, "scenario.json");
  const configure = (data: Scenario) => writeFileSync(scenario, JSON.stringify(data));
  const command = `FORGIVEN_SCENARIO=${shq(scenario)} node ./vitest.mjs run`;
  const commands = { test: command };
  const baseRef = await git.gitHead(repo);
  configure({ failures: green ? [] : failures });
  const baseline = await captureBaseline(repo, commands);
  baseline.provenance = { baseRef, capturedAt: "2026-12-16T04:00:00.000Z" };
  expect(baseline.commands.test).toMatchObject({ exitCode: green ? 0 : 1, recordedTests: green ? [] : capturedFailures, fileCount: 3 });
  writeFileSync(scenario + ".trace", "");
  const trace = () => readFileSync(scenario + ".trace", "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));

  writeFileSync(join(repo, b), "// changed b\n");
  commit(repo, "change covering test");
  const rawS = await git.gitHead(repo);
  const cfg = structuredClone(DEFAULT_CONFIG);
  const task = (selected: boolean) => validateGraph({
    version: 1, spec: { source: "native", paths: ["spec.md"], hash: "h" }, tasks: [T("T1", {
      gates: ["build", "lint", "evidence", "scope", "test", ...(selected ? ["acceptance"] : [])],
      files: ["tests/**"], acceptance: ["c1"],
    })],
  }).tasks[0]!;
  const answers = join(storage, "fake.json");
  writeFileSync(answers, JSON.stringify({ tasks: {}, judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] } }));
  cfg.judge.adapter = "fake";
  const ctx: GateContext = {
    worktree: repo, baseRef, commands, baseline, cfg,
    channels: [], adapters: [new FakeAdapter(answers)],
    author: { adapter: "fake", channel: "sub", model: "fake-1", tier: "frontier" },
    result: { ok: true, summary: "updated tests", deviations: [], raw: "" },
  };
  let round = 0;
  const battery = async (over: Partial<GateContext> = {}) => {
    const stateDir = join(storage, "state-" + ++round);
    const artifactDir = join(stateDir, "artifacts");
    mkdirSync(artifactDir, { recursive: true });
    const result = await runGates(task(Boolean(over.selectTests)), { stateDir, artifactDir, ...ctx, ...over });
    const testRow = result.results.find(row => row.gate === "test");
    expect(testRow, JSON.stringify(result.results)).toBeDefined();
    return testRow!;
  };
  const run = async (entry: BaselineCommand = baseline.commands.test!, cmd = command) =>
    evaluateManifestedTest(cmd, repo, { forgivenessBaseline: { entry, provenance: baseline.provenance } });
  const journal = (cfgCommands = commands) => {
    const runDir = makeTestTempDir("tickmarkr-forgive-run-");
    writeFileSync(join(runDir, "journal.jsonl"), JSON.stringify({ event: "run-start", data: { commands: cfgCommands, baseRef } }) + "\n");
    return runDir;
  };
  const stack = async () => {
    const runDir = journal();
    const proofDirectory = join(runDir, "proof");
    mkdirSync(proofDirectory);
    const job = { runId: basename(runDir), taskId: "T1", attempt: 1, rawS, engagementKey: "engagement",
      joinKey: "join", closeKey: "close", jobKey: "job", engineVersion: "test" };
    const result = await verifyCandidate({ repo, runDir, proofDirectory, job, baseline });
    return { result, proofDirectory };
  };
  return { repo, baseline, command, commands, configure, trace, battery, run, journal, stack };
}

afterEach(() => vi.restoreAllMocks());

test("a test the baseline recorded red is forgiven by the full job and both selected legs and the continuation", async () => {
  const f = await fixture([recorded, covering]);
  const expectGreen = (row: Awaited<ReturnType<typeof f.battery>>, names: string[], exitCode = 1) => {
    expect(row).toMatchObject({ pass: true, meta: { forgivenFingerprints: names, killTextRead: true, baselineProvenance: f.baseline.provenance },
      evidenceReceipt: { termination: { kind: "exit", exitCode } } });
    expect(row.meta?.failingTests).toBeUndefined();
  };
  const stateDir = makeTestTempDir("tickmarkr-forgiven-store-");
  expectGreen(await f.battery({ stateDir }), [oldName, coveringName]);
  const reused = await f.battery({ stateDir });
  expectGreen(reused, [oldName, coveringName]);
  expect(reused.meta?.reused).toBe(true);

  // Both red files cost the recorded p90. Give the planner a sample in which that price
  // is cheap enough to admit the covering leg even though one unrelated file is expensive.
  const admittingBaseline = structuredClone(f.baseline);
  admittingBaseline.commands.test!.fileDurations!.push(...Array.from({ length: 8 }, (_, index) => ({
    file: `tests/timed-${index}.test.ts`, durationMs: 1, status: "passed" as const,
  })));
  const ends: Extract<GateEvent, { phase: "end" }>[] = [];
  expectGreen(await f.battery({ baseline: admittingBaseline, selectTests: true, requiredRepairTests: [a], selectionReason: "known-failing-files",
    onGate: event => { if (event.gate === "test" && event.phase === "end") ends.push(event); } }), [oldName, coveringName]);
  expect(ends).toHaveLength(3);
  expect(ends.map(event => event.result.meta?.selectedTests)).toEqual([[a], [a, b], [a, b]]);
  expect(ends[2]!.result.meta?.fullSuite).toBe(true);
  expectGreen(ends[0]!.result!, [oldName]);
  expectGreen(ends[1]!.result!, [oldName, coveringName]);
  expect(f.trace().map(row => row.files)).toEqual([[a, b, heavy], [a], [a, b], [a, b, heavy]]);

  f.configure({ failures: [recorded, covering], continuation: true });
  const continued = await f.battery();
  expectGreen(continued, [oldName, coveringName]);
  expect(continued.meta?.recovery).toMatchObject({ files: [b, heavy] });
  expect(f.trace().slice(-2)).toEqual([{ phase: "first", files: [a, b, heavy] }, { phase: "continuation", files: [b, heavy] }]);

  f.configure({ failures: [recorded], continuation: true });
  expectGreen(await f.battery(), [oldName], 0);
}, 90_000);

test("the tip verify and the stack candidate forgive the same recorded red", async () => {
  const f = await fixture([recorded, covering]);
  const tipDir = f.journal();
  const [tip] = await verifyIntegrationTip(f.repo, f.commands, tipDir, f.baseline);
  const expected = { pass: true, forgiven: true, fingerprints: [oldName, coveringName], baselineProvenance: f.baseline.provenance };
  expect(tip).toMatchObject(expected);
  expect(tip?.artifact).toBeUndefined();
  const [reusedTip] = await verifyIntegrationTip(f.repo, f.commands, tipDir, f.baseline);
  expect(reusedTip).toMatchObject({ ...expected, reused: true });

  f.configure({ failures: [recorded, covering], continuation: true });
  const { result, proofDirectory } = await f.stack();
  expect(result.kind, "details" in result ? result.details : "").toBe("forgiven");
  expect(result.gates[0]).toMatchObject(expected);
  if (result.kind !== "forgiven") throw new Error("Missing candidate proof");
  expect(result.proofs.every(proof => createStackProofReader(proofDirectory).verify(proof))).toBe(true);
  expect(result.proofs.at(-1)?.decision.verdict).toMatchObject({ kind: "forgiven", fingerprints: [oldName, coveringName] });
  expect(result.proofs.at(-1)?.decision.manifest).toMatchObject({ kind: "complete", expectedFiles: 3, completedFiles: 3 });

  f.configure({ failures: [recorded], continuation: true });
  const greenContinuation = await f.stack();
  expect(greenContinuation.result.kind).toBe("failed");
  expect(greenContinuation.result.gates[0]).toMatchObject({ pass: false, exitCode: 0 });
  expect(greenContinuation.result.gates[0]?.forgiven).toBeUndefined();

  const [strict] = await verifyIntegrationTip(f.repo, f.commands, f.journal());
  expect(strict?.pass).toBe(false);
  expect(strict?.forgiven).toBeUndefined();

  delete f.baseline.provenance;
  f.configure({ failures: [recorded, covering] });
  const withoutProvenance = await f.stack();
  expect(withoutProvenance.result.kind).toBe("forgiven");
  expect(withoutProvenance.result.gates[0]?.fingerprints).toEqual(expected.fingerprints);
}, 90_000);

test("a new red beside a recorded one fails the gate and a repair is given the new one only", async () => {
  const f = await fixture();
  f.configure({ failures: [recorded, fresh] });
  const red = await f.battery();
  expect(red).toMatchObject({ pass: false, meta: {
    freshFingerprints: [newName], forgivenFingerprints: [oldName],
    failingTests: [newName], failingFiles: [b], failureEvidence: [{ test: b + " > new red", text: "new red evidence occurrence 1" }],
  } });
  expect(red.details).toContain(newName);
  expect(red.details).toContain("1 baseline-recorded failure occurrence(s)");
  expect(red.details).not.toContain("old red");

  const repair = await f.battery({ selectTests: true, requiredRepairTests: red.meta!.failingFiles as string[],
    selectionReason: "known-failing-files" });
  expect(repair).toMatchObject({ pass: false, meta: { selectedTests: [b], failingTests: [newName] } });
  // v2.51.0: a limit on the coverage of the whole suite cannot be met by a part of it.
  expect([red, repair].map((row) => String(row.meta!.spawnedCommand).includes(" --coverage.enabled=false"))).toEqual([false, true]);
  expect(f.trace().at(-1)).toMatchObject({ files: [b] });

  const [tip] = await verifyIntegrationTip(f.repo, f.commands, f.journal(), f.baseline);
  expect(tip).toMatchObject({ pass: false, fingerprints: [newName], meta: { forgivenFingerprints: [oldName], failingFiles: [b] } });
  expect(tip?.details).not.toContain("old red");
}, 90_000);

test("the same title with another message or project or one more occurrence is a new red beside a control that is forgiven", async () => {
  const f = await fixture([recorded, covering]);
  for (const [name, failure] of [
    ["message", { ...recorded, messages: ["changed problem"] }],
    ["project", { ...recorded, project: "integration" }],
    ["occurrence", recorded],
  ] as const) {
    f.configure({ failures: [recorded, covering] });
    expect(await f.run(), name).toMatchObject({ pass: true, meta: { forgivenFingerprints: [oldName, coveringName] } });
    f.configure({ failures: name === "occurrence" ? [recorded, failure, covering] : [failure, covering] });
    const changed = await f.run();
    expect(changed, name).toMatchObject({ pass: false, meta: { failingFiles: [a], failingTests: [expect.stringContaining("old red")],
      forgivenFingerprints: name === "occurrence" ? [oldName, coveringName] : [coveringName],
      failureEvidence: [{ test: a + " > old red", text: "old red evidence occurrence " + (name === "occurrence" ? 2 : 1) }],
    } });
    expect(changed.details, name).not.toContain("covering red");
  }

  // The capture and gate share message normalization. The matching count is per test body
  // even when a body reports multiple errors.
  const firstPath = { ...recorded, messages: ["read /tmp/alpha/item.log after 1ms", "second diagnostic"] };
  const paths = await fixture([firstPath], { capturedFailures: [{ ...firstPath, messages: ["read <tmp> after <dur>", "second diagnostic"] }] });
  paths.configure({ failures: [{ ...firstPath, messages: ["read /tmp/beta/item.log after 5ms", "second diagnostic"] }] });
  expect(await paths.run()).toMatchObject({ pass: true, meta: { forgivenFingerprints: [expect.stringContaining("read <tmp> after <dur>")] } });
}, 90_000);

test("each missing eligibility fact forgives nothing beside the same run with that fact that is forgiven", async () => {
  const f = await fixture([recorded, covering]);
  for (const fault of ["no-report", "unbound", "certificate", "certificate-exit", "missing-result",
    "load-without-body", "runner-error", "kill-line", "infra-output", "infra-verdict"]) {
    f.configure({ failures: fault === "infra-verdict" ? [recorded] : [recorded, covering], phase: "first", fault });
    const row = await f.run();
    expect(row.pass, fault).toBe(false);
    expect(row.meta.forgivenFingerprints, fault).toBeUndefined();
    f.configure({ failures: fault === "infra-verdict" ? [recorded] : [recorded, covering] });
    expect((await f.run()).pass, fault + " control").toBe(true);
  }

  // v2.51.0: an error outside a test is a failure of its own, new here, beside the old ones.
  for (const [fault, named] of [["load-error", "FAIL tests/a.test.ts [unit]: collection failed"], ["suite-error", "suite failed"]]) {
    f.configure({ failures: [recorded, covering], phase: "first", fault });
    const row = await f.run();
    expect(row, fault).toMatchObject({ pass: false, meta: { forgivenFingerprints: [oldName, coveringName] } });
    expect((row.meta.freshFingerprints as string[]).every((line) => line.includes(named!)), fault).toBe(true);
  }
  f.configure({ failures: [recorded, covering] });

  const entry = f.baseline.commands.test!;
  for (const changed of [{ ...entry, capacity: undefined }, { ...entry, capacity: { ...entry.capacity!, cores: entry.capacity!.cores + 1 } },
    { ...entry, commandIdentity: undefined }, { ...entry, exitCode: undefined }, { ...entry, infra: true as const }]) {
    expect((await f.run(changed)).meta.forgivenFingerprints).toBeUndefined();
  }
  expect((await f.run(entry, f.command + " --changed")).pass).toBe(false);
  expect((await f.run(entry)).pass).toBe(true);

  for (const fault of ["time-limit", "killed", "cancelled", "interrupted"]) {
    const shell = git.shell;
    const spy = vi.spyOn(git, "shell").mockImplementation(async (cmd, cwd, limit, login, options) => {
      const result = await shell(cmd, cwd, limit, login, options);
      if (!cmd.includes("--outputFile=")) return result;
      if (fault === "time-limit") return { ...result, timedOut: true };
      if (fault === "killed") return { ...result, signalExit: true };
      if (fault === "cancelled") return { ...result, cancelled: true };
      const now = Date.now();
      options?.onHostInterruption?.({ kind: "host-suspend", from: now - 60_000, to: now, wallMs: 60_000, monoMs: 0, subtractedMs: 60_000 });
      return result;
    });
    try {
      const row = await f.run();
      expect(row.pass, fault).toBe(false);
      expect(row.meta.forgivenFingerprints, fault).toBeUndefined();
    } finally { spy.mockRestore(); }
  }
  expect((await f.run()).pass).toBe(true);

  for (const [phase, fault] of [
    ["discovery", "kill-line"], ["first", "runner-error"], ["rediscovery", "infra-output"],
    ["continuation", "missing-result"], ["continuation", "certificate-exit"], ["continuation", "kill-line"],
  ] as const) {
    f.configure({ failures: [recorded, covering], continuation: true, phase, fault });
    const row = await f.run();
    expect(row.meta.recovery, phase + " " + fault).toBeDefined();
    expect(row.pass, phase + " " + fault).toBe(false);
    expect(row.meta.forgivenFingerprints, phase + " " + fault).toBeUndefined();
  }
  f.configure({ failures: [recorded, covering], continuation: true });
  expect(await f.run()).toMatchObject({ pass: true, meta: { forgivenFingerprints: [oldName, coveringName] } });
}, 90_000);

test("a red baseline without recorded tests forgives nothing and says to capture a new one", async () => {
  const f = await fixture();
  const { recordedTests, ...legacy } = f.baseline.commands.test!;
  const row = await f.battery({ baseline: { ...f.baseline, commands: { test: legacy } } });
  expect(row.pass).toBe(false);
  expect(row.meta?.forgivenFingerprints).toBeUndefined();
  expect(row.details).toContain("Capture a new baseline with a new run");
  expect(await f.run({ ...legacy, recordedTests })).toMatchObject({ pass: true, meta: { forgivenFingerprints: [oldName] } });

  const green = await fixture([], { green: true });
  green.configure({ failures: [recorded] });
  const againstGreen = await green.battery();
  expect(againstGreen.pass).toBe(false);
  expect(againstGreen.meta?.failingFiles).toEqual([a]);
  expect(againstGreen.details).not.toContain("Capture a new baseline");
  expect(againstGreen.meta?.forgivenFingerprints).toBeUndefined();
}, 90_000);
