import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { verificationPhase, withVerificationJob } from "../run/verification-job.js";
import { type FailureWindow, interruptedReason, LISTING_INVOCATION_SUFFIX } from "../run/recovery.js";
import { TEST_REPORTER_SOURCE } from "./test-reporter.js";
import { hostFaultMajority, type FailureHead } from "./host-fault.js";
import { shq } from "../adapters/types.js";
import {
  beginGateEvidence, captureCanRecordTests, classifyRunnerOutput, commandIdentity, normalizeRecordedTests, redactGateOutput,
  type BaselineCommand, type BaselineProvenance, type GateEvidenceOptions, type BaselineFileDuration,
} from "./baseline.js";
import type { GateEvidenceReceipt } from "../run/protocol.js";
import { FORK_CAP_ENV, GateInvocationRefusal, ROUTING_ENV_SEAMS, SUITE_PARENT_ENV, shell, shGit, resolvedCapacity, verificationProtocol, withoutGitReplacements, sameCapacity, type ShResult, type PhaseCapacityStamp } from "../run/git.js";

import type { HostClock, HostInterruption, TimeoutObservation } from "../run/host-interruption.js";
import { describeTimeout } from "../run/host-interruption.js";
export {
  CLOCK_JUMP_SLACK_MS, classifyPollGap, resetHangClocksForTests, resetSleepEvidenceForTests,
  runWithInterruptionSink, setHangClocksForTests, setSleepEvidenceForTests,
  type HangClocks, type HostInterruption, type SleepEvidence, type SleepSegment,
} from "../run/host-interruption.js";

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

/** Whether a package manager may start this command in more than one package. npm and npx can wherever package.json has
 * workspaces: an option, a variable or any of several settings files turns it on, and nothing says so reliably. pnpm and
 * yarn need an option, and any manager's option may also send the command to another directory. */
export function mayStartSeveral(cmd: string, cwd: string): boolean {
  const argv = words(cmd);
  while (/^[A-Za-z_][A-Za-z_0-9]*=/.test(argv[0] ?? "")) argv.shift();
  const [manager, ...rest] = argv;
  // npm takes its options from anywhere before `--`, the others only from before the script's name.
  const end = manager === "npm" ? rest.indexOf("--") : rest.findIndex((word) => !word.startsWith("-") && !["run", "run-script"].includes(word));
  if (["npm", "pnpm", "yarn"].includes(manager ?? "")
    && rest.slice(0, end < 0 ? undefined : end).some((word) => word.startsWith("-") && !["-s", "--silent"].includes(word))) return true;
  if (![...argv, ...words(scriptInvocation(cmd, cwd)?.body ?? "")].some((word) => ["npm", "npx"].includes(word))) return false;
  try { return JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).workspaces !== undefined; } catch { return true; }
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

