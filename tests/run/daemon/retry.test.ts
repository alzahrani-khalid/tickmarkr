import { LOCAL_RUN, seedEngagement } from "../../helpers/local-run.js";
import { afterEach } from "vitest";
import { setAttemptHardTimeoutMsForTests, resetAttemptHardTimeoutMsForTests } from "../../../src/run/daemon.js";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../../src/adapters/fake.js";
import { kimiSessionId } from "../../../src/adapters/kimi.js";
import { shq } from "../../../src/adapters/types.js";
import { deriveRunDecisions } from "../../../src/tui/cockpit/decision-actions.js";
import { approve } from "../../../src/cli/commands/approve.js";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import { type ExecutorDriver, type Slot } from "../../../src/drivers/types.js";
import { extractPromptNonce } from "../../../src/gates/llm.js";
import { graphDefinitionHash, loadGraph, saveGraph, tickmarkrDir } from "../../../src/graph/graph.js";
import { validateGraph } from "../../../src/graph/schema.js";
import * as gateRunner from "../../../src/gates/run-gates.js";
import { runDaemon } from "../../../src/run/daemon.js";
import { parkDefinition } from "../../../src/run/split-release.js";
import * as merge from "../../../src/run/merge.js";
import { gitHead, sanitizeBranch, shOk, worktreePath, WORKTREES_DIR } from "../../../src/run/git.js";
import { activeRetryBan, deferredReviewFindings, GATE_FINGERPRINT_CAP, journaledFailureBrief, Journal, normalizeGateFailure, GATE_SATISFIED_RELEASE, outstandingConsultGuidance, outstandingReviewFindings, pendingRepairFindings, recordedTaskFailureKind, REVIEW_UPHELD_RELEASE, structuredFindings, UNIDENTIFIED, upheldFeedbackByTask, type JournalEvent, type StructuredFinding } from "../../../src/run/journal.js";
import { COMMIT, authedModels, makeTestTempDir, setupRepo, T } from "../../helpers/tmprepo.js";
import { sameBasePair } from "../../helpers/worker-barrier.js";

/** 2.8.1 T2: a sibling lands the way the daemon publishes — update-ref --no-deref from E plus a merge row with from. */
async function landSibling(repo: string, runId: string, files: Record<string, string>): Promise<string> {
  const branch = `tickmarkr/${runId}`;
  const from = (await shOk(`git rev-parse ${shq(`refs/heads/${branch}`)}`, repo)).trim();
  const dir = join(makeTestTempDir("tickmarkr-sibling-"), "wt");
  await shOk(`git worktree add -q --detach ${shq(dir)} ${from}`, repo);
  for (const [path, body] of Object.entries(files)) writeFileSync(join(dir, path), body);
  await shOk(`${COMMIT} sibling`, dir);
  const landed = (await shOk("git rev-parse HEAD", dir)).trim();
  await shOk(`git worktree remove --force ${shq(dir)}`, repo);
  await shOk(`git update-ref --no-deref ${shq(`refs/heads/${branch}`)} ${landed} ${from}`, repo);
  Journal.open(repo, runId).append("merge", "T0", { branch: `${branch}--T0`, commit: landed, from });
  return landed;
}


/**
 * A FakeAdapter wearing another adapter's id and vendor, so a fixture fleet can carry a second vendor
 * without a second script format. One definition, three call sites (it was copied three times).
 *
 * NONCE (OBS-186 collateral): llm.ts binds a scripted fake verdict to the call nonce only when
 * `adapter.id === "fake"` (augmentFakeVerdictOutput) — and a renamed fake is a different adapter to
 * that guard, so its review verdict arrived UNBOUND and every gate reaching it failed closed on
 * cause `no-verdict`. Path-keyed participation is what routes real reviews here for the first time.
 * The fix is the FIXTURE's, not the check's: this adapter emits its own VERDICT_NONCE-bound copy,
 * exactly as a real reviewer CLI does. Widening llm.ts's guard to `instanceof FakeAdapter` was
 * measured and turns tests/gates/review-retry.test.ts red — that suite uses the same rename to
 * produce a nonce-less verdict ON PURPOSE. Review only: a judge verdict served this way would miss
 * the per-criterion evidence injectFakeEvidence adds, and no fixture routes a judge to a NamedFake.
 */
class NamedFake extends FakeAdapter {
  constructor(private sp: string, public id: string, private models: string[], public vendor: string, private ch: "sub" | "api") {
    super(sp);
  }
  async probe() {
    return { installed: true, authed: true, version: "fake", models: this.models, modelAuth: authedModels(this.models) };
  }
  channels() {
    return this.models.map((model) => ({
      adapter: this.id, vendor: this.vendor, model, channel: this.ch, tier: "frontier" as const,
    }));
  }
  headlessCommand(promptFile: string, model: string): string {
    const base = super.headlessCommand(promptFile, model);
    const prompt = readFileSync(promptFile, "utf8");
    const nonce = extractPromptNonce(prompt);
    if (!nonce || !/TICKMARKR-REVIEW/.test(prompt)) return base;
    const scripted = (JSON.parse(readFileSync(this.sp, "utf8")) as { review?: unknown }).review;
    if (!scripted || typeof scripted !== "object") return base;
    return `${base}; echo ${shq(JSON.stringify({ ...scripted, nonce }))}`;
  }
}


// These lifecycle fixtures explicitly keep or close every material the review prompt carries.
// Keep this responder local: malformed-verdict tests must still be able to omit closure fields.
function closingReview(fake: FakeAdapter, scriptPath: string, disposition: "resolved" | "reraised"): FakeAdapter {
  const headless = fake.headlessCommand.bind(fake);
  fake.headlessCommand = (promptFile, model) => {
    const prompt = readFileSync(promptFile, "utf8");
    if (!prompt.startsWith("TICKMARKR-REVIEW")) return headless(promptFile, model);
    const prior = prompt.match(/## Prior materials this attempt must close\n([\s\S]*?)\n## Diff/)?.[1] ?? "";
    const fingerprints = [...prior.matchAll(/^Fingerprint: (.+)$/gm)].map((match) => match[1]);
    const { review } = JSON.parse(readFileSync(scriptPath, "utf8"));
    return `printf '%s\\n' ${shq(JSON.stringify({
      ...review, nonce: extractPromptNonce(prompt), resolved: [], reraised: [], [disposition]: fingerprints,
    }))}`;
  };
  return fake;
}


const addGateScripts = (repo: string, testCmd: string) => {
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: testCmd } }));
};


const runWorktreeDirs = (repo: string, branch: string): string[] => {
  const root = join(tickmarkrDir(repo), WORKTREES_DIR);
  if (!existsSync(root)) return [];
  const prefix = sanitizeBranch(branch);
  return readdirSync(root).filter((d) => d === prefix || d.startsWith(`${prefix}--`)).sort();
};


const removalFor = (events: JournalEvent[], task: string) => events.find((e) => e.event === "worktree-removed" && e.data.task === task);

const interactiveDriver = () => {
  const inner = new SubprocessDriver();
  return {
    id: "interactive-test",
    interactive: true,
    status: inner.status.bind(inner),
    slot: inner.slot.bind(inner),
    run: inner.run.bind(inner),
    waitOutput: inner.waitOutput.bind(inner),
    waitAgentStatus: inner.waitAgentStatus.bind(inner),
    read: inner.read.bind(inner),
    notify: inner.notify.bind(inner),
    close: inner.close.bind(inner),
    worktree: inner.worktree.bind(inner),
  };
};


// v1.23 T2: context sampling piggybacks on interactive poll seams; threshold → one journal + one notify.
describe("v1.23 context-sample (fake adapter, zero tokens)", () => {
  test("crossing the threshold journals one context-sample and notifies once per attempt (no spam)", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo hi > a.txt && ${COMMIT} a`, result: { ok: true, summary: "done" } }] } },
      "contextWarnTokens: 1000\n",
    );
    // High context every sample; proves the once-per-attempt latch (not "notify every poll").
    fake.contextUsage = () => ({ tokens: 50_000 });
    const inner = new SubprocessDriver();
    const notified: string[] = [];
    let polls = 0;
    const driver = {
      id: "interactive-ctx",
      interactive: true,
      status: async () => "unknown",
      slot: inner.slot.bind(inner),
      run: inner.run.bind(inner),
      // Force ≥3 poll slices while context stays high, then accept the real trailer wait.
      async waitOutput(slot: { id: string; name: string; cwd: string }, pattern: string, timeoutMs: number, opts?: { regex?: boolean }) {
        polls++;
        if (polls < 3) return false;
        return inner.waitOutput(slot, pattern, timeoutMs, opts);
      },
      waitAgentStatus: inner.waitAgentStatus.bind(inner),
      // Keep both transport and pane completion hidden until all context samples ran.
      read: (slot: { id: string; name: string; cwd: string }, lines?: number) =>
        polls < 3 && slot.name.includes("-worker-") ? Promise.resolve("working") : inner.read(slot, lines),
      async notify(msg: string, opts?: { sound?: string }) {
        notified.push(msg);
        return inner.notify(msg, opts);
      },
      close: inner.close.bind(inner),
      worktree: inner.worktree.bind(inner),
    };
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-ctx-once", driver });
    expect(s.done).toEqual(["T1"]);
    expect(polls).toBeGreaterThanOrEqual(3); // multiple samples attempted
    const samples = Journal.open(repo, "run-ctx-once").read().filter((e) => e.event === "context-sample");
    expect(samples).toHaveLength(1); // one journal event per attempt
    expect(samples[0]!.data.tokens).toBe(50_000);
    expect(samples[0]!.data.threshold).toBe(1000);
    const ctxNotifies = notified.filter((m) => /context .*tokens/.test(m));
    expect(ctxNotifies).toHaveLength(1); // one notify — no spam while high
  }, 30_000);

  test("old journals without context-sample events still resume (replay compatibility)", async () => {
    // Resume path must tolerate pre-v1.23 journals: no context-sample events, no schema migration.
    const { repo, fake } = setupRepo(
      [T("T1"), T("T2", { deps: ["T1"] })],
      { tasks: {
        T1: [{ shell: "echo SHOULD-NOT-RUN && exit 1", result: { ok: false, summary: "must not run" } }],
        T2: [{ shell: `echo two > t2.txt && ${COMMIT} t2`, result: { ok: true, summary: "t2" } }],
      } },
    );
    const j = Journal.create(repo, "run-ctx-resume");
    const baseRef = await gitHead(repo);
    j.append("run-start", undefined, { baseRef, commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
    j.append("task-dispatch", "T1", { assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" }, attempt: 0 });
    j.append("task-done", "T1", { attempts: 1 });
    // Explicitly NO context-sample events — the pre-v1.23 shape.
    writeFileSync(join(j.dir, "baseline.json"), JSON.stringify({ commands: {} }));
    // replayStatuses/replayResumeState ignore absent retryMode; old journals need no migration.
    expect(j.replayStatuses().get("T1")).toBe("done");
    expect(j.replayResumeState().get("T1")).toMatchObject({ attempts: 1, tried: ["fake:fake-1"] });
    expect(j.read().find((e) => e.event === "task-dispatch")!.data.retryMode).toBeUndefined();
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-ctx-resume", resume: true });
    expect(s.done).toContain("T2");
    expect(s.done).toContain("T1");
    // Resume must not invent context-sample events for the already-done task.
    const samples = Journal.open(repo, "run-ctx-resume").read().filter((e) => e.event === "context-sample" && e.taskId === "T1");
    expect(samples).toHaveLength(0);
  });
});


// v1.23 T3: over-threshold context on a failed/timed-out attempt ⇒ fresh-session retry + session-reset journal.
// Decision is retry-boundary only (never mid-attempt kill). Unknown/below ⇒ no event (byte-identical).
describe("v1.23 session hygiene on retry (fake adapter, zero tokens)", () => {
  test("under-threshold same-channel gate retry resumes with failure feedback", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [
        { shell: "true", result: { ok: true, summary: "nothing" } },
        { shell: `echo ok > a.txt && ${COMMIT} a`, result: { ok: true, summary: "resumed ok" } },
      ] } },
      "contextWarnTokens: 1000\n",
    );
    fake.contextUsage = () => ({ tokens: 500 });
    const originalResume = fake.resumeCommand.bind(fake);
    const resumes: { sessionId: string; prompt: string }[] = [];
    fake.resumeCommand = (sessionId, promptFile, model) => {
      resumes.push({ sessionId, prompt: readFileSync(promptFile, "utf8") });
      return originalResume(sessionId, promptFile, model);
    };
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-sess-resume", driver: interactiveDriver() });

    expect(s.done).toEqual(["T1"]);
    expect(resumes).toHaveLength(1);
    expect(resumes[0]!.sessionId).toContain("-a0-");
    expect(resumes[0]!.prompt).toContain("Previous attempt failed gates");
    expect(resumes[0]!.prompt).toContain("evidence:");
    const dispatches = Journal.open(repo, "run-sess-resume").read().filter((e) => e.event === "task-dispatch");
    expect(dispatches.map((e) => e.data.retryMode)).toEqual(["fresh", "resume"]);
    expect(Journal.open(repo, "run-sess-resume").readTelemetry().find((r) => r.taskId === "T1")!.retryMode).toBe("resume");
  }, 30_000);

  test("over-threshold prior attempt dispatches fresh and journals session-reset with token count", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [
        // attempt 0: finishes (trailer) but commits nothing → evidence gate fails → ladder retry
        { shell: "true", result: { ok: true, summary: "bloated nothing" } },
        { shell: `echo ok > a.txt && ${COMMIT} a`, result: { ok: true, summary: "fresh retry" } },
      ] } },
      "contextWarnTokens: 1000\n",
    );
    fake.contextUsage = () => ({ tokens: 50_000 });
    const originalResume = fake.resumeCommand.bind(fake);
    const resumed: string[] = [];
    fake.resumeCommand = (sessionId, promptFile, model) => {
      resumed.push(sessionId);
      return originalResume(sessionId, promptFile, model);
    };
    const inner = new SubprocessDriver();
    let polls = 0;
    const driver = {
      id: "interactive-ctx-retry",
      interactive: true,
      status: async () => "unknown",
      slot: inner.slot.bind(inner),
      run: inner.run.bind(inner),
      // Force a poll slice so sampleContext can fire on attempt 0 before the trailer is accepted.
      async waitOutput(slot: { id: string; name: string; cwd: string }, pattern: string, timeoutMs: number, opts?: { regex?: boolean }) {
        polls++;
        if (polls === 1) return false; // first slice: sample high context, no trailer yet
        return inner.waitOutput(slot, pattern, timeoutMs, opts);
      },
      waitAgentStatus: inner.waitAgentStatus.bind(inner),
      read: inner.read.bind(inner),
      notify: inner.notify.bind(inner),
      close: inner.close.bind(inner),
      worktree: inner.worktree.bind(inner),
    };
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-sess-reset", driver });
    expect(s.done).toEqual(["T1"]);
    const evs = Journal.open(repo, "run-sess-reset").read();
    const samples = evs.filter((e) => e.event === "context-sample" && e.taskId === "T1");
    expect(samples.length).toBeGreaterThanOrEqual(1);
    expect(samples[0]!.data.tokens).toBe(50_000);
    // session-reset at the retry boundary, naming the measured over-threshold count
    const resets = evs.filter((e) => e.event === "session-reset" && e.taskId === "T1");
    expect(resets).toHaveLength(1);
    expect(resets[0]!.data.tokens).toBe(50_000);
    expect(resets[0]!.data.threshold).toBe(1000);
    expect(resets[0]!.data.attempt).toBe(1); // the fresh attempt about to dispatch
    // reset is journaled before the retry's task-dispatch (retry-boundary, not mid-attempt)
    const resetIdx = evs.findIndex((e) => e.event === "session-reset" && e.taskId === "T1");
    const dispatch1Idx = evs.findIndex((e) => e.event === "task-dispatch" && e.taskId === "T1" && e.data.attempt === 1);
    expect(resetIdx).toBeGreaterThanOrEqual(0);
    expect(dispatch1Idx).toBeGreaterThan(resetIdx);
    // two dispatches — attempt 1 is the fresh session (new nonce/slot; no resume of the bloated one)
    const dispatches = evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1");
    expect(dispatches).toHaveLength(2);
    expect(dispatches.map((e) => e.data.retryMode)).toEqual(["fresh", "fresh"]);
    expect(resumed).toHaveLength(0);
    expect(Journal.open(repo, "run-sess-reset").readTelemetry().find((r) => r.taskId === "T1")!.retryMode).toBe("fresh");
  }, 30_000);

  test("an adapter without resumeCommand keeps an under-threshold retry fresh", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [
        { shell: "true", result: { ok: true, summary: "nothing" } },
        { shell: `echo ok > a.txt && ${COMMIT} a`, result: { ok: true, summary: "fresh ok" } },
      ] } },
      "contextWarnTokens: 1000\n",
    );
    fake.contextUsage = () => ({ tokens: 500 });
    fake.resumeCommand = undefined;

    const s = await runDaemon(repo, { adapters: [fake], runId: "run-sess-no-hook", driver: interactiveDriver() });

    expect(s.done).toEqual(["T1"]);
    const dispatches = Journal.open(repo, "run-sess-no-hook").read().filter((e) => e.event === "task-dispatch");
    expect(dispatches.map((e) => e.data.retryMode)).toEqual(["fresh", "fresh"]);
    expect(Journal.open(repo, "run-sess-no-hook").readTelemetry().find((r) => r.taskId === "T1")!.retryMode).toBe("fresh");
  }, 30_000);

  test("with no context data recorded, retry dispatch is unchanged from current behavior", async () => {
    // Default fake.contextUsage → null (unknown). No context-sample, no session-reset; retry is today.
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [
        { shell: "true", result: { ok: true, summary: "nothing" } }, // evidence fails → retry
        { shell: `echo ok > a.txt && ${COMMIT} a`, result: { ok: true, summary: "retry ok" } },
      ] } },
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-sess-none" });
    expect(s.done).toEqual(["T1"]);
    const evs = Journal.open(repo, "run-sess-none").read();
    expect(evs.some((e) => e.event === "session-reset")).toBe(false);
    expect(evs.some((e) => e.event === "context-sample")).toBe(false);
    expect(evs.some((e) => e.event === "escalation" && e.data.step === "retry")).toBe(true);
    const dispatches = evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1");
    expect(dispatches).toHaveLength(2);
    expect(dispatches.map((d) => d.data.workerDispatchOrdinal)).toEqual([0, 1]);
    for (const d of dispatches) {
      expect(Object.keys(d.data).sort()).toEqual(["assignment", "attempt", "base", "excludedChannels", "exclusionReasons", "provenance", "retryMode", "routingHints", "workerDispatchOrdinal"]);
      expect(d.data.base).toBe(evs.find((e) => e.event === "run-start")!.data.baseRef);
      expect(d.data.excludedChannels).toEqual([]);
      expect(d.data.retryMode).toBe("fresh");
    }
  });

  // v1.24 T1 / OBS-20: consult reroute can ban a whole adapter via the existing tried-list (D-03).
  // Two-adapter fleet — cursor-agent ships two models (the OBS-20 shape); fake is the escape hatch
  // and also judge/consult. Per-adapter attempt counters mean separate scripts per instance.
  test("OBS-20: consult excludeAdapter bans every channel of that adapter on the next dispatch", async () => {
    const { repo, scriptPath } = setupRepo(
      [T("T1", {
        // The cheaper cursor subscription routes first; escalate:false reaches consult before another model is tried
        // (otherwise escalate would already leave the first model before the exclusion can prove itself)
        routingHints: { escalate: false },
      })],
      {
        consult: { action: "reroute", notes: "trust dialog blocks the CLI", excludeAdapter: "cursor-agent" },
        tasks: {
          // cursor-agent instance: two evidence fails → retry → consult
          T1: [
            { shell: "true", result: { ok: true, summary: "nothing 1" } },
            { shell: "true", result: { ok: true, summary: "nothing 2" } },
          ],
        },
      },
    );
    // fake adapter script: first (and only) attempt succeeds after the adapter-scoped reroute
    const fakeScript = join(tmpdir(), `tickmarkr-fake-esc-${Date.now()}.json`);
    writeFileSync(fakeScript, JSON.stringify({
      judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] },
      review: { approve: true, issues: [] },
      consult: { action: "reroute", notes: "trust dialog blocks the CLI", excludeAdapter: "cursor-agent" },
      tasks: {
        T1: [{ shell: `echo ok > f.txt && ${COMMIT} ok`, result: { ok: true, summary: "escaped cursor" } }],
      },
    }));

    // cursor models are both `sub` so channel-level nextChannel prefers composer-2.5 over fake (`api`)
    // — that is the OBS-20 failure mode the exclusion must prevent.
    const cursor = new NamedFake(scriptPath, "cursor-agent", ["composer", "composer-2.5"], "cursor", "sub");
    const fake = new NamedFake(fakeScript, "fake", ["fake-1", "fake-2"], "fake-a", "api");
    fake.channels = () => [
      { adapter: "fake", vendor: "fake-a", model: "fake-1", channel: "api", tier: "frontier" },
      { adapter: "fake", vendor: "judge-vendor", model: "fake-2", channel: "api", tier: "cheap" },
    ];
    const config = join(tickmarkrDir(repo), "config.yaml");
    writeFileSync(config, readFileSync(config, "utf8").replace("judge: { adapter: fake, model: fake-1 }", "judge: { adapter: fake, model: fake-2 }"));
    const s = await runDaemon(repo, { adapters: [cursor, fake], runId: "run-obs20-excl" });
    expect(s.done).toEqual(["T1"]);

    const evs = Journal.open(repo, "run-obs20-excl").read();
    const verdict = evs.find((e) => e.event === "consult-verdict" && e.taskId === "T1");
    expect(verdict?.data).toMatchObject({ action: "reroute", excludeAdapter: "cursor-agent" });

    const dispatches = evs
      .filter((e) => e.event === "task-dispatch" && e.taskId === "T1")
      .map((e) => e.data.assignment as { adapter: string; model: string });
    // first two on cursor-agent:composer (initial + retry); post-consult must leave the adapter entirely
    expect(dispatches[0]).toMatchObject({ adapter: "cursor-agent", model: "composer" });
    expect(dispatches[1]).toMatchObject({ adapter: "cursor-agent", model: "composer" });
    const postConsult = dispatches.slice(2);
    expect(postConsult.length).toBeGreaterThanOrEqual(1);
    // OBS-20 invariant: reroute away from cursor-agent can never land on another cursor-agent model
    expect(postConsult.every((a) => a.adapter !== "cursor-agent")).toBe(true);
    expect(postConsult.some((a) => a.adapter === "fake")).toBe(true);
    // specifically never the second model that pre-v1.24 nextChannel would have preferred
    expect(dispatches.some((a) => a.model === "composer-2.5")).toBe(false);
  });

  test("v1.24: adapter exclusion is task-scoped — a sibling task can still use the excluded adapter", async () => {
    const { repo, scriptPath } = setupRepo(
      [
        T("T1", { routingHints: { escalate: false } }),
        // T2 depends on T1 so it starts after T1's exclusion fired — still free to pin cursor-agent
        T("T2", { deps: ["T1"], routingHints: { pin: { via: "cursor-agent", model: "composer-2.5" } } }),
      ],
      {
        consult: { action: "reroute", notes: "ban cursor for T1 only", excludeAdapter: "cursor-agent" },
        tasks: {
          T1: [
            { shell: "true", result: { ok: true, summary: "n1" } },
            { shell: "true", result: { ok: true, summary: "n2" } },
          ],
          // T2 runs on the cursor-agent instance — first step succeeds
          T2: [{ shell: `echo t2 > t2.txt && ${COMMIT} t2`, result: { ok: true, summary: "t2 on cursor" } }],
        },
      },
    );
    const fakeScript = join(tmpdir(), `tickmarkr-fake-scope-${Date.now()}.json`);
    writeFileSync(fakeScript, JSON.stringify({
      judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] },
      review: { approve: true, issues: [] },
      consult: { action: "reroute", notes: "ban cursor for T1 only", excludeAdapter: "cursor-agent" },
      tasks: {
        T1: [{ shell: `echo t1 > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "t1 escaped" } }],
      },
    }));

    const cursor = new NamedFake(scriptPath, "cursor-agent", ["composer", "composer-2.5"], "cursor", "sub");
    const fake = new NamedFake(fakeScript, "fake", ["fake-1", "fake-2"], "fake-a", "api");
    fake.channels = () => [
      { adapter: "fake", vendor: "fake-a", model: "fake-1", channel: "api", tier: "frontier" },
      { adapter: "fake", vendor: "judge-vendor", model: "fake-2", channel: "api", tier: "cheap" },
    ];
    const config = join(tickmarkrDir(repo), "config.yaml");
    writeFileSync(config, readFileSync(config, "utf8").replace("judge: { adapter: fake, model: fake-1 }", "judge: { adapter: fake, model: fake-2 }"));
    const s = await runDaemon(repo, { adapters: [cursor, fake], runId: "run-excl-scope", concurrency: 1 });
    expect(s.done).toEqual(["T1", "T2"]);

    const evs = Journal.open(repo, "run-excl-scope").read();
    const t2 = evs
      .filter((e) => e.event === "task-dispatch" && e.taskId === "T2")
      .map((e) => e.data.assignment as { adapter: string; model: string });
    // T2 still routes to the adapter T1 banned — exclusion is per-task tried-list, not run-global
    expect(t2.length).toBeGreaterThanOrEqual(1);
    expect(t2[0].adapter).toBe("cursor-agent");
    expect(t2[0].model).toBe("composer-2.5");
  });

  test("v1.24: unknown excludeAdapter degrades to channel-level reroute (no crash, not human)", async () => {
    // Unknown adapter id → zero tried expansion → ordinary nextChannel over the current channel only.
    // With escalate:false and two cursor models + fake, post-consult lands on composer-2.5 (same adapter).
    const { repo, scriptPath } = setupRepo(
      [T("T1", { routingHints: { escalate: false } })],
      {
        consult: { action: "reroute", notes: "typo'd adapter", excludeAdapter: "not-a-real-adapter" },
        tasks: {
          T1: [
            { shell: "true", result: { ok: true, summary: "n1" } },
            { shell: "true", result: { ok: true, summary: "n2" } },
            // third dispatch (post-consult, still on cursor-agent:composer-2.5) succeeds on cursor instance
            { shell: `echo ok > f.txt && ${COMMIT} ok`, result: { ok: true, summary: "same-adapter model" } },
          ],
        },
      },
    );
    const fakeScript = join(tmpdir(), `tickmarkr-fake-unk-${Date.now()}.json`);
    writeFileSync(fakeScript, JSON.stringify({
      judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] },
      review: { approve: true, issues: [] },
      consult: { action: "reroute", notes: "typo'd adapter", excludeAdapter: "not-a-real-adapter" },
      tasks: { T1: [{ shell: "true", result: { ok: true, summary: "unused" } }] },
    }));

    const cursor = new NamedFake(scriptPath, "cursor-agent", ["composer", "composer-2.5"], "cursor", "sub");
    const fake = new NamedFake(fakeScript, "fake", ["fake-1"], "fake-a", "api");
    const s = await runDaemon(repo, { adapters: [cursor, fake], runId: "run-excl-unknown" });
    expect(s.done).toEqual(["T1"]);
    expect(s.human).toEqual([]); // never silently forced to human

    const dispatches = Journal.open(repo, "run-excl-unknown").read()
      .filter((e) => e.event === "task-dispatch" && e.taskId === "T1")
      .map((e) => e.data.assignment as { adapter: string; model: string });
    // channel-level only: post-consult stays on cursor-agent (composer-2.5) — the OBS-20 failure mode
    // when exclusion is absent/unknown. Proves we did NOT ban the whole adapter on a bad name.
    expect(dispatches.some((a) => a.adapter === "cursor-agent" && a.model === "composer-2.5")).toBe(true);
  });

  // v1.24 T2 / OBS-18: approve of an attempt-cap park must grant a fresh attempt budget so resume
  // dispatches instead of re-parking in the same tick. Tried-list survives — a channel burned before
  // the park is not re-tried first. Journal is seeded (10 dispatches at cap) so the suite stays zero-token.
  test("OBS-18/v2.5.6 T5: approve of attempt-cap park + resume dispatches with a fresh budget on a cleared seat list", async () => {
    const fake1 = { adapter: "fake", model: "fake-1", channel: "sub" as const, tier: "frontier" as const };
    const fake2 = { adapter: "fake", model: "fake-2", channel: "api" as const, tier: "frontier" as const };
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "post-release done" } }] } },
    );

    // seed: 10 dispatches (attempt cap), first channel burned, last on fake-2, then park at cap
    const j = Journal.create(repo, "run-obs18-cap");
    const baseRef = await gitHead(repo);
    j.append("run-start", undefined, { baseRef, commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
    for (let i = 0; i < 9; i++) j.append("task-dispatch", "T1", { assignment: fake1, attempt: i });
    j.append("consult-verdict", "T1", { action: "reroute", notes: "ban fake-1" });
    j.append("task-dispatch", "T1", { assignment: fake2, attempt: 9 });
    j.append("task-human", "T1", { reason: "attempt cap (10) reached", kind: "attempt-cap" });
    writeFileSync(join(j.dir, "baseline.json"), JSON.stringify({ commands: {} }));

    // without release: resume would re-park — pin the bug shape via replay (attempts ≥ 10)
    expect(Journal.open(repo, "run-obs18-cap").replayResumeState().get("T1")!.attempts).toBe(10);

    // real approve command stamps release:attempt-cap
    await approve(["run-obs18-cap", "T1", "--by", "test"], repo);
    const approved = Journal.open(repo, "run-obs18-cap").read().find((e) => e.event === "task-approved")!;
    expect(approved.data.release).toBe("attempt-cap");
    expect(Journal.open(repo, "run-obs18-cap").replayResumeState().get("T1")!.attempts).toBe(0);
    // v2.5.6 T5 (OBS-1028): a fresh-budget release resets BOTH halves of the ladder — the seat list too
    expect(Journal.open(repo, "run-obs18-cap").replayResumeState().get("T1")!.tried).toEqual([]);

    const s = await runDaemon(repo, { adapters: [fake], runId: "run-obs18-cap", resume: true });
    expect(s.done).toEqual(["T1"]); // RED on HEAD: re-parks as human in the same tick
    expect(s.human).toEqual([]);

    const all = Journal.open(repo, "run-obs18-cap").read();
    const resumeIdx = all.findIndex((e) => e.event === "run-resume");
    const post = all.slice(resumeIdx + 1);
    // no re-park at the attempt cap
    expect(post.some((e) => e.event === "task-human" && /attempt cap/.test(String(e.data.reason ?? "")))).toBe(false);
    const restores = post.filter((e) => e.event === "resume-restore" && e.taskId === "T1");
    expect(restores).toHaveLength(1);
    expect((restores[0]!.data as { attempts: number }).attempts).toBe(0); // fresh budget
    // the cleared list holds only the seat the fresh engagement dispatches on (pre-kill invariant)
    expect((restores[0]!.data as { tried: string[] }).tried).toEqual(["fake:fake-1"]);

    const dispatches = post.filter((e) => e.event === "task-dispatch" && e.taskId === "T1");
    expect(dispatches.length).toBeGreaterThanOrEqual(1);
    expect((dispatches[0]!.data as { attempt: number }).attempt).toBe(0);
  });

  test("v2.5.6 T5: a fresh-budget release clears the burned list, so the released engagement starts on the static route", async () => {
    // only fake-1 was burned; the fresh-budget release forgets it (OBS-1028: it resets BOTH counter and
    // tried) — a recheck, by contrast, keeps the list (tests/run/daemon/recheck-counters.test.ts)
    const fake1 = { adapter: "fake", model: "fake-1", channel: "sub" as const, tier: "frontier" as const };
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "escaped burned" } }] } },
    );
    const j = Journal.create(repo, "run-obs18-tried");
    const baseRef = await gitHead(repo);
    j.append("run-start", undefined, { baseRef, commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
    for (let i = 0; i < 10; i++) j.append("task-dispatch", "T1", { assignment: fake1, attempt: i });
    j.append("task-human", "T1", { reason: "attempt cap (10) reached", kind: "attempt-cap" });
    writeFileSync(join(j.dir, "baseline.json"), JSON.stringify({ commands: {} }));

    await approve(["run-obs18-tried", "T1", "--by", "test"], repo);

    const s = await runDaemon(repo, { adapters: [fake], runId: "run-obs18-tried", resume: true });
    expect(s.done).toEqual(["T1"]);

    const all = Journal.open(repo, "run-obs18-tried").read();
    const resumeIdx = all.findIndex((e) => e.event === "run-resume");
    const post = all.slice(resumeIdx + 1);
    const first = post.find((e) => e.event === "task-dispatch" && e.taskId === "T1")!;
    const a = first.data.assignment as { adapter: string; model: string };
    expect(`${a.adapter}:${a.model}`).toBe("fake:fake-1"); // the static route: nothing is remembered as burned
    const rd = post.find((e) => e.event === "resume-restore")!.data as { tried: string[]; attempts: number };
    expect(rd.attempts).toBe(0);
    expect(rd.tried).toEqual(["fake:fake-1"]); // only the current assignment (pre-kill invariant)
  });
});


