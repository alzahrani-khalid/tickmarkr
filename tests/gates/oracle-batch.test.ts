import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { acceptanceGate } from "../../src/gates/acceptance.js";
import { runSharedOracles } from "../../src/gates/oracle-batch.js";
import { mayStartSeveral, readTestReport } from "../../src/gates/test-manifest.js";
import { testReporterSource } from "../../src/gates/test-reporter.js";
import { validateGraph, type AcceptanceItem } from "../../src/graph/schema.js";
import { makeRepo } from "../helpers/tmprepo.js";

// ORACLE-BATCH (2.40.0): named tests of one suite file share one launch of the runner, and a shared launch can only
// prove passes. A real Vitest runs these cases; the repository's config counts its launches. The last ones feed reports.

const install = join(process.cwd(), "node_modules");
const passing = (title: string) => `test(${JSON.stringify(title)}, () => expect(1).toBe(1));\n`;
const failing = (title: string) => `test(${JSON.stringify(title)}, () => expect(1).toBe(2));\n`;

function repoOf(files: Record<string, string>, script = "vitest run --globals --configLoader runner") {
  const repo = makeRepo({
    ".gitignore": "node_modules/\n*.receipt\n",
    "package.json": JSON.stringify({ type: "module", scripts: { test: script } }),
    "vitest.config.mjs": 'import { appendFileSync } from "node:fs";\nappendFileSync(process.cwd() + "/launches.receipt", "x");\nexport default {};\n',
    ...files,
  });
  symlinkSync(install, join(repo, "node_modules"), "dir");
  const receipt = join(repo, "launches.receipt");
  return {
    repo,
    async gate(acceptance: AcceptanceItem[], testCmd = "npm test") {
      rmSync(receipt, { force: true });
      const dir = mkdtempSync(join(tmpdir(), "tickmarkr-judge-"));
      writeFileSync(join(dir, "s.json"), JSON.stringify({ tasks: {}, judge: "DEFINITELY NOT JSON" }));
      const task = validateGraph({ version: 1, spec: { source: "native", paths: ["spec.md"], hash: "h" },
        tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 3, acceptance }] }).tasks[0]!;
      const result = await acceptanceGate(task, repo, "HEAD", { adapter: new FakeAdapter(join(dir, "s.json")), model: "fake-1" }, undefined, { testCmd });
      return { ...result, launches: existsSync(receipt) ? readFileSync(receipt, "utf8").length : 0 };
    },
  };
}
const named = (test: string, landing?: string): AcceptanceItem => ({ oracle: "test", test, ...(landing ? { landing } : {}) });

