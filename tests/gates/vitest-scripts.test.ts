import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { acceptanceGate } from "../../src/gates/acceptance.js";
import { type Baseline, captureBaseline, compareToBaseline } from "../../src/gates/baseline.js";
import { evaluateManifestedTest, isVitestTestCommand, npmForwarded, outputFileOption, reachesVitest } from "../../src/gates/test-manifest.js";
import { testCommandForFiles } from "../../src/gates/run-gates.js";
import { testReporterSource } from "../../src/gates/test-reporter.js";
import { validateGraph } from "../../src/graph/schema.js";
import { makeRepo } from "../helpers/tmprepo.js";

// v2.50.0: the scripts that projects start Vitest with. Until then the test gate refused every change of a project whose script
// was more than "vitest run", and a project of pnpm or Bun was never asked for its own report.
const modules = join(resolve(dirname(fileURLToPath(import.meta.url)), "../.."), "node_modules");
const VITEST = "vitest run --globals --configLoader runner";

function project(script: string, more: Record<string, string> = {}, files: Record<string, string> = {}) {
  const repo = makeRepo({ "package.json": JSON.stringify({ type: "module", scripts: { test: script, unit: VITEST, ...more } }),
    ".gitignore": "node_modules\nresults.json\n", "src/a.js": "export const one = 1;\n",
    "test/a.test.js": 'import { one } from "../src/a.js";\ntest("does not delete files", () => { expect(one).toBe(1); });\ntest.skip("later", () => {});\n',
    "test/b.test.js": 'test("only in b", () => { expect(process.env.TZ ?? "unset").toBeTruthy(); });\n', ...files });
  // A manager and a wrapper of its own stand beside what this repository has.
  mkdirSync(join(repo, "node_modules/.bin"), { recursive: true });
  symlinkSync(join(modules, "vitest"), join(repo, "node_modules/vitest"), "dir");
  symlinkSync(join(modules, "vitest/vitest.mjs"), join(repo, "node_modules/.bin/vitest"));
  const bin = (name: string, body: string) => { writeFileSync(join(repo, "node_modules/.bin", name), "#!/bin/bash\n" + body); chmodSync(join(repo, "node_modules/.bin", name), 0o755); };
  bin("cross-env", 'while [[ "$1" == *=* ]]; do export "$1"; shift; done; exec "$@"\n');
  bin("check-types", 'grep -q "types are wrong" src/a.js && { echo "src/a.js(1,1): error TS2322: Type is wrong."; exit 2; }; exit 0\n');
  return repo;
}
function named(repo: string, title: string, landing?: string, testCmd = "npm test") {
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-judge-"));
  writeFileSync(join(dir, "s.json"), JSON.stringify({ tasks: {}, judge: "DEFINITELY NOT JSON" }));
  const task = validateGraph({ version: 1, spec: { source: "native", paths: ["spec.md"], hash: "h" },
    tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 3, acceptance: [{ oracle: "test", test: title, ...(landing ? { landing } : {}) }] }] }).tasks[0]!;
  return acceptanceGate(task, repo, "HEAD", { adapter: new FakeAdapter(join(dir, "s.json")), model: "fake-1" }, undefined, { testCmd });
}

