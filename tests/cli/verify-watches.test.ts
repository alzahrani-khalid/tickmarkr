import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { verify } from "../../src/cli/commands/verify.js";
import { tickmarkrDir } from "../../src/graph/graph.js";
import { runDaemon } from "../../src/run/daemon.js";
import { makeRepo, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const git = (repo: string, ...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
const A_TEST = 'const { ship } = require("./ship.js"); require("node:test").test("free at 50", () => require("node:assert").equal(ship(50), 0));\n';
const pkg = (script: string): string => JSON.stringify({ name: "shop", scripts: { test: script } });
/** The commit sets the script to `now`, and brings the code `ship`. */
const project = (before: string, now: string, ship: string): string => {
  const repo = makeRepo({ "package.json": pkg(before), "ship.js": "exports.ship = (n) => (n >= 50 ? 0 : 5);\n", "a.test.js": A_TEST });
  git(repo, "checkout", "-qb", "work");
  writeFileSync(join(repo, "package.json"), pkg(now)); writeFileSync(join(repo, "ship.js"), `${ship}\n`);
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "change", "--no-gpg-sign");
  return repo;
};
const GOOD = "exports.ship = (n) => (n < 50 ? 5 : 0);", BAD = "exports.ship = (n) => (n > 50 ? 0 : 5);";
type Told = { verdict: string; notRun: { gate: string; why: string }[] };
const check = async (repo: string, ...args: string[]) => { const { code, out } = await verify(["--local", "--base", "main", "--json", ...args], repo); return { ...JSON.parse(out) as Told, code: code ?? 0 }; };

let said: string[] = [];
beforeEach(() => {
  const home = makeTestTempDir("watches-home-");
  for (const name of ["HOME", "XDG_CONFIG_HOME"]) vi.stubEnv(name, home);
  said = [];
  vi.spyOn(console, "error").mockImplementation((line: unknown) => { said.push(String(line)); });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

// Without the rule each of these waits half an hour for the base alone, so the time limit of a test is the proof.
test("a test command that waits for changes is not started: INCOMPLETE at once, and the command that is named instead finds the mistake", async () => {
  const repo = project("node --test --watch", "node --test --watch", BAD), told = await check(repo);
  expect(told).toMatchObject({ code: 3, verdict: "INCOMPLETE", notRun: [{ gate: "test", why: expect.stringContaining("(node --test --watch), so it was not started. Name one that runs the tests once: --test 'node --test'") }] });
  expect(said.join("\n")).not.toContain("capturing baseline");
  const { out } = await verify(["--local", "--base", "main"], repo);
  expect(out).toContain("SKIP test — node --test --watch never ends by itself — not started");
  expect(out).not.toContain("no test command detected");
  expect(await check(repo, "--test", "node --test")).toMatchObject({ code: 2, verdict: "RED" });
  expect((await check(repo, "--require", "test")).notRun).toHaveLength(1);
}, 120_000);

test("a commit that repairs such a script is checked with the new one, and the old one is not started at the base either", async () => {
  expect(await check(project("node --test --watch", "node --test", GOOD))).toMatchObject({ code: 0, verdict: "GREEN", notRun: [] });
  expect(said.join("\n")).toContain('baseline capture for "test" was not started, since node --test --watch waits for changes');
  expect(await check(project("node --test --watch", "node --test", BAD))).toMatchObject({ code: 2, verdict: "RED" });
}, 120_000);

test("the tests that such a commit changed do not run once more as they were, for the old command would wait", async () => {
  const repo = project("node --test --watch", "node --test", GOOD);
  writeFileSync(join(repo, "a.test.js"), `${A_TEST}${A_TEST.replace("free at 50", "free at 51").replace("ship(50)", "ship(51)").replace("const { ship }", "const { ship: other }").replace("ship(51)", "other(51)")}`);
  git(repo, "commit", "-qam", "more", "--no-gpg-sign");
  const { code, out } = await verify(["--local", "--base", "main"], repo);
  expect(code ?? 0).toBe(0);
  expect(out).toContain("the test command before this change waits for changes and never ends by itself");
}, 120_000);

test("a run does not start with such a command, and leaves nothing behind", async () => {
  const { repo, fake } = setupRepo([T("T1", { files: ["work.txt"] })], { tasks: {} }, "gates: { test: 'npx jest --watch' }\n"), before = git(repo, "for-each-ref", "refs/heads");
  await expect(runDaemon(repo, { runId: "run-watching", adapters: [fake] })).rejects.toThrow(/refusing to start: the test command waits for changes and never ends by itself \(npx jest --watch\).*--test 'npx jest'/);
  expect(git(repo, "for-each-ref", "refs/heads")).toBe(before);
  expect(existsSync(join(tickmarkrDir(repo), "runs", "run-watching"))).toBe(false);
}, 60_000);

// Playwright, up to 1.56, does this with its HTML reporter when a test fails, also without a terminal. This one ends by itself after a minute.
test("a runner that serves the report of a failed run is told not to, so the answer is RED and not the time limit", async () => {
  vi.stubEnv("PLAYWRIGHT_HTML_OPEN", "always");
  const repo = project("node runner.js", "node runner.js", BAD);
  writeFileSync(join(repo, "runner.js"), 'const bad = require("./ship.js").ship(50) !== 0; console.log(bad ? "  1 failed" : "  1 passed"); process.exitCode = bad ? 1 : 0;\nif (bad && (process.env.PLAYWRIGHT_HTML_OPEN !== "never" || process.env.PW_TEST_HTML_REPORT_OPEN !== "never")) setTimeout(() => {}, 60_000);\n');
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "runner", "--no-gpg-sign");
  const from = Date.now();
  expect(await check(repo, "--test", "node runner.js")).toMatchObject({ code: 2, verdict: "RED" });
  expect(Date.now() - from).toBeLessThan(50_000);
}, 180_000);
