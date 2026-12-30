import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import picomatch from "picomatch";
import { shq } from "../adapters/types.js";
import { gitSync, type ShResult } from "../run/git.js";
import { hideIn } from "../run/local-secrets.js";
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
const programName = program;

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
    const tests = results.testResults.flatMap((file) => file.testExecError || (file.failureMessage && !file.testResults.length)
      ? [{ file: file.testFilePath, path: [], passed: false, error: said(file.testExecError ?? file.failureMessage) }] : file.testResults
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
  return `${nodeOptions([`--test-name-pattern=${pattern}`, ...nodeReporters(cmd, cwd, reporter, report)])}; ${cmd}`;
}
function nodeReporters(cmd: string, cwd: string, reporter: string, report: string): string[] {
  const words = testProgram(cmd, cwd)?.words ?? [];
  const given = (option: string) => words.filter((word) => word === option || word.startsWith(`${option}=`)).length;
  const own = given("--test-reporter");
  return [`--test-reporter=${reporter}`, `--test-reporter-destination=${report}`,
    ...(own ? [] : ["--test-reporter=spec"]), ...(own > given("--test-reporter-destination") || !own ? ["--test-reporter-destination=stdout"] : [])];
}

/** One test that a runner named. */
export interface RanTest {
  file: string; title: string; state: "passed" | "failed" | "skipped";
  /** What a failed test said. */
  said?: string;
}
/** What a runner said of whole files. A key names one test, also where a file has several of one title. */
export interface FileTests {
  tests: Map<string, RanTest>;
  /** Files that did not load, or failed outside a test, and why. */
  unread: Map<string, string>;
}
const plainText = (text: string | undefined): string => (text ?? "").replace(/\x1b\[[0-9;]*m/g, "").slice(0, 10_000);
/** On one line. Jest and Node name the two values below their first line. A secret can have several, so this comes behind the redaction. */
export const saidShort = (text: string): string => text.split("\n").map((line) => line.trim()).filter((line) => line && !/^at /.test(line)).slice(0, 4).join(" ").slice(0, 300);
/** In the order in which the runner gives them, which is that of the file. */
export function fileTests(ran: readonly (RanTest & { project?: string })[], unread: readonly { file: string; said?: string }[]): FileTests {
  const tests = new Map<string, RanTest>(), seen = new Map<string, number>();
  for (const { file, project = "", title, state, said } of ran) {
    const name = JSON.stringify([project, file, title]), nth = seen.get(name) ?? 0;
    seen.set(name, nth + 1);
    tests.set(`${name}${nth}`, { file, title, state, ...(said === undefined ? {} : { said: plainText(said) }) });
  }
  return { tests, unread: new Map(unread.map(({ file, said }) => [file, plainText(said)])) };
}

/** Options that take no value of their own, so a file can stand behind them. */
const ALONE = /^--?(?:test|recursive|exit|bail|b|i|ci|runInBand|coverage|silent|verbose|forceExit|passWithNoTests|colors?|parallel|p|check-leaks|async-only|allow-uncaught|full-trace|dry-run|expose-gc|test-(?:only|force-exit|update-snapshots)|(?:no|forbid|enable|trace)-[\w-]+|experimental-[\w-]+(?<!loader))$|^--[\w-]+=/;
/** Their value can be a pattern. Behind any other option that is not known here, a pattern is one for the tests. */
const TAKES_PATTERN = /ignore|exclude|include|watch|grep|pattern/;
const SETS = /^[A-Za-z_]\w*=/;
/** How the script starts its runner, without the files that it names itself, so that only the asked ones run. */
interface Launch { /** What stands before it, such as a build. */ first?: { command: string; words: string[] }; command: string; folder: string; named: string[] }
/** Undefined where that cannot be told for sure. */
function launchOf(cmd: string, cwd: string): Launch | undefined {
  const program = testProgram(cmd, cwd), all = commandsOf(cmd, cwd, false, [], true).filter(({ words }) => words[0] !== "cd"), last = all.at(-1);
  if (!program || !last || program.shape === "other" || program.post || program.around.length || program.raw.some((word) => /[$`]/.test(word))
    || !last.words.join("\0").endsWith(program.words.join("\0"))
    || all.some(({ words, lost, filed }) => lost || filed || /^(?:export|source|\.|set|unset|eval)$/.test(words[0] ?? "") || words.some((word) => /[$`]/.test(word)))) return undefined;
  const { folder } = last, words = program.words, isFile = (word: string): boolean => !word.startsWith("-") && (/[*{/]|\.[cm]?[jt]sx?$/.test(word) || existsSync(join(folder, word)));
  let end = words.length;
  while (end > 1 && isFile(words[end - 1]!)) end--;
  // Behind an option that is not known here, the first one can be its value: `--import ./setup.mjs tests/*.js`.
  const option = words[end - 1]!;
  if (option.startsWith("-") && !ALONE.test(option) && (TAKES_PATTERN.test(option) || !words[end]?.includes("*"))) end = Math.min(end + 1, words.length);
  if (end === 1 && !/^(?:jest|_?mocha|ts-mocha)$/.test(programName(words[0]!))) return undefined;
  const line = (told: readonly string[], dir: string): string => {
    const set = Math.max(0, told.findIndex((word) => !SETS.test(word)));
    const bins = [...new Set([dir, cwd])].map((one) => shq(join(realpathSync(one), "node_modules/.bin"))).join(":");
    return `cd ${shq(dir)} && PATH=${bins}:"$PATH" ${[...told.slice(0, set).map((word) => word.replace(/=([\s\S]*)$/, (_all, value: string) => `=${shq(value)}`)), ...told.slice(set).map(shq)].join(" ")}`;
  };
  const before = all.slice(0, -1), first = { command: before.map(({ words: told, folder: dir }) => `(${line(told, dir)})`).join(" && "), words: before.map(({ words: told }) => told.join(" ")) };
  // The scripts on the way can set variables too, and `environment` has them as the shell reads them.
  const command = line(words.slice(0, end), folder).replace(/(?<=:"\$PATH" )/, () => program.environment.map((one) => `${one} `).join(""));
  return { ...(before.length ? { first } : {}), command, folder, named: words.slice(end) };
}
/** A pattern for sources of TypeScript, such as `*.test.ts` or `*.{js,ts}`. */
const NAMES_TS = /\.[cm]?tsx?\b|[{,(|]\s*[cm]?tsx?\b/;
const BUILT = ["dist", "build", "out", "lib", ".build", "dist-test", "build-test", "compiled"];
/** Where the script names built files (`tsc && node --test dist/test/*.js`), or none at all, the one that was made from this source. */
function builtFrom(file: string, cwd: string, { named, folder }: Pick<Launch, "named" | "folder">): string {
  if (!/\.[cm]?tsx?$/.test(file) || named.some((word) => NAMES_TS.test(word))) return file;
  const parts = file.replace(/\.([cm]?)tsx?$/, ".$1js").split("/");
  const bases = [...named, ...BUILT.map((dir) => `${dir}/*`), "*"].flatMap((word) => {
    const still = word.split("/"), glob = still.findIndex((part) => /[*?{[]/.test(part));
    const base = still.slice(0, glob < 0 ? (/\.[cm]?js$/.test(word) ? -1 : undefined) : glob).filter((part) => part && part !== ".");
    // `dist/unit` holds nothing that was made from `test/integration`.
    return base.map((_part, i) => base.slice(0, base.length - i)).concat(base.length ? [] : [[]]).filter((dirs) => dirs.slice(1).every((dir) => parts.includes(dir)));
  });
  for (let from = 0; from < parts.length; from++) for (const base of bases) {
    const path = join(folder, ...base, ...parts.slice(from));
    if (existsSync(path)) return toManifestPath(realpathSync(path), cwd);
  }
  return file;
}

/** What the script runs before its tests, such as a build. `runTestFiles` leaves that out, for it runs them more than once. */
export const beforeTests = (cmd: string, cwd: string): Launch["first"] => launchOf(cmd, cwd)?.first;
const BY_NAME = /(?:^|[/._-])(?:test|spec)\.[cm]?[jt]sx?$/i;
/** What Node runs without a name: also `test-price.js`, and everything in a folder `test`. */
const BY_NODE = /(?:^|\/)(?:test\/.*|(?:.*[._-])?test|test-[^/]*)\.[cm]?[jt]s$/;
/** Whether one of the files that the script names could be built from this source. */
const couldBeBuilt = (file: string, { named, folder }: Pick<Launch, "named" | "folder">): boolean => /\.[cm]?tsx?$/.test(file) && !named.some((word) => NAMES_TS.test(word))
  // Where the script names a folder that Git has, it names sources.
  && !(named.length && named.every((word) => { const [top] = word.replace(/^\.\//, "").split("/"); return !/[*?{[]/.test(top!) && /\.[cm]?[jt]sx?$/m.test(gitSync(folder, ["ls-files", "--", top!]).stdout); })) && (BY_NAME.test(file)
  || (named.length ? named.some((word) => /[*?{[]/.test(basename(word)) && picomatch(basename(word), { dot: true })(basename(file).replace(/\.([cm]?)tsx?$/, ".$1js"))) : BY_NODE.test(file.replace(/tsx?$/, "js"))));
/** The same before its build, which alone can show the file. */
export const needsBuild = (runner: NamedRunner, cmd: string, file: string, cwd: string): boolean => runner !== "jest" && couldBeBuilt(file, launchOf(cmd, cwd) ?? { named: [], folder: cwd });
/** Whether a pattern of the script names this file, such as `unit/*.js`. */
export const namedByScript = (cmd: string, cwd: string): ((file: string) => boolean) => {
  const { named = [], folder = cwd } = launchOf(cmd, cwd) ?? {}, globs = named.filter((word) => /[*?{[]/.test(word) || /\.[cm]?[jt]sx?$/.test(word)).map((word) => picomatch(word.replace(/^\.\//, ""), { dot: true }));
  return (file) => globs.some((matches) => matches(relative(folder, join(cwd, file))));
};
/** Whether the script runs this file by itself. A helper beside the tests is none, and would only do harm when it is started. */
export function runsFile(runner: NamedRunner, cmd: string, file: string, cwd: string): boolean {
  if (runner === "jest") return BY_NAME.test(file) || /(?:^|\/)__tests__\//.test(file);
  const launched = launchOf(cmd, cwd);
  if (launched && relative(launched.folder, join(cwd, file)).startsWith("..") && builtFrom(file, cwd, launched) === file) return false;
  // Mocha's own settings can name any folder. One that holds no test names none.
  if (!launched?.named.length) return (runner === "node --test" ? BY_NODE : BY_NAME).test(file) || (runner === "mocha" && /(?:^|\/)(?:tests?|specs?)\//.test(file));
  const built = builtFrom(file, cwd, launched);
  // Its built file was not found, although the script names only such ones. Nobody shall take that for a good answer.
  if (built === file && couldBeBuilt(file, launched)) return true;
  return [file, built].some((one) => launched.named.some((word) => {
    const path = relative(launched.folder, join(cwd, one)), glob = word.replace(/^\.\//, "");
    return /[*?{[]/.test(glob) ? picomatch(glob, { dot: true })(path) : path === glob || (path.startsWith(`${glob.replace(/\/$/, "")}/`) && (runner === "mocha" || BY_NODE.test(path)));
  }));
}

/** Runs whole files, behind `beforeTests`. A script can go to a folder of its own, and Node runs a file twice that has two names. */
export async function runTestFiles(runner: NamedRunner, cmd: string, files: readonly string[], cwd: string,
  run: (command: string) => Promise<ShResult>): Promise<FileTests | undefined> {
  const launched = launchOf(cmd, cwd), { command, folder, named } = launched ?? { command: npmForwarded(cmd, cwd), folder: commandsOf(cmd, cwd, false, [], true).at(-1)?.folder ?? cwd, named: [] };
  const root = realpathSync(cwd), sources = new Map(files.map((file) => [runner === "jest" ? file : builtFrom(file, cwd, { named, folder }), file]));
  const paths = [...sources.keys()].map((file) => shq(runner === "jest" ? `${escapeRegExp(join(root, file))}$` : runner === "node --test" ? relative(folder, join(cwd, file)) : join(root, file))).join(" ");
  const { tests } = await reported(runner, cwd, run, (reporter, report) => runner === "jest" ? `${command} ${paths} --ci --bail=0 --coverage=false --reporters=default --reporters=${shq(reporter)}`
    : runner === "mocha" ? `${command} ${paths} --no-bail --reporter ${shq(reporter)}` : `${nodeOptions(nodeReporters(cmd, cwd, reporter, report))}; ${command} ${paths}`);
  if (!tests) return undefined;
  const rows = tests.map(({ file, path, passed, error }) => { const at = inCheckout(file, cwd); return { file: sources.get(at) ?? at, at, path, passed, error }; });
  // Node names a file that did not load as a test of that name.
  const broken = ({ at, path, passed }: typeof rows[number]): boolean => !path.length || (!passed && path.length === 1 && inCheckout(resolve(folder, path[0]!), cwd) === at);
  return fileTests(rows.filter((row) => !broken(row)).map(({ file, path, passed, error }) => ({ file, title: path.join(" > "), state: passed ? "passed" : "failed", ...(passed ? {} : { said: error ?? "" }) })),
    rows.filter(broken).map(({ file, error }) => ({ file, said: error })));
}

/** `uncovered`: every test passed, and only a limit on the coverage of the whole suite made the command fail. */
export interface NamedRun { process: ShResult; tests?: NamedTest[]; uncovered?: boolean }

/** Runs the tests of one title. `tests` is what the runner itself said of this launch, or missing when it said nothing. */
export const runNamedTest = (runner: NamedRunner, cmd: string, title: string, landing: string | undefined, cwd: string,
  run: (command: string) => Promise<ShResult>): Promise<NamedRun> =>
  reported(runner, cwd, run, (reporter, report) => launch(runner, cmd, title, landing, cwd, reporter, report), () => coverageAround(cmd, cwd));

async function reported(runner: NamedRunner, cwd: string, run: (command: string) => Promise<ShResult>,
  command: (reporter: string, report: string) => string, covered: () => boolean = () => false): Promise<NamedRun> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tickmarkr-named-")));
  try {
    const nonce = randomBytes(16).toString("hex");
    const reporter = join(dir, `reporter-${nonce}.${runner === "node --test" ? "mjs" : "cjs"}`);
    const report = join(dir, `report-${nonce}.json`);
    writeFileSync(reporter, reporters[runner](report, nonce));
    const process = await run(command(reporter, report));
    let said: { nonce?: unknown; tests?: unknown; uncovered?: unknown } | undefined;
    hideIn(report, cwd, gitSync);
    try { said = JSON.parse(readFileSync(report, "utf8")); } catch { /* it never got to its end */ }
    if (said?.nonce !== nonce || !Array.isArray(said.tests)) return { process };
    const tests = said.tests as NamedTest[];
    let ended = "";
    try { ended = readFileSync(`${report}.exit`, "utf8"); } catch { /* it was killed */ }
    return { process, tests, uncovered: tests.every(({ passed }) => passed)
      && (said.uncovered === true || (covered() && ended === `${nonce} 0`)) };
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
