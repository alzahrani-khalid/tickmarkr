import { afterEach } from "vitest";
import { setAttemptHardTimeoutMsForTests, resetAttemptHardTimeoutMsForTests } from "../../src/run/daemon.js";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { dirname } from "node:path";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { setStartupBannersForTests } from "../../src/adapters/startup-banners.js";
import { shq, type Assignment, type Invocation } from "../../src/adapters/types.js";
import type { Task } from "../../src/graph/schema.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import type { ExecutorDriver, Slot } from "../../src/drivers/types.js";
import { runDaemon, resetEarlyLaunchLivenessMsForTests, setEarlyLaunchLivenessMsForTests } from "../../src/run/daemon.js";
import { Journal } from "../../src/run/journal.js";
import { NO_TRAILER_SUMMARY, UNPARSEABLE_TRAILER_SUMMARY } from "../../src/adapters/prompt.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";


// SubprocessDriver hosts the scripted "TUI": interactive flag forced on, agent status scriptable.
function idriver(overrides: Record<string, unknown> = {}): ExecutorDriver {
  const inner = new SubprocessDriver();
  return {
    id: "interactive-fake",
    interactive: true,
    slot: inner.slot.bind(inner),
    run: inner.run.bind(inner),
    waitOutput: inner.waitOutput.bind(inner),
    waitAgentStatus: inner.waitAgentStatus.bind(inner),
    read: inner.read.bind(inner),
    notify: inner.notify.bind(inner),
    close: inner.close.bind(inner),
    worktree: inner.worktree.bind(inner),
    status: async () => "unknown",
    ...overrides,
  } as ExecutorDriver;
}

// T5 / OBS-111: deterministic pane-read staging for parse-boundary tests. The real subprocess still
// emits a well-formed trailer on the waitOutput seam; these staged strings simulate what driver.read
// returns from the pane, including the race where the token is present but the JSON is not yet balanced.
function nonceFor(repo: string, runId: string, taskId: string): string {
  const pf = join(repo, ".tickmarkr", "runs", runId, "prompts", `${taskId}-a0.md`);
  try {
    return /TICKMARKR_RESULT_([0-9a-z]+)/.exec(readFileSync(pf, "utf8"))?.[1] ?? "";
  } catch {
    return "";
  }
}
function withNonce(repo: string, runId: string, taskId: string, text: string): string {
  return text.replace(/<NONCE>/g, nonceFor(repo, runId, taskId));
}

// v1.79 T3 / OBS-147: wraps every driver call in a fixed injected latency — a deterministic
// stand-in for the starved release runner whose load flaked the early-dead liveness bound.
function withInjectedLatency(driver: ExecutorDriver, latencyMs: number): ExecutorDriver {
  const slowed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(driver)) {
    slowed[key] = typeof value === "function"
      ? async (...args: unknown[]) => {
          await new Promise((resolve) => setTimeout(resolve, latencyMs));
          return (value as (...fnArgs: unknown[]) => unknown).apply(driver, args);
        }
      : value;
  }
  return slowed as unknown as ExecutorDriver;
}

function stagedInteractiveDriver(
  repo: string,
  runId: string,
  taskId: string,
  stages: string[],
  opts: { noToken?: boolean } = {},
): ExecutorDriver {
  const inner = new SubprocessDriver();
  let readIdx = 0;
  return idriver({
    slot: inner.slot.bind(inner),
    run: inner.run.bind(inner),
    waitOutput: opts.noToken ? () => Promise.resolve(false) : inner.waitOutput.bind(inner),
    waitAgentStatus: inner.waitAgentStatus.bind(inner),
    read: (slot: Slot, lines?: number) => {
      if (!slot.name.includes("-worker-")) return inner.read(slot, lines);
      const text = stages[Math.min(readIdx, stages.length - 1)];
      readIdx++;
      return Promise.resolve(withNonce(repo, runId, taskId, text));
    },
    notify: inner.notify.bind(inner),
    close: inner.close.bind(inner),
    worktree: inner.worktree.bind(inner),
    status: async () => "unknown",
  });
}

