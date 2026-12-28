/**
 * v2.50.0: the failed tests that Jest, Mocha, Bun, Deno and Playwright list by name, each in a form of its own. The gate that
 * compares a run with the project's earlier failures knew only lines such as "FAIL <file>" and "Error: …". So where a test had
 * failed before, a newly broken one in the same file (Jest), or in any file (the others), was taken for the old one and passed.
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
const upTo = (from: number, to: number): number[] => Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
/** The first line from `from` on that `ends` the block, or the end of the output. */
const blockEnd = (lines: readonly string[], from: number, ends: (line: string, at: number) => boolean): number => {
  const at = lines.findIndex((line, i) => i >= from && ends(line, i));
  return at < 0 ? lines.length : at;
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
      own.push(head.at, ...upTo(at, Math.min(to, blockEnd(lines, body, (line) => !/^(?: {4}|\s*$)/.test(line)))));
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
    own.push(...once.own, ...twice.own);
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
    own.push(...upTo(from, blockEnd(lines, at + 1, (line) => !/^(?: {2}|\s*$)/.test(line) || MOCHA_TITLE.test(line))));
  }
  return { failures, lines: new Set(own) };
}

const BUN_END = /^Ran \d+ tests? across \d+ files?\./;
const BUN_FILE = /^(\S.*\.[cm]?[jt]sx?):\s*$/;
/** "a.test.ts:" before the output of each file, and "(fail) suite > title [1.40ms]" behind the message of each test. */
function bun(lines: readonly string[]): Listing {
  if (!lines.some((line) => BUN_END.test(line))) return { failures: [], lines: new Set() };
  const failures: ListedFailure[] = [], own: number[] = [];
  let file = "";
  let from = 0;
  for (const [at, line] of lines.entries()) {
    if (/^\s*\d+ tests? failed:\s*$/.test(line) && failures.length) { // the same ones once more
      own.push(...upTo(at, lines.length).filter((i) => /^\(fail\) /.test(lines[i]!)));
      break;
    }
    const head = BUN_FILE.exec(line)?.[1];
    file = head ?? file;
    const title = /^\(fail\) (\S.*?)\s*$/.exec(line)?.[1];
    if (title !== undefined) {
      const messages = lines.slice(from, at).flatMap((said) => /^error: (.+?)\s*$/.exec(said)?.[1] ?? []);
      failures.push(named("bun", file, title.replace(TIME, ""), messages.at(-1)));
      own.push(...upTo(from, at + 1));
    }
    // An error outside a test stands between two rules, and is nobody's message.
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
    if (failure && ids.has(failure.id)) own.push(...upTo(at, blockEnd(lines, at + 1, (next) => !/^(?: {4}|\s*$)/.test(next))));
  }
  return { failures, lines: new Set(own) };
}

/** `lines` come without colours and without the prefix that a workspace runner puts before each. */
export function readListing(lines: readonly string[]): Listing {
  const all = [jest, mocha, bun, deno, playwright].map((read) => read(lines));
  return { failures: all.flatMap(({ failures }) => failures), lines: new Set(all.flatMap(({ lines: own }) => [...own])) };
}
export const listedFailures = (lines: readonly string[]): ListedFailure[] => readListing(lines).failures;

/** The last of these runners got to its closing summary. Without one, or with an error behind it that is no listed test's, one ended
 * before it had run the tests: the summary can be the one of an earlier run, as in `mocha test/unit && mocha test/integration`. */
export const ranToTheEnd = (lines: readonly string[]): boolean => {
  const ends = lines.flatMap((line, at) => [JEST_END, MOCHA_COUNT, BUN_END, DENO_END, PLAYWRIGHT_COUNT].some((end) => end.test(line)) ? [at] : []);
  const { lines: listed } = readListing(lines);
  return ends.length > 0 && !lines.some((line, at) => /^No tests? (?:files )?found, exiting with code [1-9]/.test(line) // Jest or Vitest, wherever it stands
    || (at > ends.at(-1)! && !listed.has(at) && /(?:^|\s)(?:\w*Error|Exception)\b|^error: (?!Test failed\s*$)/.test(line))); // Deno's own last line
};
