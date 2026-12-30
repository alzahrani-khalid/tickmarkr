import { createHash } from "node:crypto";

/**
 * v2.59.0: what a command prints that failed in no form a reader here knows. It can be laid beside what the same command printed at the
 * base: a finding, or a line about a failure, that was not there is a new failure, or may be one. Before, such output was taken for the
 * old failure whatever it said.
 */
export interface UnreadOutput {
  /** One digest for each finding of a linter, with its file, and for each line that speaks of a failure. The lines themselves can hold anything. */
  lines: string[];
  /** The warnings. They fail a command only where nothing else does, as ESLint's `--max-warnings`. */
  warned?: string[];
  /** The numbers in "2 failed" and "Failures: 2", all of a package together under its name, and apart where the line says of what: "api: 2 failed". */
  counts: Record<string, number>;
  /** A command that runs tests. Any other one gives its findings line by line, and seldom calls them failures. */
  tests?: true;
  /** A linter's. In `eslint . && prettier --check .` one of the two is known here and the other is not, so this counts beside what is read. */
  beside?: true;
  /** More than is kept, so nothing can be laid beside it. */
  many?: true;
  /** Biome shows the first 20 findings. Which ones these are changes with each repair, so only their number is compared. */
  partial?: true;
}
/** A line without its colours, and the package that a workspace runner puts before it. `known`: a failure in a form that is known.
 * `read`: and another reader has it. */
export interface OutputLine { label: string; content: string; known?: boolean; read?: boolean }
/** `place`: it names a file. */
interface Told { id: string; line: OutputLine; place: boolean }
interface Reading { said: Told[]; warned: Told[]; counts: Map<string, { failures: number; lines: OutputLine[] }>; errors: boolean; partial: boolean }

const MOST = 20_000, LONGEST = 1_000;
/** What a package manager says around the command (npm names a new log file each time), and what is being built or fetched, which depends
 * on what an earlier run left behind. */