test.each([
  // command, script, the gate asks Vitest itself, an option reaches Vitest, the command with a file or an option appended
  ["npm run -s test", "vitest run", true, true, "npm run -s test --"],
  ["pnpm -s run test", "vitest run", true, true, "pnpm -s run test"],
  ["pnpm --silent test", "vitest", true, true, "pnpm --silent test"],
  ["yarn run test", "vitest run", true, true, "yarn run test"],
  ["bun run test", "vitest run", true, true, "bun run test"],
  ["bun test", "vitest run", false, false, "bun test"],
  ["npm test", "cross-env TZ=UTC NAME='a b' vitest run", true, true, "npm test --"],
  ["npm test", "TZ=UTC env A=1 npx vitest run", true, true, "npm test --"],
  ["npm test", "pnpm exec vitest run", true, true, "npm test --"],
  ["npm test", "npm run unit", true, true, "npm test -- --"],
  ["npm test", "npm run unit -- --bail=1", true, true, "npm test --"],
  ["pnpm -s run test", "npm run unit", true, true, "pnpm -s run test --"],
  ["npm test", "tsc -p . && vitest run", false, true, "npm test --"],
  ["npm test", "npm run build && npm run unit", false, true, "npm test -- --"],
  ["npm test", "cross-env TZ=UTC npm run unit --", true, true, "npm test --"],
  ["npm test", "dotenv -- npm run unit", false, true, "npm test -- --"],
  // The files of a repair stand there already, behind the separator of each npm.
  ["npm test -- -- a.test.js", "npm run unit", true, true, "npm test -- -- a.test.js"],
  ["npm test -- a.test.js", "npm run unit", true, true, "npm test -- a.test.js --"],
  ["npm test -- --project cd", "vitest run", true, true, "npm test -- --project cd"],
  ["cd web && npm test", "vitest run", false, false, "cd web && npm test --"],
  ["npm test", "c8 vitest run", false, true, "npm test --"],
  ["npm test", "vitest run && eslint .", false, false, "npm test --"],
  // The exit of Vitest can get lost here, so the gate keeps refusing.
  ["npm test", "vitest run; echo done", true, false, "npm test --"],
  ["npm test", "vitest run | tee log.txt", true, false, "npm test --"],
  ["npm test", "vitest run || true", true, false, "npm test --"],
  ["npm test", "npm run unit || true", true, false, "npm test --"],
  ["npm test", "npm run unit | tee log.txt", true, false, "npm test --"],
  ["npm test", "npm run piped && npm run build", true, false, "npm test -- --"],
  // Here it cannot.
  ["npm test", "npm run build | tee log.txt && vitest run", false, true, "npm test --"],
  ["npm test", "npm exec -- vitest run", true, true, "npm test --"],
  ["npm test", "npm exec vitest run", true, true, "npm test -- --"],
  ["npx --no-install vitest run", "", true, true, "npx --no-install vitest run"],
  ["npm test", "c8 --all npm run unit --", false, true, "npm test --"],
  // A script that starts itself is read once.
  ["npm test", "npm run test && npm run test", false, false, "npm test --"],
  ["npm test", "eslint . && jest", false, false, "npm test --"],
  ["npm test", "npx --yes vitest@3 run", false, true, "npm test --"],
  ["npm test", "npx --yes vitest@3 run | tee log.txt", true, false, "npm test --"],
  ["npm test", "vitest run 2>&1", true, true, "npm test --"],
  ["npm test", "npm exec --yes -- vitest run", true, true, "npm test --"],
  // A shell script that hands its words on, one that keeps them, and one that works in another folder.
  ["npm test", "sh scripts/all.sh", false, true, "npm test --"],
  ["npm test", "./scripts/all.sh --bail=1", false, true, "npm test --"],
  ["npm test", "bash scripts/nested.sh", false, true, "npm test -- --"],
  ["npm test", "sh scripts/none.sh", false, false, "npm test --"],
  ["npm test", "sh scripts/web.sh", false, false, "npm test --"],
  ["npm test", "sh scripts/all.sh | tee log.txt", true, false, "npm test --"],
  ["npm test", "vitest run < /dev/null", true, false, "npm test --"],
  ["npm test", "sh scripts/joined.sh", false, true, "npm test --"],
  ["npm test", "npm exec --yes -- vitest@3 run", false, true, "npm test --"],
])("%s with the script %s", (command, script, asked, reached, forwarded) => {
  const repo = makeRepo({ "package.json": JSON.stringify({ scripts: { test: script, unit: "vitest run", build: "tsc", piped: "vitest run | tee log.txt" } }),
    "scripts/all.sh": '#!/bin/sh\nset -e\n./scripts/start-db.sh\nexec npx vitest run "$@"\n', "scripts/nested.sh": "npm run unit $@\n# done\n",
    "scripts/none.sh": "vitest run\n", "scripts/joined.sh": 'vitest run "$@" 2>&1\n', "scripts/web.sh": 'cd web\nvitest run "$@"\n' });
  expect({ asked: isVitestTestCommand(command, repo), reached: reachesVitest(command, repo), forwarded: npmForwarded(command, repo) }).toEqual({ asked, reached, forwarded });
});

