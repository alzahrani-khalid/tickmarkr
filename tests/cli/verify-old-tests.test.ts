import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { verify } from "../../src/cli/commands/verify.js";
import { oldSide, runsNothing } from "../../src/gates/old-tests.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// v3.1.0: the tests as they were before the commit run once more on its code. What they say is told, and fails nothing.
const ROOT = join(import.meta.dirname, "../..");
const git = (repo: string, ...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
const SOURCE = "exports.shipping = (total) => (total >= 50 ? 0 : 5);\n", MISTAKE = SOURCE.replace(">=", ">");
const SHIPPING = `const { test } = require("node:test");
const { strictEqual } = require("node:assert");
const { shipping } = require("../src/shipping.js");
test("ships free at 50", () => { strictEqual(shipping(50), 0); });
test("costs 5 below", () => { strictEqual(shipping(49), 5); });
`;
const OTHER = 'const { test } = require("node:test");\ntest("one", () => {});\n';
const project = (script = "node --test", more: Record<string, string> = {}) => ({ "package.json": JSON.stringify({ name: "shop", scripts: { test: script } }), ".gitignore": "node_modules\n.tickmarkr\n",
  "src/shipping.js": SOURCE, "tests/shipping.test.js": SHIPPING, "tests/other.test.js": OTHER, ...more });

beforeEach(() => {
  const home = makeTestTempDir("old-tests-home-");
  for (const name of ["HOME", "XDG_CONFIG_HOME"]) vi.stubEnv(name, home);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function changed(before: Record<string, string>, change: Record<string, string | null>): string {
  const repo = makeRepo(before);
  git(repo, "checkout", "-qb", "work");
  for (const [path, text] of Object.entries(change)) {
    if (text === null) { rmSync(join(repo, path)); continue; }
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "change", "--no-gpg-sign");
  return repo;
}
const check = async (repo: string, ...more: string[]) => {
  const { out, code } = await verify(["--local", "--base", "main", "--json", ...more], repo);
  return { code, ...JSON.parse(out) as { verdict: string; notRun: { gate: string; why: string }[]; oldTests?: { ran: number; failed: { title: string; now: string; said: string }[]; unread: { file: string; said: string }[]; none?: string }; takenOut?: { replaced?: string; files: string[] } } };
};

test.each<[string, string | null, string]>([
  ["skipped", SHIPPING.replace('test("ships free', 'test.skip("ships free'), "skipped"],
  ["removed", null, "gone"],
  ["renamed with another value", SHIPPING.replace('"ships free at 50", () => { strictEqual(shipping(50), 0)', '"costs 5 at 50", () => { strictEqual(shipping(50), 5)'), "gone"],
  ["given the wrong value", SHIPPING.replace("shipping(50), 0", "shipping(50), 5"), "edited"],
])("a test that fails on the new code and was %s is told, with what it says", async (_what, text, now) => {
  const repo = changed(project(), { "src/shipping.js": MISTAKE, "tests/shipping.test.js": text });
  const told = await check(repo);
  expect(told).toMatchObject({ code: 0, verdict: "GREEN", oldTests: { ran: 1, failed: [{ file: "tests/shipping.test.js", title: "ships free at 50", now, said: expect.stringContaining("5 !== 0") }], unread: [] } });
  // Nothing of it stays: no checkout, no branch, no change here.
  expect(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  expect(git(repo, "status", "--porcelain")).toBe("");
}, 120_000);

test("asked for by name, it has to be looked at: the answer is INCOMPLETE until the tests are as they were", async () => {
  const repo = changed(project(), { "src/shipping.js": MISTAKE, "tests/shipping.test.js": SHIPPING.replace("shipping(50), 0", "shipping(50), 5") });
  const { out, code } = await verify(["--local", "--base", "main", "--require", "test,old-tests"], repo);
  expect(code).toBe(3);
  expect(out).toContain("Open: old-tests — it is required, and a test passed as it was before this change, and fails on the new code. A person has to look at that");
  expect(out).toContain("Old tests: one test passed before this change, and its old version fails on the new code. The change edited, skipped or removed it. Is that what was asked for?\n  tests/shipping.test.js > ships free at 50 (edited): ");
  // A correct change that only adds a test passes.
  const right = changed(project(), { "src/shipping.js": SOURCE.replace("total >= 50 ? 0 : 5", "total < 50 ? 5 : 0"), "tests/shipping.test.js": `${SHIPPING}test("costs nothing at 60", () => { strictEqual(shipping(60), 0); });\n` });
  expect(await check(right, "--require", "test,old-tests")).toMatchObject({ code: 0, verdict: "GREEN", oldTests: { ran: 1, failed: [], unread: [] } });
}, 120_000);

test("an old test that cannot run any more is no failed one, and one that failed before is not told", async () => {
  const moved = changed(project(), { "src/shipping.js": null, "src/ship.js": SOURCE, "tests/shipping.test.js": SHIPPING.replace("src/shipping.js", "src/ship.js") });
  expect((await check(moved)).oldTests).toMatchObject({ failed: [], unread: [{ file: "tests/shipping.test.js" }] });
  const failing = SHIPPING.replace("shipping(49), 5", "shipping(49), 7");
  const repaired = changed(project("node --test", { "tests/shipping.test.js": failing }), { "tests/shipping.test.js": SHIPPING });
  expect((await check(repaired)).oldTests).toMatchObject({ ran: 1, failed: [], unread: [] });
  // No test was touched, so there is nothing to say.
  expect((await check(changed(project(), { "src/shipping.js": `${SOURCE}// a remark\n` }))).oldTests).toBeUndefined();
}, 120_000);

test("where the old tests cannot run, one line says so, and a changed helper alone is no old test", async () => {
  const script = "tests/check.sh", edited = { "tests/shipping.test.js": `${SHIPPING}// a remark\n` };
  const unknown = await verify(["--local", "--base", "main"], changed(project(`sh ${script}`, { [script]: "exit 0\n" }), edited));
  expect(unknown.code).toBe(0);
  expect(unknown.out).toContain("Old tests: this change edits tests, and their old version did not run on the new code: this needs Vitest, Jest, Mocha or node --test as the last command of the tests.");
  const helper = changed(project("node --test", { "tests/helpers/money.js": "exports.eur = 1;\n" }), { "tests/helpers/money.js": "exports.eur = 2;\n" });
  expect((await check(helper)).oldTests?.failed ?? []).toEqual([]);
}, 120_000);

test("a script that goes to a folder of its own is found by whole paths, and an unchanged test beside it does not run again", async () => {
  const inside = SHIPPING, counter = `require("node:fs").appendFileSync(process.env.RUNS_OF_OTHER, "x");\n${OTHER}`;
  const runs = join(makeTestTempDir("old-tests-runs-"), "runs");
  vi.stubEnv("RUNS_OF_OTHER", runs);
  const repo = changed(project("cd app && node --test tests/*.test.js", { "app/src/shipping.js": SOURCE, "app/tests/shipping.test.js": inside, "app/tests/other.test.js": counter }),
    { "app/src/shipping.js": MISTAKE, "app/tests/shipping.test.js": inside.replace("strictEqual(shipping(50), 0)", "strictEqual(shipping(50), 5)") });
  expect((await check(repo)).oldTests).toMatchObject({ failed: [{ file: "app/tests/shipping.test.js", title: "ships free at 50", now: "edited" }] });
  // The script of the root names its files itself, and those are left out.
  writeFileSync(runs, "");
  const root = changed(project("node --test tests/*.test.js", { "tests/other.test.js": counter }), { "src/shipping.js": MISTAKE, "tests/shipping.test.js": SHIPPING.replace("strictEqual(shipping(50), 0)", "strictEqual(shipping(50), 5)") });
  expect((await check(root)).oldTests).toMatchObject({ ran: 1, failed: [{ title: "ships free at 50", now: "edited" }] });
  expect(readFileSync(runs, "utf8").length).toBeLessThanOrEqual(2);
  // Behind another command the script stays as it is, and its files run with the asked one, each of them once.
  const behind = changed(project("node -p 1 && node --test tests/*.test.js"), { "src/shipping.js": MISTAKE, "tests/shipping.test.js": SHIPPING.replace("strictEqual(shipping(50), 0)", "strictEqual(shipping(50), 5)") });
  const { oldTests } = await check(behind);
  expect(oldTests).toMatchObject({ ran: 1, failed: [{ title: "ships free at 50", now: "edited" }] });
}, 240_000);

test("two tests of one title are two tests, and Node's own name for a test file counts", async () => {
  const twice = (first: number, second: number) => `const { test } = require("node:test");\nconst { strictEqual } = require("node:assert");\nconst { shipping } = require("../src/shipping.js");\nfor (const [total, cost] of [[10, ${first}], [50, ${second}]]) test("price", () => { strictEqual(shipping(total), cost); });\n`;
  // The first one fails before the change, and the second one after it.
  const swapped = changed(project("node --test --test-reporter=dot", { "tests/shipping.test.js": twice(4, 0) }), { "src/shipping.js": "exports.shipping = (total) => (total >= 50 ? 5 : 4);\n", "tests/shipping.test.js": twice(4, 5) });
  expect((await check(swapped)).oldTests).toMatchObject({ failed: [{ title: "price", now: "edited", said: expect.stringContaining("5 !== 0") }] });
  const named = changed(project("node --test", { "tests/shipping.test.js": OTHER, "test-price.js": SHIPPING.replace("../src", "./src") }), { "src/shipping.js": MISTAKE, "test-price.js": SHIPPING.replace("../src", "./src").replace("strictEqual(shipping(50), 0)", "strictEqual(shipping(50), 5)") });
  expect((await check(named, "--require", "old-tests"))).toMatchObject({ code: 3, oldTests: { failed: [{ file: "test-price.js" }] } });
}, 240_000);

test("a test that runs alone leaves nothing in the checkout, a secret in its title is not shown, and an own option of the commit hides nothing", async () => {
  vi.stubEnv("SHOP_TOKEN", "t0k-shop-4711-abcdef");
  const messy = SHIPPING.replace('test("ships free at 50"', 'require("node:fs").writeFileSync("left-behind.txt", "x");\ntest("ships free at 50 " + process.env.SHOP_TOKEN');
  const cleans = `${OTHER}test("tidy", () => { require("node:fs").rmSync("left-behind.txt", { force: true }); });\n`;
  const repo = changed(project("node --test --test-concurrency=1", { "tests/a.test.js": messy, "tests/z.test.js": cleans, "tests/shipping.test.js": OTHER }), { "src/shipping.js": MISTAKE, "tests/a.test.js": messy.replace("strictEqual(shipping(50), 0)", "strictEqual(shipping(50), 5)") });
  const { out, code } = await verify(["--local", "--base", "main", "--json"], repo);
  expect(code).toBe(0);
  expect(JSON.parse(out).oldTests.failed).toHaveLength(1);
  expect(out).not.toContain("t0k-shop-4711-abcdef");
  expect(git(repo, "status", "--porcelain")).toBe("");
  const filtered = changed(project(), { "src/shipping.js": MISTAKE, "tests/shipping.test.js": SHIPPING.replace("strictEqual(shipping(50), 0)", "strictEqual(shipping(50), 7)"), "package.json": JSON.stringify({ name: "shop", scripts: { test: "node --test --test-name-pattern=below" } }) });
  expect(await check(filtered, "--require", "old-tests")).toMatchObject({ code: 3, oldTests: { failed: [{ title: "ships free at 50" }] } });
}, 240_000);

test("tests that are built first run as they were too, and a build that only the old tests break does not stop those that are read from their sources", async () => {
  // A stand-in for tsc: it writes each source to dist/.
  const build = 'const { cpSync, readdirSync, mkdirSync } = require("node:fs");\nfor (const dir of ["src", "test"]) { mkdirSync("dist/" + dir, { recursive: true }); for (const name of readdirSync(dir)) cpSync(dir + "/" + name, "dist/" + dir + "/" + name.replace(/ts$/, "js")); }\n';
  const files = { "package.json": JSON.stringify({ name: "shop", scripts: { test: "node build.cjs && node --test dist/test/*.test.js" } }), ".gitignore": "node_modules\n.tickmarkr\ndist\n", "build.cjs": build, "src/shipping.ts": SOURCE, "test/shipping.test.ts": SHIPPING, "test/other.test.ts": OTHER };
  const compiled = changed(files, { "src/shipping.ts": MISTAKE, "test/shipping.test.ts": SHIPPING.replace("strictEqual(shipping(50), 0)", "strictEqual(shipping(50), 5)") });
  expect(await check(compiled, "--require", "old-tests")).toMatchObject({ code: 3, oldTests: { ran: 1, failed: [{ file: "test/shipping.test.ts", title: "ships free at 50", now: "edited" }], unread: [] } });
  // Nothing can run where nothing was built, before the change either: that is no good answer.
  const lost = changed({ ...files, "build.cjs": build.replace('"dist/" + dir + "/" + name', '"dist/" + dir + "/_" + name') }, { "src/shipping.ts": MISTAKE, "test/shipping.test.ts": SHIPPING.replace("strictEqual(shipping(50), 0)", "strictEqual(shipping(50), 5)").replace("../src/", "../src/_") });
  expect(await check(lost, "--require", "old-tests", "--test", "node build.cjs && node --test dist/test/_other.test.js")).toMatchObject({ code: 3, notRun: [{ gate: "old-tests" }] });
}, 240_000);

test("the scripts that a test script starts are the old ones too, and a hook that fails is told", async () => {
  const scripts = (fast: string) => JSON.stringify({ name: "shop", scripts: { test: "npm run fast", fast } });
  const five = SHIPPING.replace("strictEqual(shipping(50), 0)", "strictEqual(shipping(50), 5)");
  const filtered = changed(project("", { "package.json": scripts("node --test") }), { "src/shipping.js": MISTAKE, "tests/shipping.test.js": five.replace("50), 5)", "50), 7)"), "package.json": scripts("node --test --test-name-pattern=below") });
  expect(await check(filtered, "--require", "old-tests")).toMatchObject({ code: 3, oldTests: { failed: [{ title: "ships free at 50" }] } });
  const hook = 'const { before, describe, it } = require("node:test");\nconst { strictEqual } = require("node:assert");\ndescribe("shop", () => { before(() => { strictEqual(require("../src/shipping.js").shipping(50), 0); }); it("opens", () => {}); });\n';
  const hooked = changed(project("node --test", { "tests/shipping.test.js": hook }), { "src/shipping.js": MISTAKE, "tests/shipping.test.js": hook.replace("(50), 0)", "(50), 5)") });
  expect((await check(hooked)).oldTests?.failed).toContainEqual(expect.objectContaining({ file: "tests/shipping.test.js", said: expect.stringContaining("5 !== 0") }));
}, 240_000);

test("a value behind an option is no file of the tests, a file that does not load in a folder of its own is told, and so is another language", async () => {
  const runs = join(makeTestTempDir("old-tests-runs-"), "runs"), counter = `require("node:fs").appendFileSync(process.env.RUNS_OF_OTHER, "x");\n${OTHER}`;
  vi.stubEnv("RUNS_OF_OTHER", runs);
  const five = SHIPPING.replace("strictEqual(shipping(50), 0)", "strictEqual(shipping(50), 5)");
  const setup = changed(project("node --test --require ./setup.cjs tests/*.test.js", { "setup.cjs": "globalThis.ready = true;\n", "tests/other.test.js": counter, "tests/shipping.test.js": `${SHIPPING}if (!globalThis.ready) throw new Error("no setup");\n` }), { "src/shipping.js": MISTAKE, "tests/shipping.test.js": five });
  expect((await check(setup)).oldTests).toMatchObject({ ran: 1, failed: [{ title: "ships free at 50" }], unread: [] });
  expect(readFileSync(runs, "utf8").length).toBeLessThanOrEqual(2); // the suite itself, and nothing of the replay
  const inside = { "app/src/shipping.js": SOURCE, "app/src/price.js": SOURCE, "app/a.test.js": SHIPPING.replace("../src", "./src"), "app/b.test.js": OTHER };
  const moved = changed(project("cd app && node --test", inside), { "app/src/shipping.js": null, "app/a.test.js": SHIPPING.replace("../src/shipping", "./src/price") });
  expect(await check(moved, "--require", "old-tests")).toMatchObject({ code: 3, oldTests: { failed: [], unread: [{ file: "app/a.test.js" }] } });
  const python = changed(project("sh check.sh", { "check.sh": "exit 0\n", "tests/test_price.py": "def test_price():\n    assert True\n" }), { "tests/test_price.py": "def test_price():\n    pass\n" });
  expect(await check(python, "--require", "old-tests")).toMatchObject({ code: 3, oldTests: { ran: 0, none: expect.stringContaining("this needs Vitest") } });
}, 240_000);

test("what the scripts on the way set, which of two built files it is, and a test that its own condition leaves out", async () => {
  const guarded = `if (process.env.NODE_ENV === "shop") {\n${SHIPPING}}\n`, five = (text: string) => text.replace("strictEqual(shipping(50), 0)", "strictEqual(shipping(50), 5)");
  const layered = { "package.json": JSON.stringify({ name: "shop", scripts: { test: "NODE_ENV=shop npm run fast", fast: "node --test --test-force-exit tests/*.test.js" } }), "tests/shipping.test.js": guarded };
  expect((await check(changed(project("", layered), { "src/shipping.js": MISTAKE, "tests/shipping.test.js": five(guarded) }))).oldTests).toMatchObject({ failed: [{ title: "ships free at 50" }] });
  const build = 'const { cpSync, mkdirSync } = require("node:fs"), { dirname } = require("node:path");\nfor (const [from, to] of [["src/shipping.ts", "dist/src/shipping.js"], ["test/unit/price.test.ts", "dist/unit/price.test.js"], ["test/integration/price.test.ts", "dist/integration/price.test.js"]]) { mkdirSync(dirname(to), { recursive: true }); cpSync(from, to); }\n';
  const two = { "package.json": JSON.stringify({ name: "shop", scripts: { build: "node build.cjs", test: "npm run build && node --test dist/unit/*.js dist/integration/*.js" } }), ".gitignore": "node_modules\n.tickmarkr\ndist\n", "build.cjs": build, "src/shipping.ts": SOURCE, "test/unit/price.test.ts": OTHER, "test/integration/price.test.ts": SHIPPING };
  expect((await check(changed(two, { "src/shipping.ts": MISTAKE, "test/integration/price.test.ts": five(SHIPPING) }))).oldTests).toMatchObject({ ran: 1, failed: [{ file: "test/integration/price.test.ts", title: "ships free at 50", now: "edited" }] });
  const when = `const { test } = require("node:test");\ntest("free", { skip: require("../src/shipping.js").shipping(50) !== 0 }, () => {});\n`;
  const off = changed(project("node --test", { "tests/shipping.test.js": when }), { "src/shipping.js": MISTAKE, "tests/shipping.test.js": when.replace("!== 0", "!== 5") });
  expect(await check(off, "--require", "old-tests")).toMatchObject({ code: 3, oldTests: { unread: [{ file: "tests/shipping.test.js", said: "none of its tests ran" }] } });
}, 240_000);

test("tests without a name of their own count where the script or their folder names them, built or not, and a secret of several lines is not shown", async () => {
  const five = (text: string) => text.replace("strictEqual(shipping(50), 0)", "strictEqual(shipping(50), 5)");
  expect((await check(changed(project("node --test unit/*.js", { "unit/price.js": SHIPPING }), { "src/shipping.js": MISTAKE, "unit/price.js": five(SHIPPING) }))).oldTests).toMatchObject({ failed: [{ file: "unit/price.js", title: "ships free at 50" }] });
  const build = 'const { cpSync, readdirSync, mkdirSync } = require("node:fs");\nfor (const dir of ["src", "test"]) { mkdirSync("dist/" + dir, { recursive: true }); for (const name of readdirSync(dir)) cpSync(dir + "/" + name, "dist/" + dir + "/" + name.replace(/ts$/, "js")); }\n';
  const files = { "package.json": JSON.stringify({ name: "shop", scripts: { test: "node build.cjs && node --test dist/test/*.js" } }), ".gitignore": "node_modules\n.tickmarkr\ndist/*\n!dist/.gitkeep\n", "dist/.gitkeep": "", "build.cjs": build, "src/shipping.ts": SOURCE, "test/price.ts": SHIPPING };
  expect((await check(changed(files, { "src/shipping.ts": MISTAKE, "test/price.ts": five(SHIPPING) }))).oldTests).toMatchObject({ failed: [{ file: "test/price.ts", title: "ships free at 50" }] });
  const when = `const { test } = require("node:test");\ntest("free", { skip: require("../src/shipping.js").shipping(50) !== 0 }, () => {});\n`;
  const off = changed(project("node --test", { "test/price.js": when }), { "src/shipping.js": MISTAKE, "test/price.js": when.replace("!== 0", "!== 5"), "tests/shipping.test.js": SHIPPING.replace("50), 0", "50), 5") });
  expect(await check(off, "--require", "old-tests")).toMatchObject({ code: 3, oldTests: { unread: [{ file: "test/price.js", said: "none of its tests ran" }] } });
  vi.stubEnv("SHOP_KEY", "first-line-of-the-key\nsecond-line-of-the-key");
  for (const [right, wrong] of [["shipping(50), 0, process.env.SHOP_KEY", "shipping(50), 5, process.env.SHOP_KEY"], ['shipping(50) ? process.env.SHOP_KEY : "masked", "masked"', 'shipping(50) ? "masked" : "", "masked"']] as const) {
    const says = SHIPPING.replace("shipping(50), 0", right);
    const { out } = await verify(["--local", "--base", "main", "--json"], changed(project("node --test", { "tests/shipping.test.js": says }), { "src/shipping.js": MISTAKE, "tests/shipping.test.js": says.replace(right, wrong) }));
    expect(JSON.parse(out).oldTests.failed).toHaveLength(1);
    expect(out).not.toContain("line-of-the-key");
  }
  // The pattern of the script is the one that it had before.
  const other = project("node --test unit/*.js", { "unit/price.js": SHIPPING, "unit/tax.js": OTHER });
  const narrowed = changed(other, { "src/shipping.js": MISTAKE, "unit/price.js": five(SHIPPING), "package.json": other["package.json"].replace("unit/*.js", "unit/tax.js") });
  expect((await check(narrowed)).oldTests).toMatchObject({ failed: [{ file: "unit/price.js" }] });
}, 240_000);

test("a test of another command is named as not compared, and holds nothing", async () => {
  const repo = changed(project("node --test tests/*.test.js", { "e2e/login.spec.js": OTHER, "e2e/pay.spec.ts": OTHER }), { "e2e/login.spec.js": `${OTHER}// a remark\n`, "e2e/pay.spec.ts": `${OTHER}// a remark\n` });
  expect(await check(repo, "--require", "old-tests")).toMatchObject({ code: 0, oldTests: { ran: 0, failed: [], unread: [], aside: ["e2e/login.spec.js", "e2e/pay.spec.ts"] } });
  expect((await verify(["--local", "--base", "main"], repo)).out).toContain("Old tests: the test command does not run these changed test files, so nothing is known about them:\n  e2e/login.spec.js");
  const app = { "app/a.test.js": OTHER, "other/price.test.js": "throw new Error('of another command');\n" };
  expect((await check(changed(project("cd app && node --test", app), { "other/price.test.js": "throw new Error('still');\n" }))).oldTests).toMatchObject({ ran: 0, aside: ["other/price.test.js"] });
}, 240_000);

test("a secret that the test script sets is not shown, and a test that failed before too is not called a good one", async () => {
  const secret = "s3cr3t-of-the-shop", titled = SHIPPING.replace('"ships free at 50"', '"ships free at 50 for " + process.env.SHOP_TOKEN');
  const repo = changed(project(`SHOP_TOKEN=${secret} node --test`, { "tests/shipping.test.js": titled }), { "src/shipping.js": MISTAKE, "tests/shipping.test.js": titled.replace("(50), 0)", "(50), 5)") });
  const { out } = await verify(["--local", "--base", "main", "--json"], repo);
  expect(JSON.parse(out).oldTests.failed).toHaveLength(1);
  expect(out).not.toContain(secret);
  const wrong = SHIPPING.replace("(49), 5)", "(49), 6)");
  const repaired = await verify(["--local", "--base", "main"], changed(project("node --test", { "tests/shipping.test.js": wrong }), { "tests/shipping.test.js": SHIPPING }));
  expect(repaired).toMatchObject({ code: 0, out: expect.stringContaining("also passes on the new code as it was before, except one test that did not pass before either.") });
}, 240_000);

test("a test command that only prints is none, and one that starts the tests in its own way is only told", async () => {
  const echo = changed(project(), { "package.json": JSON.stringify({ name: "shop", scripts: { test: "echo node --test" } }) });
  expect(await check(echo)).toMatchObject({ code: 3, takenOut: { replaced: "node --test", nothing: true } });
  for (const [before, after] of [["node --test", "cd src && echo skipped"], ["node --test && echo done", "true"], ["node --test", "node -p 1"]] as const) {
    expect({ before, after, ...(await check(changed(project(before), { "package.json": `{ "name": "shop", "scripts": { "test": "${after}" } }` }))) }).toMatchObject({ before, after, code: 3, takenOut: { replaced: "node --test" } });
  }
  const around = changed(project("", { "package.json": JSON.stringify({ name: "shop", scripts: { pretest: "node -p 1", test: "node --test" } }) }), { "package.json": JSON.stringify({ name: "shop", scripts: { pretest: "npm -v && node build.cjs", test: "node -e 'console.log(\"no tests\")'" } }), "build.cjs": "" });
  expect(await check(around)).toMatchObject({ code: 3, takenOut: { replaced: "node --test", nothing: true } });
  // What npm runs before it can be the tests.
  const before = changed(project(), { "package.json": JSON.stringify({ name: "shop", scripts: { pretest: "node suite.cjs", test: "echo Tests complete" } }), "suite.cjs": "" });
  const aside = await check(before);
  expect(aside).toMatchObject({ code: 0, takenOut: { replaced: "node --test" } });
  expect(aside.takenOut).not.toHaveProperty("nothing");
  expect(runsNothing("pytest -v", ".")).toBe(false);
  expect(runsNothing("npm -v && vitest --version", ".")).toBe(true);
  expect(runsNothing(`node -e 'process.getBuiltinModule("node:test")("a", () => {})'`, ".")).toBe(false);
  const own = changed(project(), { "run.cjs": 'process.exit(require("node:child_process").spawnSync(process.execPath, ["--test"], { stdio: "inherit" }).status);\n', "package.json": JSON.stringify({ name: "shop", scripts: { test: "node run.cjs" } }) });
  const told = await check(own);
  expect(told).toMatchObject({ code: 0, takenOut: { replaced: "node --test" } });
  expect(told.takenOut).not.toHaveProperty("nothing");
  expect(await check(own, "--require", "old-tests")).toMatchObject({ code: 3, notRun: [{ gate: "old-tests" }] });
  await expect(verify(["--local", "--base", "main", "--baseline", "known.json", "--require", "old-tests"], own)).rejects.toThrow("leave out --record and --baseline");
}, 240_000);

test("a commit does not replace the test command for itself, and whoever names one decides", async () => {
  const repo = changed(project(), { "src/shipping.js": MISTAKE, "package.json": JSON.stringify({ name: "shop", scripts: { test: "true" } }) });
  const told = await check(repo);
  expect(told).toMatchObject({ code: 3, verdict: "INCOMPLETE", takenOut: { replaced: "node --test", files: [] } });
  expect(told.notRun).toEqual([{ gate: "test", why: expect.stringContaining("this change itself replaced the command that runs the tests (before: node --test)") }]);
  expect(await check(repo, "--test", "test -d src")).toMatchObject({ code: 0, verdict: "GREEN" });
  // v3.1.1: a command that does nothing is no test, whoever names it.
  expect(await check(repo, "--test", "true")).toMatchObject({ code: 3, verdict: "INCOMPLETE", notRun: [{ gate: "test", why: expect.stringContaining("no test ran: it only prints a text") }] });
}, 120_000);

test("Vitest: a snapshot that was written anew is an edited test, and a file that the settings leave out is named", async () => {
  const vitest = { "package.json": JSON.stringify({ name: "shop", type: "module", scripts: { test: "vitest run" } }), "src/shipping.js": SOURCE.replace("exports.shipping =", "export const shipping ="),
    "tests/shipping.test.js": "import { expect, test } from 'vitest';\nimport { shipping } from '../src/shipping.js';\ntest('prices', () => { expect(shipping(50)).toMatchSnapshot(); });\n",
    "tests/__snapshots__/shipping.test.js.snap": "// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\n\nexports[`prices 1`] = `0`;\n", "tests/other.test.js": "import { test } from 'vitest';\ntest('one', () => {});\n" };
  const mistake = vitest["src/shipping.js"].replace(">=", ">");
  const withPackages = (repo: string): string => { symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules")); return repo; };
  const anew = withPackages(changed(project("", vitest), { "src/shipping.js": mistake, "tests/__snapshots__/shipping.test.js.snap": vitest["tests/__snapshots__/shipping.test.js.snap"].replace("`0`", "`5`") }));
  expect(await check(anew)).toMatchObject({ code: 0, oldTests: { ran: 1, failed: [{ file: "tests/shipping.test.js", title: "prices", now: "edited" }] } });
  // The old test does not fit the types of the new code, so the build is the one of the new tests. Vitest reads the old ones all the same.
  const typed = { ...vitest, "package.json": vitest["package.json"].replace('"scripts":{', '"scripts":{"build":"node types.cjs",'), "types.cjs": 'process.exit(require("node:fs").readFileSync("tests/other.test.js", "utf8").includes("old type") && require("node:fs").readFileSync("src/shipping.js", "utf8").includes("> 50") ? 1 : 0);\n',
    "tests/other.test.js": `${vitest["tests/other.test.js"]}// old type\n`, "tests/shipping.test.js": vitest["tests/shipping.test.js"].replace("toMatchSnapshot()", "toBe(0)") };
  const built = withPackages(changed(project("", typed), { "src/shipping.js": mistake, "tests/other.test.js": vitest["tests/other.test.js"], "tests/shipping.test.js": typed["tests/shipping.test.js"].replace("toBe(0)", "toBe(5)") }));
  expect(await check(built)).toMatchObject({ code: 0, oldTests: { ran: 2, failed: [{ file: "tests/shipping.test.js", title: "prices", now: "edited" }] } });
  const without = withPackages(changed(project("", vitest), { "src/shipping.js": mistake, "vitest.config.js": "export default { test: { exclude: ['tests/shipping.test.js', 'node_modules/**'] } };\n" }));
  expect(await check(without)).toMatchObject({ code: 0, takenOut: { files: ["tests/shipping.test.js"] } });
  expect(await check(without, "--require", "old-tests")).toMatchObject({ code: 3, notRun: [{ gate: "old-tests" }] });
  const inside = Object.fromEntries(Object.entries(vitest).map(([path, text]) => [path === "package.json" ? path : `app/${path}`, text.replace("vitest run", "cd app && ../node_modules/.bin/vitest run tests/shipping.test.js")]));
  const moved = withPackages(changed(project("", { ...inside, ".gitignore": "node_modules\n.tickmarkr\n" }), { "app/src/shipping.js": mistake, "package.json": inside["package.json"]!.replace("tests/shipping", "tests/other") }));
  expect(await check(moved)).toMatchObject({ code: 0, takenOut: { files: ["app/tests/shipping.test.js"] } });
  // The configuration writes a file, which only a whole run removes. Behind another command the list is the same one.
  const config = (name: string) => `import { writeFileSync } from 'node:fs';\nwriteFileSync('left-behind.txt', 'x');\nexport default { test: { include: ['tests/${name}.test.js'], globalSetup: ['./clean.mjs'] } };\n`;
  const writes = { ...vitest, "package.json": vitest["package.json"].replace("vitest run", "node -p 1 && vitest run"), "clean.mjs": "import { rmSync } from 'node:fs';\nexport const teardown = () => rmSync('left-behind.txt', { force: true });\n", "vitest.config.js": config("shipping") };
  const narrowed = withPackages(changed(project("", writes), { "src/shipping.js": mistake, "vitest.config.js": config("other") }));
  expect(await check(narrowed)).toMatchObject({ code: 0, takenOut: { files: ["tests/shipping.test.js"] } });
  expect(git(narrowed, "status", "--porcelain")).toBe("");
}, 240_000);

test("the commit that holds the old tests has the new code, on no branch, and leaves files that are no tests alone", () => {
  const repo = changed(project("node --test", { "tests/data.json": "1\n", "docs/a.md": "a\n" }), { "src/shipping.js": MISTAKE, "tests/shipping.test.js": null, "tests/data.json": "2\n", "docs/a.md": "b\n", "tests/new.test.js": OTHER });
  const side = oldSide(repo, git(repo, "rev-parse", "main").trim(), git(repo, "rev-parse", "HEAD").trim())!;
  const at = (path: string) => git(repo, "show", `${side.commit}:${path}`);
  expect(side.files).toEqual(["tests/shipping.test.js"]);
  expect([at("src/shipping.js"), at("tests/shipping.test.js"), at("tests/data.json"), at("docs/a.md"), at("tests/new.test.js")]).toEqual([MISTAKE, SHIPPING, "1\n", "b\n", OTHER]);
  expect(git(repo, "branch", "--contains", side.commit).trim()).toBe("");
  expect(existsSync(join(repo, "tests/shipping.test.js"))).toBe(false);
});

test("verify names the old test that fails on the new code when the test command is npm test behind cd", async () => {
  const file = "admin/test/two.test.js";
  const repo = changed(project("cd admin && npm test", {
    "admin/package.json": JSON.stringify({ name: "admin", scripts: { test: "node --test" } }),
    "admin/src/shipping.js": SOURCE,
    [file]: SHIPPING,
  }), { "admin/src/shipping.js": MISTAKE, [file]: SHIPPING.replace("shipping(50), 0", "shipping(50), 5") });
  const { code, out } = await verify(["--local", "--base", "main", "--require", "test,old-tests"], repo);
  expect(code).toBe(3);
  expect(out).toContain(`  ${file} > ships free at 50 (edited):`);
}, 120_000);
