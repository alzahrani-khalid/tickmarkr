import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { shq } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import type { BaselineFileDuration } from "../../src/gates/baseline.js";
import { getVerdictStore } from "../../src/gates/cache.js";
import { SeatLaunchError } from "../../src/gates/llm.js";
import { runGates } from "../../src/gates/run-gates.js";
import type { GateResult } from "../../src/gates/types.js";
import { validateGraph } from "../../src/graph/schema.js";
import { resetSpawnForTests, resolvedCapacity, setSpawnForTests } from "../../src/run/git.js";
import { makeRepo, makeTestTempDir, T } from "../helpers/tmprepo.js";

const required = "tests/required.test.ts";
const removed = "tests/removed.test.ts";
const covering = "tests/covering.test.ts";
const ignored = "tests/ignored.test.ts";
const screenTask = (command = "true", needsJudge = false) => validateGraph({ version: 1,
  spec: { source: "native", paths: ["spec.md"], hash: "screens" },
  tasks: [T("T1", { files: ["**"], acceptance: [{ oracle: "command", command }, ...(needsJudge ? ["candidate satisfies the criterion"] : [])],
    gates: ["build", "test", "lint", "evidence", "scope", "acceptance"] })] }).tasks[0]!;

type Row = "measured" | "added" | "changed" | "red" | "capacity" | "deleted" | "deleted with covering"
  | "some deleted" | "untracked" | "unsupported path" | "unsupported command" | "compound command" | "no sample"
  | "rerun red" | "covering red" | "full red" | "rerun killed" | "covering killed" | "covering dirties" | "covering litter" | "full dirties";

const KILL = 'echo "runner killed: SIGKILL"; exit 137';
const DIRTY = "echo '// dirt' >> tests/required.test.ts";
const RUNNER: Partial<Record<Row, string>> = {
  "rerun red": 'case "$*" in *required*) exit 1;; esac\n',
  "covering red": 'case "$*" in *covering*) exit 1;; esac\n',
  "full red": '[ "$#" -ne 0 ]\n',
  "rerun killed": `case "$*" in "${required}") ${KILL};; esac\n`,
  "covering killed": `case "$*" in *covering*) ${KILL};; esac\n`,
  "covering dirties": `case "$*" in *covering*) ${DIRTY};; esac\n`,
  "covering litter": 'case "$*" in *covering*) touch litter.txt;; esac\n',
  "full dirties": `[ "$#" -eq 0 ] && ${DIRTY}\nexit 0\n`,
};

class RefusingJudge extends FakeAdapter {
  override headlessCommand(): string {
    throw new SeatLaunchError(this.id, new Error("fixture judge refused to launch"));
  }
}

