// Queue row 550: the board draws the tasks a resumed run works on, over a journal and folder a real runDaemon wrote.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { readRunBoard } from "../../src/board/read.js";
import { runTruth } from "../../src/board/run-truth.js";
import { summarize } from "../../src/board/summarize.js";
import { loadGraph, saveGraph } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { approve } from "../../src/cli/commands/approve.js";
import { renderMarkdownRecord, report } from "../../src/cli/commands/report.js";
import { stats } from "../../src/cli/commands/stats.js";
import { gateStates, status } from "../../src/cli/commands/status.js";
import { buildProofBundle } from "../../src/report/bundle.js";
import { runDaemon } from "../../src/run/daemon.js";
import { foldOwedChecks, Journal, taskOutcomes, type JournalEvent } from "../../src/run/journal.js";
import { readOperatorState } from "../../src/run/operator-state.js";
import { resumeStatuses } from "../../src/run/resume-statuses.js";
import { renderBoard } from "../../src/tui/cockpit/board.js";
import { deriveRunDecisions } from "../../src/tui/cockpit/decision-actions.js";
import { deriveHomeView } from "../../src/tui/cockpit/home-view.js";
import { runSummaryLine } from "../../src/tui/cockpit/run-view.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const RUN = "run-20261228-090000-0000000000000550";
const work = (name: string) => [{ shell: `echo ${name} > ${name}.txt && ${COMMIT} ${name}`, result: { ok: true, summary: name } }];

test("after a resume on a changed graph the board shows the added task, its dependents wait for it, and the removed task is gone", { timeout: 120_000 }, async () => {
  const last = T("T3", { humanGate: true, deps: ["T1"] });
  const dropped = T("T4", { humanGate: true, deps: ["T3"] });
  const { repo, fake } = setupRepo([T("T1"), last, dropped], { tasks: { T1: work("one"), T2: work("two"), T3: work("three"), T4: work("four") } });
  const rows = () => {
    const board = readRunBoard(repo, [], [], Date.now() / 1000) as unknown as { tasks: { id: string; title: string; deps: string[]; state: string }[] };
    return board.tasks.map(({ id, title, deps }) => [id, title, deps]);
  };
  const snapshot = () => readFileSync(join(repo, ".tickmarkr", "runs", RUN, "graph.json"), "utf8");
  await runDaemon(repo, { adapters: [fake], runId: RUN });
  const started = snapshot();
  const before = [["T1", "T1", []], ["T3", "T3", ["T1"]], ["T4", "T4", ["T3"]]];
  expect(rows()).toEqual(before);

  // A plain resume changes nothing.
  await runDaemon(repo, { adapters: [fake], runId: RUN, resume: true });
  expect(rows()).toEqual(before);

  const change = (tasks: unknown[]) => saveGraph(repo, validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks }));
  change([T("T1", { status: "done" }), T("T2", { title: "added", humanGate: true, deps: ["T1"] }), { ...last, deps: ["T1", "T2"] }]);
  const resumed = await runDaemon(repo, { adapters: [fake], runId: RUN, resume: true, graphChanged: true });
  expect(resumed.human).toContain("T2");
  const after = [["T1", "T1", []], ["T2", "added", ["T1"]], ["T3", "T3", ["T1", "T2"]]];
  expect(rows()).toEqual(after);
  await runDaemon(repo, { adapters: [fake], runId: RUN, resume: true });
  expect(rows()).toEqual(after);
  // Resume and verify still read the tasks the run started on from graph.json.
  expect(snapshot()).toBe(started);
});

test("a task that came done from its spec is shown as done and holds no other task back", () => {
  const at = Date.parse("2026-12-28T09:00:00Z") / 1000;
  const rows = (status: string) => {
    const events = [{ ts: "2026-12-28T09:00:00.000Z", event: "run-start", data: { runId: RUN } }];
    const { tasks } = summarize(events, { tasks: [T("T1", { status }), T("T2", { deps: ["T1"] })] }, 1, true, at + 60);
    return tasks.map((task) => [task.id, task.state, task.now]);
  };
  expect(rows("done")).toEqual([["T1", "done", "done in the spec"], ["T2", "pending", expect.stringContaining("queued for a worker slot")]]);
  expect(rows("pending")).toEqual([["T1", "pending", expect.stringContaining("queued for a worker slot")], ["T2", "pending", expect.stringContaining("waits on T1")]]);
});

