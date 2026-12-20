import { ChildProcess } from "node:child_process";
import { afterEach, expect, test, vi } from "vitest";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { report } from "../../src/cli/commands/report.js";
import { formatSummary, runDaemon } from "../../src/run/daemon.js";
import {
  HostClock, journalInterruption, resetHangClocksForTests, resetSleepEvidenceForTests, runWithInterruptionSink,
  setHangClocksForTests, setSleepEvidenceForTests, withSleepObserver, type SleepObserver, type SleepSegment,
} from "../../src/run/host-interruption.js";
import { Journal } from "../../src/run/journal.js";
import { startKeepAwake } from "../../src/run/keep-awake.js";
import { COMMIT, makeRepo, setupRepo, T } from "../helpers/tmprepo.js";

const origin = 1_700_000_000_000;
const first = { sleep: origin + 2000, wake: origin + 89_000 };
const second = { sleep: origin + 91_000, wake: origin + 93_000 };
function host() {
  let wall = origin, mono = 0, kernel: SleepSegment | undefined;
  const read = vi.fn(() => kernel);
  setHangClocksForTests({ wall: () => wall, mono: () => mono });
  setSleepEvidenceForTests({ platform: () => "darwin", reader: read });
  const child = new ChildProcess();
  child.pid = 111;
  const spawn = vi.fn(() => child);
  const kill = vi.spyOn(child, "kill").mockImplementation(() => child.emit("exit", 0, null));
  return { spawn, child, kill, read, advance(ms: number, segment?: SleepSegment, active = ms) {
    wall += ms; mono += active; kernel = segment;
  } };
}
function setup() {
  const journal = Journal.create(makeRepo(), "run-asleep");
  const time = host();
  const observer: SleepObserver = {};
  vi.useFakeTimers();
  const start = () => startKeepAwake(journal, observer, { platform: "darwin", spawn: time.spawn })!;
  const rows = (name: string) => journal.read().filter(r => r.event === name);
  return { journal, observer, time, start, rows };
}
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); resetSleepEvidenceForTests(); resetHangClocksForTests();
});

