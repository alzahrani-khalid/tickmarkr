// Queue row 557: a delivered review red is never classed infra by words inside its findings. A stamped
// (fresh) result's infra class comes from structured fields only; details text is never read for it.
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import type { Assignment, BillingChannel } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { acceptanceGate } from "../../src/gates/acceptance.js";
import { captureBaseline, compareToBaseline, type Baseline } from "../../src/gates/baseline.js";
import { formatReusedRow, getVerdictStore, isInfraResult, stampStructuredInfra } from "../../src/gates/cache.js";
import { HcReadUnavailableError } from "../../src/drivers/hc-client.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { checkTaskDiffCaps, reviewGate } from "../../src/gates/review.js";
import { reobserveTestFiles, runGates } from "../../src/gates/run-gates.js";
import { GATE_NAMES, validateGraph, type AcceptanceItem } from "../../src/graph/schema.js";
import * as manifest from "../../src/gates/test-manifest.js";
import { restoreGateRow } from "../../src/run/daemon.js";
import { Journal } from "../../src/run/journal.js";
import { verifyIntegrationTip } from "../../src/run/merge.js";
import { makeRepo, makeTestTempDir, T } from "../helpers/tmprepo.js";

const PROSE = "infrastructure blocked execution";
const author: Assignment = { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" };
const CH: BillingChannel[] = [
  { adapter: "fake", vendor: "fake-a", model: "fake-1", channel: "sub", tier: "frontier" },
  { adapter: "fake", vendor: "fake-b", model: "fake-2", channel: "api", tier: "frontier" },
];
const task = (over: Record<string, unknown> = {}) => validateGraph({
  version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
  tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 8, acceptance: ["a"], gates: [...GATE_NAMES], ...over }],
}).tasks[0]!;
function fakeWith(script: object): FakeAdapter {
  const p = join(mkdtempSync(join(tmpdir(), "tickmarkr-infra-class-")), "s.json");
  writeFileSync(p, JSON.stringify({ tasks: {}, ...script }));
  return new FakeAdapter(p);
}
function repoWithCommit(files: Record<string, string> = {}) {
  const repo = makeRepo({ "a.txt": "x\n", ...files });
  const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
  writeFileSync(join(repo, "a.txt"), "y\n");
  execSync("git add -A && git commit -m work --no-gpg-sign", { cwd: repo });
  return { repo, base };
}
const oracle = (repo: string, base: string, command: string) => acceptanceGate(
  validateGraph({ version: 1, spec: { source: "native", paths: ["p"], hash: "h" },
    tasks: [T("T1", { acceptance: [{ oracle: "command", command } satisfies AcceptanceItem] })] }).tasks[0]!,
  repo, base, { adapter: fakeWith({ judge: { pass: true, criteria: [] } }), model: "fake-1" });

