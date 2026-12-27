import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { stringify } from "yaml";
import { shq } from "../../src/adapters/types.js";
import { approve } from "../../src/cli/commands/approve.js";
import { resetCalmWindowForTests, setCalmWindowForTests } from "../../src/gates/baseline.js";
import * as gates from "../../src/gates/run-gates.js";
import { graphDefinitionHash, loadGraph } from "../../src/graph/graph.js";
import { GATE_NAMES } from "../../src/graph/schema.js";
import { runDaemon } from "../../src/run/daemon.js";
import { createWorktree, gitHead, shGitOk } from "../../src/run/git.js";
import { bindingToken, Journal, physicalLine, type JournalEvent } from "../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const RUN = "run-outside-scope-hint";
const OUTSIDE = "outside.test.ts";
const SECOND = "another.test.ts";
const REFUSAL = "refusal.ts";
const INVALID = "outside[bad].test.ts";
const TOOL_GATES = ["build", "test", "lint", "evidence", "scope"];
const CERTIFICATE = "runner-level diagnostic: never-started 0; reporter errors 0; runner vitest";
const failure = (path: string) => `FAIL ${path} > reads work: expected one to be two`;
const own = (journal: Journal, event: string) =>
  journal.read().filter((row) => row.taskId === "T1" && row.event === event);
const park = (journal: Journal) => own(journal, "task-human").at(-1)!;
const runRecheck = (repo: string, ...args: string[]) =>
  approve([RUN, "T1", "--recheck", "--on-red", "repair", ...args], repo);

beforeEach(() => {
  setCalmWindowForTests({ loadProvider: () => 0 });
  gates.setLoadProviderForTests(() => 0);
});
afterEach(() => {
  resetCalmWindowForTests();
  gates.resetLoadProviderForTests();
  vi.restoreAllMocks();
});