describe("daemon v1.2 interactive workers (fake adapter, zero tokens)", () => {
  test("interactive harvest: trailer in transcript, no fallback", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo hi > a.txt && ${COMMIT} a`, result: { ok: true, summary: "done interactively" } }] } },
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-int", driver: idriver() });
    expect(s.done).toEqual(["T1"]);
    const evs = Journal.open(repo, "run-int").read();
    const wr = evs.find((e) => e.event === "worker-result");
    expect(wr?.data.mode).toBe("interactive");
    expect(wr?.data.finished).toBe(true);
    expect(wr?.data.exitCode).toBe(0); // the fake's bash exits after the trailer; a real TUI stays alive (null — next test)
    expect(evs.some((e) => e.event === "worker-mode-fallback")).toBe(false);
  }, 30_000);

  test("trailer while the TUI is still alive: finished, exitCode null", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo alive > v.txt && ${COMMIT} v`, result: { ok: true, summary: "tui still open" } }] } },
    );
    const inner = new SubprocessDriver();
    // strip the exit marker from the WORKER dispatch script only (gates/consult still need theirs)
    // and hold the process open — models a TUI that finished but didn't exit. v1.62 T1: the delivered
    // line is a script invocation, so the marker is edited out of the script file, not the line.
    const driver = idriver({
      slot: inner.slot.bind(inner),
      waitOutput: inner.waitOutput.bind(inner),
      waitAgentStatus: inner.waitAgentStatus.bind(inner),
      read: inner.read.bind(inner),
      close: inner.close.bind(inner),
      worktree: inner.worktree.bind(inner),
      run: (s: Slot, cmd: string) => {
        const p = /^bash '(.+)'$/.exec(cmd)?.[1];
        const script = p ? readFileSync(p, "utf8") : "";
        if (p && script.includes("TICKMARKR_RESULT")) {
          writeFileSync(p, script.replace(/\nprintf[^\n]*\$\?$/, "\nsleep 3"));
        }
        return inner.run(s, cmd);
      },
    });
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-alive", driver });
    expect(s.done).toEqual(["T1"]);
    const wr = Journal.open(repo, "run-alive").read().find((e) => e.event === "worker-result");
    expect(wr?.data.finished).toBe(true);
    expect(wr?.data.exitCode).toBeNull();
  }, 30_000);

  test("crashed TUI fast-fails via the exit marker instead of burning the timeout", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: "echo boom; exit 7" }] } }, // no result → no trailer; process dies
      "taskTimeoutMinutes: 5\n", // generous — the test only stays fast if the crash short-circuits the wait
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-crash", driver: idriver() });
    expect(s.human).toEqual(["T1"]); // no consult script → fail-closed to human
    const wr = Journal.open(repo, "run-crash").read().find((e) => e.event === "worker-result");
    expect(wr?.data.finished).toBe(false);
    expect(wr?.data.exitCode).toBe(7);
    expect(wr?.data.mode).toBe("interactive");
  }, 30_000);

  test("worker: print pins the v1.1 path (TICKMARKR_EXIT wrapper, exit code, no fallback event)", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo p > p.txt && ${COMMIT} p`, result: { ok: true, summary: "print mode" } }] } },
      "visibility:\n  worker: print\n",
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-print", driver: idriver() });
    expect(s.done).toEqual(["T1"]);
    const evs = Journal.open(repo, "run-print").read();
    const wr = evs.find((e) => e.event === "worker-result");
    expect(wr?.data.mode).toBe("print");
    expect(wr?.data.exitCode).toBe(0);
    expect(evs.some((e) => e.event === "worker-mode-fallback")).toBe(false);
  }, 30_000);

  test("driver without interactive support falls back to print, journaled once", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo d > d.txt && ${COMMIT} d`, result: { ok: true, summary: "subprocess" } }] } },
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-fb-driver" }); // default SubprocessDriver
    expect(s.done).toEqual(["T1"]);
    const evs = Journal.open(repo, "run-fb-driver").read();
    const fb = evs.filter((e) => e.event === "worker-mode-fallback");
    expect(fb).toHaveLength(1);
    expect(fb[0].data.reason).toBe("driver");
    expect(evs.find((e) => e.event === "worker-result")?.data.mode).toBe("print");
  }, 30_000);

  test("adapter without an interactive command falls back to print, journaled", async () => {
    const { repo, scriptPath } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo n > n.txt && ${COMMIT} n`, result: { ok: true, summary: "null icmd" } }] } },
    );
    class NullFake extends FakeAdapter {
      interactiveCommand(): string | null { return null; }
    }
    const s = await runDaemon(repo, { adapters: [new NullFake(scriptPath)], runId: "run-fb-adapter", driver: idriver() });
    expect(s.done).toEqual(["T1"]);
    const evs = Journal.open(repo, "run-fb-adapter").read();
    const fb = evs.filter((e) => e.event === "worker-mode-fallback");
    expect(fb).toHaveLength(1);
    expect(fb[0].data.reason).toBe("adapter");
  }, 30_000);

  test("interactive quota: no trailer + quota text at timeout → channel failover, then done", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [
        { shell: "echo 'usage limit reached for this model'" }, // no result → no trailer: hung on quota
        { shell: `echo q > q.txt && ${COMMIT} q`, result: { ok: true, summary: "second channel worked" } },
      ] } },
      "taskTimeoutMinutes: 0.05\n",
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-int-quota", driver: idriver() });
    expect(s.done).toEqual(["T1"]);
    const evs = Journal.open(repo, "run-int-quota").read();
    const qf = evs.find((e) => e.event === "quota-failover");
    expect(qf?.data.from).toBe("fake:fake-1");
    expect(qf?.data.to).toBe("fake:fake-2");
  }, 30_000);

  test("interactive completion beats quota mentions: trailer present → no failover", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo 'note: handled upstream 429 rate limit' > r.txt && ${COMMIT} r`, result: { ok: true, summary: "mentions quota harmlessly" } }] } },
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-int-noquota", driver: idriver() });
    expect(s.done).toEqual(["T1"]);
    expect(Journal.open(repo, "run-int-noquota").read().some((e) => e.event === "quota-failover")).toBe(false);
  }, 30_000);

  test("blocked pane pages the operator exactly once and keeps waiting", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      {
        tasks: { T1: [{ shell: "sleep 30" }] }, // never emits a trailer
        consult: { action: "human", notes: "operator must unblock" },
      },
      "taskTimeoutMinutes: 0.02\n",
    );
    const inner = new SubprocessDriver();
    const notified: string[] = [];
    const driver = {
      id: "interactive-fake",
      interactive: true,
      slot: inner.slot.bind(inner),
      run: inner.run.bind(inner),
      // trailer (regex) waits fail instantly so the loop spins; plain waits (consult TICKMARKR_EXIT) stay real
      waitOutput: (slot: Slot, pattern: string, ms: number, opts?: { regex?: boolean }) =>
        opts?.regex ? Promise.resolve(false) : inner.waitOutput(slot, pattern, ms),
      waitAgentStatus: inner.waitAgentStatus.bind(inner),
      read: inner.read.bind(inner),
      notify: async (msg: string) => { notified.push(msg); },
      close: inner.close.bind(inner),
      worktree: inner.worktree.bind(inner),
      status: async () => "blocked",
    } as ExecutorDriver;
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-blocked", driver });
    expect(s.human).toEqual(["T1"]);
    expect(notified.filter((m) => /blocked on a prompt/.test(m))).toHaveLength(1);
  }, 30_000);

  test("displaying a marker string mid-work doesn't end the wait (tickmarkr-editing-tickmarkr)", async () => {
    // v1.4 phase-1 incident: a worker editing consult.ts DISPLAYED the source line containing
    // "TICKMARKR_EXIT:" — the wait matched it, harvested early, and stall-consulted a healthy worker.
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{
        shell: `echo 'src line: waitOutput(slot, "TICKMARKR_EXIT:", ms)' && sleep 2 && echo w > w.txt && ${COMMIT} w`,
        result: { ok: true, summary: "finished after showing the marker" },
      }] } },
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-selfref", driver: idriver() });
    expect(s.done).toEqual(["T1"]); // early false-positive harvest would have parked this
    const wr = Journal.open(repo, "run-selfref").read().find((e) => e.event === "worker-result");
    expect(wr?.data.finished).toBe(true);
  }, 30_000);

  // SPEND-01 behavioral proof of the coordinator's correction: an interactive TUI writes the SAME
  // cwd-keyed session store, so collectUsage(cwd) reads real usage — the interactive row is METERED,
  // NOT unmetered. The value arrives via a disk read; no driver.read sits on the usage code path.
  // This locks out any future re-introduction of an `interactive ? undefined : ...` guard (Task 3 drill).
  test("interactive rows ARE metered — usage from the disk store, no driver.read on the path", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo hi > a.txt && ${COMMIT} a`, result: { ok: true, summary: "done interactively" }, usage: { input: 700, output: 42, reasoning: 99 } }] } },
      "visibility:\n  worker: interactive\n",
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-int-metered", driver: idriver() });
    expect(s.done).toEqual(["T1"]);
    const evs = Journal.open(repo, "run-int-metered").read();
    expect(evs.find((e) => e.event === "worker-result")?.data.mode).toBe("interactive");
    const row = Journal.open(repo, "run-int-metered").readTelemetry().find((r) => r.taskId === "T1")!;
    expect(row.tokens).toEqual({ input: 700, output: 42, reasoning: 99 }); // metered under the interactive path
    expect(row.meteredAttempts).toBe(1);
  }, 30_000);

  test("idle-without-finishing pages too (herdr blocked-scrape is flaky for TUI dialogs)", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      {
        tasks: { T1: [{ shell: "sleep 30" }] },
        consult: { action: "human", notes: "operator must look" },
      },
      "taskTimeoutMinutes: 0.02\n",
    );
    const inner = new SubprocessDriver();
    const notified: string[] = [];
    const driver = idriver({
      slot: inner.slot.bind(inner),
      run: inner.run.bind(inner),
      waitOutput: (slot: Slot, pattern: string, ms: number, opts?: { regex?: boolean }) =>
        opts?.regex ? Promise.resolve(false) : inner.waitOutput(slot, pattern, ms),
      waitAgentStatus: inner.waitAgentStatus.bind(inner),
      read: inner.read.bind(inner),
      close: inner.close.bind(inner),
      worktree: inner.worktree.bind(inner),
      notify: async (msg: string) => { notified.push(msg); },
      status: async () => "idle", // what cursor's trust dialog actually scraped as in the live check
    });
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-idlepage", driver });
    expect(s.human).toEqual(["T1"]);
    expect(notified.filter((m) => /looks idle without finishing/.test(m))).toHaveLength(1);
  }, 30_000);

  test("a worker emitting output within the stall window is not reaped even when total wall-clock exceeds the window", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{
        shell: `for n in 1 2 3 4 5; do echo "still working $n"; sleep 0.3; done; echo done > done.txt && ${COMMIT} done`,
        result: { ok: true, summary: "finished after active output" },
      }] } },
      "taskTimeoutMinutes: 0.02\nvisibility:\n  worker: interactive\n",
    );
    const started = Date.now();
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-output-active", driver: idriver() });
    expect(Date.now() - started).toBeGreaterThan(1_200);
    expect(s.done).toEqual(["T1"]);
  }, 30_000);

  test("print workers also reset the stall window from output", async () => {
    setAttemptHardTimeoutMsForTests(60_000); // Queue row 233 (D-2130): isolate inactivity from the hard deadline.
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{
        shell: `for n in 1 2 3 4 5; do echo "still working $n"; sleep 0.3; done; echo done > done.txt && ${COMMIT} done`,
        result: { ok: true, summary: "finished after active output" },
      }] } },
      "taskTimeoutMinutes: 0.02\nvisibility:\n  worker: print\n",
    );
    expect((await runDaemon(repo, { adapters: [fake], runId: "run-output-print" })).done).toEqual(["T1"]);
  }, 30_000);

  test("a worker silent for the full stall window is reaped", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: "sleep 30" }] }, consult: { action: "human", notes: "stalled" } },
      "taskTimeoutMinutes: 0.02\nvisibility:\n  worker: interactive\n",
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-output-silent", driver: idriver() });
    expect(s.human).toEqual(["T1"]);
    expect(Journal.open(repo, "run-output-silent").read().find((e) => e.event === "worker-result")?.data.cause).toBe("stall-timeout");
  }, 30_000);

  test("the task-human park event carries a machine-readable kind", async () => {
    const { repo, fake } = setupRepo([T("T1", { humanGate: true })], { tasks: {} });
    await runDaemon(repo, { adapters: [fake], runId: "run-park-kind", driver: idriver() });
    expect(Journal.open(repo, "run-park-kind").read().find((e) => e.event === "task-human")?.data.kind).toBe("human-gate");
  }, 30_000);

  test("the standard worker prompt states the non-interactive one-pass contract", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo done > done.txt && ${COMMIT} done`, result: { ok: true, summary: "done" } }] } },
    );
    await runDaemon(repo, { adapters: [fake], runId: "run-prompt-contract", driver: idriver() });
    const prompt = readFileSync(join(Journal.open(repo, "run-prompt-contract").dir, "prompts", "T1-a0.md"), "utf8");
    expect(prompt).toContain("non-interactive");
    expect(prompt).toContain("one continuous pass");
  }, 30_000);

  test("the standard worker prompt states the stall-window budget", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo done > done.txt && ${COMMIT} done`, result: { ok: true, summary: "done" } }] } },
      "taskTimeoutMinutes: 17\n",
    );
    await runDaemon(repo, { adapters: [fake], runId: "run-prompt-budget", driver: idriver() });
    const prompt = readFileSync(join(Journal.open(repo, "run-prompt-budget").dir, "prompts", "T1-a0.md"), "utf8");
    expect(prompt).toContain("17 minute inactivity window");
    expect(prompt).toContain("hard ceiling of 68 minutes");
  }, 30_000);

  // OBS-82: a wedged codex pane repaints only a braille glyph + elapsed-time cell forever. The
  // scripted read below changes BOTH on every poll — raw text never repeats — yet the stall clock
  // must still expire because the normalized snapshot is constant. Consult reads stay real (the
  // override targets only the worker slot), so the fail-closed human park is exercised end to end.
  test("spinner only repaints do not reset the interactive stall clock", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: "sleep 30" }] }, consult: { action: "human", notes: "spinner wedge" } },
      "taskTimeoutMinutes: 0.02\nvisibility:\n  worker: interactive\n",
    );
    const inner = new SubprocessDriver();
    const glyphs = ["⠋", "⠙", "⠸", "⠴", "⠦", "⠇"];
    let n = 0;
    const driver = idriver({
      slot: inner.slot.bind(inner),
      run: inner.run.bind(inner),
      waitOutput: inner.waitOutput.bind(inner),
      waitAgentStatus: inner.waitAgentStatus.bind(inner),
      notify: inner.notify.bind(inner),
      close: inner.close.bind(inner),
      worktree: inner.worktree.bind(inner),
      read: (slot: Slot, lines?: number) =>
        slot.name.includes("-worker-")
          ? Promise.resolve(`${glyphs[++n % glyphs.length]} Starting MCP servers (5/7): context7, sites-design-picker · ${n}s · esc to interrupt`)
          : inner.read(slot, lines),
    });
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-spin-int", driver });
    expect(s.human).toEqual(["T1"]);
    expect(Journal.open(repo, "run-spin-int").read().find((e) => e.event === "worker-result")?.data.cause).toBe("stall-timeout");
  }, 30_000);

  test("a real output change resets the stall clock", async () => {
    // same OBS-82 startup-status shape, but the server COUNT advances — lexical progress is
    // activity, so the worker outlives several stall windows and finishes.
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{
        shell: `for n in 1 2 3 4 5; do echo "Starting MCP servers ($n/7): context7"; sleep 0.3; done; echo done > done.txt && ${COMMIT} done`,
        result: { ok: true, summary: "progressed past the window" },
      }] } },
      "taskTimeoutMinutes: 0.02\nvisibility:\n  worker: interactive\n",
    );
    const started = Date.now();
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-stall-reset", driver: idriver() });
    expect(Date.now() - started).toBeGreaterThan(1_200); // outlived the window ⇒ the clock was reset
    expect(s.done).toEqual(["T1"]);
  }, 30_000);

  test("trailer detection and harvest read unnormalized pane text", async () => {
    // the summary carries exactly the tokens the stall normalizer deletes (braille glyph +
    // elapsed-time word); it must round-trip byte-identical through detection, harvest, and parse.
    const summary = "⠋ verified in 3s";
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo u > u.txt && ${COMMIT} u`, result: { ok: true, summary } }] } },
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-raw-harvest", driver: idriver() });
    expect(s.done).toEqual(["T1"]);
    const wr = Journal.open(repo, "run-raw-harvest").read().find((e) => e.event === "worker-result");
    expect(wr?.data.finished).toBe(true);
    expect(wr?.data.summary).toBe(summary);
  }, 30_000);

  test("the standard worker brief states the verbatim test naming contract", async () => {
    const { repo, fake } = setupRepo(
      [T("T1", { acceptance: ["test: auth suite passes"] })],
      { tasks: { T1: [{ shell: `echo done > done.txt && ${COMMIT} done`, result: { ok: true, summary: "done" } }] } },
    );
    await runDaemon(repo, { adapters: [fake], runId: "run-prompt-test-naming", driver: idriver() });
    const prompt = readFileSync(join(Journal.open(repo, "run-prompt-test-naming").dir, "prompts", "T1-a0.md"), "utf8");
    expect(prompt).toMatch(/verbatim/i);
    expect(prompt).toMatch(/test:.*criterion.*verbatim/i);
  }, 30_000);

  test("an interactive attempt whose first harvest only balances into a valid trailer after a settle re-read is recorded with the re-read's outcome rather than the malformed-trailer cause", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "settled green" } }] } },
      "taskTimeoutMinutes: 0.05\n",
    );
    const driver = stagedInteractiveDriver(repo, "run-settle-green", "T1", [
      "",
      `TICKMARKR_RESULT_<NONCE> {"ok":true, "summary": "settled green`,
      `TICKMARKR_RESULT_<NONCE> {"ok":true, "summary": "settled green`,
      `TICKMARKR_RESULT_<NONCE> {"ok":true,"summary":"settled green","deviations":[]}`,
    ]);
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-settle-green", driver });
    expect(s.done).toEqual(["T1"]);
    const wr = Journal.open(repo, "run-settle-green").read().find((e) => e.event === "worker-result");
    expect(wr?.data.ok).toBe(true);
    expect(wr?.data.summary).toBe("settled green");
    expect(wr?.data.cause).toBeUndefined();
  }, 30_000);

  test("an interactive attempt whose harvest never contains the nonce-tagged trailer token is recorded as unparseable without any settle re-read", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: "sleep 30" }] }, consult: { action: "human", notes: "no trailer token" } },
      "taskTimeoutMinutes: 0.05\n",
    );
    const driver = stagedInteractiveDriver(repo, "run-no-token", "T1", [""], { noToken: true });
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-no-token", driver });
    expect(s.human).toEqual(["T1"]);
    const wr = Journal.open(repo, "run-no-token").read().find((e) => e.event === "worker-result");
    expect(wr?.data.ok).toBe(false);
    expect(wr?.data.summary).toBe(NO_TRAILER_SUMMARY);
    expect(wr?.data.cause).toBe("stall-timeout");
    // OBS-147: "no settle re-read" was previously proven by an upper bound on real elapsed run
    // time — the class that flaked release CI. The recording itself (no-trailer summary,
    // stall-timeout cause, human park) is pinned above; the settle loop's entry condition
    // (unparseable-trailer only, never no-trailer) is pinned by the bounded-settle test below,
    // whose staged ladder flips the outcome to done the moment the loop over-reads.
  }, 30_000);

  // OBS-1062 (v2.5.7 run …115246): the TUI echoes the brief — trailer TEMPLATE included — into the
  // pane before the worker says anything. The poll loop must keep waiting through that echo and
  // harvest the real trailer later; under the defect it broke at the first poll, settled twice on
  // the same echo, and reaped both workers as malformed at 34 s.
  test("an interactive pane showing only the echoed brief (trailer template, no worker trailer) is not reaped as malformed; the real trailer is harvested when it lands", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "echo survived" } }] }, consult: { action: "human", notes: "reaped on the echo" } },
      "taskTimeoutMinutes: 0.05\n",
    );
    const echo = `ctly one line (no code fence):\n  TICKMARKR_RESULT_<NONCE> {"ok":true|false,"summary":"<one sentence>","deviations":["<path or reason>"]}\n⏺ I'll read the helper first.\n`;
    const driver = stagedInteractiveDriver(repo, "run-template-echo", "T1", [
      "",
      echo,
      echo,
      echo,
      `${echo}TICKMARKR_RESULT_<NONCE> {"ok":true,"summary":"echo survived","deviations":[]}`,
    ]);
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-template-echo", driver });
    expect(s.human).toEqual([]);
    expect(s.done).toEqual(["T1"]);
    const evs = Journal.open(repo, "run-template-echo").read();
    expect(evs.some((e) => e.event === "worker-reaped-before-harvest")).toBe(false);
    const wr = evs.find((e) => e.event === "worker-result");
    expect(wr?.data.ok).toBe(true);
    expect(wr?.data.summary).toBe("echo survived");
    expect(wr?.data.cause).toBeUndefined();
  }, 30_000);

  test("the settle re-read is bounded to at most two attempts and never runs out the attempt's own stall window", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "would need three retries" } }] } },
      "taskTimeoutMinutes: 0.05\n",
    );
    const driver = stagedInteractiveDriver(repo, "run-bound", "T1", [
      "",
      `TICKMARKR_RESULT_<NONCE> {"ok":true, "summary": "x`,
      `TICKMARKR_RESULT_<NONCE> {"ok":true, "summary": "x`,
      `TICKMARKR_RESULT_<NONCE> {"ok":true, "summary": "x`,
      `TICKMARKR_RESULT_<NONCE> {"ok":true, "summary": "x`,
      `TICKMARKR_RESULT_<NONCE> {"ok":true,"summary":"would need three retries","deviations":[]}`,
    ]);
    await runDaemon(repo, { adapters: [fake], runId: "run-bound", driver });
    // OBS-147: the old coarse runaway guard here was an upper bound on real elapsed run time — a
    // 3s version flaked the v1.68.0 release and its 10s replacement stayed in the same
    // uncontrolled class (CI runners measured 3166ms for overhead + two 1s settles at calm load).
    // The real fences need no stopwatch: cause is malformed-trailer, NOT stall-timeout (settle
    // retries never ate the 0.05m stall window), and the staged good trailer at read 6 was never
    // reached (re-reads bounded at two) — a third re-read would consume it and flip this outcome
    // to done. Runaway is bounded by the test's own budget.
    const wr = Journal.open(repo, "run-bound").read().find((e) => e.event === "worker-result");
    expect(wr?.data.ok).toBe(false);
    expect(wr?.data.summary).toBe(UNPARSEABLE_TRAILER_SUMMARY);
    expect(wr?.data.cause).toBe("malformed-trailer");
  }, 30_000);

  test("a headless attempt's malformed-trailer handling is unchanged by the settle-retry addition", async () => {
    const { repo, scriptPath } = setupRepo([T("T1")], { tasks: {} });
    class MalformedTrailerFake extends FakeAdapter {
      private readonly workerScript = join(dirname(scriptPath), "malformed-headless.sh");
      invoke(task: Task, _cwd: string, _assignment: Assignment, ctx: { promptFile: string }): Invocation {
        const nonce = /TICKMARKR_RESULT_([0-9a-z]+)/.exec(readFileSync(ctx.promptFile, "utf8"))?.[1] ?? "";
        writeFileSync(this.workerScript, [
          "#!/bin/bash",
          "set -e",
          "echo ok > ok.txt",
          "git add -A",
          "git commit --no-gpg-sign -m ok",
          `echo 'TICKMARKR_RESULT_${nonce} {"ok":true, "summary": "headless unchanged'`,
          `printf '\\nTICKMARKR_EXIT_${nonce}:0\\n'`,
        ].join("\n"));
        return { command: `bash ${shq(this.workerScript)}` };
      }
    }
    const s = await runDaemon(repo, { adapters: [new MalformedTrailerFake(scriptPath)], runId: "run-headless-unchanged" });
    expect(s.done).toEqual(["T1"]);
    const wr = Journal.open(repo, "run-headless-unchanged").read().find((e) => e.event === "worker-result");
    expect(wr?.data.mode).toBe("print");
    expect(wr?.data.ok).toBe(false);
    expect(wr?.data.summary).toBe(UNPARSEABLE_TRAILER_SUMMARY);
    expect(wr?.data.cause).toBe("malformed-trailer");
  }, 30_000);
});

