import { shq } from "../adapters/types.js";
import type { GateName } from "../graph/schema.js";
import { gateVerdict } from "../gates/satisfaction.js";
import type { OldTests, TakenOut } from "../gates/old-tests.js";
import type { GateResult } from "../gates/types.js";
import type { Answer, NotRun } from "./verify-answer.js";
import type { Writer } from "./written-by.js";
import { isUnconfiguredProof, UNCONFIGURED_PROOF_TEXT } from "../run/outcome.js";

const DID: Record<OldTests["failed"][number]["now"], string> = { edited: "edited", skipped: "skipped now", gone: "removed or renamed" };
/** What the commit did to tests that were there before. It is told and not judged: the commit can mean it. */
export function oldTestLines(old: OldTests | undefined, out: Omit<TakenOut, "before" | "named"> | undefined, verbose: boolean): string[] {
  const lines: string[] = [], some = <T>(rows: readonly T[]): T[] => verbose ? [...rows] : rows.slice(0, 10);
  const more = (rows: readonly unknown[]): string[] => !verbose && rows.length > 10 ? [`  and ${rows.length - 10} more (--verbose or --json shows them)`] : [];
  if (out?.replaced !== undefined && !out.nothing) lines.push(`Old tests: this change replaced the test command (before: ${out.replaced}). tickmarkr cannot see which tests the new one runs.`);
  if (old?.none) lines.push(`Old tests: this change edits tests, and their old version did not run on the new code: ${old.none}.${old.instead ? ` Use --test ${shq(old.instead)}.` : ""}`);
  if (old?.failed.length) {
    lines.push(`Old tests: ${old.failed.length === 1 ? "one test" : `${old.failed.length} tests`} passed before this change, and ${old.failed.length === 1 ? "its old version fails" : "their old versions fail"} on the new code. The change edited, skipped or removed ${old.failed.length === 1 ? "it" : "them"}. Is that what was asked for?`,
      ...some(old.failed).map(({ file, title, now, said }) => `  ${file} > ${title} (${DID[now]})${said ? `: ${said}` : ""}`), ...more(old.failed));
  }
  if (old?.unread.length) lines.push("Old tests: the old version of these files cannot run on the new code:", ...some(old.unread).map(({ file, said }) => `  ${file}${said ? `: ${said}` : ""}`), ...more(old.unread));
  if (old?.ran && !old.failed.length && !old.unread.length) lines.push(`Old tests: ${old.ran === 1 ? "the test file" : `the ${old.ran} test files`} that this change edits also ${old.ran === 1 ? "passes" : "pass"} on the new code as ${old.ran === 1 ? "it was" : "they were"} before${old.already ? `, except ${old.already === 1 ? "one test that" : `${old.already} tests that`} did not pass before either` : ""}.`);
  if (old?.aside?.length) lines.push("Old tests: the test command does not run these changed test files, so nothing is known about them:", ...some(old.aside).map((file) => `  ${file}`), ...more(old.aside));
  if (out?.unlisted) lines.push("Old tests: this change edits the settings of the tests, and Vitest did not list which files it runs with the old or the new ones.");
  if (out?.edited) lines.push(`Old tests: this change edits ${"files" in out.edited ? `the settings of the tests (${out.edited.files.join(", ")})` : `the test command (before: ${out.edited.before}; now: ${out.edited.now})`}. tickmarkr did not compare which tests run with the old and the new one.`);
  if (out?.files.length) lines.push("Old tests: the test command does not run these files any more, and they are still there:", ...some(out.files).map((file) => `  ${file}`), ...more(out.files));
  return lines;
}

