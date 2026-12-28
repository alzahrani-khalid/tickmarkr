import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { plannedOracleDisposition } from "../../src/cli/commands/plan.js";
import { acceptanceGate, listNamedTests } from "../../src/gates/acceptance.js";
import { namedRunner } from "../../src/gates/named-tests.js";
import { validateGraph } from "../../src/graph/schema.js";
import { makeRepo } from "../helpers/tmprepo.js";

// v2.50.0: a `test:` criterion under the runner that the project has. Every criterion here is deterministic: no judge is asked.
afterEach(() => { vi.unstubAllEnvs(); });

function noCall(): FakeAdapter {
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-judge-"));
  writeFileSync(join(dir, "s.json"), JSON.stringify({ tasks: {}, judge: "DEFINITELY NOT JSON" }));
  return new FakeAdapter(join(dir, "s.json"));
}
function gate(repo: string, title: string, landing?: string, testCmd = "npm test") {
  const task = validateGraph({
    version: 1, spec: { source: "native", paths: ["spec.md"], hash: "h" },
    tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 3,
      acceptance: [{ oracle: "test", test: title, ...(landing ? { landing } : {}) }] }],
  }).tasks[0]!;
  return acceptanceGate(task, repo, "HEAD", { adapter: noCall(), model: "fake-1" }, undefined, { testCmd });
}
const scripts = (test: string, more: Record<string, string> = {}) => JSON.stringify({ scripts: { test, ...more } });

