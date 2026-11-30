import { expect, test } from "vitest";
import { report } from "../../src/cli/commands/report.js";
import { StatusSnapshotSchema } from "../../src/cli/commands/status-snapshot.js";
import { wait } from "../../src/cli/commands/wait.js";
import { graphDefinitionHash, saveGraph } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { Journal } from "../../src/run/journal.js";
import { makeRepo, T } from "../helpers/tmprepo.js";

const runId = "run-removed-tasks";
const graph = (ids: string[]) => validateGraph({
  version: 1, spec: { source: "native", paths: ["spec.md"], hash: "removed-fixture" }, tasks: ids.map(id => T(id)),
});

function fixture(...ids: string[]) {
  const cwd = makeRepo({ "work.txt": "x\n" });
  const definition = graph(ids);
  saveGraph(cwd, definition);
  const journal = Journal.create(cwd, runId);
  journal.append("run-start", undefined, { graphDefinitionHash: graphDefinitionHash(definition), pid: process.pid });
  return { cwd, journal };
}

const park = (journal: Journal, id: string) => journal.append("task-human", id, { kind: "human-gate", reason: "needs a decision" });
const remove = (journal: Journal, id: string, prior = "parked") => journal.append("task-removed", id, { cause: "graph-changed", prior });
const end = (journal: Journal, human: string[], failed: string[] = []) => journal.append("run-end", undefined, {
  done: [], human, failed, blocked: [], pending: [], tipVerify: "passed",
});

test("a wait whose cursor precedes a park or a failure already removed in the same batch does not wake on either", async () => {
  const { cwd, journal } = fixture("T1", "T2");
  park(journal, "T1");
  journal.append("task-failed", "T2");
  journal.append("approval-window-start", undefined, { windowMs: 60_000, parked: ["T1"] });
  remove(journal, "T1");
  remove(journal, "T2", "failed");

  const result = await wait([runId, "--after", "1", "--timeout", "0s", "--json"], cwd, { env: {} });
  const output = JSON.parse(result.out);
  expect(result.code).toBe(6);
  expect(output).toMatchObject({ cause: "timeout", line: 6 });
  const snapshot = StatusSnapshotSchema.parse(output.snapshot);
  expect(snapshot.approvalWindow?.parked).toEqual([]);
  expect(snapshot.parks).toEqual([]);
  expect(snapshot.tasks).toEqual([]);
});

test("a wait with a live park beside a removed one wakes on the live park only", async () => {
  const { cwd, journal } = fixture("T1", "T2");
  let now = 0;
  const result = await wait([runId, "--timeout", "1s", "--json"], cwd, {
    env: {}, now: () => now,
    sleep: async ms => {
      park(journal, "T1");
      park(journal, "T2");
      journal.append("approval-window-start", undefined, { windowMs: 60_000, parked: ["T1", "T2"] });
      remove(journal, "T1");
      now += ms;
    },
  });
  const output = JSON.parse(result.out);
  expect(result.code).toBe(3);
  expect(output).toMatchObject({ cause: "park", line: 3 });
  const snapshot = StatusSnapshotSchema.parse(output.snapshot);
  expect(snapshot.approvalWindow?.parked).toEqual(["T2"]);
  expect(snapshot.parks.map(park => park.taskId)).toEqual(["T2"]);
  expect(snapshot.tasks.map(task => [task.id, task.state])).toEqual([["T2", "human"]]);
});

test("the report lead counts a removed parked task as neither parked nor failed", async () => {
  const { cwd, journal } = fixture("T1", "T2");
  // An enacted legacy waiver still contributes to owed-check history after removal.
  journal.append("task-approved", "T1", { release: "gate-satisfied", gate: "test" });
  journal.append("task-dispatch", "T1");
  park(journal, "T1");
  journal.append("task-failed", "T2");
  end(journal, ["T1"], ["T2"]);
  remove(journal, "T1");
  remove(journal, "T2", "failed");

  const text = await report([runId], cwd);
  const markdown = await report([runId, "--md"], cwd);
  for (const output of [text, markdown]) {
    expect(output).toContain("outstanding unknown");
    expect(output).toContain("0 parked");
    expect(output).toContain("0 failed");
    expect(output).toContain("legacy waiver without an owed-check obligation");
  }
  expect(markdown).toContain("- **human:** 0");
  expect(markdown).toContain("- **failed:** 0");
});

test("the report markdown names a removed task once with its cause", async () => {
  const { cwd, journal } = fixture("T1");
  park(journal, "T1");
  end(journal, ["T1"]);
  remove(journal, "T1");

  const markdown = await report([runId, "--md"], cwd);
  expect(markdown.split("\n").filter(line => /\bT1\b/u.test(line))).toEqual(["## T1 — removed — graph-changed"]);
  expect(markdown).not.toContain("- **opinion:** human");
});

test("a parked task that was not removed still reads parked in the report", async () => {
  const { cwd, journal } = fixture("T1", "T2");
  park(journal, "T1");
  park(journal, "T2");
  end(journal, ["T1", "T2"]);
  // A graph edit alone doesn't remove T2 from the journal's accounting.
  saveGraph(cwd, graph(["T1"]));
  remove(journal, "T1");

  const markdown = await report([runId, "--md"], cwd);
  expect(markdown).toContain("finished 0/1 done");
  expect(markdown).toContain("1 parked · 0 failed");
  expect(markdown).toContain("- **human:** 1");
  expect(markdown).toContain("## T2\n\n- **opinion:** human");
});