test("test: a worker pane whose first screen carries a model auth or not-found banner is concluded startup-failure inside one poll with no attempt idling to the ceiling and every task-dispatch row carries the exclusion set in force so a reroute's honouring is readable from that row alone whereas a daemon that reads the banner as idle for five minutes or journals the exclusion only on consult-verdict fails", async () => {
  const { repo, fake } = setupRepo(
    [T("T1", { timeoutMinutes: 5, gates: ["build", "test", "lint", "scope", "evidence", "acceptance"],
      acceptance: [{ oracle: "command", command: "test -f recovered.txt" }] })],
    { tasks: { T1: [{ shell: `echo recovered > recovered.txt && ${COMMIT} recovered`, result: { ok: true, summary: "recovered" } }] } },
    "visibility:\n  worker: interactive\n",
  );
  setStartupBannersForTests(fake, [/^Error: requested model deployment was not found \(404\)$/]);
  const driver = idriver();
  const { run, read } = driver;
  let firstSlot: Slot | undefined;
  driver.run = async (slot, cmd) => {
    if (!firstSlot && slot.name.includes("-worker-")) { firstSlot = slot; return; }
    await run(slot, cmd);
  };
  driver.read = (slot, lines) => slot.id === firstSlot?.id
    ? Promise.resolve("Error: requested model deployment was not found (404)\n")
    : read(slot, lines);
  const summary = await runDaemon(repo, { adapters: [fake], runId: "run-startup-failure", driver });
  expect(summary.done).toEqual(["T1"]);
  const journal = Journal.open(repo, "run-startup-failure");
  const events = journal.read();
  expect(events.find((e) => e.event === "worker-result")?.data.cause).toBe("startup-failure");
  expect(events.filter((e) => e.event === "channel-exclusion")).toHaveLength(0);
  expect(journal.replayExcludedChannels().size).toBe(0);
  const dispatches = events.filter((e) => e.event === "task-dispatch");
  expect(dispatches).toHaveLength(2);
  expect(dispatches[0]!.data.excludedChannels).toEqual([]);
  expect(dispatches[1]!.data.excludedChannels).toEqual(["fake:fake-1"]);
}, 30_000);