test("a task whose approval gate a changed graph took away needs no approval any more, on the board either", { timeout: 120_000 }, async () => {
  const id = "run-20261228-090100-0000000000000550";
  const { repo, fake } = setupRepo([T("T1", { humanGate: true })], { tasks: { T1: work("one"), T2: work("two") } });
  const board = () => {
    const { tasks, needsYou } = readRunBoard(repo, [], [], Date.now() / 1000) as unknown as { tasks: { id: string; state: string; now: string }[]; needsYou: { task: string }[] };
    return { states: tasks.map((task) => [task.id, task.state]), needs: needsYou.map((need) => need.task), now: tasks[0]!.now };
  };
  await runDaemon(repo, { adapters: [fake], runId: id });
  expect(board()).toMatchObject({ states: [["T1", "parked"]], needs: ["T1"] });
  saveGraph(repo, validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [T("T1", { deps: ["T2"] }), T("T2", { humanGate: true })] }));
  const resumed = await runDaemon(repo, { adapters: [fake], runId: id, resume: true, graphChanged: true });
  expect(resumed).toMatchObject({ human: ["T2"], blocked: ["T1"] });
  expect(board()).toMatchObject({ states: [["T1", "blocked"], ["T2", "parked"]], needs: ["T2"], now: expect.stringContaining("T2") });
  // The other readers of the run say so too, and there is nothing left to approve.
  const machine = JSON.parse(await status([id, "--json"], repo)) as { tasks: { id: string; state: string; now: { nextAction: string | null } }[]; parks: { taskId: string }[] };
  expect(machine).toMatchObject({ tasks: [{ id: "T1", state: "blocked" }, { id: "T2", state: "human" }], parks: [{ taskId: "T2" }] });
  expect(machine.tasks[0]!.now.nextAction ?? "").not.toContain("approve");
  const text = await status([id], repo);
  expect(text).toContain(`tickmarkr approve ${id} T2`);
  expect(text).not.toContain(`tickmarkr approve ${id} T1`);
  await expect(approve([id, "T1"], repo)).rejects.toThrow();
  // It stays so when the folder's copy of the graph cannot be read.
  const copy = join(repo, ".tickmarkr", "runs", id, "graph.resumed.json");
  rmSync(copy);
  mkdirSync(copy);
  expect(board()).toMatchObject({ states: [["T1", "pending"]], needs: [] });
});

test("a run does not take over what another run of the same tasks has done", { timeout: 120_000 }, async () => {
  const [first, second] = ["run-20261228-090200-0000000000000550", "run-20261228-090300-0000000000000550"];
  const tasks = [T("T1", { humanGate: true }), T("T2", { deps: ["T1"] })];
  const { repo, fake } = setupRepo(tasks, { tasks: { T1: work("one"), T2: work("two") } });
  const finish = async (runId: string) => {
    await approve([runId, "T1"], repo);
    return runDaemon(repo, { adapters: [fake], runId, resume: true });
  };
  const compiled = readFileSync(join(repo, ".tickmarkr", "graph.json"));
  await runDaemon(repo, { adapters: [fake], runId: first });
  writeFileSync(join(repo, ".tickmarkr", "graph.json"), compiled); // the same spec, compiled again
  await runDaemon(repo, { adapters: [fake], runId: second });
  expect((await finish(second)).done).toEqual(["T1", "T2"]);
  // Compiled again, the graph has lost what that run did. The resume that calls both tasks done says again that it was a run.
  writeFileSync(join(repo, ".tickmarkr", "graph.json"), compiled);
  await runDaemon(repo, { adapters: [fake], runId: second, resume: true });
  expect((await finish(first)).done).toEqual(["T1", "T2"]);
  expect(Journal.open(repo, first).read().filter((row) => row.event === "task-done").map((row) => row.taskId)).toEqual(["T1", "T2"]);
});

