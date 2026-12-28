import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setOnLiveRun } from "../../../src/cli/commands/run-set.js";
import { status } from "../../../src/cli/commands/status.js";
import { shq } from "../../../src/adapters/types.js";
import { loadGraph, saveGraph } from "../../../src/graph/graph.js";
import { runDaemon } from "../../../src/run/daemon.js";
import { FORK_CAP_ENV } from "../../../src/run/git.js";
import { Journal, physicalLine, type JournalEvent } from "../../../src/run/journal.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../../helpers/tmprepo.js";
import { releaseAll, workerBarrier, type WorkerBarrier } from "../../helpers/worker-barrier.js";

// Twelve cores: one task's workers may use 4 test forks, two 2, three or four 1, and the machine carries four tasks.
const host = vi.hoisted(() => ({ cores: 12 }));
vi.mock("node:os", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:os")>(),
  availableParallelism: () => host.cores,
}));

const saved = { [FORK_CAP_ENV]: process.env[FORK_CAP_ENV], BASH_ENV: process.env.BASH_ENV };
beforeEach(() => { delete process.env[FORK_CAP_ENV]; host.cores = 12; });
afterEach(() => { for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });

/** A repository whose workers write down the fork cap they were given; those in `held` then wait for their barrier. */
function workers(ids: string[], held: Record<string, WorkerBarrier> = {}, over: Record<string, Record<string, unknown>> = {}, config = "concurrency: 1\n") {
  const caps = makeTestTempDir("tickmarkr-slots-");
  // A startup file with a cap of its own, read by the driver's shell and by the dispatch script, and not by the worker's own.
  process.env.BASH_ENV = join(caps, "bash-env");
  writeFileSync(process.env.BASH_ENV, `export SLOTS_SHELLS="x$SLOTS_SHELLS"; [ \${#SLOTS_SHELLS} -gt 2 ] || export ${FORK_CAP_ENV}=64\n`);
  const step = (id: string) => ({
    shell: [`printf %s "$${FORK_CAP_ENV}" > ${shq(join(caps, id))}`, ...(held[id] ? [held[id].hold] : []), `echo ${id} > ${id}.txt`, `${COMMIT} ${id}`].join(" && "),
    result: { ok: true, summary: id },
  });
  const made = setupRepo(ids.map((id) => T(id, over[id])), { tasks: Object.fromEntries(ids.map((id) => [id, [step(id)]])) }, config);
  return { ...made, cap: (id: string) => existsSync(join(caps, id)) ? readFileSync(join(caps, id), "utf8") : undefined };
}
const rows = (repo: string, runId: string) => Journal.open(repo, runId).read();
const of = (events: readonly JournalEvent[], event: string) => events.filter((e) => e.event === event);
const at = (events: readonly JournalEvent[], event: string, taskId?: string) =>
  events.findIndex((e) => e.event === event && (taskId === undefined || e.taskId === taskId));
const decision = (event: JournalEvent | undefined) => (event?.data.effectivePolicy as { concurrency: number; concurrencyDecision: Record<string, unknown> });

test("a raised count starts waiting tasks while the only slot is full, gives them their own share of the machine, and stops nothing", async () => {
  const runId = "run-slots-raise";
  const a = workerBarrier("raise-A");
  const { repo, fake, cap } = workers(["A", "B", "C"], { A: a });
  const started = new Set<string>();
  let said: Promise<string> | undefined;
  let status3 = "";
  const summary = await runDaemon(repo, { adapters: [fake], runId, narrate: (e) => {
    if (e.event !== "task-dispatch") return;
    started.add(e.taskId!);
    if (e.taskId === "A") said = setOnLiveRun("concurrency=3", repo);
    if (started.size === 3) void status([runId], repo).then((text) => { status3 = text; a.release(e); });
  } }).finally(() => releaseAll(a));
  expect(summary.done.sort()).toEqual(["A", "B", "C"]);
  expect(await said).toBe(`run ${runId} now works on 3 tasks at once (was 1); tasks already running go on`);
  expect(status3).toMatch(/concurrency 3 \(was 1, changed \d\d:\d\d:\d\d\)/);

  const events = rows(repo, runId);
  expect(decision(of(events, "run-start")[0])).toMatchObject({ concurrency: 1, concurrencyDecision: { requested: 1, source: "config", chosen: 1, warnings: ["idle-width"] } });
  const changed = of(events, "concurrency-changed");
  expect(changed).toHaveLength(1);
  expect(changed[0]!.data).toMatchObject({ from: 1, to: 3, inflight: 1, request: at(events, "concurrency-set") + 1, decision: { requested: 3, source: "set", chosen: 3 } });
  for (const id of ["B", "C"]) expect(at(events, "task-dispatch", id), id).toBeLessThan(at(events, "worker-result", "A"));
  expect(of(events, "task-dispatch").map((e) => `${e.taskId} ${e.data.slots}`).sort()).toEqual(["A 1", "B 3", "C 3"]);
  expect(["A", "B", "C"].map(cap)).toEqual(["4", "1", "1"]);
  expect(at(events, "baseline-capacity-mismatch")).toBe(-1);
});

