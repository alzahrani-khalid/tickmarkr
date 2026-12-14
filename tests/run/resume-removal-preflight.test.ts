import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { graphDefinitionHash, loadGraph, saveGraph, tickmarkrDir } from "../../src/graph/graph.js";
import type { RunGraph, Task } from "../../src/graph/schema.js";
import { runDaemon } from "../../src/run/daemon.js";
import { gitHead } from "../../src/run/git.js";
import { Journal } from "../../src/run/journal.js";
import { parkDefinition } from "../../src/run/split-release.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const runId = "run-removal-preflight";
const assignment = { adapter: "fake", vendor: "fake", model: "fake-1", channel: "sub", tier: "cheap" };

async function fixture() {
  const t1 = T("T1", {
    files: ["t1.txt"], acceptance: [{ oracle: "command", command: "test -f t1.txt" }],
    gates: ["build", "test", "lint", "evidence", "scope", "acceptance"],
  });
  const { repo, fake } = setupRepo([t1, T("T2"), T("T3")], {
    tasks: { T1: [{ shell: `echo done > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "done" } }] },
  });
  const original = loadGraph(repo);
  const journal = Journal.create(repo, runId);
  journal.append("run-start", undefined, { baseRef: await gitHead(repo), commands: {}, graphDefinitionHash: graphDefinitionHash(original) });
  writeFileSync(join(journal.dir, "graph.json"), JSON.stringify(original));
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: {} }));
  return {
    repo, journal, original, bytes: () => readFileSync(join(journal.dir, "journal.jsonl")),
    resume: (graphChanged = true) => runDaemon(repo, { adapters: [fake], runId, resume: true, graphChanged }),
  };
}

function grantScope(journal: Journal, graph: RunGraph, taskId: string, file: string, approvalRehash = true) {
  const before = graph.tasks.find((task) => task.id === taskId)!;
  const after = { ...before, files: [...before.files, file] };
  const amended = { ...graph, tasks: graph.tasks.map((task) => task.id === taskId ? after : task) };
  journal.append("task-human", taskId, { kind: "scope-request", definition: parkDefinition(before) });
  const park = journal.newestBinding(taskId)!;
  const data = {
    by: "operator", release: "scope-request", park,
    amendment: {
      from: graphDefinitionHash(graph), to: graphDefinitionHash(amended), parkLine: park.line,
      beforeFiles: before.files, files: after.files, definition: parkDefinition(before).fingerprint,
    },
  };
  if (approvalRehash) {
    journal.append("task-approved", taskId, data);
  } else {
    // An older journal could retain an approval without its separate audit row. Journal.append
    // now writes both together, so seed just the approval for that history.
    const approval = { ts: new Date().toISOString(), event: "task-approved", taskId, data };
    appendFileSync(join(journal.dir, "journal.jsonl"), JSON.stringify(approval) + "\n");
  }
  journal.append("task-dispatch", taskId, { assignment, attempt: 1 });
  return { amended, park };
}

function recordRemoval(journal: Journal, task: Task, graph: string) {
  journal.append("task-removed", task.id, {
    cause: "graph-changed", prior: "undispatched", fingerprint: parkDefinition(task).fingerprint, graph,
  });
}

test("a refused removal appends nothing even when the resume would reclaim a dead lock or replay a scope amendment", async () => {
  const { repo, original, journal, bytes, resume } = await fixture();
  const { amended, park } = grantScope(journal, original, "T1", "approved-t1.txt");
  grantScope(journal, amended, "T3", "approved-t3.txt", false);
  for (const { id } of original.tasks) journal.append("task-done", id);
  journal.append("task-approved", "T3", { by: "operator" }); // an open unbound decision
  const pid = spawnSync("true").pid!;
  const leaveDeadLock = () => writeFileSync(join(tickmarkrDir(repo), "graph.lock"), JSON.stringify({ pid, runId, startedAt: Date.now() }));
  const changed = { ...original, tasks: original.tasks.map((task) => task.id === "T1" ? { ...task, goal: "new goal", files: amended.tasks[0]!.files } : task) };
  saveGraph(repo, { ...changed, tasks: changed.tasks.filter((task) => task.id !== "T2") });
  leaveDeadLock();

  const before = bytes();
  const launchAt = journal.read().length;
  await expect(resume()).rejects.toThrow(/task T2 is merged/);
  expect(bytes()).toEqual(before);

  // Keeping T2 admits the same replay and proves the refused launch had real writes to suppress.
  saveGraph(repo, changed);
  leaveDeadLock();
  await resume();
  const rows = journal.read().slice(launchAt);
  expect(rows.map((row) => row.event)).toEqual(expect.arrayContaining([
    "exit-cause", "lock-reclaimed", "approval-refused",
  ]));
  expect(rows.find((row) => row.data.releaseComplete === true)?.data.incorporatedScope).toEqual([{ taskId: "T1", park: park.line }]);
  expect(rows).toContainEqual(expect.objectContaining({
    event: "graph-rehash", taskId: "T3", data: expect.objectContaining({ source: "approval" }),
  }));
});

test("a later graph that holds a removed id again refuses the resume by name with the journal byte identical", async () => {
  const { repo, original, journal, bytes, resume } = await fixture();
  const tasks = original.tasks.filter((task) => task.id !== "T2").map((task) => ({ ...task, status: "done" as const }));
  saveGraph(repo, { ...original, tasks });
  await resume();
  expect(journal.read()).toContainEqual(expect.objectContaining({ event: "task-removed", taskId: "T2" }));
  saveGraph(repo, { ...original, tasks: [...tasks, { ...original.tasks[1]!, goal: "a different task with the same id" }] });

  const before = bytes();
  for (const graphChanged of [true, false]) {
    await expect(resume(graphChanged)).rejects.toThrow(/task T2 was removed/);
    expect(bytes()).toEqual(before);
  }
});

test("a resume interrupted between its removal rows and its rehash row completes on the next resume with no second removal row", async () => {
  for (const allRemovalsWritten of [false, true]) {
    const { repo, original, journal, resume } = await fixture();
    const loaded = { ...original, tasks: [{ ...original.tasks[0]!, status: "done" as const }] };
    saveGraph(repo, loaded);
    const to = graphDefinitionHash(loaded);
    recordRemoval(journal, original.tasks[1]!, to);
    if (allRemovalsWritten) recordRemoval(journal, original.tasks[2]!, to);
    const launchAt = journal.read().length;

    expect((await resume(allRemovalsWritten)).done).toEqual(["T1"]);
    const rows = journal.read();
    expect(rows.filter((row) => row.event === "task-removed").map((row) => [row.taskId, row.data.graph])).toEqual([
      ["T2", to], ["T3", to],
    ]);
    expect(rows.filter((row) => row.event === "graph-rehash").map((row) => row.data)).toMatchObject([
      { from: graphDefinitionHash(original), to },
    ]);
    expect(rows.slice(launchAt, launchAt + (allRemovalsWritten ? 2 : 3)).map((row) => row.event)).toEqual(
      allRemovalsWritten ? ["graph-rehash", "run-resume"] : ["task-removed", "graph-rehash", "run-resume"],
    );
  }
});

test("a resume interrupted after its rehash row still releases a retained amended park and appends no second removal or rehash row", async () => {
  for (const { approvalRehashes, resumedBeforeSplit } of [
    { approvalRehashes: true, resumedBeforeSplit: false },
    { approvalRehashes: true, resumedBeforeSplit: true },
    { approvalRehashes: false, resumedBeforeSplit: false },
    { approvalRehashes: false, resumedBeforeSplit: true },
  ]) {
    const { repo, original, journal, resume } = await fixture();
    const first = grantScope(journal, original, "T1", "approved-t1.txt", approvalRehashes);
    const { amended } = grantScope(journal, first.amended, "T3", "approved-t3.txt", approvalRehashes);
    const parked = parkDefinition(amended.tasks[0]!);
    journal.append("task-human", "T1", { kind: "gate-fail", reason: "red", definition: parked });
    const park = journal.newestBinding("T1")!;
    journal.append("task-done", "T3");
    const changedTask = { ...original.tasks[0]!, goal: "changed after the park" };
    const loaded = { ...original, tasks: [changedTask, original.tasks[2]!] };
    saveGraph(repo, loaded);
    const from = graphDefinitionHash(amended);
    const to = graphDefinitionHash({ ...loaded, tasks: [changedTask, amended.tasks[2]!] });
    recordRemoval(journal, original.tasks[1]!, to);
    journal.append("scope-amendment-lapsed", "T1", {
      park: first.park.line, from: parked.fingerprint, to: parkDefinition(changedTask).fingerprint, files: ["approved-t1.txt"],
    });
    const approval = journal.read().find((row) => row.event === "task-approved" && row.taskId === "T3")!;
    journal.append("graph-rehash", "T3", {
      from, to, approval: approval.ts, source: "approval", released: true, replay: true, loaded: graphDefinitionHash(loaded),
    });
    if (resumedBeforeSplit) journal.append("run-resume", undefined, { graphChanged: true });
    const launchAt = journal.read().length;

    expect((await resume(resumedBeforeSplit)).done).toEqual(["T1", "T3"]);
    const rows = journal.read().slice(launchAt);
    expect(rows.filter((row) => ["task-removed", "graph-rehash", "scope-amendment-lapsed"].includes(row.event))).toEqual([]);
    const releaseAt = rows.findIndex((row) => row.event === "task-approved" && row.taskId === "T1");
    expect(rows[releaseAt]).toMatchObject({
      data: { by: "resume --graph-changed", park, engagement: { from: parked, to: parkDefinition(changedTask), rehash: { from, to } } },
    });
    expect(rows.findIndex((row) => row.event === "task-dispatch" && row.taskId === "T1")).toBeGreaterThan(releaseAt);
    expect(loadGraph(repo).tasks.find((task) => task.id === "T3")?.files).toEqual(amended.tasks[2]!.files);

    // The recovered identity and split decision also hold after the transition is consumed.
    expect((await resume(false)).done).toEqual(["T1", "T3"]);
    const settled = journal.read().slice(launchAt);
    expect(settled.filter((row) => ["task-removed", "graph-rehash", "scope-amendment-lapsed"].includes(row.event))).toEqual([]);
    expect(settled.filter((row) => row.event === "task-approved" && row.taskId === "T1")).toHaveLength(1);
  }
}, 30_000);