function fixture(row: Row) {
  const adding = row === "added" || row === "deleted with covering";
  const repo = makeRepo({
    [required]: "// prior failure\n", [removed]: "// another prior failure\n",
    ...(adding ? {} : { [covering]: "// baseline version\n" }),
    ".gitignore": `calls\n${ignored}\n`,
    // The fault rows fail, kill or dirty the payload they name; every other payload stays green.
    "run.sh": 'echo "run $*" >> calls\n' + (RUNNER[row] ?? ""),
    "full.sh": "echo 'run ' >> calls\n",
  });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const baseRef = git("rev-parse", "HEAD");
  const requiredFiles = [required];
  if (row === "deleted" || row === "deleted with covering" || row === "some deleted") {
    rmSync(join(repo, removed));
    requiredFiles.push(removed);
    if (row !== "some deleted") rmSync(join(repo, required));
  }
  if (row === "untracked") {
    writeFileSync(join(repo, ignored), "// present but never tracked\n");
    requiredFiles.push(ignored);
  }
  if (row === "unsupported path") requiredFiles.push("run.sh");
  // The diff reaches the required file as well. It belongs only to the first leg's price.
  if (row === "added") writeFileSync(join(repo, required), "// repaired failure\n");
  if (row !== "deleted") writeFileSync(join(repo, covering), "// candidate version\n");
  git("add", "-A");
  git("commit", "--no-gpg-sign", "-m", "candidate");
  const durations: BaselineFileDuration[] = row === "no sample" ? [{ file: required, durationMs: 0 }] : [
    { file: required, durationMs: 900 },
    ...Array.from({ length: 9 }, (_, i) => ({ file: `tests/bg${i}.test.ts`, durationMs: i + 1 })),
  ];
  if (row === "measured" || row === "red" || / (red|killed|dirties)$/.test(row)) durations.push({ file: covering, durationMs: 3, ...(row === "red" ? { failed: true } : {}) });
  const capacity = resolvedCapacity();
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.judge.adapter = "fake";
  const script = join(makeTestTempDir("screen-adapter-"), "script.json");
  writeFileSync(script, JSON.stringify({ tasks: {} }));
  return async (repair: boolean, pass = true, stateDir = makeTestTempDir("screen-state-"),
    semantic: "green" | "red" | "dirty" | "cancel" = "green") => {
    writeFileSync(join(repo, "calls"), "");
    const ends: string[] = [];
    const rows: GateResult[] = [];
    const cmd = row === "unsupported command" ? "sh full.sh" : row === "compound command" ? "true && sh run.sh" : "sh run.sh";
    const task = screenTask(semantic === "red" ? "false" : semantic === "dirty" ? `echo dirt >> ${shq(required)}` : "true",
      semantic === "cancel");
    const { results } = await runGates(task, {
      cfg, result: { ok: true, summary: "candidate", deviations: [], raw: "" },
      adapters: [semantic === "cancel" ? new RefusingJudge(script) : new FakeAdapter(script)], channels: [],
      author: { adapter: "fake", model: "fake-1", tier: "frontier", channel: "sub" },
      worktree: repo, baseRef, stateDir, commands: { test: cmd },
      baseline: { commands: { test: { exitCode: row === "red" ? 1 : 0, fingerprints: [], fileOutcomes: true, fileDurations: durations,
        capacity: row === "capacity" ? { ...capacity, forkCap: capacity.forkCap + 1 } : capacity } } },
      selectTests: true, requiredRepairTests: repair ? requiredFiles : [], selectionReason: repair ? "known-failing-files" : "no-test-failure",
      onGate: event => {
        if (event.phase === "end") {
          ends.push(event.gate);
          if (event.gate === "test") rows.push(event.result);
        }
      },
    });
    const verdict = results.find(r => r.gate === "test");
    if (semantic === "green") {
      expect(verdict?.pass, JSON.stringify(results)).toBe(pass);
      expect(rows.at(-1)).toEqual(verdict);
    }
    return { results, ends, calls: readFileSync(join(repo, "calls"), "utf8").split("\n").filter(Boolean).map(s => s.slice(3).trim()),
      decision: verdict?.meta?.selectionDecision, rows };
  };
}

test("a covering screen holding a test file the task added prices it at the baseline's ninetieth percentile and admits it under the existing bounds", async () => {
  const { calls, decision, rows } = await fixture("added")(true);
  expect(decision).toMatchObject({ scope: "selected", knownFailing: { files: [required], price: {
    prices: [{ file: required, basis: "measured", durationMs: 900 }] } },
    covering: { files: [covering], price: { admitted: true, percentileMs: 9, denominatorMs: 945, estimatedMs: 9,
      costRatio: 9 / 945, prices: [{ file: covering, basis: "unmeasured", durationMs: 9 }] } } });
  expect(calls).toEqual([required, [covering, required].join(" "), ""]);
  expect(rows).toHaveLength(3);
  expect(rows[2]?.meta?.fullSuite).toBe(true);
});

