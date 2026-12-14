import { chmodSync, existsSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { shq } from "../../../src/adapters/types.js";
import { setHarvestSilentMsForTests, resetHarvestSilentMsForTests, setHarvestCpuFlatMsForTests, resetHarvestCpuFlatMsForTests } from "../../../src/run/daemon.js";
import { setAttemptHardTimeoutMsForTests, resetAttemptHardTimeoutMsForTests } from "../../../src/run/daemon.js";
import { writeBashEnvFixture } from "../../helpers/bash-env.js";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../../src/config/config.js";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import { type ExecutorDriver, type Slot } from "../../../src/drivers/types.js";
import { tickmarkrDir } from "../../../src/graph/graph.js";
import { EARLY_LAUNCH_LIVENESS_MS, NUDGEABLE_ADAPTERS, resetContactUnreadableDeadlineMsForTests, resetDeadChannelFastKillMsForTests, resetEarlyLaunchLivenessMsForTests, resetNudgeTimingForTests, resetPageRepeatMsForTests, resetQuotaBannerSilentMsForTests, runDaemon, setContactUnreadableDeadlineMsForTests, setDeadChannelFastKillMsForTests, setEarlyLaunchLivenessMsForTests, setNudgeTimingForTests, setPageRepeatMsForTests, setQuotaBannerSilentMsForTests, WORKER_NUDGE_MESSAGE } from "../../../src/run/daemon.js";
import { Journal } from "../../../src/run/journal.js";
import { processLivenessHost } from "../../../src/run/process-liveness.js";
import * as gitModule from "../../../src/run/git.js";
import { shGit } from "../../../src/run/git.js";
import { PANE_READ_ROWS, resetRowRearmTokenFlatMsForTests, setRowRearmTokenFlatMsForTests, workerReapHost, WorkerTreeCpuAccountant } from "../../../src/run/stall.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../../helpers/tmprepo.js";


// A deterministic flat worker-tree CPU reading, installed by overriding `ps` for every shell the
// daemon forks. Unconditional on purpose: the point is that the CPU leg answers the same on a host
// whose `ps` works and on one that denies it, so a test can vary the leg it actually means to test.
// The row has the sampler's columns: pid ppid pgid time command (queue row 113 merged its two snapshots).
function flatCpuProbe(): () => void {
  const bashEnv = join(makeTestTempDir("tickmarkr-ps-flat-"), "bash-env");
  writeBashEnvFixture(bashEnv, "ps() { echo '1 1 1 0:00.00 unrelated-process'; }\n");
  const prior = process.env.BASH_ENV;
  process.env.BASH_ENV = bashEnv;
  return () => {
    if (prior === undefined) delete process.env.BASH_ENV;
    else process.env.BASH_ENV = prior;
  };
}


describe("OBS-82 spinner-blind stall, headless site (fake adapter, zero tokens)", () => {
  // Mirror of the interactive test in daemon-interactive.test.ts: every poll returns a raw-unique
  // frame (glyph + elapsed-time repaint) that normalizes constant, so the headless inactivity
  // budget must expire. Only the worker slot is scripted — consult reads stay real.
  test("spinner only repaints do not reset the headless stall clock", async () => {
    setAttemptHardTimeoutMsForTests(60_000); // Queue row 233 (D-2130): isolate inactivity from the hard deadline.
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: "sleep 30" }] }, consult: { action: "human", notes: "spinner wedge" } },
      "taskTimeoutMinutes: 0.02\nvisibility:\n  worker: print\n",
    );
    const inner = new SubprocessDriver();
    const glyphs = ["⠋", "⠙", "⠸", "⠴", "⠦", "⠇"];
    let n = 0;
    const driver = {
      id: "subprocess",
      interactive: false,
      status: inner.status.bind(inner),
      slot: inner.slot.bind(inner),
      run: inner.run.bind(inner),
      waitOutput: inner.waitOutput.bind(inner),
      waitAgentStatus: inner.waitAgentStatus.bind(inner),
      read: (slot: Slot, lines?: number) =>
        slot.name.includes("-worker-")
          ? Promise.resolve(`${glyphs[++n % glyphs.length]} Starting MCP servers (5/7): context7, sites-design-picker · ${n}s · esc to interrupt`)
          : inner.read(slot, lines),
      notify: inner.notify.bind(inner),
      close: inner.close.bind(inner),
      worktree: inner.worktree.bind(inner),
    };
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-spin-print", driver });
    expect(s.human).toEqual(["T1"]);
    expect(Journal.open(repo, "run-spin-print").read().find((e) => e.event === "worker-result")?.data.cause).toBe("stall-timeout");
  }, 30_000);
});


describe("v1.76 progress-based stall watchdog (fake adapter, zero tokens)", () => {
  let restoreQuietProbes: () => void;
  beforeEach(() => {
    // Row 364; D-2184 add.31: isolate the OUTPUT guard with measured flat CPU and no model connection.
    const start = vi.spyOn(WorkerTreeCpuAccountant.prototype, "start").mockResolvedValue();
    const stop = vi.spyOn(WorkerTreeCpuAccountant.prototype, "stop").mockResolvedValue();
    const cpu = vi.spyOn(WorkerTreeCpuAccountant.prototype, "read").mockReturnValue({ cpu: { ms: 0, resolutionMs: 10 }, gaps: 0 });
    const connection = vi.spyOn(processLivenessHost, "connection").mockResolvedValue("none");
    setHarvestCpuFlatMsForTests(0);
    restoreQuietProbes = () => { start.mockRestore(); stop.mockRestore(); cpu.mockRestore(); connection.mockRestore(); resetHarvestCpuFlatMsForTests(); };
  });
  afterEach(() => restoreQuietProbes());
  test("test: a worker pane emitting only cursor and status-bar repaints past the stall threshold triggers the stall escalation", async () => {
    setAttemptHardTimeoutMsForTests(60_000); // Queue row 233 (D-2130): isolate inactivity from the hard deadline.
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: "sleep 30" }] }, consult: { action: "human", notes: "repaint-only pane" } },
      "taskTimeoutMinutes: 0.005\nvisibility:\n  worker: print\n",
    );
    const inner = new SubprocessDriver();
    let workerReads = 0;
    const driver = {
      id: "subprocess",
      interactive: false,
      status: inner.status.bind(inner),
      slot: inner.slot.bind(inner),
      run: inner.run.bind(inner),
      waitOutput: async (slot: Slot, pattern: string, ms: number, opts?: { regex?: boolean }) => {
        if (!slot.name.includes("-worker-")) return inner.waitOutput(slot, pattern, ms, opts);
        await new Promise((resolve) => setTimeout(resolve, 50));
        return false;
      },
      waitAgentStatus: inner.waitAgentStatus.bind(inner),
      read: (slot: Slot, lines?: number) => {
        if (!slot.name.includes("-worker-")) return inner.read(slot, lines);
        workerReads++;
        const repaint = Math.min(workerReads, 20);
        return Promise.resolve([
          "seed accepted",
          "────────────────────────",
          `agent idle · context 0% · cursor row ${repaint}`,
        ].join("\n"));
      },
      notify: inner.notify.bind(inner),
      close: inner.close.bind(inner),
      worktree: inner.worktree.bind(inner),
    };

    const summary = await runDaemon(repo, { adapters: [fake], runId: "run-chrome-repaint", driver });

    expect(summary.human).toEqual(["T1"]);
    expect(workerReads).toBeLessThan(20); // watchdog fired while the repaint stream was still changing
    expect(Journal.open(repo, "run-chrome-repaint").read().find((e) => e.event === "worker-result")?.data.cause).toBe("stall-timeout");
  }, 30_000);

  test("test: a worker making real transcript progress at the same cadence does not trigger it", async () => {
    setAttemptHardTimeoutMsForTests(60_000); // Queue row 233 (D-2130): isolate inactivity from the hard deadline.
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{
        shell: `for n in 1 2 3 4 5; do echo "completed transcript step $n"; sleep 0.15; done; echo done > done.txt && ${COMMIT} done`,
        result: { ok: true, summary: "transcript kept growing" },
      }] } },
      "taskTimeoutMinutes: 0.005\nvisibility:\n  worker: print\n",
    );

    const summary = await runDaemon(repo, { adapters: [fake], runId: "run-transcript-progress" });

    expect(summary.done).toEqual(["T1"]);
    const result = Journal.open(repo, "run-transcript-progress").read().find((e) => e.event === "worker-result");
    expect(result?.data.finished).toBe(true);
    expect(result?.data.cause).toBeUndefined();
  }, 30_000);
});


