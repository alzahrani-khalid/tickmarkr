import { availableParallelism } from "node:os";
import { filesGlob } from "../graph/files-glob.js";
import type { Task } from "../graph/schema.js";
import { readableExcerpt } from "../run/journal.js";
import { repairSelectionDecision } from "../run/repair-selection.js";
import { isInfraResult } from "./cache.js";

// OBS-1106 residual: a red whose assertion is a timeout or a wall-clock budget, and the runner-level
// diagnostics (never-started files, a worker RPC timeout) that make such a red infrastructure-SHAPED.
// Shape alone never parks anything: it only buys one isolated re-observation before a charge. A
// fresh-fingerprint section masks digits to `#`, so both spellings of a number are read.
// v2.6.6 C: the daemon's declarations (src/run/daemon.ts at 75dc3187:492-494), exported verbatim so the
// manifest gate's one remeasurement and the daemon's isolated adjudication read ONE predicate.
export const TIMEOUT_SHAPED_RE = /\b(?:Test|Hook) timed out in (?:\d+|#)\s*ms\b|\bexpected (?:\d+|#)(?:\.(?:\d+|#))? to be (?:less than|below)(?: or equal to)? (?:\d+|#)/i;
export const RUNNER_INFRA_DIAGNOSTIC_RE = /\bnever-started (?:[1-9]\d*|#)(?![\d#])|\[vitest-worker\]: Timeout calling\b/;
export const timeoutShaped = (details: string) => TIMEOUT_SHAPED_RE.test(readableExcerpt(details));

export const ATTRIBUTED_FILE_RE = /^\s*(?:FAIL|×|✗)\s+(?:\|[^|\n]*\|\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\b/gm;
const NAMED_FAILURE_FILE_RE = /^\s*(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\s+>/gm;
/** D-854: the runner certificate the vitest manifest path appends to a red (test-manifest.ts). */
const RUNNER_CERTIFICATE_RE = /runner-level diagnostic: never-started ([^;\s]+); reporter errors ([^;\s]+)/g;
/** C: a journaled test red whose failing-file attribution is nonempty, trustworthy and complete (repair
 * selection's own rule: a behavioral red on a real subject from a full suite or a screen that names
 * every failure), POSITIVELY certified complete by its runner, uncontradicted by the files its own text
 * names, and wholly outside a declared files[]. Empty files[] is unrestricted and never qualifies;
 * every other shape keeps its replay. */
export function outsideScopeRed(t: Task, taskId: string, data: Record<string, unknown>, commit: string): boolean {
  if (!t.files.length || data.gate !== "test" || data.pass !== false || data.skipped === true || data.commit !== commit
    // a failed producer — an infra row, a dirty-tree refusal, a recovery the runner could not finish —
    // never attributes anything, whatever files it lists
    // row 337 (D-2181 D4): by the shared infra predicate — an interrupted red, an infra classification, a ceiling
    // kill or hang is inconclusive infrastructure, whose settlement precedes this park
    || isInfraResult({ pass: false, meta: data }) || data.dirtyWorktree === true || data.recoveryBlocked !== undefined) return false;
  const attribution = repairSelectionDecision([{ event: "gate-result", taskId, data }], taskId, true);
  if (attribution.reason !== "known-failing-files" || attribution.requiredFiles.length === 0) return false;
  const text = readableExcerpt(String(data.details ?? ""));
  // D-854: validate, never filter. A collection failure has no module record, so failingFiles omits it
  // and it lives only in the certificate's counts; any never-started file or reporter error, an unknown
  // count, or no certificate at all leaves the attribution unproven.
  // ponytail: a nonzero count never qualifies, even when each diagnostic names an outside file — the
  // details interleave diagnostics with the stdout tail; map them only if outside-scope collection reds need it.
  const certificates = [...text.matchAll(RUNNER_CERTIFICATE_RE)];
  if (!certificates.length || certificates.some((m) => m[1] !== "0" || m[2] !== "0")) return false;
  const named = [...text.matchAll(ATTRIBUTED_FILE_RE), ...text.matchAll(NAMED_FAILURE_FILE_RE)].map((m) => m[1]!.replace(/^\.\//, ""));
  if (named.some((file) => !attribution.requiredFiles.includes(file))) return false; // contradictory
  const inScope = filesGlob(t.files);
  return attribution.requiredFiles.every((file) => !inScope(file));
}

// Rows 486, 508 (b) (D-2187 add.296, add.385, add.387, add.395, add.403): a vitest failure entry
// (`FAIL file > title: message`, test-reporter.ts) whose WHOLE message is a wall-clock bound — a test or hook
// timeout (vitest's own hint may follow on later lines), or a duration asserted below a ceiling, each bound
// operand complete. A count bound reads the same; the re-run decides.
const N = "(?:\\d+|#)(?:\\.(?:\\d+|#))?";
const TIMING_MESSAGE_RE = new RegExp(`^(?:(?:Test|Hook) timed out in (?:\\d+|#)\\s*ms\\.?(?:\\n[\\s\\S]*)?|expected ${N} to be (?:less than(?: or equal to)?|below|at most) ${N}\\s*)$`);
/** The message of one failure entry. The reporter's own attribution (failureEvidence[].test, `file > fullName`)
 * splits it exactly, whatever spaces, colons or newlines the path and title hold; without one, the title ends at
 * its first `: ` — a title holding one then misreads its message, which only ever withholds the trigger. */
function entryMessage(entry: string, owners: readonly string[]): string | undefined {
  const owner = owners.filter((test) => entry === `FAIL ${test}` || entry.startsWith(`FAIL ${test}: `)).sort((a, b) => b.length - a.length)[0];
  if (owner !== undefined) return entry === `FAIL ${owner}` ? undefined : entry.slice(`FAIL ${owner}: `.length);
  return /^FAIL [\s\S]+? > [\s\S]*?: ([\s\S]*)$/.exec(entry)?.[1];
}

/** Rows 508 (b), 587 (a): a finite mean one-minute load at or above twice the cores — the ONE mean bound that both the
 * isolated rerun's trigger and the verdict store's refusal (run-gates.ts) read. */
export const meanLoadReached = (mean: unknown, cores: number = availableParallelism()): boolean =>
  typeof mean === "number" && Number.isFinite(mean) && mean >= 2 * cores;

export type IsolatedRerunTrigger = "outside-scope" | "timing-only" | "host-load";
/** Rows 486, 508 (b): the first reason a non-infra test red (a gate-result row's data, its commit included) is
 * owed ONE isolated re-run of its failing files before any charge, or undefined. Pure; `cores` is injectable. */
export function isolatedRerunTrigger(red: Record<string, unknown>, task: Task, cores: number = availableParallelism()): IsolatedRerunTrigger | undefined {
  if (outsideScopeRed(task, task.id, red, String(red.commit ?? ""))) return "outside-scope";
  const titles = red.failingTests;
  const owners = Array.isArray(red.failureEvidence)
    ? red.failureEvidence.flatMap((e) => typeof e === "object" && e !== null && typeof (e as { test?: unknown }).test === "string" ? [(e as { test: string }).test] : [])
    : [];
  if (Array.isArray(titles) && titles.length && titles.every((entry) => {
    const message = typeof entry === "string" ? entryMessage(entry, owners) : undefined;
    return message !== undefined && TIMING_MESSAGE_RE.test(message);
  })) return "timing-only";
  if (meanLoadReached(red.load1Mean, cores)) return "host-load";
  return undefined;
}