test("the screen admission closed table answers each of its cells as the table states, including a mix of deleted or surviving required files", async () => {
  const union = [covering, required];
  const table: [Row, string[], string, number?][] = [
    ["measured", union, "diagnostic-admitted", 3],
    ["added", union, "diagnostic-admitted", 9],
    ["changed", union, "diagnostic-admitted", 9],
    ["red", union, "diagnostic-admitted", 9],
    ["capacity", [required], "diagnostic-capacity-mismatch"],
    ["deleted", [], "no-covering-tests"],
    ["deleted with covering", [covering], "diagnostic-admitted", 9],
    ["some deleted", union, "diagnostic-admitted", 9],
    ["untracked", [], "required-repair-test-unavailable"],
    ["unsupported path", [], "required-repair-test-unavailable"],
    ["unsupported command", [], "unsupported-test-command"],
    ["compound command", [], "unsupported-test-command"],
    ["no sample", [required], "diagnostic-unknown-cost"],
  ];
  for (const [row, selected, reason, estimate] of table) {
    const run = fixture(row);
    const fresh = await run(false);
    expect(fresh.calls, row).toEqual([""]);
    expect(fresh.decision, row).toMatchObject({ scope: "full", reason: "no-required-repair-tests" });
    const repair = await run(true);
    // Row 561: the surviving known failing files rerun alone first; the union runs only when covering adds a file.
    const legs = [...(selected.includes(required) ? [required] : []), ...(selected.some(f => f !== required) ? [selected.join(" ")] : [])];
    expect(repair.calls, row).toEqual([...legs, ""]);
    if (selected.length || row === "deleted") {
      const survivors = selected.includes(required) ? [required] : [];
      expect(repair.decision, row).toMatchObject({
        knownFailing: { files: survivors, removedFiles: row.includes("deleted") ? (survivors.length ? [removed] : [removed, required]) : [] },
        covering: { reason, ...(estimate !== undefined ? { price: { estimatedMs: estimate } } : {}) },
      });
    } else expect(repair.decision, row).toMatchObject({ scope: "full", reason });
  }
}, 90_000);

test("a fresh round runs no screen of either kind before its one full verification job", async () => {
  const { ends, rows, calls, decision } = await fixture("measured")(false);
  expect(ends.filter(g => g === "test" || g === "acceptance")).toEqual(["acceptance", "test"]);
  expect(calls).toEqual([""]);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.meta?.selectedTests).toBeUndefined();
  expect(decision).toMatchObject({ scope: "full", requiredFiles: [] });
});

test("a repair round whose attributed failing file is red again ends before semantics on that file's rerun whatever its cost while a green rerun leaves the full job to publish test", async () => {
  // The known failing file accounts for about 95% of baseline time and reruns anyway.
  const red = await fixture("rerun red")(true, false);
  expect(red.calls).toEqual([required]);
  expect(red.ends).not.toContain("acceptance");
  expect(red.rows).toHaveLength(1);
  expect(red.rows[0]?.meta?.fullSuite).toBeUndefined();
  expect(red.rows[0]?.meta?.selectedTests).toEqual([required]);
  expect(red.decision).toMatchObject({ scope: "selected", reason: "known-failing-rerun", requiredFiles: [required],
    knownFailing: { files: [required], price: { reason: "diagnostic-cost-ratio" } } });
  // Green, the rerun publishes its own selected row; semantics follow and only the full job publishes test.
  const green = await fixture("capacity")(true);
  expect(green.calls).toEqual([required, ""]);
  expect(green.ends.filter(g => g === "test" || g === "acceptance")).toEqual(["test", "acceptance", "test"]);
  expect(green.rows.map(r => [r.pass, r.meta?.fullSuite])).toEqual([[true, undefined], [true, true]]);
  expect(green.results.filter(r => r.gate === "test")).toEqual([green.rows[1]]);
});