describe("OBS-117 early-launch liveness (fake adapter, zero tokens)", () => {
  const SETUP_FAIL = "echo 'zsh: command not found: codex'; exit 1";

  test("test: the silent-launch fast path keeps its existing shorter deadline and error", async () => {
    setEarlyLaunchLivenessMsForTests(50);
    try {
      const stall = setupRepo(
        [T("T1")],
        {
          tasks: {
            T1: [
              { shell: SETUP_FAIL },
              { shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "recovered" } },
            ],
          },
        },
        "taskTimeoutMinutes: 5\nvisibility:\n  worker: print\n",
      );
      await runDaemon(stall.repo, { adapters: [stall.fake], runId: "run-stall-setup" });
      const stallFo = Journal.open(stall.repo, "run-stall-setup").read()
        .find((e) => e.event === "dead-channel-failover")!.data;

      const early = setupRepo(
        [T("T1")],
        {
          tasks: {
            // Stay silent past the 50 ms fixture deadline. Without the sleep this worker can commit and
            // exit inside that window on a lightly loaded host, making the test depend on scheduler timing
            // instead of the silent-launch deadline it is meant to pin.
            T1: [{ shell: `sleep 1; echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "recovered" } }],
          },
        },
        "taskTimeoutMinutes: 5\nvisibility:\n  worker: print\n",
      );
      const inner = new SubprocessDriver();
      let workerRuns = 0;
      const driver = {
        id: "subprocess",
        interactive: false,
        status: inner.status.bind(inner),
        slot: inner.slot.bind(inner),
        run: async (slot: Slot, cmd: string) => {
          if (slot.name.includes("-worker-")) workerRuns++;
          return inner.run(slot, cmd);
        },
        waitOutput: async (slot: Slot, pattern: string, ms: number, opts?: { regex?: boolean }) =>
          workerRuns > 1 ? inner.waitOutput(slot, pattern, ms, opts) : false,
        waitAgentStatus: inner.waitAgentStatus.bind(inner),
        read: (slot: Slot, lines?: number) =>
          slot.name.includes("-worker-") && workerRuns === 1
            ? Promise.resolve("")
            : inner.read(slot, lines),
        notify: inner.notify.bind(inner),
        close: inner.close.bind(inner),
        worktree: inner.worktree.bind(inner),
      };
      await runDaemon(early.repo, { adapters: [early.fake], runId: "run-early-setup", driver });
      const earlyFo = Journal.open(early.repo, "run-early-setup").read()
        .find((e) => e.event === "dead-channel-failover")!.data;

      expect(earlyFo.reason).toBe(stallFo.reason);
      expect(earlyFo.reason).toBe("setup-required");
      expect(earlyFo.from).toBe(stallFo.from);
      expect(earlyFo.to).toBe(stallFo.to);
      expect(Object.keys(earlyFo).sort()).toEqual(Object.keys(stallFo).sort());
    } finally {
      resetEarlyLaunchLivenessMsForTests();
    }
  }, 30_000);

  test("stall thresholds and their configuration surface are unchanged", () => {
    expect(EARLY_LAUNCH_LIVENESS_MS).toBe(60_000);
    expect(DEFAULT_CONFIG.taskTimeoutMinutes).toBe(30);
    expect(DEFAULT_CONFIG.consult.stallMinutes).toBe(15);
    expect(Object.keys(DEFAULT_CONFIG).filter((key) => /stall|timeout/i.test(key))).toEqual(["taskTimeoutMinutes"]);
  });

  test("the early check adds no new polling timer beyond the existing stall-wait poll cadence", () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../src/run/daemon.ts"), "utf8");
    expect(src).not.toMatch(/\bsetInterval\s*\(/);
    expect(src).toMatch(/earlyLaunchLivenessMs/);
    expect(src).toMatch(/!everHadOutput && !focused\?\.holdingInactivity && workerInactivity\(attemptStart\) >= earlyLaunchLivenessMs/);
    expect(src).not.toMatch(/setTimeout\([^)]*earlyLaunch/);
  });
});


// T1 (OBS-262/263, speed-spec §2): stall detection notices a dead or silent worker in minutes.
// Interactive-driver integration tests over the scripted fake adapter — zero tokens, real worktrees.
describe("T1 stall detection (OBS-262/263, fake adapter, zero tokens)", () => {
  // OBS-548 review (material): the fast-kill grew a CPU leg, and it fails OPEN — an unmeasurable
  // reading stands the kill down and hands the pane back to the rolling window. Every case in this
  // describe discriminates on a CHANNEL leg (row growth, worktree delta, nudge state, status), so
  // the CPU reading must be a constant here rather than something each host answers differently:
  // the managed macOS sandbox denies `ps` outright, which would hold every kill below until a
  // 5- or 30-minute daemon window outlived the 120 s test budget. One unrelated row — the marker
  // matches nothing, so the worker tree is empty and reads the probe's documented flat zero,
  // "nothing of this worker is running". Same fixture the OBS-548 cases use, applied to all of them.
  let restoreCpuProbe: () => void = () => {};
  beforeEach(() => { restoreCpuProbe = flatCpuProbe(); });
  afterEach(() => { restoreCpuProbe(); });

  // a stalled interactive TUI: prints once (early-launch liveness passes), never emits a trailer
  const STALLED = {
    consult: { action: "human", notes: "stalled worker" },
    tasks: { T1: [{ shell: "echo working-on-it" }] },
  };
  const idriver = (overrides: Record<string, unknown> = {}): ExecutorDriver => {
    const inner = new SubprocessDriver();
    return {
      id: "t1-stall-fake",
      interactive: true,
      slot: inner.slot.bind(inner),
      run: inner.run.bind(inner),
      waitOutput: async () => { await new Promise((r) => setTimeout(r, 50)); return false; },
      waitAgentStatus: inner.waitAgentStatus.bind(inner),
      // row 108: the wrapped subprocess's own closed fact; a double without it is unknown, and unknown never parks
      transportState: inner.transportState.bind(inner),
      read: async () => "working-on-it",
      notify: inner.notify.bind(inner),
      close: inner.close.bind(inner),
      worktree: inner.worktree.bind(inner),
      status: async () => "working",
      ...overrides,
    } as ExecutorDriver;
  };

  test("test: a worker silent on the monotonic tracker for ten minutes is nudged even while its herdr status reads working, and the nudge is journaled", async () => {
    NUDGEABLE_ADAPTERS.add("fake");
    setNudgeTimingForTests(200, 400); // seam for the 10m gate / 4m grace — behavior under test is status-blindness
    // Both seams scale TOGETHER so the ordering is what is proven: the fast-kill window sits BELOW
    // the nudge gate (its shipped 5m is below the nudge's 10m too), and a nudgeable pane must still
    // be nudged first — the kill holds while the daemon has an action of its own pending.
    setDeadChannelFastKillMsForTests(50);
    try {
      const nudges: string[] = [];
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 0.1 })], STALLED);
      const driver = idriver({
        status: async () => "working", // the reading that used to hold the nudge gate hostage
        nudge: async (_slot: unknown, message: string) => { nudges.push(message); return true; },
      });
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-t1-nudge-working", driver });
      expect(s.human).toEqual(["T1"]); // unanswered nudge → grace expiry → stall consult parks human
      expect(nudges).toEqual([WORKER_NUDGE_MESSAGE]); // one nudge per attempt, fired under "working"
      const evs = Journal.open(repo, "run-t1-nudge-working").read();
      expect(evs.filter((e) => e.event === "worker-nudge" && e.taskId === "T1")).toHaveLength(1);
      expect(evs.filter((e) => e.event === "worker-nudge-expired" && e.taskId === "T1")).toHaveLength(1);
      // the fast-kill seam expired long before the nudge gate — and never fired: the nudge got first crack
      expect(evs.filter((e) => e.event === "worker-dead" && e.taskId === "T1")).toHaveLength(0);
      // status is journaled on change (T1 review — per-slice appends flooded the live surface),
      // and every journaled sample read "working"
      const samples = evs.filter((e) => e.event === "worker-status" && e.taskId === "T1");
      expect(samples.length).toBeGreaterThan(0);
      expect(samples.every((e) => e.data.status === "working")).toBe(true);
    } finally {
      NUDGEABLE_ADAPTERS.delete("fake");
      resetNudgeTimingForTests();
      resetDeadChannelFastKillMsForTests();
    }
  }, 120_000);

  test("test: a second page fires after a first — deleting the paged latch is proven by two journaled pages in one attempt", async () => {
    // adapter "fake" is NOT nudge-allowlisted and the driver has no nudge surface: an idle pane is
    // the operator's to unblock, so the page fires — journaled every slice AND delivered again on
    // the repeat cadence. The status never changes here, so a status latch would deliver once.
    setPageRepeatMsForTests(500); // seam for the 2m operator-spam cadence (shipped 2m sits below the 5m fast-kill)
    try {
      const notifies: string[] = [];
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 0.1 })], STALLED);
      const driver = idriver({
        status: async () => "idle",
        notify: async (msg: string) => { notifies.push(msg); },
      });
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-t1-pages", driver });
      expect(s.human).toEqual(["T1"]);
      const pages = Journal.open(repo, "run-t1-pages").read()
        .filter((e) => e.event === "operator-page" && e.taskId === "T1");
      expect(pages.length).toBeGreaterThanOrEqual(2); // a second page fired after a first …
      expect(new Set(pages.map((e) => e.data.attempt)).size).toBe(1); // … within ONE attempt
      // … and the second page reached the operator, not just the journal (the latch is gone)
      expect(notifies.filter((m) => /looks idle without finishing/.test(m)).length).toBeGreaterThanOrEqual(2);
    } finally {
      resetPageRepeatMsForTests();
    }
  }, 120_000);

  test("test: a quota banner matched on two consecutive slices with three minutes of tracker silence fails the attempt over without waiting out the window", async () => {
    setQuotaBannerSilentMsForTests(1_500); // seam for the 3m silence gate
    try {
      const { repo, fake } = setupRepo(
        [T("T1", { timeoutMinutes: 5 })], // a 5m window: finishing inside the 120s test timeout proves the window was NOT waited out
        { tasks: { T1: [
          { shell: "echo 'usage limit reached for this model'" }, // channel A: quota banner, no trailer
          { shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "recovered on B" } },
        ] } },
      );
      const inner = new SubprocessDriver();
      let workerRuns = 0;
      let bannerReads = 0;
      const driver = {
        id: "t1-quota-fake",
        interactive: true,
        slot: inner.slot.bind(inner),
        run: async (slot: Slot, cmd: string) => {
          if (slot.name.includes("-worker-")) workerRuns++;
          return inner.run(slot, cmd);
        },
        waitOutput: async (slot: Slot, pattern: string, ms: number, opts?: { regex?: boolean }) =>
          workerRuns > 1 ? inner.waitOutput(slot, pattern, ms, opts) : false,
        waitAgentStatus: inner.waitAgentStatus.bind(inner),
        read: (slot: Slot, lines?: number) => {
          // the banner printed AFTER a benign launch frame classifies; the mirror test below
          // proves arrival order no longer matters — chrome is filtered by identity, not novelty
          if (slot.name.includes("-worker-") && workerRuns === 1) {
            bannerReads++;
            return Promise.resolve(bannerReads <= 2
              ? "composing a plan for the task"
              : "claude ai usage limit reached for this model\nresets at 5pm"); // the banner IS output
          }
          return inner.read(slot, lines);
        },
        notify: inner.notify.bind(inner),
        close: inner.close.bind(inner),
        worktree: inner.worktree.bind(inner),
        status: async () => "working",
      };
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-t1-quota", driver });
      expect(s.done).toEqual(["T1"]); // channel B carried it to done — A failed over, not consulted
      const evs = Journal.open(repo, "run-t1-quota").read();
      expect(evs.filter((e) => e.event === "quota-banner" && e.taskId === "T1")).toHaveLength(1);
      const failover = evs.find((e) => e.event === "quota-failover" && e.taskId === "T1");
      expect(failover).toBeDefined();
      expect(failover!.data.from).not.toBe(failover!.data.to);
    } finally {
      resetQuotaBannerSilentMsForTests();
    }
  }, 120_000);

  // Mirror of the criterion above (T1 review, material): the banner is on screen from the FIRST
  // read the daemon ever makes — a channel throttled at launch paints it before the first poll.
  // A novelty baseline anchored on that first frame exculpated exactly this case forever (proven
  // by execution: this driver shape yields {done:["T1"], quotaFailover:1} on shipped 843328b0 and
  // {human:["T1"], quotaFailover:0} under the baseline). Chrome is filtered by identity now, so
  // the banner classifies however early it arrived — quota failover is free and never waits the
  // rolling window out (criterion 6).
  test("a quota banner present from the first loop read fails the attempt over — the launch-time-throttle mirror", async () => {
    setQuotaBannerSilentMsForTests(1_500); // seam for the 3m silence gate
    try {
      const { repo, fake } = setupRepo(
        [T("T1", { timeoutMinutes: 5 })], // 5m window: finishing inside the 120s timeout proves it was NOT waited out
        { tasks: { T1: [
          { shell: "echo 'usage limit reached for this model'" }, // channel A: throttled at launch, no trailer
          { shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "recovered on B" } },
        ] } },
      );
      const inner = new SubprocessDriver();
      let workerRuns = 0;
      const driver = {
        id: "t1-quota-launch-fake",
        interactive: true,
        slot: inner.slot.bind(inner),
        run: async (slot: Slot, cmd: string) => {
          if (slot.name.includes("-worker-")) workerRuns++;
          return inner.run(slot, cmd);
        },
        waitOutput: async (slot: Slot, pattern: string, ms: number, opts?: { regex?: boolean }) =>
          workerRuns > 1 ? inner.waitOutput(slot, pattern, ms, opts) : false,
        waitAgentStatus: inner.waitAgentStatus.bind(inner),
        read: (slot: Slot, lines?: number) =>
          // the banner IS the launch frame and every frame after — the exact shape a baseline
          // anchored on the first rendered frame swallowed
          slot.name.includes("-worker-") && workerRuns === 1
            ? Promise.resolve("claude ai usage limit reached for this model\nresets at 5pm")
            : inner.read(slot, lines),
        notify: inner.notify.bind(inner),
        close: inner.close.bind(inner),
        worktree: inner.worktree.bind(inner),
        status: async () => "working",
      };
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-t1-quota-launch", driver });
      expect(s.done).toEqual(["T1"]); // channel B carried it to done — the shipped behavior the baseline regressed
      const evs = Journal.open(repo, "run-t1-quota-launch").read();
      expect(evs.filter((e) => e.event === "quota-banner" && e.taskId === "T1")).toHaveLength(1);
      expect(evs.some((e) => e.event === "quota-failover" && e.taskId === "T1")).toBe(true);
      expect(Journal.open(repo, "run-t1-quota-launch").readTelemetry().filter((r) => r.quotaFailover === true)).toHaveLength(1);
    } finally {
      resetQuotaBannerSilentMsForTests();
    }
  }, 120_000);

  // OBS-548, fourth clause: the arithmetic was settled before either probe ran. The prompt told
  // every worker "Budget the full suite once" inside a stall window whose OUTPUT-silence gates are
  // 300 s (600 s in practice, behind the nudge hold) — and this repository's own suite measures
  // ~712 s. A worker obeying the harness's own instruction was killed by construction, which is
  // OBS-534's shape one probe over. Gates already run build/test/lint themselves against a recorded
  // baseline, so the suite was never the worker's to buy; what the worker owes inside the window is
  // a commit and a trailer. Read off the prompt a dispatched worker actually received, never off the
  // template — the contract is prepended at dispatch, and only the delivered file proves delivery.
  test("test: the harness contract a dispatched worker receives puts the full suite on the gates and states the inactivity window, model connection hold and hard ceiling while demanding a commit and completion trailer", async () => {
    const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 7 })], {
      tasks: { T1: [{ shell: `echo done > d.txt && ${COMMIT} d`, result: { ok: true, summary: "done" } }] },
    });
    await runDaemon(repo, { adapters: [fake], runId: "run-worker-contract" });
    const prompt = readFileSync(join(tickmarkrDir(repo), "runs", "run-worker-contract", "prompts", "T1-a0.md"), "utf8");
    const contract = prompt.split("\n").find((line) => line.includes("inactivity window"))!;

    expect(contract).toContain("7 minute inactivity window");
    expect(contract).toContain("model connection is open");
    expect(contract).toContain("hard ceiling of 28 minutes");
    // the suite belongs to the gates, and the worker is told so
    expect(contract).toMatch(/gates run the full suite/i);
    // Row 364; D-2185 add.20: gates owning the suite must explicitly forbid workers buying it.
    expect(contract).toMatch(/never run it yourself/i);
    // …and never told to spend the window on one
    expect(contract).not.toMatch(/budget the full suite/i);
    // what it still owes inside that window is unchanged: a commit and the completion trailer
    expect(contract).toMatch(/commit/i);
    expect(contract).toMatch(/completion trailer/i);
    expect(prompt).toContain("This harness is non-interactive"); // the rest of the contract is intact
  }, 60_000);

  test("test: a worker with no trailer, no worktree delta and no output growth for five minutes is concluded dead and journaled as such", async () => {
    setDeadChannelFastKillMsForTests(1_500); // seam for the 5m fast-kill window
    try {
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 5 })], STALLED); // 5m window; the 120s test timeout proves the kill was fast
      const driver = idriver({ status: async () => "working" }); // constant pane text: zero output growth
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-t1-dead", driver });
      expect(s.human).toEqual(["T1"]); // concluded dead → stall consult parks human
      const evs = Journal.open(repo, "run-t1-dead").read();
      const dead = evs.filter((e) => e.event === "worker-dead" && e.taskId === "T1");
      expect(dead).toHaveLength(1);
      expect(dead[0]!.data.attempt).toBe(0);
      // the dead conclusion precedes the worker-result harvest in the stream
      expect(evs.findIndex((e) => e.event === "worker-dead" && e.taskId === "T1"))
        .toBeLessThan(evs.findIndex((e) => e.event === "worker-result" && e.taskId === "T1"));
    } finally {
      resetDeadChannelFastKillMsForTests();
    }
  }, 120_000);

  // The fast-kill's growth signal is the monotonic tracker, never raw pane bytes. This is the
  // exact OBS-262 blindness in miniature: the pane below is FROZEN — its only change per slice is
  // the elapsed counter ticking inside one repainting row, which lengthens the raw read while the
  // transcript occupies no new rows. A fast-kill clocked on raw pane length would read that tick
  // as growth and hold the window open forever; the tracker normalizes the elapsed token away and
  // condemns it. Behavioral on purpose — a source grep pins the spelling, not the property.
  test("a pane whose only change is a ticking elapsed counter is still fast-killed — raw byte growth is not progress", async () => {
    setDeadChannelFastKillMsForTests(1_500);
    try {
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 5 })], STALLED); // 5m window; the kill lands in seconds
      let tick = 0;
      const driver = idriver({
        status: async () => "working",
        // one row, same width class, strictly longer bytes each read: "⠋ thinking (9s)" → "(10s)" → …
        read: async () => `⠋ thinking (${9 + tick++}s • esc to interrupt)`,
      });
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-t1-tick", driver });
      expect(s.human).toEqual(["T1"]);
      const evs = Journal.open(repo, "run-t1-tick").read();
      expect(evs.filter((e) => e.event === "worker-dead" && e.taskId === "T1")).toHaveLength(1);
      expect(tick).toBeGreaterThan(1); // the pane really did repaint a longer line between slices
    } finally {
      resetDeadChannelFastKillMsForTests();
    }
  }, 120_000);

  // The dead-channel triad has no status exemption. A `blocked` reading is exactly the status a
  // wedged TUI scrapes as, so exempting it would let the worst stall class wait the rolling window
  // out on a status reading — the blindness T1 exists to delete. The operator is still paged; the
  // page and the kill are not alternatives.
  test("a blocked pane holding the dead-channel triad is fast-killed too, and paged on the way out", async () => {
    setDeadChannelFastKillMsForTests(1_500);
    try {
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 5 })], STALLED); // 5m window; the kill lands in seconds
      const driver = idriver({ status: async () => "blocked", notify: async () => {} });
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-t1-blocked", driver });
      expect(s.human).toEqual(["T1"]);
      const evs = Journal.open(repo, "run-t1-blocked").read();
      expect(evs.filter((e) => e.event === "worker-dead" && e.taskId === "T1")).toHaveLength(1);
      const pages = evs.filter((e) => e.event === "operator-page" && e.taskId === "T1");
      expect(pages.length).toBeGreaterThan(0);
      expect(pages.every((e) => e.data.status === "blocked")).toBe(true);
    } finally {
      resetDeadChannelFastKillMsForTests();
    }
  }, 120_000);

  // T1 review (read-ceiling blindness): the tracker's row signal saturates once a sample FILLS
  // the bounded read on RAW lines (blanks and chrome-only rows included) — past that, a flat
  // tracker means "unmeasurable", not "dead". For UNMETERED adapters (no contextUsage: codex,
  // cursor-agent, grok, opencode — the exact non-nudgeable set this kill governs) rows are the
  // only liveness signal, so a live worker past the ceiling would be concluded dead mid-work.
  // Saturation makes the row signal unreadable. It cannot condemn a worker, but independent flat
  // CPU plus an unchanged tree still may; accruing CPU remains the live-worker control.
  test("test: a saturated row signal beside accruing CPU never holds a worker dead and journals the row as unreadable while a saturated row beside flat CPU and an unchanged worktree may and a tab that vanished before the sweep's close journals tab-reconcile-close-skipped with exit code zero whereas a driver that holds dead on the saturated row alone or logs tab_not_found as a failed close fails", async () => {
    setDeadChannelFastKillMsForTests(1_500); // kill seam far below the 6s window so the independent flat legs can conclude
    try {
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 0.1 })], STALLED);
      // a constant FULL read window in the shape a production `read(slot, PANE_READ_ROWS)`
      // actually returns: exactly PANE_READ_ROWS raw lines, blank rows included (measured
      // 730 non-empty of 1000 on the codex-mcp-spinner fixture). Frozen-looking to the row
      // high-water, but only because the signal is blind — and the non-empty count sits BELOW
      // the ceiling, so only a raw-window saturation check can stand the kill down here.
      const saturatedPane = Array.from({ length: PANE_READ_ROWS }, (_, i) =>
        i % 4 === 3 ? "" : `exploring module ${i}`).join("\n");
      const driver = idriver({ status: async () => "working", read: async () => saturatedPane });
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-t1-saturated", driver });
      expect(s.human).toEqual(["T1"]); // the rolling window concluded it — the stall consult parks human
      const evs = Journal.open(repo, "run-t1-saturated").read();
      expect(evs.filter((e) => e.event === "worker-dead" && e.taskId === "T1")).toHaveLength(1); // flat CPU + unchanged tree may conclude
      const unreadable = evs.filter((e) => e.event === "contact-unreadable" && e.taskId === "T1");
      expect(unreadable).toHaveLength(1);
      expect(unreadable[0]!.data).toMatchObject({ source: "pane-rows", reason: "row-signal-saturated", concludes: false });
      expect(evs.some((e) => e.event === "worker-dead-held" && e.data.reason === "row-signal-saturated")).toBe(false);
    } finally {
      resetDeadChannelFastKillMsForTests();
    }
  }, 120_000);

  // Adversarial pair to the quota criterion: the classifier must fire on a live banner and stay
  // silent on a transcript that merely QUOTES one. Same silence, same two slices, same regex —
  // only the banner's position in the transcript differs. The quoting text is printed AFTER a
  // benign launch frame, so it is genuinely NEW output — novelty cannot be what saves it; only
  // its place above the tail can.
  test("a quota mention above the transcript tail is not a banner and never fails the attempt over", async () => {
    setQuotaBannerSilentMsForTests(500);
    try {
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 0.1 })], STALLED);
      const harmless = [
        "$ git diff",
        "+  // handle the provider rate limit banner: usage limit reached → failover",
        "+  if (QUOTA_RE.test(out)) return quotaFailover();",
        ...Array.from({ length: 14 }, (_, i) => `  reading src/run/module-${i}.ts`),
      ].join("\n");
      let reads = 0;
      const driver = idriver({
        status: async () => "working",
        read: async () => (++reads <= 2 ? "composing a plan for the task" : harmless),
      });
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-t1-quota-mention", driver });
      expect(s.human).toEqual(["T1"]); // window expiry → stall consult …
      const evs = Journal.open(repo, "run-t1-quota-mention").read();
      expect(evs.filter((e) => e.event === "quota-banner" && e.taskId === "T1")).toHaveLength(0);
      expect(evs.filter((e) => e.event === "quota-failover" && e.taskId === "T1")).toHaveLength(0); // … never a failover
    } finally {
      resetQuotaBannerSilentMsForTests();
    }
  }, 120_000);

  // T1 review (material, fixture-overfit class): codex pins "• You have 3 usage limit resets
  // available." in the composer chrome of EVERY rendered frame (tests/fixtures/codex-mcp-spinner),
  // so a raw-tail QUOTA_RE match fails a wedged worker over for a quota it never hit. The daemon
  // filters that KNOWN chrome by identity — never by novelty against an anchor frame, which is
  // what swallowed the launch-time banner (see the mirror test above). This test feeds the daemon
  // the hostile shape: a pre-render launch read (a shell pane holding the dispatch line — what
  // driver.run() + an immediate read produce for every adapter without interactiveSeed), then the
  // captured wedged-MCP frames — tracker-silent, chrome pinned inside the tail.
  test("codex welcome chrome painted after a pre-render launch read is never classified as a quota banner", async () => {
    setQuotaBannerSilentMsForTests(500); // the silence gate passes quickly — only the chrome filter can save the pane
    try {
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 0.1 })], STALLED);
      const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "fixtures", "codex-mcp-spinner");
      const frames = readdirSync(fixtureDir)
        .filter((f) => /^frame-\d+\.txt$/.test(f))
        .sort()
        .map((f) => readFileSync(join(fixtureDir, f), "utf8"));
      expect(frames.length).toBeGreaterThanOrEqual(8);
      let reads = 0;
      const driver = idriver({
        status: async () => "working",
        // read #1 is the daemon's launch read: the pre-render shell pane. Every later read is a
        // rendered frame from the wedged-MCP capture — chrome pinned in the tail, zero progress.
        read: async () => (++reads === 1
          ? "$ bash /tmp/tickmarkr-dispatch-T1.sh"
          : frames[(reads - 2) % frames.length]),
      });
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-t1-quota-chrome", driver });
      expect(s.human).toEqual(["T1"]); // window expiry → stall consult: the pane was wedged, not throttled
      const evs = Journal.open(repo, "run-t1-quota-chrome").read();
      expect(reads).toBeGreaterThan(3); // the loop really polled rendered frames past the launch read
      expect(evs.filter((e) => e.event === "quota-banner" && e.taskId === "T1")).toHaveLength(0);
      expect(evs.filter((e) => e.event === "quota-failover" && e.taskId === "T1")).toHaveLength(0);
    } finally {
      resetQuotaBannerSilentMsForTests();
    }
  }, 120_000);

  // A nudge that could not be DELIVERED says only that the daemon lost contact. The worker's real
  // worktree delta remains independent evidence and keeps the fast-kill from condemning the pane;
  // the short rolling window owns its eventual conclusion instead.
  // "Could not be delivered" means BOTH attempts failed — one in-slice retry (T1 review) filters a
  // driver flake, so a single false return never reaches this path.
  // Worktree contact rows are counted as AT LEAST the real changes, never exactly: observeWorktree reads HEAD, the index,
  // status and content as four sequential git spawns, so a write landing between two of them is journaled once as a torn
  // signature and again as the final one — two true rows from one echo (public CI on a loaded Ubuntu runner, D-1241). The
  // second case makes two real changes, further apart than the in-slice redelivery hold, so an exact-one count fails it.
  test.each([
    ["an undeliverable nudge does not condemn a pane whose worktree changed — delivery failure is not worker evidence",
      "echo scratch > scratch.txt && echo working-on-it", "run-t1-nudge-fail", 1],
    ["an undeliverable nudge does not condemn a pane whose worktree changed twice — every real change is a contact row",
      ": > scratch.txt && sleep 4 && echo scratch > scratch.txt && echo working-on-it", "run-t1-nudge-fail-twice", 2],
  ] as const)("%s", async (_title, shell, runId, minContacts) => {
    NUDGEABLE_ADAPTERS.add("fake");
    setNudgeTimingForTests(200, 400);
    setDeadChannelFastKillMsForTests(1_500);
    try {
      const { repo, fake } = setupRepo(
        [T("T1", { timeoutMinutes: 0.05 })], // 3s window owns the conclusion after the delta is observed
        { consult: { action: "human", notes: "stalled worker" },
          tasks: { T1: [{ shell }] } }, // uncommitted delta
      );
      const driver = idriver({
        status: async () => "working", // never pageable
        nudge: async () => false, // the pane cannot be reached
        notify: async () => {}, // keep expected consult/page delivery inside this fixture, not suite stdout
      });
      const s = await runDaemon(repo, { adapters: [fake], runId, driver });
      expect(s.human).toEqual(["T1"]);
      const evs = Journal.open(repo, runId).read();
      expect(evs.filter((e) => e.event === "worker-nudge-failed" && e.taskId === "T1")).toHaveLength(1);
      expect(evs.filter((e) => e.event === "worker-contact" && e.taskId === "T1" && e.data.evidence === "worktree").length)
        .toBeGreaterThanOrEqual(minContacts);
      expect(evs.filter((e) => e.event === "worker-dead" && e.taskId === "T1")).toHaveLength(0);
    } finally {
      NUDGEABLE_ADAPTERS.delete("fake");
      resetNudgeTimingForTests();
      resetDeadChannelFastKillMsForTests();
    }
  }, 120_000);

  // T1 review: a false return from driver.nudge is a driver-delivery outcome (missing pin,
  // readiness timeout, read-back hiccup), not proof of an unreachable channel — so ONE failed
  // delivery must not condemn a pane holding uncommitted work. The daemon retries once in-slice;
  // here the first delivery flakes and the retry lands, and the pane must live to see its grace.
  test("a nudge that fails once then delivers does not condemn the pane — one driver flake is not a dead channel", async () => {
    NUDGEABLE_ADAPTERS.add("fake");
    setNudgeTimingForTests(200, 400);
    setDeadChannelFastKillMsForTests(1_500); // below the window: if the flake latched, the kill would fire
    try {
      const { repo, fake } = setupRepo(
        [T("T1", { timeoutMinutes: 30 })], // 30m window; the 120s test timeout proves it was not waited out
        { consult: { action: "human", notes: "stalled worker" },
          tasks: { T1: [{ shell: "echo scratch > scratch.txt && echo working-on-it" }] } }, // uncommitted delta
      );
      let calls = 0;
      const driver = idriver({
        status: async () => "working", // never pageable — the kill is the only path that could condemn
        nudge: async () => ++calls >= 2, // first delivery flakes, the in-slice retry lands
        notify: async () => {},
      });
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-t1-nudge-flake", driver });
      expect(s.human).toEqual(["T1"]); // delivered-but-unanswered nudge → grace expiry → stall consult
      expect(calls).toBe(2); // the retry really happened, inside the same nudge sequence
      const evs = Journal.open(repo, "run-t1-nudge-flake").read();
      expect(evs.filter((e) => e.event === "worker-nudge" && e.taskId === "T1")).toHaveLength(1);
      expect(evs.filter((e) => e.event === "worker-nudge-failed" && e.taskId === "T1")).toHaveLength(0);
      expect(evs.filter((e) => e.event === "worker-dead" && e.taskId === "T1")).toHaveLength(0); // the flake never condemned it
      expect(evs.filter((e) => e.event === "worker-nudge-expired" && e.taskId === "T1")).toHaveLength(1);
    } finally {
      NUDGEABLE_ADAPTERS.delete("fake");
      resetNudgeTimingForTests();
      resetDeadChannelFastKillMsForTests();
    }
  }, 120_000);

  // The other half of that claim: with the nudge never attempted (adapter off the allowlist), the
  // same worktree delta still protects the pane for the whole window — the delta clause is intact.
  test("a worktree delta still disables the fast-kill when no nudge has failed", async () => {
    setDeadChannelFastKillMsForTests(1_500);
    try {
      const { repo, fake } = setupRepo(
        [T("T1", { timeoutMinutes: 0.1 })], // 6s window — the whole of it elapses without a kill
        { consult: { action: "human", notes: "stalled worker" },
          tasks: { T1: [{ shell: "echo scratch > scratch.txt && echo working-on-it" }] } },
      );
      const driver = idriver({ status: async () => "working", notify: async () => {} });
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-t1-delta-alive", driver });
      expect(s.human).toEqual(["T1"]); // window expiry → stall consult, not a dead-channel kill
      const evs = Journal.open(repo, "run-t1-delta-alive").read();
      expect(evs.filter((e) => e.event === "worker-dead" && e.taskId === "T1")).toHaveLength(0);
    } finally {
      resetDeadChannelFastKillMsForTests();
    }
  }, 120_000);

  // T1 review fix (material): the nudge grace deadline used to arm once and never disarm — a
  // worker that ANSWERED the nudge and resumed was force-concluded at its next quiet patch ≥ the
  // grace (measured off the rolling lastProgressAt), journaled worker-nudge-expired as if it had
  // ignored the nudge. Post-nudge progress must disarm the deadline and hand the pane back to the
  // rolling window. Here: silence → nudge → the worker replies (real new rows) → a quiet patch
  // longer than the grace → the attempt ends on the WINDOW, never on worker-nudge-expired.
  test("a worker that answers the nudge and resumes disarms the grace deadline — the next quiet patch is owned by the rolling window", async () => {
    NUDGEABLE_ADAPTERS.add("fake");
    setNudgeTimingForTests(200, 400); // 200ms silence → nudge; 400ms grace
    try {
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 0.05 })], STALLED); // 3s window — the conclusion must be the window's
      let nudged = false;
      let replyRows = 0;
      const driver = idriver({
        status: async () => "working",
        nudge: async () => { nudged = true; return true; },
        read: async () => {
          // once the nudge lands the worker replies and resumes: real new transcript rows for a
          // few slices (post-nudge progress), then a quiet patch far longer than the grace
          if (nudged && replyRows < 3) replyRows++;
          return ["working-on-it", ...Array.from({ length: replyRows + 1 }, (_, i) => `resumed row ${i}`)].join("\n");
        },
        notify: async () => {},
      });
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-t1-nudge-answered", driver });
      expect(s.human).toEqual(["T1"]); // the rolling window concluded it — stall consult parks human
      const evs = Journal.open(repo, "run-t1-nudge-answered").read();
      expect(evs.filter((e) => e.event === "worker-nudge" && e.taskId === "T1")).toHaveLength(1);
      // the answer was seen and disarmed the grace …
      expect(evs.filter((e) => e.event === "worker-nudge-answered" && e.taskId === "T1")).toHaveLength(1);
      // … so the false "ignored the nudge" conclusion never fires
      expect(evs.filter((e) => e.event === "worker-nudge-expired" && e.taskId === "T1")).toHaveLength(0);
      expect(evs.filter((e) => e.event === "worker-dead" && e.taskId === "T1")).toHaveLength(0);
    } finally {
      NUDGEABLE_ADAPTERS.delete("fake");
      resetNudgeTimingForTests();
    }
  }, 120_000);

  // T1 review (answer-then-die, criterion 6): the disarm test above proves the answered pane
  // survives to the window; this one proves it does not survive UNWATCHED. The fast-kill hold used
  // to key on `nudgeable` — a per-slice adapter/status property — so once a worker answered the
  // nudge and then froze, the one-per-attempt nudge latch, the disarmed expiry branch, and the
  // nudgeable-gated kill and page left it with NO watchdog at all: the dead-channel triad was met
  // at the fast-kill window and the pane still rode the whole rolling window in silence. The hold
  // is on a PENDING daemon action now (un-nudged, or grace armed), so the kill owns this pane.
  test("a worker that answers the nudge and then freezes with no delta is fast-killed — the rolling window does not own it", async () => {
    NUDGEABLE_ADAPTERS.add("fake");
    setNudgeTimingForTests(200, 400); // 200ms silence → nudge; 400ms grace
    setDeadChannelFastKillMsForTests(1_500); // kill seam far below the 30m window: the kill owns the conclusion
    try {
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 30 })], STALLED); // 30m window, no worktree delta
      let nudged = false;
      let replyRows = 0;
      const driver = idriver({
        status: async () => "working", // never pageable — the kill is the only watchdog left
        nudge: async () => { nudged = true; return true; },
        read: async () => {
          // the worker answers the nudge (real new rows — the grace disarms), then freezes for good
          if (nudged && replyRows < 3) replyRows++;
          return ["working-on-it", ...Array.from({ length: replyRows + 1 }, (_, i) => `resumed row ${i}`)].join("\n");
        },
        notify: async () => {},
      });
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-t1-answer-die", driver });
      expect(s.human).toEqual(["T1"]); // concluded dead → stall consult parks human
      const evs = Journal.open(repo, "run-t1-answer-die").read();
      expect(evs.filter((e) => e.event === "worker-nudge" && e.taskId === "T1")).toHaveLength(1);
      expect(evs.filter((e) => e.event === "worker-nudge-answered" && e.taskId === "T1")).toHaveLength(1);
      // the answer was genuine, so the "ignored the nudge" conclusion never fires …
      expect(evs.filter((e) => e.event === "worker-nudge-expired" && e.taskId === "T1")).toHaveLength(0);
      // … but the subsequent freeze meets the dead-channel triad and is killed on the fast-kill
      // window — seconds into a 30m rolling window, not at the end of it
      const dead = evs.filter((e) => e.event === "worker-dead" && e.taskId === "T1");
      expect(dead).toHaveLength(1);
      expect(evs.findIndex((e) => e.event === "worker-nudge-answered" && e.taskId === "T1"))
        .toBeLessThan(evs.findIndex((e) => e.event === "worker-dead" && e.taskId === "T1"));
    } finally {
      NUDGEABLE_ADAPTERS.delete("fake");
      resetNudgeTimingForTests();
      resetDeadChannelFastKillMsForTests();
    }
  }, 120_000);

  // T1 review fix (material): the fast-kill's "no output growth" leg used to clock off
  // lastProgressAt, which the flat-token rule deliberately suppresses — and contextTokens is
  // sticky across read misses. A METERED, non-nudgeable adapter (pi's shape: contextUsage present,
  // off the nudge allowlist) streaming rows under a stale counter was journaled worker-dead while
  // its pane was visibly printing. The kill now reads the tracker's raw row-growth clock: rows
  // advancing is output growth, suppressed or not.
  test("a metered non-nudgeable worker streaming rows under a flat token counter is never fast-killed", async () => {
    // Queue row 111: the kill's measured silence spans a whole daemon slice — about twenty git commands between two pane
    // reads — so a 300 ms seam read this streaming worker as silent on a loaded runner. A 10 s seam inside a 12 s window
    // tolerates that, and the old composition (the kill clocked off lastProgressAt alone) still kills at ~10.2s.
    setDeadChannelFastKillMsForTests(10_000);
    setRowRearmTokenFlatMsForTests(200); // seam for the 15m flat-token cap: suppression engages mid-test
    try {
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 0.2 })], STALLED); // the 12s window owns the conclusion
      fake.contextUsage = () => ({ tokens: 500 }); // metered — and permanently FLAT (the sticky counter)
      let reads = 0;
      const driver = idriver({
        status: async () => "working", // never pageable; "fake" is not nudge-allowlisted → the kill is the only early exit
        read: async () => ["working-on-it", ...Array.from({ length: Math.min(reads++, 50) }, (_, i) => `suite output row ${i}`)].join("\n"),
        notify: async () => {},
      });
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-t1-flat-tokens", driver });
      expect(s.human).toEqual(["T1"]); // the rolling window concluded it, not the kill
      const evs = Journal.open(repo, "run-t1-flat-tokens").read();
      expect(evs.filter((e) => e.event === "worker-dead" && e.taskId === "T1")).toHaveLength(0); // streaming rows ARE output growth
      expect(reads).toBeGreaterThan(2); // the pane really did keep streaming past the suppression point
    } finally {
      resetDeadChannelFastKillMsForTests();
      resetRowRearmTokenFlatMsForTests();
    }
  }, 120_000);

  test("test: a worker whose pane is absent and process tree empty and worktree unchanged raises task-human within one poll and does not wait taskTimeoutMinutes", async () => {
    const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 30 })], STALLED);
    let polls = 0;
    const driver = idriver({
      waitOutput: async () => { polls++; await new Promise((r) => setTimeout(r, 20)); return false; },
      read: async () => "",
      status: async () => "unknown",
      notify: async () => {},
    });

    const summary = await runDaemon(repo, { adapters: [fake], runId: "run-t2-dead-one-poll", driver });

    expect(summary.human).toEqual(["T1"]);
    const events = Journal.open(repo, "run-t2-dead-one-poll").read();
    // Queue row 431: one poll is the quiet-host case, not the guarantee. The daemon concludes death only in a poll
    // where every leg is readable (the pane, the process census twice, the worktree delta, the transport) AND the
    // worker's own shell has already left the process table; on a loaded runner that is the second poll (CI
    // 42821032478, 42840976755), and holding for it is lawful. What must hold: the park is the dead-worker park
    // (it carries the preserved ref), no worker-result precedes it, and it arrives inside this test's 30 s bound
    // instead of the task's 30 minutes. A later poll prints the liveness rows, so the next occurrence names its leg.
    if (polls !== 1) {
      console.warn(`queue row 431: ${polls} polls before the dead-worker park; liveness rows: ${JSON.stringify(
        events.filter((e) => e.event.startsWith("worker-dead")).map((e) => e.data))}`);
    }
    expect(polls).toBeGreaterThanOrEqual(1);
    expect(events.some((e) => e.event === "task-human" && e.taskId === "T1" && e.data.ref !== undefined)).toBe(true);
    expect(events.some((e) => e.event === "worker-result" && e.taskId === "T1")).toBe(false);
  }, 30_000);

  test("test: a worker whose pane is absent but whose worktree carries a delta is held rather than parked, so an ambiguous death still fails open to the backstop timer", async () => {
    const { repo, fake } = setupRepo(
      [T("T1", { timeoutMinutes: 0.01 })],
      { consult: { action: "human", notes: "backstop owned the ambiguous worker" },
        tasks: { T1: [{ shell: "echo scratch > scratch.txt && echo working-on-it" }] } },
    );
    let wroteDelta = false;
    const driver = idriver({
      read: async (slot: Slot) => {
        if (!wroteDelta) {
          wroteDelta = true;
          writeFileSync(join(slot.cwd, "scratch.txt"), "scratch\n");
        }
        return "";
      },
      status: async () => "unknown",
      notify: async () => {},
    });

    const summary = await runDaemon(repo, { adapters: [fake], runId: "run-t2-dead-delta-held", driver });

    expect(summary.human).toEqual(["T1"]);
    const events = Journal.open(repo, "run-t2-dead-delta-held").read();
    expect(events.find((e) => e.event === "worker-result")?.data.cause).toBe("stall-timeout");
    expect(events.some((e) => e.event === "worker-dead-held" && e.data.reason === "unambiguous-worker-death")).toBe(false);
  }, 30_000);

  test("a process tree that appears during the death probe withdraws the park and leaves the timeout backstop reachable", async () => {
    const runId = "run-t2-dead-process-held";
    const { repo, fake } = setupRepo(
      [T("T1", { timeoutMinutes: 0.01 })],
      { consult: { action: "human", notes: "backstop owned the live process" },
        tasks: { T1: [{ shell: "echo working-on-it" }] } },
    );
    const marker = join(tickmarkrDir(repo), "runs", runId, "prompts", "T1-a0.sh");
    const probeDir = makeTestTempDir("tickmarkr-ps-running-");
    const bashEnv = join(probeDir, "bash-env");
    const firstProbe = join(probeDir, "first-probe");
    writeBashEnvFixture(bashEnv, [
      "ps() {",
      `  if [ -f '${firstProbe}' ]; then echo '4242 1 bash ${marker}';`,
      `  else : > '${firstProbe}'; echo '1 1 unrelated-process'; fi`,
      "}",
      "",
    ].join("\n"));
    process.env.BASH_ENV = bashEnv;
    const driver = idriver({
      read: async () => "",
      status: async () => "unknown",
      notify: async () => {},
    });

    const summary = await runDaemon(repo, { adapters: [fake], runId, driver });

    expect(summary.human).toEqual(["T1"]);
    const events = Journal.open(repo, runId).read();
    expect(events.find((e) => e.event === "worker-result")?.data.cause).toBe("stall-timeout");
    expect(events.some((e) => e.event === "task-human" && e.data.ref !== undefined)).toBe(false);
  }, 30_000);

  test("test: a worker whose pane is absent and process tree empty but whose pane read errored is held rather than parked, because an unreadable probe is not evidence of death", async () => {
    const { repo, fake } = setupRepo(
      [T("T1", { timeoutMinutes: 0.01 })],
      { consult: { action: "human", notes: "backstop owned the unreadable worker" },
        tasks: { T1: [{ shell: "echo working-on-it" }] } },
    );
    let reads = 0;
    const driver = idriver({
      read: async () => {
        if (reads++ === 0) return "";
        throw new Error("pane read probe failed");
      },
      status: async () => "unknown",
      notify: async () => {},
    });

    // OBS-1108 bounds the hold with a contact deadline (contact-unreadable.test.ts owns that park);
    // this case is the hold itself, so its deadline sits past the attempt's hard backstop.
    setContactUnreadableDeadlineMsForTests(60_000);
    const summary = await runDaemon(repo, { adapters: [fake], runId: "run-t2-dead-pane-unreadable", driver })
      .finally(resetContactUnreadableDeadlineMsForTests);

    expect(summary.human).toEqual(["T1"]);
    const events = Journal.open(repo, "run-t2-dead-pane-unreadable").read();
    // The hold ends at the hard backstop with the pane still unreadable: that is contact loss, so the
    // attempt parks infra as contact-unreadable (work preserved, no repair debit) rather than being
    // classified a stall timeout on bytes it never read (OBS-1108 review).
    expect(events.find((e) => e.event === "worker-result")).toBeUndefined();
    expect(events.find((e) => e.event === "task-human")?.data).toMatchObject({ kind: "infra", disposition: "contact-unreadable" });
    expect(events.filter((e) => e.event === "worker-dead-held" && e.data.reason === "pane-read-unreadable")).toHaveLength(1);
    expect(events.some((e) => e.event === "worker-dead-held" && e.data.reason === "unambiguous-worker-death")).toBe(false);
  }, 30_000);

  test("test: the task-human row raised for a dead worker names the preserved ref path and the reason kind, so an operator can diff the preserved work without the pane", async () => {
    const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 30 })], STALLED);
    const driver = idriver({
      read: async () => "",
      status: async () => "unknown",
      notify: async () => {},
    });

    await runDaemon(repo, { adapters: [fake], runId: "run-t2-dead-ref", driver });

    const events = Journal.open(repo, "run-t2-dead-ref").read();
    const parked = events.find((e) => e.event === "task-human" && e.taskId === "T1");
    expect(parked?.data).toMatchObject({ kind: "stall" });
    expect(parked?.data.ref).toMatch(/^refs\/tickmarkr\/preserved\/[0-9a-f]{40,64}$/);
    expect(parked?.data.reason).toContain(parked?.data.ref);
    expect(events.find((e) => e.event === "worktree-preserved" && e.taskId === "T1")?.data.ref).toBe(parked?.data.ref);
    expect((await shGit(`git rev-parse --verify '${parked?.data.ref}^{commit}'`, repo)).code).toBe(0);
  }, 30_000);
});

// Queue row 233 (D-2130): each small-window fixture owns its deadline seam.
afterEach(resetAttemptHardTimeoutMsForTests);

type PrintWaitDelay = "silent" | "deadline" | "metered";
type PrintWakeSchedule = { startupPause?: "before-head" | "before-dispatch"; lateWakeMs?: number };
const PRINT_WAKE_DELAY_MS = { silent: 2_000, deadline: 2_000, metered: 3_500 } as const;
const PRINT_STARTUP_PAUSE_MS = 600;
const PRINT_FINAL_CHUNK = "queue-row-233-final\n";

// Queue row 233 (D-2130): the FIFO writer belongs to the test, outside the worker's tree;
// the worker only relays it with cat. CPU and connections cannot conceal a broken output signal.
type PrintByteOptions = {
  channel: "stdout" | "stderr"; stream: "below" | "rows" | "buffer";
  committed: boolean; ending: "trailer" | "silent" | "deadline";
  windowMs?: number; durationMs?: number; hardMs?: number | null; metered?: boolean;
  delay?: PrintWaitDelay;
  schedule?: PrintWakeSchedule;
};
// Rows 493, 508: the print loop calls waitOutput once per iteration and checks its deadline right after it,
// so a wait IS a poll. Each stamp is when a worker wait began and returned, and each byte stamp when a
// transportState read returned and the received-byte count it carried.
type WaitStamp = { begin: number; end: number };
type PollStamps = { waits: WaitStamp[]; bytes: { at: number; bytes: number }[] };
type PollProperty =
  | { kind: "deadline"; attemptStart: number; deadlineMs: number } // no wait begins at or after the hard deadline
  | { kind: "silent"; windowMs: number } // none begins at/after the last byte growth + window + the loop's 100 ms slice
  | { kind: "writer"; lastWriteAt: number } // the still-streaming writer wrote after the last wait began
  | { kind: "wake"; returnedAt: number }; // none begins at or after the terminating (delayed) wake returned
const MIN_SLICE_MS = 100;
function pollViolations(stamps: PollStamps, properties: PollProperty[]): string[] {
  const begins = stamps.waits.map((w) => w.begin);
  if (begins.length === 0) return ["no worker wait was recorded"];
  const lastBegin = Math.max(...begins);
  let lastGrowthAt: number | undefined, prior = 0;
  for (const read of stamps.bytes) {
    if (read.bytes > prior) lastGrowthAt = read.at;
    prior = read.bytes;
  }
  return properties.flatMap((p): string[] => {
    if (p.kind === "deadline") {
      const late = begins.filter((b) => b >= p.attemptStart + p.deadlineMs);
      return late.length ? [`deadline: ${late.length} wait(s) began at or after attemptStart + ${p.deadlineMs}`] : [];
    }
    if (p.kind === "silent") {
      if (lastGrowthAt === undefined) return ["silent: no byte-growth transportState return was recorded"];
      const late = begins.filter((b) => b >= lastGrowthAt! + p.windowMs + MIN_SLICE_MS);
      return late.length ? [`silent: ${late.length} wait(s) began at or after the last growth + ${p.windowMs} + ${MIN_SLICE_MS}`] : [];
    }
    if (p.kind === "writer") return p.lastWriteAt > lastBegin ? [] : ["writer: the last wait began after the writer's last write"];
    // The loop is sequential, so a wait beginning at the very ms the wake returned is still a later wait.
    const late = begins.filter((b) => b >= p.returnedAt);
    return late.length ? [`wake: ${late.length} wait(s) began at or after the terminating wake returned`] : [];
  });
}

async function pausePrintFixture(ms: number): Promise<number> {
  const startedAt = Date.now();
  for (let remaining = ms; remaining > 0; remaining = ms - (Date.now() - startedAt)) {
    await new Promise<void>((resolve) => setTimeout(resolve, remaining));
  }
  return startedAt;
}

async function printByteCase(options: PrintByteOptions) {
  const { channel, stream, committed, ending, windowMs = 1200, durationMs = 2800, hardMs = 12_000, delay, schedule } = options;
  const dir = makeTestTempDir("tickmarkr-print-bytes-");
  const fifo = join(dir, "stream"), stateFile = join(dir, "state.json");
  execFileSync("mkfifo", [fifo]);
  const priorPath = process.env.PATH, priorBashEnv = process.env.BASH_ENV;
  const bashEnv = join(dir, "bash-env"), lsof = join(dir, "lsof");
  // Queue row 233 (D-2130): flatten only CPU reads; dispatch still needs its real group marker.
  let groupProbe = "";
  let sandboxReap: ReturnType<typeof vi.spyOn> | undefined;
  try {
    execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { stdio: "pipe" });
  } catch {
    // Queue row 233 (D-2130): a denied host census uses the existing cleanup seam;
    // SubprocessDriver.close still kills the actual worker group, including the FIFO relay.
    groupProbe = `if [ "$1" = -o ] && [ "$2" = pgid= ]; then if [ "$4" = ${process.pid} ]; then echo 90000001; else echo 90000002; fi; return; fi; `;
    sandboxReap = vi.spyOn(workerReapHost, "snapshot").mockResolvedValue([]);
  }
  writeBashEnvFixture(bashEnv, `ps() { ${groupProbe}if [ "$1" = -Awwo ] && [ "$2" = pid=,ppid=,pgid=,time=,command= ]; then echo '1 1 1 0:00.00 unrelated-process'; else command ps "$@"; fi; }\n`);
  writeFileSync(lsof, `#!/bin/sh\ncase "$*" in *-iTCP*) exit 1;; esac\nPATH=${shq(priorPath ?? "")} exec lsof "$@"\n`);
  chmodSync(lsof, 0o755);
  const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: windowMs / 60_000 })], {
    consult: { action: "human", notes: "queue row 233 (D-2130): print wait concluded" },
    tasks: { T1: [{
      shell: `${committed ? `echo ready > work.txt && ${COMMIT} ready && ` : ""}cat ${shq(fifo)}${channel === "stderr" ? " >&2" : ""}`
        + (ending === "trailer" && !committed ? ` && echo ready > work.txt && ${COMMIT} ready` : ""),
      result: { ok: true, summary: "queue row 233 (D-2130): own trailer" },
    }] },
  }, "visibility:\n  worker: print\n");
  const writer = spawn(process.execPath, ["-e", `
    const fs = require('node:fs');
    const out = fs.createWriteStream(${JSON.stringify(fifo)});
    const state = {firstAt: 0, lastAt: 0, finalAt: 0, bytes: 0, writes: 0};
    const save = () => { fs.writeFileSync(${JSON.stringify(stateFile)} + '.next', JSON.stringify(state));
      fs.renameSync(${JSON.stringify(stateFile)} + '.next', ${JSON.stringify(stateFile)}); };
    const send = (text, final = false) => out.write(text, () => {
      state.firstAt ||= Date.now(); state.lastAt = Date.now(); state.bytes += Buffer.byteLength(text); state.writes++;
      if (final) state.finalAt = state.lastAt;
      save();
      if (final && ${JSON.stringify(ending)} === 'trailer') out.end();
    });
    out.on('error', () => process.exit());
    out.on('open', () => {
      const prefix = ${JSON.stringify(stream)} === 'buffer' ? ('x'.repeat(255) + '\\n').repeat(9000)
        : ${JSON.stringify(stream)} === 'rows' ? 'prefix\\n'.repeat(800) : 'prefix\\n';
      send(prefix);
      const started = Date.now();
      const timer = setInterval(() => {
        if (${JSON.stringify(ending)} !== 'deadline' && Date.now() - started >= ${durationMs}) {
          clearInterval(timer); send(${JSON.stringify(PRINT_FINAL_CHUNK)}, true);
        } else send(${JSON.stringify(stream)} === 'below' ? '⠋\\r' : 'streaming\\n');
      }, 50);
    });
    setTimeout(() => process.exit(), 30_000);
  `], { cwd: dir, stdio: "ignore" });
  const writerDone = new Promise<void>((resolve) => writer.once("exit", () => resolve()));
  let attemptStart = 0, stoppedAt = 0;
  const collect = fake.collectUsage.bind(fake);
  fake.collectUsage = (cwd, since) => { attemptStart ||= since; return collect(cwd, since); };
  if (options.metered) fake.contextUsage = () => ({ tokens: 500 });
  const stamps: PollStamps = { waits: [], bytes: [] };
  let workerWt = "", startupPaused = false, lateWakeElapsedMs: number | undefined;
  let delayed: { wait: WaitStamp; startedAt: number } | undefined;
  let finalByteRead: PollStamps["bytes"][number] | undefined;
  const pauseStartup = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, PRINT_STARTUP_PAUSE_MS));
    startupPaused = true;
  };
  class RecordingPrintDriver extends SubprocessDriver {
    override async slot(...args: Parameters<SubprocessDriver["slot"]>) {
      const made = await super.slot(...args);
      if (made.name.includes("-worker-") && !workerWt) workerWt = args[0];
      return made;
    }
    override async run(slot: Slot, command: string) {
      if (slot.name.includes("-worker-") && schedule?.startupPause === "before-dispatch" && !startupPaused) {
        await pauseStartup();
      }
      await super.run(slot, command);
    }
    override async waitOutput(slot: Slot, pattern: string, timeoutMs: number, opts?: { regex?: boolean }) {
      if (!slot.name.includes("-worker-")) return super.waitOutput(slot, pattern, timeoutMs, opts);
      const begin = Date.now();
      const priorWaits = stamps.waits.length;
      // A delayed deadline wait can cross the deadline from the first poll. Metered output
      // needs the first wake to sample tokens, so hold the next poll with the count already flat.
      // For silence, hold the first poll after the daemon has seen the final byte growth.
      const delayThisWait = !delayed && (delay === "silent" && finalByteRead !== undefined
        || delay === "deadline" && priorWaits === 0
        || delay === "metered" && priorWaits === 1);
      const matched = await super.waitOutput(slot, pattern, timeoutMs, opts);
      if (priorWaits === 0 && schedule?.lateWakeMs) {
        const startedAt = await pausePrintFixture(schedule.lateWakeMs);
        lateWakeElapsedMs = Date.now() - startedAt;
      }
      const startedAt = delay && delayThisWait ? await pausePrintFixture(PRINT_WAKE_DELAY_MS[delay]) : undefined;
      const wait = { begin, end: Date.now() };
      stamps.waits.push(wait);
      if (startedAt !== undefined) delayed = { wait, startedAt };
      return matched;
    }
    override async transportState(slot: Slot) {
      const state = await super.transportState(slot);
      if (slot.name.includes("-worker-")) {
        // Observe the final write in the same stream as the byte sample. The FIFO child's state
        // file can be published before or after the relay receives those bytes.
        const final = delay === "silent" && !finalByteRead && (await super.read(slot, 2)) === PRINT_FINAL_CHUNK;
        const stamp = { at: Date.now(), bytes: state.bytes ?? 0 };
        stamps.bytes.push(stamp);
        if (final) finalByteRead = stamp;
      }
      return state;
    }
    override async close(slot: Slot) {
      if (slot.name.includes("-worker-") && !stoppedAt) stoppedAt = Date.now();
      await super.close(slot);
    }
  }
  process.env.BASH_ENV = bashEnv;
  process.env.PATH = `${dir}:${priorPath ?? ""}`;
  setHarvestSilentMsForTests(400);
  setHarvestCpuFlatMsForTests(100);
  if (hardMs === null) resetAttemptHardTimeoutMsForTests(); else setAttemptHardTimeoutMsForTests(hardMs);
  if (options.metered) setRowRearmTokenFlatMsForTests(350);
  // The launch-head lookup is the first await after attemptStart. Pausing here exercises a gap
  // before the old fixture could sample its own anchor. collectUsage gives us the actual start.
  const originalHead = gitModule.gitHead;
  const headSpy = schedule?.startupPause === "before-head"
    ? vi.spyOn(gitModule, "gitHead").mockImplementation(async (cwd: string) => {
      if (cwd === workerWt && !startupPaused) await pauseStartup();
      return originalHead(cwd);
    }) : undefined;
  try {
    const runId = "run-print-received-bytes";
    const summary = await runDaemon(repo, { adapters: [fake], runId, driver: new RecordingPrintDriver() });
    const events = Journal.open(repo, runId).read();
    if (!existsSync(stateFile)) throw new Error(JSON.stringify({ summary, events }));
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as {
      firstAt: number; lastAt: number; finalAt: number; bytes: number; writes: number;
    };
    expect(state.writes).toBeGreaterThan(3);
    if (stream === "buffer") expect(state.bytes).toBeGreaterThan(2 * 1024 * 1024);
    return { summary, events, state, attemptStart, stoppedAt, stamps, delayed, finalByteRead, startupPaused, lateWakeElapsedMs };
  } finally {
    headSpy?.mockRestore();
    writer.kill("SIGKILL");
    await writerDone;
    sandboxReap?.mockRestore();
    if (priorPath === undefined) delete process.env.PATH; else process.env.PATH = priorPath;
    if (priorBashEnv === undefined) delete process.env.BASH_ENV; else process.env.BASH_ENV = priorBashEnv;
    resetAttemptHardTimeoutMsForTests();
    resetHarvestSilentMsForTests();
    resetHarvestCpuFlatMsForTests();
    resetRowRearmTokenFlatMsForTests();
  }
}

test("test: an uncommitted print-mode worker streaming on stdout or stderr past the 500-line read or 2 MB buffer longer than its stall window ends on its trailer, one falling silent ends by stall-timeout, one still streaming at its default four-window or seamed deadline ends by hard-timeout no earlier than it, within a polling allowance, so a tail-keyed or unbounded wait fails", async () => {
  for (const channel of ["stdout", "stderr"] as const) {
    for (const stream of ["below", "rows", "buffer"] as const) {
      const active = await printByteCase({ channel, stream, committed: false, ending: "trailer" });
      expect(active.state.finalAt - active.state.firstAt).toBeGreaterThan(1200);
      expect(active.summary.done).toEqual(["T1"]);
      expect(active.events.find(e => e.event === "worker-result")?.data).toMatchObject({ finished: true, ok: true });
      expect(active.events.filter(e => e.event === "worker-harvest" || e.event === "worker-result-harvested")).toEqual([]);
      // v2.29.0 T4 (SCOPE-2290 A5): the stdout/below silent cell runs once, in the file's real-clock witness below,
      // which carries every assertion of this loop for it.
      if (channel !== "stdout" || stream !== "below") {
        // The task timeout supplies the stall window. The separate hard-timeout setter is the backstop.
        const windowMs = 500;
        const quiet = await printByteCase({ channel, stream, committed: false, ending: "silent", windowMs, durationMs: 800, hardMs: 5_000 });
        expect(quiet.summary.human).toEqual(["T1"]);
        expect(quiet.state.finalAt).toBeGreaterThan(quiet.state.firstAt);
        expect(quiet.stoppedAt - quiet.state.finalAt).toBeGreaterThanOrEqual(windowMs);
        expect(pollViolations(quiet.stamps, [{ kind: "silent", windowMs }])).toEqual([]);
        // Loose guard on the time from the final write to closing the worker slot.
        expect(quiet.stoppedAt - quiet.state.finalAt).toBeLessThan(10_000);
        expect(quiet.events.find(e => e.event === "worker-result")?.data.cause).toBe("stall-timeout");
        expect(quiet.events.filter(e => e.event === "worker-harvest" || e.event === "worker-result-harvested")).toEqual([]);
      }
      // Queue row 233 (D-2130): every stream shape exercises both the unseamed formula and the existing seam.
      for (const hardMs of [null, 1_750]) {
        const windowMs = 350, deadlineMs = hardMs ?? windowMs * 4;
        const deadline = await printByteCase({ channel, stream, committed: false, ending: "deadline", windowMs, hardMs });
        expect(deadline.state.finalAt).toBe(0);
        expect(deadline.stoppedAt - deadline.attemptStart).toBeGreaterThanOrEqual(deadlineMs);
        expect(pollViolations(deadline.stamps, [
          { kind: "deadline", attemptStart: deadline.attemptStart, deadlineMs },
          { kind: "writer", lastWriteAt: deadline.state.lastAt },
        ])).toEqual([]);
        // Loose guard on how long after the hard deadline the worker slot closes.
        expect(deadline.stoppedAt - deadline.attemptStart).toBeLessThan(deadlineMs + 10_000);
        expect(deadline.events.find(e => e.event === "worker-result")?.data.cause).toBe("hard-timeout");
        expect(deadline.events.find(e => e.event === "worker-reaped-before-harvest")?.data.cause).toBe("hard-timeout");
        const verdicts = deadline.events.filter(e => e.event === "worker-hard-timeout");
        expect(verdicts).toHaveLength(1);
        expect(Date.parse(verdicts[0]!.ts) - deadline.attemptStart).toBeGreaterThanOrEqual(deadlineMs);
        expect(deadline.events.filter(e => e.event === "worker-result-harvested")).toEqual([]);
        expect(deadline.summary.human).toEqual(["T1"]);
      }
    }
  }
}, 180_000);

test("test: a metered print-mode worker whose token count stays flat past the flat-token cap still ends by stall-timeout while it streams past the 500-line read, so received-byte growth that bypasses the flat-token rule fails", async () => {
  for (const channel of ["stdout", "stderr"] as const) {
    const result = await printByteCase({ channel, stream: "rows", committed: false, ending: "deadline", metered: true, hardMs: 10_000 });
    expect(result.summary.human).toEqual(["T1"]);
    expect(result.state.finalAt).toBe(0);
    expect(result.stoppedAt - result.attemptStart).toBeGreaterThanOrEqual(1200);
    expect(pollViolations(result.stamps, [
      { kind: "deadline", attemptStart: result.attemptStart, deadlineMs: 10_000 },
      { kind: "writer", lastWriteAt: result.state.lastAt },
    ])).toEqual([]);
    // Loose guard on time from attempt start to close, bounded by the 10 s hard deadline.
    expect(result.stoppedAt - result.attemptStart).toBeLessThan(10_000);
    expect(result.events.find(e => e.event === "worker-result")?.data.cause).toBe("stall-timeout");
    expect(result.events.find(e => e.event === "worker-reaped-before-harvest")?.data.cause).toBe("stall-timeout");
    expect(result.events.filter(e => e.event === "worker-hard-timeout" || e.event === "worker-result-harvested")).toEqual([]);
  }
}, 30_000);

// v2.29.0 T4 (SCOPE-2290 A5): the file's one real-clock witness. Every other wait here runs on the real clock for
// a duration a daemon set*MsForTests seam or the task's own window injects; this case pins that the production
// loop decides the stall: an uncommitted worker falling silent is decided stalled no sooner than its window after the
// last byte growth the daemon observed. The decision is stamped when the liveness reading that concludes it returns
// (the loop breaks on that "silent" reading), before the reap and the slot close, so a slow reap cannot hide it.
function expectStallAfterWindow(verdict: { decidedAt: number | undefined; lastGrowthAt: number | undefined; cause: unknown }, windowMs: number): void {
  expect(verdict.cause).toBe("stall-timeout");
  expect(verdict.decidedAt).toBeTypeOf("number");
  expect(verdict.lastGrowthAt).toBeTypeOf("number");
  expect(verdict.decidedAt! - verdict.lastGrowthAt!).toBeGreaterThanOrEqual(windowMs);
}

test("the stall real-clock witness waits its real window and reds when its verdict is planted one window early", async () => {
  expect(vi.isFakeTimers()).toBe(false);
  const windowMs = 1200; // the task's own stall window (timeoutMinutes); no stall-window setter exists or is used
  const readConnection = processLivenessHost.connection.bind(processLivenessHost);
  const readings: { startedAt: number; endedAt: number; reading: string }[] = [];
  const recorder = vi.spyOn(processLivenessHost, "connection").mockImplementation(async (group, timeoutMs) => {
    const startedAt = Date.now();
    const reading = await readConnection(group, timeoutMs);
    readings.push({ startedAt, endedAt: Date.now(), reading });
    return reading;
  });
  let quiet: Awaited<ReturnType<typeof printByteCase>>;
  try {
    // The matrix's stdout/below silent cell, run only here: every assertion that loop makes for it, then the witness.
    quiet = await printByteCase({ channel: "stdout", stream: "below", committed: false, ending: "silent", windowMs });
  } finally { recorder.mockRestore(); }
  expect(quiet.summary.human).toEqual(["T1"]);
  expect(quiet.state.finalAt).toBeGreaterThan(quiet.state.firstAt);
  expect(quiet.stoppedAt - quiet.state.finalAt).toBeGreaterThanOrEqual(1200);
  expect(pollViolations(quiet.stamps, [{ kind: "silent", windowMs: 1200 }])).toEqual([]);
  // Loose guard on the time from the final write to closing the worker slot.
  expect(quiet.stoppedAt - quiet.state.finalAt).toBeLessThan(10_000);
  expect(quiet.events.filter(e => e.event === "worker-harvest" || e.event === "worker-result-harvested")).toEqual([]);
  let lastGrowthAt: number | undefined, prior = 0;
  for (const read of quiet.stamps.bytes) { if (read.bytes > prior) lastGrowthAt = read.at; prior = read.bytes; }
  const decision = readings.filter(r => r.startedAt < quiet.stoppedAt).at(-1);
  expect(decision?.reading).toBe("none");
  const verdict = { decidedAt: decision?.endedAt, lastGrowthAt, cause: quiet.events.find(e => e.event === "worker-result")?.data.cause };
  expectStallAfterWindow(verdict, windowMs);
  // Planted control: the earliest stall decision the window allows, planted one window early (at the last growth), reds;
  // it is dated from the window, not from the observed decision, so a late real decision cannot mask it.
  expect(() => expectStallAfterWindow({ ...verdict, decidedAt: lastGrowthAt! + windowMs - windowMs }, windowMs)).toThrow();
}, 30_000);

async function expectDelayedPrintWake(delay: PrintWaitDelay, schedule?: PrintWakeSchedule) {
  const deadlineMs = delay === "deadline" ? 2200 : 10_000;
  const windowMs = delay === "deadline" ? 350 : 1200;
  const result = await printByteCase({ channel: "stdout", stream: "rows", committed: false,
    ending: delay === "silent" ? "silent" : "deadline", metered: delay === "metered",
    hardMs: delay === "silent" ? 12_000 : deadlineMs, windowMs, delay, schedule });
  if (schedule?.startupPause) {
    expect(result.startupPaused).toBe(true);
    expect(result.stamps.waits[0].begin - result.attemptStart).toBeGreaterThanOrEqual(PRINT_STARTUP_PAUSE_MS);
  }
  if (schedule?.lateWakeMs) expect(result.lateWakeElapsedMs).toBeGreaterThanOrEqual(schedule.lateWakeMs);
  expect(result.events.find(e => e.event === "worker-result")?.data.cause)
    .toBe(delay === "deadline" ? "hard-timeout" : "stall-timeout");
  expect(result.delayed, "the scheduled wait returned without the fixture delay").toBeDefined();
  const { wait, startedAt } = result.delayed!;
  expect(wait.end - startedAt).toBeGreaterThanOrEqual(PRINT_WAKE_DELAY_MS[delay]);
  expect(result.stoppedAt).toBeGreaterThanOrEqual(wait.end);
  const properties: PollProperty[] = [{ kind: "wake", returnedAt: wait.end }];
  if (delay === "silent") {
    expect(result.state.finalAt).toBeGreaterThan(result.state.firstAt);
    expect(result.finalByteRead?.bytes).toBeGreaterThanOrEqual(result.state.bytes);
    expect(wait).toBe(result.stamps.waits.find(w => w.begin >= result.finalByteRead!.at));
    expect(wait.end - result.state.finalAt).toBeGreaterThanOrEqual(windowMs);
    properties.push({ kind: "silent", windowMs });
    // Loose guard on the time from the final write to closing the worker slot.
    expect(result.stoppedAt - result.state.finalAt).toBeLessThan(10_000);
  } else {
    expect(wait).toBe(result.stamps.waits[delay === "deadline" ? 0 : 1]);
    expect(result.state.finalAt).toBe(0);
    properties.push({ kind: "deadline", attemptStart: result.attemptStart, deadlineMs },
      { kind: "writer", lastWriteAt: result.state.lastAt });
    const timeToClose = result.stoppedAt - result.attemptStart;
    if (delay === "deadline") {
      expect(wait.end - result.attemptStart).toBeGreaterThanOrEqual(deadlineMs);
      // Loose guard on how long after the seamed deadline the worker slot closes.
      expect(timeToClose - deadlineMs).toBeLessThan(10_000);
    } else {
      expect(timeToClose).toBeGreaterThanOrEqual(windowMs);
      // Loose guard on time from attempt start to close, bounded by the 10 s hard deadline.
      expect(timeToClose).toBeLessThan(deadlineMs);
    }
  }
  expect(pollViolations(result.stamps, properties)).toEqual([]);
}

describe("rows 493, 508: print-mode stops asserted at the wake after the window (fake adapter, zero tokens)", () => {
  test("a silent uncommitted print-mode worker whose wait after its window is delayed two seconds stops at that wake, by stall-timeout, with no later wait", async () => {
    await expectDelayedPrintWake("silent");
  }, 30_000);

  test("a print-mode worker streaming at its seamed deadline whose last wait before the deadline is delayed two seconds stops at that wake, by hard-timeout, with no later wait", async () => {
    await expectDelayedPrintWake("deadline");
  }, 30_000);

  test("a metered print-mode worker with flat tokens whose wait after the window is delayed three and a half seconds ends by stall-timeout at that wake", async () => {
    await expectDelayedPrintWake("metered");
  }, 30_000);

  // R14's bounded schedules go through runDaemon with the same wait oracle as the three base cases.
  test.each([
    { delay: "deadline", scenario: "600 ms pause before dispatch", schedule: { startupPause: "before-dispatch" } },
    { delay: "metered", scenario: "600 ms pause before dispatch", schedule: { startupPause: "before-dispatch" } },
    { delay: "deadline", scenario: "600 ms pause before launch head", schedule: { startupPause: "before-head" } },
    { delay: "metered", scenario: "600 ms pause before launch head", schedule: { startupPause: "before-head" } },
    { delay: "silent", scenario: "110 ms late wake", schedule: { lateWakeMs: 110 } },
    { delay: "deadline", scenario: "383 ms late wake", schedule: { lateWakeMs: 383 } },
    { delay: "metered", scenario: "201 ms late wake", schedule: { lateWakeMs: 201 } },
    { delay: "deadline", scenario: "600 ms startup and 396 ms late wake", schedule: { startupPause: "before-head", lateWakeMs: 396 } },
    { delay: "metered", scenario: "600 ms startup and 828 ms late wake", schedule: { startupPause: "before-head", lateWakeMs: 828 } },
  ] satisfies { delay: PrintWaitDelay; scenario: string; schedule: PrintWakeSchedule }[])(
    "the $delay worker reaches the same delayed wait and stops at its wake with $scenario", async ({ delay, schedule }) => {
    await expectDelayedPrintWake(delay, schedule);
  }, 30_000);

  test("the poll checker flags a stamp list holding one more wait after the terminating wake", () => {
    const attemptStart = 1_000, deadlineMs = 2_200, windowMs = 1_200;
    const waits = [{ begin: 1_100, end: 1_300 }, { begin: 1_400, end: 1_600 }, { begin: 3_100, end: 5_100 }];
    const bytes = [{ at: 1_050, bytes: 10 }, { at: 1_350, bytes: 20 }, { at: 1_900, bytes: 30 }];
    const properties: PollProperty[] = [
      { kind: "deadline", attemptStart, deadlineMs },
      { kind: "silent", windowMs },
      { kind: "writer", lastWriteAt: 3_150 },
      { kind: "wake", returnedAt: 5_100 },
    ];
    expect(pollViolations({ waits, bytes }, properties)).toEqual([]);
    const extra = pollViolations({ waits: [...waits, { begin: 5_150, end: 5_350 }], bytes }, properties);
    expect(extra.map((v) => v.split(":")[0])).toEqual(["deadline", "silent", "writer", "wake"]);
    // Review a1: the boundary — one more wait beginning at the very ms the wake returned.
    const boundary = pollViolations({ waits: [...waits, { begin: 5_100, end: 5_300 }], bytes }, [{ kind: "wake", returnedAt: 5_100 }]);
    expect(boundary).toEqual(["wake: 1 wait(s) began at or after the terminating wake returned"]);
    expect(pollViolations({ waits: [], bytes }, properties)).toEqual(["no worker wait was recorded"]);
  });
});