export interface RecordedTestFailure {
  project: string;
  file: string;
  title: string;
  messages: string[];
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
  /** One occurrence per failed body with all of its runner messages. */
  recordedTests?: RecordedTestFailure[];
  /** Each passing body's enclosing suites and own name, only where a launch of named tests asked for them. */
  passedTitles?: string[][];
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
    /** Errors attached to nested suites, outside their test bodies. */
    suiteErrors?: number;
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

/** Extract test identities only from a clean, invocation-bound lifecycle. A first pass
 * awaiting recovery can leave files stranded; every observed completion still has to agree. */
export function reportedTestFailures(report: TestReport | undefined, nonce: string | undefined, exitCode: number,
  { allowStranded = false }: { allowStranded?: boolean } = {}): RecordedTestFailure[] | undefined {
  const certificate = report?.certificate;
  if (!report || nonce === undefined || report.nonce !== nonce || certificate?.exitCode !== exitCode
    || (exitCode !== 0 && exitCode !== 1) || certificate.errors !== 0 || certificate.suiteErrors !== 0
    || !Array.isArray(certificate.diagnostics) || certificate.diagnostics.length || report.duplicateCompletions?.length) return;

  const requested = new Set(report.requested);
  const stranded = report.requested.some(file => !Object.hasOwn(report.completed, file));
  if (requested.size !== report.requested.length || Object.keys(report.started).some(file => !requested.has(file))
    || (!allowStranded && stranded)) return;

  const failures: RecordedTestFailure[] = [];
  for (const file of Object.keys(report.completed).sort()) {
    const { tests, status, recordedTests } = report.completed[file]!;
    if (!requested.has(file) || !Object.hasOwn(report.started, file) || !tests
      || !Number.isSafeInteger(tests.failed) || tests.failed < 0
      || (status === "failed") !== (tests.failed > 0)
      || !Array.isArray(recordedTests) || recordedTests.length !== tests.failed) return;
    for (const failure of recordedTests) {
      if (!failure || failure.file !== file || typeof failure.project !== "string" || typeof failure.title !== "string"
        || !Array.isArray(failure.messages) || failure.messages.some(message => typeof message !== "string")) return;
      failures.push(failure);
    }
  }
  if (exitCode === 0 ? failures.length > 0 : failures.length === 0 && !stranded) return;
  return failures;
}

interface ReportedFailurePhase {
  manifest: readonly string[];
  nonce: string;
  report: TestReport | undefined;
  process: ShResult;
  verdict: ManifestVerdict;
}

export interface ManifestForgivenessBaseline {
  entry: BaselineCommand;
  provenance?: BaselineProvenance;
}

function testFailureKey(failure: RecordedTestFailure): string {
  return JSON.stringify([failure.project, failure.file, failure.title, failure.messages]);
}

/** R414/R419. Match occurrences only after the discovery and report phases establish eligibility. */
export function compareManifestFailures(verdict: ManifestVerdict, input: {
  baseline: ManifestForgivenessBaseline | undefined;
  command: string;
  checkout: string;
  env: NodeJS.ProcessEnv;
  phases: readonly ReportedFailurePhase[];
  listings: readonly ShResult[];
  interrupted: boolean;
  candidate?: boolean;
}): ManifestVerdict {
  const entry = input.baseline?.entry;
  if (verdict.kind !== "work" || verdict.meta.infra || !entry?.exitCode || entry.infra || entry.invalidCause
    || entry.missingCommand || entry.partial || entry.signalExit) return verdict;
  if (!Array.isArray(entry.recordedTests)) return { ...verdict,
    details: verdict.details + "\nThe red baseline has no recorded tests. Capture a new baseline with a new run." };
  if (input.interrupted || entry.commandIdentity !== commandIdentity(input.command) || !entry.capacity) return verdict;

  const { phases, listings } = input;
  const completeProcess = (process: ShResult) => {
    const output = process.stdout + "\n" + process.stderr;
    return sameCapacity(entry.capacity, process.capacity) && captureCanRecordTests(process, output)
      && classifyRunnerOutput(output, process.code) !== "infra";
  };
  if (listings.length !== phases.length || !listings.every(listing => listing.code === 0 && completeProcess(listing))) return verdict;

  const first = phases[0];
  const continuation = phases[1];
  if (!first || phases.length > 2) return verdict;
  if (input.candidate && typeof entry.fileCount === "number" && first.manifest.length < entry.fileCount) return verdict;
  if (continuation) {
    // A candidate's final exit must support its durable proof. Keep the existing red if the
    // continuation itself exited green after the first pass recorded a red.
    if (input.candidate && continuation.process.code === 0) return verdict;
    const missing = first.manifest.filter(file => !Object.hasOwn(first.report?.completed ?? {}, file));
    if (!missing.length || continuation.manifest.length !== missing.length
      || !missing.every(file => continuation.manifest.includes(file))) return verdict;
  }

  const failures: RecordedTestFailure[] = [];
  const evidence: Array<FailureEvidence | undefined> = [];
  for (const phase of phases) {
    if (phase.verdict.kind !== "work" && phase.verdict.kind !== "pass") return verdict;
    const { report, process, manifest } = phase;
    if (!completeProcess(process) || !report || report.requested.length !== manifest.length
      || !manifest.every(file => report.requested.includes(file))) return verdict;
    const reported = reportedTestFailures(report, phase.nonce, process.code,
      { allowStranded: phase === first && continuation !== undefined });
    if (!reported) return verdict;
    failures.push(...reported);
    for (const [file, completion] of Object.entries(report.completed).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      completion.recordedTests?.forEach(({ title }, index) => {
        const item = Array.isArray(completion.evidence) ? completion.evidence[index] : undefined;
        evidence.push(isFailureEvidence(item) && item.test === `${file} > ${title}` ? item : undefined);
      });
    }
  }
  if (!failures.length) return verdict;

  const remaining = new Map<string, number>();
  for (const recorded of entry.recordedTests) {
    if (!recorded || typeof recorded.project !== "string" || typeof recorded.file !== "string"
      || typeof recorded.title !== "string" || !Array.isArray(recorded.messages)
      || recorded.messages.some(message => typeof message !== "string")) return verdict;
    const key = testFailureKey(recorded);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }

  const fresh: string[] = [];
  const forgiven: string[] = [];
  const failingFiles = new Set<string>();
  const failureEvidence: FailureEvidence[] = [];
  normalizeRecordedTests(failures, input.checkout, input.env).forEach((failure, index) => {
    const { file, title, project, messages } = failure;
    const name = `FAIL ${file} > ${title}${project ? ` [${project}]` : ""}${messages.length ? ": " + messages.join("\n") : ""}`
      .trimEnd().replaceAll("\0", "\\0");
    const key = testFailureKey(failure);
    const count = remaining.get(key) ?? 0;
    if (count > 0) {
      remaining.set(key, count - 1);
      forgiven.push(name);
    } else {
      fresh.push(name);
      failingFiles.add(file);
      const item = evidence[index];
      if (item) failureEvidence.push(item);
    }
  });

  const provenance = input.baseline?.provenance;
  const meta = { classification: "regression", killTextRead: true, forgivenFingerprints: forgiven,
    ...(provenance ? { baselineProvenance: provenance } : {}) };
  const count = `${forgiven.length} baseline-recorded failure occurrence(s)`;
  if (!fresh.length) return { kind: "pass", pass: true, details: `only ${count} (forgiven)`, meta };
  return { kind: "work", pass: false,
    details: `new failing tests vs baseline:\n${fresh.join("\n")}\n\n${count}`,
    meta: { ...meta, freshFingerprints: fresh, failingTests: fresh, failingFiles: [...failingFiles].sort(), failureEvidence } };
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

export interface ManifestRunResult {
  process: ShResult;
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
  timeout?: TimeoutObservation;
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
  let hangTimeout: TimeoutObservation | undefined;
  const interruptions: HostInterruption[] = [];
  const checkHang = (clock: HostClock, atCeiling: boolean) => {
    const report = readTestReport(opts.reportPath);
    if (!report || report.nonce !== opts.nonce) return;
    for (const file of opts.manifest) {
      const startedAt = report.started[file];
      if (startedAt === undefined || file in report.completed) continue;
      const budget = opts.changedPaths?.has(file) ? overallCeilingMs
        : Math.min(overallCeilingMs, Math.max(hangBudgetFloorMs, fileHangBudgetMs(file, opts.baselineDurations, overallCeilingMs, opts.longestFile)));
      const wallMs = clock.wallNow - startedAt;
      const activeMs = wallMs - clock.suspendedSince(startedAt);
      if (activeMs >= budget || (atCeiling && budget === overallCeilingMs)) {
        killedFile = file;
        hangBudgetMs = budget;
        hangActiveMs = activeMs;
        hangWallMs = wallMs;
        hangTimeout = clock.timeout(budget, budget, startedAt);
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
      evidence.observe(killedFile && receipt.outcome === "cancelled" ? { ...receipt, outcome: "timed-out" } : receipt);
    },
    env, signal: controller.signal,
    deadlineCheckMs: pollMs,
    onDeadlineCheck: checkHang,
    onHostInterruption: gap => interruptions.push(gap),
    onSpawn: childPid => { pid = childPid; },
  }).then((result) => {
    const evidenceReceipt = evidence.finish(result.stdout, result.stderr);
    return {
      process: result,
      evidenceReceipt, evidenceReceipts: [...evidence.history, evidenceReceipt],
      ...(opts.phase ? { capacityStamp: { phase: opts.phase, nonce: opts.nonce, capacity: pid === undefined ? undefined : result.capacity } } : {}),
      exitCode: result.signalExit || result.timedOut ? undefined : result.code,
      stdout: result.stdout, stderr: result.stderr,
      report: readTestReport(opts.reportPath), killedFile, hangBudgetMs, hangActiveMs, hangWallMs, interruptions, pid, timeout: hangTimeout ?? result.timeout,
    };
  }).catch((error: unknown) => {
    if (error instanceof Error && (!(error instanceof GateInvocationRefusal) || error.step === "closing")) {
      const evidenceReceipt = evidence.finish();
      Object.assign(error, { evidenceReceipt, evidenceReceipts: [...evidence.history, evidenceReceipt] });
    }
    throw error;
  });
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

export interface DiscoveredManifest { process: ShResult; interruptions: HostInterruption[]; files: string[]; listing: string; separator: string; listingExit: number | undefined; listingStdout: string; evidenceReceipt: GateEvidenceReceipt; evidenceReceipts: GateEvidenceReceipt[] }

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
  const discoveryError = (message: string) => Object.assign(
    new Error(message + (listed.timeout ? `\ntimeout: ${describeTimeout(listed.timeout)}` : "")),
    { evidenceReceipt: listed.evidenceReceipt, evidenceReceipts: listed.evidenceReceipts, timeout: listed.timeout },
  );
  if (listed.exitCode !== 0) throw discoveryError(`vitest cannot list files (exit ${listed.exitCode ?? "signal"}): ${listed.stderr || listed.stdout}`);
  let files: string[];
  try {
    const rows: unknown = JSON.parse(listed.stdout.slice(listed.stdout.indexOf("[")));
    if (!Array.isArray(rows) || !rows.every((r) => typeof r?.file === "string")) throw new Error("invalid listing");
    files = [...new Set(rows.map((r) => toManifestPath(r.file, cwd)))].sort();
  } catch { throw discoveryError(`vitest cannot list files: invalid JSON listing: ${listed.stdout}`); }
  if (!files.length) throw discoveryError("vitest cannot list files: empty manifest");
  return { process: listed.process, interruptions: listed.interruptions, files, listing: invocation.listing, separator: invocation.separator, listingExit: listed.exitCode, listingStdout: listed.stdout, evidenceReceipt: listed.evidenceReceipt, evidenceReceipts: listed.evidenceReceipts };
}

/** The baseline capture's reading of the same seam: the manifest's file count, or null when the
 * runner cannot list (a null compares nothing — it never manufactures a deficit). The suite is not
 * run here; the capture already ran it once. */
export async function manifestFileCount(cmd: string, cwd: string, evidence?: GateEvidenceOptions, gate?: string): Promise<number | null> {
  const files = await captureTestManifest(cmd, cwd, { evidence, gate });
  return files && ownFileCount(files);
}

/** BASELINE-COUNTS-WORKTREES-2390: the baseline lists the main checkout while workers fill theirs below .tickmarkr/.
 * A runner that does not exclude that folder lists those copies too, and no single checkout can ever reach the sum. */
export const ownFileCount = (files: readonly string[]): number => files.filter((file) => !file.startsWith(".tickmarkr/")).length;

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

/** The forks pool runs the parallel files before the single-fork files. Recover at that
 * boundary only when the reports account for every parallel file and no single-fork file started. */
function strandedSingleForkFiles(files: string[], nonce: string, run: ManifestRunResult, allowCleanRed: boolean): string[] | undefined {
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
  const cleanRed = allowCleanRed && reportedTestFailures(r, nonce, run.exitCode, { allowStranded: true })?.length;
  if (!Array.isArray(diagnostics) || (!diagnostics.length && !cleanRed) || r.certificate.errors !== diagnostics.length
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
  forgivenessBaseline?: ManifestForgivenessBaseline;
  candidate?: boolean;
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
        const listings = [invocation.process];
        let listingInterrupted = invocation.interruptions.length > 0;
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
        const phases: ReportedFailurePhase[] = [{ manifest: files, nonce, report: invoked.report, process: invoked.process, verdict }];
        const cleanRecovery = opts.forgivenessBaseline?.entry;
        const hasRecordedRed = cleanRecovery?.exitCode === 1
          && Array.isArray(cleanRecovery.recordedTests) && cleanRecovery.recordedTests.length > 0;
        const stranded = opts.allowStrandedRecovery === false ? undefined
          : strandedSingleForkFiles(files, nonce, invoked, hasRecordedRed);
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
          listings.push(listed.process);
          listingInterrupted ||= listed.interruptions.length > 0;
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
          const retryInput = { manifest: stranded, nonce, exitCode: invoked.exitCode, report: invoked.report,
            killedFile: invoked.killedFile, hangBudgetMs: invoked.hangBudgetMs,
            hangActiveMs: invoked.hangActiveMs, hangWallMs: invoked.hangWallMs };
          phases.push({ ...retryInput, process: invoked.process, verdict: verifyManifestReport(retryInput) });
          verdict = verifyContinuedManifestReport({ manifest: files, report: first, verdict }, retryInput);
          const cause = first.certificate?.diagnostics?.length ? "worker RPC timeout in" : "stranded first pass";
          verdict.details = `single fork retry ${nonce} after ${cause} ${recovery.firstNonce}: ${verdict.details}`;
        }
        if (opts.forgivenessBaseline) verdict = compareManifestFailures(verdict, {
          baseline: opts.forgivenessBaseline, command: configuredCommand, checkout: realpathSync(cwd), env,
          phases, listings, interrupted: listingInterrupted || interruptions.length > 0, candidate: opts.candidate,
        });
        // A matched report already names the fresh failures and their evidence. Raw output carries
        // both halves and belongs in the invocation artifacts.
        const compared = verdict.meta.killTextRead === true;
        if (compared && recovery) verdict.details = `single fork retry ${nonce} after ${recovery.firstNonce}: ${verdict.details}`;
        // Preserve the validator's verdict and classification when the report could not be compared.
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
        const diagnostics = !verdict.pass && !compared
          ? `\nclassification: ${verdict.meta.classification ?? "unknown"}; runner-level diagnostic: never-started ${neverStarted}; reporter errors ${reporterErrors}; runner vitest`
            + [...runnerErrors,
              stdoutTail.toString(), stderrTail.toString()].filter(Boolean).map(text => `\n${text}`).join("")
          : "";
        // The interruption is reported beside the verdict, never folded into it or into raw wall service.
        const interrupted = interruptions.length
          ? `\nhost interruptions: ${interruptions.map(i => `${i.kind} ${Math.round(i.wallMs)}ms wall / ${Math.round(i.monoMs)}ms monotonic, ${Math.round(i.subtractedMs)}ms subtracted`).join("; ")}`
          : "";
        return withInterruptionVerdict({ phaseCapacities, evidenceReceipt, evidenceReceipts, pass: verdict.pass, kind: verdict.kind,
          details: verdict.details + (invoked.timeout ? `\ntimeout: ${describeTimeout(invoked.timeout)}` : "") + interrupted + diagnostics,
          classification: verdict.meta.classification as "infra" | "regression" | undefined,
          meta: { ...verdict.meta, nonce, manifest: files, manifestPath, listingCommand: invocation.listing, verification,
            ...(recovery ? { recovery, retryable: false } : {}), ...(interruptions.length ? { interruptions } : {}),
            ...(!verdict.pass && failureWindows.length ? { failureWindows: compared
              ? failureWindows.filter(window => (verdict.meta.failingFiles as string[]).includes(window.file)) : failureWindows } : {}),
            ...(invoked.timeout ? { timeout: invoked.timeout } : {}),
            spawnedCommand, processExit: invoked.exitCode, pid: invoked.pid, stdoutPath, stderrPath },
          exitCode: invoked.exitCode ?? -1, reportPath });
      } catch (error) {
        const invocationRefused = error instanceof GateInvocationRefusal;
        const failed = error as { evidenceReceipt?: GateEvidenceReceipt; evidenceReceipts?: GateEvidenceReceipt[]; timeout?: TimeoutObservation } | undefined;
        const evidenceReceipt = failed?.evidenceReceipt;
        if (evidenceReceipt) evidenceReceipts.push(...(failed?.evidenceReceipts ?? [evidenceReceipt]));
        return withInterruptionVerdict({ phaseCapacities, evidenceReceipt, evidenceReceipts, pass: false, kind: retainedFirstVerdict?.kind ?? "infra", classification: retainedFirstVerdict?.kind === "work" ? "regression" : "infra", exitCode: -1, reportPath,
          details: (retainedFirstVerdict ? `${retainedFirstVerdict.details}\n` : "") + (recovery ? `single fork retry ${recovery.retryNonce} after ${recovery.firstNonce}: ` : "") + (error instanceof Error ? error.message : String(error)),
          meta: { ...(retainedFirstVerdict?.meta ?? { classification: "infra", infra: true }), ...(retainedFirstVerdict ? { firstPass: retainedFirstVerdict.meta } : {}), ...(invocationRefused ? { invocationRefused: error.step, retryable: false } : { manifestDiscoveryFailed: true }), spawnedCommand, verification,
            ...(recovery ? { recovery, retryable: false } : {}), ...(manifestPath ? { manifestPath } : {}),
            ...(failed?.timeout ? { timeout: failed.timeout } : {}),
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