test("a round whose second leg ran returns one test result carrying that leg's selected files while each executed leg publishes its own row", async () => {
  const union = [covering, required];
  const green = await fixture("measured")(true);
  expect(green.calls).toEqual([required, union.join(" "), ""]);
  expect(green.rows.map(r => [r.meta?.selectedTests, (r.meta?.selectionDecision as { reason?: string } | undefined)?.reason, r.meta?.fullSuite]))
    .toEqual([[[required], "known-failing-rerun", undefined], [union, "diagnostic-admitted", undefined], [union, "diagnostic-admitted", true]]);
  expect(green.rows[0]?.meta?.selectionDecision).toMatchObject({ requiredFiles: [required] });
  expect(green.results.filter(r => r.gate === "test")).toEqual([green.rows[2]]);
  // The union leg red ends the round: its row is the one test result, the earlier green leg's row only published.
  const red = await fixture("covering red")(true, false);
  expect(red.calls).toEqual([required, union.join(" ")]);
  expect(red.ends).not.toContain("acceptance");
  expect(red.rows.map(r => [r.pass, r.meta?.selectedTests])).toEqual([[true, [required]], [false, union]]);
  expect(red.results.filter(r => r.gate === "test")).toEqual([red.rows[1]]);

  const fullRed = await fixture("full red")(true, false);
  expect(fullRed.calls).toEqual([required, union.join(" "), ""]);
  expect(fullRed.rows.map(r => [r.pass, r.meta?.selectedTests, r.meta?.fullSuite]))
    .toEqual([[true, [required], undefined], [true, union, undefined], [false, union, true]]);
  expect(fullRed.results.filter(r => r.gate === "test")).toEqual([fullRed.rows[2]]);
  for (const round of [green, fullRed]) {
    const receipts = round.rows.map(r => r.evidenceReceipt?.invocationId);
    expect(receipts.every(Boolean)).toBe(true);
    expect(new Set(receipts).size).toBe(3);
    expect(round.rows[2]?.evidenceReceipts?.map(r => r.invocationId)).toEqual([receipts[2]]);
  }
});

test("an inconclusive leg is still the round's executed selection: the full row carries leg one's files when leg one was killed and the union's when the union was", async () => {
  const union = [covering, required];
  // Leg one killed: no covering leg runs, and the full row names the files that did run.
  const one = await fixture("rerun killed")(true);
  expect(one.calls).toEqual([required, ""]);
  expect(one.rows.map(r => [r.meta?.skipped, r.meta?.selectedTests, r.meta?.fullSuite])).toEqual([[true, [required], undefined], [undefined, [required], true]]);
  expect(one.decision).toMatchObject({ scope: "full", reason: "diagnostic-inconclusive" });
  expect(one.results.filter(r => r.gate === "test")).toEqual([one.rows[1]]);
  // Leg one green, the union killed: the full row names the union, not leg one.
  const two = await fixture("covering killed")(true);
  expect(two.calls).toEqual([required, union.join(" "), ""]);
  expect(two.rows.map(r => [r.meta?.skipped, r.meta?.selectedTests, r.meta?.fullSuite]))
    .toEqual([[undefined, [required], undefined], [true, union, undefined], [undefined, union, true]]);
  expect(two.results.filter(r => r.gate === "test")).toEqual([two.rows[2]]);
});

test("a dirty-tree refusal after a selected leg or after the full job keeps the files that ran", async () => {
  const union = [covering, required];
  const leg = await fixture("covering dirties")(true, false);
  expect(leg.calls).toEqual([required, union.join(" ")]);
  expect(leg.rows.at(-1)?.meta).toMatchObject({ dirtyWorktree: true, selectedTests: union });
  expect(leg.results.filter(r => r.gate === "test")).toEqual([leg.rows.at(-1)]);
  const full = await fixture("full dirties")(true, false);
  expect(full.calls).toEqual([required, union.join(" "), ""]);
  expect(full.rows.at(-1)?.meta).toMatchObject({ dirtyWorktree: true, fullSuite: true, selectedTests: union });
  expect(full.results.filter(r => r.gate === "test")).toEqual([full.rows.at(-1)]);

  const litter = await fixture("covering litter")(true, false);
  expect(litter.calls).toEqual([required, union.join(" ")]);
  expect(litter.rows).toHaveLength(2);
  expect(litter.rows[1]?.meta).toMatchObject({ dirtyWorktree: true, infra: true, selectedTests: union });
  expect(litter.results.filter(r => r.gate === "test")).toEqual([litter.rows[1]]);
  expect(litter.results.find(r => r.gate === "acceptance")?.meta).toMatchObject({ gateOwed: "acceptance" });
});

