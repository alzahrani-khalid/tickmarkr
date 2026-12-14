import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { approve } from "../../src/cli/commands/approve.js";
import { graphDefinitionHash, graphPath, loadGraph, saveGraph } from "../../src/graph/graph.js";
import { type RunGraph } from "../../src/graph/schema.js";
import { runDaemon } from "../../src/run/daemon.js";
import { resetHostLatencySampleForTests, setHostLatencySampleForTests } from "../../src/run/host-health.js";
import { Journal, pendingRemovalTransition, recordedGraphDefinitionHash, replayScopeAmendments, SCOPE_LAPSE_EVENT } from "../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

beforeEach(() => { setHostLatencySampleForTests(async () => 20); });
afterEach(() => { resetHostLatencySampleForTests(); });

const refuse = (path: string) => ({ shell: "true", result: { ok: false, summary: `Cannot edit ${path} outside files[] allowlist` } });
const succeed = { shell: `echo fixed > owned.txt && ${COMMIT} fixed`, result: { ok: true, summary: "fixed" } };
const ACCEPT = [{ oracle: "command", command: "test -f base.txt" }];

/** A run whose T1 holds one production grant per path, the run ended with T1 approved and pending. */
async function granted(id: string, grants: string[], later: object[]) {
  const fixture = setupRepo([T("T1", {
    files: ["owned.txt"], acceptance: ACCEPT, gates: ["build", "test", "lint", "evidence", "scope", "acceptance"],
  })], { tasks: { T1: [...grants.map(refuse), ...later] } });
  for (const path of ["needed.txt", "other.txt"]) writeFileSync(join(fixture.repo, path), "needs repair\n");
  execFileSync("git", ["add", "-A"], { cwd: fixture.repo });
  execFileSync("git", ["commit", "--no-gpg-sign", "-m", "seed requested paths"], { cwd: fixture.repo });
  const base = loadGraph(fixture.repo);
  for (const [i, path] of grants.entries()) {
    await runDaemon(fixture.repo, { adapters: [fixture.fake], runId: id, resume: i > 0, approvalWindowMs: 1 });
    await approve([id, "T1", "--files", path], fixture.repo);
  }
  const journal = Journal.open(fixture.repo, id);
  const resume = (graphChanged: boolean) =>
    runDaemon(fixture.repo, { adapters: [fixture.fake], runId: id, resume: true, graphChanged, approvalWindowMs: 1 });
  const recompile = (over: Record<string, unknown>): RunGraph => {
    const graph = { ...base, tasks: base.tasks.map((t) => t.id === "T1" ? { ...t, ...over } : t) } as RunGraph;
    saveGraph(fixture.repo, graph);
    return graph;
  };
  const lapses = () => journal.read().filter((e) => e.event === SCOPE_LAPSE_EVENT);
  const dispatchFiles = () => journal.read().filter((e) => e.event === "task-dispatch" && e.taskId === "T1").at(-1)?.data.files;
  const rows = () => journal.read();
  const incorporations = () => rows().flatMap((row) => row.data.incorporatedScope ?? []);
  const bytes = () => readFileSync(join(journal.dir, "journal.jsonl"));
  const dispatches = () => rows().filter((row) => row.event === "task-dispatch");
  const parks = () => rows().flatMap((row) => row.data.amendment ? [(row.data.amendment as { parkLine: number }).parkLine] : []);
  return { ...fixture, base, journal, resume, recompile, lapses, dispatchFiles, incorporations, bytes, dispatches, parks };
}

test("graph release preserves incorporated grant coverage and refuses before mutation when carried approved paths lack coverage", async () => {
  const run = await granted("run-scope-fold", ["needed.txt"], [succeed]);
  expect(replayScopeAmendments(run.base, run.journal.read(), true).tasks[0]!.files).toEqual(["owned.txt", "needed.txt"]);
  const before = run.bytes();
  for (const [files, missing] of [
    [["owned.txt", "unrelated.txt"], "needed.txt"],
    [["needed.txt", "unrelated.txt"], "owned.txt"],
  ] as const) {
    run.recompile({ files, goal: "changed" });
    const graph = readFileSync(graphPath(run.repo));
    await expect(run.resume(true)).rejects.toThrow(new RegExp(`T1.*${missing}.*Fold.*files.*--graph-changed`));
    expect(run.bytes()).toEqual(before);
    expect(readFileSync(graphPath(run.repo))).toEqual(graph);
  }

  const files = ["owned.txt", "need*.txt", "extra.txt"];
  const folded = run.recompile({ files, goal: "changed" });
  expect((await run.resume(true)).done).toEqual(["T1"]);
  expect(run.dispatchFiles()).toEqual(files);
  expect(run.incorporations()).toEqual([{ taskId: "T1", park: run.parks()[0] }]);
  expect(run.lapses()).toEqual([]);
  expect(recordedGraphDefinitionHash(run.journal.read())).toBe(graphDefinitionHash(folded));
  expect(replayScopeAmendments(folded, run.journal.read()).tasks[0]!.files).toEqual(files);
  expect(replayScopeAmendments(folded, run.journal.read(), true).tasks[0]!.files).toEqual(files);
}, 180_000);

test("repeated and interrupted resumes preserve effective grant history and become dispatchable only after the named fold remedy", async () => {
  const run = await granted("run-scope-fold-interrupted", ["needed.txt", "other.txt"], [succeed]);
  const dispatches = run.dispatches().length;
  run.recompile({ goal: "changed", files: ["owned.txt", "needed.txt"] });
  const before = run.bytes();
  for (const release of [true, false, false, true]) {
    await expect(run.resume(release)).rejects.toThrow(release ? /T1.*other.txt.*Fold.*--graph-changed/ : /T1.*--graph-changed/);
    expect(run.bytes()).toEqual(before);
  }

  const files = ["owned.txt", "needed.txt", "other.txt", "extra.txt"];
  run.recompile({ goal: "changed", files });
  const append = Journal.prototype.append;
  const cut = vi.spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, event, taskId, data) {
    if (event === "run-resume") throw new Error("interrupted after graph publication");
    return append.call(this, event, taskId, data);
  });
  try {
    await expect(run.resume(true)).rejects.toThrow("interrupted after graph publication");
  } finally { cut.mockRestore(); }

  expect(pendingRemovalTransition(run.journal.read())?.published).toBeDefined();
  expect(run.dispatches()).toHaveLength(dispatches);
  const history = run.parks().map((park) => ({ taskId: "T1", park }));
  expect(run.incorporations()).toEqual(history);
  expect((await run.resume(false)).done).toEqual(["T1"]);
  expect((await run.resume(false)).done).toEqual(["T1"]);
  expect(run.dispatches()).toHaveLength(dispatches + 1);
  expect(run.dispatchFiles()).toEqual(files);
  expect(run.incorporations()).toEqual(history);
  expect(run.lapses()).toEqual([]);
  expect(pendingRemovalTransition(run.journal.read())).toBeUndefined();
}, 240_000);