describe("row 557: infra comes from structured fields only", () => {
  test("a review round that produced no verdict or lost its transport still parks infra", async () => {
    const { repo, base } = repoWithCommit();
    const via = { driver: new SubprocessDriver(), nameFor: () => "review", labelFor: () => "review" };
    const noVerdict = await reviewGate(task(), repo, base, author, CH, [fakeWith({ review: `gibberish — ${PROSE}` })], DEFAULT_CONFIG, via);
    expect(noVerdict).toMatchObject({ infraStructured: true, meta: { noVerdict: true } });
    expect(isInfraResult(noVerdict)).toBe(true);
    const lost = fakeWith({ review: { approve: true, findings: [] } });
    lost.headlessCommand = () => "echo 'ERROR: Reconnecting... 2/5'; false";
    const transport = await reviewGate(task(), repo, base, author, CH, [lost], DEFAULT_CONFIG, via);
    expect(transport).toMatchObject({ infraStructured: true, meta: { cause: "transport", noVerdict: true } });
    expect(isInfraResult(transport)).toBe(true);
    // Lose the pane after its first successful read, with a verdict-producing seat behind it.
    const driver = new SubprocessDriver();
    const firstRead = driver.read.bind(driver);
    const reads = vi.spyOn(driver, "read").mockImplementationOnce(firstRead).mockRejectedValue(
      new HcReadUnavailableError("read failed", { op: "read", signal: null, exit: 1, timedOut: false, stderr: "", stdout: "" }));
    const disconnected = await reviewGate(task(), repo, base, author, CH, [fakeWith({ review: { approve: true, findings: [] } })],
      DEFAULT_CONFIG, { ...via, driver });
    expect(reads.mock.settledResults[0]?.type).toBe("fulfilled");
    expect(reads.mock.settledResults[1]?.type).toBe("rejected");
    expect(disconnected).toMatchObject({ pass: false, infraStructured: true, meta: { cause: "no-verdict", noVerdict: true } });
    expect(isInfraResult(disconnected)).toBe(true);
    // Control: a delivered verdict whose material finding quotes the infra sentence and prefix is a work red.
    const delivered = await reviewGate(task(), repo, base, author, CH, [fakeWith({ review: { approve: false, findings: [
      { note: `infra: the retry path says "${PROSE}" yet swallows the error`, severity: "material" },
    ] } })], DEFAULT_CONFIG, via);
    expect(delivered).toMatchObject({ pass: false, infraStructured: true });
    expect(delivered.details).toMatch(/^reviewer .*requested changes/);
    expect(delivered.details.toLowerCase()).toContain(PROSE);
    expect(delivered.meta?.noVerdict).toBeUndefined();
    expect(isInfraResult(delivered)).toBe(false);
    // Legacy rows still classify from their details.
    const { infraStructured: _stamp, ...legacy } = delivered;
    expect(isInfraResult(legacy)).toBe(true);
    const approval = await reviewGate(task(), repo, base, author, CH, [fakeWith({ review: { approve: true, findings: [
      { note: PROSE, severity: "minor" },
    ] } })], DEFAULT_CONFIG, via);
    expect(approval.details).toContain(PROSE);
    expect(approval).toMatchObject({ pass: true, infraStructured: true });
    expect(isInfraResult(approval)).toBe(false);
  });

  test("an acceptance oracle that fails its check with a non-zero exit stays a behavioural red while a signalled no-verdict run is infra", async () => {
    const { repo, base } = repoWithCommit();
    const red = await oracle(repo, base, `echo 'expected 2 got 3'; echo 'infra: ${PROSE}'; exit 1`);
    expect(red.pass).toBe(false);
    expect(red.details.toLowerCase()).toContain(PROSE);
    expect(red.meta?.infra).toBeUndefined();
    expect(isInfraResult(red)).toBe(false);
    const signalled = await oracle(repo, base, "kill -TERM $$");
    expect(signalled).toMatchObject({ infraStructured: true, meta: { cause: "oracle-execution", classification: "infra", infra: true } });
    expect(isInfraResult(signalled)).toBe(true);
  });

  test("an acceptance oracle blocked before a verdict or a dependency link refusal is still infra through its structured field", async () => {
    const { repo, base } = repoWithCommit();
    const blocked = await oracle(repo, base, "echo 'Error: spawn EAGAIN' >&2; exit 1");
    expect(blocked).toMatchObject({ infraStructured: true, meta: { classification: "infra", infra: true } });
    expect(isInfraResult(blocked)).toBe(true);
    // A package of another checkout of the same project: its code is not what is tested here.
    const sibling = join(mkdtempSync(join(tmpdir(), "tickmarkr-outside-")), "sibling");
    execSync(`git worktree add -q --detach ${sibling}`, { cwd: repo });
    mkdirSync(join(repo, "node_modules"));
    symlinkSync(sibling, join(repo, "node_modules", "escaped"), "dir");
    const commands = { test: "true" };
    const captured = await captureBaseline(repo, commands);
    expect(captured.commands.test).toMatchObject({ infra: true, invalidCause: "infra" });
    const { results } = await runGates(task(), {
      worktree: repo, baseRef: base, author, result: { ok: true, summary: "", deviations: [], raw: "" },
      commands, baseline: captured, channels: CH, adapters: [], cfg: DEFAULT_CONFIG,
    });
    const refusal = results[0]!;
    expect(refusal.details).toMatch(/^infra: OBS-1118 refusing verification/);
    expect(refusal).toMatchObject({ infraStructured: true, meta: { infra: true, classification: "infra", kind: "workspace-dependency" } });
    expect(isInfraResult(refusal)).toBe(true);
    const [tip] = await verifyIntegrationTip(repo, commands, makeTestTempDir("tip-"));
    expect(tip).toMatchObject({ pass: false, cause: "infra", infraStructured: true });
    expect(isInfraResult(tip!)).toBe(true);
  });
});