test("repair round early exits project the last launched selection and publish only executed legs and owed or refused proof", async () => {
  const union = [covering, required];
  for (const [kind, legs] of [
    ["unsupported command", []],
    ["capacity", [[required]]],
    ["measured", [[required], union]],
    ["rerun killed", [[required]]],
    ["covering killed", [[required], union]],
  ] as const) {
    for (const exit of ["red", "dirty", "cancel"] as const) {
      const label = `${kind}, ${exit}`;
      const round = await fixture(kind)(true, false, undefined, exit);
      const result = round.results.filter(r => r.gate === "test");
      expect(round.calls, label).toEqual(legs.map(files => files.join(" ")));
      expect(round.results.find(r => r.gate === "acceptance")?.pass, label).toBe(exit === "dirty");
      expect.soft(result, label).toHaveLength(1);
      expect.soft(result[0]?.meta?.selectedTests, label).toEqual(legs.at(-1));
      expect(result[0]?.meta?.fullSuite, label).toBeUndefined();
      expect(round.rows.slice(0, legs.length).map(r => r.meta?.selectedTests), label).toEqual(legs);
      expect(round.rows.slice(0, legs.length).every(r => r.evidenceReceipt), label).toBe(true);
      if (exit === "red") {
        expect(round.rows, label).toHaveLength(legs.length);
        if (kind.endsWith("killed") || !legs.length) {
          expect.soft(result[0], label).toMatchObject({ pass: false, meta: { skipped: true } });
        } else expect(result[0], label).toEqual(round.rows.at(-1));
      } else {
        expect(round.rows, label).toHaveLength(legs.length + 1);
        expect(round.rows.at(-1), label).toEqual(result[0]);
        expect(result[0]?.evidenceReceipt, label).toBeUndefined();
        if (exit === "dirty") expect(result[0]?.meta, label).toMatchObject({ dirtyWorktree: true });
        else {
          expect(round.results.find(r => r.gate === "acceptance")?.meta, label).toMatchObject({ cause: "seat-launch-failed" });
          expect(result[0]?.meta, label).toMatchObject({ skipped: true, infra: true, testOwed: true });
        }
      }
    }
  }
}, 90_000);

test("a selected payload that fails to launch contributes no row and no selected files to the returned full proof", async () => {
  const union = [covering, required];
  for (const [refuse, ran] of [[[required], []], [union, [required]]] as const) {
    const refusedCommand = `sh run.sh ${refuse.map(shq).join(" ")}`;
    let refusals = 0;
    setSpawnForTests(((...args: Parameters<typeof spawn>) => {
      if (args[1]?.at(-1) === refusedCommand) {
        refusals++;
        throw Object.assign(new Error("fixture could not start selected payload"), { code: "EACCES" });
      }
      return spawn(...args);
    }) as typeof spawn);
    try {
      const round = await fixture("measured")(true);
      const selected = ran.length ? ran : undefined;
      expect(refusals).toBe(1);
      expect(round.calls).toEqual([...ran, ""]);
      expect(round.rows.map(r => r.meta?.selectedTests)).toEqual(ran.length ? [selected, selected] : [undefined]);
      expect(round.results.filter(r => r.gate === "test")).toEqual([round.rows.at(-1)]);
      expect(round.rows.at(-1)?.evidenceReceipt?.termination).toMatchObject({ kind: "exit", exitCode: 0 });
    } finally {
      resetSpawnForTests();
    }
  }
});

