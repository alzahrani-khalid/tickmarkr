import { enabledByShape, gateSatisfied } from "./satisfaction.js";
import { checkNodeRuntimes, checkRuntimeReceipt, gateChildCouldNotStart, runtimeCheckedEvidence, withRuntimeCommandCleanup } from "../run/node-runtime.js";
import { isSilentReviewFailure } from "./verdict-cause.js";
import { verdictStrikes, whyRetired } from "./usage-limit.js";
import { strikesOf } from "../run/seat-readmit.js";
import { isUnconfiguredProof, UNCONFIGURED_PROOF, UNCONFIGURED_PROOF_TEXT } from "../run/outcome.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { createHash, randomUUID } from "node:crypto";
import type { CommandReceiptAttribution, GateEvidenceReceipt, ShellReceipt } from "../run/protocol.js";
import { MASK } from "../run/redact.js";
import { secretsOf, withoutSecretsOf } from "../run/local-secrets.js";
import { lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join, posix } from "node:path";
import { type Assignment, type AuthHealth, type BillingChannel, channelKey, configuredEffort, shq, type WorkerAdapter, type WorkerResult } from "../adapters/types.js";
import { type TickmarkrConfig } from "../config/config.js";
import { getAdapter } from "../adapters/registry.js";
import { type Effort, GATE_NAMES, type GateName, type Task } from "../graph/schema.js";
import { acceptanceGate, type JudgedCriterion } from "./acceptance.js";
import { type Baseline, type RetryOptions, type GateEvidenceOptions, vitestArgumentBase, classifiedFileDurations, compareToBaseline, effectiveCeilingMs, waitForCalmWindow, calmWindowReady, SIGNAL_EXIT_RE, hostStarvedRerunNote } from "./baseline.js";
import { evidenceGate } from "./evidence.js";
import { captureLlmOutput, type GateVia, SeatLaunchError } from "./llm.js";
import { withLaunchGuard } from "../drivers/orca.js";
import type { Slot } from "../drivers/types.js";
import { isIndependentJudge, type JudgeStage, resolveSeats, unresolvedAuthorKeys } from "../route/seat-resolver.js";
import { carriedAuthorVendors, gateReviewerFloor, pickReviewer, type PriorReviewer, type ReviewClosure, reviewGate } from "./review.js";
import { scopeGate } from "./scope.js";
import { candidateChangedPaths, discoverTestManifest, evaluateManifestedTest, isVitestTestCommand, manifestChildEnv, npmForwarded, type ManifestForgivenessBaseline, type ManifestGateOutcome } from "./test-manifest.js";
import { meanLoadReached, RUNNER_INFRA_DIAGNOSTIC_RE, timeoutShaped } from "./timeout-shaped.js";
import { buildTestCostRow, persistTestCost } from "./test-cost.js";
import type { GateResult } from "./types.js";
import { executionSignal } from "../run/execution-budget.js";
import { failureDisposition, LISTING_INVOCATION_SUFFIX, type VerificationRetryCause } from "../run/recovery.js";
import type { VerificationJobReport } from "../run/verification-job.js";
import { missingNote } from "../run/local-files.js";
import { combinePhaseCapacities, dependencyLinkRefusal, gitSync, type ManifestCapacityStamp, preserveWorktree, type PreserveProducer, producerFields, readCapacity, reflogWitness, shGit, resolvedCapacity, sameCapacity, verificationProtocol } from "../run/git.js";
import { type GateRerunReason, type StructuredFinding, type JudgeInvocationEvidence, withJudgeInvocationEvidence } from "../run/journal.js";
import {
  computeVerificationIdentity,
  verificationIdentityKey,
  formatReusedRow,
  getVerdictStore,
  getWorktreeTree,
  isInfraResult,
  resolveStateDir,
  stampStructuredInfra,
  reusedIdentity,
  type VerdictOrigin,
  type VerificationIdentity,
  type VerificationScope,
} from "./cache.js";

declare module "./types.js" {
  interface GateResult {
    capacityStamp?: ManifestCapacityStamp;
  }
}

// Row 367 R1 (D-2187): judge independence lives beside the judge ranking in the seat resolver.
export { isIndependentJudge };

// v2.0 T2 (OBS-554): the host one-minute load average — the decision variable the parked load-aware
// scheduler would key on. Injectable so a test can state the load a gate ran under; production always
// reads os.loadavg. Windows reports [0,0,0] and that is what gets recorded: an honest "unmeasurable
// here" beats a number this module would have to invent.
export type LoadProvider = () => number;
const productionLoadProvider: LoadProvider = () => loadavg()[0] ?? 0;
let loadProvider: LoadProvider = productionLoadProvider;

/** Test seam — inject deterministic load samples; production always reads os.loadavg. */
export function setLoadProviderForTests(provider: LoadProvider): void {
  loadProvider = provider;
}

export function resetLoadProviderForTests(): void {
  loadProvider = productionLoadProvider;
}

interface LlmDispatchClock {
  channel: string;
  effort?: Effort;
  preparedAt: number;
  startedAtPath: string;
  completedAtPath: string;
  dir: string;
}

interface LlmDispatchSpan {
  channel: string;
  // OBS-1182: the effort the adapter command was actually built with; absent = the CLI's default.
  effort?: Effort;
  durationMs: number;
}

/**
 * Instrument the adapter command itself, which is the first adapter-owned operation runLlm performs.
 * acceptanceGate/reviewGate deliberately retain ownership of deterministic oracles, policy checks,
 * diff reads and prompt construction; none of that preprocessing belongs to an LLM invocation span.
 *
 * Both stamps are written by the same shell immediately around the adapter command. That excludes
 * pane-slot acquisition as well as runLlm's scratch cleanup and verdict parsing, without changing
 * llm.ts's output contract. The subshell keeps an adapter command's `exit` from bypassing the end
 * stamp, and the original exit status is preserved.
 */
