import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { gateVerdict } from "../gates/satisfaction.js";
import { hidesFailure, speaksForAll } from "../gates/no-tests.js";
import { runsNothing, type OldTests, type TakenOut } from "../gates/old-tests.js";
import type { GateResult } from "../gates/types.js";
import { GATE_NAMES, type GateName } from "../graph/schema.js";

/** GREEN: each check that was asked for ran on this commit and passed. RED: one failed. INCOMPLETE: none failed, and one did not run. */
export type Answer = "GREEN" | "RED" | "INCOMPLETE";
export const EXIT_CODES: Record<Answer, number> = { GREEN: 0, RED: 2, INCOMPLETE: 3 };
/** A check that did not run, and what a person can do about it. */
export interface NotRun { gate: GateName | "old-tests"; why: string }

/** Nobody was there to judge or review, or nobody gave an answer: this says nothing about the commit. */
export const unseated = (row: GateResult): boolean => row.meta?.unseated === true || row.meta?.noEligibleReviewer === true
  || (row.gate === "review" && row.meta?.noVerdict === true && !(Array.isArray(row.meta.carriedFindings) && row.meta.carriedFindings.length));

export function answerOf(rows: readonly GateResult[], complete: boolean, changed: boolean, notRun: readonly NotRun[]): Answer {
  if (changed || rows.some((row) => gateVerdict(row) === "FAIL" && !unseated(row))) return "RED";
  return complete && !notRun.length ? "GREEN" : "INCOMPLETE";
}

/** v3.1.0: no gate of a run. It is asked for by name, since a commit can rightly change what a test says. */
export const OLD_TESTS = "old-tests";
/** `--require evidence,scope,test` */
export function requiredGates(text: string | undefined): (GateName | typeof OLD_TESTS)[] {
  const names = [...new Set((text ?? "").split(",").map((name) => name.trim()).filter(Boolean))];
  const all: readonly string[] = [...GATE_NAMES, OLD_TESTS], unknown = names.filter((name) => !all.includes(name));
  if (unknown.length || (text !== undefined && !names.length)) throw new Error(`--require ${unknown.join(", ") || "needs a check"}: the checks are ${all.join(", ")}`);
  return names as (GateName | typeof OLD_TESTS)[];
}

/** Nobody has said yet that what the commit did to these tests is right. */
export function oldTestsNotRun(required: boolean, looked: boolean, old: OldTests | undefined, out: Omit<TakenOut, "before" | "named"> | undefined): NotRun[] {
  // As with gates.noTests: the commit does not say for itself what its tests are.
  if (out?.replaced !== undefined && out.nothing) return [{ gate: "test", why: `this change itself replaced the command that runs the tests (before: ${out.replaced}), and the new one runs no test. If that is right, change it on the target branch first, or name the command with --test` }];
  if (!required) return [];
  const why = !looked ? "the old tests did not run" : out?.replaced !== undefined ? `this change replaced the test command (before: ${out.replaced}), and tickmarkr cannot see which tests the new one runs` : old?.none ?? (old?.failed.length ? `${old.failed.length === 1 ? "a test" : `${old.failed.length} tests`} passed as ${old.failed.length === 1 ? "it was" : "they were"} before this change, and ${old.failed.length === 1 ? "fails" : "fail"} on the new code`
    : old?.unread.length ? "the old version of a test file cannot run on the new code" : out?.unlisted ? "Vitest did not list which test files it runs with the old and the new settings" : out?.edited ? "this change edits the command or the settings of the tests, and nobody compared which tests run with the old and the new ones" : out?.files.length ? "the test command does not run every test file that it ran before" : undefined);
  return why === undefined ? [] : [{ gate: OLD_TESTS, why: `it is required, and ${why}. A person has to look at that` }];
}

/** v3.1.1: the test command ended with 0, and no test ran. The file list of Vitest refuses that by itself; other runners say it in their output. */
export function ranNoTest(rows: readonly GateResult[], command: string | undefined, cwd: string): NotRun[] {
  const row = rows.find((one) => one.gate === "test" && gateVerdict(one) === "PASS");
  if (!row || command === undefined) return [];
  const none = row.meta?.noTests as { said: string; times: number } | undefined;
  if (none ? !speaksForAll(command, cwd, none.times) : !runsNothing(command, cwd)) return [];
  return [{ gate: "test", why: `the test command ended with 0, and no test ran${none ? ` (it says: ${none.said})` : ": it only prints a text"}. If this project has no tests, take that command away and set gates.noTests: true in .tickmarkr/config.yaml, both on the target branch` }];
}

/** v3.1.2: the test command ended with 0, and a runner in it said that tests failed. Tests can print such a line themselves, so only a
 * command that can hide a failure is asked: `node --test | tee log`, `jest || true`. */