describe("a named test under node --test", () => {
  const files = {
    "test/a.test.js": `const { test, describe, it } = require("node:test");
describe("sum", () => { it("adds", () => {}); it("breaks", () => { throw new Error("one is not two"); }); });
test("does not delete files", () => {});
test("test: copies the whole line", () => {});
describe("test: a suite", () => { it("of that name", () => {}); });
test("later", { skip: true }, () => {});
test("some day", { todo: true }, () => {});
test('reads "a\\\\b" (twice) / $HOME', () => {});\n`,
    "test/b.test.js": 'const { test } = require("node:test");\ntest("only in b", () => {});\nrequire("../helper.js")("by a helper", () => {});\n',
    "helper.js": 'const { test } = require("node:test");\nmodule.exports = (name, body) => test(name, body);\n',
  };

  test("passes on its own title only, although node counts every file without a match as a passed test", async () => {
    const repo = makeRepo({ "package.json": scripts("node --test"), ...files });
    for (const title of ["adds", "sum adds", "only in b", "copies the whole line", 'reads "a\\b" (twice) / $HOME'])
      expect({ title, ...(await gate(repo, title)) }).toMatchObject({ title, pass: true });
    for (const title of ["multiplies", "delete files", "the whole line", "a suite of that name", "later", "some day", "test/a.test.js adds", "test/b.test.js"]) {
      const r = await gate(repo, title);
      expect({ title, ...r }).toMatchObject({ title, pass: false });
      expect(r.details).toContain("ran no passing test of that title");
      expect(r.meta?.infra).not.toBe(true);
    }
    // For the name of a suite Node runs all of it. That is no test of the title, and here one of its tests fails besides.
    expect(await gate(repo, "sum")).toMatchObject({ pass: false });
    const red = await gate(repo, "breaks");
    expect(red).toMatchObject({ pass: false });
    expect(red.details).toMatch(/^oracle failed: test "breaks" \(exit 1\)\nfailed: sum > breaks\nError: one is not two\n +at .*test\/a\.test\.js:2:\d+/);
    expect(red.details).not.toContain("node:internal");
    expect(red.meta?.infra).not.toBe(true);
  }, 240_000);

  test("fails with the file's own output when a file of the project does not load", async () => {
    const repo = makeRepo({ "package.json": scripts("node --test"), ...files, "test/broken.test.js": 'throw new Error("no such setting");\n' });
    const r = await gate(repo, "adds");
    expect(r).toMatchObject({ pass: false });
    expect(r.details).toContain('oracle failed: test "adds" (exit 1)');
    expect(r.meta?.infra).not.toBe(true);
    expect(await gate(repo, "adds", "test/a.test.js")).toMatchObject({ pass: false });
  }, 60_000);

  test("counts for the declared file only, also when a helper of the project calls test()", async () => {
    const repo = makeRepo({ "package.json": scripts("node --test test/*.test.js"), ...files });
    expect(await gate(repo, "adds", "test/a.test.js")).toMatchObject({ pass: true });
    const elsewhere = await gate(repo, "only in b", "test/a.test.js");
    expect(elsewhere.pass).toBe(false);
    expect(elsewhere.details).toContain("passed in test/b.test.js; only test/a.test.js can satisfy");
    expect((await gate(repo, "adds", "test/missing.test.js")).details).toContain("absent from the worktree");
    // Only a Node that names the test file as well can tell. Before that the helper's own file is all it says.
    const helped = await gate(repo, "by a helper", "test/b.test.js");
    expect(helped.pass || /passed in helper\.js/.test(helped.details)).toBe(true);
  }, 120_000);

  const help = execFileSync(process.execPath, ["--help"], { encoding: "utf8" });
  test.skipIf(!help.includes("--test-coverage-lines"))("does not fail for a limit on coverage that only the whole suite can reach", async () => {
    const repo = makeRepo({ "package.json": scripts("node --test --experimental-test-coverage --test-coverage-lines=100"), ...files,
      "lib.js": "exports.one = () => 1;\nexports.two = () => {\n  return 2;\n};\n",
      "test/lib.test.js": 'const { test } = require("node:test");\ntest("one", () => { require("../lib.js").one(); });\n' });
    expect(await gate(repo, "one")).toMatchObject({ pass: true });
    expect(await gate(repo, "breaks")).toMatchObject({ pass: false });
    expect((await gate(repo, "multiplies")).details).toContain("ran no passing test of that title");
    // A suite whose own hook fails is no matter of coverage.
    writeFileSync(join(repo, "test/lib.test.js"), 'const { describe, it, after } = require("node:test");\ndescribe("lib", () => { it("one", () => { require("../lib.js").one(); }); after(() => { throw new Error("no way down"); }); });\n');
    const hook = await gate(repo, "one");
    expect(hook).toMatchObject({ pass: false });
    expect(hook.details).toContain("no way down");
  }, 120_000);

  test("asks the runner behind a shell script of the project that hands its words on", async () => {
    const repo = makeRepo({ "package.json": scripts("sh test.sh"), "test.sh": '#!/bin/sh\nset -e\nexec node --test "$@"\n', ...files });
    expect(await gate(repo, "adds")).toMatchObject({ pass: true });
    expect((await gate(repo, "delete files")).details).toContain("ran no passing test of that title");
  }, 120_000);

  test.skipIf(!help.includes("--test-rerun-failures"))("does not take the pass that Node repeats from an earlier run", async () => {
    const repo = makeRepo({ "package.json": scripts("node --test --test-rerun-failures=state.json"), "test/a.test.js": 'require("node:test").test("adds", () => {});\n' });
    expect(await gate(repo, "adds")).toMatchObject({ pass: true });
    writeFileSync(join(repo, "test/a.test.js"), 'require("node:test").test("adds", () => { throw new Error("broken since"); });\n');
    expect(await gate(repo, "adds")).toMatchObject({ pass: false });
  }, 120_000);

  test("keeps the project's own options and reporters", async () => {
    vi.stubEnv("NODE_OPTIONS", "--no-warnings");
    for (const script of ["node --test --test-reporter=dot", "node --test --test-reporter=dot --test-reporter-destination=stdout", "npm run unit"]) {
      const repo = makeRepo({ "package.json": scripts(script, { unit: "NODE_ENV=test node --test" }), ...files,
        "test/env.test.js": 'require("node:test").test("sees the option", () => { if (!process.env.NODE_OPTIONS.startsWith("--no-warnings ")) throw new Error(process.env.NODE_OPTIONS); });\n' });
      expect({ script, ...(await gate(repo, "sees the option")) }).toMatchObject({ script, pass: true });
      expect({ script, ...(await gate(repo, "multiplies")) }).toMatchObject({ script, pass: false });
    }
  }, 120_000);
});

