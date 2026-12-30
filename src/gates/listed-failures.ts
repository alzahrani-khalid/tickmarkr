/**
 * v2.50.0: the failed tests that Jest, Mocha, Bun, Deno and Playwright list by name, each in a form of its own. The gate that
 * compares a run with the project's earlier failures knew only lines such as "FAIL <file>" and "Error: …". So where a test had
 * failed before, a newly broken one in the same file (Jest), or in any file (the others), was taken for the old one and passed.
 * v2.59.0: the same for RSpec, Minitest, test-unit, XCTest, Swift Testing, PHPUnit, Karma and Jasmine, for a file that Bun cannot load,
 * and for a test that ends the whole program in Go and in Rust.
 *
 * A bullet or a numbered line is ordinary text elsewhere, so each form counts only beside that runner's own closing summary.
 */
export interface ListedFailure {
  /** The test, with its suites and, where the runner says so, its file. Never its position, the time it took or its message. */
  id: string;
  /** The same for a person, with the first line of the message where the runner prints one beside it. */
  line: string;
}
/** What a runner lists, and the numbers of the lines that say only that: titles, messages, stacks and repetitions. */
export interface Listing { failures: ListedFailure[]; lines: ReadonlySet<number> }

const TIME = /\s+[([][\d.]+\s?(?:[mµμn]?s|m)[)\]]$/;
const named = (runner: string, file: string, title: string, message = ""): ListedFailure => {
  const test = `${file && `${file} › `}${title}`;
  return { id: `${runner}: ${test}`, line: `FAIL ${test}${message && ` — ${message}`}` };
};
const said = (lines: readonly string[]): string | undefined => lines.find((line) => line.trim())?.trim();
/** Two lines of a message, as "Expected: 3" says little without "Actual: 2". */
const firstTwo = (lines: readonly string[], from: number, to: number): string => {
  const at = blockEnd(lines, from, (line) => !!line.trim());
  return lines.slice(at, Math.min(at + 2, to)).map((line) => line.trim()).filter(Boolean).join(" ");
};
const upTo = (from: number, to: number): number[] => Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
/** A failure can print more lines than a call takes arguments. */
const add = (to: number[], more: Iterable<number>): void => { for (const one of more) to.push(one); };
/** The first line from `from` on that `ends` the block, or the end of the output. */
const blockEnd = (lines: readonly string[], from: number, ends: (line: string, at: number) => boolean): number => {
  for (let at = Math.max(0, from); at < lines.length; at++) if (ends(lines[at]!, at)) return at;
  return lines.length;
};

const JEST_END = /^Test Suites: .*\b\d+ total\s*$/;
const JEST_AGAIN = /^Summary of all failing tests\s*$/;
const JEST_FILE = /^\s*(FAIL|PASS)\s+(\S.*?)\s*$/;
const JEST_TITLE = /^ {2}● (\S.*?)\s*$/;
/** Behind the name of a file: the time of a slow one, and with --logHeapUsage its memory. */
const JEST_USE = /\s+\((?:[\d.]+ m?s)?(?:, )?(?:[\d.]+ \w*B heap size)?\)$/;
/** "FAIL test/a.test.js (5.2 s)", then "  ● suite › title" for each, the title on as many lines as it has. */
function jest(lines: readonly string[]): Listing {
  const read = (from: number, to: number): { failures: ListedFailure[]; own: number[] } => {
    const failures: ListedFailure[] = [], own: number[] = [];
    let head: { at: number; file: string } | undefined;
    for (let at = from; at < to; at++) {
      const [, verdict, file] = JEST_FILE.exec(lines[at]!) ?? [];
      if (verdict) { head = verdict === "FAIL" ? { at, file: file!.replace(JEST_USE, "") } : undefined; continue; }
      const first = JEST_TITLE.exec(lines[at]!)?.[1];
      if (first === undefined || !head) continue;
      // A title can have empty lines. Behind its last line the message stands, four spaces in.
      const goesOn = (line: string | undefined) => line !== undefined && !/^ {4}/.test(line) && ![JEST_TITLE, JEST_FILE, JEST_END, JEST_AGAIN].some((next) => next.test(line));
      const body = blockEnd(lines, at, (line, i) => !line.trim() && !goesOn(lines[blockEnd(lines, i, (next) => !!next.trim())]));
      const message = said(lines.slice(body, to));
      // What the file's tests wrote stands under the same kind of bullet.
      if (first === "Console" && body === at + 1 && /^console\.\w+\b/.test(message ?? "")) continue;
      failures.push(named("jest", head.file, [first, ...lines.slice(at + 1, body).map((line) => line.trim()).filter(Boolean)].join(" "), message));
      own.push(head.at);
      add(own, upTo(at, Math.min(to, blockEnd(lines, body, (line) => !/^(?: {4}|\s*$)/.test(line)))));
      at = body - 1;
    }
    return { failures, own };
  };
  // A command can start Jest twice, and each run has a summary of its own.
  const failures: ListedFailure[] = [], own: number[] = [];
  let from = 0;
  for (const end of lines.flatMap((line, at) => JEST_END.test(line) ? [at] : [])) {
    // A run of many files prints every failure a second time; one reporter prints only that part.
    const again = lines.findIndex((line, at) => at >= from && at < end && JEST_AGAIN.test(line));
    const once = read(from, again < 0 ? end : again);
    const twice = again < 0 ? { failures: [], own: [] } : read(again + 1, end);
    failures.push(...(once.failures.length ? once.failures : twice.failures));
    add(own, [...once.own, ...twice.own]);
    from = end + 1;
  }
  return { failures, lines: new Set(own) };
}

