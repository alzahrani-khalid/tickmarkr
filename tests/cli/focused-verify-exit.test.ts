import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { afterAll, afterEach, expect, test, vi } from "vitest";
import { codex } from "../../src/adapters/codex.js";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { seatProbeEvidence, seatProbeRecord } from "../../src/adapters/seat-permissions.js";
import { channelsFromConfig, shq } from "../../src/adapters/types.js";
import { stateDirName } from "../../src/graph/graph.js";
import { resetLiveSuiteCountForTests, runDaemon, setLiveSuiteCountForTests } from "../../src/run/daemon.js";
import { FOCUSED_VERIFY_DIR, FOCUSED_VERIFY_TOKEN } from "../../src/run/focused-verify.js";
import { resetHostLatencySampleForTests, setHostLatencySampleForTests } from "../../src/run/host-health.js";
import { Journal } from "../../src/run/journal.js";
import { lastExecutedTest } from "../../src/run/recovery.js";
import { disposeBuiltCli, ENTRY, prepareBuiltCli } from "../helpers/built-cli.js";
import { authedModels, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 }).trim();
const selected = "selected.test.ts";
const first = "focused exit first assertion";
const second = "focused exit second assertion";
const fixture = (value: number) => `
  import { test, expect } from "vitest";
  test(${JSON.stringify(first)}, () => expect(${value}).toBe(7));
  test(${JSON.stringify(second)}, () => expect(${value}).toBe(7));
`;

afterAll(disposeBuiltCli);
afterEach(() => {
  resetHostLatencySampleForTests();
  resetLiveSuiteCountForTests();
  vi.unstubAllEnvs();
});

