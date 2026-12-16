import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { captureBaseline, ceilingKillResult } from "../../src/gates/baseline.js";
import { resetGateCpuAccountantFactoryForTests, runLlmDetailed, setGateCpuAccountantFactoryForTests } from "../../src/gates/llm.js";
import { reviewGate } from "../../src/gates/review.js";
import { runManifestedTest, verifyManifestReport } from "../../src/gates/test-manifest.js";
import { TaskSchema } from "../../src/graph/schema.js";
import { resetSpawnForTests, setSpawnForTests, shell } from "../../src/run/git.js";
import {
  HOST_DEADLINE_CHECK_MS, HostClock, journalInterruption, resetHangClocksForTests, resetSleepEvidenceForTests,
  runWithInterruptionSink, setHangClocksForTests, setSleepEvidenceForTests, type SleepSegment,
} from "../../src/run/host-interruption.js";
import { Journal } from "../../src/run/journal.js";
import { seatShellCeiling, workerReapHost } from "../../src/run/stall.js";
import { makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const origin = 1_600_000_000_000;
const limit = 7_000;
const wake = 9_000;
const sleep = { sleep: origin + 2_000, wake: origin + 5_000 };

function host(segment?: SleepSegment) {
  const time = { wall: 0, mono: 0 };
  const read = vi.fn(() => segment);
  setHangClocksForTests({ wall: () => origin + time.wall, mono: () => time.mono });
  setSleepEvidenceForTests({ platform: () => "darwin", reader: read });
  return {
    read,
    time,
    advance(wallMs: number, monoMs = wallMs) {
      time.wall += wallMs;
      time.mono += monoMs;
    },
  };
}

function reviewFixture() {
  const task = TaskSchema.parse(T("T1", { files: ["src/work.ts"] }));
  const { repo, fake } = setupRepo([task], {});
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.review.timeoutMs = limit;
  const channels = fake.channels(cfg);
  const driver = new SubprocessDriver();
  vi.spyOn(driver, "run").mockResolvedValue(undefined);
  const close = vi.spyOn(driver, "close");
  vi.spyOn(workerReapHost, "snapshot").mockResolvedValue([]);
  setGateCpuAccountantFactoryForTests(() => ({
    async start() {}, async stop() {}, read: () => ({ gaps: 0 }),
  }));
  return {
    driver, close, fake, repo,
    review: () => reviewGate(task, repo, "HEAD", channels[0]!, channels, [fake], cfg,
      { driver, keep: true, nameFor: () => "fixture", labelFor: () => "Fixture" }),
  };
}

/** Simulate an event-loop pause by moving both service clocks before delivering the next timer. */
const nextTimer = async () => { await vi.advanceTimersToNextTimerAsync(); };
const fakeTimers = () => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "clearImmediate"] }); };

