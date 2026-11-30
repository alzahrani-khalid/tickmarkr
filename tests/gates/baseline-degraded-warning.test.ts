import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { captureBaseline, type BaselineCommand } from "../../src/gates/baseline.js";
import { status } from "../../src/cli/commands/status.js";
import { StatusSnapshotSchema } from "../../src/cli/commands/status-snapshot.js";
import { graphDefinitionHash, saveGraph, stateDirName } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { runDaemon } from "../../src/run/daemon.js";
import * as git from "../../src/run/git.js";
import { Journal } from "../../src/run/journal.js";
import { makeRepo, setupRepo, T } from "../helpers/tmprepo.js";

const TEST_CMD = "node vitest.mjs run";
const RUN_ID = "run-row570";

function recoveryRunner(mode: "recovered" | "stranded" | "clean") {
  // Drive the actual invocation-bound reporter with a small runner process.
  return `
    import { realpathSync } from 'node:fs';
    import { join } from 'node:path';
    const args = process.argv.slice(2);
    const mode = ${JSON.stringify(mode)};
    const file = join(realpathSync('.'), 'tests/case.test.mjs');
    if (args[0] === 'list') {
      // When the failed file has fallen out of discovery, the other file is stranded
      // and recovery must stop before the rerun.
      const listed = mode === 'stranded' ? 'tests/stranded.test.mjs' : file;
      console.log(JSON.stringify([{ file: listed }]));
    } else {
      const passed = mode === 'clean' || args.includes('--poolOptions.forks.singleFork');
      const state = passed ? 'passed' : 'failed';
      const module = {
        moduleId: file, state: () => state, errors: () => [],
        children: { allTests: () => [{ fullName: 'fixture', result: () => ({ state }) }] },
      };
      const path = args.find(arg => arg.startsWith('--reporter=') && arg.endsWith('.mjs')).slice(11);
      const reporter = new (await import(path)).default();
      reporter.onTestRunStart([module]);
      reporter.onTestModuleStart(module);
      reporter.onTestModuleEnd(module);
      reporter.onTestRunEnd([module], [], state);
      process.exitCode = passed ? 0 : 1;
    }
  `;
}

const recoveryCounts = { rerunFiles: 1, droppedFiles: 1, firstPassStrandedFiles: 0 };
const reference = (): BaselineCommand => ({
  fingerprints: [],
  exitCode: 0,
  commandIdentity: createHash("sha256").update(TEST_CMD).digest("hex"),
  capacity: git.resolvedCapacity(),
  durationMs: 1,
});

async function captureWithPrior(prior: BaselineCommand) {
  const repo = makeRepo({ "vitest.mjs": recoveryRunner("recovered") });
  const capture = await captureBaseline(repo, { test: TEST_CMD }, { priors: { test: prior } });
  return capture.warnings ?? [];
}

type JournalRow = { event: string; data: Record<string, unknown>; ts?: unknown; taskId?: string };

function seedRun(rows: JournalRow[]) {
  const cwd = makeRepo();
  const graph = validateGraph({ version: 1, spec: { source: "native", paths: ["spec.md"], hash: "row-570" }, tasks: [T("T1")] });
  saveGraph(cwd, graph);
  const all = [{ event: "run-start", data: { graphDefinitionHash: graphDefinitionHash(graph), pid: 999999 } }, ...rows];
  const dir = join(cwd, stateDirName(cwd), "runs", RUN_ID);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "journal.jsonl"), all.map((row, i) =>
    JSON.stringify({ ts: new Date(Date.UTC(2026, 10, 30, 1, 0, i)).toISOString(), ...row })).join("\n") + "\n");
  return cwd;
}

const recordedWarning = {
  kind: "degraded-capture", commands: ["test"], reason: "baseline recovered", durationMs: 9000, referenceMs: null,
  rerunFiles: 1, droppedFiles: 0, firstPassStrandedFiles: null,
};
const warningRow = (data: Record<string, unknown>): JournalRow => ({ event: "baseline-warning", data });
const degradedLines = (output: string) => output.split("\n").filter(line => line.includes("baseline degraded:"));
const readSnapshot = async (cwd: string) => StatusSnapshotSchema.parse(JSON.parse(await status([RUN_ID, "--json"], cwd)));