test("reused selected verdicts keep their original receipts and leave the projection to the last leg launched this round", async () => {
  const run = fixture("measured");
  const union = [covering, required];
  // One state directory: the first round's verdicts are in the store the second round reads.
  const state = makeTestTempDir("screen-state-");
  const red = await run(true, true, state, "red");
  expect(red.calls).toEqual([required, union.join(" ")]);
  expect(red.results.find(r => r.gate === "acceptance")?.pass).toBe(false);

  const cached = await run(true, true, state, "red");
  expect(cached.calls).toEqual([]);
  expect(cached.rows.map(r => r.meta?.reused)).toEqual([true, true]);
  expect(cached.rows.map(r => r.evidenceReceipt)).toEqual(red.rows.map(r => r.evidenceReceipt));
  const projected = cached.results.filter(r => r.gate === "test");
  expect(projected).toEqual([expect.objectContaining({ meta: expect.objectContaining({ skipped: true }) })]);
  expect(projected[0]?.meta?.selectedTests).toBeUndefined();

  // Evict leg one's verdict so it runs again while leg two still has an exact cache hit.
  expect(getVerdictStore(state).evictOldest(1)).toBe(1);
  const next = await run(true, true, state);
  expect(next.calls).toEqual([required, ""]);
  expect(next.rows.map(r => [r.meta?.selectedTests, r.meta?.reused, r.meta?.fullSuite]))
    .toEqual([[[required], undefined, undefined], [union, true, undefined], [[required], undefined, true]]);
  expect(next.results.filter(r => r.gate === "test")).toEqual([next.rows[2]]);
  expect(next.rows[2]?.evidenceReceipt?.invocationId).not.toBe(next.rows[1]?.evidenceReceipt?.invocationId);

  const fail = fixture("covering red");
  const failedState = makeTestTempDir("screen-state-");
  const first = await fail(true, false, failedState);
  const second = await fail(true, false, failedState, "red");
  expect(second.calls).toEqual([]);
  expect(second.ends).not.toContain("acceptance");
  expect(second.rows.map(r => r.meta?.reused)).toEqual([true, true]);
  const testResults = second.results.filter(r => r.gate === "test");
  expect(testResults).toHaveLength(1);
  expect(testResults[0]).toMatchObject({ pass: false, evidenceReceipt: first.rows[1]?.evidenceReceipt, meta: { reused: true } });
  expect(testResults[0]?.meta?.selectedTests).toBeUndefined();
});