/** Stand-ins that load the reporter and call it as jest 29 and mocha 11 do. What they print is what those print, and proves nothing. */
const TESTS = [
  { file: "test/a.test.js", suites: ["sum"], title: "adds" },
  { file: "test/a.test.js", suites: [], title: "does not delete files" },
  { file: "test/b.test.js", suites: [], title: "only in b" },
  { file: "test/a.test.js", suites: [], title: "breaks", error: "one is not two" },
];
const JEST = `#!/usr/bin/env node
const path = require("node:path"), args = process.argv.slice(2);
require("node:fs").writeFileSync("argv.json", JSON.stringify(args));
const name = new RegExp(args[args.indexOf("-t") + 1]);
const files = args.filter((arg, i) => !arg.startsWith("-") && args[i - 1] !== "-t").map((arg) => new RegExp(arg, "i"));
const all = ${JSON.stringify(TESTS)}.map((test) => ({ ...test, at: path.resolve(test.file) })).filter(({ at }) => !files.length || files.some((file) => file.test(at)));
const results = all.map((test) => ({ ...test, status: !name.test([...test.suites, test.title].join(" ")) ? "pending" : test.error ? "failed" : "passed" }));
const red = results.filter(({ status }) => status === "failed");
for (const { title, error } of red) console.error("● " + title + "\\n    " + error);
for (const arg of args) if (arg.startsWith("--reporters=/")) {
  const Reporter = require(arg.slice(12));
  new Reporter({}, {}).onRunComplete(new Set(), { testResults: [...new Set(results.map(({ at }) => at))].map((at) => ({ testFilePath: at,
    testResults: results.filter((test) => test.at === at).map((test) => ({ ancestorTitles: test.suites, title: test.title, status: test.status, failureMessages: test.error ? ["Error: " + test.error + "\\n    at x (" + at + ":1:1)"] : [] })) })) });
}
const ran = results.filter(({ status }) => status !== "pending").length;
console.error("Tests:       " + (results.length - ran) + " skipped, " + (ran - red.length) + " passed, " + results.length + " total");
if (process.env.COVERAGE_LIMIT && !args.includes("--coverage=false")) { console.error("Jest: coverage threshold for lines (90%) not met: 12%"); process.exit(1); }
process.exit(red.length ? 1 : 0);
`;
const MOCHA = `#!/usr/bin/env node
const path = require("node:path"), args = process.argv.slice(2);
require("node:fs").writeFileSync("argv.json", JSON.stringify(args));
const runner = new (require("node:events"))();
new (require(args[args.indexOf("--reporter") + 1]))(runner, {});
const name = new RegExp(args[args.indexOf("-g") + 1]);
let failures = 0;
for (const test of ${JSON.stringify(TESTS)}) {
  if (!name.test([...test.suites, test.title].join(" "))) continue;
  const seen = { file: path.resolve(test.file), titlePath: () => [...test.suites, test.title] };
  if (test.error) { failures++; runner.emit("fail", seen, new Error(test.error)); } else runner.emit("pass", seen);
}
runner.emit("end");
process.exit(failures);
`;