test("the installed Vitest decides whether the gate can ask it: one before 3 is judged by its exit", () => {
  const repo = makeRepo({ "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) });
  expect(isVitestTestCommand("npm test", repo)).toBe(true); // not installed yet
  mkdirSync(join(repo, "node_modules/vitest"), { recursive: true });
  for (const [version, asked] of [["1.6.1", false], ["2.1.9", false], ["3.0.0", true], ["5.1.2", true], [undefined, true]] as const) {
    writeFileSync(join(repo, "node_modules/vitest/package.json"), JSON.stringify({ version }));
    expect({ version, asked: isVitestTestCommand("npm test", repo) }).toEqual({ version, asked });
    expect(reachesVitest("npm test", repo)).toBe(true); // a named test asks each of them
  }
});

test("a report file that the script names itself is left alone", () => {
  const repo = makeRepo({ "package.json": JSON.stringify({ scripts: { test: "vitest run --reporter=json --outputFile=results.json", unit: "vitest run" } }) });
  expect(outputFileOption("npm test", repo, "/r.json")).toBe("");
  expect(outputFileOption("npm run unit", repo, "/r.json")).toBe(" --outputFile='/r.json'");
});

describe.each([
  ["a program that sets a variable", `cross-env TZ=UTC ${VITEST}`, {}],
  ["another npm script", "npm run -s unit", {}],
  ["a report of its own", `${VITEST} --reporter=json --outputFile=results.json`, {}],
  ["the coverage option written out", `${VITEST} --coverage.enabled=false`, {}],
])("a script with %s", (_what, script, more) => {
  test("is asked for its own report: a good change passes, a broken one is named", async () => {
    const repo = project(script, more);
    expect(await evaluateManifestedTest("npm test", repo, {})).toMatchObject({ pass: true });
    writeFileSync(join(repo, "src/a.js"), "export const one = 7;\n");
    const red = await evaluateManifestedTest("npm test", repo, {});
    expect(red).toMatchObject({ pass: false, meta: { classification: "regression" } });
    expect(red.details).toContain("FAIL test/a.test.js > does not delete files");
  }, 120_000);

  test("runs one test by its whole title only", async () => {
    const repo = project(script, more);
    expect(await named(repo, "does not delete files")).toMatchObject({ pass: true });
    expect(await named(repo, "does not delete files", "test/a.test.js")).toMatchObject({ pass: true });
    for (const title of ["delete files", "later"]) {
      const r = await named(repo, title);
      expect({ title, ...r }).toMatchObject({ title, pass: false });
      expect(r.meta?.infra).not.toBe(true);
    }
  }, 120_000);
});

test("a check in front of Vitest: the gate goes by the exit and the printed failures, a named test by Vitest's own word", async () => {
  const repo = project(`check-types && ${VITEST}`);
  const commands = { test: "npm run -s test" };
  const baseline = await captureBaseline(repo, commands) as Baseline;
  const gate = async () => (await compareToBaseline(repo, commands, baseline, ["test"]))[0]!;
  expect(await gate()).toMatchObject({ pass: true });
  expect(await named(repo, "does not delete files")).toMatchObject({ pass: true });
  expect(await named(repo, "delete files")).toMatchObject({ pass: false });
  writeFileSync(join(repo, "src/a.js"), "export const one = 7;\n");
  expect(await gate()).toMatchObject({ pass: false, details: expect.stringContaining("does not delete files") });
  writeFileSync(join(repo, "src/a.js"), "export const one = 1; // types are wrong\n");
  expect(await gate()).toMatchObject({ pass: false, details: expect.stringContaining("Type is wrong") });
}, 180_000);

test("a repair's files reach Vitest through two npm scripts", async () => {
  const repo = project("npm run -s unit");
  const cmd = testCommandForFiles("npm test", ["test/b.test.js"], repo);
  const one = await evaluateManifestedTest(cmd, repo, {});
  expect(one).toMatchObject({ pass: true });
  expect(one.details).not.toContain("a.test.js");
}, 60_000);

test("a deleted test file is no incomplete suite where the gate goes by the exit", async () => {
  // What Vitest prints at its end, behind another command.
  const repo = makeRepo({ "package.json": JSON.stringify({ scripts: { test: "sh count.sh" } }), "count.sh": 'n=$(ls test | grep -c .)\necho " Test Files  $n passed ($n)"\n',
    "test/a.test.js": "", "test/b.test.js": "" });
  const commands = { test: "npm run -s test" };
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const baseline = await captureBaseline(repo, commands) as Baseline;
  const gate = async (more: object = {}) => (await compareToBaseline(repo, commands, { ...baseline, ...more }, ["test"], { baseRef: base }))[0]!;
  rmSync(join(repo, "test/b.test.js"));
  expect(await gate()).toMatchObject({ pass: false, details: expect.stringContaining("suite incomplete") });
  // The browser tests that come in the same work are not in this count.
  mkdirSync(join(repo, "e2e"));
  writeFileSync(join(repo, "e2e/login.spec.js"), "");
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "drop b"], { cwd: repo });
  expect(await gate()).toMatchObject({ pass: true });
  expect(await gate({ provenance: { baseRef: base, capturedAt: "2026-01-01T00:00:00Z" } })).toMatchObject({ pass: true });
  expect(await gate({ provenance: { baseRef: "HEAD", capturedAt: "2026-01-01T00:00:00Z" } })).toMatchObject({ pass: false });
}, 120_000);

