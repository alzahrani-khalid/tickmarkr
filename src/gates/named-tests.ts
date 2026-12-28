import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { shq } from "../adapters/types.js";
import type { ShResult } from "../run/git.js";
import { carriesTitle, escapeRegExp } from "./oracle-batch.js";
import { commandsOf, npmForwarded, testProgram, toManifestPath } from "./test-manifest.js";

/**
 * Named tests under the runners that a project can have besides Vitest. What a runner prints is no proof: Node's own counts a
 * file without a matching test as a passed test, Mocha is content with none, and each summary looks different. So the runner
 * gets a reporter of tickmarkr's, which writes down the title of each test that ran, with its suites and its file.
 */
export type NamedRunner = "jest" | "mocha" | "node --test";

/** `error` is what a failed test said, without the lines of its stack that lie in the runner. `replayed`: Node repeated the pass of an earlier run. */
export interface NamedTest { file: string | null; path: string[]; passed: boolean; error?: string; replayed?: true }

const program = (word: string): string => word.slice(word.lastIndexOf("/") + 1);

/** The runner that an option appended to `cmd` reaches, or undefined when tickmarkr knows no way to ask it. */
export function namedRunner(cmd: string, cwd: string): NamedRunner | undefined {
  const words = testProgram(cmd, cwd)?.words.map(program) ?? [];
  if (words.some((word, i) => /^jest(?:\.js|@.+)?$/.test(word) || (word === "react-scripts" && words[i + 1] === "test"))) return "jest";
  if (words.some((word) => /^(?:_?mocha|ts-mocha)(?:\.js|@.+)?$/.test(word))) return "mocha";
  const node = words.findIndex((word) => /^(?:node|tsx)$/.test(word));
  return node >= 0 && words.indexOf("--test") > node ? "node --test" : undefined;
}

/** A runner that `cmd` starts before its last command, and that command: an appended option goes to it, so the runner would run every test. */
export function runnerBefore(cmd: string, cwd: string): { runner: string; last: string } | undefined {
  const { words } = testProgram(cmd, cwd) ?? {};
  if (!words) return undefined;
  const before = commandsOf(cmd, cwd).slice(0, -1).flatMap((command) => command.words);
  const names = before.map(program);
  const runner = names.find((word) => /^(?:vitest|jest|_?mocha|ts-mocha)(?:\.m?js|@.+)?$/.test(word)) ?? (names.includes("node") && before.includes("--test") ? "node --test" : undefined);
  return runner ? { runner, last: words.join(" ") } : undefined;
}

/** nyc or c8 starts the runner, or the script orders Vitest's own coverage. With a limit on coverage the command ends in an error
 * when one test alone runs, whatever the runner said. Behind it nothing else may run: another script's error would look the same. */
export const coverageAround = (cmd: string, cwd: string): boolean => {
  const { words = [], around = [], post = true } = testProgram(cmd, cwd) ?? {};
  return !post && [...around, ...words].some((word) => /^(?:nyc|c8)$/.test(program(word)) || /^--coverage\.enabled(?!=false)/.test(word));
};

/** The command runs one part of the suite, and which one a test is in changes with the files that are asked for. */
export const runsOnePart = (cmd: string, cwd: string): boolean => (testProgram(cmd, cwd)?.words ?? []).some((word) => /^--(?:test-)?shard(?:=|$)/.test(word));

/** The end of a runner's output is often its own stack, so a verdict quotes the test's message and where it was. For the reporters' source. */
const SAID = `const said = (error) => {
  const text = String((typeof error === "object" && error !== null && (error.stack || error.message)) || error).replace(/\\u001b\\[[0-9;]*m/g, "").split("\\n");
  return text.filter((line) => !/^\\s+at /.test(line) || !/node:|node_modules/.test(line)).slice(0, 12).join("\\n").slice(0, 2000);
};
`;

