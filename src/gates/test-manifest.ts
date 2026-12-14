import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { verificationPhase, withVerificationJob } from "../run/verification-job.js";
import { type FailureWindow, interruptedReason, LISTING_INVOCATION_SUFFIX } from "../run/recovery.js";
import { TEST_REPORTER_SOURCE } from "./test-reporter.js";
import { hostFaultMajority, type FailureHead } from "./host-fault.js";
import { shq } from "../adapters/types.js";
import { beginGateEvidence, redactGateOutput, type GateEvidenceOptions, type BaselineFileDuration } from "./baseline.js";
import type { GateEvidenceReceipt } from "../run/protocol.js";
import { FORK_CAP_ENV, GateInvocationRefusal, ROUTING_ENV_SEAMS, SUITE_PARENT_ENV, shell, shGit, resolvedCapacity, verificationProtocol, withoutGitReplacements, type PhaseCapacityStamp } from "../run/git.js";

// Outside the shared dependency symlink and ignored by the shipped repository.
export const VITEST_CACHE_ENV = "TICKMARKR_VITEST_CACHE_DIR";
export function worktreeVitestCache(cwd: string, inherited?: string): string {
  const local = resolve(cwd, ".vitest-cache");
  const candidate = inherited ? resolve(cwd, inherited) : local;
  const within = relative(local, candidate);
  return within === "" || (!isAbsolute(within) && within !== ".." && !within.startsWith(`..${sep}`))
    ? candidate : local;
}

/**
 * VL-1 (OBS-985 lineage): a test gate's completion must be the runner's OWN report, never a stdout
 * count. `fileCountDeficit` (baseline.ts) reads a summary LINE — a selected screen's smaller count
 * looked identical to a truncated full suite (OBS-985's shipped defect). This module is the
 * independent validator: it names a MANIFEST (the files the runner is expected to collect), binds a
 * report to ONE invocation with a nonce, and trusts nothing the runner did not certify per file.
 */

/** Parse the supported simple shell invocation, retaining quoted argument values. Shell programs
 * are deliberately outside this contract: forwarding reporter options to their last command is unsafe. */
