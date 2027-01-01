import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { verify } from "../../src/cli/commands/verify.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const TEST = 'require("node:test").test("price", () => {});\n';
const COMMAND = "node --test root.test.cjs";
const ADMIN = "cd admin && npm test";

function project(rootTest = TEST): string {
  return makeRepo({
    "package.json": JSON.stringify({ scripts: { test: COMMAND } }),
    "root.test.cjs": rootTest,
    "admin/package.json": JSON.stringify({ scripts: { test: "node --test" } }),
    "admin/admin.test.cjs": TEST,
    "admin/index.js": "exports.price = 1;\n",
  });
}

function change(repo: string) {
  git(repo, "checkout", "-qb", "work");
  writeFileSync(join(repo, "admin/index.js"), "exports.price = 2;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "change", "--no-gpg-sign");
}

const check = async (repo: string, ...args: string[]) => {
  const { out, code } = await verify(["--local", "--base", "main", "--json", ...args], repo);
  return { ...JSON.parse(out) as { verdict: string; notRun: { gate: string; why: string }[] }, code };
};

beforeEach(() => {
  const home = makeTestTempDir("untested-package-home-");
  for (const name of ["HOME", "XDG_CONFIG_HOME"]) vi.stubEnv(name, home);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

test("a change in a package whose tests the root command does not run is INCOMPLETE with exit code 3 and names the command of that package", async () => {
  const repo = project();
  git(repo, "checkout", "-qb", "docs");
  writeFileSync(join(repo, "notes.md"), "Prices\n");
  git(repo, "add", "notes.md");
  git(repo, "commit", "-qm", "docs", "--no-gpg-sign");
  expect(await check(repo)).toMatchObject({ code: 0, verdict: "GREEN", notRun: [] });
  change(repo);
  expect(await check(repo, "--require", "test")).toMatchObject({
    code: 3, verdict: "INCOMPLETE",
    notRun: [{ gate: "test", why: expect.stringContaining(`tickmarkr verify --test '${ADMIN}'`) }],
  });
  const text = await verify(["--local", "--base", "main"], repo);
  expect(text.code).toBe(3);
  expect(text.out).toContain("the tests that ran do not include the tests of admin");
  expect(await check(repo, "--test", COMMAND)).toMatchObject({ code: 0, verdict: "GREEN", notRun: [] });
}, 240_000);

test("a test gate that is RED or already has a reason keeps it as the first and only one", async () => {
  const skipped = project(TEST.replace(".test(", ".test.skip("));
  change(skipped);
  const skippedResult = await check(skipped);
  expect(skippedResult).toMatchObject({
    code: 3, verdict: "INCOMPLETE",
    notRun: [{ gate: "test", why: expect.stringContaining("no test ran") }],
  });
  expect(skippedResult.notRun).toHaveLength(1);

  const red = project(TEST.replace("() => {}", '() => { if (require("./admin").price === 2) throw Error("new price"); }'));
  change(red);
  expect(await check(red)).toMatchObject({ code: 2, verdict: "RED", notRun: [] });
}, 240_000);