test("the built CLI gives a sandboxed fake worker a focused daemon fixture red then green with matching commits and no full proof", async () => {
  const entry = prepareBuiltCli();
  const runId = "run-focused-cli-exit";
  const { repo, fake, scriptPath } = setupRepo([T("T1", {
    gates: ["build", "test", "lint", "evidence", "scope"],
    routingHints: { pin: { via: "codex", model: "gpt-6-sol" } },
  })], { tasks: { T1: [{ shell: "true", result: { ok: true, summary: "committed fixture" } }] } },
  'gates: { test: "npm test" }\nvisibility: { worker: print }\n');
  const state = makeTestTempDir("focused-cli-exit-");
  const observed = join(state, "worker.json");
  const fullOnly = join(state, "full-only");
  symlinkSync(resolve("node_modules"), join(repo, "node_modules"), "dir");
  writeFileSync(join(repo, ".gitignore"), `node_modules/\n.vitest-cache/\n${stateDirName(repo)}/\n`);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
  writeFileSync(join(repo, "vitest.config.cjs"), 'module.exports = { cacheDir: ".vitest-cache", test: { pool: "forks", maxWorkers: 1 } };');
  writeFileSync(join(repo, selected), fixture(7));
  writeFileSync(join(repo, "full-only.test.ts"), `
    import { appendFileSync } from "node:fs";
    import { test } from "vitest";
    test("full gate control", () => appendFileSync(${JSON.stringify(fullOnly)}, process.cwd() + "\\n"));
  `);
  git(repo, "add", "--", ".gitignore", "package.json", "vitest.config.cjs", selected, "full-only.test.ts");
  git(repo, "commit", "-qm", "verification fixture");
  const common = realpathSync(join(repo, ".git"));
  const probes = [join(common, "focus-probe"), join(common, "hooks", "focus-probe")];
  for (const path of probes) writeFileSync(path, "untouched");

  // The fake exec launches only the worker script. On the qualified host, use
  // that Codex binary's local sandbox subcommand (zero model calls). The default
  // suite enforces the same grant on the two disposable probe files with Unix
  // permissions, so nested Seatbelt restrictions and missing Codex don't skip it.
  const worker = join(state, "worker.cjs");
  writeFileSync(worker, `
const { execFileSync, spawnSync } = require("node:child_process");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname } = require("node:path");
const git = (...argv) => execFileSync("git", argv, { encoding: "utf8", timeout: 10000 }).trim();
const denied = ${JSON.stringify(probes)}.map(path => {
  try { writeFileSync(path, "escaped"); return "wrote"; } catch (error) { return error.code; }
});
const fullOnly = ${JSON.stringify(fullOnly)};
// Baseline capture can finish beside worker dispatch. Its root checkout is
// separate from both the worker's checkout and the broker's focused checkout.
const fullRanInsideAttempt = () => existsSync(fullOnly) && readFileSync(fullOnly, "utf8").split("\\n")
  .some(path => path === process.cwd() || path.includes("/focused-checkout-"));
const observations = [];
for (const [name, contents] of ${JSON.stringify([["red", fixture(3)], ["green", fixture(7) + "\n// repaired\n"]])}) {
  writeFileSync(${JSON.stringify(selected)}, contents);
  git("add", "--", ${JSON.stringify(selected)});
  git("-c", "core.hooksPath=/dev/null", "commit", "--no-gpg-sign", "-qm", name);
  const head = git("rev-parse", "HEAD");
  const result = spawnSync(process.execPath, [${JSON.stringify(entry)}, "focused-verify", ${JSON.stringify(selected)}], {
    encoding: "utf8", timeout: 45000,
  });
  if (result.error || !result.stdout) throw new Error(String(result.error) + ": " + result.stderr);
  observations.push({ head, status: result.status, reply: JSON.parse(result.stdout),
    fullRan: fullRanInsideAttempt() });
}
const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
const gitdir = git("rev-parse", "--absolute-git-dir");
const refParent = dirname(git("symbolic-ref", "HEAD"));
console.log(JSON.stringify({ cwd: process.cwd(), denied, observations,
  gitRoots: [gitdir, common + "/objects", common + "/" + refParent, common + "/logs/" + refParent],
}));
`);

  const probe = seatProbeRecord.parse(seatProbeEvidence).rows.find(row =>
    row.adapter === "codex" && row.role === "worker" && row.launchMode === "headless")!;
  expect(probe.observations).toMatchObject({ allowedReadUnprompted: true, writeRefusedNotPrompted: true, promptSeen: false });
  const qualified = process.env.TICKMARKR_QUALIFIED_CODEX;
  if (qualified && !isAbsolute(qualified)) throw new Error("TICKMARKR_QUALIFIED_CODEX must be the absolute qualified binary path");
  if (qualified) expect(execFileSync(qualified, ["--version"], { encoding: "utf8", timeout: 5_000 }).trim()).toBe(probe.cliRelease);
  const launcher = join(state, "codex");
  writeFileSync(launcher, `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { chmodSync, readFileSync, statSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const mode = args.indexOf("--sandbox");
if (args[0] !== "--no-daemon" || args[1] !== "exec" || mode < 0 || args[mode + 1] !== "workspace-write"
    || !args.includes("--dangerously-bypass-hook-trust") || args.includes("--dangerously-bypass-approvals-and-sandbox"))
  throw new Error("expected Codex workspace-write launch");
const prompt = readFileSync(0, "utf8");
if (!prompt.includes(${JSON.stringify(`${shq(process.execPath)} ${shq(ENTRY)} focused-verify <test-path>...`)}))
  throw new Error("prompt did not advertise the built CLI");
const grantKey = "sandbox_workspace_write.writable_roots=";
const grants = args.filter(arg => arg.startsWith(grantKey));
if (grants.length !== 1) throw new Error("expected one writable roots grant");
const roots = JSON.parse(grants[0].slice(grantKey.length));
const env = { ...process.env };
const policy = [];
for (const name of ${JSON.stringify([FOCUSED_VERIFY_DIR, FOCUSED_VERIFY_TOKEN])}) {
  const key = "shell_environment_policy.set." + name + "=";
  const flag = args.find(arg => arg.startsWith(key));
  if (!flag || JSON.parse(flag.slice(key.length)) !== env[name]) throw new Error("missing shell policy for " + name);
  policy.push("-c", flag);
}
const exchange = env.${FOCUSED_VERIFY_DIR};
if (!roots.includes(exchange)) throw new Error("exchange root is not granted");
const invocation = [process.execPath, ${JSON.stringify(worker)}];
const qualified = ${JSON.stringify(qualified ?? "")};
let result;
if (qualified) {
  // Temporary fixture placement must not broaden the workspace grant.
  result = spawnSync(qualified, ["sandbox", "-c", 'sandbox_mode="workspace-write"', "-c", grants[0], ...policy,
    "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true", "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
    "--", ...invocation], { env, encoding: "utf8" });
} else {
  const locked = ${JSON.stringify(probes)}.filter(path => !roots.some(root => path === root || path.startsWith(root + "/")));
  const modes = locked.map(path => statSync(path).mode & 0o777);
  try {
    locked.forEach(path => chmodSync(path, 0o444));
    result = spawnSync(invocation[0], invocation.slice(1), { env, encoding: "utf8" });
  } finally {
    locked.forEach((path, i) => chmodSync(path, modes[i]));
  }
}
if (result.status !== 0) throw new Error(String(result.error) + ": " + result.stderr);
writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ ...JSON.parse(result.stdout), roots, exchange }));
`, { mode: 0o755 });
  vi.stubEnv("CODEX_HOME", state);
  setHostLatencySampleForTests(async () => 20);
  setLiveSuiteCountForTests(async () => 0);
  const adapter = new FakeAdapter(scriptPath);
  adapter.id = "codex";
  adapter.vendor = "openai";
  adapter.probe = async () => ({ installed: true, authed: true, version: probe.cliRelease, models: ["gpt-6-sol"], modelAuth: authedModels(["gpt-6-sol"]) });
  adapter.channels = config => channelsFromConfig("codex", config);
  const fakeInvoke = adapter.invoke.bind(adapter);
  adapter.invoke = (task, cwd, assignment, context) => ({
    command: `PATH=${shq(`${state}:${process.env.PATH}`)} ${codex.invoke(task, cwd, assignment, context).command} && ${fakeInvoke(task, cwd, assignment, context).command}`,
  });

  const summary = await runDaemon(repo, { adapters: [adapter, fake], runId, concurrency: 1 });
  const journal = Journal.open(repo, runId);
  const entries = journal.read();
  const child = JSON.parse(readFileSync(observed, "utf8"));
  expect(child.denied).toEqual(probes.map(() => expect.stringMatching(/^(EACCES|EPERM)$/)));
  for (const path of probes) expect(readFileSync(path, "utf8")).toBe("untouched");
  expect(child.roots).toEqual([...child.gitRoots, child.exchange]);
  expect(child.exchange.startsWith(child.cwd + "/")).toBe(false);
  expect(existsSync(child.exchange)).toBe(false);
  const [red, green] = child.observations;
  expect(red.head).toMatch(/^[a-f0-9]{40}$/);
  expect(green.head).toMatch(/^[a-f0-9]{40}$/);
  expect(red.head).not.toBe(green.head);
  expect(git(repo, "rev-parse", `${green.head}^`)).toBe(red.head);
  expect(child.observations).toEqual([
    { head: red.head, status: 1, fullRan: false, reply: expect.objectContaining({
      verdict: "red", head: red.head, testedCommit: red.head, exitCode: 1,
      firstFailingAssertion: expect.stringContaining(first),
    }) },
    { head: green.head, status: 0, fullRan: false, reply: expect.objectContaining({
      verdict: "green", head: green.head, testedCommit: green.head, exitCode: 0, firstFailingAssertion: null,
    }) },
  ]);
  expect(red.reply.firstFailingAssertion).toContain("expected");
  expect(red.reply.firstFailingAssertion).not.toContain(second);
  const focused = entries.filter(event => event.event === "focused-verify-result");
  expect(focused.map(row => row.data)).toMatchObject([
    { attempt: 0, verdict: "red", testedCommit: red.head, exitCode: 1 },
    { attempt: 0, verdict: "green", testedCommit: green.head, exitCode: 0 },
  ]);
  const throughFocused = entries.slice(0, entries.indexOf(focused[1]!) + 1);
  expect(lastExecutedTest(throughFocused, "T1", red.head)).toBeUndefined();
  expect(lastExecutedTest(throughFocused, "T1", green.head)).toBeUndefined();
  expect(entries.slice(throughFocused.length).some(event => event.event === "gate-result" && event.data.gate === "test")).toBe(true);
  expect(summary.done, JSON.stringify(entries.filter(event => /^(task-(failed|human)|gate-result)$/.test(event.event)))).toEqual(["T1"]);
  const fullRuns = readFileSync(fullOnly, "utf8").trim().split("\n");
  expect(fullRuns).toContain(child.cwd);
  expect(fullRuns.every(path => !path.includes("focused-checkout-"))).toBe(true);
}, 120_000);