test("a vitest leg launches only when the runner lists exactly its files, so an overlapping name or a configured filter never runs an unrelated file", async () => {
  const repo = makeRepo({
    "package.json": JSON.stringify({ type: "module" }),
    ".gitignore": "node_modules\n",
    [required]: 'test("required", () => expect(1).toBe(1));\n',
    "tests/required.test.tsx": 'test("sibling", () => expect(1).toBe(1));\n',
    "tests/extra.test.ts": 'test("extra", () => expect(1).toBe(1));\n',
  });
  symlinkSync(join(process.cwd(), "node_modules"), join(repo, "node_modules"), "dir");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const baseRef = git("rev-parse", "HEAD");
  writeFileSync(join(repo, required), 'test("required", () => expect(2).toBe(2));\n');
  git("commit", "--no-gpg-sign", "-am", "candidate");
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.judge.adapter = "fake";
  const script = join(makeTestTempDir("screen-adapter-"), "script.json");
  writeFileSync(script, JSON.stringify({ tasks: {} }));
  const round = async (cmd: string, base = baseRef) => {
    const rows: GateResult[] = [];
    const { results } = await runGates(screenTask(), {
      cfg, result: { ok: true, summary: "candidate", deviations: [], raw: "" },
      adapters: [new FakeAdapter(script)], channels: [], author: { adapter: "fake", model: "fake-1", tier: "frontier", channel: "sub" },
      worktree: repo, baseRef: base, stateDir: makeTestTempDir("screen-state-"), commands: { test: cmd },
      baseline: { commands: { test: { exitCode: 0, fingerprints: [], fileOutcomes: true,
        fileDurations: [{ file: required, durationMs: 9 }, { file: "tests/extra.test.ts", durationMs: 1 }],
        capacity: resolvedCapacity() } } },
      selectTests: true, requiredRepairTests: [required], selectionReason: "known-failing-files",
      onGate: event => { if (event.phase === "end" && event.gate === "test") rows.push(event.result); },
    });
    return { rows, verdict: results.find(r => r.gate === "test")! };
  };
  // tests/required.test.ts is a substring of tests/required.test.tsx: the leg would collect both, so it never launches.
  const overlap = await round("vitest run --globals");
  expect(overlap.rows).toHaveLength(1);
  expect(overlap.rows[0]?.meta?.selectedTests).toBeUndefined();
  expect(overlap.verdict.meta?.selectionDecision).toMatchObject({ scope: "full", reason: "selected-manifest-mismatch" });
  // A configured filter already selects another file: the appended filter would collect both.
  const filtered = await round("vitest run --globals tests/extra.test.ts");
  expect(filtered.rows).toHaveLength(1);
  expect(filtered.verdict.meta?.selectionDecision).toMatchObject({ scope: "full", reason: "selected-manifest-mismatch" });
  // The control: once the sibling is gone the leg lists exactly the required file and runs it first.
  git("rm", "-q", "tests/required.test.tsx");
  git("commit", "--no-gpg-sign", "-m", "drop sibling");
  const exact = await round("vitest run --globals");
  expect(exact.rows.map(r => [r.meta?.selectedTests, r.meta?.fullSuite])).toEqual([[[required], undefined], [[required], true]]);
  expect(exact.verdict.pass, exact.verdict.details).toBe(true);
  expect(exact.rows[0]?.meta?.manifest).toEqual([required]);
  expect(exact.verdict.meta?.manifest).toEqual(["tests/extra.test.ts", required]);
  expect(exact.verdict.evidenceReceipt?.invocationId).not.toBe(exact.rows[0]?.evidenceReceipt?.invocationId);
  expect(exact.verdict.evidenceReceipts?.map(r => r.invocationId)).toEqual([
    `${exact.verdict.evidenceReceipt?.invocationId}-listing`, exact.verdict.evidenceReceipt?.invocationId,
  ]);

  // The known file can launch, but the covering leg's configured exclusion leaves it unrun.
  const clean = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "tests/extra.test.ts"), 'test("extra", () => expect(2).toBe(2));\n');
  git("commit", "--no-gpg-sign", "-am", "change covering test");
  const excluded = await round("vitest run --globals --exclude=tests/extra.test.ts", clean);
  expect(excluded.verdict.meta?.selectionDecision).toMatchObject({ covering: { files: ["tests/extra.test.ts"], price: { admitted: true } } });
  expect(excluded.rows.map(r => [r.meta?.selectedTests, r.meta?.fullSuite])).toEqual([[[required], undefined], [[required], true]]);
  expect(excluded.verdict.meta?.manifest).toEqual([required]);
  expect(excluded.verdict.pass, excluded.verdict.details).toBe(true);
}, 120_000);


interface RecordedRound {
  run: string; task: string; attempt: number;
  recorded: { pass: boolean; selectionDecision: { scope: string; reason: string; requiredFiles: string[] } };
  addedTests: string[]; failingFiles: string[];
}
interface RecordedRefusals {
  baselines: Record<string, { fileDurations: BaselineFileDuration[] }>;
  rounds: RecordedRound[];
}

