import { findsNothing } from "./known-programs.js";
import { named, program } from "./program-words.js";
import { commandsOf } from "./test-manifest.js";

/** What the output of a test command says about itself. `times`: how many runners said that they ran nothing. */
export type TestCount = { ran: true } | { ran: false; said: string; times: number };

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
  let said: string | undefined, times = 0, dots = "";
  // eslint-disable-next-line no-control-regex
  for (const text of output.replace(/\x1b\[[\d;#]*[A-Za-z]/g, "").split(/\r?\n/)) {
    const line = text.trim(), bare = line.replace(PREFIX, "");
    const count = countOf(line, dots) ?? (bare === line ? undefined : countOf(bare, dots));
    if (count) return { ran: true };
    if (count === 0) { said ??= line; times++; }
    dots = DOTS.test(bare) ? bare : UNITTEST.test(bare) ? "" : dots;
  }
  return said === undefined ? undefined : { ran: false, said, times };
}

/** They print a count of the table. `ruby a.rb` can do anything. */
const RUNNERS = /^(?:vitest|jest|mocha|pytest|py\.test|unittest|rspec|(?:bun|deno|cargo|go|rake|rails) test)(?: |$)/;
const NO_TESTS = /^(?:cd|export|unset|sleep|wait|which|command|source|tsc|tsgo|vue-tsc|eslint|oxlint|biome|prettier|stylelint|standard|xo|ruff|flake8|mypy|pyright|black|isort|rubocop|rollup|webpack|esbuild|tsup|swc|babel|(?:vite|next|nuxt|astro|bun|cargo|go|npm|pnpm|yarn) (?:build|check|clippy|fmt|vet|ci|install))(?: |$)/;
const testsWithNode = (name: string, rest: readonly string[]): boolean => name === "node" && rest.includes("--test") && !rest.slice(0, rest.indexOf("--test")).some((word) => /^[^-].*\.[cm]?[jt]s$/.test(word));
/**
 * Whether the zero of the runners is that of the whole command. A runner speaks for itself: in `node check.js && node --test` nobody knows what
 * `check.js` looked at. So each part that is not known for something else is one of the runners, and said its zero. A single part can be another
 * program, such as `make test`: what its output counts is all that is known of it.
 */
export function speaksForAll(command: string, cwd: string, times: number): boolean {
  const parts = commandsOf(command, cwd, false, [], true).filter(({ words }) => !findsNothing(words)).map(({ words }) => program(words))
    .filter(({ name, rest }) => !NO_TESTS.test(`${name} ${named(rest)[0] ?? ""}`));
  return parts.length <= 1 || (times >= parts.length && parts.every(({ name, rest }) => testsWithNode(name, rest) || RUNNERS.test(`${name} ${named(rest)[0] ?? ""}`)));
}
