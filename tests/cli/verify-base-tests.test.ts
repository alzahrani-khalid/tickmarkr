import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { verify, verifyStateDir } from "../../src/cli/commands/verify.js";
import { captureBaseline } from "../../src/gates/baseline.js";
import type { GateResult } from "../../src/gates/types.js";
import { COMMIT, makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// v2.51.0: verify never compared Vitest with the base, so one old failure made every verify red. Now the files with a failed test,
// and only they, run at the merge-base.
const errors = () => (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0]));

beforeEach(() => {
  vi.stubEnv("TMPDIR", realpathSync(makeTestTempDir("verify-base-tests-")));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

/** A stand-in for Vitest. Each line of a test file is a test, "pass: title" or "fail: title: message", or "load: message" for a file that does
 * not load, "hook: suite: message" for a hook that fails, or "skip: title". The project misses its limit on coverage while it has a coverage.txt, and its
 * global teardown fails while it has a teardown.txt. An after.txt is one more error at the end. */
const VITEST = (log: string) => `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), phase = args[0] === 'list' ? 'list' : 'run';
const all = fs.readdirSync('tests').map(f => 'tests/' + f), named = all.filter(f => args.some(a => (path.resolve(f) + '/').startsWith(path.resolve(a) + '/')));
const files = (named.length ? named : all).filter(f => !args.includes('--exclude=' + f));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: path.resolve('.'), phase, files }) + '\\n');
if (phase === 'list') { console.log(JSON.stringify(files.map(f => ({ file: path.resolve(f) })))); process.exit(0); }
const version = JSON.parse(fs.readFileSync('node_modules/vitest/package.json', 'utf8')).version;
const pools = args.filter(a => a.startsWith('--pool='));
if (fs.existsSync('no-report') || pools.length > 1 || (parseInt(version) > 3 && args.some(a => a.startsWith('--poolOptions')))) process.exit(1); // Vitest 4 refuses them, and every one an option given twice
// The reporter that tickmarkr hands over names the report and this launch.
const reporter = fs.readFileSync(args.filter(a => a.startsWith('--reporter=')).map(a => a.slice(11)).find(p => p.endsWith('.mjs')), 'utf8');
const own = (pattern, fallback) => { const text = pattern.exec(reporter); return text ? JSON.parse(text[1]) : fallback; };
const now = Date.now(), completed = {}, diagnostics = [], bail = args.includes('--bail=1');
let suiteErrors = 0, interrupted = false;
for (const file of files) {
  const tests = { passed: 0, failed: 0, skipped: 0 }, failures = [], recordedTests = [], outside = [];
  for (const line of fs.readFileSync(file, 'utf8').trim().split('\\n')) {
    const [, kind, title, message] = /^(\\w+): ([^:]*)(?:: (.*))?$/.exec(line);
    if (interrupted || kind === 'skip') { tests.skipped++; continue; }
    if (kind === 'hook') { suiteErrors++; failures.push('FAIL ' + file + ' > ' + title + ': ' + message); outside.push({ project: '', file, title, messages: [message] }); }
    if (kind === 'pass') tests.passed++;
    if (kind === 'fail') { tests.failed++; failures.push('FAIL ' + file + ' > ' + title + ': ' + message); recordedTests.push({ project: '', file, title, messages: [message] }); }
    if (bail && failures.length) interrupted = true;
    if (kind === 'load') { failures.push('FAIL ' + file + ': ' + title); diagnostics.push(file + ': ' + title); outside.push({ project: '', file, title: '', messages: [title] }); }
  }
  completed[file] = { at: now, status: failures.length ? 'failed' : tests.passed ? 'passed' : 'skipped', failures, tests, recordedTests, ...(outside.length ? { outside } : {}) };
}
const code = Object.values(completed).some(c => c.status === 'failed') ? 1 : 0;
fs.writeFileSync(own(/this\\.path = (".*?");/, process.env.TICKMARKR_TEST_REPORT), JSON.stringify({ nonce: own(/nonce: (".*?"),/, process.env.TICKMARKR_TEST_NONCE), requested: files,
  scheduling: Object.fromEntries(files.map(f => [f, { pool: (pools[0] || '--pool=forks').slice(7), singleFork: false }])), started: Object.fromEntries(files.map(f => [f, now])), completed,
  certificate: { at: now, exitCode: code, errors: diagnostics.length, suiteErrors, diagnostics, ...(interrupted ? { interrupted } : {}) } }));
const uncovered = fs.existsSync('coverage.txt') && !args.includes('--coverage.enabled=false');
if (uncovered) console.error('ERROR: Coverage for lines (' + fs.readFileSync('coverage.txt', 'utf8').trim() + '%) does not meet global threshold (90%)');
if (fs.existsSync('after.txt')) console.error('Error [ERR_SERVER_NOT_RUNNING]: ' + fs.readFileSync('after.txt', 'utf8').trim());
const down = fs.existsSync('teardown.txt');
if (down) console.error('\\u23af\\u23af Startup Error \\u23af\\u23af\\nTypeError: ' + fs.readFileSync('teardown.txt', 'utf8').trim());
process.exit(uncovered || down ? 1 : code);
`;

function fixture(base: Record<string, string>, version = "3.2.7") {
  const log = join(makeTestTempDir("verify-base-runner-"), "runs.jsonl");
  const repo = makeRepo({ ".gitignore": "node_modules/\n.tickmarkr/\n", "package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
    "src.txt": "base\n", "tests/a.test.ts": "pass: adds\nfail: old: down\n", "tests/b.test.ts": "pass: reads\n", ...base });
  for (const dir of [".bin", "vitest"]) mkdirSync(join(repo, "node_modules", dir), { recursive: true });
  writeFileSync(join(repo, "node_modules/vitest/package.json"), JSON.stringify({ version }));
  writeFileSync(join(repo, "node_modules/.bin/vitest"), VITEST(log), { mode: 0o755 });
  execFileSync("git", ["checkout", "-qb", "feature"], { cwd: repo });
  let round = 0;
  /** Commits these files and verifies. */
  const verified = async (files: Record<string, string> = {}, ...args: string[]) => {
    for (const [path, text] of Object.entries({ "src.txt": `round ${++round}\n`, ...files })) writeFileSync(join(repo, path), text);
    execFileSync("sh", ["-c", `${COMMIT} candidate`], { cwd: repo });
    return again(...args);
  };
  const again = async (...args: string[]) => {
    rmSync(log, { force: true });
    vi.mocked(console.error).mockClear();
    const result = await verify(["--no-review", "--json", ...args], repo);
    const row = (JSON.parse(result.out) as { results: GateResult[] }).results.find((r) => r.gate === "test")!;
    const runs = (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []).map((l) => JSON.parse(l) as { cwd: string; phase: string; files: string[] });
    // What ran in the checkout of the merge-base, and that checkout is gone.
    const atBase = runs.filter((r) => r.phase === "run" && r.cwd !== realpathSync(repo)).map((r) => r.files);
    expect(readdirSync(verifyStateDir(repo)).filter((d) => d.startsWith("base-"))).toEqual([]);
    return { code: result.code, row, atBase };
  };
  return { repo, verified, again };
}

test.each(["3.2.7", "4.1.12"])("a test that failed at the base too is no new failure, and only its file runs there (Vitest %s)", async (version) => {
  const f = fixture({}, version);
  const r = await f.verified();
  expect(r).toMatchObject({ code: 0, row: { pass: true, meta: { comparedAtBase: true } } });
  expect(r.row.details).toContain("1 baseline-recorded failure occurrence(s) (forgiven)");
  expect(new Set(r.atBase.flat())).toEqual(new Set(["tests/a.test.ts"]));
  expect(errors().join("\n")).toMatch(/verify: a test failed in tests\/a\.test\.ts; running it at merge-base [0-9a-f]{12} to see what failed before/);
  // The verdict holds for this base alone, so the next verify measures again.
  const next = await f.again();
  expect(next).toMatchObject({ code: 0, row: { pass: true } });
  expect(next.row.meta?.reused).toBeUndefined();
  expect(next.atBase.length).toBeGreaterThan(0);
}, 120_000);

test("a new failure is red and named, beside an old one, with another title, in another file and in a file that the base does not have", async () => {
  const f = fixture({});
  for (const [files, named] of [
    [{ "tests/a.test.ts": "fail: adds: broken\nfail: old: down\n" }, "adds: broken"],
    [{ "tests/a.test.ts": "pass: adds\nfail: old: down\nfail: old too: down\n" }, "old too: down"],
    [{ "tests/a.test.ts": "pass: adds\nfail: old: down\n", "tests/b.test.ts": "fail: reads: down\n" }, "reads: down"],
    [{ "tests/b.test.ts": "pass: reads\n", "tests/c.test.ts": "fail: new: down\n" }, "new: down"],
  ] as Array<[Record<string, string>, string]>) {
    const r = await f.verified(files);
    expect({ named, code: r.code, pass: r.row.pass }).toEqual({ named, code: 2, pass: false });
    const [fresh, old] = r.row.details.split(/\n\n(?=1 baseline-recorded)/);
    expect(fresh).toContain(named);
    expect(fresh).not.toContain("old: down");
    expect(old).toContain("1 baseline-recorded failure occurrence(s)");
  }
}, 240_000);

test("a file that does not load is a failure of the work, and an old one only with the same message", async () => {
  const f = fixture({ "tests/a.test.ts": "load: Cannot find module 'gone'\n" });
  expect(await f.verified()).toMatchObject({ code: 0, row: { pass: true } });
  const other = await f.verified({ "tests/a.test.ts": "load: Cannot find module 'other'\n" });
  expect(other).toMatchObject({ code: 2, row: { pass: false } });
  expect(other.row.details).toContain("Cannot find module 'other'");
  expect(other.row.meta?.infra).not.toBe(true);
  expect(await f.verified({ "tests/a.test.ts": "pass: adds\n", "tests/b.test.ts": "load: Cannot find module 'gone'\n" })).toMatchObject({ code: 2, row: { pass: false } });
}, 180_000);

test("a green suite runs nothing at the base, and a base without a clear result forgives nothing and says so", async () => {
  const green = fixture({ "tests/a.test.ts": "pass: adds\n" });
  expect(await green.verified()).toMatchObject({ code: 0, atBase: [] });
  expect(errors().join("\n")).not.toContain("to see what failed before");

  const broken = fixture({ "no-report": "" });
  rmSync(join(broken.repo, "no-report"));
  const r = await broken.verified();
  expect(r).toMatchObject({ code: 2, row: { pass: false } });
  expect(r.row.details).toContain("old: down");
  expect(errors().join("\n")).toContain("verify: the merge-base gave no clear result for that, so every failed test counts as new");
}, 120_000);

test("a given baseline with recorded tests is compared instead, and nothing runs at the base", async () => {
  const f = fixture({});
  const path = join(makeTestTempDir("verify-given-baseline-"), "baseline.json");
  const entry = (await captureBaseline(f.repo, { test: "npm run -s test" })).commands.test!;
  expect(entry.recordedTests).toEqual([{ project: "", file: "tests/a.test.ts", title: "old", messages: ["down"] }]);
  writeFileSync(path, JSON.stringify({ commands: { test: entry } }));
  expect(await f.verified({}, "--baseline", path)).toMatchObject({ code: 0, row: { pass: true }, atBase: [] });
  writeFileSync(path, JSON.stringify({ commands: { test: { ...entry, recordedTests: undefined } } }));
  expect(await f.verified({}, "--baseline", path)).toMatchObject({ code: 2, row: { pass: false }, atBase: [] });
}, 120_000);

const scripted = (script: string, more: Record<string, unknown> = {}) => JSON.stringify({ scripts: { test: script }, ...more });

test("a script that names a folder runs only the failed file of it at the base", async () => {
  const f = fixture({ "package.json": scripted("vitest run tests") });
  const r = await f.verified();
  expect(r).toMatchObject({ code: 0, row: { pass: true } });
  expect(new Set(r.atBase.flat())).toEqual(new Set(["tests/a.test.ts"]));
}, 120_000);

test("a missed limit on coverage is a failure of the work, alone and beside an old failure", async () => {
  const f = fixture({});
  const limit = "ERROR: Coverage for lines (33.3%) does not meet global threshold (90%)";
  const beside = await f.verified({ "coverage.txt": "33.3\n" });
  expect(beside).toMatchObject({ code: 2, row: { pass: false, meta: { failingTests: [limit] } } });
  expect(beside.row.details).toContain("the suite misses a limit on coverage that the project sets:\n" + limit);
  expect(beside.row.details).toContain("1 baseline-recorded failure occurrence(s)");
  const alone = await f.verified({ "tests/a.test.ts": "pass: adds\n" });
  expect(alone).toMatchObject({ code: 2, row: { pass: false, meta: { classification: "regression", failingTests: [limit] } }, atBase: [] });
  expect(alone.row.details).toContain("no test failed, but the suite misses a limit on coverage that the project sets:\n" + limit);
  expect(alone.row.meta?.infra).not.toBe(true);
}, 180_000);

test("a limit that the recorded base missed too is an old failure, whatever was measured", async () => {
  const f = fixture({ "coverage.txt": "40\n", "tests/a.test.ts": "pass: adds\n" });
  const path = join(makeTestTempDir("verify-given-baseline-"), "baseline.json");
  const { commands } = await captureBaseline(f.repo, { test: "npm run -s test" });
  expect(commands.test).toMatchObject({ exitCode: 1, recordedTests: [], missedLimits: ["Coverage for lines does not meet global threshold (90%)"] });
  writeFileSync(path, JSON.stringify({ commands }));
  expect(await f.verified({ "coverage.txt": "39\n" }, "--baseline", path)).toMatchObject({ code: 0, row: { pass: true, details: "only 1 baseline-recorded failure occurrence(s) (forgiven)" } });
  expect(await f.verified({ "tests/b.test.ts": "fail: reads: down\n" }, "--baseline", path)).toMatchObject({ code: 2, row: { pass: false, meta: { failingTests: [expect.stringContaining("reads")] } } });
}, 180_000);

test("an old failure does not hide a global teardown that fails", async () => {
  const f = fixture({});
  vi.stubEnv("DEMO_API_TOKEN", "example-only-123");
  const r = await f.verified({ "teardown.txt": "port in use by example-only-123\n" });
  expect(r).toMatchObject({ code: 2, row: { pass: false } });
  expect(r.row.details).toContain("Vitest's global teardown failed after the tests (TypeError: port in use by [REDACTED]), so every failure counts as new.");
  expect(r.row.details).not.toContain("example-only-123");
}, 60_000);

test("an old failure and an old missed limit do not hide an error that follows them", async () => {
  const f = fixture({ "coverage.txt": "40\n" });
  const path = join(makeTestTempDir("after-limit-"), "baseline.json");
  writeFileSync(path, JSON.stringify(await captureBaseline(f.repo, { test: "npm run -s test" })));
  expect(await f.verified({}, "--baseline", path)).toMatchObject({ code: 0, row: { pass: true } });
  const r = await f.verified({ "after.txt": "cleanup failed\n" }, "--baseline", path);
  expect(r).toMatchObject({ code: 2, row: { pass: false } });
  expect(r.row.details).toContain("Another error followed the missed limit on coverage (Error [ERR_SERVER_NOT_RUNNING]: cleanup failed), so every failure counts as new.");
}, 120_000);

test("a skipped file does not hide that the base missed a limit on coverage", async () => {
  const f = fixture({ "coverage.txt": "40\n", "tests/a.test.ts": "skip: slow\n" });
  expect((await captureBaseline(f.repo, { test: "npm run -s test" })).commands.test)
    .toMatchObject({ exitCode: 1, recordedTests: [], missedLimits: ["Coverage for lines does not meet global threshold (90%)"] });
}, 60_000);

test("a script that insists on coverage or on threads still tells old failures from new ones", async () => {
  // The files that run at the base miss the limit of the whole suite there. That is no failure, old or new.
  const measured = fixture({ "package.json": scripted("vitest run --coverage.enabled=true"), "coverage.txt": "40\n" });
  rmSync(join(measured.repo, "coverage.txt"));
  expect(await measured.verified()).toMatchObject({ code: 0, row: { pass: true, details: "only 1 baseline-recorded failure occurrence(s) (forgiven)" } });
  const missed = await measured.verified({ "coverage.txt": "39\n" });
  expect(missed).toMatchObject({ code: 2, row: { pass: false, meta: { failingTests: [expect.stringContaining("Coverage for lines (39%)")] } } });

  const threads = fixture({ "package.json": scripted("vitest run --pool=threads") });
  expect(await threads.verified()).toMatchObject({ code: 0, row: { pass: true } });
}, 240_000);

test("a hook that fails is not the test of the same name, and each error of a suite is compared by itself", async () => {
  const f = fixture({ "tests/a.test.ts": "fail: connect: down\n", "tests/b.test.ts": "hook: db: setup\nhook: db: cleanup\n" });
  expect(await f.verified({ "tests/b.test.ts": "hook: db: setup\n" })).toMatchObject({ code: 0, row: { pass: true } });
  expect(await f.verified({ "tests/a.test.ts": "hook: connect: down\n" })).toMatchObject({ code: 2, row: { pass: false } });
}, 180_000);

test("what cannot be compared says why: a run that stopped early, other packages, another number of workers", async () => {
  const bail = fixture({ "package.json": scripted("vitest run --bail=1") });
  // It stopped at the old failure. The new one behind it never ran, so nothing says whose work caused the red.
  const stopped = await bail.verified({ "tests/a.test.ts": "fail: old: down\nfail: new: broken\n" });
  expect(stopped).toMatchObject({ code: 2, row: { pass: false, meta: { infra: true, retryable: false, kind: "stopped-early", failingTests: [] } } });
  const named = await bail.verified({ "tests/a.test.ts": "fail: new: broken\nfail: old: down\n" });
  expect(named).toMatchObject({ code: 2, row: { pass: false, meta: { classification: "regression", failingTests: [expect.stringContaining("new")] } } });
  expect(stopped.row.details).toContain("Vitest stopped, as with --bail\nLet the command run to its end (no --bail): in the project's own script, or as gates.test in .tickmarkr/config.yaml.");

  // The base stops at once as well, with another file behind it: nothing is known of what failed there. Its settings alone can be overruled.
  const both = { "tests/a.test.ts": "fail: old: down\n", "tests/b.test.ts": "fail: other: down\n" };
  const twice = await fixture({ "package.json": scripted("vitest run --bail=1 --no-file-parallelism"), ...both }).verified({ "note.txt": "x\n" });
  expect(twice).toMatchObject({ code: 2, row: { pass: false, meta: { infra: true, kind: "stopped-early" } } });
  // Two old failures in one file: the base never ran the second, so it is not known to be an old one once the first is repaired.
  const hidden = await fixture({ "package.json": scripted("vitest run --bail=1"), "tests/a.test.ts": "fail: old: down\nfail: other: down\n" }).verified({ "tests/a.test.ts": "pass: old\nfail: other: down\n" });
  expect(hidden).toMatchObject({ code: 2, row: { pass: false, meta: { infra: true, kind: "stopped-early", failingTests: [] } } });
  expect(hidden.row.details).toContain("The base's command stopped at a failure and left the rest out, so nothing says whether this failure is an old one: Vitest stopped");

  const packages = fixture({ "package.json": scripted("vitest run", { version: "1.0.0", dependencies: { a: "1" } }) });
  expect(await packages.verified({ "package.json": scripted("vitest run", { version: "1.0.1", dependencies: { a: "1" } }) })).toMatchObject({ code: 0 });
  // The base cannot have its own package here: there is no network, and nobody had it before.
  vi.stubEnv("npm_config_offline", "true");
  vi.stubEnv("npm_config_cache", makeTestTempDir("npm-cache-"));
  const dropped = await packages.verified({ "package.json": scripted("vitest run", { version: "1.0.1" }) });
  expect(dropped).toMatchObject({ code: 2, row: { pass: false }, atBase: [] });
  expect(dropped.row.details).toContain("This branch replaces packages (package.json), and the base can only run with the new ones here, so every failure counts as new.");

  const path = join(makeTestTempDir("verify-given-baseline-"), "baseline.json");
  const entry = (await captureBaseline(packages.repo, { test: "npm run -s test" })).commands.test!;
  writeFileSync(path, JSON.stringify({ commands: { test: { ...entry, capacity: { ...entry.capacity!, forkCap: entry.capacity!.forkCap + 1 } } } }));
  const workers = await packages.verified({}, "--baseline", path);
  expect(workers).toMatchObject({ code: 2, row: { pass: false } });
  expect(workers.row.details).toContain("The base was measured with another number of test workers or processor cores, so every failure counts as new.");
}, 300_000);