test("an approval that a changed graph still asks for stays on the board, and a task that the new spec calls done stays done", { timeout: 120_000 }, async () => {
  const id = "run-20261228-090400-0000000000000550";
  const { repo, fake } = setupRepo([T("T1", { humanGate: true }), T("T2", { deps: ["T1"] })], { tasks: { T1: work("one"), T2: work("two"), T3: work("three") } });
  await runDaemon(repo, { adapters: [fake], runId: id });
  // T2 was ticked off in the spec, and T3 is new.
  saveGraph(repo, validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [T("T1", { humanGate: true }), T("T2", { deps: ["T1"], status: "done" }), T("T3", { deps: ["T1"] })] }));
  expect(await runDaemon(repo, { adapters: [fake], runId: id, resume: true, graphChanged: true })).toMatchObject({ human: ["T1"], done: ["T2"], blocked: ["T3"] });
  const board = readRunBoard(repo, [], [], Date.now() / 1000) as unknown as { tasks: { id: string; state: string }[]; needsYou: { task: string }[] };
  expect(board.tasks.map((task) => [task.id, task.state])).toEqual([["T1", "parked"], ["T2", "done"], ["T3", "blocked"]]);
  expect(board.needsYou.map((need) => need.task)).toEqual(["T1"]);
  const rows = Journal.open(repo, id).read();
  expect(rows.filter((row) => row.event === "resume-released")).toEqual([]);
  expect(rows.filter((row) => row.event === "graph-change-park-kept").map((row) => row.taskId)).toEqual(["T1"]);
});

const graphOf = (...tasks: unknown[]) => validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks });

test.each([["an approval", true], ["no approval", false]])("a task that waited for its approval, with %s, is done once the spec calls it done", { timeout: 180_000 }, async (_name, approved) => {
  const id = `run-20261228-09050${approved ? 1 : 0}-0000000000000550`;
  const others = (status?: string) => [T("T2", { deps: ["T1"] }), T("T3", { deps: ["T1"], ...(status ? { status } : {}) })];
  const { repo, fake } = setupRepo([T("T1", { humanGate: true }), ...others()], { tasks: { T1: work("one"), T2: work("two"), T3: work("three") } });
  await runDaemon(repo, { adapters: [fake], runId: id });
  if (approved) await approve([id, "T1"], repo);
  // The tasks are the same, so no --graph-changed is needed. T3 never started: the run's end called it blocked.
  saveGraph(repo, graphOf(T("T1", { humanGate: true, status: "done" }), ...others("done")));
  expect(await runDaemon(repo, { adapters: [fake], runId: id, resume: true })).toMatchObject({ done: ["T1", "T2", "T3"], human: [], failed: [], blocked: [] });
  const rows = () => Journal.open(repo, id).read();
  expect(rows().filter((row) => row.event === "task-dispatch").map((row) => row.taskId)).toEqual(["T2"]);
  const shown = () => readRunBoard(repo, [], [], Date.now() / 1000) as unknown as { tasks: { id: string; state: string; now: string; bySpec?: true }[]; needsYou: unknown[] };
  expect(shown().tasks.map((task) => [task.id, task.state, task.bySpec])).toEqual([["T1", "done", true], ["T2", "done", undefined], ["T3", "done", true]]);
  expect(shown().tasks.map((task) => task.now)).toEqual(["done in the spec", expect.stringContaining("merged"), "done in the spec"]);
  expect(shown().needsYou).toEqual([]);
  const { tasks } = JSON.parse(await status([id, "--json"], repo)) as { tasks: { id: string; state: string }[] };
  expect(tasks.map((task) => [task.id, task.state])).toEqual([["T1", "completed"], ["T2", "merged"], ["T3", "completed"]]);
  // Every view of the run counts all three as done, and only T2 as merged by it.
  const { events } = Journal.open(repo, id).readSourced();
  const ended = readOperatorState({ events, graph: loadGraph(repo), basis: "b", owed: { basis: "b", fold: foldOwedChecks(events, repo) } });
  expect([ended.merged, ended.tasks.map((task) => task.bySpec), ended.lifecycle]).toEqual([1, [true, undefined, true], "COMPLETE"]);
  const cockpit = renderBoard({ runId: id, snapshot: ended, now: Date.now(), colour: false }, 160).join("\n");
  expect(cockpit).toContain("3 of 3 done in this graph");
  expect(cockpit).toContain("RUN ENDED — GREEN");
  expect(cockpit).not.toMatch(/queued|waiting on/);
  expect(deriveHomeView({ operator: ended, seats: { eligible: 1 } as never }).progressPercent).toBe(100);
  expect(buildProofBundle(id, events).tasks.map((task) => [task.taskId, task.outcome, task.source]).sort()).toEqual([["T1", "done", "spec"], ["T2", "done", undefined], ["T3", "done", "spec"]]);
  // A second resume has nothing to add.
  await runDaemon(repo, { adapters: [fake], runId: id, resume: true });
  expect(rows().filter((row) => row.event === "task-done").map((row) => [row.taskId, row.data.source])).toEqual([["T1", "spec"], ["T3", "spec"], ["T2", undefined]]);
});

