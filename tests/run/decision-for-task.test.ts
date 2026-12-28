import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { approve, newestPark } from "../../src/cli/commands/approve.js";
import { statusSnapshot } from "../../src/cli/commands/status-snapshot.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { graphDefinitionHash, loadGraph, saveGraph } from "../../src/graph/graph.js";
import type { Task } from "../../src/graph/schema.js";
import { runDaemon } from "../../src/run/daemon.js";
import { gitHead } from "../../src/run/git.js";
import { Journal, journaledFailureBrief, physicalLine, scopeDefinitionHash, standingRulings } from "../../src/run/journal.js";
import { humanGateReason, parkNow } from "../../src/run/newest-park.js";
import { withRulings } from "../../src/run/rulings.js";
import { parkDefinition } from "../../src/run/split-release.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

/** Runs once, right after the next read of the graph file: another operator's compile lands there. */
const between = vi.hoisted(() => ({ reads: undefined as (() => void) | undefined }));
vi.mock("../../src/graph/graph.js", async (original) => {
  const graph = await original<typeof import("../../src/graph/graph.js")>();
  return {
    ...graph,
    loadGraph: (...args: Parameters<typeof graph.loadGraph>) => {
      const read = graph.loadGraph(...args);
      const then = between.reads;
      between.reads = undefined;
      then?.();
      return read;
    },
  };
});
afterEach(() => { between.reads = undefined; });

const does = (file: string) => [{ shell: `echo done > ${file} && ${COMMIT} ${file}`, result: { ok: true, summary: "done" } }];

/** A stopped run whose task T1 waits for a person; T2 is its sibling. */
async function parked(kind: "human-gate" | "gate-fail" = "human-gate", humanGate = kind === "human-gate") {
  const { repo, fake } = setupRepo([
    T("T1", { goal: "Update the readme", files: ["app.txt"], ...(humanGate ? { humanGate } : {}) }), T("T2", { files: ["t2.txt"] }),
  ], { tasks: { T1: does("app.txt"), T2: does("t2.txt") } });
  const graph = loadGraph(repo);
  const journal = Journal.create(repo, "run-1");
  journal.append("run-start", undefined, { baseRef: await gitHead(repo), commands: {}, graphDefinitionHash: graphDefinitionHash(graph) });
  if (kind === "gate-fail") {
    journal.append("task-dispatch", "T1", { attempt: 1 });
    journal.append("gate-result", "T1", { gate: "review", pass: false });
  }
  journal.append("task-human", "T1", { kind, reason: kind === "human-gate" ? humanGateReason("T1") : "gate review failed", definition: parkDefinition(graph.tasks[0]!) });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: {} }));
  writeFileSync(join(journal.dir, "graph.json"), JSON.stringify(graph));
  const compile = (id: string, change: Partial<Task>) =>
    saveGraph(repo, { ...graph, tasks: graph.tasks.map((task) => (task.id === id ? { ...task, ...change } : task)) });
  return {
    repo, journal, compile, seen: scopeDefinitionHash(graph.tasks[0]!), hash: () => graphDefinitionHash(graph),
    rows: (event: string) => journal.read().filter((row) => row.event === event && row.taskId === "T1"),
    resume: () => runDaemon(repo, { runId: "run-1", adapters: [fake], resume: true, graphChanged: true, approvalWindowMs: 0 }),
  };
}