test("replayed from a committed fixture of the six recorded refusals the known-failing rerun runs in every one and ends the two repeated reds before semantics", async () => {
  const recorded = JSON.parse(readFileSync(join(import.meta.dirname, "../fixtures/screen-admission/recorded-refusals.json"), "utf8")) as RecordedRefusals;
  expect(recorded.rounds.map(r => `${r.run.slice(-4)} ${r.task} a${r.attempt}`))
    .toEqual(["7546 T1 a1", "7546 T3 a3", "8044 T5 a1", "8044 T7 a1", "8044 T7 a2", "8310 T9 a1"]);
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.judge.adapter = "fake";
  const script = join(makeTestTempDir("screen-adapter-"), "script.json");
  writeFileSync(script, JSON.stringify({ tasks: {} }));
  let reds = 0;
  for (const round of recorded.rounds) {
    const label = `${round.run} ${round.task} a${round.attempt}`;
    const durations = recorded.baselines[round.run]!.fileDurations;
    const required = [...round.recorded.selectionDecision.requiredFiles].sort();
    // The base refusal: every required file was measured in its baseline; only the task's added tests were not.
    expect(round.recorded.selectionDecision, label).toMatchObject({ scope: "full", reason: "diagnostic-unknown-cost" });
    for (const file of required) expect(durations.some(d => d.file === file && d.durationMs > 0), `${label} ${file}`).toBe(true);
    for (const file of round.addedTests) expect(durations.some(d => d.file === file), `${label} ${file}`).toBe(false);
    // A repeated red fails only required files; the runner reds any payload naming one, and the full job.
    const repeated = round.failingFiles.length > 0;
    if (repeated) expect(round.failingFiles.every(f => required.includes(f)), label).toBe(true);
    const red = round.failingFiles.map(f => `*" ${f} "*) exit 1;; `).join("");
    const repo = makeRepo({
      ...Object.fromEntries(required.map(f => [f, "// recorded failing file\n"])),
      ".gitignore": "calls\n",
      "run.sh": 'echo "run $*" >> calls\n' + (repeated ? `case " $* " in ${red}"  ") exit 1;; esac\n` : ""),
    });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    const baseRef = git("rev-parse", "HEAD");
    for (const f of round.addedTests) {
      mkdirSync(dirname(join(repo, f)), { recursive: true });
      writeFileSync(join(repo, f), "// added by the task, unmeasured\n");
    }
    git("add", "-A");
    git("commit", "--no-gpg-sign", "-m", "candidate");
    writeFileSync(join(repo, "calls"), "");
    const ends: string[] = [];
    const rows: GateResult[] = [];
    // The recorded capacity matched at the time (the refusal reason comes after the capacity check), so the replay uses this host's.
    const { results } = await runGates(screenTask(), {
      cfg, result: { ok: true, summary: "candidate", deviations: [], raw: "" },
      adapters: [new FakeAdapter(script)], channels: [], author: { adapter: "fake", model: "fake-1", tier: "frontier", channel: "sub" },
      worktree: repo, baseRef, stateDir: makeTestTempDir("screen-state-"), commands: { test: "sh run.sh" },
      baseline: { commands: { test: { exitCode: 0, fingerprints: [], fileOutcomes: true, fileDurations: durations, capacity: resolvedCapacity() } } },
      selectTests: true, requiredRepairTests: required, selectionReason: "known-failing-files",
      onGate: event => {
        if (event.phase !== "end") return;
        ends.push(event.gate);
        if (event.gate === "test") rows.push(event.result);
      },
    });
    const calls = readFileSync(join(repo, "calls"), "utf8").split("\n").filter(Boolean).map(s => s.slice(3).trim());
    expect(calls[0], label).toBe(required.join(" "));
    expect(rows[0]?.meta?.selectedTests, label).toEqual(required);
    expect(rows[0]?.meta?.selectionDecision, label).toMatchObject({ scope: "selected", reason: "known-failing-rerun", requiredFiles: required,
      knownFailing: { files: required, price: { prices: required.map(file => ({ file, basis: "measured" })) } } });
    const decision = results.find(r => r.gate === "test")?.meta?.selectionDecision as { covering?: { files: string[]; price?: { reason: string; prices?: { basis: string }[] } } };
    // The added tests are now priced, never an unknown that refuses the screen.
    expect(decision.covering?.files, label).toEqual([...round.addedTests].sort());
    expect(decision.covering?.price?.reason, label).not.toBe("diagnostic-unknown-cost");
    expect(decision.covering?.price?.prices?.every(p => p.basis === "unmeasured"), label).toBe(true);
    const verdict = results.find(r => r.gate === "test");
    if (repeated) {
      reds++;
      expect(calls, label).toEqual([required.join(" ")]);
      expect(ends, label).not.toContain("acceptance");
      expect(verdict, label).toMatchObject({ pass: false, meta: { selectedTests: required } });
      expect(verdict?.meta?.fullSuite, label).toBeUndefined();
    } else {
      expect(calls.at(-1), label).toBe("");
      expect(ends, label).toContain("acceptance");
      expect(verdict, label).toMatchObject({ pass: true, meta: { fullSuite: true } });
    }
  }
  expect(reds).toBe(2);
}, 120_000);
