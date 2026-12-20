import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { latestWorkerUsage } from "../../src/fleet/usage.js";

const now = Date.parse("2026-12-17T12:00:00Z");
const old = "gpt-6.2-astra", next = "gpt-6.3-astra";
const row = (event: string, data = {}, taskId?: string) => ({ event, data, taskId });
const start = row("run-start"), resume = row("run-resume"), end = row("run-end");
const dispatch = (model = next, ordinal = 0, task = "T1") => row("task-dispatch", { assignment: { adapter: "codex", model }, workerDispatchOrdinal: ordinal }, task);
const launch = (ordinal = 0, task = "T1") => row("worker-launch", { workerDispatchOrdinal: ordinal }, task);
let root: string;
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
function write(rows: unknown[], name = "run-test", age = 1000) {
  const dir = join(root, name); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "journal.jsonl"), rows.map((r, i) => typeof r === "string" ? r : JSON.stringify({ ts: new Date(now - age + i).toISOString(), ...r as object })).join("\n"));
}

test("launch attribution is per task and zero-based dispatch ordinal; cleanup is not a new engagement", () => {
  root = mkdtempSync(join(tmpdir(), "usage-"));
  write([start, dispatch(old), dispatch(next, 0, "T2"), launch(0, "T2"), launch(), end, row("superseded", { by: "run-other" })]);
  expect(latestWorkerUsage(root, now)?.keys).toEqual([`codex:${next}`, `codex:${old}`]);
  write([start, dispatch(next), launch(), end, resume, dispatch(old, 1), launch(1), end]);
  expect(latestWorkerUsage(root, now)?.keys).toEqual([`codex:${old}`]);
});

test("incomplete, malformed, ambiguous or resumed pending evidence cannot produce a negative or fall back to an older engagement", () => {
  root = mkdtempSync(join(tmpdir(), "usage-"));
  write([start, dispatch(), launch(), end], "run-older", 3000);
  for (const rows of [
    [start, dispatch(), launch()], [start, dispatch(), launch(), end, resume],
    [start, dispatch(), launch(), end, resume, dispatch(old, 1)],
    [start, dispatch(), launch(), "{", end], [start, dispatch(), launch(), null, end],
    [start, dispatch(), launch(), dispatch(old, 1), end], [start, dispatch(), launch(), end, launch()],
    [start, dispatch(), dispatch(old), launch(), end], [start, dispatch(), launch(), launch(), end],
    [start, dispatch(), launch(1), end], [start, dispatch(), launch(0, "T2"), end],
    [start, dispatch(), row("worker-launch", { workerDispatchOrdinal: 0, assignment: { adapter: "codex", model: old } }, "T1"), end],
    [start, dispatch(), row("worker-launch", {}, "T1"), end], [start, dispatch(), launch(), row("run-end", { fatal: true })],
    [start, dispatch(), launch(), { ...end, ts: "bad" }], [start, dispatch(), launch(), end, end],
  ]) {
    write(rows);
    expect(latestWorkerUsage(root, now), JSON.stringify(rows)).toBeUndefined();
  }
  write([start, dispatch(old), launch(), end], "run-test", 3000);
  expect(latestWorkerUsage(root, now)).toBeUndefined();
});