// v1.53 T3: kimi resume through the daemon retry seam — adapter-declared session-id capture
// (sessionIdFrom) replaces the slot-name retry id, and the adapter-declared unknown-context opt-in
// (resumeUnknownContext) is what lets a contextUsage-less adapter (kimi, KIMI-03) resume at all.
// The fake is configured with kimi's exact declaration shape; kimiSessionId is the real capture fn.
describe("v1.53 kimi resume at the daemon retry seam (fake adapter, zero tokens)", () => {
  const KIMI_TRAILER = "To resume this session: kimi -r session_25e8efca-cc09-4dd6-9dee-1951aec28581";

  test("a captured session id replaces the slot name in the stored retry session", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [
        // attempt 0 echoes the kimi resume trailer, finishes, but commits nothing → evidence gate fails
        { shell: `echo ${shq(KIMI_TRAILER)}`, result: { ok: true, summary: "nothing" } },
        { shell: `echo ok > a.txt && ${COMMIT} a`, result: { ok: true, summary: "resumed ok" } },
      ] } },
      "contextWarnTokens: 1000\n",
    );
    fake.contextUsage = () => ({ tokens: 500 }); // known under threshold — existing eligibility path
    fake.sessionIdFrom = kimiSessionId;
    const originalResume = fake.resumeCommand.bind(fake);
    const resumes: string[] = [];
    fake.resumeCommand = (sessionId, promptFile, model) => {
      resumes.push(sessionId);
      return originalResume(sessionId, promptFile, model);
    };
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-kimi-capture", driver: interactiveDriver() });
    expect(s.done).toEqual(["T1"]);
    // the retry carried the id captured from attempt 0's output — not the harness slot name
    expect(resumes).toEqual(["session_25e8efca-cc09-4dd6-9dee-1951aec28581"]);
  }, 30_000);

  test("a gate-failed kimi retry on the same channel dispatches the resume command", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [
        { shell: `echo ${shq(KIMI_TRAILER)}`, result: { ok: true, summary: "nothing" } },
        { shell: `echo ok > a.txt && ${COMMIT} a`, result: { ok: true, summary: "resumed ok" } },
      ] } },
    );
    // kimi's declaration shape: no contextUsage surface (KIMI-03), resume + capture + opt-in declared
    fake.contextUsage = undefined;
    fake.sessionIdFrom = kimiSessionId;
    fake.resumeUnknownContext = true;
    const originalResume = fake.resumeCommand.bind(fake);
    const resumes: string[] = [];
    fake.resumeCommand = (sessionId, promptFile, model) => {
      resumes.push(sessionId);
      return originalResume(sessionId, promptFile, model);
    };
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-kimi-resume", driver: interactiveDriver() });
    expect(s.done).toEqual(["T1"]);
    expect(resumes).toEqual(["session_25e8efca-cc09-4dd6-9dee-1951aec28581"]); // resume command dispatched once
    const dispatches = Journal.open(repo, "run-kimi-resume").read().filter((e) => e.event === "task-dispatch");
    expect(dispatches.map((e) => e.data.retryMode)).toEqual(["fresh", "resume"]);
    expect(Journal.open(repo, "run-kimi-resume").readTelemetry().find((r) => r.taskId === "T1")!.retryMode).toBe("resume");
  }, 30_000);

  test("an adapter without the unknown context declaration still requires a known under threshold context to resume", async () => {
    // Unknown context + resumeCommand but NO resumeUnknownContext ⇒ both dispatches stay fresh.
    const noDecl = setupRepo(
      [T("T1")],
      { tasks: { T1: [
        { shell: "true", result: { ok: true, summary: "nothing" } },
        { shell: `echo ok > a.txt && ${COMMIT} a`, result: { ok: true, summary: "fresh ok" } },
      ] } },
    );
    noDecl.fake.contextUsage = undefined; // context unknowable, declaration absent
    const freshResumes: string[] = [];
    const originalNoDecl = noDecl.fake.resumeCommand.bind(noDecl.fake);
    noDecl.fake.resumeCommand = (sessionId, promptFile, model) => {
      freshResumes.push(sessionId);
      return originalNoDecl(sessionId, promptFile, model);
    };
    const s1 = await runDaemon(noDecl.repo, { adapters: [noDecl.fake], runId: "run-no-decl", driver: interactiveDriver() });
    expect(s1.done).toEqual(["T1"]);
    expect(freshResumes).toEqual([]); // never resumed without a known context
    const d1 = Journal.open(noDecl.repo, "run-no-decl").read().filter((e) => e.event === "task-dispatch");
    expect(d1.map((e) => e.data.retryMode)).toEqual(["fresh", "fresh"]);

    // Same declaration-less adapter WITH a known under-threshold context still resumes (unchanged v1.29 path).
    const known = setupRepo(
      [T("T1")],
      { tasks: { T1: [
        { shell: "true", result: { ok: true, summary: "nothing" } },
        { shell: `echo ok > a.txt && ${COMMIT} a`, result: { ok: true, summary: "resumed ok" } },
      ] } },
      "contextWarnTokens: 1000\n",
    );
    known.fake.contextUsage = () => ({ tokens: 500 });
    const s2 = await runDaemon(known.repo, { adapters: [known.fake], runId: "run-known-ctx", driver: interactiveDriver() });
    expect(s2.done).toEqual(["T1"]);
    const d2 = Journal.open(known.repo, "run-known-ctx").read().filter((e) => e.event === "task-dispatch");
    expect(d2.map((e) => e.data.retryMode)).toEqual(["fresh", "resume"]);
  }, 60_000);
});


