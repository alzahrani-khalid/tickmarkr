import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { graphDefinitionHash, saveGraph, taskDefinitionFingerprint, tickmarkrDir } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { runDaemon, type RunSummary } from "../../src/run/daemon.js";
import { gitHead, sh, worktreePath } from "../../src/run/git.js";
import { Journal, removedTasks, type JournalEvent } from "../../src/run/journal.js";
import { COMMIT, makeRepo, T } from "../helpers/tmprepo.js";

// Queue row 581 (D-2187 add.632): a graph-changed resume classifies every task the loaded graph lacks by the
// closed removal table before the rehash row, instead of throwing unknown task in the status replay.

const STALE_HASH = "deadbeefdeadbeef";
const spec = { source: "prd", paths: ["p"], hash: "h" };

const setup = () => {
  const repo = makeRepo({ "base.txt": "base\n" });
  const g = validateGraph({ version: 1, spec, tasks: [T("T1")] });
  saveGraph(repo, g);
  writeFileSync(join(tickmarkrDir(repo), "config.yaml"), "judge: { adapter: fake, model: fake-1 }\nconsult: { adapter: fake, model: fake-1 }\n");
  const sdir = mkdtempSync(join(tmpdir(), "tickmarkr-rm-"));
  const scriptPath = join(sdir, "s.json");
  writeFileSync(scriptPath, JSON.stringify({
    judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] },
    review: { approve: true, issues: [] },
    consult: { action: "retry", notes: "retry" },
    tasks: { T1: [{ shell: `echo done > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "t1 done" } }] },
  }));
  return { repo, loadedHash: graphDefinitionHash(g), fake: new FakeAdapter(scriptPath) };
};

// The run started on graph {T1, T2}: its run directory's graph.json records both; `rows` are T2's journal rows.
const seed = async (repo: string, runId: string, rows: Array<[string, Record<string, unknown>]>, snapshot = true) => {
  const j = Journal.create(repo, runId);
  j.append("run-start", undefined, { baseRef: await gitHead(repo), commands: {}, graphDefinitionHash: STALE_HASH });
  writeFileSync(join(j.dir, "baseline.json"), JSON.stringify({ commands: {} }));
  const recorded = validateGraph({ version: 1, spec, tasks: [T("T1"), T("T2")] });
  if (snapshot) writeFileSync(join(j.dir, "graph.json"), JSON.stringify(recorded, null, 2));
  for (const [event, data] of rows) j.append(event, "T2", data);
  return { journal: join(j.dir, "journal.jsonl"), t2: taskDefinitionFingerprint(recorded.tasks[1]!) };
};

const events = (repo: string, runId: string): JournalEvent[] => Journal.open(repo, runId).read();
const buckets = (s: RunSummary) => [...s.done, ...s.failed, ...s.human, ...s.pending, ...s.blocked];

describe("row 581: resume --graph-changed removes a task by the closed removal table", () => {
  test("a resume with the graph changed drops a removed task that was never dispatched and reaches run end without it", async () => {
    const { repo, loadedHash, fake } = setup();
    await seed(repo, "run-undispatched", [["baseline-warning", { note: "T2 seen, never dispatched" }]]);
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-undispatched", resume: true, graphChanged: true });
    expect(s.done).toEqual(["T1"]);
    expect(buckets(s)).not.toContain("T2");
    const ev = events(repo, "run-undispatched");
    const removed = ev.filter((e) => e.event === "task-removed");
    expect(removed.map((e) => [e.taskId, e.data.prior, e.data.cause, e.data.graph])).toEqual([["T2", "undispatched", "graph-changed", loadedHash]]);
    // published before the one rehash row, which comes last
    const rehashes = ev.flatMap((e, i) => e.event === "graph-rehash" ? [i] : []);
    expect(rehashes).toHaveLength(1);
    expect(ev.indexOf(removed[0]!)).toBeLessThan(rehashes[0]!);
    expect(ev.some((e) => e.event === "run-end")).toBe(true);
    expect(removedTasks(ev)).toEqual(new Set(["T2"]));
  });

  test("a removed task with no journal row is removed from the run's recorded graph evidence alone", async () => {
    const { repo, loadedHash, fake } = setup();
    const { t2 } = await seed(repo, "run-snapshot-only", []);
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-snapshot-only", resume: true, graphChanged: true });
    expect(s.done).toEqual(["T1"]);
    const removed = events(repo, "run-snapshot-only").filter((e) => e.event === "task-removed");
    expect(removed).toHaveLength(1);
    expect(removed[0]!.taskId).toBe("T2");
    expect(removed[0]!.data).toEqual({ cause: "graph-changed", prior: "undispatched", fingerprint: t2, graph: loadedHash });
  });

  test("a resume with the graph changed closes a removed parked task as removed and its run ends with that task in no bucket", async () => {
    const { repo, fake } = setup();
    await seed(repo, "run-parked", [
      ["task-dispatch", { adapter: "fake", model: "fake-1", attempt: 1 }],
      ["task-human", { kind: "gate-fail", reason: "red", definition: { fingerprint: "fp-at-park", files: [] } }],
    ]);
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-parked", resume: true, graphChanged: true });
    expect(s.done).toEqual(["T1"]);
    expect(buckets(s)).not.toContain("T2");
    const ev = events(repo, "run-parked");
    const removed = ev.filter((e) => e.event === "task-removed");
    expect(removed.map((e) => [e.taskId, e.data.prior, e.data.fingerprint])).toEqual([["T2", "parked", "fp-at-park"]]);
    // the replay never re-dispatched it, and the run-end summary names it in no bucket
    expect(ev.filter((e) => e.event === "task-dispatch" && e.taskId === "T2")).toHaveLength(1);
    const end = ev.filter((e) => e.event === "run-end").at(-1)!;
    for (const key of ["done", "failed", "human", "pending", "blocked"]) expect(end.data[key]).not.toContain("T2");
  });

  test("a resume with the graph changed refuses a removed merged task by name and leaves the journal byte identical", async () => {
    const { repo, fake } = setup();
    const { journal } = await seed(repo, "run-merged", [
      ["task-dispatch", { adapter: "fake", model: "fake-1", attempt: 1 }],
      // a task-done row alone marks it merged (a merge row would need the integration branch the anchor checks)
      ["task-done", {}],
    ]);
    const before = readFileSync(journal);
    await expect(runDaemon(repo, { adapters: [fake], runId: "run-merged", resume: true, graphChanged: true }))
      .rejects.toThrow(/refusing to resume run-merged: task T2 is merged/);
    expect(readFileSync(journal).equals(before)).toBe(true);
  });

  test("a resume with the graph changed and no removed task replays as before and journals one rehash row", async () => {
    const { repo, loadedHash, fake } = setup();
    const j = Journal.create(repo, "run-none");
    j.append("run-start", undefined, { baseRef: await gitHead(repo), commands: {}, graphDefinitionHash: STALE_HASH });
    writeFileSync(join(j.dir, "baseline.json"), JSON.stringify({ commands: {} }));
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-none", resume: true, graphChanged: true });
    expect(s.done).toEqual(["T1"]);
    const ev = events(repo, "run-none");
    expect(ev.filter((e) => e.event === "task-removed")).toHaveLength(0);
    expect(ev.filter((e) => e.event === "graph-rehash").map((e) => e.data)).toMatchObject([{ from: STALE_HASH, to: loadedHash }]);
  });
});

// Repair (review of attempt 1): the rest of the closed table, through the same production entry.
type SeedRow = [string, string | undefined, Record<string, unknown> | ((j: Journal) => Record<string, unknown>)];
const seedMany = async (repo: string, runId: string, ids: string[], rows: SeedRow[]) => {
  const j = Journal.create(repo, runId);
  j.append("run-start", undefined, { baseRef: await gitHead(repo), commands: {}, graphDefinitionHash: STALE_HASH });
  writeFileSync(join(j.dir, "baseline.json"), JSON.stringify({ commands: {} }));
  writeFileSync(join(j.dir, "graph.json"), JSON.stringify(validateGraph({ version: 1, spec, tasks: ids.map((id) => T(id)) }), null, 2));
  for (const [event, task, data] of rows) j.append(event, task, typeof data === "function" ? data(j) : data);
  return j;
};
const launchRows = (ev: JournalEvent[]) => ev.slice(ev.findIndex((e) => e.event === "task-removed"));

describe("prior state of a dispatched task removed on resume", () => {
  const runId = "run-blocked-cleanup";
  const dispatch = (attempt: number): SeedRow => ["task-dispatch", "T2", { adapter: "fake", model: "fake-1", attempt }];
  const blocked: SeedRow = ["run-end", undefined, { done: [], failed: [], human: [], pending: [], blocked: ["T2"] }];
  const cleanup: SeedRow = ["worktree-preserved", "T2", { ref: "refs/tickmarkr/preserved/example", by: runId }];
  const park: SeedRow = ["task-human", "T2", { kind: "gate-fail", reason: "red" }];

  test.each<[string, SeedRow[], string]>([
    ["blocked survives non-lifecycle cleanup after run-end", [blocked, cleanup], "blocked"],
    ["a dispatch after a blocked run-end restores pending", [blocked, dispatch(2)], "pending"],
    ["a park after a blocked run-end records parked", [blocked, park], "parked"],
    ["cleanup after dispatch without a run-end preserves pending", [cleanup], "pending"],
  ])("%s", async (_name, afterDispatch, prior) => {
    const { repo, fake } = setup();
    saveGraph(repo, validateGraph({ version: 1, spec, tasks: [T("T1", { humanGate: true })] }));
    const journal = await seedMany(repo, runId, ["T1", "T2"], [dispatch(1), ...afterDispatch]);
    await runDaemon(repo, { adapters: [fake], runId, resume: true, graphChanged: true });
    const removal = journal.read().find((e) => e.event === "task-removed" && e.taskId === "T2");
    expect(removal?.data.prior).toBe(prior);
  });
});

describe("row 581 repair: removal table cells, ordering and artifact preservation", () => {
  test("the removal table records blocked, inert-approval parked and bucket-only undispatched tasks by their last prior state", async () => {
    const { repo, fake } = setup();
    await seedMany(repo, "run-table", ["T1", "T2", "T4"], [
      ["task-dispatch", "T2", { adapter: "fake", model: "fake-1", attempt: 1 }],
      ["task-dispatch", "T4", { adapter: "fake", model: "fake-1", attempt: 1 }],
      ["task-human", "T4", { kind: "gate-fail", reason: "red" }],
      ["task-approved", "T4", (j) => ({ release: "not-a-release", park: j.newestBinding("T4") })],
      // T3 was added by an earlier graph change and only ever appeared, undispatched, in a run-end bucket
      ["run-end", undefined, { done: [], failed: [], human: ["T4"], pending: [], blocked: ["T2", "T3"] }],
    ]);
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-table", resume: true, graphChanged: true });
    expect(s.done).toEqual(["T1"]);
    for (const id of ["T2", "T3", "T4"]) expect(buckets(s)).not.toContain(id);
    const removed = events(repo, "run-table").filter((e) => e.event === "task-removed");
    expect(removed.map((e) => [e.taskId, e.data.prior])).toEqual([["T2", "blocked"], ["T3", "undispatched"], ["T4", "parked"]]);
  });

  test("a removed parked task keeps its worktree and branch through the run-end cleanup the dead-run sweep shares", async () => {
    const { repo, fake } = setup();
    await seed(repo, "run-keep", [
      ["task-dispatch", { adapter: "fake", model: "fake-1", attempt: 1 }],
      ["task-human", { kind: "gate-fail", reason: "red" }],
    ]);
    const branch = "tickmarkr/run-keep--T2";
    const dir = worktreePath(repo, branch);
    await sh(`git worktree add -q -b '${branch}' '${dir}'`, repo);
    expect(existsSync(dir)).toBe(true);
    await runDaemon(repo, { adapters: [fake], runId: "run-keep", resume: true, graphChanged: true });
    expect(existsSync(dir)).toBe(true);
    expect((await sh(`git rev-parse --verify -q 'refs/heads/${branch}'`, repo)).code).toBe(0);
  });

  test("a removed parked task with an enacted scope amendment is removed before the scope replay and its rehash", async () => {
    const { repo, loadedHash, fake } = setup();
    await seedMany(repo, "run-amended", ["T1", "T2"], [
      ["task-dispatch", "T2", { adapter: "fake", model: "fake-1", attempt: 1 }],
      ["task-human", "T2", { kind: "scope-request" }],
      ["task-approved", "T2", (j) => { const park = j.newestBinding("T2")!; return { release: "scope-request", park, amendment: {
        from: STALE_HASH, to: "beefbeefbeefbeef", beforeFiles: [], files: ["t2-grant.txt"], parkLine: park.line } }; }],
      ["task-dispatch", "T2", { adapter: "fake", model: "fake-1", attempt: 2 }],
      ["task-human", "T2", { kind: "gate-fail", reason: "red" }],
    ]);
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-amended", resume: true, graphChanged: true });
    expect(s.done).toEqual(["T1"]);
    const tail = launchRows(events(repo, "run-amended"));
    expect(tail[0]).toMatchObject({ event: "task-removed", taskId: "T2", data: { prior: "parked", graph: loadedHash } });
    expect(tail.filter((e) => e.event === "graph-rehash").map((e) => e.data.to)).toEqual([loadedHash]);
  });

  test("a retained task's reapplied scope grant journals its replay rehash after a removed sibling's task-removed row", async () => {
    const { repo, fake } = setup();
    const t1 = validateGraph({ version: 1, spec, tasks: [T("T1")] }).tasks[0]!;
    await seedMany(repo, "run-sibling", ["T1", "T2"], [
      ["task-dispatch", "T1", { adapter: "fake", model: "fake-1", attempt: 1 }],
      ["task-human", "T1", { kind: "scope-request" }],
      ["task-approved", "T1", (j) => { const park = j.newestBinding("T1")!; return { release: "scope-request", park, amendment: {
        from: STALE_HASH, to: "beefbeefbeefbeef", beforeFiles: t1.files, files: [...t1.files, "t1.txt"], parkLine: park.line,
        definition: taskDefinitionFingerprint(t1) } }; }],
      ["task-dispatch", "T2", { adapter: "fake", model: "fake-1", attempt: 1 }],
    ]);
    await runDaemon(repo, { adapters: [fake], runId: "run-sibling", resume: true, graphChanged: true });
    const ev = events(repo, "run-sibling");
    const tail = launchRows(ev);
    const rehashes = tail.filter((e) => e.event === "graph-rehash");
    expect(tail[0]).toMatchObject({ event: "task-removed", taskId: "T2" });
    expect(rehashes.some((e) => e.data.replay === true)).toBe(true);
    // the tombstone names the hash the resume runs under: the last rehash's target, not the loaded file's bare hash
    expect(tail[0]!.data.graph).toBe(rehashes.at(-1)!.data.to);
    expect(ev.slice(0, ev.indexOf(tail[0]!)).filter((e) => e.event === "graph-rehash" && e.data.replay === true)).toEqual([]);
  });

  test("a resume whose legacy predecessor already recorded the loaded hash still ends its removal rows on a rehash row", async () => {
    const { repo, loadedHash, fake } = setup();
    // run 9182's shape: the old code journaled the rehash to the loaded graph, then died on unknown task T2
    await seedMany(repo, "run-legacy", ["T1", "T2"], [
      ["task-dispatch", "T2", { adapter: "fake", model: "fake-1", attempt: 1 }],
      ["graph-rehash", undefined, { from: STALE_HASH, to: loadedHash }],
    ]);
    await runDaemon(repo, { adapters: [fake], runId: "run-legacy", resume: true, graphChanged: true });
    const tail = launchRows(events(repo, "run-legacy"));
    expect(tail.map((e) => e.event).slice(0, 2)).toEqual(["task-removed", "graph-rehash"]);
    expect(tail[1]!.data).toMatchObject({ from: loadedHash, to: loadedHash });
  });
});
