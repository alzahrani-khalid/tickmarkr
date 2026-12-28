import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { writeDoctor } from "../../src/adapters/registry.js";
import type { BillingChannel, WorkerAdapter } from "../../src/adapters/types.js";
import { plan, planCommand, type PlanTaskRow } from "../../src/cli/commands/plan.js";
import type { VitestListResult } from "../../src/gates/acceptance.js";
import { graphDefinitionHash, loadGraph, saveGraph, tickmarkrDir } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { RoutingError } from "../../src/route/router.js";
import { Journal } from "../../src/run/journal.js";
import { makeRepo } from "../helpers/tmprepo.js";

const channels: BillingChannel[] = [
  { adapter: "fake", vendor: "fake-a", model: "fake-1", channel: "sub", tier: "frontier" },
  { adapter: "fake", vendor: "fake-b", model: "fake-2", channel: "api", tier: "frontier" },
];
const adapter = {
  id: "fake",
  vendor: "fake-a",
  probe: async () => ({ installed: true, authed: true, models: [] }),
  channels: () => channels,
} as unknown as WorkerAdapter;

const noTests = async (): Promise<VitestListResult> => ({ status: "listed", tests: [] });

// T1 routes, T2 hits a config map pin to an absent model (RoutingError), T3 names an unlisted test oracle.
function rowsRepo(): string {
  const repo = makeRepo({ "keep.txt": "x\n" });
  saveGraph(repo, validateGraph({
    version: 1,
    spec: { source: "prd", paths: ["fixture"], hash: "fixture" },
    tasks: [
      { id: "T1", title: "routed task", goal: "g", shape: "chore", complexity: 2, acceptance: ["judge me", "and me"] },
      { id: "T2", title: "unroutable task", goal: "g", shape: "migration", complexity: 2, acceptance: ["a"] },
      { id: "T3", title: "refused task", goal: "g", shape: "chore", complexity: 2, acceptance: [{ oracle: "test", test: "missing oracle" }] },
    ],
  }));
  const probedAt = "2026-08-30T00:00:00.000Z";
  writeDoctor(repo, {
    fake: {
      installed: true,
      authed: true,
      models: [],
      modelAuth: { "fake-1": { authed: true, probedAt }, "fake-2": { authed: true, probedAt } },
    },
  });
  writeFileSync(join(tickmarkrDir(repo), "config.yaml"), [
    "judge: { adapter: fake, model: fake-1 }",
    "routing:",
    "  map:",
    "    migration:",
    "      pin: { via: fake, model: absent }",
    "",
  ].join("\n"));
  return repo;
}

const planned = (repo: string, onTask?: (row: PlanTaskRow) => void) =>
  plan([], repo, [adapter], undefined, { listTests: noTests, ...(onTask ? { onTask } : {}) });

test("the plan command exits 1 and names the tasks that cannot start, unless their run has already ended them (row 598)", async () => {
  const command = (repo: string) => planCommand([], repo, [adapter], { listTests: noTests });
  const repo = rowsRepo();
  const stuck = await command(repo);
  expect(stuck.code).toBe(1);
  expect(stuck.out).toContain("not ready: 2 of 3 tasks cannot start (T2, T3). The lines with !! say why.");
  expect(stuck.out).not.toContain("no doctor results");

  // A task that its run already ended does not start again, so it holds nothing up.
  const graph = loadGraph(repo);
  const journal = Journal.create(repo, "run-20261228-100000-0000000000000598");
  journal.append("run-start", undefined, { runId: journal.runId, graphDefinitionHash: graphDefinitionHash(graph) });
  for (const id of ["T2", "T3"]) journal.append("task-failed", id, { error: "stopped" });
  saveGraph(repo, { ...graph, tasks: graph.tasks.map((task) => (task.id === "T1" ? task : { ...task, status: "failed" })) });
  const ended = await command(repo);
  expect([ended.code, ended.out.includes("not ready:")]).toEqual([0, false]);

  const routed = { ...graph, tasks: graph.tasks.slice(0, 1) };
  saveGraph(repo, routed);
  expect(await command(repo)).toEqual({ out: await planned(repo), code: 0, report: true });

  // A checked box in the spec says that a task is done, and no run knows of it.
  const boxed = { ...graph, tasks: graph.tasks.map((task) => (task.id === "T1" ? task : { ...task, goal: `${task.goal} again`, status: "done" as const })) };
  saveGraph(repo, boxed);
  expect((await command(repo)).code).toBe(0);

  // Compiled again after a run that finished everything, the tasks are for a new run.
  // T1 is a checked box, which leaves no row in the journal.
  const over = Journal.create(repo, "run-20261228-110000-0000000000000598");
  over.append("run-start", undefined, { runId: over.runId, graphDefinitionHash: graphDefinitionHash(boxed) });
  for (const id of ["T2", "T3"]) over.append("task-done", id, {});
  saveGraph(repo, { ...boxed, tasks: boxed.tasks.map((task) => ({ ...task, status: task.id === "T1" ? "done" as const : "pending" as const })) });
  const anew = await command(repo);
  expect(anew.code).toBe(1);
  expect(anew.out).toContain("not ready: 2 of 3 tasks cannot start (T2, T3).");
  // The same holds when T1's box is no longer checked: the run says itself that nothing was left.
  over.append("run-end", undefined, { done: ["T1", "T2", "T3"], failed: [], human: [], blocked: [], pending: [] });
  saveGraph(repo, { ...boxed, tasks: boxed.tasks.map((task) => ({ ...task, status: "pending" as const })) });
  expect((await command(repo)).out).toContain("not ready: 2 of 3 tasks cannot start (T2, T3).");
  saveGraph(repo, routed);

  // Without doctor results nothing can be routed, and the plan says what is missing.
  rmSync(join(tickmarkrDir(repo), "doctor.json"));
  const blind = await command(repo);
  expect(blind.code).toBe(1);
  expect(blind.out).toContain("not ready: 1 of 1 task cannot start (T1). The lines with !! say why. This folder has no doctor results: run `tickmarkr doctor`.");
});