test("a run whose spec calls a task done says so from its start, and a task between them holds nothing up", { timeout: 120_000 }, async () => {
  const id = "run-20261228-090700-0000000000000550";
  const tasks = [T("T1", { humanGate: true }), T("T2", { deps: ["T1"], status: "done" }), T("T3", { deps: ["T2"] })];
  const { repo, fake } = setupRepo(tasks, { tasks: { T1: work("one"), T3: work("three") } });
  expect(await runDaemon(repo, { adapters: [fake], runId: id })).toMatchObject({ done: ["T2", "T3"], human: ["T1"], blocked: [] });
  const { events } = Journal.open(repo, id).readSourced();
  expect(events.filter((row) => row.event === "task-done").map((row) => [row.taskId, row.data.source])).toEqual([["T2", "spec"], ["T3", undefined]]);
  const started = events.slice(0, events.findIndex((row) => row.taskId === "T3"));
  const shown = runTruth(summarize(started, { tasks }, 1, true, Date.now() / 1000), started).tasks;
  expect(shown.map((task) => [task.id, task.state, task.blocks])).toEqual([["T1", expect.any(String), []], ["T2", "done", ["T3"]], ["T3", "pending", []]]);
  const cockpit = renderBoard({ runId: id, snapshot: readOperatorState({ events: started, graph: loadGraph(repo) }), graph: loadGraph(repo), now: Date.now(), colour: false }, 160);
  expect(cockpit.find((line) => /\bT2\b.*T1/.test(line))).toContain("done in the spec");
  expect(deriveRunDecisions(Journal.open(repo, id), loadGraph(repo)).map((decision) => [decision.taskId, decision.blocks])).toEqual([["T1", []]]);
  await approve([id, "T1"], repo);
  await runDaemon(repo, { adapters: [fake], runId: id, resume: true });
  expect(JSON.parse(await status([id, "--json"], repo))).toMatchObject({ lifecycle: "COMPLETE", verdict: { green: true } });
});

test("a task that its spec opens again is open in every view, and done again when the spec says it once more", { timeout: 180_000 }, async () => {
  const id = "run-20261228-090800-0000000000000550";
  const tasks = (state: string) => [T("T1", { humanGate: true }), T("T2", { deps: ["T1"], status: state })];
  const { repo, fake } = setupRepo(tasks("pending"), { tasks: { T1: work("one"), T2: work("two") } });
  await runDaemon(repo, { adapters: [fake], runId: id });
  const resumed = async (state: string) => {
    saveGraph(repo, graphOf(...tasks(state)));
    const { done, blocked } = await runDaemon(repo, { adapters: [fake], runId: id, resume: true });
    const machine = JSON.parse(await status([id, "--json"], repo)) as { tasks: { state: string }[] };
    const board = readRunBoard(repo, [], [], Date.now() / 1000) as unknown as { tasks: { state: string }[] };
    const opinion = (record: string) => record.split("## T2")[1]!.match(/\*\*opinion:\*\* (.*)/)?.[1];
    const counts = await Promise.all([status([id], repo), report([id], repo), report([id, "--md"], repo)]);
    // While the resumed run goes on, its last closing row is still the one from before.
    const { events } = Journal.open(repo, id).readSourced();
    const going = events.slice(0, events.findLastIndex((row) => row.event === "run-resume") + 1 + 3);
    return { done, blocked, status: machine.tasks[1]!.state, board: board.tasks[1]!.state, counts: counts.map((text) => /(\d\/2) done/.exec(text)?.[1]),
      opinions: [opinion(counts[2]!), opinion(renderMarkdownRecord(id, going))], bundle: buildProofBundle(id, events).tasks.find((task) => task.taskId === "T2")?.outcome };
  };
  const spec = "none — done in the spec, tickmarkr verified nothing of it";
  const finished = { done: ["T2"], blocked: [], status: "completed", board: "done", counts: ["1/2", "1/2", "1/2"], opinions: [spec, spec], bundle: "done" };
  expect(await resumed("done")).toEqual(finished);
  expect(await resumed("pending")).toEqual({ done: [], blocked: ["T2"], status: "blocked", board: "blocked", counts: ["0/2", "0/2", "0/2"],
    opinions: ["not recorded", "not recorded"], bundle: "not-recorded" });
  expect(await resumed("done")).toEqual(finished);
});