function shellTokens(command: string): string[] {
  return command.match(/(?:[^\s'"\\&|;<>]+|'[^']*'|"(?:\\.|[^"\\])*"|\\.)+|[&|;<>]+/g) ?? [];
}
function words(command: string): string[] {
  const tokens = shellTokens(command);
  return tokens.map((token) => token.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g,
    (_all, single, double, escaped) => single ?? (double !== undefined ? double.replace(/\\(["\\$`])/g, "$1") : escaped)));
}
const namesRunner = (body: string) => /(?:^|[\s/\\'";&|])vitest(?:\.mjs)?(?=$|[\s'";&|])/.test(body);
function scriptInvocation(cmd: string, cwd: string): { body: string; trailing: string[]; environment: string[]; npm: boolean } | undefined {
  const argv = words(cmd);
  const raw = shellTokens(cmd);
  let manager = 0;
  while (/^[A-Za-z_][A-Za-z_0-9]*=/.test(argv[manager] ?? "")) manager++;
  if (!["npm", "pnpm", "yarn"].includes(argv[manager])) return undefined;
  let offset = manager + (["run", "run-script"].includes(argv[manager + 1]) ? 2 : 1);
  // OBS-1044: `npm run -s test` — the very spelling detectGateCommands synthesizes — carries the
  // manager's own flags before the script name; a seam blind to them routed every default-configured
  // npm repository past the manifest. Skip flags, never a `--` (which ends the manager's arguments).
  while (offset > manager + 1 && /^-(?!-$)/.test(argv[offset] ?? "")) offset++;
  const name = ["t", "tst"].includes(argv[offset]) ? "test" : argv[offset];
  try {
    const body = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).scripts?.[name];
    return typeof body === "string" ? { body, trailing: raw.slice(offset + 1).filter((a) => a !== "--"), environment: raw.slice(0, manager), npm: argv[manager] === "npm" } : undefined;
  } catch { return undefined; }
}
export function isVitestTestCommand(cmd: string, cwd: string): boolean {
  return namesRunner(scriptInvocation(cmd, cwd)?.body ?? cmd);
}

function runnerInvocation(cmd: string, cwd: string): { listing: string; separator: string } {
  const script = scriptInvocation(cmd, cwd);
  const body = script?.body ?? cmd;
  if ([body, cmd].some((text) => shellTokens(text).some((token) => /^[&|;<>]+$/.test(token)) || /[`\n]|\$\(/.test(text)))
    throw new Error("vitest command is compound or contains unsupported shell syntax");
  const args = words(body);
  const raw = shellTokens(body);
  let i = 0;
  while (/^[A-Za-z_][A-Za-z_0-9]*=/.test(args[i] ?? "")) i++;
  const env = [...(script?.environment ?? []), ...raw.slice(0, i)];
  let runner = args[i];
  const prefix: string[] = [];
  if (runner === "node") { prefix.push(runner); runner = args[++i]; }
  else if (runner === "npx") { runner = args[++i]; }
  if (!runner || !/(?:^|[/\\])vitest(?:\.mjs)?$/.test(runner))
    throw new Error("vitest script body is not a supported direct runner invocation");
  const binary = runner === "vitest" ? join(cwd, "node_modules/.bin/vitest") : isAbsolute(runner) ? runner : join(cwd, runner);
  if (!existsSync(binary)) throw new Error(`vitest binary does not exist: ${binary}`);
  const forwarded = [...raw.slice(i + 1), ...(script?.trailing ?? [])];
  if (forwarded[0] === "run") forwarded.shift();
  const collection = forwarded.filter((a) => a !== "--run" && a !== "--watch" && a !== "--");
  // R41: `--filesOnly` lists FILE SPECIFICATIONS — the unit the reporter certifies (module start/end) —
  // instead of collected test cases, from which the ordinary listing omits every skipped test and so
  // drops a module whose whole body is skipped (describe.skipIf): the runner then reported two files
  // the manifest never expected (T4 236 vs 238, T8 288 vs 290 on run 91). Filters and the environment
  // are forwarded exactly as before; only the unit enumerated changes.
  return {
    listing: [...env, ...prefix.map(shq), shq(binary), "list", ...collection, "--filesOnly", "--json"].join(" "),
    separator: script?.npm && !/(?:^|\s)--(?:\s|$)/.test(cmd) ? " --" : "",
  };
}

/** One identity for every path this module compares: repo-relative, forward-slash. `vitest list
 * --json` and `TestModule.moduleId` both hand back an absolute filesystem path already resolved
 * through any symlink in it (e.g. macOS's `/var` -> `/private/var`, under which every OS temp dir —
 * and so every test fixture worktree — lives); `cwd` as tickmarkr holds it may not be. Resolving cwd
 * before computing the relative path is what makes the two actually comparable. Manifests built from
 * a selected-test screen are already repo-relative and pass through unchanged. */
export function toManifestPath(file: string, cwd: string): string {
  if (!isAbsolute(file)) return file.replace(/^\.\//, "").split(sep).join("/");
  let resolvedCwd = cwd;
  try { resolvedCwd = realpathSync(cwd); } catch { /* cwd unreadable — best effort with the given path */ }
  return relative(resolvedCwd, file).split(sep).join("/");
}

/** Attribute only destination paths in the committed candidate, with a proven common history. */
export async function candidateChangedPaths(cwd: string, base: string | undefined, expectedHead?: string): Promise<ReadonlySet<string> | undefined> {
  const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  if (!base || !oid.test(base)) return;
  return withoutGitReplacements(async () => {
    const head = await shGit("git rev-parse --verify HEAD", cwd);
    const candidate = head.stdout.trim();
    if (head.code !== 0 || !oid.test(candidate) || (expectedHead !== undefined && candidate !== expectedHead)) return;
    if (base === candidate) return;
    const ancestry = await shGit(`git merge-base --is-ancestor ${base} ${candidate}`, cwd);
    if (ancestry.code !== 0) return;
    // A rename's destination also appears as an addition with rename detection disabled.
    const diff = await shGit(`git diff --no-relative --no-renames --name-only --diff-filter=AM -z ${base} ${candidate} --`,
      cwd, undefined, undefined, { bytes: true });
    if (diff.code !== 0 || !diff.stdoutBytes) return;
    const paths = diff.stdoutBytes.toString("utf8");
    if ((paths && !paths.endsWith("\0")) || !Buffer.from(paths).equals(diff.stdoutBytes)) return;
    return new Set(paths.split("\0").filter(Boolean));
  });
}

export interface TestReportCompletion {
  at: number;
  /** R41: `skipped` = the module ran its lifecycle but executed NO test body (every test skipped);
   * it is present in the manifest accounting and never counted as executed success. */
  status: "passed" | "failed" | "skipped";
  /** Failure fingerprints for this file; absent/empty on a passed file. */
  failures?: string[];
  /** Per-module test-body counts the reporter observed (absent on reports from older reporters). */
  tests?: { passed: number; failed: number; skipped: number };
  /** Bounded (4096 bytes) runner evidence per failed test — diff, actual/expected or stack head.
   * Never part of the failure's identity: `failures` alone feeds details and fingerprints. */
  evidence?: FailureEvidence[];
  /** One slot per failed test, in execution report order. Older reporters omitted this field. */
  failureHeads?: Array<FailureHead | null>;
}

export interface FailureEvidence { test: string; text: string; truncated?: true; unavailable?: true }

function isFailureEvidence(v: unknown): v is FailureEvidence {
  if (typeof v !== "object" || v === null) return false;
  const e = v as Record<string, unknown>;
  return typeof e.test === "string" && typeof e.text === "string";
}

/** The runner's own machine report — requested/started/completed are the runner's claims about ITSELF. */
export interface TestReport {
  nonce: string;
  requested: string[];
  started: Record<string, number>;
  completed: Record<string, TestReportCompletion>;
  /** Resolved scheduling observed at run start; absent/partial means unknown, never inferred. */
  scheduling?: Record<string, { pool: string; singleFork: boolean }>;
  /** Files the reporter observed complete MORE than once — `completed`'s object keys cannot show
   * this themselves (a second write silently overwrites the first), so the reporter records the
   * evidence separately before it is lost. */
  duplicateCompletions?: string[];
  /** Written last, once, when the runner reaches its own terminal state. Its absence means the run
   * never certified completion — killed, crashed, or still in flight — and is never a verdict. */
  certificate?: {
    at: number;
    exitCode: number;
    /** Unhandled and module collection errors observed by the reporter; absent on older reports. */
    errors?: number;
    diagnostics?: string[];
  };
}

function isTestReportShape(v: unknown): v is TestReport {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  if (typeof r.nonce !== "string" || !Array.isArray(r.requested) || typeof r.started !== "object" || r.started === null || typeof r.completed !== "object" || r.completed === null) return false;
  if (!r.requested.every((f) => typeof f === "string")) return false;
  if (Object.values(r.started as Record<string, unknown>).some((v) => typeof v !== "number")) return false;
  for (const c of Object.values(r.completed as Record<string, unknown>)) {
    if (typeof c !== "object" || c === null) return false;
    const cc = c as Record<string, unknown>;
    if (typeof cc.at !== "number" || (cc.status !== "passed" && cc.status !== "failed" && cc.status !== "skipped")) return false;
    if (cc.tests !== undefined) {
      if (typeof cc.tests !== "object" || cc.tests === null) return false;
      const t = cc.tests as Record<string, unknown>;
      if (!["passed", "failed", "skipped"].every((k) => typeof t[k] === "number")) return false;
    }
  }
  if (r.duplicateCompletions !== undefined) {
    if (!Array.isArray(r.duplicateCompletions) || !r.duplicateCompletions.every((f) => typeof f === "string")) return false;
  }
  if (r.certificate !== undefined) {
    if (typeof r.certificate !== "object" || r.certificate === null) return false;
    const cert = r.certificate as Record<string, unknown>;
    if (typeof cert.at !== "number" || typeof cert.exitCode !== "number") return false;
  }
  return true;
}

/** Reads and structurally validates the report; a missing or malformed file is `undefined` — never a partial parse. */
export function readTestReport(path: string): TestReport | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isTestReportShape(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** A baseline replacement requires complete execution even when the invocation was red. */
export function provesBaselineRerun(report: TestReport | undefined, nonce: string | undefined, files: readonly string[], exitCode: number): report is TestReport {
  const certificate = report?.certificate;
  if (!report || report.nonce !== nonce || !certificate || certificate.exitCode !== exitCode
    || (exitCode !== 0 && exitCode !== 1)
    || (certificate.errors !== undefined && certificate.errors !== 0)
    || (certificate.diagnostics !== undefined && (!Array.isArray(certificate.diagnostics) || certificate.diagnostics.length > 0))
    || report.duplicateCompletions?.length) return false;

  const expected = new Set(files);
  const exact = (actual: string[]) => actual.length === expected.size
    && new Set(actual).size === expected.size && actual.every(file => expected.has(file));
  if (!expected.size || !exact(report.requested) || !exact(Object.keys(report.started)) || !exact(Object.keys(report.completed))) return false;

  let failed = false;
  for (const file of files) {
    const { status, tests } = report.completed[file]!;
    const scheduling = report.scheduling?.[file];
    if (scheduling && scheduling.pool !== "forks") return false;
    if (status === "skipped" || !tests || ![tests.passed, tests.failed, tests.skipped].every(n => Number.isSafeInteger(n) && n >= 0)
      || tests.passed + tests.failed === 0 || (status === "passed" && tests.failed !== 0)) return false;
    failed ||= status === "failed";
  }
  return failed === (exitCode !== 0);
}

export type ManifestVerdictKind = "pass" | "infra" | "work" | "fail-closed";

export interface ManifestVerdict {
  kind: ManifestVerdictKind;
  pass: boolean;
  details: string;
  meta: Record<string, unknown>;
}

function failedTestVerdict(completions: TestReportCompletion[], details: string, meta: Record<string, unknown>): ManifestVerdict {
  const fault = hostFaultMajority(completions);
  return fault
    ? { kind: "infra", pass: false, details, meta: { ...meta, classification: "infra", infra: true, kind: "host-fault", ...fault } }
    : { kind: "work", pass: false, details, meta: { ...meta, classification: "regression" } };
}

interface ManifestReportInput {
  manifest: readonly string[];
  nonce: string;
  exitCode: number | undefined;
  report: TestReport | undefined;
  killedFile?: string;
  hangBudgetMs?: number;
  /** Active elapsed time (detected suspend subtracted) versus raw wall service at the kill. */
  hangActiveMs?: number;
  hangWallMs?: number;
}

/**
 * The independent validator: given the manifest THIS invocation was asked to prove, its bound nonce
 * and the independently observed process exit code, decide the
 * verdict from the report alone. `killedFile` short-circuits every report-shaped check — a job this
 * module killed for a per-file hang never reaches its report.
 */
export function verifyManifestReport(opts: ManifestReportInput): ManifestVerdict {
  const { manifest, nonce, exitCode, report, killedFile, hangBudgetMs, hangActiveMs, hangWallMs } = opts;

  if (killedFile !== undefined) {
    const service = hangActiveMs !== undefined && hangWallMs !== undefined
      ? ` (${Math.round(hangActiveMs)}ms active of ${Math.round(hangWallMs)}ms wall)` : "";
    return {
      kind: "infra",
      pass: false,
      details: `infra hang: "${killedFile}" started and did not complete within its ${hangBudgetMs}ms budget${service} — killed, its process group is gone`,
      meta: { classification: "infra", infra: true, kind: "hang", file: killedFile, hangBudgetMs,
        ...(hangActiveMs !== undefined ? { activeMs: hangActiveMs, wallMs: hangWallMs } : {}) },
    };
  }

  if (!report) {
    return {
      kind: "fail-closed",
      pass: false,
      details: `exit ${exitCode ?? "unknown"} with no invocation-bound test report — a gate that trusts the exit code alone is exactly what this gate refuses to be; failing closed naming the missing report`,
      meta: { classification: "infra", infra: true, missingReport: true },
    };
  }

  if (report.nonce !== nonce) {
    return {
      kind: "fail-closed",
      pass: false,
      details: `test report carries nonce "${report.nonce}" — this invocation's nonce is "${nonce}"; a report from another invocation is never a verdict, failing closed`,
      meta: { classification: "infra", infra: true, staleNonce: report.nonce, expectedNonce: nonce },
    };
  }

  const requestedCounts = new Map<string, number>();
  for (const f of report.requested) requestedCounts.set(f, (requestedCounts.get(f) ?? 0) + 1);
  const duplicated = [...requestedCounts.entries()].find(([, n]) => n > 1)?.[0];
  if (duplicated !== undefined) {
    return {
      kind: "fail-closed",
      pass: false,
      details: `test report names "${duplicated}" more than once in its requested set — a file counted twice is not a trustworthy completion record; failing closed`,
      meta: { classification: "infra", infra: true, duplicateFile: duplicated },
    };
  }

  if (report.duplicateCompletions?.length) {
    const dup = report.duplicateCompletions[0]!;
    return {
      kind: "fail-closed",
      pass: false,
      details: `"${dup}" completed more than once in this report — a duplicate completion record (evidence the reporter preserved despite the later write overwriting it) is never a verdict; failing closed`,
      meta: { classification: "infra", infra: true, duplicateCompletion: dup },
    };
  }

  const uncorroborated = Object.keys(report.completed).find((f) => !(f in report.started) || !report.requested.includes(f));
  if (uncorroborated !== undefined) {
    return {
      kind: "fail-closed",
      pass: false,
      details: `"${uncorroborated}" is marked completed without a matching requested/started record — an unattributed completion is never a verdict; failing closed`,
      meta: { classification: "infra", infra: true, unattributedCompletion: uncorroborated },
    };
  }

  if (!report.certificate) {
    const pending = manifest.find((f) => f in report.started && !(f in report.completed));
    return {
      kind: "infra",
      pass: false,
      details: pending !== undefined
        ? `the job was killed after its last file record but before its terminal certificate — never a verdict; last incomplete file was "${pending}"`
        : `the job was killed after its last file record but before its terminal certificate — never a verdict`,
      meta: { classification: "infra", infra: true, missingCertificate: true, ...(pending !== undefined ? { file: pending } : {}) },
    };
  }

  const failedCompletions = Object.entries(report.completed).filter(([, c]) => c.status === "failed");
  const failingFiles = failedCompletions.map(([file]) => file).sort();
  const failures = failedCompletions.flatMap(([, c]) => c.failures?.length ? c.failures : ["<unnamed failure>"]);
  // Parsed defensively: a malformed entry is dropped, never a verdict change — evidence is diagnostics only.
  const failureEvidence = failedCompletions.flatMap(([, c]) => Array.isArray(c.evidence) ? c.evidence.filter(isFailureEvidence) : []);
  if (failures.length) return failedTestVerdict(failedCompletions.map(([, c]) => c),
    `test report names failing fingerprint(s):\n${failures.join("\n")}`,
    { failingTests: failures, failingFiles, processExit: exitCode, failureEvidence });

  if (exitCode === undefined) {
    return {
      kind: "fail-closed",
      pass: false,
      details: `the process did not terminate with an exit code (likely killed by a signal) though a certificate naming exit ${report.certificate.exitCode} is present — a passing verdict requires a clean process termination; failing closed naming both`,
      meta: { classification: "infra", infra: true, missingProcessExit: true, certificateExit: report.certificate.exitCode },
    };
  }

  if (report.certificate.exitCode !== exitCode) {
    return {
      kind: "fail-closed",
      pass: false,
      details: `report certificate names exit ${report.certificate.exitCode} but the process exited ${exitCode} — a report that contradicts the exit code is never a verdict; failing closed naming both`,
      meta: { classification: "infra", infra: true, certificateExit: report.certificate.exitCode, processExit: exitCode },
    };
  }

  if (exitCode !== 0) return {
    kind: "fail-closed", pass: false,
    details: `report has no failed tests but the process exited ${exitCode}; failing closed naming the successful report and nonzero exit`,
    meta: { classification: "infra", infra: true, processExit: exitCode },
  };

  const unexpectedRequested = report.requested.find((f) => !manifest.includes(f));
  const unexpectedStarted = Object.keys(report.started).find((f) => !report.requested.includes(f) || !manifest.includes(f));
  if (unexpectedRequested ?? unexpectedStarted) {
    const file = unexpectedRequested ?? unexpectedStarted!;
    return {
      kind: "fail-closed", pass: false,
      details: `"${file}" is outside the invocation's requested/start lifecycle — a report must certify exactly this manifest; failing closed`,
      meta: { classification: "infra", infra: true, unexpectedLifecycleFile: file },
    };
  }

  const pending = manifest.find((f) => f in report.started && !(f in report.completed));
  if (pending !== undefined) {
    return {
      kind: "infra",
      pass: false,
      details: `"${pending}" started and never completed — an infra result naming the file`,
      meta: { classification: "infra", infra: true, file: pending, incomplete: true },
    };
  }

  const missing = manifest.find((f) => !(f in report.completed));
  if (missing !== undefined) {
    return {
      kind: "infra",
      pass: false,
      details: `"${missing}" is in the manifest but absent from the report — an infra result naming the file`,
      meta: { classification: "infra", infra: true, file: missing, missingFromReport: true },
    };
  }

  // R41: a skipped whole module is PRESENT (the lifecycle certified it) but is not executed test-body
  // success. The verdict says how many modules executed and names every one that did not; a report
  // in which nothing executed proves nothing about the tree and is never a passing verdict.
  const skippedModules = manifest.filter((f) => report.completed[f]?.status === "skipped").sort();
  const executedModules = manifest.length - skippedModules.length;
  if (executedModules === 0) {
    return {
      kind: "fail-closed",
      pass: false,
      details: `every manifest module was skipped whole (${skippedModules.join(", ")}) — no test body executed, so this report certifies nothing about the tree; failing closed`,
      meta: { classification: "infra", infra: true, noExecutedModules: true, manifestFiles: manifest.length, executedModules, skippedModules },
    };
  }
  return {
    kind: "pass",
    pass: true,
    details: `invocation-bound test report succeeded — ${manifest.length} manifest file(s) present exactly once; ${executedModules} executed`
      + (skippedModules.length ? `, ${skippedModules.length} skipped whole (${skippedModules.join(", ")})` : ""),
    meta: { manifestFiles: manifest.length, executedModules, skippedModules },
  };
}

/** A stranded first pass has already been verified. Count each invocation's own failed bodies
 * once, even when a clean retry also produces a certificate over the combined manifest. */
export function verifyContinuedManifestReport(
  first: { manifest: readonly string[]; report: TestReport; verdict: ManifestVerdict },
  retry: ManifestReportInput,
): ManifestVerdict {
  let verdict = verifyManifestReport(retry);
  const retryFailures = verdict.meta.failingTests ? Object.values(retry.report!.completed) : [];
  // An all-skipped retry may contribute lifecycle accounting, but only the combined manifest
  // can establish executed success. Never rewrite either invocation's persisted certificate.
  if (verdict.pass || verdict.meta.noExecutedModules) {
    const report = retry.report!;
    if (report.certificate?.errors !== 0 || !Array.isArray(report.certificate.diagnostics) || report.certificate.diagnostics.length)
      verdict = { kind: "fail-closed", pass: false, details: "single fork retry has unknown or nonempty runner diagnostics", meta: { classification: "infra", infra: true } };
    else verdict = verifyManifestReport({ ...retry, manifest: first.manifest, report: {
      ...report, requested: [...first.manifest], started: { ...first.report.started, ...report.started },
      completed: { ...first.report.completed, ...report.completed },
    } });
  }
  const firstMeta = first.verdict.meta;
  if (!firstMeta.failingTests) return verdict;
  return failedTestVerdict([...Object.values(first.report.completed), ...retryFailures].filter(c => c.status === "failed"),
    `${first.verdict.details}\ncontinuation: ${verdict.details}`,
    { processExit: firstMeta.processExit, continuation: verdict.meta,
      failingTests: [...new Set([...(firstMeta.failingTests as string[]), ...((verdict.meta.failingTests as string[] | undefined) ?? [])])],
      failingFiles: [...new Set([...(firstMeta.failingFiles as string[]), ...((verdict.meta.failingFiles as string[] | undefined) ?? [])])],
      failureEvidence: [...(firstMeta.failureEvidence as FailureEvidence[]), ...((verdict.meta.failureEvidence as FailureEvidence[] | undefined) ?? [])] });
}

/** How much longer than its baseline measurement one file may legitimately run before it is a hang. */
export const FILE_HANG_SLACK = 3;
export const DEFAULT_FILE_HANG_BUDGET_MS = 60_000;
/**
 * No measured-green file is a hang before this much active time, whatever its baseline says (the battery ceiling still wins
 * below it). A fast suite's per-file timings are a few ms, so 3 × its own killed a slower file that would have passed.
 */
export const MIN_FILE_HANG_BUDGET_MS = 10_000;
let hangBudgetFloorMs = MIN_FILE_HANG_BUDGET_MS;
/** Tests of the baseline-derived budget's kill mechanics opt out of the floor; production never does. */
export const setHangBudgetFloorForTests = (ms: number): void => { hangBudgetFloorMs = ms; };
export const resetHangBudgetFloorForTests = (): void => { hangBudgetFloorMs = MIN_FILE_HANG_BUDGET_MS; };

const usable = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n > 0;
/** v2.6.8 P4 (prospectively superseding v2.5.5's "untimed = 3 × longest"): only the file's OWN usable green duration K
 * buys measured slack, max(3 × K, L) with L the longest usable entry (red included) or legacy longestFile. An untimed,
 * baseline-red or legacy longest-only file has no measure of its runtime and gets the finite battery ceiling. */
export function fileHangBudgetMs(file: string, baselineDurations?: readonly BaselineFileDuration[] | null,
  ceilingMs = DEFAULT_FILE_HANG_BUDGET_MS, longestFile?: BaselineFileDuration | null): number {
  const ceiling = usable(ceilingMs) ? ceilingMs : DEFAULT_FILE_HANG_BUDGET_MS;
  const timings = baselineDurations?.filter((d) => usable(d.durationMs)) ?? [];
  // A file that was RED in the baseline ended early there: its duration is no measure of its green runtime. The
  // failure is read from EVERY entry, before the usable-duration filter can drop a 0 ms or non-finite red one.
  const red = baselineDurations?.some((d) => d.file === file && d.failed) ?? false;
  const known = red ? undefined : timings.find((d) => d.file === file)?.durationMs;
  if (known === undefined) return ceiling;
  const longest = Math.max(...timings.map((d) => d.durationMs), usable(longestFile?.durationMs) ? longestFile.durationMs : 0);
  return Math.min(ceiling, Math.max(FILE_HANG_SLACK * known, longest));
}

/**
 * OBS-953 (+add): a per-file hang budget counted in raw wall time charged a lid-close to the file that
 * was running. Each poll compares how far the wall clock and the monotonic clock advanced since the
 * last one. Wall advancing more than monotonic by over CLOCK_JUMP_SLACK_MS is a DETECTED discontinuity
 * (`host-suspend`): its offset is subtracted from the active elapsed time of every file started before
 * it ended. A poll that arrives overdue while both clocks advanced together is recorded as `unknown`
 * and subtracts nothing — an ambiguous gap never excuses an active hang. Whether the host really slept
 * is not provable from these clocks (a manually set clock jumps the same way); only the offset is.
 */
export const CLOCK_JUMP_SLACK_MS = 1_000;
export interface HostInterruption {
  kind: "host-suspend" | "unknown";
  /** Wall time of the previous poll and of the poll that observed the gap. */
  from: number;
  to: number;
  wallMs: number;
  monoMs: number;
  /** The wall-over-monotonic offset of a detected suspend; 0 for an unknown gap. */
  subtractedMs: number;
}
export interface HangClocks { wall: () => number; mono: () => number }
const systemClocks: HangClocks = { wall: () => Date.now(), mono: () => performance.now() };
let hangClocks = systemClocks;
export const setHangClocksForTests = (clocks: HangClocks): void => { hangClocks = clocks; };
export const resetHangClocksForTests = (): void => { hangClocks = systemClocks; };

/** A poll gap worth recording, or undefined for an on-time poll. */
export function classifyPollGap(prev: { wall: number; mono: number }, now: { wall: number; mono: number }, pollMs: number): HostInterruption | undefined {
  const wallMs = now.wall - prev.wall;
  const monoMs = now.mono - prev.mono;
  const gap = { from: prev.wall, to: now.wall, wallMs, monoMs };
  if (wallMs - monoMs > CLOCK_JUMP_SLACK_MS) return { kind: "host-suspend", ...gap, subtractedMs: wallMs - monoMs };
  if (monoMs > pollMs + CLOCK_JUMP_SLACK_MS) return { kind: "unknown", ...gap, subtractedMs: 0 };
  return undefined;
}
/**
 * v2.6.8 P4: an overdue poll on Darwin asks the kernel when it last slept and woke (`sysctl -n kern.sleeptime
 * kern.waketime`), synchronously and bounded, before that poll's hang decision; the segment's overlap with the gap is
 * credited as `host-suspend`. Unreadable evidence is unknown and credits 0. NAMED RESIDUAL: the kernel keeps only the
 * MOST RECENT segment, so a gap holding several sleeps or maintenance DarkWakes credits only the last one — that
 * under-credit fails closed: the file can still be killed as a hang, as on 2.6.7.
 */
export interface SleepSegment { sleep: number; wake: number }
export interface SleepEvidence {
  platform: () => NodeJS.Platform;
  /** The synchronous OS-command boundary (spawnSync's shape). */
  command: (file: string, args: string[], opts: { encoding: "utf8"; timeout: number; maxBuffer: number; killSignal: "SIGKILL" }) =>
    { status: number | null; signal: NodeJS.Signals | null; stdout?: string; stderr?: string; error?: Error };
  /** Replaces the default sysctl reader; production supplies none. */
  reader?: () => SleepSegment | undefined;
}
const systemSleepEvidence: SleepEvidence = { platform: () => process.platform, command: (file, args, opts) => spawnSync(file, args, opts) };
let sleepEvidence = systemSleepEvidence;
export const setSleepEvidenceForTests = (evidence: Partial<SleepEvidence>): void => { sleepEvidence = { ...systemSleepEvidence, ...evidence }; };
export const resetSleepEvidenceForTests = (): void => { sleepEvidence = systemSleepEvidence; };
const SYSCTL_TIMEOUT_MS = 1_000, SYSCTL_MAX_BYTES = 4_096;
const SYSCTL_STAMP = /^\{ sec = (\d{1,15}), usec = (\d{1,6}) \} [A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/;
/** Lazy: runs only from an overdue poll, never at import. A timeout or overrun of 1000 ms, a signal, nonzero exit, more
 * than 4096 combined output bytes, or a truncated, unparseable or reversed pair is unknown. spawnSync SIGKILLs the child
 * at either bound and joins it: a child ignoring SIGTERM cannot hold the poll, so hang enforcement still runs. */
function readDarwinSleepSegment(): SleepSegment | undefined {
  const startedMs = hangClocks.mono();
  const r = sleepEvidence.command("sysctl", ["-n", "kern.sleeptime", "kern.waketime"], { encoding: "utf8", timeout: SYSCTL_TIMEOUT_MS, maxBuffer: SYSCTL_MAX_BYTES, killSignal: "SIGKILL" });
  const out = r.stdout ?? "", err = r.stderr ?? "";
  if (hangClocks.mono() - startedMs >= SYSCTL_TIMEOUT_MS || r.error || r.signal || r.status !== 0
    || Buffer.byteLength(out) + Buffer.byteLength(err) > SYSCTL_MAX_BYTES) return undefined;
  const [sleep, wake, ...rest] = out.replace(/\n$/, "").split("\n").map((line) => SYSCTL_STAMP.exec(line))
    .map((m) => m ? Number(m[1]) * 1000 + Number(m[2]) / 1000 : NaN);
  return !rest.length && sleep! < wake! ? { sleep: sleep!, wake: wake! } : undefined;
}
/** One overdue gap's evidence: its wall-over-monotonic offset and its overlap [sleep, wake] with the kernel segment. */
interface SuspendCredit { from: number; to: number; offsetMs: number; sleep: number; wake: number }
/** Per gap, a file started at `startedAt` is credited the larger of the offset it sat through and its own overlap with
 * the kernel segment: the same suspend is never counted twice, and nothing before the file started is credited. */
const suspendedSince = (credits: readonly SuspendCredit[], startedAt: number): number =>
  credits.reduce((sum, c) => sum + Math.max(Math.min(c.offsetMs, Math.max(0, c.to - Math.max(c.from, startedAt))),
    Math.max(0, c.wake - Math.max(c.sleep, startedAt))), 0);

// The daemon journals each interruption where it ran (task gate, tip verify); no sink, no journal row.
const interruptionSink = new AsyncLocalStorage<(interruption: HostInterruption) => void>();
export const runWithInterruptionSink = <T>(sink: (interruption: HostInterruption) => void, run: () => Promise<T>): Promise<T> =>
  interruptionSink.run(sink, run);

export interface ManifestRunResult {
  capacityStamp?: PhaseCapacityStamp;
  evidenceReceipt: GateEvidenceReceipt;
  evidenceReceipts: GateEvidenceReceipt[];
  exitCode: number | undefined;
  stdout: string;
  stderr: string;
  report: TestReport | undefined;
  killedFile?: string;
  hangBudgetMs?: number;
  /** A hang's active elapsed time (suspend subtracted) and its raw wall service, kept apart. */
  hangActiveMs?: number;
  hangWallMs?: number;
  interruptions: HostInterruption[];
  /** The child's own pid (its process GROUP id too, since it is spawned detached) — for a caller
   * that wants to prove the group is really gone after a hang kill (`process.kill(-pid, 0)` throws). */
  pid?: number;
}

/** Supervise the configured command and poll the runner's atomic lifecycle snapshots. Every
 * timeout kills the detached process group, including descendants holding the output pipes. */
export function runManifestedTest(
  cmd: string,
  cwd: string,
  opts: {
    evidence?: GateEvidenceOptions;
    manifest: readonly string[];
    nonce: string;
    reportPath: string;
    env?: NodeJS.ProcessEnv;
    listing?: boolean;
    continuationListing?: boolean;
    configuredCommand?: string;
    gate?: string;
    phase?: PhaseCapacityStamp["phase"];
    changedPaths?: ReadonlySet<string>;
    baselineDurations?: readonly BaselineFileDuration[] | null;
    longestFile?: BaselineFileDuration | null;
    pollMs?: number;
    overallCeilingMs?: number;
  },
): Promise<ManifestRunResult> {
  const pollMs = opts.pollMs ?? 20;
  const overallCeilingMs = usable(opts.overallCeilingMs) ? opts.overallCeilingMs : DEFAULT_FILE_HANG_BUDGET_MS;
  const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env), TICKMARKR_TEST_REPORT: opts.reportPath, TICKMARKR_TEST_NONCE: opts.nonce };
  const evidence = beginGateEvidence(cwd, opts.gate ?? "test", cmd, { ...opts.evidence, env }, opts.nonce);
  const controller = new AbortController();
  let pid: number | undefined;
  let killedFile: string | undefined;
  let hangBudgetMs: number | undefined;
  let hangActiveMs: number | undefined;
  let hangWallMs: number | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  const interruptions: HostInterruption[] = [];
  const credits: SuspendCredit[] = [];
  let creditedUntil = -Infinity;
  const sink = interruptionSink.getStore();
  let last = { wall: hangClocks.wall(), mono: hangClocks.mono() };
  const checkHang = (atCeiling = false) => {
    const at = { wall: hangClocks.wall(), mono: hangClocks.mono() };
    let gap = classifyPollGap(last, at, pollMs);
    last = at;
    if (gap) {
      let os: SleepSegment | undefined;
      if (sleepEvidence.platform() === "darwin") {
        try { os = (sleepEvidence.reader ?? readDarwinSleepSegment)(); } catch { os = undefined; }
        last = { wall: hangClocks.wall(), mono: hangClocks.mono() }; // the bounded read itself is no poll gap
      }
      // Clipped to this gap and past any segment already credited, so a repeated pair never credits twice.
      const sleep = Math.max(os?.sleep ?? Infinity, gap.from, creditedUntil), wake = Math.min(os?.wake ?? -Infinity, gap.to);
      const osMs = wake > sleep ? wake - sleep : 0;
      if (osMs) creditedUntil = wake;
      credits.push({ from: gap.from, to: gap.to, offsetMs: gap.subtractedMs, ...(osMs ? { sleep, wake } : { sleep: 0, wake: 0 }) });
      if (osMs > gap.subtractedMs) gap = { ...gap, kind: "host-suspend", subtractedMs: osMs };
      interruptions.push(gap); sink?.(gap);
    }
    const report = readTestReport(opts.reportPath);
    if (!report || report.nonce !== opts.nonce) return;
    for (const file of opts.manifest) {
      const startedAt = report.started[file];
      if (startedAt === undefined || file in report.completed) continue;
      const budget = opts.changedPaths?.has(file) ? overallCeilingMs
        : Math.min(overallCeilingMs, Math.max(hangBudgetFloorMs, fileHangBudgetMs(file, opts.baselineDurations, overallCeilingMs, opts.longestFile)));
      const wallMs = at.wall - startedAt;
      const activeMs = wallMs - suspendedSince(credits, startedAt);
      if (activeMs >= budget || (atCeiling && budget === overallCeilingMs)) {
        killedFile = file;
        hangBudgetMs = budget;
        hangActiveMs = activeMs;
        hangWallMs = wallMs;
        if (!atCeiling) controller.abort();
        return;
      }
    }
  };
  return shell(cmd, cwd, overallCeilingMs, false, {
    unleased: opts.listing,
    gateInvocation: evidence.invocation(opts.listing
      ? opts.continuationListing ? "continuation-discovery" : "discovery"
      : opts.phase ?? "first-pass", opts.configuredCommand),
    onReceipt: receipt => {
      if (opts.evidence?.invocationHook && receipt.outcome !== "started") clearInterval(poll);
      evidence.observe(killedFile && receipt.outcome === "cancelled" ? { ...receipt, outcome: "timed-out" } : receipt);
    },
    env, signal: controller.signal, onTimeout: () => checkHang(true),
    onSpawn: (childPid) => {
      pid = childPid;
      // Neither the per-file clocks nor the command ceiling includes lease queue time.
      clearInterval(poll);
      last = { wall: hangClocks.wall(), mono: hangClocks.mono() };
      poll = setInterval(checkHang, pollMs);
    },
  }).then((result) => {
    const evidenceReceipt = evidence.finish(result.stdout, result.stderr);
    return {
      evidenceReceipt, evidenceReceipts: [...evidence.history, evidenceReceipt],
      ...(opts.phase ? { capacityStamp: { phase: opts.phase, nonce: opts.nonce, capacity: pid === undefined ? undefined : result.capacity } } : {}),
      exitCode: result.signalExit ? undefined : result.code,
      stdout: result.stdout, stderr: result.stderr,
      report: readTestReport(opts.reportPath), killedFile, hangBudgetMs, hangActiveMs, hangWallMs, interruptions, pid,
    };
  }).catch((error: unknown) => {
    if (error instanceof Error && (!(error instanceof GateInvocationRefusal) || error.step === "closing")) {
      const evidenceReceipt = evidence.finish();
      Object.assign(error, { evidenceReceipt, evidenceReceipts: [...evidence.history, evidenceReceipt] });
    }
    throw error;
  }).finally(() => { clearInterval(poll); });
}

export interface ManifestGateOutcome {
  phaseCapacities: PhaseCapacityStamp[];
  evidenceReceipt?: GateEvidenceReceipt;
  evidenceReceipts?: GateEvidenceReceipt[];
  pass: boolean;
  kind: ManifestVerdictKind;
  details: string;
  classification?: "infra" | "regression";
  meta: Record<string, unknown>;
  exitCode: number;
  reportPath: string;
}

/** The child environment every manifest invocation (listing and run) receives, and the lifecycle
 * protocol it records. R41: the policy is whatever THIS process was launched with (npm reads
 * `npm_config_ignore_scripts` from the environment over every npmrc); the verdict records it so a
 * verdict measured with `pretest` hooks is never compared to one without. */
function manifestEnvironment(cwd: string): { env: NodeJS.ProcessEnv; verification: ReturnType<typeof verificationProtocol> } {
  const env = manifestBaseEnv(cwd);
  return { env: scrubbedManifestEnv(env), verification: verificationProtocol(env, cwd) };
}

function manifestBaseEnv(cwd: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, PATH: `${join(cwd, "node_modules/.bin")}:${base.PATH ?? ""}`,
    [VITEST_CACHE_ENV]: worktreeVitestCache(cwd),
    [FORK_CAP_ENV]: String(resolvedCapacity().forkCap), [SUITE_PARENT_ENV]: String(process.pid) };
}

// A gate can itself be tested under Vitest. Do not give the child the outer worker identity.
const OUTER_RUNNER_KEYS = new Set<string>([...ROUTING_ENV_SEAMS, "VITEST", "TEST", "VITEST_WORKER_ID", "VITEST_POOL_ID"]);
const scrubbedManifestEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !OUTER_RUNNER_KEYS.has(key)));

/** Queue row 104 (D-1644): THE child environment of a manifested test command — its listing and run here, the full
 * manifest re-listing (run-gates.ts) and its baseline capture (baseline.ts) — so every one resolves the same runner. */
export function manifestChildEnv(cwd: string, base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // built on `base` when a caller supplies its own environment (captureBaseline's evidence env), else on process.env
  return scrubbedManifestEnv(manifestBaseEnv(cwd, base));
}

export interface DiscoveredManifest { files: string[]; listing: string; separator: string; listingExit: number | undefined; listingStdout: string; evidenceReceipt: GateEvidenceReceipt; evidenceReceipts: GateEvidenceReceipt[] }

/** OBS-1044: THE discovery seam — the files the runner would collect under this exact invocation,
 * from its own listing and never from a stdout summary. The gate and the baseline capture share it,
 * so the count a capture records is the count the gate later asks the report to certify. Throws
 * when the runner cannot list: a count that is not the runner's own is not a count. */
export async function discoverTestManifest(cmd: string, cwd: string, opts: { dir: string; nonce: string; env: NodeJS.ProcessEnv; overallCeilingMs?: number; evidence?: GateEvidenceOptions; gate?: string; configuredCommand?: string; continuation?: boolean }): Promise<DiscoveredManifest> {
  const invocation = runnerInvocation(cmd, cwd);
  const listed = await runManifestedTest(invocation.listing, cwd, {
    listing: true, continuationListing: opts.continuation, configuredCommand: opts.configuredCommand ?? cmd, gate: opts.gate,
    evidence: opts.evidence, manifest: [], nonce: `${opts.nonce}${LISTING_INVOCATION_SUFFIX}`, reportPath: join(opts.dir, `listing-${opts.nonce}.json`), env: opts.env,
    overallCeilingMs: opts.overallCeilingMs ?? DEFAULT_FILE_HANG_BUDGET_MS,
  });
  const discoveryError = (message: string) => Object.assign(new Error(message), { evidenceReceipt: listed.evidenceReceipt, evidenceReceipts: listed.evidenceReceipts });
  if (listed.exitCode !== 0) throw discoveryError(`vitest cannot list files (exit ${listed.exitCode ?? "signal"}): ${listed.stderr || listed.stdout}`);
  let files: string[];
  try {
    const rows: unknown = JSON.parse(listed.stdout.slice(listed.stdout.indexOf("[")));
    if (!Array.isArray(rows) || !rows.every((r) => typeof r?.file === "string")) throw new Error("invalid listing");
    files = [...new Set(rows.map((r) => toManifestPath(r.file, cwd)))].sort();
  } catch { throw discoveryError(`vitest cannot list files: invalid JSON listing: ${listed.stdout}`); }
  if (!files.length) throw discoveryError("vitest cannot list files: empty manifest");
  return { files, listing: invocation.listing, separator: invocation.separator, listingExit: listed.exitCode, listingStdout: listed.stdout, evidenceReceipt: listed.evidenceReceipt, evidenceReceipts: listed.evidenceReceipts };
}

/** The baseline capture's reading of the same seam: the manifest's file count, or null when the
 * runner cannot list (a null compares nothing — it never manufactures a deficit). The suite is not
 * run here; the capture already ran it once. */
export async function manifestFileCount(cmd: string, cwd: string, evidence?: GateEvidenceOptions, gate?: string): Promise<number | null> {
  return (await captureTestManifest(cmd, cwd, { evidence, gate }))?.length ?? null;
}

export async function captureTestManifest(cmd: string, cwd: string, opts?: { env?: NodeJS.ProcessEnv; remainingMs?: number; evidence?: GateEvidenceOptions; gate?: string }): Promise<string[] | null> {
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-test-manifest-"));
  try {
    const { files } = await discoverTestManifest(cmd, cwd, {
      dir, nonce: randomBytes(16).toString("hex"), env: opts?.env ?? manifestEnvironment(cwd).env,
      evidence: opts?.evidence?.invocationHook ? opts.evidence : undefined, gate: opts?.evidence?.invocationHook ? opts.gate : undefined,
      ...(opts?.remainingMs !== undefined ? { overallCeilingMs: Math.min(opts.remainingMs, DEFAULT_FILE_HANG_BUDGET_MS) } : {}),
    });
    return files;
  } catch (error) {
    if (error instanceof GateInvocationRefusal) throw error;
    return null;
  } finally { rmSync(dir, { recursive: true, force: true }); } // OBS-1155: the listing directory is the capture's alone, listed or not
}

/** Vitest's forks pool awaits the parallel phase, then throws before the single-fork phase
 * on any rejected worker. Recover only that exact, fully accounted-for boundary. */
function strandedSingleForkFiles(files: string[], nonce: string, run: ManifestRunResult): string[] | undefined {
  const r = run.report;
  if (run.killedFile || run.exitCode !== 1 || !r || r.nonce !== nonce || r.certificate?.exitCode !== 1) return;
  if (r.requested.length !== files.length || new Set(r.requested).size !== files.length
      || r.requested.some(f => !files.includes(f)) || r.duplicateCompletions?.length) return;
  if (Object.keys(r.started).some(f => !files.includes(f))
      || Object.keys(r.completed).some(f => !files.includes(f) || !Object.hasOwn(r.started, f))) return;
  const scheduling = r.scheduling;
  if (!scheduling || Object.keys(scheduling).length !== files.length
      || files.some(f => !Object.hasOwn(scheduling, f) || scheduling[f]?.pool !== "forks"
        || typeof scheduling[f]?.singleFork !== "boolean")) return;
  const diagnostics = r.certificate.diagnostics;
  if (!Array.isArray(diagnostics) || !diagnostics.length || r.certificate.errors !== diagnostics.length
      || diagnostics.some(d => {
        if (typeof d !== "string") return true;
        const timeout = /^(?:(.+): )?Error: \[vitest-worker\]: Timeout calling "[A-Za-z_$][\w$]*"$/.exec(d);
        // The optional prefix is the reporter's testPath, not another error or arbitrary prose.
        return !timeout || (timeout[1] !== undefined && !files.some(f => timeout[1] === f || timeout[1]!.endsWith(`/${f}`)));
      })) return;
  const single = files.filter(f => scheduling[f]!.singleFork);
  const parallel = files.filter(f => !scheduling[f]!.singleFork);
  if (!single.length || !parallel.length || single.some(f => Object.hasOwn(r.started, f) || Object.hasOwn(r.completed, f))) return;
  if (parallel.some(f => {
    const completion = r.completed[f];
    if (!Object.hasOwn(r.started, f) || !completion) return true;
    if (completion.status === "failed") return !completion.failures?.length || !(completion.tests && completion.tests.failed > 0);
    return !["passed", "skipped"].includes(completion.status) || (completion.tests?.failed ?? 0) !== 0;
  })) return;
  return single;
}

/** Row 337 (D-2181 D1): each failed file's measured window, read from THIS invocation's own report
 * only — a first pass and its continuation each keep their own. An unbound report measures nothing. */
function measuredFailureWindows(report: TestReport | undefined, nonce: string): FailureWindow[] {
  if (!report || report.nonce !== nonce) return [];
  return Object.entries(report.completed).filter(([, c]) => c.status === "failed")
    .flatMap(([file, c]) => Object.hasOwn(report.started, file) ? [{ file, from: report.started[file]!, to: c.at }] : []);
}

/** Row 337 (D-2181 D1): an interrupted red is published as inconclusive infrastructure beside its raw
 * classification, failures, receipts and detector measurements — never as a behavioral verdict. */
function withInterruptionVerdict(outcome: ManifestGateOutcome): ManifestGateOutcome {
  const reason = interruptedReason(outcome);
  return reason === undefined ? outcome : {
    ...outcome,
    details: `${outcome.details}\ninterrupted: ${reason} — inconclusive infrastructure, not a behavioral verdict`,
    meta: { ...outcome.meta, disposition: "interrupted", infra: true, interruptedReason: reason },
  };
}

/** The stranded single-fork retry: positional filters are substring matches that OR with any filter
 * the command already carries, and under a `projects` config the CLI `--exclude` never subtracts such a
 * selection (OBS-1166: a selected screen's retry rediscovered the whole selection and refused). So the
 * retry is built from the UN-narrowed base command, its own `--` rule, the stranded files as the only
 * positional filters, and an `--exclude` of every completed file; the caller then requires discovery
 * to prove the exact retry set before launch. OBS-1180: Vitest matches an absolute filter against the
 * module path it resolved through every symlink, so the filters are rooted at the canonical realpath of
 * `cwd` — a symlinked worktree root otherwise filters to an empty discovery. */
export function singleForkRetryCommand(base: string, cwd: string, stranded: readonly string[], completed: readonly string[]): string {
  let root = cwd;
  try { root = realpathSync(cwd); } catch { /* unreadable cwd — the exact rediscovery below fails closed */ }
  const excluded = completed.map(f => `--exclude=${shq(f.replace(/[\\*?[\]{}()!+@]/g, "\\$&"))}`).join(" ");
  return `${base}${runnerInvocation(base, cwd).separator} ${stranded.map(f => shq(join(root, f))).join(" ")} ${excluded}`;
}

/** One configured runner execution, and its own collection under the same arguments and environment.
 * The installed runner is trusted (R28 add.1 option B); the nonce catches stale artifacts, not forgery. */
export async function evaluateManifestedTest(cmd: string, cwd: string, opts: {
  changedPaths?: ReadonlySet<string>;
  baselineDurations?: readonly BaselineFileDuration[] | null;
  longestFile?: BaselineFileDuration | null;
  overallCeilingMs?: number;
  artifactDir?: string;
  evidence?: GateEvidenceOptions;
  /** OBS-1166: the configured command BEFORE a selected screen narrowed it, so a stranded retry's
   * only positional filters are the stranded files. Absent (a full suite), `cmd` is that command. */
  retryBaseCommand?: string;
  /** v2.6.6 C: false on the manifest gate's one outer re-measurement — the second sample is one
   * execution and never stacks the stranded single-fork recovery on top of the retry it already is. */
  allowStrandedRecovery?: boolean;
}): Promise<ManifestGateOutcome> {
  const dir = opts.artifactDir ?? mkdtempSync(join(tmpdir(), "tickmarkr-test-report-"));
  let nonce = randomBytes(16).toString("hex");
  let reportPath = join(dir, `test-manifest-report-${nonce}.json`);
  const phaseCapacities: PhaseCapacityStamp[] = [];
  try {
    return await withVerificationJob(cmd, cwd, reportPath, opts.evidence, async () => {
      const reporterPath = join(dir, `test-reporter-${nonce}.mjs`);
      const evidenceReceipts: GateEvidenceReceipt[] = [];
      let spawnedCommand = cmd;
      let manifestPath: string | undefined;
      let retainedFirstVerdict: ManifestVerdict | undefined;
      let recovery: { firstNonce: string; firstReportPath: string; retryNonce: string; files: string[] } | undefined;
      // Row 337 (D-2181 D1): held outside the try, so a continuation that throws keeps the first pass's.
      const interruptions: HostInterruption[] = [];
      const failureWindows: FailureWindow[] = [];
      const { env, verification } = manifestEnvironment(cwd);
      const configuredCommand = opts.retryBaseCommand ?? cmd;
      const evidence = { ...opts.evidence, artifactDir: opts.evidence?.artifactDir ?? dir };
      try {
        const invocation = await verificationPhase("discovery", `${nonce}${LISTING_INVOCATION_SUFFIX}`, join(dir, `listing-${nonce}.json`), () => discoverTestManifest(cmd, cwd, { dir, nonce, env, configuredCommand, overallCeilingMs: opts.overallCeilingMs, evidence }));
        evidenceReceipts.push(...invocation.evidenceReceipts);
        const files = invocation.files;
        // R41: the EXPECTED manifest is evidence in its own right — persisted beside the report with the
        // exact discovery invocation, so a later reader can tell what this invocation was asked to prove
        // without reconstructing it from the runner's own claims.
        manifestPath = join(dir, `test-manifest-expected-${nonce}.json`);
        writeFileSync(manifestPath, JSON.stringify({
          nonce, verification, listingCommand: invocation.listing, listingExit: invocation.listingExit,
          listingStdoutSha256: createHash("sha256").update(invocation.listingStdout).digest("hex"),
          discoveredAt: Date.now(), files,
        }, null, 2) + "\n");
        writeFileSync(reporterPath, TEST_REPORTER_SOURCE);
        spawnedCommand = `${cmd}${invocation.separator} --reporter=${shq(reporterPath)} --outputFile=${shq(reportPath)}`;
        const hangBudget = {
          changedPaths: opts.changedPaths,
          baselineDurations: opts.baselineDurations?.map(d => ({ ...d, file: toManifestPath(d.file, cwd) })),
          longestFile: opts.longestFile,
          overallCeilingMs: opts.overallCeilingMs ?? DEFAULT_FILE_HANG_BUDGET_MS,
          pollMs: 20,
        };
        let invoked = await verificationPhase("first-pass", nonce, reportPath, () => runManifestedTest(spawnedCommand, cwd, {
          phase: "first-pass", configuredCommand,
          evidence, manifest: files, nonce, reportPath, env,
          ...hangBudget,
        }));
        if (invoked.capacityStamp) phaseCapacities.push(invoked.capacityStamp);
        let verdict = verifyManifestReport({ manifest: files, nonce, exitCode: invoked.exitCode,
          report: invoked.report, killedFile: invoked.killedFile, hangBudgetMs: invoked.hangBudgetMs,
          hangActiveMs: invoked.hangActiveMs, hangWallMs: invoked.hangWallMs });
        evidenceReceipts.push(...invoked.evidenceReceipts);
        interruptions.push(...invoked.interruptions);
        failureWindows.push(...measuredFailureWindows(invoked.report, nonce));
        const stranded = opts.allowStrandedRecovery === false ? undefined : strandedSingleForkFiles(files, nonce, invoked);
        if (stranded) {
          const first = invoked.report!;
          if (verdict.meta.failingTests) retainedFirstVerdict = verdict;
          const retryNonce = randomBytes(16).toString("hex");
          recovery = { firstNonce: nonce, firstReportPath: reportPath, retryNonce, files: stranded };
          nonce = retryNonce;
          reportPath = join(dir, `test-manifest-report-${nonce}.json`);
          const retryCommand = singleForkRetryCommand(configuredCommand, cwd, stranded, files.filter(f => !stranded.includes(f)));
          const listed = await verificationPhase("continuation-discovery", `${nonce}${LISTING_INVOCATION_SUFFIX}`, join(dir, `listing-${nonce}.json`), () => discoverTestManifest(retryCommand, cwd, { dir, nonce, env, configuredCommand, continuation: true,
            overallCeilingMs: opts.overallCeilingMs, evidence }), recovery.firstNonce);
          evidenceReceipts.push(...listed.evidenceReceipts);
          if (listed.files.length !== stranded.length || listed.files.some(f => !stranded.includes(f)))
            throw new Error("single fork retry discovery does not match the stranded set");
          writeFileSync(join(dir, `test-manifest-expected-${nonce}.json`), JSON.stringify({ nonce, files: stranded,
            firstNonce: recovery.firstNonce, listingCommand: listed.listing, verification }, null, 2) + "\n");
          spawnedCommand = `${retryCommand}${listed.separator} --reporter=${shq(reporterPath)} --outputFile=${shq(reportPath)}`;
          invoked = await verificationPhase("continuation", nonce, reportPath, () => runManifestedTest(spawnedCommand, cwd, {
            phase: "continuation", configuredCommand,
            evidence, manifest: stranded, nonce, reportPath, env,
            ...hangBudget,
          }), recovery.firstNonce);
          if (invoked.capacityStamp) phaseCapacities.push(invoked.capacityStamp);
          evidenceReceipts.push(...invoked.evidenceReceipts);
          interruptions.push(...invoked.interruptions);
          failureWindows.push(...measuredFailureWindows(invoked.report, nonce));
          verdict = verifyContinuedManifestReport({ manifest: files, report: first, verdict }, { manifest: stranded, nonce, exitCode: invoked.exitCode,
            report: invoked.report, killedFile: invoked.killedFile, hangBudgetMs: invoked.hangBudgetMs,
            hangActiveMs: invoked.hangActiveMs, hangWallMs: invoked.hangWallMs });
          verdict.details = `single fork retry ${nonce} after worker RPC timeout in ${recovery.firstNonce}: ${verdict.details}`;
        }
        // Preserve the validator's verdict and classification; runner evidence only explains it.
        const evidenceReceipt = invoked.evidenceReceipt;
        const evidenceRoot = opts.evidence?.artifactDir ?? dir;
        const stdoutPath = join(evidenceRoot, evidenceReceipt.stdout.path);
        const stderrPath = join(evidenceRoot, evidenceReceipt.stderr.path);
        const stdoutTail = Buffer.from(redactGateOutput(invoked.stdout, env, spawnedCommand)).subarray(-16 * 1024);
        const stderrTail = Buffer.from(redactGateOutput(invoked.stderr, env, spawnedCommand)).subarray(-16 * 1024);
        const report = invoked.report?.nonce === nonce ? invoked.report : undefined;
        const neverStarted = report ? files.filter(file => !(file in report.started)).length : "unknown";
        const errors = report?.certificate?.errors;
        const reporterErrors = typeof errors === "number" && Number.isInteger(errors) && errors >= 0 ? errors : "unknown";
        const reportedDiagnostics = report?.certificate?.diagnostics;
        const runnerErrors = Array.isArray(reportedDiagnostics) ? reportedDiagnostics.filter(error => typeof error === "string") : [];
        const diagnostics = !verdict.pass
          ? `\nclassification: ${verdict.meta.classification ?? "unknown"}; runner-level diagnostic: never-started ${neverStarted}; reporter errors ${reporterErrors}; runner vitest`
            + [...runnerErrors,
              stdoutTail.toString(), stderrTail.toString()].filter(Boolean).map(text => `\n${text}`).join("")
          : "";
        // The interruption is reported beside the verdict, never folded into it or into raw wall service.
        const interrupted = interruptions.length
          ? `\nhost interruptions: ${interruptions.map(i => `${i.kind} ${Math.round(i.wallMs)}ms wall / ${Math.round(i.monoMs)}ms monotonic, ${Math.round(i.subtractedMs)}ms subtracted`).join("; ")}`
          : "";
        return withInterruptionVerdict({ phaseCapacities, evidenceReceipt, evidenceReceipts, pass: verdict.pass, kind: verdict.kind,
          details: verdict.details + interrupted + diagnostics,
          classification: verdict.meta.classification as "infra" | "regression" | undefined,
          meta: { ...verdict.meta, nonce, manifest: files, manifestPath, listingCommand: invocation.listing, verification,
            ...(recovery ? { recovery, retryable: false } : {}), ...(interruptions.length ? { interruptions } : {}),
            ...(!verdict.pass && failureWindows.length ? { failureWindows } : {}),
            spawnedCommand, processExit: invoked.exitCode, pid: invoked.pid, stdoutPath, stderrPath },
          exitCode: invoked.exitCode ?? -1, reportPath });
      } catch (error) {
        const invocationRefused = error instanceof GateInvocationRefusal;
        const evidenceReceipt = (error as { evidenceReceipt?: GateEvidenceReceipt })?.evidenceReceipt;
        if (evidenceReceipt) evidenceReceipts.push(...((error as { evidenceReceipts?: GateEvidenceReceipt[] }).evidenceReceipts ?? [evidenceReceipt]));
        return withInterruptionVerdict({ phaseCapacities, evidenceReceipt, evidenceReceipts, pass: false, kind: retainedFirstVerdict?.kind ?? "infra", classification: retainedFirstVerdict?.kind === "work" ? "regression" : "infra", exitCode: -1, reportPath,
          details: (retainedFirstVerdict ? `${retainedFirstVerdict.details}\n` : "") + (recovery ? `single fork retry ${recovery.retryNonce} after ${recovery.firstNonce}: ` : "") + (error instanceof Error ? error.message : String(error)),
          meta: { ...(retainedFirstVerdict?.meta ?? { classification: "infra", infra: true }), ...(retainedFirstVerdict ? { firstPass: retainedFirstVerdict.meta } : {}), ...(invocationRefused ? { invocationRefused: error.step, retryable: false } : { manifestDiscoveryFailed: true }), spawnedCommand, verification,
            ...(recovery ? { recovery, retryable: false } : {}), ...(manifestPath ? { manifestPath } : {}),
            ...(interruptions.length ? { interruptions } : {}), ...(failureWindows.length ? { failureWindows } : {}) } });
      }
    });
  } catch (error) {
    const job = error as { verificationJobPath?: string; verificationJob?: unknown };
    return { phaseCapacities, pass: false, kind: "infra", classification: "infra", exitCode: -1, reportPath,
      details: error instanceof Error ? error.message : String(error),
      meta: { infra: true, classification: "infra", retryable: false,
        verificationJobPath: job.verificationJobPath, verificationJob: job.verificationJob } };
  }
}