test("in a journal spanning two engines each restored row is classified by its own stamp, an unstamped row keeping its prefix reading", () => {
  const repo = makeTestTempDir("infra-journal-");
  const runId = "run-mixed-infra";
  const journal = Journal.create(repo, runId);
  const red = { gate: "review", pass: false, details: `infra: ${PROSE}` };
  journal.append("run-start", undefined, { engine: "legacy" });
  journal.append("gate-result", "T1", red);
  journal.append("run-resume", undefined, { engine: "structured" });
  journal.append("gate-result", "T2", { ...red, infraStructured: true });
  journal.append("gate-result", "T1", { ...red, replayedFromAttempt: 0 });
  journal.append("gate-result", "T3", { ...red, infraStructured: true, details: "reviewer disconnected", cause: "transport" });
  journal.append("gate-result", "T4", { gate: "test", pass: false, infraStructured: true,
    details: "file.ts(1,1): error TS2322: Unknown token SIGTERM", classification: "regression" });

  const restored = Journal.open(repo, runId).read().filter((row) => row.event === "gate-result").map((row) => restoreGateRow(row.data));
  expect(restored.map((result) => result.infraStructured)).toEqual([undefined, true, undefined, true, true]);
  expect(restored.map((result) => result.meta?.infra)).toEqual([true, undefined, true, true, undefined]);
  expect(restored.map(isInfraResult)).toEqual([true, false, true, true, false]);
});

test("fresh results use structured evidence for every legacy details pattern", () => {
  for (const pass of [true, false]) {
    for (const details of ["infra; refusal", "infra: refusal", `finding quoting ${PROSE}`]) {
      for (const infra of [true, false]) {
        const result = stampStructuredInfra({ pass, details, meta: { infra } });
        expect(result.infraStructured).toBe(true);
        expect(isInfraResult(result)).toBe(infra);
        Object.defineProperty(result, "details", { get() { throw new Error("fresh classifier read details"); } });
        expect(isInfraResult(result)).toBe(infra);
      }
    }
  }
});

test("a cached verdict keeps its structured stamp when read back and reused", () => {
  const store = getVerdictStore(makeTestTempDir("infra-cache-"));
  const id = { gate: "lint", tree: "tree", command: "lint", baseline: "none", environment: "env" };
  const verdict = stampStructuredInfra({ gate: "lint", pass: false, details: `infra: ${PROSE}` });
  expect(store.set(id, verdict)).toBe(true);
  const cached = store.get(id)!;
  expect(cached).toEqual(verdict);
  const reused = formatReusedRow(cached, id);
  expect(reused.infraStructured).toBe(true);
  expect(isInfraResult(reused)).toBe(false);
});

test("a diff cap refusal retains its own disposition when the prefix quotes an oracle", () => {
  for (const measured of [{ logicBytes: 2, captureBytes: 0 }, { logicBytes: 0, captureBytes: Number.MAX_SAFE_INTEGER }]) {
    const result = checkTaskDiffCaps("acceptance", measured, 1, `infra: ${PROSE}\n`)!;
    expect(result).toMatchObject({ pass: false, infraStructured: true, meta: { parkKind: "diff-cap" } });
    expect(isInfraResult(result)).toBe(false);
  }
});

test.each([
  ["unreadable", "no-verdict"],
  ["launch failed", "seat-launch-failed"],
  ["no response to the rubric", "no-verdict"],
  ["", "empty-output"],
])("a judge that returned %j is infra at the acceptance producer", async (output, cause) => {
  const { repo, base } = repoWithCommit();
  const driver = new SubprocessDriver();
  if (output === "launch failed") vi.spyOn(driver, "run").mockRejectedValue(new Error("launch failed"));
  else if (output === "unreadable") vi.spyOn(driver, "read").mockRejectedValue(new HcReadUnavailableError(
    "read failed", { op: "read", signal: null, exit: 1, timedOut: false, stderr: "", stdout: "" }));
  else vi.spyOn(driver, "read").mockResolvedValue(output);
  const result = await acceptanceGate(task(), repo, base, { adapter: fakeWith({}), model: "fake-1" }, { driver, name: "judge" });
  expect(result).toMatchObject({ pass: false, infraStructured: true, meta: { cause, classification: "infra", infra: true } });
  expect(isInfraResult(result)).toBe(true);
});