describe("OBS-117 early-launch liveness (fake adapter, zero tokens)", () => {
  // Shared scenario: channel 1's pane never prints a byte, channel 2 recovers the task.
  async function runEarlyDeadScenario(runId: string, slow?: (d: ExecutorDriver) => ExecutorDriver) {
    setEarlyLaunchLivenessMsForTests(50);
    try {
      const { repo, fake } = setupRepo(
        [T("T1")],
        {
          tasks: {
            T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "recovered on next channel" } }],
          },
        },
        "taskTimeoutMinutes: 5\nvisibility:\n  worker: interactive\n",
      );
      const inner = new SubprocessDriver();
      let workerRuns = 0;
      let driver = idriver({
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
      });
      if (slow) driver = slow(driver);
      const s = await runDaemon(repo, { adapters: [fake], runId, driver });
      return { s, evs: Journal.open(repo, runId).read() };
    } finally {
      resetEarlyLaunchLivenessMsForTests();
    }
  }

  test("a worker pane with zero output sixty seconds after dispatch is classified as a dead channel immediately rather than waiting for the full stall window", async () => {
    // OBS-147: the old proof of "immediately" was an upper bound on real elapsed run time, and it
    // flaked the v1.78 tip-verify at 5334ms under full-suite load. "Immediately rather than the
    // full stall window" needs no stopwatch: the stall window is 5 MINUTES against a 30s test
    // budget, so completing at all means the wait was short-circuited, and the journal pins that
    // the liveness classifier — not a stall timeout or a consult — is what fired.
    const { s, evs } = await runEarlyDeadScenario("run-early-dead");
    expect(s.done).toEqual(["T1"]);
    expect(evs.some((e) => e.event === "dead-channel-failover")).toBe(true);
    expect(evs.some((e) => e.event === "channel-exclusion" && e.data.kind === "dead-channel")).toBe(true);
    expect(evs.some((e) => e.event === "consult-verdict")).toBe(false);
  }, 30_000);

  test("test: the liveness scenario that flaked release verification passes deterministically under an artificially slowed environment", async () => {
    // Every driver interaction pays a fixed injected latency — the starved-runner condition that
    // produced the 5334ms flake, made deterministic. No assert races the added latency, so the
    // scenario passes at any load; a genuine liveness regression still fails loudly: a silent
    // pane would burn the 5-minute stall window, far past the test budget, and the dead-channel
    // journal events below would never appear. 100ms is 2× the 50ms liveness window — every
    // driver call is slower than the window it must not defeat — while keeping calm-load cost
    // ~2.5s, so the 120s budget holds ~50× starvation headroom (the OBS-116/148 IPC-starvation
    // fingerprint the gate runner is prone to under concurrent full suites).
    const { s, evs } = await runEarlyDeadScenario("run-early-dead-slowed", (d) => withInjectedLatency(d, 100));
    expect(s.done).toEqual(["T1"]);
    expect(evs.some((e) => e.event === "dead-channel-failover")).toBe(true);
    expect(evs.some((e) => e.event === "channel-exclusion" && e.data.kind === "dead-channel")).toBe(true);
    expect(evs.some((e) => e.event === "consult-verdict")).toBe(false);
  }, 120_000);

  test("a worker pane that produces any output before sixty seconds elapses continues through the normal stall-window wait unaffected", async () => {
    setEarlyLaunchLivenessMsForTests(2_000);
    try {
      const { repo, fake } = setupRepo(
        [T("T1")],
        { tasks: { T1: [{ shell: "sleep 30" }] }, consult: { action: "human", notes: "stalled" } },
        "taskTimeoutMinutes: 0.02\nvisibility:\n  worker: interactive\n",
      );
      const started = Date.now();
      const inner = new SubprocessDriver();
      let workerReads = 0;
      const driver = idriver({
        slot: inner.slot.bind(inner),
        run: inner.run.bind(inner),
        waitOutput: async () => false,
        waitAgentStatus: inner.waitAgentStatus.bind(inner),
        read: (slot: Slot, lines?: number) => {
          if (slot.name.includes("-worker-")) {
            workerReads++;
            return Promise.resolve(workerReads === 1 ? "booting\n" : "");
          }
          return inner.read(slot, lines);
        },
        notify: inner.notify.bind(inner),
        close: inner.close.bind(inner),
        worktree: inner.worktree.bind(inner),
      });
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-early-skip", driver });
      expect(Date.now() - started).toBeGreaterThan(1_000);
      expect(s.human).toEqual(["T1"]);
      const wr = Journal.open(repo, "run-early-skip").read().find((e) => e.event === "worker-result");
      expect(wr?.data.cause).toBe("stall-timeout");
      expect(Journal.open(repo, "run-early-skip").read().some((e) => e.event === "dead-channel-failover")).toBe(false);
    } finally {
      resetEarlyLaunchLivenessMsForTests();
    }
  }, 30_000);
});