const MOCHA_COUNT = /^\s*\d+ (failing|passing)\b/;
const MOCHA_TITLE = /^ {2}\d+\) (\S.*?)\s*$/;
/** Behind "  2 failing": "  1) suite", each deeper name two more spaces in, and a colon behind the last. Cypress prints the same. */
function mocha(lines: readonly string[]): Listing {
  const failures: ListedFailure[] = [], own: number[] = [];
  let listing = false;
  for (let at = 0; at < lines.length; at++) {
    const count = MOCHA_COUNT.exec(lines[at]!)?.[1];
    if (count) listing = count === "failing";
    const first = listing ? MOCHA_TITLE.exec(lines[at]!)?.[1] : undefined;
    if (first === undefined) continue;
    const from = at;
    const path = [first];
    // A suite's own name can end in a colon too: then the next one stands exactly one step deeper, and a message does not.
    const deeper = () => new RegExp(`^ {${5 + 2 * path.length}}\\S`).test(lines[at + 1] ?? "");
    while (lines[at + 1]?.trim() && (deeper() || !path.at(-1)!.endsWith(":"))) path.push(lines[++at]!.trim());
    failures.push(named("mocha", "", path.join(" › ").replace(/:$/, ""), said(lines.slice(at + 1))));
    add(own, upTo(from, blockEnd(lines, at + 1, (line) => !/^(?: {2}|\s*$)/.test(line) || MOCHA_TITLE.test(line))));
  }
  return { failures, lines: new Set(own) };
}