/** How the runner itself ended. Another program around it can still end in another way. */
const ENDED = (path: string, nonce: string): string => `process.on("exit", (code) => { try { writeFileSync(${JSON.stringify(`${path}.exit`)}, ${JSON.stringify(nonce)} + " " + code); } catch {} });
`;

// Written out per launch with its own path and nonce, so nothing that a test starts can write to it by inheriting a variable.
const reporters: Record<NamedRunner, (path: string, nonce: string) => string> = {
  jest: (path, nonce) => `const { writeFileSync } = require("node:fs");
${SAID}${ENDED(path, nonce)}module.exports = class {
  onRunComplete(_contexts, results) {
    const tests = results.testResults.flatMap((file) => file.testResults
      .filter(({ status }) => status === "passed" || status === "failed")
      .map((test) => ({ file: file.testFilePath, path: [...test.ancestorTitles, test.title], passed: test.status === "passed",
        ...(test.status === "failed" ? { error: said(test.failureMessages?.[0] ?? "failed") } : {}) })));
    writeFileSync(${JSON.stringify(path)}, JSON.stringify({ nonce: ${JSON.stringify(nonce)}, tests }));
  }
};
`,
  // Mocha runs one reporter, so this one also prints.
  mocha: (path, nonce) => `const { writeFileSync } = require("node:fs");
${SAID}${ENDED(path, nonce)}module.exports = function (runner) {
  const tests = [];
  const seen = (passed) => (test, error) => {
    tests.push({ file: test.file ?? null, path: test.titlePath(), passed, ...(passed ? {} : { error: said(error) }) });
    console.log((passed ? "passed: " : "failed: ") + test.titlePath().join(" > ") + (passed ? "" : "\\n" + said(error)));
  };
  runner.on("pass", seen(true));
  runner.on("fail", seen(false));
  runner.once("end", () => writeFileSync(${JSON.stringify(path)}, JSON.stringify({ nonce: ${JSON.stringify(nonce)}, tests })));
};
`,
  // Node writes what a reporter yields to its destination. A suite passes too, and a file without a match, and neither is a test.
  // `entryFile` names the test file also when a helper of the project calls test(); older versions of Node have only `file`.
  "node --test": (path, nonce) => `import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
${SAID}${ENDED(path, nonce)}export default async function* (source) {
  const at = [], tests = [];
  let uncovered = false;
  for await (const { type, data } of source) {
    if (type === "test:coverage") {
      const { totals, thresholds } = data.summary;
      uncovered = !!thresholds && (totals.coveredLinePercent < thresholds.line || totals.coveredBranchPercent < thresholds.branch || totals.coveredFunctionPercent < thresholds.function);
    } else if (type === "test:start") at.splice(data.nesting, Infinity, data.name);
    // A suite fails with one of its tests, or by a hook of its own.
    else if (type === "test:fail" && data.details?.type === "suite") {
      if (data.details.error?.failureType !== "subtestsFailed")
        tests.push({ file: data.entryFile ?? data.file ?? null, path: [...at.slice(0, data.nesting), data.name], passed: false, error: said(data.details.error?.cause ?? data.details.error) });
    }
    else if ((type === "test:pass" || type === "test:fail") && data.details?.type !== "suite" && !data.skip && data.skip !== "" && !data.todo && data.todo !== "") {
      // The row of a file itself: passed without a match, or failed to load, which only its output explains.
      const itself = resolve(data.name) === data.file;
      if (itself && type === "test:pass") continue;
      tests.push({ file: data.entryFile ?? data.file ?? null, path: [...at.slice(0, data.nesting), data.name], passed: type === "test:pass",
        ...(type === "test:pass" && data.details?.passed_on_attempt !== undefined ? { replayed: true } : {}),
        ...(type === "test:fail" && !itself ? { error: said(data.details?.error?.cause ?? data.details?.error) } : {}) });
    }
  }
  yield JSON.stringify({ nonce: ${JSON.stringify(nonce)}, tests, uncovered });
}
`,
};