describe("a decision that names the task it was given for", () => {
  test("does not start the task that a later compile put in its place: the resume refuses it, and the new task waits for its own approval", async () => {
    const run = await parked();
    await approve(["run-1", "T1", "--definition", run.seen], run.repo);
    run.compile("T1", { goal: "Run the production migration" });
    const summary = await run.resume();
    expect(summary).toMatchObject({ human: ["T1"], done: ["T2"] });
    expect(run.rows("task-dispatch")).toEqual([]);
    expect(run.rows("approval-refused").map(({ data }) => data.reason)).toEqual([expect.stringContaining("was given for this task before it changed")]);
    // The new task, looked at and approved, runs.
    await approve(["run-1", "T1", "--definition", scopeDefinitionHash(loadGraph(run.repo).tasks[0]!)], run.repo);
    expect((await run.resume()).done).toContain("T1");
  }, 120_000);

  test("stops counting for the task's human gate when the task changes after it was started", async () => {
    const run = await parked();
    await approve(["run-1", "T1", "--definition", run.seen], run.repo);
    run.journal.append("task-dispatch", "T1", { attempt: 1 });
    run.compile("T1", { goal: "Run the production migration" });
    expect(await run.resume()).toMatchObject({ human: ["T1"], done: ["T2"] });
    expect(run.rows("task-dispatch")).toHaveLength(1);
    expect(run.rows("task-human").at(-1)!.data.kind).toBe("human-gate");
  }, 120_000);

  test("holds when only another task changed, and one that names no task holds as before", async () => {
    const sibling = await parked();
    await approve(["run-1", "T1", "--definition", sibling.seen], sibling.repo);
    sibling.compile("T2", { goal: "Something else" });
    expect((await sibling.resume()).done).toEqual(expect.arrayContaining(["T1", "T2"]));
    const unnamed = await parked();
    await approve(["run-1", "T1"], unnamed.repo);
    unnamed.compile("T1", { goal: "Update the readme and the changelog" });
    expect((await unnamed.resume()).done).toContain("T1");
  }, 120_000);

  test("does not keep a task parked for a human gate that a later compile took away", async () => {
    const run = await parked();
    await approve(["run-1", "T1", "--definition", run.seen], run.repo);
    run.compile("T1", { humanGate: false });
    expect((await run.resume()).done).toEqual(expect.arrayContaining(["T1", "T2"]));
    expect(run.rows("approval-refused")).toEqual([]);
  }, 120_000);

  test("does not reach the changed task through the release of the stall that its worker ended in", async () => {
    const stalled = async (args: string[]) => {
      const run = await parked();
      await approve(["run-1", "T1", ...args], run.repo);
      run.journal.append("task-dispatch", "T1", { attempt: 1 });
      run.journal.append("task-human", "T1", { kind: "stall", reason: "its worker stalled", definition: parkDefinition(loadGraph(run.repo).tasks[0]!) });
      run.compile("T1", { goal: "Run the production migration" });
      return { summary: await run.resume(), released: run.rows("task-approved").at(-1)!.data, dispatches: run.rows("task-dispatch").length, last: run.rows("task-human").at(-1)!.data.kind };
    };
    const named = await stalled(["--definition", (await parked()).seen]);
    expect(named).toMatchObject({ summary: { human: ["T1"], done: ["T2"] }, released: { by: "resume --graph-changed" }, dispatches: 1, last: "human-gate" });
    expect(await stalled([])).toMatchObject({ summary: { done: expect.arrayContaining(["T1", "T2"]) }, dispatches: 2, last: "stall" });
  }, 120_000);

  test("a task recompiled into a tombstone takes no approval, and one brought back from it does", async () => {
    const run = await parked();
    await approve(["run-1", "T1", "--definition", run.seen], run.repo);
    run.compile("T1", { title: "Update the readme — tombstone" });
    expect(await run.resume()).toMatchObject({ human: ["T1"], done: ["T2"] });
    const now = () => scopeDefinitionHash(loadGraph(run.repo).tasks[0]!);
    await expect(approve(["run-1", "T1", "--definition", now()], run.repo)).rejects.toThrow("permanent by design");
    expect(statusSnapshot(run.repo, "run-1").parks).toMatchObject([{ taskId: "T1", commands: [], noDecision: expect.stringContaining("permanent by design") }]);
    await run.resume(); // the same tombstone again
    expect(newestPark(run.journal.read(), "T1")!.tombstone).toBe(true);
    // Whatever a journal says, it never runs.
    run.journal.append("task-approved", "T1", { by: "test", park: run.journal.newestBinding("T1") });
    expect(await run.resume()).toMatchObject({ human: ["T1"] });
    expect(run.rows("task-dispatch")).toEqual([]);
    run.compile("T1", { goal: "Update the readme again" });
    await run.resume();
    await approve(["run-1", "T1", "--definition", now()], run.repo);
    expect((await run.resume()).done).toContain("T1");
  }, 120_000);

  test("a tombstone takes no decision on a park of any kind, and its card has its own title", async () => {
    const run = await parked();
    const offered = () => statusSnapshot(run.repo, "run-1").parks[0]!;
    run.compile("T1", { title: "Update every readme" });
    await run.resume();
    expect(offered()).toMatchObject({ reason: 'humanGate: "Update every readme" requires approval before dispatch', noDecision: null });
    run.journal.append("task-dispatch", "T1", { attempt: 1 });
    run.journal.append("task-human", "T1", { kind: "attempt-cap", reason: "attempt cap (3) reached", definition: parkDefinition(loadGraph(run.repo).tasks[0]!) });
    run.compile("T1", { title: "Update every readme — tombstone" });
    await run.resume();
    expect(offered()).toMatchObject({ kind: "attempt-cap", commands: [], noDecision: expect.stringContaining("permanent by design") });
    for (const args of [[], ["--definition", offered().definition]]) await expect(approve(["run-1", "T1", ...args], run.repo)).rejects.toThrow("permanent by design");
    expect(statusSnapshot(run.repo, "run-1").tasks[0]!.now).not.toMatchObject({ nextAction: expect.stringContaining("approve") });
    // Another compile, not taken up yet: the run still knows it.
    const graph = loadGraph(run.repo);
    saveGraph(run.repo, { ...graph, tasks: graph.tasks.map((task) => (task.id === "T2" ? { ...task, goal: "Something else" } : task)) });
    await expect(approve(["run-1", "T1"], run.repo)).rejects.toThrow("permanent by design");
  }, 120_000);

  test("a failed task that became a tombstone is not checked again", async () => {
    const run = await parked("gate-fail");
    run.journal.append("task-failed", "T1", { reason: "the worker failed" });
    run.compile("T1", { title: "Update the readme — tombstone", humanGate: true, status: "failed" });
    await run.resume();
    await expect(approve(["run-1", "T1", "--recheck"], run.repo)).rejects.toThrow("is a tombstone now");
  }, 120_000);

  test("a decision on a check does not answer the human gate that a task has got since", async () => {
    const run = await parked("gate-fail", true);
    await approve(["run-1", "T1", "--uphold", "--definition", run.seen], run.repo);
    expect(await run.resume()).toMatchObject({ human: ["T1"], done: ["T2"] });
    expect(run.rows("task-human").at(-1)!.data).toMatchObject({ kind: "human-gate" });
    expect(run.rows("task-dispatch")).toHaveLength(1); // the one before it parked
    await approve(["run-1", "T1", "--definition", run.seen], run.repo);
    expect((await run.resume()).done).toContain("T1");
  }, 120_000);

  test("nor does the recheck of a task that failed, whatever its work", async () => {
    const run = await parked();
    await approve(["run-1", "T1", "--definition", run.seen], run.repo);
    run.journal.append("task-dispatch", "T1", { attempt: 1 });
    execSync("git branch tickmarkr/run-1", { cwd: run.repo });
    const cwd = await new SubprocessDriver().worktree(run.repo, "tickmarkr/run-1--T1", await gitHead(run.repo));
    execSync(`echo done > app.txt && ${COMMIT} app.txt`, { cwd });
    run.journal.append("task-failed", "T1", { reason: "the worker failed" });
    run.compile("T1", { goal: "Run the production migration", status: "failed" });
    run.journal.append("graph-rehash", undefined, { from: run.hash(), to: graphDefinitionHash(loadGraph(run.repo)) });
    await approve(["run-1", "T1", "--recheck", "--definition", scopeDefinitionHash(loadGraph(run.repo).tasks[0]!)], run.repo);
    expect(await run.resume()).toMatchObject({ human: ["T1"], done: ["T2"] });
    expect(run.rows("task-human").at(-1)!.data).toMatchObject({ kind: "human-gate" });
    expect(run.rows("gate-result")).toEqual([]);
  }, 120_000);

  test("a grant given for the task before it changed asks nothing of the task that took its place", async () => {
    const run = await parked("gate-fail");
    run.journal.append("task-human", "T1", { kind: "scope-request", paths: ["b.txt"], graphDefinitionHash: run.hash(), definition: parkDefinition(loadGraph(run.repo).tasks[0]!) });
    await approve(["run-1", "T1", "--files", "b.txt", "--definition", run.seen], run.repo);
    run.compile("T1", { goal: "Import the live data", humanGate: true }); // its files are the old ones
    expect(await run.resume()).toMatchObject({ human: ["T1"], done: ["T2"] });
    expect(run.rows("approval-refused")).toHaveLength(1);

    // Nor of the same goal over other files.
    const moved = await parked("gate-fail");
    moved.journal.append("task-human", "T1", { kind: "scope-request", paths: ["b.txt"], graphDefinitionHash: moved.hash(), definition: parkDefinition(loadGraph(moved.repo).tasks[0]!) });
    await approve(["run-1", "T1", "--files", "b.txt", "--definition", moved.seen], moved.repo);
    moved.compile("T1", { files: ["app.txt", "c.txt"] });
    await moved.resume();
    expect(moved.rows("approval-refused")).toHaveLength(1);
    expect(loadGraph(moved.repo).tasks[0]!.files).toEqual(["app.txt", "c.txt"]);

    // Files that only a refused grant named are none the task ever had.
    moved.journal.append("task-dispatch", "T1", { attempt: 1 });
    moved.journal.append("task-human", "T1", { kind: "scope-request", paths: ["d.txt"], graphDefinitionHash: graphDefinitionHash(loadGraph(moved.repo)), definition: parkDefinition(loadGraph(moved.repo).tasks[0]!) });
    await approve(["run-1", "T1", "--files", "d.txt", "--definition", scopeDefinitionHash(loadGraph(moved.repo).tasks[0]!)], moved.repo);
    moved.compile("T1", { files: ["app.txt", "b.txt"] });
    await moved.resume();
    expect(moved.rows("approval-refused")).toHaveLength(2);
    expect(loadGraph(moved.repo).tasks[0]!.files).toEqual(["app.txt", "b.txt"]);
    // Nor are those that it had before that grant, once they changed.
    moved.journal.append("task-dispatch", "T1", { attempt: 2 });
    moved.journal.append("task-human", "T1", { kind: "scope-request", paths: ["e.txt"], graphDefinitionHash: graphDefinitionHash(loadGraph(moved.repo)), definition: parkDefinition(loadGraph(moved.repo).tasks[0]!) });
    await approve(["run-1", "T1", "--files", "e.txt", "--definition", scopeDefinitionHash(loadGraph(moved.repo).tasks[0]!)], moved.repo);
    moved.compile("T1", { files: ["app.txt"] });
    await moved.resume();
    expect(moved.rows("approval-refused")).toHaveLength(3);
    expect(loadGraph(moved.repo).tasks[0]!.files).toEqual(["app.txt"]);

    // A grant for its sibling that was given over the widened graph still counts.
    const both = await parked("gate-fail");
    both.journal.append("task-human", "T1", { kind: "scope-request", paths: ["b.txt"], graphDefinitionHash: graphDefinitionHash(loadGraph(both.repo)), definition: parkDefinition(loadGraph(both.repo).tasks[0]!) });
    await approve(["run-1", "T1", "--files", "b.txt", "--definition", both.seen], both.repo);
    const wide = loadGraph(both.repo);
    both.journal.append("task-dispatch", "T2", { attempt: 1 });
    both.journal.append("task-human", "T2", { kind: "scope-request", paths: ["y.txt"], graphDefinitionHash: graphDefinitionHash(wide), definition: parkDefinition(wide.tasks[1]!) });
    await approve(["run-1", "T2", "--files", "y.txt", "--definition", scopeDefinitionHash(wide.tasks[1]!)], both.repo);
    both.compile("T1", { goal: "Import the live data", files: ["app.txt", "b.txt"], humanGate: true });
    expect(await both.resume()).toMatchObject({ human: ["T1"], done: ["T2"] });
    expect(loadGraph(both.repo).tasks[1]!.files).toContain("y.txt");
  }, 120_000);

  test("a grant of files stays with the task it was given for", async () => {
    const run = await parked("gate-fail");
    run.journal.append("task-human", "T1", { kind: "scope-request", paths: ["b.txt"], graphDefinitionHash: graphDefinitionHash(loadGraph(run.repo)), definition: parkDefinition(loadGraph(run.repo).tasks[0]!) });
    await approve(["run-1", "T1", "--files", "b.txt", "--definition", run.seen, "--reason", "Use fixtures only"], run.repo);
    const wider = { ...loadGraph(run.repo).tasks[0]! };
    expect(wider.files).toContain("b.txt");
    expect(standingRulings(run.journal.read(), "T1", wider)).toEqual(["Use fixtures only"]);
    run.compile("T1", { goal: "Import the live data", files: wider.files, humanGate: true });
    expect(await run.resume()).toMatchObject({ human: ["T1"], done: ["T2"] });
    expect(run.rows("task-dispatch")).toHaveLength(1);
    expect(standingRulings(run.journal.read(), "T1", loadGraph(run.repo).tasks[0]!)).toEqual([]);
  }, 120_000);

  test("a renamed task's human gate has its title, also where the park says more", () => {
    const park = { index: 0, line: 1, ts: "x", kind: "human-gate", failedGate: undefined, tombstone: false, reason: `${humanGateReason("Sync invoices")} — the worker said: no account` };
    expect(parkNow(park, { title: "Sync $& data", humanGate: true }).reason).toBe(`${humanGateReason("Sync $& data")} — the worker said: no account`);
  });

  test("a changed task that waits for its human gate does not get the decisions of the gate its old work failed", async () => {
    const run = await parked();
    await approve(["run-1", "T1", "--definition", run.seen], run.repo);
    run.compile("T2", { humanGate: true }); // so that the first resume runs T1 alone
    const first = await run.resume();
    expect(first.done).toContain("T1");
    run.journal.append("gate-result", "T1", { gate: "review", pass: false });
    run.journal.append("task-human", "T1", { kind: "gate-fail", reason: "gate review failed", definition: parkDefinition(loadGraph(run.repo).tasks[0]!) });
    run.compile("T1", { goal: "Run the production migration", status: "pending" });
    expect((await run.resume()).human).toContain("T1");
    const last = run.rows("task-human").at(-1)!.data;
    expect(last).toMatchObject({ kind: "human-gate" });
    expect(last).not.toHaveProperty("failedGate");
    expect(statusSnapshot(run.repo, "run-1").parks.find(({ taskId }) => taskId === "T1")!.commands).toHaveLength(1);
  }, 120_000);

  test("a task whose human gate goes away after an earlier resume kept it parked starts", async () => {
    const run = await parked();
    await approve(["run-1", "T1", "--definition", run.seen], run.repo);
    run.compile("T1", { goal: "Run the production migration" });
    expect(await run.resume()).toMatchObject({ human: ["T1"] });
    run.compile("T1", { goal: "Run the production migration", humanGate: false });
    expect((await run.resume()).done).toEqual(expect.arrayContaining(["T1", "T2"]));
  }, 120_000);

  test("its words are not said to the task that took its place, and stay with a task whose files people widened", async () => {
    const run = await parked();
    const task = loadGraph(run.repo).tasks[0]!;
    const { journal } = run;
    await approve(["run-1", "T1", "--definition", run.seen, "--reason", "Skip the import.", "--ruling", "No import"], run.repo);
    const wider = { ...task, files: [...task.files, "docs.md"] };
    const again = (data: object) => {
      journal.append("task-dispatch", "T1", { attempt: 1 });
      journal.append("task-human", "T1", { kind: "stall", reason: "stalled" });
      journal.append("task-approved", "T1", { ...data, park: journal.newestBinding("T1") });
    };
    again({ reason: "Whatever it is now", ruling: ["Any task"] });
    again({ amendment: { from: "g1", to: "g2", beforeFiles: task.files, files: wider.files, parkLine: journal.newestBinding("T1")!.line, taskHashes: { from: scopeDefinitionHash(task), to: scopeDefinitionHash(wider) } } });
    // A grant that the run refused widened nothing.
    const refused = { ...task, files: [...task.files, "refused.md"] };
    again({ amendment: { from: "g2", to: "g3", beforeFiles: task.files, files: refused.files, parkLine: 1, taskHashes: { from: scopeDefinitionHash(task), to: scopeDefinitionHash(refused) } } });
    journal.append("approval-refused", "T1", { reason: "the repair has no route", lines: [physicalLine(journal.read(), journal.read().map(({ event }) => event).lastIndexOf("task-approved"))] });
    const said = (now?: Task) => [standingRulings(journal.read(), "T1", now), withRulings(now ?? task, journal.read(), "T1", now).rulings,
      journaledFailureBrief(journal.read(), "T1", undefined, now).filter((row) => row.startsWith("approval: "))];
    const all = [["Skip the import.", "Whatever it is now"], ["No import", "Any task"], ["approval: Skip the import.", "approval: Whatever it is now"]];
    expect(said(task)).toEqual(all);
    expect(said(wider)).toEqual(all);
    expect(said()).toEqual(all);
    expect(said(refused)).toEqual([["Whatever it is now"], ["Any task"], ["approval: Whatever it is now"]]);
    expect(said({ ...task, goal: "Do the import" })).toEqual([["Whatever it is now"], ["Any task"], ["approval: Whatever it is now"]]);
  });

  test("a used waiver is not carried into the recheck of another task over the same commit", async () => {
    const run = await parked();
    const task = loadGraph(run.repo).tasks[0]!;
    const waived = (definition?: string) => {
      const journal = Journal.create(run.repo, `run-carry-${definition ?? "unnamed"}`);
      const decide = (data: object) => {
        journal.append("task-human", "T1", { kind: "gate-fail" });
        journal.append("task-approved", "T1", { ...data, park: journal.newestBinding("T1") });
      };
      journal.append("gate-result", "T1", { gate: "scope", pass: false, commit: "c1" });
      decide({ release: "gate-satisfied", gate: "scope", ...(definition ? { definition } : {}) });
      journal.append("worktree-recreation", "T1", { attempted: [], carried: [] });
      journal.append("gate-result", "T1", { gate: "review", pass: false, commit: "c1" });
      decide({ release: "recheck" });
      return (now: Task) => journal.replaySatisfiedGates(new Map([["T1", "c1"]]), [now]).get("T1");
    };
    const other = { ...task, files: ["documentation.md"] };
    const named = waived(scopeDefinitionHash(task));
    expect([named(task), named(other)]).toEqual(["scope", undefined]);
    expect(waived()(other)).toBe("scope");
  });

  test("a waiver owes the check of the task it was given for, also when a compile lands while it is recorded", async () => {
    const run = await parked("gate-fail");
    between.reads = () => run.compile("T1", { files: ["migration.txt"], acceptance: ["the migration ran"] });
    await approve(["run-1", "T1", "--waive", "--definition", run.seen], run.repo);
    const owed = run.rows("task-approved")[0]!.data.obligation as { files: string[] };
    expect(loadGraph(run.repo).tasks[0]!.files).toEqual(["migration.txt"]);
    expect(owed.files).toEqual(["app.txt"]);
  }, 120_000);
});
