import { bare, type Fate, worse } from "./exit-path.js";
import { findsNothing } from "./known-programs.js";
import { named, program } from "./program-words.js";
import { commandsOf } from "./test-manifest.js";

/** What the output of a test command says about itself. `times`: how many runners said that they ran nothing. `failed`: a
 * runner said that tests failed, as its `last` word or only in one of its runs. */
export type TestCount = { ran: true; failed?: { said: string; last: boolean } } | { ran: false; said: string; times: number };

const NONE = (): number => 0;
/** What a runner says when it is through, as a whole line, and how many tests it ran: a skipped, ignored, pending or todo test did not run.
 * The forms are copied from real runs, except those of pytest and Go, which their documentation shows. A count of failures alone proves nothing, for
 * `| tail` can have cut the rest. */
const COUNTS: readonly [line: RegExp, ran: (found: RegExpMatchArray) => number][] = [
  [/^No test files found, exiting with code 0$/, NONE], // vitest --passWithNoTests
  [/^No tests found, exiting with code 0$/, NONE], // jest --passWithNoTests
  [/^Tests:?\s+(.*\b\d+ (?:passed|failed|skipped|todo)\b.*)$/, ([, rest]) => [...rest!.matchAll(/(\d+) (?:passed|failed)\b/g)].reduce((sum, [, count]) => sum + Number(count), 0)], // vitest, jest
  [/^(?:ℹ|#) pass (\d+)$/, ([, count]) => Number(count)], // node --test
  [/^(\d+) pass$/, ([, count]) => Number(count)], // bun test
  [/^error: 0 test files matching /, NONE], // bun test --pass-with-no-tests
  [/^ok \| (\d+) passed\b/, ([, count]) => Number(count)], // deno test
  [/^test result: ok\. (\d+) passed;/, ([, count]) => Number(count)], // cargo test
  [/^(\d+) runs, \d+ assertions, \d+ failures, \d+ errors, (\d+) skips$/, ([, runs, skips]) => Number(runs) - Number(skips)], // minitest
  [/^(\d+) tests, (\d+) assertions, \d+ failures, \d+ errors, (\d+) pendings, (\d+) omissions,/, ([, count, asserted, pending, omitted]) => Number(asserted) || Math.max(0, Number(count) - Number(pending) - Number(omitted))], // test-unit; one test can omit twice
  [/^(\d+) examples?, \d+ failures?(?:, (\d+) pending)?$/, ([, count, pending]) => Number(count) - Number(pending ?? 0)], // rspec
  [/^(\d+) passing(?: \([^)]*\))?$/, ([, count]) => Number(count)], // mocha
  [/^=*\s*(?:\d+ (?:skipped|deselected|warnings?)(?:, )?)*\b\d+ skipped\b(?:, \d+ (?:deselected|warnings?))* in [\d.]+s\b/, NONE], // pytest
  [/^\?\s+\S+\s+\[no test files\]$/, NONE], [/^ok\s+\S+\s.*\[no tests to run\]$/, NONE], // go test
];
/** Something ran, in the words of other runners. */
const RAN: readonly RegExp[] = [
  /^[=\s]*(?:\d+ [a-z]+, )*[1-9]\d* passed(?:, \d+ [a-z]+)* (?:in |\()/, /^[1-9]\d* tests? (?:passed|completed)\b/, // pytest and Playwright, ava and Gradle
  /^[1-9]\d* (?:tests?|specs?|scenarios?)\b[ ,(]+\d+ (?:failures?|passed)/, // mix, Jasmine, Cucumber
  /^ok\s+\S+\s+(?:\(cached\)|[\d.]+s)/, // go
  /^OK(?: \(|, .*\bTests: )[1-9]/, /^Tests: [1-9]\d*, Assertions: /, // PHPUnit
  /^Summary \[.*\] +[1-9]\d* tests? run\b/, // cargo nextest
  /^Passed!.*\bPassed: +[1-9]/, /^Tests run: [1-9]/, /^\d+% tests passed, \d+ tests failed out of [1-9]/, // .NET, Maven, CTest
  /^Executed [1-9]\d* tests?\b/, /^\W*Test run with [1-9]\d* tests?\b.*\bpassed\b/, // XCTest, Swift Testing
];
/** The sum of the numbers that stand before such a word: `1 failed, 2 passed`. */
const sum = (text: string, word: RegExp): number => [...text.matchAll(/(\d+) ([a-z]+)/g)].reduce((all, [, count, name]) => word.test(name!) ? all + Number(count) : all, 0);
/** How many tests failed, in the same summaries. */
const FAILURES: readonly [runner: string, line: RegExp, failed: (found: RegExpMatchArray) => number][] = [
  ["node", /^(?:ℹ|#) fail (\d+)$/, ([, count]) => Number(count)],
  ["node, stopped", /^(?:ℹ|#) cancelled (\d+)$/, ([, count]) => Number(count)],
  ["jest", /^Tests:?\s+(\d+ (?:failed|passed|skipped|todo|total)\b.*)$/, ([, counts]) => sum(counts!, /^failed$/)], // Vitest too
  ["jest files", /^Test (?:Suites:|Files)\s+(\d+ (?:failed|passed|skipped|total)\b.*)$/, ([, counts]) => sum(counts!, /^failed$/)],
  ["bun", /^(\d+) fail$/, ([, count]) => Number(count)],
  ["deno", /^(?:ok|FAILED) \| \d+ passed\b.*?\| (\d+) failed\b/, ([, count]) => Number(count)],
  ["cargo", /^test result: (?:ok|FAILED)\. \d+ passed; (\d+) failed;/, ([, count]) => Number(count)],
  ["cargo", /^error: (?:test failed, to rerun|\d+ targets? failed)/, () => 1],
  ["minitest", /^\d+ (?:runs|tests), \d+ assertions, (\d+ failures, \d+ errors)\b/, ([, counts]) => sum(counts!, /^(?:failures|errors)$/)],
  ["rspec", /^\d+ examples?, (\d+ failures?\b.*)$/, ([, counts]) => sum(counts!, /^(?:failures?|errors?)$/)],
  ["mocha", /^\d+ passing\b/, () => 0], ["mocha", /^(\d+) failing$/, ([, count]) => Number(count)],
  ["pytest", /^[=\s]*(\d+ [a-z]+(?:, \d+ [a-z ]+)*) in [\d.]+s\b/, ([, counts]) => sum(counts!, /^(?:failed|errors?)$/)],
  ["unittest", /^OK(?: \(|$)/, () => 0], ["unittest", /^FAILED \([a-z]/, () => 1],
];
/** Go says it for each package. */
const GO = /^(ok|FAIL)\s+(\S+)\s+(?:[\d.]+s\b|\(cached\)|\[(?:build|setup) failed\])/;
/** `packages/api test: `, `api:test: `, `[1] `: what the tools for several packages put before each line. */
const PREFIX = /^(?!# )(?:\[[^\]\s]+\]|\S+?(?: \S+?)??:)\s+/;
/** Python's unittest counts a skipped test as one that ran, but not a skipped class. Its line of dots tells them apart. */
const UNITTEST = /^Ran (\d+) tests? in [\d.]+s$/, DOTS = /^[.sFEux]+$/;

/** How many tests ran, when this line is a runner's own count. */
function countOf(line: string, dots: string): number | undefined {
  const python = UNITTEST.exec(line);
  if (python) return dots.length === Number(python[1]) && /^s*$/.test(dots) ? 0 : Number(python[1]);
  for (const [form, ran] of COUNTS) {
    const found = form.exec(line);
    if (found) return ran(found);
  }
  return RAN.some((form) => form.test(line)) ? 1 : undefined;
}

/**
 * v3.1.1: a command that ends with 0 and ran no test says nothing about the commit. One count above zero is enough for `ran: true`. An
 * output without a known count is `undefined`: nothing is known then, and the exit code decides as before.
 */
export function testCount(output: string): TestCount | undefined {
  let said: string | undefined, ran = false, times = 0, dots = "";
  const failed = new Map<string, string | undefined>();
  let once: string | undefined;
  const tells = (runner: string, bad: string | undefined): void => { failed.set(runner, bad); once ??= bad; };
  // eslint-disable-next-line no-control-regex
  for (const text of output.replace(/\x1b\[[\d;#]*[A-Za-z]/g, "").split(/\r?\n/)) {
    const line = text.trim(), bare = line.replace(PREFIX, "");
    const count = countOf(line, dots) ?? (bare === line ? undefined : countOf(bare, dots));
    const of = line.slice(0, line.length - bare.length);
    for (const [runner, form, failures] of FAILURES) {
      const found = form.exec(line) ?? form.exec(bare);
      if (found) tells(`${of}${runner}`, failures(found) > 0 ? line : undefined);
    }
    const go = GO.exec(line) ?? GO.exec(bare);
    if (go) tells(`go ${go[2]}`, go[1] === "FAIL" ? line : undefined);
    if (count) ran = true;
    if (count === 0) { said ??= line; times++; }
    dots = DOTS.test(bare) ? bare : UNITTEST.test(bare) ? "" : dots;
  }
  const last = [...failed.values()].find((one) => one !== undefined);
  if (ran || once !== undefined) return { ran: true, ...(once === undefined ? {} : { failed: { said: last ?? once, last: last !== undefined } }) };
  return said === undefined ? undefined : { ran: false, said, times };
}

/** The commands that run, also those in `sh -c '...'`, and what becomes of a failure in each. `raw`: the words as they are written. `lines`: the scripts on the way. */
export function partsOf(command: string, cwd: string): { words: string[]; raw: string[]; fate: Fate; folder: string; lines: string[] }[] {
  return commandsOf(command, cwd, false, [], true).flatMap(({ words, raw, fate, folder, through }) => {
    const lines = through.map(({ line }) => line);
    const { name, rest } = program(words), at = /^(?:ba|da|z)?sh$/.test(name) ? rest.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word)) : -1, inner = at < 0 ? undefined : rest[at + 1];
    if (inner === undefined) return [{ words, raw, fate, folder, lines }];
    const options = rest.slice(0, at + 1), strict = [options.some((word) => /^-[a-z]*e/.test(word) || word === "errexit") ? "set -e; " : "", options.includes("pipefail") ? "set -o pipefail; " : ""];
    return partsOf(strict.join("") + inner, folder).map((one) => ({ ...one, fate: worse(fate, one.fate), lines: [...lines, ...one.lines] }));
  });
}
const RUNNERS = /^(?:vitest|jest|mocha|pytest|py\.test|unittest|rspec|(?:bun|deno|cargo|go|rake|rails) test)(?: |$)/;
/** They install, build or read the code. */
const PREPARES = /^(?:tsc|tsgo|vue-tsc|eslint|oxlint|biome|prettier|stylelint|standard|xo|ruff|flake8|mypy|pyright|black|isort|rubocop|rollup|webpack|esbuild|tsup|swc|babel|(?:vite|next|nuxt|astro|bun|cargo|go|npm|pnpm|yarn) (?:build|check|clippy|fmt|vet|ci|install))(?: |$)/;
const NO_TESTS = new RegExp(`^(?:cd|export|unset|sleep|wait|which|command|source)(?: |$)|${PREPARES.source}`);
const testsWithNode = (name: string, rest: readonly string[]): boolean => name === "node" && rest.includes("--test") && !rest.slice(0, rest.indexOf("--test")).some((word) => /^[^-].*\.[cm]?[jt]s$/.test(word));
/**
 * Whether the zero of the runners is that of the whole command. A runner speaks for itself: in `node check.js && node --test` nobody knows what
 * `check.js` looked at. So each part that is not known for something else is one of the runners, and said its zero. A single part can be another
 * program, such as `make test`: what its output counts is all that is known of it.
 */
export function speaksForAll(command: string, cwd: string, times: number): boolean {
  const parts = partsOf(command, cwd).filter(({ words, fate }) => fate !== "file" && !findsNothing(words)).map(({ words }) => program(words))
    .filter(({ name, rest }) => !NO_TESTS.test(`${name} ${named(rest)[0] ?? ""}`));
  return parts.length <= 1 || (times >= parts.length && parts.every(({ name, rest }) => testsWithNode(name, rest) || RUNNERS.test(`${name} ${named(rest)[0] ?? ""}`)));
}
/** They end with 0 whatever the tests did. `exit $code` and `grep` can say something. */
const ALWAYS_0 = /^(?:(?:tee|true|:|echo|printf|cat|head|tail|sort|uniq|sed|awk|cut|tr|wc|ts|date|sleep)(?: |$)|exit 0$)/;
const SHELL = /^(?:set|shopt|trap|cd|export|unset|umask|ulimit)(?: |$)/;
const noTests = (words: readonly string[], known = NO_TESTS): boolean => { const { name, rest } = program([...words]); return known.test(`${name} ${named(rest)[0] ?? ""}`); };
/** They run the tests of several packages, and each of those has its own last word: `pnpm -r test`, `npm test --workspaces`. */
const SEVERAL = /^(?:(?:pnpm|bun) (?:.* )?(?:-r|--recursive|-F|--filter\S*|--workspaces)|npm (?:.* )?(?:-ws|-w|--workspaces?\S*)|yarn (?:.* )?workspaces|cargo (?:.* )?--no-fail-fast|(?:(?:npx|pnpm|yarn|bunx) )?(?:lerna|turbo|nx))(?: |$)/;
/** What can fail because of the code, and what decides how the line ends. */
const canFind = (words: readonly string[]): boolean => words.length > 0 && !ALWAYS_0.test(words.join(" ")) && !SHELL.test(words.join(" ")) && !findsNothing(words);
/** Whether the command can end with 0 although a runner in it said that tests failed. `last`: it was the last word of that runner. A single run can print
 * the summary of another program before its own, and a second try takes the first one back. In `node --test a; node --test b` each one counts. */
export function hidesFailure(command: string, cwd: string, last = true): boolean {
  // An install or a build says nothing about the tests: `npm install -g chomp; chomp test`. Behind `command` and `source` they can stand.
  const parts = partsOf(command, cwd).filter(({ words, fate }) => fate !== "file" && canFind(bare(words)) && !noTests(bare(words), PREPARES));
  return parts.some(({ words, fate }) => last ? fate !== undefined : fate === "hidden" && (parts.length > 1 || SEVERAL.test(bare(words).join(" "))));
}
/** Whether the end of the command says nothing about the tests: `mvn test | tee log`, `make test || true`. */
export function cannotFail(command: string, cwd: string): boolean {
  const parts = partsOf(command, cwd).map(({ words, fate }) => ({ words: bare(words), fate })).filter(({ words }) => words.length > 0);
  const deciding = parts.filter(({ fate }) => fate === undefined);
  // A build or a `cd ..` in front of them or behind them can fail, and says nothing about them. Behind a `&` nothing decides.
  return deciding.every(({ words }) => ALWAYS_0.test(words.join(" ")) || SHELL.test(words.join(" ")) || noTests(words)) && parts.some(({ words, fate }) => fate === "hidden" && canFind(words));
}