test("a host sleep between two gates and one just before the end are each journaled once with start and length", async () => {
  const { start, time, rows } = setup();
  const monitor = start();
  time.advance(90_000, first, 3000);
  vi.advanceTimersByTime(60_000);
  await monitor.ready;
  time.advance(4000, second);
  expect(monitor.finish()).toEqual({ count: 2, durationMs: 89_000 });
  monitor.close();
  expect(rows("host-slept").map(e => e.data)).toEqual([first, second].map(({ sleep, wake }) =>
    ({ start: sleep, wake, durationMs: wake - sleep, keepAwake: true })));
  expect(time.read).toHaveBeenCalledTimes(2);
  expect(time.kill).toHaveBeenCalledTimes(1);
  expect(rows("keep-awake-failed")).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

test("one sleep seen by the timer and by a gate in either order gives exactly one host-slept row", async () => {
  for (const gateFirst of [true, false]) {
    const { journal, observer, start, time, rows } = setup();
    const monitor = start();
    const clock = await withSleepObserver(observer, () => runWithInterruptionSink(journalInterruption(journal, "T1"), async () => new HostClock()));
    const seat = withSleepObserver(observer, () => new HostClock());
    time.advance(90_000, first);
    if (!gateFirst) vi.advanceTimersByTime(60_000);
    expect(clock.check(1000)?.subtractedMs).toBe(87_000);
    expect(rows("host-slept")).toHaveLength(1);
    if (gateFirst) vi.advanceTimersByTime(60_000);
    seat.check(1000);
    expect(rows("host-suspend")).toMatchObject([{ taskId: "T1", data: { subtractedMs: 87_000 } }]);
    monitor.close();
    // Replay the same time and pair on resume, even under a wall clock rewind.
    time.advance(-90_000);
    const resumed = start();
    time.advance(90_000, first);
    vi.advanceTimersByTime(60_000);
    expect(resumed.finish()).toEqual({ count: 1, durationMs: 87_000 });
    resumed.close();
    expect(rows("host-slept")).toHaveLength(1);
    vi.useRealTimers();
  }
});

test("the summary and the report count each recorded sleep once and leave out a gap without a kernel record", async () => {
  const { repo, fake } = setupRepo([T("T1")], { tasks: { T1: [{ shell: `echo done > output.txt && ${COMMIT} done`,
    result: { ok: true, summary: "done" } }] } });
  const time = host();
  const summary = await runDaemon(repo, { adapters: [fake], runId: "run-awake-final", keepAwake: { spawn: time.spawn, platform: "darwin" },
    narrate: row => { if (row.event === "merge") time.advance(90_000, first); },
  });
  const j = Journal.open(repo, summary.runId);
  expect(summary.done).toEqual(["T1"]);
  expect(summary.hostSleep).toEqual({ count: 1, durationMs: 87_000 });
  const events = j.read().map(e => e.event);
  expect(events.indexOf("host-slept")).toBeGreaterThan(events.indexOf("merge"));
  expect(events.indexOf("host-slept")).toBeLessThan(events.indexOf("run-end"));
  j.append("host-poll-overdue", undefined, { wallMs: 100_000 });
  for (const text of [formatSummary(summary), await report([summary.runId], repo), await report([summary.runId, "--md"], repo)]) {
    expect(text).toContain("host slept: 1 time, 87000 ms total — only the last sleep of a gap is known");
  }
}, 60_000);

test("a keep-awake child that ends late gives one failure row and later sleeps are still recorded", async () => {
  const { start, time, rows } = setup();
  const monitor = start();
  vi.advanceTimersByTime(1000);
  await monitor.ready;
  time.advance(90_000, first);
  time.child.emit("exit", 2, null);
  time.child.emit("error", Error("second notice"));
  vi.advanceTimersByTime(59_000);
  time.advance(4000, second);
  monitor.close();
  expect(rows("keep-awake-failed")).toHaveLength(1);
  expect(rows("host-slept").map(e => e.data.keepAwake)).toEqual([true, false]);
});

test("a timer-only gap without kernel evidence is overdue, never sleep or budget credit", () => {
  const { start, time, rows } = setup();
  const monitor = start();
  time.advance(90_000, undefined, 2000);
  vi.advanceTimersByTime(60_000);
  time.advance(70_000, first);
  monitor.close();
  expect(rows("host-slept")).toEqual([]);
  expect(rows("host-poll-overdue").map(row => row.data.subtractedMs)).toEqual([0, 0]);
});

test("another platform starts no child and no timer and writes no row", () => {
  const { time, journal, observer } = setup();
  expect(startKeepAwake(journal, observer, { platform: "linux", spawn: time.spawn })).toBeUndefined();
  expect(time.spawn).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  expect(journal.read()).toEqual([]);
});


test("an early stop cancels startup and the last poll precedes cleanup without a spurious failure", async () => {
  const { start, time, rows } = setup();
  const monitor = start();
  time.advance(90_000, first);
  monitor.finish();
  monitor.close();
  await monitor.ready;
  expect(vi.getTimerCount()).toBe(0);
  expect(rows("host-slept")).toHaveLength(1);
  expect(rows("keep-awake-failed")).toEqual([]);
});


test("a failed journal replay cannot prevent the power assertion or duplicate uncertain sleep evidence", async () => {
  const { time, journal, observer, rows } = setup();
  const read = vi.spyOn(journal, "read").mockImplementationOnce(() => { throw Error("unreadable history"); });
  const monitor = startKeepAwake(journal, observer, { platform: "darwin", spawn: time.spawn });
  expect(time.spawn).toHaveBeenCalledOnce();
  read.mockRestore();
  vi.advanceTimersByTime(1000);
  await monitor!.ready;
  time.advance(90_000, first);
  vi.advanceTimersByTime(59_000);
  monitor!.close();
  expect(time.kill).toHaveBeenCalledTimes(1);
  expect(rows("keep-awake")).toHaveLength(1);
  expect(rows("host-slept")).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

test("resume protects the engagement and records sleep while its narrator is still being placed", async () => {
  const { repo, fake } = setupRepo([T("T1")], { tasks: { T1: [{ shell: `echo done > output.txt && ${COMMIT} done`,
    result: { ok: true, summary: "done" } }] } });
  const runId = "run-resume-setup-sleep";
  await runDaemon(repo, { adapters: [fake], runId });
  const time = host();
  let startsAtPlacement = -1;
  const driver = Object.assign(new SubprocessDriver(), { async narrator() {
    startsAtPlacement = time.spawn.mock.calls.length;
    time.advance(90_000, first, 3000);
    throw Error("synthetic narrator placement delay");
  } });
  const summary = await runDaemon(repo, { adapters: [fake], runId, driver, resume: true,
    keepAwake: { spawn: time.spawn, platform: "darwin" } });
  expect(startsAtPlacement).toBe(1);
  expect(summary.hostSleep).toEqual({ count: 1, durationMs: 87_000 });
  const events = Journal.open(repo, runId).read().map(e => e.event);
  expect(events.indexOf("host-slept")).toBeGreaterThan(events.indexOf("run-resume"));
  expect(events.indexOf("host-slept")).toBeLessThan(events.lastIndexOf("run-end"));
}, 60_000);