describe.each([["jest", JEST, "-t"], ["mocha", MOCHA, "-g"]])("a named test under %s", (runner, source, filter) => {
  function project(script: string, more: Record<string, string> = {}) {
    const repo = makeRepo({ "package.json": scripts(script, more), ".gitignore": "node_modules\nargv.json\n", "test/a.test.js": "", "test/b.test.js": "" });
    mkdirSync(join(repo, "node_modules/.bin"), { recursive: true });
    writeFileSync(join(repo, "node_modules/.bin", runner), source);
    chmodSync(join(repo, "node_modules/.bin", runner), 0o755);
    return repo;
  }

  test("passes on its own title only, in the declared file if there is one", async () => {
    vi.stubEnv("COVERAGE_LIMIT", "1");
    const repo = project(runner);
    for (const command of ["npm test", "CI=1 npm test --", `npx ${runner}`])
      for (const landing of [undefined, "test/a.test.js"])
        expect({ command, landing, ...(await gate(repo, "adds", landing, command)) }).toMatchObject({ command, landing, pass: true });
    for (const title of ["multiplies", "delete files", "sum"]) {
      const r = await gate(repo, title);
      expect({ title, ...r }).toMatchObject({ title, pass: false });
      expect(r.details).toContain(`${runner} ran no passing test of that title`);
    }
    expect((await gate(repo, "only in b", "test/a.test.js")).pass).toBe(false);
    const red = await gate(repo, "breaks");
    expect(red.pass).toBe(false);
    expect(red.details).toMatch(/^oracle failed: test "breaks" \(exit 1\)\nfailed: breaks\nError: one is not two/);
    expect(red.meta?.infra).not.toBe(true);
  }, 120_000);

  test("reaches the runner through any script, behind an option of the script that takes every word", async () => {
    const repo = project("npm run unit", { unit: `npm run -s leaf`, leaf: `${runner} ${runner === "jest" ? "--reporters=./ci.js" : "--require ./setup.js"}` });
    expect(await gate(repo, "adds", "test/a.test.js")).toMatchObject({ pass: true });
    const argv = JSON.parse(readFileSync(join(repo, "argv.json"), "utf8")) as string[];
    expect(argv.indexOf(filter)).toBeGreaterThan(0);
    expect(argv[argv.indexOf(filter) + 2]).toMatch(/test\/a\\?\.test\\?\.js\$?$/);
    expect(await gate(repo, "only in b", "test/a.test.js")).toMatchObject({ pass: false });
  }, 60_000);

  test("does not fail for a limit on coverage that only the whole suite can reach", async () => {
    const repo = project(`c8 --check-coverage ${runner}`);
    writeFileSync(join(repo, "node_modules/.bin/c8"), '#!/bin/sh\nshift; "$@"; code=$?; echo "ERROR: Coverage for lines (12%) does not meet global threshold (90%)" >&2; [ $code = 0 ] && exit 1; exit $code\n', { mode: 0o755 });
    expect(await gate(repo, "adds")).toMatchObject({ pass: true });
    expect(await gate(repo, "multiplies")).toMatchObject({ pass: false });
    const red = await gate(repo, "breaks");
    expect(red.pass).toBe(false);
    expect(red.details).toContain("one is not two");
    // What runs behind it can fail for a reason of its own.
    const after = await gate(project(`c8 ${runner}`, { posttest: "exit 7" }), "adds");
    expect(after.pass).toBe(false);
  }, 60_000);

  test("is not charged to the worker when the command cannot hand the name on", async () => {
    const lost = await gate(project(`${runner} && echo done`), "adds");
    expect(lost).toMatchObject({ pass: false, meta: { infra: true } });
    expect(lost.details).toContain(`starts ${runner} and then "echo done", which would get the name of the test. Put ${runner} last`);
    const inside = await gate(project("npm run unit && echo done", { unit: runner }), "adds");
    expect(inside).toMatchObject({ pass: false, meta: { infra: true }, details: expect.stringContaining(`starts ${runner} and then "echo done"`) });
    // A part of the suite does not hold every test.
    const part = await gate(project(`${runner} --shard=1/2`), "multiplies");
    expect(part).toMatchObject({ pass: false, meta: { infra: true } });
    expect(part.details).toContain("one part of the suite only (--shard)");
    // Jest ends in an error, without a word to its reporters, when its part has none of the files.
    const none = project(`${runner} --shard=2/2`);
    writeFileSync(join(none, "node_modules/.bin", runner), "#!/bin/sh\necho 'No tests found, exiting with code 1' >&2\nexit 1\n");
    expect(await gate(none, "adds")).toMatchObject({ pass: false, meta: { infra: true }, details: expect.stringContaining("one part of the suite only (--shard)") });
    // The runner starts, and a program behind it takes the options.
    const swallowed = await gate(project(`${runner} --help #`), "adds");
    expect(swallowed).toMatchObject({ pass: false });
    expect(filter).toMatch(/^-[tg]$/);
  }, 60_000);
});

test("a command that no known runner answers for is not charged to the worker, and says what works", async () => {
  const repo = makeRepo({ "package.json": scripts("sh check.sh"), "check.sh": "echo '1 example, 0 failures'\n" });
  const r = await gate(repo, "adds");
  expect(r).toMatchObject({ pass: false, meta: { infra: true } });
  expect(r.details).toContain("Named tests work with Vitest, Jest, Mocha and node --test. For another runner write a command: criterion");
}, 60_000);

