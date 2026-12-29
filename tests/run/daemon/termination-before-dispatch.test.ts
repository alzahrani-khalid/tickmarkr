import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import { graphDefinitionHash, loadGraph } from "../../../src/graph/graph.js";
import { formatSummary, runDaemon, type RunOptions } from "../../../src/run/daemon.js";
import { gitHead } from "../../../src/run/git.js";
import { foldDecisions, Journal, physicalLine, recordedTaskFailureKind } from "../../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../../helpers/tmprepo.js";

const taskFixture = (humanGate = false) => setupRepo([T("T1", { files: ["work.txt"], humanGate })], {
  tasks: { T1: [{ shell: `echo work > work.txt && ${COMMIT} work`, result: { ok: true, summary: "work" } }] },
});

async function interrupted(repo: string, opts: RunOptions) {
  let exit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => { exit = resolve; });
  let failed!: () => void;
  const recorded = new Promise<void>((resolve) => { failed = resolve; });
  const running = runDaemon(repo, {
    ...opts, exit,
    narrate(row) {
      opts.narrate?.(row);
      if (row.event === "task-failed" && row.taskId === "T1") failed();
    },
  });
  await expect(running).rejects.toThrow("terminated by SIGTERM");
  expect(await exited).toBe(143);
  await recorded;
}

const projectWith = (action: () => void) => Object.assign(new SubprocessDriver(), {
  async project(taskId: string, state: string) {
    if (taskId === "T1" && state === "in-progress") action();
  },
});

test("a signal ends a check that is running, and the caller hears of the stop after everything is ended", async () => {
  const { repo, fake } = setupRepo([T("T1", { files: ["work.txt"] })], {
    tasks: { T1: [{ shell: `echo work > work.txt && ${COMMIT} work`, result: { ok: true, summary: "work" } }] },
  }, `gates:\n  build: ${JSON.stringify("[ ! -f work.txt ] || { echo $$ > \"$(git rev-parse --git-common-dir)/check.pid\"; sleep 600; }")}\n`);
  const pid = join(repo, ".git/check.pid"), order: string[] = [];
  const watching = setInterval(() => { if (existsSync(pid) && readFileSync(pid, "utf8").trim()) { clearInterval(watching); process.emit("SIGTERM", "SIGTERM"); } }, 50);
  try {
    await expect(runDaemon(repo, { adapters: [fake], runId: "run-stopped-check", approvalWindowMs: 0, exit: (code) => { order.push(`exit ${code}`); } })
      .catch((error: Error) => { order.push(error.message); throw error; })).rejects.toThrow("terminated by SIGTERM");
  } finally { clearInterval(watching); }
  expect(order).toEqual(["exit 143", "terminated by SIGTERM"]);
  await vi.waitFor(() => expect(() => process.kill(-Number(readFileSync(pid, "utf8")), 0)).toThrow());
});

test("a task that failed by itself before dispatch stays closed to a retry of failed tasks, also in an engagement that was stopped later", async () => {
  for (const stopAfterFailure of [false, true]) {
    const { repo, fake } = taskFixture();
    const runId = "run-routing-failure";
    const opts = { adapters: [fake], runId, approvalWindowMs: 0 };
    const driver = projectWith(() => { throw new Error("routing setup failed"); });
    if (stopAfterFailure) {
      await interrupted(repo, { ...opts, driver, narrate: (row) => {
        if (row.event === "task-failed") process.emit("SIGTERM", "SIGTERM");
      } });
    } else {
      expect((await runDaemon(repo, { ...opts, driver })).failed).toEqual(["T1"]);
    }

    const journal = Journal.open(repo, runId);
    const rows = journal.read();
    const failure = rows.findIndex((row) => row.event === "task-failed" && row.taskId === "T1");
    expect(failure).toBeGreaterThan(-1);
    expect(rows[failure]?.data).toMatchObject({ kind: "infra", error: expect.stringContaining("routing setup failed") });
    if (stopAfterFailure) {
      expect(rows.findIndex((row) => row.event === "exit-cause" && row.data.cause === "deliberate")).toBeGreaterThan(failure);
    }
    expect(recordedTaskFailureKind(rows, "T1")).toBe("infra");
    const summary = await runDaemon(repo, { ...opts, resume: true, retryFailed: true });
    expect(summary.failed).toEqual(["T1"]);
    expect(journal.read().some((row) => row.event === "task-dispatch")).toBe(false);
    expect(formatSummary(summary)).not.toContain(`tickmarkr resume ${runId} --retry-failed`);
  }
});

