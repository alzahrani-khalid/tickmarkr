import { randomBytes } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { shq } from "../adapters/types.js";
import type { ShResult } from "../run/git.js";
import { isVitestTestCommand, manifestChildEnv, mayStartSeveral, readTestReport, singleForkRetryCommand, toManifestPath, type TestReport } from "./test-manifest.js";
import { testReporterSource } from "./test-reporter.js";

// npm/yarn/pnpm/npx script wrappers need `--` to forward -t to the underlying vitest/jest runner; a bare
// runner (vitest/jest) takes -t directly. -t is the shared testNamePattern shorthand both honor.
// OBS-62: vitest -t treats the name as a regex — escape metachars so a verbatim-titled test matches.
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// The forwarding separator, decided on shell WORDS — the test gate's tokenizer (test-manifest.ts shellTokens/words,
// unexported) beside its unquoting — never on the raw text: behind any `NAME=value` assignments (whose value, even
// ` -- `, is not a word of the command), an npm manager word, bare, quoted or escaped, gets ONE `--` unless a later
// word already is `--` (bare, quoted or escaped). npx, pnpm, yarn and a direct runner forward their arguments as they
// are. Both runners' branches append through it; the Vitest branch asks the gate's parser only whether the reporter
// can be forwarded at all (V5), since that parser's own separator reads the raw text.
const SHELL_TOKEN = /(?:[^\s'"\\&|;<>]+|'[^']*'|"(?:\\.|[^"\\])*"|\\.)+|[&|;<>]+/g;
const unquoted = (token: string): string => token.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g,
  (_all, single, double, escaped) => single ?? (double !== undefined ? double.replace(/\\(["\\$`])/g, "$1") : escaped));
export function npmForwarded(testCmd: string): string {
  const raw = testCmd.match(SHELL_TOKEN) ?? [];
  let manager = 0;
  while (/^[A-Za-z_]\w*=/.test(raw[manager] ?? "")) manager++;
  const argv = raw.slice(manager).map(unquoted);
  return argv[0] === "npm" && !argv.includes("--") ? `${testCmd} --` : testCmd;
}

/** The suite file's path inside the worktree, or undefined when it is absent, outside or not a regular file. */
export function regularLanding(worktree: string, landing: string): string | undefined {
  const path = resolve(worktree, landing);
  const within = relative(worktree, path);
  try { return !within.startsWith("..") && !isAbsolute(within) && lstatSync(path).isFile() ? within : undefined; }
  catch { return undefined; }
}

/** Modules other than `key` that ran a test body. A module completed more than once (one path in several projects)
 * keeps only its LAST counters, so its record cannot show that no earlier completion ran one: it counts as run. */
export function bodiesElsewhere(report: TestReport, key: string): string[] {
  const repeated = new Set(report.duplicateCompletions ?? []);
  return [...new Set([...Object.keys(report.started), ...Object.keys(report.completed)])].filter((file) => {
    const t = report.completed[file]?.tests;
    return file !== key && (repeated.has(file) || !t || t.passed + t.failed > 0);
  }).sort();
}

export type OracleRunner = (command: string, env: NodeJS.ProcessEnv) => Promise<ShResult>;
export type SharedLaunch =
  /** These titles are proved by this launch; every other one still has to run alone. */
  | { passed: ReadonlySet<string> }
  /** Processes of this launch could not be proved gone, so nothing may start after it. */
  | { blocked: ShResult };

/** Linux refuses one argument over 128 KiB, quoting included; a longer pattern is split into several launches. */
const PATTERN_BYTES = 32_768;

/** A run of this one file that says it ended well and holds no failure. The reporter stops any other selection before a
 * test of it can act, so nothing another file leaves behind reaches the titles that then run alone. A file that several
 * projects run is refused too: it keeps one record, which cannot show that each of them finished. */
function wholeGreenRun(report: TestReport, nonce: string, file: string): boolean {
  const { certificate: end, requested, completed } = report;
  return report.nonce === nonce && end?.exitCode === 0 && !end.errors && !end.suiteErrors && !end.diagnostics?.length
    && !report.duplicateCompletions?.length && completed[file] !== undefined
    && [requested, Object.keys(report.started), Object.keys(completed)].every((files) => files.length === 1 && files[0] === file)
    && Object.values(completed).every((module) => module.status !== "failed" && !module.tests?.failed && !module.failures?.length);
}

/** The single-title filter's rule, held at real boundaries: the title is the test's own name, or ends with it from some enclosing suite on. */
const carriesTitle = (path: unknown, title: string): boolean =>
  Array.isArray(path) && path.every((name) => typeof name === "string") && path.some((_, from) => path.slice(from).join(" ") === title);

/**
 * ORACLE-BATCH: run several named tests of one suite file in one launch of the runner. It can only ever prove passes. A
 * title passes on evidence for that exact title: this launch's nonce, a whole run of this file alone without a failure,
 * and a passing body of that name. A launch that is red, interrupted, incomplete or without
 * evidence decides nothing: its titles run alone, as they always did, and that result stands. Titles that name no file
 * are never shared: their launch uses the repository's own reporters, and this one has to replace them.
 *
 * NAMED RESIDUAL: the titles of one launch are judged together. One that needs another before it, or a limit the runner
 * applies to a whole launch, such as a coverage threshold, can pass here and fail alone. What a launch that decided
 * nothing left in the checkout stays there for the ones that follow. The full test gate also judges them together, so
 * nothing merges on less than it did.
 */
export async function runSharedOracles(
  testCmd: string, titles: readonly string[], landing: string, worktree: string, run: OracleRunner,
): Promise<SharedLaunch> {
  const passed = new Set<string>();
  const unique = [...new Set(titles)];
  const within = regularLanding(worktree, landing);
  if (unique.length < 2 || within === undefined || !isVitestTestCommand(testCmd, worktree)) return { passed };
  // Another package's tests would run between this file's, whatever its reporter says.
  if (mayStartSeveral(testCmd, worktree)) return { passed };
  // The test gate's own parser refuses a script body an appended --reporter cannot be forwarded to.
  try { singleForkRetryCommand(testCmd, worktree, [], []); } catch { return { passed }; }
  const key = toManifestPath(within, worktree);
  const groups: string[][] = [[]];
  let bytes = 0;
  for (const title of unique) {
    const size = Buffer.byteLength(shq(escapeRegExp(title))) + 1;
    if (bytes + size > PATTERN_BYTES && groups.at(-1)!.length) { groups.push([]); bytes = 0; }
    groups.at(-1)!.push(title);
    bytes += size;
  }
  for (const group of groups.filter((g) => g.length > 1)) {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-oracle-"));
    try {
      const nonce = randomBytes(16).toString("hex");
      const reporterPath = join(dir, `test-reporter-${nonce}.mjs`);
      const reportPath = join(dir, `test-report-${nonce}.json`);
      // Bound to this launch in its own source, so no test it runs, and no runner such a test starts, inherits the sink.
      writeFileSync(reporterPath, testReporterSource({ path: reportPath, nonce, titles: true, only: join(realpathSync(worktree), key) }));
      const filter = `-t ${shq(`(^| )(?:${group.map(escapeRegExp).join("|")})$`)} --reporter=${shq(reporterPath)} --outputFile=${shq(reportPath)}`;
      const r = await run(`${npmForwarded(testCmd)} ${shq(landing)} ${filter}`, manifestChildEnv(worktree));
      if (r.oracleCleanup) return { blocked: r };
      if (r.cancelled) return { passed };
      if (r.code !== 0 || r.timedOut || r.signalExit) continue;
      const report = readTestReport(reportPath);
      if (!report || !wholeGreenRun(report, nonce, key)) continue;
      const { status, tests, passedTitles: names } = report.completed[key] ?? {};
      if (status !== "passed" || !Array.isArray(names) || !names.length || names.length !== tests?.passed) continue;
      for (const title of group) if (names.some((path) => carriesTitle(path, title))) passed.add(title);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { passed };
}