// v1.25 T1: trust-dialog auto-answer is journaled (taskId + slot + adapter) so a live run proves the
// dialog appeared and was answered. Control flow (once-per-slot latch, sendKey, no-page) unchanged.
describe("v1.25 trust-auto-answer journal (fake adapter, zero tokens)", () => {
  test("matching trust dialog journals exactly one trust-auto-answer and does not page the operator", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      {
        tasks: {
          T1: [{ shell: "true", result: { ok: true, summary: "done after trust" } }],
        },
        consult: { action: "human", notes: "ok" },
      },
      "taskTimeoutMinutes: 0.2\n",
    );
    const dialog = { fingerprint: "Workspace Trust Required", key: "Enter" };
    (fake as { trustDialog?: typeof dialog }).trustDialog = dialog;

    let phase: "dialog" | "working" = "dialog";
    let nonce = "";
    const keys: string[] = [];
    const notified: string[] = [];
    const inner = new SubprocessDriver();
    let answeredSlot = "";

    const driver = {
      id: "trust-scripted",
      interactive: true,
      slot: async (cwd: string, name: string) => ({ id: "p1", name, cwd }),
      run: async (_s: { id: string; name: string; cwd: string }, cmd: string) => {
        // v1.62 T1: the delivered line is a nonce-free script invocation — the trailer lives in the script
        const p = /^bash '(.+)'$/.exec(cmd)?.[1];
        const m = p ? /TICKMARKR_RESULT_([0-9a-z]+)/i.exec(readFileSync(p, "utf8")) : null;
        if (m) nonce = m[1];
      },
      waitOutput: async () => {
        await new Promise((r) => setTimeout(r, 20));
        return phase === "working";
      },
      waitAgentStatus: async () => true,
      read: async () => {
        if (phase === "dialog") return "Workspace Trust Required\nTrust this folder?";
        return `working\nTICKMARKR_RESULT_${nonce} {"ok":true,"summary":"done after trust","deviations":[]}\n`;
      },
      status: async () => (phase === "dialog" ? "blocked" : "working"),
      sendKey: async (s: { id: string; name: string; cwd: string }, key: string) => {
        keys.push(key);
        answeredSlot = s.name; // the slot the daemon auto-answered — journal must name this exact pane
        phase = "working";
      },
      notify: async (msg: string) => { notified.push(msg); },
      close: async () => {},
      worktree: inner.worktree.bind(inner),
    };

    await runDaemon(repo, { adapters: [fake], runId: "run-trust-journal", driver });
    expect(keys).toEqual(["Enter"]);
    expect(notified.filter((m) => /blocked on a prompt|looks idle/.test(m))).toHaveLength(0);

    const events = Journal.open(repo, "run-trust-journal").read().filter((e) => e.event === "trust-auto-answer");
    expect(events).toHaveLength(1);
    expect(events[0]!.taskId).toBe("T1");
    expect(events[0]!.data.adapter).toBe("fake");
    expect(events[0]!.data.slot).toBe(answeredSlot);
    expect(answeredSlot).toMatch(/T1-worker-fake-/);
  }, 30_000);

  test("a run with no trust dialog journals zero trust-auto-answer events", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } }] } },
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-no-trust-journal" });
    expect(s.done).toEqual(["T1"]);
    const events = Journal.open(repo, "run-no-trust-journal").read().filter((e) => e.event === "trust-auto-answer");
    expect(events).toHaveLength(0);
  });

  describe("OBS-28 run-end worktree cleanup", () => {
    test("a green run-end leaves zero worktrees for that runId under the state dir", async () => {
      const { repo, fake } = setupRepo(
        [T("T1"), T("T2", { deps: ["T1"] })],
        { tasks: {
          T1: [{ shell: `echo one > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "t1" } }],
          T2: [{ shell: `test -f t1.txt && echo two > t2.txt && ${COMMIT} t2`, result: { ok: true, summary: "t2" } }],
        } },
      );
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-wt-green" });
      expect(s.done).toEqual(["T1", "T2"]);
      expect(runWorktreeDirs(repo, s.branch)).toEqual([]);
    });

    test("with visibility.keepPanes: forever, run-end removes nothing", async () => {
      const { repo, fake } = setupRepo(
        [T("T1")],
        { tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } }] } },
        "visibility:\n  keepPanes: forever\n",
      );
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-wt-forever" });
      expect(s.done).toEqual(["T1"]);
      // 2.8.1 T2: a run creates no integration checkout, so only the task's worktree is there to keep
      expect(runWorktreeDirs(repo, s.branch)).toEqual([`${sanitizeBranch(s.branch)}--T1`]);
      expect(existsSync(worktreePath(repo, s.branch))).toBe(false);
      expect(existsSync(worktreePath(repo, `${s.branch}--T1`))).toBe(true);
    });

    test("a run ending with a parked task removes its checkout with a recovery ref beside the merged-done cleanup", async () => {
      const pair = sameBasePair("wt-partial", "T1", "T2");
      const { repo, fake } = setupRepo(
        [T("T1"), T("T2")],
        {
          consult: { action: "human", notes: "conflicting edits need a person" },
          tasks: {
            // Keep both worktrees based on the same integration tip: T2's worker is barrier-held until
            // the journal records T1's merge, and T1's until T2's worker-launch (OBS-1163), so this
            // stays a cleanup oracle, not a race.
            T1: [{ shell: `${pair.ready.hold} && echo A > shared.txt && ${COMMIT} ta`, result: { ok: true, summary: "ta" } }],
            T2: [{ shell: `${pair.loser.hold} && echo B > shared.txt && ${COMMIT} tb`, result: { ok: true, summary: "tb" } }],
          },
        },
        "gates: { test: 'test -f base.txt' }\n",
      );
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-wt-partial", narrate: pair.narrate() }).finally(pair.release);
      expect(pair.violations(Journal.open(repo, "run-wt-partial").read())).toEqual([]);
      expect(s.done).toHaveLength(1);
      expect(s.human).toHaveLength(1);
      const doneId = s.done[0]!;
      const parkedId = s.human[0]!;
      expect(runWorktreeDirs(repo, s.branch)).toEqual([]);
      expect(existsSync(worktreePath(repo, s.branch))).toBe(false); // 2.8.1 T2: no integration checkout exists
      expect(existsSync(worktreePath(repo, `${s.branch}--${doneId}`))).toBe(false);
      expect(existsSync(worktreePath(repo, `${s.branch}--${parkedId}`))).toBe(false);
      const removed = removalFor(Journal.open(repo, s.runId).read(), parkedId);
      expect(removed?.data.ref).toMatch(/^refs\/tickmarkr\/preserved\//);
    });

    // OBS-1128 (absorbing OBS-1095): this fixture and the runId-isolation one below raced their two
    // workers on equal sleeps, so on a loaded host either merge could land first and neither landed
    // in time (D-295 add.3). OBS-1163 replaced the ordered sleeps that followed with barriers: T2's
    // worker holds until the journal records T1's merge and T1's until T2's worker-launch, so the
    // earlier worker is named by the event it waited for, not by a delay a loaded host could outrun.
    test("resume of a prior run whose worktrees were cleaned merges the earlier finishing worker first then re-creates what it needs and completes", async () => {
      const pair = sameBasePair("wt-resume", "T1", "T2");
      const { repo, fake, scriptPath } = setupRepo(
        [T("T1"), T("T2")],
        {
          consult: { action: "human", notes: "conflicting edits need a person" },
          tasks: {
            T1: [{ shell: `${pair.ready.hold} && echo A > shared.txt && ${COMMIT} ta`, result: { ok: true, summary: "ta" } }],
            T2: [{ shell: `${pair.loser.hold} && echo B > shared.txt && ${COMMIT} tb`, result: { ok: true, summary: "tb" } }],
          },
        },
        "gates: { test: 'test -f base.txt' }\n",
      );
      const first = await runDaemon(repo, { adapters: [fake], runId: "run-wt-resume", narrate: pair.narrate() }).finally(pair.release);
      expect(pair.violations(Journal.open(repo, "run-wt-resume").read())).toEqual([]);
      // T1 is released once T2 has launched on the same tip, and merges; T2, released on that merge
      // row, meets its shared.txt already written and parks on the merge conflict.
      expect(first.done).toEqual(["T1"]);
      expect(first.human).toEqual(["T2"]);
      const firstRows = Journal.open(repo, "run-wt-resume").read();
      expect(firstRows.filter((e) => e.event === "merge").map((e) => e.taskId)).toEqual(["T1"]);
      expect(firstRows.findIndex((e) => e.event === "merge" && e.taskId === "T1"))
        .toBeLessThan(firstRows.findIndex((e) => e.event === "merge-conflict" && e.taskId === "T2"));
      const parkedId = first.human[0]!;
      expect(existsSync(worktreePath(repo, `${first.branch}--${first.done[0]}`))).toBe(false);

      const script = JSON.parse(readFileSync(scriptPath, "utf8"));
      script.tasks[parkedId] = [{ shell: `echo fixed > other.txt && ${COMMIT} fix`, result: { ok: true, summary: "fixed" } }];
      writeFileSync(scriptPath, JSON.stringify(script));
      const graph = loadGraph(repo);
      saveGraph(repo, validateGraph({
        ...graph,
        tasks: graph.tasks.map((t) => t.id === parkedId ? { ...t, status: "pending" as const } : t),
      }));

      const resumed = await runDaemon(repo, { adapters: [new FakeAdapter(scriptPath)], runId: "run-wt-resume", resume: true });
      expect(resumed.done.sort()).toEqual(["T1", "T2"]);
      expect(runWorktreeDirs(repo, resumed.branch)).toEqual([]);
    });

    test("only journaled task checkouts are removed, including a dead prior run at start, while an undispatched directory is untouched", async () => {
      const pair = sameBasePair("wt-keep", "T1", "T2");
      const { repo, fake } = setupRepo(
        [T("T1"), T("T2")],
        {
          consult: { action: "human", notes: "conflicting edits need a person" },
          tasks: {
            // OBS-1163: T2 holds until T1's merge row and T1 until T2's launch — the cleanup oracle
            // needs a same-base merge that lands first.
            T1: [{ shell: `${pair.ready.hold} && echo A > shared.txt && ${COMMIT} ta`, result: { ok: true, summary: "ta" } }],
            T2: [{ shell: `${pair.loser.hold} && echo B > shared.txt && ${COMMIT} tb`, result: { ok: true, summary: "tb" } }],
          },
        },
        "visibility:\n  keepPanes: forever\ngates: { test: 'test -f base.txt' }\n",
      );
      const partial = await runDaemon(repo, { adapters: [fake], runId: "run-wt-keep", narrate: pair.narrate() }).finally(pair.release);
      expect(pair.violations(Journal.open(repo, "run-wt-keep").read())).toEqual([]);
      expect(partial.done).toEqual(["T1"]);
      expect(partial.human).toEqual(["T2"]);
      const partialRows = Journal.open(repo, "run-wt-keep").read();
      expect(partialRows.filter((e) => e.event === "merge").map((e) => e.taskId)).toEqual(["T1"]);
      expect(partialRows.findIndex((e) => e.event === "merge" && e.taskId === "T1"))
        .toBeLessThan(partialRows.findIndex((e) => e.event === "merge-conflict" && e.taskId === "T2"));
      const keptDirs = runWorktreeDirs(repo, partial.branch);
      expect(keptDirs.length).toBeGreaterThan(0);
      const manual = await new SubprocessDriver().worktree(repo, `${partial.branch}--undispatched`, "HEAD");
      seedEngagement(Journal.open(repo, partial.runId), "run-resume", { ...LOCAL_RUN, pid: 2_000_000_000 });
      writeFileSync(join(tickmarkrDir(repo), "config.yaml"), "judge: { adapter: fake, model: fake-1 }\nconsult: { adapter: fake, model: fake-1 }\ngates: { test: 'test -f base.txt' }\n");

      saveGraph(repo, validateGraph({
        version: 1,
        spec: { source: "prd", paths: ["p"], hash: "h2" },
        tasks: [T("T1")],
      }));
      const green = await runDaemon(repo, { adapters: [fake], runId: "run-wt-clean" });
      expect(green.done).toEqual(["T1"]);
      expect(runWorktreeDirs(repo, green.branch)).toEqual([]);
      expect(runWorktreeDirs(repo, partial.branch)).toEqual([`${sanitizeBranch(partial.branch)}--undispatched`]);
      expect(existsSync(manual)).toBe(true);
      expect(removalFor(Journal.open(repo, partial.runId).read(), "T2")?.data.by).toBe(green.runId);
    });

  });

  describe("OBS-34 integration-tip verify", () => {
    const passTest = "node -e \"process.exit(0)\"";
    const failOutput = `integration tip error\n${"x".repeat(20_000)}\n`;
    const failTest = `node -e ${shq(`process.stderr.write(${JSON.stringify(failOutput)}); process.exit(1);`)}`;

    test("merged tip passing emits tip-verify events then a green run-end", async () => {
      const { repo, fake } = setupRepo(
        [T("T1"), T("T2", { deps: ["T1"] })],
        { tasks: {
          T1: [{ shell: `echo one > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "t1" } }],
          T2: [{ shell: `test -f t1.txt && echo two > t2.txt && ${COMMIT} t2`, result: { ok: true, summary: "t2" } }],
        } },
      );
      addGateScripts(repo, passTest);
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-tip-pass" });
      expect(s.done).toEqual(["T1", "T2"]);
      expect(s.tipVerify).toBe("passed");
      const events = Journal.open(repo, "run-tip-pass").read();
      expect(events.filter((e) => e.event === "tip-verify")).toHaveLength(1);
      expect(events.some((e) => e.event === "tip-verify-failed")).toBe(false);
      expect(readdirSync(Journal.open(repo, "run-tip-pass").dir).filter((name) => name.startsWith("tip-verify-"))).toEqual([]);
      const end = events.find((e) => e.event === "run-end");
      expect(end?.data.tipVerify).toBe("passed");
      expect(events.findIndex((e) => e.event === "tip-verify")).toBeLessThan(events.findIndex((e) => e.event === "run-end"));
    });

    test("merged tip failing emits tip-verify-failed and run-end carries tipVerify failed with last-merged task", async () => {
      const { repo, fake } = setupRepo(
        [T("T1"), T("T2", { deps: ["T1"] })],
        { tasks: {
          T1: [{ shell: `echo one > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "t1" } }],
          T2: [{ shell: `echo two > t2.txt && ${COMMIT} t2`, result: { ok: true, summary: "t2" } }],
        } },
      );
      addGateScripts(repo, failTest);
      const notifies: string[] = [];
      const driver = new SubprocessDriver();
      driver.notify = async (msg) => { notifies.push(msg); };
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-tip-fail", driver });
      expect(s.done).toEqual(["T1", "T2"]);
      expect(s.tipVerify).toBe("failed");
      expect(s.lastMergedTask).toBe("T2");
      const events = Journal.open(repo, "run-tip-fail").read();
      const fail = events.find((e) => e.event === "tip-verify-failed");
      expect(fail).toBeDefined();
      expect(fail!.data.gate).toBe("test");
      expect(fail!.data.cmd).toContain("npm run");
      expect(Array.isArray(fail!.data.fingerprints)).toBe(true);
      expect((fail!.data.fingerprints as string[]).length).toBeGreaterThan(0);
      expect(fail!.data.lastMergedTask).toBe("T2");
      const artifact = join(Journal.open(repo, "run-tip-fail").dir, "tip-verify-test.log");
      expect(readFileSync(artifact, "utf8")).toBe(`\n${failOutput}`);
      expect(fail!.data.artifact).toBe(artifact);
      const end = events.find((e) => e.event === "run-end");
      expect(end?.data.tipVerify).toBe("failed");
      expect(end?.data.lastMergedTask).toBe("T2");
      expect(notifies.some((m) => /TIP VERIFY FAILED/i.test(m) && /T2/.test(m))).toBe(true);
      expect(events.filter((e) => e.event === "gate-result" && e.data.gate === "test" && e.data.pass === true).length).toBeGreaterThan(0);
    });

    test("resume after tip-verify-failed re-runs tip verify only and ends green", async () => {
      const { repo, fake } = setupRepo(
        [T("T1")],
        { tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } }] } },
      );
      // 2.8.1 T1 (ANL-023 §7.1 file 5): the battery runs in a fresh checkout of the tip, so nothing written into any
      // checkout reaches it. An oracle OUTSIDE the repository decides instead: red before the first run, green before
      // the resume — nothing is committed, published or written into a checkout, so the integration ref never moves.
      const oracle = join(makeTestTempDir("tickmarkr-tip-oracle-"), "verdict");
      writeFileSync(oracle, "fail");
      addGateScripts(repo, `test "$(cat ${oracle})" = pass || ${failTest}`);
      const first = await runDaemon(repo, { adapters: [fake], runId: "run-tip-resume" });
      expect(first.tipVerify).toBe("failed");
      const tipBefore = execSync(`git rev-parse refs/heads/${first.branch}`, { cwd: repo, encoding: "utf8" });
      writeFileSync(oracle, "pass");
      const resumed = await runDaemon(repo, { adapters: [fake], runId: "run-tip-resume", resume: true });
      expect(resumed.tipVerify).toBe("passed");
      const slice = Journal.open(repo, "run-tip-resume").read();
      const resumeIdx = slice.findIndex((e) => e.event === "run-resume");
      const afterResume = slice.slice(resumeIdx);
      expect(afterResume.some((e) => e.event === "task-dispatch")).toBe(false);
      expect(afterResume.filter((e) => e.event === "tip-verify")).toHaveLength(1);
      expect(afterResume.find((e) => e.event === "run-end")?.data.tipVerify).toBe("passed");
      expect(execSync(`git rev-parse refs/heads/${first.branch}`, { cwd: repo, encoding: "utf8" })).toBe(tipBefore);
    });

    test("zero merged tasks skips tip verify", async () => {
      const { repo, fake } = setupRepo(
        [T("T1", { humanGate: true })],
        { tasks: {} },
      );
      addGateScripts(repo, passTest);
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-tip-skip" });
      expect(s.done).toEqual([]);
      expect(s.tipVerify).toBeUndefined();
      const events = Journal.open(repo, "run-tip-skip").read();
      expect(events.some((e) => e.event === "tip-verify" || e.event === "tip-verify-failed")).toBe(false);
      expect(events.find((e) => e.event === "run-end")?.data.tipVerify).toBeUndefined();
    });
  });
});


// v1.39 OBS-37b: per-task timeoutMinutes overrides config taskTimeoutMinutes for that task only.
describe("per-task timeout override (OBS-37b)", () => {
  test("shorter task override times out before the config default would", async () => {
    setAttemptHardTimeoutMsForTests(60_000); // Queue row 233 (D-2130): isolate inactivity from the hard deadline.
    const { repo, fake } = setupRepo(
      [T("T1", { timeoutMinutes: 0.02 })],
      { tasks: { T1: [{ shell: "sleep 30" }] }, consult: { action: "human", notes: "stalled" } },
      "taskTimeoutMinutes: 5\n",
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-timeout-short" });
    expect(s.human).toEqual(["T1"]);
    // ANL-022 §3 T1 #15 (EV, T-F1): config default 5 min > T = 30 s;
    // s.human == [T1] and the overrun row reject the long path.
    const row = Journal.open(repo, "run-timeout-short").readTelemetry().find((r) => r.taskId === "T1")!;
    expect(row.overrun).toBe(true);
  }, 30_000);

  test("longer task override completes when config default would have timed out", async () => {
    const { repo, fake } = setupRepo(
      [T("T1", { timeoutMinutes: 0.15 })],
      { tasks: { T1: [{ shell: `sleep 3 && echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "slow but ok" } }] } },
      "taskTimeoutMinutes: 0.02\nvisibility:\n  worker: print\n",
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-timeout-long" });
    expect(s.done).toEqual(["T1"]);
    const wr = Journal.open(repo, "run-timeout-long").read().find((e) => e.event === "worker-result");
    expect(wr?.data.finished).toBe(true);
  }, 30_000);

  test("tasks without override keep config-default timeout behavior", async () => {
    setAttemptHardTimeoutMsForTests(60_000); // Queue row 233 (D-2130): isolate inactivity from the hard deadline.
    const { repo, fake } = setupRepo(
      [T("T1", { timeoutMinutes: 0.02 }), T("T2")],
      {
        tasks: {
          T1: [{ shell: "sleep 30" }],
          T2: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "default window" } }],
        },
        consult: { action: "human", notes: "stalled" },
      },
      "taskTimeoutMinutes: 5\nvisibility:\n  worker: print\n",
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-timeout-default" });
    expect(s.human).toEqual(["T1"]);
    expect(s.done).toEqual(["T2"]);
    // ANL-022 §3 T1 #22 (EV, T-F1): T1 config default 5 min > T = 30 s;
    // retain s.human == [T1] and s.done == [T2] above.
  }, 30_000);

  test("a run whose worker dies leaving scoped files uncommitted journals a `worktree-preserved` row naming a reference that resolves; the row precedes the recreation row it protects against; a journal carrying only what the recreation carried reads complete over a destroyed half: it fails", async () => {
    const { repo, fake } = setupRepo(
      [T("T1", { files: ["base.txt", "loose.txt", "new-dir/deep.txt", "done.txt"] })],
      {
        tasks: { T1: [
          {
            shell: "printf 'dying tracked\\n' > base.txt; printf 'dying loose\\n' > loose.txt; mkdir -p new-dir; printf 'dying deep\\n' > new-dir/deep.txt; exit 1",
          },
          {
            shell: `test "$(cat base.txt)" = base && test ! -e loose.txt && test ! -e new-dir/deep.txt && echo done > done.txt && ${COMMIT} done`,
            result: { ok: true, summary: "fresh attempt completed" },
          },
        ] },
        consult: { action: "retry", notes: "retry after the worker death" },
      },
    );
    const runId = "run-preserve-worker-death";
    const summary = await runDaemon(repo, { adapters: [fake], runId });
    expect(summary.done).toEqual(["T1"]);

    const events = Journal.open(repo, runId).read();
    const preservedAt = events.findIndex((e) => e.event === "worktree-preserved" && e.taskId === "T1");
    const recreationAt = events.findIndex((e) => e.event === "worktree-recreation" && e.taskId === "T1");
    expect(preservedAt).toBeGreaterThanOrEqual(0);
    expect(recreationAt).toBeGreaterThan(preservedAt);
    const ref = events[preservedAt]!.data.ref;
    expect(typeof ref).toBe("string");
    expect((await shOk(`git rev-parse --verify '${ref}^{commit}'`, repo)).trim()).toMatch(/^[0-9a-f]{40,64}$/);
    expect(await shOk(`git show '${ref}:base.txt'`, repo)).toBe("dying tracked\n");
    expect(await shOk(`git show '${ref}:loose.txt'`, repo)).toBe("dying loose\n");
    expect(await shOk(`git show '${ref}:new-dir/deep.txt'`, repo)).toBe("dying deep\n");
    expect(events[recreationAt]!.data).toMatchObject({ attempted: [], carried: [] });
  }, 30_000);

  test("one preservation step stands between every recreation of a task checkout and the removal it performs, so a diff that preserves at one of the two recreation sites and leaves the other destroying fails", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "..", "..", "src", "run", "daemon.ts"), "utf8");
    expect(source.match(/await recreateTaskWorktree\(taskBranch, taskBase, priorWt\)/g)).toHaveLength(2);
    expect(source.match(/driver\.worktree\(repoRoot, taskBranch, taskBase\)/g)).toHaveLength(1);
    const preserveAt = source.indexOf("await preserveWorktree(priorWt, producer)");
    const removeAt = source.indexOf("return driver.worktree(repoRoot, taskBranch, taskBase)");
    expect(preserveAt).toBeGreaterThanOrEqual(0);
    expect(removeAt).toBeGreaterThan(preserveAt);
  });

  test("OBS-58: a retry worktree recreation carries a prior attempt's cleanly-applying commit forward", async () => {
    const { repo, fake, scriptPath } = setupRepo(
      [T("T1")],
      { tasks: { T1: [
        { shell: `echo carried > kept.txt && ${COMMIT} carry && echo 'usage limit reached for this model'; exit 1` },
        { shell: `test -f kept.txt && echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } },
      ] } },
    );
    const s = await runDaemon(repo, { adapters: [fake, reviewOnlySeat(repo, scriptPath)], runId: "run-obs58-carry" });
    expect(s.done).toEqual(["T1"]);
    const recreation = Journal.open(repo, "run-obs58-carry").read().find((e) => e.event === "worktree-recreation");
    expect(recreation).toBeDefined();
    expect(recreation!.data.carried).toEqual(recreation!.data.attempted);
    expect((recreation!.data.carried as string[]).length).toBe(1);
  });

  test("OBS-58: the retry brief names prior attempt commits by hash", async () => {
    const { repo, fake, scriptPath } = setupRepo(
      [T("T1")],
      { tasks: { T1: [
        { shell: `echo carried > kept.txt && ${COMMIT} carry && echo 'usage limit reached for this model'; exit 1` },
        { shell: `test -f kept.txt && echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } },
      ] } },
    );
    const runId = "run-obs58-hash";
    const s = await runDaemon(repo, { adapters: [fake, reviewOnlySeat(repo, scriptPath)], runId });
    expect(s.done).toEqual(["T1"]);
    const carried = (Journal.open(repo, runId).read().find((e) => e.event === "worktree-recreation")!.data.carried as string[])[0];
    const retryPrompt = readFileSync(join(tickmarkrDir(repo), "runs", runId, "prompts", "T1-a1.md"), "utf8");
    expect(retryPrompt).toContain("## Prior attempt commits (by hash)");
    expect(retryPrompt).toContain(carried);
    expect(retryPrompt).toContain("— present in this worktree");
  });

  test("OBS-58: a brief premise asserting a commit that the fresh worktree lacks is corrected before dispatch", async () => {
    setAttemptHardTimeoutMsForTests(60_000); // Queue row 233 (D-2130): isolate inactivity from the hard deadline.
    // 2.8.1 T2: the conflicting integration change is a sibling task's own publication (T0), landed after T1's first
    // attempt was dispatched on the earlier tip and before its retry — never a commit in an integration checkout.
    const { repo, fake } = setupRepo(
      [T("T0", { timeoutMinutes: 5 }), T("T1")],
      {
        tasks: {
          T0: [{ shell: `echo conflict > impl.txt && ${COMMIT} sibling`, result: { ok: true, summary: "sibling" } }],
          T1: [
            { shell: `echo v1 > impl.txt && ${COMMIT} impl && sleep 30` },
            { shell: `echo v2 > impl.txt && ${COMMIT} done`, result: { ok: true, summary: "ok" } },
          ],
        },
        consult: { action: "retry", guidance: "The src implementation is already committed — verify and emit the trailer." },
      },
      "taskTimeoutMinutes: 0.005\n",
    );
    const inner = new SubprocessDriver();
    const runId = "run-obs58-premise";
    let closed = 0;
    const driver = {
      id: "subprocess",
      interactive: false,
      status: inner.status.bind(inner),
      slot: inner.slot.bind(inner),
      run: inner.run.bind(inner),
      waitOutput: inner.waitOutput.bind(inner),
      waitAgentStatus: inner.waitAgentStatus.bind(inner),
      read: inner.read.bind(inner),
      notify: inner.notify.bind(inner),
      async close(slot: { id: string; name: string; cwd: string }) {
        await inner.close(slot);
        if (slot.name.includes("T1") && ++closed === 1) {
          // T1's timed-out first attempt: hold its retry until the sibling's merge is published.
          for (const deadline = Date.now() + 60_000; Date.now() < deadline;) {
            if (Journal.open(repo, runId).read().some((e) => e.event === "merge" && e.taskId === "T0")) break;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        }
      },
      worktree: inner.worktree.bind(inner),
    };
    const s = await runDaemon(repo, { adapters: [fake], runId, driver });
    expect(s.done).toEqual(["T0", "T1"]);
    const recreation = Journal.open(repo, runId).read().find((e) => e.event === "worktree-recreation")!;
    expect(recreation.data.carried).toEqual([]);
    expect((recreation.data.attempted as string[]).length).toBeGreaterThan(0);
    const retryPrompt = readFileSync(join(tickmarkrDir(repo), "runs", runId, "prompts", "T1-a1.md"), "utf8");
    expect(retryPrompt).toContain("could not be carried forward");
    expect(retryPrompt).not.toMatch(/already committed/i);
  }, 30_000);
});

// ── v1.85 T3 (speed dive): retries repair with the findings in hand ────────────────────────────
// Measured losses this suite pins: 62 of 68 re-dispatches were FRESH (~20m of onboarding re-bought
// each time) and ~663m across 5 runs went to loops of normalized-identical failures.
// OBS-1107: a carry is verified by content. An originally empty commit and a patch the integration tip
// already holds both refuse a cherry-pick and land under no hash of their own — neither is lost work.
describe("OBS-1107 carry verification reads content, not hashes (fake adapter, zero tokens)", () => {
  test("test: the production daemon carries an empty commit and an already-present patch versus parking on a missing nonempty patch while retaining authorship, so counting a rewritten hash alone as lost work fails", async () => {
    const author = "export GIT_AUTHOR_NAME=Ada GIT_AUTHOR_EMAIL=ada@example.test GIT_AUTHOR_DATE='2026-01-02T03:04:05Z'";
    const emptyCommit = "git commit -q --allow-empty --no-gpg-sign -m empty";
    for (const variant of ["represented", "missing"] as const) {
      const runId = `run-obs1107-${variant}`;
      const { repo, fake } = setupRepo(
        [T("T1", { gates: ["build", "test", "lint", "evidence", "scope"] })],
        {
          consult: { action: "human", notes: "operator decides" },
          tasks: { T1: [
            {
              shell: `${author} && ${emptyCommit} && echo shared > shared.txt && ${COMMIT} shared && echo own > own.txt && ${COMMIT} own`,
              result: { ok: true, summary: "three commits" },
            },
            // the funded repair changes nothing but another empty commit, so the same red parks it
            { shell: `${author} && ${emptyCommit}`, result: { ok: true, summary: "repair" } },
          ] },
        },
        // green at the base, red on the worker's tree until the integration tip lands green.txt
        stringifyYaml({ gates: { build: "true", test: "[ ! -f own.txt ] || [ -f green.txt ]", lint: "true" } }),
      );
      expect((await runDaemon(repo, { adapters: [fake], runId })).human, variant).toEqual(["T1"]);
      let evs = Journal.open(repo, runId).read();
      // Dispatch site: the repair's recreation leads with the empty commit, accounts for it and keeps
      // carrying — no work-loss row and the repair is not cancelled over a commit that held nothing.
      const [first] = evs.filter((e) => e.event === "worktree-recreation" && e.taskId === "T1");
      const [empty0, shared0, own0] = first!.data.attempted as string[];
      expect(first!.data, variant).toMatchObject({ carried: [shared0, own0], accounted: [empty0] });
      expect(evs.filter((e) => e.event === "work-loss" || e.event === "repair-cancelled"), variant).toEqual([]);
      // the empty-commit repair's red is a cached COPY of one observation (OBS-1106), so it draws the
      // second bounded repair instead of tripping the fingerprint cap
      expect(evs.filter((e) => e.event === "repair-dispatch"), variant).toHaveLength(2);

      const taskRef = `tickmarkr/${runId}--T1`;
      const [shared, own, empty] = (await shOk(`git log --reverse --format=%H ${taskRef}~3..${taskRef}`, repo)).trim().split("\n");
      expect(await shOk(`git diff --quiet ${empty}^ ${empty} && echo empty`, repo), variant).toBe("empty\n");
      // A sibling lands shared.txt's exact bytes on the integration tip; in the missing variant it also
      // lands other own.txt bytes, so own's nonempty change can neither apply nor be represented.
      await landSibling(repo, runId, { "shared.txt": "shared\n", "green.txt": "green\n",
        ...(variant === "missing" ? { "own.txt": "other\n" } : {}) });

      await approve([runId, "T1", "--recheck", "--by", "op"], repo);
      const resumed = await runDaemon(repo, { adapters: [fake], runId, resume: true });
      evs = Journal.open(repo, runId).read();
      const post = evs.slice(evs.map((e) => e.event).lastIndexOf("run-resume") + 1);
      // Recheck site: every source hash is rewritten or absent — ancestry alone would call all three lost.
      const recreation = post.find((e) => e.event === "worktree-recreation" && e.taskId === "T1")!;
      expect(recreation.data.attempted, variant).toEqual([shared, own, empty]);

      if (variant === "represented") {
        expect(resumed.done).toEqual(["T1"]);
        expect(recreation.data).toMatchObject({ carried: [own], accounted: [shared, empty] });
        expect(post.filter((e) => e.event === "task-human")).toEqual([]);
        const merged = `tickmarkr/${runId}`;
        expect(await shOk(`git show ${merged}:own.txt`, repo)).toBe("own\n");
        expect(await shOk(`git show ${merged}:shared.txt`, repo)).toBe("shared\n");
        // authorship survives the carry: the rewritten commit's git author and the seat that wrote it
        expect(await shOk(`git log -1 --format='%an <%ae> %aI' ${merged} -- own.txt`, repo))
          .toBe("Ada <ada@example.test> 2026-01-02T03:04:05Z\n");
        expect(post.find((e) => e.event === "task-done" && e.taskId === "T1")!.data.authors).toEqual(["fake:fake-1"]);
      } else {
        // shared is accounted for; own is a nonempty change the destination lacks, so the carry stops there
        // and the task parks naming own first — never the already-present shared patch.
        expect(resumed.human).toEqual(["T1"]);
        expect(recreation.data).toMatchObject({ carried: [], accounted: [shared] });
        const park = post.find((e) => e.event === "task-human" && e.taskId === "T1")!;
        expect(park.data.reason).toContain("carry lost 2 of 3 verified commit(s)");
        expect(park.data.reason).toContain(`first missing: ${own!.slice(0, 10)}`);
        expect(post.filter((e) => e.event === "task-done")).toEqual([]);
      }
    }
  }, 240_000);
});