function instrumentLlmAdapter(adapter: WorkerAdapter, clocks: LlmDispatchClock[]): WorkerAdapter {
  return new Proxy(adapter, {
    get(target, property) {
      if (property === "headlessCommand") {
        return (promptFile: string, model: string, effort?: Effort, output?: "stream"): string => {
          const command = output === "stream"
            ? target.headlessCommand(promptFile, model, effort, output)
            : target.headlessCommand(promptFile, model, effort);
          const dir = mkdtempSync(join(tmpdir(), "tickmarkr-gate-invocation-"));
          const startedAtPath = join(dir, "started-at");
          const completedAtPath = join(dir, "completed-at");
          clocks.push({
            channel: channelKey({ adapter: target.id, model }),
            ...(effort ? { effort } : {}),
            preparedAt: Date.now(),
            startedAtPath,
            completedAtPath,
            dir,
          });
          const stamp = (path: string) => `${shq(process.execPath)} -e ${shq('require("node:fs").writeFileSync(process.argv[1], String(Date.now()))')} ${shq(path)}`;
          // End with a status-bearing subshell, not `exit`: pane mode appends its nonce-bound
          // completion trailer on the next script line and must remain able to run it.
          return `${stamp(startedAtPath)}; ( ${command} ); __tickmarkr_invocation_status=$?; ${stamp(completedAtPath)}; (exit $__tickmarkr_invocation_status)`;
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      // Real adapters may use private fields; bind their methods to the target rather than the Proxy.
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function finishLlmDispatches(clocks: LlmDispatchClock[]): LlmDispatchSpan[] {
  return clocks.map((clock) => {
    let startedAt = clock.preparedAt;
    let completedAt = Date.now();
    try {
      const stampedStart = Number(readFileSync(clock.startedAtPath, "utf8"));
      const stamped = Number(readFileSync(clock.completedAtPath, "utf8"));
      if (Number.isFinite(stampedStart)) startedAt = stampedStart;
      if (Number.isFinite(stamped) && stamped >= startedAt) completedAt = stamped;
    } catch {
      // A killed command may never reach its stamp; the gate return is the honest upper boundary.
    } finally {
      rmSync(clock.dir, { recursive: true, force: true });
    }
    return { channel: clock.channel, ...(clock.effort ? { effort: clock.effort } : {}), durationMs: completedAt - startedAt };
  });
}

async function captureLlmDispatches<T>(
  adapters: WorkerAdapter[],
  run: (instrumented: WorkerAdapter[]) => Promise<T>,
): Promise<{ value: T; outputs: string[]; invocations: LlmDispatchSpan[] }> {
  const clocks: LlmDispatchClock[] = [];
  try {
    const captured = await captureLlmOutput(() => run(adapters.map((a) => instrumentLlmAdapter(a, clocks))));
    return { ...captured, invocations: finishLlmDispatches(clocks) };
  } catch (error) {
    finishLlmDispatches(clocks);
    throw error;
  }
}

/**
 * One gate's own measurement, taken WHERE THE GATE RUNS. `durationMs` sums that gate's execution
 * intervals and nothing between them, so the composite `test` gate (a selected screen, then other
 * gates, then the full suite) reports the two suites' cost rather than the span containing them
 * (split across the two rows when the screen is published before semantic gates, OBS-1176) —
 * and no consumer has to re-derive a duration by subtracting journal timestamps, which measures the
 * queue as well as the work. Load is sampled at each interval's endpoints and every second within it;
 * start preserves the scheduling input while max and mean retain sustained interior saturation.
 */
export interface GateTelemetry {
  durationMs: number;
  load1Start: number;
  load1End: number;
  load1Max: number;
  load1Mean: number;
}

export type GateEvent =
  // T4 (OBS-265): `parentAt` stamps the two verdict gates that a round launches TOGETHER — judge and
  // review share one parent timestamp, so a surface can tell "ran in parallel" from "ran in sequence"
  // without inferring it from wall-clock. Deterministic gates carry no parent: they are the sequence.
  | { phase: "start"; gate: GateName; index: number; total: number; parentAt?: number; awaitingSeat?: true; rerunReason?: GateRerunReason }
  | { phase: "end"; gate: GateName; result: GateResult }
  | { phase: "note"; gate: GateName; name: string; payload: Record<string, unknown>; result?: GateResult };

export interface FullTestSubject {
  roundTree: string;
  gatedHead: string;
}

/** Scheduling control for the caller, separate from the round's measured gate results. */
export type GateCandidateControl = FullTestSubject & { kind: "full-test-deferred" };

export interface GateContext {
  /** For a round without a recorded base of its Vitest suite: what these files do at the base. Asked only once tests have failed here. */
  baseTests?: (files: readonly string[]) => Promise<ManifestForgivenessBaseline | undefined>;
  /** Supply the candidate identity to defer an eligible full test. Undefined keeps the full job in this round. */
  deferFullTest?: () => FullTestSubject | undefined;
  evidence?: GateEvidenceOptions;
  buildReceiptIdentity?: Omit<CommandReceiptAttribution, "invocation">;
  authorizeInfraRetry?: (subject: string, cause?: VerificationRetryCause) => boolean;
  /** Row 337 (D-2181 D2): this round IS the reserved interruption retry or an interrupted subject's
   * operator recheck — exactly ONE full test execution. No in-gate infra or host-starved remeasurement
   * and no stale-proof replacement job: a stale green fails closed instead. */
  singleExecution?: true;
  verificationScope?: VerificationScope;
  /** v2.57.0: see GateEnvironmentInput. */
  installed?: string;
  testProof?: typeof UNCONFIGURED_PROOF;
  /** A recorded test intent that no longer matches (mismatch, drift): a commandless test is refused, never skipped green. */
  testIntentRefusal?: string;
  worktree: string;
  /** Only the daemon may clear preserved seat litter from its own task checkout. */
  ownsWorktree?: true;
  /** v2.56.0: why the packages that this change names cannot be installed. No command can say anything without them. */
  missingPackages?: string;
  baseRef: string;
  result: WorkerResult;
  author: Assignment;
  commands: Record<string, string>;
  baseline: Baseline;
  channels: BillingChannel[];
  // v1.87 T2: the judge-role pool for the GATE-09 failover pick. Absent means no alternate seat;
  // the configured judge remains the only truthful fallback and review channels are never judges.
  judgeChannels?: BillingChannel[];
  authorChannels?: readonly BillingChannel[];
  /** Registry exclusions, retained so an otherwise eligible unprobed review seat gets its own remedy. */
  modelAuthExclusions?: readonly { key: string; reason: string }[];
  /** OBS-1186: doctor's cached verdict — the observed identity of the configured judge seat. Absent ⇒ unknown (conservative deny). */
  health?: Record<string, AuthHealth> | null;
  adapters: WorkerAdapter[];
  cfg: TickmarkrConfig;
  onReviewCeiling?: (reviewer: string, ceilingMs: number) => void;
  via?: GateVia; // v1.1: present → judge/review run as visible named agents through the driver
  carriedFindings?: readonly StructuredFinding[];
  reviewClosure?: ReviewClosure;
  reviewFallbackReason?: string;
  /** Git commit measured by the daemon's round, shared by both diffs and the author fold. */
  reviewHead?: string;
  /** Approval reason bound to this attempt; guidance, never criterion or closure authority. */
  operatorContext?: string;
  /** OBS-1151: this task's earlier parsed judgments, newest first (the journal's, so they survive resume). */
  priorJudgments?: readonly PriorJudgment[];
  excludeReviewers?: string[]; // v1.1: reviewer channels that produced garbage for this task (failover)
  // v2.6.8 T1: a SOFT preference only — a demoted seat ranks last and stays seatable (live or replayed on resume).
  demotedReviewers?: Set<string>;
  // Run-scoped failed-delivery causes per reviewer seat, including malformed verdicts. Launch failures
  // never enter it; closure mismatches still count as no-verdicts. Two strikes retire the seat.
  reviewNoVerdicts?: Map<string, string[]>;
  /** v2.6.8 T1: review seats whose one same-seat launch retry this candidate already spent (the daemon
   * replays them from the journal), so a resume or recheck never re-grants it by forgetting. */
  launchRetried?: readonly string[];
  // OBS-1055: this round is an operator recheck — it re-MEASURES, so a cached RED verdict is discarded
  // and the gate re-runs (a cached green is not what the recheck questions and may replay).
  recheck?: boolean;
  /** Explicit worker funding requires fresh red measurements, never a gate waiver. OBS-1106: so does
   * a retry that landed nothing on a timeout-class red — its one fresh re-observation. C: and one whose
   * unchanged red is attributed wholly outside the task's files[] — its one fresh re-execution. */
  cachedRedBypass?: "operator-rerun" | "timeout-fresh" | "out-of-scope-fresh";
  /** Row 337 (D-2181 D3): the subject's fresh test force is still pending — no cached test verdict answers
   * it, green or red, until a full execution is journaled; every other gate keeps its existing reuse. */
  pendingFreshForce?: true;
  /** Same-run greens selected by the daemon. Check their tree and base at the semantic gates. */
  explainRerun?: true;
  worktreeRebuilt?: boolean;
  operatorRerun?: boolean;
  rerunReason?: (gate: GateName, identity?: VerificationIdentity, semanticTree?: string) => GateRerunReason;
  reusedSemantics?: Partial<Record<"acceptance" | "review", GateResult>>;
  /** The daemon's reuse key, including the findings a delivered review leaves open. */
  semanticVerdictKey?: (result: GateResult) => string;
  /** Row 337 (D-2181 D3): who this round executes for. A verdict this round EXECUTES is stored with it as
   * its origin; a reused verdict keeps the origin its record already carries. */
  provenance?: VerdictOrigin;
  // OBS-1033: channel keys of the seats that authored the carried commits (the task's tried list) —
  // a reviewer of that vendor is excluded for the round, never handed its own work to approve.
  carriedAuthors?: readonly string[];
  /** The attempt whose worker last wrote the gated checkout; a dirty-tree refusal stamps it on the
   * preserve commit and its row. Absent (standalone verify, gate-only restores) preserves as "unknown". */
  producer?: PreserveProducer;
  reviewHistory?: string[]; // run-scoped LRU reviewer rotation; mutated synchronously when a seat is reserved
  reviewMedians?: ReadonlyMap<string, number>; // live median milliseconds by reviewer channel
  priorReviewers?: PriorReviewer[]; // RF-1: seats THIS task's earlier review rows name, with their journaled dispatch tier — the floor a later round holds
  artifactDir?: string; // OBS-196: run dir for raw reviewer-output persistence on unparseable verdicts
  /** Original journal directory when recorded verification writes its artifacts elsewhere. */
  runJournalDir?: string;
  // This round may select tests covering its diff; the caller applies recorded repair history
  // and distrust before enabling it. Never a licence to merge on a subset: the merge-candidate round
  // re-runs the FULL suite on the same gated commit before this function reports green.
  selectTests?: boolean;
  requiredRepairTests?: readonly string[];
  selectionReason?: string;
  // OBS-547: this task's slice of the run's ONE full collateral map (uncapped, computed at run start
  // in the daemon). The gate classifies its red against it; absent ⇒ no classification.
  collateral?: ReadonlyArray<string>;
  onGate?: (e: GateEvent) => void | Promise<void>;
  /** Include test tree provenance for the daemon's gate-result journal. */
  journalTestTree?: true;
  stateDir?: string;
}

// A porcelain -z record: `status` is the 2-char XY code, `path` is that entry's current path.
// -z suppresses git's octal-escape quoting entirely (the newline form c-quotes any non-ASCII byte,
// which JSON.parse cannot decode — it uses a different escape grammar), so this is the only lossless
// way to read a status line's path.
interface DirtEntry {
  status: string;
  path: string;
}

interface DirtSnapshot {
  text: string;
  entries: DirtEntry[];
}

/** Parse `git status --porcelain --untracked-files=all -z` output. A rename/copy carries its
 * ORIGINAL path in a second NUL field immediately after the current one; skip it — dirt only
 * cares about paths that exist in the worktree now. */
function parseStatusZ(stdout: string): DirtEntry[] {
  const fields = stdout.split("\0");
  const entries: DirtEntry[] = [];
  for (let i = 0; i < fields.length; i++) {
    const rec = fields[i]!;
    if (!rec) continue;
    const status = rec.slice(0, 2);
    entries.push({ status, path: rec.slice(3) });
    if (status.includes("R") || status.includes("C")) i++; // consume the paired original-path field
  }
  return entries;
}

const TEST_FILE_RE = /(?:^|\/)[^/]*\.(?:test|spec)\.[cm]?[jt]sx?$/;
// relative specifiers only — `from "./x.js"`, `import("./x.js")`, `require("./x.js")`
const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["'](\.[^"']*)["']/g;
const SELECTION_FILE_CAP = 3000;
// v2.6.7 T1: the paths the import scan can analyze — the cap bounds THESE, never every tracked path, so
// planning files, fixtures and docs cannot push an attributable source/test change over it.
const ANALYZABLE_RE = /\.[cm]?[jt]sx?$/;

function candidateFileState(worktree: string, path: string): "regular" | "absent" | "unsupported" {
  try {
    const stat = lstatSync(join(worktree, path), { throwIfNoEntry: false });
    return !stat ? "absent" : stat.isFile() ? "regular" : "unsupported";
  } catch { return "unsupported"; }
}

function supportedTestPath(path: string): boolean {
  return TEST_FILE_RE.test(path) && posix.normalize(path) === path && !path.startsWith("../")
    && !path.startsWith("/") && !path.startsWith("-") && !/^[A-Za-z]:|[\\\x00-\x1f\x7f]/.test(path);
}

/**
 * T4: the tests covering this round's diff, or undefined when the diff cannot be attributed with
 * certainty — an unexplained deletion, a rename, or a changed source file no test reaches.
 * A test file covers itself; a test covers every file reachable from it through
 * relative imports, directly or transitively.
 *
 * ponytail: ceiling — relative specifiers only (no tsconfig paths, no bare aliases, no computed
 * specifiers), and an import cycle contributes only what it had resolved when re-entered. So this
 * CAN miss. The miss is bounded by construction, not by care: the merge-candidate round re-runs the
 * full suite on the same commit, so a miss costs one round and can never merge. Teach it a resolver
 * (tsconfig paths, package exports) if selection ever misses often enough to be worth a round.
 */
async function coveringTests(worktree: string, baseRef: string, tracked: string[], removedRequired: Set<string>): Promise<{ files?: string[]; reason?: string }> {
  const unsupported = { reason: "unsupported-attribution" };
  // -z: NUL-delimited and never C-quoted, so a non-ASCII path keeps its real extension (v2.6.7 T1 review)
  const diff = await shGit(`git diff -z --name-status ${shq(baseRef)} HEAD`, worktree);
  if (diff.code !== 0) return unsupported;
  const changed: string[] = [];
  const fields = diff.stdout.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const status = fields[i]!;
    if (!status) continue;
    // A rename loses the old path's coverage. A verified removal from the required leg can drop out.
    if (status[0] === "R") return unsupported;
    if (status[0] === "C") i++; // a copy carries its source path first; attribute the destination
    const path = fields[++i];
    if (!path) return unsupported;
    if (status === "D" && removedRequired.has(path)) continue;
    if (!["A", "M", "C"].includes(status[0]!)) return unsupported;
    changed.push(path);
  }
  if (!changed.length) return removedRequired.size ? { reason: "no-covering-tests" } : unsupported;
  // ponytail: a huge repo pays the full suite rather than a long scan — counted over analyzable paths only
  if (tracked.filter((p) => ANALYZABLE_RE.test(p)).length > SELECTION_FILE_CAP) return { reason: "analyzable-path-cap" };
  const trackedSet = new Set(tracked);
  const tests = tracked.filter((p) => TEST_FILE_RE.test(p));
  if (!tests.length) return { reason: "no-covering-tests" };

  const resolveSpec = (from: string, spec: string): string | undefined => {
    const base = posix.join(posix.dirname(from), spec);
    // ESM-TS writes ".js" for a ".ts" source; a directory specifier means its index.
    const candidates = [base, base.replace(/\.js$/, ".ts"), base.replace(/\.jsx$/, ".tsx"),
      `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}/index.ts`, `${base}/index.js`];
    return candidates.find((c) => trackedSet.has(c));
  };
  const reachCache = new Map<string, Set<string>>();
  const reachOf = (file: string): Set<string> => {
    const cached = reachCache.get(file);
    if (cached) return cached;
    const out = new Set<string>();
    reachCache.set(file, out); // cycle guard: a re-entered file contributes what it has so far
    let src: string;
    try {
      src = readFileSync(posix.join(worktree, file), "utf8");
    } catch {
      return out;
    }
    for (const m of src.matchAll(IMPORT_RE)) {
      const dep = m[1] ? resolveSpec(file, m[1]) : undefined;
      if (!dep || out.has(dep)) continue;
      out.add(dep);
      for (const t of reachOf(dep)) out.add(t);
    }
    return out;
  };

  const selected = new Set<string>();
  for (const file of changed) {
    if (TEST_FILE_RE.test(file)) {
      selected.add(file);
      continue;
    }
    const covering = tests.filter((t) => reachOf(t).has(file));
    // A changed source no test reaches is unattributable: a diagnostic over the rest would screen around
    // it, so the whole selection is unsupported. A non-source path (docs, planning) carries no imports.
    if (!covering.length && ANALYZABLE_RE.test(file)) return unsupported;
    for (const t of covering) selected.add(t);
  }
  for (const file of selected) {
    if (!supportedTestPath(file) || !trackedSet.has(file) || candidateFileState(worktree, file) !== "regular") return unsupported;
  }
  return selected.size ? { files: [...selected].sort() } : { reason: "no-covering-tests" };
}

/**
 * The configured test command narrowed to these files. Every path is quoted — config flows into a shell.
 */
export function testCommandForFiles(testCmd: string, files: string[], cwd?: string): string {
  return `${npmForwarded(testCmd, cwd)} ${files.map(shq).join(" ")}`;
}

/** v2.6.7 T1 (closed order table): an attributed test-red diagnostic is admitted only when BOTH hold. */
export const DIAGNOSTIC_MAX_RATIO = 0.15;
export const DIAGNOSTIC_MAX_ESTIMATE_MS = 60_000;

export const DIAGNOSTIC_PRICE_PERCENTILE = 0.90;

interface FilePrice {
  file: string;
  basis: "measured" | "baseline-red" | "unmeasured";
  durationMs: number;
}

export interface DiagnosticAdmission {
  admitted: boolean;
  reason: "diagnostic-admitted" | "diagnostic-unknown-cost" | "diagnostic-capacity-mismatch" | "diagnostic-cost-ratio" | "diagnostic-cost-estimate";
  costRatio?: number;
  estimatedMs?: number;
  denominatorMs?: number;
  percentileMs?: number;
  prices?: FilePrice[];
  denominatorBasis?: "elapsed-at-kill" | "sum-of-file-durations";
  positiveSamples?: number;
}

/** Price the distinct files of one leg. One path can run in several projects. Its measured cost
 * includes them all, but a red or untimed observation makes its own green price unknown. */
export function diagnosticAdmission(baseline: Baseline, selected: readonly string[]): DiagnosticAdmission {
  const entry = baseline.commands.test;
  const current = resolvedCapacity();
  const partial = entry?.partial === true && entry.infra === true && entry.invalidCause === "ceiling-kill";
  if (readCapacity(current).state !== "present" || !sameCapacity(entry?.capacity, current) || (partial && !entry.capacity))
    return { admitted: false, reason: "diagnostic-capacity-mismatch" };
  const unknown = { admitted: false, reason: "diagnostic-unknown-cost" } as const;
  if (!entry || (entry.infra && !partial) || !Array.isArray(entry.fileDurations) || !selected.length) return unknown;
  // Zero is a valid, untimed module. A malformed persisted measurement still fails closed.
  if (entry.fileDurations.some(d => !d || typeof d.file !== "string" || !Number.isFinite(d.durationMs) || d.durationMs < 0)) return unknown;
  const files = classifiedFileDurations(entry)!;
  const sample = files.map(f => f.durationMs).filter(ms => ms > 0).sort((a, b) => a - b);
  if (!sample.length) return unknown;
  const percentileMs = sample[Math.ceil(sample.length * DIAGNOSTIC_PRICE_PERCENTILE) - 1]!;
  const denominatorMs = partial ? entry.durationMs : sample.reduce((sum, ms) => sum + ms, 0);
  if (denominatorMs === undefined || !Number.isFinite(denominatorMs) || denominatorMs <= 0) return unknown;
  const prices = [...new Set(selected)].map((file): FilePrice => {
    const records = files.filter(f => f.file === file);
    if (records.some(f => f.failed)) return { file, basis: "baseline-red", durationMs: percentileMs };
    if (!records.length || records.some(f => f.durationMs === 0)) return { file, basis: "unmeasured", durationMs: percentileMs };
    return { file, basis: "measured", durationMs: records.reduce((sum, f) => sum + f.durationMs, 0) };
  });
  const estimatedMs = prices.reduce((sum, price) => sum + price.durationMs, 0);
  if (!Number.isFinite(estimatedMs)) return unknown;
  const costRatio = estimatedMs / denominatorMs;
  const reason = costRatio > DIAGNOSTIC_MAX_RATIO ? "diagnostic-cost-ratio"
    : estimatedMs > DIAGNOSTIC_MAX_ESTIMATE_MS ? "diagnostic-cost-estimate" : "diagnostic-admitted";
  return { admitted: reason === "diagnostic-admitted", reason, costRatio, estimatedMs, prices, percentileMs, denominatorMs,
    denominatorBasis: partial ? "elapsed-at-kill" : "sum-of-file-durations", positiveSamples: sample.length };
}

function usesPositionalArguments(script: string): boolean {
  const source = script.replace(/^\s*#.*$|'[^']*'/gm, "");
  return /\$\{?[1-9@*#]|\bfor\s+\w+\s*(?:;|\n)\s*do\b/.test(source);
}

/** The Vitest manifest parser validates both the command and its configured script body. The
 * other supported entry points take positional file arguments directly, including the historical
 * shell-script runner contract. Never append files to a compound shell program. */
function selectableCommand(cmd: string, cwd: string): string | undefined {
  if (isVitestTestCommand(cmd, cwd)) return vitestArgumentBase(cmd, cwd);
  // A package script is selectable when its underlying command takes file arguments.
  const manager = /^\s*(npm|pnpm|yarn)\s+(?:(?:run|run-script)\s+(?:-s\s+)?)?([\w:.-]+)(\s+--)?\s*$/.exec(cmd);
  let body = cmd;
  if (manager) {
    try { body = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).scripts?.[manager[2]!]; }
    catch { return undefined; }
  }
  if (typeof body !== "string") return undefined;
  const base = manager?.[1] === "npm" && !manager[3] ? `${cmd} --` : cmd;
  // In sh -c 'program' name, name fills $0 so appended files start at $1.
  const inline = /^[ \t]*(?:ba)?sh[ \t]+-c[ \t]+'([^']*)'[ \t]+[\w./-]+[ \t]*$/.exec(body);
  if (inline) return usesPositionalArguments(inline[1]!) ? base : undefined;
  if (/[;&|<>`$()\n#]/.test(body)) return undefined;
  if (/^\s*(?:(?:npx\s+)?(?:jest|mocha)|node\s+--test)(?:\s|$)/.test(body)) return base;
  const script = /^\s*(?:(?:ba)?sh\s+)?(?:'([^']+\.sh)'|"([^"]+\.sh)"|([^\s'"]+\.sh))\s*$/.exec(body);
  if (!script) return undefined;
  const path = script[1] ?? script[2] ?? script[3]!;
  try {
    // A fixed whole-suite script does not consume positional arguments.
    const scriptPath = posix.resolve(cwd, path);
    if (!statSync(scriptPath).isFile()) return undefined;
    return usesPositionalArguments(readFileSync(scriptPath, "utf8")) ? base : undefined;
  } catch { return undefined; }
}

function sameFiles(listed: readonly string[] | undefined, files: readonly string[]): boolean {
  const want = [...files].sort();
  return listed !== undefined && listed.length === want.length && [...listed].sort().every((file, i) => file === want[i]);
}

/** A selected verification can fail before its payload launches, even after a successful preflight. */
function launchedTestPayload(result: GateResult): boolean {
  const job = result.meta?.verificationJob as VerificationJobReport | undefined;
  return job?.phases.some(phase => phase.phase === "first-pass" && phase.pid !== undefined) === true
    || [result.evidenceReceipt, ...(result.evidenceReceipts ?? [])].some(receipt => receipt !== undefined
      && !(receipt.nonce ?? receipt.invocationId).endsWith(LISTING_INVOCATION_SUFFIX)
      && receipt.termination.kind !== "not-started" && receipt.termination.timedOut !== null);
}

/** A refusal that withdraws a measured result keeps the measurement's command evidence. */
function withdrawResult(refusal: GateResult, measured: GateResult): GateResult {
  const { selectedTests, manifest, fullSuite, nonce, recovery } = measured.meta ?? {};
  const stamped = Object.hasOwn(measured, "capacityStamp");
  return { ...refusal, evidenceReceipt: measured.evidenceReceipt, evidenceReceipts: measured.evidenceReceipts,
    ...(stamped ? { capacityStamp: measured.capacityStamp, ...(measured.capacity ? { capacity: measured.capacity } : {}) } : {}),
    meta: { ...refusal.meta, selectedTests, manifest, fullSuite, ...(stamped ? { nonce, recovery } : {}) } };
}

interface ScreenPlan {
  reason: string;
  files?: string[];
  knownFailing?: { files: string[]; removedFiles: string[]; admitted: boolean; price: Omit<DiagnosticAdmission, "admitted"> };
  covering?: { files: string[]; reason: string; price?: DiagnosticAdmission };
  estimatedMs?: number;
  costRatio?: number;
}

async function planRepairScreen(ctx: GateContext, required: readonly string[]): Promise<ScreenPlan> {
  const unavailable = { reason: "required-repair-test-unavailable" };
  if (!required.every(supportedTestPath)) return unavailable;
  const listed = await shGit("git ls-files -z", ctx.worktree);
  if (listed.code !== 0) return unavailable;
  const tracked = listed.stdout.split("\0").filter(Boolean);
  const trackedSet = new Set(tracked);
  const surviving: string[] = [];
  const removed = new Set<string>();
  for (const file of new Set(required)) {
    const state = candidateFileState(ctx.worktree, file);
    if (trackedSet.has(file) && state === "regular") surviving.push(file);
    else if (!trackedSet.has(file) && state === "absent") removed.add(file);
    else return unavailable;
  }
  if (removed.size) {
    // The failed file could itself have been added after baseRef. Look for its removal in
    // candidate history without turning literal bracketed paths into Git pathspec patterns.
    const paths = [...removed].map(file => shq(`:(literal)${file}`)).join(" ");
    const history = await shGit(`git log --format= --name-only -z --diff-filter=D --no-renames ${shq(ctx.baseRef)}..HEAD -- ${paths}`, ctx.worktree);
    const deleted = new Set(history.stdout.split("\0"));
    if (history.code !== 0 || [...removed].some(file => !deleted.has(file))) return unavailable;
  }
  const found = await coveringTests(ctx.worktree, ctx.baseRef, tracked, removed);
  // Cost is recorded for the required leg, but only the covering leg is subject to the bounds.
  const { admitted: _withinBounds, ...requiredPrice } = diagnosticAdmission(ctx.baseline, surviving);
  const knownFailing = { files: surviving.sort(), removedFiles: [...removed].sort(), admitted: surviving.length > 0, price: requiredPrice };
  const files = (found.files ?? []).filter(file => !surviving.includes(file));
  const price = files.length ? diagnosticAdmission(ctx.baseline, files) : undefined;
  const covering = { files, reason: found.reason ?? price?.reason ?? "no-additional-covering-tests", ...(price ? { price } : {}) };
  const selected = [...surviving, ...(price?.admitted ? files : [])].sort();
  const { costRatio, estimatedMs } = price?.admitted ? price : requiredPrice;
  return { reason: selected.length ? "diagnostic-admitted" : covering.reason, knownFailing, covering,
    ...(selected.length ? { files: selected } : {}), costRatio, estimatedMs };
}

/** OBS-635: the full manifest the runner lists NOW, under the environment evaluateManifestedTest's own
 * discovery receives (test-manifest.ts manifestEnvironment), so it compares with the one a verdict
 * certified. Undefined when the runner cannot list — an unlisted manifest certifies nothing. */
async function listFullManifest(cmd: string, worktree: string): Promise<string[] | undefined> {
  const env = manifestChildEnv(worktree);
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-full-manifest-"));
  try {
    return (await withRuntimeCommandCleanup(() => discoverTestManifest(cmd, worktree, { dir, nonce: randomUUID(), env, evidence: runtimeCheckedEvidence() }))).files;
  } catch (error) {
    checkNodeRuntimes(error instanceof Error && gateChildCouldNotStart(error as Error & { evidenceReceipt?: GateEvidenceReceipt }));
    return undefined;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The manifest-report path for a detected vitest test command — never the stdout-count/file-count path.
 * ONE outer latch (`retried`) buys at most one more measurement of the exact same selection: the bounded
 * infrastructure retry, or — v2.6.6 C (D-873), default-on — a behavioral timeout red carrying runner
 * infra diagnostics, read by the daemon's own predicate (timeout-shaped.ts). Either waits for calm and
 * spends the bounded allowance when one is configured; neither follows a receipt-backed recovery
 * (retryable:false) or a diagnostic re-observation, and the second sample never stacks the stranded
 * single-fork recovery. The second sample is authoritative; the first keeps its receipts beside it. */
async function runVitestManifestGate(
  worktree: string,
  cmd: string,
  baseline: Baseline,
  selected: readonly string[] | undefined,
  artifactDir?: string,
  retry: RetryOptions & { evidence?: GateEvidenceOptions; changedPaths?: ReadonlySet<string>; retryBaseCommand?: string; onGate?: GateContext["onGate"]; compareRecordedTests?: boolean; baseTests?: GateContext["baseTests"] } = {},
  retried = false,
): Promise<GateResult> {
  const entry = baseline.commands.test;
  const startedAt = performance.now();
  const outcome = await withRuntimeCommandCleanup(() => evaluateManifestedTest(cmd, worktree, {
    changedPaths: retry.changedPaths,
    baselineDurations: classifiedFileDurations(entry),
    longestFile: entry?.longestFile,
    overallCeilingMs: effectiveCeilingMs(entry),
    artifactDir,
    evidence: runtimeCheckedEvidence(retry.evidence),
    retryBaseCommand: retry.retryBaseCommand, // OBS-1166: the un-narrowed command for a selected screen's stranded retry
    allowStrandedRecovery: !retried,
    ...(retry.compareRecordedTests && entry && !baseline.refusal
      ? { forgivenessBaseline: { entry, provenance: baseline.provenance } } : {}),
  }));
  checkNodeRuntimes(gateChildCouldNotStart(outcome));
  const wallMs = performance.now() - startedAt;
  const reportPath = outcome.reportPath;
  const capacity = combinePhaseCapacities(outcome.phaseCapacities, outcome.meta.nonce, outcome.meta.recovery);
  const evidence = { evidenceReceipt: outcome.evidenceReceipt, evidenceReceipts: outcome.evidenceReceipts,
    capacityStamp: { phases: outcome.phaseCapacities ?? [], eligible: capacity !== undefined }, ...(capacity ? { capacity } : {}) };
  const rowOf = (measured: Pick<ManifestGateOutcome, "pass" | "details" | "meta">) => stampStructuredInfra({ ...evidence, gate: "test", pass: measured.pass, details: measured.details,
    meta: { ...measured.meta, reportPath, ...(retry.compareRecordedTests ? { recordedTestComparison: true } : {}) } });
  let result = rowOf(outcome);
  const disposition = failureDisposition(outcome);
  const shaped = disposition === "behavioral" && timeoutShaped(outcome.details) && RUNNER_INFRA_DIAGNOSTIC_RE.test(outcome.details);
  if (!retried && outcome.meta?.retryable !== false && retry.retryBaseCommand !== REOBSERVATION_RETRY_BASE
      && (shaped || (retry.authorizeRetry && disposition === "infrastructure"))) {
    const waitedMs = await waitForCalmWindow(executionSignal());
    if (!calmWindowReady()) return { ...result, meta: { ...result.meta, recoveryBlocked: "calm window unavailable within the existing wait ceiling" } };
    if (retry.authorizeRetry && !retry.authorizeRetry("infra")) {
      return { ...result, meta: { ...result.meta, recoveryBlocked: "infrastructure retry allowance exhausted or subject unavailable" } };
    }
    if (selected === undefined && retry.onGate) {
      const { nonce, manifest } = outcome.meta;
      const receipts = outcome.evidenceReceipts ?? (outcome.evidenceReceipt ? [outcome.evidenceReceipt] : []);
      await retry.onGate({ phase: "note", gate: "test", name: "test-rerun-admitted", payload: {
        nonce: typeof nonce === "string" && nonce.length > 0 ? nonce : null,
        disposition: shaped ? "timeout-shaped behavioral" : "infrastructure",
        classification: outcome.classification ?? null,
        reportPath: reportPath ?? null,
        manifestFiles: Array.isArray(manifest) ? manifest.length : null,
        wallMs,
        receiptInvocationIds: receipts.map((receipt) => receipt.invocationId),
      } });
      executionSignal()?.throwIfAborted();
    }
    const retriedResult = await runVitestManifestGate(worktree, cmd, baseline, selected, artifactDir, retry, true);
    const rerun = { count: 1, waitedMs, firstReportPath: reportPath };
    return { ...retriedResult, evidenceReceipts: [...(outcome.evidenceReceipts ?? []), ...(retriedResult.evidenceReceipts ?? [])],
      meta: { ...retriedResult.meta, ...(shaped
        ? { remeasured: { ...rerun, first: { pass: outcome.pass, details: outcome.details, meta: outcome.meta } } }
        : { runnerInfraRerun: rerun }) } };
  }
  // Without a failed file only a limit on coverage was missed.
  const failingFiles = Array.isArray(outcome.meta.failingFiles) ? outcome.meta.failingFiles as string[] : [];
  if (retry.baseTests && outcome.against && outcome.meta.disposition !== "interrupted") {
    const base = await retry.baseTests(failingFiles);
    if (base) {
      const compared = outcome.against(base);
      // The job that measured it adds its own record to the row; the comparison keeps that.
      const { verificationJob, verificationJobPath } = outcome.meta;
      result = rowOf({ ...compared, meta: { ...compared.meta, verificationJob, verificationJobPath, comparedAtBase: true } });
    }
  }
  return selected ? { ...result, meta: { ...result.meta, selectedTests: [...selected] } } : result;
}

/** A retry base no runner invocation parses. evaluateManifestedTest builds its stranded single-fork
 * retry from the base it is handed, and one it cannot parse throws before any spawn — so this base
 * disables that inner recovery: a worker-RPC-stranded re-observation comes back infra (the caller
 * parks it as ambiguous) instead of launching a second execution. runVitestManifestGate reads it as
 * the mark of a diagnostic subset, which never buys the outer timeout-shaped remeasurement either. */
export const REOBSERVATION_RETRY_BASE = "tickmarkr-reobservation-refuses-stranded-retry";

/** OBS-1106 residual: ONE isolated re-observation of a timeout-shaped red's attributed failing files on
 * the same checkout, narrowed exactly as a screen is. Never cached and never a verdict: the caller
 * keeps the original red and reads this only to decide whether that red is chargeable. Exactly one
 * execution — the bounded infra/host-starved retries and the stranded single-fork recovery are all
 * refused, so a diagnostic never buys more. */
export async function reobserveTestFiles(worktree: string, testCmd: string, baseline: Baseline, files: string[], artifactDir?: string,
  evidence?: GateEvidenceOptions): Promise<GateResult> {
  const cmd = testCommandForFiles(testCmd, files, worktree);
  if (!isVitestTestCommand(testCmd, worktree)) {
    const [result] = await withRuntimeCommandCleanup(() => compareToBaseline(worktree, { test: cmd }, baseline, ["test"], {
      selected: files, authorizeRetry: () => false, evidence: runtimeCheckedEvidence(evidence), onReceipt: checkRuntimeReceipt,
    }));
    checkNodeRuntimes();
    return result!;
  }
  const r = await runVitestManifestGate(worktree, cmd, baseline, files, artifactDir,
    { retryBaseCommand: REOBSERVATION_RETRY_BASE, evidence });
  // fail closed whatever a recovery did: a re-observation never reads a recovered verdict
  return r.meta?.recovery === undefined ? r
    : { ...r, pass: false, meta: { ...r.meta, classification: "infra", infra: true, retryable: false, recoveryRefused: true } };
}

const FAILURE_IDENTITY_RE = /\b(?:AssertionError|FAIL\s+\S|Tests?\s+\d+\s+failed|expected\s+.+\s+to\s+)\b/i;

/** A cached test green needs a normal exit receipt, and a forgiven one needs a kill-text check.
 * Only historical results predate signal classification at the producer. */
function classifyCachedTest(g: GateResult): void {
  if (g.gate !== "test" || g.meta?.infra === true) return;
  const legacy = g.infraStructured !== true;
  if (!legacy && !g.pass) return; // A fresh producer already decided whether this red delivered a verdict.
  const termination = g.evidenceReceipt?.termination.kind;
  const exitCode = g.evidenceReceipt?.termination.exitCode;
  const killed = termination === "signal" || (legacy && (exitCode === 137 || exitCode === 143 || (!g.pass && SIGNAL_EXIT_RE.test(g.details))));
  const killTextUnread = Array.isArray(g.meta?.forgivenFingerprints) && g.meta.killTextRead !== true;
  const unproven = g.pass && g.meta?.skipped !== true && (killTextUnread || termination !== "exit");
  if (!(killed || unproven)) return;
  if (!g.pass) {
    const named = Array.isArray(g.meta?.failingTests) && g.meta.failingTests.length > 0;
    if (named || FAILURE_IDENTITY_RE.test(g.details)) return;
  }
  g.pass = false;
  g.meta = { ...g.meta, classification: "infra", infra: true, retryable: false,
    kind: killed || (termination && termination !== "exit") ? "signal-exit" : termination ? "kill-text-unread" : "no-exit-receipt" };
}

// The Node child_process channel supplies the actual spawn and exit events, including when
// inherited pipes keep the shell receipt pending after exit. Concurrent batteries have separate scopes.
const testCommandScope = new AsyncLocalStorage<symbol>();
async function observeTestLoad(
  run: (onReceipt: (r: ShellReceipt) => void, onSample: (load: number) => void) => Promise<GateResult>,
) {
  const scope = Symbol("test command");
  const ticks: number[] = [];
  const byPid = new Map<number, number[]>();
  const observeChild = (event: unknown) => {
    if (testCommandScope.getStore() !== scope) return;
    const { process: child } = event as { process: ChildProcess };
    child.once("spawn", () => {
      const pid = child.pid;
      if (pid === undefined) return;
      const from = ticks.length;
      const first = loadProvider();
      child.once("exit", () => byPid.set(pid, [first, ...ticks.slice(from), loadProvider()]));
    });
  };

  let scriptedPid: number | undefined;
  const children = channel("child_process");
  children.subscribe(observeChild);
  try {
    const result = await testCommandScope.run(scope, () => run(r => { scriptedPid = r.pid; }, load => ticks.push(load)));
    // A retry returns its own job report or scripted receipt. Only its payload PIDs can
    // contribute, including both passes when they jointly produced a manifested verdict.
    const job = result.meta?.verificationJob as VerificationJobReport | undefined;
    const pids = job ? job.phases.filter(p => p.phase === "first-pass" || p.phase === "continuation").map(p => p.pid)
      : [result.evidenceReceipt ? scriptedPid : undefined];
    const samples = pids.flatMap(pid => pid === undefined ? [] : byPid.get(pid) ?? []);
    return { result, samples };
  } finally {
    children.unsubscribe(observeChild);
  }
}

/** Row 587 (a): the cell of the closed STORE table that refuses an executed test red a reusable verdict. */
export type NotReusableCell = "hang-kill" | "signal-kill" | "mean-load" | "peak-load";
/** Row 587 (a), the closed STORE table, over the executed invocation's OWN one-second load samples (never the summed
 * telemetry stamp). The two structured kills refuse whether or not samples exist, read from typed fields only — a kill
 * signal's name in output text is no evidence. Load refuses only a red that was eligible for the store; missing or
 * non-finite samples, a green and any other gate are stored as before. An infra result keeps its classification. */
export function storeRefusal(r: GateResult, samples: readonly number[] | undefined, cores = availableParallelism()): NotReusableCell | undefined {
  if (r.gate !== "test" || r.pass) return undefined;
  const continuation = r.meta?.continuation as { kind?: unknown } | undefined;
  // The watchdog's structured kill, of the invocation itself or of its single-fork continuation.
  if (r.meta?.kind === "hang" || continuation?.kind === "hang") return "hang-kill";
  // The primary receipt belongs to the ending attempt. History can still contain a signal
  // from an earlier attempt when a retry failed before it could produce a receipt.
  if (r.evidenceReceipt?.termination.kind === "signal") return "signal-kill";
  if (isInfraResult(r) || !samples?.length || !samples.every(Number.isFinite)) return undefined;
  if (meanLoadReached(samples.reduce((sum, value) => sum + value, 0) / samples.length, cores)) return "mean-load";
  return Math.max(...samples) >= 4 * cores ? "peak-load" : undefined;
}
const notReusable = (r: GateResult, cell: NotReusableCell): GateResult => ({ ...r, meta: { ...r.meta, notReusable: cell } });

/** OBS-1151: one parsed judgment as the journal keeps it — the judged commit, the seat, and per criterion
 * its subject key, ruling and cited paths. Never a verdict to reuse: only a subject to compare against. */
export interface PriorJudgment {
  commit: string;
  judge?: string;
  criteria: ReadonlyArray<{ id: string; key: string; met: boolean; paths: readonly string[] }>;
}

/** OBS-1151: a criterion's comparable subject — its canonical text, the task's declared bounds and the
 * operator context. The cited files' blobs are compared separately, over the union of both citations. */
export function judgmentSubjectKey(task: Pick<Task, "files" | "outOfScope">, criterion: string, operatorContext?: string): string {
  return createHash("sha256").update(JSON.stringify([criterion, [...task.files].sort(), [...(task.outOfScope ?? [])].sort(), operatorContext ?? ""])).digest("hex");
}

async function blobAt(worktree: string, commit: string, path: string): Promise<string | undefined> {
  const r = await shGit(`git rev-parse --verify --quiet ${shq(`${commit}:${path}`)}`, worktree);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
}

export interface JudgeContradiction { id: string; met: boolean; priorMet: boolean; priorCommit: string; paths: string[] }

/** OBS-1151: the criteria whose fresh ruling reverses the newest prior ruling on the same subject key whose
 * cited paths hold the identical blob at both commits (older comparable priors are still found behind a
 * newer prior on different blobs). A citation-less side or an
 * unreadable blob is unknown, never identical — that criterion's fresh ruling is simply fresh. */
export async function judgeContradictions(
  worktree: string, head: string,
  fresh: PriorJudgment["criteria"], priors: readonly PriorJudgment[],
): Promise<JudgeContradiction[]> {
  const found: JudgeContradiction[] = [];
  for (const c of fresh) {
    if (!c.paths.length) continue;
    // C-3 (D-669): the comparable prior is the NEWEST one on identical cited blobs, not the newest one
    // carrying the key — PASS(A) → FAIL(B) → fresh FAIL(A) must still be adjudicated against PASS(A).
    for (const prior of priors) {
      const was = prior.criteria.find((q) => q.key === c.key);
      if (!was || !was.paths.length) continue;
      const paths = [...new Set([...was.paths, ...c.paths])].sort();
      let identical = true;
      for (const path of paths) {
        const [before, now] = await Promise.all([blobAt(worktree, prior.commit, path), blobAt(worktree, head, path)]);
        if (!before || !now || before !== now) { identical = false; break; }
      }
      if (!identical) continue;
      if (was.met !== c.met) found.push({ id: c.id, met: c.met, priorMet: was.met, priorCommit: prior.commit, paths });
      break;
    }
  }
  return found;
}

/** ANL-023 §7.4: an adjudication subject's change of state, closed. */
type AdjudicationSubjectLeg = "moved" | "restored" | "witness" | "unreadable";
interface SubjectWitness { ref?: string; logs: string[] }
const SUBJECT_LEG_TEXT: Record<AdjudicationSubjectLeg, string> = {
  moved: "moved", restored: "moved and restored", witness: "could not be witnessed", unreadable: "is unreadable",
};

/** ANL-023 §7.4 S0, read-only: HEAD's symbolic state and its reflog W(HEAD) — plus, when attached, its branch's
 * W(R) — each valid for the sampled `commit`. A move made inside the checkout writes both logs, a branch move from
 * another worktree only the branch's, a same-commit retarget only HEAD's, so both are kept. */
async function openSubjectWitness(dir: string, commit: string): Promise<SubjectWitness | { leg: "witness" | "unreadable" }> {
  const sym = await shGit("git symbolic-ref -q HEAD", dir);
  if (sym.code !== 0 && sym.code !== 1) return { leg: "unreadable" };
  const ref = sym.code === 0 ? sym.stdout.trim() : undefined;
  const logs: string[] = [];
  for (const name of ref ? ["HEAD", ref] : ["HEAD"]) {
    const w = await reflogWitness(dir, name);
    if (w.code !== 0 || w.lines[0] !== commit) return { leg: "witness" };
    logs.push(w.lines.join("\n"));
  }
  return { ref, logs };
}

/** ANL-023 §7.4, after the seat returns: HEAD = `commit`, its symbolic state and referent unchanged, and both logs
 * line for line as S0 found them — or the leg that changed, with the HEAD it found. */
async function adjudicationSubjectChange(dir: string, commit: string, s0: SubjectWitness): Promise<{ leg: AdjudicationSubjectLeg; found: string } | undefined> {
  const head = await shGit("git rev-parse HEAD", dir);
  if (head.code !== 0) return { leg: "unreadable", found: "unreadable" };
  const found = head.stdout.trim();
  if (found !== commit) return { leg: "moved", found };
  const sym = await shGit("git symbolic-ref -q HEAD", dir);
  if (sym.code !== 0 && sym.code !== 1) return { leg: "unreadable", found: "unreadable" };
  if ((sym.code === 0 ? sym.stdout.trim() : undefined) !== s0.ref) return { leg: "moved", found };
  for (const [i, name] of (s0.ref ? ["HEAD", s0.ref] : ["HEAD"]).entries()) {
    const w = await reflogWitness(dir, name);
    if (w.code !== 0) return { leg: "unreadable", found: "unreadable" };
    if (w.lines.join("\n") !== s0.logs[i]) return { leg: "restored", found };
  }
  return undefined;
}

/**
 * Queue row 575: gates.dataFixtures as the run STARTED with it — the run-start row's journaled effective policy,
 * never the configuration a resume reloaded nor the task's worktree. A gate call with no run journal (standalone
 * verify, whose configuration is the candidate checkout's) and a run journal with no readable declaration (a
 * historical run, a malformed row) declare no fixture, so the class fails closed to logic. Journal.append masks
 * credential shapes, and a masked glob no longer names what was declared (a resumed glob redacting to it may differ),
 * so a masked declaration declares nothing: the resumed configuration never supplies or restores a glob.
 */
export function runStartDataFixtures(ctx: Pick<GateContext, "artifactDir" | "runJournalDir" | "verificationScope">): string[] {
  const dir = ctx.runJournalDir ?? (ctx.verificationScope === "standalone" ? undefined : ctx.artifactDir);
  if (!dir) return [];
  let declared: unknown;
  try {
    // Preserve the journal bytes until the run-start row is found. Lossy UTF-8 decoding
    // could turn an unreadable declaration into one that matches a different path.
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const line of readFileSync(join(dir, "journal.jsonl"), "latin1").split("\n")) {
      if (!line.includes('"run-start"')) continue;
      const row = JSON.parse(decoder.decode(Buffer.from(line, "latin1"))) as {
        event?: unknown; data?: { effectivePolicy?: { config?: { gates?: { dataFixtures?: unknown } } } };
      };
      if (row.event !== "run-start") continue;
      declared = row.data?.effectivePolicy?.config?.gates?.dataFixtures;
      break;
    }
  } catch { return []; }
  if (!Array.isArray(declared) || !declared.every((glob) => typeof glob === "string" && glob.length > 0 && !glob.includes(MASK))) return [];
  return declared;
}

export async function runGates(
  task: Task,
  ctx: GateContext,
): Promise<{ results: GateResult[]; commits: string[]; candidateControl?: GateCandidateControl }> {
  const results: GateResult[] = [];
  const dataFixtures = runStartDataFixtures(ctx);
  const fixtureCfg: TickmarkrConfig = { ...ctx.cfg, gates: { ...ctx.cfg.gates, dataFixtures } };
  const evidence = runtimeCheckedEvidence({
    artifactDir: ctx.artifactDir,
    runId: ctx.buildReceiptIdentity?.runId ?? ctx.artifactDir ?? "standalone",
    taskId: task.id, attempt: ctx.buildReceiptIdentity?.attempt ?? 0,
    // OBS-1140: task and standalone gates honour the configured quota, not the built-in default.
    quotaBytes: ctx.cfg.gates?.evidenceQuotaBytes,
    ...ctx.evidence,
  });
  // Receipt identity belongs to this round, never to a cached verdict. Each call from the shell
  // allocates a new invocation, including retries whose local spawn counter starts at one again.
  let currentBuild: CommandReceiptAttribution | undefined;
  let buildStarted = false;
  let receiptNotes = Promise.resolve();
  const beginBuild = (): CommandReceiptAttribution => {
    buildStarted = false;
    currentBuild = { ...(ctx.buildReceiptIdentity ?? {
      runId: ctx.artifactDir ?? "standalone", taskId: task.id, attempt: 0, gateRound: 0,
    }), invocation: randomUUID() };
    return { ...currentBuild };
  };
  const buildReceipt = (receipt: ShellReceipt, reason?: string): void => {
    const matches = currentBuild !== undefined && receipt.attribution !== undefined
      && (Object.keys(currentBuild) as Array<keyof CommandReceiptAttribution>)
        .every((key) => receipt.attribution![key] === currentBuild![key]);
    const attributed = matches && (receipt.outcome === "started" || !receipt.confirmedStart || buildStarted);
    if (attributed) buildStarted = receipt.outcome === "started";
    const { attribution, ...observation } = receipt;
    const payload = attributed ? { ...receipt, gate: "build", ...(reason ? { reason, freshBuildRan: false } : {}) } : {
      ...observation, gate: "build", attributionStatus: "unattributed",
      reportedAttribution: attribution,
    };
    // Shell observers are synchronous. Serialize asynchronous note sinks and drain before the
    // verdict (also on cancellation), without letting an observer change execution or retry policy.
    receiptNotes = receiptNotes.then(async () => {
      await ctx.onGate?.({ phase: "note", gate: "build", name: "build-receipt", payload });
    }).catch(() => {});
  };
  const noBuild = async (outcome: "reused-result" | "skipped" | "refused", reason: string) => {
    buildReceipt({ outcome, confirmedStart: false, attribution: beginBuild() }, reason);
    await receiptNotes;
  };
  let selectionDecision: Record<string, unknown> | undefined;
  let lastSelected: GateResult | undefined;
  const selectedRed = () => lastSelected?.pass === false && lastSelected.meta?.skipped !== true;
  const attributedRepair = task.gates.includes("test") && (ctx.requiredRepairTests?.length ?? 0) > 0;
  const byGateOrder = (a: GateResult, b: GateResult) => GATE_NAMES.indexOf(a.gate as GateName) - GATE_NAMES.indexOf(b.gate as GateName);
  const projectResults = (fullTestDeferred = false) => {
    const projected = [...results];
    if (!fullTestDeferred && attributedRepair && !projected.some(r => r.gate === "test")) {
      // A decisive sibling can stop the round before full verification. The returned test entry
      // describes that skip without making the screen's infrastructure failure a second blocker.
      projected.push(lastSelected && lastSelected.meta?.skipped !== true ? lastSelected : stampStructuredInfra({
        gate: "test", pass: false, details: "full verification job skipped because the round ended early",
        meta: { skipped: true, selectionDecision, selectedTests: lastSelected?.meta?.selectedTests },
      }));
    }
    return projected.sort(byGateOrder);
  };
  // OBS-635: a stale in-battery full green buys one fresh merge-candidate job (see answersNow).
  let rerunFull = false;
  let commits: string[] = [];
  // Row 486: stamp the tree sampled for the cache lookup, before the test command can change it.
  // Rows without a test identity (for example a skipped gate) record the current tree if readable.
  const withTestTree = async (result: GateResult, measuredTree?: string): Promise<GateResult> => {
    if (!ctx.journalTestTree || result.gate !== "test" || isUnconfiguredProof(result.meta?.testProof)) return result;
    const tree = measuredTree ?? await getWorktreeTree(ctx.worktree);
    return tree ? { ...result, meta: { ...result.meta, tree } } : result;
  };
  // Check before cache identity, npm policy probes, or any gate command.
  const dependencyRefusal = dependencyLinkRefusal(ctx.worktree);
  if (dependencyRefusal) {
    const gate = GATE_NAMES.find(g => task.gates.includes(g)) ?? "build";
    const result = stampStructuredInfra(await withTestTree({ gate, pass: false, details: dependencyRefusal,
      meta: { infra: true, classification: "infra", retryable: false, kind: "workspace-dependency" } }));
    await noBuild("refused", dependencyRefusal);
    checkNodeRuntimes();
    await ctx.onGate?.({ phase: "end", gate, result });
    checkNodeRuntimes();
    results.push(result);
    return { results: projectResults(), commits: [] };
  }
  if (ctx.missingPackages !== undefined) {
    const gate = GATE_NAMES.find(g => task.gates.includes(g)) ?? "build";
    const result = await withTestTree({ gate, pass: false, details: `the packages that this change names cannot be installed, so nothing was checked. ${ctx.missingPackages}`, meta: { kind: "dependency-install" } });
    await noBuild("refused", "the packages of this change cannot be installed");
    checkNodeRuntimes();
    await ctx.onGate?.({ phase: "end", gate, result });
    checkNodeRuntimes();
    results.push(result);
    return { results: projectResults(), commits: [] };
  }
  const stateDir = ctx.stateDir ?? resolveStateDir(ctx.worktree, ctx.artifactDir);
  const verdictStore = getVerdictStore(stateDir);
  // R41: the verification protocol and the EFFECTIVE npm lifecycle policy measured for THIS
  // checkout — the policy its runner children receive (an explicit process export, else npm's own
  // resolved config for this worktree, project npmrc included). Every result leaves through
  // withTelemetry carrying it, so the daemon's gate-result row records what the gate measured under
  // rather than a session-wide value resolved somewhere else.
  const verification = verificationProtocol(process.env, ctx.worktree);
  // VC-1: a reused verdict is journaled as its own row (the daemon appends every note by name) so
  // the ledger names the reuse and the identity even where the gate-result row's details must stay
  // the fresh verdict's (see formatReusedRow).
  const noteReuse = (gate: GateName, r: GateResult, id: VerificationIdentity) =>
    ctx.onGate?.({ phase: "note", gate, name: "gate-reused-verdict", payload: { gate, pass: r.pass, details: r.meta?.reusedDetails, ...reusedIdentity(id) }, result: r });
  // OBS-1055: on a recheck a cached red is the answer the operator just said was wrongly given; it is
  // journaled as discarded and the gate runs. Returns true when the hit must NOT be reused.
  // Row 337 (D-2181 D3): a pending fresh force refuses every cached TEST verdict, a green one included.
  const operatorDiscarded = new Set<GateName>();
  const discardCachedRed = async (gate: GateName, hit: GateResult): Promise<boolean> => {
    // Reds written before R414 never compared the report with the recorded baseline.
    if (gate === "test" && !hit.pass && ctx.verificationScope !== "standalone" && !ctx.baseline.refusal
      && ctx.baseline.commands.test?.exitCode && !ctx.baseline.commands.test.infra
      && hit.meta?.recordedTestComparison !== true && isVitestTestCommand(ctx.commands.test!, ctx.worktree)) return true;
    const forced = gate === "test" && ctx.pendingFreshForce === true;
    const reason = ctx.recheck ? "recheck" : ctx.cachedRedBypass ?? (forced ? "pending-fresh-force" : undefined);
    if (!reason || (hit.pass && !forced)) return false;
    if (reason === "recheck" || reason === "operator-rerun") operatorDiscarded.add(gate);
    await ctx.onGate?.({ phase: "note", gate, name: reason === "recheck" ? "recheck-rerun" : "gate-rerun",
      payload: { gate, reason: hit.pass ? "cached-green-discarded" : "cached-red-discarded", ...(reason === "recheck" ? {} : { bypass: reason }) }, result: hit });
    return true;
  };
  // Row 337 (D-2181 D3): a verdict this round EXECUTED is stored with its origin; a reused one is never re-stored.
  const stored = (r: GateResult): GateResult =>
    ({ ...r, meta: { ...r.meta, source: "gate", runDir: ctx.artifactDir, ...(ctx.provenance ? { origin: ctx.provenance } : {}) } });
  // OBS-1168(c): every judge/review seat this round opens, so a failed sibling can cancel the other.
  // A cancelled round dispatches, re-routes and publishes nothing more; its closed seats' own errors
  // are consequences of the cancel, never a second failure.
  // A seat whose creation was still pending at the cancel is refused before dispatch: onSlot runs inside
  // llm.ts's launch guard, so the throw closes (and awaits) that half-launched pane and never runs it.
  const semanticSlots = new Set<Slot>();
  const closing: Promise<unknown>[] = [];
  const via: GateVia | undefined = ctx.via && {
    ...ctx.via, onSlot: (slot) => {
      semanticSlots.add(slot);
      ctx.via!.onSlot?.(slot);
      if (cancelled) throw new Error("semantic round cancelled before dispatch");
    },
  };
  let cancelled = false;
  const cancelSemantic = () => {
    if (cancelled) return;
    cancelled = true;
    for (const slot of semanticSlots) closing.push(via!.driver.close(slot).catch(() => {}));
  };
  const enabled = (g: GateName) => task.gates.includes(g) && enabledByShape(ctx.cfg, task.shape, g);
  const testRuns = enabled("test") && ctx.commands.test !== undefined;
  const semantic = enabled("acceptance") || enabled("review");
  // v2.6.7 T1 (closed order table): after the cheap build/lint/evidence/scope checks, acceptance and
  // review run BEFORE any test-gate payload for every candidate — fresh, semantic repair, or a test-red
  // repair without an admitted diagnostic — so a decisive semantic red costs zero test starts. Only a
  // attributed behavioral test-red repair may run its known failures and admitted covering files first.
  // A review that returned NO verdict is not a red that ends the round before its test proof: the
  // daemon re-asks only the review (runReviewRecovery) and merges on the rows beside it, so the round
  // still buys its full job. The row stays red; the round is unsatisfied until that recovery answers.
  // A gate that DECLINED (meta.skipped, R3) is no red either: a declined review no longer ends the round
  // just because it now precedes the test gate.
  const failed = () => results.some((r) => !r.pass && r.meta?.skipped !== true && !(r.gate === "review" && r.meta?.noVerdict === true));
  // D-974: set once the cheap checks pass. From then on an enabled gate the round leaves unrun is owed
  // proof (done()) unless a decisive red already decided the round.
  let proofOwed = false;
  let independencePark = false;
  let independenceTestOwed = false;
  // v2.0 T2 (OBS-554): this round's per-gate measurement. Every interval a gate actually spends
  // executing is added HERE, at the call site that runs it, so a gate that runs twice (the test
  // gate's screen and its full suite) sums to its own cost and never to the span between them.
  const spans = new Map<string, GateTelemetry>();
  const loadSamples = new Map<string, number[]>();
  // Row 587 (a): a refused red leaves no older reusable entry under its identity, green or red, so the next round executes.
  const forget = (...ids: (VerificationIdentity | undefined)[]) => {
    for (const id of ids) if (id?.tree) rmSync(join(verdictStore.dir, `verdict-${verificationIdentityKey(id)}.json`), { force: true });
  };
  // The test gate's two halves, kept apart as well as summed: `durationMs` alone cannot say whether
  // a slow round was a slow subset or a slow full suite, and the parked scheduler's threshold is
  // defined over the full-suite cost.
  let selectedDurationMs: number | undefined;
  let fullDurationMs: number | undefined;
  const startMeasurement = (onSample?: (load: number) => void) => {
    const at = Date.now();
    const samples = [loadProvider()];
    const timer = setInterval(() => {
      const load = loadProvider();
      samples.push(load);
      onSample?.(load);
    }, 1_000);
    timer.unref();
    return () => {
      clearInterval(timer);
      samples.push(loadProvider());
      return { durationMs: Date.now() - at, samples };
    };
  };
  const addMeasurement = (gate: string, measured: { durationMs: number; samples: number[] }) => {
    const prior = spans.get(gate);
    const samples = [...(loadSamples.get(gate) ?? []), ...measured.samples];
    loadSamples.set(gate, samples);
    spans.set(gate, {
      durationMs: (prior?.durationMs ?? 0) + measured.durationMs,
      load1Start: samples[0]!,
      load1End: samples[samples.length - 1]!,
      load1Max: Math.max(...samples),
      load1Mean: samples.reduce((sum, value) => sum + value, 0) / samples.length,
    });
  };
  const measure = async <T>(gate: string, run: () => Promise<T>, onSample?: (load: number) => void): Promise<T> => {
    const finish = startMeasurement(onSample);
    try {
      return await withRuntimeCommandCleanup(run);
    } finally {
      addMeasurement(gate, finish());
    }
  };
  // The measurement is attached at the ONE seam every result leaves this function through, so a
  // path that forgets to measure is visibly missing its telemetry rather than carrying a fabricated
  // zero. The daemon lifts these off `meta` onto the gate-result row (src/run/daemon.ts).
  const withTelemetry = async (result: GateResult, tree?: string): Promise<GateResult> => {
    result = stampStructuredInfra(await withTestTree(result, tree));
    const missing = !result.pass && ["build", "test", "lint"].includes(result.gate) && !isInfraResult(result) ? missingNote(ctx.worktree, result.details, gitSync) : undefined;
    if (missing && !result.details.includes(missing)) result = { ...result, details: `${result.details}\n\n${missing}` };
    // OBS-1106: retry provenance must not change a behavioral red's fingerprint. A slow
    // timeout can buy an in-round rerun while its next fresh observation runs at normal speed.
    // Keep the retry's timing and both receipts, but publish the same failure details for each.
    const rerun = hostStarvedRerunNote(result.meta?.hostStarvedRerun);
    if (result.gate === "test" && !result.pass && !isInfraResult(result) && rerun) {
      const prefix = `${rerun}: `;
      if (result.details.startsWith(prefix)) result = { ...result, details: result.details.slice(prefix.length) };
    }
    if (result.gate === "test") {
      const selectedTests = result.meta?.selectedTests ?? lastSelected?.meta?.selectedTests;
      if (selectionDecision || selectedTests) result = { ...result, meta: { ...result.meta, selectionDecision, selectedTests } };
    }
    const span = spans.get(result.gate);
    if (!span) return { ...result, meta: { ...result.meta, verification } };
    return {
      ...result,
      meta: {
        ...result.meta,
        verification,
        ...span,
        ...(result.gate === "test" && selectedDurationMs !== undefined ? { selectedDurationMs } : {}),
        ...(result.gate === "test" && fullDurationMs !== undefined ? { fullDurationMs } : {}),
      },
    };
  };

  const sequence = GATE_NAMES.filter((g) => enabled(g));
  const total = sequence.length;
  const indexOf = (gate: GateName) => sequence.indexOf(gate) + 1;

  // The stamp lands here, on the ONE object that is both pushed and published, so the round's record
  // and its event stream carry byte-identical results — an invariant the fixtures pin.
  const publish = (stamped: GateResult, afterSettlement?: () => void) => {
    checkNodeRuntimes();
    results.push(stamped);
    afterSettlement?.();
    return ctx.onGate?.({ phase: "end", gate: stamped.gate as GateName, result: stamped });
  };
  const record = async (result: GateResult, tree?: string) => {
    await publish(await withTelemetry(result, tree));
  };

  const recordSelected = async (result: GateResult, files: string[], tree?: string, reused = false) => {
    let row: GateResult | undefined;
    if (reused || launchedTestPayload(result)) {
      // An infrastructure result is evidence that this leg ran, but it supplies no verdict.
      const inconclusive = !result.pass && result.meta?.dirtyWorktree !== true && isInfraResult(result);
      row = await withTelemetry({ ...result, meta: { ...result.meta, selectedTests: files,
        ...(inconclusive ? { skipped: true } : {}) } }, tree);
      // A reuse row keeps the cached verdict's scope and receipt. Only launches update this round's selection.
      checkNodeRuntimes();
      if (!reused) lastSelected = row;
      await ctx.onGate?.({ phase: "end", gate: "test", result: row });
    }
    // Each leg and the full job measure from zero and keep their separate intervals.
    spans.delete("test");
    loadSamples.delete("test");
    selectedDurationMs = undefined;
    return row;
  };

  const emitStart = async (gate: GateName, parentAt?: number, reason?: GateRerunReason, awaitingSeat?: true) => {
    operatorDiscarded.delete(gate);
    await ctx.onGate?.({ phase: "start", gate, index: indexOf(gate), total,
      ...(parentAt === undefined ? {} : { parentAt }),
      ...(reason === undefined ? {} : { rerunReason: reason }),
      ...(awaitingSeat === undefined ? {} : { awaitingSeat }),
    });
  };

  // Record the same identity the cache just used. The reason is decided only on the execution path.
  const toolOutcome = (gate: GateName, result: GateResult, identity?: VerificationIdentity, intermediate = false): GateResult => {
    if (!ctx.journalTestTree || result.meta?.skipped === true || result.evidenceReceipt?.termination.kind === "not-started") return result;
    const reason = intermediate || result.meta?.reused === true ? undefined : ctx.rerunReason?.(gate, identity);
    const rerunReason = reason && reason !== "forced" && reason !== "worktree rebuilt" && operatorDiscarded.has(gate)
      ? "operator rerun" : reason;
    return { ...result, meta: { ...result.meta,
      ...(identity && { verificationKey: verificationIdentityKey(identity), verificationTree: identity.tree }),
      ...(rerunReason && { rerunReason }),
    } };
  };

  // The returned array stays in GATE_NAMES order however few gates a short-circuiting round reached.
  const done = async (candidateControl?: GateCandidateControl) => {
    // v1.87 T5: no round returns a MERGEABLE GREEN on a dirty tree. The battery is not the only gate
    // that executes shell in this worktree — the acceptance gate runs command and named-test oracles
    // (acceptance.ts:264,275) and both verdict gates dispatch a vendor CLI here — so the last word on
    // cleanliness has to be the round's last act rather than the battery's. `results` is what the
    // daemon merges on (daemon.ts `results.every(gateSatisfied)`), so the withdrawal lands there; the
    // journal keeps both the green and its retraction, the honest record of a verdict that did not
    // survive its own round.
    const last = [...results].sort(byGateOrder).at(-1);
    const satisfied = last && !selectedRed() && results.every((r) => r.pass || r.meta?.skipped === true);
    const proof = results.find((r) => r.gate === "test" && r.pass && r.meta?.reused !== true
      && r.meta?.skipped !== true && r.meta?.staleProof !== true && typeof r.meta?.reportPath === "string");
    const dirt = satisfied ? await dirtyWorktree() : undefined;
    if (satisfied && dirt) {
      candidateControl = undefined;
      const dirty = await dirtyRoundRefusal(last.gate as GateName, dirt);
      const refusal = await withTelemetry(last.gate === "test" ? withdrawResult(dirty, last) : dirty,
        typeof last.meta?.tree === "string" ? last.meta.tree : undefined);
      results[results.indexOf(last)] = refusal;
      await ctx.onGate?.({ phase: "end", gate: refusal.gate as GateName, result: refusal });
    }
    // Row 560: a fresh full proof must pass the final cleanliness check even when the round's
    // withdrawal lands on a different gate or a reviewer no-verdict leaves the round unsatisfied.
    if (proof && !dirt) {
      // Report-only: a row that cannot be built, persisted or journaled leaves the accepted results untouched.
      try {
        const clean = satisfied || !(await dirtyWorktree());
        const row = clean ? buildTestCostRow(ctx.worktree, proof, ctx.baseline) : undefined;
        if (row) {
          persistTestCost(ctx.artifactDir, task.id, row);
          await ctx.onGate?.({ phase: "note", gate: "test", name: "test-cost", payload: { ...row } });
        }
      } catch { /* report-only: never a verdict */ }
    }
    // D-974 (closed missing-proof table): owed rows land ONLY when the round holds no decisive red —
    // every unsatisfied row is infra or no-verdict and could be recovered — so a review-only recovery
    // can never merge over a gate the round never ran. After a decisive rejection the gates it left
    // unrun owe nothing. Selected rows live outside results, so an unrun full test is owed too. Gates the
    // task omits or its shape disables are outside `sequence` and create no debt.
    const unsatisfied = results.filter((r) => !gateSatisfied(r));
    const decisiveSelection = selectedRed() ? lastSelected : undefined;
    if (decisiveSelection) unsatisfied.push(decisiveSelection);
    const recoverable = proofOwed && unsatisfied.length > 0
      && unsatisfied.every((r) => r.meta?.infra === true || r.meta?.noVerdict === true);
    for (const gate of sequence) {
      // Queue row 626: a published review refusal keeps its own disposition while the test is owed.
      const owed = gate === "test"
        ? !candidateControl && testRuns && !decisiveSelection && (recoverable || independenceTestOwed)
        : recoverable;
      if (!owed || results.some(r => r.gate === gate)) continue;
      await record({ gate, pass: false, details: `${gate} not run — the round ended on a recoverable non-verdict before `
        + `${gate === "test" ? "its full verification job" : "this gate published a verdict"}; that proof is still owed on this subject`,
      meta: { skipped: true, infra: true, classification: "infra", retryable: false, gateOwed: gate, ...(gate === "test" ? { testOwed: true } : {}) } });
    }
    return { results: projectResults(candidateControl !== undefined), commits, ...(candidateControl && { candidateControl }) };
  };

  const toolGates = (["build", "lint"] as const).filter(enabled);

  /**
   * v1.87 T5: the shell gates run their commands against the WORKING TREE, while evidence, scope,
   * the judged diff and the merge all read COMMITS. Uncommitted work is therefore visible to
   * build/test/lint and invisible to everything that decides what ships — a green battery on a dirty
   * tree certifies a tree nobody will ever merge, and the committed diff it stands for was never run.
   *
   * That is not gatable-with-a-caveat, so the battery refuses it rather than gating it and hoping.
   * An unreadable `git status` is refused on the same rule: a tree that cannot be proven clean is not
   * proven clean. Returns the dirt (porcelain lines) to name in the refusal, or undefined when clean.
   *
   * The one exemption is tickmarkr's OWN droppings — root-level `.tickmarkr-*` (the adapters' usage
   * record). The harness wrote those, not the worker; they are not work anyone meant to merge, and
   * refusing a tree for the harness's own litter would fail every metered run. Nothing else is
   * exempt: an untracked source file is uncommitted work by every reading git offers.
   */
  const dirtyWorktree = async (): Promise<DirtSnapshot | undefined> => {
    const r = await shGit("GIT_OPTIONAL_LOCKS=0 git status --porcelain --untracked-files=all -z", ctx.worktree);
    if (r.code !== 0) return { text: `git status failed (exit ${r.code}) — the worktree cannot be proven clean`, entries: [] };
    const entries = parseStatusZ(r.stdout).filter((e) => !/^\.tickmarkr-[^/]*$/.test(e.path));
    if (!entries.length) return undefined;
    return { text: entries.map((e) => `${e.status} ${e.path}`).join("\n"), entries };
  };

  // Queue row 317 (b): semantic seats can leave files unrelated to the committed subject.
  // Validate the entire set before preserving or removing anything; standalone verify never owns it.
  const clearSeatLitter = async (dirt: DirtSnapshot): Promise<boolean> => {
    if (ctx.ownsWorktree !== true || !ctx.baseRef || !dirt.entries.length
      || dirt.entries.some((e) => e.status !== "??")) return false;
    const removed: Array<() => void> = [];
    let preservedRef: string | undefined;
    const paths = dirt.entries.map((e) => e.path);
    try {
      const diff = await shGit(`git diff --name-only -z ${shq(ctx.baseRef)}..HEAD`, ctx.worktree);
      if (diff.code !== 0) return false;
      const touched = new Set(diff.stdout.split("\0").filter(Boolean));
      if (paths.some((path) => touched.has(path))) return false;
      const litter = paths.map((path) => {
        const absolute = join(ctx.worktree, path);
        const st = lstatSync(absolute);
        if (!st.isFile() && !st.isSymbolicLink()) throw new Error("seat litter is not a file or symlink");
        // Retain the originals in case an unlink or the final cleanliness check fails.
        const target = st.isSymbolicLink() ? readlinkSync(absolute) : undefined;
        const bytes = target === undefined ? readFileSync(absolute) : undefined;
        return { absolute, restore: () => {
          if (target !== undefined) symlinkSync(target, absolute);
          else writeFileSync(absolute, bytes!, { flag: "wx", mode: st.mode });
        } };
      });
      preservedRef = await preserveWorktree(ctx.worktree, ctx.producer);
      if (!preservedRef) return false;
      // Never recurse or clean the checkout: unlink exactly the validated paths, one at a time,
      // only after the durable recovery ref exists.
      for (const entry of litter) {
        unlinkSync(entry.absolute);
        removed.push(entry.restore);
      }
      if (await dirtyWorktree()) throw new Error("seat litter clearance did not leave a clean worktree");
    } catch {
      for (const restore of removed) {
        try { restore(); } catch { /* A concurrent replacement stays in place; the ref retains the original. */ }
      }
      return false;
    }
    await ctx.onGate?.({ phase: "note", gate: "test", name: "worktree-litter-cleared", payload: {
      paths, preservedRef,
      reason: `Cleared ${paths.length} untracked seat litter path(s), starting with ${JSON.stringify(paths[0])}, preserved at ${preservedRef}.`,
    } });
    return true;
  };

  const DIRTY_WHY = `refusing to gate a dirty worktree: the shell gates run against the working tree while `
    + `evidence, scope and the merge read commits, so these uncommitted changes would be gated `
    + `and never merged (and the committed diff would never be run)`;

  // `left` names the command that CREATED the dirt when one did; a round-entry refusal has no culprit.
  const dirtyRefusal = async (gate: GateName, dirt: DirtSnapshot, left?: string): Promise<GateResult> => {
    let preservedRef: string | undefined;
    let preservationError: string | undefined;
    try {
      preservedRef = await preserveWorktree(ctx.worktree, ctx.producer);
    } catch (error) {
      // Never masks the refusal, but never pretends a snapshot exists either — surfaced below.
      preservationError = error instanceof Error ? error.message : String(error);
    }

    const dirtyPaths: string[] = [];
    let allUntracked = true;
    let totalBytes = 0;

    for (const { status, path } of dirt.entries) {
      dirtyPaths.push(path);
      if (status !== "??") {
        allUntracked = false;
      }
      try {
        const st = statSync(join(ctx.worktree, path));
        if (st.isFile()) {
          totalBytes += st.size;
        }
      } catch {
        // ignore deleted or unreadable
      }
    }

    let allAbsentFromDiff = true;
    if (ctx.baseRef) {
      try {
        const diffOut = await shGit(`git diff --name-only -z ${shq(ctx.baseRef)}..HEAD`, ctx.worktree);
        if (diffOut.code === 0) {
          // Paths in Git's newline output are C-quoted, which is not a lossless path encoding
          // (and must never be parsed as JSON). `-z` lets this comparison retain arbitrary
          // filenames exactly, including whitespace and non-ASCII bytes.
          const touched = new Set(diffOut.stdout.split("\0").filter(Boolean));
          for (const p of dirtyPaths) {
            if (touched.has(p)) {
              allAbsentFromDiff = false;
              break;
            }
          }
        } else {
          // An unreadable committed diff cannot prove the litter is unrelated to the worker.
          allAbsentFromDiff = false;
        }
      } catch {
        allAbsentFromDiff = false;
      }
    }

    const isInfra = Boolean(left && allUntracked && allAbsentFromDiff);
    const primaryFile = dirtyPaths[0] ?? "";

    const meta: Record<string, unknown> = {
      dirtyWorktree: true,
      ref: preservedRef,
      preservedRef,
      ...producerFields(ctx.producer),
      paths: dirtyPaths,
      files: dirtyPaths,
      path: primaryFile,
      file: primaryFile,
      bytes: totalBytes,
      byteCount: totalBytes,
    };

    if (left) {
      meta.dirtiedBy = gate;
      meta.culprit = left;
      meta.culpritCommand = left;
      meta.command = left;
    }

    if (isInfra) {
      meta.infra = true;
      meta.classification = "infra";
    }

    if (preservationError) {
      meta.preservationFailed = true;
      meta.preservationError = preservationError;
      // A refusal without a durable snapshot must never enter the ordinary repair/escalation
      // path: the daemon recognizes infra rows as terminal parks for this attempt. This also
      // overrides a chargeable entry/tracked-dirt classification, because retrying could lose
      // the only remaining copy of the worktree state.
      meta.infra = true;
      meta.classification = "infra";
      meta.retryable = false;
      meta.recoveryBlocked = "dirty worktree preservation failed; no recovery ref exists";
    }

    return {
      gate,
      pass: false,
      details: DIRTY_WHY
        + (left ? `. The ${gate} command (${left}) left them behind, so every gate after it would judge a tree nobody will merge:\n` : `:\n`)
        + dirt.text
        + (preservationError ? `\npreservation failed — the litter could not be snapshotted onto a recovery ref: ${preservationError}` : ""),
      meta,
    };
  };

  // The round-end withdrawal (see `done`). It blames no command: whatever dirtied the tree ran after
  // the last cleanliness check, and naming a culprit this function cannot identify would be a worse
  // record than naming the fact. `gate` is the verdict being withdrawn, not an accusation about who wrote.
  const dirtyRoundRefusal = async (gate: GateName, dirt: DirtSnapshot): Promise<GateResult> => {
    let preservedRef: string | undefined;
    let preservationError: string | undefined;
    try {
      preservedRef = await preserveWorktree(ctx.worktree, ctx.producer);
    } catch (error) {
      preservationError = error instanceof Error ? error.message : String(error);
    }

    const dirtyPaths: string[] = [];
    let totalBytes = 0;
    for (const { path } of dirt.entries) {
      dirtyPaths.push(path);
      try {
        const st = statSync(join(ctx.worktree, path));
        if (st.isFile()) {
          totalBytes += st.size;
        }
      } catch {}
    }

    const primaryFile = dirtyPaths[0] ?? "";
    return {
      gate,
      pass: false,
      details: `${DIRTY_WHY}. Every gate of this round was satisfied and the round ended dirty — something after `
        + `the last cleanliness check (the acceptance gate's command/test oracles, or a verdict gate's `
        + `vendor CLI) wrote into the worktree — so this mergeable result is withdrawn rather than merged. `
        + `Uncommitted at round end:\n${dirt.text}`
        + (preservationError ? `\npreservation failed — the litter could not be snapshotted onto a recovery ref: ${preservationError}` : ""),
      meta: {
        dirtyWorktree: true,
        dirtyAtRoundEnd: true,
        ref: preservedRef,
        preservedRef,
        ...producerFields(ctx.producer),
        paths: dirtyPaths,
        files: dirtyPaths,
        path: primaryFile,
        file: primaryFile,
        bytes: totalBytes,
        byteCount: totalBytes,
        ...(preservationError ? {
          preservationFailed: true,
          preservationError,
          infra: true,
          classification: "infra",
          retryable: false,
          recoveryBlocked: "dirty worktree preservation failed; no recovery ref exists",
        } : {}),
      },
    };
  };

  const fullTestIdentity = () => computeVerificationIdentity({
    worktree: ctx.worktree,
    gate: "test",
    scope: ctx.verificationScope,
    installed: ctx.installed,
    command: ctx.commands.test!,
    baseline: ctx.baseline,
    selectedSet: undefined,
    capacity: resolvedCapacity(),
  });
  // OBS-635: a full green answers only for the manifest it certified. The tree identity cannot see an
  // ignored generated test the runner would collect, so every full-green check rediscovers the
  // runner's listing NOW and requires the verdict's to equal it; a runner without a listing is bound by
  // its identity alone. So is a FRESH green that certified no manifest beside a runner that lists none
  // now: neither side holds a manifest that could have moved. A cached one certifies nothing (no reuse).
  // OOB M1: the listing is itself a command — one that creates an ignored collectable test AFTER taking
  // its own snapshot returns the manifest it just made stale, and neither cleanliness nor the identity
  // sees an ignored file. So an agreeing listing certifies only when STABLE: one more listing, taken
  // after the first one's side effects, must return the same set (one extra listing per proof, and only
  // on the agreeing path). An unstable listing is stale proof like any other moved manifest.
  const certifiesFullManifest = async (verdict: { pass: boolean; meta?: Record<string, unknown> }, fresh = false): Promise<boolean> => {
    if (!verdict.pass || !isVitestTestCommand(ctx.commands.test!, ctx.worktree)) return true;
    const certified = verdict.meta?.manifest;
    const current = await listFullManifest(ctx.commands.test!, ctx.worktree);
    if (fresh && certified === undefined && current === undefined) return true;
    if (!Array.isArray(certified) || current === undefined
      || certified.length !== current.length || ![...certified].sort().every((file, i) => file === current[i])) return false;
    const settled = await listFullManifest(ctx.commands.test!, ctx.worktree);
    return settled !== undefined && settled.length === current.length && settled.every((file, i) => file === current[i]);
  };
  // OBS-635: a full green — fresh or cached — answers only while the identity it measured and the complete
  // manifest the runner lists NOW still hold — the job's own command may have written an ignored lockfile or
  // a test the runner now collects. Checked before that green is cached, reused or published. `strict` (the in-battery job,
  // which may still buy a fresh one) adds D-598: an unmeasurable lifecycle on either side is not comparable
  // to anything (VerdictStore R41 refuses it), so two `unknown`s hashing equal is no unchanged identity.
  const answersNow = async (before: VerificationIdentity | undefined, verdict: GateResult, strict: boolean, fresh = strict): Promise<boolean> => {
    // The listing is a command too (it may write an ignored lockfile or a tracked byte), so it runs FIRST
    // and cleanliness and identity are sampled after it — never before.
    if (!(await certifiesFullManifest(verdict, fresh)) || await dirtyWorktree()) return false;
    const now = await fullTestIdentity();
    const measurable = (id: VerificationIdentity) => !strict || id.envParts?.verification?.lifecycle !== "unknown";
    return !!now && !!before && measurable(now) && measurable(before)
      && verificationIdentityKey(now) === verificationIdentityKey(before);
  };
  // A stale green is never green: an infra row naming why, unverdicted (skipped) while a fresh job supersedes it.
  const staleProof = (r: GateResult, superseded: boolean): GateResult => ({ ...r, pass: false,
    details: `stale full proof: this job's own command moved the verification identity or the complete manifest the runner `
      + `lists now, so its green answers an earlier subject — ${superseded ? "one fresh full job measures this one" : "failing closed"}\n${r.details}`,
    meta: { ...r.meta, infra: true, classification: "infra", retryable: false, staleProof: true, ...(superseded ? { skipped: true } : {}) } });

  // shell tools vs the shared baseline
  const retryOptions = (identity: VerificationIdentity | undefined): RetryOptions => ctx.singleExecution
    ? { authorizeRetry: () => false }
    : ctx.authorizeInfraRetry ? { authorizeRetry: (cause) => ctx.authorizeInfraRetry!(identity ? verificationIdentityKey(identity) : "",
      cause === "infra" ? "infrastructure" : "host-starved") }
    : {};

  const runTest = (commands: Record<string, string>, identity: VerificationIdentity | undefined, selected?: string[]) =>
    observeTestLoad((onReceipt, onSample) => measure("test", async () => {
      const opts = { ...retryOptions(identity), evidence };
      if (commands.test !== undefined && isVitestTestCommand(commands.test, ctx.worktree)) {
        const changedPaths = selected === undefined ? await candidateChangedPaths(ctx.worktree, ctx.baseRef) : undefined;
        return runVitestManifestGate(ctx.worktree, commands.test, ctx.baseline, selected, ctx.artifactDir,
          { ...opts, changedPaths, onGate: ctx.onGate, baseTests: ctx.baseTests, compareRecordedTests: ctx.verificationScope !== "standalone", ...(selected ? { retryBaseCommand: ctx.commands.test } : {}) });
      }
      return (await compareToBaseline(ctx.worktree, commands, ctx.baseline, ["test"], { ...opts, selected, baseRef: ctx.baseRef, onReceipt: receipt => { onReceipt(receipt); checkRuntimeReceipt(receipt); } }))[0]!;
    }, onSample));

  const runBattery = async (commands: Record<string, string>, selected?: string[], gates: readonly GateName[] = toolGates): Promise<GateResult | undefined> => {
    if (!gates.length) return;
    // T4 (OBS-265): one command at a time, stopping at the first red — a failed build no longer buys
    // any later tool before anyone reads its verdict.
    for (const g of gates) {
      const cmd = commands[g];
      if (g === "test" && cmd === undefined && ctx.testProof) {
        // Measure the disposition itself without starting a test job. A pending fresh force still projects
        // the disposition: the daemon refuses unconfigured proof wherever a real full execution is owed.
        const result = await measure<GateResult>(g, async () => ({
          gate: g, pass: false, details: UNCONFIGURED_PROOF_TEXT,
          meta: { skipped: true, testProof: ctx.testProof },
        }));
        await record(result);
        continue;
      }
      if (g === "test" && cmd === undefined && ctx.testIntentRefusal !== undefined) {
        // A mismatched or drifted intent has no exemption: no baseline skip may journal a green test row.
        const result = await measure<GateResult>(g, async () => ({
          gate: g, pass: false, details: ctx.testIntentRefusal!,
          meta: { skipped: true, infra: true, testIntentRefused: true },
        }));
        await record(result);
        return;
      }
      await emitStart(g);
      let r: GateResult | undefined;
      let ownSamples: number[] | undefined;
      let cached = false;
      let identity: VerificationIdentity | undefined;
      let lookedUp: VerificationIdentity | undefined; // the identity the cache read; a stale green re-samples `identity`
      if (cmd !== undefined) {
        identity = await computeVerificationIdentity({
          worktree: ctx.worktree,
          gate: g,
          scope: ctx.verificationScope,
          installed: ctx.installed,
          command: cmd,
          baseline: ctx.baseline,
          selectedSet: g === "test" ? selected : undefined,
          capacity: resolvedCapacity(),
        });
        // Row 337 (D-2181 D2): a single-execution round's test IS its one fresh execution — no cached
        // test verdict answers it, green or red; every other gate keeps its existing reuse.
        const hit = ctx.singleExecution && g === "test" ? undefined : verdictStore.get(identity);
        lookedUp = identity;
        if (hit) classifyCachedTest(hit); // Older entries predate classification at the write seam.
        if (hit && identity && !isInfraResult(hit) && (hit.pass || (ctx.verificationScope ?? "battery") === "battery")
            && !(await discardCachedRed(g, hit))) {
          // RE-PROOF: a cached FULL green is reused only after the current manifest listing, then cleanliness
          // and the identity sampled after it, agree with it. Stale, it is never relabelled: the fresh job
          // measures under the identity sampled now.
          if (g !== "test" || selected !== undefined || !hit.pass || await answersNow(identity, hit, false)) {
            r = formatReusedRow(hit, identity);
            cached = true;
            if (g === "build") await noBuild("reused-result", "verdict reused; no fresh build ran in this invocation");
            await noteReuse(g, r, identity);
          } else identity = await fullTestIdentity();
        }
      }
      if (!r) {
        if (g === "build" && !cmd) await noBuild("skipped", "no build command detected");
        try {
          if (g === "test") {
            ({ result: r, samples: ownSamples } = await runTest(commands, identity, selected));
          } else {
            r = (await measure(g, () => compareToBaseline(ctx.worktree, commands, ctx.baseline, [g], {
              ...retryOptions(identity), evidence,
              onReceipt: receipt => { checkRuntimeReceipt(receipt); if (g === "build") buildReceipt(receipt); },
              ...(g === "build" ? { taskBuildAttribution: beginBuild } : {}),
            })))[0];
          }
        } finally { await receiptNotes; }
      }
      // the screen's interval IS the test gate's first interval, so the split needs no second clock
      if (g === "test" && selected) selectedDurationMs = spans.get("test")?.durationMs ?? 0;
      const tree = cmd === undefined ? undefined : identity?.tree ?? "";
      // The pre-battery check proves the tree clean ONCE; a command that exits 0 having rewritten a
      // tracked file makes it dirty again, and every gate after it — including the next shell gate,
      // which would then run against bytes HEAD does not hold — inherits that. So re-check after each
      // command, the last one included, and fail the gate whose command did it. (A red command needs
      // no check: it already ends the round, and its own output is the truer verdict.)
      if (!cached && r!.pass && commands[g]) {
        const dirt = await dirtyWorktree();
        if (dirt) {
          const refusal = await dirtyRefusal(g, dirt, commands[g]!);
          const withdrawn = toolOutcome(g, withdrawResult(refusal, r!), identity);
          if (g === "test" && selected) return recordSelected(withdrawn, selected, tree);
          await record(withdrawn, tree);
          return;
        }
      }
      // Every round's in-battery full job is its first — test-only verification included: stale, it is
      // published unverdicted and buys one fresh merge-candidate job below, whose own stale green fails closed.
      // A single-execution round (row 337, D-2181 D2) buys none: its stale green fails closed here.
      if (g === "test" && !selected && cmd !== undefined && !cached && r!.pass && !(await answersNow(identity, r!, true))) {
        r = staleProof(r!, !ctx.singleExecution);
        rerunFull = !ctx.singleExecution;
      }
      checkNodeRuntimes();
      const refused = !cached && r ? storeRefusal(r, ownSamples) : undefined;
      if (refused) { r = notReusable(r!, refused); forget(identity, lookedUp); }
      else if (!cached && identity && r && !isInfraResult(r) && r.meta?.comparedAtBase !== true) { // the identity holds no base to compare with
        verdictStore.set(identity, stored(r));
      }
      const intermediate = g === "test" && (rerunFull || (selected !== undefined && r!.pass));
      const outcome = toolOutcome(g, r!, identity, intermediate);
      if (g === "test" && selected) return recordSelected(outcome, selected, tree, cached);
      await record(outcome, tree);
      if (failed()) return;
    }
  };

  // The two sub-second git checks, as pure verdicts: no journal, no results push. Both read committed
  // state only (commits ahead of base, `git diff --name-only base..HEAD`), so neither can be moved by
  // anything the battery does to the worktree — which is what lets the screen below trust them early.
  const evidenceResult = async (): Promise<GateResult> => {
    const e = await evidenceGate(ctx.worktree, ctx.baseRef);
    commits = e.commits;
    return { gate: e.gate, pass: e.pass, details: e.details };
  };

  /**
   * v1.87 T5: the allowlist is read ONCE — at entry, before any gate of this round runs — copied out
   * of `ctx.cfg` and frozen. Both halves are the enforcement: the copy means a later write to the
   * daemon's live config object cannot reach the gate mid-round (the screen at line ~296 and the
   * canonical scope gate below are two separate reads of it), and the freeze means nothing this file
   * hands to `scopeGate` can be widened in flight either. Nothing anywhere writes it back.
   *
   * The boundary, stated rather than implied: this binds the allowlist for the lifetime of a round,
   * which is the largest unit this function owns. It cannot speak for a `tickmarkr resume`, which is
   * a new process whose config the daemon resolves afresh (src/run/daemon.ts) — binding an allowlist
   * across a restart would have to live there, is outside this task's file scope, and is claimed
   * neither here nor in the worker prompt. What the prompt does claim is what holds: a WORKER has no
   * way to change this list, mid-round or otherwise.
   */
  const allowDeviations = [...(ctx.cfg.scope?.allowDeviations ?? [])];
  Object.freeze(allowDeviations);

  const scopeResult = (): Promise<GateResult> =>
    scopeGate(ctx.worktree, ctx.baseRef, task.files, ctx.result, allowDeviations,
      ctx.collateral ? { taskId: task.id, predicted: ctx.collateral } : undefined);

  const runGate = async (gate: GateName, compute: () => Promise<GateResult>): Promise<void> => {
    await emitStart(gate, undefined, ctx.rerunReason?.(gate));
    await record(await measure(gate, compute));
  };

  /**
   * T4 (OBS-265): the deterministic git checks run BEFORE the battery, as a screen — they answer
   * "is this diff worth starting a ~3.7m tool battery for?" before the first command runs. A red
   * screen IS the round's verdict: what it produced is journaled (in the order it ran) and the round
   * ends there, so a drive-by out-of-scope edit costs <1s instead of the whole battery.
   *
   * A green screen changes nothing downstream. The returned record stays in GATE_NAMES order while
   * the event stream reports the order gates actually ran; resume's GATE_NAMES walk over satisfied
   * records therefore keeps declaration order without making the live stream lie about execution.
   *
   * ponytail: the price of that is re-reading two git checks (~40ms) in their canonical positions
   * rather than teaching every consumer of the gate stream a second order. Both reads see the same
   * commits — the battery never moves HEAD — so the screen cannot disagree with the gate it screens
   * for. Charge it only when there IS a battery command to protect.
   */
  const screenBlocks = async (): Promise<boolean> => {
    if (!toolGates.some((g) => ctx.commands[g]) && !(enabled("test") && ctx.commands.test)) return false;
    const screened: GateResult[] = [];
    for (const [gate, compute] of [["evidence", evidenceResult], ["scope", scopeResult]] as const) {
      if (!enabled(gate)) continue;
      screened.push(await measure(gate, compute));
      if (screened[screened.length - 1]!.pass) continue;
      for (const r of screened) {
        await emitStart(r.gate as GateName, undefined, ctx.rerunReason?.(r.gate as GateName));
        await record(r);
      }
      return true;
    }
    return false;
  };

  // acceptance judge — LLM spend, so everything deterministic has already passed when this runs
  const runAcceptance = async (announce?: (ran: boolean) => Promise<void>): Promise<{ result: GateResult; invocations: JudgeInvocationEvidence[] }> => {
    const authors = ctx.carriedAuthors?.length ? ctx.carriedAuthors : [channelKey(ctx.author)];
    // Use one identity snapshot for the draw, verdict annotation and adjudication.
    const authorChannels = ctx.authorChannels && [...ctx.authorChannels];
    const channels = authorChannels ?? [...(ctx.judgeChannels ?? []), ...ctx.channels];
    const missing = unresolvedAuthorKeys(channels, authors);
    const judgeSeats = (stage: JudgeStage) =>
      resolveSeats({ role: "judge", cfg: ctx.cfg, pool: ctx.judgeChannels ?? [], authorPool: ctx.channels,
        authorChannels, health: ctx.health, authors, stage });
    const { pick: primary, disallowed: judgeDenied, judgeRoleDeny } = judgeSeats({ kind: "primary" });
    const authorVendors = carriedAuthorVendors(channels, authors);
    const independent = (seat: BillingChannel) => !missing.length && isIndependentJudge(seat, authorVendors, authors);
    if (announce) await announce(!!primary || task.acceptance.every(item => typeof item !== "string" && item.oracle !== "judge"));
    if (!primary) {
      // Queue row 624(b): preserve deterministic oracles when policy or missing identity blocks the draw.
      const acceptance = task.acceptance.filter((item) => typeof item !== "string" && item.oracle !== "judge");
      checkNodeRuntimes();
      const deterministic = await acceptanceGate({ ...task, acceptance }, ctx.worktree, ctx.baseRef, {
        model: ctx.cfg.judge.model,
        get adapter(): WorkerAdapter { throw new Error("deterministic acceptance cannot dispatch a judge"); },
      }, undefined, { testCmd: ctx.commands.test });
      checkNodeRuntimes(gateChildCouldNotStart(deterministic));
      if (!deterministic.pass || acceptance.length === task.acceptance.length) {
        return { result: deterministic, invocations: [] };
      }
      // Queue row 624(b): J1 keeps the base refusal. J3 parks with the exact judge deny path.
      const details = judgeDenied
        ? `judge ${channelKey(ctx.cfg.judge)} is disallowed by routing.${judgeDenied.by} (${judgeDenied.entry}) — remove the ${judgeDenied.by} entry or re-point cfg.judge at an allowed channel`
        : judgeRoleDeny
          ? `no judge with a known vendor is available after ${judgeRoleDeny.path} excluded ${judgeRoleDeny.channel} (${judgeRoleDeny.entry})`
          : missing.length
            ? `no judge available: unresolved author channel(s): ${missing.join(", ")}`
            : "no judge with a known vendor is available; declare the gateway model's vendor or select another judge";
      return {
        result: {
          gate: "acceptance", pass: false,
          details: acceptance.length ? `${deterministic.details}\n${details}` : details,
          meta: { unseated: true, ...(judgeDenied ? { judgeDisallowed: { by: judgeDenied.by, entry: judgeDenied.entry } }
            : { classification: "infra", infra: true, retryable: false, judgeIndependent: false, ...(judgeRoleDeny ? { judgeRoleDeny } : {}) }) },
        },
        invocations: [],
      };
    }
    const judgeAdapter = getAdapter(primary.adapter, ctx.adapters);
    const jvia = via
      ? { driver: via.driver, keep: via.keep, onSlot: via.onSlot, name: via.nameFor("judge", judgeAdapter.id), label: via.labelFor("judge") }
      : undefined;
    // v1.19 (T2): testCmd threads the detected test runner to the gate so named-test oracles run
    // deterministically (filtered via -t) before any LLM judge dispatch.
    const invocations: JudgeInvocationEvidence[] = [];
    // v2.0 T2 (OBS-554): one entry per JUDGE DISPATCH — primary and the GATE-09 retry alike. The gate's
    // own durationMs is the pair's envelope and cannot answer what the parked ceiling recalibration
    // asks ("how long does ONE healthy judge invocation take?"), so the invocations are kept apart.
    // Separate from `invocations` above deliberately: that array is transcript evidence and records
    // one entry per CAPTURED OUTPUT, so a dispatch that produced none contributes nothing to it.
    const invocationSpans: LlmDispatchSpan[] = [];
    const invokeJudge = async (
      adapter: WorkerAdapter,
      model: string,
      via: typeof jvia,
      effort: Effort | undefined,
    ): Promise<GateResult> => {
      checkNodeRuntimes();
      const captured = await captureLlmDispatches([adapter], ([instrumented]) =>
        acceptanceGate(
          task,
          ctx.worktree,
          ctx.baseRef,
          { adapter: instrumented!, model, effort },
          via,
          {
            testCmd: ctx.commands.test, diffCap: ctx.cfg.gates.diffCap, dataFixtures,
            head: dataFixtures.length ? ctx.reviewHead : undefined,
            reviewedCommit: ctx.reviewClosure && "reviewedCommit" in ctx.reviewClosure ? ctx.reviewClosure.reviewedCommit : undefined,
          },
        ));
      // The instrumented adapter is reached only by runLlm. Deterministic oracles and diff-cap exits
      // never call headlessCommand, so they produce no clock and cannot manufacture an invocation.
      checkNodeRuntimes(gateChildCouldNotStart(captured.value));
      invocationSpans.push(...captured.invocations);
      const unparseable = captured.value.meta?.unparseable === true;
      // acceptanceGate has exactly one runLlm call. Keep the map shape so a future deterministic early
      // return (zero outputs) stays telemetry-free instead of manufacturing a judge invocation.
      for (const [index, output] of captured.outputs.entries()) {
        const span = captured.invocations[index];
        if (!span) continue;
        invocations.push({
          taskId: task.id,
          channel: span.channel,
          outcome: unparseable ? "failed" : "done",
          judgeOutcome: unparseable ? "unparseable" : "parseable",
          durationMs: span.durationMs,
          ...(unparseable ? { transcript: withoutSecretsOf(output, secretsOf(ctx.worktree, gitSync)) } : {}),
        });
      }
      const result = captured.value;
      const seat = channels.find((c) => channelKey(c) === result.meta?.judge);
      return typeof result.meta?.judge === "string" && result.meta.unparseable !== true && (!seat || !independent(seat))
        ? { ...result, meta: { ...result.meta, judgeIndependent: false } } : result;
    };
    // OBS-1151 (+add.1): the fresh judgment always stands on its own reading — a prior PASS is never
    // reused. Only a criterion that REVERSES the newest prior ruling on the same subject key over
    // identical cited blobs needs a second, distinct judge; agreement stands (a sound FAIL included),
    // and a split, no distinct eligible seat or an unreadable adjudication parks for the operator.
    // 2.8.1 T4 (ANL-023 §7.4): the record names the commit it judged, under a validated subject witness. Only when
    // a second seat is about to run, the subject witness (HEAD's reflog and, when attached, its branch's reflog) is
    // validated for the sampled HEAD before the second seat runs, read-only, and re-read after it returns with HEAD
    // and its symbolic state; a move, a move-and-restore or an unwitnessable (or unreadable) subject parks infra with
    // no record stamped and no worker charge.
    const adjudicate = async (fresh: GateResult): Promise<GateResult> => {
      const primary = String(fresh.meta?.judge ?? channelKey({ adapter: ctx.cfg.judge.adapter, model: ctx.cfg.judge.model }));
      const head = await shGit("git rev-parse HEAD", ctx.worktree);
      const commit = head.code === 0 ? head.stdout.trim() : "";
      const criteria = (fresh.meta!.judgment as JudgedCriterion[]).map((c) => ({
        id: c.id, key: judgmentSubjectKey(task, c.criterion, ctx.operatorContext), met: c.met, paths: c.paths,
      }));
      const record = commit ? { commit, judge: primary, criteria } : undefined;
      let notIndependent = fresh.meta?.judgeIndependent === false;
      const independence = () => notIndependent ? { judgeIndependent: false } : {};
      // Queue row 626 R1–R4 apply at journal append. Keep the whole observed judgment
      // here so the daemon can classify and fund repairs from every unmet criterion.
      const stamp = (adjudication?: { primary: string; adjudicator: string; criteria: string[]; agreed: true; adjudicatorIndependent?: true }): GateResult => ({
        ...fresh,
        meta: { ...fresh.meta, ...independence(), ...(adjudication ? { adjudication } : {}),
          judgment: record },
      });
      if (!commit || !ctx.priorJudgments?.length) return stamp();
      const retried = fresh.meta?.judgeRetry ? { judgeRetry: fresh.meta.judgeRetry } : {}; // a park is a row of its own
      const disputed = await judgeContradictions(ctx.worktree, commit, criteria, ctx.priorJudgments);
      if (!disputed.length) return stamp();
      await ctx.onGate?.({ phase: "note", gate: "acceptance", name: "judge-disagreement", payload: { primary, commit, disputed } });
      const park = (why: string, adjudicator?: string, cause = "judge-disagreement"): GateResult => ({
        gate: "acceptance", pass: false,
        details: cause === "adjudicator-not-independent" ? why
          : `judge disagreement on ${disputed.map((d) => d.id).join(", ")}: ${primary} reverses an earlier ruling over identical cited blobs (${[...new Set(disputed.flatMap((d) => d.paths))].join(", ")}) — ${why}; parked for an operator ruling, no worker charge`,
        meta: { classification: "infra", infra: true, retryable: false, cause, judge: primary, ...independence(),
          judgeDisagreement: { primary, ...(adjudicator ? { adjudicator } : {}), disputed, outcome: why }, ...retried },
      });
      // Queue row 624(b), J2: exhaust the distinct allowed pool into the existing A1 park.
      const seat = judgeSeats({ kind: "adjudicate", avoid: primary }).pick;
      if (!seat) return park("no distinct eligible judge is available");
      // Queue row 626 A1–A3: keep the distinct draw, and require positive vendor evidence for every author.
      if (!("tier" in seat) || !independent(seat)) {
        return park("no adjudicator independent of the task's authors is available", undefined, "adjudicator-not-independent");
      }
      const adjudicator = channelKey(seat);
      const seatAdapter = getAdapter(seat.adapter, ctx.adapters);
      const seatVia = via
        ? { driver: via.driver, keep: via.keep, onSlot: via.onSlot, name: via.nameFor("judge", seatAdapter.id) + "-r2", label: via.labelFor("judge") }
        : undefined;
      const subjectPark = (leg: AdjudicationSubjectLeg, found: string, ran?: string): GateResult => ({
        gate: "acceptance", pass: false,
        details: `the adjudication subject ${SUBJECT_LEG_TEXT[leg]}: sampled ${commit.slice(0, 12)}, found ${found.slice(0, 12)} (${leg}); parked for an operator ruling, no worker charge`,
        meta: { classification: "infra", infra: true, retryable: false, cause: "subject-moved", judge: primary, ...independence(),
          adjudication: { primary, ...(ran ? { adjudicator: ran } : {}), sampled: commit, found, leg }, ...retried },
      });
      const s0 = await openSubjectWitness(ctx.worktree, commit);
      if ("leg" in s0) return subjectPark(s0.leg, s0.leg === "unreadable" ? "unreadable" : commit);
      const second = await invokeJudge(seatAdapter, seat.model, seatVia, configuredEffort(ctx.cfg, seat));
      notIndependent ||= second.meta?.judgeIndependent === false;
      const changed = await adjudicationSubjectChange(ctx.worktree, commit, s0);
      if (changed) return subjectPark(changed.leg, changed.found, adjudicator);
      const rulings = Array.isArray(second.meta?.judgment) ? second.meta.judgment as JudgedCriterion[] : undefined;
      // A citation-less ruling cannot be compared, so it confirms nothing (invented evidence is already unparseable,
      // and an internally inconsistent verdict carries no judgment rows at all).
      if (second.meta?.unparseable === true || !rulings) return park(`the adjudicating judge returned no readable verdict${second.meta?.limited ? `: ${second.meta.limited}` : ""}`, adjudicator);
      const agreed = disputed.every((d) => rulings.some((r) => r.id === d.id && r.met === d.met && r.paths.length > 0));
      if (!agreed) return park("the adjudicating judge split from the fresh ruling", adjudicator);
      return stamp({
        primary, adjudicator, criteria: disputed.map((d) => d.id), agreed: true,
        ...(second.meta?.judge === adjudicator && "tier" in seat && independent(seat) ? { adjudicatorIndependent: true } : {}),
      });
    };
    // OBS-1182: every judge seat launches at its OWN configured effort, never the worker's.
    let a = await invokeJudge(judgeAdapter, primary.model, jvia, configuredEffort(ctx.cfg, primary));
    // GATE-09: an unparseable judge verdict retries the JUDGE exactly once on a failover channel — never
    // the worker (run-20260711-185020 P43-03 L70-72 billed a judge flake as a worker attempt). The flaked
    // first verdict NEVER enters results (no false gate-result journal event, no operator notify, no stale
    // failed() short-circuit — research Pitfall 5). Detection is meta-only (D-03), never string-matching
    // details. The v1.1 badReviewers precedent's TIMING can't transfer: its failover lands on the NEXT
    // worker attempt — exactly what this fix forbids; only its meta-carries-channel pattern is mirrored.
    // Straight-line single `if` — NO loop/counter/knob: exactly-once by construction (a knob is a
    // fail-closed weakening vector); a second garbage verdict fails the gate closed as terminal infra (S23-F11).
    // T6: exclusion mirrors consult reroute semantics — the flaked channel's whole adapter is banned, not
    // just its exact channel key, so an outage window cannot re-select the vendor being routed around.
    // If no other adapter is live, the exclusion degrades to a channel-level reroute within the same
    // adapter so a single-adapter fleet still retries (matching the daemon's unknown-excludeAdapter
    // degradation path).
    if (!cancelled && a.meta?.unparseable === true && typeof a.meta.judge === "string") {
      const flakedKey = a.meta.judge;
      // Queue row 34(a) (D-2134 R5): keep GATE-09's exclusions and fallback when independence is unavailable;
      // the failover always ends on a seat (the primary or the configured judge), so it is never null.
      const retry = judgeSeats({ kind: "failover", avoid: flakedKey }).pick!;
      const retryAdapter = getAdapter(retry.adapter, ctx.adapters);
      const retryJvia = via
        // unconditional -r1 suffix: under keepPanes:forever a same-channel retry cannot collide with the
        // still-open first pane (herdr agent_name_taken regression, research Pitfall 4)
        ? { driver: via.driver, keep: via.keep, onSlot: via.onSlot, name: via.nameFor("judge", retryAdapter.id) + "-r1", label: via.labelFor("judge") }
        : undefined;
      // the retry IS a second acceptanceGate call: one code path, one parser, zero new parse leniency.
      const why = a.meta.limited; // the first row never enters the results, and this is what a person can act on
      a = await invokeJudge(retryAdapter, retry.model, retryJvia, configuredEffort(ctx.cfg, retry));
      a = { ...a, meta: { ...a.meta, judgeRetry: { flaked: flakedKey, retried: channelKey({ adapter: retry.adapter, model: retry.model }), ...(why ? { why } : {}) } } };
    }
    // OBS-1168(b): the re-routed seat could not launch either — no seat produced a verdict, so this is
    // an infra park over whatever the deterministic gates proved, never a charge against the worker.
    // S23-F11: the same holds for a retry whose verdict is still unparseable: two seats delivered no readable
    // verdict, which judges nothing about the worker's diff, so the row is terminal infra, never a charged red.
    if (a.meta?.cause === "seat-launch-failed" || (a.meta?.judgeRetry !== undefined && a.meta.unparseable === true)) {
      a = { ...a, meta: { ...a.meta, classification: "infra", infra: true, retryable: false } };
    } else if (!cancelled && Array.isArray(a.meta?.judgment)) a = await adjudicate(a);
    // No dispatch, no key: a deterministic-oracle round writes no `invocations` field rather than an
    // empty array a reader could mistake for "measured, and it cost nothing".
    if (invocationSpans.length || judgeRoleDeny) {
      a = { ...a, meta: {
        ...a.meta,
        ...(invocationSpans.length ? { invocations: invocationSpans } : {}),
        ...(judgeRoleDeny ? { judgeRoleDeny } : {}),
      } };
    }
    return { result: a, invocations };
  };

  // cross-vendor review
  const runReview = async (announce?: (ran: boolean) => Promise<void>): Promise<GateResult> => {
    // v2.0 T2: per-dispatch spans, exactly as the judge keeps them. A round that re-asks a second
    // seat spends two invocations, and one blended span cannot tell a slow reviewer from two.
    // A pick that found NO eligible seat dispatched nothing, so it contributes no invocation.
    const invocations: LlmDispatchSpan[] = [];
    const retiredNow = () => [...(ctx.reviewNoVerdicts ?? [])].filter(([, causes]) => whyRetired(causes) !== undefined).map(([seat]) => seat);
    const whyOut = (seat: string) => whyRetired(ctx.reviewNoVerdicts?.get(seat) ?? []) ?? "two real no-verdicts";
    // v2.6.8 T1: retirement is live through the LAUNCH, not only the pick. reviewGate awaits its diff read
    // after it picks, and a pane seat awaits its slot, so another task can retire the picked seat inside
    // either await. The seat is named when its command is built and checked against the live tally there and
    // again as its pane is bound (onSlot runs inside llm.ts's launch guard, which closes that pane unrun), and
    // a driver that still awaits lookups before it submits the terminal (Orca's runtime probe and worktree
    // lookup) re-reads it at that submission (withLaunchGuard): a retired seat is never launched, and dispatch
    // picks again under the live exclusions — the next eligible seat, or none. Bounded: each
    // withdrawal is a seat newly retired, and the pool is finite.
    let launching: { seat?: string; withdrawn?: boolean } = {};
    const refuseRetired = () => {
      if (launching.seat === undefined || !retiredNow().includes(launching.seat)) return;
      launching.withdrawn = true;
      throw new SeatLaunchError(launching.seat, new Error("retired for the run before it launched"));
    };
    const reviewVia: GateVia | undefined = via && { ...via, onSlot: (slot) => { via.onSlot?.(slot); refuseRetired(); } };
    const guarded = (adapter: WorkerAdapter): WorkerAdapter => new Proxy(adapter, {
      get(target, property) {
        if (property === "headlessCommand") {
          return (promptFile: string, model: string, effort?: Effort, output?: "stream"): string => {
            launching.seat = channelKey({ adapter: target.id, model });
            refuseRetired();
            return output === "stream"
              ? target.headlessCommand(promptFile, model, effort, output)
              : target.headlessCommand(promptFile, model, effort);
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    // Dispatch is PROVEN, never inferred: captureLlmOutput records one output per runLlm return, so an
    // empty capture means reviewGate returned before asking anyone — a policy skip, a pre-dispatch diff
    // cap, or no eligible seat. Reading `noEligibleReviewer` alone missed the first two and invented
    // an "unknown" span for each.
    const dispatch = async (run: (adapters: WorkerAdapter[], withdrawn: readonly string[]) => Promise<GateResult>): Promise<GateResult> => {
      const withdrawn: string[] = [];
      let picked: GateResult;
      for (;;) {
        launching = {};
        checkNodeRuntimes();
        const captured = await withLaunchGuard(refuseRetired, () => captureLlmDispatches(ctx.adapters.map(guarded), (adapters) => run(adapters, withdrawn)));
        checkNodeRuntimes(gateChildCouldNotStart(captured.value));
        invocations.push(...captured.invocations);
        picked = captured.value;
        if (cancelled || !launching.withdrawn) break;
        withdrawn.push(launching.seat!);
      }
      const rv = withdrawn.length === 0 ? picked : { ...picked, details: `${withdrawn.map((seat) =>
        `review dispatch withdrawn: ${seat} was retired for the run (${whyOut(seat)}) after it was picked, before it launched; picked again`).join("\n")}\n${picked.details}` };
      if (cancelled) return rv; // a cancelled seat's non-answer says nothing about the seat
      if (rv.meta?.noVerdict === true || rv.meta?.unparseable === true) {
        // Row 417; D-2187 add.78: the note journals its row synchronously; the strike below joins the tally in the
        // SAME tick, before the note is awaited, so a readmit landing meanwhile cannot erase a row it never saw.
        // Row 491 (b): the payload is the whole meta, so the note carries the seat's run time (seatDurationMs) —
        // readReviewDurationHistory counts a timeout's sample from this note, never from the gate row repeating it.
        const noted = ctx.onGate?.({ phase: "note", gate: "review", name: "review-no-verdict", payload: { ...rv.meta }, result: rv });
        // v2.6.8 T1: a seat that never LAUNCHED (any launchCause, checkout-proof-timeout or none) said
        // nothing about the work or about itself: no run-scoped strike and no soft demotion. It gets one
        // bounded same-seat launch retry below and is excluded for the rest of THIS round only.
        if (typeof rv.meta.reviewer === "string" && rv.meta.cause !== "seat-launch-failed") {
          const reviewer = rv.meta.reviewer;
          const cause = String(rv.meta.cause);
          // Keep every no-verdict strike, including closure mismatches. Malformed deliveries and
          // their re-emission also strike unless the delivered verdict breaks the closure protocol.
          // Row 417; D-2187 add.78: a transport death is a task-local strike only (the daemon's badReviewers,
          // fed by the note above) and never counts toward the run-wide two-strike tally.
          const strikes = cause !== "transport" && (rv.meta.noVerdict === true
            || (rv.meta.unparseable === true && cause === "malformed-verdict" && rv.meta.closureInvalid !== true));
          const tally = strikes ? ctx.reviewNoVerdicts : undefined;
          for (const { seat, cause: strike } of tally ? strikesOf(rv.meta, ctx.channels) : []) tally!.set(seat, [...(tally!.get(seat) ?? []), strike]);
          const causes = tally?.get(reviewer);
          await noted;
          // OBS-1039: a seat below the byte floor at the beat is silent — demoted like a zero-byte seat.
          const silent = isSilentReviewFailure(cause, rv.meta.seatAuthoredBytes);
          const twice = verdictStrikes(causes ?? []).length >= 2;
          if ((silent || twice) && !ctx.demotedReviewers?.has(reviewer)) {
            ctx.demotedReviewers?.add(reviewer);
            await ctx.onGate?.({ phase: "note", gate: "review", name: "review-pool-demotion",
              payload: { reviewer, cause, seatAuthoredBytes: rv.meta.seatAuthoredBytes ?? 0, ...(twice ? { causes } : {}) }, result: rv });
          }
        }
        await noted; // settled already on the strike path; a launch failure awaits it here
      }
      return rv;
    };
    // OBS-1025 add.2: seats with two REAL no-verdicts this run (launch failures never strike) are RETIRED:
    // out of every pick below for the rest of the run, and a resumed daemon re-seeds the tally from the
    // journal. demotedReviewers is only a soft preference, live or replayed on resume — it ranks a seat
    // last and never excludes or retires it; history or prefer can never resurrect a retired seat.
    // The tally is shared across the run's tasks, so it is read LIVE at every pick — after every awaited
    // notification and inside reviewGate after its promotion reads, since another task can retire a
    // seat inside any await: a seat retired while this round's dispatch, note or read is pending is out of
    // the initial pick, the launch retry, the re-emission and the re-route alike — and one retired after its
    // pick is refused at launch (dispatch, above).
    const excludedChannels = new Set(ctx.excludeReviewers);
    const excludedAdapters = new Set<string>();
    const exclusions = () => [...excludedChannels, ...retiredNow(),
      ...ctx.channels.filter((c) => excludedAdapters.has(c.adapter)).map(channelKey)];
    const only = (key: string) => () => [...retiredNow(), ...ctx.channels.map(channelKey).filter((other) => other !== key)];
    // RF-1: THIS task's prior reviewers — earlier rounds' seats plus the seats that produced garbage for
    // it (excludeReviewers names only dispatched seats). Kept apart from the eligibility exclusions the
    // retry below adds for a flaked seat's whole adapter: those sibling channels never reviewed.
    const priorReviewers = [...(ctx.priorReviewers ?? []), ...(ctx.excludeReviewers ?? [])];
    const carriedAuthors = ctx.carriedAuthors ?? [];
    const dispatchReview = (seatVia: GateVia | undefined, exclude: () => string[], prior: PriorReviewer[], retry?: string) =>
      dispatch((adapters, withdrawn) => reviewGate(
        task, ctx.worktree, ctx.baseRef, ctx.author, ctx.channels, adapters, fixtureCfg,
        seatVia, exclude, ctx.artifactDir, ctx.reviewHistory, ctx.demotedReviewers, ctx.carriedFindings, prior, carriedAuthors,
        ctx.operatorContext, ctx.modelAuthExclusions, ctx.reviewMedians, {
          closure: ctx.reviewClosure, head: ctx.reviewHead, retired: retiredNow, authorChannels: ctx.authorChannels,
          onCeiling: ctx.onReviewCeiling,
          onPick: async (decision, pick) => {
            if (announce) await announce(!!pick);
            if (pick) {
              const fallbackReason = [retry, ...withdrawn.map((key) => `replaced ${key}: retired before launch`),
                pick.fallbackReason].filter(Boolean).join("; ");
              await ctx.onGate?.({ phase: "note", gate: "review", name: "review-pick", payload: {
                reviewer: decision.reviewer, ...pick, ...(fallbackReason ? { fallbackReason } : {}),
              } });
            }
            await ctx.onGate?.({ phase: "note", gate: "review", name: "review-closure-pick", payload: { ...decision } });
          },
        },
      ));
    let rv = await dispatchReview(reviewVia, exclusions, priorReviewers, ctx.reviewFallbackReason);
    // A policy decline or pre-seat refusal still has a phase marker, without an execution reason.
    if (announce) await announce(false);
    // OBS-193/574: an unparseable review verdict retries the REVIEW, preferring a different adapter. Only
    // a single-adapter eligible pool may fall back to another channel on the flaked adapter. The flaked
    // verdict never enters results; an exhausted pool preserves its cause.
    // OBS-1013 add.3: the re-route LOOPS while seats return no verdict — a closure mismatch or a silent
    // seat is re-routed to a third seat of another vendor, and only an exhausted pool ends the round,
    // as a terminal infra result that keeps the carried materials. Never a worker.
    let retryPrior = [...priorReviewers];
    const routes: string[] = [];
    let hop = 0;
    // OBS-1196: seats already re-asked after a malformed verdict — once per seat, so never unbounded.
    const reemitted = new Set<string>();
    // v2.6.8 T1: seats already relaunched after a launch failure — once per seat per candidate (the
    // daemon replays the spent ones), so a launch retry is bounded and never a second malformed allowance.
    const launchRetried = new Set(ctx.launchRetried ?? []);
    while (!cancelled && (rv.meta?.unparseable === true || rv.meta?.noVerdict === true) && typeof rv.meta.reviewer === "string") {
      hop++;
      const flaked = rv.meta.reviewer;
      const retryVia = reviewVia
        ? { ...reviewVia, nameFor: (role: "judge" | "review", adapter: string) => reviewVia.nameFor(role, adapter) + `-r${hop}` }
        : undefined;
      // v2.6.8 T1: bounded same-seat launch retry. A seat that could not launch is launched ONCE more
      // (fresh launch identity, fresh nonce, same subject) before any other seat is picked, journaled as
      // the review-infra-retry naming that seat; its verdict decides. A second refusal re-routes below. A
      // seat two real no-verdicts retired — before the note, while it was awaited, or during the relaunch's
      // own promotion read — is never relaunched: the withdrawn retry is said in the round's
      // details, and the re-route below excludes the seat.
      if (rv.meta.cause === "seat-launch-failed" && !launchRetried.has(flaked) && !retiredNow().includes(flaked)) {
        launchRetried.add(flaked);
        await ctx.onGate?.({ phase: "note", gate: "review", name: "review-infra-retry", payload: { reviewer: flaked, cause: "seat-launch-failed",
          sameSeat: true, ...(rv.meta.launchCause ? { launchCause: rv.meta.launchCause } : {}) }, result: rv });
        const again = retiredNow().includes(flaked) ? undefined : await dispatchReview(retryVia, only(flaked), retryPrior, `retry ${flaked}: seat failed to launch`);
        if (again && again.meta?.noEligibleReviewer !== true) {
          // The relaunch that completes a malformed verdict's re-emission (the re-emission was what failed to
          // launch) publishes that delivery, so the seat is a delivery flake again, not a bad reviewer.
          const reemission = (rv.meta.reviewReemission as { reviewer?: unknown } | undefined)?.reviewer === flaked;
          if (reemission && again.meta?.unparseable !== true && again.meta?.noVerdict !== true) {
            await ctx.onGate?.({ phase: "note", gate: "review", name: "review-reemission", payload: { reviewer: flaked, cause: "malformed-verdict",
              delivered: true, launchRetry: true }, result: again });
          }
          routes.push(`review launch retry (same seat, fresh launch): ${flaked} failed to launch; launched once more`);
          rv = { ...again, details: `${routes.join("\n")}\n${again.details}`, meta: { ...again.meta, reviewLaunchRetry: { reviewer: flaked } } };
          continue;
        }
        if (retiredNow().includes(flaked)) {
          routes.push(`review launch retry withdrawn: ${flaked} was retired for the run (${whyOut(flaked)}) while its relaunch was pending`);
        }
      }
      // OBS-1196: a malformed (unparseable) verdict is a delivery defect of THIS seat, not a reason to drop it. Ask the
      // same seat once more on the same subject; reviewGate mints a fresh nonce, so only a new, whole,
      // nonce-bound verdict can answer — the malformed bytes are never salvaged into one.
      if (rv.meta.cause === "malformed-verdict" && rv.meta.closureInvalid !== true && !reemitted.has(flaked) && !retiredNow().includes(flaked)) {
        reemitted.add(flaked);
        const again = await dispatchReview(retryVia, only(flaked), retryPrior, `re-ask ${flaked}: malformed verdict`);
        if (again.meta?.noEligibleReviewer !== true) {
          await ctx.onGate?.({ phase: "note", gate: "review", name: "review-reemission", payload: { reviewer: flaked, cause: "malformed-verdict",
            delivered: again.meta?.unparseable !== true && again.meta?.noVerdict !== true }, result: again });
          routes.push(`review re-emission (same seat, fresh nonce): ${flaked} produced a malformed verdict; asked once more`);
          rv = { ...again, details: `${routes.join("\n")}\n${again.details}`, meta: { ...again.meta, reviewReemission: { reviewer: flaked } } };
          continue;
        }
        if (retiredNow().includes(flaked)) {
          routes.push(`review re-emission withdrawn: ${flaked} was retired for the run (${whyOut(flaked)}) while its re-emission was pending`);
        }
      }
      const emptyOutput = rv.meta.cause === "empty-output";
      if (emptyOutput) {
        await ctx.onGate?.({
          phase: "note", gate: "review", name: "reviewer-empty-output",
          payload: { reviewer: flaked, bytes: typeof rv.meta.bytes === "number" ? rv.meta.bytes : 0 },
          result: { ...rv, meta: { ...rv.meta, skipped: true } },
        });
      }
      const flakedAdapter = flaked.slice(0, flaked.indexOf(":"));
      const adapterExclusions = ctx.channels.filter((c) => c.adapter === flakedAdapter).map(channelKey);
      // RF-1: the retry filters by the floor reviewGate resolves — author tier, task floor, review.floor
      // and the prior reviewers' tiers, the flaked seat's own included, so a retry never drops a tier.
      retryPrior = [...retryPrior, flaked];
      const retryFloor = gateReviewerFloor(task, ctx.cfg, ctx.author, ctx.channels, retryPrior).floor;
      const crossAdapter = pickReviewer(
        ctx.author, ctx.channels, [...exclusions(), ...adapterExclusions],
        ctx.cfg.review.prefer ?? [], retryFloor, undefined, undefined, undefined, carriedAuthorVendors(ctx.authorChannels ?? ctx.channels, carriedAuthors),
        carriedAuthors.length ? carriedAuthors : undefined, ctx.reviewMedians, undefined, ctx.cfg, ctx.authorChannels,
      );
      const exclusion = crossAdapter ? "adapter" : "channel";
      if (crossAdapter) excludedAdapters.add(flakedAdapter);
      else for (const { seat } of strikesOf(rv.meta, ctx.channels)) excludedChannels.add(seat); // a limit is every name's of that model
      const route = crossAdapter
        ? `different-adapter retry; excluded flaked adapter ${flakedAdapter}`
        : `same-adapter fallback; excluded flaked channel ${flaked}`;
      const second = await dispatchReview(retryVia, exclusions, retryPrior, `${route} after ${flaked}: ${rv.meta.cause}`);
      if (second.meta?.noEligibleReviewer !== true) {
        const retried = typeof second.meta?.reviewer === "string" ? second.meta.reviewer : "none";
        const produced = emptyOutput ? "EMPTY output" : rv.meta.cause === "closure-mismatch" ? "a verdict closing no carried fingerprint"
          : rv.meta.cause === "usage-limit" ? `no verdict (its account is at its usage limit${rv.meta.resetsAt ? ` until ${rv.meta.resetsAt}` : ""})`
          : rv.meta.cause === "seat-launch-failed" ? "no verdict (it failed to launch)" : "no parseable verdict";
        // `details` is lifted onto the journal's gate-result row; meta.reviewRetry is not. Keep every
        // re-route visible in the result text a reader actually opens, including on a red retry.
        routes.push(`review re-route (${route}): ${flaked} produced ${produced}; replaced by ${retried}`);
        rv = {
          ...second,
          details: `${routes.join("\n")}\n${second.details}`,
          meta: { ...second.meta, reviewRetry: { flaked, retried, exclusion } },
        };
      } else {
        // Preserve the original no-answer cause when no replacement exists, but name the resolved
        // floor that correctly refused a lower-tier fallback — in details AND in the row's meta.
        const { reviewerFloor, reviewerFloorCause } = second.meta ?? {};
        rv = { ...rv, details: `${rv.details}\nreview re-route refused: ${second.details}`, meta: { ...rv.meta, reviewerFloor, reviewerFloorCause } };
        break;
      }
    }
    if (rv.meta?.noVerdict === true
        || (rv.meta?.unparseable === true && rv.meta.closureInvalid !== true && typeof rv.meta.reviewer === "string")) {
      // Terminal: every eligible seat returned no verdict. The carried materials stay open — an infra
      // row is not a passing review — and the sibling judge result is untouched beside it.
      // OBS-1196: an exhausted pool of UNDELIVERED (unparseable) verdicts is the same non-verdict: an infra
      // park, never a worker retry. A delivered verdict that breaks the closure protocol keeps its path.
      const carried = (ctx.carriedFindings ?? []).filter((f) => f.class === "review:material").map((f) => f.fingerprint);
      rv = { ...rv, meta: { ...rv.meta, noVerdict: true, classification: "infra", infra: true, carriedFindings: carried } };
    }
    return invocations.length ? { ...rv, meta: { ...rv.meta, invocations } } : rv;
  };

  // v1.87 T5: the refusal is the FIRST thing a round does, whatever that round is configured to run.
  // Guarding only the configured build/test/lint commands left the hole this repairs: the battery is
  // not the only gate that executes shell in this worktree — the acceptance gate runs command and
  // named-test oracles — so a task with NO tool command configured skipped the check entirely and its
  // oracles judged uncommitted state, on a commit whose diff nobody had run. One check at the top, and
  // no shell-executing gate path is reachable on a dirty tree. It lands on the first gate of this
  // round's sequence: the round dies there, exactly as it does on a red command.
  // The check runs BEFORE any gate, so on a clean tree it belongs to no gate: charging every round's
  // first gate for it would inflate the one measurement the parked recalibrations key on. It becomes
  // that gate's interval only on the path where it IS what the gate did — the refusal below.
  const finishEntry = startMeasurement();
  const entryDirt = sequence.length ? await dirtyWorktree() : undefined;
  const entryMeasurement = finishEntry();
  if (entryDirt) {
    addMeasurement(sequence[0]!, entryMeasurement);
    await emitStart(sequence[0]!);
    if (enabled("build")) await noBuild("refused", "dirty worktree; no build start confirmed");
    await record(await dirtyRefusal(sequence[0]!, entryDirt));
    return done();
  }

  if (await screenBlocks()) return done();

  await runBattery(ctx.commands);
  if (failed()) return done();
  if (enabled("evidence")) {
    await runGate("evidence", evidenceResult);
    if (failed()) return done();
  }
  if (enabled("scope")) {
    await runGate("scope", scopeResult);
    if (failed()) return done();
  }
  // The judge and the reviewer, together. Returns true when the round ends here: a red, or a
  // cancelled sibling — a cancelled seat's round never goes on to borrow a test row.
  const runSemantics = async (): Promise<boolean> => {
    // Sample once, after the cheap gates and any selected test. A missing identity can only miss.
    const tip = (ctx.journalTestTree || ctx.reusedSemantics) && await shGit("git rev-parse HEAD", ctx.worktree);
    const head = tip && tip.code === 0 ? tip.stdout.trim() : undefined;
    const tree = head && (!ctx.reviewHead || head === ctx.reviewHead) ? await getWorktreeTree(ctx.worktree) : "";
    const semanticResult = (r: GateResult) => tree ? {
      ...r, meta: { ...r.meta, subjectHead: head, subjectBase: ctx.baseRef, tree,
        ...(r.meta?.reused !== true && ctx.semanticVerdictKey && { semanticInputs: ctx.semanticVerdictKey(r) }) },
    } : r;
    const recordSemantic = (r: GateResult) => record(semanticResult(r));
    const needsExecution = async (gate: "acceptance" | "review") => {
      if (!enabled(gate)) return false;
      const hit = ctx.reusedSemantics?.[gate];
      if (!tree || !hit?.pass || hit.gate !== gate || hit.meta?.tree !== tree || hit.meta.subjectBase !== ctx.baseRef) return true;
      const reused = { ...hit, meta: { ...hit.meta, reused: true } };
      await ctx.onGate?.({ phase: "note", gate, name: "gate-reused-verdict", result: reused, payload: {
        gate, reason: "identity", pass: hit.pass, subject: hit.meta.commit, subjectHead: head, subjectBase: ctx.baseRef, tree,
        sourceHead: hit.meta.sourceHead, sourceAttempt: hit.meta.sourceAttempt, sourceTs: hit.meta.sourceTs,
      } });
      await recordSemantic(reused);
      return false;
    };
    // Judge and review are launched TOGETHER (96m of serialization over 5 runs). Enforcement is
    // unchanged — it is still the AND of both, both still fail closed, and neither reads the other's
    // verdict: each gets the same commit and the same brief it always got, and neither promise is
    // reachable from inside the other. Only the waiting is gone.
    const parentAt = Date.now();
    // Register both pending gates before launching either. On a retry, emit the journal start
    // once the gate knows whether it can execute, so a declined or unseated gate carries no reason.
    const semanticStart = async (gate: "acceptance" | "review") => {
      const rerunReason = ctx.rerunReason?.(gate, undefined, tree || undefined);
      await emitStart(gate, parentAt, undefined, rerunReason && true);
      if (!rerunReason) return;
      let started = false;
      return async (ran: boolean) => {
        if (started || cancelled) return;
        started = true;
        await emitStart(gate, parentAt, ran ? rerunReason : undefined);
      };
    };
    const judge = await needsExecution("acceptance");
    const announceJudge = judge ? await semanticStart("acceptance") : undefined;
    const review = await needsExecution("review");
    const announceReview = review ? await semanticStart("review") : undefined;
    const judging = judge ? measure("acceptance", () => runAcceptance(announceJudge)) : undefined;
    const reviewing = review ? measure("review", () => runReview(announceReview)) : undefined;
    // Attach BOTH publication handlers before awaiting either. Dispatch concurrency alone is not
    // enough: an acceptance-first await withholds a completed review behind a slow/hung judge and a
    // process death can lose that already-earned verdict. The returned result is still sorted into
    // GATE_NAMES order by done(); the event stream truthfully records each independent completion.
    // OBS-1168(c): a sibling that throws, or a seatless JUDGE (no seat could launch, so the round can
    // only park infra), cancels the other — its seats are closed — and the round still AWAITS it, with
    // or without an execution policy, so no verdict of a settled round publishes after its engagement.
    // v2.6.7 T1: a seatless REVIEW is recoverable (runReviewRecovery re-asks it alone), so it cancels
    // nothing — acceptance finishes independently and publishes its own result.
    const seatless = (r: GateResult) => r.meta?.infra === true
      && (r.meta.cause === "seat-launch-failed" || r.meta.cause === "adjudicator-not-independent");
    let failure: { reason: unknown } | undefined;
    const fail = (reason: unknown) => {
      if (!cancelled) failure ??= { reason };
      cancelSemantic();
    };
    const judged = judging?.then(async (outcome) => {
      if (cancelled) return;
      if (seatless(outcome.result) && outcome.result.meta?.cause === "adjudicator-not-independent") {
        const stamped = await withTelemetry(semanticResult(outcome.result));
        if (cancelled) return;
        // Queue row 626 S1–S6: sample the sibling at the same in-memory settlement that accepts
        // this row. A pending review loses publication before cleanup or either end sink can yield.
        const sibling = results.find((r) => r.gate === "review");
        const missing = sibling?.meta?.noVerdict === true;
        const materialRed = sibling?.pass === false && sibling.meta?.skipped !== true && typeof sibling.meta?.reviewer === "string"
          && Array.isArray(sibling.meta.findings);
        independencePark = true;
        independenceTestOwed = testRuns && !missing && !materialRed;
        const settled = missing
          ? { ...stamped, meta: { ...stamped.meta, skipped: true, gateOwed: "acceptance" } } : stamped;
        await withJudgeInvocationEvidence(outcome.invocations, async () =>
          publish(settled, review && !sibling ? cancelSemantic : undefined));
        return;
      }
      // D-974: a seatless judge beside an already-settled no-verdict review has no sibling to cancel —
      // acceptance is MISSING proof: its row is owed and the round still buys its full job.
      const missing = seatless(outcome.result) && results.some((r) => r.gate === "review" && r.meta?.noVerdict === true);
      await withJudgeInvocationEvidence(outcome.invocations, () => recordSemantic(missing
        ? { ...outcome.result, meta: { ...outcome.result.meta, skipped: true, gateOwed: "acceptance" } } : outcome.result));
      if (seatless(outcome.result) && !missing) cancelSemantic();
    }).catch(fail);
    const reviewed = reviewing?.then(async (outcome) => {
      if (cancelled) return;
      const stamped = await withTelemetry(semanticResult(outcome));
      if (independencePark && cancelled) return;
      await publish(stamped);
    }).catch(fail);
    // ponytail: a headless seat has no slot to close; it is awaited to its own timeout, never abandoned.
    await Promise.all([judged, reviewed]);
    await Promise.all(closing);
    if (failure) throw failure.reason;
    executionSignal()?.throwIfAborted();
    return cancelled || failed();
  };

  proofOwed = true;
  // Row 561: the repair and covering legs have separate admission and price evidence. Leg one reruns
  // the surviving known failing files alone whatever their cost; leg two, only when an admitted covering
  // set adds a file, runs one manifest of both. Each executed leg publishes its own row.
  const required = ctx.requiredRepairTests ?? [];
  let decision: ScreenPlan | undefined;
  let argumentBase: string | undefined;
  if (testRuns && ctx.selectTests && required.length) {
    if (!semantic) decision = { reason: "test-only-verification" };
    else if (ctx.recheck || ctx.selectionReason === "recheck-full-suite") decision = { reason: "recheck-full-suite" };
    else if (!(argumentBase = selectableCommand(ctx.commands.test!, ctx.worktree))) decision = { reason: "unsupported-test-command" };
    else {
      // Task-checkout lookup for diagnostic planning only, even if the full job is deferred below.
      const id = await fullTestIdentity();
      const hit = verdictStore.get(id);
      if (hit) classifyCachedTest(hit);
      decision = hit?.pass === true && !ctx.pendingFreshForce && !isInfraResult(hit) && await answersNow(id, hit, false)
        ? { reason: "full-green-cache" } : await planRepairScreen(ctx, required);
    }
  }
  const legs: [reason: string, files: string[]][] = [];
  if (decision?.files) {
    if (decision.knownFailing?.files.length) legs.push(["known-failing-rerun", decision.knownFailing.files]);
    if (decision.covering?.price?.admitted) legs.push(["diagnostic-admitted", decision.files]);
  }
  if (ctx.selectionReason || decision) selectionDecision = {
    scope: legs.length ? "selected" : "full",
    reason: decision?.reason ?? (ctx.selectTests !== true
      ? (ctx.selectionReason === "known-failing-files" ? "selection-disabled" : ctx.selectionReason)
      : !required.length ? "no-required-repair-tests" : "test-gate-disabled"),
    requiredFiles: [...required],
    ...(decision?.knownFailing ? { knownFailing: decision.knownFailing, covering: decision.covering,
      baselineCapacity: ctx.baseline.commands.test?.capacity, currentCapacity: resolvedCapacity() } : {}),
    ...(decision?.costRatio !== undefined ? { costRatio: decision.costRatio } : {}),
    ...(decision?.estimatedMs !== undefined ? { estimatedMs: decision.estimatedMs } : {}),
  };
  const planned = selectionDecision;
  const vitest = testRuns && isVitestTestCommand(ctx.commands.test!, ctx.worktree);
  let diagnosed = false;
  for (const [reason, files] of legs) {
    const prior = selectionDecision;
    const command = `${argumentBase} ${files.map(shq).join(" ")}`;
    // Vitest filters are substrings and a configured command may carry its own filters or exclusions: the leg
    // launches only when the runner lists exactly its files, else it would run (or stamp) files it never meant.
    if (vitest && !sameFiles(await listFullManifest(command, ctx.worktree), files)) {
      if (!diagnosed) selectionDecision = { ...planned, scope: "full", reason: "selected-manifest-mismatch" };
      break;
    }
    const price = reason === "known-failing-rerun" ? decision!.knownFailing!.price : undefined;
    selectionDecision = { ...planned, reason, ...(price ? { requiredFiles: [...files],
      costRatio: price.costRatio, estimatedMs: price.estimatedMs } : {}) };
    const verdict = await runBattery({ ...ctx.commands, test: command }, files, ["test"]);
    // An inconclusive leg or a failure to launch leaves the full job to decide.
    if (!verdict || verdict.meta?.skipped === true) {
      selectionDecision = { ...(diagnosed ? prior : planned), scope: diagnosed ? "selected" : "full", reason: "diagnostic-inconclusive" };
      diagnosed ||= verdict !== undefined;
      break;
    }
    diagnosed = true;
    if (!verdict.pass) {
      if (verdict.meta?.reused === true) {
        results.push({ ...verdict, meta: { ...verdict.meta, selectedTests: lastSelected?.meta?.selectedTests } });
      }
      return done();
    }
  }

  if (semantic) {
    // A cancelled round starts no test; done() records its proof OWED (D-974), never a verdict.
    if (await runSemantics()) return done();
    // Subject freshness: the semantic gates ran oracles and vendor CLIs in this worktree. Their dirt is
    // not the committed subject, so no full job measures it and no cached green row answers for it.
    const dirt = testRuns ? await dirtyWorktree() : undefined;
    if (dirt && !await clearSeatLitter(dirt)) {
      await emitStart("test");
      await record(await dirtyRefusal("test", dirt));
      return done();
    }
  }
  // D-974 keeps its task-checkout diagnostic when a seatless judge leaves acceptance owed
  // beside a published no-verdict review (including queue row 626 A3-S2).
  if (testRuns && ctx.deferFullTest && !results.some((r) => r.gate === "acceptance" && r.meta?.gateOwed === "acceptance")) {
    executionSignal()?.throwIfAborted();
    const subject = ctx.deferFullTest();
    if (subject) return done({ ...subject, kind: "full-test-deferred" });
  }
  if (!diagnosed) {
    await runBattery(ctx.commands, undefined, enabled("test") && (!independencePark || testRuns) ? ["test"] : []);
    if (failed()) return done();
  }

  if (rerunFull) {
    // The superseded in-battery row keeps its own interval; the replacement measures from zero.
    spans.delete("test");
    loadSamples.delete("test");
  }

  // The merge-candidate round: every other gate is green, so THIS round is the one that can merge —
  // the full suite runs on the exact gated commit before the pipeline reports green. Nothing merges
  // on a subset (spec: "nothing merges without a complete green suite"). `fullSuite` says which
  // suite supplied the returned verdict, and the stamp carries the last launched leg's files
  // alongside this full job's own manifest and receipts. Each selected leg already published its row.
  // OBS-635 (answersNow): a diagnosed round's full job is its first, so, like the in-battery job, a stale
  // green buys one fresh job (published unverdicted); a stale last job fails closed. Neither is cached.
  let spare = diagnosed && !ctx.singleExecution ? 1 : 0;
  while (diagnosed || rerunFull) {
    await emitStart("test");
    // This is the last shell command a round can run — the judge's named-test oracle (acceptance.ts)
    // may have run one before it, and every gate between the battery and here reads commits only, so
    // a clean tree HERE is what makes "the gated commit is the tested tree" true at merge time.
    // VL-1: the merge-candidate's manifest is the FULL set — a full suite whose report lacks one
    // manifest file never reaches the pass branch below, so a selected-only green can never merge.
    let full: GateResult | undefined;
    let cached = false;
    let identity: VerificationIdentity | undefined;
    let lookedUp: VerificationIdentity | undefined;
    if (ctx.commands.test !== undefined) {
      identity = lookedUp = await fullTestIdentity();
      const hit = ctx.singleExecution ? undefined : verdictStore.get(identity); // row 337: as in the battery
      if (hit) classifyCachedTest(hit);
      if (hit && identity && !isInfraResult(hit) && (hit.pass || (ctx.verificationScope ?? "battery") === "battery")
          && !(await discardCachedRed("test", hit))) {
        // RE-PROOF, as in the battery: listing, then cleanliness and identity; stale, a fresh job measures now.
        if (!hit.pass || await answersNow(identity, hit, false)) {
          full = formatReusedRow(hit, identity);
          cached = true;
          await noteReuse("test", full, identity);
        } else identity = await fullTestIdentity();
      }
    }
    let ownSamples: number[] | undefined;
    if (!full) ({ result: full, samples: ownSamples } = await runTest(ctx.commands, identity));
    fullDurationMs = spans.get("test") ? spans.get("test")!.durationMs - (selectedDurationMs ?? 0) : 0;
    const dirt = (!cached && full!.pass) ? await dirtyWorktree() : undefined;
    const stale = !cached && !dirt && full!.pass && !(await answersNow(identity, full!, false, true));
    checkNodeRuntimes();
    const refused = !cached ? storeRefusal(full!, ownSamples) : undefined;
    if (refused) { full = notReusable(full!, refused); forget(identity, lookedUp); }
    else if (!cached && identity && full && !dirt && !stale && !isInfraResult(full) && full.meta?.comparedAtBase !== true) {
      verdictStore.set(identity, stored(full));
    }
    const spoke = stale ? staleProof(full!, spare > 0) : full!;
    const result = dirt ? withdrawResult(await dirtyRefusal("test", dirt, ctx.commands.test!), spoke) : spoke;
    const outcome = toolOutcome("test", result, identity, stale && spare > 0);
    const merged = await withTelemetry({ ...outcome, meta: { ...outcome.meta, fullSuite: true },
      evidenceReceipts: [...(result.evidenceReceipts ?? [])] }, ctx.commands.test === undefined ? undefined : identity?.tree ?? "");
    checkNodeRuntimes();
    if (stale && spare-- > 0) {
      await ctx.onGate?.({ phase: "end", gate: "test", result: merged });
      // The superseded job keeps its own interval; the replacement measures from zero.
      spans.delete("test");
      loadSamples.delete("test");
      continue;
    }
    // Replace a superseded full job. Selected legs have their own published rows.
    const at = results.findIndex((r) => r.gate === "test");
    if (at >= 0) results[at] = merged; else results.push(merged);
    await ctx.onGate?.({ phase: "end", gate: "test", result: merged });
    break;
  }
  return done();
}