test("what the spec calls done outlasts a failure, and ends when the spec no longer says so", () => {
  const row = (event: string, data: Record<string, unknown>) => ({ ts: "2026-12-28T09:06:00.000Z", event, taskId: "T1", data }) as JournalEvent;
  const events = [row("task-dispatch", { attempt: 0 }), row("task-failed", { kind: "dispatch", error: "no worker started" })];
  const statuses = (status: string, rows = events) => [...resumeStatuses({ graph: graphOf(T("T1", { status }), T("T2", { deps: ["T1"] })), events: rows, actions: new Map(), retryFailed: true })];
  expect(statuses("pending")).toMatchObject([["T1", { status: "pending" }]]);
  expect(statuses("done")).toEqual([["T1", { status: "done", bySpec: true }]]);
  const told = [...events, row("task-done", { source: "spec" })];
  expect(statuses("done", told)).toEqual([["T1", { status: "done" }]]);
  expect(statuses("pending", told)).toEqual([["T1", { status: "pending", released: true }]]);
  // Another run of the graph was killed in the middle of the task.
  for (const status of ["running", "gated"]) expect(statuses(status, [])).toEqual([["T1", { status: "pending" }]]);
});

test("a task that only its spec calls done shows no checks of an earlier attempt, and one that is released or removed waits for nobody", async () => {
  const id = "run-20261228-090900-0000000000000550";
  const { repo } = setupRepo([T("T1"), T("T2")], { tasks: {} });
  const journal = Journal.create(repo, id);
  journal.append("run-start", undefined, { runId: id });
  for (const task of ["T1", "T2", "T3"]) {
    journal.append("task-dispatch", task, { assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "mid" }, attempt: 0 });
    journal.append("gate-result", task, { gate: "build", pass: true, details: "" });
    journal.append("gate-result", task, { gate: "review", pass: false, details: "no", reviewer: "fake:fake-1" });
    journal.append("task-human", task, { kind: "infra", reason: "no space left" });
  }
  journal.append("task-done", "T1", { source: "spec" });
  await approve([id, "T2"], repo);
  journal.append("task-removed", "T3", { cause: "graph-changed", prior: "parked" });
  const { events } = Journal.open(repo, id).readSourced();
  const { tasks } = summarize(events, { tasks: [T("T1"), T("T2")] }, 1, true, Date.now() / 1000) as unknown as { tasks: { gates: object; reviewer: string }[] };
  expect(tasks.map((task) => [Object.keys(task.gates), task.reviewer])).toEqual([[[], ""], [["build", "review"], "fake:fake-1"]]);
  const operator = readOperatorState({ events });
  const cockpit = renderBoard({ runId: id, snapshot: operator, now: Date.now(), colour: false }, 160);
  expect(cockpit.filter((line) => /\bT[12]\b/.test(line)).slice(0, 2).map((line) => line.includes("✖ review"))).toEqual([false, true]);
  expect(buildProofBundle(id, events).tasks.map((task) => task.outcome).slice(0, 2)).toEqual(["done", "not-recorded"]);
  expect(renderMarkdownRecord(id, events).match(/\*\*opinion:\*\* .*/g)).toEqual([expect.stringContaining("done in the spec"), "**opinion:** not recorded"]);
  expect(deriveHomeView({ operator, seats: { eligible: 1 } as never }).needsYou).toEqual([]);
  expect(deriveRunDecisions(Journal.open(repo, id))).toEqual([]);
  expect(["T1", "T2"].map((task) => gateStates(T(task, { gates: ["build"] }) as never, events)[0])).toEqual(["open", "pass"]);
  expect(runSummaryLine(operator)).not.toContain("T3");
});

