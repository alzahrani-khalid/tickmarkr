import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { freehand } from "../../../src/adapters/freehand.js";
import { classifyDeadChannel } from "../../../src/adapters/prompt.js";
import { channelKey, shq, type BillingChannel, type WorkerAdapter } from "../../../src/adapters/types.js";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import { resetHarvestCpuFlatMsForTests, resetQuotaBannerSilentMsForTests, runDaemon, setHarvestCpuFlatMsForTests, setQuotaBannerSilentMsForTests } from "../../../src/run/daemon.js";
import { Journal, type JournalEvent } from "../../../src/run/journal.js";
import { WorkerTreeCpuAccountant } from "../../../src/run/stall.js";
import { authedModels, COMMIT, makeTestTempDir, setupRepo, T } from "../../helpers/tmprepo.js";

const runId = "run-adapter-failure-text";
const session = { type: "session", schema: 1, version: "0.1.5" };
const result = (status: string, summary: string) => ({ type: "result", status, summary });
const emit = (...rows: object[]) => `printf '%s\\n' ${rows.map((row) => shq(JSON.stringify(row))).join(" ")}`;
const success = {
  shell: `echo recovered > recovered.txt && ${COMMIT} recovered`,
  result: { ok: true, summary: "recovered" },
};
const consult = { action: "human", notes: "ordinary unfinished attempt" };
const quota = "Usage limit reached on your ChatGPT plan (or on Freehand's share of it). Manage usage: https://chatgpt.com/";
const briefLine = "- Before you start, read AGENTS.md and CLAUDE.md in the root of this worktree, whichever exist; this CLI does not load them here.";
const rowsOf = (rows: JournalEvent[], event: string) => rows.filter((row) => row.event === event).map((row) => row.data);
const noSpecialRoute = (rows: JournalEvent[]) => {
  for (const event of ["quota-banner", "quota-failover", "capacity-banner", "capacity-requeue", "capacity-failover",
    "channel-exclusion", "dead-channel-failover", "provider-death-requeue"]) {
    expect(rowsOf(rows, event), event).toEqual([]);
  }
};

