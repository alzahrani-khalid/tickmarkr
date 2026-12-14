import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { approve } from "../../src/cli/commands/approve.js";
import { readRunRecord, recordProjection, status } from "../../src/cli/commands/status.js";
import { graphDefinitionHash, loadGraph } from "../../src/graph/graph.js";
import { runMetrics } from "../../src/report/compare.js";
import { runDaemon, type RunOptions } from "../../src/run/daemon.js";
import { graphSpecIdentity } from "../../src/run/engagement-spec.js";
import * as host from "../../src/run/host-identity.js";
import { Journal, physicalLine, readJournalSnapshot, type JournalEvent } from "../../src/run/journal.js";
import * as locks from "../../src/run/lock.js";
import type { QuietBeatClock } from "../../src/run/quiet-beat.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const runId = "run-quiet-beat";
const pathFor = (journal: Journal) => join(journal.dir, "journal.jsonl");
const beats = (journal: Journal) => journal.read().filter(({ event }) => event === "daemon-beat");
const gates = ["build", "test", "lint", "evidence", "scope"];
const buildConfig = 'gates: { build: "true" }\n';
const parkedRepo = () => setupRepo([T("parked", { humanGate: true, gates })], {
  tasks: { parked: [{ shell: `echo released > released.txt && ${COMMIT} released`, result: { ok: true, summary: "released" } }] },
}, buildConfig);
const stopDaemon = (prior: NodeJS.SignalsListener[]) => {
  const handler = process.listeners("SIGTERM").find((listener) => !prior.includes(listener));
  if (!handler) throw new Error("daemon did not register a termination handler");
  handler("SIGTERM");
};

class ManualClock implements QuietBeatClock {
  private elapsed = 0;
  private timer?: { at: number; wake: () => void };
  now = () => this.elapsed;

  schedule(delayMs: number, wake: () => void): () => void {
    if (this.timer) throw new Error("quiet beat timer already armed");
    const timer = { at: this.elapsed + delayMs, wake };
    this.timer = timer;
    return () => {
      if (this.timer === timer) this.timer = undefined;
    };
  }

  get armed(): boolean { return this.timer !== undefined; }

  advance(ms: number): void {
    const until = this.elapsed + ms;
    while (this.timer && this.timer.at <= until) {
      const { at, wake } = this.timer;
      this.timer = undefined;
      this.elapsed = at;
      wake();
    }
    this.elapsed = until;
  }
}

// The narrator runs synchronously after a row is written. Hold the daemon at that
// boundary while advancing only its quiet-beat clock.
function atDaemonRow(
  repo: string,
  fake: ReturnType<typeof parkedRepo>["fake"],
  clock: ManualClock,
  exercise: (journal: Journal) => void,
  opts: RunOptions = {},
  boundary = "approval-window-start",
): Promise<void> {
  let exercised = false;
  let failure: unknown;
  return runDaemon(repo, {
    adapters: [fake], runId, quietBeatClock: clock, approvalWindowMs: 0, ...opts,
    narrate(row) {
      opts.narrate?.(row);
      if (!exercised && row.event === boundary) {
        exercised = true;
        try { exercise(Journal.open(repo, runId)); }
        catch (error) { failure = error; }
      }
    },
  }).then(() => {
    if (failure) throw failure;
    expect(exercised).toBe(true);
  }, (error: unknown) => {
    throw failure ?? error;
  });
}