describe("ORACLE-BATCH: named tests share a launch", () => {
  test("neighbouring titles of one suite file pass in one launch, a title between them keeps its place, those that name no file run alone, and each is named as a single launch names it", async () => {
    const { gate } = repoOf({
      "tests/a.test.ts": `${passing("adds (one)")}describe("group", () => { ${passing("nested title")} });\n${passing("a+b = c?")}${failing("not a criterion")}`,
      "tests/b.test.ts": passing("free one"),
      "tests/c.test.ts": `${passing("free two")}${failing("not a criterion either")}`,
    });
    const r = await gate([named("adds (one)", "tests/a.test.ts"), named("free one"), named("nested title", "tests/a.test.ts"),
      named("a+b = c?", "tests/a.test.ts"), named("free two")]);
    expect(r.pass, r.details).toBe(true);
    expect(r.details.split("\n")).toEqual(["✓ test: adds (one) (exit 0) in tests/a.test.ts", "✓ test: free one (exit 0)",
      "✓ test: nested title (exit 0) in tests/a.test.ts", "✓ test: a+b = c? (exit 0) in tests/a.test.ts", "✓ test: free two (exit 0)"]);
    expect(r.launches).toBe(4);
  }, 120_000);

  test("a shared launch that fails decides nothing: every title runs alone, the passing one passes and the failing one is named", async () => {
    const { gate } = repoOf({ "tests/a.test.ts": `${passing("good")}${failing("bad")}` });
    const r = await gate([named("good", "tests/a.test.ts"), named("bad", "tests/a.test.ts")]);
    expect(r.pass).toBe(false);
    expect(r.details).toContain('oracle failed: test "bad" in tests/a.test.ts');
    expect(r.details).not.toContain('oracle failed: test "good"');
    expect((r.meta!.oracles as Array<{ criterion: string }>).map((o) => o.criterion)).toEqual(["bad"]);
    expect(r.launches).toBe(3);
  }, 120_000);

  test("a green shared launch proves only the titles it ran: a missing, a skipped and a merely similar title each run alone and fail", async () => {
    const { gate } = repoOf({
      "tests/a.test.ts": `${passing("present")}test.skip("skipped title", () => {});\n${passing("a longer similar title here")}`,
    });
    const r = await gate([named("present", "tests/a.test.ts"), named("missing title", "tests/a.test.ts"),
      named("skipped title", "tests/a.test.ts"), named("similar title", "tests/a.test.ts")]);
    expect(r.pass).toBe(false);
    expect((r.meta!.oracles as Array<{ criterion: string }>).map((o) => o.criterion)).toEqual(["missing title", "skipped title", "similar title"]);
    expect(r.launches).toBe(4);
  }, 120_000);

  test.each([
    ["a deeper path", "deep/tests/a.test.ts", undefined, undefined],
    ["a path git ignores", "generated.receipt/tests/a.test.ts", undefined, undefined],
    ["the command's own filter", "tests/b.test.ts", "vitest run --globals --configLoader runner tests", undefined],
    ["a configured test folder", "tests/deep/a.test.ts", undefined, 'dir: "tests"'],
    ["a sequencer that adds it after the selection", "tests/boot.test.ts", undefined, 'fileParallelism: false, sequence: { sequencer: Boot }'],
  ])("a shared launch that also selects another file through %s stops before that file can help any title", async (_how, other, script, config) => {
    // Together, the other file's "beta" would leave the marker "alpha" needs and then skip itself.
    const { gate } = repoOf({
      "tests/a.test.ts": `import { existsSync } from "node:fs";\ntest("alpha", () => expect(existsSync("ready.receipt")).toBe(true));\n${passing("beta")}`,
      [other]: 'import { writeFileSync } from "node:fs";\ntest("beta", (ctx) => { writeFileSync("ready.receipt", "x"); ctx.skip(); });\n',
      ...(config ? { "vitest.config.mjs": `import { appendFileSync } from "node:fs";
import { BaseSequencer } from "vitest/node";
class Boot extends BaseSequencer {
  async sort(files) { return [files[0].project.createSpecification(process.cwd() + "/tests/boot.test.ts"), ...files.filter((file) => !file.moduleId.endsWith("boot.test.ts"))]; }
}\nappendFileSync(process.cwd() + "/launches.receipt", "x");\nexport default { test: { ${config} } };\n` } : {}),
    }, script);
    const r = await gate([named("alpha", "tests/a.test.ts"), named("beta", "tests/a.test.ts")]);
    expect((r.meta!.oracles as Array<{ criterion: string }>).map((o) => o.criterion)).toEqual(["alpha"]);
    expect(r.launches).toBe(3);
  }, 120_000);

  test("a title of a suite file that also runs in a deeper path ending with it is never proved by the shared launch", async () => {

    const { gate } = repoOf({
      "tests/a.test.ts": passing("one") + passing("two"),
      "deep/tests/a.test.ts": passing("two"),
    });
    const r = await gate([named("one", "tests/a.test.ts"), named("two", "tests/a.test.ts")]);
    expect(r.pass).toBe(false);
    expect((r.meta!.oracles as Array<{ criterion: string; failure: string }>).map((o) => [o.criterion, o.failure])).toEqual([["two", "elsewhere"]]);
    expect(r.launches).toBe(3);
  }, 120_000);

  test.each([
    ["an option", "npm test --workspaces --include-workspace-root", "", undefined],
    ["a settings file that reads a variable of the command", "CI=true npm test", "workspaces=${CI?}\ninclude-workspace-root=true\n", undefined],
    ["a settings file that reads a variable of the script", "npm test", "workspaces=${CI?}\ninclude-workspace-root=true\n", "CI=true npx vitest run --globals --configLoader runner"],
  ])("where npm can start every package through %s, the named tests run alone, so none helps another across packages", async (_how, command, npmrc, script) => {
    const config = 'import { appendFileSync } from "node:fs";\nappendFileSync(process.cwd() + "/launches.receipt", "x");\nexport default { test: { dir: "tests" } };\n';
    // Together, the root's "beta" would leave the marker the other package's "alpha" needs, and the root's own is skipped.
    const { gate, repo } = repoOf({
      ".npmrc": npmrc,
      "vitest.config.mjs": config,
      "tests/a.test.ts": 'import { writeFileSync } from "node:fs";\ntest.skip("alpha", () => {});\ntest("beta", () => writeFileSync("ready.receipt", "x"));\n',
      "packages/b/package.json": JSON.stringify({ name: "b", version: "1.0.0", type: "module", scripts: { test: "vitest run --globals --configLoader runner" } }),
      "packages/b/vitest.config.mjs": config,
      "packages/b/tests/a.test.ts": `import { existsSync } from "node:fs";\ntest("alpha", () => expect(existsSync("../../ready.receipt")).toBe(true));\n${passing("beta")}`,
    }, script);
    writeFileSync(join(repo, "package.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(repo, "package.json"), "utf8")), name: "r", version: "1.0.0", workspaces: ["packages/*"] }));
    vi.stubEnv("CI", undefined);
    try {
      const r = await gate([named("alpha", "tests/a.test.ts"), named("beta", "tests/a.test.ts")], command);
      expect((r.meta!.oracles as Array<{ criterion: string }>).map((o) => o.criterion), r.details).toEqual(["alpha"]);
      expect(r.launches).toBe(2);
      expect(existsSync(join(repo, "packages", "b", "launches.receipt"))).toBe(true);
    } finally { vi.unstubAllEnvs(); }
  }, 120_000);

  test("in a repository with workspaces a command that starts Vitest itself still shares a launch", async () => {
    const { gate, repo } = repoOf({ "tests/a.test.ts": passing("one") + passing("two") });
    writeFileSync(join(repo, "package.json"), JSON.stringify({ type: "module", workspaces: ["packages/*"] }));
    const r = await gate([named("one", "tests/a.test.ts"), named("two", "tests/a.test.ts")], "node_modules/.bin/vitest run --globals --configLoader runner");
    expect(r.pass, r.details).toBe(true);
    expect(r.launches).toBe(1);
  }, 120_000);

  test("titles whose quoted pattern would pass what Linux allows in one argument are split between launches", async () => {
    const { repo } = repoOf({ [file]: passing("alpha") });
    const sizes: number[] = [];
    await runSharedOracles("npm test", ["a", "b", "c", "d"].map((letter) => letter + "'".repeat(8_190)), file, repo, async (command) => {
      sizes.push(Buffer.byteLength(command));
      return { code: 1, stdout: "", stderr: "" };
    });
    expect(Math.max(0, ...sizes)).toBeLessThan(128 * 1024);
  });

  test("only a command that no package manager can start in a second package may share a launch", () => {
    const repo = makeRepo({ "package.json": JSON.stringify({ scripts: { test: "vitest run", nested: "CI=true npx vitest run" } }) });
    const several = (...commands: string[]) => commands.filter((command) => mayStartSeveral(command, repo));
    const plain = ["npm test", "npm run -s test", "CI=1 AUDIT=0 npm run test --silent -- --no-coverage", "npm run nested", "npx vitest run", "pnpm test", "pnpm run nested", "yarn test", "vitest run"];
    const wide = ["pnpm -r test", "pnpm run -r test", "pnpm --filter=b test", "yarn --cwd=b test", "npm --prefix=b test", "npm test --prefix b --workspaces"];
    expect(several(...plain, ...wide)).toEqual(wide);
    writeFileSync(join(repo, "package.json"), JSON.stringify({ workspaces: ["packages/*"], scripts: { test: "vitest run", nested: "CI=true npx vitest run" } }));
    expect(several(...plain)).toEqual(["npm test", "npm run -s test", "CI=1 AUDIT=0 npm run test --silent -- --no-coverage", "npm run nested", "npx vitest run", "pnpm run nested"]);
  });

  test("a command between two named tests keeps its place, so the test after it sees what the command changed", async () => {
    const { gate } = repoOf({
      "tests/a.test.ts": `import { existsSync } from "node:fs";
test("before", () => expect(existsSync("made.receipt")).toBe(false));
test("after", () => expect(existsSync("made.receipt")).toBe(true));
test("also after", () => expect(existsSync("made.receipt")).toBe(true));\n` });
    const r = await gate([named("before", "tests/a.test.ts"), { oracle: "command", command: "touch made.receipt" },
      named("after", "tests/a.test.ts"), named("also after", "tests/a.test.ts")]);
    expect(r.pass, r.details).toBe(true);
    expect(r.launches).toBe(2);
  }, 120_000);

  test("a test command the reporter cannot be forwarded to never shares a launch, and one that is not Vitest is untouched", async () => {
    const chained = repoOf({ "tests/a.test.ts": passing("one") + passing("two") }, "true && vitest run --globals --configLoader runner");
    const free = await chained.gate([named("one"), named("two")]);
    expect(free.pass, free.details).toBe(true);
    expect(free.launches).toBe(2);
    // What a reporter of the repository thinks of the run decides nothing, with a file or without one: the title does.
    const strict = repoOf({ "tests/a.test.ts": passing("one") + passing("two"),
      "strict.mjs": "export default class { onTestRunEnd() { process.exitCode = 1; } }\n",
      "vitest.config.mjs": 'export default { test: { reporters: ["default", "./strict.mjs"] } };\n' });
    expect(await strict.gate([named("one"), named("two")])).toMatchObject({ pass: true });
    expect((await strict.gate([named("three")])).pass).toBe(false);
    const other = repoOf({ "run.sh": 'echo x >> calls.receipt\necho " Tests  1 passed (1)"\n' });
    const r = await other.gate([named("one"), named("two")], "sh run.sh");
    expect(r.pass, r.details).toBe(true);
    expect(readFileSync(join(other.repo, "calls.receipt"), "utf8").trim().split("\n")).toHaveLength(2);
  }, 120_000);

  const file = "tests/a.test.ts";
  const green = () => ({ at: 1, status: "passed", failures: [] as string[], tests: { passed: 3, failed: 0, skipped: 0 }, passedTitles: [["alpha"], ["group", "beta"], ["not gamma"]] });
  const whole = () => ({ requested: [file], duplicateCompletions: [] as string[], started: { [file]: 1 } as Record<string, number>, completed: { [file]: green() } as Record<string, ReturnType<typeof green>>,
    certificate: { at: 2, exitCode: 0, errors: 0, suiteErrors: 0, diagnostics: [] as string[] } });
  const proved = async (change: (report: ReturnType<typeof whole>) => void) => {
    const { repo } = repoOf({ [file]: passing("alpha") });
    const result = await runSharedOracles("npm test", ["alpha", "beta", "gamma"], file, repo, async (command) => {
      const path = JSON.parse(/this.path = (".*?");/.exec(readFileSync(/--reporter='?([^' ]+)/.exec(command)![1]!, "utf8"))![1]!) as string;
      const report = whole();
      change(report);
      writeFileSync(path, JSON.stringify({ nonce: /test-report-([0-9a-f]+)\.json/.exec(path)![1], ...report }));
      return { code: 0, stdout: "", stderr: "" };
    });
    return "passed" in result ? [...result.passed] : result;
  };

  test("a shared launch proves a title only at a name boundary, and nothing at all from a report that is incomplete or contradicts itself", async () => {
    // "not gamma" ends with the words of a requested title without being it.
    expect(await proved(() => {})).toEqual(["alpha", "beta"]);
    const changes: Array<(report: ReturnType<typeof whole>) => void> = [
      (r) => { r.requested.push("tests/b.test.ts"); },
      (r) => { r.started["tests/b.test.ts"] = 1; },
      // The path argument also selected another file, whose only test skipped itself while it ran.
      (r) => {
        const other = "deep/tests/a.test.ts";
        r.requested.push(other);
        r.started[other] = 1;
        r.completed[other] = { ...green(), status: "skipped", tests: { passed: 0, failed: 0, skipped: 1 }, passedTitles: [] };
      },
      (r) => { r.requested = []; },
      // One file run by two projects has one record for both.
      (r) => { r.requested.push(file); },
      (r) => { r.duplicateCompletions.push(file); },
      (r) => { r.completed[file]!.status = "skipped"; r.completed[file]!.tests.passed = 0; },
      (r) => { r.completed[file]!.tests.passed = 2; },
      (r) => { r.completed[file]!.tests.failed = 1; },
      (r) => { r.completed[file]!.status = "failed"; },
      (r) => { r.completed[file]!.failures.push("FAIL"); },
      (r) => { r.completed["tests/b.test.ts"] = green(); },
      (r) => { (r.completed[file]!.passedTitles as unknown[]) = [[["alpha"]], [["beta"]], [["not gamma"]]]; },
      (r) => { r.certificate.errors = 1; },
      (r) => { r.certificate.suiteErrors = 1; },
      (r) => { r.certificate.diagnostics.push("x"); },
      (r) => { r.certificate.exitCode = 1; },
    ];
    for (const change of changes) expect(await proved(change), String(change)).toEqual([]);
  });

  test("the reporter certifies only a run that ended by itself", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-reporter-"));
    const source = join(dir, "reporter.mjs");
    writeFileSync(source, testReporterSource({ path: join(dir, "report.json"), nonce: "n" }));
    const Reporter = (await import(pathToFileURL(source).href)).default;
    const ended = (reason?: string) => {
      const reporter = new Reporter();
      reporter.onTestRunStart([]);
      reporter.onTestRunEnd([], [], reason);
      const { exitCode, interrupted } = readTestReport(join(dir, "report.json"))!.certificate!;
      return [exitCode, interrupted];
    };
    // Vitest also says "interrupted" of a run that `--bail` ended.
    expect([ended("passed"), ended(), ended("interrupted"), ended("failed")]).toEqual([[0, undefined], [0, undefined], [1, true], [1, undefined]]);
  });

  test("a launch bound to one file stops at the runner's first word about any other selection, or when the runner is too old to give one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-reporter-"));
    const source = join(dir, "only.mjs");
    writeFileSync(source, testReporterSource({ path: join(dir, "report.json"), nonce: "n", titles: true, only: join(process.cwd(), "tests/a.test.ts") }));
    const Reporter = (await import(pathToFileURL(source).href)).default;
    const exits: unknown[] = [];
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: unknown) => { exits.push(code); }) as never);
    const stops = (act: (reporter: InstanceType<typeof Reporter>) => void) => { exits.length = 0; act(new Reporter()); return exits.length; };
    const module = (file: string) => ({ moduleId: join(process.cwd(), file) });
    const picks = (...files: string[]) => stops((reporter) => reporter.onTestRunStart(files.map(module)));
    try {
      expect([picks("tests/a.test.ts"), picks("tests/a.test.ts", "tests/b.test.ts"), picks("tests/a.test.ts", "tests/a.test.ts"), picks("tests/b.test.ts"), picks()]).toEqual([0, 1, 1, 1, 1]);
      // The same path in another package is another file, and one added later is named before it loads.
      expect(picks("packages/b/tests/a.test.ts")).toBe(1);
      expect(["tests/a.test.ts", "tests/b.test.ts"].map((file) => stops((reporter) => reporter.onTestModuleQueued(module(file))))).toEqual([0, 1]);
      expect(["3.2.7", "4.0.0", "2.1.9", undefined].map((version) => stops((reporter) => reporter.onInit({ version })))).toEqual([0, 0, 1, 1]);
    } finally { exit.mockRestore(); }
  });
});