test("a lowered count ends no task and starts none until enough have ended", async () => {
  const runId = "run-slots-lower";
  const held = { A: workerBarrier("lower-A"), B: workerBarrier("lower-B"), C: workerBarrier("lower-C") };
  const { repo, fake } = workers(["A", "B", "C", "D"], held);
  const started = new Set<string>();
  const summary = await runDaemon(repo, { adapters: [fake], runId, concurrency: 3, narrate: (e) => {
    if (e.event === "task-dispatch" && started.add(e.taskId!).size === 3) Journal.open(repo, runId).append("concurrency-set", undefined, { requested: 1 });
    if (e.event === "concurrency-changed") for (const each of Object.values(held)) each.release(e);
  } }).finally(() => releaseAll(...Object.values(held)));
  expect(summary.done.sort()).toEqual(["A", "B", "C", "D"]);
  const events = rows(repo, runId);
  expect(decision(of(events, "run-start")[0]).concurrencyDecision).toMatchObject({ requested: 3, source: "flag" });
  expect(of(events, "concurrency-changed").map((e) => [e.data.from, e.data.to, e.data.inflight])).toEqual([[3, 1, 3]]);
  const last = at(events, "task-dispatch", "D");
  for (const id of ["A", "B", "C"]) expect(at(events, "task-done", id), id).toBeLessThan(last);
  expect(events[last]!.data.slots).toBe(1);
  expect(of(events, "task-dispatch")).toHaveLength(4);
});

test("a request nobody can read changes nothing and is answered with its line", async () => {
  const runId = "run-slots-refused";
  const a = workerBarrier("refused-A");
  const { repo, fake } = workers(["A", "B"], { A: a });
  await runDaemon(repo, { adapters: [fake], runId, narrate: (e) => {
    if (e.event === "task-dispatch" && e.taskId === "A") Journal.open(repo, runId).append("concurrency-set", undefined, { requested: 0 });
    if (e.event === "concurrency-set-refused") a.release(e);
  } }).finally(() => releaseAll(a));
  const events = rows(repo, runId);
  expect(of(events, "concurrency-set-refused").map((e) => e.data.request)).toEqual([at(events, "concurrency-set") + 1]);
  expect(at(events, "concurrency-changed")).toBe(-1);
  expect(at(events, "task-dispatch", "B")).toBeGreaterThan(at(events, "worker-result", "A"));
});

test("a request for auto counts the work an approval beside it releases", async () => {
  const runId = "run-slots-approved";
  const a = workerBarrier("approved-A");
  const behind = ["C", "D", "E", "F"];
  const { repo, fake } = workers(["B", "A", ...behind], { A: a }, { B: { humanGate: true }, ...Object.fromEntries(behind.map((id) => [id, { deps: ["B"] }])) });
  const summary = await runDaemon(repo, { adapters: [fake], runId, narrate: (e) => {
    if (e.event === "task-dispatch" && e.taskId === "A") {
      const journal = Journal.open(repo, runId);
      journal.append("task-approved", "B", { by: "test", park: journal.newestBinding("B") });
      journal.append("concurrency-set", undefined, { requested: "auto" });
    }
    if (e.event === "concurrency-changed") a.release(e);
  } }).finally(() => releaseAll(a));
  expect(summary.done.sort()).toEqual(["A", "B", ...behind]);
  expect(of(rows(repo, runId), "concurrency-changed").map((e) => [e.data.from, e.data.to])).toEqual([[1, 4]]);
});

test("auto starts as many tasks as the graph can use, and one at a time on a machine that carries one", async () => {
  const a = workerBarrier("auto-A");
  const wide = workers(["A", "B", "C"], { A: a }, {}, "concurrency: auto\n");
  const started = new Set<string>();
  await runDaemon(wide.repo, { adapters: [wide.fake], runId: "run-slots-auto", narrate: (e) => {
    if (e.event === "task-dispatch" && started.add(e.taskId!).size === 3) a.release(e);
  } }).finally(() => releaseAll(a));
  const events = rows(wide.repo, "run-slots-auto");
  for (const id of ["B", "C"]) expect(at(events, "task-dispatch", id), id).toBeLessThan(at(events, "worker-result", "A"));
  expect(decision(of(events, "run-start")[0])).toMatchObject({ concurrency: 3, concurrencyDecision: { requested: "auto", chosen: 3, rule: "auto-graph", warnings: [] } });
  expect(wide.cap("C")).toBe("1");

  host.cores = 3;
  const small = workers(["A", "B"], {}, {}, "concurrency: auto\n");
  await runDaemon(small.repo, { adapters: [small.fake], runId: "run-slots-small" });
  const one = rows(small.repo, "run-slots-small");
  expect(decision(of(one, "run-start")[0])).toMatchObject({ concurrency: 1, concurrencyDecision: { rule: "auto-host" } });
  expect(at(one, "task-dispatch", "B")).toBeGreaterThan(at(one, "worker-result", "A"));
});