test("an older journal of a deliberate stop before dispatch opens the task again and a plain resume before the retry names the task and the full retry command and the hint is gone after it", async () => {
  const { repo, fake } = taskFixture();
  const runId = "run-legacy-stop";
  const opts = { adapters: [fake], runId, approvalWindowMs: 0 };
  await interrupted(repo, { ...opts, driver: projectWith(() => { process.emit("SIGTERM", "SIGTERM"); }) });

  const journal = Journal.open(repo, runId);
  const path = join(journal.dir, "journal.jsonl");
  const lines = readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  const stop = lines.findIndex((row) => row.event === "exit-cause" && row.data.cause === "deliberate");
  const failure = lines.findIndex((row) => row.event === "task-failed" && row.taskId === "T1");
  expect(stop).toBeGreaterThan(-1);
  expect(failure).toBeGreaterThan(stop);
  expect(lines[failure]?.data.kind).toBe("dispatch");
  expect(lines.some((row) => row.event === "task-dispatch")).toBe(false);
  lines[failure].data.kind = "infra";
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");

  const command = `tickmarkr resume ${runId} --retry-failed`;
  const plain = await runDaemon(repo, { ...opts, resume: true });
  expect(plain.failed).toEqual(["T1"]);
  expect(formatSummary(plain).split("\n").find((line) => line.includes(command))).toContain("T1");
  expect(journal.read().some((row) => row.event === "task-dispatch")).toBe(false);

  const retried = await runDaemon(repo, { ...opts, resume: true, retryFailed: true });
  expect(retried.done).toEqual(["T1"]);
  expect(formatSummary(retried)).not.toContain(command);
  const later = await runDaemon(repo, { ...opts, resume: true });
  expect(later.done).toEqual(["T1"]);
  expect(formatSummary(later)).not.toContain(command);
  expect(journal.read().filter((row) => row.event === "task-dispatch")).toHaveLength(1);
});

test("an approval bound to the park of a task stopped before its new dispatch stays effective and is enacted once by the retry", async () => {
  const { repo, fake } = taskFixture(true);
  const runId = "run-approved-stop";
  const opts = { adapters: [fake], runId, approvalWindowMs: 0, resume: true };
  const journal = Journal.create(repo, runId);
  journal.append("run-start", undefined, {
    baseRef: await gitHead(repo), commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)),
  });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: {} }));
  journal.append("task-dispatch", "T1", { attempt: 0, assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" } });
  journal.append("task-human", "T1", { kind: "human-gate", reason: "operator authorization needed" });
  journal.append("task-approved", "T1", { by: "operator", park: journal.newestBinding("T1") });
  const approvedRows = journal.read();
  const approvalLine = physicalLine(approvedRows, approvedRows.findIndex((row) => row.event === "task-approved"));

  await interrupted(repo, { ...opts, driver: projectWith(() => { process.emit("SIGTERM", "SIGTERM"); }) });
  const stopped = journal.read();
  const engagement = stopped.findLastIndex((row) => row.event === "run-resume");
  const stoppedRows = stopped.slice(engagement + 1);
  expect(engagement).toBeGreaterThan(-1);
  expect(stoppedRows.some((row) => row.taskId === "T1" && row.event === "task-failed")).toBe(true);
  expect(stoppedRows.some((row) => row.event === "task-dispatch")).toBe(false);
  expect(foldDecisions(stopped).effective.has(approvalLine)).toBe(true);
  expect(journal.replayResumeState().get("T1")?.attempts).toBe(1);

  const plain = await runDaemon(repo, opts);
  expect(plain.failed).toEqual(["T1"]);
  expect(plain.outstandingApprovals).toEqual(["T1"]);
  expect(formatSummary(plain)).toContain(`tickmarkr resume ${runId} --retry-failed`);

  const retried = await runDaemon(repo, { ...opts, retryFailed: true });
  expect(retried.done).toEqual(["T1"]);
  expect(retried.approvalDisposition).toBe("complete");
  const rows = journal.read();
  expect(foldDecisions(rows).effective.has(approvalLine)).toBe(true);
  expect(rows.filter((row) => row.event === "approval-refused")).toEqual([]);
  expect(rows.filter((row) => row.event === "task-dispatch").map((row) => row.data.attempt)).toEqual([0, 1]);
  expect(rows.filter((row) => row.event === "worker-launch" && row.taskId === "T1")).toHaveLength(1);
});

test("retry after a deliberate stop before dispatch applies the retry policy of the underlying failure", async () => {
  for (const { kind, stops } of [
    { kind: "dispatch", stops: [] },
    { kind: "dispatch", stops: ["dispatch"] },
    { kind: "dispatch", stops: ["infra", "dispatch"] },
    { kind: "gate-fail", stops: ["infra"] },
  ]) {
    const { repo, fake } = setupRepo([T("T1", { files: ["work.txt"], status: "failed" })], {
      tasks: { T1: [{ shell: `echo work > work.txt && ${COMMIT} work`, result: { ok: true, summary: "work" } }] },
    });
    const runId = "run-stopped-retry";
    const journal = Journal.create(repo, runId);
    journal.append("run-start", undefined, {
      baseRef: await gitHead(repo), commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)),
    });
    writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: {} }));
    journal.append("task-dispatch", "T1", { attempt: 0, assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" } });
    if (kind === "gate-fail") journal.append("gate-result", "T1", { gate: "test", pass: false });
    journal.append("task-failed", "T1", { kind, error: "original failure" });
    for (const stopKind of stops) {
      journal.append("run-resume", undefined, { retryFailed: true });
      journal.append("exit-cause", undefined, { cause: "deliberate", signal: "SIGTERM" });
      journal.append("task-failed", "T1", { kind: stopKind, error: "terminated" });
    }

    const summary = await runDaemon(repo, { adapters: [fake], runId, resume: true, retryFailed: true, approvalWindowMs: 0 });
    const context = JSON.stringify({ kind, stops });
    expect(summary.done, context).toEqual(kind === "dispatch" ? ["T1"] : []);
    expect(summary.failed, context).toEqual(kind === "dispatch" ? [] : ["T1"]);
    expect(journal.read().filter((row) => row.event === "task-dispatch").map((row) => row.data.attempt), context)
      .toEqual(kind === "dispatch" ? [0, 0] : [0]);
  }
});