async function seedWaivedReview(repo: string, commands: Record<string, string>) {
  // A review waive with the carried work still needing its test verdict takes the post-waive site.
  const baseRef = await gitHead(repo);
  const branch = `tickmarkr/${RUN}`;
  await shGitOk(`git branch ${branch} ${baseRef}`, repo);
  const wt = await createWorktree(repo, `${branch}--T1`, baseRef);
  await shGitOk(`echo work > work.txt && ${COMMIT} work`, wt);
  const log = await shGitOk(`git log --reverse --format='%T%x00%an%x00%ae%x00%cn%x00%ce%x00%B%x1e' ${baseRef}..HEAD`, wt);
  const commit = createHash("sha256").update(log).digest("hex");
  const journal = Journal.create(repo, RUN);
  journal.append("run-start", undefined, { baseRef, branch, commands, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
  journal.append("task-dispatch", "T1", { assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" }, attempt: 0 });
  journal.append("worker-launch", "T1", { attempt: 0 });
  journal.append("worker-result", "T1", { ok: true, summary: "landed work", deviations: [] });
  journal.phaseStart("T1", "gates");
  journal.append("gate-result", "T1", { gate: "review", pass: false, commit, details: "guard missing" });
  journal.append("task-human", "T1", { kind: "gate-fail", reason: "review asked for changes" });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({
    commands: Object.fromEntries(Object.keys(commands).map((gate) => [gate, { exitCode: 0, fingerprints: [] }])),
  }));
  await approve([RUN, "T1", "--waive"], repo);
}

async function fixture({ paths = [OUTSIDE], files = ["work.txt"], conflict = false, waive = false,
  reproduced = paths, timed = [] as string[] } = {}) {
  const commands = { build: "true", lint: "true",
    test: `if [ -f work.txt ] && ! grep -q fixed ${shq(OUTSIDE)}; then printf '%s\\n' ${shq(failure(paths[0]!))}; exit 1; fi` };
  const { repo, fake } = setupRepo([
    T("T1", { files, gates: waive ? [...GATE_NAMES] : TOOL_GATES, acceptance: [{ oracle: "command", command: "true" }] }),
    ...(conflict ? [T("T2", { files: [OUTSIDE], gates: TOOL_GATES, status: "human" })] : []),
  ], { tasks: { T1: [
    { shell: `echo work > work.txt && ${COMMIT} work`, result: { ok: true, summary: "landed work" } },
    { shell: "true", result: { ok: true, summary: "unchanged repair" } },
    { shell: `echo fixed > ${shq(OUTSIDE)} && ${COMMIT} fixed`, result: { ok: true, summary: "fixed the granted test" } },
  ] } }, stringify({ gates: commands }));
  for (const path of new Set([...paths, OUTSIDE, SECOND, REFUSAL])) writeFileSync(join(repo, path), "// fixture\n");
  await shGitOk(`${COMMIT} fixture`, repo);

  // Queue row 635: exercise real daemon batteries and approval, with a shell runner and its
  // attribution certificate supplied at the runner boundary to avoid invoking a nested suite.
  const original = gates.runGates;
  vi.spyOn(gates, "runGates").mockImplementation((task, ctx) => original(task, {
    ...ctx,
    onGate: async (event) => {
      if (event.phase === "end" && event.result.gate === "test" && !event.result.pass) {
        event.result.meta = { ...event.result.meta, classification: "regression", failingFiles: paths, fullSuite: true,
          failingTests: paths.map(file => timed.includes(file) ? `FAIL ${file} > cost ratio: expected 4.2 to be less than 3` : failure(file)) };
        event.result.details += `\n${CERTIFICATE}`;
      }
      await ctx.onGate?.(event);
    },
  }));
  vi.spyOn(gates, "reobserveTestFiles").mockImplementation(async (_wt, _command, _baseline, selected) => ({
    gate: "test", pass: false, details: failure(paths[0]!),
    meta: { classification: "regression", manifest: [...selected], failingFiles: reproduced.filter(path => selected.includes(path)) },
  }));
  const run = (resume = false) => runDaemon(repo, { adapters: [fake], runId: RUN, resume, approvalWindowMs: 1 });

  if (waive) await seedWaivedReview(repo, commands);

  const result = await run(waive);
  expect(result.human).toContain("T1");
  const journal = Journal.open(repo, RUN);
  expect(journal.read().find((row) => row.event === "run-start")?.data.commands).toMatchObject(commands);
  return { repo, run, journal };
}

function expectHint(journal: Journal, paths: string[]) {
  const row = park(journal);
  expect(row.data.kind).toBe("gate-fail");
  expect(row.data.repairHint).toEqual(paths.length ? paths : undefined);
  const reason = String(row.data.reason);
  expect(reason.split(" — files[] repair hint: ")).toHaveLength(paths.length ? 2 : 1);
  if (paths.length) expect(reason.endsWith(` — files[] repair hint: ${paths.join(", ")}`)).toBe(true);
}

// The settled round ends at the crash boundary immediately before its park.
function retainedRound(journal: Journal) {
  const rows = journal.read();
  const parkAt = rows.findLastIndex((row) => row.event === "task-human" && row.taskId === "T1");
  expect(parkAt).toBeGreaterThan(0);
  return rows.slice(0, parkAt);
}

async function recover(f: Awaited<ReturnType<typeof fixture>>, edit?: (rows: JournalEvent[]) => void) {
  const retained = retainedRound(f.journal);
  edit?.(retained);
  writeFileSync(join(f.journal.dir, "journal.jsonl"), retained.map((row) => JSON.stringify(row)).join("\n") + "\n");
  expect((await f.run(true)).human).toContain("T1");
  const resumed = f.journal.read().slice(retained.length);
  expect(resumed.some((row) => row.event === "worktree-recreation" && row.taskId === "T1")).toBe(true);
  expect(resumed.some((row) => row.event === "gate-result" && row.data.gate === "test")).toBe(false);
}

test("each of the three outside-scope gate-fail parks records the certified failing files outside the task's files as the repair hint named in its reason", async () => {
  const live = await fixture({ paths: [OUTSIDE, SECOND, OUTSIDE] });
  expect(own(live.journal, "gate-fresh-forced").map((row) => row.data.reason)).toEqual(["no-commit-out-of-scope-red"]);
  expectHint(live.journal, [SECOND, OUTSIDE]);
  await recover(live);
  expectHint(live.journal, [SECOND, OUTSIDE]);

  vi.restoreAllMocks();
  const waived = await fixture({ waive: true, paths: [OUTSIDE, SECOND] });
  expect(own(waived.journal, "task-approved").at(-1)?.data.release).toBe("gate-satisfied");
  expect(own(waived.journal, "gate-fresh-forced")).toEqual([]);
  expect(own(waived.journal, "gate-reobserved").at(-1)?.data.outcome).toBe("reproduced");
  expectHint(waived.journal, [SECOND, OUTSIDE]);
}, 120_000);

function addRetainedTestReds(rows: JournalEvent[]) {
  const redAt = rows.findLastIndex((row) => row.event === "gate-result" && row.data.gate === "test");
  const red = rows[redAt]!;
  const roundAt = rows.findLastIndex((row) => row.event === "phase-start" && row.data.phase === "gates");
  const alternateCommit = "a".repeat(64);
  const differentCommit = "b".repeat(64);
  const differentTree = "c".repeat(40);
  const extraRed = (commit: unknown, tree: unknown, path: string): JournalEvent => ({
    event: "gate-result", taskId: "T1", ts: red.ts,
    data: { gate: "test", pass: false, commit, tree, attempt: red.data.attempt, fullSuite: true,
      disposition: "behavioral", classification: "regression", failingFiles: [path], details: `${failure(path)}\n${CERTIFICATE}` },
  });
  rows.splice(redAt, 0, extraRed(alternateCommit, red.data.tree, SECOND),
    extraRed(differentCommit, differentTree, "other-tree.test.ts"),
    extraRed(red.data.commit, red.data.tree, INVALID));
  rows.splice(roundAt, 0, extraRed(red.data.commit, red.data.tree, "stale.test.ts"));
}

test("a red matched by tree under a different commit enters the hint while a stale or different-tree red and an invalid literal never do", async () => {
  const f = await fixture();
  await recover(f, addRetainedTestReds);
  expectHint(f.journal, [SECOND, OUTSIDE]);
}, 120_000);

test("a worker refusal hint alone or merged with failing files survives as one reason suffix", async () => {
  for (const path of [INVALID, OUTSIDE]) {
    const f = await fixture({ paths: [path] });
    expectHint(f.journal, path === INVALID ? [] : [OUTSIDE]);
    await recover(f, (rows) => {
      const worker = rows.findLast((row) => row.event === "worker-result" && row.taskId === "T1")!;
      worker.data.summary = `infeasible inside files[]: ${REFUSAL}, ${path}, work.txt`;
      worker.data.ok = false;
    });
    expectHint(f.journal, path === INVALID ? [REFUSAL] : [OUTSIDE, REFUSAL]);
    vi.restoreAllMocks();
  }
}, 120_000);

test("an operator recheck naming a hinted file passes the binding scope conflict and budget checks while a file not in the hint is refused", async () => {
  const f = await fixture();
  const rows = f.journal.read();
  const parked = park(f.journal);
  const line = physicalLine(rows, rows.findLastIndex((row) => row.event === "task-human" && row.taskId === "T1"));
  const bound = bindingToken({ line, ts: parked.ts });
  await expect(runRecheck(f.repo, "--park", bindingToken({ line: line + 1, ts: parked.ts }), "--files", OUTSIDE))
    .rejects.toThrow("refusing stale decision");
  await expect(runRecheck(f.repo, "--park", bound, "--files", SECOND)).rejects.toThrow("is not a recorded repair hint");
  expect(own(f.journal, "task-approved")).toEqual([]);
  expect(await runRecheck(f.repo, "--park", bound, "--files", OUTSIDE)).toContain("re-dispatch");
  expect(own(f.journal, "task-approved").at(-1)?.data).toMatchObject({
    park: { line, ts: parked.ts }, amendment: { beforeFiles: ["work.txt"], files: ["work.txt", OUTSIDE] },
  });

  vi.restoreAllMocks();
  const conflict = await fixture({ conflict: true });
  await expect(runRecheck(conflict.repo, "--files", OUTSIDE)).rejects.toThrow(/T1.*T2/);
  expect(own(conflict.journal, "task-approved")).toEqual([]);

  vi.restoreAllMocks();
  const over = await fixture({ files: ["work.txt", ...Array.from({ length: 7 }, (_, i) => `owned-${i}.txt`)] });
  await expect(runRecheck(over.repo, "--files", OUTSIDE)).rejects.toThrow("declares 9 files[] patterns (max 8)");
  expect(own(over.journal, "task-approved")).toEqual([]);
}, 120_000);

test("after the grant the recheck's on-red repair is funded for that file instead of denied as outside the task's files", async () => {
  const f = await fixture();
  await runRecheck(f.repo);
  expect((await f.run(true)).human).toContain("T1");
  expect(park(f.journal).data.onRedDisposition).toEqual({ kind: "denied", class: "fresh outside-scope test red" });

  await runRecheck(f.repo, "--files", OUTSIDE);
  const before = f.journal.read().length;
  expect((await f.run(true)).done).toContain("T1");
  const resumed = f.journal.read().slice(before).filter((row) => row.taskId === "T1");
  expect(resumed.find((row) => row.event === "recheck-battery")?.data.pass).toBe(false);
  expect(resumed.find((row) => row.event === "repair-attempt")?.data).toMatchObject({ charge: 1, gates: ["test"] });
  expect(resumed.some((row) => row.event === "repair-dispatch")).toBe(true);
  expect(resumed.some((row) => row.event === "task-human")).toBe(false);
  const merge = resumed.find((row) => row.event === "merge")!;
  expect(await shGitOk(`git show ${merge.data.commit}:${OUTSIDE}`, f.repo)).toBe("fixed\n");
}, 120_000);

test.each([false, true])("the mixed test park grants only the individually reproduced non-timing file, including on restore (waive=%s)", async waive => {
  const timing = "journal.test.ts";
  const f = await fixture({ paths: [OUTSIDE, SECOND, timing], reproduced: [OUTSIDE, timing], timed: [timing], waive });
  const assertSeparation = async () => {
    const priorApprovals = own(f.journal, "task-approved");
    expectHint(f.journal, [OUTSIDE]);
    expect(park(f.journal).data.unattributedFiles).toEqual([SECOND, timing]);
    expect(park(f.journal).data.reason).toContain("without a repair grant");
    await expect(runRecheck(f.repo, "--files", timing)).rejects.toThrow("is not a recorded repair hint");
    await expect(runRecheck(f.repo, "--files", SECOND)).rejects.toThrow("is not a recorded repair hint");
    expect(own(f.journal, "task-approved")).toEqual(priorApprovals);
  };
  await assertSeparation();
  if (!waive) {
    await recover(f, rows => {
      const worker = rows.findLast(e => e.event === "worker-result" && e.taskId === "T1")!;
      worker.data.summary = `infeasible inside files[]: ${timing}, ${SECOND}`;
      worker.data.ok = false;
    });
    await assertSeparation();
  }
  expect(await runRecheck(f.repo, "--files", OUTSIDE)).toContain("re-dispatch");
}, 120_000);
