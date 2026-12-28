import { expect, test } from "vitest";
import { summarize } from "../../src/board/summarize.js";

const start = Date.parse("2026-12-28T10:00:00.000Z") / 1000;
const at = (seconds: number, event: string, data: object = {}, taskId?: string) => ({
  ts: new Date((start + seconds) * 1000).toISOString(), event, data, ...(taskId ? { taskId } : {}),
});
const graph = { tasks: ["A", "B", "C", "D"].map((id) => ({ id, title: id })) };
const board = (events: object[]) => summarize(events as never, graph, 123, true, start + 100, { worker: 600, semantics: 60, test: 10 });
const running = [
  at(0, "run-start", { effectivePolicy: { concurrency: 1 } }),
  at(10, "task-dispatch", { attempt: 0 }, "A"),
  at(11, "phase-start", { phase: "worker" }, "A"),
];

test("the board schedules what is left on the count in force, and a resume brings its own", () => {
  const before = board(running);
  const raised = board([...running, at(50, "concurrency-set", { requested: 4 }), at(51, "concurrency-changed", { from: 1, to: 4 })]);
  expect(before.eta).not.toBeNull();
  expect(JSON.stringify(raised.eta)).not.toBe(JSON.stringify(before.eta));
  const waiting = (summary: typeof before) => summary.tasks.find((task: { id: string }) => task.id === "B")!.now;
  expect(waiting(before)).toContain("1/1 busy");
  expect(waiting(raised)).toContain("1/4 busy");
  const resumed = board([...running, at(51, "concurrency-changed", { from: 1, to: 4 }), at(60, "run-resume", { effectivePolicy: { concurrency: 2 } }),
    at(61, "task-dispatch", { attempt: 0 }, "A")]);
  expect(waiting(resumed)).toContain("/2 busy");
});