// v1.79 T3 / OBS-147: the OBS-143 authoring law, enforced backward over the swept suites. An
// UPPER bound asserted on a Date.now() delta races the runner's load — the 5s liveness bound
// here measured 5334ms under tip-verify load and flaked the v1.78 release. Lower bounds stay
// legal: load only grows elapsed time, so a floor the test's own scripted sleeps and configured
// windows guarantee is load-proof by construction.
describe("v1.79 T3 legacy wall-clock bound sweep (OBS-147)", () => {
  test("test: no touched suite retains an assertion across a real-time bound it does not control", () => {
    const sweptSuites = [
      new URL(import.meta.url),
      new URL("../cli/approve.test.ts", import.meta.url),
      new URL("../cli/greenness-exit.test.ts", import.meta.url),
    ];
    // The exact assert shape that flaked: an upper bound over an elapsed-time delta. The regex's
    // own escaped source cannot match itself, so this file scans clean.
    const upperBoundOnElapsed = /expect\(\s*Date\.now\(\)\s*-\s*[\w$]+\s*\)\s*\.\s*toBeLessThan/;
    for (const suite of sweptSuites) {
      expect(
        upperBoundOnElapsed.test(readFileSync(suite, "utf8")),
        `${suite.pathname} retains an upper bound on real elapsed time (OBS-143/147 class)`,
      ).toBe(false);
    }
  });
});