const cut = vi.hoisted(() => ({
  next: undefined as undefined | { path: string; keep: (bytes: Buffer) => number },
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const append: typeof fs.appendFileSync = (path, data, options) => {
    const interruption = cut.next;
    if (interruption && path === interruption.path && fs.existsSync(`${path}.append.stage`)) {
      cut.next = undefined;
      const bytes = Buffer.from(data);
      fs.appendFileSync(path, bytes.subarray(0, interruption.keep(bytes)), options);
      throw new Error("quiet beat write interrupted");
    }
    fs.appendFileSync(path, data, options);
  };
  return { ...fs, appendFileSync: append, default: { ...fs, appendFileSync: append } };
});

afterEach(() => {
  cut.next = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

test("a production daemon emits quiet beats after successive sixty-second gaps", async () => {
  const { repo, fake } = parkedRepo();
  const clock = new ManualClock();
  let armedAtEnd: boolean | undefined;
  await atDaemonRow(repo, fake, clock, (journal) => {
    const engagement = journal.read().find(({ event }) => event === "run-start")!;
    clock.advance(60_000); // Startup progress resets the first interval.
    expect(beats(journal)).toHaveLength(0);
    for (let count = 0; count < 2; count++) {
      clock.advance(59_999);
      expect(beats(journal)).toHaveLength(count);
      clock.advance(1);
      expect(beats(journal).map(({ data }) => data)).toEqual(
        Array.from({ length: count + 1 }, () => ({ pid: process.pid, engagementId: engagement.data.engagementId })),
      );
    }
  }, { narrate: (row) => { if (row.event === "run-end") armedAtEnd = clock.armed; } });
  expect(armedAtEnd).toBe(false);
  expect(clock.armed).toBe(false);
  clock.advance(120_000);
  expect(beats(Journal.open(repo, runId))).toHaveLength(2);
});

test("the production beat waits another sixty quiet seconds after a second-fifty-nine write or an approval append between the final unlocked sample and append-lock admission", async () => {
  const { repo, fake } = parkedRepo();
  const clock = new ManualClock();
  await atDaemonRow(repo, fake, clock, (journal) => {
    clock.advance(60_000);
    clock.advance(59_000);
    journal.append("scope-observed", "parked", { summary: "durable update" });
    clock.advance(1_000);
    expect(beats(journal)).toHaveLength(0);
    clock.advance(59_999);
    expect(beats(journal)).toHaveLength(0);
    const realTry = Journal.prototype.tryDaemonBeat;
    vi.spyOn(Journal.prototype, "tryDaemonBeat").mockImplementationOnce(function (this: Journal, id, sample) {
      locks.withApprovalRecoveryLock(repo, runId, () => journal.appendApproval("parked", {
        by: "operator", via: "cli", park: journal.newestBinding("parked"),
      }));
      realTry.call(this, id, sample);
    });
    clock.advance(1);
    expect(journal.read().at(-1)?.event).toBe("task-approved");
    expect(beats(journal)).toHaveLength(0);
    clock.advance(59_999);
    expect(beats(journal)).toHaveLength(0);
    clock.advance(1);
    expect(beats(journal)).toHaveLength(1);

    // An identical-size replacement with identical contents still changes file identity.
    const path = pathFor(journal);
    writeFileSync(`${path}.replacement`, readFileSync(path));
    renameSync(`${path}.replacement`, path);
    clock.advance(60_000);
    expect(beats(journal)).toHaveLength(1);
    clock.advance(60_000);
    expect(beats(journal)).toHaveLength(2);
  });
});

test("a resumed daemon on another host stamps only its new engagement while phase and usage totals ignore beats", async () => {
  const { repo, fake } = parkedRepo();
  const identity = vi.spyOn(host, "ensureHostIdentity").mockReturnValue({ id: "host-a", name: "first-host" });
  const firstClock = new ManualClock();
  await atDaemonRow(repo, fake, firstClock, (journal) => {
    firstClock.advance(120_000);
    expect(beats(journal)).toHaveLength(1);
    journal.telemetry({ shape: "implement", taskId: "parked", adapter: "fake", model: "fake-1",
      channel: "sub", attempts: 1, gateFails: 0, consults: 0, durationMs: 3,
      tokens: { input: 11, output: 4 }, meteredAttempts: 1, outcome: "human" });
  });
  await approve([runId, "parked", "--by", "operator"], repo);
  const clock = new ManualClock();
  identity.mockReturnValue({ id: "host-b", name: "second-host" });
  await atDaemonRow(repo, fake, clock, (journal) => {
    const before = journal.read();
    const first = before.find(({ event }) => event === "run-start")!;
    const resume = before.find(({ event }) => event === "run-resume")!;
    expect(first.data.host).toEqual({ id: "host-a", name: "first-host" });
    expect(resume.data.host).toEqual({ id: "host-b", name: "second-host" });
    expect(resume.data.engagementId).not.toBe(first.data.engagementId);
    const sample = journal.progressSample()!;
    journal.tryDaemonBeat(String(first.data.engagementId), sample);
    expect(beats(journal)).toHaveLength(1);

    const graph = loadGraph(repo);
    const projected = () => recordProjection(readRunRecord(repo, graph, runId), graph, () => true);
    const phase = projected().activity;
    expect(phase.get("parked")?.state).toBe("implementing");
    const usage = runMetrics(before, journal.readTelemetry());
    expect(usage.tokensTotal).toBe(15);
    clock.advance(60_000);
    expect(beats(journal)).toHaveLength(1);
    clock.advance(60_000);
    expect(beats(journal).map(({ data }) => data)).toEqual([
      { pid: process.pid, engagementId: first.data.engagementId },
      { pid: process.pid, engagementId: resume.data.engagementId },
    ]);
    expect(projected().activity).toEqual(phase);
    expect(runMetrics(journal.read(), journal.readTelemetry())).toEqual(usage);
  }, { resume: true }, "worker-launch");
});

test("the beat cut matrix gives no liveness evidence to incomplete beats. Synced funding and unrelated work stay readable across both resumes", async () => {
  const matrix = [
    { keep: () => 0, recovered: 0 },
    { keep: () => 27, recovered: 0 },
    { keep: (bytes: Buffer) => bytes.length - 1, recovered: 1 },
  ];
  for (const { keep, recovered } of matrix) {
    const completed = (name: string) => [{
      shell: `echo ${name} > ${name}.txt && ${COMMIT} ${name}`, result: { ok: true, summary: name },
    }];
    const { repo, fake } = setupRepo([T("funded", { humanGate: true, gates }), T("approval", { humanGate: true, gates }), T("unrelated", { gates })], {
      tasks: { funded: completed("funded"), approval: completed("approval"), unrelated: completed("unrelated") },
    }, buildConfig);
    const options = { adapters: [fake], runId, approvalWindowMs: 0, concurrency: 1, reviewMedians: false };
    await runDaemon(repo, options);
    await approve([runId, "funded", "--by", "operator"], repo);

    const journal = Journal.open(repo, runId);
    const start = journal.read().find(({ event }) => event === "run-start")!;
    const engagementId = "00000000-0000-4000-8000-000000000015";
    const { graphDefinitionHash, specPath, specVersion } = start.data;
    journal.append("run-resume", undefined, {
      pid: process.pid, engagementId, graphDefinitionHash, specPath, specVersion, integrationAnchor: "journal",
    });
    journal.append("task-dispatch", "funded", { attempt: 1 });
    const path = pathFor(journal);
    const before = journal.readSourced();
    const prefix = readFileSync(path);
    cut.next = { path, keep };
    expect(() => journal.append("daemon-beat", undefined, { pid: process.pid, engagementId })).toThrow("quiet beat write interrupted");
    expect(readJournalSnapshot(path).unreadableLines).toEqual([]);
    expect(journal.read()).toEqual(before.events);
    expect(beats(journal)).toHaveLength(0);

    // The approval is the first writer after the cut. Both resumes must see the same
    // original physical slots and the same single decision on each park.
    await approve([runId, "approval", "--by", "operator"], repo);
    for (let attempt = 0; attempt <= 2; attempt++) {
      expect(readFileSync(path).subarray(0, prefix.length)).toEqual(prefix);
      expect(journal.readSourced().lines.slice(0, before.lines.length)).toEqual(before.lines);
      expect(journal.read().slice(0, before.events.length)).toEqual(before.events);
      expect(readJournalSnapshot(path).unreadableLines).toEqual([]);
      expect(journal.read().filter(({ event }) => event === "task-approved").map(({ taskId }) => taskId)).toEqual(["funded", "approval"]);
      expect(beats(journal)).toHaveLength(recovered);
      expect(journal.replayStatuses().get("unrelated")).toBe("done");
      if (attempt < 2) await runDaemon(repo, { ...options, resume: true });
    }
  }
}, 60_000);

test("appending a daemon beat under a fixed clock leaves status age narration and totals unchanged and a run beat citing it as progress is refused", async () => {
  const { repo } = parkedRepo();
  const journal = Journal.create(repo, runId);
  const graph = loadGraph(repo);
  const engagementId = "00000000-0000-4000-8000-000000000015";
  const ts = "2026-12-01T00:00:00.000Z";
  const events: JournalEvent[] = [
    { ts, event: "run-start", data: { pid: process.pid, engagementId, graphDefinitionHash: graphDefinitionHash(graph), ...graphSpecIdentity(graph) } },
    { ts, event: "task-dispatch", taskId: "parked", data: { attempt: 1, assignment: { adapter: "fake", model: "fake-1" } } },
    { ts, event: "phase-start", taskId: "parked", data: { phase: "worker" } },
  ];
  appendFileSync(pathFor(journal), events.map((row) => JSON.stringify(row) + "\n").join(""));
  const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const columns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
  Object.defineProperty(process.stdout, "columns", { configurable: true, value: 160 });
  vi.stubEnv("NO_COLOR", undefined);
  const now = () => Date.parse(ts) + 83_000;
  const facts = async () => (await status([runId], repo, { now })).replace(/\x1b\[[0-9;]*m/gu, "")
    .split("\n").filter((line) => /last event|now:|\d+\/\d+ (tasks )?done/.test(line))
    .map((line) => line.replace(/load1 \d+(\.\d+)?/, ""));
  try {
    const before = await facts();
    expect(before.join("\n")).toContain("last event");
    expect(before.join("\n")).toContain("now:");
    expect(before.join("\n")).toMatch(/0\/1 (tasks )?done/);
    journal.append("daemon-beat", undefined, { pid: process.pid, engagementId });
    expect(await facts()).toEqual(before);
    const rows = journal.read();
    const beatLine = physicalLine(rows, rows.length - 1);
    const binding = { pid: process.pid, predecessor: beatLine, engagementKey: ts };
    expect(() => journal.append("run-beat", undefined, { ...binding, progressLine: beatLine })).toThrow(/lost its journal binding/);
    journal.append("run-beat", undefined, { ...binding, progressLine: 3 });
    expect(await facts()).toEqual(before);
  } finally {
    if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
    else Reflect.deleteProperty(process.stdout, "isTTY");
    if (columns) Object.defineProperty(process.stdout, "columns", columns);
    else Reflect.deleteProperty(process.stdout, "columns");
  }
});

test("a beat timer facing an append lock held by another live process returns, lets abort proceed and lands no late beat", async () => {
  const { repo, fake } = parkedRepo();
  const clock = new ManualClock();
  const prior = process.listeners("SIGTERM");
  let onExit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => { onExit = resolve; });
  // Start the child before the synchronous narrator boundary. It holds its own PID's
  // marker and releases it on command, with a watchdog so a waiting timer fails the test.
  const marker = join(repo, "held-append-lock");
  const holder = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    fs.writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid, token: "holder" }));
    process.stdout.write("ready");
    process.stdin.resume();
    process.stdin.once("end", () => process.exit(0));
    setTimeout(() => {
      try { fs.unlinkSync(process.argv[2]); } catch {}
      process.exit(1);
    }, 10000).unref();
  `, marker, join(repo, ".tickmarkr", "runs", runId, "journal.jsonl.append.lock")], { stdio: ["pipe", "pipe", "inherit"] });
  const childExit = once(holder, "exit");
  let liveAfterWake = false;
  let armedAtAbort: boolean | undefined;
  try {
    await once(holder.stdout, "data");
    await expect(atDaemonRow(repo, fake, clock, (journal) => {
      clock.advance(60_000);
      const lockPath = `${pathFor(journal)}.append.lock`;
      renameSync(marker, lockPath);
      try {
        clock.advance(60_000);
        liveAfterWake = existsSync(lockPath);
        expect(clock.armed).toBe(true);
        expect(beats(journal)).toHaveLength(0);
      } finally { rmSync(lockPath, { force: true }); }
      stopDaemon(prior);
    }, {
      approvalWindowMs: 1000,
      exit: onExit,
      narrate(row) { if (row.event === "exit-cause") armedAtAbort = clock.armed; },
    })).rejects.toThrow("terminated by SIGTERM");
    expect(await exited).toBe(143);
    expect(liveAfterWake).toBe(true);
    expect(armedAtAbort).toBe(false);
    expect(clock.armed).toBe(false);
    clock.advance(120_000);
    expect(beats(Journal.open(repo, runId))).toHaveLength(0);
  } finally {
    holder.stdin.end();
    await childExit;
  }
});

test("a fatal daemon cleanup cancels the quiet timer before recording its terminal row", async () => {
  const { repo, fake } = parkedRepo();
  const clock = new ManualClock();
  const fault = new Error("final approval lock failed");
  vi.spyOn(locks, "acquireApprovalSerialization").mockRejectedValue(fault);
  let armedAtEnd: boolean | undefined;
  await expect(atDaemonRow(repo, fake, clock, (journal) => {
    clock.advance(120_000);
    expect(beats(journal)).toHaveLength(1);
    expect(clock.armed).toBe(true);
  }, { narrate: (row) => { if (row.event === "run-end" && row.data.fatal) armedAtEnd = clock.armed; } })).rejects.toBe(fault);
  expect(armedAtEnd).toBe(false);
  expect(clock.armed).toBe(false);
  clock.advance(120_000);
  expect(beats(Journal.open(repo, runId))).toHaveLength(1);
});