function simulatedCommand() {
  const child = Object.assign(new EventEmitter(), {
    pid: 812347, stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
  });
  const spawn = vi.fn((_file: string, _args: string[]) => {
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  setSpawnForTests(spawn as unknown as Parameters<typeof setSpawnForTests>[0]);
  let exited = false;
  const exit = (code: number) => {
    exited = true;
    child.emit("exit", code, null);
  };
  const close = (code: number) => child.emit("close", code, null);
  const kill = vi.spyOn(process, "kill").mockImplementation(pid => {
    expect(pid).toBe(-child.pid);
    if (exited) close(7);
    else {
      child.emit("exit", null, "SIGKILL");
      child.emit("close", null, "SIGKILL");
    }
    return true;
  });
  return { child, spawn, exit, close, kill };
}

afterEach(() => {
  resetHangClocksForTests();
  resetSleepEvidenceForTests();
  resetSpawnForTests();
  resetGateCpuAccountantFactoryForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("test: a review limit that fires after a gap reports the limit the active time the wall time and the cause of the gap", async () => {
  const { driver, close, review } = reviewFixture();
  const wait = vi.spyOn(driver, "waitOutput");
  vi.spyOn(driver, "read").mockResolvedValue("checking the fixture");
  for (const segment of [sleep, undefined]) {
    const clock = host(segment);
    wait.mockImplementationOnce(async () => {
      clock.advance(wake);
      return false;
    }).mockImplementation(async (_slot, _pattern, ms = 0) => {
      clock.advance(ms + 250);
      return false;
    });
    const result = await review();
    const wallMs = segment ? 10_250 : wake;
    const activeMs = segment ? 7_250 : wake;
    const latenessMs = activeMs - limit;
    const cause = segment ? "suspended" : "unknown";
    expect(result).toMatchObject({ pass: false, meta: {
      cause: "timeout",
      timeout: { limitMs: limit, wallMs, activeMs, latenessMs, cause,
        gap: { wallMs: wake, monoMs: wake, subtractedMs: segment ? 3_000 : 0 } },
    } });
    expect(result.details).toContain(`${limit} ms limit, ${activeMs} ms active of ${wallMs} ms wall, ${latenessMs} ms late, ${wake} ms gap (${cause})`);
  }
  expect(close).toHaveBeenCalledTimes(2);
});

test("test: a command limit that fires after a gap reports the same fields and journals the gap", async () => {
  const journal = Journal.create(makeTestTempDir("host-gap-journal-"), "run-gap");
  fakeTimers();
  for (const segment of [sleep, undefined]) {
    const clock = host(segment);
    const { kill } = simulatedCommand();
    const pending = runWithInterruptionSink(journalInterruption(journal, "T1"), () => shell("fixture", "/tmp", limit));
    clock.advance(wake);
    await nextTimer(); // overdue sample
    await nextTimer(); // pending child events get a turn before the decision
    if (segment) {
      expect(kill).not.toHaveBeenCalled();
      clock.advance(HOST_DEADLINE_CHECK_MS + 250);
      await nextTimer();
    }
    const result = await pending;
    const wallMs = segment ? 10_250 : wake;
    const activeMs = segment ? 7_250 : wake;
    const latenessMs = activeMs - limit;
    const cause = segment ? "suspended" : "unknown";
    expect(result).toMatchObject({
      timedOut: true, durationMs: wallMs,
      timeout: { limitMs: limit, activeMs, wallMs, latenessMs, cause,
        gap: { wallMs: wake, monoMs: wake, subtractedMs: segment ? 3_000 : 0 } },
    });
    expect(ceilingKillResult("test", result, limit)).toMatchObject({
      pass: false, meta: { kind: "ceiling-kill", timeout: result.timeout },
    });
    expect(kill).toHaveBeenCalledTimes(1);
    kill.mockRestore();
  }
  expect(journal.read().map(({ event, taskId, data }) => [event, taskId, data.subtractedMs])).toEqual([
    ["host-suspend", "T1", 3_000],
    ["host-poll-overdue", "T1", 0],
  ]);
});

test("test: proved sleep is credited once, clipped to its gap, and a backward clock or an unproved gap earns none", () => {
  const clock = host({ sleep: origin - 2_000, wake: origin + 8_000 });
  const elapsed = new HostClock();
  clock.advance(10_000, 7_000);
  // The kernel overlap is 8000, greater than the offset of 3000. Their sum exceeds the gap.
  expect(elapsed.check(1000)).toMatchObject({ kind: "host-suspend", subtractedMs: 8_000 });
  expect(elapsed.activeMs).toBe(2_000);
  expect(elapsed.suspendedSince(origin + 6_000)).toBe(3_000); // the later file saw two seconds of the segment

  clock.advance(-4_000, 3_000);
  expect(elapsed.check(1000)).toMatchObject({ kind: "unknown", subtractedMs: 0 });
  expect(clock.read).toHaveBeenCalledTimes(1);
  clock.advance(6_000);
  // This wall interval overlaps the same kernel segment again after the wall clock went backwards.
  expect(elapsed.check(1000)).toMatchObject({ kind: "unknown", subtractedMs: 0 });
  expect(elapsed.suspendedSince(origin)).toBe(8_000);

  const later = host({ sleep: origin + 500, wake: origin + 100_000 });
  const offset = new HostClock();
  later.advance(200_000, 20_000);
  expect(offset.check(1000)).toMatchObject({ kind: "host-suspend", subtractedMs: 180_000 });
  expect(offset.activeMs).toBe(20_000);
  later.advance(5_000, -1);
  expect(offset.check(1000)).toMatchObject({ kind: "unknown", subtractedMs: 0 });

  const rewound = host({ sleep: origin - 49_000, wake: origin - 47_000 });
  const service = new HostClock();
  rewound.advance(-50_000, 1_000);
  expect(service.check(1000)).toBeUndefined();
  rewound.advance(4_000);
  expect(service.check(1000)).toMatchObject({ kind: "host-suspend", subtractedMs: 2_000 });
  expect(service.activeMs).toBe(3_000);
});

test("test: a captured baseline time leaves proved sleep out", async () => {
  const repo = makeTestTempDir("baseline-gap-");
  fakeTimers();
  const cases = [
    { label: "unproved gap", wallMs: 9_500, monoMs: 9_500, creditedMs: 0 },
    { label: "on-time exit", wallMs: 450, monoMs: 450, creditedMs: 0 },
    { label: "kernel sleep overlap", wallMs: 9_500, monoMs: 9_500, segment: sleep, creditedMs: 3_000 },
    { label: "sleep record outside the gap", wallMs: 4_000, monoMs: 4_000,
      segment: { sleep: origin - 4_000, wake: origin - 1_000 }, creditedMs: 0 },
    { label: "wall-over-monotonic offset", wallMs: 6_000, monoMs: 2_000, segment: sleep, creditedMs: 4_000 },
  ];
  for (const { label, wallMs, monoMs, segment, creditedMs } of cases) {
    const clock = host(segment);
    const command = simulatedCommand();
    const pending = captureBaseline(repo, { build: "fixture" });
    expect(command.spawn).toHaveBeenCalledTimes(1);
    clock.advance(wallMs, monoMs);
    // The wake delivers the exit before the watchdog callback, so capture must sample at exit too.
    command.exit(0);
    command.close(0);
    const captured = await pending;
    expect.soft(captured.commands.build, label).toMatchObject({ exitCode: 0, durationMs: wallMs - creditedMs });
    expect(command.kill).not.toHaveBeenCalled();
    command.kill.mockRestore();
  }
});

test("test: a verdict or an exit that arrived during a gap is accepted with its own result and no timeout kill", async () => {
  const { driver, close, review } = reviewFixture();
  const seat = host();
  let verdict = "";
  vi.spyOn(driver, "waitOutput").mockImplementation(async (_slot, pattern) => {
    const nonce = /TICKMARKR_EXIT_([0-9a-f]+):/.exec(pattern)![1]!;
    seat.advance(wake);
    verdict = JSON.stringify({ nonce, approve: true, issues: [] });
    return false; // verdict reached the pane, its exit trailer did not
  });
  vi.spyOn(driver, "read").mockImplementation(async () => verdict);
  expect(await review()).toMatchObject({ pass: true });
  expect(close).not.toHaveBeenCalled();

  fakeTimers();
  const clock = host();
  const { child, exit, kill } = simulatedCommand();
  const onTimeout = vi.fn();
  const result = shell("fixture", "/tmp", limit, false, {
    onTimeout,
    onHostInterruption: () => {
      setImmediate(() => {
        child.stdout.write("own exit output");
        exit(7); // deliver the queued leader exit while a descendant still owns stdout
      });
    },
  });
  clock.advance(wake);
  await nextTimer();
  await nextTimer();
  expect(kill).not.toHaveBeenCalled();
  expect(onTimeout).not.toHaveBeenCalled();
  clock.advance(2_000);
  await nextTimer(); // independent post-exit pipe grace, not a timeout signal
  expect(await result).toMatchObject({ code: 7, timedOut: false, stdout: "own exit output" });
  expect(kill).toHaveBeenCalledTimes(1);
  expect(onTimeout).not.toHaveBeenCalled();
});

test("an overdue headless shell backstop harvests a review reply before sending a timeout signal", async () => {
  const { fake, repo } = reviewFixture();
  fakeTimers();
  const clock = host();
  const command = simulatedCommand();
  vi.spyOn(workerReapHost, "identity").mockResolvedValue("fixture birth");
  const nonce = "beef";
  const pending = runLlmDetailed(fake, "fake-1", `TICKMARKR-REVIEW\nVERDICT_NONCE: ${nonce}`, repo, undefined, limit);
  const dispatch = command.spawn.mock.calls[0]![1].at(-1)!;
  const seatLog = /tee -a '([^']+)'/.exec(dispatch)![1]!;
  const verdict = JSON.stringify({ nonce, approve: false, issues: ["fixture finding"] });
  writeFileSync(seatLog, verdict);
  // Exceed both the primary review limit and the shell's additional pipe-drain allowance.
  clock.advance(limit + 45_000);
  await nextTimer();
  await nextTimer();
  const result = await pending;
  expect(result).toMatchObject({ output: verdict, timedOut: false, transport: false });
  expect(result).not.toHaveProperty("exitCode");
  expect(result).not.toHaveProperty("timeout");
});

test("the headless seat ceiling samples sleep before reaping its owned process tree", async () => {
  fakeTimers();
  const clock = host(sleep);
  const pid = 812348;
  const root = { pid, ppid: process.pid, group: pid, session: String(pid), command: "fixture", identity: "fixture birth" };
  const parent = { ...root, pid: process.pid, ppid: 1, group: process.pid, identity: "daemon birth" };
  vi.spyOn(workerReapHost, "identity").mockResolvedValue(root.identity);
  const snapshot = vi.spyOn(workerReapHost, "snapshot").mockResolvedValueOnce([parent, root]).mockResolvedValue([parent]);
  const kill = vi.spyOn(workerReapHost, "kill").mockImplementation(() => {});
  const ceiling = seatShellCeiling(limit);
  ceiling.onSpawn(pid);
  clock.advance(wake);
  await nextTimer();
  await nextTimer();
  expect(snapshot).not.toHaveBeenCalled();
  clock.advance(HOST_DEADLINE_CHECK_MS);
  await nextTimer();
  await ceiling.stop();
  expect(kill).toHaveBeenCalledWith(-pid);
  expect(ceiling).toMatchObject({ timedOut: true, timeout: {
    limitMs: limit, activeMs: limit, wallMs: limit + 3_000, latenessMs: 0, cause: "suspended",
  } });
});

test("a manifested file hang wins when its active budget ties the command ceiling", async () => {
  fakeTimers();
  const clock = host(sleep);
  const { kill } = simulatedCommand();
  const reportPath = join(makeTestTempDir("hang-gap-"), "report.json");
  const manifest = ["tests/held.test.ts"];
  const nonce = "fixture-hang";
  writeFileSync(reportPath, JSON.stringify({ nonce, requested: manifest, started: { [manifest[0]!]: origin }, completed: {} }));
  const pending = runManifestedTest("fixture", "/tmp", {
    manifest, nonce, reportPath, pollMs: HOST_DEADLINE_CHECK_MS, overallCeilingMs: limit,
  });
  clock.advance(wake);
  await nextTimer();
  await nextTimer();
  expect(kill).not.toHaveBeenCalled();
  clock.advance(HOST_DEADLINE_CHECK_MS);
  await nextTimer();
  const result = await pending;
  expect(result).toMatchObject({
    killedFile: manifest[0], hangBudgetMs: limit, hangActiveMs: limit, hangWallMs: 10_000,
    interruptions: [expect.objectContaining({ subtractedMs: 3_000 })],
    timeout: { limitMs: limit, activeMs: limit, wallMs: 10_000, latenessMs: 0, cause: "suspended" },
  });
  expect(verifyManifestReport({ manifest, nonce, ...result })).toMatchObject({
    pass: false, kind: "infra", meta: { kind: "hang", file: manifest[0] },
  });
});
