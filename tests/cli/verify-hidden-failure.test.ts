import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { verify } from "../../src/cli/commands/verify.js";
import { SECRET_NAME } from "../../src/run/redact.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

const git = (repo: string, ...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
const PASSES = 'require("node:test").test("free at 50", () => {});\n', FAILS = 'require("node:test").test("free at 50", () => { throw new Error("no"); });\n';
const pkg = (script: string, more: object = {}): string => JSON.stringify({ name: "shop", scripts: { test: script }, ...more });
/** A project, and a branch with one commit on it. */
function project(base: Record<string, string>, change: Record<string, string>): string {
  const repo = makeRepo({ "src/a.js": "exports.a = 1;\n", ...base });
  git(repo, "checkout", "-qb", "work");
  for (const [path, text] of Object.entries({ "src/a.js": "exports.a = 2;\n", ...change })) writeFileSync(join(repo, path), text);
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "change", "--no-gpg-sign");
  return repo;
}
type Told = { code: number; verdict: string; notRun: { gate: string; why: string }[]; takenOut?: { edited?: unknown } };
const check = async (repo: string, ...args: string[]): Promise<Told> => {
  const { code, out } = await verify(["--local", "--base", "main", "--json", ...args], repo);
  return { ...JSON.parse(out) as Told, code: code ?? 0 };
};
const text = async (repo: string): Promise<string> => (await verify(["--local", "--base", "main"], repo)).out;

beforeEach(() => {
  const home = makeTestTempDir("hidden-failure-home-");
  for (const name of ["HOME", "XDG_CONFIG_HOME"]) vi.stubEnv(name, home);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

test("a failed test behind a pipe is not green, also when the result is used again or was kept by an earlier version", async () => {
  const repo = project({ "package.json": pkg("node --test | tee out.log"), ".gitignore": "out.log\n.tickmarkr\n", "a.test.js": PASSES }, { "a.test.js": FAILS });
  const hidden = { code: 3, verdict: "INCOMPLETE", notRun: [{ gate: "test", why: expect.stringMatching(/ended with 0, and its output says that tests failed \(. fail 1\)/) }] };
  expect(await check(repo)).toMatchObject(hidden);
  expect(await check(repo)).toMatchObject(hidden);
  const out = await text(repo);
  expect(out).toContain("SKIP test — the command hides how the tests ended");
  expect(out).not.toContain("PASS test");
  const kept = join(repo, ".tickmarkr", "verdicts");
  for (const name of readdirSync(kept)) {
    const record = JSON.parse(readFileSync(join(kept, name), "utf8")) as { testsRead?: unknown; verdict: { gate: string; meta?: { saidFailed?: unknown } } };
    if (record.verdict.gate !== "test") continue;
    delete record.verdict.meta?.saidFailed;
    writeFileSync(join(kept, name), JSON.stringify({ ...record, testsRead: true }));
  }
  expect(await check(repo)).toMatchObject(hidden);
}, 240_000);

test("the same command is green when its tests pass", async () => {
  const repo = project({ "package.json": pkg("node --test || true"), "a.test.js": PASSES }, {});
  expect(await check(repo)).toMatchObject({ code: 0, verdict: "GREEN", notRun: [] });
}, 120_000);

test("a command that never fails is not green where its output says nothing, and one that passes the failure on is", async () => {
  const files = { "check.js": "console.log('looked at the prices');\n" };
  expect(await check(project({ "package.json": pkg("node check.js || true"), ...files }, {}))).toMatchObject({ code: 3, notRun: [{ gate: "test", why: expect.stringContaining("it does so whatever the tests do") }] });
  expect(await check(project({ "package.json": pkg("node check.js; code=$?; echo done; exit $code"), ...files }, {}))).toMatchObject({ code: 0, verdict: "GREEN" });
}, 240_000);

test("a commit that lets the test command run less is told, and is not enough where the old tests are asked for", async () => {
  const base = { "package.json": pkg("node --test"), "a.test.js": PASSES, "b.test.js": PASSES };
  const narrowed = project(base, { "package.json": pkg("node --test b.test.js") });
  expect(await check(narrowed)).toMatchObject({ code: 0, verdict: "GREEN", takenOut: { edited: { before: "node --test", now: "node --test b.test.js" } } });
  expect(await text(narrowed)).toContain("Old tests: this change edits the test command (before: node --test; now: node --test b.test.js).");
  expect(await check(narrowed, "--require", "old-tests")).toMatchObject({ code: 3, notRun: [{ gate: "old-tests" }] });
  // Words that npm hands on are part of the command.
  const named = project({ ...base, ".tickmarkr/config.yaml": "version: 1\ngates:\n  test: npm test\n" }, { ".tickmarkr/config.yaml": "version: 1\ngates:\n  test: npm test -- b.test.js\n" });
  expect((await check(named)).takenOut?.edited).toEqual({ before: "npm test", now: "npm test -- b.test.js" });
  // Only what stands between the commands changed.
  expect((await check(project({ ...base, "package.json": pkg("node --check src/a.js && node --test") }, { "package.json": pkg("node --check src/a.js ; node --test") }))).takenOut?.edited).toMatchObject({ now: "node --check src/a.js ; node --test" });
  expect((await check(project(base, { "package.json": pkg("node --test", { mocha: { spec: "b.test.js" } }) }))).takenOut?.edited).toEqual({ files: ["package.json"] });
}, 480_000);

test("another script, or another version of a package, changes nothing about the tests", async () => {
  const other = JSON.stringify({ name: "shop", version: "2.0.0", scripts: { test: "node --test", lint: "node --check src/a.js" } });
  expect((await check(project({ "package.json": pkg("node --test"), "a.test.js": PASSES }, { "package.json": other }))).takenOut).toBeUndefined();
  // The folder of a package is another one in each checkout.
  const root = (lint: string): string => JSON.stringify({ name: "shop", workspaces: ["api"], scripts: { test: "npm test --workspaces", lint } });
  expect((await check(project({ "package.json": root("eslint ."), "api/package.json": pkg("node --test"), "api/a.test.js": PASSES }, { "package.json": root("eslint src") }))).takenOut).toBeUndefined();
}, 240_000);

test("the name of an author is no secret, so short ones stay in what is shown", async () => {
  vi.stubEnv("GIT_AUTHOR_NAME", "a"); vi.stubEnv("MY_AUTH", "zq");
  const repo = project({ "package.json": pkg("node --test"), "a.test.js": PASSES }, { "package.json": pkg("node --test a.test.js zq.test.js || true") });
  const out = await text(repo);
  expect(out).toContain("(before: node --test; now: node --test a.test.js [REDACTED].test.js || true)");
}, 120_000);
test("only the three names of Git are let through", () => {
  const names = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_DATE", "PATH", "AEM_AUTHOR_PW", "AUTHORIZATION", "MY_AUTH", "GIT_AUTHOR_NAME_TOKEN", "AUTHOR_NAME", "DB_PASS", "PASSPHRASE", "apiKey"];
  expect(names.filter((name) => !SECRET_NAME.test(name))).toEqual(names.slice(0, 4));
});