/** Presentation only. A skipped gate can be non-blocking without having passed. */
export function verifySummary(rows: GateResult[], opts: {
  answer: Answer; notRun?: readonly NotRun[]; reviewAsked?: boolean; /** By gates.byShape in the settings. */ switchedOff?: readonly GateName[]; range: string; artifact?: string; recordRefused?: boolean; verbose: boolean; gates: GateName[]; disabledAcceptance: boolean;
  /** Whom the commits name as their writer, and what stays unknown about it. */ writers?: readonly Writer[]; unknownWriter?: string;
  /** What to do first: the installed packages are not those that the project names. */ first?: string;
  oldTests?: OldTests; takenOut?: Omit<TakenOut, "before" | "named">;
  /** The test command ended with 0, and no test ran, or the command hides how they ended: that is no pass. */ noTestRan?: boolean; failureHidden?: boolean;
}): string[] {
  const subject = opts.recordRefused ? "battery" : "verify";
  const lines = [`${subject} ${opts.answer} — ${opts.range} (no merge)`];
  for (const row of rows) {
    const { gate, details, meta } = row;
    const verdict = gateVerdict(row);
    const skipped = verdict === "SKIP", pass = verdict === "PASS";
    const reused = meta?.reused === true;
    const unconfigured = isUnconfiguredProof(meta?.testProof);
    const label = `${verdict} ${gate}`;
    if (gate === "test" && pass && (opts.noTestRan || opts.failureHidden)) lines.push(`SKIP test — ${opts.noTestRan ? "no test ran" : "the command hides how the tests ended"}${opts.verbose ? ` (${details.split("\n")[0]})` : ""}`);
    else if (unconfigured) lines.push(`${label} — ${UNCONFIGURED_PROOF_TEXT}`);
    else if (opts.verbose) lines.push(label, ...details.split("\n").map(line => `  ${line}`));
    else {
      const source = skipped ? "" : reused ? " (reused)" : pass ? " (ran)" : "";
      // Keep findings, execution caveats and every refusal. A reused command's
      // identity belongs in diagnostics, not on the verdict line.
      const show = skipped || !pass || gate === "review" || meta?.infra === true || meta?.ownFiles !== undefined || meta?.judgeIndependent === false
        || (gate === "scope" && details.startsWith("out-of-scope"))
        || /WARNING|forgiven|unreadable|unknown proof|teardown fingerprint/i.test(details);
      lines.push(`${label}${source}${show ? ` — ${details}` : ""}`);
    }
    // An unseated judge can also carry judgeIndependent: false. Do not credit
    // a judgment in that case, or infer independence from the criterion text.
    if (gate === "acceptance") {
      if (meta?.unseated === true) lines.push("Warning: no acceptance judge was seated; there is no judge verdict.");
      else if (meta?.judgeIndependent === false) lines.push("Warning: the acceptance judge was not independent.");
    }
  }
  const omitted = [
    !opts.gates.includes("scope") && "scope (no allowlist)",
    !opts.gates.includes("acceptance") && `acceptance (${opts.disabledAcceptance ? "disabled" : "no criteria"})`,
    !opts.gates.includes("review") && !opts.reviewAsked && "review (disabled)",
    ...(opts.switchedOff ?? []).filter((gate) => !opts.notRun?.some((one) => one.gate === gate)).map((gate) => `${gate} (switched off by gates.byShape in the settings)`),
  ].filter(Boolean);
  const named = opts.writers?.filter(({ maker }) => maker) ?? [];
  if (named.length) lines.push(`Written by ${named.map(({ name }) => name).join(" and ")}, as the commits say, so no model of the same maker reviewed it.`);
  if (opts.unknownWriter) lines.push(`Reviewer: ${opts.unknownWriter}`);
  if (omitted.length) lines.push(`Omitted: ${omitted.join(", ")}`);
  for (const { gate, why } of opts.notRun ?? []) lines.push(`${gate === "old-tests" ? "Open" : "Did not run"}: ${gate} — ${why}`);
  lines.push(...oldTestLines(opts.oldTests, opts.takenOut, opts.verbose));
  const missing = opts.gates.filter(gate => !rows.some(r => r.gate === gate) && !opts.switchedOff?.includes(gate));
  if (missing.length) lines.push(`No result: ${missing.join(", ")}`);
  if (opts.first) lines.push(`Packages: ${opts.first}`);
  if (opts.answer === "RED") lines.push("Next: address the failed check, commit any fixes and rerun verify.");
  if (opts.answer === "INCOMPLETE") lines.push("Nothing failed, but not everything ran, so this commit is not checked yet (exit 3).");
  lines.push(`Details: ${opts.artifact ?? "artifact unavailable"}${opts.verbose ? "" : " (rerun with --verbose for diagnostics)"}`);
  return lines;
}