const WRAPPER = /^\s*(?:npm (?:error|ERR!|notice|warn)|> \S+@\d\S* |\$ |ELIFECYCLE\b|error: script "|error Command failed with exit code|info Visit https:|(?:Compiling|Checking|Download(?:ing|ed)|Installing|Fetching|Fresh|Updating|Adding|Locking|Resolving) )/;
export const notTheWrapper = (output: readonly OutputLine[]): OutputLine[] => output.filter(({ content }) => !WRAPPER.test(content));

const WORDS = /\b(?:too many warnings|fail(?:s|ed|ures?|ing)?|errors?|panic(?:ked)?|fatal|assert(?:ion)?|expected|crash(?:ed)?|not ok|abort(?:ed)?)\b|[✘✗✖×❌]/i;
const speaks = (line: string): boolean => WORDS.test(line) || /\w(?:Error|Exception|Failure)\b/.test(line);
/** "ok 3 - reads an error", "✓ reads an error (3 ms)", "test_reads_an_error ... ok", "reads an error PASSED [ 50%]". */
const passes = (line: string): boolean => /^(?:\[?(?:ok|pass(?:ed)?|success)\b|[✓✔√])/i.test(line.trimStart()) || /(?:(?<!\.)\.{2,} ?ok|[✓✔√]|\bPASSED(?: +\[[^\]]*\])?)$/.test(line.trimEnd());
/** A line of the code itself, with its number or a mark under it, changes with every edit nearby. */
/** What a frame draws, what GitHub reads, what Gradle did not do again, and how long Maven took: these change from run to run. */
const FRAME = /^> Task \S+(?: (?:UP-TO-DATE|FROM-CACHE|NO-SOURCE|SKIPPED))?\s*$|^\d+ actionable tasks?: |^Configuration cache entry |^\[INFO\] (?:Total time|Finished at|-+$)|^\s*(?:> *)?(?:\d+\s+)*(?:\d+\s*)?[|│┃╎]|^\s*[\^~‾─━╰╭┬╯·]+(?:\s|$)|^\s*:::/;
/** Its words change with the sum in it: "generated 2 warnings", "Code style issues found in the above file". Karma says how far it is. */
const SUM = /\bgenerated \d+ (?:\w+ )?warnings?\b|\bdue to (?:\d+ )?previous errors?\b|^\[(?:warn|error)\] Code style issues found\b|^FOUND \d+ ERRORS?\b|^Found \d+ errors? in (?:the same file\b|\S+:\d+\s*$)|^\s+\d+ {2}\S+:\d+$|\bExecuted \d+ of \d+\b/;
const COUNT = /\b(\d+)\s+(?:\w+\s+)?(?:fail(?:ed|ures?|ing)?|errors?)\b|\b(?:fail(?:ed|ures)|errors)\s*[:=]\s*(\d+)\b|\b(\d+) files? would be reformatted\b/gi;
const counted = (line: string): number[] => [...line.matchAll(COUNT)].map(([, before, behind, files]) => Number(before ?? behind ?? files));
/** The words of a sum that says of nothing in particular: "Tests: 2 failed, 3 passed, 5 total", "Found 1 error in 1 file". */
const OF_ALL = new RegExp(`^(?:${["a", "all", "already", "and", "assertions?", "auto\\w*", "be", "checked", "checks?", "could", "detected", "done", "duration", "elapsed", "errors?", "errored", "examples?", "expectations?",
  "fail(?:s|ed|ures?|ing)?", "files?", "finished", "fix(?:able|ed)?", "formatted", "found", "ignored", "in", "incomplete", "inspected", "issues?", "left", "modules?", "ms", "of", "offenses?", "ok", "options?", "outside", "occurred",
  "pass(?:ed|ing|es)?", "pending", "potentially", "problems?", "ran", "reformatted", "result", "risky", "run", "runs", "s", "scenarios?", "sec(?:ond)?s?", "skip(?:s|ped)?", "snapshots?", "source", "specs?", "steps?",
  "succe\\w+", "suites?", "tests?", "the", "there", "time", "todo", "took", "total", "unchanged", "warnings?", "was", "were", "with", "would"].join("|")})$`, "i");
const ofAll = (line: string): boolean => !/\b(?:step|test|case|check|spec|example|scenario) \d+\b/i.test(line) && (line.match(/\p{L}+/gu) ?? []).every((word) => OF_ALL.test(word));

/** Next.js has files such as "app/[id]/page.tsx" and "app/(shop)/page.tsx". */
const FILE = String.raw`[^\s:([][^\s:]*?(?:[\w\])]\.\w+|\b(?:Docker|Container|Make|Jenkins|Gem|Rake)file)|\w\.\w+|(?:Docker|Container|Make|Jenkins|Gem|Rake)file`;
/** "a.py:3:1: E501 …", "Diff in src/lib.rs:3", "  --> a.py:1:7", "  ╭─[a.js:4:3]". */
const PLACE = new RegExp(String.raw`(?:^|[\s([])(${FILE}):\d+(?::\d+)?\b`), ARROW = /^\s*(?:-->|╭─\[|,-\[)\s*(\S.*?):\d+(?::\d+)?\]?\s*$/;
/** A file and no more. RuboCop's "C..W.C" is how far it is. */
const ALONE = new RegExp(String.raw`^\s*(?![.A-Z]+\s*$)(?:${FILE})\s*$`);
/** Prettier's "[warn] a.ts", Black's "would reformat a.py", Ruff's "Would reformat: a.py", an older `cargo fmt`'s "Diff in a.rs at line 3:". */
const FORMATS = /^\s*\[warn\] \S|\bwould (?:be )?reformat|^Diff in \S/i;
/** Biome gives the file, with the place where there is one, and a bar as long as the line has room. The finding stands below, behind a sign. */
const BAR = /^(\S.*?)(?::\d+(?::\d+)?)? +(\S+)(?: +FIXABLE)? +[━─]{2,}\s*$/, SIGN = /^\s*(?:([×✖✘])|[!⚠ℹi]) \S/;
/** ESLint and Stylelint name a file, and below it one finding a line. */
const ROW = /^\s+\d+:\d+\s+(\S.*)$/;
/** So do PHP_CodeSniffer, PHPStan and ShellCheck, each in its own way. All three fail for a warning too. */
const TABLES = [[/^FILE: (\S.*)$/, /^\s*\d+\s*\|\s*((?:ERROR|WARNING)\s*\|.*)$/], [/^\s+Line\s{2,}(\S.*)$/, /^\s+\d+\s{2,}(\S.*)$/], [/^In (\S.*) line \d+:$/, /\b(SC\d{4} \(\w+\):.*)$/]] as const;
/** Said of a finding where its weight stands: at the start, or behind the place. */
const WARNING = /^\s*(?:\S+:\d+(?::\d+)?:?\s+(?:- )?)?(?:warning\b|[⚠!ℹi] )/i, ASIDE = /^\s*(?:\S+:\d+(?::\d+)?:?\s+(?:- )?)?(?:= )?(?:note|help)\b/i;

/** pnpm starts the script of a package with "packages/api lint$ eslint ." and puts "packages/api lint: " before each of its lines. */
export function relabelled(output: readonly OutputLine[]): OutputLine[] {
  const heads = new Set(output.flatMap(({ label, content }) => label ? [] : /^(\S+ [\w:.-]+)\$ /.exec(content)?.[1] ?? []));
  return output.map((line) => {
    const head = heads.size && !line.label ? /^(\S+ [\w:.-]+): ?/.exec(line.content) : null;
    const { label, content } = head && heads.has(head[1]!) ? { label: head[1]!, content: line.content.slice(head[0].length) } : line;
    return { label, content };
  });
}

/** What the lines of one package say, each finding with its file. `at`: the lines that make it. */
function linted(own: readonly OutputLine[], tell: (weight: "error" | "warning" | "said", line: OutputLine, text: string, file: string | undefined, at: number[]) => void): void {
  const text = own.map(({ content }) => content), used = new Set<number>();
  const finding = (at: number, words: string, file: string, warning: boolean, lines = [at]): void => tell(warning ? "warning" : "error", { ...own[at]!, content: file && !words.includes(file) ? `${file}: ${words.trim()}` : words }, words, file, lines);
  // Ruff, Clippy and Oxlint give the place below the finding: "F821 Undefined name `x`", then " --> a.py:1:7".
  text.forEach((line, at) => {
    const file = ARROW.exec(line)?.[1];
    if (file === undefined) return;
    let head = at - 1;
    while (head >= 0 && at - head < 12 && FRAME.test(text[head]!)) head--;
    used.add(at);
    const words = text[head]?.trim() ? text[head]! : "";
    if (words) used.add(head);
    if (!ASIDE.test(words)) finding(at, words, file, WARNING.test(words), words ? [head, at] : [at]);
  });
  let file = "", from = 0, table: RegExp | undefined;
  text.forEach((line, at) => {
    if (used.has(at) || !line.trim()) return;
    const head = TABLES.find(([start]) => start.test(line)), row = ROW.exec(line)?.[1], other = table?.exec(line)?.[1];
    if (head) { file = head[0].exec(line)![1]!; table = head[1]; from = at; return; }
    if (/^\S/.test(line) && ROW.test(text[at + 1] ?? "")) { file = line; from = at; return; }
    if (own[at]!.read) return;
    if (row !== undefined) return finding(at, row, file, WARNING.test(row), [from, at]);
    if (other !== undefined) return finding(at, other, file, false, [from, at]);
    if (FRAME.test(line) || ASIDE.test(line) || SUM.test(line)) return;
    const [, barred, rule] = BAR.exec(line) ?? [];
    if (barred !== undefined) {
      let next = at + 1;
      while (next < text.length && !text[next]!.trim()) next++;
      const sign = SIGN.exec(text[next] ?? "");
      if (sign) used.add(next);
      return finding(at, `${rule} ${sign ? text[next]!.trim() : ""}`, barred, sign !== null && sign[1] === undefined, sign ? [at, next] : [at]);
    }
    const place = PLACE.exec(line)?.[1];
    if (place !== undefined) return finding(at, line, place, WARNING.test(line));
    if (FORMATS.test(line) || ALONE.test(line)) return finding(at, line, line.trim(), false);
    if (/^\s*[\^~][\^~\s]*$/.test(text[at + 1] ?? "")) return; // the code, with a mark below it
    if (WARNING.test(line)) return tell("warning", own[at]!, line, undefined, [at]);
    if (speaks(line)) tell("said", own[at]!, line, undefined, [at]);
  });
}
/** Of each thing that the lines say: the lines that make it, and the file it is about. */
export function findingsIn(own: readonly OutputLine[]): { at: number[]; file?: string }[] {
  const found: { at: number[]; file?: string }[] = [];
  linted(own, (_weight, _line, _text, file, at) => found.push({ at, ...(file ? { file } : {}) }));
  return found;
}
/** A test runner often puts the name of the test up to two lines before the word about its failure, or behind it. */
function tested(own: readonly OutputLine[], tell: (weight: "said", line: OutputLine, text: string) => void): void {
  // Vitest, pytest and others behind the prefix of pnpm: their own lines name each failed test.
  if (own.some(({ known }) => known)) return own.forEach((line) => { if (line.known && line.content) tell("said", line, line.content); });
  const text = own.map(({ content }) => content), plain = text.map((line) => FRAME.test(line) || SUM.test(line) || passes(line) || counted(line).length > 0), told = new Set<number>();
  text.forEach((line, at) => {
    if (plain[at] || !speaks(line)) return;
    told.add(at);
    for (const step of [-1, 1]) for (let i = at + step; Math.abs(i - at) <= 2 && text[i]?.trim(); i += step) if (!plain[i]) told.add(i);
  });
  for (const at of [...told].sort((a, b) => a - b)) tell("said", own[at]!, text[at]!);
}

function reading(all: readonly OutputLine[], same: (line: string) => string, tests: boolean): Reading {
  const streams = new Map<string, OutputLine[]>(), found: Reading = { said: [], warned: [], counts: new Map(), errors: false, partial: !tests && all.some(({ content }) => /^\s*Diagnostics not shown: \d+/.test(content)) };
  for (const one of all) {
    const line = { ...one, content: one.content.slice(0, LONGEST).trimEnd() };
    if (line.read) found.errors = true;
    if (tests && line.read) continue;
    // "  1:3  error  …" and PHPStan's "  12     Failed to …" are findings with the number of their line.
    const failures = (tests ? passes(line.content) : /^\s+\d+(?::\d+)?\s{2,}\S/.test(line.content)) ? [] : counted(line.content);
    if (failures.length && !line.read && !SUM.test(line.content) && !PLACE.test(line.content)) {
      const form = ofAll(line.content) ? line.label : digest(line.label, same(line.content).replace(/\d+/g, "#")), sum = found.counts.get(form) ?? { failures: 0, lines: [] };
      found.counts.set(form, { failures: failures.reduce((a, b) => a + b, sum.failures), lines: [...sum.lines.slice(-20), one] });
      line.content = "";
    }
    const stream = streams.get(line.label);
    if (stream) stream.push(line); else streams.set(line.label, [line]);
  }
  const tell = (weight: "error" | "warning" | "said", line: OutputLine, text: string, file?: string): void => {
    if (weight === "error") found.errors = true;
    (weight === "warning" ? found.warned : found.said).push({ id: digest(line.label, same(file ?? ""), same(text)), line, place: file !== undefined });
  };
  for (const own of streams.values()) (tests ? tested : linted)(own, tell);
  return found;
}
const digest = (...parts: string[]): string => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 16);

/** `same` leaves out of a line what differs from run to run: times, the numbers of lines and temporary folders. */
export function unreadOutput(all: readonly OutputLine[], same: (line: string) => string, kind: "tests" | "lint" | "other"): UnreadOutput {
  const { said, warned, counts, partial } = reading(all, same, kind === "tests"), many = said.length + warned.length > MOST, ids = (told: Told[]): string[] => many ? [] : told.map(({ id }) => id).sort();
  return { lines: ids(said), ...(warned.length && !many ? { warned: ids(warned) } : {}), counts: Object.fromEntries([...counts].slice(0, MOST).map(([form, { failures }]) => [form, failures])),
    ...(kind === "tests" ? { tests: true } : {}), ...(kind === "lint" ? { beside: true } : {}), ...(many ? { many } : {}), ...(partial ? { partial } : {}) };
}

/** What the output says of failures beyond what it said at the base, whether it says anything of them, and whether that names a file. */
export function saidAnew(base: UnreadOutput, all: readonly OutputLine[], same: (line: string) => string): { fresh: OutputLine[]; told: boolean; places: boolean } {
  if (base.many) return { fresh: [], told: true, places: false };
  const { said: everything, warned, counts, errors, partial } = reading(all, same, base.tests === true);
  // ESLint says so where its warnings are all that is left, and beside an error where they are one more reason to fail.
  const said = errors ? everything : everything.filter(({ line }) => !/\btoo many warnings\b/.test(line.content));
  const beyond = (told: readonly Told[], before: readonly string[]): OutputLine[] => {
    const left = new Map<string, number>();
    for (const id of before) left.set(id, (left.get(id) ?? 0) + 1);
    return told.filter(({ id }) => { const times = left.get(id) ?? 0; left.set(id, times - 1); return times <= 0; }).map(({ line }) => line);
  };
  // Beside an error a warning is none. Where only warnings are left, they are what failed.
  const causes = errors ? said : [...said, ...warned];
  // A linter's sum says it in other words each time, and its findings are told one by one.
  const places = causes.some(({ place }) => place), more = !base.tests && places && !partial && !base.partial ? [] : [...counts].flatMap(([form, { failures, lines }]) => failures > (base.counts[form] ?? 0) ? lines : []);
  if (base.partial) return { fresh: more, told: true, places: false };
  return { fresh: [...beyond(said, base.lines), ...(errors ? [] : beyond(warned, base.warned ?? [])), ...more], told: causes.length > 0, places };
}