describe("T3 retry economics (fake adapter, zero tokens)", () => {
  const evsOf = (repo: string, runId: string) => Journal.open(repo, runId).read();
  const promptOf = (repo: string, runId: string, attempt: number) =>
    readFileSync(join(tickmarkrDir(repo), "runs", runId, "prompts", `T1-a${attempt}.md`), "utf8");

  // a driver whose WORKER dispatch never registers — the OBS-253 shape: the pane wedges before the
  // agent ever runs, so the attempt dies with no worker-result at all.
  const dispatchDeathDriver = (): ExecutorDriver => {
    const inner = new SubprocessDriver();
    return {
      id: "dispatch-death",
      interactive: false,
      status: inner.status.bind(inner),
      slot: inner.slot.bind(inner),
      async run(slot: Slot, cmd: string) {
        if (slot.name.startsWith("tickmarkr:worker:") || slot.name.includes("-worker-")) {
          throw new Error("pane wedged: dispatch never registered");
        }
        await inner.run(slot, cmd);
      },
      waitOutput: inner.waitOutput.bind(inner),
      waitAgentStatus: inner.waitAgentStatus.bind(inner),
      read: inner.read.bind(inner),
      notify: inner.notify.bind(inner),
      close: inner.close.bind(inner),
      worktree: inner.worktree.bind(inner),
    } as ExecutorDriver;
  };

  test("test: the third repair-eligible failure in one engagement falls back to the fresh ladder", async () => {
    // The budget is spent on the deterministic oracle, and the THIRD repair-eligible failure is a
    // REVIEW-only one — the case with its own same-channel fix retry (OBS-189). That retry is exactly
    // the round the spent budget declared too expensive to repeat, so the ladder must own it: a
    // fixture made only of oracle failures would leave that override untested.
    // Each round's failure carries different assertion content, so the failures stay repair-eligible
    // without tripping the normalized-identical fingerprint cap (the other half of this seam, below).
    const { repo, fake, scriptPath } = setupRepo(
      [T("T1", { complexity: 8, acceptance: [{ oracle: "command", command: "cat marker.txt; test -f pass.txt" }] })],
      {
        review: {
          approve: false,
          findings: [{ note: "`applyMarker` in src/mark.ts writes the wrong column", severity: "material" }],
        },
        consult: { action: "human", notes: "the ladder ran out" },
        tasks: { T1: [
          { shell: `echo one > marker.txt && ${COMMIT} m1`, result: { ok: true, summary: "a0" } },
          { shell: `echo two > marker.txt && ${COMMIT} m2`, result: { ok: true, summary: "a1" } },
          // the oracle is satisfied from here on, so REVIEW becomes the only failing gate
          { shell: `echo three > marker.txt && touch pass.txt && ${COMMIT} m3`, result: { ok: true, summary: "a2" } },
          { shell: `echo four > marker.txt && ${COMMIT} m4`, result: { ok: true, summary: "a3" } },
          { shell: `echo five > marker.txt && ${COMMIT} m5`, result: { ok: true, summary: "a4" } },
        ] },
      },
    );
    const s = await runDaemon(repo, { adapters: [fake, reviewOnlySeat(repo, scriptPath)], runId: "run-repair-budget" });
    expect(s.human).toEqual(["T1"]);
    const evs = evsOf(repo, "run-repair-budget");

    // the first two failures really were repair-eligible (same narrow battery, work carried)
    const oracleFails = evs.filter((e) => e.event === "gate-result" && e.taskId === "T1"
      && e.data.gate === "acceptance" && e.data.pass === false);
    expect(oracleFails).toHaveLength(2);
    // …and no two of them were normalized-identical, so nothing here is the fingerprint cap acting
    const shapes = new Set(oracleFails.map((e) => normalizeGateFailure(String(e.data.details))));
    expect(shapes.size).toBe(oracleFails.length);

    // exactly two repairs were funded, and exactly two dispatches carried the repair mode
    expect(evs.filter((e) => e.event === "repair-attempt" && e.taskId === "T1")).toHaveLength(2);
    const dispatches = evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1");
    expect(dispatches.filter((e) => e.data.retryMode === "repair")).toHaveLength(2);
    expect(dispatches[1]!.data.retryMode).toBe("repair");
    expect(dispatches[2]!.data.retryMode).toBe("repair");

    // the THIRD repair-eligible failure — review-only, the case that has its own fix retry — is
    // refused a repair AND refused that retry: the fresh ladder takes the rung instead.
    const exhausted = evs.filter((e) => e.event === "repair-exhausted" && e.taskId === "T1");
    expect(exhausted.length).toBeGreaterThanOrEqual(1);
    expect(exhausted[0]!.data.gates).toEqual(["review"]);      // …and it is the review round
    const escalations = evs.filter((e) => e.event === "escalation" && e.taskId === "T1");
    expect(escalations[0]!.data.repair).toBe(1);
    expect(escalations[1]!.data.repair).toBe(2);
    expect(escalations[2]!.data.repair).toBeUndefined();       // the fresh ladder owns this one
    expect(escalations[2]!.data.reviewFix).toBeUndefined();    // NOT the free same-channel review round
    expect(escalations[2]!.data.step).toBe("retry");           // ladder rung 0 …
    // … which it really did CONSUME: a review-fix round would have left the ladder standing at rung
    // 0 and drawn another free same-channel round instead of walking on.
    expect(escalations[3]!.data.step).toBe("escalate");

    // the ladder attempt is a FRESH brief: no diff content, no fix-only contract
    expect(promptOf(repo, "run-repair-budget", 1)).toContain("## Repair attempt");
    expect(promptOf(repo, "run-repair-budget", 2)).toContain("## Repair attempt");
    expect(promptOf(repo, "run-repair-budget", 3)).not.toContain("## Repair attempt");
    expect(promptOf(repo, "run-repair-budget", 3)).not.toContain("diff --git");
    expect(dispatches[3]!.data.retryMode).not.toBe("repair");
    // …and it still carries WHY the last attempt failed — a ladder rung is not an amnesia rung
    expect(promptOf(repo, "run-repair-budget", 3)).toContain("applyMarker");
  }, 180_000);

  test("test: a funded repair whose battery died at the test gate before reaching the review gate it was funded for is not charged so a third repair is still funded and the repair-exhausted row names per repair the funded gates the gate reached and the gate it died at whereas the shipped counter that charges every repair-attempt row and names only the last round's failing gates fails", async () => {
    const runId = "run-repair-reached";
    // v2.6.7 T1 (closed order table): semantics precede the full job, so a round dies at the test gate
    // before its review only through an admitted attributed test-red diagnostic. The task's suite is a
    // real vitest file whose red names its failing file, a full-provenance red on record attributes it,
    // and harness timing admits the diagnostic. The two diagnostic reds name different defects, so the
    // second is a new failure rather than a repeat; the review-funded repair 2 dies at that diagnostic.
    const testCmd = "vitest run";
    const touch = (n: string) => `echo '// ${n}' >> tests/broken.test.ts && echo ${n} > marker.txt`;
    const { repo, fake, scriptPath } = setupRepo(
      [T("T1", { status: "human", humanGate: true, complexity: 8, acceptance: [{ oracle: "command", command: "true" }] })],
      {
        review: { approve: false, findings: [{ note: "`fixReview` in src/review.ts is incomplete", severity: "material" }] },
        consult: { action: "human", notes: "repair ladder exhausted" },
        tasks: { T1: [
          { shell: `echo 'AssertionError: first defect' > broken.txt && ${touch("one")} && ${COMMIT} one`, result: { ok: true, summary: "one" } },
          { shell: `git rm -q broken.txt && ${touch("two")} && ${COMMIT} two`, result: { ok: true, summary: "two" } },
          { shell: `echo 'AssertionError: second defect' > broken.txt && ${touch("three")} && ${COMMIT} three`, result: { ok: true, summary: "three" } },
          { shell: `git rm -q broken.txt && ${touch("four")} && ${COMMIT} four`, result: { ok: true, summary: "four" } },
          { shell: `${touch("five")} && ${COMMIT} five`, result: { ok: true, summary: "five" } },
          { shell: `${touch("six")} && ${COMMIT} six`, result: { ok: true, summary: "six" } },
        ] },
      },
      `gates: { test: ${JSON.stringify(testCmd)} }\n`,
    );
    mkdirSync(join(repo, "tests"), { recursive: true });
    writeFileSync(join(repo, "tests/broken.test.ts"), [
      'import { existsSync, readFileSync } from "node:fs";',
      'import { test } from "vitest";',
      'test("defect", () => { if (existsSync("broken.txt")) throw new Error(readFileSync("broken.txt", "utf8")); });',
    ].join("\n") + "\n");
    writeFileSync(join(repo, ".gitignore"), "node_modules\n");
    symlinkSync(join(import.meta.dirname, "../../../node_modules"), join(repo, "node_modules"), "dir");
    execSync("git add -A && git commit --no-gpg-sign -qm suite", { cwd: repo });
    const journal = Journal.create(repo, runId);
    journal.append("run-start", undefined, {
      baseRef: await gitHead(repo), commands: { test: testCmd },
      graphDefinitionHash: graphDefinitionHash(loadGraph(repo)),
    });
    journal.append("gate-result", "T1", { gate: "test", pass: false, details: "FAIL tests/broken.test.ts > defect", disposition: "behavioral",
      commit: "a".repeat(40), failingFiles: ["tests/broken.test.ts"], selectionDecision: { scope: "full" } });
    journal.append("task-human", "T1", { kind: "human-gate", reason: "seed repair accounting" });
    writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({
      commands: { test: { exitCode: 0, fingerprints: [],
        fileDurations: [{ file: "tests/broken.test.ts", durationMs: 5_000 }, { file: "tests/heavy.test.ts", durationMs: 80_000 }] } },
    }));
    await approve([runId, "T1", "--review-rounds", "10", "--by", "test"], repo);
    await runDaemon(repo, { adapters: [fake, reviewOnlySeat(repo, scriptPath)], runId, resume: true });
    const events = evsOf(repo, runId);
    const repairs = events.filter((e) => e.event === "repair-attempt" && e.taskId === "T1");
    expect(repairs).toHaveLength(3);
    expect(repairs.map((e) => e.data.repair)).toEqual([1, 2, 3]);
    const exhausted = events.find((e) => e.event === "repair-exhausted" && e.taskId === "T1")!;
    expect(exhausted.data.repairs).toBe(2);
    expect(exhausted.data.reached).toEqual([
      expect.objectContaining({ repair: 1, funded: ["test"], reached: expect.arrayContaining(["test", "review"]), diedAt: "review", charged: true }),
      expect.objectContaining({ repair: 2, funded: ["review"], reached: expect.arrayContaining(["test"]), diedAt: "test", charged: false }),
      expect.objectContaining({ repair: 3, funded: ["test"], reached: expect.arrayContaining(["test", "review"]), diedAt: "review", charged: true }),
    ]);
  }, 180_000);

  test("test: a single failing test gate over landed commits earns a repair, though the evidence gate never ran", async () => {
    // runGates returns at the first red gate, so a failing test gate never reaches the evidence
    // stage and its commit list comes back empty. The repair decision must measure the landed work
    // itself, or the ruling's own test/lint case is unreachable by construction.
    const { repo, fake } = setupRepo(
      [T("T1")],
      {
        consult: { action: "human", notes: "unused" },
        tasks: { T1: [
          { shell: `echo boom > broken.txt && ${COMMIT} b1`, result: { ok: true, summary: "a0" } },
          { shell: `echo ok > fixed.txt && git rm -q broken.txt && ${COMMIT} b2`, result: { ok: true, summary: "a1" } },
        ] },
      },
      "gates: { test: 'test ! -f broken.txt' }\n",
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-repair-test-gate" });
    expect(s.done).toEqual(["T1"]);
    const evs = evsOf(repo, "run-repair-test-gate");

    const testFail = evs.find((e) => e.event === "gate-result" && e.taskId === "T1"
      && e.data.gate === "test" && e.data.pass === false)!;
    expect(testFail).toBeDefined();
    const repairs = evs.filter((e) => e.event === "repair-attempt" && e.taskId === "T1");
    expect(repairs).toHaveLength(1);
    expect(repairs[0]!.data.gates).toEqual(["test"]);
    expect(repairs[0]!.data.commits).toBe(1); // measured from the worktree, not from runGates' output
    const dispatches = evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1");
    expect(dispatches[1]!.data.retryMode).toBe("repair");
    const prompt = promptOf(repo, "run-repair-test-gate", 1);
    expect(prompt).toContain("## Repair attempt — fix ONLY what these findings name");
    expect(prompt).toContain("diff --git");
    expect(prompt).toContain("+boom");
  }, 180_000);

  test("a funded repair and a retry ban are read back from the journal, so the next dispatch keeps them across a stop", () => {
    // Both decisions govern exactly one dispatch: the next one. They are therefore journal-derived
    // rather than process-local — a stop between the decision and the dispatch (OBS-254's shape one
    // layer up) must not send a normal prompt with the findings gone, or re-run a banned assignment.
    const ev = (event: string, data: Record<string, unknown> = {}, taskId = "T1"): JournalEvent =>
      ({ ts: "2026-08-01T00:00:00.000Z", event, taskId, data });
    const funded = [ev("gate-result", { gate: "review", pass: false }), ev("repair-attempt", { findings: "review: the cap is never applied" })];
    expect(pendingRepairFindings(funded, "T1")).toBe("review: the cap is never applied");
    expect(pendingRepairFindings(funded, "T2")).toBeUndefined();                     // task-scoped
    expect(pendingRepairFindings([...funded, ev("task-dispatch")], "T1")).toBe("review: the cap is never applied"); // a dispatch that never launched keeps it
    expect(pendingRepairFindings([...funded, ev("worker-launch")], "T1")).toBeUndefined(); // spent at launch

    const capped = [ev("gate-fingerprint-cap", { gate: "acceptance", channel: "fake:fake-1" })];
    expect(activeRetryBan(capped, "T1", "fake:fake-1")).toBe("acceptance");
    expect(activeRetryBan(capped, "T1", "other:model-2")).toBeUndefined();           // channel-bound
    // and never latched: once the worker it governed has LAUNCHED, a later unrelated failure — a
    // stall, a merge conflict, a different fingerprint — is not refused under a stale ban. Expiry
    // hangs off the launch, not the pre-launch task-dispatch event: a dispatch that dies before the
    // worker starts has spent nothing, so the decision must still be there for the retry.
    expect(activeRetryBan([...capped, ev("task-dispatch")], "T1", "fake:fake-1")).toBe("acceptance");
    expect(activeRetryBan([...capped, ev("worker-launch")], "T1", "fake:fake-1")).toBeUndefined();

    // The ordinary gate-fail brief expires on the same event, for the same reason: a dispatch that
    // dies BETWEEN task-dispatch and worker-launch (readiness, setup, slot allocation) has shown the
    // worker nothing, so `--retry-failed` must still carry why the last attempt failed — and the
    // dead dispatch is itself part of that answer, not a reason to forget the rest of it.
    const gated = [
      ev("gate-result", { gate: "test", pass: false, details: "1 failed | 3 passed" }),
      ev("gate-result", { gate: "review", pass: true, details: "approved" }),
      ev("task-dispatch"),
      ev("delivery-readiness-failed", { waitedMs: 9000, transcript: "pane never came up" }),
    ];
    expect(journaledFailureBrief(gated, "T1")).toEqual([
      "test: 1 failed | 3 passed",
      "dispatch: delivery readiness failed after 9000ms; pane transcript:\npane never came up",
    ]);
    expect(journaledFailureBrief(gated, "T2")).toEqual([]);                       // task-scoped
    expect(journaledFailureBrief([...gated, ev("worker-launch")], "T1")).toEqual([]); // spent at launch
    // A park binding alone cannot waive a gate: no failed gate belongs to this post-dispatch park.
    const park = { line: gated.length + 1, ts: "2026-08-01T00:00:00.000Z" };
    expect(journaledFailureBrief([...gated, ev("task-human", { kind: "gate-fail" }), ev("task-approved", { release: "gate-satisfied", park })], "T1")).toHaveLength(2);
    expect(journaledFailureBrief([...gated, ev("task-human", { kind: "gate-fail" }), ev("task-approved", { release: "gate-satisfied" })], "T1"))
      .toHaveLength(2); // an unbound waive is refused and retires nothing

    // The ONE pre-launch invariant covers the terminal exception path too: task-dispatch does not
    // spend information, task-failed contributes its exact dispatch error, and only an actual launch
    // spends it. A non-dispatch task failure is not manufactured into dispatch guidance.
    const dispatchError = "Error: pane wedged: dispatch never registered";
    const died = [
      ev("task-dispatch"),
      ev("task-failed", { kind: "dispatch", error: dispatchError }),
    ];
    expect(journaledFailureBrief(died, "T1")).toEqual([`dispatch: ${dispatchError}`]);
    expect(journaledFailureBrief([...died, ev("worker-launch")], "T1")).toEqual([]);
    expect(journaledFailureBrief([
      ev("task-dispatch"),
      ev("task-failed", { kind: "gate-fail", error: dispatchError }),
    ], "T1")).toEqual([]);
  });

  test("test: every blocking review and judge result journals structured findings with class, path and symbol", async () => {
    // 1) a blocking JUDGE verdict
    const judged = setupRepo([T("T1")], {
      judge: {
        pass: false,
        criteria: [{ criterion: "c1", met: false, reason: "src/a.ts must define `parseThing`" }],
        comments: [{ path: "src/a.ts", line: 12, body: "`parseThing` is missing" }],
      },
      consult: { action: "human", notes: "judge rejected" },
      tasks: { T1: [{ shell: `echo x > x.txt && ${COMMIT} x`, result: { ok: true, summary: "x" } }] },
    });
    await runDaemon(judged.repo, { adapters: [judged.fake], runId: "run-findings-judge" });
    const judgeFail = evsOf(judged.repo, "run-findings-judge").find((e) => e.event === "gate-result"
      && e.taskId === "T1" && e.data.gate === "acceptance" && e.data.pass === false)!;
    expect(judgeFail).toBeDefined();
    const judgeFindings = judgeFail.data.findings as Array<Record<string, string>>;
    // exact identities, never "a string is present": class, path and symbol each name something real
    expect(judgeFindings.map((f) => f.fingerprint)).toEqual([
      "acceptance:unmet|src/a.ts|parseThing",
      "acceptance:anchored|src/a.ts|parseThing",
    ]);
    for (const f of judgeFindings) expect(f.note.length).toBeGreaterThan(0); // the judge's own bytes survive

    // 2) a blocking REVIEW verdict
    const reviewed = setupRepo([T("T1", { complexity: 8, acceptance: [{ oracle: "command", command: "true" }] })], {
      review: {
        approve: false,
        findings: [{ note: "`renderRow` in src/ui/row.ts drops the last column", severity: "material" }],
        comments: [{ path: "src/ui/row.ts", line: 88, body: "off-by-one in `renderRow`" }],
      },
      consult: { action: "human", notes: "review rejected" },
      tasks: { T1: [{ shell: `echo y > y.txt && ${COMMIT} y`, result: { ok: true, summary: "y" } }] },
    });
    await runDaemon(reviewed.repo, { adapters: [reviewed.fake], runId: "run-findings-review" });
    const reviewFail = evsOf(reviewed.repo, "run-findings-review").find((e) => e.event === "gate-result"
      && e.taskId === "T1" && e.data.gate === "review" && e.data.pass === false)!;
    expect(reviewFail).toBeDefined();
    const reviewFindings = reviewFail.data.findings as Array<Record<string, string>>;
    expect(reviewFindings.map((f) => f.fingerprint)).toEqual([
      "review:material|src/ui/row.ts|renderRow",
      "review:anchored|src/ui/row.ts|renderRow",
    ]);
    for (const f of reviewFindings) expect(f.note.length).toBeGreaterThan(0); // the reviewer's own bytes survive

    // a PASSING result carries no findings — the structure exists to describe blocking ones
    const passed = evsOf(reviewed.repo, "run-findings-review").find((e) => e.event === "gate-result"
      && e.taskId === "T1" && e.data.pass === true)!;
    expect(passed.data.findings).toBeUndefined();

    // Rule: a finding's path is its OWN evidence path. An inline path therefore resolves; an anchor
    // belonging to another finding and the task's declared scope never substitute for a pathless row.
    // The latter fails closed as the explicit non-empty UNIDENTIFIED sentinel.
    const pathless = "✗ c2: the brief is never carried\njudge verdict pass=false";
    expect(structuredFindings("acceptance", "✗ c2: src/a.ts never carries the brief")[0])
      .toMatchObject({ class: "acceptance:unmet", path: "src/a.ts", symbol: "c2" });
    const unrelatedEvidence = structuredFindings("acceptance",
      `${pathless}\n\n## Anchored review\n- src/b.ts:42 — another finding in \`renderB\``, ["src/a.ts", "src/b.ts"]);
    expect(unrelatedEvidence.find((f) => f.class === "acceptance:unmet"))
      .toMatchObject({ path: UNIDENTIFIED, symbol: "c2" });
    expect(unrelatedEvidence.filter((f) => f.class === "acceptance:unmet")).toHaveLength(1);
    expect(unrelatedEvidence.find((f) => f.class === "acceptance:anchored"))
      .toMatchObject({ path: "src/b.ts", symbol: "renderB" });
    // a review note naming no code identity still gets a stable symbol of its own — its own words,
    // volatile tokens swept out, so the same note one line lower is still the same finding
    const bare = (line: number) => structuredFindings("review",
      `- [material] this silently drops the operator's brief, see src/run/daemon.ts:${line}`, ["src/run/daemon.ts"])[0]!;
    expect(bare(42).path).toBe("src/run/daemon.ts");
    expect(bare(42).symbol).not.toBe(UNIDENTIFIED);
    expect(bare(42).fingerprint).toBe(bare(913).fingerprint);
    // UNIDENTIFIED survives for the one residual it describes: nothing, anywhere, names a file
    expect(structuredFindings("acceptance", pathless)[0]!.path).toBe(UNIDENTIFIED);
    // the criterion id survives a rephrased reason — the same unmet criterion is the same finding
    expect(structuredFindings("acceptance", "✗ c2: put another way, nothing carries the brief", ["src/a.ts"])[0]!.fingerprint)
      .toBe(structuredFindings("acceptance", pathless, ["src/a.ts"])[0]!.fingerprint);

    // R4 identity: line numbers are EVIDENCE, not identity — the same finding one line lower keeps
    // its fingerprint, while a different symbol in the same file is a different finding.
    const at = (line: number, symbol = "renderRow") => structuredFindings("review", [
      "reviewer x:y (v): requested changes (1 material)",
      `- [material] \`${symbol}\` in src/ui/row.ts drops the last column`,
      "",
      "## Anchored review",
      `- src/ui/row.ts:${line} — off-by-one in \`${symbol}\``,
    ].join("\n"));
    expect(at(88).map((f) => f.fingerprint)).toEqual(at(412).map((f) => f.fingerprint));
    expect(at(88, "renderCell").map((f) => f.fingerprint)).not.toEqual(at(88).map((f) => f.fingerprint));
  }, 180_000);

  test("test: two normalized-identical failures of one gate on one task force a consult and ban an identical retry, with normalization proven across a fixture corpus of >=6 volatile-token classes — absolute and tmp paths, line and column numbers, durations and timestamps, ANSI styling, run and worktree identifiers, memory addresses — and a failure differing in assertion content never normalizing identical", async () => {
    // ── part 1: the corpus. Each pair differs ONLY in one class of volatile token. ──
    const corpus: Array<{ volatile: string; a: string; b: string }> = [
      {
        volatile: "absolute and tmp paths",
        a: "AssertionError: expected true to be false at /private/var/folders/9j/T/tickmarkr-repo-Ab3xY/src/run/daemon.ts",
        b: "AssertionError: expected true to be false at /tmp/tickmarkr-repo-Zq7Kd/src/run/daemon.ts",
      },
      {
        volatile: "line and column numbers",
        a: "FAIL tests/run/daemon.test.ts:412:9 — expected 3 to be 4",
        b: "FAIL tests/run/daemon.test.ts:87:31 — expected 3 to be 4",
      },
      {
        volatile: "durations",
        a: "Tests 1 failed | 146 passed (147) in 7.41s",
        b: "Tests 1 failed | 146 passed (147) in 12.02s",
      },
      {
        volatile: "timestamps",
        a: "worker-result 2026-08-01T12:21:55.109Z — no trailer",
        b: "worker-result 2026-07-31T19:29:21.884Z — no trailer",
      },
      {
        volatile: "quoted ordinary diagnostic paths",
        a: "ENOENT: no such file, open '/tmp/wt-a/src/a.ts'",
        b: "ENOENT: no such file, open '/tmp/wt-b/src/a.ts'",
      },
      {
        volatile: "absolute paths outside marker roots with the same file",
        a: "ENOENT: no such file, open '/Users/k/repo/lib/parse.js'",
        b: "ENOENT: no such file, open '/home/runner/project/pkg/parse.js'",
      },
      {
        volatile: "quoted ordinary diagnostic timestamps with offsets",
        a: "worker died at '2026-08-01T12:21:55.109+03:00' before launch",
        b: "worker died at '2026-07-31T19:29:21.884-04:00' before launch",
      },
      {
        volatile: "ANSI styling",
        a: "\u001b[31mFAIL\u001b[39m evidence: worker committed nothing",
        b: "FAIL evidence: worker committed nothing",
      },
      {
        volatile: "run and worktree identifiers",
        a: "ran in /w/tickmarkr-run-20260801-122155--T1 for run-20260801-122155 at 4d48a1163fce",
        b: "ran in /w/tickmarkr-run-20260731-192921--T1 for run-20260731-192921 at 27cf0685aa91",
      },
      {
        volatile: "memory addresses",
        a: "Segmentation fault at 0x00007ffee3b2a180 while linking node_modules",
        b: "Segmentation fault at 0x00007fb41c0e9d40 while linking node_modules",
      },
    ];
    expect(corpus.length).toBeGreaterThanOrEqual(6);
    for (const { volatile, a, b } of corpus) {
      expect(normalizeGateFailure(a), volatile).toBe(normalizeGateFailure(b));
    }
    // the guard on the other side: assertion CONTENT is never normalized away — including content
    // that is itself path-shaped or line-shaped, which is where a naive volatile-token sweep turns
    // two different defects into one and bans a retry that was never redundant.
    const differs: Array<[string, string, string]> = [
      ["numbers", "AssertionError: expected 3 to be 4", "AssertionError: expected 3 to be 5"],
      ["exit codes", "oracle failed: $ npm test (exit 1)", "oracle failed: $ npm test (exit 2)"],
      ["symbols", "- [material] `renderRow` drops the last column", "- [material] `renderCell` drops the last column"],
      ["path-VALUED assertions", "AssertionError: expected '/api/v1/users' to be '/api/v2/orders'", "AssertionError: expected '/api/v3/carts' to be '/api/v4/items'"],
      ["unquoted path-valued assertions", "expected /api/v1/users to be /api/v2/orders", "expected /api/v3/carts to be /api/v4/items"],
      ["line-VALUED assertions", "AssertionError: expected 'src/a.ts:12' to be 'src/a.ts:34'", "AssertionError: expected 'src/a.ts:56' to be 'src/a.ts:78'"],
      ["quoted absolute paths asserted as payload",
        "AssertionError: expected '/tmp/actual-a/src/a.ts' to be '/tmp/want/src/a.ts'",
        "AssertionError: expected '/tmp/actual-b/src/a.ts' to be '/tmp/want/src/a.ts'"],
      ["which file failed", "FAIL tests/run/daemon.test.ts:412 — expected 3 to be 4", "FAIL tests/run/journal.test.ts:412 — expected 3 to be 4"],
      ["absolute paths outside the marker roots",
        "ENOENT: no such file or directory, open '/Users/k/repo/lib/parse.js'",
        "ENOENT: no such file or directory, open '/Users/k/repo/lib/render.js'"],
      // whitespace INSIDE a payload is asserted content: a collapse applied to the whole line erased
      // it, so a formatter defect and an alignment defect became one identity and banned a retry
      ["whitespace inside an asserted value", 'expected "a  b" to be "c"', 'expected "a b" to be "c"'],
      ["asserted indentation", "expected '  indented' to equal '\tindented'", "expected ' indented' to equal '\tindented'"],
    ];
    for (const [what, a, b] of differs) {
      expect(normalizeGateFailure(a), what).not.toBe(normalizeGateFailure(b));
    }
    // …and an English contraction does not open a quoted span that swallows the volatile half
    expect(normalizeGateFailure("the worker's diff at /tmp/wt-aaa/src/a.ts and the judge's verdict"))
      .toBe(normalizeGateFailure("the worker's diff at /tmp/wt-bbb/src/a.ts and the judge's verdict"));

    // ── part 2: the live seam. The same defect twice, wearing different volatile tokens. ──
    const { repo, fake } = setupRepo(
      [T("T1", { acceptance: [{ oracle: "command", command: "cat boom.txt; exit 1" }] })],
      {
        consult: { action: "retry", notes: "try that again" }, // a retry verdict the ban must refuse
        tasks: { T1: [
          // attempt 0 commits nothing: the evidence gate fails and the LADDER spends its rung 0, so
          // the identical pair below is judged from a rung the ladder has already walked past — the
          // cap tests the shape of the next move, never which rung the task happens to stand on.
          { shell: "true", result: { ok: true, summary: "nothing" } },
          { shell: `printf 'expected true at /tmp/wt-1111/src/a.ts:12:3 in 1.1s\\n' > boom.txt && ${COMMIT} b1`, result: { ok: true, summary: "a1" } },
          { shell: `printf 'expected true at /tmp/wt-2222/src/a.ts:99:7 in 9.9s\\n' > boom.txt && ${COMMIT} b2`, result: { ok: true, summary: "a2" } },
        ] },
      },
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-fingerprint-cap" });
    expect(s.human).toEqual(["T1"]);
    const evs = evsOf(repo, "run-fingerprint-cap");

    const fails = evs.filter((e) => e.event === "gate-result" && e.taskId === "T1"
      && e.data.gate === "acceptance" && e.data.pass === false);
    expect(fails.length).toBeGreaterThanOrEqual(2);
    // the raw bytes really did differ — otherwise this fixture proves nothing about normalization
    expect(String(fails[0]!.data.details)).not.toBe(String(fails[1]!.data.details));
    expect(normalizeGateFailure(String(fails[0]!.data.details)))
      .toBe(normalizeGateFailure(String(fails[1]!.data.details)));

    // the cap fired on the second identical one, taking the round the ladder was about to buy
    const cap = evs.filter((e) => e.event === "gate-fingerprint-cap" && e.taskId === "T1");
    expect(cap).toHaveLength(1);
    expect(cap[0]!.data.gate).toBe("acceptance");
    expect(cap[0]!.data.occurrences).toBe(GATE_FINGERPRINT_CAP);
    expect(cap[0]!.data.retrySameBanned).toBe(true);
    // it forced a consult of its own, immediately, and that consult's retry verdict was refused:
    // escalation (the rung the cap spent) → consult-verdict → retry-same-banned, back to back.
    const capAt = evs.indexOf(cap[0]!);
    // Cleanup evidence may be interleaved; retry decisions retain their order.
    expect(evs.slice(capAt + 1).filter((e) => e.event !== "worker-process-reaped").slice(0, 3).map((e) => e.event))
      .toEqual(["escalation", "consult-verdict", "retry-same-banned"]);
    expect(evs[capAt + 2]!.data.action).toBe("retry");   // the consult DID say retry …

    // … and the ban refused an identical one: the next dispatch is a different channel, never the
    // same channel on the same brief.
    const banned = evs.filter((e) => e.event === "retry-same-banned" && e.taskId === "T1");
    expect(banned).toHaveLength(cap.length);            // every cap banned exactly one identical retry
    expect(banned.every((e) => e.data.gate === "acceptance")).toBe(true);
    expect(banned[0]!.data.to).not.toBe(banned[0]!.data.from);
    const afterBan = evs.slice(evs.indexOf(banned[0]!)).find((e) => e.event === "task-dispatch" && e.taskId === "T1")!;
    const key = (a: unknown) => `${(a as { adapter: string }).adapter}:${(a as { model: string }).model}`;
    expect(key(afterBan.data.assignment)).toBe(banned[0]!.data.to);

    // The cap SPENDS the rung the ladder would have spent rather than skipping it, so a task that
    // cannot converge still reaches exhaustion on exactly the budget it always had — the cap can
    // never hand a stuck task extra rounds. Rung 0 went to the evidence failure before any of this,
    // so the cap fired from rung 1: a mid-ladder position, not the ladder's starting one.
    const rungs = evs.filter((e) => e.event === "escalation" && e.taskId === "T1");
    expect(rungs.map((e) => e.data.step)).toEqual(["retry", "retry", "escalate", "retry", "consult", "human"]);
    expect(rungs[0]!.data.repair).toBeUndefined();       // ladder rung 0 (the evidence failure)
    expect(rungs[1]!.data.repair).toBe(1);               // a repair — it consumes no rung
    expect(rungs[2]!.data.fingerprintCap).toBe(true);    // the cap took rung 1 (escalate) and spent it
    expect(rungs[3]!.data.repair).toBe(2);               // the second and last funded repair
    // then the ladder's own end, on its own budget — the cap bought nothing extra
    expect(evs.filter((e) => e.taskId === "T1" && e.event !== "worker-process-reaped" && !(e.event === "worktree-preserved" && e.data.by)).at(-1)!.event).toBe("task-human");

    // ── and the rerouted retry still knows WHY the last attempt failed ──
    // The consult's guidance is ADDED to the brief the journal already holds, never swapped for it:
    // no retry discards information the journal already holds about the previous failure.
    const rerouted = promptOf(repo, "run-fingerprint-cap", 3);
    expect(rerouted).toContain("## Previous attempt failed gates — fix these specifically");
    expect(rerouted).toContain(String(fails[1]!.data.details));  // the journalled failure bytes …
    expect(rerouted).toContain("try that again");                // … alongside the consult guidance
  }, 180_000);

  test("a terminal cap consult vetoes an identical retry but not a rung that already changes channel", async () => {
    // Rule: a terminal cap consult vetoes a same-channel retry, but it cannot veto an `escalate`
    // rung that already satisfies the cap's ban by changing channel. These two fixtures assert both
    // directions at the boundary: retry parks; escalate continues on a different assignment.
    const { repo, fake } = setupRepo(
      [T("T1", { acceptance: [{ oracle: "command", command: "cat boom.txt; exit 1" }] })],
      {
        consult: { action: "human", notes: "cannot adjudicate" }, // terminal: neither retry nor reroute
        tasks: { T1: [
          { shell: `printf 'expected true at /tmp/wt-1111/src/a.ts:12:3 in 1.1s\\n' > boom.txt && ${COMMIT} b1`, result: { ok: true, summary: "a0" } },
          { shell: `printf 'expected true at /tmp/wt-2222/src/a.ts:99:7 in 9.9s\\n' > boom.txt && ${COMMIT} b2`, result: { ok: true, summary: "a1" } },
        ] },
      },
    );
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-cap-terminal" });
    expect(s.human).toEqual(["T1"]);
    const evs = evsOf(repo, "run-cap-terminal");

    const cap = evs.filter((e) => e.event === "gate-fingerprint-cap" && e.taskId === "T1");
    expect(cap).toHaveLength(1);
    const capAt = evs.indexOf(cap[0]!);
    // The dangerous shape really is the one under test: rung `retry`, then a TERMINAL verdict.
    expect(evs[capAt + 1]!.data.step).toBe("retry");
    expect(evs[capAt + 1]!.data.fingerprintCap).toBe(true);
    expect(evs[capAt + 2]!.event).toBe("consult-verdict");
    expect(evs[capAt + 2]!.data.action).toBe("human");
    expect(evs[capAt + 2]!.data.capAdvisory).toBeUndefined();
    expect(evs[capAt + 3]!.event).toBe("task-human");
    expect(evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toHaveLength(2);
    expect(evs.slice(capAt).some((e) => e.event === "retry-same-banned" && e.taskId === "T1")).toBe(false);

    const escalated = setupRepo(
      [T("T1")],
      {
        consult: { action: "human", notes: "cannot adjudicate" },
        tasks: { T1: [
          { shell: "true", result: { ok: true, summary: "no commit one" } },
          { shell: "true", result: { ok: true, summary: "no commit two" } },
          { shell: `echo fixed > fixed.txt && ${COMMIT} fixed`, result: { ok: true, summary: "different channel fixed it" } },
        ] },
      },
    );
    const moved = await runDaemon(escalated.repo, { adapters: [escalated.fake], runId: "run-cap-terminal-escalate" });
    expect(moved.done).toEqual(["T1"]);
    const movedEvents = evsOf(escalated.repo, "run-cap-terminal-escalate");
    const movedCap = movedEvents.find((e) => e.event === "gate-fingerprint-cap" && e.taskId === "T1")!;
    const movedCapAt = movedEvents.indexOf(movedCap);
    expect(movedEvents[movedCapAt + 1]!.data.step).toBe("escalate");
    expect(movedEvents[movedCapAt + 2]).toMatchObject({
      event: "consult-verdict",
      data: { action: "human", capAdvisory: true },
    });
    expect(movedEvents.slice(movedCapAt).some((e) => e.event === "task-human" && e.taskId === "T1")).toBe(false);
    const movedDispatches = movedEvents.filter((e) => e.event === "task-dispatch" && e.taskId === "T1");
    expect(movedDispatches).toHaveLength(3);
    const assignmentKey = (e: JournalEvent) => {
      const a = e.data.assignment as { adapter: string; model: string };
      return `${a.adapter}:${a.model}`;
    };
    expect(assignmentKey(movedDispatches[2]!)).not.toBe(assignmentKey(movedDispatches[1]!));
  }, 180_000);

  test("a repair is cancelled when the recreated worktree loses the commits it was funded on", async () => {
    // Repair eligibility is decided one attempt BEFORE the carry that has to hold it. When the
    // recreation drops a landed commit — a concurrently advanced integration tip, a cherry-pick
    // conflict — a fix-only contract would quote a diff whose implementation is missing and forbid
    // the worker from rebuilding the rest. The precondition is therefore re-validated after the
    // carry, and the fresh ladder owns that dispatch instead.
    const { repo, fake } = setupRepo(
      [T("T1", { acceptance: [{ oracle: "command", command: "test -f pass.txt" }] })],
      {
        consult: { action: "human", notes: "a cancelled repair must not need a consult" },
        tasks: { T1: [
          { shell: `echo impl > impl.txt && ${COMMIT} impl`, result: { ok: true, summary: "a0" } },
          { shell: `touch pass.txt && ${COMMIT} pass`, result: { ok: true, summary: "a1" } },
        ] },
      },
    );
    const inner = new SubprocessDriver();
    let recreations = 0;
    const carryLosingDriver = {
      id: "carry-loss",
      interactive: false,
      status: inner.status.bind(inner),
      slot: inner.slot.bind(inner),
      run: inner.run.bind(inner),
      waitOutput: inner.waitOutput.bind(inner),
      waitAgentStatus: inner.waitAgentStatus.bind(inner),
      read: inner.read.bind(inner),
      notify: inner.notify.bind(inner),
      close: inner.close.bind(inner),
      async worktree(root: string, branch: string, base: string) {
        const wt = await inner.worktree(root, branch, base);
        // the RETRY's recreation lands a conflicting commit first, so cherry-picking attempt 0's
        // landed work onto it fails — the OBS-212 shape, reproduced deterministically
        if (branch.endsWith("--T1") && recreations++ === 1) {
          execSync("printf 'clobber\\n' > impl.txt && git add -A && git commit -q --no-gpg-sign -m clobber", { cwd: wt });
        }
        return wt;
      },
    } as unknown as ExecutorDriver;

    await runDaemon(repo, { adapters: [fake], runId: "run-repair-carry-loss", driver: carryLosingDriver });
    const evs = evsOf(repo, "run-repair-carry-loss");

    // the repair really was funded, and the carry really did lose the commit it was funded on
    expect(evs.filter((e) => e.event === "repair-attempt" && e.taskId === "T1")).toHaveLength(1);
    const loss = evs.find((e) => e.event === "work-loss" && e.taskId === "T1")!;
    expect(loss).toBeDefined();
    expect((loss.data.lost as string[]).length).toBeGreaterThan(0);

    // …so no fix-only prompt was built over the incomplete tree
    const cancelled = evs.filter((e) => e.event === "repair-cancelled" && e.taskId === "T1");
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]!.data.lost).toEqual(loss.data.lost);
    expect(evs.filter((e) => e.event === "repair-dispatch" && e.taskId === "T1")).toHaveLength(0);
    const prompt = promptOf(repo, "run-repair-carry-loss", 1);
    expect(prompt).not.toContain("## Repair attempt");
    expect(prompt).not.toContain("### The work under review");
    // the launch event names what the worker actually received, not the mode intended before the carry
    const launch = evs.filter((e) => e.event === "worker-launch" && e.taskId === "T1");
    expect(launch[1]!.data.retryMode).toBe("fresh");
    // …and the retry still knows why the last attempt failed — cancelling a repair is not amnesia
    expect(prompt).toContain("## Previous attempt failed gates — fix these specifically");
    expect(prompt).toContain("oracle failed");
  }, 180_000);

  test("no retry discards information the journal already holds about why the last attempt failed", async () => {
    // One run that walks EVERY kind of re-dispatch this seam can produce — repair, repair, the fresh
    // ladder's retry, an escalate onto another channel, and a consult verdict of retry — and asserts
    // the same thing of each: the prompt reproduces the gate-result bytes the journal already holds
    // for the attempt before it. The consult round is the one that used to lose them, by replacing
    // the brief with its own guidance rather than adding to it.
    const { repo, fake, scriptPath } = setupRepo(
      [T("T1", { acceptance: [{ oracle: "command", command: "cat marker.txt; test -f pass.txt" }] })],
      {
        consult: { action: "retry", notes: "commit the marker file this time" },
        tasks: { T1: [
          { shell: `echo one > marker.txt && ${COMMIT} m1`, result: { ok: true, summary: "a0" } },
          { shell: `echo two > marker.txt && ${COMMIT} m2`, result: { ok: true, summary: "a1" } },
          { shell: `echo three > marker.txt && ${COMMIT} m3`, result: { ok: true, summary: "a2" } },
          { shell: `echo four > marker.txt && ${COMMIT} m4`, result: { ok: true, summary: "a3" } },
          { shell: `echo five > marker.txt && ${COMMIT} m5`, result: { ok: true, summary: "a4" } },
          { shell: `touch pass.txt && ${COMMIT} pass`, result: { ok: true, summary: "a5" } },
        ] },
      },
    );
    const s = await runDaemon(repo, { adapters: [fake, reviewOnlySeat(repo, scriptPath)], runId: "run-no-amnesia" });
    expect(s.done).toEqual(["T1"]);
    const evs = evsOf(repo, "run-no-amnesia");

    // every kind of re-dispatch really did occur in this one run
    const modes = evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1").map((e) => e.data.retryMode);
    expect(modes.slice(1, 3)).toEqual(["repair", "repair"]);
    const steps = evs.filter((e) => e.event === "escalation" && e.taskId === "T1").map((e) => e.data.step);
    expect(steps).toEqual(["retry", "retry", "retry", "escalate", "consult"]);
    expect(evs.filter((e) => e.event === "consult-verdict" && e.data.action === "retry")).toHaveLength(1);

    // …and not one of them dropped the failure bytes the journal was already holding
    const fails = evs.filter((e) => e.event === "gate-result" && e.taskId === "T1" && e.data.pass === false);
    expect(fails).toHaveLength(5);
    fails.forEach((f, i) => {
      expect(promptOf(repo, "run-no-amnesia", i + 1), `attempt ${i + 1}`).toContain(String(f.data.details));
    });
    // the consult round carries its guidance ON TOP of them, never instead of them
    expect(promptOf(repo, "run-no-amnesia", 5)).toContain("commit the marker file this time");
  }, 180_000);

  test("test: a dispatch death before worker-result followed by retry-failed reproduces the upheld finding bytes exactly", async () => {
    const runId = "run-obs254";
    const { repo, fake, scriptPath } = setupRepo(
      [T("T1", { complexity: 8, acceptance: [{ oracle: "command", command: "true" }] })],
      {
        review: {
          approve: false,
          findings: [{ note: "`applyBudget` in src/run/budget.ts ignores the configured cap", severity: "material" }],
          comments: [{ path: "src/run/budget.ts", line: 42, body: "cap is read but never applied in `applyBudget`" }],
        },
        consult: { action: "human", notes: "review park" },
        tasks: { T1: [{ shell: `echo v > v.txt && ${COMMIT} v`, result: { ok: true, summary: "v" } }] },
      },
    );
    closingReview(fake, scriptPath, "reraised");
    // 1) the reviewer requests changes until the engagement's round cap parks the task
    const first = await runDaemon(repo, { adapters: [fake], runId });
    expect(first.human).toEqual(["T1"]);
    const upheldDetails = String([...evsOf(repo, runId)].reverse().find((e) => e.event === "gate-result"
      && e.taskId === "T1" && e.data.gate === "review" && e.data.pass === false)!.data.details);
    expect(upheldDetails).toContain("applyBudget");

    // This is also where an identically-repeating REVIEW failure lands, and why the fingerprint cap
    // leaves that one gate to REVIEW_ROUND_CAP: the rounds here are normalized-identical, so an
    // uncapped review WOULD be the loop the cap exists to stop — but the round cap already stopped it
    // in two, and stopped it at the OPERATOR rather than at a consult. Pre-empting a strictly tighter
    // bound would trade a human decision for an LLM round, which is the trade backwards.
    const reviewFails = evsOf(repo, runId).filter((e) => e.event === "gate-result"
      && e.taskId === "T1" && e.data.gate === "review" && e.data.pass === false);
    expect(reviewFails).toHaveLength(2); // REVIEW_ROUND_CAP
    expect(new Set(reviewFails.map((e) => normalizeGateFailure(String(e.data.details)))).size).toBe(1);
    expect(evsOf(repo, runId).some((e) => e.event === "gate-fingerprint-cap")).toBe(false);

    // 2) the operator sides WITH the reviewer and funds one fixed attempt
    await approve([runId, "T1", "--by", "test", "--uphold"], repo);

    // 3) that funded attempt dies at dispatch — the dangerous case: BEFORE any worker-result
    await runDaemon(repo, { adapters: [fake], runId, resume: true, driver: dispatchDeathDriver() });
    const afterDeath = evsOf(repo, runId);
    expect(recordedTaskFailureKind(afterDeath, "T1")).toBe("dispatch");
    const lastDispatch = afterDeath.map((e) => e.event).lastIndexOf("task-dispatch");
    expect(afterDeath.slice(lastDispatch).some((e) => e.event === "worker-result")).toBe(false);

    // a stale prompt must not be able to answer for the retry
    const promptPath = join(tickmarkrDir(repo), "runs", runId, "prompts", "T1-a0.md");
    writeFileSync(promptPath, "STALE — no dispatch happened\n");
    const dispatchesBefore = afterDeath.filter((e) => e.event === "task-dispatch" && e.taskId === "T1").length;

    // 4) the prescribed recovery
    await runDaemon(repo, { adapters: [fake], runId, resume: true, retryFailed: true });
    const evs = evsOf(repo, runId);
    expect(evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1").length).toBeGreaterThan(dispatchesBefore);

    // the retry reproduces the upheld finding BYTES — never a heading over an empty section
    const prompt = readFileSync(promptPath, "utf8");
    expect(existsSync(join(tickmarkrDir(repo), "runs", runId, "prompts", "T1-a0-engagement-0.md"))).toBe(true);
    expect(readFileSync(join(tickmarkrDir(repo), "runs", runId, "prompts", "T1-a0-engagement-1.md"), "utf8"))
      .toBe("STALE — no dispatch happened\n");
    expect(prompt).not.toContain("STALE");
    expect(prompt).toContain("## Previous attempt failed gates — fix these specifically");
    expect(prompt).toContain("The operator UPHELD the reviewer's findings");
    expect(prompt).toContain(upheldDetails);
    expect(prompt).toContain("`applyBudget` in src/run/budget.ts ignores the configured cap");
    const dispatchError = String([...afterDeath].reverse().find((e) => e.event === "task-failed"
      && e.taskId === "T1")!.data.error);
    expect(dispatchError).toBe("Error: pane wedged: dispatch never registered");
    expect(prompt).toContain(`dispatch: ${dispatchError}`);
  }, 240_000);
});

// T6: a review finding is a property of the TASK. Both carries the daemon had were ATTEMPT-scoped —
// the funded repair (spent at the next worker-launch, budgeted at two per engagement) and the
// journaled failure brief (reset at that same launch) — so the moment one attempt failed for a reason
// the reviewer never named, the outstanding finding stopped travelling and every later dispatch
// re-derived the task from the spec and landed on the same gap the reviewer had already anchored.
const FINDING = "`applyMarker` in src/mark.ts writes the wrong column";
const evsOf = (repo: string, runId: string) => Journal.open(repo, runId).read();
const promptPath = (repo: string, runId: string, attempt: number) =>
  join(tickmarkrDir(repo), "runs", runId, "prompts", `T1-a${attempt}.md`);

test("test: a revival holding both an upheld review and consult guidance carries both briefs each exactly once while a carry that swaps or duplicates either brief fails", async () => {
  const runId = "run-consult-upheld-carry";
  const consultGuidance = "Re-run from the amended task definition.\nKeep the reviewer fix in place.";
  const consultReason = "the parked task needs the amended scope and the upheld fix";
  const consultNotes = "RAW CONSULT NOTES: do not paste this prose into the worker brief";
  const reviewDetails = `reviewer fake:fake-2 (fake-b): requested changes (1 material)\n- [material] ${FINDING}`;
  const { repo, fake, scriptPath } = setupRepo(
    [T("T1")],
    {
      tasks: {
        T1: [{ shell: `mkdir -p src && echo fixed > src/mark.ts && ${COMMIT} fixed`, result: { ok: true, summary: "fixed" } }],
      },
    },
  );
  closingReview(fake, scriptPath, "resolved");
  const j = Journal.create(repo, runId);
  j.append("run-start", undefined, {
    baseRef: await gitHead(repo),
    commands: {},
    graphDefinitionHash: graphDefinitionHash(loadGraph(repo)),
  });
  writeFileSync(join(j.dir, "baseline.json"), JSON.stringify({ commands: {} }));
  j.append("task-dispatch", "T1", { attempt: 0, assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" } });
  j.append("gate-result", "T1", {
    gate: "review",
    pass: false,
    details: reviewDetails,
    findings: structuredFindings("review", reviewDetails),
  });
  j.append("consult-verdict", "T1", {
    action: "human",
    reason: consultReason,
    guidance: consultGuidance,
    notes: consultNotes,
  });
  j.append("task-human", "T1", { kind: "gate-fail", reason: "parked after consult" });
  // OBS-1178: the uphold answers the park it is bound to; an unbound one is refused and funds no brief.
  j.append("task-approved", "T1", { by: "op", release: REVIEW_UPHELD_RELEASE, gate: "review", park: j.newestBinding("T1") });

  const summary = await runDaemon(repo, { adapters: [fake], runId, resume: true });
  expect(summary.done).toEqual(["T1"]);
  const evs = evsOf(repo, runId);
  const dispatch = evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1").at(-1)!;
  expect(dispatch.data.carriedConsultGuidance).toEqual({
    action: "human",
    reason: consultReason,
    guidance: consultGuidance,
  });
  expect((dispatch.data.carriedFindings as StructuredFinding[]).map((f) => f.note)).toEqual([FINDING]);
  expect(outstandingConsultGuidance(evs.slice(0, evs.indexOf(dispatch)), "T1")).toEqual({
    action: "human",
    reason: consultReason,
    guidance: consultGuidance,
  });

  const prompt = readFileSync(promptPath(repo, runId, dispatch.data.attempt as number), "utf8");
  const count = (needle: string) => prompt.split(needle).length - 1;
  expect(count("The operator UPHELD the reviewer's findings")).toBe(1);
  expect(count(FINDING)).toBe(1);
  expect(count("- Action: human")).toBe(1);
  expect(count(`- Reason: ${consultReason}`)).toBe(1);
  expect(count("- Re-run from the amended task definition.")).toBe(1);
  expect(count("- Keep the reviewer fix in place.")).toBe(1);
  expect(prompt).not.toContain(consultNotes);
}, 120_000);

describe("T6 outstanding review findings (fake adapter, zero tokens)", () => {
  const runId = "run-outstanding-finding";

  // The worker dispatch that dies BEFORE any worker runs — OBS-253's shape, and the death the goal
  // names: no worker-result, no gate row of any kind, so the attempt produces no verdict at all.
  const deathOnWorkerDispatch = (nth: number): ExecutorDriver => {
    const inner = new SubprocessDriver();
    let seen = 0;
    return {
      id: "dispatch-death",
      interactive: false,
      status: inner.status.bind(inner),
      slot: inner.slot.bind(inner),
      async run(slot: Slot, cmd: string) {
        const worker = slot.name.startsWith("tickmarkr:worker:") || slot.name.includes("-worker-");
        if (worker && ++seen === nth) throw new Error("pane wedged: dispatch never registered");
        await inner.run(slot, cmd);
      },
      waitOutput: inner.waitOutput.bind(inner),
      waitAgentStatus: inner.waitAgentStatus.bind(inner),
      read: inner.read.bind(inner),
      notify: inner.notify.bind(inner),
      close: inner.close.bind(inner),
      worktree: inner.worktree.bind(inner),
    } as ExecutorDriver;
  };

  // ONE run, the shape the goal describes end to end:
  //   a0 commits            → the reviewer anchors a material finding (repair 1 of 2 is funded)
  //   a1 repairs, breaks the lint gate → the round fails for a reason that never mentions the finding
  //                           (v2.6.5 T6: lint, because a review-driven repair reviews before its test
  //                           screen; the cheap battery still runs before review in every order)
  //   a2 dies at dispatch   → no worker-result, no gate result: no verdict at all
  //   resume --retry-failed → the dispatch after the death, rebuilt by a FRESH process from the
  //                           journal alone, so no loop-local brief can answer for it
  let repo = "";
  let evs: JournalEvent[] = [];
  let dispatches: JournalEvent[] = [];
  let briefAfterUnrelatedFailure = "";
  let briefAfterNoVerdict = "";

  beforeAll(async () => {
    const s = setupRepo(
      [T("T1")],
      {
        review: { approve: false, findings: [{ note: FINDING, severity: "material" }] },
        consult: { action: "retry", notes: "unused — the failures here are gate and dispatch failures" },
        tasks: { T1: [
          { shell: `mkdir -p src && echo one > src/mark.ts && ${COMMIT} m1`, result: { ok: true, summary: "a0" } },
          { shell: `echo broken > broken.txt && ${COMMIT} b1`, result: { ok: true, summary: "a1" } },
          { shell: `git rm -q broken.txt && ${COMMIT} b2`, result: { ok: true, summary: "a2" } },
        ] },
      },
      "gates: { lint: 'test ! -f broken.txt' }\n",
    );
    repo = s.repo;
    await runDaemon(repo, { adapters: [s.fake], runId, driver: deathOnWorkerDispatch(3) });
    briefAfterUnrelatedFailure = readFileSync(promptPath(repo, runId, 2), "utf8");
    // `--retry-failed` re-dispatches the dead attempt as attempt 0. A stale prompt must not be able
    // to answer for it: the bytes asserted below have to be the ones this retry wrote.
    writeFileSync(promptPath(repo, runId, 0), "STALE — the retry must rebuild this brief\n");
    await runDaemon(repo, { adapters: [s.fake], runId, resume: true, retryFailed: true });
    briefAfterNoVerdict = readFileSync(promptPath(repo, runId, 0), "utf8");
    evs = evsOf(repo, runId);
    dispatches = evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1");
  }, 300_000);

  test("test: a task whose review recorded an outstanding finding and whose next attempt then fails for a reason that never mentions it hands the dispatch after that one the finding's own text; a brief carrying the previous attempt's failure bytes alone omits it and fails", () => {
    expect(dispatches).toHaveLength(4);
    // the reviewer recorded the finding on attempt 0, and it has drawn no passing review since
    const reviewFail = evs.find((e) => e.event === "gate-result" && e.taskId === "T1"
      && e.data.gate === "review" && e.data.pass === false)!;
    expect(String(reviewFail.data.details)).toContain(FINDING);
    // attempt 1 then failed the LINT gate — a reason that never mentions the finding, and one that
    // returns the battery before review is even launched, so the finding drew no second row.
    const attempt1 = evs.slice(evs.indexOf(dispatches[1]!), evs.indexOf(dispatches[2]!));
    const failed1 = attempt1.filter((e) => e.event === "gate-result" && e.data.pass === false);
    expect(failed1.map((e) => e.data.gate)).toEqual(["lint"]);
    expect(JSON.stringify(failed1)).not.toContain("applyMarker");

    // the CONTROL: the previous attempt's failure bytes are all the journaled brief carries, and it
    // omits the finding entirely — a dispatch built from them alone is an amnesia dispatch.
    const beforeDispatch = evs.slice(0, evs.indexOf(dispatches[2]!));
    const lastAttemptBytes = journaledFailureBrief(beforeDispatch, "T1").join("\n\n");
    expect(lastAttemptBytes).toContain("lint: ");
    expect(lastAttemptBytes).not.toContain("applyMarker");
    // and the funded repair — the ONE dispatch that carries findings today — carries the lint
    // findings for this round, not the reviewer's: its budget was spent on the unrelated failure.
    expect(pendingRepairFindings(beforeDispatch, "T1")).toContain("lint: ");
    expect(pendingRepairFindings(beforeDispatch, "T1")).not.toContain("applyMarker");

    // yet the dispatch AFTER that one is handed the finding's own text, verbatim
    expect(briefAfterUnrelatedFailure).toContain(FINDING);
    expect(outstandingReviewFindings(beforeDispatch, "T1").map((f) => f.note)).toEqual([FINDING]);
  });

  test("test: an attempt that produces no verdict at all still leaves the outstanding finding on the following dispatch; a carry reading only the last attempt's gate results finds none there so it carries nothing: it fails", () => {
    // attempt 2 died at dispatch: no worker ever read a word, so there is no worker-result and no
    // gate result of any kind — the attempt produced no verdict at all.
    const deadAttempt = evs.slice(evs.indexOf(dispatches[2]!), evs.indexOf(dispatches[3]!));
    expect(deadAttempt.some((e) => e.event === "worker-result")).toBe(false);
    expect(deadAttempt.filter((e) => e.event === "gate-result")).toEqual([]);
    expect(recordedTaskFailureKind(evs.slice(0, evs.indexOf(dispatches[3]!)), "T1")).toBe("dispatch");

    // the CONTROL: a carry that reads the last attempt's gate results finds none there, so it
    // carries nothing about the finding — the whole reason the run re-derives a known defect.
    const beforeRetry = evs.slice(0, evs.indexOf(dispatches[3]!));
    expect(JSON.stringify(journaledFailureBrief(beforeRetry, "T1"))).not.toContain("applyMarker");

    // the finding is a property of the task, so it is still outstanding and rides this dispatch —
    // rebuilt by a FRESH process from the journal alone, with a stale prompt overwritten to prove it
    expect(outstandingReviewFindings(beforeRetry, "T1").map((f) => f.note)).toEqual([FINDING]);
    expect(briefAfterNoVerdict).not.toContain("STALE");
    expect(briefAfterNoVerdict).toContain(FINDING);
  });

  test("test: the journal row for a dispatch carrying an outstanding finding names that finding; a row recording the dispatch without naming it leaves a carried dispatch indistinguishable from an amnesiac one: it fails", () => {
    const carried = (e: JournalEvent) => (e.data.carriedFindings as StructuredFinding[] | undefined) ?? [];
    // the CONTROL: attempt 0 dispatched before any review spoke, so nothing was outstanding and its
    // row names nothing. That is what makes the rows below evidence rather than decoration — a row
    // shape that never names a finding cannot tell a carried dispatch from an amnesiac one.
    expect(dispatches[0]!.data.carriedFindings).toBeUndefined();

    // every dispatch after the reviewer spoke names the finding it carries — by the reviewer's own
    // bytes AND by the stable identity a later reader can match rounds on.
    for (const row of dispatches.slice(1)) {
      expect(carried(row).map((f) => f.note)).toEqual([FINDING]);
      expect(carried(row).map((f) => f.fingerprint)).toEqual(["review:material|src/mark.ts|applyMarker"]);
    }
    // including the two the goal indicts: the dispatch after an unrelated failure, and the one after
    // an attempt that produced no verdict at all.
    expect(carried(dispatches[2]!)).toHaveLength(1);
    expect(carried(dispatches[3]!)).toHaveLength(1);
    // and the row's identity is the one the gate journaled, not a re-parse minted at dispatch time
    const reviewFail = evs.find((e) => e.event === "gate-result" && e.taskId === "T1"
      && e.data.gate === "review" && e.data.pass === false)!;
    expect((reviewFail.data.findings as StructuredFinding[]).map((f) => f.fingerprint))
      .toContain(carried(dispatches[3]!)[0]!.fingerprint);
  });
});

// T6 (repair): the other half of "a property of the TASK" — a finding travels until it is SETTLED,
// and then it must stop. Both halves have to be measured on a real dispatch: the fold can be perfect
// while the daemon still hands the next worker a settled finding out of a loop-local brief no reset
// clears, and that dispatch's row — re-derived from the journal, which correctly retired it — names
// nothing, so the ledger reads it as amnesiac while the prompt is anything but.
describe("T6 a settled review finding stops travelling (fake adapter, zero tokens)", () => {
  const runId = "run-finding-retired";

  // ONE task, two runs, the whole life of a finding:
  //   run A  a0/a1 draw the SAME material finding twice → the engagement's review round cap parks it
  //   approve --uphold → the operator sides WITH the reviewer and funds one fixed attempt
  //   run B  a2 carries the finding (an uphold funds it, it does not settle it), fixes it, and every
  //          gate — review included — passes … and the merge then hits a sibling's conflicting commit,
  //          so the consult retries and a2's own brief is handed to a3 unless something clears it.
  let repo = "";
  let evs: JournalEvent[] = [];
  let dispatches: JournalEvent[] = [];
  let briefUpheld = "";
  let briefAfterPass = "";

  beforeAll(async () => {
    const s = setupRepo(
      [T("T1")],
      {
        review: { approve: false, findings: [{ note: FINDING, severity: "material" }] },
        tasks: { T1: [
          { shell: `mkdir -p src && echo one > src/mark.ts && ${COMMIT} m1`, result: { ok: true, summary: "a0" } },
          { shell: `echo two >> src/mark.ts && ${COMMIT} m2`, result: { ok: true, summary: "a1" } },
        ] },
      },
    );
    repo = s.repo;
    await runDaemon(repo, { adapters: [closingReview(s.fake, s.scriptPath, "reraised"), reviewOnlySeat(s.repo, s.scriptPath)], runId });
    await approve([runId, "T1", "--uphold", "--by", "op"], repo);

    // run B's reviewer APPROVES. The first merge conflicts — the ordinary way a merge conflicts (someone else landed
    // first), made deterministic by mergeTask's test-only seam: merge-tree answers a content conflict on shared.txt.
    // 2.8.1 T2: nothing writes the integration ref from a worker step (that is a moved ref, parked infra).
    const realMerge = merge.mergeTask;
    vi.spyOn(merge, "mergeTask").mockImplementationOnce((...a: Parameters<typeof merge.mergeTask>) =>
      realMerge(a[0], a[1], a[2], a[3], a[4], a[5], (step) => step === "merge-tree"
        ? { code: 1, stdout: "CONFLICT (content): Merge conflict in shared.txt", stderr: "" } : undefined));
    writeFileSync(s.scriptPath, JSON.stringify({
      judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] },
      review: { approve: true, issues: [] },
      consult: { action: "retry", notes: "a sibling landed first — rebase onto the new tip and re-land" },
      tasks: { T1: [
        { shell: `echo worker > shared.txt && ${COMMIT} w1`,
          result: { ok: true, summary: "a2 — fixed the reviewer's finding" } },
        { shell: `echo settled > shared.txt && ${COMMIT} w2`, result: { ok: true, summary: "a3" } },
      ] },
    }));
    await runDaemon(repo, { adapters: [closingReview(new FakeAdapter(s.scriptPath), s.scriptPath, "resolved"), reviewOnlySeat(s.repo, s.scriptPath)], runId, resume: true });

    evs = evsOf(repo, runId);
    dispatches = evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1");
    briefUpheld = readFileSync(promptPath(repo, runId, dispatches[2]!.data.attempt as number), "utf8");
    briefAfterPass = readFileSync(promptPath(repo, runId, dispatches[3]!.data.attempt as number), "utf8");
  }, 300_000);

  test("test: once a later review passes on that task the finding stops appearing on subsequent dispatches; a carry that appends every finding a task ever drew repeats a resolved one forever and fails", () => {
    // the finding survived the operator's uphold — an uphold FUNDS the fix, it does not accept the
    // diff, so the very dispatch sent to fix it is handed it, by text and by the row's own name.
    expect(dispatches).toHaveLength(4);
    expect(briefUpheld).toContain(FINDING);
    expect((dispatches[2]!.data.carriedFindings as StructuredFinding[]).map((f) => f.note)).toEqual([FINDING]);

    // then a REAL later review passed on this task, and the merge conflict below is what sends the
    // task around the loop again — the one reachable path from a passing review to a new dispatch.
    const a2 = evs.slice(evs.indexOf(dispatches[2]!), evs.indexOf(dispatches[3]!));
    expect(a2.some((e) => e.event === "gate-result" && e.data.gate === "review" && e.data.pass === true)).toBe(true);
    expect(a2.some((e) => e.event === "merge-conflict")).toBe(true);

    // the dispatch AFTER that passing review carries the finding nowhere: not in its brief, and not
    // in its row — the two have to agree, or a carried dispatch and an amnesiac one look alike.
    expect(briefAfterPass).not.toContain(FINDING);
    expect(briefAfterPass).not.toContain("applyMarker");
    expect(dispatches[3]!.data.carriedFindings).toBeUndefined();
    const beforeRetry = evs.slice(0, evs.indexOf(dispatches[3]!));
    expect(outstandingReviewFindings(beforeRetry, "T1")).toEqual([]);
    // A fresh daemon seeds its prompt from these two journal folds. Both must retire the uphold on
    // the passing review; otherwise the resume-state fallback re-injects a finding the task settled.
    expect(upheldFeedbackByTask(beforeRetry).get("T1")).toBeUndefined();
    expect(Journal.open(repo, runId).replayResumeState().get("T1")?.upheldFeedback).toBeUndefined();

    // the CONTROL, and the reason this is measured on a dispatch rather than on the fold alone: the
    // journal still HOLDS every finding the task ever drew, and the process that built this brief had
    // just written the finding into the previous one. A carry that appends what the task ever drew —
    // or one that lets a brief survive the review that settled it — repeats it here and forever.
    const everDrawn = beforeRetry.filter((e) => e.taskId === "T1" && e.event === "gate-result"
      && e.data.gate === "review" && e.data.pass === false)
      .flatMap((e) => e.data.findings as StructuredFinding[]);
    expect(everDrawn.map((f) => f.note)).toEqual([FINDING, FINDING]);
  });

  test("test: an approval that funds another dispatch is not an approval that settles the reviewer's finding", () => {
    const ev = (event: string, data: Record<string, unknown> = {}, taskId = "T1"): JournalEvent =>
      ({ ts: "2026-08-01T00:00:00.000Z", event, taskId, data });
    const details = `reviewer fake:fake-2 (fake-b): requested changes (1 material)\n- [material] ${FINDING}`;
    const reviewFail = ev("gate-result", { gate: "review", pass: false, details, findings: structuredFindings("review", details) });
    const drawn = [reviewFail, ev("worker-launch"), ev("gate-result", { gate: "test", pass: true, details: "exit 0" })];
    const still = (extra: JournalEvent) => outstandingReviewFindings([...drawn, extra], "T1").map((f) => f.note);

    // outstanding across a launch and a passing gate that is not the review …
    expect(outstandingReviewFindings(drawn, "T1").map((f) => f.note)).toEqual([FINDING]);
    // … and restating it in a later round carries it ONCE, by fingerprint, not once per round
    expect(outstandingReviewFindings([...drawn, reviewFail, ev("worker-launch")], "T1")).toHaveLength(1);
    // a review that DECLINED to run states no verdict, so it neither adds nor retires
    expect(still(ev("gate-result", { gate: "review", details: "policy declined", skipped: true }))).toEqual([FINDING]);

    // Only ONE approval settles a review finding: the operator accepting the diff the reviewer
    // rejected. Every other approval buys a dispatch and says nothing about the objection — reading
    // "approved" as "settled" drops the finding at the exact moment someone paid to have it fixed.
    expect(still(ev("task-approved", { by: "op", release: REVIEW_UPHELD_RELEASE, gate: "review" }))).toEqual([FINDING]);
    expect(still(ev("task-approved", { by: "op", release: "attempt-cap" }))).toEqual([FINDING]);
    expect(still(ev("task-approved", { by: "op", release: "recheck" }))).toEqual([FINDING]);
    expect(still(ev("task-approved", { by: "op" }))).toEqual([FINDING]); // a pre-dispatch human gate
    expect(still(ev("task-approved", { by: "op", release: GATE_SATISFIED_RELEASE, gate: "test" }))).toEqual([FINDING]);
    // OBS-1178: the settling waive is the one bound to the review park it answers; unbound, it is refused and settles nothing.
    expect(still(ev("task-approved", { by: "op", release: GATE_SATISFIED_RELEASE, gate: "review" }))).toEqual([FINDING]);
    const parked = [...drawn, ev("task-human", { kind: "gate-fail" })];
    const park = { line: parked.length, ts: "2026-08-01T00:00:00.000Z" };
    expect(outstandingReviewFindings([...parked, ev("task-approved", { by: "op", release: GATE_SATISFIED_RELEASE, gate: "review", park })], "T1")).toEqual([]);
  });
});

// T2 (deferrals): the reviewer's `defer` channel is documented in the review prompt as a concern that
// is "recorded in the review, never dropped". It was recorded in ONE details string and dropped from
// everything else — the journal landed structured findings only on a BLOCKING row, and the fold that
// decides what the next dispatch carries cleared its whole open set the moment any review passed. So a
// task merged carrying a defect its own reviewer had named, in no place a later reader or a later
// worker looks. The two retirements below must stay distinguishable: a blocking finding a passing
// review genuinely settled, and a deferral that same passing review created and nothing has addressed.
//
// Repair note (attempt 2): this block's first gate red was `[vitest-worker]: Timeout calling
// "onTaskUpdate"` with NO assertion headline — the birpc-starver class vitest.config.ts documents,
// where the host answers worker RPC between reporter/coverage rendering and the fixed 60s worker->host
// timeout fires with every test green. It is NOT a verdict on this work: measured here, the block costs
// ~2.3s of this file's ~65s, and the full suite ran green (264 files / 3584 tests, zero RPC timeouts)
// under `VITEST_MAX_FORKS=6` at load average 20-32 on 18 cores. The discriminator is the headline: an
// assertion red at load is real, an assertion-free red at load is infra. Do not shrink this block to
// chase it — every attempt below is load-bearing (a1 breaks the LINT gate on purpose so the round's own
// feedback quotes neither finding, which is what makes the brief assertion read off the journal alone).
// Both fields deliberately span physical lines. review.ts renders their JSON strings into prose, so
// this pins the journal projection to logical finding boundaries instead of the first newline.
const DEFERRED = "`markColumn` in src/mark.ts is named for a row, not a column\nand the name is misleading at call sites";
const RATIONALE = "cosmetic rename no caller depends on\nand it is not worth another review round";
const DEFERRED_FINGERPRINT = "review:deferred/minor|src/mark.ts|markColumn";
const OPEN_HEADING = "## Outstanding review findings — a review has NOT passed on these yet";
const DEFER_HEADING = "## Deferred review findings — a reviewer ACCEPTED these with a rationale and did NOT block on them";

// the block a heading owns: everything up to the blank line that separates it from the next block.
const sectionUnder = (brief: string, heading: string): string => {
  const i = brief.indexOf(heading);
  if (i === -1) return "";
  const rest = brief.slice(i + heading.length);
  const end = rest.indexOf("\n\n");
  return rest.slice(0, end === -1 ? undefined : end);
};

describe("T2 a passing review does not drop what it deferred (fake adapter, zero tokens)", () => {
  const runId = "run-deferred-finding";

  // ONE task, two runs, the whole life of a deferral beside a blocking finding it must not be fused with:
  //   run A  a0 the reviewer BLOCKS on a material finding and DEFERS a second one with a rationale
  //          a1 breaks the lint gate — the battery stops before review, so the round's own feedback
  //             quotes neither finding and the next brief must carry both on the journal's evidence
  //          a2 draws the same review again → two failing review rounds → the engagement's cap parks it
  //   approve --uphold → funds one fixed attempt; an uphold settles nothing
  //   run B  a3 fixes the material finding; the review PASSES while restating the deferral
  let repo = "";
  let evs: JournalEvent[] = [];
  let briefAfterUnrelatedFailure = "";
  let briefAfterReviewFail = "";

  beforeAll(async () => {
    const s = setupRepo(
      [T("T1")],
      {
        review: { approve: false, findings: [
          { note: FINDING, severity: "material" },
          { note: DEFERRED, severity: "minor", defer: true, rationale: RATIONALE },
        ] },
        consult: { action: "retry", notes: "unused — the failures here are gate failures" },
        tasks: { T1: [
          { shell: `mkdir -p src && echo one > src/mark.ts && ${COMMIT} m1`, result: { ok: true, summary: "a0" } },
          { shell: `echo broken > broken.txt && ${COMMIT} b1`, result: { ok: true, summary: "a1" } },
          { shell: `git rm -q broken.txt && ${COMMIT} b2`, result: { ok: true, summary: "a2" } },
        ] },
      },
      "gates: { lint: 'test ! -f broken.txt' }\n",
    );
    repo = s.repo;
    await runDaemon(repo, { adapters: [closingReview(s.fake, s.scriptPath, "reraised"), reviewOnlySeat(s.repo, s.scriptPath)], runId });
    // the dispatch AFTER the lint-gate round: its own feedback quotes neither finding, so whatever it
    // says about them it says on the journal's evidence alone. Read here, before run B can reuse a
    // prompt path for the same attempt number.
    const runA = evsOf(repo, runId);
    const afterTestFail = runA.slice(
      runA.findIndex((e) => e.event === "gate-result" && e.data.gate === "lint" && e.data.pass === false),
    ).find((e) => e.event === "task-dispatch" && e.taskId === "T1")!;
    briefAfterUnrelatedFailure = readFileSync(promptPath(repo, runId, afterTestFail.data.attempt as number), "utf8");
    // and the ORDINARY path: the dispatch immediately after the failing review, whose own raw bytes
    // quote both findings. This is the common case — nothing unrelated has to fail for a worker to
    // be handed a deferral, so the truthful heading has to hold here or it holds almost nowhere.
    const afterReviewFail = runA.slice(
      runA.findIndex((e) => e.event === "gate-result" && e.data.gate === "review" && e.data.pass === false),
    ).find((e) => e.event === "task-dispatch" && e.taskId === "T1")!;
    briefAfterReviewFail = readFileSync(promptPath(repo, runId, afterReviewFail.data.attempt as number), "utf8");

    await approve([runId, "T1", "--uphold", "--by", "op"], repo);
    // run B's reviewer APPROVES — and restates the concern it is still not blocking on.
    writeFileSync(s.scriptPath, JSON.stringify({
      judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] },
      review: { approve: true, findings: [{ note: DEFERRED, severity: "minor", defer: true, rationale: RATIONALE }] },
      consult: { action: "retry", notes: "unused" },
      tasks: { T1: [
        { shell: `echo two >> src/mark.ts && ${COMMIT} m3`, result: { ok: true, summary: "a3 — fixed the material finding" } },
      ] },
    }));
    await runDaemon(repo, { adapters: [closingReview(new FakeAdapter(s.scriptPath), s.scriptPath, "resolved"), reviewOnlySeat(s.repo, s.scriptPath)], runId, resume: true });
    evs = evsOf(repo, runId);
  }, 300_000);

  const passingReviewRow = () => evs.filter((e) => e.event === "gate-result" && e.taskId === "T1"
    && e.data.gate === "review" && e.data.pass === true).at(-1)!;

  test("test: a review that passes while recording a deferred finding lands that finding on its own journal row structured, so a reader matching rounds has an identity and not a prose blob; a row that carries the deferral only inside its details text leaves every structured reader blind and: it fails", () => {
    const row = passingReviewRow();
    expect(row).toBeDefined();
    // the row is a PASS — the projection that used to be the ONLY writer of structured findings fires
    // exclusively on a blocking row, so on this one it wrote nothing and the prose below was the whole
    // record: the reviewer's own bytes, with no identity any later round could be matched against.
    expect(row.data.pass).toBe(true);
    expect(String(row.data.details)).toContain(DEFERRED);
    expect(String(row.data.details)).toContain(RATIONALE);

    const rows = row.data.findings as StructuredFinding[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.class).toBe("review:deferred/minor");
    expect(rows[0]!.path).toBe("src/mark.ts");
    expect(rows[0]!.symbol).toBe("markColumn");
    expect(rows[0]!.fingerprint).toBe(DEFERRED_FINGERPRINT);
    expect(rows[0]!.note).toBe(DEFERRED);
    expect(rows[0]!.rationale).toBe(RATIONALE); // accepted WITH its complete rationale, separate from identity
    // and the identity a later reader matches rounds on is the row's own, not one re-parsed at read time
    expect(outstandingReviewFindings(evs, "T1").map((f) => f.fingerprint)).toEqual([DEFERRED_FINGERPRINT]);
    // the CONTROL: this is not blanket noise on every green row — a passing gate with nothing deferred
    // still carries no findings, so the presence of the array IS the deferral and not decoration.
    const otherGreens = evs.filter((e) => e.event === "gate-result" && e.taskId === "T1"
      && e.data.pass === true && e.data.gate !== "review");
    expect(otherGreens.length).toBeGreaterThan(0);
    expect(otherGreens.every((e) => e.data.findings === undefined)).toBe(true);
  });

  test("test: the fold that decides what a dispatch carries retains a passing review's own deferred finding and retires the blocking findings that same review settled, so the two retirements are visible apart in one journal; a fold clearing both, or retaining both, collapses them and: it fails", () => {
    const passIdx = evs.indexOf(passingReviewRow());
    // BEFORE the passing review both are outstanding: the material one the reviewer blocked on, and
    // the deferral it recorded in the same verdict.
    const before = outstandingReviewFindings(evs.slice(0, passIdx), "T1");
    expect(before.map((f) => f.note)).toEqual([FINDING, DEFERRED]);

    // AFTER it, exactly one survives — and it is the one nothing has addressed. A fold that clears
    // both drops a defect the reviewer named; a fold that retains both hands the next worker a
    // blocking finding a review has already passed on.
    const after = outstandingReviewFindings(evs.slice(0, passIdx + 1), "T1");
    expect(after.map((f) => f.fingerprint)).toEqual([DEFERRED_FINGERPRINT]);
    expect(after[0]!.note).toBe(DEFERRED);
    expect(after[0]!.rationale).toBe(RATIONALE);

    // and the retention does not depend on that pass RESTATING it. A later review that passes while
    // saying nothing about the deferral is SILENT about it, not settling it: nothing fixed the
    // concern, and a reviewer waving work through is not the operator release that accepts it.
    // Retiring on omission would drop the finding on the very next round — the same silent drop by
    // a different door, and one no fixture that always restates the deferral can see.
    const silentPass: JournalEvent = { ts: "2026-08-01T00:00:00.000Z", event: "gate-result", taskId: "T1",
      data: { gate: "review", pass: true, details: "reviewer fake:fake-2 (fake-b): approved" } };
    expect(outstandingReviewFindings([...evs.slice(0, passIdx + 1), silentPass], "T1").map((f) => f.fingerprint))
      .toEqual([DEFERRED_FINGERPRINT]);

    // the CONTROL, and why the retirement is a decision rather than an absence: the same journal still
    // HOLDS the material finding, structured, on the rows that drew it — twice.
    const everBlocked = evs.slice(0, passIdx)
      .filter((e) => e.event === "gate-result" && e.taskId === "T1" && e.data.gate === "review" && e.data.pass === false)
      .flatMap((e) => e.data.findings as StructuredFinding[])
      .filter((f) => f.note.includes(FINDING));
    expect(everBlocked.length).toBeGreaterThanOrEqual(2);
  });

  test("test: the dispatch brief presents a deferred finding as accepted-with-rationale and a blocking one as awaiting a passing review, each under a heading true of it; one heading covering both restates about the deferral the falsehood this task removes and: it fails", () => {
    // the CONTROL: the round before this dispatch failed on `lint` alone — the battery returns before
    // review even launches — so this brief's own feedback quotes neither finding and both headings
    // below are written off the journal's evidence.
    expect(briefAfterUnrelatedFailure).toContain("lint: ");
    const open = sectionUnder(briefAfterUnrelatedFailure, OPEN_HEADING);
    const deferred = sectionUnder(briefAfterUnrelatedFailure, DEFER_HEADING);
    expect(open).not.toBe("");
    expect(deferred).not.toBe("");

    // the blocking finding is awaiting a passing review, and appears ONLY there …
    expect(open).toContain(FINDING);
    expect(open).not.toContain(DEFERRED);
    // … and the deferral is presented as accepted, with the rationale it was accepted on, ONLY there.
    expect(deferred).toContain(DEFERRED);
    expect(deferred).toContain(RATIONALE);
    expect(deferred).not.toContain(FINDING);

    // The SAME truth on the ordinary immediate review-repair retry, and this is the harder half: that
    // round's own raw review bytes quote BOTH findings, and they ride in under a repair brief that
    // labels them failing findings. Deduping the heading away because the note is
    // "already quoted" leaves the deferral standing as blocking — the falsehood, restated. So the
    // blocking finding is quoted there truthfully, and the deferral appears nowhere before its own
    // heading.
    expect(briefAfterReviewFail).toContain("## Repair attempt — make the rule these findings name hold");
    expect(briefAfterReviewFail).toContain(FINDING);
    expect(sectionUnder(briefAfterReviewFail, DEFER_HEADING)).toContain(DEFERRED);
    expect(briefAfterReviewFail.split(DEFER_HEADING)[0]).not.toContain(DEFERRED);
    expect(sectionUnder(briefAfterReviewFail, DEFER_HEADING)).toContain(RATIONALE);
  });

  test("test: the operator release that accepts the review gate itself clears a deferred finding, and an attempt-cap release, a recheck, a plain human gate and a release naming another gate each keep it; reading any approval as a settle drops a finding the operator never saw and: it fails", () => {
    const ev = (event: string, data: Record<string, unknown> = {}, taskId = "T1"): JournalEvent =>
      ({ ts: "2026-08-01T00:00:00.000Z", event, taskId, data });
    const details = `reviewer fake:fake-2 (fake-b): approved (1 deferred)\n- [deferred/minor] ${DEFERRED} — rationale: ${RATIONALE}`;
    const passed = ev("gate-result", { gate: "review", pass: true, details, findings: deferredReviewFindings(details) });
    const drawn = [passed, ev("worker-launch"), ev("gate-result", { gate: "test", pass: true, details: "exit 0" })];
    const still = (extra: JournalEvent) => outstandingReviewFindings([...drawn, extra], "T1").map((f) => f.fingerprint);

    // outstanding across a launch and a passing gate that is not the review …
    expect(outstandingReviewFindings(drawn, "T1").map((f) => f.fingerprint)).toEqual([DEFERRED_FINGERPRINT]);
    // … and a reviewer restating the same deferral round after round carries it ONCE, by fingerprint:
    // its bound is the release below, never a round count that lets deferrals accumulate.
    expect(outstandingReviewFindings([...drawn, passed, ev("worker-launch"), passed], "T1")).toHaveLength(1);

    // No explicit backticked/callable symbol: the stable fallback comes from the note alone. A later
    // review can revise a multiline rationale without changing identity or accumulating another row;
    // Map.set re-seats the concern with the newest accepted explanation.
    const proseNote = "src/mark.ts uses a misleading label for the selected column";
    const firstRationale = "safe to leave while callers still use the old name";
    const revisedRationale = "the label remains cosmetic\nand the compatibility caller still needs it";
    const deferredPass = (rationale: string): JournalEvent => {
      const detail = `reviewer fake:fake-2 (fake-b): approved (1 deferred)\n- [deferred/minor] ${proseNote} — rationale: ${rationale}`;
      return ev("gate-result", { gate: "review", pass: true, details: detail, findings: deferredReviewFindings(detail) });
    };
    const first = deferredReviewFindings(String(deferredPass(firstRationale).data.details))[0]!;
    const revised = deferredReviewFindings(String(deferredPass(revisedRationale).data.details))[0]!;
    expect(first.note).toBe(proseNote);
    expect(first.rationale).toBe(firstRationale);
    expect(revised.fingerprint).toBe(first.fingerprint);
    const reseated = outstandingReviewFindings(
      [deferredPass(firstRationale), ev("worker-launch"), deferredPass(revisedRationale)], "T1",
    );
    expect(reseated).toHaveLength(1);
    expect(reseated[0]!.note).toBe(proseNote);
    expect(reseated[0]!.rationale).toBe(revisedRationale);

    // Only ONE approval settles it: the operator accepting the review gate itself — the moment a human
    // actually looked at what the reviewer waved through. Every other approval funds a dispatch and
    // says nothing about the deferral, so reading it as a settle drops a finding the operator never saw.
    expect(still(ev("task-approved", { by: "op", release: REVIEW_UPHELD_RELEASE, gate: "review" }))).toEqual([DEFERRED_FINGERPRINT]);
    expect(still(ev("task-approved", { by: "op", release: "attempt-cap" }))).toEqual([DEFERRED_FINGERPRINT]);
    expect(still(ev("task-approved", { by: "op", release: "recheck" }))).toEqual([DEFERRED_FINGERPRINT]);
    expect(still(ev("task-approved", { by: "op" }))).toEqual([DEFERRED_FINGERPRINT]); // a pre-dispatch human gate
    expect(still(ev("task-approved", { by: "op", release: GATE_SATISFIED_RELEASE, gate: "test" }))).toEqual([DEFERRED_FINGERPRINT]);
    // OBS-1178: the settling waive is the one bound to the review park it answers; unbound, it is refused and settles nothing.
    expect(still(ev("task-approved", { by: "op", release: GATE_SATISFIED_RELEASE, gate: "review" }))).toEqual([DEFERRED_FINGERPRINT]);
    const parked = [...drawn, ev("gate-result", { gate: "review", pass: false }), ev("task-human", { kind: "gate-fail" })];
    const park = { line: parked.length, ts: "2026-08-01T00:00:00.000Z" };
    expect(outstandingReviewFindings([...parked, ev("task-approved", { by: "op", release: GATE_SATISFIED_RELEASE, gate: "review", park })], "T1")).toEqual([]);
  });
});

