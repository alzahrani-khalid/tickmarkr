import { randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { shq } from "../adapters/types.js";
import type { Baseline, GateEvidenceOptions } from "../gates/baseline.js";
import { fileCountDeficit } from "../gates/baseline.js";
import { canonicalJson, isInfraResult } from "../gates/cache.js";
import {
  errorsAccounted,
  compareManifestFailures, isVitestTestCommand, manifestChildEnv, readTestReport, toManifestPath, verifyContinuedManifestReport,
  verifyManifestReport, type TestReport,
} from "../gates/test-manifest.js";
import { missedLimits, onlyMissedLimits } from "../gates/coverage-limit.js";
import { RUNNER_INFRA_DIAGNOSTIC_RE, timeoutShaped } from "../gates/timeout-shaped.js";
import { buildTestCostRow, type TestCostRow } from "../gates/test-cost.js";
import type { VerificationJobReport } from "./verification-job.js";
import { ExecutionBudgetExceeded, executionSignal, withoutExecutionBudget } from "./execution-budget.js";
import { combinePhaseCapacities, gitSync, inventoryDependencyLinks, rawGitBytes, readCapacity, verificationProtocol, removeWorktree, sameCapacity, shGit, withoutGitReplacements, type GateInvocationClose } from "./git.js";
import { candidateForgiveness, readVerificationCommandRecord, type IntegrationRefState, type MergeOutcome, type MergeSeam, type MergeStep, type TipVerifyResult } from "./merge.js";
import { GateEvidenceReceiptSchema, type GateEvidenceReceipt } from "./protocol.js";
import {
  StackRefParked, withPreparedStackRefs, type StackRefOperation as OwnedRefOperation,
  type StackRefQualification, type StackRefTransactionKey,
} from "./stack-ref-transaction.js";
import { MASK } from "./redact.js";
import { failureDisposition, LISTING_INVOCATION_SUFFIX } from "./recovery.js";
import {
  createStackProofProducer, type StackCompletion, type StackProofAuthorization, type StackProofClosing,
  type StackProofDecision, type StackProofJob, type StackProofOpening,
} from "./stack-proof.js";
import {
  cancellableTipBattery, candidateCheckoutWitness, EXACT_CANDIDATE_WITNESS, openVerificationCheckout,
  regularBytes, sha256, type CandidateInvocation,
} from "./verification-checkout.js";

export interface VerifyCandidateOptions {
  repo: string;
  runDir: string;
  job: StackProofJob;
  /** The caller's trusted, provisioned T2 producer directory. */
  proofDirectory: string;
  baseline?: Baseline;
  signal?: AbortSignal;
  evidence?: Pick<GateEvidenceOptions, "env" | "quotaBytes">;
  /** Staged caller persistence. All callbacks run while the payload waits for its grant. */
  register?: (opening: StackProofOpening, admission: CandidateAdmission) => void;
  onStart?: (commands: Record<string, string>) => void;
  recoverTimeout?: true;
  /** Runs after authorization while the child is still waiting for its opening grant. */
  afterAuthorize?: (invocation: Readonly<CandidateInvocation>) => void | Promise<void>;
}

export interface CandidateAdmission {
  verificationJobId?: string;
  capacity: CandidateInvocation["capacity"];
  verification: ReturnType<typeof verificationProtocol>;
  dependencies: ReturnType<typeof inventoryDependencyLinks>;
  dependencyTarget?: string;
  gitNoReplaceObjects: "1";
}

export type CandidateVerification =
  | { kind: "green" | "forgiven"; gates: TipVerifyResult[]; proofs: StackCompletion[] }
  | { kind: "failed" | "unproved" | "cancelled"; gates: TipVerifyResult[]; details: string;
      proofs?: StackCompletion[]; retryable?: true; timeoutRecovery?: true; continued?: true };

export function candidateTimeoutShaped(row: TipVerifyResult): boolean {
  return row.meta?.retryable !== false
    && failureDisposition({ pass: row.pass, meta: { ...row.meta, classification: row.cause ?? row.meta?.classification } }) === "behavioral"
    && timeoutShaped(row.details) && RUNNER_INFRA_DIAGNOSTIC_RE.test(row.details);
}

type Execution = {
  invocation: CandidateInvocation;
  opening: StackProofOpening;
  ticket: StackProofAuthorization;
  measured?: GateInvocationClose;
  admission?: CandidateAdmission;
  loads?: number[];
  sampleTimer?: NodeJS.Timeout;
  close?: {
    receipt: StackProofClosing["receipt"];
    measured: GateInvocationClose;
    listing?: { files: string[]; bytes: string; path: string };
    report?: { contents: TestReport; sha256: string; path: string };
  };
};
type Completed = Execution & { close: NonNullable<Execution["close"]> };
type ManifestPlan = {
  manifest: Extract<StackProofDecision["manifest"], { kind: "complete" }>;
  verdict: ReturnType<typeof verifyManifestReport>;
  missed: readonly string[];
  reportPhases: Parameters<typeof compareManifestFailures>[1]["phases"];
  listings: Parameters<typeof compareManifestFailures>[1]["listings"];
  retain(): void;
};

const listingRole = (role: CandidateInvocation["role"]): boolean => role === "discovery" || role === "continuation-discovery";
const completed = (entry: Execution): entry is Completed => entry.close !== undefined;
const output = ({ close, invocation }: Completed): string =>
  (close.measured.result.stdout + "\n" + close.measured.result.stderr).split(invocation.cwd).join("");

function receiptIdentity(receipt: GateEvidenceReceipt): StackProofClosing["receipt"] | undefined {
  const parsed = GateEvidenceReceiptSchema.safeParse(receipt);
  if (!parsed.success || !parsed.data.nonce) return undefined;
  const { invocationId, nonce, subject, termination } = parsed.data;
  return { invocationId, nonce: nonce!, subject, termination };
}

function retainBytes(path: string, expected: string, contents?: string): void {
  const fd = openSync(path, contents === undefined
    ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK : "wx", 0o600);
  try {
    if (contents !== undefined) writeFileSync(fd, contents);
    else if (sha256(readFileSync(fd)) !== expected) throw new Error("candidate manifest artifact changed after close");
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function captureManifestInput(entry: Execution, measured: GateInvocationClose, runDir: string): Pick<NonNullable<Execution["close"]>, "listing" | "report"> {
  const { invocation } = entry;
  if (invocation.role === "scripted") return {};
  const { nonce, env } = invocation;
  const path = env.TICKMARKR_TEST_REPORT;
  if (!path || env.TICKMARKR_TEST_NONCE !== nonce) return {};
  if (listingRole(invocation.role)) {
    if (measured.result.code !== 0) return {};
    const source = measured.result.stdout;
    const rows: unknown = JSON.parse(source.slice(source.indexOf("[")));
    if (!Array.isArray(rows) || !rows.length || !rows.every(row => typeof row?.file === "string")) return {};
    const files = rows.map(row => toManifestPath(row.file, invocation.cwd)).sort();
    if (new Set(files).size !== files.length || files.some(file => !file || file.split("/").some(part => !part || part === "." || part === ".."))) return {};
    const bytes = JSON.stringify({ invocationId: nonce, command: invocation.actualCommand, exitCode: 0,
      stdoutSha256: sha256(source), files }) + "\n";
    return { listing: { files, bytes, path: join(runDir, `candidate-listing-${nonce}.json`) } };
  }
  if (path !== join(runDir, `test-manifest-report-${nonce}.json`)) return {};
  const bytes = regularBytes(path);
  new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const hash = sha256(bytes);
  const contents = readTestReport(path);
  const { code, stdout, stderr } = measured.result, reported = contents?.certificate?.exitCode;
  // Vitest checks a limit on coverage after its report is written.
  if (!contents || contents.nonce !== nonce || (reported !== code && !(invocation.role === "first-pass" && onlyMissedLimits(reported, code, stdout + "\n" + stderr)))) return {};
  return { report: { contents, sha256: hash, path } };
}

function hasFiles(actual: string[], expected: string[]): boolean {
  return actual.length === expected.length && new Set(actual).size === expected.length && actual.every(file => expected.includes(file));
}

function planManifest(phases: Completed[], final: Completed, runDir: string): ManifestPlan | undefined {
  const [discovery, first, rediscovery, retry] = phases;
  if (!discovery || !first || discovery.invocation.role !== "discovery" || first.invocation.role !== "first-pass"
    || discovery.invocation.nonce !== first.invocation.nonce + LISTING_INVOCATION_SUFFIX
    || !first.invocation.verificationJobId || phases.some(entry => entry.invocation.verificationJobId !== first.invocation.verificationJobId)) return undefined;
  const listing = discovery.close.listing;
  const initial = first.close.report;
  if (!listing || !initial || !hasFiles(initial.contents.requested, listing.files)
    || Object.keys(initial.contents.started).some(file => !listing.files.includes(file))) return undefined;
  const manifest = listing.files;
  const missed = final === first ? missedLimits(output(first)) : [];
  const firstInput = { manifest, report: initial.contents, nonce: first.invocation.nonce, exitCode: first.close.measured.result.code, missed };
  const firstVerdict = verifyManifestReport(firstInput);
  const reports = [{ invocationId: first.invocation.invocationId, sha256: initial.sha256 }];
  const reportPhases: ManifestPlan["reportPhases"][number][] = [{ ...firstInput, process: first.close.measured.result, verdict: firstVerdict }];
  const listings = [discovery.close.measured.result];
  let continuation: typeof reports[number] | undefined;
  let verdict = firstVerdict;
  const required = [{ path: listing.path, sha256: sha256(listing.bytes), contents: listing.bytes },
    { path: initial.path, sha256: initial.sha256 }];
  if (phases.length === 2 && final === first) {
    if (!hasFiles(Object.keys(initial.contents.completed), manifest)
      || !errorsAccounted(initial.contents)) return undefined;
  } else {
    if (phases.length !== 4 || !rediscovery || !retry || final !== retry
      || rediscovery.invocation.role !== "continuation-discovery" || retry.invocation.role !== "continuation"
      || rediscovery.invocation.nonce !== retry.invocation.nonce + LISTING_INVOCATION_SUFFIX
      || rediscovery.invocation.parentNonce !== first.invocation.nonce || retry.invocation.parentNonce !== first.invocation.nonce) return undefined;
    const listed = rediscovery.close.listing;
    const report = retry.close.report;
    const stranded = manifest.filter(file => !Object.hasOwn(initial.contents.completed, file));
    if (!listed || !report || !stranded.length || !hasFiles(listed.files, stranded)
      || !hasFiles(report.contents.requested, stranded) || !hasFiles(Object.keys(report.contents.started), stranded)
      || !hasFiles(Object.keys(report.contents.completed), stranded)
      || Object.keys(initial.contents.completed).some(file => !manifest.includes(file))) return undefined;
    const retryInput = { manifest: stranded, report: report.contents, nonce: retry.invocation.nonce, exitCode: retry.close.measured.result.code };
    verdict = verifyContinuedManifestReport({ manifest, report: initial.contents, verdict: firstVerdict }, retryInput);
    reportPhases.push({ ...retryInput, process: retry.close.measured.result, verdict: verifyManifestReport(retryInput) });
    listings.push(rediscovery.close.measured.result);
    continuation = { invocationId: rediscovery.invocation.invocationId, sha256: sha256(listed.bytes) };
    required.push({ path: listed.path, sha256: continuation.sha256, contents: listed.bytes }, { path: report.path, sha256: report.sha256 });
    reports.push({ invocationId: retry.invocation.invocationId, sha256: report.sha256 });
  }
  return {
    manifest: { kind: "complete", expectedFiles: manifest.length, completedFiles: manifest.length,
      listing: { invocationId: discovery.invocation.invocationId, sha256: sha256(listing.bytes) },
      ...(continuation ? { continuationListing: continuation } : {}), reports },
    verdict, missed, reportPhases, listings,
    retain() {
      for (const item of required) retainBytes(item.path, item.sha256, item.contents);
      const fd = openSync(runDir, constants.O_RDONLY | constants.O_DIRECTORY);
      try { fsyncSync(fd); } finally { closeSync(fd); }
    },
  };
}

function verifiedReceipts(row: TipVerifyResult, phases: Execution[]): Completed[] | undefined {
  if (!row.evidenceReceipt || !row.evidenceReceipts || !phases.length || !phases.every(completed)
    || row.evidenceReceipts.length !== phases.length) return undefined;
  if (!phases.every((phase, i) => isDeepStrictEqual(receiptIdentity(row.evidenceReceipts![i]!), phase.close.receipt))
    || !isDeepStrictEqual(receiptIdentity(row.evidenceReceipt), phases.at(-1)!.close.receipt)) return undefined;
  return phases;
}

type GateAssessment =
  | { kind: "green" | "forgiven" | "failed"; phases: Completed[]; decision: StackProofDecision; retain?: () => void }
  | { kind: "unproved" | "failed"; details: string };

function assessGate(row: TipVerifyResult, invocations: Map<string, Execution>, manifested: boolean,
  baseline: Baseline | undefined, runDir: string, checkoutRoot: string, settling: boolean): GateAssessment {
  const phases = verifiedReceipts(row, [...invocations.values()].filter(entry => entry.invocation.gate === row.gate));
  const final = phases?.at(-1);
  const hasManifest = row.gate === "test" && manifested;
  const plan = hasManifest && phases && final ? planManifest(phases, final, runDir) : undefined;
  if (!phases || !final || (hasManifest && !plan) || isInfraResult(row) || row.exitCode !== final.close.measured.result.code) {
    return { kind: "unproved", details: row.details };
  }
  const raw = output(final);
  const entry = baseline?.commands[row.gate];
  if (plan && typeof entry?.fileCount === "number" && plan.manifest.completedFiles < entry.fileCount) {
    return { kind: "unproved", details: "candidate test is below the recorded file count" };
  }
  const manifest = plan?.manifest ?? { kind: "not-required" };
  let fingerprints: string[] | undefined;
  if (row.forgiven || !row.pass) {
    if (!hasManifest) fingerprints = candidateForgiveness(baseline, row.gate, row.cmd, raw, row.exitCode, final.invocation.capacity, checkoutRoot);
    else if (plan && entry && !baseline?.refusal) {
      const verdict = compareManifestFailures(plan.verdict, {
        baseline: { entry, provenance: baseline?.provenance }, command: row.cmd, checkout: checkoutRoot, env: process.env,
        phases: plan.reportPhases, listings: plan.listings, candidate: true, interrupted: row.meta?.interruptions !== undefined,
        missed: plan.missed,
      });
      if (verdict.pass && Array.isArray(verdict.meta.forgivenFingerprints)) fingerprints = verdict.meta.forgivenFingerprints;
    }
  }
  if (fingerprints && row.forgiven) {
    const provenance = baseline?.provenance;
    return { kind: "forgiven", phases, retain: plan?.retain, decision: { manifest, verdict: {
      kind: "forgiven", baselineSha256: sha256(canonicalJson({ entry, ...(provenance ? { provenance } : {}) })), fingerprints,
    } } };
  }
  if (!row.pass) {
    if (!settling) return { kind: "failed", details: row.details };
    if (row.exitCode <= 0 || (hasManifest && plan?.verdict.kind !== "work")) return { kind: "unproved", details: row.details };
    return { kind: "failed", phases, retain: plan?.retain, decision: { manifest, verdict: { kind: "failed" } } };
  }
  if (row.forgiven || (hasManifest ? !plan?.verdict.pass : row.exitCode !== 0 || fileCountDeficit(entry, raw, { cwd: checkoutRoot, base: baseline?.provenance?.baseRef }))) {
    return { kind: "unproved", details: "candidate passing row disagrees with its completion" };
  }
  return { kind: "green", phases, retain: plan?.retain, decision: { manifest, verdict: { kind: "green" } } };
}

/** Attach observational data from the same measured phases before releasing the checkout. */
function retainCandidateMeasurements(row: TipVerifyResult, phases: Execution[], runDir: string, cwd: string, baseline?: Baseline): TestCostRow | undefined {
  const final = phases.at(-1);
  if (!final) return;
  const verification = final.admission?.verification;
  const service = phases.reduce((ms, phase) => ms + (phase.measured?.result.durationMs ?? 0), 0);
  const loads = phases.flatMap(phase => phase.loads ?? []);
  row.meta = { ...row.meta, ...(row.cause ? { classification: row.cause } : {}), verification, durationMs: service,
    ...(loads.length ? { load1Start: loads[0], load1End: loads.at(-1), load1Max: Math.max(...loads),
      load1Mean: loads.reduce((sum, sample) => sum + sample, 0) / loads.length } : {}) };
  if (row.gate !== "test") return;
  const discovery = phases[0];
  const first = phases[1];
  const manifest = discovery?.close?.listing?.files;
  const manifested = discovery?.invocation.role === "discovery";
  const payloads = phases.filter(({ invocation }) => ["scripted", "first-pass", "continuation"].includes(invocation.role));
  const fullDurationMs = payloads.reduce((ms, phase) => ms + (phase.measured?.result.durationMs ?? 0), 0);
  Object.assign(row.meta, { fullDurationMs, reportPath: row.reportPath, nonce: row.nonce });
  if (!manifested || !discovery) return;
  const firstNonce = discovery.invocation.nonce.slice(0, -LISTING_INVOCATION_SUFFIX.length);
  const firstReportPath = join(runDir, `test-manifest-report-${firstNonce}.json`);
  const verificationJobPath = `${firstReportPath}.job.json`;
  try {
    const report = JSON.parse(regularBytes(verificationJobPath).toString()) as VerificationJobReport;
    if (report.id === discovery.invocation.verificationJobId && report.cwd === cwd
      && phases.every(({ invocation }) => report.phases.some(phase => phase.nonce === invocation.nonce && phase.phase === invocation.role))) {
      Object.assign(row.meta, { verificationJobPath, verificationJob: report,
        suiteWaitMs: report.admittedAt === undefined ? undefined : report.admittedAt - report.queuedAt });
    }
  } catch { /* Timing artifacts do not grant verdict authority. */ }
  const recovery = final.invocation.role === "continuation" ? {
    firstNonce, firstReportPath, retryNonce: final.invocation.nonce,
    files: phases[2]?.close?.listing?.files,
  } : undefined;
  const stamps = payloads.flatMap(phase => phase.invocation.role === "scripted" ? [] : [{
    phase: phase.invocation.role as "first-pass" | "continuation", nonce: phase.invocation.nonce,
    capacity: phase.measured?.receipt.confirmedStart ? phase.invocation.capacity : undefined,
  }]);
  row.capacity = combinePhaseCapacities(stamps, row.nonce, recovery);
  const capacityStamp = { phases: stamps, eligible: row.capacity !== undefined };
  const plan = phases.every(completed) && completed(final) ? planManifest(phases, final, runDir) : undefined;
  const initial = first?.close?.report;
  const initialVerdict = initial && manifest && first ? verifyManifestReport({
    manifest, report: initial.contents, nonce: first.invocation.nonce, exitCode: first.close?.measured.result.code,
  }) : undefined;
  const failureWindows = payloads.flatMap(phase => {
    const report = phase.close?.report?.contents;
    if (!report) return [];
    return Object.entries(report.completed).flatMap(([file, completion]) =>
      completion.status === "failed" && Object.hasOwn(report.started, file) ? [{ file, from: report.started[file], to: completion.at }] : []);
  });
  // A comparison with the base has already told new failures from old ones.
  Object.assign(row.meta, { ...(plan?.verdict.meta ?? initialVerdict?.meta), ...(row.meta.killTextRead === true ? row.meta : {}) }, {
    ...(failureWindows.length ? { failureWindows } : {}),
    manifest, manifestPath: join(runDir, `test-manifest-expected-${firstNonce}.json`),
    capacityStamp, ...(recovery ? { recovery, retryable: false } : {}),
    manifestCohorts: payloads.map(phase => ({
      nonce: phase.invocation.nonce, scheduling: phase.close?.report?.contents.scheduling,
      certificate: phase.close?.report?.contents.certificate,
    })),
    ...(first?.close?.report ? { firstReportPath } : {}),
  });
  try {
    return buildTestCostRow(cwd, { ...row, capacityStamp }, baseline ?? { commands: {} });
  } catch { /* Cost evidence is report-only. */ }
}

/** The candidate path is staged. The caller owns publication and supplies the run-start journal,
 * task baseline and job identity. This verifier only returns a proof after cleanup and durable seal. */
export async function verifyCandidate(options: VerifyCandidateOptions): Promise<CandidateVerification> {
  const { job, repo, proofDirectory } = options;
  const runDir = resolve(options.runDir);
  const gates: TipVerifyResult[] = [];
  let signal = options.signal ?? new AbortController().signal;
  let dir: string | undefined;
  let producer: ReturnType<typeof createStackProofProducer> | undefined;
  const invocations = new Map<string, Execution>();
  let failure: string | undefined;
  let manifested = false;
  let provenanceRefusal = false;
  let commands: Record<string, string> = {};
  let baseline: Baseline | undefined;
  let checkoutRoot = "";
  try {
    const inherited = executionSignal();
    signal = inherited ? AbortSignal.any([signal, inherited]) : signal;
    signal.throwIfAborted();
    baseline = options.baseline && structuredClone(options.baseline);
    const { runStartCommands: recorded, runStartBaseRef } = readVerificationCommandRecord(runDir);
    if (!recorded || typeof recorded !== "object" || Array.isArray(recorded)) {
      throw new Error("candidate run-start commands are unavailable");
    }
    if (runStartBaseRef !== undefined && baseline?.provenance && baseline.provenance.baseRef !== runStartBaseRef) baseline = undefined;
    for (const gate of ["build", "test", "lint"]) {
      const command = recorded[gate];
      if (command === undefined && gate !== "test") continue;
      if (typeof command !== "string" || !command.trim() || command.includes(MASK) || command.includes("\0")) {
        throw new Error(`candidate has no usable run-start ${gate} command`);
      }
      commands[gate] = command;
    }
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(job.rawS)) throw new Error("invalid raw candidate S");
    options.onStart?.(commands);
    const opened = await openVerificationCheckout(repo, job.rawS, created => { dir = created; }, signal);
    if (!opened.ok) throw new Error(opened.details);
    signal.throwIfAborted();
    const checkout = candidateCheckoutWitness(opened.dir, job.rawS);
    checkoutRoot = realpathSync(opened.dir);
    producer = createStackProofProducer(proofDirectory, job);
    const parent = producer;
    manifested = isVitestTestCommand(commands.test!, opened.dir);
    const sequence = Object.keys(commands);
    let cursor = 0;
    let active: Execution | undefined;
    let refused = false;
    const checkAdmission = (invocation: CandidateInvocation) => {
      const { gate, role, verificationJobId } = invocation;
      const phases = [...invocations.values()].filter(entry => entry.invocation.gate === gate);
      if (refused || active || gate !== sequence[cursor] || invocation.cwd !== opened.dir
        || invocation.closeKey !== job.closeKey || invocation.jobKey !== job.jobKey
        || invocation.env.GIT_NO_REPLACE_OBJECTS !== "1" || readCapacity(invocation.capacity).state !== "present"
        || !Object.hasOwn(commands, gate) || invocation.configuredCommand !== commands[gate]
        || invocation.invocationId !== invocation.nonce || !/^[a-z0-9-]+$/i.test(invocation.nonce)) {
        throw new Error("candidate admission has no matching job and command");
      }
      if (gate !== "test" || !manifested) {
        if (phases.length || role !== "scripted" || invocation.actualCommand !== commands[gate]) {
          throw new Error("candidate scripted invocation is out of sequence");
        }
      } else {
        const roles = ["discovery", "first-pass", "continuation-discovery", "continuation"];
        const first = phases[1]?.invocation;
        if (role !== roles[phases.length] || !verificationJobId
          || (role === "first-pass" && phases[0]?.invocation.nonce !== invocation.nonce + LISTING_INVOCATION_SUFFIX)
          || (role === "continuation" && phases[2]?.invocation.nonce !== invocation.nonce + LISTING_INVOCATION_SUFFIX)
          || phases.some(entry => !entry.close || entry.invocation.verificationJobId !== verificationJobId)
          || (phases.length > 1 && invocation.parentNonce !== first?.nonce)) {
          throw new Error("candidate manifested invocation is out of sequence");
        }
      }
    };
    gates.push(...await cancellableTipBattery(opened.dir, commands, runDir, baseline, signal, {
      ...options.evidence, artifactDir: runDir, runId: job.runId, taskId: job.taskId, attempt: job.attempt, subjectCommit: job.rawS,
    }, false, {
      input: { rawS: job.rawS, state: checkout.state, closeKey: job.closeKey, jobKey: job.jobKey },
      async authorize(invocation) {
        try {
          checkAdmission(invocation);
          checkout.check();
          const opening: StackProofOpening = {
            invocationId: invocation.invocationId, nonce: invocation.nonce, parentNonce: invocation.parentNonce,
            gate: invocation.gate as StackProofOpening["gate"], configuredCommand: invocation.configuredCommand,
            actualCommand: invocation.actualCommand, role: invocation.role,
            witness: { id: randomUUID(), policy: EXACT_CANDIDATE_WITNESS, rawS: job.rawS },
          };
          const ticket = parent.authorize(opening);
          active = { invocation, opening, ticket };
          if (options.register && invocation.role === "continuation") {
            const first = [...invocations.values()].find(entry => entry.invocation.role === "first-pass");
            const discovery = [...invocations.values()].find(entry => entry.invocation.role === "discovery");
            const relisted = [...invocations.values()].find(entry => entry.invocation.role === "continuation-discovery");
            const initial = first?.close?.report?.contents;
            const manifest = discovery?.close?.listing?.files;
            const files = relisted?.close?.listing?.files;
            if (!initial || !manifest || !files || !hasFiles(files, manifest.filter(file => !Object.hasOwn(initial.completed, file)))) {
              throw new Error("candidate continuation did not re-list its exact stranded set");
            }
          }
          if (options.register) {
            const env = invocation.role === "scripted" ? { ...process.env, ...options.evidence?.env } : manifestChildEnv(invocation.cwd);
            const admission = { verificationJobId: invocation.verificationJobId,
              verification: verificationProtocol(env, invocation.cwd), dependencies: inventoryDependencyLinks(invocation.cwd),
              dependencyTarget: checkout.state.dependencyTarget, capacity: invocation.capacity, gitNoReplaceObjects: "1" as const };
            options.register(opening, admission);
            active.admission = admission;
          }
          invocations.set(invocation.invocationId, active);
          await options.afterAuthorize?.(structuredClone(invocation));
          signal?.throwIfAborted();
          if (options.register) {
            const samples = [loadavg()[0] ?? 0];
            active.loads = samples;
            active.sampleTimer = setInterval(() => samples.push(loadavg()[0] ?? 0), 1_000);
            active.sampleTimer.unref();
          }
          return opening.witness.id;
        } catch (error) {
          provenanceRefusal = refused = true;
          throw error;
        }
      },
      close(invocation, witness, measured) {
        try {
          if (!active || !isDeepStrictEqual(active.invocation, invocation) || active.opening.witness.id !== witness) {
            throw new Error("candidate close has no paired authorization");
          }
          checkout.check();
          const receipt = measured?.receipt;
          const exitCode = receipt?.exitCode;
          if (!measured || !measured.quiescent || !sameCapacity(invocation.capacity, measured.result.capacity)) {
            throw new Error("candidate invocation has no quiescent completion");
          }
          active.measured = measured;
          if (!receipt?.confirmedStart || receipt.outcome !== "completed" || receipt.signal !== null
            || exitCode == null || exitCode !== measured.result.code || measured.result.timedOut || measured.result.signalExit) {
            refused = true;
            return; // Preserve the measured failure row. T2 accepts only completed exits.
          }
          if (!Number.isSafeInteger(receipt.pid) || receipt.pid! <= 1) throw new Error("candidate close has no process group");
          try {
            process.kill(-receipt.pid!, 0);
            throw new Error("candidate close still has a live process group");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
          const bound: StackProofClosing["receipt"] = { invocationId: invocation.invocationId, nonce: invocation.nonce,
            subject: { runId: job.runId, taskId: job.taskId, attempt: job.attempt, gate: invocation.gate, subjectCommit: job.rawS },
            termination: { kind: "exit", exitCode, signal: null, timedOut: false } };
          parent.close(active.ticket, {
            invocationId: invocation.invocationId, openingWitnessId: witness,
            witness: { ...active.opening.witness, id: randomUUID() },
            completion: { outcome: "completed", confirmedStart: true, exitCode, signal: null },
            quiescent: true, receipt: bound,
          });
          let manifest: ReturnType<typeof captureManifestInput> = {};
          try { manifest = captureManifestInput(active, measured, runDir); }
          catch { /* A malformed listing or report can still diagnose a red. */ }
          active.close = { receipt: bound, measured, ...manifest };
        } catch (error) {
          provenanceRefusal = refused = true;
          throw error;
        } finally {
          if (active?.sampleTimer) clearInterval(active.sampleTimer);
          active?.loads?.push(loadavg()[0] ?? 0);
          active = undefined;
        }
      },
      proceed(row) {
        if (active || refused || row.gate !== sequence[cursor] || row.cmd !== commands[row.gate]) return false;
        const assessment = assessGate(row, invocations, manifested, baseline, runDir, checkoutRoot, Boolean(options.register));
        if ("details" in assessment || assessment.kind === "failed") return false;
        cursor++;
        return true;
      },
    }));
    signal.throwIfAborted();
    checkout.check();
    if (options.register) for (const row of gates) {
      const cost = retainCandidateMeasurements(row, [...invocations.values()].filter(entry => entry.invocation.gate === row.gate), runDir, opened.dir, baseline);
      if (cost) row.meta = { ...row.meta, testCost: cost };
    }
  } catch (error) {
    if (error instanceof ExecutionBudgetExceeded && !signal.aborted) signal = AbortSignal.abort(error);
    failure = String(error);
  } finally {
    for (const { sampleTimer } of invocations.values()) if (sampleTimer) clearInterval(sampleTimer);
    if (dir) {
      const target = dir;
      try { await withoutExecutionBudget(() => removeWorktree(repo, target)); }
      catch (error) { failure = failure ? `${failure}\n${String(error)}` : String(error); }
    }
  }

  if (signal.aborted) return { kind: "cancelled", gates, details: String(signal.reason) };
  if (failure || !producer) return { kind: "unproved", gates, details: failure ?? "candidate producer unavailable" };

  const test = gates.find(row => row.gate === "test");
  const continued = [...invocations.values()].some(entry => entry.invocation.role.startsWith("continuation"));
  const retryable = !continued && !provenanceRefusal && test?.cause === "infra" && test.meta?.kind !== "stopped-early" && test.evidenceReceipt !== undefined && test.evidenceAbsence === undefined
    && !/invocation (?:authorization|opening|closing)|quiescen|orphan|process group|dependency link/i.test(test.details)
    && [...invocations.values()].some(entry => entry.invocation.gate === "test" && !listingRole(entry.invocation.role)
      && entry.measured?.receipt.confirmedStart);
  const timeoutRecovery = !continued && !provenanceRefusal && test !== undefined && candidateTimeoutShaped(test)
    && [...invocations.values()].some(entry => entry.invocation.gate === "test"
      && (manifested ? entry.invocation.role === "first-pass" && entry.close?.report
        : entry.invocation.role === "scripted" && entry.close));
  if (options.recoverTimeout && timeoutRecovery) return {
    kind: "unproved", details: test!.details, gates, timeoutRecovery: true,
  };
  try {
    const decisions: { entry: Completed; decision: StackProofDecision }[] = [];
    let retainManifest: (() => void) | undefined;
    let forgiven = false;
    let failed: TipVerifyResult | undefined;
    for (const row of gates) {
      const assessed = assessGate(row, invocations, manifested, baseline, runDir, checkoutRoot, Boolean(options.register));
      if ("details" in assessed) return { ...assessed, gates, ...(retryable ? { retryable: true } : {}), ...(continued ? { continued: true } : {}) };
      if (assessed.kind === "failed") {
        if (!options.register) return { kind: "failed", gates, details: row.details };
        failed = row;
      }
      const { phases, decision } = assessed;
      if (decision.verdict.kind === "forgiven") {
        if (!row.forgiven) row.details += "\ncompleted with baseline-recorded failures (forgiven vs baseline)";
        row.pass = true;
        row.forgiven = true;
        row.fingerprints = decision.verdict.fingerprints;
        row.baselineProvenance = baseline!.provenance;
        forgiven = true;
      }
      for (const phase of phases) decisions.push({ entry: phase, decision: phase === phases.at(-1)
        ? decision : { manifest: decision.manifest, verdict: { kind: "observed" } } });
      retainManifest = assessed.retain ?? retainManifest;
    }
    if ((!failed && gates.length !== Object.keys(commands).length) || gates.some(row => row.cmd !== commands[row.gate])
      || decisions.length !== invocations.size) return { kind: "unproved", gates, details: "candidate battery is incomplete" };
    signal.throwIfAborted();
    retainManifest?.();
    const durable = producer;
    // The required test completion is the last record published, after earlier gate and manifest phase records.
    decisions.sort((a, b) => Number(a.entry.invocation.gate === "test") - Number(b.entry.invocation.gate === "test"));
    const proofs = decisions.map(({ entry, decision }) => durable.seal(entry.ticket, entry.invocation.invocationId, decision));
    if (failed) return { kind: "failed", gates, details: failed.details, proofs, ...(continued ? { continued: true } : {}) };
    return { kind: forgiven ? "forgiven" : "green", gates, proofs };
  } catch (error) {
    return { kind: signal.aborted ? "cancelled" : "unproved", gates, details: String(error) };
  }
}

const RAW_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export interface RawStackCommit {
  tree: string;
  parents: readonly string[];
}

export function readRawStackCommit(repo: string, oid: string): RawStackCommit {
  if (!RAW_OID.test(oid) || rawGitBytes(repo, ["cat-file", "-t", oid]).toString() !== "commit\n") {
    throw new Error("expected a raw commit object");
  }
  const bytes = rawGitBytes(repo, ["cat-file", "commit", oid]);
  const end = bytes.indexOf("\n\n");
  const [first, ...headers] = bytes.subarray(0, end).toString().split("\n");
  const tree = first?.startsWith("tree ") ? first.slice(5) : "";
  const parents = headers.filter(header => header.startsWith("parent ")).map(header => header.slice(7));
  if (end < 0 || ![tree, ...parents].every(id => id.length === oid.length && RAW_OID.test(id))
    || headers.slice(0, parents.length).some(header => !header.startsWith("parent "))
    || headers.some(header => header.startsWith("tree "))
    || rawGitBytes(repo, ["cat-file", "-t", tree]).toString() !== "tree\n") {
    throw new Error("raw commit has invalid tree or parent headers");
  }
  return { tree, parents };
}

function rawStackEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" };
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) {
    delete env[key];
  }
  return env;
}

export function readStackRef(repo: string, ref: string, requireCommit = false): IntegrationRefState {
  return withoutGitReplacements(() => {
    const env = rawStackEnvironment();
    const git = (...args: string[]) => gitSync(repo, args, { env });
    const symbolic = git("symbolic-ref", "--quiet", "--no-recurse", ref);
    const raw = git("rev-parse", "--verify", "--quiet", ref);
    const oid = raw.status === 0 && RAW_OID.test(raw.stdout.trim()) ? raw.stdout.trim() : undefined;
    if (symbolic.status === 0) {
      return { kind: "symbolic", target: symbolic.stdout.trim(), ...(oid ? { commit: oid } : {}) };
    }
    if (symbolic.status === 1 && oid) {
      if (!requireCommit) return { kind: "regular", commit: oid };
      const type = git("cat-file", "-t", oid);
      return type.status === 0 && type.stdout.trim() === "commit"
        ? { kind: "regular", commit: oid }
        : { kind: "unreadable", read: type.stderr?.trim() || `${ref} does not name a commit` };
    }
    if (symbolic.status === 1 && raw.status === 1 && !raw.stderr) {
      const exists = git("show-ref", "--exists", ref);
      // Git versions before --exists can use the older exact lookup after two clean misses.
      if (exists.status === 2 || (exists.status === 129 && git("show-ref", "--verify", "--quiet", ref).status === 1)) {
        return { kind: "missing" };
      }
      return { kind: "unreadable", read: exists.stderr?.trim() || `cannot read ${ref}` };
    }
    return { kind: "unreadable", read: (symbolic.stderr || raw.stderr || `cannot read ${ref}`).trim() };
  });
}

export interface StackMember {
  branch: string;
  gated: string;
  message: string;
  merged?: readonly string[];
  ancestorOnly?: boolean;
}

export type StackConstruction = {
  kind: "candidate";
  member: StackMember;
  commit: string;
  tree: string;
  parents: readonly [string, string];
} | {
  kind: "already-merged";
  member: StackMember;
  commit: string;
};

export type StackBuildOutcome =
  | { ok: true; from: string; commit: string; members: StackConstruction[] }
  | Extract<MergeOutcome, { ok: false }>;

function stackCommitIdentity(repo: string): string {
  // Like mergeTask in merge.ts, use Git's integration identity when it is available.
  // A host without one still needs to construct the engine's candidate commit.
  return (["AUTHOR", "COMMITTER"] as const).map(role => {
    const ident = gitSync(repo, ["var", `GIT_${role}_IDENT`]);
    const fields = ident.status === 0 ? /^(.+) <([^<>]+)> \d+ [+-]\d{4}$/u.exec(ident.stdout.trim()) : null;
    const name = fields?.[1] ?? "tickmarkr";
    const email = fields?.[2] ?? "tickmarkr@localhost";
    return `GIT_${role}_NAME=${shq(name)} GIT_${role}_EMAIL=${shq(email)}`;
  }).join(" ");
}

// The builder can construct an ordered chain of objects. A publishable stack close admits one member.
export async function buildChain(repo: string, options: {
  branch: string;
  expected: string;
  members: readonly StackMember[];
  seam?: MergeSeam;
}): Promise<StackBuildOutcome> {
  const { branch, expected, members, seam } = options;
  return withoutGitReplacements(async () => {
    const infra = (step: MergeStep, message: string): StackBuildOutcome => ({ ok: false, infra: { step, message } });
    let step: MergeStep = "ancestry";
    try {
      let identity: string | undefined;
      const git = (cmd: string) => shGit(`git --no-replace-objects ${cmd}`, repo);
      const run = async (next: MergeStep, cmd: string) => {
        step = next;
        return await seam?.(next) ?? await (next === "commit-tree"
          ? shGit(`${identity ??= stackCommitIdentity(repo)} git --no-replace-objects ${cmd}`, repo)
          : git(cmd));
      };
      const failure = (r: { code: number; stderr: string; stdout: string }) =>
        infra(step, (r.stderr || r.stdout).trim() || `exit ${r.code}`);
      const ancestor = (older: string, newer: string) => `merge-base --is-ancestor ${shq(older)} ${shq(newer)}`;
      if (!members.length || !RAW_OID.test(expected)) return infra(step, "candidate requires members and a raw E");
      for (const member of members) {
        if (!RAW_OID.test(member.gated)) return infra(step, "candidate requires a raw H");
        const tip = readStackRef(repo, `refs/heads/${member.branch}`, true);
        if (tip.kind === "regular" && tip.commit !== member.gated) {
          return { ok: false, tipMoved: { gatedCommit: member.gated, branchTip: tip.commit } };
        }
        if (tip.kind !== "regular") {
          return { ok: false, conflict: tip.kind === "unreadable" ? tip.read : `task branch ${member.branch} is ${tip.kind}` };
        }
      }
      const state = readStackRef(repo, `refs/heads/${branch}`, true);
      if (state.kind !== "regular" || state.commit !== expected) {
        return { ok: false, state, integrationMoved: {
          branch, expected, stage: "check", leg: state.kind === "regular" ? "value" : state.kind,
          found: (state.kind === "regular" || state.kind === "symbolic" ? state.commit : undefined) ?? null,
          ...(state.kind === "symbolic" ? { target: state.target } : {}),
        } };
      }
      readRawStackCommit(repo, expected);
      const built: StackConstruction[] = [];
      let parent = expected;
      for (const member of members) {
        const { gated } = member;
        step = "ancestry";
        readRawStackCommit(repo, gated);
        const ancestry = await run(step, ancestor(gated, parent));
        if (ancestry.code === 0) {
          let recorded: string | undefined;
          for (const merge of member.merged ?? []) {
            let parents: readonly string[];
            try { ({ parents } = readRawStackCommit(repo, merge)); }
            catch { break; /* An unreadable recorded merge cannot establish prior settlement. */ }
            if (parents.length < 2) break;
            if (parents[1] !== gated) continue;
            const included = await git(ancestor(merge, expected));
            if (included.code > 1 || included.code < 0) return failure(included);
            if (included.code === 0) { recorded = merge; break; }
          }
          if (!recorded) return { ok: false, alreadyIntegrated: { gated, tip: parent } };
          built.push({ kind: "already-merged", member, commit: recorded });
          continue;
        }
        if (ancestry.code !== 1) return failure(ancestry);
        if (member.ancestorOnly) return infra(step, `${gated} is not in ${parent}; an ungated replay cannot construct a candidate`);
        const merged = await run("merge-tree", `merge-tree --write-tree ${shq(parent)} ${shq(gated)}`);
        if (merged.code === 1) return { ok: false, conflict: (merged.stdout || merged.stderr).trim() };
        if (merged.code !== 0) return failure(merged);
        const tree = merged.stdout.split("\n")[0]!.trim();
        if (!RAW_OID.test(tree) || rawGitBytes(repo, ["cat-file", "-t", tree]).toString() !== "tree\n") {
          return infra(step, "merge-tree did not return a raw tree");
        }
        const made = await run("commit-tree", `commit-tree ${shq(tree)} -p ${shq(parent)} -p ${shq(gated)} -m ${shq(member.message)}`);
        if (made.code !== 0) return failure(made);
        const commit = made.stdout.trim();
        const measured = readRawStackCommit(repo, commit);
        const parents = [parent, gated] as const;
        if (measured.tree !== tree || !isDeepStrictEqual(measured.parents, parents)) {
          return infra(step, "commit-tree did not return the measured tree and ordered parents");
        }
        built.push({ kind: "candidate", member, commit, tree, parents });
        parent = commit;
      }
      return { ok: true, from: expected, commit: parent, members: built };
    } catch (error) {
      return infra(step, String(error));
    }
  });
}

export type StackRefExpectation = { kind: "missing" } | { kind: "regular"; commit: string };
export type StackRefOperation =
  | { kind: "scratch"; expected: StackRefExpectation; rawS: string }
  | { kind: "verify"; ref: string; expected: StackRefExpectation; rawS: string };

export interface StackRefPreparation {
  runId: string;
  attemptKey: string;
  transactionKey: string;
  ref: string;
  pid: number;
  record: string;
  operation: StackRefOperation;
}

export interface StackRefHooks {
  beforePrepare?(preparation: StackRefPreparation): void | Promise<void>;
  prepared?(preparation: StackRefPreparation): void | Promise<void>;
  afterCommit?(): void | Promise<void>;
}

export type StackRefResult =
  | { ok: true; kind: "moved" | "verified" }
  | { ok: false; kind: "refused"; ref: string; state: IntegrationRefState }
  | { ok: false; kind: "parked"; ref: string; paths: readonly string[]; retry: string; details: string }
  | { ok: false; kind: "failed"; ref: string; details: string };

export function stackScratchRef(runId: string): string {
  return `refs/tickmarkr/scratch/${runId}`;
}

export function ownedScratchMove(runId: string, expected: StackRefExpectation, rawS: string):
  Extract<OwnedRefOperation, { kind: "scratch" }> {
  return { kind: "scratch", ref: stackScratchRef(runId), expected: expected.kind === "regular" ? expected.commit : null, proposed: rawS };
}

/** Caller holds the repository run claim and approval serialization throughout. */
export async function moveStackRef(repo: string, qualification: StackRefQualification, key: StackRefTransactionKey,
  operation: StackRefOperation, hooks: StackRefHooks = {}): Promise<StackRefResult> {
  operation = structuredClone(operation);
  key = structuredClone(key);
  const move = ownedScratchMove(key.runId, operation.expected, operation.rawS);
  const ref = operation.kind === "verify" ? operation.ref : move.ref;
  const owned: OwnedRefOperation = operation.kind === "scratch" ? move
    : { ...move, kind: "scratch-verify", ref, at: "expected" };
  let preparation: StackRefPreparation;
  try {
    await withPreparedStackRefs(repo, qualification, key, owned, async () => {
      await hooks.prepared?.(structuredClone(preparation));
      return operation.kind === "scratch" ? "commit" : "abort";
    }, {
      async beforePrepare(pid, record) {
        preparation = { ...key, ref, pid, record, operation };
        await hooks.beforePrepare?.(structuredClone(preparation));
      },
      afterCommit: hooks.afterCommit,
    });
    return { ok: true, kind: operation.kind === "scratch" ? "moved" : "verified" };
  } catch (error) {
    if (error instanceof StackRefParked) {
      // Only classify an actual identity refusal. Contention and acknowledgement loss carry T7's remedy.
      if (/^(ref state does not match|Git prepared an unexpected or symbolic ref)/.test(error.message)) {
        return { ok: false, kind: "refused", ref, state: readStackRef(repo, ref) };
      }
      return { ok: false, kind: "parked", ref, paths: error.paths, retry: error.retry, details: error.message };
    }
    return { ok: false, kind: "failed", ref, details: String(error) };
  }
}