test("before a run plan refuses a named test only when none can pass, not because the project has no Vitest", async () => {
  const listed = async (test: string, more: Record<string, string> = {}) => {
    const listing = await listNamedTests(makeRepo({ "package.json": scripts(test, more) }), "npm test");
    return { listing, ...plannedOracleDisposition({ files: ["src/a.js"], acceptance: [{ oracle: "test", test: "adds" }] }, listing) };
  };
  for (const [script, runner] of [["jest --ci", "jest"], ["mocha", "mocha"], ["node --test", "node --test"]])
    expect(await listed(script!)).toEqual({ listing: { status: "unlisted", runner }, refusals: [], advisories: [] });
  expect((await listed("jest && eslint .")).refusals).toEqual([expect.stringContaining('starts jest and then "eslint .", which would get the name of the test')]);
  for (const unit of ["jest", "node --test"]) expect((await listed("npm run unit", { unit })).refusals).toEqual([]);
  expect((await listed("make test")).refusals).toEqual([expect.stringContaining('tickmarkr cannot ask "npm test" for one test')]);
  // The declared file decides between two tests of one title.
  const two = { status: "listed" as const, tests: ["a", "b"].map((name) => ({ name: "adds", file: `/repo/src/${name}.test.ts` })) };
  const asked = (landing?: string) => plannedOracleDisposition({ files: [], acceptance: [{ oracle: "test", test: "adds", ...(landing ? { landing } : {}) }] }, two).refusals;
  expect(asked("src/b.test.ts")).toEqual([]);
  expect(asked("./src/b.test.ts")).toEqual([]);
  expect(asked()).toEqual([expect.stringContaining("matches 2")]);
  // The name of a test can hold what Vitest puts between a suite and its test.
  for (const title of ["price > 0 is fine", "shop price > 0 is fine"])
    expect(plannedOracleDisposition({ files: [], acceptance: [{ oracle: "test", test: title }] },
      { status: "listed", tests: [{ name: "shop > price > 0 is fine", file: "/repo/a.test.ts" }] }).refusals, title).toEqual([]);
  const ages = { status: "listed" as const, tests: ["age 18", "age > 18"].map((name) => ({ name, file: "/repo/a.test.ts" })) };
  for (const tests of [ages.tests, ages.tests.slice(0, 1)])
    expect(plannedOracleDisposition({ files: [], acceptance: [{ oracle: "test", test: "age > 18" }] }, { ...ages, tests }).refusals).toHaveLength(2 - tests.length);
  // npx fetches the runner, so nothing can be listed beforehand.
  for (const cmd of ["npx --yes vitest@3 run", "npx --yes vitest@3 run unit && npx --yes vitest@3 run integration"])
    expect(await listed(cmd), cmd).toEqual({ listing: { status: "unlisted" }, refusals: [], advisories: [] });
  expect((await listed("npx --yes vitest@3 run && eslint .")).refusals).toEqual([expect.stringContaining('starts vitest@3 and then "eslint ."')]);
  // Vitest does name its tests, so there a missing one still counts.
  expect((await listed("vitest run")).listing.status).toBe("failed");
}, 60_000);

test.each([
  ["npm test", "jest", "jest"],
  ["npm test", "cross-env NODE_OPTIONS=--experimental-vm-modules npx jest --ci", "jest"],
  ["npm test", "node --experimental-vm-modules node_modules/jest/bin/jest.js", "jest"],
  ["yarn test", "react-scripts test", "jest"],
  ["CI=1 pnpm test", "npm run unit", "mocha"],
  ["npm test", "npm run unit", "mocha"],
  // what tickmarkr writes for a project of each manager
  ["npm run -s test", "jest", "jest"],
  ["pnpm -s run test", "jest", "jest"],
  ["yarn run test", "mocha", "mocha"],
  ["bun run test", "node --test", "node --test"],
  ["bun test", "jest", undefined], // Bun's own runner, whatever the script is
  ["npm test", "npm run lint && nyc mocha 'test/**/*.js'", "mocha"],
  ["npm test", "node --import tsx --test test/*.ts", "node --test"],
  ["npm test", "tsx --test", "node --test"],
  ["npm test", "jest && node report.js", undefined],
  ["npm test", "jest | tee log.txt", undefined],
  ["npm test", "turbo run test", undefined],
  ["npm test", "eslint jest.config.js", undefined],
  ["npm --prefix web test", "jest", undefined],
  ["pnpm --filter web test", "jest", undefined],
  ["pnpm --filter web run test", "jest", undefined],
  ["cd web && npm test", "jest", undefined],
])("the runner of `%s` with the script `%s` is %s", (command, script, runner) => {
  const repo = makeRepo({ "package.json": scripts(script, { unit: "mocha", lint: "eslint ." }) });
  expect(namedRunner(command, repo)).toBe(runner);
});
