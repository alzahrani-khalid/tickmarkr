import { expect, test } from "vitest";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import type { Slot } from "../../../src/drivers/types.js";
import { runDaemon } from "../../../src/run/daemon.js";
import { Journal } from "../../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../../helpers/tmprepo.js";

const work = (id: string) => [{ shell: `echo ${id} > ${id}.txt && ${COMMIT} ${id}`, result: { ok: true, summary: id } }];

/** T2 needs T1, and the driver fails in the given way as soon as T1 is merged. */
async function runWith(runId: string, driver: SubprocessDriver) {
  const { repo, fake } = setupRepo([T("T1", { files: ["T1.txt"] }), T("T2", { files: ["T2.txt"], deps: ["T1"] })],
    { tasks: { T1: work("T1"), T2: work("T2") } });
  const summary = await runDaemon(repo, { adapters: [fake], driver, runId, approvalWindowMs: 0, exit: () => {} });
  const journal = Journal.open(repo, runId);
  return { summary, rows: journal.read(), telemetry: journal.readTelemetry() };
}

function staysDone({ summary, rows, telemetry }: Awaited<ReturnType<typeof runWith>>, error: string) {
  expect(summary).toMatchObject({ done: ["T1", "T2"], failed: [], human: [] });
  expect(rows.filter((row) => row.event === "worker-launch").map((row) => row.taskId)).toEqual(["T1", "T2"]);
  expect(rows.filter((row) => row.event === "merge").map((row) => row.taskId)).toEqual(["T1", "T2"]);
  expect(rows.some((row) => ["task-failed", "task-human"].includes(row.event))).toBe(false);
  expect(rows.filter((row) => row.event === "post-merge-failed")).toEqual([
    expect.objectContaining({ taskId: "T1", data: expect.objectContaining({ error: expect.stringContaining(error) }) }),
  ]);
  expect(telemetry.filter((row) => row.taskId === "T1").map((row) => row.outcome)).toEqual(["done"]);
}

test("a merged task stays done when the app that shows it does not answer", async () => {
  const driver = Object.assign(new SubprocessDriver(), {
    async project(taskId: string, state: string) {
      if (taskId === "T1" && state === "completed") throw new Error("the app did not answer");
    },
  });
  staysDone(await runWith("run-after-merge-project", driver), "the app did not answer");
}, 120_000);

test("a merged task stays done when its terminal cannot be closed", async () => {
  let merged = false;
  let refused = false;
  const driver = new class extends SubprocessDriver {
    async project(taskId: string, state: string) { if (taskId === "T1" && state === "completed") merged = true; }
    override async close(slot: Slot) {
      if (merged && !refused) { refused = true; throw new Error("the terminal is still busy"); }
      await super.close(slot);
    }
  }();
  staysDone(await runWith("run-after-merge-close", driver), "the terminal is still busy");
}, 120_000);
