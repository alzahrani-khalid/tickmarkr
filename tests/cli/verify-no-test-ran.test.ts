import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { verify } from "../../src/cli/commands/verify.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

const git = (repo: string, ...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
const project = (script: string, files: Record<string, string> = {}): string => {
  const repo = makeRepo({ "package.json": JSON.stringify({ name: "shop", scripts: { test: script } }), "src/a.js": "exports.a = 1;\n", ...files });
  git(repo, "checkout", "-qb", "work");
  return repo;
};
const commit = (repo: string, files: Record<string, string>): string => {
  for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "change", "--no-gpg-sign");
  return repo;
};
type Told = { code: number; verdict: string; notRun: { gate: string; why: string }[] };
const check = async (repo: string, ...args: string[]): Promise<Told> => {
  const { code, out } = await verify(["--local", "--base", "main", "--json", ...args], repo);
  return { ...JSON.parse(out) as Told, code: code ?? 0 };
};
const A_TEST = 'require("node:test").test("a", () => {});\n';

beforeEach(() => {
  const home = makeTestTempDir("no-test-ran-home-");
  for (const name of ["HOME", "XDG_CONFIG_HOME"]) vi.stubEnv(name, home);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

test("a commit that skips every test is not green, also when the result is used again, and the person is told what the runner said", async () => {
  const repo = commit(project("node --test", { "a.test.js": A_TEST }), { "src/a.js": "exports.a = 2;\n", "a.test.js": A_TEST.replace(".test(", ".test.skip(") });
  for (const _ of ["ran", "used again"]) {
    expect(await check(repo)).toMatchObject({ code: 3, verdict: "INCOMPLETE", notRun: [{ gate: "test", why: expect.stringMatching(/ended with 0, and no test ran \(it says: . pass 0\)/) }] });
  }
  const { out } = await verify(["--local", "--base", "main"], repo);
  expect(out).toContain("SKIP test — no test ran");
  expect(out).not.toContain("PASS test");
  expect((await check(repo, "--require", "test")).notRun).toHaveLength(1);
  // What 3.1.0 kept of the same test run was never asked.
  const kept = join(repo, ".tickmarkr", "verdicts");
  for (const name of readdirSync(kept)) {
    const record = JSON.parse(readFileSync(join(kept, name), "utf8")) as { testsRead?: true; verdict: { gate: string; meta?: { noTests?: unknown } } };
    if (record.verdict.gate !== "test") continue;
    delete record.testsRead; delete record.verdict.meta?.noTests;
    writeFileSync(join(kept, name), JSON.stringify(record));
  }
  expect(await check(repo)).toMatchObject({ code: 3, verdict: "INCOMPLETE" });
}, 240_000);

test("a runner speaks for itself: beside a command of another kind, its zero says nothing about the whole", async () => {
  const repo = commit(project("node check.js && node --test", { "check.js": "console.log('looked at the prices');\n" }), { "src/a.js": "exports.a = 2;\n" });
  expect(await check(repo)).toMatchObject({ code: 0, verdict: "GREEN" });
  expect(await check(repo, "--test", "node --test && node --test src")).toMatchObject({ code: 3, notRun: [{ gate: "test" }] });
}, 240_000);

test("a script that only prints a text is no test, and one test that runs is enough", async () => {
  expect(await check(commit(project("echo no tests yet"), { "src/a.js": "exports.a = 2;\n" }))).toMatchObject({ code: 3, notRun: [{ gate: "test", why: expect.stringContaining("no test ran: it only prints a text") }] });
  const one = { "a.test.js": A_TEST, "b.test.js": A_TEST.replace(".test(", ".test.skip(") };
  expect(await check(commit(project("node --test", one), { "src/a.js": "exports.a = 2;\n" }))).toMatchObject({ code: 0, verdict: "GREEN", notRun: [] });
}, 240_000);

test("a failed test stays red, whatever else was skipped", async () => {
  const repo = commit(project("node --test", { "a.test.js": A_TEST }), { "a.test.js": 'require("node:test").test("a", () => { throw new Error("no"); });\n' });
  expect(await check(repo)).toMatchObject({ code: 2, verdict: "RED", notRun: [] });
}, 120_000);