test("a task that an earlier version's run-end called done has no outcome while it is worked on again", () => {
  const row = (event: string, data: object, taskId?: string) => ({ ts: "2026-12-28T09:00:00.000Z", event, data, ...(taskId ? { taskId } : {}) }) as JournalEvent;
  const before = [row("run-end", { done: ["T1"], failed: [], human: ["T2"] })];
  expect([...taskOutcomes(before)]).toEqual([["T2", "human"], ["T1", "done"]]);
  expect([...taskOutcomes([...before, row("run-resume", {}), row("task-dispatch", {}, "T1")])]).toEqual([["T2", "human"]]);
});

test("nobody is credited with a task that the spec calls done", async () => {
  const id = "run-20261228-090600-0000000000000550";
  const { repo } = setupRepo([T("T1")], { tasks: {} });
  const journal = Journal.create(repo, id);
  journal.append("run-start", undefined, { runId: id });
  journal.append("task-dispatch", "T1", { assignment: { adapter: "codex", model: "gpt-5", channel: "api", tier: "mid" }, attempt: 0 });
  journal.append("task-failed", "T1", { error: "stopped" });
  journal.append("task-done", "T1", { source: "spec" });
  expect(await stats([], repo)).toContain("codex:gpt-5 | — | 1 | 0 | 0%");
  expect(await report([id, "--md"], repo)).toContain("**opinion:** none — done in the spec, tickmarkr verified nothing of it");
});

test("an approval gate that a changed graph takes away and a later one gives back is asked for again", { timeout: 180_000 }, async () => {
  const id = "run-20261228-090700-0000000000000550";
  const gated = T("T1", { humanGate: true });
  const { repo, fake } = setupRepo([gated], { tasks: { T1: work("one"), T2: work("two") } });
  const resumeOn = async (...tasks: unknown[]) => {
    saveGraph(repo, validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks }));
    await runDaemon(repo, { adapters: [fake], runId: id, resume: true, graphChanged: true });
    const { tasks: shown, needsYou } = readRunBoard(repo, [], [], Date.now() / 1000) as unknown as { tasks: { id: string; state: string }[]; needsYou: { task: string }[] };
    return [shown.map((task) => [task.id, task.state]), needsYou.map((need) => need.task)];
  };
  await runDaemon(repo, { adapters: [fake], runId: id });
  const other = T("T2", { humanGate: true });
  expect(await resumeOn(T("T1", { deps: ["T2"] }), other)).toEqual([[["T1", "blocked"], ["T2", "parked"]], ["T2"]]);
  expect(await resumeOn(gated, other)).toEqual([[["T1", "parked"], ["T2", "parked"]], ["T1", "T2"]]);
});

test("an approval that a resume refuses leaves the task waiting for one", () => {
  const at = (minute: number) => `2026-12-28T09:0${minute}:00.000Z`;
  const events = [
    { ts: at(0), event: "run-start", data: { runId: RUN } },
    { ts: at(1), event: "task-human", taskId: "T1", data: { kind: "human-gate", reason: "requires approval" } },
    { ts: at(2), event: "task-approved", taskId: "T1", data: { by: "operator" } },
    { ts: at(3), event: "approval-refused", taskId: "T1", data: { reason: "the task has changed", lines: [3] } },
  ];
  const seen = (count: number) => {
    const { tasks, needsYou } = summarize(events.slice(0, count), { tasks: [T("T1", { humanGate: true })] }, 1, true, Date.parse(at(5)) / 1000);
    return [tasks[0]!.state, tasks[0]!.now, needsYou.map(({ task, reason, cmd }) => [task, reason, cmd])];
  };
  const waiting = seen(2);
  expect(waiting).toMatchObject(["parked", expect.stringContaining("parked"), [["T1", "requires approval", `tickmarkr approve {run} T1 --park 2@${at(1)}`]]]);
  expect(seen(3)).toMatchObject(["pending", expect.any(String), []]);
  expect(seen(4)).toEqual(waiting);
});