afterEach(() => {
  resetQuotaBannerSilentMsForTests();
  resetHarvestCpuFlatMsForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function fixture(provider = "openai-responses", pane = false) {
  const model = `${provider}/fixture`;
  const seat: BillingChannel = { adapter: "freehand", model, vendor: "openai", channel: "sub", tier: "frontier" };
  const config = `routing: { map: { implement: { prefer: [freehand] } } }
visibility: { worker: ${pane ? "interactive" : "print"}, llm: headless }
`;
  const { repo, fake } = setupRepo([T("T1")], { tasks: { T1: [success, success] }, consult }, config);
  const adapter: WorkerAdapter = {
    ...freehand,
    // probeAll otherwise replaces the scripted installation with a real login-shell --version check.
    hardcodedFlags: undefined,
    channels: () => [seat],
    probe: async () => ({ installed: true, authed: true, models: [model], modelAuth: authedModels([model]), version: "0.1.5" }),
  };
  return {
    repo, adapter, seat,
    async run(driver?: SubprocessDriver) {
      const summary = await runDaemon(repo, { adapters: [adapter, fake], driver, runId });
      const rows = Journal.open(repo, runId).read();
      expect(rowsOf(rows, "task-dispatch")[0]).toMatchObject({ assignment: { adapter: "freehand", model } });
      return { summary, rows };
    },
    exit(command: string, code = 1) {
      adapter.invoke = () => ({ command: `(${command}; exit ${code})` });
    },
  };
}

test("test: a FreeHand usage limit moves the task to the next channel as a codex limit does", async () => {
  const { exit, run, seat } = fixture();
  exit(emit(session, result("stopped_usage_limit", quota)));
  const { summary, rows } = await run();
  expect(summary.done).toEqual(["T1"]);
  expect(rowsOf(rows, "worker-result")[0]).toMatchObject({ ok: false, finished: false, exitCode: 1 });
  expect(rowsOf(rows, "quota-failover")).toMatchObject([{ from: channelKey(seat), to: "fake:fake-1", matched: "Usage limit" }]);
  expect(rowsOf(rows, "channel-exclusion")).toEqual([]);
  expect(rowsOf(rows, "task-dispatch")).toMatchObject([{ attempt: 0 }, { attempt: 1, assignment: { adapter: "fake" } }]);
}, 120_000);

const authCases = [
  ["openai-responses", "Not signed in. One of these sets Freehand up:\n  freehand login", "Not signed in. One of these sets another CLI up:"],
  ["openai-responses", "Not signed in with ChatGPT. Run `freehand login`.", "Not signed in with ChatGPT. Run `another-cli login`."],
  ["openai-responses", "chatgpt.com did not accept the ChatGPT sign-in (HTTP 401): This token is fake.", "chatgpt.com did not accept the ChatGPT sign-in (HTTP 403): This token is fake."],
  ["anthropic", "No Anthropic API key. Save one with `freehand login anthropic`, or set ANTHROPIC_API_KEY.", "No Anthropic API key. Save one with another CLI."],
  ["anthropic", "No Anthropic API key is saved.", "No Anthropic API key is needed."],
  ["openai-responses", "No OpenAI API key is saved.", "No OpenAI API key is saved locally."],
  ["anthropic", "api.anthropic.com did not accept the API key (HTTP 401): This key is fake.", "api.anthropic.com did not accept the API key (HTTP 4010): This key is fake."],
  ["openai-chat", "gateway.example.invalid asked for an API key and none was sent (HTTP 401): Missing credential.", "gateway.example.invalid asked for an API key and none was sent (HTTP 400): Missing credential."],
  ["copilot", "Not signed in with GitHub Copilot. Run `freehand login copilot`.", "Not signed in with GitHub Copilot. Run the test."],
  ["copilot", "GitHub Copilot sign-in was not accepted. Run `freehand login copilot` to sign in again.", "GitHub Copilot sign-in was not attempted. Run `freehand login copilot` to sign in again."],
  ["anthropic", "Not signed in to Google Cloud. Run `gcloud auth application-default login`.", "Not signed in to Google Cloud. Run the test."],
] as const;

test("test: each FreeHand sign-in failure excludes its channel as auth-required", async () => {
  for (const [provider, message, nearMiss] of authCases) {
    const started = message.includes("(HTTP") || message.startsWith("GitHub Copilot sign-in");
    const { exit, run, seat } = fixture(provider);
    exit(emit(...(started ? [session] : []), result("error", message)), started ? 1 : 2);
    const { summary, rows } = await run();
    expect(summary.done, message).toEqual(["T1"]);
    expect(rowsOf(rows, "channel-exclusion"), message).toMatchObject([{ channel: channelKey(seat), reason: "auth-required" }]);
    expect(rowsOf(rows, "dead-channel-failover")).toMatchObject([{ reason: "auth-required", from: channelKey(seat), to: "fake:fake-1" }]);
    const raw = JSON.stringify(result("error", nearMiss));
    expect(classifyDeadChannel({ ...freehand.parse(raw, "fixture"), raw: freehand.failureText!(raw) }), nearMiss).toBeUndefined();
  }
  const setup = fixture("copilot");
  setup.exit(emit(result("error", "Could not start the Copilot SDK adapter. Install the Copilot SDK.")), 2);
  const { rows } = await setup.run();
  expect(rowsOf(rows, "channel-exclusion")).toMatchObject([{ channel: channelKey(setup.seat), reason: "setup-required" }]);
}, 180_000);

test("test: a tool row that quotes a rate limit or a sign-in phrase never classifies the run or stops a live one", async () => {
  const tool = { type: "tool_end", name: "bash", result: [
    quota, ...authCases.map(([, phrase]) => phrase), "Selected model is at capacity",
    "Unable to reach the model provider", "request timed out",
  ].join("\n") };
  const jsonl = (...rows: object[]) => rows.map((row) => JSON.stringify(row)).join("\n");
  const earlier = result("stopped_usage_limit", quota);
  expect(freehand.failureText!(jsonl(session, tool))).toBe("");
  expect(freehand.failureText!(jsonl(session, earlier, result("done", quota), tool))).toBe("");
  expect(freehand.failureText!(jsonl(session, earlier, result("replied", quota)))).toBe("");
  expect(freehand.failureText!(jsonl(session, earlier, result("error", "last result")))).toBe("last result");
  expect(freehand.failureText!(jsonl(session, earlier) + '\n{"type":"result",')).toBe("");
  for (const live of [false, true]) {
    const { adapter, exit, run } = fixture("openai-responses", live);
    const output = emit(session, tool);
    const seen = vi.fn(freehand.failureText!);
    adapter.failureText = seen;
    const driver = new SubprocessDriver();
    if (live) {
      // Run the real pane monitor against a subprocess playing JSON rows at a steady screen tail.
      driver.interactive = true;
      const wait = driver.waitOutput.bind(driver);
      driver.waitOutput = (slot, pattern, ms, opts) => wait(slot, pattern, Math.min(ms, 200), opts);
      adapter.interactiveCommand = () => `(${output}; sleep 4; ${emit(result("error", "request returned an invalid reply"))}; exit 1)`;
      setQuotaBannerSilentMsForTests(100);
      setHarvestCpuFlatMsForTests(200);
      vi.spyOn(WorkerTreeCpuAccountant.prototype, "read").mockReturnValue({
        cpu: { ms: 0, resolutionMs: 10 }, gaps: 0,
      });
    } else {
      exit(`${output}; ${emit(result("error", "request returned an invalid reply"))}`);
    }
    const { rows } = await run(driver);
    noSpecialRoute(rows);
    expect(rowsOf(rows, "worker-result")).toMatchObject([{ ok: false, finished: false, exitCode: 1 }]);
    if (live) {
      const idleReads = seen.mock.calls.filter(([raw]) => raw.includes('"type":"tool_end"') && !raw.includes('"type":"result"'));
      expect(idleReads.length).toBeGreaterThanOrEqual(2);
    }
  }
}, 120_000);

test("test: a FreeHand stop for context or turns or cost or refusal is an ordinary failed attempt", async () => {
  for (const [status, message, code] of [
    ["context_full", "the context no longer fits the model's window", 0],
    ["stopped_max_turns", "reached the turn limit", 0],
    ["stopped_max_cost", "reached the cost limit", 0],
    ["stopped_refusal", "The model refused the request.", 0],
    ["error", "the service answered HTTP 400: invalid request.", 1],
  ] as const) {
    const { exit, run } = fixture();
    exit(emit(session, result(status, message)), code);
    const { summary, rows } = await run();
    noSpecialRoute(rows);
    expect(summary.human).toEqual(["T1"]);
    expect(rowsOf(rows, "worker-result")).toMatchObject([{ ok: false, finished: false, exitCode: code, summary: message }]);
    expect(rowsOf(rows, "task-dispatch")).toHaveLength(1);
  }
}, 120_000);

test("test: an adapter without its own failure text is classified from the same output as before", async () => {
  const { repo, fake } = setupRepo([T("T1")], { tasks: { T1: [{ shell: `echo ${shq(quota)}; exit 1` }, success] }, consult });
  expect(fake).not.toHaveProperty("failureText");
  expect((await runDaemon(repo, { adapters: [fake], runId })).done).toEqual(["T1"]);
  const rows = Journal.open(repo, runId).read();
  expect(rowsOf(rows, "quota-failover")).toMatchObject([{ from: "fake:fake-1", to: "fake:fake-2", matched: "Usage limit" }]);
  expect(rowsOf(rows, "channel-exclusion")).toEqual([]);
  const brief = readFileSync(join(Journal.open(repo, runId).dir, "prompts", "T1-a0.md"), "utf8");
  expect(brief).not.toContain(briefLine);
}, 120_000);

test("test: a launched FreeHand worker prompt tells it once to read the root AGENTS.md and CLAUDE.md and no FreeHand config file is written", async () => {
  const { adapter, run, repo } = fixture();
  const dir = makeTestTempDir("freehand-worker-");
  const freehandHome = join(dir, "freehand-home");
  const captured = join(dir, "worker-stdin");
  const argv = join(dir, "argv");
  const bin = join(dir, "freehand");
  mkdirSync(freehandHome);
  copyFileSync(join(import.meta.dirname, "../../fixtures/freehand/cli.sh"), bin);
  chmodSync(bin, 0o755);
  vi.stubEnv("FREEHAND_HOME", freehandHome);
  adapter.invoke = (...args) => {
    const { command } = freehand.invoke(...args);
    return { command: `PATH=${shq(dir)}:"$PATH" FREEHAND_CAPTURE_ARGV=${shq(argv)} FREEHAND_CAPTURE_STDIN=${shq(captured)} ${command}` };
  };
  await run();
  const prompt = readFileSync(captured, "utf8");
  expect(prompt.split("\n").filter((line) => line === briefLine)).toHaveLength(1);
  expect(prompt.split("## Harness contract\n")[1]?.split("\n\n")[0]).toContain(briefLine);
  expect(prompt).toBe(readFileSync(join(Journal.open(repo, runId).dir, "prompts", "T1-a0.md"), "utf8"));
  expect(readdirSync(freehandHome)).toEqual([]);
}, 120_000);
