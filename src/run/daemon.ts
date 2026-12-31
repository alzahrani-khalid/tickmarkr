import { markScratch, scratchRefusal } from "./scratch-owner.js";
import { DISK_PAUSE, diskSpaceLow, DiskSpacePause, onDiskPause, requireDiskSpace, withDiskMonitor } from "./disk-space.js";
import { gateSatisfied } from "../gates/satisfaction.js";
import { admitFleet } from "../fleet/admission.js";
import { routingEvidence } from "../fleet/inventory.js";
import {
  checkNodeRuntimes, checkRuntimeReceipt, childCouldNotStart, monitorNodeRuntimes, nodePathDependsOnCheckout, nodeVersions,
  readNodeRuntimes, RUNTIME_CHANGED_EVENT, RuntimeChangedError, runtimeCheckedEvidence, sameNodeVersions, stopRuntimeCommands,
  withNodeRuntimeObservations, withRuntimeCommandCleanup,
} from "./node-runtime.js";
import { isSilentReviewFailure } from "../gates/verdict-cause.js";
import { BrokenTrailer } from "./broken-trailer.js";
import { verdictStrikes, whyRetired } from "../gates/usage-limit.js";
import { withSeatHealth } from "../gates/llm.js";
import { resolveSeatPermission, seatExchangeEnvironment, SeatPermissionLaunchError, selectWorkerLaunch, withSeatPermission, type SeatLaunchMode } from "../adapters/seat-permissions.js";
import {
  executeFocusedRequest, focusedBudgetMs, FocusedVerifyBroker,
} from "./focused-verify.js";
import { graphSpecIdentity } from "./engagement-spec.js";
import { cancellableTipBattery, checkoutChange, closeVerificationCheckout, openVerificationCheckout } from "./verification-checkout.js";
import { z } from "zod";
import { HOST_PROBE_SAMPLE_MS, HOST_PROBE_SAMPLES, HostDegradedError, hostDegraded, observeHost, type HostObservation } from "./host-health.js";
import { namedRunner } from "../gates/named-tests.js";
import { neverEnds, watches } from "../gates/watches.js";
import { isVitestTestCommand, VITEST_CACHE_ENV, worktreeVitestCache } from "../gates/test-manifest.js";
import { journalInterruption, runWithInterruptionSink, withSleepObserver, type SleepObserver } from "./host-interruption.js";
import { startKeepAwake, sleepText, type KeepAwakeOptions, type SleepTotal } from "./keep-awake.js";
import { COMMAND_LEASE_TOKEN_ENV, CommandLeases, isRunnerCommand, runWithCommandLease } from "./lease.js";
import { AsyncResource } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { createHash, type Hash, randomBytes, randomUUID } from "node:crypto";
import { promptFitsArgv, shq } from "../adapters/types.js";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { batchedProcessProbes, runnerPids } from "./suite-census.js";
import { parse, stringify } from "yaml";
import { BOOTSTRAP_FAILURE_RE, classifyDeadChannel, classifyTransientCapacity, trailerPattern, withoutProblemReport, writePrompt } from "../adapters/prompt.js";
import { allAdapters, discoverChannelIdentities, getAdapter, modelAuthExclusions, refreshReviewPool } from "../adapters/registry.js";
import { matchStartupBanner, startupBannersFor } from "../adapters/startup-banners.js";
import { type Assignment, type BillingChannel, SettledTrailerTracker, addUsage, CAPACITY_RE, channelKey, matchesInputBox, matchesTrustDialog, quotaSignal, type TokenUsage, type WorkerAdapter, type WorkerProblem, type WorkerResult } from "../adapters/types.js";
import { bannerShell, paneDispatchCommand } from "../brand.js";
import { publishRunFile, readRunFile } from "./run-file.js";
import { readCollateralPin, writeCollateralPin } from "./collateral-pin.js";
import { collateralHits, type ScopeCollateralVerdict } from "../compile/collateral.js";
import {
  criticalPathHits, DEFAULT_DIFF_CAP, DEFAULT_REVIEW_CRITICAL_PATHS, declaredReviewPolicy, ExecutionPolicySchema,
  globalConfigDir, isReviewLeafPath, loadConfigWithMode, raiseReviewPolicy, readOverlayFile, repoOverlayPath, REVIEW_VERSION_MIRRORS,
  type ModeResolution, type RoutingMode, type TickmarkrConfig,
} from "../config/config.js";
import { HC_SCOPE_ENV, HC_SCOPE_WARNING, hcScopePresent, SEAT_MARKER_ENV } from "../drivers/host-env.js";
import { agentEnvShellPrefix, stripArtificialAnalysisKeyFromDaemon } from "../drivers/agent-env.js";
import { DeliveryReadinessError } from "../drivers/herdr.js";
import { HcError, HcReadUnavailableError, SEAT_GONE } from "../drivers/hc-client.js";
import { driverEvidence, launchHost, type DriverChoice } from "../drivers/index.js";
import { OrcaError } from "../drivers/orca.js";
import { endLeftSeats, requireWorkersEnded } from "../drivers/rex.js";
import { herdrSealShellPrefix, MAX_BUF, SubprocessDriver } from "../drivers/subprocess.js";
import { formatOwnedName, type ExecutorDriver, type Slot } from "../drivers/types.js";
import { type Baseline, type BaselineProvenance, captureBaseline, detectVacuousOracles, effectiveCeilingMs, type GateEvidenceOptions, hostStarvedRerunNote, OUTDATED, withReplacedPackages } from "../gates/baseline.js";
import { isJudge, JUDGE_TIMEOUT_MS } from "../gates/acceptance.js";
import { reobserveTestFiles, runGates, type GateCandidateControl, type GateContext, type GateEvent } from "../gates/run-gates.js";
import { canonicalJson, computeVerificationIdentity, environmentFingerprint, getVerdictStore, getWorktreeTree, isInfraResult, resolveStateDir, stampStructuredInfra, verdictOrigin, verificationIdentityKey, type StructuredInfraStamp } from "../gates/cache.js";
import { ATTRIBUTED_FILE_RE, isolatedRerunTrigger, outsideScopeRed as attributedOutsideScopeRed, RUNNER_INFRA_DIAGNOSTIC_RE, timeoutShaped } from "../gates/timeout-shaped.js";
import type { GateResult } from "../gates/types.js";
import { filesGlob } from "../graph/files-glob.js";
import { addEvidence, attributeBlocked, batteryPriority, blockedTasks, getTask, graphDefinitionHash, loadGraph, pendingTasks, readyTasks, saveGraph, setStatus, stateDirName, RESUMED_GRAPH, taskContentDigest, tickmarkrDir, writeGraph } from "../graph/graph.js";
import { GATE_NAMES, type GateName, type RunGraph, type Task } from "../graph/schema.js";
import { distFingerprint } from "../cli/commands/version.js";
import { augmentRetryBrief, consult, renderRetryGuidance, type ConsultInvocation, type ConsultVerdict } from "./consult.js";
import { executionSignal, remainingExecutionMs, withExecutionBudget, withoutExecutionBudget, ExecutionBudgetExceeded } from "./execution-budget.js";
import { deadTaskGuard } from "./clean.js";
import { splitRepairHints } from "./scope-repair-hints.js";
import { repairSelectionDecision, repairSelectionEnabled } from "./repair-selection.js";
import { candidateReservations, executedFullTest, keyedTest, readCandidateHistory, witnessedCandidateTest, type CandidateTestEvidence, failureDisposition, INTERRUPTED_RECHECK_EVENT, INTERRUPTED_RETRY_EVENT, interruptedLedger, isInterruptedResult, LISTING_INVOCATION_SUFFIX, readAccountingJournal, refusedLedger, reserveInfrastructureRetry, type InterruptedLedger } from "./recovery.js";
import { runEnvironment } from "./environment.js";
import { isRegisteredWorktree, ownSafetyRefs, withKeptSafetyRefs, quarantineAndRetry, WorktreeInfraError, WorktreePathExistsError } from "./worktree-quarantine.js";
import { addDetachedWorktree, changeRepresented, cleanupRunWorktrees, declaredBaseContainment, dependencyLinkRefusal, deriveForkCap, linkNodeModules, FORK_CAP_ENV, pythonWorktreeExport, workerForkCap, workerLimitExport, gitHead, PRESERVE_COMMIT_SUBJECT, PRESERVE_PRODUCER_TRAILER, preserveWorktree as preserveInRepository, type PreserveProducer, producerFields, readCapacity, readGateCapacity, removeWorktree, resolvedCapacity, runWithForkBudget, runWithVerificationBudget, type RunCapacity, sameCapacity, sameGateCapacity, sameVerification, sh, shell, shGit, verificationProtocol, withPlainShell, WorktreeAdminRaceError, worktreeLayoutContract, WORKTREES_DIR, worktreePath } from "./git.js";
import { MASK } from "./redact.js";
import { committedWork, gateFailure } from "./repair-brief.js";
import { INSTALL_TIMEOUT_MS, installerOf, installsOf, namesOthers, outdatedIn, owedFor, provide, type Provided, removeInstallations } from "./installation.js";
import { gitSync, shGitOk } from "./git.js";
import { missingHere, modulesExport } from "./local-files.js";
import { secretsOf, withoutSecretsOf } from "./local-secrets.js";
import { recordedTestIntent, resolveTestIntent, TEST_INTENT_REMEDY } from "./test-intent.js";
import { runInteractiveSeed, type InteractiveSeedResult } from "./interactive-seed.js";
import { answerTrustDialog, type TrustAnswer } from "./trust-dialog.js";
import { classifyRepairDisposition, grantableRepairPath, namedPaths, resolveProseHints } from "./repair-disposition.js";
import { poolExclusionPark } from "./pool-exclusion.js";
import { hasRunEvidence, resumeStatuses } from "./resume-statuses.js";
import { ADJUDICATOR_INDEPENDENCE_CAUSE, adjudicatorParkHasMaterialReview, firstRedGate, recheckParkInForce } from "./recheck-disposition.js";
import { admitScopeGrant, applyScopeAmendments, pendingScopeGrantLines, pendingScopeGrants, projectScopeGrant, activeRetryBan, interruptedAttempt, RESUME_HARVEST_SOURCE, approvalAction, APPROVAL_REFUSED, ATTEMPT_CAP_RELEASE, REVIEW_UPHELD_RELEASE, effectiveEvents, foldDecisions, physicalLine, staleApprovals, classifyTaskFailure, classifyWorkerResultCause, deferredReviewFindings, formatPriorFindingEvidence, GATE_FINGERPRINT_CAP, identicalGateFailures, isDeferredFinding, journaledFailureBrief, Journal, loadRoutingProfile, newRunId, normalizeGateFailure, outstandingConsultGuidance, readableExcerpt, receiptOrigin, recordedBinding, outstandingReviewFindings, pendingApprovalActions, pendingRepairFunding, phaseForGate, priorJudgments, readPriorRunEvidence, replayStoppedFailures, stoppedBeforeDispatch, reraisedReviewChains, RECHECK_RELEASE, renderStructuredReviewFinding, repairApprovalLine, repairReachSinceApproval, repairsSinceApproval, reviewRoundsSinceApproval, runHasEnded, standingRulings, structuredFindings, upheldFeedbackByTask, upheldVerdictIndex, type GateLimit, type CurrentAttemptGateReplay, type JournalEvent, type ParkKind, type ResumeState, type RetryMode, type StructuredFinding } from "./journal.js";
import { waiveProof } from "./waive-proof.js";
import { decisionCommands, type DecisionPark } from "./decision-verbs.js";
import { RESUME_RELEASED_EVENT, answeredKind, decidedOn, decisionEvents, DispatchAssignmentSchema, heldSplitParks, lastRoutedDispatch, pendingConsultReroute, pendingRemovalTransition, planResume, planResumeGraph, REMOVAL_SPLIT_COMPLETE, removedTasks, foldOwedChecks, readJournalSnapshot, readReviewDurationHistory, REVIEW_DURATION_SAMPLES, routedAssignment, workerLaunchSpent, workerRoutingEvents, workerRetryDispositions } from "./journal.js";
import { withRulings, type RuledTask } from "./rulings.js";
import { answeredByCandidate, isUnconfiguredProof, normalizeGateOutcome, UNCONFIGURED_PROOF, UNCONFIGURED_PROOF_TEXT } from "./outcome.js";
import { productionSeatProbes, readmitRetiredSeats, readmittedSeat, recordReadmitVerdict, retiredSeats as retiredReviewSeats, type SeatProbes, strikesOf } from "./seat-readmit.js";
import { decideSplitRelease, parkDefinition, splitReleaseReads, type TaskWorkRead } from "./split-release.js";
import { finishedTasks, readOperatorState } from "./operator-state.js";
import { newestPark } from "../cli/commands/approve.js";
import { humanGateReason, isTombstoneTask } from "./newest-park.js";
import { grantedDiffCapReason, hasActiveGrant } from "../cli/files-flag.js";
import { captureDiffCapFor } from "../gates/artifact-manifest.js";
import { carriedAuthorVendors, changedPaths, fetchTaskDiff, gateReviewerFloor, isDiffCapPark, isGarbageReview, mirrorsVersionOnly, pickReviewer, readReviewedDiffCommit, type ReviewClosure, type TaskDiffMeasurement } from "../gates/review.js";
import { ensureHostIdentity } from "./host-identity.js";
import { startQuietBeat, type QuietBeatClock } from "./quiet-beat.js";
import { acquireApprovalSerialization, acquireRunLock, isPidLive, recordedDaemonDead, releaseRunLock } from "./lock.js";
import { publishStack, StackPublicationError, reconcileStackPublications, unresolvedStackPublication, type StackReconcileOutcome } from "./stack-publish.js";
import { settleCandidateRound, supersededJoins } from "./candidate-round.js";
import { CANDIDATE_TIP_PROOF_EVENT, commandWorld, publishedCandidateProof, sameNpmConfig } from "./candidate-tip.js";
import { prepareStackScratch } from "./stack-scratch.js";
import { buildChain, readRawStackCommit, readStackRef } from "./stack-verify.js";
import { leaveCandidate, reconcileCandidateResume } from "./stack-resume.js";
import { qualifyStackRefBackend, StackRefParked, type StackRefQualification } from "./stack-ref-transaction.js";
import { NoTrailerStreak } from "./no-trailer-streak.js";
import { concurrencyProfile } from "../graph/concurrency.js";
import { decideSlots, hostSlots, owedSlotRequests, type SlotDecision, type SlotRequest, type SlotSource, slotWarningText, toldSlots } from "./slots.js";
import { checkIntegrationIdentity, ensureIntegration, integrationBranch, type IntegrationLeg, type IntegrationRefState, integrationRepairText, mergeTask, readIntegrationRef, readVerificationCommandRecord, type MergeOutcome, reusedTipEvidence, type TipVerifyResult, verifyIntegrationTip } from "./merge.js";
import { effectiveReviewPool } from "../route/seat-resolver.js";
import { channelExclusion, climbChannel, inTaskPool, ladderFor, marginalCostRank, nextChannel, poolExhaustion, route, routeRepair, taskPool } from "../route/router.js";
import { desiredPanes } from "./reconcile.js";
import { readTierLiveness, readWatchBoard, supervisionPresencePath } from "./supervision.js";
import { CpuLegReader, readOwnedProcessLiveness, type CpuLeg } from "./process-liveness.js";
import {
  NUDGEABLE_ADAPTERS,
  PANE_READ_ROWS,
  StallProgressTracker,
  stallSnapshotBannerRows,
  WorkerTreeCpuAccountant,
  reapOwnedProcessGroup,
  type WorkerReapOwnership,
  readGroupLeader,
  readOwnedProcessGroup,
} from "./stall.js";

// The live set is also the ownership claim shared by task cleanup and termination.
export async function closeLiveSlot(liveSlots: Set<Slot>, driver: Pick<ExecutorDriver, "close">, slot: Slot): Promise<void> {
  if (!liveSlots.delete(slot)) return;
  try {
    await driver.close(slot);
  } catch (error) {
    liveSlots.add(slot);
    throw error;
  }
}

// A transport timeout says nothing about whether a mutation reached the terminal.
class HeldProbeExhausted extends Error {}
// OBS-1108: an owned slot whose contact stayed latched unreadable past its deadline. Same terminal
// path as an exhausted transport probe — worktree preserved, one infra park (recheck-able) — with
// its own disposition, so the park names what was actually lost.
class ContactUnreadableExhausted extends HeldProbeExhausted {}

// OBS-1108: how long one owned slot's contact may stay latched unreadable before its attempt parks.
// Default: the attempt's own stall window — the latch holds the stall kill down, so without this
// only the 4x hard deadline bounded a blind wait (2.5.8: 22k rows; 2.6.1: ~12k rows/h per worker).
let contactUnreadableDeadlineMs: number | undefined;
export function setContactUnreadableDeadlineMsForTests(ms: number): void { contactUnreadableDeadlineMs = ms; }
export function resetContactUnreadableDeadlineMsForTests(): void { contactUnreadableDeadlineMs = undefined; }
const CONTACT_BACKOFF_BASE_MS = 1_000; // the pre-latch retry pause, doubled per latched retry
const CONTACT_BACKOFF_DOUBLINGS = 5; // ponytail: 32 s ceiling; the poll slice caps it lower anyway

function isTransportTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const e = error as Error & { code?: string; timedOut?: boolean; reason?: string };
  return e.timedOut === true || ["ETIMEDOUT", "transport_timeout", "timeout"].includes(e.code ?? "")
    || /\b(?:timed? out|timeout)\b/i.test(e.reason ?? e.message);
}

/** Optional authoritative transport receipt. Screen text can prove execution, never nonacceptance. */
export interface DispatchObservation {
  slotId: string;
  command: string;
  dispatchId: string;
  outcome: "accepted" | "not-accepted";
  authoritative: true;
}

const seatIsGone = (error: unknown): error is HcError => error instanceof HcError && error.kind === SEAT_GONE;

export function heldWorkerTransport(driver: ExecutorDriver, slot: Slot, dispatchId: string,
  held: (data: Record<string, unknown>) => void,
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
): Pick<ExecutorDriver, "run" | "read" | "status" | "waitOutput" | "waitAgentStatus" | "transportState"> {
  const delays = [250, 500, 1_000];
  const probe = async <T>(operation: string, call: () => Promise<T>): Promise<T> => {
    for (let retry = 0; ; retry++) {
      try { return await call(); }
      catch (error) {
        // Row 360; D-2184 add.19: exhausted hc read responses hold the worker like transport timeouts.
        // Queue row 391: a seat that is gone answers the same however often it is asked.
        if (seatIsGone(error) || (!isTransportTimeout(error) && !(error instanceof HcReadUnavailableError))) throw error;
        held({ operation, retry, state: "held", error: String(error), backoffMs: delays[retry] });
        if (retry === delays.length) throw new HeldProbeExhausted(`${operation} transport retry budget exhausted`);
        await sleep(delays[retry]!);
      }
    }
  };
  return {
    read: (s, n) => probe("read", () => driver.read(s, n)),
    status: (s) => probe("status", () => driver.status(s)),
    waitOutput: (s, p, ms, o) => probe("waitOutput", () => driver.waitOutput(s, p, ms, o)),
    waitAgentStatus: (s, st, ms) => probe("waitAgentStatus", () => driver.waitAgentStatus(s, st, ms)),
    // row 108: forwarded only when the driver answers; absent stays absent, so the park reads it as unknown
    ...(driver.transportState ? { transportState: (s: Slot) => probe("transportState", () => driver.transportState!(s)) } : {}),
    run: async (s, command) => {
      const observer = driver as ExecutorDriver & {
        observeDispatch?: (slot: Slot, command: string, dispatchId: string) => Promise<DispatchObservation | undefined>;
      };
      // A second delivery needs a receipt for THIS mutation, not an empty or idle terminal.
      for (let delivery = 0; delivery < 2; delivery++) {
        try { await driver.run(s, command); return; }
        catch (error) {
          if (!isTransportTimeout(error)) throw error;
          let notAccepted = false;
          for (let retry = 0; retry <= delays.length; retry++) {
            held({ operation: "run", retry, delivery, state: "held", dispatchId, error: String(error), backoffMs: delays[retry] });
            try {
              const receipt = await observer.observeDispatch?.(slot, command, dispatchId);
              if (receipt?.authoritative === true && receipt.slotId === slot.id
                  && receipt.command === command && receipt.dispatchId === dispatchId) {
                if (receipt.outcome === "accepted") return;
                if (receipt.outcome === "not-accepted") { notAccepted = true; break; }
              }
              const text = await driver.read(slot, PANE_READ_ROWS);
              if (text.split(/\r?\n/).some((line) => line === `TICKMARKR_DISPATCH_${dispatchId}`)) return;
            } catch { /* failed observations prove neither acceptance nor nonacceptance */ }
            if (retry < delays.length) await sleep(delays[retry]!);
          }
          if (!notAccepted) break;
        }
      }
      throw new HeldProbeExhausted("dispatch outcome remained uncertain; no delivery authorized");
    },
  };
}

// A fixed attempt ceiling is independent of the rolling inactivity clock.
let attemptHardTimeoutMs: number | undefined;
export function setAttemptHardTimeoutMsForTests(ms: number): void { attemptHardTimeoutMs = ms; }
export function resetAttemptHardTimeoutMsForTests(): void { attemptHardTimeoutMs = undefined; }

// Compatibility exports: gate dispatch can import stall.ts without importing the daemon.
export {
  harvestCpuFlatWindowMs,
  resetHarvestCpuFlatMsForTests,
  setHarvestCpuFlatMsForTests,
  workerTreeCpuMs,
} from "./stall.js";

export interface RunOptions {
  /**
   * T9 pre-anchor recovery. An injected qualification may be reused by the staged writer.
   * Ordinary resume qualifies the backend on demand when publication remains unresolved.
   */
  stackPublication?: { qualification: StackRefQualification };
  runId?: string;
  resume?: boolean;
  // The synced successor start is authority. A matching reverse row records it in the predecessor.
  supersedes?: string;
  // T3 (Sol #2 / Fable F2): operator's audited release of the engagement-identity guard so the
  // sanctioned stop-amend-resume workflow keeps working — the daemon refuses a mismatched/unbound
  // journal unless this is set, then journals a graph-rehash event naming both hashes.
  graphChanged?: boolean;
  // OBS-123: explicit recovery for tasks terminally failed during dispatch. Resume keeps every other
  // failure terminal and clears this task's replayed attempt seed so the new dispatch is fresh.
  retryFailed?: boolean;
  // Queue row 397 (D-2187 add.23): channels the operator readmits at this resume (adapter:model).
  readmit?: string[];
  /** Row 417; D-2187 add.78: test seam for the recheck's retired-review-seat re-probe (production probes when absent). */
  seatProbes?: SeatProbes;
  /** Set false in fixtures that pin reviewer rotation to skip loading and updating review medians. */
  reviewMedians?: boolean;
  /** The count asked for by a flag; it wins over what the run was told before and over the configuration. */
  concurrency?: SlotRequest;
  /** Bounded wait at a drain caused solely by parked tasks. */
  approvalWindowMs?: number;
  /** Keep-awake dependencies; an injected spawner also runs under vitest. */
  keepAwake?: KeepAwakeOptions;
  driver?: ExecutorDriver;
  driverOverride?: DriverChoice;
  /** Queue row 340 (D-2180): run/resume's launch snapshot of an inherited HC_SCOPE (boolean only). Direct daemon entry
   * omits it and the daemon captures it itself before stripping it. */
  inheritedHcScope?: boolean;
  adapters?: WorkerAdapter[];
  globalDir?: string;
  // v1.51 T2: run-flag routing mode (--mode / the --quality alias) — the strongest mode source.
  mode?: RoutingMode;
  narrate?: (event: JournalEvent) => void;
  quietBeatClock?: QuietBeatClock;
  // v1.54 T2: test seam — replaces process.exit in the termination reaper (the vitest process must
  // survive a synthetic signal). Production omits it and the reaper exits the process.
  exit?: (code: number) => void;
}

// v1.51 T2: mode sources — run flag > spec front-matter > repo config > global config > default.
export type ModeSource = "run flag" | "spec" | "repo config" | "global config" | "default";

const MODE_RANK: Record<RoutingMode, number> = { "staff-led": 0, "risk-based": 1, "partner-led": 2 };

export interface ResolvedRunMode {
  cfg: TickmarkrConfig;
  /** effective mode + per-floor provenance + standing lints, from the ONE preset compiler in config.ts */
  mode: ModeResolution;
  source: ModeSource;
  /** set when the run flag picked a mode below the spec-declared mode (loud warn; --route-strict refuses) */
  conflict?: string;
}

// An override (flag/spec) re-resolves through loadConfigWithMode itself, via a synthesized repo overlay
// carrying routing.mode — floors, explore, lints, and provenance all come from config.ts's preset
// compiler, never duplicated mode math here (the quality-silently-loses defense holds by construction).
function withOverlayMode(repoRoot: string, mode: RoutingMode, globalDir?: string): { cfg: TickmarkrConfig; mode: ModeResolution } {
  const overlay = readOverlayFile(repoOverlayPath(repoRoot));
  const tmp = mkdtempSync(join(tmpdir(), "tickmarkr-mode-"));
  try {
    mkdirSync(join(tmp, ".tickmarkr"), { recursive: true });
    writeFileSync(
      join(tmp, ".tickmarkr", "config.yaml"),
      stringify({ ...overlay, routing: { ...(overlay.routing as Record<string, unknown> | undefined), mode } }),
    );
    return loadConfigWithMode(tmp, { globalDir });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function resolveRunMode(
  repoRoot: string,
  opts: { flag?: RoutingMode; spec?: RoutingMode; globalDir?: string } = {},
): ResolvedRunMode {
  const overlayMode = (path: string): unknown =>
    (readOverlayFile(path) as { routing?: { mode?: unknown } }).routing?.mode;
  const source: ModeSource = opts.flag !== undefined ? "run flag"
    : opts.spec !== undefined ? "spec"
    : overlayMode(repoOverlayPath(repoRoot)) !== undefined ? "repo config"
    : overlayMode(join(opts.globalDir ?? globalConfigDir(), "config.yaml")) !== undefined ? "global config"
    : "default";
  const override = opts.flag ?? opts.spec;
  const base = loadConfigWithMode(repoRoot, { globalDir: opts.globalDir });
  const resolved = override === undefined || override === base.mode.mode
    ? base
    : withOverlayMode(repoRoot, override, opts.globalDir);
  const conflict = opts.flag !== undefined && opts.spec !== undefined && MODE_RANK[opts.flag] < MODE_RANK[opts.spec]
    ? `mode conflict: run flag ${opts.flag} selects a mode below the spec-declared ${opts.spec} — the run flag wins this run`
    : undefined;
  return { cfg: resolved.cfg, mode: resolved.mode, source, ...(conflict ? { conflict } : {}) };
}

/** Row 576: read only the explicit cap, in startup overlay order. The built-in default cannot answer a missing key. */
function readDiffCap(paths: readonly string[]): number | "absent" | "invalid" | "unreadable" {
  let value: unknown;
  for (const path of paths) {
    let layer: unknown;
    try {
      layer = parse(readFileSync(path, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return "unreadable";
    }
    if (layer == null) continue;
    if (!isRecord(layer)) return "unreadable";
    const gates = layer.gates;
    if (gates === undefined) continue;
    if (!isRecord(gates)) value = null; // a non-map masks the lower gates section
    else if (Object.hasOwn(gates, "diffCap")) value = gates.diffCap;
  }
  if (value === undefined) return "absent";
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : "invalid";
}

export interface RunSummary {
  hostSleep?: SleepTotal;
  runId: string;
  branch: string;
  done: string[];
  failed: string[];
  human: string[];
  pending: string[];
  blocked: string[];
  tipVerify?: "passed" | "failed";
  /** additive beside the legacy tipVerify enum: HOW the close's latest verification cycle earned its verdict */
  tipProof?: TipProof;
  testProof?: typeof UNCONFIGURED_PROOF;
  tipCloseKey?: string;
  lastMergedTask?: string;
  /** T14: did every approval this run accepted actually get enacted, or did the run end over one? */
  approvalDisposition?: "complete" | "outstanding";
  /** the accepted approvals that never reached a dispatch — named, never left to the park buckets */
  outstandingApprovals?: string[];
  stoppedBeforeDispatch?: string[];
  pendingScopeGrants?: string[];
  resumedPendingScopeGrants?: string[];
  /** OBS-1123: every baseline-recorded red a standing green carried, with the capture that recorded it */
  forgiven?: ForgivenFingerprints[];
  /** v2.56.0: what the main checkout still has to install after the merge, and lockfiles that the work left behind its manifests */
  packages?: { install: string[]; lockfiles?: string[] };
}

/** OBS-1123: one forgiveness — the fingerprints a green carried and the capture that recorded them. */
export interface ForgivenFingerprints {
  /** the task whose gate forgave them; absent for the integration tip */
  taskId?: string;
  gate: string;
  /** absent: a legacy row that named no fingerprints */
  fingerprints?: string[];
  /** absent: a legacy capture or row that recorded no provenance — rendered unknown, never dated */
  baseline?: BaselineProvenance;
}

/** Journal rows are untrusted input: a malformed field reads as not recorded, never as a value. */
export const fingerprintsOf = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.every((x) => typeof x === "string") ? v : undefined;
export const baselineProvenanceOf = (v: unknown): BaselineProvenance | undefined => {
  const { baseRef, capturedAt } = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  return typeof baseRef === "string" && typeof capturedAt === "string" ? { baseRef, capturedAt } : undefined;
};
/** A forgiven battery green: the structured field, or the battery's own "(forgiven)" wording on a legacy row. */
export const forgivenGateRow = (data: Record<string, unknown>): boolean =>
  data.pass === true && (Array.isArray(data.forgivenFingerprints) || /\(forgiven\)/u.test(String(data.details ?? "")));

/**
 * OBS-1123: the forgiveness standing at this point in the journal — each task gate's LATEST verdict
 * where it is a forgiven green, then the latest verification cycle's forgiven tip rows. A legacy row
 * keeps what it never recorded absent, so the reader says "unknown" instead of borrowing a date.
 */
export function forgivenFingerprints(events: readonly JournalEvent[]): ForgivenFingerprints[] {
  const latest = new Map<string, JournalEvent>();
  for (const e of events) {
    if (e.event === "gate-result" && e.taskId && typeof e.data.gate === "string") latest.set(`${e.taskId}\0${e.data.gate}`, e);
  }
  const tasks = [...latest.values()].filter((e) => forgivenGateRow(e.data));
  const start = events.map((e) => e.event).lastIndexOf("tip-verify-start");
  const tip = events.slice(start + 1).filter((e) => e.event === "tip-verify" && e.data.pass === true
    && e.data.forgiven === true && typeof e.data.gate === "string");
  return [...tasks, ...tip].map((e) => {
    const fingerprints = fingerprintsOf(e.event === "tip-verify" ? e.data.fingerprints : e.data.forgivenFingerprints);
    const baseline = baselineProvenanceOf(e.data.baselineProvenance);
    return { ...(e.taskId ? { taskId: e.taskId } : {}), gate: e.data.gate as string,
      ...(fingerprints ? { fingerprints } : {}), ...(baseline ? { baseline } : {}) };
  });
}

/** The capture a forgiveness rests on, or an explicit unknown — never a time read off another clock. */
export function formatBaselineProvenance(p: BaselineProvenance | undefined): string {
  return p ? `baseline ${p.baseRef.slice(0, 12)} captured ${p.capturedAt}`
    : "baseline provenance unknown (legacy: no capture identity or time recorded)";
}

export function formatFingerprints(fingerprints: string[] | undefined): string {
  return fingerprints === undefined ? "fingerprints not recorded"
    : fingerprints.length ? fingerprints.join(" | ") : "no fingerprint recognized";
}

export function formatForgiven(f: ForgivenFingerprints): string {
  return `${f.taskId ?? "tip"} ${f.gate}: ${formatFingerprints(f.fingerprints)} — ${formatBaselineProvenance(f.baseline)}`;
}

// OBS-1150: the reviewer reads the same standing rulings the worker brief carries, oldest first. A
// later approval, with or without a reason, adds to them and never supersedes an earlier one.
function approvalReviewContext(events: JournalEvent[], task: Task): string | undefined {
  const rulings = standingRulings(events, task.id, task);
  return rulings.length ? rulings.map((ruling) => `- ${ruling}`).join("\n") : undefined;
}

const RECHECK_ENACTMENT = "recheck-battery";
// Row 337 (D-2181 D2): the rows that settle an operator recheck's round, or fund work beyond it. Not
// resume-restore: every restart writes it, before any settlement.
const RECHECK_SETTLED = new Set(["task-human", "task-done", "task-dispatch", "repair-dispatch", "worker-launch", "repair-attempt"]);

// OBS-1158: plan and daemon admission share the journal's battery priority.
export function pendingDaemonApprovalActions(events: JournalEvent[]) {
  return pendingApprovalActions(events);
}

/** v2.56.0: what the main checkout has to install after the merge. Only a run in which a finished task got packages of its own is asked. */
async function changedPackages(repo: string, branch: string, events: readonly JournalEvent[], done: readonly string[]): Promise<RunSummary["packages"]> {
  if (!events.some((e) => e.event === "dependency-install" && e.data.ok === true && e.taskId !== undefined && done.includes(e.taskId))) return undefined;
  try { return await owedFor(repo, `refs/heads/${branch}`); }
  catch (error) { console.error(`tickmarkr: whether the merged work needs other packages could not be read: ${error instanceof Error ? error.message : String(error)}`); return undefined; }
}

/** Unanswered decisions, including stale lines still awaiting a refusal. */
export function outstandingApprovals(history: JournalEvent[]): string[] {
  return [...foldDecisions(history).outstanding].sort();
}

// VIS-01: one formatter, four readers (run-end journal event, run/resume CLI, run-end notify).
// Parity by construction — every caller renders the same complete bucket line.
export function formatSummary(s: RunSummary): string {
  const test = s.testProof ? `\ntest: ${UNCONFIGURED_PROOF_TEXT}` : "";
  const tipOnly = s.tipProof?.gates?.some(gate => gate.tipOnly === true);
  const tip = s.tipVerify === "failed"
    ? `\n${s.tipProof?.tipOnlyTestFailed ? "tip-only test" : "tip verify"}: FAILED${s.lastMergedTask ? ` (last merged: ${s.lastMergedTask})` : ""}`
    : s.tipVerify === "passed" ? (tipOnly ? "\ntip-only test: passed"
      : `\ntip verify: passed${answeredByCandidate(s.tipProof)}`) : "";
  // T14: an accepted decision this run never enacted is part of the outcome, not a footnote the
  // operator has to reconstruct from the journal — every reader of the record gets it.
  //
  const stalled = s.outstandingApprovals?.filter((id) => s.failed.includes(id) && !s.stoppedBeforeDispatch?.includes(id)) ?? [];
  const resumable = s.outstandingApprovals?.filter((id) => !s.failed.includes(id)) ?? [];
  const stopped = s.stoppedBeforeDispatch?.length
    ? `\n${s.stoppedBeforeDispatch.join(", ")} stopped before dispatch — retry with \`tickmarkr resume ${s.runId} --retry-failed\``
    : "";
  const outstanding = s.approvalDisposition === "outstanding" && s.outstandingApprovals?.length
    ? `\napprovals outstanding: ${s.outstandingApprovals.join(", ")} — accepted, never dispatched`
      + (resumable.length ? `; \`tickmarkr resume ${s.runId}\` enacts ${resumable.join(", ")}` : "")
      + (stalled.length ? `; ${stalled.join(", ")} failed before any dispatch — neither resume nor \`--retry-failed\` re-dispatches that` : "")
    : "";
  // OBS-1123: a green that carried baseline reds names each one and the capture that recorded it.
  const pendingScope = [
    ...(s.resumedPendingScopeGrants ?? []).filter((line) => !s.pendingScopeGrants?.includes(line)).map((line) => `at resume, ${line}`),
    ...(s.pendingScopeGrants ?? []),
  ].map((line) => `\n${line}`).join("");
  const packages = s.packages ? `\npackages changed: after the merge run ${s.packages.install.map((one) => `\`${one}\``).join(" and ")}${s.packages.lockfiles
    ? ` and commit ${s.packages.lockfiles.join(", ")}, which the work did not bring up to date` : ""}` : "";
  const forgiven = (s.forgiven ?? []).map((f) => `\nforgiven vs baseline — ${formatForgiven(f)}`).join("");
  return `done: ${s.done.length}, failed: ${s.failed.length}, human: ${s.human.length}, blocked: ${s.blocked.length}, pending: ${s.pending.length}\nintegration branch: ${s.branch}${test}${tip}${outstanding}${stopped}${pendingScope}${packages}${forgiven}${s.hostSleep ? `\n${sleepText(s.hostSleep)}` : ""}`;
}

/** The narrator enters the production Run cockpit for this exact run. The
 *  completed static/growing four-hour records precede this default cutover;
 *  an explicit ID prevents a newer journal from redirecting the owned board. */
export const daemonEntrypoint = fileURLToPath(new URL("../cli/index.js", import.meta.url));
export const watchCommand = (runId: string): string =>
  `${shq(process.execPath)} ${shq(daemonEntrypoint)} ui ${shq(runId)} --view run`;

const MAX_ATTEMPTS = 10; // ponytail: hard cap so a pathological ladder can never loop forever

// v1.85 T3 (retry economics): two repairs per engagement, then the fresh ladder. A repair re-uses the
// findings and the landed diff instead of re-buying onboarding; when two of them have not closed the
// battery, the cheaper next move is the ladder's channel change, not a third fix-only pass.
const MAX_REPAIRS = 2;

/** A named oracle decided this acceptance failure — deterministic, unlike an LLM judge verdict. */
const isOracleFailure = (g: GateResult) => g.details.startsWith("oracle failed:");

/**
 * R3 (OBS-186): a gate that DECLINED to run is not a gate that failed. The review gate's skip branch
 * no longer forges `pass: true` to buy passage, so the merge decision has to read the same predicate
 * the run surfaces already read (src/run/activity.ts): pass, or an honest declared skip. Without this
 * the honesty change would silently park every judge-only task at merge — an unrun gate blocking work
 * it was never asked to review. `skipped` is set only by a gate that says so about ITSELF; a red
 * verdict from a review that actually ran still fails here, exactly as before.
 *
 * ONE pair of predicates, every fold. `!g.pass` was correct only while the sole `pass:false` producer
 * was a gate that actually failed; the moment a decline can be recorded red, every `!g.pass` in this
 * file — the retry feedback brief, the review-fix eligibility test, the failing-battery list the
 * ladder and the fingerprint cap are scored on, the structured findings attached to a blocking
 * verdict — reads an unrun gate as a defect. `gateFailed` is the seam they now share, and the journal
 * write below is the seam every OUT-of-file fold shares.
 */
/**
 * T9: `meta.infra === true` overrides BOTH clauses above. A runner that died on the machine
 * (spawn EAGAIN, OOM) without completing a suite answered nothing about the work, so the honest
 * report of that fact must not double as authorization to merge — and it is the merge predicate,
 * not the gate, that has to say so: classifying the failure into infra metadata while still
 * reporting `pass: true` is exactly how a run that never verified anything gets merged. A declared
 * skip stays satisfied; a gate that ran and passed stays satisfied.
 */
export { gateSatisfied };
const gateFailed = (g: GateResult) => !gateSatisfied(g);

const SIGNAL_EXIT_RE = /\b(?:SIGTERM|SIGKILL|signal\s+(?:9|15)|exit(?:s|ed|\s+code)?\s+(?:137|143))\b/i;
const FAILURE_IDENTITY_RE = /\b(?:AssertionError|FAIL\s+\S|Tests?\s+\d+\s+failed|expected\s+.+\s+to\s+)\b/i;

/** Legacy test rows may carry signal evidence only in their details. Fresh producers classify their
 * own execution before the row reaches the daemon. */
function classifySignalOnlyTest(g: GateResult): void {
  if (g.infraStructured === true || g.gate !== "test" || g.pass || g.meta?.infra === true || !SIGNAL_EXIT_RE.test(g.details)) return;
  const named = Array.isArray(g.meta?.failingTests) && g.meta.failingTests.length > 0;
  if (named || FAILURE_IDENTITY_RE.test(g.details)) return;
  g.meta = { ...g.meta, classification: "infra", infra: true, retryable: false, kind: "signal-exit" };
}

/** OBS-1106: ONE infrastructure predicate for classification, persistence and repair admission. A red
 * that carries an infra fingerprint or classification without `meta.infra` (a legacy journal row, an
 * oracle that named only its classification) is still a non-verdict about the work: it is normalized
 * here BEFORE its journal row and before any park/repair seam reads it, so those seams can key on the
 * same `isInfraResult` the gate cache keys on and never on one metadata field alone. */
function classifyInfraResult(g: GateResult): void {
  classifySignalOnlyTest(g);
  if (g.pass || g.meta?.infra === true || !isInfraResult(g)) return;
  // Row 337 (D-2181 D1): an interrupted red keeps its raw regression evidence beside its disposition.
  g.meta = isInterruptedResult(g) ? { ...g.meta, disposition: "interrupted", infra: true } : { ...g.meta, classification: "infra", infra: true };
}

const gateInfraStamp = (value: unknown): StructuredInfraStamp => value === true ? { infraStructured: true } : {};

// OBS-1106 residual: a red whose assertion is a timeout or a wall-clock budget, and the runner-level
// diagnostics (never-started files, a worker RPC timeout) that make such a red infrastructure-SHAPED.
// Shape alone never parks anything: it only buys one isolated re-observation before a charge. A
// fresh-fingerprint section masks digits to `#`, so both spellings of a number are read.
/** v2.6.8 T1: a seat that never LAUNCHED (any launchCause — checkout-proof-timeout, none, or other
 * detail) is not a seat that failed to answer — the same predicate run-gates applies to its run-scoped
 * tally, read here for the live task strike and the resume reconstruction. It never strikes. */
const launchFailureNote = (data: Record<string, unknown>): boolean => data.cause === "seat-launch-failed";
/** Earlier journals can carry demotions based on launch failures or zero stdout from buffered print reviews.
 * Replay requires positive silence or a valid two-strike record for these cases. */
const invalidReviewerDemotion = (data: Record<string, unknown>): boolean => {
  if (launchFailureNote(data)) return true;
  const silent = isSilentReviewFailure(data.cause, data.seatAuthoredBytes);
  if (!Array.isArray(data.causes) && (data.cause === "progressing-timeout" || data.cause === "unknown-timeout")) return true;
  return Array.isArray(data.causes) && !silent && data.causes.filter((cause) => cause !== "seat-launch-failed").length < 2;
};
/** OBS-1010 / v2.6.8 T1: the review seats a journal's demotions carry into a resumed run as a SOFT
 * preference (ranked last, never excluded) — every review-pool-demotion except the launch-caused ones, which
 * never demote a seat (live or replayed). plan.ts previews a resume with this same fold. */
export function replayedReviewerDemotions(events: readonly JournalEvent[]): Set<string> {
  return new Set(events.filter((event) => event.event === "review-pool-demotion" && typeof event.data.reviewer === "string"
    && !invalidReviewerDemotion(event.data)).map((event) => event.data.reviewer as string));
}
/** Reconstruct the live review strikes, including seats readmitted by a health refresh or the operator. */
export function replayedReviewNoVerdicts(events: readonly JournalEvent[], pool: readonly BillingChannel[] = []): Map<string, string[]> {
  const reviewNoVerdicts = new Map<string, string[]>();
  for (const event of events) {
    // Row 417; D-2187 add.78: a readmit row clears the strikes journaled before it for that seat only.
    const readmitted = readmittedSeat(event);
    if (readmitted !== undefined) reviewNoVerdicts.delete(readmitted);
    if (event.event !== "review-no-verdict" || typeof event.data.reviewer !== "string") continue;
    if (launchFailureNote(event.data)) continue;
    // Row 417; D-2187 add.78: a transport death never seeds the run-wide tally, matching the live tally.
    if (event.data.cause === "transport") continue;
    if (event.data.noVerdict !== true
      && !(event.data.unparseable === true && event.data.cause === "malformed-verdict" && event.data.closureInvalid !== true)) continue;
    for (const { seat, cause } of strikesOf(event.data, pool)) reviewNoVerdicts.set(seat, [...(reviewNoVerdicts.get(seat) ?? []), cause]);
  }
  return reviewNoVerdicts;
}
/** C: the gate-fresh-forced reason that bounds the out-of-scope re-execution, one per subject or tree. */
const OUTSIDE_SCOPE_RED = "no-commit-out-of-scope-red";
const FUNDED_TEST_RED = "operator-funded-test-red";
const fundsTestRefresh = (data: Record<string, unknown>): boolean => data.release === REVIEW_UPHELD_RELEASE
  || (data.release === RECHECK_RELEASE && data.onRed === "repair");
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const named = (v: unknown): v is string => typeof v === "string" && v !== "";
/** Row 337 (D-2181 D3): the ONE strict positive schema — a whitelist, never a list of rejected shapes — for the
 * accounting rows the force fold, the reuse-source resolver and the park wording read. FORCE and TEST RESULT rows
 * count only when they match; one that does not, or a row naming no readable event, makes the history unprovable. */
const Text = z.string().min(1);
const AttemptNo = z.number().int().nonnegative();
const unlisted = (v: string) => !v.endsWith(LISTING_INVOCATION_SUFFIX);
const ForceRowSchema = z.looseObject({ event: z.literal("gate-fresh-forced"), taskId: Text,
  data: z.looseObject({ gate: z.literal("test"), commit: Text, attempt: AttemptNo }) });
const TestRowSchema = z.looseObject({ event: z.literal("gate-result"), taskId: Text, data: z.looseObject({
  gate: z.literal("test"), commit: Text, attempt: AttemptNo, pass: z.boolean().optional(), skipped: z.literal(true).optional(),
  fullSuite: z.boolean().optional(), reused: z.literal(true).optional(), replayedFromAttempt: AttemptNo.optional(),
  originAttempt: AttemptNo.optional(), nonce: Text.optional(), subjectHead: Text.optional(),
  testExecution: z.enum(["executed", "reused", "unexecuted"]).optional(),
  evidenceReceipt: z.record(z.string(), z.unknown()).optional(), evidenceReceipts: z.array(z.record(z.string(), z.unknown())).optional(),
}) });
/** A started test invocation's receipt: every identity field present and exactly typed (its `subjectCommit` is the
 * git commit it measured — never the gate subject digest). */
const ReceiptSchema = z.looseObject({ invocationId: Text.refine(unlisted), nonce: Text.refine(unlisted).optional(),
  subject: z.looseObject({ runId: Text, taskId: Text, attempt: AttemptNo, gate: z.literal("test"), subjectCommit: Text }),
  termination: z.looseObject({ kind: z.enum(["exit", "signal", "timeout"]) }) });
type Receipt = z.infer<typeof ReceiptSchema>;
type TestRow = z.infer<typeof TestRowSchema>;
const receiptsOf = (data: Record<string, unknown>): unknown[] =>
  [data.evidenceReceipt, ...(Array.isArray(data.evidenceReceipts) ? data.evidenceReceipts : [])].filter((r) => r !== undefined);
/** A receipt that CLAIMS a started test invocation (not a discovery listing, not a spawn that never started), read
 * tolerantly: a claim that does not then bind as proof is contradictory evidence, never silently nothing. */
const claimsStart = (r: unknown): boolean => isRecord(r) && isRecord(r.termination)
  && ["exit", "signal", "timeout"].includes(r.termination.kind as string)
  && !(typeof r.invocationId === "string" && !unlisted(r.invocationId)) && !(typeof r.nonce === "string" && !unlisted(r.nonce));
/** The receipts a row carries that claim a started test invocation, parsed: a discovery listing or a spawn that never
 * started proves nothing and invalidates nothing; a started claim that does not parse is `malformed`. */
const startedReceipts = (data: Record<string, unknown>): { receipts: Receipt[]; malformed: boolean } => {
  const claims = receiptsOf(data).filter(claimsStart);
  const receipts = claims.flatMap((r) => { const p = ReceiptSchema.safeParse(r); return p.success ? [p.data] : []; });
  return { receipts, malformed: receipts.length !== claims.length };
};
/** PROOF IS CONJUNCTIVE: the receipt names THIS run, the row's task, its integer attempt and the git commit the row's
 * canonical subject was measured on (`subjectHead`). Any field missing, mistyped or disagreeing is not proof. */
const bindsIdentity = (r: Receipt, row: TestRow, runId: string): boolean => r.subject.runId === runId && r.subject.taskId === row.taskId
  && r.subject.attempt === row.data.attempt && r.subject.subjectCommit === row.data.subjectHead;
/** Row 337 (D-2181 D3): the ONE execution-proof rule force consumption, `testExecution` and the wording share. `proof`:
 * the primary receipt (the round's final invocation) binds and carries exactly the row's nonce (both absent on a plain
 * shell gate), AND every other started receipt the row carries — a first pass before its continuation or infra rerun —
 * binds the same identity, so a matching secondary never hides a contradictory primary. `none`: nothing claims a start. */
const executionProof = (row: TestRow, runId: string): "proof" | "none" | "contradictory" => {
  if (!receiptsOf(row.data).some(claimsStart)) return "none";
  const { receipts, malformed } = startedReceipts(row.data);
  const primary = ReceiptSchema.safeParse(row.data.evidenceReceipt);
  return !malformed && primary.success && primary.data.nonce === row.data.nonce
    && receipts.every((r) => bindsIdentity(r, row, runId)) ? "proof" : "contradictory";
};
const reuseFlagged = (d: Record<string, unknown>): boolean =>
  d.reused === true || d.replayedFromAttempt !== undefined || d.testExecution === "reused";
/** `testExecution` for a new test row, by the same proof rule the resolver reads. */
const testExecutionOf = (data: Record<string, unknown>, taskId: string, runId: string): "executed" | "reused" | "unexecuted" => {
  if (reuseFlagged(data)) return "reused";
  const row = TestRowSchema.safeParse({ event: "gate-result", taskId, data });
  return row.success && executionProof(row.data, runId) === "proof" ? "executed" : "unexecuted";
};
/** Invocation ownership: a row's tokens are its nonce and its receipts' invocation ids and EFFECTIVE nonces (a
 * receipt's nonce, else its invocation id), one namespace; a row owns its invocation only when it is the FIRST row
 * in the whole history to journal any of them — a later carrier is a copy. */
const invocationTokens = (data: Record<string, unknown>): string[] => [data.nonce, ...receiptsOf(data).filter(isRecord)
  .flatMap((r) => [r.invocationId, r.nonce ?? r.invocationId])].filter(named);
/** One resolved test row. `exec`: a FULL owned execution; a PARTIAL one (a selected screen, `fullSuite` false or
 * not boolean, a skipped or verdict-less row); a COPY (bound, but an earlier row journaled its invocation); a REUSE
 * (cache hit or journal replay copy); UNEXECUTED (no receipt claims a started test invocation). */
type ResolvedTest = { kind: "test"; at: number; taskId: string; commit: string; attempt: number; engagement: number; approvalLine?: number; data: TestRow["data"];
  exec: "full" | "partial" | "copy" | "reused" | "unexecuted" };
type ResolvedForce = { kind: "force"; at: number; taskId: string; commit: string; attempt: number; engagement: number;
  funding?: { approvalLine: number; tree: string } };
type ResolvedRow = ResolvedForce | ResolvedTest;
/** Row 337 (D-2181 D3): execution order is (engagement, attempt), never the bare attempt — an uphold or attempt-cap
 * release resets the attempt counter, so an execution in a LATER engagement follows the force whatever its attempt,
 * while within one engagement an older attempt journaled late still never does. */
type Ordered = { engagement: number; attempt: number };
const reaches = (row: Ordered, force: Ordered): boolean =>
  row.engagement > force.engagement || (row.engagement === force.engagement && row.attempt >= force.attempt);
const answersForce = (row: ResolvedTest, force: ResolvedForce): boolean => row.exec === "full" && row.at > force.at
  && row.taskId === force.taskId && row.commit === force.commit && reaches(row, force)
  && (!force.funding || (row.approvalLine === force.funding.approvalLine && row.data.tree === force.funding.tree));
type EffectiveApproval = { line: number; ts: string; fundsRefresh: boolean };
export type HistoryResolution = { ok: true; rows: ResolvedRow[]; approvals: Map<string, EffectiveApproval> }
  | { ok: false; reason: string; identity: boolean };
/** Row 337 (D-2181 D3 D4): the ONE whole-history resolver every force, reuse-source and wording decision reads,
 * validating EVERY row before any filter by task or gate. `identity: false` — a force whose task, subject or attempt
 * cannot be read, so whose obligation it is cannot be established — outranks the rest. */
export function resolveTestHistory(events: readonly unknown[], runId: string,
  witnessed?: CandidateTestEvidence): HistoryResolution {
  let soft: { reason: string; identity: boolean } | undefined;
  const rows: ResolvedRow[] = [];
  const seen = new Set<string>(); // every invocation token an earlier gate-result row journaled
  // Engagements (row 337, D-2181 D3): a task's execution order restarts only where ITS attempt counter actually resets
  // (Journal.replayResumeState; runDaemon's retryFailed): an EFFECTIVE attempt-cap or review-upheld release of that task
  // — by the decision fold over physical lines, so a refused or unsound one resets nothing — or a retry-failed resume
  // while that task stood failed by dispatch (recordedTaskFailureKind's rule: no red since its newest dispatch). A
  // waive, a recheck, a plain resume and another task's reset keep counting.
  let effective = new Set<number>();
  let routed: ReadonlySet<unknown> = new Set(events);
  try { effective = foldDecisions(events as JournalEvent[]).effective; }
  catch { soft = { reason: "an approval row is unreadable", identity: true }; }
  try { routed = new Set(workerRoutingEvents(events as JournalEvent[])); }
  catch { /* malformed rows are diagnosed by the accounting loop */ }
  const engagements = new Map<string, number>();
  const approvals = new Map<string, EffectiveApproval>();
  const reset = (taskId: string) => engagements.set(taskId, (engagements.get(taskId) ?? 0) + 1);
  const engagement = (taskId: string) => engagements.get(taskId) ?? 0;
  const redSinceDispatch = new Map<string, boolean>(); // a dispatched task → a red gate-result since its newest dispatch
  const failedByDispatch = new Set<string>(); // tasks whose newest status row is a task-failed by dispatch
  for (const [at, e] of events.entries()) {
    if (!isRecord(e) || !named(e.event)) { soft ??= { reason: "a journal row names no readable event", identity: true }; continue; }
    const task = named(e.taskId) ? e.taskId : undefined;
    if (task && routed.has(e) && ["task-dispatch", "task-done", "task-failed", "task-human"].includes(e.event)) failedByDispatch.delete(task);
    if (task && routed.has(e) && e.event === "task-dispatch") redSinceDispatch.set(task, false);
    if (task && e.event === "task-failed" && redSinceDispatch.get(task) === false
        && !stoppedBeforeDispatch(events as JournalEvent[], { event: e.event, taskId: task }, at)) failedByDispatch.add(task);
    if (task && e.event === "gate-result" && isRecord(e.data) && e.data.pass === false && redSinceDispatch.has(task)) redSinceDispatch.set(task, true);
    if (task && e.event === "task-approved" && effective.has(physicalLine(events as JournalEvent[], at))) {
      failedByDispatch.delete(task);
      if (isRecord(e.data)) {
        approvals.set(task, { line: physicalLine(events as JournalEvent[], at), ts: String(e.ts), fundsRefresh: fundsTestRefresh(e.data) });
        if (e.data.release === ATTEMPT_CAP_RELEASE || e.data.release === REVIEW_UPHELD_RELEASE) reset(task);
      }
    }
    if (e.event === "run-resume" && isRecord(e.data) && e.data.retryFailed === true) {
      for (const id of failedByDispatch) reset(id);
      failedByDispatch.clear();
    }
    if (e.event === "gate-fresh-forced") {
      const f = ForceRowSchema.safeParse(e);
      if (!f.success) {
        const d = isRecord(e.data) ? e.data : {};
        return { ok: false, identity: false, reason: named(e.taskId) && d.gate === "test" && named(d.commit)
          ? "a fresh-force row names no readable attempt" : "a fresh-force row names no readable task, gate or subject" };
      }
      const { taskId, data } = f.data;
      let funding: ResolvedForce["funding"];
      if (data.reason === FUNDED_TEST_RED) {
        const approval = approvals.get(taskId);
        if (!approval?.fundsRefresh || data.approvalLine !== approval.line || data.approval !== approval.ts || !named(data.tree)) {
          soft ??= { reason: "a funded fresh-force row does not name its effective approval and tree", identity: true };
          continue;
        }
        funding = { approvalLine: approval.line, tree: data.tree };
      }
      rows.push({ kind: "force", at, taskId, commit: data.commit, attempt: data.attempt, engagement: engagement(taskId), funding });
      continue;
    }
    if (e.event !== "gate-result") continue;
    const d = isRecord(e.data) ? e.data : undefined;
    const invocations = d ? invocationTokens(d) : [];
    const owned = !invocations.some((k) => seen.has(k));
    for (const k of invocations) seen.add(k);
    if (!d || !named(e.taskId) || !named(d.gate)) { soft ??= { reason: "a gate-result row names no readable task or gate", identity: true }; continue; }
    if (d.gate !== "test") continue;
    const candidate = witnessed?.(d);
    if (candidate === false || candidate === undefined && keyedTest(d)) continue;
    const p = TestRowSchema.safeParse(e);
    if (!p.success) { soft ??= { reason: "a test gate-result row does not match the accounting schema", identity: true }; continue; }
    const row = p.data;
    if (candidate === true) {
      rows.push({ kind: "test", at, taskId: row.taskId, commit: row.data.commit,
        attempt: row.data.attempt, engagement: engagement(row.taskId), approvalLine: approvals.get(row.taskId)?.line,
        data: row.data, exec: "full" });
      continue;
    }
    const proof = executionProof(row, runId);
    let exec: ResolvedTest["exec"];
    if (reuseFlagged(row.data)) exec = "reused";
    else if (proof === "proof") {
      // FULL: fullSuite exactly true, or no fullSuite flag and no selected tests with no selection decision or the
      // battery's own readable full-scope one (its in-battery full job records scope, not the flag); fullSuite false,
      // any non-boolean, a selected scope or an unreadable decision is never full. A refusal is no result either: a
      // dirty-tree refusal, a blocked recovery or an infra non-verdict by the ONE shared predicate (a stale proof, a
      // runner that died, an infra classification, a ceiling kill or hang) — only an interrupted red, which D2 bounds,
      // is an executed result among the infra rows
      const decision = row.data.selectionDecision;
      const verdict = { pass: row.data.pass, meta: row.data, ...gateInfraStamp(row.data.infraStructured),
        ...(typeof row.data.details === "string" ? { details: row.data.details } : {}) };
      const refused = row.data.dirtyWorktree === true || row.data.recoveryBlocked !== undefined
        || (isInfraResult(verdict) && !isInterruptedResult(verdict));
      const full = typeof row.data.pass === "boolean" && row.data.skipped !== true && !refused && (row.data.fullSuite === true
        || (row.data.fullSuite === undefined && row.data.selectedTests === undefined
          && (decision === undefined || (isRecord(decision) && decision.scope === "full"))));
      exec = !owned ? "copy" : full ? "full" : "partial";
    } else if (proof === "none") exec = "unexecuted";
    else { soft ??= { reason: "a test row's receipt names another run, task, attempt, nonce or subject commit", identity: true }; continue; }
    // a new row's stated execution must agree with its evidence
    const stated = row.data.testExecution;
    if (stated !== undefined && stated !== (exec === "reused" ? "reused" : exec === "unexecuted" ? "unexecuted" : "executed")) {
      soft ??= { reason: "a test row's testExecution contradicts its evidence", identity: true }; continue;
    }
    rows.push({ kind: "test", at, taskId: row.taskId, commit: row.data.commit, attempt: row.data.attempt, engagement: engagement(row.taskId),
      approvalLine: approvals.get(row.taskId)?.line, data: row.data, exec });
  }
  return soft ? { ok: false, ...soft } : { ok: true, rows, approvals };
}
/** The strict accounting read keeps physical positions for approval and refusal bindings. */
export function readTestHistory(path: string): ReturnType<typeof readAccountingJournal> {
  return readAccountingJournal(path);
}
/** `unprovable` with `identity: true`: only the history is unreadable — no reuse answers, the test measures.
 * With `identity: false` a subject is unreadable, so nothing can be measured on it: park infra. */
export type FreshForce = { kind: "none" } | { kind: "pending"; attempt: number; funded?: true } | { kind: "unprovable"; reason: string; identity: boolean };
/** Row 337 (D-2181 D3): whether the subject's fresh test force is still owed, folded over the task's WHOLE history
 * in journal order — never the latest round, a boolean in memory or an approval. Only an owned FULL execution on the
 * same subject journaled after the force, in a later engagement or at an attempt no earlier than every force it answers
 * (`reaches`), consumes it (whatever its verdict); duplicate force rows are one obligation. A funded force also
 * needs the same effective approval and tree on its consumer. A superseding approval has its own budget. */
export function pendingFreshForce(events: readonly JournalEvent[], runId: string, taskId: string, subject: unknown, unreadable = 0, witnessed?: CandidateTestEvidence): FreshForce {
  if (typeof subject !== "string" || !subject) return { kind: "unprovable", reason: "the gate subject is unreadable", identity: false };
  const history = resolveTestHistory(events, runId, witnessed);
  if (!history.ok && !history.identity) return { kind: "unprovable", reason: history.reason, identity: false };
  if (unreadable > 0) return { kind: "unprovable", reason: `${unreadable} unreadable journal line(s) could hide a force or its consumer`, identity: true };
  if (!history.ok) return { kind: "unprovable", reason: history.reason, identity: true };
  let owed: ResolvedForce | undefined;
  let funded: ResolvedForce | undefined;
  const approvalLine = history.approvals.get(taskId)?.line;
  for (const r of history.rows) {
    if (r.taskId !== taskId || r.commit !== subject) continue;
    if (r.kind === "force") {
      if (!r.funding) owed = owed && !reaches(r, owed) ? owed : r;
      else if (r.funding.approvalLine === approvalLine) funded = funded && !reaches(r, funded) ? funded : r;
    } else {
      if (owed && answersForce(r, owed)) owed = undefined;
      if (funded && answersForce(r, funded)) funded = undefined;
    }
  }
  if (funded) return { kind: "pending", attempt: Math.max(funded.attempt, owed?.attempt ?? 0), funded: true };
  return owed === undefined ? { kind: "none" } : { kind: "pending", attempt: owed.attempt };
}
/** Row 337 (D-2181 D4, D-2184 add.46): a reused row's source is its OWN stamped `originAttempt`, read from that field
 * alone — no receipt it carries, no neighbouring row and no unprovable history can name, veto or erase it. */
const stampedOrigin = (d: Record<string, unknown>): number | undefined =>
  AttemptNo.safeParse(d.originAttempt).success ? d.originAttempt as number : undefined;
/** The test gate-result row at `at`'s data, read leniently (for its reuse flags and stamp only). */
const testRowData = (e: unknown): Record<string, unknown> | undefined =>
  isRecord(e) && e.event === "gate-result" && isRecord(e.data) && e.data.gate === "test" ? e.data : undefined;
/** Row 337 (D-2181 D3 D4, D-2184 add.46): the source a journal replay of the test row at journal index `at` carries
 * unchanged — a reused row lends its own stamped `originAttempt` or none, an owned execution (full or selected screen
 * alike) lends its own attempt, and a copy, an unexecuted row or an unprovable history lends none. Ownership decides
 * only whether the lender EXECUTED; no receipt join ever names, vetoes or replaces a source. */
export function replaySource(events: readonly JournalEvent[], runId: string, at: number, witnessed?: CandidateTestEvidence): number | undefined {
  const data = testRowData(events[at]);
  if (data && !keyedTest(data) && witnessed?.(data) === undefined && reuseFlagged(data)) return stampedOrigin(data);
  const history = resolveTestHistory(events, runId, witnessed);
  const lender = history.ok ? history.rows.find((r): r is ResolvedTest => r.kind === "test" && r.at === at) : undefined;
  return lender?.exec === "full" || lender?.exec === "partial" ? lender.attempt : undefined;
}
/** Row 337 (D-2181 D4): what a test red row PROVES about its own execution, for park wording. */
export type TestRedEvidence =
  | { kind: "fresh"; interrupted: boolean; funded?: true }
  | { kind: "executed" | "screen" | "unproved"; interrupted: boolean }
  | { kind: "reused"; source: number | undefined; interrupted: boolean };
/** Row 337 (D-2181 D4): the subject's latest test red. A reuse names its own stamped originAttempt, else unknown,
 * whatever any receipt or other row says (D-2184 add.46: the closed source rule — never a journal receipt join).
 * Execution is classified from the strict resolver — fresh only for an owned full execution after the subject's
 * force; an unprovable history, an unexecuted row or a copy proves nothing. Never details prose, timing, a
 * phase-start, an approval or a force row. */
export function testRedEvidence(events: readonly JournalEvent[], runId: string, taskId: string, subject: string, unreadable = 0, witnessed?: CandidateTestEvidence): TestRedEvidence {
  let at = events.length - 1;
  for (; at >= 0; at--) {
    const d = testRowData(events[at]);
    if (d && events[at]!.taskId === taskId && d.commit === subject && d.pass === false && d.skipped !== true) break;
  }
  if (at < 0) return { kind: "unproved", interrupted: false };
  const data = events[at]!.data;
  const interrupted = isInterruptedResult({ pass: false, meta: data });
  if (!keyedTest(data) && witnessed?.(data) === undefined && reuseFlagged(data)) {
    return { kind: "reused", source: stampedOrigin(data), interrupted };
  }
  // a dropped line could hide a force, a contradicting receipt or the consumer: never executed, fresh or screen
  if (unreadable > 0) return { kind: "unproved", interrupted: false };
  const history = resolveTestHistory(events, runId, witnessed);
  const row = history.ok ? history.rows.find((r): r is ResolvedTest => r.kind === "test" && r.at === at) : undefined;
  if (!history.ok || !row) return { kind: "unproved", interrupted: false };
  // fresh only for a red executed AFTER the subject's force: an older attempt journaled late never is
  if (row.exec === "full") {
    const forces = history.rows.filter((r): r is ResolvedForce => r.kind === "force" && r.at < at && r.taskId === taskId && r.commit === subject);
    const funded = forces.some((f) => f.funding && answersForce(row, f)
      && !history.rows.some((earlier) => earlier.kind === "test" && earlier.at < at && answersForce(earlier, f)));
    if (funded) return { kind: "fresh", interrupted, funded: true };
    const automatic = forces.filter((f) => !f.funding);
    return { kind: automatic.length > 0 && automatic.every((f) => answersForce(row, f)) ? "fresh" : "executed", interrupted };
  }
  // a partial run is worded a screen only from selection evidence; any other not-full shape proves nothing
  const screen = row.exec === "partial" && (Array.isArray(row.data.selectedTests)
    || (isRecord(row.data.selectionDecision) && row.data.selectionDecision.scope === "selected"));
  return { kind: screen ? "screen" : "unproved", interrupted };
}
/** Row 337 (D-2181 D4): the closed park wording table over that evidence. `outside` is the red's proven
 * attribution wholly outside files[]; the fresh sentence is the existing outside-scope reason, byte-for-byte. */
export function testRedWording(evidence: TestRedEvidence, outside: boolean): string {
  const tail = outside ? " only in files outside files[] — no repair can reach them" : " (not attributed wholly outside files[])";
  if (evidence.kind === "reused") {
    const source = evidence.source === undefined ? "reused verdict; source attempt unknown" : `reused attempt ${evidence.source}'s verdict`;
    return evidence.interrupted ? `test: ${source}; interrupted, inconclusive and not re-executed`
      : `test: ${source}; not re-executed — its recorded red failed${tail}`;
  }
  if (evidence.kind === "unproved") return "test: the red's execution and attribution are unproved (no started full-suite invocation or reuse source is recorded)";
  if (evidence.kind === "screen") return evidence.interrupted
    ? "test: an executed selected-test screen was interrupted — inconclusive infrastructure, not a worker defect; no full run of this subject was journaled"
    : "test: an executed selected-test screen failed; no full run of this subject was journaled";
  if (evidence.interrupted) return "test: an executed full test run was interrupted — inconclusive infrastructure, not a worker defect";
  if (evidence.kind === "fresh" && outside) return `test: a fresh re-execution of the unchanged subject failed again${tail}`;
  return `test: an executed full test run failed${tail}`;
}
type OutsideScopeSubject = { commit: string; tree?: string; gated?: string; attempt?: number };
const matchesOutsideScopeSubject = (data: Record<string, unknown>, { commit, tree }: OutsideScopeSubject): boolean =>
  data.commit === commit || (named(tree) && data.tree === tree);

export function outsideScopeRed(t: Task, taskId: string, data: Record<string, unknown>, commit: string, tree?: string,
  witnessed?: CandidateTestEvidence, authorization?: OutsideScopeSubject): boolean {
  const candidate = witnessed?.(data);
  if (candidate === false || candidate === undefined && keyedTest(data)) return false;
  if (candidate) {
    if (data.commit !== commit || tree !== undefined && data.tree !== tree
      || authorization?.gated !== undefined && data.subjectHead !== authorization.gated
      || authorization?.attempt !== undefined && data.attempt !== authorization.attempt) return false;
    // The execution binds H and the authorized task tree separately from the tree measured on S.
    return attributedOutsideScopeRed(t, taskId, { ...data, disposition: "behavioral" }, commit);
  }
  return named(data.commit) && matchesOutsideScopeSubject(data, { commit, tree })
    && attributedOutsideScopeRed(t, taskId, data, data.commit);
}
const testRedsOnSubject = (rows: readonly JournalEvent[], subject: OutsideScopeSubject) => rows.filter((e) =>
  e.event === "gate-result" && e.data.gate === "test" && e.data.pass === false && e.data.skipped !== true
  && matchesOutsideScopeSubject(e.data, subject));
const storeRefusedTestRed = (data: Record<string, unknown>): boolean =>
  data.gate === "test" && data.pass === false && data.notReusable !== undefined;

/** Row 587 (b), D-2187 add.670: the first worker-backed battery under the effective approval. The recheck
 * battery itself never qualifies. A recorded force survives a restart, and neither a regate nor another
 * dispatch under the same decision can issue a second one. */
function fundedRefreshApproval(events: JournalEvent[], taskId: string, recoveringPendingTest: boolean): { approval: string; approvalLine: number } | undefined {
  const own = workerRoutingEvents(effectiveEvents(events), taskId);
  const at = own.map((e) => e.event).lastIndexOf("task-approved");
  const decision = own[at];
  if (!decision || !fundsTestRefresh(decision.data)) return undefined;
  const since = own.slice(at + 1);
  const launch = since.findIndex((e) => e.event === "worker-launch");
  if (launch < 0 || (decision.data.release === RECHECK_RELEASE
    && !since.slice(0, launch).some((e) => e.event === RECHECK_ENACTMENT && e.data.pass === false))) return undefined;
  const approvalLine = physicalLine(events, events.indexOf(decision));
  const afterLaunch = since.slice(launch + 1);
  if (afterLaunch.some((e) => e.event === "gate-fresh-forced" && e.data.reason === FUNDED_TEST_RED
    && e.data.approvalLine === approvalLine && e.data.approval === decision.ts)) return undefined;
  const isBattery = (e: JournalEvent) => e.event === "phase-start" && e.data.phase === "gates";
  const round = afterLaunch.findIndex(isBattery);
  // Recovery can reach the first round's test admission after a crash before its marker.
  if (round >= 0 && (!recoveringPendingTest || afterLaunch.slice(round + 1).some((e) =>
    RECHECK_SETTLED.has(e.event) || e.event === "tip-moved"
    || ((e.event === "gate-result" || e.event === "phase-start") && e.data.gate === "test")))) return undefined;
  return { approval: decision.ts, approvalLine };
}
/** C: every test red a round journaled on the subject or its tree is an out-of-scope red (none means none). */
const allOutsideScopeReds = (t: Task, rows: readonly JournalEvent[], subject: OutsideScopeSubject, witnessed?: CandidateTestEvidence): boolean => {
  const reds = testRedsOnSubject(rows, subject);
  return reds.length > 0 && reds.every((e) => outsideScopeRed(t, e.taskId ?? t.id, e.data, subject.commit, subject.tree, witnessed, subject));
};
const outsideScopeForceOn = (t: Task, e: JournalEvent, subject: OutsideScopeSubject): boolean =>
  e.taskId === t.id && e.event === "gate-fresh-forced" && e.data.reason === OUTSIDE_SCOPE_RED
  && matchesOutsideScopeSubject(e.data, subject);
/** Row 486: a cached outside-scope red buys one re-execution per subject or tree, even after an empty commit. */
export const owesOutsideScopeRefresh = (t: Task, priorRows: readonly JournalEvent[], history: readonly JournalEvent[], subject: OutsideScopeSubject): boolean =>
  allOutsideScopeReds(t, priorRows, subject) && !history.some((e) => outsideScopeForceOn(t, e, subject));
/** The failing files a red attributes to itself: the runner's own list, else its FAIL headlines. */
const attributedFailingFiles = (g: GateResult): string[] => [...new Set(
  Array.isArray(g.meta?.failingFiles) && g.meta.failingFiles.length
    ? g.meta.failingFiles.filter((f): f is string => typeof f === "string")
    : [...readableExcerpt(g.details).matchAll(ATTRIBUTED_FILE_RE)].map((m) => m[1]!.replace(/^\.\//, "")),
)].sort();

/** Find the measurement a red copied. Receipts identify executions even across rechecks in the same
 * attempt. For older journal replays, walk the lender attempts backwards from the copy. A copy is
 * never the source of telemetry, and an unmatched identity never falls back to another execution. */
function originalTestRed(rows: JournalEvent[], origin: { runId: string; taskId: string; subject: string; attempt?: unknown },
  fingerprint: string, invocation?: string, before = rows.length) {
  let lender = origin.attempt;
  for (let i = before - 1; i >= 0; i--) {
    const { event, taskId: owner, data } = rows[i]!;
    if (event !== "gate-result" || owner !== origin.taskId || data.commit !== origin.subject || data.gate !== "test"
      || data.pass !== false || data.skipped === true) continue;
    const receipt = receiptOrigin(data);
    if (invocation ? receipt !== invocation : lender !== undefined && data.attempt !== lender) continue;
    if (normalizeGateFailure(String(data.details ?? "")) !== fingerprint) continue;
    if (!reuseFlagged(data)) return { data, observation: receipt ?? `journal:${origin.runId}:${physicalLine(rows, i)}` };
    invocation ??= receipt;
    lender = data.replayedFromAttempt ?? stampedOrigin(data);
    if (!invocation && lender === undefined) return undefined;
  }
  return undefined;
}

/** Row 620: more failing files than this are no short run, and an interruption that broke so many is the likelier cause. */
const MAX_FILES_ALONE = 20;
const metaFiles = (v: unknown): string[] | undefined => Array.isArray(v) ? v.filter((f): f is string => typeof f === "string") : undefined;
/** D-607: the files a rerun OBSERVABLY ran — the runner's manifest, the only complete selection
 * evidence. Never the requested selection, and never the per-file lines a runner printed: a runner that
 * ignores file arguments and reports only its failures looks isolated while it ran the whole suite.
 * Undefined without a manifest, and the rerun is then ambiguous. */
const observedSelection = (g: GateResult): string[] | undefined => {
  const ran = metaFiles(g.meta?.manifest);
  return ran?.length ? [...new Set(ran)].sort() : undefined;
};
/** D-607: on the manifest path only the reporter's own attribution counts — a `FAIL path` line inside
 * captured stdout is text, not attribution. Headline lexing is for runners without a reporter. */
const rerunFailingFiles = (g: GateResult): string[] =>
  metaFiles(g.meta?.manifest) ? [...new Set(metaFiles(g.meta?.failingFiles) ?? [])].sort() : attributedFailingFiles(g);
/** Row 620: every file of the rerun ran to its end, and each test that failed in it failed in `red` too, with the very same message
 * at the same place. What the report had to cut is not known to be the same. A file run by itself can also fail in a way of its own, for example when it needs what another file sets up. */
const sameFailures = (red: GateResult, rerun: GateResult): boolean => {
  const said = ({ meta }: GateResult) => (Array.isArray(meta?.failureEvidence) ? meta.failureEvidence as unknown[] : [])
    .map((item) => isRecord(item) && typeof item.test === "string" && item.unavailable !== true && item.truncated !== true ? { test: item.test, whole: JSON.stringify([item.test, item.text]) } : undefined);
  const before = said(red).map((item) => item?.whole), lines = metaFiles(red.meta?.failingTests) ?? [];
  const again = said(rerun);
  return rerun.meta?.completeReport === true && again.length > 0 && again.every((item) => item && before.includes(item.whole))
    && (metaFiles(rerun.meta?.failingTests) ?? []).every((line) => lines.includes(line) && again.some((item) => line.startsWith(`FAIL ${item!.test}`)));
};
/** OBS-1106 residual, D-607: what ONE isolated rerun of a timeout-shaped red's attributed `files` says about that
 * red. Lifted unchanged out of adjudicateInfraShapedRed (queue row 102) so its closed outcome table runs on this
 * function in-process. Pure: it reads only its arguments; the caller classifies the rerun first. */
export function reobservationOutcome(files: readonly string[], rerun: GateResult): { outcome: "reproduced" | "passed" | "ambiguous"; selection: string[] | undefined } {
  // Reproduced only by failure evidence the rerun ATTRIBUTES to one of exactly these files, from an
  // OBSERVED selection that was exactly these files (D-607): a path merely printed in output, a
  // positional filter that also collected another file, or a runner that ignored the file
  // arguments and reported no manifest of its selection, says nothing about the original red.
  const failing = rerunFailingFiles(rerun);
  const selection = observedSelection(rerun);
  const isolated = selection !== undefined && selection.length === files.length
    && files.every((file) => selection!.includes(file)) && failing.every((file) => files.includes(file));
  const outcome = rerun.pass ? "passed" : isolated && !isInfraResult(rerun) && failing.length ? "reproduced" : "ambiguous";
  return { outcome, selection };
}

// v1.85 T3: the gates whose failure IS a deterministic measurement — a machine re-ran a command over a
// tree and printed the same bytes. Those are the failures the fingerprint cap governs (the ruling names
// it a "deterministic-gate" cap): a third identical answer to a question already answered twice is the
// ~663m-across-5-runs loop, whatever rung the ladder happens to stand on. An LLM verdict is a different
// object — two reviewers, or a judge asked twice, can restate one another without the question being
// closed — and each already carries a tighter bound of its own: REVIEW_ROUND_CAP parks review at the
// OPERATOR in two rounds, and a judge verdict rides the ladder and the attempt cap. The boundary is a
// property of the GATE, never of the ladder rung or of the move that would follow the failure.
const DETERMINISTIC_GATES = new Set<string>(["build", "test", "lint", "evidence", "scope"]);
const isDeterministicFailure = (g: GateResult) =>
  DETERMINISTIC_GATES.has(g.gate) || (g.gate === "acceptance" && isOracleFailure(g));

/**
 * A recorded unmet criterion with cited paths gives a judged red a repairable subject.
 * A parsed but inconsistent verdict has no judgment and cannot fund a repair.
 */
function isJudgedAcceptanceFailure(g: GateResult): boolean {
  const judgment = g.meta?.judgment;
  if (g.gate !== "acceptance" || g.meta?.unparseable === true || !judgment || typeof judgment !== "object") return false;
  const criteria = (judgment as { criteria?: unknown }).criteria;
  return Array.isArray(criteria) && criteria.some((c) => c?.met === false && Array.isArray(c.paths)
    && c.paths.some((path: unknown) => typeof path === "string" && path.trim().length > 0));
}

/** Keep review alongside acceptance, but preserve the serial battery for other failures. */
function repairBatteryFor(failing: GateResult[]): GateResult[] {
  return failing.some((g) => g.gate !== "review" && g.gate !== "acceptance")
    ? failing.filter((g) => g.gate !== "review") : failing;
}

const repairContractFor = (battery: GateResult[]): "class" | "instance" =>
  battery.some((g) => g.gate === "review" || isJudgedAcceptanceFailure(g)) ? "class" : "instance";

/**
 * Review-only, test/lint-only, acceptance-only, or exactly acceptance plus review.
 * Unparseable verdicts and diff-cap trips are excluded exactly as they are from the review-fix retry —
 * neither names anything a worker can fix.
 */
function narrowRepairBattery(failing: GateResult[]): boolean {
  if (failing.length === 2) return failing.some((g) => g.gate === "acceptance")
    && failing.some((g) => g.gate === "review") && failing.every((g) => narrowRepairBattery([g]));
  if (failing.length !== 1) return false;
  const g = failing[0]!;
  if (g.gate === "review") return g.meta?.unparseable !== true && !isDiffCapPark(g);
  if (g.gate === "test" || g.gate === "lint") return true;
  if (g.gate === "acceptance") return (isOracleFailure(g) || isJudgedAcceptanceFailure(g)) && g.meta?.unparseable !== true;
  return false;
}

/** Test commands and the manifest reporter can both return without a usable verdict. */
function inconclusiveTestRed(g: GateResult): boolean {
  const meta = g.meta ?? {};
  return g.gate === "test" && (meta.unreadable === true || meta.capacityMismatch === true || meta.unparseable === true
    || meta.missingReport === true || meta.missingCertificate === true || meta.staleNonce !== undefined
    || meta.duplicateFile !== undefined || meta.duplicateCompletion !== undefined || meta.unattributedCompletion !== undefined
    || meta.certificateExit !== undefined || meta.unexpectedLifecycleFile !== undefined || meta.noExecutedModules === true);
}

// Row 584 (D-2187 add.670), NOTES: ON-RED, enactment. The earlier settlement branches handle
// the typed non-fundable results and the one cap exception. Only these remaining reds fund work.
function unfundableRecheckRed(g: GateResult, testCommand: string | undefined, worktree: string): string | undefined {
  switch (g.gate) {
    case "build":
    case "lint":
    case "evidence":
    case "scope": // settlement already removed authoring scope reds
      return undefined;
    case "acceptance":
      return isOracleFailure(g) || isJudgedAcceptanceFailure(g) ? undefined : "acceptance without a delivered verdict";
    case "review": {
      const meta = g.meta ?? {};
      // The funding table reads the verdict. Reviewer identity is used to attribute its findings.
      // A delivered verdict can also fail its closure contract.
      return g.pass === false && (reviewHasVerdict(meta) || meta.closureInvalid === true)
        ? undefined : "review with no verdict";
    }
    case "test": {
      if (inconclusiveTestRed(g)) return "inconclusive test result";
      if (failureDisposition(g) === "behavioral") return undefined;
      const receipt = g.evidenceReceipt ?? g.meta?.evidenceReceipt;
      const termination = isRecord(receipt) && isRecord(receipt.subject) && receipt.subject.gate === "test" ? receipt.termination : undefined;
      const classification = g.meta?.classification;
      // A normal scripted nonzero exit proves an ordinary test red even without a classifier stamp.
      if (classification === undefined && isRecord(termination) && termination.kind === "exit" && termination.signal === null
        && typeof termination.exitCode === "number" && Number.isInteger(termination.exitCode) && termination.exitCode > 0
        && termination.exitCode !== 127 // the baseline reader treats a missing runner as unreadable
        && testCommand !== undefined && !isVitestTestCommand(testCommand, worktree)) return undefined;
      return typeof classification === "string" ? `unknown test red class ${JSON.stringify(classification)}` : "unknown test red class";
    }
    default:
      return `unknown red class ${JSON.stringify(g.gate)}`;
  }
}

type OnRedDenial = { kind: "denied"; class: string };
const onRedDenial = (redClass: string): { onRedDisposition: OnRedDenial } => ({ onRedDisposition: { kind: "denied", class: redClass } });

/** The battery stays open after its enactment row until a decision, park or funding settles it. */
function recheckRepairRound(events: JournalEvent[], taskId: string): "repair" | "legacy" | "spent-cap-repair" | undefined {
  const own = workerRoutingEvents(effectiveEvents(events), taskId);
  const at = own.map((e) => e.event).lastIndexOf("task-approved");
  const decision = own[at];
  if (decision?.data.release !== RECHECK_RELEASE || decision.data.onRed === "park") return undefined;
  const since = own.slice(at + 1);
  const battery = since.findIndex((e) => e.event === RECHECK_ENACTMENT);
  if (battery < 0 || since.some((e) => e.event === "task-human" || e.event === "task-done" || e.event === "task-failed")) return undefined;
  if (!since.slice(battery + 1).some((e) => RECHECK_SETTLED.has(e.event))) return decision.data.onRed === "repair" ? "repair" : "legacy";
  const capRepair = since.filter((e) => e.event === "repair-attempt").at(-1)?.data.capRepair;
  if (decision.data.onRed === "repair" && isRecord(capRepair) && capRepair.approval === decision.ts
    && capRepair.approvalLine === physicalLine(events, events.indexOf(decision))) return "spent-cap-repair";
  return undefined;
}

/**
 * Row 584 (D-2187 add.670): what a cap trip under the effective approval may do. Only a recheck approval that recorded
 * onRed repair EXPLICITLY (park and an absent legacy value never fund), bound to the park (or failure) whose subject is
 * the one its battery measured, can fund — once, keyed to the approval's physical line and timestamp: `fund` while
 * that approval's battery on this subject is unsettled, `resume` while its funded repair is still owed, and nothing
 * once its worker has returned a result (the repair's round parks) or when the battery ran on another subject.
 */
function capRepairFunding(events: JournalEvent[], taskId: string, subject: string): { kind: "fund"; approval: JournalEvent; line: number; parkGate: unknown } | { kind: "resume" } | undefined {
  const own = effectiveEvents(events).filter((e) => e.taskId === taskId);
  const at = own.map((e) => e.event).lastIndexOf("task-approved");
  const decision = own[at];
  if (decision?.data.release !== RECHECK_RELEASE || decision.data.onRed !== "repair") return undefined;
  const line = physicalLine(events, events.indexOf(decision));
  const since = own.slice(at + 1);
  const funded = since.findIndex((e) => e.event === "repair-attempt" && isRecord(e.data.capRepair)
    && e.data.capRepair.approvalLine === line && e.data.capRepair.approval === decision.ts);
  if (funded >= 0) return pendingRepairFunding(events, taskId)?.row === since[funded] ? { kind: "resume" } : undefined;
  const battery = since.findIndex((e) => e.event === RECHECK_ENACTMENT && e.data.commit === subject);
  if (battery < 0 || since.slice(battery).some((e) => RECHECK_SETTLED.has(e.event))) return undefined;
  // the parked subject: the newest gate row the bound park (or failure) closed over
  const bound = recordedBinding(decision.data.park ?? decision.data.failure);
  const parkAt = bound === undefined ? -1 : events.findIndex((e, i) => e.taskId === taskId && (e.event === "task-human" || e.event === "task-failed")
    && e.ts === bound.ts && physicalLine(events, i) === bound.line);
  const parked = events.slice(0, Math.max(parkAt, 0)).filter((e) => e.taskId === taskId && e.event === "gate-result" && typeof e.data.commit === "string").at(-1);
  if (parkAt < 0 || parked?.data.commit !== subject) return undefined;
  return { kind: "fund", approval: decision, line, parkGate: events[parkAt]!.data.failedGate };
}

/** Only the approval that actually funded the current repair can be withdrawn. */
function recheckFunds(events: JournalEvent[], decision: JournalEvent | undefined, funded: JournalEvent | undefined): boolean {
  if (decision?.data.release !== RECHECK_RELEASE || !funded || funded.event !== "repair-attempt") return false;
  return repairApprovalLine(events, events.indexOf(funded)) === physicalLine(events, events.indexOf(decision));
}

// OBS-1182: re-seating copies the channel's identity AND its launch effort — the four-field copy
// this replaced silently reverted a climbed or pinned seat to the CLI's default effort.
const seatAssignment = (c: Assignment): Assignment => ({
  adapter: c.adapter, model: c.model, channel: c.channel, tier: c.tier,
  ...(c.effort ? { effort: c.effort } : {}),
});

// v2.0 T2 (OBS-554): the measurement keys run-gates stamps on a GateResult, lifted verbatim onto the
// gate row. One list, one lift — both onGate sites record through the same helper.
const GATE_TELEMETRY_KEYS = ["durationMs", "load1Start", "load1End", "load1Max", "load1Mean", "selectedDurationMs", "fullDurationMs", "invocations"] as const;

const gateMeasurement = (meta: Record<string, unknown> = {}): Record<string, unknown> =>
  Object.fromEntries(GATE_TELEMETRY_KEYS.filter((k) => meta[k] !== undefined).map((k) => [k, meta[k]]));

/** When the funded execution confirms the recheck's red on the same tree, the worker-backed
 * measurement takes its place in the fingerprint budget. The recheck authorized the dispatch, and
 * counting both would spend a ladder rung merely for taking the measurement owed by that decision. */
function confirmedRecheckRed(events: JournalEvent[], runId: string, taskId: string, fingerprint: string,
  witnessed?: CandidateTestEvidence): JournalEvent | undefined {
  if (!events.some((e) => e.taskId === taskId && e.event === "gate-fresh-forced" && e.data.reason === FUNDED_TEST_RED)) return undefined;
  const own = effectiveEvents(events).filter((e) => e.taskId === taskId);
  const at = own.map((e) => e.event).lastIndexOf("task-approved");
  const approval = own[at];
  if (approval?.data.release !== RECHECK_RELEASE || approval.data.onRed !== "repair") return undefined;
  const battery = own.slice(at + 1).find((e) => e.event === RECHECK_ENACTMENT && e.data.pass === false);
  if (!battery) return undefined;
  const history = resolveTestHistory(events, runId, witnessed);
  if (!history.ok) return undefined;
  const approvalLine = physicalLine(events, events.indexOf(approval));
  const force = history.rows.find((r): r is ResolvedForce =>
    r.kind === "force" && r.taskId === taskId && r.funding?.approvalLine === approvalLine);
  if (!force) return undefined;
  const confirmation = history.rows.find((r): r is ResolvedTest => r.kind === "test" && answersForce(r, force));
  const matches = (d: Record<string, unknown>) => d.pass === false && d.tree === force.funding?.tree
    && typeof d.details === "string" && normalizeGateFailure(d.details) === fingerprint;
  if (!confirmation || !matches(confirmation.data) || isInterruptedResult({ pass: false, meta: confirmation.data })) return undefined;
  const batteryAt = events.indexOf(battery);
  const original = history.rows.filter((r): r is ResolvedTest => r.kind === "test" && r.taskId === taskId
    && r.approvalLine === approvalLine && r.at < batteryAt && r.commit === battery.data.commit
    && r.exec === "full" && r.data.replayMeasurement !== true && matches(r.data)).at(-1);
  return original === undefined ? undefined : events[original.at];
}

/** Row 337 (D-2181 D2): interrupted reds never enter the fingerprint budget. Keep the origin of a
 * confirmed recheck red available to the count's reuse fold, while excluding its occurrence. */
function conclusiveGateFailures(events: JournalEvent[], runId: string, taskId: string, gate: string, normalized: string,
  witnessed?: CandidateTestEvidence): number {
  const confirmed = gate === "test" ? confirmedRecheckRed(events, runId, taskId, normalized, witnessed) : undefined;
  return identicalGateFailures(events
    .filter(({ event, data }) => event !== "gate-result" || (!isInterruptedResult({ pass: data.pass, meta: data })
      && (data.gate !== "test" || witnessed?.(data) !== false && (!keyedTest(data) || witnessed?.(data) === true))))
    .map((e) => e === confirmed ? { ...e, data: { ...e.data, replayMeasurement: true } } : e), taskId, gate, normalized);
}

/** A replayed candidate red names its source attempt only: the invocation's nonce and receipts stay with the row that ran it. */
function lendableRow(data: Record<string, unknown>): Record<string, unknown> {
  if (!keyedTest(data)) return data;
  const own = new Set(["nonce", "evidenceReceipt", "evidenceReceipts", "executionKey", "joinKey", "closeKey", "jobKey", "engagementKey", "meta"]);
  return Object.fromEntries(Object.entries(data).filter(([key]) => !own.has(key)));
}

/** Restore the recorded result, including its own infra policy across engine upgrades (row 557).
 * An interrupted disposition outranks a contradicting pass (row 337, D-2181 D2). */
export function restoreGateRow(data: Record<string, unknown>): GateResult {
  const restored: GateResult = { gate: data.gate as GateName, pass: data.pass === true && !isInterruptedResult({ pass: data.pass, meta: data }),
    details: String(data.details ?? ""),
    ...gateInfraStamp(data.infraStructured),
    ...restoredCapacityStamp(data),
    meta: Object.fromEntries(Object.entries(data).filter(([key]) =>
      !(GATE_TELEMETRY_KEYS as readonly string[]).includes(key) && key !== "capacity" && key !== "capacityStamp" && key !== "infraStructured")) };
  classifyInfraResult(restored);
  return restored;
}

function restoredCapacityStamp(data: Record<string, unknown>): Pick<GateResult, "capacityStamp" | "capacity"> {
  if (!Object.hasOwn(data, "capacityStamp")) return {};
  const capacity = readGateCapacity(data);
  return { capacityStamp: data.capacityStamp as GateResult["capacityStamp"], ...(capacity.state === "present" ? { capacity: capacity.capacity } : {}) };
}

/**
 * T4 (OBS-265): the journal with the review objections a round did NOT hinge on removed. Judge and
 * review are now launched together, so a round can journal a failed review that the serial walk would
 * never have asked for — it returned at the judge. Those verdicts stay on the record (they are real,
 * and the retry brief carries them), but they must not spend the OPERATOR-facing review round budget:
 * otherwise concurrency alone parks a task rounds early for objections the old pipeline never bought.
 * A round is the gate-result span opened by each `gates` phase-start, per task.
 */
export function decisiveReviewRounds(events: JournalEvent[]): JournalEvent[] {
  const open = new Map<string, JournalEvent[]>();
  const spent = new Set<JournalEvent>();
  const close = (taskId: string) => {
    const round = open.get(taskId) ?? [];
    const acceptance = round.find((e) => e.data.gate === "acceptance" && e.data.cause === ADJUDICATOR_INDEPENDENCE_CAUSE);
    const blocked = round.some((e) => e.data.gate !== "review" && e.data.pass === false && e !== acceptance);
    for (const e of round) {
      if (e.data.gate !== "review" || e.data.pass !== false) continue;
      // Queue row 626 D1–D3: only the material sibling spends a review round beside A3.
      if (blocked || (acceptance && !adjudicatorParkHasMaterialReview(acceptance.data, e.data))) spent.add(e);
    }
    open.delete(taskId);
  };
  for (const e of events) {
    if (!e.taskId) continue;
    if (e.event === "phase-start" && e.data.phase === "gates") close(e.taskId);
    else if (e.event === "gate-result") open.set(e.taskId, [...(open.get(e.taskId) ?? []), e]);
  }
  for (const taskId of open.keys()) close(taskId); // Map iteration tolerates deleting the current key
  return events.filter((e) => !spent.has(e));
}

const reviewHasVerdict = (data: Record<string, unknown>): boolean =>
  data.skipped !== true && data.infra !== true && data.unparseable !== true
  && data.noVerdict !== true && data.cause === undefined;

const deliveredReview = (data: Record<string, unknown>): boolean => named(data.reviewer) && reviewHasVerdict(data);

const semanticGates = ["acceptance", "review"] as const;
type SemanticGate = typeof semanticGates[number];
const isSemanticGate = (gate: unknown): gate is SemanticGate => gate === "acceptance" || gate === "review";

// RF-1: only this task's review dispatches hold its floor, including a no-verdict note that
// survived a crash before the retry. The recorded tier still counts if the seat left the pool.
function taskReviewers(events: JournalEvent[], taskId: string, omitCandidate = false) {
  let rows = events.filter(e => e.taskId === taskId && typeof e.data.reviewer === "string"
    && ((e.event === "gate-result" && e.data.gate === "review") || e.event === "review-no-verdict"));
  if (omitCandidate) {
    // Compare with the floor independent of the candidate's own seat. Copies never seated a
    // reviewer. Keep every other dispatch, even a later no-verdict from the very same seat.
    rows = rows.filter(e => e.data.reused !== true && e.data.replayedFromAttempt === undefined);
    const candidate = rows.map(e => e.event).lastIndexOf("gate-result");
    if (candidate >= 0) rows.splice(candidate, 1);
  }
  return rows.map(e => ({ reviewer: e.data.reviewer as string, tier: e.data.reviewerTier }));
}

function semanticInputs(task: RuledTask, ctx: Pick<GateContext,
  "author" | "authorChannels" | "carriedAuthors" | "cfg" | "commands" | "channels" |
  "carriedFindings" | "reviewClosure" | "excludeReviewers">, events: JournalEvent[]) {
  const authors = [...new Set(ctx.carriedAuthors?.length ? ctx.carriedAuthors : [channelKey(ctx.author)])].sort();
  const common = { authors, title: task.title, goal: task.goal, acceptance: task.acceptance,
    files: task.files, outOfScope: task.outOfScope, diffCap: ctx.cfg.gates.diffCap,
    allow: ctx.cfg.routing.allow, deniedAdapters: ctx.cfg.routing.deny?.adapters, deniedModels: ctx.cfg.routing.deny?.models };
  const digest = (inputs: object) => createHash("sha256").update(canonicalJson({ ...common, ...inputs })).digest("hex");
  const authorFacts = ctx.authorChannels?.filter((c) => authors.includes(channelKey(c)))
    .map((c) => ({ key: channelKey(c), vendor: c.vendor, identity: c.identity })).sort((a, b) => a.key.localeCompare(b.key));
  const acceptance = digest({ judge: ctx.cfg.judge, testCommand: ctx.commands.test,
    judgeDeny: ctx.cfg.routing.deny?.judge, authorFacts });
  const reviewKey = (findings: readonly StructuredFinding[], closure?: ReviewClosure) => digest({
    policy: ctx.cfg.review, author: ctx.author.adapter, complexity: task.complexity, rulings: task.rulings,
    findings, closure, reviewDeny: ctx.cfg.routing.deny?.review, authorFacts,
  });
  const review = reviewKey(ctx.carriedFindings ?? [], ctx.reviewClosure);
  return {
    acceptance, review,
    floorWithoutCandidate() {
      const prior = [...taskReviewers(events, task.id, true), ...(ctx.excludeReviewers ?? [])];
      return gateReviewerFloor(task, ctx.cfg, ctx.author, ctx.channels, prior).floor;
    },
    verdictKey(result: GateResult) {
      if (result.gate === "acceptance") return acceptance;
      if (!result.pass || !result.meta || !deliveredReview(result.meta)) return review;
      // A delivered green answers the funded closure. Fold exactly its contribution to findings
      // over the history it reviewed, so an unrelated finding on a later round still misses.
      const data = { ...result.meta, gate: "review", pass: true, findings: deferredReviewFindings(result.details) };
      return reviewKey(outstandingReviewFindings([...events, { ts: "", event: "gate-result", taskId: task.id, data }], task.id));
    },
  };
}

function reusableSemanticGreens(events: JournalEvent[], taskId: string, subject: { commit: string; base: string },
  inputs: ReturnType<typeof semanticInputs>): GateContext["reusedSemantics"] {
  const greens: NonNullable<GateContext["reusedSemantics"]> = {};
  for (const gate of semanticGates) {
    // Find the newest row BEFORE testing its identity or outcome. An approval neither supplies
    // a verdict nor erases one. A newer red, decline or unverifiable row retracts an older green.
    const index = events.map(e => e.taskId === taskId && e.event === "gate-result" && e.data.gate === gate).lastIndexOf(true);
    const row = events[index];
    if (!row || events.slice(index + 1).some(e => e.taskId === taskId &&
      ((e.event === "phase-start" && e.data.gate === gate) || (gate === "review" && e.event === "review-no-verdict")))) continue;
    const d = row.data;
    if (d.commit !== subject.commit || d.subjectBase !== subject.base || !named(d.subjectHead) || !named(d.tree)
      || d.semanticInputs !== inputs[gate] || d.pass !== true || normalizeGateOutcome(d).kind !== "passed"
      || d.skipped === true || d.verdict === "skipped" || d.partial === true || d.notReusable === true
      || d.noVerdict === true || d.unparseable === true || d.noEligibleReviewer === true || d.cause !== undefined
      || (gate === "review" && (!named(d.reviewer) || !d.reviewer.trim() || d.reviewerFloor !== inputs.floorWithoutCandidate()))
      || !Number.isSafeInteger(d.attempt) || Number(d.attempt) < 0 || !named(row.ts)) continue;
    const copied = d.reused === true || d.replayedFromAttempt !== undefined;
    const sourceHead = copied ? d.sourceHead : d.subjectHead;
    const sourceAttempt = copied ? d.sourceAttempt : d.attempt;
    const sourceTs = copied ? d.sourceTs : row.ts;
    if (!named(sourceHead) || !Number.isSafeInteger(sourceAttempt) || Number(sourceAttempt) < 0 || !named(sourceTs)) continue;
    const result = restoreGateRow(d);
    if (!result.pass || isInfraResult(result)) continue;
    const { seatDurationMs: _duration, rotationSeat: _seat, ...verdict } = result.meta ?? {};
    greens[gate] = { ...result, meta: { ...verdict, sourceHead, sourceAttempt, sourceTs } };
  }
  return greens;
}

function rerunGates(task: Task, cfg: GateContext["cfg"]): GateName[] {
  const byShape = cfg.gates.byShape?.[task.shape];
  return task.gates.filter(gate => !isSemanticGate(gate) || byShape?.[gate] !== false);
}

/** Explain the miss after the existing replay/cache decision, without lending a verdict. */
function gateRerunExplanation(events: JournalEvent[], taskId: string, subject: { commit: string; base: string },
  ctx: GateContext, inputs?: ReturnType<typeof semanticInputs>): NonNullable<GateContext["rerunReason"]> {
  const prior = new Map<GateName, Record<string, unknown>>();
  for (const { event, taskId: owner, data } of events) {
    if (owner !== taskId || !GATE_NAMES.includes(data.gate as GateName)) continue;
    const gate = data.gate as GateName;
    if (event === "gate-result") prior.set(gate, data);
    else if (isSemanticGate(gate) && (event === "phase-start" || event === "review-no-verdict")) prior.delete(gate);
  }
  return (gate, identity, semanticTree) => {
    if (gate === "evidence" || gate === "scope") return "no usable verdict";
    if (gate === "build" && ctx.worktreeRebuilt) return "worktree rebuilt";
    if (gate === "test" && (ctx.pendingFreshForce || ctx.singleExecution)) return "forced";
    if (ctx.operatorRerun) return "operator rerun";
    const row = prior.get(gate);
    if (!row || typeof row.pass !== "boolean" || row.skipped === true || row.noVerdict === true
      || row.notReusable === true || isInfraResult({ pass: row.pass, meta: row })) return "no usable verdict";
    if (isSemanticGate(gate)) {
      if (normalizeGateOutcome(row).kind !== "passed" || row.partial === true || row.unparseable === true
        || row.noEligibleReviewer === true || row.cause !== undefined || !named(row.subjectHead)
        || !named(row.tree) || !named(row.subjectBase) || !named(row.semanticInputs)
        || (gate === "review" && (!named(row.reviewer) || !row.reviewer.trim()))) return "no usable verdict";
      if (row.commit !== subject.commit || row.subjectBase !== subject.base || (semanticTree && row.tree !== semanticTree)) return "subject changed";
      if (inputs && row.semanticInputs !== inputs[gate]) return "inputs changed";
      if (gate === "review" && inputs && row.reviewerFloor !== inputs.floorWithoutCandidate()) return "inputs changed";
    } else if (identity && named(row.verificationKey)) {
      if (row.verificationTree !== identity.tree) return "subject changed";
      if (row.verificationKey !== verificationIdentityKey(identity)) return "inputs changed";
    } else if (named(row.commit) && row.commit !== subject.commit) {
      return "subject changed";
    }
    return "no usable verdict";
  };
}

const missingReviewClosure = { reason: "missing closure provenance for the funded repair" };
const nonDecisiveReview = { reason: "review red was non-decisive in the funded gate round" };

const openBlockingReviewFindings = (events: JournalEvent[], taskId: string) =>
  outstandingReviewFindings(events, taskId).filter((finding) => !isDeferredFinding(finding) && finding.class !== "review:minor");

function reviewClosureForVerdict(events: JournalEvent[], index: number): ReviewClosure {
  const selected = events[index];
  if (!selected?.taskId || selected.data.gate !== "review" || selected.data.pass !== false) return missingReviewClosure;
  const decisive = decisiveReviewRounds(events);
  if (!decisive.includes(selected)) return nonDecisiveReview;
  const sourceLine = selected.data.reviewVerdictLine ?? physicalLine(events, index);
  const sourceIndex = sourceLine === physicalLine(events, index) ? index
    : events.findIndex((_, i) => physicalLine(events, i) === sourceLine);
  const source = events[sourceIndex];
  if (!source || source.event !== "gate-result" || source.taskId !== selected.taskId
    || source.data.gate !== "review" || source.data.pass !== false
    || !deliveredReview(source.data) || source.data.reviewer !== selected.data.reviewer
    || source.data.commit !== selected.data.commit || !named(source.data.reviewer)
    || !named(source.data.commit) || !named(source.data.reviewedCommit) || !Array.isArray(source.data.findings)) return missingReviewClosure;
  if (!decisive.includes(source)) return nonDecisiveReview;
  const findings = openBlockingReviewFindings(events.slice(0, sourceIndex + 1), source.taskId);
  if (!findings.length) return missingReviewClosure;
  return { reviewer: source.data.reviewer, verdictLine: physicalLine(events, sourceIndex), subject: source.data.commit,
    reviewedCommit: source.data.reviewedCommit, findings };
}

/** Bind funding to the review actually returned by the daemon's round, including a recovered review. */
function fundedReviewClosure(events: JournalEvent[], taskId: string, failing: GateResult[]): { reviewClosure?: ReviewClosure } {
  const review = failing.find((g) => g.gate === "review");
  if (!review) return {};
  const round = events.map((row) => row.taskId === taskId && row.event === "phase-start" && row.data.phase === "gates").lastIndexOf(true);
  const verdict = events.map((row, i) => i > round && row.taskId === taskId && row.event === "gate-result" && row.data.gate === "review").lastIndexOf(true);
  const row = events[verdict];
  return { reviewClosure: row?.data.reviewer === review.meta?.reviewer
    ? reviewClosureForVerdict(events, verdict) : missingReviewClosure };
}

/**
 * The repair keeps its funding across worker reseats and daemon resume until a review answers it. `launched` asks for
 * the worker that is about to start.
 */
function activeReviewClosure(events: JournalEvent[], taskId: string, launched = false): ReviewClosure | undefined {
  for (const row of workerRoutingEvents(effectiveEvents(events), taskId).reverse()) {
    if (row.event === "worker-launch") launched = true;
    if (launched && row.event === "task-approved" && row.data.release === REVIEW_UPHELD_RELEASE) {
      const verdict = upheldVerdictIndex(events, row);
      return verdict === undefined ? undefined : reviewClosureForVerdict(events, verdict);
    }
    if (row.event === "repair-cancelled" || row.event === "task-approved"
      || (row.event === "gate-result" && row.data.gate === "review" && typeof row.data.pass === "boolean" && deliveredReview(row.data))) return undefined;
    if (row.event !== "repair-attempt") continue;
    if (!launched || !Array.isArray(row.data.gates) || !row.data.gates.includes("review")) return undefined;
    const closure = row.data.reviewClosure as ReviewClosure | undefined;
    if (closure && typeof closure === "object" && ("reason" in closure ? named(closure.reason)
      : named(closure.reviewer) && named(closure.subject) && named(closure.reviewedCommit)
        && Number.isSafeInteger(closure.verdictLine) && Array.isArray(closure.findings) && closure.findings.length > 0)) return closure;
    return missingReviewClosure;
  }
  return undefined;
}

/** Assertion evidence is context, never part of the normalized failure identity. */
function repairFindingsBrief(results: GateResult[], runDir: string): string {
  return results.filter(gateFailed).map((g) => {
    const evidence = g.meta?.failureEvidence;
    const reproducers = g.gate === "review" && Array.isArray(g.meta?.reproducers)
      ? g.meta.reproducers.filter((row): row is { fingerprint: string; text: string } => row !== null
        && typeof row === "object" && typeof row.fingerprint === "string" && typeof row.text === "string") : [];
    // Queue row 291 (D-2174): the next worker learns the red survived a calm-window rerun and how long it waited.
    const rerun = hostStarvedRerunNote(g.meta?.hostStarvedRerun);
    const short = gateFailure(g.gate, readableExcerpt(g.details), evidence, runDir, g.meta?.oracles);
    if (short !== undefined) return `${g.gate}: ${short}${rerun && !short.includes(rerun) ? `\n${rerun}` : ""}`;
    return `${g.gate}: ${rerun && !g.details.includes(rerun) ? `${rerun}: ` : ""}${readableExcerpt(g.details)}` + (Array.isArray(evidence) && evidence.length
      ? `\nAssertion evidence:\n${JSON.stringify(evidence, null, 2)}` : "")
      + (reproducers.length ? "\n\n### Reviewer reproducers — replay these first; land each as an owned test\n"
        + reproducers.map(({ fingerprint, text }) => `Reproducer for \`${fingerprint}\`:\n${text}`).join("\n\n") : "");
  }).join("\n\n");
}

/** Prose cleanup must never collapse whitespace or remove finding-like lines inside replay text. */
function editFindingsProse(text: string, reproducers: readonly string[], edit: (prose: string) => string): string {
  const protectedText: Array<{ token: string; original: string }> = [];
  let prose = text;
  for (const original of [...new Set(reproducers)].filter(Boolean).sort((a, b) => b.length - a.length)) {
    if (!prose.includes(original)) continue;
    let token = `\0reviewer-reproducer-${protectedText.length}\0`;
    while (text.includes(token)) token += "\0";
    prose = prose.replaceAll(original, token);
    protectedText.push({ token, original });
  }
  return protectedText.reduce((edited, { token, original }) => edited.replaceAll(token, () => original), edit(prose));
}

/**
 * D-1355, ratified D-1366 (reversing D-576), scoped by D-2158: review and judged acceptance repairs owe the
 * whole input class from the first finding. Test, lint and oracle-only repairs keep the instance order.
 * The six ratified clauses below are verbatim; the funded row, not live review history, owns the order.
 */
function repairBrief(findings: string, work: string, contract: "class" | "instance", rulings: readonly string[], repeated: ReadonlyArray<{ finding: StructuredFinding; reraises: number }> = []): string {
  const wholeClass = contract === "class";
  return [
    wholeClass ? "## Repair attempt — make the rule these findings name hold" : "## Repair attempt — fix ONLY what these findings name",
    "### Standing rulings",
    ...rulings.map((ruling) => `approval: ${ruling}`),
    "",
    "The commits from your prior attempt are already in this worktree; the files they change are listed"
    + " below. Do NOT re-implement that work, do not start over, and do not revert it: "
    + (wholeClass ? "make the rule these findings name hold under the contract below, then commit." : "make the smallest change that resolves every finding, then commit."),
    ...(wholeClass ? [
      "",
      "### Repair contract — the whole input class",
      "1. rule over the input class",
      "2. land every `found:` item as an owned test whose assertion is the finding's CONSEQUENCE through the production entry under `searched:`",
      "3. one bounded generalised test",
      "4. prove the oracle fails pre-fix",
      "5. redesign inside files[] allowed",
      "6. `infeasible inside files[]: <path>` is a lawful report",
      "The repair stays inside the task's declared write scope (files[]) and never narrows its goal or an acceptance criterion; the reviewer judges the accumulated diff.",
    ] : []),
    ...(wholeClass && repeated.length ? [
      "",
      "### Repeated review chains — repair the class, not the next edge",
      // Fingerprint and count only: the finding's prose is already quoted once, below or under its heading.
      ...repeated.map(({ finding, reraises }) => `- \`${finding.fingerprint}\` re-raised ${reraises} times`),
    ] : []),
    "",
    "### Failing gate findings (verbatim)",
    findings,
    "",
    work,
  ].join("\n");
}
// v1.70 T5: default request-changes rounds a task may draw before it parks. OBS-419 keeps this as the
// no-ceiling behavior; an operator may narrow only the next engagement on the approval that releases it.
const REVIEW_ROUND_CAP = 2;

// T2: one heading per fact. The first is owed a passing review; the second already drew one and was
// accepted with the reviewer's own rationale, which travels beside (but never changes) its identity.
const OUTSTANDING_FINDINGS_HEADING = "## Outstanding review findings — a review has NOT passed on these yet";
const DEFERRED_FINDINGS_HEADING = "## Deferred review findings — a reviewer ACCEPTED these with a rationale and did NOT block on them; do not re-litigate, fix only if your change touches them";

// OBS-419: the newest approval starts the current engagement, so it is also the sole authority for
// that engagement's optional ceiling. Stop at the newest approval even when the field is absent: a
// later ordinary release restores the module default instead of inheriting an older operator limit.
function approvedReviewRoundCeiling(journaled: JournalEvent[], taskId: string): number | undefined {
  const events = effectiveEvents(journaled); // OBS-1178: a refused or unsound approval sets no ceiling
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.event !== "task-approved" || event.taskId !== taskId) continue;
    const ceiling = event.data.reviewRoundCeiling;
    return typeof ceiling === "number" && Number.isSafeInteger(ceiling) && ceiling > 0
      ? ceiling
      : undefined;
  }
  return undefined;
}
const BLOCKED_POLL_MS = 30_000; // between trailer-wait slices, check whether the pane is blocked on a prompt
export const SUITE_POLL_MS = 250;
// ponytail: one fixed ceiling on the live-suite wait; the baseline's test ceilingMs is the upgrade path
export const SUITE_WAIT_CEILING_MS = 600_000;
let suiteWaitCeilingMs = SUITE_WAIT_CEILING_MS;
export const setSuiteWaitCeilingForTests = (ms: number): void => { suiteWaitCeilingMs = ms; };
export const resetSuiteWaitCeilingForTests = (): void => { suiteWaitCeilingMs = SUITE_WAIT_CEILING_MS; };
export const APPROVAL_POLL_MS = 250;
/** How often a run with every slot taken looks for a changed count. */
export const SLOT_POLL_MS = 2000;
export const APPROVAL_WINDOW_MS = 120_000;
// Keep ordinary park tests off the operator's production wait. Explicit timing tests
// use the same setter/reset pattern as the suite wait ceiling above.
const DEFAULT_APPROVAL_WINDOW_MS = process.env.VITEST ? 1 : APPROVAL_WINDOW_MS;
let approvalWindowMs = DEFAULT_APPROVAL_WINDOW_MS;
export const setApprovalWindowForTests = (ms: number): void => { approvalWindowMs = ms; };
export const resetApprovalWindowForTests = (): void => { approvalWindowMs = DEFAULT_APPROVAL_WINDOW_MS; };
const PROVIDER_DEATH_REQUEUE_CAP = 2; // v1.46 T1: requeue same assignment twice, then fall through to the normal ladder
const PROVIDER_DEATH_BACKOFF_MS = 500; // short backoff before provider-death requeue
// OBS-1161: transient capacity ("Selected model is at capacity") — bounded same-seat requeues with a
// real wait between them, THEN a same-floor failover; never a demotion. The budget is per task and
// seat, counted from the journal's own capacity-requeue rows so a resume continues it, never restarts it.
const CAPACITY_REQUEUE_CAP = 2;
const CAPACITY_BACKOFF_MS = 60_000;
let capacityBackoffMs = CAPACITY_BACKOFF_MS;
/** Test seam — shrink the capacity backoff without minute-long sleeps. */
export function setCapacityBackoffMsForTests(ms: number): void { capacityBackoffMs = ms; }
export function resetCapacityBackoffMsForTests(): void { capacityBackoffMs = CAPACITY_BACKOFF_MS; }
// OBS-1169: a CLI bootstrap failure buys ONE same-channel retry after a bounded wait — journal-counted
// per task and seat like capacity — and then the adapter is escalated away from, never retried forever.
const BOOTSTRAP_RETRY_CAP = 1;
const BOOTSTRAP_BACKOFF_MS = 5_000;
let bootstrapBackoffMs = BOOTSTRAP_BACKOFF_MS;
/** Test seam — shrink the bootstrap backoff. */
export function setBootstrapBackoffMsForTests(ms: number): void { bootstrapBackoffMs = ms; }
export function resetBootstrapBackoffMsForTests(): void { bootstrapBackoffMs = BOOTSTRAP_BACKOFF_MS; }
const NO_TRAILER_DEMOTION_STREAK = 2; // OBS-57: consecutive no-trailer windows demote a channel for the rest of the run
// OBS-117 (v1.71 T6): a worker pane that never prints a byte by T+60s after dispatch is a dead
// channel — don't burn the full stall window waiting for a silent launch failure. Checked on the
// existing stall-wait poll cadence only (no new timer). Spinner/ANSI repaints count as output.
export const EARLY_LAUNCH_LIVENESS_MS = 60_000;
let earlyLaunchLivenessMs = EARLY_LAUNCH_LIVENESS_MS;
/** Test seam — lowers the empty-pane liveness window without sleeping 60s per case. */
export function setEarlyLaunchLivenessMsForTests(ms: number): void {
  earlyLaunchLivenessMs = ms;
}
export function resetEarlyLaunchLivenessMsForTests(): void {
  earlyLaunchLivenessMs = EARLY_LAUNCH_LIVENESS_MS;
}

// OBS-201 + T1 (OBS-262): the liveness nudge — the daemon's ACTIVE response to a worker holding no
// trailer, replacing page-a-human-then-burn-the-window (289 of 692 worker-minutes in one measured
// day). Gate: NUDGE_AFTER_SILENT_MS of monotonic-tracker silence, regardless of the herdr status
// reading (unknown/working no longer suppress it — a wedged TUI often scrapes as either); a
// `blocked` pane still pages instead, since nudging a dialog prompt can't help. One nudge per
// attempt; if the grace passes with no progress, the wait concludes as a stall NOW and the consult
// sees the un-answered nudge instead of an hour of silence. Scope allowlist lives in stall.ts
// (claude-code only; widening is a fixture-capture chore). The message builder takes no nonce — the
// self-reference guard holds by construction, an echoed bare token can never match the wait regex.
export { NUDGEABLE_ADAPTERS } from "./stall.js";
export const WORKER_NUDGE_MESSAGE =
  "tickmarkr liveness check: if the task is complete, print your TICKMARKR_RESULT completion trailer exactly as specified in your prompt now. If not, state your next concrete action and continue working.";
const NUDGE_AFTER_SILENT_MS = 10 * 60_000; // T1 (OBS-262): >=10m tracker silence — was 3m behind an unreachable status gate
const WORKER_NUDGE_GRACE_MS = 4 * 60_000;
// T1 review: a false return from driver.nudge is a DELIVERY outcome (missing pin, readiness
// stable-frame timeout, read-back hiccup), not proof of an unreachable channel — so one failure
// is retried once in-slice after this settle, and only a failed retry latches nudgeFailed.
const NUDGE_REDELIVER_MS = 2_000;
let nudgeAfterSilentMs = NUDGE_AFTER_SILENT_MS;
let workerNudgeGraceMs = WORKER_NUDGE_GRACE_MS;
/** Test seam — shrink the nudge gate and grace without minute-long sleeps. */
export function setNudgeTimingForTests(silentMs: number, graceMs: number): void {
  nudgeAfterSilentMs = silentMs;
  workerNudgeGraceMs = graceMs;
}
export function resetNudgeTimingForTests(): void {
  nudgeAfterSilentMs = NUDGE_AFTER_SILENT_MS;
  workerNudgeGraceMs = WORKER_NUDGE_GRACE_MS;
}

// T1 (OBS-263): in-loop quota-banner classification — the banner IS output, so the empty-output
// rules can never catch it and the post-loop quota check only runs after the full window. Two
// consecutive matching slices plus this much monotonic-tracker silence classify (a worker whose
// diff merely quotes "rate limit" keeps working undisturbed).
const QUOTA_BANNER_SILENT_MS = 3 * 60_000;
let quotaBannerSilentMs = QUOTA_BANNER_SILENT_MS;
// Row 571: a time bound alone still let the first worker message condemn a live attempt.
// Both the bounded capture and the first worker-owned row limit the startup prefix.
export const WORKER_STARTUP_WINDOW_MS = EARLY_LAUNCH_LIVENESS_MS;
export const WORKER_STARTUP_WINDOW_BYTES = 64 * 1024;
let workerStartupWindowMs = WORKER_STARTUP_WINDOW_MS;
/** Test seam — exercises both sides of the startup boundary without a production-length fixture. */
export function setWorkerStartupWindowMsForTests(ms: number): void {
  workerStartupWindowMs = ms;
}
export function resetWorkerStartupWindowMsForTests(): void {
  workerStartupWindowMs = WORKER_STARTUP_WINDOW_MS;
}

export interface StartupFailureEvidence {
  matchedBytes: string;
  offset: number;
  row: string;
  rowNumber: number;
}

const WORKER_MESSAGE_ROW = /^[ \t]*(?:[•⏺●](?:[ \t\u00a0]|$)|(?:codex|exec|thinking)[ \t]*\r?$|(?:assistant|agent(?: message)?)(?:[ \t]*:|[ \t]*\r?$)|(?:\[[ \t]*)?\{[^\r\n\u2028\u2029]*"(?:type|role)"[ \t]*:[ \t]*"(?:assistant|agent_message|agent_message_chunk|assistant_message|reasoning)")/i;
const CODEX_LAUNCH_NOTICE = /^[ \t]*• (?:Model changed to [A-Za-z0-9._:/-]+(?: (?:none|minimal|low|medium|high|xhigh|max|ultra))?|You have \d+ usage limit resets? available\. Run \/usage to use one\.)\r?$/;
const WORKER_LITERAL_ROW = /^[ \t]*(?:["'“‘\x60]|~{3}|>[ \t]|diff --git |@@@? |--- (?:a\/|\/dev\/null)|\+\+\+ b\/)|(?:^|[ \t])<<-?[ \t]*['"]?[A-Za-z_]\w*/;
const OPEN_QUOTED_STRING = /(?:^|[ \t=(:,])(?:"(?:[^"\\]|\\.)*|'(?:[^'\\]|\\.)*|\x60(?:[^\x60\\]|\\.)*|“[^”]*|‘[^’]*)\\?\r?$/;

interface StartupStream {
  interactive?: boolean;
  dispatchMarker?: string;
  promptEnd?: string;
  bootstrapPattern?: RegExp;
}

/** One seat, one startup prefix. A later sample cannot reopen it after worker output. */
export class StartupFailureDetector {
  private closed = false;
  constructor(
    private readonly adapter: Pick<WorkerAdapter, "id" | "inputBox" | "harnessBannerRows">,
    private readonly stream: StartupStream = {},
  ) {}

  sample(output: string, launchedAt: number | undefined): StartupFailureEvidence | undefined {
    if (this.closed || launchedAt === undefined || Date.now() - launchedAt > workerStartupWindowMs) return;
    const { bootstrapPattern } = this.stream;
    const banners = bootstrapPattern ? undefined : startupBannersFor(this.adapter);
    if (!bootstrapPattern && !banners?.rows.length) return;
    // Split only on LF. Terminal text can contain the Unicode line and paragraph separators
    // inside one row, so a multiline regex would manufacture a banner anchor inside that row.
    const rows = output.split("\n");
    // read() returns a tail, not a guaranteed transcript origin. A saturated read cannot
    // establish startup ownership: the first tool frame may already have scrolled out.
    if (Buffer.byteLength(output) >= WORKER_STARTUP_WINDOW_BYTES || rows.length >= 500) {
      this.closed = true;
      return;
    }
    const unframed = banners?.unframedOutput && !this.stream.interactive;
    // In print mode these CLIs can write a bare assistant message. Start after our launch chrome
    // and give the first output row one chance to prove a banner before treating it as work.
    const marker = unframed ? this.stream.dispatchMarker : undefined;
    const firstRow = marker === undefined ? 0 : rows.findIndex(row => row === marker || row === marker + "\r") + 1;
    if (marker !== undefined && firstRow === 0) return;
    let inputStart = rows.length;
    const input = this.adapter.inputBox;
    if (input && matchesInputBox(output, input)) {
      // Locate the beginning, including multi-row composers whose footer proves the matcher.
      let end = rows.length;
      let low = 1;
      while (low < end) {
        const mid = Math.floor((low + end) / 2);
        if (matchesInputBox(rows.slice(0, mid).join("\n"), input)) end = mid;
        else low = mid + 1;
      }
      inputStart = 0;
      let high = end;
      while (inputStart + 1 < high) {
        const mid = Math.floor((inputStart + high) / 2);
        if (matchesInputBox(rows.slice(mid, end).join("\n"), input)) inputStart = mid;
        else high = mid;
      }
    }
    let offset = 0;
    let promptEcho = false;
    let found: StartupFailureEvidence | undefined;
    for (const [index, row] of rows.entries()) {
      const rowOffset = offset;
      offset += Buffer.byteLength(row) + 1;
      if (index < firstRow) continue;
      const cleanRow = row.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
      if (banners && this.adapter.id === "codex" && index < inputStart) {
        // codex exec prints the submitted prompt after its "user" heading. Only the exact,
        // nonce-bound last row of our shipped prompt ends that echo.
        if (/^user\r?$/.test(cleanRow)) promptEcho = true;
        if (promptEcho) {
          if (cleanRow.replace(/\r$/, "") === this.stream.promptEnd) promptEcho = false;
          continue;
        }
      }
      // Structured tool frames and the terminal's tool headings close the prefix BEFORE their body.
      const toolFrame = /"(?:type|role)"\s*:\s*"(?:tool[^" ]*|function_call[^" ]*|command_execution)"|^\s*(?:[•⏺]\s*(?:Ran|Explored|Searched|Called|Bash|Read|Write|Edit|Shell|Exec|Tool)\b|⎋ |(?:tool[-_ ](?:call|output|result)|function_call)\b)/i.test(cleanRow);
      const ownMessage = banners && WORKER_MESSAGE_ROW.test(cleanRow)
        && !(this.adapter.id === "codex" && CODEX_LAUNCH_NOTICE.test(cleanRow));
      // A visible literal opener can put arbitrary bytes at the start of its following rows.
      // Once that region begins, later reads cannot establish a clean startup prefix.
      const literal = banners && (WORKER_LITERAL_ROW.test(cleanRow) || OPEN_QUOTED_STRING.test(cleanRow));
      if (toolFrame || index >= inputStart || ownMessage || literal) {
        this.closed = true;
        return;
      }
      if (found || this.adapter.harnessBannerRows?.includes(cleanRow)) continue;
      const match = bootstrapPattern ? bootstrapPattern.exec(row) : matchStartupBanner(banners?.rows, row);
      if (match) {
        found = {
          matchedBytes: match[0], offset: rowOffset + Buffer.byteLength(row.slice(0, match.index)),
          row, rowNumber: index + 1,
        };
        // OBS-1169: bootstrap requires the whole prefix, including any visible rows after its match.
        if (!bootstrapPattern) return found;
      } else if (unframed && index < rows.length - 1 && /[^ \t\r]/.test(cleanRow)) {
        this.closed = true;
        return;
      }
    }
    return found;
  }
}

// OBS-901/906: one daemon-owned writer for every execution surface. Drivers expose one retained
// stream through read(); the daemon persists that exact surface before any close/reconcile can make
// it disappear. MAX_BUF is the execution layer's existing two-MiB retention contract; truncate the
// encoded bytes from the head so the completion/error tail is always the part that survives.
async function captureWorkerStream(
  wt: string,
  journalDir: string,
  taskId: string,
  attempt: number,
  driver: ExecutorDriver,
  slot: Slot,
  fallback: string,
): Promise<{ path: string; output: string; sha256: string }> {
  let captured = fallback;
  try {
    // A Rex seat's log is whole, and is removed with the seat (queue row 391).
    captured = await driver.read(slot, driver.id === "rex" ? Number.MAX_SAFE_INTEGER : PANE_READ_ROWS);
  } catch (error) {
    if (error instanceof HeldProbeExhausted) throw error;
    // Earlier successful reads are still a captured stream. Persist them rather than losing the
    // only failure evidence because the pane vanished between its terminal read and this snapshot.
  }
  // v2.60.0: a worker has a copy of the user's `.env`, and what it prints of that is not kept.
  captured = withoutSecretsOf(captured, secretsOf(wt, gitSync));
  const bytes = Buffer.from(captured);
  const tail = bytes.length > MAX_BUF ? bytes.subarray(bytes.length - MAX_BUF) : bytes;
  const path = posix.join("prompts", `${taskId}-a${attempt}.out`);
  writeFileSync(join(journalDir, path), tail);
  return { path, output: captured, sha256: createHash("sha256").update(tail).digest("hex") };
}
/** Test seam — shrink the quota-banner silence gate without minute-long sleeps. */
export function setQuotaBannerSilentMsForTests(ms: number): void {
  quotaBannerSilentMs = ms;
}
export function resetQuotaBannerSilentMsForTests(): void {
  quotaBannerSilentMs = QUOTA_BANNER_SILENT_MS;
}

// T1 (OBS-262): the operator page is UNLATCHED — every eligible slice journals a page, and the
// notification is delivered again on a status change or once this cadence elapses. The cadence is
// an operator-spam guard only; it can no longer turn a stall into a single page forever. It sits
// BELOW the dead-channel fast-kill window on purpose (T1 review): at 5m == 5m the second delivery
// raced the kill on the same slice boundary, so an idle non-nudgeable pane holding no delta — the
// exact class the repeat exists for — got exactly one page in production.
const PAGE_REPEAT_MS = 2 * 60_000;
let pageRepeatMs = PAGE_REPEAT_MS;
/** Test seam — shrink the repeat-page cadence without minute-long sleeps. */
export function setPageRepeatMsForTests(ms: number): void {
  pageRepeatMs = ms;
}
export function resetPageRepeatMsForTests(): void {
  pageRepeatMs = PAGE_REPEAT_MS;
}

// T1 (R1 dead-channel fast-kill): a worker with no trailer, no worktree delta, and no output
// growth for this long is dead — conclude immediately instead of burning the rolling window.
// Per-task timeoutMinutes stays the escape valve for slow-but-live workers.
const DEAD_CHANNEL_FAST_KILL_MS = 5 * 60_000;
let deadChannelFastKillMs = DEAD_CHANNEL_FAST_KILL_MS;
/** Test seam — shrink the fast-kill window without minute-long sleeps. */
export function setDeadChannelFastKillMsForTests(ms: number): void {
  deadChannelFastKillMs = ms;
}
export function resetDeadChannelFastKillMsForTests(): void {
  deadChannelFastKillMs = DEAD_CHANNEL_FAST_KILL_MS;
}

// T2 (OBS-264): finished work is harvested, never redone. 18 of 18 observed stalls carried 2-33
// commits, and the redispatch then re-bought verification of work that had already landed. The
// liveness triad — commits made by this attempt, a FLAT worker-tree CPU delta, and this much
// monotonic-tracker silence — CONCLUDES the wait. Conclude, never kill: the pane is harvested by
// the same tail a window expiry uses, and the carried worktree goes straight to gates. Set at the
// fast-kill's window on purpose (the OBS-264 arithmetic is "a ~36m stall + ~15m redo becomes a
// ~5m gate pass"). Queue row 231 (D-2119): a headless worker waiting on its remote provider can be
// silent with flat CPU. Print mode also requires a fresh reading of no ESTABLISHED TCP connection
// in its owned process group; connected or unreadable holds the harvest. Interactive workers keep
// the triad: an idle pane holds connections too. Residual (D-2125): a truly hung headless worker
// holding a connection rides the stall window instead.
const HARVEST_SILENT_MS = 5 * 60_000;
let harvestSilentMs = HARVEST_SILENT_MS;
/** Test seam — shrink the harvest silence gate without minute-long sleeps. */
export function setHarvestSilentMsForTests(ms: number): void {
  harvestSilentMs = ms;
}
export function resetHarvestSilentMsForTests(): void {
  harvestSilentMs = HARVEST_SILENT_MS;
}
// Once the silence gate is met the CPU probe owns the poll cadence: the trailer-wait slice is 30s,
// so two samples would otherwise cost a minute of wall clock apiece. Below the gate the only rule
// is not to sleep PAST it — at the shipped 5m gate that changes no slice a worker sees today.
const HARVEST_POLL_MS = 2_000;
function harvestSliceMs(silentMs: number): number {
  return Math.max(100, silentMs >= harvestSilentMs ? HARVEST_POLL_MS : harvestSilentMs - silentMs);
}

// The synthesized result a carried no-trailer harvest hands to the gates. Distinct from anything a
// worker can claim: it never comes from adapter.parse, and it is journaled under its own event.
export const HARVESTED_RESULT_SUMMARY = "harvested: the worktree carries committed work; the worker emitted no TICKMARKR_RESULT trailer";

/** T4 (OBS-266): identity of the command SET a tip verify ran — a changed command is a different verify. */
export function commandsHash(commands: Record<string, string>): string {
  return createHash("sha256").update(JSON.stringify(Object.entries(commands).sort())).digest("hex").slice(0, 12);
}

/**
 * Queue row 24 (D-2134): collect the start row's and EVERY verdict row's capacity and environment
 * stamp, one entry per row. The start states the world the cycle intended to run in; each verdict
 * must agree before its green can carry forward. An absent environment stamp is incompatible,
 * including on a cycle predating capacity stamps; the legacy capacity comparison itself is unchanged.
 */
interface VerifyCycle {
  tip: string;
  cmdHash: string;
  gates: Set<string>;
  failed: boolean;
  forgiven: boolean;
  capacities: unknown[];
  tipEnvironments: unknown[];
  evidenceByGate: Map<string, JournalEvent["data"]>;
}

type TipEnvironment = ReturnType<typeof environmentFingerprint>;

// Queue row 24 (D-2134): refuse links before npm probes; an unreadable identity stays absent for the battery's infra row.
function measureTipEnvironment(worktree: string, capacity: RunCapacity, runtimeCheckout = worktree): TipEnvironment | undefined {
  if (dependencyLinkRefusal(worktree)) return undefined;
  try {
    const { daemon, gate } = readNodeRuntimes(runtimeCheckout);
    return environmentFingerprint({ worktree, scope: "tip", capacity, nodeRuntime: daemon.version, gateNodeVersion: gate.version });
  }
  catch { return undefined; }
}

// Queue row 24 (D-2134): validate the parts too; a matching fingerprint alone cannot rescue a malformed stamp.
function sameTipEnvironment(recorded: unknown, current: TipEnvironment | undefined): boolean {
  if (!current || !recorded || typeof recorded !== "object" || Array.isArray(recorded)) return false;
  const { fingerprint, parts } = recorded as Record<string, unknown>;
  if (fingerprint !== current.fingerprint || !parts || typeof parts !== "object" || Array.isArray(parts)) return false;
  const p = parts as Record<string, unknown>;
  const verification = p.verification as Record<string, unknown> | undefined;
  return sameNodeVersions({ daemon: p.nodeRuntime, gate: p.gateNodeVersion },
    { daemon: current.parts.nodeRuntime, gate: current.parts.gateNodeVersion }) && p.runner === current.parts.runner
    && p.lockfile === current.parts.lockfile && p.selectedSet === undefined
    && p.capacity !== undefined && sameCapacity(p.capacity, current.parts.capacity)
    && !!verification && (verification.source === "explicit" || verification.source === "npm-config")
    && sameVerification(verification, current.parts.verification);
}

/**
 * T4 (OBS-266): the journal's LAST verification cycle — the (tip, cmdHash) pair the most recent run
 * of the verify commands spoke for, the gates it got a pass from, and whether anything failed in it.
 *
 * The LAST one, never a history of every pair ever green. "The last GREEN verified SHA" is what the
 * spec licenses a skip against, and only the last cycle is a statement about the state the run is in
 * now: after A→B→A the tip really moved, and after commands A→B→A the last thing that ran on this
 * SHA was command set B — both re-verify. A cycle is the contiguous run of events sharing one pair,
 * so a cycle cut short by a killed process is missing gates and can never satisfy the caller. A
 * legacy event (no tip/cmdHash) is unattributable and breaks the chain outright.
 */
function lastVerifyCycle(events: JournalEvent[]): VerifyCycle | undefined {
  let cur: VerifyCycle | undefined;
  let afterRunEnd = false;
  for (const e of events) {
    // New journals delimit every attempt explicitly. run-end is the legacy delimiter: it starts a
    // new cycle only when another verify event follows, while preserving the just-closed cycle as
    // the cache candidate for an otherwise unmoved next run-end.
    if (e.event === "tip-verify-start") {
      const { tip, cmdHash } = e.data;
      cur = typeof tip === "string" && typeof cmdHash === "string"
        ? { tip, cmdHash, gates: new Set(), failed: false, forgiven: false, capacities: [e.data.capacity], tipEnvironments: [e.data.tipEnvironment], evidenceByGate: new Map() }
        : undefined;
      afterRunEnd = false;
      continue;
    }
    if (e.event === "tip-verify-cancelled") {
      if (e.data.reason === "publication-cut") cur = undefined;
      else if (cur) cur.failed = true;
      continue;
    }
    if (e.event === "run-end") {
      afterRunEnd = true;
      continue;
    }
    if (e.event !== "tip-verify" && e.event !== "tip-verify-failed") continue;
    const { tip, gate, cmdHash } = e.data;
    if (typeof tip !== "string" || typeof gate !== "string" || typeof cmdHash !== "string") {
      cur = undefined;
      afterRunEnd = false;
      continue;
    }
    if (!cur || afterRunEnd || cur.tip !== tip || cur.cmdHash !== cmdHash) {
      cur = { tip, cmdHash, gates: new Set(), failed: false, forgiven: false, capacities: [], tipEnvironments: [], evidenceByGate: new Map() };
    }
    afterRunEnd = false;
    // T7: EVERY verdict row's own capacity, not just the start row's. The start row is a statement of
    // intent written before a single command ran; the green this cache would carry forward lives on
    // these rows, so a row whose capacity differs from the session's — or which is malformed — has to
    // be able to sink the cycle by itself.
    cur.capacities.push(e.data.capacity);
    cur.tipEnvironments.push(e.data.tipEnvironment);
    if (e.event === "tip-verify-failed") cur.failed = true;
    else {
      cur.gates.add(gate);
      cur.evidenceByGate.set(gate, e.data);
      // Q121s review M1: a forgiven green depends on the baseline that forgave it. Baselines are not
      // part of the cache key, so a forgiven cycle is NEVER cache-eligible — an unchanged tip whose
      // baseline later vanishes or changes must re-run the full verify, not inherit the green.
      if (e.data.forgiven === true) cur.forgiven = true;
    }
  }
  return cur;
}

// A held close can reuse its commands inside the same still-running engagement.
function isHeldTipCycle(events: JournalEvent[]): boolean {
  const start = events.map((event) => event.event).lastIndexOf("tip-verify-start");
  const after = events.slice(start + 1);
  return start >= 0 && after.some((event) => event.event === "end-condition-held")
    && !after.some((event) => ["run-start", "run-resume", "run-end", "tip-verify-cancelled"].includes(event.event));
}

function hasLockedTipClose(events: JournalEvent[], tip: string, cmdHash: string): boolean {
  const start = events.map((event) => event.event).lastIndexOf("tip-verify-start");
  if (start < 0) return false;
  const subsequent = events.slice(start + 1);
  const close = subsequent.findIndex((event) => event.event === "tip-identity-close"
    && event.data.tip === tip && event.data.cmdHash === cmdHash && event.data.commandFree !== true);
  if (close < 0 || subsequent.slice(0, close).some((event) =>
    ["tip-verify-cancelled", "run-start", "run-resume", "run-end"].includes(event.event))) return false;
  const terminal = subsequent.slice(close + 1).find((event) =>
    event.event === "run-start" || event.event === "run-resume" || event.event === "run-end");
  return terminal?.event === "run-end" && terminal.data.tipCloseKey === subsequent[close]!.data.key
    && terminal.data.tipVerify === "passed" && terminal.data.fatal !== true;
}

export interface TipProof {
  kind: "fresh" | "reused" | "failed" | "incomplete";
  /** Each completed gate keeps its own execution provenance, even in a mixed cycle. */
  gates?: Array<{ gate: string; kind: "fresh" | "reused"; tipOnly?: true }>;
  /** The failed check was the separately configured integration-tip suite. */
  tipOnlyTestFailed?: true;
  /** the commit the cycle's start row spoke for */
  tip?: string;
  /** the task whose published candidate already passed every command on that commit */
  candidateTask?: string;
}

/**
 * OBS-1077 close rider: what the engagement's LATEST verification cycle proved — its
 * `tip-verify-start` row and what followed, never a commit comparison. Exactly one kind per close:
 * fresh (every tip command ran AND passed), reused (an eligible cached cycle carried forward),
 * failed, or incomplete (cancelled, cut short or undelimited). Completed mixed cycles retain each
 * gate's kind beside the whole-cycle reused kind. Nothing before the start row
 * is read, so an unfinished cycle inherits nothing from an earlier green one.
 */
export function runEndTipProof(events: readonly JournalEvent[]): TipProof {
  const start = events.map((e) => e.event).lastIndexOf("tip-verify-start");
  if (start < 0) return { kind: "incomplete" };
  const { tip: rawTip, gates: rawGates } = events[start]!.data;
  const tip = typeof rawTip === "string" ? rawTip : undefined;
  const proof = (kind: TipProof["kind"]): TipProof => ({ kind, ...(tip ? { tip } : {}) });
  const after = events.slice(start + 1);
  if (after.some((e) => e.event === "tip-verify-cancelled" && ["cleanup-permission", "publication-cut"].includes(String(e.data.reason)))) return proof("incomplete");
  const failures = after.filter(e => e.event === "tip-verify-failed");
  // Any failing tip-only test in the cycle stays attributed, even beside an earlier failing tip gate.
  if (failures.length) return { ...proof("failed"), ...(failures.some(e => e.data.tipOnly === true) ? { tipOnlyTestFailed: true } : {}) };
  if (after.some((e) => e.event === "tip-verify-cancelled")) return proof("incomplete");
  const rows = after.filter((e) => e.event === "tip-verify" && e.data.pass === true && e.data.tip === tip);
  const gates = Array.isArray(rawGates) ? rawGates as unknown[] : [];
  if (!tip || gates.length === 0 || !gates.every((g) => rows.some((r) => r.data.gate === g))) return proof("incomplete");
  const carried = rows.filter((r) => r.data.cached === true).length;
  const cachedRow = after.some((e) => e.event === "tip-verify-cached");
  // A whole-cycle carry must be declared by the start row, stated by the cache row and borne by every verdict row.
  if ((events[start]!.data.cached === true) !== cachedRow || (cachedRow && carried !== rows.length)) return proof("incomplete");
  // D-131: fresh only when EVERY command executed; one per-gate persisted verdict makes the cycle reused.
  const { candidateTask } = events[start]!.data;
  return {
    ...proof(carried > 0 ? "reused" : "fresh"),
    ...(cachedRow && typeof candidateTask === "string" ? { candidateTask } : {}),
    gates: gates.map((gate) => ({
      gate: String(gate),
      ...(rows.some(r => r.data.gate === gate && r.data.tipOnly === true) ? { tipOnly: true as const } : {}),
      kind: rows.some((r) => r.data.gate === gate && r.data.cached === true) ? "reused" : "fresh",
    })),
  };
}

/** The close notification's statement of the proof — one clause per kind. */
export function formatTipProof(p: TipProof): string {
  const at = p.tip ? ` ${p.tip.slice(0, 12)}` : "";
  const gateReading = p.gates?.map(({ gate, kind, tipOnly }) =>
    `${tipOnly ? "tip-only " : ""}${gate}: ${kind === "fresh" ? "verified fresh" : "cached (reused) — carried, not re-run"}`).join("; ");
  const suffix = gateReading ? `; ${gateReading}` : "";
  if (p.kind === "reused" && p.gates?.some(({ kind }) => kind === "fresh")) {
    return `tip proof: ${p.kind} — commit${at}; ${gateReading}`;
  }
  switch (p.kind) {
    case "fresh": return `tip proof: fresh — every tip command ran and passed on${at || " the integration tip"}${suffix}`;
    case "reused": return answeredByCandidate(p)
      ? `tip proof: reused — every command passed on commit${at}${answeredByCandidate(p)}, not run again${suffix}`
      : `tip proof: reused — carried from verified commit${at}, commands not re-run${suffix}`;
    case "failed": return `tip proof: failed —${at ? ` commit${at}` : ""} ${p.tipOnlyTestFailed ? "tip-only test failed" : "latest verification cycle is red"}`;
    case "incomplete": return `tip proof: incomplete —${at ? ` commit${at}` : ""} latest verification cycle did not finish`;
  }
}

/** 2.8.1 T1 (ANL-023 §7.1): what run end checks the integration ref against; `expected` absent = the opening read. */
export interface TipIdentity { repo: string; branch: string; expected?: string }
export type IdentityLeg = IntegrationLeg | "setup" | "witness" | "checkout";
type DeferredVerdict = NonNullable<TipVerifyResult["deferredVerdict"]>;
/** One close under an identity: `expected` is what the closing check must find; `identityFailed` skips it. */
export interface TipClose { failed: boolean; expected?: string; identityFailed: boolean; deferred: DeferredVerdict[]; tipEnvironment?: TipEnvironment; cancelled?: "cleanup-permission" }
interface TipVerifyOptions { /** may this execution answer the check: only its own process knows what its commands were handed */ reuseCandidate?: (executionKey: string) => boolean; lastMergedTask?: string; baseline?: Baseline; signal?: AbortSignal; evidence?: GateEvidenceOptions }

const short = (commit: string | undefined) => commit ? commit.slice(0, 12) : "none";

/** In 7.1 alone a failed opening check has no expected value of its own: the newest journaled identity stands in. */
function journaledTip(events: readonly JournalEvent[]): string | undefined {
  for (const e of [...events].reverse()) {
    if (e.event === "merge" && typeof e.data.commit === "string") return e.data.commit;
    if ((e.event === "run-start" || e.event === "run-resume") && typeof e.data.baseRef === "string") return e.data.baseRef;
  }
  return undefined;
}

/**
 * 2.8.1 T3 (ANL-023 §7.3): anchor A of a run whose run-start carries `integrationAnchor: "journal"` — the newest merge
 * row's commit, else the run-start base. The merge binds its predecessor through `from` or the stack transaction.
 * No marker: undefined (legacy-ref). Resume and approve both read it.
 */
export function integrationAnchor(events: readonly JournalEvent[]): { anchor: string } | { unreadable: string } | undefined {
  const start = events.find((e) => e.event === "run-start");
  if (start?.data.integrationAnchor !== "journal") return undefined;
  const oid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(v);
  const show = (v: unknown) => v === undefined ? "absent" : JSON.stringify(v);
  const merge = [...events].reverse().find((e) => e.event === "merge");
  if (!merge) return oid(start.data.baseRef) ? { anchor: start.data.baseRef } : { unreadable: `run-start baseRef is ${show(start.data.baseRef)}, not an object id` };
  if (!oid(merge.data.commit)) return { unreadable: `the newest merge row's commit is ${show(merge.data.commit)}, not an object id` };
  if (merge.data.transactionKey !== undefined) {
    const history = events.slice(0, events.lastIndexOf(merge));
    const keys = ["runId", "engagementKey", "attempt", "joinKey", "closeKey", "jobKey", "transactionKey", "executionKey", "E", "S"];
    const bound = (row: JournalEvent) => row.taskId === merge.taskId && keys.every((key) => row.data[key] === merge.data[key]);
    const published = history.findIndex((row) => row.event === "stack-publish" && bound(row));
    const intended = published >= 0 && history.slice(0, published).some((row) => row.event === "stack-intent" && bound(row));
    if (!intended || !oid(merge.data.E) || merge.data.S !== merge.data.commit
      || keys.some((key) => merge.data[key] === undefined)) return { unreadable: "the newest stack merge has no matching intent and publication" };
  } else if (!oid(merge.data.from)) {
    return { unreadable: `the newest merge row's from is ${show(merge.data.from)}, not an object id` };
  }
  return { anchor: merge.data.commit };
}

/**
 * Queue row 220 (D-2111): prove the spec's declared base against the commit this run starts from — the
 * checkout HEAD for a fresh run (recorded as its run-start baseRef), the recorded run-start baseRef for a
 * resume, never the checkout's current HEAD: a resume never re-bases, and no run rebases onto the declared
 * ref. Drift and an unresolvable answer throw; runDaemon calls this before it writes anything.
 */
async function proveDeclaredBase(repoRoot: string, runId: string, ref: string, resume: boolean):
    Promise<{ ref: string; via: "ancestry" | "patch-id"; start: string }> {
  const action = resume ? `resume ${runId}` : "run";
  const remedy = `Remedy: check out a branch that contains ${ref}, or correct base: in the spec and recompile.`;
  const unresolvable = (against: string, why: string) =>
    new Error(`refusing to ${action}: declared base ${ref} is unresolvable against ${against} — ${why}. ${remedy}`);
  let start: string;
  let against: string;
  if (resume) {
    const recorded = Journal.open(repoRoot, runId).read().find((e) => e.event === "run-start")?.data.baseRef;
    if (typeof recorded !== "string" || !recorded) throw unresolvable("the recorded run-start base", "the journal's run-start records no baseRef");
    start = recorded;
    against = `the recorded run-start base ${short(start)}`;
  } else {
    const head = await shGit("git rev-parse --verify HEAD^{commit}", repoRoot);
    if (head.code !== 0) throw unresolvable("HEAD", `git said for HEAD: ${(head.stderr || head.stdout).trim()}`);
    start = head.stdout.trim();
    against = `HEAD ${short(start)}`;
  }
  const probe = await declaredBaseContainment(repoRoot, ref, start);
  if (probe.result === "contained") return { ref, via: probe.via, start };
  if (probe.result === "unresolvable") throw unresolvable(against, `git said for ${probe.ref}: ${probe.evidence}`);
  const lines = await Promise.all(probe.missing.map(async (m) => {
    const subject = await shGit(`git log -1 --format=%s ${shq(m.commit)}`, repoRoot);
    // a drift refusal must name the subject: an unreadable one refuses as unresolvable, quoting git
    if (subject.code !== 0) throw unresolvable(against, `git said for missing commit ${short(m.commit)}: ${(subject.stderr || subject.stdout).trim()}`);
    return `  ${short(m.commit)} ${subject.stdout.trim()}${m.merge ? " (merge)" : ""}`
      + ` — ${m.paths.length > 0 ? m.paths.join(", ") : "no paths"}`;
  }));
  throw new Error(`refusing to ${action}: declared base ${ref} has drifted from ${against} — `
    + `${probe.missing.length} declared commit(s) missing:\n${lines.join("\n")}\n${remedy}`);
}

/** The ref legs' details: the leg, both commits, the symbolic target and the repair text. */
export function identityDetails(leg: IntegrationLeg, state: IntegrationRefState, branch: string, runId: string, expected: string | undefined, repo?: string): string {
  const found = state.kind === "regular" || state.kind === "symbolic" ? state.commit : undefined;
  const target = state.kind === "symbolic" ? ` (symbolic to ${state.target})` : "";
  return `integration identity moved (${leg}): expected ${short(expected)}, found ${short(found)}${target} — repair: `
    + integrationRepairText(state, branch, runId, expected ?? "<expected commit>", repo);
}

/**
 * The one closed outcome row for every identity leg: an integration `tip-verify-failed` (preceded by a start row
 * with no gates when this close appended none), which runEndTipProof and every consumer already read as failure.
 */
export function appendIdentityFailure(journal: Journal, f: {
  started: boolean; branch: string; expected?: string; leg: IdentityLeg; details: string;
  state?: IntegrationRefState; cmdHash: string; capacity: RunCapacity; tipEnvironment?: TipEnvironment; infra?: boolean;
}): void {
  checkNodeRuntimes();
  if (!f.started) journal.append("tip-verify-start", undefined, { tip: f.expected, identityFailure: true, cmdHash: f.cmdHash, capacity: f.capacity, tipEnvironment: f.tipEnvironment, gates: [], cached: false });
  const found = f.state?.kind === "regular" || f.state?.kind === "symbolic" ? f.state.commit : undefined;
  journal.append("tip-verify-failed", undefined, {
    gate: "integration", cmd: "", exitCode: 1, fingerprints: [], details: f.details, ...(f.infra ? { infra: true } : {}),
    integration: { branch: f.branch, expected: f.expected ?? null, found: found ?? null, leg: f.leg,
      ...(f.state?.kind === "symbolic" ? { target: f.state.target } : {}) },
    tip: f.expected, cmdHash: f.cmdHash, capacity: f.capacity, tipEnvironment: f.tipEnvironment,
  });
}

/** O: I(expected) — or, with no expected value, the ref must be regular and its commit becomes the expected. */
export async function openingIdentity(identity: TipIdentity, journal: Journal):
Promise<{ ok: true; expected: string } | { ok: false; leg: IntegrationLeg; state: IntegrationRefState; expected?: string; details: string }> {
  const { repo, branch } = identity;
  const fail = (leg: IntegrationLeg, state: IntegrationRefState) => {
    const expected = identity.expected ?? journaledTip(journal.read());
    return { ok: false as const, leg, state, expected, details: identityDetails(leg, state, branch, journal.runId, expected, repo) };
  };
  // One R(ref) read; with `expected` (2.8.1 T2: the daemon's E) it is I(expected) — regular at E, else the leg.
  const state = await readIntegrationRef(repo, branch);
  if (identity.expected === undefined) return state.kind === "regular" ? { ok: true, expected: state.commit } : fail(state.kind, state);
  if (state.kind === "regular" && state.commit === identity.expected) return { ok: true, expected: identity.expected };
  return fail(state.kind === "regular" ? "value" : state.kind, state);
}

/**
 * OBS-34's strict tip verify, but it stops re-paying for an unmoved tip (~334m corpus-wide; 69.5m in
 * one park-heavy run whose 18 resume cycles merged nothing new). The verify journals the SHA it
 * verified and the hash of the command set, so a later run-end can recognize the same verified state.
 * Queue row 24 (D-2134): the last green also binds every row's stamped runner and environment identity
 * and capacity before `tip-verify-cached` can skip with no checkout. ANY doubt — moved tip, changed commands, a gate
 * missing from that cycle's green set, a failure recorded in it, a cycle older than the last one —
 * runs the full verify. 2.8.1 T1 (ANL-023 §7.1): with `identity` (the daemon always passes it) run end
 * verifies a fresh detached checkout of the expected commit under a validated HEAD reflog, never the
 * integration checkout; it checks tracked content after the battery (the battery-end check also proves
 * the checkout's HEAD and its reflog unchanged), defers verdict-store writes to the caller, and the
 * caller closes on an identity check taken after the approval serialization with no await before the
 * run-end row. The opening check reads the ref before the cycle decision, so a cached green is carried
 * only for the commit the ref holds now. A caller without `identity` keeps the integration checkout's
 * head and clean tree as the cache key, exactly as before.
 * Returns whether the tip is failing (without `identity`) or the close's TipClose (with it).
 */
export async function verifyIntegrationTipCached(
  intWt: string, commands: Record<string, string>, journal: Journal, opts: TipVerifyOptions & { identity: TipIdentity },
): Promise<TipClose>;
export async function verifyIntegrationTipCached(
  intWt: string, commands: Record<string, string>, journal: Journal, opts?: TipVerifyOptions,
): Promise<boolean>;
export async function verifyIntegrationTipCached(
  intWt: string,
  commands: Record<string, string>,
  journal: Journal,
  opts: TipVerifyOptions & { identity?: TipIdentity } = {},
): Promise<boolean | TipClose> {
  return withNodeRuntimeObservations(() => verifyTipCycle(intWt, commands, journal, opts));
}

async function verifyTipCycle(intWt: string, commands: Record<string, string>, journal: Journal,
  opts: TipVerifyOptions & { identity?: TipIdentity }): Promise<boolean | TipClose> {
  opts.signal?.throwIfAborted();
  checkNodeRuntimes();
  const cmdHash = commandsHash(commands);
  const { identity } = opts;
  // Queue row 24 (D-2134): measure once against the repository whose installed packages the verifier receives.
  const capacity = resolvedCapacity();
  const relativeLookup = identity !== undefined && nodePathDependsOnCheckout();
  let tipEnvironment = relativeLookup ? undefined : measureTipEnvironment(identity?.repo ?? intWt, capacity);
  const identityFailure = (f: Omit<Parameters<typeof appendIdentityFailure>[1], "branch" | "cmdHash" | "capacity" | "tipEnvironment">): TipClose => {
    appendIdentityFailure(journal, { ...f, branch: identity!.branch, cmdHash, capacity, tipEnvironment });
    return { failed: true, identityFailed: true, deferred: [], tipEnvironment };
  };
  let tip: string;
  let clean = true; // with `identity` the battery runs in a fresh checkout and K checks tracked content
  if (identity) {
    const opened = await openingIdentity(identity, journal);
    if (!opened.ok) return identityFailure({ started: false, ...opened });
    tip = opened.expected;
  } else {
    tip = await gitHead(intWt);
    const porcelain = await shGit("git status --porcelain", intWt);
    clean = porcelain.code === 0 && porcelain.stdout.trim() === "";
  }
  let checkout: string | undefined;
  let cleanupCancelled = false;
  const openCheckout = () => openVerificationCheckout(identity!.repo, tip, (dir) => { checkout = dir; }, undefined, opts.signal);
  let close: boolean | TipClose;
  try {
    const earlyCheckout = relativeLookup ? await openCheckout() : undefined;
    if (earlyCheckout && !earlyCheckout.ok) return identityFailure({ started: false, expected: tip, ...earlyCheckout });
    if (earlyCheckout?.ok) tipEnvironment = measureTipEnvironment(identity!.repo, capacity, earlyCheckout.dir);
    close = await measureOrReuseTip(intWt, commands, journal, opts, {
      tip, clean, cmdHash, capacity, tipEnvironment, identityFailure, openCheckout, earlyCheckout,
    });
  } finally {
    if (identity && checkout) cleanupCancelled = await closeVerificationCheckout(identity.repo, checkout, journal);
  }
  return cleanupCancelled && typeof close !== "boolean" ? { ...close, cancelled: "cleanup-permission", deferred: [] } : close;
}

async function measureOrReuseTip(
  intWt: string,
  commands: Record<string, string>,
  journal: Journal,
  opts: TipVerifyOptions & { identity?: TipIdentity },
  { tip, clean, cmdHash, capacity, tipEnvironment, identityFailure, openCheckout, earlyCheckout }: {
    tip: string; clean: boolean; cmdHash: string; capacity: RunCapacity; tipEnvironment?: TipEnvironment;
    identityFailure: (failure: Omit<Parameters<typeof appendIdentityFailure>[1], "branch" | "cmdHash" | "capacity" | "tipEnvironment">) => TipClose;
    openCheckout: () => ReturnType<typeof openVerificationCheckout>;
    earlyCheckout?: Awaited<ReturnType<typeof openVerificationCheckout>>;
  },
): Promise<boolean | TipClose> {
  const { identity } = opts;
  const history = journal.read();
  const last = lastVerifyCycle(history);
  const hasEngagement = history.some((row) => row.event === "run-start" || row.event === "run-resume");
  const gates = Object.keys(commands).filter((g) => g !== "tipTest");
  const tipOnlyTest = commands.test === undefined && Boolean(commands.tipTest);
  if (tipOnlyTest) gates.push("test");
  // Queue row 24 (D-2134 R2/Q6/Q7): carry requires tip, commands, every gate and capacity AND the stamped runner
  // and environment identity with a measured lifecycle on every row. An unstamped cycle re-verifies once.
  // Package content drift under equal lockfile and links is the declared residual, as in per-gate reuse.
  // A cycle a candidate answered never carries itself: that candidate's proof is read again below.
  const byCandidate = [...last?.evidenceByGate.values() ?? []].some((row) => row.candidateExecution !== undefined);
  const cached = last !== undefined && !byCandidate && !last.failed && !last.forgiven && last.tip === tip && last.cmdHash === cmdHash
    && gates.every((g) => last.gates.has(g))
    && last.capacities.every((recorded) => sameCapacity(recorded, capacity))
    && last.tipEnvironments.every((recorded) => sameTipEnvironment(recorded, tipEnvironment))
    && (!identity || !hasEngagement || isHeldTipCycle(history) || hasLockedTipClose(history, tip, cmdHash))
    && !dependencyLinkRefusal(identity?.repo ?? intWt);
  // A pair can be verified red and then green without either SHA or command hash changing (for
  // example, an external service or ignored fixture recovers). Delimit attempts explicitly so that
  // the earlier red cannot remain latched into the later complete green cycle.
  const { reuseCandidate } = opts;
  const candidate = reuseCandidate && identity && !cached && !dependencyLinkRefusal(identity.repo) && await sameNpmConfig(identity.repo, tip)
    ? publishedCandidateProof(journal.dir, history, commands, tip, capacity, verificationProtocol(process.env, identity.repo), commandsHash,
      (stamp) => sameTipEnvironment(stamp.tipEnvironment, tipEnvironment) && reuseCandidate(String(stamp.executionKey))) : undefined;
  const origin = candidate ? { candidateExecution: candidate.executionKey, candidateTask: candidate.taskId } : {};
  journal.append("tip-verify-start", undefined, { tip, cmdHash, capacity, tipEnvironment, gates, cached: clean && (cached || candidate !== undefined), ...origin });
  opts.signal?.throwIfAborted();
  if (candidate) {
    checkNodeRuntimes();
    journal.append("tip-verify-cached", undefined, { tip, cmdHash, capacity, tipEnvironment, gates, ...origin });
    for (const gate of gates) {
      journal.append("tip-verify", undefined, { ...reusedTipEvidence(gate === "test" ? candidate.test : {}), ...origin, gate, cmd: commands[gate]!,
        pass: true, exitCode: 0, cached: true, tip, cmdHash, capacity, tipEnvironment });
    }
    return { failed: false, expected: tip, identityFailed: false, deferred: [], tipEnvironment };
  }
  if (clean && cached) {
    checkNodeRuntimes();
    journal.append("tip-verify-cached", undefined, { tip, cmdHash, capacity, tipEnvironment, gates });
    // The skip must not read as a red. Every surface derives the tip's verdict from this cycle's
    // `tip-verify` events (cockpit derive.ts tipVerificationPassed: a run-end claiming "passed" with
    // ZERO events is fail-closed to FALSE), so a carried-forward green still journals its per-gate
    // pass — `cached: true` keeps it honest about not having re-run the command.
    for (const gate of gates) {
      const cmd = gate === "test" && commands.tipTest ? commands.tipTest : commands[gate]!;
      journal.append("tip-verify", undefined, { ...reusedTipEvidence(last.evidenceByGate.get(gate) ?? {}), gate, ...(tipOnlyTest && gate === "test" ? { tipOnly: true } : {}), cmd, pass: true, exitCode: 0, cached: true, tip, cmdHash, capacity, tipEnvironment });
    }
    return identity ? { failed: false, expected: tip, identityFailed: false, deferred: [], tipEnvironment } : false;
  }
  const battery = async (dir: string): Promise<{ tipFailed: boolean; deferred: DeferredVerdict[] }> => {
    let tipFailed = false;
    const deferred: DeferredVerdict[] = [];
    const deferVerdicts = identity !== undefined;
    for (const r of await runWithInterruptionSink(journalInterruption(journal, undefined), () => opts.signal
      ? cancellableTipBattery(dir, commands, journal.dir, opts.baseline, opts.signal, opts.evidence, deferVerdicts)
      : verifyIntegrationTip(dir, commands, journal.dir, opts.baseline, opts.evidence, { deferVerdicts }))) {
      checkNodeRuntimes();
      if (r.deferredVerdict) deferred.push(r.deferredVerdict);
      const measuredCapacity = (r as typeof r & { capacity?: RunCapacity }).capacity ?? capacity;
      const evidence = r.reused ? reusedTipEvidence(r) : {
        ...(r.originRunRoot ? { originRunRoot: r.originRunRoot } : {}),
        ...(r.cause ? { cause: r.cause } : {}),
        ...(r.evidenceReceipt ? { evidenceReceipt: r.evidenceReceipt } : {}),
        ...(r.evidenceReceipts ? { evidenceReceipts: r.evidenceReceipts } : {}),
        ...(r.evidenceAbsence ? { evidenceAbsence: r.evidenceAbsence } : {}),
        ...(r.durationMs !== undefined ? { durationMs: r.durationMs } : {}),
        ...Object.fromEntries(["nonce", "stdoutPath", "stderrPath"]
          .filter(key => r[key as keyof typeof r] !== undefined).map(key => [key, r[key as keyof typeof r]])),
      };
      const tipOnly = tipOnlyTest && r.gate === "test" ? { tipOnly: true } : {};
      if (r.pass) {
        // Q121s: a forgiven pass journals its fingerprints — honest about what was carried, never a silent green.
        journal.append("tip-verify", undefined, { ...evidence, ...tipOnly, gate: r.gate, cmd: r.cmd, pass: true, exitCode: r.exitCode, details: r.details, ...(r.reused ? { cached: true } : {}), ...(r.forgiven ? { forgiven: true, fingerprints: r.fingerprints, ...(r.baselineProvenance ? { baselineProvenance: r.baselineProvenance } : {}) } : {}), tip, cmdHash, capacity: measuredCapacity, tipEnvironment });
      } else {
        journal.append("tip-verify-failed", undefined, {
          ...evidence,
          ...tipOnly,
          gate: r.gate,
          cmd: r.cmd,
          exitCode: r.exitCode,
          fingerprints: r.fingerprints,
          artifact: r.artifact,
          ...(r.details ? { details: r.details } : {}),
          lastMergedTask: opts.lastMergedTask,
          tip,
          cmdHash,
          capacity: measuredCapacity,
          tipEnvironment,
        });
        tipFailed = true;
      }
    }
    return { tipFailed, deferred };
  };
  if (!identity) return (await battery(intWt)).tipFailed;
  const opened = earlyCheckout ?? await openCheckout();
  if (!opened.ok) return identityFailure({ started: true, expected: tip, ...opened });
  const { tipFailed, deferred } = await battery(opened.dir);
  const changed = await checkoutChange(opened.dir, tip, opened.h0);
  return changed
    ? identityFailure({ started: true, expected: tip, leg: "checkout", details: `verification checkout changed during the battery: ${changed}` })
    : { failed: tipFailed, expected: tip, identityFailed: false, deferred, tipEnvironment };
}

async function commitsAheadOfRef(base: string, head: string, cwd: string): Promise<string[]> {
  if (head === base) return [];
  const r = await shGit(`git log --reverse --format=%H ${shq(base)}..${shq(head)}`, cwd);
  return r.code === 0 ? r.stdout.trim().split("\n").filter(Boolean) : [];
}

async function commitsAheadOf(base: string, wt: string): Promise<string[]> {
  const head = await gitHead(wt);
  if (head === base) return [];
  const r = await shGit(`git log --reverse --format=%H ${shq(base)}..${shq(head)}`, wt);
  if (r.code !== 0) return [];
  return r.stdout.trim().split("\n").filter(Boolean);
}

// Gate reuse needs a commit-scoped token, but raw Git object ids also contain wall-clock commit
// metadata. Two byte-identical attempts in independent repositories therefore get different ids,
// which would make an otherwise observational daemon option change the journal. Canonicalize the
// task's commit series from the full tree at each commit plus its stable author/message identity.
// This still changes for content edits, reordered/squashed commits and empty commits, while remaining
// identical for the same logical commit series reproduced in another repository.
async function gateCommitSubject(base: string, head: string, wt: string): Promise<string> {
  const history = await shGit(
    `git log --reverse --format='%T%x00%an%x00%ae%x00%cn%x00%ce%x00%B%x1e' ${shq(base)}..${shq(head)}`,
    wt,
  );
  if (history.code !== 0) return head; // fail closed to the exact object id if canonicalization fails
  return createHash("sha256").update(history.stdout).digest("hex");
}

type WorktreeObservation =
  | { state: "READABLE"; signature: string }
  | { state: "UNREADABLE" };

type WorktreeComparison = "changed" | "unchanged" | "unreadable";

type WorkerProcessTree = "empty" | "running" | "unmeasurable";

// A CPU total cannot prove a tree empty: a newly launched live process can still have a measured
// total of zero at the host's clock resolution. This probe asks the narrower cardinality question
// OBS-737 needs. A readable process table with no marker root is measured empty; a failed or empty
// table is unmeasurable. Descendants are closed over PPID because not every child retains the
// dispatch-script marker in its own argv.
export async function observeWorkerProcessTree(marker: string, cwd: string): Promise<WorkerProcessTree> {
  // queue row 113: `ps` is not git, so the payload entry — the own-git entry's pin probes are two SYNC git spawns per call
  const snapshot = await shell("ps -Awwo pid=,ppid=,command=", cwd, 15_000, false, { looksOnly: true });
  if (snapshot.code !== 0) return "unmeasurable";
  const rows: { pid: string; ppid: string; command: string }[] = [];
  for (const line of snapshot.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/s.exec(line);
    if (match) rows.push({ pid: match[1]!, ppid: match[2]!, command: match[3]! });
  }
  if (rows.length === 0) return "unmeasurable";
  const tree = new Set(rows.filter((row) => row.command.includes(marker)).map((row) => row.pid));
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) {
      if (!tree.has(row.pid) && tree.has(row.ppid)) {
        tree.add(row.pid);
        grew = true;
      }
    }
  }
  return tree.size === 0 ? "empty" : "running";
}

interface ProcessRow { pid: number; ppid: number; command: string }

type SuitePidProbe = (pid: number) => number | undefined;

const pathAtOrBelow = (root: string, candidate: string): boolean => {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** Count full-suite roots in one process-table snapshot. The probes are arguments so the ownership
 * rules remain testable on hosts that forbid process inspection; production supplies cwd and the
 * inherited TICKMARKR_SUITE_PARENT marker from one batched async probe (suite-census.ts, queue row 103). */
export function countLiveSuites(
  snapshot: string,
  repoRoot: string,
  daemonPid: number,
  cwdForPid: (pid: number) => string | undefined,
  suiteParentForPid: SuitePidProbe,
): number {
  const rows: ProcessRow[] = [];
  for (const line of snapshot.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/s.exec(line);
    if (match && !match[3]!.startsWith("Z")) {
      rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[4]! });
    }
  }
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const ancestors = new Set<number>();
  for (let pid = daemonPid; pid && !ancestors.has(pid); pid = byPid.get(pid)?.ppid ?? 0) ancestors.add(pid);
  const descendants = new Set<number>([daemonPid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) if (!descendants.has(row.pid) && descendants.has(row.ppid)) {
      descendants.add(row.pid);
      grew = true;
    }
  }
  const root = realpathSync(repoRoot);
  // OBS-889 (run 3372): a bare-codex worker carries its whole prompt in argv and the prompt names the
  // runner ("…as a vitest test whose…"), so a finished interactive worker counted as a live suite and
  // held a task's gates for 9 min 46 s. A runner is named in a command's HEAD — `node <bin>`,
  // `npm test`, `npx vitest`, `sh -c npm test` — never 140 KB into it: read the first four tokens only.
  const candidates = rows.filter((row) => !ancestors.has(row.pid) && isRunnerCommand(row.command));
  const attributable = new Set(candidates.filter((row) => {
    if (descendants.has(row.pid)) return true;
    const cwd = cwdForPid(row.pid);
    if (cwd !== undefined && pathAtOrBelow(root, cwd)) return true;
    const suiteParent = suiteParentForPid(row.pid);
    if (suiteParent === daemonPid) return true;
    const parentCwd = suiteParent === undefined ? undefined : cwdForPid(suiteParent);
    return parentCwd !== undefined && pathAtOrBelow(root, parentCwd);
  }).map((row) => row.pid));
  // npm/npx + vitest + pool workers are one suite. Count only attributable suite processes with no
  // attributable suite ancestor, while still following ordinary non-suite parents between them.
  return [...attributable].filter((pid) => {
    for (let parent = byPid.get(pid)?.ppid; parent; parent = byPid.get(parent)?.ppid) {
      if (attributable.has(parent)) return false;
    }
    return true;
  }).length;
}

let liveSuiteCountForTests: ((repoRoot: string) => Promise<number>) | undefined;
export const setLiveSuiteCountForTests = (probe: (repoRoot: string) => Promise<number>): void => {
  liveSuiteCountForTests = probe;
};
export const resetLiveSuiteCountForTests = (): void => { liveSuiteCountForTests = undefined; };

/** Live full-suite roots attributable to this repository or this daemon. Ancestors are excluded so
 * a daemon invoked by vitest does not wait on its own test harness forever. */
export async function liveSuiteCount(repoRoot: string): Promise<number> {
  if (liveSuiteCountForTests) return liveSuiteCountForTests(repoRoot);
  // queue row 113: `ps` is not git, so the payload entry — the own-git entry's pin probes are two SYNC git spawns per call
  const snapshot = await shell("ps -Aww -o pid=,ppid=,state=,command=", repoRoot, 15_000, false, { looksOnly: true });
  if (snapshot.code !== 0) return 0;
  // row 103: one batched async probe per snapshot — a synchronous lsof/ps per pid held this loop 44–46 s
  const probes = await batchedProcessProbes(runnerPids(snapshot.stdout));
  return countLiveSuites(snapshot.stdout, repoRoot, process.pid, probes.cwd, probes.suiteParent);
}

const OBSERVE_CHUNK_BYTES = 64 * 1024;
const OBSERVE_BUDGET_BYTES = 256 * 1024 * 1024;
let observeBudgetBytes = OBSERVE_BUDGET_BYTES;

/** Test seam — exercise the production observer's total read bound with a small real tree. */
export function setObserveBudgetBytesForTests(bytes: number): void {
  observeBudgetBytes = bytes;
}

export function resetObserveBudgetBytesForTests(): void {
  observeBudgetBytes = OBSERVE_BUDGET_BYTES;
}

function isInsideWorktree(worktree: string, path: string): boolean {
  const fromRoot = relative(worktree, path);
  return fromRoot !== "" && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

function observedPath(worktree: string, path: string): string {
  const root = resolve(worktree);
  const fullPath = resolve(root, path);
  if (!isInsideWorktree(root, fullPath)) throw new Error(`observation path escapes worktree: ${path}`);
  return fullPath;
}

// Worker-controlled paths are never followed. A regular file is opened with O_NOFOLLOW and
// revalidated through its descriptor before its mode and bytes enter the signature. A symlink is
// identified by its link text only, and a target outside the worker worktree makes the observation
// unreadable. Every byte is charged to the one observation budget.
function hashObservedPath(hash: Hash, worktree: string, path: string, budget: number): number {
  const fullPath = observedPath(worktree, path);
  let entry;
  try {
    entry = lstatSync(fullPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    hash.update("missing\0");
    return 0;
  }
  if (entry.isSymbolicLink()) {
    const target = readlinkSync(fullPath);
    const targetPath = resolve(dirname(fullPath), target);
    if (!isInsideWorktree(resolve(worktree), targetPath)) {
      throw new Error(`symlink target escapes worktree: ${path}`);
    }
    const bytes = Buffer.byteLength(target);
    if (bytes > budget) throw new Error(`observation budget spent reading ${path}`);
    hash.update("symlink\0").update(target);
    return bytes;
  }
  if (!entry.isFile() || (entry.mode & 0o444) === 0) {
    throw new Error(`path is not a readable regular file: ${path}`);
  }
  const fd = openSync(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`path is not a regular file: ${path}`);
    hash.update("file\0").update(String(stat.mode & 0o777)).update("\0");
    const buffer = Buffer.allocUnsafe(OBSERVE_CHUNK_BYTES);
    let spent = 0;
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) return spent;
      spent += read;
      if (spent > budget) throw new Error(`observation budget spent reading ${path}`);
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
}

// Git output is worker-controlled in size too. The pipe closes after one byte beyond the remaining
// allowance; pipefail turns either a failed git probe or that truncated stream into UNREADABLE.
async function boundedGitObservation(command: string, worktree: string, budget: number): Promise<string | undefined> {
  if (budget < 0) return undefined;
  const result = await shGit(`set -o pipefail; ${command} | head -c ${budget + 1}`, worktree);
  if (result.code !== 0 || Buffer.byteLength(result.stdout) > budget) return undefined;
  return result.stdout;
}

// "No worktree delta" means no staged/unstaged/untracked bytes AND no commits beyond the task's
// dispatch base. Both reads are bounded and preserve the observer's third state: a failed probe is
// unreadable, never clean.
async function observeWorktreeDelta(base: string, worktree: string): Promise<WorktreeComparison> {
  let budget = observeBudgetBytes;
  const status = await boundedGitObservation(
    "GIT_OPTIONAL_LOCKS=0 git status --porcelain=v1 -z --untracked-files=all",
    worktree,
    budget,
  );
  if (status === undefined) return "unreadable";
  budget -= Buffer.byteLength(status);
  const ahead = await boundedGitObservation(
    `GIT_OPTIONAL_LOCKS=0 git rev-list --count ${shq(base)}..HEAD`,
    worktree,
    budget,
  );
  if (ahead === undefined || !/^\d+$/.test(ahead.trim())) return "unreadable";
  return status.length === 0 && ahead.trim() === "0" ? "unchanged" : "changed";
}

// The signature has four git-owned inputs: HEAD, staged blob/mode/path identity, porcelain path and
// state, and the set of worktree paths whose bytes Git cannot supply. Those paths contribute their
// filesystem identity, mode, symlink text, and content. A failed or over-budget leg is a third
// state; it can never be compared as unchanged.
async function observeWorktree(worktree: string): Promise<WorktreeObservation> {
  let budget = observeBudgetBytes;
  const hash = createHash("sha256");
  let contentPaths = "";
  for (const [label, command] of [
    ["head", "GIT_OPTIONAL_LOCKS=0 git rev-parse HEAD"],
    ["index", "GIT_OPTIONAL_LOCKS=0 git ls-files --stage -z"],
    ["status", "GIT_OPTIONAL_LOCKS=0 git status --porcelain=v1 -z --untracked-files=all"],
    ["content-paths", "GIT_OPTIONAL_LOCKS=0 git ls-files --modified --others --exclude-standard -z"],
  ] as const) {
    const view = await boundedGitObservation(command, worktree, budget);
    if (view === undefined) return { state: "UNREADABLE" };
    budget -= Buffer.byteLength(view);
    if (label === "content-paths") contentPaths = view;
    hash.update(label).update("\0").update(view).update("\0");
  }
  try {
    for (const path of new Set(contentPaths.split("\0").filter(Boolean))) {
      hash.update("content\0").update(path).update("\0");
      budget -= hashObservedPath(hash, worktree, path, budget);
      hash.update("\0");
    }
  } catch {
    return { state: "UNREADABLE" };
  }
  return { state: "READABLE", signature: hash.digest("hex") };
}

function compareWorktrees(before: WorktreeObservation, after: WorktreeObservation): WorktreeComparison {
  if (before.state === "UNREADABLE" || after.state === "UNREADABLE") return "unreadable";
  return before.signature === after.signature ? "unchanged" : "changed";
}

const CONTEXT_GLOB_CHARS = /[*?{[]/;
const MATERIALIZED_CONTEXT_BYTES = 256 * 1024 * 1024;

type MaterializedContextOutcome =
  | { kind: "keep"; entry: string }
  | { kind: "materialized"; entry: string; normalized: string; destination: string; bytes: number }
  | { kind: "missing"; path: string; reason: string };

function containedIn(root: string, path: string): boolean {
  const fromRoot = relative(resolve(root), resolve(path));
  return fromRoot === "" || (fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot));
}

function normalizeContextPath(entry: string): string | undefined {
  if (entry.includes("\0")) return undefined;
  const repositoryPath = entry.replace(/\\/g, "/");
  if (posix.isAbsolute(repositoryPath) || repositoryPath.split("/").includes("..")) return undefined;
  const normalized = posix.normalize(repositoryPath).replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) return undefined;
  return normalized;
}

function workerFilesystemEntries(worktree: string): string[] {
  const entries: string[] = [];
  const visit = (dir: string, prefix: string): void => {
    let dirents;
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      const rel = relative(worktree, dir).split(sep).join(posix.sep) || ".";
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`context filesystem observation failed at ${rel}: ${message}`);
    }
    for (const dirent of dirents) {
      if (dirent.name === ".git") continue;
      const rel = prefix ? `${prefix}/${dirent.name}` : dirent.name;
      entries.push(rel);
      if (dirent.isDirectory()) visit(join(dir, dirent.name), rel);
    }
  };
  visit(worktree, "");
  return entries;
}

function exactContextResolvesInWorktree(entry: string, normalized: string, worktree: string): boolean {
  const fullPath = join(worktree, normalized);
  try {
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink()) return false;
    if (stat.isDirectory()) return true;
    return !/\/+$/.test(entry) && stat.isFile() && worktreeHeadHasRegularBlob(worktree, normalized);
  } catch (error) {
    if (["EACCES", "ELOOP", "ENOENT", "ENOTDIR", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

function patternContextResolvesInWorktree(normalized: string, worktree: string): boolean {
  const match = filesGlob(normalized);
  return workerFilesystemEntries(worktree).some((path) => match(path));
}

function regularBlobObjectId(repoRoot: string, ref: string, normalized: string): string | undefined {
  let tree = "";
  try {
    tree = execFileSync("git", ["-C", repoRoot, "ls-tree", "-z", ref, "--", normalized], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
    });
  } catch {
    return undefined;
  }
  const row = tree.split("\0")
    .filter(Boolean)
    .map((line) => /^(\d{6}) (\w+) ([0-9a-f]+)\t([\s\S]*)$/.exec(line))
    .find((match) => match?.[4] === normalized);
  if (!row || row[2] !== "blob" || (row[1] !== "100644" && row[1] !== "100755")) return undefined;
  return row[3]!;
}

function worktreeHeadHasRegularBlob(worktree: string, normalized: string): boolean {
  return regularBlobObjectId(worktree, "HEAD", normalized) !== undefined;
}

function committedRegularBlob(repoRoot: string, normalized: string): { bytes: Buffer } | undefined {
  const objectId = regularBlobObjectId(repoRoot, "HEAD", normalized);
  if (!objectId) return undefined;
  try {
    const bytes = execFileSync("git", ["-C", repoRoot, "cat-file", "blob", objectId], {
      encoding: "buffer",
      maxBuffer: MATERIALIZED_CONTEXT_BYTES,
    });
    return { bytes };
  } catch {
    return undefined;
  }
}

function materializedContextDestination(root: string, task: Task, attempt: number, normalized: string): string {
  const key = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  const leaf = basename(normalized).replace(/[^A-Za-z0-9._-]/g, "_") || "context";
  const destination = join(root, task.id, `a${attempt}`, `${key}-${leaf}`);
  if (!containedIn(root, destination)) throw new Error(`materialized context destination escapes context subtree: ${normalized}`);
  return destination;
}

function ensureDirectoryWithoutSymlink(path: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    mkdirSync(path, { mode: 0o700 });
    stat = lstatSync(path);
  }
  if (stat.isSymbolicLink()) throw new Error(`materialized context destination ancestor is a symlink: ${path}`);
  if (!stat.isDirectory()) throw new Error(`materialized context destination ancestor is not a directory: ${path}`);
}

function ensureContainedContextParent(root: string, destination: string): void {
  const rootAbs = resolve(root);
  const destAbs = resolve(destination);
  if (!containedIn(rootAbs, destAbs)) throw new Error("materialized context destination escapes context subtree");
  const parent = dirname(destAbs);

  ensureDirectoryWithoutSymlink(rootAbs);
  const relParent = relative(rootAbs, parent);
  let current = rootAbs;
  for (const segment of relParent.split(sep).filter(Boolean)) {
    current = join(current, segment);
    ensureDirectoryWithoutSymlink(current);
  }

  if (!containedIn(realpathSync(rootAbs), realpathSync(parent))) {
    throw new Error("materialized context destination realpath escapes context subtree");
  }
}

function writeContainedContextFile(root: string, destination: string, bytes: Buffer): void {
  if (!containedIn(root, destination)) throw new Error("materialized context destination escapes context subtree");
  ensureContainedContextParent(root, destination);
  const fd = openSync(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

async function materializeContextEntry(
  repoRoot: string,
  worktree: string,
  contextRoot: string,
  task: Task,
  attempt: number,
  entry: string,
): Promise<MaterializedContextOutcome> {
  const normalized = normalizeContextPath(entry);
  if (!normalized) return { kind: "missing", path: entry, reason: "invalid-path" };

  if (exactContextResolvesInWorktree(entry, normalized, worktree)) return { kind: "keep", entry };

  const blob = committedRegularBlob(repoRoot, normalized);
  if (blob) {
    const destination = materializedContextDestination(contextRoot, task, attempt, normalized);
    writeContainedContextFile(contextRoot, destination, blob.bytes);
    return { kind: "materialized", entry: destination, normalized, destination, bytes: blob.bytes.length };
  }

  if (CONTEXT_GLOB_CHARS.test(entry)) {
    if (patternContextResolvesInWorktree(normalized, worktree)) return { kind: "keep", entry };
    return { kind: "missing", path: entry, reason: "unresolved-pattern" };
  }
  if (/\/+$/.test(entry)) return { kind: "missing", path: entry, reason: "unresolved-pattern" };

  return { kind: "missing", path: entry, reason: "no-committed-regular-blob" };
}

async function taskWithMaterializedContext(repoRoot: string, journal: Journal, worktree: string, task: Task, attempt: number): Promise<Task> {
  if (task.context.length === 0) return task;
  const contextRoot = resolve(journal.dir, "context");
  const context: string[] = [];
  for (const entry of task.context) {
    const prepared = await materializeContextEntry(repoRoot, worktree, contextRoot, task, attempt, entry);
    if (prepared.kind === "missing") {
      journal.append("context-missing", task.id, { path: prepared.path, reason: prepared.reason });
    } else {
      context.push(prepared.entry);
      if (prepared.kind === "materialized") {
        journal.append("context-materialized", task.id, {
          path: entry,
          normalized: prepared.normalized,
          destination: prepared.destination,
          bytes: prepared.bytes,
        });
      }
    }
  }
  return { ...task, context };
}

// OBS-1107: a refused pick is not lost work by that fact alone. A commit whose own change the
// destination already holds (content-empty, or a patch represented there under another hash) is
// accounted for and skipped; the carry stops only at a nonempty change the destination lacks.
async function cherryPickCommits(wt: string, commits: string[], keepHead: boolean, keepEmpty = false): Promise<{ carried: string[]; accounted: string[] }> {
  const carried: string[] = [];
  const accounted: string[] = [];
  for (const hash of commits) {
    const r = await shGit(`git cherry-pick ${keepHead ? "--ff " : ""}${keepEmpty ? "--allow-empty " : ""}--no-gpg-sign ${shq(hash)}`, wt);
    if (r.code === 0) {
      carried.push(hash);
      continue;
    }
    await shGit("git cherry-pick --abort", wt);
    if (!(await changeRepresented(wt, hash))) break;
    accounted.push(hash);
  }
  return { carried, accounted };
}

const PRESERVED_REF_PREFIX = "refs/tickmarkr/preserved/";
const preservedRefOf = (data: Record<string, unknown>): string | undefined =>
  [data.ref, data.preservedRef].find((v): v is string => typeof v === "string" && v.startsWith(PRESERVED_REF_PREFIX));

/** The attempt whose worker last launched into the task's current checkout; "unknown" once a
 * recreation replaced that tree without a new launch (recheck, gate-only restore) or when no
 * dispatch assignment is on record. Never the newest dispatch by itself. */
export function knownProducer(events: readonly JournalEvent[], taskId: string): PreserveProducer {
  let dispatched: PreserveProducer = "unknown";
  let producer: PreserveProducer = "unknown";
  for (const row of workerRoutingEvents(events, taskId)) {
    if (row.event === "task-dispatch") {
      const a = row.data.assignment as Partial<Assignment> | undefined;
      dispatched = typeof a?.adapter === "string" && typeof a?.model === "string"
        ? { channel: `${a.adapter}:${a.model}`, attempt: typeof row.data.attempt === "number" ? row.data.attempt : 0 } : "unknown";
    } else if (row.event === "worker-launch") producer = dispatched;
    else if (row.event === "worktree-recreation") producer = "unknown";
  }
  return producer;
}

/** Distinct author channels of the subject for task-done/status/board rows: "unknown" replaces every
 * unresolvable owner (legacy unattributed preservation, dispatch without assignment). */
const mergedAuthors = (authors: readonly string[]): string[] =>
  [...new Set(authors.map((a) => a.startsWith("unknown author") ? "unknown" : a))].sort();

/** Fold lifetime dispatch/carry evidence, independent of attempt budgets and routing exclusions.
 * Recreation rows name SOURCE hashes, so ownership is joined by stable patch identity. Each
 * attempt owns only what the next carry (or current subject) adds beyond its own incoming set.
 * Gate-only recreations do not start an attempt or transfer authorship to the restored seat.
 */
async function subjectAuthors(events: readonly JournalEvent[], taskId: string, wt: string, base: string, head = "HEAD"): Promise<string[]> {
  const cache = new Map<string, string | undefined>();
  const patches = async (commits: readonly string[]): Promise<Set<string>> => {
    const ids = new Set<string>();
    for (const commit of commits) {
      if (!cache.has(commit)) {
        const diff = await shGit(`git show --format= --binary ${shq(commit)}`, wt);
        if (diff.code !== 0) throw new Error(`cannot read author patch ${commit}`);
        const id = execFileSync("git", ["patch-id", "--stable"], {
          cwd: wt, input: diff.stdout, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
        }).trim().split(/\s+/)[0];
        cache.set(commit, id || undefined); // an empty commit authored no patch
      }
      const id = cache.get(commit);
      if (id) ids.add(id);
    }
    return ids;
  };
  type Attempt = { author: string; incoming: Set<string> };
  let current: Attempt | undefined;
  let previous: Attempt | undefined;
  let awaitingCarry = false;
  const owners = new Map<string, Set<string>>();
  // Preserved engine commits carry their producing attempt on the row; a row without one is legacy
  // and stays explicitly unknown rather than inheriting the seat that later carried the patch.
  const preservedOwner = new Map<string, string>();
  const attribute = (ids: Set<string>, attempt: Attempt | undefined) => {
    for (const id of ids) {
      if (attempt?.incoming.has(id)) continue;
      const authors = owners.get(id) ?? new Set<string>();
      authors.add(preservedOwner.get(id) ?? attempt?.author ?? "unknown author (missing task-dispatch assignment)");
      owners.set(id, authors);
    }
  };
  try {
    for (const row of workerRoutingEvents(events, taskId)) {
      const preserved = preservedRefOf(row.data);
      if (preserved) {
        // Only an engine preserve commit is owned by its row; a ref naming a worker's own commit keeps
        // that commit's dispatch attribution.
        const shown = await shGit(`git show -s ${shq(`--format=%H%n%s%n%(trailers:key=${PRESERVE_PRODUCER_TRAILER},valueonly)`)} ${shq(`${preserved}^{commit}`)}`, wt);
        const [commit, subject, trailer] = shown.stdout.trim().split("\n");
        if (shown.code === 0 && commit && subject === PRESERVE_COMMIT_SUBJECT) {
          // A row that merely mentions the ref (a park naming it) defers to the commit's own trailer;
          // only a commit with neither is legacy. A known owner is never downgraded by a later mention.
          const owner = typeof row.data.producer === "string" ? row.data.producer
            : trailer?.trim().replace(/ attempt \d+$/, "") || "unknown author (legacy unattributed preservation)";
          for (const id of await patches([commit])) {
            const prior = preservedOwner.get(id);
            if (prior === undefined || prior === "unknown" || prior.startsWith("unknown author")) preservedOwner.set(id, owner);
          }
        }
      }
      if (row.event === "task-dispatch") {
        previous = current;
        const a = row.data.assignment as Partial<Assignment> | undefined;
        current = { author: typeof a?.adapter === "string" && typeof a?.model === "string"
          ? `${a.adapter}:${a.model}` : "unknown author (missing task-dispatch assignment)", incoming: new Set() };
        awaitingCarry = true;
      } else if (row.event === "worktree-recreation") {
        const carried = await patches(Array.isArray(row.data.carried) ? row.data.carried as string[] : []);
        attribute(carried, awaitingCarry ? previous : current);
        if (awaitingCarry && current) current.incoming = carried;
        awaitingCarry = false;
      } else if (["worker-launch", "worker-result", "gate-result", "task-human"].includes(row.event)) {
        // The initial checkout has no recreation row. Once work/gates start, a later
        // recreation is a restore of this attempt, not the input of a new dispatch.
        awaitingCarry = false;
      }
    }
    const subject = await patches(await commitsAheadOfRef(base, head, wt));
    attribute(subject, current);
    return [...new Set([...subject].flatMap((id) => [...(owners.get(id) ?? [])]))];
  } catch (error) {
    // An unreadable history cannot silently remove an author from the exclusion set.
    return [`unknown author (${String(error)})`];
  }
}

// T7 (v1.86): the fatal handler must never eat the error it reports. Both journal calls are guarded,
// so a sink failure is reported ALONGSIDE the original error (console.error — the dispatcher's
// operator-visible line stays the one-line form), never instead of it: a read failure degrades the
// duplicate-run-end check to "unknown" and fails toward recording; the append is retried ONCE; and
// a persistently unwritable sink reports a crash naming the journal path and carrying NO terminal
// record, rather than fabricating an ended run on evidence the harness could not write. (OBS-313:
// with the sink dead the crash CAUSE is unrecordable — recorded as an observation, not papered over.)
export function recordFatalRunEnd(
  journal: Journal, runId: string, branch: string, err: unknown,
  graph?: RunGraph, phase = "setup", testProof?: typeof UNCONFIGURED_PROOF,
): TipProof | undefined {
  const original = err instanceof Error ? err.message : String(err);
  // A fatal close never finished a cycle: fresh/reused green is withheld, a recorded red still stands.
  let tipProof: TipProof = { kind: "incomplete" };
  let forgiven: ForgivenFingerprints[] = [];
  try {
    // Only the latest engagement can already own this terminal outcome.
    const events = journal.read();
    let from = events.length;
    while (from > 0) {
      const event = events[--from]!;
      if (event.event === "run-start" || event.event === "run-resume") break;
      if (event.event === "run-end") return undefined;
    }
    const latest = runEndTipProof(events.slice(from));
    tipProof = { ...latest, kind: latest.kind === "failed" ? "failed" : "incomplete" };
    // OBS-1123: the same fold the normal close records, so a crash never drops what a green carried.
    forgiven = forgivenFingerprints(events);
  } catch (readErr) {
    console.error(`tickmarkr ${runId}: journal read failed while recording the fatal run-end (${readErr instanceof Error ? readErr.message : String(readErr)}) — original error: ${original}`);
  }
  // A crash can land mid-dispatch. Resume re-pends every dispatched-but-unfinished task, so a running or
  // gated task is bucketed as the pending task resume will make it — pending, or blocked under a parked
  // dependency — and no task falls outside the five buckets every reader knows.
  const repended = graph && { ...graph, tasks: graph.tasks.map((t) =>
    t.status === "running" || t.status === "gated" ? { ...t, status: "pending" as const } : t) };
  const record = {
    runId,
    branch,
    done: graph?.tasks.filter((t) => t.status === "done").map((t) => t.id) ?? [],
    failed: graph?.tasks.filter((t) => t.status === "failed").map((t) => t.id) ?? [],
    human: graph?.tasks.filter((t) => t.status === "human").map((t) => t.id) ?? [],
    blocked: repended ? blockedTasks(repended).map((t) => t.id) : [],
    pending: repended ? pendingTasks(repended).map((t) => t.id) : [],
    phase,
    fatal: true,
    error: original,
    tipProof,
    ...(testProof && { testProof }),
    ...(forgiven.length ? { forgiven } : {}),
  };
  try {
    journal.append("run-end", undefined, record);
    return tipProof;
  } catch {
    // one retry below — the first failure is reported only if the retry also fails
  }
  const journalPath = join(journal.dir, "journal.jsonl");
  try {
    journal.append("run-end", undefined, record);
    return tipProof;
  } catch (retryErr) {
    console.error(`tickmarkr ${runId}: run crashed — no terminal record written; journal sink unwritable at ${journalPath} (${retryErr instanceof Error ? retryErr.message : String(retryErr)}) — original error: ${original}`);
  }
}

// OBS-777: the fleet fold cannot distinguish an orphan from another repository's live worker. Give
// it one repository-scoped snapshot instead: terminal journals are ended, and an open lifecycle is
// ended only when the shared lock predicate can prove its last recorded daemon pid dead.
function endedRunIdsForReconcile(repoRoot: string): Set<string> {
  const ended = new Set<string>();
  const dir = join(tickmarkrDir(repoRoot), "runs");
  if (!existsSync(dir)) return ended;
  let runIds: string[];
  try { runIds = readdirSync(dir); } catch { return ended; }
  for (const runId of runIds) {
    try {
      const events = Journal.open(repoRoot, runId).read();
      if (runHasEnded(events)) {
        ended.add(runId);
        continue;
      }
      if (recordedDaemonDead(events, runId)) ended.add(runId);
    } catch { /* incomplete or foreign run directory — it proves nothing */ }
  }
  return ended;
}

// Queue row 240 (D-2138): ownership comes only from dispatch rows in this checkout's runs directory.
async function removeJournaledTaskWorktrees(repo: string, owner: Journal, current: Journal, activeBranch?: string): Promise<void> {
  let events: JournalEvent[];
  try { events = owner.read(); }
  catch { return; } // Queue row 240 (D-2138): unreadable ownership proves no task checkout.
  const branch = activeBranch ?? events.find((e) => e.event === "run-start")?.data.branch;
  if (typeof branch !== "string") return;
  await cleanupRunWorktrees(repo, branch, {
    // Row 581: a removed task's worktree, branch and refs stay, at run end and in a later dead-run sweep alike.
    removeTaskIds: events.flatMap((e) => e.event === "task-dispatch" && e.taskId && !removedTasks(events).has(e.taskId) ? [e.taskId] : []),
    run: owner.runId, by: current.runId,
    // Queue row 391: a checkout stays while a worker of its task may still run in it.
    ...(owner === current ? { preflight: (task: string) => requireWorkersEnded(owner.dir, task) } : deadTaskGuard(repo, owner.dir, branch)),
    producer: (task) => knownProducer(events, task),
    append: (event, task, data) => {
      // Queue row 240 (D-2138): the recovery handle retains its terminal task reason without reopening the decision.
      const terminal = task && [...events].reverse().find((e) => e.taskId === task
        && ["task-human", "task-failed", "task-done", "task-dispatch"].includes(e.event));
      const reason = terminal && terminal.data.reason;
      owner.append(event, task, { ...data, ...(typeof reason === "string" ? { reason } : {}) });
    },
    failed: (data) => current.append("worktree-removal-failed", undefined, data),
  });
}

/** v2.56.0: installations that no checkout leads to any more. One that cannot be removed waits for `tickmarkr clean`. */
async function dropInstallations(repo: string, journal: Journal): Promise<void> {
  try { await removeInstallations(repo, installsOf(repo)); }
  catch (error) { journal.append("worktree-removal-failed", undefined, { dir: installsOf(repo), error: error instanceof Error ? error.message : String(error) }); }
}

async function sweepDeadRunWorktrees(repo: string, current: Journal): Promise<void> {
  let runs: string[];
  try { runs = readdirSync(join(tickmarkrDir(repo), "runs")); } catch { return; }
  for (const run of runs) {
    if (run === current.runId) continue;
    try {
      const owner = Journal.open(repo, run);
      if (!recordedDaemonDead(owner.read(), run)) continue;
      await removeJournaledTaskWorktrees(repo, owner, current);
    } catch { /* Queue row 240 (D-2138): unreadable ownership proves nothing and never refuses a start. */ }
  }
}

/** Run ids are time ordered, as in Journal.latestRunId. A missing or torn capture is no timing
 * evidence; use the newest readable baseline, never its verdicts, to size the next measurement. */
function newestCapturePriors(repoRoot: string, currentRunId: string): Record<string, unknown> | undefined {
  const runs = join(tickmarkrDir(repoRoot), "runs");
  if (!existsSync(runs)) return undefined;
  for (const run of readdirSync(runs).filter(name => name.startsWith("run-") && name !== currentRunId).sort().reverse()) {
    try {
      const prior = JSON.parse(readFileSync(join(runs, run, "baseline.json"), "utf8"));
      if (prior?.commands && typeof prior.commands === "object") return prior.commands;
    } catch { /* An interrupted capture has no measurement yet. */ }
  }
  return undefined;
}

function trackReviewMedians(repoRoot: string, runId: string) {
  const history = readReviewDurationHistory(repoRoot, { runId });
  const medians = new Map([...history.channels].map(([key, { medianMs }]) => [key, medianMs]));
  const samples = new Map<string, { ms: number; at: number; runOrder: number }[]>();
  // Match the journal reader's sample table for both historical and newly appended rows.
  const addSample = (row: JournalEvent, runOrder: number) => {
    if (row.event !== "gate-result" && row.event !== "review-no-verdict") return;
    const d = row.data ?? {};
    const { reviewer, seatDurationMs: ms } = d;
    if (typeof reviewer !== "string" || !reviewer.trim() || typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return;
    if (d.reused === true || d.replayedFromAttempt !== undefined || d.skipped === true || d.verdict === "skipped") return;
    const measured = row.event === "review-no-verdict" ? d.cause === "timeout"
      : d.gate === "review" && typeof d.pass === "boolean" && d.cause === undefined && d.noVerdict !== true && d.unparseable !== true;
    if (!measured) return;
    const kept = samples.get(reviewer) ?? [];
    kept.push({ ms, at: Date.parse(row.ts), runOrder });
    // At an equal timestamp the reader's stable sort uses the named run first, then descending run id.
    kept.sort((a, b) => a.at - b.at || a.runOrder - b.runOrder);
    if (kept.length > REVIEW_DURATION_SAMPLES) kept.shift();
    samples.set(reviewer, kept);
    return { reviewer, kept };
  };
  // The history provides medians but omits the raw samples needed to update them. Seed the rolling
  // window from the admitted journals at startup, then consume appends directly for the rest of the run.
  if (medians.size > 0) {
    const runsRoot = join(repoRoot, stateDirName(repoRoot), "runs");
    for (const [i, id] of [...history.runs].reverse().entries()) {
      const { events: rows } = readJournalSnapshot(join(runsRoot, id, "journal.jsonl"));
      for (const row of rows) addSample(row, id === runId ? 0 : i + 1);
    }
  }
  return {
    medians,
    record(row: JournalEvent) {
      const sample = addSample(row, 0);
      if (!sample) return;
      const sorted = sample.kept.map(({ ms }) => ms).sort((a, b) => a - b);
      const mid = sorted.length >> 1;
      const upper = sorted[mid]!;
      const lower = sorted[mid - 1]!;
      medians.set(sample.reviewer, sorted.length % 2 ? upper : lower + (upper - lower) / 2);
    },
  };
}

/**
 * T9 (staged writer): the pre-anchor closed reconciliation. Under the run lock the caller holds, take
 * approval serialization, settle every synced stack publication intent and every T7 preparation, and
 * refuse the resume on any park or contradiction. Recovery never CASes; refusals keep intent and spend.
 */
export async function reconcileStackBeforeAnchor(repoRoot: string, runId: string, journal: Journal,
  qualification: StackRefQualification, notify?: (message: string) => Promise<void>): Promise<StackReconcileOutcome[]> {
  const serialization = await acquireApprovalSerialization(repoRoot, runId);
  let parkedBefore: number;
  let outcomes: StackReconcileOutcome[];
  try {
    parkedBefore = journal.read().length;
    outcomes = await reconcileStackPublications(repoRoot, qualification, journal);
  } finally { serialization.release(); }
  // Every spent-claim park this reconciliation journaled is delivered once, naming its journal line and remedy.
  const rows = journal.read();
  for (let at = parkedBefore; at < rows.length; at++) {
    const row = rows[at]!;
    if (row.event !== "task-human" || row.data.cause !== "stack-spent-claim") continue;
    await notify?.(`tickmarkr ${runId}: ${row.taskId} parked at journal line ${physicalLine(rows, at)}: ${String(row.data.reason)} — ${String(row.data.remedy)}`);
  }
  const refuse = (why: string) => new Error(`refusing to resume ${runId}: ${why}`);
  for (const outcome of outcomes) {
    if (outcome.kind === "parked") {
      throw refuse(`stack publication ${outcome.transactionKey} is parked: ${outcome.reason} (locks: ${outcome.paths.join(", ") || "none"}); retry when ${outcome.retry}`);
    }
    if (outcome.kind === "refused") {
      throw refuse(`stack publication ${outcome.transactionKey} cannot be reconciled: ${outcome.reason} — remedy: ${outcome.remedy}`);
    }
  }
  return outcomes;
}

function refuseSupersededResume(journal: Journal): void {
  const successor = journal.successor();
  if (!successor) return;
  const report = successor.start && journal.supersessionReport(successor.runId, true);
  throw new Error(`refusing to resume ${journal.runId}: superseded by ${successor.runId}`
    + (report ? report.decisions + (report.repair ? `. ${report.repair}` : "") : ""));
}

function reportSupersession(prior: Journal, successorId: string): void {
  const { decisions } = prior.supersessionReport(successorId);
  if (decisions) process.stderr.write(`tickmarkr: warning: run ${prior.runId} superseded by ${successorId}${decisions}\n`);
}

export const STALE_RUNNING_RECOVERY = "Recompile the spec with `tickmarkr compile <src>` or resume the owning run with `tickmarkr resume <runId>`.";

export function assertFreshGraphHasNoRunningTasks(graph: RunGraph): void {
  // A fresh engagement has no workers of its own at admission.
  const ids = graph.tasks.filter(task => task.status === "running").map(task => task.id);
  if (ids.length) throw new Error(`refusing fresh run: stale running tasks ${ids.join(", ")}. ${STALE_RUNNING_RECOVERY}`);
}

export async function runDaemon(repoRoot: string, opts: RunOptions = {}): Promise<RunSummary> {
  const sleep: SleepObserver = {};
  requireDiskSpace(repoRoot, "start", opts.resume ? opts.runId : undefined);
  return withDiskMonitor(() => withSleepObserver(sleep,
    () => withNodeRuntimeObservations(() => runDaemonSession(repoRoot, opts, sleep), { fresh: true })));
}

async function runDaemonSession(repoRoot: string, opts: RunOptions, sleep: SleepObserver): Promise<RunSummary> {
  // Row 412 (D-2187 add.67, add.156): a task checkout's registration is asked of the run's repository
  const preserveWorktree = (cwd: string, producer: PreserveProducer) => preserveInRepository(cwd, producer, repoRoot);
  stripArtificialAnalysisKeyFromDaemon(); // queue row 407 (D-2187 add.35): first, before any child spawns
  // OBS-1045: a daemon launched from inside a leased command (a nested runner, an operator's test
  // shell) inherits its ancestor's lease token through the environment, and every gate it ran would
  // ride that lease instead of taking its own. Clear it at run-start so the first gate leases itself.
  if (process.env[COMMAND_LEASE_TOKEN_ENV]) {
    delete process.env[COMMAND_LEASE_TOKEN_ENV];
  }
  // D-2174 (queue row 267): a daemon started from a seat (a review seat's owned test, say) is no seat; clear the inherited
  // marker at run-start so nothing it launches is told apart as one.
  delete process.env[SEAT_MARKER_ENV];
  // Queue row 340 (D-2180): an inherited hc scope token ties whatever carries it to its launching terminal. Record its
  // presence (never the value), then delete it before any child spawns, keeping the HC pair as the core anchor. This
  // protects CHILDREN only: the daemon's own exec-time scope is outside process.env, so the daemon itself is detached
  // from that terminal only when launched under `env -u HC_SCOPE` — hence the warning below.
  const inheritedHcScope = opts.inheritedHcScope ?? hcScopePresent(process.env);
  delete process.env[HC_SCOPE_ENV];
  // v1.51 T2 / OBS-89 (v1.60): retired --quality env seam. Mode resolution owns premium routing;
  // route() no longer reads the retired env at all, so the old entrypoint scrub is gone with it.
  const adapters = opts.adapters ?? allAdapters();
  const driver: ExecutorDriver = opts.driver ?? new SubprocessDriver();

  // HARD-01/02: hold the run lock across the whole read-modify-write of graph.json. Acquire
  // BEFORE loadGraph; release in the finally below (every exit path, incl. throws).
  const runId = opts.runId ?? newRunId();
  // v1.53 T5: an unknown --supersedes id must fail BEFORE any run starts — Journal.open throws and
  // no lock, journal, or baseline for the new run has been created yet. Opened without a narrate
  // sink: the prior journal append below is silent bookkeeping, not this run's narration.
  const prior = opts.supersedes !== undefined ? Journal.open(repoRoot, opts.supersedes) : undefined;
  const resuming = opts.resume ? Journal.openForResume(repoRoot, runId) : undefined;
  const engagement = { host: ensureHostIdentity(), engagementId: randomUUID() };
  const lock = (() => {
    try { return acquireRunLock(repoRoot, runId, engagement); }
    catch (error) {
      // A live successor may own the claim. Give its durable decision precedence.
      if (resuming) refuseSupersededResume(resuming);
      throw error;
    }
  })();
  const endedRunIds = endedRunIdsForReconcile(repoRoot); // one snapshot for every sweep this caller makes
  // D10: the lock is this daemon's liveness record and already carries its pid; status prints that
  // identity beside the supervision row. The `orchestrator` tier belongs exclusively to the seated
  // supervisor, so a run never beats or stands down that seat's record on the daemon's behalf.
  // v1.54 T2: declared before the try so the finally can always deregister (a throw before
  // registration leaves it undefined — the guard below covers that path).
  let onTermination: ((sig: NodeJS.Signals) => void) | undefined;
  let stopQuietBeat: (() => void) | undefined;
  let journal!: Journal;
  let runStarted = false;
  let testProof: typeof UNCONFIGURED_PROOF | undefined;
  let settlingSplit = false;
  let publicationFailure: { error: unknown } | undefined;
  let taskLoopStarted = false;
  let graph!: RunGraph;
  let fatalPhase = "setup";
  let deliberateTermination = false;
  let runtimeStop: RuntimeChangedError | undefined;
  let diskStop: DiskSpacePause | undefined;
  let runtimeReap: Promise<void> | undefined;
  let signalReap: Promise<void> | undefined;
  /** A signal comes from outside this run, so it does not see the run's commands by itself. */
  const stopCommands = AsyncResource.bind(stopRuntimeCommands);
  let runEnded = false;
  const fatalStop = new AbortController();
  const hostStop = new AbortController();
  const runtimeAbort = new AbortController();
  const hostChecks = new Set<Promise<unknown>>();
  const inflight = new Map<string, Promise<void>>();
  const focusedAttempts = new Map<string, FocusedVerifyBroker>();
  const closeFocusedAttempt = async (taskId: string) => {
    const broker = focusedAttempts.get(taskId);
    if (!broker) return;
    try { await broker.close(); }
    finally { if (focusedAttempts.get(taskId) === broker) focusedAttempts.delete(taskId); }
  };
  const closeFocusedAttempts = () => Promise.allSettled([...focusedAttempts.keys()].map(closeFocusedAttempt));
  let retireFatalSlots: (() => Promise<void>) | undefined;
  let noTrailer: NoTrailerStreak | undefined; // queue row 396: the fatal close and a deliberate stop flush its deferred windows
  let branch = "";
  let releaseApprovalSerialization: (() => void) | undefined;
  let baselineCapture: Promise<void> = Promise.resolve();
  let baselineFailed = false;
  let awake: ReturnType<typeof startKeepAwake>;
  // Called only after THIS invocation successfully appends its run-end, with no await before
  // the post. Historical rows and post-end cleanup can never fund a second notification.
  const postRunEnd = (phase?: string): void => {
    if (!driver.postSync) return;
    const started = performance.now();
    let text = `tickmarkr ${runId}: run ended — verdict unknown — run tickmarkr status`;
    try {
      const { events, unreadableLines } = readJournalSnapshot(join(journal.dir, "journal.jsonl"));
      // queue row 282: status's readability rule — a nonblank line the parse dropped leaves the verdict unknown.
      if (unreadableLines.length) throw new Error("the journal holds an unreadable line");
      const basis = String(events.length);
      const snapshot = readOperatorState({ events, graph, basis,
        owed: { basis, fold: foldOwedChecks(events, repoRoot) } });
      // Status's synchronous git re-proofs cannot be interrupted here. If they overrun,
      // withhold the verdict once they return; an overrun must never claim GREEN.
      if (performance.now() - started <= 10_000) {
        text = snapshot.green ? `tickmarkr ${runId}: run ended GREEN`
          : `tickmarkr ${runId}: run ended NOT GREEN — done ${finishedTasks(snapshot).length}, failed ${snapshot.buckets.failed?.length ?? 0}, parked ${snapshot.buckets.human?.length ?? 0}, blocked ${snapshot.buckets.blocked?.length ?? 0}, pending ${snapshot.buckets.pending?.length ?? 0}, tip ${snapshot.currentTip === "passed" ? "passed" : snapshot.currentTip === "failed" ? "failed" : "absent"}, owed ${snapshot.debt}${phase ? `, crashed in ${phase}` : ""}`;
      }
    } catch { /* A broken status fold has no verdict, especially not a green one. */ }
    driver.postSync({ kind: "run-end", text });
  };
  try {
  if (resuming) refuseSupersededResume(resuming);
  if (prior) {
    const unresolved = unresolvedStackPublication(repoRoot, prior);
    if (unresolved) throw new Error(`refusing to supersede ${prior.runId}: ${unresolved.trim()} Run \`tickmarkr resume ${prior.runId}\` before starting a successor.`);
  }
  graph = loadGraph(repoRoot);
  let savedGraph = graph;
  let pendingGrantTasks = new Set<string | undefined>();
  let resumedPendingScopeGrants: string[] = [];
  const saveProjection = (projection: RunGraph) => {
    // Pending grants make their tasks schedulable in memory. A sibling's
    // projection must leave those tasks parked on disk until admission.
    const persisted = pendingGrantTasks.size === 0 ? projection : {
      ...projection,
      tasks: projection.tasks.map((task) => {
        if (task.status !== "pending" || !pendingGrantTasks.has(task.id)) return task;
        const status = savedGraph.tasks.find((candidate) => candidate.id === task.id)?.status;
        return status === "human" || status === "failed" ? { ...task, status } : task;
      }),
    };
    if (JSON.stringify(persisted) === JSON.stringify(savedGraph)) return;
    saveGraph(repoRoot, persisted);
    savedGraph = persisted;
  };
  if (!opts.resume) assertFreshGraphHasNoRunningTasks(graph);
  const originalGraphBytes = opts.resume ? undefined : readFileSync(join(repoRoot, stateDirName(repoRoot), "graph.json"));
  const durations = opts.reviewMedians === false ? undefined : trackReviewMedians(repoRoot, runId);
  const reviewMedians = durations?.medians;
  const observeJournalAppend = durations ? (event: JournalEvent) => {
    durations.record(event);
    opts.narrate?.(event);
  } : opts.narrate;
  const recoverResumePublications = () => journal.recoverPublications((prefix, audit) => {
    const recovery = planResumeGraph(loadGraph(repoRoot), journal, prefix, audit.data.releaseKey !== undefined);
    if (recovery.loadedHash !== audit.data.auditTarget
        || (audit.data.releaseKey !== undefined && audit.data.releaseTarget !== recovery.loadedHash)) {
      throw new Error(`refusing to resume ${runId}: staged graph audit names ${audit.data.auditTarget}, but the loaded graph resolves to ${recovery.loadedHash} — restore the staged target and resume`);
    }
    if (audit.data.releaseComplete === true
        && JSON.stringify(graphSpecIdentity(recovery.graph)) !== JSON.stringify({
          specPath: audit.data.specPath, specVersion: audit.data.specVersion,
        })) throw new Error(`refusing to resume ${runId}: staged graph audit has a contradictory spec identity`);
    const nextAudit = resumeGraphAudits(recovery).find((row) => row.event === "graph-rehash");
    if (!nextAudit || nextAudit.taskId !== audit.taskId
        || ["from", "to", "source", "approval", "replay", "loaded", "released"].some((key) => nextAudit.data[key] !== audit.data[key])
        || JSON.stringify(nextAudit.data.lines) !== JSON.stringify(audit.data.lines)
        || (audit.data.releaseComplete === true
          && JSON.stringify(recovery.incorporated ?? []) !== JSON.stringify(audit.data.incorporatedScope ?? []))) {
      throw new Error(`refusing to resume ${runId}: staged graph audit no longer matches its validated predecessor`);
    }
  });
  if (opts.resume) {
    journal = Journal.openForResume(repoRoot, runId, observeJournalAppend);
    const reportOrigin = (): boolean => {
      const origin = journal.supersessionStart();
      if (!origin) return false;
      reportSupersession(Journal.open(repoRoot, String(origin.data.supersedes)), runId);
      return true;
    };
    const originReported = reportOrigin();
    const before = journal.read();
    if (journal.hasPendingPublication() || pendingRemovalTransition(before)) {
      const serialization = await acquireApprovalSerialization(repoRoot, runId);
      try {
        try {
          recoverResumePublications();
        } catch (error) {
          if (!journal.read().some((row) => row.event === "run-start")) throw journal.initialStartRefusal(error);
          throw error;
        }
      } finally { serialization.release(); }
    }
    const durable = journal.read();
    if (!durable.some((row) => row.event === "run-start")) throw journal.initialStartRefusal();
    if (!originReported && !before.some((row) => row.event === "run-start")) reportOrigin();
    if (opts.graphChanged || pendingRemovalTransition(durable)) journal.assertReadableSplit();
  }
  // Queue row 220 (D-2111): a declared base is proven HERE — before any journal row (lock-reclaimed and
  // exit-cause included), the resume anchor checks, a worktree, the integration ref or baseline capture —
  // so a refusal leaves nothing; the finally releases the lock and repository claim. No base: unchanged.
  const declaredBase = graph.spec.base === undefined ? undefined
    : await proveDeclaredBase(repoRoot, runId, graph.spec.base, opts.resume === true);
  const declaredBaseRow = declaredBase ? { declaredBase: { ref: declaredBase.ref, via: declaredBase.via } } : {};
  // One bounded snapshot supplies every dispatch. On resume the current journal still participates
  // in the fold so its task-done/ordinary-approval events can retire older evidence, but findings it
  // produced are suppressed: same-run feedback already replays those bytes and must not deliver them
  // twice. Evidence from genuinely earlier runs remains available to a resumed fresh dispatch.
  const priorRunEvidence = readPriorRunEvidence(repoRoot, graph.tasks, { suppressRunId: runId });
  // GATE-FIX-4 defect 4 (no-op run refusal): a fresh run on a graph with nothing dispatchable used
  // to journal {run-start, run-end} with zero dispatches — and downstream readers (greenness exit,
  // status, notify) treat that run-end as completion, so an all-terminal graph "went green" having
  // done nothing. Refuse HERE, the earliest seam where the graph is known and BEFORE Journal.create
  // makes the run dir: no run-start row, no run dir, and the error exits nonzero through the CLI's
  // ordinary catch. Dispatchability reuses graph.ts's status math rather than restating it: a task
  // is dispatchable iff it is ready now (readyTasks) or can still become ready — pending with a
  // non-parked closure (pendingTasks), or unblocked later by gated residue.
  // FRESH runs only: a resume where everything is terminal already owns its run-end and keeps its
  // current replay-then-quiesce behavior (the run-narrate test pins run-resume → run-end).
  if (!opts.resume && readyTasks(graph).length === 0 && pendingTasks(graph).length === 0
      && !graph.tasks.some((t) => t.status === "gated")) {
    // Every pending task here is blocked-on-terminal by construction (pendingTasks(graph) is empty),
    // so the count is labeled truthfully instead of as still-runnable "pending".
    const counts = new Map<string, number>();
    for (const t of graph.tasks) {
      const bucket = t.status === "pending" ? "blocked-on-terminal" : t.status;
      counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    }
    const breakdown = counts.size === 0 ? "graph has zero tasks"
      : [...counts.entries()].map(([s, n]) => `${s} ${n}`).join(", ");
    throw new Error(
      `nothing to dispatch — no task is ready and none can become ready (${breakdown}). `
      + "Refusing to start a run that would journal run-start/run-end with zero dispatches. "
      + "Release parked tasks with `tickmarkr approve <runId> <taskId>`, or compile a fresh graph with `tickmarkr compile`.",
    );
  }
  // v1.51 T2: the routing mode resolves BEFORE any routing input is built — run flag > spec front-matter
  // > repo > global > default. The resolved cfg carries mode-compiled floors; route() never sees the mode.
  const globalDir = opts.globalDir ?? globalConfigDir();
  const capLayers = [join(globalDir, "config.yaml"), repoOverlayPath(repoRoot)];
  const rm = resolveRunMode(repoRoot, { flag: opts.mode, spec: graph.mode, globalDir });
  const cfg = rm.cfg;
  // Off by default: publish only a candidate whose own full test run on the exact merged commit is recorded.
  // A run that ever had it on keeps it: a later config edit cannot lower what this run publishes on.
  const candidateProof = cfg.gates?.stack?.candidateProof === true || (opts.resume === true && journal.read().some((row) =>
    (row.event === "run-start" || row.event === "run-resume") && typeof row.data.engagementKey === "string"));
  const engagementKey = candidateProof ? { engagementKey: engagement.engagementId } : {};
  // CANDIDATE-FINAL-REUSE: candidates and the final check run their commands in one shell environment, so one can answer the other.
  // Only while the setting is on now: a run that once had it still publishes tested commits, and checks its end as 2.39 did.
  const candidateFinal = cfg.gates?.stack?.candidateProof === true;
  const candidateWorlds = new Map<string, string>();
  const inTipShell = <T>(run: () => T): T => candidateFinal ? withPlainShell(run) : run();
  const { health, inventory } = await routingEvidence(repoRoot, cfg, adapters);
  const freshTestIntent = opts.resume ? undefined : resolveTestIntent(repoRoot, cfg);
  if (freshTestIntent && freshTestIntent.intent === undefined) {
    throw new Error(`refusing to start: unresolved test intent. ${TEST_INTENT_REMEDY}`);
  }
  const waiting = freshTestIntent?.commands.test === undefined ? undefined : watches(freshTestIntent.commands.test, repoRoot);
  if (waiting) throw new Error(`refusing to start: ${neverEnds(waiting)}`);
  const startupDiffCap = cfg.gates.diffCap ?? DEFAULT_DIFF_CAP;
  let gateConfig = cfg;
  // OBS-1199: the effective repair-selection default is resolved apart from the optional execution
  // budget, so an absent policy selects on every driver; a resume keeps what the run recorded.
  let repairSelection = repairSelectionEnabled(cfg);
  if (opts.resume) {
    const start = journal.read().find((e) => e.event === "run-start");
    const snapshot = start?.data.effectivePolicy;
    if (snapshot !== undefined && (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)
        || !("config" in snapshot) || !snapshot.config || typeof snapshot.config !== "object" || Array.isArray(snapshot.config))) {
      throw new Error("cannot restore malformed recorded execution policy");
    }
    const recorded = snapshot as { config?: { executionPolicy?: unknown } } | undefined;
    // Historical runs did not opt in; current settings cannot grant them a new allowance.
    cfg.executionPolicy = recorded?.config?.executionPolicy === undefined
      ? undefined : ExecutionPolicySchema.parse(recorded.config.executionPolicy);
    const recordedGates = (recorded?.config as { gates?: { repairSelection?: unknown } } | undefined)?.gates;
    if (recordedGates?.repairSelection !== undefined && typeof recordedGates.repairSelection !== "boolean") {
      throw new Error("cannot restore malformed recorded repair selection");
    }
    repairSelection = repairSelectionEnabled({ executionPolicy: cfg.executionPolicy, gates: recordedGates });
  }
  if (cfg.executionPolicy && driver.id !== "subprocess") {
    throw new Error("experimental executionPolicy currently requires the subprocess driver");
  }
  // Worker fan-out divides by the count in force; verification divides by one runner command holding a lease, so a changed
  // count leaves the baseline and every recorded verdict comparable. An exported cap still wins for verification.
  // `slots` is that count. Admission, fork budgets and the end check read it here, and only `sweepSlots` moves it once the run is on.
  const slotRows = opts.resume ? journal.read() : [];
  const toldBefore = opts.concurrency === undefined ? toldSlots(slotRows) : undefined;
  const asked: { requested: SlotRequest; source: SlotSource } = opts.concurrency !== undefined
    ? { requested: opts.concurrency, source: "flag" } : toldBefore ?? { requested: cfg.concurrency, source: "config" };
  let slots = asked.requested === "auto" ? 1 : asked.requested; // auto is decided over the replayed graph, below
  let slotCursor = 0; // from the first row: a request the last session did not live to answer is answered by this one
  return await runWithForkBudget(() => slots, async () => {
  const hostCapacity = resolvedCapacity();
  /** For a suite admitted while `others` are alive: an equal share each. Not the slot count, which a live change moves. */
  const conservativeCapacity = (others: number): RunCapacity => FORK_CAP_ENV in process.env
    ? hostCapacity : { cores: hostCapacity.cores, forkCap: deriveForkCap(others + 1, hostCapacity.cores) };
  const occupancyCapacity: RunCapacity = {
    cores: hostCapacity.cores,
    forkCap: FORK_CAP_ENV in process.env ? hostCapacity.forkCap : deriveForkCap(1, hostCapacity.cores),
  };
  return await runWithVerificationBudget(occupancyCapacity, async () => {
  // v1.51 T4: every dispatch provenance line begins with the mode and its source; when a pin won
  // the route (the final "→ " segment is a pin, not a degraded-to-auto tail) it names the mode it bypassed.
  const dispatchProvenance = (p: string): string =>
    `mode ${rm.mode.mode} (${rm.source})${p.split("→ ").pop()!.startsWith("pin ") && !p.includes("not re-tried") ? ` — pin bypasses mode ${rm.mode.mode}` : ""} · ${p}`;
  // v1.87 T2: one pool per seat role, built once. `channels` stays the WORKER pool — every routing
  // call below reads it exactly as before — while the judge, review and consult seats each receive
  // the pool their own deny scope allows, so routing.deny.workers benches a channel for dispatch
  // without also removing it from the seats that verify the work.
  const admission = admitFleet(repoRoot, rm, adapters, health, inventory, graph.tasks, opts.resume ? journal.read() : undefined);
  const pools = admission.pools;
  const authorChannels = discoverChannelIdentities(cfg, adapters, health);
  const channels = pools.worker;
  // v1.6 ROUTE-06: build the learned profile ONCE at startup (never per task, never in the comparator).
  // No preview — the daemon honors routing.learned:off and gets undefined; this snapshot is immutable
  // for the run, so this run's own telemetry never feeds back into its own routing.
  const profile = loadRoutingProfile(repoRoot, cfg);

  // v1.54 T2 (OBS-71): signal reaper — a killed daemon closes its own panes and releases the lock.
  // Every slot this run opens stays in liveSlots until closed: the worker path opens through
  // trackedDriver below, and gates/consults receive trackedDriver as THEIR driver, so their pane
  // opens/closes keep the ledger exact. Termination then closes exactly what is still live — and a
  // slot closed once (task-done, quota reroute, gate self-clean) can never be closed twice.
  const liveSlots = new Set<Slot>();
  // A driver handle identifies the physical slot even if a retry returns a new Slot object.
  const trustAnsweredSlots = new Set<string>();
  const workerOwners = new Map<Slot, { taskId: string; attempt: number; groupFile: string; marker: string;
    descendants: Map<number, string> }>();
  const reapReports = new Map<Slot, { processGroup: number | null; strays: number[]; survivors: number[] | null }>();
  const reapWorker = async (slot: Slot): Promise<void> => {
    const owner = workerOwners.get(slot);
    if (owner) {
      const processGroup = readOwnedProcessGroup(owner.groupFile);
      let survivors: number[] | null;
      const strays: number[] = [];
      let looks = 1;
      let session: string | undefined;
      try {
        const shared = processGroup !== undefined && [...workerOwners].some(([other, otherOwner]) =>
          other !== slot && liveSlots.has(other) && readOwnedProcessGroup(otherOwner.groupFile) === processGroup);
        if (shared) throw new Error(`worker group ${processGroup} is shared with another live attempt`);
        try { session = readFileSync(`${owner.groupFile}.session`, "utf8").trim() || undefined; } catch { /* pre-launch or older driver */ }
        let parent: { pid: number; startedAt: string } | undefined;
        try {
          const row = /^\s*(\d+)\s+(.+)$/.exec(readFileSync(`${owner.groupFile}.parent`, "utf8").trim());
          if (row) parent = { pid: Number(row[1]), startedAt: row[2]!.trim().replace(/\s+/g, " ") };
        } catch { /* a live dispatch root can still prove its parent */ }
        const others = [...workerOwners].filter(([other]) => other !== slot && liveSlots.has(other));
        const ownership: WorkerReapOwnership = {
          marker: owner.marker, signal: AbortSignal.any([hostStop.signal, fatalStop.signal]), leader: readGroupLeader(owner.groupFile), session, parent, descendants: owner.descendants, strays,
          excludedGroups: others.flatMap(([, other]) => {
            const group = readOwnedProcessGroup(other.groupFile);
            return group === undefined ? [] : [group];
          }),
          excludedWorktrees: others.map(([other]) => other.cwd).filter((cwd) => cwd !== slot.cwd),
        };
        survivors = await reapOwnedProcessGroup(processGroup, slot.cwd, ownership);
        looks = ownership.looks ?? 1;
      } catch (error) {
        journal.append("worker-process-reaped", owner.taskId, { slot: slot.name, attempt: owner.attempt,
          processGroup: processGroup ?? null, strays, survivors: null, error: String(error) });
        workerOwners.delete(slot); // one reap row per attempt: a later close never re-sweeps
        throw error;
      }
      reapReports.set(slot, { processGroup: processGroup ?? null, strays, survivors });
      journal.append("worker-process-reaped", owner.taskId, {
        slot: slot.name, attempt: owner.attempt, processGroup: processGroup ?? null, strays, survivors, ...(looks > 1 ? { looks } : {}),
      });
      // Every outcome retires the claim: one reap row per attempt, whatever the verdict.
      workerOwners.delete(slot);
      // Pre-launch and in-process drivers have no OS dispatch claim; their close owns retirement.
      // Once any dispatch ownership exists, an unreadable sweep must block the next gate.
      if (survivors === null && (processGroup !== undefined || session !== undefined || owner.descendants.size > 0)) {
        throw new Error(`worker group ${processGroup} cleanup unknown${looks > 1 ? ` (looked ${looks} times; the computer may be too busy)` : ""}`);
      }
      if (survivors && survivors.length > 0) throw new Error(`worker group ${processGroup} survivors: ${survivors.join(", ")}`);
    }
  };
  const closeSlot = (s: Slot): Promise<void> => closeLiveSlot(liveSlots, { close: async (slot) => {
    await reapWorker(slot);
    await driver.close(slot);
  } }, s);
  retireFatalSlots = async () => {
    for (const slot of Array.from(liveSlots)) {
      try { await closeSlot(slot); } catch { /* preserve the original fatal error */ }
    }
  };
  const budgetSlots = new Map<AbortSignal, Set<Slot>>();
  const trackedDriver: ExecutorDriver = {
    id: driver.id,
    interactive: driver.interactive,
    ...(driver.readSource ? { readSource: driver.readSource } : {}),
    ...(driver.describe ? { describe: driver.describe.bind(driver) } : {}),
    ...(driver.focus ? { focus: driver.focus.bind(driver) } : {}),
    slot: async (cwd, name, o) => {
      fatalStop.signal.throwIfAborted();
      const signal = executionSignal();
      signal?.throwIfAborted();
      const s = await driver.slot(cwd, name, o);
      liveSlots.add(s);
      if (signal) budgetSlots.get(signal)?.add(s);
      if (signal?.aborted || fatalStop.signal.aborted) {
        await withoutExecutionBudget(() => closeSlot(s));
        fatalStop.signal.throwIfAborted();
        signal?.throwIfAborted();
      }
      return s;
    },
    run: async (s, cmd) => {
      fatalStop.signal.throwIfAborted();
      checkNodeRuntimes();
      try { await driver.run(s, cmd); }
      catch (error) {
        checkNodeRuntimes(childCouldNotStart(error));
        throw error;
      }
    },
    waitOutput: (s, p, ms, o) => driver.waitOutput(s, p, ms, o),
    waitAgentStatus: (s, st, ms) => driver.waitAgentStatus(s, st, ms),
    status: (s) => driver.status(s),
    read: (s, n) => driver.read(s, n),
    ...(driver.sendKey ? { sendKey: driver.sendKey.bind(driver) } : {}),
    ...(driver.nudge ? { nudge: driver.nudge.bind(driver) } : {}),
    ...(driver.narrator ? { narrator: async (cwd: string, command: string, id?: string) => {
      const s = await driver.narrator!(cwd, command, id);
      liveSlots.add(s);
      return s;
    } } : {}),
    ...(driver.retireLostWatch ? { retireLostWatch: driver.retireLostWatch.bind(driver) } : {}),
    ...(driver.project ? { project: driver.project.bind(driver) } : {}),
    ...(driver.reconcile ? { reconcile: driver.reconcile.bind(driver) } : {}),
    notify: (m, o) => driver.notify(m, o),
    close: closeSlot,
    worktree: (r, b, base) => driver.worktree(r, b, base),
  };
  const absentCapabilities = new Set<string>();
  const noteCapabilityAbsent = (capability: string) => {
    if (absentCapabilities.has(capability)
        || journal.read().some((event) => event.event === "driver-capability-absent" && event.data.capability === capability)) return;
    absentCapabilities.add(capability);
    journal.append("driver-capability-absent", undefined, { driver: driver.id, capability });
  };
  // Termination (SIGINT/SIGTERM): record the daemon-controlled exit before closing every live slot,
  // reconcile owned panes against an EMPTY
  // desired set (herdr panes not in memory; panesToClose spares foreign names, watch panes, and
  // live/unknown other runs' panes by construction), release the run lock, then exit. There is still no run-end,
  // so stop-amend-resume keeps resuming; exit-cause distinguishes this deliberate stop from an
  // observer-classified abrupt death. keepPanes:"forever" (the
  // keep-everything debug override) preserves panes but still releases the lock and exits.
  let termSignal: NodeJS.Signals | undefined;
  let activeTipVerify: { controller: AbortController; settled: Promise<void> } | undefined;
  let abortRun: (err: Error) => void = () => {};
  const aborted = new Promise<never>((_, reject) => { abortRun = reject; });
  aborted.catch(() => { /* pre-handled: a signal after the loop drained must not crash as unhandled */ });
  let diskNoted = false;
  const noteDiskHeld = () => {
    if (!diskNoted) console.error(`tickmarkr ${runId}: disk space is low; no new attempt starts until space is freed`);
    diskNoted = true;
  };
  let diskWaiters = 0;
  /** A repair attempt needs a fresh checkout. While other tasks are still working it waits for space, because the
   * pause would end their workers. Once every running task waits here, the pause is the only way forward. */
  const diskRoom = async (path: string): Promise<void> => {
    diskWaiters++;
    try {
      while (diskSpaceLow(path) && inflight.size > diskWaiters) {
        noteDiskHeld();
        await new Promise((wake) => setTimeout(wake, APPROVAL_POLL_MS));
        fatalStop.signal.throwIfAborted();
        // A signal is ending this process. Failing here would record the interrupted task as failed.
        if (deliberateTermination) await new Promise(() => {});
        executionSignal()?.throwIfAborted();
      }
      executionSignal()?.throwIfAborted();
      requireDiskSpace(path, "task");
    } finally { diskWaiters--; }
  };
  let reaping = false;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const terminate = async (sig?: NodeJS.Signals, changed?: RuntimeChangedError | DiskSpacePause) => {
    stopQuietBeat?.();
    awake?.finish();
    termSignal = sig;
    deliberateTermination = true;
    // Row 396 (D-2187): a deliberate stop counts every window still deferred before exit, as late as it
    // can so a round merging during the reap is discharged first; it still writes no run-end.
    const countDeferred = () => {
      try { noTrailer?.flush(); } catch (error) {
        console.error(`tickmarkr ${runId}: deferred no-trailer windows could not be journalled (${error instanceof Error ? error.message : String(error)})`);
      }
    };
    if (!reaping) {
      reaping = true;
      try { journal?.append("exit-cause", undefined, { cause: "deliberate", signal: sig }); }
      catch (error) {
        console.error(`tickmarkr ${runId}: deliberate exit cause could not be journalled (${error instanceof Error ? error.message : String(error)})`);
      }
      // Stop the scheduler before the first awaited retirement. Otherwise a freed slot can fund a
      // new attempt while this reaper is still closing the old ones.
      const termination = changed ?? new Error(`terminated by ${sig}`);
      if (changed) {
        fatalStop.abort(changed);
        runtimeAbort.abort(changed);
        stopRuntimeCommands();
      }
      abortRun(termination);
      hostStop.abort(termination);
      await closeFocusedAttempts();
      await Promise.allSettled(hostChecks);
      if (activeTipVerify) {
        activeTipVerify.controller.abort(termination);
        await activeTipVerify.settled;
      }
      if (cfg.visibility.keepPanes === "forever") {
        for (const s of Array.from(liveSlots)) {
          try { await reapWorker(s); } catch { /* survivor evidence is retained by the reaper */ }
        }
      }
      if (cfg.visibility.keepPanes !== "forever") {
        for (const s of Array.from(liveSlots)) { // snapshot: failed closes restore membership for the next sweep
          try { await closeSlot(s); } catch { /* cosmetic — reconcile is the backstop */ }
        }
        try { await driver.reconcile?.(new Set(), runId, { endedRunIds }); } catch { /* cosmetic — visibility is never a gate */ }
      }
      countDeferred();
      if (changed) {
        await Promise.allSettled(inflight.values());
        await baselineCapture.catch(() => {});
        await Promise.resolve().then(() => driver.notify(`tickmarkr ${runId}: ${changed.message}`, { tier: "attention" })).catch(() => {});
      }
      // A disk pause rejects to the caller. Its outer finally owns the lock.
      if (changed instanceof DiskSpacePause) return;
      releaseRunLock(repoRoot); // the process dies at exit() below — the finally never runs on this path
    } else countDeferred(); // a second signal exits before the first reaper finishes
    await closeFocusedAttempts();
    awake?.close();
    // A check would go on without anybody who reads it. What it says now is no result, and this process does not hear it.
    if (sig) stopCommands();
    exit(changed ? 2 : sig === "SIGINT" ? 130 : 143);
  };
  onTermination = (sig) => {
    if (runtimeStop || diskStop) return;
    const ending = terminate(sig);
    signalReap ??= ending;
  };

  if (!opts.resume) journal = Journal.create(repoRoot, runId, observeJournalAppend);
  // OBS-1010 / v2.6.8 T1: a demotion the JOURNAL carries into this session is replayed as what it was
  // live — a SOFT preference (reviewer role only; the worker channel is untouched — channel-demotion is
  // the worker fold, replayExcludedChannels). The seat ranks last, even over prefer, and may still be
  // re-tried at the end of the rotation; a resume never hardens one strike into an exclusion. Retirement
  // is the only hard rule: two real no-verdict strikes put a seat out for the run
  // until readmitted, whatever prefer or history say. A launch-caused demotion an older
  // engine journaled is not replayed at all — neither soft nor hard.
  const demotedReviewers = replayedReviewerDemotions(journal.read());
  const reviewHistory = journal.read()
    .filter((event) => event.event === "gate-result" && event.data.gate === "review" && event.data.reused !== true && typeof event.data.reviewer === "string")
    .map((event) => event.data.reviewer as string);
  const collateralPath = join(journal.dir, "collateral.json");
  const pinnedCollateral = opts.resume ? readCollateralPin(collateralPath, runId) : undefined;
  // Capture this before this observer appends run-resume. A prior run-end belongs to a completed
  // lifecycle and must use the ordinary resume/redispatch rules; only an interrupted live attempt
  // owns reusable measurements or unclean-death residue.
  const resumeLifecycleOpen = opts.resume && !runHasEnded(journal.read());
  const branchEvent = opts.resume
    ? [...journal.read()].reverse().find((e) => (e.event === "run-start" || e.event === "run-end" || e.event === "merge") && typeof e.data.branch === "string")
    : undefined;
  const recordedBranch = typeof branchEvent?.data.branch === "string" ? branchEvent.data.branch : undefined;
  branch = recordedBranch
    ? branchEvent!.event === "merge" ? recordedBranch.slice(0, recordedBranch.lastIndexOf("--")) : recordedBranch
    : integrationBranch(cfg, runId);
  // 2.8.1 T3 (ANL-023 §7.3): the resume anchor. ONLY the run-start integration anchor marker
  // (`integrationAnchor: "journal"`) selects the journal anchor A; the shape of merge rows never chooses. A marked
  // resume refuses any ref not regular at the newest merge row's commit, or at the run-start base when no merge exists
  // (moved, symbolic, deleted, reset to an older published tip, unreadable), and any unreadable anchor: unlike the
  // superseded resume, it never adopts whatever the ref holds. An unmarked run resumes legacy-ref: E = the regular
  // commit the ref holds; a missing ref whose journal holds no merge row is created create-only at the run-start base
  // where a fresh run creates it (below).
  // Each anchor refusal throws here, before this resume journals anything (no exit-cause, lock-reclaimed or approval-refused
  // row), and leaves the ref as found — after the superseded check and the run-start read, which refuse first.
  let stackQualification = opts.stackPublication?.qualification;
  let resumedTip: string | undefined;
  let resumeAnchor: "journal" | "legacy-ref" | undefined;
  if (opts.resume) {
    const refuse = (why: string) => new Error(`refusing to resume ${runId}: ${why}`);
    const stackHistory = journal.read().some(row => row.event === "stack-join")
      || existsSync(join(journal.dir, "scratch-setup.json"));
    const qualification = stackQualification ?? (stackHistory || unresolvedStackPublication(repoRoot, journal)
      ? await qualifyStackRefBackend(repoRoot) : undefined);
    stackQualification = qualification;
    if (qualification) {
      await reconcileStackBeforeAnchor(repoRoot, runId, journal, qualification,
        (message) => driver.notify(message, { tier: "attention" }));
    }
    const anchor = integrationAnchor(journal.read());
    if (anchor && "unreadable" in anchor) throw refuse(`its journal names no readable published tip (${anchor.unreadable})`);
    const found = await readIntegrationRef(repoRoot, branch);
    if (anchor) {
      if (found.kind !== "regular" || found.commit !== anchor.anchor) {
        const at = found.kind === "regular" || found.kind === "symbolic" ? found.commit : undefined;
        throw refuse(`integration branch ${branch} does not hold its last published tip (${found.kind === "regular" ? "value" : found.kind}): `
          + `expected ${short(anchor.anchor)}, found ${short(at)}${found.kind === "symbolic" ? ` (symbolic to ${found.target})` : ""}`
          + ` — repair: ${integrationRepairText(found, branch, runId, anchor.anchor, repoRoot)}, then resume`);
      }
      resumedTip = anchor.anchor;
      resumeAnchor = "journal";
    } else if (found.kind === "regular" || (found.kind === "missing" && !journal.read().some((e) => e.event === "merge"))) {
      resumedTip = found.kind === "regular" ? found.commit : undefined;
      resumeAnchor = "legacy-ref";
    } else {
      // A symbolic ref resolving to F is made regular at its own value; anything else has no trusted tip to print.
      const repair = found.kind === "symbolic" && found.commit ? integrationRepairText(found, branch, runId, found.commit, repoRoot) : "restore the branch to the tip you trust";
      throw refuse(`integration branch ${branch} is ${found.kind === "missing" ? "missing while the journal records merges"
        : found.kind === "symbolic" ? `symbolic to ${found.target}${found.commit ? ` at ${short(found.commit)}` : ", which names no commit"}`
          : `unreadable: ${found.read}`} (${found.kind}) — repair: ${repair}, then resume`);
    }
  }
  // Row 581 (D-2187 add.632, add.669): no journal writer is enabled until the resume's graph
  // and statuses have replayed successfully. The lock may already be held or reclaimed on disk.
  // Serialize removal with approve's token check and append, including recovery of a partial removal.
  let launchEvents = journal.read();
  const needsRecovery = opts.resume && (opts.graphChanged || pendingRemovalTransition(launchEvents) || journal.hasPendingPublication());
  let resumeGraph = opts.resume && !needsRecovery ? planResume(loadGraph(repoRoot), journal, launchEvents, false) : undefined;
  if (needsRecovery || resumeGraph?.rows.length) {
    releaseApprovalSerialization = (await acquireApprovalSerialization(repoRoot, runId)).release;
    recoverResumePublications();
    launchEvents = journal.read();
    if (opts.graphChanged || pendingRemovalTransition(launchEvents)) journal.assertReadableSplit();
    resumeGraph = planResume(loadGraph(repoRoot), journal, launchEvents, opts.graphChanged === true);
  }
  const releaseGraph = resumeGraph?.release ?? (opts.graphChanged === true);
  if (resumeGraph?.comparison.comparable === false && !releaseGraph) {
    const { comparison: cmp, loadedHash } = resumeGraph;
    throw new Error(cmp.reason === "unbound"
      ? `refusing to resume ${runId}: journal has no recorded graph definition hash (older tickmarkr) — pass --graph-changed to override`
      : `refusing to resume ${runId}: graph changed since this run (recorded ${cmp.recorded} ≠ loaded ${loadedHash}) — pass --graph-changed to override`);
  }
  // Also under --graph-changed: this resume starts a new engagement, after which an older one's join cannot be restored.
  if (opts.resume && stackQualification && resumedTip) {
    const serialization = releaseApprovalSerialization ? undefined : await acquireApprovalSerialization(repoRoot, runId);
    try {
      await reconcileCandidateResume({ repo: repoRoot, journal, qualification: stackQualification }, branch, resumedTip,
        (base, head) => gateCommitSubject(base, head, repoRoot));
      launchEvents = journal.read();
    } finally { serialization?.release(); }
  }
  const plannedEvents = resumeGraph ? [...launchEvents, ...resumeGraph.rows] : launchEvents;
  const forAnotherTask = resumeGraph?.refused ?? [];
  const replayEvents = [...plannedEvents, ...forAnotherTask];
  pendingGrantTasks = new Set(pendingScopeGrants(replayEvents).map((row) => row.taskId));
  const startupActions = pendingDaemonApprovalActions(replayEvents);
  const releasedByResume = new Set<string>();
  const doneBySpec: string[] = [];
  let baseRef!: string;
  const baselinePath = join(journal.dir, "baseline.json");
  let baseline!: Baseline;
  let recapture = false;
  let baselineReady = false;
  let supersededBaseline: { bytes: Buffer; archive: string; reuse: boolean } | undefined;
  let recaptureCapacity: RunCapacity | undefined;
  let baselineRuntimeMismatch: Record<string, unknown> | undefined;
  let baselineRuntimeUnrecorded = false;
  const sessionRuntimes = readNodeRuntimes(repoRoot);
  const sessionNodeVersions = nodeVersions(sessionRuntimes);
  monitorNodeRuntimes(repoRoot, sessionRuntimes, () => runStarted && !deliberateTermination && !runEnded, current => {
    runtimeStop ??= new RuntimeChangedError(runId, sessionRuntimes, current);
    if (!runtimeReap) {
      journal.append(RUNTIME_CHANGED_EVENT, undefined, {
        recorded: runtimeStop.recorded, current: runtimeStop.current, reason: runtimeStop.message, resume: runtimeStop.resume,
      });
      console.error(`tickmarkr ${runId}: ${runtimeStop.message}`);
      runtimeReap = terminate(undefined, runtimeStop);
    }
    throw runtimeStop;
  });
  let baselineCapacityMismatch: Record<string, unknown> | undefined;
  let pendingSplit: ReturnType<typeof pendingRemovalTransition>;
  let initializedTip: string | undefined;
  const currentTestIntent = freshTestIntent ?? resolveTestIntent(repoRoot, cfg);
  const { commands } = currentTestIntent;
  const resumedIntent = opts.resume ? recordedTestIntent(launchEvents, currentTestIntent) : undefined;
  testProof = resumedIntent?.kind === "declared-no-tests" ? UNCONFIGURED_PROOF : undefined;
  // A recorded intent that no longer matches (drift, mismatch) refuses commandless publication. A legacy journal
  // recorded no intent: it gains no exemption and keeps its existing publication rules.
  // A fresh run reads its own recorded run-start below: a masked or malformed record refuses there too.
  let intentRefusesPublication = resumedIntent?.kind === "park" && resumedIntent.reason !== "legacy";
  const testIntentRefusal = `test: publication requires an executable test command or a matching recorded no-tests declaration. ${TEST_INTENT_REMEDY}`;
  // Keep the ordinary commandless skip for an owed fresh force so settlement can
  // report the outstanding execution. The intent guard still runs before publication.
  const testIntentGate = (freshForceOwed: boolean) =>
    intentRefusesPublication && commands.test === undefined && !freshForceOwed ? { testIntentRefusal } : {};
  // Continuing human-gate permission survives enactment; malformed, refused or unsound releases grant none.
  const validApproval = (e: JournalEvent) => e.event === "task-approved" && e.taskId !== undefined
    && approvalAction(e.taskId, e).authority !== "inert";
  // Phase 46 (RES-01/RES-02): the resume-state map is built ONCE here so execTask closes over it.
  // Empty Map on fresh runs — every seed below conditions on resume.get(t.id), never on opts.resume (the
  // GATE-08 lesson at the humanGate guard: condition on the data, not the code path). Dead-code
  // equivalence to the router.ts:194 profile⇒undefined pattern: no map entry ⇒ today's literal.
  const resume = opts.resume ? journal.replayResumeState() : new Map<string, ResumeState>();
  if (resumeGraph) {
    const start = launchEvents.find((e) => e.event === "run-start")!;
    baseRef = start.data.baseRef as string;
    graph = resumeGraph.graph;
    // Only ENOENT permits a missing-file recapture. Unparseable bytes stay untouched.
    // Only unmasked journaled commands can prove equality with the effective commands.
    const changedCommands = () => {
      const recorded = (typeof start.data.commands === "object" && start.data.commands !== null ? start.data.commands : {}) as Record<string, unknown>;
      return [...new Set([...Object.keys(recorded), ...Object.keys(commands)])]
        .filter((name) => recorded[name] !== commands[name] || String(recorded[name]).includes(MASK)).sort();
    };
    const requireMatchingCommands = () => {
      const changed = changedCommands();
      if (changed.length > 0) {
        throw new Error(`refusing to resume ${runId}: baseline recapture refused — effective commands differ from (or are masked in) run-start's journaled commands: ${changed.join(", ")}`);
      }
    };
    let baselineBytes: Buffer | undefined;
    try {
      baselineBytes = readRunFile(baselinePath);
      baseline = JSON.parse(baselineBytes.toString("utf8"));
      if (!isRecord(baseline) || !isRecord(baseline.commands)) throw new Error("malformed baseline");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        const baselineProvenance = isRecord(start.data.commands) && typeof baseRef === "string"
          && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(baseRef) && changedCommands().length === 0
          && (await shGit(`git cat-file -t ${baseRef}`, repoRoot)).stdout.trim() === "commit";
        const remedy = baselineProvenance
          ? `Stop writers and archive that file away from its canonical path. Run \`tickmarkr resume ${runId}\` using the recorded base ${baseRef} and matching unmasked commands.`
          : "Original baseline provenance is unavailable. Start a fresh run with `tickmarkr run --concurrency 1`.";
        throw new Error(`refusing to resume ${runId}: existing baseline.json is unreadable (${baselinePath}: ${error instanceof Error ? error.message : String(error)}) — it is never recaptured over. ${remedy}`);
      }
      requireMatchingCommands();
      recapture = true;
    }
    if (baselineBytes) {
      if (!Object.hasOwn(baseline, "nodeVersions")) {
        baselineRuntimeUnrecorded = !launchEvents.some(e => e.event === "baseline-runtime-unrecorded");
      } else if (!sameNodeVersions(baseline.nodeVersions, sessionNodeVersions)) {
        requireMatchingCommands();
        baselineRuntimeMismatch = { recorded: baseline.nodeVersions, current: sessionNodeVersions };
        recapture = true;
      }
    }
    if (baselineBytes && commands.test) {
      const baselineCapacity = baseline?.commands?.test?.capacity;
      const currentCapacity = resolvedCapacity();
      const current = readCapacity(currentCapacity);
      const recorded = readCapacity(baselineCapacity);
      const mismatch = {
        baselineCapacity: baselineCapacity === undefined ? null : baselineCapacity,
        currentCapacity,
        archive: null,
        consequence: "evidence stamped at another capacity is not forgiven, cached or replayed, and no covering leg is admitted",
      };
      if (current.state !== "present") {
        baselineCapacityMismatch = { ...mismatch, remedy: "none: the current capacity is unreadable" };
      } else if (recorded.state !== "absent" && !sameCapacity(baselineCapacity, current.capacity)) {
        if (changedCommands().length > 0) {
          baselineCapacityMismatch = { ...mismatch, remedy: "none: commands changed or masked" };
          // Admission can use the conservative budget. Make stamped entries incomparable
          // even there, while leaving unstamped entries and the saved capture intact.
          baseline = { ...baseline, commands: Object.fromEntries(Object.entries(baseline.commands).map(([name, entry]) =>
            [name, entry?.capacity === undefined ? entry : { ...entry, capacity: { forkCap: 0, cores: 0 } }])) };
        } else {
          recaptureCapacity = current.capacity;
          baselineCapacityMismatch = { ...mismatch, remedy: "recapture" };
          recapture = true;
        }
      }
    }
    if (baselineBytes && recapture) {
      const archives = readdirSync(journal.dir)
        .filter(name => /^baseline\.superseded-[1-9]\d*\.json$/.test(name))
        .sort((a, b) => a.length - b.length || a.localeCompare(b));
      const existing = archives.find(name => readRunFile(join(journal.dir, name)).equals(baselineBytes));
      const occupied = new Set(archives);
      let k = 1;
      while (occupied.has(`baseline.superseded-${k}.json`)) k++;
      const archive = existing ?? `baseline.superseded-${k}.json`;
      supersededBaseline = { bytes: baselineBytes, archive, reuse: existing !== undefined };
      if (recaptureCapacity && baselineCapacityMismatch) baselineCapacityMismatch.archive = archive;
      if (baselineRuntimeMismatch) baselineRuntimeMismatch.archive = archive;
    }
    baselineReady = !recapture && !!baseline?.commands;
    for (const [id, { status, startsOver, released, bySpec }] of resumeStatuses({ graph, events: replayEvents, actions: startupActions, retryFailed: opts.retryFailed })) {
      graph = setStatus(graph, id, status);
      if (released) releasedByResume.add(id);
      if (bySpec) doneBySpec.push(id);
      // A graph compiled again has lost what this run did. Without it, another run of the graph takes the task for one that the spec calls done.
      if (status === "done" && !bySpec && !hasRunEvidence(getTask(graph, id))) {
        graph = addEvidence(graph, id, { commits: replayEvents.flatMap((row) =>
          row.event === "merge" && row.taskId === id && typeof row.data?.commit === "string" ? [row.data.commit] : []) });
      }
      if (!startsOver) continue;
      // OBS-254: clear ATTEMPT AND CHANNEL STATE ONLY. Deleting the whole entry also deleted
      // upheldFeedback — the operator's funded brief — and the next dispatch advertised an empty
      // "fix these specifically" heading. A dispatch that died before worker-result then re-ran the
      // worker with the uphold's findings silently gone.
      const prior = resume.get(id);
      resume.set(id, {
        attempts: 0, tried: [],
        ...(prior?.suspectChannels ? { suspectChannels: prior.suspectChannels } : {}),
        ...(prior?.upheldFeedback ? { upheldFeedback: prior.upheldFeedback } : {}),
      });
    }
  }
  driver.journalWith?.(journal.append.bind(journal));
  process.on("SIGINT", onTermination);
  process.on("SIGTERM", onTermination);
  if (lock.reclaimed) {
    // T15: SIGKILL/the kernel/power loss cannot ask the dead daemon to append a cause. The next live
    // observer owns that classification: a reclaimed durable lock plus an open journal lifecycle is
    // positive residue of an unclean exit. A completed lifecycle is not mislabeled on later resume.
    if (resumeLifecycleOpen) {
      journal.append("exit-cause", undefined, {
        cause: "unclean", priorPid: lock.reclaimed.pid, evidence: "reclaimed-lock-with-open-journal",
      });
    }
    journal.append("lock-reclaimed", undefined, lock.reclaimed); // HARD-02 audit trail
  }
  // GATE-08 (v1.12): the humanGate guard consults this run's journaled approvals, not just the compiled
  // flag. Startup approvals seed the first scheduling pass; live approvals are folded at task
  // boundaries below so a sibling can release parked work without waiting for run-end + resume.
  //
  // OBS-1178: revalidate every open approval before anything can enact it. The decision fold already
  // gives an unsound one no effect; the approval-refused row records that answer and consumes it, so
  // every fold and every operator reads the task as still parked — a stale waive never satisfies a newer gate.
  const refuseApprovals = (taskId: string, reason: string, lines: number[],
    { rollbackBattery, planned }: { rollbackBattery?: boolean; planned?: boolean } = {}): void => {
    journal.append(APPROVAL_REFUSED, taskId, {
      reason, lines, ...(rollbackBattery ? { rollbackBattery } : {}),
      // An interruption here must not let a plain resume rewind the incoming spec
      // while the graph-changed audit is still waiting to be published.
      ...(planned && releaseGraph ? { graphChanged: true } : {}),
    });
    // planResumeGraph already excluded stale grants and owns the pending incorporation
    // audit. Replaying it before its removal and rehash rows land would split that audit.
    let projected = planned ? graph : applyScopeAmendments(graph, journal, false, releaseGraph);
    const status = journal.replayStatuses().get(taskId);
    if ((status === "human" || status === "failed") && !doneBySpec.includes(taskId) && projected.tasks.some((task) => task.id === taskId)) {
      projected = setStatus(projected, taskId, status);
    }
    if (!planned) saveProjection(projected);
    graph = projected;
  };
  const refuseStaleApprovals = (plannedEvents?: JournalEvent[]): boolean => {
    const staleByTask = staleApprovals(plannedEvents ?? journal.read());
    for (const [taskId, stale] of staleByTask) {
      // `lines` names the voided rows, so a sound decision beside a stale one survives the refusal.
      refuseApprovals(taskId, `stale or unbound decision refused before enactment — ${stale.reason}`, stale.lines, { planned: !!plannedEvents });
    }
    return staleByTask.size > 0;
  };
  for (const { taskId, data } of forAnotherTask) refuseApprovals(taskId!, String(data.reason), data.lines as number[], { planned: true });
  const startupRefused = refuseStaleApprovals(replayEvents) || forAnotherTask.length > 0;
  // The tasks whose human gate a person answered. A resume that released a changed task's park (its `engagement`) answered none, nor
  // did a decision on a park of another kind or on a failure: the task can have got its human gate since then.
  const answersGate = (e: JournalEvent, events: readonly JournalEvent[]): boolean =>
    e.data.engagement === undefined && e.data.failure === undefined && [undefined, "human-gate"].includes(answeredKind(e, events) as string | undefined);
  // An enacted approval goes on only for the task it named: one compiled into another since then waits for its own.
  const approved = new Set(decisionEvents(replayEvents, "current").filter(validApproval)
    .filter((e) => answersGate(e, replayEvents) && decidedOn(e, graph.tasks.find(({ id }) => id === e.taskId), replayEvents)).map((e) => e.taskId!));
  let approvalSweepCursor = launchEvents.length;
  const watchName = formatOwnedName({ role: "watch", taskId: "run", attempt: 0, runId });
  let watchSlot: Slot | undefined;
  let boardOpened = false; // WB-1: only a board this daemon placed is watched below
  // Leg-2 T7 M1 (OBS-988): a reopen first retires the ghost through the driver's seam so the narrator
  // launches a NEW pane; a driver that answers with the lost pane anyway (no seam, or a cache it
  // would not drop) has not reopened anything, and that answer is a FAILED reopen, never a success.
  const openBoard = async (ghost?: { slot?: Slot; pane: string }): Promise<{ ok: true; slot: Slot } | { ok: false; error: string }> => {
    try {
      if (ghost?.slot) await trackedDriver.retireLostWatch?.(ghost.slot);
      const slot = await trackedDriver.narrator!(repoRoot, watchCommand(runId), runId);
      if (ghost && slot.id === ghost.pane) {
        liveSlots.delete(slot); // the ghost again: no close is ever aimed at it
        return { ok: false, error: `narrator answered with the lost pane ${ghost.pane}` };
      }
      watchSlot = slot;
      boardOpened = true;
      return { ok: true, slot };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  const placeBoard = async (): Promise<Slot | undefined> => {
    if (!trackedDriver.narrator) {
      noteCapabilityAbsent("narrator");
      return undefined;
    }
    const placed = await openBoard();
    if (placed.ok) return placed.slot;
    journal.append("watch-placement-failed", undefined, { error: placed.error });
    console.error(`tickmarkr: narrator not opened: ${placed.error}`);
    return undefined;
  };
  // WB-1 (OBS-988): the daemon watches its own cockpit. A board is lost when its owner pid is dead, the
  // recorded arm has no presence, or its beat aged past the supervision stale bound with no owner pid
  // to consult. OBS-1110: a stale beat under a LIVE MATCHING OWNER — its pid answers and the arm it
  // claimed is present — is a slow board, not a lost one: journaled once per episode as
  // `watch-board-slow` and never spending a reopen. The beat and presence checks wait for the UI to
  // have armed (armId recorded) — a freshly reopened board that has not armed yet is not a second
  // loss. Reopens are bounded per run; past the bound the loss is journaled `boardless` and the
  // narrator is never called again.
  // Leg-2 T7 M2: one `watch-board-lost` row per LOSS. A loss is identified by the pane and pid the
  // owner record names; a reopen that fails leaves that record in place, so the next poll sees the
  // same loss, journals only its own reopen attempt, and the bound retires the run boardless from the
  // last failed attempt rather than from a repeated lost row.
  const MAX_BOARD_REOPENS = 3;
  let boardReopens = journal.read().filter((e) => e.event === "watch-board-reopened" || e.event === "watch-board-reopen-failed").length;
  let boardless = false;
  let journaledLoss: string | undefined;
  let journaledSlow: string | undefined;
  // Per claim: the next adoption offer, backed off (doubling from the poll cadence to a small cap) but
  // never exhausted; and whether a reservation is unresolved, so the loop must keep waking to watch it.
  const MAX_HELD_OFFER_GAP_MS = 4 * APPROVAL_POLL_MS;
  let heldOffer: { id: string; gapMs: number; nextAt: number } | undefined;
  let heldRetry = false;
  const boardHealth = (): { lost: Record<string, unknown> } | { slow: Record<string, unknown> } | undefined => {
    const owner = readWatchBoard(repoRoot, runId);
    if (!owner) return undefined;
    const named = { pane: owner.pane, ...(owner.pid !== undefined ? { pid: owner.pid } : {}) };
    const beat = owner.armId !== undefined ? readTierLiveness(repoRoot, "watch") : undefined;
    const row = beat?.state === "STALE" ? { ...named, beatAgeMs: beat.beatAgeMs } : named;
    if (owner.pid !== undefined && !isPidLive(owner.pid)) return { lost: row };
    if (owner.armId !== undefined && !existsSync(supervisionPresencePath(repoRoot, "watch", owner.armId))) return { lost: row };
    if (beat?.state === "STALE") return owner.pid !== undefined ? { slow: row } : { lost: row };
    return undefined;
  };
  // OBS-1172: a placement the driver HELD after an indeterminate split receipt has no slot here. While
  // the reservation stays unresolved the loop keeps polling it — even with every worker slot busy — so
  // a claim landing mid-task is seen. Once a live observer has claimed, the narrator is offered it
  // again, backed off per claim (doubling from the poll cadence to MAX_HELD_OFFER_GAP_MS) but never
  // exhausted: a listing that is unavailable or not yet showing the handle is retried until it proves
  // the board or the run ends; only success latches (the slot). The driver adopts the proven pane —
  // tracked from then on like any board — or keeps holding it, and never splits a second board over it.
  // This spends no reopen: nothing was lost.
  const adoptHeldBoard = async (): Promise<void> => {
    heldRetry = false;
    const owner = readWatchBoard(repoRoot, runId);
    if (watchSlot || owner?.pane !== "" || owner.retired) return;
    heldRetry = true;
    if (owner.pid === undefined || !isPidLive(owner.pid)) return; // unclaimed, or claimant dead: keep watching
    const id = `${owner.token}:${owner.pid}`;
    const now = Date.now();
    const offer = heldOffer?.id === id ? heldOffer : { id, gapMs: APPROVAL_POLL_MS, nextAt: now };
    if (now < offer.nextAt) { heldOffer = offer; return; }
    const adopted = await openBoard();
    if (adopted.ok) {
      heldOffer = undefined;
      heldRetry = false;
      journal.append("watch-board-adopted", undefined, { pane: adopted.slot.id });
      return;
    }
    heldOffer = { id, gapMs: Math.min(offer.gapMs * 2, MAX_HELD_OFFER_GAP_MS), nextAt: Date.now() + offer.gapMs };
  };
  const watchBoard = async (): Promise<void> => {
    if (boardless || !trackedDriver.narrator) return;
    if (!boardOpened) return adoptHeldBoard();
    const health = boardHealth();
    if (health && "slow" in health) {
      const identity = `${health.slow.pane}:${health.slow.pid}`;
      if (identity !== journaledSlow) {
        journaledSlow = identity;
        journal.append("watch-board-slow", undefined, health.slow);
      }
      return;
    }
    journaledSlow = undefined;
    if (!health) {
      journaledLoss = undefined;
      return adoptHeldBoard();
    }
    const loss = health.lost;
    const identity = `${loss.pane}:${loss.pid ?? ""}`;
    if (identity !== journaledLoss) {
      journaledLoss = identity;
      boardless = boardReopens >= MAX_BOARD_REOPENS;
      journal.append("watch-board-lost", undefined, { ...loss, ...(boardless ? { boardless: true } : {}) });
      if (boardless) return;
    }
    const attempt = ++boardReopens;
    // The ghost pane is gone: drop it from this run's live set so no close is ever aimed at it.
    const ghost = watchSlot;
    if (ghost) liveSlots.delete(ghost);
    watchSlot = undefined;
    const reopened = await openBoard({ slot: ghost, pane: loss.pane as string });
    if (reopened.ok) {
      journal.append("watch-board-reopened", undefined, { pane: readWatchBoard(repoRoot, runId)?.pane ?? reopened.slot.id, attempt });
      return;
    }
    boardless = attempt >= MAX_BOARD_REOPENS;
    journal.append("watch-board-reopen-failed", undefined, { pane: loss.pane, attempt, error: reopened.error, ...(boardless ? { boardless: true } : {}) });
    console.error(`tickmarkr: board not reopened (attempt ${attempt}): ${reopened.error}`);
  };

  // Reference rows are the durable source of truth; old journals establish one on first resume.
  const priorReference = opts.resume ? [...journal.read()].reverse().find(e =>
    ["host-reference", "host-reference-reset"].includes(e.event)
    && typeof e.data.medianMs === "number" && Number.isFinite(e.data.medianMs) && e.data.medianMs > 0) : undefined;
  let hostReferenceMs = priorReference?.data.medianMs as number | undefined;
  const hostSignal = (signal?: AbortSignal) => AbortSignal.any(
    [hostStop.signal, fatalStop.signal, signal, executionSignal()].filter((s): s is AbortSignal => !!s));
  const trackHost = <T>(promise: Promise<T>): Promise<T> => {
    hostChecks.add(promise);
    void promise.finally(() => hostChecks.delete(promise)).catch(() => {});
    return promise;
  };
  // OBS-1190: every admission poll still probes (the probe gates admission), but the journal keeps only
  // the first observation and each change of state or reference — healthy, degraded, unreadable,
  // recovered — the way suite-wait already dedupes by count. A steady wait no longer floods the journal.
  let journaledHost: string | undefined;
  const journalObservation = (taskId: string | undefined, observation: HostObservation, resuming: boolean) => {
    const state = observation.medianMs === null ? "unreadable"
      : hostReferenceMs !== undefined && hostDegraded(observation, hostReferenceMs) ? "degraded" : "healthy";
    const key = `${state}:${hostReferenceMs ?? ""}`;
    if (key === journaledHost) return;
    journaledHost = key;
    journal.append("host-observation", taskId, { ...observation, referenceMs: hostReferenceMs ?? null, resuming, state });
  };
  const recordReference = (observation: HostObservation) => {
    if (observation.medianMs === null) return;
    journal.append("host-reference", undefined, { ...observation });
    hostReferenceMs = observation.medianMs;
  };
  // Health and occupancy share a deadline, but only healthy occupancy gets the bounded fallback.
  const admitHost = async (taskId: string | undefined, signal: AbortSignal, initial?: HostObservation,
    resuming = false, gate?: GateName, onWait?: () => void): Promise<number> => {
    const startedAt = Date.now();
    let lastCount = -1;
    let observation = initial;
    let first = true;
    let resetEligible = resuming && hostReferenceMs !== undefined;
    for (;;) {
      signal.throwIfAborted();
      checkNodeRuntimes();
      const count = await liveSuiteCount(repoRoot);
      signal.throwIfAborted();
      const remaining = suiteWaitCeilingMs - (Date.now() - startedAt);
      // Reserve a full bounded batch, including the first observation under a shorter ceiling.
      // A clipped batch would manufacture an unreadable host at a healthy occupancy deadline.
      // Later polls retain the latest complete observation when a full batch no longer fits.
      const probeBudget = HOST_PROBE_SAMPLE_MS * HOST_PROBE_SAMPLES;
      if (!observation || (!first && remaining >= probeBudget)) {
        checkNodeRuntimes();
        observation = await withRuntimeCommandCleanup(() => observeHost(signal, probeBudget));
        checkNodeRuntimes();
        journalObservation(taskId, observation, resuming);
      }
      first = false;
      if (hostReferenceMs === undefined && observation.medianMs !== null) recordReference(observation);
      const degraded = hostDegraded(observation, hostReferenceMs);
      resetEligible &&= count === 0 && observation.medianMs !== null && degraded;
      if (!degraded && (count === 0 || resuming)) return count;
      onWait?.();
      if (degraded) journal.append("host-degraded", taskId, {
        ...observation, referenceMs: hostReferenceMs ?? null, ...(gate ? { gate } : {}), count, waitedMs: Date.now() - startedAt,
      });
      else if (count !== lastCount) journal.append("suite-wait", taskId, { count, ...(gate ? { gate } : {}) });
      lastCount = count;
      if (Date.now() - startedAt >= suiteWaitCeilingMs) {
        if (degraded) {
          if (resetEligible) {
            // Append BOTH medians before adoption. An unreadable sample or live suite vetoes reset.
            journal.append("host-reference-reset", undefined, {
              referenceMs: hostReferenceMs, medianMs: observation.medianMs, waitedMs: Date.now() - startedAt,
            });
            hostReferenceMs = observation.medianMs!;
            return count;
          }
          throw new HostDegradedError("host latency remained degraded or unreadable through suite-wait deadline");
        }
        journal.append("suite-wait-ceiling", taskId, { count, waitedMs: Date.now() - startedAt });
        return count;
      }
      await new Promise<void>((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); },
          Math.min(SUITE_POLL_MS, Math.max(0, suiteWaitCeilingMs - (Date.now() - startedAt))));
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
    }
  };
  const initializeHost = () => trackHost((async () => {
    const signal = hostSignal();
    checkNodeRuntimes();
    const observation = await withRuntimeCommandCleanup(() => observeHost(signal));
    checkNodeRuntimes();
    journalObservation(undefined, observation, !!opts.resume);
    if (hostReferenceMs === undefined) recordReference(observation);
    if (opts.resume || observation.medianMs === null) await admitHost(undefined, signal, observation, !!opts.resume);
  })());
  // Context carries attribution through gates and remote inference; only shell commands acquire.
  const commandLeases = new CommandLeases();
  const gateLimit = (gate: GateName): GateLimit | undefined => {
    if (gate === "review") return { limitMs: cfg.review.timeoutMs, limitSource: opts.resume ? "resume" : "run-start" };
    if (gate === "acceptance") return { limitMs: JUDGE_TIMEOUT_MS, limitSource: "default" };
    if (gate === "test") {
      const entry = baseline.commands.test;
      return { limitMs: effectiveCeilingMs(entry), limitSource: entry === undefined ? "default" : "baseline" };
    }
    return undefined;
  };
  const startGatePhase = (taskId: string, gate: GateName, data: Record<string, unknown>) =>
    journal.phaseStart(taskId, phaseForGate(gate), { gate, ...gateLimit(gate), ...data });
  // Only an unambiguous, currently open phase can attribute a command wait. Parallel siblings
  // deliberately leave gate absent; neither the last phase nor the last red is a safe substitute.
  const activeGatePhases = new Map<string, Set<GateName>>();
  const withCommandContext = <T>(taskId: string | undefined, run: () => Promise<T>, signal: AbortSignal | undefined = executionSignal()): Promise<T> => {
    let hostFailure: HostDegradedError | undefined;
    return runWithCommandLease((_command, execute) => {
      const active = taskId ? activeGatePhases.get(taskId) : undefined;
      const gate = active?.size === 1 ? [...active][0] : undefined;
      let waited = false;
      return commandLeases.run(async () => {
        if (hostFailure) throw hostFailure;
        let count: number;
        try { count = await trackHost(admitHost(taskId, hostSignal(signal), undefined, false, gate, () => { waited = true; })); }
        catch (error) {
          if (error instanceof HostDegradedError) hostFailure = error;
          throw error;
        }
        if (waited && taskId) {
          if (gate) startGatePhase(taskId, gate, { admitted: true });
          else journal.append("suite-admitted", taskId, {});
        }
        checkNodeRuntimes();
        if (count > 0) {
          const conservative = conservativeCapacity(count);
          journal.append("suite-budget", taskId, {
            count, occupancyCap: occupancyCapacity.forkCap, conservativeCap: conservative.forkCap,
          });
          return await runWithVerificationBudget(conservative, execute);
        }
        return await execute();
      }, (count) => {
        waited = true;
        journal.append("suite-wait", taskId, { count, ...(gate ? { gate } : {}) });
      }, SUITE_POLL_MS, signal ? AbortSignal.any([signal, runtimeAbort.signal]) : runtimeAbort.signal);
    }, () => runWithInterruptionSink(journalInterruption(journal, taskId), async () => {
      try {
        const result = await run();
        // Some command oracles turn launch errors into results. Admission failure still parks infra.
        if (hostFailure) throw hostFailure;
        return result;
      } finally { if (taskId) activeGatePhases.delete(taskId); }
    }));
  };

  /** v2.57.0: the main checkout has other versions than its lockfile names. Tasks get the named ones, and the base runs with those that are there, so nothing that fails at the base is an old failure for sure. */
  const outdatedMain = Object.keys(commands).length > 0 ? outdatedIn(repoRoot) : undefined;
  const forgivesNothing = (measured: Baseline): Baseline => outdatedMain?.old === undefined ? measured
    : { ...measured, commands: Object.fromEntries(Object.entries(measured.commands).map(([name, entry]) => [name, withReplacedPackages(entry, `${OUTDATED}${outdatedMain.old!.lockfile}`)])) };
  // A run from before 2.57.0 is resumed: nobody looked at the packages when its base was measured.
  if (baseline?.commands && !baseline.packagesCompared) baseline = forgivesNothing(baseline);
  const captureForEngagement = async (cwd: string, priors?: Record<string, unknown>): Promise<Baseline> => {
    checkNodeRuntimes();
    const captured = await withRuntimeCommandCleanup(() => captureBaseline(cwd, commands, {
      priors,
      ...(cwd === repoRoot ? {} : { lacks: (output: string) => missingHere(repoRoot, cwd, output, gitSync) }),
      evidence: runtimeCheckedEvidence(),
      onReceipt: checkRuntimeReceipt,
    }));
    checkNodeRuntimes();
    return { ...forgivesNothing(captured), packagesCompared: 3 };
  };
  const sayOutdated = (): void => {
    if (!outdatedMain) return;
    const { said, command, old } = outdatedMain;
    journal.append("outdated-packages", undefined, { said, command, ...old });
    console.error(`tickmarkr ${runId}: ${said}. ${old ? `The tasks get their own, and a failure from before this run counts as new. Run ${command}, best before a new run` : `Run ${command}: without it a check can fail for every task`}`);
  };

  let baselinePending = false;
  /** v2.56.0: the packages that a task names. `worker`: a failure is told by the gates of the attempt that brought it. */
  const givePackages = async (taskId: string, wt: string, stage: "worker" | "gates"): Promise<Provided> => {
    checkNodeRuntimes();
    const signal = hostSignal(), work = trackHost(provide(repoRoot, wt, { place: installsOf(repoRoot), signal,
      run: (command, cwd) => withRuntimeCommandCleanup(() => sh(command, cwd, INSTALL_TIMEOUT_MS, { onReceipt: checkRuntimeReceipt, signal })) }));
    await work.catch(() => {});
    fatalStop.signal.throwIfAborted();
    // A signal is ending this process. Failing here would record the interrupted task as failed.
    if (deliberateTermination) await new Promise(() => {});
    const provided = await work;
    checkNodeRuntimes();
    if (!provided.ok) journal.append("dependency-install", taskId, { ok: false, stage, cause: provided.cause, details: provided.error });
    else if (provided.installation && (stage === "gates" || !provided.installation.reused)) {
      const { commands: ran, durationMs, reused, lockfiles } = provided.installation;
      journal.append("dependency-install", taskId, { ok: true, stage, commands: ran, durationMs, reused, ...(lockfiles.length ? { lockfiles } : {}) });
    }
    return provided;
  };
  const ungiven = (taskId: string, { cause, error }: Extract<Provided, { ok: false }>): string => cause === "links"
    ? "environmental: node_modules link could not be re-asserted before gates (OBS-47)"
    : parkApprovalReason(taskId, `the packages of this task could not be installed, for a reason outside the task: ${error}`, { kind: "infra", failedGate: undefined, tombstone: false });
  const waitForBaseline = async (taskId: string) => {
    if (baselinePending) journal.append("baseline-wait", taskId, { baseRef });
    const signal = executionSignal();
    if (!signal) { await baselineCapture; return; }
    signal.throwIfAborted();
    // Capture is run-owned; stop this task waiting without cancelling another task's baseline.
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      baselineCapture.then(() => { signal.removeEventListener("abort", abort); resolve(); },
        (error) => { signal.removeEventListener("abort", abort); reject(error); });
    });
  };
  const satisfiedGates = opts.resume ? journal.replaySatisfiedGates(undefined, graph.tasks) : new Map<string, GateName>();
  const replayedGateResults = resumeLifecycleOpen
    ? journal.replayCurrentAttemptGateResults()
    : new Map<string, CurrentAttemptGateReplay>();
  if (replayedGateResults.size) {
    const read = readAccountingJournal(join(journal.dir, "journal.jsonl"));
    if (read.ok) {
      const checked = new Set<string>();
      for (const row of [...read.events].reverse()) {
        if (!row.taskId || checked.has(row.taskId) || row.event !== "gate-result" || row.data?.gate !== "test") continue;
        const current = replayedGateResults.get(row.taskId);
        if (!current || current.commit !== row.data.commit) continue;
        checked.add(row.taskId);
        // An ordinary replay would merge a task checkout. Its other gates retain their own evidence.
        if (keyedTest(row.data) || read.witnessed?.(row.data) !== undefined) current.results.delete("test");
      }
    }
  }
  for (const [taskId, action] of startupActions) {
    if (action.authority === "worker") replayedGateResults.delete(taskId);
  }
  // T7: the capacity THIS session resolved — read inside the run's fork budget, so it is the number
  // every shell this run spawns will divide the machine by. Recorded evidence from another session
  // is only reusable against this.
  const sessionCapacity: RunCapacity = resolvedCapacity();
  // R41: run-start/run-resume provenance — the protocol + effective lifecycle policy measured at
  // the repository root when this session began. Gate-result rows do NOT carry this value: each row
  // carries what run-gates measured for the task worktree the gate ran in (meta.verification), and
  // the replay guard below compares against a fresh measurement for the recreated worktree.
  const sessionVerification = verificationProtocol(process.env, repoRoot);
  // Queue row 397 (D-2187 add.23): replayed in the resume block below, after every refusal, so a refused
  // resume journals no channel-readmit row.
  let replayedExclusions = new Set<string>();
  // Stamp each daemon session, including resumes with changed configuration or CLI overrides.
  // Keep the loaded-config hash's existing meaning; resolved execution inputs are explicit beside it.
  // Journal.append applies the normal credential redaction to the readable policy snapshot.
  const slotsFor = (requested: SlotRequest, source: SlotSource, priority: ReadonlySet<string>): SlotDecision => decideSlots({
    requested, source, host: hostSlots(hostCapacity.cores), workerChannels: new Set(channels.map(channelKey)).size,
    profile: concurrencyProfile(graph, priority),
  });
  const slotDecision = slotsFor(asked.requested, asked.source, batteryPriority(startupActions.values()));
  slots = slotDecision.chosen;
  const sayCount = () => {
    if (toldBefore) process.stderr.write(`tickmarkr: concurrency ${toldBefore.requested} kept from ${toldBefore.source === "set" ? "run --set" : "this run's --concurrency"}; resume with --concurrency changes it\n`);
    for (const warning of slotDecision.warnings) process.stderr.write(`tickmarkr: warning: ${slotWarningText(warning, slotDecision)}\n`);
  };
  const sessionMetadata = {
    ...(launchHost(driver) ? { launchHost: launchHost(driver) } : {}),
    driver: driver.id,
    driverEvidence: driverEvidence(cfg, driver, opts.driverOverride),
    environment: runEnvironment(cfg, channels, health, {}, sessionRuntimes),
    distFingerprint: distFingerprint(),
    verification: sessionVerification,
    effectivePolicy: { config: cfg, concurrency: slots, concurrencyDecision: { ...slotDecision, ...(toldBefore ? { kept: true } : {}) }, driver: driver.id, commands },
    ...(admission.snapshot ? { adaptiveFleet: admission.snapshot } : {}),
    mode: rm.mode.mode,
    modeSource: rm.source,
  };
  // Queue row 340 (D-2180): exactly one journal row and one stderr line per admitted invocation, never the token.
  const warnInheritedScope = () => {
    if (!inheritedHcScope) return;
    journal.append("host-scope-inherited", undefined, { warning: HC_SCOPE_WARNING });
    process.stderr.write(`tickmarkr: warning: ${HC_SCOPE_WARNING}\n`);
  };
  // Protect an admitted engagement from its lifecycle row, including resume board placement.
  // Neither the child nor its observations may precede that row or be started on refusal.
  const startEngagement = () => {
    runStarted = true;
    if (deliberateTermination) return;
    onDiskPause(runId, error => {
      if (diskStop || deliberateTermination || runEnded) return;
      diskStop = error;
      try {
        journal.append(DISK_PAUSE, undefined, {
          reason: error.message, freeMiB: error.freeMiB, requiredMiB: error.requiredMiB, use: error.use,
          resume: `tickmarkr resume ${runId}`,
        });
      } finally {
        runtimeReap = terminate(undefined, error);
      }
    });
    stopQuietBeat = startQuietBeat(journal, engagement.engagementId, opts.quietBeatClock);
    return startKeepAwake(journal, sleep, opts.keepAwake);
  };
  if (resumeGraph) {
    const { loadedHash } = resumeGraph;
    const pending = pendingRemovalTransition(launchEvents);
    const audits = resumeGraphAudits(resumeGraph);
    const lastAudit = audits.reduce((at, row, index) => row.event === "graph-rehash" ? index : at, -1);
    const launchRehash = opts.graphChanged ? audits[lastAudit] : undefined;
    const releaseKey = !pending?.published && (launchRehash || pending && lastAudit !== -1)
      ? pending?.releaseKey ?? randomUUID() : undefined;
    for (const [index, row] of audits.entries()) {
      journal.append(row.event, row.taskId, row.event !== "graph-rehash" ? row.data : {
        ...row.data, resumeAudit: true, auditTarget: loadedHash,
        ...(releaseKey ? { releaseKey, releaseTarget: loadedHash, releaseComplete: index === lastAudit,
          ...(index === lastAudit ? {
            ...graphSpecIdentity(graph),
            ...(resumeGraph.incorporated?.length ? { incorporatedScope: resumeGraph.incorporated } : {}),
          } : {}) } : {}),
      });
    }
    // The planned graph can include a sibling edit. Publish its hash before
    // replacing the only copy of the materialized grant needed for recovery.
    if (startupRefused || graphDefinitionHash(savedGraph) !== loadedHash) saveProjection(graph);
    pendingSplit = pendingRemovalTransition(journal.read());
    replayedExclusions = journal.replayExcludedChannels(opts.readmit);
    resumedPendingScopeGrants = pendingScopeGrantLines(journal.read());
    journal.append("run-resume", undefined, {
      ...sessionMetadata,
      ...(resumedPendingScopeGrants.length ? { pendingScopeGrants: resumedPendingScopeGrants } : {}),
      ...(testProof && { testProof }),
      pid: process.pid, // v1.13 (VIS-11): record the live daemon pid for status liveness
      ...engagement, ...engagementKey, graphDefinitionHash: loadedHash, ...graphSpecIdentity(graph),
      integrationAnchor: resumeAnchor, // 2.8.1 T3: "journal" (E = A) or "legacy-ref" (E = the ref)
      ...(replayedExclusions.size > 0 ? { excludedChannels: [...replayedExclusions].sort() } : {}),
      ...(opts.retryFailed ? { retryFailed: true } : {}),
      ...(releaseGraph ? { graphChanged: true } : {}), // OBS-1073: the release is the engagement's
      ...declaredBaseRow,
    });
    // Row 550: the board draws a run from its own folder, so a resume leaves its tasks there. Only the board reads them.
    try { writeGraph(join(journal.dir, RESUMED_GRAPH), graph); } catch { /* the board keeps the tasks it had */ }
    awake = startEngagement();
    releaseApprovalSerialization?.();
    releaseApprovalSerialization = undefined;
    warnInheritedScope();
    sayCount();
    sayOutdated();
    await placeBoard();
    if (baselineRuntimeUnrecorded) journal.append("baseline-runtime-unrecorded", undefined, { current: sessionNodeVersions });
    if (baselineRuntimeMismatch) journal.append("baseline-runtime-mismatch", undefined, baselineRuntimeMismatch);
    if (baselineCapacityMismatch) journal.append("baseline-capacity-mismatch", undefined, baselineCapacityMismatch);
    if (recapture) {
      // Moved HEAD is never baseline authority: measure the journaled base in a detached checkout this
      // daemon owns, and publish by rename so any interruption leaves no baseline.json or a whole one.
      journal.append("baseline-recapture-start", undefined, { baseRef, commands, capacity: resolvedCapacity() });
      baselinePending = true;
      baselineCapture = withCommandContext(undefined, async () => {
        const parent = join(tickmarkrDir(repoRoot), WORKTREES_DIR);
        requireDiskSpace(parent, "baseline");
        mkdirSync(parent, { recursive: true });
        // A killed daemon never reaches the finally below; sweep checkouts whose owner is dead.
        for (const entry of readdirSync(parent)) {
          const owner = /^baseline-recapture-(\d+)-\w{6}$/.exec(entry)?.[1];
          const stale = join(parent, entry);
          if (owner && !scratchRefusal(repoRoot, stale, "baseline-recapture", Number(owner))) {
            await removeWorktree(repoRoot, stale, { registeredOnly: true });
          }
        }
        const pristine = mkdtempSync(join(parent, `baseline-recapture-${process.pid}-`));
        try {
          // the detached worktree capability (see addDetachedWorktree); a commondir moved while it ran is refused
          const added = await addDetachedWorktree(repoRoot, pristine, baseRef);
          if (added.code !== 0) throw new Error(`baseline recapture: journaled base ${baseRef} cannot be checked out: ${added.stderr.trim()}`);
          markScratch(repoRoot, pristine, "baseline-recapture", baseRef);
          const provided: Provided = outdatedMain?.old ? linkNodeModules(repoRoot, pristine, { force: true }) ? { ok: true } : { ok: false, cause: "links", error: "they cannot be linked" }
            : await trackHost(provide(repoRoot, pristine, installerOf(repoRoot, undefined, hostSignal())));
          if (!provided.ok) throw new Error(`baseline recapture: the packages of the recorded base are missing: ${provided.error}`);
          await initializeHost();
          const captured: Baseline = { ...await captureForEngagement(pristine, newestCapturePriors(repoRoot, runId)),
            provenance: { baseRef, capturedAt: new Date().toISOString() } };
          if (baselineRuntimeMismatch) {
            if (captured.refusal) throw new Error(`baseline recapture: ${captured.refusal}`);
            const invalid = Object.entries(captured.commands).find(([, entry]) => entry.invalidCause || entry.signalExit || entry.partial);
            if (invalid) throw new Error(`baseline recapture: ${invalid[0]} recorded no complete measurement`);
          }
          if (recaptureCapacity) {
            const measuredCapacity = captured.commands.test?.capacity;
            if (readCapacity(measuredCapacity).state !== "present" || !sameCapacity(measuredCapacity, recaptureCapacity)) {
              journal.append("baseline-recapture-unpublished", undefined, {
                currentCapacity: recaptureCapacity, measuredCapacity: measuredCapacity ?? null,
              });
              if (baselineRuntimeMismatch) throw new Error("baseline recapture: measured test capacity differs from the proposed capacity");
              return;
            }
          }
          if (supersededBaseline) {
            const archive = join(journal.dir, supersededBaseline.archive);
            if (!supersededBaseline.reuse) publishRunFile(archive, supersededBaseline.bytes);
            if (!readRunFile(archive).equals(supersededBaseline.bytes)) throw new Error(`baseline archive changed at ${archive}`);
          }
          publishRunFile(baselinePath, JSON.stringify(captured, null, 2), supersededBaseline?.bytes);
          baselineReady = true;
          baseline = captured;
          journal.append("baseline-recapture-complete", undefined, { provenance: captured.provenance });
          for (const warning of captured.warnings ?? []) journal.append("baseline-warning", undefined, { ...warning });
        } finally {
          await removeWorktree(repoRoot, pristine);
        }
      }).finally(() => { baselinePending = false; });
      void baselineCapture.catch(() => { baselineFailed = true; });
    } else if (Object.keys(commands).length > 0 || graph.tasks.some(t => ["pending", "running", "gated"].includes(t.status))) {
      // A terminal resume with no commands has no execution to admit.
      baselineCapture = initializeHost();
      void baselineCapture.catch(() => { baselineFailed = true; });
    }
  } else {
    baseRef = declaredBase?.start ?? await gitHead(repoRoot); // row 220: the proven commit is the run's base
    journal.append("baseline-start", undefined, { baseRef, commands, capacity: resolvedCapacity() });
    await placeBoard();
    // Record a terminal setup failure against its start if creating the ref fails.
    const integration = await ensureIntegration(repoRoot, branch, baseRef).then(
      (tip) => ({ tip }), (error: unknown) => ({ error }),
    );
    publishRunFile(join(journal.dir, "graph.json"), originalGraphBytes!);
    journal.append("run-start", undefined, {
      ...sessionMetadata,
      ...(inventory.probes.length ? { fleetRefreshSuggested: inventory.probes } : {}),
      pid: process.pid, baseRef, commands, testIntent: freshTestIntent?.intent, channels: channels.map(channelKey),
      channelsByRole: {
        worker: pools.worker.map(channelKey),
        judge: pools.judge.map(channelKey),
        review: pools.review.map(channelKey),
        consult: pools.consult.map(channelKey),
      },
      branch, ...engagement, ...engagementKey, graphDefinitionHash: graphDefinitionHash(graph), ...graphSpecIdentity(graph),
      integrationAnchor: "journal", // 2.8.1 T2: this run creates its branch at baseRef and journals every publication with `from`
      ...(prior && !("error" in integration) ? { runId, supersedes: prior.runId } : {}),
      ...declaredBaseRow,
    }); // graphDefinitionHash: T3 engagement identity (status+resume share it); pid: v1.13 (VIS-11) liveness; mode/modeSource: v1.51 T2; supersedes: v1.53 T5
    awake = startEngagement();
    if ("error" in integration) throw integration.error;
    if (freshTestIntent) {
      const recorded = recordedTestIntent(journal.read(), currentTestIntent);
      if (freshTestIntent.intent === "declared-no-tests" && recorded.kind === "declared-no-tests") testProof = UNCONFIGURED_PROOF;
      if (recorded.kind === "park" && recorded.reason !== "legacy") intentRefusesPublication = true;
    }
    initializedTip = integration.tip;
    // The start's append boundary has been released. Sample the predecessor before reverse bookkeeping.
    if (prior) {
      reportSupersession(prior, runId);
      const repair = prior.repairSupersessionReverse(runId);
      if (repair) throw new Error(`run ${prior.runId} superseded by ${runId}. ${repair}`);
    }
    warnInheritedScope();
    sayCount();
    sayOutdated();
    baselinePending = true;
    // Workers can run beside capture, but no gate may observe an absent or partial baseline.
    // Keep publication and warnings inside the same barrier as the suite's final verdict.
    baselineCapture = withCommandContext(undefined, async () => {
      // With no commands, capture is already complete: persist it before the probe can wait.
      // Otherwise a kill during startup can strand a resumable run without baseline.json.
      const emptyCapture = Object.keys(commands).length === 0 ? await captureForEngagement(repoRoot) : undefined;
      const placeholder = emptyCapture && Buffer.from(JSON.stringify({ commands: emptyCapture.commands }, null, 2));
      if (placeholder) {
        // This startup placeholder has no measurements. The completed publication below carries the stamp.
        publishRunFile(baselinePath, placeholder);
        baselineReady = true;
      }
      await initializeHost();
      // OBS-1123: the capture's identity and publication time ride the measurement every forgiveness reads.
      const captured: Baseline = { ...(emptyCapture ?? await captureForEngagement(repoRoot, newestCapturePriors(repoRoot, runId))),
        provenance: { baseRef, capturedAt: new Date().toISOString() } };
      publishRunFile(baselinePath, JSON.stringify(captured, null, 2), placeholder);
      baselineReady = true;
      baseline = captured;
      for (const warning of captured.warnings ?? []) journal.append("baseline-warning", undefined, { ...warning });
      // These warning-only command oracles also run on the pristine repo before gates begin.
      const warnings = await withRuntimeCommandCleanup(() => detectVacuousOracles(repoRoot, graph.tasks));
      checkNodeRuntimes();
      for (const w of warnings) journal.append("baseline-warning", w.taskId, { ...w });
    }).finally(() => { baselinePending = false; });
    // Attach a rejection handler immediately; gate and run-close awaits still propagate the error.
    void baselineCapture.catch(() => { baselineFailed = true; });
  }

  // OBS-1025 add.2 / OBS-1052 (Leg-2): run-gates retires a seat at two strikes in this run-scoped
  // no-verdict tally. execTask's badReviewers already excludes a seat after ONE strike within a task, so this map
  // is what bounds a seat that flakes once per task (or once per session) across the run. Seeded from the
  // journal's review-no-verdict rows — the same notes noteReviewEvent appends — so a resumed daemon keeps
  // the count; run-gates appends to it in place, exactly as it does demotedReviewers.
  // v2.6.8 T1: a launch failure never struck the live tally (run-gates), so a resume never seeds one.
  // Keep all no-verdict strikes, including closure mismatches; malformed deliveries also strike
  // unless they are delivered closure violations, matching the live tally.
  // Queue row 626: seed after resume appends its channel-readmit rows so the named seat can review this session.
  // A fresh run starts with an empty tally and needs no journal read before integration setup.
  const reviewNoVerdicts = replayedReviewNoVerdicts(resumeGraph ? journal.read() : [], pools.review);

  // Wait for the startup result outside the approval serializer, before dispatch.
  await awake?.ready;

  // OBS-547: ONE full per-task collateral prediction for the whole run, computed here — uncapped, and
  // handed whole to every scope gate below (never recomputed at a red, never the plan's 20-item view).
  // Persisted beside baseline.json and RELOADED on resume (same reason baseline is): the prediction is
  // pre-dispatch state, and rescanning a repository the run has since edited would let an offender flip
  // between predicted and missed across stop/amend/resume. Missing file (pre-OBS-547 journal) ⇒ scan and
  // pin it now, so every later resume of this run agrees with this one.
  const collateral = pinnedCollateral ?? collateralHits(graph.tasks, repoRoot);
  if (!pinnedCollateral) writeCollateralPin(collateralPath, collateral);

  // 2.8.1 T2 (ANL-023 §7.2): the published tip E — a daemon-lifetime value, advanced only by this daemon's own
  // compare-and-swap publications. No checkout of the integration branch exists.
  let published = resumedTip ?? initializedTip ?? await ensureIntegration(repoRoot, branch, baseRef);

  // v1.1 visibility: role-named slots; panes persist per keepPanes (attempt = v1 close-after-harvest)
  const keepOpen = cfg.visibility.keepPanes !== "attempt";
  // D-07 (HYG-09) fleet hygiene — ephemeral panes self-clean + done means gone. keepLlm decouples the
  // judge/review/consult panes from the worker-oriented keepOpen: they close when their result is read
  // unless the operator opts into "forever" (the keep-everything debug override). Reproduces the
  // leftover-judge-pane incident (under keepPanes:"run" the run-end sweep left them open until the end).
  const keepForever = cfg.visibility.keepPanes === "forever";
  const keepLlm = keepForever;
  const keptSlots: Slot[] = [];
  const runTag = runId.replace(/^run-/, ""); // full date-time — cross-run unique even across days
  // OBS-57: per-run in-run demotion — channels that burn consecutive no-trailer windows route around for later attempts.
  // v1.71 OBS-119: on resume, re-seed from the journal fold (replayedExclusions) before any dispatch.
  const demotedChannels = new Set(replayedExclusions);
  const noTrailerStreak = noTrailer = new NoTrailerStreak((taskId, ck, streak) => {
    // OBS-57: two consecutive no-trailer windows in one run demote the channel for later attempts.
    if (streak >= NO_TRAILER_DEMOTION_STREAK && !demotedChannels.has(ck)) {
      if (!deliberateTermination) checkNodeRuntimes();
      demotedChannels.add(ck);
      journal.append("channel-demotion", taskId, { channel: ck, streak });
    }
  });

  // OBS-17 T2: reconcile at every safe point — run start/resume (just journaled above), each task
  // terminal event, and run-end. The desired set is the pure journal fold (reconcile.ts); the driver
  // owns listing/parsing/closing. Cosmetic by contract: failures are swallowed and subprocess has no
  // reconcile (optional chain → no-op), so gates and the oracle suite never feel this. keepPanes
  // "forever" is the keep-everything debug override — it disables the sweep entirely.
  // OBS-1109: an interrupted attempt's pane is evidence — its nonce-bound trailer decides whether
  // the attempt is harvested, declined as foreign, or recovered — so the fold's run-resume clear
  // must not reach it before harvestInterruptedAttempt has read it and reaped its processes. Only a
  // resumed daemon can hold such an attempt: a fresh run's sweep is the baseline sweep.
  // OBS-1204: the set is FROZEN here, once, from the rows up to this daemon's own run-resume row: an
  // attempt launched after it is this daemon's own and reconciles exactly as in a fresh run. Each
  // frozen spare lapses for good once its harvest, decline or a superseding dispatch is journaled.
  const resumeInterrupted = new Map<string, { attempt: number; nonce: string }>();
  if (opts.resume) {
    const rows = journal.read();
    let resumedAt = rows.length - 1;
    while (resumedAt >= 0 && rows[resumedAt]!.event !== "run-resume") resumedAt--;
    const prior = rows.slice(0, resumedAt + 1);
    for (const t of graph.tasks) {
      const owned = interruptedAttempt(prior, t.id);
      if (owned?.launch) resumeInterrupted.set(t.id, { attempt: owned.attempt, nonce: owned.launch.nonce });
    }
  }
  const reconcile = async (sweep?: { spareLiveLlm?: boolean }) => {
    if (keepForever) return;
    try {
      const rows = journal.read();
      const desired = desiredPanes(rows, runId);
      for (const [taskId, frozen] of resumeInterrupted) {
        const owned = interruptedAttempt(rows, taskId);
        if (owned?.launch?.nonce !== frozen.nonce) resumeInterrupted.delete(taskId);
        else desired.add(formatOwnedName({ role: "worker", taskId, attempt: frozen.attempt, runId }));
      }
      // The watch pane is never the DRIVER sweep's candidate (panesToClose spares role "watch":
      // herdr's watches bookkeeping lives in close(), and a raw pane-close in the sweep would
      // leave narrator() a stale cache) — the driver always sees it as desired; its lifecycle is
      // decided here from the fold alone.
      const spared = new Set([...desired, watchName]);
      if (driver.id !== "rex") await endLeftSeats(repoRoot, desired, runId, { ...sweep, endedRunIds }, (...row) => journal.append(...row));
      await driver.reconcile?.(spared, runId, { ...sweep, endedRunIds, repoRoot });
      // OBS-103: when the fold retires the watch (run-end boundary), close the narrator. The
      // decision keys on the run identity in the pane name — narrator() adopts a prior daemon
      // instance's pane under the same owned name, so a stop→resume cycle's leftover narrator
      // closes exactly like one this instance opened. A narrator carrying a non-canonical name
      // (no run identity) is never this run's to sweep.
      if (watchSlot && watchSlot.name === watchName && !desired.has(watchName)) {
        const w = watchSlot;
        await trackedDriver.close(w);
        watchSlot = undefined;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      journal.append("watch-cleanup-failed", undefined, { error: reason });
      console.error(`tickmarkr: ${reason}`);
    }
  };
  // run start/resume boundary: nothing in flight, so the sweep takes this run's judge/review/consult
  // panes too. OBS-777: the one startup snapshot lets it reclaim only older runs proven ended, while
  // every live or unknown run remains spared.
  await reconcile();

  if (!keepForever) await sweepDeadRunWorktrees(repoRoot, journal);
  await dropInstallations(repoRoot, journal);

  // v1.4 self-reference guard: a random nonce on the worker trailer AND exit marker. Displayed
  // source/diffs (e.g. a worker editing tickmarkr's own prompt.ts/daemon.ts) can't know it, so an echoed
  // TICKMARKR_RESULT/TICKMARKR_EXIT literal can never premature-harvest the worker. Quote-split keeps the
  // echoed command line itself from matching the marker it prints.
  //
  // v1.13 (VIS-09 safety, 43-02): the nonce is per-ATTEMPT, declared at the top of the attempt loop
  // below — NOT here at run scope. A run-scoped nonce is a latent hazard: HerdrDriver.read() is
  // `pane read --lines 1000` over scrollback and SubprocessDriver never clears s.buf, so any transcript
  // retention across attempts would let attempt N harvest attempt N-1's TICKMARKR_RESULT out of scrollback
  // as its OWN completion — silently LYING about a worker's outcome. Pinned by the stale-trailer oracle
  // in tests/run/daemon.test.ts ("a retained prior-attempt trailer cannot complete a retry"); a future
  // hoist back to run scope reddens it.
  // merges are serialized: each is a compare-and-swap from E, and its rows land in publication order (task-done
  // immediately before its merge row, which names its own commit and the E it was published from).
  let mergeChain: Promise<void> = Promise.resolve();
  type CandidateRequest = {
    subject: string;
    attempt: number;
    base: string;
    wt: string;
    control?: GateCandidateControl;
    singleExecution?: boolean;
    recheck?: boolean;
    enterTestPhase?: () => void;
    observe?: (gates: GateResult[]) => void;
  };
  type Publication = (MergeOutcome & { candidatePark?: Record<string, unknown> }) | { candidateRed: GateResult; lentBy?: string; unrecorded?: true } | { settledPark: true };
  const publishDirect = async (taskBranch: string, t: Task, gated: string, done: Record<string, unknown>, ancestorOnly?: true): Promise<Publication> => {
    fatalStop.signal.throwIfAborted();
    executionSignal()?.throwIfAborted();
    journal.phaseStart(t.id, "merge");
    const setDone = () => {
      // Row 396 (D-2187): the all-green work is published, so its harvested window is discharged here,
      // before any fallible projection or telemetry can strand it deferred for the run-end flush.
      noTrailerStreak.roundEnded(t.id, "merged");
      graph = setStatus(graph, t.id, "done");
      saveProjection(graph);
      journal.append("task-done", t.id, done);
    };
    const merged = journal.read().filter((e) => e.taskId === t.id && e.event === "merge" && typeof e.data.commit === "string")
      .map((e) => e.data.commit as string).reverse();
    const from = published;
    const m = await mergeTask(repoRoot, { branch, expected: from, merged, ...(ancestorOnly ? { ancestorOnly } : {}) }, taskBranch, `tickmarkr: merge ${t.id} ${t.title}`, gated,
      (commit) => {
        published = commit;
        setDone();
        journal.append("merge", t.id, { branch: taskBranch, commit, from });
      });
    // Already merged through its own recorded merge: done, with nothing published and no new merge row.
    if (m.ok && "alreadyMerged" in m) setDone();
    return m;
  };
  const publishCandidate = async (taskBranch: string, t: Task, gated: string, done: Record<string, unknown>,
    request: CandidateRequest, ancestorOnly?: true): Promise<Publication> => {
    if (publicationFailure) throw publicationFailure.error;
    fatalStop.signal.throwIfAborted();
    executionSignal()?.throwIfAborted();
    const events = journal.read();
    const merged = events.filter((e) => e.taskId === t.id && e.event === "merge" && typeof e.data.commit === "string")
      .map((e) => e.data.commit as string).reverse();
    const E = published;
    const built = await buildChain(repoRoot, { branch, expected: E, members: [{
      branch: taskBranch, gated, message: `tickmarkr: merge ${t.id} ${t.title}`, merged, ancestorOnly,
    }] });
    if (!built.ok) {
      journal.phaseStart(t.id, "merge");
      return built;
    }
    const member = built.members[0]!;
    if (member.kind === "already-merged") {
      journal.phaseStart(t.id, "merge");
      noTrailerStreak.roundEnded(t.id, "merged");
      graph = setStatus(graph, t.id, "done");
      saveProjection(graph);
      journal.append("task-done", t.id, done);
      return { ok: true, alreadyMerged: member.commit };
    }

    const infra = (message: string, candidatePark?: Record<string, unknown>) => ({ ok: false as const, infra: { step: "publish" as const, message }, candidatePark });
    const remedy = "configure a runnable test command and start or recheck under matching run-start provenance";
    const pinned = readVerificationCommandRecord(journal.dir).runStartCommands;
    const usable = (command: unknown): command is string =>
      typeof command === "string" && !!command.trim() && !command.includes(MASK) && !command.includes("\0");
    if (!usable(pinned?.test) || ["build", "test", "lint"].some(gate => pinned?.[gate] !== commands[gate]
      || pinned?.[gate] !== undefined && !usable(pinned[gate]))) return infra(remedy);

    const taskTree = readRawStackCommit(repoRoot, gated).tree;
    const control = request.control ?? { kind: "full-test-deferred", gatedHead: gated, roundTree: taskTree };
    if (control.gatedHead !== gated || control.roundTree !== taskTree) return infra("candidate request disagrees with the gated task tree");
    const currentRefs = async (stage: "check" | "publish"): Promise<Extract<MergeOutcome, { ok: false }> | undefined> => {
      const integration = await checkIntegrationIdentity(repoRoot, branch, E);
      if (!integration.ok) {
        const { state, leg } = integration;
        return { ok: false, state, integrationMoved: { branch, expected: E, stage, leg,
          found: (state.kind === "regular" || state.kind === "symbolic" ? state.commit : undefined) ?? null,
          ...(state.kind === "symbolic" ? { target: state.target } : {}),
        } };
      }
      const head = readStackRef(repoRoot, `refs/heads/${taskBranch}`, true);
      if (head.kind === "regular" && head.commit !== gated) {
        return { ok: false, tipMoved: { gatedCommit: gated, branchTip: head.commit } };
      }
      if (head.kind !== "regular") return { ok: false, conflict: `task branch ${taskBranch} is ${head.kind}` };
    };

    try { stackQualification ??= await qualifyStackRefBackend(repoRoot); }
    catch (error) { return infra(String(error)); }
    const qualification = stackQualification;
    let serialization: Awaited<ReturnType<typeof acquireApprovalSerialization>> | undefined = await acquireApprovalSerialization(repoRoot, runId);
    let openJoin: Parameters<typeof leaveCandidate>[2] | undefined;
    try {
      const moved = await currentRefs("publish");
      if (moved) return moved;
      if (journal.hasPendingPublication()) {
        throw new Error("candidate publication is frozen until pending publication recovery settles");
      }
      const rows = journal.read();
      const lifecycle = [...rows].reverse().find(row => row.event === "run-start" || row.event === "run-resume")!;
      const engagementKey = String(lifecycle.data.engagementKey ?? lifecycle.ts);
      const attempt = request.attempt;
      const binding = { runId, engagementKey, attempt };
      const S = member.commit;
      const scratch = await prepareStackScratch({ repo: repoRoot, qualification, journal }, {
        taskId: t.id, rawS: S, tree: member.tree,
        join: { engagementKey, attempt, branch: taskBranch, subject: request.subject, H: gated, taskTree, E },
      }, {
        beforeJoin() {
          if (unresolvedStackPublication(repoRoot, journal)) {
            throw new Error("candidate publication is frozen until pending publication recovery settles");
          }
          // Replayed and operator-funded rounds may reach this boundary without a worker dispatch.
          const dispatch = rows.slice(rows.indexOf(lifecycle) + 1).reverse()
            .find(row => row.taskId === t.id && (row.event === "task-dispatch" || row.event === "candidate-dispatch"));
          if (dispatch?.data.attempt !== attempt || dispatch.data.base !== request.base) {
            journal.append("candidate-dispatch", t.id, { attempt, base: request.base });
          }
        },
      });
      const joined = { ...binding, joinKey: scratch.joinKey };
      if (!scratch.result.ok) {
        if (journal.hasPendingPublication()) throw new Error("candidate join is pending journal recovery");
        // T16 owns this unresolved setup and must establish the scratch state before retiring it.
        const reason = "details" in scratch.result ? scratch.result.details : `scratch ref ${scratch.result.state.kind}`;
        return infra(`candidate scratch move refused: ${reason}`);
      }
      openJoin = joined;
      const closeKey = randomUUID();
      journal.append("stack-close", t.id, { ...joined, closeKey, cap: 1, S, tree: member.tree, parents: member.parents });
      const stop = executionSignal();
      const signal = stop ? AbortSignal.any([fatalStop.signal, stop]) : fatalStop.signal;
      request.enterTestPhase?.();
      const fundedRows = journal.read();
      const decision = effectiveEvents(fundedRows).reverse().find(row => row.taskId === t.id && row.event === "task-approved");
      const line = decision && physicalLine(fundedRows, fundedRows.indexOf(decision));
      let force = fundedRows.slice().reverse().find(row => row.taskId === t.id && row.event === "gate-fresh-forced"
        && row.data.reason === FUNDED_TEST_RED && row.data.commit === request.subject && row.data.attempt === attempt
        && row.data.approvalLine === line && row.data.approval === decision?.ts)?.data;
      if (!force && request.recheck && decision?.data.release === RECHECK_RELEASE && decision.data.onRed === "repair"
        && pendingDaemonApprovalActions(fundedRows).get(t.id)?.authority === "battery") {
        force = { gate: "test", reason: FUNDED_TEST_RED, commit: request.subject, attempt, tree: taskTree,
          approval: decision.ts, approvalLine: line };
        journal.append("gate-fresh-forced", t.id, force);
      }
      const approvalLine = typeof force?.approvalLine === "number" ? force.approvalLine : undefined;
      // T10 has its own journal-bound admission. Let unrelated approvals proceed while the shell runs.
      serialization.release();
      serialization = undefined;
      // What the final check would measure, before and after this run: only an unchanged world lets it answer that check.
      const environment = () => !candidateFinal || nodePathDependsOnCheckout() ? undefined : inTipShell(() => measureTipEnvironment(repoRoot, resolvedCapacity()));
      const opening = environment();
      // A separate final command never answers with this proof. A stop of the run ends the question.
      const askWorld = async () => candidateFinal && !commands.tipTest
        ? commandWorld(repoRoot, process.env, AbortSignal.any([hostStop.signal, fatalStop.signal, signal, executionSignal()].filter((s): s is AbortSignal => !!s))) : undefined;
      const world = await askWorld();
      const result = await withCommandContext(t.id, () => withRuntimeCommandCleanup(() => settleCandidateRound({
        repo: repoRoot, journal, control, subject: request.subject, baseline, signal, approvalLine,
        singleExecution: request.singleExecution ? true : undefined,
        enterTestPhase: () => activeGatePhases.set(t.id, new Set(["test"])),
        // A checkout-relative PATH can give the candidate another Node than the task checkout: record none, lend nothing.
        ...(nodePathDependsOnCheckout() ? {} : { nodeVersions: nodeVersions(readNodeRuntimes(request.wt)) }),
        evidence: { quotaBytes: cfg.gates?.evidenceQuotaBytes },
        job: { ...joined, closeKey, taskId: t.id, rawS: S, engineVersion: "tickmarkr-candidate/v1" },
      })), signal);
      checkNodeRuntimes(); // a changed Node runtime cannot answer for this run's candidate
      const closing = environment();
      serialization = await acquireApprovalSerialization(repoRoot, runId);
      if (journal.hasPendingPublication()) throw new Error("candidate result handoff is pending journal recovery");
      const refreshed = journal.read();
      const latestDecision = effectiveEvents(refreshed).reverse().find(row => row.taskId === t.id && row.event === "task-approved");
      const latestLine = latestDecision && physicalLine(refreshed, refreshed.indexOf(latestDecision));
      const currentTask = loadGraph(repoRoot).tasks.find(task => task.id === t.id);
      if (latestLine !== line || latestDecision?.ts !== decision?.ts || !currentTask
        || taskContentDigest(currentTask) !== done.taskContentDigest) {
        const message = "candidate approval or task definition changed during verification";
        const leave = leaveCandidate(journal, t.id, joined, "park");
        return infra(message, leave);
      }
      // A verified build or lint failure on the merged commit is the work's own red, whatever its tests said.
      const command = result.kind === "failed" && "proofs" in result && result.proofs?.length
        ? result.gates.find(gate => gate.gate !== "test" && !gate.pass) : undefined;
      const commandRed: GateResult | undefined = command && { gate: command.gate as GateName, pass: false,
        details: `${command.gate} failed on the exact merged commit ${short(S)}: ${command.details}` };
      if (commandRed) request.observe?.([commandRed]);
      else if ("execution" in result) request.observe?.(result.gates);
      else request.observe?.([{ gate: "test", pass: false,
        details: "details" in result ? result.details : "candidate has no verified execution", meta: { infra: true } }]);
      const lost = await currentRefs("publish");
      if (lost) {
        leaveCandidate(journal, t.id, joined, "tipMoved" in lost ? "regate" : "park");
        return lost;
      }
      if (result.kind !== "green" && result.kind !== "forgiven") {
        const red = result.kind === "failed" && "execution" in result
          ? result.gates.find(gate => gate.gate === "test") : undefined;
        const details = "details" in result ? result.details : result.gates.find(gate => !gate.pass)?.details ?? "no usable result";
        const message = `candidate proof ${result.kind}: ${details} — approve a recheck to run the full tests once more`;
        const leave = leaveCandidate(journal, t.id, joined, result.kind === "cancelled" ? "cancelled" : red || commandRed ? "retry" : "park");
        if (commandRed) return { candidateRed: commandRed, unrecorded: true };
        // An earlier candidate's verified red on the same work: its caller journals the copy for this round.
        const execution = "execution" in result ? result.execution : undefined;
        if (red) return { candidateRed: red, ...(execution && execution.job.joinKey !== joined.joinKey ? { lentBy: execution.executionKey } : {}) };
        return infra(message, leave.disposition === "park" ? leave : undefined);
      }

      if (result.kind === "green" && sameTipEnvironment(opening, closing) && world !== undefined && world === await askWorld()) {
        candidateWorlds.set(result.execution.executionKey, world);
        journal.append(CANDIDATE_TIP_PROOF_EVENT, t.id, { ...joined, executionKey: result.execution.executionKey, S,
          cmdHash: commandsHash(commands), capacity: resolvedCapacity(), tipEnvironment: closing });
      }
      journal.phaseStart(t.id, "merge");
      const transactionKey = randomUUID();
      const outcome = await publishStack({ repo: repoRoot, qualification, journal, taskId: t.id, taskBranch, H: gated,
        keys: { ...joined, closeKey, jobKey: result.execution.job.jobKey, executionKey: result.execution.executionKey,
          E, S, transactionKey },
        done, signal,
      });
      if (outcome.kind === "uncertain") throw new StackPublicationError(outcome);
      if (outcome.kind === "published") {
        published = outcome.S;
        noTrailerStreak.roundEnded(t.id, "merged");
        graph = setStatus(graph, t.id, "done");
        return { ok: true, from: E, commit: outcome.S };
      }
      if (outcome.kind === "abandoned" && journal.read().some(row => row.event === "task-human" && row.taskId === t.id
        && row.data.spentClaim === transactionKey)) {
        graph = setStatus(graph, t.id, "human");
        saveProjection(graph);
        return { settledPark: true };
      }
      const message = `candidate publication ${outcome.kind}: ${outcome.reason}`
        + (outcome.kind === "parked" ? ` (${outcome.paths.join(", ") || "no ref locks"}), retry when ${outcome.retry}` : "");
      const recordedAbandon = outcome.kind === "abandoned" && journal.read().some(row => row.event === "stack-leave"
        && row.taskId === t.id && row.data.transactionKey === transactionKey);
      const leave = recordedAbandon ? undefined : leaveCandidate(journal, t.id, joined,
        outcome.kind === "regate" ? "regate" : signal.aborted ? "cancelled" : "park");
      return await currentRefs("publish") ?? infra(message, leave?.disposition === "park" ? leave : undefined);
    } catch (error) {
      const joined = openJoin;
      if (joined && !(error instanceof StackPublicationError) && !journal.hasPendingPublication()) {
        serialization ??= await acquireApprovalSerialization(repoRoot, runId);
        if (!journal.hasPendingPublication() && !unresolvedStackPublication(repoRoot, journal)
          && !journal.read().some(row => (row.event === "stack-leave" || row.event === "merge")
            && row.data.joinKey === joined.joinKey)) {
          const cancelled = error instanceof ExecutionBudgetExceeded || fatalStop.signal.aborted
            || error instanceof Error && error.name === "AbortError";
          leaveCandidate(journal, t.id, joined, cancelled ? "cancelled" : "retry");
        }
      }
      if (error instanceof StackRefParked) return infra(`${error.message}; retry when ${error.retry}`);
      throw error;
    } finally { serialization?.release(); }
  };
  const mergeSerial = (taskBranch: string, t: Task, gated: string, done: Record<string, unknown>,
    request: CandidateRequest, ancestorOnly?: true): Promise<Publication> => {
    const next = mergeChain.then(() => candidateProof
      ? publishCandidate(taskBranch, t, gated, done, request, ancestorOnly)
      : publishDirect(taskBranch, t, gated, done, ancestorOnly));
    mergeChain = next.then(() => {}, error => {
      const unsettled = () => { try { return journal.hasPendingPublication(); } catch { return true; } };
      if (error instanceof StackPublicationError || (candidateProof && unsettled())) publicationFailure ??= { error };
    });
    return next;
  };

  // gateFails/consults are execTask-scoped counters passed in so a park row is a rich verified-failure
  // observation (e.g. ladder-exhausted + gateFails:4); every task-human row has a closed kind, never prose alone.
  const parkApprovalReason = (taskId: string, identity: string, park: DecisionPark): string => {
    const { commands } = decisionCommands(runId, taskId, park, { bound: false });
    return `${identity} — release with ${commands.map(({ command }) => `\`${command}\``).join(" or ")}`;
  };
  const gateFailApprovalReason = (taskId: string, identity: string, includeUphold = false): string =>
    parkApprovalReason(taskId, identity, { kind: "gate-fail", failedGate: includeUphold ? "review" : "other", tombstone: false });

  const diffPaths = async (base: string, wt: string): Promise<Set<string>> => {
    const out = await shGit(`git diff --name-only -z ${shq(base)}..HEAD`, wt);
    return new Set(out.code === 0 ? out.stdout.split("\0").filter(Boolean) : []);
  };
  /** The paths a gate diagnostic may name: the gated worktree's tracked tree plus its diff — never the main checkout. */
  const treeOrDiffPaths = async (base: string, wt: string): Promise<Set<string>> => {
    const tree = await shGit("git ls-files -z", wt);
    return new Set([...(tree.code === 0 ? tree.stdout.split("\0").filter(Boolean) : []), ...await diffPaths(base, wt)]);
  };

  // The base each task was dispatched on: the integration branch moves when a sibling merges, the pin does not.
  const taskBases = new Map<string, string>();

  // Row 337 (D-2181 D4): the ONE renderer at the park seam. Whatever triggers a gate-chain park — a gate red, a
  // consult's human or decompose verdict, the fingerprint cap, an exhausted reroute or ladder — when the parking
  // round's latest red is a test red it names what that red PROVES (executed, screen, reused and from which
  // source, or unproved) beside the trigger's own reason, never per caller. An infra park keeps its settlement
  // wording; a round a later worker launch superseded is not the parking round.
  const TEST_RED_PARKS: ReadonlySet<ParkKind> = new Set(["gate-fail", "reroute-exhausted", "ladder-exhausted", "attempt-cap"]);
  // The park's evidence reads the journal STRICTLY, as the force fold does: a failed read or a dropped line
  // proves nothing, so the wording is unproved, never executed, fresh or screen (row 337, D-2181 D3 D4).
  const candidateTestEvidence = (events: readonly JournalEvent[]) =>
    witnessedCandidateTest(events, readCandidateHistory(join(journal.dir, "journal.jsonl"), events));
  const outsideScopeEvidence = (rows: readonly JournalEvent[]): CandidateTestEvidence | undefined => {
    if (!rows.some(row => row.event === "gate-result" && row.data.gate === "test" && row.data.pass === false)) return;
    const events = journal.read();
    const witnessed = candidateTestEvidence(events);
    const retained = new Map(events.filter(row => row.event === "gate-result" && witnessed(row.data) === true)
      .map(row => [row.data.executionKey, row.data]));
    return data => {
      if (!keyedTest(data)) return witnessed(data);
      return isDeepStrictEqual(retained.get(data.executionKey), data);
    };
  };
  const certifiedOutsideScope = (t: Task, rows: readonly JournalEvent[], subject: OutsideScopeSubject) =>
    allOutsideScopeReds(t, rows, subject, outsideScopeEvidence(rows));
  const countGateFailures = (events: JournalEvent[], taskId: string, gate: string, normalized: string) =>
    conclusiveGateFailures(events, runId, taskId, gate, normalized, gate === "test" ? candidateTestEvidence(events) : undefined);
  const parkTestEvidence = (t: Task, subject: string): TestRedEvidence => {
    const read = readTestHistory(join(journal.dir, "journal.jsonl"));
    return read.ok ? testRedEvidence(read.events, runId, t.id, subject, read.unreadable, read.witnessed) : { kind: "unproved", interrupted: false };
  };
  const latestGateRound = (t: Task): JournalEvent[] => {
    const own = journal.read().filter((e) => e.taskId === t.id);
    return own.slice(own.map((e) => e.event === "phase-start" && e.data.phase === "gates").lastIndexOf(true) + 1);
  };
  const withTestRedWording = (t: Task, reason: string): string => {
    const round = latestGateRound(t);
    const red = round.filter((e) => e.event === "gate-result" && e.data.pass === false && e.data.skipped !== true).at(-1);
    if (red?.data.gate !== "test" || round.some((e) => e.event === "worker-launch")) return reason;
    const subject = typeof red.data.commit === "string" ? red.data.commit : "";
    const tree = named(red.data.tree) ? red.data.tree : undefined;
    const wording = testRedWording(parkTestEvidence(t, subject), certifiedOutsideScope(t, round, { commit: subject, tree }));
    if (reason.includes(wording)) return reason;
    const at = reason.indexOf(" — release with `");
    return at < 0 ? `${reason} — ${wording}` : `${reason.slice(0, at)} — ${wording}${reason.slice(at)}`;
  };

  // All parks, including scheduler catches outside execTask, decide from the journal
  // immediately before publication. A reservation leaves the decision revocable and
  // a matched refund reopens it. An enacted battery can be withdrawn before its
  // repair launches, or when its unsettled replay cannot recover the work.
  const refusePendingDecision = (taskId: string, reason: string, refusingRepair = false, refusingReplay = false) => {
    const events = journal.read();
    const fold = foldDecisions(events);
    const battery = fold.revocableBatteries.get(taskId);
    const candidate = battery ?? fold.pending.get(taskId);
    if (!candidate) {
      const stale = staleApprovals(events).get(taskId);
      if (stale) refuseApprovals(taskId, reason, stale.lines);
      return;
    }
    if (candidate.action.release !== REVIEW_UPHELD_RELEASE && candidate.action.authority !== "battery"
      && !(refusingReplay && candidate.action.authority === "waiver")) return;
    const decision = candidate.row;
    const rollbackBattery = battery !== undefined;
    if (rollbackBattery && !refusingReplay && !refusingRepair && !recheckFunds(events, decision, fold.repairs.get(taskId)?.row)) return;

    const binding = recordedBinding(decision.data.park);
    const priorAt = binding ? events.findIndex((event, index) => event.taskId === taskId && event.event === "task-human"
      && event.ts === binding.ts && physicalLine(events, index) === binding.line) : -1;
    const prior = priorAt >= 0 ? newestPark(events.slice(0, priorAt + 1), taskId) : undefined;
    const hints = events[priorAt]?.data.repairHint;
    refuseApprovals(taskId, reason, [physicalLine(events, candidate.index)], { rollbackBattery });
    return {
      kind: prior?.kind as ParkKind | undefined,
      details: { ...(binding && { decisionRefusal: binding }),
        ...(Array.isArray(hints) && hints.every((path) => typeof path === "string") && { repairHint: hints }),
        ...(prior?.failedGate && { failedGate: prior.failedGate }), ...(prior?.reapFailure && { reapFailure: prior.reapFailure }) },
    };
  };

  const park = async (task: Task, reason: string, kind: ParkKind, assignment: Assignment | null, attempts: number, startMs: number, gateFails = 0, consults = 0, tokens?: TokenUsage, metered = 0, retryMode: RetryMode = "fresh", details: Record<string, unknown> & { reviewCapGuidance?: string; onRedDisposition?: OnRedDenial; repairHint?: string[]; refusingRepair?: true; refusingReplay?: true } = {}) => {
    checkNodeRuntimes();
    const { refusingRepair, refusingReplay, ...diagnostics } = details;
    const refused = refusePendingDecision(task.id, reason, refusingRepair, refusingReplay);
    // Routing and brief preparation can use a tentative widening. The park and its
    // repair hint use the admitted graph, after any refused scope has been withdrawn.
    const t = getTask(graph, task.id);
    // A human gate asks for the task as it is now. What the refused decision was on belonged to the one before it.
    if (refused && kind !== "human-gate") {
      kind = refused.kind ?? kind;
      details = { ...diagnostics, ...refused.details, ...(details.reapFailure ? { reapFailure: details.reapFailure } : {}) };
    } else details = diagnostics;
    if (TEST_RED_PARKS.has(kind)) reason = withTestRedWording(t, reason);
    if (details.onRedDisposition) reason = `On-red repair was not funded (${details.onRedDisposition.class}). ${reason}`;
    // OBS-979: a worker refusal can identify the missing authoring scope even when gates
    // subsequently supply the park's disposition. Keep that actionable path on the park itself.
    // Queue row 635: merge certified gate attribution and the worker refusal at the park seam.
    const { repairHint, ...parkDetails } = details;
    const paths = [...(repairHint ?? [])];
    const allowed = filesGlob(t.files);
    const worker = journal.read().reverse().find((e) => e.taskId === t.id && e.event === "worker-result");
    // Only the newest dispatch's own report: a later one that never reached its worker reported nothing.
    const lastTurn = journal.read().reverse().find((e) => e.taskId === t.id && ["worker-result", "worker-launch", "task-dispatch"].includes(e.event));
    const problem = lastTurn?.data.problem as WorkerProblem | undefined;
    if (!(refusingReplay && refused) && !details.approveCommand && t.files.length > 0 && worker?.data.ok === false && typeof worker.data.summary === "string") {
      // OBS-1072 residual: the same inventory as the main path — the task tree and its diff from the
      // task's PINNED base, never the main checkout and never the moving integration branch.
      const wt = worktreePath(repoRoot, `${branch}--${t.id}`);
      const inventory = existsSync(wt) ? await treeOrDiffPaths(taskBases.get(t.id) ?? "HEAD", wt) : new Set<string>();
      paths.push(...resolveProseHints(namedPaths(worker.data.summary).filter((path) => !allowed(path)), [...inventory]).resolved);
    }
    const held = Array.isArray(details.unattributedFiles) ? details.unattributedFiles : [];
    const hint = refusingReplay && refused && repairHint ? repairHint : [...new Set(paths)].filter((path) =>
      !held.includes(path) && !allowed(path) && grantableRepairPath(path)).sort();
    if (held.length) reason += ` — failing files without a repair grant (timing or missing individual confirmation): ${held.join(", ")}`;
    if (hint.length) reason += ` — files[] repair hint: ${hint.join(", ")}`;
    if (problem) reason += ` — the worker reported ${problem.kind === "environment" ? "an environment" : problem.kind === "spec" ? "a spec" : "an unreadable"} problem (its own claim, checked by no gate): ${problem.detail}`;
    checkNodeRuntimes();
    graph = setStatus(graph, t.id, "human");
    saveProjection(graph);
    // Queue row 372 (D-2186): the park definition record — the task as this daemon held it when it parked
    // (after approved scope amendments) — is what a later graph-changed resume compares to release it.
    // Row 418 (D-2187 add.84): an infra park records the task's enabled gates, so every surface's waive proof reads them.
    journal.append("task-human", t.id, { ...parkDetails, ...(hint.length ? { repairHint: hint } : {}), ...(problem ? { workerProblem: problem } : {}), reason, kind, definition: parkDefinition(t), ...(kind === "infra" ? { enabledGates: [...t.gates] } : {}) });
    // Read the just-journaled park, including its failed gate and immutable physical token.
    const { events: parkEvents, lines: parkLines } = journal.readSourced();
    const parked = newestPark(parkEvents, t.id, parkLines.map(line => line - 1));
    const { commands } = decisionCommands(runId, t.id, parked);
    // The journal retains its unbound release wording; the notice prints each full command once.
    const noticeReason = commands.length
      ? reason.replace(/ — release with `tickmarkr approve [^`]*`(?: or `tickmarkr approve [^`]*`)*/u, "")
      : reason;
    if (assignment) {
      // OBS-547: `metered` counts CHARGEABLE metered attempts, so an unchargeable dispatch passes 0 and
      // the count is omitted rather than written as 0 or as `1` beside `attempts: 0` — a row claiming
      // more metered attempts than it charges reports as "floor: 1/0 attempts metered". tokens stay
      // (the spend was real); tokens-without-a-count is the already-modelled degraded ⇒ floor row.
      journal.telemetry({ taskId: t.id, shape: t.shape, adapter: assignment.adapter, model: assignment.model, channel: assignment.channel, attempts, outcome: "human", durationMs: Date.now() - startMs, parkKind: kind, gateFails, consults, tokens, meteredAttempts: tokens && metered ? metered : undefined, retryMode });
    }
    await reconcile({ spareLiveLlm: true }); // task-human is a terminal event — sweep, sparing sibling tasks' live LLM panes
    // Queue row 363 (D-2187 add.3): a park of an engagement (the rows after its newest task-approved) that
    // recycled its seat for want of another channel names that reroute, so the ruling seat can widen the pool.
    const own = effectiveEvents(parkEvents).filter((e) => e.taskId === t.id);
    const unavailable = own.slice(own.map((e) => e.event).lastIndexOf("task-approved") + 1)
      .filter((e) => e.event === "reroute-unavailable").at(-1);
    // Keep the cap reason byte-stable and the guidance on the headline so the release commands keep their own lines.
    const capGuidance = details.reviewCapGuidance?.replace(/\s*[\r\n]+\s*/g, " ");
    const recheck = commands.find(c => c.verb === "recheck");
    const confirmed = held.length && recheck && parked?.failedGate === "test" && !refused
      ? hint.filter(file => repairHint?.includes(file) && !file.startsWith("-")) : [];
    const notice = [`tickmarkr ${runId}: ${t.id} needs a human — ${noticeReason}${capGuidance ? ` — ${capGuidance}` : ""}`,
      ...(unavailable ? [`Reroute unavailable at journal line ${physicalLine([unavailable], 0)}: the consult reroute found no other eligible channel in ${String(unavailable.data.pool)}, so ${String(unavailable.data.channel)} was re-dispatched.`] : []),
      ...commands.map(({ verb, command }) => `${verb}: ${command}`),
      ...(confirmed.length ? [`Optional repair after reviewing the diff: ${recheck!.command} --on-red repair --files ${shq(confirmed.join(","))}`] : []),
    ].join("\n");
    driver.postSync?.({ kind: "park", text: notice });
    await driver.notify(notice, { tier: "attention" });
  };

  // OBS-1106 residual: a retry that landed nothing on a timeout-class red re-observes it ONCE fresh:
  // neither a journal replay nor the verdict cache may re-state that red. Owed when the prior round's
  // test red sits on this very subject, is timeout-shaped, and has not yet been observed twice
  // independently — once it has, the fingerprint cap owns the next move. Read from the journal alone,
  // so the live gate loop and a resume battery decide alike.
  const owesTimeoutRefresh = (t: Task, priorRows: JournalEvent[], commit: string): boolean => {
    const red = priorRows.find((e) => e.event === "gate-result" && e.data.gate === "test" && e.data.pass === false
      && e.data.skipped !== true && e.data.commit === commit && typeof e.data.details === "string" && timeoutShaped(e.data.details));
    return red !== undefined
      && countGateFailures(journal.read(), t.id, "test", normalizeGateFailure(String(red.data.details))) < GATE_FINGERPRINT_CAP;
  };
  // Row 337 (D-2181 D4): worded from what the subject's latest test red PROVES (testRedEvidence), never from a
  // force marker: the fresh re-execution sentence only for a full execution after the subject's force.
  const outsideScopePark = (t: Task, commit: string, round: readonly JournalEvent[], subject: OutsideScopeSubject) => ({
    reason: gateFailApprovalReason(t.id, testRedWording(parkTestEvidence(t, commit), true)),
    ...splitRepairHints(t.id, testRedsOnSubject(round, subject).map((red) =>
      keyedTest(red.data) ? { ...red, data: { ...red.data, disposition: "behavioral" } } : red), journal.read()),
  });

  /** What a short rerun's receipts say of it, and how much of its output may be kept: the same as in the task's own gates. */
  const rerunEvidence = (t: Task, attempt: number) =>
    ({ artifactDir: journal.dir, runId, taskId: t.id, attempt, quotaBytes: cfg.gates?.evidenceQuotaBytes });

  // OBS-1106 residual: before a timeout or wall-budget red accompanied by runner infra diagnostics — or, rows 486 and
  // 508 (b), a red isolatedRerunTrigger names (outside files[], wall-clock bounds only, mean load >= 2x cores) — is
  // charged, its attributed failing files are re-run ONCE, on the same checkout, under the suite
  // lease. Only a reproduced assertion is charged. A pass, an infra rerun, a rerun naming none of the
  // files, or an unattributable red parks with the ORIGINAL red journaled and unresolved: the rerun is
  // diagnostic, never a verdict, so it can neither green the gate nor permit a merge. Returns true
  // when it parked.
  const adjudicateInfraShapedRed = async (t: Task, results: GateResult[], wt: string, subject: string, attempt: number,
    replayed: boolean, parkInfra: (reason: string) => Promise<void>, singleExecution?: true): Promise<boolean> => {
    const reds = results.filter((g) => g.gate === "test" && gateFailed(g) && !isInfraResult(g));
    if (!reds.length || commands.test === undefined) return false;
    const rows = journal.read();
    const rerunnable = (g: GateResult) => attributedFailingFiles(g)
      .filter((file) => posix.normalize(file) === file && !file.startsWith("../") && !file.startsWith("/") && existsSync(join(wt, file)));
    const triggerOf = (g: GateResult, inputs: Record<string, unknown>): string | undefined => {
      if (timeoutShaped(g.details) && RUNNER_INFRA_DIAGNOSTIC_RE.test(g.details)) return "runner-infra";
      const cores = availableParallelism();
      const trigger = isolatedRerunTrigger(inputs, t, cores);
      // A certified outside red with no files in this checkout retains its existing fresh-force path.
      return trigger !== "outside-scope" || rerunnable(g).length ? trigger : isolatedRerunTrigger(inputs, { ...t, files: [] }, cores);
    };
    const examined = new Set<string>();
    for (const g of reds.reverse()) {
      const fingerprint = normalizeGateFailure(g.details);
      if (examined.has(fingerprint)) continue; // only the newest report of this failure in the settling round
      examined.add(fingerprint);
      const meta = g.meta ?? {};
      if (meta.repeatedAlone === true) continue; // row 620: these files have had their run by themselves
      const copied = replayed || reuseFlagged(meta);
      const invocation = receiptOrigin({ evidenceReceipt: g.evidenceReceipt ?? meta.evidenceReceipt,
        evidenceReceipts: g.evidenceReceipts ?? meta.evidenceReceipts });
      const here = { runId, taskId: t.id, subject };
      const origin = verdictOrigin(meta) ?? { ...here, attempt: meta.replayedFromAttempt ?? stampedOrigin(meta)
        ?? (!reuseFlagged(meta) ? meta.attempt ?? attempt : undefined) };
      let sourceRows = rows;
      if (origin.runId !== runId) {
        try { sourceRows = Journal.open(repoRoot, origin.runId).read(); }
        catch { sourceRows = []; } // The cache can outlive its producer journal.
      }
      const original = invocation || typeof origin.attempt === "number" ? originalTestRed(sourceRows, origin, fingerprint, invocation) : undefined;
      const observation = original?.observation ?? invocation;
      const missing = copied && !original;
      const recorded = copied && observation ? [...rows].reverse().find((e) => {
        if (e.event !== "gate-reobserved" || e.taskId !== t.id || e.data.commit !== subject || e.data.fingerprint !== fingerprint
          || (missing && e.data.outcome !== "unattributed")) return false;
        if (e.data.observation !== undefined) return e.data.observation === observation;
        // A legacy adjudication without an id belongs to the red immediately preceding it for this subject/fingerprint.
        return originalTestRed(rows, here, fingerprint, undefined, rows.indexOf(e))?.observation === observation;
      }) : undefined;

      // Restore only for this decision. The copied gate-result publishes no measurement of its own.
      const red: GateResult = copied && original ? { ...g, details: String(original.data.details),
        meta: { ...meta, ...original.data, load1Mean: original.data.load1Mean } } : g;
      const inputs = { ...red.meta, gate: red.gate, pass: red.pass, details: red.details, commit: subject,
        ...(red.meta?.disposition === undefined && (cfg.executionPolicy || repairSelection || isInterruptedResult(red))
          ? { disposition: failureDisposition(red) } : {}) };
      const trigger = recorded ? String(recorded.data.trigger ?? "runner-infra") : triggerOf(red, inputs) ?? (missing ? "missing-observation" : undefined);
      if (!trigger) continue;
      const recordedTitles = recorded?.data.titles ?? red.meta?.failingTests;
      const titles = Array.isArray(recordedTitles) ? recordedTitles.filter((title): title is string => typeof title === "string") : [];
      const shape = ({ "runner-infra": "timeout-shaped red with runner infra diagnostics", "outside-scope": "red wholly outside files[]",
        "timing-only": "red of wall-clock bounds only", "host-load": "red recorded at a mean load of at least twice the cores",
        "missing-observation": "copied red with no attributable original observation" } as Record<string, string>)[trigger]
        ?? "timeout-shaped red with runner infra diagnostics";
      let files: string[] = [];
      let outcome: "reproduced" | "passed" | "ambiguous" | "unattributed" = "unattributed";
      let selection: string[] | undefined;
      if (!recorded && singleExecution) {
        // Row 337 (D-2181 D2): the reserved interruption retry and an interrupted subject's operator recheck
        // are each ONE full execution; an isolated re-observation would be another. Unadjudicated, the red
        // keeps the fail-closed side of this table: an infra park, never a worker charge or a rerun.
        await parkInfra(`test: ${shape} on the single interruption retry or operator recheck execution; no isolated rerun adds another execution (row 337, D-2181 D2), so the red stands unresolved — recheck to re-measure:\n${readableExcerpt(red.details)}`);
        return true;
      }
      if (recorded) {
        files = Array.isArray(recorded.data.files) ? recorded.data.files.filter((f): f is string => typeof f === "string") : [];
        outcome = ["reproduced", "passed", "unattributed"].includes(String(recorded.data.outcome)) ? recorded.data.outcome as typeof outcome : "ambiguous";
      } else {
        files = missing ? [] : rerunnable(red);
        let rerun: GateResult | undefined;
        if (files.length) {
          rerun = await withCommandContext(t.id, () => reobserveTestFiles(wt, commands.test!, baseline, files, journal.dir, rerunEvidence(t, attempt)))
            .catch((error: unknown) => stampStructuredInfra({ gate: "test", pass: false,
              details: `infra: rerun failed: ${error instanceof Error ? error.message : String(error)}`, meta: { infra: true } }));
          classifyInfraResult(rerun);
          const judged = reobservationOutcome(files, rerun);
          outcome = judged.outcome;
          selection = judged.selection;
        }
        journal.append("gate-reobserved", t.id, {
          gate: "test", attempt, commit: subject, fingerprint, ...(observation ? { observation } : {}), files, outcome, trigger, titles,
          ...(selection ? { selection } : {}),
          ...(rerun && outcome === "reproduced" ? { reproducedFiles: rerunFailingFiles(rerun) } : {}),
          ...(rerun ? { pass: rerun.pass, details: rerun.details, ...gateInfraStamp(rerun.infraStructured),
            ...(rerun.meta?.infra === true ? { infra: true } : {}) } : {}),
          ...(rerun?.evidenceReceipt ? { evidenceReceipt: rerun.evidenceReceipt } : {}),
        });
      }
      if (outcome === "reproduced") continue;
      const diagnosis = missing ? "the copied red's original observation is unavailable (unattributed)"
        : `${shape} was not reproduced by one isolated rerun of ${files.length ? files.join(", ") : "its attributed files (none attributable)"} (${outcome})`;
      await parkInfra(`test: ${diagnosis}; the original red stands unresolved — recheck to re-measure (trigger ${trigger}; failing ${titles.length ? titles.join("; ") : "titles not named"}):\n${readableExcerpt(red.details)}`);
      return true;
    }
    return false;
  };

  // OBS-547 / ES-2: predicted collateral and diagnostics naming only unowned paths need
  // a files[] amendment. They cost no attempt even when the launch produced work.
  // `attempts` is the count of CHARGEABLE attempts before this dispatch — never this dispatch's own
  // count. The two callers arrive at it differently (the attempt loop's index already excludes the
  // dispatch in flight; a gate replay's rs.attempts already includes it), and the ordinal journaled
  // below is derived from it here so both paths number the same dispatch identically.
  const dispositionScopeRed = async (t: Task, results: GateResult[], assignment: Assignment | null,
    attempts: number, startMs: number, gateFails: number, consults: number, tokens: TokenUsage | undefined,
    metered: number, retryMode: RetryMode, changed: ReadonlySet<string> = new Set(), denyOnRed = false): Promise<boolean> => {
    const scopeRed = results.find((g) => g.gate === "scope" && gateFailed(g));
    const verdict = scopeRed?.meta?.collateral as ScopeCollateralVerdict | undefined;
    const worker = journal.read().reverse().find((e) => e.taskId === t.id && e.event === "worker-result");
    const disposition = classifyRepairDisposition({
      // OBS-1072 add.2: hints are lexed from the readable excerpt, never from terminal control bytes.
      results: results.map((g) => ({ ...g, details: readableExcerpt(g.details),
        // Queue row 235 (D-2134): oracle output has the same readable boundary as gate details.
        ...(Array.isArray(g.meta?.oracles) ? { meta: { ...g.meta, oracles: g.meta.oracles.map((oracle) =>
          oracle && typeof oracle === "object" && typeof oracle.output === "string"
            ? { ...oracle, output: readableExcerpt(oracle.output) } : oracle) } } : {}),
      })), files: t.files, inventory: changed,
      refusalSummary: worker?.data.ok === false && typeof worker.data.summary === "string" ? worker.data.summary : undefined,
    });
    for (const diagnostic of disposition.diagnostics) {
      journal.append("scope-hint-unresolved", t.id, {
        paths: [diagnostic.candidate], reason: diagnostic.reason, diagnostic, attempt: attempts + 1,
      });
    }
    if (disposition.blocker === "infra") return false;
    if (!disposition.blocker && (disposition.kind === "scope-request" || disposition.kind === "authoring")) {
      const paths = disposition.paths;
      const scopeRequest = disposition.kind === "scope-request";
      const classification = {
        gate: disposition.source, paths, repair: `files[] repair hint: ${paths.join(", ")}`,
        attempt: attempts + 1, chargeable: false, source: "diagnostic",
      };
      if (scopeRequest) journal.append("scope-request", t.id, classification);
      else journal.append("scope-authoring", t.id, classification);
      const approveCommand = `tickmarkr approve ${runId} ${t.id} --files ${paths.map((path) => /^[\w./-]+$/.test(path) ? path : shq(path)).join(",")}`;
      await park(t, `${scopeRequest ? "scope request" : "authoring defect"} — files[] repair hint: ${paths.join(", ")}; current files[]: ${t.files.join(", ")}${scopeRequest ? `\n${approveCommand}` : ""}`,
        scopeRequest ? "scope-request" : "authoring", assignment, attempts, startMs, gateFails, consults, tokens, 0, retryMode,
        { ...(scopeRequest ? { paths, approveCommand, graphDefinitionHash: graphDefinitionHash(graph) } : {}),
          ...(denyOnRed ? onRedDenial(scopeRequest ? "scope request" : "authoring scope red") : {}) });
      return true;
    }
    // A detection site permits the ordinary chargeable policy; it does not itself grant budget.
    if (!verdict) return false;
    if (verdict.authoring) {
      journal.append("scope-authoring", t.id, {
        gate: "scope",
        predicted: verdict.predicted,
        repair: verdict.repair,
        attempt: attempts + 1,
        chargeable: false,
        ...(tokens ? { tokens, meteredDispatches: metered } : {}),
        ...(assignment ? { channel: channelKey(assignment) } : {}),
      });
      await driver.notify(`tickmarkr ${runId}: ${t.id} scope red was PREDICTED — authoring defect, no attempt charged`, { tier: "attention" });
      await park(t, `scope: every out-of-scope path was predicted by the collateral lint before dispatch — authoring defect, not a worker failure. Repair:\n${verdict.repair}`,
        "authoring", assignment, attempts, startMs, gateFails, consults, tokens, 0, retryMode, denyOnRed ? onRedDenial("authoring scope red") : {});
      return true;
    }
    if (verdict.missed.length) {
      journal.append("collateral-miss", t.id, {
        gate: "scope",
        unpredicted: verdict.missed,
        predicted: verdict.predicted,
        attempt: attempts + 1,
      });
    }
    return false;
  };

  // OBS-1158: admission reads the same journal snapshot the sweep folded, through the shared seam.
  let admissionPriority = batteryPriority(startupActions.values());
  const admissible = () => readyTasks(graph, admissionPriority);
  const sweepLiveApprovals = (): void => {
    let events = journal.read();
    if (events.slice(approvalSweepCursor).some((e) => e.event === "task-approved")) {
      refuseStaleApprovals();
      events = journal.read();
    }
    admissionPriority = batteryPriority(pendingDaemonApprovalActions(events).values());
    pendingGrantTasks = new Set(pendingScopeGrants(events).map((row) => row.taskId));
    const approvals = events.slice(approvalSweepCursor)
      .filter((e) => e.event === "task-approved" && e.taskId);
    approvalSweepCursor = events.length;
    if (approvals.length) enactApprovals(events, approvals);
    sweepSlots(events); // after the approvals, so auto counts the work they release
  };
  const enactApprovals = (events: JournalEvent[], approvals: readonly JournalEvent[]): void => {
    // Replay every authority from this pass's single snapshot. In particular, helper reads must
    // neither rescan the file under load nor observe approvals beyond approvalSweepCursor.
    // Keep audit writes on the live journal so narration and persistence retain their owner.
    const sweepJournal = Journal.open(repoRoot, runId);
    sweepJournal.read = () => events;
    sweepJournal.append = journal.append.bind(journal);
    graph = applyScopeAmendments(graph, sweepJournal, false, releaseGraph); // OBS-1073: same release as launch
    const actions = pendingDaemonApprovalActions(events);
    const nextResume = sweepJournal.replayResumeState();
    const nextSatisfied = sweepJournal.replaySatisfiedGates(undefined, graph.tasks);
    let changed = false;
    for (const taskId of new Set(approvals.map((e) => e.taskId!))) {
      const action = actions.get(taskId);
      if (!action || action.authority === "inert") continue;
      if (approvals.some((e) => e.taskId === taskId && answersGate(e, events))) approved.add(taskId);
      const state = nextResume.get(taskId);
      if (state) resume.set(taskId, state);
      else resume.delete(taskId);
      const gate = nextSatisfied.get(taskId);
      if (gate) satisfiedGates.set(taskId, gate);
      else satisfiedGates.delete(taskId);
      if (action.authority !== "waiver") replayedGateResults.delete(taskId);
      try {
        const task = getTask(graph, taskId);
        if (task.status === "human" || task.status === "failed") {
          graph = setStatus(graph, taskId, "pending");
          changed ||= !pendingGrantTasks.has(taskId);
        }
      } catch {
        // Unknown task in a stale journal: approval replay is inert, like the other journal folds.
      }
    }
    if (changed) saveProjection(graph);
  };

  // Queue row 372 (D-2186): lifted out of execTask so a graph-changed resume reads a parked task's work by the same rules.
  // Queue row 240 (D-2138): absence of a directory says nothing about its recorded work.
  type TaskWork = { head?: string; emptyTip?: string; commits: string[]; snapshot?: string; rebuiltFrom?: "removal" | "branch"; preservedRef?: string; pinTip?: () => Promise<void>; error?: string };
  // `strict` (row 372, D-2186 add.14): a graph-changed release reads the work it releases on from the repository's own
  // refs — the task branch, its removal row and its preserved ref, run against the main repository — never from the
  // checkout's HEAD or .git file. An unresolvable ref proves neither a committed head nor its absence — it returns
  // `error`, never zero commits — and a preserved ref holding the task's newest work is recovered as approve's recheck does.
  const taskWorkReader = (taskId: string, strict = false) => async (taskBase: string, priorWt: string, events = journal.read(), deferPin = false, replay = false): Promise<TaskWork> => {
    const read = async (command: string, cwd = repoRoot): Promise<string> => {
      const result = await shGit(command, cwd);
      if (result.code !== 0) throw new Error(result.stderr || result.stdout || `git exited ${result.code}`);
      return result.stdout.trim();
    };
    const taskBranch = `${branch}--${taskId}`;
    const branchRef = `refs/heads/${taskBranch}`;
    const branchTip = async (): Promise<string | undefined> => {
      const exists = await shGit(`git show-ref --verify --quiet ${shq(branchRef)}`, repoRoot);
      if (exists.code !== 0 && (exists.code !== 1 || exists.stderr.trim())) throw new Error(exists.stderr || exists.stdout || `branch read exited ${exists.code}`);
      return exists.code === 0 ? await read(`git rev-parse --verify ${shq(`${branchRef}^{commit}`)}`) : undefined;
    };
    const ahead = async (head: string, cwd = repoRoot) => (await read(`git log --reverse --format=%H ${shq(taskBase)}..${shq(head)}`, cwd)).split("\n").filter(Boolean);
    // Row 372 (D-2186): the newest worktree-preserved row, read only for a release; an unresolvable one fails the read.
    const preserved = strict ? [...events].reverse()
      .find((e) => e.event === "worktree-preserved" && e.taskId === taskId && typeof e.data.ref === "string" && e.data.ref !== "") : undefined;
    const preservedHead = async (ref: string): Promise<string> => {
      const resolved = await shGit(`git rev-parse --verify ${shq(`${ref}^{commit}`)}`, repoRoot);
      const head = resolved.stdout.trim();
      if (resolved.code !== 0 || !head) throw new Error(`the preserved ref ${ref} does not resolve: ${resolved.stderr.trim()}`);
      return head;
    };
    let checkout = existsSync(priorWt);
    if (strict && !checkout) {
      try {
        statSync(priorWt);
        checkout = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") return { commits: [], error: `Queue row 372 (D-2186): cannot stat the task checkout ${priorWt}: ${code ?? String(error)}` };
      }
    }
    // Row 412 (D-2187 add.67, add.156): a stray at the path is no checkout to read; recreation quarantines it.
    if (checkout && !strict) {
      try { checkout = await isRegisteredWorktree(priorWt, repoRoot); }
      catch (error) {
        if (!replay) throw error;
        return { commits: [], error: String(error) };
      }
    }
    if (checkout) {
      if (!strict) {
        if (!replay) return { head: await gitHead(priorWt), commits: await commitsAheadOf(taskBase, priorWt) };
        try {
          const head = await read("git rev-parse HEAD", priorWt);
          if (!head) throw new Error("git returned no HEAD");
          return { head, commits: await ahead(head, priorWt) };
        } catch (error) {
          return { commits: [], error: `cannot read the task checkout ${priorWt}: ${String(error).trim()}` };
        }
      }
      try {
        // Row 372 (D-2186 add.14): the work is the task branch tip, read from this repository's refs. The checkout never
        // proves work; it can only REFUSE a release, because the battery and the dispatch path act on it. So it must be
        // the task's own linked worktree at that tip: Git resolves it under this repository's common dir, through the
        // administrative record whose back-pointer names THIS checkout's .git, with HEAD at the branch tip. A missing
        // .git (discovery reaches the parent repository), one redirected to the main git dir or to a sibling worktree's
        // record, or a HEAD that left the branch would otherwise read another tree's HEAD as zero commits and fund a
        // worker over the task's surviving committed work — each keeps the park instead.
        const tip = await branchTip();
        if (preserved) await preservedHead(String(preserved.data.ref));
        const [top, gitDir, common] = (await read("git rev-parse --path-format=absolute --show-toplevel --absolute-git-dir --git-common-dir", priorWt)).split("\n");
        const ours = realpathSync(await read("git rev-parse --path-format=absolute --git-common-dir"));
        const pointsBack = (admin: string): boolean => {
          try { return realpathSync(resolve(admin, readFileSync(join(admin, "gitdir"), "utf8").trim())) === realpathSync(join(priorWt, ".git")); }
          catch { return false; }
        };
        const head = await read(`git rev-parse --verify ${shq("HEAD^{commit}")}`, priorWt);
        if (!tip || !top || !gitDir || !common || realpathSync(top) !== realpathSync(priorWt) || realpathSync(common) !== ours
          || realpathSync(gitDir) === ours || !pointsBack(gitDir) || head !== tip) {
          throw new Error(`git resolves it as ${top ?? "?"} (git dir ${gitDir ?? "?"}, HEAD ${head.slice(0, 12)}), not this task's own linked worktree at its branch ${taskBranch} (${tip?.slice(0, 12) ?? "absent"}) — its .git is missing or points elsewhere, or its HEAD left the branch`);
        }
        return { head: tip, commits: await ahead(tip) };
      } catch (error) {
        return { commits: [], error: `Queue row 372 (D-2186): cannot read the task checkout ${priorWt}: ${(error instanceof Error ? error.message : String(error)).trim()}` };
      }
    }
    try {
      const ancestor = async (base: string, head: string): Promise<boolean> => {
        const result = await shGit(`git merge-base --is-ancestor ${shq(base)} ${shq(head)}`, repoRoot);
        if (result.code !== 0 && result.code !== 1) throw new Error(result.stderr || result.stdout || `ancestry exited ${result.code}`);
        return result.code === 0;
      };
      const tip = await branchTip();
      const removalAt = events.map((e) => e.event === "worktree-removed" && e.data.task === taskId).lastIndexOf(true);
      const removal = events[removalAt];
      if (removal && !events.slice(removalAt + 1).some((e) => e.event === "worktree-recreation" && e.taskId === taskId)
        && typeof removal.data.head === "string") {
        const resolved = await shGit(`git rev-parse --verify ${shq(`${removal.data.head}^{commit}`)}`, repoRoot);
        const head = resolved.stdout.trim();
        if ((strict || replay) && (resolved.code !== 0 || !head)) throw new Error(`the recorded removal head ${removal.data.head} does not resolve: ${resolved.stderr.trim()}`);
        if (resolved.code === 0 && head && (!tip || await ancestor(tip, head))) {
          const commits = await ahead(head);
          let snapshot: string | undefined;
          if (typeof removal.data.ref === "string") {
            const pinned = await read(`git rev-parse --verify ${shq(`${removal.data.ref}^{commit}`)}`);
            if (pinned !== head) snapshot = removal.data.ref;
          }
          return { head, commits, snapshot, rebuiltFrom: "removal" };
        }
      }
      // Row 372 (D-2186): the preserved ref holds the task's work when no task branch remains or it extends the
      // branch tip (OBS-1022's rule).
      if (preserved) {
        const preservedRef = String(preserved.data.ref);
        const head = await preservedHead(preservedRef);
        if (!tip || (head !== tip && await ancestor(tip, head))) return { head, commits: await ahead(head), preservedRef };
      }
      if (!tip) return { commits: [] };
      const commits = await ahead(tip);
      if (commits.length === 0) return { commits: [], emptyTip: tip };
      const dispatch = lastRoutedDispatch(events, taskId);
      const base = dispatch?.data.base === undefined ? events.find((e) => e.event === "run-start")?.data.baseRef : dispatch.data.base;
      if (typeof base !== "string" || !await ancestor(base, tip)) throw new Error("tip does not descend from its recorded dispatch base");
      const pinTip = async () => {
        const ref = `refs/tickmarkr/preserved/${tip}`;
        await read(`git update-ref ${shq(ref)} ${shq(tip)}`);
        journal.append("worktree-preserved", taskId, { ref, ...producerFields(knownProducer(journal.read(), taskId)) });
      };
      if (!deferPin) await pinTip();
      return { head: tip, commits, rebuiltFrom: "branch", ...(deferPin && { pinTip }) };
    } catch (error) {
      return { commits: [], error: `Queue row 240 (D-2138): cannot rebuild task branch ${taskBranch}: ${error instanceof Error ? error.message : String(error)}` };
    }
  };

  // OBS-1168(c): every gate callback is bound to the engagement that asked for it. Once the scheduler
  // settles that engagement (done, parked or failed), a late sibling's event is dropped, never journaled.
  const engagements = new Map<string, object>();
  const execTask = async (t: Task): Promise<void> => {
    const engagement = {};
    engagements.set(t.id, engagement);
    const liveEngagement = () => engagements.get(t.id) === engagement;
    const decisionsAtStart = journal.read();
    const approvalAction = pendingDaemonApprovalActions(decisionsAtStart).get(t.id);
    let scopeGrant = pendingScopeGrants(decisionsAtStart).find((row) => row.taskId === t.id);
    const admitGrant = async (running = false): Promise<boolean> => {
      const grant = scopeGrant;
      if (!grant) return true;
      const serialization = await acquireApprovalSerialization(repoRoot, runId);
      try {
        fatalStop.signal.throwIfAborted();
        // A sibling scope request may have published its audit while this task built its
        // checkout or brief. Use the current projection under the approval lock.
        journal.recoverPublications();
        graph = applyScopeAmendments(graph, journal, false, releaseGraph);
        const projected = admitScopeGrant(running ? setStatus(graph, t.id, "running") : graph, journal, grant);
        if (!projected) return false;
        pendingGrantTasks.delete(t.id);
        saveProjection(projected);
        graph = projected;
        scopeGrant = undefined;
        return true;
      } catch (error) {
        fatalStop.abort(error);
        throw error;
      } finally {
        serialization.release();
      }
    };
    const fundedRerun = approvalAction?.authority === "worker";
    let seatsReprobed = false; // row 417: one retired-seat sweep per recheck enactment, never again on a regate
    const startMs = Date.now();
    let stallSeat: string | undefined;
    let stallReaps = 0;
    let reapedWorktreeRef: string | undefined;
    const taskTimeoutMinutes = t.timeoutMinutes ?? cfg.taskTimeoutMinutes;
    if (t.humanGate && (!approved.has(t.id) || isTombstoneTask(t))) {
      // GATE-08: the condition is the APPROVAL, never the code path. `!opts.resume` (or any run-phase
      // term) would silently dispatch every unapproved gate that becomes ready during a resume — pinned
      // by the resume-path guard pin in tests/run/daemon.test.ts (the only test that reaches this guard
      // on the resume path; a park-then-resume task is filtered out by readyTasks() and never gets here).
      await park(t, humanGateReason(t.title), "human-gate", null, 0, startMs);
      return;
    }

    const staleGrantReason = "scope grant refused because the parked task definition or decision binding changed";
    if (scopeGrant) {
      const widened = projectScopeGrant(t, scopeGrant);
      if (!widened) {
        await park(t, staleGrantReason, "infra", null, 0, startMs);
        return;
      }
      t = widened;
    }

    // The driver owns how a checkout is created, but runDaemon owns the destructive transition:
    // every task-checkout recreation passes through this wrapper before any driver can remove the
    // old path. A preservation failure throws and therefore leaves the old checkout in place. The
    // row is deliberately written before the later worktree-recreation row so the journal cannot
    // describe only the commits it carried while omitting uncommitted work the removal destroyed.
    const producerNow = (): PreserveProducer => knownProducer(journal.read(), t.id);
    const readTaskWork = taskWorkReader(t.id);
    const recreateTaskWorktree = async (taskBranch: string, taskBase: string, priorWt: string) => {
      await requireWorkersEnded(journal.dir, t.id); // queue row 391: every replaced checkout, a recheck's included
      await diskRoom(priorWt); // before the snapshot below, so an edit made during the wait is in it
      const producer = producerNow();
      const ref = await preserveWorktree(priorWt, producer);
      if (ref) journal.append("worktree-preserved", t.id, { ref, ...producerFields(producer) });
      // Queue row 223 (D-2118): only this typed add race buys retries, with three adds total.
      const addWorktree = () => {
        requireDiskSpace(priorWt, "task");
        return driver.worktree(repoRoot, taskBranch, taskBase);
      };
      // Row 412 (D-2187 add.67): a safety ref one attempt created is removed by a later attempt's success.
      return ownSafetyRefs(async () => { for (let attempt = 1; ; attempt++) {
        try { return await addWorktree(); }
        catch (error) {
          // Row 412 (D-2187 add.67): one quarantine and ONE plain retry, outside the admin-race loop.
          if (error instanceof WorktreePathExistsError) return quarantineAndRetry(error, addWorktree, (data) => journal.append("worktree-quarantine", t.id, data));
          if (!(error instanceof WorktreeAdminRaceError) || attempt >= 3) throw error;
          journal.append("worktree-add-retry", t.id, { attempt, nextAttempt: attempt + 1, evidence: error.evidence });
        }
      } }, priorWt);
    };

    // A dead worker with a clean checkout still needs a durable recovery handle: there may be no
    // pane left to identify even the commit it was dispatched from. preserveWorktree deliberately
    // creates no ref for ordinary clean recreations, so this exceptional terminal path pins HEAD
    // explicitly under the same recovery namespace. Reconfirm the delta immediately before the
    // ref write; a change or unreadable recheck withdraws the park.
    const preserveDeadWorker = async (worktree: string, taskBase: string): Promise<{
      state: WorktreeComparison;
      ref?: string;
    }> => {
      const state = await observeWorktreeDelta(taskBase, worktree);
      if (state !== "unchanged") return { state };
      const head = await gitHead(worktree);
      const ref = `refs/tickmarkr/preserved/${head}`;
      const updated = await shGit(`git update-ref ${shq(ref)} ${shq(head)}`, worktree);
      if (updated.code !== 0) throw new Error(`could not preserve dead worker HEAD at ${ref}: ${updated.stderr || updated.stdout}`);
      return { state, ref };
    };

    const repairRoutingState = (events: JournalEvent[]) => {
      const own = effectiveEvents(events).filter((e) => e.taskId === t.id);
      const approvalAt = own.map((e) => e.event).lastIndexOf("task-approved");
      const decisions = foldDecisions(events);
      const funding = decisions.repairs.get(t.id);
      const funded = funding?.row;
      const brief = decisions.upholdBriefs.get(t.id);
      const decision = decisions.pending.get(t.id);
      const cancelledUphold = decisions.cancelledUpholds.has(t.id);
      const uphold = decision?.action.release === REVIEW_UPHELD_RELEASE && !cancelledUphold ? decision.row : undefined;
      const verdict = uphold && upheldVerdictIndex(events, uphold);
      const beforeDecision = verdict === undefined ? own.slice(0, uphold ? approvalAt : own.length) : events.slice(0, verdict);
      const recordedSource = uphold && funded?.data.uphold !== true ? undefined : funded?.data.sourceAuthor;
      const source = recordedSource === undefined ? routedAssignment(beforeDecision, t.id)
        : DispatchAssignmentSchema.safeParse(recordedSource).data;
      const capGate = isRecord(funded?.data.capRepair) ? funded.data.capRepair.gate : undefined;
      const reviewRed = Array.isArray(funded?.data.gates) && funded.data.gates.includes("review");
      const recheckFunded = recheckFunds(events, own[approvalAt], funded);
      return { uphold, brief, source, capGate, reviewRed, funding, recheckFunded, cancelledUphold, pending: uphold !== undefined || funding !== undefined };
    };
    const initialEvents = journal.read();
    const restoringRepair = repairRoutingState(initialEvents);
    const rs = resume.get(t.id);
    let r: ReturnType<typeof route>;
    if (restoringRepair.pending) {
      const seed = restoringRepair.source ?? channels[0];
      if (!seed) {
        const { uphold, capGate, reviewRed } = restoringRepair;
        const reason = `${uphold ? "uphold" : "repair"} route refused because the task-dispatch assignment is missing and no worker channel is available. The reviewer pool cannot be preserved.`;
        journal.append("repair-route", t.id, { phase: "dispatch", uphold: !!uphold, source: null, channel: null, reason });
        await park(t, reason, capGate ? "diff-cap" : uphold || reviewRed ? "gate-fail" : "infra",
          null, uphold ? journal.replayResumeState().get(t.id)?.attempts ?? 0 : rs?.attempts ?? 0, startMs,
          0, 0, undefined, 0, "fresh", capGate ? { failedGate: capGate } : {});
        return;
      }
      // A pending repair is routed against its carry below. Static routing cannot enact it.
      r = { assignment: seatAssignment(seed), ladder: ladderFor(t, cfg.routing.map[t.shape]), lints: [], provenance: "repair routing pending" };
    } else {
      try {
        r = route(t, cfg, channels, profile, undefined, demotedChannels, undefined, graph.tasks);
      } catch (err) {
        // Queue row 397 (D-2187 add.23): a refusal only the in-run exclusion set caused parks, recoverably.
        const pooled = poolExclusionPark(err, runId, t, cfg, channels, profile, demotedChannels, journal.readSourced(), graph.tasks);
        if (!pooled && !scopeGrant) throw err;
        await park(t, pooled?.reason ?? String(err), "infra", null, 0, startMs, 0, 0, undefined, 0, "fresh", pooled?.details);
        return;
      }
    }
    for (const lint of r.lints) journal.append("routing-lint", t.id, { lint });
    // VIS-02: journal a deviation from the static choice ONLY when one occurred (greppable absence = no deviation)
    if (r.deviation) journal.append("route-deviation", t.id, { ...r.deviation, provenance: r.provenance });
    let assignment = r.assignment;
    // Phase 46 (RES-01/RES-02, incident run-20260711-185020 L57-58): resume continues the escalation
    // ladder. Replaying `tried` alone does NOT fix the incident — the first post-resume assignment comes
    // from route() above, which is history-free by design and statically re-picked the consult-banned
    // channel 2 ms after run-resume (daemon.ts:160, the incident's exact mechanism). The override below
    // IS the fix; the tried seed and the attempt-loop start close RES-01/RES-02 alongside it.
    //
    // v1.24 OBS-18: a task-approved{release:attempt-cap} zeros rs.attempts (fresh budget) and clears
    // lastAssignment while keeping tried, so the restore below is skipped — after a
    // fresh-budget release, prefer nextChannel over the surviving tried-list so burned channels are
    // not re-tried first (consult bans / prior failovers survive the release).
    const suspectChannels = new Set(rs?.suspectChannels);
    const isSuspect = (seat: Assignment) => suspectChannels.size > 0 && channelExclusion(channels, suspectChannels)(seat);
    // Sibling tasks may demote a channel while this worker runs. Read those exclusions and the
    // journal's outstanding consult reroute at each pick.
    const excludedForTask = (events = journal.read()) => {
      const banned = pendingConsultReroute(events, t.id)?.data.bannedChannel;
      return suspectChannels.size || typeof banned === "string"
        ? new Set([...demotedChannels, ...suspectChannels, ...(typeof banned === "string" ? [banned] : [])])
        : demotedChannels;
    };
    let bootstrapExhausted: string | undefined;
    const contentDigest = taskContentDigest(t);
    const previousDispatch = lastRoutedDispatch(initialEvents, t.id);
    // A later candidate-only round binds its own attempt without a worker dispatch.
    const previousRound = initialEvents.slice(previousDispatch ? initialEvents.indexOf(previousDispatch) : 0).reverse()
      .find((row) => row.taskId === t.id && row.event === "candidate-dispatch") ?? previousDispatch;
    const recordedGraphPath = join(journal.dir, "graph.json");
    const recordedTask = existsSync(recordedGraphPath)
      ? (JSON.parse(readFileSync(recordedGraphPath, "utf8")) as { tasks: Task[] }).tasks.find((task) => task.id === t.id)
      : undefined;
    const routingHintsChange = (events: JournalEvent[]) => {
      const dispatch = lastRoutedDispatch(events, t.id);
      const hasHints = dispatch && "routingHints" in dispatch.data;
      if (!recordedTask && !hasHints) return { pin: false, floor: false };
      const prior = hasHints ? dispatch.data.routingHints as Task["routingHints"] : recordedTask?.routingHints;
      return { pin: JSON.stringify(prior?.pin) !== JSON.stringify(t.routingHints?.pin), floor: prior?.floor !== t.routingHints?.floor };
    };
    const initialHintsChange = routingHintsChange(initialEvents);
    const hintsChanged = initialHintsChange.pin || initialHintsChange.floor;
    if (rs && hintsChanged && !restoringRepair.pending) journal.append("restore-rerouted", t.id, {
      from: rs.lastAssignment ? channelKey(rs.lastAssignment) : rs.tried.at(-1) ?? null,
      to: channelKey(assignment),
      reason: initialHintsChange.pin ? "pin changed" : "floor changed",
    });
    // OBS-1161: no `attempts > 0` guard — every release already clears lastAssignment in the replay,
    // and a lastAssignment at zero attempts is a first dispatch whose capacity requeue was taken back:
    // the seat is still in force, so restore it instead of failing over its own tried[] entry early.
    // OBS-1187: a restored seat must still be a member of the task's pool (the operator may have closed it).
    // F/W (D-718): and not excluded under the router's one meaning — its raw key, or a probed identity
    // it shares with an excluded channel; an unprobed seat is excluded by its raw key alone.
    if (!restoringRepair.pending && !hintsChanged && rs?.lastAssignment
        && channels.some((c) => channelKey(c) === channelKey(rs.lastAssignment!))
        && inTaskPool(t, cfg, channelKey(rs.lastAssignment))
        && !channelExclusion(channels, demotedChannels)(rs.lastAssignment)) {
      assignment = rs.lastAssignment; // restore the consult-chosen assignment (bypasses route()'s static re-pick)
    } else if (!restoringRepair.pending && !hintsChanged && rs && rs.tried.length && !t.routingHints?.pin) {
      // trailing-reroute edge (kill between verdict and dispatch), a stale fleet, OR a fresh-budget
      // release (attempts 0 + non-empty tried): pick a failover over the replayed exclusions via the
      // EXISTING nextChannel `tried` parameter — zero router changes (D-03).
      // A task pin follows the fresh route while repairs use their own author-aware route below.
      // OBS-1169: an adapter a bootstrap failover escalated away from stays out, sibling or none.
      const escalatedOut = channels.filter((c) => rs.escalatedAdapters?.includes(c.adapter)).map(channelKey);
      const next = nextChannel(assignment, t, cfg, channels, [...rs.tried, ...Object.keys(rs.escalated ?? {}), ...escalatedOut], profile, excludedForTask());
      if (next) assignment = next;
      // ponytail: nextChannel null (every channel already tried / none available) — keep the static
      // assignment and proceed. Dispatching on a previously-tried channel beats deadlocking a resumed
      // run; a park-instead policy can come later if it ever bites.
      // OBS-1169: …except onto an escalated adapter — that relaunches the broken bootstrap, so it parks infra below.
      else if (rs.escalatedAdapters?.includes(assignment.adapter)) bootstrapExhausted = channelKey(assignment);
    }
    const taskHistory = effectiveEvents(initialEvents).filter((e) => e.taskId === t.id); // OBS-1178: only an effective decision opens an engagement
    // Lifetime identity counts every dispatch, including legacy and unchargeable rows. Releases
    // reset the budget below, never this counter; observational annotations do not consume it.
    let nextWorkerDispatchOrdinal = taskHistory.filter((e) => e.event === "task-dispatch").length;
    const lastApproval = taskHistory.map((e) => e.event).lastIndexOf("task-approved");
    const priorClimb = taskHistory.slice(lastApproval + 1).reverse().find((e) => e.event === "tier-escalated");
    if (!restoringRepair.pending && !hintsChanged && priorClimb && taskHistory.indexOf(priorClimb) > taskHistory.indexOf(previousDispatch!)) {
      const target = channels.find((c) => channelKey(c) === priorClimb.data.to && !demotedChannels.has(channelKey(c))
        && inTaskPool(t, cfg, channelKey(c)));
      if (target) assignment = seatAssignment(target);
    }
    // pre-kill invariant: tried always contains the current assignment. Spread, never alias the
    // journal-derived array (no hidden mutation of replayed state).
    const tried = [...new Set([...(rs?.tried ?? []), ...suspectChannels, channelKey(assignment)])];
    // OBS-1169 add.1: channels excluded because their whole adapter was escalated away from ride
    // `tried` (nextChannel's one exclusion input) but were never launched — keep the true reason so
    // the dispatch row never labels an unlaunched sibling "already tried".
    const vendorEscalated = new Map<string, string>();
    // …and a resume restores them with their reasons, apart from the channels actually dispatched.
    for (const [k, why] of Object.entries(rs?.escalated ?? {})) {
      if (tried.includes(k)) continue;
      tried.push(k);
      vendorEscalated.set(k, why);
    }
    // OBS-1169 add.2: the ADAPTER exclusion itself, apart from any sibling channel — a single-channel
    // adapter has no untried sibling to carry it, yet its exhausted channel must stay out of the
    // recycle pool (and a resume's) until the release that clears `tried`.
    const escalatedAdapters = new Set<string>(rs?.escalatedAdapters ?? []);
    const recycleExcluded = (): string[] =>
      [channelKey(assignment), ...channels.filter((c) => escalatedAdapters.has(c.adapter)).map(channelKey)];
    const nextEligible = (skip: string[], events?: JournalEvent[]) => nextChannel(assignment, t, cfg, channels, skip, profile, excludedForTask(events));
    // Prefer an untried seat. A previously tried healthy seat may still host a fresh worker.
    const skipSuspect = () => {
      const next = nextEligible(tried) ?? nextEligible(recycleExcluded());
      if (!next) return false;
      assignment = next;
      if (!tried.includes(channelKey(next))) tried.push(channelKey(next));
      return true;
    };
    const suspectExhaustion = () => `startup failure on ${channelKey(assignment)} and no eligible channel remains${poolExhaustion(t, cfg)}`;
    const escalateAdapter = (adapter: string, reason: string) => {
      escalatedAdapters.add(adapter);
      for (const c of channels) {
        const k = channelKey(c);
        if (c.adapter !== adapter || tried.includes(k)) continue;
        tried.push(k);
        vendorEscalated.set(k, reason);
      }
    };
    // VIS-02 convention: absence = no seeding happened. The observable surface for criterion 2's
    // exclusion-list-equality oracle. Daemon-side append only — no journal.ts write-path change (Phase 48
    // stays unblocked); inert to replayStatuses (unknown events ignored, pinned at journal.test.ts:70-80).
    const recordResumeRestore = () => {
      if (rs) journal.append("resume-restore", t.id, {
        attempts: rs.attempts, tried: [...tried], assignment,
        workerDispatchOrdinal: previousDispatch?.data.workerDispatchOrdinal ?? null,
      });
    };
    if (rs && !restoringRepair.uphold) {
      if (!restoringRepair.pending && isSuspect(assignment)) skipSuspect();
      recordResumeRestore();
    }
    if (!restoringRepair.pending && bootstrapExhausted === channelKey(assignment)) { // a later tier-climb restore may have moved it off
      await park(t, `${bootstrapExhausted} failed at bootstrap and no eligible channel remains after resume${poolExhaustion(t, cfg)}`, "infra",
        assignment, rs?.attempts ?? 0, startMs, 0, 0, undefined, 0, "fresh", { cause: "bootstrap", channel: bootstrapExhausted });
      return;
    }
    // Keep one live list: recovery retries must see exclusions added by onGate during the round. It starts
    // empty on resume too: a replayed demotion is soft (demotedReviewers), retirement is the run tally.
    const badReviewers: string[] = [];
    // v2.6.8 T1: a seat that failed to launch (any launchCause) is excluded for the CURRENT round only —
    // after its one bounded same-seat launch retry (run-gates), so an always-refusing pool still ends the
    // round — and is never struck task-wide or run-wide: a later round may seat it again.
    let roundTimeouts: string[] = [];
    const noteReviewEvent = (note: Extract<GateEvent, { phase: "note" }>) => {
      if (note.result) checkNodeRuntimes();
      // The same-seat launch retry is bounded per candidate: its row carries the commit it was spent on.
      const pick = note.name === "review-pick" || note.name === "review-closure-pick";
      const e = (note.name === "review-infra-retry" || pick) && gateSubject
        ? { ...note, payload: { ...note.payload, commit: gateSubject.commit, ...(pick ? { attempt: gateSubject.attempt } : {}) } } : note;
      journal.append(e.name, t.id, e.payload);
      if (e.name === "review-no-verdict" && typeof e.payload.reviewer === "string") {
        // Row 417; D-2187 add.78: a transport death (cause transport) is a task-local strike here — the seat
        // sits out the rest of this task's round — and nothing run-wide, so the next task may pick it.
        // A usage limit ends: the run's tally keeps the seat out until then, and this round is over by itself.
        const strikes = launchFailureNote(e.payload) || e.payload.cause === "usage-limit" ? roundTimeouts : badReviewers;
        if (!strikes.includes(e.payload.reviewer)) strikes.push(e.payload.reviewer);
      }
      // OBS-1196: a seat whose same-subject re-emission delivered a valid verdict was a delivery flake,
      // not a bad reviewer — it stays seatable for this task's later rounds.
      if (e.name === "review-reemission" && e.payload.delivered === true && typeof e.payload.reviewer === "string") {
        const at = badReviewers.indexOf(e.payload.reviewer);
        if (at >= 0) badReviewers.splice(at, 1);
      }
    };
    // Keep the measured siblings, including a red judge, while replacing only a missing review.
    // Every seat that returned no verdict is excluded for this task — a launch failure for this round only,
    // after its one bounded relaunch — and a retired seat for the run, so the loop is bounded by the eligible pool.
    const runReviewRecovery = async (task: Task, ctx: GateContext, allowSelection = true, singleExecution = false) => {
      // Row 337 (D-2181 D2): the reserved interruption retry and an interrupted subject's operator recheck
      // are each exactly ONE full execution — no in-gate infra or host-starved remeasurement and no
      // stale-proof replacement job adds another (runGates enforces it from this one flag).
      ctx.singleExecution = singleExecution ? true : undefined;
      ctx.reviewHead = gateSubject?.head;
      const head = gateSubject?.head;
      if (candidateProof && head) ctx.deferFullTest = () => ({ gatedHead: head, roundTree: readRawStackCommit(repoRoot, head).tree });
      ctx.authorizeInfraRetry = !singleExecution && cfg.executionPolicy?.boundedInfrastructure
        ? (subject, cause) => reserveInfrastructureRetry(journal.read(), task.id, subject, journal.append.bind(journal), cause) : undefined;
      if (repairSelection && allowSelection) {
        const decision = repairSelectionDecision(journal.read(), task.id, true);
        ctx.selectTests = decision.selectTests;
        ctx.requiredRepairTests = decision.requiredFiles;
        ctx.selectionReason = decision.reason;
      } else if (repairSelection) {
        // A recheck runs the full suite; its recorded scope keeps a red there attributable.
        ctx.selectTests = false;
        ctx.selectionReason = "recheck-full-suite";
      }
      // OBS-1151: every round judges fresh; the journal's earlier judgments (this run and before a
      // resume) are only the subjects a reversed ruling is compared against.
      ctx.priorJudgments = priorJudgments(journal.read(), task.id);
      // Resume and ordinary verification share this boundary. Count persisted rounds so a
      // resumed daemon cannot reuse a previous round's identity within the same attempt.
      // Row 337 (D-2181 D3): the attempt and subject a verdict this round executes is stored under.
      ctx.provenance = gateSubject ? { runId, taskId: task.id, attempt: gateSubject.attempt, subject: gateSubject.commit } : undefined;
      ctx.buildReceiptIdentity = {
        runId, taskId: task.id, attempt: gateSubject?.attempt ?? 0,
        gateRound: journal.read().filter((row) => row.taskId === task.id
          && row.event === "phase-start" && row.data.phase === "gates").length,
      };
      roundTimeouts = [];
      // v2.6.8 T1: the same-seat launch retries this candidate already spent, replayed from the journal so
      // a recovery round, a recheck or a resume never re-grants one (and never turns one into a strike).
      const launchRetried = () => journal.read().filter((row) => row.taskId === task.id && row.event === "review-infra-retry"
        && row.data.sameSeat === true && row.data.commit === gateSubject?.commit && typeof row.data.reviewer === "string")
        .map((row) => row.data.reviewer as string);
      // C: every gate-round boundary — a returned or a THROWN round — publishes the one row held behind
      // a still-pending sibling and forgets the pending set, before any park or task-failed row lands.
      // v2.6.8 T1: a review result whose recovery pool is retired-only is classified BEFORE it is published
      // (retiredOnly), and the round returns that same parked result, so the journal row and the result the
      // park reads state one outcome — an infrastructure no-verdict, never a failed review.
      const gateRound = async (subject: Task, reviewFallbackReason?: string) => {
        const parked = new Map<GateResult, GateResult>();
        try {
          // Row 419 (D-2187 add.89): every round's review brief carries the run's rulings for this task, folded fresh.
          const events = journal.read();
          const reviewSubject = withRulings({ ...subject, reviewFleet: () => ({ health, retired: retiredReviewSeats(reviewNoVerdicts) }) }, events, t.id, t);
          const roundCtx = { ...ctx, excludeReviewers: [...badReviewers, ...roundTimeouts],
            ...(subject.gates.includes("review") && {
              carriedFindings: outstandingReviewFindings(events, task.id), reviewClosure: activeReviewClosure(events, task.id),
            }),
          };
          const inputs = subject.gates.some(isSemanticGate) ? semanticInputs(reviewSubject, roundCtx, events) : undefined;
          const reusedSemantics = inputs && gateSubject?.reuseSemantics
            ? reusableSemanticGreens(events, task.id, { commit: gateSubject.commit, base: roundCtx.baseRef }, inputs) : undefined;
          // A command or named test may read the integration branch, so its answer is not carried over a sibling's publication.
          if (gateSubject?.integrationMoved && subject.acceptance.some((item) => typeof item === "object" && item.oracle !== "judge")) delete reusedSemantics?.acceptance;
          const rerunReason = gateSubject && (ctx.explainRerun || reviewFallbackReason)
            ? gateRerunExplanation(events, task.id, { commit: gateSubject.commit, base: roundCtx.baseRef }, roundCtx, inputs)
            : undefined;
          const done = await withSeatHealth(health, () => runGates(reviewSubject, { ...roundCtx, rerunReason, reusedSemantics, reviewFallbackReason, ownsWorktree: true, journalTestTree: true, launchRetried: launchRetried(),
            semanticVerdictKey: inputs?.verdictKey,
            onReviewCeiling: (reviewer, ceilingMs) => {
              if (liveEngagement()) startGatePhase(task.id, "review", { reviewer, ceilingMs });
            },
            onGate: async (e) => {
              const park = e.phase === "end" && e.gate === "review" ? retiredOnly(e.result) : undefined;
              if (park === undefined || e.phase !== "end") return ctx.onGate?.(e);
              parked.set(e.result, park);
              return ctx.onGate?.({ ...e, result: park });
            } }));
          return { ...done, results: done.results.map((g) => parked.get(g) ?? g) };
        } finally {
          settleParallelRound();
        }
      };
      // The recovery pick carries every preserved author, exactly as reviewGate's own pick does.
      const authors = ctx.carriedAuthors?.length ? [...ctx.carriedAuthors] : [channelKey(ctx.author)];
      // Recovery must honor the gate's floor, including the seats that just failed to
      // return a verdict; a below-floor alternative cannot replace the infra result. This round's
      // launch failures count too — runGates folds every excluded seat into its own floor.
      const pick = (exclude: string[]) => pickReviewer(ctx.author, ctx.channels, exclude, cfg.review.prefer ?? [],
        gateReviewerFloor(task, ctx.cfg, ctx.author, ctx.channels, [...(ctx.priorReviewers ?? []), ...badReviewers, ...roundTimeouts]).floor,
        reviewHistory, undefined, demotedReviewers, carriedAuthorVendors(ctx.authorChannels ?? ctx.channels, authors), authors, ctx.reviewMedians, undefined, ctx.cfg, ctx.authorChannels);
      // v2.6.8 T1: soft preference is not retirement. demotedReviewers — live or replayed on resume — only
      // ranks a seat last, so a once-demoted seat stays seatable; a seat two REAL no-verdict strikes retired
      // is out for the run, so every recovery pick excludes it outright — prefer and history can never
      // resurrect it, and runGates would refuse it anyway. A launch failure is neither: it buys one bounded
      // same-seat relaunch per candidate (launchRetried) and then leaves the seat out of THIS round only.
      const retiredSeats = () => retiredReviewSeats(reviewNoVerdicts);
      // The retired-only recovery park: when retirement is what empties the pool (the pick without the
      // retired exclusion would seat a retired seat), record the seat the pool cannot seat and why, buy
      // no dispatch, and park infrastructure naming it out for the run — never a soft-ranked pick that
      // dispatches it again, never a gate-fail. The tally is seeded from the journal, so every resume
      // or recheck replays this same row and park, whether its round dispatched a seat or found none.
      // It is decided where the review result is published (gateRound): a round that found no eligible
      // reviewer, or a no-verdict no recovery pick can replace — and once more after the round,
      // should another task retire a seat in between. The parked result is the same no-verdict shape every
      // review.ts no-verdict has: in memory `pass: false` (GateResult.pass is a boolean, and an unreviewed
      // candidate fails closed — it never merges), `noVerdict` + `infra`; the gate-result row written for a
      // noVerdict review below drops `pass` and adds `skipped`, so outcome readers, round budgets and
      // failure counters read one infrastructure outcome, and the infra park — not the gate-fail one — is
      // what the task gets.
      const retiredOnly = (r: GateResult): GateResult | undefined => {
        // A malformed verdict and its failed re-emission already exhausted this round's recovery.
        // Keep that terminal result unless a launch retry preceded it: that recovery still records
        // the retired-only pool after its bounded relaunch, without dispatching the seat again.
        if (r.meta?.cause === "malformed-verdict" && r.meta.unparseable === true && r.meta.reviewReemission !== undefined
          && !launchRetried().includes(String(r.meta.reviewer))) return undefined;
        if (r.meta?.cannotSeat !== undefined || (r.meta?.noEligibleReviewer !== true && (r.meta?.noVerdict !== true
          || pick([...badReviewers, ...roundTimeouts, ...retiredSeats()])))) return undefined;
        const retired = retiredSeats();
        const blocked = pick([...badReviewers, ...roundTimeouts].filter((seat) => !retired.includes(seat)));
        if (!blocked || !retired.includes(channelKey(blocked))) return undefined;
        const seat = channelKey(blocked);
        const causes = reviewNoVerdicts.get(seat) ?? [];
        checkNodeRuntimes();
        journal.append("review-infra-retry", t.id, { reviewer: seat, cause: "retired", cannotSeat: true, causes });
        const { noEligibleReviewer: _none, ...meta } = r.meta ?? {};
        return stampStructuredInfra({ ...r, pass: false, meta: { cause: "retired", ...meta, noVerdict: true, cannotSeat: seat, infra: true, classification: "infra" },
          details: `${r.details}\nreview recovery cannot seat ${seat}: ${verdictStrikes(causes).length >= 2 ? `two real no-verdicts (${verdictStrikes(causes).join(", ")}) retired it — it is out for the run`
            : whyRetired(causes) ?? "it is out for this round"}, and no other eligible seat remains` });
      };
      const round = await gateRound(task);
      let review = round.results.find((g) => g.gate === "review");
      while (review?.meta?.noVerdict === true && review.meta.cannotSeat === undefined) {
        const next = pick([...badReviewers, ...roundTimeouts, ...retiredSeats()]);
        if (!next) {
          const parked = retiredOnly(review);
          if (parked) round.results = round.results.map((g) => g === review ? parked : g);
          break;
        }
        checkNodeRuntimes();
        journal.append("review-infra-retry", t.id, { reviewer: channelKey(next), cause: review.meta.cause, rerunGates: ["review"] });
        const retried = await gateRound({ ...task, gates: ["review"] }, `review recovery after ${review.meta.reviewer}: ${review.meta.cause}`);
        const replacement = retried.results.find((g) => g.gate === "review");
        // A dirty tree or another pre-dispatch refusal must still fail closed.
        if (!replacement) {
          round.results.push(...retried.results.filter((g) => !gateSatisfied(g)));
          break;
        }
        round.results = round.results.map((g) => g.gate === "review" ? replacement : g);
        review = replacement;
      }
      return round;
    };
    // OBS-193: journal the in-gate review retry (mirrors judge-retry) and exclude the flaked seat from
    // later attempts' reviewer picks. One helper, called from both onGate sites (satisfied-gate + main).
    const noteReviewRetry = (g: GateResult) => {
      const rr = g.meta?.reviewRetry as { flaked?: unknown; retried?: unknown } | undefined;
      if (g.gate === "review" && rr && typeof rr.flaked === "string" && typeof rr.retried === "string") {
        journal.append("review-retry", t.id, {
          gate: "review", flaked: rr.flaked, retried: rr.retried,
          ...(g.meta?.unparseable === true ? { secondUnparseable: true } : {}),
        });
        // v2.6.8 T1: a seat re-routed after a launch failure is excluded for this round only.
        if (!roundTimeouts.includes(rr.flaked)) badReviewers.push(rr.flaked);
      }
    };
    // GATE-09 (ROADMAP SC-4): journal every judge retry as an attributable event — which gate flaked,
    // which channel flaked and why, which channel retried — so `tickmarkr journal`/report can distinguish "judge
    // flaked, retried" from "worker failed" (run-20260711-185020 P43-03 L70-72 billed a judge flake as
    // a worker attempt; 47-01 fixed WHO retries, this closes the audit-trail half). The condition is
    // META-ONLY (D-03): gate === "acceptance" + typeof-shape guards on meta.judgeRetry — never a
    // details-regex. The v1.1 review regex below is grandfathered, not precedent. Appended BEFORE the
    // gate-result so attribution precedes the verdict in the stream. secondUnparseable is derived from
    // the final result's meta.unparseable (set by run-gates when the retry ALSO flaked — double-garbage).
    const noteJudgeRetry = (g: GateResult) => {
      const jr = g.meta?.judgeRetry as Record<string, unknown> | null | undefined;
      if (g.gate !== "acceptance" || typeof jr?.flaked !== "string" || typeof jr.retried !== "string") return;
      journal.append("judge-retry", t.id, {
        gate: "acceptance", flaked: jr.flaked, retried: jr.retried,
        ...(typeof jr.why === "string" ? { why: jr.why } : {}),
        ...(g.meta?.unparseable === true ? { secondUnparseable: true } : {}),
      });
    };
    // v1.85 T3 (ruling R4): every BLOCKING review/judge result lands its findings in the journal
    // structured — class + canonical path + stable symbol — so a retry, a consult or an auto-uphold
    // decision reads identity instead of re-parsing prose, and line-number churn is not a new finding.
    // One helper, both onGate sites (satisfied-gate resume + main attempt loop).
    // `journaledGates` narrows replayMeasurement to the gates an interrupted round already journaled (C).
    let gateWorktree: string | undefined;
    let gateSubject: { commit: string; head?: string; attempt: number; reuseSemantics?: boolean; integrationMoved?: boolean; replayMeasurement?: true; journaledGates?: readonly string[]; replayedFromAttempt?: number } | undefined;
    // Row 337 (D-2181 D2): the reserved retry is ONE fresh, complete, test-only job on the same subject
    // through the ordinary gate round (suite admission, lease, cleanup). Its row is journaled on its own
    // as an executed measurement — never a replay of the round that reserved it — and selects nothing.
    const retestInterrupted = (task: Task, ctx: GateContext) => async (): Promise<GateResult | undefined> => {
      if (gateSubject) gateSubject = { commit: gateSubject.commit, head: gateSubject.head, attempt: gateSubject.attempt };
      const batteryConfig = gateConfig;
      journal.phaseStart(task.id, "gates", { rerunGates: ["test"] });
      const { results } = await withCommandContext(task.id, async () =>
        runReviewRecovery({ ...task, gates: ["test"] }, { ...ctx, cfg: batteryConfig, selectTests: false, cachedRedBypass: undefined, explainRerun: true }, false, true));
      results.forEach(classifyInfraResult);
      return results.find((g) => g.gate === "test");
    };
    /**
     * Row 620: a test that fails again by itself was not broken by the interruption. The failing files of an interrupted full
     * run are run once by themselves, in a clean checkout. When the same tests fail again, that goes to the repair with its own evidence, and no
     * second full run is spent on finding it. Undefined when none of them failed again, when a test failed in another way,
     * when the runner does not report which files it ran, or when there are too many files for a short run. The interrupted
     * run is then repeated, as ever. So it is when the suite was not green at the base: only a full run is compared with that.
     */
    const failsAlone = async (red: GateResult, wt: string, commit: string, attempt: number): Promise<GateResult | undefined> => {
      if (commands.test === undefined || !isVitestTestCommand(commands.test, wt)) return undefined;
      const base = baseline.commands.test;
      if (baseline.refusal || base?.infra || base?.exitCode !== 0) return undefined;
      const files = attributedFailingFiles(red)
        .filter((file) => posix.normalize(file) === file && !file.startsWith("../") && !file.startsWith("/") && existsSync(join(wt, file)));
      if (!files.length || files.length > MAX_FILES_ALONE) return undefined;
      // What the interrupted run left in the checkout could make its tests fail again.
      const left = await shGit("GIT_OPTIONAL_LOCKS=0 git status --porcelain --untracked-files=all", wt);
      if (left.code !== 0 || left.stdout.split("\n").some((line) => line && !/^\?\? \.tickmarkr-[^/]*$/.test(line))) return undefined;
      const rerun = await withCommandContext(t.id, () => reobserveTestFiles(wt, commands.test!, baseline, files, journal.dir,
        rerunEvidence(t, attempt))).catch(() => undefined);
      if (!rerun) return undefined;
      classifyInfraResult(rerun);
      const { outcome, selection } = reobservationOutcome(files, rerun);
      const failing = rerunFailingFiles(rerun);
      journal.append("gate-reobserved", t.id, {
        gate: "test", attempt, commit, fingerprint: normalizeGateFailure(red.details), files, outcome, trigger: "interrupted",
        ...(selection ? { selection } : {}), ...(outcome === "reproduced" ? { reproducedFiles: failing } : {}),
        pass: rerun.pass, details: rerun.details, ...gateInfraStamp(rerun.infraStructured), ...(rerun.meta?.infra === true ? { infra: true } : {}),
        ...(rerun.evidenceReceipt ? { evidenceReceipt: rerun.evidenceReceipt } : {}),
      });
      if (outcome !== "reproduced" || failureDisposition(rerun) !== "behavioral" || !sameFailures(red, rerun)) return undefined;
      return { ...rerun, meta: { ...rerun.meta, selectedTests: files, fullSuite: undefined, repeatedAlone: true } };
    };
    const journalGateResult = (g: GateResult) => {
      checkNodeRuntimes();
      const blocking = g.meta?.infra !== true && gateFailed(g) && (g.gate === "review" || g.gate === "acceptance");
      // The stable subject token is used for replay. The Git object is what the next reviewer can diff.
      const reviewHead = gateSubject?.replayedFromAttempt === undefined ? gateSubject?.head : g.meta?.reviewedCommit;
      const reviewedCommit = g.gate === "review" && blocking && g.meta && deliveredReview(g.meta) && Array.isArray(g.meta.findings)
        ? reviewHead : undefined;
      // T2: a review that PASSED while DEFERRING a concern still recorded a defect — the prompt
      // promises the deferral is recorded and never dropped, and a details string is not a record a
      // later round can match. The blocking projection above is the only writer of structured
      // findings today, so on this row it writes nothing and every structured reader goes blind.
      // Same shape, same identity, on the passing row: the verdict is untouched (`pass` stays true),
      // only the projection widens to the rows the reviewer itself classified as deferred.
      const deferred = !blocking && g.gate === "review" && g.pass === true
        ? deferredReviewFindings(g.details)
        : [];
      // R3 (OBS-186): a gate that DECLINED has no verdict to state, and this row is the ONE seam every
      // fold outside this file shares. Writing `pass: false` for a decline is what turned a skip into
      // a failure at all of them at once — the engagement round budget (reviewRoundsSinceApproval,
      // journal.ts), the operator's failed-gate list (cli/commands/approve.ts), the record's
      // gate-failure total (cli/commands/report.ts), the cockpit's gate rows (tui/cockpit/derive.ts).
      // Each keys on `pass === false`; none of them is reachable from this task's file scope, and
      // patching five copies of the same question would be the wrong fix even if they were. So the
      // ledger simply does not claim a verdict it does not have.
      // The legacy baseline declines (a build command the repo never configured) have always written
      // `pass: true` beside `skipped: true` and every consumer already reads them right, so their row
      // is untouched: only a decline that would otherwise be recorded RED changes shape here.
      // A no-verdict review is journaled `infra` + `skipped` with NO `pass`: the canonical reader
      // (outcome.ts) files it as infra regardless, the `pass === false` readers (rounds, briefs,
      // park kind) never charge it, and outstandingReviewFindings (journal.ts:816) skips a `skipped`
      // row instead of reading a missing `pass` as a PASS that settles every open blocking finding.
      const noVerdictReview = g.gate === "review" && g.meta?.noVerdict === true;
      const unverdicted = (g.meta?.skipped === true && !g.pass) || noVerdictReview;
      const unconfigured = g.gate === "test" && isUnconfiguredProof(g.meta?.testProof);
      const stamped = Object.hasOwn(g, "capacityStamp");
      journal.append("gate-result", t.id, withTestProvenance(g, {
        ...(unconfigured ? { testProof: UNCONFIGURED_PROOF } : {}),
        gate: g.gate, ...(unverdicted ? {} : { pass: g.pass }), details: g.details,
        ...(gateWorktree ? { nodeVersions: nodeVersions(readNodeRuntimes(gateWorktree)) } : {}),
        ...(g.meta?.verificationKey === undefined ? {} : { verificationKey: g.meta.verificationKey, verificationTree: g.meta.verificationTree }),
        ...(g.meta?.skipped !== true && g.meta?.reused !== true && gateSubject?.replayedFromAttempt === undefined
          && g.meta?.rerunReason !== undefined ? { rerunReason: g.meta.rerunReason } : {}),
        ...gateInfraStamp(g.infraStructured),
        // R41: the protocol + effective lifecycle policy the gate MEASURED under, stamped by run-gates
        // for the worktree it ran in; absent only for a row that never went through the battery.
        ...(g.meta?.verification !== undefined ? { verification: g.meta.verification } : {}),
        ...(!unconfigured && g.gate === "test" && named(g.meta?.tree) ? { tree: g.meta.tree } : {}),
        ...(isSemanticGate(g.gate) && g.meta?.semanticInputs ? {
          semanticInputs: g.meta.semanticInputs, subjectHead: g.meta.subjectHead, subjectBase: g.meta.subjectBase, tree: g.meta.tree,
          ...(g.meta.sourceHead !== undefined ? { sourceHead: g.meta.sourceHead, sourceAttempt: g.meta.sourceAttempt, sourceTs: g.meta.sourceTs } : {}),
        } : {}),
        ...(gateSubject ? { commit: gateSubject.commit, attempt: gateSubject.attempt } : {}),
        ...(gateSubject?.replayMeasurement && (gateSubject.journaledGates?.includes(g.gate) ?? true) ? { replayMeasurement: true } : {}),
        ...(gateSubject?.replayedFromAttempt !== undefined ? { replayedFromAttempt: gateSubject.replayedFromAttempt } : {}),
        ...(g.meta?.skipped === true || noVerdictReview ? { skipped: true } : {}),
        ...(g.meta?.unseated === true ? { unseated: true } : {}),
        // Queue row 626: the acceptance cause and each gate's debt are independent evidence.
        ...(g.gate === "acceptance" && g.meta?.cause === ADJUDICATOR_INDEPENDENCE_CAUSE ? { cause: g.meta.cause } : {}),
        ...(g.meta?.gateOwed === g.gate ? { gateOwed: g.gate } : {}),
        ...(g.gate === "test" && g.meta?.testOwed === true ? { testOwed: true } : {}),
        // T9: an infra-only exit is journaled AS one. The operator reading a red `test` row has to
        // be able to tell "the suite found a defect" from "the runner never ran", and the merge
        // predicate's reason for refusing has to be legible in the ledger it refused from.
        ...(g.meta?.infra === true ? { infra: true } : {}),
        // OBS-1030: a dirty-tree refusal names its litter, its culprit command and the recovery ref ON
        // THE ROW — the ledger is where an operator looks for the ref before a recheck, not the prose.
        ...(g.meta?.dirtyWorktree === true ? {
          dirtyWorktree: true, dirtyPaths: g.meta.paths,
          ...(typeof g.meta.culprit === "string" ? { culprit: g.meta.culprit } : {}),
          ...(typeof g.meta.preservedRef === "string" ? { preservedRef: g.meta.preservedRef } : {}),
          ...(typeof g.meta.producer === "string" ? { producer: g.meta.producer } : {}),
          ...(typeof g.meta.producerAttempt === "number" ? { producerAttempt: g.meta.producerAttempt } : {}),
        } : {}),
        ...(!unconfigured && (cfg.executionPolicy || repairSelection || isInterruptedResult(g)) && !g.pass ? { disposition: failureDisposition(g) } : {}),
        ...Object.fromEntries(["runnerInfraRerun", "judgeIndependent", "hostStarvedRerun", "recoveryBlocked", "failingFiles", "failingTests", "selectionDecision", "failureEvidence",
          "forgivenFingerprints", "freshFingerprints", "baselineProvenance", "oracles", "judgment", "adjudication", "judgeDisagreement", "interruptions",
          "failureWindows", "interruptedReason", "notReusable", "staleProof", "repeatedAlone"]
          .filter((key) => g.meta?.[key] !== undefined).map((key) => [key, g.meta![key]])),
        // OBS-540: preserve terminal-vs-retryable infra exactly. normalizeGateOutcome deliberately
        // defaults a legacy infra row to retryable, so dropping an explicit false here reverses the
        // oracle's recorded verdict when any journal-backed reader reconstructs it.
        ...(g.meta?.infra === true && typeof g.meta.retryable === "boolean"
          ? { retryable: g.meta.retryable }
          : {}),
        // R3 (OBS-186): a declined review is journal truth, not an absence. `skipped: true` alone
        // says a gate did not run; these say WHICH policy declined it and WHY, so a reader of the
        // ledger never has to infer participation from a details string. The green-skip branch that
        // made this row indistinguishable from a pass is gone (src/gates/review.ts).
        ...(g.meta?.verdict === "skipped"
          ? { verdict: "skipped", policy: g.meta.policy, reason: g.meta.reason }
          : {}),
        // T4 (OBS-265): a test verdict says WHICH suite spoke. A round runs the selected subset as a
        // screen and the full suite as the verdict, so without these two the journal would carry a
        // `test` row whose scope no consumer could recover.
        ...(Array.isArray(g.meta?.selectedTests) ? { selectedTests: g.meta.selectedTests } : {}),
        ...(g.meta?.fullSuite === true ? { fullSuite: true } : {}),
        ...(g.meta?.reapedGroup === true ? { reapedGroup: true } : {}),
        ...(g.gate === "review" && g.meta?.noEligibleReviewer === true ? {
          noEligibleReviewer: true, authorVendors: g.meta.authorVendors, unresolvedAuthors: g.meta.unresolvedAuthors,
        } : {}),
        ...(g.gate === "review" && typeof g.meta?.reviewer === "string" ? {
          reviewer: g.meta.reviewer,
          ...(reviewedCommit !== undefined ? { reviewedCommit } : {}),
          ...(g.meta.reviewVerdictLine !== undefined ? { reviewVerdictLine: g.meta.reviewVerdictLine } : {}),
          ...Object.fromEntries(["cause", "seatAuthoredBytes", "bytes", "rawPath", "briefPath", "timeoutMs", "ceilingMs", "seatDurationMs", "unparseable", "noVerdict", "resolved", "reraised", "settledAnchors", "reproducers", "reviewerFloor", "reviewerFloorCause", "reviewerTier"]
            .filter((key) => g.meta?.[key] !== undefined).map((key) => [key, g.meta![key]])),
          ...(typeof g.meta.vendor === "string" ? { vendor: g.meta.vendor } : {}),
          ...(typeof g.meta.provider === "string" ? { provider: g.meta.provider } : {}),
          ...(typeof g.meta.rotationSeat === "number" ? { rotationSeat: g.meta.rotationSeat } : {}),
          ...(typeof g.meta.timeoutMs === "number" ? { timeoutMs: g.meta.timeoutMs } : {}),
        } : {}),
        // A finding's path is its own evidence path. Do not pass task scope here: a declaration says
        // where work is allowed, not where this verdict found the defect.
        ...(blocking ? {
          taskContentDigest: contentDigest,
          findings: Array.isArray(g.meta?.findings) ? g.meta.findings : structuredFindings(g.gate, g.details),
        } : deferred.length > 0 ? {
          taskContentDigest: contentDigest,
          findings: deferred,
        } : {}),
        // v2.0 T2 (OBS-554): the gate's OWN measurement, lifted verbatim from the meta run-gates
        // stamped WHERE THE GATE RAN. Nothing here re-derives a duration by subtracting journal
        // timestamps — that would measure this row's queue as well as its work. It rides the
        // gate-result row itself because that IS the row a recalibration reads: a measurement kept
        // in a side stream is one join away from the verdict it explains, and the two can drift.
        // A gate run-gates did not measure contributes NO field rather than a fabricated zero — for
        // every recalibration this telemetry funds, a gap is honest and a zero is a lie. The
        // seven-gate closed set is asserted end-to-end in tests/run/gate-telemetry.test.ts.
        ...gateMeasurement(g.meta),
        // Carried receipts retain their original invocation and artifact root.
        ...(g.evidenceReceipt ? { evidenceReceipt: g.evidenceReceipt } : {}),
        ...(g.evidenceReceipts ? { evidenceReceipts: g.evidenceReceipts } : {}),
        ...(g.meta?.reused ? {
          reused: true,
          ...(g.originRunRoot ? { originRunRoot: g.originRunRoot } : {}),
          ...(stamped && g.meta.nonce !== undefined ? { nonce: g.meta.nonce } : {}),
        } : Object.fromEntries(["nonce", "stdoutPath", "stderrPath", "classification"]
          .filter(key => g.meta?.[key] !== undefined).map(key => [key, g.meta![key]]))),
        // T7: the capacity the gate's own command child ran under, lifted verbatim from the result
        // the battery produced — read where the shell built that child's environment, never
        // re-derived from the run's own budget, which would answer a different number than the
        // operator's export did. It is this row's only COMPARABLE identity: the load samples describe
        // contention while capacity describes how the command divided the machine, and matching
        // capacity never claims the machine was calm. A gate that ran
        // no command carries nothing — it divided nothing.
        //
        // Dirt refusals carry the manifested command's measured phases. Only a legacy refusal
        // that names the gate that dirtied the tree uses the active round budget.
        ...(stamped ? { capacityStamp: g.capacityStamp,
          ...(g.meta?.recovery !== undefined ? { recovery: g.meta.recovery } : {}) } : {}),
        ...(g.capacity ? { capacity: g.capacity }
          : !stamped && g.meta?.dirtiedBy === g.gate ? { capacity: resolvedCapacity() } : {}),
      }));
    };
    // Row 337 (D-2181 D3): a test row names its own execution, and a reused one the attempt that EXECUTED it
    // when that is proven for this run, task and subject — its cache record's origin or the replayed row's —
    // never the current attempt. Diagnostic provenance only: verification identity checks stay authoritative.
    const withTestProvenance = (g: GateResult, data: Record<string, unknown>): Record<string, unknown> => {
      if (g.gate !== "test") return data;
      // the git commit this round's canonical subject was measured on: a receipt binds only to it (row 337, D-2181 D3)
      const stamped = gateSubject?.head ? { ...data, subjectHead: gateSubject.head } : data;
      if (isUnconfiguredProof(stamped.testProof)) return stamped;
      const testExecution = testExecutionOf(stamped, t.id, runId);
      const origin = verdictOrigin(g.meta);
      const originAttempt = testExecution !== "reused" ? undefined
        : data.replayedFromAttempt !== undefined ? (Number.isInteger(g.meta?.originAttempt) ? g.meta!.originAttempt : undefined)
        : origin && origin.runId === runId && origin.taskId === t.id && origin.subject === data.commit ? origin.attempt : undefined;
      // A local attempt number cannot identify a cache hit from another producer. Carry its provenance
      // through subsequent journal replays so adjudication can still find that producer's measurement.
      const foreign = !g.pass && testExecution === "reused" && origin && (origin.runId !== runId || origin.taskId !== t.id || origin.subject !== data.commit);
      return { ...stamped, testExecution, ...(originAttempt === undefined ? {} : { originAttempt }),
        ...(foreign ? { origin, evidenceReceipt: g.evidenceReceipt ?? g.meta?.evidenceReceipt, evidenceReceipts: g.evidenceReceipts ?? g.meta?.evidenceReceipts } : {}) };
    };
    // R3 (OBS-186): judge ‖ review are launched together and publish in COMPLETION order
    // (run-gates.ts) — a race. Three oracles assert the opposite: a scripted run's journal is
    // byte-identical run to run (tests/run/narration.test.ts, tests/run/notify-identity.test.ts), and
    // a round's gate-result order matches its phase-start order (tests/run/daemon.test.ts). Retiring
    // complexityThreshold is what REACHES this, not what introduces it: those fixtures used to skip
    // review and journal ONE verdict row per round, so the pair's order was never exercised — and the
    // operator's config has run `complexityThreshold: 0` since 2026-07-31, so production rounds have
    // journaled both siblings all along.
    //
    // Ordering is the LEDGER's job, not the pipeline's. run-gates still reports each completion the
    // instant it happens; the daemon writes its ledger in GATE_NAMES order. Only the LATER gate is
    // ever held, and only while an earlier sibling is still in flight — a review that finishes first
    // waits for acceptance, never the reverse. That keeps T4's durability where it pays (the first
    // verdict to land is still published immediately) and bounds the exposure to one row for the
    // remainder of one already-running gate. A gate that THROWS still ends its round: C publishes the
    // row held behind it at that boundary (settleParallelRound), so it is never lost or carried over.
    const parallelPending = new Set<GateName>();
    let heldParallel: (() => void) | undefined;
    const settleParallelRound = () => {
      parallelPending.clear();
      const held = heldParallel;
      heldParallel = undefined;
      if (liveEngagement()) held?.();
    };
    const notePhaseStart = (e: Extract<GateEvent, { phase: "start" }>) => {
      const active = activeGatePhases.get(t.id) ?? new Set<GateName>();
      active.add(e.gate);
      activeGatePhases.set(t.id, active);
      if (e.parentAt !== undefined) parallelPending.add(e.gate);
    };
    const inParallelOrder = (gate: GateName, publish: () => void) => {
      parallelPending.delete(gate);
      const rank = GATE_NAMES.indexOf(gate);
      if ([...parallelPending].some((p) => GATE_NAMES.indexOf(p) < rank)) {
        heldParallel = publish;
        return;
      }
      publish();
      const held = heldParallel;
      heldParallel = undefined;
      held?.();
    };
    // OBS-189: the operator upheld the reviewer — the findings ARE the brief for this funded attempt.
    // OBS-254: RE-DERIVED from the journal here, at prompt-build time, rather than trusted to survive
    // in resume state. The journal already holds the upheld review's bytes; no reset of attempt or
    // channel state can take them away, on any path, including `resume --retry-failed`.
    const upheldFeedback = restoringRepair.cancelledUphold ? undefined
      : upheldFeedbackByTask(effectiveEvents(journal.read())).get(t.id) ?? rs?.upheldFeedback;
    const upholdInstruction = "The operator UPHELD the reviewer's findings — address them without discarding landed work.";
    const carriedEvidence = priorRunEvidence.findings
      .filter((finding) => finding.taskId === t.id)
      .map(formatPriorFindingEvidence)
      .join("\n\n");
    const withCarriedEvidence = (brief: string): string => {
      if (!carriedEvidence || brief.includes(carriedEvidence)) return brief;
      return brief ? `${brief}\n\n${carriedEvidence}` : carriedEvidence;
    };
    let feedback = withCarriedEvidence(upheldFeedback
      ? `${upholdInstruction}\nreview: ${upheldFeedback}`
      : "");
    let ladderIdx = 0;
    const engagementRows = () => {
      const rows = effectiveEvents(journal.read()).filter((e) => e.taskId === t.id);
      const approval = rows.map((e) => e.event).lastIndexOf("task-approved");
      return rows.slice(approval + 1);
    };
    let ownedGateFailures = engagementRows().filter((e) => e.event === "escalation" && e.data.workerAttributed === true).length;
    let climbProvenance = !hintsChanged && priorClimb
      ? `tier-escalated ${priorClimb.data.from} → ${priorClimb.data.to} (${priorClimb.data.cause})` : "";
    const climbSkips = new Set<string>(!hintsChanged && priorClimb
      ? channels.filter((c) => c.tier === priorClimb.data.fromTier).map(channelKey) : []);
    const climb = async (cause: string, gate: GateResult, attempt: number): Promise<"climbed" | "parked" | undefined> => {
      if (cfg.routing.escalateTier === "off" || engagementRows().some((e) => e.event === "tier-escalated")) return;
      const pin = t.routingHints?.pin;
      if (pin) {
        await park(t, `pin ${pin.via}:${pin.model} held: ${cause}`, "gate-fail", assignment, attempt,
          startMs, gateFails, consults, tokens, metered, retryMode);
        return "parked";
      }
      const next = climbChannel(assignment, t, cfg, channels, tried, profile, excludedForTask());
      if (!next?.climbed) return;
      const from = channelKey(assignment);
      const to = channelKey(next);
      const poolBefore = channels.filter((c) => !tried.includes(channelKey(c)) && !demotedChannels.has(channelKey(c))
        && inTaskPool(t, cfg, channelKey(c))).map(channelKey);
      journal.append("tier-escalated", t.id, {
        attempt, cause, gate: gate.gate, fingerprint: normalizeGateFailure(gate.details).slice(0, 500),
        from, to, fromTier: assignment.tier, toTier: next.tier, poolBefore,
        costDelta: marginalCostRank(channels.find((c) => channelKey(c) === to)!) - marginalCostRank(channels.find((c) => channelKey(c) === from)!),
      });
      for (const c of channels) if (c.tier === assignment.tier && channelKey(c) !== to) climbSkips.add(channelKey(c));
      climbProvenance = `tier-escalated ${from} → ${to} (${cause})`;
      assignment = seatAssignment(next);
      tried.push(to);
      return "climbed";
    };
    let modeFallbackNoted = false; // v1.2: journal the interactive→print fallback once per task, not per attempt
    let gateFails = 0; // TEL-02: incremented ONLY where feedback is built from failing gates — never derived from attempts (quota failovers bump attempts too, Pitfall 6)
    let consults = 0; // TEL-02: bumped in the runConsult wrapper so one counter covers all three trigger sites, across the attempt loop
    let tokens: TokenUsage | undefined; // SPEND-02: accumulated across attempts — parked spend is still spend
    let metered = 0; // SPEND-02: attempts that returned a usage record; distinguishes unmetered from measured-zero
    let tipMoves = 0; // OBS-15: one re-gate allowance per task, never reset by a worker retry
    // T4 (OBS-265): a task whose test gate has failed once stops selecting tests for good — the
    // selector already proved it cannot speak for this diff, so every later round runs full. SEEDED
    // FROM THE JOURNAL, not from process memory: a park, a `resume`, or a daemon restart must not
    // hand the selector a clean slate it did not earn, and the journal is the only state that
    // survives all three (same read as upheldFeedbackByTask above).
    let testGateFailed = journal.read().some((e) =>
      e.event === "gate-result" && e.taskId === t.id && e.data.gate === "test" && e.data.pass === false
      && !(cfg.executionPolicy?.boundedInfrastructure && e.data.disposition === "infrastructure")
      && !isInterruptedResult({ pass: e.data.pass, meta: e.data })); // row 337: inconclusive, never selection distrust
    let retryMode: RetryMode = "fresh";
    // v2.6.6 A: the ONE post-result settlement both gate loops call. Order is the contract:
    // satisfied → merge (tip-moved once regates, twice parks; a conflict goes back to the caller), else
    // noEligible → infra → diff-cap → adjudication → outside-scope → disposition, and whatever survives
    // is the caller's "red". Every declared resume/live difference arrives as a parameter; nothing here
    // normalizes one. Preparation, replay, conflict handling, repair funding, feedback and cleanup stay
    // in the callers.
    // Row 337 (D-2181 D2): this task's interruption retry accounting on one subject, read STRICTLY: an
    // unreadable journal or a dropped line proves nothing, and a consumed reservation is never replenished.
    // Row 337 (D-2181 D3): the subject's pending fresh force, folded over the journal read STRICTLY: a dropped
    // line or a failed read is unprovable — never a silently consumed, refilled or absent force — so no cached
    // or replayed test verdict answers and the subject measures; an unreadable subject parks infra.
    const freshForce = (subject: string): FreshForce => {
      const read = readTestHistory(join(journal.dir, "journal.jsonl"));
      if (!read.ok) return { kind: "unprovable", reason: `the journal could not be read: ${read.error}`, identity: true };
      const force = pendingFreshForce(read.events, runId, t.id, subject, read.unreadable, read.witnessed);
      // Legacy force handling can measure on readable identity. Known candidate spend needs a verified close.
      if (force.kind === "pending" || force.kind === "unprovable" && force.identity) {
        const closed = new Set([...(read.candidate?.executions.values() ?? [])].map(execution => execution.job.jobKey));
        // A later approval of this task funds its own execution; only spend under the decision in force counts.
        const release = effectiveEvents(read.events).filter((row) => row.taskId === t.id && row.event === "task-approved").at(-1);
        const releaseAt = release ? read.events.indexOf(release) : -1;
        if (candidateReservations(read.events, t.id, subject).some(row => read.events.indexOf(row) > releaseAt && !closed.has(String(row.data.jobKey)))) {
          const refused = refusedLedger(read, t.id);
          if (refused?.state.kind === "unprovable") return { ...refused.state, identity: false };
          return { kind: "unprovable", identity: false, reason: "the candidate already reserved its full execution on this subject" };
        }
      }
      return force;
    };
    // The verdict store can outlive the journal rows of a crash: a stored test red for this tree.
    const storedTestRed = async (wt: string, tree: string) => {
      if (commands.test === undefined) return undefined;
      // Use the same full battery identity as runGates, including the baseline and the runner's capacity.
      const identity = await computeVerificationIdentity({ worktree: wt, tree, gate: "test", command: commands.test,
        baseline, capacity: resolvedCapacity() });
      const hit = getVerdictStore(resolveStateDir(wt, journal.dir)).get(identity);
      return hit?.pass === false && !isInfraResult(hit) ? hit : undefined;
    };
    // Row 587 (b): a crash-resumed battery whose stored red was executed by a round the journal lost (a funded
    // refresh after the enactment) cannot attribute that copy, so it re-measures; a journaled red still reuses.
    const storedRedUnjournaled = async (events: JournalEvent[], wt: string) => {
      const tree = await getWorktreeTree(wt);
      const hit = tree ? await storedTestRed(wt, tree) : undefined;
      const receipt = hit ? receiptOrigin(hit as unknown as Record<string, unknown>) : undefined;
      return receipt !== undefined && !events.some((e) => e.event === "gate-result" && receiptOrigin(e.data) === receipt);
    };
    const reserveFundedRefresh = async (events: JournalEvent[], wt: string, subject: { commit: string; attempt: number }, gates: readonly GateName[], recovering = false) => {
      if (!gates.includes("test") || commands.test === undefined) return;
      const pending = recovering ? freshForce(subject.commit) : undefined;
      const funding = fundedRefreshApproval(events, t.id, pending?.kind === "pending" && !pending.funded);
      if (!funding) return;
      const tree = await getWorktreeTree(wt);
      if (!tree) return;
      const journaledRed = events.some((e) => e.taskId === t.id && e.event === "gate-result" && e.data.gate === "test"
        && e.data.pass === false && e.data.skipped !== true && (named(e.data.tree) ? e.data.tree === tree : e.data.commit === subject.commit));
      if (!journaledRed && !await storedTestRed(wt, tree)) return;
      let reserved = false;
      const reserve = () => {
        if (reserved) return;
        journal.append("gate-fresh-forced", t.id, { gate: "test", ...subject, tree, reason: FUNDED_TEST_RED, ...funding });
        reserved = true;
      };
      // An older force already prevents reuse through a crash or a semantic short-circuit. Bind
      // the additional approval to that execution only when the test leg actually reaches start.
      if ((pending ?? freshForce(subject.commit)).kind === "pending") return reserve;
      // Otherwise reserve before the phase boundary so a restart can recover the obligation.
      reserve();
    };
    const forceUnprovable = (force: Extract<FreshForce, { kind: "unprovable" }>) =>
      `test: the pending fresh-force accounting is unprovable (${force.reason}); no cached or replayed verdict answers and no test runs on a guessed identity (row 337, D-2181 D3)`;
    const interruptedAccounting = (subject: string): InterruptedLedger =>
      interruptedLedger(readAccountingJournal(join(journal.dir, "journal.jsonl")), t.id, subject);
    const interruptedParkReason = (ledger: InterruptedLedger, operatorRun: boolean): string => {
      const { state } = ledger;
      const seen = ledger.observations.map((o) => `attempt ${String(o.attempt)}: ${o.interruptions
        .map((i) => `${i.kind} ${Math.round(i.wallMs)}ms wall / ${Math.round(i.monoMs)}ms monotonic`).join(", ") || "interruption record unreadable"}`)
        .join("; ") || (state.kind === "unprovable" ? "unreadable" : "none recorded");
      const why = state.kind === "unprovable" ? `interruption retry accounting is unprovable (${state.reason}); no retry on a guessed identity`
        : state.kind === "reserved" ? `the interruption retry reserved at attempt ${state.attempt} has no executed full test result (missing result); the reservation is not reset and no further automatic test job is bought`
        : state.kind === "consumed" ? `interrupted again after the one automatic retry reserved at attempt ${state.attempt} was consumed; no third automatic test job`
        : operatorRun ? "the operator-funded fresh full test job was interrupted"
        : "interrupted without an executed full result or beside another unsatisfied gate; no automatic retry";
      return `test: interrupted, inconclusive infrastructure and not a worker defect: ${why}; interruption observations: ${seen}`
        + (state.kind === "unprovable" ? " — no approval executes over it while the journal cannot prove it" : " — approve a recheck to fund one fresh full test job");
    };
    const interruptedParkDetails = (ledger: InterruptedLedger) => ({ interruptedRetry: ledger.state.kind, interruptedObservations: ledger.observations });
    // Row 337 (D-2181 D2): an interrupted subject's operator recheck is ONE execution across restart. Its
    // claim is journaled BEFORE its battery launches; from then until that round settles (a park, merge,
    // repair or dispatch) or a newer decision supersedes it, no restart launches another battery under the
    // same approval — before or after its recheck-battery enactment. An executed full test row after the
    // decision proves a started execution as the claim does (one an older daemon never claimed). Read on the
    // requested subject only: another subject's valid claim or execution is not this one's. The task's whole
    // accounting was already validated at its boundary (refusedLedger), before any claim was looked up.
    const recheckClaim = (subject: string): { kind: "none" } | { kind: "open"; rows: JournalEvent[]; witnessed: CandidateTestEvidence } => {
      const events = journal.read();
      const decision = effectiveEvents(events).filter((e) => e.taskId === t.id && e.event === "task-approved").at(-1);
      if (decision?.data.release !== RECHECK_RELEASE) return { kind: "none" };
      const own = workerRoutingEvents(events.slice(events.indexOf(decision) + 1), t.id);
      const witnessed = candidateTestEvidence(events);
      const spend = new Set(candidateReservations(events, t.id, subject));
      const started = own.findIndex((e) => spend.has(e) || e.data.commit === subject
        && (e.event === INTERRUPTED_RECHECK_EVENT || (e.event === "gate-result" && executedFullTest(e.data, witnessed))));
      return started < 0 || own.slice(started).some((e) => RECHECK_SETTLED.has(e.event)) ? { kind: "none" }
        : { kind: "open", rows: own.filter((e) => e.event === "gate-result"), witnessed };
    };
    const chooseRepairRoute = async (source: Assignment | undefined, wt: string, base: string,
      head: string, fixed = false, phase: "fund" | "dispatch" | "failover" = "fund",
      routingHistory?: JournalEvent[]): Promise<ReturnType<typeof routeRepair>> => {
      const events = journal.read();
      const routeEvents = routingHistory ?? events;
      let owesReview = t.gates.includes("review");
      // The leaf exemption reads both the declared scope and the carried diff, as reviewGate does.
      if (owesReview && raiseReviewPolicy(declaredReviewPolicy(t.files), cfg.review.policy) === "judge-only"
          && !outstandingReviewFindings(events, t.id).some((f) => f.class === "review:material")) {
        // The integration tip can move while the task's branch still descends from an older base.
        const diffBase = (await shGitOk(`git merge-base ${shq(base)} ${shq(head)}`, wt)).trim();
        const paths = await changedPaths(wt, diffBase, head);
        const critical = criticalPathHits([...t.files, ...paths],
          [...new Set([...DEFAULT_REVIEW_CRITICAL_PATHS, ...(cfg.review.criticalPaths ?? [])])]);
        owesReview = !paths.length || critical.length > 0 || paths.some((path) => !isReviewLeafPath(path))
          || (await Promise.all(paths.filter((p) => REVIEW_VERSION_MIRRORS.has(p))
            .map((p) => mirrorsVersionOnly(wt, diffBase, p, head)))).some((mirror) => !mirror);
      }
      const carried = owesReview ? await subjectAuthors(events, t.id, wt, base, head) : [];
      const prior = taskReviewers(events, t.id);
      const own = effectiveEvents(events).filter((e) => e.taskId === t.id);
      const sinceApproval = own.slice(own.map((e) => e.event).lastIndexOf("task-approved") + 1);
      const excluded = new Set([...excludedForTask(routeEvents), ...channels.filter((c) => escalatedAdapters.has(c.adapter)
        || rs?.consultAdapters?.includes(c.adapter)).map(channelKey)]);
      const refunds = workerRetryDispositions(own, t.id);
      for (const row of sinceApproval) {
        if (refunds.has(row) && row.event === "capacity-failover" && typeof row.data.from === "string") excluded.add(row.data.from);
      }
      const sameSeatRetry = phase === "dispatch" && own.slice(own.map((e) => e.event).lastIndexOf("task-dispatch") + 1)
        .reverse().find((e) => refunds.has(e) && ["bootstrap-retry", "capacity-requeue", "provider-death-requeue"].includes(e.event))?.data.channel;
      let sourceReviewBlocker: string | undefined;
      const triedWorkers = journal.replayResumeState(routeEvents).get(t.id)?.tried ?? [];
      const route = routeRepair({
        source, fixed, pinChanged: routingHintsChange(routeEvents).pin, task: t, graph: graph.tasks, cfg, channels,
        tried: triedWorkers.filter((key) => key !== sameSeatRetry), profile, exclude: excluded,
        banned: (key) => activeRetryBan(routeEvents, t.id, key),
        reviewer: (author) => {
          if (!owesReview) return undefined;
          const authors = [...new Set([...carried, channelKey(author)])];
          const pool = pools.review;
          const { floor, cause } = gateReviewerFloor(t, cfg, author, pool, prior);
          const { pick } = effectiveReviewPool({
            role: "review", cfg, pool, author, authors, authorChannels, floor, prefer: cfg.review.prefer ?? [],
            exclude: [...badReviewers, ...retiredReviewSeats(reviewNoVerdicts)], demoted: demotedReviewers,
            excludeVendors: carriedAuthorVendors(authorChannels, authors),
          });
          if (!pick && source && channelKey(author) === channelKey(source)) {
            sourceReviewBlocker = `No cross-vendor reviewer is available at or above ${floor} floor (${cause}) for ${authors.join(", ")}.`;
          }
          return pick ? channelKey(pick) : null;
        },
      });
      if (!("assignment" in route) && sourceReviewBlocker) route.reason += ` ${sourceReviewBlocker}`;
      const from = source ? channelKey(source) : null;
      const to = "assignment" in route ? channelKey(route.assignment) : null;
      const ban = from && activeRetryBan(routeEvents, t.id, from);
      if (phase === "dispatch" && ban) journal.append("retry-same-banned", t.id, { gate: ban, from, to });
      journal.append("repair-route", t.id, {
        phase, uphold: fixed, source: from, carriedAuthors: carried, reviewOwed: owesReview, channel: to,
        ...("reviewer" in route && route.reviewer ? { reviewer: route.reviewer } : {}), reason: route.reason,
      });
      return route;
    };
    const settleResults = async (results: GateResult[], p: {
      wt: string; taskBase: string; taskBranch: string; gated: string; commit: string; tree?: string; outsideScopeForced: boolean;
      fundedRefresh?: boolean;
      author: Assignment; attempts: number; infraReason: (g: GateResult) => string;
      reobserve: { attempt: number; replayed: boolean };
      disposition: () => { author: Assignment; attempt: number };
      beforeMerge?: () => void; firstAttemptOk: boolean;
      metering: { tokens?: TokenUsage | undefined; meteredAttempts?: number | undefined };
      ancestorOnly?: true;
      candidateControl?: GateCandidateControl;
      enterCandidateTest?: () => void;
      witnessedCandidateRed?: true;
      observeCandidate?: (gates: GateResult[]) => void;
      recheckCandidate?: boolean;
      /** Row 337 (D-2181 D2): the one fresh, complete, test-only execution an interrupted full red may
       * buy. Absent on an operator recheck, which is its own single operator-funded execution. */
      retest?: () => Promise<GateResult | undefined>;
      /** Row 337 (D-2181 D2): these results ARE the reserved retry or an interrupted subject's operator
       * recheck — exactly one full execution, so no isolated re-observation launches another. */
      singleExecution?: true;
    }): Promise<{ kind: "merged" | "regate" } | { kind: "parked"; refusedRepair?: true } | { kind: "red"; results: GateResult[] } | { kind: "conflict"; conflict: string | undefined }> => {
      const parkAs = (reason: string, kind: ParkKind, details?: Record<string, unknown>) =>
        park(t, reason, kind, p.author, p.attempts, startMs, gateFails, consults, tokens, metered, retryMode, details);
      // Row 337 (D-2181 D3): the merge seam every green battery crosses, live, recovery and resume alike. A battery
      // that carried test merges only once the subject's fresh force is answered by a proven full execution — the
      // whole-history fold reads none; under unprovable accounting only this battery's own executed full test does.
      // A skipped (no test command), reused or refused test never answers it; the operator's waiver of the test
      // gate itself leaves test out of the battery and still stands.
      // An ancestry-only replay can settle a recorded merge without publishing a new subject.
      const test = p.ancestorOnly ? undefined : results.find((g) => g.gate === "test");
      if (test?.meta?.testIntentRefused === true) {
        await parkAs(testIntentRefusal, "infra", { gate: "test" });
        return { kind: "parked" };
      }
      // With candidate proof on, the candidate's own full execution answers the force at publication.
      const owed = !candidateProof && test && results.every(gateSatisfied) ? freshForce(p.commit) : undefined;
      if (owed && owed.kind !== "none" && (owed.kind === "pending" || !owed.identity
        || !executedFullTest({ ...test!.meta, gate: "test", pass: test!.pass, evidenceReceipt: test!.evidenceReceipt, evidenceReceipts: test!.evidenceReceipts }))) {
        await parkAs(`test: the subject's ${owed.kind === "pending" ? "pending fresh force" : `fresh-force accounting, which is unprovable (${owed.reason}),`}`
          + " was not answered by a proven full test execution — a skipped, reused or refused test never answers it, so nothing merges"
          + " (row 337, D-2181 D3) — configure a test command and approve a recheck to fund one fresh full test job", "infra");
        return { kind: "parked" };
      }
      if (results.every(gateSatisfied)) {
        // Only a matching declaration's unconfigured row may stand in for a commandless test: a skipped (unexecuted)
        // row without that disposition never publishes, and a mismatched or drifted intent refuses outright.
        if (test && commands.test === undefined
          && (intentRefusesPublication
            || (testProof !== undefined && test.meta?.skipped === true && !isUnconfiguredProof(test.meta?.testProof)))) {
          await parkAs(testIntentRefusal, "infra", { gate: "test" });
          return { kind: "parked" };
        }
        p.beforeMerge?.();
        // §7.2: the author fold is taken BEFORE the serializer; a throw here propagates before any publication.
        const authors = mergedAuthors(await subjectAuthors(journal.read(), t.id, p.wt, p.taskBase));
        const m = await mergeSerial(p.taskBranch, t, p.gated,
          { attempts: p.attempts, assignment: p.author, taskContentDigest: contentDigest, authors }, {
            subject: p.commit, attempt: gateSubject?.attempt ?? p.reobserve.attempt, base: p.taskBase, wt: p.wt, control: p.candidateControl,
            enterTestPhase: p.enterCandidateTest, singleExecution: p.singleExecution || p.fundedRefresh || p.recheckCandidate,
            recheck: p.recheckCandidate,
            observe: (gates) => {
              p.observeCandidate?.(gates);
              graph = addEvidence(graph, t.id, { gateResults: gates });
              saveProjection(graph);
            },
          }, p.ancestorOnly);
        if ("settledPark" in m) return { kind: "parked" };
        if ("candidateRed" in m) {
          let red = m.candidateRed;
          const events = journal.read();
          const lender = m.lentBy === undefined ? undefined
            : events.find((e) => e.taskId === t.id && e.event === "gate-result" && e.data.executionKey === m.lentBy);
          if (lender && gateSubject) {
            const restored = restoreGateRow(lendableRow(lender.data));
            red = { ...restored, meta: { ...restored.meta,
              originAttempt: replaySource(events, runId, events.indexOf(lender), candidateTestEvidence(events)) } };
            journal.append("gate-replayed", t.id, { attempt: gateSubject.attempt, priorAttempt: lender.data.attempt, gate: "test",
              commit: gateSubject.commit, pass: false, details: red.details });
            const { replayedFromAttempt } = gateSubject;
            gateSubject.replayedFromAttempt = Number(lender.data.attempt);
            try { journalGateResult(red); } finally { gateSubject.replayedFromAttempt = replayedFromAttempt; }
          }
          if (m.unrecorded) journalGateResult(red);
          const measured = [...results.filter(gate => gate.gate !== red.gate), red];
          return settleResults(measured, { ...p, witnessedCandidateRed: red.gate === "test" ? true : undefined, singleExecution: true, retest: undefined });
        }
        if ("tipMoved" in m) {
          journal.append("tip-moved", t.id, m.tipMoved);
          if (tipMoves++ === 0) return { kind: "regate" };
          await parkAs("task branch tip moved twice after gating", "tip-moved");
          return { kind: "parked" };
        }
        if ("conflict" in m) {
          journal.append("merge-conflict", t.id, { conflict: m.conflict });
          return { kind: "conflict", conflict: m.conflict };
        }
        if ("integrationMoved" in m) {
          const { leg, expected, found, target } = m.integrationMoved;
          await parkAs(`integration branch ${branch} moved (${leg}): expected ${short(expected)}, found ${short(found ?? undefined)}`
            + `${target ? ` (symbolic to ${target})` : ""} — repair: ${integrationRepairText(m.state, branch, runId, expected, repoRoot)}, then approve a recheck`,
          "infra", { integrationMoved: m.integrationMoved });
          return { kind: "parked" };
        }
        if ("alreadyIntegrated" in m) {
          await parkAs(`gated commit ${short(m.alreadyIntegrated.gated)} is already in the integration history at ${short(m.alreadyIntegrated.tip)}`
            + " without this task's recorded merge — nothing was published; inspect the task branch, then approve a recheck", "infra");
          return { kind: "parked" };
        }
        if ("infra" in m) {
          await parkAs(`merge publication failed (${m.infra.step}): ${m.infra.message}`, "infra", m.candidatePark);
          return { kind: "parked" };
        }
        // Published (or already merged through its own recorded merge): the serializer set the task done.
        // firstAttemptOk/gateFails/consults are recorded FACTS, not policy — a parkKind:"stall" row is
        // recorded but NOT quality-negative in v1.6; Phase 12 owns reward policy, so flipping it later needs zero data migration.
        journal.telemetry({
          taskId: t.id, shape: t.shape, adapter: p.author.adapter, model: p.author.model,
          channel: p.author.channel, attempts: p.attempts, outcome: "done",
          durationMs: Date.now() - startMs, firstAttemptOk: p.firstAttemptOk, gateFails, consults, ...p.metering, retryMode,
        });
        await trackedDriver.project?.(t.id, "completed");
        return { kind: "merged" };
      }
      // OBS-540: infra is a fail-closed NON-verdict, not quality degradation. Park with the blocker
      // already journaled by onGate, before gateFails and before any ladder selection can fund an
      // identical retry in the same environment. Parsed judge refusals never carry infra and keep
      // flowing through the chargeable quality path below.
      const recheckRound = recheckRepairRound(journal.read(), t.id);
      const recheckBattery = recheckRound === "repair" || recheckRound === "legacy";
      const denyOnRed = recheckRound === "repair";
      const denial = (redClass: string) => denyOnRed ? onRedDenial(redClass) : undefined;
      // Queue row 626 D1 (S3): keep A3 on disk and bind the park to the material review,
      // even when the daemon held the review's journal write behind acceptance.
      const acceptancePark = results.find((g) => g.gate === "acceptance" && g.meta?.cause === ADJUDICATOR_INDEPENDENCE_CAUSE);
      const reviewRed = results.find((g) => g.gate === "review" && gateFailed(g));
      if (acceptancePark && reviewRed && adjudicatorParkHasMaterialReview(acceptancePark.meta, reviewRed.meta)) {
        const gate = firstRedGate(results.filter(gateFailed));
        const reason = recheckParkInForce(journal.read(), t.id) ? `recheck red on ${gate} — ${reviewRed.details}` : `review: ${reviewRed.details}`;
        await parkAs(gateFailApprovalReason(t.id, reason, true), "gate-fail", { firstRedGate: gate });
        return { kind: "parked" };
      }
      // D2 (S5): preserve the typed reviewer remedy or let the review diff-cap
      // settlement below apply. D3: every other A3 row is its own infra park.
      const reviewRefusal = acceptancePark && acceptancePark.meta?.skipped !== true ? reviewRed : undefined;
      const reviewCap = reviewRefusal && isDiffCapPark(reviewRefusal) ? reviewRefusal : undefined;
      if (reviewRefusal && (reviewRefusal.meta?.noEligibleReviewer === true || reviewRefusal.meta?.closureInvalid === true)) {
        const remedy = reviewRefusal.meta.seatRemedy;
        await parkAs(gateFailApprovalReason(t.id, typeof remedy === "string" ? remedy : reviewRefusal.details, true),
          "gate-fail", { firstRedGate: "review", ...denial("review refusal") });
        return { kind: "parked" };
      }
      if (acceptancePark && !reviewCap) {
        await parkAs(p.infraReason(acceptancePark), "infra", { cause: ADJUDICATOR_INDEPENDENCE_CAUSE, ...denial("infrastructure result") });
        return { kind: "parked" };
      }
      const unavailableReview = results.find((g) => gateFailed(g) && g.meta?.noEligibleReviewer === true);
      if (unavailableReview) {
        const remedy = unavailableReview.meta?.seatRemedy;
        await parkAs(gateFailApprovalReason(t.id, typeof remedy === "string" ? remedy : unavailableReview.details, true), "gate-fail", denial("no eligible reviewer"));
        return { kind: "parked" };
      }
      // Row 337 (D-2181 D2): an interrupted full test red is inconclusive. Its first observation buys
      // exactly one durable, reserved, test-only re-execution of the same subject; anything else parks
      // infra here — before worker charging, fingerprint caps, consult or the outside-scope park.
      const interrupted = results.find((g) => g.gate === "test" && gateFailed(g) && isInterruptedResult(g));
      if (interrupted) {
        const ledger = interruptedAccounting(p.commit);
        if (ledger.state.kind === "unreserved" && p.retest && executedFullTest({ ...interrupted.meta, gate: "test", pass: false,
          evidenceReceipt: interrupted.evidenceReceipt, evidenceReceipts: interrupted.evidenceReceipts })
          && results.every((g) => g === interrupted || gateSatisfied(g))) {
          const repeated = await failsAlone(interrupted, p.wt, p.commit, gateSubject?.attempt ?? p.attempts);
          if (repeated) {
            journalGateResult(repeated);
            return settleResults(results.map((g) => g === interrupted ? repeated : g), { ...p, retest: undefined });
          }
          journal.append(INTERRUPTED_RETRY_EVENT, t.id, { commit: p.commit, attempt: gateSubject?.attempt ?? p.attempts });
          const retried = await p.retest();
          // Only an EXECUTED full result consumes the reservation; a refusal that ran no test leaves the
          // missing-result cell, never a behavioral settlement of an unexecuted red.
          const after = interruptedAccounting(p.commit);
          if (retried && after.state.kind === "consumed") {
            return settleResults(results.map((g) => g === interrupted ? retried : g), { ...p, retest: undefined, singleExecution: true });
          }
          await parkAs(interruptedParkReason(after, false), "infra", { ...interruptedParkDetails(after), ...denial("interrupted test") });
          return { kind: "parked" };
        }
        await parkAs(interruptedParkReason(ledger, !p.retest), "infra", { ...interruptedParkDetails(ledger), ...denial("interrupted test") });
        return { kind: "parked" };
      }
      // OBS-1106: same predicate as classification — an infra replay is parked, never repaired.
      const infra = reviewCap ? undefined : results.find((g) => gateFailed(g) && isInfraResult(g));
      if (infra) {
        const redClass = infra.gate === "review" && infra.meta?.noVerdict === true ? "review with no verdict"
          : inconclusiveTestRed(infra) ? "inconclusive test result" : "infrastructure result";
        await parkAs(infra.gate === "review"
          ? parkApprovalReason(t.id, p.infraReason(infra), { kind: "infra", failedGate: "review", tombstone: false,
            // Row 418 (D-2187 add.84): the reason's verbs read the same proof the park's menu will.
            ...(infra.meta?.noVerdict === true ? { reviewWaiveProof: (() => {
              const events = journal.read();
              return waiveProof([...events, { event: "task-human", taskId: t.id, ts: "", data: { kind: "infra" } }],
                t.id, t.gates, candidateTestEvidence(events));
            })() } : {}) })
          : p.infraReason(infra), "infra", denial(redClass));
        return { kind: "parked" };
      }
      // OBS-1007: a cap trip is a typed park of its own — the diff cannot shrink by retrying and the
      // only honest verb is a recheck under a raised cap. Decided BEFORE the authoring classifier, which
      // used to lift `gates.diffCap` out of the cap prose as a files[] hint.
      const capTrip = reviewCap ?? results.find(isDiffCapPark);
      // Row 584 (D-2187 add.670): only the recheck battery's own approval that EXPLICITLY recorded onRed repair, bound
      // to the diff-cap park it released and to the typed cap gate, funds ONE cap repair. The funding is a durable
      // repair-attempt row keyed to that approval, written before the dispatch (a restart resumes it through
      // pendingRepairFunding); any later cap trip under the same approval, a park choice or a legacy row parks.
      // Read from the journal, never a caller flag, so a restart after the battery row funds exactly as the live round.
      const capFunding = capTrip ? capRepairFunding(journal.read(), t.id, p.commit) : undefined;
      if (capFunding?.kind === "resume") return { kind: "red", results };
      if (capFunding?.kind === "fund" && p.attempts < MAX_ATTEMPTS) {
        // the trip of the park's own typed gate when it tripped again, else the first typed trip
        const trip = results.find((g) => isDiffCapPark(g) && g.gate === capFunding.parkGate) ?? capTrip!;
        const routed = await chooseRepairRoute(p.author, p.wt, p.taskBase, p.gated);
        if (!("assignment" in routed)) {
          const reason = `${trip.gate}: ${trip.details}. ${routed.reason}`;
          await park(t, reason, "diff-cap", p.author, p.attempts, startMs,
            gateFails, consults, p.metering.tokens, p.metering.meteredAttempts, retryMode,
            { refusingRepair: true, failedGate: trip.gate, ...denial("no lawful repair route") });
          return { kind: "parked", refusedRepair: true };
        }
        const approval = capFunding.approval;
        const measured = String(trip.meta?.measuredBytes), permitted = String(trip.meta?.permittedBytes);
        const why = typeof approval.data.reason === "string" ? approval.data.reason : "none recorded";
        journal.append("repair-attempt", t.id, {
          repair: repairReachSinceApproval(journal.read(), t.id).length + 1, gates: [trip.gate], commits: 0, sourceAuthor: p.author,
          capRepair: { approval: approval.ts, approvalLine: capFunding.line, gate: trip.gate, measuredBytes: trip.meta?.measuredBytes, permittedBytes: trip.meta?.permittedBytes },
          findings: withCarriedEvidence(`${trip.gate}: the diff measured ${measured} bytes against a permitted ${permitted} bytes`
            + ` — the operator's recheck funded one repair to bring it under the cap; operator reason: ${why}\n\n${repairFindingsBrief(results, journal.dir)}`),
        });
        return { kind: "red", results };
      }
      if (capTrip) {
        // Row 411 (D-2187 add.65, add.70): a granted task can only raise the cap; any other keeps the gate text.
        const capReason = `${capTrip.gate}: ${capTrip.details}`;
        const capDenial = recheckRound === "spent-cap-repair" ? onRedDenial("diff-cap trip on the funded repair")
          : denial(capFunding?.kind === "fund" ? "diff-cap trip at the attempt cap" : "diff-cap trip without a subject-bound approval");
        await parkAs(hasActiveGrant(journal.read(), t.id) ? grantedDiffCapReason(capReason) : capReason, "diff-cap", { failedGate: capTrip.gate, ...capDenial });
        return { kind: "parked" };
      }
      if (!p.witnessedCandidateRed && await adjudicateInfraShapedRed(t, results, p.wt, p.commit, p.reobserve.attempt, p.reobserve.replayed,
        (reason) => parkAs(reason, "infra", denial("test red left unresolved by isolated rerun settlement")), p.singleExecution)) return { kind: "parked" };
      const outsideScopeCandidate = p.witnessedCandidateRed && !hasActiveGrant(journal.read(), t.id) || p.outsideScopeForced
        || ((recheckBattery || p.fundedRefresh) && test && gateFailed(test) && parkTestEvidence(t, p.commit).kind === "fresh");
      const round = outsideScopeCandidate ? latestGateRound(t) : undefined;
      if (round && certifiedOutsideScope(t, round, { ...p, attempt: gateSubject?.attempt })) {
        const { reason, repairHint, unattributedFiles } = outsideScopePark(t, p.commit, round, p);
        await parkAs(reason, "gate-fail", { repairHint, unattributedFiles, ...denial("fresh outside-scope test red") });
        return { kind: "parked" };
      }
      // OBS-547: scope dispositions precede the usual gate-failure accounting.
      const d = p.disposition();
      if (await dispositionScopeRed(t, results, d.author, d.attempt, startMs, gateFails, consults, tokens, metered,
        retryMode, await treeOrDiffPaths(p.taskBase, p.wt), denyOnRed)) return { kind: "parked" };
      if (recheckBattery) {
        for (const red of results.filter(gateFailed)) {
          const redClass = unfundableRecheckRed(red, commands.test, p.wt);
          if (redClass === undefined) continue;
          await parkAs(p.infraReason(red), "infra", denial(redClass));
          return { kind: "parked" };
        }
      }
      // Row 337 (D-2181 D2): the EFFECTIVE results — a reserved retry's execution replaces the interrupted
      // red it re-measured — so every repair brief and battery is built from the new evidence only.
      return { kind: "red", results };
    };
    let lastContextTokens: number | undefined; // v1.23 reset signal, including stalled/quota attempts
    // v1.29: only a gate-failed attempt can seed same-session retry. The next attempt consumes this
    // once; a changed channel, unknown context, or missing resumeCommand falls back to fresh.
    let retrySession: { channel: string; id: string; contextTokens?: number } | undefined;

    // ROUTE-13: learned within-band failover + deviation audit. nextChannel stays pure (route/ never
    // journals); the daemon compares the learned pick against the static pick and owns the journal write.
    const failover = (site: "consult-reroute" | "quota-failover" | "capacity-failover" | "bootstrap-failover" | "dead-channel" | "escalate",
      events?: JournalEvent[]): Assignment | null => {
      const next = nextEligible(tried, events);
      if (profile && next) {
        const staticNext = nextChannel(assignment, t, cfg, channels, tried, undefined, excludedForTask(events));
        if (staticNext && channelKey(next) !== channelKey(staticNext)) {
          journal.append("failover-deviation", t.id, { site, static: channelKey(staticNext), chosen: channelKey(next) });
        }
      }
      return next;
    };

    // OBS-1161: capacity requeues (OBS-1169: and bootstrap retries) spent on a seat for this task since
    // its last operator release — journal-derived so the budget survives a resume instead of restarting.
    const requeuesOn = (event: "capacity-requeue" | "bootstrap-retry", channel: string): number => {
      const rows = effectiveEvents(journal.read()).filter((e) => e.taskId === t.id);
      const since = rows.map((e) => e.event).lastIndexOf("task-approved");
      return rows.slice(since + 1).filter((e) => e.event === event && e.data.channel === channel).length;
    };

    // OBS-202 (operator law: "you can spawn as many as you want"): channels are session FACTORIES,
    // not consumed seats — a tried channel can always host a fresh worker session, and a fresh
    // session carries none of the failed attempt's baggage. When the untried pool is empty, recycle
    // the best LIVE channel (preferring a different seat than the current one) instead of parking
    // on artificial scarcity; MAX_ATTEMPTS and the review round cap are the real bounds. Only a
    // fleet whose every channel is DEMOTED (verified dead: auth/setup/provider outage) has nothing
    // left to spawn — that case alone still parks.
    // OBS-1187: shared with the demotion seam's pooled recycle so neither relaunches an escalated adapter.
    const failoverOrRecycle = (site: "consult-reroute" | "dead-channel", reroute?: { attempt: number; excludeAdapter?: string }): Assignment | null => {
      const next = failover(site);
      if (next) return next;
      // OBS-1169: a vendor escalated away from stays out of the recycle pool until its release —
      // recycling any of its channels, launched or not, would launch the broken bootstrap again.
      const other = nextEligible(recycleExcluded());
      const blocked = reroute ? demotedChannels.has(channelKey(assignment)) || isSuspect(assignment)
        : excludedForTask().has(channelKey(assignment));
      const recycled = other ?? (blocked ? null : assignment);
      // Queue row 363 (D-2187 add.3, ruling A): a consult reroute that falls back to the current assignment
      // is said, never a silent same-seat recycle; the same-channel re-dispatch is kept.
      if (reroute && recycled && !other) {
        const pool = taskPool(t, cfg);
        journal.append("reroute-unavailable", t.id, {
          pool: pool ? `routing.map.${t.shape}.pool (${pool.mode}: ${pool.channels.join(", ")})`
            : `the discovered worker fleet (${channels.map(channelKey).join(", ")})`,
          channel: channelKey(recycled), attempt: reroute.attempt,
          ...(reroute.excludeAdapter ? { excludeAdapter: reroute.excludeAdapter } : {}),
        });
      }
      if (recycled) journal.append("channel-recycle", t.id, { site, channel: channelKey(recycled) });
      return recycled;
    };

    const runConsult = async (trigger: string, transcript: string, diffOrFeedback: string, gates: GateResult[]): Promise<ConsultVerdict> => {
      checkNodeRuntimes();
      consults++;
      // OBS-1182: every launched consult seat, failed ones included, rides the verdict into the journal.
      const invocations: ConsultInvocation[] = [];
      const v = await withRuntimeCommandCleanup(() => consult(
        {
          taskId: t.id, trigger,
          journalTail: JSON.stringify(journal.read().slice(-20)),
          transcript: withoutSecretsOf(transcript, secretsOf(repoRoot, gitSync)).slice(-8000),
          diff: diffOrFeedback, gates,
        },
        cfg, adapters, trackedDriver, repoRoot, journal.dir,
        // D-07: consult panes self-clean when the verdict is read (keepLlm) — only "forever" keeps them.
        // v1.54 T1: channels = this run's doctor-filtered live list — consult.prefer seat liveness
        // is judged against it, never rebuilt from config (installed-but-unauthed seats would stall).
        { keep: keepLlm, onSlot: keepLlm ? (s: Slot) => keptSlots.push(s) : undefined, onInvocation: (inv) => invocations.push(inv), runId, channels: pools.consult, health },
      ));
      // A lone answering seat is already the row's adapter/model/vendor/effort; the list is journaled
      // only when a seat failed, so the row never repeats itself and a failed seat never vanishes.
      return invocations.some((inv) => inv.outcome === "failed") ? { ...v, invocations } : v;
    };

    // returns true → continue attempting, false → task is terminal (parked)
    // trigger (why the consult ran) is threaded in so the decompose/human park keeps its cause —
    // rows 6/10/11 of the mapping (gate-fail vs stall vs merge-conflict) would otherwise conflate.
    const applyVerdict = async (v: ConsultVerdict, attempts: number, trigger: ParkKind): Promise<boolean> => {
      checkNodeRuntimes();
      journal.append("consult-verdict", t.id, {
        action: v.action, notes: v.notes,
        ...(v.action === "reroute" ? { definition: parkDefinition(t), bannedChannel: channelKey(assignment) } : {}),
        adapter: v.adapter ?? "unknown", model: v.model ?? "unknown", vendor: v.vendor ?? "unknown",
        ...(v.effort ? { effort: v.effort } : {}),
        ...(v.reason ? { reason: v.reason } : {}),
        ...(v.guidance ? { guidance: v.guidance } : {}),
        ...(v.excludeAdapter ? { excludeAdapter: v.excludeAdapter } : {}),
        ...(v.invocations?.length ? { invocations: v.invocations } : {}),
      });
      await driver.notify(`tickmarkr ${runId}: ${t.id} consult verdict: ${v.action}`, { tier: "attention" });
      if (v.action === "retry") {
        // The guidance is ADDED to the brief, never swapped for it: the failure bytes the journal
        // already holds are the one thing the next attempt cannot rediscover for free. The
        // fingerprint cap's ban on an identical retry is NOT enforced here — a verdict is only one
        // of several ways this task reaches a re-dispatch, so the ban is enforced at the dispatch
        // seam every one of them passes through (see enforceRetryBan).
        const guidance = renderRetryGuidance(v);
        if (guidance && !feedback.includes(guidance)) feedback = feedback ? `${feedback}\n\n${guidance}` : guidance;
        return true;
      }
      if (v.action === "reroute") {
        // OBS-20 / v1.24 T1: adapter-scoped exclusion for environmental CLI failures. Expand the
        // task-local tried list with every available channel of the named adapter, then reuse
        // nextChannel's existing tried parameter — zero router changes (D-03). Unknown adapter
        // (zero matches) is a no-op expansion ⇒ ordinary channel-level reroute. Task-scoped:
        // `tried` lives inside execTask, so a sibling task is unaffected.
        if (v.excludeAdapter) escalateAdapter(v.excludeAdapter, `vendor escalated: consult excluded ${v.excludeAdapter}`);
        const next = failoverOrRecycle("consult-reroute", { attempt: attempts, excludeAdapter: v.excludeAdapter });
        if (next) {
          assignment = next;
          const k = channelKey(next);
          if (!tried.includes(k)) tried.push(k);
          return true;
        }
        await park(t, `consult said reroute but every channel is demoted (verified dead) — nothing left to spawn${poolExhaustion(t, cfg)}`, "reroute-exhausted", assignment, attempts, startMs, gateFails, consults, tokens, metered, retryMode);
        return false;
      }
      await park(t, `consult verdict: ${v.action} — ${v.notes}`, trigger, assignment, attempts, startMs, gateFails, consults, tokens, metered, retryMode); // decompose|human
      return false;
    };

    // OBS-130/T15: both gate-resume paths consume the persisted task branch with no worker dispatch.
    // An operator approval skips its exact failed gate by authority; observed results skip only the
    // contiguous green prefix whose recorded commit is still the task branch tip.
    // Row 337 (D-2181 D2): the ONE validation boundary. A resumed or approved task's interruption accounting
    // is read strictly here, before replay-candidate discovery, harvest, recheck-claim lookup or any choice
    // between gate replay and worker dispatch; unprovable, it parks infra and executes nothing, whether or
    // not any candidate, subject or claim would be found.
    const refused = rs || approvalAction ? refusedLedger(readAccountingJournal(join(journal.dir, "journal.jsonl")), t.id) : undefined;
    if (refused) {
      const reason = interruptedParkReason(refused, false);
      await park(t, reason, "infra", assignment, rs?.attempts ?? 0, startMs, gateFails, consults, tokens,
        metered, retryMode, interruptedParkDetails(refused));
      return;
    }
    let satisfiedGate = satisfiedGates.get(t.id);
    const replayedGates = fundedRerun ? undefined : replayedGateResults.get(t.id);
    const recheck = approvalAction?.authority === "battery";
    const resumeEvents = journal.read();
    const capRepairOwed = isRecord(restoringRepair.funding?.row.data.capRepair);
    const recheckRepairOwed = capRepairOwed || restoringRepair.recheckFunded && restoringRepair.pending;
    // Row 413 (D-2187 add.151): while a recheck's park disposition is in force (the journal fold, never the
    // consumed approval), a resume is an UNSETTLED RECHECK: the gate path, never the worker path.
    const replayDecisions = foldDecisions(resumeEvents);
    const revocableBattery = replayDecisions.revocableBatteries.get(t.id);
    const batteryAt = revocableBattery ? resumeEvents.findIndex((e, index) =>
      index > revocableBattery.index && e.taskId === t.id && e.event === RECHECK_ENACTMENT) : -1;
    // Legacy enactment markers without a measured commit still resume their worker path.
    const unsettledBattery = batteryAt >= 0 && typeof resumeEvents[batteryAt]!.data.commit === "string"
      && !resumeEvents.slice(batteryAt + 1).some((e) =>
        e.taskId === t.id && (RECHECK_SETTLED.has(e.event) || e.event === "task-failed"))
      ? revocableBattery : undefined;
    const unsettledRecheck = recheckParkInForce(resumeEvents, t.id);
    const recheckNeedsWork = recheck || unsettledRecheck || unsettledBattery !== undefined;
    const decision = taskHistory[lastApproval]?.data;
    const recheckedPark = (recheck || unsettledRecheck) && decision?.release === RECHECK_RELEASE && !decision.failure
      ? newestPark(taskHistory.slice(0, lastApproval), t.id) : undefined;
    let capPark = recheck && recheckedPark?.kind === "diff-cap" ? recordedBinding(decision?.park) : undefined;
    const graphRecheck = isRecord(decision?.engagement) && decision.engagement.cause === "graph-changed";
    const recheckingTestPark = recheckedPark?.failedGate === "test" && !graphRecheck;
    const recheckingReviewPark = recheckedPark?.failedGate === "review" && !graphRecheck;
    // A plain cherry-pick rewrites the committer date and can drop an empty commit. Keep an exact
    // test candidate when the integration base still permits it; a moved base takes the usual carry.
    const keepTestHead = (events: JournalEvent[], testRelease?: boolean) => {
      if (!t.gates.includes("test") || !t.gates.some(isSemanticGate)) return false;
      return testRelease ?? events.some(({ event, taskId, data }) => {
        if (taskId !== t.id) return false;
        if (event === "gate-fresh-forced") return true;
        return event === "gate-result" && data.gate === "test" && data.pass === false && named(data.commit)
          && (timeoutShaped(String(data.details ?? "")) || outsideScopeRed(t, t.id, data, data.commit));
      });
    };
    // OBS-1109: finished work is harvested, never redone — on resume too. A daemon that died while its
    // worker ran leaves an owned attempt between worker-launch and worker-result: its pane may hold the
    // attempt's own nonce-bound trailer, its branch the committed work. Only after the attempt's owned
    // processes are reaped is either read as its result — a matching trailer as the worker's claim,
    // commits without one as the same no-trailer evidence the live harvest synthesizes — and the gate
    // replay below then judges it under the PRODUCING attempt's author, with no new dispatch. An
    // unfinished attempt, a pane holding another attempt's trailer, or cleanup that cannot be proven
    // is declined onto the ordinary recovery path. A harvest an earlier resume recorded is gated again,
    // never recorded twice.
    const harvestInterruptedAttempt = async (): Promise<Assignment | "parked" | undefined> => {
      const found = interruptedAttempt(journal.read(), t.id);
      if (!found || (!found.launch && !found.result)) return found?.assignment;
      const { attempt } = found;
      const wt = worktreePath(repoRoot, `${branch}--${t.id}`);
      const recordHarvest = (commits: string[], finished: boolean, summary: string) => {
        checkNodeRuntimes();
        journal.append("worker-result-harvested", t.id, {
          attempt, commits, summary: finished ? summary : HARVESTED_RESULT_SUMMARY, source: RESUME_HARVEST_SOURCE, trailer: finished,
        });
      };
      // A declined attempt leaves the fold's spare (interruptedAttempt closes on this row), so its pane
      // is swept here, before the ordinary recovery path dispatches beside it — the baseline sweep, late.
      const decline = async (reason: string): Promise<undefined> => {
        journal.append("resume-harvest-declined", t.id, { attempt, reason });
        await reconcile({ spareLiveLlm: true });
        return undefined;
      };
      // Owned-process cleanup before any result is read as final: the attempt's own process group and
      // dispatch marker, reaped through the same reapWorker a live harvest uses. Uncertain is declined.
      const reapOwned = async (key: Slot, launch: NonNullable<typeof found.launch>): Promise<string | undefined> => {
        workerOwners.set(key, { taskId: t.id, attempt, groupFile: `${launch.dispatchScript}.${launch.nonce}.pgid`,
          marker: launch.dispatchScript, descendants: new Map() });
        try {
          await reapWorker(key);
          return undefined;
        } catch (error) {
          return `owned-process cleanup uncertain: ${error instanceof Error ? error.message : String(error)}`;
        }
      };
      // An owed cap repair dispatch comes before gating. Retire its interrupted worker before
      // resending the brief so its carried commits cannot be harvested as a completed repair.
      if (capRepairOwed) {
        if (found.result || !found.launch) return undefined;
        return decline(await reapOwned(found.launch.slot, found.launch) ?? "funded cap repair has no recorded worker result");
      }
      if (found.result) {
        // A daemon recorded this attempt's result, then died before its harvest row (a live daemon
        // before its no-trailer synthesis, or a resume between its two rows): finish that record from
        // the result it wrote — the pane is never re-read, the result never rewritten. A resume wrote
        // its result only after reaping; a live daemon writes it BEFORE handling a failed reap, so its
        // owned processes are reaped again here. A result that neither finished nor left commits has
        // nothing to gate: the ordinary recovery path owns it.
        if (!found.result.reaped) {
          if (!found.launch) return decline("owned-process cleanup unproven: the launch recorded no ownership evidence");
          const uncertain = await reapOwned(found.launch.slot, found.launch);
          if (uncertain) return decline(uncertain);
        }
        const work = await readTaskWork(published, wt);
        if (work.error) {
          await park(t, work.error, "infra", found.assignment, rs?.attempts ?? 0, startMs, gateFails, consults, tokens, metered, retryMode);
          return "parked";
        }
        const commits = work.commits;
        if (!found.result.finished && commits.length === 0) return decline("unfinished");
        recordHarvest(commits, found.result.finished, found.result.summary);
        return found.assignment;
      }
      const launch = found.launch!;
      const { nonce, slot } = launch;
      if (!existsSync(wt)) return decline("task worktree missing");
      const adapter = adapters.find((a) => a.id === found.assignment.adapter);
      if (!adapter) return decline(`adapter ${found.assignment.adapter} unavailable to read the trailer`);
      // The journaled slot is read through THIS daemon's driver, a fresh instance since the last one
      // died. A pane the driver cannot read is DECLINED, never classified: an unreadable pane proves
      // neither a matching trailer nor the absence of a foreign one, so it is neither harvested nor
      // gated as trailerless evidence. A driver whose terminals outlive it (Orca) adopts the owned
      // terminal (Orca) or pane (Herdr, OBS-1203): bound only on ownership evidence — the journaled owned
      // name AND the task checkout — never a name alone. The journaled slot.id is NEVER trusted across
      // daemon instances: a fresh driver numbers its slots from one again, so an interrupted task's old
      // id can name whatever terminal THIS instance bound under that id (another task's adoption or allocation).
      // A driver with no read-only adoption is declined BEFORE anything is bound: slot() allocates —
      // herdr's reclaims the same-named pane (closing the evidence unread) and holds a dispatch lease
      // only run() releases — so it is never an adoption fallback; that driver keeps ordinary recovery.
      // Its worker can outlive the daemon that spawned it, so account for it before anything reuses the checkout.
      if (!driver.adopt) return decline(await reapOwned(slot, launch) ?? "no read-only adoption on this driver");
      let ownedSlot: Slot;
      let pane: string;
      try {
        ownedSlot = await driver.adopt(slot);
        pane = await driver.read(ownedSlot, PANE_READ_ROWS);
      } catch (error) {
        return decline(`pane unreadable: ${error instanceof Error ? error.message : String(error)}`);
      }
      const parsed = adapter.parse(withoutSecretsOf(pane, secretsOf(wt, gitSync)), nonce);
      const finished = parsed.cause === undefined;
      const foreign = !finished && [...pane.matchAll(/TICKMARKR_RESULT_([0-9a-z]+)/g)]
        .some(([, other]) => other !== nonce && adapter.parse(pane, other!).cause === undefined);
      if (foreign) return decline("foreign-nonce");
      const taskBase = published;
      if (!finished && (await commitsAheadOf(taskBase, wt)).length === 0) return decline("unfinished");
      const uncertain = await reapOwned(ownedSlot, launch);
      if (uncertain) return decline(uncertain);
      const commits = await commitsAheadOf(taskBase, wt); // re-measured: the reaped writer is gone now
      // What it printed goes with its seat. Finished work is never held back because that could not be saved.
      const kept = await captureWorkerStream(wt, journal.dir, t.id, journal.read().filter((e) => e.event === "task-dispatch" && e.taskId === t.id).length - 1, driver, ownedSlot, pane).catch(() => undefined);
      // The source tag makes a death between these two rows recoverable: the next resume finishes the record.
      checkNodeRuntimes();
      journal.append("worker-result", t.id, {
        ok: parsed.ok, summary: parsed.summary, deviations: parsed.deviations, ...(parsed.problem ? { problem: parsed.problem } : {}), finished, exitCode: null, attempt,
        ...(kept ? { stream: kept.path, streamSha256: kept.sha256 } : {}), source: RESUME_HARVEST_SOURCE, ...(parsed.cause ? { cause: parsed.cause } : {}),
      });
      recordHarvest(commits, finished, parsed.summary);
      return found.assignment;
    };
    const harvestAuthor = rs && (recheckRepairOwed || (!satisfiedGate && !replayedGates && !recheck && !unsettledRecheck))
      ? await harvestInterruptedAttempt() : undefined;
    if (harvestAuthor === "parked") return;
    const replayDecision = unsettledBattery ?? replayDecisions.pending.get(t.id);
    // OBS-1202: a recheck bound to a stall park that recorded a reapFailure re-verifies the parked
    // attempt's owned census through the same reapWorker a live harvest uses, BEFORE any gate reads
    // its tree. Only a complete, empty census releases the harvested commits to the battery; an
    // unreadable (null) or surviving census keeps the task parked on the same kind — a stall carrying
    // the fresh reapFailure, bound by its own new token — and no worker is funded either way. Plain
    // approve on that park keeps its dispatch semantics.
    let reapFailure: string | undefined;
    if (recheck) {
      const approvalRow = replayDecision?.row;
      if (typeof approvalRow?.data.reapFailure === "string") {
        const launch = workerRoutingEvents(journal.read(), t.id).reverse().find((e) => e.event === "worker-launch");
        const owned = launch?.data.slot as Slot | undefined;
        if (typeof launch?.data.nonce !== "string" || typeof launch.data.dispatchScript !== "string"
          || typeof owned?.name !== "string" || typeof owned.cwd !== "string") {
          reapFailure = "the parked attempt recorded no launch ownership evidence";
        } else {
          const key: Slot = { ...owned };
          workerOwners.set(key, { taskId: t.id, attempt: Number(launch.data.attempt ?? 0),
            groupFile: `${launch.data.dispatchScript}.${launch.data.nonce}.pgid`, marker: launch.data.dispatchScript,
            descendants: new Map() });
          try {
            await reapWorker(key);
            // reapWorker returns normally for a null census when no ownership file was readable (a
            // missing .pgid/.session with no descendants); recovery needs a RECORDED empty census.
            const census = reapReports.get(key)?.survivors;
            if (!Array.isArray(census) || census.length > 0) {
              reapFailure = `worker group ${reapReports.get(key)?.processGroup ?? "unknown"} census unrecorded`;
            }
          } catch (error) {
            reapFailure = error instanceof Error ? error.message : String(error);
          }
        }
      }
    }
    // Row 584: a funded cap repair whose dispatch is owed goes straight to that dispatch — no gate re-runs before it.
    const replayGates = satisfiedGate || replayedGates || recheck || unsettledRecheck || harvestAuthor;
    resumeGateReplay: if (!recheckRepairOwed && (replayGates || unsettledBattery)) {
      const taskBase = published;
      taskBases.set(t.id, taskBase);
      const taskBranch = `${branch}--${t.id}`;
      const priorWt = worktreePath(repoRoot, taskBranch);
      // OBS-1022: the ref `approve --recheck` validated (commits ahead of the base) is the tree the
      // battery gates — read from the pending approval row, never re-selected here, so the tree
      // approve counted and the tree the daemon gates are one and the same, checkout present or not.
      const preservedRef = recheckNeedsWork && typeof replayDecision?.row.data.recheckedRef === "string"
        ? replayDecision.row.data.recheckedRef : undefined;
      const parkReplay = (reason: string) => park(t, reason, "infra", assignment, rs?.attempts ?? 0,
        startMs, gateFails, consults, tokens, metered, retryMode,
        replayDecision ? { refusingReplay: true } : undefined);
      let work: TaskWork;
      if (preservedRef) {
        try {
          const resolved = await shGit(`git rev-parse --verify ${shq(`${preservedRef}^{commit}`)}`, repoRoot);
          const head = resolved.stdout.trim();
          if (resolved.code !== 0 || !head) throw new Error(resolved.stderr.trim() || "ref does not resolve");
          const range = await shGit(`git log --reverse --format=%H ${shq(taskBase)}..${shq(head)}`, repoRoot);
          if (range.code !== 0) throw new Error(range.stderr.trim() || `git log exited ${range.code}`);
          work = { head, commits: range.stdout.trim().split("\n").filter(Boolean) };
        } catch (error) {
          const reason = `cannot read checked ref ${preservedRef}: ${String(error).trim()}`;
          if (replayDecision && recordedBinding(replayDecision.row.data.failure)) {
            refuseApprovals(t.id, reason, [physicalLine(resumeEvents, replayDecision.index)], { rollbackBattery: !!unsettledBattery });
          } else await parkReplay(reason);
          return;
        }
      } else work = await readTaskWork(taskBase, priorWt, resumeEvents, false, true);
      if (work.error) {
        await parkReplay(work.error);
        return;
      }
      // 2.8.1 T2 (ANL-023 §7.2): a task with a recorded merge whose prior tip is PROVEN in E (`merge-base --is-ancestor`
      // exit 0 — an empty or failed history read is no proof) keeps that tip as its gated subject — recreated on E it
      // would be gated AT E, and a sibling's publication since its merge would hide the recorded merge. Nothing is gated
      // or published (ancestorOnly): the serializer's already-merged rule decides (done through its own recorded merge,
      // else an alreadyIntegrated park). A moved task tip, or any failed proof, regates below.
      if (replayGates && reapFailure === undefined && !preservedRef && work.head
        && journal.read().some((e) => e.taskId === t.id && e.event === "merge")
        && (await shGit(`git merge-base --is-ancestor ${shq(work.head)} ${shq(taskBase)}`, repoRoot)).code === 0) {
        const subject = await gateCommitSubject(taskBase, work.head, work.rebuiltFrom ? repoRoot : priorWt);
        const author = routedAssignment(journal.read(), t.id) ?? assignment;
        const settled = await settleResults([], {
          wt: priorWt, taskBase, taskBranch, gated: work.head, commit: subject, outsideScopeForced: false,
          author, attempts: rs?.attempts ?? 0, infraReason: (g) => `${g.gate}: ${g.details}`,
          reobserve: { attempt: rs?.attempts ?? 0, replayed: true }, firstAttemptOk: false, metering: {},
          disposition: () => ({ author, attempt: rs?.attempts ?? 0 }), ancestorOnly: true,
        });
        if (settled.kind === "parked") return;
        if (settled.kind === "merged") {
          await reconcile({ spareLiveLlm: true });
          return;
        }
      }
      const emptyTip = work.emptyTip ?? (work.commits.length === 0 && !work.snapshot ? work.head : undefined);
      if (recheckNeedsWork && emptyTip) {
        const checkout = existsSync(priorWt) ? "" : `task worktree is missing at ${priorWt}; `;
        await parkReplay(`recheck cannot resume: ${checkout}empty commit range ${taskBase}..${emptyTip} for ${taskBranch}. Restore the task branch from a backup containing its commits, then recheck.`);
        return;
      }
      if (!work.head || (satisfiedGate && work.rebuiltFrom && emptyTip)) {
        if (satisfiedGate || recheckNeedsWork) {
          const release = recheckNeedsWork ? "recheck" : `approved gate ${satisfiedGate}`;
          await parkReplay(`${release} cannot resume: task worktree is missing at ${priorWt}. Restore the task branch from a backup containing its commits, then recheck.`);
          return;
        }
        // Observed passes are an optimization, never authority: without the task worktree there is no
        // commit to compare and no landed work to gate, so fall through to the ordinary worker path.
        replayedGateResults.delete(t.id);
        break resumeGateReplay;
      }
      if (!replayGates) break resumeGateReplay;
      if (reapFailure !== undefined) {
        await park(t, `worker could not be reaped before recheck: ${reapFailure}`, "stall", null,
          rs?.attempts ?? 0, startMs, gateFails, consults, tokens, metered, retryMode, { reapFailure });
        return;
      }
      const resumeReason = recheck || unsettledRecheck
        ? "operator recheck"
        : harvestAuthor
          ? "harvested interrupted attempt"
          : satisfiedGate
            ? `approved gate ${satisfiedGate}`
            : `recorded gates on ${replayedGates!.commit.slice(0, 10)}`;
      const priorTaskTip = work.head;
      const priorTaskSubject = await gateCommitSubject(taskBase, priorTaskTip, preservedRef || work.rebuiltFrom ? repoRoot : priorWt);
      const commitsToCarry = [...work.commits];
      // Queue row 240 (D-2138): rechecking a dirt refusal gates the committed work as a present checkout did.
      // The refused bytes remain recoverable; an explicitly checked ref still selects its exact tree.
      const dirtRecheck = recheck && [...journal.read()].reverse()
        .find((e) => e.taskId === t.id && e.event === "gate-result")?.data.dirtyWorktree === true;
      if (work.snapshot && !dirtRecheck) commitsToCarry.push(work.snapshot);
      // Only this replay is answering the approval. A later live repair has its own test history.
      const reuseOnApproval = recheck || unsettledRecheck ? recheckingTestPark
        : satisfiedGate === undefined ? undefined : satisfiedGate === "test";
      const wt = await recreateTaskWorktree(taskBranch, taskBase, priorWt);
      gateWorktree = wt;
      const replayNodeVersions = nodeVersions(readNodeRuntimes(wt));
      const sameRuntime = (e: Pick<JournalEvent, "data">) => sameNodeVersions(e.data.nodeVersions, replayNodeVersions);
      const { carried: carriedCommits, accounted: accountedCommits } = await cherryPickCommits(wt, commitsToCarry, keepTestHead(taskHistory, reuseOnApproval), t.gates.some(isSemanticGate));
      // Reuse is about the tree the gates will actually inspect. The integration tip may have moved
      // while the daemon was down, so compare after recreating the task on today's taskBase rather
      // than against the stale worktree whose task-only history cannot see newly merged dependencies.
      const currentTaskTip = await gitHead(wt);
      const currentTaskSubject = await gateCommitSubject(taskBase, currentTaskTip, wt);
      // Recheck carries the newest non-tool waiver for the exact subject being gated.
      if (recheck) {
        satisfiedGate = journal.replaySatisfiedGates(new Map([[t.id, currentTaskSubject]]), [t]).get(t.id);
        // Queue row 372 (D-2186 add.7): a graph-change engagement executes acceptance and review fresh under the
        // changed definition, so an older semantic waiver on this subject is not carried onto it. An ordinary
        // operator recheck keeps today's carry.
        const engagement = effectiveEvents(journal.read()).reverse()
          .find((e) => e.taskId === t.id && e.event === "task-approved")?.data.engagement as { cause?: unknown } | undefined;
        if ((engagement?.cause === "graph-changed" && isSemanticGate(satisfiedGate))
          || (recheckingReviewPark && satisfiedGate === "review")) satisfiedGate = undefined;
      }
      journal.append("worktree-recreation", t.id, {
        ...(work?.rebuiltFrom ? { rebuiltFrom: work.rebuiltFrom } : {}),
        attempted: commitsToCarry, carried: carriedCommits, ...(accountedCommits.length > 0 ? { accounted: accountedCommits } : {}),
      });
      // OBS-212: same fail-closed rule as the dispatch path — but this path is worse, because it runs
      // ONLY the gates after the approved one and then MERGES. T3 took it on run-20260728-110135:
      // approved past review at 11:22, recreated at 12:50, and phase-start{gates} / phase-start{merge}
      // landed in the same second with zero gate-result events. Work missing here is merged unverified.
      {
        const present = new Set([...carriedCommits, ...accountedCommits]);
        for (const h of commitsToCarry) {
          if (!present.has(h) && (await shGit(`git merge-base --is-ancestor ${shq(h)} HEAD`, wt)).code === 0) {
            present.add(h);
          }
        }
        const lost = commitsToCarry.filter((h) => !present.has(h));
        if (lost.length > 0) {
          await park(t,
            `carry lost ${lost.length} of ${commitsToCarry.length} verified commit(s) recreating the worktree for ${resumeReason} (first missing: ${lost[0]!.slice(0, 10)}) — refusing to merge a tree that is missing landed work`,
            "infra", assignment, rs?.attempts ?? 0, startMs, gateFails, consults, tokens, metered, retryMode);
          return;
        }
      }
      const provided = await givePackages(t.id, wt, "gates");
      if (!provided.ok && provided.cause !== "change") {
        await park(t, ungiven(t.id, provided), provided.cause === "links" ? "setup" : "infra",
          assignment, rs?.attempts ?? 0, startMs, gateFails, consults, tokens, metered, retryMode);
        return;
      }

      const workerEvent = [...journal.read()].reverse()
        .find((e) => e.event === "worker-result" && e.taskId === t.id);
      // OBS-1022: a task that FAILED before its harvest has no worker-result; a recheck judges the
      // committed tree on its own evidence, so the missing claim is recorded as exactly that.
      if (!workerEvent && !recheck && !unsettledRecheck) throw new Error(`${resumeReason} cannot resume: worker result is missing`);
      const priorResult: WorkerResult = workerEvent ? {
        ok: workerEvent.data.ok === true,
        summary: typeof workerEvent.data.summary === "string" ? workerEvent.data.summary : "",
        deviations: Array.isArray(workerEvent.data.deviations)
          ? workerEvent.data.deviations.filter((d): d is string => typeof d === "string")
          : [],
        raw: "",
      } : { ok: false, summary: "no worker result recorded (task failed before harvest); recheck gates the committed tree", deviations: [], raw: "" };
      // Routing for a later worker may already have moved to a replacement seat. The battery
      // belongs to the dispatch that produced the parked subject.
      const gateAuthor = routedAssignment(journal.read(), t.id) ?? assignment;
      const satisfiedIndex = satisfiedGate ? GATE_NAMES.indexOf(satisfiedGate) : -1;
      // The serial pipeline could have at most one blocking result, so "everything after the
      // approved gate" was enough. v1.85 can record both verdict siblings red in one round, and a
      // selected test screen can be green without a complete suite. Approval waives exactly its
      // named gate: every other red from that round is re-run, and test is forced unless the prior
      // journal proves a full suite completed.
      const priorEvents = journal.read();
      let priorRoundStart = -1;
      for (let i = priorEvents.length - 1; i >= 0; i--) {
        const e = priorEvents[i]!;
        if (e.event === "phase-start" && e.taskId === t.id && e.data.phase === "gates") {
          priorRoundStart = i;
          break;
        }
      }
      const priorResults = new Map<GateName, JournalEvent>();
      for (const e of priorEvents.slice(priorRoundStart + 1)) {
        if (e.event !== "gate-result" || e.taskId !== t.id || typeof e.data.gate !== "string"
            || !(GATE_NAMES as readonly string[]).includes(e.data.gate)) continue;
        priorResults.set(e.data.gate as GateName, e);
      }
      const declaredGates = GATE_NAMES.filter((gate) => t.gates.includes(gate));
      const reused: GateName[] = [];
      let remainingGates: GateName[];
      // Row 337 (D-2181 D2): false when T15 below refuses replayed rows measured in another world.
      let replayComparable = true;
      let sameRuntimePair = true;
      if (recheck || (unsettledRecheck && !replayedGates)) { // row 413: no recorded results re-runs the battery
        remainingGates = declaredGates.filter((gate) => gate !== satisfiedGate);
      } else if (harvestAuthor) {
        remainingGates = declaredGates; // the harvested attempt was never gated: every declared gate runs
      } else if (satisfiedGate) {
        remainingGates = t.gates.filter((gate) => {
          if (gate === satisfiedGate) return false;
          const prior = priorResults.get(gate)?.data;
          const followsApproved = GATE_NAMES.indexOf(gate) > satisfiedIndex;
          const otherRed = prior?.pass === false;
          const needsFullSuite = gate === "test" && prior?.fullSuite !== true;
          // W: a red evidence/scope screen ends the round before the battery, so a gate that PRECEDES
          // the waived one may never have run: no prior-round row is no verdict — run it as declared.
          const unobserved = prior === undefined;
          return followsApproved || otherRed || needsFullSuite || unobserved;
        });
      } else {
        // T15: reuse only a contiguous green prefix from the current attempt on the exact task tip.
        // Semantic gates enter the battery to validate their own inputs before reusing a verdict.
        // The first failed/missing gate and everything after it re-enters runGates, so neither an
        // inert resume nor a blanket skip can pass. A changed tip re-runs the complete declared set.
        // Raw object ids remain valid for hand-written/older rows; daemon-written rows use the
        // canonical commit subject so equivalent repositories retain journal identity.
        const exactCurrentCommit = currentTaskTip === replayedGates!.commit;
        const canonicalCurrentCommit = currentTaskSubject === replayedGates!.commit;
        const recreatedLegacyCommit = priorTaskTip === replayedGates!.commit
          && priorTaskSubject === currentTaskSubject;
        // T7: the commit says the gates would inspect the same TREE; it says nothing about the
        // machine they measured it on. A resume is a new session and may have resolved a different
        // concurrency, so the rows behind a replayed green must also have been measured under the
        // capacity this session resolved — otherwise a contiguous green prefix spans two worlds.
        // Rows from before this stamp carry no capacity and replay exactly as they do today.
        const replayedRows = priorEvents
          .filter((e) => e.event === "gate-result" && e.taskId === t.id && e.data.commit === replayedGates!.commit);
        const sameWorld = replayedRows.every((e) => sameGateCapacity(e.data, sessionCapacity));
        if (!sameWorld) {
          journal.append("gate-replay-capacity-changed", t.id, {
            commit: replayedGates!.commit, recorded: replayedRows.map((e) => e.data.capacity), resolved: sessionCapacity,
          });
        }
        // R41: the same rule for the verification protocol, measured for the RECREATED worktree
        // the re-run would gate in (its project npmrc included) — but a row with NO stamp is an OLDER
        // row from a different (pre-stamp) implementation, never "unchanged": it is re-run.
        const replayVerification = verificationProtocol(process.env, wt);
        const replayedVerifications = replayedRows.map((e) => e.data.verification);
        const sameProtocol = replayedVerifications.every((recorded) => sameVerification(recorded, replayVerification));
        if (!sameProtocol) {
          journal.append("gate-replay-verification-changed", t.id, {
            commit: replayedGates!.commit, recorded: replayedVerifications, resolved: replayVerification,
          });
        }
        sameRuntimePair = replayedRows.every(sameRuntime);
        if (!sameRuntimePair) {
          journal.append("gate-replay-runtime-changed", t.id, {
            commit: replayedGates!.commit, recorded: replayedRows.map(e => e.data.nodeVersions ?? null), resolved: replayNodeVersions,
          });
        }
        replayComparable = sameWorld && sameProtocol && sameRuntimePair;
        let reusable = replayComparable && (exactCurrentCommit || canonicalCurrentCommit || recreatedLegacyCommit);
        // Row 337 (D-2181 D3): a replayed test green never answers a fresh force still owed on its subject.
        const forceOwed = freshForce(replayedGates!.commit).kind !== "none";
        for (const gate of declaredGates) {
          if (!reusable || isSemanticGate(gate) || replayedGates!.results.get(gate) !== true
              || (gate === "test" && (forceOwed || replayedRows.some(e => isUnconfiguredProof(e.data.testProof))
                || (commands.test === undefined && (intentRefusesPublication || testProof !== undefined))))) reusable = false;
          else reused.push(gate);
        }
        remainingGates = declaredGates.slice(reused.length);
      }
      // OBS-1094/1049: every replay recreates the checkout, but build outputs are not commits.
      // Provision whenever build will not run as a gate, including an operator waiver restore.
      // Defer reuse rows until provisioning succeeds: green keeps reuse-then-provision order;
      // red records only provisioning and puts build and every declared successor back in gates,
      // unless build itself was waived: provisioning must not undo the operator's release.
      let provisionedRow: Record<string, unknown> | undefined;
      if (!remainingGates.includes("build") && commands.build !== undefined) {
        await waitForBaseline(t.id);
        if (scopeGrant && !await admitGrant()) {
          await park(t, staleGrantReason, "infra", assignment, rs?.attempts ?? 0, startMs, gateFails, consults, tokens, metered, retryMode);
          return;
        }
        const startedAt = Date.now();
        const provisioned = await withCommandContext(t.id, () => sh(commands.build, wt));
        provisionedRow = {
          gate: "build", commit: !satisfiedGate && !recheck && replayedGates ? replayedGates.commit : currentTaskSubject,
          exitCode: provisioned.code, durationMs: Date.now() - startedAt,
        };
        if (provisioned.code !== 0 && satisfiedGate !== "build") {
          reused.length = 0;
          remainingGates = ["build", ...declaredGates.filter((gate) => gate !== "build" && !(satisfiedGate === "test" && gate === "test"))];
        }
      }
      for (const gate of reused) {
        journal.append("gate-reused", t.id, { gate, commit: replayedGates!.commit });
      }
      if (provisionedRow !== undefined) journal.append("gate-provisioned", t.id, provisionedRow);
      const resumedTask = { ...t, gates: remainingGates };
      const operatorContext = approvalReviewContext(journal.read(), t);
      let outsideScopeForced = false;

      gateLoop: while (true) {
        fatalStop.signal.throwIfAborted();
        executionSignal()?.throwIfAborted();
        const gated = await gitHead(wt);
        gateSubject = {
          commit: await gateCommitSubject(taskBase, gated, wt),
          head: gated,
          attempt: rs?.attempts ?? 0,
          // This suffix is re-measured to decide whether resume may advance, but the interrupted
          // attempt already paid for its red result. The next worker-backed round remains the next
          // deterministic-fingerprint occurrence/review round for budget accounting.
          ...(!satisfiedGate && !recheck && !harvestAuthor ? { replayMeasurement: true as const } : {}),
        };
        if (recheck && satisfiedGate && gateSubject.commit !== currentTaskSubject) {
          satisfiedGate = undefined;
          resumedTask.gates = declaredGates;
        }
        if (satisfiedGate && !resumedTask.gates.includes(satisfiedGate)) {
          journal.append("gate-waiver-carried", t.id, { gate: satisfiedGate, commit: gateSubject.commit, carried: true,
            release: recheck ? RECHECK_RELEASE : "gate-satisfied" });
        }
        await trackedDriver.project?.(t.id, "in-review");
        await waitForBaseline(t.id);
        // OBS-1106 residual: the live loop's timeout refresh, decided again from the journal, so a crash
        // cannot launder the copy it forbids. A harvested retry that landed nothing owes it exactly as
        // the live loop would have; a crash inside a forced battery before its test row still owes it.
        const events = journal.read();
        const own = events.filter((e) => e.taskId === t.id);
        const lastRound = own.slice(own.map((e) => e.event === "phase-start" && e.data.phase === "gates").lastIndexOf(true) + 1);
        const subject = { commit: gateSubject.commit, tree: lastRound.some((e) => e.data.gate === "test") ? await getWorktreeTree(wt) : undefined };
        // C: a passing selected-test screen is never a forced round's conclusive test result (the
        // journal's own replay rule): its full suite is still owed, fresh, under the round's bypass.
        const measured = lastRound.filter((e) => e.event === "gate-result" && !(e.data.gate === "test"
          && Array.isArray(e.data.selectedTests) && e.data.fullSuite !== true && e.data.pass !== false));
        const forcedUnmeasured = (outside: boolean) => lastRound.some((e) => outside ? outsideScopeForceOn(t, e, subject)
          : e.event === "gate-fresh-forced" && e.data.reason !== OUTSIDE_SCOPE_RED && e.data.reason !== FUNDED_TEST_RED && e.data.commit === subject.commit)
          && !measured.some((e) => e.data.gate === "test");
        // Row 337 (D-2181 D2): a crash before/inside the reserved retry, or after its interrupted red but
        // before its park, still owes that infra park — never a silently reset reservation or a possible
        // third automatic run — and unprovable accounting launches no job. A crash after the first
        // interrupted red but before its reservation reserves NOW, so this resume's re-measurement is the
        // sole retry and is journaled after its reservation. An operator recheck is its own single fresh
        // execution instead.
        // Row 337 (D-2181 D2): an open operator-recheck claim on an interrupted subject settles THAT round from
        // what it persisted — a crash after its executed full result, before or after its recheck-battery
        // enactment, and independent of any automatic reservation — and never launches a second battery
        // under one approval. A claim with no executed full test result after it is the missing-result cell:
        // an infra red that parks, executing nothing. A remaining gate the round left without a row is
        // unproven, never a guessed green or a worker charge.
        // Row 337 (D-2181 D3): the subject's fresh force, from the whole history, ALWAYS evaluated before any
        // persisted result is admitted — a waiver, uphold, recheck or restart never discharges it; only a later
        // executed full test this subject owns does. A force whose identity is unreadable parks infra here.
        const reserveAtTest = !recheck && !unsettledRecheck && !satisfiedGate
          ? await reserveFundedRefresh(events, wt, { commit: gateSubject.commit, attempt: gateSubject.attempt }, declaredGates, true) : undefined;
        const force = freshForce(gateSubject.commit);
        const fundedRefresh = reserveAtTest !== undefined || (force.kind === "pending" && force.funded === true);
        if (force.kind === "unprovable" && !force.identity) {
          await park(t, forceUnprovable(force), "infra", gateAuthor, rs?.attempts ?? 0, startMs, gateFails, consults, tokens, metered, retryMode);
          return;
        }
        let persistedRecheck: GateResult[] | undefined;
        const missingRecheck = (gate: GateName, when = ""): GateResult => stampStructuredInfra({ gate, pass: false, meta: { infra: true, classification: "infra", retryable: false },
          details: `the operator recheck claimed its one execution on this subject${when}, but no executed full test result was journaled after it (missing result); no second execution runs under one recheck (row 337, D-2181 D2) — approve a recheck to fund one fresh full test job` });
        const claim = interruptedAccounting(gateSubject.commit).involved ? recheckClaim(gateSubject.commit) : { kind: "none" as const };
        if (claim.kind !== "none") {
          const round = claim.rows.filter((e) => e.data.commit === gateSubject!.commit);
          const witnessed = claim.witnessed;
          const executed = round.some((e) => executedFullTest(e.data, witnessed));
          // A persisted round is restored only as comparable proof — measured under this session's runtime,
          // capacity and verification protocol, with any build provisioning this session owed green. Otherwise its
          // one execution stays consumed and it parks infra: a stale green never reaches a merge.
          const protocol = verificationProtocol(process.env, wt);
          const stale = !executed ? undefined
            : !sameRuntimePair || !round.every(sameRuntime)
              ? "has no matching recorded Node runtime pair"
            : !replayComparable || !round.every((e) => sameGateCapacity(e.data, sessionCapacity) && sameVerification(e.data.verification, protocol))
              ? "was measured under another capacity or verification protocol than this session's"
              : provisionedRow !== undefined && provisionedRow.exitCode !== 0 ? "cannot stand: this session's build provisioning failed" : undefined;
          // test first, and always unless the operator's carried waiver released it — even when every gate
          // replayed green: the claim's one execution is the test's, so an unproven round's park names the
          // test execution it is missing, never an empty merge.
          persistedRecheck = [...(satisfiedGate === "test" ? [] : ["test" as GateName]), ...resumedTask.gates.filter((gate) => gate !== "test")].map((gate): GateResult => {
            const row = round.filter((e) => e.data.gate === gate && (gate !== "test" || executedFullTest(e.data, witnessed))).at(-1);
            return row && executed && !stale ? restoreGateRow(row.data) : !stale ? missingRecheck(gate, " before the restart")
              : stampStructuredInfra({ gate, pass: false, meta: { infra: true, classification: "infra", retryable: false },
                details: `the operator recheck's persisted result ${stale}; its one execution is consumed and none re-runs under one recheck (row 337, D-2181 D2) — approve a recheck to fund one fresh full test job` });
          });
        }
        let reservedRetry = false;
        // Row 337 (D-2181 D2): a crash after the spent allowance's executed red but before its settlement
        // settles THAT persisted result — never another battery on the subject, which would be a third
        // automatic execution (with its own in-gate retries). Interrupted, it parks below as consumed.
        let persistedRetry: GateResult[] | undefined;
        if (!persistedRecheck && !recheck && satisfiedGate !== "test") {
          const owed = interruptedAccounting(gateSubject.commit);
          const { last } = owed;
          const lastInterrupted = last !== undefined && isInterruptedResult({ pass: last.data.pass, meta: last.data });
          // The subject's LATEST test row decides before any replayed prefix is trusted: an interrupted one
          // that never executed (skipped, a replay copy or a screen, whatever its pass) parks, as live.
          const latest = journal.read().filter((e) => e.taskId === t.id && e.event === "gate-result"
            && e.data.gate === "test" && e.data.commit === gateSubject!.commit).at(-1);
          const latestInterrupted = latest !== undefined && isInterruptedResult({ pass: latest.data.pass, meta: latest.data });
          // The retry is test-only, as the live one is: every other remaining gate must already be green on
          // this subject in a comparable world (and build provisioned), so no semantic gate runs ahead of
          // the reserved test; otherwise, as live, an interrupted red beside an unsatisfied gate parks.
          const others = resumedTask.gates.filter((gate) => gate !== "test");
          const testOnly = replayComparable && replayedGates?.commit === gateSubject.commit
            && others.every((gate) => replayedGates.results.get(gate) === true
              && !(gate === "build" && provisionedRow !== undefined && provisionedRow.exitCode !== 0));
          const semanticOthers = others.filter(isSemanticGate);
          let semanticSiblings: GateContext["reusedSemantics"];
          let semanticSiblingsGreen = true;
          if (owed.state.kind === "unreserved" && lastInterrupted && testOnly && semanticOthers.length) {
            const carriedAuthors = await subjectAuthors(events, t.id, wt, taskBase, gated);
            const inputs = semanticInputs(withRulings(t, events, t.id, t), {
              author: gateAuthor, authorChannels, carriedAuthors, cfg: gateConfig, commands, channels: pools.review,
              carriedFindings: outstandingReviewFindings(events, t.id), reviewClosure: activeReviewClosure(events, t.id),
            }, events);
            semanticSiblings = reusableSemanticGreens(events, t.id, { commit: gateSubject.commit, base: taskBase }, inputs);
            const tree = subject.tree ?? await getWorktreeTree(wt);
            semanticSiblingsGreen = !!tree && semanticOthers.every(gate => semanticSiblings?.[gate]?.meta?.tree === tree);
          }
          if (owed.state.kind === "unreserved" && lastInterrupted && testOnly && semanticSiblingsGreen) {
            journal.append(INTERRUPTED_RETRY_EVENT, t.id, { commit: gateSubject.commit,
              attempt: Number.isInteger(last.data.attempt) ? last.data.attempt : gateSubject.attempt });
            for (const gate of others) {
              const source = isSemanticGate(gate) ? semanticSiblings?.[gate]?.meta : undefined;
              journal.append("gate-reused", t.id, { gate, commit: gateSubject.commit, ...(source && {
                subjectHead: gated, subjectBase: taskBase, tree: source.tree,
                sourceHead: source.sourceHead, sourceAttempt: source.sourceAttempt, sourceTs: source.sourceTs,
              }) });
            }
            resumedTask.gates = ["test"];
            reservedRetry = true;
            // A fresh execution, never this resume's replay measurement: its uninterrupted red is a
            // conclusive fingerprint occurrence, exactly as the live retry's (retestInterrupted).
            gateSubject = { commit: gateSubject.commit, head: gateSubject.head, attempt: gateSubject.attempt };
          } else if (owed.state.kind === "reserved" || owed.state.kind === "unprovable" || lastInterrupted || latestInterrupted) {
            await park(t, interruptedParkReason(owed, false), "infra", gateAuthor, rs?.attempts ?? 0,
              startMs, gateFails, consults, tokens, metered, retryMode, interruptedParkDetails(owed));
            return;
          } else if (owed.state.kind === "consumed" && last !== undefined && last.data.pass !== true && sameRuntime(last) && !satisfiedGate && !harvestAuthor) {
            persistedRetry = [restoreGateRow({ ...last.data, gate: "test", pass: false })];
          }
        }
        // Queue row 626 D1: a complete A3/material-review pair settles a park
        // recheck after restart without buying a second review of the same subject.
        let persistedMaterialReview: GateResult[] | undefined;
        if (unsettledRecheck && replayComparable) {
          const afterDecision = new Set(lastRound.slice(lastRound.map((e) => e.event).lastIndexOf("task-approved") + 1));
          const currentRows = measured.filter((e) => e.data.commit === subject.commit && afterDecision.has(e)).reverse();
          const acceptanceRow = currentRows.find((e) => e.data.gate === "acceptance");
          const reviewRow = currentRows.find((e) => e.data.gate === "review");
          if (acceptanceRow && reviewRow?.data.pass === false && adjudicatorParkHasMaterialReview(acceptanceRow.data, reviewRow.data)) {
            const protocol = verificationProtocol(process.env, wt);
            if ([acceptanceRow, reviewRow].every((e) => sameGateCapacity(e.data, sessionCapacity) && sameVerification(e.data.verification, protocol))) {
              persistedMaterialReview = [restoreGateRow(acceptanceRow.data), restoreGateRow(reviewRow.data)];
            }
          }
        }
        const persisted = persistedRetry ?? persistedRecheck ?? persistedMaterialReview;
        // Row 337 (D-2181 D3): a persisted test verdict executed before the subject's still-owed force (or under
        // unprovable force accounting) never answers it, and D2's bound forbids another execution under the same
        // recheck or reservation: park infra, executing nothing — never a restored green or red.
        if (force.kind !== "none" && persisted?.some((g) => g.gate === "test")) {
          await park(t, `test: the persisted test result cannot answer the subject's ${force.kind === "pending" ? "pending fresh force"
            : `fresh-force accounting, which is unprovable (${force.reason})`} — it was not executed after that force, and no second execution runs under one recheck or reservation (row 337, D-2181 D2 D3) — approve a recheck to fund one fresh full test job`,
          "infra", gateAuthor, rs?.attempts ?? 0, startMs, gateFails, consults, tokens, metered, retryMode);
          return;
        }
        // Row 337 (D-2181 D3): the ONE admission predicate for a resumed round — a pending (or unprovable) force
        // keeps test in it whatever left test out (the waive/uphold recovery's satisfied-gate selection after a
        // reused full green, a recheck, a green prefix), so it executes fresh. Only the operator's own release
        // of the test gate itself stands: approval semantics are unchanged.
        if (force.kind !== "none" && satisfiedGate !== "test" && declaredGates.includes("test") && !resumedTask.gates.includes("test")) {
          resumedTask.gates = declaredGates.filter((gate) => gate === "test" || resumedTask.gates.includes(gate));
        }
        // C: a crash after the forced re-execution journaled its red but before its park still owes that
        // park — restored from the journaled subject and result, never re-measured, replayed or repaired.
        // Infra adjudication stays authoritative, exactly as it is ahead of the live park.
        if (!persisted && !recheck && !satisfiedGate && force.kind === "none" && certifiedOutsideScope(t, lastRound, { ...subject, gated: priorTaskTip, attempt: Number.isInteger(previousRound?.data.attempt) ? Number(previousRound?.data.attempt) : undefined })) {
          const latest = testRedsOnSubject(lastRound, subject).at(-1)!;
          const measuredCommit = String(latest.data.commit);
          const evidence = parkTestEvidence(t, measuredCommit);
          if (sameRuntime(latest) && (keyedTest(latest.data) || lastRound.some((e) => outsideScopeForceOn(t, e, subject)) || (evidence.kind === "fresh" && evidence.funded))) {
            if (!keyedTest(latest.data) && await adjudicateInfraShapedRed(t, [restoreGateRow(latest.data)], wt, measuredCommit, rs?.attempts ?? 0, true, (reason) =>
              park(t, reason, "infra", gateAuthor, rs?.attempts ?? 0, startMs, gateFails, consults, tokens, metered, retryMode))) return;
            const { reason, repairHint, unattributedFiles } = outsideScopePark(t, measuredCommit, lastRound, subject);
            await park(t, reason, "gate-fail", gateAuthor, rs?.attempts ?? 0, startMs, gateFails, consults, tokens, metered, retryMode, { repairHint, unattributedFiles });
            return;
          }
        }
        // C: the same out-of-scope re-execution the live loop owes, and a crash inside it still owes it. It
        // takes precedence over a timeout refresh: a qualifying red keeps its own bypass and park.
        outsideScopeForced = !fundedRefresh && !persisted && !recheck && !satisfiedGate && (
          (harvestAuthor !== undefined && owesOutsideScopeRefresh(t, lastRound, own, subject)) || forcedUnmeasured(true));
        const freshTimeout = !fundedRefresh && !persisted && !recheck && !satisfiedGate && !outsideScopeForced && (
          (harvestAuthor !== undefined && owesTimeoutRefresh(t, lastRound, gateSubject.commit)) || forcedUnmeasured(false));
        gateSubject.reuseSemantics = force.kind !== "unprovable" && (
          (recheckingReviewPark && force.kind === "none")
          || (declaredGates.includes("test") && (reuseOnApproval ?? (freshTimeout || outsideScopeForced || force.kind === "pending")))
          || (!recheck && !unsettledRecheck && !harvestAuthor && !satisfiedGate && replayedGates !== undefined && replayComparable)
        );
        // C: a measurement this forced round EXECUTES fresh — its forced test above all — is independent
        // evidence, never a replay measurement; only a gate the interrupted round already journaled is.
        if (outsideScopeForced || fundedRefresh) {
          gateSubject = { ...gateSubject, journaledGates: measured.map((e) => String(e.data.gate)) };
        }
        if (!persisted && capPark) {
          const read = readDiffCap(capLayers);
          const prior = gateConfig.gates.diffCap ?? DEFAULT_DIFF_CAP;
          const effective = typeof read === "number" ? read : prior;
          journal.append("effective-policy-change", t.id, { key: "gates.diffCap", startup: startupDiffCap, prior, effective, read, park: capPark });
          if (effective !== prior) gateConfig = { ...cfg, gates: { ...cfg.gates, diffCap: effective } };
          capPark = undefined; // a regate is another battery under the same decision
        }
        const batteryConfig = gateConfig;
        if (scopeGrant && (persisted || !await admitGrant())) {
          await park(t, persisted ? "recheck cannot settle persisted gates before scope admission" : staleGrantReason,
            "infra", gateAuthor, rs?.attempts ?? 0, startMs, gateFails, consults, tokens, metered, retryMode);
          return;
        }
        if (!persisted) journal.phaseStart(t.id, "gates", { rerunGates: rerunGates(resumedTask, batteryConfig) });
        if (freshTimeout) {
          journal.append("gate-fresh-forced", t.id, { gate: "test", attempt: gateSubject.attempt, commit: gateSubject.commit, reason: "no-commit-timeout-red", resumed: true });
        }
        if (outsideScopeForced) {
          journal.append("gate-fresh-forced", t.id, { gate: "test", attempt: gateSubject.attempt, commit: subject.commit,
            ...(subject.tree ? { tree: subject.tree } : {}), reason: OUTSIDE_SCOPE_RED, resumed: true });
        }
        // Row 417; D-2187 add.78: an enacted recheck whose battery reviews re-probes each retired review seat once,
        // in order; a readmitted seat's strikes leave the live tally run-gates reads.
        const reprobeReviewSeats = async () => {
          if (!recheck || persisted || seatsReprobed || !resumedTask.gates.includes("review")) return;
          seatsReprobed = true;
          // Each readmit persists the fresh verdict FIRST (a failed write throws: no row, the seat stays retired), then
          // journals its row, drops that seat's strikes and makes its model routable again AT ONCE — never after the
          // sweep, which would erase a strike a concurrent review recorded after the row.
          await readmitRetiredSeats(retiredReviewSeats(reviewNoVerdicts),
            opts.seatProbes ?? productionSeatProbes(cfg, repoRoot, adapters, health), (seat, row, verdict) => {
              // D-2187 add.132: the fresh verdict merges into doctor.json; health is rebuilt from the merged record
              const adapter = seat.slice(0, seat.indexOf(":"));
              health[adapter] = recordReadmitVerdict(repoRoot, health, seat, verdict);
              journal.append(row.event, t.id, row.data);
              reviewNoVerdicts.delete(seat);
              refreshReviewPool(pools.review, cfg, adapters, health);
              admission.restrictReview?.(pools.review);
              authorChannels.splice(0, authorChannels.length, ...discoverChannelIdentities(cfg, adapters, health));
            });
        };
        // A test recheck can answer review without a seat. Only a miss opens a review phase.
        if (!recheckingTestPark) await reprobeReviewSeats();
        const repairRound = recheck ? undefined : recheckRepairRound(events, t.id);
        const remeasure = (repairRound === "repair" || repairRound === "legacy") && await storedRedUnjournaled(events, wt);
        const resumedCtx: GateContext = {
          carriedAuthors: await subjectAuthors(journal.read(), t.id, wt, taskBase, gated),
          producer: producerNow(),
          operatorContext,
          worktree: wt, baseRef: taskBase, result: priorResult, author: gateAuthor,
          ...(provided.ok ? {} : { missingPackages: provided.error }),
          commands, testProof, ...testIntentGate(force.kind !== "none"), baseline, channels: pools.review, modelAuthExclusions: modelAuthExclusions(cfg, adapters, health), judgeChannels: pools.judge, authorChannels, health, adapters, cfg: batteryConfig, artifactDir: journal.dir,
          collateral: collateral.get(t.id) ?? [],
          // a recheck re-verifies a human's release: it never selects tests down, it runs the suite.
          via: cfg.visibility.llm === "pane"
            ? {
                driver: trackedDriver,
                keep: keepLlm,
                onSlot: keepLlm ? (s: Slot) => keptSlots.push(s) : undefined,
                nameFor: (role) => formatOwnedName({ role, taskId: t.id, attempt: 0, runId }),
                labelFor: (role) => `${role.toUpperCase()} ${t.id}`,
              }
            : undefined,
          excludeReviewers: badReviewers,
          reviewHistory, reviewMedians, demotedReviewers, priorReviewers: taskReviewers(journal.read(), t.id),
          // Leg-2 (OBS-1052): the run-scoped two-strike tally — without it retirement is inert and a
          // flaking seat is re-asked on every task.
          reviewNoVerdicts,
          explainRerun: true, worktreeRebuilt: true,
          recheck: recheck || remeasure, // OBS-1055: a recheck discards cached reds — the battery re-measures what the operator questioned
          cachedRedBypass: freshTimeout ? "timeout-fresh" : outsideScopeForced ? "out-of-scope-fresh" : undefined,
          ...(force.kind !== "none" || freshTimeout || outsideScopeForced || recheckingTestPark ? { pendingFreshForce: true as const } : {}),
          onGate: async (e) => {
            if (!liveEngagement()) return;
            if (e.phase === "start") {
              if (e.gate === "test") reserveAtTest?.();
              if (recheckingTestPark && e.gate === "review") await reprobeReviewSeats();
              notePhaseStart(e);
              if (!e.awaitingSeat) startGatePhase(t.id, e.gate, {
                index: e.index, total: e.total, ...(e.parentAt === undefined ? {} : { parallel: true }),
                ...(e.rerunReason === undefined ? {} : { rerunReason: e.rerunReason }),
              });
              return;
            }
            if (e.phase === "note") {
              noteReviewEvent(e);
              return;
            }
            const g = e.result;
            activeGatePhases.get(t.id)?.delete(e.gate);
            classifyInfraResult(g);
            inParallelOrder(g.gate as GateName, () => {
              noteJudgeRetry(g);
              journalGateResult(g);
              noteReviewRetry(g);
              if (isGarbageReview(g)) badReviewers.push(g.meta.reviewer);
            });
          },
        };
        const recheckInterrupted = recheck && (candidateProof
          ? interruptedAccounting(gateSubject.commit).observations.length > 0 : interruptedAccounting(gateSubject.commit).involved);
        const singleExecution = reservedRetry || persisted !== undefined || recheckInterrupted;
        // Row 337 (D-2181 D2): the durable claim precedes the recheck's one execution (see recheckClaim).
        if (!persisted && recheckInterrupted) journal.append(INTERRUPTED_RECHECK_EVENT, t.id, { commit: gateSubject.commit });
        let { results, candidateControl } = persisted ? { results: persisted, candidateControl: undefined }
          : await withCommandContext(t.id, async () => runReviewRecovery(resumedTask, resumedCtx, false, singleExecution || fundedRefresh));
        checkNodeRuntimes();
        results.forEach(classifyInfraResult);
        if (recheckInterrupted && !persisted && !candidateControl && satisfiedGate !== "test") {
          // Row 337 (D-2181 D2): the recheck's one execution must be an EXECUTED full test after its claim. A
          // skipped (no test command), absent or refused test is the missing-result cell — an infra red that
          // parks, never green proof, a merge or a worker charge — exactly as on restart (missingRecheck).
          const events = journal.read(), subject = gateSubject.commit;
          const claimedAt = events.map((e) => e.taskId === t.id && e.event === INTERRUPTED_RECHECK_EVENT).lastIndexOf(true);
          const witnessed = candidateTestEvidence(events);
          if (!events.slice(claimedAt + 1).some((e) => e.taskId === t.id && e.event === "gate-result" && e.data.commit === subject && executedFullTest(e.data, witnessed))) {
            results = [missingRecheck("test"), ...results.filter((g) => g.gate !== "test")];
          }
        }
        if (reservedRetry && !candidateControl) {
          // Row 337 (D-2181 D2): the same post-reservation check the live retry makes — only an EXECUTED
          // full result consumes this reservation; a refusal that ran no test is the missing-result park.
          const after = interruptedAccounting(gateSubject.commit);
          if (after.state.kind !== "consumed") {
            await park(t, interruptedParkReason(after, false), "infra", gateAuthor, rs?.attempts ?? 0,
              startMs, gateFails, consults, tokens, metered, retryMode, interruptedParkDetails(after));
            return;
          }
        }
        const recordRecheck = (measured: GateResult[]) => {
          if (pendingDaemonApprovalActions(journal.read()).get(t.id)?.authority === "battery") {
            journal.append("recheck-battery", t.id, {
              commit: subject.commit, gates: resumedTask.gates, pass: measured.every(gateSatisfied),
            });
          }
        };
        // A green candidate battery is recorded once its own full test has run.
        if (!candidateProof || !results.every(gateSatisfied)) recordRecheck(results);
        const approvedCommits = await commitsAheadOf(taskBase, wt);
        const persistGateEvidence = () => {
          checkNodeRuntimes();
          graph = addEvidence(graph, t.id, { commits: approvedCommits, gateResults: results });
          saveProjection(graph);
        };
        const n = rs?.attempts ?? 0;
        const settled = await settleResults(results, {
          wt, taskBase, taskBranch, gated, ...subject, outsideScopeForced, fundedRefresh, candidateControl, enterCandidateTest: reserveAtTest,
          observeCandidate: recordRecheck, recheckCandidate: recheck,
          author: gateAuthor, attempts: n, infraReason: (g) => `${g.gate}: ${g.details}`,
          reobserve: { attempt: n, replayed: persisted !== undefined }, firstAttemptOk: false, metering: {},
          ...(recheck || reservedRetry || persisted || fundedRefresh ? {} : { retest: retestInterrupted(resumedTask, resumedCtx) }),
          ...(singleExecution ? { singleExecution: true as const } : {}),
          // OBS-547: disposition FIRST, and through the same helper the ordinary attempt path uses. A
          // crash between a journaled scope red and its classification must not turn a predicted red
          // into a charged one just because a resume is what observed it.
          // rs.attempts COUNTS the interrupted dispatch this replay is judging; the chargeable
          // attempts behind it are one fewer. Passing the count itself would number the same dispatch
          // one higher here than on the ordinary path and bill an attempt the fresh path forgives.
          // UNLESS an earlier resume already journaled the classification and died before its park:
          // replayResumeState() has then ALREADY taken that dispatch back, so subtracting again would
          // erase an EARLIER chargeable attempt and attribute the park to the assignment the rewind
          // restored. Ask the journal which state this is, and take the classified dispatch's own
          // assignment back with it.
          disposition: () => {
            const classified = journal.classifiedDispatch(t.id);
            return { author: classified?.assignment ?? gateAuthor, attempt: classified ? n : Math.max(0, n - 1) };
          },
        });
        if (settled.kind === "red") {
          results = settled.results; // row 337: a reserved retry's evidence, never the interrupted red it replaced
          checkNodeRuntimes();
          gateFails++;
          // Observed green gates are only measurements. If the resumed suffix is red, preserve that
          // result in the journal and return to the ordinary attempt/consult ladder. A post-waive
          // worker red may buy that same bounded repair; review reds still require the operator.
          const postWaive = satisfiedGate !== undefined && !recheck;
          const failing = results.filter(gateFailed);
          // Row 413 (D-2187 add.69): a recheck whose decision recorded onRed park holds for the operator —
          // it parks gate-fail on its FIRST red gate in declaration order, with no task-dispatch,
          // repair-attempt or repair-dispatch row; an unrecorded onRed (older journals) stays the base repair.
          // D-2187 add.151: asked of the journal fold, so a resumed battery or regate takes this same branch.
          const parkOn = recheckParkInForce(journal.read(), t.id) ? firstRedGate(failing) : undefined;
          if (parkOn) {
            persistGateEvidence();
            await park(t, gateFailApprovalReason(t.id, `recheck red on ${parkOn}`, parkOn === "review"), "gate-fail", gateAuthor,
              rs?.attempts ?? 0, startMs, gateFails, consults, tokens, metered, retryMode, { firstRedGate: parkOn });
            return;
          }
          const round = postWaive && failing.every((g) => g.gate === "test") ? latestGateRound(t) : undefined;
          if (round && certifiedOutsideScope(t, round, { ...subject, gated, attempt: gateSubject.attempt })) {
            const { reason, repairHint, unattributedFiles } = outsideScopePark(t, gateSubject.commit, round, subject);
            persistGateEvidence();
            await park(t, reason, "gate-fail", gateAuthor, rs?.attempts ?? 0,
              startMs, gateFails, consults, tokens, metered, retryMode, { repairHint, unattributedFiles });
            return;
          }
          if (!postWaive || !failing.some((g) => g.gate === "review")) {
            // OBS-1055: a recheck red funds a repair of the pin's own work. A pinned task's repair sits
            // on the pin (OBS-1034's exemption keeps the tried list from excluding it); a pin the fleet
            // cannot seat parks naming the pin — never the ladder.
            const pin = recheck ? t.routingHints?.pin : undefined;
            if (pin) {
              const seat = channels.find((c) => c.adapter === pin.via && c.model === pin.model && !demotedChannels.has(channelKey(c)) && !isSuspect(c));
              if (!seat) {
                const reason = `recheck red: pinned ${pin.via}:${pin.model} is unavailable to host the repair — refusing the ladder`;
                await park(t, reason, "gate-fail", gateAuthor,
                  rs?.attempts ?? 0, startMs, gateFails, consults, tokens, metered, retryMode,
                  { firstRedGate: firstRedGate(failing), refusingRepair: true });
                return;
              }
              assignment = seatAssignment(seat);
            }
            // Carry completeness was verified before this replay battery. Apply the ordinary
            // repair bounds here too; a restored red must fund the same findings-bearing dispatch.
            // Funding is durable intent only: repairReachSinceApproval charges it after launch
            // reaches a funded gate, and a restart before launch must not duplicate that intent.
            const battery = repairBatteryFor(failing);
            const landed = await commitsAheadOf(taskBase, wt);
            const events = journal.read();
            const drawn = repairsSinceApproval(events, t.id);
            const repeated = failing.some((g) => isDeterministicFailure(g)
              && countGateFailures(events, t.id, g.gate, normalizeGateFailure(g.details)) >= GATE_FINGERPRINT_CAP);
            if (narrowRepairBattery(battery) && landed.length > 0 && drawn < MAX_REPAIRS
                && (rs?.attempts ?? 0) < MAX_ATTEMPTS && !repeated
                && pendingRepairFunding(events, t.id) === undefined) {
              const source = pin ? assignment : gateAuthor;
              const routed = await chooseRepairRoute(source, wt, taskBase, gated);
              if (!("assignment" in routed)) {
                await park(t, routed.reason, "gate-fail", source, rs?.attempts ?? 0,
                  startMs, gateFails, consults, tokens, metered, retryMode,
                  { firstRedGate: firstRedGate(failing), refusingRepair: true });
                return;
              }
              const fromRecheck = recheck || recheckRepairRound(events, t.id) !== undefined;
              const fundingApproval = fromRecheck
                ? effectiveEvents(events).reverse().find((row) => row.taskId === t.id && row.event === "task-approved")
                : undefined;
              journal.append("repair-attempt", t.id, {
                sourceAuthor: source,
                ...(fundingApproval?.data.release === RECHECK_RELEASE
                  ? { recheckApprovalLine: physicalLine(events, events.indexOf(fundingApproval)) } : {}),
                repair: repairReachSinceApproval(events, t.id).length + 1, charge: drawn + 1, of: MAX_REPAIRS,
                gates: failing.map((g) => g.gate), commits: landed.length,
                contract: repairContractFor(battery),
                findings: withCarriedEvidence(repairFindingsBrief(results, journal.dir)),
                ...fundedReviewClosure(events, t.id, failing),
              });
              if (!fromRecheck) persistGateEvidence();
              break gateLoop;
            }
            if (!postWaive) {
              if (!capRepairFunding(events, t.id, subject.commit)) persistGateEvidence();
              break gateLoop;
            }
          }
          persistGateEvidence();
          await park(t, gateFailApprovalReason(t.id, "post-approval gate failed", results.some((g) => g.gate === "review" && gateFailed(g))), "gate-fail", gateAuthor, rs?.attempts ?? 0,
            startMs, gateFails, consults, tokens, metered, retryMode);
          return;
        }

        if (settled.kind !== "parked" || !settled.refusedRepair) persistGateEvidence();
        if (settled.kind === "regate") continue gateLoop;
        if (settled.kind === "parked") return;
        if (settled.kind === "conflict") {
          await park(t, `merge conflict after ${resumeReason}: ${settled.conflict ?? "unknown conflict"}`,
            "merge-conflict", gateAuthor, rs?.attempts ?? 0, startMs, gateFails, consults, tokens, metered, retryMode);
          return;
        }
        await reconcile({ spareLiveLlm: true });
        return;
      }
    }

    // Phase 46 (RES-01): start at the replayed attempt count; a replayed count ≥ MAX_ATTEMPTS parks via
    // the existing attempt-cap check below with zero new code. Fresh path: rs is undefined ⇒ 0.
    // v1.24 OBS-18: after task-approved{release:attempt-cap}, replay zeros attempts so this loop
    // starts at 0 (fresh budget) instead of re-parking at the cap in the same tick.
    let providerDeathRequeues = 0;
    let providerDeathAttempt = -1;
    // A completed attempt may keep its pane for gate-failure context, but once another worker is
    // funded that context is superseded and — more importantly — must not remain a second writer on
    // the same worktree. The next loop iteration retires it before reading/recreating the tree.
    let supersededWorkerSlot: Slot | undefined;
    const firstAttempt = rs?.attempts ?? 0;
    attempts: for (let attempt = firstAttempt; ; attempt++) {
      // Funding belongs to the next attempt. Later automatic repairs retain ordinary red reuse.
      const explicitlyFundedAttempt = fundedRerun && attempt === (rs?.attempts ?? 0);
      fatalStop.signal.throwIfAborted();
      executionSignal()?.throwIfAborted();
      if (attempt !== providerDeathAttempt) {
        providerDeathRequeues = 0;
        providerDeathAttempt = attempt;
      }
      // v1.13 (VIS-09 safety): one FRESH nonce per attempt — see the run-scope comment above. A retained
      // prior-attempt trailer (herdr scrollback / subprocess buffer) must never satisfy this attempt.
      const nonce = randomBytes(4).toString("hex");
      const exitMarkerCmd = `printf '\\nTICKMARKR_''EXIT_${nonce}:%s\\n' $?`;
      const exitRe = new RegExp(`TICKMARKR_EXIT_${nonce}:(\\d+)`);
      // Replaying an interrupted dispatch can reach the attempt cap after its repair was funded.
      if (attempt >= MAX_ATTEMPTS && !(capRepairOwed && attempt === firstAttempt)) {
        await park(t, `attempt cap (${MAX_ATTEMPTS}) reached`, "attempt-cap", assignment, attempt, startMs, gateFails, consults, tokens, metered, retryMode);
        return;
      }
      const repairRouting = repairRoutingState(journal.read());
      if (!repairRouting.pending && isSuspect(assignment)) { // resume had no eligible replacement
        await park(t, suspectExhaustion(), "reroute-exhausted", assignment, attempt, startMs, gateFails, consults, tokens, metered, retryMode);
        return;
      }
      if (supersededWorkerSlot && !keepForever) {
        const prior = supersededWorkerSlot;
        supersededWorkerSlot = undefined;
        const idx = keptSlots.indexOf(prior);
        if (idx >= 0) keptSlots.splice(idx, 1);
        try {
          await closeSlot(prior);
        } catch (error) {
          await park(
            t,
            `superseded worker could not be swept before dispatch: ${error instanceof Error ? error.message : String(error)}`,
            "stall", assignment, attempt, startMs, gateFails, consults, tokens, metered, retryMode,
          );
          return;
        }
      }
      // OBS-419: read the approval-carried ceiling at the funding boundary, after every escalation
      // decision but before the sole task-dispatch below. Both interactive and headless worker-launch
      // branches are dominated by this check, so no route can fund another worker without consulting it.
      // reviewRoundsSinceApproval resets the DRAWN count at approval; the ceiling on that same approval
      // survives the reset and governs only those further rounds. Absence preserves the module default.
      const reviewRoundEvents = journal.read();
      const reviewRoundCap = approvedReviewRoundCeiling(reviewRoundEvents, t.id) ?? REVIEW_ROUND_CAP;
      if (attempt > 0 && reviewRoundsSinceApproval(reviewRoundEvents, t.id, decisiveReviewRounds) >= reviewRoundCap) {
        const findings = openBlockingReviewFindings(reviewRoundEvents, t.id);
        const reviewCapGuidance = [
          "Open review findings",
          ...(findings.length ? findings.map(renderStructuredReviewFinding) : ["None recorded."]),
          "Treat this task as a spec defect to split.",
        ].join("\n");
        await park(t, gateFailApprovalReason(t.id, `review round cap (${reviewRoundCap}) reached this engagement`, true),
          "gate-fail", assignment, attempt, startMs, gateFails, consults, tokens, metered, retryMode, { reviewCapGuidance });
        return;
      }
      // OBS-57: a demoted channel must not be re-dispatched on consult retry or provider requeue.
      if (!repairRouting.pending && demotedChannels.has(channelKey(assignment))) {
        // OBS-1187: a pooled task recycles a live pool member (OBS-202) before it may park naming the pool;
        // it never keeps a demoted seat and never leaves the pool.
        const pooled = taskPool(t, cfg) !== undefined;
        const next = nextEligible(tried) ?? (pooled ? nextEligible(recycleExcluded()) : null);
        if (next) {
          assignment = next;
          const k = channelKey(next);
          if (!tried.includes(k)) tried.push(k);
        } else if (pooled) {
          await park(t, `${channelKey(assignment)} is demoted (verified dead) and no live pool member remains${poolExhaustion(t, cfg)}`,
            "reroute-exhausted", assignment, attempt, startMs, gateFails, consults, tokens, metered, retryMode);
          return;
        }
      }
      // v1.29: consume the prior gate-failed session once. Same channel + known under-threshold context
      // + adapter capability resumes; every other path is today's fresh dispatch.
      // v1.53 T3: an adapter with no context surface at all (kimi, KIMI-03) may declare
      // resumeUnknownContext to loosen ONLY the contextTokens-known requirement — a KNOWN
      // over-threshold context still forces fresh, and the escalation ladder bounds the chain.
      const priorSession = retrySession;
      retrySession = undefined;
      const journaledSoFar = journal.read(); // read BEFORE this dispatch's own event lands
      const reroute = pendingConsultReroute(journaledSoFar, t.id);
      const rerouteBan = reroute?.data.bannedChannel;
      const consultRecycled = reroute && journaledSoFar.slice(journaledSoFar.indexOf(reroute) + 1)
        .some((e) => e.taskId === t.id && e.event === "reroute-unavailable" && e.data.channel === channelKey(assignment));
      if (!repairRouting.pending && typeof rerouteBan === "string" && !consultRecycled
          && channelExclusion(channels, new Set([rerouteBan]))(assignment)) {
        const next = failover("consult-reroute");
        if (!next) {
          await park(t, `consult reroute still excludes ${rerouteBan} and no untried channel is left${poolExhaustion(t, cfg)}`,
            "reroute-exhausted", assignment, attempt, startMs, gateFails, consults, tokens, metered, retryMode);
          return;
        }
        assignment = next;
        if (!tried.includes(channelKey(next))) tried.push(channelKey(next));
      }
      // v1.85 T3: the fingerprint cap banned an IDENTICAL retry — this task+gate already produced the
      // same failure bytes twice, so re-running the same channel on the same brief is a paid
      // re-measurement of an answer the journal already holds. Enforced HERE, at the one seam every
      // re-dispatch passes through, and NOT at the consult verdict that set it: a terminal verdict
      // falling through to the cap's own `retry` rung, a review-fix round and the ladder itself all
      // reach a dispatch without ever consulting again, and worker-launch below would then expire a
      // ban nothing had honoured. Bound to the channel the cap fired on, so a move that already went
      // elsewhere is not refused for a ban that was never about it; with no untried channel left the
      // task parks naming the ban rather than buying a third round.
      const banned = activeRetryBan(journaledSoFar, t.id, channelKey(assignment));
      if (banned && !repairRouting.pending) {
        const next = failover("escalate");
        journal.append("retry-same-banned", t.id, {
          gate: banned, from: channelKey(assignment), to: next ? channelKey(next) : null,
        });
        if (!next) {
          await park(t, gateFailApprovalReason(t.id, `identical ${banned} failure twice this engagement — an identical retry is banned and no untried channel is left${poolExhaustion(t, cfg)}`),
            "gate-fail", assignment, attempt, startMs, gateFails, consults, tokens, metered, retryMode);
          return;
        }
        assignment = next;
        if (!tried.includes(channelKey(next))) tried.push(channelKey(next));
      }
      const retryAdapter = adapters.find((a) => a.id === assignment.adapter);
      // v1.85 T3: a repair attempt is dispatched FRESH by construction — the whole point is that the
      // brief, not a surviving session, carries the findings and the diff. It therefore outranks the
      // session-resume choice, and the mode is journaled so the ledger can price repairs against
      // fresh re-dispatches. Read from the JOURNAL, before this dispatch's own event lands: a run that
      // stopped between funding the repair and sending it resumes still carrying the findings.
      const upheldRepair = repairRouting.brief;
      const reproducerQuotes = journaledSoFar.flatMap((row) => row.taskId === t.id && row.event === "gate-result"
        && row.data.gate === "review" && Array.isArray(row.data.reproducers)
        ? row.data.reproducers.flatMap((entry) => entry && typeof entry.fingerprint === "string" && typeof entry.text === "string"
          ? [`Reproducer for \`${entry.fingerprint}\`:\n${entry.text}`] : []) : []);
      const operatorContext = approvalReviewContext(journaledSoFar, t);
      let repairFindings = repairRouting.funding?.findings
        ?? (upheldRepair ? `review: ${upheldRepair.details}` : undefined);
      // OBS-254, one layer below the upheld brief: the ordinary gate-fail brief was loop-local, so any
      // path that rebuilt this task's state (a resume, `--retry-failed`, a fresh daemon) dispatched a
      // retry that had forgotten why it was retrying. Re-derived from the journal here, at prompt-build
      // time, and MERGED rather than substituted — a retry never discards what the journal already
      // holds. Row-wise, because the live brief may already quote one of them (a delivery-readiness
      // failure the loop just wrote) and repeating it helps no worker.
      const journaledRows = journaledFailureBrief(journaledSoFar, t.id, (gate, details, evidence, oracles) =>
        // A repair funded by an older release quotes the failure whole: said the same way here, it is said once.
        repairRouting.funding?.findings.includes(details) ? undefined : gateFailure(gate, details, evidence, journal.dir, oracles), t).filter((row) => !feedback.includes(row));
      if (journaledRows.length > 0) {
        const brief = journaledRows.join("\n\n");
        feedback = feedback ? `${brief}\n\n${feedback}` : brief;
      }
      // T6: both carries above are ATTEMPT-scoped — the funded repair is spent at the next
      // worker-launch (and budgeted at two), and the journaled brief is reset there too, so it hands
      // this dispatch only the LAST attempt's bytes. An unresolved review finding is a property of the
      // TASK: the moment one attempt fails for an unrelated reason — a red build, a refused tree, or a
      // death that journals no gate row at all — the finding is in neither carry and the next worker
      // re-derives the task from the spec and lands on the same gap the reviewer already anchored.
      // Re-derived from the journal on EVERY dispatch and retired only by a review that passes on this
      // task (journal.ts `outstandingReviewFindings`). Appended row-wise, because this round's own
      // feedback or a repair brief may already quote a finding and repeating it helps no worker.
      const outstandingFindings = outstandingReviewFindings(journaledSoFar, t.id);
      // T2: the two are different facts about the work and no one heading is true of both. A finding
      // the reviewer DEFERRED was accepted with a rationale by a review that did not block on it; a
      // blocking one is still waiting for a review to pass. Filing the deferral under the blocking
      // heading tells the next worker a passing review is owed on a concern that already drew one —
      // the exact falsehood this carry exists to remove, restated in the brief that carries it.
      //
      // The de-dup below is BLOCKING-ONLY on purpose. A review round's raw bytes quote every finding
      // it recorded, deferrals included, and those bytes ride into the very next dispatch under the
      // repair brief's failing-findings heading — so on the ordinary immediate retry the
      // deferral is already stated, and stated AS BLOCKING. Suppressing its heading there because it
      // is "already quoted" leaves exactly the falsehood. A quoted BLOCKING finding is quoted
      // truthfully, so that one still de-dups; a deferral is instead CUT from the raw bytes and
      // restated once, under the only heading true of it.
      const deferredRows = outstandingFindings.filter(isDeferredFinding);
      const withoutDeferrals = (text: string) => editFindingsProse(text, reproducerQuotes, (prose) => deferredRows.reduce(
        (brief, finding) => brief.replaceAll(renderStructuredReviewFinding(finding), ""),
        prose,
      ).replace(/\n{3,}/g, "\n\n").trim());
      feedback = withoutDeferrals(feedback);
      if (repairFindings !== undefined) repairFindings = withoutDeferrals(repairFindings);
      const briefs: Array<[string, StructuredFinding[]]> = [
        [OUTSTANDING_FINDINGS_HEADING, outstandingFindings.filter((f) => !isDeferredFinding(f) && !feedback.includes(f.note))],
        [DEFERRED_FINDINGS_HEADING, deferredRows],
      ];
      for (const [heading, rows] of briefs) {
        if (rows.length === 0) continue;
        const brief = [heading, ...rows.map((f) => {
          const rationale = f.rationale === undefined
            ? ""
            : `\n  Rationale: ${f.rationale}`;
          return `- ${f.path}: ${f.note}${rationale}`;
        })].join("\n");
        feedback = feedback ? `${feedback}\n\n${brief}` : brief;
      }
      const carriedConsultGuidance = outstandingConsultGuidance(journaledSoFar, t.id);
      if (carriedConsultGuidance) {
        const consultBrief = renderRetryGuidance({ ...carriedConsultGuidance, notes: "" });
        if (consultBrief && !feedback.includes(consultBrief)) {
          feedback = feedback ? `${feedback}\n\n${consultBrief}` : consultBrief;
        }
      }
      const scopeApproval = workerRoutingEvents(effectiveEvents(journaledSoFar), t.id).reverse()
        .find((e) => e.event === "task-approved" || e.event === "task-dispatch");
      retryMode = scopeApproval?.data.release === "scope-request" ? "fresh" : repairFindings
        ? "repair"
        : priorSession
        && priorSession.channel === channelKey(assignment)
        && (priorSession.contextTokens !== undefined
          ? priorSession.contextTokens < cfg.contextWarnTokens
          : retryAdapter?.resumeUnknownContext === true)
        && retryAdapter?.resumeCommand
        ? "resume"
        : "fresh";
      // v1.23 T3: over-threshold context still forces fresh at the retry boundary; never interrupt a
      // running attempt. Unknown/below emits no reset event.
      if (attempt > 0 && lastContextTokens !== undefined && lastContextTokens >= cfg.contextWarnTokens) {
        journal.append("session-reset", t.id, {
          tokens: lastContextTokens,
          threshold: cfg.contextWarnTokens,
          attempt, // the fresh attempt about to dispatch
        });
      }
      lastContextTokens = undefined;
      const taskBase = published; // deps are merged → visible to this task (E, never the ref as it stands)
      const taskBranch = `${branch}--${t.id}`;
      const priorWt = worktreePath(repoRoot, taskBranch);
      const recreating = existsSync(priorWt);
      const work = await readTaskWork(taskBase, priorWt, journaledSoFar, repairRouting.pending);
      if (work.error) {
        await park(t, work.error, "infra", assignment, attempt, startMs, gateFails, consults, tokens, metered, retryMode);
        return;
      }
      // A dirt refusal leaves refused bytes at their ref. Otherwise inspect the same preserved
      // snapshot the recreation will carry, including a snapshot from a just-reaped worker.
      const dirtRefusal = workerRoutingEvents(journaledSoFar, t.id).reverse()
        .find((e) => e.event === "gate-result" || e.event === "task-dispatch")?.data.dirtyWorktree === true;
      const preserved = recreating ? reapedWorktreeRef : dirtRefusal ? undefined : work.snapshot;
      // A pending repair is routed against the parked subject as it stands, read-only, before the
      // projection, worktree recreation, carry, work-loss or cancellation can touch it. A refusal leaves
      // the parked branch, its carried commits and every carried author intact for a later decision.
      let repairProvenance: string | undefined;
      if (repairRouting.pending) {
        const { source, uphold, capGate, reviewRed } = repairRouting;
        const routed = await chooseRepairRoute(source, repoRoot, taskBase, preserved ?? work.head ?? taskBase, uphold !== undefined, "dispatch");
        if (!("assignment" in routed)) {
          const reason = source ? routed.reason : `${routed.reason} (missing task-dispatch assignment)`;
          await park(t, reason, capGate ? "diff-cap" : uphold || reviewRed ? "gate-fail" : "infra",
            source ?? null, uphold ? journal.replayResumeState().get(t.id)?.attempts ?? 0 : attempt, startMs, gateFails, consults, tokens, metered, retryMode,
            capGate ? { failedGate: capGate } : {});
          return;
        }
        assignment = routed.assignment;
        repairProvenance = routed.reason;
        if (!tried.includes(channelKey(assignment))) tried.push(channelKey(assignment));
        vendorEscalated.delete(channelKey(assignment));
      }
      // A branch-only recovery needs its ref before recreation, once admission succeeds.
      if (work.pinTip) {
        try { await work.pinTip(); }
        catch (error) {
          await park(t, `cannot preserve task branch ${taskBranch}: ${String(error)}`, "infra", assignment,
            attempt, startMs, gateFails, consults, tokens, metered, retryMode);
          return;
        }
      }
      // Queue row 391: before the dispatch row, so a wait for an earlier worker costs the task no attempt.
      try { await requireWorkersEnded(journal.dir, t.id); }
      catch (error) {
        await park(t, parkApprovalReason(t.id, (error as Error).message, { kind: "infra", failedGate: undefined, tombstone: false }), "infra", assignment,
          attempt, startMs, gateFails, consults, tokens, metered, retryMode);
        return;
      }
      // Projection can block or terminate the run before this attempt is dispatched.
      await trackedDriver.project?.(t.id, "in-progress");
      hostSignal().throwIfAborted();
      // T6: a dispatch that carries an outstanding finding says so, and names it. Without this the
      // ledger cannot tell a carried dispatch from an amnesiac one — the exact question a run that
      // spends two frontier attempts re-deriving a known defect has to be able to answer afterwards.
      const workerDispatchOrdinal = nextWorkerDispatchOrdinal++;
      vendorEscalated.delete(channelKey(assignment)); // dispatched now: from here on it IS tried
      const recordDispatch = () => {
        fatalStop.signal.throwIfAborted();
        checkNodeRuntimes();
        journal.append("task-dispatch", t.id, {
          base: taskBase,
          ...(scopeApproval?.data.release === "scope-request" ? { files: t.files, graphDefinitionHash: graphDefinitionHash(graph) } : {}),
          assignment, attempt, workerDispatchOrdinal, slots, provenance: dispatchProvenance([
            repairProvenance ?? (channelKey(assignment) === channelKey(r.assignment) ? r.provenance
              : t.routingHints?.pin ? `pin ${t.routingHints.pin.via}:${t.routingHints.pin.model} not re-tried` : "ladder assignment"),
            `dispatch ${channelKey(assignment)}`, climbProvenance,
          ].filter(Boolean).join(" · ")), retryMode,
          routingHints: t.routingHints ?? {},
          excludedChannels: [...new Set([...demotedChannels, ...tried, ...climbSkips])]
            .filter((key) => key !== channelKey(assignment)).sort(),
          exclusionReasons: Object.fromEntries([...new Set([...demotedChannels, ...tried, ...climbSkips])]
            .filter((key) => key !== channelKey(assignment))
            .map((key) => [key, demotedChannels.has(key) ? "demoted"
              : vendorEscalated.get(key) ?? (tried.includes(key) ? "already tried" : "tier climb skipped")])),
          ...(outstandingFindings.length > 0 ? { carriedFindings: outstandingFindings } : {}),
          ...(carriedConsultGuidance ? { carriedConsultGuidance } : {}),
        });
        journal.phaseStart(t.id, "worker", { attempt, assignment });
        // Publish running only after the journal can account for it.
        if (!scopeGrant) {
          graph = setStatus(graph, t.id, "running");
          saveProjection(graph);
        }
      };
      // Repairs record their dispatch after the carry and route have been verified.
      if (!repairRouting.pending) recordDispatch();

      taskBases.set(t.id, taskBase);
      // Queue row 240 (D-2138): read a missing checkout like a present one: its recorded removal first,
      // with its preserved snapshot carried as a reaped worker's is; else a task branch proven by its
      // journaled dispatch base or the run-start base; else nothing. Never reset a branch holding commits unproven.
      reapedWorktreeRef = undefined;
      const commitsToCarry = [...work.commits];
      if (preserved) commitsToCarry.push(preserved);
      const wt = await recreateTaskWorktree(taskBranch, taskBase, priorWt);
      gateWorktree = wt;
      // OBS-58: quota-failover and every retry recreate the task worktree from the integration tip —
      // cherry-pick prior attempts' landed commits forward so a failover dispatch cannot silently
      // orphan work a consult already verified as landed.
      const { carried: carriedCommits, accounted: accountedCommits } = commitsToCarry.length > 0
        ? await cherryPickCommits(wt, commitsToCarry, keepTestHead(journaledSoFar)) : { carried: [], accounted: [] };
      const recreation = recreating || work.rebuiltFrom ? {
        ...(work.rebuiltFrom ? { rebuiltFrom: work.rebuiltFrom } : {}),
        attempted: commitsToCarry, carried: carriedCommits, ...(accountedCommits.length > 0 ? { accounted: accountedCommits } : {}),
      } : undefined;
      if (recreation && !repairRouting.pending) journal.append("worktree-recreation", t.id, recreation);
      // T2 review (material): harvest eligibility is "does this WORKTREE carry unverified work",
      // measured against taskBase — the same base the fast-kill's delta probe and the gates
      // themselves use. It was measured against this attempt's post-carry HEAD, which excluded
      // every commit cherry-picked forward: attempt 0 commits and walls, attempt 1 receives that
      // commit and goes silent, and the silent retry — whose worktree already held the whole
      // deliverable — was NOT harvested, took the stall consult, and could be redispatched to
      // re-produce it. The routing branches that "starting HEAD" was protecting no longer need it:
      // quota, dead-channel and provider-death all classify the PRE-HARVEST outcome below and fire
      // BEFORE the synthesis, so carried-only work reaches gates without bypassing any failover.
      const priorNamed = [...new Set([...commitsToCarry, ...carriedCommits])];
      const presentCommits = new Set([...carriedCommits, ...accountedCommits]);
      for (const h of commitsToCarry) {
        if (!presentCommits.has(h) && (await shGit(`git merge-base --is-ancestor ${shq(h)} HEAD`, wt)).code === 0) {
          presentCommits.add(h);
        }
      }
      // OBS-212: losing carried work is WORK DESTRUCTION, never an ordinary continue. Every commit in
      // commitsToCarry is one a prior attempt landed and the gates verified. If a commit is neither
      // cherry-picked nor already an ancestor of the new base, dispatching a worker onto this tree
      // silently makes it re-buy verified work — the failure this cherry-pick exists to prevent
      // (OBS-58, comment above) happening silently inside the mechanism itself. Measured on
      // run-20260728-110135: T2 carried 0 of 17 at 17:07 and T1 carried 0 of 15 at 21:37, twenty
      // minutes after T2's merge advanced the integration tip. Nothing failed and nothing parked;
      // the run simply re-paid for the work. Fail closed instead — a visible park beats a silent loss.
      // On the DISPATCH path a drop is not always a defect: a human can re-pend a task with new
      // intent, and the superseded commit then SHOULD be left behind (pinned by the worktree-cleanup
      // resume test, where T1 and T2 both write shared.txt and the loser is re-scripted). We cannot
      // tell supersession from destruction here, so this path stays loud rather than fail-closed —
      // the harm that cost this run ~9 hours was the SILENCE, not the drop. The merge path, where a
      // drop is never legitimate, does fail closed (see the satisfied-gate site above).
      const lostCommits = commitsToCarry.filter((h) => !presentCommits.has(h));
      if (lostCommits.length > 0) {
        journal.append("work-loss", t.id, {
          site: "dispatch", base: taskBase, attempted: commitsToCarry, carried: carriedCommits, lost: lostCommits,
        });
        await driver.notify(
          `tickmarkr ${runId}: ${t.id} lost ${lostCommits.length} of ${commitsToCarry.length} landed commit(s) recreating its worktree — it will re-do that work`,
          { tier: "attention" });
      }
      // v1.85 T3: "fully carried commits" is a repair PRECONDITION, and it is re-validated here —
      // the eligibility test ran one attempt ago, but the carry that decides it happens above, on
      // this dispatch. A tree that lost part of the prior attempt's work cannot be repaired: a
      // fix-only contract ("do NOT re-implement that work") over a diff whose implementation is
      // missing would have the worker patch an incomplete tree and forbid it from rebuilding the
      // rest. The fresh ladder owns this dispatch instead. `retryMode` is corrected before
      // worker-launch records it, so the ledger's launch event names what the worker actually got.
      let dispatchFeedback = feedback;
      if (repairFindings !== undefined && lostCommits.length > 0) {
        journal.append("repair-cancelled", t.id, { reason: "carry incomplete", attempted: commitsToCarry, lost: lostCommits });
        // Capture the instruction for the dispatch that enacts the uphold before
        // retiring it from the feedback carried into later dispatches.
        if (repairRouting.uphold && !dispatchFeedback.includes(upholdInstruction)) {
          dispatchFeedback = `${upholdInstruction}\n${dispatchFeedback}`;
        }
        feedback = feedback.replace(`${upholdInstruction}\n`, "");
        if (!repairRouting.uphold) dispatchFeedback = feedback;
        repairFindings = undefined;
        retryMode = "fresh";
      }
      if (upheldRepair) {
        const landed = await commitsAheadOf(taskBase, wt);
        if (repairFindings !== undefined && landed.length > 0) {
          const events = journal.read();
          const approval = upheldRepair.row;
          const verdict = upheldVerdictIndex(events, approval);
          journal.append("repair-attempt", t.id, {
            repair: repairReachSinceApproval(events, t.id).length + 1,
            charge: repairsSinceApproval(events, t.id) + 1, of: MAX_REPAIRS,
            gates: ["review"], commits: landed.length, contract: "class",
            sourceAuthor: repairRouting.source, uphold: true, upholdApprovalLine: upheldRepair.line,
            findings: `review: ${upheldRepair.details}`,
            reviewClosure: verdict === undefined ? missingReviewClosure : reviewClosureForVerdict(events, verdict),
          });
          retryMode = "repair";
        } else {
          repairFindings = undefined;
          retryMode = "fresh";
        }
      }
      if (repairRouting.pending) {
        recordDispatch();
        // Record the restore with the admitted dispatch when this engagement is applying an uphold.
        if (restoringRepair.uphold && repairRouting.uphold) recordResumeRestore();
        // The carry is the new dispatch's input for the authorship fold.
        if (recreation) journal.append("worktree-recreation", t.id, recreation);
      }
      // The task's committed diff as the caps count it, from the worktree the worker will open. Advice for the worker:
      // the gates measure it again, so a failed read leaves it out.
      // The judge counts every changed file, the review only the declared ones, and a review that answers an earlier one
      // counts what changed since that one again. The larger of the two is what the worker has to stay under.
      const judged = t.acceptance.some(isJudge) && (!t.gates || t.gates.includes("acceptance"));
      const reviewed = !t.gates || t.gates.includes("review");
      const answered = activeReviewClosure(journaledSoFar, t.id, true);
      const reReview = answered && "reviewedCommit" in answered ? answered.reviewedCommit : undefined;
      const taskDiffBytes = async (): Promise<Pick<TaskDiffMeasurement, "logicBytes" | "captureBytes"> | undefined> => {
        const globs = gateConfig.gates.dataFixtures;
        try {
          const reviewedCommit = await readReviewedDiffCommit(wt, reReview);
          const forJudge = judged ? await fetchTaskDiff(wt, taskBase, [], "HEAD", { globs, reviewedCommit, includeIncremental: false }) : undefined;
          const forReview = reviewed || !judged ? await fetchTaskDiff(wt, taskBase, t.files, "HEAD", { globs, reviewedCommit }) : undefined;
          const again = forReview?.incremental;
          return {
            logicBytes: Math.max(forJudge?.logicBytes ?? 0, (forReview?.logicBytes ?? 0) + (again?.logicBytes ?? 0)),
            captureBytes: Math.max(forJudge?.captureBytes ?? 0, (forReview?.captureBytes ?? 0) + (globs?.length ? 0 : again?.captureBytes ?? 0)),
          };
        } catch { return undefined; }
      };
      // v1.85 T3: a repair dispatch replaces the bare gate-fail brief with a repair contract that carries the
      // findings and names the work already in this worktree. The measured loss it removes: 62 of 68 re-dispatches
      // were fresh, each re-buying ~20m of onboarding to rediscover work and a finding the journal already held.
      // The work is listed HERE, from the worktree the worker will actually open, after the carry — and only
      // listed: quoting it made 56-93 % of the largest prompts, and the worker has it on disk.
      // The repair contract belongs to this dispatch. A later retry rebuilds it
      // from funding still in force, while ordinary gate feedback remains available.
      if (repairFindings) {
        const numstat = await shGit(`git -c core.quotePath=false diff --numstat --no-renames ${shq(taskBase)}..HEAD`, wt);
        const work = committedWork(numstat.stdout, taskBase);
        // Use the row that supplied this brief, including after a refund or withdrawal.
        const contract = repairRouting.uphold || repairRouting.funding?.row.data.contract === "class" ? "class" : "instance";
        const repeated = reraisedReviewChains(journaledSoFar, t.id).filter((chain) => chain.reraises >= 1);
        const rulings = standingRulings(journaledSoFar, t.id, t);
        // journaledFailureBrief still supplies these rows for ordinary dispatches. Move them into
        // the repair's leading block, including a ruling with embedded newlines, exactly once.
        const withoutRulings = (text: string) => editFindingsProse(text, reproducerQuotes, (prose) => rulings.reduce(
          (brief, ruling) => brief.replace(new RegExp(`^approval: ${ruling.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "gm"), ""), prose,
        ).replace(/\n{3,}/g, "\n\n").trim());
        const brief = repairBrief(withoutRulings(repairFindings), work, contract, rulings, repeated);
        // anything the live brief holds beyond the journaled findings (a consult's guidance) is kept:
        // a repair adds the diff and its contract, it never subtracts what was already known.
        // OBS-1195: a resumed upheld repair re-derives the same review bytes on both carries; when the
        // repair already quotes them verbatim they are said once, and the operator's uphold line stays.
        // Both carries had their deferrals cut above, so the quote is compared after the same cut.
        const upheldQuote = upheldFeedback ? withoutDeferrals(`review: ${upheldFeedback}`) : undefined;
        // The feedback carries the same findings among whatever else it holds (a consult's guidance): said once, above.
        const quoted = [repairFindings, withoutRulings(repairFindings)].find((text) => text && feedback.includes(text));
        const unquotedFeedback = quoted ? feedback.replace(quoted, "").trim() : feedback;
        const rest = withoutRulings(upheldQuote && brief.includes(upheldQuote)
          ? editFindingsProse(unquotedFeedback, reproducerQuotes, (prose) => prose.replace(upheldQuote, "").replace(/\n{3,}/g, "\n\n").trim())
          : unquotedFeedback);
        dispatchFeedback = rest && !brief.includes(rest) ? `${brief}\n\n${rest}` : brief;
        journal.append("repair-dispatch", t.id, { workerDispatchOrdinal, ...(await taskDiffBytes().then((diff) => diff === undefined ? {} : { diffBytes: diff.logicBytes })) });
      }
      if (dispatchFeedback || priorNamed.length > 0) {
        dispatchFeedback = augmentRetryBrief(dispatchFeedback, { attempted: commitsToCarry, carried: carriedCommits, present: presentCommits });
      }
      // Those of merged tasks, or of this one's own earlier attempt. What the work itself names wrongly is told by its gates.
      const given = await givePackages(t.id, wt, "worker");
      // Where the task itself has changed no package yet, what it starts from cannot be installed, such as two merged changes that do not fit together.
      const merged = !given.ok && given.cause === "change" && !namesOthers(wt, (await shGit(`git merge-base HEAD ${shq(branch)}`, wt)).stdout.trim());
      if (!given.ok && (given.cause !== "change" || merged)) {
        await park(t, ungiven(t.id, given), given.cause === "links" ? "setup" : "infra", assignment, attempt, startMs, gateFails, consults, tokens, metered, retryMode);
        return;
      }
      if (cfg.setup) {
        // v1.22 T3: setup runs inside the task worktree — seal herdr control vars so a setup script
        // cannot mutate the operator's panes. Worker/judge/review/consult are sealed at the driver
        // boundary (SubprocessDriver spawn env / HerdrDriver pane seed); this is the remaining
        // daemon-owned child shell that is not a driver.slot.
        const sr = await withRuntimeCommandCleanup(() => sh(`${herdrSealShellPrefix()}${cfg.setup}`, wt, 10 * 60_000, { onReceipt: checkRuntimeReceipt }));
        checkNodeRuntimes();
        journal.append("worktree-setup", t.id, { code: sr.code });
        if (sr.code !== 0) {
          await park(t, `worktree setup failed (exit ${sr.code}): ${cfg.setup}`, "setup", assignment, attempt, startMs, gateFails, consults, tokens, metered, retryMode);
          return;
        }
      }
      const promptTask = await taskWithMaterializedContext(repoRoot, journal, wt, t, attempt);
      const promptFile = writePrompt(journal.dir, promptTask, attempt, dispatchFeedback, nonce);
      const adapter = getAdapter(assignment.adapter, adapters);
      const attemptStallMs = taskTimeoutMinutes * 60_000;
      let focused: FocusedVerifyBroker | undefined;
      const focusedCommand = commands.test ?? "";
      const openWorkerExchange = () => {
        const signal = hostSignal();
        const broker = new FocusedVerifyBroker({
          parentDir: journal.dir, signal,
          budgetMs: paths => focusedBudgetMs(paths, baseline?.commands.test),
          execute: (request, requestSignal, admit, deadline) => withCommandContext(t.id, () =>
            executeFocusedRequest({ repoRoot, workerTree: wt, parentDir: journal.dir, command: focusedCommand },
              request, requestSignal, admit, deadline), requestSignal),
          record: ({ attemptToken: _token, ...result }, { paths }) => {
            journal.append("focused-verify-result", t.id, { attempt, workerDispatchOrdinal, paths, ...result });
          },
        });
        focusedAttempts.set(t.id, broker);
        return broker;
      };
      const workerLaunchContext = () => ({
        cwd: wt, branch: taskBranch, repoRoot,
        focusedVerify: focused ? { dir: focused.dir, token: focused.token } : undefined,
      });
      const focusedClient = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../../dist/cli/index.js" : "../cli/index.js", import.meta.url));
      const focusedContract = `\n- To check a few committed tests, run \`${shq(process.execPath)} ${shq(focusedClient)} focused-verify <test-path>...\` from this worktree. Pass up to eight exact tracked Vitest paths relative to the repository. The daemon checks their committed HEAD in a separate checkout. Allow one request at a time and up to twelve per attempt. Pending verification holds inactivity within the attempt's hard deadline. The result is advisory and all gates still run independently.`;
      const workerInactivity = (progressAt: number, now = Date.now()) =>
        now - progressAt - (focused?.inactivityCredit(progressAt, now) ?? 0);
      // WORKER-LIMITS-VISIBLE: three tasks of one run parked on a diff cap their worker was never told about.
      const roundsLeft = reviewRoundCap - reviewRoundsSinceApproval(reviewRoundEvents, t.id, decisiveReviewRounds);
      const measured = (await commitsAheadOf(taskBase, wt)).length ? await taskDiffBytes() : undefined;
      const nth = attempt < MAX_ATTEMPTS ? `attempt ${attempt + 1} of ${MAX_ATTEMPTS}` : `one attempt beyond the usual ${MAX_ATTEMPTS}, and the last`;
      const limits = `\n- Limits: this is ${nth}${reviewed ? `, with ${roundsLeft} review round${roundsLeft === 1 ? "" : "s"} left` : ""}. A task whose diff is over ${gateConfig.gates.diffCap ?? DEFAULT_DIFF_CAP} bytes, context lines not counted, is refused${measured === undefined ? "" : `; yours is ${measured.logicBytes} bytes now${reReview ? ", and the next review counts what you change from here a second time" : ""}`}.${measured?.captureBytes ? ` Captured and declared data files are counted apart: ${captureDiffCapFor(gateConfig.gates.diffCap ?? DEFAULT_DIFF_CAP)} bytes at most, and yours are ${measured.captureBytes} now.` : ""}`;
      const testRunner = commands.test === undefined ? "vitest" : namedRunner(commands.test, wt) ?? "vitest";
      // OBS-56: state the non-interactive, one-pass finish contract and the OBS-54 stall budget in every
      // worker prompt, not only consult retry guidance. Prepended so prompt.ts's completion trailer stays last.
      const workerContract = `## Harness contract\n- This harness is non-interactive: make one continuous pass; do not stop for questions or follow-up input.\n- You have a ${taskTimeoutMinutes} minute inactivity window. The harness holds while the model connection is open or CPU is accruing (and when liveness cannot be measured), up to a hard ceiling of ${(attemptHardTimeoutMs ?? taskTimeoutMinutes * 60_000 * 4) / 60_000} minutes. The gates run the full suite for you — never run it yourself; commit your work and emit the completion trailer.\n- Each test: acceptance criterion must exist as a ${testRunner} test whose OWN title (the leaf, not counting enclosing describe titles) is the criterion string verbatim — never shortened, never decorated. Nesting under describe() is allowed.${limits}`; // Row 364; D-2184 add.31/add.44/add.45; D-2185 add.3.
      // OBS-47: state the worktree layout contract in the worker prompt (cheap-tier workers were
      // committing/deleting node_modules and tripping the scope gate). The harness re-asserts the link
      // itself before gates regardless of what the worker does with it.
      const brief = readFileSync(promptFile, "utf8");
      const workerBrief = (withExchange: boolean) =>
        `${worktreeLayoutContract(wt)}\n\n${workerContract}${adapter.workerBriefLine ? `\n${adapter.workerBriefLine}` : ""}${withExchange ? focusedContract : ""}\n\n${brief}`;
      const paneWorker = cfg.visibility.worker === "interactive" && driver.interactive;
      const resuming = retryMode === "resume";
      const hasSeed = !resuming && paneWorker && !!adapter.interactiveSeed;
      const request = { adapter: adapter.id, role: "worker", installedRelease: health[adapter.id]?.version } as const;
      const resolveWorkerPermission = (mode: SeatLaunchMode) => resolveSeatPermission({ ...request, launchMode: mode });
      const argvPane = adapter.id === "codex" || adapter.id === "claude-code";
      const needsExchange = (profile: ReturnType<typeof resolveWorkerPermission>) =>
        (adapter.id === "codex" && !resuming) || (argvPane && profile.state === "confined");
      const prepareBrief = async (withExchange: boolean) => {
        if (withExchange === Boolean(focused)) return;
        if (withExchange) focused = openWorkerExchange();
        else {
          await closeFocusedAttempt(t.id);
          focused = undefined;
        }
        writeFileSync(promptFile, workerBrief(withExchange));
      };
      const buildWithPermission = <T>(launchMode: SeatLaunchMode, profile: ReturnType<typeof resolveWorkerPermission>,
        build: () => T) => withSeatPermission({
        ...request, launchMode, profile, invocation: { ...workerLaunchContext(), promptFile },
      }, build);

      // Decide the transport using the final brief size before opening a broker or terminal.
      // An adapter can still decline its interactive builder, in which case headless has its own profile.
      const paneProfile = paneWorker && !resuming && !hasSeed ? resolveWorkerPermission("pane") : undefined;
      writeFileSync(promptFile, workerBrief(false));
      const canTryPane = paneProfile !== undefined && (!argvPane || promptFitsArgv(
        promptFile, undefined, Buffer.byteLength(workerBrief(needsExchange(paneProfile))),
      ));
      const buildPane = () => adapter.interactiveCommand(promptFile, assignment.model, assignment.effort, workerLaunchContext());
      if (canTryPane && paneProfile && paneProfile.state !== "unavailable") {
        await prepareBrief(needsExchange(paneProfile));
      }
      const { launchMode, paneCommand } = selectWorkerLaunch(paneWorker, resuming, hasSeed, () => {
        if (!canTryPane || !paneProfile) return null;
        // Even with unavailable pane evidence, a null builder means the adapter uses headless.
        if (paneProfile.state === "unavailable") {
          if (buildPane() === null) return null;
          throw new SeatPermissionLaunchError(paneProfile.reason);
        }
        return buildWithPermission("pane", paneProfile, buildPane);
      });
      const profile = launchMode === "pane" ? paneProfile! : resolveWorkerPermission(launchMode);
      if (profile.state === "unavailable") throw new SeatPermissionLaunchError(profile.reason);
      if (launchMode !== "pane") await prepareBrief(needsExchange(profile));
      const launchContext = workerLaunchContext();
      const readSessionTranscript = (id: string) => {
        try {
          const sample = adapter.readSessionTranscript?.({ cwd: wt, id });
          return sample && Number.isSafeInteger(sample.bytes) && sample.bytes >= 0 ? sample : null;
        } catch {
          return null;
        }
      };
      const resumeSessionId = resuming ? priorSession!.id : undefined;
      const resumeBaseline = resumeSessionId === undefined ? null : readSessionTranscript(resumeSessionId);
      const command = paneCommand ?? buildWithPermission(launchMode, profile, () => {
        if (resumeSessionId !== undefined) return adapter.resumeCommand!(resumeSessionId, promptFile, assignment.model, assignment.effort);
        if (hasSeed) return adapter.interactiveSeed!.launch(assignment.model);
        return adapter.invoke(t, wt, assignment, { promptFile, ...launchContext }).command;
      });
      if (adapter.trustDialog && !trackedDriver.sendKey) noteCapabilityAbsent("sendKey");
      const interactive = launchMode !== "headless";
      const workerCmd = hasSeed ? ":" : command;
      // OBS-85: send one short script invocation so terminal paste cannot split the adapter command.
      const dispatchScript = promptFile.replace(/\.md$/, ".sh");
      // Approval can reset the attempt counter while the old pane remains retained.
      // Its ownership claim must survive a new engagement reusing the script path.
      const groupFile = `${dispatchScript}.${nonce}.pgid`;
      writeFileSync(dispatchScript, [
        // Shell startup can swallow the driver's leading cd; the payload owns its checkout too.
        `cd ${shq(wt)} || exit 1`,
        // Only an attempt holding an exchange root carries its capability; any inherited one is dropped.
        `export ${VITEST_CACHE_ENV}=${shq(worktreeVitestCache(wt))}; ${seatExchangeEnvironment("worker", launchContext.focusedVerify)}`,
        // This shell reads $BASH_ENV, which may export a cap of its own: the worker's share is said here, whatever host runs it.
        workerLimitExport(workerForkCap()),
        ...[pythonWorktreeExport(wt), modulesExport(wt)].filter(Boolean),
        // D-2174: a pane shell's host may carry an inherited seat marker; a worker is never a seat.
        `unset ${SEAT_MARKER_ENV}`,
        // A driver may launch inside the daemon's group. That group is never worker-owned.
        `worker_pgid=$(ps -o pgid= -p $$ 2>/dev/null); daemon_pgid=$(ps -o pgid= -p ${process.pid} 2>/dev/null)`,
        `if [ -n "$worker_pgid" ] && [ -n "$daemon_pgid" ] && [ "$worker_pgid" != "$daemon_pgid" ]; then printf '%s\\n' "$worker_pgid" > ${shq(groupFile)}; ps -o pid=,lstart= -p $worker_pgid > ${shq(`${groupFile}.leader`)} 2>/dev/null; fi`,
        `ps -o sess= -p $$ > ${shq(`${groupFile}.session`)} 2>/dev/null`,
        `ps -o pid=,lstart= -p $PPID > ${shq(`${groupFile}.parent`)} 2>/dev/null`,
        "export BASH_SILENCE_DEPRECATION_WARNING=1",
        bannerShell(),
        `printf '%s\\n' 'TICKMARKR_DISPATCH_${nonce}'`,
        // Queue row 439; D-2187 add.176: the script seals its own agent, on every branch, whatever terminal runs it.
        agentEnvShellPrefix(),
        workerCmd,
        exitMarkerCmd,
      ].join("\n"));
      // Keep the established enumerable slot options while exposing the adapter to drivers like Orca.
      const workerSlotOpts = {
        group: "workers",
        owned: { role: "worker" as const, taskId: t.id, attempt, runId },
      };
      Object.defineProperty(workerSlotOpts, "agent", { value: assignment.adapter });
      const owner = { taskId: t.id, attempt, groupFile, marker: dispatchScript,
        descendants: new Map<number, string>() };
      if (scopeGrant && (recheck || !await admitGrant(true))) {
        await park(t, staleGrantReason, "infra", assignment, attempt, startMs, gateFails, consults, tokens, metered, retryMode);
        return;
      }
      const slot = await trackedDriver.slot(wt, `${t.id}-worker-${assignment.adapter}-a${attempt}-${runTag}`, workerSlotOpts);
      // Register immediately so the task's failure handler owns cleanup of every subsequent throw.
      workerOwners.set(slot, owner);
      const sessionId = resumeSessionId ?? slot.name;
      if (resuming) journal.append("worker-resume-requested", t.id, {
        sessionId, attempt, workerDispatchOrdinal, baselineBytes: resumeBaseline?.bytes ?? null,
      });
      if (cfg.visibility.worker === "interactive" && launchMode === "headless" && !modeFallbackNoted) {
        modeFallbackNoted = true;
        journal.append("worker-mode-fallback", t.id, { reason: driver.interactive ? "adapter" : "driver" });
      }
      const workerTransport = heldWorkerTransport(driver, slot, nonce,
        (data) => journal.append("held-probe", t.id, { ...data, slot: slot.id, attempt }));
      // T2 (OBS-264): the liveness triad, shared by BOTH wait loops (a headless worker stalls on
      // finished work exactly as a visible one does — and rode the whole window before this). It
      // sits ABOVE the fast-kill and the nudge because the population it governs is the opposite
      // one: the kill condemns a pane holding NOTHING, while every one of the 18 observed stalls
      // held 2-33 commits that the redispatch then re-bought. Concluding is not killing — the
      // post-loop tail harvests this attempt exactly as a window expiry does, and the carried
      // worktree goes to gates. The probe runs only once the tracker is ALREADY silent, so a
      // working worker never pays for it, and an unreadable snapshot RESETS the observation:
      // unmeasurable CPU is never evidence a worker stopped.
      // v1.85 T3: the prompt has now actually reached a worker. The journal-derived retry decisions (a
      // funded repair's findings, an identical-retry ban) expire HERE and nowhere earlier: everything
      // between task-dispatch and this line — worktree recreation, setup, prompt write, slot allocation,
      // the launch itself — can still die with no worker having seen the brief, and `--retry-failed`
      // must then re-send that same brief rather than a fresh prompt on a possibly banned channel.
      let workerLaunchedAt: number | undefined;
      const noteLaunched = async () => {
        // Startup evidence begins when the worker exists, not while prompt preparation, slot
        // allocation, or interactive readiness is still consuming the attempt wall clock.
        workerLaunchedAt ??= Date.now();
        journal.append("worker-launch", t.id, {
          // Require range evidence even if we crash before the result. The actual
          // range base belongs with the observation on an unfinished turn.
          attempt, workerDispatchOrdinal, measuresCommitsAhead: true,
          retryMode,
          // OBS-1109: the attempt's own ownership evidence, so a resumed daemon can harvest it.
          nonce, dispatchScript,
          ...(retryMode === "resume" ? { sessionId } : {}),
          driver: trackedDriver.id,
          slot: { ...slot },
          workspace: driver.id === "herdr" ? process.env.HERDR_WORKSPACE_ID : undefined,
          ...(trackedDriver.describe ? await trackedDriver.describe(slot) : {}),
        });
      };
      const noteWorkerLiveness = (event: "worker-dead" | "worker-dead-held", data: Record<string, unknown>) =>
        journal.append(event, t.id, { ...data, source: trackedDriver.readSource ?? "driver.read" });
      const cpuReader = new CpuLegReader();
      let cpuAccountant: WorkerTreeCpuAccountant | undefined;
      const unmeasurableNoted = new Set<string>();
      // Queue row 231 (D-2119): one line per reading per attempt, including the connection leg.
      // One CPU line per attempt, whichever way that leg turns out to be unmeasurable. A triad that
      // can never conclude is this feature silently ABSENT — on a host whose `ps` the probe cannot
      // read, every stall would ride its whole window out again with nothing saying why. Named once
      // per attempt, not per slice: the condition is structural, and a per-slice line would bury it.
      const noteUnmeasurable = (reason: string, reading = "cpu") => {
        if (unmeasurableNoted.has(reading)) return;
        unmeasurableNoted.add(reading);
        journal.append("worker-harvest-unmeasurable", t.id, { workerDispatchOrdinal, attempt, reason });
      };
      let harvestHeldNoted = false;
      // OBS-548: ONE instrument, TWO readers. The harvest triad asks this accountant whether a
      // COMMITTED worker is at rest; the dead-channel fast-kill asks whether a SILENT worker is
      // alive at all — and until v1.97 the kill asked nothing, so a tree holding 219,290 ms of
      // CPU accruing at ~90 ms/s was declared dead while this very accountant ran beside it in the
      // same loop. Both readers arm through `armCpuLeg` and read through `readCpuLeg`: a per-reader
      // lifecycle would let one tear the sampler down inside the other's window, and a restarted
      // accountant re-bases its monotonic total and can then never read flat.
      // "accruing" also covers NOT YET PROVEN FLAT — until the flat window closes, the tree has not
      // been observed at rest, and no reader may conclude on it.
      // The CPU leg needs a marker in the worker's own argv, and every launch path puts this
      // attempt's dispatch script there EXCEPT interactiveSeed: runInteractiveSeed launches the
      // TUI directly, by a command the ADAPTER owns (seed.launch(model)) which tickmarkr cannot
      // make attempt-unique and must deliver verbatim. A marker that matches nothing reads as
      // zero CPU — precisely the false "flat" that would harvest a worker mid-turn — so a seeded
      // attempt has no measurable CPU leg and neither reader ever concludes it. The other half of
      // OBS-264 is untouched there: when its window does expire with commits on the worktree, the
      // no-trailer tail gates them instead of buying a fresh worker to re-produce them.
      const armCpuLeg = async (armed: boolean): Promise<void> => {
        if (!armed) {
          await cpuAccountant?.stop();
          cpuAccountant = undefined;
          cpuReader.reset();
          return;
        }
        if (hasSeed || cpuAccountant !== undefined) return;
        cpuAccountant = new WorkerTreeCpuAccountant(dispatchScript, wt, () => readOwnedProcessGroup(groupFile), workerOwners.get(slot)!.descendants);
        await cpuAccountant.start();
      };
      const readCpuLeg = (): CpuLeg => {
        if (hasSeed) {
          noteUnmeasurable("interactive-seed launch is not in the probed process tree");
          return { state: "unmeasurable" };
        }
        if (cpuAccountant === undefined) return { state: "unmeasurable" }; // no window open: nothing measured yet
        return cpuReader.read(cpuAccountant.read(), Date.now(), noteUnmeasurable);
      };
      const harvestConcludes = async (silentMs: number): Promise<boolean> => {
        if (silentMs < harvestSilentMs || focused?.holdingInactivity) return false;
        const leg = readCpuLeg();
        if (leg.state !== "flat") return false;
        const carried = await commitsAheadOf(taskBase, wt);
        if (carried.length === 0) return false; // nothing landed: not this branch's population
        if (!interactive) {
          // Row 364; D-2184 add.31: the shared reading preserves the harvest's flat-CPU/commits/silence triad.
          const group = readOwnedProcessGroup(groupFile);
          const reading = await readOwnedProcessLiveness(group, leg);
          if (reading.state === "unmeasurable") {
            noteUnmeasurable("the worker ESTABLISHED TCP connection reading could not be read", "connection");
            return false;
          }
          if (reading.state === "live") {
            if (!harvestHeldNoted) {
              harvestHeldNoted = true;
              journal.append("worker-harvest-held", t.id, { slot: slot.name, attempt, reason: "established-tcp-connection", processGroup: group });
            }
            return false;
          }
        }
        if (focused?.holdingInactivity) return false;
        journal.append("worker-harvest", t.id, {
          slot: slot.name, attempt, commits: carried.length,
          silentMs, cpuMs: leg.cpu.ms, cpuResolutionMs: leg.cpu.resolutionMs,
        });
        return true;
      };
      // The same dispatch clock bounds usage attribution, worker wait and focused verification.
      const attemptStart = Date.now();
      const attemptDeadline = attemptStart + (attemptHardTimeoutMs ?? attemptStallMs * 4);
      focused?.start(attemptDeadline);
      // v1.23 T2: once-per-attempt latch for context threshold crossing. Sample ONLY at existing worker
      // wait slices — never a new timer loop. null/unknown usage fails OPEN
      // (never treated as over-threshold). Journal + notify fire at most once while the value stays high.
      let contextWarned = false;
      let contextTokens: number | undefined;
      const sampleContext = async () => {
        if (!adapter.contextUsage) return;
        let usage: { tokens: number; limit?: number } | null = null;
        try {
          // SessionRef id stays stable across resume attempts; adapters return null on a store miss.
          usage = adapter.contextUsage({ cwd: wt, id: sessionId });
        } catch {
          return; // fail-open: a broken reader never blocks the attempt
        }
        if (!usage || typeof usage.tokens !== "number" || !Number.isFinite(usage.tokens)) return;
        contextTokens = usage.tokens; // last known valid sample, including under-threshold resume candidates
        if (contextWarned || usage.tokens < cfg.contextWarnTokens) return;
        contextWarned = true;
        lastContextTokens = usage.tokens;
        journal.append("context-sample", t.id, {
          tokens: usage.tokens,
          ...(usage.limit !== undefined ? { limit: usage.limit } : {}),
          threshold: cfg.contextWarnTokens,
          attempt,
        });
        await driver.notify(
          `tickmarkr ${runId}: ${t.id} context ${usage.tokens} tokens ≥ ${cfg.contextWarnTokens}`,
          { tier: "attention" },
        );
      };
      let finished: boolean;
      let output: string;
      let exitCode: number | null;
      let timedOut = false;
      // OBS-548 addendum: the mechanism that fired is what the repair brief and the consult read.
      // A fast-kill lands with the rolling window nowhere near expiry (measured: 693 s of silence
      // inside a 1,800,000 ms window), so the trailer-less tail's stall-timeout fallback named a
      // window that could not have killed anything and briefed the next worker to fix a stall that
      // never happened. Fourth conflation in the taxonomy OBS-53 opened.
      let deadChannelKilled = false;
      let hardTimedOut = false;
      let quotaBannerKilled = false;
      let capacityBannerKilled = false; // OBS-1161: same banner filter and gates, transient outcome
      let driverProbeFailed = false;
      let heldLegs: string[] = [];
      // OBS-1108: contact uncertainty is LATCHED per owned slot and dispatch (this attempt's slot): one
      // row when contact is lost and one when it returns, never one per retry. Retries back off while
      // latched, and a latch held past its deadline throws into the transport-uncertain park, which
      // preserves the worktree for a recheck. A read that recovers inside the deadline charges nothing.
      let contactLost: { since: number; retries: number } | undefined;
      const contactDeadlineMs = contactUnreadableDeadlineMs ?? taskTimeoutMinutes * 60_000;
      const noteDriverUnreadable = (error: unknown) => {
        if (error instanceof HeldProbeExhausted) throw error;
        driverProbeFailed = true;
        heldLegs = ["quota:driver-unreadable", "stall:driver-unreadable"];
        const message = error instanceof Error ? error.message : String(error);
        if (contactLost) {
          contactLost.retries++;
          const unreadableMs = Date.now() - contactLost.since;
          if (unreadableMs >= contactDeadlineMs) {
            throw new ContactUnreadableExhausted(`contact with ${slot.name} unreadable for ${unreadableMs}ms, past its ${contactDeadlineMs}ms deadline, after ${contactLost.retries} retries: ${message}`);
          }
          return;
        }
        contactLost = { since: Date.now(), retries: 0 };
        journal.append("contact-unreadable", t.id, { slot: slot.name, attempt, source: "driver", state: "unreadable",
          concludes: false, deadlineMs: contactDeadlineMs, error: message });
      };
      const noteContactReadable = () => {
        if (!contactLost) return;
        journal.append("contact-recovered", t.id, { slot: slot.name, attempt, source: "driver", state: "readable",
          unreadableMs: Date.now() - contactLost.since, retries: contactLost.retries });
        contactLost = undefined;
      };
      // The pause after a slice whose contact probe failed. Unlatched: the unspent slice, at most 1 s.
      // Latched: a next-contact-at schedule of its own — doubling per retry, bounded by the contact and
      // hard deadlines and NEVER by the poll slice, which clamps to 100 ms once the stall clock expires
      // and would otherwise collapse the backoff into ~10 orca calls a second for the rest of the window.
      const contactPauseMs = (sliceStart: number, slice: number, hardDeadline: number): number => {
        const now = Date.now();
        if (!contactLost) return Math.max(0, Math.min(slice - (now - sliceStart), CONTACT_BACKOFF_BASE_MS));
        return Math.max(1, Math.min(CONTACT_BACKOFF_BASE_MS * 2 ** Math.min(contactLost.retries, CONTACT_BACKOFF_DOUBLINGS),
          contactLost.since + contactDeadlineMs - now, hardDeadline - now));
      };
      // T2 review: print mode's "the exit marker appeared". Kept apart from `finished` (the
      // trailer) but still needed by the keepPanes decision below, whose contract is about a
      // subprocess tree that REACHED its exit marker, not about what the worker claimed.
      let processExited = false;
      let earlyLaunchDead = false;
      let startupFailure = false;
      let startupEvidence: StartupFailureEvidence | undefined;
      const streamOrdinal = () => journal.read().filter((event) => event.event === "task-dispatch" && event.taskId === t.id).length - 1;
      const startupDetector = new StartupFailureDetector(adapter, {
        interactive, dispatchMarker: `TICKMARKR_DISPATCH_${nonce}`, promptEnd: brief.trimEnd().split("\n").at(-1),
      });
      // OBS-1169: bootstrap text is evidence only inside the same startup prefix — every sample below
      // feeds it, so a tool frame, an input box or a saturated read seen at ANY poll closes it for good.
      const bootstrapDetector = new StartupFailureDetector(adapter, { bootstrapPattern: BOOTSTRAP_FAILURE_RE });
      // What a worker reports to the operator never says how its CLI, its channel or its provider died.
      const cliText = (text: string): string => withoutProblemReport(text, nonce);
      const startupFailureInWindow = (text: string, launchedAt: number | undefined): boolean => {
        const said = cliText(text);
        bootstrapDetector.sample(said, launchedAt);
        startupEvidence ??= startupDetector.sample(said, launchedAt);
        return startupEvidence !== undefined;
      };
      let deadWorkerPark: { ref: string; reason: string } | undefined;
      let settleParsed: WorkerResult | undefined;
      const trailerFrames = interactive && adapter.busyFrameMarkers
        ? new SettledTrailerTracker(adapter.busyFrameMarkers) : undefined;
      const sampleTrailer = (frame: string) => {
        const parsed = adapter.parse(frame, nonce);
        // OBS-1175: the parser's cause, never the summary — a parsed trailer may carry a sentinel string.
        const trailer = new RegExp(trailerPattern(nonce)).test(frame) && parsed.cause === undefined;
        return trailerFrames ? trailerFrames.sample(frame, trailer) : trailer;
      };
      const brokenTrailer = new BrokenTrailer(attemptStallMs);
      const brokenTrailerEnds = async (frame: string): Promise<boolean> => {
        if (adapter.parse(frame, nonce).cause !== "malformed-verdict") return brokenTrailer.ends(undefined, false);
        const status = await workerTransport.status(slot).catch(() => "unknown"); // the slice's own status read reports a driver that fails
        return brokenTrailer.ends(frame, status === "working" || status === "blocked", adapter.busyFrameMarkers?.some((marker) => marker.match(frame)));
      };
      let turnOver = false; // the worker's last word is a trailer that does not parse
      let seedResult: InteractiveSeedResult | undefined;
      // v1.22 T5 / OBS-19: auto-answer a fingerprint-matched trust dialog exactly once per slot.
      // Any other blocked/idle dialog pages the operator (unlatched since T1 — see below).
      // v1.89 T19: the latch is PER SLOT, and the seed launch shares this slot — it answers the
      // startup modal before the readiness banner the loop below can only run after. So it is
      // declared HERE, above every exit from the launch, and armed by the seed's own report the
      // instant the key is spent. Review round 8 (material): initializing it from the RETURNED
      // result only was not every path — the seed line delivered after the answer throws
      // DeliveryReadinessError, and that catch continues or returns with no result to read, so a
      // latch built from one would start false with the key already sent, and the next modal on
      // this slot would get the free Enter this contract exists to prevent.
      let trustAnswered = trustAnsweredSlots.has(slot.id);
      // Queue row 342 (D-2180): one record per spent latch, wherever it was spent. Only a resolved submit key is an
      // accepted trust. A refused sequence (Claude's selection not proven, Down undeliverable, a terminal the driver
      // refused to key) is `trust-answer-refused`; a submit dispatched and then rejected keeps its `trust-auto-answer`
      // key record (a key may have landed: the latch is spent) but carries `unconfirmed`. Both page the operator.
      const recordTrustAnswer = (answer: TrustAnswer | undefined, phase?: "seed") => {
        const where = { slot: slot.name, adapter: adapter.id, ...(phase ? { phase } : {}) };
        if (answer?.outcome === "answered" || answer === undefined) {
          journal.append("trust-auto-answer", t.id, where);
          return;
        }
        if (answer.outcome === "refused") journal.append("trust-answer-refused", t.id, { ...where, reason: answer.reason });
        else journal.append("trust-auto-answer", t.id, { ...where, unconfirmed: answer.reason });
        const left = answer.outcome === "refused" ? "left unanswered" : "answer unconfirmed";
        void driver.notify(`tickmarkr ${runId}: ${slot.name} trust dialog ${left} (${answer.reason}) — answer it in its pane`, { tier: "attention" })
          .catch(() => { /* the journal row above already records it */ });
      };
      const noteSeedTrustAnswered = (answer?: TrustAnswer) => {
        if (trustAnswered) return;
        trustAnswered = true;
        trustAnsweredSlots.add(slot.id);
        // Same audit line the loop below writes, so a live run shows the answer wherever it happened.
        recordTrustAnswer(answer, "seed");
      };
      const handleDeliveryReadiness = async (error: DeliveryReadinessError): Promise<boolean> => {
        journal.append("delivery-readiness-failed", t.id, {
          attempt,
          waitedMs: error.waitedMs,
          transcript: error.transcript,
        });
        if (keepOpen) keptSlots.push(slot);
        else await closeSlot(slot);
        feedback = withCarriedEvidence(`delivery readiness failed after ${error.waitedMs}ms; pane transcript:\n${error.transcript}`);
        const step = r.ladder[Math.min(ladderIdx++, r.ladder.length - 1)];
        journal.append("escalation", t.id, { step, attempt: attempt + 1 });
        await driver.notify(`tickmarkr ${runId}: ${t.id} escalation: ${step}`, { tier: "attention" });

        if (step === "retry") return true;
        if (step === "escalate") {
          const next = failover("escalate");
          if (next) {
            assignment = next;
            tried.push(channelKey(next));
            return true;
          }
          // no channel left — fall through to a consult
        }
        if (step === "escalate" || step === "consult") {
          const v = await runConsult("delivery-readiness", error.transcript, feedback, []);
          return applyVerdict(v, attempt + 1, "dispatch");
        }
        await park(t, "escalation ladder exhausted", "ladder-exhausted", assignment, attempt + 1, startMs, gateFails, consults, tokens, metered, retryMode);
        return false;
      };
      // OBS-1169: the tree this worker receives — commits past it are this attempt's own work; the
      // carried ones beneath it are not, and must not make a bootstrap death look like work.
      const launchHead = await gitHead(wt);
      try {
      if (interactive) {
        // v1.2 interactive: the TUI doesn't exit on completion — the trailer is the finish line.
        // The exit wrapper still fires if the TUI dies (crash/quit): fast-fail instead of burning the timeout.
        finished = false;
        exitCode = null;
        // Snapshot the exact tree the worker is about to receive. This immutable launch observation
        // answers the fast-kill's worktree clause; a separate rolling observation below identifies
        // each new worker change so it can rearm the stall clock exactly once.
        const launchWorktreeObservation = await observeWorktree(wt);
        let priorWorktreeObservation = launchWorktreeObservation;
        let worktreeUnreadableNoted = false;
        if (hasSeed) {
          // v1.69 T6: launch the real TUI without a prompt, wait for readiness, inject one seed turn,
          // then fall through to the normal trailer harvest. A failed seed is recorded as a finished
          // failure rather than allowed to race the trailer wait.
          try {
            seedResult = await runInteractiveSeed({
              driver: trustAnswered ? {
                run: workerTransport.run.bind(workerTransport), waitOutput: workerTransport.waitOutput.bind(workerTransport), read: workerTransport.read.bind(workerTransport),
              } : { ...trackedDriver, ...workerTransport },
              slot, adapter, assignment, promptFile, taskTimeoutMinutes,
              focusedVerify: launchContext.focusedVerify, launchCommand: command, onTrustAnswered: noteSeedTrustAnswered,
            });
          } catch (error) {
            if (!(error instanceof DeliveryReadinessError)) throw error;
            if (await handleDeliveryReadiness(error)) continue attempts;
            return;
          }
          await noteLaunched();
          output = seedResult.output;
        } else {
          try {
            checkNodeRuntimes();
            await workerTransport.run(slot, paneDispatchCommand(dispatchScript));
          } catch (error) {
            if (!(error instanceof DeliveryReadinessError)) throw error;
            if (await handleDeliveryReadiness(error)) continue attempts;
            return;
          }
          await noteLaunched();
          // OBS-1108: the first owned-slot read joins the contact latch — an unreadable launch read is
          // retried by the wait loop below under the same deadline, never a task failure on its own.
          output = await workerTransport.read(slot, PANE_READ_ROWS).catch((error) => { noteDriverUnreadable(error); return ""; });
        }
        // The returning paths report the same fact on the result; both callbacks land on the one
        // latch, and the second is a no-op. A seed that answered is never re-answered by the loop.
        if (seedResult?.trustAnswered) noteSeedTrustAnswered();
        startupFailure = startupFailureInWindow(output, workerLaunchedAt);
        if (seedResult?.seedFailed || startupFailure) {
          finished = false;
        } else {
          // OBS-201: one liveness nudge per attempt; the grace deadline is its OWN timer, never the
          // stall window (the nudge's pane echo is absorbed before it starts, or the echo itself
          // would reset the window and make the early conclusion unreachable).
          let nudged = false;
          let nudgeFailed = false; // T1: an undeliverable nudge — the operator, not the daemon, is the actor
          let nudgeDeadline: number | undefined;
          // T1: page cadence, NOT a latch — a second page fires on a status change or once
          // pageRepeatMs elapses, so an operator who missed the first one is paged again.
          let lastPagedStatus: string | undefined;
          let lastPagedAt = 0;
          let pagesSuppressed = 0; // OBS-1006: pageable slices swallowed by the cadence since the last row
          // T1 review: worker-status is journaled on CHANGE, not per slice — every journal append
          // is narrated to the run's live surface (cli/commands/run.ts) and feeds activity.ts's
          // `now:` cell, so a per-slice append wrote a status line per worker per ~30s slice and
          // pinned `now` to worker-status. On-change keeps post-hoc analysis at a fraction of the
          // volume while still recording which gate held.
          let lastStatus: string | undefined;
          finished = false;
          exitCode = null;
          // OBS-54: reaping keys on new pane output, not dispatch wall clock. Poll at least twice per
          // stall window (and at the existing 30s cadence for normal windows) so an active worker resets it.
          const stallWindowMs = attemptStallMs;
          // v1.76: only monotonic work (seed submission, transcript growth, or context growth) resets
          // the stall clock. Raw pane differences are terminal chrome until proven otherwise.
          let everHadOutput = output.length > 0;
          const stallProgress = new StallProgressTracker();
          stallProgress.observe({ paneText: output, seedSubmitted: true, contextTokens });
          let lastProgressAt = Date.now();
          // T1: in-loop detector state — consecutive quota-banner slices. The dead-channel fast-kill
          // reads the tracker's RAW row-growth clock (lastRowGrowthAt), not the re-arm-suppressed
          // lastProgressAt — see the kill below.
          let quotaStreak = 0;
          let rowSaturationHeld = false; // journaled once per attempt when the kill stands down
          let cpuHeld = false; // likewise for the CPU leg's stand-down (OBS-548)
          let paneReadHeld = false;
          let transportHeldNoted = false; // row 108: an open transport is journaled once per attempt
          let paneStatusHeld = false;
          const hardDeadline = attemptDeadline;
          await armCpuLeg(true);
          while (Date.now() < hardDeadline) {
            if (termSignal) throw new Error(`terminated by ${termSignal}`);
            fatalStop.signal.throwIfAborted();
            executionSignal()?.throwIfAborted();
            driverProbeFailed = false;
            const sliceStart = Date.now();
            const remaining = Math.max(100, Math.min(stallWindowMs - workerInactivity(lastProgressAt, sliceStart), hardDeadline - sliceStart));
            let slice = Math.min(BLOCKED_POLL_MS, Math.max(100, Math.min(stallWindowMs / 2, remaining)));
            const startupLeft = workerLaunchedAt === undefined
              ? 0
              : workerStartupWindowMs - (sliceStart - workerLaunchedAt);
            if (startupLeft > 0) slice = Math.min(slice, Math.max(1, startupLeft));
            if (!everHadOutput) {
              const earlyLeft = earlyLaunchLivenessMs - workerInactivity(attemptStart, sliceStart);
              if (earlyLeft > 0) slice = Math.min(slice, earlyLeft);
            }
            // T2 (OBS-264): never sleep PAST the instant the harvest probe becomes eligible, and past
            // it let the probe own the cadence (HARVEST_POLL_MS) — a 30s trailer slice would
            // otherwise cost a minute per pair of CPU samples. At the shipped 5m gate this leaves
            // every slice before the gate exactly as long as it already was.
            slice = Math.min(slice, harvestSliceMs(workerInactivity(lastProgressAt, sliceStart)));
            slice = Math.min(slice, remainingExecutionMs() ?? slice);
            if (brokenTrailer.shown) slice = Math.min(slice, 1_000);
            if (await workerTransport.waitOutput(slot, `(${trailerPattern(nonce)})|TICKMARKR_EXIT_${nonce}:\\d`, slice, { regex: true }).catch((error) => { noteDriverUnreadable(error); return false; })) {
              // verify before accepting: a worker that merely DISPLAYS a marker (e.g. editing tickmarkr's
              // own source, where "TICKMARKR_EXIT:" is a string literal) must not end the wait. Only a
              // parseable trailer or a digit-suffixed exit marker in the harvest is completion.
              let looked = true; // a read that failed shows the frame before it, which says nothing of now
              output = await workerTransport.read(slot, PANE_READ_ROWS).catch((error) => { noteDriverUnreadable(error); looked = false; return output; }); // TUI transcripts carry chrome — read deeper than print's 500
              finished = looked && sampleTrailer(output);
              const exit = exitRe.exec(output);
              if (finished || (exit && !(trailerFrames && new RegExp(trailerPattern(nonce)).test(output)))) {
                exitCode = exit ? Number(exit[1]) : null; // null ⇔ the TUI is still alive
                processExited = exit !== null;
                await sampleContext(); // final poll-seam sample before leaving the wait
                break;
              }
              turnOver = looked && await brokenTrailerEnds(output);
              if (turnOver) break;
              if (trailerFrames && !brokenTrailer.shown && new RegExp(trailerPattern(nonce)).test(output)) {
                // A matching busy frame is still a live turn. Preserve the rolling progress budget.
                await sampleContext();
                if (stallProgress.observe({ paneText: output, contextTokens })) lastProgressAt = Date.now();
                await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining)));
                continue;
              }
            }
            // A failed pane read is absence of evidence, never evidence of an absent pane. Keep the
            // rolling taskTimeoutMinutes window as the backstop and name the held probe once.
            let paneText: string;
            try {
              paneText = await workerTransport.read(slot, PANE_READ_ROWS);
            } catch (error) {
              noteDriverUnreadable(error);
              if (!paneReadHeld) {
                paneReadHeld = true;
                noteWorkerLiveness("worker-dead-held", {
                  slot: slot.name, attempt, reason: "pane-read-unreadable",
                  error: error instanceof Error ? error.message : String(error),
                });
              }
              await armCpuLeg(true);
              await new Promise((r) => setTimeout(r, contactPauseMs(sliceStart, slice, hardDeadline)));
              continue;
            }
            // waitOutput is only a wake hint; a driver may miss a trailer already painted.
            if (sampleTrailer(paneText)) {
              output = paneText;
              finished = true;
              const exit = exitRe.exec(output);
              exitCode = exit ? Number(exit[1]) : null;
              processExited = exit !== null;
              await sampleContext();
              break;
            }
            turnOver = await brokenTrailerEnds(paneText);
            if (turnOver) {
              output = paneText;
              break;
            }
            if (brokenTrailer.shown) await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining))); // the wait for output ends at once on such a line
            if (driverProbeFailed) {
              await new Promise((resolve) => setTimeout(resolve, contactPauseMs(sliceStart, slice, hardDeadline)));
              continue;
            }
            if (paneText.length > 0) everHadOutput = true;
            if (startupFailureInWindow(paneText, workerLaunchedAt)) {
              startupFailure = true;
              output = paneText;
              break;
            }
            // OBS-117 (v1.71 T6): zero raw output by the early-launch deadline is a dead channel now.
            if (!everHadOutput && !focused?.holdingInactivity && workerInactivity(attemptStart) >= earlyLaunchLivenessMs) {
              earlyLaunchDead = true;
              output = paneText;
              break;
            }
            // v1.23 T2: piggyback on this poll slice — same cadence as blocked/idle checks, no new timer.
            await sampleContext();
            if (stallProgress.observe({ paneText, contextTokens })) {
              lastProgressAt = Date.now();
              // T1 review fix: progress AFTER a delivered nudge means the worker answered it —
              // disarm the grace deadline. Without this the expiry below fires at the next
              // quiet patch ≥ the grace (4m) measured from the rolling lastProgressAt, so the
              // exact population the nudge rescued (workers prone to long silences, e.g. a 6m
              // test run) was force-concluded as if it had ignored the nudge. The answered
              // worker returns to the full rolling window, and the consult sees the truth.
              if (nudged && nudgeDeadline !== undefined) {
                nudgeDeadline = undefined;
                journal.append("worker-nudge-answered", t.id, { slot: slot.name, attempt });
              }
            }
            // This observation is independent of panes, scraped status and daemon delivery. The
            // immutable comparison says whether this attempt changed the launch tree; the rolling
            // comparison says whether a new filesystem/git change happened during this slice.
            const currentWorktreeObservation = await observeWorktree(wt);
            const worktreeSinceLaunch = compareWorktrees(launchWorktreeObservation, currentWorktreeObservation);
            const worktreeSincePriorRead = compareWorktrees(priorWorktreeObservation, currentWorktreeObservation);
            priorWorktreeObservation = currentWorktreeObservation;
            if (worktreeSincePriorRead === "changed") {
              lastProgressAt = Date.now();
              worktreeUnreadableNoted = false;
              journal.append("worker-contact", t.id, { slot: slot.name, attempt, evidence: "worktree" });
            } else if (worktreeSincePriorRead === "unreadable") {
              if (!worktreeUnreadableNoted) {
                worktreeUnreadableNoted = true;
                journal.append("contact-unreadable", t.id, { slot: slot.name, attempt, source: "worktree", concludes: false });
              }
            } else {
              worktreeUnreadableNoted = false;
            }
            if (focused?.holdingInactivity) continue;
            const sliceNow = Date.now();
            // T1 (OBS-263): quota banners are classified IN-LOOP — two consecutive matching slices
            // plus >=3m tracker silence — then the post-loop quota failover runs NOW, not after the
            // window. The match reads the chrome-filtered tail: the bottom of a rendered TUI frame
            // is fixed composer/welcome chrome (codex pins a "usage limit resets available" line
            // there — it matched every frame of the wedged-MCP fixture), so the known chrome is
            // filtered by identity, never by novelty — a banner already on screen at launch
            // classifies exactly like one printed mid-attempt (T1 review: a novelty baseline
            // exculpated the launch-throttle case forever).
            // OBS-1161: a transient-capacity banner rides the SAME filter, streak and silence gates,
            // and concludes the attempt the same way — only its post-loop outcome differs (bounded
            // requeue on this seat, then same-floor failover, never demotion). Quota wins a tie.
            const failed = adapter.failureText?.(paneText);
            const bannerRows = failed === undefined ? stallSnapshotBannerRows(cliText(paneText)) : cliText(failed);
            const quotaBanner = quotaSignal(bannerRows);
            const bannerMatch = quotaBanner ?? CAPACITY_RE.exec(bannerRows);
            if (bannerMatch) quotaStreak++;
            else quotaStreak = 0;
            if (bannerMatch && !quotaBanner && !stallProgress.rowSignalSaturated && !nudgeFailed
                && !(driver.nudge && NUDGEABLE_ADAPTERS.has(adapter.id) && (!nudged || nudgeDeadline !== undefined))
                && readCpuLeg().state === "flat"
                && quotaStreak >= 2 && workerInactivity(lastProgressAt, sliceNow) >= quotaBannerSilentMs) {
              capacityBannerKilled = true;
              journal.append("capacity-banner", t.id, { slot: slot.name, attempt, silentMs: workerInactivity(lastProgressAt, sliceNow), matched: bannerMatch[0], excerpt: bannerMatch.input, regex: CAPACITY_RE.source });
              break;
            }
            if (quotaBanner && !stallProgress.rowSignalSaturated && !nudgeFailed
                && !(driver.nudge && NUDGEABLE_ADAPTERS.has(adapter.id) && (!nudged || nudgeDeadline !== undefined))
                && readCpuLeg().state === "flat"
                && quotaStreak >= 2 && workerInactivity(lastProgressAt, sliceNow) >= quotaBannerSilentMs) {
              // no `output =` here: the post-loop no-trailer tail re-reads the pane anyway, so an
              // assignment would only split the classification read from the verdict read.
              quotaBannerKilled = true;
              journal.append("quota-banner", t.id, { slot: slot.name, attempt, silentMs: workerInactivity(lastProgressAt, sliceNow), matched: quotaBanner[0], excerpt: quotaBanner.input, regex: quotaBanner.source });
              break;
            }
            // T1 (OBS-262): the `paged` latch is deleted — status is sampled EVERY slice (and
            // journaled on change — see lastStatus above), so post-hoc analysis can see which
            // gate held. page on "idle" too: herdr's blocked-scrape is strict and proved flaky
            // for TUI dialogs (live check: cursor's trust dialog scraped as idle).
            // "unknown"/"working" never page.
            let st: string;
            try {
              st = await workerTransport.status(slot);
            } catch (error) {
              noteDriverUnreadable(error);
              if (!paneStatusHeld) {
                paneStatusHeld = true;
                noteWorkerLiveness("worker-dead-held", {
                  slot: slot.name, attempt, reason: "pane-status-unreadable",
                  error: error instanceof Error ? error.message : String(error),
                });
              }
              await armCpuLeg(true);
              await new Promise((r) => setTimeout(r, contactPauseMs(sliceStart, slice, hardDeadline)));
              continue;
            }
            // OBS-1108: every contact probe of this slice answered (a failed wait or read continues
            // above), so only here — never after one probe while another stays latched — has contact returned.
            noteContactReadable();
            if (st !== lastStatus) {
              lastStatus = st;
              journal.append("worker-status", t.id, { slot: slot.name, status: st, attempt });
            }
            // Queue row 215 (D-2118 add.1): an unhooked CLI can report unknown at its startup modal.
            // Bound that status to worker-launch's startup window, including time spent reading.
            const withinTrustStartup = () => workerLaunchedAt !== undefined
              && Date.now() - workerLaunchedAt <= workerStartupWindowMs;
            if (st === "blocked" || st === "idle" || (st === "unknown" && withinTrustStartup())) {
              // T5: once-per-slot auto-answer when the adapter declares a trust dialog and the pane
              // text matches. tickmarkr created the worktree from the operator's own repo — safe by construction.
              if (!trustAnswered && adapter.trustDialog && driver.sendKey) {
                const sendKey = driver.sendKey.bind(driver);
                try {
                  const readFrame = () => (slot.readScreen ? slot.readScreen() : workerTransport.read(slot, 80));
                  // The worker's ORIGINAL startup deadline, capped by the attempt's, fixed BEFORE the first frame read and
                  // never extended: a dialog first met after it (or an attempt that expires sooner) refuses and pages.
                  const trustDeadline = Math.min((workerLaunchedAt ?? 0) + workerStartupWindowMs, hardDeadline);
                  const paneText = await readFrame();
                  if ((st !== "unknown" || withinTrustStartup()) && matchesTrustDialog(paneText, adapter.trustDialog)) {
                    trustAnswered = true;
                    trustAnsweredSlots.add(slot.id);
                    // Queue row 342 (D-2180): the latch is spent above, before the first key; the shared answer sends
                    // the adapter's key (Claude: a verified Down → re-read → Enter) and never throws. An exhausted held
                    // probe inside its re-read still ends the attempt below, exactly as on the first read.
                    let held: unknown;
                    const answer = await answerTrustDialog({
                      dialog: adapter.trustDialog, frame: paneText, sendKey: (key) => sendKey(slot, key),
                      read: () => readFrame().catch((error: unknown) => { if (error instanceof HeldProbeExhausted) held = error; throw error; }),
                      deadline: trustDeadline,
                    });
                    if (held) throw held;
                    // v1.25 T1: audit trail for live runs — prove the dialog appeared and was answered.
                    recordTrustAnswer(answer);
                    if (answer.outcome === "answered") {
                      const spent = Date.now() - sliceStart;
                      if (spent < slice) await new Promise((r) => setTimeout(r, Math.min(slice - spent, 1_000)));
                      continue; // do not page — keep waiting for the trailer
                    }
                  }
                } catch (error) {
                  if (error instanceof HeldProbeExhausted) throw error;
                  /* read/send failed — fall through to page the operator */
                }
              }
            }
            // T1 (OBS-262): the daemon ACTS on a silent worker before paging anyone. Gate: monotonic
            // tracker silent ≥ the nudge threshold — the herdr status reading (idle/unknown/working)
            // no longer holds the gate hostage; only `blocked` stays page-only (nudging a dialog
            // prompt can't help). One nudge per attempt, then the grace timer owns the conclusion.
            const nudgeable = st !== "blocked" && !!driver.nudge && NUDGEABLE_ADAPTERS.has(adapter.id);
            // T1 review (answer-then-die): `nudgeable` is a per-slice property of the adapter and
            // status — it is NOT "a daemon action is pending". An action is pending only while the
            // nudge can still fire (un-nudged) or its grace window is armed; once the worker
            // ANSWERS, the disarm above clears nudgeDeadline while `nudged` stays latched, and the
            // daemon has nothing left to do — the pane falls back under the fast-kill and page
            // watchdogs like any other, instead of riding the whole rolling window untended.
            const nudgePending = nudgeable && (!nudged || nudgeDeadline !== undefined);

            // OBS-737: disposition for the one fully measured death state. `unknown` alone is not
            // absence (status parsing can fail), and an empty read alone is not absence (a live pane
            // can be quiet); together they are the existing driver-level pane absence witness. The
            // process probe and both worktree observations retain their own third states. Only the
            // explicit conjunction parks; every other state falls through to the unchanged rolling
            // timeout below. Seeded launches are excluded because their process marker is knowingly
            // unmeasurable (armCpuLeg documents that contract above).
            const paneAbsentCandidate = st === "unknown" && paneText.trim().length === 0;
            // A subprocess can exit between waitOutput and read while its stdout is still draining.
            // Confirm emptiness in this same poll before paying for `ps`; then confirm once more
            // after the process probe yielded the event loop. Any bytes or read error withdraw the
            // absence witness, so a fast completed worker cannot be parked in that drain race.
            let paneAbsent = paneAbsentCandidate;
            if (paneAbsent) {
              try {
                const confirmation = await workerTransport.read(slot, PANE_READ_ROWS);
                paneAbsent = confirmation.trim().length === 0;
                if (!paneAbsent) {
                  everHadOutput = true;
                  if (stallProgress.observe({ paneText: confirmation, contextTokens })) lastProgressAt = Date.now();
                }
              } catch (error) {
                if (error instanceof HeldProbeExhausted) throw error;
                paneAbsent = false;
                if (!paneReadHeld) {
                  paneReadHeld = true;
                  noteWorkerLiveness("worker-dead-held", {
                    slot: slot.name, attempt, reason: "pane-read-unreadable",
                    error: error instanceof Error ? error.message : String(error),
                  });
                }
              }
            }
            const processTree = paneAbsent && worktreeSinceLaunch === "unchanged" && !hasSeed
              ? await observeWorkerProcessTree(dispatchScript, wt)
              : "unmeasurable";
            if (processTree === "empty") {
              try {
                const confirmation = await workerTransport.read(slot, PANE_READ_ROWS);
                paneAbsent = confirmation.trim().length === 0;
                if (!paneAbsent) {
                  everHadOutput = true;
                  if (stallProgress.observe({ paneText: confirmation, contextTokens })) lastProgressAt = Date.now();
                }
              } catch (error) {
                if (error instanceof HeldProbeExhausted) throw error;
                paneAbsent = false;
                if (!paneReadHeld) {
                  paneReadHeld = true;
                  noteWorkerLiveness("worker-dead-held", {
                    slot: slot.name, attempt, reason: "pane-read-unreadable",
                    error: error instanceof Error ? error.message : String(error),
                  });
                }
              }
            }
            const worktreeDelta = processTree === "empty"
              && paneAbsent ? await observeWorktreeDelta(taskBase, wt)
              : "unreadable";
            // The first process snapshot can race a just-starting child after the dispatch pane
            // disappeared. Re-read it after the pane and worktree legs have both held: preservation
            // is terminal, so a process appearing in that interval must withdraw the park rather
            // than be orphaned by it. The final worktree recheck remains inside preserveDeadWorker.
            const confirmedProcessTree = worktreeDelta === "unchanged"
              ? await observeWorkerProcessTree(dispatchScript, wt)
              : "unmeasurable";
            // Queue row 108 (D-1619): the transport's own CLOSED fact. A subprocess 'exit' precedes its stdio 'close', so a
            // just-finished worker can look gone — no pane bytes, no process, an unchanged worktree — with its trailer still
            // in flight. Not closed, or a driver with no answer, never parks: the rolling timeout continues, as for every
            // other unproven leg. Pane drivers answer closed (their closure is the pane gone, already required above).
            // ORDER MATTERS: the closed fact is read FIRST, then the pane once more. Closed means every byte is already in
            // the read surface, so an empty read AFTER it proves the worker wrote nothing; the earlier empty reads may
            // predate the close and are not that proof (the stale-empty race this row's own test caught).
            const transport = confirmedProcessTree === "empty" ? await workerTransport.transportState?.(slot) : undefined;
            let drainedEmpty = false;
            if (transport?.closed === true) {
              try {
                const drained = await workerTransport.read(slot, PANE_READ_ROWS);
                drainedEmpty = drained.trim().length === 0;
                if (!drainedEmpty) {
                  everHadOutput = true;
                  if (stallProgress.observe({ paneText: drained, contextTokens })) lastProgressAt = Date.now();
                }
              } catch (error) {
                if (error instanceof HeldProbeExhausted) throw error;
              }
            }
            const deathCertain = paneAbsent
              && processTree === "empty"
              && confirmedProcessTree === "empty"
              && worktreeDelta === "unchanged"
              && transport?.closed === true
              && drainedEmpty;
            if (confirmedProcessTree === "empty" && transport?.closed !== true && !transportHeldNoted) {
              transportHeldNoted = true;
              noteWorkerLiveness("worker-dead-held", {
                slot: slot.name, attempt, reason: transport ? "transport-open" : "transport-unknown", ...(transport ? { transport } : {}),
              });
            }
            if (deathCertain) {
              const preservation = await preserveDeadWorker(wt, taskBase);
              if (!preservation.ref) {
                noteWorkerLiveness("worker-dead-held", {
                  slot: slot.name, attempt, reason: `worktree-${preservation.state}`,
                });
                continue;
              }
              const ref = preservation.ref;
              const reason = `worker is unambiguously dead: pane absent, process tree empty, and worktree unchanged; preserved at ${ref}`;
              deadWorkerPark = { ref, reason };
              journal.append("worktree-preserved", t.id, { ref, ...producerFields(producerNow()) });
              noteWorkerLiveness("worker-dead-held", {
                // row 108 legibility: the transport's closed state, byte count and exit code/signal (a kill shows its signal)
                slot: slot.name, attempt, reason: "unambiguous-worker-death", ref, transport,
              });
              break;
            }
            // T1 review fix: the kill's "no output growth" leg clocks off the RAW growth signals,
            // never lastProgressAt alone — the flat-token rule (stall.ts) deliberately suppresses
            // the re-arm report on row growth once tokens stick, and contextTokens is sticky across
            // read misses, so a metered non-nudgeable adapter (pi) streaming rows under a stale
            // counter presented a frozen lastProgressAt and was killed mid-work. lastRowGrowthAt is
            // recorded on every high-water advance, suppressed or not; token growth already rides
            // lastProgressAt. Either one advancing is output growth.
            const lastOutputGrowthAt = Math.max(stallProgress.lastRowGrowthAt ?? 0, lastProgressAt);
            // Everything the fast-kill can decide from the CHANNEL, evaluated before the CPU leg is
            // asked for a conclusion. The shared CPU reading is consulted at the kill below.
            const fastKillEligible = !nudgePending && !nudgeFailed
              && workerInactivity(lastOutputGrowthAt, sliceNow) >= deadChannelFastKillMs
              && worktreeSinceLaunch === "unchanged";

            // All silent conclusions share the attempt's continuous CPU ledger. A nudge
            // hold or a saturated pane must not reset its history before the stall boundary.
            await armCpuLeg(true);
            // T2 (OBS-264): the liveness triad CONCLUDES the wait on finished work — commits ahead
            // of the task base (this attempt's own AND any carried forward — see the eligibility
            // comment at the dispatch site), a flat worker-tree CPU delta, and >= harvestSilentMs
            // of monotonic tracker silence (defined once, above, and run identically by the print loop).
            // T2 review (material): it carries the SAME nudge hold as the fast-kill below, by the
            // same clause and for the same reason. The CPU leg cannot tell "idle because finished"
            // from "idle because holding an unsubmitted turn in its input box" — both read flat CPU
            // under a silent tracker — and the nudge is the one signal that can. Under the shipped
            // constants (harvest 5m < nudge 10m) an unheld harvest concluded every committed
            // claude-code worker before the rescue could fire, leaving T1's nudge dead code for
            // exactly the committed-and-stalled population OBS-264 is about. Holding concludes at
            // ~14m (nudge + grace) rather than ~36m — nearly all of the OBS-264 win, and a worker
            // that only needed a submit answers with a full trailer instead of partial work.
            // An ANSWERED nudge leaves nothing pending, so the triad governs again; the hold is on a
            // pending daemon ACTION, never on the adapter being nudgeable.
            // OBS-548: an UNDELIVERABLE nudge holds too. A worker inside one long foreground command
            // has no input box, so it is the population that CANNOT be nudged and is also the one
            // most likely to be legitimately silent — letting its delivery failure lift the hold made
            // the failure itself the trigger. `:357-359` already reads a false driver.nudge return as
            // a delivery outcome, "not proof of an unreachable channel"; unreachable is not at rest.
            if (focused?.holdingInactivity) continue;
            if (!nudgePending && !nudgeFailed && await harvestConcludes(workerInactivity(lastProgressAt, sliceNow))) break;
            // T1 (R1 dead-channel fast-kill): no trailer, an unchanged launch tree, and no output growth
            // for the fast-kill window — the channel is dead, so conclude NOW
            // (journaled) and let the existing no-trailer tail classify and route the attempt.
            // The tracker is the growth signal on purpose: raw pane bytes grow on cosmetic repaint
            // (an elapsed "9s"→"10s" lengthens the read and would hide a frozen pane). But the
            // tracker SHARES the read window's ceiling: its row signal saturates once a sample
            // FILLS a PANE_READ_ROWS read on raw lines (blanks/chrome included — see stall.ts),
            // and past that point a flat tracker means "unmeasurable", not "dead". Journal that
            // unreadability once, then let the independent CPU and worktree legs decide: accruing or
            // unreadable CPU preserves the worker; flat CPU beside an unchanged tree may conclude.
            // A saturated row alone is never a death verdict.
            // The triad has NO status exemption: a pane that herdr reports as blocked, idle, working
            // or unknown dies alike once it holds no trailer, an unchanged tree and no growth — waiting the
            // rolling window out on a status reading is exactly the blindness T1 removes. A matched
            // trust dialog is auto-answered above and `continue`s before ever reaching here.
            // The NUDGE gets first crack at a nudgeable pane: the fast-kill holds while the daemon
            // still has an action of its own pending (un-nudged, or inside the grace window) —
            // under the shipped constants (kill 5m < nudge 10m) a delta-less pane would otherwise
            // die before the rescue could ever fire. An ANSWERED nudge leaves nothing pending, so
            // the hold lifts and the triad governs again. Delivery success or failure never
            // supplies worktree evidence: only the immutable launch observation and the current
            // filesystem/git observation answer that clause.
            if (stallProgress.rowSignalSaturated && !rowSaturationHeld) {
              rowSaturationHeld = true;
              journal.append("contact-unreadable", t.id, {
                slot: slot.name, attempt, source: "pane-rows", reason: "row-signal-saturated", concludes: false,
              });
            }
            // OBS-548: the FOURTH leg, and the one the daemon already measured. The three legs above
            // are all channel-side: they say a pane stopped talking. The tree's CPU says whether
            // anything is still WORKING, and the harvest triad forty lines up refuses this
            // conclusion without it. Queue row 231 (D-2119): print-mode harvest additionally checks
            // connections because a remote model turn can have flat CPU. An UNMEASURABLE
            // reading keeps the fail-open contract the probe already states (undefined is never
            // evidence a worker stopped), so on a host whose `ps` cannot be read the fast-kill stands
            // down and the fixed attempt ceiling bounds the hold.
            if (fastKillEligible) {
              const leg = readCpuLeg();
              if (leg.state === "flat") {
                deadChannelKilled = true;
                journal.append("worker-dead", t.id, {
                  slot: slot.name, attempt, silentMs: workerInactivity(lastOutputGrowthAt, sliceNow),
                  cpuMs: leg.cpu.ms, cpuResolutionMs: leg.cpu.resolutionMs,
                  source: trackedDriver.readSource ?? "driver.read",
                });
                break;
              }
              if (!cpuHeld) {
                cpuHeld = true;
                noteWorkerLiveness("worker-dead-held", {
                  slot: slot.name, attempt, reason: leg.state === "accruing" ? "cpu-accruing" : "cpu-unmeasurable",
                });
              }
            }
            const stallCpu = readCpuLeg();
            heldLegs = [
              ...(stallProgress.rowSignalSaturated ? ["quota:row-signal-saturated", "stall:row-signal-saturated"] : []),
              ...(stallCpu.state !== "flat" ? [`stall:cpu-${stallCpu.state}`] : []),
              ...(nudgeFailed || nudgePending ? ["quota:nudge", "stall:nudge"] : []),
              ...(worktreeSincePriorRead === "unreadable" ? ["stall:worktree-unreadable"] : []),
            ];
            if (workerInactivity(lastProgressAt, sliceNow) >= stallWindowMs && heldLegs.length === 0) {
              timedOut = true;
              break;
            }
            if (nudgeable && !nudged && workerInactivity(lastProgressAt, sliceNow) >= nudgeAfterSilentMs) {
              nudged = true;
              // T1 review: a false return is a driver-delivery outcome (missing pin, readiness
              // stable-frame timeout, read-back hiccup), not proof of an unreachable channel — so
              // one failure is a flake class, retried once in-slice after a short settle. Only a
              // failed RETRY condemns the channel. Both failures happen inside this slice, so the
              // latch stays immediate and exactly one failure is journaled per attempt.
              let delivered = await driver.nudge!(slot, WORKER_NUDGE_MESSAGE).catch((error) => { noteDriverUnreadable(error); return false; });
              if (!delivered) {
                await new Promise((r) => setTimeout(r, NUDGE_REDELIVER_MS));
                delivered = await driver.nudge!(slot, WORKER_NUDGE_MESSAGE).catch((error) => { noteDriverUnreadable(error); return false; });
              }
              if (delivered) {
                // absorb the nudge's own echo BEFORE arming the grace timer — post-nudge progress
                // is measured against this baseline, not against the echo.
                const echo = await workerTransport.read(slot, PANE_READ_ROWS).catch((error) => { noteDriverUnreadable(error); return undefined; });
                if (echo !== undefined) stallProgress.observe({ paneText: echo, contextTokens });
                nudgeDeadline = Date.now() + workerNudgeGraceMs;
                journal.append("worker-nudge", t.id, { slot: slot.name, attempt });
              } else {
                // Delivery failure is journal evidence about the daemon's contact attempt only.
                // The fast-kill's worktree clause remains wholly filesystem/git-derived above.
                nudgeFailed = true;
                journal.append("worker-nudge-failed", t.id, { slot: slot.name, attempt, cause: "delivery-refused-or-unconfirmed" });
              }
            }
            if (!stallProgress.rowSignalSaturated && readCpuLeg().state === "flat" && nudged && nudgeDeadline !== undefined && sliceNow >= nudgeDeadline && workerInactivity(lastProgressAt, sliceNow) >= workerNudgeGraceMs) {
              // grace spent, still no post-nudge progress: re-harvest once (the trailer may have
              // landed between polls), then conclude the wait as a stall NOW — the consult sees the
              // un-answered nudge instead of the remainder of the window.
              const finalPane = await workerTransport.read(slot, PANE_READ_ROWS).catch((error) => { noteDriverUnreadable(error); return undefined; });
              if (finalPane === undefined) continue;
              nudgeDeadline = undefined;
              output = finalPane;
              finished = sampleTrailer(output);
              const exit = exitRe.exec(output);
              if (finished || (exit && !(trailerFrames && new RegExp(trailerPattern(nonce)).test(output)))) {
                exitCode = exit ? Number(exit[1]) : null;
                processExited = exit !== null;
                await sampleContext();
                break;
              }
              journal.append("worker-nudge-expired", t.id, { slot: slot.name, attempt, graceMs: workerNudgeGraceMs });
              timedOut = true;
              break;
            }
            // Unlatched page (T1): the page DECISION fires and is journaled every slice the
            // operator is the right actor — i.e. the nudge path doesn't own it (non-allowlisted
            // adapter, no nudge surface, or a blocked dialog) or the nudge was attempted and
            // FAILED. A nudgeable worker below the silence threshold waits for its nudge; a
            // DELIVERED nudge's pending grace suppresses the page — the daemon already acted. An
            // ANSWERED nudge has no action pending (the disarm cleared the deadline), so a pane
            // that then reads blocked/idle is the operator's again.
            // Delivery is unlatched too: the operator is notified again on a status change or
            // once pageRepeatMs elapses, so a missed first page is not the last one.
            const pageable = (st === "blocked" || st === "idle")
              && (!nudgePending || nudgeFailed);
            // OBS-1006: the row is appended INSIDE the delivery guard — one row per page delivered, never
            // one per slice — and it carries how many pageable slices were suppressed since the last one.
            if (pageable) {
              if (st !== lastPagedStatus || sliceNow - lastPagedAt >= pageRepeatMs) {
                journal.append("operator-page", t.id, { slot: slot.name, attempt, status: st, suppressed: pagesSuppressed });
                pagesSuppressed = 0;
                lastPagedStatus = st;
                lastPagedAt = sliceNow;
                const why = st === "blocked" ? "is blocked on a prompt — approve in its pane" : "looks idle without finishing — check its pane";
                await driver.notify(`tickmarkr ${runId}: ${slot.name} ${why}`, { tier: "attention" });
              } else {
                pagesSuppressed++;
              }
            }
            // a dead pane or a false-positive marker display returns fast — sleep the unspent slice, never hot-spin
            const spent = Date.now() - sliceStart;
            if (spent < slice) await new Promise((r) => setTimeout(r, Math.min(slice - spent, 1_000)));
          }
          // A wait that concludes on a clean slice's read (trailer, exit, startup failure) has contact back too.
          if (!driverProbeFailed) noteContactReadable();
          if (!startupFailure && !finished && exitCode === null && !turnOver) {
            // OBS-1108: the hard deadline ended an attempt whose contact was still latched (its last
            // probe failed). That is contact loss, not a stall: keep the one infra park and the preserved
            // worktree instead of the hard-timeout classification and its repair charge.
            if (contactLost && driverProbeFailed && Date.now() >= hardDeadline) {
              throw new ContactUnreadableExhausted(`contact with ${slot.name} unreadable for ${Date.now() - contactLost.since}ms, still latched at the attempt's hard deadline after ${contactLost.retries} retries`);
            }
            // timed out (or only ever saw false positives): harvest whatever the pane holds now
            hardTimedOut = Date.now() >= hardDeadline;
            timedOut ||= hardTimedOut;
            if (hardTimedOut) journal.append("worker-hard-timeout", t.id, { slot: slot.name, attempt, heldLegs });
            try {
              output = await workerTransport.read(slot, PANE_READ_ROWS);
            } catch (error) {
              if (error instanceof HeldProbeExhausted) throw error;
              // The poll loop already recorded the unreadable pane. Retain the last readable bytes
              // so this ambiguous path still reaches the ordinary timeout/consult backstop.
            }
            finished = sampleTrailer(output);
            const exit = exitRe.exec(output);
            exitCode = exit ? Number(exit[1]) : null;
            processExited = exit !== null;
          }
          if (finished && !trailerFrames) {
            await workerTransport.waitAgentStatus(slot, "idle", 5_000).catch(noteDriverUnreadable);
            const settled = await workerTransport.read(slot, PANE_READ_ROWS).catch((error) => { noteDriverUnreadable(error); return output; });
            if (sampleTrailer(settled)) output = settled;
          }
          // T5 / OBS-111: an interactive harvest can race the TUI's final paint. When the pane
          // contains the nonce token but the JSON hasn't balanced yet, settle and re-read through
          // the existing pane-read seam once or twice before recording a malformed-trailer cause.
          // A turn that ended on a broken trailer had stopped painting: there is no final paint to wait for.
          if (interactive && !startupFailure && !turnOver) {
            const stallWindowMs = taskTimeoutMinutes * 60_000;
            const settleDeadline = attemptStart + stallWindowMs;
            const settleDelayMs = 1_000;
            const maxSettleRetries = 2;
            let settleTries = 0;
            settleParsed = adapter.parse(output, nonce);
            while (settleParsed.cause === "malformed-verdict" && settleTries < maxSettleRetries) {
              const remaining = settleDeadline - Date.now();
              if (remaining <= 0) break;
              await new Promise((r) => setTimeout(r, Math.min(settleDelayMs, remaining)));
              output = await workerTransport.read(slot, PANE_READ_ROWS);
              trailerFrames?.sample(output, new RegExp(trailerPattern(nonce)).test(output));
              settleParsed = adapter.parse(output, nonce);
              settleTries++;
            }
            if (settleParsed.cause !== "malformed-verdict") {
              finished = settleParsed.cause === undefined && (!trailerFrames || trailerFrames.settled);
            }
          }
        }
      } else {
        try {
          checkNodeRuntimes();
          await workerTransport.run(slot, paneDispatchCommand(dispatchScript));
        } catch (error) {
          if (!(error instanceof DeliveryReadinessError)) throw error;
          if (await handleDeliveryReadiness(error)) continue attempts;
          return;
        }
        await noteLaunched();
        // OBS-54: headless workers have the same output-inactivity budget as visible panes.
        // Queue row 233 (D-2130): print progress is the driver's received-byte count, never a row
        // high-water over the bounded tail; a driver reporting no count keeps the row measure.
        const stallWindowMs = attemptStallMs;
        const hardDeadline = attemptDeadline;
        const completionTrailer = new RegExp(trailerPattern(nonce));
        const initialPane = await workerTransport.read(slot, 500);
        let trailerSeen = completionTrailer.test(initialPane);
        startupFailure = startupFailureInWindow(initialPane, workerLaunchedAt);
        let everHadOutput = initialPane.length > 0;
        const stallProgress = new StallProgressTracker();
        stallProgress.observe({ paneText: initialPane, receivedBytes: (await workerTransport.transportState?.(slot))?.bytes, seedSubmitted: true, contextTokens });
        let lastProgressAt = Date.now();
        // Row 364; D-2184 add.31/add.44: keep the CPU leg continuous before the first silence boundary.
        await armCpuLeg(true);
        readCpuLeg();
        let stallHoldNoted = false;
        finished = false;
        // T2 review (material): the exit marker proves the PROCESS EXITED, never that the worker
        // emitted a trailer — the two were the same flag here, so a headless worker that committed
        // and exited cleanly without one entered the tail as finished:true, skipping the harvest
        // synthesis entirely and reaching gates with the worker's own ok:false and no
        // worker-result-harvested row. The interactive site has always kept them apart (`finished`
        // there is the trailer regex; the exit marker only sets exitCode), and the cause taxonomy
        // already names this shape "clean-exit-no-trailer" — unreachable in print mode until now.
        while (!startupFailure && !trailerSeen && Date.now() < hardDeadline) {
          fatalStop.signal.throwIfAborted();
          executionSignal()?.throwIfAborted();
          const silentMs = workerInactivity(lastProgressAt);
          if (silentMs >= stallWindowMs && !focused?.holdingInactivity) {
            const reading = await readOwnedProcessLiveness(readOwnedProcessGroup(groupFile), readCpuLeg(), hardDeadline - Date.now());
            if (Date.now() >= hardDeadline) break;
            if (reading.state === "silent" && !focused?.holdingInactivity) { timedOut = true; break; }
            const leg = reading.state === "live" ? reading.leg : "unmeasurable";
            heldLegs = [`stall:${leg}`];
            if (!stallHoldNoted) {
              stallHoldNoted = true;
              journal.append("worker-stall-held", t.id, { slot: slot.name, attempt, leg, silentMs });
            }
          }
          const remaining = Math.min(silentMs >= stallWindowMs ? BLOCKED_POLL_MS : stallWindowMs - silentMs, hardDeadline - Date.now());
          let slice = Math.min(BLOCKED_POLL_MS, Math.max(100, Math.min(stallWindowMs / 2, remaining)));
          const startupLeft = workerLaunchedAt === undefined
            ? 0
            : workerStartupWindowMs - (Date.now() - workerLaunchedAt);
          if (startupLeft > 0) slice = Math.min(slice, Math.max(1, startupLeft));
          if (!everHadOutput) {
            const earlyLeft = earlyLaunchLivenessMs - workerInactivity(attemptStart);
            if (earlyLeft > 0) slice = Math.min(slice, earlyLeft);
          }
          // T2 (OBS-264): same probe cadence the interactive loop uses — see harvestSliceMs.
          slice = Math.min(slice, harvestSliceMs(workerInactivity(lastProgressAt)));
          slice = Math.min(slice, remainingExecutionMs() ?? slice);
          // Queue row 391: a worker whose tab was closed may have answered first, so what it printed is read before its end counts.
          let gone: HcError | undefined;
          const matched = await workerTransport.waitOutput(slot, `TICKMARKR_EXIT_${nonce}:\\d`, slice, { regex: true })
            .catch((error: unknown) => { if (!seatIsGone(error)) throw error; gone = error; return false; });
          if (Date.now() >= hardDeadline) break;
          if (matched) {
            processExited = true;
            break;
          }
          const paneText = await workerTransport.read(slot, 500);
          // The hold protects a live turn. Completion releases every holding leg before another probe.
          trailerSeen = completionTrailer.test(paneText);
          if (trailerSeen) break;
          if (gone) {
            checkNodeRuntimes();
            await captureWorkerStream(wt, journal.dir, t.id, streamOrdinal(), { ...trackedDriver, ...workerTransport }, slot, paneText);
            throw gone;
          }
          if (paneText.length > 0) everHadOutput = true;
          if (startupFailureInWindow(paneText, workerLaunchedAt)) {
            startupFailure = true;
            break;
          }
          if (!everHadOutput && !focused?.holdingInactivity && workerInactivity(attemptStart) >= earlyLaunchLivenessMs) {
            earlyLaunchDead = true;
            break;
          }
          await sampleContext();
          if (stallProgress.observe({ paneText, receivedBytes: (await workerTransport.transportState?.(slot))?.bytes, contextTokens })) lastProgressAt = Date.now();
          // Queue row 231 (D-2119): print mode adds a fresh owned-group connection reading to the
          // silence/commits/CPU triad; a quiet remote model turn can hold a connection with flat CPU.
          // No nudge hold here, deliberately: print mode has no nudge surface at all (no pane to
          // steer, driver.nudge is never consulted on this path), so there is no pending daemon
          // action for the triad to preempt — the asymmetry with the interactive call site above is
          // the absence of the thing being held for, not an oversight.
          if (!focused?.holdingInactivity && await harvestConcludes(workerInactivity(lastProgressAt))) break;
        }
        output = await workerTransport.read(slot, 500);
        exitCode = Number(exitRe.exec(output)?.[1] ?? 1);
        // Completion is the trailer, exactly as in the interactive loop. A process that exited
        // without one is finished:false with a non-null exitCode — the harvest synthesis then owns
        // it when the worktree carries work, and classifyWorkerResultCause names it otherwise.
        // Row 364; D-2185 add.20: the nonce trailer ends the turn even if its process stays alive.
        finished = completionTrailer.test(output);
        hardTimedOut = !startupFailure && !finished && !processExited && Date.now() >= hardDeadline;
        timedOut = !processExited && !finished && (timedOut || hardTimedOut);
        if (hardTimedOut) journal.append("worker-hard-timeout", t.id, { slot: slot.name, attempt, heldLegs });
      }
      } finally {
        try { if (focused) await closeFocusedAttempt(t.id); }
        finally { await cpuAccountant?.stop(); }
      }
      if (processExited && !finished && !startupFailure) {
        // A failing CLI can print its banner and exit between polls.
        startupEvidence = startupDetector.sample(cliText(output), workerLaunchedAt);
        startupFailure = startupEvidence !== undefined;
      }
      // OBS-1169: the final pane read decides, at exit, whether the prefix is still the CLI's own startup.
      const bootstrapEvidence = processExited ? bootstrapDetector.sample(cliText(output), workerLaunchedAt) : undefined;
      // SPEND-01; row 364; D-2185 add.21/add.22: print and interactive workers may flush their
      // session store after the trailer. Drain the bounded exit grace before the reap and post-hoc
      // disk read; a completion trailer releases liveness holds, including at the hard deadline.
      if (finished && !exitRe.test(output)) {
        if (await workerTransport.waitOutput(slot, `TICKMARKR_EXIT_${nonce}:\\d`, 2_000, { regex: true }).catch(noteDriverUnreadable)) {
          output = await workerTransport.read(slot, 500);
          processExited = true;
          exitCode = Number(exitRe.exec(output)?.[1] ?? 1);
        }
      }
      // Free availability reroutes deliberately reuse the charged-attempt ordinal. Stream artifacts
      // cannot: every dispatch owns bytes that must remain independently recoverable, so streamOrdinal derives the
      // append-only dispatch ordinal from the journal instead of overwriting an earlier a<n>.out.
      const streamAttempt = streamOrdinal();
      checkNodeRuntimes(childCouldNotStart({ code: exitCode }) || /\[tickmarkr subprocess error\]/.test(output));
      const capturedStream = await captureWorkerStream(wt, journal.dir, t.id, streamAttempt, { ...trackedDriver, ...workerTransport }, slot, output);
      output = withoutSecretsOf(output, secretsOf(wt, gitSync));
      // An interactive settle already selected the bounded parse it is allowed to use. Every other
      // path parses the common final stream snapshot — notably envelope adapters whose trailer is
      // encoded and therefore invisible to the raw wait regex. Keep `output` bounded: every text
      // classifier below retains its pre-artifact tail surface.
      const known = secretsOf(wt, gitSync);
      let result = settleParsed ? JSON.parse(JSON.stringify(settleParsed), (_name, value: unknown) => typeof value === "string" ? withoutSecretsOf(value, known) : value) as WorkerResult : adapter.parse(capturedStream.output, nonce);
      const unsettledTrailer = trailerFrames && !trailerFrames.settled && !turnOver
        && (trailerFrames.busyMarkersSeen.size > 0 || new RegExp(trailerPattern(nonce)).test(capturedStream.output));
      if (unsettledTrailer) {
        result = { ok: false, summary: `premature-idle: trailer did not settle; busy markers: ${[...trailerFrames.busyMarkersSeen].join(", ") || "awaiting two idle samples"}`, deviations: [], raw: output };
      }
      const failureText = adapter.failureText?.(capturedStream.output);
      const adapterCause = result.cause;
      // Law 46: there is one completion fact. A classified adapter result with no parse-failure cause
      // means its decoder found the nonce-bound trailer even when the raw JSON envelope escaped it.
      const workerFinished = !startupEvidence && !(!interactive && hardTimedOut) && !unsettledTrailer && (finished || adapterCause === undefined);
      finished = workerFinished;
      const adapterStartupFailure = adapterCause === "startup-failure";
      const paneSaid = cliText(output);
      const cliSaid = failureText === undefined ? paneSaid : cliText(failureText);
      const workerCause = startupEvidence ? "startup-failure"
        : !interactive && hardTimedOut ? "hard-timeout"
        : unsettledTrailer ? "premature-idle"
        : adapterStartupFailure ? "startup-failure"
        : classifyWorkerResultCause({ output: cliSaid, ok: result.ok, finished: workerFinished, exitCode, summary: result.summary, timedOut, deadChannel: deadChannelKilled });

      // OBS-897/889(4): neither a timeout/quiet-harvest nor a trailer is a verdict on a tree while
      // its writer remains alive. Reap through the same driver lifecycle every execution surface
      // already implements, then (and only then) permit commitsAheadOf/gates below to read the tree.
      // A failed reap is a stall disposition, never permission to gate a moving branch.
      let reapFailure: string | undefined;
      if (!processExited && !deadWorkerPark) {
        try {
          await closeSlot(slot);
          if (!workerFinished) {
            const producer = producerNow();
            const ref = await preserveWorktree(wt, producer);
            if (ref) {
              // The snapshot has its own ref and leaves HEAD unchanged. Bind it before any retry.
              journal.append("worktree-preserved", t.id, { ref, attempt, workerDispatchOrdinal, nonce, launchHead, ...producerFields(producer) });
              reapedWorktreeRef = ref;
            }
          }
        } catch (error) {
          // Row 412 (D-2187 add.156): preserve's unknown registration parks infra, never a stall
          if (error instanceof WorktreeInfraError) throw error;
          reapFailure = error instanceof Error ? error.message : String(error);
        }
      } else {
        // A worker that exited cleanly can still leave a census the reap cannot read. That is the
        // same stall disposition as above, never a silent task failure; a kept slot is recorded
        // first so run end still closes it (public CI 37324617042, D-1278).
        try {
          if (keepOpen && (workerFinished || processExited || driver.id !== "subprocess")) {
            keptSlots.push(slot);
            supersededWorkerSlot = slot;
            await reapWorker(slot);
          } else {
            await closeSlot(slot);
          }
        } catch (error) {
          reapFailure = error instanceof Error ? error.message : String(error);
        }
      }
      // Count only after cleanup and before the first possible retry row. An
      // unreadable range never supplies the zero required for a refund.
      const range = reapFailure || deadWorkerPark ? undefined : await shGit(`git rev-list --count ${shq(launchHead)}..HEAD`, wt);
      checkNodeRuntimes();
      const commitsAhead = range?.code === 0 && /^\d+$/.test(range.stdout.trim()) ? Number(range.stdout) : undefined;
      if (!reapFailure && !deadWorkerPark && !workerFinished && (!processExited || startupEvidence)) {
        // Row 571: cleanup is complete. Publish the bound disposition before either terminal
        // observation, so a restart at any later row cannot harvest this launch's carried work.
        if (startupEvidence) {
          const channel = channelKey(assignment);
          journal.append("channel-suspect", t.id, { attempt, workerDispatchOrdinal, channel, nonce, launchHead, evidence: startupEvidence, commitsAhead });
          suspectChannels.add(channel);
        }
        journal.append("worker-reaped-before-harvest", t.id, {
          slot: slot.name, attempt, cause: hardTimedOut && !startupEvidence ? "hard-timeout" : workerCause ?? "stall-timeout",
          ...reapReports.get(slot),
          ...(hardTimedOut && !startupEvidence ? { heldLegs } : {}),
          ...(startupEvidence ? { evidence: startupEvidence } : {}),
        });
      }
      if (retryMode === "resume") {
        const transcript = readSessionTranscript(sessionId);
        const identity = resumeBaseline === null || transcript === null
          ? "unknown" : transcript.bytes > resumeBaseline.bytes ? "confirmed" : "unconfirmed";
        journal.append("worker-resume-identity", t.id, {
          sessionId, attempt, workerDispatchOrdinal, identity,
          baselineBytes: resumeBaseline?.bytes ?? null, observedBytes: transcript?.bytes ?? null,
          // This is evidence of file growth, not an independent runtime identity handshake.
          assumption: "external runtime appends to the requested session's own transcript",
        });
      }
      // SPEND-01: usage from the harness's own cwd-keyed structured store, read POST-HOC from disk —
      // `wt` is this task's private worktree, so the path is unique; the read is sliced to records
      // stamped at/after this attempt's dispatch instant. Never the harvested pane text, never the
      // parsed worker trailer. No interactive branch: a TUI writes the same store. undefined ⇒ unmetered.
      // SPEND-02: fold this attempt's slice into the task accumulator only when it's a real observation —
      // an absent record leaves `tokens`/`metered` untouched (never a materialized zero).
      const attemptUsage = adapter.collectUsage?.(wt, attemptStart);
      if (attemptUsage) {
        tokens = addUsage(tokens, attemptUsage);
        if (!startupEvidence || reapFailure) metered++;
      }
      // An unreadable cleanup outranks a dead-worker park: only the reapFailure park re-verifies the census.
      if (deadWorkerPark && !reapFailure) {
        await park(
          t, deadWorkerPark.reason, "stall", assignment, attempt + 1, startMs,
          gateFails, consults, tokens, metered, retryMode, { ref: deadWorkerPark.ref },
        );
        return;
      }
      // Row 364; D-2185 add.19: persist the live attribution fact once for history and replay.
      const daemonKilled = !processExited && !workerFinished && (workerCause === "stall-timeout" || workerCause === "hard-timeout");
      journal.append("worker-result", t.id, {
        attempt, workerDispatchOrdinal, commitsAhead, ...(!workerFinished ? { nonce, launchHead } : {}),
        ok: result.ok, summary: result.summary, deviations: result.deviations, ...(result.problem ? { problem: result.problem } : {}), finished: workerFinished, exitCode,
        mode: interactive ? "interactive" : "print", stream: capturedStream.path, streamSha256: capturedStream.sha256,
        ...(daemonKilled ? { daemonKilled: true } : {}),
        ...(workerCause ? { cause: workerCause } : {}),
      });
      if (reapFailure) {
        await park(
          t, `worker could not be reaped before harvest: ${reapFailure}`, "stall", assignment,
          attempt + 1, startMs, gateFails, consults, tokens, metered, retryMode,
          { reapFailure },
        );
        return;
      }
      const refundable = !workerLaunchSpent(journal.read(), t.id);
      const retryRepair = refundable && repairRouting.pending;
      if (startupEvidence) {
        if (attemptUsage && !refundable) metered++;
        if (!retryRepair && !skipSuspect()) {
          await park(t, suspectExhaustion(), "reroute-exhausted", assignment, attempt + Number(!refundable), startMs, gateFails, consults, tokens, metered, retryMode);
          return;
        }
        if (refundable) attempt--;
        continue;
      }
      // T2 review (routing precedence): provider-death, quota and dead-channel classification
      // derive from ONE rule — the worker's OWN outcome, workerFinished and this PRE-HARVEST
      // parse — never from the synthesized result below. A worker that committed and then walled
      // (provider outage, quota banner, dead CLI) must still route; the harvest synthesis only
      // decides whether THIS attempt's worktree goes to gates, and when routing wins instead, the
      // commits survive via the existing commitsToCarry/cherryPickCommits carry-forward.
      if (workerFinished && !result.ok && await dispositionScopeRed(t, [], assignment, attempt,
        startMs, gateFails, consults, tokens, metered, retryMode, await treeOrDiffPaths(taskBase, wt))) return;
      if (!workerFinished && !processExited && (timedOut || deadChannelKilled || quotaBannerKilled)) {
        const seat = channelKey(assignment);
        stallReaps = stallSeat === seat ? stallReaps + 1 : 1;
        stallSeat = seat;
        if (stallReaps >= 2) {
          const producer = producerNow();
          const ref = await preserveWorktree(wt, producer);
          if (ref) journal.append("worktree-preserved", t.id, { ref, ...producerFields(producer) });
          await park(t, `two consecutive stall reaps without a gate on seat ${seat}`, "stall", assignment,
            attempt + 1, startMs, gateFails, consults, tokens, metered, retryMode, { seat, stallReaps });
          return;
        }
      } else { stallReaps = 0; stallSeat = undefined; }
      // OBS-1169: a CLI that died in its own bootstrap never read the brief. Startup-owned evidence
      // (known bootstrap text in the startup prefix StartupFailureDetector owns: inside the window, before
      // any tool frame or input box, in an unsaturated read), and only when it exited nonzero with no
      // parsed trailer and no commit of its own: the carried commits
      // beneath launchHead are an earlier attempt's, and harvesting them would replay that attempt's
      // red as a second fingerprint occurrence. One same-channel retry after a bounded backoff charges
      // no attempt, repair or fingerprint; after that the whole adapter shares the broken bootstrap,
      // so its channels are escalated away from and the existing failover moves on or parks infra.
      const bootstrap = !workerFinished && exitCode !== null && exitCode !== 0 && bootstrapEvidence
        && refundable ? bootstrapEvidence.matchedBytes : undefined;
      if (bootstrap) {
        const from = channelKey(assignment);
        const retries = requeuesOn("bootstrap-retry", from);
        if (retries < BOOTSTRAP_RETRY_CAP) {
          journal.append("bootstrap-retry", t.id, {
            attempt, retry: retries + 1, of: BOOTSTRAP_RETRY_CAP, channel: from, assignment,
            matched: bootstrap, exitCode, backoffMs: bootstrapBackoffMs,
          });
          await new Promise((r) => setTimeout(r, bootstrapBackoffMs));
          attempt--;
          continue;
        }
        const reason = `vendor escalated: ${assignment.adapter} bootstrap failed on ${from}`;
        escalateAdapter(assignment.adapter, reason);
        let next: Assignment | null = null;
        if (!repairRouting.pending) next = failover("bootstrap-failover", journaledSoFar);
        else if (!repairRouting.uphold) {
          // The refund row records the chosen destination. Evaluate it with the routing state
          // that this failed bootstrap is about to leave unspent.
          const routed = await chooseRepairRoute(repairRouting.source, wt, taskBase, reapedWorktreeRef ?? "HEAD", false, "failover", journaledSoFar);
          if ("assignment" in routed) next = routed.assignment;
        }
        // `toAssignment` and `reason` let a resume replay this routing disposition, not only its refund.
        journal.append("bootstrap-failover", t.id, {
          from, to: next ? channelKey(next) : null, ...(next ? { toAssignment: next } : {}), matched: bootstrap, retries,
          escalated: [...vendorEscalated].filter(([, why]) => why === reason).map(([k]) => k), reason,
        });
        if (repairRouting.pending) {
          // Re-evaluate the subject and exclusions at dispatch after refunding the repair turn.
          attempt--;
          continue;
        }
        if (next) {
          await driver.notify(`tickmarkr ${runId}: ${t.id} bootstrap failover`, { tier: "attention" });
          if (!keepForever) {
            const idx = keptSlots.indexOf(slot);
            if (idx >= 0) {
              keptSlots.splice(idx, 1);
              try { await closeSlot(slot); } catch { /* cosmetic — reconcile is the backstop */ }
            }
            if (supersededWorkerSlot === slot) supersededWorkerSlot = undefined;
          }
          assignment = next;
          tried.push(channelKey(next));
          attempt--; // the dead bootstrap bought no worker turn
          continue;
        }
        await park(t, `${from} failed at bootstrap after ${retries} same-channel retry and no eligible channel remains${poolExhaustion(t, cfg)}`, "infra",
          assignment, attempt, startMs, gateFails, consults, tokens, metered, retryMode, { cause: "bootstrap", channel: from, retries });
        return;
      }
      const preHarvestResult = result;
      // T2 (OBS-264): recognize committed no-trailer work BEFORE any no-trailer streak, provider,
      // quota or dead-channel routing. Gates never trusted the trailer, so this successful synthesis
      // must enter exactly where a worker-claimed ok enters. Preserve the parsed worker truth in the
      // worker-result row above and name the synthesized gate input in its own harvested event.
      let harvestedCommits: string[] = [];
      if (!workerFinished) {
        harvestedCommits = await commitsAheadOf(taskBase, wt);
        if (harvestedCommits.length > 0) {
          result = { ok: true, summary: HARVESTED_RESULT_SUMMARY, deviations: [], raw: output };
          finished = true;
          checkNodeRuntimes();
          journal.append("worker-result-harvested", t.id, {
            attempt, commits: harvestedCommits, summary: HARVESTED_RESULT_SUMMARY, source: "harvest",
          });
        }
      }
      // T2 review: provider-death is the THIRD routing branch that must read the pre-harvest
      // outcome — the synthesis must not null it. A worker that committed and then printed the
      // outage banner without exiting (workerFinished false, so the harvest fires) still takes
      // the capped same-channel requeue below; nulling the cause here would skip that branch and
      // let classifyDeadChannel(preHarvestResult) demote the channel run-wide on a transient blip.
      const cause = harvestedCommits.length > 0 && workerCause !== "provider-death" ? undefined : workerCause;
      // T2 review (family): the no-trailer streak is accounted on the SAME ONE rule the routing
      // branches above use — workerFinished and the PRE-HARVEST parse — never the synthesized
      // result. A channel that commits but never emits a parseable trailer still burned a
      // no-trailer window (OBS-57): the synthesis decides whether THIS worktree goes to gates, it
      // never certifies the channel. Reading the synthesized `finished`/`ok` here reset the streak
      // on every harvest, so a CLI that produces commits and swallows every trailer was immune to
      // the two-window demotion and stayed first pick for the rest of the run.
      // Q-1 (OBS-926): BOTH branches read the same tail — a print stream tested whole failed a
      // pinned codex worker over for a diff line number (`429:`) 41 985 bytes before EOF and for
      // this repository's own fixture prose. The matched bytes and their stream offset ride the
      // row so a false positive is legible from the record alone.
      const quotaMatch = (interactive ? !workerFinished : (!workerFinished && exitCode !== 0))
        ? quotaSignal(failureText === undefined ? stallSnapshotBannerRows(paneSaid) : cliSaid)
        : null;
      // OBS-1161: transient capacity reads the SAME tail under the same guards — a live idle banner
      // and a no-trailer capacity exit classify identically — through the parse-boundary rule that a
      // parsed verdict (either way) is work, so a trailer QUOTING the phrase never lands here.
      const capacityMatch = !quotaMatch && (interactive ? !workerFinished : (!workerFinished && exitCode !== 0))
        ? classifyTransientCapacity({ ...preHarvestResult, raw: failureText === undefined ? stallSnapshotBannerRows(paneSaid) : cliSaid })
        : null;
      // Q-1: a graph pin is an operator instruction — a quota match ALONE never overrides it; only a
      // channel-attributed error (auth/setup/outage/timeout, the typed dead-channel classes) may.
      const pin = t.routingHints?.pin;
      const onPin = !!pin && assignment.adapter === pin.via && assignment.model === pin.model;
      const channelError = quotaMatch && onPin ? classifyDeadChannel({ ...preHarvestResult, raw: cliSaid }) : undefined;
      const pinRefusesQuota = !!quotaMatch && onPin && !channelError;
      // a refused quota window is not a no-trailer verdict on the pinned channel: counting it would
      // demote the pin two tails in and the demotion re-dispatch would move the task off it.
      // Queue row 396 (D-2187 add.25): a harvested window's decision waits for its gate round.
      checkNodeRuntimes();
      noTrailerStreak.window(t.id, channelKey(assignment), {
        certifies: preHarvestResult.ok && workerFinished,
        counts: !workerFinished && cause !== "provider-death" && !pinRefusesQuota && !capacityMatch,
        harvested: harvestedCommits.length > 0,
      });

      // A requeue can keep the seat, but only a refundable turn keeps its attempt number.
      if (cause === "provider-death" && providerDeathRequeues < PROVIDER_DEATH_REQUEUE_CAP) {
        providerDeathRequeues++;
        journal.append("provider-death-requeue", t.id, { attempt, requeue: providerDeathRequeues, channel: channelKey(assignment), assignment });
        await new Promise((r) => setTimeout(r, PROVIDER_DEATH_BACKOFF_MS));
        if (refundable) attempt--;
        continue;
      }

      // OBS-1161: transient capacity → bounded same-seat requeue with backoff, then a same-floor
      // failover exactly like quota — but the seat is NEVER demoted or
      // excluded: it is busy, not dead, and a later task may find it free. The budget is read from
      // the journal, never a loop-local counter, so a resume continues the count it left off at.
      if (capacityMatch) {
        const from = channelKey(assignment);
        const requeues = requeuesOn("capacity-requeue", from);
        const source = capacityBannerKilled ? "banner" : "exit";
        if (requeues < CAPACITY_REQUEUE_CAP) {
          journal.append("capacity-requeue", t.id, {
            attempt, requeue: requeues + 1, of: CAPACITY_REQUEUE_CAP, channel: from, assignment,
            matched: capacityMatch[0], source, backoffMs: capacityBackoffMs,
          });
          await new Promise((r) => setTimeout(r, capacityBackoffMs));
          if (refundable) attempt--;
          continue;
        }
        const next = retryRepair ? null : failover("capacity-failover");
        journal.append("capacity-failover", t.id, {
          from, to: next ? channelKey(next) : null, matched: capacityMatch[0], source, requeues, cause: "capacity",
          ...(retryRepair ? { repairContinues: true } : {}),
        });
        if (retryRepair) {
          attempt--;
          continue;
        }
        if (next) {
          await driver.notify(`tickmarkr ${runId}: ${t.id} capacity failover`, { tier: "attention" });
          if (!keepForever) {
            const idx = keptSlots.indexOf(slot);
            if (idx >= 0) {
              keptSlots.splice(idx, 1);
              try { await closeSlot(slot); } catch { /* cosmetic — reconcile is the backstop */ }
            }
            if (supersededWorkerSlot === slot) supersededWorkerSlot = undefined;
          }
          assignment = next;
          tried.push(channelKey(next));
          continue;
        }
        await park(t, `capacity exhausted on ${from} after ${requeues} requeues and no eligible channel at floor${poolExhaustion(t, cfg)}`, "quota",
          assignment, attempt + 1, startMs, gateFails, consults, tokens, metered, retryMode, { cause: "capacity", channel: from, requeues });
        return;
      }

      // quota exhaustion → failover within floor; does NOT consume the ladder (spec §4)
      // print: guarded on exit code — exit-0 output that merely MENTIONS "rate limit" must not failover
      // interactive: a worker-CLAIMED trailer beats quota mentions; without one, quota text fails over
      // (spec v1.2 §2) — matched on the chrome-filtered tail, the exact discrimination the in-loop
      // classifier makes, so the two can never disagree. A TUI harvest is the whole retained pane:
      // an unscoped match failed a worker over for quoting "rate limit" in its own diff (tail
      // scoping kills that — the mention sits ABOVE the tail), and a raw-tail match fires on fixed
      // chrome (codex's welcome line — filtered by identity, so a launch-time banner this backstop
      // exists to catch is never exculpated). Print output keeps the exit-code guard.
      // T2 review: the gate is `workerFinished`, not the harvest-synthesized `finished` — a
      // committed-but-quota-walled attempt routes here FIRST (its commits ride the carry-forward
      // into the next attempt's recreated worktree), it never buys a gate run on throttled work.
      // Q-1 review: NO cap and NO fall-through to the consult ladder (failoverOrRecycle ignores the
      // pin) — the attempt is counted, so a pin that never clears parks at MAX_ATTEMPTS on its own
      // channel; only a channel-attributed error below may leave it.
      if (pinRefusesQuota) {
        journal.append("quota-failover-refused", t.id, {
          pin: `${pin!.via}:${pin!.model}`, channel: channelKey(assignment), matched: quotaMatch![0],
          reason: "pinned channel; no channel-attributed error", attempt,
        });
        await new Promise((r) => setTimeout(r, PROVIDER_DEATH_BACKOFF_MS));
        continue;
      }
      if (quotaMatch && (!onPin || channelError)) {
        const next = failover("quota-failover");
        // byte offset inside the PERSISTED stream (the journaled `stream` file) — the capture keeps
        // only its last MAX_BUF bytes, so the file's origin may sit past the buffer's.
        const streamBytes = Buffer.byteLength(capturedStream.output);
        const idx = capturedStream.output.lastIndexOf(quotaMatch[0]);
        const offset = idx >= 0 ? Buffer.byteLength(capturedStream.output.slice(0, idx)) - Math.max(0, streamBytes - MAX_BUF) : null;
        journal.append("quota-failover", t.id, {
          from: channelKey(assignment), to: next ? channelKey(next) : null,
          matched: quotaMatch[0], offset, stream: capturedStream.path, streamBytes: Math.min(streamBytes, MAX_BUF),
          ...(onPin ? { pin: `${pin!.via}:${pin!.model}`, channelError } : {}),
        });
        if (next) {
          await driver.notify(`tickmarkr ${runId}: ${t.id} quota failover`, { tier: "attention" });
          // OBS-17 T2: the superseded slot's pane closes AT REROUTE TIME — it holds a throttled
          // dead-end, not failure context; the next safe-point reconcile catches a missed close.
          if (!keepForever) {
            const idx = keptSlots.indexOf(slot);
            if (idx >= 0) {
              keptSlots.splice(idx, 1);
              try { await closeSlot(slot); } catch { /* cosmetic — reconcile is the backstop */ }
            }
            if (supersededWorkerSlot === slot) supersededWorkerSlot = undefined;
          }
          // v1.8 TEL-05 — FROM-channel attribution for mid-task quota failover: `assignment` is still the
          // throttled-away-FROM channel here (before the reassign below). durationMs:0 marks this as a
          // failover FACT, not a timed attempt. The park branch is deliberately NOT written here — park()
          // already records parkKind:"quota", so writing here too would double-count in Phase 26 ROUTE-12.
          journal.telemetry({ taskId: t.id, shape: t.shape, adapter: assignment.adapter, model: assignment.model, channel: assignment.channel, attempts: attempt + 1, outcome: "failed", durationMs: 0, quotaFailover: true, retryMode });
          assignment = next;
          tried.push(channelKey(next));
          continue;
        }
        await park(t, `quota exhausted on every eligible channel${poolExhaustion(t, cfg)}`, "quota", assignment, attempt + 1, startMs, gateFails, consults, tokens, metered, retryMode);
        return;
      }
      // v1.65 T1: typed dead-channel failure — the parse boundary classified this no-trailer result
      // as auth-required / setup-required / provider-outage / timeout (classifyDeadChannel; the
      // daemon consumes the type, never re-derives it from raw text). Same free failover as quota —
      // no escalation-ladder step — plus run-wide exclusion via demotedChannels: unlike a quota
      // window that may reset, a dead channel stays dead for this run (OBS-57 class). Strictly
      // AFTER the quota check so quota behavior stays byte-identical (a quota hit returns/continues
      // before reaching here); provider-outage lands here only once the v1.46 same-channel requeue
      // cap above is spent, so a transient blip still recovers in place.
      // OBS-117 (v1.71 T6): a silent launch failure has no CLI signature to parse — the same
      // setup-required typed dead-channel path a late-harvest "command not found" would take.
      // T2 review: classify the PRE-HARVEST parse — classifyDeadChannel bails on any ok:true
      // result, so reading the synthesized harvest result would swallow auth-required /
      // setup-required / provider-outage for every committed-but-walled attempt (in both modes).
      const dead = classifyDeadChannel({ ...preHarvestResult, raw: cliSaid })
        ?? (earlyLaunchDead || adapterStartupFailure ? "setup-required" : undefined);
      if (dead) {
        checkNodeRuntimes();
        const from = channelKey(assignment);
        demotedChannels.add(from); // excluded for later attempts AND later tasks in this run
        journal.append("channel-exclusion", t.id, {
          channel: from, reason: dead, kind: "dead-channel",
          ...(retryRepair ? { repairContinues: true } : {}),
          ...(adapterStartupFailure && refundable ? { uncharged: true } : {}),
        });
        const next = retryRepair ? null : failoverOrRecycle("dead-channel");
        journal.append("dead-channel-failover", t.id, { reason: dead, from, to: next ? channelKey(next) : null });
        if (retryRepair) {
          attempt--;
          continue;
        }
        if (next) {
          await driver.notify(`tickmarkr ${runId}: ${t.id} dead channel (${dead}) failover`, { tier: "attention" });
          // OBS-17 T2 (quota parity): the superseded slot holds a dead-end, not failure context.
          if (!keepForever) {
            const idx = keptSlots.indexOf(slot);
            if (idx >= 0) {
              keptSlots.splice(idx, 1);
              try { await closeSlot(slot); } catch { /* cosmetic — reconcile is the backstop */ }
            }
            if (supersededWorkerSlot === slot) supersededWorkerSlot = undefined;
          }
          assignment = next;
          tried.push(channelKey(next));
          // Startup failures bought no worker turn: preserve the attempt ordinal/budget while the
          // verified-dead channel remains excluded for every later dispatch in this run.
          if (adapterStartupFailure && refundable) attempt--;
          continue;
        }
        const chargedAttempts = adapterStartupFailure && refundable ? attempt : attempt + 1;
        await park(t, `dead channel (${dead}) and no eligible channel remains${poolExhaustion(t, cfg)}`, "reroute-exhausted", assignment, chargedAttempts, startMs, gateFails, consults, tokens, metered, retryMode);
        return;
      }
      if (!finished) {
        // ROUTE-18 (OBS-04): the channel burned a window without emitting a trailer (no-trailer timeout
        // OR trailer-less crash-exit — both finished:false). durationMs:0 marks a FACT row, not a timed
        // attempt; attributed to the still-current assignment (the TEL-05 quotaFailover:382 shape, field
        // swapped). Strictly AFTER the quota check above — the quota branch returns/continues before
        // reaching here, so a quota hit can never also carry overrun (no double-count). Read side: 48-01.
        journal.telemetry({ taskId: t.id, shape: t.shape, adapter: assignment.adapter, model: assignment.model, channel: assignment.channel, attempts: attempt + 1, outcome: "failed", durationMs: 0, overrun: true, retryMode });
        const v = await runConsult(
          "stall",
          output,
          exitCode !== null && interactive
            ? `worker process exited (code ${exitCode}) without a trailer`
            : `no completion marker within ${taskTimeoutMinutes}m`,
          [],
        );
        if (await applyVerdict(v, attempt + 1, "stall")) continue;
        return;
      }

      await waitForBaseline(t.id);
      stallReaps = 0; stallSeat = undefined;
      graph = setStatus(graph, t.id, "gated");
      saveProjection(graph);
      // OBS-47: re-assert the node_modules link BEFORE gates run on any attempt. A worker may have
      // deleted/replaced the symlink provisioned at worktree creation (run-20260717-004803 T5 lost two
      // attempts + a consult to this); restore it harness-side so a prior attempt's environment damage
      // can never fail a later attempt's gates. Gates never trust worker claims — this runs
      // unconditionally, never on worker say-so. Restoration can fail (EPERM/busy); fail closed with a
      // named environmental verdict instead of letting the test gate mask it as a code red.
      // v2.56.0 (OBS-126 before): an attempt that names other packages than the main checkout has gets an installation of its own. What
      // cannot be installed is a red of this attempt, and what no change can help waits for the operator.
      const provided = await givePackages(t.id, wt, "gates");
      if (!provided.ok && provided.cause !== "change") {
        await park(t, ungiven(t.id, provided), provided.cause === "links" ? "setup" : "infra", assignment, attempt + 1, startMs, gateFails, consults, tokens, metered, retryMode);
        return;
      }
      const onGate = async (e: GateEvent, reserveAtTest?: () => void) => {
        if (!liveEngagement()) return;
        if (e.phase === "start") {
          if (e.gate === "test") reserveAtTest?.();
          notePhaseStart(e);
          if (!e.awaitingSeat) startGatePhase(t.id, e.gate, {
            index: e.index, total: e.total, ...(e.parentAt === undefined ? {} : { parallel: true }),
            ...(e.rerunReason === undefined ? {} : { rerunReason: e.rerunReason }),
          });
          return;
        }
        if (e.phase === "note") {
          noteReviewEvent(e);
          return;
        }
        const g = e.result;
        activeGatePhases.get(t.id)?.delete(e.gate);
        classifyInfraResult(g);
        inParallelOrder(g.gate as GateName, () => {
          noteJudgeRetry(g);
          journalGateResult(g);
          noteReviewRetry(g);
          // v1.1 failover: never re-ask a reviewer channel that produced garbage for this task
          if (isGarbageReview(g)) badReviewers.push(g.meta.reviewer);
        });
      };
      let results: GateResult[] = [];
      let candidateControl: GateCandidateControl | undefined;
      let commits: string[] = [];
      let outsideScopeForced = false;
      gateLoop: while (true) {
        fatalStop.signal.throwIfAborted();
        executionSignal()?.throwIfAborted();
        const gated = await gitHead(wt);
        candidateControl = undefined;
        gateSubject = { commit: await gateCommitSubject(taskBase, gated, wt), head: gated, attempt };
        await trackedDriver.project?.(t.id, "in-review");
        // Only the immediately preceding attempt can lend a red. Re-journal its results
        // as this attempt's verdicts so all existing disposition and fingerprint accounting
        // sees the replay, without buying another command or reviewer invocation.
        const allEvents = journal.read();
        const taskEvents = allEvents.filter((e) => e.taskId === t.id);
        const previousRound = taskEvents.map((e) => e.event === "phase-start" && e.data.phase === "gates").lastIndexOf(true);
        const lastRoundRows = taskEvents.slice(previousRound + 1).filter((e) => e.event === "gate-result"
          && e.data.attempt === attempt - 1);
        const subject = { commit: gateSubject.commit, tree: !explicitlyFundedAttempt && lastRoundRows.some((e) =>
          e.data.gate === "test" && e.data.pass === false) ? await getWorktreeTree(wt) : undefined };
        const previousRows = retryMode === "repair" ? lastRoundRows : [];
        const reserveAtTest = await reserveFundedRefresh(allEvents, wt, { commit: gateSubject.commit, attempt }, t.gates);
        const pendingForce = freshForce(gateSubject.commit);
        const fundedRefresh = reserveAtTest !== undefined || (pendingForce.kind === "pending" && pendingForce.funded === true);
        // OBS-1106 residual: see owesTimeoutRefresh — the replay below and the verdict cache are both refused.
        // C: an unchanged red wholly outside files[] is re-executed once instead of copied (journal or cache);
        // it outranks the timeout refresh, so a timeout-shaped qualifying red keeps its own bypass and park.
        outsideScopeForced = !fundedRefresh && !explicitlyFundedAttempt && owesOutsideScopeRefresh(t, lastRoundRows, taskEvents, subject);
        const freshTimeout = !fundedRefresh && !explicitlyFundedAttempt && !outsideScopeForced && owesTimeoutRefresh(t, lastRoundRows, gateSubject.commit);
        const batteryConfig = gateConfig;
        const explainRerun = previousRound >= 0 || attempt > 0 || retryMode !== "fresh" || explicitlyFundedAttempt || opts.resume;
        journal.phaseStart(t.id, "gates", explainRerun ? { rerunGates: rerunGates(t, batteryConfig) } : {});
        if (freshTimeout) {
          journal.append("gate-fresh-forced", t.id, { gate: "test", attempt, priorAttempt: attempt - 1, commit: gateSubject.commit, reason: "no-commit-timeout-red" });
        }
        if (outsideScopeForced) {
          journal.append("gate-fresh-forced", t.id, { gate: "test", attempt, priorAttempt: attempt - 1, commit: subject.commit,
            ...(subject.tree ? { tree: subject.tree } : {}), reason: OUTSIDE_SCOPE_RED });
        }
        // Row 337 (D-2181 D3): a force still pending on this subject — across parks, approvals and restarts —
        // refuses the journal replay and every cached test verdict until a full execution is journaled.
        const force = freshTimeout || outsideScopeForced ? freshForce(gateSubject.commit) : pendingForce;
        if (force.kind === "unprovable" && !force.identity) {
          await park(t, forceUnprovable(force), "infra", assignment, attempt + 1, startMs, gateFails, consults, tokens, metered, retryMode);
          return;
        }
        const currentNodeVersions = nodeVersions(readNodeRuntimes(wt));
        // The same work's failure on its merged commit was measured before a sibling published: test the new result instead.
        const lastJoin = taskEvents.filter((e) => e.event === "stack-join" && e.data.subject === gateSubject!.commit).at(-1);
        const integrationMoved = lastJoin !== undefined && lastJoin.data.E !== published
          && supersededJoins(taskEvents, published, readCandidateHistory(join(journal.dir, "journal.jsonl"), allEvents)).has(lastJoin.data.joinKey)
          && previousRows.every((e) => e.data.pass !== false || ["build", "test", "lint"].includes(String(e.data.gate)));
        const replay = !explicitlyFundedAttempt && !freshTimeout && !outsideScopeForced && !integrationMoved && force.kind === "none" && previousRows.length > 0
          && previousRows.every((e) => e.data.commit === gateSubject!.commit
            && !isUnconfiguredProof(e.data.testProof) && sameNodeVersions(e.data.nodeVersions, currentNodeVersions))
          // The no-commit repair shortcut also borrows stamped verdicts from the earlier measurement.
          && previousRows.every((e) => !Object.hasOwn(e.data, "capacityStamp") || sameGateCapacity(e.data, sessionCapacity))
          && previousRows.some((e) => e.data.pass === false && e.data.skipped !== true)
          // Row 337 (D-2181 D2) and row 587 (b): the journal cannot lend interrupted or store-refused reds.
          && !previousRows.some((e) => storeRefusedTestRed(e.data) || isInterruptedResult({ pass: e.data.pass, meta: e.data }));
        let roundCtx: GateContext | undefined;
        if (replay) {
          gateSubject.replayedFromAttempt = attempt - 1;
          results = previousRows.map((row) => {
            const g = restoreGateRow({ ...lendableRow(row.data), gate: String(row.data.gate), details: String(row.data.details) });
            return { ...g, meta: { ...g.meta,
              ...(isSemanticGate(g.gate) && row.data.reused !== true && row.data.replayedFromAttempt === undefined
                ? { sourceHead: row.data.subjectHead, sourceAttempt: row.data.attempt, sourceTs: row.ts } : {}),
              ...(g.gate === "review" && row.data.reviewedCommit !== undefined
                ? { reviewVerdictLine: row.data.reviewVerdictLine ?? physicalLine(allEvents, allEvents.indexOf(row)) } : {}),
              // Row 337 (D-2181 D3, D-2184 add.46): the copy carries its lender's source unchanged (replaySource),
              // never this attempt; unknown when the lender has none.
              ...(g.gate === "test" ? { originAttempt: replaySource(allEvents, runId, allEvents.indexOf(row), candidateTestEvidence(allEvents)) } : {}),
            } };
          });
          commits = await commitsAheadOf(taskBase, wt);
          for (const g of results) {
            journal.append("gate-replayed", t.id, {
              attempt, priorAttempt: attempt - 1, gate: g.gate, commit: gateSubject.commit,
              ...(g.meta?.skipped === true ? { skipped: true } : { pass: g.pass }),
              details: g.details,
            });
            journalGateResult(g);
          }
        } else {
          const operatorRerun = explicitlyFundedAttempt && (approvalAction?.release !== REVIEW_UPHELD_RELEASE
            || taskEvents.slice(previousRound + 1).some((e) => e.event === "worker-launch"));
          gateSubject.reuseSemantics = t.gates.includes("test") && !explicitlyFundedAttempt && force.kind !== "unprovable"
            && (freshTimeout || outsideScopeForced || integrationMoved || force.kind === "pending");
          gateSubject.integrationMoved = integrationMoved;
          roundCtx = {
            carriedAuthors: await subjectAuthors(journal.read(), t.id, wt, taskBase, gated),
            producer: producerNow(),
            operatorContext,
            worktree: wt, baseRef: taskBase, result, author: assignment,
            ...(provided.ok ? {} : { missingPackages: provided.error }),
            commands, testProof, ...testIntentGate(force.kind !== "none"), baseline, channels: pools.review, modelAuthExclusions: modelAuthExclusions(cfg, adapters, health), judgeChannels: pools.judge, authorChannels, health, adapters, cfg: batteryConfig, artifactDir: journal.dir,
            collateral: collateral.get(t.id) ?? [],
            selectTests: !testGateFailed,
            ...(explainRerun ? { explainRerun: true as const } : {}),
            worktreeRebuilt: recreation !== undefined, operatorRerun,
            cachedRedBypass: operatorRerun ? "operator-rerun" : freshTimeout ? "timeout-fresh" : outsideScopeForced ? "out-of-scope-fresh" : undefined,
            ...(force.kind !== "none" ? { pendingFreshForce: true as const } : {}),
            via: cfg.visibility.llm === "pane"
              ? {
                  driver: trackedDriver,
                  // D-07: judge/review panes self-clean when their verdict is read (keepLlm) — only "forever" keeps them.
                  keep: keepLlm,
                  onSlot: keepLlm ? (s: Slot) => keptSlots.push(s) : undefined,
                  // T2 ownership contract: canonical names (tickmarkr:<role>:<task>:0:<runId>) so reconcile
                  // owns judge/review panes; run-gates' -r1 retry suffix becomes attempt 1 in llm.ts.
                  // Same-name reuse across worker attempts is safe: panes self-clean when read (keepLlm),
                  // and herdr's DEFECT-01 reclaim covers a kept holdover under keepPanes:forever.
                  nameFor: (role) => formatOwnedName({ role, taskId: t.id, attempt: 0, runId }),
                  // role-tab label (SUP-01): role-first + task id, unique per concurrent instance within a run.
                  // Duplicate labels from a resumed run or operator-made tabs are accepted (per-process state).
                  labelFor: (role) => `${role.toUpperCase()} ${t.id}`,
                }
              : undefined,
            excludeReviewers: badReviewers,
            reviewHistory, reviewMedians, demotedReviewers, priorReviewers: taskReviewers(journal.read(), t.id),
            reviewNoVerdicts, // Leg-2 (OBS-1052): see the recheck site above
            onGate: (e) => onGate(e, reserveAtTest),
          };
          const ctx = roundCtx;
          ({ results, commits, candidateControl } = await withCommandContext(t.id, async () => runReviewRecovery(t, ctx, !fundedRefresh, fundedRefresh)));
        }
        checkNodeRuntimes();
        results.forEach(classifyInfraResult);
        graph = addEvidence(graph, t.id, { commits, gateResults: results, artifacts: [promptFile] });
        saveProjection(graph);
        if (results.some((g) => g.gate === "test" && !g.pass && !isInterruptedResult(g)
          && !(cfg.executionPolicy?.boundedInfrastructure && failureDisposition(g) === "infrastructure"))) testGateFailed = true;

        const live = assignment;
        const settled = await settleResults(results, {
          wt, taskBase, taskBranch, gated, ...subject, outsideScopeForced, fundedRefresh, candidateControl, enterCandidateTest: reserveAtTest,
          author: live, attempts: attempt + 1,
          infraReason: (g) => `${g.gate}: ${g.details}${g.meta?.recoveryBlocked ? ` — ${g.meta.recoveryBlocked}` : ""}`,
          reobserve: { attempt, replayed: gateSubject.replayedFromAttempt !== undefined },
          disposition: () => ({ author: live, attempt }),
          ...(roundCtx && !fundedRefresh ? { retest: retestInterrupted(t, roundCtx) } : {}),
          firstAttemptOk: attempt === 0, metering: { tokens, meteredAttempts: tokens ? metered : undefined },
          // T6: every gate — the review included — is satisfied on this commit, so the failure brief
          // this loop is still holding describes nothing outstanding. It is dropped HERE, before the
          // merge, because a conflict below sends the task around the attempt loop again: a brief kept
          // across that retry hands the next worker findings a later review has since passed on, while
          // `carriedFindings` — re-derived from the journal, which retired them — is correctly empty,
          // leaving that dispatch's row indistinguishable from an amnesiac one. Rebuilt exactly as the
          // gate-fail brief is, so prior-RUN evidence (retired by its own rule, not by this reviewer)
          // survives and only this run's settled findings go.
          beforeMerge: () => {
            feedback = withCarriedEvidence("");
            fatalStop.signal.throwIfAborted();
            executionSignal()?.throwIfAborted();
          },
        });
        noTrailerStreak.roundEnded(t.id, settled.kind); // row 396: only an all-green merged round drops the window
        if (settled.kind === "regate") continue gateLoop;
        if (settled.kind === "parked") return;
        if (settled.kind === "conflict") {
          const v = await runConsult("merge-conflict", output, settled.conflict ?? "", results);
          if (await applyVerdict(v, attempt + 1, "merge-conflict")) continue attempts;
          return;
        }
        if (settled.kind === "merged") {
          // D-07 done means gone (merged-P42-01-worker incident): a merged task's worker pane closes on
          // the task-done path, not at run end. Only THIS successful attempt's `slot` is in scope — prior
          // failed attempts' slots stay in keptSlots governed by keepPanes (they hold failure context the
          // operator may need). keepPanes:"forever" is the keep-everything debug override. Removing from
          // keptSlots guarantees the run-end sweep cannot double-close; the indexOf guard also covers
          // "attempt" (slot already closed per-attempt at the worker line above) — close only what you own (Pitfall 5).
          if (!keepForever) {
            const idx = keptSlots.indexOf(slot);
            if (idx >= 0) {
              keptSlots.splice(idx, 1);
              await closeSlot(slot);
            }
          }
          await reconcile({ spareLiveLlm: true }); // task-done is a terminal event — sweep this task's leftovers
          return;
        }
        if (settled.kind === "red") results = settled.results; // row 337: a reserved retry's evidence, never the interrupted red it replaced
        break gateLoop;
      }

      checkNodeRuntimes();
      gateFails++; // this attempt's gates failed — the one place quality degradation is verified (never inferred from attempts)
      // v1.53 T3: prefer the CLI's own session id captured from this attempt's output (kimi's resume
      // trailer) over the harness slot name; absent hook or no capture keeps today's slot-name id.
      retrySession = { channel: channelKey(assignment), id: adapter.sessionIdFrom?.(output) ?? sessionId, contextTokens };
      feedback = withCarriedEvidence(repairFindingsBrief(results, journal.dir));
      // OBS-189/G3 (park-economics patch): a request-changes review is a findings brief, not a worker
      // defect — the fix attempt stays on the same channel with the findings as feedback and consumes
      // no escalation-ladder rung. Bounded by the engagement round cap at the top of this loop.
      // Unparseable verdicts (already retried in-gate, OBS-193) and diff-cap trips (the diff cannot
      // shrink by retrying, OBS-48) fall through to the ladder unchanged. Review runs last, so a
      // failed review with every other gate green is exactly "the work landed, the reviewer objects".
      const reviewFail = results.find((g) => g.gate === "review" && gateFailed(g));
      const reviewFixRetry = reviewFail !== undefined
        && reviewFail.meta?.unparseable !== true
        && !isDiffCapPark(reviewFail)
        && results.every((g) => gateSatisfied(g) || g.gate === "review");
      const failing = results.filter(gateFailed);
      // Row 364; D-2184 add.45; D-2185 add.3: a daemon kill can interrupt an edit. Its dirty-tree refusal
      // does not judge the worker, while a self-exited worker's dirt retains the ordinary attribution.
      const ownedDeterministic = (g: GateResult) => isDeterministicFailure(g) && !(daemonKilled && g.meta?.dirtyWorktree === true);
      const deterministic = failing.find(ownedDeterministic);
      if (deterministic) ownedGateFailures++;
      // Decided before the cap, because the cap's question is whether the NEXT move would re-buy a
      // measurement already made — and a funded repair is one of the moves that would.
      const landed = await commitsAheadOf(taskBase, wt);
      // Acceptance and review can jointly fund one repair; decisiveReviewRounds still owns the
      // separate operator-facing review-round charge.
      const repairBattery = repairBatteryFor(failing);
      const repairable = narrowRepairBattery(repairBattery) && lostCommits.length === 0 && landed.length > 0;
      const repairHistory = repairReachSinceApproval(journal.read(), t.id);
      const repairsDrawn = repairsSinceApproval(journal.read(), t.id);
      const repair = repairable && repairsDrawn < MAX_REPAIRS && attempt + 1 < MAX_ATTEMPTS;

      // v1.85 T3: the fingerprint cap. Two normalized-identical failures of one DETERMINISTIC gate on
      // one task (volatile tokens — worktree prefixes, line refs, durations, run ids — are not
      // information) mean the round about to be bought is a re-measurement: ~663m across 5 runs went to
      // exactly this loop. The threshold is a property of the FAILURE, never of the move that would
      // follow it, so it is evaluated on EVERY such gate at EVERY ladder position — including a rung
      // that would change channel, and including a review-fix round. Conditioning it on the next rung
      // was the first shape of this and let a second identical failure buy an escalate/consult round
      // the criterion says it may not buy. What the cap does NOT reach is an LLM verdict, which is a
      // different object with its own tighter bound (see isDeterministicFailure).
      //
      // It fires on the CROSSING, not as a latch: the consult it forces and the ban it sets govern the
      // next move, so re-firing on the third identical failure would only re-buy the round it just paid
      // for — and the ladder, whose rung this failure still spends, bounds the rest.
      const repeated = failing.find((g) => ownedDeterministic(g)
        && countGateFailures(journal.read(), t.id, g.gate, normalizeGateFailure(g.details)) === GATE_FINGERPRINT_CAP);
      // The rung the cap spent, when it fired — the move below executes THIS instead of drawing a
      // second one, so a cap costs exactly the rung the failure would have cost anyway.
      let capStep: (typeof r.ladder)[number] | undefined;
      if (repeated) {
        const normalized = normalizeGateFailure(repeated.details);
        journal.append("gate-fingerprint-cap", t.id, {
          gate: repeated.gate,
          occurrences: GATE_FINGERPRINT_CAP,
          fingerprint: normalized.slice(0, 500),
          retrySameBanned: true,
          definition: parkDefinition(t),
          channel: channelKey(assignment), // the ban is bound to the channel that produced the repeat
          attempt: attempt + 1,
        });
        await driver.notify(`tickmarkr ${runId}: ${t.id} ${repeated.gate} failed identically twice — identical retry banned`, { tier: "attention" });
        // The cap takes the ladder's MOVE, never its accounting: this failure still spends the rung it
        // would have spent, so a task that cannot converge still reaches ladder exhaustion on exactly
        // the budget it always had and the cap can never hand a stuck task extra rounds.
        capStep = r.ladder[Math.min(ladderIdx++, r.ladder.length - 1)];
        journal.append("escalation", t.id, { step: capStep, attempt: attempt + 1, fingerprintCap: true, workerAttributed: !!deterministic });
        await driver.notify(`tickmarkr ${runId}: ${t.id} escalation: ${capStep}`, { tier: "attention" });
        const climbed = await climb("gate-fingerprint-cap", repeated, attempt + 1);
        if (climbed === "parked") return;
        if (climbed === "climbed") continue;
        const v = await runConsult("gate-fail-repeat", output, feedback, results);
        // Rule: a terminal cap consult vetoes a same-channel retry, but cannot veto an `escalate`
        // rung that already satisfies retry-same-banned by changing channel. Thus terminal+retry
        // parks through the shared verdict boundary, while terminal+escalate records the consult as
        // advisory and executes the already-spent rung below. Recoverable verdicts still control the
        // move directly. The paired fixture asserts both directions of this boundary.
        const recoverable = v.action === "retry" || v.action === "reroute";
        if (recoverable || capStep !== "escalate") {
          if (await applyVerdict(v, attempt + 1, "gate-fail")) continue;
          return;
        }
        checkNodeRuntimes();
        journal.append("consult-verdict", t.id, {
          action: v.action, notes: v.notes,
          adapter: v.adapter ?? "unknown", model: v.model ?? "unknown", vendor: v.vendor ?? "unknown",
          ...(v.effort ? { effort: v.effort } : {}),
          ...(v.invocations?.length ? { invocations: v.invocations } : {}),
          capAdvisory: true,
        });
      }

      // v1.85 T3: a narrow battery over fully carried commits earns a REPAIR (decided above) — the
      // next dispatch carries the findings verbatim and the diff content instead of re-onboarding a
      // fresh worker. Budget is engagement-scoped and journal-derived, so a resume inherits it rather
      // than refunding it; the third repair-eligible failure falls back to the fresh ladder.
      //
      // `landed` is measured from the worktree rather than read from runGates: runGates returns at
      // the first failure, so a red test or lint gate never reaches the evidence stage and its
      // `commits` come back empty — reading them would make the ruling's test/lint case unreachable.
      //
      // Budget spent means the FRESH LADDER owns this failure — including a review-only one, whose
      // same-channel fix retry is exactly the round the budget just declared too expensive to repeat.
      const repairExhausted = repairable && !repair;

      const fundedRepair = repair && !capStep;
      if (fundedRepair) {
        const routed = await chooseRepairRoute(assignment, wt, taskBase, "HEAD");
        if (!("assignment" in routed)) {
          await park(t, routed.reason, reviewFail ? "gate-fail" : "infra", assignment,
            attempt + 1, startMs, gateFails, consults, tokens, metered, retryMode);
          return;
        }
        journal.append("repair-attempt", t.id, {
          sourceAuthor: assignment,
          repair: repairHistory.length + 1, charge: repairsDrawn + 1, of: MAX_REPAIRS,
          gates: failing.map((g) => g.gate),
          commits: landed.length,
          contract: repairContractFor(repairBattery),
          findings: feedback, // the failure bytes this repair must carry, replayable across a resume
          ...fundedReviewClosure(journal.read(), t.id, failing),
        });
      } else if (repairExhausted && !capStep) {
        journal.append("repair-exhausted", t.id, {
          repairs: repairsDrawn, of: MAX_REPAIRS, gates: failing.map((g) => g.gate),
          reached: repairHistory,
        });
      }

      const step = capStep ?? (repair || (reviewFixRetry && !repairExhausted)
        ? "retry"
        : r.ladder[Math.min(ladderIdx++, r.ladder.length - 1)]);
      if (!capStep) { // a capped failure already journaled and announced the rung it spent
        journal.append("escalation", t.id, {
          step, attempt: attempt + 1, workerAttributed: !!deterministic,
          ...(reviewFixRetry && !repairExhausted ? { reviewFix: true } : {}),
          ...(repair ? { repair: repairHistory.length + 1, repairCharge: repairsDrawn + 1 } : {}),
        });
        await driver.notify(`tickmarkr ${runId}: ${t.id} escalation: ${step}`, { tier: "attention" });
      }

      // Queue row 224(b) (D-2118): pinned tasks park on the first unfunded owned deterministic red
      // at or after the second, so this climb fires at most once. Unpinned tasks climb on exactly
      // the second owned deterministic red when the repair budget does not fund that turn.
      const climbCause = repairExhausted ? "repair-exhausted"
        : deterministic && (t.routingHints?.pin
          ? ownedGateFailures >= 2 && !fundedRepair
          : ownedGateFailures === 2) ? "gate-fail" : undefined;
      if (climbCause && !fundedRepair) {
        const climbed = await climb(climbCause, deterministic ?? failing[0]!, attempt + 1);
        if (climbed === "parked") return;
        if (climbed === "climbed") continue;
      }

      if (step === "retry") continue;
      if (step === "escalate") {
        const next = failover("escalate");
        if (next) {
          assignment = next;
          tried.push(channelKey(next));
          continue;
        }
        // no channel left — fall through to a consult
      }
      if (step === "escalate" || step === "consult") {
        const v = await runConsult("gate-fail", output, feedback, results);
        if (await applyVerdict(v, attempt + 1, "gate-fail")) continue;
        return;
      }
      await park(t, "escalation ladder exhausted", "ladder-exhausted", assignment, attempt + 1, startMs, gateFails, consults, tokens, metered, retryMode);
      return;
    }
  };

  const executeWithPolicy = async (t: Task): Promise<void> => {
    const policy = cfg.executionPolicy;
    if (!policy || (t.humanGate && !approved.has(t.id))) return execTask(t);
    await withExecutionBudget({ limitMs: policy.taskExecutionLimitMs, taskId: t.id,
      readEvents: () => journal.read(), append: journal.append.bind(journal) }, async () => {
      const signal = executionSignal()!;
      const slots = new Set<Slot>();
      budgetSlots.set(signal, slots);
      let closing: Promise<void> | undefined;
      const closeOwned = () => withoutExecutionBudget(async () => {
        for (const slot of slots) await closeSlot(slot);
      });
      const stop = () => {
        closing = closeOwned();
        // Awaited again below; prevent an unhandled rejection while the worker unwinds.
        void closing.catch(() => {});
      };
      signal.addEventListener("abort", stop, { once: true });
      try { await execTask(t); }
      finally {
        signal.removeEventListener("abort", stop);
        if (signal.aborted) { await closing; await closeOwned(); }
        budgetSlots.delete(signal);
      }
    });
  };

  // The spec calls these done, which also ends their parks: nothing is left to decide or to run.
  if (!opts.resume) doneBySpec.push(...graph.tasks.filter((task) => task.status === "done" && !hasRunEvidence(task)).map((task) => task.id));
  for (const id of doneBySpec) journal.append("task-done", id, { source: "spec" });

  // Queue row 372 (D-2186): a graph-changed resume releases each open park whose definition changed as a new
  // engagement, before any task is scheduled — src/run/split-release.ts decides; the daemon only reads the work
  // and appends. A release binds to its park as an operator decision does, so the first boundary sweep enacts
  // it through the existing recheck battery or dispatch path, and every fold ends the park at that row.
  if (pendingSplit?.published) {
    settlingSplit = true;
    const { published: transition, releaseKey } = pendingSplit;
    const originalParks = (events: JournalEvent[], tasks: readonly Task[]) => tasks.filter((task) => {
      const park = newestPark(events, task.id);
      return park !== undefined && park.line < transition.line;
    });
    const readWork = async (taskId: string): Promise<TaskWorkRead> => {
      const read = await taskWorkReader(taskId, true)(published, worktreePath(repoRoot, `${branch}--${taskId}`));
      return read.error !== undefined ? { error: read.error }
        : { head: read.head, commits: read.commits.length, ...(read.preservedRef ? { ref: read.preservedRef } : {}) };
    };
    // Let an operator approve while the initial work read is in progress. Settlement uses the
    // journal, graph and work reread under serialization below.
    const observedEvents = journal.read();
    const observedHolds = heldSplitParks(observedEvents);
    const observedTasks = originalParks(observedEvents, graph.tasks).filter((task) => observedHolds.get(task.id) !== transition.line);
    const observed = { runId, events: observedEvents, tasks: observedTasks, rehash: transition.rehash };
    for (const taskId of splitReleaseReads(observed)) await readWork(taskId);
    const serialization = await acquireApprovalSerialization(repoRoot, runId);
    try {
      recoverResumePublications();
      const events = journal.assertReadableSplit();
      const validated = planResumeGraph(loadGraph(repoRoot), journal, events, false);
      const currentSplit = pendingRemovalTransition(events);
      if (currentSplit?.published?.line !== transition.line || currentSplit.releaseKey !== releaseKey) {
        throw new Error(`refusing to resume ${runId}: pending split no longer matches graph ${pendingSplit.target}`);
      }
      const tip = await readIntegrationRef(repoRoot, branch);
      if (tip.kind !== "regular" || tip.commit !== published) {
        throw new Error(`refusing to settle graph release for ${runId}: integration branch ${branch} moved from ${published}`);
      }
      const held = heldSplitParks(events);
      const tasks = originalParks(events, validated.graph.tasks).filter((task) => held.get(task.id) !== transition.line);
      const locked = { runId, events, tasks, rehash: transition.rehash };
      const work = new Map<string, TaskWorkRead>();
      for (const taskId of splitReleaseReads(locked)) work.set(taskId, await readWork(taskId));
      const key = releaseKey === undefined ? {} : { releaseKey };
      for (const decision of decideSplitRelease(locked, work)) {
        if (decision.event === "task-approved") {
          // Legacy removal rows have a physical release position but no key.
          journal.appendApproval(decision.taskId, { ...decision.data, ...key, rehashLine: transition.line });
          releasedByResume.delete(decision.taskId); // the approval says it
        } else {
          journal.appendSplitBookkeeping("graph-change-park-kept", decision.taskId,
            { ...decision.data, ...key, rehashLine: transition.line });
          held.set(decision.taskId, transition.line);
        }
      }
      // The CLI may have published a grant after startup replay. Retain the runtime state while
      // projecting the validated files, and let the approval sweep enact any newly arrived decisions.
      const files = new Map(validated.graph.tasks.map((task) => [task.id, task.files]));
      graph = { ...graph, tasks: graph.tasks.map((task) => ({
        ...task, files: files.get(task.id)!, ...(held.has(task.id) ? { status: "human" as const } : {}),
      })) };
      saveProjection(graph);
      journal.appendSplitBookkeeping(REMOVAL_SPLIT_COMPLETE, undefined, { ...key, rehashLine: transition.line });
    } finally { serialization.release(); }
    settlingSplit = false;
  }
  // A park or failure that this resume ended without a decision, for example of a gate that the graph no longer has. No other row says so.
  const released = [...releasedByResume].filter((id) => graph.tasks.some((task) => task.id === id && task.status === "pending"));
  for (const id of released) journal.append(RESUME_RELEASED_EVENT, id);

  taskLoopStarted = true;
  fatalPhase = "scheduler";
  // `tickmarkr run --set concurrency=` appends a request; this is the one place a run acts on it. Nothing in flight is stopped:
  // a lower count only admits nothing until enough tasks have ended.
  const sweepSlots = (events: readonly JournalEvent[]): void => {
    const from = slotCursor;
    slotCursor = events.length;
    for (const { request, requested, flagSince } of owedSlotRequests(events, from)) {
      if (requested === undefined || flagSince !== undefined) {
        journal.append("concurrency-set-refused", undefined, { request,
          reason: flagSince !== undefined ? `resumed with --concurrency ${flagSince} after it` : "neither a positive integer nor auto" });
        continue;
      }
      const decision = slotsFor(requested, "set", admissionPriority);
      const was = slots;
      slots = decision.chosen;
      journal.append("concurrency-changed", undefined, { from: was, to: slots, request, inflight: inflight.size, decision });
    }
  };
  // A settled worker can release a dependency or an approval in the same poll tick.
  // Audit the current graph at every empty-flight boundary, never a prior ready snapshot.
  // WB-1 rider: `end-condition-held` names a CLOSE the daemon refused, so only a close attempt journals
  // it — the post-race sweep still dispatches what it finds but says nothing.
  const holdEndCondition = (closing = true): boolean => {
    sweepLiveApprovals();
    const freeSlots = Math.max(0, slots - inflight.size);
    const dispatchable = admissible().filter((t) => !inflight.has(t.id));
    if (freeSlots === 0 || dispatchable.length === 0) return false;
    if (closing) {
      for (const task of dispatchable) {
        journal.append("end-condition-held", task.id, { deps: task.deps, freeSlots });
      }
    }
    return true;
  };
  closeLoop: while (true) {
    fatalPhase = "scheduler";
    let approvalDeadline: number | undefined;
    while (true) {
      // v1.54 T2: a signal that landed while nothing was racing `aborted` (empty inflight window)
      // must still stop the run before it can dispatch more work or write run-end.
      if (diskStop) throw diskStop;
      if (termSignal) throw new Error(`terminated by ${termSignal}`);
      await watchBoard();
      sweepLiveApprovals();
      const ready = admissible()
        .filter((t) => !inflight.has(t.id))
        .slice(0, Math.max(0, slots - inflight.size));
      for (const t of ready) {
        const checkouts = join(tickmarkrDir(repoRoot), WORKTREES_DIR);
        // Low space stops new work only. Running attempts finish first, and the pause follows once none is left.
        if (inflight.size > 0 && diskSpaceLow(checkouts)) {
          noteDiskHeld();
          break;
        }
        diskNoted = false;
        requireDiskSpace(checkouts, "task");
        checkNodeRuntimes();
        // The budget of the count this task starts under: a later change divides later tasks, not a running one.
        const p = runWithForkBudget(slots, () => executeWithPolicy(t))
          .finally(() => closeFocusedAttempt(t.id))
          .catch(async (err) => {
            engagements.delete(t.id);
            const cleanupErrors: { slot: string; attempt: number; error: string }[] = [];
            for (const [slot, owner] of workerOwners) {
              if (owner.taskId !== t.id || !liveSlots.has(slot)) continue;
              try {
                await withoutExecutionBudget(() => closeSlot(slot));
              } catch (error) {
                // Cleanup evidence must not replace the task's original failure or abort siblings.
                cleanupErrors.push({ slot: slot.name, attempt: owner.attempt, error: String(error) });
              }
            }
            if (fatalStop.signal.aborted) throw fatalStop.signal.reason;
            if (err instanceof StackPublicationError || (candidateProof && journal.hasPendingPublication())) {
              publicationFailure ??= { error: err };
              throw err;
            }
            if (!deliberateTermination) checkNodeRuntimes(childCouldNotStart(err));
            const cleanupEvidence = cleanupErrors.length ? { cleanupErrors } : {};
            // The work is merged. Whatever failed after that (closing a terminal, telling the app) takes nothing back.
            if (getTask(graph, t.id).status === "done" && journal.replayStatuses().get(t.id) === "done"
              && journal.read().some((row) => row.event === "merge" && row.taskId === t.id)) {
              journal.append("post-merge-failed", t.id, { error: String(err), ...cleanupEvidence });
              return;
            }
            // Row 412 (D-2187 add.67, add.159): every park below prints the creation's recovery record
            const recordKey = worktreePath(repoRoot, `${branch}--${t.id}`);
            if (err instanceof WorktreeAdminRaceError) {
              const kept = withKeptSafetyRefs(recordKey, err.message, { evidence: err.evidence, ...cleanupEvidence });
              await park(t, kept.message, "infra", null, 0, Date.now(), 0, 0, undefined, 0, "fresh", kept.data);
              return;
            }
            // Row 412 (D-2187 add.67, add.156): a stray, an unknown git probe or a safety ref fault parks infra with its recovery.
            if (err instanceof WorktreeInfraError) {
              const kept = withKeptSafetyRefs(worktreePath(repoRoot, `${branch}--${t.id}`), err.message, { ...err.data, ...cleanupEvidence });
              await park(t, kept.message, "infra", null, 0, Date.now(), 0, 0, undefined, 0, "fresh", kept.data);
              return;
            }
            if (err instanceof HostDegradedError) {
              const kept = withKeptSafetyRefs(recordKey, err.message, { disposition: "host-degraded", ...cleanupEvidence });
              await park(t, kept.message, "infra", null, 0, Date.now(), 0, 0, undefined, 0, "fresh", kept.data);
              return;
            }
            // Row 460 (D-2187 add.251, add.308, add.380): a host CLI failure during dispatch or a gate preserves the work.
            const runtimeUnavailable = err instanceof OrcaError && err.code === "runtime_unavailable";
            if (err instanceof HeldProbeExhausted || err instanceof HcError || runtimeUnavailable) {
              const wt = worktreePath(repoRoot, `${branch}--${t.id}`);
              const producer = knownProducer(journal.read(), t.id);
              let ref = await withoutExecutionBudget(() => preserveWorktree(wt, producer));
              // Row 586: Orca can refuse dispatch before creating the checkout. Only pin an owned HEAD.
              if (!ref && (!runtimeUnavailable || await isRegisteredWorktree(wt, repoRoot))) {
                const head = await gitHead(wt);
                ref = `refs/tickmarkr/preserved/${head}`;
                const saved = await shGit(`git update-ref ${shq(ref)} ${shq(head)}`, wt);
                if (saved.code !== 0) throw new Error(`could not preserve ${head}: ${saved.stderr}`);
              }
              if (ref) journal.append("worktree-preserved", t.id, { ref, ...producerFields(producer) });
              const reason = runtimeUnavailable
                ? parkApprovalReason(t.id, `The orca driver refused dispatch (${err.code}). ${ref ? `Work preserved at ${ref}. ` : ""}Retry once the runtime is available`,
                  { kind: "infra", failedGate: undefined, tombstone: false })
                : seatIsGone(err)
                  ? parkApprovalReason(t.id, `${err.reason}. ${ref ? `Work preserved at ${ref}. ` : ""}What it printed is in the run's prompts folder. Retry when you want this task to go on`,
                    { kind: "infra", failedGate: undefined, tombstone: false })
                  : err.message;
              const kept = withKeptSafetyRefs(wt, reason,
                { disposition: err instanceof ContactUnreadableExhausted ? "contact-unreadable" : "transport-uncertain", ...(ref ? { ref } : {}), ...cleanupEvidence });
              await park(t, kept.message, "infra", null, 0, Date.now(), 0, 0, undefined, 0, "fresh", kept.data);
              return;
            }
            if (err instanceof ExecutionBudgetExceeded) {
              const wt = worktreePath(repoRoot, `${branch}--${t.id}`);
              const producer = knownProducer(journal.read(), t.id);
              const ref = await preserveWorktree(wt, producer);
              if (ref) journal.append("worktree-preserved", t.id, { ref, ...producerFields(producer) });
              const dispatch = lastRoutedDispatch(journal.read(), t.id);
              // Row 412 (D-2187 add.67, add.156): a safety ref the failed add kept is named with its recovery
              const kept = withKeptSafetyRefs(wt, err.message,
                { disposition: "execution-budget-exhausted", limitMs: cfg.executionPolicy!.taskExecutionLimitMs,
                  ...cleanupEvidence,
                  ...(Number.isInteger(dispatch?.data.attempt) ? { attempt: dispatch!.data.attempt } : {}),
                  ...(dispatch?.data.assignment ? { assignment: dispatch.data.assignment } : {}) });
              await park(t, kept.message, "infra", null, 0, Date.now(), 0, 0, undefined, 0, "fresh", kept.data);
              return;
            }
            const events = journal.read();
            const stopped = stoppedBeforeDispatch(events, { event: "task-failed", taskId: t.id });
            if (!stopped && pendingScopeGrants(events).some((row) => row.taskId === t.id)) {
              await park(t, String(err), "infra", null, 0, Date.now(), 0, 0, undefined, 0, "fresh", cleanupEvidence);
              return;
            }
            const taskEvents = events.filter((e) => e.taskId === t.id);
            const dispatch = lastRoutedDispatch(taskEvents, t.id);
            // OBS-206: shared rule with `resume --retry-failed` — see classifyTaskFailure.
            const kind: ParkKind = stopped ? "dispatch" : classifyTaskFailure(taskEvents);
            const attempts = dispatch && Number.isInteger(dispatch.data.attempt) ? dispatch.data.attempt as number : 0;
            if (!deliberateTermination) checkNodeRuntimes();
            graph = setStatus(graph, t.id, "failed");
            saveProjection(graph);
            // a trust refusal keeps its task-failed ending; the record rides in its error text (D-2187 add.159)
            journal.append("task-failed", t.id, { error: withKeptSafetyRefs(recordKey, String(err), {}).message, kind, attempts, ...cleanupEvidence });
            journal.telemetry({ taskId: t.id, shape: t.shape, adapter: "-", model: "-", channel: "-", attempts: 0, outcome: "failed", durationMs: 0 });
            await reconcile({ spareLiveLlm: true }); // task-failed is a terminal event
          })
          // Row 412 (D-2187 add.156): preserve's unknown registration during a park's cleanup parks infra, never a crash
          .catch(async (err) => {
            if (!(err instanceof WorktreeInfraError) || fatalStop.signal.aborted) throw err;
            const kept = withKeptSafetyRefs(worktreePath(repoRoot, `${branch}--${t.id}`), err.message, { ...err.data });
            await park(t, kept.message, "infra", null, 0, Date.now(), 0, 0, undefined, 0, "fresh", kept.data);
          })
          .finally(() => { inflight.delete(t.id); engagements.delete(t.id); });
        inflight.set(t.id, p);
        // The stop can win the scheduler race before every task has joined its next waiter set.
        void p.catch(() => {});
      }
      if (inflight.size === 0) {
        const parked = new Set(graph.tasks.filter((t) => t.status === "human").map((t) => t.id));
        const behindPark = (task: Task): boolean => task.deps.some((id) =>
          parked.has(id) || getTask(graph, id).status !== "done" && behindPark(getTask(graph, id)));
        const onlyParks = parked.size > 0 && graph.tasks
          .filter((t) => t.status === "pending").every(behindPark);
        if (onlyParks) {
          if (approvalDeadline === undefined) {
            const windowMs = opts.approvalWindowMs ?? (cfg.approvalWindowSeconds === undefined
              ? approvalWindowMs : cfg.approvalWindowSeconds * 1_000);
            approvalDeadline = Date.now() + windowMs;
            journal.append("approval-window-start", undefined, { windowMs, parked: [...parked] });
            // The narrator may itself append a decision at this boundary.
            sweepLiveApprovals();
            if (admissible().length) { approvalDeadline = undefined; continue; }
          }
          if (Date.now() < approvalDeadline) {
            await Promise.race([aborted, new Promise((wake) => setTimeout(wake,
              Math.min(APPROVAL_POLL_MS, approvalDeadline! - Date.now())))]);
            continue;
          }
          journal.append("approval-window-expired", undefined, { parked: [...parked] });
        }
        if (holdEndCondition()) { approvalDeadline = undefined; continue; }
        break;
      }
      approvalDeadline = undefined;
      let wakeTimer: NodeJS.Timeout | undefined;
      // A free slot is itself a scheduling boundary: poll the append-only approval stream instead of
      // sleeping until an unrelated long-running task settles.
      // An open board is polled on the same cadence, so a dead cockpit is noticed mid-task; so is a
      // held reservation still awaiting its claim or its adoption.
      // With every slot taken, a raised count is the only news, and it is looked for less often.
      const poll = inflight.size < slots || boardOpened || heldRetry ? APPROVAL_POLL_MS : SLOT_POLL_MS;
      try {
        // aborted rejects on termination — unwinds the run
        await Promise.race([...inflight.values(), aborted, new Promise((wake) => { wakeTimer = setTimeout(wake, poll); })]);
      } finally { clearTimeout(wakeTimer); }
      if (inflight.size === 0) holdEndCondition(false);
    }

    // D-07: the sweep now closes only what's LEFT in keptSlots — done-closed worker slots were removed
    // (no double-close) and self-cleaned LLM/consult panes were never added under keepLlm:false. This
    // leaves failed/parked attempts' worker slots, which keep their failure context until run end.
    if (cfg.visibility.keepPanes === "run") {
      for (const s of keptSlots) await closeSlot(s); // panes persist for the run's duration, then clean up
    }

    saveProjection(graph);
    const byStatus = (s: string) => graph.tasks.filter((t) => t.status === s).map((t) => t.id);
    // buckets derived from the graph at summary time (D-01/D-02); the loop has exited with
    // inflight.size === 0, so the five buckets sum to graph.tasks.length by construction.
    const summary: RunSummary = {
      runId,
      branch,
      done: byStatus("done"),
      failed: byStatus("failed"),
      human: byStatus("human"),
      blocked: blockedTasks(graph).map((t) => t.id),
      pending: pendingTasks(graph).map((t) => t.id),
      ...(resumedPendingScopeGrants.length ? { resumedPendingScopeGrants } : {}),
    };

    const stopped = replayStoppedFailures(journal.read()).pending;
    const stoppedTasks = summary.failed.filter((id) => stopped.has(id));
    if (stoppedTasks.length) summary.stoppedBeforeDispatch = stoppedTasks;

    fatalPhase = "baseline";
    await baselineCapture.catch(error => {
      // A host park requires a capture ready for this engagement. An old file beside
      // an unfinished recapture cannot turn the capture failure into a park.
      if (!(error instanceof HostDegradedError) || !baselineReady) throw error;
    });

    fatalPhase = "tip-verify";
    checkNodeRuntimes();
    // OBS-34: post-merge integration-tip verify — the battery forgives only what its baseline entry recorded red
    // (src/run/merge.ts, the same predicate as the gate battery).
    const lastMergedTask = [...journal.read()].reverse().find((e) => e.event === "merge" && e.taskId)?.taskId;
    // 2.8.1 T1 (ANL-023 §7.1): every close opens on the integration identity and closes on it below.
    const identity: TipIdentity = { repo: repoRoot, branch, expected: published }; // 2.8.1 T2: E
    let tipClose: TipClose;
    let tipStarted = false;
    if (summary.done.length > 0 && Object.keys(commands).length > 0) {
      tipStarted = true;
      const controller = new AbortController();
      const cancellation = new Error("tip verify cancelled by approval");
      const checkApprovals = () => {
        try {
          sweepLiveApprovals();
          if (admissible().length) controller.abort(cancellation);
          if (termSignal) controller.abort(new Error(`terminated by ${termSignal}`));
        } catch (error) { controller.abort(error); }
      };
      // One timeout belongs to this verification and is retired when it settles.
      let poll: ReturnType<typeof setTimeout> | undefined;
      const pollApprovals = () => {
        checkApprovals();
        if (!controller.signal.aborted) poll = setTimeout(pollApprovals, APPROVAL_POLL_MS);
      };
      poll = setTimeout(pollApprovals, APPROVAL_POLL_MS);
      try {
        const verification = withCommandContext(undefined,
          () => inTipShell(async () => {
            // Asked first, because npm can take long: everything else that a reuse rests on is then measured after it.
            const world = candidateWorlds.size && !commands.tipTest ? await commandWorld(repoRoot, process.env, controller.signal) : undefined;
            controller.signal.throwIfAborted();
            return verifyIntegrationTipCached(repoRoot, commands, journal, { ...(world === undefined ? {} : { reuseCandidate: (key: string) => candidateWorlds.get(key) === world }),
              lastMergedTask, baseline, signal: controller.signal, evidence: { quotaBytes: cfg.gates?.evidenceQuotaBytes }, identity });
          }), controller.signal);
        activeTipVerify = { controller, settled: verification.then(() => {}, () => {}) };
        tipClose = await verification;
      } catch (error) {
        if (error !== cancellation) throw error;
        journal.append("tip-verify-cancelled", undefined, { reason: "approval", lastMergedTask });
        continue closeLoop;
      } finally {
        activeTipVerify = undefined;
        clearTimeout(poll);
      }
      if (!tipClose.cancelled) summary.tipVerify = tipClose.failed ? "failed" : "passed";
      summary.tipProof = runEndTipProof(journal.read());
      if (tipClose.failed && lastMergedTask) summary.lastMergedTask = lastMergedTask;
    } else {
      // The opening check runs on every close, also with nothing done or no command configured.
      const opened = await openingIdentity(identity, journal);
      if (opened.ok) {
        tipClose = { failed: false, expected: opened.expected, identityFailed: false, deferred: [] };
        // Exactly one proof per close: no cycle ran for THIS close, and an earlier one is not inherited.
        summary.tipProof = { kind: "incomplete" };
      } else {
        const capacity = resolvedCapacity();
        const tipEnvironment = inTipShell(() => measureTipEnvironment(repoRoot, capacity));
        appendIdentityFailure(journal, { started: false, branch, ...opened, cmdHash: commandsHash(commands), capacity, tipEnvironment });
        tipClose = { failed: true, identityFailed: true, deferred: [], tipEnvironment };
        summary.tipVerify = "failed";
        summary.tipProof = runEndTipProof(journal.read());
      }
    }

    const packages = await changedPackages(repoRoot, branch, journal.read(), summary.done);
    if (packages) summary.packages = packages;

    // T14: read the journal, not the startup `approved` set — an approval appended DURING this run is
    // exactly the one the set cannot see, and it is the one the record has to name.
    //
    // Serialize this sample WITH the run-end append. The daemon holds the boundary through its final
    // graph.lock release in the outer finally: an approval that wins first is included below, while an
    // approval that loses cannot append until the live owner is gone and reports recorded-no-owner.
    // Thus no accepted approval can land after this sample while still being attributed to this run.
    fatalPhase = "scheduler";
    const approvalSerialization = await acquireApprovalSerialization(repoRoot, runId);
    releaseApprovalSerialization = approvalSerialization.release;
    journal.recoverPublications();
    // Close the last poll-to-run-end race while holding the same serializer as approve.
    if (holdEndCondition()) {
      releaseApprovalSerialization();
      releaseApprovalSerialization = undefined;
      // Verification has settled: retain its verdict. The cache key will require a
      // new battery if dispatch actually moves the tip or changes its commands.
      continue closeLoop;
    }
    const closeEvents = journal.read();
    const pendingGrants = pendingScopeGrantLines(closeEvents);
    if (pendingGrants.length) summary.pendingScopeGrants = pendingGrants;
    const outstanding = outstandingApprovals(closeEvents);
    summary.approvalDisposition = outstanding.length === 0 ? "complete" : "outstanding";
    if (outstanding.length > 0) summary.outstandingApprovals = outstanding;
    const forgiven = forgivenFingerprints(journal.read());
    if (forgiven.length > 0) summary.forgiven = forgiven;

    // Z: the closing identity check — after the serialization and the hold branch, the last await before the
    // run-end row. Deferred verdicts reach the store only when it holds; every other path discarded them.
    let commandFreeTip: string | undefined;
    if (!tipClose.identityFailed && tipClose.expected !== undefined) {
      const closing = await checkIntegrationIdentity(repoRoot, branch, tipClose.expected);
      checkNodeRuntimes();
      if (!closing.ok) {
        const capacity = resolvedCapacity();
        const tipEnvironment = tipStarted ? tipClose.tipEnvironment : inTipShell(() => measureTipEnvironment(repoRoot, capacity));
        appendIdentityFailure(journal, { started: tipStarted, branch, expected: tipClose.expected, leg: closing.leg, state: closing.state,
          details: identityDetails(closing.leg, closing.state, branch, runId, tipClose.expected, repoRoot), cmdHash: commandsHash(commands), capacity, tipEnvironment });
        summary.tipVerify = "failed";
        summary.tipProof = runEndTipProof(journal.read());
      } else if (!tipStarted) {
        // Bind the terminal row directly when there is no command cycle to close.
        commandFreeTip = tipClose.expected;
      } else {
        const key = randomUUID();
        journal.append("tip-identity-close", undefined, {
          key, branch, tip: tipClose.expected, cmdHash: commandsHash(commands),
          commandFree: false, disposition: tipClose.cancelled ? "incomplete" : summary.tipVerify,
        });
        summary.tipCloseKey = key;
        const store = getVerdictStore(resolveStateDir(repoRoot, journal.dir));
        for (const { id, verdict } of tipClose.deferred) store.set(id, verdict);
      }
    }
    checkNodeRuntimes();
    if (diskStop) throw diskStop;
    if (testProof) summary.testProof = testProof;
    stopQuietBeat?.();
    const total = awake?.finish();
    if (total) summary.hostSleep = total;
    noTrailerStreak.flush(); // row 396: a window still deferred at run-end counts
    journal.append("run-end", undefined, { ...summary, ...(commandFreeTip === undefined ? {} : { commandFreeTip }) });
    runEnded = true;
    postRunEnd();
    await reconcile(); // run-end boundary: nothing in flight — full sweep (empty desired set)
    // Queue row 240 (D-2138): every task checkout of this run is removed once its recovery ref is recorded,
    // unless keepPanes is forever. A dead run's leftovers go at the next daemon start in the same checkout.
    // Only journaled task checkouts are touched; no directory listing or in-use check exists.
    if (!keepForever) await removeJournaledTaskWorktrees(repoRoot, journal, journal, branch);
    await dropInstallations(repoRoot, journal);
    // VIS-02: name each blocked subtree by its nearest parked/failed root, e.g. "3 blocked behind P40-02".
    const attribution = [...attributeBlocked(graph).entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([root, count]) => `${count} blocked behind ${root}`)
      .join(", ");
    const tipFail = summary.tipVerify === "failed"
      ? ` — TIP VERIFY FAILED on ${summary.lastMergedTask ? `last merge ${summary.lastMergedTask}` : "integration tip"}`
      : "";
    await driver.notify(
      `tickmarkr ${runId}: ${summary.done.length} done, ${summary.failed.length} failed, ${summary.human.length} awaiting human, ${summary.blocked.length} blocked, ${summary.pending.length} pending${attribution ? ` (${attribution})` : ""}${tipFail}${testProof ? ` — test: ${UNCONFIGURED_PROOF_TEXT}` : ""}${testProof && commandFreeTip ? "" : ` — ${formatTipProof(summary.tipProof)}`} — integration branch ${branch} (merge to main is yours)`,
      { tier: summary.tipVerify === "failed" ? "attention" : "routine" },
    );
    return summary;
  }
  });
  });
  } catch (err) {
    stopQuietBeat?.();
    // T7 (v1.86): guarded — a journal read/append failure while recording the fatal run-end is
    // reported alongside err, never instead of it; recordFatalRunEnd never throws, so the original
    // error (message, stack, cause) always reaches the caller verbatim.
    // Freeze failure-time buckets, stop new dispatch, and drain all journal writers before closing.
    if (runStarted && !runEnded && !deliberateTermination) checkNodeRuntimes(childCouldNotStart(err));
    if (!deliberateTermination) {
      const failedGraph = graph;
      const phase = taskLoopStarted ? (baselineFailed ? "baseline" : fatalPhase) : "setup";
      fatalStop.abort(err);
      await retireFatalSlots?.();
      await Promise.allSettled(inflight.values());
      await baselineCapture.catch(() => {});
      if (runStarted && !deliberateTermination && !settlingSplit
        && !(err instanceof StackPublicationError) && !publicationFailure) {
        if (!runEnded) checkNodeRuntimes();
        // Row 396: the run ended first, so a deferred window counts; a dead sink never replaces the crash record.
        try { noTrailer?.flush(); } catch { /* recordFatalRunEnd reports the sink */ }
        awake?.finish();
        const tipProof = recordFatalRunEnd(journal, runId, branch, err,
          taskLoopStarted || opts.resume ? failedGraph : undefined, phase, testProof);
        // The fatal close states its proof too; a dead notifier never replaces the original error.
        if (tipProof) {
          // Queue row 420 (D-2187 add.95): a driver's post failure is reported beside the crash.
          try { postRunEnd(phase); }
          catch (postErr) {
            console.error(`tickmarkr: run-end post failed: ${postErr instanceof Error ? postErr.message : String(postErr)} — original error: ${err instanceof Error ? err.message : String(err)}`);
          }
          await driver.notify(`tickmarkr ${runId}: run crashed — ${formatTipProof(tipProof)}${testProof ? ` — test: ${UNCONFIGURED_PROOF_TEXT}` : ""} — integration branch ${branch}`,
            { tier: "attention" }).catch(() => {});
        }
      }
    }
    throw diskStop ?? runtimeStop ?? err;
  } finally {
    stopQuietBeat?.();
    // The caller ends the process, and the workers would stay. The reaper ends it when they are gone.
    await signalReap;
    // Startup/dispatch errors must not leave a capture running after its daemon releases the lock.
    awake?.close();
    await closeFocusedAttempts();
    await baselineCapture.catch(() => {});
    await runtimeReap;
    // v1.54 T2: deregister on EVERY exit (normal run end, throw, termination unwind) — the daemon
    // test suite runs runDaemon dozens of times in one process; a leaked handler would close a
    // later run's slots.
    if (onTermination) {
      process.removeListener("SIGINT", onTermination);
      process.removeListener("SIGTERM", onTermination);
    }
    try {
      releaseRunLock(repoRoot);
    } finally {
      releaseApprovalSerialization?.();
    }
  }
}

type ResumeGraphAuditSink = { append(event: string, taskId: string | undefined, data: Record<string, unknown>): void };

function writeResumeGraphAudits(plan: ReturnType<typeof planResumeGraph>, journal: ResumeGraphAuditSink): void {
  const { comparison: cmp, rows, loadedHash, needsRemovalRehash } = plan;
  for (const row of rows) journal.append(row.event, row.taskId, row.data);
  if (!cmp.comparable) {
    journal.append("graph-rehash", undefined, { from: cmp.reason === "mismatch" ? cmp.recorded : null, to: loadedHash });
  } else if (needsRemovalRehash || plan.incorporated?.length
    && !rows.some((row) => row.event === "graph-rehash" && row.data.to === loadedHash)) {
    journal.append("graph-rehash", undefined, { from: cmp.recorded, to: loadedHash });
  }
}

function resumeGraphAudits(plan: ReturnType<typeof planResumeGraph>): JournalEvent[] {
  const audits: JournalEvent[] = [];
  writeResumeGraphAudits(plan, { append(event, taskId, data) { audits.push({ ts: "", event, taskId, data }); } });
  return audits;
}