describe("RT-2 red replay", () => {
  test("test: a repair attempt whose gate subject digest equals the previous attempt's red gate-result digest journals a gate-replayed row naming that attempt and the replayed gate, runs no gate command, and parks or escalates exactly as the prior red did, while a repair attempt on a different digest runs every declared gate command, so an unchanged tree that re-runs the battery fails", async () => {
    for (const changed of [false, true]) {
      const runId = "run-red-replay";
      const { repo, fake } = setupRepo(
        [T("T1", { acceptance: [{ oracle: "command", command: "echo 'ASSERT marker is broken'; exit 1" }] })],
        {
          consult: { action: "human", notes: "repair needs an operator" },
          tasks: { T1: [
            { shell: `echo one > marker.txt && ${COMMIT} first`, result: { ok: true, summary: "first" } },
            { shell: changed ? `echo two > marker.txt && ${COMMIT} second` : "true",
              result: { ok: false, summary: "cannot repair" } },
          ] },
        },
      );
      const log = join(repo, "gate-commands.log");
      const command = (gate: string) => `if test -f marker.txt; then echo ${gate} >> ${shq(log)}; fi`;
      writeFileSync(join(tickmarkrDir(repo), "config.yaml"),
        `judge: { adapter: fake, model: fake-1 }\nconsult: { adapter: fake, model: fake-1 }\ngates: ${JSON.stringify({
          build: command("build"), test: command("test"), lint: command("lint"),
        })}\n`);
      const summary = await runDaemon(repo, { adapters: [fake], runId });
      expect(summary.human).toEqual(["T1"]);
      const events = Journal.open(repo, runId).read();
      const rows = events.filter((e) => e.event === "gate-result");
      const prior = rows.filter((e) => e.data.attempt === 0);
      const next = rows.filter((e) => e.data.attempt === 1);
      expect(prior.some((e) => e.data.pass === false)).toBe(true);
      expect(next.map((e) => [e.data.gate, e.data.pass]))
        .toEqual(prior.map((e) => [e.data.gate, e.data.pass]));
      const replayed = events.filter((e) => e.event === "gate-replayed");
      if (changed) {
        expect(next[0]!.data.commit).not.toBe(prior[0]!.data.commit);
        expect(replayed).toEqual([]);
      } else {
        expect(next.map((e) => e.data.details)).toEqual(prior.map((e) => e.data.details));
        expect(next.every((e) => e.data.replayedFromAttempt === 0 && e.data.durationMs === undefined)).toBe(true);
        expect(next[0]!.data.commit).toBe(prior[0]!.data.commit);
        const replayed1 = replayed.filter((e) => e.data.attempt === 1);
        expect(replayed1.map((e) => e.data.gate)).toEqual(prior.map((e) => e.data.gate));
        expect(replayed1.every((e) => e.data.priorAttempt === 0 && e.data.commit === prior[0]!.data.commit)).toBe(true);
        // The replayed red is dispositioned exactly as the prior red was — the ordinary next repair on
        // the same gates. Being a COPY of that red (OBS-1106), it never reaches the fingerprint cap by
        // itself: the cap waits for a second FRESH execution of the same failure.
        const repairs = events.filter((e) => e.event === "repair-attempt");
        expect(repairs.slice(0, 2).map((e) => e.data.charge)).toEqual([1, 2]);
        expect(repairs[1]!.data.gates).toEqual(repairs[0]!.data.gates);
        const cap = events.findIndex((e) => e.event === "gate-fingerprint-cap");
        const freshReds = events.flatMap((e, i) => e.event === "gate-result" && e.data.gate === "acceptance" && e.data.pass === false
          && e.data.replayedFromAttempt === undefined && e.data.reused !== true ? [i] : []);
        expect(freshReds.length).toBeGreaterThanOrEqual(2);
        expect(cap).toBeGreaterThan(freshReds[1]!);
      }
      const commands = readFileSync(log, "utf8").trim().split("\n");
      // v2.6.7 T1 (closed order table): the acceptance oracle's decisive red ends each round before any
      // test payload, so the trace holds the cheap commands only
      if (changed) expect(commands).toEqual(["build", "lint", "build", "lint"]);
      else {
        expect(commands.slice(0, 2)).toEqual(["build", "lint"]);
        expect(commands).not.toContain("test");
        // every build the log records belongs to a battery that executed; no replay ran a command
        expect(commands.filter((c) => c === "build")).toHaveLength(rows.filter((e) => e.data.gate === "build"
          && e.data.replayedFromAttempt === undefined && e.data.reused !== true).length);
      }
      expect(events.filter((e) => e.event === "gate-fingerprint-cap")).toHaveLength(1);
    }
  }, 120_000);

  test("test: a worker result that is not ok with a summary naming a repository path outside the task's files[] produces a park reason carrying that path as a files[] repair hint, while a not-ok result whose summary names no path produces a park reason with no hint, so a refusal text that never reaches the park reason fails", async () => {
    for (const summary of ["needs tests/cli/brand-surfaces.test.ts outside the allowlist", "cannot repair", "cannot repair src/mark.ts"]) {
      const { repo, fake } = setupRepo(
        [T("T1", { files: ["src/**"], acceptance: [{ oracle: "command", command: "echo 'ASSERT broken'; exit 1" }] })],
        {
          consult: { action: "human", notes: "repair needs an operator" },
          tasks: { T1: [
            { shell: `mkdir -p src && echo one > src/mark.ts && ${COMMIT} first`, result: { ok: true, summary: "first" } },
            { shell: "true", result: { ok: false, summary } },
          ] },
        },
      );
      // A refusal hint must resolve in the repository before the daemon offers approval.
      mkdirSync(join(repo, "tests/cli"), { recursive: true });
      writeFileSync(join(repo, "tests/cli/brand-surfaces.test.ts"), "// tracked test\n");
      execSync("git add tests && git commit --no-gpg-sign -qm fixture", { cwd: repo });
      await runDaemon(repo, { adapters: [fake], runId: "run-refusal-hint" });
      const park = Journal.open(repo, "run-refusal-hint").read().find((e) => e.event === "task-human")!;
      expect(park, JSON.stringify(Journal.open(repo, "run-refusal-hint").read().slice(-5))).toBeDefined();
      if (summary.includes("outside")) {
        expect(park.data.reason).toContain("files[] repair hint: tests/cli/brand-surfaces.test.ts");
      } else {
        expect(park.data.reason).not.toContain("files[] repair hint");
      }
    }
  }, 120_000);
});