test("a plan that cannot start is printed to standard output like any other, and an error is not", () => {
  const root = join(import.meta.dirname, "../..");
  const cli = (cwd: string) => spawnSync(process.execPath, ["--import", pathToFileURL(join(root, "node_modules/tsx/dist/loader.mjs")).href, join(root, "src/cli/index.ts"), "plan"],
    { cwd, encoding: "utf8", timeout: 60_000 });
  const repo = makeRepo({ "keep.txt": "x\n" });
  const nothing = cli(repo);
  expect([nothing.status, nothing.stdout], nothing.stderr).toEqual([1, ""]);
  expect(nothing.stderr).toContain("tickmarkr plan:");
  saveGraph(repo, validateGraph({ version: 1, spec: { source: "prd", paths: ["fixture"], hash: "fixture" },
    tasks: [{ id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] }] }));
  writeDoctor(repo, {});
  const stuck = cli(repo);
  expect(stuck.status, stuck.stderr).toBe(1);
  expect(stuck.stdout).toContain("not ready: 1 of 1 task cannot start (T1).");
  expect(stuck.stderr).not.toContain("not ready");
}, 120_000);

describe("plan per-task callback", () => {
  test("plan given a per-task callback over a graph holding a routed task, an unroutable task and a pre-dispatch refusal calls it once per task in graph order, with the routed worker and the exact printed judge and review seat strings on the routed task, and with no worker and the printed reason on the other two, so a callback that skips a branch or reorders tasks fails", async () => {
    const repo = rowsRepo();
    const rows: PlanTaskRow[] = [];
    const out = await planned(repo, (row) => rows.push(row));

    expect(rows.map((r) => r.id)).toEqual(["T1", "T2", "T3"]);
    const [routed, unroutable, refused] = rows;

    expect(routed).toEqual({
      id: "T1",
      title: "routed task",
      shape: "chore",
      acceptance: 2,
      worker: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" },
      // Rows 362 and 367 R5 (D-2187): the configured judge fake:fake-1 is the routed author, so the run's
      // judge — and plan's — is the seat resolver's independent pick, as at the base.
      judge: "fake:fake-2",
      review: "fake:fake-2 — reviewPolicy full",
    });
    // The seat strings are exactly what plan prints after "judge: " / "review: ", minus the cost suffix.
    expect(out).toContain(`    judge: ${routed!.judge} ~$`);
    expect(out).toContain(`    review: ${routed!.review} ~$`);

    expect(unroutable!.worker).toBeUndefined();
    expect(unroutable!.judge).toBeUndefined();
    expect(unroutable!.review).toBeUndefined();
    expect(unroutable).toMatchObject({ id: "T2", title: "unroutable task", shape: "migration", acceptance: 1 });
    expect(unroutable!.blocked).toContain("pinned fake:absent not available");
    expect(out).toContain(`  T2     migration  !! ${unroutable!.blocked}\n`);

    expect(refused!.worker).toBeUndefined();
    expect(refused).toMatchObject({ id: "T3", title: "refused task", shape: "chore", acceptance: 1 });
    expect(refused!.blocked).toBe(`acceptance oracle "missing oracle" matches zero runner-listed test names`);
    expect(out).toContain(`  T3     chore      !! pre-dispatch refusal — ${refused!.blocked}\n`);
  });

  test("plan's returned text with a per-task callback equals its text without one, byte for byte, on the same graph and fleet, so a callback that adds or drops a printed line fails", async () => {
    const repo = rowsRepo();
    let calls = 0;
    const withCallback = await planned(repo, () => { calls++; });
    const without = await planned(repo);
    expect(calls).toBe(3);
    expect(withCallback).toBe(without);
  });

  test("a per-task callback that throws an Error, and one that throws the router's routing error class, each make plan reject with that same thrown object after one delivery and no delivery for later tasks, so a callback error caught as an unroutable task fails", async () => {
    for (const thrown of [new Error("callback failed"), new RoutingError("callback routing failure")]) {
      const repo = rowsRepo();
      const seen: string[] = [];
      let caught: unknown;
      try {
        await planned(repo, (row) => { seen.push(row.id); throw thrown; });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBe(thrown);
      expect(seen).toEqual(["T1"]);
    }
  });
});