const BUN_END = /^Ran \d+ tests? across \d+ files?\./;
const BUN_FILE = /^(\S.*\.[cm]?[jt]sx?):\s*$/;
/** "a.test.ts:" before the output of each file, and "(fail) suite > title [1.40ms]" behind the message of each test. */
function bun(lines: readonly string[], unhandled = true): Listing {
  if (!lines.some((line) => BUN_END.test(line))) return { failures: [], lines: new Set() };
  const failures: ListedFailure[] = [], own: number[] = [];
  let file = "";
  let from = 0;
  for (const [at, line] of lines.entries()) {
    if (/^\s*\d+ tests? failed:\s*$/.test(line) && failures.length) { // the same ones once more
      add(own, upTo(at, lines.length).filter((i) => /^\(fail\) /.test(lines[i]!)));
      break;
    }
    const head = BUN_FILE.exec(line)?.[1];
    file = head ?? file;
    const title = /^\(fail\) (\S.*?)\s*$/.exec(line)?.[1];
    if (title !== undefined) {
      const messages = lines.slice(from, at).flatMap((said) => /^error: (.+?)\s*$/.exec(said)?.[1] ?? []);
      failures.push(named("bun", file, title.replace(TIME, ""), messages.at(-1)));
      add(own, upTo(from, at + 1));
    }
    // An error outside a test stands between two rules, and is nobody's message. A file that does not load is one.
    if (unhandled && /^# Unhandled error between tests\s*$/.test(line)) {
      const block = upTo(at, Math.min(lines.length, blockEnd(lines, at + 2, (next) => /^-{10,}\s*$/.test(next)) + 1));
      failures.push(named("bun", file, "error outside a test", block.flatMap((i) => /^(?:error|\w*Error): .+/.exec(lines[i] ?? "") ?? [])[0]));
      add(own, block);
    }
    if (head !== undefined || title !== undefined || /^\((?:pass|skip|todo)\) |^-{10,}\s*$|^# Unhandled error/.test(line)) from = at + 1;
  }
  return { failures, lines: new Set(own) };
}

const DENO_END = /^(?:FAILED|ok) \| \d+ passed\b/;
/** Behind " FAILURES ": "suite ... step => ./a_test.ts:1:6", or "./a_test.ts (uncaught error)", up to "FAILED | …". Before it, " ERRORS ". */
function deno(lines: readonly string[]): Listing {
  const from = lines.findIndex((line) => /^ FAILURES\s*$/.test(line));
  const to = lines.findIndex((line, at) => at > from && DENO_END.test(line));
  if (from < 0 || to < 0) return { failures: [], lines: new Set() };
  const failures = lines.slice(from + 1, to).flatMap((line) => {
    const broken = /^(\S.*) \((uncaught error)\)\s*$/.exec(line);
    if (broken) return [named("deno", broken[1]!, broken[2]!)];
    const [, title, file] = /^(\S.*) => (\S.*?):\d+:\d+\s*$/.exec(line) ?? [];
    return title && file ? [named("deno", file, title)] : [];
  });
  const errors = lines.findIndex((line) => /^ ERRORS\s*$/.test(line));
  return { failures, lines: new Set(failures.length ? upTo(errors < 0 || errors > from ? from : errors, to) : []) };
}

const PLAYWRIGHT_COUNT = /^ {2}\d+ (failed|passed|flaky|skipped|interrupted|did not run|errors? )/;
const PLAYWRIGHT_TITLE = /^(\[[^\]]+\] › )?(\S.*?):\d+:\d+ › (.*?)[\s─]*$/;
const playwrightTest = (line: string): ListedFailure | undefined => {
  const [, project = "", file, title] = PLAYWRIGHT_TITLE.exec(line) ?? [];
  return file && title ? named("playwright", project + file, title) : undefined;
};
/** Behind "  2 failed": "    [chromium] › tests/a.spec.js:2:26 › suite › title ────". Before it, "  1) " with the same words and the message. */
function playwright(lines: readonly string[]): Listing {
  const failures: ListedFailure[] = [], own: number[] = [];
  let listing = false;
  for (const [at, line] of lines.entries()) {
    const count = PLAYWRIGHT_COUNT.exec(line)?.[1];
    if (count) listing = count === "failed";
    const failure = listing && line.startsWith("    ") ? playwrightTest(line.slice(4)) : undefined;
    if (failure) { failures.push(failure); own.push(at); }
  }
  const ids = new Set(failures.map(({ id }) => id));
  for (const [at, line] of lines.entries()) {
    const failure = playwrightTest(/^ {2}\d+\) (.*)$/.exec(line)?.[1] ?? "");
    if (failure && ids.has(failure.id)) add(own, upTo(at, blockEnd(lines, at + 1, (next) => !/^(?: {4}|\s*$)/.test(next))));
  }
  return { failures, lines: new Set(own) };
}

