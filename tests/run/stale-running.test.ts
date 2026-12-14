import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { run } from "../../src/cli/commands/run.js";
import { status } from "../../src/cli/commands/status.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { formatOwnedName } from "../../src/drivers/types.js";
import { graphDefinitionHash, graphPath, loadGraph } from "../../src/graph/graph.js";
import { runDaemon } from "../../src/run/daemon.js";
import { gitHead } from "../../src/run/git.js";
import { Journal } from "../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const assignment = { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" };
const running = (id: string) => T(id, { status: "running" });

test("a stale root graph refuses fresh run naming both tasks and remedies before integration or worker creation", async () => {
  const { repo, fake } = setupRepo([running("T1"), running("T2"), T("T3")], {});
  const driver = new SubprocessDriver();
  const slot = vi.spyOn(driver, "slot");
  const gitState = () => execFileSync("git", ["show-ref"], { cwd: repo, encoding: "utf8" });
  const before = gitState();
  const graphBytes = readFileSync(graphPath(repo));
  const refusal = /stale running tasks T1, T2.*tickmarkr compile <src>.*tickmarkr resume <runId>/u;

  await expect(run(["--driver", "subprocess"], repo)).rejects.toThrow(refusal);
  await expect(runDaemon(repo, { runId: "run-fresh", driver, adapters: [fake] })).rejects.toThrow(refusal);
  expect(slot).not.toHaveBeenCalled();
  expect(gitState()).toBe(before);
  expect(readFileSync(graphPath(repo))).toEqual(graphBytes);
  expect(existsSync(join(repo, ".tickmarkr", "runs"))).toBe(false);
  expect(existsSync(join(repo, ".tickmarkr", "graph.lock"))).toBe(false);
});

test("status distinguishes ownerless running from current workers and verified daemon gate work and resume still recovers its own journal", async () => {
  const ids = ["T1", "T2", "T3", "T4", "T5"];
  const { repo } = setupRepo(ids.map(running), {});
  expect(await status(["--oneline"], repo)).toContain(`anomaly — ownerless running tasks ${ids.join(", ")}`);

  const runId = "run-live-status";
  const journal = Journal.create(repo, runId);
  journal.append("run-start", undefined, {
    pid: process.pid, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)),
  });
  // A phase from the interrupted engagement cannot back a running flag after resume.
  journal.append("task-dispatch", "T5", { attempt: 0, assignment });
  journal.phaseStart("T5", "worker", { attempt: 0 });
  journal.append("worker-launch", "T5", { attempt: 0 });
  journal.append("run-resume", undefined, { pid: process.pid });
  journal.append("task-dispatch", "T1", { attempt: 1, assignment });
  journal.phaseStart("T1", "worker", { attempt: 1 });
  journal.append("task-dispatch", "T4", { attempt: 0, assignment });
  journal.append("task-dispatch", "T2", { attempt: 0, assignment });
  journal.phaseStart("T2", "worker", { attempt: 0 });
  const name = formatOwnedName({ runId, taskId: "T2", role: "worker", attempt: 0 });
  journal.append("worker-launch", "T2", { attempt: 0, slot: { id: "1", name, cwd: repo } });
  journal.phaseStart("T3", "gates");
  journal.phaseStart("T3", "gate:build", { gate: "build" });

  const frame = (await status([runId], repo)).replace(/\s+/gu, " ");
  expect(frame).toContain("anomaly — ownerless running tasks T5.");
  expect(await status([runId, "--oneline"], repo)).toContain("anomaly — ownerless running tasks T5.");
  expect(frame).toContain("tickmarkr compile <src>");
  expect(frame).toContain("tickmarkr resume <runId>");
  expect(frame).toContain("gate build");
  const snapshot = JSON.parse(await status([runId, "--json"], repo));
  expect(snapshot.tasks).toEqual([
    expect.objectContaining({ id: "T1", now: expect.objectContaining({ phase: "preparing", blocker: null }) }),
    expect.objectContaining({ id: "T2", now: expect.objectContaining({ phase: "implementing", blocker: null }) }),
    expect.objectContaining({ id: "T3", now: expect.objectContaining({ phase: "validating", blocker: null }) }),
    expect.objectContaining({ id: "T4", now: expect.objectContaining({ phase: "preparing", blocker: null }) }),
    expect.objectContaining({ id: "T5", now: expect.objectContaining({ blocker: "ownerless-running" }) }),
  ]);
  journal.append("run-end", undefined, {});
  expect(await status([runId, "--oneline"], repo)).toContain(`anomaly — ownerless running tasks ${ids.join(", ")}`);

  const recovery = setupRepo([T("T1", {
    status: "running", files: ["t1.txt"],
    gates: ["build", "test", "lint", "evidence", "scope", "acceptance"],
    acceptance: [{ oracle: "command", command: "test -s t1.txt" }],
  })], {
    tasks: { T1: [{ shell: `echo recovered > t1.txt && ${COMMIT} recovery`, result: { ok: true, summary: "recovered" } }] },
  });
  const interrupted = Journal.create(recovery.repo, "run-interrupted");
  interrupted.append("run-start", undefined, {
    baseRef: await gitHead(recovery.repo), commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(recovery.repo)),
  });
  interrupted.append("task-dispatch", "T1", { attempt: 0, assignment });
  writeFileSync(join(interrupted.dir, "baseline.json"), JSON.stringify({ commands: {} }));

  const resumed = await runDaemon(recovery.repo, { runId: interrupted.runId, resume: true, adapters: [recovery.fake] });
  expect(resumed).toMatchObject({ runId: interrupted.runId, done: ["T1"] });
  const events = interrupted.read();
  expect(events.filter(event => event.event === "run-start")).toHaveLength(1);
  expect(events.map(event => event.event)).toContain("run-resume");
  expect(loadGraph(recovery.repo).tasks[0]?.status).toBe("done");
}, 60_000);

test("status stays free of running anomalies while driver projection precedes dispatch", async () => {
  const { repo, fake } = setupRepo([T("T1", {
    files: ["t1.txt"],
    gates: ["build", "test", "lint", "evidence", "scope", "acceptance"],
    acceptance: [{ oracle: "command", command: "test -s t1.txt" }],
  })], {
    tasks: { T1: [{ shell: `echo ready > t1.txt && ${COMMIT} ready`, result: { ok: true, summary: "ready" } }] },
  });
  const runId = "run-projecting";
  const observations: unknown[] = [];
  const driver = Object.assign(new SubprocessDriver(), {
    project: async (_taskId: string, state: string) => {
      if (state !== "in-progress") return;
      const snapshot = JSON.parse(await status([runId, "--json"], repo));
      observations.push({
        graphStatus: loadGraph(repo).tasks[0]?.status,
        dispatched: Journal.open(repo, runId).read().some(event => event.event === "task-dispatch"),
        now: snapshot.tasks[0]?.now,
      });
    },
  });

  expect(await runDaemon(repo, { runId, driver, adapters: [fake] })).toMatchObject({ done: ["T1"] });
  expect(observations).toEqual([{
    graphStatus: "pending",
    dispatched: false,
    now: expect.objectContaining({ blocker: null }),
  }]);
}, 60_000);