// F (D-718): the daemon's failover reads the router's one exclusion meaning. fake-alias ranks ahead of
// fake-2 (same tier and cost, earlier in discovery order), so only the probed identity it shares with the
// tried fake-1 can move the retry to fake-2; unprobed, it is neutral and stays eligible by its raw key.
describe("F (D-718) probed-identity failover (fake adapter, zero tokens)", () => {
  const aliasRetry = async (runId: string, aliasIdentity: string | undefined) => {
    const { repo, fake } = setupRepo([T("T1")], {
      consult: { action: "retry", notes: "a no-trailer exit is not a channel verdict" },
      tasks: { T1: [
        { shell: "echo 'usage limit reached for this model'; exit 1" },
        { shell: `echo ok > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "ok" } },
      ] },
    });
    fake.channels = () => [
      { adapter: "fake", vendor: "fake-a", model: "fake-1", channel: "sub", tier: "frontier" },
      { adapter: "fake", vendor: "fake-a", model: "fake-alias", channel: "api", tier: "frontier" },
      { adapter: "fake", vendor: "fake-b", model: "fake-2", channel: "api", tier: "frontier" },
    ];
    const identities: Record<string, string | undefined> = { "fake-1": "fake-served-1", "fake-alias": aliasIdentity, "fake-2": "fake-served-2" };
    fake.probe = async () => ({
      installed: true, authed: true, version: "fake", models: Object.keys(identities),
      modelAuth: Object.fromEntries(Object.entries(identities).map(([model, identity]) =>
        [model, { authed: true, probedAt: "2026-09-29T00:00:00.000Z", ...(identity ? { identity } : {}) }])),
    });
    const s = await runDaemon(repo, { adapters: [fake], runId });
    expect(s.done).toEqual(["T1"]);
    const evs = Journal.open(repo, runId).read();
    const dispatches = evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1")
      .map((e) => { const a = e.data.assignment as { adapter: string; model: string }; return `${a.adapter}:${a.model}`; });
    const failover = evs.find((e) => e.event === "quota-failover" && e.taskId === "T1")?.data as { from: string; to: string | null } | undefined;
    return { dispatches, failover };
  };

  test("runDaemon retry after tried fake-1 dispatches fake-2 rather than fake-alias carrying the same probed identity while an unprobed fake-alias stays eligible by raw key", async () => {
    const probed = await aliasRetry("run-d718-probed-alias", "fake-served-1");
    expect(probed.failover).toMatchObject({ from: "fake:fake-1", to: "fake:fake-2" });
    expect(probed.dispatches).toEqual(["fake:fake-1", "fake:fake-2"]);

    const unprobed = await aliasRetry("run-d718-unprobed-alias", undefined);
    expect(unprobed.failover).toMatchObject({ from: "fake:fake-1", to: "fake:fake-alias" });
    expect(unprobed.dispatches).toEqual(["fake:fake-1", "fake:fake-alias"]);
  }, 240_000);
});

describe("ES-2 daemon tier climb", () => {
  const fixture = (options: { pin?: boolean; off?: boolean; unowned?: boolean; refusal?: boolean; quota?: boolean; infra?: boolean; changing?: boolean; collateral?: boolean } = {}) => {
    const made = setupRepo([T("T1", {
      files: ["src/a.ts"],
      ...(options.pin ? { routingHints: { pin: { via: "fake", model: "fake-1" } } } : {}),
      // v2.6.7 T1: semantics precede the test gate, so the infra fixture's oracle passes and its round reaches the infra test
      acceptance: [{ oracle: "command", command: options.infra ? "true" : options.changing ? "cat src/a.ts; exit 1" : `echo 'expected true in ${options.unowned ? "elsewhere/b.ts" : "src/a.ts"}'; exit 1` }],
    })], {
      consult: { action: "human", notes: "exhausted" },
      tasks: { T1: Array.from({ length: 7 }, (_, i) => ({
        shell: options.quota && i === 0 ? "echo 'rate limit exceeded'; exit 1"
          : options.refusal ? "true" : `mkdir -p src && echo value${i} > src/a.ts && ${options.collateral ? "echo collateral > README.md && " : ""}${COMMIT} change${i}`,
        ...(options.quota && i === 0 ? {} : { result: { ok: !options.refusal, summary: options.refusal ? "Cannot edit elsewhere/b.ts outside files[] allowlist" : "done" } }),
        // OBS-547 (Leg-2 T3 material): every dispatch is PHYSICALLY metered so the park rows below can
        // prove who is charged for it — an unchargeable diagnostic park must not count the dispatch.
        usage: { input: 10 + i, output: 1 },
      })) },
    }, `approvalWindowMs: 1\nrouting: { escalateTier: ${options.off ? "off" : "on"} }\n${options.infra ? "gates: { test: \"test ! -f src/a.ts || { echo SIGKILL; exit 137; }\" }\n" : ""}`);
    made.fake.channels = () => [
      { adapter: "fake", vendor: "fake-a", model: "fake-1", channel: "sub", tier: "mid" },
      { adapter: "fake", vendor: "fake-b", model: "fake-2", channel: "sub", tier: "mid" },
      { adapter: "fake", vendor: "fake-c", model: "fake-3", channel: "api", tier: "frontier" },
      { adapter: "fake", vendor: "fake-d", model: "fake-4", channel: "api", tier: "frontier" },
    ];
    made.fake.probe = async () => ({ installed: true, authed: true, version: "fake", models: ["fake-1", "fake-2", "fake-3", "fake-4"], modelAuth: authedModels(["fake-1", "fake-2", "fake-3", "fake-4"]) });
    // v2.5.6 T5 (OBS-1007 add.4): the extractor accepts only paths present in the tree or the diff, so the
    // unowned path this fixture's oracle names must be a REAL file — a bare token in prose is not a path.
    mkdirSync(join(made.repo, "elsewhere"), { recursive: true });
    writeFileSync(join(made.repo, "elsewhere/b.ts"), "export const b = 1;\n");
    execSync("git add elsewhere && git commit --no-gpg-sign -qm elsewhere", { cwd: made.repo });
    return made;
  };

  test("disabled tier escalation lets a pinned fingerprint cap and changing reds reach consult without a pin hold", async () => {
    for (const changing of [false, true]) {
      const { repo, fake } = fixture({ pin: true, off: true, changing });
      const runId = `run-es2-pin-off-${changing}`;
      await runDaemon(repo, { adapters: [fake], runId });
      const rows = Journal.open(repo, runId).read();
      expect(rows.filter((e) => e.event === "tier-escalated")).toHaveLength(0);
      expect(rows.some((e) => e.event === "consult-verdict")).toBe(true);
      expect(rows.filter((e) => e.event === "task-human").some((e) => String(e.data.reason).includes("pin fake:fake-1 held:"))).toBe(false);
      expect(rows.some((e) => e.event === (changing ? "repair-exhausted" : "gate-fingerprint-cap"))).toBe(true);
    }
  }, 120_000);

  test("an unowned diagnostic cannot hide unpredicted scope collateral or rewind its chargeable attempt", async () => {
    const { repo, fake } = fixture({ unowned: true, collateral: true, off: true });
    const runId = "run-es2-mixed-scope";
    // The live scope screen normally ends the battery early. Supply a mixed battery at
    // the gate boundary while retaining the real scope gate's collateral attribution.
    const runGates = gateRunner.runGates;
    const mixed = vi.spyOn(gateRunner, "runGates").mockImplementation(async (task, ctx) => {
      const round = await runGates(task, ctx);
      const diagnostic = { gate: "acceptance" as const, pass: false, details: "expected true in elsewhere/b.ts" };
      await ctx.onGate?.({ phase: "end", gate: "acceptance", result: diagnostic });
      return { ...round, results: [...round.results, diagnostic] };
    });
    try {
      await runDaemon(repo, { adapters: [fake], runId });
    } finally {
      mixed.mockRestore();
    }
    const journal = Journal.open(repo, runId);
    const rows = journal.read();
    expect(rows.some((e) => e.event === "gate-result" && e.data.gate === "acceptance" && e.data.pass === false && String(e.data.details).includes("elsewhere/b.ts"))).toBe(true);
    expect(rows.find((e) => e.event === "collateral-miss")?.data.unpredicted).toEqual(["README.md"]);
    expect(rows.filter((e) => e.event === "scope-authoring")).toHaveLength(0);
    const charged = journal.readTelemetry().find((row) => row.taskId === "T1");
    expect(charged).toBeDefined();
    expect(charged?.parkKind).not.toBe("authoring");
    expect(charged?.attempts).toBeGreaterThan(0);
    expect(charged?.gateFails).toBeGreaterThan(0);
  }, 60_000);

  test("test: a task on a mid channel whose deterministic gate fails identically twice journals tier-escalated naming the cause the gate the fingerprint mid to frontier and the pool before and its next dispatch runs on a frontier channel with provenance naming the climb, a repair-exhausted task climbs the same way, and a later exhaustion on the same task journals no second climb, so a ladder that redraws the same tier after the cap fails", async () => {
    for (const kind of ["repeat", "repair", "changing", "off"] as const) {
      const { repo, fake } = fixture({ changing: kind === "changing" || kind === "repair", off: kind === "off" });
      const runId = `run-es2-${kind}`;
      if (kind === "repair") {
        const j = Journal.create(repo, runId);
        j.append("run-start", undefined, { baseRef: await gitHead(repo), commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
        for (let repair = 1; repair <= 2; repair++) {
          j.append("repair-attempt", "T1", { repair, gates: ["acceptance"] });
          j.append("worker-launch", "T1", {});
          j.append("gate-result", "T1", { gate: "acceptance", pass: false, details: `old red ${repair}` });
        }
        writeFileSync(join(j.dir, "baseline.json"), JSON.stringify({ commands: {} }));
      }
      await runDaemon(repo, { adapters: [fake], runId, resume: kind === "repair" });
      const rows = Journal.open(repo, runId).read();
      const climbs = rows.filter((e) => e.event === "tier-escalated");
      if (kind === "off") { expect(climbs).toHaveLength(0); continue; }
      expect(climbs).toHaveLength(1);
      const climb = climbs[0]!;
      expect(climb.data).toMatchObject({ cause: kind === "repeat" ? "gate-fingerprint-cap" : "repair-exhausted", gate: "acceptance", from: "fake:fake-1", to: "fake:fake-3", costDelta: 3 });
      const red = rows.slice(0, rows.indexOf(climb)).reverse().find((e) => e.event === "gate-result" && e.data.gate === "acceptance")!;
      expect(climb.data.fingerprint).toBe(normalizeGateFailure(String(red.data.details)).slice(0, 500));
      expect(climb.data.fromTier).toBe("mid");
      expect(climb.data.toTier).toBe("frontier");
      expect(String(climb.data.fingerprint).length).toBeGreaterThan(0);
      expect(climb.data.poolBefore).toEqual(["fake:fake-2", "fake:fake-3", "fake:fake-4"]);
      const dispatch = rows.slice(rows.indexOf(climb) + 1).find((e) => e.event === "task-dispatch")!;
      expect(dispatch.data.assignment).toMatchObject({ model: "fake-3", tier: "frontier" });
      expect(dispatch.data.attempt).toBe(climb.data.attempt);
      expect(dispatch.data.provenance).toContain("tier-escalated fake:fake-1 → fake:fake-3");
      expect(dispatch.data.excludedChannels).toContain("fake:fake-2");
      expect(dispatch.data.exclusionReasons).toMatchObject({ "fake:fake-2": "tier climb skipped" });
      expect(rows.slice(rows.indexOf(dispatch)).some((e) => e.event === "repair-exhausted")).toBe(true);
    }
  }, 180_000);

  test("test: a worker result refusing a path outside files[] parks as kind scope-request naming that path with no attempt charged and no tier-escalated row, a gate red naming only unowned paths still parks as kind authoring carrying the files[] hint, and the Run view over the scope-request park shows the exact approve command with files as its diagnostic and offers no verb while a human-gate park keeps its approve verb, so a typed park that swallows the ownership kind or a decision flow that offers a bare approve fails", async () => {
    for (const kind of ["refusal", "unowned", "infra", "quota", "pin"] as const) {
      const { repo, fake } = fixture({ [kind]: true, ...(kind === "quota" ? { unowned: true } : {}) });
      const runId = `run-es2-${kind}`;
      await runDaemon(repo, { adapters: [fake], runId });
      const rows = Journal.open(repo, runId).read();
      expect(rows.filter((e) => e.event === "tier-escalated"), kind).toHaveLength(0);
      const park = rows.find((e) => e.event === "task-human")!;
      const telemetry = Journal.open(repo, runId).readTelemetry().find((r) => r.taskId === "T1")!;
      if (kind === "refusal" || kind === "unowned") {
        expect(park.data.kind).toBe(kind === "refusal" ? "scope-request" : "authoring");
        if (kind === "refusal") {
          const journal = Journal.open(repo, runId);
          const decision = deriveRunDecisions(journal).find((d) => d.taskId === "T1")!;
          expect(decision.verbs).toEqual([]);
          expect(decision.diagnostic).toBe(`tickmarkr approve ${runId} T1 --files elsewhere/b.ts`);
          expect(journal.replayResumeState().get("T1")?.attempts).toBe(0);
          journal.append("task-human", "H", { kind: "human-gate", reason: "approve me" });
          expect(deriveRunDecisions(journal).find((d) => d.taskId === "H")?.verbs).toEqual(["approve"]);
        }
        expect(park.data.reason).toContain("files[] repair hint: elsewhere/b.ts");
        // OBS-547 on the diagnostic path (Leg-2 T3 material): the park is unchargeable, so its
        // telemetry row carries the real spend but NO metered count beside `attempts` — a count
        // exceeding attempts renders in `tickmarkr report` as "floor: 1/0 attempts metered".
        const authoring = rows.find((e) => e.event === (kind === "refusal" ? "scope-request" : "scope-authoring"))!;
        expect(authoring.data, kind).toMatchObject({ chargeable: false, source: "diagnostic" });
        expect(telemetry.tokens, kind).toBeDefined();
        expect(telemetry.attempts, kind).toBe(0);
        expect(telemetry.meteredAttempts, kind).toBeUndefined();
      } else if (kind === "infra") {
        expect(park.data.kind).toBe("infra");
        // the same fixture through a chargeable park still counts every metered attempt
        expect(telemetry.meteredAttempts, kind).toBe(telemetry.attempts);
        expect(telemetry.attempts, kind).toBeGreaterThan(0);
      }
      else if (kind === "quota") expect(rows.some((e) => e.event === "quota-failover")).toBe(true);
      else expect(park.data.reason).toContain("pin fake:fake-1 held: gate-fingerprint-cap");
    }
  }, 180_000);
});

// OBS-1074 (v2.5.7 run …152220: T11 parked four times on one hygiene oracle — every plain approval erased the
// gate row the fresh attempt was funded to fix, and the operator's reason never reached the worker).
test("test: a plain approval, a scope grant or a recheck after a park keeps the parked attempt's failed gate rows in the brief and appends the operator's reason, a waive still clears them, and a worker-launch spends them, so a fresh attempt that starts without the finding it was funded to fix fails", () => {
  const ev = (event: string, data: Record<string, unknown> = {}, taskId = "T1") => ({ ts: "t", event, taskId, data }) as never;
  const parked = [ev("gate-result", { gate: "test", pass: false, details: "FAIL tests/repo/oracle.test.ts > reads an excluded path" }), ev("task-human", { kind: "gate-fail" })];
  const park = { line: 2, ts: "t" }; // OBS-1178: each decision is bound to the park it answers
  for (const approval of [{ reason: "guard the read with a named skip" }, { release: "scope-request", reason: "files[] += docs/x.md" }, { release: "recheck", reason: "same tree, re-gate" }]) {
    expect(journaledFailureBrief([...parked, ev("task-approved", { ...approval, park })], "T1")).toEqual([
      "test: FAIL tests/repo/oracle.test.ts > reads an excluded path",
      `approval: ${approval.reason}`,
    ]);
  }
  expect(journaledFailureBrief([...parked, ev("task-approved", { park })], "T1")).toEqual(["test: FAIL tests/repo/oracle.test.ts > reads an excluded path"]);
  expect(journaledFailureBrief([...parked, ev("task-approved", { release: "gate-satisfied", gate: "test", reason: "waived", park })], "T1")).toEqual([]);
  // OBS-1150: the launch spends the gate rows; the operator's reason is a standing ruling and stays.
  expect(journaledFailureBrief([...parked, ev("task-approved", { reason: "r", park }), ev("worker-launch")], "T1")).toEqual(["approval: r"]);
});

// Wiring proofs share the existing fake-adapter repository and real gate battery. Only the
// reporter metadata is injected: its extraction is owned by the manifest/reporter tests.
describe("unowned test detection site repair wiring", () => {
  const evidence = [{ test: "unowned.test.ts > renders the expected label", text: "- Expected: ready\n+ Received: waiting\n at unowned.test.ts:12:3" }];
  let events: JournalEvent[];
  let prompt: string;
  let repeated: JournalEvent[];
  beforeAll(async () => {
    const original = gateRunner.runGates;
    let measurement = 0;
    const spy = vi.spyOn(gateRunner, "runGates").mockImplementation((task, ctx, ...rest) => original(task, {
      ...ctx,
      onGate: async (event) => {
        if (event.phase === "end" && event.result.gate === "test" && !event.result.pass) {
          event.result.meta = { ...event.result.meta, failureEvidence: evidence.map((e) => ({ ...e, text: `${e.text}\nmeasurement ${++measurement}` })) };
        }
        await ctx.onGate?.(event);
      },
    }, ...rest));
    try {
      for (const repeat of [false, true]) {
        const runId = repeat ? "run-unowned-repeat" : "run-unowned-repair";
        const { repo, fake } = setupRepo(
          [T("T1", { files: ["broken.txt", "fixed.txt"] })],
          {
            consult: { action: "human", notes: "identical failure needs an operator" },
            tasks: { T1: [
              { shell: `echo boom > broken.txt && ${COMMIT} broken`, result: { ok: true, summary: "implemented" } },
              { shell: repeat ? `echo changed > fixed.txt && ${COMMIT} still-broken` : `git rm broken.txt && echo fixed > fixed.txt && ${COMMIT} fixed`, result: { ok: true, summary: "fixed everything" } },
            ] },
          },
          `routing: { escalateTier: off }\ngates: { build: 'true', lint: 'true', test: 'if test -f broken.txt; then echo "FAIL unowned.test.ts"; exit 1; fi' }\n`,
        );
        writeFileSync(join(repo, "unowned.test.ts"), "// tracked detection site\n");
        execSync(`${COMMIT} suite`, { cwd: repo, stdio: "pipe" });
        const summary = await runDaemon(repo, { adapters: [fake], runId });
        const rows = Journal.open(repo, runId).read();
        if (repeat) {
          expect(summary.human).toEqual(["T1"]);
          repeated = rows;
        } else {
          expect(summary.done).toEqual(["T1"]);
          events = rows;
          prompt = readFileSync(join(tickmarkrDir(repo), "runs", runId, "prompts", "T1-a1.md"), "utf8");
        }
      }
    } finally { spy.mockRestore(); }
  }, 90_000);

  test("test: an eligible test red in an unowned suite over fully carried landed work with repair budget remaining funds a chargeable repair carrying the finding, so a diagnostic only authoring park fails", () => {
    const funding = events.filter((e) => e.event === "repair-attempt");
    expect(funding).toHaveLength(1);
    expect(funding[0]!.data).toMatchObject({ charge: 1, of: 2, commits: 1, gates: ["test"] });
    expect(funding[0]!.data.findings).toContain("FAIL unowned.test.ts");
    expect(events.some((e) => e.event === "scope-authoring" || e.event === "task-approved")).toBe(false);
    expect(events.filter((e) => e.event === "task-dispatch").map((e) => e.data.retryMode)).toEqual(["fresh", "repair"]);
  });

  test("test: the funded repair brief delivered to the worker contains the assertion evidence journaled on the failed test row, so a brief carrying only the failing suite path fails", () => {
    const red = events.find((e) => e.event === "gate-result" && e.data.gate === "test" && e.data.pass === false)!;
    const saved = red.data.failureEvidence as typeof evidence;
    expect(saved).toHaveLength(1);
    expect(saved[0]!.text).toContain(evidence[0]!.text);
    const encoded = JSON.stringify(saved, null, 2);
    expect(events.find((e) => e.event === "repair-attempt")!.data.findings).toContain(encoded);
    expect(prompt).toContain(encoded);
    expect(prompt).toContain("## Repair attempt");
    expect(prompt).toContain("+boom");
    expect(red.data.details).not.toContain("Received");
  });

  test("test: a funded repair that reproduces the identical normalized failure reaches the existing fingerprint cap at its second occurrence, so richer evidence that resets the repeat count fails", () => {
    const reds = repeated.filter((e) => e.event === "gate-result" && e.data.gate === "test" && e.data.pass === false);
    expect(reds).toHaveLength(2);
    expect(reds[0]!.data.failureEvidence).not.toEqual(reds[1]!.data.failureEvidence);
    expect(normalizeGateFailure(String(reds[0]!.data.details))).toBe(normalizeGateFailure(String(reds[1]!.data.details)));
    expect(repeated.filter((e) => e.event === "repair-attempt")).toHaveLength(1);
    expect(repeated.find((e) => e.event === "gate-fingerprint-cap")!.data).toMatchObject({ gate: "test", occurrences: 2, retrySameBanned: true });
    expect(repeated.some((e) => e.event === "merge")).toBe(false);
  });

  test("test: a repair whose worker reports success still runs the full gate battery before any merge, so a repair merged on the worker's claim fails", () => {
    const launch = events.findLastIndex((e) => e.event === "worker-launch");
    const merge = events.findIndex((e) => e.event === "merge");
    expect(merge).toBeGreaterThan(launch);
    const battery = events.slice(launch, merge).filter((e) => e.event === "gate-result");
    expect(battery.map((e) => e.data.gate).sort()).toEqual(["acceptance", "build", "evidence", "lint", "review", "scope", "test"]);
    expect(battery.every((e) => e.data.pass === true || e.data.skipped === true)).toBe(true);
  });
});

// These carry/retry scenarios author work on both fake vendors. Keep the third seat
// local and review-only, with the same scripted verdict and explicit closure evidence.
function reviewOnlySeat(repo: string, scriptPath: string): FakeAdapter {
  const configPath = join(repo, ".tickmarkr", "config.yaml");
  const config = parseYaml(readFileSync(configPath, "utf8"));
  config.routing ??= {};
  config.routing.deny ??= {};
  config.routing.deny.workers ??= {};
  config.routing.deny.workers.adapters = [...new Set([...(config.routing.deny.workers.adapters ?? []), "third-review"])];
  writeFileSync(configPath, stringifyYaml(config));
  const seat = new FakeAdapter(scriptPath);
  seat.id = "third-review";
  seat.vendor = "third-vendor";
  seat.probe = async () => ({ installed: true, authed: true, version: "fake", models: [seat.id],
    modelAuth: { [seat.id]: { authed: true, probedAt: "2026-07-16T00:00:00.000Z" } } });
  seat.channels = () => [{ adapter: seat.id, model: seat.id, vendor: seat.vendor, channel: "api", tier: "frontier" }];
  seat.headlessCommand = (file) => {
    const prompt = readFileSync(file, "utf8");
    const prior = [...prompt.matchAll(/^Fingerprint: (.+)$/gm)].map((m) => m[1]);
    const { review } = JSON.parse(readFileSync(scriptPath, "utf8"));
    return `printf '%s\\n' ${shq(JSON.stringify({ ...review, nonce: extractPromptNonce(prompt),
      resolved: review.approve ? prior : [], reraised: review.approve ? [] : prior }))}`;
  };
  return seat;
}

// Queue row 233 (D-2130): each small-window fixture owns its deadline seam.
afterEach(resetAttemptHardTimeoutMsForTests);

const BANNED_SEAT = { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" };
const BANNED_CHANNEL = "fake:fake-1";

async function parkedRetryBans(tag: string) {
  const runId = `run-retry-definition-${tag}`;
  const { repo, fake } = setupRepo([
    T("T1", {
      status: "human", files: ["repair.txt"], acceptance: [{ oracle: "command", command: "test -f repair.txt" }],
      gates: ["build", "test", "lint", "evidence", "scope", "acceptance"],
    }),
    T("T2", { files: ["sibling.txt"] }),
  ], { tasks: { T1: [{ shell: `echo fixed > repair.txt && ${COMMIT} fixed`, result: { ok: true, summary: "fixed" } }] } });
  const base = loadGraph(repo);
  const journal = Journal.create(repo, runId);
  const baseRef = await gitHead(repo);
  journal.append("run-start", undefined, { baseRef, commands: {}, graphDefinitionHash: graphDefinitionHash(base) });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: {} }));
  writeFileSync(join(journal.dir, "graph.json"), JSON.stringify(base));
  const definition = parkDefinition(base.tasks[0]!);
  journal.append("task-dispatch", "T1", { assignment: BANNED_SEAT, attempt: 0 });
  journal.append("gate-fingerprint-cap", "T1", { gate: "lint", channel: BANNED_CHANNEL, definition });
  journal.append("consult-verdict", "T1", { action: "reroute", bannedChannel: BANNED_CHANNEL, definition });
  journal.append("task-human", "T1", { kind: "reroute-exhausted", reason: "seat banned", definition });
  journal.append("task-done", "T2");
  journal.append("run-end", undefined, { human: ["T1"], done: ["T2"] });
  const resume = (graphChanged = false) => runDaemon(repo, {
    adapters: [fake], runId, resume: true, graphChanged, approvalWindowMs: 1,
  });
  const change = (id: string, patch: { files?: string[]; goal?: string }) => {
    const graph = loadGraph(repo);
    saveGraph(repo, { ...graph, tasks: graph.tasks.map((task) => task.id === id ? { ...task, ...patch } : task) });
  };
  const dispatches = () => journal.read().filter((row) => row.event === "task-dispatch" && row.taskId === "T1");
  return { journal, resume, change, dispatches };
}

test("a proved task definition change resets both retry bans while ordinary restart unrelated graph change and unproved change retain them", async () => {
  const run = await parkedRetryBans("goal");
  const bans = () => [
    activeRetryBan(run.journal.read(), "T1", BANNED_CHANNEL),
    run.journal.replayResumeState().get("T1")?.rerouteBan,
  ];
  await run.resume();
  expect(bans()).toEqual(["lint", BANNED_CHANNEL]);
  run.change("T2", { goal: "updated sibling" });
  await run.resume(true);
  expect(bans()).toEqual(["lint", BANNED_CHANNEL]);

  run.change("T1", { goal: "updated target" });
  expect((await run.resume(true)).done).toContain("T1");
  const history = run.journal.read();
  const releaseAt = history.findIndex((row) => row.event === "task-approved" && row.taskId === "T1");
  expect(releaseAt).toBeGreaterThan(0);
  // Observe the folds at publication, before any dispatch could spend the bans.
  const released = history.slice(0, releaseAt + 1);
  const read = vi.spyOn(run.journal, "read");
  try {
    read.mockReturnValue(released);
    expect(bans()).toEqual([undefined, undefined]);
    expect(run.journal.replayResumeState().get("T1")?.attempts).toBe(1);
    for (const unproved of [
      released.slice(0, -1),
      released.map((row) => row.event === "task-human" ? { ...row, data: { ...row.data, definition: undefined } } : row),
      released.map((row) => ["consult-verdict", "gate-fingerprint-cap"].includes(row.event)
        ? { ...row, data: { ...row.data, definition: undefined } } : row),
    ]) {
      read.mockReturnValue(unproved);
      expect(bans()).toEqual(["lint", BANNED_CHANNEL]);
    }
  } finally { read.mockRestore(); }
}, 180_000);

test("a files-only widening permits one new dispatch while an unrelated task's widening or a repeated resume permits none", async () => {
  const run = await parkedRetryBans("files");
  expect(run.dispatches()).toHaveLength(1);
  run.change("T2", { files: ["sibling.txt", "sibling-extra.txt"] });
  await run.resume(true);
  expect(run.dispatches()).toHaveLength(1);

  // A files-only change is invisible to taskDefinitionFingerprint.
  run.change("T1", { files: ["repair.txt", "extra.txt"] });
  expect((await run.resume(true)).done).toContain("T1");
  expect(run.dispatches()).toHaveLength(2);
  await run.resume();
  await run.resume(true);
  expect(run.dispatches()).toHaveLength(2);
  expect(run.journal.read().filter((row) => row.event === "task-approved" && row.taskId === "T1")).toHaveLength(1);
  expect(run.journal.read().filter((row) => ["consult-verdict", "gate-fingerprint-cap"].includes(row.event) && row.taskId === "T1").map((row) => row.event))
    .toEqual(["gate-fingerprint-cap", "consult-verdict"]);
}, 180_000);