test("a request that lands while a resume with its own --concurrency starts is older than that flag, and is refused with the reason", async () => {
  const runId = "run-slots-crossed";
  const { repo, fake } = workers(["A", "B", "C"], {}, { B: { humanGate: true }, C: { humanGate: true } });
  await runDaemon(repo, { approvalWindowMs: 1, adapters: [fake], runId });
  const resume = async (concurrency?: number) => {
    const graph = loadGraph(repo);
    saveGraph(repo, { ...graph, tasks: graph.tasks.map((task) => task.id === "C" ? { ...task, goal: `${task.goal} again` } : task) });
    // The resume says that the graph changed before it says that it runs: between the two it has read the journal already.
    await runDaemon(repo, { approvalWindowMs: 1, adapters: [fake], runId, resume: true, graphChanged: true, concurrency, narrate: (e) => {
      if (e.event === "graph-rehash") Journal.open(repo, runId).append("concurrency-set", undefined, { requested: 4 });
    } });
    const events = rows(repo, runId);
    return events.slice(events.map((e) => e.event).lastIndexOf("concurrency-set"));
  };
  const flagged = await resume(1);
  expect(of(flagged, "concurrency-set-refused").map((e) => e.data.reason)).toEqual(["resumed with --concurrency 1 after it"]);
  expect(of(flagged, "concurrency-changed")).toEqual([]);
  // Without a flag there is no newer word than the request.
  expect(of(await resume(), "concurrency-changed").map((e) => [e.data.from, e.data.to])).toEqual([[1, 4]]);
});

test("a resume keeps the count it was last told, also one no daemon lived to act on, until a flag says otherwise", async () => {
  const runId = "run-slots-resume";
  const { repo, fake } = workers(["A", "B", "C"], {}, { B: { humanGate: true }, C: { humanGate: true } });
  await runDaemon(repo, { approvalWindowMs: 1, adapters: [fake], runId });
  const journal = Journal.open(repo, runId);
  journal.append("concurrency-set", undefined, { requested: 2 });
  journal.append("concurrency-set", undefined, { requested: "lots" });
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await runDaemon(repo, { approvalWindowMs: 1, adapters: [fake], runId, resume: true });
    expect(stderr.mock.calls.join("")).toContain("tickmarkr: concurrency 2 kept from run --set; resume with --concurrency changes it\n");
    stderr.mockClear();
    await runDaemon(repo, { approvalWindowMs: 1, adapters: [fake], runId, resume: true, concurrency: "auto" });
    expect(stderr.mock.calls.join("")).not.toContain("kept from");
    await runDaemon(repo, { approvalWindowMs: 1, adapters: [fake], runId, resume: true });
    expect(stderr.mock.calls.join("")).toContain("tickmarkr: concurrency auto kept from this run's --concurrency;");
  } finally { stderr.mockRestore(); }
  expect(of(rows(repo, runId), "run-resume").map((e) => { const { requested, source, chosen } = decision(e).concurrencyDecision; return [requested, source, chosen, decision(e).concurrency]; }))
    .toEqual([[2, "set", 2, 2], ["auto", "flag", 2, 2], ["auto", "flag", 2, 2]]); // B and C wait for an approval, and then run together
  // The session after the one that was asked answers, once.
  const first = physicalLine(rows(repo, runId), at(rows(repo, runId), "concurrency-set"));
  expect(of(rows(repo, runId), "concurrency-changed").map((e) => [e.data.request, e.data.from, e.data.to])).toEqual([[first, 2, 2]]);
  expect(of(rows(repo, runId), "concurrency-set-refused").map((e) => e.data)).toEqual([{ request: first + 1, reason: "neither a positive integer nor auto" }]);
  journal.append("concurrency-set", undefined, { requested: 3 });
  await runDaemon(repo, { approvalWindowMs: 1, adapters: [fake], runId, resume: true, concurrency: 1 });
  expect(of(rows(repo, runId), "concurrency-changed")).toHaveLength(1);
  expect(of(rows(repo, runId), "concurrency-set-refused").at(-1)!.data.reason).toBe("resumed with --concurrency 1 after it");
});
