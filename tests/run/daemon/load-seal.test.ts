import { describe, expect, test, vi } from "vitest";
import { resetLoadProviderForTests } from "../../../src/gates/run-gates.js";
import { runDaemon } from "../../../src/run/daemon.js";
import { Journal } from "../../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../../helpers/tmprepo.js";

vi.mock("node:os", async (importOriginal) => {
  const os = await importOriginal<typeof import("node:os")>();
  const load = Math.max(100, 2 * os.availableParallelism() + 1);
  return { ...os, loadavg: () => [load, load, load] };
});

async function runRepairScenario() {
  const { repo, fake } = setupRepo(
    [T("T1")],
    { tasks: { T1: [
      { shell: `echo boom > broken.txt && ${COMMIT} break`, result: { ok: true, summary: "introduced defect" } },
      { shell: `git rm -q broken.txt && echo ok > fixed.txt && ${COMMIT} repair`, result: { ok: true, summary: "repaired" } },
    ] } },
    "gates: { test: 'test ! -f broken.txt' }\n",
  );
  const runId = "run-load-seal";
  const { done } = await runDaemon(repo, { adapters: [fake], runId });
  return { done, events: Journal.open(repo, runId).read() };
}

describe.sequential("gate load under a busy host", () => {
  test("test: at a host load of 100 a single failing test gate over landed commits still earns a repair because the suite pins the gate load provider to 0", async () => {
    const { done, events } = await runRepairScenario();
    expect(done).toEqual(["T1"]);
    expect(events.filter((e) => e.event === "repair-attempt")).toHaveLength(1);
  }, 30_000);

  test("test: the reset control at a host load of 100 takes the host-load path and funds no repair", async () => {
    resetLoadProviderForTests();
    const { done, events } = await runRepairScenario();
    expect(done).toEqual([]);
    expect(events.filter((e) => e.event === "repair-attempt")).toHaveLength(0);
    expect(events.find((e) => e.event === "task-human" && e.taskId === "T1")?.data.reason).toContain("host-load");
  }, 30_000);

  test("test: a test that runs after a provider reset in the same file reads load 0 on every gate row", async () => {
    const { done, events } = await runRepairScenario();
    expect(done).toEqual(["T1"]);
    const gates = events.filter((e) => e.event === "gate-result");
    expect(gates.length).toBeGreaterThan(0);
    for (const gate of gates) expect(gate.data.load1Max).toBe(0);
  }, 30_000);
});