export function hidFailure(rows: readonly GateResult[], command: string | undefined, cwd: string): NotRun[] {
  const { saidFailed, cannotFail } = rows.find((one) => one.gate === "test" && gateVerdict(one) === "PASS")?.meta ?? {}, failed = saidFailed as { said: string; last: boolean } | undefined;
  if (command === undefined || (cannotFail !== true && !(failed && hidesFailure(command, cwd, failed.last)))) return [];
  return [{ gate: "test", why: `the test command ended with 0, and ${cannotFail === true ? "it does so whatever the tests do. tickmarkr cannot read in its output how they ended" : `its output says that tests failed (${failed!.said})`}. With \`|\`, \`;\` or \`||\` in a command, a later part decides how it ends. Name one that ends as the tests do, with --test or in the settings` }];
}

/** A required check has to pass by itself: an old failure that is forgiven, or a command that is not there, is not enough. */
export function requiredButNotRun(required: readonly GateName[], rows: readonly GateResult[], switchedOff: readonly GateName[] = []): NotRun[] {
  return required.flatMap((gate) => {
    const row = rows.find((one) => one.gate === gate);
    if (!row) return [{ gate, why: switchedOff.includes(gate) ? "it is required, and the settings switch it off (gates.byShape)" : "it is required, and it was not asked for or did not run" }];
    if (gateVerdict(row) === "SKIP") return [{ gate, why: `it is required, and it did not run: ${row.details.split("\n")[0]}` }];
    const end = row.evidenceReceipt?.termination;
    if (gateVerdict(row) === "PASS" && ["build", "test", "lint"].includes(gate) && !(end?.kind === "exit" && end.exitCode === 0)) {
      return [{ gate, why: "it is required, and its command did not end with 0: only its old failures were forgiven" }];
    }
    return [];
  });
}

/** What people run here. It is only said, never run: a wrong guess that fails before and after the change would look like an old failure. */
const USUAL: readonly [file: RegExp, command: string][] = [
  [/^(?:pytest\.ini|pyproject\.toml|tox\.ini|setup\.py|setup\.cfg|requirements.*\.txt)$/, "pytest"], [/^go\.mod$/, "go test ./..."], [/^Cargo\.toml$/, "cargo test"],
  [/^deno\.jsonc?$/, "deno test"], [/^mix\.exs$/, "mix test"], [/^pom\.xml$/, "mvn test"], [/^gradlew$/, "./gradlew test"], [/\.(?:sln|csproj)$/, "dotnet test"],
  [/^Package\.swift$/, "swift test"], [/^phpunit\.xml(?:\.dist)?$/, "vendor/bin/phpunit"], [/^\.rspec$/, "bundle exec rspec"], [/^Rakefile$/, "bundle exec rake test"],
];
export function usualTestCommand(cwd: string): string | undefined {
  const files = readdirSync(cwd);
  if (files.includes("Makefile") && /^(?:check|test)\s*:/m.test(readFileSync(join(cwd, "Makefile"), "utf8"))) return /^test\s*:/m.test(readFileSync(join(cwd, "Makefile"), "utf8")) ? "make test" : "make check";
  return USUAL.find(([file]) => files.some((name) => file.test(name)))?.[1];
}
type Git = (cwd: string, args: readonly string[]) => { status: number | null; stdout: string };
/** A commit does not decide that there is nothing to run. It could take the tests away, and say so in the same step. */
export function declaredByThisChange(cwd: string, mergeBase: string, git: Git): NotRun[] {
  // The settings of this folder, which can be a package of a larger repository, or else those of the whole.
  const says = (commit: string): boolean => {
    const file = ["./", ""].map((at) => git(cwd, ["show", `${commit}:${at}.tickmarkr/config.yaml`])).find(({ status }) => status === 0);
    if (!file) return false;
    try { return (parse(file.stdout, { merge: true }) as { gates?: { noTests?: unknown } } | null)?.gates?.noTests === true; } catch { return false; }
  };
  return says("HEAD") && !says(mergeBase) ? [{ gate: "test", why: "this change itself says that the project has no tests (gates.noTests in .tickmarkr/config.yaml). If that is so, say it on the target branch first" }] : [];
}
export function noTestRan(cwd: string): NotRun {
  const usual = usualTestCommand(cwd), placeholder = existsSync(join(cwd, "package.json")) && /no test specified/.test(readFileSync(join(cwd, "package.json"), "utf8"));
  return { gate: "test", why: `${placeholder ? "the test script in package.json is the empty one of npm" : "this project names no test command"}, so nothing ran this code. `
    + `${usual ? `Its tests may run with: tickmarkr verify --test '${usual}'` : "Name one with --test '<command>'"}. To keep it, set gates.test in .tickmarkr/config.yaml, or gates.noTests: true if there are no tests` };
}
