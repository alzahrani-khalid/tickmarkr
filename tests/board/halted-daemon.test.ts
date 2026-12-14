import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { readRunBoard } from "../../src/board/read.js";

const host = vi.hoisted(() => ({ id: "38a5c211-e387-4607-bdad-1ad7c7e54c8b", name: "fixture" }));
vi.mock("../../src/run/host-identity.js", () => ({ readHostIdentity: () => host }));
const owner = { host, pid: 42, engagementId: "fixture-start" };

const runId = "run-20300310-010000-0000000000000042";
const fixture = join(import.meta.dirname, "../fixtures/board/halted-sigterm");
const epoch = (ts: string) => Date.parse(ts) / 1000;
const stoppedAt = epoch("2030-03-10T04:16:53.813Z");
const now = stoppedAt + 21 * 3600 + 7 * 60;
const deliberate = { at: stoppedAt, cause: "deliberate", signal: "SIGTERM", line: 8 };
const scratch: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function copyRun() {
  const cwd = mkdtempSync(join(tmpdir(), "tkr-board-halt-"));
  scratch.push(cwd);
  mkdirSync(join(cwd, ".git"));
  const root = join(cwd, ".tickmarkr");
  cpSync(fixture, root, { recursive: true });
  const journal = join(root, "runs", runId, "journal.jsonl");
  const rows = readFileSync(journal, "utf8").split("\n");
  const start = JSON.parse(rows[0]!);
  rows[0] = JSON.stringify({ ...start, data: { ...start.data, ...owner } });
  writeFileSync(journal, rows.join("\n"));
  utimesSync(journal, now, now);
  return {
    journal,
    lock: (id: string, pid: number) => writeFileSync(join(root, "graph.lock"), JSON.stringify({ ...owner, runId: id, pid })),
    append: (event: string, ts: string, data = {}) => appendFileSync(journal, JSON.stringify({ event, ts, data }) + "\n"),
    read: () => {
      const board = readRunBoard(cwd, [], [], now);
      if ("empty" in board) throw new Error(board.empty);
      return board;
    },
  };
}

test("the halted sigterm fixture under a dead lock pid reads a deliberate SIGTERM stop at its exit cause timestamp on its last journal line while its fourth task keeps its worker state", () => {
  const run = copyRun();
  run.lock(runId, 42);
  const kill = vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
  });
  const board = run.read();
  expect(kill.mock.calls).toEqual([[42, 0]]);
  expect(board).toMatchObject({ version: 1, ended: null, alive: false, pid: 42, lastEventEpoch: stoppedAt });
  expect(board.halted).toStrictEqual(deliberate);
  expect(board.atEpoch).toBe(now);
  expect(board.tasks).toHaveLength(8);
  expect(board.tasks[3]).toMatchObject({
    id: "T4", state: "worker", attempt: 0, launches: 1, nowSince: epoch("2030-03-10T04:16:33.275Z"),
  });
});

test("a live lifecycle fallback or live lock stays live and another run lock blocks fallback", () => {
  const run = copyRun();
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  expect(run.read()).toMatchObject({ alive: true, pid: 42 });
  expect(kill.mock.calls).toEqual([[42, 0]]);
  kill.mockClear();
  run.lock("run-other", 41);
  expect(run.read()).toMatchObject({ alive: null, pid: null });
  expect(run.read()).not.toHaveProperty("halted");
  expect(kill).not.toHaveBeenCalled();

  run.lock(runId, 42);
  const live = run.read();
  expect(live).toMatchObject({ alive: true, pid: 42, lastEventEpoch: stoppedAt });
  expect(live).not.toHaveProperty("halted");
  expect(kill.mock.calls).toEqual([[42, 0]]);

  run.lock("run-other", 41);
  const end = "2030-03-10T04:17:00.000Z";
  run.append("run-end", end);
  const ended = run.read();
  expect(ended.ended).not.toBeNull();
  expect(ended.lastEventEpoch).toBe(epoch(end));
  expect(ended).not.toHaveProperty("halted");
  expect(kill.mock.calls).toEqual([[42, 0]]);
});

test("an unrecorded halt cause reads for a reopened run or an unclean exit cause after a resume but a deliberate stop under later reap rows keeps its exit cause line", () => {
  const run = copyRun();
  vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
  });
  const reap = "2030-03-10T04:17:00.000Z";
  run.append("worker-reap", reap);
  expect(run.read().halted).toStrictEqual({ ...deliberate, at: epoch(reap) });

  run.append("run-end", reap);
  const resume = "2030-03-10T04:18:00.000Z";
  run.append("run-resume", resume, { ...owner, engagementId: "fixture-resume" });
  const unrecorded = { at: epoch(resume), cause: "unrecorded", signal: null, line: 11 };
  expect(run.read().halted).toStrictEqual(unrecorded);

  run.append("exit-cause", resume, { cause: "unclean", signal: "SIGKILL" });
  run.append("lock-reclaimed", reap);
  expect(run.read().halted).toStrictEqual({ ...unrecorded, at: epoch(reap), line: 13 });

  run.append("exit-cause", reap, { cause: "deliberate", signal: " " });
  expect(run.read().halted).toStrictEqual({ ...unrecorded, at: epoch(reap), cause: "deliberate", line: 14 });
  run.append("run-start", reap, owner);
  expect(run.read().halted).toStrictEqual({ ...unrecorded, at: epoch(reap), line: 15 });
});

test("a journal with no events reads a null lastEventEpoch without halted while an invalid tail timestamp fails the read exactly as at the base", () => {
  const run = copyRun();
  run.append("worker-reap", "invalid");
  expect(run.read).toThrow(new RangeError("not an offset-bearing ISO timestamp with at most millisecond precision: invalid"));

  writeFileSync(run.journal, "");
  const emptyJournal = run.read();
  expect(emptyJournal.lastEventEpoch).toBeNull();
  expect(emptyJournal).not.toHaveProperty("halted");
});
