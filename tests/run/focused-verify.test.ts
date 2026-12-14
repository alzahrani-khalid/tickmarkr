import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { codex, renderCodexGitGrant } from "../../src/adapters/codex.js";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { channelsFromConfig, shq, type WorkerAdapter, type WorkerLaunchContext } from "../../src/adapters/types.js";
import { focusedVerify } from "../../src/cli/commands/focused-verify.js";
import { type BaselineCommand } from "../../src/gates/baseline.js";
import { stateDirName } from "../../src/graph/graph.js";
import { runDaemon, resetLiveSuiteCountForTests, setLiveSuiteCountForTests } from "../../src/run/daemon.js";
import {
  executeFocusedRequest, focusedBudgetMs, focusedCommands, FocusedVerifyBroker, focusedResult, readFocusedResult, submitFocusedRequest,
  FOCUSED_PATH_LIMIT, FOCUSED_POLL_MS, FOCUSED_REQUEST_BYTES, FOCUSED_REQUEST_LIMIT, FOCUSED_VERIFY_DIR, FOCUSED_VERIFY_TOKEN,
  type FocusedRequest, type FocusedResult,
} from "../../src/run/focused-verify.js";
import { FORK_CAP_ENV, runWithVerificationBudget, SUITE_PARENT_ENV } from "../../src/run/git.js";
import { resetHostLatencySampleForTests, setHostLatencySampleForTests } from "../../src/run/host-health.js";
import { Journal } from "../../src/run/journal.js";
import { CommandLeases, currentCommandLeaseToken, readHolder, repositoryLeasePath, REPOSITORY_LEASE_TOKEN_ENV, runWithCommandLease } from "../../src/run/lease.js";
import { lastExecutedTest } from "../../src/run/recovery.js";
import { authedModels, COMMIT, makeRepo, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const requestFile = (broker: FocusedVerifyBroker) => join(broker.dir, "request.json");
const resultFile = (broker: FocusedVerifyBroker, request: FocusedRequest) => join(broker.dir, `result-${request.requestId}.json`);
const makeRequest = (broker: FocusedVerifyBroker, paths = ["one.test.ts"], head = "a".repeat(40)): FocusedRequest => ({
  version: 1, attemptToken: broker.token, requestId: randomUUID(), head, paths,
});
const green = (request: FocusedRequest) => ({
  testedCommit: request.head, exitCode: 0, firstFailingAssertion: null, verdict: "green" as const,
});
const clientEnv = (broker: FocusedVerifyBroker) => ({ [FOCUSED_VERIFY_DIR]: broker.dir, [FOCUSED_VERIFY_TOKEN]: broker.token });

const brokers: FocusedVerifyBroker[] = [];
function brokerFor({ deadline = Date.now() + 30_000, ...options }: Partial<ConstructorParameters<typeof FocusedVerifyBroker>[0]> & { deadline?: number } = {}) {
  const broker = new FocusedVerifyBroker({
    parentDir: makeTestTempDir("focus-state-"), budgetMs: () => 20_000,
    execute: async (request, _signal, admit) => { admit(); return green(request); },
    record: () => {}, ...options,
  });
  brokers.push(broker);
  broker.start(deadline);
  return broker;
}

afterEach(async () => {
  await Promise.all(brokers.splice(0).map(broker => broker.close()));
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetHostLatencySampleForTests();
  resetLiveSuiteCountForTests();
});

test("test: the broker enforces each request and deadline bound and pauses inactivity during admitted work", async () => {
  vi.useFakeTimers({ now: 1_000 });
  const executed: FocusedRequest[] = [];
  let release!: () => void;
  const busy = new Promise<void>(resolve => { release = resolve; });
  const broker = brokerFor({ execute: async (request, signal, admit) => {
    admit();
    executed.push(request);
    if (executed.length === 1) await Promise.race([busy, new Promise<void>(done => signal.addEventListener("abort", () => done(), { once: true }))]);
    return green(request);
  } });
  const maximum = makeRequest(broker, Array.from({ length: FOCUSED_PATH_LIMIT }, (_, i) => `f${i}.test.ts`));
  const extra = FOCUSED_REQUEST_BYTES - Buffer.byteLength(JSON.stringify(maximum));
  maximum.paths[0] = "x".repeat(extra) + maximum.paths[0];
  expect(Buffer.byteLength(JSON.stringify(maximum))).toBe(16 * 1024);
  const onePastBytes = { ...maximum, paths: ["y" + maximum.paths[0], ...maximum.paths.slice(1)] };
  expect(submitFocusedRequest(broker.dir, onePastBytes)).toBe(false);
  writeFileSync(requestFile(broker), JSON.stringify(onePastBytes));
  await vi.advanceTimersByTimeAsync(FOCUSED_POLL_MS);
  const onePastPaths = makeRequest(broker, [...maximum.paths.map((_, i) => `f${i}.test.ts`), "extra.test.ts"]);
  expect(submitFocusedRequest(broker.dir, onePastPaths)).toBe(false);
  writeFileSync(requestFile(broker), JSON.stringify(onePastPaths));
  await vi.advanceTimersByTimeAsync(FOCUSED_POLL_MS);
  expect(executed).toEqual([]);
  expect(broker.inactivityCredit(1_000)).toBe(0);
  expect(submitFocusedRequest(broker.dir, maximum)).toBe(true);
  await vi.advanceTimersByTimeAsync(FOCUSED_POLL_MS);
  expect(executed).toEqual([maximum]);
  const busySince = Date.now();
  expect(broker.holdingInactivity).toBe(true);
  const extraRequest = makeRequest(broker);
  expect(submitFocusedRequest(broker.dir, extraRequest)).toBe(false);
  // Even a client that bypasses the atomic submit cannot queue a second execution.
  unlinkSync(requestFile(broker));
  expect(submitFocusedRequest(broker.dir, extraRequest)).toBe(true);
  await vi.advanceTimersByTimeAsync(FOCUSED_POLL_MS * 2);
  expect(executed).toHaveLength(1);
  expect(broker.inactivityCredit(busySince)).toBe(200);
  release();
  await vi.advanceTimersByTimeAsync(FOCUSED_POLL_MS);
  expect(broker.holdingInactivity).toBe(false);
  expect(broker.inactivityCredit(busySince)).toBe(200);
  expect(readFocusedResult(broker.dir, maximum)).toMatchObject(green(maximum));
  for (let i = 1; i < FOCUSED_REQUEST_LIMIT; i++) {
    const request = makeRequest(broker);
    expect(submitFocusedRequest(broker.dir, request)).toBe(true);
    await vi.advanceTimersByTimeAsync(FOCUSED_POLL_MS);
    expect(readFocusedResult(broker.dir, request)?.verdict).toBe("green");
  }
  const thirteenth = makeRequest(broker);
  expect(submitFocusedRequest(broker.dir, thirteenth)).toBe(true);
  await vi.advanceTimersByTimeAsync(FOCUSED_POLL_MS);
  expect(readFocusedResult(broker.dir, thirteenth)).toBeUndefined();
  expect(executed).toHaveLength(12);

  const baseline = { ceilingMs: 40_000, fileDurations: [
    { file: "one.test.ts", durationMs: 2_000 },
    { file: "two.test.ts", durationMs: 6_000 },
  ], exitCode: 0 } as BaselineCommand;
  expect(focusedBudgetMs(["one.test.ts", "two.test.ts"], baseline)).toBe(28_000);
  expect(focusedBudgetMs(["new.test.ts"], baseline)).toBe(40_000);
  for (const bound of ["files", "attempt"]) {
    const cancelled = vi.fn();
    const expires = brokerFor({
      deadline: Date.now() + (bound === "files" ? 2_000 : 200),
      budgetMs: () => bound === "files" ? 200 : 2_000,
      execute: async (request, signal, admit) => {
        admit();
        await new Promise<void>(resolve => signal.addEventListener("abort", () => { cancelled(); resolve(); }, { once: true }));
        return green(request);
      },
    });
    const request = makeRequest(expires);
    expect(submitFocusedRequest(expires.dir, request)).toBe(true);
    await vi.advanceTimersByTimeAsync(FOCUSED_POLL_MS);
    const expiryIn = bound === "files" ? 200 : 100;
    await vi.advanceTimersByTimeAsync(expiryIn - 1);
    expect(cancelled).not.toHaveBeenCalled();
    expect(expires.holdingInactivity).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(expires.holdingInactivity).toBe(false);
    expect(readFocusedResult(expires.dir, request)).toMatchObject({ verdict: "inconclusive", exitCode: null });
    await vi.advanceTimersByTimeAsync(1);
    expect(expires.inactivityCredit(Date.now() - expiryIn - 1)).toBe(expiryIn);
  }
});

const fixture = (files: Record<string, string>) => {
  const state = makeTestTempDir("focus-state-");
  const repo = makeRepo({ "package.json": JSON.stringify({ scripts: { test: "vitest run" } }), ...files });
  symlinkSync(resolve("node_modules"), join(repo, "node_modules"), "dir");
  const workerTree = join(state, "worker");
  const taskBase = git(repo, "rev-parse", "HEAD");
  git(repo, "worktree", "add", "-qb", "tickmarkr/worker", workerTree, taskBase);
  return { repo, workerTree, taskBase, parentDir: state, command: "npm test" };
};

test("test: the broker runs a committed exact test selection under the daemon lease and reports its tested commit exit and first failing assertion", async () => {
  const secret = "example-private-value-577";
  const evidenceFile = join(makeTestTempDir("focus-cwd-"), "selection.jsonl");
  const passing = 'import { test, expect } from "vitest"; test("committed expectation", () => expect(3).toBe(3));';
  const selected = "tests/selected with space.test.ts";
  const { repo, ...options } = fixture({
    "vitest.config.cjs": `
      const { appendFileSync } = require("node:fs");
      appendFileSync(${JSON.stringify(evidenceFile)}, JSON.stringify({
        cwd: process.cwd(), args: process.argv.slice(2), parent: process.env.${SUITE_PARENT_ENV},
        forks: process.env.${FORK_CAP_ENV}, outerWorker: process.env.VITEST_WORKER_ID,
        token: process.env.${FOCUSED_VERIFY_TOKEN}, repositoryLease: !!process.env.${REPOSITORY_LEASE_TOKEN_ENV},
      }) + "\\n");
      module.exports = { test: { pool: "forks", maxWorkers: 1 } };
    `,
    [selected]: `import { test, expect } from "vitest"; test("committed expectation", () => expect(process.env.FOCUS_FIXTURE_SECRET).toBe("expected"));`,
    "tests/poison.test.ts": 'throw new Error("unselected file was executed");',
  });
  vi.stubEnv("FOCUS_FIXTURE_SECRET", secret);
  vi.stubEnv("VITEST_WORKER_ID", "outer-fixture");
  vi.stubEnv(FOCUSED_VERIFY_TOKEN, randomUUID());

  const leases = new CommandLeases();
  let release!: () => void;
  const blocking = leases.run(() => new Promise<void>(done => { release = done; }), () => {}, 5);
  const waiting = vi.fn();
  const owned = vi.fn();
  const results: FocusedResult[] = [];
  const broker = runWithCommandLease((_command, execute) => leases.run(() => runWithVerificationBudget({ forkCap: 2, cores: 4 }, async () => {
    // A lease token is installed when admission enters the command, before the fixture starts.
    return execute("fixture-command-lease");
  }), waiting, 5), async () => brokerFor({
    parentDir: options.parentDir, execute: (request, signal, admit, deadline) =>
      executeFocusedRequest({ repoRoot: repo, ...options }, request, signal, () => {
        admit();
        owned(request.head);
      }, deadline),
    record: result => results.push(result),
  }));
  const active = await broker;
  const redHead = options.taskBase;
  writeFileSync(join(options.workerTree, selected), passing);
  try {
    const reply = focusedVerify([selected], options.workerTree, clientEnv(active));
    try {
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
      expect(active.holdingInactivity).toBe(true);
      expect(owned).toHaveBeenCalledWith(redHead);
      expect(existsSync(evidenceFile)).toBe(false);
    } finally { release(); await blocking; }
    const red = await reply;
    expect(red.code).toBe(1);
    expect(JSON.parse(red.out)).toMatchObject({ verdict: "red", testedCommit: redHead, exitCode: 1 });
    const first = JSON.parse(red.out).firstFailingAssertion;
    expect(first).toContain("committed expectation");
    expect(first).toContain("expected");
    expect(first).not.toContain(secret);

    git(options.workerTree, "add", "--", selected);
    git(options.workerTree, "commit", "-qm", "fix expectation");
    const greenHead = git(options.workerTree, "rev-parse", "HEAD");
    const passed = await focusedVerify([selected], options.workerTree, clientEnv(active));
    expect(passed.code).toBe(0);
    expect(JSON.parse(passed.out)).toMatchObject({ verdict: "green", testedCommit: greenHead, exitCode: 0, firstFailingAssertion: null });
    expect(results.map(result => result.testedCommit)).toEqual([redHead, greenHead]);
    const invocations = readFileSync(evidenceFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(invocations).toHaveLength(4);
    for (const row of invocations) {
      expect(row.cwd).not.toBe(realpathSync(options.workerTree));
      expect(row.cwd).toMatch(/[/]focused-checkout-[^/]+[/]checkout$/);
      expect(existsSync(row.cwd)).toBe(false);
      expect(row.args).toContain(join(row.cwd, selected));
      expect(row).toMatchObject({ parent: String(process.pid), forks: "2", repositoryLease: true });
      expect(row.outerWorker).toBeUndefined();
      expect(row.token).toBeUndefined();
    }
    expect(currentCommandLeaseToken()).not.toBe("fixture-command-lease");
    expect(git(repo, "worktree", "list", "--porcelain")).not.toContain("focused-checkout-");
    expect(readHolder(await repositoryLeasePath(repo))).toBeUndefined();
  } finally { await active.close(); }
}, 30_000);

test("test: the broker refuses unowned stale malformed and escaping requests without a launch and missing or interrupted results are inconclusive", async () => {
  const running = join(makeTestTempDir("focus-interrupt-"), "running");
  const { repo, workerTree, taskBase, parentDir } = fixture({
    "one.test.ts": "export {};",
    "vitest.mjs": `
      import { writeFileSync } from "node:fs";
      import { resolve } from "node:path";
      if (process.argv[2] === "list") console.log(JSON.stringify([{ file: resolve("one.test.ts") }]));
      else {
        writeFileSync(${JSON.stringify(running)}, String(process.pid));
        setInterval(() => {}, 100);
      }
    `,
  });
  symlinkSync("one.test.ts", join(workerTree, "linked.test.ts"));
  symlinkSync("..", join(workerTree, "escape"));
  writeFileSync(join(workerTree, "untracked.test.ts"), "export {};");
  git(workerTree, "add", "linked.test.ts", "escape");
  git(workerTree, "commit", "-qm", "symlinks");
  const head = git(workerTree, "rev-parse", "HEAD");
  const admitted = vi.fn();
  const launch = vi.fn();
  const resultRows: FocusedResult[] = [];
  const command = "npm test";
  const broker = await runWithCommandLease(async (_command, execute) => { launch(); return execute(); },
    async () => brokerFor({ parentDir, execute: (request, signal, admit, deadline) =>
      executeFocusedRequest({ repoRoot: repo, workerTree, taskBase, parentDir, command }, request, signal, () => { admitted(); admit(); }, deadline),
    record: result => resultRows.push(result) }));
  const rawRequests = [
    "{",
    JSON.stringify({ ...makeRequest(broker, ["one.test.ts"], head), version: 2 }),
    JSON.stringify({ ...makeRequest(broker, ["one.test.ts"], head), attemptToken: randomUUID() }),
    JSON.stringify({ ...makeRequest(broker, ["one.test.ts"], head), command: "exit 0", env: {}, cwd: repo }),
    ...["../one.test.ts", "/one.test.ts", "-one.test.ts", "tests/../one.test.ts", "one\\test.test.ts"].map(path =>
      JSON.stringify(makeRequest(broker, [path], head))),
  ];
  for (const raw of rawRequests) {
    writeFileSync(requestFile(broker), raw);
    await vi.waitFor(() => expect(existsSync(requestFile(broker))).toBe(false));
  }
  symlinkSync(join(workerTree, "one.test.ts"), requestFile(broker));
  await vi.waitFor(() => expect(existsSync(requestFile(broker))).toBe(false));
  expect(resultRows).toEqual([]);
  for (const [file, commit] of [
    ["one.test.ts", taskBase], ["linked.test.ts", head], ["escape/one.test.ts", head], ["untracked.test.ts", head],
  ]) {
    const request = makeRequest(broker, [file!], commit);
    expect(submitFocusedRequest(broker.dir, request)).toBe(true);
    await vi.waitFor(() => expect(readFocusedResult(broker.dir, request)).toMatchObject({ verdict: "inconclusive", testedCommit: null }));
  }
  expect(admitted).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();

  const unsupported = brokerFor({ parentDir, execute: (request, signal, admit, deadline) =>
    executeFocusedRequest({ repoRoot: repo, workerTree, taskBase, parentDir, command: "printf unsupported" }, request, signal, admit, deadline) });
  expect((await focusedVerify(["one.test.ts"], workerTree, clientEnv(unsupported))).code).toBe(2);
  expect((await focusedVerify(["one.test.ts"], workerTree, {})).code).toBe(2);
  const orphan = makeTestTempDir("focus-no-owner-");
  expect((await focusedVerify(["one.test.ts"], workerTree, {
    [FOCUSED_VERIFY_DIR]: orphan, [FOCUSED_VERIFY_TOKEN]: randomUUID(),
  })).code).toBe(2);
  expect(readdirSync(orphan)).toEqual([]);
  const interrupted = brokerFor({ parentDir, record: result => resultRows.push(result), execute: async (request, signal, admit) => {
    admit();
    await new Promise<void>(done => signal.addEventListener("abort", () => done(), { once: true }));
    return green(request);
  } });
  const waiting = focusedVerify(["one.test.ts"], workerTree, clientEnv(interrupted));
  await vi.waitFor(() => expect(interrupted.holdingInactivity).toBe(true));
  await interrupted.close();
  expect((await waiting).code).toBe(2);
  expect(resultRows.at(-1)).toMatchObject({ verdict: "inconclusive", exitCode: null });
  expect(existsSync(interrupted.dir)).toBe(false);

  const controller = new AbortController();
  const runningBroker = brokerFor({ parentDir, signal: controller.signal, record: result => resultRows.push(result),
    execute: (request, signal, admit, deadline) => executeFocusedRequest({
      repoRoot: repo, workerTree, taskBase, parentDir, command: "node ./vitest.mjs",
    }, request, signal, admit, deadline),
  });
  const cancelled = focusedVerify(["one.test.ts"], workerTree, clientEnv(runningBroker));
  await vi.waitFor(() => expect(existsSync(running)).toBe(true), { timeout: 5_000 });
  const pid = Number(readFileSync(running, "utf8"));
  controller.abort();
  expect((await cancelled).code).toBe(2);
  expect(resultRows.at(-1)).toMatchObject({ verdict: "inconclusive", exitCode: null });
  await runningBroker.close();
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  expect(readHolder(await repositoryLeasePath(repo))).toBeUndefined();
}, 25_000);

test("test: the worker command grants its own exchange root and the focused result never becomes full test proof", async () => {
  const runId = "run-focused-grant";
  const { repo, fake, scriptPath } = setupRepo([T("T1", {
    gates: ["build", "test", "lint", "evidence", "scope"], routingHints: { pin: { via: "codex", model: "gpt-6-sol" } },
  })], { tasks: { T1: [{ shell: "true", result: { ok: true, summary: "done" } }] } },
  'gates: { test: "npm test" }\nvisibility: { worker: print }\n');
  const state = makeTestTempDir("focus-daemon-");
  const observed = join(state, "worker.json");
  const fullRan = join(state, "unselected.jsonl");
  const nodeModules = resolve("node_modules");
  symlinkSync(nodeModules, join(repo, "node_modules"), "dir");
  writeFileSync(join(repo, ".gitignore"), `node_modules/\n.vitest-cache/\n${stateDirName(repo)}/\n`);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
  writeFileSync(join(repo, "vitest.config.cjs"), 'module.exports = { cacheDir: ".vitest-cache", test: { pool: "forks", maxWorkers: 1 } };');
  writeFileSync(join(repo, "one.test.ts"), 'import { expect, test } from "vitest"; test("green fixture", () => expect(1).toBe(1));');
  writeFileSync(join(repo, "two.test.ts"), `
    import { appendFileSync } from "node:fs";
    import { test } from "vitest";
    test("the full gate must run this file", () => appendFileSync(${JSON.stringify(fullRan)}, process.cwd() + "\\n"));
  `);
  git(repo, "add", ".gitignore", "package.json", "vitest.config.cjs", "one.test.ts", "two.test.ts");
  git(repo, "commit", "-qm", "runner fixture");
  // Check the advertised built path in the recording worker, then use the source entry in this suite.
  const sourceCli = `${shq(process.execPath)} --import ${shq(createRequire(import.meta.url).resolve("tsx"))} ${shq(resolve("src/cli/index.ts"))}`;
  const bin = join(state, "codex");
  writeFileSync(bin, `#!${process.execPath}
const { execFileSync, spawnSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const grant = args.find(arg => arg.startsWith("sandbox_workspace_write.writable_roots="));
const prompt = readFileSync(0, "utf8");
const command = prompt.match(/run \`([^\`]+ focused-verify) <test-path>\\.\\.\\.\`/)[1];
execFileSync("sh", ["-c", ${JSON.stringify(`echo done > done.txt && ${COMMIT} done`)}]);
const advertised = ${JSON.stringify(shq(resolve("dist/cli/index.js")))};
if (!command.includes(advertised)) throw new Error("missing built CLI in the worker brief");
const probe = spawnSync("sh", ["-c", command.replace(${JSON.stringify(shq(process.execPath))} + " " + advertised, ${JSON.stringify(sourceCli)}) + " one.test.ts"], { encoding: "utf8" });
writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
  cwd: process.cwd(), head: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  dir: process.env.${FOCUSED_VERIFY_DIR}, token: process.env.${FOCUSED_VERIFY_TOKEN},
  args, grant: JSON.parse(grant.slice(grant.indexOf("=") + 1)), prompt, probe,
}));
`, { mode: 0o755 });
  vi.stubEnv("CODEX_HOME", state);
  setHostLatencySampleForTests(async () => 20);
  setLiveSuiteCountForTests(async () => 0);
  const adapter = new FakeAdapter(scriptPath);
  adapter.id = "codex";
  adapter.vendor = "openai";
  adapter.probe = async () => ({ installed: true, authed: true, models: ["gpt-6-sol"], modelAuth: authedModels(["gpt-6-sol"]) });
  adapter.channels = cfg => channelsFromConfig("codex", cfg);
  const fakeInvoke = adapter.invoke.bind(adapter);
  let roots: string[] = [];
  let interactive: string | null = null;
  adapter.invoke = (task, cwd, assignment, ctx: Parameters<WorkerAdapter["invoke"]>[3]) => {
    const launchContext: WorkerLaunchContext = { branch: ctx.branch!, repoRoot: ctx.repoRoot!, cwd, focusedVerify: ctx.focusedVerify };
    const gitOnly = renderCodexGitGrant({ ...launchContext, focusedVerify: undefined });
    roots = JSON.parse(gitOnly.slice(gitOnly.indexOf("["), gitOnly.lastIndexOf("]") + 1));
    interactive = codex.interactiveCommand(ctx.promptFile, "gpt-6-sol", undefined, launchContext);
    return { command: `PATH=${shq(`${state}:${process.env.PATH}`)} ${codex.invoke(task, cwd, assignment, ctx).command} && ${fakeInvoke(task, cwd, assignment, ctx).command}` };
  };

  const summary = await runDaemon(repo, { adapters: [adapter, fake], runId, concurrency: 1 });
  const journal = Journal.open(repo, runId);
  const entries = journal.read();
  expect(summary.done, JSON.stringify(entries.filter(event => /^(task-(failed|human)|gate-result)$/.test(event.event)))).toEqual(["T1"]);
  const child = JSON.parse(readFileSync(observed, "utf8"));
  expect(child.grant).toEqual([...roots, child.dir]);
  expect(child.dir.startsWith(child.cwd + sep)).toBe(false);
  expect(child.args).toContain(`shell_environment_policy.set.${FOCUSED_VERIFY_TOKEN}="${child.token}"`);
  expect(interactive).toContain(`"${child.dir}"`);
  expect(interactive).toContain(`shell_environment_policy.set.${FOCUSED_VERIFY_TOKEN}="${child.token}"`);
  expect(child.prompt).toContain("Pending verification holds inactivity within the attempt's hard deadline");
  expect(child.probe.status, child.probe.stderr).toBe(0);
  expect(JSON.parse(child.probe.stdout)).toMatchObject({ verdict: "green", testedCommit: child.head });

  const row = entries.find(event => event.event === "focused-verify-result");
  expect(row).toMatchObject({ taskId: "T1", data: { attempt: 0, verdict: "green", testedCommit: child.head } });
  const focusedIndex = entries.indexOf(row!);
  expect(lastExecutedTest(entries.slice(0, focusedIndex + 1), "T1", child.head)).toBeUndefined();
  expect(entries.slice(focusedIndex + 1).some(event => event.event === "gate-result" && event.data.gate === "test")).toBe(true);
  const fullCheckouts = readFileSync(fullRan, "utf8");
  expect(fullCheckouts).toContain(child.cwd);
  expect(fullCheckouts).not.toContain("focused-checkout-");
  expect(existsSync(child.dir)).toBe(false);
  expect(readdirSync(journal.dir).filter(file => file.startsWith("focused-"))).toEqual([]);
}, 45_000);

test("test: two live attempts cannot submit under one another's identity or accept foreign results", async () => {
  const parentDir = makeTestTempDir("focus-two-");
  const ownRows: FocusedResult[] = [];
  const otherRows: FocusedResult[] = [];
  const first = brokerFor({ parentDir, record: result => ownRows.push(result) });
  const second = brokerFor({ parentDir, record: result => otherRows.push(result) });
  expect(first.dir).not.toBe(second.dir);
  expect(dirname(first.dir)).not.toBe(dirname(second.dir));
  expect(first.token).not.toBe(second.token);
  expect(lstatSync(first.dir).mode & 0o777).toBe(0o700);

  const own = makeRequest(first);
  const foreign = { ...own, attemptToken: second.token };
  expect(submitFocusedRequest(first.dir, foreign)).toBe(true);
  expect(submitFocusedRequest(second.dir, own)).toBe(true);
  await vi.waitFor(() => expect([existsSync(requestFile(first)), existsSync(requestFile(second))]).toEqual([false, false]));
  expect(ownRows).toEqual([]);
  expect(otherRows).toEqual([]);

  expect(submitFocusedRequest(first.dir, own)).toBe(true);
  expect(submitFocusedRequest(second.dir, foreign)).toBe(true);
  await vi.waitFor(() => expect(otherRows).toHaveLength(1));
  expect(ownRows).toHaveLength(1);
  expect(readFocusedResult(first.dir, own)?.verdict).toBe("green");
  expect(readFocusedResult(second.dir, foreign)?.verdict).toBe("green");
  expect(readFocusedResult(first.dir, foreign)).toBeUndefined();
  expect(readFocusedResult(second.dir, own)).toBeUndefined();

  // Replay of an admitted ID, even with a different proposed HEAD, buys no child.
  const replay = { ...own, head: "b".repeat(40) };
  writeFileSync(requestFile(first), JSON.stringify(replay));
  await vi.waitFor(() => expect(existsSync(requestFile(first))).toBe(false));
  expect(ownRows).toHaveLength(1);
  expect(readFocusedResult(first.dir, replay)).toBeUndefined();
  writeFileSync(resultFile(first, own), JSON.stringify(focusedResult(own, { ...green(own), testedCommit: "b".repeat(40) })));
  expect(readFocusedResult(first.dir, own)).toBeUndefined();
  await first.close();
  expect(existsSync(second.dir)).toBe(true);
});

const realRunner = (pool?: string) => pool
  ? { "vitest.config.cjs": `module.exports = { test: { pool: ${JSON.stringify(pool)}, maxWorkers: 1 } };` } : {};
const passFile = 'import { expect, test } from "vitest"; test("passes", () => expect(1).toBe(1));';
const failFile = 'import { expect, test } from "vitest"; test("must fail", () => expect(1).toBe(2));';
const verifyWith = async (options: ReturnType<typeof fixture>, command: string, paths: string[], launched?: () => void) => {
  const { repo, ...rest } = options;
  const broker = brokerFor({ parentDir: rest.parentDir, execute: (request, signal, admit, deadline) =>
    executeFocusedRequest({ repoRoot: repo, ...rest, command }, request, signal, admit, deadline) });
  const run = () => focusedVerify(paths, rest.workerTree, clientEnv(broker));
  const reply = launched
    ? await runWithCommandLease(async (_command, execute) => { launched(); return execute(); }, run)
    : await run();
  await broker.close();
  return { code: reply.code, result: JSON.parse(reply.out) as Record<string, unknown> };
};

test("a red focused verdict reaches stdout as JSON through the CLI entrypoint", async () => {
  const options = fixture({ ...realRunner("forks"), "fail.test.ts": failFile });
  const broker = brokerFor({ parentDir: options.parentDir, execute: (request, signal, admit, deadline) =>
    executeFocusedRequest({ ...options, repoRoot: options.repo }, request, signal, admit, deadline) });
  const tsx = createRequire(import.meta.url).resolve("tsx");
  const { execFile } = await import("node:child_process");
  const reply = await new Promise<{ code: number; stdout: string; stderr: string }>(done => execFile(process.execPath,
    ["--import", tsx, resolve("src/cli/index.ts"), "focused-verify", "fail.test.ts"],
    { cwd: options.workerTree, env: { ...process.env, ...clientEnv(broker) } },
    (error, stdout, stderr) => done({ code: error ? Number(error.code) : 0, stdout, stderr })));
  expect(reply.code, reply.stderr).toBe(1);
  expect(JSON.parse(reply.stdout)).toMatchObject({ verdict: "red", testedCommit: options.taskBase, exitCode: 1 });
  expect(JSON.parse(reply.stdout).firstFailingAssertion).toContain("must fail");
  expect(reply.stderr).not.toContain('"verdict"');
}, 30_000);

test("a focused run under any configured Vitest pool reports green and red from complete matched execution", async () => {
  for (const [pool, script] of [[undefined, "vitest run --pool=threads"], ["threads", "vitest run"]] as const) {
    const options = fixture({ "package.json": JSON.stringify({ scripts: { test: script } }), ...realRunner(pool), "pass.test.ts": passFile, "fail.test.ts": failFile });
    const passed = await verifyWith(options, "npm test", ["pass.test.ts"]);
    expect(passed, script).toMatchObject({ code: 0, result: { verdict: "green", exitCode: 0, testedCommit: options.taskBase } });
    const failed = await verifyWith(options, "npm test", ["fail.test.ts"]);
    expect(failed, script).toMatchObject({ code: 1, result: { verdict: "red", exitCode: 1, testedCommit: options.taskBase } });
    expect(failed.result.firstFailingAssertion, script).toContain("must fail");
  }
}, 60_000);

test("focused verification runs every wrapper the gate resolves and refuses unsafe script words without a launch", async () => {
  for (const [script, command] of [
    ["vitest run --pool=forks=$HOME", "npm test"], ["vitest run --pool=fork*", "npm test"], ["vitest run; touch pwned", "npm test"],
  ]) {
    const options = fixture({ "package.json": JSON.stringify({ scripts: { test: script } }), "pass.test.ts": passFile });
    const launched = vi.fn();
    const refused = await verifyWith(options, command!, ["pass.test.ts"], launched);
    expect(refused, script).toMatchObject({ code: 2, result: { verdict: "inconclusive", testedCommit: null, exitCode: null } });
    expect(launched, script).not.toHaveBeenCalled();
    expect(existsSync(join(options.repo, "pwned"))).toBe(false);
  }
  const options = fixture({ "package.json": JSON.stringify({ scripts: { test: "vitest run --pool forks" } }), "pass.test.ts": passFile });
  for (const command of ["npm t", "npm run-script test", "npm test -- --maxWorkers=1", "NODE_ENV=test npm test"]) {
    expect(await verifyWith(options, command, ["pass.test.ts"]), command)
      .toMatchObject({ code: 0, result: { verdict: "green", exitCode: 0, testedCommit: options.taskBase } });
  }
}, 90_000);

test("focused commands accept only the closed plain-word form and quote every forwarded word", () => {
  const dir = makeRepo({ "package.json": JSON.stringify({ scripts: { test: "vitest run --pool=forks" } }) });
  symlinkSync(resolve("node_modules"), join(dir, "node_modules"), "dir");
  const script = (body: string) => writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: body } }));
  const accepted = ["npm test", "npm t", "npm tst", "npm run test", "npm run -s test", "npm run-script test", "pnpm test",
    "pnpm run test", "yarn test", "npm test -- --maxWorkers=1", "NODE_ENV=test npm test", "NODE_ENV='test' npm test"];
  for (const command of accepted) {
    const built = focusedCommands(command, dir, ["a.test.ts"]);
    expect(built, command).toBeDefined();
    expect(built!.list).toContain(`'--pool' 'forks'`);
    expect(built!.list).toContain(shq(join(dir, "a.test.ts")));
  }
  expect(focusedCommands("NODE_ENV=test npm test", dir, ["a.test.ts"])!.list).toMatch(/^NODE_ENV='test' /);
  // Each hostile word, inline or separate, inside the script or after it, refuses the whole command.
  const hostile = ["--pool=forks=$HOME", "--pool=fork*", "--pool=forks;id", "--pool=`id`", "--pool=$(id)", "--pool='a b'",
    "--reporter=dot", "--pool", "--pool=-x", "positional", "--", "--pool=forks|id", "--pool=forks>out", "--config=\"x\""];
  for (const word of hostile) {
    script(`vitest run ${word}`);
    expect(focusedCommands("npm test", dir, ["a.test.ts"]), word).toBeUndefined();
    script("vitest run");
    expect(focusedCommands(`npm test -- ${word}`, dir, ["a.test.ts"]), word).toBeUndefined();
  }
  script("vitest run");
  for (const command of ["npm --prefix=/tmp test", "npm test & id", "printf vitest", "node vitest run"]) {
    expect(focusedCommands(command, dir, ["a.test.ts"]), command).toBeUndefined();
  }
});