test("what fails outside a test is the work's failure, with its message and the suite it is in", async () => {
  for (const [body, said] of [
    ['import "./gone.js";\ntest("x", () => {});\n', /^FAIL test\/c\.test\.js: .*gone\.js/m],
    ['test("x" => {});\n', /^FAIL test\/c\.test\.js: \S/m],
    ['beforeAll(() => { throw new Error("no database"); });\ntest("x", () => {});\n', /^FAIL test\/c\.test\.js: no database/m],
    ['describe("sum", () => { beforeAll(() => { throw new Error("no database"); }); test("x", () => {}); });\n', /^FAIL test\/c\.test\.js > sum: no database/m],
  ] as const) {
    const repo = project(VITEST, {}, { "test/c.test.js": body });
    const red = await evaluateManifestedTest("npm test", repo, {});
    expect({ body, ...red }).toMatchObject({ body, pass: false, meta: { classification: "regression", failingFiles: ["test/c.test.js"] } });
    expect(red.details).toMatch(said);
    expect(red.meta.infra).not.toBe(true);
  }
  // Processes that ran out are not the work's fault, and an error that belongs to no file says nothing about one.
  for (const body of ['throw new Error("spawn EAGAIN");\n', 'test("x", () => { setTimeout(() => { throw new Error("late"); }, 0); return new Promise((r) => setTimeout(r, 50)); });\n']) {
    const red = await evaluateManifestedTest("npm test", project(VITEST, {}, { "test/c.test.js": body }), {});
    expect({ body, ...red }).toMatchObject({ body, pass: false, meta: { infra: true } });
  }
}, 240_000);

test("a file that two projects run passes under the title that passed in one of them, whichever ends last", async () => {
  for (const slow of ["0", "1"]) {
    const repo = project(`${VITEST}`, {}, {
      "vitest.config.mjs": `export default { test: { projects: [
  { test: { name: "on", globals: true, include: ["test/c.test.js"], env: { ON: "1" } } },
  { test: { name: "off", globals: true, include: ["test/c.test.js"], env: { ON: "0" } } } ] } };
`,
      "test/c.test.js": `if (process.env.ON === ${JSON.stringify(slow)}) await new Promise((r) => setTimeout(r, 1500));
test.skipIf(process.env.ON !== "1")("in one of them", () => {});
test("in both", () => {});
`,
    });
    expect({ slow, ...(await named(repo, "in one of them")) }).toMatchObject({ slow, pass: true });
    expect({ slow, ...(await named(repo, "in one of them", "test/c.test.js")) }).toMatchObject({ slow, pass: true });
    expect({ slow, ...(await named(repo, "in none")) }).toMatchObject({ slow, pass: false });
  }
}, 180_000);

test("Vitest before 3 names its tests at the end of the run, and the reporter reads them there", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-reporter-"));
  const [source, path] = [join(dir, "reporter.mjs"), join(dir, "report.json")];
  writeFileSync(source, testReporterSource({ path, nonce: "n", titles: true }));
  const { default: Reporter } = await import(pathToFileURL(source).href) as { default: new () => { onFinished(files: unknown[], errors: unknown[]): void } };
  const at = resolve("package.json"); // any file of this checkout
  const ran = (state: string, name: string, errors?: Array<{ message: string }>) => ({ type: "test", name, result: { state, ...(errors ? { errors } : {}) } });
  const report = (files: unknown[], errors: unknown[] = []) => { new Reporter().onFinished(files, errors); return JSON.parse(readFileSync(path, "utf8")); };
  const green = { filepath: at, result: { state: "pass" }, tasks: [{ type: "suite", name: "sum", tasks: [ran("pass", "adds"), { type: "test", name: "later", mode: "skip" }] }] };
  expect(report([green])).toMatchObject({ nonce: "n", certificate: { exitCode: 0 },
    completed: { "package.json": { status: "passed", tests: { passed: 1, failed: 0, skipped: 1 }, passedTitles: [["sum", "adds"]] } } });
  const red = report([{ ...green, tasks: [ran("fail", "breaks", [{ message: "no" }])] }]);
  expect(red).toMatchObject({ certificate: { exitCode: 1 }, completed: { "package.json": { status: "failed", failures: ["FAIL package.json > breaks: no"],
    recordedTests: [{ project: "", file: "package.json", title: "breaks", messages: ["no"] }] } } });
  expect(report([{ filepath: at, result: { state: "fail", errors: [{ message: "does not load" }] }, tasks: [] }]).completed["package.json"]).toMatchObject({ status: "failed", failures: ["FAIL package.json: does not load"] });
  expect(report([green], [{ name: "Error", message: "outside" }])).toMatchObject({ certificate: { exitCode: 1, errors: 1, diagnostics: ["Error: outside"] } });
});
