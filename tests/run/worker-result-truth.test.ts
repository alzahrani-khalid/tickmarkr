import { setAttemptHardTimeoutMsForTests, resetAttemptHardTimeoutMsForTests } from "../../src/run/daemon.js";
import { execSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { parseQwenResult } from "../../src/adapters/qwen.js";
import { trailerPattern } from "../../src/adapters/prompt.js";
import { setStartupBannersForTests } from "../../src/adapters/startup-banners.js";
import { shq, type Assignment, type Invocation, type WorkerResult } from "../../src/adapters/types.js";
import type { Task } from "../../src/graph/schema.js";
import { MAX_BUF, SubprocessDriver } from "../../src/drivers/subprocess.js";
import { formatOwnedName, type ExecutorDriver, type Slot, type SlotOpts } from "../../src/drivers/types.js";
import {
  EARLY_LAUNCH_LIVENESS_MS,
  resetWorkerStartupWindowMsForTests,
  runDaemon,
  setWorkerStartupWindowMsForTests,
  WORKER_STARTUP_WINDOW_MS,
} from "../../src/run/daemon.js";
import { Journal, WORKER_RESULT_CAUSES } from "../../src/run/journal.js";
import { processLivenessHost } from "../../src/run/process-liveness.js";
import { PANE_READ_ROWS, resetHarvestCpuFlatMsForTests, setHarvestCpuFlatMsForTests, WorkerTreeCpuAccountant } from "../../src/run/stall.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

interface EnvelopeStep {
  shell: string;
  result?: { ok: boolean; summary: string; deviations?: string[] };
  failure?: string;
  prefixBytes?: number;
}

/** A fake execution surface with qwen's real encoded-result contract. */
class EnvelopeFake extends FakeAdapter {
  private workerAttempt = 0;

  constructor(scriptPath: string, private readonly steps: EnvelopeStep[]) {
    super(scriptPath);
  }

  override invoke(_task: Task, _cwd: string, _assignment: Assignment, ctx: { promptFile: string }): Invocation {
    const step = this.steps[Math.min(this.workerAttempt++, this.steps.length - 1)]!;
    const nonce = /TICKMARKR_RESULT_([0-9a-z]+)/.exec(readFileSync(ctx.promptFile, "utf8"))?.[1] ?? "";
    const events = step.failure === undefined
      ? [
          {
            type: "assistant",
            message: {
              content: [{
                type: "text",
                text: `TICKMARKR_RESULT_${nonce} ${JSON.stringify({ deviations: [], ...step.result })}`,
              }],
            },
          },
          { type: "result", subtype: "success", is_error: false },
        ]
      : [{
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          error: { message: step.failure },
        }];
    const prefix = step.prefixBytes
      ? `node -e ${shq(`process.stdout.write("x".repeat(${step.prefixBytes}) + "\\n")`)}; `
      : "";
    return { command: `${step.shell}; ${prefix}printf '%s\\n' ${shq(JSON.stringify(events))}` };
  }

  override parse(output: string, nonce: string): WorkerResult {
    return parseQwenResult(output, nonce);
  }
}

function wrappedDriver(
  inner: SubprocessDriver,
  overrides: Partial<ExecutorDriver> = {},
): ExecutorDriver {
  return {
    id: "worker-result-truth",
    interactive: false,
    slot: inner.slot.bind(inner),
    run: inner.run.bind(inner),
    waitOutput: inner.waitOutput.bind(inner),
    waitAgentStatus: inner.waitAgentStatus.bind(inner),
    status: inner.status.bind(inner),
    read: inner.read.bind(inner),
    notify: inner.notify.bind(inner),
    close: inner.close.bind(inner),
    worktree: inner.worktree.bind(inner),
    ...overrides,
  };
}

afterEach(() => resetWorkerStartupWindowMsForTests());

test("test: a worker whose trailer arrives inside a JSON envelope the adapter decodes journals worker-result finished true with no cause and no harvest row and names the on-disk stream file in its stream field whereas a daemon that waits on the raw stream alone narrates no-trailer beside a parsed trailer", async () => {
  const { repo, scriptPath } = setupRepo([T("T1")], { tasks: {} }, "visibility:\n  worker: print\n");
  const adapter = new EnvelopeFake(scriptPath, [{
    shell: `echo decoded > decoded.txt && ${COMMIT} decoded`,
    result: { ok: true, summary: "decoded from envelope" },
    prefixBytes: MAX_BUF + 4_096,
  }]);
  const inner = new SubprocessDriver();
  const readDepths: number[] = [];
  const driver = wrappedDriver(inner, {
    read(slot, lines) {
      readDepths.push(lines);
      return inner.read(slot, lines);
    },
  });

  const summary = await runDaemon(repo, { approvalWindowMs: 1, adapters: [adapter], runId: "run-envelope-finished", driver });
  expect(summary.done).toEqual(["T1"]);
  const events = Journal.open(repo, "run-envelope-finished").read();
  const result = events.find((event) => event.event === "worker-result")!;
  expect(result.data).toMatchObject({ ok: true, finished: true, summary: "decoded from envelope", stream: "prompts/T1-a0.out" });
  expect(result.data.cause).toBeUndefined();
  expect(events.filter((event) => event.event === "worker-result-harvested")).toEqual([]);

  const streamPath = join(Journal.open(repo, "run-envelope-finished").dir, String(result.data.stream));
  expect(existsSync(streamPath)).toBe(true);
  expect(statSync(streamPath).size).toBeLessThanOrEqual(MAX_BUF);
  const stream = readFileSync(streamPath, "utf8");
  expect(parseQwenResult(stream, /TICKMARKR_RESULT_([0-9a-z]+)/.exec(stream)?.[1] ?? "").ok).toBe(true);
  expect(new RegExp(trailerPattern(/TICKMARKR_RESULT_([0-9a-z]+)/.exec(stream)?.[1] ?? "")).test(stream)).toBe(false);
  expect(JSON.stringify(events)).not.toContain("transcript");
  expect(Math.max(...readDepths)).toBe(PANE_READ_ROWS);

  // The persisted/parsed capture is wider than the classifier tail. A provider phrase outside the
  // latter must remain evidence on disk without rerouting a committed no-trailer harvest.
  const scoped = setupRepo([T("T1")], { tasks: { T1: [{
    shell: `node -e ${shq('console.log("Unable to reach the model provider"); for (let i = 0; i < 600; i++) console.log(`ordinary line ${i}`)')} && echo scoped > scoped.txt && ${COMMIT} scoped`,
  }] } }, "visibility:\n  worker: print\n");
  const scopedSummary = await runDaemon(scoped.repo, { approvalWindowMs: 1, adapters: [scoped.fake], runId: "run-bounded-classifiers" });
  expect(scopedSummary.done).toEqual(["T1"]);
  const scopedEvents = Journal.open(scoped.repo, "run-bounded-classifiers").read();
  expect(scopedEvents.some((event) => event.event === "provider-death-requeue")).toBe(false);
  expect(scopedEvents.some((event) => event.event === "dead-channel-failover")).toBe(false);
}, 30_000);

test("test: a worker whose envelope decodes to a no-auth API failure journals worker-result cause startup-failure and reroutes without a repair charge while the recovered attempt merges whereas a daemon that reads only its own banner detector journals clean-exit-no-trailer", async () => {
  const { repo, scriptPath } = setupRepo([T("T1")], { tasks: {} }, "visibility:\n  worker: print\n");
  const adapter = new EnvelopeFake(scriptPath, [
    { shell: "true", failure: "No auth type is selected. Configure an auth type before non-interactive use." },
    { shell: `echo recovered > recovered.txt && ${COMMIT} recovered`, result: { ok: true, summary: "recovered" } },
  ]);

  const summary = await runDaemon(repo, { approvalWindowMs: 1, adapters: [adapter], runId: "run-envelope-auth" });
  expect(summary.done).toEqual(["T1"]);
  const journal = Journal.open(repo, "run-envelope-auth");
  const events = journal.read();
  const results = events.filter((event) => event.event === "worker-result");
  expect(results[0]!.data).toMatchObject({ ok: false, finished: false, cause: "startup-failure", stream: "prompts/T1-a0.out" });
  expect(results[1]!.data).toMatchObject({ ok: true, finished: true, summary: "recovered", stream: "prompts/T1-a1.out" });
  expect(existsSync(join(journal.dir, "prompts/T1-a0.out"))).toBe(true);
  expect(existsSync(join(journal.dir, "prompts/T1-a1.out"))).toBe(true);
  expect(events.filter((event) => event.event === "task-dispatch").map((event) => event.data.attempt)).toEqual([0, 0]);
  expect(events.filter((event) => event.event === "repair-attempt" || event.event === "escalation" || event.event === "consult-verdict")).toEqual([]);
  expect(journal.readTelemetry().find((row) => row.taskId === "T1")?.attempts).toBe(1);
  expect(events.some((event) => event.event === "merge" && event.taskId === "T1")).toBe(true);
}, 30_000);

test("test: a stall-timeout harvest reaps the still-running worker before it reads the tree so a commit the worker would have made two seconds later never lands and the journal carries one worker-reaped-before-harvest row and no tip-moved row whereas a harvest that reads the tree with the worker alive fails", async () => {
  setAttemptHardTimeoutMsForTests(60_000); // Queue row 233 (D-2130): isolate inactivity from the hard deadline.
  const { repo, fake } = setupRepo(
    [T("T1")],
    { tasks: { T1: [{ shell: `echo first > late.txt && ${COMMIT} first && sleep 2 && echo late >> late.txt && ${COMMIT} late` }] } },
    "taskTimeoutMinutes: 0.01\nvisibility:\n  worker: print\n",
  );
  const inner = new SubprocessDriver();
  const driver = wrappedDriver(inner);

  // Row 364; D-2185 add.3: this harvest case requires measurable silence, not a liveness hold.
  const start = vi.spyOn(WorkerTreeCpuAccountant.prototype, "start").mockResolvedValue();
  const stop = vi.spyOn(WorkerTreeCpuAccountant.prototype, "stop").mockResolvedValue();
  const cpu = vi.spyOn(WorkerTreeCpuAccountant.prototype, "read").mockReturnValue({ cpu: { ms: 0, resolutionMs: 10 }, gaps: 0 });
  const connection = vi.spyOn(processLivenessHost, "connection").mockResolvedValue("none");
  setHarvestCpuFlatMsForTests(0);
  try {
    const summary = await runDaemon(repo, { approvalWindowMs: 1, adapters: [fake], runId: "run-reap-before-harvest", driver });
    expect(summary.done).toEqual(["T1"]);
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    expect(execSync(`git show ${shq(summary.branch)}:late.txt`, { cwd: repo, encoding: "utf8" })).toBe("first\n");
    const events = Journal.open(repo, "run-reap-before-harvest").read();
    expect(events.find((event) => event.event === "worker-result")?.data.cause).toBe("stall-timeout");
    expect(events.filter((event) => event.event === "worker-stall-held")).toEqual([]);
    const reaped = events.filter((event) => event.event === "worker-reaped-before-harvest");
    expect(reaped).toHaveLength(1);
    expect(events.filter((event) => event.event === "tip-moved")).toEqual([]);
    expect(events.findIndex((event) => event.event === "worker-reaped-before-harvest"))
      .toBeLessThan(events.findIndex((event) => event.event === "worker-result-harvested"));
  } finally {
    start.mockRestore(); stop.mockRestore(); cpu.mockRestore(); connection.mockRestore(); resetHarvestCpuFlatMsForTests();
  }
}, 30_000);

test("test: a worker whose driver cannot stop it at harvest parks stall naming the failure instead of gating a moving tip and a task's second dispatch sweeps its first attempt's pane before the new worker launches whereas a daemon that gates the unstopped tree or leaves the superseded pane until task-done fails", async () => {
  setAttemptHardTimeoutMsForTests(60_000); // Queue row 233 (D-2130): isolate inactivity from the hard deadline.
  const stuck = setupRepo(
    [T("T1")],
    { tasks: { T1: [{ shell: `echo first > partial.txt && ${COMMIT} partial && sleep 30` }] } },
    "taskTimeoutMinutes: 0.005\nvisibility:\n  worker: print\n",
  );
  const stuckInner = new SubprocessDriver();
  const stuckSlots: Slot[] = [];
  const stuckDriver = wrappedDriver(stuckInner, {
    async slot(cwd: string, name: string, opts?: SlotOpts) {
      const slot = await stuckInner.slot(cwd, name, opts);
      stuckSlots.push(slot);
      return slot;
    },
    async close(slot: Slot) {
      if (slot.name.includes("-worker-")) throw new Error("driver refused to stop worker");
      return stuckInner.close(slot);
    },
  });
  try {
    const summary = await runDaemon(stuck.repo, { approvalWindowMs: 1, adapters: [stuck.fake], runId: "run-unstoppable-harvest", driver: stuckDriver });
    expect(summary.human).toEqual(["T1"]);
    const events = Journal.open(stuck.repo, "run-unstoppable-harvest").read();
    expect(events.find((event) => event.event === "task-human")?.data).toMatchObject({ kind: "stall" });
    expect(String(events.find((event) => event.event === "task-human")?.data.reason)).toContain("driver refused to stop worker");
    expect(events.some((event) => event.event === "phase-start" && event.data.phase === "gates")).toBe(false);
    expect(events.some((event) => event.event === "tip-moved")).toBe(false);
  } finally {
    for (const slot of stuckSlots) await stuckInner.close(slot);
  }

  const retry = setupRepo([T("T1")], { tasks: { T1: [
    { shell: "true", result: { ok: true, summary: "claimed without a commit" } },
    { shell: `echo fixed > fixed.txt && ${COMMIT} fixed`, result: { ok: true, summary: "fixed" } },
  ] } });
  const retryInner = new SubprocessDriver();
  const operations: string[] = [];
  const retryDriver = wrappedDriver(retryInner, {
    async slot(cwd: string, name: string, opts?: SlotOpts) {
      const slot = await retryInner.slot(cwd, name, opts);
      operations.push(`slot:${opts?.owned ? formatOwnedName(opts.owned) : name}`);
      return slot;
    },
    async close(slot: Slot) {
      operations.push(`close:${slot.name}`);
      return retryInner.close(slot);
    },
  });
  const retried = await runDaemon(retry.repo, { approvalWindowMs: 1, adapters: [retry.fake], runId: "run-sweep-before-redispatch", driver: retryDriver });
  expect(retried.done).toEqual(["T1"]);
  const closeFirst = operations.findIndex((operation) => operation.startsWith("close:") && operation.includes("-a0-"));
  const launchSecond = operations.findIndex((operation) => operation.startsWith("slot:") && operation.includes(":1:run-sweep-before-redispatch"));
  expect(closeFirst).toBeGreaterThanOrEqual(0);
  expect(launchSecond).toBeGreaterThanOrEqual(0);
  expect(closeFirst).toBeLessThan(launchSecond);
}, 30_000);

test("test: a model-not-found banner that first appears after the startup window concludes nothing while the same banner inside the window concludes startup-failure within one poll and the worker-result causes vocabulary lists startup-failure and hard-timeout beside the prior causes whereas a detector that reads every slice or a vocabulary without the word fails", async () => {
  setWorkerStartupWindowMsForTests(100);
  const late = setupRepo(
    [T("T1")],
    { tasks: { T1: [{
      shell: `echo working; sleep 0.3; echo 'model-not-found appears in a late diagnostic'; sleep 0.3; echo late-ok > late-ok.txt && ${COMMIT} late`,
      result: { ok: true, summary: "late banner was ordinary output" },
    }] } },
    "taskTimeoutMinutes: 0.05\nvisibility:\n  worker: print\n",
  );
  setStartupBannersForTests(late.fake, [/^model-not-found appears in a late diagnostic$/]);
  const lateInner = new SubprocessDriver();
  const lateDriver = wrappedDriver(lateInner, {
    waitOutput: (slot, pattern, timeoutMs, opts) => lateInner.waitOutput(slot, pattern, Math.min(timeoutMs, 50), opts),
  });
  const lateSummary = await runDaemon(late.repo, { approvalWindowMs: 1, adapters: [late.fake], runId: "run-late-startup-banner", driver: lateDriver });
  expect(lateSummary.done).toEqual(["T1"]);
  const lateEvents = Journal.open(late.repo, "run-late-startup-banner").read();
  expect(lateEvents.find((event) => event.event === "worker-result")?.data.cause).toBeUndefined();
  expect(lateEvents.some((event) => event.event === "dead-channel-failover")).toBe(false);

  setWorkerStartupWindowMsForTests(500);
  const early = setupRepo(
    [T("T1")],
    { tasks: { T1: [
      { shell: "echo 'requested model deployment was not found (404)'; sleep 30" },
      { shell: `echo early-ok > early-ok.txt && ${COMMIT} early`, result: { ok: true, summary: "recovered" } },
    ] } },
    "taskTimeoutMinutes: 0.05\nvisibility:\n  worker: print\n",
  );
  setStartupBannersForTests(early.fake, [/^requested model deployment was not found \(404\)$/]);
  const earlyInner = new SubprocessDriver();
  // Queue row 466: the bound is on what happens once the banner is on the screen. Counting every poll from launch
  // made the worker's own start-up time (a slow runner, the key seal's proof before the command) part of a 50 ms bound.
  let pollsAfterBanner = 0;
  let firstAttemptActive = true;
  let firstLaunch = true;
  const earlyDriver = wrappedDriver(earlyInner, {
    async run(slot, command) {
      // Prompt/slot/readiness work may outlast a short test window before the worker launches.
      if (firstLaunch && slot.name.includes("-worker-")) {
        firstLaunch = false;
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
      return earlyInner.run(slot, command);
    },
    waitOutput: async (slot, pattern, timeoutMs, opts) => {
      if (firstAttemptActive && slot.name.includes("-worker-")
        && (await earlyInner.read(slot, 50)).includes("requested model deployment was not found")) pollsAfterBanner++;
      return earlyInner.waitOutput(slot, pattern, Math.min(timeoutMs, 50), opts);
    },
    close: async (slot) => {
      if (slot.name.includes("-worker-")) firstAttemptActive = false;
      return earlyInner.close(slot);
    },
  });
  const earlySummary = await runDaemon(early.repo, { approvalWindowMs: 1, adapters: [early.fake], runId: "run-early-startup-banner", driver: earlyDriver });
  expect(earlySummary.done).toEqual(["T1"]);
  expect(pollsAfterBanner).toBeLessThanOrEqual(1);
  expect(Journal.open(early.repo, "run-early-startup-banner").read()
    .find((event) => event.event === "worker-result")?.data.cause).toBe("startup-failure");
  expect(WORKER_STARTUP_WINDOW_MS).toBeGreaterThanOrEqual(EARLY_LAUNCH_LIVENESS_MS);
  expect(WORKER_RESULT_CAUSES).toEqual([
    "provider-death", "dead-channel", "stall-timeout", "hard-timeout", "malformed-trailer", "clean-exit-no-trailer", "startup-failure",
  ]);
}, 30_000);

test("test: a pane whose first tool output echoes model-not-found twenty seconds of fixture time after launch is not reaped and the attempt harvests normally, the same phrase in the banner rows before the input box is reaped as startup-failure within one poll, and the reaped row names the matched bytes, their offset and the row they came from, so a detector that reads tool output or a reap with no evidence fails", async () => {
  const { StartupFailureDetector } = await import("../../src/run/daemon.js");
  const realNow = Date.now.bind(Date);
  let elapsed = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + elapsed);
  const declaration = { id: "fake", inputBox: { fingerprint: "> ready", match: (text: string) => text.includes("> ready") }, harnessBannerRows: ["harness model-not-found example"] };
  const forms = [/^model-not-found$/, /(?<=^Error: )model-not-found$/, /^harness model-not-found example$/];
  setStartupBannersForTests(declaration, forms);
  try {
    for (const early of [false, true]) {
      elapsed = 0;
      const fixture = setupRepo([T("T1")], { tasks: { T1: early ? [
        { shell: "true" },
        { shell: `echo recovered > recovered.txt && ${COMMIT} recovered`, result: { ok: true, summary: "recovered" } },
      ] : [{ shell: `echo normal > normal.txt && ${COMMIT} normal`, result: { ok: true, summary: "normal" } }] } }, "visibility:\n  worker: print\n");
      Object.assign(fixture.fake, declaration);
      setStartupBannersForTests(fixture.fake, forms);
      const inner = new SubprocessDriver();
      let first = true, reads = 0, polls = 0;
      const banner = "λ welcome\nError: model-not-found\n> ready\n";
      const driver = wrappedDriver(inner, {
        async run(slot, command) { if (!(early && first)) await inner.run(slot, command); },
        async read(slot, lines) {
          if (first && reads++ === 0) {
            elapsed = 20_000;
            return early ? banner : 'tool-output: shell\nError: model-not-found\n> ready\n';
          }
          return inner.read(slot, lines);
        },
        async waitOutput(slot, pattern, ms, opts) { if (first) polls++; return inner.waitOutput(slot, pattern, ms, opts); },
        async close(slot) { first = false; await inner.close(slot); },
      });
      const id = `run-startup-seat-${early}`;
      const summary = await runDaemon(fixture.repo, { adapters: [fixture.fake], driver, runId: id });
      expect(summary.done).toEqual(["T1"]);
      const events = Journal.open(fixture.repo, id).read();
      const reap = events.find(row => row.event === "worker-reaped-before-harvest");
      if (early) {
        expect(polls).toBeLessThanOrEqual(1);
        expect(reap?.data).toMatchObject({ cause: "startup-failure", evidence: {
          matchedBytes: "model-not-found", offset: Buffer.byteLength("λ welcome\nError: "), row: "Error: model-not-found", rowNumber: 2,
        } });
      } else {
        expect(reap).toBeUndefined();
        expect(events.find(row => row.event === "worker-result")?.data).toMatchObject({ ok: true });
      }
    }
    const detector = new StartupFailureDetector(declaration);
    const start = Date.now();
    expect(detector.sample('harness model-not-found example\ntool-call: read\nmodel-not-found', start)).toBeUndefined();
    expect(detector.sample('model-not-found', start)).toBeUndefined(); // a later scrolled pane cannot reopen startup
    const input = new StartupFailureDetector(declaration);
    expect(input.sample('> ready\nmodel-not-found', start)).toBeUndefined();
    const { codex } = await import("../../src/adapters/codex.js");
    expect(new StartupFailureDetector(codex).sample('› inspect model-not-found\n  gpt-5.6-sol · high\n', start)).toBeUndefined();
    expect(new StartupFailureDetector(codex).sample('\u001b[32m• Explored\u001b[0m\nmodel-not-found', start)).toBeUndefined();
    const scrolled = new StartupFailureDetector(declaration);
    expect(scrolled.sample('source row\n'.repeat(500) + 'model-not-found', start)).toBeUndefined();
    expect(scrolled.sample('model-not-found', start)).toBeUndefined();
  } finally { clock.mockRestore(); }
}, 30_000);

// Queue row 233 (D-2130): each small-window fixture owns its deadline seam.
afterEach(resetAttemptHardTimeoutMsForTests);