const RSPEC_END = /^\d+ examples?, \d+ failures?\b/;
const RSPEC_FAILED = /^rspec ('?)(.+?)(?::\d+|\[[\d:]+\])\1 # (.*?)\s*$/;
const RSPEC_OUTSIDE = /^(?:An error occurred while loading (.+?)\.|While loading (.+?) an? .* occurred, RSpec will now quit\.|An error occurred in an? (.+ hook)\.)\s*$/;
/** Behind "Failed examples:": "rspec ./spec/a_spec.rb:3 # Cart adds", or './spec/a_spec.rb[1:2:1]' for a shared example. Its message stands
 * before it, behind "Failures:" and the same words. A file that does not load, and a hook, is no example and is told apart. */
function rspec(lines: readonly string[]): Listing {
  if (!lines.some((line) => RSPEC_END.test(line))) return { failures: [], lines: new Set() };
  const failures: ListedFailure[] = [], own: number[] = [];
  const messages = new Map<string, string>();
  for (const [at, line] of lines.entries()) {
    if (/^(?:Failures:|Pending: \(.*\))\s*$/.test(line)) {
      const block = upTo(at, blockEnd(lines, at + 1, (next) => RSPEC_END.test(next)));
      add(own, block);
      if (line.startsWith("Failures:")) for (const i of block) {
        const title = /^ {2}\d+\) (.*?)\s*$/.exec(lines[i]!)?.[1];
        if (title !== undefined && !messages.has(title)) messages.set(title, firstTwo(lines, blockEnd(lines, i, (next) => !next.trim()), block.at(-1)! + 1));
      }
    }
    const [, load, quit, hook] = RSPEC_OUTSIDE.exec(line) ?? [];
    const outside = load ?? quit ?? hook;
    if (outside !== undefined) {
      const block = upTo(at, blockEnd(lines, at + 1, (next) => RSPEC_OUTSIDE.test(next) || /^(?:Failures:|Pending: \(|Finished in )/.test(next)));
      const place = block.flatMap((i) => /^# (\.\/\S.*?):\d+(?::in |$)/.exec(lines[i]!)?.[1] ?? [])[0];
      failures.push(named("rspec", hook === undefined ? "" : place ?? "", hook === undefined ? `${outside} does not load` : `error in ${hook}`, firstTwo(lines, hook === undefined ? at + 1 : blockEnd(lines, at, (next) => !next.trim()), block.at(-1)! + 1)));
      add(own, block);
    }
    const [, , file, title] = RSPEC_FAILED.exec(line) ?? [];
    if (file !== undefined) { failures.push(named("rspec", file, title!, messages.get(title!))); own.push(at); }
  }
  return { failures, lines: new Set(own) };
}

const MINITEST_END = /^\d+ (?:runs|tests), \d+ assertions, \d+ failures, \d+ errors, \d+ (?:skips|pendings)\b/;
const MINITEST_HEAD = /^(?:\s*\d+\) )?(?:Failure|Error):\s*$/;
const TEST_UNIT = /^(?:Failure|Error): (.+?\([\w:]+\))(?:: (.*?))?\s*$/;
/** Minitest: "  1) Failure:", then "CartTest#test_adds [test/cart_test.rb:5]:" and the message. Rails leaves the number out. Behind the name
 * of a spec stands its place in the file ("test_0001_adds"), which another spec moves. test-unit: "Failure: test_adds(CartTest): …". */
function minitest(lines: readonly string[]): Listing {
  if (!lines.some((line) => MINITEST_END.test(line))) return { failures: [], lines: new Set() };
  const failures: ListedFailure[] = [], own: number[] = [];
  for (const [at, line] of lines.entries()) {
    const title = MINITEST_HEAD.test(line) ? /^(\S.*?#.+?)(?: \[[^\]]*\])?:\s*$/.exec(lines[at + 1] ?? "")?.[1] : undefined;
    if (title !== undefined) {
      failures.push(named("minitest", "", title.replace(/#test_\d{4}_/, "#"), firstTwo(lines, at + 2, lines.length)));
      add(own, upTo(at, blockEnd(lines, at + 1, (next) => MINITEST_HEAD.test(next) || MINITEST_END.test(next) || /^(?:Finished in |(?:bin\/)?rails test )/.test(next))));
    }
    const [, test, message] = TEST_UNIT.exec(line) ?? [];
    if (test !== undefined && /^={20,}\s*$/.test(lines[at - 1] ?? "")) {
      failures.push(named("test-unit", "", test, message));
      add(own, upTo(at, blockEnd(lines, at + 1, (next) => /^={20,}\s*$/.test(next))));
    }
  }
  return { failures, lines: new Set(own) };
}

const NEVER_ENDED = "it started and never ended";
const XCTEST_END = /^\s*Executed \d+ tests?, with (?:\d+ tests? skipped and )?\d+ failures?\b/;
const XCTEST_CASE = /^Test [Cc]ase '(.+?)' (started|passed|failed|skipped)\b/;
/** "Test Case '-[Tests.Cart testAdds]' failed (0.002 seconds).", and before it "…/Cart.swift:15: error: -[Tests.Cart testAdds] : …". The last
 * word on a test that is run again counts. One that only started brought the whole run down. */
function xctest(lines: readonly string[]): Listing {
  const verdicts = new Map<string, string>(), messages = new Map<string, string>(), own: number[] = [];
  for (const [at, line] of lines.entries()) {
    const [, test, verdict] = XCTEST_CASE.exec(line) ?? [];
    const [, wrong, message] = /^\S.*:\d+: error: (\S.*?) : (.*?)\s*$/.exec(line) ?? [];
    if (test !== undefined) verdicts.set(test, verdict!);
    if (wrong !== undefined && !messages.has(wrong)) messages.set(wrong, message!);
    if (test !== undefined || wrong !== undefined) own.push(at);
  }
  const failures = [...verdicts].filter(([, verdict]) => verdict === "failed" || verdict === "started")
    .map(([test, verdict]) => named("xctest", "", test.replace(/^-\[(\S+) (.+)\]$/, "$1.$2"), verdict === "failed" ? messages.get(test) : NEVER_ENDED));
  return { failures, lines: new Set(failures.length ? own : []) };
}

const SWIFT_END = /^[^\w\s]{1,4}\s+Test run with \d+ tests?\b.* (?:passed|failed) after /;
const SWIFT_START = /^[^\w\s]{1,4}\s+Test run started\.\s*$/;
const SWIFT_TEST = /^[^\w\s]{1,4}\s+Test (?!run |case )("(?:[^"\\]|\\.)*"|.+?)(?: with \d+ test cases?)? (started\.|skipped\b|(?:passed|failed) after )/;
const SWIFT_ISSUE = /^[^\w\s]{1,4}\s+Test (?!run |case )("(?:[^"\\]|\\.)*"|.+?) recorded an issue(?: with \d+ arguments? .*?)?(?: at (.+?):\d+:\d+)?: (.*?)\s*$/;
/** Swift Testing: "✘ Test adds() failed after 0.001 seconds with 1 issue.", and before it "✘ Test adds() recorded an issue at Cart.swift:4:21: …".
 * The sign in front depends on the system. Two suites can each have a test of that name, so its files go with it. */
function swiftTesting(lines: readonly string[]): Listing {
  const failures: ListedFailure[] = [], own: number[] = [];
  let failed: string[] = [], open: string[] = [], issues = new Map<string, { files: Set<string>; message: string }>();
  const close = (ended: boolean): void => {
    const nth = new Map<string, number>();
    for (const name of failed) {
      const { files, message } = issues.get(name) ?? { files: new Set<string>(), message: "" };
      const at = nth.get(name) ?? 0, sorted = [...files].sort();
      nth.set(name, at + 1);
      failures.push(named("swift", sorted[Math.min(at, sorted.length - 1)] ?? "", name, message));
    }
    if (!ended) for (const name of open) failures.push(named("swift", "", name, NEVER_ENDED));
    failed = []; open = []; issues = new Map();
  };
  let running = false;
  for (const [at, line] of lines.entries()) {
    if (SWIFT_START.test(line)) { if (running) close(false); running = true; }
    if (!running) continue;
    const [, name, what] = SWIFT_TEST.exec(line) ?? [];
    if (what === "started.") open.push(name!);
    else if (name !== undefined) {
      const from = open.indexOf(name);
      if (from >= 0) open.splice(from, 1);
      if (what!.startsWith("failed")) failed.push(name);
    }
    const [, wrong, file, message] = SWIFT_ISSUE.exec(line) ?? [];
    if (wrong !== undefined) {
      const known = issues.get(wrong) ?? { files: new Set<string>(), message: message! };
      if (file !== undefined) known.files.add(file);
      issues.set(wrong, known);
    }
    if (/^[^\w\s]{1,4}\s/.test(line)) own.push(at);
    if (SWIFT_END.test(line)) { close(true); running = false; }
  }
  if (running) close(false);
  return { failures, lines: new Set(failures.length ? own : []) };
}

const PHPUNIT_END = /^(?:Tests: \d+, Assertions: \d+|OK \(\d+ tests?, \d+ assertions?\))/;
/** "There was 1 failure:", then "1) Tests\CartTest::testAdds" and the message. A risky test and a warning fail nothing by themselves. */
function phpunit(lines: readonly string[]): Listing {
  if (!lines.some((line) => PHPUNIT_END.test(line))) return { failures: [], lines: new Set() };
  const failures: ListedFailure[] = [], own: number[] = [];
  const title = (line: string): string | undefined => /^\d+\) ([\w\\]+::\S.*?|\S+\.phpt)\s*$/.exec(line)?.[1];
  for (const [at, line] of lines.entries()) {
    if (!/^There (?:was|were) \d+ (?:PHPUnit )?(?:failure|error)s?:\s*$/.test(line)) continue;
    const block = upTo(at, blockEnd(lines, at + 1, (next, i) => PHPUNIT_END.test(next) || /^(?:There (?:was|were) \d+ .*:|(?:FAILURES|ERRORS|WARNINGS)!)\s*$/.test(next) || (next === "--" && !lines[i + 1]?.trim())));
    for (const i of block) {
      const test = title(lines[i]!);
      // A data set without a name has the number of its place, and its values say which one it is.
      if (test !== undefined) failures.push(named("phpunit", "", test.replace(/ with data set #\d+ (?=\(.)/, " with data set "), firstTwo(lines, i + 1, block.at(-1)! + 1)));
    }
    add(own, block);
  }
  return { failures, lines: new Set(own) };
}

const KARMA_END = /^(?:TOTAL: \d+ (?:FAILED|SUCCESS)\b|\S.*: Executed \d+ of \d+\b)/;
const KARMA_TEST = /^(\S.*?) [\d.]+ (\([^()]*\)) (?:(\S.*) FAILED|ERROR)\s*$/;
/** "Chrome Headless 131.0.0.0 (Linux x86_64) Cart adds FAILED", and below it the message behind a tab. The version of the browser is no name. */
function karma(lines: readonly string[]): Listing {
  if (!lines.some((line) => KARMA_END.test(line))) return { failures: [], lines: new Set() };
  const failures: ListedFailure[] = [], own: number[] = [];
  for (const [at, line] of lines.entries()) {
    const [, browser, system, title] = KARMA_TEST.exec(line) ?? [];
    if (browser === undefined) continue;
    const to = blockEnd(lines, at + 1, (next) => !/^(?:\t| {2})/.test(next));
    failures.push(named("karma", `${browser} ${system!.replace(/[\d._]+/g, "#")}`, title ?? "error outside a test", firstTwo(lines, at + 1, to)));
    add(own, upTo(at, to));
  }
  return { failures, lines: new Set(own) };
}

const JASMINE_END = /^\d+ specs?, \d+ failures?\b/;
/** "1) Cart adds", then "  Message:" and "  Stack:". A hook of a suite: "Suite error: Cart". */
function jasmine(lines: readonly string[]): Listing {
  if (!lines.some((line) => JASMINE_END.test(line))) return { failures: [], lines: new Set() };
  const failures: ListedFailure[] = [], own: number[] = [];
  const head = (at: number): boolean => /^\S/.test(lines[at]!) && /^ {2}Message:\s*$/.test(lines[at + 1] ?? "");
  for (const at of lines.keys()) {
    if (!head(at)) continue;
    const to = blockEnd(lines, at + 1, (next, i) => head(i) || JASMINE_END.test(next) || /^Pending:\s*$/.test(next));
    failures.push(named("jasmine", "", lines[at]!.trim().replace(/^\d+\) /, ""), firstTwo(lines, at + 2, to)));
    add(own, upTo(at, to));
  }
  return { failures, lines: new Set(own) };
}

const CUT_SHORT = "ended before its last test";
const GO_PACKAGE = /^(ok|FAIL|\?) *\t(\S+)(?:\t| \[)/;
/** Go names its failed tests ("--- FAIL: TestAdds"), and that is read line by line. But a test that ends the program, as a panic does, or
 * os.Exit without a word, leaves out the ones behind it. Then the plain "FAIL" is missing before "FAIL	demo/cart	0.24s". */
function go(lines: readonly string[]): Listing {
  const failures: ListedFailure[] = [];
  let from = 0;
  for (const [at, line] of lines.entries()) {
    const [, verdict, name] = GO_PACKAGE.exec(line) ?? [];
    if (verdict === undefined) continue;
    const own = lines.slice(from, at);
    if (verdict === "FAIL" && !/\[(?:build|setup) failed\]/.test(line) && !own.some((one) => /^FAIL\s*$/.test(one))) {
      failures.push(named("go", "", `${name} ${CUT_SHORT}`, own.find((one) => /^(?:panic|fatal error): /.test(one))));
    }
    from = at + 1;
  }
  return { failures, lines: new Set() };
}

const CARGO_TARGET = /(?:^|\.\.\. )error: (?:doctest|test|bench) failed, to rerun pass `(.+)`$/;
/** The same for a test program of Cargo: an abort, or an exit of its own. One whose tests only fail ends with 101. */
function cargo(lines: readonly string[]): Listing {
  const failures = lines.flatMap((line, at) => {
    const target = CARGO_TARGET.exec(line)?.[1];
    const cause = target === undefined ? lines.length : blockEnd(lines, at + 1, (next) => !!next.trim());
    const how = /^Caused by:/.test(lines[cause] ?? "") ? /^\s+process didn't exit successfully: .* \(((?:signal|exit (?:status|code)): .*)\)\s*$/.exec(lines[cause + 1] ?? "")?.[1] : undefined;
    return how === undefined || /: 101$/.test(how) ? [] : [named("cargo", "", `${target} ${CUT_SHORT}`, how)];
  });
  return { failures, lines: new Set() };
}
const LINES_END = /^(?:test result: |(?:ok|FAIL) *\t\S+\t)/;

/** `lines` come without colours and without the prefix that a workspace runner puts before each. `since`: 1 for what v2.50.0 read, so that
 * a base that was measured then is compared as it was. */
export const READERS = 2;
export function readListing(lines: readonly string[], since: number = READERS): Listing {
  const first = [jest, mocha, (all: readonly string[]) => bun(all, since > 1), deno, playwright];
  const all = (since > 1 ? [...first, rspec, minitest, xctest, swiftTesting, phpunit, karma, jasmine, go, cargo] : first).map((read) => read(lines));
  return { failures: all.flatMap(({ failures }) => failures), lines: new Set(all.flatMap(({ lines: own }) => [...own])) };
}
export const listedFailures = (lines: readonly string[]): ListedFailure[] => readListing(lines).failures;

/** The last of these runners got to its closing summary. Without one, or with an error behind it that is no listed test's, one ended
 * before it had run the tests: the summary can be the one of an earlier run, as in `mocha test/unit && mocha test/integration`. */
export const ranToTheEnd = (lines: readonly string[]): boolean => {
  const ends = lines.flatMap((line, at) => [JEST_END, MOCHA_COUNT, BUN_END, DENO_END, PLAYWRIGHT_COUNT, RSPEC_END, MINITEST_END, XCTEST_END, SWIFT_END, PHPUNIT_END, KARMA_END, JASMINE_END, LINES_END].some((end) => end.test(line)) ? [at] : []);
  const { lines: listed } = readListing(lines);
  return ends.length > 0 && !lines.some((line, at) => /^No tests? (?:files )?found, exiting with code [1-9]/.test(line) // Jest or Vitest, wherever it stands
    || (at > ends.at(-1)! && !listed.has(at) && /(?:^|\s)(?:\w*Error|Exception)\b|^error: (?!Test failed\s*$|(?:doctest|test|bench) failed, to rerun |\d+ targets? failed:)/.test(line))); // Deno's own last line, and Cargo's
};
