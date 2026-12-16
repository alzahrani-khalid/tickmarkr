import { expect, test } from "vitest";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import { runDaemon } from "../../../src/run/daemon.js";
import { Journal } from "../../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../../helpers/tmprepo.js";

test("the early stop probe finishes a task stopped before its first dispatch on a resume that retries failed tasks", async () => {
  const { repo, fake } = setupRepo([T("T1", { files: ["work.txt"] })], {
    tasks: { T1: [{ shell: `echo work > work.txt && ${COMMIT} work`, result: { ok: true, summary: "work" } }] },
  });
  const runId = "run-early-stop-probe";
  let resolveAtProject!: (value: void) => void;
  const atProject = new Promise<void>((resolve) => { resolveAtProject = resolve; });
  let resolveReleaseProject!: (value: void) => void;
  const releaseProject = new Promise<void>((resolve) => { resolveReleaseProject = resolve; });
  let resolveFailed!: (value: void) => void;
  const failed = new Promise<void>((resolve) => { resolveFailed = resolve; });
  let resolveExited!: (value: number) => void;
  const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
  const driver = Object.assign(new SubprocessDriver(), {
    async project(taskId: string, state: string) {
      if (taskId !== "T1" || state !== "in-progress") return;
      resolveAtProject();
      await releaseProject;
    },
  });
  const running = runDaemon(repo, {
    adapters: [fake], driver, runId, approvalWindowMs: 0, exit: resolveExited,
    narrate: (row) => { if (row.event === "task-failed" && row.taskId === "T1") resolveFailed(); },
  });
  try {
    await Promise.race([atProject, running.then(() => { throw new Error("run ended before projection"); })]);
    process.emit("SIGTERM", "SIGTERM");
  } finally {
    resolveReleaseProject();
  }
  await expect(running).rejects.toThrow("terminated by SIGTERM");
  expect(await exited).toBe(143);
  await failed;

  const rows = Journal.open(repo, runId).read();
  const stop = rows.findIndex((row) => row.event === "exit-cause" && row.data.cause === "deliberate");
  expect(stop).toBeGreaterThan(-1);
  expect(rows.findIndex((row) => row.event === "task-failed" && row.taskId === "T1")).toBeGreaterThan(stop);
  expect(rows.some((row) => row.event === "task-dispatch")).toBe(false);

  const resumed = await runDaemon(repo, { adapters: [fake], runId, resume: true, retryFailed: true, approvalWindowMs: 0 });
  expect(resumed.done).toEqual(["T1"]);
});
