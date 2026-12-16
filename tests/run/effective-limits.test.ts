import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import seatProbes from "../fixtures/seat-probes/v2.34.0.json" with { type: "json" };
import { FakeAdapter } from "../../src/adapters/fake.js";
import { allAdapters } from "../../src/adapters/registry.js";
import { shq, type BillingChannel } from "../../src/adapters/types.js";
import { approve } from "../../src/cli/commands/approve.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import type { ExecutorDriver } from "../../src/drivers/types.js";
import { JUDGE_TIMEOUT_MS } from "../../src/gates/acceptance.js";
import { effectiveCeilingMs, type Baseline } from "../../src/gates/baseline.js";
import { resetGateCpuAccountantFactoryForTests, setGateCpuAccountantFactoryForTests, withSeatHealth } from "../../src/gates/llm.js";
import { reviewGate } from "../../src/gates/review.js";
import { TaskSchema } from "../../src/graph/schema.js";
import { resetLiveSuiteCountForTests, runDaemon, setLiveSuiteCountForTests } from "../../src/run/daemon.js";
import { resetHostLatencySampleForTests, setHostLatencySampleForTests } from "../../src/run/host-health.js";
import { Journal, recordedReviewLimit } from "../../src/run/journal.js";
import { COMMAND_LEASE_TOKEN_ENV } from "../../src/run/lease.js";
import { authedModels, COMMIT, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const initial = 500;
const raised = 4000;
const runId = "run-effective-limits";

class Reviewer extends FakeAdapter {
  override id = "limit-reviewer";
  override vendor = "limit-reviewer";
  mode: "no-verdict" | "slow" | "green" = "green";

  override async probe() {
    return { installed: true, authed: true, version: "fake", models: [this.id], modelAuth: authedModels([this.id]) };
  }

  override channels(): BillingChannel[] {
    return [{ adapter: this.id, model: this.id, vendor: this.id, channel: "api", tier: "frontier" }];
  }

  override headlessCommand(path: string): string {
    if (this.mode === "no-verdict") return "printf 'no verdict'";
    const nonce = /VERDICT_NONCE:\s*([0-9a-f]+)/i.exec(readFileSync(path, "utf8"))![1];
    const verdict = `printf '%s' ${shq(JSON.stringify({ nonce, approve: true, findings: [] }))}`;
    return this.mode === "slow" ? `printf 'working\\n'; sleep 1.5; ${verdict}` : verdict;
  }
}

function fixture(withTest = false) {
  setHostLatencySampleForTests(async () => 20);
  setLiveSuiteCountForTests(async () => 0);
  vi.stubEnv(COMMAND_LEASE_TOKEN_ENV, undefined);
  const runner = withTest ? makeTestTempDir("effective-limit-runner-") : undefined;
  if (runner) writeFileSync(join(runner, "package.json"), JSON.stringify({ scripts: { test: "true" } }));
  const task = T("T1", { files: ["T1.txt"], acceptance: [{ oracle: "command", command: "true" }] });
  const { repo, fake, scriptPath } = setupRepo([task], {
    tasks: { T1: [{ shell: `echo work > T1.txt && ${COMMIT} work`, result: { ok: true, summary: "work" } }] },
  }, `concurrency: 1
review: { required: true, complexityThreshold: 0, timeoutMs: ${initial}, prefer: [limit-reviewer] }
${runner ? `gates: { test: ${JSON.stringify(`npm run -s test --prefix ${shq(runner)}`)} }` : ""}
`, { declareNoTests: !withTest });
  vi.spyOn(fake, "channels").mockReturnValue(fake.channels(DEFAULT_CONFIG).slice(0, 1));
  const reviewer = new Reviewer(scriptPath);
  const config = join(repo, ".tickmarkr", "config.yaml");
  const changeLimit = () => writeFileSync(config, readFileSync(config, "utf8").replace(`timeoutMs: ${initial}`, `timeoutMs: ${raised}`));
  const journal = () => Journal.open(repo, runId);
  const run = (opts: Partial<Parameters<typeof runDaemon>[1]> = {}) =>
    runDaemon(repo, { runId, adapters: [fake, reviewer], reviewMedians: false, approvalWindowMs: 0, ...opts });
  const recheck = () => approve([runId, "T1", "--recheck"], repo);
  return { config, reviewer, journal, run, recheck, changeLimit };
}

afterEach(() => {
  resetHostLatencySampleForTests();
  resetLiveSuiteCountForTests();
  resetGateCpuAccountantFactoryForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const gateStarts = (history: ReturnType<Journal["read"]>, gate: string) =>
  history.filter((row) => row.event === "phase-start" && row.taskId === "T1" && row.data.gate === gate);

test("test: each review judge and test gate row names its limit in force and where that limit came from and a later row for the same gate repeats them", async () => {
  const { run, journal } = fixture(true);
  const queued = new Set<string>();
  setLiveSuiteCountForTests(async () => {
    let rows;
    try { rows = journal().read(); } catch { return 0; }
    const gate = rows.filter((row) => row.event === "phase-start" && row.taskId === "T1").at(-1)?.data.gate;
    if (gate === "test" && !queued.has(gate)) {
      queued.add(gate);
      return 1;
    }
    return 0;
  });
  await run();
  const rows = journal().read();
  const baseline: Baseline = JSON.parse(readFileSync(join(journal().dir, "baseline.json"), "utf8"));
  const entry = baseline.commands.test;
  expect(entry).toBeDefined();
  expect(gateStarts(rows, "review")[0]?.data).toMatchObject({ limitMs: initial, limitSource: "run-start" });
  expect(gateStarts(rows, "acceptance")[0]?.data).toMatchObject({ limitMs: JUDGE_TIMEOUT_MS, limitSource: "default" });
  const testLimit = { limitMs: effectiveCeilingMs(entry), limitSource: "baseline" };
  const [start, admission] = gateStarts(rows, "test");
  expect(start?.data).toMatchObject(testLimit);
  expect(admission?.data).toMatchObject({ ...testLimit, admitted: true });
}, 60_000);

async function approveDuringRun() {
  const state = fixture();
  state.reviewer.mode = "no-verdict";
  let approval: Promise<string> | undefined;
  await state.run({
    approvalWindowMs: 1000,
    narrate: (event) => {
      if (event.event !== "approval-window-start" || approval) return;
      state.changeLimit();
      state.reviewer.mode = "slow";
      approval = state.recheck();
      void approval.catch(() => {});
    },
  });
  const parks = state.journal().read().filter((row) => row.event === "task-human");
  expect(approval, JSON.stringify(parks.map((row) => row.data.reason))).toBeDefined();
  return { ...state, message: await approval };
}

test("test: a recheck approved on a live run after the review limit was raised runs under the old limit, and its row names that limit and run-start as the source", async () => {
  const { journal } = await approveDuringRun();
  const rows = journal().read();
  const approvedAt = rows.findIndex((row) => row.event === "task-approved");
  expect(approvedAt).toBeGreaterThan(-1);
  const after = rows.slice(approvedAt + 1);
  expect(after.some((row) => row.event === "run-resume")).toBe(false);
  expect(gateStarts(after, "review")[0]?.data).toMatchObject({ limitMs: initial, limitSource: "run-start" });
  const result = after.find((row) => row.event === "gate-result" && row.data.gate === "review");
  expect(result?.data.timeoutMs, String(result?.data.details)).toBe(initial);
  expect(result?.data.noVerdict).toBe(true);
}, 60_000);

test("test: approve names both review limits and says that the changed one takes effect on resume", async () => {
  const { message, journal } = await approveDuringRun();
  expect(message).toContain(`review.timeoutMs in force: ${initial} ms. Current config: ${raised} ms.`);
  expect(message).toContain("takes effect on resume");
  expect(message).toContain(`Ctrl+C or \`kill -TERM ${process.pid}\``);
  expect(message).toContain(`tickmarkr resume ${runId}`);
  expect(recordedReviewLimit(journal().read())).toEqual({ limitMs: initial, limitSource: "run-start" });
}, 60_000);

test("test: a resume after the change runs the review under the raised limit and names resume as the source", async () => {
  const { run, reviewer, changeLimit, journal, recheck } = fixture();
  reviewer.mode = "no-verdict";
  expect((await run()).human).toEqual(["T1"]);
  changeLimit();
  reviewer.mode = "slow";
  expect(await recheck()).toContain("The next resume uses the new value.");
  expect((await run({ resume: true })).done).toEqual(["T1"]);
  const rows = journal().read();
  const resumed = rows.slice(rows.map((row) => row.event).lastIndexOf("run-resume"));
  expect(recordedReviewLimit(rows)).toEqual({ limitMs: raised, limitSource: "resume" });
  expect(gateStarts(resumed, "review")[0]?.data).toMatchObject({ limitMs: raised, limitSource: "resume" });
  expect(resumed.find((row) => row.event === "gate-result" && row.data.gate === "review")?.data)
    .toMatchObject({ pass: true, seatDurationMs: expect.any(Number) });
}, 60_000);

test("test: a review seat that reads progress names its hard ceiling, and the timeout message says whether the idle limit or the ceiling fired", async () => {
  vi.stubEnv("TICKMARKR_SEAT_CONFINEMENT", "");
  const { repo } = setupRepo([T("T1")], {});
  const probe = seatProbes.rows.find((row) => row.adapter === "agy" && row.role === "review" && row.launchMode === "headless")!;
  const marker = probe.agyActivity!.progressMarkers[0]!.replace(/ x\d+$/, "");
  const adapter = allAdapters().find(({ id }) => id === "agy")!;
  const reviewer: BillingChannel = { adapter: "agy", model: "agy", vendor: "google", channel: "api", tier: "frontier" };
  const author = { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" } as const;
  const cfg = structuredClone(DEFAULT_CONFIG);
  // Safe on the slowest runner: the fake driver advances the mocked clock by the
  // requested wait (zero when omitted), so the 100 ms limit uses no wall-clock wait.
  cfg.review.timeoutMs = 100;
  cfg.review.complexityThreshold = 0;
  const task = TaskSchema.parse(T("T1", { files: ["base.txt"] }));
  let elapsed = 0;
  let log = "";
  let progressing = false;
  const ceiling = vi.fn();
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  setGateCpuAccountantFactoryForTests(() => ({
    async start() {}, async stop() {}, read: () => ({ cpu: undefined, gaps: 0 }),
  }));
  const driver: ExecutorDriver = {
    id: "clocked-agy", interactive: true,
    async slot(cwd, name) { return { id: name, name, cwd }; },
    async run(_slot, command) {
      const script = /^bash '([^']+)'$/.exec(command)![1]!;
      log = /--log-file '([^']+)'/.exec(readFileSync(script, "utf8"))![1]!;
    },
    async waitOutput(_slot, _pattern, timeoutMs = 0) {
      elapsed += timeoutMs;
      if (progressing) appendFileSync(log, `${marker}\n`);
      return false;
    },
    async waitAgentStatus() { return true; },
    async status() { return "unknown"; },
    async read() { return ""; },
    async notify() {},
    async close() {},
    async worktree() { return ""; },
  };
  const review = () => withSeatHealth({ agy: { installed: true, authed: true, version: probe.cliRelease, models: ["agy"] } },
    () => reviewGate(task, repo, "HEAD", author, [{ ...author, vendor: "fake-a" }, reviewer], [adapter], cfg,
      { driver, nameFor: () => "agy-review", labelFor: () => "REVIEW T1" },
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { onCeiling: ceiling }));
  const idle = await review();
  expect(elapsed).toBe(100);
  expect(ceiling).toHaveBeenCalledWith("agy:agy", 300);
  expect(idle.meta?.ceilingMs).toBe(300);
  expect(idle.details).toContain("idle limit fired (review.timeoutMs 100 ms)");

  progressing = true;
  elapsed = 0;
  const hard = await review();
  expect(elapsed).toBe(300);
  expect(hard.meta?.ceilingMs).toBe(300);
  expect(hard.details).toContain("hard ceiling of 300 ms fired (review.timeoutMs 100 ms)");
}, 30_000);

test("test: an unreadable current config leaves the approval recorded and the limit named unknown", async () => {
  const { run, reviewer, config, journal, recheck } = fixture();
  reviewer.mode = "no-verdict";
  expect((await run()).human).toEqual(["T1"]);
  const before = journal().read();
  writeFileSync(config, "review: [unterminated");
  expect(await recheck()).toContain("review.timeoutMs comparison unknown");
  const after = journal().read();
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after.at(-1)).toMatchObject({ event: "task-approved", taskId: "T1", data: { release: "recheck" } });
}, 60_000);