test("test: an interactive worker whose window expires with its trailer seen only on busy frames journals worker-result ok false cause premature-idle naming the busy marker and never ok true with the narration sentence as summary, so the capture's summary ending so I will add it journaling as ok true fails", async () => {
  const capture = readFileSync(new URL("../fixtures/opencode/premature-idle-T4-a0.out", import.meta.url), "utf8").replaceAll("af7c190b", "<NONCE>");
  const { repo, fake } = setupRepo([T("T1")], {
    tasks: { T1: [{ shell: "true", result: { ok: true, summary: "trigger trailer wait" } }] },
    consult: { action: "human", notes: "busy trailer" },
  }, "taskTimeoutMinutes: 0.02\n");
  await runDaemon(repo, { adapters: [fake], runId: "run-busy-trailer", driver: stagedInteractiveDriver(repo, "run-busy-trailer", "T1", [capture]) });
  const rows = Journal.open(repo, "run-busy-trailer").read().filter((row) => row.event === "worker-result");
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row.data.ok).toBe(false);
    expect(row.data.finished).toBe(false);
    expect(row.data.cause).toBe("premature-idle");
    expect(row.data.summary).toContain("unchecked TODO");
    expect(row.data.summary).toContain("in-flight tool");
    expect(row.data.summary).toContain("spinner");
    expect(row.data.summary).not.toContain("so I will add it");
  }
});

test("interactive capture waits through busy frames and two clear trailer samples", async () => {
  const capture = readFileSync(new URL("../fixtures/opencode/premature-idle-T4-a0.out", import.meta.url), "utf8").replaceAll("af7c190b", "<NONCE>");
  const idle = capture.split("\n").filter((line) => !line.includes("☐") && !line.includes("⎋ Search") && !line.includes("⠏")).join("\n").replace("so I will add it.", "and added it.");
  const { repo, fake } = setupRepo([T("T1")], { tasks: { T1: [{ shell: `echo done > done.txt && ${COMMIT} done`, result: { ok: true, summary: "trigger trailer wait" } }] } });
  await runDaemon(repo, { adapters: [fake], runId: "run-busy-cleared", driver: stagedInteractiveDriver(repo, "run-busy-cleared", "T1", [capture, capture, idle, idle]) });
  const row = Journal.open(repo, "run-busy-cleared").read().find((event) => event.event === "worker-result");
  expect(row?.data.ok).toBe(true);
  expect(row?.data.finished).toBe(true);
  expect(row?.data.summary).toContain("and added it.");
});

// Queue row 233 (D-2130): each small-window fixture owns its deadline seam.
afterEach(resetAttemptHardTimeoutMsForTests);