/** Node takes no option behind the names of its files, so it gets them from the environment, behind what the shell's profile set. */
const nodeOptions = (options: string[]): string =>
  `export NODE_OPTIONS="\${NODE_OPTIONS:+$NODE_OPTIONS }"${shq(options.map((option) => `"${option.replace(/[\\"]/g, "\\$&")}"`).join(" "))}`;

function launch(runner: NamedRunner, cmd: string, title: string, landing: string | undefined, cwd: string, reporter: string, report: string): string {
  const pattern = `(^| )${escapeRegExp(title)}$`;
  // The file stands behind the pattern: a script can end in an option that takes every word up to the next option.
  // A limit on coverage is one on the whole suite. One test alone never reaches it.
  if (runner === "jest") return [npmForwarded(cmd, cwd), "-t", shq(pattern), ...(landing === undefined ? [] : [shq(`${escapeRegExp(landing)}$`)]),
    "--coverage=false", "--reporters=default", `--reporters=${shq(reporter)}`].join(" ");
  if (runner === "mocha") return [npmForwarded(cmd, cwd), "-g", shq(pattern), ...(landing === undefined ? [] : [shq(join(realpathSync(cwd), landing))]),
    "--reporter", shq(reporter)].join(" ");
  // As soon as there are two reporters, each needs a destination. The script can name reporters of its own, with or without one.
  const words = testProgram(cmd, cwd)?.words ?? [];
  const given = (option: string) => words.filter((word) => word === option || word.startsWith(`${option}=`)).length;
  const own = given("--test-reporter");
  return `${nodeOptions([`--test-name-pattern=${pattern}`, `--test-reporter=${reporter}`, `--test-reporter-destination=${report}`,
    ...(own ? [] : ["--test-reporter=spec"]), ...(own > given("--test-reporter-destination") || !own ? ["--test-reporter-destination=stdout"] : [])])}; ${cmd}`;
}

/** `uncovered`: every test passed, and only a limit on the coverage of the whole suite made the command fail. */
export interface NamedRun { process: ShResult; tests?: NamedTest[]; uncovered?: boolean }

/** Runs the tests of one title. `tests` is what the runner itself said of this launch, or missing when it said nothing. */
export async function runNamedTest(runner: NamedRunner, cmd: string, title: string, landing: string | undefined, cwd: string,
  run: (command: string) => Promise<ShResult>): Promise<NamedRun> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tickmarkr-named-")));
  try {
    const nonce = randomBytes(16).toString("hex");
    const reporter = join(dir, `reporter-${nonce}.${runner === "node --test" ? "mjs" : "cjs"}`);
    const report = join(dir, `report-${nonce}.json`);
    writeFileSync(reporter, reporters[runner](report, nonce));
    const process = await run(launch(runner, cmd, title, landing, cwd, reporter, report));
    let said: { nonce?: unknown; tests?: unknown; uncovered?: unknown } | undefined;
    try { said = JSON.parse(readFileSync(report, "utf8")); } catch { /* it never got to its end */ }
    if (said?.nonce !== nonce || !Array.isArray(said.tests)) return { process };
    const tests = said.tests as NamedTest[];
    let ended = "";
    try { ended = readFileSync(`${report}.exit`, "utf8"); } catch { /* it was killed */ }
    return { process, tests, uncovered: tests.every(({ passed }) => passed)
      && (said.uncovered === true || (coverageAround(cmd, cwd) && ended === `${nonce} 0`)) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function inCheckout(file: string | null, cwd: string): string {
  if (file === null) return "(unknown file)";
  const path = file.startsWith("file:") ? fileURLToPath(file) : file;
  try { return toManifestPath(realpathSync(path), cwd); } catch { return toManifestPath(path, cwd); }
}
/** The files that hold a test which passed under this very title. */
export const passedUnder = (tests: readonly NamedTest[], title: string, cwd: string): string[] =>
  [...new Set(tests.filter(({ passed, replayed, path }) => passed && !replayed && carriesTitle(path, title)).map(({ file }) => inCheckout(file, cwd)))];