describe("row 570 degraded baseline capture", () => {
  test("a capture that reran or stranded files or took twice a comparable reference returns one degraded capture warning with its figures", async () => {
    const recovered = await captureBaseline(makeRepo({ "vitest.mjs": recoveryRunner("recovered") }), { test: TEST_CMD });
    expect(recovered.commands.test).toMatchObject({ exitCode: 0, recovery: recoveryCounts });
    expect(recovered.warnings).toEqual([expect.objectContaining({
      kind: "degraded-capture", commands: ["test"], durationMs: recovered.commands.test!.durationMs, referenceMs: null, ...recoveryCounts,
    })]);

    const stranded = await captureBaseline(makeRepo({ "vitest.mjs": recoveryRunner("stranded") }), { test: TEST_CMD });
    const strandedCounts = { rerunFiles: 0, droppedFiles: 1, firstPassStrandedFiles: 1 };
    expect(stranded.commands.test).toMatchObject({ infra: true, invalidCause: "infra", recovery: strandedCounts });
    expect(stranded.warnings).toEqual([expect.objectContaining({
      kind: "degraded-capture", commands: ["test"], durationMs: stranded.commands.test!.durationMs, referenceMs: null, ...strandedCounts,
    })]);

    const command = "sleep 0.05";
    const cwd = makeRepo();
    const first = await captureBaseline(cwd, { build: command });
    expect(first.warnings ?? []).toEqual([]);
    const prior = first.commands.build!;
    const slow = await captureBaseline(cwd, { build: command }, { priors: { build: { ...prior, durationMs: 1 } } });
    expect(slow.warnings).toEqual([expect.objectContaining({
      kind: "degraded-capture", commands: ["build"], durationMs: slow.commands.build!.durationMs,
      referenceMs: 1, rerunFiles: 0, droppedFiles: 0, firstPassStrandedFiles: null,
    })]);
    expect(slow.commands.build!.durationMs).toBeGreaterThanOrEqual(2);
    const calm = await captureBaseline(cwd, { build: command }, { priors: { build: { ...prior, durationMs: 3_600_000 } } });
    expect(calm.warnings ?? []).toEqual([]);
  });

  test("a capture whose prior measurement is for another capacity or records no command identity reports its reference as unknown", async () => {
    const prior = reference();
    expect(await captureWithPrior(prior)).toEqual([expect.objectContaining({ referenceMs: 1 })]);
    const others = [{ ...prior, capacity: { ...prior.capacity!, forkCap: prior.capacity!.forkCap + 1 } }, { ...prior, commandIdentity: undefined }];
    for (const other of others) {
      expect(await captureWithPrior(other)).toEqual([expect.objectContaining({
        referenceMs: null, reason: expect.stringContaining("unknown reference"),
      })]);
    }
  });

  const invalidReferences: [string, Partial<BaselineCommand>][] = [
    ["absent exit code", { exitCode: undefined }],
    ["fractional exit code", { exitCode: 0.5 }],
    ["negative exit code", { exitCode: -1 }],
    ["exit code above 255", { exitCode: 256 }],
    ["non-finite exit code read from JSON", { exitCode: JSON.parse("1e400") }],
    ["missing command", { missingCommand: true }],
    ["infra flag", { infra: true }],
    ["invalid cause", { invalidCause: "ceiling-kill" }],
    ["partial flag", { partial: true }],
    ["invalidating lines", { invalidatingLines: ["spawn EAGAIN"] }],
    ["other command", { commandIdentity: "other-command" }],
    ["absent prior capacity", { capacity: undefined }],
    ["different core count", { capacity: { ...git.resolvedCapacity(), cores: git.resolvedCapacity().cores + 1 } }],
    ["absent duration", { durationMs: undefined }],
    ["zero duration", { durationMs: 0 }],
    ["negative duration", { durationMs: -1 }],
    ["non-finite duration", { durationMs: Infinity }],
  ];
  test.each(invalidReferences)("a recovery reports an unknown reference for a prior with %s", async (_name, change) => {
    expect(await captureWithPrior({ ...reference(), ...change })).toEqual([expect.objectContaining({
      referenceMs: null, reason: expect.stringContaining("unknown reference"), ...recoveryCounts,
    })]);
  });

  test("a recovery reports an unknown reference when the current command has no recorded capacity", async () => {
    const shell = git.sh;
    const withoutCapacity = vi.spyOn(git, "sh").mockImplementation(async (...args) => ({
      ...await shell(...args), capacity: undefined,
    }));
    try {
      expect(await captureWithPrior(reference())).toEqual([expect.objectContaining({ referenceMs: null, ...recoveryCounts })]);
    } finally {
      withoutCapacity.mockRestore();
    }
  });

  test("installing a missing build command does not create a slowdown warning against its persisted failed launch", async () => {
    const cwd = makeRepo();
    const commands = { build: "./fixture-build" };
    const absent = await captureBaseline(cwd, commands);
    expect(absent.commands.build).toMatchObject({ missingCommand: true, exitCode: 127 });
    const prior = JSON.parse(JSON.stringify({ ...absent.commands.build, durationMs: 1 }));
    writeFileSync(join(cwd, "fixture-build"), "#!/bin/sh\nsleep 0.05\n", { mode: 0o755 });
    const available = await captureBaseline(cwd, commands, { priors: { build: prior } });
    expect(available.commands.build?.exitCode).toBe(0);
    expect(available.warnings ?? []).toEqual([]);
  });

  test("a capture after a signal kill does not create a slowdown warning against the persisted synthetic exit code", async () => {
    const cwd = makeRepo({ "run.sh": 'kill -KILL "$$"\n' });
    const commands = { build: "source ./run.sh" };
    const killed = await captureBaseline(cwd, commands);
    expect(killed.evidenceReceipts?.build?.termination).toMatchObject({ kind: "signal", signal: "SIGKILL" });
    expect(killed.commands.build?.exitCode).toBe(1);
    const prior = JSON.parse(JSON.stringify({ ...killed.commands.build, durationMs: 1 }));
    writeFileSync(join(cwd, "run.sh"), "sleep 0.05\n");
    const clean = await captureBaseline(cwd, commands, { priors: { build: prior } });
    expect(clean.commands.build?.exitCode).toBe(0);
    expect(clean.warnings ?? []).toEqual([]);

    // The captured signal marker also makes the reference unknown when a recovery still warns.
    const rerun = await captureWithPrior({ ...prior, commandIdentity: reference().commandIdentity });
    expect(rerun).toEqual([expect.objectContaining({ referenceMs: null, ...recoveryCounts })]);
  });

  test("status prints the degraded baseline line from the daemon's journaled row beside a newer unrelated warning and nothing for a clean capture", async () => {
    for (const mode of ["recovered", "clean"] as const) {
      const { repo, fake } = setupRepo(
        [T("T1", { humanGate: true, acceptance: [{ oracle: "command", command: "true" }] })],
        { tasks: {} },
        `gates: { test: ${JSON.stringify(TEST_CMD)} }\n`,
      );
      writeFileSync(join(repo, "vitest.mjs"), recoveryRunner(mode));
      await runDaemon(repo, { adapters: [fake], runId: RUN_ID, approvalWindowMs: 0 });

      const warnings = Journal.open(repo, RUN_ID).read().filter(row => row.event === "baseline-warning");
      const lines = degradedLines(await status([RUN_ID], repo));
      if (mode === "recovered") {
        expect(warnings.map(row => row.data.kind)).toEqual(["degraded-capture", "vacuous-oracle"]);
        expect(lines).toEqual([expect.stringMatching(/^  baseline degraded: test took .+ · reference unknown · rerun 1 · dropped 1 · stranded 0$/u)]);
      } else {
        expect(warnings.map(row => row.data.kind)).toEqual(["vacuous-oracle"]);
        expect(lines).toEqual([]);
      }
    }
  }, 60_000);

  test("the status snapshot carries the degraded capture field and validates against the shipped schema", async () => {
    const cwd = seedRun([warningRow(recordedWarning), warningRow({ kind: "vacuous-oracle", reason: "already passes" })]);
    const snapshot = await readSnapshot(cwd);
    expect(snapshot.degradedCapture).toMatchObject({ command: "test", durationMs: 9000, referenceMs: null,
      rerunFiles: 1, droppedFiles: 0, firstPassStrandedFiles: null, line: expect.stringContaining("stranded unknown") });
    const shipped = JSON.parse(readFileSync(join(import.meta.dirname, "../../schema/status.schema.json"), "utf8"));
    const expected = z.toJSONSchema(StatusSnapshotSchema, { io: "input", unrepresentable: "any" });
    expect(shipped).toEqual({ ...expected, $comment: shipped.$comment });
    expect(shipped.properties.degradedCapture).toBeDefined();
    expect(shipped.required).not.toContain("degradedCapture");
    expect((await readSnapshot(seedRun([]))).degradedCapture).toBeUndefined();
  });

  const malformedWarnings: [string, Partial<JournalRow>][] = [
    ...(["rerunFiles", "droppedFiles", "firstPassStrandedFiles"] as const).flatMap(
      field => [Number.MAX_SAFE_INTEGER + 1, -1, 0.5].map((value): [string, Partial<JournalRow>] =>
        [`${field} = ${value}`, { data: { [field]: value } }]),
    ),
    ["missing timestamp", { ts: undefined }],
    ["invalid timestamp", { ts: "not-a-timestamp" }],
    ["invalid calendar date", { ts: "2026-02-30T00:00:00Z" }],
    ["timestamp that cannot be coerced to a string", { ts: { toString: null } }],
    ["invalid timestamp on a row carrying a task id", { ts: "not-a-timestamp", taskId: "T1" }],
    ["missing required count", { data: { rerunFiles: undefined } }],
    ["null required count", { data: { droppedFiles: null } }],
    ["negative duration", { data: { durationMs: -1 } }],
    ["zero reference", { data: { referenceMs: 0 } }],
  ];
  test.each(malformedWarnings)("text and JSON status use the newest valid degraded row despite a newer row with %s", async (_name, change) => {
    const older = warningRow({ ...recordedWarning, commands: ["older"] });
    const newestValid = warningRow(recordedWarning);
    const newest = {
      ...warningRow(recordedWarning), ...change,
      data: { ...recordedWarning, commands: ["malformed"], ...change.data },
    };
    const cwd = seedRun([older, newestValid, newest]);
    const line = "baseline degraded: test took 9s · reference unknown · rerun 1 · dropped 0 · stranded unknown";
    const lines = degradedLines(await status([RUN_ID], cwd));
    const snapshot = await readSnapshot(cwd);
    expect(lines).toEqual([`  ${line}`]);
    expect(snapshot.degradedCapture).toEqual({
      at: "2026-11-30T01:00:02.000Z", command: "test", durationMs: 9000, referenceMs: null,
      rerunFiles: 1, droppedFiles: 0, firstPassStrandedFiles: null, line,
    });
  });
});
