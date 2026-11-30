import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { approve } from "../../src/cli/commands/approve.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { graphDefinitionHash, loadGraph, saveGraph } from "../../src/graph/graph.js";
import { outstandingApprovals, runDaemon } from "../../src/run/daemon.js";
import { gitHead, shOk } from "../../src/run/git.js";
import { bindingToken, effectiveEvents, foldDecisions, Journal, pendingApprovalActions, pendingRechecks } from "../../src/run/journal.js";
import { COMMIT, makeRepo, setupRepo, T } from "../helpers/tmprepo.js";

async function fixture() {
  const kept = T("kept", {
    humanGate: true, files: ["kept.txt"], acceptance: [{ oracle: "command", command: "test -f kept.txt" }],
    gates: ["build", "test", "lint", "evidence", "scope", "acceptance"],
  });
  const { repo, fake } = setupRepo([kept, T("gone")], {
    tasks: { kept: [{ shell: `echo kept > kept.txt && ${COMMIT} kept`, result: { ok: true, summary: "kept" } }] },
  });
  const graph = loadGraph(repo);
  const journal = Journal.create(repo, "run-removal");
  const baseRef = await gitHead(repo);
  journal.append("run-start", undefined, { baseRef, commands: {}, graphDefinitionHash: graphDefinitionHash(graph) });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: {} }));
  writeFileSync(join(journal.dir, "graph.json"), JSON.stringify(graph));
  return {
    repo, journal, baseRef,
    dropTask: () => saveGraph(repo, { ...graph, tasks: graph.tasks.filter((task) => task.id !== "gone") }),
    resume: (graphChanged = false) => runDaemon(repo, {
      adapters: [fake], runId: journal.runId, resume: true, graphChanged, approvalWindowMs: 1,
    }),
  };
}

test("a recheck approved for a failed task before its removal is never enacted by a later resume", async () => {
  const { repo, journal, baseRef, dropTask, resume } = await fixture();
  const branch = `tickmarkr/${journal.runId}`;
  await shOk(`git branch ${branch} ${baseRef}`, repo);
  const worktree = await new SubprocessDriver().worktree(repo, `${branch}--gone`, baseRef);
  writeFileSync(join(worktree, "work.txt"), "candidate\n");
  await shOk("git add work.txt && git commit --no-gpg-sign -qm candidate", worktree);
  journal.append("task-dispatch", "gone", { attempt: 0 });
  journal.append("task-failed", "gone", { reason: "worker exited after committing" });
  const token = bindingToken(journal.newestBinding("gone", "task-failed")!);
  await approve([journal.runId, "gone", "--recheck", "--park", token], repo);
  expect(pendingRechecks(journal.read())).toEqual(new Set(["gone"]));

  dropTask();
  const removalRun = await resume(true);
  const nextRun = await resume();
  const rows = journal.read();
  expect(rows.filter((row) => row.event === "task-removed").map((row) => row.taskId)).toEqual(["gone"]);
  const afterRemoval = rows.slice(rows.findIndex((row) => row.event === "task-removed") + 1);
  expect(afterRemoval.filter((row) => row.event === "run-resume")).toHaveLength(2);
  expect(afterRemoval.filter((row) => row.taskId === "gone" &&
    ["approval-refused", "resume-restore", "recheck-battery", "task-dispatch", "worker-launch", "gate-result"].includes(row.event))).toEqual([]);
  expect(foldDecisions(rows).open).toEqual([]);
  expect(effectiveEvents(rows).filter((row) => row.event === "task-approved")).toEqual([]);
  expect(pendingRechecks(rows).has("gone")).toBe(false);
  expect(pendingApprovalActions(rows).has("gone")).toBe(false);
  for (const run of [removalRun, nextRun]) expect(run.approvalDisposition).toBe("complete");
});

test("approve on a removed task with its old park token refuses naming the removal and appends nothing", async () => {
  const repo = makeRepo();
  const journal = Journal.create(repo, "run-removed-tokens");
  journal.append("task-human", "parked", { kind: "infra" });
  journal.append("task-failed", "failed", {});
  const park = bindingToken(journal.newestBinding("parked")!);
  const failure = bindingToken(journal.newestBinding("failed", "task-failed")!);
  journal.append("task-removed", "parked", { cause: "graph-changed", prior: "parked" });
  journal.append("task-removed", "failed", { cause: "graph-changed", prior: "failed" });
  const path = join(journal.dir, "journal.jsonl");
  const before = readFileSync(path);
  for (const args of [
    ["parked", "--park", park], ["parked", "--waive", "--park", park], ["parked", "--uphold"],
    ["failed", "--recheck", "--park", failure], ["failed", "--recheck", "--park", park], ["failed", "--park", "bad-token"],
  ]) {
    await expect(approve([journal.runId, ...args], repo)).rejects.toThrow(new RegExp(`task ${args[0]} was removed`));
    expect(readFileSync(path)).toEqual(before);
  }
});

test("a pending approval of a task that was not removed is still enacted on resume", async () => {
  const { repo, journal, dropTask, resume } = await fixture();
  for (const id of ["gone", "kept"]) {
    journal.append("task-human", id, { kind: "human-gate" });
    await approve([journal.runId, id], repo);
  }
  dropTask();
  const summary = await resume(true);
  expect(summary.done).toEqual(["kept"]);
  const rows = journal.read();
  const afterRemoval = rows.slice(rows.findIndex((row) => row.event === "task-removed") + 1);
  expect(afterRemoval.filter((row) => row.event === "task-dispatch").map((row) => row.taskId)).toEqual(["kept"]);
  expect(effectiveEvents(rows).filter((row) => row.event === "task-approved").map((row) => row.taskId)).toEqual(["kept"]);
});

test("removal preserves enacted history, cancels every open line and closes the task to later decisions", () => {
  const journal = Journal.create(makeRepo(), "run-removal-history");
  const approvePark = (by: string) => journal.append("task-approved", "gone", { by, park: journal.newestBinding("gone") });
  journal.append("task-human", "gone", { kind: "human-gate" });
  approvePark("enacted");
  journal.append("task-dispatch", "gone", { attempt: 0 });
  journal.append("task-failed", "gone", {});
  journal.append("task-approved", "gone", { by: "started", release: "recheck", failure: journal.newestBinding("gone", "task-failed") });
  journal.append("resume-restore", "gone", {}); // replay started, but its battery has yet to run
  expect(pendingRechecks(journal.read()).has("gone")).toBe(true);
  journal.append("task-human", "gone", { kind: "infra" });
  approvePark("stale");
  journal.append("task-failed", "gone", {});
  const recheck = { release: "recheck", failure: journal.newestBinding("gone", "task-failed") };
  journal.append("task-approved", "gone", recheck);
  expect(foldDecisions(journal.read()).open).toHaveLength(2);
  journal.append("task-removed", "gone", { cause: "graph-changed" });
  journal.append("task-approved", "gone", recheck);
  journal.append("task-approved", "gone", {}); // even a legacy unbound row followed by a dispatch is powerless
  journal.append("task-dispatch", "gone", {});
  const rows = journal.read();
  expect(foldDecisions(rows).open).toEqual([]);
  expect(effectiveEvents(rows).filter((row) => row.event === "task-approved").map((row) => row.data.by)).toEqual(["enacted", "started"]);
  expect(pendingRechecks(rows).has("gone")).toBe(false);
  expect(pendingApprovalActions(rows).has("gone")).toBe(false);
  expect(outstandingApprovals(rows)).toEqual([]);
});