test("a passing command oracle can name the infra phrase", async () => {
  const { repo, base } = repoWithCommit();
  const result = await oracle(repo, base, `echo '${PROSE}'`);
  expect(result.details).toContain(PROSE);
  expect(result).toMatchObject({ pass: true, infraStructured: true });
  expect(isInfraResult(result)).toBe(false);
});

test.each(["unlanded", "landed", "manifested"])("a signal terminates the %s named-test oracle before its verdict", async (kind) => {
  const { repo, base } = repoWithCommit();
  // The manifest command runs a single executable, so bash's exec hands the runner its own signal status.
  writeFileSync(join(repo, "vitest"), "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });
  const criterion = { oracle: "test", test: "example", ...(kind === "unlanded" ? {} : { landing: "a.txt" }) };
  const result = await acceptanceGate(task({ acceptance: [criterion] }), repo, base,
    { adapter: fakeWith({}), model: "fake-1" }, undefined, { testCmd: kind === "manifested" ? "./vitest run" : "kill -TERM $$; :" });
  expect(result).toMatchObject({ pass: false, infraStructured: true, meta: { cause: "oracle-execution",
    oracles: [{ failure: "unverified" }] } });
  expect(isInfraResult(result)).toBe(true);
});

const baseline = { commands: { test: { exitCode: 0, fingerprints: [] } } };

const baselineStates: Record<string, Baseline> = {
  green: baseline,
  absent: { commands: {} },
  invalid: { commands: { test: { infra: true, invalidCause: "infra", fingerprints: [] } } },
  unreadable: { commands: { test: { fingerprintVersion: 999, fingerprints: [] } } },
};
const scriptedRuns = [
  ["true", true, false, "exit"],
  ["echo 'file.ts(1,1): error TS2322: Unknown token SIGTERM'; exit 1", false, false, "exit"],
  ["echo 'file.ts(1,1): error TS2322: Unknown token'; exit 137", false, false, "exit"],
  ["echo 'startup error: expected operation to start'; kill -TERM $$", false, true, "signal"],
  ["kill -TERM $$", false, true, "signal"],
  ["echo 'FAIL tests/work.test.ts > rejects invalid input'; kill -TERM $$", false, false, "signal"],
  ["echo 'FAIL tests/work.test.ts > rejects invalid input'; echo 'worker exited with SIGKILL'; exit 1", false, false, "exit"],
  ["echo 'Unhandled Errors'; kill -TERM $$", false, true, "signal"],
  ["echo 'Unhandled Errors'; exit 137", false, true, "exit"],
  ["echo 'warning: TypeError in cleanup'; kill -TERM $$", false, true, "signal"],
  ["echo 'Command failed with exit code 137'; exit 1", false, true, "exit"],
  ["echo 'worker exited with SIGKILL'; exit 1", false, true, "exit"],
  ["kill -KILL $$", false, true, "signal"],
] as const;

test.each(Object.entries(baselineStates).flatMap(([state, captured]) =>
  scriptedRuns.map(([cmd, ...expected]) => [state, cmd, captured, ...expected] as const),
))("scripted verification with baseline state %s classifies %s before publication and storage", async (_state, cmd, captured, pass, infra, kind) => {
  const { repo, base } = repoWithCommit({ ".gitignore": ".tickmarkr/\n" });
  const commands = { test: cmd };
  const [compared] = await compareToBaseline(repo, commands, captured, ["test"]);
  const expected = { pass, infraStructured: true, evidenceReceipt: { termination: { kind } },
    ...(infra ? { meta: { infra: true, classification: "infra", kind: "signal-exit" } } : {}) };
  const stateDir = makeTestTempDir("signal-battery-");
  const batteryStore = getVerdictStore(stateDir);
  const cachedCount = infra ? 0 : 1;
  const observed: boolean[] = [];
  const { results } = await runGates(task({ gates: ["build", "test", "lint", "evidence", "scope"] }), {
    worktree: repo, baseRef: base, author, result: { ok: true, summary: "", deviations: [], raw: "" },
    commands, baseline: captured, channels: CH, adapters: [], cfg: DEFAULT_CONFIG, stateDir,
    onGate(event) {
      if (event.phase === "end" && event.gate === "test") {
        observed.push(isInfraResult(event.result));
        expect.soft(event.result).toMatchObject(expected);
        expect.soft(batteryStore.size()).toBe(kind === "signal" ? 0 : cachedCount);
      }
    },
  });
  expect.soft(observed).toEqual([infra]);
  expect.soft(batteryStore.size()).toBe(kind === "signal" ? 0 : cachedCount);

  const tipDir = makeTestTempDir("signal-tip-");
  // A run-start row enables tip verdict storage, so an empty store proves the kill was refused.
  writeFileSync(join(tipDir, "journal.jsonl"), JSON.stringify({ event: "run-start", data: { commands } }));
  const [tip] = await verifyIntegrationTip(repo, commands, tipDir, captured);
  expect.soft(getVerdictStore(join(repo, ".tickmarkr")).size()).toBe(cachedCount);
  expect.soft(tip?.cause).toBe(infra ? "infra" : pass ? undefined : "regression");
  for (const row of [compared!, results.find(r => r.gate === "test")!, tip!]) {
    expect.soft(row).toMatchObject(expected);
    expect.soft(isInfraResult(row)).toBe(infra);
  }
});

test("a prior missing runner cannot hide the signal from the current verification", async () => {
  const { repo } = repoWithCommit();
  const [row] = await compareToBaseline(repo, { test: "kill -TERM $$" },
    { commands: { test: { ...baseline.commands.test, missingCommand: true } } }, ["test"]);
  expect(row).toMatchObject({ pass: false, evidenceReceipt: { termination: { kind: "signal" } } });
  expect(isInfraResult(row!)).toBe(true);
});

test.each(["missing", "mismatched"])("a tip provenance refusal with %s run-start evidence is stamped", async (kind) => {
  const { repo } = repoWithCommit();
  const dir = makeTestTempDir("tip-");
  const event = kind === "missing" ? { event: "task-start" } : { event: "run-start", data: { commands: { test: "true" } } };
  writeFileSync(join(dir, "journal.jsonl"), JSON.stringify(event));
  const [row] = await verifyIntegrationTip(repo, { test: `echo '${PROSE}'` }, dir);
  expect(row).toMatchObject({ pass: false, evidenceAbsence: "provenance-refused", infraStructured: true });
  expect(isInfraResult(row!)).toBe(false);
});

test("a manifested failure naming the infra phrase is reproduced and stored as a verdict at the tip", async () => {
  const file = "tests/work.test.ts";
  const failure = `FAIL ${file} > ${PROSE}`;
  const { repo } = repoWithCommit({ [file]: "", ".gitignore": ".tickmarkr/\n" });
  const dir = makeTestTempDir("tip-");
  const commands = { test: "vitest run" };
  const verdict = manifest.verifyManifestReport({ manifest: [file], nonce: "round", exitCode: 1,
    report: { nonce: "round", requested: [file], started: { [file]: 1 },
      completed: { [file]: { at: 2, status: "failed", failures: [failure] } }, certificate: { at: 3, exitCode: 1 } } });
  const runner = vi.spyOn(manifest, "evaluateManifestedTest").mockResolvedValue({ ...verdict, exitCode: 1,
    classification: "regression", phaseCapacities: [], reportPath: join(dir, "report.json") });
  onTestFinished(() => runner.mockRestore());
  const reobserved = await reobserveTestFiles(repo, commands.test, baseline, [file], dir);
  expect(reobserved.meta, reobserved.details).toMatchObject({ classification: "regression", failingTests: [failure] });
  expect.soft(isInfraResult(reobserved)).toBe(false);
  expect.soft(reobserved.infraStructured).toBe(true);

  writeFileSync(join(dir, "journal.jsonl"), JSON.stringify({ event: "run-start", data: { commands } }));
  const [tip] = await verifyIntegrationTip(repo, commands, dir, baseline);
  expect.soft(tip).toMatchObject({ pass: false, fingerprints: [failure], cause: "regression", infraStructured: true });
  expect.soft(isInfraResult(tip!)).toBe(false);
  const store = getVerdictStore(join(repo, ".tickmarkr"));
  expect(store.size()).toBe(1);

  // An interruption is independently inconclusive, even when the raw report still names the same regression.
  runner.mockResolvedValueOnce({ ...verdict, meta: { ...verdict.meta, infra: true, disposition: "interrupted" },
    classification: "regression", exitCode: 1, phaseCapacities: [], reportPath: join(dir, "interrupted.json") });
  const [interrupted] = await verifyIntegrationTip(repo, commands, dir, baseline, {}, { deferVerdicts: true });
  expect(isInfraResult(interrupted!)).toBe(true);
  expect(interrupted!.deferredVerdict).toBeUndefined();
});
